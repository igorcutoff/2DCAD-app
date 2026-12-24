"""The native engine process (performance plan 2.D.2): kernel_native.py behind a small local HTTP server.

The app's build worker calls it with synchronous requests; solids stay here, known by id, and only their names, measures
and (later) display meshes go back (safeguard S4: a whole solid is never sent in real use; `put` and `get` are for the
test bench and the tests). One request at a time: the engine is not shared between threads.

    ~/2DCADCAM-native/env/bin/python server.py [--port N] [--token-file F] [--parallel] [--exit-with-stdin]

Prints "ready <port>" when it listens. Every request must carry the token (header X-2DCAD-Engine) from the token file,
which it writes if missing; a web page cannot send that header to another origin without the server agreeing first,
which it never does, so only the app's own pages, given the token, reach it. Listens on 127.0.0.1 only.

POST /call  {"fn": name, "args": {...}}  ->  {"ok": true, ...} or {"ok": false, "error": message}
  hello                                  engine, OpenCascade version, pid, parallel
  put      {brep (base64), n, faces}     a solid from binary BREP (bench and tests only) -> {id}
  get      {id}                          the solid as binary BREP (bench and tests only)
  booleanExact {a, b, op, fuzzy, quick}  -> {id, ids (each face's name, in the solid's order), volume}
  measure  {id, area}                    -> {volume, centre, box, area}
  free     {ids}                         forgets solids -> {solids, mb}
  stats                                  -> {solids, mb, peak_mb, calls}
  reset                                  forgets every solid
  run      {fn, ids, args}               any ported kernel.js export (as the bench replays it) -> {id, ids, volume} or {value}
  rename   {id, ids}                     sets each face's name, in the solid's order
  stepOut  {ids, schema}                 the solids as one STEP part -> {step (base64), counts}
  stepIn   {step (base64)}               a STEP file's solids -> {solids: [{brep, n, volume, box}]}
"""
import argparse, base64, glob, http.server, json, os, secrets, signal, subprocess, sys, threading, time
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import kernel_native as K
import OCP
from OCP.Bnd import Bnd_Box
from OCP.BRepBndLib import BRepBndLib
from OCP.BRepGProp import BRepGProp
from OCP.GProp import GProp_GProps

solids = {}; next_id = [0]; calls = [0]; lock = threading.Lock()
INSIDE = hasattr(OCP, 'set_signals')  # native-engine/ipad's own small OCP: the engine runs inside the iPad app (plan I.5), no process of its own


def mb_now():
    """The engine's memory now, in MB (None if it cannot be read). On Windows from the system directly: `ps` there may be
    Git's MSYS ps, which never finishes while the --exit-with-stdin watch thread reads stdin (Windows' 18d report)."""
    if sys.platform == 'win32':
        try:
            import ctypes
            from ctypes import wintypes

            class PMC(ctypes.Structure):
                _fields_ = [('cb', wintypes.DWORD), ('PageFaultCount', wintypes.DWORD), ('PeakWorkingSetSize', ctypes.c_size_t), ('WorkingSetSize', ctypes.c_size_t),
                            ('QuotaPeakPagedPoolUsage', ctypes.c_size_t), ('QuotaPagedPoolUsage', ctypes.c_size_t), ('QuotaPeakNonPagedPoolUsage', ctypes.c_size_t),
                            ('QuotaNonPagedPoolUsage', ctypes.c_size_t), ('PagefileUsage', ctypes.c_size_t), ('PeakPagefileUsage', ctypes.c_size_t), ('PrivateUsage', ctypes.c_size_t)]
            c = PMC(); c.cb = ctypes.sizeof(PMC); k32 = ctypes.WinDLL('kernel32'); psapi = ctypes.WinDLL('psapi')
            k32.GetCurrentProcess.restype = wintypes.HANDLE
            psapi.GetProcessMemoryInfo.argtypes = [wintypes.HANDLE, ctypes.c_void_p, wintypes.DWORD]  # without it the 64-bit handle overflows and the memory reads as none (Windows' 19h report)
            if psapi.GetProcessMemoryInfo(k32.GetCurrentProcess(), ctypes.byref(c), c.cb): return c.WorkingSetSize / 1048576
        except Exception: pass  # noqa: BLE001
        return None
    if INSIDE: return OCP.memory_mb()  # no other program can be asked on an iPad
    try: return int(subprocess.run(['ps', '-o', 'rss=', '-p', str(os.getpid())], capture_output=True, text=True, stdin=subprocess.DEVNULL).stdout.strip()) / 1024
    except Exception: return None


