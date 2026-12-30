# Writes the Xcode project for the native Mac app into ../2DCADCAM-Mac. Run build-portable.mjs first: the app is that one file.
#   python3 build-macapp.py
# Then copy 2DCADCAM-Mac out of Google Drive and build it with Xcode or:
#   xcodebuild -project 2DCADCAM.xcodeproj -scheme 2DCADCAM -configuration Release -destination 'generic/platform=macOS' ARCHS="arm64 x86_64" ONLY_ACTIVE_ARCH=NO build
import json, os, plistlib, shutil, subprocess
HERE = os.path.dirname(os.path.abspath(__file__)); ROOT = os.path.join(HERE, '..'); OUT = os.path.join(ROOT, '2DCADCAM-Mac'); SRC = os.path.join(OUT, 'TwoDCADCAM')
os.makedirs(SRC, exist_ok=True); ICONS = os.path.join(SRC, 'Assets.xcassets', 'AppIcon.appiconset'); os.makedirs(ICONS, exist_ok=True); PROJ = os.path.join(OUT, '2DCADCAM.xcodeproj'); os.makedirs(PROJ, exist_ok=True)
def put(path, text):
    with open(path, 'w', encoding='utf-8', newline='\n') as f: f.write(text)

shutil.copyfile(os.path.join(ROOT, '2DCADCAM-Portable', '2DCAD.html'), os.path.join(SRC, 'index.html'))
AGENT = os.path.join(SRC, 'agent'); os.makedirs(AGENT, exist_ok=True) # the MCP server an agent starts, and its tool list (Agent Access)
for n in ('2dcad_mcp.py', 'tools.json', 'README.md'): shutil.copyfile(os.path.join(ROOT, 'app', 'agent', n), os.path.join(AGENT, n))
# The native engine (performance plan 6.2): its code ships in the app; its runtime (Python, OpenCascade, VTK, numpy) is
# downloaded by the app from the public repo igorcutoff/2DCAD-engine, the one for the Mac it runs on, checked against the
# SHA-256 here. A new runtime (mac-build/make-engine.py, uploaded as a new release) is used by changing RUNTIME.
ENGINE = os.path.join(SRC, 'engine'); os.makedirs(ENGINE, exist_ok=True)
for n in ('server.py', 'kernel_native.py'): shutil.copyfile(os.path.join(ROOT, 'native-engine', 'engine', n), os.path.join(ENGINE, n))
RUNTIME = {'id': 'rt1', 'url': 'https://github.com/igorcutoff/2DCAD-engine/releases/download/rt1/',
           'arm64': ('2dcad-runtime-rt1-mac-arm64.tar.xz', '7b0f18e27a2c581b5c6085868ed9b971d4be062a49d175d41fa633fa7faac325', 82360820, 'rt1-mac-arm64'),
           'x86_64': ('2dcad-runtime-rt1-mac-x86_64.tar.xz', 'ef92e2af65aef212808eecdb222cfcbfa5691c93790073f69f9bda55036d11e4', 93919760, 'rt1-mac-x86_64')}

