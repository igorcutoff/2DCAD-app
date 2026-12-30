// Part document: ordered feature history, deterministic rebuild, reference resolution, undo.
import { applyParams } from './params.js';
import * as THREE from 'three';
import { Frame, STD_PLANES } from '../util/math.js';
import { Sketch } from '../sketch/sketch.js';
import { registerPictures } from '../sketch/pictures.js';
import { csg, isEmpty, boxesOverlap, topology, faceFeature, bboxOf } from '../geom/mesh.js';
import { FEATURES, STAND_INS } from './features.js';
import { kernel, brepOf, booleanExact, meshExact, volumeOf, exactRefs, touchesExact, kernelGen, keptThrough, kernelMB, planeOfFace, facesRenamed, nativeOn, nativeMemory, buildingStep, coarseFor } from '../geom/kernel.js';

export const STD_PLANE_NAMES = { front: 'Front Plane', top: 'Top Plane', right: 'Right Plane' };

export class BuildCtx {
  constructor(doc) {
    this.doc = doc; this.bodies = []; this.planes = new Map(); this.axes = new Map(); this.points = new Map(); this.csys = new Map();
    this.sketches = new Map(); this.curves = new Map(); this.threads = new Map(); /* cosmetic threads by feature uid: [record] (features.js threadRecord) */ this.knurls = new Map(); /* cosmetic knurls by feature uid: [record] (features.js cosKnurl) */ this.tools = new Map(); this.errors = new Map(); this.warnings = new Map(); this.notes = new Map(); /* what a feature did, said in its panel only (the STL tab) */ this.featBodies = new Map();
    for (const k of ['front', 'top', 'right']) this.planes.set(k, { id: k, name: STD_PLANE_NAMES[k], frame: STD_PLANES[k](), std: true });
  }
  topo(b) { const T = b.topo || (b.topo = exactTopo(b.geom, topology(b.geom))); /* the lines between the faces of one fillet or chamfer (where it turns a corner) are drawn, as in every CAD: only joints between one feature's spline walls stay hidden. Done on a cached topology too: the view may have made it first */
    const blend = new Set([...(this.blends || []), ...(this.doc?.features || []).filter((f) => f.type === 'fillet' || f.type === 'chamfer').map((f) => f.uid)]); if (blend.size) for (const e of T.edges) if (e.smooth && blend.has(faceFeature(e.faces[0]))) delete e.smooth;
    return T; }
  clone() {
    const c = new BuildCtx(this.doc); c.bodies = this.bodies.map((b) => ({ ...b })); for (const k of ['planes', 'axes', 'points', 'csys', 'sketches', 'curves', 'threads', 'knurls', 'tools', 'errors', 'warnings', 'notes', 'featBodies']) c[k] = new Map(this[k]); if (this.blends) c.blends = new Set(this.blends); return c;
  }
  /** Warns on each body that never met the part, once the build is done: one joined by a later feature is no fault (T15-5, T15-14). */
  warnLoose() { if (this.bodies.length > 1) for (const b of this.bodies) if (b.loose && !this.errors.has(b.uid)) this.warnings.set(b.uid, `${b.name} does not touch the part, so it is a separate body. Check its direction and depth.`); }
  /** A flat face by its reference, as { body, face: { planar, normal, d, point, id } }, read from the exact solid when the body has
   *  not been meshed for faces yet (performance plan 1.3.7: a sketch on a face meshed the whole part just to find its plane); else faceRef. */
  planeRef(ref) {
    const slow = () => this.faceRef(ref);
    if (!ref || ref.fid == null) return slow();
    for (const b of this.bodies) { /* in findFace's order: a body already meshed for faces answers from its topology, the others from their exact solid */
      if (b.topo) { const F = b.topo.faces.get(ref.fid); if (F) return { body: b, face: F, T: this.topo(b) }; continue; }
      const X = brepOf(b.geom); if (!X) return slow();
      let P; try { P = planeOfFace(X, ref.fid); } catch { return slow(); } if (!P) continue; if (!P.planar) return slow();
      const R = { body: b, face: { id: ref.fid, planar: true, normal: P.normal, d: P.d, point: P.point } };
      if (globalThis.__checkPlaneRef) { const S = slow(); const ok = S && S.face.planar && S.body === b && S.face.normal.dot(P.normal) > 1 - 1e-9 && Math.abs(S.face.normal.dot(S.face.point) - P.d) < 1e-6; globalThis.__checkPlaneRef(ok, { fid: ref.fid, exact: P, mesh: S && { n: S.face.normal, d: S.face.d, planar: S.face.planar } }); }
      return R; }
    return slow();
  }
  findFace(fid) {
    for (const b of this.bodies) { const T = this.topo(b); const F = T.faces.get(fid); if (F) return { body: b, face: F, T }; }
    return null;
  }
  bbox() { const box = new THREE.Box3(); for (const b of this.bodies) box.union(bboxOf(b.geom)); for (const s of this.sketches.values()) { if (!s.bbox) continue; box.union(s.bbox); } if (box.isEmpty()) box.set(new THREE.Vector3(-50, -50, -50), new THREE.Vector3(50, 50, 50)); return box; }
  bigSize() { const b = this.bbox(); return Math.max(100, b.getSize(new THREE.Vector3()).length() * 3); }

