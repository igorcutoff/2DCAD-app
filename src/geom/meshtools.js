// The STL tab's work on triangles (doc/stlfeatures.js): checking and repairing a surface, fewer triangles, smoothing, hollowing.
// Every function takes a body's mesh (geom/mesh.js: 3 points a triangle, a face number each) and gives a new one.
import * as THREE from 'three';
import { MeshBVH } from 'three-mesh-bvh';
import { makeGeom, nonIndexed, signedVolume, shellSolid, bboxOf } from './mesh.js';
import { manifold } from './manifold.js';
import { weld, sides, once, turnFlat, face1, openSides, faces, nxt, volumeOf } from '../io/stlread.js';

const spanOf = (g) => { const s = bboxOf(g).getSize(new THREE.Vector3()); return Math.max(s.x, s.y, s.z) || 1; };
/** The body's points, each once, its triangles by them, and each triangle's face number. */
export function shared(g0, f = 2e-7) {
  const g = nonIndexed(g0), p = g.attributes.position.array, id = g.attributes.faceId.array; const W = weld(p instanceof Float32Array ? p : Float32Array.from(p), spanOf(g) * f); const n = W.tri.length / 3, tri = [], ids = [];
  for (let t = 0; t < n; t++) { const a = W.tri[t * 3], b = W.tri[t * 3 + 1], c = W.tri[t * 3 + 2]; if (a === b || b === c || a === c) continue; tri.push(a, b, c); ids.push(Math.round(id[t * 3])); }
  return { V: W.V, tri: Int32Array.from(tri), ids: Int32Array.from(ids) };
}
/** Points and triangles as a body's mesh again. ids: a face number for each triangle. */
export function meshOf(V, tri, ids) { const P = new Float32Array(tri.length * 3), F = new Array(tri.length); for (let i = 0; i < tri.length; i++) { const v = tri[i] * 3; P[i * 3] = V[v]; P[i * 3 + 1] = V[v + 1]; P[i * 3 + 2] = V[v + 2]; F[i] = ids[(i / 3) | 0]; } return makeGeom(P, F); }

// ---------- check and repair ----------
/** What is wrong with a surface: { triangles, holes, open (sides without a neighbour), crossed (sides where more than two triangles meet), turned, flat, pieces, lines: [[x, y, z] x 2 each] }. */
export function checkMesh(g) {
  const S = shared(g), nV = S.V.length / 3, pair = sides(S.tri, nV); let open = 0, crossed = 0; const lines = [], next = new Map();
  const at = (v) => [S.V[v * 3], S.V[v * 3 + 1], S.V[v * 3 + 2]];
  for (let h = 0; h < S.tri.length; h++) if (pair[h] < 0) { if (pair[h] === -1) { open++; next.set(S.tri[h], S.tri[nxt(h)]); } else crossed++; lines.push(at(S.tri[h]), at(S.tri[nxt(h)])); }
  let holes = 0; const seen = new Set(); for (const s of next.keys()) { if (seen.has(s)) continue; let u = s; while (next.has(u) && !seen.has(u)) { seen.add(u); u = next.get(u); } holes++; }
  const T = S.tri.slice(), F = face1(T, nV); if (F.turned && F.turned < S.ids.length / 2) for (let t = 0; t < S.ids.length; t++) if (T[t * 3 + 1] !== S.tri[t * 3 + 1]) for (let k = 0; k < 3; k++) lines.push(at(S.tri[t * 3 + k]), at(S.tri[t * 3 + ((k + 1) % 3)])); /* triangles facing the wrong way */ const lost = g.attributes.position.count / 3 - S.ids.length;
  return { triangles: g.attributes.position.count / 3, holes, open, crossed, turned: F.turned, flat: lost, pieces: F.count, lines };
}

