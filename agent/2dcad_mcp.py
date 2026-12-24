#!/usr/bin/env python3
"""MCP server for 2DCAD: lets an AI agent (Claude, or any other that speaks MCP) work in the 2DCAD the person has open.

The agent starts this program and talks to it over stdin/stdout (MCP, JSON-RPC 2.0, one message per line). Each tool
call is passed to the 2DCAD that is open on this computer (the installed Mac or Windows app, or serve.py), on localhost,
with the secret token from the agent-token file; 2DCAD, where the person has turned on Tools > Agent Access, runs it on
the open documents and the answer comes back. Python 3.8 or later, nothing to install.

    python3 2dcad_mcp.py [--port N] [--token-file PATH] [--export-dir FOLDER]
    python3 2dcad_mcp.py --ipad [NAME] [--export-dir FOLDER]     (on a Mac, for 2DCAD on an iPad)

--ipad: work with 2DCAD on an iPad that is paired with this Mac in Xcode (by cable or Wi-Fi), where the person has turned
on Tools > Agent Access. The iPad is found through Xcode's devicectl (NAME: its name or id, when several are connected);
the calls go over Xcode's own link to it, and each is signed with the key the iPad app keeps, which devicectl reads from
the app; the key is never sent.

--port: where 2DCAD listens. Without it, the one that is open is found: the port the app wrote in agent-endpoint.json
(beside the token), then 51779 (the installed Mac and Windows apps), then 5177 (serve.py).

--export-dir: a folder the person chose for exports. With it, the export tool writes the STEP or STL file there and
answers with its path; without it, the file comes back to the agent inside the answer. Nothing else is ever written.
G-code is only ever returned as text.
"""
import argparse, base64, errno, hashlib, hmac, json, os, re, shutil, subprocess, sys, tempfile, time, urllib.error, urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
PROTOCOLS = ('2025-06-18', '2025-03-26', '2024-11-05')


def default_token_file():
    base = os.environ.get('LOCALAPPDATA') or os.path.expanduser('~')
    return os.path.join(base, '2DCADCAM', 'agent-token')  # the same place serve.py writes it


def load_tools():
    with open(os.path.join(HERE, 'tools.json'), encoding='utf-8') as f:
        return json.load(f)['tools']


APP_PORT, SERVE_PORT = 51779, 5177


def candidate_ports(token_file):
    """Where to look for 2DCAD when no port is given: the port the open app wrote down, then the usual ones."""
    ports = []
    try:
        with open(os.path.join(os.path.dirname(token_file), 'agent-endpoint.json'), encoding='utf-8') as f:
            p = json.load(f).get('port')
        if isinstance(p, int) and 0 < p < 65536:
            ports.append(p)
    except (OSError, ValueError, AttributeError):
        pass
    return list(dict.fromkeys(ports + [APP_PORT, SERVE_PORT]))


