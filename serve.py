"""Static file server for 2DCAD with caching disabled (so edits to ES modules load immediately).

It can also open and save documents on this PC, for browsers that refuse to link a page to a file. Safety rules:
  - only requests from this PC, addressed to localhost, from the app's own page, are accepted (a phone or another web
    site gets 403);
  - the page never names a path: it can only reach files the person chose in this PC's own Open or Save window, through
    a random token, and only 2DCAD documents and their exports (STEP, STL, DXF) can be written.

It is also the bridge for an AI agent (app/agent/2dcad_mcp.py, or any program that speaks HTTP), when the person turns
on Tools > Agent Access in 2DCAD: the agent posts a call to /agent/call, the page fetches it from /api/agent/poll, runs
it on the open documents and posts the answer back. Safety rules for the agent's side:
  - only from this PC, addressed to localhost, with no Origin header (a web page always sends one) and with the secret
    token from the agent-token file beside linked-files.json (readable only by this user);
  - nothing reaches the page unless the person turned Agent Access on in it; the calls are the agent API's own
    (src/agent/api.js), which never name a file: no path from the agent is ever opened here.

It also starts the native engine (performance plan 2.D) where it is installed (~/2DCADCAM-native, with native-engine/
beside app/), and passes the app's calls on to it: the page's build worker posts to /api/engine/call, with the same rules
as the page's other requests, and this server adds the engine's secret, which never reaches the page. The engine is a
process of its own on 127.0.0.1, ends when this server ends, and is started again if it stops (its solids are lost: the
answer says so). `--no-engine` leaves it off.
"""
import base64, datetime, http.server, socketserver, sys, os, functools, json, secrets, shutil, subprocess, tempfile, threading, time, urllib.parse

MAX_BODY = 200 * 1024 * 1024
WRITABLE = ('.2dcad', '.2dasm')
READABLE = WRITABLE + ('.step', '.stp', '.dxf', '.stl')
EXPORTS = WRITABLE + ('.step', '.stp', '.stl', '.dxf', '.dwg')  # what File > Save As can write
LOOPBACK = ('127.0.0.1', '::1', '::ffff:127.0.0.1')
STORE = os.path.join(os.environ.get('LOCALAPPDATA') or os.path.expanduser('~'), '2DCADCAM', 'linked-files.json')
_lock = threading.Lock()
TOKEN_FILE = os.path.join(os.path.dirname(STORE), 'agent-token')
TOOLS_FILE = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'agent', 'tools.json')
MCP_FILE = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'agent', '2dcad_mcp.py')


def agent_token():
    """The secret the agent shows with each call: made once, kept in a file only this user can read, so the agent's
    settings keep working after a restart. Delete the file to make a new one."""
    try:
        with open(TOKEN_FILE, encoding='utf-8') as f:
            tok = f.read().strip()
        if len(tok) >= 32:
            return tok
    except OSError:
        pass
    os.makedirs(os.path.dirname(TOKEN_FILE), exist_ok=True)
    tok = secrets.token_urlsafe(32)
    fd = os.open(TOKEN_FILE, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, 'w', encoding='utf-8') as f:
        f.write(tok)
    return tok


NATIVE_HOME = os.environ.get('NATIVE_HOME') or os.path.join(os.path.expanduser('~'), '2DCADCAM-native')
NATIVE_SERVER = os.path.normpath(os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'native-engine', 'engine', 'server.py'))


