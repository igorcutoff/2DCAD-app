// Part → DXF, following SOLIDWORKS "Save As DXF" from a part:
//  - Faces/Loops/Edges: the loops of the selected planar faces (and selected edges) in the face plane
//  - Annotation views: Front / Top / Right / Back / Bottom / Left / Current, hidden lines removed
// Curves are rebuilt as true LINE / CIRCLE / ARC entities (faceted mesh edges are fitted back to arcs) and
// written as AutoCAD R12 ASCII DXF, the version every laser / plasma / CAM program reads.
import * as THREE from 'three';
import { rayMesh, castAll } from '../geom/mesh.js';

// ---------------- 2D curve rebuilding ----------------
const sub2 = (a, b) => [a[0] - b[0], a[1] - b[1]], len2 = (a) => Math.hypot(a[0], a[1]);
function dropCollinear(P, closed) { // boolean split points that sit on straight runs
  let out = P.slice(); let changed = true;
  while (changed && out.length > (closed ? 3 : 2)) {
    changed = false; const n = out.length;
    for (let i = closed ? 0 : 1; i < (closed ? n : n - 1); i++) {
      const a = out[(i - 1 + n) % n], b = out[i], c = out[(i + 1) % n]; const d = sub2(c, a); const L = len2(d); if (L < 1e-9) continue;
      const dist = Math.abs(d[0] * (b[1] - a[1]) - d[1] * (b[0] - a[0])) / L; const t = ((b[0] - a[0]) * d[0] + (b[1] - a[1]) * d[1]) / (L * L);
      if (dist < 1e-5 * Math.max(1, L) && t > 0 && t < 1) { out.splice(i, 1); changed = true; break; }
    }
  }
  return out;
}
function fitCircle2(P) { // algebraic (Kasa) fit; returns {c, r, dev}
  const n = P.length; if (n < 3) return null; let sx = 0, sy = 0; for (const p of P) { sx += p[0]; sy += p[1]; } const mx = sx / n, my = sy / n;
  let Suu = 0, Svv = 0, Suv = 0, Suuu = 0, Svvv = 0, Suvv = 0, Svuu = 0;
  for (const p of P) { const u = p[0] - mx, v = p[1] - my; Suu += u * u; Svv += v * v; Suv += u * v; Suuu += u * u * u; Svvv += v * v * v; Suvv += u * v * v; Svuu += v * u * u; }
  const det = Suu * Svv - Suv * Suv; if (Math.abs(det) < 1e-18) return null;
  const b1 = (Suuu + Suvv) / 2, b2 = (Svvv + Svuu) / 2; const uc = (b1 * Svv - b2 * Suv) / det, vc = (Suu * b2 - Suv * b1) / det;
  const c = [uc + mx, vc + my]; const r = Math.sqrt(uc * uc + vc * vc + (Suu + Svv) / n); let dev = 0; for (const p of P) dev = Math.max(dev, Math.abs(len2(sub2(p, c)) - r));
  return { c, r, dev };
}
const arcOK = (f, P) => { if (!f || f.r > 1e4 || P.length < 4 || f.dev > Math.min(0.01, Math.max(1e-3, f.r * 2e-3))) return false;
  const ch = len2(sub2(P[P.length - 1], P[0])) / 2; const sag = ch >= f.r ? f.r : f.r - Math.sqrt(f.r * f.r - ch * ch); return sag > Math.max(1e-3, f.dev * 10); }; // a real bulge, not a straight run
