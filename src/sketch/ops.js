// Sketch editing operations shared by the sketch tools.
import * as THREE from 'three';
import { v2, TAU, normAngle, ccwSweep, segSeg, lineCircle, circleCircle, projectPointLine, rad, polylineLength } from '../util/math.js';
import { faceFeature } from '../geom/mesh.js';
import { edgeCurves } from '../io/dxf.js';

// ---------- parameterization ----------
export function paramOf(sk, e, q) {
  if (e.type === 'line') return projectPointLine(q, sk.xy(e.p1), sk.xy(e.p2)).t;
  if (e.type === 'circle') return normAngle(v2.angle(v2.sub(q, sk.xy(e.c))));
  if (e.type === 'arc') { const A = sk.arcInfo(e); return normAngle(v2.angle(v2.sub(q, A.c)) - A.a0); }
  // arc-length parameter for others
  const s = sk.sample(e, 2); let best = 0, bd = Infinity, acc = 0, L = polylineLength(s);
  for (let i = 1; i < s.length; i++) { const a = s[i - 1], b = s[i]; const d = v2.sub(b, a); const l2 = v2.dot(d, d) || 1; let t = Math.max(0, Math.min(1, v2.dot(v2.sub(q, a), d) / l2)); const p = v2.add(a, v2.mul(d, t)); const dd = v2.dist(p, q); if (dd < bd) { bd = dd; best = (acc + t * Math.sqrt(l2)) / (L || 1); } acc += Math.sqrt(l2); }
  return best;
}
export function pointAt(sk, e, t) {
  if (e.type === 'line') return v2.lerp(sk.xy(e.p1), sk.xy(e.p2), t);
  if (e.type === 'circle') { const c = sk.xy(e.c), r = sk.P[e.r]; return [c[0] + r * Math.cos(t), c[1] + r * Math.sin(t)]; }
  if (e.type === 'arc') { const A = sk.arcInfo(e); return [A.c[0] + A.r * Math.cos(A.a0 + t), A.c[1] + A.r * Math.sin(A.a0 + t)]; }
  const s = sk.sample(e, 2); const L = polylineLength(s); let target = t * L, acc = 0;
  for (let i = 1; i < s.length; i++) { const l = v2.dist(s[i - 1], s[i]); if (acc + l >= target) return v2.lerp(s[i - 1], s[i], (target - acc) / (l || 1)); acc += l; }
  return s[s.length - 1];
}
export function paramRange(sk, e) { if (e.type === 'line') return [0, 1]; if (e.type === 'circle') return [0, TAU]; if (e.type === 'arc') return [0, sk.arcInfo(e).sweep]; return [0, 1]; }

/** Intersections of entity e with all other (non-text) entities: returns [{t, p, other}] */
export function intersections(sk, e, opts = {}) {
  const out = [];
  for (const o of sk.entities()) {
    if (o.id === e.id || o.type === 'text') continue; if (opts.skipConstruction && o.construction) continue; if (o.edgeRef) continue;
    for (const p of intersectEnts(sk, e, o)) out.push({ t: paramOf(sk, e, p), p, other: o.id });
  }
  return out;
}
const TOUCH = 1e-5; // how close counts as touching: solved tangents and point-on relations only hold to about 1e-6 mm
const dedupePts = (ps) => { const out = []; for (const p of ps) if (!out.some((q) => v2.dist(p, q) < 1e-4)) out.push(p); return out; };
function touches(sk, e, p) {
  if (e.type === 'line') { const A = sk.xy(e.p1), B = sk.xy(e.p2); const t = Math.max(0, Math.min(1, projectPointLine(p, A, B).t)); return v2.dist(p, v2.lerp(A, B, t)) <= TOUCH; }
  if (e.type !== 'circle' && e.type !== 'arc') return false;
  const r = sk.radius(e); if (Math.abs(v2.dist(p, sk.xy(e.c)) - r) > TOUCH) return false; if (e.type === 'circle') return true;
  const t = paramOf(sk, e, p); return t <= sk.arcInfo(e).sweep + TOUCH / r || TAU - t <= TOUCH / r;
}
/** Where two entities cross or touch, including an end point resting on the other entity. */
export function intersectEnts(sk, a, b) {
  const out = crossings(sk, a, b).slice();
  for (const [x, y] of [[a, b], [b, a]]) for (const ep of sk.endpoints(x)) { const p = sk.xy(ep); if (touches(sk, y, p)) out.push(p); }
  return dedupePts(out);
}
function crossings(sk, a, b) {
  const isC = (e) => e.type === 'circle' || e.type === 'arc';
  const onArc = (e, p) => e.type !== 'arc' || paramOf(sk, e, p) <= sk.arcInfo(e).sweep + 1e-9;
  const onSeg = (e, p) => { const t = projectPointLine(p, sk.xy(e.p1), sk.xy(e.p2)).t; return t >= -1e-9 && t <= 1 + 1e-9; };
  if (a.type === 'line' && b.type === 'line') { const x = segSeg(sk.xy(a.p1), sk.xy(a.p2), sk.xy(b.p1), sk.xy(b.p2)); return x ? [x.p] : []; }
  if (a.type === 'line' && isC(b) || isC(a) && b.type === 'line') { const [L, C] = a.type === 'line' ? [a, b] : [b, a];
    const A = sk.xy(L.p1), B = sk.xy(L.p2), c = sk.xy(C.c), r = sk.radius(C); const foot = v2.lerp(A, B, projectPointLine(c, A, B).t);
    if (Math.abs(v2.dist(c, foot) - r) <= TOUCH) { const ends = [A, B].filter((p) => Math.abs(v2.dist(p, c) - r) <= TOUCH); return (ends.length ? ends : [foot]).filter((p) => onSeg(L, p) && onArc(C, p)); } // tangent: one contact, not a tiny chord
    return lineCircle(sk.xy(L.p1), sk.xy(L.p2), sk.xy(C.c), sk.radius(C)).map((x) => x.p).filter((p) => onSeg(L, p) && onArc(C, p)); }
  if (isC(a) && isC(b)) {
    const c1 = sk.xy(a.c), c2 = sk.xy(b.c), r1 = sk.radius(a), r2 = sk.radius(b), D = v2.dist(c1, c2);
    if (D > TOUCH && (Math.abs(D - r1 - r2) <= TOUCH || Math.abs(D - Math.abs(r1 - r2)) <= TOUCH)) { const u = v2.mul(v2.sub(c2, c1), 1 / D); const outer = Math.abs(D - r1 - r2) <= TOUCH; const p = v2.add(c1, v2.mul(u, outer || r1 > r2 ? r1 : -r1)); return [p].filter((q) => onArc(a, q) && onArc(b, q)); } // tangent circles
    return circleCircle(sk.xy(a.c), sk.radius(a), sk.xy(b.c), sk.radius(b)).filter((p) => onArc(a, p) && onArc(b, p));
  }
  // generic polyline intersection
  const sa = sk.sample(a, 2), sb = sk.sample(b, 2); const out = [];
  for (let i = 1; i < sa.length; i++) for (let j = 1; j < sb.length; j++) { const x = segSeg(sa[i - 1], sa[i], sb[j - 1], sb[j]); if (x && !out.some((p) => v2.dist(p, x.p) < 1e-7)) out.push(x.p); }
  return out;
}
/** Infinite-extension intersections for Extend */
function extendHits(sk, e, end) {
  const hits = [];
  if (e.type === 'line') {
    const A = sk.xy(e.p1), B = sk.xy(e.p2); const [from, dir] = end === 'p2' ? [B, v2.norm(v2.sub(B, A))] : [A, v2.norm(v2.sub(A, B))]; const far = v2.add(from, v2.mul(dir, 1e6));
    for (const o of sk.entities()) { if (o.id === e.id || o.type === 'text') continue; let ps = [];
      if (o.type === 'line') { const x = segSeg(from, far, sk.xy(o.p1), sk.xy(o.p2)); if (x) ps = [x.p]; }
      else if (o.type === 'circle' || o.type === 'arc') ps = lineCircle(from, far, sk.xy(o.c), sk.radius(o)).filter((x) => x.t > 0).map((x) => x.p).filter((p) => o.type !== 'arc' || paramOf(sk, o, p) <= sk.arcInfo(o).sweep + 1e-9);
      else { const s = sk.sample(o, 2); for (let i = 1; i < s.length; i++) { const x = segSeg(from, far, s[i - 1], s[i]); if (x) ps.push(x.p); } }
      for (const p of ps) { const d = v2.dot(v2.sub(p, from), dir); if (d > 1e-7) hits.push({ d, p }); } }
  } else if (e.type === 'arc') {
    const A = sk.arcInfo(e); for (const o of sk.entities()) { if (o.id === e.id || o.type === 'text') continue; let ps = [];
      if (o.type === 'line') ps = lineCircle(sk.xy(o.p1), sk.xy(o.p2), A.c, A.r).filter((x) => x.t >= -1e-9 && x.t <= 1 + 1e-9).map((x) => x.p);
      else if (o.type === 'circle' || o.type === 'arc') ps = circleCircle(A.c, A.r, sk.xy(o.c), sk.radius(o)).filter((p) => o.type !== 'arc' || paramOf(sk, o, p) <= sk.arcInfo(o).sweep + 1e-9);
      for (const p of ps) { const ang = normAngle(v2.angle(v2.sub(p, A.c))); const d = end === 'p2' ? normAngle(ang - A.a1) : normAngle(A.a0 - ang); if (d > 1e-7 && d < TAU - A.sweep + 1e-9) hits.push({ d, p }); } }
  }
  return hits.sort((a, b) => a.d - b.d);
}

