// Mesh modeling kernel: solid builders, booleans (BVH CSG), topology extraction, offsets.
import * as THREE from 'three';
import { Brush, Evaluator, ADDITION, SUBTRACTION, INTERSECTION } from 'three-bvh-csg';
import { MeshBVH, acceleratedRaycast } from 'three-mesh-bvh';
import { v2, polyArea } from '../util/math.js';
import { regionsFromSegments } from '../sketch/regions.js';
import { manifold } from './manifold.js';

THREE.Mesh.prototype.raycast = acceleratedRaycast;

export const FACE = (uid, local) => uid * 4096 + local;
export const faceFeature = (fid) => Math.floor(fid / 4096);

export class MB { // triangle soup builder
  constructor() { this.p = []; this.f = []; }
  tri(a, b, c, fid) {
    const ab = new THREE.Vector3().subVectors(b, a), ac = new THREE.Vector3().subVectors(c, a);
    if (ab.cross(ac).lengthSq() < 1e-16) return;
    this.p.push(a.x, a.y, a.z, b.x, b.y, b.z, c.x, c.y, c.z); this.f.push(fid, fid, fid);
  }
  quad(a, b, c, d, fid) { this.tri(a, b, c, fid); this.tri(a, c, d, fid); }
  geometry() { return makeGeom(this.p, this.f); }
}

export function makeGeom(p, f) {
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(p, 3));
  g.setAttribute('faceId', new THREE.Float32BufferAttribute(f, 1));
  g.computeVertexNormals();
  return g;
}

export function signedVolume(g) {
  const p = g.attributes.position.array; let V = 0; const idx = g.index ? g.index.array : null; const n = idx ? idx.length : p.length / 3;
  for (let i = 0; i < n; i += 3) {
    const a = (idx ? idx[i] : i) * 3, b = (idx ? idx[i + 1] : i + 1) * 3, c = (idx ? idx[i + 2] : i + 2) * 3;
    V += (p[a] * (p[b + 1] * p[c + 2] - p[b + 2] * p[c + 1]) - p[a + 1] * (p[b] * p[c + 2] - p[b + 2] * p[c]) + p[a + 2] * (p[b] * p[c + 1] - p[b + 1] * p[c])) / 6;
  }
  return V;
}
export function flipGeom(g) {
  const p = g.attributes.position.array;
  for (let i = 0; i < p.length; i += 9) for (let k = 0; k < 3; k++) { const t = p[i + 3 + k]; p[i + 3 + k] = p[i + 6 + k]; p[i + 6 + k] = t; }
  g.attributes.position.needsUpdate = true; g.computeVertexNormals(); return g;
}
export function orient(g) { if (signedVolume(g) < 0) flipGeom(g); return g; }
export function nonIndexed(g) { return g.index ? g.toNonIndexed() : g; }
export function cloneGeom(g) { return g.clone(); }
export function transformGeom(g, m) { const r = g.clone().applyMatrix4(m); if (m.determinant() < 0) flipGeom(r); r.computeVertexNormals(); return r; }
export function mergeGeoms(list) {
  const p = [], f = [];
  for (const g0 of list) { const g = nonIndexed(g0); for (const x of g.attributes.position.array) p.push(x); for (const x of g.attributes.faceId.array) f.push(x); } /* no spread: big parts overflowed the stack */
  return makeGeom(p, f);
}
export function remapFaces(g, fn) { const a = g.attributes.faceId.array; for (let i = 0; i < a.length; i++) a[i] = fn(a[i]); g.attributes.faceId.needsUpdate = true; return g; }

// ---------------- boolean operations ----------------
const evaluator = new Evaluator(); evaluator.attributes = ['position', 'normal', 'faceId']; evaluator.useGroups = false;
function brush(g) { const gg = nonIndexed(g).clone(); if (!gg.attributes.normal) gg.computeVertexNormals(); const b = new Brush(indexed(gg)); b.updateMatrixWorld(); return b; }
export function indexed(g) { // vertex-share identical (position,faceId) to give the BVH an index
  const p = g.attributes.position.array, f = g.attributes.faceId.array, nrm = g.attributes.normal?.array;
  const map = new Map(); const P = [], F = [], N = [], I = [];
  for (let i = 0; i < p.length / 3; i++) {
    const k = `${Math.round(p[i * 3] * 1e5)},${Math.round(p[i * 3 + 1] * 1e5)},${Math.round(p[i * 3 + 2] * 1e5)},${f[i]}`;
    let id = map.get(k); if (id === undefined) { id = P.length / 3; map.set(k, id); P.push(p[i * 3], p[i * 3 + 1], p[i * 3 + 2]); F.push(f[i]); if (nrm) N.push(nrm[i * 3], nrm[i * 3 + 1], nrm[i * 3 + 2]); }
    I.push(id);
  }
  // drop triangles made degenerate by merging (zero-area triangles break BVH raycasts)
  const J = []; for (let t = 0; t < I.length; t += 3) { const a = I[t], b = I[t + 1], c = I[t + 2]; if (a === b || b === c || a === c) continue; const ax = P[a * 3], ay = P[a * 3 + 1], az = P[a * 3 + 2]; const ux = P[b * 3] - ax, uy = P[b * 3 + 1] - ay, uz = P[b * 3 + 2] - az, vx = P[c * 3] - ax, vy = P[c * 3 + 1] - ay, vz = P[c * 3 + 2] - az; const cx = uy * vz - uz * vy, cy = uz * vx - ux * vz, cz = ux * vy - uy * vx; if (cx * cx + cy * cy + cz * cz < 1e-18) continue; J.push(a, b, c); }
  const out = new THREE.BufferGeometry(); out.setAttribute('position', new THREE.Float32BufferAttribute(P, 3)); out.setAttribute('faceId', new THREE.Float32BufferAttribute(F, 1));
  if (nrm) out.setAttribute('normal', new THREE.Float32BufferAttribute(N, 3)); out.setIndex(J); return out; /* J itself: spreading it into push() overflowed the stack on big parts (the user's holder part fillet fallback) */
}
/** Planar faces of a non-indexed mesh: [{ n, d, tris }] (face id groups whose triangles share one plane). */
function planarFaces(g) {
  const P = g.attributes.position.array, F = g.attributes.faceId.array; const groups = new Map();
  for (let t = 0; t < P.length / 9; t++) { const id = F[t * 3]; let G = groups.get(id); if (!G) groups.set(id, (G = [])); G.push(t); }
  const out = [];
  for (const tris of groups.values()) {
    let nx = 0, ny = 0, nz = 0; const ns = [];
    for (const t of tris) { const o = t * 9; const ux = P[o + 3] - P[o], uy = P[o + 4] - P[o + 1], uz = P[o + 5] - P[o + 2], vx = P[o + 6] - P[o], vy = P[o + 7] - P[o + 1], vz = P[o + 8] - P[o + 2]; const cx = uy * vz - uz * vy, cy = uz * vx - ux * vz, cz = ux * vy - uy * vx; nx += cx; ny += cy; nz += cz; ns.push([cx, cy, cz]); }
    const l = Math.hypot(nx, ny, nz); if (l < 1e-12) continue; nx /= l; ny /= l; nz /= l;
    let ok = true; for (const [cx, cy, cz] of ns) { const m = Math.hypot(cx, cy, cz); if (m > 1e-12 && (cx * nx + cy * ny + cz * nz) / m < 0.999999) { ok = false; break; } } if (!ok) continue;
    const d = nx * P[tris[0] * 9] + ny * P[tris[0] * 9 + 1] + nz * P[tris[0] * 9 + 2]; out.push({ n: [nx, ny, nz], d, tris });
  }
  return out;
}
/**
 * three-bvh-csg is extremely slow (20x+) when a tool face lies exactly on a body face, which is the normal case
 * for a cut sketched on a face. Move such tool faces 2e-4 mm in the direction that leaves the result unchanged:
 * subtract — out of the body; union — into the body.
 */
function separateCoplanar(a, b, op) {
  if (op === 'intersect') return b;
  const A = planarFaces(a); if (!A.length) return b; const Bf = planarFaces(b); if (!Bf.length) return b;
  let span = 1; const pa = a.attributes.position.array; for (let i = 0; i < pa.length; i++) span = Math.max(span, Math.abs(pa[i]));
  const tolD = Math.max(1e-6, span * 2e-8), eps = 2e-4; const moves = new Map(); const key = (x, y, z) => `${Math.round(x * 1e5)},${Math.round(y * 1e5)},${Math.round(z * 1e5)}`;
  const P = b.attributes.position.array;
  for (const fb of Bf) {
    const m = A.find((fa) => Math.abs(Math.abs(fa.n[0] * fb.n[0] + fa.n[1] * fb.n[1] + fa.n[2] * fb.n[2]) - 1) < 1e-6 && Math.abs((fa.n[0] * fb.n[0] + fa.n[1] * fb.n[1] + fa.n[2] * fb.n[2]) > 0 ? fa.d - fb.d : fa.d + fb.d) < tolD);
    if (!m) continue; const same = m.n[0] * fb.n[0] + m.n[1] * fb.n[1] + m.n[2] * fb.n[2] > 0;
    const s = (op === 'subtract') === same ? eps : -eps; // along the tool face normal
    const dir = [fb.n[0] * s, fb.n[1] * s, fb.n[2] * s]; const sig = dir.map((x) => x.toFixed(9)).join();
    for (const t of fb.tris) for (let k = 0; k < 3; k++) { // a vertex on several moved faces gets each face's move once
      const o = t * 9 + k * 3; const kk = key(P[o], P[o + 1], P[o + 2]); let mv = moves.get(kk); if (!mv) moves.set(kk, (mv = { v: [0, 0, 0], seen: new Set() }));
      if (!mv.seen.has(sig)) { mv.seen.add(sig); mv.v[0] += dir[0]; mv.v[1] += dir[1]; mv.v[2] += dir[2]; } }
  }
  if (!moves.size) return b;
  const out = b.clone(); const Q = out.attributes.position.array;
  for (let i = 0; i < Q.length; i += 3) { const mv = moves.get(key(P[i], P[i + 1], P[i + 2])); if (mv) { Q[i] += mv.v[0]; Q[i + 1] += mv.v[1]; Q[i + 2] += mv.v[2]; } }
  out.attributes.position.needsUpdate = true; out.boundsTree = null; return out;
}
/** Union of two solids that only touch on one plane (a boss standing on a face): no 3D boolean is needed. The
 *  touching faces are combined in 2D (each keeps what the other does not cover), the rest of both meshes is kept,
 *  and tool walls that continue a body wall take that wall's face id so no seam is left. Returns null if the
 *  solids do anything more than touch. */