  // ---------- reference resolution ----------
  resolvePlane(ref) {
    if (!ref) return null;
    if (ref.t === 'plane') { const P = this.planes.get(ref.id); if (!P) throw new Error('Missing reference plane'); return P.frame.clone(); }
    if (ref.t === 'face') {
      const R = this.planeRef(ref); if (!R) throw new Error('Missing face reference'); const F = R.face; if (!F.planar) throw new Error('The selected face is not planar');
      const o = new THREE.Vector3(); const n = F.normal.clone(); const d = F.d; const origin = o.clone().addScaledVector(n, d - n.dot(o));
      return Frame.fromPointNormal(origin, n);
    }
    if (ref.t === 'sketch') { const S = this.sketches.get(ref.id); return S ? S.frame.clone() : null; }
    return null;
  }
  faceRef(ref) { // persistent face lookup: exact id, otherwise nearest face of same feature
    const r = this.findFace(ref.fid); if (r) return r;
    if (ref.p) { const p = new THREE.Vector3(...ref.p); let best = null; for (const b of this.bodies) { const T = this.topo(b); for (const F of T.faces.values()) { if (faceFeature(F.id) !== faceFeature(ref.fid)) continue; const d = F.centroid.distanceTo(p); if (!best || d < best.d) best = { body: b, face: F, T, d }; } } return best; }
    return null;
  }
  resolveEdge(ref) {
    const p = ref.p ? new THREE.Vector3(...ref.p) : null; let best = null;
    for (const b of this.bodies) {
      const T = this.topo(b);
      for (const e of T.edges) {
        const same = e.faces[0] === ref.f[0] && e.faces[1] === ref.f[1]; if (!same) continue;
        const d = p ? Math.min(...e.pts.map((q) => q.distanceTo(p))) : 0; if (!best || d < best.d) best = { edge: e, body: b, T, d };
      }
    }
    if (!best && p) { // fallback: nearest edge to the stored point
      for (const b of this.bodies) { const T = this.topo(b); for (const e of T.edges) { const d = Math.min(...e.pts.map((q) => q.distanceTo(p))); if (d < 1e-3 && (!best || d < best.d)) best = { edge: e, body: b, T, d }; } }
    }
    return best;
  }
  resolvePoint(ref) {
    if (!ref) return null;
    if (ref.t === 'vertex') return new THREE.Vector3(...ref.p);
    if (ref.t === 'origin') return new THREE.Vector3();
    if (ref.t === 'point') { const P = this.points.get(ref.id); return P ? P.p.clone() : null; }
    if (ref.t === 'skpt') { const S = this.sketches.get(ref.id); if (!S) return null; return S.frame.to3(S.sk.xy(ref.e)); }
    if (ref.t === 'edge') { const E = this.resolveEdge(ref); if (E && E.edge.circle) return E.edge.circle.center.clone(); return ref.p ? new THREE.Vector3(...ref.p) : null; }
    if (ref.t === 'skent') { const S = this.sketches.get(ref.id); const e = S?.sk.get(ref.e); if (e && (e.type === 'circle' || e.type === 'arc')) return S.frame.to3(S.sk.xy(e.c)); return null; }
    return null;
  }
  resolveAxis(ref) { // -> {p, d}
    if (!ref) return null;
    if (ref.t === 'axis') { const A = this.axes.get(ref.id); return A ? { p: A.p.clone(), d: A.d.clone() } : null; }
    if (ref.t === 'edge') { const E = this.resolveEdge(ref); if (!E) return null; const e = E.edge; if (e.circle) return { p: e.circle.center.clone(), d: e.circle.normal.clone() }; const a = e.pts[0], b = e.pts[e.pts.length - 1]; return { p: a.clone(), d: b.clone().sub(a).normalize() }; }
    if (ref.t === 'skent') { const S = this.sketches.get(ref.id); if (!S) return null; const e = S.sk.get(ref.e); if (!e) return null; if (e.type === 'line') { const a = S.frame.to3(S.sk.xy(e.p1)), b = S.frame.to3(S.sk.xy(e.p2)); return { p: a, d: b.sub(a).normalize() }; } if (e.type === 'circle' || e.type === 'arc') return { p: S.frame.to3(S.sk.xy(e.c)), d: S.frame.n.clone() }; return null; }
    if (ref.t === 'face') { const R = this.faceRef(ref); if (!R) return null; if (R.face.cyl) return { p: R.face.cyl.center.clone(), d: R.face.cyl.axis.clone() }; if (R.face.planar) return { p: R.face.centroid.clone(), d: R.face.normal.clone() }; return null; }
    if (ref.t === 'plane') { const f = this.resolvePlane(ref); return { p: f.o.clone(), d: f.n.clone() }; }
    return null;
  }
  resolveDir(ref) { const a = this.resolveAxis(ref); return a ? a.d : null; }
  resolveCurve(ref) { // -> {pts:[Vector3], closed}
    if (!ref) return null;
    if (ref.t === 'curve') { const C = this.curves.get(ref.id); return C ? { pts: C.pts.map((p) => p.clone()), closed: C.closed } : null; }
    if (ref.t === 'edge') { const E = this.resolveEdge(ref); return E ? { pts: E.edge.pts.map((p) => p.clone()), closed: E.edge.closed } : null; }
    if (ref.t === 'sketch' || ref.t === 'skent') {
      const S = this.sketches.get(ref.id); if (!S) return null;
      if (S.is3d) { const C = S.chains(); if (C.length > 1) S.pts3d(); /* says how many pieces */ return C[0] ? { pts: C[0].pts.map((q) => q.clone()), closed: C[0].closed, is3d: true } : null; }
      const chains = this.doc.computeChains(S.sk, ref.t === 'skent' ? chainOf(S.sk, ref.e) : null); if (!chains.length) return null;
      const c = chains[0]; return { pts: c.pts.map((q) => S.frame.to3(q)), closed: c.closed, S, ents: c.ents, start2: c.pts[0] };
    }
    return null;
  }

