// 2D / 3D math helpers shared by the sketcher and the modeling kernel.
import * as THREE from 'three';

export const EPS = 1e-9;
export const TAU = Math.PI * 2;
export const deg = (r) => (r * 180) / Math.PI;
export const rad = (d) => (d * Math.PI) / 180;
export const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

export const v2 = {
  add: (a, b) => [a[0] + b[0], a[1] + b[1]],
  sub: (a, b) => [a[0] - b[0], a[1] - b[1]],
  mul: (a, s) => [a[0] * s, a[1] * s],
  dot: (a, b) => a[0] * b[0] + a[1] * b[1],
  cross: (a, b) => a[0] * b[1] - a[1] * b[0],
  len: (a) => Math.hypot(a[0], a[1]),
  dist: (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]),
  norm: (a) => { const l = Math.hypot(a[0], a[1]) || 1; return [a[0] / l, a[1] / l]; },
  perp: (a) => [-a[1], a[0]],
  lerp: (a, b, t) => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t],
  rot: (a, ang) => { const c = Math.cos(ang), s = Math.sin(ang); return [a[0] * c - a[1] * s, a[0] * s + a[1] * c]; },
  rotAbout: (p, c, ang) => { const d = v2.rot([p[0] - c[0], p[1] - c[1]], ang); return [d[0] + c[0], d[1] + c[1]]; },
  angle: (a) => Math.atan2(a[1], a[0]),
  eq: (a, b, tol = 1e-7) => Math.abs(a[0] - b[0]) < tol && Math.abs(a[1] - b[1]) < tol,
};

export function normAngle(a) { a %= TAU; if (a < 0) a += TAU; return a; }
// CCW sweep from a0 to a1, in (0, 2pi]
export function ccwSweep(a0, a1) { let s = normAngle(a1 - a0); if (s < 1e-12) s = TAU; return s; }
export function angleInArc(a, a0, a1) { return normAngle(a - a0) <= ccwSweep(a0, a1) + 1e-9; }

export function distPointSeg(p, a, b) {
  const d = v2.sub(b, a); const l2 = v2.dot(d, d);
  let t = l2 > 0 ? v2.dot(v2.sub(p, a), d) / l2 : 0; t = clamp(t, 0, 1);
  return { d: v2.dist(p, v2.add(a, v2.mul(d, t))), t };
}
export function projectPointLine(p, a, b) {
  const d = v2.sub(b, a); const l2 = v2.dot(d, d) || 1;
  const t = v2.dot(v2.sub(p, a), d) / l2;
  return { t, p: v2.add(a, v2.mul(d, t)) };
}
// Segment-segment intersection. Returns {t,u,p} or null
export function segSeg(a, b, c, d, infinite = false) {
  const r = v2.sub(b, a), s = v2.sub(d, c); const den = v2.cross(r, s);
  if (Math.abs(den) < 1e-14) return null;
  const t = v2.cross(v2.sub(c, a), s) / den, u = v2.cross(v2.sub(c, a), r) / den;
  if (!infinite && (t < -1e-9 || t > 1 + 1e-9 || u < -1e-9 || u > 1 + 1e-9)) return null;
  return { t, u, p: v2.add(a, v2.mul(r, t)) };
}
export function lineCircle(a, b, c, r) { // infinite line params t
  const d = v2.sub(b, a), f = v2.sub(a, c);
  const A = v2.dot(d, d), B = 2 * v2.dot(f, d), C = v2.dot(f, f) - r * r;
  let disc = B * B - 4 * A * C; if (disc < -1e-12 || A < 1e-18) return [];
  disc = Math.max(0, disc); const sq = Math.sqrt(disc);
  const ts = disc < 1e-14 ? [-B / (2 * A)] : [(-B - sq) / (2 * A), (-B + sq) / (2 * A)];
  return ts.map((t) => ({ t, p: v2.add(a, v2.mul(d, t)) }));
}
export function circleCircle(c1, r1, c2, r2) {
  const d = v2.dist(c1, c2); if (d < 1e-12 || d > r1 + r2 + 1e-9 || d < Math.abs(r1 - r2) - 1e-9) return [];
  const a = (r1 * r1 - r2 * r2 + d * d) / (2 * d); const h = Math.sqrt(Math.max(0, r1 * r1 - a * a));
  const m = v2.add(c1, v2.mul(v2.sub(c2, c1), a / d)); const pr = v2.mul(v2.perp(v2.sub(c2, c1)), h / d);
  return h < 1e-10 ? [m] : [v2.add(m, pr), v2.sub(m, pr)];
}
export function circleFrom3(a, b, c) {
  const d = 2 * (a[0] * (b[1] - c[1]) + b[0] * (c[1] - a[1]) + c[0] * (a[1] - b[1]));
  if (Math.abs(d) < 1e-12) return null;
  const a2 = a[0] * a[0] + a[1] * a[1], b2 = b[0] * b[0] + b[1] * b[1], c2 = c[0] * c[0] + c[1] * c[1];
  const x = (a2 * (b[1] - c[1]) + b2 * (c[1] - a[1]) + c2 * (a[1] - b[1])) / d;
  const y = (a2 * (c[0] - b[0]) + b2 * (a[0] - c[0]) + c2 * (b[0] - a[0])) / d;
  return { c: [x, y], r: Math.hypot(a[0] - x, a[1] - y) };
}
export function polyArea(pts) { let s = 0; for (let i = 0, n = pts.length; i < n; i++) { const a = pts[i], b = pts[(i + 1) % n]; s += a[0] * b[1] - b[0] * a[1]; } return s / 2; }
export function pointInPoly(p, pts) {
  let inside = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const a = pts[i], b = pts[j];
    if ((a[1] > p[1]) !== (b[1] > p[1]) && p[0] < ((b[0] - a[0]) * (p[1] - a[1])) / (b[1] - a[1]) + a[0]) inside = !inside;
  }
  return inside;
}
export function polylineLength(pts) { let L = 0; for (let i = 1; i < pts.length; i++) L += v2.dist(pts[i - 1], pts[i]); return L; }
export function resamplePolyline(pts, n, closed) {
  const P = closed ? [...pts, pts[0]] : pts; const L = polylineLength(P); const out = [];
  const cnt = closed ? n : n - 1; let seg = 0, acc = 0;
  for (let k = 0; k <= cnt; k++) {
    if (closed && k === cnt) break;
    const target = (L * k) / cnt;
    while (seg < P.length - 2 && acc + v2.dist(P[seg], P[seg + 1]) < target - 1e-12) { acc += v2.dist(P[seg], P[seg + 1]); seg++; }
    const sl = v2.dist(P[seg], P[seg + 1]) || 1; out.push(v2.lerp(P[seg], P[seg + 1], clamp((target - acc) / sl, 0, 1)));
  }
  return out;
}

