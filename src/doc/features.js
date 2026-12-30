// Feature definitions: PropertyManager schema + deterministic build functions.
import * as THREE from 'three';
import { Frame, v2, rad, polyArea, TAU } from '../util/math.js';
import { b64 } from '../io/step.js';
import { edgeCurves } from '../io/dxf.js';
import { projector, arcEnds } from '../sketch/ops.js';
import { Sketch, catmullRom } from '../sketch/sketch.js';
import { computeRegions, regionAt, computeChains } from '../sketch/regions.js';
import { edgeFrames,
  extrudeRegions, revolveRegions, sweepRegions, loftSections, csg, isEmpty, transformGeom, remapFaces, FACE, faceFeature, topology,
  signedVolume, openEdgeCount, offsetSolid, shellSolid, draftFaces, edgeBlendTool, setbacksOnBody, edgeConvex, cornerCentre, cornerCutter, absorbSpecks, rayMesh, castAll, polyOffset2D, bboxOf, mergeGeoms, MB, orient, makeGeom, pathFrames, cleanup, planeOutlineLoops,
} from '../geom/mesh.js';
import { profileCutters, outlineCutters, ringCutter } from './profile-chamfer.js';
import { STL_FEATURES, placed, about, boxAll, rotation } from './stlfeatures.js';
import { THREAD_SIZES, pitchesOf, threadSpec, sizeForDiameter } from './threads.js';
import { kernel, brepOf, loadSolid, circlesOf, meshExact, boxExact, exactFilletPicks, prismExact, isValidExact, threadExact, knurlExact, THREAD_FUZZY, extrudeExact, revolveExact, sweepExact, loftExact, booleanExact, turnEnd, edgeBetween, filletExact, chamferExact, transformExact, shellExact, shellRecut, expectFailure, volumeOf, commonMesh, kernelSuspect, carefulMeasures, loosenessOf, touchesItself } from '../geom/kernel.js';

/** More features on the exact kernel (Mirror/Pattern copies, text, Up To Surface into the part, flat Up To Next). On by default; `globalThis.__exactMore = false` turns them off. They first needed 1.4 GB per rebuild on a large part (more than the iPad gives the kernel, and the part vanished): face naming after a join measured every old face, unfreed; now it measures only nearby faces, frees what it uses, and the app restarts the kernel past 600 MB. */
export const exactMore = () => { if (globalThis.__exactMore != null) return globalThis.__exactMore === true; try { return globalThis.localStorage?.getItem('2dcadcam.exactOff') !== '1'; } catch { return true; } }; /* on unless Help > Exact Mirror and Text turns it off: the mesh fallback fills holes and leaves spikes on parts such as a customer's handle */
const END1 = ['Blind', 'Through All', 'Up To Next', 'Up To Surface', 'Offset From Surface', 'Up To Body', 'Mid Plane'];
const END2 = ['Blind', 'Through All', 'Up To Next', 'Up To Surface', 'Offset From Surface', 'Up To Body'];
const CUT1 = ['Blind', 'Through All', 'Through All - Both', 'Up To Next', 'Up To Surface', 'Offset From Surface', 'Up To Body', 'Mid Plane'];

// ---------------- helpers ----------------
/** The lines of a 3D sketch joined end to end into chains, in drawing order where they connect: [{ pts: [Vector3], closed }]. Lines that share no end are separate chains (a Sweep must not bridge them, 3D Sketch test). */
export function chains3d(segs) {
  const V = (p) => new THREE.Vector3(...p); const same = (a, b) => a.distanceTo(b) < 1e-6; const left = []; for (const g of segs) { const a = V(g[0]), b = V(g[1]); if (same(a, b) || left.some(([c, d]) => (same(a, c) && same(b, d)) || (same(a, d) && same(b, c)))) continue; left.push([a, b]); } /* a line drawn twice (files before 0.244) counts once */ const out = [];
  while (left.length) { const pts = [...left.shift()]; let grew = true;
    while (grew) { grew = false; for (let i = 0; i < left.length; i++) { const [a, b] = left[i]; const end = pts[pts.length - 1], st = pts[0];
      if (same(a, end)) pts.push(b); else if (same(b, end)) pts.push(a); else if (same(b, st)) pts.unshift(a); else if (same(a, st)) pts.unshift(b); else continue; left.splice(i, 1); grew = true; break; } }
    const closed = pts.length > 3 && same(pts[0], pts[pts.length - 1]); if (closed) pts.pop(); out.push({ pts, closed }); }
  return out;
}
function sketchOf(ctx, ref) { const S = ref && ctx.sketches.get(ref.id); if (!S) throw new Error('Select a sketch'); if (S.is3d) throw new Error('A 2D sketch is required'); return S; }
/** A revolve turns every facet of its profile into a ring of facets, so it divides arcs twice as finely as an extrude (2.5 degrees instead of 5) and turns in steps as fine. */
export const REVOLVE_FINE = 2;
export function profileFaces(ctx, sketchRef, contours, seg = 1) {
  const S = sketchOf(ctx, sketchRef); const R = computeRegions(S.sk, undefined, seg);
  let faces;
  if (contours && contours.length) { faces = []; for (const c of contours) { const f = regionAt(R, c.q); if (f && !faces.includes(f)) faces.push(f); } }
  else faces = R.faces.filter((f) => f.filled);
  return { S, R, faces };
}
const STRAIGHT = { sk: { get: () => null } }; /* a stand-in sketch for profiles made of straight lines only (the kernel looks up arcs in the sketch) */
function synthFace(loops) { // loops: [{pts, ent}] outer first
  return { loopData: loops.map((l) => ({ pts: l.pts, ents: l.pts.map(() => l.ent ?? 1), twins: l.pts.map(() => null) })), outer: loops[0].pts, holes: loops.slice(1).map((l) => l.pts) };
}
function ccw(pts) { return polyArea(pts) < 0 ? pts.slice().reverse() : pts; }
function cw(pts) { return polyArea(pts) > 0 ? pts.slice().reverse() : pts; }
/** thin bands: a,b are left offsets (a<b) applied to CCW loops / open chains */
function thinFaces(S, faces, p) {
  const t1 = p.thinT1, t2 = p.thinT2 ?? p.thinT1; let a, b;
  if (p.thinType === 'Mid-Plane') { a = -t1 / 2; b = t1 / 2; } else if (p.thinType === 'Two-Direction') { a = -t1; b = t2; } else { a = p.thinRev ? 0 : -t1; b = p.thinRev ? t1 : 0; }
  const out = [];
  if (faces.length) {
    for (const f of faces) for (const L of f.loopData) {
      const pts = ccw(L.pts); const A = polyOffset2D(pts, a, true), B = polyOffset2D(pts, b, true);
      out.push(synthFace([{ pts: ccw(A), ent: L.ents[0] }, { pts: cw(B), ent: L.ents[0] }]));
    }
    return out;
  }
  for (const c of computeChains(S.sk)) {
    if (c.closed) { const pts = ccw(c.pts); out.push(synthFace([{ pts: ccw(polyOffset2D(pts, a, true)), ent: c.ents[0] }, { pts: cw(polyOffset2D(pts, b, true)), ent: c.ents[0] }])); continue; }
    const A = polyOffset2D(c.pts, a, false), B = polyOffset2D(c.pts, b, false);
    out.push(synthFace([{ pts: ccw([...A, ...B.reverse()]), ent: c.ents[0] }]));
  }
  if (!out.length) throw new Error('The sketch has no usable contours');
  return out;
}
function meshesOf(ctx, bodies) { return (bodies || ctx.bodies).map((b) => rayMesh(b.geom)); }

/** depth along dir for an end condition; returns {z, fn} where fn(p2) gives per-point depth (or null) */
/**
 * Up To Next (as in SOLIDWORKS): the nearest face, flat or curved, that intercepts the entire profile. Rays are cast from
 * profile vertices and interior samples; the feature ends on that face's plane.
 */
function nextSurfaceEnd(ctx, fr, dir, faces, z0, isCut) {
  const samples = [];
  const inPoly = (q, P) => { let c = false; for (let i = 0, j = P.length - 1; i < P.length; j = i++) if ((P[i][1] > q[1]) !== (P[j][1] > q[1]) && q[0] < ((P[j][0] - P[i][0]) * (q[1] - P[i][1])) / (P[j][1] - P[i][1]) + P[i][0]) c = !c; return c; };
  for (const F of faces) {
    const loops = [F.outer, ...(F.holes || [])]; for (const L of loops) for (let i = 0; i < L.length; i += Math.max(1, Math.floor(L.length / 24))) samples.push(L[i]);
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity; for (const q of F.outer) { x0 = Math.min(x0, q[0]); y0 = Math.min(y0, q[1]); x1 = Math.max(x1, q[0]); y1 = Math.max(y1, q[1]); }
    const n = 7; for (let i = 0; i <= n; i++) for (let j = 0; j <= n; j++) { const q = [x0 + ((x1 - x0) * (i + 0.5)) / (n + 1), y0 + ((y1 - y0) * (j + 0.5)) / (n + 1)]; if (inPoly(q, F.outer) && !(F.holes || []).some((h) => inPoly(q, h))) samples.push(q); }
  }
  const bodies = ctx.bodies; if (!bodies.length || !samples.length) return null;
  const meshes = meshesOf(ctx, bodies); const topos = bodies.map((b) => ctx.topo(b));
  const rays = []; // per sample: [{ d, plane }]
  for (const q of samples) {
    const P = fr.to3(q).addScaledVector(dir, z0 + 1e-4); const hits = castAll(meshes, P, dir); if (!hits.length) continue;
    rays.push(hits.map((h) => { const bi = meshes.indexOf(h.object); const fid = h.object.geometry.attributes.faceId.array[h.face.a]; const F = topos[bi]?.faces.get(fid); return { d: h.distance, F, here: h.distance < SKIN && !brepOf(bodies[bi]?.geom) && F?.planar && F.normal.dot(dir) * (isCut ? -1 : 1) > 0.99 }; }).filter((x) => x.F && !x.here)); /* here: an uneven STL face the sketch lies on is not the next one */ if (!rays[rays.length - 1].length) rays.pop();
  }
  if (!rays.length) return null;
  const cands = []; for (const R of rays) for (const h of R) cands.push(h);
  cands.sort((a, b) => a.d - b.d);
  const same = (A, B) => A === B || (A.planar && B.planar && A.normal.dot(B.normal) > 0.999999 && Math.abs(A.normal.dot(B.point) - A.normal.dot(A.point)) < 1e-5);
  for (const c of cands) {
    if (!rays.every((R) => R.some((h) => same(h.F, c.F)))) continue;
    if (!c.F.planar) { // a curved face (the wall of a hole, say) that the whole profile meets: each point ends where its own line meets that face
      const F = c.F, d0 = c.d;
      if (isCut) { // a cut only has to reach the face everywhere: past it is the empty side, so cut flat to its deepest point, as long as that stays short of the material beyond
        // each line from the profile: if it starts in material (an odd count of crossings ahead), the cut must reach its first crossing and stop before the next; if it starts in a hole already open there, it must stop before its first one
        let deep = 0, stop = Infinity; for (const R of rays) { const D = []; for (const h of R) if (!D.length || h.d > D[D.length - 1] + 1e-6) D.push(h.d); if (D.length % 2) { deep = Math.max(deep, D[0]); if (D.length > 1) stop = Math.min(stop, D[1]); } else stop = Math.min(stop, D[0]); }
        const z = deep + Math.min(0.02, (stop - deep) / 2); if (deep > 0 && z < stop) return { z: z + 1e-4 };
      }
      return { fn: (q) => { const P = fr.to3(q).addScaledVector(dir, z0 + 1e-4); const h = castAll(meshes, P, dir).find((x) => { const bi = meshes.indexOf(x.object); return topos[bi]?.faces.get(x.object.geometry.attributes.faceId.array[x.face.a]) === F; }); return (h ? h.distance : d0) + z0 + 1e-4; } };
    }
    const pl = Frame.fromPointNormal(c.F.point, c.F.normal); const den = pl.n.dot(dir); if (Math.abs(den) < 1e-9) continue;
    if (exactMore() && Math.abs(Math.abs(pl.n.dot(fr.n)) - 1) < (ctx.bodies.every((b) => brepOf(b.geom)) ? 1e-9 : 1e-6)) { let z = pl.o.clone().sub(fr.o).dot(pl.n) / den - z0; if (isCut && c.F.normal.dot(dir) > 0) z += 1e-3; if (Math.abs(z) > 1e-6) return { z }; } /* a flat face parallel to the sketch is one depth: built on the exact kernel. A cut that ends on a face where the material ends goes a hair past it: ending exactly on it left a skin of no thickness over the hole */
    return { fn: (q) => pl.o.clone().sub(fr.to3(q)).dot(pl.n) / den };
  }
  return null;
}
function endDepth(ctx, S, dir, kind, d, ref, off, z0, bodyRef, faces, isCut) {
  const fr = S.frame; const big = ctx.bigSize();
  switch (kind) {
    case 'Blind': case 'Mid Plane': return { z: d };
    case 'Through All': case 'Through All - Both': { // just past the far side of the bodies (SOLIDWORKS previews it ending there)
      const b = new THREE.Box3(); for (const bd of ctx.bodies) b.union(bboxOf(bd.geom)); if (b.isEmpty()) return { z: d || 10, zBack: d || 10 };
      let ahead = -Infinity, behind = -Infinity; const o = fr.o;
      for (let i = 0; i < 8; i++) { const c = new THREE.Vector3(i & 1 ? b.max.x : b.min.x, i & 2 ? b.max.y : b.min.y, i & 4 ? b.max.z : b.min.z); const t = c.sub(o).dot(dir) - z0; ahead = Math.max(ahead, t); behind = Math.max(behind, -t); }
      const pad = Math.max(0.5, b.getSize(new THREE.Vector3()).length() * 0.005);
      return { z: Math.max(ahead, 0) + pad, zBack: Math.max(behind, 0) + pad }; }
    case 'Up To Vertex': { const p = ctx.resolvePoint(ref); if (!p) throw new Error('Select a vertex'); const z = p.clone().sub(fr.o).dot(dir); if (z <= 1e-6) throw new Error('The vertex lies behind the sketch plane'); return { z }; }
    case 'Up To Surface': case 'Offset From Surface': {
      if (!ref) throw new Error('Select a face or plane');
      const o = kind === 'Offset From Surface' ? off || 0 : 0;
      let planeFr = null; if (ref.t === 'plane') planeFr = ctx.resolvePlane(ref); else { const R = ctx.faceRef(ref); if (!R) throw new Error('Missing face'); if (R.face.planar) planeFr = Frame.fromPointNormal(R.face.point, R.face.normal); else { const m = [rayMesh(R.body.geom)]; return { fn: (q) => { const P = fr.to3(q).addScaledVector(dir, z0); const h = castAll(m, P, dir).find((x) => x.object.geometry.attributes.faceId.array[x.face.a] === R.face.id) || castAll(m, P, dir)[0]; return h ? h.distance + z0 - o : z0 + 1; } }; } }
      const den = planeFr.n.dot(dir); if (Math.abs(den) < 1e-9) throw new Error('The surface is parallel to the extrusion direction');
      if (Math.abs(Math.abs(planeFr.n.dot(fr.n)) - 1) < 1e-9) { const z = planeFr.o.clone().sub(fr.o).dot(planeFr.n) / den - o - z0; if (z > 1e-6 || (exactMore() && z < -1e-6)) return { z }; } /* behind the sketch plane too (when exactMore): a boss or cut into the part, up to its far face */ /* a flat face or plane parallel to the sketch is one depth for the whole profile: built as a blind extrude, on the exact kernel, so later joins merge flush faces */
      return { fn: (q) => { const P = fr.to3(q); return planeFr.o.clone().sub(P).dot(planeFr.n) / den - o; } };
    }
    case 'Up To Next': if (faces) { const nx = nextSurfaceEnd(ctx, fr, dir, faces, z0, isCut); if (nx) return nx; } // fall through: per-point first hit
    // eslint-disable-next-line no-fallthrough
    case 'Up To Body': {
      let bodies = ctx.bodies; if (kind === 'Up To Body') { const b = ctx.bodies.find((x) => x.id === bodyRef?.id) || ctx.bodies[0]; if (!b) throw new Error('Select a body'); bodies = [b]; }
      if (!bodies.length) throw new Error('There is no geometry to extrude up to');
      const m = meshesOf(ctx, bodies); let maxD = 0;
      if (kind === 'Up To Next' && faces?.length && !faces.some((F) => F.outer.some((q) => castAll(m, fr.to3(q).addScaledVector(dir, z0 + 1e-4), dir).length))) throw new Error('Up To Next: there is nothing ahead of the sketch in this direction. Click Reverse Direction.'); /* as in SOLIDWORKS; it used to cut nothing, quietly, and the part lost its exact faces */
      const fn = (q) => { const P = fr.to3(q).addScaledVector(dir, z0 + 1e-4); const h = castAll(m, P, dir); if (!h.length) return null; const hit = kind === 'Up To Next' ? h[0] : h[0]; maxD = Math.max(maxD, hit.distance); return hit.distance + z0; };
      return { fn: (q) => { const r = fn(q); return r == null ? (maxD || d || 10) + z0 : r; } };
    }
    default: return { z: d };
  }
}

/** A profile converted from a model face is only a fit of that face's facets. Where a region's loops all match
 *  outline loops of the model in the sketch plane, use the model's own points, so the new walls continue the
 *  old ones exactly (no slivers or seams at the joint, and the boolean stays cheap). */
function snapToModel(ctx, S, faces) {
  if (!ctx.bodies.length) return faces; const mloops = []; for (const b of ctx.bodies) mloops.push(...planeOutlineLoops(b.geom, S.frame)); if (!mloops.length) return faces;
  const segD = (q, a, b) => { const d = v2.sub(b, a); const L2 = v2.dot(d, d); const t = L2 > 0 ? Math.max(0, Math.min(1, v2.dot(v2.sub(q, a), d) / L2)) : 0; return v2.dist(q, v2.add(a, v2.mul(d, t))); };
  const toPoly = (q, P) => { let m = Infinity; for (let i = 0; i < P.length; i++) { const x = segD(q, P[i], P[(i + 1) % P.length]); if (x < m) m = x; } return m; };
  const box = (P) => { let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity; for (const [x, y] of P) { x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y); } return [x0, y0, x1, y1]; };
  const mb = mloops.map(box); const TOL = 0.1; // sampling of large arcs vs the model's facets
  const match = (P) => { const b = box(P); for (let i = 0; i < mloops.length; i++) { const c = mb[i]; if ([0, 1, 2, 3].some((k) => Math.abs(c[k] - b[k]) > TOL)) continue; const M = mloops[i];
    if (P.every((q) => toPoly(q, M) < TOL) && M.every((q) => toPoly(q, P) < TOL)) return M; } return null; };
  const set = new Set(faces);
  return faces.map((f) => {
    if (!f.loopData || f.loopData.some((L) => L.twins.some((t) => t && set.has(t)))) return f;
    const ms = f.loopData.map((L) => match(L.pts)); if (ms.some((m) => !m)) return f;
    const loopData = f.loopData.map((L, i) => { let M = ms[i]; if ((polyArea(M) > 0) !== (polyArea(L.pts) > 0)) M = M.slice().reverse();
      const ents = M.map((q, k) => { const r = M[(k + 1) % M.length]; const mid = [(q[0] + r[0]) / 2, (q[1] + r[1]) / 2]; let best = 0, bd = Infinity; for (let j = 0; j < L.pts.length; j++) { const x = segD(mid, L.pts[j], L.pts[(j + 1) % L.pts.length]); if (x < bd) { bd = x; best = j; } } return L.ents[best]; });
      return { pts: M, ents, twins: M.map(() => null) }; });
    return { ...f, loopData, outer: loopData[0].pts, holes: loopData.slice(1).map((l) => l.pts) };
  });
}
/** Exact bodies: a profile arc or circle with the same centre as one of the part's round edges and a radius within SNAP of it takes that edge's
 *  exact centre and radius (its points move out or in to it, and so do the ends of the lines that meet it). A sketch arc drawn a hair inside the
 *  part's edge (14.999 for 15) left slivers and seams along that edge after a cut. */
const SNAP = 0.02;
function snapArcsToModel(ctx, S, faces) {
  const fr = S.frame; const circles = []; for (const b of ctx.bodies) { const X = brepOf(b.geom); if (X) for (const C of circlesOf(X)) if (Math.abs(Math.abs(C.n.dot(fr.n)) - 1) < 1e-9) circles.push({ c: fr.to2(C.c.clone().addScaledVector(fr.n, -fr.dist(C.c))), r: C.r }); }
  if (!circles.length) return faces; const sk = S.sk;
  const target = new Map(); // sketch entity -> the edge circle it snaps to
  const fit = (id) => { if (target.has(id)) return target.get(id); const e = sk.get(id); let t = null;
    if (e && !e.construction && (e.type === 'arc' || e.type === 'circle')) { const c = sk.xy(e.c); const r = e.type === 'arc' ? sk.arcInfo(e).r : e.r;
      for (const C of circles) { const dc = Math.hypot(C.c[0] - c[0], C.c[1] - c[1]), dr = Math.abs(C.r - r); if (dc < SNAP && dr < SNAP && (dc > 1e-9 || dr > 1e-9) && (!t || dc + dr < t.d)) t = { c0: c, c: C.c, r: C.r, d: dc + dr }; } }
    target.set(id, t); return t; };
  let any = false;
  const out = faces.map((f) => {
    if (!f.loopData) return f;
    const loopData = f.loopData.map((L) => { const n = L.pts.length; const pts = L.pts.map((q) => [q[0], q[1]]); let moved = false;
      for (let i = 0; i < n; i++) { const t = fit(L.ents[i]); if (!t) continue; for (const k of [i, (i + 1) % n]) { const q = L.pts[k]; const a = Math.atan2(q[1] - t.c0[1], q[0] - t.c0[0]); pts[k] = [t.c[0] + t.r * Math.cos(a), t.c[1] + t.r * Math.sin(a)]; } moved = true; }
      if (moved) any = true; return moved ? { ...L, pts } : L; });
    return any ? { ...f, loopData, outer: loopData[0].pts, holes: loopData.slice(1).map((l) => l.pts) } : f;
  });
  if (!any) return faces;
  globalThis.cad2dLog?.(`profile arcs snapped to the part's edges: ${[...target.entries()].filter(([, t]) => t).map(([id, t]) => `#${id} r ${t.r.toFixed(4)}`).join(', ')}`);
  return out;
}
/** A mesh body's flat face is flat only to the last digits of its points (an STL keeps about seven), so a cut that starts or ends on it stopped a
 *  few millionths of a millimetre short in places and left a skin of no thickness; a boss there left a gap as thin. How far the extrude has to go
 *  past `z` (along dir, from the sketch plane's origin) to be clear of such a face: 0 when there is none. `side` -1 the start, 1 the end. */
const SKIN = 0.05;
function pastMeshFace(ctx, fr, dir, faces, z, side, isCut, hit) {
  const lean = dir.dot(fr.n); if (Math.abs(Math.abs(lean) - 1) > 1e-9) return 0;
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity; for (const F of faces) for (const [x, y] of F.outer) { x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y); }
  const want = isCut ? side : -side; let far = -1; const A = new THREE.Vector3(), Bv = new THREE.Vector3(), C = new THREE.Vector3(), N = new THREE.Vector3(), E = new THREE.Vector3();
  for (const b of ctx.bodies) {
    if (brepOf(b.geom)) continue; const P = b.geom.attributes.position.array; let mine = false;
    for (let i = 0; i < P.length; i += 9) {
      A.fromArray(P, i).sub(fr.o); const a = A.dot(dir) - z; if (Math.abs(a) > SKIN) continue; Bv.fromArray(P, i + 3).sub(fr.o); const c = Bv.dot(dir) - z; if (Math.abs(c) > SKIN) continue; C.fromArray(P, i + 6).sub(fr.o); const e = C.dot(dir) - z; if (Math.abs(e) > SKIN) continue;
      const u = [A.dot(fr.x), Bv.dot(fr.x), C.dot(fr.x)], v = [A.dot(fr.y), Bv.dot(fr.y), C.dot(fr.y)]; if (Math.max(...u) < x0 || Math.min(...u) > x1 || Math.max(...v) < y0 || Math.min(...v) > y1) continue;
      N.subVectors(Bv, A).cross(E.subVectors(C, A)).normalize(); if (N.dot(dir) * want < 0.99) continue;
      far = Math.max(far, a * side, c * side, e * side, 0); mine = true;
    }
    if (mine) hit.add(b.id);
  }
  return far < 0 ? 0 : far + 1e-3;
}
function extrudeTool(ctx, f, isCut) {
  const p = f.p; let { S, faces } = profileFaces(ctx, p.sketch, p.contours);
  const fr = S.frame.clone();
  const allExact = kernel() && ctx.bodies.length && ctx.bodies.every((b) => brepOf(b.geom));
  if (!p.thin && faces.length && !allExact) faces = snapToModel(ctx, S, faces); /* only for mesh bodies: on exact bodies the model's facets in place of the sketch's arcs made the cut fail (nothing cut, the part's faces lost) */
  let retry = []; /* the sketch as drawn, tried when the exact boolean with the snapped profile fails: an arc lying exactly on the part's round wall sometimes made the iPad's cut come out wrong, and the mesh it then fell back to drew the wall as many thin faces */
  if (!p.thin && faces.length && allExact) { const orig = faces; faces = snapArcsToModel(ctx, S, faces); if (faces !== orig) retry = [orig]; }
  if (p.thin) faces = thinFaces(S, faces, p); else if (!faces.length) throw new Error('The sketch must contain a closed contour (or use Thin Feature)');
  let base0 = 0; // From: how far the start lies from the sketch plane, along its normal
  if (p.from === 'Offset') base0 = (p.fromRev ? -1 : 1) * (p.fromOffset || 0);
  if (p.from === 'Vertex' && p.fromRef) { const v = ctx.resolvePoint(p.fromRef); if (v) base0 = v.clone().sub(fr.o).dot(fr.n); }
  if (p.from === 'Surface/Face/Plane' && p.fromRef) { const pf = ctx.resolvePlane(p.fromRef); if (pf) base0 = pf.o.clone().sub(fr.o).dot(pf.n) / pf.n.dot(fr.n); }
  let n = fr.n.clone(); if (isCut) n.negate(); if (p.dirRef) { const d = ctx.resolveDir(p.dirRef); if (d) { n = d.clone(); if (n.dot(fr.n) < 0 !== !!isCut) n.negate(); } }
  const d1 = p.rev1 ? n.clone().negate() : n.clone();
  const mk = (dir, kind, d, ref, off, draft, draftOut, bodyRef, mid) => {
    /* the start (From) is a place along the sketch plane's normal, the same for both directions and for a cut or a reversed one: along this direction it is that far divided by how much the direction leans to the normal */
    const along = dir.dot(fr.n); const base = Math.abs(along) > 1e-9 ? base0 / along : base0;
    const E = endDepth(ctx, S, dir, kind, d, ref, off, base, bodyRef, faces, isCut);
    const z0 = base + (mid ? -d / 2 : 0) * 1; const opts = { frame: fr, faces, dir, uid: f.uid, draft: draft ? (draftOut ? 1 : -1) * rad(draft) : 0, cornerEnts: new Set(S.sk.entities().filter((e) => e.type === 'text').map((e) => e.id)) };
    if (mid) { opts.z0 = base - d / 2; opts.z1 = base + d / 2; }
    else if (E.fn) { opts.z0 = base; opts.endFn = E.fn; }
    else { opts.z0 = base; opts.z1 = base + E.z; if (kind === 'Through All - Both') opts.z0 = base - (E.zBack ?? E.z); }
    if (!E.fn && Math.abs(opts.z1 - opts.z0) < 1e-6) throw new Error('Depth must be greater than zero');
    return opts;
  };
  const e1 = p.end1 || 'Blind';
  const O = [mk(d1, e1, p.d1, p.ref1, p.off1, p.draft1 ? p.draftA1 : 0, p.draftOut1, p.body1, e1 === 'Mid Plane')];
  if (p.dir2 && e1 !== 'Mid Plane' && e1 !== 'Through All - Both') O.push(mk(d1.clone().negate(), p.end2 || 'Blind', p.d2, p.ref2, p.off2, p.draft2 ? p.draftA2 : 0, p.draftOut2, p.body2, false));
  const plain = O.map((o) => ({ ...o })), hit = new Set();
  if (!allExact && (isCut || p.merge !== false)) for (const o of O) { o.z0 -= pastMeshFace(ctx, fr, o.dir, faces, o.z0, -1, isCut, hit); if (!o.endFn) o.z1 += pastMeshFace(ctx, fr, o.dir, faces, o.z1, 1, isCut, hit); }
  const make = (O) => {
  /* both directions straight from the sketch plane (no draft, no end on a surface): one solid from end to end, its far start face named as Direction 2's end. Joining two halves at the sketch plane went wrong on the iPad (one half drawn as a cone) */
  if (O.length === 2 && Math.abs(base0) < 1e-9 && O.every((o) => !o.endFn && !o.draft)) O.splice(0, 2, { ...O[0], z0: -O[1].z1, both: true });
  /* the exact kernel, where it covers the case: no draft, thin wall, end on a surface, or cut outside the profile yet */
  if (kernel() && !p.thin && !(isCut && p.flipSide) && O.every((o) => !o.endFn && !o.draft && (exactMore() || !o.cornerEnts.size))) { /* text too (when exactMore): engraving a word on the mesh turned the whole part into a mesh, and every join and cut after it left slivers */
    const build = (fc) => { const parts = O.map((o, i) => extrudeExact({ S, frame: fr, faces: fc, dir: o.dir, z0: o.z0, z1: o.z1, uid: f.uid, caps: o.both ? [3, 2] : i ? [4, 3] : [1, 2], smooth: !!p.smooth })); return parts.length > 1 ? booleanExact(parts[0], parts[1], 'union') : parts[0]; };
    try { const g = meshExact(build(faces)); if (retry.length) g.userData.retryExact = retry.map((fc) => () => build(fc)); return g; }
    catch (e) { console.warn(`${f.name}: exact extrude failed, using the mesh`, e); }
  }
  const geoms = []; geoms.push(extrudeRegions(O[0])); if (O[0].both) remapFaces(geoms[0], (x) => (x % 4096 === 1 ? FACE(f.uid, 3) : x));
  if (O[1]) { const g2 = extrudeRegions(O[1]); remapFaces(g2, (x) => (x % 4096 === 2 ? FACE(f.uid, 3) : x % 4096 === 1 ? FACE(f.uid, 4) : x)); geoms.push(g2); }
  let tool = geoms.length > 1 ? csg(geoms[0], geoms[1], 'union') : geoms[0];
  if (isCut && p.flipSide) { // cut away the material outside the profile
    const big = ctx.bigSize(); const b = bboxOf(tool); const pad = big; const box = boxFromFrame(fr, S, pad, b, f.uid, d1, base0, tool); tool = csg(box, tool, 'subtract');
  }
  return tool;
  };
  const tool = make(O); if (isCut && hit.size && ctx.bodies.some((b) => !hit.has(b.id))) tool.userData.others = { hit, make: () => make(plain) }; /* a body that only touches there keeps its face: it is cut to the length as asked */
  return tool;
}
function boxFromFrame(fr, S, pad, b, uid, dir, base, tool) { // big prism spanning the tool's depth range
  const T = topology(tool); let zmin = Infinity, zmax = -Infinity; for (const v of T.verts) { const z = v.clone().sub(fr.o).dot(dir); zmin = Math.min(zmin, z); zmax = Math.max(zmax, z); }
  const sq = [[-pad, -pad], [pad, -pad], [pad, pad], [-pad, pad]];
  return extrudeRegions({ frame: fr, faces: [synthFace([{ pts: sq, ent: 4000 }])], dir, z0: zmin + 1e-4 * 0, z1: zmax, uid });
}

