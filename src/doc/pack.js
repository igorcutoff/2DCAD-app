// A finished build as plain data, and back (performance plan 2.B). The build runs where the exact engine is (a worker,
// later the native engine); the screen gets this: every body's display mesh, sketches, planes, axes, points, threads,
// errors and warnings, and for each exact body its flat faces' exact planes and its corners (so sketches drawn on the
// part still sit exactly flush with it). The exact solids themselves never leave the engine.
import * as THREE from 'three';
import { Frame } from '../util/math.js';
import { Sketch } from '../sketch/sketch.js';
import { BuildCtx, setPackedRefs } from './doc.js';
import { brepOf, exactRefs, exactMeasures, setPackedMeasures, displayMesh, imageQualityFactor, meshTogether } from '../geom/kernel.js';
import { packDisplay, unpackDisplay } from '../view/display.js';

const CLASSES = { Sketch, Frame }; /* class instances other than three.js values: their own fields are packed and the class restored. Known by the class itself, never its name: a minified bundle renames classes (the worker's Frame was called "o") */
const TAG = new Map(Object.entries(CLASSES).map(([k, C]) => [C, k]));
const KEYS = ['bodies', 'planes', 'axes', 'points', 'csys', 'sketches', 'curves', 'threads', 'knurls', 'errors', 'warnings', 'featBodies', 'blends'];

/** Any value as plain data (geometries, three.js values, Maps, Sets, known classes), its arrays listed for transfer: what packBuild uses, and the build worker for a preview's tool shapes. */
export function packValue(v, feats = null) { const K = packer(feats); return { data: K.P(v), transfer: K.transfer }; }
function packer(featList) {
  const transfer = []; const feats = new Set(featList || []); const path = [];
  const arr = (a) => { const c = a.slice(); transfer.push(c.buffer); return c; };
  const P = (v) => {
    if (v == null || typeof v !== 'object') return typeof v === 'function' ? undefined : v;
    if (ArrayBuffer.isView(v)) return arr(v);
    if (Array.isArray(v)) return v.map(P);
    if (v.isVector3) return { $: 'V3', a: [v.x, v.y, v.z] };
    if (v.isVector2) return { $: 'V2', a: [v.x, v.y] };
    if (v.isBox3) return { $: 'B3', a: [v.min.x, v.min.y, v.min.z, v.max.x, v.max.y, v.max.z] };
    if (v.isQuaternion) return { $: 'Q', a: [v.x, v.y, v.z, v.w] };
    if (v.isMatrix4) return { $: 'M4', a: [...v.elements] };
    if (v.isBufferGeometry) { const a = {}; for (const [k, x] of Object.entries(v.attributes)) a[k] = { a: arr(x.array), s: x.itemSize, n: x.normalized }; return { $: 'G', a, i: v.index ? arr(v.index.array) : null, g: v.groups.map((x) => ({ ...x })), u: P(v.userData) }; }
    if (v instanceof Map) return { $: 'M', e: [...v].map(([k, x]) => [P(k), P(x)]) };
    if (v instanceof Set) return { $: 'S', v: [...v].map(P) };
    if (feats.has(v)) return { $: 'F', u: v.uid }; /* a feature of the document: the screen has its own copy */
    const proto = Object.getPrototypeOf(v); const name = proto === Object.prototype || proto === null ? null : TAG.get(v.constructor) || null;
    if (!name && proto !== Object.prototype && proto !== null) throw new Error(`packBuild: no way to send a ${v.constructor?.name} (at ${path.join('.')})`);
    if (path.length > 40) throw new Error(`packBuild: too deep at ${path.join('.')}`);
    const f = {}; for (const k of Object.keys(v)) { if (k === 'doc') continue; path.push(k); const x = P(v[k]); path.pop(); if (x !== undefined) f[k] = x; }
    return name ? { $: 'C', c: name, f } : ('$' in v ? { $: 'O', f } : f);
  };
  return { P, arr, transfer, path };
}

