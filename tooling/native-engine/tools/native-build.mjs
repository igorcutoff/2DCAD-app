// A whole part built on the native engine, next to today's engine (performance plan 2.D.5): the part is rebuilt with
// today's engine (WebAssembly OpenCascade), then again with every ported kernel.js export sent to the native engine
// (kernel.js useNative), and the two are compared body by body: exact volume, face names, triangles, errors. Says
// whether the part stayed native (or which export sent it back) and how long each build took.
//   cd app/tests && F=<part.2dcad> [PARALLEL=1] node --import ./loader.mjs --import ./kernel-on.mjs ../../native-engine/tools/native-build.mjs
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { tmpdir, homedir } from 'node:os';
import { existsSync } from 'node:fs';
import { syncSend } from '../../app/tests/native-sync.mjs';
const APP = new URL('../../app/src/', import.meta.url).href;
const { docFromJSON } = await import(APP + 'asm/asmdoc.js');
const K = await import(APP + 'geom/kernel.js');
const { nativeEngine } = await import(APP + 'geom/native.js');
if (!K.kernel()) throw new Error('run with --import ./kernel-on.mjs');

const enginePython = () => { const HOME = process.env.NATIVE_HOME || join(homedir(), '2DCADCAM-native'); return [process.env.NATIVE_PYTHON, join(HOME, 'env', 'bin', 'python'), join(HOME, 'env', 'Scripts', 'python.exe')].find((p) => p && existsSync(p)); };
/** Starts the engine and returns { N, stop }. */
export async function startEngine(parallel = !!process.env.PARALLEL) {
  const HOME = process.env.NATIVE_HOME || join(homedir(), '2DCADCAM-native');
  const PY = enginePython();
  const SERVER = fileURLToPath(new URL('../engine/server.py', import.meta.url));
  const dir = mkdtempSync(join(tmpdir(), '2dcad-native-')); const tokenFile = join(dir, 'token');
  const proc = spawn(PY, [SERVER, '--port', '0', '--token-file', tokenFile, ...(parallel ? ['--parallel'] : [])], { stdio: ['ignore', 'pipe', 'inherit'] });
  const port = await new Promise((res, rej) => { let s = ''; proc.stdout.on('data', (d) => { s += d; const m = /ready (\d+)/.exec(s); if (m) res(+m[1]); }); proc.on('exit', (c) => rej(new Error(`engine stopped (${c})`))); });
  const send = syncSend(`http://127.0.0.1:${port}`, readFileSync(tokenFile, 'utf8').trim());
  return { N: nativeEngine(send), stop: () => { send.close(); proc.kill(); rmSync(dir, { recursive: true, force: true }); } };
}

