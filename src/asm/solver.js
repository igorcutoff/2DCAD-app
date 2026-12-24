// Rigid-body mate solver for assemblies. Pure math (no three.js, no DOM), so it runs headless.
//
// A component pose is T = { p: [x,y,z], q: [x,y,z,w] }. Every floating component has 6 unknowns; each mate
// contributes residuals built from the world position of its two entities. The system is solved per connected
// group of components with damped Gauss-Newton (Levenberg-Marquardt) on a numeric Jacobian. Damping makes the
// step a minimum-norm one, which is what keeps unrelated degrees of freedom where the user left them.
//
// Entity kinds (coordinates are local to component `c`; c = 0 is the assembly itself, which never moves):
//   plane  {p, n}        planar face or reference plane
//   line   {p, d}        straight edge
//   cyl    {p, d, r}     cylindrical face
//   circle {p, d, r}     circular edge (p = center, d = normal)
//   point  {p}           vertex or origin
//   comp   {}            the whole component (Lock only)
//   profile {p, n, x, shape, sides, step}   a closed outline for Profile Center (x = in-plane reference direction)
//   path   {pts, closed}  a chain of edges for the Path mate, a polyline in the coordinates of component `c`
//
// A standard mate has two refs. Symmetric has [plane, e1, e2], Width has its two selection sets one after the other
// (m.split = size of the first), Path has [vertex, path, up?]. A limit is a one-sided residual: it is zero inside the
// range, so it stops a drag at the bound without taking away a degree of freedom.