function touchUnion(a, b) {
  const Bf = planarFaces(b); if (!Bf.length) return null;
  const PA = a.attributes.position.array, PB = b.attributes.position.array, FA = a.attributes.faceId.array, FB = b.attributes.faceId.array;
  let span = 1; for (let i = 0; i < PA.length; i++) span = Math.max(span, Math.abs(PA[i])); const tol = Math.max(1e-6, span * 2e-8), tolS = Math.max(1e-5, span * 1e-7);
  // a tool face lying on a body face, the two facing each other
  // a tool face lying on body triangles that face it (body faces are tested per triangle: slivers may spoil their flatness)
  const cands = []; for (const fb of Bf) { const n = fb.n.map((x) => -x), d = -fb.d; if (cands.some((c) => c.n[0] * n[0] + c.n[1] * n[1] + c.n[2] * n[2] > 1 - 1e-6 && Math.abs(c.d - d) < tol)) continue;
    let hit = false; for (let t = 0; t < PA.length / 9 && !hit; t++) { const o = t * 9; let ok = true; for (let k = 0; k < 3 && ok; k++) ok = Math.abs(PA[o + k * 3] * n[0] + PA[o + k * 3 + 1] * n[1] + PA[o + k * 3 + 2] * n[2] - d) < tolS; if (!ok) continue;
      const cx = (PA[o + 4] - PA[o + 1]) * (PA[o + 8] - PA[o + 2]) - (PA[o + 5] - PA[o + 2]) * (PA[o + 7] - PA[o + 1]), cy = (PA[o + 5] - PA[o + 2]) * (PA[o + 6] - PA[o]) - (PA[o + 3] - PA[o]) * (PA[o + 8] - PA[o + 2]), cz = (PA[o + 3] - PA[o]) * (PA[o + 7] - PA[o + 1]) - (PA[o + 4] - PA[o + 1]) * (PA[o + 6] - PA[o]);
      hit = cx * n[0] + cy * n[1] + cz * n[2] > 0; }
    if (hit) cands.push({ n, d }); }
  if (cands.length !== 1) return null; const { n, d } = cands[0]; const dist = (P, i) => P[i] * n[0] + P[i + 1] * n[1] + P[i + 2] * n[2] - d;
  for (let i = 0; i < PB.length; i += 3) if (dist(PB, i) < -tolS) return null; // the tool stays on the outer side
  const bb = new THREE.Box3(); for (let i = 0; i < PB.length; i += 3) bb.expandByPoint(new THREE.Vector3(PB[i], PB[i + 1], PB[i + 2])); bb.expandByScalar(-tolS * 10);
  const tb = new THREE.Box3(), V = new THREE.Vector3();
  for (let t = 0; t < PA.length / 9; t++) { tb.makeEmpty(); for (let k = 0; k < 3; k++) tb.expandByPoint(V.set(PA[t * 9 + k * 3], PA[t * 9 + k * 3 + 1], PA[t * 9 + k * 3 + 2])); if (!tb.intersectsBox(bb)) continue;
    for (let k = 0; k < 3; k++) if (dist(PA, t * 9 + k * 3) > tolS) return null; } // nothing of the body reaches into the tool
  // 2D frame on the plane
  const N = new THREE.Vector3(...n); const U = Math.abs(N.x) < 0.9 ? new THREE.Vector3(1, 0, 0) : new THREE.Vector3(0, 1, 0); U.sub(N.clone().multiplyScalar(U.dot(N))).normalize(); const W = N.clone().cross(U);
  const to2 = (P, i) => [P[i] * U.x + P[i + 1] * U.y + P[i + 2] * U.z, P[i] * W.x + P[i + 1] * W.y + P[i + 2] * W.z];
  const to3 = (q) => N.clone().multiplyScalar(d).addScaledVector(U, q[0]).addScaledVector(W, q[1]);
  const onPlane = (P, F, sgn) => { const out = []; for (let t = 0; t < P.length / 9; t++) { if (dist(P, t * 9) ** 2 + dist(P, t * 9 + 3) ** 2 + dist(P, t * 9 + 6) ** 2 > 3 * tolS * tolS) continue;
    const o = t * 9; const cx = (P[o + 4] - P[o + 1]) * (P[o + 8] - P[o + 2]) - (P[o + 5] - P[o + 2]) * (P[o + 7] - P[o + 1]), cy = (P[o + 5] - P[o + 2]) * (P[o + 6] - P[o]) - (P[o + 3] - P[o]) * (P[o + 8] - P[o + 2]), cz = (P[o + 3] - P[o]) * (P[o + 7] - P[o + 1]) - (P[o + 4] - P[o + 1]) * (P[o + 6] - P[o]);
    if ((cx * n[0] + cy * n[1] + cz * n[2]) * sgn <= 0) continue; out.push({ t, fid: F[t * 3], p: [to2(P, o), to2(P, o + 3), to2(P, o + 6)] }); } return out; };
  const TA = onPlane(PA, FA, 1), TB = onPlane(PB, FB, -1); if (!TA.length || !TB.length) return null;
  // outline segments of both touching areas (edges used once within each set)
  const segs = []; const outline = (T) => { const c = new Map(); const k = (p) => `${Math.round(p[0] / tolS)},${Math.round(p[1] / tolS)}`;
    for (const x of T) for (let i = 0; i < 3; i++) { const p = x.p[i], q = x.p[(i + 1) % 3]; const kk = [k(p), k(q)].sort().join('|'); const e = c.get(kk); if (e) e.n++; else c.set(kk, { a: p, b: q, n: 1 }); }
    for (const e of c.values()) if (e.n === 1) segs.push({ a: e.a, b: e.b, ent: 0 }); };
  outline(TA); outline(TB);
  const R = regionsFromSegments(segs);
  const inT = (q, T) => { for (const x of T) { const [p0, p1, p2] = x.p; const d1 = v2.cross(v2.sub(p1, p0), v2.sub(q, p0)), d2 = v2.cross(v2.sub(p2, p1), v2.sub(q, p1)), d3 = v2.cross(v2.sub(p0, p2), v2.sub(q, p2)); if ((d1 >= 0 && d2 >= 0 && d3 >= 0) || (d1 <= 0 && d2 <= 0 && d3 <= 0)) return x; } return null; };
  const pos = [], fid = []; const push = (P, F, skip) => { for (let t = 0; t < P.length / 9; t++) { if (skip.has(t)) continue; for (let k = 0; k < 9; k++) pos.push(P[t * 9 + k]); fid.push(F[t * 3], F[t * 3], F[t * 3]); } };
  push(PA, FA, new Set(TA.map((x) => x.t))); push(PB, FB, new Set(TB.map((x) => x.t)));
  for (const f of R.faces) { if (f.area < 1e-12) continue; const q = f.sample; const ia = inT(q, TA), ib = inT(q, TB); if (!!ia === !!ib) continue; // both: inside; neither: a gap
    const tris = THREE.ShapeUtils.triangulateShape(f.outer.map((p) => new THREE.Vector2(p[0], p[1])), f.holes.map((h) => h.map((p) => new THREE.Vector2(p[0], p[1])))); const all = [...f.outer, ...f.holes.flat()];
    const up = !!ia; const id = (ia || ib).fid;
    for (const t of tris) { let [x, y, z] = t.map((i) => all[i]); const ccw = v2.cross(v2.sub(y, x), v2.sub(z, x)) > 0; if (ccw !== up) [y, z] = [z, y]; for (const p of [x, y, z]) { const v = to3(p); pos.push(v.x, v.y, v.z); } fid.push(id, id, id); } }
  // tool walls that carry on a body wall (same edge on the plane, same normal) become that wall
  const triN = (P, o) => { const v = new THREE.Vector3(P[o + 3] - P[o], P[o + 4] - P[o + 1], P[o + 5] - P[o + 2]).cross(new THREE.Vector3(P[o + 6] - P[o], P[o + 7] - P[o + 1], P[o + 8] - P[o + 2])); return v.normalize(); };
  const ek = (P, i, j) => { const k = (o) => `${Math.round(P[o] / tolS)},${Math.round(P[o + 1] / tolS)},${Math.round(P[o + 2] / tolS)}`; return [k(i), k(j)].sort().join('|'); };
  const bodyEdge = new Map(); for (let t = 0; t < PA.length / 9; t++) { const o = t * 9; for (let k = 0; k < 3; k++) { const i = o + k * 3, j = o + ((k + 1) % 3) * 3; if (Math.abs(dist(PA, i)) > tolS || Math.abs(dist(PA, j)) > tolS) continue; const nn = triN(PA, o); if (Math.abs(nn.dot(N)) > 0.5) continue; bodyEdge.set(ek(PA, i, j), { fid: FA[t * 3], nn }); } }
  const votes = new Map(); for (let t = 0; t < PB.length / 9; t++) { const o = t * 9; for (let k = 0; k < 3; k++) { const i = o + k * 3, j = o + ((k + 1) % 3) * 3; if (Math.abs(dist(PB, i)) > tolS || Math.abs(dist(PB, j)) > tolS) continue; const be = bodyEdge.get(ek(PB, i, j)); if (!be) continue; const tn = triN(PB, o); if (Math.abs(tn.dot(N)) > 0.5) continue; const v = votes.get(FB[t * 3]) || new Map(); votes.set(FB[t * 3], v); const ok = tn.dot(be.nn) > 1 - 1e-4; /* under 1°: facets of a round differ by several degrees */ const key = ok ? be.fid : -1; v.set(key, (v.get(key) || 0) + 1); } }
  const remap = new Map(); for (const [tf, v] of votes) { const best = [...v].sort((x, y) => y[1] - x[1])[0]; let tot = 0; for (const c of v.values()) tot += c; if (best[0] >= 0 && best[1] >= tot * 0.9) remap.set(tf, best[0]); }
  const nA = (PA.length / 9) - TA.length; if (remap.size) for (let i = nA * 3; i < fid.length; i++) { const r = remap.get(fid[i]); if (r != null) fid[i] = r; }
  return makeGeom(pos, fid);
}
/** Outline loops (2D, in frame coords) of the mesh triangles lying in the frame's plane. */
export function planeOutlineLoops(g, frame) {
  const P = g.attributes.position.array; let span = 1; for (let i = 0; i < P.length; i++) span = Math.max(span, Math.abs(P[i])); const tol = Math.max(1e-5, span * 1e-7);
  const V = new THREE.Vector3(); const pts = new Map(); const key = (q) => `${Math.round(q[0] / tol)},${Math.round(q[1] / tol)}`;
  const cnt = new Map();
  for (let t = 0; t < P.length / 9; t++) { const q = []; let ok = true; for (let k = 0; k < 3 && ok; k++) { V.set(P[t * 9 + k * 3], P[t * 9 + k * 3 + 1], P[t * 9 + k * 3 + 2]); if (Math.abs(frame.dist(V)) > tol) ok = false; else q.push(frame.to2(V)); } if (!ok) continue;
    if (Math.abs(v2.cross(v2.sub(q[1], q[0]), v2.sub(q[2], q[0]))) < 1e-14) continue; const ks = q.map(key); ks.forEach((k, i) => pts.set(k, q[i]));
    for (let i = 0; i < 3; i++) { const a = ks[i], b = ks[(i + 1) % 3]; if (a === b) continue; const e = a < b ? `${a}|${b}` : `${b}|${a}`; cnt.set(e, (cnt.get(e) || 0) + 1); } }
  const adj = new Map(); for (const [e, c] of cnt) { if (c !== 1) continue; const [a, b] = e.split('|'); for (const [x, y] of [[a, b], [b, a]]) { if (!adj.has(x)) adj.set(x, []); adj.get(x).push(y); } }
  const loops = []; const used = new Set(); const ek = (a, b) => (a < b ? `${a}|${b}` : `${b}|${a}`);
  for (const start of adj.keys()) { for (const nb of adj.get(start)) { if (used.has(ek(start, nb))) continue; const L = [start]; let prev = start, cur = nb; used.add(ek(start, nb)); let guard = 0;
    while (cur !== start && guard++ < 1e6) { L.push(cur); const nx = (adj.get(cur) || []).find((x) => x !== prev && !used.has(ek(cur, x))); if (!nx) break; used.add(ek(cur, nx)); prev = cur; cur = nx; }
    if (cur === start && L.length > 2) loops.push(L.map((k) => pts.get(k))); } }
  return loops;
}
/** Whether most walls on a loop from planeOutlineLoops rise above the plane (towards frame.n) rather than drop below it. */
export function loopRisesAbove(g, frame, loop) {
  const P = g.attributes.position.array; let span = 1; for (let i = 0; i < P.length; i++) span = Math.max(span, Math.abs(P[i])); const tol = Math.max(1e-5, span * 1e-7);
  const V = new THREE.Vector3(); const key = (q) => `${Math.round(q[0] / tol)},${Math.round(q[1] / tol)}`; const on = new Set(loop.map(key)); let up = 0, down = 0;
  for (let t = 0; t < P.length / 9; t++) { let u = 0, d = 0, touch = false; for (let k = 0; k < 3; k++) { V.set(P[t * 9 + k * 3], P[t * 9 + k * 3 + 1], P[t * 9 + k * 3 + 2]); const h = frame.dist(V); if (h > tol) u++; else if (h < -tol) d++; else if (on.has(key(frame.to2(V)))) touch = true; } if (touch) { up += u; down += d; } }
  return up > down;
}
/** Whether two meshes are the same surface, triangle for triangle: the boolean cannot cope with that, and has no work to do. */
function sameSurface(a, b) {
  const P = a.attributes.position.array, Q = b.attributes.position.array; if (P.length !== Q.length) return false;
  const tris = (R) => { const s = new Set(); for (let t = 0; t < R.length; t += 9) { const v = [0, 3, 6].map((k) => `${Math.round(R[t + k] * 1e4)},${Math.round(R[t + k + 1] * 1e4)},${Math.round(R[t + k + 2] * 1e4)}`).sort(); s.add(v.join('|')); } return s; };
  const A = tris(P), B = tris(Q); if (A.size !== B.size) return false; for (const k of A) if (!B.has(k)) return false; return true;
}
/** A copy grown very slightly about its centre, so its surfaces no longer lie exactly on another solid's. */
function nudged(g, by = 2e-4) { g.computeBoundingBox(); const C = g.boundingBox.getCenter(new THREE.Vector3()); const c = g.clone(); const p = c.attributes.position; for (let i = 0; i < p.count; i++) p.setXYZ(i, C.x + (p.getX(i) - C.x) * (1 + by), C.y + (p.getY(i) - C.y) * (1 + by), C.z + (p.getZ(i) - C.z) * (1 + by)); p.needsUpdate = true; c.computeBoundingBox(); c.computeBoundingSphere(); return c; }
/** Closes the tiny cracks a boolean can leave where a curved cut meets a large flat triangle: each small loop of open edges is filled with a fan of triangles, in the face of its neighbours. Loops longer than a small fraction of the part are left alone. */
/** Edges that are not shared by exactly two triangles, after the usual weld: 0 for a clean closed solid. */
function badEdgeCount(p) { const { tv } = weldShared(p); const c = new Map(); for (let i = 0; i < tv.length; i += 3) for (let k = 0; k < 3; k++) { const u = tv[i + k], w = tv[i + (k + 1) % 3]; if (u === w) continue; const e = u < w ? u * 4194304 + w : w * 4194304 + u; c.set(e, (c.get(e) || 0) + 1); } let n = 0; for (const v of c.values()) if (v !== 2) n++; return n; }
/** Merges vertices closer than a few thousandths of a millimetre on a part this size, then drops the triangles that fold away and pairs that cancel. A curved cut crossing a large flat triangle near its corner can leave clusters of such specks, which show as stray edges. */
function collapseSpecks(g) {
  const p = g.attributes.position.array, f = g.attributes.faceId.array; g.computeBoundingBox(); const span = g.boundingBox.getSize(new THREE.Vector3()).length(); const tol = span * 5e-5, cell = tol * 2; /* 0.0075 mm on a 150 mm part */
  const grid = new Map(), rep = [], vid = new Int32Array(p.length / 3); const hk = (a, b, c) => `${a},${b},${c}`;
  for (let i = 0; i < p.length / 3; i++) { const x = p[i * 3], y = p[i * 3 + 1], z = p[i * 3 + 2]; const gx = Math.floor(x / cell), gy = Math.floor(y / cell), gz = Math.floor(z / cell); let found = -1;
    for (let dx = -1; dx <= 1 && found < 0; dx++) for (let dy = -1; dy <= 1 && found < 0; dy++) for (let dz = -1; dz <= 1 && found < 0; dz++) { const l = grid.get(hk(gx + dx, gy + dy, gz + dz)); if (l) for (const id of l) { const r = rep[id]; if (Math.hypot(r[0] - x, r[1] - y, r[2] - z) < tol) { found = id; break; } } }
    if (found < 0) { found = rep.length; rep.push([x, y, z]); const k = hk(gx, gy, gz); (grid.get(k) || grid.set(k, []).get(k)).push(found); } vid[i] = found; }
  const tris = new Map(); const keep = [];
  for (let t = 0; t < p.length / 9; t++) { const a = vid[t * 3], b2 = vid[t * 3 + 1], c = vid[t * 3 + 2]; if (a === b2 || b2 === c || a === c) continue; const s = [a, b2, c].sort((u, w) => u - w).join('_'); const turn = (a < b2) + (b2 < c) + (c < a); const o = turn === 1 ? 1 : 0; /* winding, up to rotation */
    const prev = tris.get(s); if (prev && prev.o !== o) { keep[prev.i] = null; tris.delete(s); continue; } /* two copies facing away from each other: a fold, both go */ if (prev) continue; tris.set(s, { o, i: keep.length }); keep.push(t); }
  const P = [], F = []; for (const t of keep) { if (t == null) continue; for (let k = 0; k < 3; k++) { const r = rep[vid[t * 3 + k]]; P.push(r[0], r[1], r[2]); } F.push(f[t * 3], f[t * 3], f[t * 3]); }
  return makeGeom(P, F);
}
function mendCracks(g) {
  const p = g.attributes.position.array, f = g.attributes.faceId.array; const { verts, tv } = weldShared(p); const nT = tv.length / 3;
  const he = new Map(); const key = (u, w) => u * 4194304 + w;
  for (let t = 0; t < nT; t++) for (let k = 0; k < 3; k++) { const u = tv[t * 3 + k], w = tv[t * 3 + (k + 1) % 3]; if (u !== w) he.set(key(u, w), t); }
  const next = new Map(); for (const [k, t] of he) { const u = Math.floor(k / 4194304), w = k % 4194304; if (!he.has(key(w, u))) { if (next.has(u)) return null; next.set(u, { w, t }); } } /* open edges, as u -> w along the edge of the triangle that has them; a vertex with two is too tangled to mend here */
  if (!next.size) return null;
  g.computeBoundingBox(); const span = g.boundingBox.getSize(new THREE.Vector3()).length(); const P = Array.from(p), F = Array.from(f); const used = new Set(); let filled = 0;
  for (const start of next.keys()) {
    if (used.has(start)) continue; const loop = []; let u = start, t0 = next.get(start).t;
    while (!used.has(u) && next.has(u) && loop.length < 64) { used.add(u); loop.push(u); u = next.get(u).w; }
    if (u !== start || loop.length < 3) continue; let len = 0; for (let i = 0; i < loop.length; i++) len += verts[loop[i]].distanceTo(verts[loop[(i + 1) % loop.length]]);
    if (len > span * 0.02) continue;
    const id = f[t0 * 3]; const o = verts[loop[0]];
    for (let i = loop.length - 1; i > 1; i--) { const a = verts[loop[i]], c = verts[loop[i - 1]]; P.push(o.x, o.y, o.z, a.x, a.y, a.z, c.x, c.y, c.z); F.push(id, id, id); } /* walked against the open edges, so the new triangles face the same way as their neighbours */
    filled++;
  }
  return filled ? makeGeom(P, F) : null;
}
/** Specks merged away, kept only when that leaves fewer badly shared edges. */
function tidy(g) { let best = g, bad = badEdgeCount(g.attributes.position.array); for (let round = 0; round < 3 && bad; round++) { let c = collapseSpecks(best); c = cleanup(c); const m = mendCracks(c); if (m) c = m; const n = badEdgeCount(c.attributes.position.array); if (n >= bad) break; best = c; bad = n; } return best; }
/** A boolean by Manifold, keeping each triangle's face id (Manifold carries it through as faceID). Null when Manifold is not
 *  loaded, an input is not a closed solid, or the result is empty or not closed: the older mesh booleans then try. */
/** Where a and b share a surface (a cap in one plane, a cone both walls run along), Manifold names each triangle there after
 *  either. Every triangle named after b that lies on a's surface takes the name of a's face under it (in place). */
function nameShared(P, F, a) {
  const g = nonIndexed(a).clone(); const bvh = new MeshBVH(g); const idx = g.index.array, fa = g.attributes.faceId.array; const idsA = new Set(Array.from(fa, Math.round));
  g.computeBoundingBox(); const tol = g.boundingBox.getSize(new THREE.Vector3()).length() * 1e-6; const q = new THREE.Vector3(); const hit = {};
  for (let t = 0; t < P.length / 9; t++) { if (idsA.has(F[t * 3])) continue; const o = t * 9; let on = true, id = null;
    for (const w of [[1 / 3, 1 / 3, 1 / 3], [0.6, 0.2, 0.2], [0.2, 0.6, 0.2], [0.2, 0.2, 0.6]]) { q.set(w[0] * P[o] + w[1] * P[o + 3] + w[2] * P[o + 6], w[0] * P[o + 1] + w[1] * P[o + 4] + w[2] * P[o + 7], w[0] * P[o + 2] + w[1] * P[o + 5] + w[2] * P[o + 8]); const r = bvh.closestPointToPoint(q, hit); if (!r || r.distance > tol) { on = false; break; } if (id === null) id = Math.round(fa[idx[r.faceIndex * 3]]); }
    if (on && id !== null) F[o / 3] = F[o / 3 + 1] = F[o / 3 + 2] = id; }
}
function csgManifold(a, b, op) {
  const W = manifold(); if (!W) return null; const made = [];
  const toM = (g0) => { const g = nonIndexed(g0); const p = g.attributes.position.array, f = g.attributes.faceId.array; const { verts, tv } = weldTol(p);
    const vp = new Float32Array(verts.length * 3); verts.forEach((v, i) => { vp[i * 3] = v.x; vp[i * 3 + 1] = v.y; vp[i * 3 + 2] = v.z; });
    const tri = [], fid = []; for (let t = 0; t < tv.length / 3; t++) { const i = tv[t * 3], j = tv[t * 3 + 1], k = tv[t * 3 + 2]; if (i === j || j === k || i === k) continue; tri.push(i, j, k); fid.push(Math.round(f[t * 3])); }
    const mesh = new W.Mesh({ numProp: 3, vertProperties: vp, triVerts: Uint32Array.from(tri), faceID: Uint32Array.from(fid) }); mesh.merge(); const m = new W.Manifold(mesh); made.push(m); return m; };
  try {
    const A = toM(a), B = toM(b); if (A.status() !== 'NoError' || B.status() !== 'NoError' || A.isEmpty()) return null;
    const R = op === 'union' ? A.add(B) : op === 'subtract' ? A.subtract(B) : A.intersect(B); made.push(R); if (R.status() !== 'NoError' || R.isEmpty()) return null;
    const m = R.getMesh(); const np = m.numProp, vp = m.vertProperties, tv = m.triVerts, fid = m.faceID; const P = new Array(tv.length * 3), F = new Array(tv.length);
    for (let t = 0; t < tv.length / 3; t++) { const id = fid && fid.length ? fid[t] : 0; for (let k = 0; k < 3; k++) { const v = tv[t * 3 + k] * np; P[(t * 3 + k) * 3] = vp[v]; P[(t * 3 + k) * 3 + 1] = vp[v + 1]; P[(t * 3 + k) * 3 + 2] = vp[v + 2]; F[t * 3 + k] = id; } }
    nameShared(P, F, a);
    const g = makeGeom(P, F); return signedVolume(g) > 0 ? g : null;
  } catch (e) { return null; } finally { for (const m of made) { try { m.delete(); } catch { /* gone */ } } }
}
export function csg(a, b, op) {
  if (op !== 'subtract' && sameSurface(a, b)) return a; // a solid joined to, or intersected with, itself is itself
  if (op === 'union') { const t = touchUnion(a, b); if (t) return cleanup(retriangulatePlanar(t)); }
  { const M = csgManifold(a, b, op); if (M) return M; } /* Manifold first: seconds where the way below took minutes on a fine part; the way below stays for meshes Manifold will not take (not closed) */
  const OP = op === 'union' ? ADDITION : op === 'subtract' ? SUBTRACTION : INTERSECTION;
  const run = (tool) => { const r = evaluator.evaluate(brush(a), brush(separateCoplanar(a, tool, op)), OP); const g = nonIndexed(r.geometry); return cleanup(retriangulatePlanar(makeGeom(Array.from(g.attributes.position.array), Array.from(g.attributes.faceId.array).map(Math.round)))); };
  const openOf = (g) => openEdgeCount(g.attributes.position.array); const out = run(b); const holes = openOf(out); if (!holes) return tidy(out); if (openOf(a) || openOf(b)) { const m = mendCracks(out); return tidy(m && openOf(m) < holes ? m : out); }
  const again = run(nudged(b)); const best = openOf(again) < holes ? again : out; /* surfaces lying exactly on each other can tear the result; a hair of clearance avoids that */
  let res = best; const mended = openOf(res) ? mendCracks(res) : null; if (mended && openOf(mended) < openOf(res)) res = mended;
  return tidy(res);
}