class NativeEngine:
    """The native engine process (performance plan 2.D): started with this server where it is installed, in parallel
    mode (OpenCascade on all cores; the test bench found the same results). Calls go one at a time, as the engine takes
    them; the secret is made fresh for each start, in a folder only this user can read."""
    START_WAIT = 90  # seconds for the engine to load OpenCascade and listen

    def __init__(self, enabled=True):
        self.enabled = enabled; self.proc = None; self.port = None; self.token = None; self.info = None; self.error = None
        self.starts = 0; self.tried = 0.0; self.lock = threading.Lock(); self.ready = threading.Event(); self.dir = None
        self.conn = None; self.conn_port = None; self.conn_lock = threading.Lock()  # the kept-open connection to the engine (forward)

    def python(self):
        for p in (os.path.join(NATIVE_HOME, 'env', 'bin', 'python'), os.path.join(NATIVE_HOME, 'env', 'Scripts', 'python.exe')):
            if os.path.isfile(p):
                return p
        return None

    def installed(self):
        return self.enabled and self.python() is not None and os.path.isfile(NATIVE_SERVER)

    def start(self):
        """Starts the engine in the background; ready is set when it answers (or error says why not)."""
        if not self.installed():
            self.error = 'off (--no-engine)' if not self.enabled else f'not installed ({NATIVE_HOME}, native-engine/ beside app/)'
            return
        self.tried = time.time(); self.ready.clear(); threading.Thread(target=self._start, daemon=True).start()

    def _start(self):
        try:
            self.dir = tempfile.mkdtemp(prefix='2dcad-engine-')  # private to this user (700); a fresh secret for each start, removed once read
            tok = os.path.join(self.dir, 'token')
            # stdin stays open to this server: when this server ends, however it ends, the engine sees it close and stops
            p = subprocess.Popen([self.python(), NATIVE_SERVER, '--port', '0', '--token-file', tok, '--parallel', '--exit-with-stdin'],
                                 stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0))
            line = [None]; t = threading.Thread(target=lambda: line.__setitem__(0, p.stdout.readline().decode(errors='replace').strip()), daemon=True); t.start(); t.join(self.START_WAIT)
            if not (line[0] or '').startswith('ready '):
                p.kill(); raise RuntimeError(f'the engine did not start ({line[0] or "no answer in time"})')
            with self.lock:
                self.proc, self.port = p, int(line[0].split()[1])
                with open(tok, encoding='utf-8') as f:
                    self.token = f.read().strip()
                self.starts += 1; self.error = None
            h = json.loads(self.forward(json.dumps({'fn': 'hello'}).encode()))
            self.info = {k: h[k] for k in ('engine', 'occt', 'parallel') if k in h}
        except Exception as e:  # noqa: BLE001 - whatever went wrong is shown in the page's info
            self.error = str(e)
        finally:
            if self.dir: shutil.rmtree(self.dir, ignore_errors=True); self.dir = None  # the engine read its secret as it started, and this server holds it: no file left behind (plan 3.4.4)
            self.ready.set()

    def alive(self):
        return self.proc is not None and self.proc.poll() is None

    def forward(self, body):
        """One call, as the engine's own JSON answer (bytes). One connection to the engine is kept open and used for every
        call (a new one per call cost about 15 ms on Windows: its 18d report); calls go one at a time, as the engine does them."""
        import http.client
        with self.conn_lock:
            p = self.proc
            for attempt in (0, 1):
                c = self.conn
                if c is None or self.conn_port != self.port:
                    c = self.conn = http.client.HTTPConnection('127.0.0.1', self.port, timeout=600); self.conn_port = self.port
                try:
                    c.request('POST', '/call', body, {'Content-Type': 'application/json', 'X-2DCAD-Engine': self.token})
                    r = c.getresponse(); data = r.read()
                except (http.client.RemoteDisconnected, BrokenPipeError, ConnectionResetError, ConnectionAbortedError, http.client.CannotSendRequest):
                    c.close(); self.conn = None  # a kept connection the engine had closed: once more on a new one (if the engine stopped, that fails and call() starts it again)
                    if attempt or self.proc is not p or not self.alive(): raise  # (another process by now: this call was for the one that was ended)
                    continue
                except Exception:
                    c.close(); self.conn = None; raise
                if r.status != 200:
                    raise ConnectionError(f'the engine answered {r.status}')
                return data

    def call(self, body):
        """A call from the page: the engine's answer, or {ok: false, error, engine: 'down'|'restarted'}."""
        if not self.installed():
            return json.dumps({'ok': False, 'error': f'native engine {self.error or "not installed"}', 'engine': 'none'}).encode()
        self.ready.wait(self.START_WAIT)
        if not self.alive():  # stopped (or never started): start again; the solids it held are gone
            if self.error and time.time() - self.tried < 30:  # it just failed to start: say so at once, not after another wait
                return json.dumps({'ok': False, 'error': f'native engine down: {self.error}', 'engine': 'down'}).encode()
            had = self.starts
            with self.lock:
                if not self.alive():
                    self.proc = None; self.start()
            self.ready.wait(self.START_WAIT)
            if not self.alive():
                return json.dumps({'ok': False, 'error': f'native engine down: {self.error}', 'engine': 'down'}).encode()
            if had:
                return json.dumps({'ok': False, 'error': 'the native engine stopped and was started again: its solids are gone', 'engine': 'restarted'}).encode()
        try:
            return self.forward(body)
        except OSError as e:
            return json.dumps({'ok': False, 'error': f'native engine unreachable: {e}', 'engine': 'down'}).encode()

    def interrupt(self):
        """Ends the engine in the middle of a call and starts a new one (the app's Cancel, when a step of OpenCascade's own does
        not end: nothing else reaches the engine meanwhile). The page asked for it, so the next call is not told 'restarted'."""
        with self.lock:
            p = self.proc
            if p is None or p.poll() is not None:
                return False
            p.kill(); p.wait(10); self.proc = None; self.starts = 0; self.error = None
        self.start(); return True

    def status(self):
        return {'installed': self.installed(), 'ready': self.ready.is_set() and self.alive(), 'starting': self.installed() and not self.ready.is_set(),
                'error': self.error, 'starts': self.starts, **(self.info or {})}

    def stop(self):
        if self.alive():
            try:
                self.proc.stdin.close(); self.proc.wait(5)
            except Exception:  # noqa: BLE001
                self.proc.kill()