put(os.path.join(SRC, 'App.swift'), r'''// 2DCAD for Mac: the app's one HTML file in a window of its own, with the Mac's own Open and Save windows.
import Cocoa
import CryptoKit
import Network
import Photos
import Security
import UniformTypeIdentifiers
import WebKit

private let appScheme = "cad2d"

/// Hands the app's page to the web view, so it has a steady address and keeps its saved parts between launches.
final class LocalPage: NSObject, WKURLSchemeHandler {
    func webView(_ webView: WKWebView, start task: WKURLSchemeTask) {
        guard let url = task.request.url else { return }
        if url.path == "/api/engine/share" { EngineShare.shared.answer(task); return } // Help > Native Engine for an iPad
        if url.path.hasPrefix("/api/engine/") { NativeEngine.shared.answer(task, url.path); return } // the build worker and Help menu asking for the native engine
        guard url.path == "/" || url.path == "/index.html",
              let file = Bundle.main.url(forResource: "index", withExtension: "html"),
              let data = try? Data(contentsOf: file),
              let ok = HTTPURLResponse(url: url, statusCode: 200, httpVersion: "HTTP/1.1", headerFields: ["Content-Type": "text/html; charset=utf-8", "Content-Length": String(data.count)]) else {
            task.didReceive(HTTPURLResponse(url: url, statusCode: 404, httpVersion: "HTTP/1.1", headerFields: nil)!)
            task.didFinish()
            return
        }
        task.didReceive(ok)
        task.didReceive(data)
        task.didFinish()
    }

    func webView(_ webView: WKWebView, stop task: WKURLSchemeTask) { NativeEngine.shared.stopped(task) }
}

/// The native engine (performance plan 6.2): OpenCascade in a Python process of its own. Its code is in the app's Resources/engine;
/// its runtime (Python, OpenCascade, VTK, numpy) is downloaded by EngineRuntime (until then the page builds every part itself). The page's
/// build worker posts its calls to cad2d://app/api/engine/call, as it posts to /api/engine/call on app/serve.py; this passes
/// them on, with the engine's secret, which the page never holds. Started at the first call (not with the app: most parts never
/// ask for it), stopped with the app; if it stops, the next call starts it again and says its solids are gone, as serve.py does.
final class NativeEngine: @unchecked Sendable {
    static let shared = NativeEngine()
    /// The engine pool (performance plan 3.3 step 2): slot 0 is shared; slot k > 0 (cad2d://app/api/engine/call?slot=k) is
    /// started the first time a call names it, with its own solids; about one per four cores, 1 to 4, as serve.py.
    static let poolSize = max(1, min(4, ProcessInfo.processInfo.activeProcessorCount / 4))
    private static var pool: [Int: NativeEngine] = [:]
    private static let poolLock = NSLock()
    static func slot(_ k: Int) -> NativeEngine? {
        if k == 0 { return shared }
        guard k > 0 && k < poolSize else { return nil }
        poolLock.lock(); defer { poolLock.unlock() }
        if let e = pool[k] { return e }
        let e = NativeEngine(); pool[k] = e; return e
    }
    private static func started(_ k: Int) -> NativeEngine? { if k == 0 { return shared }; poolLock.lock(); defer { poolLock.unlock() }; return pool[k] }
    private static var others: [NativeEngine] { poolLock.lock(); defer { poolLock.unlock() }; return Array(pool.values) }
    private let queue = DispatchQueue(label: "2dcad.engine") // one call at a time, as the engine takes them
    private let lock = NSLock()
    private var proc: Process?, stdin: Pipe?, port = 0, token = "", starts = 0, error: String?, info: [String: Any] = [:], tried = Date.distantPast
    private var running: Process?, onPurpose = false // the engine's process, for interrupt() (under lock); it was ended by the page, so its next call is not told "restarted"
    private var gone = Set<ObjectIdentifier>() // tasks the web view stopped: never answered after that
    private lazy var session: URLSession = { let c = URLSessionConfiguration.ephemeral; c.timeoutIntervalForRequest = 600; c.httpMaximumConnectionsPerHost = 1; return URLSession(configuration: c) }() // keeps its connection to the engine open between calls
    private var folder: URL? { Bundle.main.resourceURL?.appendingPathComponent("engine") }
    private var python: URL? { EngineRuntime.shared.python }
    var installed: Bool { guard let p = python, let f = folder else { return false }; return FileManager.default.isExecutableFile(atPath: p.path) && FileManager.default.fileExists(atPath: f.appendingPathComponent("server.py").path) }
    private var alive: Bool { proc?.isRunning ?? false }

    func isGone(_ task: WKURLSchemeTask) -> Bool { lock.lock(); defer { lock.unlock() }; return gone.remove(ObjectIdentifier(task)) != nil }
    func stopped(_ task: WKURLSchemeTask) { lock.lock(); gone.insert(ObjectIdentifier(task)); lock.unlock() }

    func answer(_ task: WKURLSchemeTask, _ path: String) {
        let body = task.request.httpBody ?? task.request.httpBodyStream.map(readAll) ?? Data()
        let q = task.request.url.flatMap { URLComponents(url: $0, resolvingAgainstBaseURL: false) }?.queryItems ?? []
        let k = Int(q.first { $0.name == "slot" }?.value ?? "0") ?? -1
        let eng = path == "/api/engine/call" ? Self.slot(k) : self
        let stopping = path == "/api/engine/stop" // the page's Cancel: not in the queue, where the call it is to end is still under way
        (stopping ? DispatchQueue.global() : (eng ?? self).queue).async {
            let out: Data
            if path == "/api/engine/info" { var s = self.status(); s["pool"] = Self.poolSize; s["canShare"] = self.installed; s["running"] = (self.alive ? 1 : 0) + Self.others.filter { $0.alive }.count; out = self.json(["ok": true].merging(s) { a, _ in a }) }
            else if path == "/api/engine/call" { out = eng.map { $0.call(body) } ?? self.json(["ok": false, "error": "no engine slot \(k) (the pool has \(Self.poolSize))", "engine": "none"]) }
            else if stopping { out = self.json(["ok": true, "stopped": Self.started(k)?.interrupt() ?? false]) }
            else { out = self.json(["ok": false, "error": "Not found"]) }
            DispatchQueue.main.async {
                self.lock.lock(); let isGone = self.gone.remove(ObjectIdentifier(task)) != nil; self.lock.unlock()
                guard !isGone, let url = task.request.url,
                      let r = HTTPURLResponse(url: url, statusCode: 200, httpVersion: "HTTP/1.1", headerFields: ["Content-Type": "application/json", "Content-Length": String(out.count), "Cache-Control": "no-store"]) else { return }
                task.didReceive(r); task.didReceive(out); task.didFinish()
            }
        }
    }

    private func status() -> [String: Any] {
        var s: [String: Any] = ["installed": installed, "ready": alive, "starting": false, "starts": starts, "error": error ?? NSNull(), "runtime": EngineRuntime.shared.state]
        for (k, v) in info { s[k] = v }
        return s
    }

    private func call(_ body: Data) -> Data {
        guard installed else { return json(["ok": false, "error": "native engine not in this app", "engine": "none"]) }
        if !alive {
            if error != nil && Date().timeIntervalSince(tried) < 30 { return json(["ok": false, "error": "native engine down: \(error!)", "engine": "down"]) }
            lock.lock(); let had = onPurpose ? 0 : starts; onPurpose = false; lock.unlock()
            start()
            if !alive { return json(["ok": false, "error": "native engine down: \(error ?? "it did not start")", "engine": "down"]) }
            if had > 0 { return json(["ok": false, "error": "the native engine stopped and was started again: its solids are gone", "engine": "restarted"]) }
        }
        do { return try forward(body) } catch { return json(["ok": false, "error": "native engine unreachable: \(error.localizedDescription)", "engine": "down"]) }
    }

    /// Starts the engine and waits for it to listen (up to 90 s); error says why not.
    private func start() {
        tried = Date(); stop()
        guard let py = python, let f = folder else { return }
        do {
            let dir = FileManager.default.temporaryDirectory.appendingPathComponent("2dcad-engine-\(UUID().uuidString)")
            try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700]) // only this user can read the secret
            defer { try? FileManager.default.removeItem(at: dir) } // removed once read: the engine read it as it started and this app holds it (plan 3.4.4)
            let tok = dir.appendingPathComponent("token")
            let p = Process(); p.executableURL = py
            p.arguments = ["-E", "-s", "-B", f.appendingPathComponent("server.py").path, "--port", "0", "--token-file", tok.path, "--parallel", "--exit-with-stdin"]
            p.environment = ["PATH": "/usr/bin:/bin:/usr/sbin:/sbin", "HOME": NSHomeDirectory(), "TMPDIR": NSTemporaryDirectory()]
            p.currentDirectoryURL = f
            let input = Pipe(), output = Pipe(); p.standardInput = input; p.standardOutput = output; p.standardError = FileHandle.nullDevice
            try p.run() // stdin stays open to this app: however the app ends, the engine sees it close and stops
            var line = ""; let until = Date().addingTimeInterval(90)
            while !line.contains("\n") && Date() < until && p.isRunning {
                let d = output.fileHandleForReading.availableData; if d.isEmpty { break }
                line += String(decoding: d, as: UTF8.self)
            }
            let first = line.split(separator: "\n").first.map(String.init) ?? ""
            guard first.hasPrefix("ready "), let port = Int(first.dropFirst(6).trimmingCharacters(in: .whitespaces)) else { p.terminate(); throw NSError(domain: "2DCAD", code: 1, userInfo: [NSLocalizedDescriptionKey: "the engine did not start (\(first.isEmpty ? "no answer in time" : first))"]) }
            proc = p; stdin = input; self.port = port; lock.lock(); running = p; lock.unlock()
            token = (try String(contentsOf: tok, encoding: .utf8)).trimmingCharacters(in: .whitespacesAndNewlines)
            starts += 1; error = nil
            if let h = try? JSONSerialization.jsonObject(with: forward(Data(#"{"fn":"hello"}"#.utf8))) as? [String: Any] {
                info = h.filter { ["engine", "occt", "parallel"].contains($0.key) }
            }
        } catch let e { error = e.localizedDescription; proc = nil }
    }

    private func forward(_ body: Data) throws -> Data {
        var r = URLRequest(url: URL(string: "http://127.0.0.1:\(port)/call")!); r.httpMethod = "POST"; r.httpBody = body
        r.setValue("application/json", forHTTPHeaderField: "Content-Type"); r.setValue(token, forHTTPHeaderField: "X-2DCAD-Engine")
        var out: Data?, failed: Error?; let done = DispatchSemaphore(value: 0)
        session.dataTask(with: r) { d, resp, e in
            if let e { failed = e } else if (resp as? HTTPURLResponse)?.statusCode != 200 { failed = NSError(domain: "2DCAD", code: 2, userInfo: [NSLocalizedDescriptionKey: "the engine answered \((resp as? HTTPURLResponse)?.statusCode ?? 0)"]) } else { out = d }
            done.signal()
        }.resume()
        done.wait()
        if let failed { throw failed }
        return out ?? Data()
    }

    /// Ends the engine in the middle of a call (the page's Cancel, when a step of OpenCascade's own does not end); the next call starts it again.
    func interrupt() -> Bool {
        lock.lock(); let p = running; let on = p?.isRunning ?? false; if on { onPurpose = true }; running = nil; lock.unlock()
        guard on, let p else { return false }
        kill(p.processIdentifier, SIGKILL); p.waitUntilExit(); return true
    }
    func stop() { if let p = proc, p.isRunning { p.terminate() }; proc = nil; stdin = nil }
    func stopNow() { for e in [self] + Self.others { _ = e.interrupt() }; queue.sync { stop() }; for e in Self.others { e.queue.sync { e.stop() } } } // every engine of the pool

    private func json(_ o: [String: Any]) -> Data { (try? JSONSerialization.data(withJSONObject: o)) ?? Data("{}".utf8) }
}

/// The native engine for an iPad on the same Tailscale network (performance plan 6.3.1, Help > Native Engine for an iPad...): off until the
/// person turns it on. A second engine process of its own (the iPad's solids are never among this Mac's) listens on this Mac's
/// Tailscale address only, port 51780, and answers only calls that carry the pairing key. It ends with the app, and is started again if it stops.
final class EngineShare: @unchecked Sendable {
    static let shared = EngineShare()
    static let port = 51780
    private let queue = DispatchQueue(label: "2dcad.share"); private var proc: Process?, stdin: Pipe?, address = "", error: String?
    private var on: Bool { get { UserDefaults.standard.bool(forKey: "engineShare") } set { UserDefaults.standard.set(newValue, forKey: "engineShare") } }
    private let keyFile = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0].appendingPathComponent("2DCAD/ipad-key")

    func startIfOn() { queue.async { if self.on { self.start() } } }
    func stopNow() { queue.sync { stop() } }
    private func stop() { if let p = proc, p.isRunning { p.terminationHandler = nil; p.terminate(); p.waitUntilExit() }; proc = nil; stdin = nil; address = "" }

    private func start() {
        guard !(proc?.isRunning ?? false) else { return }; stop(); error = nil
        guard let py = EngineRuntime.shared.python, let f = Bundle.main.resourceURL?.appendingPathComponent("engine") else { error = "the native engine is not here yet"; later(15); return }
        do {
            try FileManager.default.createDirectory(at: keyFile.deletingLastPathComponent(), withIntermediateDirectories: true)
            let p = Process(); p.executableURL = py
            p.arguments = ["-E", "-s", "-B", f.appendingPathComponent("server.py").path, "--share", "--port", String(Self.port), "--token-file", keyFile.path, "--parallel", "--exit-with-stdin"]
            p.environment = ["PATH": "/usr/bin:/bin:/usr/sbin:/sbin", "HOME": NSHomeDirectory(), "TMPDIR": NSTemporaryDirectory()]; p.currentDirectoryURL = f
            let input = Pipe(), output = Pipe(); p.standardInput = input; p.standardOutput = output; p.standardError = FileHandle.nullDevice
            try p.run(); var line = ""; while !line.contains("\n") { let d = output.fileHandleForReading.availableData; if d.isEmpty { break }; line += String(decoding: d, as: UTF8.self) }
            let w = line.split(whereSeparator: { $0 == " " || $0.isNewline }).map(String.init)
            guard w.count == 3, w[0] == "ready" else { p.terminate(); error = w.first == "no-tailscale" ? "Tailscale is not on" : "the engine did not start"; later(15); return }
            proc = p; stdin = input; address = w[2]
            p.terminationHandler = { [weak self] _ in self?.queue.async { guard let self, self.on else { return }; self.start() } } // the iPad's Cancel, or a crash
        } catch let e { error = e.localizedDescription; later(15) }
    }
    private func later(_ s: Double) { queue.asyncAfter(deadline: .now() + s) { if self.on { self.start() } } }

    func answer(_ task: WKURLSchemeTask) {
        let body = task.request.httpBody ?? task.request.httpBodyStream.map(readAll) ?? Data(); let q = (try? JSONSerialization.jsonObject(with: body)) as? [String: Any] ?? [:]
        queue.async {
            if let want = q["on"] as? Bool { self.on = want; if want { self.start() } else { self.stop(); self.error = nil } }
            if q["newKey"] as? Bool == true { self.stop(); try? FileManager.default.removeItem(at: self.keyFile); if self.on { self.start() } } // iPads paired before are refused from now on
            let live = self.proc?.isRunning ?? false; let key = live ? (try? String(contentsOf: self.keyFile, encoding: .utf8)) ?? "" : ""
            let out = (try? JSONSerialization.data(withJSONObject: ["ok": true, "on": self.on, "running": live, "address": self.address, "port": Self.port, "key": key, "error": self.error ?? NSNull()] as [String: Any])) ?? Data()
            DispatchQueue.main.async { guard !NativeEngine.shared.isGone(task), let url = task.request.url, let r = HTTPURLResponse(url: url, statusCode: 200, httpVersion: "HTTP/1.1", headerFields: ["Content-Type": "application/json", "Content-Length": String(out.count), "Cache-Control": "no-store"]) else { return }; task.didReceive(r); task.didReceive(out); task.didFinish() }
        }
    }
}

/// The native engine's runtime (performance plan 6.2): Python, OpenCascade, VTK and numpy, about 600 MB unpacked, downloaded
/// once per Mac from the public repo igorcutoff/2DCAD-engine (mac-build/make-engine.py packs it) instead of being in the app.
/// The app picks the file for the Mac it runs on (Apple Silicon or Intel), checks its SHA-256 against the one written here,
/// unpacks it into ~/Library/Application Support/2DCAD/runtime/<folder> and marks it done; a runtime of another version
/// there is removed once the new one is in. It starts in the background a little after launch; if it fails (no internet,
/// a bad file), parts build in the page as before and it tries again at the next launch.
final class EngineRuntime: NSObject, @unchecked Sendable {
    static let shared = EngineRuntime()
    static let id = "__RT_ID__"
    #if arch(arm64)
    private static let file = ["__RT_ARM__"]
    #else
    private static let file = ["__RT_X86__"]
    #endif
    private let root = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0].appendingPathComponent("2DCAD/runtime")
    private let lock = NSLock()
    private var _state = "missing"
    /// missing, downloading, checking, ready, or failed: <why>
    var state: String { lock.lock(); defer { lock.unlock() }; return _state }
    private func set(_ s: String) { lock.lock(); _state = s; lock.unlock() }
    private var here: URL { root.appendingPathComponent(Self.file[3]) }
    private var done: URL { here.appendingPathComponent(".2dcad-ok") }
    var python: URL? { FileManager.default.fileExists(atPath: done.path) ? here.appendingPathComponent("python/bin/python3") : nil }

    /// At launch: nothing if the runtime is here, otherwise fetch it in the background.
    func prepare() {
        if python != nil { set("ready"); tidy(); return }
        DispatchQueue.global(qos: .utility).asyncAfter(deadline: .now() + 5) { self.fetch() }
    }

    private func fetch() {
        set("downloading")
        guard let url = URL(string: "__RT_URL__" + Self.file[0]) else { return }
        let c = URLSessionConfiguration.ephemeral; c.timeoutIntervalForResource = 3600
        URLSession(configuration: c).downloadTask(with: url) { tmp, resp, err in
            guard let tmp, err == nil, (resp as? HTTPURLResponse)?.statusCode == 200 else { self.set("failed: download \(err?.localizedDescription ?? "answered \((resp as? HTTPURLResponse)?.statusCode ?? 0)")"); return }
            self.install(tmp)
        }.resume()
    }

    private func install(_ file: URL) {
        let fm = FileManager.default
        do {
            set("checking")
            let h = try sha256(file)
            guard h == Self.file[1] else { throw NSError(domain: "2DCAD", code: 3, userInfo: [NSLocalizedDescriptionKey: "the download is not the expected file (SHA-256 \(h.prefix(12))…)"]) }
            try fm.createDirectory(at: root, withIntermediateDirectories: true)
            let part = root.appendingPathComponent(".unpacking-\(UUID().uuidString)"); try fm.createDirectory(at: part, withIntermediateDirectories: true)
            defer { try? fm.removeItem(at: part) }
            let t = Process(); t.executableURL = URL(fileURLWithPath: "/usr/bin/tar"); t.arguments = ["-xJf", file.path, "-C", part.path]
            try t.run(); t.waitUntilExit()
            let got = part.appendingPathComponent(Self.file[3])
            guard t.terminationStatus == 0, fm.isExecutableFile(atPath: got.appendingPathComponent("python/bin/python3").path) else { throw NSError(domain: "2DCAD", code: 4, userInfo: [NSLocalizedDescriptionKey: "the download could not be unpacked"]) }
            if fm.fileExists(atPath: here.path) { try fm.removeItem(at: here) } // a half-made earlier try
            try fm.moveItem(at: got, to: here)
            try Data(Self.id.utf8).write(to: done)
            set("ready"); tidy()
        } catch { set("failed: \(error.localizedDescription)") }
        try? fm.removeItem(at: file)
    }

    /// Runtimes of other versions, and unpacking left over from an app that was stopped, are removed.
    private func tidy() {
        let fm = FileManager.default
        for u in (try? fm.contentsOfDirectory(at: root, includingPropertiesForKeys: nil)) ?? [] where u.lastPathComponent != Self.file[3] {
            if u.lastPathComponent.hasPrefix("rt") || u.lastPathComponent.hasPrefix(".unpacking-") { try? fm.removeItem(at: u) }
        }
    }

    private func sha256(_ u: URL) throws -> String {
        let f = try FileHandle(forReadingFrom: u); defer { try? f.close() }
        var h = SHA256()
        while let d = try f.read(upToCount: 1 << 20), !d.isEmpty { h.update(data: d) }
        return h.finalize().map { String(format: "%02x", $0) }.joined()
    }
}

private func readAll(_ s: InputStream) -> Data {
    var d = Data(); var buf = [UInt8](repeating: 0, count: 65536); s.open(); defer { s.close() }
    while s.hasBytesAvailable { let n = s.read(&buf, maxLength: buf.count); if n <= 0 { break }; d.append(buf, count: n) }
    return d
}

/// The Mac's Open and Save windows for the page (the same requests serve.py answers on a PC and the iPad app answers with its own windows).
/// A part opened or saved here stays linked to its file, so Save writes straight back to it with no window.
@MainActor
final class FileWindows: NSObject, WKScriptMessageHandlerWithReply {
    weak var window: NSWindow?
    private static let linksKey = "2dcadcam.fileLinks"
    private static let readable: Set<String> = ["2dcad", "2dasm", "json", "step", "stp", "dxf", "stl"]
    private static let writable: Set<String> = ["2dcad", "2dasm"]

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage, replyHandler: @escaping @MainActor @Sendable (Any?, String?) -> Void) {
        guard let q = message.body as? [String: Any], let what = q["what"] as? String else { replyHandler(["error": "Unknown request"], nil); return }
        switch what {
        case "ping":
            replyHandler(["ok": true], nil)
        case "clipSet": // sketch Copy: the system clipboard, so it reaches other apps and devices
            NSPasteboard.general.clearContents(); NSPasteboard.general.setString(q["text"] as? String ?? "", forType: .string)
            replyHandler(["ok": true], nil)
        case "clipGet": // sketch Paste
            replyHandler(["text": NSPasteboard.general.string(forType: .string) ?? ""], nil)
        case "open":
            let panel = NSOpenPanel(); panel.canChooseFiles = true; panel.canChooseDirectories = false; panel.allowsMultipleSelection = false
            panel.allowedContentTypes = Self.readable.compactMap { UTType(filenameExtension: $0) }
            present(panel) { ok in
                guard ok, let url = panel.url else { replyHandler(["cancelled": true], nil); return }
                guard Self.readable.contains(url.pathExtension.lowercased()) else { replyHandler(["error": "That is not a 2DCAD, STEP, DXF or STL file"], nil); return }
                var out = Self.read(url)
                if out["error"] == nil, Self.writable.contains(url.pathExtension.lowercased()) { out["token"] = Self.remember(url) }
                replyHandler(out, nil)
            }
        case "reveal": // File Location > Show in Finder
            guard let url = Self.linked(q["token"] as? String) else { replyHandler(Self.gone, nil); return }
            NSWorkspace.shared.activateFileViewerSelecting([url]); replyHandler(["ok": true], nil)
        case "samename": // every file this app has a link to with this name (two files of one name in different places, or both in one Drive folder): one token per file
            guard let name = (q["name"] as? String)?.lowercased(), !name.isEmpty else { replyHandler(["tokens": []], nil); return }
            var seen = Set<String>(), tokens: [String] = []
            for tok in (UserDefaults.standard.dictionary(forKey: Self.linksKey) ?? [:]).keys.sorted() { if let url = Self.linked(tok), url.lastPathComponent.lowercased() == name, seen.insert(url.standardizedFileURL.path).inserted { tokens.append(tok) } }
            replyHandler(["tokens": tokens], nil)
        case "read":
            guard let url = Self.linked(q["token"] as? String) else { replyHandler(Self.gone, nil); return }
            replyHandler(Self.read(url), nil)
        case "near": // a part of an assembly, by name, in the assembly's own folder (as SOLIDWORKS looks there when the part is not where it was)
            guard let name = q["name"] as? String, !name.isEmpty, (name as NSString).lastPathComponent == name else { replyHandler(Self.gone, nil); return }
            guard let asm = Self.linked(q["token"] as? String) else { replyHandler(["error": "this Mac does not know where the assembly's own file is", "gone": true], nil); return }
            let dir = asm.deletingLastPathComponent()
            do { _ = try FileManager.default.contentsOfDirectory(atPath: dir.path) } catch { replyHandler(["error": "macOS did not let 2DCAD look in the folder \(dir.lastPathComponent): \(error.localizedDescription)", "gone": true, "denied": true], nil); return } // macOS can keep an app out of a Google Drive folder even after it opened a file there
            let rel = q["rel"] as? String ?? "" // exactly there (from the assembly's folder), else anywhere below by name
            guard let url = rel.isEmpty ? Self.findInTree(dir, name) : Self.beside(dir, rel, name) else { replyHandler(["error": "\(name) is not in \(dir.lastPathComponent) or the folders below it", "gone": true], nil); return }
            var out = Self.read(url); if out["error"] == nil, Self.writable.contains(url.pathExtension.lowercased()) { out["token"] = Self.remember(url) }
            replyHandler(out, nil)
        case "save":
            guard let url = Self.linked(q["token"] as? String), FileManager.default.fileExists(atPath: url.deletingLastPathComponent().path), let data = Self.payload(q) else { replyHandler(Self.gone, nil); return }
            if !FileManager.default.fileExists(atPath: url.path) { // moved, renamed or deleted: Save never makes a new file at the old place (a Google Drive file kept only online is still listed, so it is not taken for gone)
                let dir = url.deletingLastPathComponent()
                do { _ = try FileManager.default.contentsOfDirectory(atPath: dir.path) } catch { replyHandler(["error": "macOS did not let 2DCAD look in the folder \(dir.lastPathComponent): \(error.localizedDescription)"], nil); return }
                replyHandler(Self.gone, nil); return
            }
            replyHandler(Self.write(data, to: url), nil)
        case "saveas":
            guard let data = Self.payload(q) else { replyHandler(["error": "Nothing to save"], nil); return }
            var name = ((q["name"] as? String) ?? "Part1" as String); name = (name as NSString).lastPathComponent; if name.isEmpty { name = "Part1" }
            if (name as NSString).pathExtension.isEmpty, let ext = q["ext"] as? String { name += ext }
            let panel = NSSavePanel(); panel.nameFieldStringValue = name; panel.canCreateDirectories = true
            let ext = (name as NSString).pathExtension; if !ext.isEmpty, let t = UTType(filenameExtension: ext) { panel.allowedContentTypes = [t] }
            present(panel) { ok in
                guard ok, let url = panel.url else { replyHandler(["cancelled": true], nil); return }
                var out = Self.write(data, to: url)
                if out["error"] == nil, Self.writable.contains(url.pathExtension.lowercased()) { out["token"] = Self.remember(url) }
                replyHandler(out, nil)
            }
        case "savephoto": // a picture of the model straight into the Photos library (asks once for permission to add)
            guard let data = Self.payload(q) else { replyHandler(["error": "Nothing to save"], nil); return }
            let name = ((q["name"] as? String) ?? "2DCAD.png" as String)
            PHPhotoLibrary.requestAuthorization(for: .addOnly) { status in
                guard status == .authorized || status == .limited else {
                    DispatchQueue.main.async { replyHandler(["error": "2DCAD is not allowed to add pictures to Photos. Allow it in Settings, under Privacy, Photos."], nil) }
                    return
                }
                PHPhotoLibrary.shared().performChanges({
                    let made = PHAssetCreationRequest.forAsset(); let o = PHAssetResourceCreationOptions(); o.originalFilename = name
                    made.addResource(with: .photo, data: data, options: o)
                }) { ok, err in
                    DispatchQueue.main.async { replyHandler(ok ? ["name": name] : ["error": err?.localizedDescription ?? "Photos did not take the picture"], nil) }
                }
            }
        case "libpick": // the Library: a folder the person chooses, then its parts and assemblies by plain name
            let panel = NSOpenPanel(); panel.canChooseFiles = false; panel.canChooseDirectories = true; panel.canCreateDirectories = true; panel.allowsMultipleSelection = false; panel.prompt = "Use as Library"; panel.message = "Choose the folder that holds your library of parts and assemblies"
            present(panel) { ok in
                guard ok, let url = panel.url else { replyHandler(["cancelled": true], nil); return }
                replyHandler(["name": url.lastPathComponent, "token": Self.remember(url)], nil)
            }
        case "liblist":
            guard let folder = Self.linked(q["token"] as? String), let names = try? FileManager.default.contentsOfDirectory(atPath: folder.path) else { replyHandler(["error": "The Library folder is no longer there", "gone": true], nil); return }
            let files: [[String: Any]] = names.filter { Self.writable.contains(($0 as NSString).pathExtension.lowercased()) }.sorted { $0.localizedStandardCompare($1) == .orderedAscending }.map { n in
                let at = (try? FileManager.default.attributesOfItem(atPath: folder.appendingPathComponent(n).path))?[.modificationDate] as? Date
                return ["name": n, "mtime": at?.timeIntervalSince1970 ?? 0]
            }
            replyHandler(["name": folder.lastPathComponent, "files": files], nil)
        case "libread", "libsave":
            guard let folder = Self.linked(q["token"] as? String), FileManager.default.fileExists(atPath: folder.path) else { replyHandler(["error": "The Library folder is no longer there", "gone": true], nil); return }
            guard let name = q["name"] as? String, !name.isEmpty, (name as NSString).lastPathComponent == name, Self.writable.contains((name as NSString).pathExtension.lowercased()) else { replyHandler(["error": "Not a 2DCAD part or assembly name"], nil); return }
            let url = folder.appendingPathComponent(name)
            if what == "libread" { var out = Self.read(url); if out["error"] == nil { out["token"] = Self.remember(url) }; replyHandler(out, nil); return }
            guard let data = Self.payload(q) else { replyHandler(["error": "Nothing to save"], nil); return }
            var out = Self.write(data, to: url); if out["error"] == nil { out["token"] = Self.remember(url) }; replyHandler(out, nil)
        default:
            replyHandler(["error": "Unknown request"], nil)
        }
    }

    private func present(_ panel: NSSavePanel, then: @escaping (Bool) -> Void) {
        if let window { panel.beginSheetModal(for: window) { then($0 == .OK) } } else { then(panel.runModal() == .OK) }
    }

    private static var gone: [String: Any] { ["error": "The file is no longer there", "gone": true] }
    private static func payload(_ q: [String: Any]) -> Data? {
        if let base64 = q["data"] as? String { return Data(base64Encoded: base64) }
        return (q["text"] as? String)?.data(using: .utf8)
    }
    private static func remember(_ url: URL) -> String {
        let token = UUID().uuidString; var links = UserDefaults.standard.dictionary(forKey: linksKey) ?? [:]
        links[token] = url.path; UserDefaults.standard.set(links, forKey: linksKey); return token
    }
    /// A file Finder hands over (a double-click on a part or assembly, or one dropped on the app): read and linked as Open does.
    static func opened(_ url: URL) -> [String: Any] {
        guard readable.contains(url.pathExtension.lowercased()) else { return ["error": "That is not a 2DCAD, STEP, DXF or STL file", "name": url.lastPathComponent] }
        var out = read(url); out["name"] = url.lastPathComponent
        if out["error"] == nil, writable.contains(url.pathExtension.lowercased()) { out["token"] = remember(url) }
        return out
    }
    private static func linked(_ token: String?) -> URL? {
        guard let token, let path = UserDefaults.standard.dictionary(forKey: linksKey)?[token] as? String else { return nil }
        return URL(fileURLWithPath: path)
    }
    private static func read(_ url: URL) -> [String: Any] {
        var got: Data? = nil; var problem: NSError?
        NSFileCoordinator().coordinate(readingItemAt: url, options: [], error: &problem) { place in got = try? Data(contentsOf: place) } // a Google Drive file kept only online is brought down first
        guard let data = got ?? (try? Data(contentsOf: url)) else { return gone }
        var out: [String: Any] = ["name": url.lastPathComponent, "path": url.path] // where it is, so two files of the same name can be told apart
        if url.pathExtension.lowercased() == "stl" { out["data"] = data.base64EncodedString() } // mostly binary: as text it would be damaged
        else { out["text"] = String(data: data, encoding: .utf8) ?? String(data: data, encoding: .isoLatin1) ?? "" }
        if let when = (try? url.resourceValues(forKeys: [.contentModificationDateKey]))?.contentModificationDate { out["modified"] = ISO8601DateFormatter().string(from: when) }
        return out
    }
    private static func write(_ data: Data, to url: URL) -> [String: Any] {
        // into the same file (not a new one swapped in), so Google Drive keeps it as the same file and links made on the iPad still reach it
        if FileManager.default.fileExists(atPath: url.path), (try? data.write(to: url)) != nil { return ["name": url.lastPathComponent] }
        do { try data.write(to: url, options: .atomic); return ["name": url.lastPathComponent] } catch { return ["error": error.localizedDescription] }
    }
    /// A file by name in a folder or any folder below it (the assembly's own folder first), as SOLIDWORKS searches for a part that moved.
    /// The part file at the place an assembly remembers, from its own folder ("sub/Nut.2dcad", "../parts/Nut.2dcad"). Part files only. (serve.py beside)
    private static func beside(_ dir: URL, _ rel: String, _ name: String) -> URL? {
        let bits = rel.components(separatedBy: "/"); let up = bits.prefix(while: { $0 == ".." }).count
        guard up <= 8, bits.last == name, name.lowercased().hasSuffix(".2dcad"), !bits.dropFirst(up).contains(where: { $0.isEmpty || $0 == "." || $0 == ".." || $0.contains(":") }) else { return nil }
        let url = dir.standardizedFileURL.appendingPathComponent(rel).standardizedFileURL
        return FileManager.default.fileExists(atPath: url.path) ? url : nil
    }
    private static func findInTree(_ dir: URL, _ name: String) -> URL? {
        let here = dir.appendingPathComponent(name); if FileManager.default.fileExists(atPath: here.path) { return here }
        guard let walk = FileManager.default.enumerator(at: dir, includingPropertiesForKeys: [.isDirectoryKey], options: [.skipsHiddenFiles, .skipsPackageDescendants]) else { return nil }
        var seen = 0
        for case let u as URL in walk { seen += 1; if seen > 20000 { break }; if walk.level > 8 { walk.skipDescendants(); continue }; if u.lastPathComponent.compare(name, options: .caseInsensitive) == .orderedSame { return u } }
        return nil
    }
}

/// Agent Access in the Mac app: an AI agent (through agent/2dcad_mcp.py in the app's Resources) sends calls to this
/// listener on 127.0.0.1 only, with the secret from ~/2DCADCAM/agent-token (the same file serve.py uses). Each call
/// goes to the page's window.cad2dAgent, which runs it only while the person has Tools > Agent Access turned on.
/// Same rules as serve.py: addressed to localhost, no Origin or Sec-Fetch-Site (no web page can call it), JSON, the token.
final class AgentServer {
    static let port: UInt16 = 51779
    static let dataDir = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("2DCADCAM")
    static let tokenFile = dataDir.appendingPathComponent("agent-token")
    static let endpointFile = dataDir.appendingPathComponent("agent-endpoint.json")
    weak var web: WKWebView?
    private var listener: NWListener?
    private let queue = DispatchQueue(label: "2dcad.agent")
    private(set) var token = ""
    private(set) var problem: String?
    private var busy = false
    private var waiting: [(String, String, (Int, Data) -> Void)] = [] // calls run one at a time, as the page's own loop does

    static func makeToken() -> String {
        if let t = try? String(contentsOf: tokenFile, encoding: .utf8).trimmingCharacters(in: .whitespacesAndNewlines), t.count >= 32 { return t }
        try? FileManager.default.createDirectory(at: dataDir, withIntermediateDirectories: true)
        var bytes = [UInt8](repeating: 0, count: 32); _ = SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes)
        let t = Data(bytes).base64EncodedString().replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: "")
        FileManager.default.createFile(atPath: tokenFile.path, contents: Data(t.utf8), attributes: [.posixPermissions: 0o600])
        return t
    }

    func start() {
        token = Self.makeToken()
        do {
            let params = NWParameters.tcp; params.allowLocalEndpointReuse = true
            params.requiredLocalEndpoint = NWEndpoint.hostPort(host: "127.0.0.1", port: NWEndpoint.Port(rawValue: Self.port)!)
            let l = try NWListener(using: params)
            l.newConnectionHandler = { [weak self] c in self?.accept(c) }
            l.stateUpdateHandler = { [weak self] st in
                if case .failed(let e) = st { DispatchQueue.main.async { self?.problem = "Port \(Self.port) is in use (\(e)). Is 2DCAD open twice?" } }
                if case .ready = st { Self.writeEndpoint() }
            }
            l.start(queue: queue); listener = l
        } catch { problem = "The agent listener could not start: \(error)" }
    }
    func stop() { listener?.cancel(); try? FileManager.default.removeItem(at: Self.endpointFile) }
    static func writeEndpoint() {
        let j: [String: Any] = ["port": Int(port), "app": "2DCAD for Mac", "pid": Int(ProcessInfo.processInfo.processIdentifier)]
        if let d = try? JSONSerialization.data(withJSONObject: j) { try? d.write(to: endpointFile) }
    }
    /// What the page's Agent Access window shows: how to connect an agent.
    static func pageInfo() -> String {
        let mcp = Bundle.main.resourceURL?.appendingPathComponent("agent/2dcad_mcp.py").path ?? ""
        let j: [String: Any] = ["app": "2DCAD for Mac", "port": Int(port), "tokenFile": tokenFile.path, "mcp": mcp, "python": "python3"]
        let d = (try? JSONSerialization.data(withJSONObject: j)) ?? Data("{}".utf8)
        return "window.cad2dAgentHost = \(String(data: d, encoding: .utf8) ?? "{}");"
    }

    private func accept(_ c: NWConnection) {
        if case .hostPort(let h, _) = c.endpoint, !["127.0.0.1", "::1"].contains("\(h)".split(separator: "%").first.map(String.init) ?? "") { c.cancel(); return }
        c.start(queue: queue); read(c, Data())
    }
    private func read(_ c: NWConnection, _ got: Data) {
        c.receive(minimumIncompleteLength: 1, maximumLength: 1 << 20) { [weak self] data, _, done, err in
            guard let self else { c.cancel(); return }
            var buf = got; if let data { buf.append(data) }
            if buf.count > 10 * 1024 * 1024 + 65536 { self.send(c, 413, ["error": "Too large"]); return }
            guard let end = buf.range(of: Data("\r\n\r\n".utf8)) else { if done || err != nil { c.cancel() } else { self.read(c, buf) }; return }
            let head = String(data: buf.subdata(in: 0..<end.lowerBound), encoding: .utf8) ?? ""
            var lines = head.components(separatedBy: "\r\n"); let first = lines.removeFirst().split(separator: " ")
            var h: [String: String] = [:]
            for l in lines { if let i = l.firstIndex(of: ":") { h[l[..<i].lowercased()] = l[l.index(after: i)...].trimmingCharacters(in: .whitespaces) } }
            let need = Int(h["content-length"] ?? "0") ?? -1
            if need < 0 || need > 10 * 1024 * 1024 { self.send(c, 413, ["error": "Too large"]); return }
            let body = buf.subdata(in: end.upperBound..<buf.count)
            if body.count < need { if done || err != nil { c.cancel() } else { self.read(c, buf) }; return }
            self.handle(c, first.count > 1 ? String(first[0]) : "", first.count > 1 ? String(first[1]) : "", h, body.prefix(need))
        }
    }
    private func allowed(_ h: [String: String]) -> Bool {
        let host = h["host"] ?? "", auth = h["authorization"] ?? ""
        guard ["localhost:\(Self.port)", "127.0.0.1:\(Self.port)"].contains(host), h["origin"] == nil, h["sec-fetch-site"] == nil,
              (h["content-type"] ?? "").split(separator: ";").first?.trimmingCharacters(in: .whitespaces) == "application/json",
              auth.hasPrefix("Bearer ") else { return false }
        let a = Array(auth.dropFirst(7).trimmingCharacters(in: .whitespaces).utf8), b = Array(token.utf8)
        guard a.count == b.count, !b.isEmpty else { return false }
        var diff: UInt8 = 0; for i in 0..<a.count { diff |= a[i] ^ b[i] }; return diff == 0 // the same time whatever the guess
    }
    private func handle(_ c: NWConnection, _ method: String, _ path: String, _ h: [String: String], _ body: Data) {
        guard method == "POST", path.hasPrefix("/agent/") else { send(c, 404, ["error": "Not found"]); return }
        guard allowed(h) else { send(c, 403, ["error": "Not allowed: calls must come from this computer with the token from the agent-token file"]); return }
        guard let q = (body.isEmpty ? [:] : (try? JSONSerialization.jsonObject(with: body))) as? [String: Any] else { send(c, 400, ["error": "The body must be JSON"]); return }
        switch String(path.dropFirst(7)) {
        case "tools":
            if let u = Bundle.main.resourceURL?.appendingPathComponent("agent/tools.json"), let d = try? Data(contentsOf: u) { sendRaw(c, 200, d) } else { send(c, 500, ["error": "tools.json is missing from the app"]) }
        case "status":
            DispatchQueue.main.async { [weak self] in
                guard let web = self?.web else { self?.send(c, 200, ["app": "2DCAD", "connected": false]); return }
                web.callAsyncJavaScript("return !!(window.app && window.app.agent && window.app.agent.on)", arguments: [:], in: nil, in: .page) { r in
                    let on = (try? r.get()) as? Bool ?? false; self?.send(c, 200, ["app": "2DCAD", "connected": on])
                }
            }
        case "call":
            guard let tool = q["tool"] as? String, (q["args"] == nil || q["args"] is [String: Any]) else { send(c, 400, ["error": "Send {\"tool\": name, \"args\": {...}}"]); return }
            let args = (try? JSONSerialization.data(withJSONObject: q["args"] ?? [String: Any]())).flatMap { String(data: $0, encoding: .utf8) } ?? "{}"
            DispatchQueue.main.async { [weak self] in self?.enqueue(tool, args) { code, data in self?.sendRaw(c, code, data) } }
        default: send(c, 404, ["error": "Not found"])
        }
    }
    private func enqueue(_ tool: String, _ args: String, _ done: @escaping (Int, Data) -> Void) { waiting.append((tool, args, done)); next() }
    private func next() {
        guard !busy, !waiting.isEmpty else { return }
        let (tool, args, done) = waiting.removeFirst(); busy = true
        var finished = false
        let finish: (Int, Data) -> Void = { [weak self] code, data in
            if finished { return }; finished = true; done(code, data); self?.busy = false; self?.next()
        }
        guard let web else { finish(503, Self.json(["ok": false, "error": "2DCAD has no window open"])); return }
        let limit = tool == "save_document" ? 900.0 : 180.0 // Save waits for the person to answer Allow
        DispatchQueue.main.asyncAfter(deadline: .now() + limit) { finish(504, Self.json(["ok": false, "error": "2DCAD did not answer \(tool) in time"])) }
        web.callAsyncJavaScript("if (!window.cad2dAgent) return null; return await window.cad2dAgent(tool, args)", arguments: ["tool": tool, "args": args], in: nil, in: .page) { r in
            switch r {
            case .success(let v):
                guard let text = v as? String, let d = text.data(using: .utf8) else { finish(503, Self.json(["ok": false, "error": "2DCAD is still starting. Try again in a moment."])); return }
                let off = ((try? JSONSerialization.jsonObject(with: d)) as? [String: Any])?["kind"] as? String == "off"
                finish(off ? 503 : 200, d)
            case .failure(let e): finish(500, Self.json(["ok": false, "error": "2DCAD failed to run \(tool): \(e.localizedDescription)"]))
            }
        }
    }
    static func json(_ o: [String: Any]) -> Data { (try? JSONSerialization.data(withJSONObject: o)) ?? Data("{}".utf8) }
    private func send(_ c: NWConnection, _ code: Int, _ o: [String: Any]) { sendRaw(c, code, Self.json(o)) }
    private func sendRaw(_ c: NWConnection, _ code: Int, _ body: Data) {
        let reason = [200: "OK", 400: "Bad Request", 403: "Forbidden", 404: "Not Found", 413: "Payload Too Large", 500: "Internal Server Error", 503: "Service Unavailable", 504: "Gateway Timeout"][code] ?? "Error"
        var out = Data("HTTP/1.1 \(code) \(reason)\r\nContent-Type: application/json\r\nContent-Length: \(body.count)\r\nConnection: close\r\nCache-Control: no-store\r\n\r\n".utf8); out.append(body)
        c.send(content: out, completion: .contentProcessed { _ in c.cancel() })
    }
}

@main
final class AppDelegate: NSObject, NSApplicationDelegate, WKNavigationDelegate, WKUIDelegate, WKDownloadDelegate, WKScriptMessageHandler, NSWindowDelegate {
    private var window: NSWindow!
    private var web: WKWebView!
    private let page = LocalPage()
    private let files = FileWindows()
    private let agent = AgentServer()

    static func main() {
        let app = NSApplication.shared; let delegate = AppDelegate()
        app.delegate = delegate; app.setActivationPolicy(.regular); app.run()
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        NSApp.mainMenu = makeMenu()
        let config = WKWebViewConfiguration()
        config.setURLSchemeHandler(page, forURLScheme: appScheme)
        config.websiteDataStore = .default()
        config.userContentController.addScriptMessageHandler(files, contentWorld: .page, name: "cad2dFiles")
        config.userContentController.add(self, name: "cad2dWindow")
        agent.start() // Agent Access: the page only runs an agent's calls while the person has it turned on
        EngineShare.shared.startIfOn()
        EngineRuntime.shared.prepare() // the native engine's runtime: fetched in the background the first time
        config.userContentController.addUserScript(WKUserScript(source: AgentServer.pageInfo(), injectionTime: .atDocumentStart, forMainFrameOnly: true))
        if #available(macOS 12.3, *) { config.preferences.isElementFullscreenEnabled = true }
        web = WKWebView(frame: .zero, configuration: config)
        web.navigationDelegate = self
        web.uiDelegate = self
        if #available(macOS 13.3, *) { web.isInspectable = true }
        window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 1440, height: 900), styleMask: [.titled, .closable, .miniaturizable, .resizable], backing: .buffered, defer: false)
        window.title = "2DCAD"
        window.titleVisibility = .hidden
        window.minSize = NSSize(width: 900, height: 600)
        window.contentView = web
        window.center()
        window.setFrameAutosaveName("2DCADCAM main window")
        window.makeKeyAndOrderFront(nil)
        files.window = window
        agent.web = web
        window.delegate = self
        web.load(URLRequest(url: URL(string: "\(appScheme)://app/index.html")!))
        NSApp.activate(ignoringOtherApps: true)
        // A Force Touch trackpad sends pressure with every click; a mouse never does. The page's Automatic input mode rotates
        // the view on a drag that comes with pressure, so tell it each time (Safari does this itself; the web view here may not).
        NSEvent.addLocalMonitorForEvents(matching: .pressure) { [weak self] e in
            if e.stage >= 1 { self?.web.evaluateJavaScript("window.cad2dForce && window.cad2dForce()", completionHandler: nil) }
            return e
        }
        // A two-finger twist on the trackpad: the web view here passes on the pinch but not the turn, so hand the turn to the page (degrees, anticlockwise positive).
        NSEvent.addLocalMonitorForEvents(matching: .rotate) { [weak self] e in
            guard let self else { return e }
            if e.phase.contains(.began) { self.turnOwed = 0; self.turnStart = true }
            self.turnOwed += Double(e.rotation)
            if !self.turnQueued { // the trackpad reports the turn far more often than the screen draws: send it about once a frame
                self.turnQueued = true
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.012) { [weak self] in
                    guard let self else { return }
                    let deg = self.turnOwed, start = self.turnStart; self.turnOwed = 0; self.turnStart = false; self.turnQueued = false
                    self.web.evaluateJavaScript("window.cad2dRotate && window.cad2dRotate(\(deg), \(start))", completionHandler: nil)
                }
            }
            return e
        }
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { true }

    private var turnOwed = 0.0, turnStart = false, turnQueued = false // a trackpad twist on its way to the page
    /// Before quitting, the page writes down every open part, a sketch still being drawn included, so nothing is lost.
    private var quitting = false
    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        if quitting { return .terminateNow }
        agent.stop()
        NativeEngine.shared.stopNow(); EngineShare.shared.stopNow()
        quitting = true
        var done = false
        let finish = { if !done { done = true; NSApp.reply(toApplicationShouldTerminate: true) } }
        web.callAsyncJavaScript("await window.cad2dKeepNow?.(); return true", arguments: [:], in: nil, in: .page) { _ in finish() }
        DispatchQueue.main.asyncAfter(deadline: .now() + 3) { finish() }
        return .terminateLater
    }

    /// The page's full-screen button asks for the window's own full screen, which Esc does not leave (the page's full screen always ends on Esc).
    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        if message.name == "cad2dWindow", (message.body as? String) == "toggleFullScreen" { window.toggleFullScreen(nil) }
    }
    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) { webView.reload() } // the page ran out of memory or crashed: load it again, and it opens the parts as they were last kept (an open sketch included) instead of leaving a blank window
    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) { tellFullScreen(); pageReady = true; openWaiting() }

    /// Files Finder asks the app to open (a double-click on a .2dcad or .2dasm file, which Info.plist says this app owns).
    /// They wait until the page has loaded, then open one after another, linked to their files as if chosen with Open.
    private var waiting: [URL] = [], pageReady = false
    func application(_ application: NSApplication, open urls: [URL]) { waiting += urls; openWaiting() }
    private func openWaiting() {
        guard pageReady, let web, !waiting.isEmpty else { return }
        let urls = waiting; waiting = []
        for url in urls {
            web.callAsyncJavaScript("""
                window.cad2dOpenQueue = (window.cad2dOpenQueue || Promise.resolve()).then(async () => {
                  for (let i = 0; i < 600 && !window.app?.openFile; i++) await new Promise((r) => setTimeout(r, 100)); // the app starts once its geometry kernels have loaded
                  if (f.error) { alert('Unable to open ' + (f.name || 'the file') + ': ' + f.error); return; }
                  if (!window.app?.openFile) return;
                  await (window.app.openFromSystem || window.app.openFile).call(window.app, new File([f.data != null ? Uint8Array.from(atob(f.data), (c) => c.charCodeAt(0)) : f.text], f.name), null, f.token ? { token: f.token, name: f.name } : null);
                }).catch((e) => console.warn('Open from Finder', e));
                """, arguments: ["f": FileWindows.opened(url)], in: nil, in: .page, completionHandler: nil)
        }
    }
    func windowDidEnterFullScreen(_ notification: Notification) { tellFullScreen() }
    func windowDidExitFullScreen(_ notification: Notification) { tellFullScreen() }
    func tellFullScreen() {
        let yes = window.styleMask.contains(.fullScreen)
        web.evaluateJavaScript("window.dispatchEvent(new CustomEvent('cad2d-fullscreen', { detail: \(yes) }))", completionHandler: nil)
    }

    /// The usual Mac menus. Shortcuts the page uses itself (Cmd+S, Cmd+Z and so on) reach the page first.
    private func makeMenu() -> NSMenu {
        let bar = NSMenu()
        let appItem = NSMenuItem(); bar.addItem(appItem); let appMenu = NSMenu(); appItem.submenu = appMenu
        appMenu.addItem(withTitle: "About 2DCAD", action: #selector(NSApplication.orderFrontStandardAboutPanel(_:)), keyEquivalent: "")
        appMenu.addItem(.separator())
        appMenu.addItem(withTitle: "Hide 2DCAD", action: #selector(NSApplication.hide(_:)), keyEquivalent: "h")
        let others = appMenu.addItem(withTitle: "Hide Others", action: #selector(NSApplication.hideOtherApplications(_:)), keyEquivalent: "h"); others.keyEquivalentModifierMask = [.command, .option]
        appMenu.addItem(withTitle: "Show All", action: #selector(NSApplication.unhideAllApplications(_:)), keyEquivalent: "")
        appMenu.addItem(.separator())
        appMenu.addItem(withTitle: "Quit 2DCAD", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        let editItem = NSMenuItem(); bar.addItem(editItem); let edit = NSMenu(title: "Edit"); editItem.submenu = edit
        edit.addItem(withTitle: "Cut", action: #selector(NSText.cut(_:)), keyEquivalent: "x")
        edit.addItem(withTitle: "Copy", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
        edit.addItem(withTitle: "Paste", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
        edit.addItem(withTitle: "Select All", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
        let winItem = NSMenuItem(); bar.addItem(winItem); let win = NSMenu(title: "Window"); winItem.submenu = win
        win.addItem(withTitle: "Close Window", action: #selector(NSWindow.performClose(_:)), keyEquivalent: "w")
        win.addItem(withTitle: "Minimize", action: #selector(NSWindow.performMiniaturize(_:)), keyEquivalent: "m")
        win.addItem(withTitle: "Zoom", action: #selector(NSWindow.performZoom(_:)), keyEquivalent: "")
        let full = win.addItem(withTitle: "Enter Full Screen", action: #selector(NSWindow.toggleFullScreen(_:)), keyEquivalent: "f"); full.keyEquivalentModifierMask = [.command, .control]
        NSApp.windowsMenu = win
        return bar
    }

    // MARK: links, downloads (exports such as DXF and STL), and the page's own questions

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction, decisionHandler: @escaping @MainActor @Sendable (WKNavigationActionPolicy) -> Void) {
        if action.shouldPerformDownload { decisionHandler(.download); return }
        guard let url = action.request.url, let scheme = url.scheme?.lowercased() else { decisionHandler(.cancel); return }
        if scheme == appScheme || scheme == "blob" || scheme == "about" || scheme == "data" { decisionHandler(.allow); return }
        if scheme == "http" || scheme == "https" { NSWorkspace.shared.open(url) }
        decisionHandler(.cancel)
    }

    func webView(_ webView: WKWebView, decidePolicyFor response: WKNavigationResponse, decisionHandler: @escaping @MainActor @Sendable (WKNavigationResponsePolicy) -> Void) {
        decisionHandler(response.canShowMIMEType ? .allow : .download)
    }

    func webView(_ webView: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload) { download.delegate = self }
    func webView(_ webView: WKWebView, navigationResponse: WKNavigationResponse, didBecome download: WKDownload) { download.delegate = self }

    func download(_ download: WKDownload, decideDestinationUsing response: URLResponse, suggestedFilename: String, completionHandler: @escaping @MainActor @Sendable (URL?) -> Void) {
        let panel = NSSavePanel(); panel.nameFieldStringValue = suggestedFilename.isEmpty ? "Part" : suggestedFilename; panel.canCreateDirectories = true
        panel.beginSheetModal(for: window) { r in
            guard r == .OK, let url = panel.url else { completionHandler(nil); return }
            try? FileManager.default.removeItem(at: url) // the window already asked whether to replace it
            completionHandler(url)
        }
    }

    func download(_ download: WKDownload, didFailWithError error: Error, resumeData: Data?) {
        let box = NSAlert(); box.messageText = "The file could not be saved."; box.informativeText = error.localizedDescription; box.beginSheetModal(for: window)
    }

    func webView(_ webView: WKWebView, runOpenPanelWith parameters: WKOpenPanelParameters, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping @MainActor @Sendable ([URL]?) -> Void) {
        let panel = NSOpenPanel(); panel.canChooseFiles = true; panel.canChooseDirectories = false; panel.allowsMultipleSelection = parameters.allowsMultipleSelection
        panel.beginSheetModal(for: window) { r in completionHandler(r == .OK ? panel.urls : nil) }
    }

    func webView(_ webView: WKWebView, runJavaScriptAlertPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping @MainActor @Sendable () -> Void) {
        let box = NSAlert(); box.messageText = message; box.beginSheetModal(for: window) { _ in completionHandler() }
    }

    func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping @MainActor @Sendable (Bool) -> Void) {
        let box = NSAlert(); box.messageText = message; box.addButton(withTitle: "OK"); box.addButton(withTitle: "Cancel")
        box.beginSheetModal(for: window) { r in completionHandler(r == .alertFirstButtonReturn) }
    }

    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration, for action: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        if let url = action.request.url, url.scheme == "http" || url.scheme == "https" { NSWorkspace.shared.open(url) }
        return nil
    }
}
'''.replace('__RT_ID__', RUNTIME['id']).replace('__RT_URL__', RUNTIME['url']).replace('__RT_ARM__', '", "'.join(map(str, RUNTIME['arm64']))).replace('__RT_X86__', '", "'.join(map(str, RUNTIME['x86_64']))))

