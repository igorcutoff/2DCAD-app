// The build worker (performance plan 2.B): rebuilds parts off the screen's thread, with its own exact engine, and
// sends each finished build back as plain data (doc/pack.js). Bundled on its own (mac-build/build-portable.mjs);
// the page talks to it through doc/buildworker.js.
//   in:  { t: 'build', id, key, json, upto, drop }   out: { t: 'built', id, data, ms, mb } or { t: 'failed', id, message }
//        while it builds: { t: 'progress', id, i, n, start, name } about every 250 ms; in: { t: 'cancel', id } stops it before the next feature: out { t: 'cancelled', id }
//        with share: true and part: a part of assembly `key` (doc/buildworker.js buildPart), built in the part's own document here when the page has had the same file built (partDocOf)
//   in:  { t: 'trial', id, key, json, index, feat, wantBase, detailed, trySide, validate, agent, mayFlip } (agent: out data { agent: { error, warning, reversed, rev1, axis } })
//        out: { t: 'trialed', id, data: { base?, err, warning, showResult, result? | shapes?, flipped, rev1 } } (a feature's panel)
//   in:  { t: 'file', id, buf, status }              out: { t: 'file', id, url }   (files embedded in the one-file app)
//   in:  { t: 'project', id, key, json, upto, frames: [{ n, x }] }   out: { t: 'projected', id, data: [{ vis, hid, tan, box }] } (drawing views)
//   in:  { t: 'interfere', id, key, parts: { partKey: json }, pairs: [{ a: { part, body, m }, b }] }
//        out: { t: 'interfered', id, data: [{ volume, geom } | { err }], disp: [packDisplay | null], ms, mb } (Interference Detection, asm/interference.js;
//        disp: each result's shaded copy made here, so the page does not freeze making it: Windows' 16j check saw 875 ms)
//   in:  { t: 'solids', id, key, json, every }       out: { t: 'solids', id, solids, ms } (what Save puts in the file: doc/solids.js, plan 5.1)
//        seed on build, trial and solids: the solids the part's file held, sent once; a part just opened is answered from them ('built' with saved: true) without the exact engine
//   in:  { t: 'step', id, schema, key, json, upto, n } (a part's n shown bodies) or { ..., parts: { partKey: json }, items: [{ part, body, m }] } (an assembly's)
//        out: { t: 'step', id, bytes, counts } (io/stepexact.js, plan 3.1.5), bytes null when a body has no exact solid
//   in:  { t: 'careful', id, key, json, upto, n }    out: { t: 'careful', id, bodies: [{ volume, centre } | null] } (Mass Properties: the n bodies measured carefully)
//   in:  { t: 'stepRead', id, buf, mesh }           out: { t: 'stepRead', id, solids: [{ bytes, n, volume, box, pos, face }] }   (pos, face: its triangles, with mesh)
//   out: { t: 'restarted', cause, mb }   the worker started its exact engine afresh (memory, or an exact failure)
//   native: true on build, trial, project and interfere (Help > Native Engine, plan 2.D.5): the part, an assembly's parts (plan 3.3
//        step 1) and Interference Detection are built on the native engine when the app's server has it (app/serve.py);
//        'built' then says { native: { used, why } }. Drawing views too (project, plan 5.4.2).
import { PartDoc } from '../doc/doc.js';
import { buildOperation } from '../cam/toolpath.js';
import { packMoves } from '../cam/pathworker.js';
import { packBuild, packValue } from '../doc/pack.js';
import { FEATURES, cutOtherSide, previewShapes, trialFeature, fillRevolveAxis } from '../doc/features.js';
import { loadKernel, kernelMB, kernelBroken, restartKernel, exactFailures } from '../geom/kernel.js';
import { loadManifold } from '../geom/manifold.js'; /* mesh booleans and the STL tab's tools: without it here, cuts in an STL part took the old slow way */
import { projectBodies } from '../drawing/views.js';
import { brepOf, useNative, nativeAborted, nativeStopped, stepWrite, stepRead, carefulMeasures } from '../geom/kernel.js';
import { appEngine, engineInfo } from '../geom/native.js';
import { exactPlacer, exactPair } from '../asm/interference.js';
import { packDisplay } from '../view/display.js';
import { applyParams } from '../doc/params.js';
import { readSolids, savedPicture, collectSolids, encodeSolids, featurePrints } from '../doc/solids.js';

