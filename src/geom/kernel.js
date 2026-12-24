// Exact geometry: OpenCascade (vendor/occt-kernel, LGPL-2.1, kept as separate files).
// Features the kernel covers (extrude, cut, revolve, fillet) build an exact solid. The rest of the app keeps working on
// triangles: every exact solid is turned into a mesh with the same face ids the mesh features would give it, and the
// exact solid rides along with that mesh (see brepOf). A feature that only knows meshes simply makes a new mesh, which
// has no exact solid, so from there on that body is a mesh body as before.
import * as THREE from 'three';
import { makeGeom, orient, exactAnswers } from './mesh.js';

let oc = null; let loading = null; let factory = null, wasmBytes = null, memory = null;
const KEY = '2dcadcam.exactKernel';
/** The kernel, once loaded; null while loading, when switched off, or where it cannot run. */
export const kernel = () => oc;

// ---------- the engine's working objects, freed when the call that made them ends ----------
/* Booleans, fillets, sewing, measures and the like each keep working copies of the shapes they were given inside the kernel's
   memory, and nothing freed them (the browser's own clean-up never did, tried 2026-12-22): every rebuild of an intake manifold left 400 MB
   behind. What they give back is always a copy, so they can go once the call is over; shapes themselves are never freed here. */
const TOOLS = /^(BRepAlgoAPI|BRepBuilderAPI|BRepOffsetAPI|BRepFilletAPI|BRepPrimAPI|BRepExtrema|BRepCheck|BRepMesh|BRepAdaptor|ShapeFix|ShapeUpgrade)_|^(GProp_GProps|TopExp_Explorer|STEPControl_Reader|STEPControl_Writer|GeomAPI_ProjectPointOnSurf)$/;
let MADE = [], inCall = 0;
function tidy(k) { for (const n of Object.keys(k)) { const C = k[n]; if (!TOOLS.test(n) || typeof C !== 'function') continue; const F = function (...a) { const o = new C(...a); if (inCall) MADE.push(o); return o; }; Object.setPrototypeOf(F, C); F.prototype = C.prototype; k[n] = F; } return k; }
/** An engine call that frees what it made when it ends; it must not return one of those objects. After a crash they are left alone: the kernel is started anew. */
function freeing(fn) {
  return (...a) => { const from = MADE.length; inCall++;
    try { return fn(...a); } catch (e) { if (e?.name === 'RuntimeError') { MADE.length = 0; broken = true; } throw e; }
    finally { inCall--; while (MADE.length > from) { const o = MADE.pop(); try { if (!o.isDeleted()) o.delete(); } catch { /* gone already */ } } } };
}

/** Loads the kernel once. Resolves to true, or null where it cannot run (the app then works on meshes alone, as before); kernel() gives it.
 *  Not to the kernel itself: this promise is kept (here, and by the build worker), and holding the first kernel would keep it and all its
 *  memory alive after the first restart (on the iPad the page then ran out of memory, 2026-12-18). */
export function loadKernel() {
  if (loading) return loading;
  let off = false; try { off = globalThis.localStorage?.getItem(KEY) === '0'; } catch { /* no storage */ }
  if (off) return (loading = Promise.resolve(null));
  const base = new URL('../../vendor/occt-kernel/', import.meta.url).href;
  loading = (async () => {
    if (globalThis.process?.versions?.node && base.startsWith('file:')) { const m = await import(base + 'replicad_single.js'); factory = () => m.default(); oc = tidy(await factory()); memory = oc.wasmMemory || null; return oc ? true : null; }
    const get = async (name, how) => { const r = await fetch(base + name); if (!r.ok) throw new Error(`${name}: ${r.status}`); return r[how](); };
    const [js, wasm] = await Promise.all([get('replicad_single.js', 'text'), get('replicad_single.wasm', 'arrayBuffer')]);
    const url = URL.createObjectURL(new Blob([js], { type: 'text/javascript' })); // the module is fetched, so it also loads from the one-file version of the app
    const m = await import(/* @vite-ignore */ url); URL.revokeObjectURL(url);
    wasmBytes = wasm; factory = () => m.default({ instantiateWasm: (imports, done) => { WebAssembly.instantiate(wasmBytes, imports).then((r) => { memory = Object.values(r.instance.exports).find((x) => x instanceof WebAssembly.Memory) || null; done(r.instance); }, (e) => console.warn('Exact geometry kernel:', e)); return {}; } });
    oc = tidy(await factory());
    return oc ? true : null;
  })().catch((e) => { console.warn('Exact geometry kernel not available, using meshes:', e); oc = null; return null; });
  return loading;
}

/** How much memory the kernel holds, in MB (it never gives any back by itself). */
export const kernelMB = () => { const b = memory?.buffer || oc?.wasmMemory?.buffer; return b ? b.byteLength / 1048576 : (oc?.HEAPU8 ? oc.HEAPU8.length / 1048576 : 0); };
/** Starts a fresh kernel and lets the old one go with all its memory. Exact solids made by the old one are forgotten: their bodies carry on as meshes until the next rebuild makes them again,
 *  unless `keep` (a Set of meshes) is given: then each one's exact solid is saved first and read back into the new kernel when it is next asked for (kept across a restart, below). Returns whether all of them were saved. */
export async function restartKernel(keep = null) {
  if (!factory) return false; const saved = keep ? saveForRestart(keep) : false;
  const fresh = tidy(await factory()); MADE = []; oc = fresh; memory = oc.wasmMemory || memory; BREP = new WeakMap(); LATER = new WeakMap(); GEN++; failsAtStart = failures; broken = false;
  if (!saved) { SAVED = new WeakMap(); unkeptGen = GEN; } return saved;
}

// ---------- exact solids ride along with their meshes ----------
let BREP = new WeakMap();
/** Counts kernel restarts: builds made before one lost their exact solids, so they must not be reused (Test 15, T15-10). */
let GEN = 0; export const kernelGen = () => GEN;
/** The exact solid a mesh was made from, if any: { shape, faces: [{ face, id }] }. One kept across a restart is read back here, the first time it is asked for. */
export const brepOf = (g) => (g && (NBREP.get(g) || BREP.get(g) || (SAVED.has(g) ? restoreSaved(g) : null))) || null;

// ---------- kept across a restart (performance plan 2.C part 2, 2.1.6) ----------
/* Before a restart for memory, the build worker has every exact solid its kept builds hold saved as binary BREP, outside the
   kernel's memory (the text format cannot be read back: this kernel build has no BRep_Builder). Each is read back into the
   new kernel the first time something asks for it (brepOf), onto the same mesh, so every reference to the mesh stays good
   and a kept build goes on from where it was instead of being made again from feature 1. Measured on an intake manifold (56 features):
   32 solids saved in 18 ms, 4.3 MB; each read back in 1-3 ms with the same faces, volume and face order, against 7.8 s
   for the full rebuild (native-engine/tools/brep-keep.mjs). Faces are put back by their place among the solid's faces. */
let SAVED = new WeakMap(); let unkeptGen = 0; const COARSE = new WeakSet();
export const keptStats = { saved: 0, savedMs: 0, savedBytes: 0, restored: 0, restoredMs: 0, failed: 0 };
/** Whether builds made under kernel generation `gen` still have their exact solids (every restart since kept them). */
export const keptThrough = (gen) => gen >= unkeptGen;
function saveForRestart(geoms) {
  const t0 = performance.now(); const next = new WeakMap();
  try {
    for (const g of geoms) {
      if (!g || next.has(g)) continue; const B = BREP.get(g); if (!B) { if (SAVED.has(g)) next.set(g, SAVED.get(g)); continue; } /* not read back since an earlier restart: still saved */
      const L = facesOf(B.shape); const faces = B.faces.map(({ face, id }) => { const i = L.findIndex((f) => f.IsSame(face)); if (i < 0) throw new Error('a face is not in its solid'); return { i, id, rev: face.Orientation() !== L[i].Orientation() }; });
      const f = '/kept.bin'; oc.BinTools.Write(B.shape, f, range()); const bytes = oc.FS.readFile(f).slice(); oc.FS.unlink(f);
      next.set(g, { bytes, n: L.length, faces, coarse: COARSE.has(g) }); keptStats.saved++; keptStats.savedBytes += bytes.length;
    }
  } catch (e) { console.warn('saving the exact solids before the restart failed:', e); globalThis.cad2dLog?.(`engine restart: the exact solids could not be kept (${e?.message || e}); the next build makes them again`); return false; }
  SAVED = next; keptStats.savedMs += performance.now() - t0; return true;
}
function restoreSaved(g) {
  const S = SAVED.get(g); SAVED.delete(g); if (!oc) return null; const t0 = performance.now();
  try {
    const f = '/kept.bin'; oc.FS.writeFile(f, S.bytes); const shape = new oc.TopoDS_Shape(); oc.BinTools.Read(shape, f, range()); oc.FS.unlink(f);
    const L = facesOf(shape); if (L.length !== S.n) throw new Error(`${L.length} faces read back, ${S.n} saved`);
    const B = { shape, faces: S.faces.map(({ i, id, rev }) => ({ face: rev ? oc.TopoDS.Face(L[i].Reversed()) : L[i], id })), mendTried: true };
    BREP.set(g, B); if (!isMeshed(g)) meshLater(g, B, S.coarse); keptStats.restored++; keptStats.restoredMs += performance.now() - t0; return B;
  } catch (e) { keptStats.failed++; failures++; console.warn('reading back a kept exact solid failed:', e); globalThis.cad2dLog?.(`engine restart: a kept exact solid could not be read back (${e?.message || e})`); return null; } /* counted as a failure: the worker then starts afresh without keeping and does the work again */
}

// ---------- the native engine (performance plan 2.D.5) ----------
/* With the Native Engine setting on, the build worker builds a part on the native engine (native-engine/, reached through
   geom/native.js) when it can. Its exact solids then live there, known by number: a solid here is { nid, faces: [{ id }]
   (each face's name, in the solid's own order), native: true, eng }. Every export the native engine has goes there through
   `benched` (the same calls the test bench replays and found the same: plan 2.D.3/2.D.4). Any other export called while a
   part builds natively, or given a native solid, throws NotNative and marks the build (nativeAborted): the worker then
   builds the part again here, from the start. Native solids are freed in the engine when nothing here holds them. */
let NAT = null; let natAborted = null; const NBREP = new WeakMap(); const natFreed = [];
const natGone = typeof FinalizationRegistry !== 'undefined' ? new FinalizationRegistry(({ eng, nid }) => natFreed.push({ eng, nid })) : null;
export class NotNative extends Error { constructor(what) { super(`${what}: not in the native engine yet`); this.notNative = true; } }
/** The engine the next builds go to (geom/native.js nativeEngine), or null for this one. */
export function useNative(engine) { NAT = engine; natAborted = null; natStopped = null; }
let natStopped = null, natStep = null;
/** What the build was doing when the native engine process stopped ('building <feature>' or 'drawing the part'; it was started again, its solids gone: plan 3.4.3), or null. */
export const nativeStopped = () => natStopped;
/** The feature being built now (doc.js), or null past the features: named if the engine stops. */
export function buildingStep(name) { natStep = name; }
const engineStopped = () => { natStopped = natStopped || (natStep ? `building ${natStep}` : 'drawing the part'); };
export const nativeOn = () => !!NAT;
/** The native engine's memory and the computer's: { mb, ram_mb, solids }, or null (doc.js keeps old builds while it is under a share of the RAM, plan 3.2.4). */
export function nativeMemory() { if (!NAT || natAborted) return null; try { return NAT.engineStats(); } catch { return null; } }
/** Why the build could not stay on the native engine (null when it did). */
export const nativeAborted = () => natAborted;
export const isNativeSolid = (X) => X != null && X.nid != null;
const isNat = isNativeSolid;
function notNative(what) { natAborted = natAborted || what; throw new NotNative(what); }
function natSend(eng, fn, args) {
  if (natAborted && eng === NAT) throw new NotNative(natAborted);
  let free = null; if (natFreed.length) { const mine = natFreed.filter((x) => x.eng === eng); if (mine.length) { for (const x of mine) natFreed.splice(natFreed.indexOf(x), 1); free = mine.map((x) => x.nid); } } /* sent along with this call: one call fewer (Windows' 18d report: each call costs there) */
  try { return eng.call(fn, args, free); }
  catch (e) { if (e.failed) throw e; /* an exact operation that failed: as this engine throws */ if (eng === NAT) { if (e.engine || !('failed' in e)) engineStopped(); notNative(`the native engine (${e.message})`); } throw e; } /* the engine stopped or cannot be reached: its solids are gone */
}
function natSolid(eng, r) { const X = { nid: r.id, faces: r.ids.map((id) => ({ id })), native: true, eng, vol: r.volume ?? null, box: r.box ?? null, loose: r.loose ?? true, asked: new Map() }; /* vol, asked: answers kept (a solid does not change, but for mending and renaming, which clear them); loose: meshing will mend it */ natGone?.register(X, { eng, nid: r.id }); return X; }
const V3n = (a) => a && new THREE.Vector3(a[0], a[1], a[2]);
/** A native answer as this engine gives it (the bench's plain data back to three.js values). */
function natValue(name, v) {
  if (v == null) return v;
  if (name === 'planeOfFace') return v.planar ? { planar: true, normal: V3n(v.normal), d: v.d, point: V3n(v.point) } : { planar: false };
  if (name === 'exactRefs') return { pts: v.pts.map(V3n), planes: new Map(v.planes.map(([id, q]) => [id, { o: V3n(q.o), n: V3n(q.n) }])) };
  if (name === 'circlesOf') return v.map((q) => ({ c: V3n(q.c), n: V3n(q.n), r: q.r }));
  if (name === 'boxExact') return new THREE.Box3(V3n(v[0]), V3n(v[1]));
  if (name === 'edgeBetween') return { nedge: v }; /* a place among the solid's edges */
  return v;
}
/** A ported export called while the part builds natively: its solids (the first n arguments) by number, the rest as the bench records them. */
function natRun(name, n, a, argsOf, solid) {
  const S = a.slice(0, n); if (!S.every(isNat)) notNative(`${name} on a solid made in the browser engine`); if (globalThis.__notNativeTest === name) notNative(`${name} (test)`);
  if (name === 'booleanExact' && globalThis.__failExact?.(a[2]?.op)) throw Object.assign(new Error('The exact boolean failed'), { forced: true, failed: true }); /* tests: a forced failure, as the browser engine gives it (plan 3.4: one set of tests for both engines) */
  const eng = S[0]?.eng || NAT; const place = (e) => (e && typeof e === 'object' ? e.nedge : e); const args = name === 'filletExact' ? [a[n].map(place), ...a.slice(n + 1)] : name === 'chamferExact' ? [a[n].map((x) => [place(x.edge), x.faceId, x.d1, x.d2]), a[n + 1]] : argsOf(a.slice(n), S); /* edgeBetween's answers as their places */ /* a native fillet's edges are already places among the solid's edges (exactFilletPicks) */
  if (!solid && n === 1) { /* a question about one solid: asked before, answered from memory (fewer calls) */
    const X = S[0]; if (name === 'volumeOf' && !(Array.isArray(args) ? args[0] : args) && X.vol != null) return X.vol; /* the volume the engine sent with the solid, measured as volumeOf does */
    if (name === 'boxExact' && X.box) return natValue(name, X.box); /* and its box, as boxExact makes it */
    const key = name + JSON.stringify(args); if (X.asked?.has(key)) return natValue(name, X.asked.get(key));
    const r = natSend(eng, 'run', { fn: name, ids: [X.nid], args }); X.asked?.set(key, r.value); return natValue(name, r.value); }
  const r = natSend(eng, 'run', { fn: name, ids: S.map((x) => x.nid), args });
  return solid ? natSolid(eng, r) : natValue(name, r.value);
}
/** Faces renamed in place (doc.js joinFlushFaces): a native solid's engine is told. */
export function facesRenamed(B) { if (isNat(B)) { natSend(B.eng, 'rename', { id: B.nid, ids: B.faces.map((x) => x.id) }); B.asked?.clear(); } }
/** Exports the native engine does not have: they give the build back to this engine. */
function natGuard(what, ...solids) { if (NAT || solids.some(isNat)) notNative(what); }

// ---------- solids to and from a part file (performance plan 5.1, doc/solids.js) ----------
/** Changes when solids made before are no longer in the engine in use: another engine, or this one started afresh. */
export const engineMark = () => NAT || GEN;
/** An exact solid as bytes (binary BREP, the same in both engines) with its faces' names by place: { bytes, n, faces: [{ i, id, rev }] }. */
export function saveSolid(X) {
  if (isNat(X)) return X.eng.get(X.nid, true);
  try { oc.BRepTools.Clean(X.shape, false); } catch { /* written with them */ } /* its triangles are not needed in the file (they were read off already) and are 7 times the solid itself */
  const L = facesOf(X.shape), by = new Map(); L.forEach((f, i) => { const h = hashOf(f); if (by.has(h)) by.get(h).push(i); else by.set(h, [i]); }); const faces = X.faces.map(({ face, id }) => { const i = by.get(hashOf(face))?.find((k) => L[k].IsSame(face)) ?? -1; if (i < 0) throw new Error('a face is not in its solid'); return { i, id, rev: face.Orientation() !== L[i].Orientation() }; });
  const f = '/save.bin'; oc.BinTools.Write(X.shape, f, range()); const bytes = oc.FS.readFile(f).slice(); oc.FS.unlink(f); return { bytes, n: L.length, faces };
}
/** The solid read back into the engine in use. Throws when it does not come back whole. */
export function loadSolid(S) {
  if (NAT) { let r; try { r = NAT.call('put', { brep: NAT.b64(S.bytes), n: S.n, faces: S.faces }); } catch (e) { if (e.engine || !('failed' in e)) natSend(NAT, 'put', { brep: '', n: 0, faces: [] }); /* the engine itself stopped: said the usual way */ throw new Error(e.message); } /* a damaged solid is no fault of the engine: the build stays on it */ const X = natSolid(NAT, { id: r.id, ids: S.faces.map((x) => x.id) }); X.mendTried = true; return X; }
  if (!oc) throw new Error('no exact engine'); const f = '/save.bin'; oc.FS.writeFile(f, S.bytes); const shape = new oc.TopoDS_Shape(); oc.BinTools.Read(shape, f, range()); oc.FS.unlink(f);
  const L = facesOf(shape); if (L.length !== S.n) throw new Error(`${L.length} faces read back, ${S.n} saved`);
  return { shape, faces: S.faces.map(({ i, id, rev }) => ({ face: rev ? oc.TopoDS.Face(L[i].Reversed()) : L[i], id })), mendTried: true };
}
// ---------- STEP (performance plan 3.1.5, io/stepexact.js) ----------
/** Exact solids as one STEP part, written by the engine they are in: { bytes, counts } (counts: how many solids each has). schema: 'AP214' or 'AP242'. */
export function stepWrite(Xs, schema) {
  if (Xs.some(isNat)) { if (!Xs.every(isNat)) notNative('STEP of a solid made in the browser engine'); return stepBytes(natSend(Xs[0].eng, 'stepOut', { ids: Xs.map((x) => x.nid), schema })); }
  if (NAT) notNative('STEP of a solid made in the browser engine');
  const c = new oc.TopoDS_Compound(), b = new oc.TopoDS_Builder(); b.MakeCompound(c); const counts = Xs.map((X) => { let n = 0; each(X.shape, oc.TopAbs_ShapeEnum.TopAbs_SOLID, () => n++); b.Add(c, X.shape); return n; });
  const w = new oc.STEPControl_Writer(); oc.Interface_Static.SetCVal('write.step.schema', schema === 'AP242' ? 'AP242DIS' : 'AP214IS'); oc.Interface_Static.SetIVal('write.step.assembly', 0); /* the settings exist once a writer does; 0: one part with all its solids, not an assembly */
  const ok = (s) => { const v = s?.value ?? s; return v === 'IFSelect_RetDone' || v === 1; }; const f = '/out.step';
  if (!ok(w.Transfer(c, oc.STEPControl_StepModelType.STEPControl_AsIs, true, range())) || !ok(w.Write(f))) throw new Error('the engine could not write the STEP file');
  const bytes = oc.FS.readFile(f).slice(); oc.FS.unlink(f); return { bytes, counts };
}
const unb64 = (t) => { const s = atob(t); const u = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) u[i] = s.charCodeAt(i); return u; };
const stepBytes = (r) => ({ bytes: unb64(r.step), counts: r.counts });
/**
 * [faces, edges] listed by a STEP file over 1 MB with free-form faces and no curves on them, else null. Such a file (a lead screw: 17 s of its 21) is read
 * at 0.0001 mm first: at its own 0.00001 nearly every point of a long edge was searched for over the whole surface. Used only when that gives every face
 * and edge the file lists, and valid solids; else the file is read as always (2026-12-23).
 */
function denseStep(bytes) { if (bytes.length < 1e6) return null; const t = new TextDecoder('latin1').decode(bytes); return t.includes('PCURVE') || !t.includes('B_SPLINE_SURFACE') ? null : [t.match(/ADVANCED_FACE/g)?.length || 0, t.match(/(?<![A-Z_])EDGE_CURVE/g)?.length || 0]; }
function stepSolids(file, val) {
  const r = new oc.STEPControl_Reader(), S = oc.Interface_Static, out = []; S.SetIVal('read.precision.mode', val ? 1 : 0); if (val) S.SetRVal('read.precision.val', val); /* the settings exist once a reader does */
  try { r.ReadFile(file); for (let i = 1, n = r.NbRootsForTransfer(); i <= n; i++) r.TransferRoot(i, range()); } finally { S.SetIVal('read.precision.mode', 0); }
  for (let i = 1, n = r.NbShapes(); i <= n; i++) each(r.Shape(i), oc.TopAbs_ShapeEnum.TopAbs_SOLID, (x) => out.push(x)); return out;
}
/** The solids of a STEP file, in millimetres: [{ bytes (binary BREP), n (faces), volume, box }]. eng: read by the native engine. */
export function stepRead(bytes, eng = null, mesh = false) { /* mesh: each solid's triangles too, as { pos, face } (9 numbers a triangle; the place of its face among the solid's) */
  const named = (S) => Array.from({ length: S.n }, (_, i) => ({ i, id: i + 1, rev: false }));
  if (eng) return eng.call('stepIn', { step: eng.b64(bytes) }).solids.map((s) => { const S = { ...s, bytes: unb64(s.brep), brep: undefined }; if (mesh) { const id = eng.put({ bytes: S.bytes, n: S.n, faces: named(S) }); try { const m = eng.mesh(id, true); S.pos = Float32Array.from(m.pos); S.face = Int32Array.from(m.ids, (x) => x - 1); } finally { eng.free([id]); } } return S; });
  const f = '/in.step'; oc.FS.writeFile(f, bytes); const out = []; let L = null; const want = denseStep(bytes);
  if (want) try { L = stepSolids(f, 1e-4); const sum = (k) => L.reduce((n, x) => n + k(x), 0); if (!L.length || sum((x) => facesOf(x).length) !== want[0] || sum((x) => benchEdges({ shape: x }).length) !== want[1] || !L.every((x) => isValidExact({ shape: x }))) L = null; } catch { L = null; }
  if (want) globalThis.cad2dLog?.(`STEP: a dense free-form file, read ${L ? 'the quick way' : 'as always (the quick way lost faces or edges)'}`);
  if (!L) L = stepSolids(f, 0); oc.FS.unlink(f); L.forEach((x) => { const X = { shape: x, faces: [] }; const S = saveSolid(X), B = boxExact(X); out.push({ bytes: S.bytes, n: S.n, volume: volumeOf(X), box: [...B.min.toArray(), ...B.max.toArray()] }); });
  if (mesh && !NAT) for (const S of out) { const g = meshExact(loadSolid({ bytes: S.bytes, n: S.n, faces: named(S) }), true), f = g.attributes.faceId.array; S.pos = Float32Array.from(g.attributes.position.array); S.face = Int32Array.from({ length: f.length / 3 }, (_, i) => f[3 * i] - 1); }
  return out;
}
/** Ties mesh `g` to the exact solid it was made from. */
export function bindSolid(g, X, coarse = false) { (isNat(X) ? NBREP : BREP).set(g, X); if (coarse) COARSE.add(g); }
/** How a solid is meshed: coarse all over (a thread's tool), and which of its faces are always coarse (thread flanks, knurls). */
export const coarseOf = (g, X) => ({ coarse: COARSE.has(g), ids: coarseIdsOf(X) });
export const markCoarse = (ids) => { for (const i of ids) COARSE_IDS.add(i); };

// ---------- small helpers ----------
const P = (v) => new oc.gp_Pnt(v.x, v.y, v.z);
const range = () => new oc.Message_ProgressRange();
const listOf = (l) => { const c = new oc.NCollection_List_TopoDS_Shape(l); const n = c.Size(); const out = []; for (let i = 0; i < n; i++) { out.push(c.First()); c.RemoveFirst(); } return out; };
function each(shape, type, fn) { const ex = new oc.TopExp_Explorer(shape, type, oc.TopAbs_ShapeEnum.TopAbs_SHAPE); for (; ex.More(); ex.Next()) fn(ex.Current()); }
const hashOf = (f) => oc.ReplicadShapeHasher.HashCode(f, 2147483647); /* the same for two that are IsSame */
const facesOf = (shape) => { const out = [], by = new Map(); each(shape, oc.TopAbs_ShapeEnum.TopAbs_FACE, (x) => { const f = oc.TopoDS.Face(x); const h = hashOf(f), B = by.get(h); if (!B) by.set(h, [f]); else if (B.some((g) => g.IsSame(f))) return; else B.push(f); out.push(f); }); return out; }; /* found by hash: compared one with every other, a knurl's 9,828 faces took 5 s */
/** Finds a face's entry in a list of { face, ... } by hash: the first one that is the same face, as list.find(IsSame) gives, without comparing it with every other (a knurl's 9,828 faces: 10 s of a 20 s cut). */
const faceFinder = (list) => { const by = new Map(); for (const x of list) { const h = hashOf(x.face), B = by.get(h); if (B) B.push(x); else by.set(h, [x]); } return (face) => by.get(hashOf(face))?.find((x) => x.face.IsSame(face)); };
/** Names each face of a result after the face it came from. */
function carry(op, inputs, result) {
  const pairs = [];
  for (const { face, id } of inputs) { if (op.IsDeleted(face)) continue; const mod = listOf(op.Modified(face)); if (mod.length) for (const m of mod) pairs.push({ face: m, id }); else pairs.push({ face, id }); }
  const find = faceFinder(pairs); return facesOf(result).map((face) => ({ face, id: find(face)?.id ?? 0 }));
}
/** Volume. precise: adaptive integration (to 1e-3), for when the quick one may be out (it was 1 mm³ out on a part walled by splines, and the cut check refused a right cut); it can take a minute on offset spline walls, so it is only asked for when the quick numbers do not add up. */
const packedMeasures = new WeakMap();
/** A body built elsewhere (the build worker, plan 2.B) carries the volume and box its exact solid had there. */
export function setPackedMeasures(g, m) { packedMeasures.set(g, m); }
/** A body's exact volume, centre of mass ([x, y, z]) and box ([minX, minY, minZ, maxX, maxY, maxZ]), and with `area` its surface area: from its exact solid here, or as measured where it was built; null when it has neither (a mesh body). The centre comes with the volume at no cost; the area takes as long again (0.15 s on an intake manifold), so it is only worked out when asked for (Mass Properties, and always in the build worker, where it is off the screen). */
export function exactMeasures(g, area = false) {
  const P = packedMeasures.get(g); if (P && (!area || P.area != null)) return P;
  const X = brepOf(g); if (isNat(X)) { try { const m = natSend(X.eng, 'measure', { id: X.nid, area }); return { volume: m.volume, centre: m.centre, box: m.box, area: area ? m.area : null }; } catch { return P || null; } }
  if (!X || !oc) return P || null;
  let volume = null, centre = null, box = null, A = null;
  try { const h = new oc.GProp_GProps(); oc.BRepGProp.VolumeProperties(X.shape, h, false, false, false); volume = h.Mass(); const m = h.CentreOfMass(); centre = [m.X(), m.Y(), m.Z()]; if (!centre.every(Number.isFinite)) centre = null; } catch { /* none */ } /* the same call volumeOf makes */
  try { const b = new oc.Bnd_Box(); oc.BRepBndLib.AddOptimal(X.shape, b, false, false); if (!b.IsVoid()) { const lo = b.CornerMin(), hi = b.CornerMax(); box = [lo.X(), lo.Y(), lo.Z(), hi.X(), hi.Y(), hi.Z()]; } } catch { /* none */ }
  if (area) try { const h = new oc.GProp_GProps(); oc.BRepGProp.SurfaceProperties(X.shape, h, false, false); A = h.Mass(); if (!Number.isFinite(A)) A = null; } catch { /* none */ }
  return { volume, centre, box, area: A };
}
/** The volume and centre of mass Mass Properties shows: { volume, centre }, or null when the careful way gives nothing. The quick way
 *  (exactMeasures, volumeOf) takes a fixed number of points on each face: exact on planes and cylinders, but 4 to 15 mm³ too high on
 *  an intake manifold's spline rounds and 0.4% (centre 0.16 mm off) on a shelled spline part. This one agrees with finer and finer meshes to 1 in
 *  100,000, but took 24 s on that shell: only when asked for, in the build worker. Two measures, each where it is right (2026-12-22):
 *  curved faces with the Gauss-Kronrod one (the one with an error limit was 7% off on a spline-sided block), flat faces from their area
 *  with an error limit. A round's edge on a flat face can be stored with its points bunched up, and how depends on the edge the round was
 *  started from: the Gauss-Kronrod measure, over all faces, then gave an intake manifold's R3 fillet 1163 to 1197 mm³ for one and the same shape.
 *  kernel_native.py careful_props. */
export function carefulMeasures(X) {
  if (isNat(X)) { const m = natSend(X.eng, 'careful', { id: X.nid }); return m.volume == null ? null : m; }
  if (!X || !oc) return null; const out = (g) => { const c = g.CentreOfMass(); return { volume: g.Mass(), centre: [c.X(), c.Y(), c.Z()] }; };
  const h = new oc.GProp_GProps(); oc.BRepGProp.VolumeProperties(X.shape, h, false, false, false); const q = out(h);
  const r = curvedAndFlat(X.shape); if (!r) return null;
  if (!(r.volume > 0) || ![r.volume, ...r.centre].every(Number.isFinite)) return null; return Math.abs(r.volume - q.volume) <= 1e-9 * q.volume ? q : r;
}
/** Area and centroid of a flat face whose edges do not quite meet: a chamfer or round that runs over a slight corner leaves gaps of 0.01 mm there, covered by a loose vertex. The
 *  kernel measures along the edges as they are, so the outline is not closed and the answer depends on where it stands (a rail's end 0.44 mm² too small: 7 mm³). Here each edge is
 *  joined to its corner points, which closes it. null when every corner is tight. kernel_native.py loose_flat. */
const GAUSS8 = [[0.1834346424956498, 0.362683783378362], [0.525532409916329, 0.3137066458778873], [0.7966664774136267, 0.2223810344533745], [0.9602898564975363, 0.1012285362903763]].flatMap(([x, w]) => [[x, w], [-x, w]]);
function looseFlat(f, X, Y) {
  const T = oc.TopAbs_ShapeEnum, O = oc.TopAbs_Orientation; let loose = 0, o = null; each(f, T.TopAbs_VERTEX, (x) => { const v = oc.TopoDS.Vertex(x); loose = Math.max(loose, oc.BRep_Tool.Tolerance(v)); if (!o) { const p = oc.BRep_Tool.Pnt(v); o = [p.X(), p.Y(), p.Z()]; } }); if (!(loose > 1e-4)) return null;
  const x3 = [X.X(), X.Y(), X.Z()], y3 = [Y.X(), Y.Y(), Y.Z()], at = (p) => { const d = [p.X() - o[0], p.Y() - o[1], p.Z() - o[2]]; return [d[0] * x3[0] + d[1] * x3[1] + d[2] * x3[2], d[0] * y3[0] + d[1] * y3[1] + d[2] * y3[2]]; }, dir = (p) => [p.X() * x3[0] + p.Y() * x3[1] + p.Z() * x3[2], p.X() * y3[0] + p.Y() * y3[1] + p.Z() * y3[2]];
  let A = 0, Mx = 0, My = 0; const add = ([x, y], [dx, dy], w) => { A += ((x * dy - y * dx) * w) / 2; Mx += (x * x * dy * w) / 2; My -= (y * y * dx * w) / 2; };
  const straight = (a, b, s) => { const d = [b[0] - a[0], b[1] - a[1]]; for (const [g, w] of GAUSS8) add([a[0] + (d[0] * (1 + g)) / 2, a[1] + (d[1] * (1 + g)) / 2], d, (s * w) / 2); };
  each(f, T.TopAbs_EDGE, (x) => { const e = oc.TopoDS.Edge(x), way = e.Orientation(); if (oc.BRep_Tool.Degenerated(e) || (way !== O.TopAbs_FORWARD && way !== O.TopAbs_REVERSED)) return; const s = way === O.TopAbs_REVERSED ? -1 : 1, F = oc.TopoDS.Edge(e.Oriented(O.TopAbs_FORWARD));
    const c = new oc.BRepAdaptor_Curve(F), t0 = c.FirstParameter(), t1 = c.LastParameter(), a = at(c.Value(t0)), b = at(c.Value(t1)); let v0 = a, v1 = b; each(F, T.TopAbs_VERTEX, (y) => { const v = oc.TopoDS.Vertex(y), q = at(oc.BRep_Tool.Pnt(v)); if (v.Orientation() === O.TopAbs_FORWARD) v0 = q; else if (v.Orientation() === O.TopAbs_REVERSED) v1 = q; }); straight(v0, a, s); straight(b, v1, s);
    const K = oc.GeomAbs_CurveType, kind = c.GetType(); if (kind === K.GeomAbs_Line) { straight(a, b, s); return; } const n = kind === K.GeomAbs_Circle ? 4 : 32, h = (t1 - t0) / n, p = new oc.gp_Pnt(0, 0, 0), v = new oc.gp_Vec(0, 0, 0);
    for (let i = 0; i < n; i++) for (const [g, w] of GAUSS8) { c.D1(t0 + h * (i + (1 + g) / 2), p, v); add(at(p), dir(v), (s * w * h) / 2); } });
  if (!(Math.abs(A) > 0)) return null; const cx = Mx / A, cy = My / A; return { A: Math.abs(A), c: [0, 1, 2].map((i) => o[i] + cx * x3[i] + cy * y3[i]) };
}
/** Gauss points and weights on -1..1, by how many. */
const GAUSS = { 2: [[0.5773502691896257, 1], [-0.5773502691896257, 1]], 3: [[0, 0.8888888888888888], [0.7745966692414834, 0.5555555555555556], [-0.7745966692414834, 0.5555555555555556]], 4: [[0.3399810435848563, 0.6521451548625461], [0.8611363115940526, 0.3478548451374538]].flatMap(([x, w]) => [[x, w], [-x, w]]), 6: [[0.2386191860831969, 0.467913934572691], [0.6612093864662645, 0.3607615730481386], [0.932469514203152, 0.1713244923791704]].flatMap(([x, w]) => [[x, w], [-x, w]]), 8: GAUSS8 };
const LONG = 24, LONG_MOST = 3e6; /* pieces from which a face is measured here; the most points one face may take (about 10 s in the browser engine) */
/** A curved face the kernel measures wrong: a long thread's (hundreds of spans), or one with an edge stored in hundreds of tiny pieces, which the kernel takes for one smooth piece (a lead screw read
 *  0.7 % too high quick and 3.5 mm³ too high careful). Its edges and their pieces, or null for any other face. kernel_native.py long_face. */