/** Open sketch chains are ends-on-the-axis profiles: the axis closes them, as in SOLIDWORKS. */
const onAxisLine = (q, A, B, tol = 1e-3) => { const L = v2.dist(A, B) || 1; return Math.abs(v2.cross(v2.sub(B, A), v2.sub(q, A))) / L < tol; };
/** The construction line to revolve about: the only one, or the one an open profile's ends lie on. */
export function autoRevolveAxis(sketch) {
  const sk = sketch.sk; const lines = sk.entities().filter((e) => e.type === 'line' && e.construction && !e.edgeRef); if (!lines.length) return null; if (lines.length === 1) return lines[0];
  const ends = computeChains(sk).filter((c) => !c.closed).flatMap((c) => [c.pts[0], c.pts[c.pts.length - 1]]); let best = null, score = 0;
  for (const l of lines) { const a = sk.xy(l.p1), b = sk.xy(l.p2); const n = ends.filter((q) => onAxisLine(q, a, b)).length; if (n > score) { score = n; best = l; } }
  return best;
}
/** Closes each open chain whose two ends lie on the axis into a profile. Each side keeps its own sketch entity, so it keeps its own face. */
function closedOnAxis(S, A, B, axisEnt) {
  const sk = S.sk; const out = []; let stray = false;
  const entAt = (c, m) => { let best = c.ents[0], d = Infinity; for (const id of c.ents) { const s = sk.sample(sk.get(id)); for (let i = 1; i < s.length; i++) { const a = s[i - 1], b = s[i]; const u = v2.sub(b, a); const t = Math.max(0, Math.min(1, v2.dot(v2.sub(m, a), u) / (v2.dot(u, u) || 1))); const g = v2.dist(m, [a[0] + u[0] * t, a[1] + u[1] * t]); if (g < d) { d = g; best = id; } } } return best; };
  for (const c of computeChains(sk)) {
    if (c.closed) continue; if (!onAxisLine(c.pts[0], A, B) || !onAxisLine(c.pts[c.pts.length - 1], A, B)) { stray = true; continue; }
    const pts = ccw(c.pts); const n = pts.length; const ents = pts.map((q, i) => { const r = pts[(i + 1) % n]; return i === n - 1 || (onAxisLine(q, A, B) && onAxisLine(r, A, B)) ? axisEnt : entAt(c, [(q[0] + r[0]) / 2, (q[1] + r[1]) / 2]); });
    out.push({ loopData: [{ pts, ents, twins: pts.map(() => null) }], outer: pts, holes: [] });
  }
  return { faces: out, stray };
}
function revolveTool(ctx, f) {
  const p = f.p; let { S, faces } = profileFaces(ctx, p.sketch, p.contours, REVOLVE_FINE); const fr = S.frame; const hadFaces = faces.length > 0;
  let A, B; let axisEnt = 0; // axis in sketch coords
  let axisRef = p.axis;
  if (!axisRef) { const cl = autoRevolveAxis(S); if (cl) axisRef = { t: 'skent', id: p.sketch.id, e: cl.id }; }
  if (!axisRef) throw new Error('Select an axis of revolution');
  if (axisRef.t === 'skent' && axisRef.id === p.sketch.id) { const e = S.sk.get(axisRef.e); if (!e || e.type !== 'line') throw new Error('The axis must be a line'); A = S.sk.xy(e.p1); B = S.sk.xy(e.p2); axisEnt = e.id; }
  else { const ax = ctx.resolveAxis(axisRef); if (!ax) throw new Error('Invalid axis'); A = fr.to2(ax.p); B = fr.to2(ax.p.clone().add(ax.d)); }
  if (p.thin) faces = thinFaces(S, faces, p);
  else if (!p.contours?.length) { const C = closedOnAxis(S, A, B, axisEnt); faces = [...faces, ...C.faces]; if (!faces.length) throw new Error(C.stray ? 'The profile is open and its ends do not reach the axis. Bring both ends onto the axis, or close the profile.' : 'The sketch must contain a closed contour'); }
  else if (!hadFaces) throw new Error('The sketch must contain a closed contour');
  const a1 = rad(p.angle1 ?? 360); let a0 = 0, aE = a1;
  if (p.type1 === 'Mid-Plane') { a0 = -a1 / 2; aE = a1 / 2; }
  if (p.rev1) { a0 = -a0; aE = -aE; }
  if (p.dir2 && p.type1 !== 'Mid-Plane') a0 = (p.rev1 ? 1 : -1) * rad(p.angle2 || 0);
  if (Math.abs(aE - a0) < 1e-6) throw new Error('Angle must be greater than zero');
  if (Math.abs(aE - a0) > TAU + 1e-6) aE = a0 + Math.sign(aE - a0) * TAU;
  // profile must not cross the axis. Points within 1e-3 mm of it are on it (as onAxisLine takes them when closing a profile) and are put exactly
  // on it: the user's half circle ended 0.00014 mm either side of a short centerline the solver had left 0.001° off level, and was refused
  const AL = v2.dist(A, B) || 1, AU = v2.sub(B, A); const side = (q) => v2.cross(AU, v2.sub(q, A)) / AL;
  const snap = (q) => { const d = side(q); if (!d || Math.abs(d) >= 1e-3) return q; const t = v2.dot(v2.sub(q, A), AU) / (AL * AL); return [A[0] + AU[0] * t, A[1] + AU[1] * t]; };
  if (faces.some((fc) => fc.loopData.some((L) => L.pts.some((q) => { const d = side(q); return d && Math.abs(d) < 1e-3; })))) {
    const M = new Map(); const fresh = faces.map((fc) => { const g = { ...fc, outer: fc.outer?.map(snap), holes: fc.holes?.map((h) => h.map(snap)) }; M.set(fc, g); return g; });
    fresh.forEach((g, i) => { g.loopData = faces[i].loopData.map((L) => ({ ...L, pts: L.pts.map(snap), twins: L.twins.map((t) => M.get(t) || t) })); }); faces = fresh; /* copies: the sketch's own regions stay as they are */
  }
  let pos = false, neg = false;
  for (const fc of faces) for (const L of fc.loopData) for (const q of L.pts) { const s = side(q); if (s > 1e-9) pos = true; if (s < -1e-9) neg = true; }
  if (pos && neg) throw new Error('The profile crosses the axis of revolution');
  if (kernel() && !p.thin) { try { return meshExact(revolveExact({ S, frame: fr, faces, axisA: A, axisB: B, a0, a1: aE, uid: f.uid, smooth: !!p.smooth })); } catch (e) { console.warn(`${f.name}: exact revolve failed, using the mesh`, e); } }
  return revolveRegions({ frame: fr, faces, axisA: A, axisB: B, a0, a1: aE, uid: f.uid });
}

function pathOf(ctx, ref) { const C = ctx.resolveCurve(ref); if (!C || C.pts.length < 2) throw new Error('Select a path'); return C; }
function sweepTool(ctx, f) {
  const p = f.p; const C = pathOf(ctx, p.path); let path = C.pts;
  let faces, fr;
  if (p.profileType === 'Circular Profile') {
    const t0 = path[1].clone().sub(path[0]).normalize(); fr = Frame.fromPointNormal(path[0], t0); const r = (p.diameter || 5) / 2; const pts = []; for (let i = 0; i < 48; i++) { const a = (i / 48) * TAU; pts.push([r * Math.cos(a), r * Math.sin(a)]); }
    faces = [synthFace([{ pts, ent: 1 }])];
  } else {
    const P = profileFaces(ctx, p.profile, p.contours); fr = P.S.frame; faces = P.faces; if (!faces.length) throw new Error('The profile must be a closed contour');
    // start the path at the end nearest the profile
    const c = fr.to3(faces[0].sample); if (!C.closed && path[path.length - 1].distanceTo(c) < path[0].distanceTo(c)) path = path.slice().reverse();
    { const t = path[1].clone().sub(path[0]).normalize(); const tilt = Math.acos(Math.min(1, Math.abs(t.dot(fr.n)))) * 180 / Math.PI; if (tilt > 2 && (p.orientation || 'Follow Path') === 'Follow Path' && !(p.squareProfile !== false && kernel())) ctx.warnings.set(f.uid, `The profile is tilted ${tilt.toFixed(0)}° from square to the path, so the swept shape creases where the path bends. For a smooth sweep, draw the profile on a plane perpendicular to the path at its start.`); } /* a tilted section is swept tilted: that is how the shape is, not a fault */
  }
  /* the exact kernel, where it covers the case: a path drawn in a 2D sketch, the profile following it, no twist */
  if (kernel() && ((C.S && C.ents?.length) || C.is3d) && (p.orientation || 'Follow Path') === 'Follow Path' && !(p.twistType === 'Specify Twist Value' && p.twist)) {
    try {
      const spine = [];
      if (C.is3d) { const P3 = C.closed ? [...C.pts, C.pts[0]] : C.pts; for (let i = 1; i < P3.length; i++) spine.push({ a: P3[i - 1].clone(), b: P3[i].clone() }); } /* a 3D sketch: its straight lines, end to end */
      else { const sk = C.S.sk, to3 = (q) => C.S.frame.to3(q); let cur = C.start2;
      for (const id of C.ents) { const e = sk.get(id); const [pa, pb] = sk.endpoints(e).map((x) => sk.xy(x)); const fwd = v2.dist(pa, cur) <= v2.dist(pb, cur); const a = fwd ? pa : pb, b = fwd ? pb : pa;
        if (e.type === 'line') spine.push({ a: to3(a), b: to3(b) }); else if (e.type === 'arc') { const s = sk.sample(e); const m = s[Math.floor(s.length / 2)]; spine.push({ a: to3(a), b: to3(b), m: to3(m) }); } else throw new Error('a path with ' + e.type); cur = b; } }
      if (spine.length && spine[0].a.distanceTo(path[0]) > spine[spine.length - 1].b.distanceTo(path[0])) { spine.reverse(); for (const s of spine) [s.a, s.b] = [s.b, s.a]; } /* start at the profile, as the mesh does */
      const circle = p.profileType === 'Circular Profile' ? { c: path[0].clone(), n: path[1].clone().sub(path[0]).normalize(), r: (p.diameter || 5) / 2 } : null;
      const square = !circle && p.squareProfile !== false; const tilt = Math.acos(Math.min(1, Math.abs(spine[0].b.clone().sub(spine[0].a).normalize().dot(fr.n)))); const ext = circle ? circle.r : Math.max(0, ...faces.flatMap((F) => F.loopData.flatMap((L) => L.pts)).map((q) => fr.to3(q).distanceTo(spine[0].a)));
      const t0 = spine[0].b.clone().sub(spine[0].a).normalize(); const step = Math.max(0.05, ext * 0.05); const prof = circle ? [0, 1, 2, 3, 4, 5].map((i) => { const u = new THREE.Vector3(1, 0, 0); if (Math.abs(u.dot(circle.n)) > 0.9) u.set(0, 1, 0); u.sub(circle.n.clone().multiplyScalar(u.dot(circle.n))).normalize(); return circle.c.clone().addScaledVector(u.applyAxisAngle(circle.n, (i * Math.PI) / 3), circle.r * 0.7); }) : faces.flatMap((F) => { const L = F.loopData[0].pts; const c2 = L.reduce((s, q) => [s[0] + q[0] / L.length, s[1] + q[1] / L.length], [0, 0]); return L.filter((_, i) => i % Math.max(1, Math.floor(L.length / 12)) === 0).map((q) => fr.to3([c2[0] + (q[0] - c2[0]) * 0.7, c2[1] + (q[1] - c2[1]) * 0.7])); });
      const opensOnFace = !prof.some((q) => { const back = q.clone().addScaledVector(t0, -step); return ctx.bodies.some((B) => insideMesh(B.geom, back)); }); /* only where there is no material just behind the profile, so a groove starting in the middle of a face is not lengthened */
      const lead = f.type === 'cutSweep' && opensOnFace && !spine[0].m ? ctx.bigSize() / 200 + ext * Math.max(1, square ? Math.tan(Math.min(tilt, 1.3)) : 0) : 0; /* far enough for a path meeting its face at up to 45 degrees, or as far as the turned profile leans */ /* a cut begins a little before the path, by as far as the turned profile leans, so it opens cleanly where the path starts on a face */
      return meshExact(sweepExact({ S: circle ? null : profileFaces(ctx, p.profile, p.contours).S, frame: fr, faces, spine, uid: f.uid, circle, square, lead }));
    } catch (e) { console.warn(`${f.name}: exact sweep failed, using the mesh`, e); if (C.is3d) ctx.warnings?.set(f.uid, `The exact kernel could not sweep along this 3D sketch (${e.message}), so the result is a mesh: check for a corner that turns back on itself.`); }
  }
  // densify path for smooth sweeping
  path = densify(path, C.closed, ctx.bigSize() / 400);
  let twist = 0; if (p.twistType === 'Specify Twist Value') twist = p.twistUnit === 'Revolutions' ? (p.twist || 0) * TAU : rad(p.twist || 0); if (p.twistRev) twist = -twist;
  return sweepRegions({ frame: fr, faces, path, uid: f.uid, twist, keepNormal: p.orientation === 'Keep Normal Constant', closedPath: C.closed });
}
/** Whether a point is inside a closed mesh: an odd count of crossings along a ray. */
function insideMesh(g, p) {
  const a = g.attributes.position.array; const d = new THREE.Vector3(0.5773, 0.5774, 0.5774).normalize(); let n = 0; const e1 = new THREE.Vector3(), e2 = new THREE.Vector3(), h = new THREE.Vector3(), s = new THREE.Vector3(), q = new THREE.Vector3();
  for (let i = 0; i < a.length; i += 9) { e1.set(a[i + 3] - a[i], a[i + 4] - a[i + 1], a[i + 5] - a[i + 2]); e2.set(a[i + 6] - a[i], a[i + 7] - a[i + 1], a[i + 8] - a[i + 2]); h.crossVectors(d, e2); const det = e1.dot(h); if (Math.abs(det) < 1e-12) continue; const f = 1 / det; s.set(p.x - a[i], p.y - a[i + 1], p.z - a[i + 2]); const u = f * s.dot(h); if (u < 0 || u > 1) continue; q.crossVectors(s, e1); const v = f * d.dot(q); if (v < 0 || u + v > 1) continue; if (f * e2.dot(q) > 1e-9) n++; }
  return n % 2 === 1;
}
function densify(path, closed, maxLen) {
  const out = []; const n = path.length; const segs = closed ? n : n - 1;
  for (let i = 0; i < segs; i++) { const a = path[i], b = path[(i + 1) % n]; const k = Math.max(1, Math.ceil(a.distanceTo(b) / Math.max(maxLen, 1e-3))); for (let j = 0; j < k; j++) out.push(a.clone().lerp(b, j / k)); }
  if (!closed) out.push(path[n - 1].clone()); return out;
}

function loopOfRef(ctx, ref) { // closed 3D loop (array of Vector3) from a sketch or planar face
  if (ref.t === 'sketch') {
    const S = sketchOf(ctx, ref); const R = computeRegions(S.sk); const f = R.faces.filter((x) => x.filled).sort((a, b) => b.area - a.area)[0];
    if (!f) { const pt = S.sk.points().find((q) => q.standalone); if (pt) return { point: S.frame.to3(S.sk.xy(pt.id)), frame: S.frame }; throw new Error(`${ref.name || 'Profile'} has no closed contour`); }
    return { pts2: ccw(f.outer), frame: S.frame, loop: ccw(f.outer).map((q) => S.frame.to3(q)) };
  }
  if (ref.t === 'face') {
    const R = ctx.faceRef(ref); if (!R) throw new Error('Missing face'); const T = R.T; const es = T.edges.filter((e) => e.faces.includes(R.face.id));
    const big = es.sort((a, b) => b.length - a.length)[0]; if (!big) throw new Error('Face has no boundary');
    const frm = Frame.fromPointNormal(R.face.centroid, R.face.normal); let loop = big.pts.map((q) => q.clone());
    const p2 = loop.map((q) => frm.to2(q)); if (polyArea(p2) < 0) loop.reverse();
    return { frame: frm, loop };
  }
  throw new Error('Unsupported profile');
}
function resampleLoop3(loop, M) {
  // corner-aware resampling
  const n = loop.length; const corners = [];
  for (let i = 0; i < n; i++) { const a = loop[(i - 1 + n) % n], b = loop[i], c = loop[(i + 1) % n]; const d1 = b.clone().sub(a).normalize(), d2 = c.clone().sub(b).normalize(); if (d1.dot(d2) < Math.cos(rad(25))) corners.push(i); }
  const seg = (from, to) => { const s = [loop[from]]; let i = from; while (i !== to) { i = (i + 1) % n; s.push(loop[i]); } return s; };
  const resample = (pts, k) => { let L = 0; const acc = [0]; for (let i = 1; i < pts.length; i++) { L += pts[i].distanceTo(pts[i - 1]); acc.push(L); } const out = []; let j = 0; for (let s = 0; s < k; s++) { const t = (L * s) / k; while (j < acc.length - 2 && acc[j + 1] < t) j++; const u = (t - acc[j]) / ((acc[j + 1] - acc[j]) || 1); out.push(pts[j].clone().lerp(pts[j + 1], Math.min(1, Math.max(0, u)))); } return out; };
  if (corners.length >= 3 && corners.length <= 12) {
    const k = corners.length; const per = Math.max(2, Math.floor(M / k)); const out = [];
    for (let c = 0; c < k; c++) out.push(...resample(seg(corners[c], corners[(c + 1) % k]), per));
    return { pts: out, corners: k };
  }
  return { pts: resample([...loop, loop[0]], M), corners: 0 };
}
function loftTool(ctx, f, smooth) {
  const p = f.p; const profs = (p.profiles || []).map((r) => loopOfRef(ctx, r)); if (profs.length < 2) throw new Error('Select at least two profiles');
  /* the exact kernel, when every profile is a sketch with one closed outline (or a point): the solid stays exact, so later features stay fast and its flat faces draw clean */
  if (kernel() && !p.close && (p.profiles || []).every((r) => r.t === 'sketch')) {
    try {
      const sections = p.profiles.map((r) => { const { S, faces } = profileFaces(ctx, r); const big = faces.slice().sort((a, b) => Math.abs(polyArea(b.outer)) - Math.abs(polyArea(a.outer)))[0]; if (!big) { const pt = S.sk.points().find((q) => q.standalone); if (pt) return { point: S.frame.to3(S.sk.xy(pt.id)) }; throw new Error('no closed contour'); } if (faces.length > 1 || big.holes?.length) throw new Error('more than one outline'); return { S, region: big, frame: S.frame }; });
      return meshExact(loftExact({ sections, uid: f.uid, ruled: !(smooth || sections.length > 2) }));
    } catch (e) { console.warn(`${f.name}: exact loft failed, using the mesh`, e); }
  }
  const M = 96; let secs = profs.map((pr) => (pr.point ? { pts: null, point: pr.point, corners: -1 } : resampleLoop3(pr.loop, M)));
  const k = secs.find((s) => s.corners >= 0)?.corners; const sameCorners = secs.every((s) => s.corners === -1 || s.corners === k) && k > 0;
  if (!sameCorners) secs = profs.map((pr) => (pr.point ? { point: pr.point } : { pts: uniform(pr.loop, M) }));
  const m = secs.find((s) => s.pts).pts.length; secs = secs.map((s) => (s.pts ? s.pts : Array.from({ length: m }, () => s.point.clone())));
  // consistent orientation relative to the loft direction & aligned start points
  const cen = (s) => s.reduce((a, q) => a.add(q), new THREE.Vector3()).divideScalar(s.length);
  const axis = cen(secs[secs.length - 1]).sub(cen(secs[0])).normalize();
  secs = secs.map((s) => { const c = cen(s); let nrm = new THREE.Vector3(); for (let i = 0; i < s.length; i++) nrm.add(s[i].clone().sub(c).cross(s[(i + 1) % s.length].clone().sub(c))); return nrm.dot(axis) < 0 ? [s[0], ...s.slice(1).reverse()] : s; });
  const step = sameCorners ? m / k : 1;
  for (let i = 1; i < secs.length; i++) { const prev = secs[i - 1], cur = secs[i]; let best = 0, bd = Infinity; for (let sft = 0; sft < m; sft += step) { let d = 0; for (let j = 0; j < m; j += 4) d += prev[j].distanceTo(cur[(j + sft) % m]); if (d < bd) { bd = d; best = sft; } } secs[i] = cur.map((_, j) => cur[(j + best) % m]); }
  if (p.close && secs.length > 2) secs.push(secs[0]);
  return loftSections({ sections: secs, uid: f.uid, smooth: smooth || secs.length > 2, wallGroups: sameCorners ? k : 1 });
}
function uniform(loop, M) { let L = 0; const P = [...loop, loop[0]]; const acc = [0]; for (let i = 1; i < P.length; i++) { L += P[i].distanceTo(P[i - 1]); acc.push(L); } const out = []; let j = 0; for (let s = 0; s < M; s++) { const t = (L * s) / M; while (j < acc.length - 2 && acc[j + 1] < t) j++; const u = (t - acc[j]) / ((acc[j + 1] - acc[j]) || 1); out.push(P[j].clone().lerp(P[j + 1], u)); } return out; }

/**
 * When the exact shell fails on a body, shell it as it was before the last one, two or three cuts made on it, and cut those
 * again with walls round them (shellRecut). Returns the mesh, or null when that does not work either.
 */
/** Shell after rounds: the kernel cannot hollow a part whose spline walls were just rounded (the user's holder part with Fillet1 above Shell3: invalid at every thickness). The rounds directly above the shell are left out, the part as it was is hollowed, and the empty space inside (that part less its shell) is cut from the rounded part. The outside keeps the rounds exactly; the wall stays t thick. Where a round's radius is no bigger than t its inner side is a sharp edge anyway, so that is exact; an inside corner the rounds filled keeps a sharp corner in the cavity (exactly it would be rounded by radius + t). Returns the exact solid, or null. */
/** Faces from which a knurled part is not offered to the engine's own shell: offsetting each small knurl face and intersecting them all did not end in 14 minutes on a diamond of 9,828 (Windows 21h). The bore is made in the plain bar and cut from the knurled one, so the wall is t from the bar's face, less the grooves. */
const KNURLED = 1000;
function shellUnderRounds(ctx, f, body, X, rm, t, innerId, knurl = false) { /* knurl: only when a cut knurl is among them (KNURLED) */
  const doc = ctx.doc; let i = doc?.features.findIndex((x) => x.uid === f.uid) ?? -1; if (i < 0 && doc) i = doc.features.reduce((n, x, k) => (ctx.featBodies.has(x.uid) ? k + 1 : n), 0); /* a new Shell's panel: it is not in the tree yet, so after the last feature built */ if (i <= 0) return null; const rounds = [], later = []; let j = i - 1; /* later: with a knurl, the holes and cuts made after it, which are made in the plain bar too before it is hollowed */
  for (; j >= 0; j--) { const g = doc.features[j]; if (g.suppressed) continue; const touched = ctx.featBodies.get(g.uid) || [];
    if (['fillet', 'chamfer', 'knurl'].includes(g.type) && touched.length === 1 && touched[0] === body.id) { rounds.push(g); continue; }
    if (knurl && !rounds.some((r) => r.type === 'knurl') && (!touched.includes(body.id) || (FEATURES[g.type].kind === 'cut' && touched.length === 1)) && !['fillet', 'chamfer', 'knurl'].includes(g.type)) { later.unshift(g); continue; }
    if (!touched.length && !['fillet', 'chamfer', 'knurl'].includes(g.type)) continue; /* sketches, planes: nothing to undo */ break; }
  if (!rounds.length || (knurl && !rounds.some((g) => g.type === 'knurl'))) return null; const k = j + 1;
  const deep = Math.max(0, ...rounds.filter((g) => g.type === 'knurl').map((g) => 0.5 * (ctx.knurls.get(g.uid)?.[0]?.pitch || 0))); if (deep && t <= deep) throw new Error(`The wall must be thicker than the knurl's grooves are deep (about ${deep.toFixed(2)} mm)`);
  try {
    let base = doc.rebuild(k), bar = null; if (later.some((g) => (ctx.featBodies.get(g.uid) || []).includes(body.id))) { bar = base.bodies.find((b) => b.id === body.id); base = base.clone(); for (const g of later) FEATURES[g.type].build(base, g); if (base.errors.size) return null; } else later.length = 0;
    const before = base.bodies.find((b) => b.id === body.id); const X0 = before && brepOf(before.geom); if (!X0) return null;
    if (![...rm].every((id) => X0.faces.some((x) => x.id === id))) return null; /* the open face must be there before the rounds */
    const again = (e) => { if (!later.length) return shellBeforeCuts(ctx, f, body, X0, rm, t, innerId, k); const T = later.flatMap((g) => base.tools.get(g.uid) || []).map((x) => x.op === 'subtract' && brepOf(x.geom)); if (!T.length || !T.every(Boolean)) throw e; return shellRecut(brepOf(bar.geom), rm, t, innerId, T.reverse(), X0); };
    const into = (S0) => { if (!S0) return null; const cavity = expectFailure(() => booleanExact(X0, S0, 'subtract', 0, true)); return expectFailure(() => booleanExact(X, cavity, 'subtract', 0, true)); }; /* quick: on a holder part the failing tries cost a minute on the iPad */ /* one try each: on a holder part the kernel could not intersect the part with its own stitched shell at any tolerance, and retries cost minutes */
    let S0 = null, R = null; try { S0 = shellExact(X0, rm, t, false, innerId); } catch (e) { S0 = again(e); if (!(R = into(S0))) return null; }
    if (!R) { let bad = null; try { R = into(S0); if (later.length && !isValidExact(R)) bad = new Error('the exact shell came out invalid'); } catch (e) { if (!later.length) throw e; bad = e; } if (bad) R = into(again(bad)); } /* hollowed with its holes in place, a knurled bar's cut can come out unsound where a cross hole meets a drill point: then the bar alone is hollowed and the holes made again */
    globalThis.cad2dLog?.(`exact shell: made under ${rounds.map((g) => g.name).join(', ')} (the part hollowed without the rounds, that space cut from the rounded part)`); return R;
  } catch (e) { console.warn(`${f.name}: shell under the rounds failed`, e); return null; }
}
function shellBeforeCuts(ctx, f, body, X, rm, t, innerId, at = null) { /* at: start from this place in the tree instead of the shell's own (the rounds case below); returns the exact solid */
  const doc = ctx.doc; const i = at ?? (doc?.features.findIndex((x) => x.uid === f.uid) ?? -1) /* by uid: the panel's preview builds a copy of the feature */; if (i < 0) return null; const cuts = [];
  for (let j = i - 1; j >= 0 && cuts.length < 12 && cuts.filter((c) => !c.hole).length < 3; j--) { /* at most three plain cuts (each try can take long on a big part); drilled holes are quick */
    const g = doc.features[j]; if (g.suppressed) continue; const touched = ctx.featBodies.get(g.uid) || []; if (!touched.length) continue;
    const tl = ctx.tools.get(g.uid); const T = FEATURES[g.type]?.kind === 'cut' && tl?.length > 0 && (tl.length === 1 || g.type === 'hole') && tl.every((x) => x.op === 'subtract' && brepOf(x.geom)) && tl.map((x) => brepOf(x.geom));
    if (!T || touched.length !== 1 || touched[0] !== body.id) break; cuts.push({ j, T, hole: g.type === 'hole' });
  }
  for (let k = 1; k <= cuts.length; k++) {
    try {
      const before = doc.rebuild(cuts[k - 1].j).bodies.find((b) => b.id === body.id); const X0 = before && brepOf(before.geom); if (!X0) continue;
      if (![...rm].every((id) => X0.faces.some((x) => x.id === id))) continue; /* the open face must be there before the cuts */
      return shellRecut(X0, rm, t, innerId, cuts.slice(0, k).flatMap((c) => c.T), X);
    } catch (e) { console.warn(`${f.name}: shell before the last ${k} cut${k > 1 ? 's' : ''} failed`, e); }
  }
  return null;
}
/** A new Cut-Extrude that misses the part because its sketch sits on a plane off the part, facing it (the cut goes against the sketch's normal, away from the part): try the other side. Returns the built context with `f.p.rev1` flipped, or null with `f.p` as it was. */
/** A cut's preview: what the tool removes from each body it reaches (exact where it can be), or the tool itself. */
export function cutPreviewMeshes(bodies, tool) {
  const out = []; try { tool.computeBoundingBox(); for (const b of bodies || []) { b.geom.computeBoundingBox(); if (!b.geom.boundingBox.intersectsBox(tool.boundingBox)) continue; const A = brepOf(b.geom), T = brepOf(tool); let g = null; if (A && T && !kernelSuspect()) { /* not on a kernel that has just got a cut wrong: the mesh way below cannot hang */ try { g = commonMesh(A, T); } catch (e) { console.warn('exact cut preview', e); } } if (!g) g = csg(b.geom, tool, 'intersect'); if (g?.attributes?.position?.count) out.push({ geom: g, kind: 'cut' }); } } catch (e) { console.warn('Cut preview:', e); return [{ geom: tool, kind: 'cut' }]; }
  return out.length ? out : [{ geom: tool, kind: 'cut' }];
}
/** What a feature's panel shows while it is open: the tool shapes of a boss or cut (the result itself is shown for modifying features, or when asked). */
export function previewShapes(base, ctx, uid) { return (ctx.tools.get(uid) || []).flatMap((t) => (t.op === 'subtract' ? cutPreviewMeshes(base.bodies, t.geom) : [{ geom: t.geom, kind: 'boss' }])); }
/* ---------- the agent's trial of a feature (agent/api.js), here or in the build worker ---------- */
const bodiesVolume = (ctx) => ctx.bodies.reduce((V, b) => V + (b.hidden ? 0 : signedVolume(b.geom)), 0);
/** A cut that leaves the volume as it was removed nothing: almost always its direction points away from the part. */
const cutMissed = (base, ctx, type) => FEATURES[type].kind === 'cut' && base.bodies.length > 0 && Math.abs(bodiesVolume(base) - bodiesVolume(ctx)) <= Math.max(1e-3, 1e-9 * Math.abs(bodiesVolume(base)));
/** Said on a cut or hole that only touches the part. */
const NO_CUT = 'This cut removes no material: it only touches the part. Check its direction, depth or sketch';
const MISSED = 'The cut removed no material: it probably points away from the part. Nothing is wrong with the model, but this cut does nothing. Try edit_feature with params {rev1: true} to reverse it, or dir2: true to cut both ways.';
/** A Revolve with no axis given uses the sketch's centerline, as the app does. */
export function fillRevolveAxis(D, p) { if (!('axis' in p) || p.axis || !p.sketch) return; const S = D.rebuild(D.indexOf(p.sketch.id) + 1).sketches.get(p.sketch.id); const e = S && !S.is3d && autoRevolveAxis(S); if (e) p.axis = { t: 'skent', id: p.sketch.id, e: e.id }; }
/** Features slow to make whose panel previews a light stand-in (ctx.light). */
export const STAND_INS = new Set(['thread', 'knurl']);
/** `feat` built on a copy of `D` built up to `index`. `mayFlip`: a new Cut-Extrude that misses the part (or only touches
 *  it, with its sketch on a face) starts on the other side if that side cuts, as in the app; feat.p.rev1 says which side.
 *  Returns { error } or { ctx, ms, mesh, warning, reversed, error } (error: the feature built with an error of its own). */
