// Interactive sketch tools with inference snapping. Tools edit the live sketch of app.edit.
import { textLoops } from './textoutline.js';
import { FONT_LIST, DEFAULT_FONT, fontsReady, outlineText, fontNames, ownFonts, hasFont, missingLetters } from './textfonts.js';
import { v2, TAU, rad, deg, circleFrom3, ccwSweep, normAngle, projectPointLine, segSeg, fmt } from '../util/math.js';
import { hitSketch, scr, caught } from './draw.js';
import { trimAt, extendAt, splitAt, paramOf, intersections, dropExtentRels, convertEdge } from './ops.js';
import { Sketch } from './sketch.js';
import { pasteClip } from './clip.js';

// ---------- snapping ----------
export function makeSnapper(app) {
  return function snap(sx, sy, o = {}) {
    const E = app.edit; const sk = E.sk; const vp = app.vp; const q0 = app.mouseToSketch(sx, sy); if (!q0) return null;
    const res = { q: q0.slice(), infer: [], glyph: null };
    if (app.snapOff || o.raw) { if (!o.raw) app.wokenMid = []; return res; }
    const ex = o.exclude || new Set(); const S = { sk, frame: E.frame }; const P = (q) => scr(vp, S, q);
    const tol = 8 * (app.vp.tolScale || 1); const qs = app.snaps;
    /* a line being drawn level or upright onto another line or part edge: it ends exactly where it crosses it, keeping both (not only just before or past it) */
    const hvOnto = (polys) => { if (!o.from || !qs.hv) return null; const f = o.from; let b = null;
      for (const L of polys) for (let i = 1; i < L.length; i++) { const A = L[i - 1], B = L[i]; for (const k of [1, 0]) { const v = f[k]; if (A[k] === B[k] || (A[k] - v) * (B[k] - v) > 0) continue; const p = v2.lerp(A, B, (v - A[k]) / (B[k] - A[k])); p[k] = v; if (v2.dist(p, f) < 1e-9 * (1 + v2.len(f))) continue; const sp = P(p); const d = Math.hypot(sp[0] - sx, sp[1] - sy); if (d < tol && (!b || d < b.d)) b = { d, q: p, hv: k === 1 ? 'horizontal' : 'vertical' }; } }
      return b; };
    const squareOn = (h) => { res.q = h.q; res.hv = h.hv; res.glyph = h.hv; res.infer = [{ a: o.from, b: h.q, rel: h.hv }]; };
    app.wokenMid = []; if (qs.midpoint) for (const e of sk.entities()) if (e.type === 'line' && !e.edgeRef && !ex.has(e.p1) && !ex.has(e.p2) && sk.distTo(e, q0) / vp.wpp() < 3 * tol) app.wokenMid.push(e.id); /* the lines near the cursor show their midpoints */
    // points
    let best = null;
    for (const p of sk.points()) { if (ex.has(p.id) || sk.isRef(p.id)) continue; if (!p.isOrigin && !p.standalone && !sk.users(p.id).length) continue; const s = P(sk.xy(p.id)); const d = Math.hypot(s[0] - sx, s[1] - sy); if (d < tol && (!best || d < best.d)) best = { d, id: p.id }; }
    if (best && qs.point) { res.q = sk.xy(best.id); res.pt = best.id; res.glyph = 'coincident'; return res; }
    // the centre of a round part edge the cursor has passed over (it wakes then, as in SOLIDWORKS): the cursor lands on it and it is held there
    if (qs.point && !o.raw && app.woken?.length) { const fr = E.frame; for (const W of app.woken) { const c = fr.to2(W.c.clone().addScaledVector(fr.n, -fr.dist(W.c))); const s2 = P(c); if (Math.hypot(s2[0] - sx, s2[1] - sy) < tol) { res.q = c; res.ext = true; res.glyph = 'coincident'; res.attach = (sk2, id) => tieToCentre(app, sk2, W, id, c); return res; } } } /* a centre on another part of the assembly too: it becomes a reference to that part's edge */
    // points of other shown sketches, seen straight through onto this sketch's plane: the cursor lands on them (no relation is added)
    if (qs.point && app.ctx?.sketches) { let ext = null; for (const S2 of app.ctx.sketches.values()) { if (S2.is3d || S2.feat.uid === E.feat.uid || !app.sketchVisible(S2.feat)) continue; for (const p of S2.sk.points()) { if (p.isOrigin || (!p.standalone && !S2.sk.users(p.id).length)) continue; const w = S2.frame.to3(S2.sk.xy(p.id)); const q2 = E.frame.to2(w.clone().addScaledVector(E.frame.n, -E.frame.dist(w))); const s = P(q2); const d = Math.hypot(s[0] - sx, s[1] - sy); if (d < tol && (!ext || d < ext.d)) ext = { d, q: q2 }; } } if (ext) { const c = P(ext.q); if (app.vp?.pickEdge && !o.raw && app.vp.pickVertex?.(c[0], c[1])) { sx = c[0]; sy = c[1]; } else { res.q = ext.q; res.ext = true; const pe = app.vp?.pickEdge && !o.raw ? app.vp.pickEdge(c[0], c[1], 2) : null; if (pe) { const fq = E.frame.to2(pe.point.clone().addScaledVector(E.frame.n, -E.frame.dist(pe.point))); if (v2.dist(fq, ext.q) < 1e-4 * (1 + v2.len(ext.q))) { res.onEdge = true; res.attach = (sk2, id) => { let T = null; try { T = pe.body ? app.ctx.topo(pe.body) : null; } catch { T = null; } tieToEdge(app, sk2, pe.edge, T, id, ext.q, false); }; } } /* on a part edge too: it is held on that edge */ return res; } } } /* another sketch's point that lies on a part corner (the base sketch's corners do): the part corner is taken instead, below, so it holds what is drawn on it */
    /* midpoints of lines close to the cursor (woken, as in SOLIDWORKS: each shows a mark only while the cursor is near its line): the cursor lands on one from anywhere near it, whatever line is nearest */
    for (const id of app.wokenMid || []) { const e = sk.get(id); if (!e || e.type !== 'line') continue; const m = v2.mul(v2.add(sk.xy(e.p1), sk.xy(e.p2)), 0.5); const s = P(m); if (Math.hypot(s[0] - sx, s[1] - sy) < tol) { res.q = m; res.mid = e.id; res.glyph = 'midpoint'; return res; } }
    // entity features: midpoint, center, quadrant, on-entity
    let he = null;
    for (const e of sk.entities()) {
      if (e.type === 'text' || e.edgeRef || (o.skipEnts && o.skipEnts.has(e.id))) continue; if (sk.entPoints(e).some((p) => ex.has(p)) && e.type === 'line') continue;
      if ((e.type === 'circle' || e.type === 'arc') && qs.center) { const s = P(sk.xy(e.c)); if (Math.hypot(s[0] - sx, s[1] - sy) < tol && !ex.has(e.c)) { res.q = sk.xy(e.c); res.pt = e.c; res.glyph = 'coincident'; return res; } }
      const d = sk.distTo(e, q0) / vp.wpp(); if (d < tol && (!he || d < he.d)) he = { e, d };
    }
    if (he) {
      const e = he.e;
      if (e.type === 'line' && qs.midpoint) { const m = v2.mul(v2.add(sk.xy(e.p1), sk.xy(e.p2)), 0.5); const s = P(m); if (Math.hypot(s[0] - sx, s[1] - sy) < tol) { res.q = m; res.mid = e.id; res.glyph = 'midpoint'; return res; } }
      if ((e.type === 'circle' || e.type === 'arc') && qs.quadrant) { const c = sk.xy(e.c), r = sk.radius(e); for (const a of [0, 90, 180, 270]) { const p = [c[0] + r * Math.cos(rad(a)), c[1] + r * Math.sin(rad(a))]; if (e.type === 'arc' && paramOf(sk, e, p) > sk.arcInfo(e).sweep) continue; const s = P(p); if (Math.hypot(s[0] - sx, s[1] - sy) < tol) { res.q = p; res.on = e.id; res.glyph = 'quadrant'; return res; } } }
      // intersection with another hovered entity
      if (qs.intersection) for (const x of intersections(sk, e)) { const s = P(x.p); if (Math.hypot(s[0] - sx, s[1] - sy) < tol) { res.q = x.p; res.on = e.id; res.on2 = x.other; res.glyph = 'intersection'; return res; } }
      if (o.from && qs.hv && qs.nearest) { const h = hvOnto(crossPolys(sk, e, o.from)); if (h) { res.on = e.id; squareOn(h); return res; } }
      if (qs.nearest) { res.q = closestOn(sk, e, q0); res.on = e.id; res.glyph = 'pointOn'; }
    }
    // H/V alignment inference with other points & the start point
    // the part's corners and edges, seen straight onto the sketch plane: the cursor lands on them (no relation is added)
    if (res.on && res.glyph === 'pointOn' && !res.on2 && qs.point && app.vp?.pickVertex && !o.raw && app.vp.pickVertex(sx, sy)) { res.on = null; res.glyph = null; } /* a part corner wins over somewhere along a sketch line, as in SOLIDWORKS: a line drawn near a corner must not hide it */
    if (!res.on && app.vp?.pickEdge && !o.raw) { const fr = E.frame; const flat = (w) => fr.to2(w.clone().addScaledVector(fr.n, -fr.dist(w))); const v = qs.point && app.vp.pickVertex(sx, sy); if (v) { res.q = flat(v.point); res.ext = true; let along = null, alongT = null; (v.ctx ? app.vp.ctxTopos || [] : app.vp.topos || []).forEach((T) => { /* a corner of another part of the assembly: through that part's edges */ if (along || !T) return; for (const e of T.edges) { const P = e.pts; if (P.length < 2) continue; const a = P[0], z = P[P.length - 1]; const at = a.distanceTo(v.point) < 1e-6 ? 1 : z.distanceTo(v.point) < 1e-6 ? -1 : 0; if (!at) continue; const far = at === 1 ? P[1] : P[P.length - 2]; const d = far.clone().sub(v.point); const inPlane = d.length() - Math.abs(d.dot(fr.n)); if (inPlane > 1e-6 * (1 + d.length())) { along = e; alongT = v.ctx ? null : T; break; } } }); /* of the edges meeting at the corner, one that lies along the sketch, not one seen end-on */
      if (along) res.attach = (sk2, id) => tieToEdge(app, sk2, along, alongT, id, res.q, true); return res; } const pe = qs.nearest && app.vp.pickEdge(sx, sy); if (pe) { wakeCentre(app, pe, fr); res.q = flat(pe.point); res.ext = true; res.onEdge = true; if (o.from && qs.hv) { const h = hvOnto([(pe.edge.closed ? [...pe.edge.pts, pe.edge.pts[0]] : pe.edge.pts).map(flat)]); if (h) squareOn(h); } res.attach = (sk2, id) => { let T = null; try { T = pe.body ? app.ctx.topo(pe.body) : null; } catch { T = null; } tieToEdge(app, sk2, pe.edge, T, id, res.q, false); }; return res; } }
    if (!res.on && qs.hv) {
      let bx = null, by = null;
      const cands = sk.points().filter((p) => !ex.has(p.id) && !sk.isRef(p.id) && (p.isOrigin || p.standalone || sk.users(p.id).length)).map((p) => ({ q: sk.xy(p.id), id: p.id }));
      if (o.from) { for (let i = cands.length - 1; i >= 0; i--) if (v2.dist(cands[i].q, o.from) < 1e-9) cands.splice(i, 1); cands.unshift({ q: o.from, id: -1 }); } /* in line with the start of the line being drawn: that makes the line horizontal or vertical, a relation */
      for (const c of cands) { const s = P(c.q); const dx = Math.abs(s[0] - sx), dy = Math.abs(s[1] - sy); if (dx < 6 && (!bx || dx < bx.d)) bx = { d: dx, c }; if (dy < 6 && (!by || dy < by.d)) by = { d: dy, c }; }
      // project onto sketch axes (screen-based approximation for normal views)
      if (bx) { res.q[0] = bx.c.q[0]; res.infer.push({ a: bx.c.q, b: res.q, rel: bx.c.id === -1 ? 'vertical' : null }); if (bx.c.id === -1) res.hv = 'vertical'; else res.alignV = bx.c.id; }
      if (by) { res.q[1] = by.c.q[1]; res.infer.push({ a: by.c.q, b: res.q, rel: by.c.id === -1 ? 'horizontal' : null }); if (by.c.id === -1) res.hv = res.hv ? 'both' : 'horizontal'; else res.alignH = by.c.id; }
      if (res.hv) res.glyph = res.hv;
    }
    if (app.gridSnap && !res.pt && !res.on) { const s = app.gridSpacing || 10; res.q = [Math.round(res.q[0] / s) * s, Math.round(res.q[1] / s) * s]; }
    return res;
  };
}
/** Pieces of an entity to cross with a level or upright line through f: a line as it is, a circle or arc as its two (or one) exact crossings joined by short pieces, anything else sampled. */
function crossPolys(sk, e, f) {
  if (e.type === 'line') return [[sk.xy(e.p1), sk.xy(e.p2)]];
  if (e.type === 'circle' || e.type === 'arc') { const c = sk.xy(e.c), r = sk.radius(e); const out = []; for (const k of [1, 0]) { const t = f[k] - c[k]; if (Math.abs(t) > r) continue; const w = Math.sqrt(r * r - t * t); for (const sg of [-1, 1]) { const p = k === 1 ? [c[0] + sg * w, f[1]] : [f[0], c[1] + sg * w]; if (e.type === 'arc' && paramOf(sk, e, p) > sk.arcInfo(e).sweep + 1e-9) continue; const n = k === 1 ? [0, 1e-6 * (1 + r)] : [1e-6 * (1 + r), 0]; out.push([v2.sub(p, n), v2.add(p, n)]); } } return out; }
  return [sk.sample(e, 2)];
}
export function closestOn(sk, e, q) {
  if (e.type === 'line') { const A = sk.xy(e.p1), B = sk.xy(e.p2); const t = Math.max(0, Math.min(1, projectPointLine(q, A, B).t)); return v2.lerp(A, B, t); }
  if (e.type === 'circle' || e.type === 'arc') { const c = sk.xy(e.c), r = sk.radius(e); return v2.add(c, v2.mul(v2.norm(v2.sub(q, c)), r)); }
  const s = sk.sample(e, 2); let best = s[0], bd = Infinity; for (let i = 1; i < s.length; i++) { const a = s[i - 1], b = s[i]; const t = Math.max(0, Math.min(1, projectPointLine(q, a, b).t)); const p = v2.lerp(a, b, t); const d = v2.dist(p, q); if (d < bd) { bd = d; best = p; } } return best;
}
/** A round part edge under the cursor wakes its centre: it is shown and can be snapped to while drawing (the last three stay awake). Only arcs and circles that lie square to the sketch. */
function wakeCentre(app, pe, fr) {
  let T = null; try { T = pe.body ? app.ctx.topo(pe.body) : null; } catch { T = null; }
  /* the round face beside the edge gives the true circle (fitted over the whole face); the edge alone, cut from facets, gives a rough one */
  let c = null, r = 0; for (const fid of pe.edge.faces) { const F = T?.faces.get(fid); if (F?.cyl && Math.abs(F.cyl.axis.dot(fr.n)) > 0.999) { c = F.cyl.center.clone(); r = F.cyl.r; break; } }
  if (!c) { const C = pe.edge.circle; if (!C || pe.edge.line || !(C.r < 1e4) || Math.abs(C.normal.dot(fr.n)) < 0.999) return; const P = pe.edge.pts, a = P[0], b = P[P.length - 1], d = b.clone().sub(a), L = d.length(); if (!pe.edge.closed && L > 0) { d.divideScalar(L); let sag = 0; for (const q of P) sag = Math.max(sag, q.clone().sub(a).cross(d).length()); if (sag < 1e-3 * L) return; } c = C.center.clone(); r = C.r; } /* a straight edge also fits a huge circle: not a round edge */
  const flat = (w) => fr.to2(w.clone().addScaledVector(fr.n, -fr.dist(w))); const W = app.woken || (app.woken = []); const q = flat(c);
  if (W.some((w) => v2.dist(flat(w.c), q) < 1e-4 * (1 + r))) return; /* the same centre, seen through another edge of the same round face */
  W.unshift({ c, r, edge: pe.edge, T, ctx: !!pe.ctx }); W.length = Math.min(W.length, 3); app.redraw?.();
}
/** Edges converted from another part of the assembly (snapped to while a part is edited in place) refer to that part's edge, so they follow it. */
function markXref(app, sk, ids, src) {
  const D = app.doc.asmLink?.asm; const self = app.doc.inPlace?.comp; if (!D || self == null || !src) return; const O = D.comp(src.c); if (!O) return;
  let le = null; try { le = D.partData(O.part).bodies[src.body]?.topo.edges[src.index]; } catch { le = null; } if (!le) return;
  const x = { self, c: src.c, s: { body: src.body, index: src.index, faces: [...le.faces], mid: le.pts[Math.floor(le.pts.length / 2)].toArray() } };
  for (const i of ids) { const e = sk.get(i); if (e) e.xref = JSON.parse(JSON.stringify(x)); }
}
const sameXref = (e, src) => e.xref && src && e.xref.c === src.c && e.xref.s.body === src.body && e.xref.s.index === src.index;
/** A point put on a woken centre is held there through a hidden link to the round edge (its centre), so it follows the part. */
export function tieToCentre(app, sk, W, id, c) {
  /* the woken centre is fitted over the round face, the edge reference is made from the edge: on a meshed part the two can differ by a few hundredths, so the nearest round reference within a small share of the radius is the one (an exact tolerance here once left points untied, and they did not follow the part) */
  const tol = 1e-5 * (1 + v2.len(c)) + 0.02 * (W.r || 0) + 0.05; const round = (x) => x && (x.type === 'arc' || x.type === 'circle');
  const nearest = (list) => { let best = null, bd = tol; for (const x of list) { if (!round(x)) continue; const d = v2.dist(sk.xy(x.c), c); if (d < bd && (!W.r || Math.abs(sk.radius(x) - W.r) < tol)) { bd = d; best = x; } } return best; };
  let e = nearest(sk.entities().filter((x) => x.edgeRef && (W.edge.src ? sameXref(x, W.edge.src) : !x.xref)));
  if (!e) { let ids = []; try { ids = convertEdge(sk, app.edit.frame, W.edge, W.T); } catch { return; } for (const i of ids) Object.assign(sk.get(i), { construction: true, edgeRef: true }); if (W.edge.src) markXref(app, sk, ids, W.edge.src); e = nearest(ids.map((i) => sk.get(i))); }
  if (e) sk.addRel('coincident', [e.c, id]);
}
/** A point drawn on a part's edge or corner stays there: the edge comes into the sketch as an edge reference that follows it (once, then reused; never drawn as a line of its own), and the point is held on that line or at its end. */
export function tieToEdge(app, sk, edge, T, id, q, atCorner) {
  const tol = 1e-5 * (1 + v2.len(q)); const at = (x) => v2.dist(sk.xy(x), q) < tol;
  if (atCorner) { const P = sk.points().find((p) => p.id !== id && sk.isRef(p.id) && at(p.id)); if (P) { sk.addRel('coincident', [P.id, id]); return; } } /* a corner the sketch already holds: the point goes on it */
  const f = edge.faces || []; const same = edge.src ? (e) => e.edgeRef && sameXref(e, edge.src) && sk.distTo(e, q) < tol : (e) => e.edgeRef && !e.xref && e.conv?.f && e.conv.f.length === f.length && e.conv.f.every((x) => f.includes(x)) && sk.distTo(e, q) < tol; /* this edge itself, not a twin with the same faces elsewhere (a mirrored body, a hole) */
  let cands = sk.entities().filter(same);
  if (!cands.length || (atCorner && !cands.some((e) => sk.endpoints(e).some(at)))) { let ids = []; try { ids = convertEdge(sk, app.edit.frame, edge, T); } catch { return; } for (const i of ids) Object.assign(sk.get(i), { construction: true, edgeRef: true }); if (edge.src) markXref(app, sk, ids, edge.src); cands = ids.map((i) => sk.get(i)); } /* the edge under the cursor itself, never looked up again by its faces; an edge seen end-on has no length in the sketch: then nothing is tied */
  if (!cands.length) return;
  if (atCorner) { for (const e of cands) { const end = sk.endpoints(e).find(at); if (end != null) { sk.addRel('coincident', [end, id]); return; } } }
  const line = cands.reduce((a, e) => (sk.distTo(e, q) < sk.distTo(a, q) ? e : a)); if (['line', 'arc', 'circle'].includes(line.type)) sk.addRel('pointOn', [id, line.id]);
}
/** create (or reuse) a point at snap result and add the appropriate relation */
export function pointFromSnap(sk, s, opts = {}) {
  if (s.pt != null && !opts.forceNew) return s.pt;
  const id = sk.addPoint(...s.q, opts.standalone ? { standalone: true } : {});
  if (s.pt != null) sk.addRel('coincident', [s.pt, id]);
  if (s.attach) s.attach(sk, id);
  if (s.mid != null) sk.addRel('midpoint', [id, s.mid]);
  else if (s.on != null && s.on2 != null) sk.addRel('intersection', [id, s.on, s.on2]);
  else if (s.on != null) { const e = sk.get(s.on); if (e && ['line', 'circle', 'arc', 'ellipse', 'ellarc'].includes(e.type)) sk.addRel('pointOn', [id, s.on]); }
  /* the dashed lines lining a point up with another are only a guide: the point lands in line, with no relation */
  return id;
}