/** The build as plain data, ready for postMessage. Typed arrays are copied (the engine keeps its build for the next rebuild); `transfer` lists their buffers. */
export function packBuild(ctx, opts = {}) {
  const { P, arr, transfer, path } = packer(ctx.doc?.features);
  const out = {}; meshTogether(ctx.bodies.map((b) => b.geom));
  /* a body's faces and edges and its shaded copy, kept from an earlier look at it, go below in compact form (or are worked out again on the screen), never as millions of small objects */
  const bare = (b) => { const { topo, dispGeom, ...r } = b; return r; };
  for (const k of KEYS) if (ctx[k] != null) { path.push(k); out[k] = P(k === 'bodies' ? ctx.bodies.map(bare) : ctx[k]); path.pop(); }
  out.refs = ctx.bodies.map((b, i) => { if (opts.refs?.[i]) return P(opts.refs[i]); /* a part shown from its file (doc/solids.js) */ const B = brepOf(b.geom); if (!B) return null; try { return P(exactRefs(B)); } catch { return null; } });
  out.measures = ctx.bodies.map((b) => exactMeasures(b.geom, true)); /* exact volume, centre, box and area, for the agent and Mass Properties */
  if (opts.topo) out.topos = ctx.bodies.map((b) => { try { return packTopo(ctx.topo(b), P, arr); } catch (e) { (out.topoErrors ||= []).push(String(e?.message || e)); return null; } }); /* the screen then works them out itself */ /* faces and edges made here, not again on the screen */
  if (opts.display) { const k = imageQualityFactor(ctx.doc?.imageQuality); out.disp = ctx.bodies.map((b) => { if (b.hidden) return null; try { return packDisplay(screenMesh(b.geom, k), transfer); } catch (e) { (out.topoErrors ||= []).push(String(e?.message || e)); return null; } }); } /* the shaded copy and its picking index made here too, at the part's Image Quality (plan 4.4) */
  return { data: out, transfer };
}

/** A body's mesh for the screen at Image Quality factor k (plan 4.4): its own mesh at the standard quality, else a copy made at k (the body's mesh unchanged); its own mesh again if that fails. */
export function screenMesh(g, k) { if (k === 1) return g; try { return displayMesh(g, k) || g; } catch (e) { console.warn('Image Quality: the screen copy failed, the standard mesh is shown', e); return g; } }

export function unpackValue(data, doc = null) { return unpacker(doc)(data); }
function unpacker(doc) {
  const byUid = new Map((doc?.features || []).map((f) => [f.uid, f]));
  const U = (v) => {
    if (v == null || typeof v !== 'object' || ArrayBuffer.isView(v)) return v;
    if (Array.isArray(v)) return v.map(U);
    switch (v.$) {
      case 'V3': return new THREE.Vector3(...v.a);
      case 'V2': return new THREE.Vector2(...v.a);
      case 'B3': return new THREE.Box3(new THREE.Vector3(v.a[0], v.a[1], v.a[2]), new THREE.Vector3(v.a[3], v.a[4], v.a[5]));
      case 'Q': return new THREE.Quaternion(...v.a);
      case 'M4': return new THREE.Matrix4().fromArray(v.a);
      case 'G': { const g = new THREE.BufferGeometry(); for (const [k, x] of Object.entries(v.a)) g.setAttribute(k, new THREE.BufferAttribute(x.a, x.s, x.n)); if (v.i) g.setIndex(new THREE.BufferAttribute(v.i, 1)); for (const x of v.g) g.addGroup(x.start, x.count, x.materialIndex); g.userData = U(v.u) || {}; return g; }
      case 'M': return new Map(v.e.map(([k, x]) => [U(k), U(x)]));
      case 'S': return new Set(v.v.map(U));
      case 'F': return byUid.get(v.u) || null;
      case 'C': { const o = Object.create(CLASSES[v.c].prototype); for (const [k, x] of Object.entries(v.f)) o[k] = U(x); return o; }
      case 'O': { const o = {}; for (const [k, x] of Object.entries(v.f)) o[k] = U(x); return o; }
      default: { const o = {}; for (const [k, x] of Object.entries(v)) o[k] = U(x); return o; }
    }
  };
  return U;
}
/** The build the screen uses, from packBuild's data: a BuildCtx of `doc` with mesh bodies. */
export function unpackBuild(data, doc) {
  const U = unpacker(doc);
  const ctx = new BuildCtx(doc);
  for (const k of KEYS) if (data[k] !== undefined) ctx[k] = U(data[k]);
  ctx.bodies.forEach((b, i) => { const R = data.refs?.[i]; if (R) setPackedRefs(b.geom, U(R)); const M = data.measures?.[i]; if (M) setPackedMeasures(b.geom, M); const T = data.topos?.[i]; if (T) b.topo = unpackTopo(T, U, b.geom); const D = data.disp?.[i]; if (D) b.dispGeom = unpackDisplay(D); });
  return ctx;
}