# The icon: the iPad app's icon, in the sizes a Mac asks for.
src_icon = os.path.join(ROOT, '2DCADCAM-iPad', 'TwoDCADCAM', 'Assets.xcassets', 'AppIcon.appiconset', 'icon.png')
images = []
for pt in (16, 32, 128, 256, 512):
    for scale in (1, 2):
        px = pt * scale; name = f'icon_{px}.png'; out = os.path.join(ICONS, name)
        if not os.path.exists(out) or os.path.getmtime(out) < os.path.getmtime(src_icon): subprocess.run(['sips', '-z', str(px), str(px), src_icon, '--out', out], check=True, capture_output=True)
        images.append({'filename': name, 'idiom': 'mac', 'scale': f'{scale}x', 'size': f'{pt}x{pt}'})
put(os.path.join(ICONS, 'Contents.json'), json.dumps({'images': images, 'info': {'author': 'xcode', 'version': 1}}, indent=2))
put(os.path.join(SRC, 'Assets.xcassets', 'Contents.json'), json.dumps({'info': {'author': 'xcode', 'version': 1}}, indent=2))

# Parts and assemblies in Finder: the file types this app owns, each with its own document icon (drawn in icon-designs as file2dcad and
# file2dasm; app/icons holds an .iconset of PNGs for iconutil and a ready-made .icns). Xcode adds these keys to the Info.plist it makes.
DOC_ICONS = os.path.join(ROOT, 'app', 'icons')
for n in ('file2dcad', 'file2dasm'):
    out = os.path.join(SRC, n + '.icns')
    try: subprocess.run(['iconutil', '-c', 'icns', os.path.join(DOC_ICONS, n + '.iconset'), '-o', out], check=True, capture_output=True)
    except (OSError, subprocess.CalledProcessError): shutil.copyfile(os.path.join(DOC_ICONS, n + '.icns'), out) # not on a Mac