export function trialFeature(D, feat, index, mayFlip) {
  let ctx = null, base = null, err = null, reversed = false; const tB = performance.now();
  try { ({ ctx, base } = D.tryStep(index, feat)); } catch (e) { err = e.message || String(e); base = D.rebuild(index); ctx = base.clone(); } /* kept, so the rebuild after adding it does not make it again */
  const before = base.bodies.map((b) => b.geom); const buildMs = D._tried?.ctx && !err ? D._tried.perf.ms : performance.now() - tB; /* Performance Evaluation: a trial build that is kept is this feature's build */
  if (!err) ctx.featBodies.set(feat.uid, ctx.bodies.filter((b) => !before.includes(b.geom)).map((b) => b.id)); /* as buildFeature does, so the trial build can be kept */
  if (mayFlip && feat.type === 'cutExtrude' && feat.p.sketch && ((err && /does not intersect the model/.test(err)) || (!err && !ctx.errors.get(feat.uid) && cutMissed(base, ctx, feat.type)))) {
    const c2 = cutOtherSide(base, feat); if (c2 && !c2.errors.get(feat.uid) && !cutMissed(base, c2, feat.type)) { ctx = c2; err = null; reversed = true; } else if (c2) feat.p.rev1 = !feat.p.rev1;
  }
  if (err) return { error: err };
  const missed = !ctx.errors.get(feat.uid) && cutMissed(base, ctx, feat.type);
  ctx.warnLoose?.(); return { ctx, ms: buildMs, mesh: !!kernel() && ctx.bodies.some((b) => !before.includes(b.geom) && !brepOf(b.geom)), warning: missed ? MISSED : ctx.warnings?.get(feat.uid) || null, reversed, error: ctx.errors.get(feat.uid) || null };
}
export function cutOtherSide(base, f) {
  if (f.type !== 'cutExtrude' || !f.p.sketch) return null; f.p.rev1 = !f.p.rev1; const ctx = base.clone();
  try { FEATURES.cutExtrude.build(ctx, f); return ctx; } catch { f.p.rev1 = !f.p.rev1; return null; }
}
function applyTool(ctx, f, tool, op, merge = true) {
  ctx.tools.set(f.uid, [{ geom: tool, op }]);
  if (op === 'union') ctx.addBoss(tool, merge !== false, f.uid, f.name); else if (!ctx.cut(tool)) ctx.warnings.set(f.uid, NO_CUT);
}

// ---------------- hole wizard data ----------------
export const HOLE_SIZES = {
  'ANSI Metric': { sizes: ['M2', 'M2.5', 'M3', 'M4', 'M5', 'M6', 'M8', 'M10', 'M12', 'M14', 'M16', 'M20', 'M24'], d: [2, 2.5, 3, 4, 5, 6, 8, 10, 12, 14, 16, 20, 24], clear: [2.4, 2.9, 3.4, 4.5, 5.5, 6.6, 9, 11, 13.5, 15.5, 17.5, 22, 26], cb: [4.4, 5.4, 6.5, 8.25, 9.75, 11, 14.5, 17.5, 20, 23, 26, 33, 40], cbd: [2, 2.5, 3.3, 4.4, 5.4, 6.5, 8.6, 10.8, 13, 15.2, 17.5, 21.5, 25.5], csk: [4.4, 5.5, 6.94, 9.18, 11.47, 13.75, 18.36, 22.94, 27.51, 32, 36.61, 45, 53.5], tap: [1.6, 2.05, 2.5, 3.3, 4.2, 5, 6.8, 8.5, 10.2, 12, 14, 17.5, 21] },
  'ANSI Inch': { sizes: ['#4', '#6', '#8', '#10', '1/4', '5/16', '3/8', '1/2', '5/8', '3/4'], d: [2.84, 3.51, 4.17, 4.83, 6.35, 7.94, 9.53, 12.7, 15.88, 19.05], clear: [3.26, 3.86, 4.5, 5.11, 6.76, 8.33, 10.32, 13.49, 16.67, 19.84], cb: [5.94, 6.73, 7.92, 8.71, 11.11, 13.49, 15.88, 20.64, 25.4, 30.16], cbd: [2.84, 3.51, 4.17, 4.83, 6.35, 7.94, 9.53, 12.7, 15.88, 19.05], csk: [5.94, 7.32, 8.68, 10.06, 13.21, 16.43, 19.81, 26.31, 32.97, 39.62], tap: [2.26, 2.71, 3.45, 3.8, 5.11, 6.53, 7.94, 10.72, 13.49, 16.67] },
  ISO: { sizes: ['M2', 'M3', 'M4', 'M5', 'M6', 'M8', 'M10', 'M12', 'M16', 'M20'], d: [2, 3, 4, 5, 6, 8, 10, 12, 16, 20], clear: [2.4, 3.4, 4.5, 5.5, 6.6, 9, 11, 13.5, 17.5, 22], cb: [4.3, 6.5, 8, 10, 11, 15, 18, 20, 26, 33], cbd: [2, 3, 4, 5, 6, 8, 10, 12, 16, 20], csk: [4.4, 6.3, 9.4, 10.4, 12.6, 17.3, 20, 24, 32, 40], tap: [1.6, 2.5, 3.3, 4.2, 5, 6.8, 8.5, 10.2, 14, 17.5] },
};
export const HOLE_TYPES = ['Counterbore', 'Countersink', 'Hole', 'Straight Tap', 'Tapered Tap', 'Legacy', 'Counterbore Slot', 'Countersink Slot', 'Slot'];
export const FIT = { 'Close': 0.95, 'Normal': 1, 'Loose': 1.08 };
/** Whether the Hole Wizard offers near and far side countersinks for this type: the plain round holes (a counterbore or countersink already shapes the near side). */
/** A Hole Wizard feature's name without its number: size and type, 'Hole' added only where the type does not say Hole or Slot. */
export const holeBase = (p) => `${p.size} ${p.holeType}${/Hole|Slot/.test(p.holeType) ? '' : ' Hole'}`;
export const isSlot = (p) => /Slot/.test(p.holeType || '');
export const sideCskOK = (p) => ['Hole', 'Straight Tap', 'Tapered Tap', 'Legacy'].includes(p.holeType);
/** A side countersink's diameter: the one set, or by default a little over the thread or the hole (M6 tapped: 6.6). */
function sideCskDia(p, D, i, tab, key) { return p[key] > D ? p[key] : Math.max(D + 1, tab.d[i] * 1.1); }
/** Ticking a side countersink shows its default diameter and angle in the panel (rather than 0), to be changed from there. */
function fillSideCsk(p) {
  if (p.holeType?.includes('Tap') && p.cosmetic && p.end === 'Blind' && !(p.threadDepth > 0)) p.threadDepth = p.depth || 10; /* the thread depth shows the hole's depth (what it uses when unset), not 0 */
  if (!sideCskOK(p)) return; const tab = HOLE_SIZES[p.standard] || HOLE_SIZES['ANSI Metric']; let i = tab.sizes.indexOf(p.size); if (i < 0) i = 2; const D = holeProfile({ ...p, nearSide: false, farSide: false }, 100).D;
  for (const [on, dia, ang] of [['nearSide', 'nearDia', 'nearAngle'], ['farSide', 'farDia', 'farAngle']]) if (p[on]) { if (!(p[dia] > D)) p[dia] = +sideCskDia(p, D, i, tab, dia).toFixed(2); if (!p[ang]) p[ang] = 90; }
}
function holeProfile(p, big, farT = null) { // (r, z) polygon, z negative into the material; farT: the material's thickness at this hole, for a far side countersink
  const tab = HOLE_SIZES[p.standard] || HOLE_SIZES['ANSI Metric']; let i = tab.sizes.indexOf(p.size); if (i < 0) i = 2;
  const fit = FIT[p.fit] || 1; const tapped = p.holeType === 'Straight Tap' || p.holeType === 'Tapered Tap';
  let D = p.customDia || (tapped ? tab.tap[i] : p.holeType === 'Hole' || p.holeType === 'Legacy' || p.holeType === 'Slot' ? (p.useFastener ? tab.clear[i] * fit : (p.holeDia || tab.clear[i] * fit)) : tab.clear[i] * fit);
  const L = p.end === 'Through All' ? big : p.depth || 10; const r = D / 2; const tip = p.end === 'Through All' ? 0 : r / Math.tan(rad((p.drillAngle || 118) / 2));
  const pts = [[0, big * 0.01 + 0.5]];
  if (p.holeType.startsWith('Counterbore')) { const R = (p.cbDia || tab.cb[i] * fit) / 2, H = p.cbDepth || tab.cbd[i]; pts.push([R, 0.5], [R, -H], [r, -H]); }
  else if (p.holeType.startsWith('Countersink')) { const R = (p.cskDia || tab.csk[i]) / 2; const ang = rad((p.cskAngle || 90) / 2); const h = (R - r) / Math.tan(ang); pts.push([R + 0.5 * Math.tan(ang), 0.5], [R, 0], [r, -h]); }
  else if (p.nearSide && sideCskOK(p)) { const R = sideCskDia(p, D, i, tab, 'nearDia') / 2; const ang = rad(Math.min(170, Math.max(10, p.nearAngle || 90)) / 2); pts.push([R + 0.5 * Math.tan(ang), 0.5], [R, 0], [r, -(R - r) / Math.tan(ang)]); }
  else pts.push([r, 0.5]);
  if (p.holeType === 'Tapered Tap' && pts[pts.length - 1][1] > 0) pts.push([r, 0]); /* the taper starts at the face, not above it */
  const top = pts[pts.length - 1]; /* where the plain wall starts */
  if (p.holeType === 'Tapered Tap') { /* a pipe-thread hole narrows 1:16 on the diameter (1°47' a side) from the top face down; Through All tapers over the part's thickness */
    const T = p.end === 'Through All' ? (farT > 0 ? farT : 0) : L; const rb = Math.max(0.05, r - T / 32);
    if (T > 0) { const w = [rb, -T]; pts.push(w); if (p.end === 'Through All') pts.push([rb, -T - 0.5], [0, -T - 0.5]); else { const tb = rb / Math.tan(rad((p.drillAngle || 118) / 2)); pts.push([0, -T - tb]); } return { pts, D, wall: [top, w] }; }
  }
  if (p.farSide && sideCskOK(p) && p.end === 'Through All' && farT > 0) { /* the cone where the hole comes out, then just past the far face */
    const R = sideCskDia(p, D, i, tab, 'farDia') / 2; const ang = rad(Math.min(170, Math.max(10, p.farAngle || 90)) / 2); const h = (R - r) / Math.tan(ang);
    const w = [r, -farT + h]; pts.push(w, [R, -farT], [R + 0.5 * Math.tan(ang), -farT - 0.5], [0, -farT - 0.5]); return { pts, D, wall: [top, w] };
  }
  const w = [r, -L]; pts.push(w); if (tip > 0) pts.push([0, -L - tip]); else pts.push([0, -L]);
  return { pts, D, wall: [top, w] };
}

// ---------------- cosmetic threads ----------------
/** A cylindrical face as a thread sees it: axis, radius, inside or outside, and the two ends along the axis. */
function cylFace(R) {
  const F = R.face; if (!F?.cyl) return null; const { axis, center, r } = F.cyl; const a = axis.clone().normalize(); const T = R.T;
  let lo = Infinity, hi = -Infinity, inSum = 0;
  for (const t of F.tris) { for (let k = 0; k < 3; k++) { const v = T.verts[T.tv[t * 3 + k]]; const z = v.clone().sub(center).dot(a); lo = Math.min(lo, z); hi = Math.max(hi, z); }
    const v = T.verts[T.tv[t * 3]]; const rad = v.clone().sub(center); rad.addScaledVector(a, -rad.dot(a)); inSum += T.triN[t].dot(rad.normalize()); }
  return { a, c: center.clone(), r, lo, hi, internal: inSum < 0 };
}
/** Whether a modelled thread lies on the same round face as a cosmetic one (same axis and radius, overlapping): its cosmetic lines are then not drawn, the real groove shows instead. */
export function coveredByModelled(t, all) {
  for (const m of all) { if (!m.modelled || m === t) continue; if (Math.abs(Math.abs(m.dir.dot(t.dir)) - 1) > 1e-6 || Math.abs(m.r - t.r) > 1e-3) continue;
    const d = t.start.clone().sub(m.start); const along = d.dot(m.dir); if (d.addScaledVector(m.dir, -along).length() > 1e-3) continue;
    const t0 = along, t1 = along + t.length * t.dir.dot(m.dir); if (Math.max(t0, t1) > 1e-6 && Math.min(t0, t1) < m.length - 1e-6) return m; }
  return null;
}
const allThreadRecs = (ctx) => [...(ctx.threads?.values() || [])].flat();
/** The thread record that the viewport draws and the agent and drawings read. `start` is on the axis at the thread's start, `dir` points along the thread. */
function threadRecord(f, spec, internal, start, dir, length, r) {
  return { id: f.uid, name: f.name, internal, size: spec.size, pitch: spec.pitch, callout: spec.callout, major: spec.major, minor: internal ? spec.minorInt : spec.minorExt, tapDrill: spec.tapDrill, start, dir, length, r };
}
/** Where a thread goes on a round face: its size, inside or outside, start, direction and length, and whether each end is open (shared by Cosmetic Thread and Thread). */
function placeThread(ctx, f, p) {
  if (!p.face) throw new Error('Select the round face to thread'); const R = ctx.faceRef(p.face); if (!R) throw new Error('The threaded face is no longer there');
  const C = cylFace(R); if (!C) throw new Error('The face is not round (cylindrical): pick the round face of a hole, shaft or boss');
  const d = 2 * C.r; const what = C.internal ? 'hole' : 'shaft'; const r2 = (x) => Math.round(x * 100) / 100;
  let spec; if (p.size === 'Auto' || !p.size) { spec = sizeForDiameter(d, C.internal); if (!spec) throw new Error(`No ISO metric thread fits a Ø${r2(d)} ${what}: choose a Size`); }
  else spec = threadSpec(p.size, p.pitch === 'Coarse' || p.pitch == null ? null : p.pitch);
  const want = C.internal ? spec.tapDrill : spec.major; if (Math.abs(want - d) > Math.max(0.1, 0.05 * d)) ctx.warnings.set(f.uid, C.internal ? `The hole is Ø${r2(d)}, but ${spec.callout} is tapped from a Ø${spec.tapDrill} drill` : `The shaft is Ø${r2(d)}, but ${spec.callout} needs Ø${spec.major}`);
  return { spec, ...placeAlong(ctx, f, p, R, C, 'thread') };
}
/** Where a cosmetic marking (thread, knurl) goes along a round face: its start, direction and length, and whether each end is open. */
function placeAlong(ctx, f, p, R, C, noun) {
  const r2 = (x) => Math.round(x * 100) / 100;
  /* where it starts: at the end picked, when the pick was clearly near one end; otherwise at the open end (the mouth of a hole, the free end of a shaft), found by whether the point just past each end on the axis is in the material */
  const full = C.hi - C.lo; const m = meshesOf(ctx, [R.body]); const solidAt = (z) => { const q = C.c.clone().addScaledVector(C.a, z); return castAll(m, q, new THREE.Vector3(0.5773, 0.5774, 0.5775)).length % 2 === 1; };
  const eps = Math.max(0.05, 0.01 * full); const openLo = !solidAt(C.lo - eps), openHi = !solidAt(C.hi + eps);
  const pick = p.face.p ? new THREE.Vector3(...p.face.p).sub(C.c).dot(C.a) : (C.lo + C.hi) / 2; let fromLo;
  if (Math.min(Math.abs(pick - C.lo), Math.abs(pick - C.hi)) < 0.25 * full) fromLo = Math.abs(pick - C.lo) <= Math.abs(pick - C.hi); else fromLo = openLo || !openHi;
  if (p.rev) fromLo = !fromLo;
  let L = p.end === 'Blind' ? Number(p.length) || 0 : full; if (!(L > 0)) throw new Error(`The ${noun} length must be more than 0`);
  if (L > full + 1e-6) { const w = `The ${noun} is ${r2(L)} mm long but the face is only ${r2(full)} mm, so it stops at the end of the face`; const was = ctx.warnings.get(f.uid); ctx.warnings.set(f.uid, was ? `${was}; ${w}` : w); L = full; } /* added to an earlier warning (wrong size, pitch), not in place of it */
  const start = C.c.clone().addScaledVector(C.a, fromLo ? C.lo : C.hi); const dir = C.a.clone().multiplyScalar(fromLo ? 1 : -1);
  return { internal: C.internal, start, dir, length: L, r: C.r, body: R.body, openStart: fromLo ? openLo : openHi, openEnd: L >= full - 1e-6 && (fromLo ? openHi : openLo) };
}
/** Lines that show a cosmetic thread: a helix on the face, one turn per pitch, and the other diameter's circle at each end (dashed). */
// ---------------- knurls (DIN 82) ----------------
/** Where a knurl goes and what it is: the round face, pattern code, pitch (Auto from the diameter), band, and the record drawn and listed. */
export const KNURL_MAX_CELLS = 3000; /* a diamond knurl is cut as cells copied round and along; past this many it takes too long (and on the iPad far longer) */
function knurlPlace(ctx, f, p) {
  if (!p.face) throw new Error('Select the round face to knurl'); const R = ctx.faceRef(p.face); if (!R) throw new Error('The knurled face is no longer there');
  const C = cylFace(R); if (!C) throw new Error('The face is not round (cylindrical): pick the round face of a shaft, knob or boss');
  const code = KNURL_PATTERNS[p.pattern] || (Object.values(KNURL_PATTERNS).includes(p.pattern) ? p.pattern : null); if (!code) throw new Error(`Unknown knurl pattern ${p.pattern}`);
  const pitch = p.pitch === 'Auto' || !p.pitch ? knurlPitchFor(2 * C.r) : p.pitch === 'Custom' ? Number(p.pitchCustom) : Number(p.pitch); if (!(pitch > 0)) throw new Error(p.pitch === 'Custom' ? 'Type the custom pitch (more than 0 mm)' : 'The knurl pitch must be more than 0');
  if (p.pitch !== 'Auto' && p.pitch && !KNURL_PITCHES.includes(pitch) && pitch > 0) ctx.warnings.set(f.uid, `${pitch} mm is not a DIN 82 pitch (${KNURL_PITCHES.join(', ')})`);
  const P = placeAlong(ctx, f, p, R, C, 'knurl');
  const rec = { id: f.uid, name: f.name, code, pattern: Object.keys(KNURL_PATTERNS).find((k) => KNURL_PATTERNS[k] === code), pitch, callout: `DIN 82 - ${code} ${pitch.toFixed(1)}`, diameter: 2 * C.r, internal: C.internal, start: P.start, dir: P.dir, length: P.length, r: P.r };
  return { ...P, code, pitch, rec };
}
export const KNURL_PATTERNS = { 'Straight (RAA)': 'RAA', 'Diagonal left (RBL)': 'RBL', 'Diagonal right (RBR)': 'RBR', 'Diamond raised (RGE)': 'RGE', 'Diamond sunk (RGV)': 'RGV' };
export const KNURL_PITCHES = [0.5, 0.6, 0.8, 1, 1.2, 1.6]; /* DIN 82 pitches, mm */
/** The panel's pitch: Auto, a DIN 82 pitch, or Custom with its own box (any pitch, with a warning). A knurl given an off-list pitch (by the agent, or before Custom existed) opens as Custom with it filled in. */
function knurlPitchFields(p) {
  if (p.pitch !== 'Auto' && p.pitch !== 'Custom' && p.pitch != null && p.pitch !== '' && !KNURL_PITCHES.includes(Number(p.pitch))) { p.pitchCustom = Number(p.pitch); p.pitch = 'Custom'; }
  else if (p.pitch != null && typeof p.pitch === 'number') p.pitch = String(p.pitch); /* the list holds text: 0.8 given as a number showed Auto */
  if (p.pitchCustom == null) p.pitchCustom = 1;
  return [{ type: 'combo', key: 'pitch', label: 'Pitch', options: ['Auto', ...KNURL_PITCHES.map(String), 'Custom'] }, { type: 'num', key: 'pitchCustom', label: 'Custom pitch', unit: 'mm', when: (q) => q.pitch === 'Custom' }];
}
/** The usual pitch for a knurled diameter: finer on small parts, coarser on large ones. */
export const knurlPitchFor = (d) => (d <= 8 ? 0.5 : d <= 16 ? 0.8 : d <= 32 ? 1 : d <= 64 ? 1.2 : 1.6);
/** The lines that show a knurl on its face: the grooves (along the axis, or at 30° to it one way or both ways) and a ring at each end of the band. */
export function knurlLines(k) {
  const out = []; const a = k.dir.clone().normalize(); const x = Math.abs(a.x) < 0.9 ? new THREE.Vector3(1, 0, 0) : new THREE.Vector3(0, 1, 0); const u = x.sub(a.clone().multiplyScalar(x.dot(a))).normalize(); const v = a.clone().cross(u);
  const rF = k.r * (k.internal ? 0.995 : 1.005); const on = (ang, z) => k.start.clone().addScaledVector(a, z).addScaledVector(u, rF * Math.cos(ang)).addScaledVector(v, rF * Math.sin(ang));
  const n = Math.max(6, Math.round((TAU * k.r) / k.pitch)); const shown = Math.min(n, 180); /* a large diameter at a fine pitch: at most 180 grooves drawn each way */
  const sets = k.code === 'RAA' ? [0] : k.code === 'RBL' ? [1] : k.code === 'RBR' ? [-1] : [1, -1]; const t30 = Math.tan(Math.PI / 6);
  for (const s of sets) for (let i = 0; i < shown; i++) { const a0 = (i / shown) * TAU; const turn = (s * k.length * t30) / rF; const N = Math.max(1, Math.ceil(Math.abs(turn) / (TAU / 48))); const pts = []; for (let j = 0; j <= N; j++) { const z = (j / N) * k.length; pts.push(on(a0 + (s * z * t30) / rF, z)); } out.push({ pts }); }
  for (const z of [0, k.length]) { const ring = []; for (let i = 0; i < 64; i++) ring.push(on((i / 64) * TAU, z)); out.push({ pts: ring, closed: true }); }
  return out;
}
export function threadLines(t) {
  const out = []; const a = t.dir.clone().normalize(); const x = Math.abs(a.x) < 0.9 ? new THREE.Vector3(1, 0, 0) : new THREE.Vector3(0, 1, 0); const u = x.sub(a.clone().multiplyScalar(x.dot(a))).normalize(); const v = a.clone().cross(u);
  const on = (rr, ang, z) => t.start.clone().addScaledVector(a, z).addScaledVector(u, rr * Math.cos(ang)).addScaledVector(v, rr * Math.sin(ang));
  const rF = t.r * (t.internal ? 0.995 : 1.005); const turns = Math.max(1, t.length / t.pitch); const show = Math.min(turns, 400); const step = t.length / show; /* very fine threads: at most 400 drawn turns */
  const N = Math.ceil(show * 24); const helix = []; for (let i = 0; i <= N; i++) { const s = i / N; helix.push(on(rF, s * show * TAU, s * show * step)); } out.push({ pts: helix });
  const rO = (t.internal ? t.major : t.minor) / 2; const lift = Math.max(0.01, t.r * 0.004); /* just outside the end, so a ring lying in a flat face is not hidden by it */ for (const z of [-lift, t.length + lift]) { const ring = []; for (let i = 0; i < 64; i++) ring.push(on(rO, (i / 64) * TAU, z)); out.push({ pts: ring, closed: true, dashed: true }); }
  return out;
}

// ---------------- pattern helpers ----------------
function seedTools(ctx, p) {
  const out = []; for (const r of p.features || []) { const T = ctx.tools.get(r.id); if (!T) { const g = ctx.doc?.get?.(r.id); throw new Error(g ? (g.type === 'sketch' || g.type === 'sketch3d' ? `${g.name} is a sketch: choose the feature made from it` : ctx.errors.get(g.uid) ? `${g.name} has an error, so there is nothing of it to copy` : `${g.name} made no solid to copy`) : 'A seed feature is no longer there'); }  out.push(...T); }
  return out;
}
function applyInstances(ctx, f, mats) {
  const seeds = seedTools(ctx, f.p); const bodies = (f.p.bodies || []).map((r) => ctx.bodies.find((b) => b.id === r.id)).filter(Boolean);
  if (!seeds.length && !bodies.length) throw new Error('Select features or bodies to pattern');
  const tools = []; let inst = 0;
  for (const M of mats) {
    inst++;
    for (const s of seeds) { const g = remapFaces(transformGeom(s.geom, M), (x) => FACE(f.uid, ((x % 4096) % 256) + 256 * (inst % 16))); tools.push({ geom: g, op: s.op }); }
    for (const b of bodies) { const ids = [...new Set(b.geom.attributes.faceId.array)].sort((p, q) => p - q), per = Math.floor(4096 / mats.length), at = new Map(ids.map((x, k) => [x, k])); const own = !seeds.length && ids.length <= per; /* every face of a copied body keeps a number of its own: squeezed into 256, a plate with many holes had its front face, side faces and hole walls run together, so a face was no longer flat (Up To Surface stopped short) and a picked edge could be found on a hole */ const rename = own ? (x) => FACE(f.uid, (inst - 1) * per + at.get(x)) : (x) => FACE(f.uid, ((x % 4096) % 256) + 256 * (inst % 16)); let g = null; const X = brepOf(b.geom); if (X && kernel() && exactMore()) { try { g = meshExact(transformExact(X, M, rename)); } catch (e) { console.warn(`${f.name}: exact copy failed, using the mesh`, e); g = null; } } /* an exact body is copied exactly, so later joins and cuts on the copy stay exact (on the mesh they left slivers and shards) */ if (!g) g = remapFaces(transformGeom(b.geom, M), rename); ctx.bodies.push({ id: `${f.uid}-${inst}-${b.id}`, geom: g, name: f.name, uid: f.uid }); }
  }
  // union all boss instances first for speed; then cuts
  const boss = tools.filter((t) => t.op === 'union'), cut = tools.filter((t) => t.op === 'subtract');
  for (const t of boss) ctx.addBoss(t.geom, true, f.uid, f.name);
  for (const t of cut) { try { ctx.cut(t.geom); } catch { /* instance outside model */ } }
  ctx.tools.set(f.uid, tools);
}
function translation(v) { return new THREE.Matrix4().makeTranslation(v.x, v.y, v.z); }
function rotationAbout(p, d, a) { return new THREE.Matrix4().makeTranslation(p.x, p.y, p.z).multiply(new THREE.Matrix4().makeRotationAxis(d.clone().normalize(), a)).multiply(new THREE.Matrix4().makeTranslation(-p.x, -p.y, -p.z)); }
function reflection(fr) { const n = fr.n; const d = n.dot(fr.o); const m = new THREE.Matrix4().set(1 - 2 * n.x * n.x, -2 * n.x * n.y, -2 * n.x * n.z, 2 * d * n.x, -2 * n.x * n.y, 1 - 2 * n.y * n.y, -2 * n.y * n.z, 2 * d * n.y, -2 * n.x * n.z, -2 * n.y * n.z, 1 - 2 * n.z * n.z, 2 * d * n.z, 0, 0, 0, 1); return m; }
function seedCentroid(ctx, p) { const box = new THREE.Box3(); for (const s of seedTools(ctx, p)) box.union(bboxOf(s.geom)); for (const r of p.bodies || []) { const b = ctx.bodies.find((x) => x.id === r.id); if (b) box.union(bboxOf(b.geom)); } return box.getCenter(new THREE.Vector3()); }

const SOFT_TURN = Math.cos((15 * Math.PI) / 180);
// edges for fillet/chamfer from refs (edges, faces, features)
/** Whether the two faces of an edge run smoothly into each other all along it (within 3.6 degrees): no corner there to round or bevel. The triangles beside each piece of edge are looked up once per shape (a knurl's end has thousands of edges). */
const BESIDE = new WeakMap();
function isSeam(T, e) {
  let M = BESIDE.get(T); if (!M) { BESIDE.set(T, M = new Map()); const n = T.verts.length; for (let t = 0; t < T.tv.length; t += 3) for (let k = 0; k < 3; k++) { const a = T.tv[t + k], b = T.tv[t + (k + 1) % 3], key = a < b ? a * n + b : b * n + a; const L = M.get(key); if (L) L.push(t / 3); else M.set(key, [t / 3]); } }
  const n = T.verts.length; let seen = 0;
  for (let i = 0; i + 1 < e.ids.length; i++) { const a = e.ids[i], b = e.ids[i + 1], L = M.get(a < b ? a * n + b : b * n + a); if (!L) continue; if (L.length !== 2) return false; const [p, q] = L.map((t) => T.triN[t]); if (p.dot(q) < 0.998 * p.length() * q.length()) return false; seen++; }
  return seen > 0;
}
export function collectEdges(ctx, items, tangent) {
  const out = []; const seen = new Set();
  const push = (E) => { if (!E) return; const k = E.edge.key + '@' + E.body.id; if (seen.has(k)) return; seen.add(k); out.push(E); };
  const seams = [];
  /** Where a face runs smoothly into the next one there is no corner: a picked face or feature leaves such an edge out (a rail's flat side was refused for it), unless it has no other. */
  const add = (E) => (isSeam(E.T, E.edge) ? seams.push(E) : push(E));
  for (const [pi, r] of (items || []).entries()) {
    if (r.t === 'edge') { const E = ctx.resolveEdge(r); if (E) E.pick = pi; push(E); }
    else if (r.t === 'face') { const R = ctx.faceRef(r); if (R) for (const e of R.T.edges) if (e.faces.includes(R.face.id)) add({ edge: e, body: R.body, T: R.T, first: R.face.id }); }
    else if (r.t === 'feature') { for (const b of ctx.bodies) { const T = ctx.topo(b); for (const e of T.edges) if (faceFeature(e.faces[0]) === r.id || faceFeature(e.faces[1]) === r.id) add({ edge: e, body: b, T }); } }
  }
  /* a face that is rounded all round has no corner of its own: said so, and not carried on along its outline to some short corner far away (a cover part: a bevel of 0.18 mm³ on two 2 mm edges) */
  if (!out.length && seams.length) throw new Error('Nothing to round or bevel here: the picked face runs smoothly into the faces around it. Pick an edge with a corner');
  if (tangent) { // tangent propagation across shared vertices
    /* to the end of the outline, however many edges it has: it stopped after 20 steps each way, part of the way round a toothed pulley (83 edges) */
    for (let from = 0; from < out.length;) {
      const next = out.slice(from); from = out.length;
      for (const E of next) {
        const ends = E.edge.closed ? [] : [[E.edge.pts[0], E.edge.pts[1]], [E.edge.pts[E.edge.pts.length - 1], E.edge.pts[E.edge.pts.length - 2]]];
        for (const [v, nb] of ends) {
          const t1 = v.clone().sub(nb).normalize();
          for (const e of E.T.edges) {
            if (seen.has(e.key + '@' + E.body.id) || e.closed) continue;
            const s = e.pts[0].distanceTo(v) < 1e-4 ? [e.pts[0], e.pts[1]] : e.pts[e.pts.length - 1].distanceTo(v) < 1e-4 ? [e.pts[e.pts.length - 1], e.pts[e.pts.length - 2]] : null; if (!s) continue;
            const t2 = s[1].clone().sub(s[0]).normalize(); const d = t1.dot(t2);
            /* through a joint the part does not draw (spline walls meeting within 15 degrees, as on the user's traced outline) the edge goes on too */
            const soft = d > SOFT_TURN && E.T.edges.some((x) => x.smooth && (x.pts[0].distanceTo(v) < 1e-4 || x.pts[x.pts.length - 1].distanceTo(v) < 1e-4));
            if (d > 0.995 || soft) push({ edge: e, body: E.body, T: E.T, from: E, at: v });
          }
        }
      }
    }
  }
  return out;
}

