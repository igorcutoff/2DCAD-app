// 2D sketch model: points/entities share a parameter vector solved by solver.js.
import { solve, analyze, isRedundant } from './solver.js';
import { v2, TAU, ccwSweep, normAngle, deg, rad, distPointSeg, angleInArc } from '../util/math.js';

export const ENT_TYPES = ['line', 'circle', 'arc', 'ellipse', 'ellarc', 'spline', 'bspline', 'conic', 'polyline', 'text'];

export class Sketch {
  constructor() {
    this.P = []; this.items = new Map(); this.rels = []; this.dims = []; this.blocks = []; this.nextId = 1; this.pics = []; /* pictures to trace over (sketch/pictures.js) */
    this.status = 'Under Defined'; this.defined = new Set(); this.bad = new Set(); this.solveOk = true;
    this.origin = this.addPoint(0, 0, { fixed: true, isOrigin: true });
  }
  // ---------------- creation ----------------
  param(v) { this.P.push(v); return this.P.length - 1; }
  addPoint(x, y, o = {}) { const id = this.nextId++; this.items.set(id, { id, type: 'point', x: this.param(x), y: this.param(y), ...o }); return id; }
  add(e) { e.id = this.nextId++; e.construction = !!e.construction; this.items.set(e.id, e); return e.id; }
  addLine(p1, p2, o = {}) { return this.add({ type: 'line', p1, p2, ...o }); }
  addCircle(c, r, o = {}) { return this.add({ type: 'circle', c, r: this.param(r), ...o }); }
  addArc(c, p1, p2, o = {}) { return this.add({ type: 'arc', c, p1, p2, ...o }); }
  addEllipse(c, pa, rb, o = {}) { return this.add({ type: 'ellipse', c, pa, rb: this.param(rb), ...o }); }
  addEllArc(c, pa, rb, p1, p2, o = {}) { return this.add({ type: 'ellarc', c, pa, rb: this.param(rb), p1, p2, ...o }); }
  addSpline(pts, o = {}) { return this.add({ type: 'spline', pts, closed: false, ...o }); }
  addBSpline(pts, o = {}) { return this.add({ type: 'bspline', pts, ...o }); }
  addConic(p1, pc, p2, rho, o = {}) { return this.add({ type: 'conic', p1, pc, p2, rho, ...o }); }
  addPolyline(pts, o = {}) { return this.add({ type: 'polyline', pts, ...o }); }
  addText(p, text, h, o = {}) { return this.add({ type: 'text', p, text, h, angle: 0, ...o }); }
  addRel(type, refs, extra = {}) { const r = { id: this.nextId++, type, refs, ...extra }; this.rels.push(r); return r; }
  addDim(type, refs, value, extra = {}) { const d = { id: this.nextId++, type, refs, value, driven: false, ...extra }; this.dims.push(d); return d; }

  get(id) { return this.items.get(id); }
  xy(pid) { const p = this.items.get(pid); return [this.P[p.x], this.P[p.y]]; }
  setXY(pid, q) { const p = this.items.get(pid); this.P[p.x] = q[0]; this.P[p.y] = q[1]; }
  points() { return [...this.items.values()].filter((i) => i.type === 'point'); }
  entities() { return [...this.items.values()].filter((i) => i.type !== 'point'); }
  radius(e) {
    if (e.type === 'circle') return this.P[e.r];
    if (e.type === 'arc') return v2.dist(this.xy(e.c), this.xy(e.p1));
    return 0;
  }
  // points owned by an entity (excluding shared refs semantics)
  entPoints(e) {
    switch (e.type) {
      case 'line': return [e.p1, e.p2];
      case 'circle': return [e.c];
      case 'arc': return [e.c, e.p1, e.p2];
      case 'ellipse': return [e.c, e.pa];
      case 'ellarc': return [e.c, e.pa, e.p1, e.p2];
      case 'spline': case 'bspline': case 'polyline': return [...e.pts];
      case 'conic': return [e.p1, e.pc, e.p2];
      case 'text': return [e.p];
      default: return [];
    }
  }
  endpoints(e) {
    switch (e.type) {
      case 'line': case 'arc': case 'ellarc': case 'conic': return [e.p1, e.p2];
      case 'spline': case 'bspline': case 'polyline': return e.closed ? [] : [e.pts[0], e.pts[e.pts.length - 1]];
      default: return [];
    }
  }
  entParams(e) {
    const out = []; for (const pid of this.entPoints(e)) { const p = this.get(pid); out.push(p.x, p.y); }
    if (e.r !== undefined) out.push(e.r); if (e.rb !== undefined) out.push(e.rb); return out;
  }
  // entities that reference a point
  users(pid) { return this.entities().filter((e) => this.entPoints(e).includes(pid)); }
  /** A part edge the sketch holds only so relations and dimensions can use it (`edgeRef`): it is never drawn as a line of its own, picked, snapped to or cut against; the part's edge itself is what is seen. True for such a line and for a point only such lines use. */
  isRef(id) { const it = this.get(id); if (!it) return false; if (it.type !== 'point') return !!it.edgeRef; if (it.isOrigin || it.standalone) return false; const us = this.users(id); return us.length > 0 && us.every((e) => e.edgeRef); }

  // ---------------- geometry sampling ----------------
  ellipseAxes(e) { const c = this.xy(e.c), pa = this.xy(e.pa); const a = v2.dist(c, pa); return { c, a, b: Math.abs(this.P[e.rb]), rot: v2.angle(v2.sub(pa, c)) }; }
  ellipsePoint(E, t) { const p = [E.a * Math.cos(t), E.b * Math.sin(t)]; return v2.add(E.c, v2.rot(p, E.rot)); }
  ellipseParam(E, q) { const l = v2.rot(v2.sub(q, E.c), -E.rot); return Math.atan2(l[1] / (E.b || 1e-9), l[0] / (E.a || 1e-9)); }
  arcInfo(e) { const c = this.xy(e.c), p1 = this.xy(e.p1), p2 = this.xy(e.p2); const r = v2.dist(c, p1); const a0 = v2.angle(v2.sub(p1, c)), a1 = v2.angle(v2.sub(p2, c)); return { c, r, a0, a1, sweep: ccwSweep(a0, a1) }; }

  sample(e, seg = 1) {
    const N = (n) => Math.max(4, Math.ceil(n * seg));
    switch (e.type) {
      case 'line': return [this.xy(e.p1), this.xy(e.p2)];
      case 'circle': { const c = this.xy(e.c), r = this.P[e.r]; const n = N(72); const o = []; for (let i = 0; i <= n; i++) { const t = (i / n) * TAU; o.push([c[0] + r * Math.cos(t), c[1] + r * Math.sin(t)]); } return o; }
      case 'arc': { const A = this.arcInfo(e); const n = N(Math.ceil((A.sweep / TAU) * 72) + 2); const o = []; for (let i = 0; i <= n; i++) { const t = A.a0 + (A.sweep * i) / n; o.push([A.c[0] + A.r * Math.cos(t), A.c[1] + A.r * Math.sin(t)]); } o[0] = this.xy(e.p1); o[n] = this.xy(e.p2); return o; }
      case 'ellipse': { const E = this.ellipseAxes(e); const n = N(80); const o = []; for (let i = 0; i <= n; i++) o.push(this.ellipsePoint(E, (i / n) * TAU)); return o; }
      case 'ellarc': { const E = this.ellipseAxes(e); const t0 = this.ellipseParam(E, this.xy(e.p1)), t1 = this.ellipseParam(E, this.xy(e.p2)); const sw = ccwSweep(t0, t1); const n = N(Math.ceil((sw / TAU) * 80) + 2); const o = []; for (let i = 0; i <= n; i++) o.push(this.ellipsePoint(E, t0 + (sw * i) / n)); o[0] = this.xy(e.p1); o[n] = this.xy(e.p2); return o; }
      case 'conic': { const a = this.xy(e.p1), b = this.xy(e.pc), c = this.xy(e.p2); const w = e.rho / (1 - e.rho); const n = N(40); const o = []; for (let i = 0; i <= n; i++) { const t = i / n, u = 1 - t; const k0 = u * u, k1 = 2 * u * t * w, k2 = t * t; const d = k0 + k1 + k2; o.push([(k0 * a[0] + k1 * b[0] + k2 * c[0]) / d, (k0 * a[1] + k1 * b[1] + k2 * c[1]) / d]); } return o; }
      case 'spline': return catmullRom(e.pts.map((p) => this.xy(p)), e.closed, N(16));
      case 'bspline': return bspline(e.pts.map((p) => this.xy(p)), N(24));
      case 'polyline': { const o = e.pts.map((p) => this.xy(p)); if (e.closed) o.push(o[0]); return o; }
      case 'text': return [];
      default: return [];
    }
  }
  isClosedEnt(e) { return e.type === 'circle' || e.type === 'ellipse' || ((e.type === 'spline' || e.type === 'polyline') && e.closed); }

  // tangent direction of entity at endpoint pid (pointing away from the entity)
  tangentAt(e, pid) {
    const s = this.sample(e, 2); if (s.length < 2) return null;
    if (pid === this.endpoints(e)[0]) return v2.norm(v2.sub(s[0], s[1]));
    return v2.norm(v2.sub(s[s.length - 1], s[s.length - 2]));
  }

