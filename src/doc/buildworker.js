// The page's side of the build worker (performance plan 2.B, src/worker/build-worker.js). On by default since plan 2.C;
// Help > "Build in Background" turns it off. Parts and assembly parts build in it (see app.js exactWorker).
import { unpackBuild, unpackValue } from './pack.js';
import { unpackDisplay } from '../view/display.js';
import { exactMore } from './features.js';
import { VERSION } from '../version.js';

const KEY = '2dcadcam.buildWorker';
/* On unless turned off (plan 2.C). '1' and '0' were the 2.B test setting's values: both now mean on, so a tab where a test
   unticked it does not stay off; only 'off', written when Help > Build in Background is unticked, turns it off. */
export const workerWanted = () => { try { return globalThis.localStorage?.getItem(KEY) !== 'off'; } catch { return true; } };
export const setWorkerWanted = (on) => { try { localStorage.setItem(KEY, on ? 'on' : 'off'); } catch { /* no storage */ } };

/* Help > Native Engine (performance plan 2.D.5): parts build on the native engine (native-engine/, OpenCascade on all cores)
   when the app's server has it (app/serve.py on a computer). On by default since 2026.12.19g (the owner: "Turn it on", after the four
   conditions of performance plan 0.2): only 'unticked', written when the user unticks it, turns it off. The 'off' an earlier
   version wrote (it was off unless ticked, and testers unticked it) does not count. Shown only where the engine is there. */
const NKEY = '2dcadcam.nativeEngine';
export const nativeWanted = () => { try { return globalThis.localStorage?.getItem(NKEY) !== 'unticked'; } catch { return true; } };
export const setNativeWanted = (on) => { try { localStorage.setItem(NKEY, on ? 'on' : 'unticked'); } catch { /* no storage */ } };
/** What the app's server says about the native engine ({ installed, ready, ... }); { installed: false } until it has answered, and where there is no such server. */
export let nativeInfo = { installed: false };
/* Asked of app/serve.py, or of the Mac app (cad2d://, performance plan 6.2). The Mac app downloads the engine's runtime the
   first time it starts (its answer then carries runtime: 'downloading' or 'checking'): asked again every 15 s until it is there. */
let askT = 0;
const askEngine = () => import('../geom/native.js').then(({ engineInfo }) => engineInfo()).then((i) => {
  nativeInfo = i || { installed: false };
  if (nativeInfo.computer && (nativeInfo.inside || !nativeInfo.installed)) { clearTimeout(askT); askT = setTimeout(askEngine, 60000); } /* an iPad whose computer is not on now: used once it is */
  if (!nativeInfo.installed && /^(missing|downloading|checking)$/.test(nativeInfo.runtime || '')) setTimeout(askEngine, 15000);
}, () => {});
/** Asked again now (Help > Native Engine on a Computer... changed what is there). */
export const askEngineNow = () => askEngine().then(() => nativeInfo);
if (/^(https?|cad2d):$/.test(globalThis.location?.protocol || '')) askEngine();
/** Where parts are built now, in a few words, for the agent's performance report. */
export const builtBy = (last) => { const I = nativeInfo, at = I.inside ? `the iPad's own native engine${I.computer ? ` (the computer at ${I.computer} is not answering: ${I.away || 'no answer'})` : ''}` : I.computer ? `the native engine of the computer at ${I.computer}` : 'the native engine'; if (last?.used) return at; const why = last?.why || (I.computer && !I.installed ? `${at} is not answering: ${I.error || 'no answer'}` : I.inside_error ? `the iPad's own native engine: ${I.inside_error}` : ''); return `the browser engine${why ? ` (${why})` : ''}`; };
export const nativeAsked = () => (nativeWanted() && nativeInfo.installed ? globalThis.location.origin + (nativeInfo.canLink ? (nativeInfo.inside ? '#inside' : '#computer') : '') : false); /* where the engine is: a worker made from the one-file app cannot tell its page's address itself */

/** Where the worker's code is: inside the one-file app, or the bundle next to index.html when served (mac-build/build-portable.mjs writes both). */
function workerURL() {
  const s = globalThis.document?.getElementById?.('build-worker-src'); if (s) return URL.createObjectURL(new Blob([s.textContent], { type: 'text/javascript' }));
  const u = new URL('../../build-worker.js', import.meta.url); u.searchParams.set('v', VERSION + '-' + (globalThis.__workerStamp ?? '')); return u.href; /* a new version never runs an old worker the browser kept */
}

