// Records every exact boolean and fillet a part's rebuild makes in today's engine (WebAssembly OpenCascade), as BREP files
// plus a cases.json with the time it took, so native-engine/tools/replay.py can run the same operations natively (phase 1.3).
//   cd app/tests && F=<part.2dcad> OUT=<folder> node --import ./loader.mjs --import ./kernel-on.mjs ../../native-engine/tools/record.mjs
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
const APP = new URL('../../app/src/', import.meta.url).href;
const { docFromJSON } = await import(APP + 'asm/asmdoc.js');
const K = await import(APP + 'geom/kernel.js');
const oc = K.kernel(); const OUT = process.env.OUT; mkdirSync(OUT, { recursive: true });
const MIN = Number(process.env.MIN_MS ?? 50);
const brep = (shape, name) => { const t0 = performance.now(); const f = '/tmp_' + name + '.brep'; const ok = oc.BRepTools.Write(shape, f, new oc.Message_ProgressRange()); if (ok === false) throw new Error('write failed'); const data = oc.FS.readFile(f, { encoding: 'utf8' }); oc.FS.unlink(f); writeFileSync(`${OUT}/${name}.brep`, data); return { bytes: data.length, ms: performance.now() - t0 }; };
const edgeIndex = (shape, edges) => { const out = []; const ex = new oc.TopExp_Explorer(shape, oc.TopAbs_ShapeEnum.TopAbs_EDGE, oc.TopAbs_ShapeEnum.TopAbs_SHAPE); const seen = []; for (; ex.More(); ex.Next()) { const e = ex.Current(); if (seen.some((x) => x.IsSame(e))) continue; seen.push(e); } for (const e of edges) { const i = seen.findIndex((x) => x.IsSame(e)); out.push(i); } return out; };
const vol = (shape) => { try { return K.volumeOf({ shape }); } catch { return null; } };
const cases = []; let feature = '';
globalThis.__exactRecord = (r) => { try { record(r); } catch (e) { console.warn('record failed:', e.message); } };
function record(r) {
  if (r.ms < MIN) return; const id = `c${String(cases.length + 1).padStart(3, '0')}`;
  const c = { id, feature, op: r.op, wasm_ms: Math.round(r.ms * 10) / 10, fuzzy: r.fuzzy || 0, glue: !!r.glue, result_volume: r.result ? vol(r.result) : null };
  const wa = brep(r.a, id + '_a'); c.a_bytes = wa.bytes; c.write_ms = Math.round(wa.ms);
  if (r.op === 'fillet') { c.r = r.r; c.edges = edgeIndex(r.a, r.edges); } else { const wb = brep(r.b, id + '_b'); c.b_bytes = wb.bytes; c.write_ms += Math.round(wb.ms); }
  cases.push(c);
}
const d = docFromJSON(JSON.parse(readFileSync(process.env.F, 'utf8')));
const orig = d.buildFeature.bind(d); d.buildFeature = (ctx, f) => { feature = f.name; return orig(ctx, f); };
const t0 = performance.now(); d.rebuild(); const total = performance.now() - t0;
writeFileSync(`${OUT}/cases.json`, JSON.stringify({ part: d.name, rebuild_ms: Math.round(total), engine_mb: Math.round(K.kernelMB()), cases }, null, 1));
console.log(`${cases.length} operations over ${MIN} ms recorded; rebuild ${Math.round(total)} ms (recording included)`);
for (const c of cases) console.log(c.id, c.op, c.feature, c.wasm_ms + ' ms');