  // ---------- body operations ----------
  addBoss(geom, merge, uid, name) {
    if (isEmpty(geom)) throw new Error('The feature produced no geometry');
    if (!merge) { this.bodies.push({ id: `${uid}-${this.bodies.length}`, geom, name, uid }); return; }
    let hits = this.bodies.filter((b) => boxesOverlap(b.geom, geom));
    /* boxes can overlap while the solids do not touch (a boss extruded the wrong way, beside the part): join only the bodies it really meets (Test 15, T15-5) */
    const T0 = brepOf(geom); if (T0 && hits.length) hits = hits.filter((h) => { const H = brepOf(h.geom); return !H || touchesExact(H, T0); });
    if (!hits.length) { this.bodies.push({ id: `${uid}`, geom, name, uid, loose: this.bodies.length > 0 }); return; } /* warned only if it is still apart when the part is built: a later feature often joins it (the intake manifold's throttle flanges and their runners, T15-14) */
    let g = geom; let X = brepOf(geom) && hits.every((h) => brepOf(h.geom)) ? brepOf(geom) : null; /* all exact: join them exactly */
    if (X) { const X0 = X, tries = [() => X0, ...(geom.userData?.retryExact || [])]; X = null; /* the feature's other exact profiles, when the first one fails */
      for (let i = 0; i < tries.length && !X; i++) { try { let Y = tries[i](); for (const h of hits) Y = booleanExact(brepOf(h.geom), Y, 'union'); g = meshExact(Y); X = Y; } catch (e) { console.warn(i + 1 < tries.length ? `exact join failed, trying profile ${i + 2} of ${tries.length}` : 'exact join failed, using the mesh', e); } } }
    if (!X) for (const h of hits) g = csg(h.geom, g, 'union');
    joinFlushFaces(g, uid); const keep = hits[0]; delete keep.loose; this.bodies = this.bodies.filter((b) => !hits.includes(b) || b === keep); keep.geom = g; keep.topo = null;
  }
  cut(tool0, scope) { /* returns whether it took anything away (a tool that only touches the part does not) */
    let any = false, took = false, own = null; const O = tool0.userData?.others; /* past an STL face the tool goes a hair further, but only for the bodies with that face (features.js pastMeshFace) */
    for (const b of [...this.bodies]) {
      if (scope && !scope.includes(b.id)) continue;
      const tool = O && !O.hit.has(b.id) ? (own ||= O.make()) : tool0;
      if (!boxesOverlap(b.geom, tool)) continue;
      let g = null; any = true; const A = brepOf(b.geom), T = brepOf(tool);
      if (A && T) { const tries = [() => T, ...(tool.userData?.retryExact || [])]; let gone = false; /* the feature's other exact profiles, when the first one fails */
        for (let i = 0; i < tries.length && !g && !gone; i++) { try { const X = booleanExact(A, tries[i](), 'subtract', tool.userData?.fuzzy || 0); /* a thread's helical tool needs a little fuzz to cut at all */ if (volumeOf(X) < 1e-9) gone = true; else { if (X.faces.length !== A.faces.length || volumeOf(A) - volumeOf(X) > 1e-4) took = true; g = meshExact(X); } } catch (e) { console.warn(i + 1 < tries.length ? `exact cut failed, trying profile ${i + 2} of ${tries.length}` : 'exact cut failed, using the mesh', e); } }
        if (gone) { took = true; this.bodies = this.bodies.filter((x) => x !== b); continue; } }
      else globalThis.cad2dLog?.(`cut ${b.id}: on the mesh (body exact: ${!!A}, tool exact: ${!!T})`);
      if (!g) { g = csg(b.geom, tool, 'subtract'); took = true; }
      if (isEmpty(g)) this.bodies = this.bodies.filter((x) => x !== b); else { b.geom = g; b.topo = null; }
    }
    if (!any) throw new Error('The cut does not intersect the model');
    return took;
  }
  replaceBody(b, g) { b.geom = g; b.topo = null; }
}

/** The mesh's view of a body (faces, edges, corners), with corners and flat faces put exactly where the exact body has them: sketches drawn on or snapped to the part then sit exactly flush with it, so a join leaves no sliver and no seam line. */
/** A body built elsewhere (plan 2.B, doc/pack.js) has no exact solid here, only its flat faces' exact planes and its corners: exactTopo uses those. */
const packedRefs = new WeakMap();
export function setPackedRefs(g, R) { packedRefs.set(g, R); }
function exactTopo(g, T) {
  let R = packedRefs.get(g); if (!R) { const B = brepOf(g); if (!B) return T; try { R = exactRefs(B); } catch { return T; } }
  const V = T.verts, tol = 1e-4; const at = new Map(V.map((v, i) => [`${v.x},${v.y},${v.z}`, i])); const vIdx = T.vertices.map((v) => at.get(`${v.x},${v.y},${v.z}`));
  const exact = new Map(); for (const F of T.faces.values()) { const P = F.planar && R.planes.get(F.id); if (!P) continue; const n = P.n.clone(); if (n.dot(F.normal) < 0) n.negate(); if (n.dot(F.normal) < 0.9999) continue; exact.set(F, { o: P.o, n }); }
  for (let pass = 0; pass < 3; pass++) for (const [F, P] of exact) for (const t of F.tris) for (let k = 0; k < 3; k++) { const v = V[T.tv[t * 3 + k]]; const d = P.n.dot(v) - P.n.dot(P.o); if (Math.abs(d) < tol) v.addScaledVector(P.n, -d); } /* each point on a flat face goes onto its exact plane; a point on two or three faces ends on their edge or corner */
  const cell = 1e-3, grid = new Map(), key = (x, y, z) => `${x},${y},${z}`; for (const p of R.pts) { const k = key(Math.floor(p.x / cell), Math.floor(p.y / cell), Math.floor(p.z / cell)); if (!grid.has(k)) grid.set(k, []); grid.get(k).push(p); }
  for (const v of V) { const cx = Math.floor(v.x / cell), cy = Math.floor(v.y / cell), cz = Math.floor(v.z / cell); let best = null, bd = tol; for (let i = -1; i <= 1; i++) for (let j = -1; j <= 1; j++) for (let k = -1; k <= 1; k++) for (const p of grid.get(key(cx + i, cy + j, cz + k)) || []) { const d = p.distanceTo(v); if (d < bd) { bd = d; best = p; } } if (best) v.copy(best); } /* the exact corners themselves */
  for (const e of T.edges) if (e.ids) e.pts = e.ids.map((i) => V[i].clone()); T.vertices = T.vertices.map((v, k) => (vIdx[k] != null ? V[vIdx[k]].clone() : v));
  for (const [F, P] of exact) { F.normal = P.n.clone(); F.point = P.o.clone(); F.d = P.n.dot(P.o); }
  return T;
}

