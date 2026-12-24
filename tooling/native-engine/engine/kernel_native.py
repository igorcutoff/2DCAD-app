"""The native engine's copy of app/src/geom/kernel.js (performance plan 2.D), ported export by export.

Each function here does what the kernel.js function of the same name does, call for call, so a part comes out the same
in both engines, with the same face names. A solid is a dict {'shape': TopoDS_Shape, 'faces': [(face, id), ...]}, as
kernel.js's { shape, faces: [{ face, id }] }. native-engine/tools/bench.py checks every ported export against today's
engine on recorded calls (safeguards S1 and S2) before the app may use it.

Ported so far: booleanExact (with adds, sliverIn, unify, nameByPlace, carry, volumeOf, meshFine's whole-shape pass);
touchesExact, isValidExact, boxExact, volumeOf, planeOfFace, exactRefs, circlesOf; filletExact (with splitHoles, filletLocal).
"""
import io, math, os, re, sys
import numpy as np  # mesh read-out (gather_mesh); loaded with the engine, not at the first mesh

from OCP.BinTools import BinTools, BinTools_FormatVersion
from OCP.BOPAlgo import BOPAlgo_GlueShift
from OCP.BRep import BRep_Tool
from OCP.BRepAlgoAPI import BRepAlgoAPI_Common, BRepAlgoAPI_Cut, BRepAlgoAPI_Fuse
from OCP.BRepBndLib import BRepBndLib
from OCP.BRepBuilderAPI import BRepBuilderAPI_Copy, BRepBuilderAPI_MakeVertex, BRepBuilderAPI_Transform
from OCP.BRepCheck import BRepCheck_Analyzer
from OCP.BRepExtrema import BRepExtrema_DistShapeShape
from OCP.BRepGProp import BRepGProp
from OCP.BRepLib import BRepLib
from OCP.BRepMesh import BRepMesh_IncrementalMesh
from OCP.Bnd import Bnd_Box
from OCP.GProp import GProp_GProps
from OCP.Message import Message_ProgressRange
from OCP.ShapeUpgrade import ShapeUpgrade_UnifySameDomain
from OCP.TopAbs import TopAbs_EDGE, TopAbs_FACE, TopAbs_SHAPE, TopAbs_SOLID, TopAbs_VERTEX
from OCP.TopExp import TopExp_Explorer
from OCP.TopLoc import TopLoc_Location
from OCP.TopoDS import TopoDS, TopoDS_Shape
if not hasattr(TopoDS, 'Face'):  # OpenCascade 7.8 builds name the static casts Face_s, Edge_s, ...
    import types
    TopoDS = types.SimpleNamespace(**{k: getattr(TopoDS, k + '_s') for k in ('Face', 'Edge', 'Vertex', 'Wire', 'Shell', 'Solid', 'Compound')})
try:  # OpenCascade 8.0 builds name the lists by their contents; 7.x builds keep the TopTools names
    from OCP.collections import List_TopoDS_Shape as TopTools_ListOfShape, IndexedMap_TopoDS_Shape_TopTools_ShapeMapHasher as TopTools_IndexedMapOfShape
except ImportError:
    from OCP.TopTools import TopTools_ListOfShape, TopTools_IndexedMapOfShape
from OCP.gp import gp_Pnt, gp_Trsf

THREAD_FUZZY = 1e-4
SLIVER = 1e-3  # mm
PIECES_MAX = 600  # faces: above this a shell is not put together piece by piece (kernel.js PIECES_MAX)

# Settings the engine process may change (kernel.js always runs one core; the native engine may use them all).
PARALLEL = False

failures = 0


class ExactFailed(Exception):
    pass


# ---------- solids in and out ----------
def read_solid(data, n, faces):
    """A solid saved by kernel.js benchSolid / saveForRestart: binary BREP, and each named face as its place among the solid's faces."""
    shape = TopoDS_Shape(); BinTools.Read_s(shape, io.BytesIO(data), Message_ProgressRange())
    L = faces_of(shape)
    if len(L) != n: raise ValueError(f'{len(L)} faces read back, {n} saved')
    return {'shape': shape, 'faces': [(TopoDS.Face(L[f['i']].Reversed()) if f.get('rev') else L[f['i']], f['id']) for f in faces]}


def write_solid(X, bare=False):
    """The solid as binary BREP and its faces' names by place. bare: without the triangles it was last meshed with (a part file, plan 5.1.6: they are 7 times the solid itself)."""
    L = faces_of(X['shape']); out = []; n = len(L); at = 0  # looked for from after the last one found: the names are mostly in the solid's own order, and a knurl has thousands of faces
    for face, fid in X['faces']:
        i = next((k % n for k in range(at, at + n) if L[k % n].IsSame(face)), -1)
        if i >= 0: at = i + 1
        out.append({'i': i, 'id': fid, 'rev': i >= 0 and face.Orientation() != L[i].Orientation()})
    b = io.BytesIO(); BinTools.Write_s(X['shape'], b, False, False, BinTools_FormatVersion.BinTools_FormatVersion_CURRENT, Message_ProgressRange()) if bare else BinTools.Write_s(X['shape'], b, Message_ProgressRange())
    return {'bytes': b.getvalue(), 'n': len(L), 'faces': out}


# ---------- STEP (performance plan 3.1.5) ----------
def solids_in(shape): return list(each(shape, TopAbs_SOLID))


def step_write(Xs, schema):
    """The solids as one STEP part (kernel.js stepWrite): the file's bytes, and how many solids each has."""
    from OCP.Interface import Interface_Static
    from OCP.STEPControl import STEPControl_StepModelType, STEPControl_Writer
    from OCP.TopoDS import TopoDS_Builder, TopoDS_Compound
    from OCP.IFSelect import IFSelect_ReturnStatus
    quiet(); c, b = TopoDS_Compound(), TopoDS_Builder(); b.MakeCompound(c)
    for X in Xs: b.Add(c, X['shape'])
    w = STEPControl_Writer()  # the settings exist once a writer does
    Interface_Static.SetCVal_s('write.step.schema', 'AP242DIS' if schema == 'AP242' else 'AP214IS'); Interface_Static.SetIVal_s('write.step.assembly', 0)  # one part with all its solids, not an assembly
    done = IFSelect_ReturnStatus.IFSelect_RetDone; out = io.BytesIO()
    if w.Transfer(c, STEPControl_StepModelType.STEPControl_AsIs) != done or w.WriteStream(out) != done: raise ValueError('the engine could not write the STEP file')
    return out.getvalue(), [len(solids_in(X['shape'])) for X in Xs]


STEP_FINE = 1e-4  # mm: the precision a dense free-form file is read at first (see step_read)


def dense_step(data):
    """kernel.js denseStep: (faces, edges) listed by a STEP file over 1 MB with free-form faces and no curves on them, else None."""
    if len(data) < 1e6 or b'PCURVE' in data or b'B_SPLINE_SURFACE' not in data: return None
    return data.count(b'ADVANCED_FACE'), len(re.findall(rb'(?<![A-Z_])EDGE_CURVE', data))


def step_read(data):
    """Every solid of a STEP file, in millimetres. A dense free-form file (a lead screw: 14 s) is read at STEP_FINE first: at its own
    0.00001 mm nearly every point of a long edge was searched for over the whole surface. Used only when it gives every face and edge
    the file lists, and valid solids; else the file is read as always."""
    from OCP.STEPControl import STEPControl_Reader, STEPControl_Writer
    from OCP.Interface import Interface_Static
    def read(val):
        w = STEPControl_Writer()  # never written with: the settings below exist once a reader or a writer does
        Interface_Static.SetIVal_s('read.precision.mode', 1 if val else 0)
        if val: Interface_Static.SetRVal_s('read.precision.val', val)
        try:
            r = STEPControl_Reader(); r.ReadStream('in.step', io.BytesIO(data)); r.TransferRoots()
        finally: Interface_Static.SetIVal_s('read.precision.mode', 0)
        return [s for i in range(1, r.NbShapes() + 1) for s in solids_in(r.Shape(i))]
    quiet(); want = dense_step(data); out = None
    if want:
        try:
            out = read(STEP_FINE)
            if not out or (sum(len(faces_of(s)) for s in out), sum(len(edges_of(s)) for s in out)) != want or not all(is_valid({'shape': s}) for s in out): out = None
        except Exception: out = None
    return [{'shape': s, 'faces': []} for s in (out or read(None))]


def quiet():
    """OpenCascade's STEP code reports every transfer on stdout, which the app reads only until "ready": it would fill up."""
    from OCP.Message import Message, Message_Printer
    Message.DefaultMessenger_s().RemovePrinters(Message_Printer.get_type_descriptor_s())


# ---------- small helpers ----------
def P(v): return gp_Pnt(v[0], v[1], v[2])


def each(shape, kind):
    ex = TopExp_Explorer(shape, kind, TopAbs_SHAPE)
    while ex.More():
        yield ex.Current(); ex.Next()


def faces_of(shape):
    """Each face once, in the order the explorer meets them (kernel.js facesOf). An indexed map, not every face compared with
    every other: a knurl has about 10,000 faces, and that was 96 million comparisons (13 s)."""
    from OCP.TopExp import TopExp
    M = TopTools_IndexedMapOfShape(); TopExp.MapShapes_s(shape, TopAbs_FACE, M)
    return [TopoDS.Face(M.FindKey(i)) for i in range(1, M.Extent() + 1)]


def name_lookup(faces):
    """A solid's (face, name) pairs by hash, for finding a face's name without comparing it with every face."""
    by = {}
    for f, fid in faces: by.setdefault(hash(f), []).append((f, fid))
    return lambda face, default=None: next((i for g, i in by.get(hash(face), ()) if g.IsSame(face)), default)


def list_of(l):
    """The shapes in an OpenCascade list, as kernel.js listOf reads them (First, RemoveFirst on a copy). Python's own list(l)
    took 3.4 ms a list here (0.5 s of one 0.86 s boolean on an intake manifold); this way 1 microsecond."""
    n = l.Size(); out = []
    if not n: return out
    c = type(l)(l)
    for _ in range(n): out.append(c.First()); c.RemoveFirst()
    return out


def carry(op, inputs, result):
    """Names each face of a result after the face it came from."""
    pairs = []
    for face, fid in inputs:
        if op.IsDeleted(face): continue
        mod = list_of(op.Modified(face))
        if mod:
            for m in mod: pairs.append((m, fid))
        else: pairs.append((face, fid))
    find = name_lookup(pairs)  # by hash: compared with every other, a knurl's 9,828 faces took 5.6 s
    return [(face, find(face, 0)) for face in faces_of(result)]


def gap(a, b):
    """The least distance between two shapes, or infinity."""
    try:
        d = BRepExtrema_DistShapeShape(); d.LoadS1(a); d.LoadS2(b); d.Perform(Message_ProgressRange())
        return d.Value() if d.IsDone() else math.inf
    except Exception:
        return math.inf


def box_of(shape):
    b = Bnd_Box(); BRepBndLib.Add_s(shape, b, False); return b


def box_nums(sh):
    b = box_of(sh); lo, hi = b.CornerMin(), b.CornerMax()
    return [lo.X(), lo.Y(), lo.Z(), hi.X(), hi.Y(), hi.Z()]


def near_box(q, B, t):
    return B[0] - t <= q[0] <= B[3] + t and B[1] - t <= q[1] <= B[4] + t and B[2] - t <= q[2] <= B[5] + t


# ---------- volumes ----------
GAUSS8 = [(s * x, w) for x, w in ((0.1834346424956498, 0.362683783378362), (0.525532409916329, 0.3137066458778873), (0.7966664774136267, 0.2223810344533745), (0.9602898564975363, 0.1012285362903763)) for s in (1, -1)]


def loose_flat(f, X, Y):
    """kernel.js looseFlat: area and centroid of a flat face whose edges do not quite meet, each edge joined to its corner points; None when every corner is tight."""
    from OCP.BRepAdaptor import BRepAdaptor_Curve
    from OCP.GeomAbs import GeomAbs_Line, GeomAbs_Circle
    from OCP.TopAbs import TopAbs_FORWARD, TopAbs_REVERSED
    from OCP.TopExp import TopExp
    from OCP.gp import gp_Vec
    vs = [TopoDS.Vertex(x) for x in each(f, TopAbs_VERTEX)]
    if not vs or not max(BRep_Tool.Tolerance_s(v) for v in vs) > 1e-4: return None
    o = BRep_Tool.Pnt_s(vs[0]); o = (o.X(), o.Y(), o.Z()); x3 = (X.X(), X.Y(), X.Z()); y3 = (Y.X(), Y.Y(), Y.Z())
    dot = lambda d, u: d[0] * u[0] + d[1] * u[1] + d[2] * u[2]
    def at(p): d = (p.X() - o[0], p.Y() - o[1], p.Z() - o[2]); return dot(d, x3), dot(d, y3)
    def way_of(p): d = (p.X(), p.Y(), p.Z()); return dot(d, x3), dot(d, y3)
    T = [0.0, 0.0, 0.0]
    def add(p, d, w): T[0] += (p[0] * d[1] - p[1] * d[0]) * w / 2; T[1] += p[0] * p[0] * d[1] * w / 2; T[2] -= p[1] * p[1] * d[0] * w / 2
    def straight(a, b, s):
        d = (b[0] - a[0], b[1] - a[1])
        for g, w in GAUSS8: add((a[0] + d[0] * (1 + g) / 2, a[1] + d[1] * (1 + g) / 2), d, s * w / 2)
    for x in each(f, TopAbs_EDGE):
        e = TopoDS.Edge(x); way = e.Orientation()
        if BRep_Tool.Degenerated_s(e) or way not in (TopAbs_FORWARD, TopAbs_REVERSED): continue
        s = -1 if way == TopAbs_REVERSED else 1; F = TopoDS.Edge(e.Oriented(TopAbs_FORWARD)); c = BRepAdaptor_Curve(F); t0, t1 = c.FirstParameter(), c.LastParameter()
        a, b = at(c.Value(t0)), at(c.Value(t1)); straight(at(BRep_Tool.Pnt_s(TopExp.FirstVertex_s(F, False))), a, s); straight(b, at(BRep_Tool.Pnt_s(TopExp.LastVertex_s(F, False))), s)
        if c.GetType() == GeomAbs_Line: straight(a, b, s); continue
        n = 4 if c.GetType() == GeomAbs_Circle else 32; h = (t1 - t0) / n; p = gp_Pnt(0, 0, 0); v = gp_Vec(0, 0, 0)
        for i in range(n):
            for g, w in GAUSS8: c.D1(t0 + h * (i + (1 + g) / 2), p, v); add(at(p), way_of(v), s * w * h / 2)
    A = T[0]
    if not abs(A) > 0: return None
    cx, cy = T[1] / A, T[2] / A; return abs(A), tuple(o[i] + cx * x3[i] + cy * y3[i] for i in range(3))


GAUSS = {2: [(0.5773502691896257, 1), (-0.5773502691896257, 1)], 3: [(0, 0.8888888888888888), (0.7745966692414834, 0.5555555555555556), (-0.7745966692414834, 0.5555555555555556)],
         4: [(s * x, w) for x, w in ((0.3399810435848563, 0.6521451548625461), (0.8611363115940526, 0.3478548451374538)) for s in (1, -1)],
         6: [(s * x, w) for x, w in ((0.2386191860831969, 0.467913934572691), (0.6612093864662645, 0.3607615730481386), (0.932469514203152, 0.1713244923791704)) for s in (1, -1)], 8: GAUSS8}
LONG = 24  # pieces from which a face is measured here
LONG_MOST = 3e6  # the most points one face may take


def long_face(f, A):
    """kernel.js longFace: a long thread's face (hundreds of spans), or one with an edge stored in hundreds of tiny pieces, which the kernel measures wrong; its edges and their pieces, or None."""
    from OCP.BRepAdaptor import BRepAdaptor_Curve2d
    from OCP.GeomAbs import GeomAbs_BSplineSurface, GeomAbs_Cylinder, GeomAbs_Cone, GeomAbs_Sphere, GeomAbs_Torus, GeomAbs_BSplineCurve, GeomAbs_Line
    from OCP.TopAbs import TopAbs_FORWARD, TopAbs_REVERSED
    kind = A.GetType(); spline = kind == GeomAbs_BSplineSurface
    if not spline and kind not in (GeomAbs_Cylinder, GeomAbs_Cone, GeomAbs_Sphere, GeomAbs_Torus): return None
    ku = kv = []
    if spline: b = A.BSpline(); ku = [b.UKnot(i) for i in range(1, b.NbUKnots() + 1)]; kv = [b.VKnot(i) for i in range(1, b.NbVKnots() + 1)]
    v = kind in (GeomAbs_Cylinder, GeomAbs_Cone) or (spline and len(kv) < len(ku)); ki, ko = (kv, ku) if v else (ku, kv)  # v: the short way across the face is v, else u
    G = TopoDS.Face(f.Oriented(TopAbs_FORWARD)); edges = []; most = len(ko)
    for x in each(G, TopAbs_EDGE):
        e = TopoDS.Edge(x); way = e.Orientation()
        if way not in (TopAbs_FORWARD, TopAbs_REVERSED): continue
        c = BRepAdaptor_Curve2d(e, G); a, b = c.FirstParameter(), c.LastParameter(); br = [a, b]; n = 0
        if c.GetType() == GeomAbs_BSplineCurve: q = c.BSpline(); n = q.NbKnots(); br = [a, *(t for t in (q.Knot(i) for i in range(1, n + 1)) if a < t < b), b]
        most = max(most, n); edges.append([c, br, n, c.GetType() == GeomAbs_Line, -1 if way == TopAbs_REVERSED else 1])
    if most < LONG or not edges: return None
    def at(c, t): q = c.Value(t); return (q.Y(), q.X()) if v else (q.X(), q.Y())
    for e in edges:
        c, br, n, line, _ = e; a, b = br[0], br[-1]; P = [at(c, a + (b - a) * i / 8)[1] for i in range(9)]; lo, hi = min(P), max(P)
        cross = [k for k in ko if lo < k < hi] if spline else []; cut = len(cross) if spline else int((hi - lo) / 0.8)
        if line and cross: br += [a + (b - a) * (k - P[0]) / (P[8] - P[0]) for k in cross]
        elif cut + 2 > len(br): br += [a + (b - a) * i / (cut + 1) for i in range(1, cut + 1)]
        br.sort()
    first = max(edges, key=lambda e: e[2])  # the sum across starts at the edge with the most pieces: almost nothing to add along it
    return {'A': A, 'v': v, 'ki': ki, 'edges': edges, 'base': at(first[0], first[1][0])[0], 'step': math.inf if spline or v else 0.8, 'wide': ki[-1] - ki[0] if spline else 0, 's': -1 if f.Orientation() == TopAbs_REVERSED else 1}


def flat_knots(b, get, mult, n):
    return np.repeat([get(i) for i in range(1, n + 1)], [mult(i) for i in range(1, n + 1)]).astype(float)


def bspline_basis(deg, kn, n, t):
    """Where each t lies in a B-spline of n poles, and the deg + 1 basis values and slopes there (Cox and de Boor, all points at once)."""
    k = np.clip(np.searchsorted(kn, t, side='right') - 1, deg, n - 1); N = [np.ones_like(t)]; low = None
    for d in range(1, deg + 1):
        if d == deg: low = N
        new = [np.zeros_like(t) for _ in range(d + 1)]
        for r in range(d):
            a, b = kn[k + r + 1 - d], kn[k + r + 1]; q = N[r] / (b - a); new[r] += (b - t) * q; new[r + 1] += (t - a) * q
        N = new
    D = [np.zeros_like(t) for _ in range(deg + 1)]
    for r in range(deg):
        q = deg * low[r] / (kn[k + r + 1] - kn[k + r + 1 - deg]); D[r] -= q; D[r + 1] += q
    return k - deg, N, D


def curve_points(c):
    """A function giving points and slopes of a face's edge (in the face's own u, v) for many places at once; None for a kind asked of the kernel one by one."""
    from OCP.GeomAbs import GeomAbs_BSplineCurve, GeomAbs_Line
    k = c.GetType()
    if k == GeomAbs_Line:
        l = c.Line(); o, w = l.Location(), l.Direction(); return lambda t: (o.X() + t * w.X(), o.Y() + t * w.Y(), np.full_like(t, w.X()), np.full_like(t, w.Y()))
    if k != GeomAbs_BSplineCurve: return None
    b = c.BSpline()
    if b.IsPeriodic(): return None
    n = b.NbPoles(); deg = b.Degree(); kn = flat_knots(b, b.Knot, b.Multiplicity, b.NbKnots()); w = np.array([b.Weight(i) for i in range(1, n + 1)]); q = [b.Pole(i) for i in range(1, n + 1)]; H = np.array([[p.X() for p in q], [p.Y() for p in q], np.ones(n)]) * w
    def at(t):
        i, N, D = bspline_basis(deg, kn, n, t); v = [sum(N[r] * h[i + r] for r in range(deg + 1)) for h in H]; g = [sum(D[r] * h[i + r] for r in range(deg + 1)) for h in H]
        x, y = v[0] / v[2], v[1] / v[2]; return x, y, (g[0] - x * g[2]) / v[2], (g[1] - y * g[2]) / v[2]
    return at


def surface_points(A):
    """The same for the face's surface: point, slope along u, slope along v, each 3 x n; None for a kind asked of the kernel."""
    from OCP.GeomAbs import GeomAbs_BSplineSurface, GeomAbs_Cylinder, GeomAbs_Cone, GeomAbs_Sphere, GeomAbs_Torus
    k = A.GetType()
    if k == GeomAbs_BSplineSurface:
        b = A.BSpline()
        if b.IsUPeriodic() or b.IsVPeriodic(): return None
        nu, nv, du, dv = b.NbUPoles(), b.NbVPoles(), b.UDegree(), b.VDegree(); ku = flat_knots(b, b.UKnot, b.UMultiplicity, b.NbUKnots()); kv = flat_knots(b, b.VKnot, b.VMultiplicity, b.NbVKnots()); H = np.empty((4, nu, nv))
        for i in range(nu):
            for j in range(nv): p = b.Pole(i + 1, j + 1); w = b.Weight(i + 1, j + 1); H[:, i, j] = p.X() * w, p.Y() * w, p.Z() * w, w
        def at(u, v):
            i, N, E = bspline_basis(du, ku, nu, u); j, M, F = bspline_basis(dv, kv, nv, v); p = np.zeros((4, len(u))); pu = np.zeros_like(p); pv = np.zeros_like(p)
            for r in range(du + 1):
                for c in range(dv + 1): h = H[:, i + r, j + c]; p += h * (N[r] * M[c]); pu += h * (E[r] * M[c]); pv += h * (N[r] * F[c])
            w = p[3]; q = p[:3] / w; return q, (pu[:3] - q * pu[3]) / w, (pv[:3] - q * pv[3]) / w
        return at
    if k == GeomAbs_Cylinder: g = A.Cylinder(); r0 = g.Radius(); prof = lambda v: (np.full_like(v, r0), v, np.zeros_like(v), np.ones_like(v))
    elif k == GeomAbs_Cone: g = A.Cone(); r0 = g.RefRadius(); a = g.SemiAngle(); prof = lambda v: (r0 + v * math.sin(a), v * math.cos(a), np.full_like(v, math.sin(a)), np.full_like(v, math.cos(a)))
    elif k == GeomAbs_Sphere: g = A.Sphere(); r0 = g.Radius(); prof = lambda v: (r0 * np.cos(v), r0 * np.sin(v), -r0 * np.sin(v), r0 * np.cos(v))
    elif k == GeomAbs_Torus: g = A.Torus(); R0 = g.MajorRadius(); r0 = g.MinorRadius(); prof = lambda v: (R0 + r0 * np.cos(v), r0 * np.sin(v), -r0 * np.sin(v), r0 * np.cos(v))
    else: return None
    x = g.Position(); o = x.Location(); O, X, Y, Z = (np.array([[p.X()], [p.Y()], [p.Z()]]) for p in (o, x.XDirection(), x.YDirection(), x.Direction()))
    def at(u, v): r, h, dr, dh = prof(v); c, s = np.cos(u), np.sin(u); n = c * X + s * Y; return O + r * n + h * Z, r * (c * Y - s * X), dr * n + dh * Z
    return at


def long_cone(L, P):
    """kernel.js longCone: volume of the cone from P over such a face and its moments about P, along the edges (Green); None when a second go with fewer points differs.
    The face and its edges are read once and worked out many points at a time: asked of the kernel point by point, a lead screw took 9 s here and 34 s on the PC."""
    from OCP.gp import gp_Vec, gp_Pnt2d, gp_Vec2d
    from OCP.GeomAbs import GeomAbs_Cylinder, GeomAbs_Cone
    A, v, ki, base, step, wide = (L[k] for k in ('A', 'v', 'ki', 'base', 'step', 'wide')); left = [LONG_MOST]; P = np.array(P, float).reshape(3, 1)
    straight = A.GetType() in (GeomAbs_Cylinder, GeomAbs_Cone)  # across these two the sum is a polynomial two points get exactly
    def surf_one(u, w):
        p = gp_Pnt(0, 0, 0); a = gp_Vec(0, 0, 0); b = gp_Vec(0, 0, 0); out = np.empty((3, 3, len(u)))
        for i in range(len(u)): A.D1(u[i], w[i], p, a, b); out[:, :, i] = (p.X(), p.Y(), p.Z()), (a.X(), a.Y(), a.Z()), (b.X(), b.Y(), b.Z())
        return out
    def curve_one(c):
        def at(t):
            q = gp_Pnt2d(0, 0); d = gp_Vec2d(0, 0); out = np.empty((4, len(t)))
            for i in range(len(t)): c.D1(t[i], q, d); out[:, i] = q.X(), q.Y(), d.X(), d.Y()
            return out
        return at
    surf = surface_points(A) or surf_one; edges = [(curve_points(c) or curve_one(c), np.asarray(br, float), s) for c, br, n, _, s in L['edges']]; cut = np.array([-math.inf, *ki, math.inf])
    def run(big, small):
        T = np.zeros(4)
        for at, br, s in edges:
            g = np.array(GAUSS[small if len(br) > LONG else big]); h = np.diff(br); l = br[:-1][h > 0]; h = h[h > 0]
            for i0 in range(0, len(h), 2000):
                hh = h[i0:i0 + 2000]; t = (l[i0:i0 + 2000, None] + hh[:, None] * (1 + g[:, 0]) / 2).ravel(); x, y, dx, dy = at(t); inn, o = (y, x) if v else (x, y)
                w0 = s * (hh[:, None] * g[:, 1]).ravel() * (-dx if v else dy) / 2; ok = (w0 != 0) & (np.abs(inn - base) >= 1e-13); inn, o, w0 = inn[ok], o[ok], w0[ok]
                lo, hi = np.minimum(base, inn), np.maximum(base, inn); w0 = np.where(inn >= base, w0, -w0)
                if step < math.inf: m = np.maximum(np.ceil((hi - lo) / step), 1).astype(int); r = np.repeat(np.arange(len(lo)), m); q = np.arange(len(r)) - np.repeat(np.cumsum(m) - m, m); a = lo[r] + q * step; b = np.minimum(hi[r], a + step)
                elif len(cut) == 2: r = np.arange(len(lo)); a, b = lo, hi
                else:
                    f0 = np.searchsorted(cut, lo, side='right') - 1; m = np.maximum(np.searchsorted(cut, hi, side='left') - f0, 1); r = np.repeat(np.arange(len(lo)), m); q = f0[r] + np.arange(len(r)) - np.repeat(np.cumsum(m) - m, m); a = np.maximum(lo[r], cut[q]); b = np.minimum(hi[r], cut[q + 1])
                few = np.full(len(r), True) if straight else (hi - lo)[r] < 1e-3 * wide
                for k, on in ((2, few), (big, ~few)):
                    if not on.any(): continue
                    G = np.array(GAUSS[k]); aa, gg, rr = a[on], (b - a)[on], r[on]; left[0] -= len(aa) * k
                    if left[0] < 0: return None
                    for y_, z in G:
                        tt = aa + gg * (1 + y_) / 2; p, du, dv = surf(o[rr], tt) if v else surf(tt, o[rr]); p = p - P
                        e = (p[0] * (du[1] * dv[2] - du[2] * dv[1]) + p[1] * (du[2] * dv[0] - du[0] * dv[2]) + p[2] * (du[0] * dv[1] - du[1] * dv[0])) * w0[rr] * z * gg / 6; T[0] += e.sum(); T[1:] += 0.75 * (p @ e)
        return [float(L['s'] * t) for t in T]
    a = run(8, 4); b = a and run(6, 3)
    return a if b and all(math.isfinite(t) for t in a) and abs(a[0] - b[0]) <= 1e-5 * abs(a[0]) + 1e-3 else None