ENGINE = NativeEngine()


def pool_size(cores=None):
    """How many engines the pool may have (performance plan 3.3 step 2): about one per four cores, from 1 to 4; each takes 250-400 MB."""
    return max(1, min(4, (cores or os.cpu_count() or 1) // 4))


class EnginePool:
    """Engine processes by slot (performance plan 3.3 step 2): slot 0 is ENGINE, started with this server; slot k > 0 starts the
    first time a call names it (/api/engine/call?slot=k), so a page that asks for one engine has only one. Each has its own solids."""

    def __init__(self, first):
        self.engines = {0: first}; self.lock = threading.Lock()

    def size(self):
        return pool_size() if self.engines[0].installed() else 1

    def get(self, slot):
        """The engine of this slot, started when first asked for; None for a slot past the pool's size."""
        if not 0 <= slot < self.size():
            return None
        with self.lock:
            e = self.engines.get(slot)
            if e is None:
                e = self.engines[slot] = NativeEngine(self.engines[0].enabled); e.start()
            return e

    def call(self, slot, body):
        e = self.get(slot)
        if e is None:
            return json.dumps({'ok': False, 'error': f'no engine slot {slot} (the pool has {self.size()})', 'engine': 'none'}).encode()
        return e.call(body)

    def interrupt(self, slot):
        """The same for one slot; one never started stays so."""
        with self.lock:
            e = self.engines.get(slot)
        return bool(e and e.interrupt())

    def status(self):
        return {**self.engines[0].status(), 'pool': self.size(), 'running': sum(1 for e in list(self.engines.values()) if e.alive())}

    def stop(self):
        for e in list(self.engines.values()):
            e.stop()


POOL = EnginePool(ENGINE)


class EngineShare:
    """The native engine for an iPad on this computer's Tailscale network (performance plan 6.3.1, Help > Native Engine for an iPad...): off until
    turned on, and only while this server runs. A second engine process with solids of its own listens on the Tailscale address only, port 51780,
    and answers only calls with the pairing key (the engine makes it, in a file only this user can read). It is started again if it stops."""
    PORT = 51780
    KEY = os.path.join(os.path.dirname(STORE), 'ipad-key')

    def __init__(self):
        self.on = False; self.proc = None; self.address = ''; self.error = None; self.lock = threading.Lock()

    def running(self): return self.proc is not None and self.proc.poll() is None

    def _start(self):
        if self.running(): return
        self.error = None; self.address = ''
        if not ENGINE.installed(): self.error = 'the native engine is not here'; return
        os.makedirs(os.path.dirname(self.KEY), exist_ok=True)
        p = subprocess.Popen([ENGINE.python(), NATIVE_SERVER, '--share', '--port', str(self.PORT), '--token-file', self.KEY, '--parallel', '--exit-with-stdin'],
                             stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0))
        w = p.stdout.readline().decode(errors='replace').split()
        if len(w) != 3 or w[0] != 'ready':
            p.kill(); self.error = 'Tailscale is not on' if w[:1] == ['no-tailscale'] else 'the engine did not start'; return
        self.proc = p; self.address = w[2]

    def _watch(self):
        while self.on:
            with self.lock:
                if self.on: self._start()
            p = self.proc
            if self.running(): p.wait()
            else: time.sleep(15)

    def stop(self):
        self.on = False
        with self.lock:
            if self.running(): self.proc.kill(); self.proc.wait()
            self.proc = None; self.error = None

    def answer(self, q):
        want = q.get('on') if isinstance(q.get('on'), bool) else None
        if want is False: self.stop()
        if q.get('newKey') is True:  # iPads paired before are refused from now on
            was = self.on; self.stop()
            try: os.remove(self.KEY)
            except OSError: pass
            want = want or was
        if want and not self.on:
            self.on = True
            with self.lock: self._start()
            threading.Thread(target=self._watch, daemon=True).start()
        key = ''
        with self.lock:  # not halfway through a start, when the reason it is not running is not known yet
            if self.running():
                with open(self.KEY, encoding='utf-8') as f: key = f.read().strip()
            return {'ok': True, 'on': self.on, 'running': self.running(), 'address': self.address, 'port': self.PORT, 'key': key, 'error': self.error}


SHARE = EngineShare()


class AgentBridge:
    """Calls from the agent wait here until the page (with Agent Access on) fetches them, runs them and answers."""
    LONG_POLL = 20     # seconds a page's fetch waits for a call
    STALE = 8          # seconds after its last fetch that a page still counts as connected
    TIMEOUT = 180      # seconds a call waits for its answer (save_document waits for the person: longer)
    ACK_WAIT = 5       # seconds for the page to confirm it received a call; if not, its fetch was dropped (a reload,
                       # a cancelled fetch) and the call goes to the next fetch instead of waiting out TIMEOUT

    def __init__(self):
        self.cv = threading.Condition(); self.queue = []; self.pending = set(); self.results = {}; self.seq = 0
        self.polling = 0; self.last_poll = 0.0
        self.taken = {}    # call id -> (call, when a fetch took it) for calls the page has not confirmed yet

    def connected(self):
        return self.polling > 0 or time.time() - self.last_poll < self.STALE

    def call(self, tool, args, timeout=None):
        """Returns the page's answer, or raises ConnectionError (no page) or TimeoutError."""
        with self.cv:
            if not self.connected():
                raise ConnectionError('2DCAD is not connected. Open 2DCAD from this server (http://localhost) and turn on Tools > Agent Access.')
            self.seq += 1; cid = self.seq; self.pending.add(cid)
            self.queue.append({'id': cid, 'tool': tool, 'args': args}); self.cv.notify_all()
            end = time.time() + (timeout or (900 if tool == 'save_document' else self.TIMEOUT))
            try:
                while cid not in self.results:
                    left = end - time.time()
                    if left <= 0:
                        raise TimeoutError(f'2DCAD did not answer {tool} in time')
                    self.cv.wait(min(left, 1.0))
                    got = self.taken.get(cid)
                    if got and time.time() - got[1] > self.ACK_WAIT:  # handed to a fetch that never reached the page
                        del self.taken[cid]; self.queue.insert(0, got[0]); self.cv.notify_all()
                    if not self.connected() and any(q['id'] == cid for q in self.queue):
                        raise ConnectionError('2DCAD stopped listening (Agent Access turned off, or the page closed)')
                return self.results.pop(cid)
            finally:
                self.pending.discard(cid); self.results.pop(cid, None); self.taken.pop(cid, None)
                self.queue = [q for q in self.queue if q['id'] != cid]

    def poll(self, wait=None, acks=False):
        """The page's fetch: the next call, or None after a while with nothing to do. A page that says it confirms
        calls (acks) must call ack() before running one; until then the call can still go to another fetch."""
        with self.cv:
            self.polling += 1; self.last_poll = time.time()
            try:
                end = time.time() + (self.LONG_POLL if wait is None else wait)
                while not self.queue:
                    left = end - time.time()
                    if left <= 0:
                        return None
                    self.cv.wait(left)
                call = self.queue.pop(0)
                if acks:
                    self.taken[call['id']] = (call, time.time())
                return call
            finally:
                self.polling -= 1; self.last_poll = time.time()

    def ack(self, cid):
        """The page received the call: True if it should run it, False if the call already went elsewhere."""
        with self.cv:
            self.last_poll = time.time()
            return self.taken.pop(cid, None) is not None

    def reply(self, cid, answer):
        with self.cv:
            self.last_poll = time.time()
            if cid in self.pending:
                self.results[cid] = answer; self.cv.notify_all()


BRIDGE = AgentBridge()

# The window runs in its own process: Tk must own its main thread, and the server keeps answering meanwhile.
_PICK = r'''
import json, sys, tkinter
from tkinter import filedialog
a = json.loads(sys.argv[1]); root = tkinter.Tk(); root.withdraw(); root.attributes('-topmost', True); root.lift(); root.focus_force()
o = dict(parent=root, title=a['title'], initialdir=a.get('dir') or None, filetypes=[tuple(t) for t in a['types']])
p = filedialog.askdirectory(parent=root, title=a['title'], initialdir=a.get('dir') or None, mustexist=True) if a.get('folder') else filedialog.asksaveasfilename(initialfile=a.get('name') or '', defaultextension=a.get('ext') or '', **o) if a['save'] else filedialog.askopenfilename(**o)
sys.stdout.write(json.dumps(p or ''))
'''
OPEN_TYPES = [['2DCAD files', '*.2dcad *.2dasm *.step *.stp *.dxf *.stl'], ['2DCAD Part', '*.2dcad'], ['2DCAD Assembly', '*.2dasm'], ['STEP', '*.step *.stp'], ['DXF', '*.dxf'], ['STL', '*.stl']]


def pick_file(save, name='', folder='', ext='', types=None):
    """Shows this PC's own Open or Save window. Returns the chosen path, or '' if cancelled."""
    types = types or (OPEN_TYPES if not save else ([['2DCAD Assembly', '*.2dasm']] if ext == '.2dasm' else [['2DCAD Part', '*.2dcad']]))
    arg = json.dumps({'save': save, 'title': 'Save As' if save else 'Open', 'name': name, 'dir': folder, 'ext': ext, 'types': types})
    r = subprocess.run([sys.executable, '-c', _PICK, arg], capture_output=True, text=True, creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0))
    if r.returncode != 0:
        raise OSError(r.stderr.strip().splitlines()[-1] if r.stderr.strip() else 'The file window could not be shown')
    return json.loads(r.stdout or '""')