/**
 * A face of a new boss that lies flush on a face of the body it joined becomes part of that face: one face to see and
 * pick, with no line between them, as in SOLIDWORKS. A tab sketched on a part is often a millionth of a millimetre
 * off its face (the display mesh and the sketch solver both round), too little to see but enough for the exact
 * kernel to keep the two faces apart; joining them there instead upsets later fillets next to faces with many holes,
 * so the exact solid keeps both pieces and only the name is shared.
 */
function joinFlushFaces(g, uid) {
  const B0 = brepOf(g); if (B0) { /* performance plan 1.3.6: the exact planes say first whether any new flat face can be flush with an old one; if none, the part is not meshed for this */
    let R; try { R = exactRefs(B0); } catch { R = null; }
    if (R) { const mine = [], old = []; for (const [id, P] of R.planes) (faceFeature(id) === uid ? mine : old).push(P);
      const flush = mine.some((N) => old.some((O) => Math.abs(N.n.dot(O.n)) >= 1 - 1e-9 && Math.abs(N.n.dot(N.o) - N.n.dot(O.o)) <= 1e-3)); if (!flush) return; } }
  let T; try { T = topology(g); } catch { return; } const f = g.attributes.faceId.array, tv = T.tv;
  const flat = [...T.faces.values()].filter((F) => F.planar); const pts = (tris) => { const s = new Set(); for (const t of tris) for (let k = 0; k < 3; k++) s.add(tv[t * 3 + k]); return s; };
  const olds = flat.filter((F) => faceFeature(F.id) !== uid).map((F) => ({ F, P: null }));
  /* one name can cover several separate pieces (every circle of a sketch shares its end cap's name), each lying on a different face: each piece is handled on its own */
  const pieces = (tris) => { const up = new Map(); const find = (v) => { while (up.has(v) && up.get(v) !== v) v = up.get(v); return v; }; for (const t of tris) { const a = find(tv[t * 3]); for (let k = 1; k < 3; k++) { const b = find(tv[t * 3 + k]); if (a !== b) up.set(b, a); } } const by = new Map(); for (const t of tris) { const r = find(tv[t * 3]); if (!by.has(r)) by.set(r, []); by.get(r).push(t); } return [...by.values()]; };
  const touches = (mine, O) => { O.P ||= pts(O.F.tris); for (const v of mine) if (O.P.has(v)) return true; const tri = new THREE.Triangle(), q = new THREE.Vector3(); for (const v of mine) { const p = T.verts[v]; for (const t of O.F.tris) { tri.set(T.verts[tv[t * 3]], T.verts[tv[t * 3 + 1]], T.verts[tv[t * 3 + 2]]); if (tri.closestPointToPoint(p, q).distanceTo(p) < 1e-4) return true; } } return false; }; /* a corner of the piece lies on the old face (it can land partway along its edge) */
  const whole = new Map(); let any = false;
  for (const N of flat) {
    if (faceFeature(N.id) !== uid) continue; /* only the new boss's faces join older ones */
    const near = olds.filter((O) => N.normal.dot(O.F.normal) >= 1 - 1e-9 && Math.abs(N.normal.dot(O.F.point) - N.normal.dot(N.point)) <= 5e-4); if (!near.length) continue; /* within half a micrometre: the mesh join nudges by 0.0002 mm */
    const got = new Set(); let all = true;
    for (const tris of pieces(N.tris)) { const mine = pts(tris); const O = near.find((x) => touches(mine, x)); if (!O) { all = false; continue; } for (const t of tris) for (let k = 0; k < 3; k++) f[t * 3 + k] = O.F.id; got.add(O.F.id); any = true; }
    if (all && got.size === 1) whole.set(N.id, [...got][0]); /* the exact solid's faces keep one name each, so they are renamed only when every piece joined the same face */
  }
  if (!any) return; g.attributes.faceId.needsUpdate = true; const B = brepOf(g); if (B) { for (const x of B.faces) if (whole.has(x.id)) x.id = whole.get(x.id); facesRenamed(B); }
}

function chainOf(sk, eid) { // entity plus everything connected end-to-end with it
  const ids = new Set([eid]); let grew = true;
  const endKey = (pid) => { const r = sk.rels.find((x) => x.type === 'coincident' && x.refs.includes(pid)); return r ? Math.min(...r.refs) : pid; };
  while (grew) { grew = false; const ends = new Set(); for (const id of ids) for (const p of sk.endpoints(sk.get(id))) ends.add(endKey(p)); for (const e of sk.entities()) { if (ids.has(e.id) || e.construction) continue; if (sk.endpoints(e).some((p) => ends.has(endKey(p)))) { ids.add(e.id); grew = true; } } }
  return [...ids];
}