/** A projected polyline → [{type:'line'|'arc'|'circle'|'poly', ...}] */
export function curvesFromPolyline(P0, closed, straight = false) {
  let P = dropCollinear(P0.filter((p, i) => i === 0 || len2(sub2(p, P0[i - 1])) > 1e-7), closed);
  if (closed && P.length > 2 && len2(sub2(P[0], P[P.length - 1])) < 1e-7) P.pop();
  if (straight) { const pts = closed ? [...P, P[0]] : P; const out = []; for (let i = 1; i < pts.length; i++) out.push({ type: 'line', a: pts[i - 1], b: pts[i] }); return out; }
  if (closed) { const f = fitCircle2(P); if (P.length >= 8 && arcOK(f, P)) return [{ type: 'circle', c: f.c, r: f.r }]; }
  const out = []; const pts = closed ? [...P, P[0]] : P; let i = 0;
  while (i < pts.length - 1) {
    // grow the longest run from i that fits one arc (≥ 4 points and turning one way)
    let best = i + 1;
    for (let j = i + 3; j < pts.length; j++) { const run = pts.slice(i, j + 1); const f = fitCircle2(run); if (!arcOK(f, run)) break; let s = 0, ok = true; for (let k = 1; k < run.length - 1; k++) { const c = (run[k][0] - run[k - 1][0]) * (run[k + 1][1] - run[k][1]) - (run[k][1] - run[k - 1][1]) * (run[k + 1][0] - run[k][0]); if (Math.abs(c) < 1e-12) { ok = false; break; } if (!s) s = Math.sign(c); else if (Math.sign(c) !== s) { ok = false; break; } } if (!ok) break; best = j; }
    if (best - i >= 3) {
      const run = pts.slice(i, best + 1); const f = fitCircle2(run); const ccw = ((run[1][0] - run[0][0]) * (run[2][1] - run[1][1]) - (run[1][1] - run[0][1]) * (run[2][0] - run[1][0])) > 0;
      const ang = (p) => (Math.atan2(p[1] - f.c[1], p[0] - f.c[0]) * 180) / Math.PI; const a0 = ang(run[0]), a1 = ang(run[run.length - 1]);
      out.push({ type: 'arc', c: f.c, r: f.r, a0: ccw ? a0 : a1, a1: ccw ? a1 : a0, q0: ccw ? run[0] : run[run.length - 1], q1: ccw ? run[run.length - 1] : run[0] });
    } else out.push({ type: 'line', a: pts[i], b: pts[best] });
    i = best;
  }
  return out;
}

// ---------------- exact arcs and closed joints ----------------
/** circle of a cylinder face seen along its axis, refitted on the points that lie on the true surface
 *  (boolean intersection points sit on facet chords, slightly inside, and would shrink the fit) */
function exactCircle(F, T, proj) {
  const seen = new Set(); let P = [];
  for (const t of F.tris) for (let k = 0; k < 3; k++) { const vi = T.tv[t * 3 + k]; if (seen.has(vi)) continue; seen.add(vi); const q = proj(T.verts[vi]); if (!P.some((o) => Math.abs(o[0] - q[0]) < 1e-7 && Math.abs(o[1] - q[1]) < 1e-7)) P.push(q); }
  let f = fitCircle2(P); if (!f) return null;
  for (let it = 0; it < 6; it++) { const tol = Math.max(1e-4, f.r * 1e-5); const Q = P.filter((q) => len2(sub2(q, f.c)) > f.r - tol); if (Q.length < 3 || Q.length === P.length) break; const g = fitCircle2(Q); if (!g) break; P = Q; f = g; }
  return f;
}
/** a polyline on a known circle → one ARC (or CIRCLE) entity through its end vertices */
function arcOnCircle(P, closed, C) {
  if (closed) return { type: 'circle', c: C.c, r: C.r };
  const ang = (p) => Math.atan2(p[1] - C.c[1], p[0] - C.c[0]); let sweep = 0;
  for (let i = 1; i < P.length; i++) { let d = ang(P[i]) - ang(P[i - 1]); if (d > Math.PI) d -= 2 * Math.PI; if (d < -Math.PI) d += 2 * Math.PI; sweep += d; }
  const ccw = sweep > 0; const s = P[0], e = P[P.length - 1];
  if (Math.abs(sweep) > 2 * Math.PI - 0.05 && len2(sub2(s, e)) < Math.max(0.05, C.r * 0.02)) return { type: 'circle', c: C.c, r: C.r }; // a whole hole split at a stray vertex
  const deg = (p) => (ang(p) * 180) / Math.PI;
  return ccw ? { type: 'arc', c: C.c, r: C.r, a0: deg(s), a1: deg(e), q0: s, q1: e } : { type: 'arc', c: C.c, r: C.r, a0: deg(e), a1: deg(s), q0: e, q1: s };
}
/** Make every shared end vertex one exact point: where a line meets an arc it is their true intersection
 *  (the mesh vertex sits on a facet chord), so the DXF outline is a closed chain without gaps or kinks. */