const EMBEDDED = 'https://2dcadcam.embedded/'; const realFetch = self.fetch.bind(self); const waits = new Map(); let nextFile = 0;
/* the one-file app keeps the engine's files inside the page: the worker asks the page for them */
self.fetch = (u, o) => { const s = typeof u === 'string' ? u : (u && u.url) || String(u); if (!s.startsWith(EMBEDDED)) return realFetch(u, o);
  const id = ++nextFile; return new Promise((res) => { waits.set(id, res); self.postMessage({ t: 'file', id, url: s }); }); };

const docs = new Map(); /* the page's documents by key, each keeping its builds for the next rebuild */
/** The worker's copy of the page's document, brought up to date (it keeps its builds while they still fit). */
function docOf(m) { let d = docs.get(m.key); if (!d) { d = new PartDoc(); docs.set(m.key, d); } if (m.drop) { d.dropBuilds(); m.drop = false; } d.loadJSON(m.json, true); d._text = textOf(m.json); return d; }
/** A part's file as text, without its saved versions: how Interference Detection finds the part's own document here. */
const textOf = (json) => JSON.stringify({ ...json, versions: undefined });
/* Interference Detection: the part's own document when the page has had it built here with the same file (an intake manifold open and
   in the assembly), so its kept build is used and the worker does not hold the part twice; Windows' 16j/16l checks and the
   Mac saw an intake manifold built a second time under the assembly, 1,261-1,774 MB, a restart, and the next Calculate rebuilt it. */
function partDocOf(key, part, json) { const t = textOf(json); for (const d of docs.values()) if (d._text === t) return d; return docOf({ key: key + ':' + part, json }); }
globalThis.__workerDocs = docs; /* tests */

/* The exact engine never gives memory back, and after a while it can start getting booleans wrong (seen on the iPad).
   As on the screen side (app.js _rebuildNow): past its budget (600 MB, or twice what the part needed after a fresh
   start) the engine is started afresh once the answer has been sent, and the next build makes everything again; when an
   exact operation fails, it is started afresh and the work done again at once (at most once in 30 s, so something that
   fails anyway does not loop). Never twice in a row. The page is told, for Performance Evaluation. */
const health = { base: 0, fresh: true, lastFail: -1e9, restarts: 0, full: new Set() }; /* fresh at start: the first build sets the base (an intake manifold alone needs about 620 MB, past the plain 600 MB budget, and was thrown away right after opening) */
const FACTOR = 2; /* how far past the base a full build may go: Windows' 16i check saw an intake manifold's second full build after a fresh start reach 1,005-1,133 MB (1.6-1.8 x 619), so with 1.5 every other build restarted */
/* Plan 2.C part 2: a restart for memory keeps the documents' builds. Their exact solids are saved first and read back into
   the new engine as they are used (geom/kernel.js, kept across a restart), so the next build goes on from the last feature
   that did not change instead of from feature 1 (an intake manifold: 7.8 s rebuilt before), and the memory base found for each document
   still holds. After a failed exact operation the engine may have gone wrong, so nothing it made is kept: everything is
   built again, as before. If the solids cannot be saved, it is the same. */