export class PartDoc {
  constructor() {
    this.name = 'Part1'; this.params = []; this.features = []; this.nextUid = 1; this.counters = {}; this.rollback = null; this.imageQuality = 4; /* Image Quality (plan 4.4): 0 coarsest to 8 finest, 4 standard; the screen copy only */ this.freeze = 0; /* the freeze bar (plan 4.3): the first `freeze` features are frozen, kept as built and never built again */ this.material = null; this.color = null; /* the part's appearance (Appearances), '#rrggbb' */ this.units = 'MMGS'; this.notes = ''; this.versions = []; this.pictures = {}; /* sketch pictures by id (sketch/pictures.js): kept once here, out of Undo */ /* the part as it was at its last saves, newest last: History in the tree opens them */
    this.stdHidden = { front: true, top: true, right: true }; this.dirty = false;
    this.undoStack = []; this.redoStack = [];
  }
  uid() { return this.nextUid++; }
  /** The name nextName would give, not taken yet. */
  peekName(base) { return `${base}${(this.counters[base] || 0) + 1}`; }
  nextName(base) { this.counters[base] = (this.counters[base] || 0) + 1; return `${base}${this.counters[base]}`; }
  get(uid) { return this.features.find((f) => f.uid === uid); }
  indexOf(uid) { return this.features.findIndex((f) => f.uid === uid); }
  activeCount() { return this.rollback == null ? this.features.length : this.rollback; }
  /** Whether feature `uid` is above the freeze bar (plan 4.3). */
  isFrozen(uid) { const i = this.indexOf(uid); return i >= 0 && i < (this.freeze || 0); }

  // undo/redo via JSON snapshots
  snapshot() { const j = this.toJSON(this.kept); delete j.versions; delete j.notes; delete j.pictures; return JSON.stringify(j); } // notes and saved versions stay out of Undo
  /** Imported bodies are never changed, and an STL's can be 50 MB: Undo's steps name them and share one copy, instead of 100 of them. */
  kept = (bodies) => { const K = (this._kept ||= { of: new WeakMap(), list: [] }); let i = K.of.get(bodies); if (i == null) { i = K.list.push(bodies) - 1; K.of.set(bodies, i); } return { kept: i }; };
  unkept(s) { const j = JSON.parse(s); for (const f of j.features || []) if (f.p?.bodies?.kept != null) f.p.bodies = this._kept.list[f.p.bodies.kept]; return j; }
  /** The saved versions once the part as it is now is added: the last 10, and no more than about 20 MB of them. */
  withNewVersion() { const j = this.toJSON(); delete j.versions; delete j.pictures; const last = this.versions[this.versions.length - 1]; if (last && JSON.stringify(last.json) === JSON.stringify(j)) return this.versions; const out = [...this.versions, { t: new Date().toISOString(), json: j }].slice(-10); let size = out.reduce((n, v) => n + JSON.stringify(v.json).length, 0); while (out.length > 1 && size > 20e6) size -= JSON.stringify(out.shift().json).length; return out; }
  pushUndo(label) { this.undoStack.push({ label, s: this.snapshot() }); if (this.undoStack.length > 100) this.undoStack.shift(); this.redoStack = []; this.dirty = true; }
  undo() { const u = this.undoStack.pop(); if (!u) return false; this.redoStack.push({ label: u.label, s: this.snapshot() }); this.loadJSON(this.unkept(u.s), true); this.dirty = true; this.afterStep?.(this); return u.label; }
  redo() { const r = this.redoStack.pop(); if (!r) return false; this.undoStack.push({ label: r.label, s: this.snapshot() }); this.loadJSON(this.unkept(r.s), true); this.dirty = true; this.afterStep?.(this); return r.label; }

  toJSON(kept = null) { return { format: '2DCADCAM-part', version: 2, units: 'mm', name: this.name, nextUid: this.nextUid, counters: this.counters, rollback: this.rollback, ...(this.freeze ? { freeze: this.freeze } : {}), ...(this.imageQuality !== 4 ? { imageQuality: this.imageQuality } : {}), material: this.material, ...(this.color ? { color: this.color } : {}), stdHidden: this.stdHidden, features: this.features.map((f) => { const B = typeof kept === 'function' && f.type === 'imported' && f.p.bodies, c = JSON.parse(JSON.stringify(B ? { ...f, p: { ...f.p, bodies: kept(B) } } : f)); const live = this.liveSketch?.(); if (live && live.uid === f.uid) c.p.data = live.data; return c; }), /* a sketch still being drawn is kept as drawn so far, so closing the app does not lose it */ ...(this.params?.length ? { params: this.params.map((p) => ({ ...p })) } : {}), ...(this.cam ? { cam: JSON.parse(JSON.stringify(this.cam, (k, v) => (k === 'result' ? undefined : v))) } : {}), ...(this.drawing ? { drawing: JSON.parse(JSON.stringify(this.drawing)) } : {}), ...(this.notes ? { notes: this.notes } : {}), ...(this.versions?.length ? { versions: this.versions } : {}), ...this.picturesJSON() }; }
  /** The pictures a sketch of this part or of one of its saved versions still uses (a deleted one is dropped at the next save). */
  picturesJSON() { const all = this.pictures || {}; if (!Object.keys(all).length) return {}; const used = new Set(); const scan = (fs) => { for (const f of fs || []) for (const q of f?.p?.data?.pics || []) used.add(q.pic); }; scan(this.features); const live = this.liveSketch?.(); for (const q of live?.data?.pics || []) used.add(q.pic); for (const v of this.versions || []) scan(v.json?.features); const out = {}; for (const id of used) if (all[id]) out[id] = all[id]; return Object.keys(out).length ? { pictures: out } : {}; }
  /** The part with the solids of its last save, for the copies kept on this device (recent documents, the session): opening those is quick too. */
  keepJSON() { return this._saved ? { ...this.toJSON(), solids: this._saved } : this.toJSON(); }
  loadJSON(j, keepStacks = false) {
    if (j.format !== '2DCADCAM-part') throw new Error('Not a 2DCAD part file');
    if (j.pictures) { registerPictures(j.pictures); if (keepStacks) this.pictures = { ...this.pictures, ...j.pictures }; }
    this.name = j.name; this.nextUid = j.nextUid; this.counters = j.counters || {}; this.rollback = j.rollback ?? null; this.freeze = Math.max(0, Math.min(j.freeze || 0, (j.features || []).length)); this.imageQuality = Number.isInteger(j.imageQuality) ? Math.max(0, Math.min(8, j.imageQuality)) : 4; this.material = j.material ?? null; this.color = j.color ?? null; this.stdHidden = j.stdHidden || this.stdHidden;
    this.cam = j.cam || null; this.drawing = j.drawing || null; this.params = j.params || []; this.features = j.features; if (keepStacks) this._keepOld(this._cache); else this._old = null; this._cache = []; /* undo and redo keep the builds made so far: each is keyed by everything before it, so a match is always right (Undo on the intake manifold rebuilt all 56 features: 70 s on the Mac) */ if (!keepStacks) { this.undoStack = []; this.redoStack = []; this.versions = Array.isArray(j.versions) ? j.versions : []; this.pictures = j.pictures || {}; this._saved = j.solids || null; this._seed = null; /* the solids saved in its file (doc/solids.js, plan 5.1); not part of toJSON: Save makes them new */ this.notes = typeof j.notes === 'string' ? j.notes : ''; }
  }