// ---------- helpers that keep relations sane ----------
function dropRelsOn(sk, pid) { sk.rels = sk.rels.filter((r) => !r.refs.includes(pid)); sk.dims = sk.dims.filter((d) => !d.refs.includes(pid)); }
function cleanupPoint(sk, pid) { if (!sk.get(pid) || sk.get(pid).isOrigin || sk.get(pid).standalone) return; if (!sk.users(pid).length) { dropRelsOn(sk, pid); sk.items.delete(pid); } }
function pointOnOther(sk, pid, otherId) { if (otherId == null) return; const o = sk.get(otherId); if (!o) return; // coincide with an existing endpoint if close, otherwise point-on
  for (const ep of [...sk.endpoints(o), ...(o.c ? [o.c] : [])]) if (v2.dist(sk.xy(ep), sk.xy(pid)) < 1e-4) { sk.addRel('coincident', [ep, pid]); return; }
  if (['line', 'circle', 'arc', 'ellipse', 'ellarc'].includes(o.type)) sk.addRel('pointOn', [pid, otherId]); }
const copyProps = (e) => ({ construction: e.construction }); /** A piece of a cut or split entity: a piece of a linked part edge keeps the link, so it still follows the part. */ const pieceProps = (e) => ({ construction: e.construction, ...(e.conv ? { conv: { ...e.conv }, ci: e.ci, convFace: e.convFace ?? null, ...(e.edgeRef ? { edgeRef: true } : {}), ...(e.convPiece || !e.edgeRef ? { convPiece: true } : {}) } : {}) });
/** The entity's extent changed: relations about its old length (Midpoint, Equal on a line) would drag the sketch out of shape. */
export function dropExtentRels(sk, e) { sk.rels = sk.rels.filter((r) => !(r.refs.includes(e.id) && (r.type === 'midpoint' || r.type === 'regular' || (r.type === 'equal' && e.type === 'line')))); }

/** A piece of a split line or arc is going away: what it held (tangency to the end arcs, parallel, what others are joined to) passes to the piece that remains, so the sketch stays defined. */
function inheritRels(sk, e) {
  const link = e.type === 'line' ? 'collinear' : e.type === 'arc' ? 'coradial' : null; if (!link) return; const heir = sk.rels.find((r) => r.type === link && r.refs.includes(e.id))?.refs.find((id) => id !== e.id && sk.get(id)); if (heir == null) return;
  const seen = new Set(); const moved = []; for (const r of sk.rels) { if (r.refs.includes(e.id) && !['midpoint', 'regular'].includes(r.type) && !(r.type === 'equal' && e.type === 'line')) r.refs = r.refs.map((id) => (id === e.id ? heir : id)); if (new Set(r.refs).size < r.refs.length && r.type !== 'fix') continue; const key = `${r.type}:${[...r.refs].sort((a, b) => a - b).join()}`; if (seen.has(key)) continue; seen.add(key); moved.push(r); } sk.rels = moved;
}

