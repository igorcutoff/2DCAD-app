// Assembly document: a library of embedded parts, component instances with poses, and mates.
// It answers the same questions as PartDoc (rebuild, undo, toJSON, ...) so the app shell can hold either one.
// Each component is baked into world-space solid bodies with assembly-wide face ids, so the viewport, picking,
// section view, measure and export work on it as they do on a part.
import * as THREE from 'three';
import { BuildCtx, PartDoc, STD_PLANE_NAMES } from '../doc/doc.js';
import { Frame, STD_PLANES } from '../util/math.js';
import { bboxOf } from '../geom/mesh.js';
import { displayGeometry } from '../view/viewport.js';
import { identity, clonePose, compose, inverse, invPoint, solveMates, analyzeDof, measure, entityWorld, xfPoint, xfDir, mateComps, couplerBase, profileAngle } from './solver.js';
import { faceProfile, edgeProfile } from './profile.js';
import { resolveTree, evalWith, countUses, usesName } from '../doc/params.js';

export const poseMatrix = (T) => new THREE.Matrix4().compose(new THREE.Vector3(...T.p), new THREE.Quaternion(...T.q), new THREE.Vector3(1, 1, 1));
const FLOAT_LIMIT = 2 ** 24; // face ids travel in Float32 attributes
const MATE_NAME = { profileCenter: 'ProfileCenter', symmetric: 'Symmetric', width: 'Width', path: 'PathMate', coupler: 'LinearCoupler', limitDistance: 'LimitDistance', limitAngle: 'LimitAngle' };
/** Settings of the advanced mates, beyond what every mate has. */
export const MATE_EXTRA = ['split', 'mode', 'min', 'max', 'ratio', 'reverse', 'frames', 'base', 'follow', 'up', 'clock', 'lockRot', 'lockAngle', 'axis', 'both', 'max2'];

/** A part as an assembly sees it: rebuilt once, then shared by all its instances. */
/** A part of the assembly as a document of its own, loaded but not built. */
function loadPartDoc(entry, numeric, xref) {
  const doc = new PartDoc(); doc.loadJSON(JSON.parse(JSON.stringify(entry.json))); doc.name = entry.name; if (numeric) doc.params = numeric; if (xref) doc.xref = xref; /* its sketches' references to other parts of the assembly */ /* the assembly has already worked out its formulas, which may use assembly names */
  return doc;
}
class PartData {
  /** `built` { doc, ctx }: the part built elsewhere (the build worker, performance plan 2.B), its faces, edges and shaded copy already made; else built here. */
  constructor(entry, numeric, xref, built = null) {
    const doc = built ? built.doc : loadPartDoc(entry, numeric, xref); this.doc = doc;
    const ctx = built ? built.ctx : doc.rebuild(); this.ctx = ctx; this.errors = [...ctx.errors.values()];
    this.bodies = ctx.bodies.filter((b) => !b.hidden).map((b) => ({ name: b.name, color: b.color || null, geom: b.geom, topo: ctx.topo(b), disp: b.dispGeom || displayGeometry(b.geom) }));
    const ids = new Set(); for (const b of this.bodies) for (const id of b.topo.faces.keys()) ids.add(id);
    this.faceList = [...ids].sort((a, b) => a - b); this.faceIndex = new Map(this.faceList.map((id, i) => [id, i]));
    const box = new THREE.Box3(); for (const b of this.bodies) box.union(bboxOf(b.geom)); if (box.isEmpty()) box.set(new THREE.Vector3(-1, -1, -1), new THREE.Vector3(1, 1, 1));
    this.box = box; this.center = box.getCenter(new THREE.Vector3()); this.size = box.getSize(new THREE.Vector3()).length();
  }
}

function bakeTopology(T, M, mapFace) {
  const R = new THREE.Matrix3().setFromMatrix4(M); const pt = (v) => v.clone().applyMatrix4(M); const dir = (v) => v.clone().applyMatrix3(R);
  const faces = new Map();
  for (const F of T.faces.values()) {
    const G = { ...F, id: mapFace(F.id), centroid: pt(F.centroid), normal: dir(F.normal) };
    if (F.planar) { G.point = pt(F.point); G.d = G.normal.dot(G.point); }
    if (F.cyl) G.cyl = { axis: dir(F.cyl.axis), center: pt(F.cyl.center), r: F.cyl.r };
    faces.set(G.id, G);
  }
  const edges = T.edges.map((e) => { const f = e.faces.map(mapFace); return { ...e, faces: f, pts: e.pts.map(pt), key: `${f[0]}:${f[1]}:${e.index}`, circle: e.circle ? { ...e.circle, center: pt(e.circle.center), normal: dir(e.circle.normal) } : e.circle }; });
  return { faces, edges, vertices: T.vertices.map(pt), verts: T.verts.map(pt), tv: T.tv, triN: T.triN.map(dir), smooth: T.smooth.map((s) => ({ ...s, n1: dir(s.n1), n2: dir(s.n2), fid: mapFace(s.fid) })) };
}

export class AsmCtx extends BuildCtx {
  constructor(doc) { super(doc); this.faceOwner = new Map(); this.asm = null; }
  /** which component a face belongs to */
  compOfFace(fid) { return this.faceOwner.get(fid) || null; }
  clone() { return this; } // assemblies never build features on a copy of the context
}

/** A short fingerprint of a part (without its saved versions): tells whether its file changed since the assembly last read or wrote it. */
export function partSig(json) { const j = { ...json }; delete j.versions; delete j.solids; const t = JSON.stringify(j); let h = 0x811c9dc5; for (let i = 0; i < t.length; i++) { h ^= t.charCodeAt(i); h = Math.imul(h, 16777619) >>> 0; } return `${t.length}:${h.toString(16)}`; }

/** Sketch references to other parts of an assembly, anywhere in a part's JSON. */
function walkXrefs(j, fn) { for (const f of j.features || []) for (const it of f.p?.data?.items || []) if (it.xref) fn(it.xref); }
const hasXref = (j) => { let any = false; walkXrefs(j, () => { any = true; }); return any; };