async function restart(cause) {
  const mb = kernelMB(); const keep = cause === 'memory' && globalThis.__keepOnRestart !== false ? new Set() : null;
  if (keep) for (const d of docs.values()) d.keptGeoms(keep);
  const kept = await restartKernel(keep); health.restarts++; health.fresh = true; /* the next job is never held against the budget (never twice in a row); a kept restart keeps the base found so far */
  if (!kept) { for (const d of docs.values()) d.dropBuilds(true); health.base = 0; health.full.clear(); }
  self.postMessage({ t: 'restarted', cause, mb: Math.round(mb), kept: !!kept });
}
const later = () => queueMicrotask(() => { queue = queue.then(() => restart('memory')); });
/* `fullKey()`: the document's key when the job was a build of a whole part with features, else null. The base is what
   the first full build of each document after a fresh start needed, as on the screen side: a smaller job (the opening
   view's planes, a feature panel, Edit Sketch's build up to a sketch) set it too low, and Windows' 16h check saw an intake manifold
   restart after nearly every build at 619 MB, so each Undo rebuilt everything (23.8 s). Per document, and not an empty
   part: a new tab builds the empty Part1 first (100 MB), and Windows' 16i check saw an intake manifold opened after it restart at 619. */
/* An engine that crashed or is full is never kept for the next job, however soon after the last restart: only the work is not
   done again then (a Shell that filled it twice left every part opened after it as triangles, Windows' 23o check). */
async function guarded(work, fullKey = () => null) {
  const why = 'an exact operation failed'; if (kernelBroken()) await restart(why);
  try { return await guardedWork(work, fullKey); } catch (e) { if (!kernelBroken()) throw e; await restart(why); return await work(); } finally { if (kernelBroken()) await restart(why); }
}
async function guardedWork(work, fullKey) {
  const f0 = exactFailures(); const wasFresh = health.fresh; let r = await work();
  const note = () => { health.base = Math.max(health.base, kernelMB()); const k = fullKey(); if (k != null) { health.full.add(k); health.fresh = false; } };
  if (!wasFresh && exactFailures() > f0 && performance.now() - health.lastFail > 30000) { health.lastFail = performance.now(); await restart('an exact operation failed'); r = await work(); note(); return r; }
  const k = fullKey();
  if (wasFresh || (k != null && !health.full.has(k))) { note(); if (k == null && kernelMB() > (globalThis.__kernelFreshCap ?? 2000)) later(); return r; } /* only smaller jobs since the fresh start (a long Edit Sketch): a plain cap, well below the 4 GB where 16g went wrong */
  if (kernelMB() > Math.max(globalThis.__kernelBudget ?? 600, FACTOR * health.base)) later();
  return r;
}
globalThis.__workerHealth = health; /* tests */

/* The native engine (performance plan 2.D.5, Help > Native Engine): a part builds there when the page asks and the app's
   server has the engine. A document's builds are all on one engine: switching drops them (its solids cannot move across).
   If something the native engine does not have yet is needed, the part is built again here, and stays here (d._nativeOff)
   until the document is opened again. */