class Bridge:
    def __init__(self, port, token_file):
        self.token_file = token_file; self.fixed = port is not None
        self.ports = [port] if self.fixed else candidate_ports(token_file)
        self.port = self.ports[0]; self.url = f'http://127.0.0.1:{self.port}/agent/'

    def token(self):
        try:
            with open(self.token_file, encoding='utf-8') as f:
                return f.read().strip()
        except OSError:
            raise RuntimeError(f'No agent token at {self.token_file}. Open 2DCAD (the Mac or Windows app, or python3 app/serve.py) once; it makes the token.')

    def post(self, what, body, timeout=960):
        """Sends to the 2DCAD that answers; without a fixed port, tries each place it may be (and remembers the one that answered)."""
        for port in list(self.ports):
            self.port = port; self.url = f'http://127.0.0.1:{port}/agent/'
            try:
                out = self.post_once(what, body, timeout)
            except ConnectionRefusedError:
                continue
            self.ports.remove(port); self.ports.insert(0, port)  # next time, ask this one first
            return out
        where = f'port {self.ports[0]}' if self.fixed else 'ports ' + ', '.join(map(str, self.ports))
        raise RuntimeError(f'2DCAD is not open (nothing answers on {where}). Open 2DCAD and turn on Tools > Agent Access.')

    def post_once(self, what, body, timeout):
        req = urllib.request.Request(self.url + what, data=json.dumps(body).encode('utf-8'), method='POST',
                                     headers={'Content-Type': 'application/json', 'Authorization': f'Bearer {self.token()}',
                                              'Host': f'localhost:{self.port}'})  # the Windows app only takes "localhost"; 127.0.0.1 avoids a slow IPv6 try
        try:
            with urllib.request.urlopen(req, timeout=timeout) as r:
                return json.loads(r.read() or b'{}')
        except urllib.error.HTTPError as e:
            try:
                msg = json.loads(e.read() or b'{}').get('error')
            except ValueError:
                msg = None
            raise RuntimeError(msg or f'2DCAD\'s server answered {e.code}')
        except urllib.error.URLError as e:
            if isinstance(e.reason, ConnectionRefusedError):
                raise e.reason
            raise RuntimeError(f'2DCAD did not answer on {self.url} ({e.reason})')
        except ConnectionRefusedError:
            raise


IPAD_APP = 'com.igorcutoff.twodcadcam'
IPAD_KEY = 'Library/Application Support/2DCADCAM/agent-token'


def sign(key, ts, nonce, path, body):
    """The iPad app's check: HMAC-SHA256 with the key, of "time\nnonce\npath\nbody", as hex (the nonce, new for every call,
    lets the same call be sent twice in a second: the iPad takes each signature only once)."""
    return hmac.new(key.encode('utf-8'), f'{ts}\n{nonce}\n{path}\n'.encode('utf-8') + body, hashlib.sha256).hexdigest()