export class AssemblyDoc {
  constructor() {
    this.isAssembly = true; this.name = 'Assem1'; this.params = []; this._numeric = new Map(); this.features = []; this.nextUid = 1; this.counters = {}; this.rollback = null; this.material = null; this.units = 'MMGS';
    this.stdHidden = { front: true, top: true, right: true }; this.dirty = false; this.undoStack = []; this.redoStack = [];
    this.solids = new Map(); /* part key -> { S, file, sig }: the finished solids saved for the part (doc/solids.js, plan 5.2), file: they are in the part's own file, sig: of the part they were made from (partSig). Beside the parts, so Undo, the autosave and comparisons never carry them */ this.lightParts = new Set(); /* parts shown from them, their features not built */
    this.parts = {}; this.components = []; this.mates = []; this.refDims = []; this._data = new Map(); this._bake = new Map(); this._fid = new Map(); this._nextFid = 4096;
  }
  // ---- PartDoc-compatible surface used by the app shell
  uid() { return this.nextUid++; }
  nextName(base) { this.counters[base] = (this.counters[base] || 0) + 1; return `${base}${this.counters[base]}`; }
  get() { return undefined; } indexOf() { return -1; } activeCount() { return 0; } consumers() { return []; } dependents() { return []; } computeChains() { return []; }
  // ---- structure
  comp(uid) { return this.components.find((c) => c.uid === uid); }
  mate(uid) { return this.mates.find((m) => m.uid === uid); }
  label(c) { return c ? `${c.name}<${c.inst}>` : 'Assembly'; }
  /** A part the assembly can build now: its file has been read (or it lives inside the assembly) and it is not missing. */
  partOK(key) { const e = this.parts[key]; return !!(e && e.json && !e.missing); }
  compOK(c) { return !!c && this.partOK(c.part); }
  /** A mate on a component whose part is missing (or not read yet) is left out, as SOLIDWORKS suppresses it. */
  mateOff(m) { return mateComps(m).some((u) => u && !this.compOK(this.comp(u))); }
  /** Whether the build worker can build this part from what it is sent (Build in Background, Interference Detection): not when its sketches refer to other parts. The values the assembly's formulas set go with it (workerJSON; since 19k: before, such parts were built here, in the browser engine, Windows' 19j report). */
  /** Build in Background: the parts of these keys (else every part a component uses) that the build worker can make and that are not built yet. */
  partsToBuild(keys = null) { const want = keys || [...new Set(this.components.filter((c) => this.compOK(c)).map((c) => c.part))]; return want.filter((k) => this.parts[k] && !this._data.has(k) && this.workerCanBuild(k)); }
  /** The document a worker build of part `key` is unpacked into (setBuiltPart). */
  newPartDoc(key) { return loadPartDoc(this.parts[key], this._numeric.get(key), null); }
  /** The part's file as the worker builds it: with the values the assembly sets in it (as loadPartDoc puts them in), so the worker builds what the assembly would. */
  workerJSON(key) { const e = this.parts[key]; const n = this._numeric.get(key); return n ? { ...e.json, params: n } : e.json; }
  /** What the assembly sets in part `key` now, as text: a worker build sent with other values is not kept (setBuiltPart). */
  numericSig(key) { return JSON.stringify(this._numeric.get(key) ?? null); }
  /** A part built by the worker from `json`: kept unless the part's file changed meanwhile, or it was built here already. */
  setBuiltPart(key, json, doc, ctx, sig = this.numericSig(key)) { const e = this.parts[key]; if (!e || e.json !== json || this._data.has(key) || !this.workerCanBuild(key) || sig !== this.numericSig(key)) return false; this._data.set(key, new PartData(e, this._numeric.get(key), null, { doc, ctx })); if (this._shown?.delete(key)) for (const c of this.components) if (c.part === key) this._bake.delete(c.uid); return true; }
  /** The part as a document (name, colour, features), built or not: what the tree and get_model read, so they never build a part. */
  partDoc(key) { const d = this._data.get(key); if (d) return d.doc; const e = this.parts[key]; if (!e?.json) return null; const L = (this._light ||= new Map()); let x = L.get(key); if (!x || x.json !== e.json) { x = { json: e.json, doc: loadPartDoc(e, null, null) }; L.set(key, x); } return x.doc; }
  workerCanBuild(key) { const e = this.parts[key]; return !!e?.json && !hasXref(e.json); }
  partData(key, stack = new Set()) { let d = this._data.get(key); if (!d) { const e = this.parts[key]; if (!e) throw new Error(`The assembly has no part "${key}"`);
    const old = this._shown?.get(key); if (old && (this._partJobs?.has(key) || this._partsStopped)) return old; /* being built in the worker, or stopped by Cancel: the shape still on the screen. Building it here froze the window, and the worker's build was then not used (dragging a mated part while another was set to Resolved) */
    this._shown?.delete(key); const inner = new Set([...stack, key]); d = new PartData(e, this._numeric.get(key), hasXref(e.json) ? (x) => this.resolveXref(x, inner) : null); this._data.set(key, d); } return d; }
  /** A sketch reference to another component's edge (made by snapping to it while editing a part in place): that edge as it is now, in the referring part's own coordinates. */
  resolveXref(x, stack = new Set()) {
    const S = this.comp(x.self), O = this.comp(x.c); if (!S || !O || !this.compOK(O) || stack.has(O.part)) return null;
    let d; try { d = this.partData(O.part, stack); } catch { return null; } const e = this.findEdge(d, x.s); if (!e) return null;
    const M = poseMatrix(S.T).invert().multiply(poseMatrix(O.T)); const pt = (v) => v.clone().applyMatrix4(M); const dir = (v) => v.clone().transformDirection(M);
    return { edge: { ...e, faces: [], pts: e.pts.map(pt), circle: e.circle ? { ...e.circle, center: pt(e.circle.center), normal: dir(e.circle.normal) } : e.circle }, T: null };
  }
  /** InPlace mates for every component a part's sketches refer to, as SOLIDWORKS adds them for references made in the context of the assembly: the parts stay where they were drawn against each other. Returns the mates added. */
  xrefMates(key) {
    const e = this.parts[key]; if (!e?.json) return []; const pairs = new Set(); walkXrefs(e.json, (x) => { if (x.self != null && x.c != null && x.self !== x.c) pairs.add(`${x.self}:${x.c}`); });
    const out = []; for (const p of pairs) { const [a, b] = p.split(':').map(Number); if (!this.comp(a) || !this.comp(b)) continue; if (this.mates.some((m) => m.type === 'lock' && !m.suppressed && mateComps(m).includes(a) && mateComps(m).includes(b))) continue;
      const m = this.addMate({ type: 'lock', refs: [{ c: b, kind: 'comp', src: { t: 'comp' } }, { c: a, kind: 'comp', src: { t: 'comp' } }] }); m.name = this.nextName('InPlace'); out.push(m); }
    return out;
  }
  /** Register a part (a PartDoc JSON); identical parts share one library entry. Returns its key. */
  addPart(json, name, source = '2dcad') {
    const S = json.solids; json = { ...json, solids: undefined }; /* the solids saved in the part's file are kept beside the parts (plan 5.2) */ const text = JSON.stringify(json); const same = JSON.stringify({ ...json, versions: undefined }); for (const e of Object.values(this.parts)) if (JSON.stringify(e.json) === same) { if (S && !this.solids.has(e.key)) this.solids.set(e.key, { S, file: true, sig: partSig(e.json) }); return e.key; } /* the same file again (its saved versions are not kept here, so they are not compared): one part, not a second copy */
    let n = Object.keys(this.parts).length + 1; while (this.parts[`p${n}`]) n++;
    const j = JSON.parse(text); const versions = j.versions; delete j.versions; /* the part file's saved versions stay with the file, not in the assembly */
    const key = `p${n}`; this.parts[key] = { key, name: name || json.name || 'Part', source, json: j, ...(versions ? { versions } : {}) }; if (S) this.solids.set(key, { S, file: true, sig: partSig(j) }); return key;
  }
  /** Add an instance. The first component of an assembly is fixed, as in SOLIDWORKS, unless told otherwise. */
  addComponent(key, T = identity(), fixed = null) {
    const e = this.parts[key]; if (!e) throw new Error(`The assembly has no part "${key}"`);
    const inst = 1 + this.components.filter((c) => c.part === key).reduce((m, c) => Math.max(m, c.inst), 0);
    const c = { uid: this.uid(), part: key, name: e.name, inst, fixed: fixed ?? this.components.length === 0, T: clonePose(T) }; this.components.push(c); return c;
  }
  removeComponent(uid) { this.components = this.components.filter((c) => c.uid !== uid); this.mates = this.mates.filter((m) => !mateComps(m).includes(uid)); this.refDims = (this.refDims || []).filter((d) => !d.refs.some((E) => E.c === uid)); }
  refDim(uid) { return (this.refDims || []).find((d) => d.uid === uid); }
  addMate(o) {
    const m = { uid: this.uid(), name: this.nextName(MATE_NAME[o.type] || o.type.charAt(0).toUpperCase() + o.type.slice(1)), type: o.type, refs: o.refs, align: o.align || 'aligned', value: o.value ?? 0, flip: !!o.flip };
    for (const k of MATE_EXTRA) if (o[k] !== undefined) m[k] = o[k];
    if (o.type === 'lock') m.rel = this.lockPose(o.refs[0].c, o.refs[1].c);
    if (o.type === 'coupler' && !m.base) m.base = this.couplerBases(o.refs, m.frames);
    if (o.type === 'profileCenter') Object.assign(m, this.profileDefaults(o.refs, m));
    this.mates.push(m); return m;
  }
  poseOf(c) { return c === 0 ? identity() : this.comp(c)?.T || identity(); }
  lockPose(a, b) { return compose(inverse(this.poseOf(a)), this.poseOf(b)); }
  /** Fill in alignment and value from where the entities are now, the way the Mate PropertyManager does. */
  mateDefaults(type, refs) {
    const a = entityWorld(refs[0], this.poseOf(refs[0].c)), b = entityWorld(refs[1], this.poseOf(refs[1].c)); const M = measure(a, b);
    const out = { align: M.sign < 0 ? 'anti' : 'aligned', flip: false, value: type === 'angle' ? M.angle : M.distance };
    if (type === 'distance' && (a.kind === 'plane' || b.kind === 'plane')) out.flip = M.side < 0;
    if (type === 'tangent') { const o = a.kind === 'cyl' ? b : a, c = a.kind === 'cyl' ? a : b; if (o.kind === 'plane') out.flip = (c.p[0] - o.p[0]) * o.n[0] + (c.p[1] - o.p[1]) * o.n[1] + (c.p[2] - o.p[2]) * o.n[2] < 0; else if (o.kind === 'cyl') out.flip = M.distance < Math.max(a.r, b.r); }
    return out;
  }
  /** Where a Coupler counts motion from: the positions now, seen from each entity's reference component. */
  couplerBases(refs, frames = [0, 0]) { return refs.slice(0, 2).map((E, i) => couplerBase(E, this.poseOf(E.c), this.poseOf(frames[i] || 0))); }
  /** The profile orientation nearest to where the components are now. */
  profileDefaults(refs, o = {}) {
    const [a, b] = refs.map((E) => entityWorld(E, this.poseOf(E.c))); if (a.shape === 'line' || a.shape === 'circle') return { clock: 0, lockAngle: a.shape === 'circle' ? o.lockAngle ?? profileAngle(a, b) : 0 };
    const step = (Math.max(a.step, b.step) * Math.PI) / 180; return { clock: o.clock ?? Math.round(profileAngle(a, b) / step), lockAngle: 0 };
  }
  // ---- solving
  solverComps() { return this.components.filter((c) => this.compOK(c)).map((c) => { const d = this.partData(c.part); return { uid: c.uid, T: c.T, fixed: !!c.fixed, pivot: d.center.toArray(), size: d.size }; }); }
  /** Solve the mates (optionally with an extra trial mate) without changing the document. */
  /** Mates that still have all their faces and edges: one whose part lost them is left out, as SOLIDWORKS does, and shows an error. */
  liveMates() { return this.mates.filter((m) => !this.mateOff(m) && !(m.refs || []).some((E) => E.lost)); }
  trySolve(extra, opts = {}) { const live = this.liveMates(); const list = extra ? [...live, extra] : live; return solveMates(opts.comps || this.solverComps(), list, opts); }
  solve() {
    const r = this.trySolve(); for (const c of this.components) { const T = r.T.get(c.uid); if (T) c.T = T; }
    const lost = this.mates.filter((m) => !m.suppressed && !this.mateOff(m) && (m.refs || []).some((E) => E.lost)); for (const m of lost) r.mates.set(m.uid, { ok: false, error: Infinity, message: 'A face or edge this mate used is no longer on the edited part. Edit the mate and select new entities, or delete it.' });
    const a = analyzeDof(this.solverComps(), this.liveMates(), r.mates); return { ok: r.ok && !lost.length, mates: r.mates, failed: [...r.failed, ...lost.map((m) => m.uid)], dof: a.dof, status: a.status };
  }
  // ---- parameters: the assembly's own, and those of each part that came in with some
  /** Parts in use that have parameters: library key to the name that reaches them in formulas (Base in Base.width). */
  partQuals() {
    const used = new Set(this.components.map((c) => c.part)); const out = new Map(), taken = new Set();
    for (const e of Object.values(this.parts)) { if (!used.has(e.key) || !e.json?.params?.length) continue; let base = String(e.name).replace(/[^A-Za-z0-9_]/g, '_'); if (!/^[A-Za-z_]/.test(base)) base = `P${base}`; let q = base, n = 2; while (taken.has(q.toLowerCase())) q = `${base}_${n++}`; taken.add(q.toLowerCase()); out.set(e.key, q); }
    return out;
  }
  paramEntries() {
    const out = (this.params || []).map((p) => ({ key: p.name.toLowerCase(), expr: p.expr, scope: null, name: p.name }));
    for (const [key, q] of this.partQuals()) for (const p of this.parts[key].json.params) out.push({ key: `${q}.${p.name}`.toLowerCase(), expr: p.expr, scope: q.toLowerCase(), name: `${q}.${p.name}`, part: key, own: p.name });
    return out;
  }
  /** Everything a number box can use, already worked out. */
  paramChoices() { const E = this.paramEntries(); const { values } = resolveTree(E); return E.filter((e) => values.has(e.key)).map((e) => ({ name: e.name, expr: String(values.get(e.key)) })); }
  /** How many values and mates follow one: partKey null for the assembly's own. */
  paramUses(partKey, name) {
    const quals = this.partQuals(); const q = partKey ? `${quals.get(partKey)}.${name}` : name; let n = 0;
    for (const m of this.mates) for (const e of Object.values(m.exprs || {})) if (usesName(e, q)) n++;
    if (partKey && this.parts[partKey]?.json) n += countUses(this.parts[partKey].json, name);
    return n;
  }
  /** Works out every formula. A part whose numbers changed is rebuilt, and mates re-read their faces and edges from it. */
  applyParams() {
    const E = this.paramEntries(); const { values } = resolveTree(E); const byPart = new Map();
    for (const e of E) if (e.part) { if (!byPart.has(e.part)) byPart.set(e.part, []); const v = values.get(e.key); byPart.get(e.part).push({ name: e.own, expr: v !== undefined ? String(v) : e.expr }); }
    let changed = false;
    for (const key of Object.keys(this.parts)) { const list = byPart.get(key); const was = this._numeric.get(key); if (JSON.stringify(list ?? null) === JSON.stringify(was ?? null)) continue; if (list) this._numeric.set(key, list); else this._numeric.delete(key); if (this._data.has(key)) { this._letGo(key); changed = true; } }
    if (changed) { this._bake = new Map(); this._fid = new Map(); this._nextFid = 4096; this.refreshMates(); }
    const choices = E.filter((e) => values.has(e.key)).map((e) => ({ name: e.name, expr: String(values.get(e.key)) }));
    for (const m of this.mates) for (const [field, ex] of Object.entries(m.exprs || {})) { const { v } = evalWith(ex, 'mm', choices); if (isFinite(v)) m[field] = v; }
  }
  /** A part is about to change: each edge a mate uses remembers the two faces it lies between and where it is, so it can be found again on the new shape (its place in the edge list can shift). */
  noteEdgeFaces(key) {
    const d = this._data.get(key); if (!d) return; const keep = (s) => { if (s.faces) return; const e = d.bodies[s.body]?.topo.edges[s.index]; if (e) { s.faces = [...e.faces]; s.mid = e.pts[Math.floor(e.pts.length / 2)].toArray(); } };
    for (const m of [...this.mates, ...(this.refDims || [])]) for (const E of m.refs || []) { const c = E.c ? this.comp(E.c) : null; const s = E.src; if (!c || c.part !== key || !s || E.lost) continue; if (s.t === 'edge') keep(s); else if (s.t === 'edges') for (const x of s.list || []) keep(x); }
  }
  /** A part edited outside the assembly (Open Part) comes back: every instance takes the new shape and the mates find their faces and edges on it again. Returns the mates that lost one. */
  updatePart(key, json, label = 'Edit Part') {
    const e = this.parts[key]; if (!e) return []; const text = JSON.stringify(json); if (JSON.stringify(e.json) === text) return [];
    this.noteEdgeFaces(key); e.edited = true; e.unsaved = true; this.pushUndo(label); e.json = JSON.parse(text);
    this.dropData(key); this.xrefMates(key);
    return this.refreshMates();
  }
  /** What part `key`'s own file held when it was last read or written here (not kept in the file). Save compares it, so a change made in that file by something else is never written over without asking. */
  noteDisk(key, sig) { (this.diskSig ||= new Map()).set(key, sig); }
  /** The part as its own file has it now (read when the assembly opens or comes back to the front). No undo step: the file is where the part lives. Returns true when it changed. */
  loadPartFile(key, json) {
    const e = this.parts[key]; if (!e) return false; const j = JSON.parse(JSON.stringify({ ...json, solids: undefined })); const versions = j.versions; delete j.versions; if (versions) e.versions = versions; if (json.solids) this.solids.set(key, { S: json.solids, file: true, sig: partSig(j) }); else if (this.solids.has(key)) this.solids.get(key).file = false;
    e.fileSig = partSig(j); this.noteDisk(key, e.fileSig); delete e.unsaved; const was = e.missing; delete e.missing; if (e.json && JSON.stringify(e.json) === JSON.stringify(j)) { if (was) { this._bake = new Map(); this._fid = new Map(); this._nextFid = 4096; this.refreshMates(); } return !!was; }
    if (e.json) this.noteEdgeFaces(key); e.json = j; this.dropData(key); this._bake = new Map(); this._fid = new Map(); this._nextFid = 4096; this.refreshMates(); return true;
  }
  /** A part changed: it is built again, and so is every part whose sketches refer to other parts (they may refer to this one). */
  /** The build of part `key` is out of date. What the screen still shows of it is kept until the new one is in (partData). */
  _letGo(key) { const d = this._data?.get(key); if (d) (this._shown ||= new Map()).set(key, d); this._data?.delete(key); }
  dropData(key) { this.lightParts.delete(key); this._letGo(key); for (const [k, e] of Object.entries(this.parts)) if (k !== key && e.json && hasXref(e.json)) { this._letGo(k); this._bake.delete?.(k); } this._bake = new Map(); this._fid = new Map(); this._nextFid = 4096; }
  /** The parts as "has it really changed?" sees them (ui/documents.js fingerprint). A part that is as its own file has it is only its link: the file is read after the assembly was marked as opened, and that made it ask to save at every close (Windows 22b). Any other part counts whole. */
  partsPrint() {
    return Object.fromEntries(Object.entries(this.parts).map(([k, e]) => {
      const { json, versions, fileSig, edited, unsaved, ...link } = e; const linked = e.file?.name || this.fileHandles?.get(k); if (link.file) { link.file = { ...link.file }; delete link.file.rel; } /* where it is from the assembly: worked out at each Save */
      return [k, linked && (json ? fileSig && partSig(json) === fileSig : !unsaved) ? link : e];
    }));
  }
  /** The assembly as its file holds it: a part that has a file of its own is only a link to that file (name and where it is), as in SOLIDWORKS. A part with no file of its own stays inside. */
  fileJSON() {
    const j = this.toJSON(); const parts = {};
    for (const [k, e] of Object.entries(this.parts)) {
      const linked = e.file?.name || this.fileHandles?.get(k);
      parts[k] = linked ? { key: k, name: e.name, source: e.source, file: { name: e.file?.name || this.fileHandles.get(k).name, ...(e.file?.token ? { token: e.file.token } : {}), ...(e.file?.rel != null ? { rel: e.file.rel } : {}) }, ...(e.fileSig ? { fileSig: e.fileSig } : {}), ...(e.unsaved && e.json ? { json: e.json, unsaved: true } : {}) } : { key: k, name: e.name, source: e.source, json: e.json, ...(e.virtual ? { virtual: true } : {}) };
    }
    j.parts = parts;
    /* the finished solids of the parts that have none in a file of their own, so the assembly opens without building them (plan 5.2) */
    const own = {}; const used = new Set(this.components.map((c) => c.part)); for (const [k, s] of this.solids) if (used.has(k) && this.parts[k]?.json && this.solidsOf(k) && !(parts[k].file && s.file && !parts[k].unsaved)) own[k] = s.S;
    if (Object.keys(own).length) j.partSolids = own; return j;
  }
  /** The edge an edge entity stands for on the part as it is now: the one between the same two faces, nearest to where it was. Null when there is none. */
  findEdge(d, s) {
    const e = d.bodies[s.body]?.topo.edges[s.index]; if (!s.faces) return e || null; const same = (x) => x.faces.length === s.faces.length && s.faces.every((f) => x.faces.includes(f));
    let best = null, gap = Infinity; d.bodies.forEach((B, bi) => B.topo.edges.forEach((x) => { if (!same(x)) return; const m = x.pts[Math.floor(x.pts.length / 2)]; const g = s.mid ? Math.hypot(m.x - s.mid[0], m.y - s.mid[1], m.z - s.mid[2]) : 0; if (g < gap) { gap = g; best = { x, bi }; } }));
    if (!best) return null; s.body = best.bi; s.index = best.x.index; const m = best.x.pts[Math.floor(best.x.pts.length / 2)]; s.mid = m.toArray(); return best.x;
  }
  /** Mate entities keep a copy of their geometry, so they read it again when a part changes. One whose face or edge has gone is marked lost and keeps its last position. Returns the mates that have a lost entity. */
  refreshMates() {
    const vec = (a) => a.toArray(); const lost = new Set();
    for (const m of [...this.mates, ...(this.refDims || [])]) for (const E of m.refs || []) {
      const c = E.c ? this.comp(E.c) : null; const s = E.src; if (!c || !s || !this.compOK(c)) continue;
      try {
        const d = this.partData(c.part); delete E.lost; const gone = () => { E.lost = true; if (this.mates.includes(m)) lost.add(m); };
        if (s.t === 'face') { let F = null, T = null; for (const b of d.bodies) { const X = b.topo.faces.get(s.fid); if (X) { F = X; T = b.topo; } } if (!F) { gone(); continue; } if (E.kind === 'plane' && F.planar) { E.p = vec(F.point); E.n = vec(F.normal); } else if (E.kind === 'cyl' && F.cyl) { E.p = vec(F.cyl.center); E.d = vec(F.cyl.axis); E.r = F.cyl.r; } else if (E.kind === 'profile' && F.planar) { const P = faceProfile(T, F); if (P) Object.assign(E, P); } }
        else if (s.t === 'edge') { const e = this.findEdge(d, s); if (!e) { gone(); continue; } if (E.kind === 'circle' && e.circle) { E.p = vec(e.circle.center); E.d = vec(e.circle.normal); E.r = e.circle.r; } else if (E.kind === 'line' && e.line) { const a = e.pts[0], b = e.pts[e.pts.length - 1]; E.p = vec(a); E.d = vec(b.clone().sub(a).normalize()); } else if (E.kind === 'profile') { const P = edgeProfile(e); if (P) Object.assign(E, P); } }
        else if (s.t === 'edges' && s.list?.length === 1) { const e = this.findEdge(d, s.list[0]); if (e) E.pts = e.pts.map(vec); else gone(); }
        else if (s.t === 'edges') { if (s.list.some((x) => !this.findEdge(d, x))) gone(); }
        else if (s.t === 'vertex') { let best = null, dist = Infinity; for (const b of d.bodies) for (const q of b.topo.vertices) { const g = Math.hypot(q.x - E.p[0], q.y - E.p[1], q.z - E.p[2]); if (g < dist) { dist = g; best = q; } } if (best) E.p = vec(best); }
      } catch { /* it keeps its last position */ }
    }
    return [...lost];
  }
  // ---- rebuild: solve the mates, then bake every component into world space
  rebuild() {
    this.applyParams(); const ctx = new AsmCtx(this); ctx.asm = this.solve();
    for (const c of this.components) {
      if (!this.compOK(c)) continue; /* missing, or its file not read yet: greyed in the tree */ const d = this.partData(c.part); const bk = this.bakeComp(c, d); for (const [k, v] of bk.owner) ctx.faceOwner.set(k, v);
      for (const b of bk.bodies) { b.hidden = !!c.hidden; b.color = c.color || b.partColor || null; /* a component without its own colour shows its part's */ ctx.bodies.push(b); }
      for (const e of d.errors) ctx.errors.set(c.uid, e);
      for (const k of ['front', 'top', 'right']) { const id = `c${c.uid}:${k}`; ctx.planes.set(id, { id, name: `${STD_PLANE_NAMES[k]}@${this.label(c)}`, frame: this.compFrame(k, c.T), std: false, asmHidden: !c.showPlanes }); }
    }
    return ctx;
  }
  compFrame(k, T) { const F = STD_PLANES[k](); const v = (a) => new THREE.Vector3(...a); return new Frame(v(xfPoint(T, F.o.toArray())), v(xfDir(T, F.x.toArray())), v(xfDir(T, F.y.toArray())), v(xfDir(T, F.n.toArray()))); }
  fidBase(c, d) { let b = this._fid.get(c.uid); if (b === undefined) { b = this._nextFid; this._nextFid += Math.max(1, d.faceList.length); if (this._nextFid >= FLOAT_LIMIT) throw new Error('The assembly has too many faces'); this._fid.set(c.uid, b); } return b; }
  bakeComp(c, d) {
    const stamp = JSON.stringify([c.part, c.T]); const old = this._bake.get(c.uid); if (old && old.stamp === stamp) return old;
    const M = poseMatrix(c.T); const base = this.fidBase(c, d); const mapFace = (id) => (id < 0 ? id : base + d.faceIndex.get(id));
    const remap = (geo) => { const a = geo.attributes.faceId.array; for (let i = 0; i < a.length; i++) a[i] = mapFace(a[i]); geo.attributes.faceId.needsUpdate = true; return geo; };
    const owner = new Map(d.faceList.map((id) => [mapFace(id), { comp: c.uid, fid: id }]));
    const bodies = d.bodies.map((b, k) => ({ id: `c${c.uid}-${k}`, name: `${this.label(c)}${d.bodies.length > 1 ? ` ${b.name || k + 1}` : ''}`, partColor: b.color, uid: c.uid, compUid: c.uid, bodyIndex: k, geom: remap(b.geom.clone().applyMatrix4(M)), dispGeom: remap(b.disp.clone().applyMatrix4(M)), topo: bakeTopology(b.topo, M, mapFace) }));
    for (const b of bodies) b.topo.fattr = b.geom.attributes.faceId.array;
    const rec = { stamp, bodies, owner }; this._bake.set(c.uid, rec); return rec;
  }
  // ---- Profile Center and Path entities
  /** PM selection -> Profile Center entity, or null when its outline is not one the mate supports. */
  profileFrom(ctx, r) {
    const parts = (b) => this.partData(this.comp(b.compUid).part).bodies[b.bodyIndex].topo;
    if (r.t === 'face') {
      const own = ctx.compOfFace(r.fid); if (!own) return null; const c = this.comp(own.comp); const d = this.partData(c.part); let F = null, T = null; for (const b of d.bodies) { const X = b.topo.faces.get(own.fid); if (X) { F = X; T = b.topo; } } if (!F) return null; const src = { t: 'face', fid: own.fid };
      if (F.planar) { const P = faceProfile(T, F); return P && { c: c.uid, kind: 'profile', ...P, src }; }
      if (F.cyl) { // a cylindrical face stands for the circular end nearest the pick
        const ends = T.edges.filter((e) => e.faces.includes(F.id) && e.circle?.closed); if (!ends.length) return null; const q = r.p ? invPoint(c.T, r.p) : ends[0].circle.center.toArray(); const v = (e) => e.circle.center.toArray().map((x, i) => x - q[i]); const e = ends.slice().sort((x, y) => Math.hypot(...v(x)) - Math.hypot(...v(y)))[0]; const P = edgeProfile(e); return P && { c: c.uid, kind: 'profile', ...P, src };
      }
      return null;
    }
    if (r.t === 'edge') { const E = ctx.resolveEdge(r); if (!E || E.body.compUid == null) return null; const e = parts(E.body).edges[E.edge.index]; const P = e && edgeProfile(e); return P && { c: E.body.compUid, kind: 'profile', ...P, src: { t: 'edge', body: E.body.bodyIndex, index: e.index } }; }
    return null;
  }
  /** PM edge selections -> one Path entity, chained end to end. Returns null with `why` set when they do not chain. */
  pathFrom(ctx, refs, why = {}) {
    let owner = null; const list = [];
    for (const r of refs) { const E = ctx.resolveEdge(r); if (!E || E.body.compUid == null) { why.message = 'The path can only use edges of a component.'; return null; } if (owner != null && owner !== E.body.compUid) { why.message = 'All edges of a path must be on one component.'; return null; } owner = E.body.compUid; const e = this.partData(this.comp(owner).part).bodies[E.body.bodyIndex].topo.edges[E.edge.index]; list.push({ body: E.body.bodyIndex, index: E.edge.index, pts: e.pts.map((p) => p.toArray()), closed: e.closed }); }
    if (!list.length) return null; const span = Math.max(1e-3, ...list[0].pts.map((p) => Math.hypot(p[0] - list[0].pts[0][0], p[1] - list[0].pts[0][1], p[2] - list[0].pts[0][2]))); const tol = Math.max(1e-3, span * 1e-4); const far = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]) >= tol;
    if (list.length === 1) return { c: owner, kind: 'path', pts: list[0].pts, closed: !!list[0].closed, src: { t: 'edges', list: [{ body: list[0].body, index: list[0].index }] } };
    if (list.some((e) => e.closed)) { why.message = 'A closed edge has no ends to chain: select it on its own.'; return null; }
    const rest = list.slice(1); let pts = list[0].pts.slice();
    while (rest.length) {
      const end = pts[pts.length - 1], start = pts[0]; const i = rest.findIndex((e) => !far(e.pts[0], end) || !far(e.pts[e.pts.length - 1], end) || !far(e.pts[0], start) || !far(e.pts[e.pts.length - 1], start)); if (i < 0) { why.message = 'The selected edges are not contiguous.'; return null; }
      const e = rest.splice(i, 1)[0].pts.slice();
      if (!far(e[0], end)) pts = [...pts, ...e.slice(1)]; else if (!far(e[e.length - 1], end)) pts = [...pts, ...e.reverse().slice(1)]; else if (!far(e[e.length - 1], start)) pts = [...e.slice(0, -1), ...pts]; else pts = [...e.reverse().slice(0, -1), ...pts];
    }
    const closed = pts.length > 3 && !far(pts[0], pts[pts.length - 1]); if (closed) pts.pop();
    return { c: owner, kind: 'path', pts, closed, src: { t: 'edges', list: list.map((e) => ({ body: e.body, index: e.index })) } };
  }
  /** Selection refs a path was made from, to reopen or highlight it. */
  pathRefs(ctx, E) { return (E.src?.list || []).map((s) => { const b = ctx.bodies.find((x) => x.compUid === E.c && x.bodyIndex === s.body); const e = b?.topo.edges[s.index]; return e ? { t: 'edge', f: e.faces, p: e.pts[Math.floor(e.pts.length / 2)].toArray() } : null; }).filter(Boolean); }
  // ---- turning a graphics-area selection into a mate entity (local to its component)
  /** PM selection ref -> mate entity, or null when it cannot take part in a mate. */
  entityFrom(ctx, r) {
    const local = (b) => this.partData(this.comp(b.compUid).part).bodies[b.bodyIndex].topo; const v = (a) => a.toArray();
    if (r.t === 'comp') return this.comp(r.id) ? { c: r.id, kind: 'comp', src: { t: 'comp' } } : null;
    if (r.t === 'plane') {
      const m = /^c(\d+):(front|top|right)$/.exec(String(r.id));
      const F = STD_PLANES[m ? m[2] : r.id]?.(); if (!F) return null;
      return { c: m ? +m[1] : 0, kind: 'plane', p: v(F.o), n: v(F.n), src: { t: 'plane', k: m ? m[2] : r.id } };
    }
    if (r.t === 'origin') return { c: 0, kind: 'point', p: [0, 0, 0], src: { t: 'origin' } };
    if (r.t === 'point') { const m = /^c(\d+):origin$/.exec(String(r.id)); return m ? { c: +m[1], kind: 'point', p: [0, 0, 0], src: { t: 'corigin' } } : null; }
    if (r.t === 'face') {
      const own = ctx.compOfFace(r.fid); if (!own) return null; const c = this.comp(own.comp); const d = this.partData(c.part);
      let F = null; for (const b of d.bodies) { F = b.topo.faces.get(own.fid) || F; } if (!F) return null;
      const src = { t: 'face', fid: own.fid };
      if (F.planar) return { c: c.uid, kind: 'plane', p: v(F.point), n: v(F.normal), src };
      if (F.cyl) return { c: c.uid, kind: 'cyl', p: v(F.cyl.center), d: v(F.cyl.axis), r: F.cyl.r, src };
      return null; // free-form faces do not have a usable plane or axis yet
    }
    if (r.t === 'edge') {
      const E = ctx.resolveEdge(r); if (!E || E.body.compUid == null) return null; const c = this.comp(E.body.compUid); const e = local(E.body).edges[E.edge.index]; if (!e) return null;
      const src = { t: 'edge', body: E.body.bodyIndex, index: e.index, faces: [...e.faces], mid: e.pts[Math.floor(e.pts.length / 2)].toArray() };
      if (e.circle) return { c: c.uid, kind: 'circle', p: v(e.circle.center), d: v(e.circle.normal), r: e.circle.r, src };
      if (e.line) { const a = e.pts[0], b = e.pts[e.pts.length - 1]; return { c: c.uid, kind: 'line', p: v(a), d: v(b.clone().sub(a).normalize()), src }; }
      return null;
    }
    if (r.t === 'vertex') {
      for (const b of ctx.bodies) { if (b.hidden || (r.c != null && b.compUid !== r.c) || (r.not != null && b.compUid === r.not)) continue; const hit = b.topo.vertices.find((q) => q.distanceToSquared(new THREE.Vector3(...r.p)) < 1e-6); if (hit) { const c = this.comp(b.compUid); return { c: c.uid, kind: 'point', p: invPoint(c.T, r.p), src: { t: 'vertex' } }; } }
      return null;
    }
    return null;
  }
  /** Why a selection has no mate entity, in words for the PropertyManager. */
  whyNoEntity(ctx, r) {
    if (r?.t === 'face') { const own = ctx.compOfFace(r.fid); const d = own && this.partData(this.comp(own.comp).part); let F = null; for (const b of d?.bodies || []) F = b.topo.faces.get(own.fid) || F; if (F && !F.planar && !F.cyl) return 'this curved face is not a cylinder (it may be a cone, a fillet or a free-form surface), so it has no single axis or plane to mate to. Select a circular edge of it instead, or a planar or cylindrical face.'; }
    if (r?.t === 'edge') return 'this edge is neither straight nor circular, so it has no line or axis to mate to.';
    return 'only planar and cylindrical faces, straight and circular edges, vertices and planes can be mated.';
  }
  /** Message naming which of the selections was refused and why; null when all can be used. */
  refusal(ctx, refs, nameOf = () => null) {
    const parts = []; refs.forEach((r, i) => { let E = null; try { E = this.entityFrom(ctx, r); } catch { /* reported as refused */ } if (E) return; const name = nameOf(r); parts.push(`${refs.length > 1 ? (i === 0 ? 'First selection' : i === 1 ? 'Second selection' : `Selection ${i + 1}`) : 'That selection'}${name ? ` (${name})` : ''}: ${this.whyNoEntity(ctx, r)}`); });
    return parts.length ? parts.join(' ') : null;
  }
  /** Mate entity -> selection ref again, to reopen a mate in the PropertyManager. */
  refFrom(ctx, E) {
    const s = E.src || {}; const c = E.c ? this.comp(E.c) : null;
    if (s.t === 'comp') return { t: 'comp', id: E.c };
    if (s.t === 'plane') return { t: 'plane', id: E.c ? `c${E.c}:${s.k}` : s.k };
    if (s.t === 'origin') return { t: 'origin' };
    if (s.t === 'corigin') return { t: 'point', id: `c${E.c}:origin` };
    if (!c) return null; const d = this.partData(c.part);
    if (s.t === 'face') return { t: 'face', fid: this.fidBase(c, d) + d.faceIndex.get(s.fid), p: xfPoint(c.T, E.p) };
    if (s.t === 'edge') { const b = ctx.bodies.find((x) => x.compUid === c.uid && x.bodyIndex === s.body); const e = b?.topo.edges[s.index]; if (!e) return null; return { t: 'edge', f: e.faces, p: e.pts[Math.floor(e.pts.length / 2)].toArray() }; }
    if (s.t === 'vertex') return { t: 'vertex', p: xfPoint(c.T, E.p), c: c.uid }; // c: another part's vertex may sit at the same spot
    return null;
  }
  // ---- undo / save: parts only change through parameters, so snapshots carry just the parts that have some
  snapshot() { return JSON.stringify(this.undoJSON()); }
  stateJSON() { return { name: this.name, nextUid: this.nextUid, counters: this.counters, stdHidden: this.stdHidden, components: this.components, mates: this.mates, refDims: this.refDims || [], params: this.params || [] }; }
  undoJSON() { const partJson = {}; for (const e of Object.values(this.parts)) if (e.json && (e.json.params?.length || e.edited)) partJson[e.key] = e.json; return { ...this.stateJSON(), partJson }; }
  pushUndo(label) { this.undoStack.push({ label, s: this.snapshot() }); if (this.undoStack.length > 100) this.undoStack.shift(); this.redoStack = []; this.dirty = true; }
  applyState(s) { this.name = s.name; this.nextUid = s.nextUid; this.counters = s.counters || {}; this.stdHidden = s.stdHidden || this.stdHidden; this.components = s.components; this.mates = s.mates; this.refDims = s.refDims || []; this.params = s.params || []; let changed = false; for (const [k, json] of Object.entries(s.partJson || {})) { const e = this.parts[k]; if (!e || JSON.stringify(e.json) === JSON.stringify(json)) continue; e.json = json; e.edited = true; e.unsaved = true; this._letGo(k); this.lightParts?.delete(k); changed = true; } if (changed) { this._bake = new Map(); this._fid = new Map(); this._nextFid = 4096; } }
  undo() { const u = this.undoStack.pop(); if (!u) return false; this.redoStack.push({ label: u.label, s: this.snapshot() }); this.applyState(JSON.parse(u.s)); this.dirty = true; this.afterStep?.(this); return u.label; }
  redo() { const r = this.redoStack.pop(); if (!r) return false; this.undoStack.push({ label: r.label, s: this.snapshot() }); this.applyState(JSON.parse(r.s)); this.dirty = true; this.afterStep?.(this); return r.label; }
  toJSON() { return { format: '2DCADCAM-assembly', version: 1, units: 'mm', ...JSON.parse(JSON.stringify(this.stateJSON())), parts: this.parts, ...(this.notes ? { notes: this.notes } : {}) }; }
  /** With every part's saved solids, for the copies kept on this device (recent documents, the session). */
  keepJSON() { return this.solids.size ? { ...this.toJSON(), partSolids: Object.fromEntries([...this.solids].filter(([k]) => this.solidsOf(k)).map(([k, s]) => [k, s.S])) } : this.toJSON(); }
  /** The solids saved for a part, or null when there are none or the part has changed since. */
  solidsOf(key) { const s = this.solids.get(key); return s && (!s.sig || !this.parts[key]?.json || s.sig === partSig(this.parts[key].json)) ? s : null; }
  /** Set to Resolved: the part built from its features, its saved solids set aside. */
  resolvePart(key) { this.solids.delete(key); this.dropData(key); (this._resolve ||= new Set()).add(key); }
  loadJSON(j, keepStacks = false) {
    if (j.format !== '2DCADCAM-assembly') throw new Error('Not a 2DCAD assembly file');
    if (j.version > 1) throw new Error('This assembly was saved by a newer version of 2DCAD');
    this.parts = j.parts || {}; this.applyState(j); this._numeric = new Map(); this._data = new Map(); this._shown = null; this._bake = new Map(); this._fid = new Map(); this._nextFid = 4096;
    if (!keepStacks) { this.solids = new Map(Object.entries(j.partSolids || {}).map(([k, S]) => [k, { S, file: false, sig: j.parts?.[k]?.json ? partSig(j.parts[k].json) : null }])); this.lightParts = new Set(); this.undoStack = []; this.redoStack = []; this.notes = typeof j.notes === 'string' ? j.notes : ''; }
  }
}

/** Build the right document type from saved JSON. */
export function docFromJSON(j) { const d = j.format === '2DCADCAM-assembly' ? new AssemblyDoc() : new PartDoc(); d.loadJSON(j); return d; }

