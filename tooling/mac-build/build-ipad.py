# Writes the Xcode project for the iPad app into ../2DCADCAM-iPad. Run build-portable.mjs first: the app is that one file.
#   python build-ipad.py
import json, os, shutil, struct, zlib
HERE = os.path.dirname(os.path.abspath(__file__)); ROOT = os.path.join(HERE, '..'); OUT = os.path.join(ROOT, '2DCADCAM-iPad'); SRC = os.path.join(OUT, 'TwoDCADCAM')
os.makedirs(SRC, exist_ok=True); ICONS = os.path.join(SRC, 'Assets.xcassets', 'AppIcon.appiconset'); os.makedirs(ICONS, exist_ok=True); PROJ = os.path.join(OUT, '2DCADCAM.xcodeproj'); os.makedirs(PROJ, exist_ok=True)
def put(path, text):
    with open(path, 'w', encoding='utf-8', newline='\n') as f: f.write(text)

shutil.copyfile(os.path.join(ROOT, '2DCADCAM-Portable', '2DCAD.html'), os.path.join(SRC, 'index.html'))

put(os.path.join(SRC, 'App.swift'), r'''// 2DCAD for iPad: the app's one HTML file, shown full screen in its own window.
import UIKit
import Photos
import Network
import CryptoKit
import UniformTypeIdentifiers
import WebKit

private let appScheme = "cad2d"

/// Hands the app's page to the web view, so it has a steady address and keeps its saved parts between launches.
final class LocalPage: NSObject, WKURLSchemeHandler {
    func webView(_ webView: WKWebView, start task: WKURLSchemeTask) {
        guard let url = task.request.url else { return }
        if url.path.hasPrefix("/api/engine/") { ComputerEngine.shared.answer(task, url.path); return } // the native engine of a paired computer
        guard url.path == "/" || url.path == "/index.html",
              let file = Bundle.main.url(forResource: "index", withExtension: "html"),
              let data = try? Data(contentsOf: file),
              let ok = HTTPURLResponse(url: url, statusCode: 200, httpVersion: "HTTP/1.1", headerFields: ["Content-Type": "text/html; charset=utf-8", "Content-Length": String(data.count)]) else {
            let missing = HTTPURLResponse(url: url, statusCode: 404, httpVersion: "HTTP/1.1", headerFields: nil)!
            task.didReceive(missing)
            task.didFinish()
            return
        }
        task.didReceive(ok)
        task.didReceive(data)
        task.didFinish()
    }

    func webView(_ webView: WKWebView, stop task: WKURLSchemeTask) { ComputerEngine.shared.stopped(task) }
}

private func readAll(_ s: InputStream) -> Data {
    var d = Data(); var buf = [UInt8](repeating: 0, count: 65536); s.open(); defer { s.close() }
    while s.hasBytesAvailable { let n = s.read(&buf, maxLength: buf.count); if n <= 0 { break }; d.append(buf, count: n) }
    return d
}

/// The native engine of a computer on the same Tailscale network (performance plan 6.3.1, Help > Native Engine on a Computer...): the build
/// worker posts to cad2d://app/api/engine/call as in the Mac app, and this passes the calls to the paired computer with the pairing key, which
/// the page never sees again once typed (it is in the Keychain). Only addresses of a Tailscale network are taken (100.64.0.0/10), whose traffic
/// Tailscale encrypts. When the computer is not there, the page is told so and parts build on the iPad as before.
/// The native engine inside this app (performance plan I.5; native-engine/ipad): Engine.framework, loaded and started only when the page first asks. Without it, or if it
/// does not start, the page builds in the browser engine as before. Off for one launch with -insideEngine off (tests).
final class InsideEngine: @unchecked Sendable {
    static let shared = InsideEngine()
    private typealias Start = @convention(c) (UnsafePointer<CChar>, UnsafePointer<CChar>, UnsafePointer<CChar>) -> UnsafePointer<CChar>?
    private typealias Call = @convention(c) (UnsafePointer<CChar>, Int, UnsafeMutablePointer<Int>) -> UnsafeMutablePointer<CChar>?
    private var ask: Call?, free: (@convention(c) (UnsafeMutablePointer<CChar>?) -> Void)?, halt: (@convention(c) () -> Void)?
    /// nil when it runs, else why not. The first time it takes a second or two.
    var problem: String? { lock.lock(); defer { lock.unlock() }; return started }
    private let lock = NSLock()
    private lazy var started: String? = {
        if UserDefaults.standard.string(forKey: "insideEngine") == "off" { return "turned off for this launch" }
        let home = Bundle.main.bundlePath + "/python"
        guard #available(iOS 17.0, *), let h = dlopen(Bundle.main.bundlePath + "/Frameworks/Engine.framework/Engine", RTLD_NOW | RTLD_LOCAL) else { return "not in this app: \(dlerror().map { String(cString: $0) } ?? "needs iPadOS 17")" }
        guard let s = dlsym(h, "engine_start"), let c = dlsym(h, "engine_call"), let f = dlsym(h, "engine_free"), let t = dlsym(h, "engine_stop") else { return "not complete" }
        let caches = NSSearchPathForDirectoriesInDomains(.cachesDirectory, .userDomainMask, true).first ?? NSTemporaryDirectory()
        if let e = unsafeBitCast(s, to: Start.self)(home, NSTemporaryDirectory(), caches + "/engine-\(Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String ?? "0")") { return String(cString: e) }
        ask = unsafeBitCast(c, to: Call.self); free = unsafeBitCast(f, to: (@convention(c) (UnsafeMutablePointer<CChar>?) -> Void).self); halt = unsafeBitCast(t, to: (@convention(c) () -> Void).self); return nil
    }()
    func call(_ body: Data) -> Data? {
        guard problem == nil, let ask, let free else { return nil }; var n = 0
        guard let p = body.withUnsafeBytes({ ask($0.bindMemory(to: CChar.self).baseAddress!, body.count, &n) }) else { return nil }; defer { free(p) }; return Data(bytes: p, count: n)
    }
    func stop() { if problem == nil { halt?() } }
}

final class ComputerEngine: @unchecked Sendable {
    static let shared = ComputerEngine()
    private let queue = DispatchQueue(label: "2dcad.computer"), quick = DispatchQueue(label: "2dcad.computer.quick"); private let lock = NSLock(); private var gone = Set<ObjectIdentifier>()
    private lazy var session: URLSession = { let c = URLSessionConfiguration.ephemeral; c.timeoutIntervalForRequest = 600; c.httpMaximumConnectionsPerHost = 2; c.waitsForConnectivity = false; return URLSession(configuration: c) }()
    private var address: String? { get { UserDefaults.standard.string(forKey: "computerEngine") } set { UserDefaults.standard.set(newValue, forKey: "computerEngine") } }
    private let item: [String: Any] = [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: "2dcad.computerEngine", kSecAttrAccount as String: "key"]
    private var kept: String?
    private var key: String {
        get { if let kept { return kept }; if let k = UserDefaults.standard.string(forKey: "computerKey") { kept = k; return k } // this launch's arguments only, from a Mac paired in Xcode (tests)
            var q = item; q[kSecReturnData as String] = true; var out: AnyObject?; let k = SecItemCopyMatching(q as CFDictionary, &out) == errSecSuccess ? (out as? Data).map { String(decoding: $0, as: UTF8.self) } ?? "" : ""; kept = k; return k }
        set { SecItemDelete(item as CFDictionary); kept = newValue; if !newValue.isEmpty { var q = item; q[kSecValueData as String] = Data(newValue.utf8); q[kSecAttrAccessible as String] = kSecAttrAccessibleWhenUnlockedThisDeviceOnly; SecItemAdd(q as CFDictionary, nil) } }
    }
    func stopped(_ task: WKURLSchemeTask) { lock.lock(); gone.insert(ObjectIdentifier(task)); lock.unlock() }

    func answer(_ task: WKURLSchemeTask, _ path: String) {
        let body = task.request.httpBody ?? task.request.httpBodyStream.map(readAll) ?? Data()
        (path == "/api/engine/call" ? queue : quick).async {
            let out: Data
            switch path {
            case "/api/engine/info": out = self.json(self.info())
            case "/api/engine/link": out = self.json(self.link((try? JSONSerialization.jsonObject(with: body)) as? [String: Any] ?? [:]))
            case "/api/engine/call": out = self.call(body, task.request.url.flatMap { URLComponents(url: $0, resolvingAgainstBaseURL: false)?.queryItems?.first { $0.name == "at" }?.value })
            case "/api/engine/stop" where self.place == .inside: InsideEngine.shared.stop(); out = self.json(["ok": true, "stopped": true])
            case "/api/engine/stop": self.cancelled = Date(); self.heard = .distantPast; out = (try? self.send("/stop", Data("{}".utf8), 5)) ?? self.json(["ok": true, "stopped": false])
            default: out = self.json(["ok": false, "error": "Not found"])
            }
            DispatchQueue.main.async {
                self.lock.lock(); let isGone = self.gone.remove(ObjectIdentifier(task)) != nil; self.lock.unlock()
                guard !isGone, let url = task.request.url, let r = HTTPURLResponse(url: url, statusCode: 200, httpVersion: "HTTP/1.1", headerFields: ["Content-Type": "application/json", "Content-Length": String(out.count), "Cache-Control": "no-store"]) else { return }
                task.didReceive(r); task.didReceive(out); task.didFinish()
            }
        }
    }
    /// Where parts are built: on the paired computer while it answers, else by the engine inside this app.
    private enum Place: String { case computer, inside }
    private var last = Place.computer // where the last call went: a Cancel goes there
    private func info() -> [String: Any] {
        var s = paired(); if s["installed"] as? Bool == true { return s }
        if let e = InsideEngine.shared.problem { s["inside_error"] = e; return s }
        if let e = s["error"] { s["away"] = e; s["error"] = nil }
        s["installed"] = true; s["ready"] = true; s["inside"] = true; s["engine"] = "2DCAD native"; s["parallel"] = true; s["pool"] = 1; return s
    }
    /// `at`: the engine that holds the page's solids; the page changes it only between builds, once info says so.
    private func call(_ body: Data, _ at: String?) -> Data {
        let p = at.flatMap(Place.init) ?? place; place = p
        if p == .inside { return InsideEngine.shared.call(body) ?? json(["ok": false, "error": "the engine in this app did not answer", "engine": "down"]) }
        return far(body)
    }
    private var place: Place { get { lock.lock(); defer { lock.unlock() }; return last } set { lock.lock(); last = newValue; lock.unlock() } }
    /// Whether the paired computer's engine answers now (asked for at most 4 s).
    private func paired() -> [String: Any] {
        guard let a = address, !key.isEmpty else { return ["ok": true, "installed": false, "canLink": true] }
        var s: [String: Any] = ["ok": true, "canLink": true, "computer": a, "installed": false, "ready": false, "pool": 1]
        do {
            let d = try send("/call", Data(#"{"fn":"hello"}"#.utf8), 4); guard let h = try JSONSerialization.jsonObject(with: d) as? [String: Any], h["ok"] as? Bool == true else { s["error"] = "no engine answered"; return s }
            s["installed"] = true; s["ready"] = true; for k in ["engine", "occt", "parallel"] { s[k] = h[k] }
        } catch let e { s["error"] = e.localizedDescription }
        return s
    }
    /// {address, key}: pairs with that computer if its engine answers to the key; {off: true}: forgets it.
    private func link(_ q: [String: Any]) -> [String: Any] {
        if q["off"] as? Bool == true { address = nil; key = ""; return info() }
        let a = (q["address"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines), k = (q["key"] as? String ?? "").uppercased().filter { $0.isLetter || $0.isNumber }
        let n = a.split(separator: ".", omittingEmptySubsequences: false).map { UInt8($0) }; guard n.count == 4, !n.contains(nil), n[0] == 100, (64...127).contains(n[1]!) else { return ["ok": false, "error": "That is not a Tailscale address. It has four numbers and starts with 100, as 2DCAD on the computer shows it."] }
        guard k.count == 24 else { return ["ok": false, "error": "The key has 24 letters and numbers, as 2DCAD on the computer shows it."] }
        let was = (address, key); address = n.map { String($0!) }.joined(separator: "."); key = k; let s = paired(); if s["installed"] as? Bool == true { return s }
        address = was.0; key = was.1; return ["ok": false, "error": s["error"] as? String ?? "The computer did not answer."]
    }
    private func far(_ body: Data) -> Data {
        guard address != nil, !key.isEmpty else { return json(["ok": false, "error": "no computer is paired", "engine": "none"]) }
        if Date().timeIntervalSince(heard) > 5, let e = away() { return json(["ok": false, "error": "the computer's native engine is not reachable: \(e)", "engine": "down"]) } // asked first with a short wait: a computer that went away would be waited for minutes
        if !begun { begun = true; _ = try? send("/call", Data(#"{"fn":"reset"}"#.utf8), 10) } // solids left by this iPad's last session
        let n = tries; for i in 0..<n { // refused: the computer's engine is just starting again after a Cancel
            do { let d = try send("/call", body, 300); heard = Date(); return d } catch let e as URLError where e.code == .cannotConnectToHost && i < n - 1 { Thread.sleep(forTimeInterval: 0.5) } catch let e { return json(["ok": false, "error": "the computer's native engine is not reachable: \(e.localizedDescription)", "engine": "down"]) }
        }
        return json(["ok": false, "error": "the computer's native engine is not reachable", "engine": "down"])
    }
    private var heard = Date.distantPast, begun = false, cancelled = Date.distantPast
    private var tries: Int { Date().timeIntervalSince(cancelled) < 60 ? 20 : 1 } // after a Cancel the computer starts its engine again: waited for; otherwise a refusal means it is not on
    private func away() -> String? { let n = tries; for i in 0..<n { do { _ = try send("/call", Data(#"{"fn":"hello"}"#.utf8), 4); return nil } catch let e as URLError where e.code == .cannotConnectToHost && i < n - 1 { Thread.sleep(forTimeInterval: 0.5) } catch let e { return e.localizedDescription } }; return "it did not start" }
    private func send(_ path: String, _ body: Data, _ limit: Double) throws -> Data {
        guard let a = address, let url = URL(string: "http://\(a):51780\(path)") else { throw URLError(.badURL) }
        var r = URLRequest(url: url); r.httpMethod = "POST"; r.httpBody = body; r.timeoutInterval = limit; r.setValue("application/json", forHTTPHeaderField: "Content-Type"); r.setValue(key, forHTTPHeaderField: "X-2DCAD-Engine")
        var out: Data?, failed: Error?; let done = DispatchSemaphore(value: 0)
        session.dataTask(with: r) { d, resp, e in let c = (resp as? HTTPURLResponse)?.statusCode ?? 0
            if let e { failed = e } else if c != 200 { failed = NSError(domain: "2DCAD", code: c, userInfo: [NSLocalizedDescriptionKey: c == 403 ? "The computer refused the key." : "The computer answered \(c)."]) } else { out = d }; done.signal() }.resume()
        done.wait(); if let failed { throw failed }; return out ?? Data()
    }
    private func json(_ o: [String: Any]) -> Data { (try? JSONSerialization.data(withJSONObject: o)) ?? Data("{}".utf8) }
}

/// The app's own Open and Save windows. Each chosen part keeps a lasting link to its file, so Save can write back to it with no window. Answers the same requests as serve.py does on a PC.
@MainActor
final class FileWindows: NSObject, WKScriptMessageHandlerWithReply, UIDocumentPickerDelegate {
    weak var host: UIViewController?
    private var waiting: ((URL?) -> Void)?
    private var waitingMany: (([URL]) -> Void)? // a window where several files can be picked at once
    private static let linksKey = "2dcadcam.fileLinks"
    private static let foldersKey = "2dcadcam.grantedFolders" // folders the person has chosen in Files: parts of an assembly in them are found by name
    private static let readable: Set<String> = ["2dcad", "2dasm", "json", "step", "stp", "dxf", "stl"]
    private static let writable: Set<String> = ["2dcad", "2dasm", "stl", "step", "stp"] // STL and STEP too: Google Drive never replaces on export (a second file of the same name appears), so the app writes into the remembered file instead

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage, replyHandler: @escaping @MainActor @Sendable (Any?, String?) -> Void) {
        guard let q = message.body as? [String: Any], let what = q["what"] as? String else { replyHandler(["error": "Unknown request"], nil); return }
        let token = q["token"] as? String
        switch what {
        case "ping":
            replyHandler(["ok": true, "folders": true], nil)
        case "clipSet": // sketch Copy: the system clipboard, so it reaches other apps and devices
            UIPasteboard.general.string = q["text"] as? String ?? ""
            replyHandler(["ok": true], nil)
        case "clipGet": // sketch Paste
            replyHandler(["text": UIPasteboard.general.string ?? ""], nil)
        case "open":
            let picker = UIDocumentPickerViewController(forOpeningContentTypes: [.data], asCopy: false) /* .data: Google Drive greys itself out for .item */
            choose(picker) { url in
                guard let url else { replyHandler(["cancelled": true], nil); return }
                guard Self.readable.contains(url.pathExtension.lowercased()) else { replyHandler(["error": "That is not a 2DCAD, STEP, DXF or STL file"], nil); return }
                let link = Self.writable.contains(url.pathExtension.lowercased()) ? Self.remember(url) : nil
                DispatchQueue.global(qos: .userInitiated).async {
                    var out = Self.read(url)
                    if let link, out["error"] == nil { out["token"] = link }
                    DispatchQueue.main.async { replyHandler(out, nil) }
                }
            }
        case "read" where token?.hasPrefix("lib:") == true, "save" where token?.hasPrefix("lib:") == true: // a file from the Library: through its folder
            let parts = token!.split(separator: ":", maxSplits: 2).map(String.init)
            guard parts.count == 3, let folder = Self.linked(parts[1]) else { replyHandler(Self.gone, nil); return }
            let data = what == "save" ? Self.payload(q) : nil
            if what == "save" && data == nil { replyHandler(Self.gone, nil); return }
            DispatchQueue.global(qos: .userInitiated).async {
                let out = Self.inFolder(folder, parts[2], write: data)
                DispatchQueue.main.async { replyHandler(out, nil) }
            }
        case "openmany": // several part files picked at once (Locate Files for an assembly): each read and linked
            guard waiting == nil, waitingMany == nil, let host else { replyHandler(["cancelled": true], nil); return }
            let picker = UIDocumentPickerViewController(forOpeningContentTypes: [.data], asCopy: false) /* .data: Google Drive greys itself out for .item */
            _ = q["near"] // no start folder: a Drive folder handed to the window as its start makes Google Drive show "Content Unavailable" (the Files app, which never does this, has no such problem)
            picker.delegate = self; picker.allowsMultipleSelection = true
            waitingMany = { urls in
                guard !urls.isEmpty else { replyHandler(["cancelled": true], nil); return }
                DispatchQueue.global(qos: .userInitiated).async {
                    var files: [[String: Any]] = []
                    for url in urls where (q["all"] as? Bool == true ? Self.readable : Self.writable).contains(url.pathExtension.lowercased()) { var out = Self.read(url); if out["error"] == nil, let link = DispatchQueue.main.sync(execute: { Self.remember(url) }) { out["token"] = link }; files.append(out) }
                    DispatchQueue.main.async { replyHandler(["files": files], nil) }
                }
            }
            host.present(picker, animated: true)
        case "near": // a part of an assembly, by name, in the assembly's own folder: through the Library folder it came from, or a folder chosen in Files that holds it
            guard let token, let name = q["name"] as? String, !name.isEmpty, (name as NSString).lastPathComponent == name else { replyHandler(Self.gone, nil); return }
            let there = q["rel"] as? String ?? "", bits = there.components(separatedBy: "/") // exactly there (from the assembly's folder); only at or below it: the iPad reads only inside a chosen folder
            if !there.isEmpty, bits.last != name || bits.contains(where: { $0.isEmpty || $0 == "." || $0 == ".." }) { replyHandler(Self.gone, nil); return }
            let want = there.isEmpty ? name : there
            var folderToken: String? = nil, rel = want
            if token.hasPrefix("lib:") {
                let parts = token.split(separator: ":", maxSplits: 2).map(String.init); guard parts.count == 3 else { replyHandler(Self.gone, nil); return }
                folderToken = parts[1]; let sub = (parts[2] as NSString).deletingLastPathComponent; rel = sub.isEmpty ? want : sub + "/" + want
            } else if let asm = Self.linked(token) {
                let dir = asm.deletingLastPathComponent().resolvingSymlinksInPath().standardizedFileURL.path
                for ft in (UserDefaults.standard.stringArray(forKey: Self.foldersKey) ?? []).reversed() {
                    guard let f = Self.linked(ft) else { continue }; let fp = f.resolvingSymlinksInPath().standardizedFileURL.path
                    if dir == fp || dir.hasPrefix(fp + "/") { folderToken = ft; let sub = String(dir.dropFirst(fp.count)).trimmingCharacters(in: CharacterSet(charactersIn: "/")); rel = sub.isEmpty ? want : sub + "/" + want; break }
                }
            }
            guard let ft = folderToken, let folder = Self.linked(ft) else { replyHandler(Self.gone, nil); return }
            DispatchQueue.global(qos: .userInitiated).async {
                var out = Self.inFolder(folder, rel, write: nil)
                if out["error"] == nil { out["token"] = "lib:\(ft):\(rel)"; out["name"] = name }
                DispatchQueue.main.async { replyHandler(out, nil) }
            }
        case "reveal": // File Location > Show in Files: the Files app opened at the file
            guard let url = Self.linked(token), let path = url.path.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed), let link = URL(string: "shareddocuments://" + path) else { replyHandler(Self.gone, nil); return }
            UIApplication.shared.open(link, options: [:]) { ok in replyHandler(["ok": ok], nil) }
        case "samename": // every file this app has a link to with this name (two files of one name in different places, or both in one Drive folder): one token per file
            guard let name = (q["name"] as? String)?.lowercased(), !name.isEmpty else { replyHandler(["tokens": []], nil); return }
            var seen = Set<String>(), tokens: [String] = []
            for tok in (UserDefaults.standard.dictionary(forKey: Self.linksKey) ?? [:]).keys.sorted() { if let url = Self.linked(tok), url.lastPathComponent.lowercased() == name, seen.insert(url.standardizedFileURL.path).inserted { tokens.append(tok) } }
            replyHandler(["tokens": tokens], nil)
        case "read":
            guard let url = Self.linked(token) else { replyHandler(Self.gone, nil); return }
            DispatchQueue.global(qos: .userInitiated).async {
                let out = Self.read(url)
                DispatchQueue.main.async { replyHandler(out, nil) }
            }
        case "save":
            guard let url = Self.linked(token), let data = Self.payload(q) else { replyHandler(Self.gone, nil); return }
            DispatchQueue.global(qos: .userInitiated).async {
                let out = Self.write(data, to: url)
                DispatchQueue.main.async { replyHandler(out, nil) }
            }
        case "saveas":
            guard let data = Self.payload(q) else { replyHandler(["error": "Nothing to save"], nil); return }
            var name = ((q["name"] as? String) ?? "Part1" as String)
            name = (name as NSString).lastPathComponent
            if name.isEmpty { name = "Part1" }
            if (name as NSString).pathExtension.isEmpty, let ext = q["ext"] as? String { name += ext }
            let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
            let temp = folder.appendingPathComponent(name)
            do {
                try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
                try data.write(to: temp)
            } catch { replyHandler(["error": error.localizedDescription], nil); return }
            Self.unlock(temp)
            let picker = UIDocumentPickerViewController(forExporting: [temp], asCopy: false) // moved, not copied: Google Drive and other cloud folders refuse a copy ("The file couldn't be opened"), and a moved file stays reachable for the next Save
            choose(picker) { url in
                try? FileManager.default.removeItem(at: folder)
                guard let url else { replyHandler(["cancelled": true], nil); return }
                var out: [String: Any] = ["name": url.lastPathComponent]
                if Self.writable.contains(url.pathExtension.lowercased()), let link = Self.remember(url) { out["token"] = link }
                replyHandler(out, nil)
            }
        case "pickreplace": // Save As, after Google Drive kept the old file and saved "name (1)": the person picks the old file and it is written over in place
            guard let data = Self.payload(q) else { replyHandler(["error": "Nothing to save"], nil); return }
            let ext = ((q["ext"] as? String) ?? "").lowercased()
            let picker = UIDocumentPickerViewController(forOpeningContentTypes: [.data], asCopy: false) /* .data: Google Drive greys itself out for .item */
            choose(picker) { url in
                guard let url else { replyHandler(["cancelled": true], nil); return }
                if !ext.isEmpty && "." + url.pathExtension.lowercased() != ext { replyHandler(["error": "That is not a \(ext) file"], nil); return }
                let link = Self.remember(url)
                DispatchQueue.global(qos: .userInitiated).async {
                    var out = Self.write(data, to: url)
                    if out["error"] == nil, let link { out["token"] = link }
                    DispatchQueue.main.async { replyHandler(out, nil) }
                }
            }
        case "remove": // the extra "name (1)" copy, once the old file has been replaced
            guard let url = Self.linked(token) else { replyHandler(Self.gone, nil); return }
            DispatchQueue.global(qos: .userInitiated).async {
                let open = url.startAccessingSecurityScopedResource()
                var problem: NSError?; var out: [String: Any] = ["ok": true]
                NSFileCoordinator().coordinate(writingItemAt: url, options: .forDeleting, error: &problem) { place in
                    do { try FileManager.default.removeItem(at: place) } catch { out = ["error": error.localizedDescription] }
                }
                if open { url.stopAccessingSecurityScopedResource() }
                if let problem { out = ["error": problem.localizedDescription] }
                DispatchQueue.main.async { replyHandler(out, nil) }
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
        case "libpick", "pickfolder": // the Library, or Save As: a folder the person chooses in Files (it starts where the part already is)
            let picker = UIDocumentPickerViewController(forOpeningContentTypes: [.folder], asCopy: false)
            _ = q["near"] // no start folder: a Drive folder handed to the window as its start makes Google Drive show "Content Unavailable" (the Files app, which never does this, has no such problem)
            choose(picker) { url in
                guard let url else { replyHandler(["cancelled": true], nil); return }
                guard let link = Self.remember(url) else { replyHandler(["error": "That folder cannot be used"], nil); return }
                var granted = UserDefaults.standard.stringArray(forKey: Self.foldersKey) ?? []; granted.append(link); UserDefaults.standard.set(Array(granted.suffix(40)), forKey: Self.foldersKey)
                replyHandler(["name": url.lastPathComponent, "token": link], nil)
            }
        case "exists": // Save As: is there already a file of this name in the chosen folder?
            guard let token, let folder = Self.linked(token), let name = q["name"] as? String, !name.isEmpty, (name as NSString).lastPathComponent == name else { replyHandler(Self.gone, nil); return }
            DispatchQueue.global(qos: .userInitiated).async {
                let open = folder.startAccessingSecurityScopedResource()
                var there = false; var problem: NSError?
                NSFileCoordinator().coordinate(readingItemAt: folder, options: [], error: &problem) { place in
                    let names = (try? FileManager.default.contentsOfDirectory(atPath: place.path)) ?? []
                    there = names.contains { $0.compare(name, options: .caseInsensitive) == .orderedSame }
                }
                if open { folder.stopAccessingSecurityScopedResource() }
                DispatchQueue.main.async { replyHandler(["exists": there], nil) }
            }
        case "folderwrite": // Save As into the chosen folder: a new file, or over the old one once the person said Replace
            guard let token, let folder = Self.linked(token) else { replyHandler(Self.gone, nil); return }
            guard let name = q["name"] as? String, !name.isEmpty, (name as NSString).lastPathComponent == name, let data = Self.payload(q) else { replyHandler(["error": "Nothing to save"], nil); return }
            DispatchQueue.global(qos: .userInitiated).async {
                var out = Self.inFolder(folder, name, write: data)
                if out["error"] == nil, Self.writable.contains((name as NSString).pathExtension.lowercased()) { out["token"] = "lib:\(token):\(name)" } // Save goes back through the folder, which holds the permission
                DispatchQueue.main.async { replyHandler(out, nil) }
            }
        case "liblist":
            guard let folder = Self.linked(token) else { replyHandler(Self.libGone, nil); return }
            DispatchQueue.global(qos: .userInitiated).async {
                let out = Self.list(folder)
                DispatchQueue.main.async { replyHandler(out, nil) }
            }
        case "libread", "libsave":
            guard let token, let folder = Self.linked(token) else { replyHandler(Self.libGone, nil); return }
            guard let name = q["name"] as? String, !name.isEmpty, (name as NSString).lastPathComponent == name, Self.writable.contains((name as NSString).pathExtension.lowercased()) else { replyHandler(["error": "Not a 2DCAD part or assembly name"], nil); return }
            let data = what == "libsave" ? Self.payload(q) : nil
            if what == "libsave" && data == nil { replyHandler(["error": "Nothing to save"], nil); return }
            DispatchQueue.global(qos: .userInitiated).async {
                var out = Self.inFolder(folder, name, write: data)
                if out["error"] == nil { out["token"] = "lib:\(token):\(name)" } // Save goes back through the folder, which is what holds the permission
                DispatchQueue.main.async { replyHandler(out, nil) }
            }
        default:
            replyHandler(["error": "Unknown request"], nil)
        }
    }

    private nonisolated static var libGone: [String: Any] { ["error": "The Library folder is no longer there", "gone": true] }

    /// The parts and assemblies in a Library folder, while its permission is open.
    private nonisolated static func list(_ folder: URL) -> [String: Any] {
        let open = folder.startAccessingSecurityScopedResource()
        defer { if open { folder.stopAccessingSecurityScopedResource() } }
        var out: [String: Any] = libGone; var problem: NSError?
        NSFileCoordinator().coordinate(readingItemAt: folder, options: [], error: &problem) { place in
            guard let names = try? FileManager.default.contentsOfDirectory(at: place, includingPropertiesForKeys: [.contentModificationDateKey], options: [.skipsHiddenFiles]) else { return }
            let files: [[String: Any]] = names.filter { ["2dcad", "2dasm"].contains($0.pathExtension.lowercased()) }.sorted { $0.lastPathComponent.localizedStandardCompare($1.lastPathComponent) == .orderedAscending }.map { u in
                let at = (try? u.resourceValues(forKeys: [.contentModificationDateKey]))?.contentModificationDate
                return ["name": u.lastPathComponent, "mtime": at?.timeIntervalSince1970 ?? 0]
            }
            out = ["name": folder.lastPathComponent, "files": files]
        }
        if let problem { return ["error": problem.localizedDescription] }
        return out
    }

    /// Reads, or writes (a new file or over an old one), one file in a Library folder, under the folder's permission.
    private nonisolated static func inFolder(_ folder: URL, _ name: String, write data: Data?) -> [String: Any] {
        let open = folder.startAccessingSecurityScopedResource()
        defer { if open { folder.stopAccessingSecurityScopedResource() } }
        let url = folder.appendingPathComponent(name)
        var out: [String: Any] = ["name": name]; var problem: NSError?
        if let data {
            NSFileCoordinator().coordinate(writingItemAt: url, options: .forReplacing, error: &problem) { place in
                do { try data.write(to: place, options: .atomic) } catch { do { try data.write(to: place) } catch { out = ["error": error.localizedDescription] } }
            }
        } else {
            NSFileCoordinator().coordinate(readingItemAt: url, options: [], error: &problem) { place in
                guard let d = try? Data(contentsOf: place) else { out = ["error": "That file is no longer in the Library", "gone": true]; return }
                out["text"] = String(data: d, encoding: .utf8) ?? String(data: d, encoding: .isoLatin1) ?? ""
            }
        }
        if let problem { return ["error": problem.localizedDescription] }
        return out
    }

    private func choose(_ picker: UIDocumentPickerViewController, then: @escaping (URL?) -> Void) {
        guard waiting == nil, let host else { then(nil); return }
        waiting = then
        picker.delegate = self
        picker.allowsMultipleSelection = false
        host.present(picker, animated: true)
    }

    func documentPicker(_ controller: UIDocumentPickerViewController, didPickDocumentsAt urls: [URL]) {
        if let many = waitingMany { waitingMany = nil; many(urls); return }
        let then = waiting; waiting = nil
        then?(urls.first)
    }

    func documentPickerWasCancelled(_ controller: UIDocumentPickerViewController) {
        if let many = waitingMany { waitingMany = nil; many([]); return }
        let then = waiting; waiting = nil
        then?(nil)
    }

    private nonisolated static var gone: [String: Any] { ["error": "The file is no longer there", "gone": true] }

    /// The folder a linked file (or Library file) is in, so Save As opens there.
    private static func place(of token: String) -> URL? {
        if token.hasPrefix("lib:") { let parts = token.split(separator: ":", maxSplits: 2).map(String.init); return parts.count == 3 ? linked(parts[1]) : nil }
        return linked(token)?.deletingLastPathComponent()
    }

    /// A file about to be handed to another app's folder (Google Drive, Dropbox...): readable by it while the iPad is unlocked.
    static func unlock(_ file: URL) {
        try? FileManager.default.setAttributes([.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication], ofItemAtPath: file.path)
    }

    private static func payload(_ q: [String: Any]) -> Data? {
        if let base64 = q["data"] as? String { return Data(base64Encoded: base64) }
        return (q["text"] as? String)?.data(using: .utf8)
    }

    private static func remember(_ url: URL) -> String? {
        let open = url.startAccessingSecurityScopedResource()
        defer { if open { url.stopAccessingSecurityScopedResource() } }
        guard let mark = try? url.bookmarkData(options: [], includingResourceValuesForKeys: nil, relativeTo: nil) else { return nil }
        let token = UUID().uuidString
        var links = UserDefaults.standard.dictionary(forKey: linksKey) ?? [:]
        links[token] = mark
        UserDefaults.standard.set(links, forKey: linksKey)
        return token
    }

    private static func linked(_ token: String?) -> URL? {
        guard let token, var links = UserDefaults.standard.dictionary(forKey: linksKey), let mark = links[token] as? Data else { return nil }
        var stale = false
        guard let url = try? URL(resolvingBookmarkData: mark, options: [], relativeTo: nil, bookmarkDataIsStale: &stale) else { return nil }
        if stale {
            let open = url.startAccessingSecurityScopedResource()
            if let fresh = try? url.bookmarkData(options: [], includingResourceValuesForKeys: nil, relativeTo: nil) {
                links[token] = fresh
                UserDefaults.standard.set(links, forKey: linksKey)
            }
            if open { url.stopAccessingSecurityScopedResource() }
        }
        return url
    }

    private nonisolated static func read(_ url: URL) -> [String: Any] {
        let open = url.startAccessingSecurityScopedResource()
        defer { if open { url.stopAccessingSecurityScopedResource() } }
        var problem: NSError?
        var out: [String: Any] = gone
        NSFileCoordinator().coordinate(readingItemAt: url, options: [], error: &problem) { place in
            guard FileManager.default.fileExists(atPath: place.path) else { out = gone; return } // moved or deleted: the assembly offers Locate
            do {
                let data = try Data(contentsOf: place)
                out = ["name": url.lastPathComponent, "path": place.path] // where it is, so two files of the same name can be told apart
                if url.pathExtension.lowercased() == "stl" { out["data"] = data.base64EncodedString() } // mostly binary: as text it would be damaged
                else { out["text"] = String(data: data, encoding: .utf8) ?? String(data: data, encoding: .isoLatin1) ?? "" }
                if let when = (try? place.resourceValues(forKeys: [.contentModificationDateKey]))?.contentModificationDate { out["modified"] = ISO8601DateFormatter().string(from: when) }
            } catch { out = ["error": error.localizedDescription] }
        }
        if let problem { return ["error": problem.localizedDescription] }
        return out
    }

    private nonisolated static func write(_ data: Data, to url: URL) -> [String: Any] {
        let open = url.startAccessingSecurityScopedResource()
        defer { if open { url.stopAccessingSecurityScopedResource() } }
        var problem: NSError?
        var out: [String: Any] = ["name": url.lastPathComponent, "path": url.path] // the path goes into the diagnostics log, so a Save that lands somewhere unexpected can be seen
        NSFileCoordinator().coordinate(writingItemAt: url, options: .forReplacing, error: &problem) { place in
            // in place, so it stays the same file (a cloud folder such as Google Drive takes a replaced file for a new one and loses the link); atomic only if that fails
            do {
                do { try data.write(to: place) } catch { try data.write(to: place, options: .atomic) }
            } catch { out = ["error": error.localizedDescription] }
        }
        if let problem { return ["error": problem.localizedDescription] }
        return out
    }
}

/// Agent Access on the iPad (Tools > Agent Access...). While the person has it on, an AI agent on a Mac that is paired with
/// this iPad in Xcode (agent/2dcad_mcp.py --ipad) sends calls to port 51779 over that Mac's own link to the iPad (CoreDevice,
/// by cable or Wi-Fi). Only that link's addresses (fd00::/8) and the iPad itself are let in, and every call must be signed
/// with the key in this app's Library folder, which only a Mac paired with the iPad can read (devicectl): the key itself never
/// travels, and a signed call is good once, for two minutes. Each call goes to the page's window.cad2dAgent, as in the Mac
/// app. Off: nothing listens. On: the iPad does not lock by itself (an agent at work is not touching the screen).
/// A Mac paired with the iPad can also start 2DCAD with Agent Access on, and open a file it copied into the app's
/// Documents/AgentInbox, by launching it with -agentAccess YES [-agentOpen NAME] (mac-build/ipad-agent-start.py): only a
/// paired Mac can launch an app with arguments, so this gives nothing to anyone who could not already install the app.
final class AgentServer: NSObject, WKScriptMessageHandlerWithReply {
    static let port: UInt16 = 51779
    static let dir = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0].appendingPathComponent("2DCADCAM")
    static let tokenFile = dir.appendingPathComponent("agent-token")
    static let launchedOn = UserDefaults.standard.bool(forKey: "agentAccess") // this launch's arguments only (not kept)
    private var toOpen = UserDefaults.standard.string(forKey: "agentOpen").map { ($0 as NSString).lastPathComponent }
    weak var web: WKWebView?
    private var listener: NWListener?
    private var wanted = false
    private let queue = DispatchQueue(label: "2dcad.agent")
    private var key = Data()
    private var seen: [String: Date] = [:] // signatures used in the last few minutes, so a copied call is not run twice
    private var busy = false
    private var waiting: [(String, String, (Int, Data) -> Void)] = []

    static func makeToken() -> String {
        if let t = try? String(contentsOf: tokenFile, encoding: .utf8).trimmingCharacters(in: .whitespacesAndNewlines), t.count >= 32 { return t }
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        var bytes = [UInt8](repeating: 0, count: 32); _ = SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes)
        let t = Data(bytes).base64EncodedString().replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: "")
        FileManager.default.createFile(atPath: tokenFile.path, contents: Data(t.utf8), attributes: [.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication])
        return t
    }
    /// What the page's Agent Access window shows.
    static func pageInfo() -> String {
        let j: [String: Any] = ["app": "2DCAD for iPad", "ipad": true, "autoOn": launchedOn, "port": Int(port), "tokenFile": "Library/Application Support/2DCADCAM/agent-token", "mcp": "/Applications/2DCAD.app/Contents/Resources/agent/2dcad_mcp.py", "python": "python3"]
        let d = (try? JSONSerialization.data(withJSONObject: j)) ?? Data("{}".utf8)
        return "window.cad2dAgentHost = \(String(data: d, encoding: .utf8) ?? "{}");"
    }

    /// The page turns listening on and off: {on: true|false}. The answer says whether it listens, or why not.
    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage, replyHandler: @escaping @MainActor @Sendable (Any?, String?) -> Void) {
        if ((message.body as? [String: Any])?["take"] as? Bool) == true { // the file the paired Mac asked to open, once
            guard Self.launchedOn, let name = toOpen else { replyHandler([String: Any](), nil); return }
            toOpen = nil
            let docs = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0].appendingPathComponent("AgentInbox").appendingPathComponent(name)
            if let d = try? Data(contentsOf: docs) { if let text = String(data: d, encoding: .utf8) { replyHandler(["name": name, "text": text], nil) } else { replyHandler(["name": name, "base64": d.base64EncodedString()], nil) } } else { replyHandler(["error": "\(name) is not in the app's AgentInbox folder"], nil) }
            return
        }
        let on = ((message.body as? [String: Any])?["on"] as? Bool) ?? false
        wanted = on; UIApplication.shared.isIdleTimerDisabled = on
        if !on { stop(); replyHandler(["ok": true, "listening": false], nil); return }
        start { problem in replyHandler(problem == nil ? ["ok": true, "listening": true, "port": Int(Self.port)] : ["ok": false, "error": problem!], nil) }
    }
    private func start(_ done: @escaping @MainActor (String?) -> Void) {
        if listener != nil { done(nil); return }
        key = Data(Self.makeToken().utf8)
        do {
            let params = NWParameters.tcp; params.allowLocalEndpointReuse = true
            let l = try NWListener(using: params, on: NWEndpoint.Port(rawValue: Self.port)!)
            var answered = false
            let answer: (String?) -> Void = { p in DispatchQueue.main.async { if !answered { answered = true; done(p) } } }
            l.newConnectionHandler = { [weak self] c in self?.accept(c) }
            l.stateUpdateHandler = { [weak self, weak l] st in
                switch st {
                case .ready: answer(nil)
                case .failed(let e):
                    answer("Port \(Self.port) could not be opened (\(e))")
                    DispatchQueue.main.async { // the iPad stopped it (the app went to the background): listen again once it can
                        guard let self, let l, self.listener === l else { return }
                        self.listener = nil; l.cancel()
                        if self.wanted { DispatchQueue.main.asyncAfter(deadline: .now() + 2) { if self.wanted { self.start { _ in } } } }
                    }
                default: break
                }
            }
            listener = l; l.start(queue: queue)
        } catch { done("Agent Access could not start listening: \(error)") }
    }
    private func stop() { listener?.cancel(); listener = nil }

    private static func letIn(_ e: NWEndpoint) -> Bool {
        guard case .hostPort(let h, _) = e else { return false }
        switch h {
        case .ipv6(let a): let b = [UInt8](a.rawValue); return a.isLoopback || (b.count == 16 && (b[0] & 0xfe) == 0xfc)
        case .ipv4(let a): return a.isLoopback
        default: return false
        }
    }
    private func accept(_ c: NWConnection) {
        guard Self.letIn(c.endpoint) else { c.cancel(); return }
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
            self.handle(c, first.count > 1 ? String(first[0]) : "", first.count > 1 ? String(first[1]) : "", h, Data(body.prefix(need)))
        }
    }
    /// Signed with the key: HMAC-SHA256 of "time\nnonce\npath\nbody" (the nonce is new for every call), time within two minutes
    /// of the iPad's clock, each signature once.
    private func allowed(_ path: String, _ h: [String: String], _ body: Data) -> Bool {
        guard h["origin"] == nil, h["sec-fetch-site"] == nil, !key.isEmpty,
              (h["content-type"] ?? "").split(separator: ";").first?.trimmingCharacters(in: .whitespaces) == "application/json",
              let ts = h["x-2dcad-time"], let t = Double(ts), abs(Date().timeIntervalSince1970 - t) <= 120,
              let nonce = h["x-2dcad-nonce"], nonce.count >= 16, nonce.count <= 64,
              let sigHex = h["x-2dcad-sig"], sigHex.count == 64, seen[sigHex] == nil else { return false }
        var sig = Data(); var i = sigHex.startIndex
        while i < sigHex.endIndex { let j = sigHex.index(i, offsetBy: 2); guard let b = UInt8(sigHex[i..<j], radix: 16) else { return false }; sig.append(b); i = j }
        var msg = Data("\(ts)\n\(nonce)\n\(path)\n".utf8); msg.append(body)
        guard HMAC<SHA256>.isValidAuthenticationCode(sig, authenticating: msg, using: SymmetricKey(data: key)) else { return false }
        let now = Date(); seen = seen.filter { now.timeIntervalSince($0.value) < 300 }; seen[sigHex] = now
        return true
    }
    private func handle(_ c: NWConnection, _ method: String, _ path: String, _ h: [String: String], _ body: Data) {
        guard method == "POST", path.hasPrefix("/agent/") else { send(c, 404, ["error": "Not found"]); return }
        guard allowed(path, h, body) else { send(c, 403, ["error": "Not allowed: calls must be signed with the key from this iPad, by a Mac paired with it"]); return }
        guard let q = (body.isEmpty ? [:] : (try? JSONSerialization.jsonObject(with: body))) as? [String: Any] else { send(c, 400, ["error": "The body must be JSON"]); return }
        switch String(path.dropFirst(7)) {
        case "status":
            DispatchQueue.main.async { [weak self] in
                guard let web = self?.web else { self?.send(c, 200, ["app": "2DCAD for iPad", "connected": false]); return }
                web.callAsyncJavaScript("return !!(window.app && window.app.agent && window.app.agent.on)", arguments: [:], in: nil, in: .page) { r in
                    let on = (try? r.get()) as? Bool ?? false; self?.send(c, 200, ["app": "2DCAD for iPad", "connected": on])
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

final class AppViewController: UIViewController, WKNavigationDelegate, WKDownloadDelegate, WKUIDelegate, UIGestureRecognizerDelegate {
    private var web: WKWebView!
    private let page = LocalPage()
    private let files = FileWindows()
    private let agent = AgentServer()
    private var saving: URL?

    override func loadView() {
        let config = WKWebViewConfiguration()
        config.setURLSchemeHandler(page, forURLScheme: appScheme)
        config.websiteDataStore = .default()
        config.userContentController.addScriptMessageHandler(files, contentWorld: .page, name: "cad2dFiles")
        config.userContentController.addScriptMessageHandler(agent, contentWorld: .page, name: "cad2dAgentLink")
        config.userContentController.addUserScript(WKUserScript(source: AgentServer.pageInfo(), injectionTime: .atDocumentStart, forMainFrameOnly: true))
        // The iPad greys out .2dcad files when the page filters by extension, so the Open window lists every file and the app refuses what it cannot read.
        let openAny = "document.querySelectorAll('input[type=file]').forEach(function(i){i.accept='application/octet-stream'})"
        config.userContentController.addUserScript(WKUserScript(source: openAny, injectionTime: .atDocumentEnd, forMainFrameOnly: true))
        web = WKWebView(frame: .zero, configuration: config)
        web.navigationDelegate = self
        web.uiDelegate = self
        web.scrollView.isScrollEnabled = false
        web.scrollView.bounces = false
        web.scrollView.contentInsetAdjustmentBehavior = .never
        web.isOpaque = true
        web.backgroundColor = .white
        if #available(iOS 16.4, *) { web.isInspectable = true }
        agent.web = web
        view = web
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        files.host = self
        NotificationCenter.default.addObserver(self, selector: #selector(keyFocus), name: UIApplication.didBecomeActiveNotification, object: nil)
        addTrackpad()
        web.load(URLRequest(url: URL(string: "\(appScheme)://app/index.html")!))
        stopScribble(web)
    }

    // MARK: Magic Keyboard trackpad. iPadOS keeps two-finger scrolling, pinching, twisting and the two-finger click on a
    // trackpad from the page (a click arrives as a plain left click, the rest not at all). These recognizers take only
    // trackpad input (never a finger or the Pencil, which keep their own handling) and pass each on to the page, which
    // treats it as the Mac app treats a Mac trackpad: two fingers rotate, Shift + two fingers pan, pinch zooms, twist rolls.
    private func addTrackpad() {
        let scroll = UIPanGestureRecognizer(target: self, action: #selector(padScroll(_:)))
        scroll.allowedScrollTypesMask = .continuous; scroll.allowedTouchTypes = [] // scrolling on the trackpad only, never a finger drag
        let pointer = [NSNumber(value: UITouch.TouchType.indirectPointer.rawValue)]
        let pinch = UIPinchGestureRecognizer(target: self, action: #selector(padPinch(_:))); pinch.allowedTouchTypes = pointer
        let twist = UIRotationGestureRecognizer(target: self, action: #selector(padTwist(_:))); twist.allowedTouchTypes = pointer
        let right = UITapGestureRecognizer(target: self, action: #selector(padRight(_:))); right.buttonMaskRequired = .secondary
        for g in [scroll, pinch, twist, right] as [UIGestureRecognizer] { g.delegate = self; web.addGestureRecognizer(g) }
    }
    func gestureRecognizer(_ g: UIGestureRecognizer, shouldRecognizeSimultaneouslyWith other: UIGestureRecognizer) -> Bool { true }
    private var lastScroll = CGPoint.zero, lastScale: CGFloat = 1, lastTurn: CGFloat = 0, turnStart = true
    private func toPage(_ kind: String, _ g: UIGestureRecognizer, _ a: Double, _ b: Double) {
        let p = g.location(in: web); let shift = g.modifierFlags.contains(.shift) ? 1 : 0
        web.evaluateJavaScript("window.cad2dTrackpad && window.cad2dTrackpad('\(kind)', \(p.x), \(p.y), \(a), \(b), \(shift))", completionHandler: nil)
    }
    @objc private func padScroll(_ g: UIPanGestureRecognizer) {
        if g.state == .began { lastScroll = .zero }
        guard g.state == .began || g.state == .changed else { return }
        let t = g.translation(in: web); let d = CGPoint(x: t.x - lastScroll.x, y: t.y - lastScroll.y); lastScroll = t
        if d != .zero { toPage("scroll", g, Double(-d.x), Double(-d.y)) }
    }
    @objc private func padPinch(_ g: UIPinchGestureRecognizer) {
        if g.state == .began { lastScale = 1 }
        guard g.state == .began || g.state == .changed, g.scale > 0 else { return }
        let step = -100 * log(Double(g.scale / lastScale)); lastScale = g.scale // as a Mac reports a pinch: a wheel step with Ctrl
        if step != 0 { toPage("pinch", g, step, 0) }
    }
    @objc private func padTwist(_ g: UIRotationGestureRecognizer) {
        if g.state == .began { lastTurn = 0; turnStart = true }
        guard g.state == .began || g.state == .changed else { return }
        let deg = -Double(g.rotation - lastTurn) * 180 / .pi; lastTurn = g.rotation // the page takes anticlockwise as positive
        toPage("twist", g, deg, turnStart ? 1 : 0); turnStart = false
    }
    @objc private func padRight(_ g: UITapGestureRecognizer) { if g.state == .ended { toPage("secondary", g, 0, 0) } }
    /// The Magic Keyboard has no Esc key: iPadOS gives Escape for Cmd-period, which the page may never see as Escape.
    /// It is taken here and passed on (window.cad2dEscape), so it ends a sketch tool as Esc does on a Mac.
    override var keyCommands: [UIKeyCommand]? {
        let period = UIKeyCommand(input: ".", modifierFlags: .command, action: #selector(escapeKey)); period.wantsPriorityOverSystemBehavior = true; period.discoverabilityTitle = "Escape"
        let esc = UIKeyCommand(input: UIKeyCommand.inputEscape, modifierFlags: [], action: #selector(escapeKey)); esc.wantsPriorityOverSystemBehavior = true
        return [period, esc]
    }
    @objc private func escapeKey() { web.evaluateJavaScript("window.cad2dEscape && window.cad2dEscape()", completionHandler: nil) }

    /// Apple Pencil handwriting (Scribble) makes iPadOS hold back every Pencil touch on the page, to see whether it is
    /// writing: taps came late, double taps were missed and keys of the app's number pad lagged. The app has its own number
    /// pad and keyboard, so handwriting is switched off for this page only. A finger was never affected.
    private func stopScribble(_ view: UIView) {
        for i in view.interactions where i is UIScribbleInteraction || String(describing: type(of: i)).contains("ScribbleInteraction") { view.removeInteraction(i) } // the indirect kind is generic, so it is matched by name
        for v in view.subviews { stopScribble(v) }
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) { webView.reload() } // the page ran out of memory or crashed: load it again, and it opens the parts as they were last kept (an open sketch included) instead of leaving a blank window
    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        stopScribble(webView) // the page's view can be rebuilt while it loads
        DispatchQueue.main.asyncAfter(deadline: .now() + 1) { [weak self] in if let self { self.stopScribble(self.web); self.keyFocus() } }
    }
    /// A hardware keyboard types into the page only once the page's view has the keyboard focus, which iPadOS gives it on
    /// the first touch. Until then the first value typed into a Modify box went nowhere, so the page is given it at load and
    /// whenever the app comes back to the front.
    @objc private func keyFocus() { guard let web, web.window != nil, !web.isFirstResponder else { return }; if let content = web.scrollView.subviews.first(where: { String(describing: type(of: $0)).contains("WKContentView") }) { _ = content.becomeFirstResponder() } else { _ = web.becomeFirstResponder() } }

    override var prefersStatusBarHidden: Bool { true }
    override var prefersHomeIndicatorAutoHidden: Bool { true }

    // MARK: Save As: the page "downloads" a file, and the iPad's own window puts it in Files.

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        if action.shouldPerformDownload { decisionHandler(.download); return }
        guard let url = action.request.url, let scheme = url.scheme?.lowercased() else { decisionHandler(.cancel); return }
        if scheme == appScheme || scheme == "blob" || scheme == "about" || scheme == "data" { decisionHandler(.allow); return }
        if scheme == "http" || scheme == "https" { UIApplication.shared.open(url) }
        decisionHandler(.cancel)
    }

    func webView(_ webView: WKWebView, decidePolicyFor response: WKNavigationResponse, decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void) {
        decisionHandler(response.canShowMIMEType ? .allow : .download)
    }

    func webView(_ webView: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload) { download.delegate = self }
    func webView(_ webView: WKWebView, navigationResponse: WKNavigationResponse, didBecome download: WKDownload) { download.delegate = self }

    func download(_ download: WKDownload, decideDestinationUsing response: URLResponse, suggestedFilename: String, completionHandler: @escaping (URL?) -> Void) {
        let name = suggestedFilename.isEmpty ? "Part" : suggestedFilename
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        try? FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        let target = folder.appendingPathComponent(name)
        saving = target
        completionHandler(target)
    }

    func downloadDidFinish(_ download: WKDownload) {
        guard let file = saving else { return }
        saving = nil
        DispatchQueue.main.async {
            FileWindows.unlock(file)
            let picker = UIDocumentPickerViewController(forExporting: [file], asCopy: false) // moved, not copied: Google Drive and other cloud folders refuse a copy
            self.present(picker, animated: true)
        }
    }

    func download(_ download: WKDownload, didFailWithError error: Error, resumeData: Data?) {
        saving = nil
        DispatchQueue.main.async { self.tell("The file could not be saved.", error.localizedDescription) }
    }

    private func tell(_ title: String, _ text: String) {
        let box = UIAlertController(title: title, message: text, preferredStyle: .alert)
        box.addAction(UIAlertAction(title: "OK", style: .default))
        present(box, animated: true)
    }

    // MARK: Questions the page asks, such as the warning before leaving unsaved work.

    func webView(_ webView: WKWebView, runJavaScriptAlertPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping () -> Void) {
        let box = UIAlertController(title: nil, message: message, preferredStyle: .alert)
        box.addAction(UIAlertAction(title: "OK", style: .default) { _ in completionHandler() })
        present(box, animated: true)
    }

    func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (Bool) -> Void) {
        let box = UIAlertController(title: nil, message: message, preferredStyle: .alert)
        box.addAction(UIAlertAction(title: "Cancel", style: .cancel) { _ in completionHandler(false) })
        box.addAction(UIAlertAction(title: "OK", style: .default) { _ in completionHandler(true) })
        present(box, animated: true)
    }

    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration, for action: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        if let url = action.request.url, url.scheme == "http" || url.scheme == "https" { UIApplication.shared.open(url) }
        return nil
    }
}

// iPadOS 27 stops an app at launch unless it uses the scene life cycle, so the window is made by the scene delegate
@main
final class AppDelegate: UIResponder, UIApplicationDelegate {
    func application(_ application: UIApplication, didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil) -> Bool { true }

    func application(_ application: UIApplication, configurationForConnecting connectingSceneSession: UISceneSession, options: UIScene.ConnectionOptions) -> UISceneConfiguration {
        let config = UISceneConfiguration(name: "Default", sessionRole: connectingSceneSession.role)
        config.delegateClass = SceneDelegate.self
        return config
    }
}

final class SceneDelegate: UIResponder, UIWindowSceneDelegate {
    var window: UIWindow?

    func scene(_ scene: UIScene, willConnectTo session: UISceneSession, options connectionOptions: UIScene.ConnectionOptions) {
        guard let windowScene = scene as? UIWindowScene else { return }
        let window = UIWindow(windowScene: windowScene)
        window.rootViewController = AppViewController()
        window.makeKeyAndVisible()
        self.window = window
    }
}
''')