def curved_and_flat(shape):
    """kernel.js curvedAndFlat: cones over every face, with their tips in one point P; the curved faces measured together, each flat one from its area and centroid."""
    from OCP.BRep import BRep_Builder
    from OCP.BRepAdaptor import BRepAdaptor_Surface
    from OCP.GeomAbs import GeomAbs_Plane
    from OCP.TopAbs import TopAbs_REVERSED
    from OCP.TopoDS import TopoDS_Compound
    C = TopoDS_Compound(); bb = BRep_Builder(); bb.MakeCompound(C); flat = []; longs = []; curved = 0
    for x in each(shape, TopAbs_FACE):
        f = TopoDS.Face(x); A = BRepAdaptor_Surface(f, False)
        if A.GetType() != GeomAbs_Plane:
            try: L = long_face(f, A)
            except Exception: L = None
            if L: longs.append((f, L)); continue
            bb.Add(C, f); curved += 1; continue
        a = A.Plane().Position(); X, Y = a.XDirection(), a.YDirection(); s = -1 if f.Orientation() == TopAbs_REVERSED else 1  # X x Y, not Direction(): that one is the other way round on a left-handed plane
        try: S = loose_flat(f, X, Y)
        except Exception: S = None
        if not S: g = GProp_GProps(); BRepGProp.SurfaceProperties_s(f, g, 1e-6, False); c = g.CentreOfMass(); S = (g.Mass(), (c.X(), c.Y(), c.Z()))
        flat.append((*S, (s * (X.Y() * Y.Z() - X.Z() * Y.Y()), s * (X.Z() * Y.X() - X.X() * Y.Z()), s * (X.X() * Y.Y() - X.Y() * Y.X()))))
    V = 0.0; M = [0.0, 0.0, 0.0]; mean = lambda q: [sum(v) / len(q) for v in zip(*((p.X(), p.Y(), p.Z()) for p in q))]
    def add_flat(V, M, P):
        for A, c, n in flat:
            v = A * sum((c[i] - P[i]) * n[i] for i in range(3)) / 3; V += v; M = [M[i] + v * 0.75 * (c[i] - P[i]) for i in range(3)]
        return {'volume': V, 'centre': [P[i] + (M[i] / V if V else 0) for i in range(3)]}
    if longs:
        q = [BRep_Tool.Pnt_s(TopoDS.Vertex(x)) for x in each(shape, TopAbs_VERTEX)]; T0 = mean(q) if q else None; done = 0
        for f, L in longs:
            try: R = long_cone(L, T0) if T0 else None
            except Exception: R = None
            if not R: bb.Add(C, f); curved += 1; continue
            done += 1; V += R[0]; M = [M[i] + R[i + 1] for i in range(3)]
        if done:
            if not curved: return add_flat(V, M, T0)
            from OCP.BRepBuilderAPI import BRepBuilderAPI_MakeVertex
            q = [BRep_Tool.Pnt_s(TopoDS.Vertex(x)) for x in each(C, TopAbs_VERTEX)]; n = len(q) + 1; tot = [sum(v) for v in zip(*((p.X(), p.Y(), p.Z()) for p in q))] if q else [0, 0, 0]
            bb.Add(C, BRepBuilderAPI_MakeVertex(gp_Pnt(*[n * T0[i] - tot[i] for i in range(3)])).Vertex())  # one more vertex, placed so that the kernel's cones get the same tip
    pts = [BRep_Tool.Pnt_s(TopoDS.Vertex(x)) for x in each(C if curved else shape, TopAbs_VERTEX)]  # the tip OpenCascade itself takes: the middle of the shape's vertices
    if not pts:
        g = GProp_GProps(); BRepGProp.VolumePropertiesGK_s(shape, g, 1e-3, False, True, True, False, False); c = g.CentreOfMass(); return {'volume': g.Mass(), 'centre': [c.X(), c.Y(), c.Z()]}
    P0 = [sum(q) / len(pts) for q in zip(*((p.X(), p.Y(), p.Z()) for p in pts))]
    if curved:
        g = GProp_GProps(); BRepGProp.VolumePropertiesGK_s(C, g, 1e-3, False, True, True, False, False); m = g.Mass(); V += m; c = g.CentreOfMass()
        M = [M[i] + m * (v - P0[i]) for i, v in enumerate((c.X(), c.Y(), c.Z()))]
    return add_flat(V, M, P0)


def careful_props(shape):
    """kernel.js carefulMeasures: the volume and centre Mass Properties shows; up to 24 s on shelled spline walls."""
    def out(g): c = g.CentreOfMass(); return {'volume': g.Mass(), 'centre': [c.X(), c.Y(), c.Z()]}
    h = GProp_GProps(); BRepGProp.VolumeProperties_s(shape, h, False, False, False); q = out(h)
    r = curved_and_flat(shape)
    if not r['volume'] > 0 or not all(math.isfinite(x) for x in (r['volume'], *r['centre'])): return {'volume': None}
    return q if abs(r['volume'] - q['volume']) <= 1e-9 * q['volume'] else r


def volume_of(shape, precise=False):
    if precise == 'mesh':
        mesh_fine(shape); g = GProp_GProps(); BRepGProp.VolumeProperties_s(shape, g, False, False, True); return g.Mass()
    if precise:
        try:
            g = GProp_GProps(); BRepGProp.VolumePropertiesGK_s(shape, g, 1e-3, False, False, False, False, False); v = g.Mass()
            if math.isfinite(v): return v
        except Exception: pass
    h = GProp_GProps(); BRepGProp.VolumeProperties_s(shape, h, False, False, False); return h.Mass()


def area_of(f):
    g = GProp_GProps(); BRepGProp.SurfaceProperties_s(f, g, False, False); return g.Mass()


# ---------- the boolean ----------
def run_boolean(kind, a, b, fuzzy=0, glue=False):
    mk = BRepAlgoAPI_Fuse() if kind == 'fuse' else BRepAlgoAPI_Common() if kind == 'common' else BRepAlgoAPI_Cut()
    la = TopTools_ListOfShape(); la.Append(a); lb = TopTools_ListOfShape(); lb.Append(b)
    mk.SetArguments(la); mk.SetTools(lb); mk.SetNonDestructive(True); mk.SetRunParallel(PARALLEL)
    if fuzzy: mk.SetFuzzyValue(fuzzy)
    if glue: mk.SetGlue(BOPAlgo_GlueShift)
    try: mk.Build(Message_ProgressRange())
    except Exception: return None
    return mk if mk.IsDone() else None  # kernel.js also asks HasErrors(); OCP does not bind it, and OpenCascade never marks a boolean with errors done


def adds_by(op, a, b, shape, common, precise, thread=False):
    vA, vB, vR, vC = (volume_of(s, precise) for s in (a['shape'], b['shape'], shape, common))
    want = vA + vB - vC if op == 'union' else vA - vC
    tol = max(1e-6 * max(vA, vB) + 1e-3, min(1e-5 * max(vA, vB), 1e-3 * vC), 0.02 * vC if precise else 0, 0.05 * vC if thread and vR < vA else 0)
    return abs(vR - want) <= tol


def adds(op, a, b, shape, quick=False, fuzzy=0):
    cm = run_boolean('common', a['shape'], b['shape'], fuzzy)
    if not cm: return False
    common = cm.Shape()
    for precise in ([False, 'mesh'] if quick else [False, 'mesh', True]):
        if adds_by(op, a, b, shape, common, precise, fuzzy >= THREAD_FUZZY): return True
    return False


def sliver_in(shape):
    for x in each(shape, TopAbs_FACE):
        g = GProp_GProps(); BRepGProp.SurfaceProperties_s(x, g, False, False); h = GProp_GProps(); BRepGProp.LinearProperties_s(x, h, False, False)
        if h.Mass() > 0 and (2 * g.Mass()) / h.Mass() < SLIVER: return True
    return False


def is_valid(X): return BRepCheck_Analyzer(X['shape'], True, False).IsValid()


def transform_exact(X, m, rename, checked=True):
    """kernel.js transformExact; m is the 4x4 matrix as THREE's column-major elements."""
    e = m; tr = gp_Trsf(); tr.SetValues(e[0], e[4], e[8], e[12], e[1], e[5], e[9], e[13], e[2], e[6], e[10], e[14])
    op = BRepBuilderAPI_Transform(X['shape'], tr, True)
    if not op.IsDone(): raise ExactFailed('the exact copy failed')
    shape = op.Shape(); in_solid = [TopoDS.Face(x) for x in each(shape, TopAbs_FACE)]
    faces = []; find = name_lookup([(f, f) for f in in_solid])
    for face, fid in X['faces']:
        nf = op.ModifiedShape(face); faces.append((find(nf) or TopoDS.Face(nf), rename(fid)))
    Y = {'shape': shape, 'faces': faces}
    if checked and not is_valid(Y): raise ExactFailed('the exact copy is not valid')
    return Y


IDENTITY = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]
def fresh_copy(X): return transform_exact(X, IDENTITY, lambda i: i)


# ---------- naming faces merged by unify ----------
def apart(face):
    return TopoDS.Face(BRepBuilderAPI_Transform(face, gp_Trsf(), True).Shape())


def _tri_middles(face, which):
    fc = apart(face); BRepMesh_IncrementalMesh(fc, 0.5, True, 0.5, False); loc = TopLoc_Location()
    T = BRep_Tool.Triangulation_s(fc, loc)
    if T is None or not T.NbTriangles(): return []
    tr = loc.Transformation(); n = T.NbTriangles(); out = []
    for k in which(n):
        t = T.Triangle(k); q = [T.Node(t.Value(i)).Transformed(tr) for i in (1, 2, 3)]
        out.append(((q[0].X() + q[1].X() + q[2].X()) / 3, (q[0].Y() + q[1].Y() + q[2].Y()) / 3, (q[0].Z() + q[1].Z() + q[2].Z()) / 3))
    return out


def on_face(face, q):
    try:
        d = BRepExtrema_DistShapeShape(); d.LoadS1(BRepBuilderAPI_MakeVertex(P(q)).Vertex()); d.LoadS2(face); d.Perform(Message_ProgressRange())
        if not d.IsDone() or d.NbSolution() < 1: return q
        p = d.PointOnShape2(1); return (p.X(), p.Y(), p.Z())
    except Exception: return q


def inside_points(face):
    return [on_face(face, q) for q in _tri_middles(face, lambda n: list(dict.fromkeys([1, math.ceil(n / 2), n])))]


def inside_point(face):
    m = _tri_middles(face, lambda n: [1]); return m[0] if m else None


def name_by_place(face, old, cache):
    if not old: return 0
    best = None; fb = box_nums(face); key = ('boxes', id(old))
    if key not in cache: cache[key] = np.array([box_nums(of) for of, _ in old])
    B = cache[key]; t = 2e-3
    # an old face's points lie in its own box: where the boxes do not meet it cannot be on this face, and needs no mesh. All boxes in one go: a cut on a knurl names 2,200 merged faces among 9,832 old ones (17 s of a 20 s cut, one by one)
    lo, hi = np.array(fb[:3]) - t, np.array(fb[3:]) + t; near = np.flatnonzero(((B[:, :3] <= hi) & (lo <= B[:, 3:])).all(axis=1))
    one = len({old[k][1] for k in near}) == 1  # every face it can be has the same name: the first one found on it settles it, looking first at those wholly within its box
    if one: near = near[np.argsort(~((B[near, :3] >= lo) & (B[near, 3:] <= hi)).all(axis=1), kind='stable')]
    for k in near:
        of, oid = old[k]
        key = ('ips', id(of))
        if key not in cache: cache[key] = inside_points(of)
        on = False
        for q in cache[key]:
            if not near_box(q, fb, 1e-3): continue
            on = gap(BRepBuilderAPI_MakeVertex(P(q)).Vertex(), face) <= 1e-6
            if on: break
        if not on: continue
        if one: return oid
        a = area_of(of)
        # the larger old face names it; the same area (within 1e-9 of it): the higher name, as kernel.js nameByPlace
        if best is None or a > best[0] * (1 + 1e-9) or (a >= best[0] * (1 - 1e-9) and oid > best[1]): best = (a, oid)
    if best: return best[1]
    q = inside_point(face)
    if q:
        v = BRepBuilderAPI_MakeVertex(P(q)).Vertex(); gs = []
        for k in np.flatnonzero(((B[:, :3] - 0.7 <= q) & (q <= B[:, 3:] + 0.7)).all(axis=1)):
            of, oid = old[k]
            gs.append((gap(v, of), oid))
        gs.sort(key=lambda x: x[0])
        if gs and gs[0][0] < 0.6 and (len(gs) < 2 or gs[1][0] > gs[0][0] * 2 + 1e-9): return gs[0][1]
    return 0


def join_flats(X):
    """kernel.js joinFlats: only flat neighbours joined, every edge of a curved face kept."""
    from OCP.BRepAdaptor import BRepAdaptor_Surface
    from OCP.GeomAbs import GeomAbs_Plane
    u = ShapeUpgrade_UnifySameDomain(X['shape'], True, True, False)
    for f, _ in X['faces']:
        if BRepAdaptor_Surface(f, True).GetType() != GeomAbs_Plane:
            for e in each(f, TopAbs_EDGE): u.KeepShape(e)
    u.Build(); return u.Shape()


def unify(X, inputs=(), redo=None):
    u = ShapeUpgrade_UnifySameDomain(X['shape'], True, True, False); u.Build(); shape = u.Shape()
    named_x = [x for x in X['faces'] if x[1]]; named_in = [x for x in inputs if x[1]]; cache = {}
    now = faces_of(shape); sound = lambda sh: BRepCheck_Analyzer(sh, True).IsValid()
    if redo and not shape.IsSame(X['shape']) and not sound(shape) and not sound(X['shape']):  # joining edges spoiled the cut it was given as well: made again, faces joined only (kernel.js unify)
        Y = redo()
        if Y and sound(Y['shape']):
            w = ShapeUpgrade_UnifySameDomain(Y['shape'], False, True, False); w.Build(); shape = w.Shape()
            if not sound(shape): Y = redo(); shape = Y['shape']
            X = Y; now = faces_of(shape); named_x = [x for x in X['faces'] if x[1]]; cache = {}
    if not shape.IsSame(X['shape']) and not sound(shape) and sound(X['shape']):  # joining can spoil a sound solid (the lands of a sunk diamond knurl): kernel.js unify
        shape = join_flats(X); shape = shape if sound(shape) else X['shape']; now = faces_of(shape)
    faces = []; find = name_lookup(X['faces'])
    for face in now:
        fid = find(face)
        if not fid: fid = name_by_place(face, named_x, cache) or name_by_place(face, named_in, cache)
        faces.append((face, fid))
    return {'shape': shape, 'faces': faces}


def soft_boolean(asked, *rest):
    """A boolean the app only tries (kernel.js expectFailure): an error of OpenCascade's own is then a failed try, as in the browser engine."""
    if not (isinstance(asked, dict) and asked.get('soft')): return boolean_exact(*rest)
    from OCP.Standard import Standard_Failure
    try: return boolean_exact(*rest)
    except Standard_Failure as e: raise ExactFailed(f'The exact boolean failed ({e})')


def boolean_exact(A, B, op, fuzzy=0, quick=False):
    X = boolean_try(A, B, op, fuzzy, quick)
    if not quick or _valid(X['shape']): return X
    shape, made = _healed(X['shape'])  # a round face whose outline is a full turn off (a drill point cut through by a cross hole, in a shell under a knurl)
    return {'shape': shape, 'faces': [(next((n for o, n in made if o.IsSame(f)), f), i) for f, i in X['faces']]} if made else X


def boolean_try(A, B, op, fuzzy=0, quick=False):
    """kernel.js booleanExact: 'union' or 'subtract', checked, slivers closed, faces named and merged."""
    global failures
    for pass_ in range(1 if quick else 2):
        a, b = (fresh_copy(A), fresh_copy(B)) if pass_ else (A, B)
        mk = run_boolean('fuse' if op == 'union' else 'cut', a['shape'], b['shape'], fuzzy)
        if not mk: continue
        shape = mk.Shape()
        if not adds(op, a, b, shape, quick, fuzzy): continue
        inputs = a['faces'] + b['faces']; M, R = mk, shape; gapped = fuzzy
        if sliver_in(shape):
            fz = run_boolean('fuse' if op == 'union' else 'cut', a['shape'], b['shape'], SLIVER); fs = fz and fz.Shape()
            if fs and not sliver_in(fs) and adds(op, a, b, fs): M, R, gapped = fz, fs, SLIVER
        try: BRepLib.BuildCurves3d_s(R)
        except Exception: pass
        if fuzzy >= THREAD_FUZZY: return {'shape': R, 'faces': carry(M, inputs, R)}

        def redo():
            m = run_boolean('fuse' if op == 'union' else 'cut', a['shape'], b['shape'], gapped)
            if not m: return None
            q = m.Shape()
            try: BRepLib.BuildCurves3d_s(q)
            except Exception: pass
            return {'shape': q, 'faces': carry(m, inputs, q)}
        return unify({'shape': R, 'faces': carry(M, inputs, R)}, inputs, redo)
    failures += 1; raise ExactFailed('The exact boolean failed')


# ---------- questions about a solid (answers as plain data, as the bench and the bridge send them) ----------
def touches_exact(A, B): return gap(A['shape'], B['shape']) < 1e-6


def box_exact(X):
    b = Bnd_Box(); BRepBndLib.AddOptimal_s(X['shape'], b, False, False); lo, hi = b.CornerMin(), b.CornerMax()
    return [[lo.X(), lo.Y(), lo.Z()], [hi.X(), hi.Y(), hi.Z()]]


def plane_of_face(X, fid):
    from OCP.BRepAdaptor import BRepAdaptor_Surface
    from OCP.GeomAbs import GeomAbs_Plane
    from OCP.TopAbs import TopAbs_REVERSED
    P = None; any_ = False
    for face, i in X['faces']:
        if i != fid: continue
        any_ = True
        try: S = BRepAdaptor_Surface(face, True)
        except Exception: return {'planar': False}
        if S.GetType() != GeomAbs_Plane: return {'planar': False}
        ax = S.Plane().Position(); o = ax.Location(); dd = ax.Direction(); n = [dd.X(), dd.Y(), dd.Z()]
        if face.Orientation() == TopAbs_REVERSED: n = [-c for c in n]
        v = None
        for x in each(face, TopAbs_VERTEX):
            q = BRep_Tool.Pnt_s(TopoDS.Vertex(x)); v = [q.X(), q.Y(), q.Z()]; break
        d = n[0] * o.X() + n[1] * o.Y() + n[2] * o.Z()
        point = [v[k] + n[k] * (d - sum(n[j] * v[j] for j in range(3))) for k in range(3)] if v else [c * d for c in n]
        if P is None: P = {'planar': True, 'normal': n, 'd': d, 'point': point}
        elif sum(P['normal'][k] * n[k] for k in range(3)) < 1 - 1e-9 or abs(P['d'] - d) > 1e-6: return {'planar': False}
    return P if any_ else None


def exact_refs(X):
    from OCP.BRepAdaptor import BRepAdaptor_Surface
    from OCP.GeomAbs import GeomAbs_Plane
    pts = []
    for x in each(X['shape'], TopAbs_VERTEX):
        p = BRep_Tool.Pnt_s(TopoDS.Vertex(x)); pts.append([p.X(), p.Y(), p.Z()])
    planes = {}
    for face, fid in X['faces']:
        if not fid or fid in planes: continue
        try:
            S = BRepAdaptor_Surface(face, True)
            if S.GetType() != GeomAbs_Plane: continue
            ax = S.Plane().Position(); o = ax.Location(); d = ax.Direction()
            planes[fid] = {'o': [o.X(), o.Y(), o.Z()], 'n': [d.X(), d.Y(), d.Z()]}
        except Exception: pass
    return {'pts': pts, 'planes': [[k, v] for k, v in planes.items()]}


def touches_itself(X):
    """kernel.js touchesItself: the points where the outline of a flat face touches itself (more than two edge ends meet there)."""
    from OCP.BRepAdaptor import BRepAdaptor_Surface, BRepAdaptor_Curve
    from OCP.GeomAbs import GeomAbs_Plane
    from OCP.TopAbs import TopAbs_VERTEX, TopAbs_WIRE, TopAbs_FORWARD, TopAbs_REVERSED
    out = {}
    for face, _ in X['faces']:
        if BRepAdaptor_Surface(face, False).GetType() != GeomAbs_Plane: continue
        ends = {}
        for x in each(face, TopAbs_EDGE):
            E = [TopoDS.Vertex(v) for v in each(x, TopAbs_VERTEX) if v.Orientation() in (TopAbs_FORWARD, TopAbs_REVERSED)]
            pts = [(q.X(), q.Y(), q.Z()) for q in (BRep_Tool.Pnt_s(v) for v in E)]; K = [tuple(math.floor(c * 1e4 + 0.5) for c in p) for p in pts]
            if len(K) != 2: continue
            if math.dist(*pts) < 2e-4:  # a ring, or an edge of no length (a chamfer's corner on an imported part), which is not an end: its middle tells
                e = TopoDS.Edge(x)
                if BRep_Tool.Degenerated_s(e): continue
                c = BRepAdaptor_Curve(e); q = c.Value((c.FirstParameter() + c.LastParameter()) / 2)
                if math.dist((q.X(), q.Y(), q.Z()), pts[0]) < 2e-4: continue
            for k, p in zip(K, pts): ends.setdefault(k, [0, p])[0] += 1
        for k, (n, p) in ends.items():
            if n > 2: out[k] = list(p)
        W = []  # two rings can also touch without a corner there: the distance between them tells
        for w in each(face, TopAbs_WIRE):
            b = Bnd_Box(); BRepBndLib.Add_s(w, b, False)
            W.append((w, b, {tuple(math.floor(c * 1e4 + 0.5) for c in (q.X(), q.Y(), q.Z())) for q in (BRep_Tool.Pnt_s(TopoDS.Vertex(v)) for v in each(w, TopAbs_VERTEX))}))
        for i in range(1, len(W)):
            for j in range(i):
                if W[i][1].IsOut(W[j][1]) or any(k in out for k in W[i][2] & W[j][2]): continue
                D = BRepExtrema_DistShapeShape(); D.LoadS1(W[i][0]); D.LoadS2(W[j][0]); D.Perform(Message_ProgressRange())
                if not D.IsDone() or D.NbSolution() < 1 or D.Value() > 1e-4: continue
                q = D.PointOnShape1(1); p = [q.X(), q.Y(), q.Z()]; out[tuple(math.floor(c * 1e4 + 0.5) for c in p)] = p
    return list(out.values())


def circles_of(X):
    from OCP.BRepAdaptor import BRepAdaptor_Curve
    from OCP.GeomAbs import GeomAbs_Circle
    out = []; seen = set()
    for x in each(X['shape'], TopAbs_EDGE):
        try:
            c = BRepAdaptor_Curve(TopoDS.Edge(x))
            if c.GetType() != GeomAbs_Circle: continue
            C = c.Circle(); o = C.Location(); d = C.Axis().Direction()
            k = ','.join(f'{v:.6f}' for v in (o.X(), o.Y(), o.Z(), C.Radius()))
            if k in seen: continue
            seen.add(k); out.append({'c': [o.X(), o.Y(), o.Z()], 'n': [d.X(), d.Y(), d.Z()], 'r': C.Radius()})
        except Exception: pass
    return out


QUERIES = {
    'touchesExact': lambda S, a: touches_exact(S[0], S[1]),
    'isValidExact': lambda S, a: is_valid(S[0]),
    'boxExact': lambda S, a: box_exact(S[0]),
    'volumeOf': lambda S, a: volume_of(S[0]['shape'], a[0] if a else False),
    'planeOfFace': lambda S, a: plane_of_face(S[0], a[0]),
    'exactRefs': lambda S, a: exact_refs(S[0]),
    'circlesOf': lambda S, a: circles_of(S[0]),
    'touchesItself': lambda S, a: touches_itself(S[0]),
    'loosenessOf': lambda S, a: looseness(S[0]['shape']),
}


# ---------- fillet ----------
def edges_of(shape):
    """A solid's edges, each once, in the order the explorer meets them (kernel.js benchEdges numbers them the same way)."""
    from OCP.TopExp import TopExp
    M = TopTools_IndexedMapOfShape(); TopExp.MapShapes_s(shape, TopAbs_EDGE, M)  # first meetings in explorer order, as kernel.js benchEdges
    return [TopoDS.Edge(M.FindKey(i)) for i in range(1, M.Extent() + 1)]


def box_of_list(shapes):
    b = Bnd_Box()
    for s in shapes: BRepBndLib.Add_s(s, b, False)
    return b


def true_tolerances(X, what):
    """kernel.js trueTolerances: a result that fails the check only because an edge's tolerance is written down too small
    (0.0000013 mm off, said to be exact to 0.0000001) gets the measured one; nothing moves.
    On a copy: the result shares edges with the part it was made from, which a failed chamfer left 10 mm loose."""
    from OCP.BRepLib import BRepLib
    if is_valid(X): return
    try: X.update(transform_exact(X, IDENTITY, lambda i: i, False))
    except ExactFailed: return
    edges = [(e, BRep_Tool.Tolerance_s(e)) for e in edges_of(X['shape'])]
    try: BRepLib.UpdateInnerTolerances_s(X['shape'])
    except Exception: return
    if max([0] + [BRep_Tool.Tolerance_s(e) - t for e, t in edges]) > 1e-4: raise ExactFailed(f'the exact {what} came out invalid')