def pick_folder(folder=''):
    """This PC's own folder window, for the Library. Returns the chosen folder, or '' if cancelled."""
    arg = json.dumps({'save': False, 'folder': True, 'title': 'Choose the Library folder', 'dir': folder, 'types': []})
    r = subprocess.run([sys.executable, '-c', _PICK, arg], capture_output=True, text=True, creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0))
    if r.returncode != 0:
        raise OSError(r.stderr.strip().splitlines()[-1] if r.stderr.strip() else 'The folder window could not be shown')
    return json.loads(r.stdout or '""')


def lib_file(q):
    """A file in the Library folder the person chose, by its plain name only (never a path), and only a 2DCAD document."""
    folder = linked(q.get('token'))
    if not folder or not os.path.isdir(folder):
        raise LookupError('The Library folder is no longer there')
    name = os.path.basename(str(q.get('name') or ''))
    if not name or name != q.get('name') or not name.lower().endswith(WRITABLE):
        raise ValueError('Not a 2DCAD part or assembly name')
    return os.path.join(folder, name)


def load_store():
    try:
        with open(STORE, encoding='utf-8') as f:
            s = json.load(f)
        return {'tokens': s.get('tokens') or {}, 'dir': s.get('dir') or ''}
    except (OSError, ValueError):
        return {'tokens': {}, 'dir': ''}