put(os.path.join(SRC, 'Info.plist'), '''<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>UIApplicationSceneManifest</key>
	<dict>
		<key>UIApplicationSupportsMultipleScenes</key>
		<false/>
	</dict>
	<key>NSAppTransportSecurity</key>
	<dict>
		<key>NSExceptionDomains</key>
		<dict>
			<key>100.64.0.0/10</key>
			<dict>
				<key>NSExceptionAllowsInsecureHTTPLoads</key>
				<true/>
			</dict>
		</dict>
	</dict>
	<key>ITSAppUsesNonExemptEncryption</key>
	<false/>
	<key>NSPhotoLibraryAddUsageDescription</key>
	<string>2DCAD saves pictures of your models in Photos when you choose Save to Photos.</string>
	<key>NSCameraUsageDescription</key>
	<string>2DCAD uses the camera when you take a photo to trace in a sketch (Sketch Picture).</string>
	<key>UTExportedTypeDeclarations</key>
	<array>
		<dict>
			<key>UTTypeIdentifier</key>
			<string>com.igorcutoff.twodcadcam.part</string>
			<key>UTTypeDescription</key>
			<string>2DCAD Part</string>
			<key>UTTypeConformsTo</key>
			<array>
				<string>public.data</string>
				<string>public.content</string>
			</array>
			<key>UTTypeTagSpecification</key>
			<dict>
				<key>public.filename-extension</key>
				<array>
					<string>2dcad</string>
				</array>
			</dict>
		</dict>
		<dict>
			<key>UTTypeIdentifier</key>
			<string>com.igorcutoff.twodcadcam.assembly</string>
			<key>UTTypeDescription</key>
			<string>2DCAD Assembly</string>
			<key>UTTypeConformsTo</key>
			<array>
				<string>public.data</string>
				<string>public.content</string>
			</array>
			<key>UTTypeTagSpecification</key>
			<dict>
				<key>public.filename-extension</key>
				<array>
					<string>2dasm</string>
				</array>
			</dict>
		</dict>
	</array>
	<key>UTImportedTypeDeclarations</key>
	<array>
		<dict>
			<key>UTTypeIdentifier</key>
			<string>com.igorcutoff.twodcadcam.step</string>
			<key>UTTypeDescription</key>
			<string>STEP File</string>
			<key>UTTypeConformsTo</key>
			<array>
				<string>public.data</string>
				<string>public.content</string>
			</array>
			<key>UTTypeTagSpecification</key>
			<dict>
				<key>public.filename-extension</key>
				<array>
					<string>step</string>
					<string>stp</string>
				</array>
			</dict>
		</dict>
		<dict>
			<key>UTTypeIdentifier</key>
			<string>com.igorcutoff.twodcadcam.dxf</string>
			<key>UTTypeDescription</key>
			<string>DXF Drawing</string>
			<key>UTTypeConformsTo</key>
			<array>
				<string>public.data</string>
				<string>public.content</string>
			</array>
			<key>UTTypeTagSpecification</key>
			<dict>
				<key>public.filename-extension</key>
				<array>
					<string>dxf</string>
				</array>
			</dict>
		</dict>
	</array>
</dict>
</plist>
''')