  /** Rebuild features [0, upto). Returns a BuildCtx. Failing features record errors; downstream continues. */
  prefixKeys(n, list = this.features) { const pk = []; let h = 5381; for (let i = 0; i < n; i++) { const f = list[i]; const str = JSON.stringify([f.uid, f.type, f.p, !!f.suppressed]); for (let k = 0; k < str.length; k++) h = ((h * 33) ^ str.charCodeAt(k)) >>> 0; pk.push(h + ':' + str.length); } return pk; }
  /** Keeps a build of feature `index` that was already made (the agent's trial build of a new last feature), so the rebuild after adding it does not make it again: a long thread takes half a minute. */
  /** Builds that are no longer at their place in the cache (the feature was edited, or undo/redo reloaded the part), kept by their key for a while so going back to them is free. */
  /** Forgets every earlier build, so the next rebuild makes every feature again (the Rebuild command, T15-11). */
  /** The meshes this document's kept builds hold (bodies and feature tools; the current ones and the older ones Undo and a reload use), added to `into`: their exact solids are what an engine restart for memory keeps (plan 2.C part 2). Copies of a build share their meshes, so each is listed once. */
  keptGeoms(into = new Set()) { const add = (c) => { if (!c) return; for (const b of c.bodies) if (b.geom) into.add(b.geom); for (const T of c.tools.values()) for (const t of T || []) if (t?.geom) into.add(t.geom); };
    for (const e of this._cache || []) add(e?.ctx); for (const c of this._old?.values() || []) add(c); add(this._frozen?.ctx); add(this._tried?.ctx); return into; }
  /** Forgets the builds; the frozen features' build stays (Force Rebuild does not build frozen features, plan 4.3) unless `all` (the engine changed or lost its solids). */
  dropBuilds(all = false) { this._cache = []; this._old = null; this._tried = null; this._dropAll = true; /* the build worker drops its builds too (doc/buildworker.js) */ if (all) this._frozen = null; else { this._saved = null; if (this._seed && !this._seed.keepFrozen(this.freeze || 0)) this._seed = null; } /* Force Rebuild: the solids saved in the file (plan 5.1) are not used either, but for the frozen features' */ }
  /** Old builds kept for Undo/Redo and going back to an earlier value. The browser engine keeps 80 (its memory is small, the iPad's
   *  most of all); the native engine keeps them while its memory stays under half the computer's RAM (performance plan 3.2.4; on an intake manifold
   *  four edits in the middle then four Undos rebuilt 6 s each with 80, none with all kept, for 1 MB more). */
  _keepOld(list) { if (!list) return; const O = this._old || (this._old = new Map()); for (const c of list) if (c) { O.delete(c.key); O.set(c.key, c.ctx); } const cap = this._natMode || nativeOn() ? KEEP_NATIVE_MAX : 80; /* _natMode: the build worker's part that builds natively (it loads the part before it turns the engine on) */ while (O.size > cap) O.delete(O.keys().next().value); }
  /** After a build that made something, with the native engine: past half the RAM, the oldest half of the old builds go (never the current ones). */
  _trimOld() { const O = this._old; if (!O || O.size <= 80 || !nativeOn()) return; const m = nativeMemory(); if (!m?.mb || !m.ram_mb || m.mb <= m.ram_mb * KEEP_RAM_SHARE) return;
    let drop = Math.floor(O.size / 2); for (const k of O.keys()) { if (drop-- <= 0) break; O.delete(k); } this.trimmed = (this.trimmed || 0) + 1; }
  keepBuilt(index, ctx, perf = null) { applyParams(this); const pk = this.prefixKeys(index + 1); const C = this._cache || (this._cache = []); C[index] = { key: pk[index], ctx: ctx.clone() }; if (perf && this.features[index]) (this._perf || (this._perf = new Map())).set(this.features[index].uid, { ms: perf.ms ?? 0, mb: 0, mesh: !!perf.mesh, error: null }); /* the agent's trial build of a new feature is kept as its build: Performance Evaluation shows its time */ }
  /** A feature tried from its panel (worker/build-worker.js tryFeature): `f` built at place `index` on the build before it, exactly as
   *  the rebuild after OK builds it, so the result is kept (one only, `_tried`) and used for the check on OK and for that rebuild: a
   *  Shell on a cut knurl was made three times, 23 s each. Throws what the feature throws. `light`: a preview, for which slow features
   *  (STAND_INS) draw a stand-in, never kept. Returns { ctx, base, reused }; base: the build before it, as shown. */
  tryStep(index, f, light = false) {
    const base = this.rebuild(index); const key = this._stepKey(index, f); const cur = this.get(f.uid);
    if (!light || !STAND_INS.has(f.type)) { const T = this._tried; const hit = T?.key === key && T.name === f.name ? T.ctx : cur?.name === f.name ? this._old?.get(key) : null; if (hit) return { ctx: hit.clone(), base, reused: true }; }
    const ctx = (this._cache[index - 1]?.ctx || base).clone(); ctx.light = light; /* the kept build, without the colours and warnings a finished rebuild adds */
    const before = ctx.bodies.map((b) => b.geom), t0 = performance.now(), m0 = kernelMB(); const F = this.features; if (!cur) this.features = [...F.slice(0, index), f, ...F.slice(index)]; /* in its place while it is built: Shell looks at the features before it */
    try { FEATURES[f.type].build(ctx, f); } finally { this.features = F; }
    this.keepTried(index, f, ctx, before, { ms: performance.now() - t0, mb: kernelMB() - m0 }); return { ctx, base, reused: false };
  }
  _stepKey(index, f) { return this.prefixKeys(index + 1, [...this.features.slice(0, index), f])[index]; }
  /** Keeps `ctx`, feature `f` built at `index`, for tryStep and the next rebuild. `before`: the meshes there were before it. */
  keepTried(index, f, ctx, before, perf) {
    if (ctx.lightShown || ctx.errors.get(f.uid)) return; const made = ctx.bodies.filter((b) => !before.includes(b.geom)); ctx.featBodies.set(f.uid, made.map((b) => b.id)); /* as buildFeature does */
    this._tried = { key: this._stepKey(index, f), name: f.name, ctx: ctx.clone(), perf: { ...perf, mesh: !!kernel() && made.some((b) => b.geom && !brepOf(b.geom)), error: null } };
  }
  rebuild(upto = this.activeCount(), o = {}) { const g = this.rebuildSteps(upto, o); let r; while (!(r = g.next()).done); return r.value; }
  /** The same rebuild one feature at a time: yields { i, n, feature } before building each one, and returns the build. The build
   *  worker reports the steps and stops between them when asked to (Cancel); a rebuild stopped part way keeps what it built, so
   *  the next one goes on from there. */
  *rebuildSteps(upto = this.activeCount(), { live = false } = {}) {
    coarseFor(this); /* the faces drawn coarser (threads, knurls) are this part's own */
    if (this._gen !== kernelGen()) { const kept = this._gen != null && keptThrough(this._gen); this._gen = kernelGen(); if (!kept) { this._cache = []; this._old = null; this._frozen = null; this._tried = null; } } /* the kernel restarted: earlier builds have no exact solids any more, unless the restart kept them (plan 2.C part 2: they are read back as they are used) */
    applyParams(this); // values that follow a parameter take their current number first, so they count as changes below
    const n = Math.min(upto, this.features.length); const C = this._cache || (this._cache = []);
    // prefix keys: feature i's result depends on features [0..i]
    const pk = this.prefixKeys(n);
    let start = 0; let ctx = null, tried = null;
    const F = Math.min(this.freeze || 0, n); if (F && this._frozen?.key !== pk[F - 1]) { const k = C[F - 1]?.key === pk[F - 1] ? C[F - 1].ctx : this._old?.get(pk[F - 1]); if (k) this._frozen = { key: pk[F - 1], ctx: k }; } /* the bar was just moved: the build at it is kept apart now (a reload moved it to the old builds) */ const fz = F && this._frozen?.key === pk[F - 1] ? this._frozen.ctx : null; /* the frozen features' build (plan 4.3) */
    const seeds = this._seed?.match(this, n); /* builds saved in the file (plan 5.1), used as kept ones */
    for (let i = n; i > 0; i--) { const hit = C[i - 1] && C[i - 1].key === pk[i - 1] ? C[i - 1].ctx : this._old?.get(pk[i - 1]) || (i === F ? fz : null) || (seeds?.has(i - 1) ? this._seed.build(this, i - 1) : null) || (this._tried?.key === pk[i - 1] && this._tried.name === this.features[i - 1].name ? (tried = this._tried).ctx : null); if (hit) { ctx = hit.clone(); start = i; if (C[i - 1]?.key !== pk[i - 1]) C[i - 1] = { key: pk[i - 1], ctx: hit }; break; } }
    if (!ctx) ctx = new BuildCtx(this);
    const run = { start, built: new Set(), t0: performance.now() }; this._perfRun = run; /* Performance Evaluation (doc/perf.js): which features this rebuild built, and how long it took */
    if (tried) { this._tried = null; const u = this.features[start - 1].uid; (this._perf || (this._perf = new Map())).set(u, tried.perf); run.built.add(u); } /* made by its panel just before: counted as built, with the time it took there */
    for (let i = start; i < n; i++) {
      const f = this.features[i]; yield { i, n, start, feature: f }; buildingStep(f.name); if (!f.suppressed) this.buildFeature(ctx, f);
      if (C[i] && C[i].key !== pk[i] && !C[i].live) this._keepOld([C[i]]); C[i] = { key: pk[i], ctx: ctx.clone(), live }; /* an Instant3D drag step's build (live) is dropped when the next step replaces it, never kept for Undo: a drag holds one in-between build, not one per step (plan 4.1.5) */
    }
    if (F && C[F - 1]?.key === pk[F - 1]) this._frozen = { key: pk[F - 1], ctx: C[F - 1].ctx }; /* kept apart from the other builds: Force Rebuild, trimming and Undo never drop it */
    if (!live) for (let i = 0; i < n; i++) if (C[i]?.live) C[i].live = false; /* the value the drag ended on is a real state: kept from now on */
    buildingStep(null); /* past the features: meshing and measuring */
    if (C.length > this.features.length) C.length = this.features.length;
    if (start < n) this._trimOld();
    ctx.warnLoose(); run.ms = performance.now() - run.t0;
    if (this.color) for (const b of ctx.bodies) b.color = this.color; /* the part's appearance, on every body it has now */
    return ctx;
  }
  buildFeature(ctx, f) { coarseFor(this);
    const def = FEATURES[f.type]; if (!def) { ctx.errors.set(f.uid, 'Unknown feature type'); return; }
    const before = ctx.bodies.map((b) => b.geom); const t0 = performance.now(), m0 = kernelMB();
    try { def.build(ctx, f); }
    catch (e) { ctx.errors.set(f.uid, e.message || String(e)); console.warn(f.name, e); }
    // track bodies touched by this feature
    const made = ctx.bodies.filter((b) => !before.includes(b.geom)); ctx.featBodies.set(f.uid, made.map((b) => b.id));
    /* Performance Evaluation: time, engine memory grown, and whether a body it made has no exact solid (fell back to a mesh) */
    (this._perf || (this._perf = new Map())).set(f.uid, { ms: performance.now() - t0, mb: kernelMB() - m0, mesh: m0 > 0 && made.some((b) => b.geom && !brepOf(b.geom)), error: ctx.errors.get(f.uid) || null }); this._perfRun?.built.add(f.uid);
  }
  computeChains(sk, ids) { return FEATURES._computeChains(sk, ids); }

