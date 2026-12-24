// Plan 2.C part 2: how long the next rebuild takes after an engine restart that kept the builds, against one that did not,
// and against no restart; the same change in each (feature K suppressed), and the results compared (volume, face names).
//   cd app/tests && F=<part.2dcad> [K=<feature number, 1-based; default 6 from the end>] node --import ./loader.mjs --import ./kernel-on.mjs ../../native-engine/tools/kept-restart.mjs
import { readFileSync } from 'node:fs';
const APP = new URL('../../app/src/', import.meta.url).href;
const { docFromJSON } = await import(APP + 'asm/asmdoc.js');
const K = await import(APP + 'geom/kernel.js');
const text = readFileSync(process.env.F, 'utf8');
const fresh = () => docFromJSON(JSON.parse(text));
const sum = (d, ctx) => { let v = 0; const ids = []; for (const b of ctx.bodies) { const X = K.brepOf(b.geom); if (X) { v += K.volumeOf(X); ids.push(X.faces.map((x) => x.id).sort((a, c) => a - c).join(',')); } } return { v, ids: ids.join('|') }; };
const time = (fn) => { const t0 = performance.now(); const r = fn(); return [r, Math.round(performance.now() - t0)]; };
const probe = fresh(); const n = probe.features.length; const k = Number(process.env.K || n - 5) - 1; const name = probe.features[k].name;
const change = (d) => { d.features[k].suppressed = !d.features[k].suppressed; };

const out = { part: probe.name, features: n, change: `feature ${k + 1} (${name}) suppressed: ${n - k} features to build after it` };
{ await K.restartKernel(); const d = fresh(); const [, full] = time(() => d.rebuild()); change(d); const [ctx, ms] = time(() => d.rebuild()); out.fullRebuildMs = full; out.noRestart = { ms, ...sum(d, ctx) }; }
{ await K.restartKernel(); const d = fresh(); d.rebuild(); const mb = Math.round(K.kernelMB()); await K.restartKernel(); change(d); const [ctx, ms] = time(() => d.rebuild()); out.restartNotKept = { engineMBbefore: mb, ms, ...sum(d, ctx) }; }
{ await K.restartKernel(); const d = fresh(); d.rebuild(); const mb = Math.round(K.kernelMB()); const s0 = { ...K.keptStats };
  const t0 = performance.now(); const kept = await K.restartKernel(d.keptGeoms()); const restartMs = Math.round(performance.now() - t0);
  change(d); const [ctx, ms] = time(() => d.rebuild());
  out.restartKept = { kept, engineMBbefore: mb, engineMBafter: Math.round(K.kernelMB()), restartMs, saved: K.keptStats.saved - s0.saved, savedMB: +((K.keptStats.savedBytes - s0.savedBytes) / 1048576).toFixed(1), saveMs: Math.round(K.keptStats.savedMs - s0.savedMs), readBack: K.keptStats.restored - s0.restored, readBackMs: Math.round(K.keptStats.restoredMs - s0.restoredMs), failed: K.keptStats.failed - s0.failed, ms, ...sum(d, ctx) }; }
const same = (a, b) => Math.abs(a.v - b.v) <= 1e-6 * Math.abs(a.v) && a.ids === b.ids;
out.sameAsNoRestart = { kept: same(out.restartKept, out.noRestart), notKept: same(out.restartNotKept, out.noRestart) };
for (const x of [out.noRestart, out.restartNotKept, out.restartKept]) { x.volume = +x.v.toFixed(3); delete x.v; delete x.ids; }
console.log(JSON.stringify(out, null, 1));