def catch_crashes():
    """A crash inside OpenCascade (its fillet reads a missing curve where a small step meets the round: a limit switch, 2026-12-23)
    becomes an ordinary failed step, by OpenCascade's own handler, instead of ending this process with every solid in it. Mac only:
    the handler is not in OCP, so it is called by its name in the library; elsewhere, or where it is missing, a crash ends the process
    and the app starts it again, as before. The handler takes the stop signals too: those are given back. True where it is on."""
    if sys.platform != 'darwin' and not INSIDE: return False
    try:
        if INSIDE: f = lambda *_: OCP.set_signals()
        else:
            import ctypes
            lib = ctypes.CDLL(glob.glob(os.path.join(os.path.dirname(OCP.__file__), '.dylibs', 'libTKernel*'))[0])
            f = lib['_ZN3OSD9SetSignalE14OSD_SignalModeb']; f.argtypes = [ctypes.c_int, ctypes.c_bool]; f.restype = None
        keep_ = {s: signal.getsignal(s) for s in (signal.SIGINT, signal.SIGHUP, signal.SIGQUIT)}
        f(1, False)  # OSD_SignalMode_Set, no floating point traps
        for s, h in keep_.items(): signal.signal(s, h)
        return True
    except Exception: return False


def ram_mb():
    """The computer's memory, for the app's rule on how many old builds to keep (performance plan 3.2.4)."""
    try:
        if sys.platform == 'win32':
            import ctypes
            class MS(ctypes.Structure):
                _fields_ = [('len', ctypes.c_ulong), ('load', ctypes.c_ulong), ('total', ctypes.c_ulonglong), ('avail', ctypes.c_ulonglong), ('tp', ctypes.c_ulonglong),
                            ('ap', ctypes.c_ulonglong), ('tv', ctypes.c_ulonglong), ('av', ctypes.c_ulonglong), ('ae', ctypes.c_ulonglong)]
            m = MS(); m.len = ctypes.sizeof(MS)
            if ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(m)): return m.total / 1048576
            return None
        return os.sysconf('SC_PAGE_SIZE') * os.sysconf('SC_PHYS_PAGES') / 1048576
    except Exception: return None  # noqa: BLE001


def peak_mb():
    try:
        import resource; r = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
        return r / 1048576 if sys.platform == 'darwin' else r / 1024
    except Exception: return None


def keep(X):
    next_id[0] += 1; solids[next_id[0]] = X; return next_id[0]


def solid(i):
    X = solids.get(int(i))
    if X is None: raise KeyError(f'no solid {i} in the engine')
    return X


def ids_of(X):
    L = K.faces_of(X['shape']); name = K.name_lookup(X['faces']); return [name(face, 0) for face in L]


def measure(X, area=False):
    out = {'volume': None, 'centre': None, 'box': None, 'area': None}
    try:
        h = GProp_GProps(); BRepGProp.VolumeProperties_s(X['shape'], h, False, False, False); out['volume'] = h.Mass(); m = h.CentreOfMass(); out['centre'] = [m.X(), m.Y(), m.Z()]
    except Exception: pass
    try:
        b = Bnd_Box(); BRepBndLib.AddOptimal_s(X['shape'], b, False, False)
        if not b.IsVoid(): lo, hi = b.CornerMin(), b.CornerMax(); out['box'] = [lo.X(), lo.Y(), lo.Z(), hi.X(), hi.Y(), hi.Z()]
    except Exception: pass
    if area:
        try: h = GProp_GProps(); BRepGProp.SurfaceProperties_s(X['shape'], h, False, False); out['area'] = h.Mass()
        except Exception: pass
    return out


BIG = 2000  # faces: a new solid with more is not measured as it is sent back
TIMING = bool(os.environ.get('NATIVE_TIMING'))  # each new solid's steps on stderr (tools: where native time goes)


class Steps:
    def __init__(self, name): self.name = name; self.t = time.perf_counter(); self.parts = []
    def __call__(self, what):
        if TIMING: now = time.perf_counter(); self.parts.append(f'{what} {1000 * (now - self.t):.0f}'); self.t = now
    def done(self, faces):
        if TIMING: print(f'timing {self.name} ({faces} faces): ' + ', '.join(self.parts) + ' ms', file=sys.stderr, flush=True)


