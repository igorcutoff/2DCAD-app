"""Where the native engine's meshing time goes (performance plan 2.D, Windows' 18c bench: meshExact 15.2 s today, 20.9 s native).

Runs every meshExact call of a bench recording (made by bench-record.mjs) as kernel_native.mesh_exact does, with a clock
on each part of it:
  read     reading the saved solid (not counted in bench.py, shown for scale)
  mend     looseness check and retighten (mending a loose solid)
  occt     OpenCascade's meshing (mesh_fine: BRepMesh_IncrementalMesh)
  gather   the triangles read out as kernel_native does it now (binary STL and numpy, since 2026-12-18)
  nodes    the old Python loop, for comparison: each face's points read out and rounded to single precision
  tris     the old Python loop: each triangle's area, volume and positions gathered
Each solid is read fresh for every call. It also says how many faces came with a triangulation in the saved solid
(OpenCascade keeps a mesh made earlier and may reuse it), and tries two alternatives without changing anything:
  --clean     triangulations removed after reading, so OpenCascade meshes everything itself
  --numpy     the triangle step done with numpy (same results checked), to see what a faster gather would save
  --parallel  OpenCascade's meshing on all cores (the whole-solid call; isInParallel)

    ~/2DCADCAM-native/env/bin/python mesh-timing.py ~/2DCADCAM-native/bench/<name> [--clean] [--numpy] [--parallel]
Windows:
    %USERPROFILE%\\2DCADCAM-native\\env\\Scripts\\python.exe native-engine\\tools\\mesh-timing.py %USERPROFILE%\\2DCADCAM-native\\bench\\<name> [...]
"""
import json, math, os, platform, sys, time
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'engine'))
import kernel_native as K
from OCP.BRep import BRep_Tool
from OCP.BRepTools import BRepTools
from OCP.BRepMesh import BRepMesh_IncrementalMesh
from OCP.TopLoc import TopLoc_Location
from OCP.TopAbs import TopAbs_REVERSED

CLEAN, NUMPY, PARALLEL = '--clean' in sys.argv, '--numpy' in sys.argv, '--parallel' in sys.argv
if PARALLEL:  # the whole-solid meshing call made on all cores; the per-face calls stay as they are
    _orig = K.BRepMesh_IncrementalMesh
    def _par(shape, defl, rel=False, ang=0.5, par=False): return _orig(shape, defl, rel, ang, True)
    K.BRepMesh_IncrementalMesh = _par


def gather(B, T):
    """mesh_exact's gathering loop, timed in two parts: points read out, then triangles."""
    per = {}; vol = 0.0; pos = []; ids = []
    for face, fid in B['faces']:
        t0 = time.perf_counter(); loc = TopLoc_Location(); Tr = BRep_Tool.Triangulation_s(face, loc)
        if Tr is None: T['nodes'] += time.perf_counter() - t0; continue
        tr = loc.Transformation(); rev = face.Orientation() == TopAbs_REVERSED
        nodes = [None] + [(lambda q: K._f32((q.X(), q.Y(), q.Z())))(Tr.Node(i).Transformed(tr)) for i in range(1, Tr.NbNodes() + 1)]
        t1 = time.perf_counter(); T['nodes'] += t1 - t0
        for i in range(1, Tr.NbTriangles() + 1):
            a, b, c = Tr.Triangle(i).Get()
            if rev: b, c = c, b
            A, Bq, C = nodes[a], nodes[b], nodes[c]
            u = (Bq[0] - A[0], Bq[1] - A[1], Bq[2] - A[2]); v = (C[0] - A[0], C[1] - A[1], C[2] - A[2])
            cx, cy, cz = u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]
            if cx * cx + cy * cy + cz * cz < 1e-20: continue
            q = per.setdefault(fid, [0, 0.0]); q[0] += 1; q[1] += math.sqrt(cx * cx + cy * cy + cz * cz) / 2; vol += (A[0] * cx + A[1] * cy + A[2] * cz) / 6
            pos += [*A, *Bq, *C]; ids.append(fid)
        T['tris'] += time.perf_counter() - t1
    return {'faces': sorted([[k, v] for k, v in per.items()]), 'volume': abs(vol), 'n': len(ids)}


def gather_numpy(B):
    """The same with numpy for the triangles: points read as before, triangle indices and the sums done in arrays."""
    import numpy as np
    per = {}; vol = 0.0; n = 0
    for face, fid in B['faces']:
        loc = TopLoc_Location(); Tr = BRep_Tool.Triangulation_s(face, loc)
        if Tr is None: continue
        tr = loc.Transformation(); rev = face.Orientation() == TopAbs_REVERSED
        P = np.array([(q.X(), q.Y(), q.Z()) for q in (Tr.Node(i).Transformed(tr) for i in range(1, Tr.NbNodes() + 1))], dtype=np.float32).astype(np.float64)
        I = np.array([Tr.Triangle(i).Get() for i in range(1, Tr.NbTriangles() + 1)], dtype=np.int64) - 1
        if rev: I = I[:, [0, 2, 1]]
        A, Bq, C = P[I[:, 0]], P[I[:, 1]], P[I[:, 2]]; c = np.cross(Bq - A, C - A); m2 = (c * c).sum(1); keep = m2 >= 1e-20
        if keep.any(): per[fid] = [int(keep.sum()), float((np.sqrt(m2[keep]) / 2).sum())]; vol += float((A[keep] * c[keep]).sum() / 6); n += int(keep.sum())
    return {'faces': sorted([[k, v] for k, v in per.items()]), 'volume': abs(vol), 'n': n}


