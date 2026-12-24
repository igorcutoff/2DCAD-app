// Performance Evaluation (SOLIDWORKS: Evaluate > Performance Evaluation), phase 0.1 of handover-notes/performance-plan.md.
// The part records, for every feature it builds, how long it took, how much the exact engine's memory grew and whether
// the result fell back to a mesh (doc.js buildFeature). This turns those records into the table the window and the
// agent's `performance` tool show. Nothing here is saved in the file.
import { kernelMB } from '../geom/kernel.js';

const r1 = (x) => Math.round(x * 10) / 10;

/** The table for a part: every active feature, slowest first, with its last measured build. `app` adds the window's own numbers. */
export function perfReport(doc, app = null) {
  if (!doc || doc.isAssembly || !doc.features) return null;
  const P = doc._perf || new Map(); const run = doc._perfRun || null; const bg = !!run?.worker;
  const n = Math.min(doc.activeCount(), doc.features.length);
  const rows = [];
  for (let i = 0; i < n; i++) {
    const f = doc.features[i]; if (f.suppressed) continue; const m = P.get(f.uid);
    rows.push({ uid: f.uid, name: f.name, type: f.type, order: i + 1, ms: m ? r1(m.ms) : null, mb: m ? r1(m.mb) : null, mesh: !!m?.mesh, error: app?.ctx?.errors?.get?.(f.uid) || m?.error || null, rebuilt: !!run?.built?.has(f.uid) });
  }
  const total = rows.reduce((s, r) => s + (r.ms || 0), 0);
  for (const r of rows) r.share = total > 0 && r.ms != null ? Math.round((1000 * r.ms) / total) / 10 : null;
  rows.sort((a, b) => (b.ms ?? -1) - (a.ms ?? -1) || a.order - b.order);
  return {
    document: doc.name,
    features: rows,
    total_ms: r1(total),
    last_rebuild: run ? { ms: r1(run.ms ?? 0), rebuilt: run.built.size, kept: rows.filter((r) => !r.rebuilt).length, full: run.start === 0 } : null,
    engine: bg ? 'background' : 'screen', /* Build in Background: the times and memory are the worker's (takePerf) */
    engine_mb: bg ? (doc._workerMB != null ? r1(doc._workerMB) : null) : r1(kernelMB()),
    open_ms: doc._openMs != null ? r1(doc._openMs) : null,
    display_ms: app?.lastSceneMs != null ? r1(app.lastSceneMs) : null,
    mesh_features: rows.filter((r) => r.mesh).length,
    restarts: (app?.perfLog?.restarts || []).map((x) => ({ ...x })),
  };
}

/** Build in Background: the worker's measurements of its last build of `doc` (worker/build-worker.js perfOf), taken in as if
 *  the part had been built here: each built feature's time, memory and mesh flag, and the run (where it started, how long).
 *  A stopped build (Cancel) gives what it built before stopping. */
export function takePerf(doc, perf, mb) {
  if (!doc || !perf) return; const M = doc._perf || (doc._perf = new Map());
  for (const [uid, v] of perf.built) M.set(uid, v);
  doc._perfRun = { start: perf.start, ms: perf.ms, built: new Set(perf.built.map((x) => x[0])), worker: true }; if (mb != null) doc._workerMB = mb;
}

/** The same table as plain text, for HANDOVER.md or a test report. */
export function perfText(R) {
  if (!R) return '';
  const L = [`Performance Evaluation: ${R.document}`, `Features ${R.features.length}, total ${fmtMs(R.total_ms)}; ${R.engine === 'background' ? 'built in the background; its ' : ''}engine memory ${R.engine_mb ?? '-'} MB` + (R.open_ms != null ? `; opened in ${fmtMs(R.open_ms)}` : '') + (R.display_ms != null ? `; display ${fmtMs(R.display_ms)}` : '')];
  if (R.last_rebuild) L.push(`Last rebuild: ${fmtMs(R.last_rebuild.ms)}, ${R.last_rebuild.rebuilt} built, ${R.last_rebuild.kept} kept${R.last_rebuild.full ? ' (full)' : ''}`);
  L.push('', 'Feature\tTime\tShare\tMemory\tMesh');
  for (const r of R.features) L.push(`${r.name}\t${r.ms == null ? '-' : fmtMs(r.ms)}\t${r.share == null ? '-' : r.share + '%'}\t${r.mb == null ? '-' : '+' + r.mb + ' MB'}\t${r.mesh ? 'mesh' : ''}${r.error ? '\terror: ' + r.error : ''}`);
  if (R.restarts.length) { L.push('', 'Engine restarts this session:'); for (const x of R.restarts) L.push(`${x.time}  ${x.cause} (${x.mb} MB)`); }
  return L.join('\n');
}

export function fmtMs(ms) { return ms == null ? '-' : ms >= 1000 ? `${(ms / 1000).toFixed(2)} s` : `${Math.round(ms)} ms`; }
