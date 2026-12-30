// Reading an STL: a loose heap of triangles with no units, names or faces. It is welded, repaired where that is safe
// (double and flat triangles, triangles facing the wrong way, small or flat holes), parted into bodies, and its surface is parted
// into faces: flat ones, and round ones up to their sharp edges, so they can be picked and sketched on like any other part's.
// The result goes into an Imported feature (doc/features.js), as triangles: there is nothing exact in an STL.
import * as THREE from 'three';
import { manifold, loadManifold } from '../geom/manifold.js';
import { b64 } from './step.js';

export const STL_UNITS = [['Millimeters', 1], ['Centimeters', 10], ['Meters', 1000], ['Inches', 25.4], ['Feet', 304.8]];
const CREASE = Math.cos((31 * Math.PI) / 180); /* a round face drawn with 12 sides bends 30 degrees at each */
const MAX_FACES = 4000, MAX_BODIES = 60; /* an Imported feature names 4,000 faces; more loose pieces than this stay one body */

/** The triangles in the file: { pos: Float32Array, text, cut } (cut: the file ends too early). */
export function parseSTL(bytes) {
  if (!bytes.byteLength) throw new Error('The file is empty (0 KB). It holds no model, so pick another copy or export it again.');
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength), n = bytes.byteLength >= 84 ? dv.getUint32(80, true) : 0; const room = Math.floor((bytes.byteLength - 84) / 50);
  const head = new TextDecoder('latin1').decode(bytes.subarray(0, 1024)); const text = /^\s*solid/i.test(head) && /facet|endsolid/i.test(head) && bytes.byteLength !== 84 + n * 50; /* many binary files begin with "solid" too: their length tells */
  if (text) {
    const s = new TextDecoder('latin1').decode(bytes), re = /vertex\s+(\S+)\s+(\S+)\s+(\S+)/gi; let P = new Float32Array(9 * 1024), k = 0, m; while ((m = re.exec(s))) { if (k + 3 > P.length) { const Q = new Float32Array(P.length * 2); Q.set(P); P = Q; } P[k++] = +m[1]; P[k++] = +m[2]; P[k++] = +m[3]; }
    return { ...whole(P.subarray(0, k - (k % 9))), text: true, cut: k % 9 !== 0 || !/endsolid[^\n]*\s*$/i.test(s.slice(-400)) };
  }
  if (bytes.byteLength < 84 || !n && room < 1) throw new Error('It is not an STL file, or it holds no triangles.');
  if (n > room * 1.5 + 1 && bytes.byteLength < 1e6 && room < 12) throw new Error('It is not an STL file.');
  const c = Math.min(n || room, room), P = new Float32Array(c * 9); let k = 0; for (let t = 0, o = 96; t < c; t++, o += 50) for (let i = 0; i < 9; i++) P[k++] = dv.getFloat32(o + i * 4, true);
  return { ...whole(P), text: false, cut: n > room };
}
function whole(P) { /* without triangles that have no place (NaN) */
  let k = 0; const out = new Float32Array(P.length); for (let i = 0; i < P.length; i += 9) { let ok = true; for (let j = 0; j < 9; j++) if (!Number.isFinite(P[i + j]) || Math.abs(P[i + j]) > 1e9) ok = false; if (!ok) continue; for (let j = 0; j < 9; j++) out[k++] = P[i + j] + 0; }
  if (!k) throw new Error('There are no triangles in it.'); return { pos: k === P.length ? out : out.slice(0, k), lost: (P.length - k) / 9 };
}

/** A table from whole numbers (up to 2^53) to one int each, much quicker than a Map for millions. */
class Table {
  constructor(n) { let s = 64; while (s < n * 2) s *= 2; this.mask = s - 1; this.k = new Float64Array(s).fill(-1); this.v = new Int32Array(s); }
  slot(key) { let h = (Math.imul(key % 4294967296, 0x9e3779b1) ^ Math.imul(Math.floor(key / 4294967296) + 1, 0x85ebca6b)) >>> 0; h = (h ^ (h >>> 15)) & this.mask; while (this.k[h] !== -1 && this.k[h] !== key) h = (h + 1) & this.mask; return h; }
}