def main():
    folder = next(a for a in sys.argv[1:] if not a.startswith('--'))
    B = json.load(open(os.path.join(folder, 'bench.json'))); cases = [c for c in B['cases'] if c['fn'] == 'meshExact' and not c.get('forced') and not c.get('error')]
    newsame = 0
    T = dict(read=0.0, mend=0.0, occt=0.0, gather=0.0, nodes=0.0, tris=0.0, numpy=0.0); wasm = 0.0; faces = pre = tris = 0; mended = 0; npsame = 0; rows = []
    for c in cases:
        r = c['inputs'][0]; data = open(os.path.join(folder, r['file'] + '.bin'), 'rb').read()
        t0 = time.perf_counter(); S = K.read_solid(data, r['n'], r['faces']); t1 = time.perf_counter(); T['read'] += t1 - t0
        nf = len(K.faces_of(S['shape'])); had = sum(1 for f in K.faces_of(S['shape']) if BRep_Tool.Triangulation_s(f, TopLoc_Location()) is not None)
        if CLEAN: BRepTools.Clean_s(S['shape'])
        coarse = c['args'][0] if c.get('args') else False; cids = c['args'][1] if c.get('args') and len(c['args']) > 1 else ()
        t1 = time.perf_counter(); R = K.retighten(S)
        if R: S['shape'], S['faces'] = R['shape'], R['faces']; mended += 1
        t2 = time.perf_counter(); K.mesh_fine(S['shape'], coarse, S['faces'], cids); t3 = time.perf_counter()
        T['mend'] += t2 - t1; T['occt'] += t3 - t2
        t4 = time.perf_counter(); nw = K.gather_mesh(S); tg = time.perf_counter() - t4; T['gather'] += tg
        n0, t0n = T['nodes'], T['tris']; g = gather(S, T)
        gsame = [x[0] for x in g['faces']] == [x[0] for x in nw['faces']] and all(a[1][0] == b[1][0] and abs(a[1][1] - b[1][1]) <= 1e-7 * max(1, a[1][1]) for a, b in zip(g['faces'], nw['faces'])) and abs(g['volume'] - nw['volume']) <= 1e-7 * max(1, g['volume']) and len(nw['ids']) == g['n']
        newsame += bool(gsame)
        if NUMPY:
            t5 = time.perf_counter(); h = gather_numpy(S); T['numpy'] += time.perf_counter() - t5
            ok = [x[0] for x in h['faces']] == [x[0] for x in g['faces']] and all(a[1][0] == b[1][0] and abs(a[1][1] - b[1][1]) <= 1e-9 * max(1, a[1][1]) for a, b in zip(g['faces'], h['faces'])) and abs(g['volume'] - h['volume']) <= 1e-9 * max(1, g['volume'])
            npsame += ok
        wasm += c['wasm_ms'] / 1000; faces += nf; pre += had; tris += g['n']
        rows.append({'feature': c.get('feature'), 'faces': nf, 'had_mesh': had, 'triangles': g['n'], 'today_ms': round(c['wasm_ms'], 1),
                     'mend_ms': round((t2 - t1) * 1000, 1), 'occt_ms': round((t3 - t2) * 1000, 1), 'python_ms': round((T['nodes'] - n0 + T['tris'] - t0n) * 1000, 1), 'gather_ms': round(tg * 1000, 1)})
    native = T['mend'] + T['occt'] + T['gather']; old = T['mend'] + T['occt'] + T['nodes'] + T['tris']
    print(f"{B.get('part', folder)}: {len(cases)} meshExact calls on {platform.system()} {platform.machine()}, Python {platform.python_version()}"
          + (' [--clean]' if CLEAN else '') + (' [--parallel]' if PARALLEL else ''))
    print(f"  faces {faces}, {pre} came with a triangulation in the saved solid; triangles made {tris}; solids mended {mended}")
    print(f"  today (WebAssembly, from the recording): {wasm:.2f} s")
    print(f"  native {native:.2f} s = mend {T['mend']:.2f} + OpenCascade meshing {T['occt']:.2f} + triangles read out {T['gather']:.2f}   (reading the solids {T['read']:.2f} s, not counted)")
    print(f"  with the old Python loop {old:.2f} s (points {T['nodes']:.2f} + triangles {T['tris']:.2f}); the new read-out gives the same triangles, areas and volume in {newsame} of {len(cases)} calls")
    if NUMPY: print(f"  numpy triangles (points read the same way): {T['numpy']:.2f} s against {T['nodes'] + T['tris']:.2f} s, same results in {npsame} of {len(cases)} calls")
    rows.sort(key=lambda x: -(x['mend_ms'] + x['occt_ms'] + x['gather_ms']))
    print('  slowest calls (feature: faces, triangles, today ms; native mend / OpenCascade / read-out ms; old Python loop ms):')
    for x in rows[:8]: print(f"    {x['feature']}: {x['faces']} faces, {x['triangles']} triangles, today {x['today_ms']}; native {x['mend_ms']} / {x['occt_ms']} / {x['gather_ms']}; old {x['python_ms']}")
    out = os.path.join(folder, 'mesh-timing' + ('-clean' if CLEAN else '') + ('-parallel' if PARALLEL else '') + '.json')
    json.dump({'system': platform.platform(), 'times_s': T, 'today_s': wasm, 'rows': rows}, open(out, 'w'), indent=1); print('  written to', out)


if __name__ == '__main__':
    main()