/** Merge the fragmented triangles of every planar face into polygons and re-triangulate them. */
/** weldTol for the clean-up passes, which weld the same triangles over and over (a chamfer on the user's holder part: 632 welds of 530,000 points). The last few results are kept and handed out again for the same points; the callers only read them. */
const WELDS = [];
function weldShared(p) {
  const n = p.length; let h = 0; for (let i = 0; i < n; i++) h = (h + p[i] * ((i % 1021) + 1)) % 1e9;
  for (const w of WELDS) { if (w.n !== n || w.h !== h) continue; const q = w.p; let same = true; for (let i = 0; i < n; i++) if (q[i] !== p[i]) { same = false; break; } if (same) return w.r; }
  const r = weldTol(p); WELDS.unshift({ n, h, p: Float64Array.from(p), r }); if (WELDS.length > 3) WELDS.pop(); return r;
}
export function weldTol(p) { // tolerance weld: returns {verts, tv}
  const n = p.length / 3; let span = 1; for (let i = 0; i < p.length; i++) span = Math.max(span, Math.abs(p[i]));
  const tol = span * 2e-6, cell = tol * 4; const grid = new Map(); const verts = []; const tv = new Int32Array(n);
  const hk = (a, b, c) => ((a * 73856093) ^ (b * 19349663) ^ (c * 83492791)) | 0;
  for (let i = 0; i < n; i++) {
    const x = p[i * 3], y = p[i * 3 + 1], z = p[i * 3 + 2]; const gx = Math.floor(x / cell), gy = Math.floor(y / cell), gz = Math.floor(z / cell); let found = -1;
    const look = (k) => { const l = grid.get(k); if (l) for (let j = 0; j < l.length; j++) { const v = verts[l[j]]; if (Math.abs(v.x - x) < tol && Math.abs(v.y - y) < tol && Math.abs(v.z - z) < tol) return l[j]; } return -1; };
    found = look(hk(gx, gy, gz)); const near = found < 0; /* the point's own cell first: nearly every point is a copy of one already there (a chamfer on the user's holder part welded 530,000 points 632 times; looking in all 27 cells first took 120 s) */
    for (let dx = -1; dx <= 1 && found < 0; dx++) for (let dy = -1; dy <= 1 && found < 0; dy++) for (let dz = -1; dz <= 1 && found < 0; dz++) if (dx || dy || dz) found = look(hk(gx + dx, gy + dy, gz + dz));
    if (found >= 0 && near) { const k = hk(gx, gy, gz), l = grid.get(k); if (l) l.push(found); else grid.set(k, [found]); } /* found next door: remembered here too, or the next copy of this same point could go to a closer vertex added since, and its triangles no longer met (an edge of 0.02 mm with a face on one side only; Windows, 2026-12-23) */
    if (found < 0) { found = verts.length; verts.push(new THREE.Vector3(x, y, z)); const k = hk(gx, gy, gz); let l = grid.get(k); if (!l) grid.set(k, (l = [])); l.push(found); }
    tv[i] = found;
  }
  return { verts, tv };
}
export function retriangulatePlanar(g) {
  const p = g.attributes.position.array, f0 = g.attributes.faceId.array;
  const W = weldTol(p); const verts = W.verts; let tv = W.tv;
  // drop triangles that became degenerate after welding
  const keepT = []; for (let t = 0; t < tv.length / 3; t++) { const a = tv[t * 3], b = tv[t * 3 + 1], c = tv[t * 3 + 2]; if (a === b || b === c || a === c) continue; const x = new THREE.Vector3().subVectors(verts[b], verts[a]).cross(new THREE.Vector3().subVectors(verts[c], verts[a])); if (x.lengthSq() < 1e-16) continue; keepT.push(t); }
  const tv2 = new Int32Array(keepT.length * 3); const f = new Float32Array(keepT.length * 3); keepT.forEach((t, i) => { for (let k = 0; k < 3; k++) { tv2[i * 3 + k] = tv[t * 3 + k]; f[i * 3 + k] = f0[t * 3]; } }); tv = tv2; const nT = keepT.length;
  const groups = new Map(); for (let t = 0; t < nT; t++) { const id = f[t * 3]; if (!groups.has(id)) groups.set(id, []); groups.get(id).push(t); }
  let span = 1; for (const v of verts) span = Math.max(span, Math.abs(v.x), Math.abs(v.y), Math.abs(v.z)); const cell = span / 64; const grid = new Map(); const gk = (x, y, z) => `${Math.floor(x / cell)},${Math.floor(y / cell)},${Math.floor(z / cell)}`;
  // only seam vertices (shared by triangles of 2+ faces) can lie on another face's boundary
  const vf = new Int32Array(verts.length).fill(-1); const seam = new Uint8Array(verts.length); for (let t = 0; t < nT; t++) for (let k = 0; k < 3; k++) { const v = tv[t * 3 + k]; const id = f[t * 3]; if (vf[v] === -1) vf[v] = id; else if (vf[v] !== id) seam[v] = 1; }
  verts.forEach((v, i) => { if (!seam[i]) return; const k = gk(v.x, v.y, v.z); if (!grid.has(k)) grid.set(k, []); grid.get(k).push(i); });
  const onSeg = (a, b) => { const A = verts[a], B = verts[b]; const d = B.clone().sub(A); const L2 = d.lengthSq(); const res = []; if (L2 < 1e-14) return res;
    const pad = cell * 1e-3; const x0 = Math.floor((Math.min(A.x, B.x) - pad) / cell), x1 = Math.floor((Math.max(A.x, B.x) + pad) / cell), y0 = Math.floor((Math.min(A.y, B.y) - pad) / cell), y1 = Math.floor((Math.max(A.y, B.y) + pad) / cell), z0 = Math.floor((Math.min(A.z, B.z) - pad) / cell), z1 = Math.floor((Math.max(A.z, B.z) + pad) / cell);
    if ((x1 - x0 + 1) * (y1 - y0 + 1) * (z1 - z0 + 1) > 20000) return res;
    for (let x = x0; x <= x1; x++) for (let y = y0; y <= y1; y++) for (let z = z0; z <= z1; z++) { const l = grid.get(`${x},${y},${z}`); if (!l) continue; for (const v of l) { if (v === a || v === b) continue; const V = verts[v]; const s2 = V.clone().sub(A).dot(d) / L2; if (s2 <= 1e-7 || s2 >= 1 - 1e-7) continue; if (A.clone().addScaledVector(d, s2).distanceToSquared(V) < 1e-10 * Math.max(1, L2)) res.push([s2, v]); } }
    return res.sort((u, w) => u[0] - w[0]); };
  const P = [], F = [];
  const keep = (tris, fid) => { for (const t of tris) { for (let k = 0; k < 3; k++) { const v = verts[tv[t * 3 + k]]; P.push(v.x, v.y, v.z); } F.push(fid, fid, fid); } };
  for (const [fid, tris] of groups) {
    if (tris.length < 6) { keep(tris, fid); continue; }
    const n = new THREE.Vector3(); let area = 0; const tn = [];
    for (const t of tris) { const a = verts[tv[t * 3]], b = verts[tv[t * 3 + 1]], c = verts[tv[t * 3 + 2]]; const x = new THREE.Vector3().subVectors(b, a).cross(new THREE.Vector3().subVectors(c, a)); const ar = x.length() / 2; area += ar; n.add(x); tn.push(ar > 1e-12 ? x.normalize() : null); }
    n.normalize(); const ars = tris.map((t) => { const a = verts[tv[t * 3]], b = verts[tv[t * 3 + 1]], c = verts[tv[t * 3 + 2]]; return new THREE.Vector3().subVectors(b, a).cross(new THREE.Vector3().subVectors(c, a)).length() / 2; });
    if (!tn.every((x, i) => !x || x.dot(n) > 0.99999 || (ars[i] < area * 1e-4 && x.dot(n) > 0.9))) { keep(tris, fid); continue; }
    const res = retriFace(tris, tv, verts, n, area, onSeg) || retriFace(tris, tv, verts, n, area, onSeg, true, (v) => seam[v]); /* the second try is slower, so only faces that need it pay for it */ if (res) { for (const v of res) P.push(v.x, v.y, v.z); for (let i = 0; i < res.length / 3; i++) F.push(fid, fid, fid); } else keep(tris, fid);
  }
  return makeGeom(P, F);
}
export const RDEBUG = [];
function retriFace(tris, tv, verts, n, area, onSeg, own = false, isSeam = null) { const fail = (w) => { if (RDEBUG.length < 50) RDEBUG.push(w); return null; };
  const vs = new Set(); for (const t of tris) for (let k = 0; k < 3; k++) vs.add(tv[t * 3 + k]); const vlist = [...vs];
  // directed edges, split at hanging vertices of this face
  const de = new Map(); const addE = (a, b) => { const k = a + '>' + b; de.set(k, (de.get(k) || 0) + 1); };
  const ek = (a, b) => (a < b ? a + '_' + b : b + '_' + a); const cnt = new Map(); for (const t of tris) for (let k = 0; k < 3; k++) { const a = tv[t * 3 + k], b = tv[t * 3 + ((k + 1) % 3)]; const key = ek(a, b); cnt.set(key, (cnt.get(key) || 0) + 1); }
  for (const t of tris) for (let k = 0; k < 3; k++) {
    const a = tv[t * 3 + k], b = tv[t * 3 + ((k + 1) % 3)];
    if (cnt.get(ek(a, b)) >= 2) { addE(a, b); continue; }
    // hanging vertices can be seam vertices, or this face's own: a boolean can split one side of an inner triangle edge and not the other
    const A = verts[a], d = verts[b].clone().sub(A), L2 = d.lengthSq(); const seen = new Map(onSeg(a, b).map(([s, v]) => [v, s]));
    if (own && L2 > 1e-14) { const tol = Math.max(1e-5, Math.sqrt(L2) * 1e-5); for (const v of vlist) { if (v === a || v === b || seen.has(v)) continue; const w = verts[v].clone().sub(A); const s = w.dot(d) / L2; if (s <= 0 || s >= 1) continue; if (w.addScaledVector(d, -s).length() < tol) seen.set(v, s); } }
    const mids = [...seen].sort((u, w) => u[1] - w[1]); let prev = a; for (const [v] of mids) { addE(prev, v); prev = v; } addE(prev, b);
  }
  // cancel opposite pairs -> boundary
  const out = new Map(); let nb = 0;
  for (const [k, c] of de) { const [a, b] = k.split('>').map(Number); const r = de.get(b + '>' + a) || 0; const m = c - r; for (let i = 0; i < m; i++) { if (!out.has(a)) out.set(a, []); out.get(a).push(b); nb++; } }
  if (!nb) return fail('nb');
  const loops = []; let guard = 0;
  while (out.size && guard++ < 10000) {
    const start = out.keys().next().value; const loop = [start]; let cur = start; let g2 = 0;
    while (g2++ < 100000) { const l = out.get(cur); if (!l || !l.length) return fail('open loop'); const nx = l.pop(); if (!l.length) out.delete(cur); if (nx === start) break; loop.push(nx); cur = nx; }
    if (own && isSeam) { // a vertex left on a straight stretch of the outline that no neighbouring face has would leave that neighbour's edge unjoined
      for (let i = loop.length - 1; i >= 0 && loop.length > 3; i--) { const v = loop[i]; if (isSeam(v)) continue; const P = verts[loop[(i + loop.length - 1) % loop.length]], Q = verts[loop[(i + 1) % loop.length]]; const d = Q.clone().sub(P), L = d.length(); if (L < 1e-9) continue; const w = verts[v].clone().sub(P); const s = w.dot(d) / (L * L); if (s > 0 && s < 1 && w.addScaledVector(d, -s).length() < Math.max(1e-5, L * 1e-5)) loop.splice(i, 1); }
    }
    if (loop.length >= 3) loops.push(loop);
  }
  const e1 = Math.abs(n.x) < 0.9 ? new THREE.Vector3(1, 0, 0).cross(n).normalize() : new THREE.Vector3(0, 1, 0).cross(n).normalize(); const e2 = n.clone().cross(e1);
  const L = loops.map((ids) => { const pts = ids.map((i) => [verts[i].dot(e1), verts[i].dot(e2)]); return { ids, pts, area: polyArea(pts) }; });
  const outers = L.filter((l) => l.area > 1e-12), holes = L.filter((l) => l.area < -1e-12);
  if (!outers.length) return fail('no outer');
  const pip = (q, pts) => { let ins = false; for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) { const a = pts[i], b = pts[j]; if ((a[1] > q[1]) !== (b[1] > q[1]) && q[0] < ((b[0] - a[0]) * (q[1] - a[1])) / (b[1] - a[1]) + a[0]) ins = !ins; } return ins; };
  const assign = outers.map(() => []);
  for (const h of holes) { let best = -1; const q = h.pts.reduce((s, x) => [s[0] + x[0] / h.pts.length, s[1] + x[1] / h.pts.length], [0, 0]); const probe = pip(q, h.pts) ? q : h.pts[0]; for (let i = 0; i < outers.length; i++) if (pip(probe, outers[i].pts) && (best < 0 || outers[i].area < outers[best].area)) best = i; if (best < 0) return fail('hole unassigned'); assign[best].push(h); }
  const res = []; let newArea = 0;
  for (let i = 0; i < outers.length; i++) {
    const o = outers[i]; const hs = assign[i];
    const contour = o.pts.map((q) => new THREE.Vector2(q[0], q[1])); const hv = hs.map((h) => h.pts.map((q) => new THREE.Vector2(q[0], q[1])));
    const ids = [...o.ids, ...hs.flatMap((h) => h.ids)];
    let tris; try { tris = THREE.ShapeUtils.triangulateShape(contour, hv); } catch { return fail('tri'); }
    // ShapeUtils may reverse arrays: rebuild the id list from the (possibly reversed) vectors by matching coordinates
    const all = [...contour, ...hv.flat()]; const map = new Map(); [...o.ids, ...hs.flatMap((h) => h.ids)].forEach((id) => { const v = verts[id]; map.set(`${v.dot(e1).toFixed(9)},${v.dot(e2).toFixed(9)}`, id); });
    for (const t of tris) {
      const vv = t.map((k) => verts[map.get(`${all[k].x.toFixed(9)},${all[k].y.toFixed(9)}`)]); if (vv.some((x) => !x)) return fail('map');
      const x = new THREE.Vector3().subVectors(vv[1], vv[0]).cross(new THREE.Vector3().subVectors(vv[2], vv[0])); const ar = x.length() / 2; if (ar < 1e-12) continue; newArea += ar;
      if (x.dot(n) < 0) res.push(vv[0], vv[2], vv[1]); else res.push(vv[0], vv[1], vv[2]);
    }
    void ids;
  }
  if (Math.abs(newArea - area) > 1e-6 * Math.max(1, area) + 1e-6) return fail('area ' + newArea + ' vs ' + area + ' loops ' + L.length + ' outers ' + outers.length + ' holes ' + holes.length);
  return res;
}
/** Exact solids answer box and emptiness from the solid, without being meshed (set by kernel.js; performance plan 1.3.6). */
export const exactAnswers = { box: null, empty: null };
export function bboxOf(g) { const b = exactAnswers.box?.(g); if (b) return b; g.computeBoundingBox(); return g.boundingBox.clone(); }
export function boxesOverlap(a, b, tol = 1e-4) { const A = bboxOf(a), B = bboxOf(b); A.expandByScalar(tol); return A.intersectsBox(B); }
export function isEmpty(g) { const e = g && exactAnswers.empty?.(g); if (e != null) return e; return !g || !g.attributes.position || g.attributes.position.count < 3 || Math.abs(signedVolume(g)) < 1e-9; }

// remove degenerate triangles and repair T-junctions so that topology can be extracted
export function cleanup(g) {
  let p = Array.from(g.attributes.position.array), f = Array.from(g.attributes.faceId.array);
  const dropDegenerate = () => { // sliver triangles are removed first, then T-junctions/cracks they leave are repaired
    const P = [], F = [];
    for (let i = 0; i < p.length; i += 9) {
      const ux = p[i + 3] - p[i], uy = p[i + 4] - p[i + 1], uz = p[i + 5] - p[i + 2], vx = p[i + 6] - p[i], vy = p[i + 7] - p[i + 1], vz = p[i + 8] - p[i + 2];
      const cx = uy * vz - uz * vy, cy = uz * vx - ux * vz, cz = ux * vy - uy * vx; const c2 = cx * cx + cy * cy + cz * cz; if (c2 < 1e-14 || needle(p, i, c2)) continue;
      for (let k = 0; k < 9; k++) P.push(p[i + k]); F.push(f[i / 3], f[i / 3], f[i / 3]);
    }
    p = P; f = F;
    // coincident triangles: an opposite-facing pair is an internal double wall (remove both), a same-facing
    // duplicate is redundant (keep one); both make the solid non-manifold
    const W = weldShared(p); const seen = new Map(); const drop = new Uint8Array(p.length / 9);
    for (let t = 0; t < p.length / 9; t++) { const a = W.tv[t * 3], b = W.tv[t * 3 + 1], c = W.tv[t * 3 + 2]; const s3 = [a, b, c].sort((x, y) => x - y); const key = s3.join('_');
      const par = (a < b) + (b < c) + (c < a); const o = par === 2 || (a < b && b < c) ? 1 : 0; // cyclic orientation class
      const cls = ((a === s3[0] && b === s3[1]) || (b === s3[0] && c === s3[1]) || (c === s3[0] && a === s3[1])) ? 1 : 0; void o;
      const prev = seen.get(key); if (!prev) { seen.set(key, [{ t, cls }]); continue; }
      const opp = prev.find((q) => !drop[q.t] && q.cls !== cls); if (opp) { drop[opp.t] = 1; drop[t] = 1; continue; }
      if (prev.some((q) => !drop[q.t] && q.cls === cls)) { drop[t] = 1; continue; } prev.push({ t, cls }); }
    // folded slivers: tiny triangles on an edge shared by more than two triangles (non-manifold)
    const ec = new Map(); const ek = (a, b) => (a < b ? a * 4194304 + b : b * 4194304 + a);
    for (let t = 0; t < drop.length; t++) if (!drop[t]) for (let k = 0; k < 3; k++) { const key = ek(W.tv[t * 3 + k], W.tv[t * 3 + ((k + 1) % 3)]); ec.set(key, (ec.get(key) || 0) + 1); }
    for (let t = 0; t < drop.length; t++) { if (drop[t]) continue; let nm = false; for (let k = 0; k < 3; k++) if (ec.get(ek(W.tv[t * 3 + k], W.tv[t * 3 + ((k + 1) % 3)])) > 2) nm = true; if (!nm) continue;
      const i = t * 9; const ux = p[i + 3] - p[i], uy = p[i + 4] - p[i + 1], uz = p[i + 5] - p[i + 2], vx = p[i + 6] - p[i], vy = p[i + 7] - p[i + 1], vz = p[i + 8] - p[i + 2]; const cx = uy * vz - uz * vy, cy = uz * vx - ux * vz, cz = ux * vy - uy * vx; if (cx * cx + cy * cy + cz * cz < 4e-10) drop[t] = 1; }
    if (drop.some((x) => x)) { const P2 = [], F2 = []; for (let t = 0; t < drop.length; t++) { if (drop[t]) continue; for (let k = 0; k < 9; k++) P2.push(p[t * 9 + k]); F2.push(f[t * 3], f[t * 3], f[t * 3]); } p = P2; f = F2; }
  };
  for (let round = 0; round < 3; round++) {
    if (round) { const r = snapOpenVerts(p); if (!r && round > 1) break; if (r) p = r; }
    dropDegenerate();
    for (let pass = 0; pass < 6; pass++) { const r = fixT(p, f); if (!r.changed) break; p = r.p; f = r.f; }
    { const r = fillCracks(p, f); p = r.p; f = r.f; }
  }
  // flaps out, then mend what they covered; a round is kept only when it leaves fewer open edges
  let open = openEdgeCount(p);
  for (let round = 0; round < 3 && open; round++) {
    let q = dropFlaps(p, f); if (!q.changed) break; let P = q.p, F = q.f;
    { const r = snapOpenVerts(P); if (r) P = r; }
    for (let pass = 0; pass < 6; pass++) { const r = fixT(P, F); if (!r.changed) break; P = r.p; F = r.f; }
    { const r = fillCracks(P, F); P = r.p; F = r.f; }
    const o = openEdgeCount(P); if (o >= open) break; p = P; f = F; open = o;
  }
  { // the last repairs can stack coincident / folded triangles again: clear them unless that opens the solid
    const p0 = p, f0 = f; dropDegenerate();
    if (p.length !== p0.length) { const r = snapOpenVerts(p); if (r) p = r; for (let pass = 0; pass < 6; pass++) { const q = fixT(p, f); if (!q.changed) break; p = q.p; f = q.f; } { const q = fillCracks(p, f); p = q.p; f = q.f; } { const q = dropFlaps(p, f); if (q.changed) { p = q.p; f = q.f; } } }
    if (p.length !== p0.length && openEdgeCount(p) > open) { p = p0; f = f0; }
  }
  return makeGeom(p, f);
}
// A triangle with an open edge and no properly shared edge (each edge open or used 3+ times) is a flap left
// over from crack repairs: it hangs off an edge the solid already closes and shows as a stray line on a face.
// needle: a triangle whose height over its longest side is below 5 µm (a collinear fan piece)
function needle(p, i, c2) { let L = 0; for (let k = 0; k < 3; k++) { const a = i + k * 3, b = i + ((k + 1) % 3) * 3; L = Math.max(L, (p[a] - p[b]) ** 2 + (p[a + 1] - p[b + 1]) ** 2 + (p[a + 2] - p[b + 2]) ** 2); } return L > 0 && c2 / L < 2.5e-11; }
/** Sides of triangles with no neighbour, corners matched to 0.00001 mm. The count below joins corners closer than 2 millionths of the part's length, which on a long part is wider than the rows of points at a small cone's tip: it then counts gaps that are not there. */
function openByPlace(p) {
  const ids = new Map(), at = (i) => { const k = `${Math.round(p[i] * 1e5) + 0},${Math.round(p[i + 1] * 1e5) + 0},${Math.round(p[i + 2] * 1e5) + 0}`; let v = ids.get(k); if (v === undefined) ids.set(k, (v = ids.size)); return v; };
  const sides = new Set(); for (let i = 0; i < p.length; i += 9) { const v = [at(i), at(i + 3), at(i + 6)]; for (let k = 0; k < 3; k++) if (v[k] !== v[(k + 1) % 3]) sides.add(v[k] * 4194304 + v[(k + 1) % 3]); }
  let n = 0; for (const s of sides) if (!sides.has((s % 4194304) * 4194304 + Math.floor(s / 4194304))) n++; return n;
}
export function openEdgeCount(p) { const W = weldShared(p); const tv = W.tv; const he = new Set(); const hk = (a, b) => a * 4194304 + b; for (let t = 0; t < p.length / 9; t++) for (let k = 0; k < 3; k++) he.add(hk(tv[t * 3 + k], tv[t * 3 + ((k + 1) % 3)])); let n = 0; for (const key of he) { const a = Math.floor(key / 4194304), b = key % 4194304; if (!he.has(hk(b, a))) n++; } return n ? Math.min(n, openByPlace(p)) : 0; }
function dropFlaps(p, f) {
  let changed = false;
  for (let pass = 0; pass < 4; pass++) {
    const nT = p.length / 9; const W = weldShared(p); const tv = W.tv; const ec = new Map(); const ek = (a, b) => (a < b ? a * 4194304 + b : b * 4194304 + a);
    for (let t = 0; t < nT; t++) for (let k = 0; k < 3; k++) { const e = ek(tv[t * 3 + k], tv[t * 3 + ((k + 1) % 3)]); ec.set(e, (ec.get(e) || 0) + 1); }
    const drop = []; for (let t = 0; t < nT; t++) { { const i = t * 9; const ux = p[i + 3] - p[i], uy = p[i + 4] - p[i + 1], uz = p[i + 5] - p[i + 2], vx = p[i + 6] - p[i], vy = p[i + 7] - p[i + 1], vz = p[i + 8] - p[i + 2]; const cx = uy * vz - uz * vy, cy = uz * vx - ux * vz, cz = ux * vy - uy * vx; if (needle(p, i, cx * cx + cy * cy + cz * cz)) { drop.push(t); continue; } } let open = 0, good = 0; for (let k = 0; k < 3; k++) { const c = ec.get(ek(tv[t * 3 + k], tv[t * 3 + ((k + 1) % 3)])); if (c === 1) open++; else if (c === 2) good++; } if (open && !good) drop.push(t); }
    if (!drop.length) break; changed = true; const D = new Set(drop); const P = [], F = [];
    for (let t = 0; t < nT; t++) { if (D.has(t)) continue; for (let k = 0; k < 9; k++) P.push(p[t * 9 + k]); F.push(f[t * 3], f[t * 3], f[t * 3]); }
    p = P; f = F;
  }
  return { p, f, changed };
}
/**
 * Close small open boundary loops (cracks) left by near-miss T-junctions after booleans: walks the
 * reversed open half-edges into loops and fan-fills each, giving the fill the face id that borders
 * most of the loop. Without this a thin see-through sliver line shows along blend seams.
 */
