// Instant3D: what a face of an extrude or cut can be dragged to change.
//   end face    the depth
//   start face  the depth, and where the feature starts
//   side wall   the sketch line or circle it came from; dimensions follow, relations stay
import * as THREE from 'three';
import { faceFeature } from '../geom/mesh.js';
import { Sketch } from '../sketch/sketch.js';

const WHY = {
  other: 'Instant3D drags the faces of extrudes and cuts. This face came from another kind of feature.',
  until: 'This end follows another face (Up To or Through All), so it has no depth to drag. Use Edit Feature to change it.',
  from: 'This start follows a face or vertex. Use Edit Feature to change it.',
  thin: 'The walls of a thin feature come from its thickness. Use Edit Feature to change it.',
  curve: 'Only side walls made by a sketch line or circle can be dragged. Change this one in its sketch.',
};
const clone = (x) => JSON.parse(JSON.stringify(x));

/** What dragging this face does, or { why } in words when it can do nothing. pick: the point clicked. */
export function classifyFace(doc, ctx, fid, pick) {
  const f = doc.get(faceFeature(fid)); if (!f || !['extrude', 'cutExtrude'].includes(f.type)) return { why: WHY.other };
  const F = ctx.findFace(fid)?.face; const S = ctx.sketches.get(f.p.sketch?.id); if (!F || !S || S.is3d) return { why: WHY.other };
  const local = fid % 4096; const p = f.p; const fr = S.frame;
  let dir = fr.n.clone(); if (f.type === 'cutExtrude') dir.negate(); if (p.dirRef) return { why: WHY.other }; if (p.rev1) dir.negate();
  const base = { feat: f, p: F.centroid.clone() };
  if (local === 2 || local === 1) {
    const mid = p.end1 === 'Mid Plane';
    if (mid) { const off = F.centroid.clone().sub(fr.o).dot(dir); return { ...base, mode: 'depth', key: 'd1', factor: 2, n: off >= 0 ? dir : dir.clone().negate() }; }
    if (local === 2) {
      if (p.dir2 && F.centroid.clone().sub(fr.o).dot(dir) < 0) { if (p.end2 !== 'Blind') return { why: WHY.until }; return { ...base, mode: 'depth', key: 'd2', factor: 1, n: dir.clone().negate() }; }
      if (p.end1 !== 'Blind') return { why: WHY.until }; return { ...base, mode: 'depth', key: 'd1', factor: 1, n: dir };
    }
    if (p.end1 !== 'Blind' || p.dir2) return { why: WHY.until }; if (p.from && !['Sketch Plane', 'Offset'].includes(p.from)) return { why: WHY.from };
    return { ...base, mode: 'start', n: dir.clone().negate(), along: dir.dot(fr.n) };
  }
  if (local < 16) return { why: WHY.other }; if (p.thin) return { why: WHY.thin }; if (local >= 1024) return { why: WHY.curve };
  const e = S.sk.get(local - 16); const sketchUid = p.sketch.id;
  if (e?.type === 'line' && F.planar) { const n = F.normal.clone(); if (Math.abs(n.dot(fr.n)) > 1e-6) return { why: WHY.curve }; return { ...base, mode: 'line', entId: e.id, sketchUid, n, n2: [n.dot(fr.x), n.dot(fr.y)] }; }
  if (e?.type === 'circle' && F.cyl) { const c3 = fr.to3(S.sk.xy(e.c)); const q = pick ? new THREE.Vector3(...(pick.toArray ? pick.toArray() : pick)) : F.centroid; const on = q.clone().sub(c3); on.addScaledVector(fr.n, -on.dot(fr.n)); const n = on.lengthSq() > 1e-9 ? on.normalize() : fr.x.clone(); const r = S.sk.P[e.r]; const mid3 = F.centroid.clone().sub(c3); const h = mid3.dot(fr.n); return { feat: f, p: c3.clone().addScaledVector(fr.n, h).addScaledVector(n, r), mode: 'circle', entId: e.id, sketchUid, n, r0: r }; }
  return { why: WHY.curve };
}