def check_solid(X, before, what):
    if not is_valid(X): raise ExactFailed(f'the exact {what} came out invalid')
    v = volume_of(X['shape'])
    if not (v > 0) or v > before * 1.5 + 1e-6 or v < before * 0.2: raise ExactFailed(f'the exact {what} came out wrong')


class FilletLost(ExactFailed):
    pass


def lost_faces(op, inputs, result, edges, r):
    near = box_of_list(edges); now = faces_of(result)
    for face, _ in inputs:
        if not op.IsDeleted(face) and (list_of(op.Modified(face)) or any(f.IsSame(face) for f in now)): continue
        if box_of_list([face]).Distance(near) > 2 * r + 1e-3: return True
    return False


class FilletInvalid(ExactFailed):
    pass


def runs_on(mk, B, edges, uid):
    """kernel.js runsOn: in a later step of the same fillet, the tangent chain runs on along an edge nobody picked, between two faces from before."""
    def mine(i): return uid * 4096 + 16 <= i < (uid + 1) * 4096
    if not any(mine(i) for _, i in B['faces']): return False
    for i in range(1, mk.NbContours() + 1):
        for j in range(1, mk.NbEdges(i) + 1):
            e = mk.Edge(i, j)
            if any(x.IsSame(e) for x in edges): continue
            L = [fid for face, fid in B['faces'] if any(x.IsSame(e) for x in each(face, TopAbs_EDGE))]
            if L and not any(mine(x) for x in L): return True
    return False


def fillet_once(B, edges, r, uid):
    """kernel.js filletOnce: a broken solid at the kernel's own settings is tried once more at finer ones."""
    try: return fillet_try(B, edges, r, uid, False)
    except FilletInvalid as e: first = e
    try: return fillet_try(B, edges, r, uid, True)
    except Exception: raise first


def fillet_try(B, edges, r, uid, fine):
    from OCP.BRepFilletAPI import BRepFilletAPI_MakeFillet
    from OCP.ChFi3d import ChFi3d_Rational
    mk = BRepFilletAPI_MakeFillet(B['shape'], ChFi3d_Rational)
    if fine: mk.SetParams(1e-2, 1e-5, 1e-6, 1e-5, 1e-6, 1e-3)  # ten times finer than its own 1e-4 and 1e-5
    for e in edges: mk.Add(r, e)
    try: mk.Build(Message_ProgressRange())
    except Exception as e: raise ExactFailed(str(e) or 'the exact fillet failed')
    if not mk.IsDone(): raise ExactFailed('the exact fillet failed')
    shape = mk.Shape(); faces = carry(mk, B['faces'], shape)
    ks = [fid - uid * 4096 - 16 for _, fid in B['faces']]; ks = [x for x in ks if 0 <= x < 4080]
    k = 1 + max([-1] + ks); named = []
    for f, fid in faces:
        if not fid: fid = uid * 4096 + 16 + k; k += 1
        named.append((f, fid))
    if lost_faces(mk, B['faces'], shape, edges, r): raise FilletLost('the exact fillet lost part of the body')
    out = {'shape': shape, 'faces': named}
    straighten_ends(named, {fid for _, fid in B['faces']})
    if not is_valid(out): raise FilletInvalid('the exact fillet came out invalid')
    if runs_on(mk, B, edges, uid): raise ExactFailed('the exact fillet ran on along an edge that was not picked')
    check_solid(out, volume_of(B['shape']), 'fillet')
    out['rounded'] = [mk.Edge(i, j) for i in range(1, mk.NbContours() + 1) for j in range(1, mk.NbEdges(i) + 1)]; return out  # every edge the kernel rounded, for mend_bends


HOOK = 0.1  # mm: an end piece of a round no longer than this can be the kernel's own extension of it


def straighten_ends(faces, before):
    """kernel.js straightenEnds: the kernel can end a round with a very short extra piece (0.02 mm on an intake manifold) whose points jump back and
    forth, so the round's edge turns back on itself (SOLIDWORKS: a self-crossing curve). Such a piece is put on a straight line, in
    the surface, its two long edges and their 2D curves alike, each by the same rule, so they still agree; its two ends stay. In
    place: a fillet's own surfaces and edges are new. All of it is put back when an edge then lies off its face."""
    from OCP.Geom import Geom_BSplineSurface, Geom_BSplineCurve
    from OCP.Geom2d import Geom2d_BSplineCurve
    from OCP.gp import gp_Pnt2d
    undo = []; n = 0; worst = 0.0
    def pieces(knots, mults, deg):
        """The first and last piece between knots where the curve may turn sharply, as (first pole, last pole, the knot inside)."""
        if len(knots) < 3: return []
        c = sum(mults[:2]) - deg; e = sum(mults[:-1]) - deg; last = sum(mults) - deg - 1
        return ([(1, c, knots[1], True)] if mults[1] >= deg else []) + ([(e, last, knots[-2], False)] if mults[-2] >= deg else [])
    def lay(knots, mults, deg, i, j, get, put):
        """Poles i..j where a straight line run at an even pace has them."""
        flat = [k for k, m in zip(knots, mults) for _ in range(m)]; g = lambda p: sum(flat[p:p + deg]) / deg
        a, b, ga, gb = get(i), get(j), g(i), g(j)
        for p in range(i + 1, j):
            t = (g(p) - ga) / (gb - ga); undo.append((put, p, get(p))); put(p, [x + (y - x) * t for x, y in zip(a, b)])
    def table(c): return [c.Knot(i) for i in range(1, c.NbKnots() + 1)], [c.Multiplicity(i) for i in range(1, c.NbKnots() + 1)], c.Degree()
    def turns(P):
        d = [_sub(q, p) for p, q in zip(P, P[1:])]; way = _sub(P[-1], P[0]); return any(_dot(x, way) < 0 for x in d)
    touched = []
    for f, fid in faces:
        if fid in before: continue
        s = BRep_Tool.Surface_s(f)
        if not isinstance(s, Geom_BSplineSurface) or not f.Location().IsIdentity(): continue
        U = s.NbUPoles(); kv = [s.VKnot(i) for i in range(1, s.NbVKnots() + 1)], [s.VMultiplicity(i) for i in range(1, s.NbVKnots() + 1)], s.VDegree()
        for i, j, knot, first in pieces(*kv):
            row = lambda u: (lambda p: [s.Pole(u, p).X(), s.Pole(u, p).Y(), s.Pole(u, p).Z(), s.Weight(u, p)])
            rows = [[row(u)(p)[:3] for p in range(i, j + 1)] for u in (1, U)]
            if any(math.dist(R[0], R[-1]) > HOOK for R in rows) or not any(turns(R) for R in rows): continue
            n += 1
            for u in range(1, U + 1): lay(*kv, i, j, row(u), lambda p, v, u=u, s=s: s.SetPole(u, p, P(v), v[3]))
            for x in each(f, TopAbs_EDGE):
                e = TopoDS.Edge(x); c = BRep_Tool.Curve_s(e, 0.0, 0.0)
                if not isinstance(c, Geom_BSplineCurve): continue
                hit = next((q for q in pieces(*table(c)) if q[3] == first and abs(q[2] - knot) < 1e-7), None)
                if not hit or not e.Location().IsIdentity(): continue
                lay(*table(c), hit[0], hit[1], lambda p: [c.Pole(p).X(), c.Pole(p).Y(), c.Pole(p).Z(), c.Weight(p)], lambda p, v, c=c: c.SetPole(p, P(v), v[3]))
                for g, _ in faces:
                    if not any(y.IsSame(e) for y in each(g, TopAbs_EDGE)): continue
                    touched.append((e, g, c)); h = BRep_Tool.CurveOnSurface_s(e, g, 0.0, 0.0)
                    if not isinstance(h, Geom2d_BSplineCurve): continue
                    h.InsertKnot(knot, h.Degree(), 1e-9)  # a break at the same place, where it has none: the curve keeps its shape
                    kt = table(h); at = min(range(len(kt[0])), key=lambda m: abs(kt[0][m] - knot))
                    c0 = sum(kt[1][:at + 1]) - kt[2]; a_, b_ = (1, c0) if first else (c0, h.NbPoles())
                    lay(*kt, a_, b_, lambda p: [h.Pole(p).X(), h.Pole(p).Y(), h.Weight(p)], lambda p, v, h=h: h.SetPole(p, gp_Pnt2d(v[0], v[1]), v[2]))
    for e, g, c in touched:
        h = BRep_Tool.CurveOnSurface_s(e, g, 0.0, 0.0); s = BRep_Tool.Surface_s(g); a, b = c.FirstParameter(), c.LastParameter()
        for t in [a + (b - a) * q for q in (*(k / 40 for k in range(41)), 1e-4, 5e-4, 1e-3, 1 - 1e-3, 1 - 5e-4, 1 - 1e-4)]:
            q = h.Value(t); worst = max(worst, s.Value(q.X(), q.Y()).Distance(c.Value(t)) - BRep_Tool.Tolerance_s(e))
    if worst > 1e-5:
        for put, p, v in reversed(undo): put(p, v)
        return 0
    return n


def split_holes(B, edges):
    from OCP.BRepAdaptor import BRepAdaptor_Surface, BRepAdaptor_Curve
    from OCP.GeomAbs import GeomAbs_Plane
    from OCP.TopAbs import TopAbs_WIRE, TopAbs_SOLID
    from OCP.BRepTools import BRepTools
    from OCP.BRepBuilderAPI import BRepBuilderAPI_MakeEdge
    from OCP.BRepAlgoAPI import BRepAlgoAPI_Splitter
    cuts = []
    for face, _ in B['faces']:
        own = [e for e in edges if any(x.IsSame(e) for x in each(face, TopAbs_EDGE))]
        if not own: continue
        wires = []
        for x in each(face, TopAbs_WIRE):
            if not any(w.IsSame(x) for w in wires): wires.append(TopoDS.Wire(x))
        if len(wires) < 2: continue
        S = BRepAdaptor_Surface(face, True)
        if S.GetType() != GeomAbs_Plane: continue
        ax = S.Plane().Position(); X = [ax.XDirection().X(), ax.XDirection().Y(), ax.XDirection().Z()]; Y = [ax.YDirection().X(), ax.YDirection().Y(), ax.YDirection().Z()]
        N = [X[1] * Y[2] - X[2] * Y[1], X[2] * Y[0] - X[0] * Y[2], X[0] * Y[1] - X[1] * Y[0]]
        fb = box_of_list([face]); L = math.dist((fb.CornerMin().X(), fb.CornerMin().Y(), fb.CornerMin().Z()), (fb.CornerMax().X(), fb.CornerMax().Y(), fb.CornerMax().Z())) + 1
        samples = []
        for e in own:
            c = BRepAdaptor_Curve(e); a, b = c.FirstParameter(), c.LastParameter(); pts = []
            for i in range(33): q = c.Value(a + (b - a) * i / 32); pts.append((q.X(), q.Y(), q.Z()))
            samples.append(pts)
        outer = BRepTools.OuterWire_s(face)
        for w in wires:
            if w.IsSame(outer): continue
            wb = box_of_list([w]); lo, hi = wb.CornerMin(), wb.CornerMax(); c = [(lo.X() + hi.X()) / 2, (lo.Y() + hi.Y()) / 2, (lo.Z() + hi.Z()) / 2]
            cut = None
            for k in range(12):
                ca, sa = math.cos(k * math.pi / 12), math.sin(k * math.pi / 12); d = [X[i] * ca + Y[i] * sa for i in range(3)]
                side = [N[1] * d[2] - N[2] * d[1], N[2] * d[0] - N[0] * d[2], N[0] * d[1] - N[1] * d[0]]
                def sd(q): return sum((q[i] - c[i]) * side[i] for i in range(3))
                if all(all(sd(q) > 1e-6 for q in pts) or all(sd(q) < -1e-6 for q in pts) for pts in samples):
                    cut = BRepBuilderAPI_MakeEdge(P([c[i] - d[i] * L for i in range(3)]), P([c[i] + d[i] * L for i in range(3)])).Edge(); break
            if cut is None: return None
            cuts.append(cut)
    if not cuts: return None
    args = TopTools_ListOfShape(); args.Append(B['shape']); tools = TopTools_ListOfShape()
    for e in cuts: tools.Append(e)
    sp = BRepAlgoAPI_Splitter(); sp.SetArguments(args); sp.SetTools(tools)
    try: sp.Build(Message_ProgressRange())
    except Exception: return None
    if not sp.IsDone(): return None
    solids_ = [x for x in each(sp.Shape(), TopAbs_SOLID)]
    if len(solids_) != 1: return None
    shape = solids_[0]; Xs = {'shape': shape, 'faces': carry(sp, B['faces'], shape)}
    moved = []
    for e in edges:
        if sp.IsDeleted(e): return None
        m = list_of(sp.Modified(e))
        if len(m) > 1: return None
        moved.append(TopoDS.Edge(m[0]) if m else e)
    return {'X': Xs, 'edges': moved}


def move_seams(B, edges, size):
    """kernel.js moveSeams: on a fresh copy, tried at a few angles."""
    if not move_seams_at(B, edges, size, 0): return None
    old = edges_of(B['shape']); at = [next((i for i, o in enumerate(old) if o.IsSame(e)), -1) for e in edges]
    if -1 in at: return None
    for part in (0.5, 0.73, 0.36, 0.61):
        try: C = fresh_copy(B)
        except ExactFailed: return None
        E = edges_of(C['shape']); M = move_seams_at(C, [E[i] for i in at], size, part)
        if M: return M
    return None


def move_seams_at(B, edges, size, part):
    """kernel.js moveSeamsAt: a full round wall parted by two lines away from its corners, and the piece over its seam made again without the seam."""
    from OCP.BRepAdaptor import BRepAdaptor_Curve, BRepAdaptor_Surface
    from OCP.BRepAlgoAPI import BRepAlgoAPI_Splitter
    from OCP.BRepBuilderAPI import BRepBuilderAPI_MakeEdge, BRepBuilderAPI_MakeFace
    from OCP.Geom import Geom_CylindricalSurface, Geom_ConicalSurface
    from OCP.GeomAbs import GeomAbs_Cylinder, GeomAbs_Cone
    from OCP.ShapeFix import ShapeFix_Face
    from OCP.TopAbs import TopAbs_FORWARD, TopAbs_INTERNAL, TopAbs_REVERSED
    from OCP.TopoDS import TopoDS_Builder, TopoDS_Shell, TopoDS_Solid, TopoDS_Wire
    from OCP.gp import gp_Ax1, gp_Vec
    W = 2 * math.pi
    def edges_in(s): return [TopoDS.Edge(x) for x in each(s, TopAbs_EDGE)]
    def point(v): return BRep_Tool.Pnt_s(TopoDS.Vertex(v))
    try:
        ends = []
        for e in edges:
            V = list(each(e, TopAbs_VERTEX))
            if len(V) == 2 and not V[0].IsSame(V[1]): ends += V
        if not ends: return None
        walls = []; tools = TopTools_ListOfShape()
        for face, _ in B['faces']:
            A = BRepAdaptor_Surface(TopoDS.Face(face), True); kind = A.GetType()
            if kind not in (GeomAbs_Cylinder, GeomAbs_Cone): continue
            E = edges_in(face)
            if any(BRep_Tool.Degenerated_s(e) for e in E): continue
            seam = [e for i, e in enumerate(E) if any(q.IsSame(e) for q in E[i + 1:])]
            if not seam: continue
            q = A.Cylinder() if kind == GeomAbs_Cylinder else A.Cone(); ax = q.Position(); o = ax.Location(); x = gp_Vec(ax.XDirection()); y = gp_Vec(ax.YDirection())
            def ang(p, o=o, x=x, y=y): w = gp_Vec(o, p); return math.atan2(w.Dot(y), w.Dot(x)) % W
            s0 = ang(point(next(each(seam[0], TopAbs_VERTEX)))); corners = list(each(face, TopAbs_VERTEX))
            def beside(p): w = gp_Vec(o, p); return 2 * math.hypot(w.Dot(x), w.Dot(y)) * abs(math.sin((ang(p) - s0) / 2))
            if not any(beside(point(v)) < 2 * size and any(k.IsSame(v) for k in ends) for v in corners): continue
            if not part: return True
            us = [ang(point(v)) for v in corners]; U = []
            for lo in (0.0, math.pi):
                c = sorted([lo, lo + math.pi] + [u for u in us if lo < u < lo + math.pi]); g, at = 0.0, lo
                for a, b in zip(c, c[1:]):
                    if b - a > g + 1e-9: g, at = b - a, a
                U.append(at + g * part)
            for u in U:
                cr = []  # where the wall's own edges cross this angle: a line ending in the air made the splitter join corners
                for e in E:
                    if any(e.IsSame(k) for k in seam): continue
                    c = BRepAdaptor_Curve(e); t0 = c.FirstParameter(); dt = (c.LastParameter() - t0) / 64
                    def off(t, c=c, u=u): return math.remainder(ang(c.Value(t)) - u, W)
                    for k in range(64):
                        a, b = t0 + k * dt, t0 + (k + 1) * dt; fa, fb = off(a), off(b)
                        if (fa < 0) == (fb < 0) or abs(fa - fb) > 3: continue
                        for _ in range(60):
                            m = (a + b) / 2
                            if (off(m) < 0) == (fa < 0): a = m
                            else: b = m
                        cr.append(c.Value((a + b) / 2))
                n = A.Value(u, A.LastVParameter()); n = gp_Vec(A.Value(u, A.FirstVParameter()), n); cr.sort(key=lambda p: gp_Vec(o, p).Dot(n))
                if not cr or len(cr) % 2: return None
                for a, b in zip(cr[::2], cr[1::2]): tools.Append(BRepBuilderAPI_MakeEdge(a, b).Edge())
            walls.append((kind, q, ax, U, seam))
        if not walls: return None
        args = TopTools_ListOfShape(); args.Append(B['shape']); sp = BRepAlgoAPI_Splitter(); sp.SetArguments(args); sp.SetTools(tools); sp.Build(Message_ProgressRange())
        if not sp.IsDone(): return None
        solids_ = list(each(sp.Shape(), TopAbs_SOLID))
        if len(solids_) != 1 or any(e.Orientation() == TopAbs_INTERNAL for e in edges_in(solids_[0])): return None
        def now(e): return [TopoDS.Edge(m) for m in list_of(sp.Modified(e))] or [e]
        def tip(e, way): return next(v for v in each(e, TopAbs_VERTEX) if v.Orientation() == way)
        faces = list(carry(sp, B['faces'], solids_[0]))
        for kind, q, ax, U, seam in walls:
            old = [m for e in seam for m in now(e)]
            hit = [i for i, (f, _) in enumerate(faces) if BRepAdaptor_Surface(TopoDS.Face(f), False).GetType() == kind and any(e.IsSame(s) for e in edges_in(f) for s in old)]
            if not hit: return None
            f0, id0 = faces[hit[0]]; E = [e for i in hit for e in edges_in(faces[i][0].Oriented(TopAbs_FORWARD))]; left = [e for e in E if sum(k.IsSame(e) for k in E) == 1]
            turned = ax.Rotated(gp_Ax1(ax.Location(), ax.Direction()), (U[0] + U[1]) / 2 * (1 if ax.Direct() else -1))
            surf = Geom_CylindricalSurface(turned, q.Radius()) if kind == GeomAbs_Cylinder else Geom_ConicalSurface(turned, q.SemiAngle(), q.RefRadius())
            mf = None; bd = TopoDS_Builder()
            while left:
                L = [left.pop(0)]
                while not tip(L[-1], TopAbs_REVERSED).IsSame(tip(L[0], TopAbs_FORWARD)):
                    i = next((i for i, e in enumerate(left) if tip(e, TopAbs_FORWARD).IsSame(tip(L[-1], TopAbs_REVERSED))), -1)
                    if i < 0: return None
                    L.append(left.pop(i))
                w = TopoDS_Wire(); bd.MakeWire(w)
                for e in L: bd.Add(w, e)
                if mf is None: mf = BRepBuilderAPI_MakeFace(surf, w, False)
                else: mf.Add(w)
            if mf is None or not mf.IsDone(): return None
            fx = ShapeFix_Face(); fx.Init(mf.Face()); fx.SetPrecision(1e-6); fx.Perform()
            faces = [f for i, f in enumerate(faces) if i not in hit] + [(TopoDS.Face(fx.Face().Oriented(f0.Orientation())), id0)]
        bd = TopoDS_Builder(); shell = TopoDS_Shell(); bd.MakeShell(shell)
        for f, _ in faces: bd.Add(shell, f)
        shell.Closed(True); shape = TopoDS_Solid(); bd.MakeSolid(shape); bd.Add(shape, shell); X = {'shape': shape, 'faces': faces}; v = volume_of(B['shape'])
        if not is_valid(X) or not abs(volume_of(shape) - v) <= 1e-6 * v + 1e-3 or looseness(shape) > looseness(B['shape']) + 1e-5: return None
        has = edges_in(shape); moved = [now(e) for e in edges]
        if not all(any(h.IsSame(e) for h in has) for L in moved for e in L): return None
        return {'X': X, 'edges': moved}
    except Exception:
        return None


def fillet_local(B, edges, r, uid):
    from OCP.BRepPrimAPI import BRepPrimAPI_MakeBox
    from OCP.TopAbs import TopAbs_SOLID
    try:
        eb = box_of_list(edges); m = 3 * r + 1; lo, hi = eb.CornerMin(), eb.CornerMax()
        box = BRepPrimAPI_MakeBox(gp_Pnt(lo.X() - m, lo.Y() - m, lo.Z() - m), gp_Pnt(hi.X() + m, hi.Y() + m, hi.Z() + m)).Shape()
        cm = run_boolean('common', B['shape'], box); ct = run_boolean('cut', B['shape'], box)
        if not cm or not ct: return None
        solids_ = [TopoDS.Solid(x) for x in each(cm.Shape(), TopAbs_SOLID)]
        if len(solids_) != 1: return None
        A = {'shape': solids_[0], 'faces': carry(cm, B['faces'], solids_[0])}; rest = {'shape': ct.Shape(), 'faces': carry(ct, B['faces'], ct.Shape())}
        def in_a(e): return any(x.IsSame(e) for x in each(A['shape'], TopAbs_EDGE))
        moved = []
        for e in edges:
            if cm.IsDeleted(e): return None
            ms = [TopoDS.Edge(x) for x in list_of(cm.Modified(e))]; ms = [x for x in ms if in_a(x)]
            if ms: moved += ms
            elif in_a(e): moved.append(e)
            else: return None
        vB, vA, vRest = volume_of(B['shape']), volume_of(A['shape']), volume_of(rest['shape'])
        if abs(vA + vRest - vB) > 1e-6 * vB + 1e-3: return None
        F = fillet_once(A, moved, r, uid); vF = volume_of(F['shape'])
        if not (vF > 0) or abs(vF - vA) > 0.5 * vA: return None
        if vRest < 1e-9: check_solid(F, vB, 'fillet'); return F
        out = boolean_exact(rest, F, 'union'); check_solid(out, vB, 'fillet')
        if len(list(each(out['shape'], TopAbs_SOLID))) != 1: return None
        if abs(volume_of(out['shape']) - (vRest + vF)) > 1e-5 * vB + 1e-3: return None
        return out
    except Exception:
        return None


def mend_bends(B, Y, r, uid):
    """kernel.js mendBends: where two rounded edges meet at a slight bend (up to about 7 degrees) the kernel leaves a wedge open between the
    rounds; a small block round the corner is made again in two halves, each rounded on its own, and put in place of it."""
    from OCP.BRepAdaptor import BRepAdaptor_Curve
    from OCP.TopAbs import TopAbs_SOLID
    from OCP.gp import gp_Vec
    edges = Y.pop('rounded'); loose = looseness(Y['shape'])
    if not loose > 2e-3 or loose < 2 * looseness(B['shape']): return Y
    mine = lambda fid: uid * 4096 + 16 <= fid < (uid + 1) * 4096
    dot = lambda a, b: sum(x * y for x, y in zip(a, b))
    def unit(a): n = math.sqrt(dot(a, a)); return [x / n for x in a]
    try:
        ends = []
        for i, e in enumerate(edges):
            A = BRepAdaptor_Curve(e); g = GProp_GProps(); BRepGProp.LinearProperties_s(e, g, False, False)
            for u, sg in ((A.FirstParameter(), 1), (A.LastParameter(), -1)):
                q, d = gp_Pnt(), gp_Vec(); A.D1(u, q, d)
                ends.append({'i': i, 'e': e, 'len': g.Mass(), 'v': [q.X(), q.Y(), q.Z()], 't': [sg * x for x in unit([d.X(), d.Y(), d.Z()])]})
        Z = Y; n = 0; fresh = [(f, fid) for f, fid in Y['faces'] if mine(fid)]; cache = {}
        for k, p in enumerate(ends):
            M = [q for q in ends[k + 1:] if q['i'] != p['i'] and math.dist(q['v'], p['v']) < 1e-4]
            if len(M) != 1: continue
            q = M[0]; turn = math.acos(max(-1, min(1, -dot(p['t'], q['t']))))
            if turn < 2e-3 or turn > 0.125: continue
            N = unit([x - y for x, y in zip(p['t'], q['t'])]); h = min(0.5 * r, 0.4 * p['len'], 0.4 * q['len']); w = 1.6 * r
            if h < 2 * r * turn: continue
            u = [0, 1, 0] if abs(N[0]) > 0.8 else [1, 0, 0]; c = dot(u, N); u = unit([x - c * y for x, y in zip(u, N)])
            v = [N[1] * u[2] - N[2] * u[1], N[2] * u[0] - N[0] * u[2], N[0] * u[1] - N[1] * u[0]]
            def ring(d): return [[p['v'][m] + u[m] * x + v[m] * y + N[m] * d for m in range(3)] for x, y in ((-w, -w), (w, -w), (w, w), (-w, w))]
            def block(a, b): return prism_run({'rings': [ring(a), ring(b)], 'fid': 0})['shape']
            def half(d, E):
                cm = run_boolean('common', B['shape'], block(0, d))
                if not cm: raise ExactFailed('no block')
                so = [TopoDS.Solid(x) for x in each(cm.Shape(), TopAbs_SOLID)]
                if len(so) != 1: raise ExactFailed('more than one lump')
                A = {'shape': so[0], 'faces': carry(cm, B['faces'], so[0])}; own = list(each(so[0], TopAbs_EDGE))
                es = [TopoDS.Edge(x) for x in list_of(cm.Modified(E['e'])) if any(y.IsSame(x) for y in own)]
                if len(es) != 1: raise ExactFailed('the edge is not in the block')
                F = fillet_once(A, es, r, uid)
                F['faces'] = [(f, (name_by_place(f, fresh, cache) or fid) if not fid or mine(fid) else fid) for f, fid in F['faces']]
                return F
            try:
                F1, F2 = half(h, p), half(-h, q); ct = run_boolean('cut', Z['shape'], block(-h, h))
                if not ct: raise ExactFailed('no rest')
                rest = {'shape': ct.Shape(), 'faces': carry(ct, Z['faces'], ct.Shape())}
                want = sum(volume_of(x['shape']) for x in (rest, F1, F2))
                R = unify(boolean_exact(boolean_exact(F1, F2, 'union', 1e-3), rest, 'union', 1e-3), F1['faces'] + F2['faces'] + Z['faces'])
                if len(list(each(R['shape'], TopAbs_SOLID))) != 1 or not is_valid(R): raise ExactFailed('the corner did not join')
                if abs(volume_of(R['shape']) - want) > 1e-6 * want + 1e-3 * r ** 3 + 1e-4: raise ExactFailed('the size is wrong')
                Z = R; n += 1
            except Exception: pass  # the corner stays as the kernel made it
        return Z if n and looseness(Z['shape']) <= 0.7 * loose else Y
    except Exception:
        return Y