  // distance from sketch point q to entity
  distTo(e, q) {
    if (e.type === 'text') { const p = this.xy(e.p); const w = e.h * 0.6 * e.text.length; return q[0] >= p[0] && q[0] <= p[0] + w && q[1] >= p[1] && q[1] <= p[1] + e.h ? 0 : 1e9; }
    const s = this.sample(e); let best = Infinity;
    for (let i = 1; i < s.length; i++) best = Math.min(best, distPointSeg(q, s[i - 1], s[i]).d);
    return best;
  }

  // ---------------- constraint equations ----------------
  /** The x (k = 0) or y (k = 1) axis of a relation or dimension, turned by its `ang` (radians) when its block was rotated. */
  _ax(r, k) { const a = r.ang || 0, c = Math.cos(a), s = Math.sin(a); return k ? [-s, c] : [c, s]; }
  _px(id) { return this.get(id).x; } _py(id) { return this.get(id).y; }
  _lineDeps(l) { const a = this.get(l.p1), b = this.get(l.p2); return [a.x, a.y, b.x, b.y]; }
  _circDeps(e) { const c = this.get(e.c); if (e.type === 'circle') return [c.x, c.y, e.r]; if (e.type === 'arc') { const p = this.get(e.p1); return [c.x, c.y, p.x, p.y]; } if (e.type === 'point') return [e.x, e.y]; return [c.x, c.y]; }
  _center(P, e) { if (e.type === 'point') return [P[e.x], P[e.y]]; const c = this.get(e.c); return [P[c.x], P[c.y]]; }
  _rad(P, e) { if (e.type === 'circle') return P[e.r]; if (e.type === 'arc') { const c = this.get(e.c), p = this.get(e.p1); return Math.hypot(P[p.x] - P[c.x], P[p.y] - P[c.y]); } return 0; }
  _L(P, l) { const a = this.get(l.p1), b = this.get(l.p2); return { a: [P[a.x], P[a.y]], b: [P[b.x], P[b.y]] }; }