// ---------- trim ----------
/** opts.keep: the removed section stays as construction geometry instead of disappearing. */
/** After a trim, an arc left meeting a line or another arc smoothly is held tangent there, as it was drawn: otherwise moving its centre bends the shape out of line. */
function tangentJoins(sk, ids) {
  const curve = (e) => e && !e.construction && (e.type === 'line' || e.type === 'arc'); const same = (p) => { const s = new Set([p]); for (const r of sk.rels) if (r.type === 'coincident' && r.refs.some((x) => s.has(x))) r.refs.forEach((x) => s.add(x)); return s; };
  const dirAt = (e, p) => { const s = sk.tangentAt(e, p); if (!s || e.type !== 'arc') return s; const t = v2.norm(v2.perp(v2.sub(sk.xy(p), sk.xy(e.c)))); return v2.dot(t, s) < 0 ? v2.mul(t, -1) : t; }; /* exact for an arc: square to its radius */
  for (const id of ids) { const e = sk.get(id); if (!curve(e)) continue;
    for (const p of sk.endpoints(e)) for (const q of same(p)) for (const o of sk.users(q)) { if (o.id === e.id || !curve(o) || (e.type === 'line' && o.type === 'line')) continue;
      if (sk.rels.some((r) => r.type === 'tangent' && r.refs.includes(e.id) && r.refs.includes(o.id))) continue; const t1 = dirAt(e, p), t2 = dirAt(o, q); if (!t1 || !t2) continue;
      if (Math.abs(v2.cross(t1, t2)) < 1e-3 && v2.dot(t1, t2) < 0) { const rr = { id: sk.nextId++, type: 'tangent', refs: e.type === 'line' ? [e.id, o.id] : [o.id, e.id] }; sk.initSign(rr); sk.rels.push(rr); } } }
}
export function trimAt(sk, eid, q, opts = {}) { const n0 = sk.nextId; const done = trimCore(sk, eid, q, opts); if (done) { const ids = [eid]; for (let i = n0; i < sk.nextId; i++) ids.push(i); tangentJoins(sk, ids.filter((i) => sk.get(i))); } return done; }
/** The lines that carry a line on past each of its ends, in line with it: what is left either side when it is trimmed away. */
function inLine(sk, e) {
  const A = sk.xy(e.p1), B = sk.xy(e.p2); const u = v2.norm(v2.sub(B, A)); const len = v2.dist(A, B); const on = (p) => Math.abs(v2.cross(v2.sub(p, A), u)) < 1e-6 * Math.max(1, len);
  const at = (pid) => { const pts = new Set([pid]); for (const r of sk.rels) if (r.type === 'coincident' && r.refs.includes(pid)) r.refs.forEach((x) => pts.add(x)); const P = sk.xy(pid);
    return sk.entities().find((f) => f.type === 'line' && f.id !== e.id && !f.construction === !e.construction && [f.p1, f.p2].some((x) => pts.has(x) || v2.dist(sk.xy(x), P) < 1e-6) && on(sk.xy(f.p1)) && on(sk.xy(f.p2))) || null; };
  const a = at(e.p1), b = at(e.p2); return a && b && a.id !== b.id ? [a.id, b.id] : null;
}
function joinInLine(sk, [a, b]) { // the pieces either side keep one line between them
  if (!sk.get(a) || !sk.get(b)) return; const linked = new Set([a]); let grew = true; while (grew) { grew = false; for (const r of sk.rels) if (r.type === 'collinear' && r.refs.some((x) => linked.has(x))) for (const x of r.refs) if (!linked.has(x)) { linked.add(x); grew = true; } }
  if (!linked.has(b)) sk.addRel('collinear', [a, b]);
}
function trimCore(sk, eid, q, opts = {}) {

  const e = sk.get(eid); if (!e) return false; const keep = !!opts.keep;
  const removeWhole = () => { if (!keep) { const ends = e.type === 'line' ? inLine(sk, e) : null; inheritRels(sk, e); sk.deleteItems([eid]); if (ends) joinInLine(sk, ends); return true; } if (e.construction) return false; e.construction = true; return true; };
  const keepPart = (pa, pb) => { if (!keep) return; const o = { construction: true }; // runs from pa to pb in the entity's own direction; pa and pb are shared with the pieces that remain
    if (e.type === 'line') sk.addRel('collinear', [e.id, sk.addLine(pa, pb, o)]);
    else if (e.type === 'arc') sk.addRel('coradial', [e.id, sk.addArc(sk.addPoint(...sk.xy(e.c)), pa, pb, o)]);
    else if (e.type === 'ellarc') sk.add({ type: 'ellarc', c: e.c, pa: e.pa, rb: e.rb, p1: pa, p2: pb, ...o }); }; const xs = []; for (const x of intersections(sk, e)) if (isFinite(x.t) && !xs.some((y) => v2.dist(y.p, x.p) < 1e-4)) xs.push(x); // several entities meeting at one point are one cut
  if (opts.near > 0 && (e.type === 'line' || e.type === 'arc')) for (const o of sk.entities()) { // an end that sits on the entity to the eye (opts.near: a few pixels) is a cut too, though no relation holds it there
    if (o.id === e.id || o.type === 'text' || o.type === 'point') continue; for (const end of sk.endpoints(o)) { const p = sk.xy(end); let f;
      if (e.type === 'line') { const A = sk.xy(e.p1), B = sk.xy(e.p2); const u = projectPointLine(p, A, B).t; if (u <= 0 || u >= 1) continue; f = v2.lerp(A, B, u); } else { const A = sk.arcInfo(e); f = v2.add(A.c, v2.mul(v2.norm(v2.sub(p, A.c)), A.r)); if (paramOf(sk, e, f) > A.sweep) continue; }
      if (v2.dist(f, p) > opts.near || xs.some((y) => v2.dist(y.p, f) < Math.max(1e-4, opts.near))) continue; xs.push({ t: paramOf(sk, e, f), p: f, other: o.id, end }); } }
  const tie = (pid, x) => { if (x.end != null && sk.get(x.end)) sk.addRel('coincident', [x.end, pid]); else pointOnOther(sk, pid, x.other); }; /* a near end is joined to the new end exactly */
  const t = paramOf(sk, e, q); const [r0, r1] = paramRange(sk, e);
  if (e.type === 'circle' || e.type === 'ellipse') {
    if (xs.length < 2) return removeWhole();
    const ts = xs.map((x) => x.t).sort((a, b) => a - b); let lo = ts[ts.length - 1] - TAU, hi = ts[0];
    for (let i = 0; i < ts.length; i++) { const a = ts[i], b = ts[(i + 1) % ts.length] + (i + 1 === ts.length ? TAU : 0); const tt = t < a ? t + TAU : t; if (tt >= a && tt <= b) { lo = a; hi = b; break; } }
    const pLo = pointAt(sk, e, lo), pHi = pointAt(sk, e, hi); const xLo = xs.find((x) => Math.abs(normAngle(x.t - lo)) < 1e-6 || Math.abs(normAngle(x.t - lo) - TAU) < 1e-6), xHi = xs.find((x) => Math.abs(normAngle(x.t - hi)) < 1e-6 || Math.abs(normAngle(x.t - hi) - TAU) < 1e-6);
    if (e.type === 'circle') { // keep the arc from hi to lo (CCW)
      const a = sk.addPoint(...pHi), b = sk.addPoint(...pLo); const r = sk.P[e.r]; e.type = 'arc'; e.p1 = a; e.p2 = b; delete e.r; pointOnOther(sk, a, xHi?.other); pointOnOther(sk, b, xLo?.other); keepPart(b, a);
      sk.dims = sk.dims.filter((d) => !(d.refs.includes(eid) && d.type === 'diameter'));
    } else { const a = sk.addPoint(...pHi), b = sk.addPoint(...pLo); e.type = 'ellarc'; e.p1 = a; e.p2 = b; pointOnOther(sk, a, xHi?.other); pointOnOther(sk, b, xLo?.other); keepPart(b, a); }
    return true;
  }
  const end0 = pointAt(sk, e, r0), end1 = pointAt(sk, e, r1); const ts = xs.filter((x) => x.t > r0 + 1e-9 && x.t < r1 - 1e-9 && v2.dist(x.p, end0) >= 1e-4 && v2.dist(x.p, end1) >= 1e-4).sort((a, b) => a.t - b.t);
  let lo = { t: r0 }, hi = { t: r1 }; for (const x of ts) { if (x.t < t) lo = x; else { hi = x; break; } }
  if (lo.t === r0 && hi.t === r1) return removeWhole();
  if (e.type === 'line' || e.type === 'arc') {
    dropExtentRels(sk, e);
    if (lo.t === r0) { const old = e.p1; const np = sk.addPoint(...pointAt(sk, e, hi.t)); e.p1 = np; tie(np, hi); if (keep) keepPart(old, np); else cleanupPoint(sk, old); }
    else if (hi.t === r1) { const old = e.p2; const np = sk.addPoint(...pointAt(sk, e, lo.t)); e.p2 = np; tie(np, lo); if (keep) keepPart(np, old); else cleanupPoint(sk, old); }
    else { const pA = sk.addPoint(...pointAt(sk, e, lo.t)), pB = sk.addPoint(...pointAt(sk, e, hi.t)); const oldEnd = e.p2; e.p2 = pA; let id;
      if (e.type === 'line') id = sk.addLine(pB, oldEnd, pieceProps(e)); else { const c2 = sk.addPoint(...sk.xy(e.c)); id = sk.addArc(c2, pB, oldEnd, pieceProps(e)); sk.addRel('coradial', [e.id, id]); }
      tie(pA, lo); tie(pB, hi); if (e.type === 'line') sk.addRel('collinear', [e.id, id]); keepPart(pA, pB); }
    sk.dims = sk.dims.filter((d) => !(d.refs.includes(eid) && d.type === 'length'));
    return true;
  }
  // generic: convert remaining portions into splines
  const pts = (a, b) => { const out = []; const n = 16; for (let i = 0; i <= n; i++) out.push(pointAt(sk, e, a + ((b - a) * i) / n)); return out; };
  const pieces = []; if (lo.t > r0) pieces.push(pts(r0, lo.t)); if (hi.t < r1) pieces.push(pts(hi.t, r1)); const cut = keep ? pts(lo.t, hi.t) : null;
  sk.deleteItems([eid]); for (const pc of pieces) sk.addSpline(pc.map((q2) => sk.addPoint(...q2)), copyProps(e));
  if (cut) sk.addSpline(cut.map((q2) => sk.addPoint(...q2)), { construction: true });
  return true;
}
export function extendAt(sk, eid, q) {
  const e = sk.get(eid); if (!e || (e.type !== 'line' && e.type !== 'arc')) return false;
  const end = v2.dist(q, sk.xy(e.p1)) < v2.dist(q, sk.xy(e.p2)) ? 'p1' : 'p2'; const hits = extendHits(sk, e, end); if (!hits.length) return false;
  dropExtentRels(sk, e); const pid = e[end]; const shared = sk.users(pid).length > 1; let np = pid; if (shared) { np = sk.addPoint(...hits[0].p); e[end] = np; } else sk.setXY(pid, hits[0].p);
  sk.dims = sk.dims.filter((d) => !(d.refs.includes(eid) && d.type === 'length')); return true;
}
export function splitAt(sk, eid, q) {
  const e = sk.get(eid); if (!e) return null; const t = paramOf(sk, e, q); const p = pointAt(sk, e, t); dropExtentRels(sk, e);
  if (e.type === 'line') { const m = sk.addPoint(...p); const m2 = sk.addPoint(...p); const old = e.p2; e.p2 = m; const id = sk.addLine(m2, old, pieceProps(e)); sk.addRel('coincident', [m, m2]); return m; }
  if (e.type === 'arc') { const m = sk.addPoint(...p), m2 = sk.addPoint(...p); const old = e.p2; e.p2 = m; const c2 = sk.addPoint(...sk.xy(e.c)); const id = sk.addArc(c2, m2, old, pieceProps(e)); sk.addRel('coincident', [m, m2]); sk.addRel('coradial', [e.id, id]); return m; }
  if (e.type === 'circle') { const m = sk.addPoint(...p); const r = sk.P[e.r]; e.type = 'arc'; e.p1 = m; const m2 = sk.addPoint(...p); e.p2 = m2; delete e.r; sk.addRel('coincident', [m, m2]); return m; }
  if (e.type === 'spline') { const pts = e.pts.map((x) => sk.xy(x)); let best = 0, bd = Infinity; for (let i = 1; i < pts.length; i++) { const d = v2.dist(pts[i], p) + v2.dist(pts[i - 1], p) - v2.dist(pts[i], pts[i - 1]); if (d < bd) { bd = d; best = i; } } const m = sk.addPoint(...p), m2 = sk.addPoint(...p); const a = [...e.pts.slice(0, best), m], b = [m2, ...e.pts.slice(best)]; e.pts = a; sk.addSpline(b, copyProps(e)); sk.addRel('coincident', [m, m2]); return m; }
  return null;
}