/** Whether going from the solid A to B took (or added) about what a chamfer on these edges should, each on its own; on the exact faces or, where an imported part's loose faces make that unsure, on the triangles. */
const amountRight = (A, B, list, d1, d2) => { const w = blendAmount(list[0].T, list, 'chamfer', { d1, d2 }), want = w.out - w.in, all = w.out + w.in; if (!Number.isFinite(want)) return true; const ok = (got) => Math.abs(got - want) < 0.35 * all + 1e-3; return ok(volumeOf(A) - volumeOf(B)) || ok(volumeOf(A, 'mesh') - volumeOf(B, 'mesh')); };
/** The edges of a chamfer with two different distances, each with the face the first distance is measured on named first: the picked face, or for an edge reached along the outline
 *  the same side as the edge it was reached from. An edge names its two faces by number, so the distances changed sides from one edge of a picked face to the next (2026-12-23). */
export function sideEdges(list) {
  const first = new Map(); const side = (E) => { if (first.has(E)) return first.get(E); const [a, b] = E.edge.faces; let f = a;
    if (E.first !== undefined) f = E.first;
    else if (E.from) { const p = side(E.from), o = E.from.edge.faces.find((x) => x !== p); if (p === a || p === b) f = p; else if (o === a || o === b) f = o === a ? b : a;
      else { /* both faces are new: the side that lies the same way where the two edges meet */
        const T = E.T; if (!T.fattr) T.fattr = E.body.geom.attributes.faceId.array; const at = (e) => { const F = edgeFrames(T, e, false).frames; return F[0].p.distanceTo(E.at) < F[F.length - 1].p.distanceTo(E.at) ? F[0] : F[F.length - 1]; }; const P = at(E.from.edge), Q = at(E.edge); const u = P.f1 === p ? P.u1 : P.u2, v = P.f1 === p ? P.u2 : P.u1; const q1 = Q.f1 === a ? Q.u1 : Q.u2, q2 = Q.f1 === a ? Q.u2 : Q.u1; f = u.dot(q1) + v.dot(q2) >= u.dot(q2) + v.dot(q1) ? a : b; } }
    first.set(E, f); return f; };
  /* one after the other along the outline: a long one is no deep recursion, each edge comes after the one it was reached from */
  return list.map((E) => (side(E) === E.edge.faces[0] ? E : { ...E, edge: { ...E.edge, faces: [E.edge.faces[1], E.edge.faces[0]] } }));
}
// group selected edges into tangent-continuous chains so each chain is swept as one blend
export function chainEdges(list) {
  const left = list.filter((E) => !E.edge.closed); const chains = list.filter((E) => E.edge.closed).map((E) => [{ edge: E.edge, rev: false }]);
  const ends = (c) => { const a = c.rev ? [...c.edge.pts].reverse() : c.edge.pts; return { s: a[0], s2: a[1], e: a[a.length - 1], e2: a[a.length - 2] }; };
  const near = (a, b) => a.distanceTo(b) < 1e-4;
  while (left.length) {
    const chain = [{ edge: left.shift().edge, rev: false }];
    for (const dir of ['fwd', 'back']) for (let grew = true; grew;) {
      grew = false; const tip = dir === 'fwd' ? ends(chain[chain.length - 1]) : ends(chain[0]);
      const P = dir === 'fwd' ? tip.e : tip.s, out = dir === 'fwd' ? tip.e.clone().sub(tip.e2).normalize() : tip.s.clone().sub(tip.s2).normalize();
      for (let i = 0; i < left.length; i++) {
        const e = left[i].edge, a = e.pts[0], z = e.pts[e.pts.length - 1]; let rev = null;
        if (near(a, P)) rev = dir === 'back'; else if (near(z, P)) rev = dir !== 'back'; if (rev === null) continue;
        const c = { edge: e, rev }; const q = ends(c); const go = dir === 'fwd' ? q.s2.clone().sub(q.s).normalize() : q.e2.clone().sub(q.e).normalize();
        if (out.dot(go) < 0.995) continue;
        left.splice(i, 1); if (dir === 'fwd') chain.push(c); else chain.unshift(c); grew = true; break;
      }
    }
    if (chain.length > 1) { const A = ends(chain[0]), Z = ends(chain[chain.length - 1]); if (near(A.s, Z.e)) chain.closed = true; }
    chains.push(chain);
  }
  return chains;
}

/** A fillet never makes a part bigger: a result reaching outside the part's box (a fin) is wrong, however valid. */
/** An exact result Y inside its part X's box: the exact boxes first, which need no meshing (performance plan 1.3.6); the kernel's exact box of a
 *  rounded face can come out a little large, so when they disagree both are meshed and compared as before (gX: X's mesh when there is one). */
function exactInside(Y, X, gX) { if (insideBox(boxExact(Y), boxExact(X))) return true; const gy = meshExact(Y), gx = gX || meshExact(X); const meshBox = (g) => { g.computeBoundingBox(); return g.boundingBox.clone(); }; return insideBox(meshBox(gy), meshBox(gx)); /* the meshes' own boxes, as before 1.3.6 */ }
function insideBox(g, box) { const b = g.isBox3 ? g : bboxOf(g); const tol = 2e-3 + 1.5e-3 * box.getSize(new THREE.Vector3()).length(); /* 0.15% of the part: a right exact fillet on an R50 sphere reaches 0.10 mm past it (allowed 0.26); the user's fin was 0.275 mm on a holder part (allowed 0.10) */ return b.min.x >= box.min.x - tol && b.min.y >= box.min.y - tol && b.min.z >= box.min.z - tol && b.max.x <= box.max.x + tol && b.max.y <= box.max.y + tol && b.max.z <= box.max.z + tol; }
/** When the kernel cannot round all the edges at once, round them in steps. On the user's holder part (after Fillet2) the three inside corners of the block wall and the block's top edge failed together but worked as "the rest, then the top edge". Tried in turn: each edge after all the others, then each edge before all the others (the part before Fillet2 needed its inside corner first); a split into inside and outside edges was dropped (the mesh's inside/outside test got the spline-wall corners wrong, and one such try ran 25 s); one at a time, putting off edges that cannot go yet. Every result must stay inside the part's box. Null if nothing works. */
function filletInSteps(X, list, at, r, f, box) {
  const run = (S, b) => filletExact(S, b.map((E) => at(S, E)), r, f.uid);
  const ok = (Y) => exactInside(Y, X);
  const tryPlan = (plan, why) => { try { let Y = X; for (const b of plan) Y = run(Y, b); if (!ok(Y)) return null; globalThis.cad2dLog?.(`${f.name}: rounded in ${plan.length} steps, ${why} (all at once failed)`); return Y; } catch { return null; } };
  const inside = list.filter((E) => !edgeConvex(E.T, E.edge)), outside = list.filter((E) => edgeConvex(E.T, E.edge)); let Y = null; const t0 = Date.now(), late = () => Date.now() - t0 > 45000; /* a bound on the search: each failed try costs the kernel up to a few seconds (the iPad is several times slower than the Mac) */
  /* the odd one out is most often the edge picked last (the set worked before it was added: the user's holder part, adding edges one at a time), then the other picks newest first, then edges tangent propagation added */
  const order = [...list.filter((E) => E.pick != null).sort((a, b) => b.pick - a.pick), ...list.filter((E) => E.pick == null)];
  if (list.length > 2) for (const last of [true, false]) for (const E of order) { if (Y || late()) break; const rest = list.filter((x) => x !== E); Y = last ? tryPlan([rest, [E]], 'one edge last') : tryPlan([[E], rest], 'one edge first'); }
  /* one edge first and another last: the user's holder part Fillet2 with the block's top edge needed the inside corner first and the top edge last */
  if (list.length > 3) for (const E1 of [...inside, ...outside]) for (const E2 of order) { if (Y || late() || E1 === E2) continue; Y = tryPlan([[E1], list.filter((x) => x !== E1 && x !== E2), [E2]], 'one edge first and one last'); }
  if (Y) return Y; if (late()) { console.warn(`${f.name}: filleting in steps gave up after 45 s`); return null; }
  try { /* one at a time; an edge that cannot be added now waits for the next step */
    let S = X, pending = [...list], steps = 0;
    while (pending.length) { const batch = []; for (const E of [...pending]) { try { run(S, [...batch, E]); batch.push(E); pending = pending.filter((x) => x !== E); } catch { /* later */ } } if (!batch.length) throw new Error('an edge cannot be rounded'); S = run(S, batch); steps++; }
    if (!ok(S)) throw new Error('the result reaches outside the part'); globalThis.cad2dLog?.(`${f.name}: rounded in ${steps} steps, one at a time (all at once failed)`); return S;
  } catch (e) { console.warn(`${f.name}: filleting in steps failed too`, e); return null; }
}
/** The picked edges in groups whose fillets cannot touch: edges are in one group when they come within 2.5 fillet radii of each other (directly or through other edges of the group). */
function apartGroups(list, r) {
  const n = list.length, up = list.map((_, i) => i); const find = (i) => (up[i] === i ? i : (up[i] = find(up[i])));
  const near = (a, b) => { const lim = (2.5 * r + 1e-3) ** 2; for (const p of a.edge.pts) for (const q of b.edge.pts) if (p.distanceToSquared(q) < lim) return true; return false; };
  for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) if (find(i) !== find(j) && near(list[i], list[j])) up[find(i)] = find(j);
  const m = new Map(); list.forEach((E, i) => { const k = find(i); if (!m.has(k)) m.set(k, []); m.get(k).push(E); }); return [...m.values()];
}
/**
 * A fillet of picked edges on exact bodies, made without meshing the part (performance plan 1.3.8): the edges are found on the exact
 * solids (kernel.js exactFilletPicks) and rounded all at once. Returns false, having changed nothing, whenever the old way must decide
 * (a face or feature pick, a pick that is not one exact edge, an end where tangent chaining might go on, a body that is a mesh, a
 * fillet that fails or reaches outside its part): then blend goes on as before.
 */
function filletFast(ctx, f, params) {
  if (globalThis.__noFastFillet) return false;
  const bodies = []; for (const b of ctx.bodies) { const B = brepOf(b.geom); if (!B) return false; bodies.push({ B, key: bodies.length, b }); }
  let picks; try { picks = exactFilletPicks(bodies, f.p.items, SOFT_TURN); } catch { return false; } if (!picks || !picks.size) return false;
  if (globalThis.__checkFastFillet) { /* tests: the edges the old way would round, from the meshes */
    const old = new Map(); let same = true; try { for (const E of collectEdges(ctx, f.p.items, f.p.tangent !== false)) { const k = bodies.findIndex((x) => x.b === E.body); const B = bodies[k]?.B; const e = B && edgeBetween(B, E.edge.faces[0], E.edge.faces[1], E.edge.pts[Math.floor(E.edge.pts.length / 2)]); if (!e) { same = false; continue; } if (!old.has(k)) old.set(k, []); old.get(k).push(e); } } catch { same = false; }
      const eq = (x, y) => (x?.IsSame ? x.IsSame(y) : (x?.nedge ?? x) === (y?.nedge ?? y)); /* native edges are places among the solid's edges */
      for (const [k, es] of picks) { const o = old.get(k) || []; if (o.length !== es.length || !es.every((e, i) => eq(e, o[i]))) same = false; } if (old.size !== picks.size) same = false;
      globalThis.__checkFastFillet(same, f.name); }
  const done = [];
  for (const [k, edges] of picks) { const { B, b } = bodies[k]; try { const Y = filletExact(B, edges, params.r, f.uid); if (!exactInside(Y, B, b.geom)) return false; done.push([b, Y]); } catch { return false; } }
  for (const [b, Y] of done) ctx.replaceBody(b, meshExact(Y)); ctx.tools.set(f.uid, []); return true;
}
/** A group of edges chamfered with the exact cutters of doc/profile-chamfer.js, or null when it is not such a profile or the result is not right. */
function profileChamfer(ctx, f, X, g, grp, d1, d2, meshTools, line = false, round = false) { /* round: a fillet of radius d1 = d2 */
  const rings = round ? grp.filter((E) => E.edge.closed) : [], whole = grp; if (rings.length) grp = grp.filter((E) => !E.edge.closed);
  const T = grp[0].T; T.fattr = T.fattr || g.attributes.faceId.array; const chains = chainEdges(grp); if (!line && chains.every((c) => c.length === 1 && c[0].edge.line)) return null; /* one straight edge: the cutter below */
  let circles, made; const open = openEdgeCount(g.attributes.position.array);
  /** One set of cutters on Z, kept only when as much went as worked out apart from them, the solid is valid and the picture closed. */
  const cut = (Z, { convex, tools, want, slack = want * 0.02 + 1e-3 }) => { const op = convex ? 'subtract' : 'union', v = volumeOf(Z); let why = '';
    for (const fuzzy of [0, 1e-4]) { let R = Z; try { for (const C of tools) R = expectFailure(() => booleanExact(R, C, op, fuzzy)); } catch (e) { why = e?.message || 'a boolean failed'; continue; } let got = convex ? v - volumeOf(R) : volumeOf(R) - v; const off = () => Math.abs(got - want) > slack;
      if (off()) { try { const a = carefulMeasures(Z), b = carefulMeasures(R); if (a && b) got = Math.abs(a.volume - b.volume); } catch { /* judged as it is */ } } /* the quick measure can be 7 mm³ out on a rail with rounds on its flat end (kernel.js carefulMeasures) */
      if (off() && Z !== X) { /* where two outlines meet in a corner the one before took some of it: measured on the part as it was */ try { let Q = X; for (const C of tools) Q = expectFailure(() => booleanExact(Q, C, op, fuzzy)); got = Math.abs(volumeOf(Q) - volumeOf(X)); } catch { /* judged as it is */ } }
      if (off()) { why = `${got.toFixed(3)} mm³, about ${want.toFixed(3)} expected`; continue; } if (!isValidExact(R)) { why = 'not valid'; continue; } const gaps = openEdgeCount(meshExact(R).attributes.position.array); if (gaps > open) { why = `${gaps} gaps in the picture (${got.toFixed(3)} mm³, ${want.toFixed(3)} expected, ${tools.length} pieces)`; continue; } return R; }
    throw new Error(why); };
  /** A hole's edge in the same face: the kernel rounds it, or where it meets the outline's round it is cut too. */
  const after = (Z) => { if (!rings.length || !Z) return Z; const at = chainEdges(whole), one = (Y, E) => { const e = edgeBetween(Y, E.edge.faces[0], E.edge.faces[1], E.edge.pts[Math.floor(E.edge.pts.length / 2)]); if (!e) throw new Error('an edge was not found in the exact solid'); return e; };
    if (Z !== X) try { const Y = filletExact(Z, rings.map((E) => one(Z, E)), d1, f.uid); if (isValidExact(Y)) return Y; } catch { /* cut below */ }
    for (const E of rings) Z = cut(Z, ringCutter(T, E.edge, d1, made[at.findIndex((c) => c[0].edge === E.edge)].fid, circles)); return Z; };
  const say = (e) => globalThis.cad2dLog?.(`${f.name}: not ${round ? 'rounded' : 'cut'} as a profile of lines and arcs: ${e?.message || e}`);
  const fidOf = (ci) => made[rings.length ? chainEdges(whole).findIndex((c) => c[0].edge === chains[ci][0].edge) : ci].fid;
  try { circles = circlesOf(X); made = meshTools(); let Z = X; chains.forEach((chain, ci) => { Z = cut(Z, profileCutters(T, chain, d1, d2, fidOf(ci), circles, round)); }); return after(Z); } catch (e) { say(e); }
  /* the chains that meet in corners on one flat face, all in one go (the whole end of a rail) */
  if (chains.length < 2 || !made) return null;
  try { const count = new Map(); for (const c of chains) for (const id of new Set(c[0].edge.faces)) if (T.faces.get(id)?.planar && c.every((x) => x.edge.faces.includes(id))) count.set(id, (count.get(id) || 0) + 1);
    let left = chains.map((_, i) => i), Z = X; for (const [id] of [...count].sort((a, b) => b[1] - a[1])) { const on = left.filter((i) => chains[i].every((x) => x.edge.faces.includes(id))); if (!on.length) continue;
      /* a fillet on a face with inside and outside edges: what is added goes on first, then the outside is rounded */ const isOut = (i) => edgeConvex(T, chains[i][0].edge), sets = round ? [on.filter((i) => !isOut(i)), on.filter(isOut)].filter((L) => L.length) : [on];
      for (const L of sets) Z = cut(Z, outlineCutters(T, L.map((i) => chains[i]), id, d1, d2, L.map((i) => fidOf(i)), circles, round)); left = left.filter((i) => !on.includes(i)); }
    return left.length ? null : after(Z);
  } catch (e) { say(e); return null; }
}
function chamferItems(X, list, d1, d2, uid) { return chamferExact(X, list.map((E) => { const e = edgeBetween(X, E.edge.faces[0], E.edge.faces[1], E.edge.pts[Math.floor(E.edge.pts.length / 2)]); if (!e) throw new Error('an edge was not found in the exact solid'); return { edge: e, faceId: E.edge.faces[0], d1, d2 }; }), uid); }
/**
 * A chamfer on the end of a bar with a cut knurl is turned, as on a lathe: its outline there is thousands of short groove edges, and
 * neither the kernel nor the mesh way could bevel them one by one (refused at every distance on a diamond: Windows 22c). A cone, measured
 * from the bar's own size (its diameter before the knurl), is cut from the knurled part all round, whichever of the end's edges were picked.
 * Picked edges that are not such an end's rim (a bore's edge, when the whole end face was picked) are chamfered first, the usual way.
 * Returns the exact solid; null when no picked edge is such a rim.
 */
function chamferKnurlEnds(ctx, f, X, list, d1, d2) {
  const T = list[0].T; const ends = new Map(); const rest = [];
  for (const E of list) {
    let hit = null;
    for (const recs of ctx.knurls.values()) for (const K of recs) { if (hit || !K.modelled || K.internal) continue;
      for (const id of E.edge.faces) { const F = T.faces.get(id); if (hit || !F?.planar || faceFeature(id) === K.id) continue; const side = F.normal.dot(K.dir); if (Math.abs(side) < 1 - 1e-6) continue; const last = side > 0; /* the end's own flat face, looking away from the knurl */
        const o = K.start.clone().addScaledVector(K.dir, last ? K.length : 0); const rim = (q) => { const v = q.clone().sub(o); const z = v.dot(K.dir); const rad = v.addScaledVector(K.dir, -z).length(); return Math.abs(z) < 1e-4 && rad > K.r - 0.6 * K.pitch && rad < K.r + 0.1 * K.pitch; };
        if (E.edge.pts.every(rim)) hit = { K, last, o, id }; } }
    if (!hit) { rest.push(E); continue; } const key = hit.K.id + (hit.last ? 'b' : 'a'); if (!ends.has(key)) ends.set(key, { ...hit, onEnd: E.edge.faces[0] === hit.id }); /* d1 is measured on the edge's first face, as elsewhere */
  }
  if (!ends.size) return null; let Y = X; let ent = 0;
  if (rest.length) { try { Y = chamferItems(X, rest, d1, d2, f.uid); } catch (e) { console.warn(`${f.name}: the edges beside the knurl`, e); throw new Error("The edges beside the knurl's end could not be chamfered: try a smaller distance, or chamfer them in a separate Chamfer"); } }
  for (const { K, last, o, onEnd } of ends.values()) {
    const inn = onEnd ? d1 : d2, down = onEnd ? d2 : d1; if (!(inn < K.r - 1e-6 && down < K.length - 1e-6)) throw new Error('Failed to create chamfer: the distance is too large for the selected geometry');
    const y = K.dir.clone().multiplyScalar(last ? 1 : -1); const x = (Math.abs(y.x) < 0.9 ? new THREE.Vector3(1, 0, 0) : new THREE.Vector3(0, 1, 0)); x.addScaledVector(y, -x.dot(y)).normalize(); const fr = new Frame(o, x, y, x.clone().cross(y)); /* x out from the axis, y out of the end */
    const m = 0.2 * K.pitch; /* past the crests and past the end, along the cone's own line, so no face of the tool lies on the part's */ const P = ccw([[K.r - inn - (m * inn) / down, m], [K.r + m, -down - (m * down) / inn], [K.r + m, m]]);
    const ents = P.map((a, i) => { const b = P[(i + 1) % 3]; return ent + (Math.abs(a[0] - b[0]) > 1e-9 && Math.abs(a[1] - b[1]) > 1e-9 ? 1 : a[0] === b[0] ? 2 : 3); }); ent += 3;
    const ring = revolveExact({ S: STRAIGHT, frame: fr, faces: [{ loopData: [{ pts: P, ents, twins: P.map(() => null) }], outer: P, holes: [] }], axisA: [0, 0], axisB: [0, 1], a0: 0, a1: TAU, uid: f.uid });
    /* two tolerances: cut exactly, a sunk diamond came out a valid-looking solid whose faces did not mesh (and took 43 s); with 0.0001 mm it is right, in 5 s. So each result is measured on its triangles too */
    const mv = (Q) => signedVolume(meshExact(Q)); const V0 = mv(Y); const most = Math.PI * inn * down * (K.r + 0.05 * K.pitch) * 1.5 + 1; let Z = null, gone = 0, why = null;
    for (const [fuzzy, own] of [[1e-4, true], [1e-4], [0]]) { try { const Q = own ? turnEnd(Y, ring, { o, y, a: [K.r - inn, 0], b: [K.r, -down], fuzzy }) : expectFailure(() => booleanExact(Y, ring, 'subtract', fuzzy, true)); if (!Q) continue; /* own: only the faces near the end, on the browser engine */ gone = V0 - mv(Q); if (gone > -1e-4 * V0 && gone < most) { Z = Q; break; } why = new Error(`the volume is ${gone.toFixed(3)} mm³ off`); } catch (e) { why = e; } }
    if (!Z) { console.warn(`${f.name}: chamfer on the end of ${K.name}`, why); throw new Error(`The end of ${K.name} could not be chamfered at this distance: try a slightly different one`); }
    if (volumeOf(Y) - volumeOf(Z) < 1e-3) ctx.warnings.set(f.uid, `This chamfer cuts nothing: the crests of ${K.name} end lower than it reaches here. Use a larger distance`);
    Y = Z; globalThis.cad2dLog?.(`${f.name}: turned on the end of ${K.name}, ${gone.toFixed(3)} mm³ removed`);
  }
  return Y;
}
/** About how much a round or chamfer on these edges takes away (outside corners) or adds (inside ones), each edge on its own: { out, in } in mm³. Good to about
 *  a tenth on real parts; more where edges cross or run into each other. */
export function blendAmount(T, list, kind, params) {
  const sum = { out: 0, in: 0 };
  for (const { edge } of list) {
    const { frames, convex } = edgeFrames(T, edge, false); const Q = edge.closed ? [...frames, frames[0]] : frames; let V = 0;
    const cut = (F) => { const th = Math.acos(Math.max(-1, Math.min(1, F.u1.dot(F.u2)))); if (kind === 'chamfer') return { area: (params.d1 * params.d2 * Math.sin(th)) / 2, mid: F.p.clone().addScaledVector(F.u1, params.d1 / 3).addScaledVector(F.u2, params.d2 / 3) };
      const t = params.r / Math.tan(th / 2); return { area: params.r ** 2 * (1 / Math.tan(th / 2) - (Math.PI - th) / 2), mid: F.p.clone().addScaledVector(F.u1, t * 0.223).addScaledVector(F.u2, t * 0.223) }; };
    const C = Q.map(cut); for (let i = 1; i < C.length; i++) V += ((C[i].area + C[i - 1].area) / 2) * C[i].mid.distanceTo(C[i - 1].mid); sum[convex ? 'out' : 'in'] += V;
  }
  return sum;
}
/** A fillet or chamfer, and a warning when it leaves an outline that touches itself in single points (a flange's rim and bolt holes chamfered 1 mm with
 *  2 mm between them: Test 53). The shape is what was asked for, but SOLIDWORKS calls that face faulty; a hair smaller or larger is clean. Points the part had before are not its doing. */