  /** The arc's end that line L (or a collinear piece of it, after a trim) ends on, or null. */
  _contactPoint(L, A) {
    const ends = new Set([A.p1, A.p2]); for (const r of this.rels) if (r.type === 'coincident') { if (ends.has(r.refs[0])) ends.add(r.refs[1]); else if (ends.has(r.refs[1])) ends.add(r.refs[0]); }
    const seen = new Set([L.id]); const list = [L]; for (let i = 0; i < list.length; i++) { const e = list[i]; for (const pid of [e.p1, e.p2]) if (ends.has(pid)) return pid; for (const r of this.rels) { if (r.type !== 'collinear' || !r.refs.includes(e.id)) continue; const o = r.refs.find((x) => x !== e.id); const ol = this.get(o); if (ol?.type === 'line' && !seen.has(o)) { seen.add(o); list.push(ol); } } }
    return null;
  }
  // returns solver constraints for one relation/dimension
  eqs(r, isDim = false) {
    // A relation made on three or more items at once (Collinear on four lines, Equal on three circles, ...) ties each of them
    // to the first; before, only the first two were held and the rest were silently left free.
    if (!isDim && r.refs?.length > 2 && ['collinear', 'equal', 'parallel', 'concentric', 'coradial', 'coincident'].includes(r.type)) {
      const F = this.fixedSet(); const pinned = (q) => { const p = this.get(q); return !!p && (p.fixed || (F.has(p.x) && F.has(p.y))); };
      const held = (id) => { const e = this.get(id); if (!e) return false; if (e.type === 'point') return pinned(id); const pts = [e.p1, e.p2, e.c].filter((q) => q != null); return pts.length > 0 && pts.every(pinned); };
      const k = Math.max(0, r.refs.findIndex(held)); const A = r.refs[k]; const out = []; for (const id of r.refs) if (id !== A) out.push(...this.eqs({ ...r, refs: [A, id] })); return out; } // each tied to one that cannot move, if there is one: the solver gets there in a few steps
    const S = this; const g = (id) => S.get(id); const out = [];
    const pt = (P, id) => { const p = g(id); return [P[p.x], P[p.y]]; };
    const pdeps = (id) => { const p = g(id); return [p.x, p.y]; };
    const t = r.type; const R = r.refs;
    const lineOf = (id) => g(id);
    switch (t) {
      case 'regular': { // refs: circle, then the sides in order. Every corner is the first corner turned about the centre, so the shape cannot fold or skew
        const e = g(R[0]); const corners = R.slice(1).map((id) => g(id).p1); const n = corners.length; const k = r.tangent ? Math.cos(Math.PI / n) : 1;
        out.push({ deps: [...S._circDeps(e), ...pdeps(corners[0])], f: (P) => { const c = S._center(P, e); return [v2.dist(pt(P, corners[0]), c) * k - S._rad(P, e)]; } });
        for (let i = 1; i < n; i++) { const a = (2 * Math.PI * i) / n, ca = Math.cos(a), sa = Math.sin(a); out.push({ deps: [...S._circDeps(e), ...pdeps(corners[0]), ...pdeps(corners[i])], f: (P) => { const c = S._center(P, e); const u = v2.sub(pt(P, corners[0]), c), v = v2.sub(pt(P, corners[i]), c); return [v[0] - (u[0] * ca - u[1] * sa), v[1] - (u[0] * sa + u[1] * ca)]; } }); }
        break;
      }
      case 'coincident': out.push({ deps: [...pdeps(R[0]), ...pdeps(R[1])], f: (P) => { const a = pt(P, R[0]), b = pt(P, R[1]); return [a[0] - b[0], a[1] - b[1]]; } }); break;
      case 'pointOn': {
        const e = g(R[1]); const pd = pdeps(R[0]);
        if (e.type === 'line') out.push({ deps: [...pd, ...S._lineDeps(e)], f: (P) => { const p = pt(P, R[0]); const { a, b } = S._L(P, e); const d = v2.sub(b, a); const l = v2.len(d) || 1e-9; return [v2.cross(v2.sub(p, a), d) / l]; } });
        else if (e.type === 'circle' || e.type === 'arc') out.push({ deps: [...pd, ...S._circDeps(e)], f: (P) => [v2.dist(pt(P, R[0]), S._center(P, e)) - S._rad(P, e)] });
        else if (e.type === 'ellipse' || e.type === 'ellarc') out.push(S._onEllipse(R[0], e));
        else if (e.type === 'point') out.push({ deps: [...pd, ...pdeps(R[1])], f: (P) => { const a = pt(P, R[0]), b = pt(P, R[1]); return [a[0] - b[0], a[1] - b[1]]; } });
        break;
      }
      case 'midpoint': { const l = lineOf(R[1]); out.push({ deps: [...pdeps(R[0]), ...S._lineDeps(l)], f: (P) => { const p = pt(P, R[0]); const { a, b } = S._L(P, l); return [p[0] - (a[0] + b[0]) / 2, p[1] - (a[1] + b[1]) / 2]; } }); break; }
      case 'horizontal': case 'vertical': {
        const n = S._ax(r, t === 'horizontal' ? 1 : 0); // r.ang: the relation turned with its block (a rotated block keeps its Horizontal and Vertical along its own axes)
        let A, B; if (R.length === 1) { const l = lineOf(R[0]); A = l.p1; B = l.p2; } else { A = R[0]; B = R[1]; }
        out.push({ deps: [...pdeps(A), ...pdeps(B)], f: (P) => [v2.dot(v2.sub(pt(P, A), pt(P, B)), n)] }); break;
      }
      case 'parallel': case 'perpendicular': {
        const l1 = lineOf(R[0]), l2 = lineOf(R[1]);
        out.push({ deps: [...S._lineDeps(l1), ...S._lineDeps(l2)], f: (P) => { const A = S._L(P, l1), B = S._L(P, l2); const d1 = v2.norm(v2.sub(A.b, A.a)), d2 = v2.norm(v2.sub(B.b, B.a)); return [t === 'perpendicular' ? v2.dot(d1, d2) : v2.cross(d1, d2)]; } });
        break;
      }
      case 'collinear': {
        let A = lineOf(R[0]), B = lineOf(R[1]); const held = (l) => [l.p1, l.p2].every((pid) => g(pid)?.fixed); if (held(A) && !held(B)) [A, B] = [B, A];
        if (held(B)) { for (const end of ['p1', 'p2']) out.push({ deps: [...pdeps(A[end]), ...S._lineDeps(B)], f: (P) => { const p = pt(P, A[end]); const { a, b } = S._L(P, B); const d = v2.sub(b, a); return [v2.cross(v2.sub(p, a), d) / (v2.len(d) || 1e-9)]; } }); break; } /* in line with a line that cannot move (a part edge brought in): both ends simply go onto it. As a turn plus an offset it fought a Horizontal or Vertical on the same line, and the solve gave up with the line squashed */
        out.push({ deps: [...S._lineDeps(A), ...S._lineDeps(B)], f: (P) => { const L1 = S._L(P, A), L2 = S._L(P, B); return [v2.cross(v2.norm(v2.sub(L1.b, L1.a)), v2.norm(v2.sub(L2.b, L2.a)))]; } });
        out.push({ deps: [...S._lineDeps(A), ...S._lineDeps(B)], f: (P) => { const L1 = S._L(P, A), L2 = S._L(P, B); const d = v2.sub(L1.b, L1.a); return [v2.cross(v2.sub(L2.a, L1.a), d) / (v2.len(d) || 1e-9)]; } }); /* two lines that both move: one turn and one offset (both ends on the other line would let a piece shrink to nothing to meet it) */
        break;
      }
      case 'equal': {
        const a = g(R[0]), b = g(R[1]);
        if (a.type === 'line' && b.type === 'line') out.push({ deps: [...S._lineDeps(a), ...S._lineDeps(b)], f: (P) => { const A = S._L(P, a), B = S._L(P, b); return [v2.dist(A.a, A.b) - v2.dist(B.a, B.b)]; } });
        else out.push({ deps: [...S._circDeps(a), ...S._circDeps(b)], f: (P) => [S._rad(P, a) - S._rad(P, b)] });
        break;
      }
      case 'concentric': { const a = g(R[0]), b = g(R[1]); out.push({ deps: [...S._circDeps(a), ...S._circDeps(b)], f: (P) => { const c1 = S._center(P, a), c2 = S._center(P, b); return [c1[0] - c2[0], c1[1] - c2[1]]; } }); break; }
      case 'offset': { // an offset copy: a line stays parallel to its parent, a circle or arc concentric, and each copy keeps the distance of the first copy made with it (its lead), which the offset dimension drives
        const pa = g(R[0]), ch = g(R[1]); if (!pa || !ch) break; const lead = r.lead != null ? S.rels.find((x) => x.id === r.lead && x.type === 'offset' && g(x.refs[0]) && g(x.refs[1])) : null;
        const gap = (P, rr, q) => { const a = g(rr.refs[0]), c = g(rr.refs[1]); if (a.type === 'line') { const { a: A, b: B } = S._L(P, a); const d = v2.sub(B, A); return rr.sign * v2.cross(v2.sub(pt(P, q ?? c.p1), A), d) / (v2.len(d) || 1e-9); } return rr.sign * (S._rad(P, c) - S._rad(P, a)); };
        const deps = (rr) => { const a = g(rr.refs[0]), c = g(rr.refs[1]); return a.type === 'line' ? [...S._lineDeps(a), ...S._lineDeps(c)] : [...S._circDeps(a), ...S._circDeps(c)]; };
        if (pa.type === 'line') { if (!lead) out.push(...S.eqs({ type: 'parallel', refs: R })); else out.push({ deps: [...deps(r), ...deps(lead)], f: (P) => { const D = gap(P, lead); return [gap(P, r, ch.p1) - D, gap(P, r, ch.p2) - D]; } }); }
        else { out.push(...S.eqs({ type: 'concentric', refs: R })); if (lead) out.push({ deps: [...deps(r), ...deps(lead)], f: (P) => [gap(P, r) - gap(P, lead)] }); }
        break;
      }
      case 'coradial': { const a = g(R[0]), b = g(R[1]); out.push(...S.eqs({ type: 'concentric', refs: R }), ...S.eqs({ type: 'equal', refs: R })); break; }
      case 'tangent': {
        let a = g(R[0]), b = g(R[1]);
        if (b.type === 'line' && a.type !== 'line') [a, b] = [b, a];
        if (a.type === 'line' && (b.type === 'circle' || b.type === 'arc')) {
          // a line that ends on the arc: its contact is that end, and the line must be square to the radius there. (Distance = radius is a double root at that point, so the solver cannot move it.)
          const q = b.type === 'arc' ? S._contactPoint(a, b) : null; if (q != null) { out.push({ deps: [...S._lineDeps(a), ...S._circDeps(b), ...pdeps(q)], f: (P) => { const { a: A, b: B } = S._L(P, a); const d = v2.sub(B, A); return [v2.dot(v2.sub(pt(P, q), S._center(P, b)), d) / (v2.len(d) || 1e-9)]; } }); break; }
          const s = r.sign ?? 1; out.push({ deps: [...S._lineDeps(a), ...S._circDeps(b)], f: (P) => { const { a: A, b: B } = S._L(P, a); const d = v2.sub(B, A); const c = S._center(P, b); return [v2.cross(v2.sub(c, A), d) / (v2.len(d) || 1e-9) - s * S._rad(P, b)]; } });
        } else if ((a.type === 'circle' || a.type === 'arc') && (b.type === 'circle' || b.type === 'arc')) {
          const internal = !!r.internal; out.push({ deps: [...S._circDeps(a), ...S._circDeps(b)], f: (P) => { const D = v2.dist(S._center(P, a), S._center(P, b)); const r1 = S._rad(P, a), r2 = S._rad(P, b); return [internal ? D - Math.abs(r1 - r2) : D - (r1 + r2)]; } });
        } else if (a.type === 'line' && b.type === 'line') {
          out.push(...S.eqs({ type: 'collinear', refs: [a.id, b.id] }));
        } else if (r.at) { // endpoint tangency between generic curves: align tangent directions at shared point
          const pid = r.at; out.push({ deps: [...S.entParams(a), ...S.entParams(b)], f: () => { const t1 = S.tangentAt(a, pid), t2 = S.tangentAt(b, pid); return t1 && t2 ? [v2.cross(t1, t2)] : [0]; } });
        }
        break;
      }
      case 'symmetric': { const l = lineOf(R[2]); out.push({ deps: [...pdeps(R[0]), ...pdeps(R[1]), ...S._lineDeps(l)], f: (P) => { const p = pt(P, R[0]), q = pt(P, R[1]); const { a, b } = S._L(P, l); const d = v2.sub(b, a); const m = v2.mul(v2.add(p, q), 0.5); const L = v2.len(d) || 1e-9; return [v2.dot(v2.sub(q, p), d) / L, v2.cross(v2.sub(m, a), d) / L]; } }); break; }
      case 'intersection': out.push(...S.eqs({ type: 'pointOn', refs: [R[0], R[1]] }), ...S.eqs({ type: 'pointOn', refs: [R[0], R[2]] })); break;
      case 'fix': break; // handled through fixed parameter set
      // ---------- dimensions ----------
      case 'distance': {
        const v = r.value; const [A, B] = R; const ea = g(A), eb = g(B);
        if (ea.type === 'point' && eb.type === 'point') out.push({ deps: [...pdeps(A), ...pdeps(B)], f: (P) => [v2.dist(pt(P, A), pt(P, B)) - v] });
        else if (ea.type === 'line' || eb.type === 'line') { // point-line or line-line(parallel) distance
          const [L, Q] = ea.type === 'line' && eb.type !== 'line' ? [ea, B] : eb.type === 'line' && ea.type !== 'line' ? [eb, A] : [ea, eb.p1];
          const s = r.sign ?? 1; out.push({ deps: [...S._lineDeps(L), ...pdeps(Q)], f: (P) => { const { a, b } = S._L(P, L); const d = v2.sub(b, a); return [v2.cross(v2.sub(pt(P, Q), a), d) / (v2.len(d) || 1e-9) - s * v]; } });
        }
        break;
      }
      case 'hdist': case 'vdist': { const u = S._ax(r, t === 'hdist' ? 0 : 1); const s = r.sign ?? 1; const [A, B] = R; out.push({ deps: [...pdeps(A), ...pdeps(B)], f: (P) => [v2.dot(v2.sub(pt(P, B), pt(P, A)), u) - s * r.value] }); break; }
      case 'length': { const l = lineOf(R[0]); out.push({ deps: S._lineDeps(l), f: (P) => { const { a, b } = S._L(P, l); return [v2.dist(a, b) - r.value]; } }); break; }
      case 'radius': case 'diameter': { const e = g(R[0]); const k = t === 'diameter' ? 0.5 : 1; out.push({ deps: S._circDeps(e), f: (P) => [S._rad(P, e) - r.value * k] }); break; }
      case 'angle': {
        const l1 = lineOf(R[0]), l2 = lineOf(R[1]); const s = r.sign ?? 1; const th = rad(r.value) * s + (r.flip ? Math.PI : 0);
        out.push({ deps: [...S._lineDeps(l1), ...S._lineDeps(l2)], f: (P) => { const A = S._L(P, l1), B = S._L(P, l2); const d1 = v2.norm(v2.sub(A.b, A.a)), d2 = v2.norm(v2.sub(B.b, B.a)); return [v2.cross(d1, d2) * Math.cos(th) - v2.dot(d1, d2) * Math.sin(th)]; } });
        break;
      }
      case 'axisLen': { const e = g(R[0]); const which = r.which; out.push({ deps: [...pdeps(e.c), ...pdeps(e.pa), e.rb], f: (P) => [which === 'major' ? v2.dist(pt(P, e.c), pt(P, e.pa)) - r.value : Math.abs(P[e.rb]) - r.value] }); break; }
      default: break;
    }
    return out;
  }
  _onEllipse(pid, e) {
    const S = this; const p = S.get(pid), c = S.get(e.c), pa = S.get(e.pa);
    return { deps: [p.x, p.y, c.x, c.y, pa.x, pa.y, e.rb], f: (P) => { const C = [P[c.x], P[c.y]], A = [P[pa.x], P[pa.y]]; const a = v2.dist(C, A) || 1e-9, b = Math.abs(P[e.rb]) || 1e-9; const l = v2.rot(v2.sub([P[p.x], P[p.y]], C), -v2.angle(v2.sub(A, C))); return [(Math.hypot(l[0] / a, l[1] / b) - 1) * Math.min(a, b)]; } };
  }
  builtinEqs() {
    const out = [];
    for (const e of this.entities()) {
      if (e.type === 'arc') { const c = this.get(e.c), a = this.get(e.p1), b = this.get(e.p2); out.push({ deps: [c.x, c.y, a.x, a.y, b.x, b.y], f: (P) => [Math.hypot(P[a.x] - P[c.x], P[a.y] - P[c.y]) - Math.hypot(P[b.x] - P[c.x], P[b.y] - P[c.y])] }); }
      if (e.type === 'ellarc') { out.push(this._onEllipse(e.p1, e), this._onEllipse(e.p2, e)); }
    }
    return out;
  }
  fixedSet() {
    const f = new Set();
    for (const p of this.points()) if (p.fixed) { f.add(p.x); f.add(p.y); }
    for (const e of this.entities()) if (e.fixed) { for (const i of this.entParams(e)) f.add(i); }
    for (const r of this.rels) if (r.type === 'fix') { const it = this.get(r.refs[0]); if (!it) continue; if (it.type === 'point') { f.add(it.x); f.add(it.y); } else for (const i of this.entParams(it)) f.add(i); }
    return f;
  }
  allEqs(exclude) {
    const out = this.builtinEqs();
    for (const r of this.rels) if (r !== exclude) out.push(...this.eqs(r));
    for (const d of this.dims) if (!d.driven && d !== exclude) out.push(...this.eqs(d, true));
    return out;
  }