// Snap vertices that lie on open boundaries onto nearby open-boundary vertices (near-duplicates
// just outside the weld tolerance that booleans leave behind). Returns null when nothing is open.
function snapOpenVerts(p) {
  const nT = p.length / 9; const W = weldShared(p); const verts = W.verts, tv = W.tv; const he = new Set(); const hk = (a, b) => a * 4194304 + b;
  for (let t = 0; t < nT; t++) for (let k = 0; k < 3; k++) he.add(hk(tv[t * 3 + k], tv[t * 3 + ((k + 1) % 3)]));
  const open = new Set(); for (const key of he) { const a = Math.floor(key / 4194304), b = key % 4194304; if (!he.has(hk(b, a))) { open.add(a); open.add(b); } }
  if (!open.size) return null;
  let span = 1; for (const v of verts) span = Math.max(span, Math.abs(v.x), Math.abs(v.y), Math.abs(v.z)); const tol = span * 4e-5;
  const ids = [...open]; const target = new Map();
  for (let i = 0; i < ids.length; i++) { if (target.has(ids[i])) continue; for (let j = i + 1; j < ids.length; j++) if (!target.has(ids[j]) && verts[ids[i]].distanceTo(verts[ids[j]]) < tol) target.set(ids[j], ids[i]); }
  if (!target.size) return p;
  const out = p.slice(); for (let i = 0; i < tv.length; i++) { const to = target.get(tv[i]); if (to == null) continue; const v = verts[to]; out[i * 3] = v.x; out[i * 3 + 1] = v.y; out[i * 3 + 2] = v.z; }
  return out;
}
function fillCracks(p, f) {
  const nT = p.length / 9; const W = weldShared(p); const verts = W.verts, tv = W.tv;
  const he = new Map(); const hk = (a, b) => a * 4194304 + b;
  for (let t = 0; t < nT; t++) for (let k = 0; k < 3; k++) { const a = tv[t * 3 + k], b = tv[t * 3 + ((k + 1) % 3)]; he.set(hk(a, b), t); }
  const next = new Map(); const owner = new Map(); let bad = false;
  for (const [key, t] of he) { const a = Math.floor(key / 4194304), b = key % 4194304; if (a === b || he.has(hk(b, a))) continue; if (next.has(b)) { next.set(b, null); continue; } next.set(b, a); owner.set(b, t); }
  if (bad || !next.size) return { p, f };
  const P = p.slice(), F = f.slice(); const used = new Set();
  for (const start of next.keys()) {
    if (used.has(start)) continue; const loop = [start]; used.add(start); let v = next.get(start), ok = true;
    while (v !== start) { if (v == null || used.has(v) || loop.length > 16) { ok = false; break; } loop.push(v); used.add(v); v = next.get(v); }
    if (!ok || loop.length < 3) continue;
    // the fill takes the id of the bordering face it lies in (closest normal), not just the most frequent
    // neighbour: a flat patch in the end face must not become part of the cylinder beside it
    const nx = [0, 0, 0]; for (let i = 0; i < loop.length; i++) { const a = verts[loop[i]], b = verts[loop[(i + 1) % loop.length]]; nx[0] += (a.y - b.y) * (a.z + b.z); nx[1] += (a.z - b.z) * (a.x + b.x); nx[2] += (a.x - b.x) * (a.y + b.y); }
    const nl = Math.hypot(...nx); const votes = new Map();
    for (const u of loop) { const t = owner.get(u); const id = f[t * 3]; const A = verts[tv[t * 3]], B = verts[tv[t * 3 + 1]], C = verts[tv[t * 3 + 2]]; const n = B.clone().sub(A).cross(C.clone().sub(A)); const L = n.length(); const align = nl > 1e-12 && L > 1e-12 ? Math.abs(n.x * nx[0] + n.y * nx[1] + n.z * nx[2]) / (L * nl) : 0; const v = votes.get(id) || { n: 0, al: 0 }; v.n++; v.al = Math.max(v.al, align); votes.set(id, v); }
    const fid = [...votes].sort((x, y) => (y[1].al - x[1].al > 1e-3 ? 1 : x[1].al - y[1].al > 1e-3 ? -1 : y[1].n - x[1].n))[0][0];
    for (let i = 1; i < loop.length - 1; i++) for (const q of [loop[0], loop[i], loop[i + 1]]) { P.push(verts[q].x, verts[q].y, verts[q].z); if (q === loop[0]) F.push(fid, fid, fid); }
  }
  return { p: P, f: F };
}
const Q = 1e4;
const vkey = (x, y, z) => `${Math.round(x * Q)},${Math.round(y * Q)},${Math.round(z * Q)}`;
function fixT(p, f) {
  const nT = p.length / 9; const W = weldShared(p); const verts = W.verts.map((v) => [v.x, v.y, v.z]); const tv = W.tv;
  const ecount = new Map(); const ek = (a, b) => (a < b ? a * 4194304 + b : b * 4194304 + a);
  for (let t = 0; t < nT; t++) for (let k = 0; k < 3; k++) { const e = ek(tv[t * 3 + k], tv[t * 3 + ((k + 1) % 3)]); ecount.set(e, (ecount.get(e) || 0) + 1); }
  // spatial grid of vertices
  let span = 1; for (const v of verts) span = Math.max(span, Math.abs(v[0]), Math.abs(v[1]), Math.abs(v[2]));
  const cell = span / 64; const grid = new Map(); const hk = (a, b, c) => ((a * 73856093) ^ (b * 19349663) ^ (c * 83492791)) | 0; const gk = (x, y, z) => hk(Math.floor(x / cell), Math.floor(y / cell), Math.floor(z / cell));
  verts.forEach((v, i) => { const k = gk(...v); let l = grid.get(k); if (!l) grid.set(k, (l = [])); l.push(i); });
  let changed = false; const P = [], F = [];
  const onSeg = (a, b) => {
    const A = verts[a], B = verts[b]; const res = [];
    const lo = [Math.min(A[0], B[0]), Math.min(A[1], B[1]), Math.min(A[2], B[2])], hi = [Math.max(A[0], B[0]), Math.max(A[1], B[1]), Math.max(A[2], B[2])];
    const d = [B[0] - A[0], B[1] - A[1], B[2] - A[2]]; const L2 = d[0] ** 2 + d[1] ** 2 + d[2] ** 2; if (L2 < 1e-14) return res;
    const pad = cell * 1e-3; const cells = []; const x0 = Math.floor((lo[0] - pad) / cell), x1 = Math.floor((hi[0] + pad) / cell), y0 = Math.floor((lo[1] - pad) / cell), y1 = Math.floor((hi[1] + pad) / cell), z0 = Math.floor((lo[2] - pad) / cell), z1 = Math.floor((hi[2] + pad) / cell);
    if ((x1 - x0 + 1) * (y1 - y0 + 1) * (z1 - z0 + 1) > 4000) return res;
    for (let x = x0; x <= x1; x++) for (let y = y0; y <= y1; y++) for (let z = z0; z <= z1; z++) { const l = grid.get(hk(x, y, z)); if (l) cells.push(...l); }
    for (const i of cells) {
      if (i === a || i === b) continue; const V = verts[i];
      const t = ((V[0] - A[0]) * d[0] + (V[1] - A[1]) * d[1] + (V[2] - A[2]) * d[2]) / L2; if (t <= 1e-6 || t >= 1 - 1e-6) continue;
      const px = A[0] + d[0] * t - V[0], py = A[1] + d[1] * t - V[1], pz = A[2] + d[2] * t - V[2];
      if (px * px + py * py + pz * pz < 1e-9 * Math.max(1, L2)) res.push({ i, t });
    }
    return res.sort((u, w) => u.t - w.t);
  };
  for (let t = 0; t < nT; t++) {
    const ids = [tv[t * 3], tv[t * 3 + 1], tv[t * 3 + 2]]; const fid = f[t * 3];
    let poly = []; let split = false;
    for (let k = 0; k < 3; k++) {
      const a = ids[k], b = ids[(k + 1) % 3]; poly.push(a);
      if (ecount.get(ek(a, b)) === 1) { const mids = onSeg(a, b); if (mids.length) { split = true; poly.push(...mids.map((m) => m.i)); } }
    }
    if (!split) { P.push(...p.slice(t * 9, t * 9 + 9)); F.push(fid, fid, fid); continue; }
    changed = true;
    // fan triangulate from a corner vertex that keeps triangles non-degenerate: use ear clipping on the convex polygon
    const corner = poly.indexOf(ids[0]);
    poly = [...poly.slice(corner), ...poly.slice(0, corner)];
    // choose fan origin as the original vertex opposite the longest split edge for better shape
    let best = 0, bestScore = -1;
    for (const c of [0, poly.indexOf(ids[1]), poly.indexOf(ids[2])]) {
      let minA = Infinity; for (let j = 1; j < poly.length - 1; j++) { const A = verts[poly[c]], B = verts[poly[(c + j) % poly.length]], C = verts[poly[(c + j + 1) % poly.length]]; const ab = new THREE.Vector3(B[0] - A[0], B[1] - A[1], B[2] - A[2]), ac = new THREE.Vector3(C[0] - A[0], C[1] - A[1], C[2] - A[2]); minA = Math.min(minA, ab.cross(ac).length()); }
      if (minA > bestScore) { bestScore = minA; best = c; }
    }
    // every corner fan has a zero-area triangle when 2+ sides were split; those would be dropped by
    // cleanup and reopen the crack, so fan from the centroid instead
    const T0 = verts[ids[0]], T1 = verts[ids[1]], T2 = verts[ids[2]]; const triA2 = new THREE.Vector3(T1[0] - T0[0], T1[1] - T0[1], T1[2] - T0[2]).cross(new THREE.Vector3(T2[0] - T0[0], T2[1] - T0[1], T2[2] - T0[2])).length();
    if (bestScore < triA2 * 1e-6) { const C = [(T0[0] + T1[0] + T2[0]) / 3, (T0[1] + T1[1] + T2[1]) / 3, (T0[2] + T1[2] + T2[2]) / 3]; for (let j = 0; j < poly.length; j++) { P.push(...C, ...verts[poly[j]], ...verts[poly[(j + 1) % poly.length]]); F.push(fid, fid, fid); } continue; }
    for (let j = 1; j < poly.length - 1; j++) { const A = verts[poly[best]], B = verts[poly[(best + j) % poly.length]], C = verts[poly[(best + j + 1) % poly.length]]; P.push(...A, ...B, ...C); F.push(fid, fid, fid); }
  }
  return { p: P, f: F, changed };
}

// ---------------- topology ----------------
const SMOOTH_JOIN = Math.cos((15 * Math.PI) / 180); /* the user's traced outline (a holder part) meets at 1.8-13.9 degrees between its splines; notch and rim edges are 45-90 */
/** Extract faces / edges / vertices of a solid mesh. */
export function topology(g) {
  const p = g.attributes.position.array, f = g.attributes.faceId.array; const nT = p.length / 9;
  const { verts, tv } = weldTol(p);
  const faces = new Map(); const triN = []; const triA = []; const triArea = (t) => triA[t];
  for (let t = 0; t < nT; t++) {
    const a = verts[tv[t * 3]], b = verts[tv[t * 3 + 1]], c = verts[tv[t * 3 + 2]];
    const n = new THREE.Vector3().subVectors(b, a).cross(new THREE.Vector3().subVectors(c, a)); const area = n.length() / 2; n.normalize(); triN.push(n); triA.push(area);
    const id = f[t * 3]; if (!faces.has(id)) faces.set(id, { id, tris: [], area: 0, nsum: new THREE.Vector3(), csum: new THREE.Vector3() });
    const F = faces.get(id); F.tris.push(t); F.area += area; F.nsum.addScaledVector(n, area); F.csum.addScaledVector(new THREE.Vector3().add(a).add(b).add(c).divideScalar(3), area);
  }
  for (const F of faces.values()) {
    F.centroid = F.csum.clone().divideScalar(F.area || 1); F.normal = F.nsum.clone().normalize();
    { let bad = 0; for (const t of F.tris) if (triN[t].dot(F.normal) < 0.9999) bad += triArea(t); F.planar = bad < F.area * 1e-4; }
    if (F.planar) { const t = F.tris.reduce((a, b) => (triArea(b) > triArea(a) ? b : a)); F.point = verts[tv[t * 3]].clone(); F.normal = triN[t].clone(); F.d = F.normal.dot(F.point); }
    else { const cyl = fitCylinder(F, triN, verts, tv, triA); if (cyl) F.cyl = cyl; else { const cone = fitCone(F, triN, verts, tv, triA); if (cone) F.cone = cone; } } /* cones: countersinks, drill points, chamfered holes */
  }
  // edges between different faces
  const emap = new Map(); const ek = (a, b) => (a < b ? `${a}_${b}` : `${b}_${a}`);
  for (let t = 0; t < nT; t++) for (let k = 0; k < 3; k++) { const a = tv[t * 3 + k], b = tv[t * 3 + ((k + 1) % 3)]; const key = ek(a, b); if (!emap.has(key)) emap.set(key, { a: Math.min(a, b), b: Math.max(a, b), tris: [] }); emap.get(key).tris.push(t); }
  const segsByPair = new Map(); const smooth = [];
  for (const e of emap.values()) {
    let fa = f[e.tris[0] * 3], fb = e.tris.length > 1 ? f[e.tris[1] * 3] : -1;
    if (e.tris.length > 2 && fa === fb) { const o = e.tris.find((t) => f[t * 3] !== fa); if (o !== undefined) fb = f[o * 3]; } // folded extra triangles must not hide a face boundary
    if (fa === fb) { if (e.tris.length === 2 && triN[e.tris[0]].dot(triN[e.tris[1]]) > 0.5) smooth.push({ a: e.a, b: e.b, n1: triN[e.tris[0]], n2: triN[e.tris[1]], fid: fa, t1: e.tris[0], t2: e.tris[1] }); /* t1, t2: which triangles, so the list can be sent as numbers (doc/pack.js) */ continue; }
    const pair = fa < fb ? `${fb}|${fa}` : `${fa}|${fb}`; const key = fb < 0 ? `${fa}|open` : `${Math.min(fa, fb)}|${Math.max(fa, fb)}`;
    if (!segsByPair.has(key)) segsByPair.set(key, { faces: [Math.min(fa, fb), Math.max(fa, fb)], segs: [], tris: [] });
    const S = segsByPair.get(key); S.segs.push([e.a, e.b]); S.tris.push(e.tris);
  }
  const edges = []; const vdeg = new Map();
  for (const S of segsByPair.values()) {
    /* two curved faces meeting within 15 degrees along the whole edge (spline walls joined end to end, a traced outline and its mirror): the edge is not drawn, as SOLIDWORKS's Tangent Edges Removed; it can still be picked. Only between faces of one feature: where a fillet (or any other feature) meets the faces it was made on, the tangent line is drawn on both sides, as in every CAD. The joints themselves stay slight corners: making them smooth broke the user's shell */
    const F1 = faces.get(S.faces[0]), F2 = faces.get(S.faces[1]); let smoothJoin = false;
    if (F1 && F2 && !F1.planar && !F2.planar && faceFeature(S.faces[0]) === faceFeature(S.faces[1]) && S.tris.every((ts) => ts.length === 2)) smoothJoin = S.tris.every((ts) => triN[ts[0]].dot(triN[ts[1]]) > SMOOTH_JOIN);
    for (const chain of chainSegs(S.segs)) {
      const pts = chain.ids.map((i) => verts[i].clone());
      // normals of the two faces near the edge
      edges.push({ faces: S.faces, ids: chain.ids, pts, closed: chain.closed, key: `${S.faces[0]}:${S.faces[1]}:${edges.length}`, ...(smoothJoin ? { smooth: true } : {}) });
      if (!chain.closed) for (const i of [chain.ids[0], chain.ids[chain.ids.length - 1]]) vdeg.set(i, (vdeg.get(i) || 0) + 1);
    }
  }
  // split chains at vertices where 3+ edges meet are kept as-is; vertices are chain endpoints
  const vertices = [...vdeg.keys()].map((i) => verts[i].clone());
  edges.forEach((e, i) => { e.index = i; e.length = 0; for (let k = 1; k < e.pts.length; k++) e.length += e.pts[k].distanceTo(e.pts[k - 1]); if (e.closed) e.length += e.pts[0].distanceTo(e.pts[e.pts.length - 1]); e.line = !e.closed && e.pts.length >= 2 && isStraight(e.pts); e.circle = fitCircle3(e.pts, e.closed); });
  return { faces, edges, vertices, verts, tv, triN, smooth, fattr: f };
}
function isStraight(pts) { const a = pts[0], b = pts[pts.length - 1]; const d = b.clone().sub(a); const L = d.length(); if (L < 1e-9) return false; d.divideScalar(L); return pts.every((p) => p.clone().sub(a).cross(d).length() < 1e-4 * Math.max(1, L)); }
function fitCircle3(pts, closed) {
  if (pts.length < 3) return null; const a = pts[0], b = pts[Math.floor(pts.length / 3)], c = pts[Math.floor((2 * pts.length) / 3)];
  const ab = b.clone().sub(a), ac = c.clone().sub(a); const n = ab.clone().cross(ac); if (n.lengthSq() < 1e-12) return null;
  const nn = n.lengthSq(); const center = a.clone().add(ac.clone().multiplyScalar(ab.lengthSq()).cross(n).add(n.clone().cross(ab).multiplyScalar(ac.lengthSq())).divideScalar(2 * nn));
  const r = center.distanceTo(a); if (!pts.every((p) => Math.abs(p.distanceTo(center) - r) < 1e-3 * Math.max(1, r))) return null;
  return { center, r, normal: n.normalize(), closed };
}
/** Eigenvectors of a symmetric 3x3 matrix, smallest eigenvalue first, plus its eigenvalues in falling order (cyclic Jacobi). */
function principalDirections(M) {
  const A = M.map((r) => r.slice()); const V = [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
  for (let sweep = 0; sweep < 30; sweep++) {
    if (A[0][1] * A[0][1] + A[0][2] * A[0][2] + A[1][2] * A[1][2] < 1e-30) break;
    for (const [p, q] of [[0, 1], [0, 2], [1, 2]]) {
      if (Math.abs(A[p][q]) < 1e-300) continue; const th = (A[q][q] - A[p][p]) / (2 * A[p][q]); const t = Math.sign(th || 1) / (Math.abs(th) + Math.sqrt(th * th + 1)); const co = 1 / Math.sqrt(t * t + 1), si = t * co;
      for (let k = 0; k < 3; k++) { const a = A[k][p], b = A[k][q]; A[k][p] = co * a - si * b; A[k][q] = si * a + co * b; }
      for (let k = 0; k < 3; k++) { const a = A[p][k], b = A[q][k]; A[p][k] = co * a - si * b; A[q][k] = si * a + co * b; }
      for (let k = 0; k < 3; k++) { const a = V[k][p], b = V[k][q]; V[k][p] = co * a - si * b; V[k][q] = si * a + co * b; }
    }
  }
  const order = [0, 1, 2].sort((a, b) => A[b][b] - A[a][a]);
  return { dirs: order.slice().reverse().map((m) => new THREE.Vector3(V[0][m], V[1][m], V[2][m])), values: order.map((k) => A[k][k]) };
}
/**
 * Cone through a face, or null: { axis (from the apex towards the wide end), apex, halfAngle (degrees), r0, r1 (the
 * radii at the face's narrow and wide ends), length (along the axis) }. A cone's normals all make the same angle with
 * its axis, so they lie on a circle on the unit sphere whose plane is square to the axis; the vertices then give the
 * apex and the radii by a least-squares fit of x² + y² = (k z + b)² about that axis.
 */
function fitCone(F, triN, verts, tv, triA) {
  const m = new THREE.Vector3(); let total = 0; for (const t of F.tris) { const n = triN[t], a = triA[t]; if (!(a > 0) || !Number.isFinite(n.x)) continue; m.addScaledVector(n, a); total += a; } if (!(total > 0)) return null; m.divideScalar(total);
  const M = [[0, 0, 0], [0, 0, 0], [0, 0, 0]]; for (const t of F.tris) { const n = triN[t], a = triA[t]; if (!(a > 0) || !Number.isFinite(n.x)) continue; const v = [n.x - m.x, n.y - m.y, n.z - m.z]; for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) M[i][j] += a * v[i] * v[j]; }
  const pd = principalDirections(M); const vals = pd.values.map((v) => v / total); if (vals[1] < 1e-4 || vals[2] > 1e-3 * vals[0]) return null; // the normals must turn round a circle, and stay on its plane
  let axis = pd.dirs[0].clone().normalize(); if (m.dot(axis) < 0) axis.negate(); let cosT = 0; for (const t of F.tris) { const n = triN[t], a = triA[t]; if (!(a > 0) || !Number.isFinite(n.x)) continue; cosT += a * n.dot(axis); } cosT /= total; if (Math.abs(cosT) < 1e-3 || Math.abs(cosT) > 0.999) return null; // square to the axis is a cylinder, along it a plane
  const e1 = Math.abs(axis.x) < 0.9 ? new THREE.Vector3(1, 0, 0).cross(axis).normalize() : new THREE.Vector3(0, 1, 0).cross(axis).normalize(); const e2 = axis.clone().cross(e1);
  const seen = new Set(); const pts = []; for (const t of F.tris) for (let k = 0; k < 3; k++) { const vi = tv[t * 3 + k]; if (seen.has(vi)) continue; seen.add(vi); const v = verts[vi]; pts.push([v.dot(e1), v.dot(e2), v.dot(axis)]); } if (pts.length < 6) return null;
  const zm = pts.reduce((s, q) => s + q[2], 0) / pts.length; for (const q of pts) q[2] -= zm;
  const k = Math.tan(Math.asin(Math.min(0.999, Math.abs(cosT)))); /* the slope from the normals (a normal makes 90° less the half angle with the axis): a facetted cone may have vertices on its two end circles only, too few to fit the slope as well */
  const N = Array.from({ length: 4 }, () => new Array(4).fill(0)), g = new Array(4).fill(0); for (const [x, y, z] of pts) { const row = [x, y, z, 1], rhs = x * x + y * y - k * k * z * z; for (let i = 0; i < 4; i++) { g[i] += row[i] * rhs; for (let j = 0; j < 4; j++) N[i][j] += row[i] * row[j]; } }
  const sol = solveSmall(N, g); if (!sol) return null; const cx = sol[0] / 2, cy = sol[1] / 2, b = sol[2] / (2 * k); const z0 = -b / k; // the apex, along the axis
  const rad = (q) => Math.hypot(q[0] - cx, q[1] - cy); let zMin = Infinity, zMax = -Infinity, span = 0; for (const q of pts) { zMin = Math.min(zMin, q[2]); zMax = Math.max(zMax, q[2]); span = Math.max(span, Math.hypot(q[0] - pts[0][0], q[1] - pts[0][1], q[2] - pts[0][2])); }
  const errs = pts.map((q) => Math.abs(rad(q) - Math.abs(k * q[2] + b))).sort((x, y) => x - y); if (errs[Math.floor(errs.length / 2)] > Math.max(2e-4, span * 1e-3) || errs[errs.length - 1] > Math.max(1e-3, span * 0.03)) return null;
  const halfAngle = Math.atan(k) * 180 / Math.PI;
  let ra = Math.abs(k * zMin + b), rb = Math.abs(k * zMax + b); const toWide = rb >= ra ? 1 : -1; if (toWide < 0) [ra, rb] = [rb, ra];
  const apex = e1.clone().multiplyScalar(cx).addScaledVector(e2, cy).addScaledVector(axis, z0 + zm);
  return { axis: axis.clone().multiplyScalar(toWide), apex, halfAngle, r0: ra, r1: rb, length: zMax - zMin };
}
/** Solve a small dense system with partial pivoting; null if singular. */
function solveSmall(M, b) {
  const n = b.length; const A = M.map((r, i) => [...r, b[i]]);
  for (let k = 0; k < n; k++) { let p = k; for (let i = k + 1; i < n; i++) if (Math.abs(A[i][k]) > Math.abs(A[p][k])) p = i; if (Math.abs(A[p][k]) < 1e-14) return null; [A[k], A[p]] = [A[p], A[k]]; for (let i = k + 1; i < n; i++) { const f = A[i][k] / A[k][k]; for (let j = k; j <= n; j++) A[i][j] -= f * A[k][j]; } }
  const x = new Array(n); for (let k = n - 1; k >= 0; k--) { let v = A[k][n]; for (let j = k + 1; j < n; j++) v -= A[k][j] * x[j]; x[k] = v / A[k][k]; } return x;
}
/**
 * Cylinder through a face, or null. Mesh vertices of an imported round lie on the true surface, but its triangles need
 * not be parallel to the axis: where the two end circles are divided differently (a seam does this) they lean by a
 * small angle that grows as the face gets shorter. So the normals only give a first axis, and the vertices decide:
 * the axis, center and radius are refined against them, then cones, spheres, tori and free-form faces are rejected.
 * On a thin ring of large radius the facets can lean so far that the axis is not the least direction, so all three are tried.
 */