function longFace(f, A) {
  const K = oc.GeomAbs_SurfaceType, T = oc.TopAbs_ShapeEnum, O = oc.TopAbs_Orientation, kind = A.GetType(), spline = kind === K.GeomAbs_BSplineSurface; if (!spline && ![K.GeomAbs_Cylinder, K.GeomAbs_Cone, K.GeomAbs_Sphere, K.GeomAbs_Torus].includes(kind)) return null;
  let ku = [], kv = []; if (spline) { const b = A.BSpline(); for (let i = 1; i <= b.NbUKnots(); i++) ku.push(b.UKnot(i)); for (let i = 1; i <= b.NbVKnots(); i++) kv.push(b.VKnot(i)); }
  const v = kind === K.GeomAbs_Cylinder || kind === K.GeomAbs_Cone || (spline && kv.length < ku.length), ki = v ? kv : ku, ko = v ? ku : kv; /* v: the short way across the face is v, else u */
  const G = oc.TopoDS.Face(f.Oriented(O.TopAbs_FORWARD)), edges = []; let most = ko.length;
  each(G, T.TopAbs_EDGE, (x) => { const e = oc.TopoDS.Edge(x), way = e.Orientation(); if (way !== O.TopAbs_FORWARD && way !== O.TopAbs_REVERSED) return; const c = new oc.BRepAdaptor_Curve2d(e, G), a = c.FirstParameter(), b = c.LastParameter(), k = c.GetType(), C = oc.GeomAbs_CurveType; let br = [a, b], n = 0;
    if (k === C.GeomAbs_BSplineCurve) { const q = c.BSpline(); n = q.NbKnots(); br = [a, ...Array.from({ length: n }, (_, i) => q.Knot(i + 1)).filter((t) => t > a && t < b), b]; } most = Math.max(most, n); edges.push({ c, br, n, line: k === C.GeomAbs_Line, s: way === O.TopAbs_REVERSED ? -1 : 1 }); });
  if (most < LONG || !edges.length) return null; const at = (e, t) => { const q = e.c.Value(t); return v ? [q.Y(), q.X()] : [q.X(), q.Y()]; };
  for (const e of edges) { const { br } = e, a = br[0], b = br[br.length - 1], P = Array.from({ length: 9 }, (_, i) => at(e, a + ((b - a) * i) / 8)[1]), lo = Math.min(...P), hi = Math.max(...P); const cross = spline ? ko.filter((k) => k > lo && k < hi) : []; const cut = spline ? cross.length : Math.floor((hi - lo) / 0.8);
    if (e.line && cross.length) br.push(...cross.map((k) => a + ((b - a) * (k - P[0])) / (P[8] - P[0]))); else if (cut + 2 > br.length) for (let i = 1; i <= cut; i++) br.push(a + ((b - a) * i) / (cut + 1)); br.sort((x, y) => x - y); }
  const first = edges.reduce((x, y) => (y.n > x.n ? y : x)); /* the sum across starts at the edge with the most pieces: almost nothing to add along it */
  return { A, v, ki, edges, base: at(first, first.br[0])[0], step: spline ? Infinity : v ? Infinity : 0.8, wide: spline ? ki[ki.length - 1] - ki[0] : 0, s: f.Orientation() === O.TopAbs_REVERSED ? -1 : 1 };
}
/** Basis values N and slopes D of a B-spline at t (Cox and de Boor); gives the number of its first pole there. */
function splineBasis(deg, kn, n, t, N, D) {
  let lo = deg, hi = n; while (hi - lo > 1) { const m = (lo + hi) >> 1; if (kn[m] <= t) lo = m; else hi = m; } const k = lo; N[0] = 1;
  for (let d = 1; d <= deg; d++) { if (d === deg) { D[0] = 0; for (let r = 0; r < deg; r++) { const q = (deg * N[r]) / (kn[k + r + 1] - kn[k + r + 1 - deg]); D[r] -= q; D[r + 1] = q; } }
    let keep = 0; for (let r = 0; r < d; r++) { const a = kn[k + r + 1 - d], b = kn[k + r + 1], q = N[r] / (b - a); N[r] = keep + (b - t) * q; keep = (t - a) * q; } N[d] = keep; }
  return k - deg;
}
const flatKnots = (n, knot, mult) => { const out = []; for (let i = 1; i <= n; i++) for (let m = mult(i); m > 0; m--) out.push(knot(i)); return Float64Array.from(out); };
/** A face's edge in the face's own u, v, read once: a function writing point and slope at t into o. Other kinds, and any the build cannot read, are asked of the kernel. kernel_native.py curve_points. */
function curveAt(c) {
  const K = oc.GeomAbs_CurveType, k = c.GetType(), o = new Float64Array(4);
  try {
    if (k === K.GeomAbs_Line) { const l = c.Line(), a = l.Location(), w = l.Direction(), ax = a.X(), ay = a.Y(), wx = w.X(), wy = w.Y(); return (t) => { o[0] = ax + t * wx; o[1] = ay + t * wy; o[2] = wx; o[3] = wy; return o; }; }
    if (k === K.GeomAbs_BSplineCurve) { const b = c.BSpline(); if (!b.IsPeriodic()) { const n = b.NbPoles(), deg = b.Degree(), kn = flatKnots(b.NbKnots(), (i) => b.Knot(i), (i) => b.Multiplicity(i)), H = new Float64Array(3 * n), N = new Float64Array(deg + 1), D = new Float64Array(deg + 1); for (let i = 0; i < n; i++) { const q = b.Pole(i + 1), w = b.Weight(i + 1); H[3 * i] = q.X() * w; H[3 * i + 1] = q.Y() * w; H[3 * i + 2] = w; }
      return (t) => { const f = splineBasis(deg, kn, n, t, N, D); let x = 0, y = 0, w = 0, dx = 0, dy = 0, dw = 0; for (let r = 0; r <= deg; r++) { const h = 3 * (f + r); x += N[r] * H[h]; y += N[r] * H[h + 1]; w += N[r] * H[h + 2]; dx += D[r] * H[h]; dy += D[r] * H[h + 1]; dw += D[r] * H[h + 2]; } x /= w; y /= w; o[0] = x; o[1] = y; o[2] = (dx - x * dw) / w; o[3] = (dy - y * dw) / w; return o; }; } }
  } catch { /* asked of the kernel */ }
  const q = new oc.gp_Pnt2d(0, 0), d = new oc.gp_Vec2d(0, 0); return (t) => { c.D1(t, q, d); o[0] = q.X(); o[1] = q.Y(); o[2] = d.X(); o[3] = d.Y(); return o; };
}
/** The same for the face's surface: point, slope along u, slope along v. kernel_native.py surface_points. */
function surfaceAt(A) {
  const K = oc.GeomAbs_SurfaceType, k = A.GetType(), o = new Float64Array(9);
  try {
    if (k === K.GeomAbs_BSplineSurface) { const b = A.BSpline(); if (!b.IsUPeriodic() && !b.IsVPeriodic()) { const nu = b.NbUPoles(), nv = b.NbVPoles(), eu = b.UDegree(), ev = b.VDegree(), ku = flatKnots(b.NbUKnots(), (i) => b.UKnot(i), (i) => b.UMultiplicity(i)), kv = flatKnots(b.NbVKnots(), (i) => b.VKnot(i), (i) => b.VMultiplicity(i)), H = new Float64Array(4 * nu * nv);
      for (let i = 0; i < nu; i++) for (let j = 0; j < nv; j++) { const q = b.Pole(i + 1, j + 1), w = b.Weight(i + 1, j + 1), h = 4 * (i * nv + j); H[h] = q.X() * w; H[h + 1] = q.Y() * w; H[h + 2] = q.Z() * w; H[h + 3] = w; }
      const N = new Float64Array(eu + 1), E = new Float64Array(eu + 1), M = new Float64Array(ev + 1), F = new Float64Array(ev + 1), p = new Float64Array(4), pu = new Float64Array(4), pv = new Float64Array(4);
      return (u, v) => { const i = splineBasis(eu, ku, nu, u, N, E), j = splineBasis(ev, kv, nv, v, M, F); p.fill(0); pu.fill(0); pv.fill(0); for (let r = 0; r <= eu; r++) for (let c = 0; c <= ev; c++) { const h = 4 * ((i + r) * nv + j + c), a = N[r] * M[c], e = E[r] * M[c], g = N[r] * F[c]; for (let m = 0; m < 4; m++) { const x = H[h + m]; p[m] += a * x; pu[m] += e * x; pv[m] += g * x; } } const w = p[3]; for (let m = 0; m < 3; m++) { const x = p[m] / w; o[m] = x; o[m + 3] = (pu[m] - x * pu[3]) / w; o[m + 6] = (pv[m] - x * pv[3]) / w; } return o; }; } }
    else { let g, prof; const { sin, cos } = Math, q = new Float64Array(4), put = (r, h, dr, dh) => { q[0] = r; q[1] = h; q[2] = dr; q[3] = dh; };
      if (k === K.GeomAbs_Cylinder) { g = A.Cylinder(); const r = g.Radius(); prof = (v) => put(r, v, 0, 1); } else if (k === K.GeomAbs_Cone) { g = A.Cone(); const r = g.RefRadius(), a = sin(g.SemiAngle()), b = cos(g.SemiAngle()); prof = (v) => put(r + v * a, v * b, a, b); }
      else if (k === K.GeomAbs_Sphere) { g = A.Sphere(); const r = g.Radius(); prof = (v) => put(r * cos(v), r * sin(v), -r * sin(v), r * cos(v)); } else if (k === K.GeomAbs_Torus) { g = A.Torus(); const R = g.MajorRadius(), r = g.MinorRadius(); prof = (v) => put(R + r * cos(v), r * sin(v), -r * sin(v), r * cos(v)); }
      if (g) { const x = g.Position(), [O, X, Y, Z] = [x.Location(), x.XDirection(), x.YDirection(), x.Direction()].map((t) => [t.X(), t.Y(), t.Z()]); return (u, v) => { prof(v); const c = cos(u), s = sin(u), [r, h, dr, dh] = q; for (let m = 0; m < 3; m++) { const n = c * X[m] + s * Y[m]; o[m] = O[m] + r * n + h * Z[m]; o[m + 3] = r * (c * Y[m] - s * X[m]); o[m + 6] = dr * n + dh * Z[m]; } return o; }; } }
  } catch { /* asked of the kernel */ }
  const p = new oc.gp_Pnt(0, 0, 0), a = new oc.gp_Vec(0, 0, 0), b = new oc.gp_Vec(0, 0, 0); return (u, v) => { A.D1(u, v, p, a, b); o[0] = p.X(); o[1] = p.Y(); o[2] = p.Z(); o[3] = a.X(); o[4] = a.Y(); o[5] = a.Z(); o[6] = b.X(); o[7] = b.Y(); o[8] = b.Z(); return o; };
}
/** Volume of the cone from P over such a face, and its moments about P: along the edges (Green), and across the face from `base` to the edge. Twice, with fewer points the second time: null when the two differ.
 *  The face and its edges are read once and worked out here: asked of the kernel point by point, a lead screw took 14 s (2026-12-23). kernel_native.py long_cone. */
function longCone({ A, v, ki, edges, base, step, wide, s }, P) {
  const K = oc.GeomAbs_SurfaceType, straight = [K.GeomAbs_Cylinder, K.GeomAbs_Cone].includes(A.GetType()); /* across these two the sum is a polynomial two points get exactly */
  const at = surfaceAt(A), ways = edges.map((e) => curveAt(e.c)), [P0, P1, P2] = P; let left = LONG_MOST;
  const run = (big, small) => { let T0 = 0, T1 = 0, T2 = 0, T3 = 0;
    for (let n = 0; n < edges.length; n++) { const e = edges[n], G = GAUSS[e.br.length > LONG ? small : big]; for (let i = 0; i + 1 < e.br.length; i++) { const l = e.br[i], h = e.br[i + 1] - l; if (!(h > 0)) continue;
      for (const [x, w] of G) { const c = ways[n](l + (h * (1 + x)) / 2), inn = v ? c[1] : c[0], o = v ? c[0] : c[1], way = inn >= base ? 1 : -1, w0 = (e.s * w * h * way * (v ? -c[2] : c[3])) / 2; if (!w0 || Math.abs(inn - base) < 1e-13) continue;
        const lo = Math.min(base, inn), hi = Math.max(base, inn), br = [lo]; for (const k of ki) if (k > lo && k < hi) br.push(k); for (let m = 1; lo + m * step < hi; m++) br.push(lo + m * step); br.push(hi); const ins = GAUSS[straight || hi - lo < 1e-3 * wide ? 2 : big];
        for (let j = 0; j + 1 < br.length; j++) { const g = br[j + 1] - br[j]; for (const [y, z] of ins) { if (--left < 0) return null; const t = br[j] + (g * (1 + y)) / 2, q = v ? at(o, t) : at(t, o), a = q[0] - P0, b = q[1] - P1, d = q[2] - P2;
          const f = ((a * (q[4] * q[8] - q[5] * q[7]) + b * (q[5] * q[6] - q[3] * q[8]) + d * (q[3] * q[7] - q[4] * q[6])) * w0 * z * g) / 6; T0 += f; T1 += 0.75 * f * a; T2 += 0.75 * f * b; T3 += 0.75 * f * d; } } } } }
    return [T0, T1, T2, T3].map((x) => x * s); };
  const a = run(8, 4), b = a && run(6, 3); return b && a.every(Number.isFinite) && Math.abs(a[0] - b[0]) <= 1e-5 * Math.abs(a[0]) + 1e-3 ? a : null;
}
/** Volume and centre from cones over every face, with their tips in one point P: the curved faces measured together, each flat one from its area and centroid. */
function curvedAndFlat(shape) {
  const T = oc.TopAbs_ShapeEnum, C = new oc.TopoDS_Compound(), bb = new oc.TopoDS_Builder(); bb.MakeCompound(C); const flat = [], long = [], later = new oc.TopoDS_Compound(); bb.MakeCompound(later); let curved = 0;
  each(shape, T.TopAbs_FACE, (x) => {
    const f = oc.TopoDS.Face(x), A = new oc.BRepAdaptor_Surface(f, false); if (A.GetType() !== oc.GeomAbs_SurfaceType.GeomAbs_Plane) { let L = null; try { L = longFace(f, A); } catch { /* measured by the kernel */ } if (L) long.push([f, L]); bb.Add(L ? later : C, f); if (!L) curved++; return; }
    const a = A.Plane().Position(), X = a.XDirection(), Y = a.YDirection(), s = f.Orientation() === oc.TopAbs_Orientation.TopAbs_REVERSED ? -1 : 1; /* X x Y, not Direction(): that one is the other way round on a left-handed plane */
    let S = null; try { S = looseFlat(f, X, Y); } catch { /* the kernel's own measure */ } if (!S) { const g = new oc.GProp_GProps(); oc.BRepGProp.SurfaceProperties(f, g, 1e-6, false); const c = g.CentreOfMass(); S = { A: g.Mass(), c: [c.X(), c.Y(), c.Z()] }; }
    flat.push({ ...S, n: [s * (X.Y() * Y.Z() - X.Z() * Y.Y()), s * (X.Z() * Y.X() - X.X() * Y.Z()), s * (X.X() * Y.Y() - X.Y() * Y.X())] });
  });
  let V = 0; const M = [0, 0, 0], sum = (S) => { const q = [0, 0, 0, 0]; each(S, T.TopAbs_VERTEX, (x) => { const p = oc.BRep_Tool.Pnt(oc.TopoDS.Vertex(x)); q[0] += p.X(); q[1] += p.Y(); q[2] += p.Z(); q[3]++; }); return q; };
  if (long.length) { const q = sum(shape), P0 = q.slice(0, 3).map((v) => v / q[3]); let done = 0; if (q[3]) for (const [f, L] of long) { let R = null; try { R = longCone(L, P0); } catch { /* measured by the kernel */ } if (!R) { bb.Add(C, f); curved++; continue; } done++; V += R[0]; for (let i = 0; i < 3; i++) M[i] += R[i + 1]; } else for (const [f] of long) { bb.Add(C, f); curved++; }
    if (done) { if (!curved) return addFlat(V, M, P0, flat); const c = sum(C), n = c[3] + 1; bb.Add(C, new oc.BRepBuilderAPI_MakeVertex(new oc.gp_Pnt(...P0.map((v, i) => n * v - c[i]))).Vertex()); } } /* one more vertex, placed so that the kernel's cones get the same tip */
  const P = [0, 0, 0]; let k = 0; each(curved ? C : shape, T.TopAbs_VERTEX, (x) => { const p = oc.BRep_Tool.Pnt(oc.TopoDS.Vertex(x)); P[0] += p.X(); P[1] += p.Y(); P[2] += p.Z(); k++; }); /* the tip OpenCascade itself takes: the middle of the shape's vertices */
  if (!k) { const g = new oc.GProp_GProps(); oc.BRepGProp.VolumePropertiesGK(shape, g, 1e-3, false, true, true, false, false); const c = g.CentreOfMass(); return { volume: g.Mass(), centre: [c.X(), c.Y(), c.Z()] }; }
  P.forEach((v, i) => { P[i] = v / k; });
  if (curved) { const g = new oc.GProp_GProps(); oc.BRepGProp.VolumePropertiesGK(C, g, 1e-3, false, true, true, false, false); const m = g.Mass(), c = g.CentreOfMass(); V += m; [c.X(), c.Y(), c.Z()].forEach((v, i) => { M[i] += m * (v - P[i]); }); }
  return addFlat(V, M, P, flat);
}
function addFlat(V, M, P, flat) {
  for (const { A, c, n } of flat) { const v = A * ((c[0] - P[0]) * n[0] + (c[1] - P[1]) * n[1] + (c[2] - P[2]) * n[2]) / 3; V += v; for (let i = 0; i < 3; i++) M[i] += v * 0.75 * (c[i] - P[i]); }
  return { volume: V, centre: P.map((v, i) => v + M[i] / V) };
}
export const volumeOf = benched('volumeOf', 1, volumeOfRun);
function volumeOfRun(B, precise = false) {
  if (precise === 'mesh') { meshFine(B.shape); const g = new oc.GProp_GProps(); oc.BRepGProp.VolumeProperties(B.shape, g, false, false, true); return g.Mass(); } /* from the triangles, at the fineness the app draws with (so the drawing reuses them): consistent to 0.01-1% of a cut on offset spline walls in under a second, where the precise way took 9-24 s and was less consistent */
  if (precise) { try { const g = new oc.GProp_GProps(); oc.BRepGProp.VolumePropertiesGK(B.shape, g, 1e-3, false, false, false, false, false); /* 1e-3: within 0.02% on offset spline walls in 18 s (1e-6 took 74 s) */ const v = g.Mass(); if (Number.isFinite(v)) return v; } catch { /* the quick way below */ } }
  const h = new oc.GProp_GProps(); oc.BRepGProp.VolumeProperties(B.shape, h, false, false, false); return h.Mass();
}

// ---------- profiles: sketch regions to exact faces ----------
/**
 * One region of a sketch (outer loop and holes, as the mesh features get them) as an exact planar face. Runs of points
 * from the same arc or circle become one true arc; lines stay lines; anything else (splines, ellipses) stays as its
 * straight pieces. Each edge remembers the sketch entity it came from, so the wall it sweeps gets that entity's face id.
 * to3: sketch point [x, y] to a THREE.Vector3.
 */
const xyz = (v) => [v.x, v.y, v.z]; const V3 = (a) => new THREE.Vector3(a[0], a[1], a[2]);
/**
 * A profile region as plain data (performance plan 2.D: what the engine builds the face from, so the native engine can be sent it):
 * per loop the pieces in order, each { kind: 'line', a, b } | { kind: 'arc', a, m, b, fixed } (fixed: half of a whole circle, never joined)
 * | { kind: 'ellipse', c, x, y, R1, R2, a0, a1 } (half of a whole ellipse) | { kind: 'curve', pts, closed, fallback } (one smooth edge, or
 * the fallback's straight pieces if the engine cannot make it), with ent, the sketch entity the piece comes from. Points as [x, y, z].
 */
function profilePieces(S, region, to3, smooth = false) {
  const loops = [];
  for (const L of region.loopData) {
    const pts = L.pts, ents = L.ents, n = pts.length; if (n < 2) continue;
    let s = 0; while (s < n && ents[(s - 1 + n) % n] === ents[s]) s++; const whole = s === n; if (whole) s = 0;
    const runs = []; for (let k = 0; k < n;) { const ent = ents[(s + k) % n]; let m = 1; while (k + m < n && ents[(s + k + m) % n] === ent) m++; runs.push({ i: (s + k) % n, m, ent }); k += m; }
    const at = (i) => to3(pts[((i % n) + n) % n]), raw = at;
    const lines = (R) => { const out = []; for (let k = 0; k < R.m; k++) { const a = at(R.i + k), b = at(R.i + k + 1); if (a.distanceTo(b) > 1e-9) out.push({ kind: 'line', a: xyz(a), b: xyz(b), ent: R.ent }); } return out; };
    const pieces = []; /* lines and arcs first, so pieces of one straight line or one circle can be joined (faceFromPieces) */
    for (const R of runs) {
      const e = S.sk.get(R.ent); const curved = e && (e.type === 'arc' || e.type === 'circle');
      if (e && e.type === 'ellipse' && whole && runs.length === 1) { const cw = pts.reduce((a, p, i) => { const q = pts[(i + 1) % n]; return a + p[0] * q[1] - q[0] * p[1]; }, 0) < 0; /* a hole's loop runs clockwise: an ellipse that always ran the other way made a plate with an elliptical hole wrong (2026-12-22) */ pieces.push(...ellipseHalves(S.sk, e, to3, cw).map((h) => ({ kind: 'ellipse', ...h, ent: R.ent }))); continue; } /* a whole ellipse is one true ellipse, in two halves */
      if (smooth && e && FREEFORM.has(e.type) && R.m >= 3) { /* a spline (or conic, B-spline, part of an ellipse) is one smooth edge, so its wall is one smooth face: as straight pieces, a traced outline of 8 splines made 843 faces, and Shell's walls then collided */
        const closed = whole && runs.length === 1; const q = []; if (closed) for (let i = 0; i < n; i++) q.push(xyz(at(i))); else for (let i = R.i; i <= R.i + R.m; i++) q.push(xyz(at(i))); /* a closed spline: one seamless periodic curve (two halves met with a kink, and Shell then left the part solid) */
        pieces.push({ kind: 'curve', pts: q, closed, ent: R.ent, fallback: lines(R) }); continue;
      }
      if (curved && R.m >= 2) {
        /* a point where another line crossed the circle lies on its drawn straight piece, just inside: put back on the true circle, or the arc through it is a little too small */
        let cc = S.sk.xy?.(e.c), cr = 0; if (cc) { const d = []; for (let j = 0; j <= R.m; j++) { const q = pts[(R.i + j) % n]; d.push(Math.hypot(q[0] - cc[0], q[1] - cc[1])); } cr = Math.max(...d); /* from the outline's own points: it may have been snapped onto the part's edge, a hair off the sketch */ if (d.filter((v) => cr - v < 1e-6).length * 2 < d.length) cc = null; } const at = (i) => { const q = pts[((i % n) + n) % n]; const l = cc ? Math.hypot(q[0] - cc[0], q[1] - cc[1]) : 0; return to3(l > cr * 0.98 && l < cr * 1.02 ? [cc[0] + ((q[0] - cc[0]) * cr) / l, cc[1] + ((q[1] - cc[1]) * cr) / l] : q); };
        if (whole && runs.length === 1) { const h = Math.floor(n / 2), q = Math.floor(n / 4), t = Math.floor((3 * n) / 4); pieces.push({ kind: 'arc', a: xyz(at(0)), m: xyz(at(q)), b: xyz(at(h)), ent: R.ent, fixed: true }, { kind: 'arc', a: xyz(at(h)), m: xyz(at(t)), b: xyz(at(0)), ent: R.ent, fixed: true }); }
        else pieces.push({ kind: 'arc', a: xyz(raw(R.i)), m: xyz(at(R.i + Math.floor(R.m / 2))), b: xyz(raw(R.i + R.m)), ent: R.ent });
      } else pieces.push(...lines(R));
    }
    loops.push(pieces);
  }
  return loops;
}
/**
 * Regions that share lines as one outline each: a line with material on both sides is not an edge of the part, so it is taken out before
 * the kernel sees it. Joined as solids instead, one at a time, the kernel went wrong on drawings with many touching regions and left out up to a third
 * of the material (real DXF files, 2026-12-23). A group whose outline touches itself at a point stays as its separate regions.
 * A stray line between two holes, or a hole and the edge, has the same region on both sides: it goes too (2026-12-23), or the hole's outline runs along it there and back and the solid is faulty.
 */
export function joinRegions(regions) {
  const key = (p) => `${p[0]},${p[1]}`; const segs = new Map(), stray = new Set(), up = regions.map((_, i) => i); const top = (i) => { while (up[i] !== i) i = up[i] = up[up[i]]; return i; };
  regions.forEach((R, g) => { for (const L of R.loopData) L.pts.forEach((a, i) => { const b = L.pts[(i + 1) % L.pts.length], A = key(a), B = key(b); if (A === B) return; const back = segs.get(`${B}|${A}`); if (back) { if (back.g === g) stray.add(g); back.gone = true; up[top(g)] = top(back.g); segs.set(`${A}|${B}`, { gone: true, g }); } else segs.set(`${A}|${B}`, { a, A, B, g, ent: L.ents[i] }); }); });
  const groups = new Map(); regions.forEach((R, g) => { const t = top(g); if (!groups.has(t)) groups.set(t, { R: [], next: new Map(), ok: true, stray: false }); const G = groups.get(t); G.R.push(R); if (stray.has(g)) G.stray = true; });
  for (const s of segs.values()) { if (s.gone) continue; const G = groups.get(top(s.g)); if (G.next.has(s.A)) G.ok = false; G.next.set(s.A, s); }
  const area = (P) => P.reduce((v, p, i) => { const q = P[(i + 1) % P.length]; return v + p[0] * q[1] - q[0] * p[1]; }, 0) / 2; const out = [];
  for (const { R, next, ok, stray: s1 } of groups.values()) {
    if ((R.length < 2 && !s1) || !ok) { out.push(...R); continue; } const loops = []; let good = true;
    while (next.size && good) { let s = next.values().next().value; const L = { pts: [], ents: [] }; const first = s.A; for (;;) { if (!s) { good = false; break; } next.delete(s.A); L.pts.push(s.a); L.ents.push(s.ent); if (s.B === first) break; s = next.get(s.B); } loops.push(L); }
    const S = loops.map((L) => area(L.pts)); const outer = S.findIndex((v) => v > 0); if (!good || S.filter((v) => v > 0).length !== 1) { out.push(...R); continue; }
    out.push({ loopData: [loops[outer], ...loops.filter((_, i) => i !== outer)] });
  }
  return out;
}
/** What several regions swept into one solid must come to: refused (the mesh is used then) when the kernel's join lost or added material. */
function soundSweep(X, n, V) { if (n > 1 && Math.abs(volumeOf(X) - V) > 0.01 * V) throw new Error('the regions were not joined right'); return X; }
const regionArea = (R) => R.loopData.reduce((v, L) => v + L.pts.reduce((w, p, i) => { const q = L.pts[(i + 1) % L.pts.length]; return w + p[0] * q[1] - q[0] * p[1]; }, 0) / 2, 0);
/** The face of a profile from profilePieces' loops: { face, edges: [{ edge, ent }] } (each of the face's own edges with the entity it comes from). */
/** Finds the nearest of many points (its index, the first of equals; -1 with none): by the cells round it, or if nothing is that close, among them all. */
function nearestBy(pts) {
  const C = 0.01, by = new Map(), key = (x, y, z) => `${x},${y},${z}`, cell = (v) => Math.floor(v / C); pts.forEach((p, i) => { const k = key(cell(p.x), cell(p.y), cell(p.z)), L = by.get(k); if (L) L.push(i); else by.set(k, [i]); });
  const pick = (m, L) => { let b = -1, bd = Infinity; for (const i of L) { const d = pts[i].distanceTo(m); if (d < bd || (d === bd && i < b)) { b = i; bd = d; } } return [b, bd]; };
  return (m) => { const x = cell(m.x), y = cell(m.y), z = cell(m.z), L = []; for (let i = -1; i < 2; i++) for (let j = -1; j < 2; j++) for (let k = -1; k < 2; k++) { const q = by.get(key(x + i, y + j, z + k)); if (q) L.push(...q); } const [b, d] = pick(m, L); return b >= 0 && d < C ? b : pick(m, pts.keys())[0]; };
}
function faceFromPieces(loops) {
  const edges = []; const wires = [];
  for (const loop of loops) {
    const mw = new oc.BRepBuilderAPI_MakeWire();
    const add = (edge, ent) => { mw.Add(edge); edges.push({ edge, ent }); };
    const pieces = [];
    for (const p of loop) {
      if (p.kind === 'curve') { let edge = null; try { const q = p.pts.map(V3); edge = p.closed ? loopEdge(q) : curveEdge(q); } catch { edge = null; } if (edge) pieces.push({ edge, ent: p.ent }); else pieces.push(...p.fallback.map((x) => ({ line: true, a: V3(x.a), b: V3(x.b), ent: x.ent }))); }
      else if (p.kind === 'ellipse') pieces.push({ edge: ellipseEdge(p), ent: p.ent });
      else if (p.kind === 'arc' && p.fixed) pieces.push({ edge: arcEdge(V3(p.a), V3(p.m), V3(p.b)), ent: p.ent });
      else if (p.kind === 'arc') pieces.push({ arc: true, a: V3(p.a), m: V3(p.m), b: V3(p.b), ent: p.ent });
      else pieces.push({ line: true, a: V3(p.a), b: V3(p.b), ent: p.ent });
    }
    for (const p of joinPieces(pieces)) add(p.edge || (p.arc ? arcEdge(p.a, p.m, p.b) : new oc.BRepBuilderAPI_MakeEdge(P(p.a), P(p.b)).Edge()), p.ent);
    if (!mw.IsDone()) throw new Error('profile wire');
    wires.push(mw.Wire());
  }
  const mf = new oc.BRepBuilderAPI_MakeFace(wires[0], true); for (const w of wires.slice(1)) mf.Add(w); if (!mf.IsDone()) throw new Error('profile face');
  const fix = new oc.ShapeFix_Face(mf.Face()); fix.Perform(range()); const face = fix.Face(); // holes the right way round
  /* fixing can hand back new copies of the edges: name the face's own edges by where they lie */
  const midOf = (e) => { const c = new oc.BRepAdaptor_Curve(e); const q = c.Value((c.FirstParameter() + c.LastParameter()) / 2); return new THREE.Vector3(q.X(), q.Y(), q.Z()); };
  const known = edges.map((x) => ({ ...x, m: midOf(x.edge) })); const own = [], seen = new Map(), near = nearestBy(known.map((k) => k.m)); /* by lookup: comparing each with every other took half a minute on a logo of 14,266 arcs */
  each(face, oc.TopAbs_ShapeEnum.TopAbs_EDGE, (x) => { const e = oc.TopoDS.Edge(x); const h = hashOf(e), L = seen.get(h); if (L?.some((q) => q.IsSame(e))) return; if (L) L.push(e); else seen.set(h, [e]); const k = near(midOf(e)); own.push({ edge: e, ent: k >= 0 ? known[k].ent : 0 }); });
  return { face, edges: own };
}
/**
 * Joins neighbouring pieces of one profile loop that lie on the same straight line, or on the same circle turning the
 * same way, into one piece, so the wall they sweep is one face with no seam (a sketch mirrored from its half has two
 * lines meeting in line, and two arcs meeting on one circle, at the mirror line). The joined piece keeps the first
 * piece's entity, so its wall takes that entity's name.
 */
function joinPieces(pieces) {
  const centre = (p) => { const A = p.a, B = p.m, C = p.b; const ab = B.clone().sub(A), ac = C.clone().sub(A); const n = ab.clone().cross(ac); const n2 = n.lengthSq(); if (n2 < 1e-20) return null; const c = n.clone().cross(ab).multiplyScalar(ac.lengthSq()).add(ac.clone().cross(n).multiplyScalar(ab.lengthSq())).divideScalar(2 * n2).add(A); return { c, r: c.distanceTo(A), n: n.normalize() }; };
  const same = (u, v, tol) => u.distanceTo(v) <= tol;
  const joinable = (q, p) => {
    if (q.edge || p.edge || !same(q.b, p.a, 1e-7) || same(q.a, p.b, 1e-7)) return false; /* whole circles and ellipses are already made */ /* not touching, or the two would close on themselves */
    if (q.line && p.line) { const u = q.b.clone().sub(q.a), v = p.b.clone().sub(p.a); return u.dot(v) > 0 && u.clone().cross(v).length() <= 1e-9 * u.length() * v.length(); }
    if (q.arc && p.arc) { const A = centre(q), B = centre(p); if (!A || !B) return false; const tol = 1e-7 * Math.max(1, A.r); return same(A.c, B.c, tol) && Math.abs(A.r - B.r) <= tol && A.n.dot(B.n) > 0.999999; }
    return false;
  };
  const join = (q, p) => (q.line ? { line: true, a: q.a, b: p.b, ent: q.ent } : { arc: true, a: q.a, m: q.b, b: p.b, ent: q.ent });
  const out = [];
  for (const p of pieces) { const q = out[out.length - 1]; if (q && joinable(q, p)) out[out.length - 1] = join(q, p); else out.push(p); }
  while (out.length > 2 && joinable(out[out.length - 1], out[0])) out[0] = join(out.pop(), out[0]); /* the loop's last piece and its first */
  return out;
}
/** A sketch ellipse as its two halves (plain data, placed by to3: sketch point [x, y] to a THREE.Vector3): centre, major axis, normal, radii, angles. */
function ellipseHalves(sk, e, to3, cw = false) {
  const E = sk.ellipseAxes(e); const big = E.a >= E.b; const rot = big ? E.rot : E.rot + Math.PI / 2; const R1 = Math.max(E.a, E.b), R2 = Math.min(E.a, E.b);
  const c3 = to3(E.c); const x3 = to3([E.c[0] + Math.cos(rot), E.c[1] + Math.sin(rot)]).sub(c3).normalize(); const y3 = to3([E.c[0] - Math.sin(rot), E.c[1] + Math.cos(rot)]).sub(c3).normalize(); const n = x3.clone().cross(y3).normalize(); if (cw) n.negate();
  return [[0, Math.PI], [Math.PI, 2 * Math.PI]].map(([a0, a1]) => ({ c: xyz(c3), n: xyz(n), x: xyz(x3), R1, R2: Math.max(R2, 1e-6), a0, a1 }));
}
/** One exact half-ellipse edge from ellipseHalves' data. */
function ellipseEdge({ c, n, x, R1, R2, a0, a1 }) { const el = new oc.gp_Elips(new oc.gp_Ax2(P(V3(c)), new oc.gp_Dir(n[0], n[1], n[2]), new oc.gp_Dir(x[0], x[1], x[2])), R1, R2); return new oc.BRepBuilderAPI_MakeEdge(new oc.GC_MakeArcOfEllipse(el, a0, a1, true).Value()).Edge(); }
const FREEFORM = new Set(['spline', 'bspline', 'conic', 'ellarc']);
/** One smooth B-spline edge through points (THREE.Vector3), from the first to the last exactly. */
function curveEdge(q) {
  const pts = q.filter((x, i) => !i || x.distanceTo(q[i - 1]) > 1e-9); if (pts.length < 3) throw new Error('too few points for a curve');
  const arr = new oc.NCollection_Array1_gp_Pnt(1, pts.length); pts.forEach((x, i) => arr.SetValue(i + 1, P(x)));
  const mk = new oc.GeomAPI_PointsToBSpline(arr, 3, 8, oc.GeomAbs_Shape.GeomAbs_C2, 1e-5); if (!mk.IsDone()) throw new Error('the curve could not be made');
  const e = new oc.BRepBuilderAPI_MakeEdge(mk.Curve()); if (!e.IsDone()) throw new Error('the curve edge could not be made'); return e.Edge();
}
/** One closed, smooth (periodic) B-spline edge through points (THREE.Vector3) going round a loop. */
function loopEdge(q) {
  const pts = q.filter((x, i) => !i || x.distanceTo(q[i - 1]) > 1e-9); if (pts.length > 1 && pts[0].distanceTo(pts[pts.length - 1]) <= 1e-9) pts.pop(); if (pts.length < 3) throw new Error('too few points for a curve');
  const arr = new oc.NCollection_Array1_gp_Pnt(1, pts.length); pts.forEach((x, i) => arr.SetValue(i + 1, P(x)));
  const it = new oc.GeomAPI_Interpolate(new oc.NCollection_HArray1_gp_Pnt(arr), true, 1e-7); it.Perform(); if (!it.IsDone()) throw new Error('the closed curve could not be made');
  const e = new oc.BRepBuilderAPI_MakeEdge(it.Curve()); if (!e.IsDone()) throw new Error('the closed curve edge could not be made'); return e.Edge();
}
function arcEdge(a, m, b) { return new oc.BRepBuilderAPI_MakeEdge(new oc.GC_MakeArcOfCircle(P(a), P(m), P(b)).Value()).Edge(); }

const midOfEdge = (e) => { const c = new oc.BRepAdaptor_Curve(e); const q = c.Value((c.FirstParameter() + c.LastParameter()) / 2); return new THREE.Vector3(q.X(), q.Y(), q.Z()); };
/** The least distance between two shapes, or Infinity. */
function gap(a, b) { let d = null, r = null; try { d = new oc.BRepExtrema_DistShapeShape(); d.LoadS1(a); d.LoadS2(b); r = range(); d.Perform(r); return d.IsDone() ? d.Value() : Infinity; } catch { return Infinity; } finally { try { d?.delete(); r?.delete(); } catch { /* already gone */ } } } /* freed straight away: the kernel's memory is never given back otherwise, and a join on a part with many faces ran hundreds of these */
/** A shape's bounding box as six numbers (min x y z, max x y z). */
function boxNums(sh) { const b = boxOf([sh]); const n = [b.GetXMin(), b.GetYMin(), b.GetZMin(), b.GetXMax(), b.GetYMax(), b.GetZMax()]; try { b.delete(); } catch { /* ignore */ } return n; }
const boxesMeet = (A, B, t) => A[0] - t <= B[3] && B[0] - t <= A[3] && A[1] - t <= B[4] && B[1] - t <= A[4] && A[2] - t <= B[5] && B[2] - t <= A[5];
const nearBox = (q, B, t) => q.x >= B[0] - t && q.x <= B[3] + t && q.y >= B[1] - t && q.y <= B[4] + t && q.z >= B[2] - t && q.z <= B[5] + t;
/** Names the faces of a swept solid: the caps, then each wall after the profile edge that made it. Where the kernel's record has no answer, the wall is the face the edge lies on. */
function nameSwept(shape, named, edges, uid, rest) {
  const find = faceFinder(named); return facesOf(shape).map((face) => {
    let id = find(face)?.id;
    if (id == null) { let best = null; for (const { edge, ent } of edges) { const v = gap(new oc.BRepBuilderAPI_MakeVertex(P(midOfEdge(edge))).Vertex(), face); /* the middle of the edge: an edge that only touches the face at an end is not its edge */ if (v < 1e-6 && (!best || v < best.v)) best = { v, ent }; } if (best) id = uid * 4096 + 16 + best.ent; }
    return { face, id: id ?? uid * 4096 + rest };
  });
}
/** Fuses several solids, carrying their face names. */
function fuseAll(list) {
  let A = list[0];
  for (const B of list.slice(1)) { const op = new oc.BRepAlgoAPI_Fuse(A.shape, B.shape, range()); if (!op.IsDone()) throw new Error('fuse'); const shape = op.Shape(); A = { shape, faces: carry(op, [...A.faces, ...B.faces], shape) }; }
  return A;
}

/**
 * Extrudes regions between z0 and z1 along dir (from the sketch plane at frame). Face ids as extrudeRegions gives them:
 * FACE(uid, 1) the z0 cap, FACE(uid, 2) the z1 cap, FACE(uid, 16 + entity) each wall; caps: optional ids for the two caps.
 */
export function extrudeExact({ S, frame, faces, dir, z0, z1, uid, caps = [1, 2], smooth = false }) {
  const d = dir.clone().normalize(); const v = d.clone().multiplyScalar(z1 - z0);
  return soundSweep(extrudeRun({ regions: joinRegions(faces).map((region) => profilePieces(S, region, (q) => frame.to3(q).addScaledVector(d, z0), smooth)), v: xyz(v), uid, caps }), faces.length, faces.reduce((a, R) => a + regionArea(R), 0) * Math.abs((z1 - z0) * d.dot(frame.n)));
}
/** The engine's part of extrudeExact, on plain data (performance plan 2.D): each region's profilePieces swept by v. */
const extrudeRun = benched('extrudeExact', 0, ({ regions, v, uid, caps }) => {
  const parts = [];
  for (const loops of regions) {
    const { face, edges } = faceFromPieces(loops);
    const mk = new oc.BRepPrimAPI_MakePrism(face, new oc.gp_Vec(v[0], v[1], v[2]), false, true); mk.Build(range()); if (!mk.IsDone()) throw new Error('prism');
    const shape = mk.Shape(); const named = [{ face: oc.TopoDS.Face(mk.FirstShape()), id: uid * 4096 + caps[0] }, { face: oc.TopoDS.Face(mk.LastShape()), id: uid * 4096 + caps[1] }];
    for (const { edge, ent } of edges) for (const g of listOf(mk.Generated(edge))) if (g.ShapeType() === oc.TopAbs_ShapeEnum.TopAbs_FACE) named.push({ face: oc.TopoDS.Face(g), id: uid * 4096 + 16 + ent });
    parts.push({ shape, faces: nameSwept(shape, named, edges, uid, caps[1]) });
  }
  if (!parts.length) throw new Error('nothing to extrude'); return fuseAll(parts);
}, undefined, { solid: true, args: ([a]) => [a] });