def save_store(s):
    os.makedirs(os.path.dirname(STORE), exist_ok=True)
    tmp = STORE + '.tmp'
    with open(tmp, 'w', encoding='utf-8') as f:
        json.dump(s, f)
    os.replace(tmp, STORE)


def link(path):
    """The token for a chosen file, the same one each time. Also remembers its folder for the next window."""
    with _lock:
        s = load_store(); key = os.path.normcase(os.path.abspath(path))
        tok = next((t for t, p in s['tokens'].items() if os.path.normcase(os.path.abspath(p)) == key), None) or secrets.token_urlsafe(24)
        s['tokens'][tok] = path; s['dir'] = os.path.dirname(path); save_store(s)
        return tok


PICKED = set()  # files chosen in the Save As window and not written yet: only these may be made new by 'save'


def picked(path):
    """The token for a file chosen in the Save As window. It may not exist yet: the first save makes it."""
    with _lock:
        PICKED.add(os.path.normcase(os.path.abspath(path)))
    return link(path)


def linked(tok):
    with _lock:
        return load_store()['tokens'].get(tok) if isinstance(tok, str) else None


def last_dir():
    with _lock:
        return load_store()['dir']


def read_text(path):
    with open(path, 'rb') as f:
        b = f.read()
    try:
        return b.decode('utf-8')
    except UnicodeDecodeError:
        return b.decode('latin-1')


def contents(path):
    """What the page gets: text, or the bytes themselves (base64) for an STL, which is mostly binary and would not survive as text."""
    if path.lower().endswith('.stl'):
        with open(path, 'rb') as f:
            return {'data': base64.b64encode(f.read()).decode('ascii')}
    return {'text': read_text(path)}


def write_text(path, text):
    return write_bytes(path, text.encode('utf-8'))


def beside(top, rel, name):
    """The part file at the place an assembly remembers, from its own folder ('sub/Nut.2dcad', '../parts/Nut.2dcad'). Part files only."""
    bits = rel.split('/'); up = 0
    while up < len(bits) and bits[up] == '..':
        up += 1
    if up > 8 or bits[-1] != name or not name.lower().endswith('.2dcad') or any(b in ('', '.', '..') or '\\' in b or ':' in b for b in bits[up:]):
        return None
    path = os.path.normpath(os.path.join(top, *bits))
    return path if os.path.isfile(path) else None


def find_in_tree(top, name):
    """A file by name in a folder or any folder below it (the assembly's own folder first), as SOLIDWORKS searches for a part that moved."""
    here = os.path.join(top, name)
    if os.path.isfile(here):
        return here
    want = name.lower(); seen = 0
    for root, dirs, files in os.walk(top):
        dirs[:] = [d for d in dirs if not d.startswith('.')]
        if root[len(top):].count(os.sep) >= 8:
            dirs[:] = []
        for f in files:
            if f.lower() == want:
                return os.path.join(root, f)
        seen += 1
        if seen > 20000:
            break
    return None


_mask = os.umask(0o022); os.umask(_mask)
NEW_FILE_MODE = 0o666 & ~_mask  # what a new file normally gets here (644 with the usual umask)


