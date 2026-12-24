// Saved solids in the part file (performance plan 5.1, as SOLIDWORKS keeps the finished solid in its file): opening shows
// the part at once, without building its features again. The file's `solids` holds the finished build (each body's exact
// solid, its triangles in compact form, the sketches, planes and errors, and the solids of its feature tools, which
// patterns copy), the build at the freeze bar, and with "Save every feature's solid" the build after every feature.
// Each saved build carries a fingerprint of every feature up to it; it is used only while they are the same, like a kept
// build (doc.js rebuildSteps): the rebuild goes on from the last one that still fits. A file that does not fit is built as before.
//   { v, engine, every, data }: data is base64 of a deflated block: [length][JSON][arrays], arrays named by place in the JSON.
import * as THREE from 'three';
import { BuildCtx, setPackedRefs } from './doc.js';
import { packValue, unpackValue } from './pack.js';
import { applyParams } from './params.js';
import { makeGeom } from '../geom/mesh.js';
import { brepOf, exactRefs, exactMeasures, setPackedMeasures, meshExact, saveSolid, loadSolid, bindSolid, coarseOf, markCoarse, engineMark, isNativeSolid } from '../geom/kernel.js';

/** Raised when the format, or what a feature builds, changes so that solids saved before must not be used. */
export const SOLIDS_V = 5;
/** The versions that can still be read: 1 (21f-21i) wrote each solid whole. When a feature builds differently, leave only the new one here. */
const READS = [1, 2, 3, 4, 5]; /* before 3, an elliptical hole was made wrong, and before 5 a cut diamond knurl at some sizes (before 4 its grooves, before 5 hair-thin edges and small gaps in its picture): match() leaves out what such a file saved from its first one on */
const MAPS = ['planes', 'axes', 'points', 'csys', 'sketches', 'curves', 'threads', 'knurls', 'errors', 'warnings', 'featBodies'];

/** A fingerprint of features [0..i] for each i < n (two 32-bit hashes of their whole contents, each going on from the one before). */
export function featurePrints(doc, n) {
  const out = []; let a = 0xdeadbeef, b = 0x41c6ce57;
  for (let i = 0; i < n; i++) { const f = doc.features[i]; const s = JSON.stringify([f.uid, f.type, f.p, !!f.suppressed]);
    for (let k = 0; k < s.length; k++) { const c = s.charCodeAt(k); a = Math.imul(a ^ c, 2654435761); b = Math.imul(b ^ c, 1597334677); a ^= a >>> 15; b ^= b >>> 13; }
    out.push(`${(a >>> 0).toString(36)}.${(b >>> 0).toString(36)}.${s.length}`); }
  return out;
}

// ---------- triangles in compact form ----------
/** Each different point once (bit for bit), three places per triangle, and the face names as runs. Null when a triangle's corners name different faces. */
function packMesh(g) {
  const p = g.attributes.position.array, f = g.attributes.faceId.array; const n = p.length / 3; const bits = new Uint32Array(p.buffer, p.byteOffset, p.length);
  let size = 16; while (size < n * 2) size *= 2; const table = new Int32Array(size).fill(-1), idx = new Uint32Array(n), first = []; let m = 0;
  for (let i = 0; i < n; i++) { const x = bits[i * 3], y = bits[i * 3 + 1], z = bits[i * 3 + 2]; let h = (Math.imul(x, 73856093) ^ Math.imul(y, 19349663) ^ Math.imul(z, 83492791)) >>> 0; h = (h ^ (h >>> 15)) & (size - 1);
    for (;;) { const k = table[h]; if (k < 0) { table[h] = m; first.push(i); idx[i] = m++; break; } const o = first[k] * 3; if (bits[o] === x && bits[o + 1] === y && bits[o + 2] === z) { idx[i] = k; break; } h = (h + 1) & (size - 1); } }
  const pts = new Float32Array(m * 3); first.forEach((i, k) => { pts[k * 3] = p[i * 3]; pts[k * 3 + 1] = p[i * 3 + 1]; pts[k * 3 + 2] = p[i * 3 + 2]; });
  const ids = [], runs = []; for (let t = 0; t < n / 3; t++) { const id = f[t * 3]; if (f[t * 3 + 1] !== id || f[t * 3 + 2] !== id) return null; if (ids.length && ids[ids.length - 1] === id) runs[runs.length - 1]++; else { ids.push(id); runs.push(1); } }
  /* idx as steps back from the next new point, its bytes sorted by place: deflates to half */ const d = new Int32Array(n); let hi = 0; for (let i = 0; i < n; i++) { d[i] = hi - idx[i]; if (idx[i] === hi) hi++; }
  return { pts, idx: shuffle(new Uint8Array(d.buffer)), ids: Float64Array.from(ids), runs: Uint32Array.from(runs) };
}
const shuffle = (b) => { const o = new Uint8Array(b.length), c = b.length / 4; for (let i = 0; i < c; i++) for (let k = 0; k < 4; k++) o[k * c + i] = b[i * 4 + k]; return o; };
const unshuffle = (b) => { const o = new Uint8Array(b.length), c = b.length / 4; for (let i = 0; i < c; i++) for (let k = 0; k < 4; k++) o[i * 4 + k] = b[k * c + i]; return o; };
function unpackMesh(M) {
  const idx = new Int32Array(unshuffle(M.idx).buffer); let hi = 0; for (let i = 0; i < idx.length; i++) { idx[i] = hi - idx[i]; if (idx[i] === hi) hi++; }
  const n = idx.length, p = new Float32Array(n * 3), f = new Float32Array(n); for (let i = 0; i < n; i++) { const k = idx[i] * 3; p[i * 3] = M.pts[k]; p[i * 3 + 1] = M.pts[k + 1]; p[i * 3 + 2] = M.pts[k + 2]; }
  let at = 0; for (let r = 0; r < M.runs.length; r++) { const e = at + M.runs[r] * 3; f.fill(M.ids[r], at, e); at = e; }
  return makeGeom(p, f);
}