// ---------- offset ----------
const areaOf = (q) => { let a = 0; for (let i = 0; i < q.length; i++) { const u = q[i], w = q[(i + 1) % q.length]; a += u[0] * w[1] - w[0] * u[1]; } return a / 2; };
/** Which way each entity must go so a whole chain moves to one side: a closed shape outward, an open chain to the side its first entity goes. A line's direction, or which way a fillet was drawn, must not matter. */
function offsetSides(sk, ents) {
  const out = new Map(); const near = (p, q) => p === q || v2.dist(sk.xy(p), sk.xy(q)) < 1e-7; const ends = (e) => sk.endpoints(e); const at = (e, pt) => ents.filter((f) => f !== e && ends(f).length === 2 && ends(f).some((q) => near(q, pt)));
  for (const e0 of ents) {
    if (out.has(e0.id)) continue;
    if (ends(e0).length < 2 || near(ends(e0)[0], ends(e0)[1])) { out.set(e0.id, e0.type === 'circle' || e0.type === 'arc' ? 1 : areaOf(sk.sample(e0, 0.5)) > 0 ? -1 : 1); continue; }
    const fwd = new Map([[e0.id, true]]); const list = [e0]; let closed = true; // forward: the chain runs from the entity's first end to its last
    for (let i = 0; i < list.length; i++) {
      const e = list[i]; const [p, q] = ends(e); const from = fwd.get(e.id) ? p : q, to = fwd.get(e.id) ? q : p;
      const nf = at(e, from), nt = at(e, to); if (nf.length !== 1 || nt.length !== 1) closed = false;
      for (const f of nt) if (!fwd.has(f.id)) { fwd.set(f.id, near(ends(f)[0], to)); list.push(f); }
      for (const f of nf) if (!fwd.has(f.id)) { fwd.set(f.id, near(ends(f)[1], from)); list.push(f); }
    }
    let w = e0.type === 'arc' ? -1 : 1; // an arc on its own grows; a line on its own goes to its left
    if (closed && list.length > 1) { const q = []; let e = e0, prev = null; const seen = new Set(); while (e && !seen.has(e.id)) { seen.add(e.id); const s = sk.sample(e, 0.5); q.push(...(fwd.get(e.id) ? s : [...s].reverse())); const to = ends(e)[fwd.get(e.id) ? 1 : 0]; prev = e; e = at(prev, to)[0]; } w = areaOf(q) > 0 ? -1 : 1; } // left of a counter-clockwise walk is inside
    for (const e of list) { const left = fwd.get(e.id) ? 1 : -1; out.set(e.id, w * (e.type === 'arc' ? -left : left)); } // arcs run counter-clockwise, so their left is their centre
  }
  return out;
}
export function offsetEntities(sk, ids, dist, opts = {}) {
  const ents = ids.map((i) => sk.get(i)).filter((e) => e && e.type !== 'point' && e.type !== 'text'); const created = [];
  const sides = opts.both ? [1, -1] : [opts.reverse ? -1 : 1]; const dir = offsetSides(sk, ents);
  let lead = null; const tie = (e, id, sign) => { const r = { id: sk.nextId++, type: 'offset', refs: [e.id, id], sign: sign || 1 }; if (lead) r.lead = lead.id; else lead = r; sk.rels.push(r); }; /* every copy keeps the first copy's distance, so one dimension moves them all */
  for (const side of sides) {
    const made = new Map(); const gone = []; // arcs too small to survive the offset
    for (const e of ents) {
      const d = dist * side * dir.get(e.id);
      if (e.type === 'line') { const A = sk.xy(e.p1), B = sk.xy(e.p2); const n = v2.perp(v2.norm(v2.sub(B, A))); const id = sk.addLine(sk.addPoint(...v2.add(A, v2.mul(n, d))), sk.addPoint(...v2.add(B, v2.mul(n, d)))); tie(e, id, -Math.sign(d)); made.set(e.id, id); }
      else if (e.type === 'circle') { const r = sk.P[e.r] + d; if (r <= 1e-6) continue; const id = sk.addCircle(sk.addPoint(...sk.xy(e.c)), r); tie(e, id, Math.sign(d)); made.set(e.id, id); }
      else if (e.type === 'arc') { const A = sk.arcInfo(e); const r = A.r + d; if (r <= 1e-6) { gone.push(e); continue; } const P = (a) => [A.c[0] + r * Math.cos(a), A.c[1] + r * Math.sin(a)]; const id = sk.addArc(sk.addPoint(...A.c), sk.addPoint(...P(A.a0)), sk.addPoint(...P(A.a1))); tie(e, id, Math.sign(d)); made.set(e.id, id); }
      else { const s = sk.sample(e, 0.5); const out = s.map((q, i) => { const a = s[Math.max(0, i - 1)], b = s[Math.min(s.length - 1, i + 1)]; const n = v2.perp(v2.norm(v2.sub(b, a))); return v2.add(q, v2.mul(n, d)); }); const id = sk.addSpline(out.map((q) => sk.addPoint(...q))); made.set(e.id, id); }
    }
    // connect consecutive line offsets at shared corners
    for (const e of ents) for (const f of ents) {
      if (e.id >= f.id || !made.has(e.id) || !made.has(f.id)) continue;
      const shared = sk.endpoints(e).find((p) => sk.endpoints(f).some((q) => q === p || v2.dist(sk.xy(q), sk.xy(p)) < 1e-7)); if (shared == null) continue;
      const E = sk.get(made.get(e.id)), F = sk.get(made.get(f.id)); const ke = sk.endpoints(e).indexOf(shared) === 0 ? 'p1' : 'p2'; const sf = sk.endpoints(f).find((q) => q === shared || v2.dist(sk.xy(q), sk.xy(shared)) < 1e-7); const kf = sk.endpoints(f).indexOf(sf) === 0 ? 'p1' : 'p2';
      if (E.type === 'line' && F.type === 'line') { const x = segSeg(sk.xy(E.p1), sk.xy(E.p2), sk.xy(F.p1), sk.xy(F.p2), true); if (x) { sk.setXY(E[ke], x.p); } }
      else sk.setXY(E[ke], sk.xy(F[kf]));
      sk.mergePoints(E[ke], F[kf]);
    }
    // where an arc vanished, the lines either side of it meet in a sharp corner
    for (const a of gone) { const [p, q] = sk.endpoints(a); const by = (pt) => ents.find((f) => f !== a && made.has(f.id) && f.type === 'line' && sk.endpoints(f).some((x) => x === pt || v2.dist(sk.xy(x), sk.xy(pt)) < 1e-7)); const f = by(p), g = by(q); if (!f || !g || f === g) continue; const key = (e, pt) => { const k = sk.endpoints(e).findIndex((x) => x === pt || v2.dist(sk.xy(x), sk.xy(pt)) < 1e-7); return k === 0 ? 'p1' : 'p2'; }; const F = sk.get(made.get(f.id)), G = sk.get(made.get(g.id)); const x = segSeg(sk.xy(F.p1), sk.xy(F.p2), sk.xy(G.p1), sk.xy(G.p2), true); if (x) { const kf = key(f, p), kg = key(g, q); sk.setXY(F[kf], x.p); sk.setXY(G[kg], x.p); sk.mergePoints(F[kf], G[kg]); } }
    created.push(...made.values());
    if (opts.cap && !opts.both) {}
  }
  if (opts.construct) for (const e of ents) e.construction = true;
  if (opts.constructOffset) for (const id of created) sk.get(id).construction = true;
  if (opts.addDim && created.length && ents.length) { const e = ents[0], c = sk.get(created[0]); if (e.type === 'line' && c.type === 'line') { const d = { id: sk.nextId++, type: 'distance', refs: [e.id, c.p1], value: Math.abs(dist), driven: false, pos: v2.add(v2.mul(v2.add(sk.xy(c.p1), sk.xy(c.p2)), 0.5), [2, 2]) }; sk.initSign(d); sk.dims.push(d); } else if ((e.type === 'circle' || e.type === 'arc') && c.type === e.type) { /* concentric already */ } }
  return created;
}