function fitCylinder(F, triN, verts, tv, triA) {
  // first axis: normals of a cylinder are all perpendicular to it
  const M = [[0, 0, 0], [0, 0, 0], [0, 0, 0]]; let total = 0;
  for (const t of F.tris) { const n = triN[t], a = triA[t]; if (!(a > 0) || !Number.isFinite(n.x)) continue; total += a; const v = [n.x, n.y, n.z]; for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) M[i][j] += a * v[i] * v[j]; }
  if (!(total > 0)) return null; const first = principalDirections(M); if (first.values[1] / total < 1e-5) return null; // the normals barely turn: no curvature to measure
  for (const dir of first.dirs) { const cyl = cylinderAlong(dir, F, triN, verts, tv, triA, total); if (cyl) return cyl; }
  return null;
}
function cylinderAlong(dir, F, triN, verts, tv, triA, total) {
  let axis = dir; const e1 = Math.abs(axis.x) < 0.9 ? new THREE.Vector3(1, 0, 0).cross(axis).normalize() : new THREE.Vector3(0, 1, 0).cross(axis).normalize(); const e2 = axis.clone().cross(e1);
  const seen = new Set(); const pts = []; for (const t of F.tris) for (let k = 0; k < 3; k++) { const vi = tv[t * 3 + k]; if (seen.has(vi)) continue; seen.add(vi); const v = verts[vi]; pts.push([v.dot(e1), v.dot(e2), v.dot(axis)]); }
  if (pts.length < 3) return null; const zMid = pts.reduce((s, q) => s + q[2], 0) / pts.length; let zMin = Infinity, zMax = -Infinity; for (const q of pts) { q[2] -= zMid; zMin = Math.min(zMin, q[2]); zMax = Math.max(zMax, q[2]); } const h = zMax - zMin;
  // first circle: algebraic fit in the plane normal to the axis
  let Sx = 0, Sy = 0, Sxx = 0, Syy = 0, Sxy = 0, Sxz = 0, Syz = 0, Sz = 0; for (const [x, y] of pts) { const z = x * x + y * y; Sx += x; Sy += y; Sxx += x * x; Syy += y * y; Sxy += x * y; Sxz += x * z; Syz += y * z; Sz += z; }
  const sol = solve3([[Sxx, Sxy, Sx], [Sxy, Syy, Sy], [Sx, Sy, pts.length]], [Sxz, Syz, Sz]); let cx = sol[0] / 2, cy = sol[1] / 2, r = Math.sqrt(Math.max(0, sol[2] + cx * cx + cy * cy)), ta = 0, tb = 0; if (!(r > 0) || !Number.isFinite(r)) return null;
  let span = 0; for (const q of pts) span = Math.max(span, Math.hypot(q[0] - pts[0][0], q[1] - pts[0][1], q[2] - pts[0][2]));
  // refine against the vertices: center (cx, cy), radius r, and the axis lean (ta, tb) when the face has length to measure it
  const lean = h > 1e-6 && pts.length >= 6; const nP = lean ? 5 : 3; const radial = (q) => { const x = q[0] - cx - ta * q[2], y = q[1] - cy - tb * q[2]; const l = Math.hypot(x, y) || 1e-12; return { ux: x / l, uy: y / l, e: l - r }; };
  for (let it = 0; it < 12; it++) {
    const JTJ = Array.from({ length: nP }, () => new Array(nP).fill(0)); const g = new Array(nP).fill(0);
    for (const q of pts) { const { ux, uy, e } = radial(q); const row = lean ? [ux, uy, 1, (ux * q[2]) / h, (uy * q[2]) / h] : [ux, uy, 1]; for (let a = 0; a < nP; a++) { g[a] += row[a] * e; for (let b = 0; b < nP; b++) JTJ[a][b] += row[a] * row[b]; } }
    const trace = JTJ.reduce((v, row, k) => v + row[k], 0); for (let a = 0; a < nP; a++) JTJ[a][a] += trace * 1e-10; const d = solveSmall(JTJ, g); if (!d) break;
    cx += d[0]; cy += d[1]; r += d[2]; if (lean) { ta += d[3] / h; tb += d[4] / h; } if (Math.hypot(...d) < 1e-9 * Math.max(1, r)) break;
  }
  if (!(r > 0) || !Number.isFinite(r) || !Number.isFinite(ta) || !Number.isFinite(tb) || r > 200 * span || Math.hypot(ta, tb) > 0.2) return null; // a face this curved has a radius near its own size
  // the vertices must really be on this cylinder: nearly all of them exactly, and cuts through a facet only by its chord
  let far = 0; for (const t of F.tris) for (let k = 0; k < 3; k++) { const v = verts[tv[t * 3 + k]]; far = Math.max(far, Math.abs(v.x), Math.abs(v.y), Math.abs(v.z)); } const noise = far * 5e-7; // coordinates are stored as 32-bit floats
  const errs = pts.map((q) => Math.abs(radial(q).e)).sort((a, b) => a - b); const size = Math.min(r, span); if (errs[Math.floor(errs.length / 2)] > Math.max(2e-4, noise, size * 1e-3) || errs[errs.length - 1] > Math.max(1e-3, noise, size * 0.03)) return null;
  axis = axis.clone().addScaledVector(e1, ta).addScaledVector(e2, tb).normalize(); const center = e1.clone().multiplyScalar(cx).addScaledVector(e2, cy).addScaledVector(dir, zMid);
  // cones lean one way all round and tori both ways by a lot; a tessellated cylinder's facets lean both ways by a little
  let signed = 0, square = 0; const u = new THREE.Vector3(), w = new THREE.Vector3();
  for (const t of F.tris) { const n = triN[t], a = triA[t]; if (!(a > 0) || !Number.isFinite(n.x)) continue; u.copy(verts[tv[t * 3]]).add(verts[tv[t * 3 + 1]]).add(verts[tv[t * 3 + 2]]).divideScalar(3).sub(center); u.addScaledVector(axis, -u.dot(axis)); const lean1 = n.dot(axis); w.copy(n); const out = u.dot(w) >= 0 ? 1 : -1; signed += a * out * lean1; square += a * lean1 * lean1; }
  let sz = 0, szz = 0, sr = 0, szr = 0; for (const q of pts) { const e = radial(q).e; sz += q[2]; szz += q[2] * q[2]; sr += e; szr += q[2] * e; } const denom = pts.length * szz - sz * sz; const taper = denom > 1e-12 ? Math.abs((pts.length * szr - sz * sr) / denom) : 0;
  const allowed = Math.min(0.9, Math.max(0.05, h > 0 ? (2 * r * 0.03) / h : 0.9)); if ((Math.abs(signed) / total > 0.003 && taper > 0.003) || Math.sqrt(square / total) > allowed) return null;
  if (axis.x < -1e-5 || (Math.abs(axis.x) <= 1e-5 && (axis.y < -1e-5 || (Math.abs(axis.y) <= 1e-5 && axis.z < 0)))) axis.negate(); // the same direction on every face of a split round
  return { axis, center, r };
}

function chainSegs(segs) {
  const adj = new Map(); const add = (a, b, i) => { if (!adj.has(a)) adj.set(a, []); adj.get(a).push([b, i]); };
  segs.forEach(([a, b], i) => { add(a, b, i); add(b, a, i); });
  const used = new Uint8Array(segs.length); const chains = [];
  const startCandidates = [...adj.keys()].sort((x, y) => (adj.get(x).length === 2) - (adj.get(y).length === 2));
  for (const s of startCandidates) {
    for (const [, si] of adj.get(s)) {
      if (used[si]) continue; const ids = [s]; let cur = s; let seg = si; let guard = 0;
      while (seg !== undefined && guard++ < 1e6) {
        used[seg] = 1; const [a, b] = segs[seg]; const nx = a === cur ? b : a; ids.push(nx); cur = nx;
        const l = adj.get(cur); if (l.length !== 2) break; const n = l.find(([, j]) => !used[j]); seg = n ? n[1] : undefined;
      }
      const closed = ids.length > 2 && ids[0] === ids[ids.length - 1]; if (closed) ids.pop();
      chains.push({ ids, closed });
    }
  }
  return chains;
}

// ---------------- solid builders ----------------
function triangulate(loops) { // loops[0] outer, rest holes; returns {pts, tris}
  const contour = loops[0].map((p) => new THREE.Vector2(p[0], p[1])); const holes = loops.slice(1).map((h) => h.map((p) => new THREE.Vector2(p[0], p[1])));
  const tris = THREE.ShapeUtils.triangulateShape(contour, holes);
  return { pts: [...contour, ...holes.flat()].map((v) => [v.x, v.y]), tris };
}

/**
 * Extrude region faces of a sketch.
 * opts: {frame, faces, dir (unit Vector3), z0, z1 (distances along dir), draft (rad, >0 outward), uid, endFn(p2)->z (optional variable end), wallId(ent)}
 */
/** Wall ids for one loop of text. Its outline is a single sketch entity, so each sharp corner starts a new wall, which gives
 *  the corner its edge. Round stretches stay one wall. next() hands out ids, or null when there are none left. */
function cornerWalls(L, cornerEnts, next) {
  const n = L.pts.length; const seg = (i) => { const a = L.pts[i], b = L.pts[(i + 1) % n]; return [b[0] - a[0], b[1] - a[1]]; }; const sharp = Math.cos((25 * Math.PI) / 180); const ids = new Array(n).fill(null);
  const corner = (i) => { const u = seg((i - 1 + n) % n), v = seg(i); const lu = Math.hypot(u[0], u[1]), lv = Math.hypot(v[0], v[1]); return lu > 0 && lv > 0 && (u[0] * v[0] + u[1] * v[1]) / (lu * lv) < sharp; };
  if (!L.ents.some((e) => cornerEnts.has(e))) return ids; const start = L.pts.findIndex((_, i) => corner(i)); if (start < 0) return ids;
  let id = null; for (let k = 0; k < n; k++) { const i = (start + k) % n; if (corner(i)) id = next(); ids[i] = cornerEnts.has(L.ents[i]) ? id : null; }
  return ids;
}
export function extrudeRegions(o) {
  const set = new Set(o.faces); const mb = new MB(); const fr = o.frame; const dir = o.dir.clone().normalize();
  const tanD = Math.tan(o.draft || 0); let cornerId = 1024; /* well above the ids of sketch entities; a patterned copy keeps only id % 256, so avoid the caps' ids there */
  const nextCorner = () => { while (cornerId % 256 < 16) cornerId++; return cornerId < 3000 ? cornerId++ : null; };
  const P3 = (p, z, off) => { let q = p; if (off) q = [p[0] + off[0], p[1] + off[1]]; return fr.to3(q).addScaledVector(dir, z); };
  const zEnd = (p) => (o.endFn ? o.endFn(p) : o.z1);
  // per-loop vertex offsets for draft (miter of adjacent edges)
  const offsetsFor = (pts, L) => pts.map((p, i) => {
    if (!tanD) return [0, 0];
    const a = pts[(i - 1 + pts.length) % pts.length], b = pts[(i + 1) % pts.length];
    const n1 = v2.norm([p[1] - a[1], -(p[0] - a[0])]), n2 = v2.norm([b[1] - p[1], -(b[0] - p[0])]); // outward (right side)
    const m = v2.add(n1, n2); const ml = v2.len(m) || 1; const k = 1 / Math.max(0.2, v2.dot(v2.mul(m, 1 / ml), n1));
    return v2.mul(m, (k / ml) * L * tanD);
  });
  for (const f of o.faces) {
    const loops = f.loopData.map((l) => l.pts);
    const { pts, tris } = triangulate(loops);
    // map pts to draft offsets
    const offs = []; for (const l of loops) offs.push(...offsetsFor(l, 1));
    const map = new Map(); let k = 0; for (const l of loops) for (const p of l) { map.set(`${p[0]},${p[1]}`, offs[k++]); }
    const offAt = (p, z) => { const m = map.get(`${p[0]},${p[1]}`) || [0, 0]; return [m[0] * (z - o.z0), m[1] * (z - o.z0)]; };
    for (const t of tris) {
      const [a, b, c] = t.map((i) => pts[i]); const ccw = v2.cross(v2.sub(b, a), v2.sub(c, a)) > 0;
      const [A, B, C] = ccw ? [a, b, c] : [a, c, b];
      mb.tri(P3(A, o.z0), P3(C, o.z0), P3(B, o.z0), FACE(o.uid, 1));
      mb.tri(P3(A, zEnd(A), offAt(A, zEnd(A))), P3(B, zEnd(B), offAt(B, zEnd(B))), P3(C, zEnd(C), offAt(C, zEnd(C))), FACE(o.uid, 2));
    }
    for (const L of f.loopData) {
      const n = L.pts.length; const walls = o.cornerEnts?.size ? cornerWalls(L, o.cornerEnts, nextCorner) : null;
      for (let i = 0; i < n; i++) {
        const tw = L.twins[i]; if (tw && set.has(tw)) continue;
        const a = L.pts[i], b = L.pts[(i + 1) % n]; const fid = FACE(o.uid, walls?.[i] ?? (o.wallId ? o.wallId(L.ents[i]) : 16 + L.ents[i]));
        const za = zEnd(a), zb = zEnd(b);
        mb.quad(P3(a, o.z0), P3(b, o.z0), P3(b, zb, offAt(b, zb)), P3(a, za, offAt(a, za)), fid);
      }
    }
  }
  return orient(mb.geometry());
}