def fillet_exact(B, edges, r, uid):
    """kernel.js filletExact: constant radius on exact edges; on lost faces, holes cut across and tried again; then the piece around the edges."""
    far = None
    try:
        Y = mend_bends(B, fillet_once(B, edges, r, uid), r, uid)
        if not sloppy(Y, B, r): return Y
        far = Y; first = ExactFailed('the exact fillet left a corner open')
    except ExactFailed as e: first = e
    if isinstance(first, FilletLost):
        S = split_holes(B, edges)
        if S:
            try:
                out = unify(fillet_once(S['X'], S['edges'], r, uid), S['X']['faces']); check_solid(out, volume_of(B['shape']), 'fillet'); return out
            except ExactFailed: pass
    M = move_seams(B, edges, math.inf if far else r)
    if M:
        try:
            out = fillet_once(M['X'], [e for L in M['edges'] for e in L], r, uid); check_solid(out, volume_of(B['shape']), 'fillet')
            if not sloppy(out, B, r): return out
        except ExactFailed: pass
    if far and agrees(far, B): return far
    L = fillet_local(B, edges, r, uid)
    if L: return L
    raise first


SOLID_CALLS = {
    'booleanExact': lambda S, a: soft_boolean(a, S[0], S[1], a['op'] if isinstance(a, dict) else a[0], (a.get('fuzzy') if isinstance(a, dict) else a[1]) or 0, bool(a.get('quick') if isinstance(a, dict) else a[2])),
    'filletExact': lambda S, a: (lambda E: fillet_exact(S[0], [E[i] for i in a[0]], a[1], a[2]))(edges_of(S[0]['shape'])),
}


# ---------- profiles from plain data (kernel.js profilePieces / faceFromPieces) ----------
def _arr(pts, h=False):
    try: from OCP.collections import Array1_gp_Pnt as A1, HArray1_gp_Pnt as H1
    except ImportError: from OCP.TColgp import TColgp_Array1OfPnt as A1, TColgp_HArray1OfPnt as H1
    a = (H1 if h else A1)(1, len(pts))
    for i, q in enumerate(pts): a.SetValue(i + 1, P(q))
    return a


def _dist(a, b): return math.dist(a, b)


def curve_edge(q):
    from OCP.GeomAPI import GeomAPI_PointsToBSpline
    from OCP.GeomAbs import GeomAbs_C2
    from OCP.BRepBuilderAPI import BRepBuilderAPI_MakeEdge
    pts = [x for i, x in enumerate(q) if not i or _dist(x, q[i - 1]) > 1e-9]
    if len(pts) < 3: raise ExactFailed('too few points for a curve')
    mk = GeomAPI_PointsToBSpline(_arr(pts), 3, 8, GeomAbs_C2, 1e-5)
    if not mk.IsDone(): raise ExactFailed('the curve could not be made')
    e = BRepBuilderAPI_MakeEdge(mk.Curve())
    if not e.IsDone(): raise ExactFailed('the curve edge could not be made')
    return e.Edge()


def loop_edge(q):
    from OCP.GeomAPI import GeomAPI_Interpolate
    from OCP.BRepBuilderAPI import BRepBuilderAPI_MakeEdge
    pts = [x for i, x in enumerate(q) if not i or _dist(x, q[i - 1]) > 1e-9]
    if len(pts) > 1 and _dist(pts[0], pts[-1]) <= 1e-9: pts.pop()
    if len(pts) < 3: raise ExactFailed('too few points for a curve')
    it = GeomAPI_Interpolate(_arr(pts, True), True, 1e-7); it.Perform()
    if not it.IsDone(): raise ExactFailed('the closed curve could not be made')
    e = BRepBuilderAPI_MakeEdge(it.Curve())
    if not e.IsDone(): raise ExactFailed('the closed curve edge could not be made')
    return e.Edge()


def arc_edge(a, m, b):
    from OCP.GC import GC_MakeArcOfCircle
    from OCP.BRepBuilderAPI import BRepBuilderAPI_MakeEdge
    return BRepBuilderAPI_MakeEdge(GC_MakeArcOfCircle(P(a), P(m), P(b)).Value()).Edge()


def ellipse_edge(p):
    from OCP.gp import gp_Elips, gp_Ax2, gp_Dir
    from OCP.GC import GC_MakeArcOfEllipse
    from OCP.BRepBuilderAPI import BRepBuilderAPI_MakeEdge
    n, x = p['n'], p['x']
    el = gp_Elips(gp_Ax2(P(p['c']), gp_Dir(*n), gp_Dir(*x)), p['R1'], p['R2'])
    return BRepBuilderAPI_MakeEdge(GC_MakeArcOfEllipse(el, p['a0'], p['a1'], True).Value()).Edge()


def _sub(a, b): return [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
def _add(a, b): return [a[0] + b[0], a[1] + b[1], a[2] + b[2]]
def _mul(a, k): return [a[0] * k, a[1] * k, a[2] * k]
def _dot(a, b): return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
def _cross(a, b): return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]
def _len(a): return math.sqrt(_dot(a, a))
_key = hash  # of a face or edge: the same whichever way round it is


def join_pieces(pieces):
    """kernel.js joinPieces: neighbouring pieces on one straight line, or on one circle turning the same way, become one."""
    def centre(p):
        A, B, C = p['a'], p['m'], p['b']; ab, ac = _sub(B, A), _sub(C, A); n = _cross(ab, ac); n2 = _dot(n, n)
        if n2 < 1e-20: return None
        c = _add(_mul(_add(_mul(_cross(n, ab), _dot(ac, ac)), _mul(_cross(ac, n), _dot(ab, ab))), 1 / (2 * n2)), A)
        ln = _len(n); return {'c': c, 'r': _dist(c, A), 'n': _mul(n, 1 / ln)}
    def same(u, v, tol): return _dist(u, v) <= tol
    def joinable(q, p):
        if q.get('edge') is not None or p.get('edge') is not None or not same(q['b'], p['a'], 1e-7) or same(q['a'], p['b'], 1e-7): return False
        if q.get('line') and p.get('line'):
            u, v = _sub(q['b'], q['a']), _sub(p['b'], p['a']); return _dot(u, v) > 0 and _len(_cross(u, v)) <= 1e-9 * _len(u) * _len(v)
        if q.get('arc') and p.get('arc'):
            A, B = centre(q), centre(p)
            if not A or not B: return False
            tol = 1e-7 * max(1, A['r']); return same(A['c'], B['c'], tol) and abs(A['r'] - B['r']) <= tol and _dot(A['n'], B['n']) > 0.999999
        return False
    def join(q, p): return {'line': True, 'a': q['a'], 'b': p['b'], 'ent': q['ent']} if q.get('line') else {'arc': True, 'a': q['a'], 'm': q['b'], 'b': p['b'], 'ent': q['ent']}
    out = []
    for p in pieces:
        q = out[-1] if out else None
        if q and joinable(q, p): out[-1] = join(q, p)
        else: out.append(p)
    while len(out) > 2 and joinable(out[-1], out[0]): out[0] = join(out.pop(), out[0])
    return out


def _mid_of_edge(e):
    from OCP.BRepAdaptor import BRepAdaptor_Curve
    c = BRepAdaptor_Curve(e); q = c.Value((c.FirstParameter() + c.LastParameter()) / 2); return [q.X(), q.Y(), q.Z()]


def nearest_by(pts):
    """kernel.js nearestBy: the index of the nearest of many points, by the cells round it."""
    import math
    C = 0.01; by = {}; cell = lambda p: tuple(math.floor(v / C) for v in p)
    for i, p in enumerate(pts): by.setdefault(cell(p), []).append(i)
    def near(m):
        x, y, z = cell(m); L = [i for a in (-1, 0, 1) for b in (-1, 0, 1) for c in (-1, 0, 1) for i in by.get((x + a, y + b, z + c), ())]
        best = min(((_dist(pts[i], m), i) for i in L), default=None)
        if best is None or best[0] >= C: best = min(((_dist(p, m), i) for i, p in enumerate(pts)), default=None)
        return best[1] if best else -1
    return near


def face_from_pieces(loops):
    from OCP.BRepBuilderAPI import BRepBuilderAPI_MakeWire, BRepBuilderAPI_MakeFace, BRepBuilderAPI_MakeEdge
    from OCP.ShapeFix import ShapeFix_Face
    edges = []; wires = []
    for loop in loops:
        mw = BRepBuilderAPI_MakeWire(); pieces = []
        for p in loop:
            k = p['kind']
            if k == 'curve':
                try: e = loop_edge(p['pts']) if p['closed'] else curve_edge(p['pts'])
                except Exception: e = None
                if e is not None: pieces.append({'edge': e, 'ent': p['ent']})
                else: pieces += [{'line': True, 'a': x['a'], 'b': x['b'], 'ent': x['ent']} for x in p['fallback']]
            elif k == 'ellipse': pieces.append({'edge': ellipse_edge(p), 'ent': p['ent']})
            elif k == 'arc' and p.get('fixed'): pieces.append({'edge': arc_edge(p['a'], p['m'], p['b']), 'ent': p['ent']})
            elif k == 'arc': pieces.append({'arc': True, 'a': p['a'], 'm': p['m'], 'b': p['b'], 'ent': p['ent']})
            else: pieces.append({'line': True, 'a': p['a'], 'b': p['b'], 'ent': p['ent']})
        for p in join_pieces(pieces):
            e = p.get('edge')
            if e is None: e = arc_edge(p['a'], p['m'], p['b']) if p.get('arc') else BRepBuilderAPI_MakeEdge(P(p['a']), P(p['b'])).Edge()
            mw.Add(e); edges.append((e, p['ent']))
        if not mw.IsDone(): raise ExactFailed('profile wire')
        wires.append(mw.Wire())
    mf = BRepBuilderAPI_MakeFace(wires[0], True)
    for w in wires[1:]: mf.Add(w)
    if not mf.IsDone(): raise ExactFailed('profile face')
    fix = ShapeFix_Face(mf.Face()); fix.Perform(Message_ProgressRange()); face = fix.Face()
    known = [(e, ent, _mid_of_edge(e)) for e, ent in edges]; own = []; seen = {}; near = nearest_by([k[2] for k in known])
    for x in each(face, TopAbs_EDGE):
        e = TopoDS.Edge(x)
        L = seen.setdefault(hash(e), [])
        if any(o.IsSame(e) for o in L): continue
        L.append(e); k = near(_mid_of_edge(e)); own.append((e, known[k][1] if k >= 0 else 0))
    return face, own


def name_swept(shape, named, edges, uid, rest):
    from OCP.BRepBuilderAPI import BRepBuilderAPI_MakeVertex
    out = []; find = name_lookup(named)
    for face in faces_of(shape):
        fid = find(face)
        if fid is None:
            best = None
            for e, ent in edges:
                v = gap(BRepBuilderAPI_MakeVertex(P(_mid_of_edge(e))).Vertex(), face)
                if v < 1e-6 and (best is None or v < best[0]): best = (v, ent)
            if best: fid = uid * 4096 + 16 + best[1]
        out.append((face, fid if fid is not None else uid * 4096 + rest))
    return out


def fuse_all(parts):
    from OCP.BRepAlgoAPI import BRepAlgoAPI_Fuse
    A = parts[0]
    for B in parts[1:]:
        op = BRepAlgoAPI_Fuse(A['shape'], B['shape'], Message_ProgressRange())
        if not op.IsDone(): raise ExactFailed('fuse')
        shape = op.Shape(); A = {'shape': shape, 'faces': carry(op, A['faces'] + B['faces'], shape)}
    return A


def _swept(mk, face, edges, named, uid):
    from OCP.TopAbs import TopAbs_FACE as F
    for e, ent in edges:
        for g in list_of(mk.Generated(e)):
            if g.ShapeType() == F: named.append((TopoDS.Face(g), uid * 4096 + 16 + ent))
    return named


def extrude_run(a):
    from OCP.BRepPrimAPI import BRepPrimAPI_MakePrism
    from OCP.gp import gp_Vec
    uid, caps, v = a['uid'], a.get('caps') or [1, 2], a['v']; parts = []
    for loops in a['regions']:
        face, edges = face_from_pieces(loops)
        mk = BRepPrimAPI_MakePrism(face, gp_Vec(*v), False, True); mk.Build(Message_ProgressRange())
        if not mk.IsDone(): raise ExactFailed('prism')
        shape = mk.Shape(); named = [(TopoDS.Face(mk.FirstShape()), uid * 4096 + caps[0]), (TopoDS.Face(mk.LastShape()), uid * 4096 + caps[1])]
        parts.append({'shape': shape, 'faces': name_swept(shape, _swept(mk, face, edges, named, uid), edges, uid, caps[1])})
    if not parts: raise ExactFailed('nothing to extrude')
    return fuse_all(parts)


def revolve_run(a):
    from OCP.BRepPrimAPI import BRepPrimAPI_MakeRevol
    from OCP.gp import gp_Ax1, gp_Dir
    uid, sweep = a['uid'], a['sweep']; parts = []
    for loops in a['regions']:
        face, edges = face_from_pieces(loops)
        mk = BRepPrimAPI_MakeRevol(face, gp_Ax1(P(a['A']), gp_Dir(*a['D'])), sweep, False); mk.Build(Message_ProgressRange())
        if not mk.IsDone(): raise ExactFailed('revolve')
        shape = mk.Shape(); named = []
        if not abs(abs(sweep) - 2 * math.pi) < 1e-6: named = [(TopoDS.Face(mk.FirstShape()), uid * 4096 + 1), (TopoDS.Face(mk.LastShape()), uid * 4096 + 2)]
        parts.append({'shape': shape, 'faces': name_swept(shape, _swept(mk, face, edges, named, uid), edges, uid, 1)})
    if not parts: raise ExactFailed('nothing to revolve')
    return fuse_all(parts)


def loft_run(a):
    from OCP.BRepOffsetAPI import BRepOffsetAPI_ThruSections
    from OCP.BRepBuilderAPI import BRepBuilderAPI_MakeVertex
    from OCP.TopAbs import TopAbs_WIRE
    uid = a['uid']; mk = BRepOffsetAPI_ThruSections(True, bool(a['ruled']), 1e-6)
    for sec in a['sections']:
        if sec.get('point'): mk.AddVertex(BRepBuilderAPI_MakeVertex(P(sec['point'])).Vertex()); continue
        face, _ = face_from_pieces(sec['loops']); wires = [TopoDS.Wire(x) for x in each(face, TopAbs_WIRE)]
        if len(wires) != 1: raise ExactFailed('a profile with holes')
        mk.AddWire(wires[0])
    mk.CheckCompatibility(True); mk.Build(Message_ProgressRange())
    if not mk.IsDone(): raise ExactFailed('loft')
    shape = mk.Shape()
    try: first, last = mk.FirstShape(), mk.LastShape()
    except Exception: first = last = None
    k = 0; faces = []
    for f in faces_of(shape):
        if first is not None and not first.IsNull() and first.IsSame(f): fid = uid * 4096 + 1
        elif last is not None and not last.IsNull() and last.IsSame(f): fid = uid * 4096 + 2
        else: fid = uid * 4096 + 16 + k; k += 1
        faces.append((f, fid))
    X = {'shape': shape, 'faces': faces}
    if not is_valid(X): raise ExactFailed('the lofted solid is not valid')
    return X



def prism_run(a):
    """kernel.js prismExact: a straight-sided cutter between two flat outlines, every face truly flat and named fid."""
    from OCP.BRepBuilderAPI import BRepBuilderAPI_MakeEdge, BRepBuilderAPI_MakeWire, BRepBuilderAPI_MakeFace, BRepBuilderAPI_Sewing, BRepBuilderAPI_MakeSolid
    from OCP.TopAbs import TopAbs_SHELL
    A, B = a['rings']; n = len(A); walls = [A, B] + [[A[i], A[(i + 1) % n], B[(i + 1) % n], B[i]] for i in range(n)]
    sew = BRepBuilderAPI_Sewing(1e-6, True, True, True, False)
    for W in walls:
        mw = BRepBuilderAPI_MakeWire()
        for i, p in enumerate(W): mw.Add(BRepBuilderAPI_MakeEdge(P(p), P(W[(i + 1) % len(W)])).Edge())
        mf = BRepBuilderAPI_MakeFace(mw.Wire(), True)
        if not mf.IsDone(): raise ExactFailed('a side of the cutter is not flat')
        sew.Add(mf.Face())
    sew.Perform(Message_ProgressRange())
    if sew.NbFreeEdges() or sew.NbMultipleEdges(): raise ExactFailed('the cutter did not close')
    shells = list(each(sew.SewedShape(), TopAbs_SHELL))
    if not shells: raise ExactFailed('the cutter did not close')
    shape = BRepBuilderAPI_MakeSolid(TopoDS.Shell(shells[0])).Solid()
    if volume_of(shape) < 0: shape = TopoDS.Solid(shape.Reversed())
    X = {'shape': shape, 'faces': [(f, a['fid']) for f in faces_of(shape)]}
    if not is_valid(X): raise ExactFailed('the cutter is not valid')
    return X


def round_cutter_run(a):
    """kernel.js roundCutterExact: a fillet's cutter, the outline with a round from its first point to its second, turned about an axis or run between two planes."""
    from OCP.BRepBuilderAPI import BRepBuilderAPI_MakeWire, BRepBuilderAPI_MakeEdge, BRepBuilderAPI_MakeFace
    from OCP.BRepPrimAPI import BRepPrimAPI_MakePrism, BRepPrimAPI_MakeRevol
    from OCP.GC import GC_MakeArcOfCircle
    from OCP.gp import gp_Ax1, gp_Dir, gp_Vec
    ring, mid, turn, run, fid = a['ring'], a['mid'], a.get('turn'), a.get('run'), a['fid']

    def outline(move):
        R = [P(_add(p, move)) for p in ring]; mw = BRepBuilderAPI_MakeWire()
        for i, p in enumerate(R):
            q = R[(i + 1) % len(R)]; mw.Add((BRepBuilderAPI_MakeEdge(p, q) if i else BRepBuilderAPI_MakeEdge(GC_MakeArcOfCircle(p, P(_add(mid, move)), q).Value())).Edge())
        mf = BRepBuilderAPI_MakeFace(mw.Wire(), True)
        if not mf.IsDone(): raise ExactFailed('the cutter has no flat outline')
        return mf.Face()
    if turn:
        D, sweep = turn['D'], turn['sweep']
        if sweep < 0: D, sweep = _mul(D, -1), -sweep
        shape = BRepPrimAPI_MakeRevol(outline([0, 0, 0]), gp_Ax1(P(turn['A']), gp_Dir(*D)), sweep, False).Shape()
    else:
        t, ends = run['t'], run['ends']; every = ring + [mid]; reach = [[_dot(_sub(e['o'], p), e['n']) / _dot(t, e['n']) for p in every] for e in ends]; square = [abs(abs(_dot(t, e['n'])) - 1) < 1e-12 for e in ends]
        k0, k1 = min(reach[0]), max(reach[1]); pad = lambda i: 0 if square[i] else 0.01 + 0.1 * (k1 - k0); lo, hi = k0 - pad(0), k1 + pad(1)
        if not min(reach[1]) > max(reach[0]) + 1e-6: raise ExactFailed('an edge too short for the cutter')
        shape = BRepPrimAPI_MakePrism(outline(_mul(t, lo)), gp_Vec(*_mul(t, hi - lo)), False, True).Shape(); wide = 4 * (hi - lo + max(_len(_sub(p, every[0])) for p in every))
        for i, e in enumerate(ends):  # what lies past a slanting end goes
            if square[i]: continue
            n = e['n']; u = _unit(_cross(n, [1, 0, 0] if abs(n[0]) < 0.9 else [0, 1, 0])); w = _cross(n, u); at = lambda x, y: _add(e['o'], _add(_mul(u, x * wide), _mul(w, y * wide)))
            mk = _cut_all(shape, [BRepPrimAPI_MakePrism(_poly_face([at(-1, -1), at(1, -1), at(1, 1), at(-1, 1)]), gp_Vec(*_mul(n, wide)), False, True).Shape()]); L = list(each(mk.Shape(), TopAbs_SOLID)) if mk else []
            if len(L) != 1: raise ExactFailed('the cutter could not be ended')
            shape = L[0]
    shape = _right_way(shape); X = {'shape': shape, 'faces': [(f, fid) for f in faces_of(shape)]}
    if not is_valid(X): raise ExactFailed('the round cutter is not valid')
    return X


def wedge_run(a):
    """kernel.js wedgeExact: a flat outline turned by sweep about the axis through A along D, every face named fid."""
    from OCP.BRepBuilderAPI import BRepBuilderAPI_MakeEdge, BRepBuilderAPI_MakeWire, BRepBuilderAPI_MakeFace
    from OCP.BRepPrimAPI import BRepPrimAPI_MakeRevol
    from OCP.gp import gp_Ax1, gp_Dir
    ring = a['ring']; mw = BRepBuilderAPI_MakeWire()
    for i, p in enumerate(ring): mw.Add(BRepBuilderAPI_MakeEdge(P(p), P(ring[(i + 1) % len(ring)])).Edge())
    mf = BRepBuilderAPI_MakeFace(mw.Wire(), True)
    if not mf.IsDone(): raise ExactFailed('the turned cutter has no flat outline')
    mk = BRepPrimAPI_MakeRevol(mf.Face(), gp_Ax1(P(a['A']), gp_Dir(*a['D'])), a['sweep'], False); mk.Build(Message_ProgressRange())
    if not mk.IsDone(): raise ExactFailed('the cutter could not be turned')
    shape = mk.Shape()
    if volume_of(shape) < 0: shape = shape.Reversed()
    X = {'shape': shape, 'faces': [(f, a['fid']) for f in faces_of(shape)]}
    if not is_valid(X): raise ExactFailed('the turned cutter is not valid')
    return X


# ---------- fillet edges picked from the exact solids (kernel.js exactFilletPicks) ----------
def _imap():
    return TopTools_IndexedMapOfShape()


def edge_index(X):
    if X.get('_ix') and X['_ix']['shape'] is X['shape']: return X['_ix']
    EM, VM = _imap(), _imap(); ids = {}; ends = {}; atV = {}
    for face, fid in X['faces']:
        for x in each(face, TopAbs_EDGE): i = EM.Add(x); ids.setdefault(i, set()).add(fid)
    for i in range(1, EM.Extent() + 1):
        vs = []
        for v in each(EM.FindKey(i), TopAbs_VERTEX):
            j = VM.Add(v)
            if j not in vs: vs.append(j)
            atV.setdefault(j, []);
            if i not in atV[j]: atV[j].append(i)
        ends[i] = vs
    X['_ix'] = {'shape': X['shape'], 'ids': ids, 'ends': ends, 'atV': atV, 'n': EM.Extent(), 'edge': lambda i: TopoDS.Edge(EM.FindKey(i)), 'vertex': lambda j: TopoDS.Vertex(VM.FindKey(j))}
    return X['_ix']


def _leaving(ix, i, j):
    from OCP.BRepAdaptor import BRepAdaptor_Curve
    c = BRepAdaptor_Curve(ix['edge'](i)); a, b = c.FirstParameter(), c.LastParameter(); v = BRep_Tool.Pnt_s(ix['vertex'](j)); V = [v.X(), v.Y(), v.Z()]
    def at(t): q = c.Value(t); return [q.X(), q.Y(), q.Z()]
    atA = _dist(at(a), V) <= _dist(at(b), V); t0 = a if atA else b; t1 = a + (b - a) * 1e-3 if atA else b - (b - a) * 1e-3
    d = _sub(at(t1), at(t0)); return _mul(d, 1 / _len(d))


def _dist_to_edge(e, p):
    from OCP.BRepAdaptor import BRepAdaptor_Curve
    c = BRepAdaptor_Curve(e); a, b = c.FirstParameter(), c.LastParameter(); m = math.inf
    for i in range(33): q = c.Value(a + (b - a) * i / 32); m = min(m, math.dist((q.X(), q.Y(), q.Z()), p))
    return m


def exact_fillet_picks(bodies, refs, soft):
    """bodies: [(X, key)] in order. Returns [(key, [edge])] or None, as kernel.js exactFilletPicks."""
    out = {}; seen = set()
    for r in refs:
        f = r.get('f')
        if not f or f[0] == f[1]: return None
        best = None
        for X, key in bodies:
            ix = edge_index(X); cand = [i for i in range(1, ix['n'] + 1) if f[0] in ix['ids'].get(i, ()) and f[1] in ix['ids'].get(i, ())]
            if not cand: continue
            if len(cand) > 1: return None
            d = _dist_to_edge(ix['edge'](cand[0]), r['p']) if r.get('p') else 0
            if best is None or d < best[3]: best = (key, ix, cand[0], d)
        if best is None: return None
        key, ix, i, _ = best
        if (key, i) in seen: continue
        seen.add((key, i)); out.setdefault(key, (ix, []))[1].append(i)
    for key, (ix, lst) in out.items():
        for i in lst:
            if len(ix['ends'][i]) != 2: continue
            for j in ix['ends'][i]:
                t1 = _mul(_leaving(ix, i, j), -1)
                for k in ix['atV'][j]:
                    if k == i or (key, k) in seen or len(ix['ids'].get(k, ())) < 2 or len(ix['ends'][k]) < 2: continue
                    if _dot(t1, _leaving(ix, k, j)) > soft: return None
    return [(key, [ix['edge'](i) for i in lst]) for key, (ix, lst) in out.items()]


def fillet_picks_plain(S, a):
    """The bench's and the bridge's form: picks as [body index, [places among that body's edges]]."""
    refs, soft = a[0], a[1]; P_ = exact_fillet_picks([(X, k) for k, X in enumerate(S)], refs, soft)
    if P_ is None: return None
    out = []
    for k, edges in P_:
        M = _imap(); TopExp_MapShapes(S[k]['shape'], TopAbs_EDGE, M); out.append([k, [M.FindIndex(e) - 1 for e in edges]])
    return out


