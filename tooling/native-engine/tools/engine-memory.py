"""Memory of the native engine process over repeated work (performance plan 2.D.2, and 1.3.3's question): an intake manifold's recorded
booleans run through engine/server.py ROUNDS times, every solid freed after each round; the process's memory after each.
    ~/2DCADCAM-native/env/bin/python tools/engine-memory.py ~/2DCADCAM-native/bench/an intake manifold [ROUNDS]
"""
import base64, json, os, subprocess, sys, tempfile, time, urllib.request
folder = sys.argv[1]; rounds = int(sys.argv[2]) if len(sys.argv) > 2 else 8
here = os.path.dirname(os.path.abspath(__file__)); tok = os.path.join(tempfile.mkdtemp(), 'token')
p = subprocess.Popen([sys.executable, os.path.join(here, '..', 'engine', 'server.py'), '--port', '0', '--token-file', tok], stdout=subprocess.PIPE, text=True)
port = int(p.stdout.readline().split()[1]); token = open(tok).read().strip()
def call(fn, **a):
    r = urllib.request.Request(f'http://127.0.0.1:{port}/call', json.dumps({'fn': fn, 'args': a}).encode(), {'X-2DCAD-Engine': token, 'Content-Type': 'application/json'})
    out = json.load(urllib.request.urlopen(r))
    if not out['ok']: raise RuntimeError(out['error'])
    return out
B = json.load(open(os.path.join(folder, 'bench.json'))); cases = [c for c in B['cases'] if c['fn'] == 'booleanExact' and not c.get('forced')]
blobs = {}
for c in cases:
    for r in c['inputs']: blobs[r['file']] = (base64.b64encode(open(os.path.join(folder, r['file'] + '.bin'), 'rb').read()).decode(), r['n'], r['faces'])
print(f"start: {call('stats')['mb']:.0f} MB")
try:
    for k in range(rounds):
        t0 = time.perf_counter(); ids = []; ids_by = {}
        for f, (b, n, faces) in blobs.items(): ids_by[f] = call('put', brep=b, n=n, faces=faces)['id']
        ids += ids_by.values()
        for c in cases:
            a = c['args']; ids.append(call('booleanExact', a=ids_by[c['inputs'][0]['file']], b=ids_by[c['inputs'][1]['file']], op=a['op'], fuzzy=a.get('fuzzy') or 0, quick=bool(a.get('quick')))['id'])
        held = call('stats')['mb']; f = call('free', ids=ids)
        print(f"round {k + 1}: {len(cases)} booleans in {time.perf_counter() - t0:.1f} s; {held:.0f} MB holding {len(ids)} solids, {f['mb']:.0f} MB after freeing them ({f['solids']} left)")
    s = call('stats'); print(f"peak {s['peak_mb']:.0f} MB")
finally: p.kill()