/** Points that are the same, or closer than tol: { V: Float32Array, tri: Int32Array }. */
export function weld(pos, tol) {
  const n = pos.length / 3, tri = new Int32Array(n), I = new Int32Array(pos.buffer, pos.byteOffset, pos.length); let size = 64; while (size < n) size *= 2; const mask = size - 1, tab = new Int32Array(size).fill(-1), at = new Int32Array(n); let m = 0;
  for (let i = 0; i < n; i++) { const a = I[i * 3], b = I[i * 3 + 1], c = I[i * 3 + 2]; let h = Math.imul(a, 73856093) ^ Math.imul(b, 19349663) ^ Math.imul(c, 83492791); h = (h ^ (h >>> 13)) & mask; let j; while ((j = tab[h]) >= 0) { const q = at[j] * 3; if (I[q] === a && I[q + 1] === b && I[q + 2] === c) break; h = (h + 1) & mask; } if (j < 0) { at[m] = i; tab[h] = m; j = m++; } tri[i] = j; }
  let V = new Float32Array(m * 3); for (let j = 0; j < m; j++) for (let k = 0; k < 3; k++) V[j * 3 + k] = pos[at[j] * 3 + k];
  const cell = tol * 4, grid = new Map(), to = new Int32Array(m); const key = (x, y, z) => (Math.imul(x, 73856093) ^ Math.imul(y, 19349663) ^ Math.imul(z, 83492791)) | 0; let q = 0; const keep = new Int32Array(m);
  for (let j = 0; j < m; j++) { const x = V[j * 3], y = V[j * 3 + 1], z = V[j * 3 + 2], f = [x / cell, y / cell, z / cell], g = f.map(Math.floor); let hit = -1; const r = f.map((w, k) => w - g[k]), lo = r.map((w) => (w < 0.26 ? -1 : 0)), hi = r.map((w) => (w > 0.74 ? 1 : 0)); /* only the cells within reach */
    for (let a = lo[0]; a <= hi[0] && hit < 0; a++) for (let b = lo[1]; b <= hi[1] && hit < 0; b++) for (let c = lo[2]; c <= hi[2] && hit < 0; c++) for (const u of grid.get(key(g[0] + a, g[1] + b, g[2] + c)) || []) { const p = keep[u] * 3; if (Math.abs(V[p] - x) < tol && Math.abs(V[p + 1] - y) < tol && Math.abs(V[p + 2] - z) < tol) { hit = u; break; } }
    if (hit < 0) { hit = q++; keep[hit] = j; const k = key(...g), l = grid.get(k); if (l) l.push(hit); else grid.set(k, [hit]); } to[j] = hit; }
  if (q < m) { const W = new Float32Array(q * 3); for (let u = 0; u < q; u++) for (let k = 0; k < 3; k++) W[u * 3 + k] = V[keep[u] * 3 + k]; V = W; for (let i = 0; i < n; i++) tri[i] = to[tri[i]]; }
  return { V, tri };
}

/** The other side of every triangle side: pair[t * 3 + k], -1 at an open side, -2 where more than two triangles meet. */
export function sides(tri, nV) {
  const n = tri.length, pair = new Int32Array(n).fill(-1), T = new Table(n), more = []; T.v.fill(-1);
  for (let h = 0; h < n; h++) { const a = tri[h], b = tri[h % 3 === 2 ? h - 2 : h + 1]; const key = a < b ? a * nV + b : b * nV + a, s = T.slot(key); if (T.k[s] === -1) { T.k[s] = key; T.v[s] = h; continue; } const g = T.v[s]; if (pair[g] === -1) { pair[g] = h; pair[h] = g; } else { more.push(g, h); if (pair[g] >= 0) more.push(pair[g]); } }
  for (const h of more) pair[h] = -2; return pair;
}
export const nxt = (h) => (h % 3 === 2 ? h - 2 : h + 1);