def call(fn, a):
    if fn == 'hello': return {'engine': '2DCAD native', 'occt': '8.0', 'pid': os.getpid(), 'parallel': K.PARALLEL}
    if fn == 'put': return {'id': keep(K.read_solid(base64.b64decode(a['brep']), a['n'], a['faces']))}
    if fn == 'get': w = K.write_solid(solid(a['id']), bool(a.get('bare'))); return {'brep': base64.b64encode(w['bytes']).decode(), 'n': w['n'], 'faces': w['faces']}
    if fn == 'booleanExact':
        X = K.boolean_exact(solid(a['a']), solid(a['b']), a['op'], a.get('fuzzy') or 0, bool(a.get('quick')))
        return {'id': keep(X), 'ids': ids_of(X), 'volume': K.volume_of(X['shape'])}
    if fn == 'filletExact':  # edges by their places among the solid's edges (kernel.js benchEdges)
        X = solid(a['id']); E = K.edges_of(X['shape']); Y = K.fillet_exact(X, [E[i] for i in a['edges']], a['r'], a['uid'])
        return {'id': keep(Y), 'ids': ids_of(Y), 'volume': K.volume_of(Y['shape'])}
    if fn in ('extrudeExact', 'revolveExact', 'loftExact', 'sweepExact', 'threadExact', 'knurlExact'):  # a new solid from plain data (kernel.js profilePieces)
        Y = K.SOLID_CALLS[fn]([], [a['args']])
        return {'id': keep(Y), 'ids': ids_of(Y), 'volume': K.volume_of(Y['shape'])}
    if fn == 'run':  # any ported kernel.js export, as the test bench replays it (performance plan 2.D.5): solids by id, the other arguments as plain data
        S = [solid(i) for i in a.get('ids') or []]; f, args = a['fn'], a.get('args')
        if f in K.SOLID_CALLS:
            t = Steps(f); Y = K.SOLID_CALLS[f](S, args); t('made'); out = {'id': keep(Y), 'ids': ids_of(Y)}; t('names')
            if len(out['ids']) <= BIG:  # sent with the solid, one call fewer each; a big solid (a knurl: 9,828 faces, 0.66 s of measuring) is measured only when the app asks (Phase 3)
                out['volume'] = K.volume_of(Y['shape']); t('volume'); out['box'] = K.box_exact(Y); t('box')
                out['loose'] = K.looseness(Y['shape']) > K.TOO_LOOSE; t('loose')  # loose: whether meshing it will mend it (else the app skips the mend call); not sent: the app asks the engine to mend before meshing
            t.done(len(out['ids'])); return out
        if f in K.QUERIES: return {'value': K.QUERIES[f](S, args or [])}
        raise KeyError(f'{f} is not in the native engine')
    if fn == 'mend':  # kernel.js meshExact's first step, done when the mesh is asked for (not when it is drawn): a loose solid made tight
        X = solid(a['id']); mended = False
        if not X.get('mendTried'):
            X['mendTried'] = True; R = K.retighten(X)
            if R: X['shape'], X['faces'] = R['shape'], R['faces']; X.pop('measures', None); mended = True
        return {'mended': mended, 'ids': ids_of(X) if mended else None, 'volume': K.volume_of(X['shape']) if mended else None}
    if fn == 'rename':  # the app renamed faces (doc.js joinFlushFaces): each face's name, in the solid's order
        X = solid(a['id']); L = K.faces_of(X['shape'])
        if len(L) != len(a['ids']): raise ValueError(f"{len(a['ids'])} names for {len(L)} faces")
        X['faces'] = list(zip(L, a['ids'])); return {'id': a['id']}
    if fn == 'meshMany':  # the display meshes of several bodies made together (performance plan 3.3.3), each as 'mesh' gives it
        L = [(solid(q['id']), bool(q.get('coarse')), q.get('coarseIds') or []) for q in a['list']]; out = []
        for (X, _, _), m in zip(L, K.mesh_many(L)):
            if m['mended']: X.pop('measures', None)
            out.append({'pos': base64.b64encode(m['pos'].astype('<f4').tobytes()).decode(), 'ids': m['ids'], 'mended': m['mended'], 'volume': m['volume'], 'faceIds': ids_of(X) if m['mended'] else None})
        return {'meshes': out}
    if fn == 'mesh':  # the display mesh: positions (single precision) and each triangle's face name, as base64
        X = solid(a['id']); m = K.mesh_exact(X, bool(a.get('coarse')), a.get('coarseIds') or [])
        if m['mended']: X.pop('measures', None)  # mended in place: measured again when asked
        return {'pos': base64.b64encode(m['pos'].astype('<f4').tobytes()).decode(), 'ids': m['ids'], 'mended': m['mended'], 'volume': m['volume'],
                'faceIds': ids_of(X) if m['mended'] else None}
    if fn == 'dispMesh':  # the screen copy at the part's Image Quality (performance plan 4.4): a copy is meshed, the solid keeps its triangles
        X = solid(a['id']); m = K.mesh_display(X, float(a.get('k') or 1), bool(a.get('coarse')), a.get('coarseIds') or [])
        return {'pos': base64.b64encode(m['pos'].astype('<f4').tobytes()).decode(), 'ids': m['ids']}
    if fn == 'ask':  # a question about solids already here: touchesExact, isValidExact, boxExact, volumeOf, planeOfFace, exactRefs, circlesOf
        q = K.QUERIES.get(a['q'])
        if not q: raise KeyError(f"no question {a['q']}")
        return {'value': q([solid(i) for i in a['ids']], a.get('args') or [])}
    if fn == 'measure':  # kept with the solid: the app measures every body after each build (doc/pack.js), and an unchanged body (0.7 s for a knurl on the Mac mini) need not be measured again
        X = solid(a['id']); area = bool(a.get('area')); M = X.get('measures')
        if M is None or (area and M['area'] is None): M = X['measures'] = measure(X, area)
        return M
    if fn == 'careful':  # Mass Properties (kernel.js carefulMeasures), kept with the solid
        X = solid(a['id']); M = X.get('careful')
        if M is None: M = X['careful'] = K.careful_props(X['shape'])
        return M
    if fn == 'stepOut':  # performance plan 3.1.5: solids already here as one STEP part
        data, counts = K.step_write([solid(i) for i in a['ids']], a.get('schema')); return {'step': base64.b64encode(data).decode(), 'counts': counts}
    if fn == 'stepIn':  # a STEP file's solids, handed back for the part file (nothing is kept here)
        out = []
        for X in K.step_read(base64.b64decode(a['step'])):
            w = K.write_solid(X, True); out.append({'brep': base64.b64encode(w['bytes']).decode(), 'n': w['n'], 'volume': K.volume_of(X['shape']), 'box': [c for p in K.box_exact(X) for c in p]})
        return {'solids': out}
    if fn == 'free':
        for i in a.get('ids') or []: solids.pop(int(i), None)
        return {'solids': len(solids), 'mb': mb_now()}
    if fn == 'stats': return {'solids': len(solids), 'mb': mb_now(), 'peak_mb': peak_mb(), 'ram_mb': ram_mb(), 'calls': calls[0], 'failures': K.failures}
    if fn == 'reset': solids.clear(); return {'solids': 0}
    raise KeyError(f'no call {fn}')