/** A loop of points filled with the triangles that have the least area together (up to 160 points; a longer one is filled from its middle). */
function fillLoop(L, V, add) {
  const n = L.length, P = L.map((v) => new THREE.Vector3(V[v * 3], V[v * 3 + 1], V[v * 3 + 2])), out = [];
  if (n > 160) { const c = P.reduce((s, p) => s.add(p), new THREE.Vector3()).divideScalar(n), m = add(c); for (let i = 0; i < n; i++) out.push(L[i], L[(i + 1) % n], m); return out; }
  const u = new THREE.Vector3(), w = new THREE.Vector3(), area = (i, j, k) => u.subVectors(P[j], P[i]).cross(w.subVectors(P[k], P[i])).length(); const cost = new Float64Array(n * n), via = new Int32Array(n * n);
  for (let d = 2; d < n; d++) for (let i = 0; i + d < n; i++) { const k = i + d; let best = Infinity, at = i + 1; for (let j = i + 1; j < k; j++) { const c = cost[i * n + j] + cost[j * n + k] + area(i, j, k); if (c < best) { best = c; at = j; } } cost[i * n + k] = best; via[i * n + k] = at; }
  const st = [[0, n - 1]]; while (st.length) { const [i, k] = st.pop(); if (k - i < 2) continue; const j = via[i * n + k]; out.push(L[i], L[j], L[k]); st.push([i, j], [j, k]); } return out;
}

/**
 * The surface made sound: triangles without width or doubled go, all face outwards, gaps are closed (`gaps`: every one, else none), loose
 * specks go (`specks`: pieces under a thousandth of the part's size). Its faces are found afresh and named by name(i).
 * Returns { geom, did: { holes, turned, lost, specks }, open }.
 */