  // which features consume a sketch (for tree absorption)
  consumers(sketchUid) { return this.features.filter((f) => { const d = FEATURES[f.type]; return d && d.uses && d.uses(f.p).includes(sketchUid); }); }
  dependents(uid) { return this.features.filter((f) => f.uid !== uid && refsOf(f.p).has(uid)); }

  /** The rows of the feature tree, in order: each feature with the sketches drawn under it (the ones it absorbs). Moving a row moves them together. */
  rows() {
    const consumed = new Map(); for (const f of this.features) { const d = FEATURES[f.type]; if (d && d.uses && f.type !== 'sketch') for (const s of d.uses(f.p)) if (!consumed.has(s)) consumed.set(s, f.uid); }
    const absorbed = new Set(); for (const [s, c] of consumed) { const i = this.indexOf(s); if (i >= 0 && i < this.indexOf(c)) absorbed.add(s); }
    const out = []; for (const f of this.features) { if (absorbed.has(f.uid)) continue; const kids = [...absorbed].filter((s) => consumed.get(s) === f.uid).sort((a, b) => this.indexOf(a) - this.indexOf(b)); out.push({ uid: f.uid, uids: [...kids, f.uid] }); }
    return out;
  }
  /** Moves the tree row of `uid` to just before the row of `beforeUid` (null: to the end). Nothing may end up above what it is built from. Returns { error }, { same: true } or {}; `dry` only checks. */
  moveUnit(uid, beforeUid, dry = false) {
    const U = this.rows(); const u = U.find((x) => x.uids.includes(uid)); if (!u) return { error: 'Nothing to move' };
    const block = new Set(u.uids); const rest = this.features.filter((f) => !block.has(f.uid)); const name = this.get(u.uid).name;
    let at = rest.length; if (beforeUid != null) { const t = U.find((x) => x.uids.includes(beforeUid)); if (!t) return { error: 'Nothing to move' }; if (t === u) return { same: true }; at = rest.findIndex((f) => f.uid === t.uids[0]); }
    const order = [...rest.slice(0, at), ...u.uids.map((id) => this.get(id)), ...rest.slice(at)];
    if (order.every((f, i) => f === this.features[i])) return { same: true };
    const pos = new Map(order.map((f, i) => [f.uid, i]));
    for (const f of order) { const mine = block.has(f.uid); for (const r of refsOf(f.p)) { if (r === f.uid || !pos.has(r) || block.has(r) === mine || pos.get(r) < pos.get(f.uid)) continue; return { error: mine ? `${name} is built from ${this.get(r).name}, so it can't go above it` : `${f.name} is built from ${name}, so ${name} can't go below it` }; } }
    if (!dry) this.features = order; return {};
  }
}