// ---------------- vectors, quaternions, poses ----------------
const add = (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const mul = (a, s) => [a[0] * s, a[1] * s, a[2] * s];
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const len = (a) => Math.hypot(a[0], a[1], a[2]);
const unit = (a) => { const l = len(a) || 1; return [a[0] / l, a[1] / l, a[2] / l]; };

export const qmul = (a, b) => [
  a[3] * b[0] + a[0] * b[3] + a[1] * b[2] - a[2] * b[1],
  a[3] * b[1] - a[0] * b[2] + a[1] * b[3] + a[2] * b[0],
  a[3] * b[2] + a[0] * b[1] - a[1] * b[0] + a[2] * b[3],
  a[3] * b[3] - a[0] * b[0] - a[1] * b[1] - a[2] * b[2],
];
const qconj = (q) => [-q[0], -q[1], -q[2], q[3]];
const qnorm = (q) => { const l = Math.hypot(q[0], q[1], q[2], q[3]) || 1; return [q[0] / l, q[1] / l, q[2] / l, q[3] / l]; };
export const qrot = (q, v) => { const u = [q[0], q[1], q[2]]; const t = mul(cross(u, v), 2); return add(add(v, mul(t, q[3])), cross(u, t)); };
export const qFromRotVec = (w) => { const a = len(w); if (a < 1e-12) return qnorm([w[0] / 2, w[1] / 2, w[2] / 2, 1]); const s = Math.sin(a / 2) / a; return [w[0] * s, w[1] * s, w[2] * s, Math.cos(a / 2)]; };

export const identity = () => ({ p: [0, 0, 0], q: [0, 0, 0, 1] });
export const clonePose = (T) => ({ p: T.p.slice(), q: T.q.slice() });
export const xfPoint = (T, v) => add(qrot(T.q, v), T.p);
export const xfDir = (T, v) => qrot(T.q, v);
export const invPoint = (T, v) => qrot(qconj(T.q), sub(v, T.p));
export const invDir = (T, v) => qrot(qconj(T.q), v);
export const compose = (A, B) => ({ p: xfPoint(A, B.p), q: qnorm(qmul(A.q, B.q)) });
export const inverse = (T) => { const q = qconj(T.q); return { p: mul(qrot(q, T.p), -1), q }; };
/** Rotate a pose by rotation vector w about a world point, then translate it by t. */
export function movePose(T, t, w, pivotWorld) {
  const dq = qFromRotVec(w); const rel = sub(T.p, pivotWorld);
  return { p: add(add(pivotWorld, qrot(dq, rel)), t), q: qnorm(qmul(dq, T.q)) };
}

// ---------------- entities and mate rules ----------------
const isAxis = (E) => E.kind === 'line' || E.kind === 'cyl' || E.kind === 'circle';
/** direction role: a plane and a circle contribute a normal, lines and cylinders an axis */
const isNormal = (E) => E.kind === 'plane' || E.kind === 'circle';
const hasDir = (E) => E.kind !== 'point' && E.kind !== 'comp';
const dirOf = (E) => E.n || E.d;
function toWorld(E, T) {
  if (E.kind === 'comp' || E.kind === 'path') return E;
  const W = { kind: E.kind, r: E.r };
  W.p = xfPoint(T, E.p); if (E.n) W.n = xfDir(T, E.n); if (E.d) W.d = xfDir(T, E.d);
  if (E.kind === 'profile') { W.x = xfDir(T, E.x); W.shape = E.shape; W.sides = E.sides; W.step = E.step; }
  return W;
}
/** World-space entity for measuring outside the solver. */
export function entityWorld(E, T) { return toWorld(E, T || identity()); }

export const MATE_TYPES = ['coincident', 'parallel', 'perpendicular', 'tangent', 'concentric', 'lock', 'distance', 'angle'];
export const ADV_TYPES = ['profileCenter', 'symmetric', 'width', 'path', 'coupler', 'limitDistance', 'limitAngle'];
/** Every component a mate depends on, reference components included (the assembly itself, 0, is left out). */
export const mateComps = (m) => { const s = new Set(); for (const r of m.refs) if (r.c) s.add(r.c); for (const f of m.frames || []) if (f) s.add(f); return [...s]; };
const pair = (a, b, x, y) => (a.kind === x && b.kind === y) || (a.kind === y && b.kind === x);
const any = (a, b, k) => a.kind === k || b.kind === k;

/** Can this mate type join these two entities? Same rules the PropertyManager uses to grey out buttons. */
export function mateValid(type, a, b) {
  if (type === 'lock') return true;
  if (any(a, b, 'comp')) return false;
  const P = (x, y) => pair(a, b, x, y);
  switch (type) {
    case 'coincident': return P('plane', 'plane') || P('plane', 'line') || P('plane', 'point') || P('plane', 'circle') || P('line', 'line') || P('line', 'point') || P('point', 'point') || P('circle', 'circle') || P('circle', 'point') || P('cyl', 'point') || P('cyl', 'cyl');
    case 'concentric': return (isAxis(a) && isAxis(b) && (any(a, b, 'cyl') || any(a, b, 'circle'))) || (a.kind === 'point' && (b.kind === 'cyl' || b.kind === 'circle')) || (b.kind === 'point' && (a.kind === 'cyl' || a.kind === 'circle'));
    case 'parallel': case 'perpendicular': case 'angle': case 'limitAngle': case 'coupler': return hasDir(a) && hasDir(b);
    case 'tangent': return P('plane', 'cyl') || P('cyl', 'cyl') || P('line', 'cyl');
    case 'distance': case 'limitDistance': return true;
    default: return false;
  }
}
/** Can these two entities be mirror images? Same kind, and round ones need the same radius. */
export function symmetricPair(a, b) {
  if (a.kind !== b.kind || !['point', 'line', 'plane', 'cyl', 'circle'].includes(a.kind)) return false;
  return a.r === undefined || Math.abs(a.r - b.r) <= 1e-3 * Math.max(1, a.r);
}
export function profilePair(a, b) { if (a.kind !== 'profile' || b.kind !== 'profile' || a.shape !== b.shape) return false; return a.shape !== 'poly' || a.sides === b.sides; }
/** The planes or axis of a Width selection set. Handles non-parallel faces through the plane bisecting them. */
function widthSet(Es) {
  if (Es.length === 1) return { axis: Es[0].d, c: Es[0].p, half: Es[0].r || 0, parallel: true };
  const [a, b] = Es; const c = dot(a.n, b.n); const n2 = mul(b.n, c >= 0 ? 1 : -1); const sum = add(a.n, n2); const l = len(sum) || 1; const d1 = dot(a.n, a.p), d2 = dot(n2, b.p); const n = mul(sum, 1 / l);
  return { n, c: mul(n, (d1 + d2) / l), half: Math.abs(d1 - d2) / l, parallel: Math.abs(c) > 1 - 1e-6 };
}
const planarSet = (Es) => Es.length === 2 && Es.every((e) => e.kind === 'plane');
const axisSet = (Es) => Es.length === 1 && (Es[0].kind === 'cyl' || Es[0].kind === 'line');
/** Facts about Width selections, for the PropertyManager: { parallel, span (room to move), width (the larger) } */
export function widthInfo(refs, split) {
  const A = widthSet(refs.slice(0, split)), B = widthSet(refs.slice(split));
  return { parallel: A.parallel && B.parallel, span: Math.abs(A.half - B.half), width: 2 * Math.max(A.half, B.half) };
}
/** What is wrong with a mate's selections, or null when it can be solved. */
export function mateProblem(m) {
  const R = m.refs; if (new Set(R.map((r) => r.c)).size < 2) return 'A mate must join two different components.'; const bad = 'This mate type is not valid for the selected entities.';
  switch (m.type) {
    case 'symmetric': return R.length === 3 && R[0].kind === 'plane' && symmetricPair(R[1], R[2]) ? null : bad;
    case 'profileCenter': return R.length === 2 && profilePair(R[0], R[1]) ? null : 'Profile Center needs two profiles of the same kind.';
    case 'path': return (R[0].kind === 'point' && R[1].kind === 'path' && R[1].pts.length > 1 && R[0].c !== R[1].c && (!m.up || (R[2] && (R[2].kind === 'plane' || R[2].kind === 'line'))) && !(m.follow && m.up && m.follow.axis === m.up.axis)) ? null : bad;
    case 'width': {
      const A = R.slice(0, m.split), B = R.slice(m.split); const one = (S) => new Set(S.map((e) => e.c)).size === 1; if (!one(A) || !one(B) || A[0].c === B[0].c) return 'Each Width selection set must be on one component, and the two sets on different components.';
      if (!(planarSet(A) || axisSet(A)) || !(planarSet(B) || axisSet(B)) || !(planarSet(A) || planarSet(B))) return 'Each Width selection set needs two planar faces or one cylindrical face or axis, and at least one set must be planar.';
      const I = widthInfo(R, m.split); if ((m.mode || 'centered') !== 'centered' && !I.parallel) return 'Non-parallel Width selections can only be Centered.'; return null;
    }
    case 'limitDistance': case 'limitAngle': if (!(m.min <= m.max) && !(m.axis && m.both)) return 'The minimum must not be more than the maximum.'; if (m.axis) { const [lo, hi] = limitAngleRange(m); if (hi - lo > 360) return 'The two directions together cannot reach more than 360°.'; } return mateValid(m.type, R[0], R[1]) ? null : bad;
    case 'coupler': if (!m.base || !(Math.abs(m.ratio?.[0]) > 0) || !(Math.abs(m.ratio?.[1]) > 0)) return 'Both ratio values must be more than zero.'; return mateValid(m.type, R[0], R[1]) ? null : bad;
    default: return mateValid(m.type, R[0], R[1]) ? null : bad;
  }
}
export function validTypes(a, b) { return MATE_TYPES.filter((t) => mateValid(t, a, b)); }
/** The mate SOLIDWORKS-style selection defaults to. */
export function defaultType(a, b) {
  if (any(a, b, 'comp')) return 'lock';
  if (pair(a, b, 'plane', 'cyl')) return 'tangent';
  if ((a.kind === 'cyl' || a.kind === 'circle') && (b.kind === 'cyl' || b.kind === 'circle')) return 'concentric';
  return 'coincident';
}
/** Does the mate have an aligned / anti-aligned choice for these entities? */
export function hasAlignment(type, a, b) {
  if (!hasDir(a) || !hasDir(b)) return false;
  const nn = isNormal(a) === isNormal(b); // both normals or both axes
  if (type === 'coincident') return (a.kind === 'plane' && b.kind === 'plane') || pair(a, b, 'plane', 'circle') || (a.kind === 'line' && b.kind === 'line') || (a.kind === 'circle' && b.kind === 'circle') || (a.kind === 'cyl' && b.kind === 'cyl');
  if (type === 'concentric' || type === 'symmetric' || type === 'profileCenter') return true;
  if (type === 'parallel') return nn || (isAxis(a) && isAxis(b));
  if (type === 'distance' || type === 'limitDistance') return (a.kind === 'plane' && b.kind === 'plane') || (isAxis(a) && isAxis(b));
  return false;
}
/** Current measurement between two world-space entities: { distance, angle (deg), sign, side }. */
export function measure(a, b) {
  const out = { distance: 0, angle: 0, sign: 1, side: 1 };
  if (hasDir(a) && hasDir(b)) { const c = dot(dirOf(a), dirOf(b)); out.sign = c >= -1e-9 ? 1 : -1; out.angle = (Math.acos(Math.max(-1, Math.min(1, c))) * 180) / Math.PI; }
  if (a.kind === 'comp' || b.kind === 'comp') return out;
  const d = sub(b.p, a.p);
  if (a.kind === 'plane') { out.side = dot(d, a.n) >= 0 ? 1 : -1; out.distance = Math.abs(dot(d, a.n)); return out; }
  if (b.kind === 'plane') { out.side = dot(mul(d, -1), b.n) >= 0 ? 1 : -1; out.distance = Math.abs(dot(d, b.n)); return out; }
  if (isAxis(a) && !(isAxis(b) && len(cross(a.d, b.d)) > 1e-6)) { out.distance = len(sub(d, mul(a.d, dot(d, a.d)))); return out; }
  if (isAxis(b)) { out.distance = len(sub(d, mul(b.d, dot(d, b.d)))); return out; }
  out.distance = len(d); return out;
}

// Residual helpers. Angular equations are multiplied by L so they weigh like millimetres.
const pushDirEq = (r, a, b, s, L) => { r.push((a[0] - s * b[0]) * L, (a[1] - s * b[1]) * L, (a[2] - s * b[2]) * L); };
const pushPerp = (r, a, b, L) => { r.push(dot(a, b) * L); };
const pushOnLine = (r, p, d, q) => { const w = sub(q, p); const t = dot(w, d); r.push(w[0] - t * d[0], w[1] - t * d[1], w[2] - t * d[2]); };
const planeOf = (E) => (E.kind === 'plane' ? E : { p: E.p, n: E.d });
const rotAbout = (v, n, a) => qrot(qFromRotVec(mul(n, a)), v);
const AXIS = { X: [1, 0, 0], Y: [0, 1, 0], Z: [0, 0, 1] };
/** How far outside lo..hi x is; zero inside. */
const band = (x, lo, hi) => (x < lo ? x - lo : x > hi ? x - hi : 0);

/** Direction rows of a distance-type mate, then the measured value. Shared by Distance and the distance limit. */
function distanceRows(A, B, r, s, L, f) {
  const P = (x, y) => pair(A, B, x, y); const first = (k) => (A.kind === k ? A : B); const other = (k) => (A.kind === k ? B : A);
  if (P('plane', 'plane')) { pushDirEq(r, A.n, B.n, s, L); return f * dot(sub(B.p, A.p), A.n); }
  if (A.kind === 'plane' || B.kind === 'plane') {
    const a = first('plane'), b = other('plane');
    if (isAxis(b)) { if (b.kind === 'circle') pushDirEq(r, a.n, b.d, s, L); else pushPerp(r, a.n, b.d, L); }
    return f * dot(sub(b.p, a.p), a.n);
  }
  if (isAxis(A) && isAxis(B)) { pushDirEq(r, A.d, B.d, s, L); const w = sub(B.p, A.p); return len(sub(w, mul(A.d, dot(w, A.d)))); }
  if (isAxis(A) || isAxis(B)) { const a = isAxis(A) ? A : B, b = isAxis(A) ? B : A; const w = sub(b.p, a.p); return len(sub(w, mul(a.d, dot(w, a.d)))); }
  return len(sub(B.p, A.p));
}

// ---------------- paths: polylines from model edges ----------------
const pathCache = new WeakMap();
function pathData(E) {
  let D = pathCache.get(E); if (D) return D;
  const pts = E.closed ? [...E.pts, E.pts[0]] : E.pts; const s = [0]; const t = [];
  for (let i = 1; i < pts.length; i++) { const d = sub(pts[i], pts[i - 1]); const l = len(d); s.push(s[i - 1] + l); t.push(l > 0 ? mul(d, 1 / l) : t[i - 2] || [1, 0, 0]); }
  D = { pts, s, t, len: s[s.length - 1], closed: !!E.closed }; pathCache.set(E, D); return D;
}
function closestOnPath(D, q) {
  let best = null;
  for (let i = 0; i < D.t.length; i++) { const l = D.s[i + 1] - D.s[i]; const u = l > 0 ? Math.max(0, Math.min(1, dot(sub(q, D.pts[i]), D.t[i]) / l)) : 0; const c = add(D.pts[i], mul(D.t[i], u * l)); const w = sub(q, c); const e = dot(w, w); if (!best || e < best.e - 1e-12) best = { e, c, i, u }; }
  return best;
}
function pointOnPath(D, s0) {
  const s = D.closed ? ((s0 % D.len) + D.len) % D.len : Math.max(0, Math.min(D.len, s0));
  let i = 0; while (i < D.t.length - 1 && D.s[i + 1] < s) i++; const l = D.s[i + 1] - D.s[i]; const u = l > 0 ? (s - D.s[i]) / l : 0;
  return { c: add(D.pts[i], mul(D.t[i], s - D.s[i])), i, u };
}
/** Tangent blended across segment joints, so an arc made of chords turns smoothly rather than in steps. */
function tangentAt(D, i, u) {
  const n = D.t.length; const j = u < 0.5 ? i - 1 : i + 1; const k = D.closed ? (j + n) % n : j; if (k < 0 || k >= n) return D.t[i];
  const w = u < 0.5 ? 0.5 - u : u - 0.5; return unit(add(mul(D.t[i], 1 - w), mul(D.t[k], w)));
}
/** Measure along a path, for reporting. */
export function pathLength(E) { return pathData(E).len; }
/** Local position and direction a Coupler counts its motion from. */
export function couplerBase(E, T, Tr) { const W = toWorld(E, T); return { p: invPoint(Tr, W.p), d: invDir(Tr, unit(dirOf(W))) }; }
/** Current in-plane angle from profile a's reference direction to profile b's, about a's normal (radians). */
export function profileAngle(a, b) { return Math.atan2(dot(cross(a.x, b.x), a.n), dot(a.x, b.x)); }

/** Angle Limit about a hinge (mates with an axis, stored in the first component's frame): the angle from a's direction to b's,
 *  turning about the axis in the mate's direction (flip reverses it), 0 to 360 degrees; null when a direction lies along the axis. */
export function limitAngleOf(m, A, B, Ta) {
  const n = unit(xfDir(Ta, m.axis)); const pj = (v) => sub(v, mul(n, dot(v, n))); const a = pj(dirOf(A)), b = pj(dirOf(B)); if (len(a) < 1e-9 || len(b) < 1e-9) return null;
  const t = (Math.atan2(dot(cross(a, b), n), dot(a, b)) * 180) / Math.PI; const v = m.flip ? -t : t; return ((v % 360) + 360) % 360;
}
/** The axis an Angle Limit between entities a and b turns about, in a's component frame: the axis of a Concentric mate joining the two
 *  components, else the line square to both directions; null when neither tells it (directions parallel and no hinge). */
export function hingeAxis(mates, a, b, poseOf) {
  const Ta = poseOf(a.c);
  for (const m of mates) { if (m.type !== 'concentric' || m.suppressed) continue; const cs = m.refs.map((r) => r.c); if (!cs.includes(a.c) || !cs.includes(b.c)) continue;
    const R = m.refs.find((r) => r.kind === 'cyl' || r.kind === 'line' || r.kind === 'circle'); if (!R) continue; const W = toWorld(R, poseOf(R.c)); const d = W.d || W.n; if (d && len(d) > 1e-9) return invDir(Ta, unit(d)); }
  const c = cross(dirOf(toWorld(a, Ta)), dirOf(toWorld(b, poseOf(b.c)))); return len(c) > 1e-3 ? invDir(Ta, unit(c)) : null;
}
/** The range an Angle Limit about a hinge allows, as [lo, hi] in degrees along its direction: Direction 2 reaches back below 0. */
export const limitAngleRange = (m) => (m.both ? [-(m.max2 || 0), m.max] : [m.min, m.max]);
/** How far an angle (0 to 360) lies outside the arc lo..hi, toward the nearer end: 0 inside, past hi positive, short of lo negative. */
export function arcExcess(v, lo, hi) { const x = lo + ((((v - lo) % 360) + 360) % 360); if (x <= hi + 1e-9) return 0; const d1 = x - hi, d2 = lo + 360 - x; return d1 <= d2 ? d1 : -d2; }

function residuals(m, W, P_, L, dof) {
  const A = W[0], B = W[1]; const Ta = P_(m.refs[0].c), Tb = P_(m.refs[1].c);
  const r = []; const s = m.align === 'anti' ? -1 : 1;
  const P = (x, y) => pair(A, B, x, y);
  const first = (k) => (A.kind === k ? A : B); const other = (k) => (A.kind === k ? B : A);
  switch (m.type) {
    case 'lock': { // relative pose stays what it was when the mate was made
      const rel = compose(inverse(Ta), Tb); const R = m.rel || identity();
      r.push(rel.p[0] - R.p[0], rel.p[1] - R.p[1], rel.p[2] - R.p[2]);
      let e = qmul(rel.q, qconj(R.q)); if (e[3] < 0) e = [-e[0], -e[1], -e[2], -e[3]];
      r.push(2 * e[0] * L, 2 * e[1] * L, 2 * e[2] * L); return r;
    }
    case 'coincident': {
      if (P('plane', 'plane') || P('plane', 'circle')) { const a = planeOf(A), b = planeOf(B); pushDirEq(r, a.n, b.n, s, L); r.push(dot(sub(b.p, a.p), a.n)); return r; }
      if (P('plane', 'line')) { const a = first('plane'), b = first('line'); pushPerp(r, a.n, b.d, L); r.push(dot(sub(b.p, a.p), a.n)); return r; }
      if (P('plane', 'point')) { const a = first('plane'), b = first('point'); r.push(dot(sub(b.p, a.p), a.n)); return r; }
      if (P('line', 'line') || P('cyl', 'cyl')) { pushDirEq(r, A.d, B.d, s, L); pushOnLine(r, A.p, A.d, B.p); return r; }
      if (P('line', 'point')) { const a = first('line'), b = first('point'); pushOnLine(r, a.p, a.d, b.p); return r; }
      if (P('point', 'point') || P('circle', 'point')) { const d = sub(B.p, A.p); r.push(d[0], d[1], d[2]); return r; }
      if (P('circle', 'circle')) { pushDirEq(r, A.d, B.d, s, L); const d = sub(B.p, A.p); r.push(d[0], d[1], d[2]); return r; }
      if (P('cyl', 'point')) { const a = first('cyl'), b = first('point'); const w = sub(b.p, a.p); const t = dot(w, a.d); r.push(len(sub(w, mul(a.d, t))) - a.r); return r; }
      break;
    }
    case 'concentric': {
      if (A.kind === 'point' || B.kind === 'point') { const a = A.kind === 'point' ? B : A, b = first('point'); pushOnLine(r, a.p, a.d, b.p); return r; }
      pushDirEq(r, A.d, B.d, s, L); pushOnLine(r, A.p, A.d, B.p); return r;
    }
    case 'parallel': {
      if (isNormal(A) === isNormal(B)) { pushDirEq(r, dirOf(A), dirOf(B), s, L); return r; }
      pushPerp(r, dirOf(A), dirOf(B), L); return r;
    }
    case 'perpendicular': {
      if (isNormal(A) === isNormal(B)) { pushPerp(r, dirOf(A), dirOf(B), L); return r; }
      pushDirEq(r, dirOf(A), dirOf(B), s, L); return r;
    }
    case 'tangent': {
      if (P('plane', 'cyl') || P('line', 'cyl')) {
        const c = first('cyl'), o = other('cyl'); const f = m.flip ? -1 : 1;
        if (o.kind === 'plane') { pushPerp(r, o.n, c.d, L); r.push(dot(sub(c.p, o.p), o.n) - f * c.r); return r; }
        pushDirEq(r, o.d, c.d, s, L); const w = sub(o.p, c.p); r.push(len(sub(w, mul(c.d, dot(w, c.d)))) - c.r); return r;
      }
      if (P('cyl', 'cyl')) { pushDirEq(r, A.d, B.d, s, L); const w = sub(B.p, A.p); const gap = m.flip ? Math.abs(A.r - B.r) : A.r + B.r; r.push(len(sub(w, mul(A.d, dot(w, A.d)))) - gap); return r; }
      break;
    }
    case 'distance': { const x = distanceRows(A, B, r, s, L, m.flip ? -1 : 1); r.push(x - (m.value || 0)); return r; }
    case 'limitDistance': { // a range wide enough to move in leaves the freedom in place, so DOF analysis skips its row
      const x = distanceRows(A, B, r, s, L, m.flip ? -1 : 1); r.push(dof && m.max - m.min > 1e-6 ? 0 : band(x, m.min, m.max)); return r;
    }
    case 'limitAngle': {
      if (m.axis) { const [lo, hi] = limitAngleRange(m); const v = limitAngleOf(m, A, B, Ta); r.push(dof && hi - lo > 1e-6 ? 0 : v === null ? 0 : (arcExcess(v, lo, hi) * Math.PI * L) / 180); return r; } /* one direction, or each its own way, up to 360 */
      const a = dirOf(A), b = dirOf(B); const th = (Math.atan2(len(cross(a, b)), dot(a, b)) * 180) / Math.PI; const v = m.flip ? 180 - th : th;
      r.push(dof && m.max - m.min > 1e-6 ? 0 : (band(v, m.min, m.max) * Math.PI * L) / 180); return r;
    }
    case 'symmetric': {
      const S = W[0], a = W[1], b = W[2]; const mir = (x) => sub(x, mul(S.n, 2 * dot(sub(x, S.p), S.n))); const mirD = (d) => sub(d, mul(S.n, 2 * dot(d, S.n))); const q = mir(a.p);
      if (a.kind === 'point') { const d = sub(q, b.p); r.push(d[0], d[1], d[2]); return r; }
      if (a.kind === 'plane') { pushDirEq(r, mirD(a.n), b.n, s, L); r.push(dot(sub(q, b.p), b.n)); return r; }
      pushDirEq(r, mirD(a.d), b.d, s, L);
      if (a.kind === 'circle') { const d = sub(q, b.p); r.push(d[0], d[1], d[2]); return r; }
      pushOnLine(r, b.p, b.d, q); return r;
    }
    case 'width': {
      let SA = W.slice(0, m.split), SB = W.slice(m.split); if (!planarSet(SA)) [SA, SB] = [SB, SA];
      const a = widthSet(SA), b = widthSet(SB); if (b.n) pushDirEq(r, a.n, b.n, dot(a.n, b.n) >= 0 ? 1 : -1, L); else pushPerp(r, a.n, b.axis, L);
      const off = dot(sub(b.c, a.c), a.n); const f = m.flip ? -1 : 1; const span = Math.abs(a.half - b.half); const mode = m.mode || 'centered';
      if (mode === 'free') r.push(dof && span > 1e-6 ? 0 : band(off, -span, span));
      else if (mode === 'dimension') r.push(off - f * (span - (m.value || 0)));
      else if (mode === 'percent') { const h = Math.max(a.half, b.half); r.push(off - f * ((2 * h * (m.value || 0)) / 100 - h)); }
      else r.push(off);
      return r;
    }
    case 'coupler': {
      const x = (i) => { const b = m.base[i]; return dot(sub(invPoint(P_(m.frames?.[i] || 0), W[i].p), b.p), b.d); };
      const [ra, rb] = m.ratio; const k = m.reverse ? -1 : 1; r.push((rb * x(0) - k * ra * x(1)) / Math.max(Math.abs(ra), Math.abs(rb))); return r;
    }
    case 'profileCenter': {
      if (A.shape === 'line') { pushDirEq(r, A.d, B.d, s, L); const d = sub(B.p, A.p); r.push(d[0], d[1], d[2]); return r; }
      pushDirEq(r, A.n, B.n, s, L); pushOnLine(r, A.p, A.n, B.p); r.push(dot(sub(B.p, A.p), A.n) - (m.flip ? -1 : 1) * (m.value || 0));
      if (A.shape === 'circle') { if (m.lockRot) pushDirEq(r, B.x, rotAbout(A.x, A.n, m.lockAngle || 0), 1, L); return r; }
      pushDirEq(r, B.x, rotAbout(A.x, A.n, (m.clock || 0) * ((Math.max(A.step, B.step) * Math.PI) / 180)), 1, L); return r;
    }
    case 'path': {
      const [V, Pa, Up] = m.refs; const Tv = P_(V.c), Tp = P_(Pa.c); const D = pathData(Pa); const q = invPoint(Tp, xfPoint(Tv, V.p)); let tan; const mode = m.mode || 'free';
      if (mode === 'free') {
        if (dof && m._fz) { const w = sub(q, m._fz.c); const e = sub(w, mul(m._fz.t, dot(w, m._fz.t))); r.push(e[0], e[1], e[2]); tan = m._fz.t; } // one straight piece of the path, so a corner cannot add a false constraint
        else { const at = closestOnPath(D, q); const e = sub(q, at.c); r.push(e[0], e[1], e[2]); tan = tangentAt(D, at.i, at.u); }
      } else {
        const d = mode === 'percent' ? ((m.value || 0) / 100) * D.len : m.value || 0; const at = pointOnPath(D, m.flip ? D.len - d : d); const e = sub(q, at.c); r.push(e[0], e[1], e[2]); tan = tangentAt(D, at.i, at.u);
      }
      const tW = xfDir(Tp, tan);
      if (m.follow) pushDirEq(r, xfDir(Tv, AXIS[m.follow.axis]), tW, m.follow.flip ? -1 : 1, L);
      if (m.up) { let u = unit(dirOf(toWorld(Up, P_(Up.c)))); if (m.follow) u = unit(sub(u, mul(tW, dot(u, tW)))); pushDirEq(r, xfDir(Tv, AXIS[m.up.axis]), u, m.up.flip ? -1 : 1, L); }
      return r;
    }
    case 'angle': {
      const deg = m.flip ? 180 - (m.value || 0) : m.value || 0; const a = dirOf(A), b = dirOf(B);
      if (deg < 1e-6) { pushDirEq(r, a, b, 1, L); return r; } // cos has no slope at 0 and 180
      if (deg > 180 - 1e-6) { pushDirEq(r, a, b, -1, L); return r; }
      r.push((dot(a, b) - Math.cos((deg * Math.PI) / 180)) * L); return r;
    }
    default: break;
  }
  throw new Error(`Unsupported mate: ${m.type} between ${A.kind} and ${B.kind}`);
}

// ---------------- linear algebra ----------------
function solveLinear(A, b) { // Gaussian elimination with pivoting; A is overwritten (array of Float64Array)
  const n = b.length; const x = Float64Array.from(b);
  for (let k = 0; k < n; k++) {
    let m = k; for (let i = k + 1; i < n; i++) if (Math.abs(A[i][k]) > Math.abs(A[m][k])) m = i;
    if (Math.abs(A[m][k]) < 1e-14) return null;
    if (m !== k) { [A[m], A[k]] = [A[k], A[m]]; const t = x[m]; x[m] = x[k]; x[k] = t; }
    for (let i = k + 1; i < n; i++) { const f = A[i][k] / A[k][k]; if (!f) continue; for (let j = k; j < n; j++) A[i][j] -= f * A[k][j]; x[i] -= f * x[k]; }
  }
  for (let k = n - 1; k >= 0; k--) { let s = x[k]; for (let j = k + 1; j < n; j++) s -= A[k][j] * x[j]; x[k] = s / A[k][k]; }
  return x;
}
/** Cyclic Jacobi eigen-decomposition of a symmetric matrix. Returns {values, vectors (columns)}. */
function eigenSym(M) {
  const n = M.length; const A = M.map((r) => Float64Array.from(r)); const V = Array.from({ length: n }, (_, i) => { const r = new Float64Array(n); r[i] = 1; return r; });
  for (let sweep = 0; sweep < 40; sweep++) {
    let off = 0; for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) off += A[i][j] * A[i][j];
    if (off < 1e-22) break;
    for (let p = 0; p < n; p++) for (let q = p + 1; q < n; q++) {
      if (Math.abs(A[p][q]) < 1e-300) continue;
      const th = (A[q][q] - A[p][p]) / (2 * A[p][q]); const t = Math.sign(th || 1) / (Math.abs(th) + Math.sqrt(th * th + 1)); const c = 1 / Math.sqrt(t * t + 1), s = t * c;
      for (let k = 0; k < n; k++) { const a = A[k][p], b = A[k][q]; A[k][p] = c * a - s * b; A[k][q] = s * a + c * b; }
      for (let k = 0; k < n; k++) { const a = A[p][k], b = A[q][k]; A[p][k] = c * a - s * b; A[q][k] = s * a + c * b; }
      for (let k = 0; k < n; k++) { const a = V[k][p], b = V[k][q]; V[k][p] = c * a - s * b; V[k][q] = s * a + c * b; }
    }
  }
  return { values: A.map((r, i) => r[i]), vectors: V };
}