def TopExp_MapShapes(shape, kind, M):
    from OCP.TopExp import TopExp
    TopExp.MapShapes_s(shape, kind, M)


# ---------- meshing (kernel.js meshExact: mended if loose, then meshFine and the triangles per face) ----------
LOOSE = 1e-2
TOO_LOOSE = 0.3


def _split_of(e, T, loc):
    g = BRep_Tool.PolygonOnTriangulation_s(e, T, loc)
    if g is None: return None
    n = g.NbNodes(); q = T.Node(g.Node((n + 1) >> 1)); r = T.Node(g.Node((n >> 1) + 1)); return (n, (q.X() + r.X(), q.Y() + r.Y(), q.Z() + r.Z()))


def rematch(drawn, fresh):
    """kernel.js rematch: a neighbour drawn before the cut that splits a shared edge another way than a face just drawn loses its triangles, and is drawn again to match."""
    if not drawn or not fresh: return
    from OCP.BRepTools import BRepTools
    by = {}; loc = TopLoc_Location()
    for f in fresh:
        T = BRep_Tool.Triangulation_s(f, loc)
        if T is None: continue
        for x in each(f, TopAbs_EDGE):
            e = TopoDS.Edge(x); s = _split_of(e, T, loc)
            if s: by.setdefault(hash(e), []).append((e, s))
    for f in drawn:
        T = BRep_Tool.Triangulation_s(f, loc)
        if T is None: continue
        for x in each(f, TopAbs_EDGE):
            e = TopoDS.Edge(x); g = next((q for o, q in by.get(hash(e), ()) if o.IsSame(e)), None)
            if g is None: continue
            s = _split_of(e, T, loc)
            if s and (s[0] != g[0] or math.dist(s[1], g[1]) > 2e-5): BRepTools.Clean_s(f, False); break


def match_fresh(fresh, draw):
    """kernel.js matchFresh: of two faces just drawn that split their common edge unlike, the one with fewer points is drawn again in finer steps."""
    if len(fresh) < 2: return
    from OCP.BRepTools import BRepTools
    loc = TopLoc_Location()
    for a in (0.1, 0.05, 0.035):
        by = {}; redo = set()
        for i, f in enumerate(fresh):
            T = BRep_Tool.Triangulation_s(f, loc)
            if T is None: continue
            for x in each(f, TopAbs_EDGE):
                e = TopoDS.Edge(x); s = _split_of(e, T, loc)
                if not s: continue
                L = by.setdefault(hash(e), []); o = next((q for q in L if q[1] != i and q[0].IsSame(e)), None)
                if o and o[2] != s[0]: redo.add(o[1] if o[2] < s[0] else i)
                L.append((e, i, s[0]))
        if not redo: return
        for i in sorted(redo): BRepTools.Clean_s(fresh[i], False); draw(fresh[i], a)


def unlike_splits(shape):
    """kernel.js unlikeSplits: how many edges are split into a different number of points on their two faces (each a gap in the picture)."""
    l = TopLoc_Location(); by = {}; n = 0
    for x in each(shape, TopAbs_FACE):
        f = TopoDS.Face(x); T = BRep_Tool.Triangulation_s(f, l)
        for y in each(f, TopAbs_EDGE):
            e = TopoDS.Edge(y); g = BRep_Tool.PolygonOnTriangulation_s(e, T, l) if T is not None else None; k = g.NbNodes() if g is not None else 0
            L = by.setdefault(hash(e), []); o = next((q for q in L if q[0].IsSame(e)), None)
            if o is None: L.append((e, k))
            elif o[1] != k: n += 1
    return n


def mesh_fine(shape, coarse=False, named=None, coarse_ids=(), k=1.0, later=None):
    """later: a list the last and largest step is put on as (shape, deflection, angle) instead of done (mesh_many does it for several bodies in one call)."""
    A = (lambda a: a) if k == 1 else (lambda a: min(0.7, a * k))  # Image Quality (plan 4.4): the screen copy's deflection and angles times k
    from OCP.BRepAdaptor import BRepAdaptor_Surface
    from OCP.GeomAbs import GeomAbs_BSplineSurface, GeomAbs_BezierSurface, GeomAbs_OffsetSurface, GeomAbs_OtherSurface, GeomAbs_Torus
    xs = [BRep_Tool.Pnt_s(TopoDS.Vertex(x)) for x in each(shape, TopAbs_VERTEX)]
    if xs:
        lo = [min(p.X() for p in xs), min(p.Y() for p in xs), min(p.Z() for p in xs)]; hi = [max(p.X() for p in xs), max(p.Y() for p in xs), max(p.Z() for p in xs)]
        size = math.dist(lo, hi)
    else: size = 100
    defl = (max(0.01, size * 2e-3) if coarse else max(0.002, size * 2e-4)) * k
    l0 = TopLoc_Location(); drawn = [] if coarse else [f for f in (TopoDS.Face(x) for x in each(shape, TopAbs_FACE)) if BRep_Tool.Triangulation_s(f, l0) is not None]; fresh = []
    for x in each(shape, TopAbs_FACE):
        f = TopoDS.Face(x)
        if BRep_Tool.Tolerance_s(f) > 10 * defl: BRepMesh_IncrementalMesh(f, defl, False, A(0.1), False)
    if not coarse:  # free-form faces at 0.2 rad, tori at 0.1, before the rest: each group in one call (on all cores in parallel mode; the same triangles as face by face: a knurl's 6,048 B-spline faces, 28,854 triangles either way)
        from OCP.TopoDS import TopoDS_Compound
        from OCP.BRep import BRep_Builder
        groups = {0.2: [], 0.1: []}
        for x in each(shape, TopAbs_FACE):
            f = TopoDS.Face(x)
            try: t = BRepAdaptor_Surface(f, True).GetType()
            except Exception: continue
            if t in (GeomAbs_BSplineSurface, GeomAbs_BezierSurface, GeomAbs_OffsetSurface, GeomAbs_OtherSurface): groups[0.2].append(f)
            elif t == GeomAbs_Torus: groups[0.1].append(f)
            else: continue
            if BRep_Tool.Triangulation_s(f, l0) is None: fresh.append(f)
        for ang, fs in groups.items():
            if len(fs) == 1: BRepMesh_IncrementalMesh(fs[0], defl, False, A(ang), False)
            elif fs:
                c = TopoDS_Compound(); bb = BRep_Builder(); bb.MakeCompound(c)
                for f in fs: bb.Add(c, f)
                BRepMesh_IncrementalMesh(c, defl, False, A(ang), PARALLEL)
    coarse_ids = set(coarse_ids or ())
    loose = [(f, i) for f, i in (named or []) if i in coarse_ids]
    if len(loose) >= 40 and not coarse and len(named) <= 2000:  # a smaller knurl in one pass, so its faces split the edges they share alike (kernel.js meshFine, ONE_PASS)
        from OCP.BRepTools import BRepTools
        BRepMesh_IncrementalMesh(shape, defl, False, A(0.1), PARALLEL)
        for a in (0.05, 0.035, 0.025):  # even in one pass some small sunk sizes had edges split unlike on their two faces; drawn finer they agree
            if not unlike_splits(shape): break
            for f, _ in loose: BRepTools.Clean_s(f, False)
            BRepMesh_IncrementalMesh(shape, defl, False, A(a), PARALLEL)
        return
    if loose and not coarse:
        for f, _ in loose: BRepMesh_IncrementalMesh(f, defl if len(loose) >= 40 else max(0.03 * k, defl * 4), False, A(0.35), False)  # a knurl's faces as finely as the rest, so they agree on the edges they share (kernel.js meshFine)
        rest = [(f, i) for f, i in named if i not in coarse_ids]; nf = len(list(each(shape, TopAbs_FACE)))
        if len(rest) + len(loose) == nf:
            for f, _ in rest: BRepMesh_IncrementalMesh(f, defl, False, A(0.05), False)
        else:
            for y in each(shape, TopAbs_FACE):
                fc = TopoDS.Face(y)
                if not any(o.IsSame(fc) for o, _ in loose): BRepMesh_IncrementalMesh(fc, defl, False, A(0.05), False)
        return
    match_fresh(fresh, lambda f, a: BRepMesh_IncrementalMesh(f, defl, False, A(a), False)); rematch(drawn, fresh)
    if later is not None: later.append((shape, defl, A(0.3 if coarse else 0.05))); return
    BRepMesh_IncrementalMesh(shape, defl, False, A(0.3 if coarse else 0.05), PARALLEL)  # the whole solid's faces meshed on all cores in parallel mode


def looseness(shape):
    m = 0.0
    for x in each(shape, TopAbs_EDGE): m = max(m, BRep_Tool.Tolerance_s(TopoDS.Edge(x)))
    for x in each(shape, TopAbs_VERTEX): m = max(m, BRep_Tool.Tolerance_s(TopoDS.Vertex(x)))
    return m


def retighten(B):
    """kernel.js retighten: faces round each loose corner made again from their edges' true curves, and all sewn back together."""
    from OCP.TopAbs import TopAbs_WIRE, TopAbs_SHELL, TopAbs_FORWARD, TopAbs_REVERSED
    from OCP.TopoDS import TopoDS_Builder, TopoDS_Wire
    from OCP.BRepBuilderAPI import BRepBuilderAPI_MakeEdge, BRepBuilderAPI_MakeFace, BRepBuilderAPI_Sewing
    from OCP.BRepAdaptor import BRepAdaptor_Curve
    from OCP.ShapeFix import ShapeFix_Wire, ShapeFix_Face, ShapeFix_Solid
    before = looseness(B['shape'])
    if not before > TOO_LOOSE: return None
    verts = []
    for x in each(B['shape'], TopAbs_VERTEX):
        v = TopoDS.Vertex(x)
        if BRep_Tool.Tolerance_s(v) > LOOSE and not any(w.IsSame(v) for w in verts): verts.append(v)
    alls = faces_of(B['shape']); redo = [f for f in alls if any(any(v.IsSame(x) for v in verts) for x in each(f, TopAbs_VERTEX))]
    def attempt(prec):
        made = []; remade = []
        for f in redo:
            ff = TopoDS.Face(f.Oriented(TopAbs_FORWARD)); surf = BRep_Tool.Surface_s(ff); mf = None
            for w0 in [TopoDS.Wire(x) for x in each(ff, TopAbs_WIRE)]:
                bld = TopoDS_Builder(); w = TopoDS_Wire(); bld.MakeWire(w)
                for x in each(w0, TopAbs_EDGE):
                    e = TopoDS.Edge(x)
                    if BRep_Tool.Degenerated_s(e): bld.Add(w, e); continue
                    n = next((nn for o, nn in made if o.IsSame(e)), None)
                    if n is None:
                        ad = BRepAdaptor_Curve(e); c = BRep_Tool.Curve_s(e, 0.0, 0.0); me = BRepBuilderAPI_MakeEdge(c, ad.FirstParameter(), ad.LastParameter())
                        if not me.IsDone(): return None
                        n = me.Edge(); made.append((e, n))
                    bld.Add(w, n.Reversed() if e.Orientation() == TopAbs_REVERSED else n)
                fw = ShapeFix_Wire(w, ff, prec); fw.Perform(); ww = fw.Wire()
                if mf is None: mf = BRepBuilderAPI_MakeFace(surf, ww, True)
                else: mf.Add(ww)
            if mf is None or not mf.IsDone(): return None
            fx = ShapeFix_Face(); fx.Init(mf.Face()); fx.SetPrecision(prec); fx.Perform(); nf = fx.Face()
            if f.Orientation() == TopAbs_REVERSED: nf = TopoDS.Face(nf.Reversed())
            remade.append((f, nf))
        sew = BRepBuilderAPI_Sewing(prec * 2, True, True, True, False); inp = [next((nf for o, nf in remade if o.IsSame(f)), f) for f in alls]
        for f in inp: sew.Add(f)
        sew.Perform(Message_ProgressRange())
        if sew.NbFreeEdges() or sew.NbMultipleEdges(): return None
        shells = list(each(sew.SewedShape(), TopAbs_SHELL))
        if not shells: return None
        so = ShapeFix_Solid().SolidFromShell(TopoDS.Shell(shells[0])); X = {'shape': so, 'faces': []}; sof = faces_of(so)
        for face, fid in B['faces']:
            i = next((k for k, f in enumerate(alls) if f.IsSame(face)), -1)
            m = sew.Modified(inp[i]) if i >= 0 and sew.IsModified(inp[i]) else (inp[i] if i >= 0 else face)
            nf = next((g for g in sof if g.IsSame(m)), None)
            if nf is None: return None
            X['faces'].append((nf, fid))
        if not is_valid(X): return None
        v0, v1 = volume_of(B['shape']), volume_of(X['shape'])
        same_faces = all(abs(area_of(nf) - area_of(o)) <= abs(area_of(o)) * 5e-3 + 1e-6 for o, nf in remade)
        if not same_faces or not abs(v1 - v0) <= abs(v0) * (1e-3 + 9e-3 * same_faces): return None
        return X
    for prec in (0.05, 0.25):
        try: X = attempt(prec)
        except Exception: X = None
        if X and looseness(X['shape']) < before: return X
    return None


def _f32(t):
    import struct
    return struct.unpack('3f', struct.pack('3f', *t))


_STL = None


def _solid_triangles(shape):
    """All of a solid's triangles, face after face in the order its faces are explored, as an (n, 3, 3) single-precision
    array: written once through OpenCascade's STL writer (C++; it moves each face into place and turns reversed faces'
    triangles round) and read back with numpy. One file per solid: on Windows a newly written file costs about 5 ms to
    read back (the virus scanner looks at it), so one per face made it slower than the Python loop (Windows, 2026-12-18)."""
    global _STL
    import tempfile
    from OCP.StlAPI import StlAPI_Writer
    if _STL is None:
        sweep_mesh_dirs()
        _STL = (os.path.join(tempfile.mkdtemp(prefix=f'2dcad-mesh-{os.getpid()}-'), 'solid.stl'), np.dtype([('n', '<f4', 3), ('v', '<f4', (3, 3)), ('a', '<u2')]))
    path, dt = _STL
    w = StlAPI_Writer(); w.ASCIIMode = False
    try:
        if not w.Write(shape, path, Message_ProgressRange()): return None
        return np.fromfile(path, dtype=dt, offset=84)['v']
    finally:
        try: os.remove(path)  # read into memory: the file is not kept (a solid's mesh can be many MB)
        except OSError: pass


def _pid_alive(pid):
    """Whether a process is running. On Windows os.kill(pid, 0) would end it, so the process is opened and asked instead."""
    if os.name == 'nt':
        import ctypes
        k = ctypes.windll.kernel32; h = k.OpenProcess(0x1000, False, pid)  # PROCESS_QUERY_LIMITED_INFORMATION
        if not h: return False
        code = ctypes.c_ulong(); ok = k.GetExitCodeProcess(h, ctypes.byref(code)); k.CloseHandle(h)
        return bool(ok) and code.value == 259  # STILL_ACTIVE
    try: os.kill(pid, 0); return True
    except ProcessLookupError: return False
    except OSError: return True  # someone else's process: running


def sweep_mesh_dirs():
    """Meshing folders of engines that are not running any more (stopped or killed before they could remove theirs):
    removed. Only this engine's own kind, named 2dcad-mesh-<pid>-..., in this user's temporary folder."""
    import re, shutil, tempfile
    root = tempfile.gettempdir()
    try: names = os.listdir(root)
    except OSError: return
    for n in names:
        m = re.fullmatch(r'2dcad-mesh-(\d+)-[A-Za-z0-9_]+', n)
        if m and int(m.group(1)) != os.getpid() and not _pid_alive(int(m.group(1))): shutil.rmtree(os.path.join(root, n), ignore_errors=True)


def mesh_cleanup():
    """This engine's meshing folder, removed as it ends."""
    if _STL:
        import shutil; shutil.rmtree(os.path.dirname(_STL[0]), ignore_errors=True)


def _face_points(face, T, loc):
    """One face's triangles read point by point (the fallback): moved into place, then rounded to single precision."""
    from OCP.TopAbs import TopAbs_REVERSED
    tr = loc.Transformation(); P = np.array([(q.X(), q.Y(), q.Z()) for q in (T.Node(i).Transformed(tr) for i in range(1, T.NbNodes() + 1))], dtype=np.float32)
    V = P[np.array([T.Triangle(i).Get() for i in range(1, T.NbTriangles() + 1)], dtype=np.int64).reshape(-1, 3) - 1]
    return V[:, [0, 2, 1]] if face.Orientation() == TopAbs_REVERSED else V


def mesh_exact(B, coarse=False, coarse_ids=()):
    """kernel.js meshExact with the mesh made at once: mends B in place if loose, then { mended, faces: [[id, [triangles, area]]], volume, pos, ids }.
    pos is a single-precision array (x, y, z per corner, three corners per triangle)."""
    import numpy as np
    from OCP.TopLoc import TopLoc_Location
    from OCP.TopAbs import TopAbs_REVERSED
    mended = False
    if not B.get('mendTried'):
        B['mendTried'] = True; R = retighten(B)
        if R: B['shape'], B['faces'] = R['shape'], R['faces']; mended = True
    mesh_fine(B['shape'], coarse, B['faces'], coarse_ids)
    return {'mended': mended, **gather_mesh(B)}


def mesh_many(L):
    """The display meshes of several bodies [(B, coarse, coarse_ids)] made together (performance plan 3.3.3): each as mesh_exact gives it. Bodies that need the same
    fineness are given to OpenCascade in one call, which spreads all their faces over the cores; the triangles are the same as one body at a time."""
    from OCP.TopoDS import TopoDS_Compound
    from OCP.BRep import BRep_Builder
    later = []; mended = []
    for B, coarse, ids in L:
        m = False
        if not B.get('mendTried'):
            B['mendTried'] = True; R = retighten(B)
            if R: B['shape'], B['faces'] = R['shape'], R['faces']; m = True
        mended.append(m); mesh_fine(B['shape'], coarse, B['faces'], ids, 1.0, later)
    groups = {}
    for shape, defl, ang in later: groups.setdefault((defl, ang), []).append(shape)
    for (defl, ang), S in groups.items():
        c = S[0]
        if len(S) > 1:
            c = TopoDS_Compound(); bb = BRep_Builder(); bb.MakeCompound(c)
            for s in S: bb.Add(c, s)
        BRepMesh_IncrementalMesh(c, defl, False, ang, PARALLEL)
    return [{'mended': m, **gather_mesh(B)} for (B, _, _), m in zip(L, mended)]


def mesh_display(B, k, coarse=False, coarse_ids=()):
    """The screen copy at Image Quality factor k (performance plan 4.4): B's shape copied (topology only, no triangles), its faces
    named as B's by their place in explorer order, meshed at k: { pos, ids }. B and its triangles are left as they are."""
    from OCP.BRepBuilderAPI import BRepBuilderAPI_Copy
    from OCP.TopExp import TopExp
    shape = B['shape']; C = BRepBuilderAPI_Copy(shape, False, False).Shape()
    M1 = TopTools_IndexedMapOfShape(); TopExp.MapShapes_s(shape, TopAbs_FACE, M1); M2 = TopTools_IndexedMapOfShape(); TopExp.MapShapes_s(C, TopAbs_FACE, M2)
    if M1.Extent() != M2.Extent(): raise ValueError('the copy has a different number of faces')
    named = []
    for f, fid in B['faces']:
        i = M1.FindIndex(f)
        if i > 0:
            named.append((TopoDS.Face(M2.FindKey(i)), fid))  # gather_mesh matches faces with IsSame and orients by the copy's own faces
    mesh_fine(C, coarse, named, coarse_ids, k)
    m = gather_mesh({'shape': C, 'faces': named})
    return {'pos': m['pos'], 'ids': m['ids']}


def join_flat(V, ids, flat):
    """kernel.js joinFlat: a triangle left out for having no area, but with three different corners in one line (at a cone's tip): the triangle beside its
    long side is split at the middle corner, so the mesh stays closed. V: (n, 3, 3), ids: a name per triangle; returns both, with the names of the added ones."""
    key = lambda q: tuple(int(x) for x in np.floor(np.asarray(q, np.float64) * 1e6 + 0.5))
    todo = []; on = set()
    for T in flat:
        k = [key(q) for q in T]
        if k[0] == k[1] or k[1] == k[2] or k[2] == k[0]: continue
        d = [math.dist(T[i], T[(i + 1) % 3]) for i in range(3)]; i = d.index(max(d))
        todo.append((T[(i + 2) % 3], (k[(i + 1) % 3], k[i]))); on.update(k)
    if not todo: return V, ids, []
    R = np.floor(V.astype(np.float64) * 1e6 + 0.5).astype(np.int64); pts = np.array(sorted(on), np.int64)
    near = np.isin(R[:, :, 0], pts[:, 0]) & np.isin(R[:, :, 1], pts[:, 1]) & np.isin(R[:, :, 2], pts[:, 2])  # only triangles with two corners there matter
    tris = {int(t): [V[t, c].copy() for c in range(3)] for t in np.nonzero(near.sum(1) >= 2)[0]}; at = {}; extra = []; n = len(V)
    def note(t):
        k = [key(q) for q in tris[t]]
        for c in range(3):
            if k[c] in on and k[(c + 1) % 3] in on: at[(k[c], k[(c + 1) % 3])] = (t, c)
    for t in list(tris): note(t)
    more = True
    while more and todo:
        more = False; left = []
        for m, edge in todo:
            h = at.pop(edge, None)
            if h is None: left.append((m, edge)); continue
            t, c = h; T = tris[t]; e = (c + 1) % 3; b, far = T[e], T[(c + 2) % 3]; new = n + len(extra)
            T[e] = m; tris[new] = [m, b, far]; extra.append(ids[t] if t < n else extra[t - n]); note(t); note(new); more = True
        todo = left
    if not extra: return V, ids, []
    V = np.concatenate([V, np.zeros((len(extra), 3, 3), V.dtype)])
    for t, T in tris.items(): V[t] = T
    return V, ids + extra, extra


def gather_mesh(B):
    """B's triangles once meshed: { faces: [[id, [triangles, area]]], volume, pos, ids }, degenerate triangles left out.
    Read for the whole solid at once (_solid_triangles) and cut into faces by each face's triangle count; if the counts do
    not add up, each face is read point by point instead."""
    from OCP.TopLoc import TopLoc_Location
    named = {}
    for face, fid in B['faces']: named.setdefault(hash(face), []).append((face, fid))
    order = []  # (face, triangulation, location, name) in the order the STL writer goes through them
    for x in each(B['shape'], TopAbs_FACE):
        f = TopoDS.Face(x); loc = TopLoc_Location(); T = BRep_Tool.Triangulation_s(f, loc)
        if T is None or T.NbTriangles() == 0: continue
        fid = next((i for g, i in named.get(hash(f), ()) if g.IsSame(f)), None)
        order.append((f, T, loc, fid))
    W = _solid_triangles(B['shape']) if order else None
    if W is not None and len(W) != sum(T.NbTriangles() for _, T, _, _ in order): W = None
    per = {}; vol = 0.0; parts = []; ids = []; flat = []; at = 0
    for f, T, loc, fid in order:
        n = T.NbTriangles()
        if W is not None: V = W[at:at + n]; at += n
        elif fid is not None: V = _face_points(f, T, loc)
        if fid is None: continue  # a face with no name: not drawn, as before
        D = V.astype(np.float64); A = D[:, 0]; c = np.cross(D[:, 1] - A, D[:, 2] - A); m2 = (c * c).sum(1); keep = m2 >= 1e-20; flat.extend(V[~keep])
        k = int(keep.sum())
        if not k: continue
        q = per.setdefault(fid, [0, 0.0]); q[0] += k; q[1] += float((np.sqrt(m2[keep]) / 2).sum()); vol += float((A[keep] * c[keep]).sum() / 6)
        parts.append(V[keep].reshape(-1)); ids += [fid] * k
    pos = np.concatenate(parts).astype('<f4') if parts else np.zeros(0, '<f4')
    if flat and len(pos):
        W, ids, extra = join_flat(pos.reshape(-1, 3, 3), ids, flat); pos = W.reshape(-1)
        for fid in extra: per[fid][0] += 1
    return {'faces': sorted([[k, v] for k, v in per.items()]), 'volume': abs(vol), 'pos': pos, 'ids': ids}


SOLID_CALLS['extrudeExact'] = lambda S, a: extrude_run(a[0])
SOLID_CALLS['revolveExact'] = lambda S, a: revolve_run(a[0])
SOLID_CALLS['loftExact'] = lambda S, a: loft_run(a[0])
SOLID_CALLS['prismExact'] = lambda S, a: prism_run(a[0])
SOLID_CALLS['wedgeExact'] = lambda S, a: wedge_run(a[0])
SOLID_CALLS['roundCutterExact'] = lambda S, a: round_cutter_run(a[0])
QUERIES['exactFilletPicks'] = fillet_picks_plain
QUERIES['meshExact'] = lambda S, a: (lambda m: {k: m[k] for k in ('mended', 'faces', 'volume')})(mesh_exact(S[0], a[0] if a else False, a[1] if len(a) > 1 else ()))


# ---------- edgeBetween (kernel.js): the edge two named faces share, nearest a point ----------
def edge_between(X, f0, f1, near):
    """kernel.js edgeBetween, the same search in the same order; the answer is the edge's place among edges_of(X) (or None)."""
    from OCP.TopExp import TopExp
    def edges_in(face):
        out = []
        for x in each(face, TopAbs_EDGE):
            e = TopoDS.Edge(x)
            if not any(q.IsSame(e) for q in out): out.append(e)
        return out
    best = None
    if f0 != f1:
        E1 = []
        for face, i in X['faces']:
            if i == f1:
                for e in edges_in(face):
                    if not any(q.IsSame(e) for q in E1): E1.append(e)
        E0 = []
        for face, i in X['faces']:
            if i == f0:
                for e in edges_in(face):
                    if not any(q.IsSame(e) for q in E0): E0.append(e)
        for e in E0:
            if not any(q.IsSame(e) for q in E1): continue
            d = _dist_to_edge(e, near) if near else 0
            if best is None or d < best[1]: best = (e, d)
    else:
        owners = []  # [edge, set of ids]
        for face, i in X['faces']:
            for e in edges_in(face):
                o = next((q for q in owners if q[0].IsSame(e)), None)
                if o is None: o = [e, set()]; owners.append(o)
                o[1].add(i)
        for e, ids in owners:
            if not (f0 in ids and f1 in ids and (f0 != f1 or len(ids) == 1)): continue
            d = _dist_to_edge(e, near) if near else 0
            if best is None or d < best[1]: best = (e, d)
    if best is None: return None
    M = TopTools_IndexedMapOfShape(); TopExp.MapShapes_s(X['shape'], TopAbs_EDGE, M)
    k = M.FindIndex(best[0]); return k - 1 if k > 0 else None


QUERIES['edgeBetween'] = lambda S, a: edge_between(S[0], a[0], a[1], a[2] if len(a) > 2 else None)


