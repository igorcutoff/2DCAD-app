"""Replays the operations record.mjs saved (BREP files + cases.json) in native OpenCascade (OCP), phase 1.3 of
handover-notes/performance-plan.md: the same calls as src/geom/kernel.js (runBoolean, filletOnce), timed one core and with
OpenCascade's parallel mode, with the result's volume compared to today's engine (safeguard S1) and the BREP read time
(the cost of passing a solid, safeguard S4).

    ~/2DCADCAM-native/env/bin/python replay.py ~/2DCADCAM-native/cases/an intake manifold
"""
import json, os, sys, time

def peak_mb():
    """The process's peak memory in MB: ru_maxrss on the Mac (bytes) and Linux (KB); the peak working set on Windows."""
    if os.name == 'nt':
        import ctypes
        from ctypes import wintypes
        class PMC(ctypes.Structure):
            _fields_ = [('cb', wintypes.DWORD), ('PageFaultCount', wintypes.DWORD), ('PeakWorkingSetSize', ctypes.c_size_t), ('WorkingSetSize', ctypes.c_size_t),
                        ('QuotaPeakPagedPoolUsage', ctypes.c_size_t), ('QuotaPagedPoolUsage', ctypes.c_size_t), ('QuotaPeakNonPagedPoolUsage', ctypes.c_size_t),
                        ('QuotaNonPagedPoolUsage', ctypes.c_size_t), ('PagefileUsage', ctypes.c_size_t), ('PeakPagefileUsage', ctypes.c_size_t)]
        k32 = ctypes.WinDLL('kernel32'); psapi = ctypes.WinDLL('psapi')
        k32.GetCurrentProcess.restype = wintypes.HANDLE
        psapi.GetProcessMemoryInfo.argtypes = [wintypes.HANDLE, ctypes.POINTER(PMC), wintypes.DWORD]; psapi.GetProcessMemoryInfo.restype = wintypes.BOOL
        m = PMC(); m.cb = ctypes.sizeof(PMC)
        return m.PeakWorkingSetSize / 1048576 if psapi.GetProcessMemoryInfo(k32.GetCurrentProcess(), ctypes.byref(m), m.cb) else None
    import resource
    r = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
    return r / 1048576 if sys.platform == 'darwin' else r / 1024
from OCP.BRep import BRep_Builder
from OCP.BRepTools import BRepTools
from OCP.TopoDS import TopoDS_Shape, TopoDS
from OCP.collections import List_TopoDS_Shape as TopTools_ListOfShape
from OCP.BRepAlgoAPI import BRepAlgoAPI_Cut, BRepAlgoAPI_Fuse, BRepAlgoAPI_Common
from OCP.BRepFilletAPI import BRepFilletAPI_MakeFillet
from OCP.ChFi3d import ChFi3d_Rational
from OCP.BOPAlgo import BOPAlgo_GlueShift
from OCP.TopExp import TopExp_Explorer
from OCP.TopAbs import TopAbs_EDGE, TopAbs_SHAPE
from OCP.GProp import GProp_GProps
from OCP.BRepGProp import BRepGProp
from OCP.BRepCheck import BRepCheck_Analyzer
from OCP.Message import Message_ProgressRange

def read(path):
    s = TopoDS_Shape(); t0 = time.perf_counter(); BRepTools.Read_s(s, path, BRep_Builder(), Message_ProgressRange()); return s, (time.perf_counter() - t0) * 1000

def volume(s):
    p = GProp_GProps(); BRepGProp.VolumeProperties_s(s, p); return p.Mass()

def edges_of(s):
    out = []; ex = TopExp_Explorer(s, TopAbs_EDGE, TopAbs_SHAPE)
    while ex.More():
        e = ex.Current()
        if not any(x.IsSame(e) for x in out): out.append(e)
        ex.Next()
    return out