// ---------- base tool ----------
/** If s is within a few degrees of horizontal or vertical from point c, move it exactly there and name the direction. Fingers and pencils get more room than a mouse. */
function aimHV(c, s, app) {
  const d = v2.sub(s.q, c); const R = v2.len(d); if (R < 1e-6 || s.pt != null) return null; const lean = Math.tan((((app.vp.tolScale || 1) > 1 ? 10 : 5) * Math.PI) / 180); let hv = null;
  if (Math.abs(d[0]) <= lean * Math.abs(d[1])) { s.q = [c[0], c[1] + Math.sign(d[1]) * R]; hv = 'vertical'; } else if (Math.abs(d[1]) <= lean * Math.abs(d[0])) { s.q = [c[0] + Math.sign(d[0]) * R, c[1]]; hv = 'horizontal'; }
  if (hv) { s.infer = []; s.glyph = hv; s.on = null; s.on2 = null; s.mid = null; s.alignH = null; s.alignV = null; } return hv;
}
class Tool {
  constructor(app, opts = {}) { this.app = app; this.opts = opts; this.temp = []; this.snapRes = null; }
  get sk() { return this.app.edit.sk; }
  snap(sx, sy, o) { const r = this.app.snapper(sx, sy, o); this.snapRes = r; return r; }
  cancel() { if (this.temp.length) { this.sk.deleteItems(this.temp); this.temp = []; } this.reset && this.reset(); this.app.redraw(); }
  draw(g) { const r = this.snapRes; if (!r) return; this.app.drawInference(g, r); if (r.pt != null && this.sk.get(r.pt)) caught(g, scr(this.app.vp, this.app.edit, this.sk.xy(r.pt)), '#e07b00', true); else if (r.ext) caught(g, scr(this.app.vp, this.app.edit, r.q), '#e07b00', true); }
  commit(label) { this.temp = []; const A = this.app; let before = null; if (this.selectMade) { try { before = new Set(JSON.parse(A.skLast || JSON.stringify(A.edit.feat.p.data)).items.map((i) => i.id)); } catch { before = null; } } A.sketchChanged(label || this.name);
    if (before) { const fresh = this.sk.entities().filter((e) => !before.has(e.id) && e.type !== 'point'); const main = fresh.filter((e) => !e.construction); A.skSel = new Set((main.length ? main : fresh).map((e) => e.id)); A.redraw(); } } // a whole shape just drawn stays selected, so Esc then shows its options (Toggle construction and the rest)
  key(e) { if (e.key === 'Escape') { const had = this.temp.length || this.state; this.cancel(); return !!had; } return false; }
}

