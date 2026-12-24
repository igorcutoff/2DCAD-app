// Recognising the outline of a planar face, or a circular or straight edge, for the Profile Center mate.
// Supported: full circles, regular polygons, and rectangles (their corners may be filleted, chamfered or cut off,
// and internal cuts are ignored). Anything else returns null, because it has no centre the mate could trust.
const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const unit = (a) => { const l = Math.hypot(a[0], a[1], a[2]) || 1; return [a[0] / l, a[1] / l, a[2] / l]; };
const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
const arr = (v) => (Array.isArray(v) ? v : v.toArray());

/** Join edge chains end to end into closed loops of points. Returns null if they do not close. */
export function loopsOf(chains, tol) {
  const open = chains.map((c) => c.slice()); const loops = [];
  while (open.length) {
    const L = open.shift();
    for (;;) {
      if (dist(L[0], L[L.length - 1]) < tol && L.length > 2) { L.pop(); break; }
      const i = open.findIndex((c) => dist(c[0], L[L.length - 1]) < tol || dist(c[c.length - 1], L[L.length - 1]) < tol); if (i < 0) return null;
      const c = open.splice(i, 1)[0]; if (dist(c[0], L[L.length - 1]) >= tol) c.reverse(); L.pop(); L.push(...c);
    }
    loops.push(L);
  }
  return loops;
}
const areaOf = (P2) => { let s = 0; for (let i = 0; i < P2.length; i++) { const a = P2[i], b = P2[(i + 1) % P2.length]; s += a[0] * b[1] - b[0] * a[1]; } return s / 2; };
const inPlane = (n) => { const u = unit(cross(Math.abs(n[0]) < 0.9 ? [1, 0, 0] : [0, 1, 0], n)); return [u, cross(n, u)]; };

/** Corners of a polygon loop: drops points in the middle of straight runs. */
function corners(P2, tol) {
  const out = []; const n = P2.length;
  for (let i = 0; i < n; i++) { const a = P2[(i + n - 1) % n], b = P2[i], c = P2[(i + 1) % n]; const ux = c[0] - a[0], uy = c[1] - a[1]; const l = Math.hypot(ux, uy) || 1; if (Math.abs((b[0] - a[0]) * uy - (b[1] - a[1]) * ux) / l > tol) out.push(b); }
  return out;
}