/** Revolves regions about the axis A-B (sketch coordinates) from angle a0 to a1. Ids as revolveRegions gives them. */
export function revolveExact({ S, frame, faces, axisA, axisB, a0, a1, uid, smooth = false }) {
  const A3 = frame.to3(axisA), D3 = frame.to3(axisB).sub(A3).normalize();
  return revolveRun({ regions: joinRegions(faces).map((region) => profilePieces(S, region, (q) => frame.to3(q).sub(A3).applyAxisAngle(D3, a0).add(A3), smooth)), A: xyz(A3), D: xyz(D3), sweep: a1 - a0, uid });
}
/** The engine's part of revolveExact, on plain data: each region's profilePieces turned by sweep about the axis through A along D. */
const revolveRun = benched('revolveExact', 0, ({ regions, A, D, sweep, uid }) => {
  const parts = [];
  for (const loops of regions) {
    const { face, edges } = faceFromPieces(loops);
    const ax = new oc.gp_Ax1(P(V3(A)), new oc.gp_Dir(D[0], D[1], D[2])); const mk = new oc.BRepPrimAPI_MakeRevol(face, ax, sweep, false); mk.Build(range()); if (!mk.IsDone()) throw new Error('revolve');
    const shape = mk.Shape(); const named = [];
    const full = Math.abs(Math.abs(sweep) - 2 * Math.PI) < 1e-6; if (!full) { named.push({ face: oc.TopoDS.Face(mk.FirstShape()), id: uid * 4096 + 1 }, { face: oc.TopoDS.Face(mk.LastShape()), id: uid * 4096 + 2 }); }
    for (const { edge, ent } of edges) for (const g of listOf(mk.Generated(edge))) if (g.ShapeType() === oc.TopAbs_ShapeEnum.TopAbs_FACE) named.push({ face: oc.TopoDS.Face(g), id: uid * 4096 + 16 + ent });
    parts.push({ shape, faces: nameSwept(shape, named, edges, uid, 1) });
  }
  if (!parts.length) throw new Error('nothing to revolve'); return fuseAll(parts);
}, undefined, { solid: true, args: ([a]) => [a] });

/**
 * Sweeps profiles along a spine of lines and arcs ([{ a, b, m }], m the middle of an arc), the profile kept square to the
 * path. Ids as sweepRegions gives them: FACE(uid, 1) the start cap, FACE(uid, 2) the end cap, FACE(uid, 16 + entity) each wall.
 * circle: { c, n, r } for the circular profile (its walls are entity 1). Profiles with holes are left to the mesh.
 */
export function sweepExact({ S, frame, faces, spine, uid, circle, square = false, lead = 0 }) {
  return sweepRun({ regions: circle ? null : faces.map((region) => profilePieces(S, region, (q) => frame.to3(q))), circle: circle ? { c: xyz(circle.c), n: xyz(circle.n), r: circle.r } : null, n: xyz(frame.n), spine: spine.map((q) => (q.m ? { a: xyz(q.a), b: xyz(q.b), m: xyz(q.m) } : { a: xyz(q.a), b: xyz(q.b) })), uid, square, lead });
}
/** The engine's part of sweepExact, on plain data (performance plan 2.D): the profiles' profilePieces (or the circle), the sketch plane's normal n, the spine. */
const sweepRun = benched('sweepExact', 0, (d) => {
  const { uid, square = false, lead = 0 } = d; let spine = d.spine.map((q) => ({ a: V3(q.a), b: V3(q.b), m: q.m ? V3(q.m) : null })); const circle = d.circle && { c: V3(d.circle.c), n: V3(d.circle.n), r: d.circle.r }; const frame = { n: V3(d.n) };
  const t0 = spine[0].b.clone().sub(spine[0].a).normalize(); const start0 = spine[0].a.clone();
  if (lead > 0 && !spine[0].m) spine = [{ a: start0.clone().addScaledVector(t0, -lead), b: start0.clone() }, ...spine]; /* a cut starts just outside the part, so its end does not show as a step */
  const mw = new oc.BRepBuilderAPI_MakeWire();
  for (const s of spine) { if (s.a.distanceTo(s.b) < 1e-9) continue; mw.Add(s.m ? arcEdge(s.a, s.m, s.b) : new oc.BRepBuilderAPI_MakeEdge(P(s.a), P(s.b)).Edge()); }
  if (!mw.IsDone()) throw new Error('path wire'); const path = mw.Wire(); const start = new oc.BRepBuilderAPI_MakeVertex(P(spine[0].a)).Vertex(); /* the start of the swept solid, lead-in included */
  let profiles = circle ? [circleFace(circle)] : d.regions.map((loops) => faceFromPieces(loops));
  { /* turned square to the path about the start point, then moved back with the lead-in: the drawn shape becomes the true cross-section */
    const n = frame.n.clone(); if (n.dot(t0) < 0) n.negate(); const ax = n.clone().cross(t0); const ang = square && ax.length() > 1e-6 ? Math.asin(Math.min(1, ax.length())) : 0;
    if (ang > 1e-6 || lead > 0) {
      const tr = new oc.gp_Trsf(); if (ang > 1e-6) { ax.normalize(); tr.SetRotation(new oc.gp_Ax1(P(start0), new oc.gp_Dir(ax.x, ax.y, ax.z)), ang); }
      const back = new oc.gp_Trsf(); back.SetTranslation(new oc.gp_Vec(-t0.x * lead, -t0.y * lead, -t0.z * lead)); const all = back.Multiplied(tr);
      const move = (v) => { const q = P(v).Transformed(all); return new THREE.Vector3(q.X(), q.Y(), q.Z()); };
      profiles = profiles.map(({ face, edges }) => { const op = new oc.BRepBuilderAPI_Transform(face, all, true); const nf = oc.TopoDS.Face(op.Shape()); const marks = edges.map((x) => ({ ent: x.ent, m: move(midOfEdge(x.edge)) })); const own = []; each(nf, oc.TopAbs_ShapeEnum.TopAbs_EDGE, (x) => { const e = oc.TopoDS.Edge(x); if (own.some((o) => o.edge.IsSame(e))) return; const m = midOfEdge(e); let best = null; for (const k of marks) { const d = k.m.distanceTo(m); if (!best || d < best.d) best = { d, ent: k.ent }; } own.push({ edge: e, ent: best ? best.ent : 0 }); }); return { face: nf, edges: own }; });
    }
  }
  const parts = [];
  for (const { face, edges } of profiles) {
    const wires = []; each(face, oc.TopAbs_ShapeEnum.TopAbs_WIRE, (x) => wires.push(oc.TopoDS.Wire(x))); if (wires.length !== 1) throw new Error('a profile with holes');
    const sharp = spine.some((q, i) => i > 0 && !q.m && !spine[i - 1].m && q.b.clone().sub(q.a).normalize().dot(spine[i - 1].b.clone().sub(spine[i - 1].a).normalize()) < 0.9999); /* straight lines meeting at a corner (a 3D sketch path) */
    const pipe = (corner) => { const mk = new oc.BRepOffsetAPI_MakePipeShell(path); if (corner) mk.SetTransitionMode(oc.BRepBuilderAPI_TransitionMode.BRepBuilderAPI_RightCorner); mk.Add(wires[0], false, false); mk.Build(range()); if (!mk.IsDone()) throw new Error('sweep'); if (!mk.MakeSolid()) throw new Error('sweep solid'); return mk; };
    const mk = pipe(sharp); /* straight lines meeting at corners are always swept with mitred corners, as SOLIDWORKS sweeps a polyline: the default keeps turning the profile and can give a solid that passes the check yet is folded inside (3D Sketch test B7: 1,389 mm³ for 7,468) */
    const shape = mk.Shape(); const named = [];
    for (const { edge, ent } of edges) for (const g of listOf(mk.Generated(edge))) if (g.ShapeType() === oc.TopAbs_ShapeEnum.TopAbs_FACE) named.push({ face: oc.TopoDS.Face(g), id: uid * 4096 + 16 + ent });
    const out = facesOf(shape).map((f) => ({ face: f, id: named.find((x) => x.face.IsSame(f))?.id ?? null }));
    for (const x of out) if (x.id == null) x.id = uid * 4096 + (gap(start, x.face) < 1e-6 ? 1 : 2); /* the caps: the one at the start of the path, and the other */
    const X = { shape, faces: out }; if (!isValidExact(X)) throw new Error('the swept solid is not valid');
    if (sharp && (square || circle)) { const L = spine.reduce((t, q) => t + q.a.distanceTo(q.b), 0), A = areaOf(face), V = volumeOf(X); if (!(Math.abs(V - A * L) <= Math.max(1e-6, 0.005 * A * L))) throw new Error(`the swept solid has ${V.toFixed(1)} mm³, not the ${(A * L).toFixed(1)} of its profile along the path (the path crosses itself, or a corner is too tight)`); } /* a profile square to a mitred polyline sweeps exactly its area times the path length */
    parts.push(X);
  }
  if (!parts.length) throw new Error('nothing to sweep'); return fuseAll(parts);
}, undefined, { solid: true, args: ([a]) => [a] });
/**
 * Lofted solid through sketch profiles, on the kernel. sections: [{ S, region, frame }] (a sketch's filled region, outer loop only) or [{ point }] (a loft to a point).
 * ruled: straight between sections; otherwise smooth through them. Face ids: FACE(uid, 1) the first cap, FACE(uid, 2) the last, FACE(uid, 16 + k) the walls in order.
 */
/** Whether two exact solids touch or overlap (gap under 1e-6 mm). A boss that misses the part (Test 15, T15-5) has a gap. */
export const touchesExact = benched('touchesExact', 2, (A, B) => gap(A.shape, B.shape) < 1e-6);
export function loftExact({ sections, uid, ruled }) {
  return loftRun({ sections: sections.map((sec) => (sec.point ? { point: xyz(sec.point) } : { loops: profilePieces(sec.S, sec.region, (q) => sec.frame.to3(q), true) })), uid, ruled });
}
/** The engine's part of loftExact, on plain data: sections are { point } or { loops } (profilePieces). */
const loftRun = benched('loftExact', 0, ({ sections, uid, ruled }) => {
  const mk = new oc.BRepOffsetAPI_ThruSections(true, ruled, 1e-6);
  for (const sec of sections) {
    if (sec.point) { mk.AddVertex(new oc.BRepBuilderAPI_MakeVertex(P(V3(sec.point))).Vertex()); continue; }
    const { face } = faceFromPieces(sec.loops); const wires = []; each(face, oc.TopAbs_ShapeEnum.TopAbs_WIRE, (x) => wires.push(oc.TopoDS.Wire(x)));
    if (wires.length !== 1) throw new Error('a profile with holes'); mk.AddWire(wires[0]);
  }
  mk.CheckCompatibility(true); mk.Build(range()); if (!mk.IsDone()) throw new Error('loft');
  const shape = mk.Shape(); let first = null, last = null; try { first = mk.FirstShape(); last = mk.LastShape(); } catch { /* caps by position below */ }
  let k = 0; const faces = facesOf(shape).map((f) => ({ face: f, id: first && !first.IsNull() && first.IsSame(f) ? uid * 4096 + 1 : last && !last.IsNull() && last.IsSame(f) ? uid * 4096 + 2 : uid * 4096 + 16 + k++ }));
  const X = { shape, faces }; if (!isValidExact(X)) throw new Error('the lofted solid is not valid'); return X;
}, undefined, { solid: true, args: ([a]) => [a] });
/**
 * A straight-sided cutter between two flat outlines with the same corners in the same order (mesh.js edgeBlendTool's ends of a straight
 * chamfer), as an exact solid of true flat faces, every one named fid. (The loft above makes such walls as free-form faces, on which a
 * later sketch cannot be placed.) Throws when a wall is not flat.
 */
export function prismExact(rings, fid) { const [A, B] = rings; if (A.some((a, i) => a.distanceTo(B[i]) < 1e-7 || a.distanceTo(A[(i + 1) % A.length]) < 1e-7) || B.some((b, i) => b.distanceTo(B[(i + 1) % B.length]) < 1e-7)) throw new Error('two corners of the cutter fall together'); /* said here: in the native engine it stopped every later call too */ return prismRun({ rings: rings.map((R) => R.map(xyz)), fid }); }
const prismRun = benched('prismExact', 0, ({ rings: [A, B], fid }) => {
  const n = A.length, walls = [A, B]; for (let i = 0; i < n; i++) { const j = (i + 1) % n; walls.push([A[i], A[j], B[j], B[i]]); }
  const sew = new oc.BRepBuilderAPI_Sewing(1e-6, true, true, true, false);
  for (const W of walls) { const mw = new oc.BRepBuilderAPI_MakeWire(); W.forEach((a, i) => mw.Add(new oc.BRepBuilderAPI_MakeEdge(P(V3(a)), P(V3(W[(i + 1) % W.length]))).Edge())); const mf = new oc.BRepBuilderAPI_MakeFace(mw.Wire(), true); if (!mf.IsDone()) throw new Error('a side of the cutter is not flat'); sew.Add(mf.Face()); }
  sew.Perform(range()); if (sew.NbFreeEdges() || sew.NbMultipleEdges()) throw new Error('the cutter did not close');
  let shell = null; each(sew.SewedShape(), oc.TopAbs_ShapeEnum.TopAbs_SHELL, (x) => { if (!shell) shell = oc.TopoDS.Shell(x); }); if (!shell) throw new Error('the cutter did not close');
  let shape = new oc.BRepBuilderAPI_MakeSolid(shell).Solid(); if (volumeOf({ shape }) < 0) shape = oc.TopoDS.Solid(shape.Reversed());
  const X = { shape, faces: facesOf(shape).map((face) => ({ face, id: fid })) }; if (!isValidExact(X)) throw new Error('the cutter is not valid'); return X;
}, undefined, { solid: true, args: ([a]) => [a] });
/** A flat outline turned by sweep about the axis through A along D (doc/profile-chamfer.js), every face named fid. */
export function wedgeExact({ ring, A, D, sweep, fid }) { return wedgeRun({ ring: ring.map(xyz), A: xyz(A), D: xyz(D), sweep, fid }); }
const wedgeRun = benched('wedgeExact', 0, ({ ring, A, D, sweep, fid }) => {
  const mw = new oc.BRepBuilderAPI_MakeWire(); ring.forEach((a, i) => mw.Add(new oc.BRepBuilderAPI_MakeEdge(P(V3(a)), P(V3(ring[(i + 1) % ring.length]))).Edge())); const mf = new oc.BRepBuilderAPI_MakeFace(mw.Wire(), true); if (!mf.IsDone()) throw new Error('the turned cutter has no flat outline');
  const mk = new oc.BRepPrimAPI_MakeRevol(mf.Face(), new oc.gp_Ax1(P(V3(A)), new oc.gp_Dir(D[0], D[1], D[2])), sweep, false); mk.Build(range()); if (!mk.IsDone()) throw new Error('the cutter could not be turned'); let shape = mk.Shape(); if (volumeOf({ shape }) < 0) shape = shape.Reversed();
  const X = { shape, faces: facesOf(shape).map((face) => ({ face, id: fid })) }; if (!isValidExact(X)) throw new Error('the turned cutter is not valid'); return X;
}, undefined, { solid: true, args: ([a]) => [a] });
/** A cutter for a fillet (doc/profile-chamfer.js): the outline `ring` with a round instead of a line from its first point to its second, through `mid`; turned by turn.sweep about the axis through turn.A
 *  along turn.D, or run along run.t between the two planes run.ends ({ o, n }, n outwards). Every face named fid. */
export function roundCutterExact({ ring, mid, turn, run, fid }) { return roundCutterRun({ ring: ring.map(xyz), mid: xyz(mid), turn: turn ? { A: xyz(turn.A), D: xyz(turn.D), sweep: turn.sweep } : null, run: run ? { t: xyz(run.t), ends: run.ends.map((e) => ({ o: xyz(e.o), n: xyz(e.n) })) } : null, fid }); }
const roundCutterRun = benched('roundCutterExact', 0, ({ ring, mid, turn, run, fid }) => {
  const outline = (move) => { const R = ring.map((p) => aP(aAdd(p, move))), mw = new oc.BRepBuilderAPI_MakeWire(); R.forEach((p, i) => { const q = R[(i + 1) % R.length]; mw.Add((i ? new oc.BRepBuilderAPI_MakeEdge(p, q) : new oc.BRepBuilderAPI_MakeEdge(new oc.GC_MakeArcOfCircle(p, aP(aAdd(mid, move)), q).Value())).Edge()); }); const mf = new oc.BRepBuilderAPI_MakeFace(mw.Wire(), true); if (!mf.IsDone()) throw new Error('the cutter has no flat outline'); return mf.Face(); };
  let shape; if (turn) { shape = new oc.BRepPrimAPI_MakeRevol(outline([0, 0, 0]), new oc.gp_Ax1(aP(turn.A), aDir(turn.D)), turn.sweep, false).Shape(); } else {
    const { t, ends } = run, all = [...ring, mid], reach = ends.map((e) => all.map((p) => aDot(aSub(e.o, p), e.n) / aDot(t, e.n))), square = ends.map((e) => Math.abs(Math.abs(aDot(t, e.n)) - 1) < 1e-12); const k0 = Math.min(...reach[0]), k1 = Math.max(...reach[1]), pad = (i) => (square[i] ? 0 : 0.01 + 0.1 * (k1 - k0)), a = k0 - pad(0), b = k1 + pad(1); if (!(Math.min(...reach[1]) > Math.max(...reach[0]) + 1e-6)) throw new Error('an edge too short for the cutter');
    shape = new oc.BRepPrimAPI_MakePrism(outline(aMul(t, a)), aVec(aMul(t, b - a)), false, true).Shape();
    const wide = 4 * (b - a + Math.max(...all.map((p) => aLen(aSub(p, all[0]))))); ends.forEach((e, i) => { if (square[i]) return; let u = aCross(e.n, Math.abs(e.n[0]) < 0.9 ? [1, 0, 0] : [0, 1, 0]); u = aUnit(u); const w = aCross(e.n, u), at = (x, y) => aAdd(e.o, aAdd(aMul(u, x * wide), aMul(w, y * wide))); /* what lies past a slanting end goes */
      const mk = cutAll(shape, [new oc.BRepPrimAPI_MakePrism(polyFace([at(-1, -1), at(1, -1), at(1, 1), at(-1, 1)]), aVec(aMul(e.n, wide)), false, true).Shape()]); const L = mk && kids(mk.Shape(), oc.TopAbs_ShapeEnum.TopAbs_SOLID); if (!L || L.length !== 1) throw new Error('the cutter could not be ended'); shape = L[0]; }); }
  shape = rightWay(shape); const X = { shape, faces: facesOf(shape).map((face) => ({ face, id: fid })) }; if (!isValidExact(X)) throw new Error('the round cutter is not valid'); return X;
}, undefined, { solid: true, args: ([a]) => [a] });
function circleFace({ c, n, r }) {
  const u = new THREE.Vector3(1, 0, 0); if (Math.abs(u.dot(n)) > 0.9) u.set(0, 1, 0); u.sub(n.clone().multiplyScalar(u.dot(n))).normalize(); const w = n.clone().cross(u);
  const at = (a) => c.clone().addScaledVector(u, r * Math.cos(a)).addScaledVector(w, r * Math.sin(a));
  const mw = new oc.BRepBuilderAPI_MakeWire(); const e1 = arcEdge(at(0), at(Math.PI / 2), at(Math.PI)), e2 = arcEdge(at(Math.PI), at(1.5 * Math.PI), at(0)); mw.Add(e1); mw.Add(e2);
  const mf = new oc.BRepBuilderAPI_MakeFace(mw.Wire(), true); if (!mf.IsDone()) throw new Error('circle profile'); const face = mf.Face(); const edges = []; each(face, oc.TopAbs_ShapeEnum.TopAbs_EDGE, (x) => { const e = oc.TopoDS.Edge(x); if (!edges.some((o) => o.edge.IsSame(e))) edges.push({ edge: e, ent: 1 }); });
  return { face, edges };
}

/** The exact corners and flat-face planes of an exact body. The display mesh keeps only single precision (a corner at z = 0 reads 0.0000024), so whatever is snapped to the mesh lands that far off; these put it back where the part really is. */
/** The flat face named fid as a plane, read from the exact solid without meshing it (performance plan 1.3.7): { normal (outward), d, point }.
 *  null when the solid has no such face; { planar: false } when it is not flat (or its pieces are not on one plane). */
export const planeOfFace = benched('planeOfFace', 1, planeOfFaceRun, (P) => P && (P.planar ? { planar: true, normal: v3(P.normal), d: P.d, point: v3(P.point) } : { planar: false }));
function planeOfFaceRun(B, fid) {
  let P = null, any = false;
  for (const { face, id } of B.faces) { if (id !== fid) continue; any = true;
    let S; try { S = new oc.BRepAdaptor_Surface(face, true); } catch { return { planar: false }; } if (S.GetType() !== oc.GeomAbs_SurfaceType.GeomAbs_Plane) return { planar: false };
    const ax = S.Plane().Position(); const o = ax.Location(), dd = ax.Direction(); const n = new THREE.Vector3(dd.X(), dd.Y(), dd.Z()); if (face.Orientation() === oc.TopAbs_Orientation.TopAbs_REVERSED) n.negate();
    let v = null; each(face, oc.TopAbs_ShapeEnum.TopAbs_VERTEX, (x) => { if (!v) { const q = oc.BRep_Tool.Pnt(oc.TopoDS.Vertex(x)); v = new THREE.Vector3(q.X(), q.Y(), q.Z()); } });
    const d = n.x * o.X() + n.y * o.Y() + n.z * o.Z(); const point = v ? v.addScaledVector(n, d - n.dot(v)) : n.clone().multiplyScalar(d);
    if (!P) P = { planar: true, normal: n, d, point }; else if (P.normal.dot(n) < 1 - 1e-9 || Math.abs(P.d - d) > 1e-6) return { planar: false };
  }
  return any ? P : null;
}
export const exactRefs = benched('exactRefs', 1, exactRefsRun, (R) => ({ pts: R.pts.map(v3), planes: [...R.planes].map(([id, q]) => [id, { o: v3(q.o), n: v3(q.n) }]) }));
function exactRefsRun(B) {
  const pts = []; each(B.shape, oc.TopAbs_ShapeEnum.TopAbs_VERTEX, (x) => { const p = oc.BRep_Tool.Pnt(oc.TopoDS.Vertex(x)); pts.push(new THREE.Vector3(p.X(), p.Y(), p.Z())); });
  const planes = new Map(); for (const { face, id } of B.faces) { if (!id || planes.has(id)) continue; try { const S = new oc.BRepAdaptor_Surface(face, true); if (S.GetType() !== oc.GeomAbs_SurfaceType.GeomAbs_Plane) continue; const ax = S.Plane().Position(); const o = ax.Location(), d = ax.Direction(); planes.set(id, { o: new THREE.Vector3(o.X(), o.Y(), o.Z()), n: new THREE.Vector3(d.X(), d.Y(), d.Z()) }); } catch { /* left to the mesh */ } }
  return { pts, planes };
}
/** An exact solid moved, turned or mirrored by a 4x4 matrix, each face renamed by `rename(oldId)`. A mirror keeps the solid solid (the kernel turns its faces the right way out). */
export const transformExact = benched('transformExact', 1, transformExactRun, undefined, { solid: true, args: ([m, rename], [B]) => [Array.from(m.elements), B.faces.map((x) => rename(x.id))] }); /* the new names in face order (the native engine renames by place) */
function transformExactRun(B, m, rename, checked = true) {
  const e = m.elements; const tr = new oc.gp_Trsf(); tr.SetValues(e[0], e[4], e[8], e[12], e[1], e[5], e[9], e[13], e[2], e[6], e[10], e[14]);
  const op = new oc.BRepBuilderAPI_Transform(B.shape, tr, true); if (!op.IsDone()) throw new Error('the exact copy failed'); const shape = op.Shape();
  const inSolid = []; each(shape, oc.TopAbs_ShapeEnum.TopAbs_FACE, (x) => inSolid.push(oc.TopoDS.Face(x))); /* each face as it sits in the new solid: after a mirror its orientation is what says which side is out */
  const find = faceFinder(inSolid.map((face) => ({ face }))); const faces = B.faces.map(({ face, id }) => { const nf = op.ModifiedShape(face); return { face: find(nf)?.face || oc.TopoDS.Face(nf), id: rename(id) }; });
  const X = { shape, faces }; if (checked && !isValidExact(X)) throw new Error('the exact copy is not valid'); return X;
}
/** The points where the outline of a flat face touches itself: two holes, or a hole and the rim, that meet in one point and nowhere else. [x, y, z] each.
 *  The solid is valid, but SOLIDWORKS calls such a face faulty (a flange's rim and bolt holes chamfered 1 mm with 2 mm between them: Test 53). */
export const touchesItself = benched('touchesItself', 1, touchesItselfRun);
function touchesItselfRun(B) {
  const T = oc.TopAbs_ShapeEnum, O = oc.TopAbs_Orientation, out = new Map();
  for (const { face } of B.faces) {
    if (new oc.BRepAdaptor_Surface(face, false).GetType() !== oc.GeomAbs_SurfaceType.GeomAbs_Plane) continue;
    const ends = new Map(); /* how many edge ends meet at each corner: two, unless the outline comes by twice */
    each(face, T.TopAbs_EDGE, (x) => { const E = []; each(x, T.TopAbs_VERTEX, (v) => { const w = v.Orientation(); if (w === O.TopAbs_FORWARD || w === O.TopAbs_REVERSED) E.push(oc.TopoDS.Vertex(v)); });
      const P = E.map((v) => { const q = oc.BRep_Tool.Pnt(v); return [q.X(), q.Y(), q.Z()]; }), K = P.map((p) => p.map((c) => Math.round(c * 1e4)).join()); if (K.length !== 2) return;
      if (Math.hypot(P[0][0] - P[1][0], P[0][1] - P[1][1], P[0][2] - P[1][2]) < 2e-4) { /* a ring, or an edge of no length (a chamfer's corner on an imported part), which is not an end: its middle tells */
        const e = oc.TopoDS.Edge(x); if (oc.BRep_Tool.Degenerated(e)) return; const c = new oc.BRepAdaptor_Curve(e), q = c.Value((c.FirstParameter() + c.LastParameter()) / 2); if (Math.hypot(q.X() - P[0][0], q.Y() - P[0][1], q.Z() - P[0][2]) < 2e-4) return; }
      K.forEach((k, i) => { const h = ends.get(k); if (h) h.n++; else ends.set(k, { n: 1, p: P[i] }); }); });
    for (const [k, h] of ends) if (h.n > 2) out.set(k, h.p);
    /* two rings can also touch without the kernel giving them a corner there: the distance between them tells */
    const W = []; each(face, T.TopAbs_WIRE, (w) => { const b = new oc.Bnd_Box(), at = new Set(); oc.BRepBndLib.Add(w, b, false); each(w, T.TopAbs_VERTEX, (v) => { const q = oc.BRep_Tool.Pnt(oc.TopoDS.Vertex(v)); at.add([q.X(), q.Y(), q.Z()].map((c) => Math.round(c * 1e4)).join()); }); W.push({ w, b, at }); });
    for (let i = 1; i < W.length; i++) for (let j = 0; j < i; j++) { if (W[i].b.IsOut(W[j].b) || [...W[i].at].some((k) => out.has(k) && W[j].at.has(k))) continue;
      const D = new oc.BRepExtrema_DistShapeShape(); D.LoadS1(W[i].w); D.LoadS2(W[j].w); D.Perform(range()); if (!D.IsDone() || D.NbSolution() < 1 || D.Value() > 1e-4) continue;
      const q = D.PointOnShape1(1), p = [q.X(), q.Y(), q.Z()]; out.set(p.map((c) => Math.round(c * 1e4)).join(), p); }
  }
  return [...out.values()];
}
/** The circles among an exact solid's edges: { c, n, r } (centre, axis, radius), for snapping sketch arcs that nearly lie on them. */
/** The loosest corner or edge of an exact solid, in mm. */
export const loosenessOf = benched('loosenessOf', 1, (B) => looseness(B.shape));
export const circlesOf = benched('circlesOf', 1, circlesOfRun, (L) => L.map((q) => ({ c: v3(q.c), n: v3(q.n), r: q.r })));
function circlesOfRun(B) {
  const out = []; const seen = new Set();
  each(B.shape, oc.TopAbs_ShapeEnum.TopAbs_EDGE, (x) => { try { const c = new oc.BRepAdaptor_Curve(oc.TopoDS.Edge(x)); if (c.GetType() !== oc.GeomAbs_CurveType.GeomAbs_Circle) return; const C = c.Circle(); const o = C.Location(), d = C.Axis().Direction();
    const k = [o.X(), o.Y(), o.Z(), C.Radius()].map((v) => v.toFixed(6)).join(); if (seen.has(k)) return; seen.add(k); out.push({ c: new THREE.Vector3(o.X(), o.Y(), o.Z()), n: new THREE.Vector3(d.X(), d.Y(), d.Z()), r: C.Radius() }); } catch { /* not a curve the adaptor reads */ } });
  return out;
}
/** Boolean of two exact solids: 'union' or 'subtract'. */
export function booleanExact(A, B, op, fuzzy = 0, quick = false) { if (NAT || isNat(A) || isNat(B)) return natRun('booleanExact', 2, [A, B, trying ? { op, fuzzy, quick, soft: true } : { op, fuzzy, quick }], ([x]) => x, true); const R = globalThis.__exactBench; if (!R || benchDepth) return booleanExactRun(A, B, op, fuzzy, quick); /* performance plan 2.D.3: the test bench records each call (inputs, face names and result) to run it in the native engine; nothing is recorded otherwise */
  const inputs = R.before?.([A, B]); const t0 = performance.now(); let out = null, err = null; benchDepth++; try { out = booleanExactRun(A, B, op, fuzzy, quick); } catch (e) { err = e; } finally { benchDepth--; } R({ fn: 'booleanExact', args: { op, fuzzy, quick }, solids: [A, B], inputs, ms: performance.now() - t0, result: out, error: err?.message || null, forced: !!err?.forced }); if (err) throw err; return out;
}
/** A solid as the bench stores it: binary BREP (BinTools) and each named face as its place among the solid's faces. */
let benchDepth = 0; /* inside a recorded call: the calls it makes are its own work, not recorded apart */
/** An export the test bench records (performance plan 2.D.3): the first `nSolids` arguments are solids, `plain` makes the answer plain data. Does nothing more unless the bench is on. */
function benched(name, nSolids, fn, plain = (r) => r, { args: argsOf = (rest) => rest, solid = false } = {}) { fn = freeing(fn); /* args: the other arguments as plain data; solid: the answer is a solid, recorded as one */
  return (...a) => { if (NAT || isNat(a[0])) return natRun(name, nSolids, a, argsOf, solid); const R = globalThis.__exactBench; if (!R || benchDepth) return fn(...a);
    const args = argsOf(a.slice(nSolids), a.slice(0, nSolids)), inputs = R.before?.(a.slice(0, nSolids)); /* the inputs as they are before the call: OpenCascade can change a solid it works on */
    const t0 = performance.now(); let out, err = null; benchDepth++; try { out = fn(...a); } catch (e) { err = e; } finally { benchDepth--; }
    const rec = { fn: name, args, solids: a.slice(0, nSolids), inputs, ms: performance.now() - t0, error: err?.message || null, forced: !!err?.forced };
    if (solid) rec.result = err ? null : out; else rec.value = err ? null : plain(out, a); R(rec); if (err) throw err; return out; };
}
/** Edges as their places among a solid's edges, each once, in the order the explorer meets them (the native engine numbers them the same way). */
export function benchEdges(X, edges) { natGuard('benchEdges', X); const L = []; each(X.shape, oc.TopAbs_ShapeEnum.TopAbs_EDGE, (x) => { const e = oc.TopoDS.Edge(x); if (!L.some((g) => g.IsSame(e))) L.push(e); }); return edges ? edges.map((e) => L.findIndex((g) => g.IsSame(e))) : L; } /* no edges: the list itself */
const v3 = (v) => v && [v.x, v.y, v.z];
export function benchSolid(X) { natGuard('benchSolid', X); const L = facesOf(X.shape); const faces = (X.faces || []).map(({ face, id }) => { const i = L.findIndex((f) => f.IsSame(face)); return { i, id, rev: i >= 0 && face.Orientation() !== L[i].Orientation() }; }); const f = '/bench.bin'; oc.BinTools.Write(X.shape, f, range()); const bytes = oc.FS.readFile(f).slice(); oc.FS.unlink(f); return { bytes, n: L.length, faces }; }
function booleanExactRun(A, B, op, fuzzy = 0, quick = false) { const X = booleanTry(A, B, op, fuzzy, quick); if (!quick || soundShape(X.shape)) return X; const R = ownTurn(X.shape); /* a round face whose outline is a full turn off (a drill point cut through by a cross hole, in a shell under a knurl) */
  return R.made.length ? { shape: R.shape, faces: X.faces.map(({ face, id }) => ({ face: R.made.find(([o]) => o.IsSame(face))?.[1] || face, id })) } : X; }
function booleanTry(A, B, op, fuzzy = 0, quick = false) { /* quick: one try, no slow precise volume check (for tries whose failure is expected and cheap to give up on) */ /* fuzzy (mm): faces closer than this count as touching (two solids sharing walls exactly, as a part and its own shell) */
  if (globalThis.__failExact?.(op)) { failures++; throw Object.assign(new Error('The exact boolean failed'), { forced: true }); } /* tests: stands in for the iPad's kernel getting a cut wrong (forced: the test bench leaves it out) */
  if (op === 'subtract') { const N = nearCut(A, B, fuzzy); if (N) return fuzzy >= THREAD_FUZZY ? N : unify(N, [...A.faces, ...B.faces]); }
  for (let pass = 0; pass < (quick ? 1 : 2); pass++) {
    const [a, b] = pass ? [freshCopy(A), freshCopy(B)] : [A, B]; /* the second try on fresh copies, in case the inputs' shared edges were left changed */
    const mk = runBoolean(op === 'union' ? 'fuse' : 'cut', a.shape, b.shape, fuzzy); if (!mk) continue; const shape = mk.Shape();
    if (!adds(op, a, b, shape, quick, fuzzy)) { console.warn(`exact ${op}: the result does not add up${pass ? ', using the mesh' : ', trying again on fresh copies'}`); continue; }
    const inputs = [...a.faces, ...b.faces]; let M = mk, R = shape, gapped = fuzzy;
    if (sliverIn(shape)) { /* a sketch corner a hair off a curved wall leaves a face thousandths of a mm wide, which a later shell or fillet cannot offset: such gaps are closed */
      const fz = runBoolean(op === 'union' ? 'fuse' : 'cut', a.shape, b.shape, SLIVER); const fs = fz && fz.Shape();
      if (fs && !sliverIn(fs) && adds(op, a, b, fs)) { M = fz; R = fs; gapped = SLIVER; globalThis.cad2dLog?.(`exact ${op}: a sliver face closed (gap under ${SLIVER} mm)`); }
    }
    try { oc.BRepLib.BuildCurves3d(R); } catch { /* every edge already has one */ } /* an edge known only by its curves on the faces gets its 3D curve back, which later fillets and meshing need */
    if (fuzzy >= THREAD_FUZZY) return { shape: R, faces: carry(M, inputs, R) }; /* a thread: nothing on it merges, and trying took 5.6 s on an M20 x 50 */
    return unify({ shape: R, faces: carry(M, inputs, R) }, inputs, () => { const m = runBoolean(op === 'union' ? 'fuse' : 'cut', a.shape, b.shape, gapped); if (!m) return null; const q = m.Shape(); try { oc.BRepLib.BuildCurves3d(q); } catch { /* as above */ } return { shape: q, faces: carry(m, inputs, q) }; });
  }
  failures++; throw new Error('The exact boolean failed');
}
const NEAR_FROM = 1000; /* faces: from here on a cut is tried on the faces near the tool alone */
/** Whether the faces close one single shell: every edge between two of them, and all of them hanging together (loose: several closed shells will do, as the chips of a flat milled on a knurl). */
function closesUp(F, loose = false) {
  const by = new Map(), up = F.map((_, i) => i), root = (i) => { while (up[i] !== i) i = up[i] = up[up[i]]; return i; }; let ok = true;
  F.forEach(({ face }, i) => each(face, oc.TopAbs_ShapeEnum.TopAbs_EDGE, (x) => { const e = oc.TopoDS.Edge(x); if (oc.BRep_Tool.Degenerated(e)) return; const h = hashOf(e); let L = by.get(h); if (!L) by.set(h, L = []); const g = L.find((q) => q.e.IsSame(e)); if (g) { g.n++; up[root(i)] = root(g.i); } else L.push({ e, i, n: 1 }); }));
  for (const L of by.values()) for (const g of L) if (g.n !== 2) ok = false; if (!ok || loose) return ok; const r = root(0); return F.every((_, i) => root(i) === r);
}
function solidOf(F) { const make = new oc.TopoDS_Builder(), shell = new oc.TopoDS_Shell(); make.MakeShell(shell); for (const { face } of F) make.Add(shell, face); return new oc.BRepBuilderAPI_MakeSolid(shell).Solid(); }
/** Points well inside a face: the middles of the largest triangles of a fine mesh of the face alone, largest first (a coarse mesh cuts across a curved edge, and its first triangle can lie wholly beyond it). */
function deepPoints(face) {
  const fc = apart(face), b = boxNums(face), d = Math.hypot(b[3] - b[0], b[4] - b[1], b[5] - b[2]); new oc.BRepMesh_IncrementalMesh(fc, Math.max(1e-4, d * 2e-3), false, 0.15, false); const loc = new oc.TopLoc_Location(); const h = oc.BRep_Tool.Triangulation(fc, loc, 0); const T = h && (h.NbTriangles ? h : h.get && h.get()); if (!T || !T.NbTriangles()) return [];
  const tr = loc.Transformation(), at = [null]; for (let i = 1, n = T.NbNodes(); i <= n; i++) { const q = T.Node(i).Transformed(tr); at.push(new THREE.Vector3(q.X(), q.Y(), q.Z())); } const L = [], u = new THREE.Vector3(), v = new THREE.Vector3();
  for (let i = 1, n = T.NbTriangles(); i <= n; i++) { const t = T.Triangle(i), q = [t.Value(1), t.Value(2), t.Value(3)].map((k) => at[k]); L.push({ q, area: u.subVectors(q[1], q[0]).cross(v.subVectors(q[2], q[0])).length() }); }
  return L.sort((x, y) => y.area - x.area).slice(0, 4).map(({ q }) => new THREE.Vector3().add(q[0]).add(q[1]).add(q[2]).divideScalar(3));
}
/** How often a solid's triangles go round a point: 1 inside, 0 outside, between the two on its skin. */
function windings(shape, faces) { const g = new THREE.BufferGeometry(); meshInto(g, shape, faces); const p = g.attributes.position.array; return (q) => { let w = 0; for (let i = 0; i < p.length; i += 9) {
  const ax = p[i] - q.x, ay = p[i + 1] - q.y, az = p[i + 2] - q.z, bx = p[i + 3] - q.x, by = p[i + 4] - q.y, bz = p[i + 5] - q.z, cx = p[i + 6] - q.x, cy = p[i + 7] - q.y, cz = p[i + 8] - q.z; const a = Math.sqrt(ax * ax + ay * ay + az * az), b = Math.sqrt(bx * bx + by * by + bz * bz), c = Math.sqrt(cx * cx + cy * cy + cz * cz);
  w += Math.atan2(ax * (by * cz - bz * cy) - ay * (bx * cz - bz * cx) + az * (bx * cy - by * cx), a * b * c + (ax * bx + ay * by + az * bz) * c + (bx * cx + by * cy + bz * cz) * a + (cx * ax + cy * ay + cz * az) * b); } return w / (2 * Math.PI); }; }
