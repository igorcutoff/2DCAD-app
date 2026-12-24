// Test bench, recording side (performance plan 2.D.3): rebuilds a part with today's engine (WebAssembly OpenCascade) and
// saves every call of a kernel.js export being ported (today: booleanExact) with its input solids, their face names, its
// options and its result, so native-engine/tools/bench.py can run the same call in the native engine and compare
// (volume, faces, names: safeguards S1 and S2). Uses the globalThis.__exactBench hook in app/src/geom/kernel.js.
//   cd app/tests && F=<part.2dcad> OUT=<folder> node --import ./loader.mjs --import ./kernel-on.mjs ../../native-engine/tools/bench-record.mjs
import { readFileSync } from 'node:fs';
import { record } from './bench-hook.mjs';
const APP = new URL('../../app/src/', import.meta.url).href;
const { docFromJSON } = await import(APP + 'asm/asmdoc.js');
const K = await import(APP + 'geom/kernel.js');
if (!K.kernel()) throw new Error('run with --import ./kernel-on.mjs');

let feature = ''; const R = record(process.env.OUT, () => feature);
const d = docFromJSON(JSON.parse(readFileSync(process.env.F, 'utf8')));
const orig = d.buildFeature.bind(d); d.buildFeature = (ctx, f) => { feature = f.name; return orig(ctx, f); };
const t0 = performance.now(); d.rebuild(); const total = performance.now() - t0;
R.save(d.name, { rebuild_ms: Math.round(total) });
console.log(`${d.name}: ${R.cases.length} calls recorded (${R.cases.filter((c) => c.error).length} failed in today's engine), ${R.solids()} solids; rebuild ${Math.round(total)} ms (recording included)`);