// ---------------- the solver ----------------
const FD = 1e-5; // finite-difference step (mm, or mm-equivalent of rotation)
const scaleOf = (comps, opts) => opts.L ?? Math.max(1, ...comps.map((c) => (c.size || 0) / 2));
const tolOf = (L) => Math.max(1e-3, 1e-5 * L);
const stepPose = (T, u, pivot, L, offset = 0) => movePose(T, [u[offset], u[offset + 1], u[offset + 2]], [u[offset + 3] / L, u[offset + 4] / L, u[offset + 5] / L], xfPoint(T, pivot || [0, 0, 0]));

function buildSystem(group, mates, poses, L) {
  const index = new Map(group.map((c, i) => [c.uid, i])); const pose = (uid) => (uid === 0 ? IDENT : poses.get(uid));
  const evalMate = (m, P, dof) => residuals(m, m.refs.map((E) => toWorld(E, P(E.c))), P, L, dof);
  const rows = (P) => { const out = []; for (const m of mates) out.push(evalMate(m, P)); return out; };
  return { index, pose, evalMate, rows };
}
const IDENT = identity();
const flat = (rs) => { const out = []; for (const r of rs) for (const v of r) out.push(v); return out; };

/** Jacobian rows for the mates of a group; only the two components of a mate are perturbed. */
function jacobian(group, mates, poses, L, dof = false) {
  const n = group.length * 6; const { index, pose, evalMate } = buildSystem(group, mates, poses, L); const J = [];
  for (const m of mates) {
    const base = evalMate(m, pose, dof);
    const block = base.map(() => new Float64Array(n));
    for (const cu of mateComps(m)) {
      const k = index.get(cu); if (k === undefined) continue; const C = group[k]; const u = [0, 0, 0, 0, 0, 0];
      for (let j = 0; j < 6; j++) {
        u[j] = FD; const Tp = stepPose(pose(cu), u, C.pivot, L); u[j] = -FD; const Tm = stepPose(pose(cu), u, C.pivot, L); u[j] = 0;
        const rp = evalMate(m, (x) => (x === cu ? Tp : pose(x)), dof); const rm = evalMate(m, (x) => (x === cu ? Tm : pose(x)), dof);
        for (let i = 0; i < base.length; i++) block[i][k * 6 + j] = (rp[i] - rm[i]) / (2 * FD);
      }
    }
    for (let i = 0; i < base.length; i++) J.push(block[i]);
  }
  return J;
}