/**
 * A cut on a solid of very many faces (a cut knurl), in the browser engine: only the faces near the tool take part. A boolean takes all of both solids in: one
 * Ø5 hole in the end of a Ø20 diamond (7,562 faces) took the engine from 249 to 2,302 MB, more than an iPad gives (2026-12-23). The near faces and the tool's
 * are split where they meet; of the part's pieces those outside the tool stay, of the tool's those inside the part (turned round), and with the faces far away
 * they must close one valid solid whose volume, less what was cut off, adds up. Null where any of that is not so or not plain (faces lying on each other the
 * unclear way, a part falling in two): the caller then cuts the usual way.
 */
function nearCut(A, B, fuzzy) {
  const T = oc.TopAbs_ShapeEnum; if (A.faces.length < NEAR_FROM) return null; const count = (sh, t) => { let n = 0; each(sh, t, () => n++); return n; }; if (count(A.shape, T.TopAbs_SOLID) !== 1 || count(A.shape, T.TopAbs_SHELL) !== 1) return null;
  try {
    const box = boxNums(B.shape), near = [], far = []; for (const F of A.faces) (boxesMeet((F._box ||= boxNums(F.face)), box, 1e-3) ? near : far).push(F); if (!near.length || near.length > A.faces.length / 2) return null;
    const make = new oc.TopoDS_Builder(), group = (L) => { const c = new oc.TopoDS_Compound(); make.MakeCompound(c); for (const F of L) make.Add(c, F.face); return c; };
    const gf = new oc.BRepAlgoAPI_BuilderAlgo(), la = new oc.NCollection_List_TopoDS_Shape(); la.Append(group(near)); la.Append(group(B.faces)); gf.SetArguments(la); gf.SetNonDestructive(true); gf.SetRunParallel(false); if (fuzzy) gf.SetFuzzyValue(fuzzy); gf.Build(range()); if (!gf.IsDone() || gf.HasErrors()) return null;
    const pieces = (L) => L.flatMap(({ face, id }) => { if (gf.IsDeleted(face)) return []; const m = listOf(gf.Modified(face)).map((x) => oc.TopoDS.Face(x)); return (m.length ? m : [face]).map((f) => ({ face: f, id })); });
    const pa = pieces(near), pb = pieces(B.faces); let inB = windings(B.shape, B.faces), inA = null; const plain = (w) => (Math.abs(w) < 0.1 ? 0 : Math.abs(w - 1) < 0.1 ? 1 : null);
    const where = (f, wind) => { for (const q of deepPoints(f)) { const r = plain(wind(q)); if (r != null) return r; } return null; };
    const hb = new Map(); for (const p of pb) { const h = hashOf(p.face); (hb.get(h) || hb.set(h, []).get(h)).push(p); } const keep = [], off = [], unsure = []; /* pieces too thin for a point to tell: both answers are tried */
    for (const p of pa) { const twin = (hb.get(hashOf(p.face)) || []).find((q) => q.face.IsSame(p.face)); if (!twin) { const w = where(p.face, inB); if (w == null) unsure.push((x) => (x ? off : keep).push(p)); else (w ? off : keep).push(p); continue; }
      /* the two lie on each other: flush (the tool's end in the part's own face, all there is behind it goes) or back to back (the tool only touches from outside) */
      const S = new oc.BRepAdaptor_Surface(p.face, true); if (S.GetType() !== oc.GeomAbs_SurfaceType.GeomAbs_Plane) return null; inA ||= windings(A.shape, A.faces); const d = S.Plane().Axis().Direction(), q = deepPoints(p.face)[0]; if (!q) return null; const e = new THREE.Vector3(d.X(), d.Y(), d.Z()).multiplyScalar(0.01), a1 = plain(inA(q.clone().add(e))), a0 = plain(inA(q.clone().sub(e))); if (a1 == null || a0 == null || a1 === a0) return null;
      const b = plain(inB(a1 ? q.clone().add(e) : q.clone().sub(e))); if (b == null) return null; twin.used = true; (b ? off : keep).push(p); if (b) off.at(-1).flush = true; }
    const walls = []; for (const p of pb) { if (p.used) continue; inA ||= windings(A.shape, A.faces); const w = where(p.face, inA); if (w == null) unsure.push((x) => x && walls.push(p)); else if (w) walls.push(p); } if (unsure.length > 4) return null;
    const wall = (p) => ({ face: oc.TopoDS.Face(p.face.Reversed()), id: p.id }), n = [keep.length, off.length, walls.length]; let F = null; for (let k = 0; k < 1 << unsure.length && !F; k++) { [keep, off, walls].forEach((L, i) => { L.length = n[i]; }); unsure.forEach((put, i) => put((k >> i) & 1)); if (!walls.length) continue; const all = [...far, ...keep, ...walls.map(wall)]; if (closesUp([...off, ...walls], true) && closesUp(all)) F = all; }
    if (!F) return null; const shape = solidOf(F), bit = solidOf([...off, ...walls]); try { oc.BRepLib.BuildCurves3d(shape); } catch { /* every edge already has one */ }
    if (!new oc.BRepCheck_Analyzer(shape, true, false).IsValid()) return null; const common = { shape: bit }; if (!addsBy('subtract', A, B, shape, common, false) && !addsBy('subtract', A, B, shape, common, 'mesh')) return null;
    if (sliverIn(group([...keep, ...walls]))) return fuzzy < SLIVER ? nearCut(A, B, SLIVER) : null; /* gaps under a thousandth of a mm closed, as the usual way does */ globalThis.cad2dLog?.(`exact subtract: ${near.length} faces near the tool cut, ${far.length} left as they were`); return { shape, faces: F.map(({ face, id }) => ({ face, id })) };
  } catch (e) { crashed(e); if (e?.name === 'RuntimeError') throw e; console.warn('not cut near the tool alone, cutting the whole part:', e?.message || e); return null; }
}
/**
 * The end of a knurled bar turned to a cone (Chamfer), in the browser engine: only the faces near the end are cut. A boolean takes all of both solids in: for
 * the 7,562 faces of a Ø20 diamond it needed 500 MB before it met a single one, 1,540 MB with its check, more than an iPad gives (2026-12-22). ring: the
 * turned tool; o a point on the axis, y the way out of the end; a and b two points [out from the axis, along y] of the cone's line. The faces near the tool are
 * split along the cone, the pieces outside it left out, and the cone's own piece closes the shell with all other faces as they were. Null on the native
 * engine (memory is no worry there) and whenever the outcome is not one closed, valid solid: the caller then cuts the usual way.
 */
export function turnEnd(A, ring, { o, y, a, b, fuzzy }) {
  if (NAT || isNat(A) || isNat(ring)) return null; const T = oc.TopAbs_ShapeEnum;
  try {
    const cones = ring.faces.filter(({ face }) => new oc.BRepAdaptor_Surface(face, true).GetType() === oc.GeomAbs_SurfaceType.GeomAbs_Cone); if (cones.length !== 1) return null; const cone = cones[0];
    const rz = (q) => { const v = new THREE.Vector3(q.X(), q.Y(), q.Z()).sub(o); const z = v.dot(y); return [v.addScaledVector(y, -z).length(), z]; };
    const l = Math.hypot(b[0] - a[0], b[1] - a[1]); let n = [(b[1] - a[1]) / l, -(b[0] - a[0]) / l]; if (n[1] < 0) n = [-n[0], -n[1]]; const past = ([r, z]) => (r - a[0]) * n[0] + (z - a[1]) * n[1]; /* how far beyond the cone: that side is turned off */
    /* a face's corners and points along its edges, as [out, along] */
    const outline = (f) => { const out = []; each(f, T.TopAbs_EDGE, (x) => { const e = oc.TopoDS.Edge(x); if (oc.BRep_Tool.Degenerated(e)) return; const c = new oc.BRepAdaptor_Curve(e), t0 = c.FirstParameter(), t1 = c.LastParameter(); for (const q of [0, 0.25, 0.5, 0.75, 1]) out.push(rz(c.Value(t0 + (t1 - t0) * q))); }); return out; };
    const box = boxNums(ring.shape); const near = [], keep = []; for (const F of A.faces) (boxesMeet(boxNums(F.face), box, 1e-3) ? near : keep).push(F); const far = keep.length; if (!near.length) return null;
    const make = new oc.TopoDS_Builder(), some = new oc.TopoDS_Compound(); make.MakeCompound(some); for (const F of near) make.Add(some, F.face);
    const gf = new oc.BRepAlgoAPI_BuilderAlgo(), la = new oc.NCollection_List_TopoDS_Shape(); la.Append(some); la.Append(cone.face); gf.SetArguments(la); gf.SetNonDestructive(true); gf.SetRunParallel(false); gf.SetFuzzyValue(fuzzy); gf.Build(range()); if (!gf.IsDone() || gf.HasErrors()) return null;
    const pieces = (f) => { if (gf.IsDeleted(f)) return []; const m = listOf(gf.Modified(f)).map((x) => oc.TopoDS.Face(x)); return m.length ? m : [f]; };
    for (const { face, id } of near) for (const f of pieces(face)) { let d = outline(f).map(past).reduce((x, q) => (Math.abs(q) > Math.abs(x) ? q : x), 0);
      if (Math.abs(d) < 1e-3) { const q = insidePoint(f); if (!q) return null; d = past(rz(P(q))); } /* its whole outline lies on the cone, as the flat end's does: a point inside it tells */ if (d < 0) keep.push({ face: f, id }); }
    const ends = outline(cone.face).map((q) => q[1]), lo = Math.min(...ends), hi = Math.max(...ends); let made = 0; /* the cone's piece on the part, not those running to the tool's own edges */
    for (const f of pieces(cone.face)) if (outline(f).every(([, z]) => z > lo + 1e-6 && z < hi - 1e-6)) { keep.push({ face: oc.TopoDS.Face(f.Reversed()), id: cone.id }); made++; } if (!made) return null;
    const shell = new oc.TopoDS_Shell(); make.MakeShell(shell); for (const F of keep) make.Add(shell, F.face); const shape = new oc.BRepBuilderAPI_MakeSolid(shell).Solid(); try { oc.BRepLib.BuildCurves3d(shape); } catch { /* every edge already has one */ }
    const by = new Map(); for (const F of keep) each(F.face, T.TopAbs_EDGE, (x) => { const e = oc.TopoDS.Edge(x); if (oc.BRep_Tool.Degenerated(e)) return; const h = hashOf(e), L = by.get(h) || []; if (!L.length) by.set(h, L); const g = L.find((q) => q.e.IsSame(e)); if (g) g.n++; else L.push({ e, n: 1 }); });
    for (const L of by.values()) for (const g of L) if (g.n !== 2) return null; /* an open edge */
    if (!new oc.BRepCheck_Analyzer(shape, true, false).IsValid() || !(volumeOf({ shape }) > 0)) return null;
    globalThis.cad2dLog?.(`turned end: ${near.length} faces near it cut, ${far} left as they were`); return { shape, faces: keep };
  } catch (e) { crashed(e); if (e?.name === 'RuntimeError') throw e; console.warn('the end could not be turned on its own faces, cutting the whole part:', e?.message || e); return null; }
}
const SLIVER = 1e-3; /* mm */
/** Has the solid a face narrower than SLIVER (about twice its area over its edge length)? */
function sliverIn(shape) {
  let thin = false; each(shape, oc.TopAbs_ShapeEnum.TopAbs_FACE, (x) => {
    if (thin) return; const g = new oc.GProp_GProps(); oc.BRepGProp.SurfaceProperties(x, g, false, false); const h = new oc.GProp_GProps(); oc.BRepGProp.LinearProperties(x, h, false, false);
    if (h.Mass() > 0 && (2 * g.Mass()) / h.Mass() < SLIVER) thin = true;
  }); return thin;
}
/** A crash inside the kernel (out of memory, 'memory access out of bounds') leaves it unfit for anything after: it is counted as a failure, so the app starts a fresh kernel and rebuilds (a knurl that ran out of memory left the next edit failing, or the window reloading) */
const crashed = (e) => { if (e instanceof WebAssembly.RuntimeError || e?.name === 'RuntimeError') { failures++; broken = true; MADE.length = 0; } };
const FULL_MB = 3600; /* of the 4 GB this engine can have */
let broken = false; /** The kernel crashed, or its memory is as good as full, since it last started: whatever it is asked next can come out wrong or as triangles (a Shell that filled it left every part opened after it so, 2026-12-23), so it is started afresh before that. Not reset by expectFailure. */
export const kernelBroken = () => broken || kernelMB() > (globalThis.__kernelFull ?? FULL_MB);
let failures = 0; /** How many exact booleans have failed since the app started: the app restarts the kernel when one fails (see app.rebuild) */
export const exactFailures = () => failures;
/** Run fn where a failed exact boolean is an expected answer, not a sign of a bad kernel (it does not count towards the restart in app.rebuild). In the native engine a join that stops with an error of OpenCascade's own is then a failed try as well, not a reason to build the part again in this engine. */
export function expectFailure(fn) { const f = failures; trying++; try { return fn(); } finally { failures = f; trying--; } }
let trying = 0;
let failsAtStart = 0; /** An exact boolean has failed since the kernel last started: on the iPad its later answers can be wrong, and one of them hung the app (the cut preview's Common on a part the kernel had already got wrong). */
export const kernelSuspect = () => failures > failsAtStart;
/** A boolean that leaves its inputs as they were (by default the kernel may change their edges' tolerances in place: on the iPad the same cut then gave a different, wrong part each time it ran, as the preview and the rebuild cut the same solid again). */
function runBoolean(kind, a, b, fuzzy = 0, glue = false) { /* glue: the two only touch on faces they share (much quicker then) */
  const mk = kind === 'fuse' ? new oc.BRepAlgoAPI_Fuse() : kind === 'common' ? new oc.BRepAlgoAPI_Common() : new oc.BRepAlgoAPI_Cut();
  const la = new oc.NCollection_List_TopoDS_Shape(); la.Append(a); const lb = new oc.NCollection_List_TopoDS_Shape(); lb.Append(b);
  mk.SetArguments(la); mk.SetTools(lb); mk.SetNonDestructive(true); mk.SetRunParallel(false); if (fuzzy) mk.SetFuzzyValue(fuzzy); if (glue) mk.SetGlue(oc.BOPAlgo_GlueEnum.BOPAlgo_GlueShift);
  const t0 = globalThis.__exactRecord ? performance.now() : 0;
  try { mk.Build(range()); } catch (e) { console.warn('exact boolean:', e); crashed(e); return null; }
  const ok = mk.IsDone() && !mk.HasErrors(); globalThis.__exactRecord?.({ op: kind, a, b, fuzzy, glue, ms: performance.now() - t0, result: ok ? mk.Shape() : null }); /* performance plan phase 1: tests record each raw operation to replay it in the native engine */ return ok ? mk : null;
}
/** Does the result add up? Cut: what is left plus what both share is the first solid. Join: the two less what they share. */
/**
 * The solid a thread groove is cut with: a profile in the plane through the axis, swept along an exact helix (a line on a
 * cylinder). `start` is on the axis where the helix begins, `dir` the way it runs, `len` its length along the axis; the
 * profile is [[r, dz]] (radius from the axis, offset along it from the helix point), closed. Right-hand unless `left`.
 * Booleans with it need a small fuzzy value (THREAD_FUZZY): without it the kernel's cut left the rod untouched.
 */
export const THREAD_FUZZY = 1e-4;
const ONE_PASS = 2000; /* faces: a knurl up to this is meshed in one pass (see meshFine) */
let COARSE_IDS = new Set(); /* face ids of thread flanks: meshed coarser (see meshFine) */
/* The numbers are a part's own: another open part has other features under them, and was drawn coarse there, with gaps where those faces meet the rest (a chamfer numbered as another part's
   knurl: 144 of them, 2026-12-23). So each part has its own list, in use while it is built, and a solid keeps what was on it when it was first drawn. */
const COARSE_OF = new WeakMap(); export function coarseFor(doc) { let l = COARSE_OF.get(doc); if (!l) COARSE_OF.set(doc, (l = new Set())); COARSE_IDS = l; }
const coarseIdsOf = (B) => B.coarseIds || (B.coarseIds = [...new Set(B.faces.filter((x) => COARSE_IDS.has(x.id)).map((x) => x.id))]);
export function threadExact({ start, dir, len, pitch, profile, left = false, uid, trim = null }) { /* trim { r, internal }: the round face the thread is cut in */
  const X = threadRun({ start: xyz(start), dir: xyz(dir), len, pitch, profile, left, uid, trim });
  profile.forEach((_, k) => COARSE_IDS.add(uid * 4096 + 16 + k)); for (const x of X.faces) COARSE_IDS.add(x.id); /* every face the thread makes (the sweep's flanks come out as many faces, not one per profile edge): meshed coarser */
  return X;
}
/** The engine's part of threadExact, on plain data (performance plan 2.D): start and dir as [x, y, z]. */
const threadRun = benched('threadExact', 0, ({ start: s0, dir: d0, len, pitch, profile, left = false, uid, trim = null }) => {
  const start = V3(s0), dir = V3(d0);
  const a = dir.clone().normalize(); const x = Math.abs(a.x) < 0.9 ? new THREE.Vector3(1, 0, 0) : new THREE.Vector3(0, 1, 0); const u = x.sub(a.clone().multiplyScalar(x.dot(a))).normalize();
  const ax3 = new oc.gp_Ax3(P(start), new oc.gp_Dir(a.x, a.y, a.z), new oc.gp_Dir(u.x, u.y, u.z));
  const rH = profile.reduce((m, [r]) => Math.max(m, r), 0); const turns = len / pitch;
  const cyl = new oc.Geom_CylindricalSurface(ax3, rH); const line = new oc.Geom2d_Line(new oc.gp_Pnt2d(0, 0), new oc.gp_Dir2d(left ? -2 * Math.PI : 2 * Math.PI, pitch));
  const edge = new oc.BRepBuilderAPI_MakeEdge(line, cyl, 0, Math.hypot(2 * Math.PI * turns, len)).Edge(); oc.BRepLib.BuildCurves3d(edge);
  const spine = new oc.BRepBuilderAPI_MakeWire(edge).Wire();
  const at = ([r, z]) => P(start.clone().addScaledVector(u, r).addScaledVector(a, z)); const mw = new oc.BRepBuilderAPI_MakeWire(); const pEdges = [];
  for (let i = 0; i < profile.length; i++) { const e = new oc.BRepBuilderAPI_MakeEdge(at(profile[i]), at(profile[(i + 1) % profile.length])).Edge(); pEdges.push(e); mw.Add(e); }
  if (!mw.IsDone()) throw new Error('thread profile');
  const mk = new oc.BRepOffsetAPI_MakePipeShell(spine); mk.SetMode(new oc.gp_Dir(a.x, a.y, a.z)); /* binormal along the axis: the profile stays in a plane through the axis all the way round */
  mk.Add(mw.Wire(), false, false); mk.Build(range()); if (!mk.IsDone() || !mk.MakeSolid()) throw new Error('the thread could not be swept');
  const shape = mk.Shape(); try { oc.BRepLib.OrientClosedSolid(oc.TopoDS.Solid(shape)); } catch { /* already a solid the right way out */ }
  const named = []; pEdges.forEach((e, k) => { for (const g of listOf(mk.Generated(e))) if (g.ShapeType() === oc.TopAbs_ShapeEnum.TopAbs_FACE) named.push({ face: oc.TopoDS.Face(g), id: uid * 4096 + 16 + k }); });
  const first = new oc.BRepBuilderAPI_MakeVertex(at(profile[0])).Vertex();
  const faces = facesOf(shape).map((f) => ({ face: f, id: named.find((n) => n.face.IsSame(f))?.id ?? uid * 4096 + (gap(first, f) < 1e-6 ? 1 : 2) }));
  let X = { shape, faces }; if (!isValidExact(X)) throw new Error('the thread solid is not valid');
  if (trim) { /* the kernel missed where a hole's wall crosses the helical flanks (the cut left the part unchanged), but cuts fine once the tool is trimmed to the face: then its side lies on the wall */
    const cyl = new oc.BRepPrimAPI_MakeCylinder(new oc.gp_Ax2(P(start.clone().addScaledVector(a, -1)), new oc.gp_Dir(a.x, a.y, a.z), new oc.gp_Dir(u.x, u.y, u.z)), trim.r, len + 2).Shape();
    const mt = runBoolean(trim.internal ? 'cut' : 'common', shape, cyl); if (!mt) throw new Error('the thread could not be trimmed to the face'); const ts = mt.Shape();
    X = { shape: ts, faces: carry(mt, faces, ts).map((x) => (!x.id ? { ...x, id: uid * 4096 + 3 } : x)) }; if (volumeOf(X) < 1e-9 || !isValidExact(X)) throw new Error('the trimmed thread solid is not valid');
  }
  return X;
}, undefined, { solid: true, args: ([a]) => [a] });
/**
 * The solid a knurl (DIN 82) is cut with: the grooves round a shaft of radius `r`, from `start` along `dir` for `len`.
 * A notched ring (n = circumference / pitch V-notches of 90°) is extruded along the axis (RAA), or swept with a 30° twist
 * one way (RBL left, RBR right); a diamond is both twists: RGE cuts either groove (raised points are left), RGV only where
 * they cross (sunk pockets, ridges left). The crests sit a little outside the shaft, so a narrow land is left on each tooth.
 */
export function knurlExact({ start, dir, len, r, pitch, code, uid, body = null }) { /* body: the exact solid; a diamond needs the band of it to be a plain round bar (see below) */
  const plain = { start: xyz(start), dir: xyz(dir), len, r, pitch, code, uid };
  let X; try { X = body ? knurlOn(body, plain) : knurlAlone(plain); } catch (e) { crashed(e); throw e; }
  COARSE_IDS.add(uid * 4096 + 16); if (/^RG/.test(code)) X.replaced = true; /* a diamond is the knurled part itself */ return X;
}
/** The engine's part of knurlExact, on plain data (performance plan 2.D); with the part as its solid (the diamond needs it), or without. */
const knurlOn = benched('knurlExact', 1, (body, p) => knurlBuild({ ...p, start: V3(p.start), dir: V3(p.dir), body }), undefined, { solid: true });
const knurlAlone = benched('knurlExact', 0, (p) => knurlBuild({ ...p, start: V3(p.start), dir: V3(p.dir), body: null }), undefined, { solid: true, args: ([a]) => [a] });
function knurlBuild({ start, dir, len, r, pitch, code, uid, body = null }) {
  const a = dir.clone().normalize(); const x = Math.abs(a.x) < 0.9 ? new THREE.Vector3(1, 0, 0) : new THREE.Vector3(0, 1, 0); const u = x.sub(a.clone().multiplyScalar(x.dot(a))).normalize(); const v = a.clone().cross(u);
  const n = Math.max(6, Math.round((2 * Math.PI * r) / pitch)); const rc = r + 0.05 * pitch; const rr = Math.max(0.3 * r, rc - (Math.PI * rc) / n); /* 90° notch: as deep as half the tooth's width */
  const rO = r + pitch; const k = Math.tan(Math.PI / 6) / r; /* turn per mm along the axis: the groove is at 30° to the axis on the shaft's face */
  const pt = (z, rad, th) => P(start.clone().addScaledVector(a, z).addScaledVector(u, rad * Math.cos(th)).addScaledVector(v, rad * Math.sin(th)));
  const D = new oc.gp_Dir(a.x, a.y, a.z), U = new oc.gp_Dir(u.x, u.y, u.z);
  /* the notched solid from zA to zB (along the axis from start): straight, or twisted one way (hand 1 left, -1 right) and turned as it would be at zA */
  const notched = (hand, zA, zB) => {
    const rot = hand * k * zA; const mw = new oc.BRepBuilderAPI_MakeWire(); const q = []; for (let i = 0; i < n; i++) { const t = (i / n) * 2 * Math.PI + rot; q.push(pt(zA, rc, t), pt(zA, rr, t + Math.PI / n)); }
    for (let i = 0; i < q.length; i++) mw.Add(new oc.BRepBuilderAPI_MakeEdge(q[i], q[(i + 1) % q.length]).Edge()); if (!mw.IsDone()) throw new Error('knurl profile'); const L = zB - zA;
    if (!hand) return new oc.BRepPrimAPI_MakePrism(new oc.BRepBuilderAPI_MakeFace(mw.Wire(), true).Face(), new oc.gp_Vec(a.x * L, a.y * L, a.z * L), false, true).Shape();
    const o = start.clone().addScaledVector(a, zA); const spine = new oc.BRepBuilderAPI_MakeWire(new oc.BRepBuilderAPI_MakeEdge(P(o), P(o.clone().addScaledVector(a, L))).Edge()).Wire();
    const cyl = new oc.Geom_CylindricalSurface(new oc.gp_Ax3(P(o), D, U), r); const line = new oc.Geom2d_Line(new oc.gp_Pnt2d(rot, 0), new oc.gp_Dir2d(hand * k, 1)); const h = new oc.BRepBuilderAPI_MakeEdge(line, cyl, 0, Math.hypot(k, 1) * L).Edge(); oc.BRepLib.BuildCurves3d(h);
    const mk = new oc.BRepOffsetAPI_MakePipeShell(spine); mk.SetMode(new oc.BRepBuilderAPI_MakeWire(h).Wire(), false, oc.BRepFill_TypeOfContact.BRepFill_NoContact);
    mk.Add(mw.Wire(), false, false); mk.Build(range()); if (!mk.IsDone() || !mk.MakeSolid()) throw new Error('the twisted knurl could not be swept'); const S = mk.Shape(); try { oc.BRepLib.OrientClosedSolid(oc.TopoDS.Solid(S)); } catch { /* already right */ } return S;
  };
  const bool = (kind, A, B, fuzzy = 0) => { const m = runBoolean(kind, A, B, fuzzy); if (!m) throw new Error('the knurl could not be made'); return m.Shape(); };
  const ext = Math.max(0.5, pitch); let shape;
  if (!/^RG/.test(code)) { /* straight or diagonal: the ring round the band less the notched solid (which runs past both ends, so none of its faces lies on them) */
    const band = new oc.BRepPrimAPI_MakeCylinder(new oc.gp_Ax2(P(start), D, U), rO, len).Shape(); shape = bool('cut', band, notched(code === 'RAA' ? 0 : code === 'RBL' ? 1 : -1, -ext, len + ext));
  } else {
    /* diamond: both twists crossing. Cut in one go this took minutes (every groove meets dozens of the other hand's), so one cell of the pattern (a tooth wide, as long as the twists take to come round by a tooth) is made and copied round and along: the pattern repeats exactly so */
    const dz = (2 * Math.PI) / n / k; const w = (2 * Math.PI) / n; const cellCache = new Map(); let first = 0; /* how many good ways of making a cell are passed over (see the sewing) */
    /* what a cell must measure, from the groove shape alone: at a radius R a twisted solid fills an arc T either side of its crest line, and the two crests run apart by k z each. The kernel can leave a groove out without an error (some sizes: a sunk diamond with one hand's grooves only, a raised one short of a few), so each cell is measured and the next way tried when it is off */
    const cellVolume = (h) => { const H = Math.PI / n, bx = rr * Math.cos(H), by = rr * Math.sin(H), ln = Math.hypot(by, rc - bx), p = by * rc / ln, fi = Math.atan2(rc - bx, by), N = 160; let both = 0, any = 0; const p0 = Math.min(p, r);
      for (let i = 0; i < N; i++) { const R = p0 + (r - p0) * (i + 0.5) / N; const T = Math.min(H, Math.max(0, fi - Math.acos(Math.min(1, p / R)))); for (let j = 0; j < N; j++) { const d = (2 * k * h * (j + 0.5) / N) % (2 * H); const o = Math.max(0, 2 * T - d) + Math.max(0, 2 * T - (2 * H - d)); both += o * R; any += Math.min(2 * H, 4 * T - o) * R; } }
      const dv = (r - p0) / N * h / N, core = p0 * p0 * H * h; return core + (code === 'RGV' ? any : both) * dv; };
    /* edges under 0.0003 mm: where grooves nearly meet in a point the kernel leaves slivers, and SOLIDWORKS then finds faces crossing themselves (Windows, 2026-12-23) */
    const tinyEdges = (c) => { let tiny = false; each(c, oc.TopAbs_ShapeEnum.TopAbs_EDGE, (x) => { if (tiny) return; const e = oc.TopoDS.Edge(x); if (oc.BRep_Tool.Degenerated(e)) return; let q = null; each(e, oc.TopAbs_ShapeEnum.TopAbs_VERTEX, (y) => { const w = oc.TopoDS.Vertex(y); if (!q) { q = w; return; } if (tiny || w.IsSame(q)) return; const A = oc.BRep_Tool.Pnt(q), C = oc.BRep_Tool.Pnt(w); if (Math.hypot(A.X() - C.X(), A.Y() - C.Y(), A.Z() - C.Z()) < 3e-4) tiny = true; }); }); return tiny; }; /* by their end points: measuring their length cost the engine memory */
    /* the first way that measures right and leaves no such edge, else the first that measures right; skip: how many good ones are passed over */
    const rightCell = (h, ways, skip = 0) => { const want = cellVolume(h); const clean = [], rough = []; for (const way of ways) { let c = null; try { c = way(); } catch { continue; } const v = volumeOf({ shape: c }); if (Math.abs(v - want) > 5e-3 * want) { globalThis.cad2dLog?.(`knurl ${code}: a cell came out ${((100 * (v - want)) / want).toFixed(1)} % off, made another way`); continue; } if (tinyEdges(c)) { rough.push(c); continue; } clean.push(c); if (clean.length > skip) break; }
      const found = [...clean, ...rough]; if (!found.length) throw new Error('its diamonds came out wrong at this size; try a slightly different pitch'); return found[Math.min(skip, found.length - 1)]; };
    const cell = (h) => { const key = h.toFixed(9); if (cellCache.has(key)) return cellCache.get(key); const e = Math.min(ext, dz);
      if (h < dz - 1e-9) { const cut = new oc.BRepPrimAPI_MakeCylinder(new oc.gp_Ax2(P(start), D, U), rO + 1, h, w).Shape(), full = cell(dz); const c = rightCell(h, [0, 1e-5, 1e-4].map((fz) => () => bool('common', full, cut, fz))); cellCache.set(key, c); return c; } /* the short last row: a full cell trimmed, so where it meets the row before, its edges are that row's exactly (a cell swept shorter differed by more than the sewing allows) */
      const C = new oc.BRepPrimAPI_MakeCylinder(new oc.gp_Ax2(P(start), D, U), rO, h, w).Shape(); const L = notched(1, -e, h + e), R = notched(-1, -e, h + e);
      const Cr = new oc.BRepPrimAPI_MakeCylinder(new oc.gp_Ax2(P(start), D, U), r, h, w).Shape(); const c = rightCell(h, code === 'RGV' ? [() => bool('cut', Cr, bool('cut', bool('cut', C, L), R)), () => bool('cut', Cr, bool('cut', bool('cut', C, L), R, 1e-5), 1e-5), () => bool('fuse', bool('common', Cr, L), bool('common', Cr, R))] : [() => bool('common', bool('common', Cr, L), R), () => bool('common', bool('common', Cr, L), R, 1e-5), () => bool('common', bool('common', Cr, R), L, 1e-5)], first); /* what stays of the bar in this cell: RGE where both notched solids keep it (trimmed to the cell first: two whole rings crossing took 10 s), RGV all but where both grooves cross */ cellCache.set(key, c); return c; };
    /* each cell's faces, sorted once: its two sides (shared with the cells either side) and its ends (shared with the next row, except at the band's ends) are left out; the rest of every copy is sewn into one closed solid. A compound of the cells, cut in one go, crashed the kernel */
    const sortCell = (c, h) => { const out = []; each(c, oc.TopAbs_ShapeEnum.TopAbs_FACE, (x) => { const F = oc.TopoDS.Face(x); let kind = 'keep'; const S = new oc.BRepAdaptor_Surface(F, true);
      if (S.GetType() === oc.GeomAbs_SurfaceType.GeomAbs_Plane) { const g = new oc.GProp_GProps(); oc.BRepGProp.SurfaceProperties(F, g, false, false); const m = g.CentreOfMass(); const q = new THREE.Vector3(m.X(), m.Y(), m.Z()).sub(start); const z = q.dot(a); const pr = q.addScaledVector(a, -z); const th = Math.atan2(pr.dot(v), pr.dot(u));
        if (Math.abs(z) < 1e-7) kind = 'bottom'; else if (Math.abs(z - h) < 1e-7) kind = 'top'; else if (Math.abs(th) < 1e-7) kind = 'side0'; else if (Math.abs(th - w) < 1e-7) kind = 'sideW'; }
      out.push(kind); }); return out; };
    /* sewn in wedges, every row of a few columns each (a wedge's own sides kept, so each closes): the kernel's sewing overflowed its stack collecting much over a thousand cells (Ø40). Wedges, not rings of rows: where two pieces meet they are joined, and a flat face through the axis carries only the profile along the length (a cut across carried the whole knurled section and took 25 s to join) */
    const rowsZ = []; for (let z = 0; z < len - 1e-9; z += dz) rowsZ.push(z); const per = n; /* all of it sewn as one piece: 2898 cells sewed in tests. In wedges joined afterwards, each join of a wedge to the rest took 20 s and 2 GB (pitch 0.7 on Ø20 x 20: 2.5 GB in all, past what the app can give the kernel) */ const chunks = []; let nCells = 0, vCells = 0; const kindsOf = new Map();
    for (let i0 = 0; i0 < n; i0 += per) { const sew = new oc.BRepBuilderAPI_Sewing(3e-5, true, true, true, false); /* at 1e-5 edges of 0.000011 mm were left where four cells meet (Ø10, pitch 1) */ const i1 = Math.min(n, i0 + per); const whole = i0 === 0 && i1 === n; let vChunk = 0;
      for (let ri = 0; ri < rowsZ.length; ri++) { const z = rowsZ[ri]; const h = Math.min(dz, len - z); const c = cell(h); const key = h.toFixed(9); if (!kindsOf.has(key)) kindsOf.set(key, sortCell(c, h)); const kinds = kindsOf.get(key); vChunk += (i1 - i0) * volumeOf({ shape: c });
        for (let i = i0; i < i1; i++) { const tr = new oc.gp_Trsf(); tr.SetRotation(new oc.gp_Ax1(P(start), D), i * w); const tt = new oc.gp_Trsf(); tt.SetTranslation(new oc.gp_Vec(a.x * z, a.y * z, a.z * z)); const moved = c.Moved(new oc.TopLoc_Location(tt.Multiplied(tr)), false); nCells++;
          let fi = 0; each(moved, oc.TopAbs_ShapeEnum.TopAbs_FACE, (x) => { const kd = kinds[fi++]; if (kd === 'keep' || (kd === 'bottom' && ri === 0) || (kd === 'top' && ri === rowsZ.length - 1) || (!whole && ((kd === 'side0' && i === i0) || (kd === 'sideW' && i === i1 - 1)))) sew.Add(x); }); } }
      sew.Perform(range());
      if (first < 2 && (sew.NbFreeEdges() || sew.NbMultipleEdges())) { globalThis.cad2dLog?.(`knurl ${code}: ${sew.NbFreeEdges()} edges did not join, cells made another way`); first++; cellCache.clear(); kindsOf.clear(); try { sew.delete(); } catch { /* ignore */ } i0 -= per; continue; } /* a cell of the right size whose edges do not match its neighbour's: a sunk diamond of pitch 1.5 or 1.6 on Ø5 (2026-12-23) */
      if (sew.NbFreeEdges() || sew.NbMultipleEdges()) throw new Error(`the diamond cells did not join (${sew.NbFreeEdges()} open, ${sew.NbMultipleEdges()} doubled edges)`);
      let shell = null; each(sew.SewedShape(), oc.TopAbs_ShapeEnum.TopAbs_SHELL, (x) => { if (!shell) shell = oc.TopoDS.Shell(x); }); if (!shell) throw new Error('the diamond cells did not make a closed shell'); try { sew.delete(); } catch { /* ignore */ } /* its working copy of every cell */
      let so = new oc.BRepBuilderAPI_MakeSolid(shell).Solid(); if (volumeOf({ shape: so }) < 0) so = oc.TopoDS.Solid(so.Reversed()); /* the sewn shell is closed and checked by its volume next; ShapeFix_Solid took 1.1 GB here */  const vS = volumeOf({ shape: so }); if (Math.abs(vS - vChunk) > 1e-4 * vChunk) throw new Error(`a joined piece of the diamond is ${vS.toFixed(2)} mm³, not ${vChunk.toFixed(2)}`); chunks.push(so); vCells += vChunk; }
    globalThis.cad2dLog?.(`knurl ${code}: ${nCells} cells joined in ${chunks.length} piece${chunks.length > 1 ? 's' : ''}`);
    /* the bar is replaced over the band: cut away (a plain cylinder: quick), and the knurled pieces joined in its place one by one (each meets the rest only on flat ends). Cutting the grooves out of the bar in one go crashed the kernel */
    if (!body) throw new Error('no body');
    const bar = new oc.BRepPrimAPI_MakeCylinder(new oc.gp_Ax2(P(start), D, U), r, len).Shape(); const inBar = runBoolean('common', body.shape, bar); const vIn = inBar ? volumeOf({ shape: inBar.Shape() }) : 0; const vBar = Math.PI * r * r * len;
    if (Math.abs(vIn - vBar) > 1e-5 * vBar + 1e-4) throw new Error('a diamond knurl is cut only where the shaft is a plain solid bar (here something else, a hole or a groove, is inside the knurled length); use a Cosmetic Knurl');
    const ring = new oc.BRepPrimAPI_MakeCylinder(new oc.gp_Ax2(P(start), D, U), rO, len).Shape(); const m1 = runBoolean('cut', body.shape, ring); if (!m1) throw new Error('the bar could not be cut back');
    const ops = [m1]; shape = m1.Shape(); const vO = volumeOf({ shape }), v0 = volumeOf(body);
    for (const ch of chunks) { const m = runBoolean('fuse', shape, ch, 0, true); /* glued: they only touch */ if (!m) throw new Error('the knurled band could not be joined'); ops.push(m); shape = m.Shape(); }
    const vN = volumeOf({ shape }); if (Math.abs(vN - (vO + vCells)) > 1e-5 * v0 + 1e-3) throw new Error(`the knurled part is ${vN.toFixed(2)} mm³, not ${(vO + vCells).toFixed(2)}`); globalThis.cad2dLog?.(`knurl ${code}: ${(v0 - vN).toFixed(3)} mm³ removed`);
    const quickCarry = (op, inputs) => { const pairs = []; for (const { face, id } of inputs) { if (op.IsDeleted(face)) continue; const mod = listOf(op.Modified(face)); if (mod.length) for (const m of mod) pairs.push({ face: m, id }); else pairs.push({ face, id }); } return pairs; }; /* the part's own few faces, followed through both steps; carry() compares every face of the result with every other */
    let named = body.faces; for (const op of ops) named = quickCarry(op, named); const faces = [];
    /* a flat end of the shaft the knurl runs out to keeps its name: it was replaced with the band, and as one more knurl face, picking the top of a bar knurled all along picked all 9,828 faces (Shell never ended, Hole Wizard and Chamfer refused it: Windows 21h) */
    const flat = (F) => { const S = new oc.BRepAdaptor_Surface(F, true); if (S.GetType() !== oc.GeomAbs_SurfaceType.GeomAbs_Plane) return null; const Q = S.Plane(), d = Q.Axis().Direction(), o = Q.Location(); if (Math.abs(d.X() * a.x + d.Y() * a.y + d.Z() * a.z) < 1 - 1e-9) return null; return (o.X() - start.x) * a.x + (o.Y() - start.y) * a.y + (o.Z() - start.z) * a.z; };
    const caps = []; for (const z of [0, len]) { const c = new oc.BRepBuilderAPI_MakeVertex(P(start.clone().addScaledVector(a, z))).Vertex(); const f = body.faces.find((x) => { const at = flat(x.face); return at != null && Math.abs(at - z) < 1e-6 && gap(c, x.face) < 1e-6; }); if (f) caps.push([z, f.id]); }
    const capOf = (F) => { if (!caps.length) return 0; const at = flat(F); return at == null ? 0 : caps.find(([z]) => Math.abs(at - z) < 1e-6)?.[1] || 0; };
    each(shape, oc.TopAbs_ShapeEnum.TopAbs_FACE, (x) => { const F = oc.TopoDS.Face(x); faces.push({ face: F, id: named.find((q) => q.face.IsSame(F))?.id || capOf(F) || uid * 4096 + 16 }); });
    for (const m of [inBar, ...ops]) { try { m?.delete(); } catch { /* ignore */ } } /* the joins' working copies, no longer asked anything */
    return { ...joinCells({ shape, faces }, uid * 4096 + 16, caps.map((x) => x[1]), capOf, 1e-5 * v0 + 1e-3), replaced: true };
  }
  const faces = []; each(shape, oc.TopAbs_ShapeEnum.TopAbs_FACE, (f) => faces.push({ face: oc.TopoDS.Face(f), id: uid * 4096 + 16 })); /* not facesOf: its check for repeats compares every face with every other (96 million checks on a Ø20 diamond), and the copies repeat none */
  const X = { shape, faces }; globalThis.cad2dLog?.(`knurl ${code}: ${faces.length} faces`); return X;
}
/** A diamond's band is made of cells, so its flat ends came as pie slices meeting in the middle (63 on a Ø20) and its lands in halves, also in the STEP file. Neighbours with the same name (the knurl's or a flat end's) are joined; every other edge is kept, so the shaft beside the band is not joined to the lands. The solid as it was if the volume moves. */
function joinCells(X, knurl, caps, capOf, tol) { /* on most sunk diamonds joining the lands spoils the solid (they hang together all round the bar): then the flat ends alone (2026-12-23) */
  const Y = joinNamed(X, new Set([knurl, ...caps]), knurl, capOf, tol); return Y === X && caps.length ? joinNamed(X, new Set(caps), knurl, capOf, tol) : Y;
}
function joinNamed(X, ids, knurl, capOf, tol) {
  const E = oc.TopAbs_ShapeEnum.TopAbs_EDGE, by = new Map(), junk = []; let out = null;
  try {
    for (const { face, id } of X.faces) each(face, E, (e) => { junk.push(e); const h = hashOf(e), L = by.get(h); if (L) L.push({ e, id }); else by.set(h, [{ e, id }]); });
    const u = new oc.ShapeUpgrade_UnifySameDomain(X.shape, true, true, false); junk.push(u); for (const L of by.values()) for (const { e, id } of L) if (!ids.has(id) || L.some((q) => q.id !== id && q.e.IsSame(e))) u.KeepShape(e);
    u.Build(); const shape = u.Shape(); if (Math.abs(volumeOf({ shape }) - volumeOf(X)) > tol) return X; const ck = new oc.BRepCheck_Analyzer(shape, true, false); junk.push(ck); if (!ck.IsValid()) return X;
    const find = faceFinder(X.faces), faces = []; each(shape, oc.TopAbs_ShapeEnum.TopAbs_FACE, (x) => { const F = oc.TopoDS.Face(x); faces.push({ face: F, id: find(F)?.id || capOf(F) || knurl }); }); out = { shape, faces }; globalThis.cad2dLog?.(`knurl: ${X.faces.length} faces joined to ${faces.length}`); return out;
  } finally { for (const o of junk) { try { o.delete(); } catch { /* ignore */ } } } /* 40,000 edges and the joiner's own copy: the engine's memory only grows */
}
function adds(op, a, b, shape, quick = false, fuzzy = 0) {
  const cm = runBoolean('common', a.shape, b.shape, fuzzy); if (!cm) return false; const common = { shape: cm.Shape() };
  for (const precise of quick ? [false, 'mesh'] : [false, 'mesh', true]) { if (addsBy(op, a, b, shape, common, precise, fuzzy >= THREAD_FUZZY)) return true; } return false; /* the quick volumes first, then from the triangles, and only then the slow precise way before a cut is refused */
}
function addsBy(op, a, b, shape, common, precise, thread = false) {
  const vA = volumeOf(a, precise), vB = volumeOf(b, precise), vR = volumeOf({ shape }, precise), vC = volumeOf(common, precise);
  /* rounding: the iPad's kernel was 0.1 mm³ off on a 50 000 mm³ hub (2e-6) on a cut that was right, and the mesh fallback drew stripes; a wrong cut is off by about the whole shared volume, so up to 1e-5 of the part, and never more than 1e-3 of what the two share, still passes */
  const want = op === 'union' ? vA + vB - vC : vA - vC; const ok = Math.abs(vR - want) <= Math.max(1e-6 * Math.max(vA, vB) + 1e-3, Math.min(1e-5 * Math.max(vA, vB), 1e-3 * vC), precise ? 0.02 * vC : 0, thread && vR < vA ? 0.05 * vC : 0); /* a thread: the quick measure of helical faces was 1.7% of the groove off on an M8x1 x 40 that was right (the triangles agreed), and a wrong thread cut is off by all of it (usually nothing is removed) */ /* measured precisely, 2% of what the two share: a wrong cut is off by about all of it */
  globalThis.cad2dLog?.(`exact ${op}: ${vA.toFixed(1)} ${op === 'union' ? '+' : '-'} ${vB.toFixed(1)} (shared ${vC.toFixed(1)}) -> ${vR.toFixed(1)}${ok ? '' : ` NOT ${want.toFixed(1)}`}${precise === 'mesh' ? ' (measured on the triangles)' : precise ? ' (measured precisely)' : ''}`); return ok;
}
/** The material two exact solids share, as a mesh for the cut preview (null when they share none). The mesh way drew a wall the cut runs along as stripes. */
export function commonMesh(A, B) { return commonSolid(A, B)?.geom || null; }
/** The material two exact solids share: { volume, geom } (geom meshed, and exact itself), null when they share none, undefined when the engine failed. Interference Detection uses it. */
export function commonSolid(A, B) {
  if (NAT || isNat(A) || isNat(B)) { /* Interference Detection on native solids (performance plan 3.3 step 1): the shared volume made in the engine, its faces all named 1 */
    let X; try { X = natRun('commonSolid', 2, [A, B], () => [], true); } catch (e) { if (e?.failed) return /no common volume/.test(e.message) ? null : undefined; throw e; }
    return { volume: volumeOf(X), geom: meshExact(X) }; } const mk = runBoolean('common', A.shape, B.shape); if (!mk) return undefined; const shape = mk.Shape(); const volume = volumeOf({ shape }); if (!(volume >= 1e-9)) return null; return { volume, geom: meshExact({ shape, faces: facesOf(shape).map((face) => ({ face, id: 1 })) }) }; }