/** Revolve region faces about a 2D axis line (in sketch coords). */
export function revolveRegions(o) {
  const set = new Set(o.faces); const mb = new MB(); const fr = o.frame;
  const A3 = fr.to3(o.axisA), D3 = fr.to3(o.axisB).sub(A3).normalize();
  const a0 = o.a0, a1 = o.a1; const sweep = a1 - a0; const full = Math.abs(Math.abs(sweep) - Math.PI * 2) < 1e-6;
  const N = Math.max(8, Math.ceil((Math.abs(sweep) / (Math.PI * 2)) * 144)); // 2.5 degree steps: see REVOLVE_FINE in features.js (180 tore solids whose cones lie on each other)
  const rotP = (p, ang) => { const v = fr.to3(p).sub(A3); return v.applyAxisAngle(D3, ang).add(A3); };
  const onAxis = (q) => { const u = v2.sub(o.axisB, o.axisA); return Math.abs(v2.cross(u, v2.sub(q, o.axisA))) / (v2.len(u) || 1) < 1e-6; };
  for (const f of o.faces) {
    for (const L of f.loopData) {
      const n = L.pts.length;
      for (let i = 0; i < n; i++) {
        const tw = L.twins[i]; if (tw && set.has(tw)) continue;
        const a = L.pts[i], b = L.pts[(i + 1) % n]; if (onAxis(a) && onAxis(b)) continue; /* a side lying on the axis sweeps out nothing */ const fid = FACE(o.uid, 16 + L.ents[i]);
        for (let k = 0; k < N; k++) { const t0 = a0 + (sweep * k) / N, t1 = a0 + (sweep * (k + 1)) / N; mb.quad(rotP(a, t0), rotP(b, t0), rotP(b, t1), rotP(a, t1), fid); }
      }
    }
    if (!full) {
      const { pts, tris } = triangulate(f.loopData.map((l) => l.pts));
      for (const t of tris) { const [a, b, c] = t.map((i) => pts[i]); mb.tri(rotP(a, a0), rotP(b, a0), rotP(c, a0), FACE(o.uid, 1)); mb.tri(rotP(a, a1), rotP(c, a1), rotP(b, a1), FACE(o.uid, 2)); }
    }
  }
  const g = mb.geometry(); fixOrientationPerFace(g); return orient(g);
}
// make triangle winding consistent with neighbours (revolve/loft caps may be built with unknown orientation)
function fixOrientationPerFace(g) {
  // Use a flood fill over edge adjacency to make winding consistent.
  const p = g.attributes.position.array; const nT = p.length / 9; const vid = new Map(); const tv = new Int32Array(nT * 3); let nv = 0;
  for (let i = 0; i < nT * 3; i++) { const k = vkey(p[i * 3], p[i * 3 + 1], p[i * 3 + 2]); let id = vid.get(k); if (id === undefined) { id = nv++; vid.set(k, id); } tv[i] = id; }
  const em = new Map(); for (let t = 0; t < nT; t++) for (let k = 0; k < 3; k++) { const a = tv[t * 3 + k], b = tv[t * 3 + ((k + 1) % 3)]; const key = a < b ? `${a}_${b}` : `${b}_${a}`; if (!em.has(key)) em.set(key, []); em.get(key).push([t, a, b]); }
  const flip = new Int8Array(nT); const seen = new Uint8Array(nT);
  for (let s = 0; s < nT; s++) {
    if (seen[s]) continue; seen[s] = 1; const stack = [s];
    while (stack.length) {
      const t = stack.pop();
      for (let k = 0; k < 3; k++) {
        let a = tv[t * 3 + k], b = tv[t * 3 + ((k + 1) % 3)]; if (flip[t]) [a, b] = [b, a];
        const key = a < b ? `${a}_${b}` : `${b}_${a}`; const l = em.get(key); if (l.length !== 2) continue;
        for (const [u, ua, ub] of l) { if (u === t || seen[u]) continue; seen[u] = 1; flip[u] = ua === a && ub === b ? 1 : 0; stack.push(u); }
      }
    }
  }
  for (let t = 0; t < nT; t++) if (flip[t]) { const i = t * 9; for (let k = 0; k < 3; k++) { const x = p[i + 3 + k]; p[i + 3 + k] = p[i + 6 + k]; p[i + 6 + k] = x; } }
  g.attributes.position.needsUpdate = true; g.computeVertexNormals();
}

/** Rotation-minimizing frames along a 3D polyline. */
export function pathFrames(path, closed, upHint) {
  const n = path.length; const T = [];
  for (let i = 0; i < n; i++) { const a = path[Math.max(0, i - 1)], b = path[Math.min(n - 1, i + 1)]; let t = b.clone().sub(a); if (closed) t = path[(i + 1) % n].clone().sub(path[(i - 1 + n) % n]); T.push(t.normalize()); }
  let N0 = upHint ? upHint.clone() : new THREE.Vector3(0, 0, 1); if (Math.abs(N0.dot(T[0])) > 0.9) N0 = new THREE.Vector3(1, 0, 0); N0.addScaledVector(T[0], -N0.dot(T[0])).normalize();
  const Ns = [N0];
  for (let i = 0; i < n - 1; i++) { // double reflection
    const v1 = path[i + 1].clone().sub(path[i]); const c1 = v1.dot(v1); if (c1 < 1e-14) { Ns.push(Ns[i].clone()); continue; }
    const rL = Ns[i].clone().addScaledVector(v1, (-2 / c1) * v1.dot(Ns[i])); const tL = T[i].clone().addScaledVector(v1, (-2 / c1) * v1.dot(T[i]));
    const v2_ = T[i + 1].clone().sub(tL); const c2 = v2_.dot(v2_); Ns.push(c2 < 1e-14 ? rL : rL.addScaledVector(v2_, (-2 / c2) * v2_.dot(rL)).normalize());
  }
  return path.map((p, i) => ({ p, t: T[i], n: Ns[i], b: new THREE.Vector3().crossVectors(T[i], Ns[i]) }));
}

/** Sweep sketch regions (profile) along a 3D path. opts: {frame, faces, path, uid, twist(rad), keepNormal(bool)} */
export function sweepRegions(o) {
  const set = new Set(o.faces); const mb = new MB(); const fr = o.frame; const path = o.path; const n = path.length; const closed = !!o.closedPath;
  const F = pathFrames(path, closed, fr.x);
  // express profile points in path-start frame
  const F0 = F[0]; const loc = (p) => { const v = fr.to3(p).sub(F0.p); return [v.dot(F0.n), v.dot(F0.b), v.dot(F0.t)]; };
  const at = (p, i) => {
    const l = loc(p); const tw = o.twist ? (o.twist * i) / (n - 1) : 0; const c = Math.cos(tw), s = Math.sin(tw);
    const x = l[0] * c - l[1] * s, y = l[0] * s + l[1] * c; const Fi = o.keepNormal ? { p: F[i].p, n: F0.n, b: F0.b, t: F0.t } : F[i];
    return Fi.p.clone().addScaledVector(Fi.n, x).addScaledVector(Fi.b, y).addScaledVector(Fi.t, l[2]);
  };
  const steps = closed ? n : n - 1;
  for (const f of o.faces) {
    for (const L of f.loopData) {
      const m = L.pts.length;
      for (let i = 0; i < m; i++) {
        const tw = L.twins[i]; if (tw && set.has(tw)) continue; const a = L.pts[i], b = L.pts[(i + 1) % m]; const fid = FACE(o.uid, 16 + L.ents[i]);
        for (let k = 0; k < steps; k++) { const k2 = (k + 1) % n; mb.quad(at(a, k), at(b, k), at(b, k2), at(a, k2), fid); }
      }
    }
    if (!closed) { const { pts, tris } = triangulate(f.loopData.map((l) => l.pts)); for (const t of tris) { const [a, b, c] = t.map((i) => pts[i]); mb.tri(at(a, 0), at(b, 0), at(c, 0), FACE(o.uid, 1)); mb.tri(at(a, n - 1), at(c, n - 1), at(b, n - 1), FACE(o.uid, 2)); } }
  }
  const g = mb.geometry(); fixOrientationPerFace(g); return orient(g);
}

/** Loft between closed 3D sections (each an array of Vector3 with equal count). smooth: Catmull-Rom between sections. */
export function loftSections(o) {
  const S = o.sections; const m = S[0].length; const mb = new MB(); const sub = o.smooth && S.length > 2 ? 8 : o.smooth ? 6 : 1;
  // interpolated rings
  const rings = [];
  const cr = (p0, p1, p2, p3, t) => { const t2 = t * t, t3 = t2 * t; return new THREE.Vector3().addScaledVector(p0, -0.5 * t3 + t2 - 0.5 * t).addScaledVector(p1, 1.5 * t3 - 2.5 * t2 + 1).addScaledVector(p2, -1.5 * t3 + 2 * t2 + 0.5 * t).addScaledVector(p3, 0.5 * t3 - 0.5 * t2); };
  for (let s = 0; s < S.length - 1; s++) for (let k = 0; k < sub; k++) {
    const t = k / sub; const ring = [];
    for (let j = 0; j < m; j++) {
      if (sub === 1 || S.length === 2 && !o.tangent) { ring.push(S[s][j].clone().lerp(S[s + 1][j], t)); continue; }
      const p1 = S[s][j], p2 = S[s + 1][j]; const p0 = s > 0 ? S[s - 1][j] : p1.clone().multiplyScalar(2).sub(p2); const p3 = s + 2 < S.length ? S[s + 2][j] : p2.clone().multiplyScalar(2).sub(p1);
      ring.push(cr(p0, p1, p2, p3, t));
    }
    rings.push(ring);
  }
  rings.push(S[S.length - 1]);
  for (let r = 0; r < rings.length - 1; r++) for (let j = 0; j < m; j++) { const j2 = (j + 1) % m; mb.quad(rings[r][j], rings[r][j2], rings[r + 1][j2], rings[r + 1][j], FACE(o.uid, 16 + Math.floor((j * (o.wallGroups || 1)) / m))); }
  for (const [ring, fid, rev] of [[rings[0], 1, true], [rings[rings.length - 1], 2, false]]) {
    const c = ring.reduce((a, p) => a.add(p), new THREE.Vector3()).divideScalar(m);
    const nrm = new THREE.Vector3(); for (let j = 0; j < m; j++) nrm.add(ring[j].clone().sub(c).cross(ring[(j + 1) % m].clone().sub(c)));
    const fr = { x: ring[0].clone().sub(c).normalize() }; fr.n = nrm.normalize(); fr.y = new THREE.Vector3().crossVectors(fr.n, fr.x);
    const p2 = ring.map((p) => { const d = p.clone().sub(c); return [d.dot(fr.x), d.dot(fr.y)]; });
    const tris = THREE.ShapeUtils.triangulateShape(p2.map((p) => new THREE.Vector2(...p)), []);
    for (const t of tris) mb.tri(ring[t[0]], ring[t[1]], ring[t[2]], FACE(o.uid, fid));
  }
  const g = mb.geometry(); fixOrientationPerFace(g); return orient(g);
}

/** Sweep a 2D cross-section polygon (in local u,v coords) along a 3D polyline with given frames. Closed tube. */
export function tubeAlong(frames, section, fid, closedPath) {
  const mb = new MB(); const m = section.length; const n = frames.length;
  const P = (i, j) => { const F = frames[i]; const s = section[j]; return F.p.clone().addScaledVector(F.u, s[0]).addScaledVector(F.v, s[1]); };
  const steps = closedPath ? n : n - 1;
  for (let i = 0; i < steps; i++) for (let j = 0; j < m; j++) { const i2 = (i + 1) % n, j2 = (j + 1) % m; mb.quad(P(i, j), P(i, j2), P(i2, j2), P(i2, j), fid); }
  if (!closedPath) {
    const tris = THREE.ShapeUtils.triangulateShape(section.map((s) => new THREE.Vector2(s[0], s[1])), []);
    for (const t of tris) { mb.tri(P(0, t[0]), P(0, t[2]), P(0, t[1]), fid); mb.tri(P(n - 1, t[0]), P(n - 1, t[1]), P(n - 1, t[2]), fid); }
  }
  const g = mb.geometry(); fixOrientationPerFace(g); return orient(g);
}

export function boxGeom(min, max, fid) {
  const mb = new MB(); const V = (x, y, z) => new THREE.Vector3(x ? max.x : min.x, y ? max.y : min.y, z ? max.z : min.z);
  mb.quad(V(0, 0, 0), V(0, 1, 0), V(1, 1, 0), V(1, 0, 0), fid); mb.quad(V(0, 0, 1), V(1, 0, 1), V(1, 1, 1), V(0, 1, 1), fid);
  mb.quad(V(0, 0, 0), V(1, 0, 0), V(1, 0, 1), V(0, 0, 1), fid); mb.quad(V(0, 1, 0), V(0, 1, 1), V(1, 1, 1), V(1, 1, 0), fid);
  mb.quad(V(0, 0, 0), V(0, 0, 1), V(0, 1, 1), V(0, 1, 0), fid); mb.quad(V(1, 0, 0), V(1, 1, 0), V(1, 1, 1), V(1, 0, 1), fid);
  return orient(mb.geometry());
}

// ---------------- offsets (shell / thicken / draft) ----------------
/**
 * The planes a vertex must move by: one per direction its triangles face, with how far that face moves. Triangles of one
 * curved wall facing within a few degrees of each other count as one plane, at their average direction: solved as separate
 * planes, their small tilts put the corner far away (spikes of 2 to 3.6 mm on the user's holder part, where a spline wall met a step).
 */
const SAME_PLANE = Math.cos((12 * Math.PI) / 180);
function offsetPlanes(tris, triN, f, offsetOf) {
  const cons = [];
  for (const t of tris) {
    const n = triN[t]; const d = offsetOf(f[t * 3]);
    const c = cons.find((x) => Math.abs(x.d - d) < 1e-9 && x.n0.dot(n) > SAME_PLANE); if (c) { c.sum.add(n); continue; }
    cons.push({ n0: n, sum: n.clone(), d });
  }
  return cons.map((c) => ({ n: c.sum.normalize(), d: c.d }));
}
/**
 * Move every vertex so each adjacent face plane shifts by offsetOf(faceId) along its outward normal.
 * Negative offsets move inward. Works on welded vertices; curved faces use local triangle normals.
 */
export function offsetVertices(T, f, offsetOf) {
  const { verts, tv, triN } = T; const nT = tv.length / 3;
  const adj = verts.map(() => []); for (let t = 0; t < nT; t++) for (let k = 0; k < 3; k++) adj[tv[t * 3 + k]].push(t);
  return verts.map((v, i) => {
    const cons = offsetPlanes(adj[i], triN, f, offsetOf);
    const M = [[1e-6, 0, 0], [0, 1e-6, 0], [0, 0, 1e-6]]; const r = [0, 0, 0];
    for (const c of cons) { const n = [c.n.x, c.n.y, c.n.z]; for (let a = 0; a < 3; a++) { r[a] += n[a] * c.d; for (let b = 0; b < 3; b++) M[a][b] += n[a] * n[b]; } }
    const dx = solve3(M, r); return v.clone().add(new THREE.Vector3(...dx));
  });
}
/** Shell built directly from the outer skin, an offset inner skin and rim strips around removed faces. */
export function shellSolid(g, removed, t, outward, innerFid) {
  const T = topology(g); const f = g.attributes.faceId.array; const { verts, tv } = T; const nT = tv.length / 3;
  const off = offsetVertices(T, f, (fid) => (removed.has(fid) ? 0 : outward ? t : -t));
  const P = [], F = []; const push = (a, b, c, fid) => { P.push(a.x, a.y, a.z, b.x, b.y, b.z, c.x, c.y, c.z); F.push(fid, fid, fid); };
  const [outerV, innerV] = outward ? [off, verts] : [verts, off];
  const keptEdges = new Map(); const remEdges = new Map(); // edge -> removed face id
  for (let k = 0; k < nT; k++) {
    const a = tv[k * 3], b = tv[k * 3 + 1], c = tv[k * 3 + 2]; const fid = f[k * 3];
    if (removed.has(fid)) { for (const [x, y] of [[a, b], [b, c], [c, a]]) remEdges.set(x < y ? `${x}_${y}` : `${y}_${x}`, fid); continue; }
    push(outerV[a], outerV[b], outerV[c], fid); push(innerV[a], innerV[c], innerV[b], innerFid(fid));
    for (const [x, y] of [[a, b], [b, c], [c, a]]) keptEdges.set(x < y ? `${x}_${y}` : `${y}_${x}`, [x, y, fid]);
  }
  // rim strip between outer and inner along each opening: one face per removed face (it lies in that
  // face's plane), so no seam lines appear where the walls meet at the corners
  for (const [key, [x, y]] of keptEdges) { const rf = remEdges.get(key); if (rf == null) continue; const rim = innerFid(rf) + 1;
    push(outerV[y], outerV[x], innerV[x], rim); push(outerV[y], innerV[x], innerV[y], rim); }
  return orient(makeGeom(P, F));
}
export function offsetSolid(g, offsetOf) {
  const T = topology(g); const { verts, tv, triN } = T; const f = g.attributes.faceId.array; const nT = tv.length / 3;
  const adj = verts.map(() => []); for (let t = 0; t < nT; t++) for (let k = 0; k < 3; k++) adj[tv[t * 3 + k]].push(t);
  const newV = verts.map((v, i) => {
    // collect distinct (normal, offset) constraints
    const cons = offsetPlanes(adj[i], triN, f, offsetOf);
    // least squares: n_k . dx = d_k, minimal norm. Solve (A^T A + eps I) dx = A^T d
    const M = [[1e-6, 0, 0], [0, 1e-6, 0], [0, 0, 1e-6]]; const r = [0, 0, 0];
    for (const c of cons) { const n = [c.n.x, c.n.y, c.n.z]; for (let a = 0; a < 3; a++) { r[a] += n[a] * c.d; for (let b = 0; b < 3; b++) M[a][b] += n[a] * n[b]; } }
    const dx = solve3(M, r); return v.clone().add(new THREE.Vector3(...dx));
  });
  const p = []; const fi = [];
  for (let t = 0; t < nT; t++) { for (let k = 0; k < 3; k++) { const v = newV[tv[t * 3 + k]]; p.push(v.x, v.y, v.z); } fi.push(f[t * 3], f[t * 3], f[t * 3]); }
  return makeGeom(p, fi);
}
function solve3(M, r) {
  const A = M.map((row, i) => [...row, r[i]]);
  for (let i = 0; i < 3; i++) { let piv = i; for (let k = i + 1; k < 3; k++) if (Math.abs(A[k][i]) > Math.abs(A[piv][i])) piv = k; [A[i], A[piv]] = [A[piv], A[i]]; const d = A[i][i] || 1e-12; for (let k = 0; k < 3; k++) { if (k === i) continue; const fct = A[k][i] / d; for (let c = i; c < 4; c++) A[k][c] -= fct * A[i][c]; } }
  return [A[0][3] / A[0][0], A[1][3] / A[1][1], A[2][3] / A[2][2]];
}

/** Draft: rotate selected planar faces about their intersection with the neutral plane. */
export function draftFaces(g, faceIds, neutralN, neutralD, angle) {
  const T = topology(g); const { verts, tv, triN } = T; const f = g.attributes.faceId.array; const nT = tv.length / 3; const sel = new Set(faceIds);
  const adj = verts.map(() => []); for (let t = 0; t < nT; t++) for (let k = 0; k < 3; k++) adj[tv[t * 3 + k]].push(t);
  const newV = verts.map((v, i) => {
    const planes = [];
    for (const t of adj[i]) {
      const n = triN[t].clone(); const fid = f[t * 3]; let nn = n, d = n.dot(v);
      if (sel.has(fid)) {
        const F = T.faces.get(fid); const fp = F.point || v; // rotate plane about line (face ∩ neutral)
        const axis = n.clone().cross(neutralN); if (axis.lengthSq() < 1e-10) continue; axis.normalize();
        nn = n.clone().applyAxisAngle(axis, -angle);
        // a point on the hinge line: project face point onto the neutral plane along the face
        const h = neutralD - neutralN.dot(fp); const along = neutralN.clone().addScaledVector(n, -neutralN.dot(n)); const s = along.lengthSq() > 1e-10 ? h / along.dot(neutralN) : 0;
        const hinge = fp.clone().addScaledVector(along, s); d = nn.dot(hinge);
      }
      if (!planes.some((q) => q.n.dot(nn) > 0.9999 && Math.abs(q.d - d) < 1e-7)) planes.push({ n: nn, d });
    }
    const M = [[1e-6, 0, 0], [0, 1e-6, 0], [0, 0, 1e-6]]; const r = [0, 0, 0];
    for (const q of planes) { const n = [q.n.x, q.n.y, q.n.z]; const res = q.d - q.n.dot(v); for (let a = 0; a < 3; a++) { r[a] += n[a] * res; for (let b = 0; b < 3; b++) M[a][b] += n[a] * n[b]; } }
    const dx = solve3(M, r); return v.clone().add(new THREE.Vector3(...dx));
  });
  const p = [], fi = [];
  for (let t = 0; t < nT; t++) { for (let k = 0; k < 3; k++) { const v = newV[tv[t * 3 + k]]; p.push(v.x, v.y, v.z); } fi.push(f[t * 3], f[t * 3], f[t * 3]); }
  return orient(makeGeom(p, fi));
}