// ---------- a block of JSON and arrays ----------
const KINDS = { Float32Array, Float64Array, Int32Array, Uint32Array, Uint8Array, Uint16Array, Int8Array, Int16Array };
function toBytes(value) {
  const parts = []; let at = 0;
  const json = new TextEncoder().encode(JSON.stringify(value, (k, v) => { if (!ArrayBuffer.isView(v)) return v; const b = new Uint8Array(v.buffer, v.byteOffset, v.byteLength); const r = { $arr: v.constructor.name, o: at, n: v.length }; parts.push([at, b]); at += (b.length + 7) & ~7; return r; }));
  const start = (4 + json.length + 7) & ~7; const out = new Uint8Array(start + at); new DataView(out.buffer).setUint32(0, json.length, true); out.set(json, 4); for (const [o, b] of parts) out.set(b, start + o); return out;
}
function fromBytes(u8) {
  const n = new DataView(u8.buffer, u8.byteOffset).getUint32(0, true); const start = (4 + n + 7) & ~7;
  return JSON.parse(new TextDecoder().decode(u8.subarray(4, 4 + n)), (k, v) => { if (!v || typeof v !== 'object' || !v.$arr) return v; const T = KINDS[v.$arr]; if (!T) throw new Error(`unknown array ${v.$arr}`); const a = u8.byteOffset + start + v.o; return new T(u8.buffer.slice(a, a + v.n * T.BYTES_PER_ELEMENT)); });
}
const through = async (u8, S) => new Uint8Array(await new Response(new Blob([u8]).stream().pipeThrough(S)).arrayBuffer());
const toB64 = (u8) => { let s = ''; for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode(...u8.subarray(i, i + 0x8000)); return btoa(s); };
const fromB64 = (b) => { const s = atob(b); const u = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) u[i] = s.charCodeAt(i); return u; };

// ---------- repeats kept once ----------
/* The solid after one feature is nearly the one after the feature before, byte for byte, but far past the 32 KB deflate looks
   back: with every feature's solid a holder part was 37 MB from the browser engine. All solids in one row, a stretch seen before is
   written as "copy from there": 3.8 MB of data for 28 (and 1.3 for 7.2 from the native engine). `ops`: [new bytes, copy from, copy length]... */
