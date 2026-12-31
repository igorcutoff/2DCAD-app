// The installer, 2DCADCAM-Windows\2DCAD.exe (named like the app it installs, as asked on 2026-12-13): installs 2DCAD for this Windows user (no administrator rights needed).
// The app (2DCAD.exe, its icon, the "web" folder and the "agent" folder) is inside this program as payload.zip, put there by build.ps1.
// It goes in %LOCALAPPDATA%\Programs\2DCAD, with a Start menu shortcut, an optional desktop shortcut and an entry
// in Settings > Apps so it can be uninstalled. Installing again over an older version replaces the app's files only.
// An install from before the rename (Programs\2DCADCAM, 2DCADCAM shortcuts and Apps entry) is removed; the data folder
// %LOCALAPPDATA%\2DCADCAM (linked files, agent token, the Edge profile) keeps its name and is not touched.
using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.IO.Compression;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Forms;
using Microsoft.Win32;

[assembly: AssemblyTitle("2DCAD Setup")]
[assembly: AssemblyDescription("Installs 2DCAD, a CAD/CAM app, for this Windows user")]
[assembly: AssemblyProduct("2DCAD")]
[assembly: AssemblyVersion("1.0.0.0")]

static class Setup
{
    const string NAME = "2DCAD";
    const string OLD = "2DCADCAM"; // the installed name before 2026-12-13
    static readonly string Target = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Programs", NAME);
    static readonly string OldTarget = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Programs", OLD);
    static string DesktopLnk(string n) { return Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory), n + ".lnk"); }

    [STAThread]
    static int Main(string[] args)
    {
        Application.EnableVisualStyles();
        // For testing the build: "--test-dir <folder>" only unpacks the app there (no shortcuts, no Apps entry).
        if (args.Length == 2 && args[0] == "--test-dir") { Unpack(args[1], null); return 0; }
        // "--file-types": only register the part and assembly file types for the installed app (testing, or a repair).
        if (args.Length == 1 && args[0] == "--file-types") { RegisterFileTypes(Target); return 0; }
        // "--quiet": install or update with no window (the desktop shortcut is kept only if there is one). Exit code 2 if the app is open, 1 on an error.
        if (args.Length == 1 && args[0] == "--quiet")
        {
            if (AppRunning()) { Console.Error.WriteLine("2DCAD is open. Close it first."); return 2; }
            try { Install(File.Exists(DesktopLnk(NAME)) || File.Exists(DesktopLnk(OLD)), null); return 0; }
            catch (Exception e) { Console.Error.WriteLine(e.Message); return 1; }
        }
        Application.Run(new SetupForm());
        return 0;
    }

    static Stream Payload() { return Assembly.GetExecutingAssembly().GetManifestResourceStream("payload.zip"); }

    public static void Unpack(string dir, Action<int> progress)
    {
        Directory.CreateDirectory(dir);
        string web = Path.Combine(dir, "web");
        if (Directory.Exists(web)) Directory.Delete(web, true); // files from an older version must not stay behind
        string agent = Path.Combine(dir, "agent"); // the MCP server for Agent Access
        if (Directory.Exists(agent)) Directory.Delete(agent, true);
        string engine = Path.Combine(dir, "engine"); // the native engine's code (its runtime is downloaded into %LOCALAPPDATA%, not here)
        if (Directory.Exists(engine)) Directory.Delete(engine, true);
        using (var zip = new ZipArchive(Payload(), ZipArchiveMode.Read))
        {
            int n = 0, total = zip.Entries.Count;
            foreach (var e in zip.Entries)
            {
                string dest = Path.GetFullPath(Path.Combine(dir, e.FullName.Replace('/', '\\')));
                if (!dest.StartsWith(Path.GetFullPath(dir).TrimEnd('\\') + "\\", StringComparison.OrdinalIgnoreCase)) continue;
                if (e.FullName.EndsWith("/")) { Directory.CreateDirectory(dest); continue; }
                Directory.CreateDirectory(Path.GetDirectoryName(dest));
                using (var src = e.Open()) using (var f = File.Create(dest)) src.CopyTo(f);
                n++; if (progress != null) progress(n * 100 / Math.Max(1, total));
            }
        }
    }

    // A Start menu or desktop shortcut, made with Windows' own shell link (shobjidl_core.h; the methods are in its order).
    [ComImport, Guid("00021401-0000-0000-C000-000000000046")] class ShellLink { }
    [ComImport, InterfaceType(ComInterfaceType.InterfaceIsIUnknown), Guid("000214F9-0000-0000-C000-000000000046")]
    interface IShellLinkW
    {
        void GetPath([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder file, int max, IntPtr data, uint flags);
        void GetIDList(out IntPtr list);
        void SetIDList(IntPtr list);
        void GetDescription([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder text, int max);
        void SetDescription([MarshalAs(UnmanagedType.LPWStr)] string text);
        void GetWorkingDirectory([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder dir, int max);
        void SetWorkingDirectory([MarshalAs(UnmanagedType.LPWStr)] string dir);
        void GetArguments([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder args, int max);
        void SetArguments([MarshalAs(UnmanagedType.LPWStr)] string args);
        void GetHotkey(out short key);
        void SetHotkey(short key);
        void GetShowCmd(out int show);
        void SetShowCmd(int show);
        void GetIconLocation([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder file, int max, out int index);
        void SetIconLocation([MarshalAs(UnmanagedType.LPWStr)] string file, int index);
        void SetRelativePath([MarshalAs(UnmanagedType.LPWStr)] string path, uint reserved);
        void Resolve(IntPtr window, uint flags);
        void SetPath([MarshalAs(UnmanagedType.LPWStr)] string file);
    }

    static void Shortcut(string lnk, string exe)
    {
        object o = new ShellLink();
        try
        {
            var s = (IShellLinkW)o;
            s.SetPath(exe);
            s.SetWorkingDirectory(Path.GetDirectoryName(exe));
            s.SetIconLocation(Path.Combine(Path.GetDirectoryName(exe), NAME + ".ico"), 0);
            s.SetDescription("2DCAD part modeler and CAM");
            ((System.Runtime.InteropServices.ComTypes.IPersistFile)o).Save(lnk, true);
        }
        finally { Marshal.FinalReleaseComObject(o); }
    }

    static long FolderKB(string dir)
    {
        long b = 0; foreach (var f in Directory.GetFiles(dir, "*", SearchOption.AllDirectories)) b += new FileInfo(f).Length; return b / 1024;
    }

    public static void Install(bool desktop, Action<int> progress)
    {
        Unpack(Target, progress);
        string exe = Path.Combine(Target, NAME + ".exe");
        Shortcut(Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Programs), NAME + ".lnk"), exe);
        string desk = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory), NAME + ".lnk");
        if (desktop) Shortcut(desk, exe); else if (File.Exists(desk)) File.Delete(desk);
        using (var k = Registry.CurrentUser.CreateSubKey(@"Software\Microsoft\Windows\CurrentVersion\Uninstall\" + NAME))
        {
            k.SetValue("DisplayName", NAME);
            k.SetValue("DisplayVersion", BuildInfo.Version);
            k.SetValue("Publisher", NAME);
            k.SetValue("DisplayIcon", Path.Combine(Target, NAME + ".ico"));
            k.SetValue("InstallLocation", Target);
            k.SetValue("UninstallString", "\"" + exe + "\" --uninstall");
            k.SetValue("NoModify", 1, RegistryValueKind.DWord);
            k.SetValue("NoRepair", 1, RegistryValueKind.DWord);
            k.SetValue("EstimatedSize", (int)FolderKB(Target), RegistryValueKind.DWord);
        }
        RegisterFileTypes(Target);
        RemoveOld();
    }

    // Parts and assemblies in File Explorer: the type names and their own icons (file2dcad.ico and file2dasm.ico beside 2DCAD.exe,
    // drawn in icon-designs). Only the name and icon: there is no Open command, since 2DCAD.exe cannot yet open a file it is given.
    // The uninstaller (Launcher.cs) removes them again.
    static readonly string[][] FileTypes = {
        new[] { ".2dcad", "2DCAD.Part", "2DCAD Part", "file2dcad.ico" },
        new[] { ".2dasm", "2DCAD.Assembly", "2DCAD Assembly", "file2dasm.ico" } };
    public static void RegisterFileTypes(string dir)
    {
        foreach (var t in FileTypes)
        {
            string ico = Path.Combine(dir, t[3]); if (!File.Exists(ico)) continue;
            using (var k = Registry.CurrentUser.CreateSubKey(@"Software\Classes\" + t[0])) k.SetValue("", t[1]);
            using (var k = Registry.CurrentUser.CreateSubKey(@"Software\Classes\" + t[1])) k.SetValue("", t[2]);
            using (var k = Registry.CurrentUser.CreateSubKey(@"Software\Classes\" + t[1] + @"\DefaultIcon")) k.SetValue("", "\"" + ico + "\",0");
        }
        SHChangeNotify(0x08000000, 0, IntPtr.Zero, IntPtr.Zero); // Explorer redraws the icons now, not at the next sign-in
    }
    [System.Runtime.InteropServices.DllImport("shell32.dll")] static extern void SHChangeNotify(int e, int f, IntPtr a, IntPtr b);

    // The install from before the rename: its shortcuts, its Apps entry and its Programs folder (only the app's own files are in it).
    static void RemoveOld()
    {
        foreach (var lnk in new[] { Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Programs), OLD + ".lnk"), DesktopLnk(OLD) })
            try { if (File.Exists(lnk)) File.Delete(lnk); } catch { }
        try { Registry.CurrentUser.DeleteSubKeyTree(@"Software\Microsoft\Windows\CurrentVersion\Uninstall\" + OLD, false); } catch { }
        try { if (Directory.Exists(OldTarget)) Directory.Delete(OldTarget, true); } catch { }
    }

    public static bool AppRunning()
    {
        foreach (var n in new[] { NAME, OLD })
        {
            string exe = Path.Combine(n == NAME ? Target : OldTarget, n + ".exe");
            foreach (var p in Process.GetProcessesByName(n))
                try { if (string.Equals(p.MainModule.FileName, exe, StringComparison.OrdinalIgnoreCase)) return true; } catch { }
        }
        return false;
    }

    public static string TargetDir { get { return Target; } }
}

class SetupForm : Form
{
    readonly CheckBox desktop = new CheckBox();
    readonly ProgressBar bar = new ProgressBar();
    readonly Button install = new Button(), cancel = new Button();
    readonly Label info = new Label();

    public SetupForm()
    {
        Text = "2DCAD Setup"; FormBorderStyle = FormBorderStyle.FixedDialog; MaximizeBox = false; MinimizeBox = false;
        StartPosition = FormStartPosition.CenterScreen; ClientSize = new Size(480, 230); Font = new Font("Segoe UI", 9.5f);
        try { Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath); } catch { }
        var title = new Label { Text = "Install 2DCAD", Font = new Font("Segoe UI", 14f, FontStyle.Bold), AutoSize = true, Location = new Point(20, 16) };
        info.Text = "Version " + BuildInfo.Version + "\n\nIt will be installed for you only, in:\n" + Setup.TargetDir + "\nNo administrator rights are needed.";
        info.Location = new Point(22, 56); info.Size = new Size(440, 92);
        desktop.Text = "Add a shortcut to the desktop"; desktop.Checked = true; desktop.AutoSize = true; desktop.Location = new Point(22, 150);
        bar.Location = new Point(22, 182); bar.Size = new Size(250, 24); bar.Visible = false;
        install.Text = "Install"; install.Size = new Size(90, 30); install.Location = new Point(280, 180);
        cancel.Text = "Cancel"; cancel.Size = new Size(90, 30); cancel.Location = new Point(376, 180);
        AcceptButton = install; CancelButton = cancel;
        install.Click += (s, e) => Go(); cancel.Click += (s, e) => Close();
        Controls.AddRange(new Control[] { title, info, desktop, bar, install, cancel });
    }

    void Go()
    {
        if (Setup.AppRunning()) { MessageBox.Show(this, "2DCAD is open. Please close it first, then click Install again.", Text, MessageBoxButtons.OK, MessageBoxIcon.Warning); return; }
        install.Enabled = cancel.Enabled = desktop.Enabled = false; bar.Visible = true;
        bool desk = desktop.Checked;
        var t = new Thread(() =>
        {
            Exception err = null;
            try { Setup.Install(desk, p => BeginInvoke((Action)(() => bar.Value = Math.Min(100, p)))); } catch (Exception e) { err = e; }
            BeginInvoke((Action)(() => Done(err)));
        });
        t.IsBackground = true; t.Start();
    }

    void Done(Exception err)
    {
        if (err != null)
        {
            MessageBox.Show(this, "2DCAD could not be installed.\n\n" + err.Message, Text, MessageBoxButtons.OK, MessageBoxIcon.Error);
            install.Enabled = cancel.Enabled = desktop.Enabled = true; bar.Visible = false; return;
        }
        if (MessageBox.Show(this, "2DCAD is installed. You can start it from the Start menu" + (desktop.Checked ? " or the desktop" : "") + ".\n\nOpen it now?", Text, MessageBoxButtons.YesNo, MessageBoxIcon.Information) == DialogResult.Yes)
            try { Process.Start(new ProcessStartInfo(Path.Combine(Setup.TargetDir, "2DCAD.exe")) { UseShellExecute = true, WorkingDirectory = Setup.TargetDir }); } catch { }
        Close();
    }
}