/** Levenberg-Marquardt on one group. Returns true when every residual is within tolerance. */
function lm(group, mates, poses, L, opts) {
  const tol = tolOf(L); const goal = tol * 1e-3; const n = group.length * 6; const { rows } = buildSystem(group, mates, poses, L);
  const P = (uid) => (uid === 0 ? IDENT : poses.get(uid));
  const fixedPose = (uid) => P(uid);
  const peak = (r) => r.reduce((m, v) => Math.max(m, Math.abs(v)), 0);
  const weight = group.map((c) => opts.weights?.get(c.uid) ?? 1);
  if (!n) return peak(flat(rows(fixedPose))) <= tol;
  let r = flat(rows(fixedPose)); let cost = r.reduce((s, v) => s + v * v, 0); let lambda = 1e-4;
  for (let it = 0; it < (opts.maxIter ?? 80); it++) {
    if (peak(r) <= goal) return true;
    const J = jacobian(group, mates, poses, L); const JTJ = Array.from({ length: n }, () => new Float64Array(n)); const g = new Float64Array(n);
    for (let i = 0; i < J.length; i++) { const row = J[i]; for (let a = 0; a < n; a++) { if (!row[a]) continue; g[a] += row[a] * r[i]; for (let b = 0; b < n; b++) JTJ[a][b] += row[a] * row[b]; } }
    let improved = false;
    while (lambda < 1e9) {
      const A = JTJ.map((row, a) => { const c = Float64Array.from(row); c[a] += lambda * weight[Math.floor(a / 6)]; return c; });
      const x = solveLinear(A, g.map((v) => -v)); if (!x) { lambda *= 8; continue; }
      const trial = new Map(poses); group.forEach((c, k) => trial.set(c.uid, stepPose(poses.get(c.uid), x, c.pivot, L, k * 6)));
      const tr = flat(rows((uid) => (uid === 0 ? IDENT : trial.get(uid)))); const tc = tr.reduce((s, v) => s + v * v, 0);
      if (tc < cost) { const stalled = cost - tc < 1e-16 * Math.max(1, cost); for (const c of group) poses.set(c.uid, trial.get(c.uid)); r = tr; cost = tc; lambda = Math.max(lambda / 4, 1e-12); improved = !stalled; break; }
      lambda *= 4;
    }
    if (!improved) break;
  }
  return peak(r) <= tol;
}