let engineP = null;
let engineAt; const engineFor = (m) => { if (!m.native) return null; if (engineAt !== m.native) { engineAt = m.native; engineP = null; } /* built somewhere else from now on (an iPad and its computer): its parts are built there afresh */ engineP = engineP || (globalThis.__nativeEngine ? Promise.resolve(globalThis.__nativeEngine) /* tests */ : engineInfo(typeof m.native === 'string' ? m.native : self.location.origin).then((i) => (i.installed ? appEngine(typeof m.native === 'string' ? m.native : self.location.origin, m.slot || 0) : null), () => null)); return engineP; }; /* m.slot: this worker's engine in the app's pool (a part worker, plan 3.3 step 3); one engine for the worker's life */
let engineStops = 0; /* how many times this worker's engine process stopped: builds kept from before hold solids it no longer has */
function setMode(d, eng) { const want = eng && !d._nativeOff ? eng : null; if ((d._natMode || null) !== want || (want && d._natStops !== engineStops)) { d.dropBuilds(true); d._natMode = want; } if (want) d._natStops = engineStops; useNative(want); }
/** work(d) on document d on the engine asked for; done again here if the native engine could not do it all. */
async function onEngine(d, m, work) {
  const eng = await engineFor(m); setMode(d, eng);
  try {
    const r = await work(d); const why = d._natMode && nativeAborted();
    if (!why) { if (d._natMode) d._crash = null; return { r, native: d._natMode ? { used: true } : (eng && d._nativeOff ? { used: false, why: d._nativeOff } : null) }; }
    const stopped = nativeStopped(); if (stopped) { /* the engine process stopped (plan 3.4.3): the server has started it again; this build is done here now, the next one goes back to it, unless it stopped twice on the same feature */
      engineStops++; const at = stopped; const again = d._crash?.at === at; d._crash = { at, n: again ? d._crash.n + 1 : 1 };
      const msg = again ? `the native engine stopped twice while ${at}: this part builds in the browser engine until it is opened again` : `the native engine stopped while ${at}; built in the browser engine, the next build goes back to it`;
      if (again) d._nativeOff = msg; console.warn(`native engine: ${msg}`); globalThis.cad2dLog?.(`native engine: ${msg} (${why})`);
      setMode(d, null); return { r: await work(d), native: { used: false, why: msg, stopped: true } };
    }
    d._nativeOff = why; console.warn(`native engine: ${why}; built again in the browser engine`); globalThis.cad2dLog?.(`native engine: ${why}; this part builds in the browser engine`);
    setMode(d, null); return { r: await work(d), native: { used: false, why } };
  } finally { useNative(null); }
}
/** The solids the part's file held (m.seed), read once: its builds go on from them. */
const docFor = (m) => { if (!m.share) return docOf(m); const d = partDocOf(m.key, m.part, m.json); if (m.drop) { d.dropBuilds(); m.drop = false; } return d; };
async function seedOf(m) { if (!m.seed) return; const S = m.seed; m.seed = null; const d = docFor(m); if (m.share && (d._cache?.length || d._seed)) return; /* the part's own document here has its builds already */ d._seed = await readSolids(S); }
const ready = self.name === 'cam' ? null : Promise.all([loadKernel(), loadManifold()]); /* a worker started for toolpaths only (cam/pathworker.js, plan 5.4.1) needs no geometry engine */
let queue = Promise.resolve();
/* Progress and Cancel for a build: the part is built one feature at a time (PartDoc.rebuildSteps); about every quarter second
   the worker says which feature it is on ('progress') and lets messages in, so a 'cancel' for this build stops it before
   the next feature ('cancelled'). What it built so far is kept, so the next build goes on from there. */
const stopping = new Set(); class Stopped extends Error {}
const tick = () => new Promise((r) => setTimeout(r, 0));
async function buildSteps(d, upto, id, live = false) {
  const g = d.rebuildSteps(upto, { live }); let r, last = performance.now(), told = null;
  while (!(r = g.next()).done) {
    if (performance.now() - last < (globalThis.__progressMs ?? 250)) continue; /* (tests set it to 0) */
    const { i, n, start, feature } = r.value; told = { n, start }; self.postMessage({ t: 'progress', id, i, n, start, name: feature.name }); await tick(); last = performance.now();
    if (stopping.delete(id)) { g.return(); throw new Stopped(); }
  }
  stopping.delete(id);
  if (told) self.postMessage({ t: 'progress', id, i: told.n, n: told.n, start: told.start, name: null, done: true }); /* every feature built: what is left is making the part ready to show (Windows 17c: 4.5 s on "56 of 56") */
  return r.value;
}
/** Performance Evaluation in worker mode: what the last build here measured (doc.js buildFeature), for the page's table:
 *  the features it built, each [uid, { ms, mb, mesh, error }], where it started, and how long it took. */