const IDENTITY = { elements: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1] };
const freshCopy = (X) => transformExactRun(X, IDENTITY, (id) => id); /* inside this engine's own boolean: never sent to the native engine */
/**
 * Merges neighbouring faces that lie on the same surface, as the mesh booleans do, so a join leaves no stray seams.
 * The merged face takes the name of the largest face it was made of (the kernel's own record of this cannot be read here).
 */
function unify(X, inputs = [], redo = null) { /* redo: makes X again, unharmed */
  const u = new oc.ShapeUpgrade_UnifySameDomain(X.shape, true, true, false); u.Build(); let shape = u.Shape(), now = facesOf(shape); const sound = (sh) => new oc.BRepCheck_Analyzer(sh, true, false).IsValid();
  const named = (Q) => { const find = faceFinder(Q.faces); return { shape, faces: now.map((face) => ({ face, id: find(face)?.id || nameByPlace(face, Q.faces.filter((x) => x.id)) || nameByPlace(face, inputs.filter((x) => x.id)) })) }; }; /* last, the faces it was made from: a groove's wall is a piece of the cutting tool's */
  /* joining can spoil a sound solid without a word: the lands of a sunk diamond knurl hang together all round the bar, and any cut on one (8 of 9 sizes) left a part that failed the check and was drawn with a third more volume (2026-12-23). Then only flat faces are joined, or if that fails too, none */
  /* also when no face went: joining edges alone spoiled a torus cut by a hole (a real printed part, 2026-12-23), and it spoils the cut it was given too. So the cut is made again and only its faces are joined, or if that fails too, nothing */
  if (redo && !shape.IsSame(X.shape) && !sound(shape) && !sound(X.shape)) { let Y = redo(); if (Y && sound(Y.shape)) { globalThis.cad2dLog?.('edges not joined: that would spoil the solid'); const w = new oc.ShapeUpgrade_UnifySameDomain(Y.shape, false, true, false); w.Build(); shape = w.Shape(); if (!sound(shape)) { Y = redo(); shape = Y.shape; } X = Y; now = facesOf(shape); return named(X); } }
  if (!shape.IsSame(X.shape) && !sound(shape) && sound(X.shape)) { globalThis.cad2dLog?.(`faces not joined: ${X.faces.length} to ${now.length} would spoil the solid`); shape = joinFlats(X); if (shape !== X.shape && !sound(shape)) shape = X.shape; now = facesOf(shape); }
  return named(X);
}
/** A solid with only its flat neighbours joined: every edge of a curved face is kept. */
function joinFlats(X) {
  const by = new Map(), u = new oc.ShapeUpgrade_UnifySameDomain(X.shape, true, true, false); for (const { face } of X.faces) { const flat = new oc.BRepAdaptor_Surface(face, true).GetType() === oc.GeomAbs_SurfaceType.GeomAbs_Plane; if (!flat) each(face, oc.TopAbs_ShapeEnum.TopAbs_EDGE, (e) => { const h = hashOf(e), L = by.get(h); if (L?.some((q) => q.IsSame(e))) return; if (L) L.push(e); else by.set(h, [e]); u.KeepShape(e); }); }
  try { u.Build(); return u.Shape(); } catch (e) { crashed(e); return X.shape; }
}
const areaOf = (f) => { const g = new oc.GProp_GProps(); oc.BRepGProp.SurfaceProperties(f, g, false, false); return g.Mass(); };
/** The name of the largest old face that lies on this face (tested at a point inside each old face). */
function nameByPlace(face, old) {
  let best = null; const fb = boxNums(face);
  const near = []; for (const o of old) { if (o._box === undefined) o._box = boxNums(o.face); if (boxesMeet(o._box, fb, 2e-3)) near.push(o); } /* an old face's points lie in its own box: where the boxes do not meet it cannot be on this face, and needs no mesh (a cut on a knurl names 2,200 merged faces among 9,832 old ones) */
  const one = near.every((o) => o.id === near[0].id); if (one) { const within = (o) => [0, 1, 2].every((k) => o._box[k] >= fb[k] - 2e-3 && o._box[k + 3] <= fb[k + 3] + 2e-3); near.sort((x, y) => within(y) - within(x)); } /* every face it can be has the same name: the first one found on it settles it, looking first at those wholly within its box */
  for (const o of near) { if (o._ips === undefined) o._ips = insidePoints(o.face); let on = false; for (const q of o._ips) { if (!nearBox(q, fb, 1e-3)) continue; /* only old faces near this one are measured */ const mv = new oc.BRepBuilderAPI_MakeVertex(P(q)); on = gap(mv.Vertex(), face) <= 1e-6; try { mv.delete(); } catch { /* ignore */ } if (on) break; } if (!on) continue; if (one) return o.id; /* a few points of the old face, not one: one point can fall on a stretch of it that went to a neighbouring face (a cut wall that runs on along the part's own edge), and the new face was left unnamed */ const a = areaOf(o.face); if (!best || a > best.a * (1 + 1e-9) || (a >= best.a * (1 - 1e-9) && o.id > best.id)) best = { a, id: o.id }; } /* the larger old face names it; two of the same area (within 1e-9 of it): the higher name, so the last digit of the area sum, which differs between machines, never decides */
  if (best) return best.id;
  const q = insidePoint(face); if (q) { const mv = new oc.BRepBuilderAPI_MakeVertex(P(q)); const v = mv.Vertex(); const gs = []; for (const o of old) { if (!nearBox(q, o._box, 0.7)) continue; gs.push({ g: gap(v, o.face), id: o.id }); } try { mv.delete(); } catch { /* ignore */ } gs.sort((x, y) => x.g - y.g); if (gs.length && gs[0].g < 0.6 && (gs.length < 2 || gs[1].g > gs[0].g * 2 + 1e-9)) return gs[0].id; } /* the point comes from a coarse mesh, so on a curved face it can sit up to half a millimetre off: the nearest old face within that takes it */
  return 0;
}
/** A copy of a face to mesh on its own: meshing a solid's faces one at a time left their edges' meshes at odds, and the solid then failed the validity check (a right shell was refused, and later cuts could not copy the part). */
const apart = (face) => oc.TopoDS.Face(new oc.BRepBuilderAPI_Transform(face, new oc.gp_Trsf(), true).Shape());
/** Up to three points inside a face: the middles of its first, middle and last triangles, from a quick coarse mesh of the face alone. */
function insidePoints(face) {
  const fc = apart(face); new oc.BRepMesh_IncrementalMesh(fc, 0.5, true, 0.5, false); const loc = new oc.TopLoc_Location(); const h = oc.BRep_Tool.Triangulation(fc, loc, 0); const T = h && (h.NbTriangles ? h : h.get && h.get()); if (!T || !T.NbTriangles()) return [];
  const tr = loc.Transformation(); const n = T.NbTriangles(); return [...new Set([1, Math.ceil(n / 2), n])].map((k) => { const t = T.Triangle(k); const q = [t.Value(1), t.Value(2), t.Value(3)].map((m) => T.Node(m).Transformed(tr)); return onFace(face, new THREE.Vector3((q[0].X() + q[1].X() + q[2].X()) / 3, (q[0].Y() + q[1].Y() + q[2].Y()) / 3, (q[0].Z() + q[1].Z() + q[2].Z()) / 3)); });
}
/** The point of a face nearest q: a triangle's middle lies off a curved face by the mesh's sag, and a point off the face never tests as lying on it. */
function onFace(face, q) {
  let d = null, r = null, mv = null; try { mv = new oc.BRepBuilderAPI_MakeVertex(P(q)); d = new oc.BRepExtrema_DistShapeShape(); d.LoadS1(mv.Vertex()); d.LoadS2(face); r = range(); d.Perform(r); if (!d.IsDone() || d.NbSolution() < 1) return q; const p = d.PointOnShape2(1); return new THREE.Vector3(p.X(), p.Y(), p.Z()); } catch { return q; } finally { try { d?.delete(); r?.delete(); mv?.delete(); } catch { /* already gone */ } }
}
/** A point inside a face: the middle of its first triangle, from a quick coarse mesh of the face alone. */
function insidePoint(face) {
  const fc = apart(face); new oc.BRepMesh_IncrementalMesh(fc, 0.5, true, 0.5, false); const loc = new oc.TopLoc_Location(); const h = oc.BRep_Tool.Triangulation(fc, loc, 0); const T = h && (h.NbTriangles ? h : h.get && h.get()); if (!T || !T.NbTriangles()) return null;
  const tr = loc.Transformation(); const t = T.Triangle(1); const q = [t.Value(1), t.Value(2), t.Value(3)].map((n) => T.Node(n).Transformed(tr)); return new THREE.Vector3((q[0].X() + q[1].X() + q[2].X()) / 3, (q[0].Y() + q[1].Y() + q[2].Y()) / 3, (q[0].Z() + q[1].Z() + q[2].Z()) / 3);
}

/** The exact edge that a mesh edge stands for: the edge between the two named faces, nearest the given point. */
/** An exact solid's edges, indexed once (hashed, not compared pairwise): face ids beside each edge, its end vertices and the edges
 *  meeting at each vertex. Cached on the solid (performance plan 1.3.8). */
function edgeIndex(B) {
  if (B._edgeIx && B._edgeIx.shape === B.shape) return B._edgeIx;
  /* the kernel's hashed shape maps cannot be built in this WebAssembly build: shapes are bucketed by where they are (the same edge seen
     from both its faces has exactly the same midpoint) and compared with IsSame only within a bucket */
  const shapeMap = (keyOf) => { const by = new Map(), list = [null]; return { list, add(x) { const k = keyOf(x); let b = by.get(k); if (!b) by.set(k, (b = [])); for (const i of b) if (list[i].IsSame(x)) return i; list.push(x); b.push(list.length - 1); return list.length - 1; } }; };
  const ptKey = (q) => `${q.X()},${q.Y()},${q.Z()}`;
  const EM = shapeMap((x) => { const c = new oc.BRepAdaptor_Curve(oc.TopoDS.Edge(x)); return ptKey(c.Value((c.FirstParameter() + c.LastParameter()) / 2)); });
  const VM = shapeMap((x) => ptKey(oc.BRep_Tool.Pnt(oc.TopoDS.Vertex(x))));
  const ids = [], ends = [], atV = [];
  for (const { face, id } of B.faces) each(face, oc.TopAbs_ShapeEnum.TopAbs_EDGE, (x) => { const i = EM.add(x); (ids[i] ||= new Set()).add(id); });
  for (let i = 1; i < EM.list.length; i++) { const vs = []; each(EM.list[i], oc.TopAbs_ShapeEnum.TopAbs_VERTEX, (v) => { const j = VM.add(v); if (!vs.includes(j)) vs.push(j); (atV[j] ||= new Set()).add(i); }); ends[i] = vs; }
  return (B._edgeIx = { shape: B.shape, ids, ends, atV, edge: (i) => oc.TopoDS.Edge(EM.list[i]), vertex: (j) => oc.TopoDS.Vertex(VM.list[j]) });
}
/** The direction an edge leaves vertex j by (a short step along it from that end). */
function leaving(ix, i, j) {
  const c = new oc.BRepAdaptor_Curve(ix.edge(i)); const a = c.FirstParameter(), b = c.LastParameter(); const v = oc.BRep_Tool.Pnt(ix.vertex(j));
  const P = (t) => { const q = c.Value(t); return new THREE.Vector3(q.X(), q.Y(), q.Z()); }; const V = new THREE.Vector3(v.X(), v.Y(), v.Z());
  const atA = P(a).distanceTo(V) <= P(b).distanceTo(V); const t0 = atA ? a : b, t1 = atA ? a + (b - a) * 1e-3 : b - (b - a) * 1e-3; return P(t1).sub(P(t0)).normalize();
}
/**
 * Fillet edges picked as edge refs [{ f: [f0, f1], p }], found on the exact solids without meshing them (performance plan 1.3.8):
 * per body (bodies: [{ B, key }] in order) the list of exact edges in pick order, or null when the old way must decide: a pick that
 * does not name exactly one exact edge between two different faces, or an edge whose end meets another within `soft` (cos of the turn),
 * where the old tangent chaining might go on.
 */
export function exactFilletPicks(bodies, refs, soft) { if (NAT || bodies.some((x) => isNat(x.B))) { const v = natRun('exactFilletPicks', bodies.length, [...bodies.map((x) => x.B), refs, soft], (rest) => rest, false); return v && new Map(v.map(([i, e]) => [bodies[i].key, e])); } const R = globalThis.__exactBench; if (!R || benchDepth) return exactFilletPicksRun(bodies, refs, soft); /* performance plan 2.D.3: recorded with each pick's edges as their places among the body's edges */
  const solids = bodies.map((x) => x.B), inputs = R.before?.(solids); const t0 = performance.now(); let out = null, err = null; benchDepth++; try { out = exactFilletPicksRun(bodies, refs, soft); } catch (e) { err = e; } finally { benchDepth--; }
  const value = err ? null : out && [...out].map(([key, edges]) => [bodies.findIndex((x) => x.key === key), benchEdges(bodies.find((x) => x.key === key).B, edges)]);
  R({ fn: 'exactFilletPicks', args: [refs, soft], solids, inputs, ms: performance.now() - t0, value, error: err?.message || null }); if (err) throw err; return out;
}
function exactFilletPicksRun(bodies, refs, soft) {
  const out = new Map(), seen = new Set();
  for (const r of refs) {
    if (!r.f || r.f[0] === r.f[1]) return null; let best = null;
    for (const { B, key } of bodies) { const ix = edgeIndex(B); const cand = []; for (let i = 1; i < ix.ids.length; i++) { const s = ix.ids[i]; if (s && s.has(r.f[0]) && s.has(r.f[1])) cand.push(i); }
      if (!cand.length) continue; if (cand.length > 1) return null;
      const d = r.p ? distToEdge(ix.edge(cand[0]), { x: r.p[0], y: r.p[1], z: r.p[2] }) : 0; if (!best || d < best.d) best = { key, ix, i: cand[0], d }; }
    if (!best) return null; const { key, ix, i } = best; if (seen.has(key + ':' + i)) continue; seen.add(key + ':' + i);
    if (!out.has(key)) out.set(key, { ix, list: [] }); out.get(key).list.push(i);
  }
  /* the old way's tangent chaining goes on from each edge's ends into an edge that turns less than `soft`: only edges already picked may do so */
  for (const [key, { ix, list }] of out) for (const i of list) if (ix.ends[i].length === 2) for (const j of ix.ends[i]) { const t1 = leaving(ix, i, j).negate();
    for (const k of ix.atV[j]) { if (k === i || seen.has(key + ':' + k) || ix.ids[k].size < 2 || ix.ends[k].length < 2) continue; if (t1.dot(leaving(ix, k, j)) > soft) return null; } }
  return new Map([...out].map(([key, { ix, list }]) => [key, list.map((i) => ix.edge(i))]));
}
/** The edge the faces named f0 and f1 share (f0 === f1: an edge only that face has), nearest `near`. Natively, its place among the solid's edges ({ nedge }), which filletExact takes. */
export const edgeBetween = benched('edgeBetween', 1, edgeBetweenRun, (e, a) => (e ? benchEdges(a[0], [e])[0] : null), { args: (rest) => [rest[0], rest[1], rest[2] ? v3(rest[2]) : null] });
function edgeBetweenRun(B, f0, f1, near) {
  if (f0 !== f1) { /* performance plan 1.3.7: only the two named faces' edges are compared (all the part's edges against each other took 3 s of an intake manifold's rebuild) */
    const of = (fid) => { const out = []; for (const { face, id } of B.faces) if (id === fid) each(face, oc.TopAbs_ShapeEnum.TopAbs_EDGE, (x) => { const e = oc.TopoDS.Edge(x); if (!out.some((q) => q.IsSame(e))) out.push(e); }); return out; };
    const E1 = of(f1); let best = null;
    for (const e of of(f0)) { if (!E1.some((q) => q.IsSame(e))) continue; const d = near ? distToEdge(e, near) : 0; if (!best || d < best.d) best = { edge: e, d }; }
    return best?.edge || null;
  }
  const owners = []; // [{ edge, ids: Set }]
  for (const { face, id } of B.faces) each(face, oc.TopAbs_ShapeEnum.TopAbs_EDGE, (x) => { const e = oc.TopoDS.Edge(x); let o = owners.find((q) => q.edge.IsSame(e)); if (!o) owners.push((o = { edge: e, ids: new Set() })); o.ids.add(id); });
  let best = null;
  for (const o of owners) { if (!(o.ids.has(f0) && o.ids.has(f1) && (f0 !== f1 || o.ids.size === 1))) continue; const d = near ? distToEdge(o.edge, near) : 0; if (!best || d < best.d) best = { edge: o.edge, d }; }
  return best?.edge || null;
}
function distToEdge(e, p) { const c = new oc.BRepAdaptor_Curve(e); const a = c.FirstParameter(), b = c.LastParameter(); let m = Infinity; for (let i = 0; i <= 32; i++) { const q = c.Value(a + ((b - a) * i) / 32); m = Math.min(m, Math.hypot(q.X() - p.x, q.Y() - p.y, q.Z() - p.z)); } return m; }

/**
 * Constant-radius fillet on exact edges. New faces are named FACE(uid, 16 + k) in the order the kernel lists them.
 * The kernel loses whatever is joined inside a hole of a face it rounds (a wall with tabs standing on it: the wall comes
 * back whole and the tabs are gone, and the solid is still valid). So a result that lost faces far from the rounded
 * edges is refused; then each such planar face is cut across its holes, the fillet made again, and the pieces joined back.
 */
/**
 * Shell: the solid hollowed to wall thickness t (outward: the walls grow out instead), the faces with ids in `removed` left open.
 * Exact walls meet in sharp corners as in SOLIDWORKS; the mesh way pushed each corner point in by t and, on a part whose top
 * steps down at two notches, stood the inner walls up through the outer ones as blocks above the rim. Faces: the outer ones keep
 * their ids, each inner wall is innerId(the face it lies behind), and the rim round each opening is innerId(the removed face) + 1.
 */
/** Each face id of the solids with the id of the wall behind it (innerId), as plain data for the native engine. */
const innerTable = (Bs, innerId) => { const m = new Map(); for (const B of Bs) for (const x of B.faces) if (!m.has(x.id)) m.set(x.id, innerId(x.id)); return [...m]; };
export function shellExact(B, removed, t, outward, innerId) {
  if (globalThis.__failShell?.()) throw new Error('the exact shell failed'); /* tests: stands in for the kernel giving up */
  return shellExactB(B, removed, t, outward, innerId);
}
const shellExactB = benched('shellExact', 1, shellExactRun, undefined, { solid: true, args: ([removed, t, outward, innerId], [B]) => [[...removed], t, !!outward, innerTable([B], innerId)] });
/** The same solid with corners, edges and faces of its own, for a step of the kernel that changes the solid it is given. Names go by the faces' places, and each face keeps the way it is turned. */
function ownCopy(B) {
  const shape = new oc.BRepBuilderAPI_Transform(B.shape, new oc.gp_Trsf(), true).Shape(), L = facesOf(B.shape), M = facesOf(shape), by = new Map(); L.forEach((f, i) => { const h = hashOf(f); if (by.has(h)) by.get(h).push(i); else by.set(h, [i]); });
  return { ...B, shape, faces: B.faces.map((x) => { const i = by.get(hashOf(x.face))?.find((k) => L[k].IsSame(x.face)); if (i == null || !M[i]) throw new Error('the exact shell failed'); return { ...x, face: x.face.Orientation() === L[i].Orientation() ? M[i] : oc.TopoDS.Face(M[i].Reversed()) }; }) };
}
function shellExactRun(B, removed, t, outward, innerId) {
  const opens = B.faces.some((x) => removed.has(x.id)), able = opens && !outward && B.faces.length <= PIECES_MAX; let X = null, first = null;
  if (opens) B = ownCopy(B); /* the kernel's thick solid writes into the part it is given, refused or not (24a: a refused Shell loosened it from 0.0067 to 0.0118 mm and made the next try slower) */
  try { X = shellOffset(B, removed, t, outward, innerId); } catch (e) { if (!able || e?.name === 'RuntimeError') throw e; first = e; }
  if (!able) return X; let parts = null; try { parts = shellParts(B, removed, t); } catch (e) { crashed(e); }
  if (X) { const v = volumeOf(X), most = parts ? parts.all.reduce((n, shape) => n + volumeOf({ shape }), 0) : Infinity; /* a wall holds no more than its slabs and corner pieces together: the kernel left the teeth of an HTD pulley full (2,378 mm³ for 1,419), valid and unsaid */
    if (v <= most * 1.001 + 1e-3 && !(looseness(X.shape) > 5e-3 && Math.abs(v - volumeOf(X, 'mesh')) > 5e-3 * v)) return X; /* or valid, yet loose and its volume wrong: 1.3% on a linear rail */
    if (v > most * 1.01) { first = new Error('the exact shell came out wrong'); X = null; } }
  try { if (parts) return shellPieces(B, parts, t, innerId); } catch (e) { crashed(e); } if (X) return X; throw first; /* the reason the usual way gave */
}
/** The kernel's own thick solid. */
function shellOffset(B, removed, t, outward, innerId) {
  const open = B.faces.filter((x) => removed.has(x.id)); const kept = B.faces.filter((x) => !removed.has(x.id)); if (!open.length) return hollowExact(B, t, outward, innerId); const L = new oc.NCollection_List_TopoDS_Shape(); for (const x of open) L.Append(x.face);
  const mk = new oc.BRepOffsetAPI_MakeThickSolid(); const r = range();
  try { mk.MakeThickSolidByJoin(B.shape, L, outward ? t : -t, 1e-6, oc.BRepOffset_Mode.BRepOffset_Skin, false, false, oc.GeomAbs_JoinType.GeomAbs_Intersection, false, r); } catch (e) { throw new Error('the exact shell failed: ' + (kernelMessage(e) || e)); }
  if (!mk.IsDone()) throw new Error('the exact shell failed'); let shape = mk.Shape();
  if (!isValidExact({ shape })) throw new Error('the exact shell came out invalid'); /* checked before the faces are named: naming meshes each face */
  const faces = carry(mk, kept, shape);
  const fixed = refaceLoose(shape); if (fixed) { shape = fixed.shape; for (const x of faces) { const m = [...fixed.map.entries()].find(([o]) => o.IsSame(x.face)); if (m) x.face = m[1]; } }
  /* the kernel says which inner wall each kept face made (Generated), and that the open face became the rim (Modified): no measuring needed, which on spline walls took over a minute */
  const from = []; for (const o of kept) for (const g of listOf(mk.Generated(o.face))) from.push({ face: g, id: innerId(o.id) }); for (const o of open) for (const g of listOf(mk.Modified(o.face))) from.push({ face: g, id: innerId(o.id) + 1 });
  const find = faceFinder(from); for (const x of faces) if (!x.id) x.id = find(x.face)?.id || 0;
  for (const x of faces) {
    if (x.id) continue; const q = insidePoint(x.face); if (!q) continue; const mv = new oc.BRepBuilderAPI_MakeVertex(P(q)); const v = mv.Vertex();
    const rim = open.find((o) => gap(v, o.face) <= 1e-5); if (rim) { x.id = innerId(rim.id) + 1; continue; }
    let best = null; for (const o of kept) { const d = Math.abs(gap(v, o.face) - t); if (!best || d < best.d) best = { d, id: o.id }; } if (best) x.id = innerId(best.id);
  }
  const X = { shape, faces }; const before = volumeOf(B); const vv = volumeOf(X); if (!(vv > 0) || (!outward && vv >= before * (1 - 1e-4)) || (outward && vv > grownBox(B, t))) throw new Error('the exact shell came out wrong'); /* outward, the result is the wall alone, smaller than the part (a 30 mm cube 1.5 mm out, open on top: 7,303.5 mm³); it used to be required to be bigger, so an outward shell always failed */
  return X;
}
// ---------- Shell from pieces (kernel_native.py shell_pieces) ----------
/* The kernel's own thick solid makes every wall in one go and gives up on most imported parts. Here each kept face gets a slab of its own, t thick, each inward
   edge a piece that closes the sharp corner between two slabs, each inward corner point a box or ball: the part less all of these is the hollow, and the part less
   the hollow is the shell. Taken only when valid, the volumes add up and the hollow is nowhere closer than t to a kept face. Points and directions are [x, y, z]. */
