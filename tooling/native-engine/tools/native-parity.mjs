// Parity of the two engines on every test part (performance plan 3.4.1): each .2dcad file under 2DCAM_TEST (or DIR) is
// built with today's engine and again on the native engine, and compared body by body (native-build.mjs comparePart:
// volume, face names, edge count, validity, box). One engine process for all of them. Prints one line per part and a
// total; exits 1 when any part differs. ONLY=<text> keeps the files whose path contains it.
//   cd app/tests && [DIR=<folder>] [PARALLEL=1] node --import ./loader.mjs --import ./kernel-on.mjs ../../native-engine/tools/native-parity.mjs
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
const { startEngine, comparePart } = await import('./native-build.mjs');

const DIR = process.env.DIR || fileURLToPath(new URL('../../../2DCAM_TEST/', import.meta.url));
const files = []; (function walk(d) { for (const n of readdirSync(d).sort()) { const p = join(d, n); if (statSync(p).isDirectory()) walk(p); else if (n.endsWith('.2dcad')) files.push(p); } })(DIR);
const pick = files.filter((f) => !process.env.ONLY || f.includes(process.env.ONLY));
const { N, stop } = await startEngine();
const rows = []; const t0 = performance.now();
for (const f of pick) {
  const name = relative(DIR, f); const lines = []; let r;
  const w = console.warn; console.warn = () => {}; /* the builds' own warnings: not wanted in the report */
  try { r = comparePart(JSON.parse(readFileSync(f, 'utf8')), N, (s) => lines.push(s)); } catch (e) { r = { bad: 1, error: e.message }; } finally { console.warn = w; }
  rows.push({ name, ...r });
  console.log(`${r.bad ? 'DIFF' : 'same'}  ${name}  ${r.error ? 'ERROR ' + r.error : `${r.bodies} bodies, ${r.native ? 'native' : 'went back: ' + r.why}, ${(r.today / 1000).toFixed(2)} s / ${(r.nat / 1000).toFixed(2)} s`}`);
  if (r.bad || process.env.VERBOSE) for (const s of lines) console.log('      ' + s);
}
stop();
const bad = rows.filter((r) => r.bad).length, back = rows.filter((r) => !r.bad && !r.native).length;
console.log(`\nnative-parity: ${rows.length} parts, ${rows.length - bad} the same, ${bad} different; ${back} went back to the browser engine; ${((performance.now() - t0) / 1000).toFixed(0)} s`);
process.exit(bad ? 1 : 0);
