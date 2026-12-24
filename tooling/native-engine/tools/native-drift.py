"""Measures the solids native-drift.mjs saved (SAVE=<folder>) side by side in this engine: volume the app's way and
precisely (Gauss-Kronrod to 1e-9 relative), surface area, and how far apart the two surfaces are. Tells a real shape
difference from measuring noise.   python native-drift.py <folder>"""
import io, sys, glob, os
sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..', 'engine'))
from OCP.BinTools import BinTools
from OCP.TopoDS import TopoDS_Shape
from OCP.Message import Message_ProgressRange
from OCP.GProp import GProp_GProps
from OCP.BRepGProp import BRepGProp
from OCP.BRepExtrema import BRepExtrema_DistShapeShape
from OCP.BRepAlgoAPI import BRepAlgoAPI_Cut


def read(p):
    s = TopoDS_Shape(); BinTools.Read_s(s, io.BytesIO(open(p, 'rb').read()), Message_ProgressRange()); return s


def vol(s, eps=None):
    g = GProp_GProps()
    if eps is None: BRepGProp.VolumeProperties_s(s, g, False, False, False)
    else: BRepGProp.VolumeProperties_s(s, g, eps, False)
    return g.Mass()


def centre(s):
    g = GProp_GProps(); BRepGProp.VolumeProperties_s(s, g, 1e-9, False); c = g.CentreOfMass(); return [c.X(), c.Y(), c.Z()]


def face_areas(s):
    """Each face's precise area, smallest first: the two solids' faces compared one by one, without a boolean (a cut of two
    identical solids gave up on Windows and took 217 s: Windows' 18e report)."""
    from OCP.TopExp import TopExp_Explorer
    from OCP.TopAbs import TopAbs_FACE
    out = []; e = TopExp_Explorer(s, TopAbs_FACE)
    while e.More():
        g = GProp_GProps(); BRepGProp.SurfaceProperties_s(e.Current(), g, 1e-9, False); out.append(g.Mass()); e.Next()
    return sorted(out)


def area(s):
    g = GProp_GProps(); BRepGProp.SurfaceProperties_s(s, g, 1e-9, False); return g.Mass()


d = sys.argv[1]
if '--json' in sys.argv:  # native-build.mjs: one line of JSON per body
    import json
    for t in sorted(glob.glob(os.path.join(d, 'today-*.bin'))):
        k = t.rsplit('-', 1)[1].split('.')[0]; n = os.path.join(d, f'native-{k}.bin')
        if not os.path.exists(n): continue
        A, B = read(t), read(n); ca, cb = centre(A), centre(B); fa, fb = face_areas(A), face_areas(B)
        print(json.dumps({'body': int(k), 'precise': [vol(A, 1e-9), vol(B, 1e-9)], 'centre': [ca, cb], 'faces': [len(fa), len(fb)],
                          'face_area_worst': max((abs(x - y) for x, y in zip(fa, fb)), default=0.0), 'face_area_rel_worst': max((abs(x - y) / max(x, 1e-9) for x, y in zip(fa, fb)), default=0.0)}))
    sys.exit(0)
for t in sorted(glob.glob(os.path.join(d, 'today-*.bin'))):
    k = t.rsplit('-', 1)[1]; n = os.path.join(d, 'native-' + k)
    if not os.path.exists(n): print('body', k, 'no native solid'); continue
    A, B = read(t), read(n)
    va, vb = vol(A), vol(B); pa, pb = vol(A, 1e-9), vol(B, 1e-9)
    print(f'body {k.split(".")[0]}: the app\'s way {va:.4f} / {vb:.4f} ({vb - va:+.4f});  precise {pa:.4f} / {pb:.4f} ({pb - pa:+.4f});  area {area(A):.4f} / {area(B):.4f}')
    for name, x, y in (('today minus native', A, B), ('native minus today', B, A)):
        c = BRepAlgoAPI_Cut(x, y)
        if c.IsDone(): print(f'  {name}: {vol(c.Shape(), 1e-9):.4f} mm3')