  // ---------------- solving ----------------
  /** Soft wishes that every arc and circle keep its radius, and that ends drawn together stay together: when part edges the sketch is tied to move, the solver then stretches lines instead of blowing rounded corners up. */
  keepRadii() { const out = []; { const pts = this.points().filter((p) => !p.isOrigin), cell = 2e-2, grid = new Map(); for (const p of pts) { const k = `${Math.floor(this.P[p.x] / cell)},${Math.floor(this.P[p.y] / cell)}`; if (!grid.has(k)) grid.set(k, []); grid.get(k).push(p); } for (const p of pts) { const gx = Math.floor(this.P[p.x] / cell), gy = Math.floor(this.P[p.y] / cell); for (let i = -1; i <= 1; i++) for (let j = -1; j <= 1; j++) for (const q of grid.get(`${gx + i},${gy + j}`) || []) { if (q.id <= p.id || Math.hypot(this.P[p.x] - this.P[q.x], this.P[p.y] - this.P[q.y]) > 1e-2) continue; out.push({ deps: [p.x, p.y, q.x, q.y], f: (P) => [P[p.x] - P[q.x], P[p.y] - P[q.y]] }); } } } /* ends that sat on the same spot stay together: held only on each other at a tangent join, they could slide apart a micrometre and open the outline; within 0.01 mm counts, so a gap an older build left closes again */ for (const e of this.entities()) { if (e.edgeRef || e.conv) continue; if (e.type === 'circle' && e.r != null) out.push({ param: e.r, val: this.P[e.r] }); else if (e.type === 'arc') { const c = this.get(e.c), a = this.get(e.p1); if (!c || !a) continue; const r0 = Math.hypot(this.P[a.x] - this.P[c.x], this.P[a.y] - this.P[c.y]); out.push({ deps: [c.x, c.y, a.x, a.y], f: (P) => [Math.hypot(P[a.x] - P[c.x], P[a.y] - P[c.y]) - r0] }); } } return out; }
  solve(drag = null) {
    const fixed = this.fixedSet(); const soft = [];
    if (drag) for (const dr of drag) { if (dr.deps) { if (!dr.deps.every((d) => fixed.has(d))) soft.push(dr); continue; } if (dr.param != null) { if (!fixed.has(dr.param)) soft.push({ deps: [dr.param], f: (P) => [P[dr.param] - dr.val] }); continue; } const { pid, to } = dr; const p = this.get(pid); if (!p || fixed.has(p.x)) continue; soft.push({ deps: [p.x], f: (P) => [P[p.x] - to[0]] }, { deps: [p.y], f: (P) => [P[p.y] - to[1]] }); }
    const before = this.P.slice();
    const R = this._rigidBlocks(fixed); // blocks (all but one open in Edit Block) are solved as rigid bodies: they move and turn as one, never change shape
    let res; if (R) { const eqs = R.wrap(this.allEqs(), true), sf = R.wrap(soft, false); const P1 = this.P.slice(); res = solve(this.P, R.noTurn, eqs, sf); /* a block turns only when its relations cannot be met otherwise */ if (!res.ok) { this.P = P1; res = solve(this.P, R.fixed, eqs, sf); } }
    else res = solve(this.P, fixed, this.allEqs(), soft);
    if (R) R.finish(this.P);
    this.solveOk = res.ok;
    if (!res.ok && !drag) { /* keep geometry but flag */ }
    if (!res.ok && drag) { this.P = before; this.solveOk = true; }
    this.updateDriven();
    return res;
  }
  /** Solve after a dimension's value changed. A plain solve moves as little as it can, so a bigger radius can push an arc's ends past the lines joined to them and turn the outline inside out. Asking the ends to keep their angle, and joined lines to move with them, keeps the shape; a fillet (tangent arc) is left to the plain solve so its corner stays where it is. */
  _solveDimPlain(d) {
    const e = (d.type === 'radius' || d.type === 'diameter') ? this.get(d.refs[0]) : null;
    if (e?.type === 'arc' && !this.rels.some((r) => r.type === 'tangent' && r.refs.includes(e.id))) {
      const R = d.type === 'diameter' ? d.value / 2 : d.value; const c = this.xy(e.c); const drag = [];
      for (const pid of [e.p1, e.p2]) { const q = this.xy(pid); const v = v2.sub(q, c); const len = v2.len(v); if (len < 1e-9) continue; const to = v2.add(c, v2.mul(v, R / len)); drag.push({ pid, to }); const mv = v2.sub(to, q);
        for (const L of this.entities()) if (L.type === 'line' && (L.p1 === pid || L.p2 === pid)) { const far = L.p1 === pid ? L.p2 : L.p1; drag.push({ pid: far, to: v2.add(this.xy(far), mv) }); } }
      if (drag.length && this.solve(drag).ok) return this.solve();
    }
    return this.solve();
  }
  /**
   * One big step can throw short lines (what a trim leaves) far away or lose the solution altogether. If it does, walk the
   * value there in small steps, each time asking everything to stay near where it is.
   */
  /** The copies an offset dimension drives: its first reference is an original, its second a point of one of the copies made with it. All copies of that offset (one lead) go together. */
  _offsetCopies(d) {
    if (d.type !== 'distance' || d.refs.length < 2) return [];
    const ownsPt = (eid, pid) => { const c = this.get(eid); return !!c && (this.endpoints(c).includes(pid) || c.c === pid); };
    const r0 = this.rels.find((r) => r.type === 'offset' && r.refs[0] === d.refs[0] && (r.refs[1] === d.refs[1] || ownsPt(r.refs[1], d.refs[1]))); if (!r0) return [];
    const lead = r0.lead ?? r0.id; return this.rels.filter((r) => r.type === 'offset' && (r.id === lead || r.lead === lead)).map((r) => r.refs[1]);
  }
  _solveDimSafe(d) {
    const P0 = this.P.slice(), target = d.value; d.value = target; const old = this.measure(d); const pts = this.points().filter((p) => !p.isOrigin);
    const moved = () => { let m = 0; for (const p of pts) m = Math.max(m, Math.abs(this.P[p.x] - P0[p.x]), Math.abs(this.P[p.y] - P0[p.y])); return m; };
    const change = Math.abs(target - old); const e = (d.type === 'radius' || d.type === 'diameter') ? this.get(d.refs[0]) : null; const shapedArc = e?.type === 'arc' && !this.rels.some((r) => r.type === 'tangent' && r.refs.includes(e.id));
    // everything else should stay where it is: only what the dimension drives moves. (An arc has its own way of keeping its ends right.)
    // an offset dimension (original to its copy) moves only the copies made with it: the original stays where it was drawn
    const copies = this._offsetCopies(d); const free = new Set(); for (const id of copies) { const c = this.get(id); if (!c) continue; for (const q of this.endpoints(c)) free.add(q); if (c.c != null) free.add(c.c); if (c.r != null) free.add('r' + c.r); }
    if (!shapedArc) { const stay = pts.filter((p) => !free.has(p.id)).map((p) => ({ pid: p.id, to: this.xy(p.id).slice() })); for (const c of this.entities()) if (c.type === 'circle' && c !== e && !free.has('r' + c.r)) stay.push({ param: c.r, val: this.P[c.r] }); if (stay.length) this.solve(stay); const r0 = this.solve(); if (r0.ok && moved() <= 5 * change + 1) return r0; this.P = P0.slice(); }
    const res = this._solveDimPlain(d); if (res.ok && moved() <= 5 * change + 1) return res; const Pplain = this.P.slice();
    for (const N of [4, 16, 64]) {
      this.P = P0.slice(); let last = null, good = true;
      for (let k = 1; k <= N && good; k++) { d.value = old + ((target - old) * k) / N; const stay = pts.map((p) => ({ pid: p.id, to: this.xy(p.id).slice() })); for (const e of this.entities()) if (e.type === 'circle') stay.push({ param: e.r, val: this.P[e.r] }); if (stay.length) this.solve(stay); last = this.solve(); good = last.ok; }
      d.value = target; if (good && moved() <= 5 * change + 1) return last;
    }
    d.value = target; this.P = Pplain; return res.ok ? this.solve() : res;
  }
  /** The free shape an item belongs to: everything joined to it by shared ends or by relations, short of part edges, fixed points and the origin (they hold a shape, they do not belong to it). Entity and point ids. */
  shapeOf(id) {
    const holds = (x) => { const it = this.get(x); return !it || it.isOrigin || it.edgeRef || it.fixed || this.rels.some((r) => r.type === 'fix' && r.refs[0] === x) || (it.type !== 'point' && this.entPoints(it).every((p) => this.get(p)?.fixed)); };
    const out = new Set(); const stack = [id];
    while (stack.length) {
      const x = stack.pop(); if (out.has(x) || holds(x)) continue; const it = this.get(x); out.add(x);
      if (it.type === 'point') stack.push(...this.users(x).map((e) => e.id)); else stack.push(...this.entPoints(it));
      for (const r of this.rels) if (r.refs.includes(x)) stack.push(...r.refs.filter((y) => typeof y === 'number'));
    }
    return out;
  }
  /** A dimension that places a whole free shape against something outside it (a part edge, the origin, another shape) moves that shape as one piece, as a block would: the user's half circle with its axis lines, dimensioned from a part edge, kept its ends on the axis. Null when the dimension lies inside one shape, the shape is in a block or held, or moving it whole cannot meet the dimension: then the usual solve stretches it. */
  _solveDimRigid(d) {
    const refs = (d.refs || []).filter((x) => this.get(x)); if (!refs.length) return null;
    const shapes = refs.map((x) => this.shapeOf(x)); const free = shapes.filter((g) => g.size);
    if (free.length !== 1 || free[0].size < 3) return null; const G = free[0]; if (refs.every((x) => G.has(x) || this.get(x)?.type === 'point' && this.users(x).some((e) => G.has(e.id)))) return null; /* both ends in the shape: it has to change shape */
    if ([...G].some((x) => this.get(x).block != null)) return null; const ents = [...G].filter((x) => this.get(x).type !== 'point'); if (!ents.length) return null;
    const P0 = this.P.slice(); const tmp = -1e9; const blocks0 = this.blocks; this.blocks = [...(this.blocks || []), { id: tmp, name: 'shape' }];
    const loose = [...G].filter((x) => { const it = this.get(x); return it.type === 'point' && !this.users(x).some((e) => G.has(e.id)); });
    for (const x of [...ents, ...loose]) this.get(x).block = tmp;
    let res; try { res = this.solve(); } finally { for (const x of [...ents, ...loose]) delete this.get(x).block; this.blocks = blocks0; }
    if (res.ok && Math.abs(this.measure(d) - d.value) < 1e-6 * Math.max(1, Math.abs(d.value))) { this.updateDriven(); return res; }
    this.P = P0; return null;
  }
  solveDim(d) {
    // a polygon only needs to change size, so it should not turn on the way; if something else does turn it, this asks nicely and gives way
    const polys = this.rels.filter((r) => r.type === 'regular' && r.refs.every((id) => this.get(id))).map((r) => { const e = this.get(r.refs[0]), pid = this.get(r.refs[1]).p1; const v = v2.sub(this.xy(pid), this.xy(e.c)); return { e, pid, a: Math.atan2(v[1], v[0]) }; });
    const rigid = this._solveDimRigid(d); if (rigid) return rigid;
    const res = this._solveDimSafe(d); if (!res.ok || !polys.length) return res; const drag = [];
    for (const q of polys) { const c = this.xy(q.e.c); const R = v2.dist(this.xy(q.pid), c); drag.push({ pid: q.pid, to: [c[0] + R * Math.cos(q.a), c[1] + R * Math.sin(q.a)] }); }
    if (this.solve(drag).ok) return this.solve(); return res;
  }
  /** Path Length: lines and arcs at their own length (exact), other curves along their samples. A full circle in the path counts only the
   *  arc between the two places where other entities of the path touch it, on the outside of the path (a belt around a pulley); a circle
   *  touched anywhere else counts in full. */
  pathLength(R) { return this.pathPieces(R).reduce((a, x) => a + x.len, 0); }
  /** The pieces Path Length counts, each { len, pts } (pts: the piece as drawn, for showing what is measured). */
  pathPieces(R) {
    const ents = R.map((id) => this.get(id)).filter(Boolean); const ends = [];
    for (const e of ents) { if (e.type === 'line' || e.type === 'arc') ends.push(this.xy(e.p1), this.xy(e.p2)); else if (e.type !== 'circle' && e.type !== 'point') { const s = this.sample(e); if (s.length > 1) ends.push(s[0], s[s.length - 1]); } }
    const mid = ends.length ? [ends.reduce((a, q) => a + q[0], 0) / ends.length, ends.reduce((a, q) => a + q[1], 0) / ends.length] : [0, 0]; const out = [];
    const arcPts = (c, r, a0, sw) => { const n = Math.max(8, Math.ceil(Math.abs(sw) / (Math.PI / 90))); return Array.from({ length: n + 1 }, (_, i) => { const a = a0 + (sw * i) / n; return [c[0] + r * Math.cos(a), c[1] + r * Math.sin(a)]; }); };
    for (const e of ents) {
      if (e.type === 'point') continue;
      if (e.type === 'line') { const A = this.xy(e.p1), B = this.xy(e.p2); out.push({ len: v2.dist(A, B), pts: [A, B] }); continue; }
      if (e.type === 'arc') { const A = this.arcInfo(e); out.push({ len: A.r * Math.abs(A.sweep), pts: arcPts(A.c, A.r, A.a0, A.sweep) }); continue; }
      if (e.type === 'circle') {
        const c = this.xy(e.c), r = this.radius(e); const tol = Math.max(1e-4, r * 1e-3); const at = [];
        for (const q of ends) if (Math.abs(v2.dist(q, c) - r) <= tol && !at.some((p) => v2.dist(p, q) <= tol)) at.push(q);
        if (at.length !== 2) { out.push({ len: 2 * Math.PI * r, pts: arcPts(c, r, 0, 2 * Math.PI) }); continue; }
        const a0 = Math.atan2(at[0][1] - c[1], at[0][0] - c[0]); let sw = Math.atan2(at[1][1] - c[1], at[1][0] - c[0]) - a0; sw = ((sw % (2 * Math.PI)) + 2 * Math.PI) % (2 * Math.PI); /* counterclockwise from the first touch to the second */
        const m = a0 + sw / 2; const outer = v2.dist([c[0] + r * Math.cos(m), c[1] + r * Math.sin(m)], mid) >= v2.dist([c[0] - r * Math.cos(m), c[1] - r * Math.sin(m)], mid); /* that arc's middle is the farther from the path's middle: it is the outside one */
        out.push(outer ? { len: r * sw, pts: arcPts(c, r, a0, sw) } : { len: r * (2 * Math.PI - sw), pts: arcPts(c, r, a0, sw - 2 * Math.PI) }); continue;
      }
      const s = this.sample(e); let L = 0; for (let i = 1; i < s.length; i++) L += v2.dist(s[i - 1], s[i]); out.push({ len: L, pts: s });
    }
    return out;
  }
  updateDriven() { for (const d of this.dims) if (d.driven) d.value = this.measure(d); }
  measure(d) {
    const g = (id) => this.get(id); const R = d.refs;
    switch (d.type) {
      case 'distance': { const a = g(R[0]), b = g(R[1]); if (a.type === 'point' && b.type === 'point') return v2.dist(this.xy(R[0]), this.xy(R[1])); const [L, Q] = a.type === 'line' && b.type !== 'line' ? [a, R[1]] : b.type === 'line' && a.type !== 'line' ? [b, R[0]] : [a, b.p1]; const A = this.xy(L.p1), B = this.xy(L.p2); const dd = v2.sub(B, A); return Math.abs(v2.cross(v2.sub(this.xy(Q), A), dd) / (v2.len(dd) || 1)); }
      case 'hdist': case 'vdist': return Math.abs(v2.dot(v2.sub(this.xy(R[1]), this.xy(R[0])), this._ax(d, d.type === 'hdist' ? 0 : 1)));
      case 'length': { const l = g(R[0]); return v2.dist(this.xy(l.p1), this.xy(l.p2)); }
      case 'radius': return this.radius(g(R[0]));
      case 'diameter': return this.radius(g(R[0])) * 2;
      case 'angle': { const l1 = g(R[0]), l2 = g(R[1]); const d1 = v2.sub(this.xy(l1.p2), this.xy(l1.p1)), d2 = v2.sub(this.xy(l2.p2), this.xy(l2.p1)); let a = Math.abs(deg(Math.atan2(v2.cross(d1, d2), v2.dot(d1, d2)))); if (d.flip) a = 180 - a; return a; }
      case 'pathLength': return this.pathLength(R);
      case 'axisLen': { const e = g(R[0]); return d.which === 'major' ? v2.dist(this.xy(e.c), this.xy(e.pa)) : Math.abs(this.P[e.rb]); }
      default: return d.value;
    }
  }
  // Capture current orientation-dependent signs for a new dimension/relation
  initSign(d) {
    const g = (id) => this.get(id); const R = d.refs;
    if (d.type === 'hdist' || d.type === 'vdist') { d.sign = v2.dot(v2.sub(this.xy(R[1]), this.xy(R[0])), this._ax(d, d.type === 'hdist' ? 0 : 1)) >= 0 ? 1 : -1; }
    if (d.type === 'distance') { const a = g(R[0]), b = g(R[1]); if (a.type === 'line' || b.type === 'line') { const [L, Q] = a.type === 'line' && b.type !== 'line' ? [a, R[1]] : b.type === 'line' && a.type !== 'line' ? [b, R[0]] : [a, b.p1]; const A = this.xy(L.p1), B = this.xy(L.p2); d.sign = v2.cross(v2.sub(this.xy(Q), A), v2.sub(B, A)) >= 0 ? 1 : -1; } }
    if (d.type === 'angle') { const l1 = g(R[0]), l2 = g(R[1]); const d1 = v2.sub(this.xy(l1.p2), this.xy(l1.p1)), d2 = v2.sub(this.xy(l2.p2), this.xy(l2.p1)); const a = Math.atan2(v2.cross(d1, d2), v2.dot(d1, d2)); d.sign = a >= 0 ? 1 : -1; }
    if (d.type === 'tangent') {
      let a = g(R[0]), b = g(R[1]); if (b.type === 'line' && a.type !== 'line') [a, b] = [b, a];
      if (a.type === 'line' && (b.type === 'circle' || b.type === 'arc')) { const A = this.xy(a.p1), B = this.xy(a.p2); d.sign = v2.cross(v2.sub(this.xy(b.c), A), v2.sub(B, A)) >= 0 ? 1 : -1; }
      if ((a.type === 'circle' || a.type === 'arc') && (b.type === 'circle' || b.type === 'arc')) { const D = v2.dist(this.xy(a.c), this.xy(b.c)); d.internal = Math.abs(D - Math.abs(this.radius(a) - this.radius(b))) < Math.abs(D - this.radius(a) - this.radius(b)); }
    }
  }

