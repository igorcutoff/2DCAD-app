"""Where a big solid's native time goes, piece by piece (Knurl Cut Bar: native slower than today on the PC, faster on the Mac mini).

Takes a bench recording (bench-record.mjs) and the solid with the most faces any recorded call made (the knurl: 9,828
faces), read fresh for each step, and times what the native engine does with it after making it:
  mend       looseness check and retighten (server.py 'mend')
  mesh       kernel_native.mesh_fine's parts: the vertex box, the surface-type loop, the free-form faces (face by face as
             before 2026-12-19, and in one call, one core and all cores), the rest of the solid; then the triangles read out
  measure    volume and centre, surface area, exact box (server.py 'measure', what the app asks for after each build)
It also says how many faces of each surface type the solid has. Nothing is changed or written but knurl-timing.json.

    ~/2DCADCAM-native/env/bin/python knurl-timing.py ~/2DCADCAM-native/bench/<name>
Windows:
    %USERPROFILE%\\2DCADCAM-native\\env\\Scripts\\python.exe native-engine\\tools\\knurl-timing.py %USERPROFILE%\\2DCADCAM-native\\bench\\<name>
"""
import json, math, os, sys, time

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, '..', 'engine'))
import kernel_native as K  # noqa: E402
from OCP.BRep import BRep_Tool, BRep_Builder  # noqa: E402
from OCP.BRepAdaptor import BRepAdaptor_Surface  # noqa: E402
from OCP.BRepBndLib import BRepBndLib  # noqa: E402
from OCP.BRepGProp import BRepGProp  # noqa: E402
from OCP.BRepMesh import BRepMesh_IncrementalMesh  # noqa: E402
from OCP.BRepTools import BRepTools  # noqa: E402
from OCP.Bnd import Bnd_Box  # noqa: E402
from OCP.GeomAbs import GeomAbs_BSplineSurface, GeomAbs_BezierSurface, GeomAbs_OffsetSurface, GeomAbs_OtherSurface  # noqa: E402
from OCP.GProp import GProp_GProps  # noqa: E402
from OCP.TopAbs import TopAbs_FACE, TopAbs_VERTEX  # noqa: E402
from OCP.TopoDS import TopoDS, TopoDS_Compound  # noqa: E402

folder = os.path.expanduser(sys.argv[1]) if len(sys.argv) > 1 else sys.exit(__doc__)
cases = json.load(open(os.path.join(folder, 'bench.json')))['cases']
big = max((c['result'] for c in cases if isinstance(c.get('result'), dict) and c['result'].get('file')), key=lambda r: r['n'])
FREE = (GeomAbs_BSplineSurface, GeomAbs_BezierSurface, GeomAbs_OffsetSurface, GeomAbs_OtherSurface)


def fresh():
    X = K.read_solid(open(os.path.join(folder, big['file'] + '.bin'), 'rb').read(), big['n'], big['faces']); BRepTools.Clean_s(X['shape']); return X


def clock(fn):
    t = time.perf_counter(); v = fn(); return round(1000 * (time.perf_counter() - t), 1), v


def faces(S): return [TopoDS.Face(x) for x in K.each(S, TopAbs_FACE)]


def compound(fs):
    c = TopoDS_Compound(); b = BRep_Builder(); b.MakeCompound(c)
    for f in fs: b.Add(c, f)
    return c


out = {'solid': big['file'], 'faces': big['n']}
X = fresh(); S = X['shape']
types = {}
for f in faces(S): t = BRepAdaptor_Surface(f, True).GetType().name; types[t] = types.get(t, 0) + 1
out['surface types'] = types
out['mend'], _ = clock(lambda: K.retighten(fresh()))

X = fresh(); S = X['shape']
out['vertex box'], defl = clock(lambda: (lambda xs: max(0.002, math.dist([min(p.X() for p in xs), min(p.Y() for p in xs), min(p.Z() for p in xs)], [max(p.X() for p in xs), max(p.Y() for p in xs), max(p.Z() for p in xs)]) * 2e-4))([BRep_Tool.Pnt_s(TopoDS.Vertex(x)) for x in K.each(S, TopAbs_VERTEX)]))
out['surface-type loop'], free = clock(lambda: [f for f in faces(S) if BRepAdaptor_Surface(f, True).GetType() in FREE])
for way in ('face by face', 'one call, one core', 'one call, all cores'):
    X = fresh(); S = X['shape']; fr = [f for f in faces(S) if BRepAdaptor_Surface(f, True).GetType() in FREE]
    if way == 'face by face': ms, _ = clock(lambda: [BRepMesh_IncrementalMesh(f, defl, False, 0.2, False) for f in fr])
    else: ms, _ = clock(lambda: BRepMesh_IncrementalMesh(compound(fr), defl, False, 0.2, way.endswith('all cores')))
    out[f'free-form faces, {way}'] = ms
    out[f'rest, one core (after {way})'], _ = clock(lambda: BRepMesh_IncrementalMesh(S, defl, False, 0.05, False))
X = fresh(); S = X['shape']
out['whole solid, all cores'], _ = clock(lambda: BRepMesh_IncrementalMesh(S, defl, False, 0.05, True))
out['read-out'], g = clock(lambda: K.gather_mesh(X)); out['triangles (whole solid at 0.05 rad, so more than the app makes)'] = len(g['pos']) // 9


def vol():
    h = GProp_GProps(); BRepGProp.VolumeProperties_s(S, h, False, False, False); return h.Mass()


def area():
    h = GProp_GProps(); BRepGProp.SurfaceProperties_s(S, h, False, False); return h.Mass()


def box():
    b = Bnd_Box(); BRepBndLib.AddOptimal_s(S, b, False, False); return b


X = fresh(); S = X['shape']
out['measure: volume and centre'], _ = clock(vol)
out['measure: surface area'], _ = clock(area)
out['measure: exact box'], _ = clock(box)
w = max(len(k) for k in out)
for k, v in out.items(): print(f'  {k:<{w}}  {v}' + (' ms' if isinstance(v, float) else ''))
json.dump(out, open(os.path.join(folder, 'knurl-timing.json'), 'w'), indent=1)
print('  written to', os.path.join(folder, 'knurl-timing.json'))