const PIECES_MAX = 600; /* faces: above this a shell is not put together piece by piece */
const aSub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]], aAdd = (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]], aMul = (a, k) => [a[0] * k, a[1] * k, a[2] * k], aDot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const aCross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]], aLen = (a) => Math.hypot(...a), aUnit = (a) => aMul(a, 1 / aLen(a)), aOf = (p) => [p.X(), p.Y(), p.Z()], aP = (a) => new oc.gp_Pnt(a[0], a[1], a[2]), aDir = (a) => new oc.gp_Dir(a[0], a[1], a[2]), aVec = (a) => new oc.gp_Vec(a[0], a[1], a[2]);
const dist2 = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]), kids = (s, t) => { const L = []; each(s, t, (x) => L.push(x)); return L; }, soundShape = (s) => new oc.BRepCheck_Analyzer(s, true, false).IsValid(), rightWay = (shape) => (volumeOf({ shape }) < 0 ? shape.Reversed() : shape), pointAt = (a) => new oc.BRepBuilderAPI_MakeVertex(aP(a)).Vertex();
const isBack = (s) => s.Orientation() === oc.TopAbs_Orientation.TopAbs_REVERSED;
function outNormal(f, S, u, v) { const p = new oc.gp_Pnt(), a = new oc.gp_Vec(), b = new oc.gp_Vec(); S.D1(u, v, p, a, b); let n = aCross(aOf(a), aOf(b)); if (aLen(n) < 1e-12) return null; n = aUnit(n); return isBack(f) ? aMul(n, -1) : n; }
function polyFace(pts) { const mw = new oc.BRepBuilderAPI_MakeWire(); pts.forEach((a, i) => mw.Add(new oc.BRepBuilderAPI_MakeEdge(aP(a), aP(pts[(i + 1) % pts.length])).Edge())); return new oc.BRepBuilderAPI_MakeFace(mw.Wire(), true).Face(); }
/** A torus's middle, axis and two radii, from points on it. */
function torusOf(S) {
  const at = (u, v) => aOf(S.Value(u, v)), ring = (u) => aMul(aAdd(at(u, 0), at(u, Math.PI)), 0.5), c0 = ring(0), c1 = ring(Math.PI), O = aMul(aAdd(c0, c1), 0.5), x = aSub(c0, O), D = aUnit(aCross(x, aSub(ring(Math.PI / 2), O)));
  return { O, D, R: aLen(x), r: aLen(aSub(at(0, 0), c0)) };
}
/** A cone's middle and axis, from two of its rings of points; the axis runs the way u turns about it. */
function coneAxis(S, v0, v1) {
  const at = (u, v) => aOf(S.Value(u, v)), v = Math.abs(v1) > Math.abs(v0) ? v1 : v0, mid = (w) => aMul(aAdd(at(0, w), at(Math.PI, w)), 0.5), O = mid((v0 + v1) / 2), c = mid(v), x = aSub(at(0, v), c); return { O, D: aUnit(aCross(x, aSub(at(Math.PI / 2, v), c))) };
}
/** A section's outline kept on its own side of the axis. */
function clipAxis(pts, rad, mix) { const out = []; pts.forEach((a, i) => { const b = pts[(i + 1) % pts.length], ra = rad(a), rb = rad(b); if (ra >= -1e-9) out.push(a); if ((ra > 1e-9) !== (rb > 1e-9) && Math.min(ra, rb) < -1e-9) out.push(mix(a, b, ra / (ra - rb))); }); return out; }
/** The slab of a round face with edges all along or across it, turned from its section about the axis: a clean seam, and never past the axis. null: not such a face. */
function roundSlab(f, S, T, t) {
  const G = oc.GeomAbs_SurfaceType, B0 = oc.BRepTools.UVBounds(f, 0, 0, 0, 0), u0 = B0.UMin, u1 = B0.UMax, v0 = B0.VMin, v1 = B0.VMax, cyl = T === G.GeomAbs_Cylinder, cone = T === G.GeomAbs_Cone, ball = T === G.GeomAbs_Sphere, ax = cyl ? S.Cylinder().Axis() : ball ? S.Sphere().Position().Axis() : null, tor = ax ? null : cone ? coneAxis(S, v0, v1) : torusOf(S); /* this build of the kernel cannot hand over a cone or a torus itself */
  for (const x of kids(f, oc.TopAbs_ShapeEnum.TopAbs_EDGE)) { const c = new oc.BRepAdaptor_Curve2d(oc.TopoDS.Edge(x), f), a = c.FirstParameter(), b = c.LastParameter(), q = [0, 1, 2, 3, 4].map((k) => c.Value(a + ((b - a) * k) / 4)); if (!q.every((p) => Math.min(Math.abs(p.X() - u0), Math.abs(p.X() - u1)) < 1e-6) && !q.every((p) => Math.min(Math.abs(p.Y() - v0), Math.abs(p.Y() - v1)) < 1e-6 * Math.max(1, Math.abs(v0)))) return null; }
  const O = tor ? tor.O : aOf(ax.Location()), D = tor ? tor.D : aOf(ax.Direction()), mid = (v0 + v1) / 2, w = aSub(aOf(S.Value(u0, mid)), O); let ur = aSub(w, aMul(D, aDot(w, D))); if (aLen(ur) < 1e-9) return null; ur = aUnit(ur);
  const to = (q) => [aDot(aSub(q, O), ur), aDot(aSub(q, O), D)], back = (q) => aAdd(O, aAdd(aMul(ur, q[0]), aMul(D, q[1]))), [A, B, M] = [v0, v1, mid].map((v) => to(aOf(S.Value(u0, v))));
  const nn = (v) => { const q = outNormal(f, S, u0, Math.min(Math.max(v, v0 + 1e-7 * (v1 - v0)), v1 - 1e-7 * (v1 - v0))); return q && [aDot(q, ur), aDot(q, D)]; }, na = nn(v0), nb = nn(v1), nm = nn(mid); if (!na || !nb || !nm) return null;
  const off = (q, k) => [q[0] - k[0] * t, q[1] - k[1] * t], M2 = off(M, nm); let A2 = off(A, na), B2 = off(B, nb), fc;
  if (cone) { const run = (q, o) => [0, q[1] + (o[1] - q[1]) * (q[0] / (q[0] - o[0]))]; if (A[0] < 1e-7 && A2[0] > 1e-7) A2 = run(A2, B2); if (B[0] < 1e-7 && B2[0] > 1e-7) B2 = run(B2, A2); } /* a drill point: its offset runs on to the axis, so the tip is covered */
  const rad = cyl || cone ? 0 : dist2(M, ball ? [0, aDot(aSub(aOf(S.Sphere().Location()), O), D)] : [tor.R, 0]);
  if (cyl || cone) { const cl = clipAxis([A, B, B2, A2], (q) => q[0], (a, b, k) => [0, a[1] + (b[1] - a[1]) * k]).map((q) => [Math.max(q[0], 0), q[1]]); fc = polyFace(cl.filter((q, i) => dist2(q, cl[(i || cl.length) - 1]) > 1e-7).map(back)); } else {
    const cen = ball ? [0, aDot(aSub(aOf(S.Sphere().Location()), O), D)] : [tor.R, 0], outward = (M[0] - cen[0]) * nm[0] + (M[1] - cen[1]) * nm[1] > 0, mw = new oc.BRepBuilderAPI_MakeWire(); if (!ball && !outward && Math.min(A2[0], B2[0], M2[0]) < -1e-9) return null;
    const line = (a, b) => { if (dist2(a, b) > 1e-7) mw.Add(new oc.BRepBuilderAPI_MakeEdge(aP(back(a)), aP(back(b))).Edge()); }, arc = (a, m, b) => mw.Add(new oc.BRepBuilderAPI_MakeEdge(new oc.GC_MakeArcOfCircle(aP(back(a)), aP(back(m)), aP(back(b))).Value()).Edge());
    arc(A, M, B); if (outward && rad <= t + 1e-6) { line(B, cen); line(cen, A); } /* past the round's own centre nothing is left */ else { line(B, B2); arc(B2, M2, A2); line(A2, A); } fc = new oc.BRepBuilderAPI_MakeFace(mw.Wire(), true).Face();
  }
  const turn = (dir, ang) => new oc.BRepPrimAPI_MakeRevol(fc, new oc.gp_Ax1(aP(O), aDir(dir)), ang, false).Shape(); if (u1 - u0 > 2 * Math.PI - 1e-7) return rightWay(turn(D, 2 * Math.PI));
  const h = aOf(S.Value((u0 + u1) / 2, mid)), hn = outNormal(f, S, (u0 + u1) / 2, mid), v = pointAt(aAdd(h, aMul(hn, -Math.min(t / 2, cyl || cone ? 1e-2 : Math.min(1e-2, rad / 2))))); /* a point just under the face: the turn goes its way */
  for (const s of [1, -1]) { const g = turn(aMul(D, s), u1 - u0); if (gap(v, g) < 1e-7) return rightWay(g); } return null;
}
/** The layer t thick under a face. */
function slabUnder(f, t) {
  const G = oc.GeomAbs_SurfaceType, S = new oc.BRepAdaptor_Surface(f, true), T = S.GetType(), b = oc.BRepTools.UVBounds(f, 0, 0, 0, 0), um = (b.UMin + b.UMax) / 2, vm = (b.VMin + b.VMax) / 2, n = outNormal(f, S, um, vm); if (T === G.GeomAbs_Plane) return new oc.BRepPrimAPI_MakePrism(f, aVec(aMul(n, -t)), false, true).Shape();
  if (T === G.GeomAbs_Cylinder || T === G.GeomAbs_Cone || T === G.GeomAbs_Torus || T === G.GeomAbs_Sphere) { let g = null; try { g = roundSlab(f, S, T, t); } catch (e) { crashed(e); } if (g && soundShape(g)) return g; }
  let t2 = t, w = null, r = 0; const m = aOf(S.Value(um, vm)), across = (p, o, d) => { const q = aSub(p, o); return aSub(q, aMul(d, aDot(q, d))); }; /* a round no bigger than the wall: only as deep as its own centre */
  if (T === G.GeomAbs_Cylinder) { const X = S.Cylinder(); w = across(m, aOf(X.Location()), aOf(X.Axis().Direction())); r = X.Radius(); } else if (T === G.GeomAbs_Sphere) { w = aSub(m, aOf(S.Sphere().Location())); r = S.Sphere().Radius(); } else if (T === G.GeomAbs_Torus) { const X = torusOf(S); w = aSub(m, aAdd(X.O, aMul(aUnit(across(m, X.O, X.D)), X.R))); r = X.r; }
  if (w && n && r <= t + 1e-6 && aDot(w, n) > 0) t2 = r * (1 - 1e-3); const bd = new oc.TopoDS_Builder(), sh = new oc.TopoDS_Shell(); bd.MakeShell(sh); bd.Add(sh, f); const mk = new oc.BRepOffsetAPI_MakeThickSolid(); mk.MakeThickSolidBySimple(sh, -t2); if (!mk.IsDone()) return null;
  let g = mk.Shape(); if (g.ShapeType() === oc.TopAbs_ShapeEnum.TopAbs_SHELL) { const so = new oc.TopoDS_Solid(); bd.MakeSolid(so); bd.Add(so, g); g = so; } return rightWay(g);
}
const edgeNormal = (f, e, w) => { const q = new oc.BRepAdaptor_Curve2d(e, f).Value(w); return outNormal(f, new oc.BRepAdaptor_Surface(f, true), q.X(), q.Y()); };
/** The piece between the slabs of two faces at their edge: a solid, 'tube' (a rod of radius t along the edge) or null (nothing needed). */
function cornerPiece(F, [[i, ei], [j, ej]], t, open) {
  if (i === j || oc.BRep_Tool.Degenerated(ei) || (open.has(i) && open.has(j))) return null; const c = new oc.BRepAdaptor_Curve(ei), a = c.FirstParameter(), b = c.LastParameter(), w = (a + b) / 2, p0 = new oc.gp_Pnt(), d0 = new oc.gp_Vec(); c.D1(w, p0, d0); const p = aOf(p0); let d = aUnit(aOf(d0)); if (isBack(ei)) d = aMul(d, -1);
  let n1 = edgeNormal(F[i], ei, w), n2 = edgeNormal(F[j], ej, w), poly; if (!n1 || !n2) return null; const x = aDot(n1, n2), ang = Math.atan2(aDot(aCross(n1, n2), d), x); /* above 0: an outside corner */
  if (open.has(i) || open.has(j)) { if (open.has(i)) [n1, n2] = [n2, n1]; if (Math.abs(ang) < 1e-3 || Math.abs(ang) >= Math.PI / 2 - 1e-6) return null; const k = 1 - x * x; poly = [p, aAdd(p, aMul(n1, -t)), aAdd(p, aAdd(aMul(n1, -t / k), aMul(n2, (t * x) / k)))]; } /* the wall leans out: carried up to the open face */ else {
    if (Math.abs(ang) > Math.PI - 2e-3) return 'tube'; if (ang > -1e-3) return null; if (x < -0.999) return 'tube'; const q = aAdd(p, aMul(aAdd(n1, n2), -t / (1 + x))); if (aLen(aSub(q, p)) > 3 * t) return 'tube'; poly = [p, aAdd(p, aMul(n1, -t)), q, aAdd(p, aMul(n2, -t))]; }
  const C = oc.GeomAbs_CurveType, T = c.GetType();
  if (T === C.GeomAbs_Line) { const A = aOf(c.Value(a)), L0 = aSub(A, p); return new oc.BRepPrimAPI_MakePrism(polyFace(poly.map((q) => aAdd(q, L0))), aVec(aSub(aOf(c.Value(b)), A)), false, true).Shape(); }
  if (T === C.GeomAbs_Circle) { const ax = c.Circle().Axis(), D = aOf(ax.Direction()), O = aOf(ax.Location()), ur = aUnit(aSub(p, O)), side = aCross(D, ur);
    if (Math.abs(aDot(n1, side)) < 1e-6 && Math.abs(aDot(n2, side)) < 1e-6) { poly = clipAxis(poly, (q) => aDot(aSub(q, O), ur), (A, B, k) => aAdd(A, aMul(aSub(B, A), k))); const L = poly.filter((q, k) => aLen(aSub(q, poly[(k || poly.length) - 1])) > 1e-7); if (L.length < 3) return null; const full = b - a >= 2 * Math.PI - 1e-9; let f = polyFace(L);
      if (!full) { const g = new oc.gp_Trsf(); g.SetRotation(ax, a - w); f = f.Moved(new oc.TopLoc_Location(g), false); } return rightWay(new oc.BRepPrimAPI_MakeRevol(f, ax, full ? 2 * Math.PI : b - a, false).Shape()); } }
  return 'tube';
}
function tubeAlong(e, t) { const c = new oc.BRepAdaptor_Curve(e), p = new oc.gp_Pnt(), d = new oc.gp_Vec(); c.D1(c.FirstParameter(), p, d); const ring = new oc.BRepBuilderAPI_MakeEdge(new oc.gp_Circ(new oc.gp_Ax2(p, aDir(aOf(d))), t)).Edge(); return new oc.BRepOffsetAPI_MakePipe(new oc.BRepBuilderAPI_MakeWire(e).Wire(), new oc.BRepBuilderAPI_MakeFace(new oc.BRepBuilderAPI_MakeWire(ring).Wire(), true).Face()).Shape(); }
/** At a point where three or more inward edges meet: the box between the three slabs, or a ball. */
function cornerBoxes(F, E, inward, t, open) {
  const V = [], out = [], T = oc.TopAbs_ShapeEnum; for (const k of inward) for (const v of kids(E[k][0][1], T.TopAbs_VERTEX)) { const h = V.find((x) => x.v.IsSame(v)); if (h) h.ks.add(k); else V.push({ v, ks: new Set([k]) }); }
  for (const { v, ks } of V) { if (ks.size < 3) continue; const p = aOf(oc.BRep_Tool.Pnt(oc.TopoDS.Vertex(v))), ns = [], K = [...ks].sort((a, b) => a - b);
    for (const i of [...new Set(K.flatMap((k) => E[k].map(([q]) => q)))].filter((q) => !open.has(q)).sort((a, b) => a - b)) { const e = K.map((k) => E[k].find(([q]) => q === i)).find(Boolean)[1], c = new oc.BRepAdaptor_Curve(e), at = [c.FirstParameter(), c.LastParameter()].map((w) => [aLen(aSub(aOf(c.Value(w)), p)), w]); const n = edgeNormal(F[i], e, at[1][0] < at[0][0] ? at[1][1] : at[0][1]); if (n && !ns.some((q) => aLen(aSub(n, q)) < 1e-6)) ns.push(n); }
    if (ns.length === 3 && Math.abs(aDot(ns[0], aCross(ns[1], ns[2]))) > 0.05 && Math.min(aDot(ns[0], ns[1]), aDot(ns[1], ns[2]), aDot(ns[2], ns[0])) > -0.999) {
      const [a, b, c] = ns, X = aAdd(p, aMul(aAdd(aAdd(aCross(b, c), aCross(c, a)), aCross(a, b)), -t / aDot(a, aCross(b, c)))), g = (x, y) => aAdd(p, aMul(aAdd(x, y), -t / (1 + aDot(x, y)))), [pa, pb, pc] = ns.map((n) => aAdd(p, aMul(n, -t))), ab = g(a, b), bc = g(b, c), ca = g(c, a);
      try { const s = new oc.BRepBuilderAPI_Sewing(1e-6, true, true, true, false); for (const q of [[p, pa, ab, pb], [p, pb, bc, pc], [p, pc, ca, pa], [X, ab, pa, ca], [X, bc, pb, ab], [X, ca, pc, bc]]) s.Add(polyFace(q)); s.Perform(range()); const so = rightWay(new oc.BRepBuilderAPI_MakeSolid(oc.TopoDS.Shell(s.SewedShape())).Solid()); if (soundShape(so)) { out.push(so); continue; } } catch (e) { crashed(e); } }
    out.push(new oc.BRepPrimAPI_MakeSphere(aP(p), t).Shape()); }
  return out;
}
/** Two halves of a round face on one surface share an edge that then has a single place on it, a full turn off for one of them: each such face, and any round one that is not sound, is made again on its own copy of the surface, from the same edges. Returns { shape, made: [[old face, new]] }; the shape as it was when that does not help. */
function ownTurn(shape) {
  const none = { shape, made: [] }; try {
    const faces = facesOf(shape), T = oc.TopAbs_ShapeEnum, S = faces.map((f) => oc.BRep_Tool.Surface(f)), few = faces.length <= PIECES_MAX, twin = faces.map((f, i) => ((few && S.some((s, j) => j !== i && s.isAliasOf(S[i]))) || !soundShape(f)) && new oc.BRepAdaptor_Surface(f, false).IsUPeriodic()); if (!twin.some(Boolean)) return none; const made = [];
    faces.forEach((f, i) => { if (!twin[i]) return; const surf = S[i].Copy(); let mf = null; for (const w of kids(f.Oriented(oc.TopAbs_Orientation.TopAbs_FORWARD), T.TopAbs_WIRE)) { if (!mf) mf = new oc.BRepBuilderAPI_MakeFace(surf, oc.TopoDS.Wire(w), true); else mf.Add(oc.TopoDS.Wire(w)); } if (!mf?.IsDone()) return; const fix = new oc.ShapeFix_Face(); fix.Init(mf.Face()); fix.SetPrecision(1e-6); fix.Perform(); const nf = oc.TopoDS.Face(fix.Face().Oriented(f.Orientation())); if (soundShape(nf) && areaOf(nf) * areaOf(f) > 0 && (!soundShape(f) || Math.abs(areaOf(nf) - areaOf(f)) < 1e-5 * Math.abs(areaOf(f)) + 1e-9)) made.push([f, nf]); });
    if (!made.length) return none; const b = new oc.TopoDS_Builder(), so = kids(shape, T.TopAbs_SOLID), solids = so.map((s) => { const n = new oc.TopoDS_Solid(); b.MakeSolid(n); for (const h of kids(s, T.TopAbs_SHELL)) { const sh = new oc.TopoDS_Shell(); b.MakeShell(sh); for (const f of kids(h, T.TopAbs_FACE)) b.Add(sh, made.find(([o]) => o.IsSame(f))?.[1] || f); sh.Closed(true); b.Add(n, sh); } return n; });
    let out = solids[0]; if (solids.length !== 1) { out = new oc.TopoDS_Compound(); b.MakeCompound(out); for (const s of solids) b.Add(out, s); } return soundShape(out) ? { shape: out, made } : none;
  } catch (e) { crashed(e); return none; }
}
function cutAll(A, tools, fuzzy = 0) {
  const la = new oc.NCollection_List_TopoDS_Shape(), lb = new oc.NCollection_List_TopoDS_Shape(); la.Append(A); for (const x of tools) lb.Append(x); const mk = new oc.BRepAlgoAPI_Cut(); mk.SetArguments(la); mk.SetTools(lb); mk.SetNonDestructive(true); mk.SetRunParallel(false); if (fuzzy) mk.SetFuzzyValue(fuzzy);
  try { mk.Build(range()); } catch (e) { crashed(e); return null; } return mk.IsDone() && !mk.HasErrors() && !mk.Shape().IsNull() ? mk : null;
}
/** Whether the hollow keeps t from every kept face (where it meets the open face's own rim it may touch). */
function hollowClear(kept, open, cav, t) {
  const b = new oc.TopoDS_Builder(), H = new oc.TopoDS_Compound(); b.MakeCompound(H); for (const c of cav) for (const f of facesOf(c)) b.Add(H, f);
  for (const f of kept) { const d = new oc.BRepExtrema_DistShapeShape(); d.LoadS1(H); d.LoadS2(f); d.Perform(range()); if (d.Value() >= t - 1.1e-3) continue; for (let q = 1; q <= d.NbSolution(); q++) { const v = new oc.BRepBuilderAPI_MakeVertex(d.PointOnShape2(q)).Vertex(); if (open.every((o) => gap(v, o) > 1e-6)) return false; } } return true;
}
/** The slabs and corner pieces of an inward shell. */
function shellParts(B, removed, t) {
  const T = oc.TopAbs_ShapeEnum, F = B.faces.map((x) => x.face), open = new Set(B.faces.flatMap((x, k) => (removed.has(x.id) ? [k] : []))), by = new Map(), E = [];
  F.forEach((f, i) => { for (const x of kids(f, T.TopAbs_EDGE)) { const e = oc.TopoDS.Edge(x), h = hashOf(e); let L = by.get(h); if (!L) by.set(h, (L = [])); const g = L.find((q) => q[0][1].IsSame(e)); if (g) g.push([i, e]); else { const n = [[i, e]]; L.push(n); E.push(n); } } });
  const inward = [], rest = []; E.forEach((two, k) => { if (two.length !== 2) return; const g = cornerPiece(F, two, t, open); if (!g) return; if (!two.some(([i]) => open.has(i))) inward.push(k); rest.push(g === 'tube' ? tubeAlong(two[0][1], t) : g); });
  rest.push(...cornerBoxes(F, E, inward, t, open)); const slabs = F.flatMap((f, i) => (open.has(i) ? [] : [slabUnder(f, t)])); if (slabs.some((s) => !s)) throw new Error('the exact shell failed'); return { all: [...slabs, ...rest], open };
}
/** One of the threads left in the middle of a round as thin as the wall, or a crumb. */
const crumb = (shape, v) => v <= Math.max(1e-6, 2e-3 * areaOf(shape));
/** The solids left of shape (volume V) less all tools, step at a time, or null. A cut only takes away: one that leaves a piece inside out would add the next tools to it instead, twice as many pieces every time (a cable chain part: no end after 639 s on the PC, and this engine's 4 GB full), so it is given up there. */
export function cutSteps(shape, all, step, V) {
  let so = [shape]; for (let k = 0; k < all.length; k += step) {
    const nx = []; for (const s of so) { if (kernelMB() > FULL_MB * 0.75) return null; const mk = cutAll(s, all.slice(k, k + step)); if (!mk) return null; nx.push(...kids(mk.Shape(), oc.TopAbs_ShapeEnum.TopAbs_SOLID)); }
    const v = nx.map((s) => volumeOf({ shape: s })), keep = nx.map((s, i) => !crumb(s, Math.abs(v[i]))); let sum = 0; for (let i = 0; i < nx.length; i++) if (keep[i]) { if (v[i] < 0) return null; sum += v[i]; }
    if (sum > V * (1 + 1e-6)) return null; V = sum; so = nx.filter((s, i) => keep[i]); }
  return so;
}
function shellPieces(B, { all, open }, t, innerId) {
  const T = oc.TopAbs_ShapeEnum, V = volumeOf(B), kept = B.faces.filter((x, k) => !open.has(k)), opened = B.faces.filter((x, k) => open.has(k)); let why = 'failed';
  const cut = (step) => { if (!step) { for (const z of [0, 1e-5, 1e-4]) { const mk = cutAll(B.shape, all, z), L = mk && kids(mk.Shape(), T.TopAbs_SOLID); if (L && L.every(soundShape)) return L; } return null; } return cutSteps(B.shape, all, step, V); };
  for (const step of [0, 8]) { /* all pieces at once; else eight at a time, which gets past pieces the kernel cannot take together */
    let so = cut(step); if (!so) continue; so = so.filter((shape) => !crumb(shape, volumeOf({ shape }))); if (!so.length) throw new Error('the exact shell came out wrong');
    so = so.map((s) => ownTurn(s).shape); const vc = so.reduce((v, shape) => v + volumeOf({ shape }), 0); if (!hollowClear(kept.map((x) => x.face), opened.map((x) => x.face), so, t)) { why = 'came out wrong'; continue; }
    const one = so.map((s) => { const u = new oc.ShapeUpgrade_UnifySameDomain(new oc.BRepBuilderAPI_Transform(s, new oc.gp_Trsf(), true).Shape(), true, true, false); u.Build(); return ownTurn(u.Shape()).shape; });
    for (const [cav, z] of [[one, 0], [so, 0], [so, 1e-5], [one, 1e-5], [so, 1e-4]]) { const mk = cutAll(B.shape, cav, z); if (!mk) continue; for (const R of [ownTurn(mk.Shape()), { shape: mk.Shape(), made: [] }]) if (soundShape(R.shape) && Math.abs(V - volumeOf(R) - vc) < 1e-5 * V) return namePieces(mk, R, kept, opened, t, innerId); }
    why = 'came out invalid';
  }
  throw new Error('the exact shell ' + why);
}
/** Each face named: the part's own keep theirs, the open face's rest is its rim, the others are the wall behind the face they lie t from. */
function namePieces(mk, { shape, made }, kept, opened, t, innerId) {
  const pairs = carry(mk, [...kept, ...opened.map((x) => ({ face: x.face, id: innerId(x.id) + 1 }))], mk.Shape()).filter((x) => x.id); for (const [o, n] of made) { const m = pairs.find((x) => x.face.IsSame(o)); if (m) pairs.push({ face: n, id: m.id }); }
  const find = faceFinder(pairs); return { shape, faces: facesOf(shape).map((face) => { let id = find(face)?.id || 0; if (!id) { const q = insidePoint(face); if (q) { const v = new oc.BRepBuilderAPI_MakeVertex(P(q)).Vertex(); let best = null; for (const x of kept) { const d = +Math.abs(gap(v, x.face) - t).toFixed(6); if (!best || d < best.d) best = { d, x }; } id = innerId(best.x.id); } } return { face, id }; }) };
}
/**
 * Shell with no face open: a closed hollow. The kernel's own thick solid gives just the offset body there (the cube grown or
 * shrunk, inside out when grown), so: the part's surface offset by t made a solid, then the part cut out of it (outward) or it
 * cut out of the part (inward). The part's faces keep their names; each offset face is innerId(the face it came from).
 */
/** The part's box grown by t all round: no outward shell can be bigger. */
const grownBox = (B, t) => { const s = boxExact(B).getSize(new THREE.Vector3()); return (s.x + 2 * t) * (s.y + 2 * t) * (s.z + 2 * t) * (1 + 1e-6); };
function hollowExact(B, t, outward, innerId) {
  const vb = volumeOf(B); let O = null, vo = 0;
  for (const join of [oc.GeomAbs_JoinType.GeomAbs_Intersection, oc.GeomAbs_JoinType.GeomAbs_Arc]) { /* sharp corners first; rounded where the kernel cannot intersect the offset faces (a sphere with a slot: 1e15 mm³) */
    const mo = new oc.BRepOffsetAPI_MakeOffsetShape(); try { mo.PerformByJoin(B.shape, outward ? t : -t, 1e-6, oc.BRepOffset_Mode.BRepOffset_Skin, false, false, join, false, range()); } catch { continue; }
    if (!mo.IsDone()) continue; let g = mo.Shape();
    if (g.ShapeType() === oc.TopAbs_ShapeEnum.TopAbs_SHELL) { const b = new oc.TopoDS_Builder(); const so = new oc.TopoDS_Solid(); b.MakeSolid(so); b.Add(so, g); g = so; }
    const made = []; for (const x of B.faces) for (const m of [...listOf(mo.Modified(x.face)), ...listOf(mo.Generated(x.face))]) made.push({ face: m, id: innerId(x.id) });
    const C = { shape: g, faces: facesOf(g).map((face) => ({ face, id: made.find((x) => x.face.IsSame(face))?.id || 0 })) }; const v = volumeOf(C);
    if (isValidExact(C) && v > 0 && (outward ? v > vb && v <= grownBox(B, t) : v < vb)) { O = C; vo = v; break; }
  }
  if (!O) throw new Error('the exact shell came out wrong');
  const [A, T] = outward ? [O, B] : [B, O]; const mk = runBoolean('cut', A.shape, T.shape); if (!mk) throw new Error('the exact shell failed'); const shape = mk.Shape();
  const X = { shape, faces: carry(mk, [...A.faces, ...T.faces], shape) }; const v = volumeOf(X), want = Math.abs(vo - vb);
  if (!isValidExact(X) || !(v > 0) || Math.abs(v - want) > want * 1e-3) throw new Error('the exact shell came out wrong');
  return X;
}
/**
 * Shell for when the kernel's own shell gives up: on the user's holder part a V-groove cut next to a domed pocket left the two
 * walls closer than the wall thickness, and the kernel could not trim one offset against the other. Instead: shell the part
 * as it was before the last cuts (S0), add a wall of thickness t round each cutting tool (the tool grown by t, inside S0),
 * then cut the tools out again. The tools' grown faces become the walls' inner faces. Inward shells only.
 */
export function shellRecut(S0, removed, t, innerId, tools, S) {
  const all = [S0, S, ...tools]; /* the native engine takes them in this order */
  if (NAT || all.some(isNat)) { if (!all.every(isNat)) notNative('shellRecut on a solid made in the browser engine'); if (globalThis.__notNativeTest === 'shellRecut') notNative('shellRecut (test)'); const eng = S0.eng; return natSolid(eng, natSend(eng, 'run', { fn: 'shellRecut', ids: all.map((x) => x.nid), args: [[...removed], t, innerTable(all, innerId)] })); }
  return shellRecutRun(S0, removed, t, innerId, tools, S);
}
/** A solid turned about one axis (a drilled hole's tool), grown by t: its outline is read off its corners and moved out. The kernel's own offset of a pointed cone is nonsense (6.6e19 mm³ for a Ø5 drill), so a Shell on any part with a drilled blind hole was refused (2026-12-23). Null when it is not such a solid. */
function growTurned(T, t, innerId) {
  let O = null, D = null; for (const { face } of T.faces) { const S = new oc.BRepAdaptor_Surface(face, true); if (S.GetType() !== oc.GeomAbs_SurfaceType.GeomAbs_Cylinder) continue; const A = S.Cylinder().Axis(), o = A.Location(), d = A.Direction(); O = new THREE.Vector3(o.X(), o.Y(), o.Z()); D = new THREE.Vector3(d.X(), d.Y(), d.Z()); break; } if (!O) return null;
  const segs = []; for (const { face, id } of T.faces) { const L = []; each(face, oc.TopAbs_ShapeEnum.TopAbs_VERTEX, (x) => { const p = oc.BRep_Tool.Pnt(oc.TopoDS.Vertex(x)); const q = new THREE.Vector3(p.X(), p.Y(), p.Z()).sub(O), z = q.dot(D), r = q.addScaledVector(D, -z).length(); if (!L.some((w) => Math.hypot(w[0] - r, w[1] - z) < 1e-6)) L.push([r < 1e-6 ? 0 : r, z]); }); if (L.length === 1) L.unshift([0, L[0][1]]); if (L.length !== 2) return null; segs.push({ a: L[0], b: L[1], id }); }
  const out = turnedOutline(segs, t); if (!out || Math.abs(out.volume - volumeOf(T)) > 1e-5 * out.volume) return null;
  const u = new THREE.Vector3(Math.abs(D.x) < 0.9 ? 1 : 0, Math.abs(D.x) < 0.9 ? 0 : 1, 0).cross(D).normalize(); const at = ([r, z]) => xyz(O.clone().addScaledVector(D, z).addScaledVector(u, r)); const ends = [...out.pts.slice(0, -1).map((p, i) => ({ kind: 'line', a: at(p), b: at(out.pts[i + 1]), ent: i })), { kind: 'line', a: at(out.pts.at(-1)), b: at(out.pts[0]), ent: 900 }];
  const G = revolveRun({ regions: [[ends]], A: xyz(O), D: xyz(D), sweep: 2 * Math.PI, uid: 1 }); return { shape: G.shape, faces: G.faces.map(({ face, id }) => ({ face, id: out.ids[id - 4096 - 16] ? innerId(out.ids[id - 4096 - 16]) : 0 })) };
}
/** The outline of a turned solid, [r, z] pieces in any order, moved out by t with sharp corners: { pts, ids, volume (of the solid itself) }, or null. */
export function turnedOutline(segs, t) {
  const near = (p, q) => Math.hypot(p[0] - q[0], p[1] - q[1]) < 1e-5; const left = [...segs]; const i0 = left.findIndex((s) => s.a[0] === 0 || s.b[0] === 0); if (i0 < 0) return null;
  let s = left.splice(i0, 1)[0]; const chain = [s.a[0] === 0 ? s : { a: s.b, b: s.a, id: s.id }];
  while (left.length) { const e = chain.at(-1).b; const i = left.findIndex((q) => near(q.a, e) || near(q.b, e)); if (i < 0) return null; s = left.splice(i, 1)[0]; chain.push(near(s.a, e) ? s : { a: s.b, b: s.a, id: s.id }); } if (chain.at(-1).b[0] !== 0) return null;
  let V = 0; for (const { a, b } of chain) V += Math.PI * (a[0] * a[0] + a[0] * b[0] + b[0] * b[0]) * (b[1] - a[1]) / 3; const side = Math.sign(V); /* the solid lies on the axis side: which way is out */
  const lines = []; for (const { a, b, id } of chain) { const l = Math.hypot(b[0] - a[0], b[1] - a[1]); if (l < 1e-9) return null; const d = [(b[0] - a[0]) / l, (b[1] - a[1]) / l], n = [side * d[1], -side * d[0]]; const w = lines.at(-1); if (w && Math.abs(w.d[0] * d[1] - w.d[1] * d[0]) < 1e-9) { if (w.d[0] * d[0] + w.d[1] * d[1] < 0) return null; continue; } lines.push({ p: [a[0] + n[0] * t, a[1] + n[1] * t], d, id }); }
  const onAxis = (L) => (Math.abs(L.d[0]) < 1e-9 ? null : [0, L.p[1] - L.d[1] * L.p[0] / L.d[0]]); const meet = (L, M) => { const k = L.d[0] * M.d[1] - L.d[1] * M.d[0], s1 = ((M.p[0] - L.p[0]) * M.d[1] - (M.p[1] - L.p[1]) * M.d[0]) / k; return [L.p[0] + L.d[0] * s1, L.p[1] + L.d[1] * s1]; };
  const pts = [onAxis(lines[0]), ...lines.slice(1).map((L, i) => meet(lines[i], L)), onAxis(lines.at(-1))]; if (pts.some((p) => !p || p[0] < -1e-9)) return null;
  for (let i = 0; i < lines.length; i++) if ((pts[i + 1][0] - pts[i][0]) * lines[i].d[0] + (pts[i + 1][1] - pts[i][1]) * lines[i].d[1] < 1e-6) return null; /* a step too small for this t: its face would turn inside out */
  return { pts, ids: lines.map((L) => L.id), volume: Math.abs(V) };
}
function shellRecutRun(S0, removed, t, innerId, tools, S) {
  /* valid, and checked as a whole below: each step's volume check would measure the spline walls precisely, 10 s a time */
  const op = (A, Bx, kind) => { const mk = runBoolean(kind, A.shape, Bx.shape); if (!mk) throw new Error('the shell round the cuts failed'); const inputs = [...A.faces, ...Bx.faces]; const X = unify({ shape: mk.Shape(), faces: carry(mk, inputs, mk.Shape()) }, inputs); if (!isValidExact(X)) throw new Error('the shell round the cuts came out invalid'); return X; };
  let R = shellExact(S0, removed, t, false, innerId); let W = null; const v0 = volumeOf(R); let lo = v0, hi = v0;
  for (const T of tools) {
    const mo = new oc.BRepOffsetAPI_MakeOffsetShape(); mo.PerformByJoin(T.shape, t, 1e-6, oc.BRepOffset_Mode.BRepOffset_Skin, false, false, oc.GeomAbs_JoinType.GeomAbs_Intersection, false, range());
    if (!mo.IsDone()) throw new Error('the cut tool could not be grown'); let g = mo.Shape();
    if (g.ShapeType() === oc.TopAbs_ShapeEnum.TopAbs_SHELL) { const b = new oc.TopoDS_Builder(); const so = new oc.TopoDS_Solid(); b.MakeSolid(so); b.Add(so, g); g = so; }
    const faces = []; for (const x of T.faces) for (const m of [...listOf(mo.Modified(x.face)), ...listOf(mo.Generated(x.face))]) faces.push({ face: m, id: innerId(x.id) });
    let O = { shape: g, faces: facesOf(g).map((face) => ({ face, id: faces.find((x) => x.face.IsSame(face))?.id || 0 })) };
    const grown = (Q) => { const s = boxExact(Q).getSize(new THREE.Vector3()).length(), s0 = boxExact(T).getSize(new THREE.Vector3()).length(); return s < s0 + 40 * t && isValidExact(Q) && volumeOf(Q) > volumeOf(T); }; if (!grown(O)) O = growTurned(T, t, innerId) || O;
    if (!grown(O)) throw new Error('the grown cut tool is not valid');
    const mk = runBoolean('common', O.shape, S0.shape); if (!mk) throw new Error('the wall round a cut failed'); const cs = mk.Shape();
    const C = { shape: cs, faces: carry(mk, [...O.faces, ...S0.faces], cs) }; if (!(volumeOf(C) > 0)) continue;
    lo -= volumeOf(T); hi += volumeOf(C); W = W ? op(W, C, 'fuse') : C;
  }
  if (W) R = op(R, W, 'fuse'); for (const T of tools) R = op(R, T, 'cut');
  const v = volumeOf(R); if (!isValidExact(R) || !(v > 0) || v >= volumeOf(S) * (1 - 1e-4) || v < lo - v0 * 0.01 || v > hi + v0 * 0.01) throw new Error('the shell round the cuts came out wrong'); /* the quick volume is up to a few mm³ out on spline walls: 1% leeway */
  globalThis.cad2dLog?.(`exact shell: made before the last ${tools.length > 1 ? tools.length + ' cuts' : 'cut'}, then cut again with ${tools.length > 1 ? 'walls' : 'a wall'} round ${tools.length > 1 ? 'them' : 'it'}`);
  return R;
}
/**
 * The kernel's offset can leave an edge whose curve on a face (its 2D curve) is wrong, and then raise that edge's tolerance
 * to cover it (6 mm on the user's holder part, where a notch floor met a joint between two spline walls): the solid passes the
 * validity check, but the face's mesh follows the wrong curve and shows a wedge, and its area and volume come out wrong.
 * Each face touching such an edge is made again on a copy of its surface, from the same edges, so its 2D curves are worked
 * out afresh; the edges are shared, so the solid stays closed. Returns null if nothing needed it or the repair did not hold.
 */
const LOOSE = 1e-2; /* mm: an edge tolerance above this is the kernel covering a wrong curve */
function refaceLoose(shape) {
  const T = oc.TopAbs_ShapeEnum; const list = (s, t) => { const r = []; each(s, t, (x) => r.push(x)); return r; };
  const tol = (e) => oc.BRep_Tool.Tolerance(oc.TopoDS.Edge(e));
  const faces = facesOf(shape); const bad = faces.filter((f) => list(f, T.TopAbs_EDGE).some((e) => tol(e) > LOOSE)); if (!bad.length) return null;
  const area = (f) => { const g = new oc.GProp_GProps(); oc.BRepGProp.SurfaceProperties(f, g, false, false); return g.Mass(); };
  const mid = (f) => { const g = new oc.GProp_GProps(); oc.BRepGProp.SurfaceProperties(f, g, false, false); return g.CentreOfMass(); };
  const normalAt = (f, q) => { const pr = new oc.GeomAPI_ProjectPointOnSurf(q, oc.BRep_Tool.Surface(f), oc.Extrema_ExtAlgo.Extrema_ExtAlgo_Grad); const r = pr.LowerDistanceParameters(0, 0); const ad = new oc.BRepAdaptor_Surface(f, false); const p = new oc.gp_Pnt(), du = new oc.gp_Vec(), dv = new oc.gp_Vec(); ad.D1(r.U, r.V, p, du, dv); const n = du.Crossed(dv); return f.Orientation() === oc.TopAbs_Orientation.TopAbs_REVERSED ? n.Reversed() : n; };
  const map = new Map();
  try {
    for (const f of bad) {
      const surf = oc.GeomConvert.SurfaceToBSplineSurface(oc.BRep_Tool.Surface(f)); /* a new surface: the edges have no 2D curves on it yet */
      const make = (flip) => { let mf = null; for (const w0 of list(f.Oriented(oc.TopAbs_Orientation.TopAbs_FORWARD), T.TopAbs_WIRE)) { const w = oc.TopoDS.Wire(flip ? w0.Reversed() : w0); if (!mf) mf = new oc.BRepBuilderAPI_MakeFace(surf, w, true); else mf.Add(w); } if (!mf || !mf.IsDone()) { why = 'a face could not be made'; return null; } const fix = new oc.ShapeFix_Face(); fix.Init(mf.Face()); fix.SetPrecision(1e-6); fix.Perform(); return fix.Face(); };
      let nf = make(false); if (nf && area(nf) < 0) nf = make(true); /* the copy may run the other way round: its wires then enclose the outside */
      if (!nf || !(area(nf) > 0)) return null;
      const q = mid(f); if (normalAt(nf, q).Dot(normalAt(f, q)) < 0) nf = oc.TopoDS.Face(nf.Reversed());
      map.set(f, nf);
    }
    const b = new oc.TopoDS_Builder(); const sh = new oc.TopoDS_Shell(); b.MakeShell(sh); for (const f of faces) b.Add(sh, [...map.entries()].find(([o]) => o.IsSame(f))?.[1] || f);
    const so = new oc.TopoDS_Solid(); b.MakeSolid(so); b.Add(so, sh);
    if (!isValidExact({ shape: so }) || !(volumeOf({ shape: so }) > 0)) return null;
    globalThis.cad2dLog?.(`exact shell: ${bad.length} face${bad.length === 1 ? '' : 's'} made again (edges up to ${Math.max(...bad.flatMap((f) => list(f, T.TopAbs_EDGE).map(tol))).toFixed(3)} mm loose)`);
    return { shape: so, map };
  } catch (e) { console.warn('exact shell: the repair failed', e); return null; }
}
export const filletExact = benched('filletExact', 1, filletExactRun, undefined, { solid: true, args: ([edges, r, uid], [B]) => [benchEdges(B, edges), r, uid] });
function filletExactRun(B, edges, r, uid) {
  let first, far = null; try { const Y = mendBends(B, filletOnce(B, edges, r, uid), r, uid); if (!sloppy(Y, B, r)) return Y; far = Y; first = new Error('the exact fillet left a corner open'); } catch (e) { first = e; }
  if (first.lost) { const S = splitHoles(B, edges); if (S) { try { const out = unify(filletOnce(S.X, S.edges, r, uid), S.X.faces); checkSolid(out, volumeOf(B), 'fillet'); return out; } catch { /* the piece below next */ } } }
  const M = moveSeams(B, edges, far ? Infinity : r); if (M) { try { const out = filletOnce(M.X, M.edges.flat(), r, uid); checkSolid(out, volumeOf(B), 'fillet'); if (!sloppy(out, B, r)) return out; } catch { /* the piece below next */ } }
  if (far && agrees(far, B)) return far;
  const L = filletLocal(B, edges, r, uid); if (L) return L; /* lost faces or an invalid result on the whole body: the piece around the edges */
  throw first;
}
/**
 * Where two rounded edges meet at a slight bend (up to about 7 degrees) the kernel takes them for one smooth run: each round ends square to its own edge, a wedge
 * stays open between the two (0.09 mm at R1 and 5 degrees) and the corner is only called closed, up to 5% of the round's volume out. A small block round each
 * such corner is made again: cut from the part before the round, in two halves on the bend's middle plane, each half rounded on its own (the two rounds agree
 * there to well under 0.001 mm) and put in place of the kernel's corner. Kept only when it is valid, tighter and the size of its pieces; else the round is left as it was.
 */