// ---------- line family ----------
export class LineTool extends Tool {
  constructor(app, opts) { super(app, opts); this.name = opts.construction ? 'Centerline' : opts.midpoint ? 'Midpoint Line' : 'Line'; this.icon = opts.construction ? 'centerline' : opts.midpoint ? 'midpointLine' : 'line'; this.p = { orient: 'As sketched', construction: !!opts.construction, infinite: false, midpoint: !!opts.midpoint, length: 0, angle: 0 }; this.reset(); }
  reset() { this.start = null; this.cur = null; this.line = null; this.downAt = null; this.chainFirst = null; }
  pm() { return { title: 'Insert Line', icon: this.icon, values: this.p, message: 'Edit the settings of the following line(s) or sketch a new line.', schema: () => [
    { title: 'Orientation', fields: [{ type: 'radio', key: 'orient', options: ['As sketched', 'Horizontal', 'Vertical', 'Angle'] }] },
    { title: 'Options', fields: [{ type: 'check', key: 'construction', label: 'For construction' }, { type: 'check', key: 'infinite', label: 'Infinite length' }, { type: 'check', key: 'midpoint', label: 'Midpoint line' }] },
    { title: 'Parameters', when: (q) => q.orient !== 'As sketched', fields: [{ type: 'num', key: 'length', unit: 'mm', icon: 'line' }, { type: 'num', key: 'angle', unit: 'deg', icon: 'angle', when: (q) => q.orient === 'Angle' }] },
  ] }; }
  constrain(a, q) {
    if (this.p.orient === 'Horizontal') q = [q[0], a[1]]; if (this.p.orient === 'Vertical') q = [a[0], q[1]];
    if (this.p.orient === 'Angle') { const L = v2.dist(a, q); q = v2.add(a, v2.mul([Math.cos(rad(this.p.angle)), Math.sin(rad(this.p.angle))], L)); }
    if (this.p.orient !== 'As sketched' && this.p.length > 0) q = v2.add(a, v2.mul(v2.norm(v2.sub(q, a)), this.p.length));
    return q;
  }
  /** With a finger or Pencil the screen distance rule is too tight: close to vertical or horizontal, it goes there and keeps the relation. */
  aim(s) { if (!s || !this.start || (this.app.vp.tolScale || 1) <= 1 || this.p.orient !== 'As sketched' || s.on != null || s.mid != null) return s; const hv = aimHV(this.start.q, s, this.app); if (hv) { s.hv = hv; s.infer = [{ a: this.start.q, b: s.q, rel: hv }]; } return s; }
  down(sx, sy) { this.downAt = [sx, sy]; const ex = new Set(); if (this.line) { const L = this.sk.get(this.line); ex.add(L.p2); if (this.p.midpoint) ex.add(L.p1); } const s = this.aim(this.snap(sx, sy, { from: this.start?.q, exclude: ex })); if (!s) return;
    if (!this.line) { this.begin(s); return; }
    this.finishSegment(s, true);
  }
  begin(s) { const sk = this.sk; if (this.p.midpoint) { this.mid = pointFromSnap(sk, s); const a = sk.addPoint(...s.q), b = sk.addPoint(...s.q); this.line = sk.addLine(a, b, { construction: this.p.construction }); this.temp = [this.line]; this.start = { q: s.q, id: this.mid }; this.app.redraw(); return; } const a = pointFromSnap(sk, s); const b = sk.addPoint(...s.q); this.line = sk.addLine(a, b, { construction: this.p.construction }); this.temp = [this.line]; this.start = { q: s.q, id: a }; this.app.redraw(); }
  move(sx, sy) {
    const sk = this.sk; const ex = new Set(); if (this.line) { const L = sk.get(this.line); ex.add(L.p2); if (this.p.midpoint) ex.add(L.p1); }
    const s = this.aim(this.snap(sx, sy, { from: this.start?.q, exclude: ex })); if (!s || !this.line) { this.app.redraw(); return; }
    const L = sk.get(this.line); let q = this.constrain(this.start.q, s.q);
    if (this.p.midpoint) { sk.setXY(L.p1, v2.sub(v2.mul(this.start.q, 2), q)); sk.setXY(L.p2, q); } else sk.setXY(L.p2, q);
    this.app.status(`Length ${fmt(v2.dist(this.p.midpoint ? sk.xy(L.p1) : this.start.q, q))} mm, Angle ${fmt(deg(Math.atan2(q[1] - this.start.q[1], q[0] - this.start.q[0])))}°`);
    this.app.redraw();
  }
  up(sx, sy) { // click-drag-release creates a single line
    if (this.line && this.downAt && Math.hypot(sx - this.downAt[0], sy - this.downAt[1]) > 5) { const s = this.aim(this.snap(sx, sy, { from: this.start.q, exclude: new Set([this.sk.get(this.line).p2]) })); this.finishSegment(s, false); }
    this.downAt = null;
  }
  /** A line ending on an existing point can still be square: a closing side, say. Its far corner moves to suit if it is free to; if not, the relation is refused and the line stays as drawn. A mouse is precise, so it only counts if it is already within half a degree. */
  squareTo(L) { const d = v2.sub(this.sk.xy(L.p2), this.sk.xy(L.p1)); const lean = Math.tan((((this.app.vp.tolScale || 1) > 1 ? 10 : 0.5) * Math.PI) / 180); return Math.abs(d[1]) <= lean * Math.abs(d[0]) ? 'horizontal' : Math.abs(d[0]) <= lean * Math.abs(d[1]) ? 'vertical' : null; }
  finishSegment(s, chain) {
    const sk = this.sk; const L = sk.get(this.line); const q = this.constrain(this.start.q, s.q); const a = this.p.midpoint ? sk.xy(L.p1) : this.start.q;
    if (v2.dist(a, q) < this.app.vp.wpp() * 2) return;
    // replace moving endpoint with snapped point
    const tmpEnd = L.p2; sk.setXY(tmpEnd, q);
    if (s.pt != null && !this.p.midpoint) { L.p2 = s.pt; sk.items.delete(tmpEnd); }
    else { const s2 = { ...s, q, pt: null }; if (s.pt != null) s2.pt = s.pt; const np = pointFromSnap(sk, { ...s2, alignH: null, alignV: null }); if (np !== tmpEnd) { sk.setXY(np, q); L.p2 = np; sk.items.delete(tmpEnd); } }
    if (this.p.midpoint) { sk.addRel('midpoint', [this.mid, L.id]); }
    const hv = this.p.orient === 'Horizontal' ? 'horizontal' : this.p.orient === 'Vertical' ? 'vertical' : s.hv && s.hv !== 'both' ? s.hv : null;
    if (hv) sk.addRel(hv, [L.id]); else if ((s.pt != null || s.mid != null) && this.p.orient === 'As sketched' && !this.p.midpoint) { const sq = this.squareTo(L); if (sq) sk.tryAdd({ id: sk.nextId++, type: sq, refs: [L.id] }, false); } (this.recent ||= new Set()).add(L.id);
    if (this.p.orient !== 'As sketched' && this.p.length > 0) sk.addDim('length', [L.id], this.p.length);
    if (this.p.orient === 'Angle') { /* angle stored geometrically */ }
    const endPid = L.p2; const endQ = sk.xy(endPid); const closedLoop = endPid === this.chainFirst;
    if (this.chainFirst == null) this.chainFirst = this.start.id;
    this.temp = []; this.commit('Line');
    if (chain && !this.p.midpoint && !closedLoop && s.pt == null) { const b = sk.addPoint(...endQ); this.line = sk.addLine(endPid, b, { construction: this.p.construction }); this.temp = [this.line]; this.start = { q: endQ, id: endPid }; }
    else if (chain && !this.p.midpoint && !closedLoop && s.pt != null && s.pt !== this.chainFirst && sk.users(s.pt).length <= 1) { const b = sk.addPoint(...endQ); this.line = sk.addLine(endPid, b, { construction: this.p.construction }); this.temp = [this.line]; this.start = { q: endQ, id: endPid }; }
    else this.reset();
    this.app.redraw();
  }
  dbl() { this.cancel(); }
}

// ---------- rectangles / parallelogram ----------
export class RectTool extends Tool {
  constructor(app, opts) { super(app, opts); this.selectMade = true; this.mode = opts.mode || 'corner'; this.name = { corner: 'Corner Rectangle', center: 'Center Rectangle', '3pt': '3 Point Corner Rectangle', '3ptc': '3 Point Center Rectangle', para: 'Parallelogram' }[this.mode]; this.icon = { corner: 'rect', center: 'centerRect', '3pt': 'rect3pt', '3ptc': 'rect3ptCenter', para: 'parallelogram' }[this.mode]; this.p = { construction: false, centerlines: this.mode === 'center' || this.mode === '3ptc' }; this.reset(); }
  pm() { return { title: 'Rectangle', icon: this.icon, values: this.p, schema: () => [{ title: 'Rectangle Type', fields: [{ type: 'custom', render: () => { const d = document.createElement('div'); d.className = 'pm-info'; d.textContent = this.name; return d; } }] }, { title: 'Options', fields: [{ type: 'check', key: 'construction', label: 'For construction' }, { type: 'check', key: 'centerlines', label: 'Add construction lines' }] }] }; }
  reset() { this.pts = []; this.cur = null; }
  need() { return this.mode === 'corner' || this.mode === 'center' ? 2 : 3; }
  corners(pts, cur) {
    const a = pts[0], b = pts[1] || cur, c = pts[2] || cur;
    switch (this.mode) {
      case 'corner': return [a, [b[0], a[1]], b, [a[0], b[1]]];
      case 'center': { const d = v2.sub(b, a); return [v2.sub(a, d), [a[0] + d[0], a[1] - d[1]], v2.add(a, d), [a[0] - d[0], a[1] + d[1]]]; }
      case '3pt': { if (!pts[1]) return [a, b, b, a]; const u = v2.norm(v2.sub(b, a)); const n = v2.perp(u); const h = v2.dot(v2.sub(c, b), n); return [a, b, v2.add(b, v2.mul(n, h)), v2.add(a, v2.mul(n, h))]; }
      case '3ptc': { if (!pts[1]) { const d = v2.sub(b, a); return [v2.sub(a, d), v2.add(a, d), v2.add(a, d), v2.sub(a, d)]; } const m = b; const u = v2.norm(v2.sub(m, a)); const n = v2.perp(u); const w = v2.dist(a, m); const h = v2.dot(v2.sub(c, a), n); const P = (x, y) => v2.add(a, v2.add(v2.mul(u, x), v2.mul(n, y))); return [P(-w, -h), P(w, -h), P(w, h), P(-w, h)]; }
      case 'para': { if (!pts[1]) return [a, b, b, a]; const d = v2.sub(c, b); return [a, b, v2.add(b, d), v2.add(a, d)]; }
    }
  }
  down(sx, sy) { this.downScreen = [sx, sy]; this.placePoint(sx, sy); }
  placePoint(sx, sy) { const s = this.snap(sx, sy, { from: this.pts[this.pts.length - 1] }); if (!s) return; this.pts.push(s.q); /* lands where the preview showed it, level or upright with the last point */ (this.snaps = this.snaps || []).push(s); if (this.pts.length >= this.need()) this.create(); this.app.redraw(); }
  up(sx, sy) { const d = this.downScreen; this.downScreen = null; if (d && this.pts.length && Math.hypot(d[0] - sx, d[1] - sy) > 8) this.placePoint(sx, sy); } // press, drag and release draws it, with a finger, a Pencil or a mouse
  move(sx, sy) { const s = this.snap(sx, sy, { from: this.pts[this.pts.length - 1] }); if (s) this.cur = s.q; if (this.pts.length && this.cur) { const C = this.corners(this.pts, this.cur); this.app.status(`Width: ${fmt(v2.dist(C[0], C[1]))}  Height: ${fmt(v2.dist(C[1], C[2]))}`); } this.app.redraw(); }
  draw(g) { super.draw(g); if (!this.pts.length || !this.cur) return; const C = this.corners(this.pts, this.cur).map((q) => scr(this.app.vp, this.app.edit, q)); g.strokeStyle = '#1530ff'; g.lineWidth = 1.3; g.setLineDash(this.p.construction ? [10, 3, 2, 3] : []); g.beginPath(); C.forEach((p, i) => (i ? g.lineTo(p[0], p[1]) : g.moveTo(p[0], p[1]))); g.closePath(); g.stroke(); g.setLineDash([]); }
  create() {
    const sk = this.sk; const C = this.corners(this.pts, this.pts[this.pts.length - 1]); if (v2.dist(C[0], C[2]) < 1e-6) { this.reset(); return; }
    const sn = this.snaps || []; const near = (p, q) => v2.dist(p, q) <= 1e-6 * Math.max(1, v2.len(p));
    /* each pick that lands on a corner ties that corner to what the pick snapped to (a point, a line, an edge) */
    const from = { corner: { 0: 0, 2: 1 }, center: {}, '3pt': { 0: 0, 1: 1 }, '3ptc': {}, para: { 0: 0, 1: 1, 2: 2 } }[this.mode];
    if ((this.mode === '3pt' || this.mode === '3ptc') && sn[2]) { for (const k of [2, 3]) if (near(sn[2].q, C[k])) { from[k] = 2; break; } }
    const ids = C.map((q, i) => (from[i] != null && sn[from[i]] ? pointFromSnap(sk, { ...sn[from[i]], q }, { noAlign: true }) : sk.addPoint(...q)));
    const L = []; for (let i = 0; i < 4; i++) L.push(sk.addLine(ids[i], ids[(i + 1) % 4], { construction: this.p.construction }));
    if (this.mode === 'corner' || this.mode === 'center') { sk.addRel('horizontal', [L[0]]); sk.addRel('horizontal', [L[2]]); sk.addRel('vertical', [L[1]]); sk.addRel('vertical', [L[3]]); }
    else if (this.mode === 'para') { sk.addRel('parallel', [L[0], L[2]]); sk.addRel('parallel', [L[1], L[3]]); }
    else { sk.addRel('parallel', [L[0], L[2]]); sk.addRel('parallel', [L[1], L[3]]); sk.addRel('perpendicular', [L[0], L[1]]); }
    if (this.mode === '3pt' || this.mode === '3ptc' || this.mode === 'para') { /* a side drawn level or upright (the snap made it exactly so) keeps that as a relation: one side for a rectangle, each direction for a parallelogram */
      const hvOf = (l) => { const e = sk.get(l); const d = v2.sub(sk.xy(e.p2), sk.xy(e.p1)); const n = v2.len(d); return n < 1e-9 ? null : Math.abs(d[1]) <= 1e-9 * n ? 'horizontal' : Math.abs(d[0]) <= 1e-9 * n ? 'vertical' : null; };
      for (const l of this.mode === 'para' ? [L[0], L[1]] : [L[0]]) { const hv = hvOf(l); if (hv) sk.tryAdd({ id: sk.nextId++, type: hv, refs: [l] }, false); } }
    if ((this.mode === '3pt' || this.mode === '3ptc') && sn[2]?.pt != null && !Object.values(from).includes(2) && !ids.includes(sn[2].pt)) sk.addRel('pointOn', [sn[2].pt, L[2]]); // the third pick snapped to a point along the far side: that side passes through it
    if (this.mode === '3ptc' && sn[1]?.pt != null && !ids.includes(sn[1].pt)) sk.addRel('midpoint', [sn[1].pt, L[1]]); // the second pick is the middle of a side
    if ((this.mode === 'center' || this.mode === '3ptc') && this.p.centerlines) { const d1 = sk.addLine(ids[0], ids[2], { construction: true }), d2 = sk.addLine(ids[1], ids[3], { construction: true }); const cp = pointFromSnap(sk, { ...(sn[0] || {}), q: this.pts[0] }, { noAlign: true }); sk.addRel('midpoint', [cp, d1]); sk.addRel('midpoint', [cp, d2]); }
    this.reset(); this.snaps = []; this.commit(this.name);
  }
}