const arcs0 = (list) => list.some((x) => x.e.type === 'arc');
export function closeJoints(ents) {
  // end points closer than 10 µm are one vertex (booleans leave near-duplicates); micro lines between them go
  const TOL = 1e-2; ents = ents.filter((e) => e.type === 'line' ? len2(sub2(e.a, e.b)) > TOL : e.type !== 'arc' || !e.q0 || len2(sub2(e.q0, e.q1)) > TOL || Math.abs(e.a1 - e.a0) > 90); // micro arcs too (three cuts meeting near one point)
  // pieces of one round (a cylinder split by a cut) are fitted apart and differ by microns: give them one circle, so
  // their shared end is a single point and the loop closes
  { const C = ents.filter((e) => e.type === 'arc' || e.type === 'circle'); const used = new Set();
    for (const a of C) { if (used.has(a)) continue; const grp = C.filter((b) => !used.has(b) && len2(sub2(a.c, b.c)) < 1e-3 && Math.abs(a.r - b.r) < 1e-3); if (grp.length < 2) continue;
      const c = [grp.reduce((s, e) => s + e.c[0], 0) / grp.length, grp.reduce((s, e) => s + e.c[1], 0) / grp.length], r = grp.reduce((s, e) => s + e.r, 0) / grp.length;
      for (const e of grp) { used.add(e); e.c = c; e.r = r; } } }
  const ends = new Map(); const grid = new Map(); const gk = (x, y) => `${Math.floor(x / TOL)},${Math.floor(y / TOL)}`;
  const add = (p, e, w) => { if (!p) return; const cx = Math.floor(p[0] / TOL), cy = Math.floor(p[1] / TOL); let J = null;
    for (let dx = -1; dx <= 1 && !J; dx++) for (let dy = -1; dy <= 1 && !J; dy++) { const l = grid.get(`${cx + dx},${cy + dy}`); if (l) J = l.find((j) => len2(sub2(j.v, p)) < TOL) || null; }
    if (!J) { J = { v: p, list: [] }; const k = gk(p[0], p[1]); if (!grid.has(k)) grid.set(k, []); grid.get(k).push(J); ends.set(J, J); } J.list.push({ e, w }); };
  for (const e of ents) { if (e.type === 'line') { add(e.a, e, 'a'); add(e.b, e, 'b'); } else if (e.type === 'arc') { add(e.q0, e, 'a0'); add(e.q1, e, 'a1'); } }
  const setArc = (e, w, p) => { const d = (Math.atan2(p[1] - e.c[1], p[0] - e.c[0]) * 180) / Math.PI; e[w] = d; e[w === 'a0' ? 'q0' : 'q1'] = p; };
  const onCircle = (e, v) => { const d = sub2(v, e.c); const L = len2(d) || 1; return [e.c[0] + (d[0] * e.r) / L, e.c[1] + (d[1] * e.r) / L]; };
  for (const { v, list } of ends.values()) {
    if (list.length !== 2) continue; if (!arcs0(list)) { const [x, y] = list; if (x.e.type === 'line' && y.e.type === 'line') { x.e[x.w] = v; y.e[y.w] = v; } continue; } const arcs = list.filter((x) => x.e.type === 'arc'), lines = list.filter((x) => x.e.type === 'line'); if (!arcs.length) continue;
    let p = null;
    if (arcs.length === 1) {
      const A = arcs[0].e, Ln = lines[0]; const o = Ln.w === 'a' ? Ln.e.b : Ln.e.a; const d0 = sub2(v, o); const L = len2(d0); if (L < 1e-9) continue; const d = [d0[0] / L, d0[1] / L];
      const rad = sub2(v, A.c); const rl = len2(rad) || 1;
      void rl;
      { const f = sub2(o, A.c); const b = f[0] * d[0] + f[1] * d[1], c = f[0] * f[0] + f[1] * f[1] - A.r * A.r; const disc = b * b - c;
        // chords of a faceted arc cross a line away from the true point when the crossing is shallow: take the nearer root
        if (disc >= 0) { const t1 = -b - Math.sqrt(disc), t2 = -b + Math.sqrt(disc); const n1 = Math.abs(t1 - L) < Math.abs(t2 - L); const t = n1 ? t1 : t2, other = n1 ? t2 : t1; if (Math.abs(t - L) < Math.min(A.r * 0.25, Math.abs(other - L) * 0.5)) p = [o[0] + d[0] * t, o[1] + d[1] * t]; } }
      if (!p) p = onCircle(A, v); // the line is tangent to the arc: put its end on the circle
      const lim = Math.max(0.05, A.r * 0.25);
      if (len2(sub2(p, v)) > lim) continue; Ln.e[Ln.w] = p; setArc(A, arcs[0].w, p);
    } else {
      const [A, Bx] = arcs; const a = A.e, b = Bx.e; const dd = sub2(b.c, a.c); const D = len2(dd); let q = null;
      if (D > 1e-9) { const x = (D * D + a.r * a.r - b.r * b.r) / (2 * D); const h2 = a.r * a.r - x * x; if (h2 >= -1e-9) { const h = Math.sqrt(Math.max(0, h2)); const ux = dd[0] / D, uy = dd[1] / D; const m = [a.c[0] + ux * x, a.c[1] + uy * x]; const c1 = [m[0] - uy * h, m[1] + ux * h], c2 = [m[0] + uy * h, m[1] - ux * h]; const d1 = len2(sub2(c1, v)), d2 = len2(sub2(c2, v)); q = d1 < d2 ? c1 : c2; if (Math.min(d1, d2) > Math.min(Math.min(a.r, b.r) * 0.25, Math.max(d1, d2) * 0.5)) q = null; } }
      if (!q) { const pa = onCircle(a, v), pb = onCircle(b, v); q = [(pa[0] + pb[0]) / 2, (pa[1] + pb[1]) / 2]; } // tangent arcs
      setArc(a, A.w, q); setArc(b, Bx.w, q);
    }
  }
  // heal gaps under 0.05 mm between loose ends (an edge piece lost in the mesh), so every loop is closed
  const loose = [...ends.values()].filter((J) => J.list.length === 1); const done = new Set();
  const endOf = (x) => x.e.type === 'line' ? x.e[x.w] : x.e[x.w === 'a0' ? 'q0' : 'q1'];
  for (const J of loose) {
    if (done.has(J)) continue; let best = null, bd = 0.05;
    for (const K of loose) { if (K === J || done.has(K)) continue; const d = len2(sub2(endOf(J.list[0]), endOf(K.list[0]))); if (d < bd) { bd = d; best = K; } }
    if (!best) continue; done.add(J); done.add(best); const x = J.list[0], y = best.list[0]; const px = endOf(x), py = endOf(y);
    if (x.e.type === 'arc' && y.e.type === 'arc') {
      if (len2(sub2(x.e.c, y.e.c)) < 1e-6 && Math.abs(x.e.r - y.e.r) < 1e-6) { const m = onCircle(x.e, [(px[0] + py[0]) / 2, (px[1] + py[1]) / 2]); setArc(x.e, x.w, m); setArc(y.e, y.w, m); }
      else ents.push({ type: 'line', a: px, b: py });
    } else if (x.e.type === 'line') x.e[x.w] = py; else y.e[y.w] = px;
  }
  return ents;
}