function mendBends(B, Y, r, uid) {
  const edges = Y.rounded; delete Y.rounded;
  const loose = looseness(Y.shape); if (!(loose > 2e-3) || loose < 2 * looseness(B.shape)) return Y;
  const T = oc.TopAbs_ShapeEnum, list = (s, t) => { const L = []; each(s, t, (x) => L.push(x)); return L; }, vec = (p) => new THREE.Vector3(p.X(), p.Y(), p.Z());
  try {
    const ends = []; for (const e of edges) { const A = new oc.BRepAdaptor_Curve(e), a = A.FirstParameter(), b = A.LastParameter(); const len = (() => { const g = new oc.GProp_GProps(); oc.BRepGProp.LinearProperties(e, g, false, false); return g.Mass(); })(); for (const [u, s] of [[a, 1], [b, -1]]) { const q = new oc.gp_Pnt(), d = new oc.gp_Vec(); A.D1(u, q, d); ends.push({ e, len, v: vec(q), t: vec(d).normalize().multiplyScalar(s) }); } } /* t: the way the edge leaves the point */
    let Z = Y, n = 0; ends.forEach((p, i) => { const M = ends.filter((q, j) => j > i && q.e !== p.e && q.v.distanceTo(p.v) < 1e-4); if (M.length !== 1) return; const q = M[0], turn = Math.acos(Math.max(-1, Math.min(1, -p.t.dot(q.t)))); if (turn < 2e-3 || turn > 0.125) return;
      const N = p.t.clone().sub(q.t).normalize(), h = Math.min(0.5 * r, 0.4 * p.len, 0.4 * q.len), w = 1.6 * r; if (h < 2 * r * turn) return; const u = new THREE.Vector3(1, 0, 0); if (Math.abs(N.x) > 0.8) u.set(0, 1, 0); u.addScaledVector(N, -u.dot(N)).normalize(); const k = N.clone().cross(u);
      const ring = (d) => [[-w, -w], [w, -w], [w, w], [-w, w]].map(([x, y]) => p.v.clone().addScaledVector(u, x).addScaledVector(k, y).addScaledVector(N, d)); const block = (a, b) => prismExact([ring(a), ring(b)], 0);
      const half = (d, E) => { const cm = runBoolean('common', B.shape, block(0, d).shape); if (!cm) throw new Error('no block'); const so = list(cm.Shape(), T.TopAbs_SOLID); if (so.length !== 1) throw new Error('more than one lump'); const A = { shape: oc.TopoDS.Solid(so[0]), faces: carry(cm, B.faces, so[0]) };
        const es = listOf(cm.Modified(E.e)).map((x) => oc.TopoDS.Edge(x)).filter((x) => list(A.shape, T.TopAbs_EDGE).some((y) => y.IsSame(x))); if (es.length !== 1) throw new Error('the edge is not in the block'); const F = filletOnce(A, es, r, uid); const fresh = Y.faces.filter((f) => f.id >= uid * 4096 + 16 && f.id < (uid + 1) * 4096); for (const f of F.faces) if (!f.id || (f.id >= uid * 4096 + 16 && f.id < (uid + 1) * 4096)) f.id = nameByPlace(f.face, fresh) || f.id; return F; };
      try { const F1 = half(h, p), F2 = half(-h, q); const ct = runBoolean('cut', Z.shape, block(-h, h).shape); if (!ct) throw new Error('no rest'); const rest = { shape: ct.Shape(), faces: carry(ct, Z.faces, ct.Shape()) }; const want = volumeOf(rest) + volumeOf(F1) + volumeOf(F2);
        const all = [...F1.faces, ...F2.faces, ...Z.faces]; const R = expectFailure(() => unify(booleanExact(booleanExact(F1, F2, 'union', 1e-3), rest, 'union', 1e-3), all)); if (list(R.shape, T.TopAbs_SOLID).length !== 1 || !isValidExact(R)) throw new Error('the corner did not join'); if (Math.abs(volumeOf(R) - want) > 1e-6 * want + 1e-3 * r * r * r + 1e-4) throw new Error(`the size is wrong (${(volumeOf(R) - want).toFixed(5)} mm³)`);
        Z = R; n++; } catch (e) { globalThis.cad2dLog?.(`a bend's corner stays as the kernel made it: ${e?.message || e}`); } });
    const now = looseness(Z.shape); if (!n || now > 0.7 * loose) return Y; globalThis.cad2dLog?.(`exact fillet: ${n} corner${n > 1 ? 's' : ''} at a slight bend made again (${loose.toFixed(3)} mm open, now ${now.toFixed(4)})`); return Z;
  } catch (e) { console.warn('the corners at slight bends could not be made again', e); return Y; }
}
/**
 * The fillet made on a box-shaped piece of the body around the edges, then joined back: on a part with many features the
 * kernel's fillet of the whole body can drop faces far from the edges (Test 3's Bearing Housing lost its cone web to an R5 on
 * the base's ear corners, and the part became a mesh, 107.994 across a Ø108 flange). The piece holds only what is near the
 * edges, which the kernel rounds reliably. Returns null when the piece or the join does not hold up.
 */
function filletLocal(B, edges, r, uid) {
  try {
    const eb = boxOf(edges); const m = 3 * r + 1; /* the rounding reaches about r from the edge: the piece's cut faces stay well clear of it */
    const box = new oc.BRepPrimAPI_MakeBox(new oc.gp_Pnt(eb.GetXMin() - m, eb.GetYMin() - m, eb.GetZMin() - m), new oc.gp_Pnt(eb.GetXMax() + m, eb.GetYMax() + m, eb.GetZMax() + m)).Shape();
    const cm = runBoolean('common', B.shape, box); const ct = runBoolean('cut', B.shape, box); if (!cm || !ct) return null;
    const solids = []; each(cm.Shape(), oc.TopAbs_ShapeEnum.TopAbs_SOLID, (x) => solids.push(oc.TopoDS.Solid(x))); if (solids.length !== 1) return null; /* the edges sit on one lump of the piece */
    const A = { shape: solids[0], faces: carry(cm, B.faces, solids[0]) }; const rest = { shape: ct.Shape(), faces: carry(ct, B.faces, ct.Shape()) };
    const inA = (e) => { let found = false; each(A.shape, oc.TopAbs_ShapeEnum.TopAbs_EDGE, (x) => { if (x.IsSame(e)) found = true; }); return found; };
    const moved = []; for (const e of edges) { if (cm.IsDeleted(e)) return null; const ms = listOf(cm.Modified(e)).map((x) => oc.TopoDS.Edge(x)).filter(inA); if (ms.length) moved.push(...ms); else if (inA(e)) moved.push(e); else return null; }
    const vB = volumeOf(B), vA = volumeOf(A), vRest = volumeOf(rest); if (Math.abs(vA + vRest - vB) > 1e-6 * vB + 1e-3) return null; /* the piece and the rest make up the body */
    const F = filletOnce(A, moved, r, uid); const vF = volumeOf(F); if (!(vF > 0) || Math.abs(vF - vA) > 0.5 * vA) return null; /* a convex round only takes off, a concave one adds: either way the piece stays near its size */
    if (vRest < 1e-9) { checkSolid(F, vB, 'fillet'); return F; }
    const out = booleanExact(rest, F, 'union'); checkSolid(out, vB, 'fillet');
    const solidsOut = []; each(out.shape, oc.TopAbs_ShapeEnum.TopAbs_SOLID, (x) => solidsOut.push(x)); if (solidsOut.length !== 1) return null;
    if (Math.abs(volumeOf(out) - (vRest + vF)) > 1e-5 * vB + 1e-3) return null;
    globalThis.cad2dLog?.(`exact fillet: made on the piece around the edges (the whole body lost faces), ${(vA - vF).toFixed(3)} mm³ taken off`); return out;
  } catch (e) { console.warn('exact fillet on the piece around the edges failed', e); return null; }
}
function filletOnce(B, edges, r, uid) {
  try { return filletTry(B, edges, r, uid, false); } catch (e) { if (!e.invalid) throw e; /* a broken solid at the kernel's own settings can come out right at finer ones (OpenCascade 8 on a spline-sided block: 27 mm³ too much taken off, then right) */ try { return filletTry(B, edges, r, uid, true); } catch { throw e; } }
}
function filletTry(B, edges, r, uid, fine) {
  const mk = new oc.BRepFilletAPI_MakeFillet(B.shape, oc.ChFi3d_FilletShape.ChFi3d_Rational); if (fine) mk.SetParams(1e-2, 1e-5, 1e-6, 1e-5, 1e-6, 1e-3); /* ten times finer than its own 1e-4 and 1e-5 */ for (const e of edges) mk.Add(r, e);
  const t0 = globalThis.__exactRecord ? performance.now() : 0;
  try { mk.Build(range()); } catch (e) { throw new Error(kernelMessage(e) || 'the exact fillet failed'); }
  globalThis.__exactRecord?.({ op: 'fillet', a: B.shape, edges, r, ms: performance.now() - t0, result: mk.IsDone() ? mk.Shape() : null }); /* performance plan phase 1 */
  if (!mk.IsDone()) throw new Error('the exact fillet failed'); const shape = mk.Shape(); const faces = carry(mk, B.faces, shape); let k = 1 + Math.max(-1, ...B.faces.map((f) => f.id - uid * 4096 - 16).filter((x) => x >= 0 && x < 4080)); /* after an earlier step of the same fillet, the new faces get fresh names */ for (const f of faces) if (!f.id) f.id = uid * 4096 + 16 + k++;
  if (lostFaces(mk, B.faces, shape, edges, r)) { const e = new Error('the exact fillet lost part of the body'); e.lost = true; throw e; }
  straightenEnds(faces, new Set(B.faces.map((f) => f.id)));
  const out = { shape, faces }; if (!isValidExact(out)) throw Object.assign(new Error('the exact fillet came out invalid'), { invalid: true }); if (runsOn(mk, B, edges, uid)) throw new Error('the exact fillet ran on along an edge that was not picked'); checkSolid(out, volumeOf(B), 'fillet');
  out.rounded = []; for (let i = 1, n = mk.NbContours(); i <= n; i++) for (let j = 1, m = mk.NbEdges(i); j <= m; j++) out.rounded.push(mk.Edge(i, j)); /* the kernel runs on along a smooth chain by itself: every edge it rounded, for mendBends */ return out;
}
const HOOK = 0.1; /* mm: an end piece of a round no longer than this can be the kernel's own extension of it */
/** The kernel can end a round with a very short extra piece (0.02 mm on an intake manifold) whose points jump back and forth, so the round's edge turns back on itself
 *  (SOLIDWORKS: a self-crossing curve). Such a piece is put on a straight line, in the surface, its two long edges and their 2D curves alike, each by the
 *  same rule, so they still agree; its two ends stay. In place: a fillet's own surfaces and edges are new. All of it is put back when an edge then lies
 *  off its face. Returns how many were straightened. (kernel_native.py straighten_ends) */
function straightenEnds(faces, before) {
  const undo = [], touched = []; let n = 0, worst = 0; const E = oc.TopAbs_ShapeEnum.TopAbs_EDGE, spline = oc.GeomAbs_CurveType.GeomAbs_BSplineCurve; const sum = (a) => a.reduce((x, y) => x + y, 0), to = (k) => Array.from({ length: k }, (_, i) => i + 1);
  /* the first and last piece between knots where the curve may turn sharply: [first pole, last pole, the knot inside, first] */
  const pieces = ([kn, mu, deg]) => { if (kn.length < 3) return []; const out = []; if (mu[1] >= deg) out.push([1, mu[0] + mu[1] - deg, kn[1], true]); if (mu.at(-2) >= deg) out.push([sum(mu.slice(0, -1)) - deg, sum(mu) - deg - 1, kn.at(-2), false]); return out; };
  /* poles i..j where a straight line run at an even pace has them */
  const lay = ([kn, mu, deg], i, j, get, put) => { const flat = kn.flatMap((k, q) => Array(mu[q]).fill(k)); const g = (p) => sum(flat.slice(p, p + deg)) / deg; const a = get(i), b = get(j), ga = g(i), gb = g(j); for (let p = i + 1; p < j; p++) { const t = (g(p) - ga) / (gb - ga); const was = get(p); undo.push(() => put(p, was)); put(p, a.map((x, q) => x + (b[q] - x) * t)); } };
  const table = (c) => [to(c.NbKnots()).map((i) => c.Knot(i)), to(c.NbKnots()).map((i) => c.Multiplicity(i)), c.Degree()]; const less = (a, b) => [0, 1, 2].map((q) => a[q] - b[q]), dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const turns = (R) => { const way = less(R.at(-1), R[0]); return R.some((q, m) => m && dot(less(q, R[m - 1]), way) < 0); }; const has = (f, e) => { let y = false; each(f, E, (x) => { if (!y && x.IsSame(e)) y = true; }); return y; };
  try {
    for (const { face: f, id } of faces) {
      if (before.has(id) || !f.Location().IsIdentity()) continue; const s = oc.BRep_Tool.Surface(f); if (!(s instanceof oc.Geom_BSplineSurface)) continue;
      const U = s.NbUPoles(), kv = [to(s.NbVKnots()).map((i) => s.VKnot(i)), to(s.NbVKnots()).map((i) => s.VMultiplicity(i)), s.VDegree()]; const row = (u) => (p) => { const q = s.Pole(u, p); return [q.X(), q.Y(), q.Z(), s.Weight(u, p)]; };
      for (const [i, j, knot, first] of pieces(kv)) {
        const rows = [1, U].map((u) => to(j - i + 1).map((q) => row(u)(i + q - 1))); if (rows.some((R) => Math.sqrt(dot(less(R[0], R.at(-1)), less(R[0], R.at(-1)))) > HOOK) || !rows.some(turns)) continue; n++;
        for (const u of to(U)) lay(kv, i, j, row(u), (p, v) => s.SetPole(u, p, new oc.gp_Pnt(v[0], v[1], v[2]), v[3]));
        const edges = []; each(f, E, (x) => edges.push(oc.TopoDS.Edge(x)));
        for (const e of edges) {
          if (oc.BRep_Tool.Degenerated(e) || !e.Location().IsIdentity()) continue; const c = oc.BRep_Tool.Curve(e, 0, 0).returnValue; if (!(c instanceof oc.Geom_BSplineCurve)) continue; const hit = pieces(table(c)).find((q) => q[3] === first && Math.abs(q[2] - knot) < 1e-7); if (!hit) continue;
          lay(table(c), hit[0], hit[1], (p) => { const q = c.Pole(p); return [q.X(), q.Y(), q.Z(), c.Weight(p)]; }, (p, v) => c.SetPole(p, new oc.gp_Pnt(v[0], v[1], v[2]), v[3]));
          for (const { face: g } of faces) { if (!has(g, e)) continue; const ad = new oc.BRepAdaptor_Curve2d(e, g); touched.push([e, g, c]); if (ad.GetType() !== spline) continue; const h = ad.BSpline();
            h.InsertKnot(knot, h.Degree(), 1e-9); /* a break at the same place, where it has none: the curve keeps its shape */
            const kt = table(h); let at = 0; kt[0].forEach((k, m) => { if (Math.abs(k - knot) < Math.abs(kt[0][at] - knot)) at = m; }); const c0 = sum(kt[1].slice(0, at + 1)) - kt[2];
            lay(kt, first ? 1 : c0, first ? c0 : h.NbPoles(), (p) => { const q = h.Pole(p); return [q.X(), q.Y(), h.Weight(p)]; }, (p, v) => h.SetPole(p, new oc.gp_Pnt2d(v[0], v[1]), v[2])); }
        }
      }
    }
    for (const [e, g, c] of touched) { const h = new oc.BRepAdaptor_Curve2d(e, g), s = oc.BRep_Tool.Surface(g), a = c.FirstParameter(), b = c.LastParameter(), tol = oc.BRep_Tool.Tolerance(e);
      for (const q of [...Array(41).keys()].map((k) => k / 40).concat([1e-4, 5e-4, 1e-3, 1 - 1e-3, 1 - 5e-4, 1 - 1e-4])) { const t = a + (b - a) * q, w = h.Value(t); worst = Math.max(worst, s.Value(w.X(), w.Y()).Distance(c.Value(t)) - tol); } }
    if (worst > 1e-5) throw new Error(`an edge would lie ${worst.toFixed(5)} mm off its face`);
  } catch (e) { for (const u of undo.reverse()) u(); console.warn('the end of a round could not be straightened:', e?.message || e); return 0; }
  if (n) globalThis.cad2dLog?.(`exact fillet: ${n} hooked end${n > 1 ? 's' : ''} straightened`); return n;
}
/** A result the kernel calls valid with a corner more than a fifth of the size loose: a 1 mm chamfer across the end of a taper came 1.42 mm loose, its volume
 *  read 105 mm³ less instead of 6.5 (2026-12-23). The corners of a slight bend stay well below this. (kernel_native.py sloppy) */
const sloppy = (Y, B, size) => { const l = looseness(Y.shape); return l > 0.2 * size && l > 2 * looseness(B.shape); };
/** Whether what a loose result lost is the same on its surfaces and on its triangles: it is then used after all when nothing tighter could be made. (kernel_native.py agrees) */
const agrees = (Y, B) => { const a = volumeOf(Y) - volumeOf(B), b = volumeOf(Y, 'mesh') - volumeOf(B, 'mesh'); return Math.abs(a - b) <= 0.25 * Math.abs(a) + 1e-3; };
/** Exact chamfer: items [{ edge, faceId, d1, d2 }]; d1 is measured on the face named faceId, d2 on the other. */
export const chamferExact = benched('chamferExact', 1, chamferExactRun, undefined, { solid: true, args: ([items, uid], [B]) => { const E = benchEdges(B, items.map((x) => x.edge)); return [items.map((x, i) => [E[i], x.faceId, x.d1, x.d2]), uid]; } });
function chamferExactRun(B, items, uid) {
  const size = Math.max(...items.map((x) => Math.max(x.d1, x.d2))); let first = null, why = null;
  try { first = chamferOnce(B, items, uid); if (!sloppy(first, B, size)) return first; } catch (e) { why = e; }
  const M = moveSeams(B, items.map((x) => x.edge), first ? Infinity : size); if (M) { try { const Y = chamferOnce(M.X, items.flatMap((x, i) => M.edges[i].map((edge) => ({ ...x, edge }))), uid); if (!sloppy(Y, B, size)) return Y; } catch { /* the first answer stands */ } }
  if (first) { if (agrees(first, B)) return first; throw new Error('the exact chamfer left a corner open'); } throw why;
}
function chamferOnce(B, items, uid) {
  const mk = new oc.BRepFilletAPI_MakeChamfer(B.shape);
  for (const { edge, faceId, d1, d2 } of items) {
    if (Math.abs(d1 - d2) < 1e-9) { mk.Add(d1, edge); continue; }
    const on = B.faces.find(({ face, id }) => { if (id !== faceId) return false; let has = false; each(face, oc.TopAbs_ShapeEnum.TopAbs_EDGE, (x) => { if (!has && x.IsSame(edge)) has = true; }); return has; });
    if (!on) throw new Error('a chamfer face was not found in the exact solid'); mk.Add(d1, d2, edge, on.face);
  }
  try { mk.Build(range()); } catch (e) { throw new Error(kernelMessage(e) || 'the exact chamfer failed'); }
  if (!mk.IsDone()) throw new Error('the exact chamfer failed'); const shape = mk.Shape(); const faces = carry(mk, B.faces, shape); let k = 1 + Math.max(-1, ...B.faces.map((f) => f.id - uid * 4096 - 16).filter((x) => x >= 0 && x < 4080)); for (const f of faces) if (!f.id) f.id = uid * 4096 + 16 + k++;
  const out = { shape, faces }; trueTolerances(out, 'chamfer'); checkSolid(out, volumeOf(B), 'chamfer'); return out;
}
function boxOf(shapes) { const b = new oc.Bnd_Box(); for (const s of shapes) oc.BRepBndLib.Add(s, b, false); return b; }
/** Whether an operation dropped a face lying well away from the given edges (more than twice the size away), which no fillet of that size can do. */
/** In a later step of the same fillet: whether the kernel's tangent chain runs on along an edge nobody picked. Where the earlier steps rounded the
 *  corners, the last top edge of a block runs smoothly into its upright edges, and the kernel rounds those too, down to the bottom (a 3 mm round
 *  took 105 mm³ instead of 44). Over faces this fillet made it may run on; between two faces from before it may not. */
function runsOn(mk, B, edges, uid) {
  const mine = (id) => id >= uid * 4096 + 16 && id < (uid + 1) * 4096; if (!B.faces.some((f) => mine(f.id))) return false;
  for (let i = 1, n = mk.NbContours(); i <= n; i++) for (let j = 1, k = mk.NbEdges(i); j <= k; j++) { const e = mk.Edge(i, j); if (edges.some((x) => x.IsSame(e))) continue;
    const L = B.faces.filter((f) => { let has = false; each(f.face, oc.TopAbs_ShapeEnum.TopAbs_EDGE, (x) => { if (x.IsSame(e)) has = true; }); return has; }); if (L.length && !L.some((f) => mine(f.id))) return true; }
  return false;
}
function lostFaces(op, inputs, result, edges, r) {
  const near = boxOf(edges); const now = facesOf(result);
  for (const { face } of inputs) {
    if (!op.IsDeleted(face) && (listOf(op.Modified(face)).length || now.some((f) => f.IsSame(face)))) continue;
    if (boxOf([face]).Distance(near) > 2 * r + 1e-3) return true;
  }
  return false;
}
/**
 * The body with every planar face that holds one of the edges and has holes cut straight across each hole, so no such
 * face has a hole; each cut runs clear of the edges. Returns { X, edges } (the same edges in the cut body), or null.
 */
function splitHoles(B, edges) {
  const cuts = [];
  for (const { face } of B.faces) {
    const own = edges.filter((e) => { let on = false; each(face, oc.TopAbs_ShapeEnum.TopAbs_EDGE, (x) => { if (x.IsSame(e)) on = true; }); return on; }); if (!own.length) continue;
    const wires = []; each(face, oc.TopAbs_ShapeEnum.TopAbs_WIRE, (x) => { if (!wires.some((w) => w.IsSame(x))) wires.push(oc.TopoDS.Wire(x)); }); if (wires.length < 2) continue;
    const S = new oc.BRepAdaptor_Surface(face, true); if (S.GetType() !== oc.GeomAbs_SurfaceType.GeomAbs_Plane) continue;
    const ax = S.Plane().Position(); const v3 = (d) => new THREE.Vector3(d.X(), d.Y(), d.Z()); const X = v3(ax.XDirection()), Y = v3(ax.YDirection()), N = X.clone().cross(Y);
    const fb = boxOf([face]); const L = Math.hypot(fb.GetXMax() - fb.GetXMin(), fb.GetYMax() - fb.GetYMin(), fb.GetZMax() - fb.GetZMin()) + 1;
    const samples = own.map((e) => { const c = new oc.BRepAdaptor_Curve(e); const a = c.FirstParameter(), b = c.LastParameter(); const out = []; for (let i = 0; i <= 32; i++) { const q = c.Value(a + ((b - a) * i) / 32); out.push(new THREE.Vector3(q.X(), q.Y(), q.Z())); } return out; });
    const outer = oc.BRepTools.OuterWire(face);
    for (const w of wires) {
      if (w.IsSame(outer)) continue; const wb = boxOf([w]); const c = new THREE.Vector3((wb.GetXMin() + wb.GetXMax()) / 2, (wb.GetYMin() + wb.GetYMax()) / 2, (wb.GetZMin() + wb.GetZMax()) / 2);
      let cut = null;
      for (let k = 0; k < 12 && !cut; k++) { /* a line across the face through the hole that no rounded edge touches or crosses */
        const d = X.clone().multiplyScalar(Math.cos((k * Math.PI) / 12)).addScaledVector(Y, Math.sin((k * Math.PI) / 12)); const side = N.clone().cross(d);
        const clear = samples.every((pts) => { const s = pts.map((q) => q.clone().sub(c).dot(side)); return s.every((x) => x > 1e-6) || s.every((x) => x < -1e-6); });
        if (clear) cut = new oc.BRepBuilderAPI_MakeEdge(P(c.clone().addScaledVector(d, -L)), P(c.clone().addScaledVector(d, L))).Edge();
      }
      if (!cut) return null; cuts.push(cut);
    }
  }
  if (!cuts.length) return null;
  const args = new oc.NCollection_List_TopoDS_Shape(); args.Append(B.shape); const tools = new oc.NCollection_List_TopoDS_Shape(); for (const e of cuts) tools.Append(e);
  const sp = new oc.BRepAlgoAPI_Splitter(); sp.SetArguments(args); sp.SetTools(tools);
  try { sp.Build(range()); } catch { return null; } if (!sp.IsDone() || sp.HasErrors()) return null;
  const solids = []; each(sp.Shape(), oc.TopAbs_ShapeEnum.TopAbs_SOLID, (x) => solids.push(x)); if (solids.length !== 1) return null;
  const shape = solids[0]; const X = { shape, faces: carry(sp, B.faces, shape) };
  const moved = []; for (const e of edges) { if (sp.IsDeleted(e)) return null; const m = listOf(sp.Modified(e)); if (m.length > 1) return null; moved.push(m.length ? oc.TopoDS.Edge(m[0]) : e); }
  return { X, edges: moved };
}
/**
 * A full round wall is closed by a seam: a line where its surface starts and ends, always at the angle its sketch began. The kernel cannot round or
 * chamfer an edge that ends on that line or nearer to it than the round reaches (a bar milled half away through its seam: a third of its edges became a mesh, 2026-12-23). So the wall is
 * parted by two lines well away from every corner, and the piece over the old seam is made again on the same surface turned round, without the
 * seam; its edges are the old ones, so the solid stays closed. Returns { X, edges: the pieces of each given edge }, or null when no given edge ends
 * on a seam or the result is not the same solid. Done on a fresh copy: earlier tries on the same solid leave notes on its edges that spoil the parting. At some angles it still fails, so others are tried. (kernel_native.py move_seams)
 */
function moveSeams(B, edges, size) {
  if (!moveSeamsAt(B, edges, size, 0)) return null; const at = benchEdges(B, edges);
  for (const part of [0.5, 0.73, 0.36, 0.61]) { let C; try { C = freshCopy(B); } catch { return null; } const E = benchEdges(C), M = moveSeamsAt(C, at.map((i) => E[i]), size, part); if (M) return M; } return null;
}
function moveSeamsAt(B, edges, size, part) { /* part 0: only whether a given edge ends on a seam */
  const T = oc.TopAbs_ShapeEnum, O = oc.TopAbs_Orientation, G = oc.GeomAbs_SurfaceType, W = 2 * Math.PI; const list = (s, t) => { const r = []; each(s, t, (x) => r.push(x)); return r; }; const vec = (p) => new THREE.Vector3(p.X(), p.Y(), p.Z());
  const edgesOf = (s) => list(s, T.TopAbs_EDGE).map((x) => oc.TopoDS.Edge(x)), pointOf = (v) => vec(oc.BRep_Tool.Pnt(oc.TopoDS.Vertex(v)));
  try {
    const ends = []; for (const e of edges) { const V = list(e, T.TopAbs_VERTEX); if (V.length === 2 && !V[0].IsSame(V[1])) ends.push(...V); } if (!ends.length) return null; /* a full circle starts and ends on the seam and is no trouble */
    const walls = [], lines = [];
    for (const { face } of B.faces) {
      const A = new oc.BRepAdaptor_Surface(face, true), kind = A.GetType(), cyl = kind === G.GeomAbs_Cylinder; if (!cyl && kind !== G.GeomAbs_Cone) continue;
      const E = edgesOf(face); if (E.some((e) => oc.BRep_Tool.Degenerated(e))) continue; const seam = E.filter((e, i) => E.some((q, j) => j > i && q.IsSame(e))); if (!seam.length) continue;
      const q = cyl ? A.Cylinder() : oc.BRep_Tool.Surface(face); if (!cyl && !(q instanceof oc.Geom_ConicalSurface)) continue; /* this kernel build cannot read a cone through the adaptor */ const ax = q.Position(), o = vec(ax.Location()), x = vec(ax.XDirection()), y = vec(ax.YDirection()); const ang = (p) => { const w = p.clone().sub(o); return (Math.atan2(w.dot(y), w.dot(x)) + W) % W; };
      const s0 = ang(pointOf(list(seam[0], T.TopAbs_VERTEX)[0])), corners = list(face, T.TopAbs_VERTEX); const beside = (p) => { const w = p.clone().sub(o); return 2 * Math.hypot(w.dot(x), w.dot(y)) * Math.abs(Math.sin((ang(p) - s0) / 2)); }; /* how far a corner is from the seam, across the wall */
      if (!corners.some((v) => beside(pointOf(v)) < 2 * size && ends.some((k) => k.IsSame(v)))) continue; if (!part) return true;
      const us = corners.map((v) => ang(pointOf(v))), U = [0, Math.PI].map((lo) => { const c = [lo, ...us.filter((u) => u > lo && u < lo + Math.PI), lo + Math.PI].sort((a, b) => a - b); let g = 0, at = lo; for (let i = 1; i < c.length; i++) if (c[i] - c[i - 1] > g + 1e-9) { g = c[i] - c[i - 1]; at = c[i - 1]; } return at + g * part; });
      for (const u of U) { /* a line only where the wall is, between its own edges: a line ending in the air made the splitter join corners */
        const at = [], dir = vec(A.Value(u, A.LastVParameter())).sub(vec(A.Value(u, A.FirstVParameter())));
        for (const e of E) { if (seam.some((k) => k.IsSame(e))) continue; const c = new oc.BRepAdaptor_Curve(e), t0 = c.FirstParameter(), dt = (c.LastParameter() - t0) / 64, off = (t) => { const d = ang(vec(c.Value(t))) - u; return d - W * Math.round(d / W); };
          for (let k = 0; k < 64; k++) { let a = t0 + k * dt, b = a + dt; const fa = off(a), fb = off(b); if ((fa < 0) === (fb < 0) || Math.abs(fa - fb) > 3) continue; for (let q2 = 0; q2 < 60; q2++) { const m = (a + b) / 2; if ((off(m) < 0) === (fa < 0)) a = m; else b = m; } at.push(vec(c.Value((a + b) / 2))); } }
        at.sort((a, b) => a.clone().sub(o).dot(dir) - b.clone().sub(o).dot(dir)); if (!at.length || at.length % 2) return null; for (let k = 0; k < at.length; k += 2) lines.push(new oc.BRepBuilderAPI_MakeEdge(P(at[k]), P(at[k + 1])).Edge());
      } walls.push({ face, kind, cyl, q, ax, U, seam });
    }
    if (!walls.length) return null; const t0 = Date.now();
    const args = new oc.NCollection_List_TopoDS_Shape(); args.Append(B.shape); const tools = new oc.NCollection_List_TopoDS_Shape(); for (const l of lines) tools.Append(l);
    const sp = new oc.BRepAlgoAPI_Splitter(); sp.SetArguments(args); sp.SetTools(tools); sp.Build(range()); if (!sp.IsDone() || sp.HasErrors()) return null; const solids = list(sp.Shape(), T.TopAbs_SOLID); if (solids.length !== 1) return null;
    if (edgesOf(solids[0]).some((e) => e.Orientation() === O.TopAbs_INTERNAL)) return null; /* a line ran on into another face */
    const now = (e) => { const m = listOf(sp.Modified(e)); return m.length ? m.map((x) => oc.TopoDS.Edge(x)) : [e]; };
    let faces = carry(sp, B.faces, solids[0]);
    for (const w of walls) {
      const old = w.seam.flatMap(now); const P = faces.filter(({ face }) => new oc.BRepAdaptor_Surface(face, false).GetType() === w.kind && edgesOf(face).some((e) => old.some((s) => s.IsSame(e)))); if (!P.length) return null;
      const E = P.flatMap(({ face }) => edgesOf(face.Oriented(O.TopAbs_FORWARD))), left = E.filter((e) => E.filter((q) => q.IsSame(e)).length === 1); const tip = (e, way) => list(e, T.TopAbs_VERTEX).find((v) => v.Orientation() === way); const a = (e) => tip(e, O.TopAbs_FORWARD), b = (e) => tip(e, O.TopAbs_REVERSED);
      const turn = new oc.gp_Ax1(w.ax.Location(), w.ax.Direction()), ax = w.ax.Rotated(turn, ((w.U[0] + w.U[1]) / 2) * (w.ax.Direct() ? 1 : -1)); const surf = w.cyl ? new oc.Geom_CylindricalSurface(ax, w.q.Radius()) : new oc.Geom_ConicalSurface(ax, w.q.SemiAngle(), w.q.RefRadius()); let mf = null; const bd = new oc.TopoDS_Builder();
      while (left.length) {
        const L = [left.shift()]; while (!b(L[L.length - 1]).IsSame(a(L[0]))) { const i = left.findIndex((e) => a(e).IsSame(b(L[L.length - 1]))); if (i < 0) return null; L.push(left.splice(i, 1)[0]); }
        const wire = new oc.TopoDS_Wire(); bd.MakeWire(wire); for (const e of L) bd.Add(wire, e); if (!mf) mf = new oc.BRepBuilderAPI_MakeFace(surf, wire, false); else mf.Add(wire);
      }
      if (!mf || !mf.IsDone()) return null; const fx = new oc.ShapeFix_Face(); fx.Init(mf.Face()); fx.SetPrecision(1e-6); fx.Perform(); const face = oc.TopoDS.Face(fx.Face().Oriented(P[0].face.Orientation()));
      faces = [...faces.filter((f) => !P.includes(f)), { face, id: P[0].id }];
    }
    const bd = new oc.TopoDS_Builder(), shell = new oc.TopoDS_Shell(); bd.MakeShell(shell); for (const { face } of faces) bd.Add(shell, face); shell.Closed(true); const shape = new oc.TopoDS_Solid(); bd.MakeSolid(shape); bd.Add(shape, shell);
    const X = { shape, faces }, v = volumeOf(B); if (!isValidExact(X) || !(Math.abs(volumeOf(X) - v) <= 1e-6 * v + 1e-3) || looseness(shape) > looseness(B.shape) + 1e-5) return null; const has = edgesOf(shape), moved = edges.map(now); if (!moved.flat().every((e) => has.some((h) => h.IsSame(e)))) return null;
    globalThis.cad2dLog?.(`exact edge: the seam of ${walls.length} round wall${walls.length > 1 ? 's' : ''} moved away in ${Date.now() - t0} ms`); return { X, edges: moved };
  } catch (e) { console.warn('a round wall\'s seam could not be moved:', e?.message || e); return null; }
}
/** A chamfer can be right and still fail the check: where its new edges meet on a round wall one end was 0.0000013 mm off, and the edge was written down as
 *  exact to 0.0000001 (a cable chain part, any size, both engines). Then each edge's tolerance is measured and written down as it is; nothing moves. On a
 *  copy, and only for a solid that fails the check: the result shares edges with the part it was made from, and a failed chamfer left that part with a corner
 *  10 mm loose, which spoiled every later step on it (2026-12-23). (kernel_native.py true_tolerances) */
function trueTolerances(X, what) {
  if (isValidExact(X)) return; try { Object.assign(X, transformExactRun(X, IDENTITY, (id) => id, false)); } catch { return; } const edges = benchEdges(X).map((e) => [e, oc.BRep_Tool.Tolerance(e)]);
  try { oc.BRepLib.UpdateInnerTolerances(X.shape); } catch { return; } const up = Math.max(0, ...edges.map(([e, t]) => oc.BRep_Tool.Tolerance(e) - t));
  if (up > 1e-4) throw new Error(`the exact ${what} came out invalid`); if (up > 0 && isValidExact(X)) globalThis.cad2dLog?.(`exact ${what}: an edge's tolerance corrected by ${(up * 1e6).toFixed(2)} millionths of a mm`);
}
/** The kernel can report success and still hand back a broken solid: refuse one that is invalid or whose volume makes no sense. */
function checkSolid(X, before, what) {
  if (!isValidExact(X)) throw new Error(`the exact ${what} came out invalid`);
  const v = volumeOf(X); if (!(v > 0) || v > before * 1.5 + 1e-6 || v < before * 0.2) throw new Error(`the exact ${what} came out wrong`);
}
const kernelMessage = (e) => { try { return typeof e === 'number' ? oc.OCJS.getStandard_FailureData(e).GetMessageString() : e?.message; } catch { return ''; } };
/** How many edges a solid has, each once (parity tests, plan 3.4.1). */
export const edgeCountExact = benched('edgeCount', 1, (B) => benchEdges(B).length);
export const isValidExact = benched('isValidExact', 1, (B) => new oc.BRepCheck_Analyzer(B.shape, true, false).IsValid());