/** Without triangles that fold away, and each only once; two that face away from each other cancel. */
export function once(tri, nV) {
  const n = tri.length / 3, seen = new Map(), drop = new Uint8Array(n);
  for (let t = 0; t < n; t++) { let a = tri[t * 3], b = tri[t * 3 + 1], c = tri[t * 3 + 2]; if (a === b || b === c || a === c) { drop[t] = 1; continue; }
    const turn = ((a < b) + (b < c) + (c < a)) === 1; if (a > b) [a, b] = [b, a]; if (b > c) [b, c] = [c, b]; if (a > b) [a, b] = [b, a]; const k = a * nV + b, l = seen.get(k); /* the two lowest corners name few triangles: a short list each */
    const w = l?.findIndex((x) => x[0] === c && x[2] >= 0) ?? -1; if (w < 0) { if (l) l.push([c, turn, t]); else seen.set(k, [[c, turn, t]]); } else if (l[w][1] === turn) drop[t] = 1; else { drop[t] = drop[l[w][2]] = 1; l.splice(w, 1); } }
  let k = 0; for (let t = 0; t < n; t++) if (!drop[t]) { if (k !== t * 3) tri.copyWithin(k, t * 3, t * 3 + 3); k += 3; } return tri.slice(0, k);
}

/** A triangle with no width joins a side to a point in the middle of it. The side is turned to run through that point, so the neighbours meet there and nothing opens. */
export function turnFlat(V, tri, tol) {
  const nV = V.length / 3, d = (a, b) => Math.hypot(V[a * 3] - V[b * 3], V[a * 3 + 1] - V[b * 3 + 1], V[a * 3 + 2] - V[b * 3 + 2]);
  for (let pass = 0; pass < 12; pass++) {
    let pair = null, any = 0; const done = new Set();
    for (let t = 0; t < tri.length / 3; t++) { const a = tri[t * 3], b = tri[t * 3 + 1], c = tri[t * 3 + 2]; const L = [d(a, b), d(b, c), d(c, a)], m = L[0] >= L[1] && L[0] >= L[2] ? 0 : L[1] >= L[2] ? 1 : 2; const s = (L[0] + L[1] + L[2]) / 2; const area = Math.sqrt(Math.max(0, s * (s - L[0]) * (s - L[1]) * (s - L[2]))); if ((2 * area) / L[m] > tol) continue;
      pair ||= sides(tri, nV); const h = t * 3 + m, g = pair[h]; if (g < 0) continue; const u = Math.floor(g / 3); if (done.has(t) || done.has(u) || u === t) continue; const p = tri[h], q = tri[nxt(h)], r = tri[nxt(nxt(h))], w = tri[nxt(nxt(g))]; if (r === w) continue; if (tri[g] !== q) continue; /* faces the other way: put right later */
      tri.set([p, w, r], t * 3); tri.set([w, q, r], u * 3); done.add(t); done.add(u); any++; }
    if (!any) break; tri = once(tri, nV);
  }
  return tri;
}

/** Every piece with all its triangles facing the same way: { piece: Int32Array, count, turned }. */
export function face1(tri, nV) {
  const n = tri.length / 3, pair = sides(tri, nV), piece = new Int32Array(n).fill(-1), flip = new Uint8Array(n), st = []; let count = 0, turned = 0;
  for (let t0 = 0; t0 < n; t0++) { if (piece[t0] >= 0) continue; const all = [t0]; piece[t0] = count; st.push(t0);
    while (st.length) { const t = st.pop(); for (let k = 0; k < 3; k++) { const h = t * 3 + k, g = pair[h]; if (g < 0) continue; const u = Math.floor(g / 3); if (piece[u] >= 0) continue; piece[u] = count; flip[u] = flip[t] ^ (tri[h] === tri[g] ? 1 : 0); all.push(u); st.push(u); } }
    let c = 0; for (const t of all) c += flip[t]; const less = c * 2 > all.length; for (const t of all) { if (less) flip[t] ^= 1; turned += flip[t]; } count++; }
  for (let t = 0; t < n; t++) if (flip[t]) { const b = tri[t * 3 + 1]; tri[t * 3 + 1] = tri[t * 3 + 2]; tri[t * 3 + 2] = b; } return { piece, count, turned };
}

