// The native engine, as the build worker reaches it (performance plan 2.D.2): native-engine/engine/server.py, a local
// process running OpenCascade natively. Calls are synchronous, as kernel.js's are, so the feature code stays step by step:
// a worker may wait on a request (the page never may). Solids stay in the engine, known by id; only names, measures and
// (later) display meshes come back (safeguard S4). Nothing here is used by the app yet: a part switches to the native
// engine only when every kernel.js export its features use is ported (2.D.5).

/** A synchronous transport in a worker: XMLHttpRequest with async false. With no token, `url` is the app's own server
 *  (app/serve.py, /api/engine), which adds the engine's secret itself: the page never holds it. */
export function xhrSend(url, token, slot = 0, at = '') {
  return (body) => { const x = new XMLHttpRequest(); x.open('POST', url + '/call' + (slot ? `?slot=${slot}` : at ? `?at=${at}` : ''), false); /* slot k: engine k of the app's pool (plan 3.3 step 2) */ x.setRequestHeader('Content-Type', 'application/json'); if (token) x.setRequestHeader('X-2DCAD-Engine', token); x.send(body); if (x.status !== 200) throw new Error(`native engine: ${x.status} ${x.responseText}`); return x.responseText; };
}

/** The native engine as the app's server runs it (serve.py starts it with the app, where it is installed): for the build worker. */
export function appEngine(origin = globalThis.location?.origin, slot = 0) { const [o, at] = origin.split('#'); return nativeEngine(xhrSend(o + '/api/engine', null, slot, at)); } /* '#inside' or '#computer' (an iPad): which engine the solids are in, so a change of place never happens inside a build */

/** Whether the app's server has the native engine ready: { installed, ready, starting, error, engine, occt, parallel }, or
 *  { installed: false } where there is no such server (the Mac and iPad apps, a Portable file). */
export async function engineInfo(origin = globalThis.location?.origin) {
  try { const r = await fetch(origin.split('#')[0] + '/api/engine/info', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }); return r.ok ? await r.json() : { installed: false }; } catch { return { installed: false }; }
}

/** The engine's error for a call that failed in it: `failed` is an exact operation that failed (as kernel.js throws), anything else a fault. */
export class NativeError extends Error { constructor(m, failed, engine = null) { super(m); this.failed = failed; this.engine = engine; } } /* engine: 'down' or 'restarted' when the engine process stopped (plan 3.4.3) */

/** The engine behind `send` (body text -> answer text, synchronous). */
export function nativeEngine(send) {
  const stats = { calls: 0, ms: 0, engineMs: 0 };
  const call = (fn, args = {}, free = null) => { /* free: solids to let go of first, in the same call */
    const t0 = performance.now(); const r = JSON.parse(send(JSON.stringify(free?.length ? { fn, args, free } : { fn, args }))); stats.calls++; stats.ms += performance.now() - t0; stats.engineMs += r.ms || 0;
    if (!r.ok) throw new NativeError(r.error, !!r.failed, r.engine || null); return r;
  };
  return {
    stats, call, b64: toB64,
    hello: () => call('hello'),
    /** A solid sent whole, as kernel.js benchSolid gives it ({ bytes, n, faces }): for the bench and tests only (S4). */
    put: (S) => call('put', { brep: toB64(S.bytes), n: S.n, faces: S.faces }).id,
    get: (id, bare = false) => { const r = call('get', bare ? { id, bare } : { id }); return { bytes: fromB64(r.brep), n: r.n, faces: r.faces }; },
    /** kernel.js booleanExact on two solids in the engine: { id, ids (each face's name in the solid's order), volume }. */
    boolean: (a, b, op, fuzzy = 0, quick = false) => call('booleanExact', { a, b, op, fuzzy, quick }),
    /** kernel.js filletExact: edges as their places among the solid's edges, in explorer order. Same answer as boolean. */
    fillet: (id, edges, r, uid) => call('filletExact', { id, edges, r, uid }),
    /** A question about solids in the engine (touchesExact, isValidExact, boxExact, volumeOf, planeOfFace, exactRefs, circlesOf), answered as plain data. */
    ask: (q, ids, args = []) => call('ask', { q, ids, args }).value,
    /** kernel.js extrudeExact / revolveExact / loftExact on their plain data (profilePieces): a new solid, answered as boolean. */
    make: (fn, args) => call(fn, { args }),
    /** The display mesh of a solid in the engine: { pos: Float32Array (9 per triangle), ids (each triangle's face name), mended, volume }. */
    meshMany: (list) => call('meshMany', { list }).meshes.map((r) => { const b = fromB64(r.pos); return { ...r, pos: new Float32Array(b.buffer, b.byteOffset, b.byteLength / 4) }; }),
    mesh: (id, coarse = false, coarseIds = []) => { const r = call('mesh', { id, coarse, coarseIds }); const b = fromB64(r.pos); return { ...r, pos: new Float32Array(b.buffer, b.byteOffset, b.byteLength / 4) }; },
    /** The screen copy at Image Quality factor k (performance plan 4.4): meshed from a copy of the solid, which keeps its own triangles. { pos, ids }. */
    dispMesh: (id, k, coarse = false, coarseIds = []) => { const r = call('dispMesh', { id, k, coarse, coarseIds }); const b = fromB64(r.pos); return { ...r, pos: new Float32Array(b.buffer, b.byteOffset, b.byteLength / 4) }; },
    measure: (id, area = false) => call('measure', { id, area }),
    free: (ids) => call('free', { ids }),
    engineStats: () => call('stats'),
    reset: () => call('reset'),
  };
}

const toB64 = (u8) => { let s = ''; for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode(...u8.subarray(i, i + 0x8000)); return btoa(s); };
const fromB64 = (b) => { const s = atob(b); const u = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) u[i] = s.charCodeAt(i); return u; };