export function repairMesh(g, { gaps = true, specks = true, name }) {
  const span = spanOf(g), p = Float32Array.from(nonIndexed(g).attributes.position.array); const was = p.length / 9; let best = null;
  for (const f of [2e-7, 2e-6, 1e-5, 5e-5]) { const tol = span * f, W = weld(p, tol), nV = W.V.length / 3; const tri = turnFlat(W.V, once(W.tri, nV), tol), S = face1(tri, nV), open = openSides(tri, nV); if (!best || open < best.open) best = { V: W.V, tri, S, open }; if (!open) break; }
  let { V, tri, S } = best; const did = { holes: 0, turned: S.turned, lost: was - tri.length / 3, specks: 0 };
  /* sides where three or more triangles meet: the smallest pieces of surface hanging there go, then what is open is filled */
  let held = null; /* the best so far: closing one gap of a badly crossed surface can open others */
  for (let round = 0; gaps && round < 8; round++) {
    const now = openSides(tri, V.length / 3); if (held && now >= held.now) { ({ V, tri } = held); Object.assign(did, held.did); break; } held = { V, tri, now, did: { ...did } };
    const nV = V.length / 3, pair = sides(tri, nV); const more = new Map(); for (let h = 0; h < tri.length; h++) if (pair[h] === -2) { const a = tri[h], b = tri[nxt(h)], k = a < b ? a * nV + b : b * nV + a; (more.get(k) || more.set(k, []).get(k)).push(h); }
    if (more.size) { const area = (t) => { const [a, b, c] = [0, 1, 2].map((k) => new THREE.Vector3().fromArray(V, tri[t * 3 + k] * 3)); return b.sub(a).cross(c.sub(a)).length(); }; const drop = new Set();
      for (const L of more.values()) { const T = L.map((h) => Math.floor(h / 3)).filter((t) => !drop.has(t)).sort((a, b) => area(b) - area(a)); if (T.length % 2 || T.length > 2) for (const t of T.slice(2)) drop.add(t); }
      if (drop.size) { did.lost += drop.size; tri = tri.filter((_, i) => !drop.has((i / 3) | 0)); } }
    const P2 = sides(tri, nV), next = new Map(); let any = false; for (let h = 0; h < tri.length; h++) if (P2[h] === -1) { const a = tri[h]; (next.get(a) || next.set(a, []).get(a)).push(tri[nxt(h)]); any = true; } if (!any) break;
    const W = Array.from(V), extra = [], add = (c) => { W.push(c.x, c.y, c.z); return W.length / 3 - 1; };
    for (const s of [...next.keys()]) { while (next.get(s)?.length) { const L = [], at = new Map(); let u = s; /* walked along the open sides; a point met twice closes a loop of its own */
      while (true) { if (at.has(u)) { const i = at.get(u), loop = L.splice(i); for (const v of loop) at.delete(v); if (loop.length > 2) { for (const x of fillLoop(loop.reverse(), W, add)) extra.push(x); did.holes++; } if (!L.length && u === s) break; } at.set(u, L.length); L.push(u); const q = next.get(u); if (!q?.length) break; u = q.pop(); } } }
    if (!extra.length) break; V = Float32Array.from(W); const T = new Int32Array(tri.length + extra.length); T.set(tri); T.set(extra, tri.length); tri = once(T, V.length / 3); const F = face1(tri, V.length / 3); did.turned += F.turned; S = F;
  }
  S = face1(tri, V.length / 3); let keep = null; const size = new Float64Array(S.count), box = Array.from({ length: S.count }, () => new THREE.Box3()), v = new THREE.Vector3();
  for (let t = 0; t < S.piece.length; t++) { size[S.piece[t]]++; for (let k = 0; k < 3; k++) box[S.piece[t]].expandByPoint(v.fromArray(V, tri[t * 3 + k] * 3)); }
  if (specks && S.count > 1) { const small = box.map((b) => b.getSize(new THREE.Vector3()).length() < span * 1e-3); if (small.some(Boolean) && !small.every(Boolean)) { keep = (t) => !small[S.piece[t]]; did.specks = small.filter(Boolean).length; } }
  if (keep) tri = tri.filter((_, i) => keep((i / 3) | 0));
  outward(V, tri); const F = faces(V, tri, span); return { geom: meshOf(V, tri, Array.from(F.face, name)), did, open: openSides(tri, V.length / 3), touch: sides(tri, V.length / 3).reduce((n, h) => n + (h === -2 ? 1 : 0), 0) };
}
/** Each piece turned to face outwards; a piece inside another is a hollow and faces inwards. */
function outward(V, tri) {
  const S = face1(tri, V.length / 3), L = Array.from({ length: S.count }, () => []); for (let t = 0; t < S.piece.length; t++) L[S.piece[t]].push(t); if (S.count > 500) { if (volumeOf(V, tri) < 0) flip(tri, null); return; }
  const P = L.map((T) => { const own = Int32Array.from(T.flatMap((t) => [tri[t * 3], tri[t * 3 + 1], tri[t * 3 + 2]])), box = new THREE.Box3(), v = new THREE.Vector3(); for (const i of own) box.expandByPoint(v.fromArray(V, i * 3)); return { T, own, box, v: volumeOf(V, own), at: new THREE.Vector3().fromArray(V, own[0] * 3) }; });
  const ray = new THREE.Vector3(0.5773, 0.2113, 0.7887).normalize(), a = new THREE.Vector3(), b = new THREE.Vector3(), c = new THREE.Vector3(), q = new THREE.Vector3();
  for (const A of P) { let deep = 0; for (const B of P) if (A !== B && Math.abs(B.v) > Math.abs(A.v) && B.box.containsBox(A.box)) { const r = new THREE.Ray(A.at, ray); let n = 0; for (let i = 0; i < B.own.length; i += 3) { a.fromArray(V, B.own[i] * 3); b.fromArray(V, B.own[i + 1] * 3); c.fromArray(V, B.own[i + 2] * 3); if (r.intersectTriangle(a, b, c, false, q)) n++; } deep += n % 2; } if ((A.v < 0) !== (deep % 2 === 1)) flip(tri, A.T); }
}
function flip(tri, T) { const one = (t) => { const b = tri[t * 3 + 1]; tri[t * 3 + 1] = tri[t * 3 + 2]; tri[t * 3 + 2] = b; }; if (T) T.forEach(one); else for (let t = 0; t < tri.length / 3; t++) one(t); }

// ---------- Manifold in and out ----------
function solid(W, S) { let m; try { m = new W.Manifold(new W.Mesh({ numProp: 3, vertProperties: S.V, triVerts: Uint32Array.from(S.tri), faceID: Uint32Array.from(S.ids) })); } catch { return null; } /* not closed */ if (m.status() !== 'NoError' || m.isEmpty()) { m.delete(); return null; } return m; }
function fromSolid(m, id) { const q = m.getMesh(), np = q.numProp, n = q.vertProperties.length / np, V = new Float32Array(n * 3); for (let i = 0; i < n; i++) for (let k = 0; k < 3; k++) V[i * 3 + k] = q.vertProperties[i * np + k]; return meshOf(V, q.triVerts, id == null ? q.faceID : new Array(q.triVerts.length / 3).fill(id)); }
const need = () => { const W = manifold(); if (!W) throw new Error('The mesh engine is not ready. Try again in a moment'); return W; };
const GAPS = 'The surface has gaps, so this cannot be done yet. Use Check and Repair first';