// ---------------- frames ----------------
export const VIEW_FRAMES = { // view direction (towards the viewer) and 2D x / y axes, as in SOLIDWORKS standard views
  Front: { n: [0, 0, 1], x: [1, 0, 0], y: [0, 1, 0] }, Back: { n: [0, 0, -1], x: [-1, 0, 0], y: [0, 1, 0] },
  Top: { n: [0, 1, 0], x: [1, 0, 0], y: [0, 0, -1] }, Bottom: { n: [0, -1, 0], x: [1, 0, 0], y: [0, 0, 1] },
  Right: { n: [1, 0, 0], x: [0, 0, -1], y: [0, 1, 0] }, Left: { n: [-1, 0, 0], x: [0, 0, 1], y: [0, 1, 0] },
};
const V = (a) => new THREE.Vector3(...a);
/** a plane frame for a face normal: standard view axes when it matches one, else a stable arbitrary pair */
export function faceFrame(n, point) {
  for (const k in VIEW_FRAMES) { const F = VIEW_FRAMES[k]; if (V(F.n).dot(n) > 0.999999) return { o: point.clone(), n: n.clone(), x: V(F.x), y: V(F.y) }; }
  const x = Math.abs(n.y) < 0.9 ? new THREE.Vector3(0, 1, 0).cross(n).normalize() : new THREE.Vector3(1, 0, 0).cross(n).normalize(); return { o: point.clone(), n: n.clone(), x, y: n.clone().cross(x) };
}
const to2 = (fr, p) => { const d = p.clone().sub(fr.o); return [d.dot(fr.x), d.dot(fr.y)]; };

// ---------------- model edges → exact 2D curves (shared by DXF export and Convert Entities) ----------------
/** items: [{edge, T, faceId}] (faceId: the face being converted, or null for a lone edge); proj: 3D → 2D in the
 *  target plane; n: plane normal. Returns, per item, its curves with the joints between all items closed. */