/** Split floating components into groups joined by mates (fixed components and the assembly do not link groups). */
function groupsOf(comps, mates) {
  const parent = new Map(comps.filter((c) => !c.fixed).map((c) => [c.uid, c.uid]));
  const find = (x) => { let r = x; while (parent.get(r) !== r) r = parent.get(r); parent.set(x, r); return r; };
  for (const m of mates) { const ids = mateComps(m).filter((u) => parent.has(u)); for (let i = 1; i < ids.length; i++) parent.set(find(ids[0]), find(ids[i])); }
  const out = new Map(); for (const c of comps) if (!c.fixed) { const r = find(c.uid); if (!out.has(r)) out.set(r, []); out.get(r).push(c); }
  return [...out.values()];
}
const matesOfGroup = (group, mates) => { const ids = new Set(group.map((c) => c.uid)); return mates.filter((m) => mateComps(m).some((u) => ids.has(u))); };

/** Solve one group, nudging it off stationary points (parallel faces asked to be perpendicular, etc). */
function solveGroup(group, mates, poses, L, opts) {
  const start = new Map(group.map((c) => [c.uid, poses.get(c.uid)]));
  if (lm(group, mates, poses, L, opts)) return true;
  const nudges = opts.nudges ?? 4;
  for (let i = 0; i < nudges; i++) {
    const ax = unit([[1, 2, 3], [-3, 1, 2], [2, -3, 1], [1, -1, 2]][i % 4]); const ang = 0.04 * (i + 1); const off = 0.01 * L * (i + 1);
    for (const c of group) { const s = start.get(c.uid); poses.set(c.uid, movePose(s, mul(ax, off), mul(ax, ang), xfPoint(s, c.pivot || [0, 0, 0]))); }
    if (lm(group, mates, poses, L, opts)) return true;
  }
  return false;
}
const mateError = (m, poses, L) => { const P = (u) => (u === 0 ? IDENT : poses.get(u)); if (m.refs.some((E) => !P(E.c))) return Infinity; let e = 0; for (const v of residuals(m, m.refs.map((E) => toWorld(E, P(E.c))), P, L)) e = Math.max(e, Math.abs(v)); return e; };