  /** Try to add a relation or dimension. Returns {ok, redundant, conflict}. */
  _size(e) { return e.type === 'line' ? v2.dist(this.xy(e.p1), this.xy(e.p2)) : this.radius(e); }
  tryAdd(r, isDim) {
    this.initSign(r);
    const fixed = this.fixedSet(); const base = this.allEqs(); const extra = this.eqs(r, isDim);
    if (r.type !== 'fix' && extra.length && isRedundant(this.P, fixed, base, extra)) {
      // redundant: consistent? (residual already zero)
      const res = extra.flatMap((c) => c.f(this.P)); const consistent = res.every((x) => Math.abs(x) < 1e-6);
      return { ok: false, redundant: true, consistent };
    }
    const backup = this.P.slice();
    const sizes = this.entities().filter((e) => e.type === 'line' || e.type === 'arc' || e.type === 'circle').map((e) => [e, this._size(e)]);
    (isDim ? this.dims : this.rels).push(r);
    // everything else should stay as near as it can to where it is: a new relation must not throw an arc's radius far away
    const stay = this.points().filter((p) => !p.isOrigin).map((p) => ({ pid: p.id, to: this.xy(p.id).slice() })); for (const e of this.entities()) if (e.type === 'circle') stay.push({ param: e.r, val: this.P[e.r] });
    if (stay.length) this.solve(stay);
    const s = this.solve();
    if (!s.ok) { (isDim ? this.dims : this.rels).pop(); this.P = backup; this.solve(); return { ok: false, conflict: true }; }
    // zero length satisfies almost anything (a line both Horizontal and Vertical), but it wipes out the shape: refuse it. A relation is not meant to resize much at all; a dimension may ask for a small value
    if (sizes.some(([e, was]) => was > 1e-3 && this._size(e) < Math.max(1e-4, was * (isDim ? 0.01 : 0.2)))) { (isDim ? this.dims : this.rels).pop(); this.P = backup; this.solve(); return { ok: false, collapse: true }; }
    this.analyzeStatus();
    return { ok: true };
  }