class IPadBridge:
    """2DCAD on an iPad paired with this Mac: found and reached through Xcode's devicectl and its link to the iPad."""

    def __init__(self, want=''):
        self.want = (want or '').strip().lower(); self.addr = None; self.device = None; self.key = None; self.port = 51779

    def devicectl(self, *args):
        out = tempfile.mkdtemp(prefix='2dcad-ipad-')
        try:
            r = subprocess.run(['xcrun', 'devicectl', *args, '--json-output', os.path.join(out, 'r.json'), '-q'], capture_output=True, text=True, timeout=120)
            try:
                with open(os.path.join(out, 'r.json'), encoding='utf-8') as f:
                    j = json.load(f)
            except (OSError, ValueError):
                raise RuntimeError(f'Xcode\'s devicectl failed: {(r.stderr or r.stdout).strip()[:300]}')
            if j.get('error'):
                raise RuntimeError(f'Xcode\'s devicectl: {j["error"].get("userInfo", {}).get("NSLocalizedDescription", {}).get("string") or j["error"]}')
            return j.get('result') or {}
        except FileNotFoundError:
            raise RuntimeError('--ipad needs Xcode on this Mac (xcrun devicectl)')
        finally:
            shutil.rmtree(out, ignore_errors=True)

    def find(self):
        found = []
        for d in self.devicectl('list', 'devices').get('devices', []):
            c = d.get('connectionProperties') or {}; hw = d.get('hardwareProperties') or {}; dp = d.get('deviceProperties') or {}
            if c.get('tunnelState') != 'connected' or hw.get('platform') != 'iOS':
                continue
            names = {str(x).lower() for x in (dp.get('name'), d.get('identifier'), hw.get('udid')) if x}
            if self.want and not any(self.want == n or self.want in n for n in names):
                continue
            found.append((dp.get('name') or d.get('identifier'), d.get('identifier'), c.get('tunnelIPAddress')))
        if not found:
            raise RuntimeError('No iPad is connected to this Mac' + (f' by the name {self.want!r}' if self.want else '') + '. Connect it by cable (or Wi-Fi once paired in Xcode), unlock it, and try again.')
        if len(found) > 1:
            raise RuntimeError('Several devices are connected: name one with --ipad NAME (' + ', '.join(f[0] for f in found) + ')')
        name, self.device, self.addr = found[0]
        if not self.addr:
            raise RuntimeError(f'{name} is connected, but Xcode gives no address for it yet. Unlock it and try again.')

    def read_key(self):
        out = tempfile.mkdtemp(prefix='2dcad-ipad-')
        try:
            dest = os.path.join(out, 'k')
            self.devicectl('device', 'copy', 'from', '--device', self.device, '--domain-type', 'appDataContainer',
                           '--domain-identifier', IPAD_APP, '--source', IPAD_KEY, '--destination', dest)
            with open(dest, encoding='utf-8') as f:
                self.key = f.read().strip()
        except (RuntimeError, OSError):
            raise RuntimeError('The iPad has no agent key yet: open 2DCAD on the iPad and turn on Tools > Agent Access (it makes the key).')
        finally:
            shutil.rmtree(out, ignore_errors=True)

    def post(self, what, body, timeout=960):
        for attempt in (0, 1):
            if not self.addr:
                self.find()
            if not self.key:
                self.read_key()
            path = f'/agent/{what}'; data = json.dumps(body).encode('utf-8'); ts = str(int(time.time())); nonce = os.urandom(16).hex()
            host = f'[{self.addr}]' if ':' in self.addr else self.addr
            req = urllib.request.Request(f'http://{host}:{self.port}{path}', data=data, method='POST',
                                         headers={'Content-Type': 'application/json', 'X-2DCAD-Time': ts, 'X-2DCAD-Nonce': nonce, 'X-2DCAD-Sig': sign(self.key, ts, nonce, path, data)})
            try:
                with urllib.request.urlopen(req, timeout=timeout) as r:
                    return json.loads(r.read() or b'{}')
            except urllib.error.HTTPError as e:
                if e.code == 403 and attempt == 0:
                    self.key = None; continue  # the key was made again on the iPad: read it once more
                try:
                    msg = json.loads(e.read() or b'{}').get('error')
                except ValueError:
                    msg = None
                raise RuntimeError(msg or f'2DCAD on the iPad answered {e.code}')
            except (urllib.error.URLError, OSError) as e:
                why = getattr(e, 'reason', e)
                never_sent = isinstance(why, ConnectionRefusedError) or getattr(why, 'errno', None) in (errno.EHOSTUNREACH, errno.ENETUNREACH, errno.EADDRNOTAVAIL, errno.EHOSTDOWN)
                if attempt == 0 and never_sent:
                    self.addr = None; continue  # reconnected: Xcode may give the iPad a new address (a call that may have arrived is never sent twice)
                raise RuntimeError('2DCAD on the iPad does not answer. Open 2DCAD on the iPad, keep it in front, and turn on Tools > Agent Access.' + (f' ({getattr(e, "reason", e)})'))


def safe_name(name, ext):
    base = re.sub(r'[^A-Za-z0-9 ._-]+', '_', os.path.splitext(os.path.basename(str(name or 'Part')))[0]).strip(' .') or 'Part'
    return base + ext


def tool_result(tool, answer, export_dir):
    """The app's answer as MCP content: JSON text, the screenshot as an image, an export as data or a file in export_dir."""
    if not answer.get('ok'):
        return {'content': [{'type': 'text', 'text': answer.get('error') or 'The call failed'}], 'isError': True}
    res = answer.get('result') or {}
    if tool == 'screenshot' and res.get('image_png_base64'):
        return {'content': [{'type': 'image', 'data': res['image_png_base64'], 'mimeType': 'image/png'},
                            {'type': 'text', 'text': json.dumps({'width': res.get('width'), 'height': res.get('height')})}]}
    if tool == 'export' and export_dir:
        ext = '.step' if 'text' in res else '.stl'; path = os.path.join(export_dir, safe_name(res.get('name'), ext))
        data = res['text'].encode('utf-8') if 'text' in res else base64.b64decode(res.get('base64') or '')
        with open(path, 'wb') as f:
            f.write(data)
        return {'content': [{'type': 'text', 'text': json.dumps({'written': path, 'bytes': len(data)})}]}
    return {'content': [{'type': 'text', 'text': json.dumps(res, indent=1)}]}