def write_bytes(path, data):
    """An existing document is written into the same file, so Google Drive keeps it as the same file (links made on an iPad still reach it);
    a new one is written beside and swapped in, the whole file or none of it."""
    if not path.lower().endswith(EXPORTS):
        raise PermissionError('Only 2DCAD documents and exports can be written')
    if os.path.isfile(path):
        try:
            with open(path, 'r+b') as f:
                f.write(data); f.truncate(); f.flush(); os.fsync(f.fileno())
            return
        except OSError:
            pass
    fd, tmp = tempfile.mkstemp(prefix='.2dcadcam-', suffix='.tmp', dir=os.path.dirname(path))
    try:
        with os.fdopen(fd, 'wb') as f:
            f.write(data)
        os.chmod(tmp, NEW_FILE_MODE)  # mkstemp makes it private (600): a saved document is readable like any other file (644)
        os.replace(tmp, path)
    except OSError:
        try:
            os.remove(tmp)
        except OSError:
            pass
        raise


class NoCache(http.server.SimpleHTTPRequestHandler):
    # Kept-open connections from the page, each answer in one piece, no Nagle wait (the native engine's calls go through
    # here, hundreds per rebuild: Windows' 18d report). Every answer here gives its length, as HTTP/1.1 needs.
    protocol_version = 'HTTP/1.1'; disable_nagle_algorithm = True; wbufsize = 1 << 16
    extensions_map = {**http.server.SimpleHTTPRequestHandler.extensions_map, '.js': 'text/javascript', '.mjs': 'text/javascript', '.wasm': 'application/wasm'}
    def end_headers(self):
        self.send_header('Cache-Control', 'no-store, must-revalidate')
        super().end_headers()
    def log_message(self, *a):
        pass

    def answer(self, status, obj):
        b = json.dumps(obj).encode('utf-8')
        self.send_response(status); self.send_header('Content-Type', 'application/json'); self.send_header('Content-Length', str(len(b)))
        if status >= 400: self.send_header('Connection', 'close'); self.close_connection = True  # a refused call's body may be unread: never taken for the next request on a kept-open connection
        self.end_headers(); self.wfile.write(b)

    def allowed(self):
        """From this PC, addressed to localhost, from the app's own page, and JSON (which another site cannot send without asking first)."""
        host = self.headers.get('Host') or ''; origin = self.headers.get('Origin')
        port = self.server.server_address[1]
        return (self.client_address[0] in LOOPBACK and host in (f'localhost:{port}', f'127.0.0.1:{port}')
                and origin == f'http://{host}' and (self.headers.get('Content-Type') or '').split(';')[0].strip() == 'application/json')

    def agent_allowed(self):
        """The agent's side: from this PC, addressed to localhost, not from a web page (no Origin), JSON, and the token."""
        host = self.headers.get('Host') or ''; port = self.server.server_address[1]; auth = self.headers.get('Authorization') or ''
        return (self.client_address[0] in LOOPBACK and host in (f'localhost:{port}', f'127.0.0.1:{port}')
                and self.headers.get('Origin') is None and self.headers.get('Sec-Fetch-Site') is None
                and (self.headers.get('Content-Type') or '').split(';')[0].strip() == 'application/json'
                and auth.startswith('Bearer ') and secrets.compare_digest(auth[7:].strip().encode(), self.server.agent_token.encode()))

    def agent(self):
        if not self.agent_allowed():
            return self.answer(403, {'error': 'Not allowed: calls must come from this computer with the token from the agent-token file'})
        try:
            n = int(self.headers.get('Content-Length') or 0)
        except ValueError:
            n = -1
        if n < 0 or n > 10 * 1024 * 1024:
            return self.answer(413, {'error': 'Too large'})
        try:
            q = json.loads(self.rfile.read(n) or b'{}')
        except ValueError:
            return self.answer(400, {'error': 'The body must be JSON'})
        what = self.path[len('/agent/'):]
        if what == 'status':
            return self.answer(200, {'app': '2DCAD', 'connected': BRIDGE.connected()})
        if what == 'tools':
            with open(TOOLS_FILE, encoding='utf-8') as f:
                return self.answer(200, json.load(f))
        if what != 'call':
            return self.answer(404, {'error': 'Not found'})
        tool = q.get('tool'); args = q.get('args') or {}
        if not isinstance(tool, str) or not isinstance(args, dict):
            return self.answer(400, {'error': 'Send {"tool": name, "args": {...}}'})
        try:
            return self.answer(200, BRIDGE.call(tool, args))
        except ConnectionError as e:
            return self.answer(503, {'ok': False, 'error': str(e)})
        except TimeoutError as e:
            return self.answer(504, {'ok': False, 'error': str(e)})

    def engine_call(self):
        """/api/engine/call: the page's build worker calling the native engine; the answer is passed back as the engine gave it."""
        try:
            n = int(self.headers.get('Content-Length') or 0)
        except ValueError:
            n = -1
        if n < 0 or n > MAX_BODY:
            return self.answer(413, {'error': 'Too large'})
        q = urllib.parse.urlsplit(self.path).query; slot = urllib.parse.parse_qs(q).get('slot', ['0'])[0]
        try:
            slot = int(slot)
        except ValueError:
            return self.answer(400, {'error': 'Bad slot'})
        body = self.rfile.read(n)
        if urllib.parse.urlsplit(self.path).path == '/api/engine/stop':  # the app's Cancel: the engine is ended whatever it is doing
            return self.answer(200, {'ok': True, 'stopped': POOL.interrupt(slot)})
        b = POOL.call(slot, body)
        self.send_response(200); self.send_header('Content-Type', 'application/json'); self.send_header('Content-Length', str(len(b))); self.end_headers(); self.wfile.write(b)

    def do_POST(self):
        if self.path.startswith('/agent/'):
            return self.agent()
        if urllib.parse.urlsplit(self.path).path in ('/api/engine/call', '/api/engine/stop'):
            return self.engine_call() if self.allowed() else self.answer(403, {'error': 'Not allowed'})
        if not self.path.startswith('/api/'):
            return self.answer(404, {'error': 'Not found'})
        if not self.allowed():
            return self.answer(403, {'error': 'Not allowed'})
        try:
            n = int(self.headers.get('Content-Length') or 0)
        except ValueError:
            n = -1
        if n < 0 or n > MAX_BODY:
            return self.answer(413, {'error': 'Too large'})
        try:
            q = json.loads(self.rfile.read(n) or b'{}')
            return self.answer(200, self.api(self.path[5:], q))
        except LookupError as e:
            return self.answer(410, {'error': str(e)})
        except (OSError, ValueError) as e:
            return self.answer(500, {'error': str(e)})

    def api(self, what, q):
        if what == 'ping':
            return {'ok': True}
        if what == 'engine/info':  # whether the native engine is here and ready (performance plan 2.D)
            return {'ok': True, **POOL.status(), 'canShare': ENGINE.installed()}
        if what == 'engine/share':  # Help > Native Engine for an iPad...
            return SHARE.answer(q)
        if what == 'agent/info':  # what the Agent Access window shows: how to connect an agent
            return {'ok': True, 'mcp': MCP_FILE, 'tokenFile': TOKEN_FILE, 'port': self.server.server_address[1], 'python': sys.executable, 'connected': BRIDGE.connected()}
        if what == 'agent/poll':
            return {'call': BRIDGE.poll(acks=q.get('acks') is True)}
        if what == 'agent/ack':
            if not isinstance(q.get('id'), int):
                raise ValueError('No call id')
            return {'run': BRIDGE.ack(q['id'])}
        if what == 'agent/reply':
            if not isinstance(q.get('id'), int):
                raise ValueError('No call id')
            BRIDGE.reply(q['id'], {k: q[k] for k in ('ok', 'result', 'error', 'kind') if k in q})
            return {'ok': True}
        if what == 'open':
            path = pick_file(False, folder=last_dir())
            if not path:
                return {'cancelled': True}
            if not path.lower().endswith(READABLE):
                raise ValueError('That is not a 2DCAD, STEP, DXF or STL file')
            out = {'name': os.path.basename(path), **contents(path)}
            if path.lower().endswith(WRITABLE):
                out['token'] = link(path)
            return out
        if what == 'read':
            path = linked(q.get('token'))
            if not path or not path.lower().endswith(READABLE) or not os.path.isfile(path):
                raise LookupError('The file is no longer there')
            return {'name': os.path.basename(path), **contents(path), 'path': path,
                    'modified': datetime.datetime.fromtimestamp(os.path.getmtime(path), datetime.timezone.utc).isoformat()}
        if what == 'reveal':  # File Location > Show in Folder: Explorer (or Finder) with the file selected
            path = linked(q.get('token'))
            if not path or not os.path.isfile(path):
                raise LookupError('The file is no longer there')
            if os.name == 'nt':
                subprocess.Popen(['explorer', '/select,', os.path.normpath(path)])
            elif sys.platform == 'darwin':
                subprocess.Popen(['open', '-R', path])
            else:
                subprocess.Popen(['xdg-open', os.path.dirname(path)])
            return {'ok': True}
        if what == 'samename':  # every file this app has a link to with this name: one token per file
            name = str(q.get('name') or '').lower(); seen = set(); tokens = []
            for tok, path in sorted(load_store()['tokens'].items()):
                key = os.path.normcase(os.path.abspath(path))
                if name and os.path.basename(path).lower() == name and key not in seen and os.path.isfile(path):
                    seen.add(key); tokens.append(tok)
            return {'tokens': tokens}
        if what == 'near':  # a part of an assembly, by name, in the assembly's own folder
            asm = linked(q.get('token')); name = str(q.get('name') or '')
            if not asm or not name or os.path.basename(name) != name:
                raise LookupError('The file is no longer there')
            rel = str(q.get('rel') or '')  # exactly there (from the assembly's folder), else anywhere below by name
            path = beside(os.path.dirname(asm), rel, name) if rel else find_in_tree(os.path.dirname(asm), name)
            if not path or not path.lower().endswith(READABLE):
                raise LookupError('The file is no longer there')
            out = {'name': name, **contents(path)}
            if path.lower().endswith(WRITABLE):
                out['token'] = link(path)
            return out
        if what == 'save':
            path = linked(q.get('token'))
            if not path or not os.path.isdir(os.path.dirname(path)):
                raise LookupError('The file is no longer there')
            key = os.path.normcase(os.path.abspath(path))
            if not os.path.isfile(path) and key not in PICKED:  # moved, renamed or deleted: Save never makes a new file at the old place (a Google Drive file kept only online is still listed, so it is not taken for gone)
                try:
                    os.listdir(os.path.dirname(path))
                except OSError as e:
                    raise OSError('Could not look in the folder %s: %s' % (os.path.basename(os.path.dirname(path)), e))
                raise LookupError('The file is no longer there')
            if 'data' in q:
                write_bytes(path, base64.b64decode(q['data']))
            else:
                write_text(path, q['text'])
            with _lock:
                PICKED.discard(key)  # written: from now on it is a file like any other
            return {'name': os.path.basename(path)}
        if what == 'pick':  # the Save As window with every type: nothing is written until the file is ready
            types = [[str(t[0]), str(t[1])] for t in q.get('types') or []]; ext = str(q.get('ext') or '.2dcad')
            path = pick_file(True, name=str(q.get('name') or ''), folder=last_dir(), ext=ext, types=types)
            if not path:
                return {'cancelled': True}
            if not path.lower().endswith(EXPORTS):
                path += ext
            if not path.lower().endswith(EXPORTS):
                raise ValueError('That type of file cannot be saved here')
            return {'name': os.path.basename(path), 'token': picked(path)}
        if what == 'saveas':
            ext = '.2dasm' if q.get('ext') == '.2dasm' else '.2dcad'
            path = pick_file(True, name=str(q.get('name') or ''), folder=last_dir(), ext=ext)
            if not path:
                return {'cancelled': True}
            if not path.lower().endswith(WRITABLE):
                path += ext
            write_text(path, q['text'])
            return {'name': os.path.basename(path), 'token': link(path)}
        if what == 'libpick':  # the Library: a folder the person chooses, then its parts and assemblies by name
            path = pick_folder(last_dir())
            if not path:
                return {'cancelled': True}
            return {'name': os.path.basename(path.rstrip('/\\')) or path, 'token': link(path)}
        if what == 'liblist':
            folder = linked(q.get('token'))
            if not folder or not os.path.isdir(folder):
                raise LookupError('The Library folder is no longer there')
            files = [{'name': n, 'mtime': os.path.getmtime(os.path.join(folder, n))} for n in sorted(os.listdir(folder), key=str.lower) if n.lower().endswith(WRITABLE) and os.path.isfile(os.path.join(folder, n))]
            return {'name': os.path.basename(folder.rstrip('/\\')) or folder, 'files': files}
        if what == 'libread':
            path = lib_file(q)
            if not os.path.isfile(path):
                raise LookupError('That file is no longer in the Library')
            return {'name': os.path.basename(path), 'text': read_text(path), 'token': link(path)}
        if what == 'libsave':
            path = lib_file(q); write_text(path, q['text'])
            return {'name': os.path.basename(path), 'token': link(path)}
        raise LookupError('Unknown request')


def run(port, host, engine=True):
    root = os.path.dirname(os.path.abspath(__file__))
    ENGINE.enabled = engine; ENGINE.start()
    handler = functools.partial(NoCache, directory=root)
    socketserver.ThreadingTCPServer.allow_reuse_address = os.name != 'nt'  # on Windows it would let two servers share a port and answer at random
    socketserver.ThreadingTCPServer.daemon_threads = True
    with socketserver.ThreadingTCPServer((host, port), handler) as httpd:
        httpd.agent_token = agent_token()
        print(f'2DCAD running at http://{host}:{httpd.server_address[1]}/', flush=True)
        try:
            httpd.serve_forever()
        finally:
            SHARE.stop(); POOL.stop()


if __name__ == '__main__':
    args = [a for a in sys.argv[1:] if a != '--no-engine']
    run(int(args[0]) if len(args) > 0 else 5177,
        args[1] if len(args) > 1 else '127.0.0.1', '--no-engine' not in sys.argv)  # pass 0.0.0.0 to reach it from an iPad on the same network