  analyzeStatus() {
    const fixed = this.fixedSet(); const eqs = this.allEqs();
    const all = []; for (const it of this.items.values()) { if (it.type === 'point') all.push(it.x, it.y); else { if (it.r !== undefined) all.push(it.r); if (it.rb !== undefined) all.push(it.rb); } }
    // a regular polygon whose size and centre are set counts as defined: its angle is left out of the count, and dragging or a Horizontal relation can still set it
    const held = []; for (const r of this.rels) { if (r.type !== 'regular') continue; const e = this.get(r.refs[0]), pid = this.get(r.refs[1])?.p1; if (!e || pid == null) continue; const p = this.get(pid), c = this.get(e.c); const u0 = v2.sub(this.xy(pid), this.xy(e.c)); held.push({ deps: [p.x, p.y, c.x, c.y], f: (P) => [v2.cross([P[p.x] - P[c.x], P[p.y] - P[c.y]], u0)] }); }
    const a = analyze(this.P, fixed, [...eqs, ...held], all);
    const det = new Set(a.determined); for (const i of fixed) det.add(i);
    this.defined = new Set();
    const ok = (i) => det.has(i);
    for (const it of this.items.values()) {
      let d;
      if (it.type === 'point') d = ok(it.x) && ok(it.y);
      else d = this.entParams(it).every(ok);
      if (d) this.defined.add(it.id);
    }
    // residual check -> over defined
    const res = eqs.map((c) => c.f(this.P)); this.bad = new Set();
    let over = false;
    eqs.forEach((c, i) => { if (res[i].some((x) => Math.abs(x) > 1e-5)) over = true; });
    if (!this.solveOk) over = true;
    const visible = [...this.items.values()].filter((i) => !i.isOrigin && !(i.type === 'point' && !i.standalone && this.users(i.id).length === 0));
    const allDef = visible.every((i) => this.defined.has(i.id));
    this.dof = a.free.length - a.rank;
    this.status = over ? 'Over Defined' : allDef && visible.length ? 'Fully Defined' : 'Under Defined';
    return this.status;
  }