// ---------- slots ----------
export class SlotTool extends Tool {
  constructor(app, opts) { super(app, opts); this.selectMade = true; this.mode = opts.mode || 'straight'; this.name = { straight: 'Straight Slot', center: 'Centerpoint Straight Slot', arc3: '3 Point Arc Slot', arcc: 'Centerpoint Arc Slot' }[this.mode]; this.icon = { straight: 'slot', center: 'slotCenter', arc3: 'slotArc3', arcc: 'slotArcCenter' }[this.mode]; this.p = { construction: false, addDims: false, overall: false }; this.reset(); }
  pm() { return { title: 'Slot', icon: this.icon, values: this.p, schema: () => [{ title: 'Slot Types', fields: [{ type: 'info', text: this.name }, { type: 'check', key: 'addDims', label: 'Add dimensions' }] }] }; }
  reset() { this.pts = []; this.snaps = []; this.cur = null; this.hv = null; this.pressAt = null; this.pressLast = false; }
  need() { return this.mode.startsWith('arc') ? 4 : 3; }
  geom(pts) { // -> {a1c, a2c, r, centerline info}
    const P = pts; const cur = this.cur;
    if (this.mode === 'straight' || this.mode === 'center') {
      let A = P[0], B = P[1] || cur; if (this.mode === 'center') { const d = v2.sub(B, A); B = v2.add(A, d); A = v2.sub(A, d); }
      const u = v2.norm(v2.sub(B, A)); const w = P[1] ? Math.abs(v2.dot(v2.sub(P[2] || cur, B), v2.perp(u))) : 0; return { kind: 'line', A, B, r: Math.max(w, 1e-6) };
    }
    // arc slot: arc centerline through center c and endpoints
    let c, s, e; if (this.mode === 'arc3') { const a = P[0], b = P[1] || cur, m = P[2] || cur; const cc = P[1] ? circleFrom3(a, m, b) : null; if (!cc) return { kind: 'line', A: a, B: b, r: 1e-6 }; c = cc.c; s = a; e = b; if (v2.cross(v2.sub(m, a), v2.sub(b, a)) > 0) [s, e] = [b, a]; }
    else { c = P[0]; const r0 = v2.dist(c, P[1] || cur); s = P[1] || cur; const ee = P[2] || cur; e = v2.add(c, v2.mul(v2.norm(v2.sub(ee, c)), r0)); }
    const R = v2.dist(c, s); const w = P[3 - (this.mode === 'arcc' ? 0 : 0)] || (P.length >= 3 ? cur : null); const r = w && P.length >= 3 ? Math.abs(v2.dist(w, c) - R) : 1e-6;
    return { kind: 'arc', c, s, e, R, r: Math.max(r, 1e-6) };
  }
  outline(G) { const out = [];
    if (G.kind === 'line') { const u = v2.norm(v2.sub(G.B, G.A)); const n = v2.perp(u); const a0 = v2.angle(n); for (let i = 0; i <= 16; i++) out.push(v2.add(G.B, v2.rot(v2.mul(n, -G.r), (i / 16) * Math.PI))); for (let i = 0; i <= 16; i++) out.push(v2.add(G.A, v2.rot(v2.mul(n, G.r), (i / 16) * Math.PI))); return out; }
    const a0 = v2.angle(v2.sub(G.s, G.c)), sw = ccwSweep(a0, v2.angle(v2.sub(G.e, G.c))); for (let i = 0; i <= 32; i++) { const a = a0 + (sw * i) / 32; out.push(v2.add(G.c, [(G.R + G.r) * Math.cos(a), (G.R + G.r) * Math.sin(a)])); } for (let i = 32; i >= 0; i--) { const a = a0 + (sw * i) / 32; out.push(v2.add(G.c, [(G.R - G.r) * Math.cos(a), (G.R - G.r) * Math.sin(a)])); } return out; }
  /** A straight slot's second point goes exactly horizontal or vertical when it is close, and the slot keeps that relation. */
  aim(s) { if (this.pts.length !== 1 || !(this.mode === 'straight' || this.mode === 'center')) return s; const a = aimHV(this.pts[0], s, this.app); this.hv = a; return s; }
  place(s) { this.pts.push(s.q); this.snaps.push(s); if (this.pts.length >= this.need()) this.create(); this.app.redraw(); }
  shot(sx, sy) { const s = this.snap(sx, sy, { from: this.pts[this.pts.length - 1] }); return s ? this.aim(s) : null; }
  /** The last point (the width) goes down when the press ends, so a finger or Pencil can drag to it and see the slot first. */
  down(sx, sy) { const s = this.shot(sx, sy); if (!s) return; this.pressAt = [sx, sy]; if (this.pts.length === this.need() - 1) { this.pressLast = true; this.cur = s.q; this.app.redraw(); return; } this.place(s); }
  up(sx, sy) { if (!this.pressAt) return; const moved = Math.hypot(sx - this.pressAt[0], sy - this.pressAt[1]) > 8; const last = this.pressLast; this.pressAt = null; this.pressLast = false; if (!last && !(moved && this.pts.length)) return; const s = this.shot(sx, sy); if (s) this.place(s); }
  move(sx, sy) { const s = this.shot(sx, sy); if (s) this.cur = s.q; this.app.redraw(); }
  draw(g) { super.draw(g); if (!this.pts.length || !this.cur) return; const G = this.geom(this.pts); const O = this.outline(G).map((q) => scr(this.app.vp, this.app.edit, q)); g.strokeStyle = '#1530ff'; g.lineWidth = 1.3; g.beginPath(); O.forEach((p, i) => (i ? g.lineTo(p[0], p[1]) : g.moveTo(p[0], p[1]))); if (this.pts.length > 1) g.closePath(); g.stroke(); if (G.kind === 'line') { const a = scr(this.app.vp, this.app.edit, G.A), c = scr(this.app.vp, this.app.edit, G.B); g.setLineDash([4, 3]); g.lineWidth = this.hv ? 1.6 : 1; g.strokeStyle = this.hv ? '#e07b00' : '#1530ff'; g.beginPath(); g.moveTo(a[0], a[1]); g.lineTo(c[0], c[1]); g.stroke(); g.setLineDash([]); } }
  create() {
    const sk = this.sk; const at = (q) => { const S = this.snaps.find((x) => v2.dist(x.q, q) < 1e-9); return S ? pointFromSnap(sk, S) : sk.addPoint(...q); }; /* a point clicked on the origin or on other geometry stays joined to it */
    this.cur = this.pts[this.pts.length - 1]; const G = this.geom(this.pts.slice(0, this.need() - 1)); this.cur = this.pts[this.pts.length - 1];
    const G2 = this.geom(this.pts.slice(0, this.need() - 1)); if (G2.r < 1e-5) { this.reset(); return; }
    if (G2.kind === 'line') {
      const u = v2.norm(v2.sub(G2.B, G2.A)), n = v2.perp(u); const r = G2.r;
      const cA = at(G2.A), cB = at(G2.B); const p1 = sk.addPoint(...v2.add(G2.A, v2.mul(n, r))), p2 = sk.addPoint(...v2.add(G2.B, v2.mul(n, r))), p3 = sk.addPoint(...v2.sub(G2.B, v2.mul(n, r))), p4 = sk.addPoint(...v2.sub(G2.A, v2.mul(n, r)));
      const l1 = sk.addLine(p1, p2), l2 = sk.addLine(p3, p4); const a1 = sk.addArc(cB, p3, p2), a2 = sk.addArc(cA, p1, p4); const cl = sk.addLine(cA, cB, { construction: true });
      for (const [l, a] of [[l1, a1], [l1, a2], [l2, a1], [l2, a2]]) { const rr = { id: sk.nextId++, type: 'tangent', refs: [l, a] }; sk.initSign(rr); sk.rels.push(rr); }
      sk.addRel('equal', [a1, a2]); sk.addRel('parallel', [l1, cl]);
      if (this.mode === 'center') sk.addRel('midpoint', [at(this.pts[0]), cl]); if (this.hv) sk.addRel(this.hv, [cl]);
      if (this.p.addDims) { sk.addDim('length', [cl], v2.dist(G2.A, G2.B)); sk.addDim('radius', [a1], r); }
    } else {
      const { c, s, e, R, r } = G2; const a0 = v2.angle(v2.sub(s, c)), a1 = v2.angle(v2.sub(e, c)); const P = (rr, a) => v2.add(c, [rr * Math.cos(a), rr * Math.sin(a)]);
      const C = at(c); const o1 = sk.addPoint(...P(R + r, a0)), o2 = sk.addPoint(...P(R + r, a1)), i1 = sk.addPoint(...P(R - r, a0)), i2 = sk.addPoint(...P(R - r, a1)); const cs = at(s), ce = at(e);
      const outer = sk.addArc(C, o1, o2), inner = sk.addArc(sk.addPoint(...c), i1, i2); sk.addRel('concentric', [outer, inner]); const endS = sk.addArc(cs, i1, o1), endE = sk.addArc(ce, o2, i2); sk.addRel('equal', [endS, endE]);
      const cen = sk.addArc(sk.addPoint(...c), cs, ce, { construction: true }); sk.addRel('concentric', [outer, cen]);
      for (const [a, b] of [[outer, endS], [outer, endE], [inner, endS], [inner, endE]]) { const rr = { id: sk.nextId++, type: 'tangent', refs: [a, b] }; sk.initSign(rr); sk.rels.push(rr); }
    }
    this.reset(); this.commit(this.name);
  }
}