/** Old builds with the native engine: at most this many, and only while the engine uses under this share of the RAM (plan 3.2.4). */
export const KEEP_NATIVE_MAX = 5000; export const KEEP_RAM_SHARE = 0.5;

export function refsOf(p, out = new Set()) {
  if (!p || typeof p !== 'object') return out;
  if (Array.isArray(p)) { for (const x of p) refsOf(x, out); return out; }
  if (p.t) {
    if (['sketch', 'skent', 'skpt', 'axis', 'point', 'curve', 'feature', 'region', 'csys'].includes(p.t) && typeof p.id === 'number') out.add(p.id);
    if (p.t === 'plane' && typeof p.id === 'number') out.add(p.id);
    if (p.t === 'plane' && typeof p.id === 'string' && p.id.includes('-')) out.add(Number(p.id.split('-')[0]));
    if (p.t === 'face' && p.fid != null) out.add(faceFeature(p.fid));
    if (p.t === 'edge' && p.f) { out.add(faceFeature(p.f[0])); out.add(faceFeature(p.f[1])); }
  }
  for (const k of Object.keys(p)) if (k !== 'data') refsOf(p[k], out);
  return out;
}

export function newSketchFeature(doc, planeRef) {
  const sk = new Sketch();
  return { uid: doc.uid(), type: 'sketch', name: doc.nextName('Sketch'), p: { plane: planeRef, data: sk.toJSON() } };
}