const WIN = 32, STEP = 16, MUL = 0x01000193;
export function squeeze(u8) {
  const n = u8.length, bits = Math.max(12, Math.min(22, Math.ceil(Math.log2(n / STEP + 1)) + 1)); const seen = new Int32Array(1 << bits).fill(-1); let top = 1; for (let i = 0; i < WIN - 1; i++) top = Math.imul(top, MUL);
  const slot = (h) => Math.imul(h ^ (h >>> 15), 2654435761) >>> (32 - bits), hashAt = (at) => { let h = 0; for (let k = 0; k < WIN; k++) h = (Math.imul(h, MUL) + u8[at + k]) | 0; return h; };
  const lit = new Uint8Array(n), ops = []; let l = 0, i = 0, from = 0, next = 0, h = n >= WIN ? hashAt(0) : 0;
  while (i + WIN <= n) {
    const s = slot(h), c = seen[s]; if (i >= next) { seen[s] = i; next = i + STEP; }
    if (c >= 0 && c < i) { let e = 0; while (i + e < n && u8[c + e] === u8[i + e]) e++;
      if (e >= WIN) { let b = 0; while (i - b > from && c - b > 0 && u8[c - b - 1] === u8[i - b - 1]) b++; const k = i - b - from; lit.set(u8.subarray(from, i - b), l); l += k; ops.push(k, c - b, e + b);
        for (let q = Math.max(next, i); q + WIN <= i + e; q += STEP * 4) seen[slot(hashAt(q))] = q;
        i += e; from = next = i; if (i + WIN <= n) h = hashAt(i); continue; } }
    if (i + WIN < n) h = (Math.imul((h - Math.imul(u8[i], top)) | 0, MUL) + u8[i + WIN]) | 0; i++;
  }
  lit.set(u8.subarray(from), l); l += n - from; ops.push(n - from, 0, 0); return { n, lit: lit.slice(0, l), ops: Uint32Array.from(ops) };
}
/** The bytes back from squeeze's result. Throws when they do not add up. */
export function unsqueeze({ n, lit, ops }) {
  const out = new Uint8Array(n); let at = 0, l = 0;
  for (let k = 0; k < ops.length; k += 3) { const a = ops[k], from = ops[k + 1], c = ops[k + 2]; if (at + a + c > n || l + a > lit.length || (c && from >= at + a)) throw new Error('the saved solids are damaged');
    out.set(lit.subarray(l, l + a), at); at += a; l += a; if (from + c <= at) out.copyWithin(at, from, from + c); else for (let q = 0; q < c; q++) out[at + q] = out[from + q]; at += c; }
  if (at !== n) throw new Error('the saved solids are damaged'); return out;
}