function blend(ctx, f, kind, params) {
  const was = new Map(ctx.bodies.map((b) => [b, b.geom])); blendRun(ctx, f, kind, params); if (ctx.warnings.has(f.uid)) return;
  /* a round that stops where the edge carries on round a slight bend leaves its end up to 0.13 mm short of the next face: the kernel covers it with a loose corner, which was not said */
  if (kind === 'fillet') for (const [b, g] of was) { if (b.geom === g) continue; const Y = brepOf(b.geom), X = brepOf(g); if (!Y || !X) continue; try { const a = loosenessOf(Y); if (a > 0.01 && a > 2 * loosenessOf(X)) { ctx.warnings.set(f.uid, `These fillets leave a corner ${a.toFixed(2)} mm open, usually where a picked edge meets the next one at a slight bend. The part can be used, but later features there may fail. Pick the edge that carries on as well, or tick Tangent propagation.`); return; } } catch (e) { console.warn('not checked for loose corners:', e?.message || e); } }
  let at = []; for (const [b, g] of was) { if (b.geom === g) continue; const Y = brepOf(b.geom), X = brepOf(g); if (!Y || !X) continue;
    try { const P = touchesItself(Y); if (!P.length) continue; const old = touchesItself(X); at = at.concat(P.filter((p) => !old.some((q) => Math.hypot(p[0] - q[0], p[1] - q[1], p[2] - q[2]) < 1e-3))); } catch (e) { console.warn('not checked for outlines that touch:', e?.message || e); } }
  if (!at.length) return; const round = kind === 'fillet', what = round ? 'fillets' : 'chamfers', size = round ? params.r : Math.abs(params.d1 - params.d2) < 1e-9 ? params.d1 : null, n = (v) => String(+v.toFixed(3));
  ctx.warnings.set(f.uid, `These ${what} just touch each other at ${at.length === 1 ? 'one point' : `${at.length} points`} (${at.length === 1 ? '' : 'one is at '}${at[0].map(n).join(', ')}). The part is exact, but other CAD programs can report a fault there. Try a slightly smaller or larger ${round ? 'radius' : 'distance'}${size && +n(size * 0.99) < size ? `, such as ${n(size * 0.99)} mm` : ''}.`);
}
function blendRun(ctx, f, kind, params) { (ctx.blends ||= new Set()).add(f.uid); /* its faces' lines with each other are drawn (BuildCtx.topo), the preview's new fillet included */
  if (kind === 'fillet' && !(f.p.vertices || []).length && (f.p.items || []).length && f.p.items.every((r) => r.t === 'edge') && filletFast(ctx, f, params)) return;
  let edges = collectEdges(ctx, f.p.items, f.p.tangent !== false); if (kind === 'chamfer' && f.p.sides && params.d1 !== params.d2) edges = sideEdges(edges);
  if (!edges.length && !(f.p.vertices || []).length) throw new Error('Select edges, faces or features');
  const byBody = new Map(); for (const E of edges) { if (!byBody.has(E.body)) byBody.set(E.body, []); byBody.get(E.body).push(E); }
  const tools = [];
  let k = 0;
  for (const [body, list] of byBody) {
    let g = body.geom;
    /* the mesh fillet's pieces: also a quick test that the radius is too large, before the slow exact search (Test 15, T15-7: refused only after 57 s) */
    const meshTools = (list) => {
    const T = list[0].T; T.fattr = T.fattr || body.geom.attributes.faceId.array; const chains = chainEdges(list);
    /* corners where three filleted convex edges meet get a rolling-ball corner: each edge's fillet stops where the ball touches the third face too, and the corner piece fills in between */
    const corners = []; const picked = new Set(list.map((E) => E.edge));
    const endOf = (ch, which) => { if (ch.closed) return null; const c = which ? ch[ch.length - 1] : ch[0]; const P = c.edge.pts; return which ? (c.rev ? P[0] : P[P.length - 1]) : (c.rev ? P[P.length - 1] : P[0]); };
    const cornerAt = (V) => { let K = corners.find((x) => x.V.distanceTo(V) < 1e-4); if (K) return K.C ? K : null; K = { V, C: null, members: [] }; corners.push(K);
      if (kind !== 'fillet') return null; const at = T.edges.filter((e) => !e.closed && (e.pts[0].distanceTo(V) < 1e-4 || e.pts[e.pts.length - 1].distanceTo(V) < 1e-4));
      if (at.length !== 3 || !at.every((e) => picked.has(e) && edgeConvex(T, e))) return null; const faces = [...new Set(at.flatMap((e) => e.faces))]; if (faces.length !== 3 || faces.includes(-1)) return null;
      K.faces = faces; K.C = cornerCentre(T, faces, V, params.r); return K.C ? K : null; };
    const made = chains.map((ch, ci) => { const pp = kind === 'chamfer' && f.p.flip ? { ...params, d1: params.d2, d2: params.d1 } : { ...params }; pp.past = !brepOf(body.geom); const ks = [0, 1].map((w) => { const V = endOf(ch, w); return V ? cornerAt(V) : null; });
      if (ks.some(Boolean)) pp.corner = ks.map((K) => K?.C || null); const m = edgeBlendTool(T, ch, kind, pp, FACE(f.uid, 16 + (k++ % 4000))); ks.forEach((K, w) => K && K.members.push(m.endOut[w])); return m; });
    const cornerGeoms = []; for (const K of corners) { if (!K.C || K.members.length !== 3) continue; const g = cornerCutter(T, K.faces, K.V, K.C, params.r, K.members, FACE(f.uid, 16 + (k++ % 4000))); if (g) cornerGeoms.push(g); }
    if (cornerGeoms.length) made.push({ geom: cornerGeoms.length > 1 ? mergeGeoms(cornerGeoms) : cornerGeoms[0], convex: true, setbacks: [], size: params.r }); /* corners never touch each other, so one boolean takes them all */
    return made; };
    const tooBig = (made) => made.some((m) => m.oversize || !setbacksOnBody(body.geom, m.setbacks, m.size));
    const TOO_BIG = kind === 'chamfer' ? 'Failed to create chamfer: the distance is too large for the selected geometry' : 'Failed to create fillet: the radius is too large for the selected geometry';
    const X = (kind === 'fillet' || (kind === 'chamfer' && !(f.p.vertices || []).length)) && brepOf(g); /* an exact body gets an exact fillet or chamfer; if the kernel cannot make it, the mesh one below still tries */
    if (X && kind === 'chamfer' && ctx.knurls.size) { const [d1, d2] = f.p.flip ? [params.d2, params.d1] : [params.d1, params.d2]; const Y = chamferKnurlEnds(ctx, f, X, list, d1, d2); if (Y) { ctx.replaceBody(body, meshExact(Y)); continue; } }
    if (X && kind === 'chamfer') { /* the mesh chamfer cut the exact part's fine triangles: minutes each on the user's holder part (Chamfer3 211 s), and the part became a mesh */
      try { const [d1, d2] = f.p.flip ? [params.d2, params.d1] : [params.d1, params.d2];
        let Y = chamferItems(X, list, d1, d2, f.uid);
        /* where the outline has slight corners (a linear rail's end) the kernel leaves its edges 0.01 mm apart there under a loose corner: the exact cutters, whose result is measured, leave none */
        const loose = loosenessOf(Y); if (loose > 1e-3 && loose > 2 * loosenessOf(X)) { const k1 = k, Z = profileChamfer(ctx, f, X, g, list, d1, d2, () => { const L = meshTools(list); k = k1; return L; }); if (Z && loosenessOf(Z) < loose) { globalThis.cad2dLog?.(`${f.name}: cut with an exact cutter (the kernel's own chamfer left corners ${loose.toFixed(3)} mm apart)`); Y = Z; } }
        const gY = meshExact(Y); if (!exactInside(Y, X, g)) throw new Error('the exact chamfer reaches outside the part'); ctx.replaceBody(body, gY); continue;
      } catch (e) {
        /* the kernel gives up where the edge ends in a corner with small bevels and the chamfer reaches past them (imported parts: Test 46). The mesh chamfer's own cutter goes right across them: along a straight edge it is made as an exact solid and cut from the exact part. Edges far apart go one group at a time, so only the difficult ones need it */
        const k0 = k; let Y = null; const [d1, d2] = f.p.flip ? [params.d2, params.d1] : [params.d1, params.d2];
        try { const big = tooBig(meshTools(list)); k = k0; let S = X, groups = apartGroups(list, Math.max(d1, d2));
          /* the quick test looks at one edge at a time, and calls a chamfer too large where the outline turns through a round or bevel smaller than it. The exact cutters take the outline as one and their result is measured: refused only when they fail too */
          if (big) { S = profileChamfer(ctx, f, X, g, list, d1, d2, () => { const k1 = k, L = meshTools(list); k = k1; return L; }); if (!S) throw new Error(TOO_BIG); groups = []; }
          const one = (S, grp, alone) => { let Z = null; if (alone) { try { Z = chamferItems(S, grp, d1, d2, f.uid); if (!exactInside(Z, X, g) || (alone === 'measured' && !amountRight(S, Z, grp, d1, d2))) Z = null; } catch { Z = null; } }
            if (!Z) Z = profileChamfer(ctx, f, S, S === X ? g : meshExact(S), grp, d1, d2, () => { const k1 = k, L = meshTools(grp); k = k1; return L; });
            if (!Z && alone === 'measured' && S !== X && !grp.every((E) => E.edge.line)) try { /* made on the part as it was, and what it took or added is carried over (a hole beside a rim already done) */
              const Y = chamferItems(X, grp, d1, d2, f.uid), out = edgeConvex(grp[0].T, grp[0].edge); if (exactInside(Y, X, g) && amountRight(X, Y, grp, d1, d2)) { const R = expectFailure(() => (out ? booleanExact(S, booleanExact(X, Y, 'subtract'), 'subtract') : booleanExact(S, booleanExact(Y, X, 'subtract'), 'union'))); if (amountRight(S, R, grp, d1, d2) && isValidExact(R) && openEdgeCount(meshExact(R).attributes.position.array) <= openEdgeCount(g.attributes.position.array)) Z = R; } } catch { Z = null; }
            if (!Z) try { Z = S; for (const m of meshTools(grp)) { if (!m.ends) throw new Error('not a straight edge'); const C = prismExact(m.ends, m.fid), v = volumeOf(Z), op = m.convex ? 'subtract' : 'union'; const gz = Z === X ? g : meshExact(Z), want = Math.abs(signedVolume(csg(gz, m.geom, op)) - signedVolume(gz)), open = openEdgeCount(gz.attributes.position.array); let W = null; /* the same cut on the triangles tells how much must go: once the kernel gave the part back as it was, with no error; a hair of fuzziness then cuts it */
              for (const fuzzy of [0, 1e-4]) { let R = null; try { R = expectFailure(() => booleanExact(Z, C, op, fuzzy)); } catch { continue; } if (Math.abs(Math.abs(volumeOf(R) - v) - want) < want * 0.03 + 1e-3 && isValidExact(R) && openEdgeCount(meshExact(R).attributes.position.array) <= open) { W = R; break; } } /* open: where the chamfer only just touches a round wall the native engine left a sliver of no width, valid by its own check, with a gap in the picture */
              if (!W) throw new Error('the chamfer cutter changed the part by a wrong amount'); Z = W; } } catch (e5) { /* a very short straight edge between two inside corners */ Z = grp.length === 1 && grp[0].edge.line ? profileChamfer(ctx, f, S, S === X ? g : meshExact(S), grp, d1, d2, () => { const k1 = k, L = meshTools(grp); k = k1; return L; }, true) : null; if (!Z) throw e5; }
            return Z; };
          try { for (const grp of groups) S = one(S, grp, groups.length > 1); } catch (e3) {
            /* together they fail, but often each outline can be made on its own (a flange's rim and its bolt holes: Test 53): one after the other, an outline that fails is tried again after the others */
            let left = []; for (const c of chainEdges(list)) { let run = null, was = null; for (const { edge } of c) { const E = list.find((x) => x.edge === edge), out = edgeConvex(E.T, edge); if (out !== was) left.push(run = []); was = out; run.push(E); } } /* an outline that turns from an outside corner to an inside one is two */
            if (left.length < 2) throw e3; const all = left; for (let turn = 0; left.length && turn < 3; turn++) { if (turn) left = [...left, ...all.filter((c) => !left.includes(c))]; /* the ones that failed go first */ S = X; for (let went = true; left.length && went;) { went = false; const again = []; for (const grp of left) { try { S = one(S, grp, 'measured'); went = true; } catch { again.push(grp); } } left = again; } } if (left.length) throw e3; }
          if (!isValidExact(S)) throw new Error('the chamfer came out invalid'); if (!exactInside(S, X, g)) throw new Error('the exact chamfer reaches outside the part'); Y = S;
        } catch (e2) { if (e2.message === TOO_BIG) throw e2; console.warn(`${f.name}: exact chamfer failed, using the mesh`, e, e2); }
        k = k0; if (Y) { ctx.replaceBody(body, meshExact(Y)); globalThis.cad2dLog?.(`${f.name}: cut with an exact cutter (the kernel's own chamfer failed: ${e.message})`); continue; }
        ctx.warnings.set(f.uid, `These edges could not be chamfered exactly (${e.message}), so an approximate chamfer is shown: the part becomes a mesh. Try a smaller distance, or fewer edges.`);
      }
    }
    else if (X) { const at = (Y, E) => { const e = edgeBetween(Y, E.edge.faces[0], E.edge.faces[1], E.edge.pts[Math.floor(E.edge.pts.length / 2)]); if (!e) throw new Error('an edge was not found in the exact solid'); return e; };
      const box = null; /* the box check is exactInside (performance plan 1.3.6) */
      /* one group of edges: all at once, else in steps */
      const round = (S, grp, steps) => { try { const Y = filletExact(S, grp.map((E) => at(S, E)), params.r, f.uid); if (!exactInside(Y, X, g)) throw new Error('the exact fillet reaches outside the part'); return Y; } catch (e) { const Y = steps && grp.length > 1 && filletInSteps(S, grp, at, params.r, f, box); if (Y) return Y; throw e; } };
      try { ctx.replaceBody(body, meshExact(round(X, list, false))); continue; } catch (e) {
        /* the outline of a flat face, rounded with exact cutters whose result is measured: where the kernel cannot join the rounds in the corners, or an outline runs through rounds smaller than the radius (then the quick test below, which looks at one edge at a time, calls it too large) */
        { const k0 = k; let Z = null; try { Z = profileChamfer(ctx, f, X, g, list, params.r, params.r, () => meshTools(list), true, true); if (Z && !exactInside(Z, X, g)) Z = null; } catch { /* the ways below */ } if (Z) { ctx.replaceBody(body, meshExact(Z)); globalThis.cad2dLog?.(`${f.name}: rounded with exact cutters (the kernel's own fillet failed: ${e.message})`); continue; } k = k0; }
        { const k0 = k; let big = false; try { big = tooBig(meshTools(list)); } catch { /* the quick test could not tell: search on */ } k = k0; if (big) throw new Error(TOO_BIG); }
        /* edges far apart do not touch each other's fillets, so each group is rounded on its own, one after another: the user's holder part rounded either side of the block but not both sides in one go, whichever edges came first */
        const groups = apartGroups(list, params.r); let Y = null;
        if (groups.length > 1) { try { let S = X; for (const grp of groups) S = round(S, grp, true); Y = S; globalThis.cad2dLog?.(`${f.name}: rounded as ${groups.length} separate groups of edges (all at once failed)`); } catch (e2) { console.warn(`${f.name}: rounding the groups one by one failed`, e2); } }
        else Y = list.length > 1 && filletInSteps(X, list, at, params.r, f, box);
        if (Y) { ctx.replaceBody(body, meshExact(Y)); continue; }
        console.warn(`${f.name}: exact fillet failed, using the mesh`, e); ctx.warnings.set(f.uid, `These edges could not be rounded exactly together (${e.message}), so an approximate fillet is shown: the part becomes a mesh and the edges around it can come out rough. Try fewer edges, or round them in separate Fillet features.`); } } /* the panel shows this while edges are picked (the user's holder part got a rough approximate fillet without knowing) */
    const made = meshTools(list);
    if (tooBig(made)) throw new Error(TOO_BIG);
    for (const m of made.filter((m) => m.convex)) { g = csg(g, m.geom, 'subtract'); tools.push({ geom: m.geom, op: 'subtract' }); }
    for (const m of made.filter((m) => !m.convex)) { g = csg(g, m.geom, 'union'); tools.push({ geom: m.geom, op: 'union' }); }
    if (X && kind === 'chamfer') { const vol = (q) => Math.abs(signedVolume(q)); if (Math.abs(vol(g) - vol(body.geom)) < 0.02 * made.reduce((a, m) => a + vol(m.geom), 0)) throw new Error(TOO_BIG); } /* round a tight curve too wide a chamfer's cutter folds over itself and cut nothing, without a word (a guide rail's groove, Test 46) */
    if (isEmpty(g)) throw new Error('The fillet failed to produce a valid solid'); if (kind === 'fillet') absorbSpecks(g, (params.r * 0.6) ** 2);
    if (X) { /* the approximate way can go badly wrong without a word. Far more than the edges can give is refused */
      const A = blendAmount(list[0].T, list, kind, params), gone = signedVolume(body.geom) - signedVolume(g); if (Number.isFinite(A.out + A.in) && (gone > 1.6 * A.out + 0.1 * A.in + 1e-3 || -gone > 1.6 * A.in + 0.1 * A.out + 1e-3)) { globalThis.cad2dLog?.(`${f.name}: the approximate ${kind} took ${gone.toFixed(3)} mm³, about ${(A.out - A.in).toFixed(3)} expected: refused`); throw new Error(`These edges could not be ${kind === 'fillet' ? 'rounded' : 'chamfered'} at this size (the approximate ${kind} came out wrong). Try a smaller ${kind === 'fillet' ? 'radius' : 'distance'}, fewer edges, or separate ${kind === 'fillet' ? 'Fillet' : 'Chamfer'} features`); } }
    if (kind === 'fillet' && !insideBox(g, bboxOf(body.geom))) throw new Error('These edges could not be rounded together (the approximate fillet came out wrong). Try fewer edges, or round them in separate Fillet features'); /* the mesh fillet left a fin on the user's holder part */
    ctx.replaceBody(body, g);
  }
  // vertex chamfers
  for (const vr of f.p.vertices || []) {
    const v = new THREE.Vector3(...vr.p); const b = ctx.bodies.find((x) => ctx.topo(x).vertices.some((q) => q.distanceTo(v) < 1e-4)); if (!b) continue; const T = ctx.topo(b);
    const dirs = []; for (const e of T.edges) { if (e.closed) continue; if (e.pts[0].distanceTo(v) < 1e-4) dirs.push(e.pts[1].clone().sub(v).normalize()); else if (e.pts[e.pts.length - 1].distanceTo(v) < 1e-4) dirs.push(e.pts[e.pts.length - 2].clone().sub(v).normalize()); }
    if (dirs.length < 3) continue; const ds = [params.d1, params.vd2 ?? params.d1, params.vd3 ?? params.d1];
    const P = dirs.slice(0, 3).map((d, i) => v.clone().addScaledVector(d, ds[i])); const c = P[0].clone().add(P[1]).add(P[2]).divideScalar(3); const out = v.clone().sub(c).normalize();
    const apex = v.clone().addScaledVector(out, Math.max(...ds) * 0.5); const Pe = P.map((q) => q.clone().addScaledVector(q.clone().sub(c).normalize(), 1e-3));
    const mb = new MB(); const fid = FACE(f.uid, 3000 + k++); mb.tri(Pe[0], Pe[1], Pe[2], fid); mb.tri(apex, Pe[1], Pe[0], fid); mb.tri(apex, Pe[2], Pe[1], fid); mb.tri(apex, Pe[0], Pe[2], fid);
    const tool = orient(mb.geometry()); ctx.replaceBody(b, csg(b.geom, tool, 'subtract')); tools.push({ geom: tool, op: 'subtract' });
  }
  ctx.tools.set(f.uid, tools);
}

// ---------------- sketch rebuild ----------------
export function refreshConverted(ctx, sk, frame) { // converted entities follow their model edges, rebuilt like Convert Entities (also when the sketch is opened for editing: app.js editSketch)
  /* older sketches: a piece cut off a linked part edge lost the link but kept the edge's fixed end, so it could not follow the part. A line held Collinear to a linked line, with such an end, is that piece: it takes the link back */
  for (const L of sk.entities()) { if (L.conv || L.type !== 'line') continue; const ends = [L.p1, L.p2].filter((p) => { const q = sk.get(p); return q?.fixed && !q.isOrigin && !sk.users(p).some((u) => u.conv); }); if (!ends.length) continue; const r = sk.rels.find((x) => x.type === 'collinear' && x.refs.includes(L.id) && sk.get(x.refs.find((y) => y !== L.id))?.conv); if (!r) continue; const C = sk.get(r.refs.find((y) => y !== L.id)); Object.assign(L, { conv: { ...C.conv }, ci: C.ci, convFace: C.convFace ?? null, convPiece: true }); }
  const conv = sk.entities().filter((e) => e.conv); if (!conv.length) return false;
  const items = [], idx = new Map(), at = [], free = [];
  for (const e of conv) {
    if (e.xref && !ctx.doc?.xref) { at.push(-1); continue; } /* a reference to another part of an assembly, and no assembly to look in (the part opened on its own): it stays where it was */
    const E = e.xref ? ctx.doc.xref(e.xref) : ctx.resolveEdge(e.conv); if (!E) { e.convLost = true; at.push(-1); continue; } e.convLost = false;
    if (!idx.has(E.edge)) { idx.set(E.edge, items.length); items.push({ edge: E.edge, T: E.T, faceId: e.convFace ?? null }); } at.push(idx.get(E.edge));
    free[at.length - 1] = (e.type === 'line' || e.type === 'arc') && (e.conv?.f || []).some((fid) => { const F = E.T?.faces?.get?.(fid); return F && !F.planar && !F.cyl; }); /* a line or arc taken off the edge of a free-form wall (a spline's) is one of the pieces that edge was cut into, and those change when the wall is rebuilt (made smooth): it stays where it was rather than jump to another piece */
  }
  if (!items.length) return false; const per = edgeCurves(items, projector(frame), frame.n); const was = sk.P.slice();
  conv.forEach((e, k) => {
    if (at[k] < 0 || free[k]) return; let c = per[at[k]][e.ci || 0];
    if (!c || c.type !== e.type) { /* the edge now comes in fewer pieces (an exact edge is one piece where its mesh was several): the piece of the same kind nearest to the entity is the one */
      const mid = e.type === 'line' ? v2.mul(v2.add(sk.xy(e.p1), sk.xy(e.p2)), 0.5) : sk.xy(e.c); const dist = (x) => (x.type === 'line' ? (() => { const d = v2.sub(x.b, x.a), L2 = v2.dot(d, d); const t = L2 > 0 ? Math.max(0, Math.min(1, v2.dot(v2.sub(mid, x.a), d) / L2)) : 0; return v2.dist(mid, v2.add(x.a, v2.mul(d, t))); })() : v2.dist(mid, x.c));
      let bi = -1, bd = Infinity; per[at[k]].forEach((x, i) => { if (x?.type !== e.type) return; const d = dist(x); if (d < bd) { bd = d; bi = i; } }); if (bi < 0) return; c = per[at[k]][bi]; e.ci = bi; }
    if (e.type === 'line') { const d = v2.sub(c.b, c.a), L2 = v2.dot(d, d); const t = (q) => v2.dot(v2.sub(q, c.a), d); const t1 = t(sk.xy(e.p1)), t2 = t(sk.xy(e.p2)); for (const [pid, high] of [[e.p1, t1 > t2], [e.p2, t2 >= t1]]) { if (sk.get(pid)?.fixed || !(L2 > 0)) sk.setXY(pid, high ? c.b : c.a); else { const q = sk.xy(pid); sk.setXY(pid, v2.add(c.a, v2.mul(d, t(q) / L2))); } } }  /* a held end follows the edge's end on its own side (the top end the top); an end tied only to other points slides onto the edge where it is */ /* an end held to the edge's end follows it; one tied only to other points (older sketches) slides onto the edge where it is, so what is drawn on it sits exactly on the part */
    else if (e.type === 'circle') { sk.setXY(e.c, c.c); sk.P[e.r] = c.r; }
    else if (e.type === 'arc') { const [p1, p2] = arcEnds(c); sk.setXY(e.c, c.c); sk.setXY(e.p1, p1); sk.setXY(e.p2, p2); }
  });
  return sk.P.some((v, k) => Math.abs(v - was[k]) > 1e-9); /* the part moved under the sketch */
}