def sloppy(Y, B, size):
    """kernel.js sloppy: called valid, but with a corner more than a fifth of the size loose."""
    l = looseness(Y['shape']); return l > 0.2 * size and l > 2 * looseness(B['shape'])


def agrees(Y, B):
    """kernel.js agrees: what a loose result lost is the same on its surfaces and on its triangles."""
    a = volume_of(Y['shape']) - volume_of(B['shape']); b = volume_of(Y['shape'], 'mesh') - volume_of(B['shape'], 'mesh'); return abs(a - b) <= 0.25 * abs(a) + 1e-3


def chamfer_exact(B, items, uid):
    """kernel.js chamferExactRun: as asked, then with the seams of round walls moved away from the edges."""
    size = max(max(x[2], x[3]) for x in items); far = None
    try:
        Y = chamfer_once(B, items, uid)
        if not sloppy(Y, B, size): return Y
        far = Y; first = ExactFailed('the exact chamfer left a corner open')
    except ExactFailed as e: first = e
    M = move_seams(B, [x[0] for x in items], math.inf if far else size)
    if M:
        try:
            Y = chamfer_once(M['X'], [(e,) + tuple(x[1:]) for x, L in zip(items, M['edges']) for e in L], uid)
            if not sloppy(Y, B, size): return Y
        except ExactFailed: pass
    if far and agrees(far, B): return far
    raise first


def chamfer_once(B, items, uid):
    """kernel.js chamferExact: items (edge, faceId, d1, d2); d1 is measured on the face named faceId, d2 on the other."""
    from OCP.BRepFilletAPI import BRepFilletAPI_MakeChamfer
    mk = BRepFilletAPI_MakeChamfer(B['shape'])
    for edge, face_id, d1, d2 in items:
        if abs(d1 - d2) < 1e-9: mk.Add(d1, edge); continue
        on = next((f for f, fid in B['faces'] if fid == face_id and any(x.IsSame(edge) for x in each(f, TopAbs_EDGE))), None)
        if on is None: raise ExactFailed('a chamfer face was not found in the exact solid')
        mk.Add(d1, d2, edge, TopoDS.Face(on))
    try: mk.Build(Message_ProgressRange())
    except Exception as e: raise ExactFailed(str(e) or 'the exact chamfer failed')
    if not mk.IsDone(): raise ExactFailed('the exact chamfer failed')
    shape = mk.Shape(); faces = carry(mk, B['faces'], shape)
    ks = [fid - uid * 4096 - 16 for _, fid in B['faces']]; ks = [x for x in ks if 0 <= x < 4080]
    k = 1 + max([-1] + ks); named = []
    for f, fid in faces:
        if not fid: fid = uid * 4096 + 16 + k; k += 1
        named.append((f, fid))
    out = {'shape': shape, 'faces': named}; true_tolerances(out, 'chamfer'); check_solid(out, volume_of(B['shape']), 'chamfer'); return out


SOLID_CALLS['chamferExact'] = lambda S, a: (lambda E: chamfer_exact(S[0], [(E[i], fid, d1, d2) for i, fid, d1, d2 in a[0]], a[1]))(edges_of(S[0]['shape']))


# ---------- sweep (kernel.js sweepRun) ----------
def _norm(a):
    l = _len(a); return _mul(a, 1 / l) if l else a


def circle_face(c, n, r):
    """kernel.js circleFace: a round profile as two half arcs; every edge is entity 1."""
    from OCP.BRepBuilderAPI import BRepBuilderAPI_MakeWire, BRepBuilderAPI_MakeFace
    u = [1, 0, 0]
    if abs(_dot(u, n)) > 0.9: u = [0, 1, 0]
    u = _norm(_sub(u, _mul(n, _dot(u, n)))); w = _cross(n, u)
    def at(a): return _add(_add(c, _mul(u, r * math.cos(a))), _mul(w, r * math.sin(a)))
    mw = BRepBuilderAPI_MakeWire(); mw.Add(arc_edge(at(0), at(math.pi / 2), at(math.pi))); mw.Add(arc_edge(at(math.pi), at(1.5 * math.pi), at(0)))
    mf = BRepBuilderAPI_MakeFace(mw.Wire(), True)
    if not mf.IsDone(): raise ExactFailed('circle profile')
    face = mf.Face(); edges = []
    for x in each(face, TopAbs_EDGE):
        e = TopoDS.Edge(x)
        if not any(o.IsSame(e) for o, _ in edges): edges.append((e, 1))
    return face, edges


def sweep_run(d):
    """kernel.js sweepRun: profiles (profilePieces, or a circle) swept along a spine of lines and arcs, square to the path."""
    from OCP.BRepBuilderAPI import BRepBuilderAPI_MakeWire, BRepBuilderAPI_MakeEdge, BRepBuilderAPI_MakeVertex, BRepBuilderAPI_TransitionMode
    from OCP.BRepOffsetAPI import BRepOffsetAPI_MakePipeShell
    from OCP.gp import gp_Trsf, gp_Ax1, gp_Dir, gp_Vec
    from OCP.TopAbs import TopAbs_WIRE, TopAbs_FACE as F
    uid, square, lead = d['uid'], bool(d.get('square')), d.get('lead') or 0
    spine = [{'a': q['a'], 'b': q['b'], 'm': q.get('m')} for q in d['spine']]
    t0 = _norm(_sub(spine[0]['b'], spine[0]['a'])); start0 = spine[0]['a']
    if lead > 0 and not spine[0]['m']: spine = [{'a': _sub(start0, _mul(t0, lead)), 'b': start0, 'm': None}] + spine
    mw = BRepBuilderAPI_MakeWire()
    for s in spine:
        if _dist(s['a'], s['b']) < 1e-9: continue
        mw.Add(arc_edge(s['a'], s['m'], s['b']) if s['m'] else BRepBuilderAPI_MakeEdge(P(s['a']), P(s['b'])).Edge())
    if not mw.IsDone(): raise ExactFailed('path wire')
    path = mw.Wire(); start = BRepBuilderAPI_MakeVertex(P(spine[0]['a'])).Vertex()
    C = d.get('circle')
    profiles = [circle_face(C['c'], C['n'], C['r'])] if C else [face_from_pieces(loops) for loops in d['regions']]
    n = d['n']
    if _dot(n, t0) < 0: n = _mul(n, -1)
    ax = _cross(n, t0); ang = math.asin(min(1, _len(ax))) if square and _len(ax) > 1e-6 else 0
    if ang > 1e-6 or lead > 0:
        tr = gp_Trsf()
        if ang > 1e-6: ax = _norm(ax); tr.SetRotation(gp_Ax1(P(start0), gp_Dir(*ax)), ang)
        back = gp_Trsf(); back.SetTranslation(gp_Vec(-t0[0] * lead, -t0[1] * lead, -t0[2] * lead)); al = back.Multiplied(tr)
        def move(v): q = P(v).Transformed(al); return [q.X(), q.Y(), q.Z()]
        moved = []
        for face, edges in profiles:
            nf = TopoDS.Face(BRepBuilderAPI_Transform(face, al, True).Shape()); marks = [(ent, move(_mid_of_edge(e))) for e, ent in edges]; own = []
            for x in each(nf, TopAbs_EDGE):
                e = TopoDS.Edge(x)
                if any(o.IsSame(e) for o, _ in own): continue
                m = _mid_of_edge(e); best = None
                for ent, km in marks:
                    dd = _dist(km, m)
                    if best is None or dd < best[0]: best = (dd, ent)
                own.append((e, best[1] if best else 0))
            moved.append((nf, own))
        profiles = moved
    def unit(q): return _norm(_sub(q['b'], q['a']))
    parts = []
    for face, edges in profiles:
        wires = [TopoDS.Wire(x) for x in each(face, TopAbs_WIRE)]
        if len(wires) != 1: raise ExactFailed('a profile with holes')
        sharp = any(i > 0 and not q['m'] and not spine[i - 1]['m'] and _dot(unit(q), unit(spine[i - 1])) < 0.9999 for i, q in enumerate(spine))
        mk = BRepOffsetAPI_MakePipeShell(path)
        if sharp: mk.SetTransitionMode(BRepBuilderAPI_TransitionMode.BRepBuilderAPI_RightCorner)
        mk.Add(wires[0], False, False); mk.Build(Message_ProgressRange())
        if not mk.IsDone(): raise ExactFailed('sweep')
        if not mk.MakeSolid(): raise ExactFailed('sweep solid')
        shape = mk.Shape(); named = []
        for e, ent in edges:
            for g in list_of(mk.Generated(e)):
                if g.ShapeType() == F: named.append((TopoDS.Face(g), uid * 4096 + 16 + ent))
        out = []
        for f in faces_of(shape):
            fid = next((i for g, i in named if g.IsSame(f)), None)
            if fid is None: fid = uid * 4096 + (1 if gap(start, f) < 1e-6 else 2)
            out.append((f, fid))
        X = {'shape': shape, 'faces': out}
        if not is_valid(X): raise ExactFailed('the swept solid is not valid')
        if sharp and (square or C):
            L = sum(_dist(q['a'], q['b']) for q in spine); A = area_of(face); V = volume_of(shape)
            if not abs(V - A * L) <= max(1e-6, 0.005 * A * L): raise ExactFailed(f'the swept solid has {V:.1f} mm³, not the {A * L:.1f} of its profile along the path (the path crosses itself, or a corner is too tight)')
        parts.append(X)
    if not parts: raise ExactFailed('nothing to sweep')
    return fuse_all(parts)


SOLID_CALLS['sweepExact'] = lambda S, a: sweep_run(a[0])


# ---------- thread (kernel.js threadRun) ----------
def thread_run(d):
    """kernel.js threadRun: a closed profile [[r, dz]] in the plane through the axis, swept along an exact helix (a line on a
    cylinder), the binormal along the axis; trimmed to the round face it is cut in. Same face names."""
    from OCP.gp import gp_Ax3, gp_Ax2, gp_Dir, gp_Pnt2d, gp_Dir2d
    from OCP.Geom import Geom_CylindricalSurface
    from OCP.Geom2d import Geom2d_Line
    from OCP.BRepBuilderAPI import BRepBuilderAPI_MakeEdge, BRepBuilderAPI_MakeWire, BRepBuilderAPI_MakeVertex
    from OCP.BRepOffsetAPI import BRepOffsetAPI_MakePipeShell
    from OCP.BRepPrimAPI import BRepPrimAPI_MakeCylinder
    from OCP.TopAbs import TopAbs_FACE as F
    start, length, pitch, profile, uid = d['start'], d['len'], d['pitch'], d['profile'], d['uid']; left = bool(d.get('left')); trim = d.get('trim')
    a = _norm(d['dir']); x = [1, 0, 0] if abs(a[0]) < 0.9 else [0, 1, 0]; u = _norm(_sub(x, _mul(a, _dot(x, a))))
    ax3 = gp_Ax3(P(start), gp_Dir(*a), gp_Dir(*u))
    rH = max([0] + [r for r, _ in profile]); turns = length / pitch
    cyl = Geom_CylindricalSurface(ax3, rH); line = Geom2d_Line(gp_Pnt2d(0, 0), gp_Dir2d(-2 * math.pi if left else 2 * math.pi, pitch))
    edge = BRepBuilderAPI_MakeEdge(line, cyl, 0, math.hypot(2 * math.pi * turns, length)).Edge(); BRepLib.BuildCurves3d_s(edge)
    spine = BRepBuilderAPI_MakeWire(edge).Wire()
    def at(q): return P(_add(_add(start, _mul(u, q[0])), _mul(a, q[1])))
    mw = BRepBuilderAPI_MakeWire(); p_edges = []
    for i in range(len(profile)):
        e = BRepBuilderAPI_MakeEdge(at(profile[i]), at(profile[(i + 1) % len(profile)])).Edge(); p_edges.append(e); mw.Add(e)
    if not mw.IsDone(): raise ExactFailed('thread profile')
    mk = BRepOffsetAPI_MakePipeShell(spine); mk.SetMode(gp_Dir(*a))
    mk.Add(mw.Wire(), False, False); mk.Build(Message_ProgressRange())
    if not mk.IsDone() or not mk.MakeSolid(): raise ExactFailed('the thread could not be swept')
    shape = mk.Shape()
    try: BRepLib.OrientClosedSolid_s(TopoDS.Solid(shape))
    except Exception: pass
    named = []
    for k, e in enumerate(p_edges):
        for g in list_of(mk.Generated(e)):
            if g.ShapeType() == F: named.append((TopoDS.Face(g), uid * 4096 + 16 + k))
    first = BRepBuilderAPI_MakeVertex(at(profile[0])).Vertex(); faces = []
    for f in faces_of(shape):
        fid = next((i for g, i in named if g.IsSame(f)), None)
        faces.append((f, fid if fid is not None else uid * 4096 + (1 if gap(first, f) < 1e-6 else 2)))
    X = {'shape': shape, 'faces': faces}
    if not is_valid(X): raise ExactFailed('the thread solid is not valid')
    if trim:
        c = BRepPrimAPI_MakeCylinder(gp_Ax2(P(_sub(start, a)), gp_Dir(*a), gp_Dir(*u)), trim['r'], length + 2).Shape()
        mt = run_boolean('cut' if trim.get('internal') else 'common', shape, c)
        if not mt: raise ExactFailed('the thread could not be trimmed to the face')
        ts = mt.Shape(); X = {'shape': ts, 'faces': [(f, fid if fid else uid * 4096 + 3) for f, fid in carry(mt, faces, ts)]}
        if volume_of(ts) < 1e-9 or not is_valid(X): raise ExactFailed('the trimmed thread solid is not valid')
    return X


SOLID_CALLS['threadExact'] = lambda S, a: thread_run(a[0])


# ---------- knurl (kernel.js knurlBuild) ----------
def knurl_run(d, body=None):
    """kernel.js knurlBuild (DIN 82): straight (RAA) or diagonal (RBL, RBR): the ring round the band less a notched solid, the
    knurl tool. Diamond (RGE, RGV): one cell of the pattern made, copied round and along, sewn into one solid and joined to the
    part in place of the bar over the band (the knurled part itself). Same steps, checks and face names as today."""
    from OCP.gp import gp_Ax1, gp_Ax2, gp_Ax3, gp_Dir, gp_Vec, gp_Pnt2d, gp_Dir2d, gp_Trsf
    from OCP.Geom import Geom_CylindricalSurface
    from OCP.Geom2d import Geom2d_Line
    from OCP.BRepBuilderAPI import BRepBuilderAPI_MakeEdge, BRepBuilderAPI_MakeWire, BRepBuilderAPI_MakeFace, BRepBuilderAPI_Sewing, BRepBuilderAPI_MakeSolid
    from OCP.BRepPrimAPI import BRepPrimAPI_MakePrism, BRepPrimAPI_MakeCylinder
    from OCP.BRepOffsetAPI import BRepOffsetAPI_MakePipeShell
    from OCP.BRepFill import BRepFill_TypeOfContact
    from OCP.BRepAdaptor import BRepAdaptor_Surface
    from OCP.GeomAbs import GeomAbs_Plane
    from OCP.TopAbs import TopAbs_SHELL
    start, length, r, pitch, code, uid = d['start'], d['len'], d['r'], d['pitch'], d['code'], d['uid']
    a = _norm(d['dir']); x = [1, 0, 0] if abs(a[0]) < 0.9 else [0, 1, 0]; u = _norm(_sub(x, _mul(a, _dot(x, a)))); v = _cross(a, u)
    n = max(6, round((2 * math.pi * r) / pitch)); rc = r + 0.05 * pitch; rr = max(0.3 * r, rc - (math.pi * rc) / n)
    rO = r + pitch; k = math.tan(math.pi / 6) / r
    def at(z, rad, th): return _add(_add(_add(start, _mul(a, z)), _mul(u, rad * math.cos(th))), _mul(v, rad * math.sin(th)))
    D, U = gp_Dir(*a), gp_Dir(*u)

    def notched(hand, zA, zB):
        rot = hand * k * zA; mw = BRepBuilderAPI_MakeWire(); q = []
        for i in range(n):
            t = (i / n) * 2 * math.pi + rot; q += [P(at(zA, rc, t)), P(at(zA, rr, t + math.pi / n))]
        for i in range(len(q)): mw.Add(BRepBuilderAPI_MakeEdge(q[i], q[(i + 1) % len(q)]).Edge())
        if not mw.IsDone(): raise ExactFailed('knurl profile')
        L = zB - zA
        if not hand: return BRepPrimAPI_MakePrism(BRepBuilderAPI_MakeFace(mw.Wire(), True).Face(), gp_Vec(a[0] * L, a[1] * L, a[2] * L), False, True).Shape()
        o = _add(start, _mul(a, zA)); spine = BRepBuilderAPI_MakeWire(BRepBuilderAPI_MakeEdge(P(o), P(_add(o, _mul(a, L)))).Edge()).Wire()
        cyl = Geom_CylindricalSurface(gp_Ax3(P(o), D, U), r); line = Geom2d_Line(gp_Pnt2d(rot, 0), gp_Dir2d(hand * k, 1))
        h = BRepBuilderAPI_MakeEdge(line, cyl, 0, math.hypot(k, 1) * L).Edge(); BRepLib.BuildCurves3d_s(h)
        mk = BRepOffsetAPI_MakePipeShell(spine); mk.SetMode(BRepBuilderAPI_MakeWire(h).Wire(), False, BRepFill_TypeOfContact.BRepFill_NoContact)
        mk.Add(mw.Wire(), False, False); mk.Build(Message_ProgressRange())
        if not mk.IsDone() or not mk.MakeSolid(): raise ExactFailed('the twisted knurl could not be swept')
        S = mk.Shape()
        try: BRepLib.OrientClosedSolid_s(TopoDS.Solid(S))
        except Exception: pass
        return S

    def boolean(kind, A, B, fuzzy=0):
        m = run_boolean(kind, A, B, fuzzy)
        if not m: raise ExactFailed('the knurl could not be made')
        return m.Shape()
    def cylinder(rad, h, angle=None):
        ax = gp_Ax2(P(start), D, U)
        return (BRepPrimAPI_MakeCylinder(ax, rad, h) if angle is None else BRepPrimAPI_MakeCylinder(ax, rad, h, angle)).Shape()
    ext = max(0.5, pitch)

    if not code.startswith('RG'):
        shape = boolean('cut', cylinder(rO, length), notched(0 if code == 'RAA' else 1 if code == 'RBL' else -1, -ext, length + ext))
        faces = [(TopoDS.Face(f), uid * 4096 + 16) for f in each(shape, TopAbs_FACE)]
        return {'shape': shape, 'faces': faces}

    dz = (2 * math.pi) / n / k; w = (2 * math.pi) / n; cache = {}
    def cell_volume(h):
        """What a cell must measure, from the groove shape alone (kernel.js cellVolume): the kernel can leave a groove out without an error."""
        H = math.pi / n; bx, by = rr * math.cos(H), rr * math.sin(H); ln = math.hypot(by, rc - bx); p = by * rc / ln; fi = math.atan2(rc - bx, by); N = 160
        both = total = 0.0; p0 = min(p, r)
        for i in range(N):
            R_ = p0 + (r - p0) * (i + 0.5) / N; T = min(H, max(0.0, fi - math.acos(min(1.0, p / R_))))
            for j in range(N):
                dd = (2 * k * h * (j + 0.5) / N) % (2 * H); o = max(0.0, 2 * T - dd) + max(0.0, 2 * T - (2 * H - dd))
                both += o * R_; total += min(2 * H, 4 * T - o) * R_
        return p0 * p0 * H * h + (total if code == 'RGV' else both) * (r - p0) / N * h / N
    def tiny_edges(c):
        """Edges under 0.0003 mm: where grooves nearly meet in a point the kernel leaves slivers that SOLIDWORKS calls faces crossing themselves."""
        for e in edges_of(c):
            if BRep_Tool.Degenerated_s(e): continue
            vs = [TopoDS.Vertex(x) for x in each(e, TopAbs_VERTEX)]  # by their end points, as in kernel.js
            if any(not w.IsSame(vs[0]) and BRep_Tool.Pnt_s(vs[0]).Distance(BRep_Tool.Pnt_s(w)) < 3e-4 for w in vs[1:]): return True
        return False
    def right_cell(h, ways, skip=0):
        want = cell_volume(h); clean, rough = [], []
        for way in ways:  # the first that measures right and has no hair-thin edges; else the first that measures right
            try: c = way()
            except Exception: continue
            if abs(volume_of(c) - want) > 5e-3 * want: continue
            if tiny_edges(c): rough.append(c); continue
            clean.append(c)
            if len(clean) > skip: break
        found = clean + rough
        if not found: raise ExactFailed('its diamonds came out wrong at this size; try a slightly different pitch')
        return found[min(skip, len(found) - 1)]
    first = [0]  # how many good ways of making a cell are passed over (see the sewing)
    def cell(h):
        key = f'{h:.9f}'
        if key in cache: return cache[key]
        e = min(ext, dz)
        if h < dz - 1e-9:
            full, trim = cell(dz), cylinder(rO + 1, h, w); c = right_cell(h, [lambda fz=fz: boolean('common', full, trim, fz) for fz in (0, 1e-5, 1e-4)]); cache[key] = c; return c
        C = cylinder(rO, h, w); L, R = notched(1, -e, h + e), notched(-1, -e, h + e); Cr = cylinder(r, h, w)
        c = right_cell(h, [lambda: boolean('cut', Cr, boolean('cut', boolean('cut', C, L), R)), lambda: boolean('cut', Cr, boolean('cut', boolean('cut', C, L), R, 1e-5), 1e-5),
                           lambda: boolean('fuse', boolean('common', Cr, L), boolean('common', Cr, R))] if code == 'RGV' else
                       [lambda: boolean('common', boolean('common', Cr, L), R), lambda: boolean('common', boolean('common', Cr, L), R, 1e-5), lambda: boolean('common', boolean('common', Cr, R), L, 1e-5)], first[0])
        cache[key] = c; return c
    def sort_cell(c, h):
        out = []
        for x in each(c, TopAbs_FACE):
            Fc = TopoDS.Face(x); kind = 'keep'; S = BRepAdaptor_Surface(Fc, True)
            if S.GetType() == GeomAbs_Plane:
                g = GProp_GProps(); BRepGProp.SurfaceProperties_s(Fc, g, False, False); m = g.CentreOfMass()
                q = _sub([m.X(), m.Y(), m.Z()], start); z = _dot(q, a); pr = _sub(q, _mul(a, z)); th = math.atan2(_dot(pr, v), _dot(pr, u))
                if abs(z) < 1e-7: kind = 'bottom'
                elif abs(z - h) < 1e-7: kind = 'top'
                elif abs(th) < 1e-7: kind = 'side0'
                elif abs(th - w) < 1e-7: kind = 'sideW'
            out.append(kind)
        return out
    rows = []; z = 0.0
    while z < length - 1e-9: rows.append(z); z += dz
    chunks = []; v_cells = 0; kinds_of = {}
    while True:
        sew = BRepBuilderAPI_Sewing(3e-5, True, True, True, False); v_chunk = 0  # at 1e-5 edges of 0.000011 mm were left where four cells meet (Ø10, pitch 1)
        for ri, z in enumerate(rows):
            h = min(dz, length - z); c = cell(h); key = f'{h:.9f}'
            if key not in kinds_of: kinds_of[key] = sort_cell(c, h)
            kinds = kinds_of[key]; v_chunk += n * volume_of(c)
            for i in range(n):
                tr = gp_Trsf(); tr.SetRotation(gp_Ax1(P(start), D), i * w); tt = gp_Trsf(); tt.SetTranslation(gp_Vec(a[0] * z, a[1] * z, a[2] * z))
                moved = c.Moved(TopLoc_Location(tt.Multiplied(tr)), False)
                for fi, x in enumerate(each(moved, TopAbs_FACE)):
                    kd = kinds[fi]
                    if kd == 'keep' or (kd == 'bottom' and ri == 0) or (kd == 'top' and ri == len(rows) - 1): sew.Add(x)
        sew.Perform(Message_ProgressRange())
        if first[0] == 2 or not (sew.NbFreeEdges() or sew.NbMultipleEdges()): break
        first[0] += 1; cache.clear(); kinds_of.clear()  # a cell of the right size whose edges do not match its neighbour's (kernel.js knurlExact)
    if sew.NbFreeEdges() or sew.NbMultipleEdges(): raise ExactFailed(f'the diamond cells did not join ({sew.NbFreeEdges()} open, {sew.NbMultipleEdges()} doubled edges)')
    shells = list(each(sew.SewedShape(), TopAbs_SHELL))
    if not shells: raise ExactFailed('the diamond cells did not make a closed shell')
    so = BRepBuilderAPI_MakeSolid(TopoDS.Shell(shells[0])).Solid()
    if volume_of(so) < 0: so = TopoDS.Solid(so.Reversed())
    vS = volume_of(so)
    if abs(vS - v_chunk) > 1e-4 * v_chunk: raise ExactFailed(f'a joined piece of the diamond is {vS:.2f} mm³, not {v_chunk:.2f}')
    chunks.append(so); v_cells += v_chunk
    if body is None: raise ExactFailed('no body')
    bar = cylinder(r, length); in_bar = run_boolean('common', body['shape'], bar); v_in = volume_of(in_bar.Shape()) if in_bar else 0; v_bar = math.pi * r * r * length
    if abs(v_in - v_bar) > 1e-5 * v_bar + 1e-4: raise ExactFailed('a diamond knurl is cut only where the shaft is a plain solid bar (here something else, a hole or a groove, is inside the knurled length); use a Cosmetic Knurl')
    m1 = run_boolean('cut', body['shape'], cylinder(rO, length))
    if not m1: raise ExactFailed('the bar could not be cut back')
    ops = [m1]; shape = m1.Shape(); vO = volume_of(shape); v0 = volume_of(body['shape'])
    for ch in chunks:
        m = run_boolean('fuse', shape, ch, 0, True)
        if not m: raise ExactFailed('the knurled band could not be joined')
        ops.append(m); shape = m.Shape()
    vN = volume_of(shape)
    if abs(vN - (vO + v_cells)) > 1e-5 * v0 + 1e-3: raise ExactFailed(f'the knurled part is {vN:.2f} mm³, not {vO + v_cells:.2f}')
    named = list(body['faces'])
    for op in ops:
        nxt = []
        for f, fid in named:
            if op.IsDeleted(f): continue
            mod = list_of(op.Modified(f))
            if mod: nxt += [(mm, fid) for mm in mod]
            else: nxt.append((f, fid))
        named = nxt
    def flat(face):  # how far along the axis a face square to it lies, else None
        S = BRepAdaptor_Surface(face, True)
        if S.GetType() != GeomAbs_Plane: return None
        Q = S.Plane(); d = Q.Axis().Direction(); o = Q.Location()
        if abs(_dot([d.X(), d.Y(), d.Z()], a)) < 1 - 1e-9: return None
        return _dot(_sub([o.X(), o.Y(), o.Z()], start), a)
    caps = []  # a flat end of the shaft the knurl runs out to keeps its name (kernel.js knurlBuild)
    for z in (0, length):
        c = BRepBuilderAPI_MakeVertex(P([start[i] + a[i] * z for i in range(3)])).Vertex()
        for f, fid in body['faces']:
            at = flat(f)
            if at is not None and abs(at - z) < 1e-6 and gap(c, f) < 1e-6: caps.append((z, fid)); break
    def cap_of(face):
        at = flat(face) if caps else None
        return None if at is None else next((i for z, i in caps if abs(at - z) < 1e-6), None)
    faces = []
    for x in each(shape, TopAbs_FACE):
        Fc = TopoDS.Face(x); fid = next((i for g, i in named if g.IsSame(Fc)), None)
        faces.append((Fc, fid or cap_of(Fc) or uid * 4096 + 16))
    return join_cells({'shape': shape, 'faces': faces}, uid * 4096 + 16, {i for _, i in caps}, cap_of, 1e-5 * v0 + 1e-3)