// ---------- exact solid to the app's mesh ----------
/** Triangulate a shape as finely as the app draws it (about the mesh features' 2.5 degree steps); returns its vertices' points. */
/** A face's triangles (or null), and how it splits an edge: the number of points and the middle one. */
const trisOf = (face, loc) => { const h = oc.BRep_Tool.Triangulation(face, loc, 0); return h && (h.NbTriangles ? h : h.get && h.get()) || null; };
function splitOf(edge, T, loc) { const h = oc.BRep_Tool.PolygonOnTriangulation(edge, T, loc), g = h && (h.NbNodes ? h : h.get && h.get()); if (!g) return null; const n = g.NbNodes(), q = T.Node(g.Node((n + 1) >> 1)), r = T.Node(g.Node((n >> 1) + 1)); return { n, x: q.X() + r.X(), y: q.Y() + r.Y(), z: q.Z() + r.Z() }; }
/**
 * Faces kept from the part before a cut are drawn already; a rounded face the cut changed is drawn afresh, on its own (meshFine), and can split
 * an edge it shares with one of them another way: a hole through a rounded rim left hairline gaps in the picture and in an STL (2026-12-23).
 * Such a neighbour loses its old triangles, and is drawn again to match. `drawn`: the faces that had triangles before; `fresh`: those just drawn.
 */
function rematch(drawn, fresh) {
  if (!drawn.length || !fresh.length) return; const by = new Map(), E = oc.TopAbs_ShapeEnum.TopAbs_EDGE, loc = new oc.TopLoc_Location();
  for (const f of fresh) { const T = trisOf(f, loc); if (T) each(f, E, (x) => { const e = oc.TopoDS.Edge(x), s = splitOf(e, T, loc); if (!s) return; const h = hashOf(e), L = by.get(h); if (L) L.push({ e, s }); else by.set(h, [{ e, s }]); }); }
  let n = 0; for (const f of drawn) { const T = trisOf(f, loc); if (!T) continue; let off = false; each(f, E, (x) => { if (off) return; const e = oc.TopoDS.Edge(x), g = by.get(hashOf(e))?.find((q) => q.e.IsSame(e)); if (!g) return; const s = splitOf(e, T, loc); if (s && (s.n !== g.s.n || Math.hypot(s.x - g.s.x, s.y - g.s.y, s.z - g.s.z) > 2e-5)) off = true; }); if (off) { oc.BRepTools.Clean(f, false); n++; } }
  if (n) globalThis.cad2dLog?.(`mesh: ${n} faces drawn again to match a changed neighbour`);
}
/**
 * Free-form faces and tori are drawn on their own first, each with its own steps, and can split the edge between them unlike: a round over a slight bend has
 * a sliver 0.01 mm wide in its corner, drawn with half the points of the round beside it (48 open edges, 2026-12-23). The face with fewer points is drawn again in
 * finer steps (drawn alone, the mesher does not take over its neighbour's points).
 */
function matchFresh(fresh, draw) {
  const E = oc.TopAbs_ShapeEnum.TopAbs_EDGE, loc = new oc.TopLoc_Location(); let n = 0;
  for (let k = 0; k < 3 && fresh.length > 1; k++) {
    const by = new Map(), redo = new Set();
    for (const f of fresh) { const T = trisOf(f, loc); if (T) each(f, E, (x) => { const e = oc.TopoDS.Edge(x), s = splitOf(e, T, loc); if (!s) return; const h = hashOf(e), L = by.get(h) || []; if (!L.length) by.set(h, L); const o = L.find((q) => q.f !== f && q.e.IsSame(e)); if (o && o.n !== s.n) redo.add(o.n < s.n ? o.f : f); L.push({ e, f, n: s.n }); }); }
    if (!redo.size) break; for (const f of redo) { oc.BRepTools.Clean(f, false); draw(f, [0.1, 0.05, 0.035][k]); } n += redo.size;
  }
  if (n) globalThis.cad2dLog?.(`mesh: ${n} faces drawn again to match the round beside them`);
}
/** How many edges are split into a different number of points on their two faces: each is a gap in the picture and in an STL. */
function unlikeSplits(shape) {
  const E = oc.TopAbs_ShapeEnum, loc = new oc.TopLoc_Location(), by = new Map(); let n = 0;
  each(shape, E.TopAbs_FACE, (x) => { const f = oc.TopoDS.Face(x), T = trisOf(f, loc); each(f, E.TopAbs_EDGE, (y) => { const e = oc.TopoDS.Edge(y), h = T && oc.BRep_Tool.PolygonOnTriangulation(e, T, loc), g = h && (h.NbNodes ? h : h.get && h.get()), k = g ? g.NbNodes() : 0; const q = hashOf(e), L = by.get(q), o = L?.find((z) => z.e.IsSame(e)); if (o) { if (o.k !== k) n++; } else if (L) L.push({ e, k }); else by.set(q, [{ e, k }]); }); });
  return n;
}
function meshFine(shape, coarse = false, named = null, k = 1, ids = COARSE_IDS) { /* k: the part's Image Quality (plan 4.4), for its screen copy only: deflection and angles times k (1 = standard) */
  const A = (a) => (k === 1 ? a : Math.min(0.7, a * k));
  const box = new THREE.Box3(); const pts = []; each(shape, oc.TopAbs_ShapeEnum.TopAbs_VERTEX, (x) => { const p = oc.BRep_Tool.Pnt(oc.TopoDS.Vertex(x)); pts.push(p); box.expandByPoint(new THREE.Vector3(p.X(), p.Y(), p.Z())); });
  const size = box.isEmpty() ? 100 : box.getSize(new THREE.Vector3()).length();
  const defl = (coarse ? Math.max(0.01, size * 2e-3) : Math.max(0.002, size * 2e-4)) * k;
  const drawn = [], fresh = [], l0 = new oc.TopLoc_Location(); if (!coarse) each(shape, oc.TopAbs_ShapeEnum.TopAbs_FACE, (x) => { const f = oc.TopoDS.Face(x); if (trisOf(f, l0)) drawn.push(f); });
  each(shape, oc.TopAbs_ShapeEnum.TopAbs_FACE, (x) => { const f = oc.TopoDS.Face(x); if (oc.BRep_Tool.Tolerance(f) > 10 * defl) new oc.BRepMesh_IncrementalMesh(f, defl, false, A(0.1), false); }); /* a loose face (tolerance far above the deflection) meshed at 0.05 rad took the kernel minutes: a holder part's Fillet3 left one spline blend at 1.3 mm and it alone took 326 s (5.5 min per rebuild, every open, edit and memory restart, on Mac and iPad). At 0.1 rad it takes 0.1 s, and the whole-shape pass below keeps that face's triangles */
  if (!coarse) each(shape, oc.TopAbs_ShapeEnum.TopAbs_FACE, (x) => { const f = oc.TopoDS.Face(x); let t = null; try { t = new oc.BRepAdaptor_Surface(f, true).GetType(); } catch { return; } const T = oc.GeomAbs_SurfaceType, had = trisOf(f, l0);
    if (t === T.GeomAbs_BSplineSurface || t === T.GeomAbs_BezierSurface || t === T.GeomAbs_OffsetSurface || t === T.GeomAbs_OtherSurface) new oc.BRepMesh_IncrementalMesh(f, defl, false, A(0.2), false); else if (t === T.GeomAbs_Torus) new oc.BRepMesh_IncrementalMesh(f, defl, false, A(0.1), false); else return; if (!had) fresh.push(f); }); /* tori (round fillets on circular edges) at 0.1 rad: the kernel's torus mesher halves the angle both ways, so this gives the same 0.05 rad (2.9 degree) steps as the cylinder beside it, 126 around a boss rim; at 0.05 rad it made 4 times that (31,752 triangles and 0.19 s for one R2 fillet on an R6 boss; the 36 of the 200 x 200 test plate were 1.14 of its 1.18 million triangles) */ /* free-form faces (lofts, fillets that follow them) at 0.2 rad, still within the same distance: at 0.05 rad the intake manifold's two runner fillets alone were 400,000 of its 600,000 triangles, and opening it took 4 minutes on the Mac (Test 15, T15-8). The passes below keep these triangles */
  const loose = named && named.filter((x) => ids.has(x.id)); /* a thread's helical faces: meshed at 0.05 mm they look the same and take 1 s, not 11 (M20 x 50) */
  /* a knurl's hundreds of small faces (a thread has a few long ones): as finely as the rest, and in one pass up to ONE_PASS faces, so neighbours split the curved edges they share alike. Coarser and one by one, a sunk knurl had hairline gaps in its picture and STL at 1,000 to 2,000 edges (2026-12-23); as finely but one by one, still at some 100 on the smallest. One pass over a big one takes too much memory (640 MB more on a Ø20 raised diamond) */
  if (loose?.length >= 40 && !coarse && named.length <= ONE_PASS) { new oc.BRepMesh_IncrementalMesh(shape, defl, false, A(0.1), false);
    /* even in one pass the kernel's mesher split some edges of 12 small sunk sizes unlike on their two faces (Ø3 to Ø8); drawn finer they agree (2026-12-23) */
    for (const a of [0.05, 0.035, 0.025]) { const n = unlikeSplits(shape); if (!n) break; globalThis.cad2dLog?.(`mesh: ${n} edges of a knurl split unlike, drawn finer`); for (const x of loose) oc.BRepTools.Clean(x.face, false); new oc.BRepMesh_IncrementalMesh(shape, defl, false, A(a), false); }
    return pts; }
  if (loose?.length && !coarse) { const own = new Set(loose.map((x) => x.face)); for (const x of loose) new oc.BRepMesh_IncrementalMesh(x.face, loose.length >= 40 ? defl : Math.max(0.03 * k, defl * 4), false, A(0.35), false); const rest = named.filter((x) => !ids.has(x.id)); let nf = 0; each(shape, oc.TopAbs_ShapeEnum.TopAbs_FACE, () => nf++); if (rest.length + loose.length === nf) { for (const x of rest) new oc.BRepMesh_IncrementalMesh(x.face, defl, false, A(0.05), false); } else each(shape, oc.TopAbs_ShapeEnum.TopAbs_FACE, (y) => { const fc = oc.TopoDS.Face(y); if (![...own].some((o) => o.IsSame(fc))) new oc.BRepMesh_IncrementalMesh(fc, defl, false, A(0.05), false); }); return pts; } /* the rest from the face list when it names every face: comparing each face with every coarse one took 13 s on a diamond knurl's 7000 faces */ /* the rest face by face, so the whole-shape pass does not mesh the thread again finely */
  matchFresh(fresh, (f, a) => new oc.BRepMesh_IncrementalMesh(f, defl, false, A(a), false)); rematch(drawn, fresh);
  new oc.BRepMesh_IncrementalMesh(shape, defl, false, A(coarse ? 0.3 : 0.05), false); return pts;
}
/** The mesh for an exact solid, with each triangle carrying its face id; the solid rides along (brepOf). */
// ---------- health check: loose results are made tight again ----------
/** The worst edge and vertex tolerance of a shape, in mm. */
function looseness(shape) { let m = 0; each(shape, oc.TopAbs_ShapeEnum.TopAbs_EDGE, (x) => { m = Math.max(m, oc.BRep_Tool.Tolerance(oc.TopoDS.Edge(x))); }); each(shape, oc.TopAbs_ShapeEnum.TopAbs_VERTEX, (x) => { m = Math.max(m, oc.BRep_Tool.Tolerance(oc.TopoDS.Vertex(x))); }); return m; }
const TOO_LOOSE = 0.3; /* mm: a result looser than this is mended before anything else is built on it */
/**
 * The kernel sometimes writes down a far larger tolerance than its edges need: Shell3 on the user's holder part left two edges
 * and their corners at 4.9 mm while the edges lie within 0.002 mm of their faces. Every feature after it inherited that:
 * a Fillet3 face took 5.5 minutes to mesh, and the kernel refused to chamfer the edges next to it. This kernel build cannot
 * lower a tolerance, so the faces round each loose corner are made again from the true curves of their edges, and all the
 * faces are sewn back together: sewing gives each joint the tolerance its real gap needs. Returns null when not needed, or
 * when the mended solid is not valid or not the same size (the part is then left as it was).
 */
function retighten(B) {
  const T = oc.TopAbs_ShapeEnum, O = oc.TopAbs_Orientation; const before = looseness(B.shape); if (!(before > TOO_LOOSE)) return null;
  const t0 = Date.now(); const verts = []; each(B.shape, T.TopAbs_VERTEX, (x) => { const v = oc.TopoDS.Vertex(x); if (oc.BRep_Tool.Tolerance(v) > LOOSE && !verts.some((w) => w.IsSame(v))) verts.push(v); });
  const all = facesOf(B.shape); const redo = all.filter((f) => { let h = false; each(f, T.TopAbs_VERTEX, (x) => { if (!h && verts.some((v) => v.IsSame(x))) h = true; }); return h; });
  let why = ''; const attempt = (prec) => {
    const made = new Map(); const remade = [];
    for (const f of redo) {
      const ff = oc.TopoDS.Face(f.Oriented(O.TopAbs_FORWARD)); const surf = oc.BRep_Tool.Surface(ff); let mf = null;
      for (const w0 of (() => { const r = []; each(ff, T.TopAbs_WIRE, (x) => r.push(oc.TopoDS.Wire(x))); return r; })()) {
        const b = new oc.TopoDS_Builder(); const w = new oc.TopoDS_Wire(); b.MakeWire(w);
        const ex = new oc.TopExp_Explorer(w0, T.TopAbs_EDGE, T.TopAbs_SHAPE);
        for (; ex.More(); ex.Next()) {
          const e = oc.TopoDS.Edge(ex.Current()); if (oc.BRep_Tool.Degenerated(e)) { b.Add(w, e); continue; } /* a pole (an edge of no length) has no curve to make again: it stays. A seam is one edge used twice, once each way: the same new edge is used for both */ /* seams and poles: left to the kernel */
          let n = [...made.entries()].find(([o]) => o.IsSame(e))?.[1];
          if (!n) { const c = oc.BRep_Tool.Curve(e, 0, 0); const me = new oc.BRepBuilderAPI_MakeEdge(c.returnValue, c.First, c.Last); if (!me.IsDone()) { why = 'an edge could not be made'; return null; } n = me.Edge(); made.set(e, n); }
          b.Add(w, e.Orientation() === O.TopAbs_REVERSED ? n.Reversed() : n);
        }
        const fw = new oc.ShapeFix_Wire(w, ff, prec); fw.Perform(); const ww = fw.Wire();
        if (!mf) mf = new oc.BRepBuilderAPI_MakeFace(surf, ww, true); else mf.Add(ww);
      }
      if (!mf || !mf.IsDone()) return null; const fx = new oc.ShapeFix_Face(); fx.Init(mf.Face()); fx.SetPrecision(prec); fx.Perform(); let nf = fx.Face();
      if (f.Orientation() === O.TopAbs_REVERSED) nf = oc.TopoDS.Face(nf.Reversed()); remade.push({ old: f, nf });
    }
    const sew = new oc.BRepBuilderAPI_Sewing(prec * 2, true, true, true, false); const input = all.map((f) => remade.find((r) => r.old.IsSame(f))?.nf || f); for (const f of input) sew.Add(f);
    sew.Perform(range()); if (sew.NbFreeEdges() || sew.NbMultipleEdges()) { why = `sewing left ${sew.NbFreeEdges()} open and ${sew.NbMultipleEdges()} doubled edges`; return null; } let shell = null; each(sew.SewedShape(), T.TopAbs_SHELL, (x) => { if (!shell) shell = oc.TopoDS.Shell(x); }); if (!shell) return null;
    const so = new oc.ShapeFix_Solid().SolidFromShell(shell); const X = { shape: so, faces: [] };
    for (const { face, id } of B.faces) { const i = all.findIndex((f) => f.IsSame(face)); const m = i >= 0 && sew.IsModified(input[i]) ? sew.Modified(input[i]) : input[i] ?? face; const nf = facesOf(so).find((g) => g.IsSame(m)); if (!nf) { why = 'a face lost its name'; return null; } X.faces.push({ face: nf, id }); }
    if (!isValidExact(X)) { why = 'the mended solid is not valid'; return null; } const v0 = volumeOf(B), v1 = volumeOf(X); const area = (f) => { const g = new oc.GProp_GProps(); oc.BRepGProp.SurfaceProperties(f, g, false, false); return g.Mass(); };
    const sameFaces = remade.every(({ old, nf }) => { const a0 = area(old), a1 = area(nf); return Math.abs(a1 - a0) <= Math.abs(a0) * 5e-3 + 1e-6; });
    if (!sameFaces || !(Math.abs(v1 - v0) <= Math.abs(v0) * (1e-3 + 9e-3 * sameFaces))) { why = `the part changed (volume ${v0.toFixed(2)} -> ${v1.toFixed(2)}${sameFaces ? '' : ', a face changed its area'})`; return null; } /* the same part: volume to 0.1%, or to 1% when every face made again kept its area to 0.5% (the quick volume is up to 0.15% out on a face this loose: a holder part's Fillet3 read 5805 -> 5814 where the precise one is 5810.3 -> 5811.9) */ /* the same part, to 0.1% */
    return X;
  };
  for (const prec of [0.05, 0.25]) { let X = null; try { X = attempt(prec); } catch (e) { console.warn('mending loose edges failed', e); } const after = X && looseness(X.shape);
    if (X && after < before) { globalThis.cad2dLog?.(`health: ${redo.length} face${redo.length === 1 ? '' : 's'} made again round ${verts.length} loose corner${verts.length === 1 ? '' : 's'} (${before.toFixed(3)} mm, now ${after.toFixed(3)} mm) in ${Date.now() - t0} ms`); return X; } }
  globalThis.cad2dLog?.(`health: a result is ${before.toFixed(3)} mm loose and could not be mended (${why})`); return null;
}
/** The exact solid's tight box (no meshing): a fillet's result is checked against its part's box with it. */
export const boxExact = benched('boxExact', 1, (B) => { const b = new oc.Bnd_Box(); oc.BRepBndLib.AddOptimal(B.shape, b, false, false); const lo = b.CornerMin(), hi = b.CornerMax(); return new THREE.Box3(new THREE.Vector3(lo.X(), lo.Y(), lo.Z()), new THREE.Vector3(hi.X(), hi.Y(), hi.Z())); }, (b) => [v3(b.min), v3(b.max)]);
export function meshExact(B, coarse = false) { if (NAT || isNat(B)) return natMesh(B, coarse); const R = globalThis.__exactBench; if (!R || benchDepth || globalThis.__failMesh) return meshExactRun(B, coarse); /* a test forcing meshing to fail: left alone */ /* performance plan 2.D.3: recorded with a mesh made at once, summed up per face */
  const inputs = R.before?.([B]), shape0 = B.shape, coarseIds = coarseIdsOf(B); /* a thread's flanks, meshed coarser */ const t0 = performance.now(); let g = null, err = null; let h = null; benchDepth++; try { g = meshExactRun(B, coarse); h = new THREE.BufferGeometry(); meshInto(h, B.shape, B.faces, coarse, 1, new Set(coarseIds)); } catch (e) { err = e; } finally { benchDepth--; } /* summed up from a scratch mesh: the app's own stays to be made when first looked at, as without the bench */
  const ms = performance.now() - t0; let value = null;
  if (!err) { const pos = h.attributes.position?.array || [], fid = h.attributes.faceId?.array || []; const per = new Map(); let vol = 0;
    for (let t = 0; t < fid.length / 3; t++) { const o = t * 9; const ax = pos[o], ay = pos[o + 1], az = pos[o + 2], ux = pos[o + 3] - ax, uy = pos[o + 4] - ay, uz = pos[o + 5] - az, vx = pos[o + 6] - ax, vy = pos[o + 7] - ay, vz = pos[o + 8] - az;
      const cx = uy * vz - uz * vy, cy = uz * vx - ux * vz, cz = ux * vy - uy * vx; const id = fid[t * 3]; const q = per.get(id) || [0, 0]; q[0]++; q[1] += Math.hypot(cx, cy, cz) / 2; per.set(id, q); vol += (ax * cx + ay * cy + az * cz) / 6; }
    value = { mended: B.shape !== shape0, faces: [...per].sort((a, b) => a[0] - b[0]), volume: vol }; }
  R({ fn: 'meshExact', args: [coarse, coarseIds], solids: [B], inputs, ms, value, error: err?.message || null }); if (err) throw err; return g;
}
function meshExactRun(B, coarse = false) { /* coarse: for a tool that is only previewed (a thread's helical tool meshed fine took 5 s) */
  if (!B.mendTried) { B.mendTried = true; const R = retighten(B); if (R) { B.shape = R.shape; B.faces = R.faces; } } /* every exact result passes here before it is drawn or built on */
  const g = new THREE.BufferGeometry(); BREP.set(g, B); if (coarse) COARSE.add(g); meshesMade.asked++; meshLater(g, B, coarse); return g;
}
/** Several native bodies' triangles made in one go (performance plan 3.3.3): those not looked at yet are asked for together, so the engine works on all their faces at once. Each is taken up when its body is first looked at.
 *  Nothing happens with fewer than two, or in the browser engine; if the engine cannot, each is made on its own as before. */
const AHEAD = new WeakMap(); export const meshedTogether = { times: 0, bodies: 0 };
export function meshTogether(geoms) {
  if (globalThis.__failMesh) return; const per = new Map(); for (const g of new Set(geoms)) { const B = g && !isMeshed(g) && !AHEAD.has(g) ? NBREP.get(g) : null; if (!B?.nid || !B.eng?.meshMany) continue; if (!per.has(B.eng)) per.set(B.eng, []); per.get(B.eng).push([g, B]); }
  for (const [eng, L] of per) { if (L.length < 2) continue; try { const M = eng.meshMany(L.map(([g, B]) => ({ id: B.nid, coarse: COARSE.has(g), coarseIds: coarseIdsOf(B) }))); L.forEach(([g], i) => AHEAD.set(g, M[i])); meshedTogether.times++; meshedTogether.bodies += L.length; } catch (e) { console.warn('meshing the bodies together failed, one at a time instead', e); } }
}
/** meshExact for a native solid: made tight now if loose (as meshExactRun), its triangles fetched from the engine when something first looks at them. */
function natMesh(B, coarse) {
  if (!isNat(B)) notNative('meshExact on a solid made in the browser engine'); const eng = B.eng;
  if (!B.mendTried) { B.mendTried = true; if (B.loose) { const r = natSend(eng, 'mend', { id: B.nid }); if (r.mended) { B.faces = r.ids.map((id) => ({ id })); B.vol = r.volume ?? null; B.box = null; B.asked?.clear(); } } } /* a solid with nothing loose is not changed by mending: no call */
  const g = new THREE.BufferGeometry(); NBREP.set(g, B); if (coarse) COARSE.add(g); meshesMade.asked++;
  const coarseIds = coarseIdsOf(B);
  const realize = () => {
    Object.defineProperty(g, 'attributes', { value: {}, writable: true, configurable: true, enumerable: true }); meshesMade.made++; const t0 = performance.now();
    let p = [], f = [];
    try { if (globalThis.__failMesh?.()) throw Object.assign(new Error('test: meshing failed'), { failed: false }); /* a fault, not the engine stopping */ const m = AHEAD.get(g) || eng.mesh(B.nid, coarse, coarseIds); AHEAD.delete(g); p = m.pos; f = new Float32Array(m.ids.length * 3); for (let i = 0; i < m.ids.length; i++) f[3 * i] = f[3 * i + 1] = f[3 * i + 2] = m.ids[i]; }
    catch (e) { console.warn('meshing a native solid failed:', e); globalThis.cad2dLog?.(`meshing a native solid failed (${e?.message || e}): the part is built again in the browser engine`); if (eng === NAT) { natAborted = natAborted || 'meshing failed'; if (e.engine || !('failed' in e)) engineStopped(); } p = []; f = []; }
    const m = makeGeom(p, f); for (const k of Object.keys(m.attributes)) g.setAttribute(k, m.attributes[k]); orient(g); meshesMade.ms += performance.now() - t0;
  };
  if (globalThis.__eagerMesh) realize();
  else Object.defineProperty(g, 'attributes', { configurable: true, enumerable: true, get() { realize(); return g.attributes; }, set(v) { Object.defineProperty(g, 'attributes', { value: v, writable: true, configurable: true, enumerable: true }); } });
  return g;
}
/** Makes `g`'s triangles from exact solid `B` when something first looks at them (also for a solid read back after a restart). */
/* What a mesh not made yet will be made from. Kept here, not in the closure below: a restart replaces this map, so meshes
   never made do not hold the old engine's objects, which would keep the whole old engine and its memory alive beside the
   new one (on the iPad the page then ran out of memory soon after a restart that kept the builds, 2026-12-18). */
let LATER = new WeakMap();
function meshLater(g, B, coarse) {
  const gen = GEN; LATER.set(g, { shape: B.shape, faces: B.faces.slice(), ids: new Set(coarseIdsOf(B)) });
  /* performance plan 1.3.6: the triangles are made only when something looks at them (the screen, a mesh check, a face lookup).
     A rebuild used to mesh the whole part after every feature although only the last mesh is ever shown: 34% of an intake manifold's rebuild. */
  const realize = () => {
    if (gen !== GEN && SAVED.has(g) && restoreSaved(g)) return; /* kept across a restart: read back, which sets up its triangles anew (the getter below then makes them) */
    Object.defineProperty(g, 'attributes', { value: {}, writable: true, configurable: true, enumerable: true });
    if (gen !== GEN) { console.warn('a shape from before the engine restarted was never meshed: shown empty'); g.setAttribute('position', new THREE.Float32BufferAttribute([], 3)); g.setAttribute('faceId', new THREE.Float32BufferAttribute([], 1)); return; }
    meshesMade.made++; if (globalThis.__meshWho) globalThis.__meshWho(new Error().stack); const t0 = performance.now();
    const W = LATER.get(g); LATER.delete(g);
    try { if (globalThis.__failMesh?.()) throw new Error('test: meshing failed'); if (!W) throw new Error('nothing to mesh it from'); meshInto(g, W.shape, W.faces, coarse, 1, W.ids); }
    catch (e) { /* an engine that has gone bad (many quick rebuilds: an Instant3D drag on an intake manifold) can fail here. The error used to be caught further up and left this mesh with no triangles at all, and the screen crashed on it later (2DCAM_TEST Test 18). Now it is shown empty and counted as a failure, so the app restarts the engine and rebuilds */
      failures++; console.warn('meshing an exact shape failed:', e); globalThis.cad2dLog?.(`meshing an exact shape failed (${e?.message || e}): shown empty until the rebuild`);
      g.attributes = {}; const m = makeGeom([], []); for (const k of Object.keys(m.attributes)) g.setAttribute(k, m.attributes[k]); }
    meshesMade.ms += performance.now() - t0;
  };
  if (globalThis.__eagerMesh) realize(); /* tests: the old way, to compare */
  else Object.defineProperty(g, 'attributes', { configurable: true, enumerable: true, get() { realize(); return g.attributes; }, set(v) { Object.defineProperty(g, 'attributes', { value: v, writable: true, configurable: true, enumerable: true }); } });
}
/** How many exact meshes were asked for and how many were really made (performance plan 1.3.6). */
export const meshesMade = { asked: 0, made: 0, ms: 0 };
/** Has this shape's mesh been made yet? */
export const isMeshed = (g) => !Object.getOwnPropertyDescriptor(g, 'attributes')?.get;
/* an exact shape's box is always its exact solid's (the same whether the screen has meshed it yet or not, so a rebuild comes out the same);
   whether it is empty is asked of the solid only while it has no mesh (both agree, and the mesh is quicker once made) */
const boxes = new WeakMap(); exactAnswers.box = (g) => { const B = brepOf(g); if (!B) return null; let b = boxes.get(B); if (!b) { try { b = boxExact(B); } catch { return null; } boxes.set(B, b); } return b.clone(); };
exactAnswers.empty = (g) => { const B = !isMeshed(g) && brepOf(g); if (!B) return null; try { return Math.abs(volumeOf(B)) < 1e-9; } catch { return null; } };
/**
 * A triangle of no area is left out of a mesh. At a cone's tip such a triangle can still have three different corners in one line: the triangle beside its
 * long side then met two short sides, and the mesh counted as open there (a chamfer cutter's tip on a 25 cm rail, 2026-12-23). So that neighbour is split at the
 * middle corner instead. p: the corners' numbers, f: a name per corner, flat: the triangles left out ([a, b, c]). The native engine does the same (join_flat).
 */
function joinFlat(p, f, flat) {
  const key = (q) => `${Math.round(q[0] * 1e6) + 0},${Math.round(q[1] * 1e6) + 0},${Math.round(q[2] * 1e6) + 0}`; let todo = []; const on = new Set();
  for (const T of flat) { const k = T.map(key); if (k[0] === k[1] || k[1] === k[2] || k[2] === k[0]) continue; const d = [0, 1, 2].map((i) => Math.hypot(...[0, 1, 2].map((j) => T[i][j] - T[(i + 1) % 3][j]))); const i = d.indexOf(Math.max(...d)); /* the long side goes from corner i to the next, the middle corner is the third */
    todo.push({ m: T[(i + 2) % 3], long: `${k[(i + 1) % 3]}|${k[i]}` }); for (const x of k) on.add(x); }
  if (!todo.length) return; const at = new Map(); const corner = (t, c) => [p[9 * t + 3 * c], p[9 * t + 3 * c + 1], p[9 * t + 3 * c + 2]];
  const note = (t) => { const k = [0, 1, 2].map((c) => key(corner(t, c))); for (let c = 0; c < 3; c++) if (on.has(k[c]) && on.has(k[(c + 1) % 3])) at.set(`${k[c]}|${k[(c + 1) % 3]}`, [t, c]); };
  for (let t = 0; t < p.length / 9; t++) note(t);
  for (let more = true; more && todo.length;) { more = false; todo = todo.filter(({ m, long }) => { const h = at.get(long); if (!h) return true; const [t, c] = h, B = corner(t, (c + 1) % 3), C = corner(t, (c + 2) % 3), n = p.length / 9; at.delete(long); const e = (c + 1) % 3;
    for (let j = 0; j < 3; j++) p[9 * t + 3 * e + j] = m[j]; p.push(...m, ...B, ...C); f.push(f[3 * t], f[3 * t], f[3 * t]); note(t); note(n); more = true; return false; }); }
}
function meshInto(g, shape, faces, coarse, k = 1, ids = COARSE_IDS) {
  const pts = meshFine(shape, coarse, faces, k, ids);
  const p = [], f = [], flat = [];
  for (const { face, id } of faces) {
    const loc = new oc.TopLoc_Location(); const h = oc.BRep_Tool.Triangulation(face, loc, 0); const T = h && (h.NbTriangles ? h : h.get && h.get()); if (!T) continue;
    const tr = loc.Transformation(); const rev = face.Orientation() === oc.TopAbs_Orientation.TopAbs_REVERSED; const nodes = [];
    for (let i = 1; i <= T.NbNodes(); i++) { const q = T.Node(i).Transformed(tr); nodes[i] = [q.X(), q.Y(), q.Z()]; }
    for (let i = 1; i <= T.NbTriangles(); i++) { const t = T.Triangle(i); let a = t.Value(1), b = t.Value(2), c = t.Value(3); if (rev) [b, c] = [c, b]; const A = nodes[a], Bq = nodes[b], C = nodes[c];
      const ux = Bq[0] - A[0], uy = Bq[1] - A[1], uz = Bq[2] - A[2], vx = C[0] - A[0], vy = C[1] - A[1], vz = C[2] - A[2]; const cx = uy * vz - uz * vy, cy = uz * vx - ux * vz, cz = ux * vy - uy * vx; if (cx * cx + cy * cy + cz * cz < 1e-20) { flat.push([A, Bq, C]); continue; } /* a sliver at a pole */
      p.push(...A, ...Bq, ...C); f.push(id, id, id); }
  }
  if (flat.length) joinFlat(p, f, flat);
  const m = makeGeom(p, f); for (const k of Object.keys(m.attributes)) g.setAttribute(k, m.attributes[k]); orient(g);
}

/** Image Quality (performance plan 4.4): the factor for a part's setting, 0 (coarsest) to 8 (finest), 4 standard: deflection and angles x4 to x1/4. */
export const imageQualityFactor = (q) => { const n = Number.isFinite(+q) ? Math.max(0, Math.min(8, Math.round(+q))) : 4; return 2 ** ((4 - n) / 2); };
/**
 * The screen copy of exact body mesh `g` at Image Quality factor `k` (performance plan 4.4): position and faceId, or null when
 * `k` is standard or `g` has no exact solid. Display only: `g` itself (what the build, picking's faces and edges, CAM, STL
 * and every measure use) is left as it is. In the browser engine the solid's own triangles are cleared before and after,
 * so it is meshed at k from scratch and later checks mesh it again at the standard fineness; the native engine meshes a copy.
 */
export function displayMesh(g, k) {
  if (!(k > 0) || k === 1) return null; const B = brepOf(g); if (!B) return null; void g.attributes; /* the standard mesh made first, as it would be */ const coarse = COARSE.has(g);
  if (isNat(B)) { const coarseIds = coarseIdsOf(B); const m = B.eng.dispMesh(B.nid, k, coarse, coarseIds); const f = new Float32Array(m.ids.length * 3); for (let i = 0; i < m.ids.length; i++) f[3 * i] = f[3 * i + 1] = f[3 * i + 2] = m.ids[i]; const h = makeGeom(m.pos, f); orient(h); return h; }
  const h = new THREE.BufferGeometry(); oc.BRepTools.Clean(B.shape, true); try { meshInto(h, B.shape, B.faces, coarse, k, new Set(coarseIdsOf(B))); } finally { oc.BRepTools.Clean(B.shape, true); } return h;
}

// ---------------- drawing views: hidden line removal ----------------
const DEG = 180 / Math.PI;
/** One projected edge (on the z = 0 plane of the view) → a 2D curve: a true line, circle or arc where it is one, else a polyline. */
function curve2(e) {
  const a = new oc.BRepAdaptor_Curve(e); const t0 = a.FirstParameter(), t1 = a.LastParameter(); const ty = a.GetType();
  const at = (t) => { const q = a.Value(t); return [q.X(), q.Y()]; };
  const kind = (k) => ty === oc.GeomAbs_CurveType[k];
  if (kind('GeomAbs_Line')) return { type: 'line', a: at(t0), b: at(t1) };
  if (kind('GeomAbs_Circle')) {
    const C = a.Circle(); const o = C.Location(); const c = [o.X(), o.Y()]; const r = C.Radius();
    if (Math.abs(t1 - t0 - 2 * Math.PI) < 1e-9) return { type: 'circle', c, r };
    const A = at(t0), M = at((t0 + t1) / 2), B = at(t1); const ang = (p) => Math.atan2(p[1] - c[1], p[0] - c[0]) * DEG;
    let a0 = ang(A), a1 = ang(B); const am = ang(M); const inside = (x, lo, hi) => { const s = (((x - lo) % 360) + 360) % 360; return s <= (((hi - lo) % 360) + 360) % 360; };
    if (!inside(am, a0, a1)) [a0, a1] = [a1, a0]; // arcs are counter-clockwise from a0 to a1
    return { type: 'arc', c, r, a0, a1 };
  }
  const n = Math.max(8, Math.min(96, Math.ceil(Math.abs(t1 - t0) * 24))); const pts = []; for (let i = 0; i <= n; i++) pts.push(at(t0 + ((t1 - t0) * i) / n));
  let L = 0; for (let i = 1; i < pts.length; i++) L += Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
  if (L < 1e-7) return null; // an edge seen end on
  const closed = Math.hypot(pts[0][0] - pts.at(-1)[0], pts[0][1] - pts.at(-1)[1]) < 1e-7; if (closed) pts.pop();
  return { type: 'poly', pts, closed };
}
/** The exact solids seen along a view: n points from the model towards the viewer, x is the view's right. Returns
 *  { visible, hidden, tangent }: 2D curves in the view's own frame (u along x, v along n × x), hidden lines removed by
 *  OpenCascade. Visible: sharp edges and the outlines of round faces; tangent: the visible smooth edges between faces. */
export function projectExact(Bs, n, x) {
  const nat = Bs.filter(isNat).length; /* native solids are projected in their engine (plan 3.4 step 1); a view only reads the solids, so browser solids are projected here even while parts build natively */
  if (nat) { if (nat < Bs.length || Bs.some((B) => B.eng !== Bs[0].eng)) notNative('projectExact on solids from two engines'); return natSend(Bs[0].eng, 'run', { fn: 'projectExact', ids: Bs.map((B) => B.nid), args: [Array.from(n), Array.from(x)] }).value; }
  const algo = new oc.HLRBRep_Algo(); for (const B of Bs) algo.Add(B.shape, 0); // the bodies hide each other too
  const ax = new oc.gp_Ax2(new oc.gp_Pnt(0, 0, 0), new oc.gp_Dir(n[0], n[1], n[2]), new oc.gp_Dir(x[0], x[1], x[2]));
  algo.Projector(new oc.HLRAlgo_Projector(ax)); algo.Update(); algo.Hide();
  const H = new oc.HLRBRep_HLRToShape(algo); const out = { visible: [], hidden: [], tangent: [] };
  const take = (c, list) => { if (!c || c.IsNull()) return; each(c, oc.TopAbs_ShapeEnum.TopAbs_EDGE, (s) => { try { const k = curve2(oc.TopoDS.Edge(s)); if (k) list.push(k); } catch { /* a degenerate edge */ } }); };
  for (const k of ['VCompound', 'OutLineVCompound']) take(H[k](), out.visible); take(H.Rg1LineVCompound(), out.tangent);
  for (const k of ['HCompound', 'OutLineHCompound']) take(H[k](), out.hidden);
  for (const o of [H, algo]) { try { o.delete(); } catch { /* ignore */ } }
  return out;
}

/* the calls that do not go through benched() */
turnEnd = freeing(turnEnd); booleanExactRun = freeing(booleanExactRun); shellRecutRun = freeing(shellRecutRun); exactFilletPicksRun = freeing(exactFilletPicksRun); meshExactRun = freeing(meshExactRun); meshInto = freeing(meshInto);
commonSolid = freeing(commonSolid); exactMeasures = freeing(exactMeasures); carefulMeasures = freeing(carefulMeasures); saveSolid = freeing(saveSolid); loadSolid = freeing(loadSolid); stepWrite = freeing(stepWrite); stepRead = freeing(stepRead); projectExact = freeing(projectExact);