  // ---------------- deletion ----------------
  /** Fit Spline: splines that join end to end become one spline through all their points (closed when the chain closes), so the wall it makes is one smooth face instead of one face per spline with a crease at each joint. The points stay where they are; only the curve between them near the joints changes (`dev`, mm). Relations follow the new spline; a point doubled at a joint is merged; dimensions on the old splines are dropped (`dims`). */
  fitSpline(ids) {
    const sp = [...new Set(ids)].map((i) => this.get(i)).filter((e) => e && e.type === 'spline' && !e.closed && !e.edgeRef);
    if (sp.length < 2) return { error: 'Select two or more splines that join end to end' };
    const co = (a, b) => a === b || this.rels.some((r) => r.type === 'coincident' && r.refs.includes(a) && r.refs.includes(b)) || v2.dist(this.xy(a), this.xy(b)) < 1e-6;
    const left = new Set(sp.slice(1)); let pts = [...sp[0].pts]; const merged = new Map();
    const grow = (atEnd) => { for (;;) { const q = atEnd ? pts[pts.length - 1] : pts[0]; const e = [...left].find((x) => co(x.pts[0], q) || co(x.pts[x.pts.length - 1], q)); if (!e) return; left.delete(e);
      let add = co(e.pts[0], q) === atEnd ? [...e.pts] : [...e.pts].reverse(); if (add[0] !== q) merged.set(add[0], q); add = add.slice(1); pts = atEnd ? [...pts, ...add] : [...add.reverse(), ...pts]; } };
    grow(true); grow(false); if (left.size) return { error: 'The splines must join end to end in one chain' };
    const closed = pts.length > 3 && co(pts[0], pts[pts.length - 1]); if (closed) { const last = pts.pop(); if (last !== pts[0]) merged.set(last, pts[0]); }
    const before = sp.map((e) => this.sample(e)); const o = {}; for (const k of ['construction', 'layer', 'color', 'block']) if (sp[0][k] !== undefined) o[k] = sp[0][k];
    const id = this.addSpline(pts, { ...o, closed }); const after = this.sample(this.get(id)); const old = new Set(sp.map((e) => e.id));
    let dev = 0; for (const S of before) for (const q of S) { let m = Infinity; for (let i = 1; i < after.length; i++) m = Math.min(m, distPointSeg(q, after[i - 1], after[i]).d); if (closed) m = Math.min(m, distPointSeg(q, after[after.length - 1], after[0]).d); dev = Math.max(dev, m); }
    const map = (x) => (old.has(x) ? id : merged.get(x) ?? x); const dims0 = this.dims.length;
    this.rels = this.rels.map((r) => ({ ...r, refs: r.refs.map(map) })).filter((r) => new Set(r.refs).size === r.refs.length || r.type === 'fix');
    this.dims = this.dims.filter((d) => !d.refs.some((x) => old.has(x))).map((d) => ({ ...d, refs: d.refs.map(map) }));
    for (const x of [...old, ...merged.keys()]) this.items.delete(x);
    return { id, closed, dev, count: sp.length, dims: dims0 - this.dims.length };
  }
  deleteItems(ids) {
    const del = new Set();
    const pick = new Set(ids.filter((id) => this.items.has(id)));
    // explicitly selected points take their entities with them
    for (const id of pick) { const it = this.get(id); if (it.type === 'point') { if (it.isOrigin) continue; del.add(id); for (const u of this.users(id)) del.add(u.id); } else del.add(id); }
    // points of deleted entities go too unless a surviving entity (or standalone flag) still needs them
    const cand = new Set(); for (const id of del) { const it = this.get(id); if (it && it.type !== 'point') for (const p of this.entPoints(it)) cand.add(p); }
    for (const p of cand) { const it = this.get(p); if (!it || it.isOrigin || (it.standalone && !pick.has(p))) continue; if (this.users(p).every((u) => del.has(u.id))) del.add(p); }
    for (const id of del) this.items.delete(id);
    const alive = (r) => r.refs.every((x) => this.items.has(x)) && (!r.at || this.items.has(r.at));
    this.rels = this.rels.filter((r) => alive(r));
    this.dims = this.dims.filter((d) => alive(d));
    this.pruneBlocks();
  }
  // ---------------- blocks ----------------
  // A block (Group) holds sketch entities and standalone points that are picked and moved as one; each member carries the block's id in `block`. Relations and dimensions are untouched.
  /** The block an item belongs to: its own, or for an end/centre point the block of the entities using it when they are all in one block. */
  blockOf(id) {
    const it = this.get(id); if (!it || it.isOrigin) return null; if (it.block != null) return this.blocks.some((b) => b.id === it.block) ? it.block : null;
    if (it.type !== 'point') return null; const us = this.users(id); if (!us.length) return null; const b = us[0].block; return b != null && us.every((u) => u.block === b) && this.blocks.some((x) => x.id === b) ? b : null;
  }
  blockMembers(bid) { return [...this.items.values()].filter((i) => i.block === bid).map((i) => i.id); }
  /** Every point a block's members own (what moves when the block is dragged). */
  blockPoints(bid) { const s = new Set(); for (const id of this.blockMembers(bid)) { const it = this.get(id); if (it.type === 'point') s.add(id); else this.entPoints(it).forEach((p) => s.add(p)); } return [...s].filter((p) => !this.get(p)?.isOrigin); }
  /** The points of shapes that sit on entity `e` (a point on it or at its middle, a line collinear with it), grown through each shape's joined ends: what moves with `e` when it is dragged. Empty when such a shape is also joined to `e`'s own ends (then it is part of `e`'s outline and stretches), to the origin or to a part edge. */
  riders(e) {
    const own = new Set(this.entPoints(e)); const seeds = [];
    for (const r of this.rels) {
      if ((r.type === 'pointOn' || r.type === 'midpoint') && r.refs[1] === e.id) seeds.push(r.refs[0]);
      else if (r.type === 'intersection' && (r.refs[1] === e.id || r.refs[2] === e.id)) seeds.push(r.refs[0]);
      else if (r.type === 'collinear' && r.refs.includes(e.id)) { const o = this.get(r.refs.find((x) => x !== e.id)); if (o && o.type !== 'point') seeds.push(...this.entPoints(o)); }
    }
    const pts = new Set(); const stack = [...seeds];
    while (stack.length) {
      const pid = stack.pop(); if (pts.has(pid)) continue; const p = this.get(pid); if (!p || p.type !== 'point') continue;
      if (own.has(pid) || p.isOrigin) return []; pts.add(pid);
      for (const u of this.users(pid)) { if (u.id === e.id || u.edgeRef) return []; stack.push(...this.entPoints(u)); }
      for (const r of this.rels) if (r.type === 'coincident' && r.refs.includes(pid)) stack.push(...r.refs);
    }
    return [...pts];
  }
  /** Drag entity `e` by `dq` from where it is now, taking the shapes that sit on it along as one piece (`riders`). True when that worked; false, with nothing changed, when there are none or something holds them (then the usual drag stretches them). */
  moveWithRiders(e, dq) {
    const rid = this.riders(e); if (!rid.length) return false; const P0 = this.P.slice(); const own = this.entPoints(e);
    const at = (P, pid) => { const q = this.get(pid); return [P[q.x], P[q.y]]; };
    const res = this.solve([...own, ...rid].map((pid) => ({ pid, to: v2.add(at(P0, pid), dq) }))); if (!res.ok || res.dragFailed) { this.P = P0; return false; }
    const m = v2.sub(at(this.P, own[0]), at(P0, own[0])); const rigid = [...own, ...rid].every((pid) => v2.dist(v2.sub(at(this.P, pid), at(P0, pid)), m) < 1e-3);
    if (rigid && v2.len(m) > 1e-9) return true; this.P = P0; return false; /* held still, or bent: the usual drag decides */
  }
  /** Selected ids grown to whole blocks. */
  withBlocks(ids) { const out = new Set(ids); for (const id of ids) { const b = this.blockOf(id); if (b != null) this.blockMembers(b).forEach((m) => out.add(m)); } return out; }
  nextBlockName() { let n = 1; const used = new Set(this.blocks.map((b) => b.name)); while (used.has(`Block${n}`)) n++; return `Block${n}`; }
  /** Make one block of the selected entities (and standalone points). Blocks already among them are merged into the new one. Returns the block, or null when nothing can be grouped. */
  makeBlock(ids, name) {
    const take = [...this.withBlocks(ids)].map((i) => this.get(i)).filter((it) => it && !it.isOrigin && (it.type !== 'point' || it.standalone));
    if (!take.length) return null; const old = new Set(take.map((i) => i.block).filter((b) => b != null));
    const b = { id: this.nextId++, name: name || this.nextBlockName() }; for (const it of take) it.block = b.id;
    this.blocks = this.blocks.filter((x) => !old.has(x.id)); this.blocks.push(b); this.pruneBlocks(); return b;
  }
  /**
   * Rigid blocks for one solve. Each block not open in Edit Block (this.openBlock) gets three unknowns, a shift and a turn about its centre,
   * appended to P; its points (and circle and ellipse sizes) follow them instead of being free. Equations wholly inside one block are dropped
   * (rigidity keeps them); the rest see the block's points worked out from its shift and turn. A block with a fixed point (or the origin) stays put.
   */
  _rigidBlocks(fixed) {
    const blocks = (this.blocks || []).filter((b) => b.id !== this.openBlock); if (!blocks.length) return null;
    const n0 = this.P.length; const own = new Map(); const fx = new Set(fixed); const list = []; const sizes = new Set();
    for (const b of blocks) {
      const members = this.blockMembers(b.id); const pts = this.blockPoints(b.id); if (!pts.length) continue; const c = this.blockCentre(b.id);
      const rb = Math.max(1e-6, ...pts.map((p) => v2.dist(this.xy(p), c))); const bp = { c, rb, tx: this.P.length, ty: this.P.length + 1, th: this.P.length + 2 }; /* the turn is kept as millimetres moved at the block's edge, so turning costs the solver as much as moving */ this.P.push(0, 0, 0); list.push(bp);
      let held = members.some((id) => { const it = this.get(id); return it.type !== 'point' && this.entPoints(it).includes(this.origin); });
      for (const pid of pts) { const p = this.get(pid); const l = v2.sub(this.xy(pid), c); own.set(p.x, { bp, k: 0, l }); own.set(p.y, { bp, k: 1, l }); if (fixed.has(p.x) || fixed.has(p.y)) held = true; }
      for (const id of members) { const e = this.get(id); for (const k of ['r', 'rb']) if (e[k] !== undefined) { fx.add(e[k]); sizes.add(e[k]); } } // sizes are part of the shape
      if (held) { fx.add(bp.tx); fx.add(bp.ty); fx.add(bp.th); }
    }
    if (!list.length) { this.P.length = n0; return null; }
    const val = (P, o) => { const t = P[o.bp.th] / o.bp.rb, cs = Math.cos(t), sn = Math.sin(t), l = o.l; return o.k ? o.bp.c[1] + sn * l[0] + cs * l[1] + P[o.bp.ty] : o.bp.c[0] + cs * l[0] - sn * l[1] + P[o.bp.tx]; };
    return {
      fixed: fx,
      noTurn: new Set([...fx, ...list.map((bp) => bp.th)]),
      wrap: (cons, dropInside) => cons.flatMap((c) => {
        const mine = c.deps.filter((i) => own.has(i)); if (!mine.length) return [c]; const bps = new Set(mine.map((i) => own.get(i).bp));
        if (dropInside && bps.size === 1 && c.deps.every((i) => own.has(i) || sizes.has(i))) return []; // wholly inside one block: its shape keeps it
        const deps = [...c.deps.filter((i) => !own.has(i)), ...[...bps].flatMap((bp) => [bp.tx, bp.ty, bp.th])];
        return [{ ...c, deps, f: (P) => { for (const i of mine) P[i] = val(P, own.get(i)); return c.f(P); } }];
      }),
      finish: (P) => { for (const [i, o] of own) P[i] = val(P, o); P.length = n0; },
    };
  }
  /** The block a relation or dimension lies wholly inside, or null. */
  blockOfRef(r) { const bs = r.refs.map((x) => this.blockOf(x)); return bs.length && bs[0] != null && bs.every((b) => b === bs[0]) ? bs[0] : null; }
  blockCentre(bid) { const pts = this.blockPoints(bid).map((p) => this.xy(p)); if (!pts.length) return [0, 0]; const X = pts.map((q) => q[0]), Y = pts.map((q) => q[1]); return [(Math.min(...X) + Math.max(...X)) / 2, (Math.min(...Y) + Math.max(...Y)) / 2]; }
  /** Turn a block by deg degrees about its centre (or the point `about`): its points, the text in it, and the Horizontal / Vertical relations and horizontal / vertical dimensions inside it turn with it. */
  rotateBlock(bid, deg, about) {
    const a = (deg * Math.PI) / 180; if (!a) return; const c = about || this.blockCentre(bid); const turn = (q) => v2.add(c, v2.rot(v2.sub(q, c), a));
    for (const p of this.blockPoints(bid)) this.setXY(p, turn(this.xy(p)));
    for (const id of this.blockMembers(bid)) { const e = this.get(id); if (e.type === 'text') { e.angle = (e.angle || 0) + deg; if (e.loops) e.loops = e.loops.map((l) => l.map((q) => v2.rot(q, a))); } }
    for (const r of [...this.rels, ...this.dims]) if (this.blockOfRef(r) === bid) { if (['horizontal', 'vertical', 'hdist', 'vdist'].includes(r.type)) r.ang = (r.ang || 0) + a; if (r.pos) r.pos = turn(r.pos); }
  }
  /** Scale a block by k about its centre (or the point `about`): its points, circle and ellipse sizes, text height, and the lengths of the dimensions inside it. */
  scaleBlock(bid, k, about) {
    if (!(k > 0) || k === 1) return; const c = about || this.blockCentre(bid); const sc = (q) => v2.add(c, v2.mul(v2.sub(q, c), k));
    for (const p of this.blockPoints(bid)) this.setXY(p, sc(this.xy(p)));
    for (const id of this.blockMembers(bid)) { const e = this.get(id); if (e.r !== undefined) this.P[e.r] *= k; if (e.rb !== undefined) this.P[e.rb] *= k; if (e.type === 'text') { e.h *= k; if (e.loops) e.loops = e.loops.map((l) => l.map((q) => v2.mul(q, k))); } }
    for (const d of this.dims) if (this.blockOfRef(d) === bid) { if (d.type !== 'angle') { d.value *= k; delete d.expr; } if (d.pos) d.pos = sc(d.pos); }
  }
  explodeBlock(bid) { for (const it of this.items.values()) if (it.block === bid) delete it.block; this.blocks = this.blocks.filter((b) => b.id !== bid); }
  pruneBlocks() { const live = new Set(); for (const it of this.items.values()) if (it.block != null) live.add(it.block); this.blocks = this.blocks.filter((b) => live.has(b.id)); const ok = new Set(this.blocks.map((b) => b.id)); for (const it of this.items.values()) if (it.block != null && !ok.has(it.block)) delete it.block; }
  // replace point b with point a everywhere (merge)
  mergePoints(a, b) {
    if (a === b) return; const pb = this.get(b), pa = this.get(a); if (!pa || !pb) return;
    if (pb.isOrigin) [a, b] = [b, a];
    for (const e of this.entities()) {
      for (const k of ['p1', 'p2', 'c', 'pa', 'pc', 'p']) if (e[k] === b) e[k] = a;
      if (e.pts) e.pts = e.pts.map((p) => (p === b ? a : p));
    }
    for (const r of [...this.rels, ...this.dims]) { r.refs = r.refs.map((x) => (x === b ? a : x)); if (r.at === b) r.at = a; }
    this.rels = this.rels.filter((r) => !(r.type === 'coincident' && r.refs[0] === r.refs[1]));
    this.items.delete(b);
  }

