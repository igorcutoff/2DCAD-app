// 2DCADCAM.exe: the Windows desktop app. It serves the app's own files (the "web" folder beside it) to this PC only,
// answers the same Open/Save requests as app/serve.py with Windows' own file windows, and shows the app in its own
// Microsoft Edge app window (a separate Edge profile, so it never mixes with the person's browsing).
// Built by build.ps1 with the C# compiler that comes with Windows (.NET Framework 4, C# 5: no $"" strings, no ?.).
using System;
using System.Collections;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Net;
using System.Security.Cryptography;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Forms;
using Microsoft.Win32;

[assembly: System.Reflection.AssemblyTitle("2DCAD")]
[assembly: System.Reflection.AssemblyDescription("2DCAD, a CAD/CAM app: sketches, 3D parts, assemblies, drawings and G-code")]
[assembly: System.Reflection.AssemblyProduct("2DCAD")]
[assembly: System.Reflection.AssemblyVersion("1.0.0.0")]

static class Launcher
{
    const int PORT = 51779; // fixed, so recent documents and settings (kept per address by Edge) are there next time
    const string NAME = "2DCADCAM"; // the data folder and this server's answer to /__2dcadcam: kept, so links, settings and the agent token stay
    const string APP = "2DCAD";     // what is installed: the Programs folder, shortcuts and the Apps entry (renamed 2026-12-13)
    const long MAX_BODY = 200L * 1024 * 1024;
    static readonly string[] WRITABLE = { ".2dcad", ".2dasm" };
    static readonly string[] READABLE = { ".2dcad", ".2dasm", ".step", ".stp", ".dxf", ".stl" };
    static readonly string[] EXPORTS = { ".2dcad", ".2dasm", ".step", ".stp", ".stl", ".dxf", ".dwg" };
    static readonly string DATA = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), NAME);
    static readonly string STORE = Path.Combine(DATA, "linked-files.json"); // the same file serve.py uses
    static readonly object Lock = new object();
    static string Root;

    [STAThread]
    static int Main(string[] args)
    {
        Application.EnableVisualStyles();
        string exeDir = AppDomain.CurrentDomain.BaseDirectory;
        if (args.Length > 0 && args[0] == "--uninstall") return Uninstall(exeDir);
        Root = Path.Combine(exeDir, "web");
        if (!File.Exists(Path.Combine(Root, "index.html"))) { Fail("The app's files are missing from " + Root + ". Please install 2DCAD again."); return 1; }
        string edge = FindEdge();
        if (edge == null) { Fail("2DCAD needs Microsoft Edge, which comes with Windows, but it was not found on this PC."); return 1; }

        HttpListener listener = null;
        if (!AlreadyRunning())
        {
            listener = new HttpListener();
            listener.Prefixes.Add("http://localhost:" + PORT + "/");
            try { listener.Start(); }
            catch (Exception e) { Fail("2DCAD could not start: another program is using its port " + PORT + ".\n\n" + e.Message); return 1; }
            Thread t = new Thread(() => Serve(listener)); t.IsBackground = true; t.Start();
            Share.StartIfOn();
            Runtime.Prepare(); // the native engine's runtime: downloaded in the background the first time (performance plan 6.1)
            try { AgentToken(); File.WriteAllText(ENDPOINT_FILE, "{\"port\":" + PORT + ",\"app\":\"2DCAD for Windows\",\"pid\":" + Process.GetCurrentProcess().Id + "}"); } catch { } // Agent Access: where an agent finds this app
        }

        string profile = Path.Combine(DATA, "EdgeProfile");
        Directory.CreateDirectory(profile);
        var psi = new ProcessStartInfo(edge, "--app=http://localhost:" + PORT + "/ --user-data-dir=\"" + profile + "\" --no-first-run --no-default-browser-check --disable-sync --window-size=1440,900");
        psi.UseShellExecute = false;
        Process p;
        try { p = Process.Start(psi); }
        catch (Exception e) { Fail("Microsoft Edge could not be started.\n\n" + e.Message); return 1; }
        if (listener == null) return 0; // another 2DCADCAM already serves the app; its Edge opened the new window
        // Keep serving while the app's Edge is open. The Edge process started here may hand the window to another one
        // (an Edge already running with this profile, or a restart after an Edge update) and quit at once, so watch
        // every Edge process using this profile instead, and give a slow first start plenty of time to appear.
        DateTime started = DateTime.UtcNow;
        while (true)
        {
            Thread.Sleep(2000);
            if (EdgeUsing(profile)) { started = DateTime.MinValue; continue; }
            if (started != DateTime.MinValue && (DateTime.UtcNow - started).TotalSeconds < 60) continue; // not open yet
            Thread.Sleep(3000); if (EdgeUsing(profile)) continue; // closing and reopening a window
            break;
        }
        try { listener.Stop(); } catch { }
        Share.StopNow(); Engine.Stop();
        try { File.Delete(ENDPOINT_FILE); } catch { }
        GC.KeepAlive(p);
        return 0;
    }

    // Is any Edge process running with this profile? (Its command line names the profile folder.)
    static bool EdgeUsing(string profile)
    {
        try
        {
            using (var s = new System.Management.ManagementObjectSearcher("SELECT CommandLine FROM Win32_Process WHERE Name = 'msedge.exe'"))
            using (var all = s.Get())
                foreach (System.Management.ManagementObject o in all)
                    using (o) { var c = o["CommandLine"] as string; if (c != null && c.IndexOf(profile, StringComparison.OrdinalIgnoreCase) >= 0) return true; }
            return false;
        }
        catch { return ProfileInUse(profile); }
    }

    static void Fail(string msg) { MessageBox.Show(msg, APP,MessageBoxButtons.OK, MessageBoxIcon.Error); }

    static string FindEdge()
    {
        foreach (RegistryKey hive in new[] { Registry.CurrentUser, Registry.LocalMachine })
        {
            using (var k = hive.OpenSubKey(@"SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\msedge.exe"))
            {
                if (k != null) { var v = k.GetValue("") as string; if (!string.IsNullOrEmpty(v) && File.Exists(v)) return v; }
            }
        }
        foreach (var env in new[] { "ProgramFiles(x86)", "ProgramFiles", "LOCALAPPDATA" })
        {
            var b = Environment.GetEnvironmentVariable(env); if (string.IsNullOrEmpty(b)) continue;
            var f = Path.Combine(b, @"Microsoft\Edge\Application\msedge.exe"); if (File.Exists(f)) return f;
        }
        return null;
    }

    // The profile's lock file can only be deleted once no Edge process holds it open.
    static bool ProfileInUse(string profile)
    {
        string lockFile = Path.Combine(profile, "lockfile");
        if (!File.Exists(lockFile)) return false;
        try { using (new FileStream(lockFile, FileMode.Open, FileAccess.ReadWrite, FileShare.None)) { } return false; }
        catch (IOException) { return true; }
        catch (UnauthorizedAccessException) { return true; }
    }

    static bool AlreadyRunning()
    {
        try
        {
            var r = (HttpWebRequest)WebRequest.Create("http://localhost:" + PORT + "/__2dcadcam");
            r.Timeout = 1500; r.Proxy = null;
            using (var resp = (HttpWebResponse)r.GetResponse())
            using (var s = new StreamReader(resp.GetResponseStream())) return s.ReadToEnd() == NAME;
        }
        catch { return false; }
    }

    // ================= serving =================

    static void Serve(HttpListener l)
    {
        while (l.IsListening)
        {
            HttpListenerContext c;
            try { c = l.GetContext(); } catch { return; }
            ThreadPool.QueueUserWorkItem(_ => { try { Handle(c); } catch { } finally { try { c.Response.Close(); } catch { } } });
        }
    }

    static readonly Dictionary<string, string> Types = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase) {
        { ".html", "text/html; charset=utf-8" }, { ".js", "text/javascript; charset=utf-8" }, { ".mjs", "text/javascript; charset=utf-8" },
        { ".css", "text/css; charset=utf-8" }, { ".json", "application/json" }, { ".wasm", "application/wasm" }, { ".svg", "image/svg+xml" },
        { ".png", "image/png" }, { ".jpg", "image/jpeg" }, { ".ico", "image/x-icon" }, { ".woff", "font/woff" }, { ".woff2", "font/woff2" },
        { ".ttf", "font/ttf" }, { ".otf", "font/otf" }, { ".txt", "text/plain; charset=utf-8" }, { ".step", "text/plain" }, { ".stp", "text/plain" },
        { ".dxf", "text/plain" }, { ".2dcad", "application/json" }, { ".2dasm", "application/json" } };

    static void Handle(HttpListenerContext c)
    {
        var req = c.Request; var res = c.Response; string path = req.Url.AbsolutePath;
        res.Headers["Cache-Control"] = "no-store, must-revalidate";
        if (req.HttpMethod == "POST" && path.StartsWith("/agent/")) { AgentHandle(req, res); return; }
        if (req.HttpMethod == "POST")
        {
            if (!path.StartsWith("/api/")) { Answer(res, 404, Err("Not found")); return; }
            if (!Allowed(req)) { Answer(res, 403, Err("Not allowed")); return; }
            if (req.ContentLength64 < 0 || req.ContentLength64 > MAX_BODY) { Answer(res, 413, Err("Too large")); return; }
            if (path == "/api/engine/call") // the native engine: the page's call goes on as it is, the engine's answer comes back as it is
            {
                int slot = 0; string q = req.QueryString["slot"];
                if (q != null && !int.TryParse(q, out slot)) { Answer(res, 400, Err("Bad slot")); return; }
                byte[] raw; using (var ms = new MemoryStream()) { req.InputStream.CopyTo(ms); raw = ms.ToArray(); }
                Bytes(res, 200, "application/json", Engine.Call(slot, raw)); return;
            }
            if (path == "/api/engine/stop") // the page's Cancel: the engine is ended whatever it is doing
            {
                int slot = 0; string q = req.QueryString["slot"];
                if (q != null && !int.TryParse(q, out slot)) { Answer(res, 400, Err("Bad slot")); return; }
                Answer(res, 200, D("ok", true, "stopped", Engine.Interrupt(slot))); return;
            }
            string body; using (var sr = new StreamReader(req.InputStream, Encoding.UTF8)) body = sr.ReadToEnd();
            try
            {
                var q = string.IsNullOrEmpty(body) ? new Dictionary<string, object>() : (Json().DeserializeObject(body) as Dictionary<string, object>) ?? new Dictionary<string, object>();
                Answer(res, 200, Api(path.Substring(5), q));
            }
            catch (GoneException e) { Answer(res, 410, Err(e.Message)); }
            catch (Exception e) { Answer(res, 500, Err(e.Message)); }
            return;
        }
        if (req.HttpMethod != "GET" && req.HttpMethod != "HEAD") { res.StatusCode = 405; return; }
        if (path == "/__2dcadcam") { Bytes(res, 200, "text/plain", Encoding.UTF8.GetBytes(NAME)); return; }
        // The window's icon: Edge asks for /favicon.ico and shows it on the title bar and taskbar (a globe without it).
        if (path == "/favicon.ico")
        {
            string ico = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, APP + ".ico");
            if (File.Exists(ico)) { res.Headers["Cache-Control"] = "max-age=86400"; Bytes(res, 200, "image/x-icon", File.ReadAllBytes(ico)); } else res.StatusCode = 404;
            return;
        }
        string rel = Uri.UnescapeDataString(path).TrimStart('/'); if (rel == "" || rel.EndsWith("/")) rel += "index.html";
        string full;
        try { full = Path.GetFullPath(Path.Combine(Root, rel.Replace('/', '\\'))); } catch { res.StatusCode = 404; return; }
        if (!full.StartsWith(Root.TrimEnd('\\') + "\\", StringComparison.OrdinalIgnoreCase) || !File.Exists(full)) { res.StatusCode = 404; return; }
        string type; if (!Types.TryGetValue(Path.GetExtension(full), out type)) type = "application/octet-stream";
        res.StatusCode = 200; res.ContentType = type;
        using (var f = File.OpenRead(full))
        {
            res.ContentLength64 = f.Length;
            if (req.HttpMethod == "GET") f.CopyTo(res.OutputStream);
        }
    }

    // From this PC, addressed to localhost, from the app's own page, and JSON (which another site cannot send without asking first).
    static bool Allowed(HttpListenerRequest r)
    {
        string host = r.Headers["Host"] ?? ""; string origin = r.Headers["Origin"];
        string ct = (r.ContentType ?? "").Split(';')[0].Trim();
        return IPAddress.IsLoopback(r.RemoteEndPoint.Address) && (host == "localhost:" + PORT || host == "127.0.0.1:" + PORT)
            && origin == "http://" + host && ct == "application/json";
    }

    static JavaScriptSerializer Json() { var j = new JavaScriptSerializer(); j.MaxJsonLength = int.MaxValue; j.RecursionLimit = 64; return j; }
    static Dictionary<string, object> Err(string m) { return new Dictionary<string, object> { { "error", m } }; }
    static void Answer(HttpListenerResponse res, int status, object o) { Bytes(res, status, "application/json", Encoding.UTF8.GetBytes(Json().Serialize(o))); }
    static void Bytes(HttpListenerResponse res, int status, string type, byte[] b)
    {
        res.StatusCode = status; res.ContentType = type; res.ContentLength64 = b.Length; res.OutputStream.Write(b, 0, b.Length);
    }

    class GoneException : Exception { public GoneException(string m) : base(m) { } }

    // ================= Agent Access =================
    // The same bridge as app/serve.py. An AI agent (through agent\2dcad_mcp.py, installed beside this program) posts to
    // /agent/call with the token from %LOCALAPPDATA%\2DCADCAM\agent-token. The page, where the person turned on
    // Tools > Agent Access, fetches the call from /api/agent/poll, confirms it (/api/agent/ack), runs it on the open
    // documents and posts the answer (/api/agent/reply). /agent/* takes only requests from this PC, addressed to
    // localhost, with no Origin or Sec-Fetch-Site (so no web page can call it), JSON, and the token.
    const int LONG_POLL = 20, STALE = 8, CALL_TIMEOUT = 180, ACK_WAIT = 5;
    static readonly string TOKEN_FILE = Path.Combine(DATA, "agent-token");
    static readonly string ENDPOINT_FILE = Path.Combine(DATA, "agent-endpoint.json");
    const string COFFEE = "https://buymeacoffee.com/igorcutoff"; // the same as COFFEE_URL in app/src/ui/support.js
    static readonly object AgentLock = new object();
    static readonly List<Dictionary<string, object>> AgentQueue = new List<Dictionary<string, object>>();
    static readonly HashSet<int> AgentPending = new HashSet<int>();
    static readonly Dictionary<int, object> AgentResults = new Dictionary<int, object>();
    static readonly Dictionary<int, KeyValuePair<Dictionary<string, object>, DateTime>> AgentTaken = new Dictionary<int, KeyValuePair<Dictionary<string, object>, DateTime>>(); // fetched, not yet confirmed
    static int AgentSeq = 0, AgentPolling = 0;
    static DateTime AgentLastPoll = DateTime.MinValue;
    static string AgentTokenValue;

    static bool AgentConnected() { return AgentPolling > 0 || (DateTime.UtcNow - AgentLastPoll).TotalSeconds < STALE; }

    // Made once and kept, so the agent's settings keep working after a restart; delete the file to make a new one.
    static string AgentToken()
    {
        if (AgentTokenValue != null) return AgentTokenValue;
        try { string t = File.ReadAllText(TOKEN_FILE).Trim(); if (t.Length >= 32) return AgentTokenValue = t; } catch { }
        Directory.CreateDirectory(DATA);
        var b = new byte[32]; using (var r = RandomNumberGenerator.Create()) r.GetBytes(b);
        string tok = Convert.ToBase64String(b).Replace('+', '-').Replace('/', '_').TrimEnd('=');
        File.WriteAllText(TOKEN_FILE, tok); // %LOCALAPPDATA% is this user's own folder
        return AgentTokenValue = tok;
    }

    static bool AgentId(Dictionary<string, object> q, out int id) { object v; id = 0; if (!q.TryGetValue("id", out v) || !(v is int)) return false; id = (int)v; return true; }

    static object AgentCall(string tool, object args, out int status)
    {
        lock (AgentLock)
        {
            if (!AgentConnected()) { status = 503; return D("ok", false, "error", "2DCAD is open, but Agent Access is off. Ask the person to turn it on: Tools > Agent Access... > Turn On."); }
            int id = ++AgentSeq; AgentPending.Add(id);
            AgentQueue.Add(D("id", id, "tool", tool, "args", args)); Monitor.PulseAll(AgentLock);
            DateTime end = DateTime.UtcNow.AddSeconds(tool == "save_document" ? 900 : CALL_TIMEOUT); // Save waits for the person
            try
            {
                while (!AgentResults.ContainsKey(id))
                {
                    double left = (end - DateTime.UtcNow).TotalSeconds;
                    if (left <= 0) { status = 504; return D("ok", false, "error", "2DCAD did not answer " + tool + " in time"); }
                    Monitor.Wait(AgentLock, TimeSpan.FromSeconds(Math.Min(left, 1.0)));
                    KeyValuePair<Dictionary<string, object>, DateTime> got;
                    if (AgentTaken.TryGetValue(id, out got) && (DateTime.UtcNow - got.Value).TotalSeconds > ACK_WAIT) // the fetch that took it never reached the page
                    { AgentTaken.Remove(id); AgentQueue.Insert(0, got.Key); Monitor.PulseAll(AgentLock); }
                    if (!AgentConnected() && AgentQueue.Exists(x => (int)x["id"] == id)) { status = 503; return D("ok", false, "error", "2DCAD stopped listening (Agent Access turned off, or the window closed)"); }
                }
                status = 200; return AgentResults[id];
            }
            finally { AgentPending.Remove(id); AgentResults.Remove(id); AgentTaken.Remove(id); AgentQueue.RemoveAll(x => (int)x["id"] == id); }
        }
    }

    static object AgentPoll(bool acks)
    {
        lock (AgentLock)
        {
            AgentPolling++; AgentLastPoll = DateTime.UtcNow;
            try
            {
                DateTime end = DateTime.UtcNow.AddSeconds(LONG_POLL);
                while (AgentQueue.Count == 0)
                {
                    double left = (end - DateTime.UtcNow).TotalSeconds; if (left <= 0) return null;
                    Monitor.Wait(AgentLock, TimeSpan.FromSeconds(left));
                }
                var call = AgentQueue[0]; AgentQueue.RemoveAt(0);
                if (acks) AgentTaken[(int)call["id"]] = new KeyValuePair<Dictionary<string, object>, DateTime>(call, DateTime.UtcNow);
                return call;
            }
            finally { AgentPolling--; AgentLastPoll = DateTime.UtcNow; }
        }
    }

    static bool AgentAck(int id) { lock (AgentLock) { AgentLastPoll = DateTime.UtcNow; return AgentTaken.Remove(id); } } // false: the call went to another fetch, so it is not run twice

    static void AgentReply(int id, Dictionary<string, object> q)
    {
        var a = new Dictionary<string, object>(); foreach (var k in new[] { "ok", "result", "error", "kind" }) if (q.ContainsKey(k)) a[k] = q[k];
        lock (AgentLock) { AgentLastPoll = DateTime.UtcNow; if (AgentPending.Contains(id)) { AgentResults[id] = a; Monitor.PulseAll(AgentLock); } }
    }

    static bool AgentAllowed(HttpListenerRequest r)
    {
        string host = r.Headers["Host"] ?? "", auth = r.Headers["Authorization"] ?? "", ct = (r.ContentType ?? "").Split(';')[0].Trim();
        if (!IPAddress.IsLoopback(r.RemoteEndPoint.Address) || (host != "localhost:" + PORT && host != "127.0.0.1:" + PORT)) return false;
        if (r.Headers["Origin"] != null || r.Headers["Sec-Fetch-Site"] != null || ct != "application/json" || !auth.StartsWith("Bearer ")) return false;
        byte[] a = Encoding.UTF8.GetBytes(auth.Substring(7).Trim()), b = Encoding.UTF8.GetBytes(AgentToken());
        if (a.Length != b.Length) return false;
        int diff = 0; for (int i = 0; i < a.Length; i++) diff |= a[i] ^ b[i]; return diff == 0; // the same time whatever the guess
    }

    static void AgentHandle(HttpListenerRequest req, HttpListenerResponse res)
    {
        if (!AgentAllowed(req)) { Answer(res, 403, Err("Not allowed: calls must come from this computer with the token from the agent-token file")); return; }
        if (req.ContentLength64 > 10L * 1024 * 1024) { Answer(res, 413, Err("Too large")); return; }
        string body; using (var sr = new StreamReader(req.InputStream, Encoding.UTF8)) body = sr.ReadToEnd();
        Dictionary<string, object> q;
        try { q = string.IsNullOrEmpty(body) ? new Dictionary<string, object>() : Json().DeserializeObject(body) as Dictionary<string, object>; } catch { q = null; }
        if (q == null) { Answer(res, 400, Err("The body must be JSON")); return; }
        string what = req.Url.AbsolutePath.Substring("/agent/".Length);
        if (what == "status") { bool on; lock (AgentLock) on = AgentConnected(); Answer(res, 200, D("app", "2DCAD", "connected", on)); return; }
        if (what == "tools")
        {
            string f = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "agent", "tools.json");
            if (!File.Exists(f)) { Answer(res, 500, Err("agent\\tools.json is missing. Please install 2DCAD again.")); return; }
            Bytes(res, 200, "application/json", File.ReadAllBytes(f)); return;
        }
        if (what != "call") { Answer(res, 404, Err("Not found")); return; }
        object tool, args; q.TryGetValue("tool", out tool); q.TryGetValue("args", out args);
        if (!(tool is string) || (args != null && !(args is Dictionary<string, object>))) { Answer(res, 400, Err("Send {\"tool\": name, \"args\": {...}}")); return; }
        int status; object answer = AgentCall((string)tool, args ?? new Dictionary<string, object>(), out status);
        Answer(res, status, answer);
    }

    static string Str(Dictionary<string, object> q, string k) { object v; return q.TryGetValue(k, out v) && v != null ? Convert.ToString(v) : ""; }
    static bool EndsWithAny(string p, string[] exts) { foreach (var e in exts) if (p.EndsWith(e, StringComparison.OrdinalIgnoreCase)) return true; return false; }
    static Dictionary<string, object> D(params object[] kv) { var d = new Dictionary<string, object>(); for (int i = 0; i < kv.Length; i += 2) d[(string)kv[i]] = kv[i + 1]; return d; }

    static object Api(string what, Dictionary<string, object> q)
    {
        if (what == "ping") return D("ok", true, "coffee", true);
        if (what == "engine/info") { var s = Engine.Status(); s["canShare"] = s["installed"]; return s; }
        if (what == "engine/share") return Share.Answer(q); // Help > Native Engine for an iPad...
        if (what == "agent/info") { bool on; lock (AgentLock) on = AgentConnected(); return D("ok", true, "mcp", Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "agent", "2dcad_mcp.py"), "tokenFile", TOKEN_FILE, "port", PORT, "python", "python", "connected", on); }
        if (what == "agent/poll") { object a; return D("call", AgentPoll(q.TryGetValue("acks", out a) && a is bool && (bool)a)); }
        if (what == "agent/ack") { int id; if (!AgentId(q, out id)) throw new Exception("No call id"); return D("run", AgentAck(id)); }
        if (what == "agent/reply") { int id; if (!AgentId(q, out id)) throw new Exception("No call id"); AgentReply(id, q); return D("ok", true); }
        if (what == "open")
        {
            string path = PickFile(false, "", LastDir(), "", null);
            if (path == "") return D("cancelled", true);
            if (!EndsWithAny(path, READABLE)) throw new Exception("That is not a 2DCAD, STEP, DXF or STL file");
            var o = D("name", Path.GetFileName(path), Kind(path), Contents(path));
            if (EndsWithAny(path, WRITABLE)) o["token"] = Link(path);
            return o;
        }
        if (what == "read")
        {
            string path = Linked(Str(q, "token"));
            if (path == null || !EndsWithAny(path, READABLE) || !File.Exists(path)) throw new GoneException("The file is no longer there");
            return D("name", Path.GetFileName(path), Kind(path), Contents(path), "path", path,
                "modified", File.GetLastWriteTimeUtc(path).ToString("yyyy-MM-ddTHH:mm:ss.ffffff+00:00", System.Globalization.CultureInfo.InvariantCulture));
        }
        if (what == "reveal") // File Location > Show in Folder: Explorer with the file selected
        {
            string path = Linked(Str(q, "token"));
            if (path == null || !File.Exists(path)) throw new GoneException("The file is no longer there");
            Process.Start(new ProcessStartInfo("explorer.exe", "/select,\"" + Path.GetFullPath(path) + "\"") { UseShellExecute = true });
            return D("ok", true);
        }
        if (what == "coffee") // Buy me a coffee: in the user's own browser, not in a window of 2DCAD's Edge. Only this address, never one from the page.
        {
            Process.Start(new ProcessStartInfo(COFFEE) { UseShellExecute = true });
            return D("ok", true);
        }
        if (what == "samename") // every file this app has a link to with this name: one token per file
        {
            string name = Str(q, "name").ToLowerInvariant(); var seen = new HashSet<string>(); var tokens = new List<object>();
            Store s; lock (Lock) s = Load();
            var keys = new List<string>(s.tokens.Keys); keys.Sort(StringComparer.Ordinal);
            foreach (var tok in keys)
            {
                string path = Convert.ToString(s.tokens[tok]);
                if (name != "" && Path.GetFileName(path).ToLowerInvariant() == name && File.Exists(path) && seen.Add(Norm(path))) tokens.Add(tok);
            }
            return D("tokens", tokens);
        }
        if (what == "save")
        {
            string path = Linked(Str(q, "token"));
            if (path == null || !Directory.Exists(Path.GetDirectoryName(path))) throw new GoneException("The file is no longer there");
            bool fresh; lock (Lock) fresh = Picked.Contains(Norm(path));
            if (!File.Exists(path) && !fresh) // moved, renamed or deleted: Save never makes a new file at the old place (a Google Drive file kept only online is still listed, so it is not taken for gone)
            {
                try { Directory.GetFiles(Path.GetDirectoryName(path)); } catch (Exception e) { throw new IOException("Could not look in the folder " + Path.GetFileName(Path.GetDirectoryName(path)) + ": " + e.Message); }
                throw new GoneException("The file is no longer there");
            }
            if (q.ContainsKey("data")) WriteBytes(path, Convert.FromBase64String(Str(q, "data"))); else WriteBytes(path, new UTF8Encoding(false).GetBytes(Str(q, "text")));
            lock (Lock) Picked.Remove(Norm(path)); // written: from now on it is a file like any other
            return D("name", Path.GetFileName(path));
        }
        if (what == "near") // a part of an assembly, by name, in the assembly's own folder or a folder below it
        {
            string asm = Linked(Str(q, "token")); string name = Str(q, "name");
            if (asm == null || name == "" || Path.GetFileName(name) != name) throw new GoneException("The file is no longer there");
            string rel = Str(q, "rel"); // exactly there (from the assembly's folder), else anywhere below by name
            string path = rel != "" ? Beside(Path.GetDirectoryName(asm), rel, name) : FindInTree(Path.GetDirectoryName(asm), name);
            if (path == null || !EndsWithAny(path, READABLE)) throw new GoneException("The file is no longer there");
            var o = D("name", name, Kind(path), Contents(path));
            if (EndsWithAny(path, WRITABLE)) o["token"] = Link(path);
            return o;
        }
        if (what == "pick") // the Save As window with every type: nothing is written until the file is ready
        {
            var types = new List<string[]>(); object tv;
            if (q.TryGetValue("types", out tv) && tv is IEnumerable) foreach (var t in (IEnumerable)tv) { var a = t as object[]; if (a == null) { var al = t as ArrayList; if (al != null) a = al.ToArray(); } if (a != null && a.Length >= 2) types.Add(new[] { Convert.ToString(a[0]), Convert.ToString(a[1]) }); }
            string ext = Str(q, "ext"); if (ext == "") ext = ".2dcad";
            string path = PickFile(true, Str(q, "name"), LastDir(), ext, types);
            if (path == "") return D("cancelled", true);
            if (!EndsWithAny(path, EXPORTS)) path += ext;
            if (!EndsWithAny(path, EXPORTS)) throw new Exception("That type of file cannot be saved here");
            return D("name", Path.GetFileName(path), "token", LinkPicked(path));
        }
        if (what == "saveas")
        {
            string ext = Str(q, "ext") == ".2dasm" ? ".2dasm" : ".2dcad";
            string path = PickFile(true, Str(q, "name"), LastDir(), ext, null);
            if (path == "") return D("cancelled", true);
            if (!EndsWithAny(path, WRITABLE)) path += ext;
            WriteBytes(path, new UTF8Encoding(false).GetBytes(Str(q, "text")));
            return D("name", Path.GetFileName(path), "token", Link(path));
        }
        if (what == "libpick")
        {
            string path = PickFolder(LastDir());
            if (path == "") return D("cancelled", true);
            string n = Path.GetFileName(path.TrimEnd('\\', '/')); return D("name", n == "" ? path : n, "token", Link(path));
        }
        if (what == "liblist")
        {
            string folder = Linked(Str(q, "token"));
            if (folder == null || !Directory.Exists(folder)) throw new GoneException("The Library folder is no longer there");
            var files = new List<object>(); var names = new List<string>();
            foreach (var f in Directory.GetFiles(folder)) { var n = Path.GetFileName(f); if (EndsWithAny(n, WRITABLE)) names.Add(n); }
            names.Sort(StringComparer.OrdinalIgnoreCase);
            foreach (var n in names) files.Add(D("name", n, "mtime", (File.GetLastWriteTimeUtc(Path.Combine(folder, n)) - new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc)).TotalSeconds));
            string fn = Path.GetFileName(folder.TrimEnd('\\', '/'));
            return D("name", fn == "" ? folder : fn, "files", files);
        }
        if (what == "libread")
        {
            string path = LibFile(q);
            if (!File.Exists(path)) throw new GoneException("That file is no longer in the Library");
            return D("name", Path.GetFileName(path), "text", ReadText(path), "token", Link(path));
        }
        if (what == "libsave")
        {
            string path = LibFile(q); WriteBytes(path, new UTF8Encoding(false).GetBytes(Str(q, "text")));
            return D("name", Path.GetFileName(path), "token", Link(path));
        }
        throw new GoneException("Unknown request");
    }

    // A file in the Library folder the person chose, by its plain name only (never a path), and only a 2DCADCAM document.
    static string LibFile(Dictionary<string, object> q)
    {
        string folder = Linked(Str(q, "token"));
        if (folder == null || !Directory.Exists(folder)) throw new GoneException("The Library folder is no longer there");
        string raw = Str(q, "name"), name = Path.GetFileName(raw);
        if (name == "" || name != raw || !EndsWithAny(name, WRITABLE)) throw new Exception("Not a 2DCAD part or assembly name");
        return Path.Combine(folder, name);
    }

    // What the page gets: text, or the bytes themselves (base64) for an STL, which is mostly binary and would not survive as text.
    static string Kind(string path) { return path.ToLowerInvariant().EndsWith(".stl") ? "data" : "text"; }
    static string Contents(string path) { return Kind(path) == "data" ? Convert.ToBase64String(File.ReadAllBytes(path)) : ReadText(path); }

    static string ReadText(string path)
    {
        byte[] b = File.ReadAllBytes(path);
        try { return new UTF8Encoding(false, true).GetString(b); } catch (DecoderFallbackException) { return Encoding.GetEncoding(28591).GetString(b); }
    }

    // The whole new file or none of it: written beside the old one, then swapped in.
    static void WriteBytes(string path, byte[] data)
    {
        if (!EndsWithAny(path, EXPORTS)) throw new Exception("Only 2DCAD documents and exports can be written");
        // an existing document is written into the same file, so Google Drive keeps it as the same file (links made on an iPad still reach it)
        if (File.Exists(path))
        {
            try { using (var f = new FileStream(path, FileMode.Open, FileAccess.Write, FileShare.None)) { f.Write(data, 0, data.Length); f.SetLength(data.Length); f.Flush(true); } return; }
            catch (IOException) { } catch (UnauthorizedAccessException) { }
        }
        string tmp = Path.Combine(Path.GetDirectoryName(path), ".2dcadcam-" + Guid.NewGuid().ToString("N") + ".tmp");
        try
        {
            File.WriteAllBytes(tmp, data);
            if (File.Exists(path)) File.Replace(tmp, path, null); else File.Move(tmp, path);
        }
        catch { try { File.Delete(tmp); } catch { } throw; }
    }

    /// <summary>A file by name in a folder or any folder below it (the folder itself first), as SOLIDWORKS searches for a part that moved.</summary>
    // The part file at the place an assembly remembers, from its own folder ("sub/Nut.2dcad", "../parts/Nut.2dcad"). Part files only. (serve.py beside)
    static string Beside(string top, string rel, string name)
    {
        string[] bits = rel.Split('/'); int up = 0; while (up < bits.Length && bits[up] == "..") up++;
        if (up > 8 || bits[bits.Length - 1] != name || !name.ToLowerInvariant().EndsWith(".2dcad")) return null;
        for (int i = up; i < bits.Length; i++) if (bits[i] == "" || bits[i] == "." || bits[i] == ".." || bits[i].IndexOf('\\') >= 0 || bits[i].IndexOf(':') >= 0) return null;
        try { string path = Path.GetFullPath(Path.Combine(top, string.Join("\\", bits))); return File.Exists(path) ? path : null; } catch { return null; }
    }
    static string FindInTree(string top, string name)
    {
        string here = Path.Combine(top, name); if (File.Exists(here)) return here;
        var todo = new Queue<KeyValuePair<string, int>>(); todo.Enqueue(new KeyValuePair<string, int>(top, 0)); int seen = 0;
        while (todo.Count > 0 && seen++ < 20000)
        {
            var d = todo.Dequeue();
            try
            {
                foreach (var f in Directory.GetFiles(d.Key)) if (string.Equals(Path.GetFileName(f), name, StringComparison.OrdinalIgnoreCase)) return f;
                if (d.Value < 8) foreach (var s in Directory.GetDirectories(d.Key)) if (!Path.GetFileName(s).StartsWith(".")) todo.Enqueue(new KeyValuePair<string, int>(s, d.Value + 1));
            }
            catch { }
        }
        return null;
    }

    // ================= linked files (tokens) =================

    class Store { public Dictionary<string, object> tokens = new Dictionary<string, object>(); public string dir = ""; }

    static Store Load()
    {
        var s = new Store();
        try
        {
            var d = Json().DeserializeObject(File.ReadAllText(STORE, Encoding.UTF8)) as Dictionary<string, object>;
            if (d != null)
            {
                object t; if (d.TryGetValue("tokens", out t) && t is Dictionary<string, object>) s.tokens = (Dictionary<string, object>)t;
                object dir; if (d.TryGetValue("dir", out dir) && dir != null) s.dir = Convert.ToString(dir);
            }
        }
        catch { }
        return s;
    }

    static void Save(Store s)
    {
        Directory.CreateDirectory(DATA);
        string tmp = STORE + ".tmp";
        File.WriteAllText(tmp, Json().Serialize(D("tokens", s.tokens, "dir", s.dir)), new UTF8Encoding(false));
        if (File.Exists(STORE)) File.Replace(tmp, STORE, null); else File.Move(tmp, STORE);
    }

    static string Norm(string p) { try { return Path.GetFullPath(p).ToLowerInvariant(); } catch { return p.ToLowerInvariant(); } }

    // The token for a chosen file, the same one each time. Also remembers its folder for the next window.
    static string Link(string path)
    {
        lock (Lock)
        {
            var s = Load(); string key = Norm(path), tok = null;
            foreach (var kv in s.tokens) if (Norm(Convert.ToString(kv.Value)) == key) { tok = kv.Key; break; }
            if (tok == null)
            {
                var b = new byte[24]; using (var rng = RandomNumberGenerator.Create()) rng.GetBytes(b);
                tok = Convert.ToBase64String(b).TrimEnd('=').Replace('+', '-').Replace('/', '_');
            }
            s.tokens[tok] = path; s.dir = Path.GetDirectoryName(path) ?? ""; Save(s);
            return tok;
        }
    }

    static readonly HashSet<string> Picked = new HashSet<string>(); // files chosen in the Save As window and not written yet: only these may be made new by "save"

    static string LinkPicked(string path) { lock (Lock) Picked.Add(Norm(path)); return Link(path); }

    static string Linked(string tok)
    {
        if (string.IsNullOrEmpty(tok)) return null;
        lock (Lock) { object v; return Load().tokens.TryGetValue(tok, out v) && v != null ? Convert.ToString(v) : null; }
    }

    static string LastDir() { lock (Lock) return Load().dir; }

    // ================= Windows' own file windows =================

    // A file window needs a thread of its own (STA). A hidden topmost owner keeps it in front of the Edge window.
    static string OnUiThread(Func<IWin32Window, string> show)
    {
        string result = ""; Exception err = null;
        var t = new Thread(() =>
        {
            try
            {
                using (var owner = new Form())
                {
                    owner.TopMost = true; owner.ShowInTaskbar = false; owner.FormBorderStyle = FormBorderStyle.None;
                    owner.StartPosition = FormStartPosition.Manual; owner.Size = new Size(1, 1); owner.Opacity = 0;
                    var area = Screen.PrimaryScreen.WorkingArea; owner.Location = new Point(area.Left + area.Width / 2, area.Top + area.Height / 3);
                    owner.Show(); owner.Activate();
                    result = show(owner) ?? "";
                }
            }
            catch (Exception e) { err = e; }
        });
        t.SetApartmentState(ApartmentState.STA); t.Start(); t.Join();
        if (err != null) throw err;
        return result;
    }

    static string Filter(List<string[]> types)
    {
        var parts = new List<string>();
        foreach (var t in types) { string pat = string.Join(";", t[1].Split(new[] { ' ' }, StringSplitOptions.RemoveEmptyEntries)); parts.Add(t[0] + " (" + pat + ")|" + pat); }
        return string.Join("|", parts);
    }

    static string PickFile(bool save, string name, string folder, string ext, List<string[]> types)
    {
        if (types == null || types.Count == 0)
            types = !save ? new List<string[]> { new[] { "2DCAD files", "*.2dcad *.2dasm *.step *.stp *.dxf *.stl" }, new[] { "2DCAD Part", "*.2dcad" }, new[] { "2DCAD Assembly", "*.2dasm" }, new[] { "STEP", "*.step *.stp" }, new[] { "DXF", "*.dxf" }, new[] { "STL", "*.stl" } }
                : ext == ".2dasm" ? new List<string[]> { new[] { "2DCAD Assembly", "*.2dasm" } } : new List<string[]> { new[] { "2DCAD Part", "*.2dcad" } };
        return OnUiThread(owner =>
        {
            FileDialog d = save ? (FileDialog)new SaveFileDialog { OverwritePrompt = true, AddExtension = true } : new OpenFileDialog { CheckFileExists = true };
            using (d)
            {
                d.Title = save ? "Save As" : "Open"; d.Filter = Filter(types);
                if (!string.IsNullOrEmpty(folder) && Directory.Exists(folder)) d.InitialDirectory = folder;
                if (save) { d.FileName = name ?? ""; if (!string.IsNullOrEmpty(ext)) d.DefaultExt = ext.TrimStart('.'); }
                return d.ShowDialog(owner) == DialogResult.OK ? d.FileName : "";
            }
        });
    }

    static string PickFolder(string folder)
    {
        return OnUiThread(owner =>
        {
            using (var d = new FolderBrowserDialog { Description = "Choose the Library folder", ShowNewFolderButton = true })
            {
                if (!string.IsNullOrEmpty(folder) && Directory.Exists(folder)) d.SelectedPath = folder;
                return d.ShowDialog(owner) == DialogResult.OK ? d.SelectedPath : "";
            }
        });
    }

    // ================= uninstall =================

    [System.Runtime.InteropServices.DllImport("shell32.dll")] static extern void SHChangeNotify(int e, int f, IntPtr a, IntPtr b);

    static int Uninstall(string exeDir)
    {
        if (MessageBox.Show("Remove 2DCAD from this PC?\n\nYour parts, assemblies and other saved files are not touched.", APP + " Uninstall", MessageBoxButtons.OKCancel, MessageBoxIcon.Question) != DialogResult.OK) return 1;
        if (AlreadyRunning()) { Fail("Please close 2DCAD first, then uninstall it again."); return 1; }
        foreach (var n in new[] { APP, NAME }) // NAME: shortcuts and entry an install from before the rename may have left
        {
            foreach (var lnk in new[] {
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Programs), n + ".lnk"),
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory), n + ".lnk") })
                try { if (File.Exists(lnk)) File.Delete(lnk); } catch { }
            try { Registry.CurrentUser.DeleteSubKeyTree(@"Software\Microsoft\Windows\CurrentVersion\Uninstall\" + n, false); } catch { }
        }
        // the part and assembly file types Setup registered (their names and icons); an extension is left alone if another program has taken it
        foreach (var t in new[] { new[] { ".2dcad", "2DCAD.Part" }, new[] { ".2dasm", "2DCAD.Assembly" } })
        {
            try { Registry.CurrentUser.DeleteSubKeyTree(@"Software\Classes\" + t[1], false); } catch { }
            try
            {
                string owner = null; int subs = 0;
                using (var k = Registry.CurrentUser.OpenSubKey(@"Software\Classes\" + t[0])) if (k != null) { owner = k.GetValue("") as string; subs = k.SubKeyCount; }
                if (owner == t[1] && subs == 0) Registry.CurrentUser.DeleteSubKey(@"Software\Classes\" + t[0], false);
            }
            catch { }
        }
        try { SHChangeNotify(0x08000000, 0, IntPtr.Zero, IntPtr.Zero); } catch { }
        // The native engine's downloaded runtime (about 400 MB) and the program's own folder; the person's files are in neither.
        // This program runs from that folder: Windows does not delete a running program but does move it, so it goes to the
        // Temp folder first and nothing has to be started to clean up afterwards.
        try { Environment.CurrentDirectory = Path.GetTempPath(); } catch { } // a folder a program works in cannot be removed
        string left = "", runtime = Path.Combine(DATA, "runtime"), dir = exeDir.TrimEnd('\\');
        if (!RemoveFolder(runtime)) left += "\n" + runtime;
        if (Path.GetFileName(dir).Equals(APP, StringComparison.OrdinalIgnoreCase) || Path.GetFileName(dir).Equals(NAME, StringComparison.OrdinalIgnoreCase))
        {
            try
            {
                string old = Path.Combine(Path.GetTempPath(), "2DCAD-removed.old");
                try { File.Delete(old); } catch { }
                if (File.Exists(old)) old = Path.Combine(Path.GetTempPath(), "2DCAD-removed-" + Process.GetCurrentProcess().Id + ".old");
                File.Move(Application.ExecutablePath, old);
            }
            catch (Exception e) { UninstallLog("the program was not moved: " + e.Message); }
            if (!RemoveFolder(dir)) left += "\n" + dir;
        }
        MessageBox.Show("2DCAD has been removed." + (left == "" ? "" : "\n\nThis could not be deleted. You can delete it yourself:" + left), APP + " Uninstall", MessageBoxButtons.OK, MessageBoxIcon.Information);
        return 0;
    }

    // Tried for a few seconds: a file can be held for a moment, by a virus scan for one.
    static bool RemoveFolder(string folder)
    {
        string why = null;
        for (int i = 0; i < 10 && Directory.Exists(folder); i++)
        {
            try { Directory.Delete(folder, true); why = null; }
            catch (Exception e) { why = e.GetType().Name + ": " + e.Message; Thread.Sleep(500); }
        }
        if (!Directory.Exists(folder)) return true;
        UninstallLog(folder + " not removed: " + why); return false;
    }
    static void UninstallLog(string line) { try { File.AppendAllText(Path.Combine(DATA, "uninstall-log.txt"), DateTime.Now.ToString("s") + " " + line + Environment.NewLine); } catch { } }

    // ================= native engine (performance plan 6.1) =================
    // As in the Mac app: the engine's code (server.py, kernel_native.py) is in the "engine" folder beside this program; its
    // runtime (Python, OpenCascade, VTK, numpy: about 600 MB) is downloaded once by Runtime from the public engine repo
    // (RUNTIME_URL, written in by build.ps1 from windows-build/runtime.json) and checked against the SHA-256 there. The engine
    // starts at the first call (an app that never builds natively never starts it), one call at a time over one kept-open
    // connection, with a fresh secret for each start; its stdin stays open to this program, so it stops however this ends.

    static class Runtime
    {
        public const string ID = RuntimeInfo.ID;
        public const string FOLDER = RuntimeInfo.FOLDER;
        static readonly string Sha = RuntimeInfo.SHA256; // not a constant, so the compiler does not mark the "no runtime" branch unreachable (CS0162)
        static readonly string Root = Path.Combine(DATA, "runtime");
        static readonly object L = new object();
        static string state = "missing";
        public static string State { get { lock (L) return state; } }
        static void Set(string s) { lock (L) state = s; }
        static string Here { get { return Path.Combine(Root, FOLDER); } }
        public static string Python { get { return File.Exists(Path.Combine(Here, ".2dcad-ok")) ? Path.Combine(Here, @"python\python.exe") : null; } }

        public static void Prepare()
        {
            if (Python != null) { Set("ready"); Tidy(); return; }
            if (Sha == "") { Set("unavailable"); return; } // no Windows runtime named in this build
            var t = new Thread(() => { Thread.Sleep(5000); Fetch(); }); t.IsBackground = true; t.Start();
        }

        static void Fetch()
        {
            string part = null;
            try
            {
                Set("downloading");
                Directory.CreateDirectory(Root);
                ServicePointManager.SecurityProtocol |= (SecurityProtocolType)3072; // TLS 1.2, which GitHub needs (not on by default in .NET 4)
                part = Path.Combine(Root, ".download-" + Guid.NewGuid().ToString("N") + ".part");
                string hash;
                var r = (HttpWebRequest)WebRequest.Create(RuntimeInfo.URL);
                r.Timeout = 60000; r.ReadWriteTimeout = 120000;
                using (var resp = (HttpWebResponse)r.GetResponse())
                using (var src = resp.GetResponseStream())
                using (var dst = File.Create(part))
                using (var sha = System.Security.Cryptography.SHA256.Create())
                {
                    var buf = new byte[1 << 20]; int n;
                    while ((n = src.Read(buf, 0, buf.Length)) > 0) { dst.Write(buf, 0, n); sha.TransformBlock(buf, 0, n, null, 0); }
                    sha.TransformFinalBlock(buf, 0, 0);
                    hash = BitConverter.ToString(sha.Hash).Replace("-", "").ToLowerInvariant();
                }
                Set("checking");
                if (hash != Sha) throw new Exception("the download is not the expected file (its SHA-256 is " + hash + ", this app expects " + Sha + ")");
                string unpack = Path.Combine(Root, ".unpacking-" + Guid.NewGuid().ToString("N"));
                try
                {
                    System.IO.Compression.ZipFile.ExtractToDirectory(part, unpack);
                    string got = Path.Combine(unpack, FOLDER);
                    if (!File.Exists(Path.Combine(got, @"python\python.exe"))) throw new Exception("the download could not be unpacked");
                    if (Directory.Exists(Here)) Directory.Delete(Here, true); // a half-made earlier try
                    Directory.Move(got, Here);
                    File.WriteAllText(Path.Combine(Here, ".2dcad-ok"), ID);
                }
                finally { try { Directory.Delete(unpack, true); } catch { } }
                Set("ready"); Tidy();
            }
            catch (Exception e) { Set("failed: " + e.Message); }
            finally { if (part != null) try { File.Delete(part); } catch { } }
        }

        // Runtimes of other versions, and downloads or unpacking left over from a program that was stopped, are removed.
        static void Tidy()
        {
            try
            {
                foreach (var d in Directory.GetDirectories(Root))
                {
                    string n = Path.GetFileName(d);
                    if (n != FOLDER && (n.StartsWith("rt") || n.StartsWith(".unpacking-"))) try { Directory.Delete(d, true); } catch { }
                }
                foreach (var f in Directory.GetFiles(Root, ".download-*")) try { File.Delete(f); } catch { }
            }
            catch { }
        }
    }

    // The native engine for an iPad on this PC's Tailscale network (performance plan 6.3.1, Help > Native Engine for an iPad...):
    // off until turned on, then kept on (the file ipad-share). A second engine process with solids of its own listens on the
    // Tailscale address only, port 51780, and answers only calls with the pairing key. It ends with the app, and is started
    // again if it stops. Windows may ask once whether Python may be reached from the network.
    static class Share
    {
        const int PORT = 51780;
        static readonly string KEY = Path.Combine(DATA, "ipad-key"), ON = Path.Combine(DATA, "ipad-share");
        static readonly object L = new object();
        static Process proc; static string address = "", error; static volatile bool on; static bool watching;
        static bool Running { get { try { return proc != null && !proc.HasExited; } catch { return false; } } }

        public static void StartIfOn() { if (File.Exists(ON)) { on = true; Watch(); } }

        static void Watch()
        {
            lock (L) { if (watching) return; watching = true; }
            var t = new Thread(() =>
            {
                while (true)
                {
                    lock (L) { if (!on) { watching = false; return; } Start(); }
                    Process p = proc;
                    if (Running) { try { p.WaitForExit(); } catch { } } else Thread.Sleep(15000);
                }
            });
            t.IsBackground = true; t.Start();
        }

        // under L
        static void Start()
        {
            if (Running) return;
            error = null; address = "";
            string code = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "engine", "server.py");
            if (Runtime.Python == null || !File.Exists(code)) { error = "the native engine is not here yet"; return; }
            try
            {
                Directory.CreateDirectory(DATA);
                var psi = new ProcessStartInfo(Runtime.Python, "-E -s -B \"" + code + "\" --share --port " + PORT + " --token-file \"" + KEY + "\" --parallel --exit-with-stdin");
                psi.UseShellExecute = false; psi.CreateNoWindow = true; psi.RedirectStandardInput = true; psi.RedirectStandardOutput = true;
                psi.WorkingDirectory = DATA;
                foreach (var k in new[] { "PYTHONHOME", "PYTHONPATH", "PYTHONSTARTUP" }) psi.EnvironmentVariables.Remove(k);
                var p = Process.Start(psi);
                string[] w = (p.StandardOutput.ReadLine() ?? "").Split(new[] { ' ' }, StringSplitOptions.RemoveEmptyEntries);
                if (w.Length == 3 && w[0] == "ready") { proc = p; address = w[2]; return; }
                try { p.Kill(); } catch { }
                error = w.Length > 0 && w[0] == "no-tailscale" ? "Tailscale is not on" : "the engine did not start";
            }
            catch (Exception e) { error = e.Message; }
        }

        public static void StopNow()
        {
            on = false;
            lock (L) { try { if (Running) { proc.Kill(); proc.WaitForExit(5000); } } catch { } proc = null; error = null; address = ""; }
        }

        public static Dictionary<string, object> Answer(Dictionary<string, object> q)
        {
            object v; bool has = q.TryGetValue("on", out v) && v is bool, want = has && (bool)v; object n; bool fresh = q.TryGetValue("newKey", out n) && n is bool && (bool)n;
            if (has && !want) { StopNow(); try { File.Delete(ON); } catch { } }
            if (fresh) { bool was = on; StopNow(); try { File.Delete(KEY); } catch { } want = want || was; } // iPads paired before are refused from now on
            if (want && !on) { try { Directory.CreateDirectory(DATA); File.WriteAllText(ON, "1"); } catch { } on = true; lock (L) Start(); Watch(); }
            string key = ""; bool live; string a, e; lock (L) { live = Running; a = address; e = error; }
            if (live) try { key = File.ReadAllText(KEY).Trim(); } catch { }
            return D("ok", true, "on", on, "running", live, "address", a, "port", PORT, "key", key, "error", e);
        }
    }

    // The engine pool (performance plan 3.3 step 2): slot 0 as before; slot k > 0 (/api/engine/call?slot=k) is started the
    // first time a call names it, with its own solids; about one per four cores, 1 to 4, as serve.py and the Mac app.
    static class Engine
    {
        public static readonly int PoolSize = Math.Max(1, Math.Min(4, Environment.ProcessorCount / 4));
        static readonly Dictionary<int, EngineProc> pool = new Dictionary<int, EngineProc>();
        static EngineProc Slot(int k)
        {
            if (k < 0 || k >= PoolSize) return null;
            lock (pool) { EngineProc e; if (!pool.TryGetValue(k, out e)) pool[k] = e = new EngineProc(); return e; }
        }
        public static byte[] Call(int slot, byte[] body)
        {
            var e = Slot(slot);
            if (e == null) return EngineProc.Say("no engine slot " + slot + " (the pool has " + PoolSize + ")", "none");
            return e.Call(body);
        }
        public static bool Interrupt(int slot) { EngineProc e; lock (pool) pool.TryGetValue(slot, out e); return e != null && e.Interrupt(); } // one never started stays so
        public static Dictionary<string, object> Status()
        {
            var d = Slot(0).Status(); int running = 0;
            lock (pool) foreach (var e in pool.Values) if (e.Alive) running++;
            d["pool"] = PoolSize; d["running"] = running; return d;
        }
        public static void Stop() { List<EngineProc> all; lock (pool) all = new List<EngineProc>(pool.Values); foreach (var e in all) e.Stop(); }
    }

    class EngineProc
    {
        const int START_WAIT = 90;
        readonly object L = new object(), Calls = new object();
        Process proc; int port, starts; string token, error, dir;
        Dictionary<string, object> info;
        DateTime tried = DateTime.MinValue;
        volatile bool onPurpose; // ended by the page (Interrupt): the next call is not told "restarted"
        static string Code { get { return Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "engine"); } }
        static bool Installed { get { return Runtime.Python != null && File.Exists(Path.Combine(Code, "server.py")); } }
        public bool Alive { get { try { return proc != null && !proc.HasExited; } catch { return false; } } }

        public Dictionary<string, object> Status()
        {
            var d = D("ok", true, "installed", Installed, "ready", Alive, "starting", false, "starts", starts, "error", error, "runtime", Runtime.State);
            if (info != null) foreach (var kv in info) d[kv.Key] = kv.Value;
            return d;
        }

        public static byte[] Say(string m, string engine) { return Encoding.UTF8.GetBytes(Json().Serialize(D("ok", false, "error", m, "engine", engine))); }

        public byte[] Call(byte[] body)
        {
            if (!Installed) return Say("native engine " + (Runtime.State == "ready" ? "not installed" : "not downloaded yet (" + Runtime.State + ")"), "none");
            lock (Calls)
            {
                if (!Alive)
                {
                    if (error != null && (DateTime.UtcNow - tried).TotalSeconds < 30) return Say("native engine down: " + error, "down");
                    bool had = starts > 0 && !onPurpose; onPurpose = false;
                    Start();
                    if (!Alive) return Say("native engine down: " + error, "down");
                    if (had) return Say("the native engine stopped and was started again: its solids are gone", "restarted");
                }
                try { return Forward(body); }
                catch (Exception e) { return Say("native engine unreachable: " + e.Message, "down"); }
            }
        }

        void Start()
        {
            tried = DateTime.UtcNow;
            try
            {
                dir = dir ?? Path.Combine(Path.GetTempPath(), "2dcad-engine-" + Guid.NewGuid().ToString("N")); // this user's own temp folder
                Directory.CreateDirectory(dir);
                string tok = Path.Combine(dir, "token"); if (File.Exists(tok)) File.Delete(tok); // a fresh secret for each start
                var psi = new ProcessStartInfo(Runtime.Python, "-E -s -B \"" + Path.Combine(Code, "server.py") + "\" --port 0 --token-file \"" + tok + "\" --parallel --exit-with-stdin");
                psi.UseShellExecute = false; psi.CreateNoWindow = true; psi.RedirectStandardInput = true; psi.RedirectStandardOutput = true;
                psi.WorkingDirectory = dir;
                foreach (var k in new[] { "PYTHONHOME", "PYTHONPATH", "PYTHONSTARTUP" }) psi.EnvironmentVariables.Remove(k);
                var p = Process.Start(psi);
                string line = null;
                var t = new Thread(() => { try { line = p.StandardOutput.ReadLine(); } catch { } }); t.IsBackground = true; t.Start();
                if (!t.Join(START_WAIT * 1000) || line == null || !line.StartsWith("ready "))
                {
                    try { p.Kill(); } catch { }
                    throw new Exception("the engine did not start (" + (line ?? "no answer in time") + ")");
                }
                lock (L) { proc = p; port = int.Parse(line.Substring(6).Trim()); token = File.ReadAllText(tok).Trim(); starts++; error = null; }
                var h = Json().DeserializeObject(Encoding.UTF8.GetString(Forward(Encoding.UTF8.GetBytes("{\"fn\":\"hello\"}")))) as Dictionary<string, object>;
                var i = new Dictionary<string, object>();
                if (h != null) foreach (var k in new[] { "engine", "occt", "parallel" }) if (h.ContainsKey(k)) i[k] = h[k];
                info = i;
            }
            catch (Exception e) { error = e.Message; }
        }

        // One call, the engine's own answer. HttpWebRequest keeps the connection open between calls (a new one per call
        // cost about 15 ms on Windows: 18d report); no Nagle delay and no "Expect: 100-continue" wait.
        byte[] Forward(byte[] body)
        {
            var r = (HttpWebRequest)WebRequest.Create("http://127.0.0.1:" + port + "/call");
            r.Method = "POST"; r.ContentType = "application/json"; r.Headers["X-2DCAD-Engine"] = token; r.Proxy = null;
            r.KeepAlive = true; r.Timeout = 600000; r.ReadWriteTimeout = 600000; r.ServicePoint.Expect100Continue = false; r.ServicePoint.UseNagleAlgorithm = false;
            r.ContentLength = body.Length;
            using (var s = r.GetRequestStream()) s.Write(body, 0, body.Length);
            using (var resp = (HttpWebResponse)r.GetResponse())
            using (var s = resp.GetResponseStream())
            using (var ms = new MemoryStream()) { s.CopyTo(ms); return ms.ToArray(); }
        }

        // Ends the engine in the middle of a call (the page's Cancel, when a step of OpenCascade's own does not end). Not
        // under Calls, which the call it is to end still holds; that call then fails, and the next one starts the engine again.
        public bool Interrupt()
        {
            Process p; lock (L) p = proc;
            try { if (p == null || p.HasExited) return false; onPurpose = true; p.Kill(); p.WaitForExit(10000); return true; }
            catch { return false; }
        }

        public void Stop()
        {
            try
            {
                if (!Alive) return;
                try { proc.StandardInput.Close(); } catch { }
                if (!proc.WaitForExit(5000)) proc.Kill();
            }
            catch { }
            try { if (dir != null) Directory.Delete(dir, true); } catch { }
        }
    }
}
