// Plan 2.C part 2, measure first: what would keeping every feature's exact solids as BREP cost, and how fast do they come back
// after an engine restart? Builds a part once, saves each solid a feature newly made (BinTools.Write, binary BREP), restarts the engine,
// reads them all back (BinTools.Read) and checks faces, volume and face order.
//   cd app/tests && F=<part.2dcad> node --import ./loader.mjs --import ./kernel-on.mjs ../../native-engine/tools/brep-keep.mjs
import { readFileSync } from 'node:fs';
const APP = new URL('../../app/src/', import.meta.url).href;
const { docFromJSON } = await import(APP + 'asm/asmdoc.js');
const K = await import(APP + 'geom/kernel.js');
let oc = K.kernel();
const T = () => oc.TopAbs_ShapeEnum;
const faceList = (shape) => { const seen = []; const ex = new oc.TopExp_Explorer(shape, T().TopAbs_FACE, T().TopAbs_SHAPE); for (; ex.More(); ex.Next()) { const f = oc.TopoDS.Face(ex.Current()); if (!seen.some((g) => g.IsSame(f))) seen.push(f); } return seen; };
const sig = (f) => { const g = new oc.GProp_GProps(); oc.BRepGProp.SurfaceProperties(f, g, false, false); const c = g.CentreOfMass(); return [g.Mass(), c.X(), c.Y(), c.Z()]; };
const close = (a, b) => a.every((x, i) => Math.abs(x - b[i]) <= 1e-6 * (1 + Math.abs(x)));
const nFaces = (shape) => { const seen = []; const ex = new oc.TopExp_Explorer(shape, T().TopAbs_FACE, T().TopAbs_SHAPE); for (; ex.More(); ex.Next()) { const f = ex.Current(); if (!seen.some((g) => g.IsSame(f))) seen.push(f); } return seen.length; };
const write = (shape, i) => { const f = `/keep_${i}.bin`; const t0 = performance.now(); oc.BinTools.Write(shape, f, new oc.Message_ProgressRange()); const text = oc.FS.readFile(f).slice(); oc.FS.unlink(f); return { text, ms: performance.now() - t0 }; }; /* binary BREP: this engine build has no BRep_Builder, which reading the text format needs */
const read = (text, i) => { const f = `/back_${i}.bin`; const t0 = performance.now(); oc.FS.writeFile(f, text); const sh = new oc.TopoDS_Shape(); oc.BinTools.Read(sh, f, new oc.Message_ProgressRange()); oc.FS.unlink(f); return { shape: sh, ms: performance.now() - t0 }; };

const d = docFromJSON(JSON.parse(readFileSync(process.env.F, 'utf8')));
const mb0 = K.kernelMB(); let t0 = performance.now(); d.rebuild(); const fullMs = performance.now() - t0; const mbFull = K.kernelMB();
const C = d._cache || []; const seen = new Map(); const kept = []; const perFeature = [];
for (let i = 0; i < C.length; i++) {
  const ctx = C[i]?.ctx; if (!ctx) continue; let n = 0, bytes = 0, ms = 0;
  for (const b of ctx.bodies) { const X = K.brepOf(b.geom); if (!X || seen.has(X)) continue; seen.set(X, kept.length);
    const w = write(X.shape, kept.length); n++; bytes += w.text.length; ms += w.ms;
    kept.push({ feature: d.features[i].name, text: w.text, faces: X.faces.length, sigs: X.faces.map((x) => sig(x.face)), faceIds: X.faces.map((x) => x.id), vol: K.volumeOf(X) }); }
  perFeature.push({ i, name: d.features[i].name, newSolids: n, kb: Math.round(bytes / 1024), writeMs: Math.round(ms) });
}
const totalBytes = kept.reduce((s, k) => s + k.text.length, 0); const writeMs = perFeature.reduce((s, p) => s + p.writeMs, 0);
const last = C[C.length - 1]?.ctx; const lastSolids = last ? last.bodies.map((b) => K.brepOf(b.geom)).filter(Boolean) : [];
const lastKept = lastSolids.map((X) => kept[seen.get(X)]).filter(Boolean); const lastBytes = lastKept.reduce((s, k) => s + k.text.length, 0);

await K.restartKernel(); oc = K.kernel(); const mbAfterRestart = K.kernelMB();
let orderBad = 0; t0 = performance.now(); let bad = 0, readMs = 0, maxRead = 0;
for (let i = 0; i < kept.length; i++) { const k = kept[i]; const r = read(k.text, i); readMs += r.ms; maxRead = Math.max(maxRead, r.ms);
  const nf = nFaces(r.shape); const L = faceList(r.shape); const order = L.length === k.sigs.length && L.every((f, j) => close(sig(f), k.sigs[j])); if (!order) { orderBad++; if (orderBad < 4) console.log('FACE ORDER differs', k.feature); } const v = K.volumeOf({ shape: r.shape, faces: [] }); if (nf !== k.faces || Math.abs(v - k.vol) > Math.abs(k.vol) * 1e-9 + 1e-9) { bad++; console.log('MISMATCH', k.feature, nf, k.faces, v, k.vol); } }
const readAllMs = performance.now() - t0; const mbAfterRead = K.kernelMB();
await K.restartKernel(); oc = K.kernel(); t0 = performance.now(); for (const k of lastKept) read(k.text, 0); const readLastMs = performance.now() - t0;

const r = (x) => Math.round(x);
console.log(JSON.stringify({ part: d.name, features: d.features.length, fullRebuildMs: r(fullMs), engineMB: { start: r(mb0), afterFullBuild: r(mbFull), afterRestart: r(mbAfterRestart), afterReadingAll: r(mbAfterRead) },
  keptSolids: kept.length, totalMB: +(totalBytes / 1048576).toFixed(1), writeAllMs: r(writeMs), readAllMs: r(readAllMs), maxReadMs: r(maxRead), mismatches: bad, faceOrderDiffers: orderBad,
  lastBuild: { solids: lastSolids.length, mb: +(lastBytes / 1048576).toFixed(2), readMs: r(readLastMs) } }, null, 1));
console.log('per feature (new solids, KB, write ms), largest 12 by size:');
for (const p of [...perFeature].sort((a, b) => b.kb - a.kb).slice(0, 12)) console.log(`  ${p.i + 1}. ${p.name}: ${p.newSolids} solid(s), ${p.kb} KB, ${p.writeMs} ms`);