/** Holes closed where their shape leaves no doubt: flat ones, and small ones. Returns the new triangles, or null. */
function fill(V, tri, pair, span) {
  const next = new Map(), twice = new Set(); for (let h = 0; h < tri.length; h++) if (pair[h] === -1) { const a = tri[h]; if (next.has(a)) twice.add(a); next.set(a, tri[nxt(h)]); } if (!next.size) return null;
  const used = new Set(), out = []; let holes = 0; const P = (i) => new THREE.Vector3(V[i * 3], V[i * 3 + 1], V[i * 3 + 2]);
  for (const s of next.keys()) { if (used.has(s)) continue; const L = []; let u = s, bad = false; while (next.has(u) && !used.has(u)) { used.add(u); if (twice.has(u)) bad = true; L.push(u); u = next.get(u); } if (u !== s || bad || L.length < 3) continue;
    L.reverse(); const Q = L.map(P), N = new THREE.Vector3(), C = new THREE.Vector3(); let len = 0; Q.forEach((a, i) => { const b = Q[(i + 1) % Q.length]; N.x += (a.y - b.y) * (a.z + b.z); N.y += (a.z - b.z) * (a.x + b.x); N.z += (a.x - b.x) * (a.y + b.y); C.add(a); len += a.distanceTo(b); }); C.divideScalar(Q.length); const area = N.length() / 2; if (area < 1e-14 * span * span) continue; N.normalize();
    const off = Math.max(...Q.map((q) => Math.abs(q.clone().sub(C).dot(N)))); if (off > span * 1e-4 && len > span * 0.1) continue;
    const X = new THREE.Vector3(...(Math.abs(N.x) < 0.9 ? [1, 0, 0] : [0, 1, 0])).cross(N).normalize(), Y = N.clone().cross(X); const F = Q.map((q) => new THREE.Vector2(q.dot(X), q.dot(Y))); const T = THREE.ShapeUtils.triangulateShape(F, []); if (T.length !== L.length - 2) continue; let sum = 0; const add = [];
    for (const [a, b, c] of T) { const w = (F[b].x - F[a].x) * (F[c].y - F[a].y) - (F[b].y - F[a].y) * (F[c].x - F[a].x); sum += Math.abs(w) / 2; add.push(...(w >= 0 ? [L[a], L[b], L[c]] : [L[a], L[c], L[b]])); } if (Math.abs(sum - area) > area * 1e-3) continue; for (const x of add) out.push(x); holes++; }
  return holes ? { holes, tri: out } : null;
}
/** Sides without a partner facing them. */
export function openSides(tri, nV) { const T = new Table(tri.length); for (let h = 0; h < tri.length; h++) { const a = tri[h], b = tri[nxt(h)], s = T.slot(a < b ? a * nV + b : b * nV + a); T.k[s] = a < b ? a * nV + b : b * nV + a; T.v[s] += a < b ? 1 : -1; } let n = 0; for (const v of T.v) n += Math.abs(v); return n; }