function perfOf(d, t0) {
  const run = d?._perfRun; if (!run) return null; const P = d._perf || new Map();
  return { start: run.start, ms: run.ms ?? performance.now() - t0, built: [...run.built].map((u) => [u, P.get(u)]).filter((x) => x[1]) };
}
self.onmessage = (e) => {
  const m = e.data; const job = (work) => { queue = queue.then(async () => { if (stopping.delete(m.id)) { self.postMessage({ t: 'cancelled', id: m.id, mb: kernelMB() }); return; } /* dropped before its turn came */ await work(); stopping.delete(m.id); }); };
  if (m.t === 'file') { const res = waits.get(m.id); waits.delete(m.id); res?.(new Response(m.buf, { status: m.status, headers: { 'Content-Type': m.url?.endsWith('.wasm') ? 'application/wasm' : 'application/octet-stream' } })); return; }
  if (m.t === 'cam') { try { const P = packMoves(buildOperation(m.op, m.tool, m.job)); self.postMessage({ t: 'cam', id: m.id, ...P }, [P.p.buffer, P.k.buffer]); } catch (err) { self.postMessage({ t: 'cam', id: m.id, failed: String(err?.message || err) }); } return; }
  if (m.t === 'forget') { docs.delete(m.key); return; }
  if (m.t === 'cancel') { stopping.add(m.id); return; } /* taken at once, not queued: the build asked to stop checks it between features */
  if (m.t === 'trial') { job(() => trial(m)); return; }
  if (m.t === 'solids') { job(() => solids(m)); return; }
  if (m.t === 'project') { job(() => project(m)); return; }
  if (m.t === 'step') { job(() => stepOut(m)); return; }
  if (m.t === 'careful') { job(() => careful(m)); return; }
  if (m.t === 'stepRead') { job(() => stepIn(m)); return; }
  if (m.t === 'interfere') { job(() => interfere(m)); return; }
  if (m.t !== 'build') return;
  job(async () => {
    let full = false, d = null, t0 = performance.now();
    try {
      if (m.seed && m.live) await seedOf(m);
      if (m.seed || (m.share && docFor(m)._seed)) { await seedOf(m); const sd = docFor(m); /* a part just opened: shown from the solids in its file, before the exact engine is even ready (plan 5.1.3) */
        let P = null; if (!sd._cache?.length && !sd._old?.size) try { const V = savedPicture(sd, m.upto ?? sd.activeCount()); if (V) P = packBuild(V.ctx, { topo: true, display: true, refs: V.refs }); } catch (e) { console.warn('the solids in the file could not be shown; the part is built from its features', e); sd._seed = null; }
        if (P) { self.postMessage({ t: 'built', id: m.id, data: P.data, ms: performance.now() - t0, mb: kernelMB(), perf: null, saved: true }, P.transfer); return; } }
      await ready; globalThis.__exactMore = !!m.exactMore; /* the page's Help > Exact Mirror and Text (the worker cannot read its storage) */
      t0 = performance.now(); let native = null; const { data, transfer } = await guarded(async () => { d = docFor(m); const n = d.activeCount(); full = n > 0 && (m.upto ?? n) >= n;
        const o = await onEngine(d, m, async (dd) => { const ctx = await buildSteps(dd, m.upto ?? n, m.id, !!m.live); return packBuild(ctx, { topo: true, display: true }); }); native = o.native; return o.r; }, () => (full ? (m.share ? m.key + ':' + m.part : m.key) : null));
      self.postMessage({ t: 'built', id: m.id, data, ms: performance.now() - t0, mb: kernelMB(), perf: perfOf(d, t0), native, cost: m.share ? d.features.reduce((s, f) => s + (d._perf?.get(f.uid)?.ms || 0), 0) : 0 /* what building all of it took, also when it was built earlier */ }, transfer);
    } catch (err) { if (err instanceof Stopped) self.postMessage({ t: 'cancelled', id: m.id, mb: kernelMB(), perf: perfOf(d, t0) }); else self.postMessage({ t: 'failed', id: m.id, message: String(err?.stack || err) }); }
  });
};