def join_cells(X, knurl, caps, cap_of, tol):
    """kernel.js joinCells: the band is made of cells, so its flat ends came as pie slices meeting in the middle and its lands in halves. Neighbours with the same name (the knurl's or a flat end's) are joined; every other edge is kept. The solid as it was if the volume moves."""
    find = name_lookup(X['faces']); caps = set(caps); by = {}
    for f, fid in X['faces']:
        for e in each(f, TopAbs_EDGE): by.setdefault(hash(e), []).append((e, fid))
    for ids in ([{knurl} | caps, caps] if caps else [{knurl}]):  # on most sunk diamonds joining the lands spoils the solid: then the flat ends alone
        u = ShapeUpgrade_UnifySameDomain(X['shape'], True, True, False)
        for L in by.values():
            for e, fid in L:
                if fid not in ids or any(i != fid and g.IsSame(e) for g, i in L): u.KeepShape(e)
        u.Build(); shape = u.Shape()
        if abs(volume_of(shape) - volume_of(X['shape'])) > tol or not is_valid({'shape': shape}): continue
        return {'shape': shape, 'faces': [(f, find(f) or cap_of(f) or knurl) for f in faces_of(shape)]}
    return X


SOLID_CALLS['knurlExact'] = lambda S, a: knurl_run(a[0], S[0] if S else None)


# ---------- shell and copies (kernel.js shellExact, shellRecut, refaceLoose, transformExact; performance plan Phase 3) ----------
SOLID_CALLS['transformExact'] = lambda S, a: transform_exact(S[0], a[0], (lambda it: lambda i: next(it))(iter(a[1])))  # the new names in face order

LOOSE = 1e-2  # mm: an edge tolerance above this is the kernel covering a wrong curve


def reface_loose(shape):
    """kernel.js refaceLoose: each face touching a too-loose edge made again on a copy of its surface. (shape, [(old, new)]) or None."""
    from OCP.GeomConvert import GeomConvert
    from OCP.BRepBuilderAPI import BRepBuilderAPI_MakeFace
    from OCP.ShapeFix import ShapeFix_Face
    from OCP.GeomAPI import GeomAPI_ProjectPointOnSurf
    from OCP.Extrema import Extrema_ExtAlgo
    from OCP.BRepAdaptor import BRepAdaptor_Surface
    from OCP.TopAbs import TopAbs_WIRE, TopAbs_FORWARD, TopAbs_REVERSED
    from OCP.TopoDS import TopoDS_Builder, TopoDS_Shell, TopoDS_Solid
    from OCP.gp import gp_Vec
    tol = lambda e: BRep_Tool.Tolerance_s(TopoDS.Edge(e))
    faces = faces_of(shape); bad = [f for f in faces if any(tol(e) > LOOSE for e in each(f, TopAbs_EDGE))]
    if not bad: return None
    def mid(f): g = GProp_GProps(); BRepGProp.SurfaceProperties_s(f, g, False, False); return g.CentreOfMass()
    def normal_at(f, q):
        pr = GeomAPI_ProjectPointOnSurf(q, BRep_Tool.Surface_s(f), Extrema_ExtAlgo.Extrema_ExtAlgo_Grad); u, v = pr.LowerDistanceParameters()
        ad = BRepAdaptor_Surface(f, False); p = gp_Pnt(); du = gp_Vec(); dv = gp_Vec(); ad.D1(u, v, p, du, dv); n = du.Crossed(dv)
        return n.Reversed() if f.Orientation() == TopAbs_REVERSED else n
    pairs = []
    try:
        for f in bad:
            surf = GeomConvert.SurfaceToBSplineSurface_s(BRep_Tool.Surface_s(f))  # a new surface: the edges have no 2D curves on it yet
            def make(flip):
                mf = None
                for w0 in each(f.Oriented(TopAbs_FORWARD), TopAbs_WIRE):
                    w = TopoDS.Wire(w0.Reversed() if flip else w0)
                    if mf is None: mf = BRepBuilderAPI_MakeFace(surf, w, True)
                    else: mf.Add(w)
                if mf is None or not mf.IsDone(): return None
                fix = ShapeFix_Face(); fix.Init(mf.Face()); fix.SetPrecision(1e-6); fix.Perform(); return fix.Face()
            nf = make(False)
            if nf is not None and area_of(nf) < 0: nf = make(True)  # the copy may run the other way round
            if nf is None or not (area_of(nf) > 0): return None
            q = mid(f)
            if normal_at(nf, q).Dot(normal_at(f, q)) < 0: nf = TopoDS.Face(nf.Reversed())
            pairs.append((f, nf))
        b = TopoDS_Builder(); sh = TopoDS_Shell(); b.MakeShell(sh)
        for f in faces: b.Add(sh, next((n for o, n in pairs if o.IsSame(f)), f))
        so = TopoDS_Solid(); b.MakeSolid(so); b.Add(so, sh)
        if not is_valid({'shape': so}) or not (volume_of(so) > 0): return None
        return so, pairs
    except Exception:
        return None


def _offset_args():
    from OCP.BRepOffset import BRepOffset_Mode
    from OCP.GeomAbs import GeomAbs_JoinType
    return BRepOffset_Mode.BRepOffset_Skin, GeomAbs_JoinType.GeomAbs_Intersection


def _own_copy(B):
    """kernel.js ownCopy: the same solid with corners, edges and faces of its own; names go by the faces' places, and each face keeps the way it is turned."""
    from OCP.TopExp import TopExp
    shape = BRepBuilderAPI_Transform(B['shape'], gp_Trsf(), True).Shape()
    L = TopTools_IndexedMapOfShape(); TopExp.MapShapes_s(B['shape'], TopAbs_FACE, L); M = TopTools_IndexedMapOfShape(); TopExp.MapShapes_s(shape, TopAbs_FACE, M)
    if L.Extent() != M.Extent(): raise ExactFailed('the exact shell failed')
    faces = []
    for f, fid in B['faces']:
        i = L.FindIndex(f)
        if not i: raise ExactFailed('the exact shell failed')
        faces.append((TopoDS.Face(M.FindKey(i) if f.Orientation() == L.FindKey(i).Orientation() else M.FindKey(i).Reversed()), fid))
    return {**B, 'shape': shape, 'faces': faces}


def shell_exact(B, removed, t, outward, inner):
    """kernel.js shellExact; inner: each face id -> the id of the wall behind it (innerId)."""
    rm = set(removed); opens = any(x[1] in rm for x in B['faces'])
    first = X = parts = None; able = opens and not outward and len(B['faces']) <= PIECES_MAX
    if opens: B = _own_copy(B)  # the kernel's thick solid writes into the part it is given, refused or not
    try: X = shell_offset(B, removed, t, outward, inner)
    except ExactFailed as e:
        if not able: raise
        first = e
    if not able: return X
    try: parts = shell_parts(B, removed, t)
    except Exception: pass
    if X:
        v = volume_of(X['shape']); most = sum(volume_of(s) for s in parts[0]) if parts else math.inf  # a wall holds no more than its slabs and corner pieces together: the kernel left the teeth of an HTD pulley full, valid and unsaid
        if v <= most * 1.001 + 1e-3 and not (looseness(X['shape']) > 5e-3 and abs(v - volume_of(X['shape'], 'mesh')) > 5e-3 * v): return X  # or valid, yet loose and its volume wrong: 1.3% on a linear rail
        if v > most * 1.01: first = ExactFailed('the exact shell came out wrong'); X = None
    try:
        if parts: return shell_pieces(B, parts, t, inner)
    except Exception: pass
    if X: return X
    raise first  # the reason the usual way gave


def shell_offset(B, removed, t, outward, inner):
    """The kernel's own thick solid."""
    from OCP.BRepOffsetAPI import BRepOffsetAPI_MakeThickSolid
    skin, join = _offset_args(); rm = set(removed)
    open_ = [x for x in B['faces'] if x[1] in rm]; kept = [x for x in B['faces'] if x[1] not in rm]
    if not open_: return hollow_exact(B, t, outward, inner)
    L = TopTools_ListOfShape()
    for f, _ in open_: L.Append(f)
    mk = BRepOffsetAPI_MakeThickSolid()
    try: mk.MakeThickSolidByJoin(B['shape'], L, t if outward else -t, 1e-6, skin, False, False, join, False, Message_ProgressRange())
    except Exception as e: raise ExactFailed(f'the exact shell failed: {e}')
    if not mk.IsDone(): raise ExactFailed('the exact shell failed')
    shape = mk.Shape()
    if not is_valid({'shape': shape}): raise ExactFailed('the exact shell came out invalid')
    faces = [list(x) for x in carry(mk, kept, shape)]
    fixed = reface_loose(shape)
    if fixed:
        shape = fixed[0]
        for x in faces:
            m = next((n for o, n in fixed[1] if o.IsSame(x[0])), None)
            if m is not None: x[0] = m
    frm = []  # which inner wall each kept face made (Generated), and the rim each open face became (Modified)
    for f, i in kept:
        for g in list_of(mk.Generated(f)): frm.append((g, inner[i]))
    for f, i in open_:
        for g in list_of(mk.Modified(f)): frm.append((g, inner[i] + 1))
    find = name_lookup(frm)
    for x in faces:
        if not x[1]: x[1] = find(x[0], 0)
    for x in faces:
        if x[1]: continue
        q = inside_point(x[0])
        if not q: continue
        v = BRepBuilderAPI_MakeVertex(P(q)).Vertex()
        rim = next((o for o in open_ if gap(v, o[0]) <= 1e-5), None)
        if rim: x[1] = inner[rim[1]] + 1; continue
        best = None
        for o in kept:
            d = abs(gap(v, o[0]) - t)
            if best is None or d < best[0]: best = (d, o[1])
        if best: x[1] = inner[best[1]]
    X = {'shape': shape, 'faces': [tuple(x) for x in faces]}
    before = volume_of(B['shape']); vv = volume_of(shape)
    if not (vv > 0) or (not outward and vv >= before * (1 - 1e-4)) or (outward and vv > grown_box(B, t)): raise ExactFailed('the exact shell came out wrong')  # outward, the wall alone is smaller than the part, and within its box grown by t
    return X


# ---------- Shell from pieces ----------
# The kernel's own thick solid makes every wall in one go and gives up on most imported parts. Here each kept face gets a slab of its own, t thick,
# each inward edge a piece that closes the sharp corner between two slabs, each inward corner point a box or ball: the part less all of these is the
# hollow, and the part less the hollow is the shell. Taken only when valid, the volumes add up and the hollow is nowhere closer than t to a kept face.
def _xyz(p): return [p.X(), p.Y(), p.Z()]
def _len(a): return math.sqrt(_dot(a, a))
def _unit(a): return _mul(a, 1 / _len(a))


def _out_normal(f, S, u, v):
    from OCP.gp import gp_Vec
    from OCP.TopAbs import TopAbs_REVERSED
    p = gp_Pnt(); a = gp_Vec(); b = gp_Vec(); S.D1(u, v, p, a, b); n = _cross(_xyz(a), _xyz(b))
    if _len(n) < 1e-12: return None
    n = _unit(n); return _mul(n, -1) if f.Orientation() == TopAbs_REVERSED else n


def _poly_face(pts):
    from OCP.BRepBuilderAPI import BRepBuilderAPI_MakeWire, BRepBuilderAPI_MakeEdge, BRepBuilderAPI_MakeFace
    mw = BRepBuilderAPI_MakeWire()
    for i, a in enumerate(pts): mw.Add(BRepBuilderAPI_MakeEdge(P(a), P(pts[(i + 1) % len(pts)])).Edge())
    return BRepBuilderAPI_MakeFace(mw.Wire(), True).Face()


def _valid(s): return BRepCheck_Analyzer(s).IsValid()


def _right_way(g):
    if volume_of(g) < 0: g.Reverse()
    return g


def _clip_axis(pts, rad, mix):
    """A section's outline kept on its own side of the axis."""
    out = []
    for i, a in enumerate(pts):
        b = pts[(i + 1) % len(pts)]; ra, rb = rad(a), rad(b)
        if ra >= -1e-9: out.append(a)
        if (ra > 1e-9) != (rb > 1e-9) and min(ra, rb) < -1e-9: out.append(mix(a, b, ra / (ra - rb)))
    return out


def _round_slab(f, S, T, t):
    """The slab of a round face with edges all along or across it, turned from its section about the axis: a clean seam, and never past the axis. None: not such a face."""
    from OCP.BRepAdaptor import BRepAdaptor_Curve2d
    from OCP.BRepTools import BRepTools
    from OCP.BRepBuilderAPI import BRepBuilderAPI_MakeWire, BRepBuilderAPI_MakeEdge, BRepBuilderAPI_MakeFace
    from OCP.BRepPrimAPI import BRepPrimAPI_MakeRevol
    from OCP.GC import GC_MakeArcOfCircle
    from OCP.GeomAbs import GeomAbs_Cylinder, GeomAbs_Cone, GeomAbs_Torus, GeomAbs_Sphere
    from OCP.gp import gp_Ax1, gp_Dir
    u0, u1, v0, v1 = BRepTools.UVBounds_s(f)
    ax = S.Cylinder().Axis() if T == GeomAbs_Cylinder else S.Cone().Axis() if T == GeomAbs_Cone else S.Torus().Axis() if T == GeomAbs_Torus else S.Sphere().Position().Axis()
    for e in each(f, TopAbs_EDGE):
        c = BRepAdaptor_Curve2d(TopoDS.Edge(e), f); a, b = c.FirstParameter(), c.LastParameter(); q = [c.Value(a + (b - a) * k / 4) for k in range(5)]
        if not (all(min(abs(x.X() - u0), abs(x.X() - u1)) < 1e-6 for x in q) or all(min(abs(x.Y() - v0), abs(x.Y() - v1)) < 1e-6 * max(1, abs(v0)) for x in q)): return None
    O = _xyz(ax.Location()); D = _xyz(ax.Direction()); mid = (v0 + v1) / 2; w = _sub(_xyz(S.Value(u0, mid)), O); ur = _sub(w, _mul(D, _dot(w, D)))
    if _len(ur) < 1e-9: return None
    ur = _unit(ur); to = lambda q: (_dot(_sub(q, O), ur), _dot(_sub(q, O), D)); back = lambda q: _add(O, _add(_mul(ur, q[0]), _mul(D, q[1])))
    A, B, M = [to(_xyz(S.Value(u0, v))) for v in (v0, v1, mid)]
    def nn(v):
        q = _out_normal(f, S, u0, min(max(v, v0 + 1e-7 * (v1 - v0)), v1 - 1e-7 * (v1 - v0))); return q and (_dot(q, ur), _dot(q, D))
    na, nb, nm = nn(v0), nn(v1), nn(mid)
    if not (na and nb and nm): return None
    off = lambda q, k: (q[0] - k[0] * t, q[1] - k[1] * t); A2, B2, M2 = off(A, na), off(B, nb), off(M, nm)
    if T == GeomAbs_Cone:  # a drill point: its offset runs on to the axis, so the tip is covered
        run = lambda q, o: (0.0, q[1] + (o[1] - q[1]) * (q[0] / (q[0] - o[0])))
        if A[0] < 1e-7 and A2[0] > 1e-7: A2 = run(A2, B2)
        if B[0] < 1e-7 and B2[0] > 1e-7: B2 = run(B2, A2)
    if T in (GeomAbs_Cylinder, GeomAbs_Cone):
        cl = _clip_axis([A, B, B2, A2], lambda q: q[0], lambda a, b, k: (0.0, a[1] + (b[1] - a[1]) * k)); cl = [(max(q[0], 0.0), q[1]) for q in cl]
        cl = [q for i, q in enumerate(cl) if math.dist(q, cl[i - 1]) > 1e-7]; fc = _poly_face([back(q) for q in cl])
    else:
        cen = (0.0, _dot(_sub(_xyz(S.Sphere().Location()), O), D)) if T == GeomAbs_Sphere else (S.Torus().MajorRadius(), _dot(_sub(_xyz(S.Torus().Location()), O), D))
        rad = math.dist(M, cen); outward = (M[0] - cen[0]) * nm[0] + (M[1] - cen[1]) * nm[1] > 0; mw = BRepBuilderAPI_MakeWire()
        if T == GeomAbs_Torus and not outward and min(A2[0], B2[0], M2[0]) < -1e-9: return None
        def line(a, b):
            if math.dist(a, b) > 1e-7: mw.Add(BRepBuilderAPI_MakeEdge(P(back(a)), P(back(b))).Edge())
        def arc(a, m, b): mw.Add(BRepBuilderAPI_MakeEdge(GC_MakeArcOfCircle(P(back(a)), P(back(m)), P(back(b))).Value()).Edge())
        arc(A, M, B)
        if outward and rad <= t + 1e-6: line(B, cen); line(cen, A)  # past the round's own centre nothing is left
        else: line(B, B2); arc(B2, M2, A2); line(A2, A)
        fc = BRepBuilderAPI_MakeFace(mw.Wire(), True).Face()
    if u1 - u0 > 2 * math.pi - 1e-7: return _right_way(BRepPrimAPI_MakeRevol(fc, ax).Shape())
    h = _xyz(S.Value((u0 + u1) / 2, mid)); hn = _out_normal(f, S, (u0 + u1) / 2, mid); deep = 1e-2 if T in (GeomAbs_Cylinder, GeomAbs_Cone) else min(1e-2, rad / 2)
    v = BRepBuilderAPI_MakeVertex(P(_add(h, _mul(hn, -min(t / 2, deep))))).Vertex()  # a point just under the face: the turn goes its way
    for sg in (1, -1):
        g = BRepPrimAPI_MakeRevol(fc, gp_Ax1(ax.Location(), gp_Dir(*_mul(D, sg))), u1 - u0).Shape()
        if gap(v, g) < 1e-7: return _right_way(g)
    return None


def _slab(f, t, turned=True):
    """The layer t thick under a face."""
    from OCP.BRep import BRep_Builder
    from OCP.BRepAdaptor import BRepAdaptor_Surface
    from OCP.BRepOffsetAPI import BRepOffsetAPI_MakeThickSolid
    from OCP.BRepPrimAPI import BRepPrimAPI_MakePrism
    from OCP.BRepTools import BRepTools
    from OCP.GeomAbs import GeomAbs_Plane, GeomAbs_Cylinder, GeomAbs_Cone, GeomAbs_Torus, GeomAbs_Sphere
    from OCP.TopoDS import TopoDS_Shell
    from OCP.gp import gp_Vec
    S = BRepAdaptor_Surface(f, True); T = S.GetType(); u0, u1, v0, v1 = BRepTools.UVBounds_s(f); um, vm = (u0 + u1) / 2, (v0 + v1) / 2; n = _out_normal(f, S, um, vm)
    if T == GeomAbs_Plane: return BRepPrimAPI_MakePrism(f, gp_Vec(*_mul(n, -t))).Shape()
    if turned and T in (GeomAbs_Cylinder, GeomAbs_Cone, GeomAbs_Torus, GeomAbs_Sphere):
        try: g = _round_slab(f, S, T, t)
        except Exception: g = None
        if g is not None and _valid(g): return g
    t2 = t; m = _xyz(S.Value(um, vm)); r = None  # a round no bigger than the wall: only as deep as its own centre
    if T == GeomAbs_Cylinder: X = S.Cylinder(); d = _xyz(X.Axis().Direction()); w = _sub(m, _xyz(X.Location())); w = _sub(w, _mul(d, _dot(w, d))); r = X.Radius()
    elif T == GeomAbs_Sphere: w = _sub(m, _xyz(S.Sphere().Location())); r = S.Sphere().Radius()
    elif T == GeomAbs_Torus:
        X = S.Torus(); o = _xyz(X.Location()); d = _xyz(X.Axis().Direction()); w = _sub(m, o); w = _sub(w, _mul(d, _dot(w, d))); w = _sub(m, _add(o, _mul(_unit(w), X.MajorRadius()))); r = X.MinorRadius()
    if r is not None and n and r <= t + 1e-6 and _dot(w, n) > 0: t2 = r * (1 - 1e-3)
    b = BRep_Builder(); sh = TopoDS_Shell(); b.MakeShell(sh); b.Add(sh, f); mk = BRepOffsetAPI_MakeThickSolid(); mk.MakeThickSolidBySimple(sh, -t2)
    return _right_way(_solid_of(mk.Shape())) if mk.IsDone() else None


def _edge_normal(f, e, w):
    from OCP.BRepAdaptor import BRepAdaptor_Curve2d, BRepAdaptor_Surface
    q = BRepAdaptor_Curve2d(e, f).Value(w); return _out_normal(f, BRepAdaptor_Surface(f, True), q.X(), q.Y())


def _corner_piece(F, two, t, open_):
    """The piece between the slabs of two faces at their edge: a solid, 'tube' (a rod of radius t along the edge) or None (nothing needed)."""
    from OCP.BRepAdaptor import BRepAdaptor_Curve
    from OCP.BRepPrimAPI import BRepPrimAPI_MakePrism, BRepPrimAPI_MakeRevol
    from OCP.GeomAbs import GeomAbs_Line, GeomAbs_Circle
    from OCP.TopAbs import TopAbs_REVERSED
    from OCP.gp import gp_Vec
    (i, ei), (j, ej) = two
    if i == j or BRep_Tool.Degenerated_s(ei): return None
    c = BRepAdaptor_Curve(ei); a, b = c.FirstParameter(), c.LastParameter(); w = (a + b) / 2; p = gp_Pnt(); d = gp_Vec(); c.D1(w, p, d); p = _xyz(p); d = _unit(_xyz(d))
    if ei.Orientation() == TopAbs_REVERSED: d = _mul(d, -1)
    n1, n2 = _edge_normal(F[i], ei, w), _edge_normal(F[j], ej, w)
    if not n1 or not n2 or (i in open_ and j in open_): return None
    ang = math.atan2(_dot(_cross(n1, n2), d), _dot(n1, n2)); x = _dot(n1, n2)  # above 0: an outside corner
    if i in open_ or j in open_:
        if i in open_: n1, n2 = n2, n1
        if ang >= math.pi / 2 - 1e-6 or abs(ang) < 1e-3 or abs(ang) >= math.pi / 2 - 1e-6: return None
        q = _add(p, _add(_mul(n1, -t / (1 - x * x)), _mul(n2, t * x / (1 - x * x)))); poly = [p, _add(p, _mul(n1, -t)), q]  # the wall leans out: carried up to the open face
    else:
        if abs(ang) > math.pi - 2e-3: return 'tube'
        if ang > -1e-3: return None
        if x < -0.999: return 'tube'
        q = _add(p, _mul(_add(n1, n2), -t / (1 + x)))
        if _len(_sub(q, p)) > 3 * t: return 'tube'
        poly = [p, _add(p, _mul(n1, -t)), q, _add(p, _mul(n2, -t))]
    T = c.GetType()
    if T == GeomAbs_Line:
        L0 = _sub(_xyz(c.Value(a)), p); return BRepPrimAPI_MakePrism(_poly_face([_add(q, L0) for q in poly]), gp_Vec(*_sub(_xyz(c.Value(b)), _xyz(c.Value(a))))).Shape()
    if T == GeomAbs_Circle:
        ax = c.Circle().Axis(); D = _xyz(ax.Direction()); O = _xyz(ax.Location()); ur = _unit(_sub(p, O))
        if all(abs(_dot(n, _cross(D, ur))) < 1e-6 for n in (n1, n2)):
            poly = _clip_axis(poly, lambda q: _dot(_sub(q, O), ur), lambda a, b, k: _add(a, _mul(_sub(b, a), k))); poly = [q for k, q in enumerate(poly) if _len(_sub(q, poly[k - 1])) > 1e-7]
            if len(poly) < 3: return None
            if b - a >= 2 * math.pi - 1e-9: return _right_way(BRepPrimAPI_MakeRevol(_poly_face(poly), ax).Shape())
            g = gp_Trsf(); g.SetRotation(ax, a - w); return _right_way(BRepPrimAPI_MakeRevol(_poly_face(poly).Moved(TopLoc_Location(g)), ax, b - a).Shape())
    return 'tube'


def _tube(e, t):
    from OCP.BRepAdaptor import BRepAdaptor_Curve
    from OCP.BRepBuilderAPI import BRepBuilderAPI_MakeWire, BRepBuilderAPI_MakeEdge, BRepBuilderAPI_MakeFace
    from OCP.BRepOffsetAPI import BRepOffsetAPI_MakePipe
    from OCP.gp import gp_Vec, gp_Ax2, gp_Dir, gp_Circ
    c = BRepAdaptor_Curve(e); p = gp_Pnt(); d = gp_Vec(); c.D1(c.FirstParameter(), p, d); ring = BRepBuilderAPI_MakeEdge(gp_Circ(gp_Ax2(p, gp_Dir(d)), t)).Edge()
    return BRepOffsetAPI_MakePipe(BRepBuilderAPI_MakeWire(e).Wire(), BRepBuilderAPI_MakeFace(BRepBuilderAPI_MakeWire(ring).Wire(), True).Face()).Shape()