export function edgeCurves(items, proj, n) {
  const circles = new Map(); // cylinder faces seen along their axis → exact circle
  const circleOf = (T, fid) => { const F = T.faces.get(fid); if (!F || !F.cyl || Math.abs(F.cyl.axis.dot(n)) < 0.999) return null; if (!circles.has(T)) circles.set(T, new Map()); const m = circles.get(T); if (!m.has(fid)) m.set(fid, exactCircle(F, T, proj)); return m.get(fid); };
  const all = [];
  // a mesh crack shows up as an open edge (one side has no face) that ends in the middle of another edge, not at a
  // vertex: it is not a real boundary, and drawn as a line it would tie a hole to the outline and break the regions
  const vtx = []; for (const { edge: e } of items) if (!e.closed && e.pts.length) vtx.push(e.pts[0], e.pts[e.pts.length - 1]);
  const atVertex = (q, e) => vtx.some((v) => v !== e.pts[0] && v !== e.pts[e.pts.length - 1] && v.distanceTo(q) < 1e-3);
  const isOpen = ({ edge: e, T }) => e.faces.some((f) => f == null || f < 0 || !T.faces.has(f));
  const crack = (it) => { const e = it.edge; return !e.closed && e.pts.length > 1 && isOpen(it) && !(atVertex(e.pts[0], e) && atVertex(e.pts[e.pts.length - 1], e)); };
  // open edges that only chain to each other and enclose no area are a folded sliver, not a boundary
  const flat = (pts) => { const P = pts.map(proj); let A = 0, L = 0; for (let i = 0; i < P.length; i++) { const a = P[i], b = P[(i + 1) % P.length]; A += a[0] * b[1] - b[0] * a[1]; L += Math.hypot(b[0] - a[0], b[1] - a[1]); } return Math.abs(A) / 2 < Math.max(1e-3, L * 1e-3); };
  const sliver = new Set(items.filter((it) => it.edge.closed && isOpen(it) && flat(it.edge.pts))); { const open = items.filter((it) => isOpen(it) && !it.edge.closed && it.edge.pts.length > 1); const seen = new Set();
    for (const it of open) { if (seen.has(it)) continue; const comp = [it]; seen.add(it);
      for (let k = 0; k < comp.length; k++) { const ends = [comp[k].edge.pts[0], comp[k].edge.pts.at(-1)]; for (const o of open) if (!seen.has(o) && ends.some((q) => [o.edge.pts[0], o.edge.pts.at(-1)].some((v) => v.distanceTo(q) < 1e-3))) { seen.add(o); comp.push(o); } }
      const rest = comp.slice(); let cur = rest.shift(); let pts = cur.edge.pts.slice();
      while (rest.length) { const last = pts.at(-1); const i = rest.findIndex((o) => o.edge.pts[0].distanceTo(last) < 1e-3 || o.edge.pts.at(-1).distanceTo(last) < 1e-3); if (i < 0) break; const o = rest.splice(i, 1)[0]; const q = o.edge.pts[0].distanceTo(last) < 1e-3 ? o.edge.pts : o.edge.pts.slice().reverse(); pts = pts.concat(q.slice(1)); }
      if (rest.length || pts[0].distanceTo(pts.at(-1)) > 1e-3) continue; // not a closed loop of open edges only
      const touchesReal = comp.some((c) => [c.edge.pts[0], c.edge.pts.at(-1)].some((q) => items.some((o) => !isOpen(o) && !o.edge.closed && o.edge.pts.length && [o.edge.pts[0], o.edge.pts.at(-1)].some((v) => v.distanceTo(q) < 1e-3))));
      if (!touchesReal && flat(pts)) for (const c of comp) sliver.add(c); } }
  items.forEach((it, src) => {
    const { edge: e, T, faceId } = it; if (crack(it) || sliver.has(it)) return;
    const P = e.pts.map(proj); let out = null;
    // an edge on a cylinder seen along its axis is an arc of that cylinder, however few facets it spans
    if (T) for (const fid of e.faces) { if (fid === faceId) continue; const C = circleOf(T, fid); if (C && P.every((q) => Math.abs(len2(sub2(q, C.c)) - C.r) < Math.max(0.01, C.r * 0.02))) { out = [arcOnCircle(P, e.closed, C)]; break; } }
    // between two flat faces the edge is straight: lines only, never a fitted arc
    const flat = T && e.faces.every((fid) => T.faces.get(fid)?.planar);
    if (!out) out = curvesFromPolyline(P, e.closed, flat);
    for (const c of out) { c.src = src; all.push(c); }
  });
  const kept = closeJoints(all); const per = items.map(() => []); for (const c of kept) per[c.src ?? 0].push(c); return per;
}

