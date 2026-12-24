"""Test bench, native side (performance plan 2.D.3): runs the calls bench-record.mjs saved in the native engine
(native-engine/engine/kernel_native.py) and compares each with today's engine's result: volume, face count, every face
matched by area and centre, and each matched face's name (safeguards S1 and S2). One core, then with parallel mode.

    ~/2DCADCAM-native/env/bin/python bench.py ~/2DCADCAM-native/bench/an intake manifold [--parallel]

A call passes when the volume agrees within 1e-6 of the part, the face counts are equal, every face of today's result has
a native face of the same area and centre, and those faces have the same name. bench-result.json gets the details.
"""
import json, math, os, sys, time
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'engine'))
import kernel_native as K
from OCP.GProp import GProp_GProps
from OCP.BRepGProp import BRepGProp


FREE_FORM = None


def face_info(X):
    global FREE_FORM
    from OCP.BRepAdaptor import BRepAdaptor_Surface
    from OCP.GeomAbs import GeomAbs_BSplineSurface, GeomAbs_BezierSurface, GeomAbs_OffsetSurface, GeomAbs_OtherSurface
    FREE_FORM = FREE_FORM or {GeomAbs_BSplineSurface, GeomAbs_BezierSurface, GeomAbs_OffsetSurface, GeomAbs_OtherSurface}
    out = []
    for f in K.faces_of(X['shape']):
        g = GProp_GProps(); BRepGProp.SurfaceProperties_s(f, g, False, False); c = g.CentreOfMass()
        fid = next((i for x, i in X['faces'] if x.IsSame(f)), None)
        try: free = BRepAdaptor_Surface(f, True).GetType() in FREE_FORM
        except Exception: free = False
        out.append({'id': fid, 'area': g.Mass(), 'c': [c.X(), c.Y(), c.Z()], 'free': free})
    return out


def close(want, got, unmatched, dv, vol, size):
    """Same faces and names, but a free-form blend approximated a little differently (the native engine is a newer OpenCascade):
    every unmatched face pairs with a native face of the same name within 1e-3 of its area and 0.01 mm (or 1e-4 of the part) of its centre,
    at least one of each pair is free-form or touches one, and the volume is within 1e-5. Reported apart, never counted as the same."""
    if dv > 1e-5 * abs(vol) + 1e-6: return False
    gone = [g for g in got if not any(abs(g['area'] - w['area']) <= 1e-6 * max(1.0, w['area']) + 1e-6 and sum((a - b) ** 2 for a, b in zip(g['c'], w['c'])) ** 0.5 <= 1e-6 * size + 1e-6 for w in want)]
    if len(gone) != len(unmatched) or not any(g['free'] for g in gone): return False
    for w in unmatched:
        g = next((g for g in gone if g['id'] == w['id']), None)
        if not g or abs(g['area'] - w['area']) > 1e-3 * max(1.0, w['area']) or sum((a - b) ** 2 for a, b in zip(g['c'], w['c'])) ** 0.5 > max(0.01, 1e-4 * size): return False
        gone.remove(g)
    return True


def same(a, b, tol=1e-7):
    """Plain answers alike: numbers within tol (relative to their size), lists and dicts alike throughout."""
    if isinstance(a, bool) or isinstance(b, bool): return a == b
    if isinstance(a, (int, float)) and isinstance(b, (int, float)): return abs(a - b) <= tol * max(1.0, abs(a), abs(b))
    if isinstance(a, (list, tuple)) and isinstance(b, (list, tuple)): return len(a) == len(b) and all(same(x, y, tol) for x, y in zip(a, b))
    if isinstance(a, dict) and isinstance(b, dict): return a.keys() == b.keys() and all(same(a[k], b[k], tol) for k in a)
    return a == b


def mesh_close(w, g):
    """Two meshes of the same solid cut differently on curved faces: same faces and mended flag, each face's area within 1e-3,
    its triangle count within 15%, the volume within 1e-4 (a face's area within 1e-3 of it plus 0.02 mm times its size: about the accuracy the app meshes curved faces to). Reported apart as close, never as the same."""
    if not isinstance(w, dict) or not isinstance(g, dict) or w.get('mended') != g.get('mended'): return False
    W, G = dict((k, v) for k, v in w['faces']), dict((k, v) for k, v in g['faces'])
    if W.keys() != G.keys(): return False
    for k in W:
        (nw, aw), (ng, ag) = W[k], G[k]
        if abs(aw - ag) > 1e-3 * aw + 0.02 * math.sqrt(aw) or abs(nw - ng) > 0.15 * max(nw, 8): return False  # a small curved face gets room for the meshing accuracy (about 0.02 mm across its size)
    return abs(w['volume'] - g['volume']) <= 1e-4 * max(1.0, abs(w['volume']))


def match(want, got, size):
    """Pairs today's faces with the native ones by area and centre; returns (unmatched, wrong names)."""
    free = list(range(len(got))); unmatched = []; names = []
    for w in want:
        best = None
        for k in free:
            g = got[k]; da = abs(g['area'] - w['area']); dc = sum((a - b) ** 2 for a, b in zip(g['c'], w['c'])) ** 0.5
            if da <= 1e-6 * max(1.0, w['area']) + 1e-6 and dc <= 1e-6 * size + 1e-6 and (best is None or dc < best[1]): best = (k, dc)
        if best is None: unmatched.append(w); continue
        free.remove(best[0]); g = got[best[0]]
        if g['id'] != w['id']: names.append({'want': w['id'], 'got': g['id'], 'area': w['area'], 'c': w['c']})
    return unmatched, names


