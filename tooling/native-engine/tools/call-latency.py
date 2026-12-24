"""How long one native engine call takes, the way the app makes them (Windows' 18d report: about 15 ms a call on the PC,
under 1 ms on the Mac mini). Starts the engine on its own and the app's serve.py (with its engine), then times 300
`hello` calls each way: straight to the engine and through serve.py, each with a new connection per call and with one
kept-open connection. Prints the median, the 90th percentile and the slowest, in ms.
    python call-latency.py [--calls 300]     (any Python 3.8+; the engine from ~/2DCADCAM-native)"""
import argparse, http.client, json, os, statistics, subprocess, sys, tempfile, time

HERE = os.path.dirname(os.path.abspath(__file__)); ROOT = os.path.dirname(os.path.dirname(HERE))
HOME = os.environ.get('NATIVE_HOME') or os.path.join(os.path.expanduser('~'), '2DCADCAM-native')
PY = next((p for p in (os.path.join(HOME, 'env', 'bin', 'python'), os.path.join(HOME, 'env', 'Scripts', 'python.exe')) if os.path.isfile(p)), None)
ap = argparse.ArgumentParser(); ap.add_argument('--calls', type=int, default=300); o = ap.parse_args()
if not PY: sys.exit(f'no native engine at {HOME}')


def timed(port, path, headers, kept):
    body = json.dumps({'fn': 'hello', 'args': {}}).encode(); T = []; c = http.client.HTTPConnection('127.0.0.1', port, timeout=60) if kept else None
    for _ in range(o.calls):
        t = time.perf_counter(); x = c or http.client.HTTPConnection('127.0.0.1', port, timeout=60)
        x.request('POST', path, body, {'Content-Type': 'application/json', **headers}); r = x.getresponse(); d = json.loads(r.read())
        if not kept: x.close()
        assert d.get('ok'), d; T.append((time.perf_counter() - t) * 1000)
    if c: c.close()
    T.sort(); return f'median {statistics.median(T):6.2f}   90% {T[int(len(T) * 0.9)]:6.2f}   slowest {T[-1]:6.2f}'


d = tempfile.mkdtemp(prefix='2dcad-lat-'); tok = os.path.join(d, 'token')
eng = subprocess.Popen([PY, os.path.join(ROOT, 'native-engine', 'engine', 'server.py'), '--port', '0', '--token-file', tok], stdout=subprocess.PIPE, stdin=subprocess.DEVNULL)
srv = None
try:
    line = eng.stdout.readline().decode(); port = int(line.split('ready', 1)[1].split()[0]); token = open(tok).read().strip()
    print(f'{o.calls} hello calls each, ms ({sys.platform}, engine pid {eng.pid})')
    print('  engine, new connection each call:   ', timed(port, '/call', {'X-2DCAD-Engine': token}, False))
    print('  engine, one kept-open connection:   ', timed(port, '/call', {'X-2DCAD-Engine': token}, True))
    env = {**os.environ, 'NATIVE_HOME': HOME}
    srv = subprocess.Popen([sys.executable, os.path.join(ROOT, 'app', 'serve.py'), '0'], cwd=os.path.join(ROOT, 'app'), env=env, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, stdin=subprocess.DEVNULL)
    sp = int(srv.stdout.readline().decode().rsplit(':', 1)[1].strip('/ \r\n')); h = {'Origin': f'http://127.0.0.1:{sp}', 'Host': f'127.0.0.1:{sp}'}
    for _ in range(600):  # the engine serve.py starts
        c = http.client.HTTPConnection('127.0.0.1', sp, timeout=60); c.request('POST', '/api/engine/info', b'{}', {'Content-Type': 'application/json', **h}); i = json.loads(c.getresponse().read()); c.close()
        if i.get('ready') or not i.get('installed'): break
        time.sleep(0.2)
    print('  serve.py, new connection each call: ', timed(sp, '/api/engine/call', h, False))
    print('  serve.py, one kept-open connection: ', timed(sp, '/api/engine/call', h, True))
finally:
    for p in (srv, eng):
        if p and p.poll() is None: p.kill(); p.wait()