# The icon, drawn from the app's logo: opaque, because Apple refuses icons with transparency.
S = 1024; rows = bytearray()
for y in range(S):
    rows.append(0)
    for x in range(S):
        d = abs(x - S / 2) + abs(y - S / 2)
        if S * 0.20 <= d <= S * 0.30: rows += bytes((255, 255, 255))
        elif (x + y) / 2 < S * 0.45: rows += bytes((0xe2, 0x41, 0x2f))
        else: rows += bytes((0xb5, 0x2a, 0x1d))
def chunk(tag, data): return struct.pack('>I', len(data)) + tag + data + struct.pack('>I', zlib.crc32(tag + data) & 0xffffffff)
USER_ICON = os.path.join(ROOT, 'icon-designs', 'svg', 'appIcon-1024.png')  # the user's approved app icon (12 December 2026): 1024 x 1024, opaque
if os.path.exists(USER_ICON): shutil.copyfile(USER_ICON, os.path.join(ICONS, 'icon.png'))
else:
    with open(os.path.join(ICONS, 'icon.png'), 'wb') as f: f.write(b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', struct.pack('>IIBBBBB', S, S, 8, 2, 0, 0, 0)) + chunk(b'IDAT', zlib.compress(bytes(rows), 9)) + chunk(b'IEND', b''))
put(os.path.join(ICONS, 'Contents.json'), json.dumps({'images': [{'filename': 'icon.png', 'idiom': 'universal', 'platform': 'ios', 'size': '1024x1024'}], 'info': {'author': 'xcode', 'version': 1}}, indent=2))
put(os.path.join(SRC, 'Assets.xcassets', 'Contents.json'), json.dumps({'info': {'author': 'xcode', 'version': 1}}, indent=2))

# The app's own native engine (native-engine/ipad/build_engine.py, plan I.5), where it has been built next to the project: copied in and signed. Without it the app is as before.
ENGINE_STEP = r'''set -e
E="$PROJECT_DIR/Engine"; [ "$EFFECTIVE_PLATFORM_NAME" = "-iphonesimulator" ] && E="$PROJECT_DIR/Engine-sim"
[ -d "$E" ] || { echo "note: no native engine in this build"; exit 0; }
A="$CODESIGNING_FOLDER_PATH"; mkdir -p "$A/Frameworks"
rsync -a --delete "$E/python/" "$A/python/"; rsync -a "$E/Frameworks/" "$A/Frameworks/"; rsync -a "$E/licences/" "$A/licences/"
rsync -a --delete "$PROJECT_DIR/TwoDCADCAM/engine/" "$A/python/engine/"
printf '%s\n' "$A"/Frameworks/*.framework | tr '\n' '\0' | xargs -0 -n 8 -P 6 /usr/bin/codesign --force --sign "${EXPANDED_CODE_SIGN_IDENTITY:--}" --timestamp=none
'''.replace('\\', '\\\\').replace('"', '\\"').replace('\n', '\\n')
os.makedirs(os.path.join(SRC, 'engine'), exist_ok=True)
for n in ('kernel_native.py', 'server.py'): shutil.copyfile(os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'native-engine', 'engine', n), os.path.join(SRC, 'engine', n))