/** Fewer triangles: no point further than tol (mm) from the surface it was. want: how many to aim for instead (the limit is then found). */
export function lighterMesh(g, { tol = 0.01, want = 0 }) {
  const W = need(), m = solid(W, shared(g)); if (!m) throw new Error(GAPS); let best = null, short = false;
  try {
    const at = (t) => { const r = m.simplify(t); if (r.status() !== 'NoError' || r.isEmpty()) { r.delete(); return null; } return { r, n: r.numTri(), t }; };
    if (!want) best = at(tol); else { let lo = 1e-6, hi = spanOf(g) * 0.01; best = at(hi); if (best && best.n > want) short = true; else for (let i = 0; i < 14; i++) { const t = Math.sqrt(lo * hi), x = at(t); if (x && x.n <= want) { best?.r.delete(); best = x; hi = t; } else { x?.r.delete(); lo = t; } } }
    if (!best) throw new Error(want ? 'That few triangles cannot hold this shape. Keep more' : 'The triangles could not be reduced with this limit. Use a smaller one');
    return { geom: fromSolid(best.r), tol: best.t, short };
  } finally { best?.r.delete(); m.delete(); }
}

// ---------- smooth ----------
/** Each point drawn towards its neighbours and pushed back out (Taubin), so bumps go and the size stays. keepEdges: points on edges sharper than `angle` degrees, and on flat faces, stay where they are. */
export function smoothMesh(g, { rounds = 10, angle = 40, keepEdges = true }) {
  const S = shared(g), { V, tri } = S, nV = V.length / 3, pair = sides(tri, nV); for (let h = 0; h < pair.length; h++) if (pair[h] < 0) throw new Error(GAPS);
  const N = new Float32Array(tri.length), a = new THREE.Vector3(), b = new THREE.Vector3(), c = new THREE.Vector3(); for (let t = 0; t < tri.length / 3; t++) { a.fromArray(V, tri[t * 3] * 3); b.fromArray(V, tri[t * 3 + 1] * 3).sub(a); c.fromArray(V, tri[t * 3 + 2] * 3).sub(a); b.cross(c).normalize().toArray(N, t * 3); }
  const lim = Math.cos((angle * Math.PI) / 180), still = new Uint8Array(nV), edge = new Uint8Array(tri.length), flatAt = new Uint8Array(nV).fill(1); const dot = (t, u) => N[t * 3] * N[u * 3] + N[t * 3 + 1] * N[u * 3 + 1] + N[t * 3 + 2] * N[u * 3 + 2];
  for (let h = 0; h < tri.length; h++) { const d = dot((h / 3) | 0, (pair[h] / 3) | 0); if (keepEdges && d < lim) { edge[h] = 1; still[tri[h]] = still[tri[nxt(h)]] = 1; } if (d < 0.999999) flatAt[tri[h]] = flatAt[tri[nxt(h)]] = 0; }
  if (keepEdges) for (let i = 0; i < nV; i++) if (flatAt[i]) still[i] = 1; let from = 0; for (let i = 0; i < nV; i++) from += still[i];
  if (from === nV) throw new Error('There is nothing to smooth: every point is on a flat face or a sharp edge. Untick "Keep sharp edges" or raise the angle');
  const cnt = new Uint16Array(nV); for (let h = 0; h < tri.length; h++) cnt[tri[h]]++; let P = Float64Array.from(V); const step = (k) => { const s = new Float64Array(nV * 3); for (let h = 0; h < tri.length; h++) { const i = tri[h] * 3, j = tri[nxt(h)] * 3; s[i] += P[j]; s[i + 1] += P[j + 1]; s[i + 2] += P[j + 2]; } for (let i = 0; i < nV; i++) if (!still[i]) for (let q = 0; q < 3; q++) P[i * 3 + q] += k * (s[i * 3 + q] / cnt[i] - P[i * 3 + q]); };
  for (let r = 0; r < rounds; r++) { step(0.5); step(-0.53); } let far = 0; for (let i = 0; i < nV; i++) far = Math.max(far, Math.hypot(P[i * 3] - V[i * 3], P[i * 3 + 1] - V[i * 3 + 1], P[i * 3 + 2] - V[i * 3 + 2]));
  return { geom: meshOf(P, tri, S.ids), far };
}