// ---------- saving ----------
/** The builds of `doc` (built up to `n` just now, `prints` made before that) that go in the file, as plain data. */
export function collectSolids(doc, ctx, n, prints, every = false) {
  const geoms = [], gAt = new Map(), objs = [], oAt = new Map(); let engine = 'browser';
  const geom = (g, final) => { /* final: a body of the finished part, whose triangles and measures are kept for showing it at once */
    let i = gAt.get(g); if (i == null) { i = geoms.length; gAt.set(g, i); geoms.push({}); } const E = geoms[i]; const X = brepOf(g);
    if (X && !E.solid) { const S = saveSolid(X); if (isNativeSolid(X)) engine = 'native'; const c = coarseOf(g, X); E.solid = { bytes: S.bytes, n: S.n, at: Int32Array.from(S.faces.map((x) => x.i)), ids: Float64Array.from(S.faces.map((x) => x.id)), rev: Uint8Array.from(S.faces.map((x) => (x.rev ? 1 : 0))) }; if (c.coarse) E.coarse = true; if (c.ids.length) E.coarseIds = c.ids; if (g.userData?.fuzzy) E.fuzzy = g.userData.fuzzy; }
    if ((final || !X) && !E.mesh) { E.mesh = packMesh(g); if (!E.mesh) throw new Error('a triangle with two face names'); }
    if (final && X && !E.refs) { const R = exactRefs(X); const pts = new Float64Array(R.pts.length * 3); R.pts.forEach((v, k) => pts.set([v.x, v.y, v.z], k * 3)); const P = [...R.planes]; const pl = new Float64Array(P.length * 7); P.forEach(([id, q], k) => pl.set([id, q.o.x, q.o.y, q.o.z, q.n.x, q.n.y, q.n.z], k * 7)); E.refs = { pts, planes: pl }; E.measures = exactMeasures(g, true); }
    return i; };
  const obj = (v) => { if (v == null || typeof v !== 'object') return { v }; let i = oAt.get(v); if (i == null) { i = objs.length; oAt.set(v, i); objs.push(packValue(v, doc.features).data); } return i; }; /* the same sketch or plane in many builds is kept once */
  const step = (i, c, final) => ({ i, print: prints[i],
    bodies: c.bodies.map((b) => { const { geom: g, topo, dispGeom, color, ...rest } = b; return { g: geom(g, final), b: packValue(rest).data }; }),
    maps: Object.fromEntries(MAPS.map((k) => [k, [...c[k]].map(([key, v]) => [key, obj(v)])])),
    tools: [...c.tools].map(([uid, T]) => [uid, (T || []).map((t) => ({ op: t.op, g: geom(t.geom, false) }))]),
    ...(c.blends ? { blends: [...c.blends] } : {}) });
  const C = doc._cache || []; const steps = [step(n - 1, ctx, true)];
  const keys = doc.prefixKeys(n); /* the last job's builds are in _old by their key (loadJSON put them there) */
  const at = (i) => (C[i]?.ctx && C[i].key === keys[i] ? C[i].ctx : doc._old?.get(keys[i]) ? doc._old.get(keys[i]) : i === (doc.freeze || 0) - 1 && doc._frozen?.key === keys[i] ? doc._frozen.ctx : doc._seed?.match(doc, i + 1)?.has(i) ? doc._seed.build(doc, i) : null);
  const F = Math.min(doc.freeze || 0, n); const want = every ? Array.from({ length: n - 1 }, (_, i) => i) : F > 0 && F < n ? [F - 1] : []; /* the frozen features' build always (plan 4.3.2) */
  for (const i of want) { const c = at(i); if (c) try { steps.push(step(i, c, false)); } catch (e) { console.warn(`the solid after feature ${i + 1} is not saved:`, e); } /* one that cannot be written does not cost the finished part its own */ }
  return { engine, every: !!every, steps, geoms, objs };
}
/** The file's `solids` from collectSolids' data; null where this browser cannot compress. */
export async function encodeSolids(D) {
  if (typeof CompressionStream === 'undefined') return null;
  let n = 0; const geoms = D.geoms.map((g) => { if (!g.solid) return g; const at = n; n += g.solid.bytes.length; return { ...g, solid: { ...g.solid, bytes: [at, n] } }; });
  const row = new Uint8Array(n); D.geoms.forEach((g, i) => { if (g.solid) row.set(g.solid.bytes, geoms[i].solid.bytes[0]); });
  return { v: SOLIDS_V, engine: D.engine, every: D.every, data: toB64(await through(toBytes({ steps: D.steps, geoms, objs: D.objs, row: squeeze(row) }), new CompressionStream('deflate-raw'))) };
}