import sys
_E = os.path.expanduser('~/2DCADCAM-iPad/Engine/asked.txt')
if not os.path.exists(_E): print('NOTE: no native engine beside the project (native-engine/ipad/build_engine.py): this iPad app builds in the browser engine only')
else:
    sys.path.insert(0, os.path.join(ROOT, 'native-engine', 'ipad')); from used import lines
    new = sorted(set(lines()) - set(open(_E).read().split('\n')))
    if new: sys.exit("STOP: the engine now asks OpenCascade for " + ', '.join(new[:12]) + ", which the iPad's engine was built without: run native-engine/ipad/build_engine.py --mac, the native suites on it, then build_engine.py")

ID = lambda n: f'{0xA1B2C3D40000000000000000 + n:024X}'
SETTINGS_COMMON = '''ALWAYS_SEARCH_USER_PATHS = NO;
				CLANG_ENABLE_MODULES = YES;
				ENABLE_USER_SCRIPT_SANDBOXING = NO;
				CODE_SIGN_STYLE = Automatic;
				CURRENT_PROJECT_VERSION = 1;
				ASSETCATALOG_COMPILER_APPICON_NAME = AppIcon;
				GENERATE_INFOPLIST_FILE = YES;
				INFOPLIST_FILE = TwoDCADCAM/Info.plist;
				INFOPLIST_KEY_CFBundleDisplayName = 2DCAD;
				INFOPLIST_KEY_LSApplicationCategoryType = "public.app-category.productivity";
				INFOPLIST_KEY_UILaunchScreen_Generation = YES;
				INFOPLIST_KEY_UIRequiresFullScreen = YES;
				INFOPLIST_KEY_UISupportedInterfaceOrientations_iPad = "UIInterfaceOrientationPortrait UIInterfaceOrientationPortraitUpsideDown UIInterfaceOrientationLandscapeLeft UIInterfaceOrientationLandscapeRight";
				IPHONEOS_DEPLOYMENT_TARGET = 16.0;
				LD_RUNPATH_SEARCH_PATHS = "$(inherited) @executable_path/Frameworks";
				MARKETING_VERSION = 0.1;
				PRODUCT_BUNDLE_IDENTIFIER = com.igorcutoff.twodcadcam;
				PRODUCT_NAME = 2DCAD;
				SDKROOT = iphoneos;
				SWIFT_VERSION = 5.0;
				TARGETED_DEVICE_FAMILY = 2;'''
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
/* End PBXBuildFile section */