// ---------------- Faces / Loops / Edges ----------------
/** refs: [{face, T} | {edge, T}] from the model; returns { entities, frame } in the first face's plane */
export function facesToEntities(items) {
  const faceItems = items.filter((i) => i.face), edgeItems = items.filter((i) => i.edge);
  let fr = null;
  if (faceItems.length) { const F = faceItems[0].face; fr = faceFrame(F.normal.clone().normalize(), new THREE.Vector3()); }
  else if (edgeItems.length) { // plane through the selected edges
    const P = edgeItems.flatMap((i) => i.edge.pts); const c = P.reduce((s, p) => s.add(p), new THREE.Vector3()).divideScalar(P.length); let n = new THREE.Vector3();
    for (let i = 1; i < P.length - 1; i++) n.add(P[i].clone().sub(c).cross(P[i + 1].clone().sub(c))); if (n.lengthSq() < 1e-12) n.set(0, 0, 1); n.normalize(); if (n.z < 0 || (n.z === 0 && n.y < 0)) n.negate(); fr = faceFrame(n, new THREE.Vector3());
  } else return { entities: [], frame: null };
  const seen = new Set(); const ents = [];
  const list = [];
  for (const { face, T } of faceItems) { if (!face.planar) continue; for (const e of T.edges) if (e.faces.includes(face.id)) list.push({ edge: e, T, faceId: face.id }); }
  for (const { edge, T } of edgeItems) list.push({ edge, T, faceId: null });
  const proj = (p) => to2(fr, p); const per = edgeCurves(list, proj, fr.n); for (const l of per) ents.push(...l);
  void seen;
  return { entities: ents, frame: fr };
}

// ---------------- Annotation views (hidden lines removed) ----------------
function viewFrameFromQuat(q) { return { n: new THREE.Vector3(0, 0, 1).applyQuaternion(q), x: new THREE.Vector3(1, 0, 0).applyQuaternion(q), y: new THREE.Vector3(0, 1, 0).applyQuaternion(q) }; }
/** visible model edges + silhouettes seen along a view; bodies: [{geom}], topos: [T] */
export function viewToEntities(bodies, topos, view) {
  const F = view.frame ? { n: V(view.frame.n), x: V(view.frame.x), y: V(view.frame.y) } : view.quat ? viewFrameFromQuat(view.quat) : { n: V(VIEW_FRAMES[view.name].n), x: V(VIEW_FRAMES[view.name].x), y: V(VIEW_FRAMES[view.name].y) };
  const fr = { o: new THREE.Vector3(), ...F }; const meshes = bodies.map((b) => rayMesh(b.geom));
  const box = new THREE.Box3(); for (const b of bodies) { b.geom.computeBoundingBox(); box.union(b.geom.boundingBox); } const far = box.getSize(new THREE.Vector3()).length() * 2 + 10; const tol = Math.max(1e-3, far * 2e-5);
  const dir = F.n.clone().negate();
  const visible = (p) => { const o = p.clone().addScaledVector(F.n, far); const h = castAll(meshes, o, dir); return !h.length || h[0].distance > far - tol * 20; };
  const polys = []; // visible runs in 3D
  const addRun = (pts) => {
    let run = [];
    for (let i = 0; i < pts.length; i++) {
      if (i > 0) { const a = pts[i - 1], b = pts[i]; const L = a.distanceTo(b); const k = Math.min(16, Math.max(1, Math.ceil(L / (far / 300)))); for (let s = 1; s < k; s++) { const q = a.clone().lerp(b, s / k); if (visible(q)) run.push(q); else { if (run.length > 1) polys.push(run); run = []; } } }
      const p = pts[i]; if (visible(p)) run.push(p); else { if (run.length > 1) polys.push(run); run = []; }
    }
    if (run.length > 1) polys.push(run);
  };
  const ents = [];
  topos.forEach((T) => {
    for (const e of T.edges) {
      // skip edges between tangent faces seen edge-on? keep all real edges; skip edges that are perpendicular to the view and collapse to a point
      const P = e.closed ? [...e.pts, e.pts[0]] : e.pts; addRun(P);
    }
    // silhouettes of curved faces
    const segs = []; for (const s of T.smooth) { if (T.faces.get(s.fid)?.planar) continue; const a = s.n1.dot(F.n), b = s.n2.dot(F.n); if (a * b < 0 && Math.max(Math.abs(a), Math.abs(b)) > 0.02) segs.push([T.verts[s.a], T.verts[s.b]]); }
    for (const [a, b] of segs) addRun([a, b]);
  });
  // nearest edges first; an edge lying entirely on top of one already kept (a back edge behind the outline) is dropped
  const depth = (run) => run.reduce((sum, p) => sum + p.dot(F.n), 0) / run.length; polys.sort((a, b) => depth(b) - depth(a));
  const cell = Math.max(1e-3, far / 2000), dupTol = Math.max(1e-3, far * 1e-5); const grid = new Map(); const gk = (x, y) => `${Math.floor(x / cell)},${Math.floor(y / cell)}`;
  const dense = (P) => { const out = []; for (let i = 0; i < P.length; i++) { if (i) { const a = P[i - 1], b = P[i]; const k = Math.ceil(len2(sub2(b, a)) / (cell * 0.5)); for (let s = 1; s < k; s++) out.push([a[0] + ((b[0] - a[0]) * s) / k, a[1] + ((b[1] - a[1]) * s) / k]); } out.push(P[i]); } return out; };
  const covered = (q) => { const cx = Math.floor(q[0] / cell), cy = Math.floor(q[1] / cell); for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) { const l = grid.get(`${cx + dx},${cy + dy}`); if (l) for (const r of l) if (Math.abs(r[0] - q[0]) < dupTol * 50 && Math.abs(r[1] - q[1]) < dupTol * 50 && len2(sub2(r, q)) < cell * 0.6) return true; } return false; };
  for (const run of polys) {
    const P = run.map((p) => to2(fr, p)); let L = 0; for (let i = 1; i < P.length; i++) L += len2(sub2(P[i], P[i - 1])); if (L < 1e-6) continue; // edges seen end-on
    const D = dense(P); if (D.every(covered)) continue; for (const q of D) { const k = gk(q[0], q[1]); let l = grid.get(k); if (!l) grid.set(k, (l = [])); l.push(q); }
    const closed = len2(sub2(P[0], P[P.length - 1])) < 1e-6; ents.push(...curvesFromPolyline(closed ? P.slice(0, -1) : P, closed));
  }
  return closeJoints(mergeDuplicates(ents));
}
function mergeDuplicates(ents) { // coincident projected lines (e.g. front and back edges in a side view)
  const key = (e) => e.type === 'line' ? [e.a, e.b].map((p) => p.map((v) => v.toFixed(4)).join(',')).sort().join('|') : e.type === 'circle' ? `c${e.c.map((v) => v.toFixed(4))}${e.r.toFixed(4)}` : `a${e.c.map((v) => v.toFixed(4))}${e.r.toFixed(4)}${e.a0.toFixed(2)}${e.a1.toFixed(2)}`;
  const seen = new Set(); return ents.filter((e) => { const k = key(e); if (seen.has(k)) return false; seen.add(k); return true; });
}