KEY_LETTERS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'  # none that look alike (no I, O, 0, 1)


def tailscale_address():
    """This computer's own address on its Tailscale network (100.64.0.0 to 100.127.255.255), or None when Tailscale is not on. Nothing is sent: the
    system is only asked which address it would use to reach Tailscale's own."""
    import ipaddress, socket
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        s.connect(('100.100.100.100', 9)); a = s.getsockname()[0]
        return a if ipaddress.ip_address(a) in ipaddress.ip_network('100.64.0.0/10') else None
    except OSError: return None
    finally: s.close()


def share_key(path):
    """The pairing key an iPad gives with every call: 24 letters, 119 bits, made once and kept in a file only this user can read."""
    try: k = open(path).read().strip()
    except OSError: k = ''
    if len(k) != 24:
        k = ''.join(secrets.choice(KEY_LETTERS) for _ in range(24)); fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, 'w') as f: f.write(k)
    return k


def reply(req):
    """One call, asked and answered as plain data; the engine does one at a time."""
    t0 = time.perf_counter()
    with lock:
        for i in req.get('free') or []: solids.pop(int(i), None)  # solids the app let go of, sent along with its next call
        calls[0] += 1
        try: out = {'ok': True, **call(req.get('fn'), req.get('args') or {})}
        except K.ExactFailed as e: out = {'ok': False, 'error': str(e), 'failed': True}
        except Exception as e: out = {'ok': False, 'error': f'{type(e).__name__}: {e}'}
    out['ms'] = round((time.perf_counter() - t0) * 1000, 2)
    if TIMING: print(f"timing call {req.get('fn')}{' ' + str((req.get('args') or {}).get('fn') or (req.get('args') or {}).get('q') or '') if isinstance(req.get('args'), dict) else ''}: {out['ms']:.0f} ms", file=sys.stderr, flush=True)
    return out