def handle(msg, bridge, tools, export_dir):
    """One JSON-RPC message in; the reply (or None for a notification)."""
    mid = msg.get('id'); method = msg.get('method'); params = msg.get('params') or {}
    ok = lambda result: {'jsonrpc': '2.0', 'id': mid, 'result': result}
    if mid is None:
        return None  # notifications (initialized, cancelled) need no answer
    if method == 'initialize':
        want = params.get('protocolVersion'); ver = want if want in PROTOCOLS else PROTOCOLS[0]
        return ok({'protocolVersion': ver, 'capabilities': {'tools': {'listChanged': False}},
                   'serverInfo': {'name': '2dcad', 'title': '2DCAD', 'version': '1.0.0'},
                   'instructions': ('Works in the 2DCAD CAD/CAM app the person has open, live: what you change, they see. '
                                    'Start with get_model (and get_geometry for faces and edges). Units are mm. Every change is one Undo step in 2DCAD. '
                                    'G-code from cam_gcode drives a real machine: show it to the person, never claim it is safe to run.')})
    if method == 'ping':
        return ok({})
    if method == 'tools/list':
        return ok({'tools': [{'name': t['name'], 'description': t['description'], 'inputSchema': t['inputSchema']} for t in tools]})
    if method == 'tools/call':
        name = params.get('name'); args = params.get('arguments') or {}
        if name not in {t['name'] for t in tools}:
            return {'jsonrpc': '2.0', 'id': mid, 'error': {'code': -32602, 'message': f'Unknown tool: {name}'}}
        try:
            return ok(tool_result(name, bridge.post('call', {'tool': name, 'args': args}), export_dir))
        except (RuntimeError, OSError, ValueError) as e:
            return ok({'content': [{'type': 'text', 'text': str(e)}], 'isError': True})
    return {'jsonrpc': '2.0', 'id': mid, 'error': {'code': -32601, 'message': f'Method not found: {method}'}}


def main(argv=None):
    ap = argparse.ArgumentParser(description='MCP server for 2DCAD')
    ap.add_argument('--port', type=int, default=int(os.environ['CAD2D_PORT']) if os.environ.get('CAD2D_PORT') else None)
    ap.add_argument('--token-file', default=os.environ.get('CAD2D_TOKEN_FILE') or default_token_file())
    ap.add_argument('--export-dir', default=os.environ.get('CAD2D_EXPORT_DIR') or None)
    ap.add_argument('--ipad', nargs='?', const='', default=None, metavar='NAME', help='2DCAD on an iPad paired with this Mac in Xcode')
    a = ap.parse_args(argv)
    if a.export_dir and not os.path.isdir(a.export_dir):
        ap.error(f'--export-dir {a.export_dir} is not a folder')
    bridge = IPadBridge(a.ipad) if a.ipad is not None else Bridge(a.port, a.token_file); tools = load_tools()
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            msg = json.loads(line)
        except ValueError:
            out = {'jsonrpc': '2.0', 'id': None, 'error': {'code': -32700, 'message': 'Parse error'}}
        else:
            out = [handle(m, bridge, tools, a.export_dir) for m in msg] if isinstance(msg, list) else handle(msg, bridge, tools, a.export_dir)
            if isinstance(out, list):
                out = [o for o in out if o] or None
        if out:
            sys.stdout.write(json.dumps(out) + '\n'); sys.stdout.flush()


if __name__ == '__main__':
    main()
