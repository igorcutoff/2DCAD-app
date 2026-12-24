// Test bench recorder (performance plan 2.D.3), shared by bench-record.mjs (one part's rebuild) and bench-suite.mjs (a
// whole test suite): sets kernel.js's globalThis.__exactBench hook so every call of a ported export is saved to OUT with
// its input solids (binary BREP and face names), options and result, for native-engine/tools/bench.py to run natively.
import { writeFileSync, mkdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
const APP = new URL('../../app/src/', import.meta.url).href;
const K = await import(APP + 'geom/kernel.js');

/** Starts recording into `out`; `where()` names the feature or test a call belongs to. Returns { cases, save(part) }. */
export function record(out, where = () => '', max = Infinity) {
  mkdirSync(out, { recursive: true });
  const oc = () => K.kernel();
  /* each face of a solid: its name, area and centre, so the two engines' results can be matched face by face whatever their order */
  const faceInfo = (X) => {
    const O = oc(); const L = []; const ex = new O.TopExp_Explorer(X.shape, O.TopAbs_ShapeEnum.TopAbs_FACE, O.TopAbs_ShapeEnum.TopAbs_SHAPE);
    for (; ex.More(); ex.Next()) { const f = O.TopoDS.Face(ex.Current()); if (!L.some((g) => g.IsSame(f))) L.push(f); }
    return L.map((f) => { const g = new O.GProp_GProps(); O.BRepGProp.SurfaceProperties(f, g, false, false); const c = g.CentreOfMass(); const id = X.faces.find((x) => x.face.IsSame(f))?.id ?? null; return { id, area: g.Mass(), c: [c.X(), c.Y(), c.Z()] }; });
  };
  /* a solid is written each time it is used, as it is then (OpenCascade can update a solid's tolerances in place: a failed fillet on it does),
     and files with the same contents and names are shared */
  const byContent = new Map(); let nSolid = 0;
  const solidFile = (X) => {
    const S = K.benchSolid(X); const key = createHash('sha1').update(S.bytes).update(JSON.stringify(S.faces)).digest('hex');
    const had = byContent.get(key); if (had) return had; const name = `s${String(++nSolid).padStart(5, '0')}`;
    writeFileSync(`${out}/${name}.bin`, S.bytes); const r = { file: name, n: S.n, faces: S.faces }; byContent.set(key, r); return r;
  };
  const cases = []; let skipped = 0;
  const before = (solids) => { if (cases.length >= max) return null; try { return solids.map(solidFile); } catch { return null; } }; /* the inputs as they are before the call */
  globalThis.__exactBench = (r) => {
    if (cases.length >= max) { skipped++; return; }
    try {
      const id = `c${String(cases.length + 1).padStart(5, '0')}`;
      const c = { id, feature: where(), fn: r.fn, args: r.args, wasm_ms: Math.round(r.ms * 10) / 10, inputs: r.inputs || r.solids.map(solidFile), error: r.error, ...(r.forced ? { forced: true } : {}) };
      if ('value' in r && !r.error) c.value = r.value;
      if (r.result) { c.result = solidFile(r.result); c.result_volume = K.volumeOf(r.result); c.result_faces = faceInfo(r.result); }
      cases.push(c);
    } catch (e) { console.warn('bench record failed:', e.message); }
  }; globalThis.__exactBench.before = before;
  return { cases, solids: () => nSolid, skipped: () => skipped, save(part, extra = {}) { writeFileSync(`${out}/bench.json`, JSON.stringify({ part, ...extra, skipped, cases }, null, 1)); } };
}