// ---------- circles / arcs ----------
export class CircleTool extends Tool {
  constructor(app, opts) { super(app, opts); this.selectMade = true; this.mode = opts.mode || 'center'; this.name = this.mode === 'center' ? 'Circle' : 'Perimeter Circle'; this.icon = this.mode === 'center' ? 'circle' : 'perimCircle'; this.p = { construction: false, d: 0 }; this.reset(); }
  /** Parameters holds the diameter. Once the centre is placed the cursor goes there: type a diameter (the circle follows) and press Enter, and the circle is made with its diameter dimension. Clicking in the graphics area instead sizes it with the mouse, as before. */
  pm() { return { title: 'Circle', icon: this.icon, values: this.p, schema: () => [{ title: 'Circle Type', fields: [{ type: 'info', text: this.name }] }, { title: 'Options', fields: [{ type: 'check', key: 'construction', label: 'For construction' }] }, { title: 'Parameters', fields: [{ type: 'num', key: 'd', unit: 'mm', icon: 'diameter', label: 'Diameter', min: 0 }] }], onLive: (k, v) => { if (k === 'd' && this.mode === 'center' && this.pts.length === 1) { this.typed = v > 0 ? v : null; this.byDrag = false; this.app.redraw(); } }, onEnter: (k) => { if (k !== 'd' || this.mode !== 'center' || this.pts.length !== 1 || !(this.p.d > 0)) return false; this.typed = this.p.d; this.create(true); this.app.redraw(); return true; } }; }
  reset() { this.pts = []; this.snaps = []; this.cur = null; this.typed = null; this.byDrag = false; }
  down(sx, sy) { const s = this.snap(sx, sy); if (!s) return; this.downScreen = [sx, sy]; this.pts.push(s.q); this.snaps.push(s); if (this.mode === 'center' && this.pts.length === 1) { const touch = this.app.lastPointer === 'touch' || this.app.lastPointer === 'pen'; setTimeout(() => { if (this.pts.length === 1) this.app.focusPMField?.('d'); }, touch ? 400 : 0); } /* once the press has finished: on an iPad, after the mouse events iPadOS sends late for a tap, which would take the cursor back */ if ((this.mode === 'center' && this.pts.length === 2) || this.pts.length === 3) this.create(); this.app.redraw(); }
  /** Dragged out from the centre: the circle waits at that size, its diameter in the box with the cursor there. Enter makes it, with its dimension, at the size in the box (as dragged, or as typed over it). */
  up(sx, sy) { if (this.mode === 'center' && this.pts.length === 1 && this.downDrag(sx, sy)) { const s = this.snap(sx, sy); if (!s) return; const D = 2 * v2.dist(this.pts[0], s.q); if (!(D > 1e-6)) return; this.typed = D; this.byDrag = true; this.cur = s.q; this.app.showPMValue?.('d', `${fmt(D)}mm`); this.app.focusPMField?.('d'); this.app.redraw(); } }
  downDrag(sx, sy) { const s0 = this.downScreen || [sx, sy]; return Math.hypot(s0[0] - sx, s0[1] - sy) > 8 * (this.app.vp?.tolScale || 1); } /* a fingertip slides a little during a tap (logged on the iPad: 9 points or more), so a finger has to move about 19 points, and the Pencil 11, before the circle counts as dragged out */
  move(sx, sy) { const s = this.snap(sx, sy); if (s) this.cur = s.q; if (this.pts.length && this.mode === 'center') { const r = v2.dist(this.pts[0], this.cur); this.app.status(`Radius: ${fmt(r)}`); if (this.typed == null) this.app.showPMValue?.('d', `${fmt(2 * r)}mm`); } this.app.redraw(); } /* the box shows the diameter as it is dragged */
  circ() { const cur = this.cur; if (this.mode === 'center') return this.pts.length ? { c: this.pts[0], r: this.typed > 0 ? this.typed / 2 : v2.dist(this.pts[0], cur || this.pts[0]) } : null; if (this.pts.length === 1) return { c: v2.mul(v2.add(this.pts[0], cur), 0.5), r: v2.dist(this.pts[0], cur) / 2 }; if (this.pts.length === 2) return circleFrom3(this.pts[0], this.pts[1], cur); return null; }
  draw(g) { super.draw(g); const C = this.circ(); if (!C || (!this.cur && !(this.typed > 0))) return; const vp = this.app.vp; const P = (q) => scr(vp, this.app.edit, q); g.strokeStyle = '#1530ff'; g.lineWidth = 1.3; g.beginPath(); for (let i = 0; i <= 64; i++) { const a = (i / 64) * TAU; const p = P([C.c[0] + C.r * Math.cos(a), C.c[1] + C.r * Math.sin(a)]); i ? g.lineTo(p[0], p[1]) : g.moveTo(p[0], p[1]); } g.stroke(); }
  /** Leaving the tool (Exit Sketch, a feature such as Cut Extrude, or the green tick) with a circle still waiting for Enter: it is made at the size in the box, as Enter would, instead of being lost with the sketch. */
  finish() { if (this.mode === 'center' && this.pts.length === 1 && this.typed > 0) this.create(true, !this.byDrag); } /* only dragged, nothing typed: kept at the dragged size with no dimension, like a circle drawn with two clicks */
  create(byValue = false, dim = byValue) {
    const sk = this.sk; this.cur = this.pts[this.pts.length - 1]; let C; if (this.mode === 'center') C = { c: this.pts[0], r: byValue ? this.typed / 2 : v2.dist(this.pts[0], this.pts[1]) }; else C = circleFrom3(...this.pts); if (!C || C.r < 1e-6) { this.reset(); return; }
    const c = this.mode === 'center' ? pointFromSnap(sk, { ...this.snaps[0], q: C.c }) : sk.addPoint(...C.c); const id = sk.addCircle(c, C.r, { construction: this.p.construction });
    if (this.mode === 'center' && this.snaps[1]?.pt != null) sk.addRel('pointOn', [this.snaps[1].pt, id]);
    if (this.mode === 'perimeter') for (const s of this.snaps) if (s.pt != null) sk.addRel('pointOn', [s.pt, id]);
    if (byValue && dim) { const d = { id: sk.nextId++, type: 'diameter', refs: [id], value: C.r * 2, driven: false }; const res = sk.tryAdd(d, true); if (!res.ok) this.app.toast('The diameter could not be added as a dimension'); }
    this.reset(); this.commit(this.name);
  }
}
export class ArcTool extends Tool { get dragPlaces() { return this.mode === 'center' && this.pts.length > 0 && !this.liftPlaces; }
  /** Centerpoint Arc with a finger or Pencil: nothing hovers between taps, so the start and end points are placed on lifting, and the arc can be seen and adjusted while pressed. */
  get liftPlaces() { const t = this.app.lastPointer; return this.mode === 'center' && (t === 'touch' || t === 'pen'); }
  constructor(app, opts) { super(app, opts); this.selectMade = true; this.mode = opts.mode || 'center'; this.name = { center: 'Centerpoint Arc', tangent: 'Tangent Arc', three: '3 Point Arc' }[this.mode]; this.icon = { center: 'centerArc', tangent: 'tangentArc', three: 'arc3pt' }[this.mode]; this.p = { construction: false }; this.reset(); }
  pm() { return { title: 'Arc', icon: this.icon, values: this.p, schema: () => [{ title: 'Arc Type', fields: [{ type: 'info', text: this.name }] }, { title: 'Options', fields: [{ type: 'check', key: 'construction', label: 'For construction' }] }] }; }
  reset() { this.pts = []; this.snaps = []; this.cur = null; this.tan = null; this.ccw = null; this.lift = false; this.sweep = 0; this.lastA = null; }
  /** The arc's direction follows the way the finger or Pencil actually went around the center, so going past halfway gives the long arc and going back through the start reverses it. */
  followSweep() { if (this.pts.length !== 2 || !this.cur) return; const c = this.pts[0]; if (v2.dist(this.cur, c) < 1e-9) return; if (this.lastA == null) this.lastA = v2.angle(v2.sub(this.pts[1], c)); const a = v2.angle(v2.sub(this.cur, c)); let d = a - this.lastA; while (d > Math.PI) d -= 2 * Math.PI; while (d < -Math.PI) d += 2 * Math.PI; this.lastA = a; this.sweep = Math.max(-2 * Math.PI, Math.min(2 * Math.PI, this.sweep + d)); if (Math.abs(this.sweep) > 0.02) this.ccw = this.sweep > 0; }
  arc() {
    const cur = this.cur; if (!cur) return null;
    if (this.mode === 'center') { if (this.pts.length < 2) return null; const c = this.pts[0], s = this.pts[1]; const r = v2.dist(c, s); const a0 = v2.angle(v2.sub(s, c)); const ae = v2.angle(v2.sub(cur, c)); // direction from motion
      if (this.ccw == null) { const cr = v2.cross(v2.sub(s, c), v2.sub(cur, c)); if (Math.abs(cr) > r * r * 0.02) this.ccw = cr > 0; }
      const e = v2.add(c, [r * Math.cos(ae), r * Math.sin(ae)]); return this.ccw === false ? { c, p1: e, p2: s, r } : { c, p1: s, p2: e, r }; }
    if (this.mode === 'three') { if (this.pts.length < 2) return null; const a = this.pts[0], b = this.pts[1]; const C = circleFrom3(a, cur, b); if (!C) return null; const ccw = v2.cross(v2.sub(b, a), v2.sub(cur, a)) < 0; return ccw ? { c: C.c, p1: a, p2: b, r: C.r } : { c: C.c, p1: b, p2: a, r: C.r }; }
    if (this.mode === 'tangent') { if (!this.pts.length || !this.tan) return null; const a = this.pts[0], t = this.tan; const ch = v2.sub(cur, a); const n = v2.perp(t); const denom = 2 * v2.dot(ch, n); if (Math.abs(denom) < 1e-9) return null; const r = v2.dot(ch, ch) / denom; const c = v2.add(a, v2.mul(n, r)); return r > 0 ? { c, p1: a, p2: cur, r: Math.abs(r) } : { c, p1: cur, p2: a, r: Math.abs(r) }; }
  }
  down(sx, sy) {
    if (this.liftPlaces && this.pts.length) { this.lift = true; this.downScreen = [sx, sy]; return; }
    const s = this.snap(sx, sy); if (!s) return;
    if (this.mode === 'tangent' && !this.pts.length) { // must start at an endpoint of a line/arc
      if (s.pt == null) { this.app.toast('Tangent arc must start at the end point of a line or arc'); return; }
      const sk = this.sk; const host = sk.users(s.pt).find((e) => sk.endpoints(e).includes(s.pt)); if (!host) { this.app.toast('Select an end point of a sketch entity'); return; }
      this.tan = v2.mul(sk.tangentAt(host, s.pt), -1); this.host = host.id;
    }
    this.downScreen = [sx, sy]; this.pts.push(s.q); this.snaps.push(s);
    const need = this.mode === 'tangent' ? 2 : 3; if (this.pts.length >= need) this.create(); this.app.redraw();
  }
  up(sx, sy) { if (this.liftPlaces && this.pts.length) { const s0 = this.downScreen || [sx, sy]; if (this.lift || Math.hypot(s0[0] - sx, s0[1] - sy) > 8) { this.lift = false; const s = this.snap(sx, sy, { from: this.pts[this.pts.length - 1] }); if (s) { this.cur = s.q; this.followSweep(); this.pts.push(s.q); this.snaps.push(s); if (this.pts.length >= 3) this.create(); } } return; }
    if (this.mode === 'three' && this.pts.length === 1) { const s0 = this.downScreen || [sx, sy]; if (Math.hypot(s0[0] - sx, s0[1] - sy) > 8) { const s = this.snap(sx, sy); this.pts.push(s.q); this.snaps.push(s); } } }
  move(sx, sy) { const s = this.snap(sx, sy, { from: this.pts[this.pts.length - 1] }); if (s) this.cur = s.q; if (this.liftPlaces) this.followSweep(); const A = this.arc(); if (A) this.app.status(`Radius: ${fmt(A.r)}  Angle: ${fmt(deg(ccwSweep(v2.angle(v2.sub(A.p1, A.c)), v2.angle(v2.sub(A.p2, A.c)))))}°`); this.app.redraw(); }
  draw(g) {
    super.draw(g); const P = (q) => scr(this.app.vp, this.app.edit, q); g.strokeStyle = '#1530ff'; g.lineWidth = 1.3;
    if (this.mode === 'center' && this.pts.length === 1 && this.cur) { const a = P(this.pts[0]), b = P(this.cur); g.setLineDash([4, 3]); g.beginPath(); g.moveTo(a[0], a[1]); g.lineTo(b[0], b[1]); g.stroke(); g.setLineDash([]); }
    if (this.mode === 'three' && this.pts.length === 1 && this.cur) { const a = P(this.pts[0]), b = P(this.cur); g.beginPath(); g.moveTo(a[0], a[1]); g.lineTo(b[0], b[1]); g.stroke(); }
    const A = this.arc(); if (!A) return; const a0 = v2.angle(v2.sub(A.p1, A.c)), sw = ccwSweep(a0, v2.angle(v2.sub(A.p2, A.c))); g.beginPath(); for (let i = 0; i <= 48; i++) { const a = a0 + (sw * i) / 48; const p = P([A.c[0] + A.r * Math.cos(a), A.c[1] + A.r * Math.sin(a)]); i ? g.lineTo(p[0], p[1]) : g.moveTo(p[0], p[1]); } g.stroke();
  }
  create() {
    const sk = this.sk; this.cur = this.pts[this.pts.length - 1]; if (this.mode === 'three') { this.cur = this.pts[2]; this.pts = this.pts.slice(0, 2); }
    const A = this.arc(); if (!A || A.r < 1e-6) { this.reset(); return; }
    const snapFor = (q) => this.snaps.find((s) => v2.dist(s.q, q) < 1e-9);
    const mk = (q) => { const s = snapFor(q); return s ? pointFromSnap(sk, { ...s, q }) : sk.addPoint(...q); };
    const c = this.mode === 'center' ? mk(A.c) : sk.addPoint(...A.c); const id = sk.addArc(c, mk(A.p1), mk(A.p2), { construction: this.p.construction });
    if (this.mode === 'tangent' && this.host) { const r = { id: sk.nextId++, type: 'tangent', refs: [this.host, id] }; sk.initSign(r); sk.rels.push(r); }
    const endQ = this.cur; const hostEnd = v2.dist(sk.xy(sk.get(id).p1), endQ) < v2.dist(sk.xy(sk.get(id).p2), endQ) ? sk.get(id).p1 : sk.get(id).p2;
    this.reset(); this.commit(this.name);
  }
}

// ---------- polygon ----------
export class PolygonTool extends Tool { get dragPlaces() { return !!this.c; }
  constructor(app) { super(app); this.selectMade = true; this.name = 'Polygon'; this.icon = 'polygon'; this.p = { sides: 6, inscribed: true, construction: false }; this.reset(); }
  pm() { return { title: 'Polygon', icon: 'polygon', values: this.p, schema: () => [{ title: 'Options', fields: [{ type: 'check', key: 'construction', label: 'For construction' }] }, { title: 'Parameters', fields: [{ type: 'int', key: 'sides', icon: 'polygon', min: 3, max: 40 }, { type: 'radio', key: 'mode', options: ['Inscribed circle', 'Circumscribed circle'], map: { 'Inscribed circle': true, 'Circumscribed circle': false }, bind: 'inscribed' }] }] }; }
  reset() { this.c = null; this.cur = null; this.hv = null; }
  verts(c, q) { const n = this.p.sides; const R0 = v2.dist(c, q); const a0 = v2.angle(v2.sub(q, c)); return Array.from({ length: n }, (_, i) => v2.add(c, [R0 * Math.cos(a0 + (i * TAU) / n), R0 * Math.sin(a0 + (i * TAU) / n)])) /* the cursor is always on a corner */; }
  /** Near vertical or horizontal from the centre, the corner goes exactly there and the placed polygon gets that relation. */
  aim(s) { this.hv = null; if (this.c) this.hv = aimHV(this.c, s, this.app); return s; }
  down(sx, sy) { const s = this.snap(sx, sy); if (!s) return; if (!this.c) { this.c = s.q; this.cs = s; return; } this.aim(s); this.create(s.q); }
  move(sx, sy) { const s = this.snap(sx, sy); if (s) this.cur = this.aim(s).q; this.app.redraw(); }
  draw(g) { super.draw(g); if (!this.c || !this.cur) return; const V = this.verts(this.c, this.cur).map((q) => scr(this.app.vp, this.app.edit, q)); g.strokeStyle = '#1530ff'; g.lineWidth = 1.3; g.beginPath(); V.forEach((p, i) => (i ? g.lineTo(p[0], p[1]) : g.moveTo(p[0], p[1]))); g.closePath(); g.stroke(); const C = scr(this.app.vp, this.app.edit, this.c); g.setLineDash([4, 3]); g.lineWidth = this.hv ? 1.6 : 1; g.strokeStyle = this.hv ? '#e07b00' : '#1530ff'; g.beginPath(); g.moveTo(C[0], C[1]); g.lineTo(V[0][0], V[0][1]); g.stroke(); g.setLineDash([]); }
  create(q) {
    const sk = this.sk; const V = this.verts(this.c, q); if (v2.dist(this.c, q) < 1e-6) return; const ids = V.map((p) => sk.addPoint(...p)); const L = ids.map((id, i) => sk.addLine(id, ids[(i + 1) % ids.length], { construction: this.p.construction }));
    const cp = pointFromSnap(sk, { ...this.cs, q: this.c }); const R = v2.dist(this.c, q) * (this.p.inscribed ? Math.cos(Math.PI / V.length) : 1); const circ = sk.addCircle(cp, R, { construction: true });
    sk.addRel('regular', [circ, ...L], { tangent: this.p.inscribed });
    const spoke = sk.addLine(cp, ids[0], { construction: true }); if (this.hv) sk.addRel(this.hv, [spoke]); /* the dashed line from the centre to the first corner stays in the sketch */
    this.reset(); this.commit('Polygon');
  }
}