// ---------------- transforms used by the Clean-up window ----------------
export function transformEntities(ents, m) { // m: (p) => p'; mirror flag flips arc direction
  const flip = m.mirror; const ap = (a, c) => { const p = m([c[0] + Math.cos((a * Math.PI) / 180), c[1] + Math.sin((a * Math.PI) / 180)]); const cc = m(c); return (Math.atan2(p[1] - cc[1], p[0] - cc[0]) * 180) / Math.PI; };
  return ents.map((e) => e.type === 'line' ? { ...e, a: m(e.a), b: m(e.b) } : e.type === 'circle' ? { ...e, c: m(e.c) } : e.type === 'arc' ? { ...e, c: m(e.c), a0: flip ? ap(e.a1, e.c) : ap(e.a0, e.c), a1: flip ? ap(e.a0, e.c) : ap(e.a1, e.c) } : { ...e, pts: e.pts.map(m) });
}
export function extents(ents) {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity; const add = (p) => { x0 = Math.min(x0, p[0]); y0 = Math.min(y0, p[1]); x1 = Math.max(x1, p[0]); y1 = Math.max(y1, p[1]); };
  for (const e of ents) { if (e.type === 'line') { add(e.a); add(e.b); } else if (e.type === 'circle' || e.type === 'arc') { add([e.c[0] - e.r, e.c[1] - e.r]); add([e.c[0] + e.r, e.c[1] + e.r]); } else e.pts.forEach(add); }
  return isFinite(x0) ? { x0, y0, x1, y1 } : { x0: 0, y0: 0, x1: 1, y1: 1 };
}

// ---------------- DXF R12 writer ----------------
/** entities in mm → DXF text. opts: { unit: 'Millimeters'|'Inches', layer, layers: [{name, ltype: 'CONTINUOUS'|'DASHED', color}] }.
 *  An entity's own `layer` picks one of opts.layers; {type:'text', p, h, s} writes a TEXT. */