// ---------- 3D plane frames ----------
export class Frame {
  constructor(o, x, y, n) {
    this.o = o.clone(); this.x = x.clone().normalize(); this.n = n ? n.clone().normalize() : new THREE.Vector3().crossVectors(x, y).normalize();
    this.y = y ? y.clone().normalize() : new THREE.Vector3().crossVectors(this.n, this.x).normalize();
  }
  static fromJSON(j) { return new Frame(new THREE.Vector3(...j.o), new THREE.Vector3(...j.x), new THREE.Vector3(...j.y), new THREE.Vector3(...j.n)); }
  toJSON() { return { o: this.o.toArray(), x: this.x.toArray(), y: this.y.toArray(), n: this.n.toArray() }; }
  to3(p) { return this.o.clone().addScaledVector(this.x, p[0]).addScaledVector(this.y, p[1]); }
  to2(v) { const d = v.clone().sub(this.o); return [d.dot(this.x), d.dot(this.y)]; }
  dist(v) { return v.clone().sub(this.o).dot(this.n); }
  matrix() { return new THREE.Matrix4().makeBasis(this.x, this.y, this.n).setPosition(this.o); }
  clone() { return new Frame(this.o, this.x, this.y, this.n); }
  // ray-plane intersection
  intersectRay(ray) { const den = ray.direction.dot(this.n); if (Math.abs(den) < 1e-12) return null; const t = this.o.clone().sub(ray.origin).dot(this.n) / den; return ray.origin.clone().addScaledVector(ray.direction, t); }
  static fromPointNormal(o, n, hintX) {
    n = n.clone().normalize();
    let x = hintX ? hintX.clone() : (Math.abs(n.y) < 0.9 ? new THREE.Vector3(0, 1, 0).cross(n) : new THREE.Vector3(1, 0, 0).cross(n).negate());
    if (!hintX) { // prefer world-aligned axes like a CAD sketcher would
      if (Math.abs(n.z) > 0.999) x = new THREE.Vector3(Math.sign(n.z), 0, 0);
      else if (Math.abs(n.y) > 0.999) x = new THREE.Vector3(1, 0, 0);
      else if (Math.abs(n.x) > 0.999) x = new THREE.Vector3(0, 0, -Math.sign(n.x));
    }
    x.addScaledVector(n, -x.dot(n)).normalize();
    const y = new THREE.Vector3().crossVectors(n, x).normalize();
    return new Frame(o, x, y, n);
  }
}

export const STD_PLANES = {
  front: () => new Frame(new THREE.Vector3(), new THREE.Vector3(1, 0, 0), new THREE.Vector3(0, 1, 0), new THREE.Vector3(0, 0, 1)),
  top: () => new Frame(new THREE.Vector3(), new THREE.Vector3(1, 0, 0), new THREE.Vector3(0, 0, -1), new THREE.Vector3(0, 1, 0)),
  right: () => new Frame(new THREE.Vector3(), new THREE.Vector3(0, 0, -1), new THREE.Vector3(0, 1, 0), new THREE.Vector3(1, 0, 0)),
};

// expression evaluation for numeric fields: "10+5", "=25/2", "1in", "30deg"
export function evalExpr(str, unit = 'mm') {
  if (typeof str === 'number') return str;
  let s = String(str).trim().replace(/^=/, '').replace(/,/g, '.');
  if (!s) return NaN;
  const conv = { mm: 1, cm: 10, m: 1000, in: 25.4, '"': 25.4, ft: 304.8, um: 0.001 };
  const aconv = { deg: 1, '°': 1, rad: 180 / Math.PI };
  s = s.replace(/(\d*\.?\d+)\s*(mm|cm|m|in|"|ft|um|deg|°|rad)/g, (m, n, u) => {
    if (unit === 'deg') return aconv[u] ? `(${n}*${aconv[u]})` : n;
    return conv[u] ? `(${n}*${conv[u]})` : n;
  });
  if (!/^[0-9+\-*/().\s^eE]*$/.test(s.replace(/pi|sqrt|sin|cos|tan|abs/g, ''))) return NaN;
  s = s.replace(/\^/g, '**').replace(/\bpi\b/g, 'Math.PI').replace(/\b(sqrt|sin|cos|tan|abs)\(/g, 'Math.$1(');
  try { const v = Function(`"use strict";return (${s});`)(); return typeof v === 'number' && isFinite(v) ? v : NaN; } catch { return NaN; }
}
export function fmt(v, dec = 2) { if (!isFinite(v)) return '—'; return (Math.abs(v) < 0.5 * 10 ** -dec ? 0 : v).toFixed(dec); }
