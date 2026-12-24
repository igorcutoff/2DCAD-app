// Test bench, recording a whole test suite (performance plan 2.D.3, names on every test model: S2): loaded before a suite,
// it records every call of a ported export the suite's tests make, named by the test running ("ok"/"FAIL" lines), and
// writes OUT/bench.json when the suite ends. MAX (default 400) caps the calls per suite.
//   cd app/tests && OUT=<folder> node --import ./loader.mjs --import ./kernel-on.mjs --import ../../native-engine/tools/bench-suite.mjs <suite>.test.mjs
import { record } from './bench-hook.mjs';
const suite = process.argv[process.argv.length - 1].replace(/^.*\//, '');
let test = '(start)'; let n = 0;
/* the suites print "ok  name" or "FAIL name" after each test: the calls since the last line belong to the next test */
const log = console.log.bind(console);
console.log = (...a) => { const s = String(a[0] ?? ''); const m = /^(ok|FAIL)\s+(.*)$/.exec(s); if (m) { for (const c of R.cases.slice(n)) c.feature = m[2].slice(0, 120); n = R.cases.length; } return log(...a); };
const R = record(process.env.OUT, () => test, Number(process.env.MAX || 400));
process.on('exit', () => { for (const c of R.cases.slice(n)) c.feature = '(after the last test)'; R.save(suite); log(`bench: ${suite}: ${R.cases.length} calls recorded${R.skipped() ? `, ${R.skipped()} more not (MAX)` : ''}, ${R.solids()} solids`); });