/** A face number for every triangle (0 the largest face). */
export function faces(V, tri, span) {
  const n = tri.length / 3, N = new Float64Array(n * 3), A = new Float64Array(n), pair = sides(tri, V.length / 3); let total = 0;
  for (let t = 0; t < n; t++) { const a = tri[t * 3] * 3, b = tri[t * 3 + 1] * 3, c = tri[t * 3 + 2] * 3; const ux = V[b] - V[a], uy = V[b + 1] - V[a + 1], uz = V[b + 2] - V[a + 2], vx = V[c] - V[a], vy = V[c + 1] - V[a + 1], vz = V[c + 2] - V[a + 2]; const x = uy * vz - uz * vy, y = uz * vx - ux * vz, z = ux * vy - uy * vx, l = Math.hypot(x, y, z) || 1; N[t * 3] = x / l; N[t * 3 + 1] = y / l; N[t * 3 + 2] = z / l; A[t] = l / 2; total += l / 2; }
  const dot = (t, u) => N[t * 3] * N[u * 3] + N[t * 3 + 1] * N[u * 3 + 1] + N[t * 3 + 2] * N[u * 3 + 2]; const order = Uint32Array.from({ length: n }, (_, t) => t).sort((a, b) => A[b] - A[a]);
  /* flat pieces, each grown from its largest triangle and measured against that one, so a slow bend is not taken for flat */
  const flat = new Int32Array(n).fill(-1), area = [], size = [], tol = span * 5e-6, st = [];
  for (const s of order) { if (flat[s] >= 0) continue; const id = area.length; let a = 0, c = 0; const p0 = tri[s * 3] * 3, d = N[s * 3] * V[p0] + N[s * 3 + 1] * V[p0 + 1] + N[s * 3 + 2] * V[p0 + 2]; flat[s] = id; st.push(s);
    while (st.length) { const t = st.pop(); a += A[t]; c++; for (let k = 0; k < 3; k++) { const g = pair[t * 3 + k]; if (g < 0) continue; const u = Math.floor(g / 3); if (flat[u] >= 0 || (dot(u, s) < 0.999 && A[u] > total * 1e-9)) continue; const w = tri[nxt(nxt(g))] * 3; if (Math.abs(N[s * 3] * V[w] + N[s * 3 + 1] * V[w + 1] + N[s * 3 + 2] * V[w + 2] - d) > tol) continue; flat[u] = id; st.push(u); } } area.push(a); size.push(c); }
  /* a flat piece that runs smoothly on into others is a strip of a round face, unless it is much wider than they are */
  const F = area.length, len = new Float64Array(F), wide = new Float64Array(F), joins = []; const side = (h) => { const a = tri[h] * 3, b = tri[nxt(h)] * 3; return Math.hypot(V[a] - V[b], V[a + 1] - V[b + 1], V[a + 2] - V[b + 2]); };
  for (let h = 0; h < n * 3; h++) { const g = pair[h]; if (g < h) continue; const t = Math.floor(h / 3), u = Math.floor(g / 3), a = flat[t], b = flat[u]; if (a === b || dot(t, u) < CREASE) continue; const l = side(h); len[a] += l; len[b] += l; joins.push(a, b); }
  const width = (a) => (len[a] ? area[a] / len[a] : Infinity); for (let i = 0; i < joins.length; i += 2) { const a = joins[i], b = joins[i + 1]; if (area[a] > area[b] * 0.2 || size[b] > 1) wide[b] = Math.max(wide[b], width(a)); if (area[b] > area[a] * 0.2 || size[a] > 1) wide[a] = Math.max(wide[a], width(b)); }
  const own = new Uint8Array(F); for (let a = 0; a < F; a++) own[a] = !len[a] || (size[a] > 1 && area[a] > total * 2e-4 && width(a) > 3 * wide[a]) ? 1 : 0;
  const up = Int32Array.from({ length: F }, (_, i) => i), root = (x) => { while (up[x] !== x) { up[x] = up[up[x]]; x = up[x]; } return x; }; for (let i = 0; i < joins.length; i += 2) if (!own[joins[i]] && !own[joins[i + 1]]) up[root(joins[i])] = root(joins[i + 1]);
  const parts = new Map(); for (let a = 0; a < F; a++) { const r = root(a); parts.set(r, (parts.get(r) || 0) + 1); } const two = (a) => parts.get(root(a)) === 2; /* two flats that meet at a slight angle stay two faces */
  const sum = new Map(), name = (a) => (two(a) ? a : root(a)); for (let a = 0; a < F; a++) sum.set(name(a), (sum.get(name(a)) || 0) + area[a]); const rank = new Map([...sum].sort((x, y) => y[1] - x[1]).map(([k], i) => [k, Math.min(i, MAX_FACES - 1)]));
  const out = new Int32Array(n); for (let t = 0; t < n; t++) out[t] = rank.get(name(flat[t])); return { face: out, count: Math.min(sum.size, MAX_FACES) };
}

export const volumeOf = (V, tri) => { let v = 0; for (let i = 0; i < tri.length; i += 3) { const a = tri[i] * 3, b = tri[i + 1] * 3, c = tri[i + 2] * 3; v += (V[a] * (V[b + 1] * V[c + 2] - V[b + 2] * V[c + 1]) - V[a + 1] * (V[b] * V[c + 2] - V[b + 2] * V[c]) + V[a + 2] * (V[b] * V[c + 1] - V[b + 1] * V[c])) / 6; } return v; };
/** Whether a point is inside a piece (how often a slanted ray meets it). */
function inside(p, V, tri) { const o = new THREE.Vector3(...p), r = new THREE.Ray(o, new THREE.Vector3(0.5773, 0.2113, 0.7887).normalize()), a = new THREE.Vector3(), b = new THREE.Vector3(), c = new THREE.Vector3(), q = new THREE.Vector3(); let n = 0; for (let i = 0; i < tri.length; i += 3) { a.fromArray(V, tri[i] * 3); b.fromArray(V, tri[i + 1] * 3); c.fromArray(V, tri[i + 2] * 3); if (r.intersectTriangle(a, b, c, false, q)) n++; } return n % 2 === 1; }