// ---------- splines / curves ----------
export class SplineTool extends Tool {
  constructor(app, opts) { super(app, opts); this.style = !!opts.style; this.name = this.style ? 'Style Spline' : 'Spline'; this.icon = this.style ? 'styleSpline' : 'spline'; this.p = { construction: false }; this.reset(); }
  reset() { this.ids = []; this.ent = null; this.moving = null; }
  pm() { return { title: this.name, icon: this.icon, values: this.p, message: 'Click to add points. Double-click or press Esc to finish.', schema: () => [{ title: 'Options', fields: [{ type: 'check', key: 'construction', label: 'For construction' }] }] }; }
  down(sx, sy, ev) {
    const s = this.snap(sx, sy, { exclude: new Set(this.moving ? [this.moving] : []) }); if (!s) return; const sk = this.sk;
    if (!this.ent) { const a = pointFromSnap(sk, s); this.moving = sk.addPoint(...s.q); this.ids = [a, this.moving]; this.ent = this.style ? sk.addBSpline(this.ids.slice(), { construction: this.p.construction }) : sk.addSpline(this.ids.slice(), { construction: this.p.construction }); this.temp = [this.ent]; return; }
    // fix moving point; closing on first point closes the spline
    if (s.pt === this.ids[0] && this.ids.length > 3 && !this.style) { const e = sk.get(this.ent); e.pts = this.ids.slice(0, -1); sk.items.delete(this.moving); e.closed = true; this.finish(); return; }
    if (s.pt != null) { const e = sk.get(this.ent); e.pts[e.pts.length - 1] = s.pt; sk.items.delete(this.moving); this.ids[this.ids.length - 1] = s.pt; }
    this.moving = sk.addPoint(...s.q); this.ids.push(this.moving); sk.get(this.ent).pts = this.ids.slice();
  }
  move(sx, sy) { const s = this.snap(sx, sy, { exclude: new Set(this.moving ? [this.moving] : []) }); if (s && this.moving) this.sk.setXY(this.moving, s.q); this.app.redraw(); }
  dbl() { this.finish(); }
  finish() { const sk = this.sk; if (!this.ent) return; const e = sk.get(this.ent); if (!e.closed) { // drop trailing moving point (double click adds a duplicate)
      const pts = e.pts; while (pts.length > 2 && v2.dist(sk.xy(pts[pts.length - 1]), sk.xy(pts[pts.length - 2])) < this.app.vp.wpp() * 3) { const last = pts.pop(); if (!sk.users(last).length) sk.items.delete(last); } if (pts.length < 2) { sk.deleteItems([this.ent]); this.reset(); this.temp = []; return; } }
    this.temp = []; this.reset(); this.commit(this.name); }
  key(e) { if (e.key === 'Escape' && this.ent) { const sk = this.sk; const ent = sk.get(this.ent); ent.pts.pop(); sk.items.delete(this.moving); if (ent.pts.length < 2) sk.deleteItems([this.ent]); this.temp = []; this.reset(); this.commit(this.name); return true; } return super.key(e); }
}
export class EllipseTool extends Tool { get dragPlaces() { return this.pts.length > 0; }
  constructor(app, opts) { super(app, opts); this.selectMade = true; this.mode = opts.mode || 'full'; this.name = { full: 'Ellipse', partial: 'Partial Ellipse', parabola: 'Parabola', conic: 'Conic' }[this.mode]; this.icon = { full: 'ellipse', partial: 'partialEllipse', parabola: 'parabola', conic: 'conic' }[this.mode]; this.p = { construction: false, rho: 0.5 }; this.reset(); }
  pm() { return { title: this.name, icon: this.icon, values: this.p, schema: () => [{ title: 'Options', fields: [{ type: 'check', key: 'construction', label: 'For construction' }] }, ...(this.mode === 'conic' ? [{ title: 'Parameters', fields: [{ type: 'num', key: 'rho', unit: '', label: 'Rho:', min: 0.01, max: 0.99 }] }] : [])] }; }
  reset() { this.pts = []; this.cur = null; }
  need() { return this.mode === 'full' ? 3 : this.mode === 'partial' ? 4 : 3; }
  down(sx, sy) { const s = this.snap(sx, sy); if (!s) return; this.pts.push(s.q); if (this.pts.length >= this.need()) this.create(); this.app.redraw(); }
  move(sx, sy) { const s = this.snap(sx, sy); if (s) this.cur = s.q; this.app.redraw(); }
  shape(P) { const cur = this.cur; const out = [];
    if (this.mode === 'full' || this.mode === 'partial') { const c = P[0], pa = P[1] || cur; const a = v2.dist(c, pa), rot = v2.angle(v2.sub(pa, c)); const q = P[2] || cur; const l = v2.rot(v2.sub(q, c), -rot); const b = P[1] ? Math.max(1e-6, Math.abs(l[1]) / Math.sqrt(Math.max(1e-9, 1 - Math.min(0.999, (l[0] / a) ** 2)))) : a; let t0 = 0, sw = TAU; if (this.mode === 'partial' && P.length >= 3) { const E = { c, a, b, rot }; const pr = (p) => { const L = v2.rot(v2.sub(p, c), -rot); return Math.atan2(L[1] / b, L[0] / a); }; t0 = pr(P[2]); sw = ccwSweep(t0, pr(P[3] || cur)); } for (let i = 0; i <= 64; i++) { const t = t0 + (sw * i) / 64; out.push(v2.add(c, v2.rot([a * Math.cos(t), b * Math.sin(t)], rot))); } return { out, c, pa, b, t0, sw, a, rot }; }
    const a = P[0], c = P[1] || cur, m = P[2] || cur; const w = this.mode === 'parabola' ? 1 : this.p.rho / (1 - this.p.rho); for (let i = 0; i <= 40; i++) { const t = i / 40, u = 1 - t; const k0 = u * u, k1 = 2 * u * t * w, k2 = t * t, d = k0 + k1 + k2; out.push([(k0 * a[0] + k1 * m[0] + k2 * c[0]) / d, (k0 * a[1] + k1 * m[1] + k2 * c[1]) / d]); } return { out };
  }
  draw(g) { super.draw(g); if (!this.pts.length || !this.cur) return; const S = this.shape(this.pts).out.map((q) => scr(this.app.vp, this.app.edit, q)); g.strokeStyle = '#1530ff'; g.lineWidth = 1.3; g.beginPath(); S.forEach((p, i) => (i ? g.lineTo(p[0], p[1]) : g.moveTo(p[0], p[1]))); g.stroke(); }
  create() {
    const sk = this.sk; this.cur = this.pts[this.pts.length - 1]; const P = this.pts; const o = { construction: this.p.construction };
    if (this.mode === 'full' || this.mode === 'partial') { const S = this.shape(this.mode === 'full' ? P : P); const c = sk.addPoint(...S.c), pa = sk.addPoint(...S.pa);
      if (this.mode === 'full') sk.addEllipse(c, pa, S.b, o); else { const E = { c: S.c, a: S.a, b: S.b, rot: S.rot }; const pt = (t) => v2.add(E.c, v2.rot([E.a * Math.cos(t), E.b * Math.sin(t)], E.rot)); sk.addEllArc(c, pa, S.b, sk.addPoint(...pt(S.t0)), sk.addPoint(...pt(S.t0 + S.sw)), o); } }
    else sk.addConic(sk.addPoint(...P[0]), sk.addPoint(...P[2]), sk.addPoint(...P[1]), this.mode === 'parabola' ? 0.5 : this.p.rho, o);
    this.reset(); this.commit(this.name);
  }
}

// ---------- point / text ----------
/** Paste: the copy follows the cursor (or finger) and a click or tap puts it there. */
export class PasteTool extends Tool {
  constructor(app, clip) { super(app); this.name = 'Paste'; this.icon = 'paste'; this.clip = clip; this.cur = null; const tmp = new Sketch(); pasteClip(tmp, clip, clip.at); this.shape = tmp.entities().map((e) => (e.type === 'text' ? (e.loops || []).map((l) => l.map((q) => v2.add(tmp.xy(e.p), q))) : [tmp.sample(e, 0.5)])).flat(); }
  move(sx, sy) { this.cur = this.app.mouseToSketch(sx, sy); this.app.redraw(); }
  down(sx, sy) { const q = this.app.mouseToSketch(sx, sy); if (!q) return; const A = this.app; A.setTool(null); A.placeClip(this.clip, q); }
  draw(g) { if (!this.cur) return; const d = v2.sub(this.cur, this.clip.at || [0, 0]); g.save(); g.strokeStyle = '#1530ff'; g.lineWidth = 1.3; g.setLineDash([6, 3]); for (const s of this.shape) { g.beginPath(); s.forEach((q, i) => { const p = scr(this.app.vp, this.app.edit, v2.add(q, d)); i ? g.lineTo(p[0], p[1]) : g.moveTo(p[0], p[1]); }); g.stroke(); } g.restore(); }
}
export class PointTool extends Tool { constructor(app) { super(app); this.name = 'Point'; this.icon = 'point'; } down(sx, sy) { const s = this.snap(sx, sy); if (!s) return; const sk = this.sk; const id = pointFromSnap(sk, s, { forceNew: true, standalone: true }); sk.get(id).standalone = true; this.commit('Point'); } move(sx, sy) { this.snap(sx, sy); this.app.redraw(); } }
/** Mirror (it then runs to the left of its start point) and turn outlines about the start point; angles count anticlockwise. */
export function turnText(loops, o = {}) { const a = rad(o.angle || 0), c = Math.cos(a), s = Math.sin(a), m = o.mirror ? -1 : 1; if (m === 1 && !o.angle) return loops; const out = loops.map((l) => l.map(([x, y]) => [m * x * c - y * s, m * x * s + y * c])); return m === -1 ? out.map((l) => l.reverse()) : out; }
/** Outlines for text settings: { text, h, font, bold, italic, mirror, angle }. onLoaded runs if the font had to load first. */
export function textOutlines(P, onLoaded) { const fonts = fontsReady(P.font || DEFAULT_FONT, P.bold, onLoaded, P.italic); return turnText(fonts?.length ? outlineText(fonts, P.text, P.h, P) : textLoops(P.text, P.h, P), P); }
export { FONT_LIST, hasFont };
/** The font box of the Sketch Text panels: its names are read at each drawing, so a font just imported is there. */
export const fontField = (p) => ({ type: 'combo', key: 'font', get options() { return fontNames(p.font); }, label: 'Font' });
/** Import Font and Remove Font, under the text's own settings. */
export const fontGroup = (app) => ({ title: 'My Fonts', fields: [
  { type: 'info', text: (q) => `The font ${String(q.font).replace(/[&<>]/g, '')} is not on this device. The letters stay as they are until you import it or choose another font.`, when: (q) => !hasFont(q.font) },
  { type: 'button', label: 'Import Font...', action: (q, pm) => app.importFont(pm) },
  { type: 'button', label: 'Remove Font...', when: (q) => ownFonts().includes(q.font), action: (q, pm) => app.removeFont(pm) } ] });
/** Says which typed letters the font does not have (they would come out empty or as boxes). */
export function sayMissing(app, P) { const fonts = fontsReady(P.font || DEFAULT_FONT, P.bold, null, P.italic); const L = Array.isArray(fonts) && fonts.length ? missingLetters(fonts, P.text) : []; const k = P.font + L.join(''); if (L.length && app._saidMissing !== k) app.toast(`The font ${P.font || DEFAULT_FONT} has no letter for: ${L.slice(0, 12).join(' ')}`); app._saidMissing = L.length ? k : null; }
export class TextTool extends Tool {
  constructor(app) { super(app); this.name = 'Sketch Text'; this.icon = 'text'; this.p = { text: '', h: 5, bold: false, italic: false, font: app.lastTextFont && hasFont(app.lastTextFont) ? app.lastTextFont : DEFAULT_FONT, mirror: false, angle: 0 }; this.cur = null; this.outlines(); }
  /** The letters' outlines: from the chosen font once its files have loaded, and until then a traced stand-in. */
  outlines() { this.app.lastTextFont = this.p.font; return textOutlines(this.p, () => { this.loopKey = null; this.app.redraw(); }); }
  pm() { return { title: 'Sketch Text', icon: 'text', focusText: true, values: this.p, message: 'Type the text. It shows on the sketch plane: tap or click where you want it, or drag it there and let go.', schema: () => [{ title: 'Text', fields: [{ type: 'text', key: 'text', multiline: true, placeholder: 'Type here' }, fontField(this.p), { type: 'check', key: 'bold', label: 'Bold' }, { type: 'check', key: 'italic', label: 'Italic' }, { type: 'check', key: 'mirror', label: 'Mirror right to left' }, { type: 'num', key: 'h', unit: 'mm', icon: 'text', min: 0.01, label: 'Height:' }, { type: 'num', key: 'angle', unit: 'deg', label: 'Angle:' }] }, fontGroup(this.app)] }; }
  /** The press only moves the preview; the text goes down when it is released, so a finger or Pencil can drag it into place first. */
  down(sx, sy) { const s = this.snap(sx, sy); if (s) { this.cur = s.q; this.lastSnap = s; } this.pressed = true; this.app.redraw(); }
  move(sx, sy) { const s = this.snap(sx, sy); if (s) { this.cur = s.q; this.lastSnap = s; } this.app.redraw(); }
  up(sx, sy) { if (!this.pressed) return; this.pressed = false; const s = this.snap(sx, sy); if (!s) return; if (!this.p.text.trim()) { this.app.toast('Type the text first'); return; } const sk = this.sk; this.place(s.q, s); }
  place(q, s) { const sk = this.sk; const o = { bold: this.p.bold, italic: this.p.italic, font: this.p.font, mirror: this.p.mirror, angle: this.p.angle }; sk.addText(s ? pointFromSnap(sk, s) : sk.addPoint(...q), this.p.text, this.p.h, { ...o, loops: this.outlines() }); /* its start stays attached to the point or line it snapped to */ sayMissing(this.app, this.p); this.commit('Text'); this.p.text = ''; this.app.pm.render(); this.app.redraw(); } // placed: the preview must not linger on top of it
  /** The green check with text still typed: it goes where the preview shows it, rather than being lost. */
  finish() { const q = this.spot(); if (q && this.p.text.trim()) this.place(q, this.cur ? this.lastSnap : null); }
  /** Where the preview sits before the pointer has been anywhere: the upper part of the view, clear of the on-screen keyboard. */
  spot() { return this.cur || this.app.mouseToSketch(this.app.vp.w / 2, this.app.vp.h * 0.35); }
  draw(g) { super.draw(g); const q = this.spot(); if (!q || !this.p.text) return; const k = JSON.stringify([this.p.text, this.p.h, this.p.bold, this.p.italic, this.p.font, this.p.mirror, this.p.angle]); if (this.loopKey !== k) { this.loopKey = k; this.loops = this.outlines(); } const S = this.app.edit; g.save(); g.beginPath(); for (const l of this.loops) { l.forEach((a, i) => { const p = scr(this.app.vp, S, [q[0] + a[0], q[1] + a[1]]); if (i) g.lineTo(p[0], p[1]); else g.moveTo(p[0], p[1]); }); g.closePath(); } g.fillStyle = 'rgba(21, 48, 255, .45)'; g.fill('evenodd'); g.strokeStyle = '#1530ff'; g.lineWidth = 1; g.stroke(); const p = scr(this.app.vp, S, q); g.strokeStyle = '#e07b00'; g.beginPath(); g.moveTo(p[0] - 5, p[1]); g.lineTo(p[0] + 5, p[1]); g.moveTo(p[0], p[1] - 5); g.lineTo(p[0], p[1] + 5); g.stroke(); g.restore(); }
}