def boolean(op, a, b, fuzzy, glue, parallel):
    mk = BRepAlgoAPI_Fuse() if op == 'fuse' else BRepAlgoAPI_Common() if op == 'common' else BRepAlgoAPI_Cut()
    la = TopTools_ListOfShape(); la.Append(a); lb = TopTools_ListOfShape(); lb.Append(b)
    mk.SetArguments(la); mk.SetTools(lb); mk.SetNonDestructive(True); mk.SetRunParallel(parallel)
    if fuzzy: mk.SetFuzzyValue(fuzzy)
    if glue: mk.SetGlue(BOPAlgo_GlueShift)
    t0 = time.perf_counter(); mk.Build(Message_ProgressRange()); ms = (time.perf_counter() - t0) * 1000
    return (mk.Shape() if mk.IsDone() and not getattr(mk, 'HasErrors', lambda: False)() else None), ms

def fillet(a, idx, r):
    E = edges_of(a); mk = BRepFilletAPI_MakeFillet(a, ChFi3d_Rational)
    for i in idx: mk.Add(r, TopoDS.Edge(E[i]))
    t0 = time.perf_counter(); mk.Build(Message_ProgressRange()); ms = (time.perf_counter() - t0) * 1000
    return (mk.Shape() if mk.IsDone() else None), ms

def main(folder):
    meta = json.load(open(os.path.join(folder, 'cases.json'))); rows = []
    for c in meta['cases']:
        a, ra = read(os.path.join(folder, c['id'] + '_a.brep')); read_ms = ra
        if c['op'] == 'fillet':
            res, ms1 = fillet(a, c['edges'], c['r']); msP = None
        else:
            b, rb = read(os.path.join(folder, c['id'] + '_b.brep')); read_ms += rb
            res, ms1 = boolean(c['op'], a, b, c.get('fuzzy', 0), c.get('glue', False), False)
            _, msP = boolean(c['op'], a, b, c.get('fuzzy', 0), c.get('glue', False), True)
        v = volume(res) if res is not None else None; w = c.get('result_volume')
        same = (v is not None and w is not None and abs(v - w) <= 1e-6 * max(abs(w), 1) + 1e-6)
        rows.append(dict(id=c['id'], op=c['op'], feature=c['feature'], wasm_ms=c['wasm_ms'], native_ms=round(ms1, 1), native_parallel_ms=None if msP is None else round(msP, 1),
                         read_ms=round(read_ms, 1), wasm_write_ms=c.get('write_ms'), kb=round((c.get('a_bytes', 0) + c.get('b_bytes', 0)) / 1024), volume_wasm=w, volume_native=v, same_volume=same,
                         valid=bool(res is not None and BRepCheck_Analyzer(res).IsValid())))
    W = sum(r['wasm_ms'] for r in rows); N = sum(r['native_ms'] for r in rows); P = sum((r['native_parallel_ms'] if r['native_parallel_ms'] is not None else r['native_ms']) for r in rows)
    out = dict(part=meta['part'], cases=len(rows), wasm_ms=round(W), native_ms=round(N), native_parallel_ms=round(P), speedup=round(W / N, 2) if N else None, speedup_parallel=round(W / P, 2) if P else None,
               same_volume=sum(r['same_volume'] for r in rows), valid=sum(r['valid'] for r in rows), read_ms=round(sum(r['read_ms'] for r in rows)), wasm_write_ms=sum(r['wasm_write_ms'] or 0 for r in rows),
               peak_rss_mb=(round(peak_mb()) if peak_mb() is not None else None), rows=rows)
    json.dump(out, open(os.path.join(folder, 'replay.json'), 'w'), indent=1)
    print(f"{out['cases']} operations: today's engine {out['wasm_ms']} ms, native one core {out['native_ms']} ms (x{out['speedup']}), native parallel {out['native_parallel_ms']} ms (x{out['speedup_parallel']})")
    print(f"same volume {out['same_volume']}/{out['cases']}, valid {out['valid']}/{out['cases']}; BREP read {out['read_ms']} ms native, write {out['wasm_write_ms']} ms in today's engine; peak memory {out['peak_rss_mb']} MB")
    for r in rows: print(f"{r['id']} {r['op']:6} {r['feature'][:28]:28} wasm {r['wasm_ms']:7.1f}  native {r['native_ms']:7.1f}  par {r['native_parallel_ms'] if r['native_parallel_ms'] is not None else '-':>7}  {'same' if r['same_volume'] else 'DIFF ' + str(r['volume_native']) + ' vs ' + str(r['volume_wasm'])}{'' if r['valid'] else ' INVALID'}")

if __name__ == '__main__':
    main(os.path.expanduser(sys.argv[1]))