/** The pieces as bodies, each with the hollows inside it: [{ tri, volume }]. A hollow faces inward. */
function bodiesOf(V, tri, piece, count) {
  if (count === 1 || count > 2000) return [tri]; const size = new Int32Array(count); for (const p of piece) size[p]++; const L = Array.from(size, (s) => new Int32Array(s * 3)); const at = new Int32Array(count); for (let t = 0; t < piece.length; t++) { const p = piece[t]; L[p].set(tri.subarray(t * 3, t * 3 + 3), at[p]); at[p] += 3; }
  const I = L.map((T) => { const lo = [1e30, 1e30, 1e30], hi = [-1e30, -1e30, -1e30]; for (const v of T) for (let k = 0; k < 3; k++) { const x = V[v * 3 + k]; if (x < lo[k]) lo[k] = x; if (x > hi[k]) hi[k] = x; } return { T, lo, hi, v: volumeOf(V, T), in: [] }; });
  for (const a of I) if (a.v < 0) for (const b of I) if (a !== b && Math.abs(b.v) > Math.abs(a.v) && [0, 1, 2].every((k) => b.lo[k] <= a.lo[k] && b.hi[k] >= a.hi[k]) && inside(Array.from(V.subarray(a.T[0] * 3, a.T[0] * 3 + 3)), V, b.T)) a.in.push(b);
  const own = I.filter((a) => a.v >= 0 || !(a.in.length % 2)); for (const a of own) { if (a.v < 0) { turn(a.T); a.v = -a.v; } a.all = [a.T]; } for (const a of I) if (!own.includes(a)) { const b = a.in.filter((x) => own.includes(x)).sort((x, y) => x.v - y.v)[0]; if (b) b.all.push(a.T); }
  const join = (x) => { const out = new Int32Array(x.reduce((s, q) => s + q.length, 0)); let o = 0; for (const q of x) { out.set(q, o); o += q.length; } return out; }; own.sort((x, y) => y.v - x.v); return own.length > MAX_BODIES ? [join(own.flatMap((a) => a.all))] : own.map((a) => join(a.all));
}
function turn(T) { for (let i = 0; i < T.length; i += 3) { const b = T[i + 1]; T[i + 1] = T[i + 2]; T[i + 2] = b; } }

/**
 * The whole reading, in the file's own unit: { bodies: [{ V, tri, face, faces, open }], triangles, box, open, pieces, notes: { text, cut, lost,
 * doubles, turned, holes } }. open: how many triangle sides have no neighbour (0: closed, a real solid).
 */