// ---------- trim / extend / split ----------
export class TrimTool extends Tool {
  constructor(app) { super(app); this.name = 'Trim'; this.icon = 'trim'; this.p = { mode: 'Power trim' }; this.path = null; this.first = null; }
  pm() { return { title: 'Trim', icon: 'trim', values: this.p, message: (p) => ({ 'Power trim': 'Click and drag the pointer across the sketch entities to trim them.', Corner: 'Select two entities to extend or trim until they meet at a virtual corner.', 'Trim away inside': 'Select two bounding entities, then the entities to trim inside them.', 'Trim away outside': 'Select two bounding entities, then the entities to trim outside them.', 'Trim to closest': 'Click an entity segment to trim it to the closest intersection.' })[p.mode], schema: () => [{ title: 'Options', fields: [{ type: 'radio', key: 'mode', options: ['Power trim', 'Corner', 'Trim away inside', 'Trim away outside', 'Trim to closest'] }, { type: 'check', key: 'keepTrimmed', label: 'Keep trimmed entities as construction geometry' }, { type: 'check', key: 'ignoreConstr', label: 'Ignore trimming of construction geometry' }] }] }; }
  hit(sx, sy) { return hitSketch(this.app.vp, this.app.edit, sx, sy, { tol: 7 }); }
  apply(eid, q) { const sk = this.sk; const e = sk.get(eid); if (!e || e.type === 'text') return; if (this.p.ignoreConstr && e.construction) return; const before = new Set(sk.entities().map((x) => x.id)); const a = this.app.mouseToSketch(0, 0), b = this.app.mouseToSketch(10, 0); const near = a && b ? (v2.dist(a, b) / 10) * 3 * (this.app.vp.tolScale || 1) : 0; /* about 3 px */ const r0 = sk.rels.length; trimAt(sk, eid, q, { keep: this.p.keepTrimmed, near }); for (const r of sk.rels.slice(r0)) for (const id of r.refs) if (sk.get(id)) (this.recent ||= new Set()).add(id); /* the relations the trim added show while Trim is on */ if (this.done) for (const x of sk.entities()) if (!before.has(x.id)) this.done.add(x.id); } // a drag must not trim the piece it just kept
  down(sx, sy) {
    const h = this.hit(sx, sy); const q = this.app.mouseToSketch(sx, sy);
    if (this.p.mode === 'Power trim') { this.path = [[sx, sy]]; this.done = new Set(); if (h && h.kind === 'ent') { this.apply(h.id, q); this.done.add(h.id); this.app.redraw(); } return; }
    if (!h || h.kind !== 'ent') return;
    if (this.p.mode === 'Trim to closest') { this.apply(h.id, q); this.commit('Trim'); return; }
    if (this.p.mode === 'Corner') { if (!this.first) { this.first = { id: h.id, q }; this.app.selectSketchItems([h.id]); return; } this.corner(this.first, { id: h.id, q }); this.first = null; this.app.selectSketchItems([]); this.commit('Trim'); return; }
    // inside/outside: first two picks are bounds, then trims
    if (!this.bounds || this.bounds.length < 2) { (this.bounds = this.bounds || []).push(h.id); this.app.selectSketchItems(this.bounds); return; }
    this.trimBounded(h.id); this.commit('Trim');
  }
  corner(A, B) { const sk = this.sk; const a = sk.get(A.id), b = sk.get(B.id); if (a.type !== 'line' || b.type !== 'line') { this.app.toast('Corner trim works on lines'); return; } const x = segSeg(sk.xy(a.p1), sk.xy(a.p2), sk.xy(b.p1), sk.xy(b.p2), true); if (!x) return; for (const [e, q] of [[a, A.q], [b, B.q]]) { const k = v2.dist(q, sk.xy(e.p1)) > v2.dist(q, sk.xy(e.p2)) ? 'p1' : 'p2'; // keep the side clicked
      const keep = k === 'p1' ? 'p2' : 'p1'; const kk = v2.dist(sk.xy(e[keep]), x.p) < v2.dist(sk.xy(e[k]), x.p) ? keep : k; sk.setXY(e[kk === keep ? k : k], x.p); } const pa = v2.dist(sk.xy(a.p1), x.p) < 1e-9 ? a.p1 : a.p2, pb = v2.dist(sk.xy(b.p1), x.p) < 1e-9 ? b.p1 : b.p2; sk.mergePoints(pa, pb); }
  trimBounded(eid) { const sk = this.sk; const e = sk.get(eid); if (e.type !== 'line') return; const xs = this.bounds.flatMap((b) => { const o = sk.get(b); return o ? intersections(sk, e).filter((x) => x.other === b) : []; }).sort((a, b) => a.t - b.t); if (xs.length < 2) return; const [lo, hi] = [xs[0], xs[xs.length - 1]];
    if (this.p.mode === 'Trim away inside') trimAt(sk, eid, v2.lerp(lo.p, hi.p, 0.5), { keep: this.p.keepTrimmed }); else { const A = sk.xy(e.p1), B = sk.xy(e.p2); dropExtentRels(sk, e); const keepEnd = (a, b) => { if (this.p.keepTrimmed) sk.addLine(sk.addPoint(...a), sk.addPoint(...b), { construction: true }); }; if (lo.t > 1e-9) { keepEnd(A, lo.p); sk.setXY(e.p1, lo.p); } if (hi.t < 1 - 1e-9) { keepEnd(hi.p, B); sk.setXY(e.p2, hi.p); } } }
  /** Power trim: trims what the pointer's path crossed since its last position. */
  sweep(sx, sy) { const prev = this.path[this.path.length - 1]; if (prev[0] === sx && prev[1] === sy) return; this.path.push([sx, sy]); // entities crossed by the segment prev→cur
    const sk = this.sk; for (const e of sk.entities()) { if (e.type === 'text' || this.done.has(e.id)) continue; const s = sk.sample(e).map((q) => scr(this.app.vp, this.app.edit, q)); for (let i = 1; i < s.length; i++) { const x = segSeg(prev, [sx, sy], s[i - 1], s[i]); if (x) { const qs = this.app.mouseToSketch(...x.p); this.apply(e.id, qs); this.done.add(e.id); break; } } } }
  move(sx, sy, ev) {
    if (this.path && ev.buttons & 1) { this.sweep(sx, sy); this.app.redraw(); return; }
    this.hover = this.hit(sx, sy); this.app.hoverSketch(this.hover?.kind === 'ent' ? this.hover.id : null); }
  up(sx, sy) { if (this.path) { if (sx != null) this.sweep(sx, sy); /* a fast drag can go from press to release with few or no moves between: its last stretch counts too */ this.path = null; if (this.done.size) this.commit('Trim'); this.done = null; } }
  draw(g) { if (this.path) { g.strokeStyle = '#c0c0c0'; g.lineWidth = 1.5; g.beginPath(); this.path.forEach((p, i) => (i ? g.lineTo(p[0], p[1]) : g.moveTo(p[0], p[1]))); g.stroke(); } }
}
export class ExtendTool extends Tool { constructor(app) { super(app); this.name = 'Extend'; this.icon = 'extend'; } down(sx, sy) { const h = hitSketch(this.app.vp, this.app.edit, sx, sy, { tol: 7 }); if (!h || h.kind !== 'ent') return; if (extendAt(this.sk, h.id, this.app.mouseToSketch(sx, sy))) this.commit('Extend'); else this.app.toast('No entity to extend to'); } move(sx, sy) { const h = hitSketch(this.app.vp, this.app.edit, sx, sy, { tol: 7 }); this.app.hoverSketch(h?.kind === 'ent' ? h.id : null); } }
export class SplitTool extends Tool { constructor(app) { super(app); this.name = 'Split Entities'; this.icon = 'split'; } down(sx, sy) { const h = hitSketch(this.app.vp, this.app.edit, sx, sy, { tol: 7 }); if (!h || h.kind !== 'ent') return; const q = this.app.mouseToSketch(sx, sy); if (splitAt(this.sk, h.id, q) != null) this.commit('Split Entities'); } move(sx, sy) { const h = hitSketch(this.app.vp, this.app.edit, sx, sy, { tol: 7 }); this.app.hoverSketch(h?.kind === 'ent' ? h.id : null); } }