/** Classify the outer loop of a face. loop: 3D points; n: the face normal. Returns a profile without its owner, or null. */
export function classifyLoop(loop, n) {
  const [u, v] = inPlane(n); const o = loop[0]; const P2 = loop.map((p) => { const w = sub(p, o); return [dot(w, u), dot(w, v)]; });
  const box = P2.reduce((b, p) => [Math.min(b[0], p[0]), Math.min(b[1], p[1]), Math.max(b[2], p[0]), Math.max(b[3], p[1])], [Infinity, Infinity, -Infinity, -Infinity]); const size = Math.max(box[2] - box[0], box[3] - box[1]); const tol = Math.max(1e-4, size * 1e-4);
  const to3 = (x, y) => [o[0] + u[0] * x + v[0] * y, o[1] + u[1] * x + v[1] * y, o[2] + u[2] * x + v[2] * y];
  const C = corners(P2, tol);
  // rectangle first: a bounding box along the longest straight piece, with every point on a side or near a corner
  let run = null; for (let i = 0; i < C.length; i++) { const a = C[i], b = C[(i + 1) % C.length]; const l = Math.hypot(b[0] - a[0], b[1] - a[1]); if (!run || l > run.l) run = { l, x: [(b[0] - a[0]) / l, (b[1] - a[1]) / l] }; }
  if (run && C.length >= 3) {
    const ex = run.x, ey = [-ex[1], ex[0]]; const Q = P2.map((p) => [p[0] * ex[0] + p[1] * ex[1], p[0] * ey[0] + p[1] * ey[1]]); const b = Q.reduce((B, p) => [Math.min(B[0], p[0]), Math.min(B[1], p[1]), Math.max(B[2], p[0]), Math.max(B[3], p[1])], [Infinity, Infinity, -Infinity, -Infinity]);
    const w = b[2] - b[0], h = b[3] - b[1]; const zone = 0.35 * Math.min(w, h); // how far a corner treatment may reach along a side
    const onSide = (p) => Math.abs(p[0] - b[0]) < tol || Math.abs(p[0] - b[2]) < tol || Math.abs(p[1] - b[1]) < tol || Math.abs(p[1] - b[3]) < tol; const nearCorner = (p) => Math.min(p[0] - b[0], b[2] - p[0]) < zone && Math.min(p[1] - b[1], b[3] - p[1]) < zone;
    // every side must really be there, as a straight piece covering most of its length
    const covered = (axis, value, span) => { let sum = 0; for (let i = 0; i < Q.length; i++) { const a = Q[i], c = Q[(i + 1) % Q.length]; if (Math.abs(a[axis] - value) < tol && Math.abs(c[axis] - value) < tol) sum += Math.abs(a[1 - axis] - c[1 - axis]); } return sum >= 0.25 * span; };
    if (Q.every((p) => onSide(p) || nearCorner(p)) && covered(0, b[0], h) && covered(0, b[2], h) && covered(1, b[1], w) && covered(1, b[3], w)) {
      const cx = (b[0] + b[2]) / 2, cy = (b[1] + b[3]) / 2; const square = Math.abs(w - h) < tol * 4; const longX = w >= h;
      const dir = longX ? ex : ey; return { p: to3(cx * ex[0] + cy * ey[0], cx * ex[1] + cy * ey[1]), n, x: unit([u[0] * dir[0] + v[0] * dir[1], u[1] * dir[0] + v[1] * dir[1], u[2] * dir[0] + v[2] * dir[1]]), shape: 'rect', sides: 4, step: square ? 90 : 180 };
    }
  }
  // circle: every point the same distance from the centroid of a many-sided outline
  const center = (Pts) => { let a = 0, x = 0, y = 0; for (let i = 0; i < Pts.length; i++) { const p = Pts[i], q = Pts[(i + 1) % Pts.length]; const k = p[0] * q[1] - q[0] * p[1]; a += k; x += (p[0] + q[0]) * k; y += (p[1] + q[1]) * k; } return a ? [x / (3 * a), y / (3 * a)] : Pts[0]; };
  if (Math.abs(areaOf(P2)) < 1e-9) return null;
  const c = center(P2); const R = P2.map((p) => Math.hypot(p[0] - c[0], p[1] - c[1])); const rm = R.reduce((a, b) => a + b, 0) / R.length; const spread = Math.max(...R) - Math.min(...R);
  if (C.length >= 8 && spread < Math.max(tol * 4, rm * 0.02) && C.length === P2.length) return { p: to3(c[0], c[1]), n, x: u, shape: 'circle', sides: 0, step: 0, r: rm };
  // regular polygon: equal sides and equal radii
  if (C.length >= 3 && C.length <= 24) {
    const L = C.map((a, i) => { const b = C[(i + 1) % C.length]; return Math.hypot(b[0] - a[0], b[1] - a[1]); }); const l0 = L[0]; const cc = center(C); const Rs = C.map((p) => Math.hypot(p[0] - cc[0], p[1] - cc[1]));
    if (L.every((l) => Math.abs(l - l0) < Math.max(tol * 4, l0 * 1e-3)) && Rs.every((x) => Math.abs(x - Rs[0]) < Math.max(tol * 4, Rs[0] * 1e-3))) {
      const a = C[0]; const dir = unit([a[0] - cc[0], a[1] - cc[1], 0]); return { p: to3(cc[0], cc[1]), n, x: unit([u[0] * dir[0] + v[0] * dir[1], u[1] * dir[0] + v[1] * dir[1], u[2] * dir[0] + v[2] * dir[1]]), shape: 'poly', sides: C.length, step: 360 / C.length };
    }
  }
  return null;
}

/** Profile of a planar face from the edges bounding it. The outer loop is the one with the largest area. */
export function faceProfile(topo, F) {
  const chains = topo.edges.filter((e) => e.faces.includes(F.id)).map((e) => e.pts.map(arr).concat(e.closed ? [arr(e.pts[0])] : [])); if (!chains.length) return null;
  const n = arr(F.normal); const size = Math.max(...chains.flat().map((p) => dist(p, chains[0][0])), 1e-3); const loops = loopsOf(chains, size * 1e-4); if (!loops) return null;
  const [u, v] = inPlane(n); let best = null; for (const L of loops) { const a = Math.abs(areaOf(L.map((p) => [dot(p, u), dot(p, v)]))); if (!best || a > best.a) best = { a, L }; }
  return classifyLoop(best.L, n);
}
/** Profile of a whole circular edge or one straight edge. */
export function edgeProfile(e) {
  if (e.circle && e.circle.closed) { const n = arr(e.circle.normal); return { p: arr(e.circle.center), n, x: inPlane(n)[0], shape: 'circle', sides: 0, step: 0, r: e.circle.r }; }
  if (e.line) { const a = arr(e.pts[0]), b = arr(e.pts[e.pts.length - 1]); return { p: [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2, (a[2] + b[2]) / 2], d: unit(sub(b, a)), shape: 'line', sides: 0, step: 0 }; }
  return null;
}
