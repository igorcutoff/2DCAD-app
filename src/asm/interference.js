// Interference Detection: which components of an assembly occupy the same space.
//
// Exact way (the engine on): each pair of exact solids, moved to where its component sits, is intersected by the engine,
// and the shared material is measured exactly. Faces that only touch (a pin in a hole of the same size, a part resting on
// another) share no volume, so they are not reported. With Help > Build in Background ticked this runs in the worker
// (worker/build-worker.js `interfere`), which builds the parts itself; otherwise here.
//
// Mesh way (no exact solid, or the engine failed on that pair): a mesh boolean on faces that merely touch gives slivers
// rather than an empty result. So the first body of each pair is first shrunk by a small clearance: contact then leaves a
// real gap, and whatever still overlaps is a true interference. The clearance follows the tessellation (the chord of a
// round face can stand off by that much), so interferences shallower than it are not reported, and the volume shown is
// low (on an intake manifold's thin walls, two copies 5 mm apart: 122,931 mm³ against the exact 160,134).
import * as THREE from 'three';
import { csg, boxesOverlap, signedVolume, offsetSolid, cleanup } from '../geom/mesh.js';
import { kernel, kernelSuspect, brepOf, transformExact, commonSolid } from '../geom/kernel.js';

const MIN_VOLUME = 1e-3; /* mm³: less is contact, not interference */
const poseMatrix = (T) => new THREE.Matrix4().compose(new THREE.Vector3(...T.p), new THREE.Quaternion(...T.q), new THREE.Vector3(1, 1, 1));

function area(g) {
  const P = g.attributes.position.array; let s = 0; const ab = new THREE.Vector3(), ac = new THREE.Vector3();
  for (let i = 0; i < P.length; i += 9) { ab.set(P[i + 3] - P[i], P[i + 4] - P[i + 1], P[i + 5] - P[i + 2]); ac.set(P[i + 6] - P[i], P[i + 7] - P[i + 1], P[i + 8] - P[i + 2]); s += ab.cross(ac).length() / 2; }
  return s;
}

/** The pairs of shown bodies to check: different components whose boxes overlap. ids: only pairs with one of these component uids (empty = all). */
export function interferencePairs(doc, ctx, ids = []) {
  const shown = ctx.bodies.filter((b) => !b.hidden); const use = ids.length ? shown.filter((b) => ids.includes(b.compUid)) : shown; const seen = new Set(); const out = [];
  for (const a of use) for (const b of shown) {
    if (a.compUid === b.compUid) continue; const k = [a.id, b.id].sort().join('|'); if (seen.has(k)) continue; seen.add(k); if (!boxesOverlap(a.geom, b.geom)) continue;
    const size = Math.min(doc.partData(doc.comp(a.compUid).part).size, doc.partData(doc.comp(b.compUid).part).size);
    out.push({ a, b, names: `${doc.label(doc.comp(a.compUid))}, ${doc.label(doc.comp(b.compUid))}`, clearance: Math.max(0.02, size * 0.002) });
  }
  return out;
}

/** The mesh way for one pair: { volume, geom } or null. */
function meshPair(P) {
  let g; try { g = csg(cleanup(offsetSolid(P.a.geom, () => -P.clearance)), P.b.geom, 'intersect'); } catch (e) { console.warn(e); return null; }
  const volume = Math.abs(signedVolume(g)); if (!(volume > MIN_VOLUME)) return null;
  if ((2 * volume) / Math.max(area(g), 1e-9) < P.clearance / 4) return null; // a leftover skin, not a solid overlap
  return { volume, geom: g };
}

/** Exact solids moved into place, kept per call (a body in several pairs is moved once). `solidOf(key)` gives the exact solid in the part's own place, or null. */
export function exactPlacer(solidOf) {
  const moved = new Map();
  return (key, m) => { const k = key + '|' + m.join(','); if (!moved.has(k)) { const X = solidOf(key); moved.set(k, X ? transformExact(X, new THREE.Matrix4().fromArray(m), (id) => id) : null); } return moved.get(k); };
}