def inside_start():
    """Inside the iPad app (native-engine/ipad/engine.cpp), once, before the first call."""
    K.PARALLEL = True; catch_crashes()


def inside(text):
    """Inside the iPad app: a call's JSON to its answer's JSON. Cancel there breaks into this thread with KeyboardInterrupt (and stops OpenCascade's own
    steps by their progress ranges, OCP.stop), as no process can be ended: the solids made so far stay, for the app to forget."""
    try: return json.dumps(reply(json.loads(text)))
    except KeyboardInterrupt: return json.dumps({'ok': False, 'error': 'cancelled', 'cancelled': True})
    except Exception as e: return json.dumps({'ok': False, 'error': f'{type(e).__name__}: {e}'})  # noqa: BLE001


def main():
    ap = argparse.ArgumentParser(); ap.add_argument('--port', type=int, default=0); ap.add_argument('--token-file', default=os.path.expanduser('~/2DCADCAM-native/engine-token')); ap.add_argument('--parallel', action='store_true'); ap.add_argument('--exit-with-stdin', action='store_true')
    ap.add_argument('--share', action='store_true', help='for an iPad on this Tailscale network (plan 6.3.1): listens on the Tailscale address only; --token-file holds the pairing key')
    o = ap.parse_args(); K.PARALLEL = o.parallel; catch_crashes(); address = '127.0.0.1'
    if o.share:
        address = tailscale_address()
        if not address: print('no-tailscale', flush=True); sys.exit(3)
        share_key(o.token_file)
    if not os.path.exists(o.token_file):
        fd = os.open(o.token_file, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(fd, 'w') as f: f.write(secrets.token_urlsafe(32))
    token = open(o.token_file).read().strip()

    class H(http.server.BaseHTTPRequestHandler):
        # Kept-open connections, each answer sent in one piece, no Nagle wait: on Windows a call that opened its own
        # connection and got its answer in two pieces took about 15 ms instead of under 1 (Windows' 18d report).
        protocol_version = 'HTTP/1.1'; disable_nagle_algorithm = True; wbufsize = 1 << 16

        def log_message(self, *a): pass

        def answer(self, code, obj):
            b = json.dumps(obj).encode(); self.send_response(code); self.send_header('Content-Type', 'application/json'); self.send_header('Content-Length', str(len(b)))
            if code != 200: self.send_header('Connection', 'close'); self.close_connection = True  # a refused call's body is not read: the connection is closed, so its bytes are never taken for the next request (plan 3.4.4)
            self.end_headers(); self.wfile.write(b)

        def do_OPTIONS(self): self.answer(403, {'ok': False, 'error': 'no cross-origin calls'})

        def do_POST(self):
            if o.share:
                mine = secrets.compare_digest(self.headers.get('X-2DCAD-Engine', '').encode('latin-1', 'replace'), token.encode())
                if not mine: time.sleep(0.5); return self.answer(403, {'ok': False, 'error': 'refused'})  # a wrong key waits: guessing is hopeless
                if self.path == '/stop':  # the iPad's Cancel: this process ends whatever it is doing, and the app on this computer starts it again
                    self.answer(200, {'ok': True, 'stopped': True}); self.wfile.flush(); K.mesh_cleanup(); os._exit(5)
            if self.path != '/call' or not secrets.compare_digest(self.headers.get('X-2DCAD-Engine', ''), token): return self.answer(403, {'ok': False, 'error': 'refused'})
            try: req = json.loads(self.rfile.read(int(self.headers.get('Content-Length') or 0)) or b'{}')
            except Exception: return self.answer(400, {'ok': False, 'error': 'not JSON'})
            self.answer(200, reply(req))

    srv = http.server.ThreadingHTTPServer((address, o.port), H); srv.daemon_threads = True  # one thread per kept-open connection; the engine itself does one call at a time (lock)
    if o.exit_with_stdin:  # started by the app's server (app/serve.py): stop when it does, however it ends (its end of the pipe closes)
        def watch():
            try:
                while sys.stdin.buffer.read(1): pass
            except Exception: pass
            K.mesh_cleanup(); os._exit(0)
        threading.Thread(target=watch, daemon=True).start()
    print(f'ready {srv.server_address[1]}' + (f' {address}' if o.share else ''), flush=True)
    try: srv.serve_forever()
    except KeyboardInterrupt: pass
    finally: K.mesh_cleanup()


if __name__ == '__main__':
    main()