/** Save (plan 5.1.1): the finished build, and the ones at the freeze bar or after every feature, as they go in the part file. The build is a kept one; nothing is built again unless it was lost. */
async function solids(m) {
  try {
    await seedOf(m); const t0 = performance.now(); const d0 = docFor(m); applyParams(d0); const n0 = d0.activeCount();
    if (n0 > 0 && !d0._cache?.length && d0._seed?.covers(d0, n0, m.every)) { self.postMessage({ t: 'solids', id: m.id, solids: d0._seed.file, ms: performance.now() - t0 }); return; } /* saved again as opened */
    await ready; globalThis.__exactMore = !!m.exactMore; let d = null;
    const D = await guarded(async () => { d = docFor(m); const n = d.activeCount(); if (!n) return null;
      return (await onEngine(d, m, async (dd) => { applyParams(dd); const prints = featurePrints(dd, n); const ctx = await buildSteps(dd, n, m.id); return collectSolids(dd, ctx, n, prints, m.every); })).r; });
    const S = D && await encodeSolids(D); if (S) d._seed = await readSolids(S);
    self.postMessage({ t: 'solids', id: m.id, solids: S, ms: performance.now() - t0 });
  } catch (err) { self.postMessage({ t: 'failed', id: m.id, message: String(err?.stack || err) }); }
}

/** A feature's panel: the part built up to the feature (kept builds make it quick), the feature tried on a copy, and what
 * the panel shows: its error or warning, and the result itself (modifying features, Detailed Preview, light stand-ins) or
 * the shapes of the boss or cut. `validate` (OK) tries it in full and sends only the error. `wantBase` also sends the build
 * up to the feature, which the screen shows and picks from while the panel is open. */
async function trial(m) {
  try {
    await seedOf(m); await ready; globalThis.__exactMore = !!m.exactMore;
    const t0 = performance.now(); const { out, transfer } = await guarded(async () => (await onEngine(docOf(m), m, () => tryFeature(m))).r);
    self.postMessage({ t: 'trialed', id: m.id, data: out, ms: performance.now() - t0 }, transfer);
  } catch (err) { self.postMessage({ t: 'failed', id: m.id, message: String(err?.stack || err) }); }
}
function tryFeature(m) {
    if (m.agent) { /* the agent's add_feature / edit_feature (agent/api.js tryBuild): the same steps as on the page */
      const d = docOf(m); const f = m.feat; fillRevolveAxis(d, f.p); const r = trialFeature(d, f, m.index, m.mayFlip);
      return { out: { agent: r.error && !r.ctx ? { error: r.error } : { error: r.error, warning: r.warning, reversed: r.reversed, mesh: r.mesh, ms: r.ms, rev1: f.p.rev1, axis: f.p.axis || null } }, transfer: [] };
    }
    const d = docOf(m); const out = {}; const transfer = []; const f = m.feat; const def = FEATURES[f.type]; let ctx = null, base = null, err = null;
    try { ({ ctx, base } = d.tryStep(m.index, f, !m.validate)); } catch (e) { base = d.rebuild(m.index); ctx = base.clone(); err = e?.message || String(e); }
    const put = (k, R) => { out[k] = R.data; transfer.push(...R.transfer); };
    if (m.wantBase) put('base', packBuild(base, { topo: true, display: true }));
    if (err && m.trySide && f.type === 'cutExtrude' && f.p.sketch && /does not intersect the model/.test(err)) { const c2 = cutOtherSide(base, f); if (c2) { ctx = c2; err = null; out.flipped = true; out.rev1 = f.p.rev1; } } /* a new cut whose sketch faces away from the part starts reversed (as on the page) */
    out.err = err; out.warning = err ? null : ctx.warnings.get(f.uid) || null; out.note = err ? null : ctx.notes.get(f.uid) || null;
    out.showResult = !!(m.detailed || ['mod', 'pattern', 'ref', 'curve'].includes(def.kind) || ctx.lightShown);
    if (!err && d.color) for (const b of ctx.bodies) b.color = d.color;
    if (!err && !m.validate) { if (out.showResult) put('result', packBuild(ctx, { topo: true, display: true })); else put('shapes', packValue(previewShapes(base, ctx, f.uid))); }
    return { out, transfer };
}