/* Begin PBXFileReference section */
		{ID(10)} /* 2DCAD.app */ = {{isa = PBXFileReference; explicitFileType = wrapper.application; includeInIndex = 0; path = 2DCAD.app; sourceTree = BUILT_PRODUCTS_DIR; }};
		{ID(11)} /* App.swift */ = {{isa = PBXFileReference; lastKnownFileType = sourcecode.swift; path = App.swift; sourceTree = "<group>"; }};
		{ID(12)} /* index.html */ = {{isa = PBXFileReference; lastKnownFileType = text.html; path = index.html; sourceTree = "<group>"; }};
		{ID(13)} /* Assets.xcassets */ = {{isa = PBXFileReference; lastKnownFileType = folder.assetcatalog; path = Assets.xcassets; sourceTree = "<group>"; }};
		{ID(14)} /* Info.plist */ = {{isa = PBXFileReference; lastKnownFileType = text.plist.xml; path = Info.plist; sourceTree = "<group>"; }};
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
				{ID(14)} /* Info.plist */,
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
				{ID(43)} /* Native engine */,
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
				LastSwiftUpdateCheck = 1500;
				LastUpgradeCheck = 1500;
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
			);
			runOnlyForDeploymentPostprocessing = 0;
		}};
/* End PBXResourcesBuildPhase section */