/** What a build made, body by body. */
export function summary(ctx) {
  return ctx.bodies.map((b) => { const X = K.brepOf(b.geom); const m = K.exactMeasures(b.geom); const ids = X ? [...new Set(X.faces.map((x) => x.id))].sort((p, q) => p - q) : null;
    const tris = b.geom.attributes.position ? b.geom.attributes.position.count / 3 : 0; const bx = X ? K.boxExact(X) : null; /* edges, box and validity: plan 3.4.1 */
    return { exact: !!X, native: K.isNativeSolid(X), volume: m?.volume ?? null, ids, tris, mesh: X ? null : meshMeasures(b.geom), edges: X ? K.edgeCountExact(X) : null, box: bx ? [bx.min.x, bx.min.y, bx.min.z, bx.max.x, bx.max.y, bx.max.z] : null, valid: X ? K.isValidExact(X) : null }; });
}
/** A mesh body's volume and each face's area, from its triangles (bodies with no exact solid: their meshes are cut differently on curved faces when the exact solid they came from was meshed natively). */
function meshMeasures(g) {
  const P = g.attributes.position?.array, F = g.attributes.faceId?.array; if (!P) return null; const idx = g.index?.array; const n = idx ? idx.length / 3 : P.length / 9; let vol = 0; const area = new Map();
  for (let t = 0; t < n; t++) { const k = [0, 1, 2].map((j) => (idx ? idx[t * 3 + j] : t * 3 + j)); const [a, b, c] = k.map((v) => [P[v * 3], P[v * 3 + 1], P[v * 3 + 2]]);
    const u = [b[0] - a[0], b[1] - a[1], b[2] - a[2]], w = [c[0] - a[0], c[1] - a[1], c[2] - a[2]], x = [u[1] * w[2] - u[2] * w[1], u[2] * w[0] - u[0] * w[2], u[0] * w[1] - u[1] * w[0]];
    vol += (a[0] * x[0] + a[1] * x[1] + a[2] * x[2]) / 6; const id = F ? F[k[0]] : 0; area.set(id, (area.get(id) || 0) + Math.hypot(...x) / 2); }
  return { volume: Math.abs(vol), area };
}
/** Two meshes of the same shape cut differently: same face names, volume within 1e-4, each face's area within 1e-3 (the mesh "close" the bench uses). */
function meshClose(a, b) {
  if (!a || !b) return { ok: false, text: 'no mesh' }; const dv = Math.abs(a.volume - b.volume) / Math.max(1e-9, a.volume); let worst = 0, same = a.area.size === b.area.size;
  for (const [id, x] of a.area) { const y = b.area.get(id); if (y == null) { same = false; continue; } worst = Math.max(worst, Math.abs(x - y) / Math.max(x, 1e-6)); }
  return { ok: same && dv <= 1e-4 && worst <= 1e-3, text: `mesh volume ${a.volume.toFixed(4)} / ${b.volume.toFixed(4)} (${dv.toExponential(1)} of it), ${a.area.size} / ${b.area.size} faces${same ? '' : ' NAMES DIFFER'}, worst face area ${worst.toExponential(1)} of it` };
}