/**
 * Solve all mates.
 * comps: [{uid, T, fixed, pivot?, size?}], mates: [{uid, type, refs:[E1,E2], align, value, flip, rel, suppressed}]
 * opts: { L, maxIter, nudges, weights: Map(uid -> damping weight), only: uid (solve only this component's group) }
 * Returns { ok, T: Map(uid -> pose), mates: Map(uid -> {ok, error, message}), failed: [uid] }.
 * Mates that cannot be met are reported and left out, and the rest are solved without them, so one conflicting
 * mate does not drag the whole assembly away from its last good position.
 */
export function solveMates(comps, mates, opts = {}) {
  const L = scaleOf(comps, opts); const tol = tolOf(L); const poses = new Map(comps.map((c) => [c.uid, clonePose(c.T)])); const known = new Set(comps.map((c) => c.uid));
  const state = new Map(); const active = [];
  for (const m of mates) {
    if (m.suppressed) { state.set(m.uid, { ok: true, suppressed: true, error: 0 }); continue; }
    if (mateComps(m).some((u) => !known.has(u))) { state.set(m.uid, { ok: false, error: Infinity, message: 'A component of this mate is missing.' }); continue; }
    const problem = mateProblem(m); if (problem) { state.set(m.uid, { ok: false, error: Infinity, message: problem }); continue; }
    active.push(m);
  }
  let groups = groupsOf(comps, active);
  if (opts.only != null) groups = groups.filter((g) => g.some((c) => c.uid === opts.only));
  const failed = [];
  for (const group of groups) {
    const ms = matesOfGroup(group, active); const saved = new Map(group.map((c) => [c.uid, poses.get(c.uid)]));
    if (solveGroup(group, ms, poses, L, opts)) continue;
    // something conflicts: restore, then add the mates one at a time; the first one that cannot be met is the error
    for (const [u, T] of saved) poses.set(u, T);
    if (opts.nudges === 0) { for (const m of ms) if (!state.has(m.uid)) failed.push(m.uid); continue; }
    const good = [];
    for (const m of ms) {
      const trial = new Map(poses);
      if (solveGroup(group, [...good, m], trial, L, opts)) { good.push(m); for (const [u, T] of trial) poses.set(u, T); }
      else { state.set(m.uid, { ok: false, error: mateError(m, trial, L), message: 'This mate is over defining the assembly: it conflicts with other mates.' }); failed.push(m.uid); }
    }
  }
  for (const m of active) { // includes mates between two fixed components, which no group owns
    if (state.has(m.uid)) continue; const e = mateError(m, poses, L); const ok = e <= tol;
    state.set(m.uid, ok ? { ok, error: e } : { ok, error: e, message: 'This mate cannot be satisfied: its components are fixed or fully defined elsewhere.' }); if (!ok && !failed.includes(m.uid)) failed.push(m.uid);
  }
  return { ok: failed.length === 0 && [...state.values()].every((s) => s.ok), T: poses, mates: state, failed };
}