/** A body's faces and edges (geom/mesh.js topology, after doc.js exactTopo), as numbers: what there is one of per triangle
 *  or point goes as typed arrays; faces and edges (tens to hundreds) as they are. */
function packTopo(T, P, arr) {
  const nV = T.verts.length; const verts = new Float64Array(nV * 3); T.verts.forEach((v, i) => { verts[i * 3] = v.x; verts[i * 3 + 1] = v.y; verts[i * 3 + 2] = v.z; });
  const nT = T.triN.length; const triN = new Float64Array(nT * 3); T.triN.forEach((v, i) => { triN[i * 3] = v.x; triN[i * 3 + 1] = v.y; triN[i * 3 + 2] = v.z; });
  const S = T.smooth, ns = S.length; const sm = new Int32Array(ns * 5); S.forEach((e, i) => { sm.set([e.a, e.b, e.fid, e.t1 ?? -1, e.t2 ?? -1], i * 5); });
  const faces = [...T.faces.values()].map((F) => { const { tris, ...rest } = F; return { f: P(rest), tris: arr(Int32Array.from(tris)) }; });
  const pv = (list) => { const a = new Float64Array(list.length * 3); list.forEach((v, i) => { a[i * 3] = v.x; a[i * 3 + 1] = v.y; a[i * 3 + 2] = v.z; }); return arr(a); };
  const edges = T.edges.map((e) => { const { pts, ids, ...rest } = e; return { e: P(rest), pts: pv(pts), ids: arr(Int32Array.from(ids)) }; });
  return { verts: arr(verts), tv: arr(T.tv), triN: arr(triN), smooth: arr(sm), faces, edges, vertices: pv(T.vertices) };
}
function unpackTopo(D, U, geom) {
  const V3 = (a, i) => new THREE.Vector3(a[i * 3], a[i * 3 + 1], a[i * 3 + 2]); const list = (a) => { const out = new Array(a.length / 3); for (let i = 0; i < out.length; i++) out[i] = V3(a, i); return out; };
  const T = { verts: list(D.verts), tv: D.tv, faces: new Map(), edges: [], vertices: list(D.vertices), fattr: geom.attributes.faceId?.array };
  for (const { f, tris } of D.faces) { const F = U(f); F.tris = Array.from(tris); T.faces.set(F.id, F); }
  T.edges = D.edges.map(({ e, pts, ids }) => { const E = U(e); E.pts = list(pts); E.ids = Array.from(ids); return E; });
  /* one normal per triangle and the smooth joints between triangles: made only when something asks (silhouettes, fillet edges) */
  let triN = null; Object.defineProperty(T, 'triN', { enumerable: true, configurable: true, get: () => (triN ||= list(D.triN)), set: (v) => { triN = v; } });
  Object.defineProperty(T, 'packed', { value: { verts: D.verts, triN: D.triN, smooth: D.smooth }, writable: true, configurable: true }); /* the same as plain numbers, for the view's outlines (view/outline.js); not enumerable, so a changed copy of T never carries it */
  let smooth = null; Object.defineProperty(T, 'smooth', { enumerable: true, configurable: true, get: () => { if (smooth) return smooth; const n = T.triN, s = D.smooth; smooth = new Array(s.length / 5); for (let i = 0; i < smooth.length; i++) { const k = i * 5; smooth[i] = { a: s[k], b: s[k + 1], fid: s[k + 2], t1: s[k + 3], t2: s[k + 4], n1: n[s[k + 3]], n2: n[s[k + 4]] }; } return smooth; }, set: (v) => { smooth = v; } });
  return T;
}