export const FEATURES = {
  _computeChains: computeChains,
  // ======================= sketches =======================
  sketch: {
    title: 'Sketch', icon: 'sketchTree', uses: () => [],
    build(ctx, f) {
      const frame = ctx.resolvePlane(f.p.plane); if (!frame) throw new Error('The sketch plane is missing');
      const sk = Sketch.fromJSON(f.p.data); const moved = refreshConverted(ctx, sk, frame); if (!moved || !sk.solve(sk.keepRadii()).ok) sk.solve(); sk.analyzeStatus(); /* when the part edges it is tied to have moved, rounded corners keep their size and lines stretch, as in SOLIDWORKS */
      const box = new THREE.Box3(); for (const e of sk.entities()) for (const q of sk.sample(e)) box.expandByPoint(frame.to3(q)); for (const pt of sk.points()) if (pt.standalone) box.expandByPoint(frame.to3(sk.xy(pt.id)));
      ctx.sketches.set(f.uid, { sk, frame, feat: f, bbox: box.isEmpty() ? null : box });
    },
  },
  sketch3d: {
    title: '3DSketch', icon: 'sketch3d', uses: () => [],
    build(ctx, f) {
      const segs = f.p.segs || []; const box = new THREE.Box3(); segs.forEach((s) => { box.expandByPoint(new THREE.Vector3(...s[0])); box.expandByPoint(new THREE.Vector3(...s[1])); });
      ctx.sketches.set(f.uid, { is3d: true, segs, feat: f, bbox: box.isEmpty() ? null : box, frame: null, chains: () => chains3d(segs), pts3d() { const C = chains3d(segs); if (C.length > 1) throw new Error(`The 3D sketch has ${C.length} separate pieces. A sweep path must be one connected chain: join the pieces, or put each in its own 3D sketch.`); return C[0]?.pts || []; } });
    },
  },
  // ======================= imported geometry (STEP) =======================
  imported: {
    title: 'Imported', icon: 'imported', kind: 'boss', uses: () => [],
    defaults: () => ({ bodies: [], source: '' }),
    pm: (p) => [{ title: 'Imported Geometry', fields: [{ type: 'info', text: `${(p.bodies || []).length} bod${(p.bodies || []).length === 1 ? 'y' : 'ies'} imported from <b>${p.source || 'STEP file'}</b>.<br>Add features on top of it like any other part.` }] }],
    build(ctx, f) {
      let k = 0;
      for (const B of f.p.bodies || []) {
        const pos = b64.dec(B.pos, Float32Array), face = b64.dec(B.face, Int32Array); const fids = new Array(pos.length / 3);
        for (let t = 0; t < face.length; t++) { const id = FACE(f.uid, 1 + ((k + face[t]) % 4000)); fids[t * 3] = fids[t * 3 + 1] = fids[t * 3 + 2] = id; }
        let mx = -1; for (let t = 0; t < face.length; t++) if (face[t] > mx) mx = face[t]; k += mx + 1;
        const k0 = k - mx - 1; let g = null; /* the exact solid read from the file (since plan 3.1.5): its faces in the same order as the triangles' */
        if (B.brep && kernel()) { try { g = meshExact(loadSolid({ bytes: b64.dec(B.brep, Uint8Array), n: B.n, faces: Array.from({ length: B.n }, (_, i) => ({ i, id: FACE(f.uid, 1 + ((k0 + i) % 4000)), rev: false })) })); } catch (e) { g = null; console.warn(`${f.name}: the exact solid could not be read, using the mesh`, e); } }
        ctx.addBoss(g || (B.clean ? makeGeom(pos, fids) : orient(cleanup(makeGeom(Array.from(pos), fids)))), false, f.uid, B.name || f.name);
      }
    },
  },
  // ======================= boss / base =======================
  extrude: {
    title: 'Boss-Extrude', icon: 'extrude', kind: 'boss', uses: (p) => (p.sketch ? [p.sketch.id] : []),
    defaults: () => ({ sketch: null, from: 'Sketch Plane', fromOffset: 10, end1: 'Blind', d1: 10, rev1: false, draft1: false, draftA1: 1, draftOut1: false, dir2: false, end2: 'Blind', d2: 10, draft2: false, draftA2: 1, thin: false, thinType: 'One-Direction', thinT1: 1, thinT2: 1, merge: true, contours: [] , smooth: true }),
    pm: (p) => extrudePM(p, false),
    build(ctx, f) { applyTool(ctx, f, extrudeTool(ctx, f, false), 'union', f.p.merge); },
    dims: (p) => [{ key: 'd1', label: 'D1', unit: 'mm' }, ...(p.dir2 ? [{ key: 'd2', label: 'D2', unit: 'mm' }] : [])],
  },
  revolve: {
    title: 'Revolve', icon: 'revolve', kind: 'boss', uses: (p) => (p.sketch ? [p.sketch.id] : []),
    defaults: () => ({ sketch: null, axis: null, type1: 'Blind', angle1: 360, rev1: false, dir2: false, angle2: 30, thin: false, thinType: 'One-Direction', thinT1: 1, merge: true, contours: [] , smooth: true }),
    pm: (p) => [
      { title: 'Axis of Revolution', fields: [{ type: 'sel', key: 'axis', filter: ['skline', 'edge', 'axis'], icon: 'refAxis', single: true }] },
      { title: 'Direction1', fields: [{ type: 'flip', key: 'rev1', icon: 'reverse', combo: { key: 'type1', options: ['Blind', 'Mid-Plane'] } }, { type: 'num', key: 'angle1', unit: 'deg', icon: 'angle', min: 0.001, max: 360 }] },
      { title: 'Direction2', check: 'dir2', when: (q) => q.type1 !== 'Mid-Plane', fields: [{ type: 'num', key: 'angle2', unit: 'deg', icon: 'angle' }] },
      thinGroup(), contourGroup(), splineGroup(), mergeGroup(),
    ],
    build(ctx, f) { applyTool(ctx, f, revolveTool(ctx, f), 'union', f.p.merge); },
    dims: () => [{ key: 'angle1', label: 'A1', unit: 'deg' }],
  },
  sweep: {
    title: 'Sweep', icon: 'sweep', kind: 'boss', uses: (p) => [p.profile?.id, p.path?.t === 'sketch' || p.path?.t === 'skent' ? p.path.id : null].filter(Boolean),
    defaults: () => ({ profileType: 'Sketch Profile', profile: null, path: null, diameter: 5, orientation: 'Follow Path', squareProfile: true, twistType: 'None', twist: 0, twistUnit: 'Degrees', merge: true }),
    pm: () => [
      { title: 'Profile and Path', fields: [{ type: 'radio', key: 'profileType', options: ['Sketch Profile', 'Circular Profile'] }, { type: 'sel', key: 'profile', filter: ['sketch'], icon: 'sweep', single: true, color: 'c1', when: (q) => q.profileType !== 'Circular Profile' }, { type: 'sel', key: 'path', filter: ['sketch', 'skent', 'edge', 'curve'], icon: 'curves', single: true, color: 'c2' }, { type: 'num', key: 'diameter', unit: 'mm', icon: 'diameter', when: (q) => q.profileType === 'Circular Profile' }] },
      { title: 'Options', fields: [{ type: 'combo', key: 'orientation', label: 'Profile orientation:', options: ['Follow Path', 'Keep Normal Constant'] }, { type: 'check', key: 'squareProfile', label: 'Turn profile square to path', when: (q) => q.orientation !== 'Keep Normal Constant' && q.profileType !== 'Circular Profile' }, { type: 'combo', key: 'twistType', label: 'Profile Twist:', options: ['None', 'Specify Twist Value'] }, { type: 'combo', key: 'twistUnit', options: ['Degrees', 'Revolutions'], when: (q) => q.twistType !== 'None' }, { type: 'num', key: 'twist', unit: '', icon: 'rotate', when: (q) => q.twistType !== 'None' }, { type: 'check', key: 'twistRev', label: 'Reverse twist direction', when: (q) => q.twistType !== 'None' }, { type: 'check', key: 'merge', label: 'Merge result' }] },
    ],
    build(ctx, f) { applyTool(ctx, f, sweepTool(ctx, f), 'union', f.p.merge); },
  },
  loft: {
    title: 'Loft', icon: 'loft', kind: 'boss', uses: (p) => (p.profiles || []).filter((r) => r.t === 'sketch').map((r) => r.id),
    defaults: () => ({ profiles: [], close: false, merge: true }),
    pm: () => [
      { title: 'Profiles', fields: [{ type: 'sel', key: 'profiles', filter: ['sketch', 'planarFace'], icon: 'loft', color: 'c1', ordered: true }] },
      { title: 'Start/End Constraints', collapsed: true, fields: [{ type: 'combo', key: 'startC', label: 'Start constraint:', options: ['None'] }, { type: 'combo', key: 'endC', label: 'End constraint:', options: ['None'] }] },
      { title: 'Guide Curves', collapsed: true, fields: [{ type: 'info', text: 'Profiles are connected by smooth interpolation through all sections.' }] },
      { title: 'Options', fields: [{ type: 'check', key: 'close', label: 'Close loft' }, { type: 'check', key: 'merge', label: 'Merge result' }] },
    ],
    build(ctx, f) { applyTool(ctx, f, loftTool(ctx, f, false), 'union', f.p.merge); },
  },
  boundary: {
    title: 'Boundary', icon: 'boundary', kind: 'boss', uses: (p) => (p.profiles || []).filter((r) => r.t === 'sketch').map((r) => r.id),
    defaults: () => ({ profiles: [], merge: true }),
    pm: () => [
      { title: 'Direction 1', fields: [{ type: 'sel', key: 'profiles', filter: ['sketch', 'planarFace'], icon: 'boundary', color: 'c1', ordered: true }] },
      { title: 'Direction 2', collapsed: true, fields: [{ type: 'info', text: 'Direction 2 curves are not used yet. For now Boundary blends the profiles the same way as Lofted: straight between two profiles, smooth through three or more.' }] },
      { title: 'Options and Preview', fields: [{ type: 'check', key: 'merge', label: 'Merge result' }] },
    ],
    build(ctx, f) { applyTool(ctx, f, loftTool(ctx, f, true), 'union', f.p.merge); },
  },
  // ======================= cuts =======================
  cutExtrude: {
    title: 'Cut-Extrude', icon: 'extrudeCut', kind: 'cut', uses: (p) => (p.sketch ? [p.sketch.id] : []),
    defaults: () => ({ sketch: null, from: 'Sketch Plane', fromOffset: 10, end1: 'Blind', d1: 10, rev1: false, flipSide: false, draft1: false, draftA1: 1, dir2: false, end2: 'Blind', d2: 10, thin: false, thinType: 'One-Direction', thinT1: 1, contours: [] , smooth: true }),
    pm: (p) => extrudePM(p, true),
    build(ctx, f) { applyTool(ctx, f, extrudeTool(ctx, f, true), 'subtract'); },
    dims: () => [{ key: 'd1', label: 'D1', unit: 'mm' }],
  },
  cutRevolve: {
    title: 'Cut-Revolve', icon: 'revolveCut', kind: 'cut', uses: (p) => (p.sketch ? [p.sketch.id] : []),
    defaults: () => ({ sketch: null, axis: null, type1: 'Blind', angle1: 360, rev1: false, dir2: false, angle2: 30, thin: false, thinType: 'One-Direction', thinT1: 1, contours: [] , smooth: true }),
    pm: (p) => FEATURES.revolve.pm(p).filter((g) => g.title !== 'Merge'),
    build(ctx, f) { applyTool(ctx, f, revolveTool(ctx, f), 'subtract'); },
  },
  cutSweep: { title: 'Cut-Sweep', icon: 'sweepCut', kind: 'cut', uses: (p) => FEATURES.sweep.uses(p), defaults: () => FEATURES.sweep.defaults(), pm: (p) => FEATURES.sweep.pm(p), build(ctx, f) { applyTool(ctx, f, sweepTool(ctx, f), 'subtract'); } },
  cutLoft: { title: 'Cut-Loft', icon: 'loftCut', kind: 'cut', uses: (p) => FEATURES.loft.uses(p), defaults: () => ({ profiles: [] }), pm: (p) => FEATURES.loft.pm(p), build(ctx, f) { applyTool(ctx, f, loftTool(ctx, f, false), 'subtract'); } },
  cutBoundary: { title: 'Boundary-Cut', icon: 'boundaryCut', kind: 'cut', uses: (p) => FEATURES.boundary.uses(p), defaults: () => ({ profiles: [] }), pm: (p) => FEATURES.boundary.pm(p), build(ctx, f) { applyTool(ctx, f, loftTool(ctx, f, true), 'subtract'); } },
  hole: {
    title: 'Hole', icon: 'holeWizard', kind: 'cut', tabs: ['Type', 'Positions'], uses: () => [],
    defaults: () => ({ holeType: 'Counterbore', standard: 'ANSI Metric', fastener: 'Socket Head Cap Screw', size: 'M5', fit: 'Normal', end: 'Blind', depth: 10, drillAngle: 118, face: null, points: [], tab: 'Type', cosmetic: true, slotLength: 10, slotAngle: 0 }),
    pm: (p) => (fillSideCsk(p), p.tab === 'Positions')
      ? [{ title: 'Hole Position', fields: [{ type: 'info', text: 'Select a planar face, then click on it to place hole centers. Click a center again to remove it.' }, { type: 'sel', key: 'face', filter: ['planarFace'], icon: 'sel_face', single: true }, { type: 'points', key: 'points' }] }]
      : [
        { title: 'Favorite', collapsed: true, fields: [{ type: 'info', text: 'No favorites defined.' }] },
        { title: 'Hole Type', fields: [{ type: 'holetypes', key: 'holeType' }, { type: 'combo', key: 'standard', label: 'Standard', options: Object.keys(HOLE_SIZES) }, { type: 'combo', key: 'fastener', label: 'Type', options: p.holeType.startsWith('Counterbore') ? ['Socket Head Cap Screw', 'Hex Bolt', 'Binding Head Screw'] : p.holeType.startsWith('Countersink') ? ['Flat Head Screw', 'Oval Head', 'Flat Head Socket'] : p.holeType.includes('Tap') ? ['Tapped hole', 'Bottoming tapped hole'] : ['Drill sizes', 'Screw Clearances', 'Dowel Holes'] }] },
        { title: 'Hole Specifications', fields: [{ type: 'combo', key: 'size', label: 'Size:', options: (HOLE_SIZES[p.standard] || HOLE_SIZES['ANSI Metric']).sizes }, { type: 'combo', key: 'fit', label: 'Fit:', options: Object.keys(FIT), when: (q) => !q.holeType.includes('Tap') }, { type: 'check', key: 'custom', label: 'Show custom sizing' }, { type: 'num', key: 'customDia', unit: 'mm', icon: 'diameter', when: (q) => q.custom }, { type: 'num', key: 'cbDia', unit: 'mm', icon: 'diameter', when: (q) => q.custom && q.holeType.startsWith('Counterbore') }, { type: 'num', key: 'cbDepth', unit: 'mm', icon: 'depth', when: (q) => q.custom && q.holeType.startsWith('Counterbore') }, { type: 'num', key: 'cskDia', unit: 'mm', icon: 'diameter', when: (q) => q.custom && q.holeType.startsWith('Countersink') }, { type: 'num', key: 'slotLength', unit: 'mm', icon: 'distance', label: 'Slot length (centre to centre)', when: isSlot }, { type: 'num', key: 'slotAngle', unit: 'deg', icon: 'angle', label: 'Slot angle on the face', when: isSlot }] },
        { title: 'End Condition', fields: [{ type: 'combo', key: 'end', options: ['Blind', 'Through All', 'Up To Next'] }, { type: 'num', key: 'depth', unit: 'mm', icon: 'depth', when: (q) => q.end === 'Blind' }, { type: 'num', key: 'drillAngle', unit: 'deg', icon: 'angle', when: (q) => q.end === 'Blind' }] },
        { title: 'Options', collapsed: !(p.nearSide || p.farSide), fields: [{ type: 'check', key: 'nearSide', label: 'Near side countersink', when: sideCskOK }, { type: 'num', key: 'nearDia', unit: 'mm', icon: 'diameter', label: 'Near side diameter', when: (q) => sideCskOK(q) && q.nearSide }, { type: 'num', key: 'nearAngle', unit: 'deg', icon: 'angle', label: 'Near side angle', when: (q) => sideCskOK(q) && q.nearSide }, { type: 'check', key: 'farSide', label: 'Far side countersink', when: (q) => sideCskOK(q) && q.end === 'Through All' }, { type: 'num', key: 'farDia', unit: 'mm', icon: 'diameter', label: 'Far side diameter', when: (q) => sideCskOK(q) && q.end === 'Through All' && q.farSide }, { type: 'num', key: 'farAngle', unit: 'deg', icon: 'angle', label: 'Far side angle', when: (q) => sideCskOK(q) && q.end === 'Through All' && q.farSide }, { type: 'check', key: 'cosmetic', label: 'Cosmetic thread', when: (q) => q.holeType.includes('Tap') }, { type: 'num', key: 'threadDepth', unit: 'mm', icon: 'depth', label: 'Thread depth', when: (q) => q.holeType.includes('Tap') && q.cosmetic && q.end === 'Blind' }] },
      ],
    build(ctx, f) {
      const p = f.p; if (!p.face) throw new Error('Select a face on the Positions tab'); if (!p.points?.length) throw new Error('Place at least one hole position');
      const R = ctx.planeRef(p.face); if (!R || !R.face.planar) throw new Error('Hole face is missing or not planar'); const n = R.face.normal.clone();
      const big = ctx.bigSize(); const prof = holeProfile(p, big); let L = p.end === 'Up To Next' ? null : null;
      const tools = [], walls = [];
      for (const q of p.points) {
        const c = new THREE.Vector3(...q); const fr = Frame.fromPointNormal(c, n);
        // build revolve in a plane containing the axis: sketch (u = radial, v = axial)
        const pf = new Frame(c, fr.x, n.clone(), fr.x.clone().cross(n)); // x=radial, y=axis
        let pts = prof.pts; /* the same point objects, so the wall edge is found again by identity */
        let wall = prof.wall;
        if ((p.farSide && sideCskOK(p) || p.holeType === 'Tapered Tap') && p.end === 'Through All') { /* where the hole comes out of the part (the last face it passes), so the far countersink sits on it */
          const h = castAll(meshesOf(ctx, ctx.bodies.filter((b) => !b.hidden)), c.clone().addScaledVector(n, 1e-3), n.clone().negate()); const far = h.length ? h[h.length - 1].distance - 1e-3 : 0;
          if (far > 0) { const hp = holeProfile(p, big, far); pts = hp.pts; wall = hp.wall; } else if (p.farSide) ctx.warnings.set(f.uid, 'The far side countersink found no far face to sit on');
        }
        if (p.end === 'Up To Next') { const m = meshesOf(ctx, [R.body]); const h = castAll(m, c.clone().addScaledVector(n, -1e-3), n.clone().negate()); const d = h.length ? h[0].distance : 10; { const hp = holeProfile({ ...p, end: 'Blind', depth: d + 1e-3, drillAngle: 180 }, big); pts = hp.pts; wall = hp.wall; } }
        const P = ccw(pts); let k = 1; const ents = P.map((A, j) => { const Bp = P[(j + 1) % P.length]; return wall && (A === wall[0] && Bp === wall[1] || A === wall[1] && Bp === wall[0]) ? 1 : ++k; }); /* each edge of the section its own face (the wall, a countersink cone, the drill point), the wall keeping id 1, so a Thread can pick the wall */
        const face = { loopData: [{ pts: P, ents, twins: P.map(() => null) }], outer: P, holes: [] };
        let g = null; if (kernel()) { try { g = meshExact(revolveExact({ S: STRAIGHT, frame: pf, faces: [face], axisA: [0, 0], axisB: [0, 1], a0: 0, a1: TAU, uid: f.uid })); } catch (e) { console.warn(`${f.name}: exact hole failed, using the mesh`, e); } } /* on the kernel, so the body stays exact (and a Thread can be cut in it) */
        { const wz = []; P.forEach((A, j) => { if (ents[j] === 1) wz.push(A[1], P[(j + 1) % P.length][1]); }); walls.push(wz.length ? [-Math.max(...wz), -Math.min(...wz)] : [0, Infinity]); } /* how deep the plain wall starts and ends (below a near countersink, above a far one): the cosmetic thread runs only there */
        tools.push(g || revolveRegions({ frame: pf, faces: [face], axisA: [0, 0], axisB: [0, 1], a0: 0, a1: TAU, uid: f.uid }));
        if (isSlot(p) && p.slotLength > 0) { /* a slot: the same section swept along the face (slotLength between the end centres, at slotAngle from the face's x), with the round hole at each end */
          const u = fr.x.clone().applyAxisAngle(n, rad(p.slotAngle || 0)).normalize(), Ls = p.slotLength; const w = n.clone().cross(u).normalize();
          const c2 = c.clone().addScaledVector(u, Ls); const pf2 = new Frame(c2, pf.x, pf.y, pf.n);
          const face2 = { ...face, loopData: [{ ...face.loopData[0], ents: face.loopData[0].ents.map((e) => e + 32) }] }; /* the far end's faces get their own ids, so each round end is its own face */
          let g2 = null; if (kernel()) { try { g2 = meshExact(revolveExact({ S: STRAIGHT, frame: pf2, faces: [face2], axisA: [0, 0], axisB: [0, 1], a0: 0, a1: TAU, uid: f.uid })); } catch (e) { console.warn(`${f.name}: exact slot end failed, using the mesh`, e); } }
          tools.push(g2 || revolveRegions({ frame: pf2, faces: [face2], axisA: [0, 0], axisB: [0, 1], a0: 0, a1: TAU, uid: f.uid }));
          const q2 = pts.slice(1), last = q2[q2.length - 1], tipPt = last[0] < 1e-9, right = tipPt ? q2.slice(0, -1) : q2; const S2 = ccw([...right, ...(tipPt ? [last] : []), ...right.slice().reverse().map(([r, z]) => [-r, z])]); /* the hole's whole section across the slot, drill point included */ let kk = 64; const sec = { loopData: [{ pts: S2, ents: S2.map(() => ++kk), twins: S2.map(() => null) }], outer: S2, holes: [] };
          const sf = new Frame(c, w, n, u); let g3 = null;
          if (kernel()) { try { g3 = meshExact(extrudeExact({ S: STRAIGHT, frame: sf, faces: [sec], dir: u, z0: 0, z1: Ls, uid: f.uid, caps: [62, 63] })); } catch (e) { console.warn(`${f.name}: exact slot failed, using the mesh`, e); } }
          tools.push(g3 || extrudeRegions({ frame: sf, faces: [sec], dir: u, z0: 0, z1: Ls, uid: f.uid }));
        }
      }
      if (p.cosmetic && p.holeType.includes('Tap')) { /* tapped holes carry their cosmetic thread, as in SOLIDWORKS */
        let spec = null; try { spec = /Metric|ISO/.test(p.standard) ? threadSpec(p.size) : null; } catch {}
        if (!spec) ctx.warnings.set(f.uid, `Cosmetic threads are ISO metric only for now, so this ${p.size} hole has none`);
        else { const recs = []; let m0 = null; const mesh = () => m0 || (m0 = meshesOf(ctx, [R.body])); /* only a hole that is not Blind casts a ray for its thread's length: a Blind one does not mesh the part for it (1.3.7: 0.6 s of an intake manifold's M5 holes) */
          p.points.forEach((q, qi) => { const c = new THREE.Vector3(...q); let L; if (p.end === 'Blind') L = Math.min(p.threadDepth || p.depth || 10, p.depth || 10); else { const h = castAll(mesh(), c.clone().addScaledVector(n, -1e-3), n.clone().negate()); L = h.length ? h[0].distance + 1e-3 : (p.depth || 10); } /* the cast starts 0.001 inside the face */
            const [w0, w1] = walls[qi]; const a = Math.max(0, w0), b = Math.min(L, w1); if (b - a > 1e-6) recs.push(threadRecord(f, spec, true, c.clone().addScaledVector(n, -a), n.clone().negate(), b - a, prof.D / 2)); });
          ctx.threads.set(f.uid, recs); } }
      ctx.tools.set(f.uid, tools.map((g) => ({ geom: g, op: 'subtract' })));
      let took = 0; for (const t of tools) if (ctx.cut(t)) took++; if (tools.length && !took) ctx.warnings.set(f.uid, NO_CUT);
    },
  },
  knurl: {
    title: 'Knurl', icon: 'cosKnurl', kind: 'cut', uses: () => [],
    defaults: () => ({ face: null, pattern: 'Diamond raised (RGE)', pitch: 'Auto', pitchCustom: 1, end: 'Through', length: 10, rev: false }),
    pm: (p) => [
      { title: 'Knurl Settings', fields: [{ type: 'sel', key: 'face', filter: ['face'], single: true, icon: 'sel_face', label: 'Round face (shaft, knob or boss)' }, { type: 'combo', key: 'pattern', label: 'Pattern (DIN 82)', options: Object.keys(KNURL_PATTERNS) }, ...knurlPitchFields(p), { type: 'info', text: 'Cut knurl: the grooves are cut into the shaft when you click OK (the preview shows where they go). A diamond knurl on a large shaft takes a while: a Cosmetic Knurl is instant.' }] },
      { title: 'End Condition', fields: [{ type: 'combo', key: 'end', options: ['Through', 'Blind'] }, { type: 'num', key: 'length', unit: 'mm', icon: 'depth', when: (q) => q.end === 'Blind' }, { type: 'check', key: 'rev', label: 'Start from the other end' }] },
    ],
    /** The real knurl, cut on the exact kernel: 90° V-grooves, n = circumference / pitch, along the axis or at 30° one way or both ways (kernel.js knurlExact). It runs a little past an open end, so the grooves leave the face cleanly. */
    build(ctx, f) {
      const p = f.p; if (!kernel()) throw new Error('The Knurl needs the exact kernel, which is not loaded here. A Cosmetic Knurl works without it');
      const K = knurlPlace(ctx, f, p); if (K.internal) throw new Error('A cut knurl goes on the outside of a shaft; for a hole use a Cosmetic Knurl');
      const rec = { ...K.rec, modelled: true }; if (ctx.light) { ctx.knurls.set(f.uid, [K.rec]); ctx.lightShown = true; return; } /* the panel's preview: where it goes, drawn as a cosmetic knurl; the cut is made on OK */
      if (!brepOf(K.body.geom)) throw new Error('This body is not exact (an earlier feature made it approximate), so the knurl cannot be cut. A Cosmetic Knurl works on it');
      const n = Math.round((2 * Math.PI * K.r) / K.pitch); const rows = /^RG/.test(K.code) ? Math.ceil(K.length / ((K.pitch / Math.tan(Math.PI / 6)))) : 1;
      if (n * rows > KNURL_MAX_CELLS) throw new Error(`This knurl would have ${n * rows} diamonds, more than the ${KNURL_MAX_CELLS} that can be cut in reasonable time. Use a coarser pitch, a shorter length, or a Cosmetic Knurl`);
      const diamond = /^RG/.test(K.code); const z0 = K.openStart && !diamond ? -K.pitch : 0, z1 = K.length + (K.openEnd && !diamond ? K.pitch : 0); /* straight and diagonal run a pitch past an open end; a diamond replaces the bar exactly over the band */
      let X; try { X = knurlExact({ start: K.start.clone().addScaledVector(K.dir, z0), dir: K.dir, len: z1 - z0, r: K.r, pitch: K.pitch, code: K.code, uid: f.uid, body: brepOf(K.body.geom) }); } catch (e) { throw new Error(`The knurl could not be made (${e.message})`); }
      if (X.replaced) ctx.replaceBody(K.body, meshExact(X)); /* a diamond: the knurled part itself (the band of bar replaced by the knurled one) */ else applyTool(ctx, f, meshExact(X, true), 'subtract'); ctx.knurls.set(f.uid, [rec]);
    },
  },
  cosKnurl: {
    title: 'Cosmetic Knurl', icon: 'cosKnurl', kind: 'ref', uses: () => [],
    defaults: () => ({ face: null, pattern: 'Diamond raised (RGE)', pitch: 'Auto', pitchCustom: 1, end: 'Through', length: 10, rev: false }),
    pm: (p) => [
      { title: 'Knurl Settings', fields: [{ type: 'sel', key: 'face', filter: ['face'], single: true, icon: 'sel_face', label: 'Round face (shaft, knob or boss)' }, { type: 'combo', key: 'pattern', label: 'Pattern (DIN 82)', options: Object.keys(KNURL_PATTERNS) }, ...knurlPitchFields(p)] },
      { title: 'End Condition', fields: [{ type: 'combo', key: 'end', options: ['Through', 'Blind'] }, { type: 'num', key: 'length', unit: 'mm', icon: 'depth', when: (q) => q.end === 'Blind' }, { type: 'check', key: 'rev', label: 'Start from the other end' }] },
    ],
    /** Marks a round face as knurled: drawn on the face, the solid is unchanged (the Knurl command cuts a real one). */
    build(ctx, f) {
      const K = knurlPlace(ctx, f, f.p); if (K.internal) ctx.warnings.set(f.uid, 'This is the inside of a hole; knurls are normally on the outside of a shaft'); ctx.knurls.set(f.uid, [K.rec]);
    },
  },
  cosThread: {
    title: 'Cosmetic Thread', icon: 'cosThread', kind: 'ref', uses: () => [],
    defaults: () => ({ face: null, standard: 'ISO Metric', size: 'Auto', pitch: 'Coarse', end: 'Through', length: 10, rev: false }),
    pm: (p) => [
      { title: 'Thread Settings', fields: [{ type: 'sel', key: 'face', filter: ['face'], single: true, icon: 'sel_face', label: 'Round face (hole, shaft or boss)' }, { type: 'combo', key: 'standard', label: 'Standard', options: ['ISO Metric'] }, { type: 'combo', key: 'size', label: 'Size', options: ['Auto', ...THREAD_SIZES] }, { type: 'combo', key: 'pitch', label: 'Pitch', options: ['Coarse', ...(p.size === 'Auto' ? [] : pitchesOf(p.size).slice(1).map(String))] }] },
      { title: 'End Condition', fields: [{ type: 'combo', key: 'end', options: ['Through', 'Blind'] }, { type: 'num', key: 'length', unit: 'mm', icon: 'depth', when: (q) => q.end === 'Blind' }, { type: 'check', key: 'rev', label: 'Start from the other end' }] },
    ],
    /** Marks a round face as threaded: nothing is cut, the solid is unchanged. The thread starts at the end of the face nearest where it was picked. */
    build(ctx, f) { const T = placeThread(ctx, f, f.p); const rec = threadRecord(f, T.spec, T.internal, T.start, T.dir, T.length, T.r); const m = coveredByModelled(rec, allThreadRecs(ctx)); if (m) ctx.warnings.set(f.uid, `${m.name} already cuts a real thread on this face, so this cosmetic thread is not drawn`); ctx.threads.set(f.uid, [rec]); },
  },
  thread: {
    title: 'Thread', icon: 'thread', kind: 'cut', uses: () => [],
    defaults: () => ({ face: null, standard: 'ISO Metric', size: 'Auto', pitch: 'Coarse', end: 'Through', length: 10, rev: false, hand: 'Right-hand' }),
    pm: (p) => [
      { title: 'Thread Location', fields: [{ type: 'sel', key: 'face', filter: ['face'], single: true, icon: 'sel_face', label: 'Round face (hole, shaft or boss)' }, { type: 'check', key: 'rev', label: 'Start from the other end' }] },
      { title: 'End Condition', fields: [{ type: 'combo', key: 'end', options: ['Through', 'Blind'] }, { type: 'num', key: 'length', unit: 'mm', icon: 'depth', when: (q) => q.end === 'Blind' }] },
      { title: 'Specification', fields: [{ type: 'combo', key: 'standard', label: 'Standard', options: ['ISO Metric'] }, { type: 'combo', key: 'size', label: 'Size', options: ['Auto', ...THREAD_SIZES] }, { type: 'combo', key: 'pitch', label: 'Pitch', options: ['Coarse', ...(p.size === 'Auto' ? [] : pitchesOf(p.size).slice(1).map(String))] }, { type: 'info', text: 'Cut thread: the groove is cut into the face when you click OK (the preview shows where it goes). A shaft should be at the major diameter, a hole at the tap drill. Long or fine threads take a while to make: a Cosmetic Thread is instant.' }] },
      { title: 'Thread Options', fields: [{ type: 'radio', key: 'hand', options: ['Right-hand', 'Left-hand'] }] },
    ],
    /** The real groove, cut on the exact kernel: an ISO 60° profile swept along a helix. It runs a pitch past an open end, so the groove leaves the face cleanly, and stops short of a closed one (it never cuts into what the face ends on). */
    build(ctx, f) {
      const p = f.p; if (!kernel()) throw new Error('The Thread needs the exact kernel, which is not loaded here. A Cosmetic Thread works without it');
      const T = placeThread(ctx, f, p);
      if (ctx.light) { ctx.threads.set(f.uid, [threadRecord(f, T.spec, T.internal, T.start, T.dir, T.length, T.r)]); ctx.lightShown = true; return; } /* the panel's preview: where the thread goes, drawn as a cosmetic thread; the groove is cut on OK (a long fine thread takes up to half a minute) */
      if (!brepOf(T.body.geom)) throw new Error('This body is not exact (an earlier feature made it approximate), so the thread cannot be cut. A Cosmetic Thread works on it');
      const P = T.spec.pitch, t30 = Math.tan(Math.PI / 6); let prof;
      if (T.internal) { const rm = T.spec.minorInt / 2, rM = T.spec.major / 2, wm = 0.75 * P, wM = wm - 2 * (rM - rm) * t30, rIn = Math.max(1e-3, Math.min(rm, T.r) - 0.5 * P); prof = [[rIn, -wm / 2], [rm, -wm / 2], [rM, -wM / 2], [rM, wM / 2], [rm, wm / 2], [rIn, wm / 2]]; }
      else { const rM = T.spec.major / 2, rm = T.spec.minorExt / 2, wM = 0.875 * P, wr = wM - 2 * (rM - rm) * t30, rOut = rM + 0.1 * P, wO = wM + 0.2 * P * t30; prof = [[rm, -wr / 2], [rOut, -wO / 2], [rOut, wO / 2], [rm, wr / 2]]; } /* the flanks run on a little past the major diameter (under a pitch wide, so turns never touch): no corner lies on the shaft's face, where the trim could not cut cleanly */
      const half = Math.max(...prof.map(([, z]) => Math.abs(z))); const z0 = T.openStart ? -P : half, z1 = T.length + (T.openEnd ? P : -half);
      if (z1 - z0 < P) throw new Error('The thread is shorter than one pitch');
      let X; try { X = threadExact({ start: T.start.clone().addScaledVector(T.dir, z0), dir: T.dir, len: z1 - z0, pitch: P, profile: prof, left: p.hand === 'Left-hand', uid: f.uid, trim: { r: T.r, internal: T.internal } }); } catch (e) { throw new Error(`The thread could not be made (${e.message})`); }
      const tool = meshExact(X, true); tool.userData.fuzzy = THREAD_FUZZY; applyTool(ctx, f, tool, 'subtract');
      ctx.threads.set(f.uid, [{ ...threadRecord(f, T.spec, T.internal, T.start, T.dir, T.length, T.r), modelled: true, hand: p.hand === 'Left-hand' ? 'left' : 'right' }]);
      { const me = ctx.threads.get(f.uid)[0]; const c = allThreadRecs(ctx).find((t) => !t.modelled && coveredByModelled(t, [me])); if (c) ctx.warnings.set(f.uid, `${c.name} is a cosmetic thread on the same face; the real thread replaces its lines, so it can be deleted`); }
    },
  },
  // ======================= fillet / chamfer =======================
  fillet: {
    title: 'Fillet', icon: 'fillet', kind: 'mod', uses: () => [],
    defaults: () => ({ filletType: 'Constant Size Fillet', items: [], r: 2, tangent: true, profile: 'Circular', faces1: [], faces2: [] }),
    pm: (p) => [
      { title: 'Fillet Type', fields: [{ type: 'filletTypes', key: 'filletType' }] },
      { title: 'Items To Fillet', when: (q) => q.filletType !== 'Face Fillet', fields: [{ type: 'sel', key: 'items', filter: ['edge', 'face', 'feature'], icon: 'sel_edge', color: 'c1' }, { type: 'check', key: 'tangent', label: 'Tangent propagation' }, { type: 'radio', key: 'preview', options: ['Full preview', 'Partial preview', 'No preview'] }] },
      { title: 'Items To Fillet', when: (q) => q.filletType === 'Face Fillet', fields: [{ type: 'sel', key: 'faces1', filter: ['face'], icon: 'sel_face', color: 'c1', label: 'Face Set 1' }, { type: 'sel', key: 'faces2', filter: ['face'], icon: 'sel_face', color: 'c2', label: 'Face Set 2' }] },
      { title: 'Fillet Parameters', fields: [{ type: 'combo', key: 'symmetric', options: ['Symmetric'] }, { type: 'num', key: 'r', unit: 'mm', icon: 'radius', min: 0.001 }, { type: 'combo', key: 'profile', label: 'Profile:', options: ['Circular'] }] },
      { title: 'Fillet Options', collapsed: true, fields: [{ type: 'check', key: 'keepFeatures', label: 'Keep features' }] },
    ],
    build(ctx, f) {
      if (f.p.filletType === 'Face Fillet') { // edges shared between the two face sets
        const s1 = new Set((f.p.faces1 || []).map((r) => r.fid)), s2 = new Set((f.p.faces2 || []).map((r) => r.fid)); const items = [];
        for (const b of ctx.bodies) for (const e of ctx.topo(b).edges) if ((s1.has(e.faces[0]) && s2.has(e.faces[1])) || (s1.has(e.faces[1]) && s2.has(e.faces[0]))) items.push({ t: 'edge', f: e.faces, p: e.pts[0].toArray() });
        if (!items.length) throw new Error('The face sets do not share an edge'); blend(ctx, { ...f, p: { ...f.p, items } }, 'fillet', { r: f.p.r }); return;
      }
      blend(ctx, f, 'fillet', { r: f.p.r });
    },
    dims: () => [{ key: 'r', label: 'R', unit: 'mm' }],
  },
  chamfer: {
    title: 'Chamfer', icon: 'chamfer', kind: 'mod', uses: () => [],
    defaults: () => ({ chamferType: 'Angle Distance', items: [], vertices: [], d: 1, angle: 45, d2: 1, flip: false, tangent: true, sides: true }), /* sides: the first distance keeps to one side (sideEdges); chamfers made before 2026-12-23 stay as they were built */
    pm: () => [
      { title: 'Chamfer Type', fields: [{ type: 'chamferTypes', key: 'chamferType' }] },
      { title: 'Items To Chamfer', fields: [{ type: 'sel', key: 'items', filter: ['edge', 'face', 'feature'], icon: 'sel_edge', color: 'c1', when: (q) => q.chamferType !== 'Vertex' }, { type: 'sel', key: 'vertices', filter: ['vertex'], icon: 'sel_vertex', color: 'c1', when: (q) => q.chamferType === 'Vertex' }, { type: 'check', key: 'tangent', label: 'Tangent propagation', when: (q) => q.chamferType !== 'Vertex' }] },
      { title: 'Chamfer Parameters', fields: [{ type: 'check', key: 'flip', label: 'Flip direction', when: (q) => q.chamferType !== 'Vertex' }, { type: 'num', key: 'd', unit: 'mm', icon: 'depth', min: 0.001 }, { type: 'num', key: 'angle', unit: 'deg', icon: 'angle', when: (q) => q.chamferType === 'Angle Distance' }, { type: 'num', key: 'd2', unit: 'mm', icon: 'depth', when: (q) => q.chamferType !== 'Angle Distance' }, { type: 'num', key: 'd3', unit: 'mm', icon: 'depth', when: (q) => q.chamferType === 'Vertex' }] },
    ],
    build(ctx, f) {
      const p = f.p; const d1 = p.d; const d2 = p.chamferType === 'Angle Distance' ? p.d * Math.tan(rad(p.angle)) : p.d2;
      if (p.chamferType === 'Vertex') blend(ctx, { ...f, p: { ...p, items: [] } }, 'chamfer', { d1, d2: d1, vd2: p.d2, vd3: p.d3 ?? p.d2 });
      else blend(ctx, { ...f, p: { ...p, vertices: [] } }, 'chamfer', { d1, d2 });
    },
    dims: () => [{ key: 'd', label: 'D', unit: 'mm' }],
  },
  // ======================= patterns =======================
  linPattern: {
    title: 'LPattern', icon: 'linPattern', kind: 'pattern', uses: () => [],
    defaults: () => ({ dir1: null, s1: 10, n1: 3, rev1: false, dir2on: false, dir2: null, s2: 10, n2: 2, rev2: false, seedOnly: false, features: [], bodies: [] }),
    pm: () => [
      { title: 'Direction 1', fields: [{ type: 'flipsel', key: 'dir1', flip: 'rev1', filter: ['edge', 'skline', 'axis', 'planarFace', 'plane'], single: true }, { type: 'num', key: 's1', unit: 'mm', icon: 'depth' }, { type: 'int', key: 'n1', icon: 'linPattern', min: 1 }] },
      { title: 'Direction 2', check: 'dir2on', fields: [{ type: 'flipsel', key: 'dir2', flip: 'rev2', filter: ['edge', 'skline', 'axis', 'planarFace', 'plane'], single: true }, { type: 'num', key: 's2', unit: 'mm', icon: 'depth' }, { type: 'int', key: 'n2', icon: 'linPattern', min: 1 }, { type: 'check', key: 'seedOnly', label: 'Pattern seed only' }] },
      { title: 'Features and Faces', fields: [{ type: 'sel', key: 'features', filter: ['feature'], icon: 'featTree', color: 'c3' }] },
      { title: 'Bodies', collapsed: true, fields: [{ type: 'sel', key: 'bodies', filter: ['body'], icon: 'solidBodies' }] },
      { title: 'Instances to Skip', collapsed: true, fields: [{ type: 'info', text: 'All instances are created.' }] },
    ],
    build(ctx, f) {
      const p = f.p; const u1 = ctx.resolveDir(p.dir1); if (!u1) throw new Error('Select a direction'); if (p.rev1) u1.negate();
      let u2 = null; if (p.dir2on) { u2 = ctx.resolveDir(p.dir2); if (!u2) throw new Error('Select direction 2'); if (p.rev2) u2.negate(); }
      const mats = [];
      for (let i = 0; i < Math.max(1, p.n1); i++) for (let j = 0; j < (u2 ? Math.max(1, p.n2) : 1); j++) {
        if (i === 0 && j === 0) continue; if (p.seedOnly && i > 0 && j > 0) continue;
        const v = u1.clone().multiplyScalar(i * p.s1); if (u2) v.addScaledVector(u2, j * p.s2); mats.push(translation(v));
      }
      applyInstances(ctx, f, mats);
    },
    dims: () => [{ key: 's1', label: 'D1', unit: 'mm' }],
  },
  circPattern: {
    title: 'CirPattern', icon: 'circPattern', kind: 'pattern', uses: () => [],
    defaults: () => ({ axis: null, angle: 360, n: 4, equal: true, rev: false, dir2on: false, angle2: 360, n2: 4, features: [], bodies: [] }),
    pm: () => [
      { title: 'Direction 1', fields: [{ type: 'flipsel', key: 'axis', flip: 'rev', filter: ['axis', 'edge', 'skline', 'face'], single: true }, { type: 'radio', key: 'spacing', options: ['Instance spacing', 'Equal spacing'], map: { 'Instance spacing': false, 'Equal spacing': true }, bind: 'equal' }, { type: 'num', key: 'angle', unit: 'deg', icon: 'angle' }, { type: 'int', key: 'n', icon: 'circPattern', min: 1 }] },
      { title: 'Direction 2', check: 'dir2on', fields: [{ type: 'check', key: 'sym', label: 'Symmetric' }, { type: 'num', key: 'angle2', unit: 'deg', icon: 'angle' }, { type: 'int', key: 'n2', icon: 'circPattern', min: 1 }] },
      { title: 'Features and Faces', fields: [{ type: 'sel', key: 'features', filter: ['feature'], icon: 'featTree', color: 'c3' }] },
      { title: 'Bodies', collapsed: true, fields: [{ type: 'sel', key: 'bodies', filter: ['body'], icon: 'solidBodies' }] },
    ],
    build(ctx, f) {
      const p = f.p; const A = ctx.resolveAxis(p.axis); if (!A) throw new Error('Select a pattern axis'); const d = p.rev ? A.d.clone().negate() : A.d;
      const total = rad(p.angle); const step = p.equal ? (Math.abs(p.angle - 360) < 1e-6 ? total / p.n : total / Math.max(1, p.n - 1)) : total;
      const mats = []; for (let i = 1; i < p.n; i++) mats.push(rotationAbout(A.p, d, step * i));
      if (p.dir2on) { const t2 = rad(p.angle2); const s2 = p.equal ? (Math.abs(p.angle2 - 360) < 1e-6 ? t2 / p.n2 : t2 / Math.max(1, p.n2 - 1)) : t2; for (let i = 1; i < p.n2; i++) mats.push(rotationAbout(A.p, d, -s2 * i)); }
      applyInstances(ctx, f, mats);
    },
    dims: () => [{ key: 'angle', label: 'A', unit: 'deg' }],
  },
  mirror: {
    title: 'Mirror', icon: 'mirrorFeat', kind: 'pattern', uses: () => [],
    defaults: () => ({ plane: null, features: [], bodies: [], merge: true }),
    pm: () => [
      { title: 'Mirror Face/Plane', fields: [{ type: 'sel', key: 'plane', filter: ['plane', 'planarFace'], icon: 'refPlane', single: true, color: 'c1' }] },
      { title: 'Features to Mirror', fields: [{ type: 'sel', key: 'features', filter: ['feature'], icon: 'featTree', color: 'c3' }] },
      { title: 'Bodies to Mirror', collapsed: true, fields: [{ type: 'sel', key: 'bodies', filter: ['body'], icon: 'solidBodies' }, { type: 'check', key: 'merge', label: 'Merge solids' }] },
    ],
    build(ctx, f) { const fr = ctx.resolvePlane(f.p.plane); if (!fr) throw new Error('Select a mirror plane'); applyInstances(ctx, f, [reflection(fr)]); },
  },
  curvePattern: {
    title: 'CrvPattern', icon: 'curvePattern', kind: 'pattern', uses: () => [],
    defaults: () => ({ curve: null, n: 4, spacing: 10, equal: true, rev: false, align: 'Align to source', features: [], bodies: [] }),
    pm: () => [
      { title: 'Direction 1', fields: [{ type: 'flipsel', key: 'curve', flip: 'rev', filter: ['sketch', 'skent', 'edge', 'curve'], single: true }, { type: 'int', key: 'n', icon: 'curvePattern', min: 1 }, { type: 'check', key: 'equal', label: 'Equal spacing' }, { type: 'num', key: 'spacing', unit: 'mm', icon: 'depth', when: (q) => !q.equal }, { type: 'radio', key: 'align', options: ['Tangent to curve', 'Align to source'] }] },
      { title: 'Features and Faces', fields: [{ type: 'sel', key: 'features', filter: ['feature'], icon: 'featTree', color: 'c3' }] },
      { title: 'Bodies', collapsed: true, fields: [{ type: 'sel', key: 'bodies', filter: ['body'], icon: 'solidBodies' }] },
    ],
    build(ctx, f) {
      const p = f.p; const C = ctx.resolveCurve(p.curve); if (!C) throw new Error('Select a curve'); let pts = C.pts; if (p.rev) pts = pts.slice().reverse();
      let L = 0; const acc = [0]; for (let i = 1; i < pts.length; i++) { L += pts[i].distanceTo(pts[i - 1]); acc.push(L); }
      const at = (s) => { let j = 0; while (j < acc.length - 2 && acc[j + 1] < s) j++; const u = (s - acc[j]) / ((acc[j + 1] - acc[j]) || 1); return { p: pts[j].clone().lerp(pts[j + 1], u), t: pts[j + 1].clone().sub(pts[j]).normalize() }; };
      const step = p.equal ? (C.closed ? L / p.n : L / Math.max(1, p.n - 1)) : p.spacing; const P0 = at(0); const mats = [];
      for (let i = 1; i < p.n; i++) { const s = i * step; if (s > L + 1e-6) break; const Q = at(s); let M = translation(Q.p.clone().sub(P0.p)); if (p.align === 'Tangent to curve') { const q = new THREE.Quaternion().setFromUnitVectors(P0.t, Q.t); M = translation(Q.p).multiply(new THREE.Matrix4().makeRotationFromQuaternion(q)).multiply(translation(P0.p.clone().negate())); } mats.push(M); }
      applyInstances(ctx, f, mats);
    },
  },
  sketchPattern: {
    title: 'Sketch-Pattern', icon: 'sketchPattern', kind: 'pattern', uses: (p) => (p.sketch ? [p.sketch.id] : []),
    defaults: () => ({ sketch: null, refMode: 'Centroid', refPoint: null, features: [], bodies: [] }),
    pm: () => [
      { title: 'Selections', fields: [{ type: 'sel', key: 'sketch', filter: ['sketch'], icon: 'sketchTree', single: true, label: 'Reference Sketch' }, { type: 'radio', key: 'refMode', options: ['Centroid', 'Selected point'] }, { type: 'sel', key: 'refPoint', filter: ['vertex', 'point', 'skpt'], single: true, icon: 'point', when: (q) => q.refMode === 'Selected point' }] },
      { title: 'Features and Faces', fields: [{ type: 'sel', key: 'features', filter: ['feature'], icon: 'featTree', color: 'c3' }] },
      { title: 'Bodies', collapsed: true, fields: [{ type: 'sel', key: 'bodies', filter: ['body'], icon: 'solidBodies' }] },
    ],
    build(ctx, f) {
      const p = f.p; const S = sketchOf(ctx, p.sketch); const base = p.refMode === 'Selected point' && p.refPoint ? ctx.resolvePoint(p.refPoint) : seedCentroid(ctx, p);
      const pts = S.sk.points().filter((q) => q.standalone || (!q.isOrigin && S.sk.users(q.id).some((e) => e.type !== 'line' || !e.construction)));
      // translations lie in the sketch plane (SOLIDWORKS places copies at the points' in-plane positions); the offset
      // from the seed to the sketch plane along its normal is not part of the move
      const n = S.frame.n; const along = (w) => w.clone().sub(base).projectOnVector(n);
      const mats = []; const seen = []; for (const q0 of pts) { const w0 = S.frame.to3(S.sk.xy(q0.id)); const w = w0.clone().sub(along(w0)); const q = q0; if (w.distanceTo(base) < 1e-4 || seen.some((s) => s.distanceTo(w) < 1e-6)) continue; seen.push(w); mats.push(translation(w.clone().sub(base))); }
      applyInstances(ctx, f, mats);
    },
  },
  tablePattern: {
    title: 'TPattern', icon: 'tablePattern', kind: 'pattern', uses: () => [],
    defaults: () => ({ csys: null, rows: [[10, 0], [20, 0], [0, 15]], features: [], bodies: [] }),
    pm: () => [
      { title: 'Coordinate System', fields: [{ type: 'sel', key: 'csys', filter: ['csys', 'plane'], icon: 'csys', single: true }, { type: 'info', text: 'X/Y offsets are measured in the selected coordinate system (default: Front Plane XY).' }] },
      { title: 'Points', fields: [{ type: 'table', key: 'rows', cols: ['X (mm)', 'Y (mm)'] }] },
      { title: 'Features and Faces', fields: [{ type: 'sel', key: 'features', filter: ['feature'], icon: 'featTree', color: 'c3' }] },
    ],
    build(ctx, f) {
      const p = f.p; let fr = ctx.planes.get('front').frame; if (p.csys) { if (p.csys.t === 'csys') { const C = ctx.csys.get(p.csys.id); if (C) fr = C.frame; } else fr = ctx.resolvePlane(p.csys) || fr; }
      const mats = (p.rows || []).filter((r) => isFinite(r[0]) && isFinite(r[1]) && (r[0] || r[1])).map((r) => translation(fr.x.clone().multiplyScalar(r[0]).addScaledVector(fr.y, r[1])));
      applyInstances(ctx, f, mats);
    },
  },
  fillPattern: {
    title: 'Fill Pattern', icon: 'fillPattern', kind: 'pattern', uses: () => [],
    defaults: () => ({ face: null, layout: 'Perforation', spacing: 8, stagger: 60, margin: 2, seedType: 'Create seed cut', shape: 'Circle', size: 4, features: [] }),
    pm: () => [
      { title: 'Fill Boundary', fields: [{ type: 'sel', key: 'face', filter: ['planarFace'], icon: 'sel_face', single: true, color: 'c1' }] },
      { title: 'Pattern Layout', fields: [{ type: 'combo', key: 'layout', options: ['Perforation', 'Square', 'Circular', 'Polygon'] }, { type: 'num', key: 'spacing', unit: 'mm', icon: 'depth', min: 0.1 }, { type: 'num', key: 'stagger', unit: 'deg', icon: 'angle', when: (q) => q.layout === 'Perforation' }, { type: 'num', key: 'margin', unit: 'mm', icon: 'offset' }] },
      { title: 'Features and Faces', fields: [{ type: 'radio', key: 'seedType', options: ['Selected features', 'Create seed cut'] }, { type: 'combo', key: 'shape', options: ['Circle', 'Square', 'Diamond', 'Polygon'], when: (q) => q.seedType === 'Create seed cut' }, { type: 'num', key: 'size', unit: 'mm', icon: 'diameter', when: (q) => q.seedType === 'Create seed cut' }, { type: 'sel', key: 'features', filter: ['feature'], icon: 'featTree', color: 'c3', when: (q) => q.seedType !== 'Create seed cut' }] },
    ],
    build(ctx, f) {
      const p = f.p; const R = ctx.faceRef(p.face || {}); if (!R || !R.face.planar) throw new Error('Select a planar fill boundary face');
      const fr = Frame.fromPointNormal(R.face.centroid, R.face.normal); const edges = R.T.edges.filter((e) => e.faces.includes(R.face.id));
      const segs = []; for (const e of edges) { const P = e.closed ? [...e.pts, e.pts[0]] : e.pts; for (let i = 1; i < P.length; i++) segs.push([fr.to2(P[i - 1]), fr.to2(P[i])]); }
      // face triangles for inside test
      const tris = R.face.tris.map((t) => [0, 1, 2].map((k) => fr.to2(R.T.verts[R.T.tv[t * 3 + k]])));
      const inside = (q) => tris.some(([a, b, c]) => { const s1 = v2.cross(v2.sub(b, a), v2.sub(q, a)), s2 = v2.cross(v2.sub(c, b), v2.sub(q, b)), s3 = v2.cross(v2.sub(a, c), v2.sub(q, c)); return (s1 >= 0 && s2 >= 0 && s3 >= 0) || (s1 <= 0 && s2 <= 0 && s3 <= 0); });
      const clear = (q, r) => segs.every(([a, b]) => { const d = v2.sub(b, a); const L2 = v2.dot(d, d) || 1; let t = v2.dot(v2.sub(q, a), d) / L2; t = Math.max(0, Math.min(1, t)); return v2.dist(q, v2.add(a, v2.mul(d, t))) >= r; });
      let mn = [Infinity, Infinity], mx = [-Infinity, -Infinity]; for (const [a] of segs) { mn = [Math.min(mn[0], a[0]), Math.min(mn[1], a[1])]; mx = [Math.max(mx[0], a[0]), Math.max(mx[1], a[1])]; }
      const s = p.spacing; const r = (p.seedType === 'Create seed cut' ? p.size / 2 : 0) + p.margin; const centers = [];
      if (p.layout === 'Circular' || p.layout === 'Polygon') { const c = [(mn[0] + mx[0]) / 2, (mn[1] + mx[1]) / 2]; centers.push(c); for (let ring = 1; ring < 200; ring++) { const rr = ring * s; if (rr > Math.max(mx[0] - mn[0], mx[1] - mn[1])) break; const k = p.layout === 'Polygon' ? 6 * ring : Math.max(6, Math.floor((TAU * rr) / s)); for (let i = 0; i < k; i++) { const a = (i / k) * TAU; centers.push([c[0] + rr * Math.cos(a), c[1] + rr * Math.sin(a)]); } } }
      else { const dy = p.layout === 'Perforation' ? s * Math.sin(rad(p.stagger || 60)) : s; let row = 0; for (let y = mn[1]; y <= mx[1]; y += dy, row++) { const off = p.layout === 'Perforation' && row % 2 ? s * Math.cos(rad(p.stagger || 60)) : 0; for (let x = mn[0] + off; x <= mx[0]; x += s) centers.push([x, y]); } }
      const keep = centers.filter((q) => inside(q) && clear(q, r)).slice(0, 2000); if (!keep.length) throw new Error('No instances fit inside the fill boundary');
      if (p.seedType === 'Create seed cut') {
        const big = ctx.bigSize(); const seeds = []; const h = p.size / 2;
        for (const q of keep) { let pts; if (p.shape === 'Square') pts = [[-h, -h], [h, -h], [h, h], [-h, h]]; else if (p.shape === 'Diamond') pts = [[0, -h], [h, 0], [0, h], [-h, 0]]; else if (p.shape === 'Polygon') pts = Array.from({ length: 6 }, (_, i) => [h * Math.cos((i * TAU) / 6), h * Math.sin((i * TAU) / 6)]); else pts = Array.from({ length: 32 }, (_, i) => [h * Math.cos((i * TAU) / 32), h * Math.sin((i * TAU) / 32)]); seeds.push(synthFace([{ pts: pts.map((a) => [a[0] + q[0], a[1] + q[1]]), ent: 1 }])); }
        const tool = extrudeRegions({ frame: fr, faces: seeds, dir: fr.n.clone().negate(), z0: -1e-3 - 0.5, z1: big, uid: f.uid }); ctx.tools.set(f.uid, [{ geom: tool, op: 'subtract' }]); ctx.cut(tool);
      } else { const base = seedCentroid(ctx, p); const b2 = fr.to2(base); applyInstances(ctx, f, keep.filter((q) => v2.dist(q, b2) > 1e-3).map((q) => translation(fr.to3(q).sub(fr.to3(b2))))); }
    },
  },
  // ======================= other features =======================
  rib: {
    title: 'Rib', icon: 'rib', kind: 'boss', uses: (p) => (p.sketch ? [p.sketch.id] : []),
    defaults: () => ({ sketch: null, t: 2, side: 'Both Sides', dir: 'Parallel to Sketch', flip: false, draft: false, draftA: 1 }),
    pm: () => [{ title: 'Parameters', fields: [{ type: 'sel', key: 'sketch', filter: ['sketch'], icon: 'sketchTree', single: true }, { type: 'radio', key: 'side', options: ['First Side', 'Both Sides', 'Second Side'] }, { type: 'num', key: 't', unit: 'mm', icon: 'depth', min: 0.001 }, { type: 'radio', key: 'dir', options: ['Parallel to Sketch', 'Normal to Sketch'] }, { type: 'check', key: 'flip', label: 'Flip material side' }, { type: 'check', key: 'draft', label: 'Draft on/off' }, { type: 'num', key: 'draftA', unit: 'deg', icon: 'angle', when: (q) => q.draft }] }],
    build(ctx, f) {
      const p = f.p; const S = sketchOf(ctx, p.sketch); const fr = S.frame; if (!ctx.bodies.length) throw new Error('A rib requires an existing body');
      const chains = computeChains(S.sk).filter((c) => !c.closed); if (!chains.length) throw new Error('The rib sketch must contain an open contour');
      const m = meshesOf(ctx); const t = p.t; const [za, zb] = p.side === 'Both Sides' ? [-t / 2, t / 2] : p.side === 'First Side' ? [0, t] : [-t, 0];
      const tools = [];
      for (const c of chains) {
        const pts = c.pts;
        if (p.dir === 'Normal to Sketch') {
          const band = synthFace([{ pts: ccw([...polyOffset2D(pts, za, false), ...polyOffset2D(pts, zb, false).reverse()]), ent: 1 }]);
          const tryDir = (dir) => { let hits = 0, maxD = 0; for (const q of pts) { const h = castAll(m, fr.to3(q), dir); if (h.length) { hits++; maxD = Math.max(maxD, h[0].distance); } } return { hits, maxD }; };
          let dir = fr.n.clone().negate(); let H = tryDir(dir); if (!H.hits || p.flip) { const H2 = tryDir(fr.n.clone()); if (H2.hits && (p.flip || !H.hits)) { dir = fr.n.clone(); H = H2; } }
          if (!H.hits) throw new Error('The rib does not reach the body');
          tools.push(extrudeRegions({ frame: fr, faces: [band], dir, z0: 0, endFn: (q) => { const h = castAll(m, fr.to3(q), dir); return (h.length ? h[0].distance : H.maxD) + 0.05; }, uid: f.uid }));
          continue;
        }
        // parallel to sketch: material grows in-plane perpendicular to the chain until it meets the body
        const N = 48; const samp = []; let L = 0; const acc = [0]; for (let i = 1; i < pts.length; i++) { L += v2.dist(pts[i], pts[i - 1]); acc.push(L); }
        for (let s = 0; s <= N; s++) { const target = (L * s) / N; let j = 0; while (j < acc.length - 2 && acc[j + 1] < target) j++; const u = (target - acc[j]) / ((acc[j + 1] - acc[j]) || 1); const a = pts[j], b = pts[j + 1]; samp.push({ q: v2.lerp(a, b, u), n: v2.perp(v2.norm(v2.sub(b, a))) }); }
        const cast = (sgn) => samp.map(({ q, n }) => { const d3 = fr.to3(v2.add(q, v2.mul(n, sgn))).sub(fr.to3(q)).normalize(); const h = castAll(m, fr.to3(q), d3); return h.length ? h[0].distance : null; });
        let sgn = 1; let D = cast(1); const D2 = cast(-1); const score = (A) => A.filter((x) => x != null).length;
        if (score(D2) > score(D) || (score(D2) === score(D) && avg(D2) < avg(D))) { sgn = -1; D = D2; } if (p.flip) { sgn = -sgn; D = sgn === 1 ? cast(1) : D2; }
        const maxD = Math.max(...D.filter((x) => x != null), 0); if (!maxD) throw new Error('The rib does not reach the body');
        const far = samp.map(({ q, n }, i) => v2.add(q, v2.mul(n, sgn * ((D[i] ?? maxD) + 0.05))));
        const poly = ccw([...samp.map((s) => s.q), ...far.reverse()]);
        tools.push(extrudeRegions({ frame: fr, faces: [synthFace([{ pts: poly, ent: 1 }])], dir: fr.n.clone(), z0: za, z1: zb, uid: f.uid, draft: p.draft ? -rad(p.draftA) : 0 }));
      }
      ctx.tools.set(f.uid, tools.map((g) => ({ geom: g, op: 'union' }))); for (const g of tools) ctx.addBoss(g, true, f.uid, f.name);
    },
  },
  draft: {
    title: 'Draft', icon: 'draft', kind: 'mod', uses: () => [],
    defaults: () => ({ draftType: 'Neutral Plane', angle: 1, neutral: null, faces: [], rev: false }),
    pm: () => [
      { title: 'Type of Draft', fields: [{ type: 'radio', key: 'draftType', options: ['Neutral Plane', 'Parting Line', 'Step Draft'] }] },
      { title: 'Draft Angle', fields: [{ type: 'num', key: 'angle', unit: 'deg', icon: 'angle', min: 0.001, max: 89 }] },
      { title: 'Neutral Plane', fields: [{ type: 'flipsel', key: 'neutral', flip: 'rev', filter: ['planarFace', 'plane'], single: true, color: 'c1' }] },
      { title: 'Faces to Draft', fields: [{ type: 'sel', key: 'faces', filter: ['planarFace'], icon: 'sel_face', color: 'c2' }] },
    ],
    build(ctx, f) {
      const p = f.p; if (p.draftType !== 'Neutral Plane') throw new Error(`${p.draftType} draft is not available; use Neutral Plane`);
      const fr = ctx.resolvePlane(p.neutral); if (!fr) throw new Error('Select a neutral plane'); if (!p.faces?.length) throw new Error('Select faces to draft');
      const N = p.rev ? fr.n.clone().negate() : fr.n.clone(); const D = N.dot(fr.o);
      const byBody = new Map(); for (const r of p.faces) { const R = ctx.faceRef(r); if (R) { if (!byBody.has(R.body)) byBody.set(R.body, []); byBody.get(R.body).push(R.face.id); } }
      for (const [b, ids] of byBody) ctx.replaceBody(b, draftFaces(b.geom, ids, N, D, rad(p.angle)));
    },
    dims: () => [{ key: 'angle', label: 'A', unit: 'deg' }],
  },
  shell: {
    title: 'Shell', icon: 'shell', kind: 'mod', uses: () => [],
    defaults: () => ({ t: 1, faces: [], outward: false }),
    pm: () => [{ title: 'Parameters', fields: [{ type: 'num', key: 't', unit: 'mm', icon: 'depth', min: 0.001 }, { type: 'sel', key: 'faces', filter: ['face'], icon: 'sel_face', color: 'c1' }, { type: 'check', key: 'outward', label: 'Shell outward' }, { type: 'check', key: 'showPreview', label: 'Show preview' }] }, { title: 'Multi-thickness Settings', collapsed: true, fields: [{ type: 'info', text: 'All faces use the same thickness.' }] }],
    build(ctx, f) {
      const p = f.p; let body = null; const rm = new Set();
      for (const r of p.faces || []) { const R = ctx.faceRef(r); if (R) { body = body || R.body; rm.add(R.face.id); } }
      body = body || ctx.bodies[0]; if (!body) throw new Error('There is no body to shell'); const t = p.t;
      const innerId = (fid) => FACE(f.uid, 16 + 2 * ((fid % 4096) % 1000)); let g = null; const X = kernel() && brepOf(body.geom);
      if (X && !p.outward && X.faces.length > KNURLED) { const Y = shellUnderRounds(ctx, f, body, X, rm, t, innerId, true); if (Y) g = meshExact(Y);
        else { const L = ctx.doc?.features || [], at = L.findIndex((x) => x.uid === f.uid), k = L.findIndex((x) => x.type === 'knurl' && !x.suppressed && (ctx.featBodies.get(x.uid) || []).includes(body.id)); if (k >= 0 && (at < 0 || k < at)) throw new Error(`The shell could not be made on this knurled part. Place ${f.name} right after ${L[k].name} in the tree, before the features that follow it, or try another thickness`); } /* the engine's own shell of a big knurl does not end */ }
      if (X && !g) { try { g = meshExact(shellExact(X, rm, t, !!p.outward, innerId)); } catch (e) { if (!p.outward) { const Y = shellUnderRounds(ctx, f, body, X, rm, t, innerId) || shellBeforeCuts(ctx, f, body, X, rm, t, innerId); if (Y) g = meshExact(Y); }
        if (!g) { /* no approximate mesh shell on an exact part: on the user's holder part it made every later cut run on the mesh, rebuilds took 2 minutes and iPadOS closed the app */
          console.warn(`${f.name}: exact shell failed`, e); const doc = ctx.doc, i = doc?.features.findIndex((x) => x.uid === f.uid) ?? -1 /* by uid: the panel's preview builds a copy of the feature */;
          const rounds = i < 0 ? [] : doc.features.slice(0, i).filter((g2) => !g2.suppressed && (g2.type === 'fillet' || g2.type === 'chamfer') && (ctx.featBodies.get(g2.uid) || []).includes(body.id)).map((g2) => g2.name);
          throw new Error(`The shell could not be made on this part (the kernel's result was invalid).${rounds.length ? ` Rounded edges before the shell often cause this: move ${rounds.join(', ')} after ${f.name}, or suppress ${rounds.length > 1 ? 'them' : 'it'}.` : ' Try another thickness, or other faces to remove.'}`); } } } /* exact first: sharp inner corners, no walls poking through */
      if (!g) g = shellSolid(body.geom, rm, t, !!p.outward, innerId);
      if (isEmpty(g)) throw new Error('Shell failed: the thickness may be too large for the model'); ctx.replaceBody(body, g);
    },
    dims: () => [{ key: 't', label: 'T', unit: 'mm' }],
  },
  wrap: {
    title: 'Wrap', icon: 'wrap', kind: 'mod', uses: (p) => (p.sketch ? [p.sketch.id] : []),
    defaults: () => ({ wrapType: 'Emboss', sketch: null, face: null, t: 1, rev: false }),
    pm: () => [{ title: 'Wrap Type', fields: [{ type: 'radio', key: 'wrapType', options: ['Emboss', 'Deboss', 'Scribe'] }] }, { title: 'Wrap Parameters', fields: [{ type: 'sel', key: 'sketch', filter: ['sketch'], icon: 'sketchTree', single: true, color: 'c1', label: 'Source Sketch' }, { type: 'sel', key: 'face', filter: ['face'], icon: 'sel_face', single: true, color: 'c2', label: 'Face for Wrap Sketch' }, { type: 'num', key: 't', unit: 'mm', icon: 'depth', min: 0.001, when: (q) => q.wrapType !== 'Scribe' }, { type: 'check', key: 'rev', label: 'Reverse direction' }] }],
    build(ctx, f) {
      const p = f.p; const { S, faces } = profileFaces(ctx, p.sketch, null); if (!faces.length) throw new Error('The wrap sketch must contain closed contours');
      const R = ctx.faceRef(p.face || {}); if (!R) throw new Error('Select a face'); const big = ctx.bigSize(); const body = R.body;
      const prism = extrudeRegions({ frame: S.frame, faces, dir: S.frame.n, z0: -big, z1: big, uid: f.uid });
      const t = p.wrapType === 'Scribe' ? 0.02 : p.t; const emb = p.wrapType === 'Emboss' ? !p.rev : !!p.rev;
      const grown = cleanup(orient(offsetSolid(body.geom, (fid) => (fid === R.face.id ? (emb ? t : -t) : emb ? -0.01 : 0.01))));
      let g; if (emb) { const tool = csg(grown, prism, 'intersect'); g = csg(body.geom, tool, 'union'); } else { const tool = csg(prism, csg(body.geom, grown, 'subtract'), 'intersect'); g = csg(body.geom, tool, 'subtract'); }
      ctx.replaceBody(body, g);
    },
  },
  intersect: {
    title: 'Intersect', icon: 'intersect', kind: 'mod', uses: () => [],
    defaults: () => ({ bodies: [], mode: 'Create intersection', merge: true }),
    pm: () => [{ title: 'Selections', fields: [{ type: 'sel', key: 'bodies', filter: ['body'], icon: 'solidBodies', color: 'c1' }, { type: 'radio', key: 'mode', options: ['Create intersection', 'Create internal regions', 'Create both'] }] }, { title: 'Options', fields: [{ type: 'check', key: 'merge', label: 'Merge result' }] }],
    build(ctx, f) {
      const bs = (f.p.bodies || []).map((r) => ctx.bodies.find((b) => b.id === r.id)).filter(Boolean); if (bs.length < 2) throw new Error('Select at least two bodies');
      let common = bs[0].geom; for (const b of bs.slice(1)) common = csg(common, b.geom, 'intersect'); if (isEmpty(common)) throw new Error('The selected bodies do not intersect');
      const out = []; if (f.p.mode !== 'Create intersection') for (const b of bs) { const r = csg(b.geom, common, 'subtract'); if (!isEmpty(r)) out.push(r); }
      if (f.p.mode !== 'Create internal regions') out.push(common);
      ctx.bodies = ctx.bodies.filter((b) => !bs.includes(b)); out.forEach((g, i) => ctx.bodies.push({ id: `${f.uid}-${i}`, geom: g, name: f.name, uid: f.uid }));
    },
  },
  moveBody: {
    title: 'Body-Move/Copy', icon: 'moveCopyBodies', kind: 'mod', uses: () => [],
    defaults: () => ({ bodies: [], copy: false, n: 1, dx: 0, dy: 0, dz: 0, rx: 0, ry: 0, rz: 0, axis: null, ang: 0 }),
    pm: (p) => [{ title: 'Bodies to Move/Copy', fields: [{ type: 'sel', key: 'bodies', filter: ['body'], icon: 'solidBodies', color: 'c1' }, { type: 'check', key: 'copy', label: 'Copy' }, { type: 'int', key: 'n', icon: 'copy', min: 1, when: (q) => q.copy }] }, { title: 'Translate', fields: [{ type: 'num', key: 'dx', unit: 'mm', label: 'ΔX' }, { type: 'num', key: 'dy', unit: 'mm', label: 'ΔY' }, { type: 'num', key: 'dz', unit: 'mm', label: 'ΔZ' }] }, { title: 'Rotate about its middle', fields: ['x', 'y', 'z'].map((a) => ({ type: 'num', key: 'r' + a, unit: 'deg', label: `About ${a.toUpperCase()}` })) }, { title: 'Rotate about an axis', collapsed: !p?.axis, fields: [{ type: 'sel', key: 'axis', filter: ['axis', 'edge', 'skline'], icon: 'refAxis', single: true, optional: true }, { type: 'num', key: 'ang', unit: 'deg', icon: 'angle' }] }],
    build(ctx, f) {
      const p = f.p; let bs = (p.bodies || []).map((r) => ctx.bodies.find((b) => b.id === r.id)).filter(Boolean); if (!bs.length && !p.bodies?.length && ctx.bodies.length === 1) bs = [...ctx.bodies]; /* the only body needs no picking */ if (!bs.length) throw new Error('Select bodies');
      let M = translation(new THREE.Vector3(p.dx, p.dy, p.dz)); const A = p.axis ? ctx.resolveAxis(p.axis) : null; if (A && p.ang) M = M.multiply(rotationAbout(A.p, A.d, rad(p.ang))); if (p.rx || p.ry || p.rz) M = M.multiply(about(boxAll(bs).getCenter(new THREE.Vector3()), rotation(p)));
      for (const b of bs) {
        if (p.copy) { let Mi = new THREE.Matrix4(); for (let i = 1; i <= Math.max(1, p.n); i++) { Mi = Mi.clone().multiply(M); ctx.bodies.push({ id: `${f.uid}-${i}-${b.id}`, geom: placed(b.geom, Mi, (x) => FACE(f.uid, ((x % 4096) % 256) + 256 * (i % 16))), name: f.name, uid: f.uid }); } }
        else ctx.replaceBody(b, placed(b.geom, M));
      }
    },
  },
  // ======================= the STL tab (stlfeatures.js) =======================
  ...STL_FEATURES,
  // ======================= reference geometry =======================
  plane: {
    title: 'Plane', icon: 'refPlane', kind: 'ref', uses: () => [],
    defaults: () => ({ r1: null, c1: 'Offset distance', v1: 10, flip1: false, count: 1, r2: null, c2: 'Coincident', v2: 45, r3: null, c3: 'Coincident' }),
    pm: () => [
      { title: 'First Reference', fields: [{ type: 'sel', key: 'r1', filter: ['plane', 'planarFace', 'edge', 'skline', 'axis', 'vertex', 'point', 'skpt'], single: true, color: 'c1' }, { type: 'combo', key: 'c1', options: ['Offset distance', 'Parallel', 'Perpendicular', 'Coincident', 'At angle', 'Mid Plane'] }, { type: 'num', key: 'v1', unit: (q) => (q.c1 === 'At angle' ? 'deg' : 'mm'), icon: (q) => (q.c1 === 'At angle' ? 'angle' : 'depth'), when: (q) => q.c1 === 'Offset distance' || q.c1 === 'At angle' }, { type: 'check', key: 'flip1', label: 'Flip offset' }, { type: 'int', key: 'count', icon: 'linPattern', min: 1, when: (q) => q.c1 === 'Offset distance' }] },
      { title: 'Second Reference', fields: [{ type: 'sel', key: 'r2', filter: ['plane', 'planarFace', 'edge', 'skline', 'axis', 'vertex', 'point', 'skpt'], single: true, color: 'c2' }, { type: 'combo', key: 'c2', options: ['Coincident', 'Parallel', 'Perpendicular', 'Mid Plane'] }] },
      { title: 'Third Reference', fields: [{ type: 'sel', key: 'r3', filter: ['plane', 'planarFace', 'vertex', 'point', 'skpt', 'edge'], single: true, color: 'c3' }] },
    ],
    build(ctx, f) {
      const p = f.p; if (!p.r1) throw new Error('Select a first reference');
      const kind = (r) => (!r ? null : r.t === 'plane' || r.t === 'face' ? 'plane' : r.t === 'edge' || r.t === 'skent' || r.t === 'axis' ? 'line' : 'point');
      const k1 = kind(p.r1), k2 = kind(p.r2), k3 = kind(p.r3); const out = [];
      const planeOf = (r) => ctx.resolvePlane(r); const pointOf = (r) => ctx.resolvePoint(r); const lineOf = (r) => ctx.resolveAxis(r);
      if (k1 === 'plane' && (p.c1 === 'Mid Plane' || p.c2 === 'Mid Plane') && k2 === 'plane') { const a = planeOf(p.r1), b = planeOf(p.r2); const n = a.n.dot(b.n) < 0 ? b.n.clone().negate() : b.n; const o = a.o.clone().add(b.o.clone().addScaledVector(n, 0)).multiplyScalar(0.5); const nn = a.n.clone().add(n).normalize(); const oo = o.clone().addScaledVector(nn, (a.o.clone().sub(o).dot(nn) + b.o.clone().sub(o).dot(nn)) / 2); out.push(Frame.fromPointNormal(oo, nn)); }
      else if (k1 === 'plane' && p.c1 === 'At angle' && k2 === 'line') { const a = planeOf(p.r1), L = lineOf(p.r2); const n = a.n.clone().applyAxisAngle(L.d, rad(p.v1) * (p.flip1 ? -1 : 1)); out.push(Frame.fromPointNormal(L.p, n)); }
      else if (k1 === 'plane' && k2 === 'point') { const a = planeOf(p.r1), q = pointOf(p.r2); out.push(Frame.fromPointNormal(q, a.n, a.x)); }
      else if (k1 === 'plane' && k2 === 'line' && (p.c1 === 'Perpendicular' || p.c2 === 'Coincident')) { const a = planeOf(p.r1), L = lineOf(p.r2); const n = L.d.clone().cross(a.n).normalize(); out.push(Frame.fromPointNormal(L.p, n)); }
      else if (k1 === 'plane') { const a = planeOf(p.r1); const cnt = Math.max(1, p.c1 === 'Offset distance' ? p.count || 1 : 1); for (let i = 1; i <= cnt; i++) { const d = p.c1 === 'Offset distance' ? p.v1 * i * (p.flip1 ? -1 : 1) : 0; out.push(new Frame(a.o.clone().addScaledVector(a.n, d), a.x, a.y, a.n)); } }
      else if (k1 === 'point' && k2 === 'point' && k3 === 'point') { const A = pointOf(p.r1), B = pointOf(p.r2), C = pointOf(p.r3); const n = B.clone().sub(A).cross(C.clone().sub(A)); if (n.lengthSq() < 1e-12) throw new Error('The points are collinear'); out.push(Frame.fromPointNormal(A, n.normalize())); }
      else if (k1 === 'line' && k2 === 'point') { const L = lineOf(p.r1), q = pointOf(p.r2); if (p.c1 === 'Perpendicular') out.push(Frame.fromPointNormal(q, L.d)); else { const n = L.d.clone().cross(q.clone().sub(L.p)); if (n.lengthSq() < 1e-12) throw new Error('The point lies on the line'); out.push(Frame.fromPointNormal(L.p, n.normalize())); } }
      else if (k1 === 'point' && k2 === 'line') { const L = lineOf(p.r2), q = pointOf(p.r1); out.push(Frame.fromPointNormal(q, L.d)); }
      else if (k1 === 'line' && k2 === 'line') { const A = lineOf(p.r1), B = lineOf(p.r2); const n = A.d.clone().cross(B.d); if (n.lengthSq() < 1e-10) throw new Error('Lines are parallel'); out.push(Frame.fromPointNormal(A.p, n.normalize())); }
      else if (k1 === 'line') { const L = lineOf(p.r1); out.push(Frame.fromPointNormal(L.p, L.d)); }
      else throw new Error('These references do not define a plane');
      out.forEach((fr, i) => ctx.planes.set(i === 0 ? f.uid : `${f.uid}-${i}`, { id: i === 0 ? f.uid : `${f.uid}-${i}`, name: i === 0 ? f.name : `${f.name}(${i + 1})`, frame: fr, uid: f.uid }));
    },
    dims: (p) => (p.c1 === 'Offset distance' ? [{ key: 'v1', label: 'D', unit: 'mm' }] : []),
  },
  axis: {
    title: 'Axis', icon: 'refAxis', kind: 'ref', uses: () => [],
    defaults: () => ({ mode: 'One Line/Edge/Axis', refs: [] }),
    pm: () => [{ title: 'Selections', fields: [{ type: 'sel', key: 'refs', filter: ['edge', 'skline', 'axis', 'plane', 'planarFace', 'face', 'vertex', 'point', 'skpt'], color: 'c1' }, { type: 'radio', key: 'mode', options: ['One Line/Edge/Axis', 'Two Planes', 'Two Points/Vertices', 'Cylindrical/Conical Face', 'Point and Face/Plane'] }] }],
    build(ctx, f) {
      const p = f.p; const R = p.refs || []; let ax = null;
      if (p.mode === 'Two Planes') { const a = ctx.resolvePlane(R[0]), b = ctx.resolvePlane(R[1]); const d = a.n.clone().cross(b.n); if (d.lengthSq() < 1e-10) throw new Error('The planes are parallel'); d.normalize(); const n1 = a.n, n2 = b.n; const d1 = n1.dot(a.o), d2 = n2.dot(b.o); const n1n2 = n1.dot(n2); const det = 1 - n1n2 * n1n2; const c1 = (d1 - d2 * n1n2) / det, c2 = (d2 - d1 * n1n2) / det; ax = { p: n1.clone().multiplyScalar(c1).addScaledVector(n2, c2), d }; }
      else if (p.mode === 'Two Points/Vertices') { const a = ctx.resolvePoint(R[0]), b = ctx.resolvePoint(R[1]); if (!a || !b) throw new Error('Select two points'); ax = { p: a, d: b.clone().sub(a).normalize() }; }
      else if (p.mode === 'Point and Face/Plane') { const q = ctx.resolvePoint(R.find((r) => r.t === 'vertex' || r.t === 'point' || r.t === 'skpt')); const fr = ctx.resolvePlane(R.find((r) => r.t === 'plane' || r.t === 'face')); if (!q || !fr) throw new Error('Select a point and a plane'); ax = { p: q, d: fr.n.clone() }; }
      else { ax = ctx.resolveAxis(R[0]); }
      if (!ax) throw new Error('Select references for the axis'); ctx.axes.set(f.uid, { id: f.uid, name: f.name, ...ax, uid: f.uid });
    },
  },
  csys: {
    title: 'Coordinate System', icon: 'csys', kind: 'ref', uses: () => [],
    defaults: () => ({ origin: null, xr: null, yr: null }),
    pm: () => [{ title: 'Selections', fields: [{ type: 'sel', key: 'origin', filter: ['vertex', 'point', 'skpt'], single: true, icon: 'origin', label: 'Origin' }, { type: 'sel', key: 'xr', filter: ['edge', 'skline', 'axis'], single: true, icon: 'dirArrow', label: 'X Axis Direction' }, { type: 'sel', key: 'yr', filter: ['edge', 'skline', 'axis'], single: true, icon: 'dirArrow', label: 'Y Axis Direction' }] }],
    build(ctx, f) { const o = ctx.resolvePoint(f.p.origin) || new THREE.Vector3(); const x = (f.p.xr && ctx.resolveDir(f.p.xr)) || new THREE.Vector3(1, 0, 0); let y = (f.p.yr && ctx.resolveDir(f.p.yr)) || new THREE.Vector3(0, 1, 0); y = y.clone().addScaledVector(x, -y.dot(x)).normalize(); ctx.csys.set(f.uid, { id: f.uid, name: f.name, frame: new Frame(o, x, y) }); },
  },
  point: {
    title: 'Point', icon: 'refPoint', kind: 'ref', uses: () => [],
    defaults: () => ({ mode: 'Arc Center', refs: [], dist: 10 }),
    pm: () => [{ title: 'Selections', fields: [{ type: 'sel', key: 'refs', filter: ['edge', 'face', 'plane', 'vertex', 'skpt', 'skent'], color: 'c1' }, { type: 'radio', key: 'mode', options: ['Arc Center', 'Center of Face', 'Intersection', 'Projection', 'On Point', 'Along curve distance'] }, { type: 'num', key: 'dist', unit: 'mm', icon: 'depth', when: (q) => q.mode === 'Along curve distance' }] }],
    build(ctx, f) {
      const p = f.p; const R = p.refs || []; let q = null;
      if (p.mode === 'Arc Center') q = ctx.resolvePoint(R[0]);
      else if (p.mode === 'Center of Face') { const F = ctx.faceRef(R[0] || {}); q = F ? F.face.centroid.clone() : null; }
      else if (p.mode === 'Intersection') { const a = ctx.resolveAxis(R[0]), b = ctx.resolveAxis(R[1]); if (a && b) { const w = a.p.clone().sub(b.p); const A = a.d.dot(a.d), B = a.d.dot(b.d), C = b.d.dot(b.d), D = a.d.dot(w), E = b.d.dot(w); const den = A * C - B * B; if (Math.abs(den) > 1e-10) q = a.p.clone().addScaledVector(a.d, (B * E - C * D) / den); } }
      else if (p.mode === 'Projection') { const pt = ctx.resolvePoint(R.find((r) => r.t === 'vertex' || r.t === 'skpt')); const fr = ctx.resolvePlane(R.find((r) => r.t === 'plane' || r.t === 'face')); if (pt && fr) q = pt.clone().addScaledVector(fr.n, -fr.dist(pt)); }
      else if (p.mode === 'On Point') q = ctx.resolvePoint(R[0]);
      else if (p.mode === 'Along curve distance') { const C = ctx.resolveCurve(R[0]); if (C) { let s = p.dist; for (let i = 1; i < C.pts.length; i++) { const L = C.pts[i].distanceTo(C.pts[i - 1]); if (s <= L) { q = C.pts[i - 1].clone().lerp(C.pts[i], s / L); break; } s -= L; } if (!q) q = C.pts[C.pts.length - 1].clone(); } }
      if (!q) throw new Error('Select valid references for the point'); ctx.points.set(f.uid, { id: f.uid, name: f.name, p: q });
    },
  },
  com: {
    title: 'Center of Mass', icon: 'centerMass', kind: 'ref', uses: () => [], defaults: () => ({}), pm: () => [{ title: 'Center of Mass', fields: [{ type: 'info', text: 'The center of mass of all solid bodies (uniform density). It updates when the model changes.' }] }],
    build(ctx, f) {
      let V = 0; const c = new THREE.Vector3();
      for (const b of ctx.bodies) { const p = b.geom.attributes.position.array; for (let i = 0; i < p.length; i += 9) { const v = (p[i] * (p[i + 4] * p[i + 8] - p[i + 5] * p[i + 7]) - p[i + 1] * (p[i + 3] * p[i + 8] - p[i + 5] * p[i + 6]) + p[i + 2] * (p[i + 3] * p[i + 7] - p[i + 4] * p[i + 6])) / 6; V += v; c.x += (v * (p[i] + p[i + 3] + p[i + 6])) / 4; c.y += (v * (p[i + 1] + p[i + 4] + p[i + 7])) / 4; c.z += (v * (p[i + 2] + p[i + 5] + p[i + 8])) / 4; } }
      if (Math.abs(V) < 1e-9) throw new Error('There is no solid body'); ctx.points.set(f.uid, { id: f.uid, name: f.name, p: c.divideScalar(V), com: true });
    },
  },
  // ======================= curves =======================
  helix: {
    title: 'Helix/Spiral', icon: 'helix', kind: 'curve', uses: (p) => (p.sketch ? [p.sketch.id] : []),
    defaults: () => ({ sketch: null, defBy: 'Pitch and Revolution', pitch: 5, revs: 4, height: 20, start: 0, rev: false, cw: false, taper: false, taperA: 5, taperOut: false }),
    pm: () => [{ title: 'Defined By', fields: [{ type: 'combo', key: 'defBy', options: ['Pitch and Revolution', 'Height and Revolution', 'Height and Pitch', 'Spiral'] }, { type: 'sel', key: 'sketch', filter: ['sketch'], single: true, icon: 'circle', label: 'Circle sketch' }] }, { title: 'Parameters', fields: [{ type: 'radio', key: 'pitchType', options: ['Constant pitch'] }, { type: 'num', key: 'height', unit: 'mm', label: 'Height:', when: (q) => q.defBy.startsWith('Height') }, { type: 'num', key: 'pitch', unit: 'mm', label: 'Pitch:', when: (q) => q.defBy !== 'Height and Revolution' }, { type: 'num', key: 'revs', unit: '', label: 'Revolutions:', when: (q) => q.defBy !== 'Height and Pitch' }, { type: 'check', key: 'rev', label: 'Reverse direction' }, { type: 'num', key: 'start', unit: 'deg', label: 'Start angle:' }, { type: 'radio', key: 'turn', options: ['Clockwise', 'Counterclockwise'], map: { Clockwise: true, Counterclockwise: false }, bind: 'cw' }] }, { title: 'Taper Helix', check: 'taper', fields: [{ type: 'num', key: 'taperA', unit: 'deg', icon: 'angle' }, { type: 'check', key: 'taperOut', label: 'Taper outward' }] }],
    build(ctx, f) {
      const p = f.p; const S = sketchOf(ctx, p.sketch); const c = S.sk.entities().find((e) => e.type === 'circle'); if (!c) throw new Error('The helix sketch must contain one circle');
      const ctr = S.sk.xy(c.c), r0 = S.sk.P[c.r]; let pitch = p.pitch, revs = p.revs; if (p.defBy === 'Height and Revolution') pitch = p.height / revs; if (p.defBy === 'Height and Pitch') revs = p.height / pitch;
      const N = Math.ceil(revs * 72); const pts = []; const dz = p.rev ? -1 : 1; const sgn = p.cw ? -1 : 1; const tan = p.taper ? Math.tan(rad(p.taperA)) * (p.taperOut ? 1 : -1) : 0;
      for (let i = 0; i <= N; i++) { const t = (i / N) * revs; const a = rad(p.start) + sgn * t * TAU; const z = p.defBy === 'Spiral' ? 0 : t * pitch * dz; const r = p.defBy === 'Spiral' ? r0 + t * pitch : r0 + Math.abs(z) * tan; pts.push(S.frame.to3([ctr[0] + r * Math.cos(a), ctr[1] + r * Math.sin(a)]).addScaledVector(S.frame.n, z)); }
      ctx.curves.set(f.uid, { id: f.uid, name: f.name, pts, closed: false });
    },
  },
  splitLine: {
    title: 'Split Line', icon: 'splitLine', kind: 'curve', uses: (p) => (p.sketch ? [p.sketch.id] : []),
    defaults: () => ({ splitType: 'Projection', sketch: null, faces: [], single: false, rev: false }),
    pm: () => [{ title: 'Type of Split', fields: [{ type: 'radio', key: 'splitType', options: ['Silhouette', 'Projection', 'Intersection'] }] }, { title: 'Selections', fields: [{ type: 'sel', key: 'sketch', filter: ['sketch'], single: true, icon: 'sketchTree', color: 'c1', label: 'Sketch to Project' }, { type: 'sel', key: 'faces', filter: ['face'], icon: 'sel_face', color: 'c2', label: 'Faces to Split' }, { type: 'check', key: 'single', label: 'Single direction' }, { type: 'check', key: 'rev', label: 'Reverse direction' }] }],
    build(ctx, f) {
      const p = f.p; if (p.splitType !== 'Projection') throw new Error(`${p.splitType} split lines are not available; use Projection`);
      const { S, faces } = profileFaces(ctx, p.sketch, null); if (!faces.length) throw new Error('The split sketch needs closed contours'); const big = ctx.bigSize();
      const prism = extrudeRegions({ frame: S.frame, faces, dir: S.frame.n, z0: p.single ? (p.rev ? 0 : -big) : -big, z1: p.single ? (p.rev ? big : 0) : big, uid: f.uid });
      const targets = new Set((p.faces || []).map((r) => r.fid)); const pf = (x) => faceFeature(x) === f.uid;
      for (const b of ctx.bodies) {
        const inn = csg(b.geom, prism, 'intersect'), out = csg(b.geom, prism, 'subtract'); if (isEmpty(inn)) continue;
        const keep = (g, inside) => { const P = g.attributes.position.array, F = g.attributes.faceId.array; const pp = [], ff = []; for (let i = 0; i < F.length; i += 3) { if (pf(F[i])) continue; let id = F[i]; if (inside && (!targets.size || targets.has(id))) id = FACE(f.uid, 100 + ((id % 4096) % 1000)); pp.push(...P.slice(i * 3, i * 3 + 9)); ff.push(id, id, id); } return { pp, ff }; };
        const A = keep(inn, true), B = keep(out, false); ctx.replaceBody(b, cleanup(makeGeom([...A.pp, ...B.pp], [...A.ff, ...B.ff])));
      }
    },
  },
  projCurve: {
    title: 'Curve', icon: 'projCurve', kind: 'curve', uses: (p) => (p.sketch ? [p.sketch.id] : []),
    defaults: () => ({ projType: 'Sketch on faces', sketch: null, faces: [], rev: false }),
    pm: () => [{ title: 'Selections', fields: [{ type: 'radio', key: 'projType', options: ['Sketch on sketch', 'Sketch on faces'] }, { type: 'sel', key: 'sketch', filter: ['sketch'], single: true, icon: 'sketchTree', color: 'c1' }, { type: 'sel', key: 'faces', filter: ['face'], icon: 'sel_face', color: 'c2', when: (q) => q.projType === 'Sketch on faces' }, { type: 'sel', key: 'sketch2', filter: ['sketch'], single: true, icon: 'sketchTree', color: 'c2', when: (q) => q.projType === 'Sketch on sketch' }, { type: 'check', key: 'rev', label: 'Reverse projection' }] }],
    build(ctx, f) {
      const p = f.p; const S = sketchOf(ctx, p.sketch); const chains = computeChains(S.sk); const out = [];
      if (p.projType === 'Sketch on sketch') { // intersection of the two sketch extrusions
        const S2 = sketchOf(ctx, p.sketch2); const ch2 = computeChains(S2.sk)[0]; if (!ch2) throw new Error('Second sketch is empty');
        for (const c of chains) { const pts = []; for (const q of c.pts) { const P = S.frame.to3(q); // move along S.n until we hit the extruded curve of S2
          let best = null; for (let i = 1; i < ch2.pts.length; i++) { const a = S2.frame.to3(ch2.pts[i - 1]), b = S2.frame.to3(ch2.pts[i]); const n2 = b.clone().sub(a).cross(S2.frame.n).normalize(); const den = n2.dot(S.frame.n); if (Math.abs(den) < 1e-9) continue; const t = a.clone().sub(P).dot(n2) / den; const X = P.clone().addScaledVector(S.frame.n, t); const u = X.clone().sub(a).dot(b.clone().sub(a)) / a.distanceToSquared(b); if (u >= -1e-6 && u <= 1 + 1e-6 && (!best || Math.abs(t) < Math.abs(best.t))) best = { X, t }; }
          if (best) pts.push(best.X); } if (pts.length > 1) out.push(pts); }
      } else {
        const meshes = (p.faces?.length ? [...new Set(p.faces.map((r) => ctx.faceRef(r)?.body).filter(Boolean))] : ctx.bodies).map((b) => rayMesh(b.geom)); const fids = new Set((p.faces || []).map((r) => r.fid));
        const dir = p.rev ? S.frame.n.clone() : S.frame.n.clone().negate();
        for (const c of chains) { const pts = []; for (const q of c.pts) { const P = S.frame.to3(q).addScaledVector(dir, -ctx.bigSize()); const h = castAll(meshes, P, dir).find((x) => !fids.size || fids.has(x.object.geometry.attributes.faceId.array[x.face.a])); if (h) pts.push(h.point.clone()); } if (pts.length > 1) out.push(pts); }
      }
      if (!out.length) throw new Error('The projection does not hit the selected faces');
      ctx.curves.set(f.uid, { id: f.uid, name: f.name, pts: out[0], closed: chains[0]?.closed, all: out });
    },
  },
  compCurve: {
    title: 'CompCurve', icon: 'compCurve', kind: 'curve', uses: () => [], defaults: () => ({ items: [] }),
    pm: () => [{ title: 'Entities to Join', fields: [{ type: 'sel', key: 'items', filter: ['edge', 'skent', 'curve'], color: 'c1' }] }],
    build(ctx, f) {
      const segs = (f.p.items || []).map((r) => ctx.resolveCurve(r.t === 'skent' ? { t: 'skent', id: r.id, e: r.e } : r)).filter(Boolean).map((c) => c.pts); if (!segs.length) throw new Error('Select edges or sketch segments');
      let pts = segs.shift(); let guard = 0;
      while (segs.length && guard++ < 1000) { const end = pts[pts.length - 1], st = pts[0]; let k = segs.findIndex((s) => s[0].distanceTo(end) < 1e-3 || s[s.length - 1].distanceTo(end) < 1e-3 || s[0].distanceTo(st) < 1e-3 || s[s.length - 1].distanceTo(st) < 1e-3); if (k < 0) throw new Error('The entities are not connected'); let s = segs.splice(k, 1)[0]; if (s[0].distanceTo(end) < 1e-3) pts = pts.concat(s.slice(1)); else if (s[s.length - 1].distanceTo(end) < 1e-3) pts = pts.concat(s.slice().reverse().slice(1)); else if (s[s.length - 1].distanceTo(st) < 1e-3) pts = s.concat(pts.slice(1)); else pts = s.slice().reverse().concat(pts.slice(1)); }
      const closed = pts.length > 2 && pts[0].distanceTo(pts[pts.length - 1]) < 1e-3; if (closed) pts.pop();
      ctx.curves.set(f.uid, { id: f.uid, name: f.name, pts, closed });
    },
  },
  xyzCurve: {
    title: 'Curve', icon: 'xyzCurve', kind: 'curve', uses: () => [], defaults: () => ({ rows: [[0, 0, 0], [20, 10, 0], [40, 0, 10]], closed: false }),
    pm: () => [{ title: 'Curve File', fields: [{ type: 'table', key: 'rows', cols: ['X', 'Y', 'Z'] }, { type: 'check', key: 'closed', label: 'Closed curve' }] }],
    build(ctx, f) { const P = (f.p.rows || []).filter((r) => r.every(isFinite)).map((r) => new THREE.Vector3(...r)); if (P.length < 2) throw new Error('Enter at least two points'); ctx.curves.set(f.uid, { id: f.uid, name: f.name, pts: spline3(P, f.p.closed), closed: !!f.p.closed }); },
  },
  refPtsCurve: {
    title: 'Curve', icon: 'refPtsCurve', kind: 'curve', uses: () => [], defaults: () => ({ items: [], closed: false }),
    pm: () => [{ title: 'Through Points', fields: [{ type: 'sel', key: 'items', filter: ['vertex', 'point', 'skpt'], color: 'c1', ordered: true }, { type: 'check', key: 'closed', label: 'Closed curve' }] }],
    build(ctx, f) { const P = (f.p.items || []).map((r) => ctx.resolvePoint(r)).filter(Boolean); if (P.length < 2) throw new Error('Select at least two points'); ctx.curves.set(f.uid, { id: f.uid, name: f.name, pts: P.length > 2 ? spline3(P, f.p.closed) : P, closed: !!f.p.closed }); },
  },
};