/** A Path mate for DOF analysis: the piece of path the vertex sits on right now, as a straight line. */
function freezePath(m, poses) {
  if ((m.mode || 'free') !== 'free') return m; const [V, Pa] = m.refs; const pose = (u) => (u === 0 ? IDENT : poses.get(u)); const Tv = pose(V.c), Tp = pose(Pa.c); if (!Tv || !Tp) return m;
  const D = pathData(Pa); const at = closestOnPath(D, invPoint(Tp, xfPoint(Tv, V.p))); return { ...m, _fz: { c: at.c, t: tangentAt(D, at.i, at.u) } };
}

/**
 * Remaining degrees of freedom of every component at the given poses: the rank, over that component's 6 unknowns,
 * of the null space of the whole system. A component mated only to a free one therefore still counts as free.
 * Returns { dof: Map(uid -> n), status: 'Fully Defined' | 'Under Defined' | 'Over Defined' }.
 */
/**
 * How one component can still turn under its mates: rank 0 (it cannot), 1 (about `axis`, in world coordinates), 2 or 3.
 * Other floating components in its mate group may follow it, as they do in a drag.
 */
export function rotationFreedom(comps, mates, mateState, uid, opts = {}) {
  const L = scaleOf(comps, opts); const poses = new Map(comps.map((c) => [c.uid, c.T])); const ok = mates.filter((m) => !m.suppressed && mateState?.get(m.uid)?.ok !== false && !mateProblem(m)).map((m) => (m.type === 'path' ? freezePath(m, poses) : m));
  const group = groupsOf(comps, ok).find((g) => g.some((c) => c.uid === uid)); if (!group) return { rank: 0, axis: null };
  const ms = matesOfGroup(group, ok); if (!ms.length) return { rank: 3, axis: null };
  const n = group.length * 6; const J = jacobian(group, ms, poses, L, true); const JTJ = Array.from({ length: n }, () => new Float64Array(n));
  for (const row of J) for (let a = 0; a < n; a++) { if (!row[a]) continue; for (let b = 0; b < n; b++) JTJ[a][b] += row[a] * row[b]; }
  const { values, vectors } = eigenSym(JTJ); const k = group.findIndex((c) => c.uid === uid) * 6 + 3; const M = Array.from({ length: 3 }, () => new Float64Array(3));
  values.forEach((v, i) => { if (v < 1e-6) for (let a = 0; a < 3; a++) for (let b = 0; b < 3; b++) M[a][b] += vectors[k + a][i] * vectors[k + b][i]; });
  const R = eigenSym(M); const free = R.values.map((v, i) => [v, i]).filter(([v]) => v > 1e-6).sort((p, q) => q[0] - p[0]); if (!free.length) return { rank: 0, axis: null };
  const i = free[0][1]; return { rank: free.length, axis: [R.vectors[0][i], R.vectors[1][i], R.vectors[2][i]] };
}