// ---------- mirror / transforms ----------
function cloneEntity(sk, e, mapPt, extra = {}) {
  const pm = new Map(); const P = (pid) => { if (!pm.has(pid)) pm.set(pid, sk.addPoint(...mapPt(sk.xy(pid)))); return pm.get(pid); };
  let id;
  switch (e.type) {
    case 'line': id = sk.addLine(P(e.p1), P(e.p2), { ...copyProps(e), ...extra }); break;
    case 'circle': id = sk.addCircle(P(e.c), sk.P[e.r], { ...copyProps(e), ...extra }); break;
    case 'arc': id = extra.flip ? sk.addArc(P(e.c), P(e.p2), P(e.p1), copyProps(e)) : sk.addArc(P(e.c), P(e.p1), P(e.p2), copyProps(e)); break;
    case 'ellipse': id = sk.addEllipse(P(e.c), P(e.pa), sk.P[e.rb], copyProps(e)); break;
    case 'ellarc': id = extra.flip ? sk.addEllArc(P(e.c), P(e.pa), sk.P[e.rb], P(e.p2), P(e.p1), copyProps(e)) : sk.addEllArc(P(e.c), P(e.pa), sk.P[e.rb], P(e.p1), P(e.p2), copyProps(e)); break;
    case 'conic': id = sk.addConic(P(e.p1), P(e.pc), P(e.p2), e.rho, copyProps(e)); break;
    case 'spline': id = sk.addSpline(e.pts.map(P), { ...copyProps(e), closed: e.closed }); break;
    case 'bspline': id = sk.addBSpline(e.pts.map(P), copyProps(e)); break;
    case 'polyline': id = sk.addPolyline(e.pts.map(P), { ...copyProps(e), closed: e.closed }); break;
    case 'text': id = sk.addText(P(e.p), e.text, e.h, copyProps(e)); break;
  }
  return { id, pm };
}
/** copy points shared between entities only once */
function cloneSet(sk, ids, mapPt, extra) {
  const ents = ids.map((i) => sk.get(i)).filter((e) => e && e.type !== 'point'); const shared = new Map(); const out = []; const ptMap = new Map();
  const mp = (q) => mapPt(q);
  for (const e of ents) {
    const pts = sk.entPoints(e); const { id, pm } = cloneEntity(sk, e, mp, extra);
    // merge with previously cloned shared points
    for (const [src, dst] of pm) { if (shared.has(src)) { sk.mergePoints(shared.get(src), dst); } else shared.set(src, dst); }
    out.push(id);
  }
  for (const id of ids) { const it = sk.get(id); if (it && it.type === 'point' && it.standalone) { const np = sk.addPoint(...mapPt(sk.xy(id)), { standalone: true }); shared.set(id, np); out.push(np); } }
  return { ids: out, ptMap: shared };
}
/** An end that was tied to something outside the mirrored entities (shared, Coincident or On) gets the same kind of tie on its side, to the entity it lands on: so Trim can cut there, and the copy stays on it. */
function landMirrored(sk, ids, out, ptMap, lineId) {
  const inside = new Set([...ids, ...out, lineId]); const outside = sk.entities().filter((e) => !inside.has(e.id) && e.type !== 'text' && e.type !== 'point');
  const tiedOut = (pid) => sk.users(pid).some((e) => !inside.has(e.id)) || sk.rels.some((r) => (r.type === 'coincident' || r.type === 'pointOn') && r.refs.includes(pid) && r.refs.some((x) => x !== pid && !inside.has(x) && (sk.get(x)?.type === 'point' ? sk.users(x).some((e) => !inside.has(e.id)) : true)));
  const q = out.flatMap((id) => sk.endpoints(sk.get(id)).map((p) => sk.xy(p))); if (!q.length) return; const X = q.map((p) => p[0]), Y = q.map((p) => p[1]); const size = Math.hypot(Math.max(...X) - Math.min(...X), Math.max(...Y) - Math.min(...Y)); const tol = Math.max(1e-3, 0.005 * size), exact = Math.max(1e-7, 1e-9 * size); /* a hair off counts as landing; further off is a different place */
  const gap = (e, p) => { if (e.type === 'line') { const A = sk.xy(e.p1), B = sk.xy(e.p2); const t = Math.max(0, Math.min(1, projectPointLine(p, A, B).t)); return v2.dist(p, v2.lerp(A, B, t)); } if (e.type === 'circle') return Math.abs(v2.dist(p, sk.xy(e.c)) - sk.radius(e)); if (e.type === 'arc') { const A = sk.arcInfo(e); return paramOf(sk, e, p) <= A.sweep + 1e-9 ? Math.abs(v2.dist(p, A.c) - A.r) : Math.min(...sk.endpoints(e).map((x) => v2.dist(p, sk.xy(x)))); } return Infinity; };
  for (const [src, dst] of ptMap) {
    if (!sk.get(dst) || !sk.get(src) || src === dst || !tiedOut(src) || sk.users(dst).some((e) => !inside.has(e.id))) continue; const p = sk.xy(dst); let best = null;
    for (const e of outside) { const d = gap(e, p); if (d <= tol && (!best || d < best.d)) best = { e, d }; } if (!best) continue;
    const end = sk.endpoints(best.e).find((x) => v2.dist(sk.xy(x), p) <= tol); const r = end != null ? { type: 'coincident', refs: [end, dst] } : { type: 'pointOn', refs: [dst, best.e.id] };
    if ((end != null ? v2.dist(sk.xy(end), p) : best.d) <= exact) sk.addRel(r.type, r.refs); else sk.tryAdd({ id: sk.nextId++, ...r }, false); // a hair off: only if the sketch can take it without fighting the Symmetric relations
  }
}
export function mirrorEntities(sk, ids, lineId, keepOriginal = true) {
  const L = sk.get(lineId); const A = sk.xy(L.p1), B = sk.xy(L.p2); const d = v2.norm(v2.sub(B, A));
  const refl = (q) => { const t = v2.dot(v2.sub(q, A), d); const f = v2.add(A, v2.mul(d, t)); return v2.sub(v2.mul(f, 2), q); };
  const { ids: out, ptMap } = cloneSet(sk, ids.filter((i) => i !== lineId), refl, { flip: true });
  for (const [src, dst] of ptMap) { if (sk.get(src) && sk.get(dst)) { if (v2.dist(sk.xy(src), sk.xy(dst)) < 1e-7) sk.mergePoints(src, dst); else sk.addRel('symmetric', [src, dst, lineId]); } }
  landMirrored(sk, ids, out, ptMap, lineId);
  if (!keepOriginal) sk.deleteItems(ids.filter((i) => i !== lineId));
  return out;
}
export function transformEntities(sk, ids, fn, copy) {
  if (copy) return cloneSet(sk, ids, fn).ids;
  const pts = new Set(); for (const id of ids) { const it = sk.get(id); if (!it) continue; if (it.type === 'point') pts.add(id); else sk.entPoints(it).forEach((p) => pts.add(p)); }
  for (const p of pts) if (!sk.get(p).isOrigin) sk.setXY(p, fn(sk.xy(p)));
  return ids;
}
export function scaleEntities(sk, ids, c, k, copy) {
  const out = transformEntities(sk, ids, (q) => v2.add(c, v2.mul(v2.sub(q, c), k)), copy);
  for (const id of out) { const e = sk.get(id); if (e && e.r !== undefined) sk.P[e.r] *= k; if (e && e.rb !== undefined) sk.P[e.rb] *= k; }
  if (!copy) for (const d of sk.dims) if (d.refs.some((r) => ids.includes(r)) && d.type !== 'angle') d.value *= k;
  return out;
}
/** Pattern copies keep the size of their original, as Mirror and Offset copies follow theirs: each circle or arc gets Equal radius, each line Equal length, to the entity it was copied from. */
function patternCopy(sk, ids, fn) { const src = ids.map((i) => sk.get(i)).filter((e) => e && e.type !== 'point'); const out = cloneSet(sk, ids, fn).ids;
  src.forEach((e, k) => { const c = sk.get(out[k]); if (!c) return; const round = (x) => x.type === 'circle' || x.type === 'arc'; if ((e.type === 'line' && c.type === 'line') || (round(e) && round(c))) sk.rels.push({ id: sk.nextId++, type: 'equal', refs: [e.id, c.id] }); });
  return out; }
export function linearPattern(sk, ids, o) { // o: {dx, n1, ang1, dy, n2, ang2}
  const u1 = [Math.cos(rad(o.ang1 || 0)), Math.sin(rad(o.ang1 || 0))], u2 = [Math.cos(rad(o.ang2 ?? 90)), Math.sin(rad(o.ang2 ?? 90))]; const all = [];
  for (let i = 0; i < Math.max(1, o.n1); i++) for (let j = 0; j < Math.max(1, o.n2 || 1); j++) { if (!i && !j) continue; const off = v2.add(v2.mul(u1, i * o.dx), v2.mul(u2, j * (o.dy || 0))); all.push(...patternCopy(sk, ids, (q) => v2.add(q, off))); }
  return all;
}
export function circularPattern(sk, ids, o) { // o: {c, total, n, equal}
  const all = []; const step = o.equal !== false ? (Math.abs(o.total - 360) < 1e-6 ? rad(o.total) / o.n : rad(o.total) / Math.max(1, o.n - 1)) : rad(o.total);
  for (let i = 1; i < o.n; i++) all.push(...patternCopy(sk, ids, (q) => v2.rotAbout(q, o.c, step * i * (o.rev ? -1 : 1))));
  return all;
}