function spline3(P, closed) {
  const out = []; const n = P.length; const segs = closed ? n : n - 1; const at = (i) => (closed ? P[(i + n) % n] : P[Math.max(0, Math.min(n - 1, i))]);
  for (let i = 0; i < segs; i++) { const p0 = at(i - 1), p1 = at(i), p2 = at(i + 1), p3 = at(i + 2); for (let k = 0; k < 16; k++) { const t = k / 16, t2 = t * t, t3 = t2 * t; out.push(new THREE.Vector3().addScaledVector(p0, -0.5 * t3 + t2 - 0.5 * t).addScaledVector(p1, 1.5 * t3 - 2.5 * t2 + 1).addScaledVector(p2, -1.5 * t3 + 2 * t2 + 0.5 * t).addScaledVector(p3, 0.5 * t3 - 0.5 * t2)); } }
  if (!closed) out.push(P[n - 1].clone()); return out;
}
function avg(a) { const v = a.filter((x) => x != null); return v.length ? v.reduce((s, x) => s + x, 0) / v.length : Infinity; }

// ---------------- shared PM groups ----------------
function thinGroup() { return { title: 'Thin Feature', check: 'thin', fields: [{ type: 'flip', key: 'thinRev', icon: 'reverse', combo: { key: 'thinType', options: ['One-Direction', 'Mid-Plane', 'Two-Direction'] } }, { type: 'num', key: 'thinT1', unit: 'mm', icon: 'depth', min: 0.001 }, { type: 'num', key: 'thinT2', unit: 'mm', icon: 'depth', when: (q) => q.thinType === 'Two-Direction' }] }; }
function contourGroup() { return { title: 'Selected Contours', collapsed: true, fields: [{ type: 'sel', key: 'contours', filter: ['region'], icon: 'shadedContours', color: 'c1' }] }; }
/** Splines (and conics, B-splines, partial ellipses) as one smooth face each: on for features made from 2026.11.23d, off for older ones so their faces, and what refers to them, stay as they were. */
function splineGroup() { return { title: 'Splines', collapsed: true, fields: [{ type: 'check', key: 'smooth', label: 'Splines as smooth faces' }, { type: 'info', text: 'Off: each spline is many narrow flat faces, as in parts made before this option. Turning it on can move sketch lines tied to those faces.' }] }; }
function mergeGroup() { return { title: 'Merge', hidden: true, fields: [] }; }
function extrudePM(p, cut) {
  const ends = cut ? CUT1 : END1;
  const needRef = (k) => ['Up To Vertex', 'Up To Surface', 'Offset From Surface'].includes(k);
  return [
    { title: 'From', fields: [{ type: 'combo', key: 'from', options: ['Sketch Plane', 'Surface/Face/Plane', 'Vertex', 'Offset'] }, { type: 'sel', key: 'fromRef', filter: ['plane', 'planarFace', 'vertex'], single: true, when: (q) => q.from === 'Surface/Face/Plane' || q.from === 'Vertex' }, { type: 'num', key: 'fromOffset', unit: 'mm', icon: 'depth', when: (q) => q.from === 'Offset' }, { type: 'check', key: 'fromRev', label: 'Reverse direction', when: (q) => q.from === 'Offset' }] },
    { title: 'Direction 1', fields: [
      { type: 'flip', key: 'rev1', icon: 'reverse', combo: { key: 'end1', options: ends } },
      { type: 'sel', key: 'ref1', filter: (q) => (q.end1 === 'Up To Vertex' ? ['vertex', 'point', 'skpt'] : ['face', 'plane']), single: true, when: (q) => needRef(q.end1) },
      { type: 'sel', key: 'body1', filter: ['body'], single: true, when: (q) => q.end1 === 'Up To Body' },
      { type: 'sel', key: 'dirRef', filter: ['edge', 'skline', 'axis', 'planarFace', 'plane'], single: true, icon: 'dirArrow', color: 'c2', optional: true },
      { type: 'num', key: 'off1', unit: 'mm', icon: 'offset', when: (q) => q.end1 === 'Offset From Surface' },
      { type: 'num', key: 'd1', unit: 'mm', icon: 'depth', min: 0.0001, when: (q) => q.end1 === 'Blind' || q.end1 === 'Mid Plane' },
      ...(cut ? [{ type: 'check', key: 'flipSide', label: 'Flip side to cut' }] : [{ type: 'check', key: 'merge', label: 'Merge result' }]),
      { type: 'draft', key: 'draft1', angle: 'draftA1', out: 'draftOut1' },
    ] },
    { title: 'Direction 2', check: 'dir2', when: (q) => q.end1 !== 'Mid Plane' && q.end1 !== 'Through All - Both', fields: [
      { type: 'combo', key: 'end2', options: END2 },
      { type: 'sel', key: 'ref2', filter: (q) => (q.end2 === 'Up To Vertex' ? ['vertex', 'point'] : ['face', 'plane']), single: true, when: (q) => needRef(q.end2) },
      { type: 'num', key: 'off2', unit: 'mm', icon: 'offset', when: (q) => q.end2 === 'Offset From Surface' },
      { type: 'num', key: 'd2', unit: 'mm', icon: 'depth', min: 0.0001, when: (q) => q.end2 === 'Blind' },
      { type: 'draft', key: 'draft2', angle: 'draftA2', out: 'draftOut2' },
    ] },
    thinGroup(), contourGroup(), splineGroup(),
    { title: 'Feature Scope', collapsed: true, fields: [{ type: 'radio', key: 'scope', options: ['All bodies', 'Selected bodies'] }] },
  ];
}