def _corner_boxes(F, E, inward, t, open_):
    """At a point where three or more inward edges meet: the box between the three slabs, or a ball."""
    from OCP.BRepAdaptor import BRepAdaptor_Curve
    from OCP.BRepBuilderAPI import BRepBuilderAPI_Sewing, BRepBuilderAPI_MakeSolid
    from OCP.BRepPrimAPI import BRepPrimAPI_MakeSphere
    V = {}; out = []
    for k in inward:
        for v in each(E[k][0][1], TopAbs_VERTEX): V.setdefault(_key(v), [v, set()])[1].add(k)
    for v, ks in V.values():
        if len(ks) < 3: continue
        p = _xyz(BRep_Tool.Pnt_s(TopoDS.Vertex(v))); ns = []; ks = sorted(ks)
        for i in sorted({i for k in ks for i, _ in E[k]} - open_):
            e = next(e for k in ks for j, e in E[k] if j == i); c = BRepAdaptor_Curve(e)
            n = _edge_normal(F[i], e, min((c.FirstParameter(), c.LastParameter()), key=lambda w: _len(_sub(_xyz(c.Value(w)), p))))
            if n and not any(_len(_sub(n, q)) < 1e-6 for q in ns): ns.append(n)
        if len(ns) == 3 and abs(_dot(ns[0], _cross(ns[1], ns[2]))) > .05 and min(_dot(ns[0], ns[1]), _dot(ns[1], ns[2]), _dot(ns[2], ns[0])) > -0.999:
            a, b, c = ns; X = _mul(_add(_add(_cross(b, c), _cross(c, a)), _cross(a, b)), -t / _dot(a, _cross(b, c))); X = _add(p, X); g = lambda x, y: _add(p, _mul(_add(x, y), -t / (1 + _dot(x, y))))
            pa, pb, pc = [_add(p, _mul(n, -t)) for n in ns]; ab, bc, ca = g(a, b), g(b, c), g(c, a)
            try:
                s = BRepBuilderAPI_Sewing(1e-6)
                for q in ((p, pa, ab, pb), (p, pb, bc, pc), (p, pc, ca, pa), (X, ab, pa, ca), (X, bc, pb, ab), (X, ca, pc, bc)): s.Add(_poly_face(q))
                s.Perform(); so = _right_way(BRepBuilderAPI_MakeSolid(TopoDS.Shell(s.SewedShape())).Solid())
                if _valid(so): out.append(so); continue
            except Exception: pass
        out.append(BRepPrimAPI_MakeSphere(P(p), t).Shape())
    return out


def _own_turn(X):
    """Two halves of a round face on one surface share an edge that then has a single place on it, a full turn off for one of them: each such face, and any round one that is not sound, gets its own copy
    of the surface and its edges their right place. The shape does not change. Returns (shape, [(old face, new)])."""
    from OCP.BRep import BRep_Builder
    from OCP.BRepAdaptor import BRepAdaptor_Surface
    from OCP.BRepTools import BRepTools_ReShape
    from OCP.TopAbs import TopAbs_FORWARD, TopAbs_REVERSED, TopAbs_WIRE
    from OCP.TopExp import TopExp
    from OCP.TopoDS import TopoDS_Face, TopoDS_Wire
    from OCP.gp import gp_Vec2d
    by = {}; faces = faces_of(X); b = BRep_Builder(); rs = BRepTools_ReShape(); made = []
    for f in faces: by.setdefault(hash(BRep_Tool.Surface_s(f, TopLoc_Location())), []).append(f)
    for f0 in (f for L in by.values() for f in L if len(L) > 1 or not _valid(f)):
        f = TopoDS.Face(f0.Oriented(TopAbs_FORWARD)); S = BRepAdaptor_Surface(f, False)
        if not S.IsUPeriodic(): continue
        per = [S.UPeriod(), S.VPeriod() if S.IsVPeriodic() else 0]; L = TopLoc_Location(); g = BRep_Tool.Surface_s(f, L).Copy(); nf = TopoDS_Face(); b.MakeFace(nf, g, L, BRep_Tool.Tolerance_s(f)); good = True
        def ends(e):
            c = BRep_Tool.CurveOnSurface_s(e, f, 0.0, 0.0); a, z = BRep_Tool.Range_s(e, f); p, q = c.Value(a), c.Value(z); p, q = (p.X(), p.Y()), (q.X(), q.Y()); return (c, q, p) if e.Orientation() == TopAbs_REVERSED else (c, p, q)
        for w in each(f, TopAbs_WIRE):
            es = [TopoDS.Edge(e) for e in each(w, TopAbs_EDGE)]; e = es.pop(0); c, _, end = ends(e); placed = [(e, c, (0.0, 0.0))]
            while es:
                last = TopExp.LastVertex_s(placed[-1][0], True); best = None
                for i, e in enumerate(es):
                    if not TopExp.FirstVertex_s(e, True).IsSame(last): continue
                    c, p, q = ends(e); s = [round((end[k] - p[k]) / per[k]) * per[k] if per[k] else 0.0 for k in (0, 1)]; miss = (round(math.hypot(end[0] - p[0] - s[0], end[1] - p[1] - s[1]), 5), abs(s[0]) + abs(s[1]))
                    if best is None or miss < best[0]: best = (miss, i, c, s, q)
                if best is None: good = False; break
                _, i, c, s, q = best; placed.append((es.pop(i), c, s)); end = (q[0] + s[0], q[1] + s[1])
            if not good: break
            nw = TopoDS_Wire(); b.MakeWire(nw); done = []
            for e, c, s in placed:
                c2 = c.Copy(); c2.Translate(gp_Vec2d(*s)); twin = next((d for d in done if d[0].IsSame(e)), None); tol = BRep_Tool.Tolerance_s(e)
                if twin: b.UpdateEdge(e, *((twin[1], c2) if twin[0].Orientation() == TopAbs_FORWARD else (c2, twin[1])), g, L, tol)
                else: b.UpdateEdge(e, c2, g, L, tol)
                a, z = BRep_Tool.Range_s(e, f); b.Range(e, g, L, a, z); done.append((e, c2)); b.Add(nw, e)
            nw.Closed(True); b.Add(nf, nw.Oriented(w.Orientation()))
        if good: rs.Replace(f, nf); made.append((f0, TopoDS.Face(nf.Oriented(f0.Orientation()))))
    return (rs.Apply(X) if made else X), made


def _healed(X):
    try:
        Y, made = _own_turn(X)
        if made and _valid(Y): return Y, made
    except Exception: pass
    return X, []


def _cut_all(A, tools, fuzzy=0):
    la = TopTools_ListOfShape(); la.Append(A); lb = TopTools_ListOfShape()
    for x in tools: lb.Append(x)
    mk = BRepAlgoAPI_Cut(); mk.SetArguments(la); mk.SetTools(lb); mk.SetNonDestructive(True); mk.SetRunParallel(False)  # one core: on several the result was not always the same
    if fuzzy: mk.SetFuzzyValue(fuzzy)
    try: mk.Build(Message_ProgressRange())
    except Exception: return None
    return mk if mk.IsDone() and not mk.Shape().IsNull() else None


def _thread(s): return volume_of(s) <= max(1e-6, 2e-3 * area_of(s))  # one of the threads left in the middle of a round as thin as the wall, or a crumb


def _cut_steps(shape, T, step, V):
    """The solids left of shape less all tools, step at a time, or None. A cut only takes away: one that leaves a piece inside out would add the next tools to it instead, twice as many pieces every time
    (a cable chain part: no end after 639 s on the PC, and the browser engine's 4 GB full), so it is given up there."""
    so = [shape]
    for k in range(0, len(T), step):
        nx = []
        for s in so:
            mk = _cut_all(s, T[k:k + step])
            if mk is None: return None
            nx += each(mk.Shape(), TopAbs_SOLID)
        so = [s for s in nx if abs(volume_of(s)) > max(1e-6, 2e-3 * area_of(s))]; v = [volume_of(s) for s in so]
        if any(x < 0 for x in v) or sum(v) > V * (1 + 1e-6): return None
        V = sum(v)
    return so


def _hollow_clear(kept, open_, cav, t):
    """Whether the hollow keeps t from every kept face (where it meets the open face's own rim it may touch)."""
    from OCP.BRepExtrema import BRepExtrema_DistShapeShape
    from OCP.TopoDS import TopoDS_Builder, TopoDS_Compound
    b = TopoDS_Builder(); H = TopoDS_Compound(); b.MakeCompound(H)
    for c in cav:
        for f in faces_of(c): b.Add(H, f)
    for f in kept:
        d = BRepExtrema_DistShapeShape(H, f)
        if d.Value() >= t - 1.1e-3: continue
        if any(all(gap(BRepBuilderAPI_MakeVertex(d.PointOnShape2(q)).Vertex(), o) > 1e-6 for o in open_) for q in range(1, d.NbSolution() + 1)): return False
    return True


def shell_parts(B, removed, t):
    """kernel.js shellParts: the slabs and corner pieces of an inward shell, and the open faces' places."""
    rm = set(removed); F = [f for f, _ in B['faces']]; open_ = {k for k, (_, i) in enumerate(B['faces']) if i in rm}
    E = {}
    for i, f in enumerate(F):
        for e in each(f, TopAbs_EDGE): E.setdefault(_key(e), []).append((i, TopoDS.Edge(e)))
    E = [x for x in E.values()]; inward = []; rest = []
    for k, two in enumerate(E):
        if len(two) != 2: continue
        g = _corner_piece(F, two, t, open_)
        if g is None: continue
        if not any(i in open_ for i, _ in two): inward.append(k)
        rest.append(_tube(two[0][1], t) if g == 'tube' else g)
    rest += _corner_boxes(F, E, inward, t, open_); slabs = [_slab(f, t) for i, f in enumerate(F) if i not in open_]
    if any(s is None for s in slabs): raise ExactFailed('the exact shell failed')
    return slabs + rest, open_


def shell_pieces(B, parts, t, inner):
    """kernel.js shellPieces: an inward shell put together from one slab per kept face."""
    T, open_ = parts; F = [f for f, _ in B['faces']]; ids = [i for _, i in B['faces']]; shape = B['shape']; V = volume_of(shape)
    kept = [f for i, f in enumerate(F) if i not in open_]; opened = [F[i] for i in sorted(open_)]; why = 'failed'
    for step in (0, 8):  # all pieces at once; else eight at a time, which gets past pieces the kernel cannot take together
        so = None
        if not step:
            for fuzzy in (0, 1e-5, 1e-4):
                mk = _cut_all(shape, T, fuzzy); L = mk and list(each(mk.Shape(), TopAbs_SOLID))
                if L is not None and all(_valid(s) for s in L): so = L; break
        else: so = _cut_steps(shape, T, step, V)
        if so is None: continue
        so = [s for s in so if not _thread(s)]
        if not so: raise ExactFailed('the exact shell came out wrong')
        so = [_healed(s)[0] for s in so]; vc = sum(volume_of(s) for s in so)
        if not _hollow_clear(kept, opened, so, t): why = 'came out wrong'; continue
        one = []
        for s in so: u = ShapeUpgrade_UnifySameDomain(BRepBuilderAPI_Copy(s).Shape(), True, True, False); u.Build(); one.append(_healed(u.Shape())[0])
        for cav, fuzzy in ((one, 0), (so, 0), (so, 1e-5), (one, 1e-5), (so, 1e-4)):
            mk = _cut_all(shape, cav, fuzzy)
            if mk is None: continue
            for R, made in (_healed(mk.Shape()), (mk.Shape(), [])):
                if _valid(R) and abs(V - volume_of(R) - vc) < 1e-5 * V: return _name_pieces(B, mk, R, made, kept, [i for k, i in enumerate(ids) if k not in open_], opened, [ids[i] for i in sorted(open_)], t, inner)
        why = 'came out invalid'
    raise ExactFailed('the exact shell ' + why)


def _name_pieces(B, mk, R, made, kept, kept_ids, opened, open_ids, t, inner):
    """Each face named: the part's own keep theirs, the open face's rest is its rim, the others are the wall behind the face they lie t from."""
    pairs = carry(mk, [(f, i) for f, i in zip(kept, kept_ids)] + [(f, inner[i] + 1) for f, i in zip(opened, open_ids)], mk.Shape())
    for f, n in made:
        i = next((i for g, i in pairs if g.IsSame(f)), 0); pairs.append((n, i))
    find = name_lookup([x for x in pairs if x[1]]); faces = []
    for f in faces_of(R):
        i = find(f, 0)
        if not i:
            q = inside_point(f)
            if q: v = BRepBuilderAPI_MakeVertex(P(q)).Vertex(); i = inner[kept_ids[min((round(abs(gap(v, g) - t), 6), k) for k, g in enumerate(kept))[1]]]
        faces.append((f, i))
    return {'shape': R, 'faces': faces}


def _solid_of(g):
    from OCP.TopAbs import TopAbs_SHELL
    from OCP.TopoDS import TopoDS_Builder, TopoDS_Solid
    if g.ShapeType() == TopAbs_SHELL: b = TopoDS_Builder(); so = TopoDS_Solid(); b.MakeSolid(so); b.Add(so, g); g = so
    return g


def grown_box(B, t):
    """kernel.js grownBox: the part's box grown by t all round."""
    lo, hi = box_exact(B); return (hi[0] - lo[0] + 2 * t) * (hi[1] - lo[1] + 2 * t) * (hi[2] - lo[2] + 2 * t) * (1 + 1e-6)


def hollow_exact(B, t, outward, inner):
    """kernel.js hollowExact: Shell with no face open, as the part's surface offset then cut."""
    from OCP.BRepOffsetAPI import BRepOffsetAPI_MakeOffsetShape
    from OCP.GeomAbs import GeomAbs_JoinType
    skin, _ = _offset_args(); vb = volume_of(B['shape']); O = None; vo = 0
    for join in (GeomAbs_JoinType.GeomAbs_Intersection, GeomAbs_JoinType.GeomAbs_Arc):  # sharp corners first; rounded where they cannot be made
        mo = BRepOffsetAPI_MakeOffsetShape()
        try: mo.PerformByJoin(B['shape'], t if outward else -t, 1e-6, skin, False, False, join, False, Message_ProgressRange())
        except Exception: continue
        if not mo.IsDone(): continue
        g = _solid_of(mo.Shape())
        made = [(m, inner[i]) for f, i in B['faces'] for m in list_of(mo.Modified(f)) + list_of(mo.Generated(f))]
        C = {'shape': g, 'faces': [(face, next((i for m, i in made if m.IsSame(face)), 0)) for face in faces_of(g)]}; v = volume_of(g)
        if is_valid(C) and v > 0 and ((vb < v <= grown_box(B, t)) if outward else v < vb): O, vo = C, v; break
    if O is None: raise ExactFailed('the exact shell came out wrong')
    A, T = (O, B) if outward else (B, O); mk = run_boolean('cut', A['shape'], T['shape'])
    if not mk: raise ExactFailed('the exact shell failed')
    shape = mk.Shape(); X = {'shape': shape, 'faces': carry(mk, list(A['faces']) + list(T['faces']), shape)}; v = volume_of(shape); want = abs(vo - vb)
    if not is_valid(X) or not (v > 0) or abs(v - want) > want * 1e-3: raise ExactFailed('the exact shell came out wrong')
    return X


def turned_outline(segs, t):
    """kernel.js turnedOutline: the [r, z] outline of a turned solid moved out by t with sharp corners: (pts, ids, volume of the solid itself) or None."""
    near = lambda p, q: math.hypot(p[0] - q[0], p[1] - q[1]) < 1e-5
    left = list(segs); i0 = next((i for i, s in enumerate(left) if s[0][0] == 0 or s[1][0] == 0), None)
    if i0 is None: return None
    s = left.pop(i0); chain = [s if s[0][0] == 0 else (s[1], s[0], s[2])]
    while left:
        e = chain[-1][1]; i = next((i for i, q in enumerate(left) if near(q[0], e) or near(q[1], e)), None)
        if i is None: return None
        s = left.pop(i); chain.append(s if near(s[0], e) else (s[1], s[0], s[2]))
    if chain[-1][1][0] != 0: return None
    V = sum(math.pi * (a[0] * a[0] + a[0] * b[0] + b[0] * b[0]) * (b[1] - a[1]) / 3 for a, b, _ in chain); side = (V > 0) - (V < 0)
    lines = []
    for a, b, i in chain:
        l = math.hypot(b[0] - a[0], b[1] - a[1])
        if l < 1e-9: return None
        d = ((b[0] - a[0]) / l, (b[1] - a[1]) / l); n = (side * d[1], -side * d[0])
        if lines and abs(lines[-1][1][0] * d[1] - lines[-1][1][1] * d[0]) < 1e-9:
            if lines[-1][1][0] * d[0] + lines[-1][1][1] * d[1] < 0: return None
            continue
        lines.append(((a[0] + n[0] * t, a[1] + n[1] * t), d, i))
    on_axis = lambda L: None if abs(L[1][0]) < 1e-9 else (0.0, L[0][1] - L[1][1] * L[0][0] / L[1][0])
    def meet(L, M):
        (p, d, _), (q, e, _) = L, M; k = d[0] * e[1] - d[1] * e[0]; s1 = ((q[0] - p[0]) * e[1] - (q[1] - p[1]) * e[0]) / k
        return (p[0] + d[0] * s1, p[1] + d[1] * s1)
    pts = [on_axis(lines[0])] + [meet(lines[i], lines[i + 1]) for i in range(len(lines) - 1)] + [on_axis(lines[-1])]
    if any(p is None or p[0] < -1e-9 for p in pts): return None
    if any((pts[i + 1][0] - pts[i][0]) * L[1][0] + (pts[i + 1][1] - pts[i][1]) * L[1][1] < 1e-6 for i, L in enumerate(lines)): return None
    return pts, [L[2] for L in lines], abs(V)


def grow_turned(T, t, inner):
    """kernel.js growTurned: a solid turned about one axis (a drilled hole's tool) grown by t from its outline; the kernel's own offset of a pointed cone is nonsense. None when it is not such a solid."""
    from OCP.BRepAdaptor import BRepAdaptor_Surface
    from OCP.GeomAbs import GeomAbs_Cylinder
    from OCP.TopAbs import TopAbs_VERTEX
    O = D = None
    for f, _ in T['faces']:
        S = BRepAdaptor_Surface(f, True)
        if S.GetType() == GeomAbs_Cylinder: A = S.Cylinder().Axis(); o = A.Location(); d = A.Direction(); O = [o.X(), o.Y(), o.Z()]; D = [d.X(), d.Y(), d.Z()]; break
    if O is None: return None
    segs = []
    for f, i in T['faces']:
        L = []
        for x in each(f, TopAbs_VERTEX):
            p = BRep_Tool.Pnt_s(TopoDS.Vertex(x)); q = _sub([p.X(), p.Y(), p.Z()], O); z = _dot(q, D); w = _sub(q, _mul(D, z)); r = math.sqrt(_dot(w, w))
            if not any(math.hypot(a - r, b - z) < 1e-6 for a, b in L): L.append((0.0 if r < 1e-6 else r, z))
        if len(L) == 1: L.insert(0, (0.0, L[0][1]))
        if len(L) != 2: return None
        segs.append((L[0], L[1], i))
    out = turned_outline(segs, t)
    if not out or abs(out[2] - volume_of(T['shape'])) > 1e-5 * out[2]: return None
    pts, ids, _ = out; e = [1, 0, 0] if abs(D[0]) < 0.9 else [0, 1, 0]
    u = [e[1] * D[2] - e[2] * D[1], e[2] * D[0] - e[0] * D[2], e[0] * D[1] - e[1] * D[0]]; l = math.sqrt(_dot(u, u)); u = _mul(u, 1 / l)
    at = lambda p: [O[k] + D[k] * p[1] + u[k] * p[0] for k in range(3)]
    loop = [{'kind': 'line', 'a': at(pts[i]), 'b': at(pts[i + 1]), 'ent': i} for i in range(len(pts) - 1)] + [{'kind': 'line', 'a': at(pts[-1]), 'b': at(pts[0]), 'ent': 900}]
    G = revolve_run({'regions': [[loop]], 'A': O, 'D': D, 'sweep': 2 * math.pi, 'uid': 1})
    name = lambda i: inner[ids[i - 4112]] if 0 <= i - 4112 < len(ids) and ids[i - 4112] else 0
    return {'shape': G['shape'], 'faces': [(f, name(i)) for f, i in G['faces']]}


def shell_recut(S0, removed, t, inner, tools, S):
    """kernel.js shellRecut: shell the part before its last cuts, add a wall round each cutting tool, cut the tools out again."""
    from OCP.BRepOffsetAPI import BRepOffsetAPI_MakeOffsetShape
    from OCP.TopAbs import TopAbs_SHELL
    from OCP.TopoDS import TopoDS_Builder, TopoDS_Solid
    skin, join = _offset_args()
    def op(A, Bx, kind):
        mk = run_boolean(kind, A['shape'], Bx['shape'])
        if not mk: raise ExactFailed('the shell round the cuts failed')
        inputs = list(A['faces']) + list(Bx['faces']); X = unify({'shape': mk.Shape(), 'faces': carry(mk, inputs, mk.Shape())}, inputs)
        if not is_valid(X): raise ExactFailed('the shell round the cuts came out invalid')
        return X
    R = shell_exact(S0, removed, t, False, inner); W = None; v0 = volume_of(R['shape']); lo = hi = v0
    for T in tools:
        mo = BRepOffsetAPI_MakeOffsetShape(); mo.PerformByJoin(T['shape'], t, 1e-6, skin, False, False, join, False, Message_ProgressRange())
        if not mo.IsDone(): raise ExactFailed('the cut tool could not be grown')
        g = mo.Shape()
        if g.ShapeType() == TopAbs_SHELL: b = TopoDS_Builder(); so = TopoDS_Solid(); b.MakeSolid(so); b.Add(so, g); g = so
        fs = [(m, inner[i]) for f, i in T['faces'] for m in list_of(mo.Modified(f)) + list_of(mo.Generated(f))]
        O = {'shape': g, 'faces': [(face, next((i for m, i in fs if m.IsSame(face)), 0)) for face in faces_of(g)]}
        span = lambda s: (lambda b: math.sqrt(sum((b[k + 3] - b[k]) ** 2 for k in range(3))))(box_nums(s))
        grown = lambda Q: span(Q['shape']) < span(T['shape']) + 40 * t and is_valid(Q) and volume_of(Q['shape']) > volume_of(T['shape'])
        if not grown(O): O = grow_turned(T, t, inner) or O
        if not grown(O): raise ExactFailed('the grown cut tool is not valid')
        mk = run_boolean('common', O['shape'], S0['shape'])
        if not mk: raise ExactFailed('the wall round a cut failed')
        cs = mk.Shape(); C = {'shape': cs, 'faces': carry(mk, list(O['faces']) + list(S0['faces']), cs)}
        if not (volume_of(cs) > 0): continue
        lo -= volume_of(T['shape']); hi += volume_of(cs); W = op(W, C, 'fuse') if W else C
    if W: R = op(R, W, 'fuse')
    for T in tools: R = op(R, T, 'cut')
    v = volume_of(R['shape'])
    if not is_valid(R) or not (v > 0) or v >= volume_of(S['shape']) * (1 - 1e-4) or v < lo - v0 * 0.01 or v > hi + v0 * 0.01: raise ExactFailed('the shell round the cuts came out wrong')
    return R


SOLID_CALLS['shellExact'] = lambda S, a: shell_exact(S[0], a[0], a[1], bool(a[2]), {int(k): v for k, v in a[3]})
SOLID_CALLS['shellRecut'] = lambda S, a: shell_recut(S[0], a[0], a[1], {int(k): v for k, v in a[2]}, S[2:], S[1])


# ---------- Interference Detection (kernel.js commonSolid; performance plan 3.3 step 1) ----------
def common_solid(A, B):
    """kernel.js commonSolid: the volume two solids share, as a solid whose faces are all named 1 (it is shown as one face).
    No shared volume raises 'no common volume' (the app reads it as none); a failed common raises as any failure."""
    mk = run_boolean('common', A['shape'], B['shape'])
    if not mk: raise ExactFailed('the exact common failed')
    shape = mk.Shape()
    if not (volume_of(shape) >= 1e-9): raise ExactFailed('no common volume')
    return {'shape': shape, 'faces': [(f, 1) for f in faces_of(shape)]}


SOLID_CALLS['commonSolid'] = lambda S, a: common_solid(S[0], S[1])


# ---------- drawing views: hidden line removal (kernel.js projectExact; performance plan 3.4 step 1) ----------
DEG = 180 / math.pi


def _curve2(e):
    """kernel.js curve2: one projected edge (on the view's z = 0 plane) as a 2D line, circle or arc where it is one, else a polyline."""
    from OCP.BRepAdaptor import BRepAdaptor_Curve
    from OCP.GeomAbs import GeomAbs_Line, GeomAbs_Circle
    a = BRepAdaptor_Curve(e); t0, t1 = a.FirstParameter(), a.LastParameter(); ty = a.GetType()
    def at(t): q = a.Value(t); return [q.X(), q.Y()]
    if ty == GeomAbs_Line: return {'type': 'line', 'a': at(t0), 'b': at(t1)}
    if ty == GeomAbs_Circle:
        C = a.Circle(); o = C.Location(); c = [o.X(), o.Y()]; r = C.Radius()
        if abs(t1 - t0 - 2 * math.pi) < 1e-9: return {'type': 'circle', 'c': c, 'r': r}
        A, M, B = at(t0), at((t0 + t1) / 2), at(t1)
        def ang(p): return math.atan2(p[1] - c[1], p[0] - c[0]) * DEG
        a0, a1, am = ang(A), ang(B), ang(M)
        def inside(x, lo, hi): return ((x - lo) % 360 + 360) % 360 <= ((hi - lo) % 360 + 360) % 360
        if not inside(am, a0, a1): a0, a1 = a1, a0  # arcs are counter-clockwise from a0 to a1
        return {'type': 'arc', 'c': c, 'r': r, 'a0': a0, 'a1': a1}
    n = max(8, min(96, math.ceil(abs(t1 - t0) * 24))); pts = [at(t0 + (t1 - t0) * i / n) for i in range(n + 1)]
    L = sum(math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]) for i in range(1, len(pts)))
    if L < 1e-7: return None  # an edge seen end on
    closed = math.hypot(pts[0][0] - pts[-1][0], pts[0][1] - pts[-1][1]) < 1e-7
    if closed: pts.pop()
    return {'type': 'poly', 'pts': pts, 'closed': closed}


def project_exact(Bs, n, x):
    """kernel.js projectExact: the solids seen along a view (n towards the viewer, x the view's right), hidden lines removed:
    { visible, hidden, tangent } 2D curves in the view's own frame."""
    from OCP.HLRBRep import HLRBRep_Algo, HLRBRep_HLRToShape
    from OCP.HLRAlgo import HLRAlgo_Projector
    from OCP.gp import gp_Ax2, gp_Dir
    algo = HLRBRep_Algo()
    for B in Bs: algo.Add(B['shape'], 0)  # the bodies hide each other too
    algo.Projector(HLRAlgo_Projector(gp_Ax2(gp_Pnt(0, 0, 0), gp_Dir(n[0], n[1], n[2]), gp_Dir(x[0], x[1], x[2]))))
    algo.Update(); algo.Hide()
    H = HLRBRep_HLRToShape(algo); out = {'visible': [], 'hidden': [], 'tangent': []}
    def take(c, lst):
        if c is None or c.IsNull(): return
        for s in each(c, TopAbs_EDGE):
            try:
                k = _curve2(TopoDS.Edge(s))
                if k: lst.append(k)
            except Exception: pass  # a degenerate edge
    take(H.VCompound(), out['visible']); take(H.OutLineVCompound(), out['visible']); take(H.Rg1LineVCompound(), out['tangent'])
    take(H.HCompound(), out['hidden']); take(H.OutLineHCompound(), out['hidden'])
    return out


QUERIES['projectExact'] = lambda S, a: project_exact(S, a[0], a[1])


QUERIES['edgeCount'] = lambda S, a: len(edges_of(S[0]['shape']))  # kernel.js edgeCountExact (parity tests, plan 3.4.1)