// ---------- opening ----------
/** A file's `solids`, read: the builds a document may go on from; null when there are none or they cannot be used. */
export async function readSolids(S) {
  if (!S?.data || !READS.includes(S.v) || typeof DecompressionStream === 'undefined') return null;
  try { return new Seed(fromBytes(await through(fromB64(S.data), new DecompressionStream('deflate-raw'))), S); }
  catch (e) { console.warn('the solids saved in the file could not be read; the part is built from its features', e); return null; }
}
class Seed {
  constructor(D, file) { this.D = D; this.file = file; this.steps = new Map(D.steps.map((s) => [s.i, s])); this.mark = null; this.live = null; }
  /** A saved solid's bytes; all are unpacked when the first is needed (showing the part needs none). */
  _bytes(S) { if (!Array.isArray(S.bytes)) return S.bytes; const R = (this.row ||= unsqueeze(this.D.row)); return R.subarray(S.bytes[0], S.bytes[1]); }
  /** Which of its builds still fit `doc`'s features [0..n): a Set of places. */
  match(doc, n) { const v = this.file.v; const e = v < 5 ? doc.features.findIndex((f) => (v < 3 && f.p?.data?.items?.some?.((x) => x.type === 'ellipse')) || (f.type === 'knurl' && /^(Diamond|RG)/.test(f.p?.pattern || ''))) : -1; if (e >= 0) n = Math.min(n, e); const P = featurePrints(doc, n); const out = new Set(); for (const [i, s] of this.steps) if (i < n && P[i] === s.print) out.add(i); return out; }
  /** Force Rebuild: only the frozen features' build stays (plan 4.3). */
  keepFrozen(freeze) { for (const i of [...this.steps.keys()]) if (i !== freeze - 1) this.steps.delete(i); this.live = null; return this.steps.size > 0; }
  /** Whether saving `doc` built up to n again would give the same. */
  covers(doc, n, every) { const m = this.match(doc, n), F = Math.min(doc.freeze || 0, n); return m.has(n - 1) && !!this.steps.get(n - 1).bodies.every((b) => this.D.geoms[b.g].mesh) && this.file.every === !!every && (!F || m.has(F - 1)); }
  _ctx(doc, i, geomAt, objAt) {
    const s = this.steps.get(i); const c = new BuildCtx(doc);
    for (const k of MAPS) c[k] = new Map(s.maps[k].map(([key, o]) => [key, typeof o === 'number' ? objAt(o) : o.v]));
    c.bodies = s.bodies.map((b) => ({ ...unpackValue(b.b, doc), geom: geomAt(b.g) })); if (s.blends) c.blends = new Set(s.blends); return c;
  }
  /** The build after feature `i`, its exact solids read into the engine in use now: as a kept build. Null when one cannot be read (the part is then built from its features). */
  build(doc, i) {
    try {
      const m = engineMark(); if (!this.live || this.mark !== m) { this.live = { geoms: new Map(), objs: new Map(), ctx: new Map() }; this.mark = m; } const L = this.live; const had = L.ctx.get(i); if (had) return had;
      const geomAt = (k) => { let g = L.geoms.get(k); if (g) return g; const E = this.D.geoms[k]; const S = E.solid;
        if (E.coarseIds) markCoarse(E.coarseIds); const X = S && loadSolid({ bytes: this._bytes(S), n: S.n, faces: Array.from(S.at, (at, q) => ({ i: at, id: S.ids[q], rev: !!S.rev[q] })) });
        if (E.mesh) { g = unpackMesh(E.mesh); if (X) bindSolid(g, X, !!E.coarse); } else g = meshExact(X, !!E.coarse); if (E.fuzzy) g.userData.fuzzy = E.fuzzy; L.geoms.set(k, g); return g; };
      const c = this._ctx(doc, i, geomAt, (k) => { let v = L.objs.get(k); if (v === undefined) L.objs.set(k, v = unpackValue(this.D.objs[k], doc)); return v; });
      c.tools = new Map(this.steps.get(i).tools.map(([uid, T]) => [uid, T.map((t) => ({ geom: geomAt(t.g), op: t.op }))])); L.ctx.set(i, c); return c;
    } catch (e) { if (!e?.notNative) { this.steps.clear(); console.warn('a solid saved in the file could not be read; the part is built from its features', e); globalThis.cad2dLog?.(`saved solids: ${e?.message || e}; the part is built from its features`); } this.live = null; return null; }
  }
  /** The finished part only to be shown: no exact engine needed. { ctx, refs } or null. */
  picture(doc, i) {
    const s = this.steps.get(i); if (!s || !s.bodies.every((b) => this.D.geoms[b.g].mesh)) return null; const refs = [];
    const geomAt = (k) => { const E = this.D.geoms[k]; const g = unpackMesh(E.mesh); let R = null; if (E.refs) { const { pts, planes: q } = E.refs; R = { pts: Array.from({ length: pts.length / 3 }, (_, j) => new THREE.Vector3(pts[j * 3], pts[j * 3 + 1], pts[j * 3 + 2])), planes: new Map(Array.from({ length: q.length / 7 }, (_, j) => [q[j * 7], { o: new THREE.Vector3(q[j * 7 + 1], q[j * 7 + 2], q[j * 7 + 3]), n: new THREE.Vector3(q[j * 7 + 4], q[j * 7 + 5], q[j * 7 + 6]) }])) }; setPackedRefs(g, R); } if (E.measures) setPackedMeasures(g, E.measures); refs.push(R); return g; };
    const ctx = this._ctx(doc, i, geomAt, (k) => unpackValue(this.D.objs[k], doc)); if (doc.color) for (const b of ctx.bodies) b.color = doc.color; return { ctx, refs };
  }
}
/** The finished part from its saved solids, to be shown at once, or null: `doc` just read from its file, `upto` features asked for. Not at another Image Quality than Standard: that needs the exact solid. */
export function savedPicture(doc, upto) {
  if (!doc._seed || (doc.imageQuality ?? 4) !== 4) return null; applyParams(doc); const n = Math.min(upto, doc.features.length);
  return n > 0 && doc._seed.match(doc, n).has(n - 1) ? doc._seed.picture(doc, n - 1) : null;
}