export function readSTL(bytes) {
  const R = parseSTL(bytes), box = { min: [1e30, 1e30, 1e30], max: [-1e30, -1e30, -1e30] }; let big = 0; for (let i = 0; i < R.pos.length; i++) { const x = R.pos[i], k = i % 3; if (x < box.min[k]) box.min[k] = x; if (x > box.max[k]) box.max[k] = x; big = Math.max(big, Math.abs(x)); }
  const span = Math.max(...[0, 1, 2].map((k) => box.max[k] - box.min[k])); if (!(span > 0)) throw new Error('All its triangles are in one point.');
  if (big > span * 20) { for (let i = 0; i < R.pos.length; i++) R.pos[i] -= box.min[i % 3]; R.moved = box.min.slice(); for (let k = 0; k < 3; k++) { box.max[k] -= box.min[k]; box.min[k] = 0; } } /* far from the origin: brought to it, for the sake of its accuracy */
  let best = null; for (const f of [2e-6, 1e-5, 5e-5]) { const tol = Math.max(span, Math.min(big, span * 20)) * f; const W = weld(R.pos, tol); let tri = once(W.tri, W.V.length / 3); tri = turnFlat(W.V, tri, tol); const S = face1(tri, W.V.length / 3), open = openSides(tri, W.V.length / 3); if (!best || open < best.open) best = { V: W.V, tri, S, open }; if (!open) break; } /* a rounded file needs a wider reach; never wider than it needs */
  let { V, tri, S } = best, holes = 0; if (!tri.length) throw new Error('Its triangles have no size.');
  if (best.open) { const F = fill(V, tri, sides(tri, V.length / 3), span); if (F) { const T = new Int32Array(tri.length + F.tri.length); T.set(tri); T.set(F.tri, tri.length); tri = T; holes = F.holes; const turned = S.turned; S = face1(tri, V.length / 3); S.turned += turned; } }
  const bodies = bodiesOf(V, tri, S.piece, S.count).map((T) => { const nV = V.length / 3; const open = openSides(T, nV); if (volumeOf(V, T) < 0) turn(T); const F = faces(V, T, span); return { V, tri: T, face: F.face, faces: F.count, open }; });
  return { bodies, triangles: R.pos.length / 9, box, span, open: bodies.reduce((s, b) => s + b.open, 0), pieces: S.count, notes: { text: R.text, cut: R.cut, lost: R.lost, turned: S.turned, holes, moved: R.moved || null } };
}

/** A body with fewer triangles, nowhere further than `tol` (mm) from what it was; the same body when it cannot be done. */
async function lighter(B, s, tol) {
  const W = manifold() || (await loadManifold()); if (!W || B.open) return null; let m, r;
  try { const { V, tri } = own(B); const mesh = new W.Mesh({ numProp: 3, vertProperties: V.map((x) => x * s), triVerts: Uint32Array.from(tri), faceID: Uint32Array.from(B.face) }); m = new W.Manifold(mesh); if (m.status() !== 'NoError' || m.isEmpty()) return null; r = m.simplify(tol); const q = r.getMesh(); if (!q.triVerts.length || r.status() !== 'NoError') return null; const np = q.numProp, n = q.vertProperties.length / np, U = new Float32Array(n * 3); for (let i = 0; i < n; i++) for (let k = 0; k < 3; k++) U[i * 3 + k] = q.vertProperties[i * np + k]; return { V: U, tri: Int32Array.from(q.triVerts), face: Int32Array.from(q.faceID), mm: true }; }
  catch (e) { console.warn('STL: could not be made lighter', e); return null; } finally { m?.delete?.(); r?.delete?.(); }
}
/** The body's own points only. */
function own(B) { const to = new Map(), P = []; const tri = B.tri.map((v) => { let i = to.get(v); if (i == null) { i = to.size; to.set(v, i); P.push(B.V[v * 3], B.V[v * 3 + 1], B.V[v * 3 + 2]); } return i; }); return { V: Float32Array.from(P), tri }; }

/** For an Imported feature: [{ name, pos, face, clean, tris }] (clean: welded and repaired already, so the build does not do it again). o: { mm (one unit of the file), place: 'keep' | 'centre' | 'corner', tol (mm, 0: every triangle kept) }. */
export async function stlBodies(R, name, o = {}) {
  const s = o.mm || 1, out = []; const { min, max } = R.box; const d = o.place === 'centre' ? [0, 1, 2].map((k) => (-(min[k] + max[k]) / 2) * s) : o.place === 'corner' ? min.map((x) => -x * s) : R.notes.moved ? R.notes.moved.map((x) => x * s) : [0, 0, 0];
  for (const [i, B0] of R.bodies.entries()) { const L = o.tol > 0 ? await lighter(B0, s, o.tol) : null, B = L || B0, k = L ? 1 : s; const pos = new Float32Array(B.tri.length * 3); for (let j = 0; j < B.tri.length; j++) for (let c = 0; c < 3; c++) pos[j * 3 + c] = B.V[B.tri[j] * 3 + c] * k + d[c]; out.push({ name: R.bodies.length > 1 ? `${name} ${i + 1}` : name, pos: b64.enc(pos), face: b64.enc(B.face), clean: true, tris: B.tri.length / 3 }); }
  return out;
}