/** A worker for toolpaths only (cam/pathworker.js), or null when Build in Background is off or there are no workers here. */
export const camWorker = () => { if (typeof Worker === 'undefined' || !workerWanted()) return null; try { return new Worker(workerURL(), { type: 'module', name: 'cam' }); } catch { return null; } };

/** How many engines the app's server may run (its pool, plan 3.3 step 2) when parts build natively; 1 otherwise. */
export const nativePool = () => (nativeAsked() ? Math.max(1, nativeInfo.pool || 1) : 1);

export class BuildWorker {
  /** `slot`: which engine of the app's pool this worker uses (0: the page's own worker; k > 0: a part worker, plan 3.3 step 3). Its message ids start at slot x 1e9, so ids are unique across workers. */
  constructor(slot = 0) {
    this.slot = slot; this.n = slot * 1e9; this.waits = new Map(); this.keys = new WeakMap(); this.nextKey = 0; this.broken = null; this._start();
  }
  _start() {
    const w = (this.w = new Worker(workerURL(), { type: 'module' }));
    w.onmessage = (e) => { if (w === this.w) this._message(e.data); };
    w.onerror = (e) => { if (w !== this.w) return; this.broken = e.message || 'the build worker did not start'; for (const [, x] of this.waits) x.rej(new Error(this.broken)); this.waits.clear(); };
  }
  /** Sends job `id`, kept with its wait so it can be sent again to a new worker (_stopNow). `seed`: the solids that go with it, worked out at each sending. */
  _post(id, m, seed = null) { const w = this.waits.get(id); if (w) { w.m = m; w.seed = seed; } this._headNow(); this.w?.postMessage({ ...m, ...(seed ? seed() : null) }); } /* no worker while it is being replaced: sent when the new one is there */
  /** The job under way: the worker does them in the order they were sent. */
  _headNow() { const id = this.waits.keys().next().value; if (id !== this._headId) { this._headId = id; this._headAt = performance.now(); } return id; }
  /** The solids saved in the document's file (doc/solids.js), sent to the worker once. */
  _seed(doc) { const S = doc._saved || null; const M = (this.sentSeeds ||= new WeakMap()); if (!S || M.get(doc) === S) return undefined; M.set(doc, S); return S; }
  /** The same for a part of assembly `asm`: its saved solids `S`, once. */
  _partSeed(asm, part, S) { if (!S) return undefined; const M = (this.sentParts ||= new Map()), k = this.key(asm) + ':' + part; if (M.get(k) === S) return undefined; M.set(k, S); return S; }
  key(doc) { if (!this.keys.has(doc)) this.keys.set(doc, ++this.nextKey); return this.keys.get(doc); }
  _message(m) {
    if (m.t === 'restarted') { this.restarts = (this.restarts || 0) + 1; this.onRestart?.(m); return; } /* the worker started its exact engine afresh (worker/build-worker.js guarded) */
    if (m.t === 'file') { fetch(m.url).then(async (r) => { const buf = await r.arrayBuffer(); this.w?.postMessage({ t: 'file', id: m.id, buf, status: r.status, url: m.url }, [buf]); }, () => this.w?.postMessage({ t: 'file', id: m.id, buf: new ArrayBuffer(0), status: 404 })); return; }
    if (m.t === 'progress') { this.onProgress?.(m); return; } /* which feature a build is on (Progress and Cancel) */
    const w = this.waits.get(m.id); if (!w) return; this.waits.delete(m.id); this._headNow();
    if (m.native !== undefined) { this.lastNative = m.native; if (m.native?.used) this._toldNative = null; /* told again if it leaves again */ if (m.native && !m.native.used && m.native.why !== this._toldNative) { this._toldNative = m.native.why; this.onNative?.(m.native); } } /* Native Engine: whether the last build used it, and why not */
    if (m.t === 'cancelled') { this.lastMB = m.mb; const e = new Error('The rebuild was stopped'); e.cancelled = true; e.perf = m.perf; e.mb = m.mb; w.rej(e); return; }
    if (m.t === 'failed') { w.rej(new Error(m.message)); return; }
    if (m.t === 'trialed') { const D = m.data; const t0 = performance.now(); const r = { ...D, base: D.base && unpackBuild(D.base, w.doc), result: D.result && unpackBuild(D.result, w.doc), shapes: D.shapes && unpackValue(D.shapes), ms: m.ms }; r.unpackMs = performance.now() - t0; w.res(r); return; }
    if (m.t === 'solids') { if (m.solids && w.doc) (this.sentSeeds ||= new WeakMap()).set(w.doc, m.solids); w.res(m); return; } /* the worker has them already */
    if (m.t === 'step') { w.res({ bytes: m.bytes, counts: m.counts }); return; }
    if (m.t === 'careful') { w.res(m.bodies); return; }
    if (m.t === 'stepRead') { w.res(m.solids); return; }
    if (m.t === 'projected') { w.res(unpackValue(m.data)); return; }
    if (m.t === 'interfered') { this.lastMB = m.mb; const out = unpackValue(m.data); out.forEach((r, i) => { const D = m.disp?.[i]; if (r?.geom && D) r.disp = unpackDisplay(D); }); out.ms = m.ms; out.mb = m.mb; w.res(out); return; } /* disp: the shaded copy, made in the worker */
    if (m.data.topoErrors) console.warn('build worker: faces and edges not sent:', m.data.topoErrors.join('; '));
    { const F = (this.fullMs ||= new Map()), k = w.m?.key; if (!m.saved && m.ms > (F.get(k) || 0)) F.set(k, m.ms); } /* each document's longest build: what stopping the engine by force may cost again (_watch) */
    const t0 = performance.now(); const ctx = unpackBuild(m.data, w.doc);
    ctx._wjson = w.json; ctx._wupto = w.upto; ctx._wdoc = w.doc; /* what it was built from: drawing views are projected from the same (project) */
    this.lastMB = m.mb; w.res({ ctx, ms: m.ms, mb: m.mb, perf: m.perf, saved: !!m.saved, cost: m.cost || 0, unpackMs: performance.now() - t0 });
  }
  /** Builds `doc` up to `upto` in the worker: a promise of { ctx, ms }. The worker builds one at a time, in order. */
  build(doc, upto, { live = false } = {}) {
    if (this.broken) return Promise.reject(new Error(this.broken)); this._dropCareful();
    const id = ++this.n; const drop = !!doc._dropAll; doc._dropAll = false;
    const json = doc.toJSON(); delete json.versions;
    const p = new Promise((res, rej) => { this.waits.set(id, { res, rej, doc, json, upto }); this._post(id, { t: 'build', id, key: this.key(doc), json, upto, drop, live, exactMore: exactMore(), native: nativeAsked(), slot: this.slot }, () => ({ seed: this._seed(doc) })); });
    p.id = id; return p; /* for cancel(id) */
  }
  /** The solids to save in the file for `json` (doc/solids.js): a promise of { solids, ms }. `every`: the build after every feature too. */
  solids(doc, json, every = false) {
    if (this.broken) return Promise.reject(new Error(this.broken));
    const id = ++this.n; const drop = !!doc._dropAll; doc._dropAll = false;
    return new Promise((res, rej) => { this.waits.set(id, { res, rej, doc }); this._post(id, { t: 'solids', id, key: this.key(doc), json, every, drop, exactMore: exactMore(), native: nativeAsked(), slot: this.slot }, () => ({ seed: this._seed(doc) })); });
  }
  /** Asks the worker to stop build `id` before its next feature: that build's promise then fails with `cancelled` set. An engine
   *  in the middle of a step cannot be asked anything (a Shell on a knurl ran for 14 minutes: Windows 21h): when it has not
   *  stopped after CANCEL_MS, it is ended (_stopNow). A build still waiting its turn is stopped at once. */
  cancel(id) { this._drop(id, () => BuildWorker.CANCEL_MS); }
  /** Nobody needs the answer of `id` any more (its panel was closed, its value changed, its document closed): the same, but the
   *  engine is ended only once the job has run for as long as building everything again could take, so a slow one just finishes. */
  abandon(id, closed = false) { const k = this.waits.get(id)?.m?.key; this._drop(id, (ran) => (ran >= Math.max(BuildWorker.ABANDON_MS, (!closed && this.fullMs?.get(k)) || 0) ? BuildWorker.CANCEL_MS / 2 : Infinity)); }
  /** A closed document's jobs, except the solids a Save is waiting for. */
  abandonDoc(doc) { for (const [id, w] of [...this.waits]) if ((w.doc === doc || w.asm === doc) && w.m?.t !== 'solids') this.abandon(id, true); }
  _drop(id, patience) {
    const w = this.waits.get(id); if (!w) return; w.patience = patience; w.off ??= performance.now(); this.w?.postMessage({ t: 'cancel', id });
    if (this._headNow() !== id) w.rej(stopped()); /* not begun: over for the page now; the worker answers for it when its turn comes */
    if (!this._watchT) this._watchT = setInterval(() => this._watch(), 250);
  }
  _watch() {
    const id = this._headNow(), w = this.waits.get(id), now = performance.now();
    if (![...this.waits.values()].some((x) => x.patience)) { clearInterval(this._watchT); this._watchT = null; return; }
    if (w?.patience && now - Math.max(w.off, this._headAt) >= w.patience(now - this._headAt)) this._stopNow();
  }
  /** Ends the worker, and its native engine, whatever they are doing, and goes on with a new one: the dropped jobs fail as
   *  cancelled, the others are sent again. What was built is lost with them; the next build starts from the solids in the
   *  document's file where it has them, else from its first feature. */
  async _stopNow() {
    clearInterval(this._watchT); this._watchT = null; const old = this.w; this.w = null; old.terminate(); let native = false;
    for (const [id, w] of [...this.waits]) { native = native || !!w.m?.native; if (!w.patience) continue; this.waits.delete(id); w.rej(stopped(true)); }
    this.sentSeeds = null; this.sentParts = null; this._headId = undefined; this.stops = (this.stops || 0) + 1; this.onStop?.();
    if (native) { try { await fetch(`/api/engine/stop?slot=${this.slot}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}', signal: AbortSignal.timeout(15000) }); } catch (e) { console.warn('stopping the engine:', e); } }
    if (this.broken) return; /* closed meanwhile */
    try { this._start(); } catch (e) { this.broken = e?.message || 'the build worker did not start'; for (const [, w] of this.waits) w.rej(new Error(this.broken)); this.waits.clear(); return; }
    for (const [id, w] of [...this.waits]) { if (w.patience) { this.waits.delete(id); continue; } this._post(id, w.m, w.seed); }
  }
  /** A part of assembly `asm` (key `part`, its file `json`), built for the assembly: a promise of { ctx, ms, mb }, unpacked into `doc` (AssemblyDoc.newPartDoc). The worker uses the part's own build when it has the same file built. */
  buildPart(asm, part, json, doc, { solids = null, drop = false } = {}) { /* solids: the ones saved for it (plan 5.2): shown from them when they fit. drop: built from its features afresh (Set to Resolved) */
    if (this.broken) return Promise.reject(new Error(this.broken));
    const id = ++this.n;
    const p = new Promise((res, rej) => { this.waits.set(id, { res, rej, doc, asm }); this._post(id, { t: 'build', id, key: 'asm' + this.key(asm), part, share: true, json, drop, exactMore: exactMore(), native: nativeAsked(), slot: this.slot }, () => ({ seed: this._partSeed(asm, part, solids) })); /* on the native engine, as parts are (plan 3.3 step 1) */ });
    p.id = id; return p; /* for cancel(id) */
  }
  /** The solids to keep for part `part` of assembly `asm`, just built here from `json`: a promise of { solids, ms }. */
  partSolids(asm, part, json) {
    if (this.broken) return Promise.reject(new Error(this.broken));
    const id = ++this.n;
    return new Promise((res, rej) => { this.waits.set(id, { res, rej }); this._post(id, { t: 'solids', id, key: 'asm' + this.key(asm), part, share: true, json, exactMore: exactMore(), native: nativeAsked(), slot: this.slot }); });
  }
  /** A feature's panel (worker/build-worker.js trial): `feat` = { uid, type, name, p } tried on `doc` built up to `index`. A promise of { base?, err, warning, showResult, result?, shapes?, flipped, rev1 }. */
  trial(doc, index, feat, opts = {}) {
    if (this.broken) return Promise.reject(new Error(this.broken)); this._dropCareful();
    const id = ++this.n; const drop = !!doc._dropAll; doc._dropAll = false;
    const json = doc.toJSON(); delete json.versions;
    const p = new Promise((res, rej) => { this.waits.set(id, { res, rej, doc }); this._post(id, { t: 'trial', id, key: this.key(doc), json, index, feat, drop, exactMore: exactMore(), native: nativeAsked(), slot: this.slot, ...opts }, () => ({ seed: this._seed(doc) })); });
    p.id = id; return p; /* for abandon(id) */
  }
  /** Drawing views of a build this worker made (`ctx` from build): a promise of [{ vis, hid, tan, box }], one per frame {n, x}. */
  project(ctx, frames) {
    if (this.broken) return Promise.reject(new Error(this.broken));
    if (!ctx._wjson) return Promise.reject(new Error('not a build from the worker'));
    const id = ++this.n;
    return new Promise((res, rej) => { this.waits.set(id, { res, rej, doc: ctx._wdoc }); this._post(id, { t: 'project', id, key: this.key(ctx._wdoc), json: ctx._wjson, upto: ctx._wupto, frames: frames.map((F) => ({ n: [...F.n], x: [...F.x] })), exactMore: exactMore(), native: nativeAsked(), slot: this.slot }); });
  }
  /** The n shown bodies of a build this worker made, as STEP (io/stepexact.js): a promise of { bytes, counts }, bytes null when one has no exact solid. */
  step(ctx, n, schema) { return this._ask({ t: 'step', key: this.key(ctx._wdoc), json: ctx._wjson, upto: ctx._wupto, n, schema }, ctx._wdoc); }
  /** The volume and centre of mass of all n bodies of a build this worker made, measured carefully (Mass Properties): a promise of [{ volume, centre } | null]. It can take many seconds: a new build or preview of the document drops it (_dropCareful). */
  careful(ctx, n) { return this._ask({ t: 'careful', key: this.key(ctx._wdoc), json: ctx._wjson, upto: ctx._wupto, n }, ctx._wdoc); }
  _dropCareful() { for (const [id, w] of [...this.waits]) if (w.m?.t === 'careful' && !w.patience) this.abandon(id); }
  /** The same for an assembly: `items` [{ part, body, m }] say which body of which part goes where. */
  stepAssembly(asm, parts, items, schema, solids = {}) { return this._ask({ t: 'step', key: 'asm' + this.key(asm), parts, items, schema }, undefined, () => ({ seeds: this._partSeeds(asm, solids) })); }
  /** The exact solids of a STEP file (an ArrayBuffer, copied to the worker). */
  stepRead(buf, mesh = false) { return this._ask({ t: 'stepRead', buf, mesh }); }
  _partSeeds(asm, solids) { return Object.fromEntries(Object.entries(solids).map(([k, S]) => [k, this._partSeed(asm, k, S)]).filter((x) => x[1])); }
  _ask(m, doc, seed = null) {
    if (this.broken) return Promise.reject(new Error(this.broken));
    const id = ++this.n; return new Promise((res, rej) => { this.waits.set(id, { res, rej, doc }); this._post(id, { ...m, id, exactMore: exactMore(), native: nativeAsked(), slot: this.slot }, seed); });
  }
  /** Interference Detection (asm/interference.js findInterferencesInWorker): `parts` { partKey: json }, `pairs` [{ a: { part, body, m }, b }]. A promise of one { volume, geom } or { err } per pair. */
  interfere(asm, parts, pairs, solids = {}) { /* solids: saved ones by part, so a part only shown from them need not be built (plan 5.2.2) */
    if (this.broken) return Promise.reject(new Error(this.broken));
    const id = ++this.n;
    return new Promise((res, rej) => { this.waits.set(id, { res, rej }); this._post(id, { t: 'interfere', id, key: 'asm' + this.key(asm), parts, pairs, exactMore: exactMore(), native: nativeAsked(), slot: this.slot }, () => ({ seeds: this._partSeeds(asm, solids) })); });
  }
  forget(doc) { if (this.keys.has(doc)) this.w?.postMessage({ t: 'forget', key: this.keys.get(doc) }); }
  /** Whether it has work under way. */
  get busy() { return this.waits.size > 0; }
  /** Ends the worker (a part worker idle for a while): what was still waiting fails as cancelled. Its engine's solids are freed by the engine when the next worker of that slot starts afresh. */
  close() { this.w?.terminate(); clearInterval(this._watchT); this._watchT = null; this.broken = 'closed'; for (const [, w] of this.waits) w.rej(stopped()); this.waits.clear(); }
}
BuildWorker.CANCEL_MS = 3000; BuildWorker.ABANDON_MS = 5000;
/** The error of a job that was stopped; `hard`: by ending the engine, so what it had built is gone. */
const stopped = (hard = false) => { const e = new Error('The rebuild was stopped'); e.cancelled = true; e.hard = hard; return e; };
