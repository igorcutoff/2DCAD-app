// Reference dimensions in an assembly: driven, display-only distances (or angles) between two picked items.
// Each end is kept as a mate entity in its component's own coordinates, so it follows the component when it moves.
import { entityWorld, xfPoint, invPoint, identity } from './solver.js';

const add = (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const mul = (a, s) => [a[0] * s, a[1] * s, a[2] * s];
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const len = (a) => Math.hypot(a[0], a[1], a[2]);
const foot = (q, p, d) => add(p, mul(d, dot(sub(q, p), d)));
const onPlane = (x, P) => sub(x, mul(P.n, dot(sub(x, P.p), P.n)));
const axisLike = (W) => W.kind === 'cyl' || W.kind === 'line' || W.kind === 'circle';
const dirOf = (W) => W.n || W.d;
const parallel = (u, v) => len(cross(u, v)) < 1e-3; // within about 0.06°: real part faces are never exactly parallel in floating point
/** The point a dimension line ends at on an item: a circle's center, the axis point nearest the pick, or the pick itself. */
const anchor = (W, q) => (W.kind === 'point' || W.kind === 'circle' ? W.p : axisLike(W) ? foot(q, W.p, W.d) : q);

/** Two world items + their world pick points -> { a, b, value, angle, ext }: the two ends of the dimension line, what it reads, and helper lines from each pick to the dimension line. */
export function measureRef(A, B, qa, qb) {
  const line = (a, b) => ({ a, b, value: len(sub(b, a)), angle: false });
  const angle = () => { const c = Math.abs(dot(dirOf(A), dirOf(B))); return { a: anchor(A, qa), b: anchor(B, qb), value: (Math.acos(Math.min(1, c)) * 180) / Math.PI, angle: true }; };
  if (A.kind === 'plane' && B.kind === 'plane') { if (!parallel(A.n, B.n)) return angle(); const m = mul(add(qa, qb), 0.5); const a = onPlane(m, A), b = onPlane(m, B); return { ...line(a, b), ext: [[qa, a], [qb, b]] }; } // halfway between the two picks, so the line sits between the parts
  if (A.kind === 'plane') { const x = anchor(B, qb); return line(onPlane(x, A), x); }
  if (B.kind === 'plane') { const x = anchor(A, qa); return line(x, onPlane(x, B)); }
  if (axisLike(A) && axisLike(B)) { if (!parallel(A.d, B.d)) return angle(); const x = anchor(A, qa); return line(x, foot(x, B.p, B.d)); }
  if (axisLike(A)) { const x = anchor(B, qb); return line(foot(x, A.p, A.d), x); }
  if (axisLike(B)) { const x = anchor(A, qa); return line(x, foot(x, B.p, B.d)); }
  return line(anchor(A, qa), anchor(B, qb));
}

const poseOf = (D, c) => (c ? D.comp(c)?.T : identity());

/** PM selection -> { E, q }: the item as a mate entity, plus the pick point, both in its component's coordinates. */
export function refEnd(D, ctx, r) {
  let E = null; try { E = D.entityFrom(ctx, r); } catch { E = null; }
  if (!E && r.p && (r.t === 'face' || r.t === 'edge')) { // a free-form face or curve: the picked point stands for it
    const c = r.t === 'face' ? ctx.compOfFace(r.fid)?.comp : ctx.resolveEdge(r)?.body.compUid; if (c == null || !D.comp(c)) return null;
    E = { c, kind: 'point', p: invPoint(D.comp(c).T, r.p), src: { t: 'pick' } };
  }
  if (!E || E.kind === 'comp' || E.kind === 'profile' || E.kind === 'path') return null;
  const T = poseOf(D, E.c); if (!T) return null;
  return { E, q: r.p ? invPoint(T, r.p) : E.p.slice() };
}

/** A stored reference dimension, measured where its components are now; null when an end is gone. */
export function refDimNow(D, rd) {
  const W = [], Q = [];
  for (let i = 0; i < 2; i++) { const E = rd.refs[i]; if (!E || E.lost) return null; const T = poseOf(D, E.c); if (!T) return null; W.push(entityWorld(E, T)); Q.push(xfPoint(T, rd.qs[i])); }
  return measureRef(W[0], W[1], Q[0], Q[1]);
}