export function writeDXF(ents, opts = {}) {
  const s = opts.unit === 'Inches' ? 1 / 25.4 : 1; const layer = opts.layer || '0'; const n = (v) => (Math.abs(v) < 1e-12 ? 0 : +v.toFixed(8)).toString();
  const L = []; const g = (code, v) => L.push(String(code), String(v));
  const layers = opts.layers?.length ? opts.layers : [{ name: layer, ltype: 'CONTINUOUS', color: 7 }]; const dashed = layers.some((l) => l.ltype === 'DASHED');
  const E = extents(ents.filter((e) => e.type !== 'text'));
  g(0, 'SECTION'); g(2, 'HEADER'); g(9, '$ACADVER'); g(1, 'AC1009'); g(9, '$INSBASE'); g(10, 0); g(20, 0); g(30, 0);
  g(9, '$EXTMIN'); g(10, n(E.x0 * s)); g(20, n(E.y0 * s)); g(30, 0); g(9, '$EXTMAX'); g(10, n(E.x1 * s)); g(20, n(E.y1 * s)); g(30, 0); g(9, '$MEASUREMENT'); g(70, opts.unit === 'Inches' ? 0 : 1); g(0, 'ENDSEC');
  g(0, 'SECTION'); g(2, 'TABLES');
  g(0, 'TABLE'); g(2, 'LTYPE'); g(70, dashed ? 2 : 1); g(0, 'LTYPE'); g(2, 'CONTINUOUS'); g(70, 0); g(3, 'Solid line'); g(72, 65); g(73, 0); g(40, 0);
  if (dashed) { const d = 3 * s, gp = 1.5 * s; g(0, 'LTYPE'); g(2, 'DASHED'); g(70, 0); g(3, 'Dashed __ __ __'); g(72, 65); g(73, 2); g(40, n(d + gp)); g(49, n(d)); g(49, n(-gp)); }
  g(0, 'ENDTAB');
  g(0, 'TABLE'); g(2, 'LAYER'); g(70, layers.length); for (const l of layers) { g(0, 'LAYER'); g(2, l.name); g(70, 0); g(62, l.color ?? 7); g(6, l.ltype || 'CONTINUOUS'); } g(0, 'ENDTAB');
  g(0, 'ENDSEC');
  g(0, 'SECTION'); g(2, 'ENTITIES');
  for (const e of ents) {
    const la = e.layer && layers.some((l) => l.name === e.layer) ? e.layer : layers[0].name;
    if (e.type === 'line') { g(0, 'LINE'); g(8, la); g(10, n(e.a[0] * s)); g(20, n(e.a[1] * s)); g(30, 0); g(11, n(e.b[0] * s)); g(21, n(e.b[1] * s)); g(31, 0); }
    else if (e.type === 'circle') { g(0, 'CIRCLE'); g(8, la); g(10, n(e.c[0] * s)); g(20, n(e.c[1] * s)); g(30, 0); g(40, n(e.r * s)); }
    else if (e.type === 'arc') { g(0, 'ARC'); g(8, la); g(10, n(e.c[0] * s)); g(20, n(e.c[1] * s)); g(30, 0); g(40, n(e.r * s)); g(50, n(((e.a0 % 360) + 360) % 360)); g(51, n(((e.a1 % 360) + 360) % 360)); }
    else if (e.type === 'poly') { g(0, 'POLYLINE'); g(8, la); g(66, 1); g(10, 0); g(20, 0); g(30, 0); g(70, e.closed ? 1 : 0); for (const p of e.pts) { g(0, 'VERTEX'); g(8, la); g(10, n(p[0] * s)); g(20, n(p[1] * s)); g(30, 0); } g(0, 'SEQEND'); g(8, la); }
    else if (e.type === 'text' && e.s) { const t = String(e.s).replace(/[\r\n]+/g, ' ').replace(/Ø/g, '%%c').replace(/±/g, '%%p').replace(/°/g, '%%d'); g(0, 'TEXT'); g(8, la); g(10, n(e.p[0] * s)); g(20, n(e.p[1] * s)); g(30, 0); g(40, n(e.h * s)); g(1, t); if (e.rot) g(50, n(e.rot)); if (e.anchor === 'middle') { g(72, 1); g(11, n(e.p[0] * s)); g(21, n(e.p[1] * s)); g(31, 0); } }
    else if (e.type === 'solid') { const q = e.pts; const P4 = [q[0], q[1], q[2], q[2]]; g(0, 'SOLID'); g(8, la); P4.forEach((p, i) => { g(10 + i, n(p[0] * s)); g(20 + i, n(p[1] * s)); g(30 + i, 0); }); }
  }
  g(0, 'ENDSEC'); g(0, 'EOF');
  return L.join('\r\n') + '\r\n';
}
