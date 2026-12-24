// Long toolpaths off the page's thread (performance plan 5.4.1). A pocket with many islands or passes takes seconds to
// minutes; it is computed in a worker (the build worker's code, started under the name 'cam', without the geometry engine)
// by the same buildOperation on the same numbers, so the moves are the same to the last bit. Every result is kept by what
// it was made from, so a rebuild, a redraw or another operation's change does not compute it again.
import { buildOperation } from './toolpath.js';

const KINDS = ['rapid', 'plunge', 'cut'];
/** The moves of a result as flat arrays, for postMessage. */
export function packMoves(r) { const n = r.moves.length, p = new Float64Array(n * 3), k = new Uint8Array(n); r.moves.forEach((m, i) => { p[i * 3] = m.x; p[i * 3 + 1] = m.y; p[i * 3 + 2] = m.z; k[i] = KINDS.indexOf(m.k); }); return { p, k, error: r.error }; }
export function unpackMoves({ p, k, error }) { const moves = new Array(k.length); for (let i = 0; i < k.length; i++) moves[i] = { x: p[i * 3], y: p[i * 3 + 1], z: p[i * 3 + 2], k: KINDS[k[i]] }; return { moves, error }; }

/** What buildOperation reads, and nothing else: the key a result is kept by. */
export function pathInput(op, tool, job) {
  const O = {}; for (const k of ['type', 'top', 'start', 'depth', 'allow', 'tabs', 'strategy', 'stepover', 'side', 'loops', 'islands', 'paths', 'points']) if (op[k] !== undefined) O[k] = op[k];
  return { op: O, tool: tool && { d: tool.d, zPass: tool.zPass, ramp: tool.ramp }, job: { clearance: job.clearance, safe: job.safe, climb: job.climb } };
}
/** Whether an operation may take long enough to notice (over about 20 ms on the Mac mini): only pockets do. */
export function isLong({ op, tool }) {
  if (op.type !== 'pocket' || !(tool?.d > 0)) return false; let n = 50, w = 0; const step = tool.d * Math.min(0.95, Math.max(0.05, (op.stepover ?? 75) / 100));
  for (const l of [...(op.loops || []), ...(op.islands || [])]) n += l.length;
  for (const l of op.loops || []) { let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity; for (const [x, y] of l) { x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y); } w = Math.max(w, op.strategy === 'Contour' ? Math.min(x1 - x0, y1 - y0) / 2 : (y1 - y0) / 100); }
  return (n * w) / step > 1000;
}

export class PathBuilder {
  static IDLE_MS = 60000; static KEEP = 60;
  /** `spawn()` makes the worker, or gives null where there is none (then everything is computed at once, as before); `onDone()` after each result. */
  constructor(spawn, onDone) { this.spawn = spawn; this.onDone = onDone; this.kept = new Map(); this.queue = new Map(); this.running = null; this.stopped = new Set(); this.n = 0; this.w = null; this.broken = false; }
  _keep(sig, r) { this.kept.delete(sig); this.kept.set(sig, r); for (const k of this.kept.keys()) { if (this.kept.size <= Math.max(PathBuilder.KEEP, (this.wanted?.size || 0) + 5)) break; if (!this.wanted?.has(k)) this.kept.delete(k); } return r; }
  /** The result of an operation. With `later`, a long one not computed yet is sent to the worker and { moves: [], pending: true } is given for now. */
  get(op, tool, job, later = false) {
    const I = pathInput(op, tool, job), sig = JSON.stringify(I); const have = this.kept.get(sig); if (have) return this._keep(sig, have);
    if (later) { if (this.stopped.has(sig)) return { moves: [], stopped: true, sig, error: 'The toolpath was stopped. Edit the operation, Simulate or Save G-code to compute it' }; if (!this.broken && isLong(I) && this._worker()) { if (this.running?.sig !== sig) this.queue.set(sig, { sig, I, name: op.name }); return { moves: [], error: null, pending: true, sig }; } }
    return this._keep(sig, buildOperation(I.op, I.tool, I.job));
  }
  _worker() {
    if (this.w) return this.w; const w = this.spawn(); if (!w) { this.broken = true; return null; } this.w = w;
    w.onmessage = (e) => { const m = e.data; if (m.t !== 'cam' || m.id !== this.running?.id) return; const { sig } = this.running; this.running = null; this._keep(sig, m.failed ? { moves: [], error: m.failed } : unpackMoves(m)); this._next(); this.onDone(); };
    w.onerror = (e) => { console.warn('toolpaths are computed on the page:', e?.message); this._end(); this.broken = true; this.queue.clear(); this.onDone(); };
    return w;
  }
  _end() { clearTimeout(this.idle); this.w?.terminate(); this.w = null; this.running = null; }
  _next() {
    clearTimeout(this.idle); if (this.running) return; const J = this.queue.values().next().value;
    if (!J) { if (this.w) { this.idle = setTimeout(() => this._end(), PathBuilder.IDLE_MS); this.idle.unref?.(); } return; }
    this.queue.delete(J.sig); this.running = { ...J, id: ++this.n, t0: performance.now() }; this._worker().postMessage({ t: 'cam', id: this.n, ...J.I });
  }
  /** Only these are still needed: what else waits is dropped, and what else runs is stopped. Then the next one starts. */
  want(sigs) { this.wanted = sigs; for (const s of this.queue.keys()) if (!sigs.has(s)) this.queue.delete(s); if (this.running && !sigs.has(this.running.sig)) this._end(); this._next(); }
  get busy() { return !!this.running || this.queue.size > 0; }
  /** Cancel: what runs and waits is not computed until it is asked for again (retry). */
  cancel() { for (const J of [this.running, ...this.queue.values()]) if (J) this.stopped.add(J.sig); this.queue.clear(); this._end(); this.onDone(); }
  retry() { this.stopped.clear(); }
}