  // ---------------- serialization ----------------
  toJSON() { return { P: this.P.slice(), items: [...this.items.values()].map((i) => ({ ...i, pts: i.pts ? [...i.pts] : undefined })), rels: this.rels.map((r) => ({ ...r, refs: [...r.refs] })), dims: this.dims.map((d) => ({ ...d, refs: [...d.refs], pos: d.pos ? [...d.pos] : undefined })), blocks: this.blocks.map((b) => ({ ...b })), nextId: this.nextId, origin: this.origin, ...(this.pics.length ? { pics: this.pics.map((q) => ({ ...q, o: [...q.o], u: [...q.u], v: [...q.v] })) } : {}) }; }
  static fromJSON(j) { const s = new Sketch(); s.P = j.P.slice(); s.items = new Map(j.items.map((i) => [i.id, { ...i, pts: i.pts ? [...i.pts] : undefined }])); for (const i of s.items.values()) { if (!i.pts) delete i.pts; if (i.conv && i.construction && i.convFace == null && i.type !== 'point' && !i.convPiece) i.edgeRef = true; } /* part edges brought in as construction lines (older files) are edge references now: not drawn as lines of their own */ s.rels = j.rels.map((r) => ({ ...r, refs: [...r.refs] })); s.dims = j.dims.map((d) => ({ ...d, refs: [...d.refs], pos: d.pos ? [...d.pos] : undefined })); s.blocks = (j.blocks || []).map((b) => ({ ...b })); s.pics = (j.pics || []).map((q) => ({ ...q, o: [...q.o], u: [...q.u], v: [...q.v] })); s.nextId = j.nextId; s.origin = j.origin; s.pruneBlocks(); return s; }
  clone() { return Sketch.fromJSON(JSON.parse(JSON.stringify(this.toJSON()))); }
}

// ---------------- curves ----------------
export function catmullRom(pts, closed, perSeg = 16) {
  if (pts.length < 2) return pts.slice();
  if (pts.length === 2 && !closed) return pts.slice();
  const P = closed ? pts : [v2.sub(v2.mul(pts[0], 2), pts[1]), ...pts, v2.sub(v2.mul(pts[pts.length - 1], 2), pts[pts.length - 2])];
  const out = []; const n = closed ? pts.length : pts.length - 1;
  const at = (i) => (closed ? P[(i + P.length) % P.length] : P[i]);
  for (let i = 0; i < n; i++) {
    const p0 = closed ? at(i - 1) : at(i), p1 = closed ? at(i) : at(i + 1), p2 = closed ? at(i + 1) : at(i + 2), p3 = closed ? at(i + 2) : at(i + 3);
    // centripetal parameterization
    const tj = (ti, a, b) => ti + Math.pow(Math.max(v2.dist(a, b), 1e-9), 0.5);
    const t0 = 0, t1 = tj(t0, p0, p1), t2 = tj(t1, p1, p2), t3 = tj(t2, p2, p3);
    for (let k = 0; k < perSeg; k++) {
      const t = t1 + ((t2 - t1) * k) / perSeg;
      const A1 = v2.add(v2.mul(p0, (t1 - t) / (t1 - t0)), v2.mul(p1, (t - t0) / (t1 - t0)));
      const A2 = v2.add(v2.mul(p1, (t2 - t) / (t2 - t1)), v2.mul(p2, (t - t1) / (t2 - t1)));
      const A3 = v2.add(v2.mul(p2, (t3 - t) / (t3 - t2)), v2.mul(p3, (t - t2) / (t3 - t2)));
      const B1 = v2.add(v2.mul(A1, (t2 - t) / (t2 - t0)), v2.mul(A2, (t - t0) / (t2 - t0)));
      const B2 = v2.add(v2.mul(A2, (t3 - t) / (t3 - t1)), v2.mul(A3, (t - t1) / (t3 - t1)));
      out.push(v2.add(v2.mul(B1, (t2 - t) / (t2 - t1)), v2.mul(B2, (t - t1) / (t2 - t1))));
    }
  }
  out.push(closed ? pts[0].slice() : pts[pts.length - 1].slice());
  return out;
}
export function bspline(ctrl, perSeg = 24) { // clamped cubic (or lower degree) B-spline
  const n = ctrl.length; if (n < 2) return ctrl.slice(); const p = Math.min(3, n - 1);
  const knots = []; for (let i = 0; i <= n + p; i++) knots.push(i <= p ? 0 : i >= n ? n - p : i - p);
  const tmax = n - p; const out = []; const N = perSeg * (n - p);
  for (let s = 0; s <= N; s++) {
    let t = (tmax * s) / N; if (t >= tmax) t = tmax - 1e-9;
    let k = p; while (k < n - 1 && knots[k + 1] <= t) k++;
    const d = []; for (let j = 0; j <= p; j++) d.push(ctrl[j + k - p].slice());
    for (let r = 1; r <= p; r++) for (let j = p; j >= r; j--) { const a = (t - knots[j + k - p]) / (knots[j + 1 + k - r] - knots[j + k - p] || 1); d[j] = v2.lerp(d[j - 1], d[j], a); }
    out.push(d[p]);
  }
  out[out.length - 1] = ctrl[n - 1].slice();
  return out;
}

export const REL_NAMES = { regular: 'Regular Polygon',
  coincident: 'Coincident', pointOn: 'Coincident', midpoint: 'Midpoint', horizontal: 'Horizontal', vertical: 'Vertical', parallel: 'Parallel', offset: 'Offset', perpendicular: 'Perpendicular', collinear: 'Collinear', equal: 'Equal', concentric: 'Concentric', coradial: 'Coradial', tangent: 'Tangent', symmetric: 'Symmetric', intersection: 'Intersection', fix: 'Fix', merge: 'Merge',
};
export { normAngle, angleInArc };