// ---------------- fillet / chamfer cutters ----------------
// Drop boolean split points that are collinear with their neighbours (and near-duplicates), then
// recompute tangents as segment bisectors: tiny segments on a faceted curve otherwise fold the
// inner side of the swept section back on itself and the boolean fails.
function simplifyFrames(frames, closed) {
  const n = frames.length; if (n < 3) return frames;
  const keep = frames.map(() => true);
  for (let pass = 0; pass < 2; pass++) for (let i = closed ? 0 : 1; i < (closed ? n : n - 1); i++) {
    if (!keep[i]) continue; let a = (i - 1 + n) % n, b = (i + 1) % n; while (!keep[a]) a = (a - 1 + n) % n; while (!keep[b]) b = (b + 1) % n; if (a === b || a === i) continue;
    const d1 = frames[i].p.clone().sub(frames[a].p), d2 = frames[b].p.clone().sub(frames[i].p); const l1 = d1.length(), l2 = d2.length();
    if (l1 < 1e-6 || l2 < 1e-6 || d1.dot(d2) / (l1 * l2) > 0.99995) keep[i] = false;
  }
  const out = frames.filter((_, i) => keep[i]); const m = out.length;
  for (let i = 0; i < m; i++) {
    const F = out[i]; if (!closed && (i === 0 || i === m - 1)) { const q = i === 0 ? out[1].p.clone().sub(F.p) : F.p.clone().sub(out[m - 2].p); if (q.lengthSq() > 1e-12) F.t = q.normalize(); }
    else { const P0 = out[(i - 1 + m) % m].p, P1 = out[(i + 1) % m].p; const t = F.p.clone().sub(P0).normalize().add(P1.clone().sub(F.p).normalize()); if (t.lengthSq() > 1e-12) F.t = t.normalize(); }
    for (const k of ['u1', 'u2']) { const u = F[k].clone().addScaledVector(F.t, -F[k].dot(F.t)); if (u.lengthSq() > 1e-12) F[k] = u.normalize(); }
  }
  return out;
}

/**
 * Build a cutter (convex edge) or filler (concave edge) along an edge chain.
 * edge: topology edge; T: topology; kind 'fillet'|'chamfer'; r / d1,d2
 */
export function edgeFrames(T, edge, rev) { // per-point blend frames of one topology edge (optionally reversed)
  const pts = rev ? [...edge.pts].reverse() : edge.pts, ids = rev ? [...edge.ids].reverse() : edge.ids; const n = pts.length; const closed = edge.closed;
  const [fa, fb] = edge.faces; const { tv, triN, verts } = T; const fAttr = T.fattr;
  const idsSet = new Set(ids); const acc = { [fa]: new Map(), [fb]: new Map() }; const nrm = { [fa]: new Map(), [fb]: new Map() };
  for (let t = 0; t < tv.length / 3; t++) {
    const f0 = fAttr[t * 3]; if (f0 !== fa && f0 !== fb) continue;
    const c = verts[tv[t * 3]].clone().add(verts[tv[t * 3 + 1]]).add(verts[tv[t * 3 + 2]]).divideScalar(3);
    for (let k = 0; k < 3; k++) { const vi = tv[t * 3 + k]; if (!idsSet.has(vi)) continue;
      if (!acc[f0].has(vi)) { acc[f0].set(vi, new THREE.Vector3()); nrm[f0].set(vi, new THREE.Vector3()); }
      acc[f0].get(vi).add(c.clone().sub(verts[vi]).normalize()); nrm[f0].get(vi).add(triN[t]); }
  }
  // planar faces use their exact normal; curved faces the area-weighted vertex normal (flipped
  // slivers could cancel it out), falling back to the face's mean normal
  const faceN = (fid, vi) => { const F = T.faces.get(fid); if (F && F.planar) return F.normal.clone(); const v = nrm[fid].get(vi); if (v && v.lengthSq() > 1e-8) return v.clone().normalize(); return F ? F.normal.clone() : new THREE.Vector3(0, 0, 1); };
  // in-face directions u = ±(N × t): the sign is voted once per edge from the triangle-centroid
  // directions, so sliver triangles at single vertices can't flip the section (that twisted the cutter)
  const raw = []; let s1 = 0, s2 = 0;
  for (let i = 0; i < n; i++) {
    const vi = ids[i];
    const t = closed ? pts[(i + 1) % n].clone().sub(pts[(i - 1 + n) % n]) : pts[Math.min(n - 1, i + 1)].clone().sub(pts[Math.max(0, i - 1)]); t.normalize();
    const N1 = faceN(fa, vi), N2 = faceN(fb, vi);
    const g1 = acc[fa].get(vi) || N2.clone().negate(), g2 = acc[fb].get(vi) || N1.clone().negate();
    const c1 = N1.clone().cross(t).normalize(), c2 = N2.clone().cross(t).normalize();
    s1 += g1.dot(c1); s2 += g2.dot(c2); raw.push({ p: pts[i].clone(), t, N1, N2, c1, c2 });
  }
  /* on a flat face the triangles lying on the edge itself settle it: at the tip of a notch the other triangles round the corner can outvote them, and the edge read as an inside one (2026-12-23) */
  const next = new Map(); for (let i = 0; i < (closed ? n : n - 1); i++) next.set(`${ids[i]},${ids[(i + 1) % n]}`, i); const own = { [fa]: 0, [fb]: 0 };
  for (let t = 0; t < tv.length / 3; t++) { const f0 = fAttr[t * 3]; if ((f0 !== fa && f0 !== fb) || !T.faces.get(f0)?.planar) continue;
    for (let k = 0; k < 3; k++) { const a = tv[t * 3 + k], b = tv[t * 3 + ((k + 1) % 3)], c = tv[t * 3 + ((k + 2) % 3)]; const w = next.has(`${a},${b}`) ? 1 : next.has(`${b},${a}`) ? -1 : 0; if (!w) continue;
      own[f0] += w * T.faces.get(f0).normal.clone().cross(verts[b].clone().sub(verts[a])).dot(verts[c].clone().sub(verts[a])); } }
  if (fa !== fb) { if (Math.abs(own[fa]) > 1e-12) s1 = own[fa]; if (Math.abs(own[fb]) > 1e-12) s2 = own[fb]; }
  const k1 = s1 < 0 ? -1 : 1, k2 = s2 < 0 ? -1 : 1; const frames = []; let vote = 0;
  for (const R of raw) { const u1 = R.c1.multiplyScalar(k1), u2 = R.c2.multiplyScalar(k2); vote += u1.dot(R.N2) < 0 ? 1 : -1; frames.push({ p: R.p, u1, u2, N1: R.N1, N2: R.N2, t: R.t, f1: fa, f2: fb }); }
  const convex = vote >= 0;
  return { frames, convex };
}
const swapSides = (F) => ({ p: F.p, t: F.t, u1: F.u2, u2: F.u1, N1: F.N2, N2: F.N1, f1: F.f2, f2: F.f1 });
const avgFrame = (A, B) => { const m = (x, y) => x.clone().add(y).normalize(); return { p: A.p.clone().add(B.p).multiplyScalar(0.5), t: m(A.t, B.t), u1: m(A.u1, B.u1), u2: m(A.u2, B.u2), N1: m(A.N1, B.N1), N2: m(A.N2, B.N2), f1: A.f1, f2: A.f2 }; };

/** One face of a topology as a surface to measure against: the exact plane for a flat face, otherwise its triangles with smooth normals, so a curved face reads as curved rather than faceted. */
function faceSurface(T, fid) {
  T._surf = T._surf || new Map(); if (T._surf.has(fid)) return T._surf.get(fid);
  const F = T.faces.get(fid); let S = null;
  if (F && F.planar) { const n = F.normal.clone().normalize(); let d = null; for (let t = 0; t < T.tv.length / 3 && d === null; t++) if (T.fattr[t * 3] === fid) d = n.dot(T.verts[T.tv[t * 3]]); S = { planar: true, n, d: d ?? 0 }; }
  else {
    const pos = [], vn = new Map(), tri = [];
    for (let t = 0; t < T.tv.length / 3; t++) { if (T.fattr[t * 3] !== fid) continue; const ids = [T.tv[t * 3], T.tv[t * 3 + 1], T.tv[t * 3 + 2]]; tri.push(ids); for (const i of ids) { const v = T.verts[i]; pos.push(v.x, v.y, v.z); if (!vn.has(i)) vn.set(i, new THREE.Vector3()); vn.get(i).addScaledVector(T.triN[t], T.triA ? T.triA[t] : 1); } }
    if (tri.length) { const g = new THREE.BufferGeometry(); g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3)); const bvh = new MeshBVH(g); for (const v of vn.values()) v.normalize();
      /* how far the facets sit from the smooth surface they stand for: edge length times the turn of the normals across it, over 8 */ const sags = tri.map((ids) => { let m = 0; for (let k = 0; k < 3; k++) { const a = ids[k], b = ids[(k + 1) % 3]; m = Math.max(m, T.verts[a].distanceTo(T.verts[b]) * vn.get(a).angleTo(vn.get(b)) / 8); } return m; }).sort((x, y) => x - y);
      S = { planar: false, bvh, g, tri, vn, tmp: new THREE.Triangle(), bary: new THREE.Vector3(), sag: sags[Math.floor(sags.length * 0.5)] || 0 }; }
  }
  T._surf.set(fid, S); return S;
}
/** Nearest point of a face to x and the face's outward normal there. */
function onSurface(S, x) {
  if (S.planar) { const k = S.n.dot(x) - S.d; return { q: x.clone().addScaledVector(S.n, -k), n: S.n.clone() }; }
  const hit = S.bvh.closestPointToPoint(x, {}); if (!hit) return null; const t = hit.faceIndex; const P = S.g.attributes.position, I = S.g.index.array; // the BVH reorders the triangles through its index
  const ia = I[t * 3], ib = I[t * 3 + 1], ic = I[t * 3 + 2]; const a = new THREE.Vector3().fromBufferAttribute(P, ia), b = new THREE.Vector3().fromBufferAttribute(P, ib), c = new THREE.Vector3().fromBufferAttribute(P, ic);
  const vn = (v) => S.vn.get(S.tri[Math.floor(v / 3)][v % 3]);
  S.tmp.set(a, b, c); S.tmp.getBarycoord(hit.point, S.bary); const n = vn(ia).clone().multiplyScalar(S.bary.x).addScaledVector(vn(ib), S.bary.y).addScaledVector(vn(ic), S.bary.z);
  if (n.lengthSq() < 1e-12) n.copy(b.clone().sub(a).cross(c.clone().sub(a))); return { q: hit.point.clone(), n: n.normalize() };
}
/**
 * Where a ball of radius r rolling along the edge touches the two real faces, frame by frame. The ball centre stays in the plane across the edge and keeps distance r from both faces, found by a few rounds of
 * nearest point and normal. Flat faces give the old answer; curved ones now give a fillet that meets them tangentially. A centre further than r from a face means the face ended first: too big.
 * Returns null when it cannot settle, and the old section is used instead.
 */
function rollingBall(T, frames, r, convex, closed) {
  const side = convex ? -1 : 1; const out = []; let oversize = false;
  for (const F of frames) {
    const S1 = F.f1 != null ? faceSurface(T, F.f1) : null, S2 = F.f2 != null ? faceSurface(T, F.f2) : null; if (!S1 || !S2) return null;
    const phi = Math.acos(Math.max(-1, Math.min(1, F.u1.dot(F.u2)))); const bis = F.u1.clone().add(F.u2); if (bis.lengthSq() < 1e-12 || phi < 1e-3) return null; bis.normalize();
    const c = F.p.clone().addScaledVector(bis, r / Math.sin(phi / 2)); let A = null, B = null;
    for (let it = 0; it < 8; it++) {
      A = onSurface(S1, c); B = onSurface(S2, c); if (!A || !B) return null;
      if (A.n.dot(F.N1) < 0.3 || B.n.dot(F.N2) < 0.3) return null; // landed on the far side of a thin face
      const M = [[A.n.x, A.n.y, A.n.z], [B.n.x, B.n.y, B.n.z], [F.t.x, F.t.y, F.t.z]], v = [A.n.dot(A.q) + side * r, B.n.dot(B.q) + side * r, F.t.dot(F.p)];
      const det = (m) => m[0][0] * (m[1][1] * m[2][2] - m[1][2] * m[2][1]) - m[0][1] * (m[1][0] * m[2][2] - m[1][2] * m[2][0]) + m[0][2] * (m[1][0] * m[2][1] - m[1][1] * m[2][0]);
      const D = det(M); if (Math.abs(D) < 1e-9) return null; const col = (k) => M.map((row, i) => row.map((x, j) => (j === k ? v[i] : x)));
      const nc = new THREE.Vector3(det(col(0)) / D, det(col(1)) / D, det(col(2)) / D); const moved = nc.distanceTo(c); c.copy(nc); if (moved < r * 1e-5) break;
    }
    A = onSurface(S1, c); B = onSurface(S2, c); if (!A || !B) return null;
    const ends = closed ? Infinity : Math.min(F.p.distanceTo(frames[0].p), F.p.distanceTo(frames[frames.length - 1].p)); const inner = ends > r * 2;
    const miss = Math.max(Math.abs(A.q.distanceTo(c) - r), Math.abs(B.q.distanceTo(c) - r)); if (inner && miss > Math.max(2e-3, r * 0.05)) oversize = true;
    out.push({ c, T1: A.q, T2: B.q, N1: A.n, N2: B.n, p0: F.p.clone(), inner });
  }
  return { list: out, oversize };
}
/** The triangles of a flat outline (its points in 3D), with every point of it in a triangle that has an area. A point lying exactly on a straight line between its neighbours is left out, or gets a triangle of no area that is dropped; the walls still have the point, so the cutter was not closed there: Manifold refused it, and the older boolean sometimes left open sides (2026-12-28). */
function closedCap(tris, ring) {
  const m = ring.length, u = new THREE.Vector3(), w = new THREE.Vector3(); let T = tris.filter((t) => { u.subVectors(ring[t[1]], ring[t[0]]); w.subVectors(ring[t[2]], ring[t[0]]); const L = Math.max(u.lengthSq(), w.lengthSq(), ring[t[1]].distanceToSquared(ring[t[2]])); return u.cross(w).length() > L * 1e-7; });
  const inUse = new Set(T.flat());
  for (let j = 0; j < m; j++) { if (inUse.has(j)) continue;
    /* the side of the cap this point lies on runs between the nearest points in use before and after it */
    let a = j, b = j; do a = (a + m - 1) % m; while (!inUse.has(a) && a !== j); do b = (b + 1) % m; while (!inUse.has(b) && b !== j);
    const i = T.findIndex((t) => t.includes(a) && t.includes(b)); if (i < 0) continue; /* only one triangle has it: it is on the outline */
    const t = T[i]; T = [...T.slice(0, i), t.map((x) => (x === b ? j : x)), t.map((x) => (x === a ? j : x)), ...T.slice(i + 1)]; inUse.add(j); }
  return T;
}
/**
 * Build a cutter (convex edge) or filler (concave edge) along an edge or a tangent-continuous chain
 * of edges ([{edge, rev}], ordered end to start). One continuous sweep: no overlapping end extensions
 * at internal junctions (those produced notches and slivers where a fillet ran onto a rounded corner).
 */