// ---------- dimensions ----------
export class DimTool extends Tool {
  constructor(app, opts) { super(app, opts); this.kind = opts.kind || 'smart'; this.name = { smart: 'Smart Dimension', h: 'Horizontal Dimension', v: 'Vertical Dimension', baseline: 'Baseline Dimension', ordinate: 'Ordinate Dimension', chamfer: 'Chamfer Dimension', path: 'Path Length Dimension' }[this.kind]; this.icon = { smart: 'smartDim', h: 'horizDim', v: 'vertDim', baseline: 'baselineDim', ordinate: 'ordinateDim', chamfer: 'chamferDim', path: 'pathLength' }[this.kind]; this.picks = []; this.pending = null; this.base = null;
    if (this.kind === 'path') { /* its own PropertyManager: the length so far, and OK places it */
      this.p = {}; this.pm = () => ({ title: 'Path Length Dimension', icon: 'pathLength', values: this.p, message: 'Pick each line, arc and circle of the path, in any order (picked again, it leaves the path). A circle counts only the arc the path wraps round. Click an empty spot, or OK, to place the length.', schema: () => [{ title: 'Path', fields: [{ type: 'custom', render: () => this.pathInfo() }] }] });
      this.finish = () => { if (this.pending) { this.pending.pos = null; this.place(); } }; /* OK: the length goes beside the path, not where the pointer last was (over the panel) */
    }
  }
  /** The Path Length panel's figures: how many entities, and the length they make. */
  pathInfo() {
    const box = document.createElement('div'); box.className = 'pm-info'; const n = this.picks.length; const d = this.pending;
    box.innerHTML = n && d ? `Entities: <b>${n}</b><br>Length: <b style="font-size:15px">${fmt(this.sk.measure(d))} mm</b>` : 'Nothing picked yet.'; return box;
  }
  pathChanged() { if (this.kind === 'path' && this.app.tool === this && this.app.pm.open) this.app.pm.render(); }
  hit(sx, sy) { return hitSketch(this.app.vp, this.app.edit, sx, sy, { tol: 7, allowOrigin: true }); }
  /** Where the number goes while it follows the cursor: 30 pixels below it. */
  numAt(sx, sy) { return this.app.mouseToSketch(sx, sy + 30) || this.app.mouseToSketch(sx, sy); }
  /** A model edge under the cursor, when no sketch item is: it can be dimensioned to, like in SOLIDWORKS. */
  modelEdge(sx, sy) { return ['smart', 'h', 'v'].includes(this.kind) && !this.hit(sx, sy) ? this.app.vp.pickEdge(sx, sy) : null; }
  /** Brings a model edge into the sketch as an edge reference (never drawn as a line of its own), and returns it to dimension to. */
  takeEdge(pe) {
    const sk = this.sk; const snap = JSON.stringify(sk.toJSON()); const id = this.app.edgeIntoSketch(pe); if (id == null) return null; /* the edge under the cursor, reused if the sketch already refers to it; an edge seen end-on has no length in the sketch */ delete sk.get(id).edgePick; const ids = [id];
    this.app.skUndo.push(snap); this.app.skRedo = []; this.app.hoverRef(null);
    return { kind: 'ent', id: ids[0] };
  }
  move(sx, sy) {
    const q = this.app.mouseToSketch(sx, sy); if (!q) return;
    if (this.press) { if (Math.hypot(sx - this.press.sx, sy - this.press.sy) > ((this.app.vp.tolScale || 1) > 1 ? 14 : 5)) this.press.moved = true; /* a finger or Pencil tap wanders a little: that is still a tap */ if (this.press.moved && this.app.skDragStart) { this.app.dragSketch(sx, sy); this.app.redraw(); } return; } // a drag moves the point, as it does with no tool on
    if (this.dimDrag) { const D = this.dimDrag; if (Math.hypot(sx - D.x, sy - D.y) > 6) D.moved = true; if (D.moved) { D.dim.pos = q; this.app.redraw(); } return; } if (this.pending) { this.pending.pos = this.numAt(sx, sy); this.chooseType(this.pending, this.pending.pos); const h2 = this.picks.length === 1 ? this.hit(sx, sy) : null; this.app.hoverSketch(h2 && h2.kind !== 'dim' ? h2.id : null); this.app.redraw(); return; }
    const h = this.hit(sx, sy); this.app.hoverSketch(h ? h.id : null);
    const pe = !h && (!this.pending || this.picks.length === 1) ? this.modelEdge(sx, sy) : null; this.app.hoverRef(pe ? { t: 'edge', f: pe.edge.faces, p: pe.point.toArray() } : null);
  }
  allowLongPress(sx, sy) { return this.hit(sx, sy)?.kind === 'dim' && !this.pending; } // the menu with Delete
  up(sx, sy) {
    if (this.pressEnt) { const E = this.pressEnt; this.pressEnt = null; if (this.pending && Math.hypot(sx - E.sx, sy - E.sy) > ((this.app.vp.tolScale || 1) > 1 ? 14 : 5)) { const q = this.numAt(sx, sy); if (q) { this.pending.pos = q; this.chooseType(this.pending, q); } this.place(); } return; }
    if (this.press) { const P = this.press; this.press = null; const S = this.app.skDragStart; this.app.skDragStart = null; if (P.moved) { if (S?.moved) { this.app.skUndo.push(JSON.stringify(S.snap)); this.app.skRedo = []; this.app.afterSketchEdit(); } return; } this.pick(P.h, P.q); return; }
    const D = this.dimDrag; this.dimDrag = null; if (!D) return; if (D.moved) { this.app.skUndo.push(D.snap); this.app.skRedo = []; this.app.afterSketchEdit(); } else this.app.dimClick(D.dim.id, sx, sy); }
  chooseType(d, q) { // smart: aligned vs horizontal vs vertical by cursor placement
    if (this.kind !== 'smart' || !d.smartLin) return; const sk = this.sk; const [A, B] = d.smartLin.map((pid) => sk.xy(pid)); const minX = Math.min(A[0], B[0]), maxX = Math.max(A[0], B[0]), minY = Math.min(A[1], B[1]), maxY = Math.max(A[1], B[1]);
    const dx = maxX - minX, dy = maxY - minY; let t = 'aligned';
    if (dx > 1e-6 && dy > 1e-6) { if (q[0] > minX && q[0] < maxX && (q[1] > maxY || q[1] < minY)) t = 'h'; else if (q[1] > minY && q[1] < maxY && (q[0] > maxX || q[0] < minX)) t = 'v'; }
    if (t === 'h') { d.type = 'hdist'; d.refs = d.smartLin.slice(); } else if (t === 'v') { d.type = 'vdist'; d.refs = d.smartLin.slice(); } else { d.type = d.alignedType; d.refs = d.alignedRefs.slice(); }
    sk.initSign(d); d.value = sk.measure(d);
  }
  down(sx, sy) {
    const sk = this.sk; const q = this.app.mouseToSketch(sx, sy);
    if (this.pending && this.kind === 'path') { // Path Length: each line, arc or circle picked joins the path (picked again, it leaves); an empty spot places the dimension
      const o = this.hit(sx, sy);
      if (o && o.kind === 'ent') { const d = this.pending; const i = this.picks.indexOf(o.id); if (i >= 0) this.picks.splice(i, 1); else this.picks.push(o.id); this.app.selectSketchItems(this.picks.slice());
        if (!this.picks.length) { sk.dims = sk.dims.filter((x) => x !== d); this.pending = null; } else { d.refs = this.picks.slice(); d.value = sk.measure(d); } this.pathChanged(); this.app.redraw(); return; }
    }
    if (this.pending) {
      // a second line, point or curve instead of an empty spot: the dimension is between the two; the next press places it
      let o = this.picks.length === 1 && ['smart', 'h', 'v'].includes(this.kind) ? this.hit(sx, sy) : null; if (!o && this.picks.length === 1) { const pe = this.modelEdge(sx, sy); if (pe) o = this.takeEdge(pe); }
      if (o && (o.kind === 'point' || o.kind === 'ent') && o.id !== this.picks[0]) { const prev = this.pending; sk.dims.pop(); this.pending = null; this.picks.push(o.id); const d = this.build(); if (d) { this.pending = d; d.pos = this.numAt(sx, sy) || prev.pos; this.chooseType(d, d.pos); sk.dims.push(d); d.preview = true; this.pressEnt = { sx, sy }; this.app.selectSketchItems(this.picks.slice()); this.app.redraw(); return; } this.picks.pop(); this.pending = prev; sk.dims.push(prev); }
      const qn = this.numAt(sx, sy); if (qn) { this.pending.pos = qn; this.chooseType(this.pending, qn); } this.place(); return;
    }
    let h = this.hit(sx, sy); if (!h) { const pe = this.modelEdge(sx, sy); if (pe) h = this.takeEdge(pe); }
    if (h && h.kind === 'dim') { const dim = sk.dims.find((x) => x.id === h.id); if (dim) this.dimDrag = { dim, x: sx, y: sy, moved: false, snap: JSON.stringify(sk.toJSON()) }; return; } this.app.skSelDims = new Set(); // a tap selects it, a drag moves it; a press elsewhere lets it go
    if (!h || (h.kind !== 'point' && h.kind !== 'ent')) return;
    if (h.kind === 'ent') { this.pressEnt = { sx, sy }; this.pick(h, q); return; } // a line or curve is only ever picked here: a drag from it pulls the dimension out, it must not reshape it
    this.press = { h, q, sx, sy, moved: false }; const it = sk.get(h.id); if (it && !(it.type === 'point' && it.isOrigin)) this.app.skDragStart = { id: h.id, q0: q, P0: sk.P.slice(), snap: sk.toJSON() };
  }
  /** A press that did not become a drag: this item is part of the dimension. */
  pick(h, q) {
    const sk = this.sk; this.picks.push(h.id); this.app.selectSketchItems(this.picks.slice());
    const d = this.build(); if (d) { this.pending = d; d.pos = q; this.chooseType(d, q); sk.dims.push(d); d.preview = true; this.pathChanged(); }
    this.app.redraw();
  }
  build() {
    const sk = this.sk; const items = this.picks.map((id) => sk.get(id)); const [a, b] = items; const nid = () => sk.nextId++; const mk = (type, refs, extra = {}) => { const d = { id: nid(), type, refs, value: 0, driven: false, ...extra }; sk.initSign(d); d.value = sk.measure(d); return d; };
    if (this.kind === 'path') { if (items.every((e) => e.type !== 'point')) return mk('pathLength', this.picks.slice(), { driven: true }); return null; }
    if (this.kind === 'baseline' || this.kind === 'ordinate') { if (!this.base) { this.base = this.picks[0]; this.picks = []; this.app.toast('Select the next entity to dimension from the base'); return null; } const pid = items[0].type === 'point' ? items[0].id : items[0].p1; const base = sk.get(this.base).type === 'point' ? this.base : sk.get(this.base).p1; this.picks = []; return mk(this.kind === 'ordinate' ? (this.ordAxis || 'hdist') : 'distance', [base, pid]); }
    if (items.length === 1) {
      if (a.type === 'line') { if (this.kind === 'h') return mk('hdist', [a.p1, a.p2]); if (this.kind === 'v') return mk('vdist', [a.p1, a.p2]); if (this.kind === 'chamfer') return null; const d = mk('length', [a.id]); d.smartLin = [a.p1, a.p2]; d.alignedType = 'length'; d.alignedRefs = [a.id]; return d; }
      if (a.type === 'circle') return mk('diameter', [a.id]); if (a.type === 'arc') return mk('radius', [a.id]);
      if (a.type === 'ellipse' || a.type === 'ellarc') return mk('axisLen', [a.id], { which: 'major' });
      return null;
    }
    if (items.length === 2) {
      const P = (e) => (e.type === 'point' ? e.id : e.type === 'circle' || e.type === 'arc' || e.type === 'ellipse' ? e.c : null);
      if (a.type === 'line' && b.type === 'line') { if (this.kind === 'h' || this.kind === 'v') return mk(this.kind === 'h' ? 'hdist' : 'vdist', [a.p1, b.p1]); const d1 = v2.norm(v2.sub(sk.xy(a.p2), sk.xy(a.p1))), d2 = v2.norm(v2.sub(sk.xy(b.p2), sk.xy(b.p1))); if (Math.abs(v2.cross(d1, d2)) < 0.01) return mk('distance', [a.id, b.id]); /* within about half a degree: a hand-drawn pair meant to be parallel */ return mk('angle', [a.id, b.id]); }
      if ((a.type === 'line') !== (b.type === 'line')) { const L = a.type === 'line' ? a : b, O = a.type === 'line' ? b : a; const pid = P(O); if (pid == null) return null; if (this.kind === 'h') return mk('hdist', [L.p1, pid]); if (this.kind === 'v') return mk('vdist', [L.p1, pid]); return mk('distance', [L.id, pid]); }
      const pa = P(a), pb = P(b); if (pa == null || pb == null) return null;
      if (this.kind === 'h') return mk('hdist', [pa, pb]); if (this.kind === 'v') return mk('vdist', [pa, pb]);
      const d = mk('distance', [pa, pb]); d.smartLin = [pa, pb]; d.alignedType = 'distance'; d.alignedRefs = [pa, pb]; return d;
    }
    this.picks = []; return null;
  }
  place() {
    const sk = this.sk; const d = this.pending; this.pending = null; sk.dims.pop(); delete d.preview; delete d.smartLin; delete d.alignedType; delete d.alignedRefs; this.picks = []; this.app.selectSketchItems([]);
    if (d.driven) { sk.dims.push(d); this.commit(this.name); this.pathChanged(); return; }
    const r = sk.tryAdd(d, true);
    if (r.ok) { if (d.type === 'distance' && d.refs.every((id) => sk.get(id)?.type === 'line')) sk.tryAdd({ id: sk.nextId++, type: 'parallel', refs: d.refs.slice() }, false); /* a distance between two lines only means something if they stay parallel; lines that already are refuse it as redundant */ this.commit(this.name); if (this.app.opts.inputDimValue) this.app.editDimension(d.id, true); return; }
    if (r.redundant) { this.app.askDriven().then((makeDriven) => { if (makeDriven) { d.driven = true; sk.dims.push(d); sk.updateDriven(); this.commit(this.name); } else { d.bad = true; sk.dims.push(d); sk.solveOk = false; sk.analyzeStatus(); sk.status = 'Over Defined'; this.commit(this.name); } }); return; }
    this.app.toast('The dimension conflicts with existing constraints'); this.app.redraw();
  }
  cancel() { this.app.hoverRef(null); if (this.pending) { this.sk.dims.pop(); this.pending = null; } this.picks = []; this.base = null; this.app.selectSketchItems([]); this.pathChanged?.(); this.app.redraw(); }
  key(e) { if (e.key === 'Escape') { const had = this.pending || this.picks.length; this.cancel(); return !!had; } return false; }
  draw() {}
}

// ---------- 3D sketch ----------
export class Sketch3DLineTool {
  constructor(app) { this.app = app; this.name = '3D Line'; this.icon = 'line'; this.planeIdx = 0; this.start = null; this.cur = null; }
  planeFrame() { const fr = [this.app.ctx.planes.get('front'), this.app.ctx.planes.get('top'), this.app.ctx.planes.get('right')][this.planeIdx].frame.clone(); if (this.start) fr.o = this.start.clone(); return fr; }
  hit3(sx, sy) { const v = this.app.vp.pickVertex(sx, sy); if (v) return v.point; const fr = this.planeFrame(); return fr.intersectRay(this.app.vp.ray(sx, sy).ray); }
  near(sx, sy) { for (const s of this.app.edit3d.segs) for (const p of s) { const v = new (this.app.THREE.Vector3)(...p); const q = this.app.vp.project(v); if (Math.hypot(q[0] - sx, q[1] - sy) < 8) return v; } return null; }
  down(sx, sy) { const p = this.near(sx, sy) || this.hit3(sx, sy); if (!p) return; if (!this.start) { this.start = p; return; } if (p.distanceTo(this.start) < 1e-6) return; { const a = this.start, same = (x, y) => new (this.app.THREE.Vector3)(...x).distanceTo(y) < 1e-6; if (this.app.edit3d.segs.some((g) => (same(g[0], a) && same(g[1], p)) || (same(g[0], p) && same(g[1], a)))) { this.app.toast('That line is already in the sketch'); this.start = p; return; } } /* no duplicate lines (3D Sketch test) */ this.app.edit3d.segs.push([this.start.toArray(), p.toArray()]); this.start = p; this.app.sketch3dChanged(); }
  move(sx, sy) { this.cur = this.near(sx, sy) || this.hit3(sx, sy); this.app.redraw(); }
  key(e) { if (e.key === 'Tab') { e.preventDefault(); this.planeIdx = (this.planeIdx + 1) % 3; this.app.toast(['XY', 'XZ', 'YZ'][this.planeIdx] + ' plane'); this.app.redraw(); return true; } if (e.key === 'Escape') { const had = !!this.start; this.start = null; this.app.redraw(); return had; } return false; }
  dbl() { this.start = null; }
  cancel() { this.start = null; }
  draw(g) { if (this.start && this.cur) { const a = this.app.vp.project(this.start), b = this.app.vp.project(this.cur); g.strokeStyle = '#1530ff'; g.lineWidth = 1.4; g.beginPath(); g.moveTo(a[0], a[1]); g.lineTo(b[0], b[1]); g.stroke(); } g.fillStyle = '#555'; g.font = '11px Segoe UI'; g.fillText(`Sketching on ${['XY', 'XZ', 'YZ'][this.planeIdx]} — press Tab to change plane`, 12, this.app.vp.h - 70); }
}

export { Tool };