export function analyzeDof(comps, mates, mateState, opts = {}) {
  const L = scaleOf(comps, opts); const poses = new Map(comps.map((c) => [c.uid, c.T])); const dof = new Map(); const ok = mates.filter((m) => !m.suppressed && mateState?.get(m.uid)?.ok !== false && !mateProblem(m)).map((m) => (m.type === 'path' ? freezePath(m, poses) : m));
  for (const c of comps) if (c.fixed) dof.set(c.uid, 0);
  for (const group of groupsOf(comps, ok)) {
    const ms = matesOfGroup(group, ok); const n = group.length * 6; const J = ms.length ? jacobian(group, ms, poses, L, true) : [];
    const JTJ = Array.from({ length: n }, () => new Float64Array(n));
    for (const row of J) for (let a = 0; a < n; a++) { if (!row[a]) continue; for (let b = 0; b < n; b++) JTJ[a][b] += row[a] * row[b]; }
    const { values, vectors } = eigenSym(JTJ); const nullIdx = []; values.forEach((v, i) => { if (v < 1e-6) nullIdx.push(i); });
    group.forEach((c, k) => { // rank of the null space restricted to this component
      const M = Array.from({ length: 6 }, () => new Float64Array(6));
      for (const i of nullIdx) for (let a = 0; a < 6; a++) for (let b = 0; b < 6; b++) M[a][b] += vectors[k * 6 + a][i] * vectors[k * 6 + b][i];
      dof.set(c.uid, eigenSym(M).values.filter((v) => v > 1e-6).length);
    });
  }
  const over = [...(mateState?.values() || [])].some((s) => !s.ok); const under = comps.some((c) => (dof.get(c.uid) || 0) > 0);
  return { dof, status: over ? 'Over Defined' : under ? 'Under Defined' : 'Fully Defined' };
}