/* Begin PBXShellScriptBuildPhase section */
		{ID(43)} /* Native engine */ = {{
			isa = PBXShellScriptBuildPhase;
			alwaysOutOfDate = 1;
			buildActionMask = 2147483647;
			files = (
			);
			name = "Native engine";
			runOnlyForDeploymentPostprocessing = 0;
			shellPath = /bin/zsh;
			shellScript = "{ENGINE_STEP}";
		}};
/* End PBXShellScriptBuildPhase section */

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
				SDKROOT = iphoneos;
				SWIFT_OPTIMIZATION_LEVEL = "-Onone";
			}};
			name = Debug;
		}};
		{ID(71)} /* Release */ = {{
			isa = XCBuildConfiguration;
			buildSettings = {{
				SDKROOT = iphoneos;
				SWIFT_COMPILATION_MODE = wholemodule;
				VALIDATE_PRODUCT = YES;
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
put(os.path.join(OUT, 'READ ME.txt'), '''2DCAD for iPad: how to build and share it

You need a Mac with Xcode, and this whole folder copied onto it. Copy it out of
Google Drive into your own folder first, so Drive is not syncing it during a build.

A. First, try it on your own iPad

1. Double-click 2DCADCAM.xcodeproj to open it in Xcode.
2. Click 2DCADCAM at the top of the left list, then the Signing & Capabilities tab.
   Tick "Automatically manage signing" and choose your Team.
   If it says the bundle identifier is taken, change com.igorcutoff.twodcadcam
   on that same tab to something else that is yours.
3. Connect the iPad with a cable and unlock it. Choose it at the top of the Xcode
   window, then press the Play button. The iPad may ask you to turn on Developer Mode.

B. Then share it with your friend through TestFlight

1. In App Store Connect (appstoreconnect.apple.com), go to Apps, press +, New App.
   Platform iOS, name 2DCADCAM (or another if that is taken), and pick the same
   bundle identifier. SKU can be anything, for example 2dcadcam.
2. In Xcode, choose "Any iOS Device (arm64)" at the top of the window, then
   Product > Archive. When it finishes, press Distribute App > App Store Connect.
3. Wait for Apple to process the build, usually some minutes. You will get an email.
4. In App Store Connect, open your app, TestFlight tab.
   - Under External Testing, make a group, add the build, and add your friend's email,
     or turn on a public link. The first build goes through a short review by Apple,
     often about a day. Answer the few test questions it asks.
5. Your friend installs Apple's free TestFlight app from the App Store, then opens
   your invitation. Each TestFlight build works for 90 days.

For each new version: raise the Build number on the General tab, then repeat B2 to B4.
''')
print('written to', os.path.abspath(OUT))
