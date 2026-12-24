// Where a part's native build parts from today's (performance plan 2.D.5): builds it both ways with every body's exact
// volume and face count measured after each feature, and prints the features where the two differ.
//   cd app/tests && F=<part.2dcad> [PARALLEL=1] node --import ./loader.mjs --import ./kernel-on.mjs ../../native-engine/tools/native-drift.mjs
import { readFileSync, writeFileSync } from 'node:fs';
const APP = new URL('../../app/src/', import.meta.url).href;
const { docFromJSON } = await import(APP + 'asm/asmdoc.js');
const K = await import(APP + 'geom/kernel.js');
const { startEngine } = await import('./native-build.mjs');
const json = JSON.parse(readFileSync(process.env.F, 'utf8'));
function run() {
  const d = docFromJSON(json); const steps = []; const orig = d.buildFeature.bind(d);
  d.buildFeature = (ctx, f) => { const r = orig(ctx, f); steps.push({ name: f.name, bodies: ctx.bodies.map((b) => { const X = K.brepOf(b.geom); const m = X ? K.exactMeasures(b.geom) : null; return { v: m?.volume ?? null, n: X ? X.faces.length : null }; }) }); return r; };
  const ctx = d.rebuild(); steps.last = ctx.bodies.map((b) => K.brepOf(b.geom)); return steps;
}
const A = run(); const { N, stop } = await startEngine(); K.useNative(N); const B = run(); const why = K.nativeAborted(); K.useNative(null);
if (process.env.SAVE) { /* the last build's solids, both ways, as OpenCascade binary files: measure them side by side in one engine (native-drift.py) */
  A.last.forEach((X, k) => X && writeFileSync(`${process.env.SAVE}/today-${k}.bin`, K.benchSolid(X).bytes));
  B.last.forEach((X, k) => X?.nid != null && writeFileSync(`${process.env.SAVE}/native-${k}.bin`, N.get(X.nid).bytes)); }
stop();
if (why) console.log('NOT native:', why);
let first = null; const out = [];
A.forEach((a, i) => { const b = B[i]; const L = Math.max(a.bodies.length, b?.bodies.length ?? 0); for (let k = 0; k < L; k++) { const x = a.bodies[k], y = b?.bodies[k]; const dv = x?.v != null && y?.v != null ? y.v - x.v : null;
  if (!x || !y || x.n !== y.n || dv == null || Math.abs(dv) > 1e-6 * Math.abs(x.v) + 1e-6) { out.push(`${i} ${a.name} body ${k}: ${x?.v?.toFixed(4)} -> ${y?.v?.toFixed(4)} (${dv?.toFixed(4)}), faces ${x?.n} / ${y?.n}`); first ??= i; } } });
console.log(out.length ? out.join('\n') : 'every feature the same'); if (process.env.OUT) writeFileSync(process.env.OUT, JSON.stringify({ A, B }));