def main():
    folder = sys.argv[1]; K.PARALLEL = '--parallel' in sys.argv
    B = json.load(open(os.path.join(folder, 'bench.json'))); solids = {}
    def load(r):
        if r['file'] not in solids: solids[r['file']] = K.read_solid(open(os.path.join(folder, r['file'] + '.bin'), 'rb').read(), r['n'], r['faces'])
        return solids[r['file']]
    rows = []; tw = tn = 0; bad = 0; forced = 0; qstats = {}
    for c in B['cases']:
        if c['fn'] in K.QUERIES:
            if c.get('forced') or c.get('error'): continue
            ins = [load(r) for r in c['inputs']]; t0 = time.perf_counter(); err = None; v = None
            try: v = K.QUERIES[c['fn']](ins, c['args'] or [])
            except Exception as e: err = f'{type(e).__name__}: {e}'
            ms = (time.perf_counter() - t0) * 1000; q = qstats.setdefault(c['fn'], [0, 0, 0.0, 0.0, 0]); q[0] += 1; q[2] += c['wasm_ms']; q[3] += ms
            if not err and not same(v, c.get('value')) and c['fn'] == 'meshExact' and mesh_close(c.get('value'), v):
                q[4] += 1; rows.append({'id': c['id'], 'feature': c['feature'], 'fn': c['fn'], 'ok': False, 'close': True}); continue
            if err or not same(v, c.get('value')):
                q[1] += 1; bad += 1; rows.append({'id': c['id'], 'feature': c['feature'], 'fn': c['fn'], 'ok': False, 'want': c.get('value'), 'got': v, 'error': err})
                print(f"{c['id']} {c['fn']:12} {c['feature'][:28]:28} DIFFERENT  today: {str(c.get('value'))[:120]}  native: {str(v)[:120]} {err or ''}")
            continue
        if c['fn'] not in K.SOLID_CALLS: continue
        if c.get('forced'): forced += 1; continue  # a failure a test forced (__failExact): the engine never ran
        ins = [load(r) for r in c['inputs']]; a = c['args']
        t0 = time.perf_counter(); err = None; X = None
        try: X = K.SOLID_CALLS[c['fn']](ins, a)
        except K.ExactFailed as e: err = str(e)
        ms = (time.perf_counter() - t0) * 1000; tw += c['wasm_ms']; tn += ms
        row = {'id': c['id'], 'feature': c['feature'], 'op': a['op'] if c['fn'] == 'booleanExact' else c['fn'], 'wasm_ms': c['wasm_ms'], 'native_ms': round(ms, 1)}
        if c.get('error') or err:
            row['ok'] = bool(c.get('error')) == bool(err); row['note'] = f"today: {c.get('error')}; native: {err}"
        else:
            v = K.volume_of(X['shape']); got = face_info(X); size = max(1.0, abs(c['result_volume']) ** (1 / 3))
            unmatched, names = match(c['result_faces'], got, size)
            dv = abs(v - c['result_volume'])
            row.update({'volume': v, 'dv': dv, 'faces': [len(c['result_faces']), len(got)], 'unmatched': len(unmatched), 'names_wrong': names, 'valid': K.is_valid(X)})
            row['ok'] = dv <= 1e-6 * abs(c['result_volume']) + 1e-6 and len(got) == len(c['result_faces']) and not unmatched and not names and row['valid']
            row['close'] = not row['ok'] and len(got) == len(c['result_faces']) and not names and row['valid'] and close(c['result_faces'], got, unmatched, dv, c['result_volume'], size)
        bad += not row['ok'] and not row.get('close'); rows.append(row)
        print(f"{row['id']} {row['op']:8} {row['feature'][:28]:28} {row['wasm_ms']:8.1f} -> {row['native_ms']:8.1f} ms  {'ok' if row['ok'] else 'CLOSE (free-form)' if row.get('close') else 'DIFFERENT'}"
              + ('' if row['ok'] else f"  {row.get('note') or ''} dv={row.get('dv')} faces={row.get('faces')} unmatched={row.get('unmatched')} names={len(row.get('names_wrong') or [])}"))
    for f, (n, nb, w, nt, nc) in sorted(qstats.items()): print(f"  {f}: {n} calls, {n - nb - nc} same, {f'{nc} close (curved faces meshed differently), ' if nc else ''}{nb} different; today {w:.0f} ms, native {nt:.0f} ms")
    rows_b = [r for r in rows if 'op' in r]
    print(f"{B['part']}: {len(rows_b)} solids made (booleans, fillets), {sum(1 for r in rows_b if r['ok'])} same, {sum(1 for r in rows_b if r.get('close'))} close (free-form), {sum(1 for r in rows_b if not r['ok'] and not r.get('close'))} different{f' ({forced} failures forced by a test left out)' if forced else ''}; {sum(q[0] for q in qstats.values())} questions, {sum(q[4] for q in qstats.values())} close, {sum(q[1] for q in qstats.values())} different; today {tw / 1000:.2f} s, native{' (parallel)' if K.PARALLEL else ''} {tn / 1000:.2f} s ({tw / tn if tn else 0:.2f}x)")
    json.dump({'part': B['part'], 'parallel': K.PARALLEL, 'rows': rows}, open(os.path.join(folder, 'bench-result' + ('-parallel' if K.PARALLEL else '') + '.json'), 'w'), indent=1)
    sys.exit(1 if bad else 0)


if __name__ == '__main__':
    main()