# macOS 11 and later (and only this way on macOS 26) draw a document icon from UTTypeIcons, which names an icon set in the
# asset catalogue: each file icon goes in as an image set too, made from the largest PNG of its .iconset.
for n in ('file2dcad', 'file2dasm'): # as a multi-size icon set (like Shapr3D's DocumentIcon), not a single image, which Finder ignores
    shutil.rmtree(os.path.join(SRC, 'Assets.xcassets', n + '.imageset'), ignore_errors=True)
    d = os.path.join(SRC, 'Assets.xcassets', n + '.iconset'); shutil.rmtree(d, ignore_errors=True); shutil.copytree(os.path.join(DOC_ICONS, n + '.iconset'), d)
# A Mac that saw .2dcad/.2dasm files before installing may keep a blank icon for them in /Library/Caches/com.apple.iconservices.store,
# even across restarts: clearing it (sudo rm -rf, then restart) fixes it. Renaming the types does not (tried 2026-12-13).
DOC_TYPES = [('2dcad', 'com.igorcutoff.twodcadcam.part', '2DCAD Part', 'file2dcad'), ('2dasm', 'com.igorcutoff.twodcadcam.assembly', '2DCAD Assembly', 'file2dasm')]
with open(os.path.join(SRC, 'Info.plist'), 'wb') as f:
    plistlib.dump({
        'CFBundleDocumentTypes': [{'CFBundleTypeName': name, 'CFBundleTypeRole': 'Editor', 'LSHandlerRank': 'Owner', 'LSItemContentTypes': [uti], 'CFBundleTypeIconFile': icon, 'CFBundleTypeIconSystemGenerated': True} for ext, uti, name, icon in DOC_TYPES],
        'UTExportedTypeDeclarations': [{'UTTypeIdentifier': uti, 'UTTypeDescription': name, 'UTTypeConformsTo': ['public.data'], 'UTTypeIconFile': icon, 'UTTypeIcons': {'UTTypeIconBackgroundName': icon}, 'UTTypeTagSpecification': {'public.filename-extension': [ext]}} for ext, uti, name, icon in DOC_TYPES],
    }, f)