// ---------- hollow ----------
const inner = (g, outer) => { /* the hollow's own surface in a shelled mesh, turned to face outwards */ const S = shared(g), T = [], I = []; for (let t = 0; t < S.ids.length; t++) if (!outer.has(S.ids[t])) { T.push(S.tri[t * 3], S.tri[t * 3 + 2], S.tri[t * 3 + 1]); I.push(S.ids[t]); } return { V: S.V, tri: Int32Array.from(T), ids: Int32Array.from(I) }; };
/** Whether the wall is t thick everywhere: every point of the hollow and the middle of its triangles is t (or, in a corner, more) from the outside, and lies inside. */
function wallHolds(bvh, H, t) {
  const hit = {}, p = new THREE.Vector3(), q = new THREE.Vector3(); const ok = () => { const r = bvh.closestPointToPoint(p, hit); return r && r.distance > t * 0.97 - 1e-4; };
  const step = Math.max(1, Math.floor(H.tri.length / 3 / 40000)); for (let i = 0; i < H.tri.length / 3; i += step) { p.set(0, 0, 0); for (let k = 0; k < 3; k++) p.add(q.fromArray(H.V, H.tri[i * 3 + k] * 3)); p.divideScalar(3); if (!ok()) return false; p.fromArray(H.V, H.tri[i * 3] * 3); if (!ok()) return false; } return true;
}
/** Which side of a mesh a point is on, how far: positive inside (the sign from three rays, so a graze does not count). */
function depthIn(g) {
  const geo = nonIndexed(g).clone(), bvh = new MeshBVH(geo), hit = {}, p = new THREE.Vector3(), rays = [[0.5773, 0.2113, 0.7887], [-0.31, 0.83, 0.46], [0.13, -0.44, 0.89]].map((d) => new THREE.Vector3(...d).normalize()), ray = new THREE.Ray();
  return { bvh, at: (x, y, z) => { p.set(x, y, z); const d = bvh.closestPointToPoint(p, hit).distance; let n = 0; for (const r of rays) { ray.origin.copy(p); ray.direction.copy(r); n += bvh.raycast(ray, THREE.DoubleSide).length % 2; if (n === 2) break; } return n >= 2 ? d : -d; } };
}
/**
 * A wall t (mm) thick around a hollow; open: the faces (numbers) left out, so the hollow opens there. innerId(face) names the hollow's faces.
 * A machined shape's hollow keeps flat faces and corners. Where that would cross itself (a figure, a scan) the hollow is made from the
 * distance to the outside, in cells: { geom, cells: their size or 0 }.
 */
export function hollowMesh(g, { t, open, innerId }) {
  const W = need(), box = bboxOf(g), size = box.getSize(new THREE.Vector3()); if (t * 2 >= Math.min(size.x, size.y, size.z)) throw new Error('The wall is too thick: nothing would be left to hollow out');
  const S0 = shared(g), base = solid(W, S0); if (!base) throw new Error(GAPS); const D = depthIn(g), outer = new Set(S0.ids), V0 = Math.abs(signedVolume(g));
  try {
    try { const s = shellSolid(g, open, t, false, innerId), H = inner(s, outer), v = signedVolume(s); if (v > 0 && v < V0 && (open.size || wallHolds(D.bvh, H, t))) { const m = solid(W, shared(s)); if (m) { const sound = Math.abs(m.volume() - v) < v * 1e-3; m.delete(); if (sound) return { geom: s, cells: 0 }; } } } catch { /* made in cells */ }
    if (open.size) throw new Error('The hollow would cross itself with these open faces. Leave them out, then cut the opening with Cut Extrude or Plane Cut');
    const cells = Math.max(Math.min(t / 1.5, Math.max(size.x, size.y, size.z) / 60), Math.cbrt((size.x * size.y * size.z) / 1.5e6)); const k = t; const b = { min: box.min.toArray(), max: box.max.toArray() };
    const far = W.Manifold.levelSet((p) => D.at(p[0], p[1], p[2]) - k, b, cells, 0); if (far.isEmpty()) { far.delete(); throw new Error('The wall is too thick: nothing would be left to hollow out'); }
    const id = innerId([...outer][0]), L = shared(fromSolid(far, id)); far.delete(); const hole = solid(W, L), r = hole && base.subtract(hole); hole?.delete(); if (!r || r.isEmpty()) { r?.delete(); throw new Error('The hollow could not be made. Try another thickness'); }
    const out = fromSolid(r); r.delete(); return { geom: out, cells };
  } finally { base.delete(); }
}