// ---------- fillet / chamfer ----------
export function cornerOf(sk, ids, curves = false) { // returns {la, lb, ka, kb, V} for two lines meeting at a point; with curves, also a line and an arc or two arcs joined at one end
  const kind = (e) => e?.type === 'line' || (curves && e?.type === 'arc'); const endsAt = (e, x) => kind(e) && (e.p1 === x || e.p2 === x); /* an arc's centre is not a corner */
  let la, lb; if (ids.length === 1) { const p = sk.get(ids[0]); if (p.type !== 'point') return null; const us = sk.users(p.id).filter((e) => endsAt(e, p.id)); const alias = sk.rels.filter((r) => r.type === 'coincident' && r.refs.includes(p.id)).flatMap((r) => r.refs).filter((x) => x !== p.id).flatMap((x) => sk.users(x).filter((e) => endsAt(e, x))); let L = [...new Set([...us, ...alias])]; const real = L.filter((e) => !e.construction); if (real.length >= 2) L = real; if (L.length < 2) return null; /* a centerline ending on the corner is not one of its sides */
    const V = sk.xy(p.id); const way = (e) => v2.norm(e.type === 'line' ? v2.sub(sk.xy(e.p2), sk.xy(e.p1)) : v2.perp(v2.sub(V, sk.xy(e.c))));
    [la, lb] = L; for (let i = 0; i < L.length; i++) for (let j = i + 1; j < L.length; j++) if (Math.abs(v2.cross(way(L[i]), way(L[j]))) > 1e-3) { [la, lb] = [L[i], L[j]]; i = j = L.length; } } /* two that make a corner, not two running on in one line */
  else { la = sk.get(ids[0]); lb = sk.get(ids[1]); if (!kind(la) || !kind(lb)) return null; }
  if (la.type !== 'line' || lb.type !== 'line') return sharedEnd(sk, la, lb);
  const x = segSeg(sk.xy(la.p1), sk.xy(la.p2), sk.xy(lb.p1), sk.xy(lb.p2), true); if (!x) return null; const V = x.p;
  const ka = v2.dist(sk.xy(la.p1), V) < v2.dist(sk.xy(la.p2), V) ? 'p1' : 'p2', kb = v2.dist(sk.xy(lb.p1), V) < v2.dist(sk.xy(lb.p2), V) ? 'p1' : 'p2';
  return { la, lb, ka, kb, V };
}
function sharedEnd(sk, a, b) { // the ends of two entities that meet: the same point, coincident points, or points in one place
  const tied = (p, q) => p === q || sk.rels.some((r) => r.type === 'coincident' && r.refs.includes(p) && r.refs.includes(q)); let best = null;
  for (const ka of ['p1', 'p2']) for (const kb of ['p1', 'p2']) { const d = tied(a[ka], b[kb]) ? 0 : v2.dist(sk.xy(a[ka]), sk.xy(b[kb])); if (!best || d < best.d) best = { ka, kb, d }; }
  if (best.d > 1e-6 * Math.max(1, sk._size(a), sk._size(b))) return null;
  return { la: a, lb: b, ka: best.ka, kb: best.kb, V: sk.xy(a[best.ka]) };
}
function detachCorner(sk, C, keepCorner = true) {
  // ensure each line has its own corner point (remove coincidences between them)
  const O = sk.origin; const onOrigin = (x) => x === O || sk.rels.some((r) => r.type === 'coincident' && r.refs.includes(x) && r.refs.includes(O)); const atOrigin = onOrigin(C.la[C.ka]) || onOrigin(C.lb[C.kb]);
  if (C.la[C.ka] === C.lb[C.kb]) { const np = sk.addPoint(...sk.xy(C.la[C.ka])); C.lb[C.kb] = np; }
  if (atOrigin) { // the origin never moves, so the rounded corner leaves it: the lines keep passing through it, unless asked to let go
    if (C.la[C.ka] === O) C.la[C.ka] = sk.addPoint(...sk.xy(O));
    if (C.lb[C.kb] === O) C.lb[C.kb] = sk.addPoint(...sk.xy(O));
    sk.rels = sk.rels.filter((r) => !(r.type === 'coincident' && r.refs.includes(O) && (r.refs.includes(C.la[C.ka]) || r.refs.includes(C.lb[C.kb]))));
    if (keepCorner) for (const L of [C.la, C.lb]) sk.rels.push({ id: sk.nextId++, type: 'pointOn', refs: [O, L.id] });
  }
  sk.rels = sk.rels.filter((r) => !(r.type === 'coincident' && r.refs.includes(C.la[C.ka]) && r.refs.includes(C.lb[C.kb])));
}
export function sketchFillet(sk, ids, r, opts = {}) {
  const C = cornerOf(sk, ids, true); if (!C) throw new Error('Select a corner point, two intersecting lines, or a line and an arc that meet');
  if (C.la.type !== 'line' || C.lb.type !== 'line') return curveFillet(sk, C, r, opts);
  const fa = C.ka === 'p1' ? 'p2' : 'p1', fb = C.kb === 'p1' ? 'p2' : 'p1'; const u1 = v2.norm(v2.sub(sk.xy(C.la[fa]), C.V)), u2 = v2.norm(v2.sub(sk.xy(C.lb[fb]), C.V));
  const phi = Math.acos(Math.max(-1, Math.min(1, v2.dot(u1, u2)))); if (phi < 1e-3 || Math.PI - phi < 1e-3) throw new Error('The lines are parallel');
  const t = r / Math.tan(phi / 2); if (t > v2.dist(sk.xy(C.la[fa]), C.V) + 1e-9 || t > v2.dist(sk.xy(C.lb[fb]), C.V) + 1e-9) throw new Error('The fillet radius is too large for the selected entities');
  detachCorner(sk, C, opts.keepCorner !== false); const T1 = v2.add(C.V, v2.mul(u1, t)), T2 = v2.add(C.V, v2.mul(u2, t)); const c = v2.add(C.V, v2.mul(v2.norm(v2.add(u1, u2)), r / Math.sin(phi / 2)));
  sk.setXY(C.la[C.ka], T1); sk.setXY(C.lb[C.kb], T2);
  const ccw = v2.cross(v2.sub(T1, c), v2.sub(T2, c)) > 0; const cp = sk.addPoint(...c);
  const arc = ccw ? sk.addArc(cp, C.la[C.ka], C.lb[C.kb]) : sk.addArc(cp, C.lb[C.kb], C.la[C.ka]);
  for (const L of [C.la, C.lb]) { const rr = { id: sk.nextId++, type: 'tangent', refs: [L.id, arc] }; sk.initSign(rr); sk.rels.push(rr); }
  sk.dims = sk.dims.filter((d) => !(d.type === 'length' && (d.refs.includes(C.la.id) || d.refs.includes(C.lb.id))));
  return arc;
}
/** A fillet where an arc meets a line or another arc at a shared end: the round's centre is where the two entities, moved r towards the inside of the corner, cross. */
function curveFillet(sk, C, r, opts) {
  const leg = (e, k) => { // the entity leaving the corner: its direction there, away from it
    if (e.type === 'line') { const far = sk.xy(e[k === 'p1' ? 'p2' : 'p1']); return { e, k, len: v2.dist(far, C.V), u: v2.norm(v2.sub(far, C.V)) }; }
    const A = sk.arcInfo(e); const t = v2.norm(v2.perp(v2.sub(C.V, A.c))); return { e, k, A, u: k === 'p1' ? t : v2.mul(t, -1) }; /* an arc runs counter-clockwise from p1 */
  };
  const a = leg(C.la, C.ka), b = leg(C.lb, C.kb); const cos = Math.max(-1, Math.min(1, v2.dot(a.u, b.u)));
  if (Math.PI - Math.acos(cos) < 1e-3) throw new Error('The entities already meet tangent: there is no corner to round'); if (Math.acos(cos) < 1e-3) throw new Error('The entities leave the corner in the same direction');
  for (const [x, y] of [[a, b], [b, a]]) { x.n = v2.perp(x.u); if (v2.dot(x.n, y.u) < 0) x.n = v2.mul(x.n, -1); } /* each side's normal points into the corner */
  const off = (x) => (x.A ? { c: x.A.c, R: x.A.r + (v2.dot(v2.sub(x.A.c, C.V), x.n) > 0 ? -r : r) } : { P: v2.add(C.V, v2.mul(x.n, r)), u: x.u });
  const oa = off(a), ob = off(b); if ((oa.R ?? 1) <= 0 || (ob.R ?? 1) <= 0) throw new Error('The fillet radius is too large for the selected entities');
  const xs = oa.R === undefined ? lineCircle(oa.P, v2.add(oa.P, oa.u), ob.c, ob.R).map((q) => q.p) : ob.R === undefined ? lineCircle(ob.P, v2.add(ob.P, ob.u), oa.c, oa.R).map((q) => q.p) : circleCircle(oa.c, oa.R, ob.c, ob.R);
  const touch = (x, X) => { // where the round touches this entity, or null when that is off its end
    if (!x.A) { const s = v2.dot(v2.sub(X, C.V), x.u); return s > 1e-9 && s <= x.len + 1e-9 ? v2.add(C.V, v2.mul(x.u, s)) : null; }
    const T = v2.add(x.A.c, v2.mul(v2.norm(v2.sub(X, x.A.c)), x.A.r)); const at = v2.angle(v2.sub(T, x.A.c)), from = v2.angle(v2.sub(C.V, x.A.c));
    const went = normAngle(x.k === 'p1' ? at - from : from - at); return went > 1e-9 && went <= x.A.sweep + 1e-9 ? T : null;
  };
  let best = null; for (const X of xs) { const T1 = touch(a, X), T2 = touch(b, X); if (!T1 || !T2) continue; const d = v2.dist(T1, C.V) + v2.dist(T2, C.V); if (!best || d < best.d) best = { X, T1, T2, d }; }
  if (!best) throw new Error('The fillet radius is too large for the selected entities');
  detachCorner(sk, C, opts.keepCorner !== false); const { X: c, T1, T2 } = best; sk.setXY(C.la[C.ka], T1); sk.setXY(C.lb[C.kb], T2);
  const ccw = v2.cross(v2.sub(T1, c), v2.sub(T2, c)) > 0; const cp = sk.addPoint(...c);
  const arc = ccw ? sk.addArc(cp, C.la[C.ka], C.lb[C.kb]) : sk.addArc(cp, C.lb[C.kb], C.la[C.ka]);
  for (const L of [C.la, C.lb]) { const rr = { id: sk.nextId++, type: 'tangent', refs: [L.id, arc] }; sk.initSign(rr); sk.rels.push(rr); }
  sk.dims = sk.dims.filter((d) => !(d.type === 'length' && [C.la, C.lb].some((L) => L.type === 'line' && d.refs.includes(L.id))));
  return arc;
}
export function sketchChamfer(sk, ids, d1, d2) {
  const C = cornerOf(sk, ids); if (!C) throw new Error('Select a corner point or two intersecting lines');
  const fa = C.ka === 'p1' ? 'p2' : 'p1', fb = C.kb === 'p1' ? 'p2' : 'p1'; const u1 = v2.norm(v2.sub(sk.xy(C.la[fa]), C.V)), u2 = v2.norm(v2.sub(sk.xy(C.lb[fb]), C.V));
  detachCorner(sk, C); sk.setXY(C.la[C.ka], v2.add(C.V, v2.mul(u1, d1))); sk.setXY(C.lb[C.kb], v2.add(C.V, v2.mul(u2, d2)));
  sk.dims = sk.dims.filter((d) => !(d.type === 'length' && (d.refs.includes(C.la.id) || d.refs.includes(C.lb.id))));
  return sk.addLine(C.la[C.ka], C.lb[C.kb]);
}