ID = lambda n: f'{0xB1C2D3E40000000000000000 + n:024X}'
SETTINGS_COMMON = '''ALWAYS_SEARCH_USER_PATHS = NO;
				ENABLE_USER_SCRIPT_SANDBOXING = NO;
				ASSETCATALOG_COMPILER_APPICON_NAME = AppIcon;
				CLANG_ENABLE_MODULES = YES;
				CODE_SIGN_IDENTITY = "-";
				CODE_SIGN_STYLE = Manual;
				COMBINE_HIDPI_IMAGES = YES;
				CURRENT_PROJECT_VERSION = 1;
				ENABLE_HARDENED_RUNTIME = NO;
				GENERATE_INFOPLIST_FILE = YES;
				INFOPLIST_FILE = TwoDCADCAM/Info.plist;
				INFOPLIST_KEY_CFBundleDisplayName = 2DCAD;
				INFOPLIST_KEY_LSApplicationCategoryType = "public.app-category.productivity";
				INFOPLIST_KEY_NSHumanReadableCopyright = "2DCAD";
				INFOPLIST_KEY_NSPrincipalClass = NSApplication;
				INFOPLIST_KEY_NSPhotoLibraryAddUsageDescription = "2DCAD saves pictures of your models in Photos when you choose Save to Photos.";
				LD_RUNPATH_SEARCH_PATHS = "$(inherited) @executable_path/../Frameworks";
				MACOSX_DEPLOYMENT_TARGET = 12.0;
				MARKETING_VERSION = 0.1;
				PRODUCT_BUNDLE_IDENTIFIER = com.igorcutoff.twodcadcam.mac;
				PRODUCT_NAME = 2DCAD;
				SDKROOT = macosx;
				SWIFT_VERSION = 5.0;'''