/** A new depth from where the drag began. */
export const depthAt = (v0, t, factor = 1) => Math.max(0.01, Math.round((v0 + t * factor) * 100) / 100);

/** The start moved outward by t: the far end stays where it is. Writes depth and start position into the feature's settings. */
export function moveStart(p, from0, t) {
  const d1 = from0.d1 + t; if (d1 < 0.01) return false; const b = from0.base - t * from0.along; p.d1 = Math.round(d1 * 100) / 100; if (Math.abs(b) < 1e-9 && from0.was === 'Sketch Plane') { p.from = 'Sketch Plane'; return true; } p.from = 'Offset'; p.fromRev = b < 0; p.fromOffset = Math.abs(b); return true;
}
export const startState = (p, along) => ({ d1: p.d1, along, was: p.from || 'Sketch Plane', base: p.from === 'Offset' ? (p.fromRev ? -1 : 1) * (p.fromOffset || 0) : 0 });

/** Dimensions are let go for the move, relations stay, and everything else is asked to stay where it is. Afterwards each dimension holds what it now measures. */
function withDimsReleased(data, move) {
  const sk = Sketch.fromJSON(clone(data)); const driving = sk.dims.filter((d) => !d.driven); const before = new Map(driving.map((d) => [d, d.value]));
  for (const d of driving) d.driven = true;
  const lines0 = sk.entities().filter((e) => e.type === 'line').map((e) => { const a = sk.xy(e.p1), b = sk.xy(e.p2); return { e, d: [b[0] - a[0], b[1] - a[1]] }; });
  const res = move(sk); for (const d of driving) d.driven = false;
  if (!res || !res.ok) return null;
  for (const { e, d } of lines0) { const a = sk.xy(e.p1), b = sk.xy(e.p2); const n = [b[0] - a[0], b[1] - a[1]]; if (n[0] * d[0] + n[1] * d[1] <= 0 || Math.hypot(n[0], n[1]) < 0.01) return null; } // never turned inside out or closed up
  let unlinked = 0; for (const d of driving) { if (Math.abs(d.value - before.get(d)) > 1e-6) { if (d.expr) { delete d.expr; unlinked++; } } else d.value = before.get(d); }
  sk.solve(); return { data: sk.toJSON(), unlinked };
}
const stayAll = (sk, skip) => { const out = sk.points().filter((p) => !p.isOrigin && !skip.has(p.id)).map((p) => ({ pid: p.id, to: sk.xy(p.id).slice() })); for (const e of sk.entities()) if (e.type === 'circle') out.push({ param: e.r, val: sk.P[e.r] }); return out; };

/** The sketch with one line moved by [dx, dy], or null if that cannot be done. moved: how far the line really went. */
export function moveLineInSketch(data, entId, delta) {
  let moved = 0;
  const out = withDimsReleased(data, (sk) => {
    const e = sk.get(entId); if (!e || e.type !== 'line') return null; const a0 = sk.xy(e.p1).slice(), b0 = sk.xy(e.p2).slice();
    const res = sk.solve([...stayAll(sk, new Set([e.p1, e.p2])), { pid: e.p1, to: [a0[0] + delta[0], a0[1] + delta[1]] }, { pid: e.p2, to: [b0[0] + delta[0], b0[1] + delta[1]] }]);
    const a = sk.xy(e.p1); const len = Math.hypot(delta[0], delta[1]) || 1; moved = ((a[0] - a0[0]) * delta[0] + (a[1] - a0[1]) * delta[1]) / len; return res;
  });
  return out && { ...out, moved };
}
/** The sketch with one circle at radius r, or null if that cannot be done. */
export function setCircleInSketch(data, entId, r) {
  let got = r;
  const out = withDimsReleased(data, (sk) => { const e = sk.get(entId); if (!e || e.type !== 'circle') return null; const stay = stayAll(sk, new Set()).filter((s) => s.param !== e.r); const res = sk.solve([...stay, { param: e.r, val: r }]); got = sk.P[e.r]; return res; });
  return out && { ...out, r: got };
}