/** Drawing views (ui/drawing.js): the part as the screen has it (the document as it was sent with that build, so a kept
 *  build is used again) seen along each frame, hidden lines removed by the exact engine that built it. */
async function project(m) {
  try {
    await ready; globalThis.__exactMore = !!m.exactMore;
    const t0 = performance.now();
    /* on the engine the part was built on, so its kept build is used and stays (plan 5.4.2; the native engine projects its own solids since plan 3.4) */
    const { r, native } = await guarded(() => onEngine(docOf(m), m, (d) => { const ctx = d.rebuild(m.upto ?? d.activeCount()); const bodies = ctx.bodies.filter((b) => !b.hidden); return packValue(m.frames.map((F) => projectBodies(bodies, F, (b) => ctx.topo(b)))); })); const { data, transfer } = r;
    self.postMessage({ t: 'projected', id: m.id, data, native, ms: performance.now() - t0 }, transfer);
  } catch (err) { self.postMessage({ t: 'failed', id: m.id, message: String(err?.stack || err) }); }
}

/** The shown bodies' exact solids as STEP, by the engine the part (or each of the assembly's parts) is built on. */
async function stepOut(m) {
  try {
    await ready; globalThis.__exactMore = !!m.exactMore; const write = (X) => (X.every(Boolean) ? stepWrite(X, m.schema) : { bytes: null }); let r;
    if (!m.items) ({ r } = await guarded(() => onEngine(docOf(m), m, (d) => { const L = d.rebuild(m.upto ?? d.activeCount()).bodies.filter((b) => !b.hidden); if (L.length !== m.n) throw new Error(`${L.length} bodies here, ${m.n} shown`); return write(L.map((b) => brepOf(b.geom))); })));
    else {
      for (const [part, S] of Object.entries(m.seeds || {})) { const d = partDocOf(m.key, part, m.parts[part]); if (!d._cache?.length && !d._seed) d._seed = await readSolids(S); }
      const eng = await engineFor(m);
      const make = (mode) => { const built = new Map(); let why = null; /* as Interference Detection does: every part on one engine, or all of it again in the browser engine */
        const bodiesOf = (part) => { if (!built.has(part)) { const d = partDocOf(m.key, part, m.parts[part]); setMode(d, mode && !d._nativeOff ? mode : null); useNative(mode); const ctx = d.rebuild(d.activeCount()); why = why || (mode && (nativeAborted() || d._nativeOff)) || null; built.set(part, ctx.bodies.filter((b) => !b.hidden)); } return built.get(part); };
        const place = exactPlacer((k) => { const [part, i] = k.split('#'); const b = bodiesOf(part)[+i]; return (b && brepOf(b.geom)) || null; });
        try { useNative(mode); const X = m.items.map((x) => place(x.part + '#' + x.body, x.m)); if (why) throw new Error(why); return write(X); } finally { useNative(null); } };
      r = await guarded(() => { if (eng) { try { return make(eng); } catch (e) { console.warn(`native engine: ${e?.message || e}; STEP written by the browser engine`); } } return make(null); }, () => m.key);
    }
    self.postMessage({ t: 'step', id: m.id, bytes: r.bytes, counts: r.counts }, r.bytes ? [r.bytes.buffer] : []);
  } catch (err) { self.postMessage({ t: 'failed', id: m.id, message: String(err?.message || err) }); }
}
/** Mass Properties: each body's volume and centre of mass measured carefully (kernel.js carefulMeasures), null for one with no exact solid. */
async function careful(m) {
  try {
    await ready; globalThis.__exactMore = !!m.exactMore;
    const { r } = await guarded(() => onEngine(docOf(m), m, (d) => { const L = d.rebuild(m.upto ?? d.activeCount()).bodies; if (L.length !== m.n) throw new Error(`${L.length} bodies here, ${m.n} shown`); return L.map((b) => { const X = brepOf(b.geom); return X ? carefulMeasures(X) : null; }); }));
    self.postMessage({ t: 'careful', id: m.id, bodies: r });
  } catch (err) { self.postMessage({ t: 'failed', id: m.id, message: String(err?.message || err) }); }
}
/** A STEP file's solids, for an Imported feature. */
async function stepIn(m) {
  try {
    await ready; const bytes = new Uint8Array(m.buf); const eng = await engineFor(m); let solids = null;
    if (eng) { try { solids = stepRead(bytes, eng, m.mesh); } catch (e) { console.warn(`native engine: ${e?.message || e}; STEP read by the browser engine`); } }
    if (!solids) solids = await guarded(() => stepRead(bytes, null, m.mesh));
    self.postMessage({ t: 'stepRead', id: m.id, solids }, solids.flatMap((s) => [s.bytes.buffer, ...(s.pos ? [s.pos.buffer, s.face.buffer] : [])]));
  } catch (err) { self.postMessage({ t: 'failed', id: m.id, message: String(err?.message || err) }); }
}