/** Builds a part both ways on the engine N and compares them body by body; prints as it goes (log) and returns how many bodies differ. */
export function comparePart(json, N, log = console.log) {
  const calls0 = N.stats.calls; let d = docFromJSON(json); let t0 = performance.now(); const A = d.rebuild(); const SA = summary(A); const tw = performance.now() - t0; /* both timed with summary(): it meshes and measures the bodies (the native side's measuring was counted, today's not) */
  K.useNative(N); d = docFromJSON(json); t0 = performance.now(); const B = d.rebuild(); const SB = summary(B); const tn = performance.now() - t0; const why = K.nativeAborted(); K.useNative(null);
  let C = B, SC = SB; if (why) { d = docFromJSON(json); C = d.rebuild(); SC = summary(C); } /* as the build worker does: the part is built again in the browser engine */
  log(`${d.name}: today ${(tw / 1000).toFixed(2)} s; native ${(tn / 1000).toFixed(2)} s${process.env.PARALLEL ? ' (parallel)' : ''} (meshes of the last build included); ${N.stats.calls - calls0} engine calls`);
  log(why ? `  NOT native: ${why}` : '  stayed native all through');
  log(`  errors: today ${A.errors.size}, ${why ? 'built again' : 'native'} ${C.errors.size}; bodies: today ${SA.length}, ${why ? 'built again' : 'native'} ${SC.length}`);
  /* The app's quick volume of a curved blend moves with how its surfaces are stored, even for the same shape (an intake manifold's
     R1.5 fillet: 1 mm3 on the Mac mini, 11 on the PC, precise volumes equal to 0.0001). So bodies whose quick volumes
     differ are compared precisely in the native engine (native-drift.py): volume, centre of mass, and every face's area.
     (Subtracting one solid from the other gave up on Windows and took 217 s: Windows' 18e report.) */
  const precise = new Map();
  if (!why) { const dir = mkdtempSync(join(tmpdir(), '2dcad-drift-')); let any = false;
    SA.forEach((a, i) => { const b = SC[i]; if (a.exact && b?.native && a.volume != null && b.volume != null && Math.abs(a.volume - b.volume) > 1e-6 * Math.abs(a.volume)) { any = true;
      writeFileSync(join(dir, `today-${i}.bin`), K.benchSolid(K.brepOf(A.bodies[i].geom)).bytes); writeFileSync(join(dir, `native-${i}.bin`), N.get(K.brepOf(C.bodies[i].geom).nid).bytes); } });
    if (any) { const r = spawnSync(enginePython(), [fileURLToPath(new URL('./native-drift.py', import.meta.url)), dir, '--json'], { encoding: 'utf8' });
      for (const line of (r.stdout || '').split('\n')) if (line.trim()) { const x = JSON.parse(line); precise.set(x.body, x); } if (r.status) log(r.stderr); }
    rmSync(dir, { recursive: true, force: true }); }
  let bad = 0;
  SA.forEach((a, i) => { const b = SC[i]; if (!b) { bad++; log(`  body ${i}: missing natively`); return; }
    let dv = a.volume != null && b.volume != null ? Math.abs(a.volume - b.volume) : null; const sameIds = JSON.stringify(a.ids) === JSON.stringify(b.ids);
    const P = precise.get(i); if (P) { const dc = Math.hypot(...P.centre[0].map((x, k) => x - P.centre[1][k]));
      log(`  body ${i}: quick volumes ${dv.toFixed(4)} apart; precise ${P.precise[0].toFixed(4)} / ${P.precise[1].toFixed(4)}, centres ${dc.toExponential(1)} mm apart, ${P.faces[0]} / ${P.faces[1]} faces, worst face area ${P.face_area_worst.toFixed(4)} mm2 (${P.face_area_rel_worst.toExponential(1)} of it)`);
      dv = Math.abs(P.precise[0] - P.precise[1]); if (dc > 1e-4 || P.faces[0] !== P.faces[1] || P.face_area_rel_worst > 1e-3) dv = Infinity; /* faces within 1 in 1,000: the "close" the owner accepted (2026-12-18) */ }
    const M = !a.exact && !b.exact && a.tris !== b.tris ? meshClose(a.mesh, b.mesh) : null; if (M) log(`  body ${i}: a mesh in both, cut differently: ${M.text}`);
    const db = a.box && b.box ? Math.max(...a.box.map((v, k) => Math.abs(v - b.box[k]))) : null; const sameShape = !a.exact || (a.edges === b.edges && a.valid === b.valid && db != null && db <= 1e-3); /* the same edge count, validity, and box within 0.001 mm (plan 3.4.1) */
    const ok = a.exact ? b.native === !why && sameIds && sameShape && dv != null && dv <= 1e-6 * Math.abs(a.volume) + 1e-3 : !b.exact && (a.tris === b.tris || (!why && M.ok)); /* a body today's engine has only as a mesh: a mesh here too, the same, or (built natively) cut differently but close */ if (!ok) bad++;
    log(`  body ${i}: volume ${a.volume?.toFixed(4)} / ${b.volume?.toFixed(4)} (diff ${dv?.toExponential(1)}), faces ${a.ids?.length} / ${b.ids?.length} ${sameIds ? 'same names' : 'NAMES DIFFER'}, edges ${a.edges} / ${b.edges}, box ${db == null ? '-' : db.toExponential(1)} apart, valid ${a.valid} / ${b.valid}, triangles ${a.tris} / ${b.tris}, native ${b.native}${ok ? '' : '  <-- DIFFERENT'}`); });
  log(bad ? `  ${bad} bodies differ` : '  every body the same (same face names, edge count, validity, box within 0.001 mm; volume within 1e-6; where the quick volumes differ: precise volume, centre within 1e-4 mm, every face within 1 in 1,000)');
  return { bad, native: !why, why, today: tw, nat: tn, bodies: SA.length };
}

if (process.env.F && import.meta.url === pathToFileURL(process.argv[1]).href) { /* run, not imported (native-drift.mjs, native-parity.mjs) */
  const { N, stop } = await startEngine(); const r = comparePart(JSON.parse(readFileSync(process.env.F, 'utf8')), N); stop(); process.exit(r.bad ? 1 : 0);
}