// ---------- convert / intersection ----------
// Model edges become true sketch lines / arcs / circles: arcs take the exact circle of the cylinder face they
// bound (not a fit through facet points), and where two converted curves meet they share one exact point.
export function convertItems(sk, frame, items) { // items: [{edge, T, faceId}]
  const per = edgeCurves(items, projector(frame), frame.n); const ids = [];
  per.forEach((curves, i) => { const { edge, faceId } = items[i]; const ref = { t: 'edge', f: edge.faces, p: edge.pts[Math.floor(edge.pts.length / 2)].toArray() };
    curves.forEach((c, ci) => { const id = addCurve(sk, c, { conv: ref, ci, convFace: faceId ?? null }); if (id != null) ids.push(id); }); });
  return ids;
}
export function convertEdge(sk, frame, edge, T = null) { return convertItems(sk, frame, [{ edge, T, faceId: null }]); }
export const projector = (frame) => (q) => frame.to2(q.clone().addScaledVector(frame.n, -frame.dist(q)));
export const arcEnds = (c) => { const r = (a) => [c.c[0] + c.r * Math.cos((a * Math.PI) / 180), c.c[1] + c.r * Math.sin((a * Math.PI) / 180)]; return [r(c.a0), r(c.a1)]; };
function addCurve(sk, c, o) {
  const fx = { fixed: true }; const P = (q) => sk.addPoint(q[0], q[1], fx);
  if (c.type === 'line') return v2.dist(c.a, c.b) > 1e-9 ? sk.addLine(P(c.a), P(c.b), o) : null;
  if (c.type === 'circle') return sk.addCircle(P(c.c), c.r, { ...o, fixed: true });
  if (c.type === 'arc') { const [a, b] = arcEnds(c); return sk.addArc(P(c.c), P(a), P(b), o); } // sketch arcs run counter-clockwise p1 → p2
  if (c.type === 'poly') return sk.addPolyline(c.pts.map(P), o);
  return null;
}
function simplify(pts, tol) { if (pts.length < 3) return pts; const keep = [pts[0]]; const rec = (a, b) => { let md = 0, mi = -1; for (let i = a + 1; i < b; i++) { const d = Math.abs(v2.cross(v2.sub(pts[b], pts[a]), v2.sub(pts[i], pts[a]))) / (v2.dist(pts[a], pts[b]) || 1); if (d > md) { md = d; mi = i; } } if (md > tol && mi > 0) { rec(a, mi); keep.push(pts[mi]); rec(mi, b); } }; rec(0, pts.length - 1); keep.push(pts[pts.length - 1]); return keep; }
export function intersectionCurve(sk, frame, T) { // plane ∩ mesh topology
  const segs = []; const { verts, tv } = T;
  for (let t = 0; t < tv.length / 3; t++) {
    const P = [verts[tv[t * 3]], verts[tv[t * 3 + 1]], verts[tv[t * 3 + 2]]]; const d = P.map((p) => frame.dist(p)); const out = [];
    for (let k = 0; k < 3; k++) { const a = k, b = (k + 1) % 3; if ((d[a] > 0) !== (d[b] > 0)) { const s = d[a] / (d[a] - d[b]); out.push(frame.to2(P[a].clone().lerp(P[b], s))); } }
    if (out.length === 2 && v2.dist(out[0], out[1]) > 1e-7) segs.push(out);
  }
  return segsToLines(sk, segs);
}
export function silhouette(sk, frame, T) { // edges whose adjacent faces turn away from the sketch normal, plus outline edges
  const segs = []; const n = frame.n; const proj = (q) => frame.to2(q.clone().addScaledVector(n, -frame.dist(q)));
  for (const e of T.smooth) { const a = e.n1.dot(n), b = e.n2.dot(n); if (a * b < 0) segs.push([proj(T.verts[e.a]), proj(T.verts[e.b])]); }
  for (const e of T.edges) { const fa = T.faces.get(e.faces[0]), fb = T.faces.get(e.faces[1]); if (!fa || !fb) continue; const a = fa.normal.dot(n), b = fb.normal.dot(n); if (a * b <= 1e-9 && !(Math.abs(a) < 1e-6 && Math.abs(b) < 1e-6)) { const P = e.closed ? [...e.pts, e.pts[0]] : e.pts; for (let i = 1; i < P.length; i++) segs.push([proj(P[i - 1]), proj(P[i])]); } }
  return segsToLines(sk, segs.filter((s) => v2.dist(s[0], s[1]) > 1e-7));
}
export function segsToLines(sk, segs) {
  if (!segs.length) return [];
  // chain
  const key = (q) => `${Math.round(q[0] * 1e4)},${Math.round(q[1] * 1e4)}`; const adj = new Map(); segs.forEach((s, i) => { for (const q of s) { const k = key(q); if (!adj.has(k)) adj.set(k, []); adj.get(k).push(i); } });
  const used = new Uint8Array(segs.length); const created = [];
  for (let i = 0; i < segs.length; i++) {
    if (used[i]) continue; used[i] = 1; const chain = [segs[i][0], segs[i][1]];
    for (const dir of [1, 0]) { let guard = 0; while (guard++ < 1e5) { const end = dir ? chain[chain.length - 1] : chain[0]; const nx = (adj.get(key(end)) || []).find((j) => !used[j]); if (nx === undefined) break; used[nx] = 1; const s = segs[nx]; const o = key(s[0]) === key(end) ? s[1] : s[0]; if (dir) chain.push(o); else chain.unshift(o); } }
    const simp = simplify(chain, 1e-3); for (let k = 1; k < simp.length; k++) created.push(sk.addLine(sk.addPoint(...simp[k - 1]), sk.addPoint(...simp[k])));
  }
  // join shared points
  repairSketch(sk, 1e-5);
  return created;
}