/** Interference Detection (asm/interference.js): each part of the assembly built here from its file (kept builds make the
 *  next check quick), its exact solids moved to where the components sit, and each pair intersected exactly. */
async function interfere(m) {
  try {
    await ready; globalThis.__exactMore = !!m.exactMore;
    for (const [part, S] of Object.entries(m.seeds || {})) { const d = partDocOf(m.key, part, m.parts[part]); if (!d._cache?.length && !d._seed) d._seed = await readSolids(S); } /* a part shown from its saved solids: its exact solid comes from them too */
    const t0 = performance.now(); let built = new Map(); const eng = await engineFor(m); let mode = eng; let why = null;
    /* the parts on the native engine when it is on (performance plan 3.3 step 1), as the assembly built them; if a part or a pair cannot stay native, the whole check is done again in the browser engine */
    const bodiesOf = (part) => { if (!built.has(part)) { const d = partDocOf(m.key, part, m.parts[part]); setMode(d, mode && !d._nativeOff ? mode : null); useNative(mode); /* (each part's mode turns the engine on afresh, which forgets an earlier part's fallback: kept in why) */ const ctx = d.rebuild(d.activeCount()); why = why || (mode && nativeAborted()) || (mode && d._nativeOff) || null; built.set(part, ctx.bodies.filter((b) => !b.hidden)); } return built.get(part); };
    const check = () => {
      const place = exactPlacer((k) => { const [part, i] = k.split('#'); const b = bodiesOf(part)[+i]; return (b && brepOf(b.geom)) || null; });
      const list = m.pairs.map((p) => { try { const XA = place(p.a.part + '#' + p.a.body, p.a.m), XB = XA && place(p.b.part + '#' + p.b.body, p.b.m); if (!XA || !XB) return { err: 'no exact solid' }; const r = exactPair(XA, XB); return r === undefined ? { err: 'the exact common failed' } : r; } catch (e) { return { err: String(e?.message || e) }; } });
      const P = packValue(list); P.disp = list.map((r) => { if (!r?.geom) return null; try { return packDisplay(r.geom, P.transfer); } catch { return null; } }); return P;
    };
    const { data, transfer, disp } = await guarded(() => { try { useNative(mode); const P = check(); why = why || (mode && nativeAborted()) || null; if (!why) return P;
      console.warn(`native engine: ${why}; interference checked again in the browser engine`); mode = null; built = new Map(); useNative(null); return check(); } finally { useNative(null); } }, () => m.key); /* a full job: its first run after a fresh start sets the memory base (when the parts had to be built here again, the base is what that needed), so it is not restarted for needing more than one part does */
    self.postMessage({ t: 'interfered', id: m.id, data, disp, ms: performance.now() - t0, mb: Math.round(kernelMB()) }, transfer);
  } catch (err) { self.postMessage({ t: 'failed', id: m.id, message: String(err?.stack || err) }); }
}