put(os.path.join(PROJ, 'project.pbxproj'), f'''// !$*UTF8*$!
{{
	archiveVersion = 1;
	classes = {{
	}};
	objectVersion = 56;
	objects = {{

/* Begin PBXBuildFile section */
		{ID(1)} /* App.swift in Sources */ = {{isa = PBXBuildFile; fileRef = {ID(11)} /* App.swift */; }};
		{ID(2)} /* index.html in Resources */ = {{isa = PBXBuildFile; fileRef = {ID(12)} /* index.html */; }};
		{ID(3)} /* Assets.xcassets in Resources */ = {{isa = PBXBuildFile; fileRef = {ID(13)} /* Assets.xcassets */; }};
		{ID(4)} /* agent in Resources */ = {{isa = PBXBuildFile; fileRef = {ID(14)} /* agent */; }};
		{ID(7)} /* engine in Resources */ = {{isa = PBXBuildFile; fileRef = {ID(18)} /* engine */; }};
		{ID(5)} /* file2dcad.icns in Resources */ = {{isa = PBXBuildFile; fileRef = {ID(15)} /* file2dcad.icns */; }};
		{ID(6)} /* file2dasm.icns in Resources */ = {{isa = PBXBuildFile; fileRef = {ID(16)} /* file2dasm.icns */; }};
/* End PBXBuildFile section */

/* Begin PBXFileReference section */
		{ID(10)} /* 2DCAD.app */ = {{isa = PBXFileReference; explicitFileType = wrapper.application; includeInIndex = 0; path = 2DCAD.app; sourceTree = BUILT_PRODUCTS_DIR; }};
		{ID(11)} /* App.swift */ = {{isa = PBXFileReference; lastKnownFileType = sourcecode.swift; path = App.swift; sourceTree = "<group>"; }};
		{ID(12)} /* index.html */ = {{isa = PBXFileReference; lastKnownFileType = text.html; path = index.html; sourceTree = "<group>"; }};
		{ID(13)} /* Assets.xcassets */ = {{isa = PBXFileReference; lastKnownFileType = folder.assetcatalog; path = Assets.xcassets; sourceTree = "<group>"; }};
		{ID(14)} /* agent */ = {{isa = PBXFileReference; lastKnownFileType = folder; path = agent; sourceTree = "<group>"; }};
		{ID(18)} /* engine */ = {{isa = PBXFileReference; lastKnownFileType = folder; path = engine; sourceTree = "<group>"; }};
		{ID(15)} /* file2dcad.icns */ = {{isa = PBXFileReference; lastKnownFileType = image.icns; path = file2dcad.icns; sourceTree = "<group>"; }};
		{ID(16)} /* file2dasm.icns */ = {{isa = PBXFileReference; lastKnownFileType = image.icns; path = file2dasm.icns; sourceTree = "<group>"; }};
		{ID(17)} /* Info.plist */ = {{isa = PBXFileReference; lastKnownFileType = text.plist.xml; path = Info.plist; sourceTree = "<group>"; }};
/* End PBXFileReference section */

/* Begin PBXFrameworksBuildPhase section */
		{ID(20)} /* Frameworks */ = {{
			isa = PBXFrameworksBuildPhase;
			buildActionMask = 2147483647;
			files = (
			);
			runOnlyForDeploymentPostprocessing = 0;
		}};
/* End PBXFrameworksBuildPhase section */

/* Begin PBXGroup section */
		{ID(30)} = {{
			isa = PBXGroup;
			children = (
				{ID(31)} /* TwoDCADCAM */,
				{ID(32)} /* Products */,
			);
			sourceTree = "<group>";
		}};
		{ID(31)} /* TwoDCADCAM */ = {{
			isa = PBXGroup;
			children = (
				{ID(11)} /* App.swift */,
				{ID(12)} /* index.html */,
				{ID(13)} /* Assets.xcassets */,
				{ID(14)} /* agent */,
				{ID(18)} /* engine */,
				{ID(15)} /* file2dcad.icns */,
				{ID(16)} /* file2dasm.icns */,
				{ID(17)} /* Info.plist */,
			);
			path = TwoDCADCAM;
			sourceTree = "<group>";
		}};
		{ID(32)} /* Products */ = {{
			isa = PBXGroup;
			children = (
				{ID(10)} /* 2DCAD.app */,
			);
			name = Products;
			sourceTree = "<group>";
		}};
/* End PBXGroup section */

/* Begin PBXNativeTarget section */
		{ID(40)} /* 2DCADCAM */ = {{
			isa = PBXNativeTarget;
			buildConfigurationList = {ID(60)} /* Build configuration list for PBXNativeTarget "2DCADCAM" */;
			buildPhases = (
				{ID(41)} /* Sources */,
				{ID(20)} /* Frameworks */,
				{ID(42)} /* Resources */,
			);
			buildRules = (
			);
			dependencies = (
			);
			name = 2DCADCAM;
			productName = 2DCAD;
			productReference = {ID(10)} /* 2DCAD.app */;
			productType = "com.apple.product-type.application";
		}};
/* End PBXNativeTarget section */

/* Begin PBXProject section */
		{ID(50)} /* Project object */ = {{
			isa = PBXProject;
			attributes = {{
				BuildIndependentTargetsInParallel = 1;
				LastSwiftUpdateCheck = 2720;
				LastUpgradeCheck = 2720;
			}};
			buildConfigurationList = {ID(61)} /* Build configuration list for PBXProject "2DCADCAM" */;
			compatibilityVersion = "Xcode 14.0";
			developmentRegion = en;
			hasScannedForEncodings = 0;
			knownRegions = (
				en,
				Base,
			);
			mainGroup = {ID(30)};
			productRefGroup = {ID(32)} /* Products */;
			projectDirPath = "";
			projectRoot = "";
			targets = (
				{ID(40)} /* 2DCADCAM */,
			);
		}};
/* End PBXProject section */

/* Begin PBXResourcesBuildPhase section */
		{ID(42)} /* Resources */ = {{
			isa = PBXResourcesBuildPhase;
			buildActionMask = 2147483647;
			files = (
				{ID(2)} /* index.html in Resources */,
				{ID(3)} /* Assets.xcassets in Resources */,
				{ID(4)} /* agent in Resources */,
				{ID(7)} /* engine in Resources */,
				{ID(5)} /* file2dcad.icns in Resources */,
				{ID(6)} /* file2dasm.icns in Resources */,
			);
			runOnlyForDeploymentPostprocessing = 0;
		}};
/* End PBXResourcesBuildPhase section */

/* Begin PBXSourcesBuildPhase section */
		{ID(41)} /* Sources */ = {{
			isa = PBXSourcesBuildPhase;
			buildActionMask = 2147483647;
			files = (
				{ID(1)} /* App.swift in Sources */,
			);
			runOnlyForDeploymentPostprocessing = 0;
		}};
/* End PBXSourcesBuildPhase section */

/* Begin XCBuildConfiguration section */
		{ID(70)} /* Debug */ = {{
			isa = XCBuildConfiguration;
			buildSettings = {{
				ENABLE_TESTABILITY = YES;
				GCC_OPTIMIZATION_LEVEL = 0;
				ONLY_ACTIVE_ARCH = YES;
				SDKROOT = macosx;
				SWIFT_OPTIMIZATION_LEVEL = "-Onone";
			}};
			name = Debug;
		}};
		{ID(71)} /* Release */ = {{
			isa = XCBuildConfiguration;
			buildSettings = {{
				ONLY_ACTIVE_ARCH = NO;
				SDKROOT = macosx;
				SWIFT_COMPILATION_MODE = wholemodule;
			}};
			name = Release;
		}};
		{ID(72)} /* Debug */ = {{
			isa = XCBuildConfiguration;
			buildSettings = {{
				{SETTINGS_COMMON}
			}};
			name = Debug;
		}};
		{ID(73)} /* Release */ = {{
			isa = XCBuildConfiguration;
			buildSettings = {{
				DEPLOYMENT_POSTPROCESSING = YES;
				STRIP_INSTALLED_PRODUCT = YES;
				STRIP_STYLE = debugging;
				{SETTINGS_COMMON}
			}};
			name = Release;
		}};
/* End XCBuildConfiguration section */

/* Begin XCConfigurationList section */
		{ID(60)} /* Build configuration list for PBXNativeTarget "2DCADCAM" */ = {{
			isa = XCConfigurationList;
			buildConfigurations = (
				{ID(72)} /* Debug */,
				{ID(73)} /* Release */,
			);
			defaultConfigurationIsVisible = 0;
			defaultConfigurationName = Release;
		}};
		{ID(61)} /* Build configuration list for PBXProject "2DCADCAM" */ = {{
			isa = XCConfigurationList;
			buildConfigurations = (
				{ID(70)} /* Debug */,
				{ID(71)} /* Release */,
			);
			defaultConfigurationIsVisible = 0;
			defaultConfigurationName = Release;
		}};
/* End XCConfigurationList section */
	}};
	rootObject = {ID(50)} /* Project object */;
}}
''')
put(os.path.join(OUT, 'READ ME.txt'), '''2DCAD for Mac

This is the Xcode project for the native Mac app. It is generated by mac-build/build-macapp.py;
changes made here are lost the next time that script runs.

To build: copy this folder out of Google Drive, then
  xcodebuild -project 2DCADCAM.xcodeproj -scheme 2DCADCAM -configuration Release -destination 'generic/platform=macOS' ARCHS="arm64 x86_64" ONLY_ACTIVE_ARCH=NO build
The app runs on Apple Silicon and Intel Macs with macOS 12 or later.
''')
print('written to', os.path.abspath(OUT))