/** The exact way for two placed solids: { volume, geom } (geom null when they share less than MIN_VOLUME), or undefined when the engine failed. */
export function exactPair(XA, XB) {
  const r = commonSolid(XA, XB); if (r === undefined) return undefined;
  return r && r.volume > MIN_VOLUME ? r : { volume: 0, geom: null };
}

/** What the worker needs for a pair: each side's part (assembly part key), body index (among the part's shown bodies) and placement. */
const side = (doc, b) => ({ part: doc.comp(b.compUid).part, body: b.bodyIndex, m: poseMatrix(doc.comp(b.compUid).T).toArray() });

/* `lines`: the shared volume is meshed as one face (kernel.js commonSolid; the mesh way too), so it has no edges to draw, and
   working them out on the page (viewport.js setPreview) took 0.33 s on an intake manifold for nothing. `disp`: its shaded copy, when the worker made it. */
const NO_LINES = new Float32Array(0);
const result = (P, r, exact) => (r && r.geom ? { a: P.a.compUid, b: P.b.compUid, names: P.names, volume: r.volume, geom: r.geom, exact, lines: NO_LINES, disp: r.disp || null } : null);

/** Here: exact where both bodies have exact solids and the engine is trusted, the mesh way otherwise. */
function onPage(doc, pairs) {
  const ok = kernel() && !kernelSuspect();
  const place = exactPlacer((key) => { const [part, k] = key.split('#'); return brepOf(doc.partData(part).bodies[+k].geom) || null; });
  return pairs.map((P) => {
    if (ok) { try { const A = side(doc, P.a), B = side(doc, P.b); const XA = place(A.part + '#' + A.body, A.m), XB = XA && place(B.part + '#' + B.body, B.m); if (XA && XB) { const r = exactPair(XA, XB); if (r !== undefined) return result(P, r, true); } } catch (e) { console.warn('exact interference', e); } }
    return result(P, meshPair(P), false);
  });
}

/** ids: limit to these component uids (empty = all shown components). Returns [{a, b, names, volume, geom, exact}]. */
export function findInterferences(doc, ctx, ids = []) { return onPage(doc, interferencePairs(doc, ctx, ids)).filter(Boolean); }

/** The same, the exact work done in the build worker (doc/buildworker.js interfere). Parts whose build depends on the
 *  assembly's other parts (references to them) are done here, and so is any pair the worker could not do; the values the assembly's formulas set go with the part. */
export async function findInterferencesInWorker(doc, ctx, ids, worker) {
  const pairs = interferencePairs(doc, ctx, ids); const res = new Array(pairs.length).fill(undefined); /* undefined: not done yet; null: none */
  const sent = []; pairs.forEach((P, i) => { if (doc.workerCanBuild(doc.comp(P.a.compUid).part) && doc.workerCanBuild(doc.comp(P.b.compUid).part)) sent.push(i); });
  const parts = {}; const list = sent.map((i) => { const A = side(doc, pairs[i].a), B = side(doc, pairs[i].b); for (const k of [A.part, B.part]) parts[k] ??= doc.workerJSON(k); /* with the values the assembly sets in it */ return { a: A, b: B }; });
  let got = []; if (list.length) { try { got = await worker.interfere(doc, parts, list, Object.fromEntries(Object.keys(parts).map((k) => [k, doc.solidsOf?.(k)?.S]))); } catch (e) { console.warn('build worker:', e); got = []; } }
  sent.forEach((i, j) => { const r = got[j]; if (r && !r.err) res[i] = result(pairs[i], r, true); else if (r?.err) console.warn('exact interference (worker):', r.err); });
  const rest = []; res.forEach((r, i) => { if (r === undefined) rest.push(i); });
  const here = onPage(doc, rest.map((i) => pairs[i])); rest.forEach((i, j) => { res[i] = here[j]; });
  return res.filter(Boolean);
}