export function edgeBlendTool(T, chain, kind, p, fid) {
  if (!Array.isArray(chain)) chain = [{ edge: chain, rev: false }];
  const closed = chain.length === 1 ? chain[0].edge.closed : !!chain.closed;
  let frames = [], convex = null;
  for (const { edge, rev } of chain) {
    let r = edgeFrames(T, edge, rev); let fr = r.frames; if (convex === null) convex = r.convex;
    if (frames.length) { // keep the two face sides consistent along the chain
      const L = frames[frames.length - 1], F0 = fr[0];
      if (F0.u1.dot(L.u1) < F0.u1.dot(L.u2)) fr = fr.map(swapSides);
      frames[frames.length - 1] = avgFrame(L, fr[0]); fr = fr.slice(1);
    }
    frames.push(...fr);
  }
  if (closed && chain.length > 1 && frames.length > 2 && frames[0].p.distanceTo(frames[frames.length - 1].p) < 1e-4) { frames[0] = avgFrame(frames[frames.length - 1], frames[0]); frames.pop(); }
  frames = simplifyFrames(frames, closed);
  if (frames.every((F) => F.u1.dot(F.u2) < -0.998)) throw new Error(`That edge is only a seam between two smooth faces, so there is no corner to ${kind === 'chamfer' ? 'chamfer' : 'fillet'}`);
  let n = frames.length;
  const size = kind === 'chamfer' ? Math.max(p.d1, p.d2 ?? p.d1) : p.r; const ext = closed ? 0 : size * 1.5 + 0.05; const eps = Math.max(1e-3, size * 0.02);
  const setbacks = frames.map((F, i) => { // where the blend meets each face (used to reject oversize blends)
    // chain ends sit on the end faces' edges: test a point nudged inward so the side face is the closest one
    const L = n > 1 ? frames[Math.min(n - 1, i + 1)].p.distanceTo(frames[Math.max(0, i - 1)].p) : 0; const nudge = closed ? 0 : i === 0 ? Math.min(0.01 * L, size * 0.05) : i === n - 1 ? -Math.min(0.01 * L, size * 0.05) : 0;
    const d1 = kind === 'chamfer' ? p.d1 : p.r / Math.tan(Math.acos(Math.max(-1, Math.min(1, F.u1.dot(F.u2)))) / 2), d2 = kind === 'chamfer' ? p.d2 ?? p.d1 : d1;
    const o = F.p.clone().addScaledVector(F.t, nudge);
    // at the end of an open chain the neighbouring face may be slanted, so the exact end can sit off the body whatever the size: a little further along the edge is good enough there
    const end = !closed && n > 1 && (i === 0 || i === n - 1); const dir = i === 0 ? 1 : -1; const alts = (u, D, N) => { if (!end) return []; if (n > 2) { const G = frames[i + dir]; return [{ q: G.p.clone().addScaledVector(G.u1.dot(u) >= G.u2.dot(u) ? G.u1 : G.u2, D), n: G.u1.dot(u) >= G.u2.dot(u) ? G.N1 : G.N2 }]; } const len = frames[0].p.distanceTo(frames[1].p); return [0.1, 0.25, 0.5].map((k) => ({ q: F.p.clone().addScaledVector(F.t, dir * k * len).addScaledVector(u, D), n: N })); };
    return [{ q: o.clone().addScaledVector(F.u1, d1), n: F.N1, alt: alts(F.u1, d1, F.N1), from: o, u: F.u1, d: d1 }, { q: o.clone().addScaledVector(F.u2, d2), n: F.N2, alt: alts(F.u2, d2, F.N2), from: o, u: F.u2, d: d2 }];
  }).flat();
  const roll = kind === 'fillet' ? rollingBall(T, frames, p.r, convex, closed) : null;
  /* At each end of an open chain the edge runs into a third face. The blend is swept on past the end so nothing is left uncut, and then flattened back onto that face, so it neither stops short nor digs into the material beyond. */
  const endOut = closed ? [null, null] : [frames[0].t.clone().negate(), frames[n - 1].t.clone()];
  const endFaces = closed ? [] : [[0, Math.min(n - 1, 2)], [n - 1, Math.max(0, n - 3)]].map(([i, j], which) => {
    const F = frames[i], v = F.p.clone(), inside = frames[j].p.clone(); const around = new Set();
    const C = p.corner?.[which]; if (C) return { i, q: C.clone().addScaledVector(endOut[which], eps), n: endOut[which].clone(), side: -1, out: endOut[which].clone(), v }; /* a hair past the ball centre, so it overlaps the corner piece rather than meeting it exactly */ // a rounded corner takes over from the ball's centre on: stop there
    for (const e of T.edges) { if (e.closed) continue; if (e.pts[0].distanceTo(v) < 1e-4 || e.pts[e.pts.length - 1].distanceTo(v) < 1e-4) for (const f of e.faces) if (f !== F.f1 && f !== F.f2 && f !== -1) around.add(f); }
    if (around.size !== 1) return null; const S = faceSurface(T, [...around][0]); const h = S && onSurface(S, v); if (!h) return null;
    const side = h.n.dot(inside.clone().sub(h.q)); if (Math.abs(side) < 1e-6) return null;
    /* A cutter in a mesh body (an STL) ending on a face that looks out into the air goes a hair past it: such a face is never quite flat, and a cutter ending in it left a skin standing at the end of the fillet (reported 2026-12-28) */
    if (p.past && convex && h.n.dot(endOut[which]) > 0) { /* measured from the edge's own end, over the triangles near it: a bumpy face's plane can lie well off there */
      let far = 0; const near = size * 2.5, most = Math.max(0.05, size * 0.25), tri = new THREE.Triangle(), x = new THREE.Vector3(), up = (y) => { const d = h.n.dot(y) - h.n.dot(v); if (d > far && d <= most) far = d; };
      for (let t = 0; t < T.tv.length / 3; t++) { if (T.fattr[t * 3] !== [...around][0]) continue; tri.set(T.verts[T.tv[t * 3]], T.verts[T.tv[t * 3 + 1]], T.verts[T.tv[t * 3 + 2]]); tri.closestPointToPoint(v, x); if (!(x.distanceTo(v) < near)) continue; up(x); for (const y of [tri.a, tri.b, tri.c]) if (y.distanceTo(v) < near) up(y); }
      h.q.copy(v).addScaledVector(h.n, far + 1e-3); }
    return { i, q: h.q, n: h.n, side: Math.sign(side), out: i === 0 ? F.t.clone().negate() : F.t.clone(), v, reach: S.planar || (convex && h.n.dot(endOut[which]) > 0) };
  });
  if (!closed) { frames[0].p.addScaledVector(frames[0].t, -ext); frames[n - 1].p.addScaledVector(frames[n - 1].t, ext); }
  const s = convex ? 1 : -1;
  /* the section from the rolling ball: out past each face along it (following the curve of the face), round the corner, back along the fillet arc */
  const rollSection = (F, R) => {
    const shift = F.p.clone().sub(R.p0); const out = []; const S1 = faceSurface(T, F.f1), S2 = faceSurface(T, F.f2);
    /* on a faceted curved face an arc that only touches it wanders back and forth across the facets and leaves notches; tucking its ends a few facet depths under the face pins the edge of the fillet to the contact line, where the section turns steeply out through the face */
    const tuck = (S) => (S.planar ? 0 : Math.min(p.r * 0.008, Math.max(p.r * 0.002, S.sag * 2))); const L1 = -tuck(S1), L2 = -tuck(S2); const e1 = eps, e2 = eps;
    const along = (S, from, to, N, e) => { const pts = []; for (const k of [1 / 3, 2 / 3]) { const m = from.clone().lerp(to, k); const h = onSurface(S, m); pts.push((h ? h.q.addScaledVector(h.n, s * e) : m.addScaledVector(N, s * e))); } return pts; };
    out.push(R.T1.clone().addScaledVector(R.N1, s * e1), ...along(S1, R.T1, R.p0, R.N1, e1), R.p0.clone().addScaledVector(R.N1.clone().add(R.N2).normalize(), s * Math.max(e1, e2) * 2), ...along(S2, R.p0, R.T2, R.N2, e2), R.T2.clone().addScaledVector(R.N2, s * e2));
    const v1 = R.T1.clone().sub(R.c), w2 = R.T2.clone().sub(R.c); const axis = w2.clone().cross(v1).normalize(); const total = w2.angleTo(v1); const K = 14;
    for (let k = 0; k <= K; k++) { const w = k / K; const d = w2.clone().applyAxisAngle(axis, total * w); out.push(R.c.clone().add(d.setLength(p.r + (k === 0 ? L2 : k === K ? L1 : 0)))); } /* only the two end points move: the fillet itself keeps its true radius */
    return out.map((q) => q.add(shift));
  };
  const section = (F, i) => {
    if (roll) return rollSection(F, roll.list[i]);
    const phi = Math.acos(Math.max(-1, Math.min(1, F.u1.dot(F.u2)))); const out = [];
    const corner = F.p.clone().addScaledVector(F.N1.clone().add(F.N2).normalize(), s * eps * 2);
    if (kind === 'chamfer') {
      const d1 = p.d1, d2 = p.d2 ?? p.d1;
      const T1 = F.p.clone().addScaledVector(F.u1, d1), T2 = F.p.clone().addScaledVector(F.u2, d2); const ch = T1.clone().sub(T2).normalize();
      out.push(T1.clone().addScaledVector(ch, eps * 1.5), corner, T2.clone().addScaledVector(ch, -eps * 1.5));
      return out;
    }
    const r = p.r; const half = phi / 2; const dist = r / Math.tan(half);
    const bis = F.u1.clone().add(F.u2).normalize(); const c = F.p.clone().addScaledVector(bis, r / Math.sin(half));
    const T1 = F.p.clone().addScaledVector(F.u1, dist), T2 = F.p.clone().addScaledVector(F.u2, dist);
    out.push(T1.clone().addScaledVector(F.N1, s * eps), corner, T2.clone().addScaledVector(F.N2, s * eps));
    const v1 = T1.clone().sub(c), w2 = T2.clone().sub(c); const axis = w2.clone().cross(v1).normalize(); const total = w2.angleTo(v1); const K = 14;
    for (let k = 0; k <= K; k++) out.push(c.clone().add(w2.clone().applyAxisAngle(axis, (total * k) / K)));
    return out;
  };
  let rings = frames.map((F, i) => section(F, i)); const keep = rings.map(() => true);
  for (const E of endFaces) { if (!E) continue; const k = E.n.dot(E.out); if (Math.abs(k) < 0.15) continue; const reach = ext + size * 4; const beyond = (x) => { const d = E.n.dot(x.clone().sub(E.q)); return Math.sign(d) !== E.side && Math.abs(d) > 1e-9 ? d : 0; };
    /* rings wholly past the plane would all fold onto it as one: keep only the first of them (it becomes the flat end), flatten the parts of the others that cross */
    const order = E.i === 0 ? rings.map((_, i) => i) : rings.map((_, i) => rings.length - 1 - i); let capped = false;
    for (let o = order.length - 1; o >= 0; o--) { const i = order[o]; if (frames[i].p.distanceTo(E.v) > reach + size * 3) continue; const all = rings[i].every((x) => beyond(x) !== 0); if (all) { if (capped) keep[i] = false; else capped = true; } }
    rings.forEach((ring, i) => { if (!keep[i] || frames[i].p.distanceTo(E.v) > reach + size * 3) return; for (const x of ring) { const d = beyond(x); if (d) x.addScaledVector(E.out, -d / k); } });
    /* and the end itself comes all the way to the face: on a slanted face the far side of a wide section had not reached it, and a sliver was left beside the fillet */
    const last = order.find((i) => keep[i]); if (E.reach && k * E.side < 0) for (const x of rings[last]) { const d = E.n.dot(x.clone().sub(E.q)); if (Math.sign(d) === E.side) x.addScaledVector(E.out, -d / k); } }
  frames = frames.filter((_, i) => keep[i]); rings = rings.filter((_, i) => keep[i]); n = frames.length; const m = rings[0].length; const mb = new MB(); const steps = closed ? n : n - 1;
  for (let i = 0; i < steps; i++) for (let j = 0; j < m; j++) { const i2 = (i + 1) % n, j2 = (j + 1) % m; mb.quad(rings[i][j], rings[i][j2], rings[i2][j2], rings[i2][j], fid); }
  if (!closed) for (const [ring, F] of [[rings[0], frames[0]], [rings[n - 1], frames[n - 1]]]) {
    const e1 = F.u1.clone(), e2 = F.t.clone().cross(e1).normalize(); const o = ring[0];
    const p2 = ring.map((q) => new THREE.Vector2(q.clone().sub(o).dot(e1), q.clone().sub(o).dot(e2)));
    for (const t of closedCap(THREE.ShapeUtils.triangulateShape(p2, []), ring)) mb.tri(ring[t[0]], ring[t[1]], ring[t[2]], fid);
  }
  const g = mb.geometry(); fixOrientationPerFace(g); orient(g);
  return { geom: g, convex, setbacks: roll ? roll.list.filter((R) => R.inner).flatMap((R) => [{ q: R.T1, n: R.N1 }, { q: R.T2, n: R.N2 }]) : setbacks, /* the ball's own contacts are the better test; the straight-line points misread the ends of an edge that runs into a corner */ size, oversize: !!roll?.oversize, endOut, /* a straight chamfer's two end outlines: the same cutter can be made as an exact solid (kernel.js prismExact) */ ends: kind === 'chamfer' && !closed && rings.length === 2 ? rings : null, fid };
}

/** Whether an edge is a convex one (a fillet there takes material away). */
export function edgeConvex(T, edge) { return edgeFrames(T, edge, false).convex; }
/** Where a ball of radius r sits in a corner touching all three faces, or null. */
export function cornerCentre(T, faces, V, r) {
  const S = faces.map((f) => faceSurface(T, f)); if (S.some((x) => !x)) return null;
  let H = S.map((x) => onSurface(x, V)); if (H.some((h) => !h)) return null;
  const det = (m) => m[0][0] * (m[1][1] * m[2][2] - m[1][2] * m[2][1]) - m[0][1] * (m[1][0] * m[2][2] - m[1][2] * m[2][0]) + m[0][2] * (m[1][0] * m[2][1] - m[1][1] * m[2][0]);
  const C = V.clone();
  for (let it = 0; it < 12; it++) {
    const M = H.map((h) => [h.n.x, h.n.y, h.n.z]), v = H.map((h) => h.n.dot(h.q) - r); const D = det(M); if (Math.abs(D) < 1e-6) return null;
    const col = (k) => M.map((row, i) => row.map((x, j) => (j === k ? v[i] : x))); const nc = new THREE.Vector3(det(col(0)) / D, det(col(1)) / D, det(col(2)) / D);
    const moved = nc.distanceTo(C); C.copy(nc); H = S.map((x) => onSurface(x, C)); if (H.some((h) => !h)) return null; if (moved < r * 1e-5) break;
  }
  if (H.some((h) => Math.abs(h.q.distanceTo(C) - r) > Math.max(2e-3, r * 0.05))) return null; return C;
}
/**
 * The material a rolling ball leaves behind in a corner where three filleted edges meet: the cell between the three faces and the planes where each edge's fillet stops (through the ball centre, across its edge),
 * minus the ball itself. Taken away together with the edge fillets it gives the round corner. trims: the direction of each edge towards the corner. null if the cell does not close.
 */
export function cornerCutter(T, faces, V, C, r, trims, fid) {
  const eps = Math.max(1e-3, r * 0.02); const H = []; // half-spaces a·x <= b
  for (const f of faces) { const S = faceSurface(T, f); const h = S && onSurface(S, V); if (!h) return null; H.push({ a: h.n.clone(), b: h.n.dot(h.q) + eps * 2 }); }
  for (const u of trims) { const a = u.clone().normalize().negate(); H.push({ a, b: a.dot(C) + eps }); }
  const pts = [];
  const det = (m) => m[0][0] * (m[1][1] * m[2][2] - m[1][2] * m[2][1]) - m[0][1] * (m[1][0] * m[2][2] - m[1][2] * m[2][0]) + m[0][2] * (m[1][0] * m[2][1] - m[1][1] * m[2][0]);
  for (let i = 0; i < H.length; i++) for (let j = i + 1; j < H.length; j++) for (let k = j + 1; k < H.length; k++) {
    const P = [H[i], H[j], H[k]]; const M = P.map((h) => [h.a.x, h.a.y, h.a.z]), v = P.map((h) => h.b); const D = det(M); if (Math.abs(D) < 1e-9) continue;
    const col = (c) => M.map((row, x) => row.map((y, z) => (z === c ? v[x] : y))); const q = new THREE.Vector3(det(col(0)) / D, det(col(1)) / D, det(col(2)) / D);
    if (H.every((h) => h.a.dot(q) <= h.b + 1e-7) && !pts.some((o) => o.distanceTo(q) < 1e-7)) pts.push(q);
  }
  if (pts.length < 4) return null; const span = pts.reduce((m, q) => Math.max(m, q.distanceTo(C)), 0); if (span > r * 20) return null; // an open or runaway cell: leave the corner alone
  const mb = new MB();
  for (const h of H) { // each plane's face of the cell, its corners in order round it
    const on = pts.filter((q) => Math.abs(h.a.dot(q) - h.b) < 1e-6); if (on.length < 3) continue; const c = on.reduce((s, q) => s.add(q), new THREE.Vector3()).divideScalar(on.length);
    const e1 = on[0].clone().sub(c).normalize(), e2 = h.a.clone().cross(e1).normalize(); on.sort((x, y) => Math.atan2(x.clone().sub(c).dot(e2), x.clone().sub(c).dot(e1)) - Math.atan2(y.clone().sub(c).dot(e2), y.clone().sub(c).dot(e1)));
    for (let i = 1; i + 1 < on.length; i++) mb.tri(on[0], on[i], on[i + 1], fid);
  }
  const cell = orient(mb.geometry()); const ball = new MB(); const NU = 40, NV = 24; const tilt = new THREE.Quaternion().setFromEuler(new THREE.Euler(0.37, 0.61, 0.23)); /* turned off the axes, so no ring of the ball lies in a face or trim plane of the cell */ const at = (i, j) => { const th = (Math.PI * j) / NV, ph = (2 * Math.PI * i) / NU; return new THREE.Vector3(r * Math.sin(th) * Math.cos(ph), r * Math.sin(th) * Math.sin(ph), r * Math.cos(th)).applyQuaternion(tilt).add(C); };
  for (let j = 0; j < NV; j++) for (let i = 0; i < NU; i++) { const a = at(i, j), b = at(i + 1, j), c = at(i + 1, j + 1), d = at(i, j + 1); if (j > 0) ball.tri(a, c, b, fid); if (j < NV - 1) ball.tri(a, d, c, fid); }
  const g = csg(cell, orient(ball.geometry()), 'subtract'); return isEmpty(g) ? null : g;
}

/**
 * A boolean along a surface it only just meets leaves specks: small pieces of one face lying inside another (they draw as little outlined marks). Each piece smaller than maxArea that touches
 * only one other face takes that face's id. The shape is unchanged; only which face the triangles belong to.
 */
export function absorbSpecks(g, maxArea) {
  const p = g.attributes.position.array, fa = g.attributes.faceId; const f = fa.array; const nT = p.length / 9; const { tv } = weldTol(p);
  const par = new Int32Array(nT).map((_, i) => i); const find = (x) => { while (par[x] !== x) { par[x] = par[par[x]]; x = par[x]; } return x; };
  const em = new Map(); const pairs = [];
  for (let t = 0; t < nT; t++) for (let k = 0; k < 3; k++) { const a = tv[t * 3 + k], b = tv[t * 3 + (k + 1) % 3]; const key = a < b ? a * 4194304 + b : b * 4194304 + a; const o = em.get(key); if (o === undefined) em.set(key, t); else { if (f[o * 3] === f[t * 3]) par[find(o)] = find(t); else pairs.push([o, t]); } }
  const piece = new Map(); const A = new THREE.Vector3(), Bv = new THREE.Vector3(), C = new THREE.Vector3();
  for (let t = 0; t < nT; t++) { const r = find(t); if (!piece.has(r)) piece.set(r, { id: f[t * 3], area: 0, tris: [], nb: new Set() }); const P = piece.get(r); A.fromArray(p, t * 9); Bv.fromArray(p, t * 9 + 3); C.fromArray(p, t * 9 + 6); P.area += Bv.sub(A).cross(C.sub(A)).length() / 2; P.tris.push(t); }
  for (const [o, t] of pairs) { const a = find(o), b = find(t); piece.get(a).nb.add(b); piece.get(b).nb.add(a); }
  const biggest = new Map(); for (const [r, P] of piece) if (!biggest.has(P.id) || piece.get(biggest.get(P.id)).area < P.area) biggest.set(P.id, r);
  /* smallest first, and a speck that joins its neighbour becomes part of it, so specks nested in specks come out right */
  const alive = new Map(piece); const merged = new Map(); const top = (r) => { while (merged.has(r)) r = merged.get(r); return r; }; let n = 0;
  for (const r of [...piece.keys()].sort((x, y) => piece.get(x).area - piece.get(y).area)) {
    const P = alive.get(r); if (!P || P.area > maxArea || biggest.get(P.id) === r) continue; const nb = new Set([...P.nb].map(top)); nb.delete(r); if (nb.size !== 1) continue;
    const q = [...nb][0], Q = alive.get(q); for (const t of P.tris) f[t * 3] = f[t * 3 + 1] = f[t * 3 + 2] = Q.id; for (const t of P.tris) Q.tris.push(t); Q.area += P.area; for (const x of P.nb) if (top(x) !== q) Q.nb.add(x); merged.set(r, q); alive.delete(r); n++;
  }
  if (n) fa.needsUpdate = true; return n;
}

// ---------------- raycasting helpers ----------------
/** True when every setback point lies on the body surface on a face facing the same way. */
export function setbacksOnBody(g, setbacks, size) {
  const gc = new THREE.BufferGeometry(); gc.setAttribute('position', g.attributes.position.clone()); // BVH re-indexes: never touch the body
  const bvh = new MeshBVH(gc); const hit = {}; const P = gc.attributes.position.array, I = gc.index.array; const tol = Math.max(2e-3, size * 0.03);
  const a = new THREE.Vector3(), b = new THREE.Vector3(), c = new THREE.Vector3();
  const onFace = ({ q, n }) => {
    const r = bvh.closestPointToPoint(q, hit, 0, tol * 4); if (!r || r.distance > tol) return false;
    const t = r.faceIndex; a.fromArray(P, I[t * 3] * 3); b.fromArray(P, I[t * 3 + 1] * 3); c.fromArray(P, I[t * 3 + 2] * 3);
    return b.clone().sub(a).cross(c.clone().sub(a)).normalize().dot(n) >= 0.8;
  };
  /* A curved face falls away from the straight line the setback point is measured along, so a point that misses it may still be well inside the face: walk the distance along the surface instead. Running off the face shows up as a big jump to the nearest surface or a sudden change of facing. */
  const walks = (sb) => {
    if (!sb.from || !(sb.d > 0)) return false; const N = 8, step = sb.d / N; const cur = sb.from.clone(), dir = sb.u.clone(), up = sb.n.clone(), next = new THREE.Vector3();
    for (let i = 0; i < N; i++) {
      next.copy(cur).addScaledVector(dir, step); const r = bvh.closestPointToPoint(next, hit, 0, step * 4); if (!r || r.distance > Math.max(tol, step * 0.25)) return false;
      const t = r.faceIndex; a.fromArray(P, I[t * 3] * 3); b.fromArray(P, I[t * 3 + 1] * 3); c.fromArray(P, I[t * 3 + 2] * 3); const nn = b.clone().sub(a).cross(c.clone().sub(a)).normalize(); if (nn.dot(up) < 0.8) return false;
      up.copy(nn); cur.copy(r.point); dir.addScaledVector(nn, -dir.dot(nn)); if (dir.lengthSq() < 1e-12) return false; dir.normalize();
    }
    return true;
  };
  for (const sb of setbacks) if (!onFace(sb) && !(sb.alt || []).some(onFace) && !walks(sb)) return false;
  return true;
}
export function rayMesh(g) { const m = new THREE.Mesh(g, new THREE.MeshBasicMaterial({ side: THREE.DoubleSide })); g.boundsTree = new MeshBVH(g); return m; }
export function castAll(meshes, origin, dir) {
  const rc = new THREE.Raycaster(origin, dir.clone().normalize(), 0, 1e7); const hits = [];
  for (const m of meshes) hits.push(...rc.intersectObject(m, false)); hits.sort((a, b) => a.distance - b.distance); return hits;
}

export function polyOffset2D(pts, d, closed) { // miter offset of a 2D polyline (left side positive)
  const n = pts.length; const out = [];
  for (let i = 0; i < n; i++) {
    const prev = closed ? pts[(i - 1 + n) % n] : pts[Math.max(0, i - 1)], next = closed ? pts[(i + 1) % n] : pts[Math.min(n - 1, i + 1)];
    let n1 = i === 0 && !closed ? null : v2.perp(v2.norm(v2.sub(pts[i], prev))); let n2 = i === n - 1 && !closed ? null : v2.perp(v2.norm(v2.sub(next, pts[i])));
    if (!n1) n1 = n2; if (!n2) n2 = n1; const m = v2.add(n1, n2); const ml = v2.len(m); if (ml < 1e-9) { out.push(v2.add(pts[i], v2.mul(n1, d))); continue; }
    const mm = v2.mul(m, 1 / ml); const k = 1 / Math.max(0.25, v2.dot(mm, n1)); out.push(v2.add(pts[i], v2.mul(mm, d * k)));
  }
  return out;
}
export { polyArea };

/** A topology's edges as line segments (xyz pairs), for a preview's outline (setPreview). */
export function edgeLines(T) {
  let n = 0; for (const e of T.edges) n += e.closed ? e.pts.length : e.pts.length - 1;
  const out = new Float32Array(Math.max(0, n) * 6); let k = 0;
  for (const e of T.edges) { const P = e.closed ? [...e.pts, e.pts[0]] : e.pts; for (let i = 1; i < P.length; i++) { const a = P[i - 1], b = P[i]; out[k++] = a.x; out[k++] = a.y; out[k++] = a.z; out[k++] = b.x; out[k++] = b.y; out[k++] = b.z; } }
  return k === out.length ? out : out.subarray(0, k);
}