// ---------- repair & fully define ----------
export function repairSketch(sk, tol) {
  let span = 1; for (const p of sk.points()) span = Math.max(span, Math.abs(sk.P[p.x]), Math.abs(sk.P[p.y])); tol = tol ?? span * 1e-5;
  const report = { merged: 0, removed: 0 }; let changed = true;
  while (changed) { changed = false; const pts = sk.points().filter((p) => !p.standalone);
    outer: for (let i = 0; i < pts.length; i++) for (let j = i + 1; j < pts.length; j++) { const a = pts[i], b = pts[j]; if (!sk.get(a.id) || !sk.get(b.id)) continue; if (sk.users(a.id).some((u) => sk.entPoints(u).includes(b.id))) continue; const isC = (p) => sk.users(p.id).some((u) => u.c === p.id); if (isC(a) !== isC(b)) continue; if (v2.dist(sk.xy(a.id), sk.xy(b.id)) < tol) { sk.mergePoints(a.id, b.id); report.merged++; changed = true; break outer; } } }
  for (const e of sk.entities()) if (e.type === 'line' && v2.dist(sk.xy(e.p1), sk.xy(e.p2)) < tol) { sk.deleteItems([e.id]); report.removed++; }
  const lines = sk.entities().filter((e) => e.type === 'line');
  for (let i = 0; i < lines.length; i++) for (let j = i + 1; j < lines.length; j++) { const a = lines[i], b = lines[j]; if (!sk.get(a.id) || !sk.get(b.id)) continue; const same = (sk.xy(a.p1) + '' === sk.xy(b.p1) + '' && sk.xy(a.p2) + '' === sk.xy(b.p2) + '') || (v2.dist(sk.xy(a.p1), sk.xy(b.p2)) < tol && v2.dist(sk.xy(a.p2), sk.xy(b.p1)) < tol) || (v2.dist(sk.xy(a.p1), sk.xy(b.p1)) < tol && v2.dist(sk.xy(a.p2), sk.xy(b.p2)) < tol); if (same) { sk.deleteItems([b.id]); report.removed++; } }
  return report;
}
export function fullyDefine(sk, opts = {}) {
  const before = sk.rels.length + sk.dims.length; sk.analyzeStatus();
  // 1. relations: horizontal / vertical for nearly axis aligned lines
  if (opts.relations !== false) for (const e of sk.entities()) { if (e.type !== 'line' || sk.defined.has(e.id)) continue; const d = v2.sub(sk.xy(e.p2), sk.xy(e.p1)); const a = Math.abs(Math.atan2(d[1], d[0])); if (sk.rels.some((r) => r.refs.includes(e.id) && (r.type === 'horizontal' || r.type === 'vertical'))) continue; const t = a < rad(1) || Math.abs(a - Math.PI) < rad(1) ? 'horizontal' : Math.abs(a - Math.PI / 2) < rad(1) ? 'vertical' : null; if (t) sk.tryAdd({ id: sk.nextId++, type: t, refs: [e.id] }, false); }
  // 2. dimensions: radii, then horizontal/vertical coordinates from origin
  for (const e of sk.entities()) { if ((e.type === 'circle' || e.type === 'arc') && !sk.dims.some((d) => d.refs[0] === e.id && (d.type === 'radius' || d.type === 'diameter'))) { const d = { id: sk.nextId++, type: e.type === 'circle' ? 'diameter' : 'radius', refs: [e.id], value: e.type === 'circle' ? 2 * sk.radius(e) : sk.radius(e), driven: false }; const r = sk.tryAdd(d, true); } }
  sk.analyzeStatus(); const base = opts.base || sk.origin;
  for (const p of sk.points()) {
    if (p.isOrigin || sk.defined.has(p.id)) continue; if (!p.standalone && !sk.users(p.id).length) continue;
    for (const t of ['hdist', 'vdist']) { const k = t === 'hdist' ? 0 : 1; const val = Math.abs(sk.xy(p.id)[k] - sk.xy(base)[k]); if (val < 1e-9) { const r = sk.tryAdd({ id: sk.nextId++, type: t === 'hdist' ? 'vertical' : 'horizontal', refs: [base, p.id] }, false); continue; } const d = { id: sk.nextId++, type: t, refs: [base, p.id], value: val, driven: false, pos: t === 'hdist' ? [(sk.xy(base)[0] + sk.xy(p.id)[0]) / 2, sk.xy(p.id)[1] + 6] : [sk.xy(p.id)[0] + 6, (sk.xy(base)[1] + sk.xy(p.id)[1]) / 2] }; sk.tryAdd(d, true); }
    sk.analyzeStatus();
  }
  sk.analyzeStatus(); return sk.rels.length + sk.dims.length - before;
}

// ---------- dissolve sketch text ----------
/** Turns a text entity into ordinary sketch entities: each straight stretch of a letter's outline becomes a line and each curved stretch a spline,
 *  joined end to end on shared points, so the letters can be trimmed, extended and joined to other shapes like anything else drawn.
 *  Returns the new entity ids, or null when the text has no outlines yet (its font still loading). */
export function dissolveText(sk, id) {
  const e = sk.get(id); if (!e || e.type !== 'text' || !e.loops?.length) return null;
  const o = sk.xy(e.p), h = e.h || 1, made = [], opts = e.construction ? { construction: true } : {};
  const flat = h / 1000; // how far a stretch may stray from its chord and still be a line
  for (const raw of e.loops) {
    let L = raw.map((q) => [o[0] + q[0], o[1] + q[1]]); L = L.filter((q, i) => v2.dist(q, L[(i + L.length - 1) % L.length]) > h * 1e-6);
    const n = L.length; if (n < 3) continue; const at = (i) => L[((i % n) + n) % n];
    const seg = (i) => v2.dist(at(i), at(i + 1)); // segment i runs from point i to point i + 1
    const turn = (i) => { const a = v2.sub(at(i), at(i - 1)), b = v2.sub(at(i + 1), at(i)); return Math.abs(Math.atan2(a[0] * b[1] - a[1] * b[0], a[0] * b[0] + a[1] * b[1])); };
    const brk = new Array(n).fill(false);
    for (let i = 0; i < n; i++) if (turn(i) > rad(25)) brk[i] = true; // a sharp corner
    for (let i = 0; i < n; i++) { const l = seg(i); if (l > h / 8 || (l > h / 40 && (l > 3 * seg(i - 1) || l > 3 * seg(i + 1)))) { brk[i] = true; brk[(i + 1) % n] = true; } } // a long segment is a straight side of the letter, not part of a curve
    const pid = new Map(); const ptAt = (i) => { i = ((i % n) + n) % n; if (!pid.has(i)) pid.set(i, sk.addPoint(...L[i])); return pid.get(i); };
    const curve = (pts) => { const keep = [pts[0]]; let acc = 0, run = 0; for (let k = 1; k < pts.length - 1; k++) { const a = v2.sub(pts[k], pts[k - 1]), b = v2.sub(pts[k + 1], pts[k]); acc += Math.abs(Math.atan2(a[0] * b[1] - a[1] * b[0], a[0] * b[0] + a[1] * b[1])); run += v2.len(a); if (acc > rad(6) || run > h / 12) { keep.push(pts[k]); acc = 0; run = 0; } } keep.push(pts[pts.length - 1]); return keep; };
    const starts = []; for (let i = 0; i < n; i++) if (brk[i]) starts.push(i);
    if (starts.length === 1) starts.push((starts[0] + Math.floor(n / 2)) % n), starts.sort((x, y) => x - y); // one corner only: split the loop across from it, so each piece has two ends
    if (!starts.length) { const pts = curve([...L, L[0]]).slice(0, -1); made.push(sk.addSpline(pts.map((q) => sk.addPoint(...q)), { ...opts, closed: true })); continue; } // a round loop with no corner, like an O
    for (let s = 0; s < starts.length; s++) {
      const i0 = starts[s], i1 = s + 1 < starts.length ? starts[s + 1] : starts[0] + n; const pts = []; for (let i = i0; i <= i1; i++) pts.push(at(i));
      const a = pts[0], b = pts[pts.length - 1], d = v2.sub(b, a), len = v2.len(d) || 1;
      const off = Math.max(0, ...pts.map((q) => Math.abs(((q[0] - a[0]) * d[1] - (q[1] - a[1]) * d[0]) / len)));
      if (pts.length === 2 || off < flat) made.push(sk.addLine(ptAt(i0), ptAt(i1), opts));
      else { const keep = curve(pts); if (keep.length < 3) keep.splice(1, 0, pts[Math.floor(pts.length / 2)]); made.push(sk.addSpline([ptAt(i0), ...keep.slice(1, -1).map((q) => sk.addPoint(...q)), ptAt(i1)], opts)); }
    }
  }
  if (!made.length) return null;
  if (e.block != null) for (const m of made) { sk.get(m).block = e.block; for (const p of sk.entPoints(sk.get(m))) sk.get(p).block = e.block; }
  sk.deleteItems([id]); return made;
}
