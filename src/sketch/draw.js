// 2D overlay rendering and hit testing for sketches (entities, points, dimensions, relation glyphs).
import { v2, fmt, deg, segSeg } from '../util/math.js';
import { drawPictures } from './pictures.js';
import { icon } from '../ui/icons.js';

export const SK = { block: '#d23bc0', dimmed: '#b9bec8', under: '#1530ff', full: '#000000', over: '#e01010', sel: '#1ea0ff', hover: '#ff8a1e', inactive: '#6d6d6d', construction: '#1530ff', dim: '#000', driven: '#808080', glyph: '#3a8a22' };
const FONT = '12px "Century Gothic", "Segoe UI", Arial';

export function entColor(S, it, o) {
  if (o.only && !o.only.has(it.id) && !it.isOrigin) return SK.dimmed; // Edit Block: the rest of the sketch is greyed out
  if (o.blockSet?.has(it.id)) return SK.block; // a block picked, pointed at or dragged: all of it in pink, as in SOLIDWORKS
  if (o.hover === it.id) return SK.hover;
  if (o.sel && o.sel.has(it.id)) return SK.sel;
  if (o.ref && o.ref.has(it.id)) return '#d23bc0';
  if (!o.editing) return SK.inactive;
  if (it.convLost) return SK.over;
  if (S.sk.status === 'Over Defined' && S.sk.bad.has(it.id)) return SK.over;
  if (S.sk.status === 'Over Defined' && !S.sk.solveOk) return SK.over;
  return S.sk.defined.has(it.id) || it.fixed ? SK.full : SK.under;
}

export function scr(vp, S, q) { return vp.project(S.frame.to3(q)); }

export function drawSketch(g, vp, S, o = {}) {
  const sk = S.sk; const P = (q) => scr(vp, S, q);
  if (o.editing && S.only) o = { ...o, only: S.only };
  if (o.editing && sk.blocks?.length && !o.only) { const lit = new Set(); for (const id of [o.hover, o.drag, ...(o.sel || [])]) { const b = id != null ? sk.blockOf(id) : null; if (b != null) lit.add(b); } if (lit.size) { const set = new Set(); for (const b of lit) { sk.blockMembers(b).forEach((i) => set.add(i)); sk.blockPoints(b).forEach((i) => set.add(i)); } o = { ...o, blockSet: set }; } } // picking, pointing at or dragging one member lights the whole block
  g.save(); g.lineJoin = 'round'; g.lineCap = 'round';
  if (sk.pics?.length && !o.noPics) drawPictures(g, sk, P); /* under everything else of the sketch, to trace over */
  // shaded contours
  if (o.shaded && o.regions) { g.fillStyle = 'rgba(190,190,190,.45)'; for (const f of o.regions.faces) { if (!f.filled) continue; g.beginPath(); for (const L of [f.outer, ...f.holes]) { L.forEach((q, i) => { const s = P(q); i ? g.lineTo(s[0], s[1]) : g.moveTo(s[0], s[1]); }); g.closePath(); } g.fill('evenodd'); } }
  if (o.contourHL) for (const { face, color } of o.contourHL) { g.fillStyle = color; g.beginPath(); for (const L of [face.outer, ...face.holes]) { L.forEach((q, i) => { const s = P(q); i ? g.lineTo(s[0], s[1]) : g.moveTo(s[0], s[1]); }); g.closePath(); } g.fill('evenodd'); }
  // origin
  if (o.editing && !o.hideOrigin) { const s0 = P([0, 0]); const sx = P([vp.wpp() * 22, 0]), sy = P([0, vp.wpp() * 22]); g.strokeStyle = '#d42020'; g.lineWidth = 1.4; arrowLine(g, s0, sx); arrowLine(g, s0, sy); }
  for (const e of sk.entities()) {
    const lit = (o.sel && o.sel.has(e.id)) || o.hover === e.id; if (e.edgeRef && !(o.editing && lit)) continue; /* a part edge used by relations or dimensions: the part's own edge shows it; only lit when pointed at or picked */
    const col = entColor(S, e, o); g.strokeStyle = col; g.fillStyle = col;
    const thick = (o.sel && o.sel.has(e.id)) || o.hover === e.id || o.blockSet?.has(e.id) ? 2.2 : o.editing ? 1.35 : 1.1;
    g.lineWidth = thick;
    if (e.type === 'text' && e.loops?.length) { const a = sk.xy(e.p); g.beginPath(); for (const l of e.loops) { l.forEach((q, n) => { const p = P([a[0] + q[0], a[1] + q[1]]); if (n) g.lineTo(p[0], p[1]); else g.moveTo(p[0], p[1]); }); g.closePath(); } g.stroke(); continue; }
    if (e.type === 'text') { const p = P(sk.xy(e.p)); const hpx = e.h / vp.wpp(); g.font = `${e.italic ? 'italic ' : ''}${e.bold ? 'bold ' : ''}${Math.max(4, hpx)}px ${e.font || 'Century Gothic, Arial'}`; g.save(); g.translate(p[0], p[1]); g.rotate(-((e.angle || 0) * Math.PI) / 180); /* text with no outline yet still turns with its angle */ String(e.text).split('\n').forEach((line, i) => g.fillText(line, 0, i * hpx * 1.2)); g.restore(); continue; }
    if (e.construction && !e.edgeRef) g.setLineDash([10, 9, 2, 9]); else g.setLineDash([]);
    const s = sk.sample(e, o.editing ? 1 : 0.6); g.beginPath(); s.forEach((q, i) => { const p = P(q); i ? g.lineTo(p[0], p[1]) : g.moveTo(p[0], p[1]); }); g.stroke(); g.setLineDash([]);
    if (o.editing && (e.type === 'spline' || e.type === 'bspline') && ((o.sel && o.sel.has(e.id)) || e.type === 'bspline')) { // control polygon
      g.strokeStyle = 'rgba(80,80,80,.6)'; g.lineWidth = 0.8; g.setLineDash([3, 2]); g.beginPath(); e.pts.forEach((pid, i) => { const p = P(sk.xy(pid)); i ? g.lineTo(p[0], p[1]) : g.moveTo(p[0], p[1]); }); if (e.type === 'bspline') g.stroke(); g.setLineDash([]);
    }
  }
  // points
  if (o.editing || o.showPoints) for (const p of sk.points()) {
    if (sk.isRef(p.id) && !(o.hover === p.id || (o.sel && o.sel.has(p.id)))) continue;
    if (p.isOrigin) { if (o.hover === p.id || (o.sel && o.sel.has(p.id))) caught(g, P(sk.xy(p.id)), entColor(S, p, o), o.hover === p.id); continue; } /* the origin shows as a dot only when it is pointed at or picked */ const users = sk.users(p.id); if (!p.standalone && !users.length) continue;
    const s = P(sk.xy(p.id)); const col = entColor(S, p, o); g.fillStyle = col;
    const isCenter = users.length && users.every((u) => (u.type === 'circle' || u.type === 'arc' || u.type === 'ellipse' || u.type === 'ellarc') && u.c === p.id);
    const r = o.hover === p.id || (o.sel && o.sel.has(p.id)) ? 3.6 : p.standalone ? 3 : 2.3;
    if (p.standalone && o.editing) { g.beginPath(); g.arc(s[0], s[1], r, 0, 7); g.fill(); g.strokeStyle = col; g.lineWidth = 1; g.beginPath(); g.moveTo(s[0] - 6, s[1]); g.lineTo(s[0] + 6, s[1]); g.moveTo(s[0], s[1] - 6); g.lineTo(s[0], s[1] + 6); g.stroke(); }
    else if (isCenter) { g.strokeStyle = col; g.lineWidth = 1; g.beginPath(); g.moveTo(s[0] - 4, s[1]); g.lineTo(s[0] + 4, s[1]); g.moveTo(s[0], s[1] - 4); g.lineTo(s[0], s[1] + 4); g.stroke(); }
    else if (o.editing) { g.beginPath(); g.arc(s[0], s[1], r, 0, 7); g.fill(); }
    if (o.editing && o.hover === p.id) caught(g, s, col, true);
  }
  // another sketch's point under the cursor or picked (for a plane, an axis, a curve): the same dot, so it is plain it is caught
  if (!o.editing) for (const id of new Set([o.hover, ...(o.sel || [])])) { const p = id != null && sk.get(id); if (p && p.type === 'point') caught(g, P(sk.xy(id)), entColor(S, p, o), false); }
  // the middle of a selected line, whatever kind of line it is: only a marker, it adds nothing to the sketch
  if (o.editing && o.sel) for (const e of sk.entities()) { if (e.type !== 'line' || !o.sel.has(e.id)) continue; const a = sk.xy(e.p1), b = sk.xy(e.p2); if (v2.dist(a, b) < 1e-9) continue; const s = P([(a[0] + b[0]) / 2, (a[1] + b[1]) / 2]); const r = 5; g.beginPath(); g.moveTo(s[0], s[1] - r); g.lineTo(s[0] + r, s[1]); g.lineTo(s[0], s[1] + r); g.lineTo(s[0] - r, s[1]); g.closePath(); g.fillStyle = '#e07b00'; g.fill(); g.strokeStyle = '#fff'; g.lineWidth = 1; g.stroke(); }
  if (o.editing && o.showDims !== false) for (const d of sk.dims) { if (dimInClosedBlock(sk, d, o.only)) { d._screen = null; d._segs = null; continue; } drawDim(g, vp, S, d, o); }
  if (o.editing) drawRelations(g, vp, S, o);
  g.restore();
}

function arrowLine(g, a, b, head = 6) { g.beginPath(); g.moveTo(a[0], a[1]); g.lineTo(b[0], b[1]); g.stroke(); const an = Math.atan2(b[1] - a[1], b[0] - a[0]); g.beginPath(); g.moveTo(b[0], b[1]); g.lineTo(b[0] - head * Math.cos(an - 0.35), b[1] - head * Math.sin(an - 0.35)); g.lineTo(b[0] - head * Math.cos(an + 0.35), b[1] - head * Math.sin(an + 0.35)); g.closePath(); g.fill(); }
function arrowHead(g, tip, dir, size = 9) { const an = Math.atan2(dir[1], dir[0]); g.beginPath(); g.moveTo(tip[0], tip[1]); g.lineTo(tip[0] - size * Math.cos(an - 0.22), tip[1] - size * Math.sin(an - 0.22)); g.lineTo(tip[0] - size * Math.cos(an + 0.22), tip[1] - size * Math.sin(an + 0.22)); g.closePath(); g.fill(); }

/** Dimension geometry in sketch space. */
export function dimGeom(sk, d) {
  const G = rawDimGeom(sk, d); if (!G || G.kind !== 'linear') return G;
  // an extension line starts at the sketch point on it nearest the dimension: a point on the same extension measures the same, and the line no longer runs the length of the part
  const pts = sk.points().map((p) => sk.xy(p.id));
  G.ext = G.ext.map(([from, to]) => { const L = v2.dist(from, to); if (L < 1e-9) return [from, to]; const u = v2.mul(v2.sub(to, from), 1 / L); let best = from, bt = 0;
    for (const q of pts) { const t = v2.dot(v2.sub(q, from), u); if (t <= bt + 1e-9 || t > L + 1e-9) continue; if (Math.abs(v2.cross(v2.sub(q, from), u)) > 1e-4) continue; best = q; bt = t; }
    return [best, to]; });
  return G;
}
function rawDimGeom(sk, d) {
  const g = (id) => sk.get(id); const R = d.refs; const pos = d.pos || null;
  const lin = (A, B, dirMode) => { // A,B points; dirMode 'aligned'|'h'|'v'
    const mid = v2.mul(v2.add(A, B), 0.5); const tp = pos || v2.add(mid, [0, 8]);
    let u; if (dirMode === 'h') u = [1, 0]; else if (dirMode === 'v') u = [0, 1]; else { u = v2.norm(v2.sub(B, A)); if (v2.len(v2.sub(B, A)) < 1e-9) u = [1, 0]; }
    const nrm = v2.perp(u); const off = v2.dot(v2.sub(tp, A), nrm);
    const a2 = v2.add(A, v2.mul(nrm, off)), b2 = v2.add(A, v2.add(v2.mul(u, v2.dot(v2.sub(B, A), u)), v2.mul(nrm, off)));
    const bOff = v2.dot(v2.sub(tp, B), nrm);
    return { kind: 'linear', ext: [[A, a2], [B, v2.add(B, v2.mul(nrm, bOff))]], line: [a2, b2], text: tp, u };
  };
  switch (d.type) {
    case 'distance': {
      const a = g(R[0]), b = g(R[1]);
      if (a.type === 'point' && b.type === 'point') return lin(sk.xy(R[0]), sk.xy(R[1]), 'aligned');
      const [L, Q] = a.type === 'line' && b.type !== 'line' ? [a, R[1]] : b.type === 'line' && a.type !== 'line' ? [b, R[0]] : [a, b.p1];
      const A = sk.xy(L.p1), B = sk.xy(L.p2); let q = sk.xy(Q);
      if (a.type === 'line' && b.type === 'line' && pos) { // two lines: measure where they face each other nearest the dimension, so neither extension line runs the length of the part
        const u = v2.norm(v2.sub(B, A)); const P0 = sk.xy(b.p1), P1 = sk.xy(b.p2); const s = (p) => v2.dot(v2.sub(p, A), u); const sb0 = s(P0), sb1 = s(P1);
        if (Math.abs(v2.cross(u, v2.norm(v2.sub(P1, P0)))) < 1e-6 && Math.abs(sb1 - sb0) > 1e-12) { const bLo = Math.min(sb0, sb1), bHi = Math.max(sb0, sb1), lLo = Math.min(0, s(B)), lHi = Math.max(0, s(B)); const lo = Math.max(bLo, lLo), hi = Math.min(bHi, lHi);
          const want = lo <= hi ? Math.min(hi, Math.max(lo, s(pos))) : Math.min(bHi, Math.max(bLo, s(pos))); q = v2.lerp(P0, P1, (want - sb0) / (sb1 - sb0)); }
      }
 const t = v2.dot(v2.sub(q, A), v2.sub(B, A)) / (v2.dot(v2.sub(B, A), v2.sub(B, A)) || 1); const foot = v2.add(A, v2.mul(v2.sub(B, A), t));
      const G = lin(foot, q, 'aligned'); if (t < 0 || t > 1) G.ext.push([t < 0 ? A : B, foot]); return G;
    }
    case 'hdist': return lin(sk.xy(R[0]), sk.xy(R[1]), 'h');
    case 'vdist': return lin(sk.xy(R[0]), sk.xy(R[1]), 'v');
    case 'length': { const l = g(R[0]); return lin(sk.xy(l.p1), sk.xy(l.p2), 'aligned'); }
    case 'axisLen': { const e = g(R[0]); const c = sk.xy(e.c); const pa = sk.xy(e.pa); if (d.which === 'major') return lin(v2.sub(v2.mul(c, 2), pa), pa, 'aligned'); const u = v2.perp(v2.norm(v2.sub(pa, c))); const b = Math.abs(sk.P[e.rb]); return lin(v2.sub(c, v2.mul(u, b)), v2.add(c, v2.mul(u, b)), 'aligned'); }
    case 'radius': case 'diameter': {
      const e = g(R[0]); const c = sk.xy(e.c); const r = sk.radius(e); const tp = pos || v2.add(c, [r * 0.7 + 5, r * 0.7 + 5]); const u = v2.norm(v2.sub(tp, c)); const onC = v2.add(c, v2.mul(u, r));
      if (d.type === 'diameter') return { kind: 'dia', line: [v2.sub(c, v2.mul(u, r)), v2.dist(tp, c) > r ? tp : onC], arrows: [[v2.sub(c, v2.mul(u, r)), v2.mul(u, -1)], [onC, u]], text: tp };
      return { kind: 'rad', line: [c, v2.dist(tp, c) > r ? tp : onC], arrows: [[onC, u]], text: tp };
    }
    case 'angle': {
      const l1 = g(R[0]), l2 = g(R[1]); const A1 = sk.xy(l1.p1), B1 = sk.xy(l1.p2), A2 = sk.xy(l2.p1), B2 = sk.xy(l2.p2);
      const x = segSeg(A1, B1, A2, B2, true); const c = x ? x.p : v2.mul(v2.add(A1, A2), 0.5);
      let d1 = v2.norm(v2.sub(v2.dist(B1, c) > v2.dist(A1, c) ? B1 : A1, c)), d2 = v2.norm(v2.sub(v2.dist(B2, c) > v2.dist(A2, c) ? B2 : A2, c));
      const tp = pos || v2.add(c, v2.mul(v2.norm(v2.add(d1, d2)), 15)); const r = v2.dist(tp, c) || 10; const at = v2.norm(v2.sub(tp, c));
      // choose the sector containing the text: flip directions so that `at` lies between them
      const inSector = (a, b) => v2.cross(a, at) * v2.cross(a, b) >= 0 && v2.cross(b, at) * v2.cross(b, a) >= 0 && v2.dot(v2.norm(v2.add(a, b)), at) > -1e-9;
      if (!inSector(d1, d2)) { if (inSector(v2.mul(d1, -1), d2)) d1 = v2.mul(d1, -1); else if (inSector(d1, v2.mul(d2, -1))) d2 = v2.mul(d2, -1); else { d1 = v2.mul(d1, -1); d2 = v2.mul(d2, -1); } }
      return { kind: 'angle', c, r, d1, d2, text: tp, ext: [[c, v2.add(c, v2.mul(d1, r * 1.05))], [c, v2.add(c, v2.mul(d2, r * 1.05))]] };
    }
    case 'pathLength': { const pieces = sk.pathPieces(R); const s = pieces[0]?.pts || sk.sample(g(R[0])); const m = s[Math.floor(s.length / 2)]; const text = pos || v2.add(m, [3, 3]); let near = null, best = Infinity; /* the leader goes to the nearest place on the path, as a diameter's goes to its circle */
      for (const pts of pieces.map((x) => x.pts)) for (let i = 1; i < pts.length; i++) { const A = pts[i - 1], B = pts[i]; const u = v2.sub(B, A); const L2 = v2.dot(u, u) || 1; const t = Math.max(0, Math.min(1, v2.dot(v2.sub(text, A), u) / L2)); const q = v2.add(A, v2.mul(u, t)); const dd = v2.dist(q, text); if (dd < best) { best = dd; near = q; } }
      return { kind: 'path', text, near, trace: pieces.map((x) => x.pts) }; }
    default: return null;
  }
}
export function dimText(sk, d) {
  const v = d.driven ? sk.measure(d) : d.value; let t = d.type === 'angle' ? `${fmt(v)}°` : d.type === 'radius' ? `R${fmt(v)}` : d.type === 'diameter' ? `⌀${fmt(v)}` : d.type === 'pathLength' ? `PL${fmt(v)}` : fmt(v);
  if (d.driven) t = `(${t})`; else if (d.expr) t = `Σ ${t}`; return t; /* Σ follows a parameter */
}
/**
 * Dimensions drawn in the drafting style the user asked for (their reference drawing): extension lines that start just off the part and run a little past the dimension line,
 * slender solid arrowheads, and the number sitting just above its line and turned to follow it (vertical ones read from below, R and ⌀ along their leader, an angle along its arc).
 */
const DIM_PX = 14; const DIM_FONT = `${DIM_PX}px "Century Gothic", "Segoe UI", Arial`; const ARROW = 12;
function arrowHeadSlim(g, tip, dir) { const an = Math.atan2(dir[1], dir[0]), w = 0.17; g.beginPath(); g.moveTo(tip[0], tip[1]); g.lineTo(tip[0] - ARROW * Math.cos(an - w), tip[1] - ARROW * Math.sin(an - w)); g.lineTo(tip[0] - ARROW * Math.cos(an + w), tip[1] - ARROW * Math.sin(an + w)); g.closePath(); g.fill(); }
/** A point the cursor has caught: a large dot. */
export function caught(g, s, col, ring) { g.save(); g.setLineDash([]); g.fillStyle = col; g.beginPath(); g.arc(s[0], s[1], 4.5, 0, 7); g.fill(); g.restore(); } /* the user chose the dot alone, with no ring */
/** A dimension wholly inside a block shows only while that block is open in Edit Block (it still drives the block). */
export function dimInClosedBlock(sk, d, only) { if (!sk.blocks?.length || !sk.blockOfRef || sk.blockOfRef(d) == null) return false; return !(only && d.refs.every((x) => only.has(x))); }
export function drawDim(g, vp, S, d, o = {}) {
  const sk = S.sk; const G = dimGeom(sk, d); if (!G) return; const P = (q) => scr(vp, S, q);
  const sel = o.selDims && o.selDims.has(d.id), hov = o.hover === d.id;
  const out = o.only && !d.refs.every((x) => o.only.has(x));
  const col = out ? SK.dimmed : hov ? SK.hover : sel ? SK.sel : d.driven ? SK.driven : d.bad ? SK.over : SK.dim; g.strokeStyle = col; g.fillStyle = col; g.lineWidth = 1; g.setLineDash([]);
  const seg = (A, B) => { g.beginPath(); g.moveTo(A[0], A[1]); g.lineTo(B[0], B[1]); g.stroke(); };
  const txt = dimText(sk, d); g.font = DIM_FONT; const tw = g.measureText(txt).width; const T = P(G.text);
  const away = (from, to) => { const v = v2.sub(to, from); return v2.len(v) > 1e-6 ? v2.norm(v) : null; };
  let at = T, dir = [1, 0], side = null, level = null; /* where the number goes, the line it follows, and which side of that line (null: the reading side); level: a number set level beside a leader's shoulder instead */
  if (G.kind === 'path' && (d.preview || sel || hov)) { /* what the length is made of, drawn over the sketch: a circle shows only the arc the path wraps round */
    g.save(); g.strokeStyle = 'rgba(255,140,0,0.85)'; g.lineWidth = 4; g.lineCap = 'round'; g.lineJoin = 'round';
    for (const pts of G.trace || []) { g.beginPath(); pts.forEach((q, i) => { const Q = P(q); if (i) g.lineTo(Q[0], Q[1]); else g.moveTo(Q[0], Q[1]); }); g.stroke(); } g.restore();
  }
  if (G.kind === 'path' && G.near) { const A = P(G.near); if (v2.dist(A, T) > 8) { seg(T, A); arrowHeadSlim(g, A, v2.norm(v2.sub(A, T))); } } /* the leader from the number to the path */
  if (G.kind === 'linear') {
    for (const [a, b] of G.ext) { const A = P(a), B = P(b); if (v2.dist(A, B) <= 3) continue; const e = v2.norm(v2.sub(B, A)); seg(v2.add(A, v2.mul(e, 3)), v2.add(B, v2.mul(e, 6))); } // a small gap at the part, a little past the dimension line
    const A = P(G.line[0]), B = P(G.line[1]); const L = v2.dist(A, B); const u = L > 1e-6 ? v2.norm(v2.sub(B, A)) : [1, 0]; seg(A, B);
    const t = v2.dot(v2.sub(T, A), u); if (t < 0 || t > L) seg(t < 0 ? A : B, v2.add(A, v2.mul(u, t))); // the number dragged past an end: the line runs out to it
    if (L > ARROW * 2 + 4) { arrowHeadSlim(g, A, v2.mul(u, -1)); arrowHeadSlim(g, B, u); } else { arrowHeadSlim(g, A, u); arrowHeadSlim(g, B, v2.mul(u, -1)); seg(v2.sub(A, v2.mul(u, ARROW + 6)), A); seg(B, v2.add(B, v2.mul(u, ARROW + 6))); } // too short: arrows from outside
    at = v2.add(A, v2.mul(u, t)); dir = u;
  } else if (G.kind === 'rad' || G.kind === 'dia') {
    const A = P(G.line[0]), B = P(G.line[1]); const u = away(A, B) || [1, 0]; const L = v2.dist(A, B);
    for (const [p, w] of G.arrows) { const tip = P(p); arrowHeadSlim(g, tip, v2.norm(v2.sub(tip, P(v2.sub(p, w))))); }
    const cen = P(sk.xy(sk.get(d.refs[0]).c)), rpx = v2.dist(P(G.arrows[G.arrows.length - 1][0]), cen);
    const half = Math.min((tw / 2 + 4) / (Math.abs(u[0]) || 1e-6), (DIM_PX / 2 + 4) / (Math.abs(u[1]) || 1e-6)); /* half the gap the level number needs along the line */
    if (v2.dist(T, cen) > rpx + 2) { // outside: the leader bends into a short level shoulder and the number sits level after it, as on a drawing
      seg(A, B); const sx = T[0] >= cen[0] ? 1 : -1; const S2 = [T[0] + sx * 16, T[1]]; seg(T, S2); level = [S2[0] + sx * (tw / 2 + 4), S2[1]];
    } else if (L / 2 > half + 8) { // inside: the number sits level on the line where it was dragged, and the line stops short of it on both sides
      const c = v2.add(A, v2.mul(u, Math.max(half + 8, Math.min(L - half - 8, v2.dot(v2.sub(T, A), u))))); seg(A, v2.sub(c, v2.mul(u, half))); seg(v2.add(c, v2.mul(u, half)), B); level = c;
    } else { seg(A, B); const t = Math.max(0, Math.min(L, v2.dot(v2.sub(T, A), u))); at = v2.add(A, v2.mul(u, t)); dir = u; at = v2.add(at, v2.mul(u, -Math.min(t, tw / 2 + 2))); } // a circle too small to hold it: beside the line
  } else if (G.kind === 'angle') {
    const C = P(G.c); const a1 = Math.atan2(...rev(v2.sub(P(v2.add(G.c, G.d1)), C))), a2 = Math.atan2(...rev(v2.sub(P(v2.add(G.c, G.d2)), C))); const rr = v2.dist(T, C);
    let da = a2 - a1; while (da > Math.PI) da -= 2 * Math.PI; while (da < -Math.PI) da += 2 * Math.PI;
    g.beginPath(); g.arc(C[0], C[1], rr, a1, a1 + da, da < 0); g.stroke();
    for (const [a, s] of [[a1, -Math.sign(da)], [a1 + da, Math.sign(da)]]) { const tip = [C[0] + rr * Math.cos(a), C[1] + rr * Math.sin(a)]; arrowHeadSlim(g, tip, [-Math.sin(a) * s, Math.cos(a) * s]); }
    for (const [a, b] of G.ext) { const A = P(a), B = P(b); const e = away(A, B); if (e) seg(A, v2.add(B, v2.mul(e, 6))); }
    const am = Math.atan2(T[1] - C[1], T[0] - C[0]); at = [C[0] + rr * Math.cos(am), C[1] + rr * Math.sin(am)]; dir = [-Math.sin(am), Math.cos(am)]; side = [Math.cos(am), Math.sin(am)]; // where it was dragged on the arc, outside it
  }
  // the number: turned to read left to right, or from below, and set just off its line
  let r = dir; if (r[0] < -1e-6 || (Math.abs(r[0]) <= 1e-6 && r[1] > 0)) r = [-r[0], -r[1]];
  let up = [r[1], -r[0]]; if (side && v2.dot(up, side) < 0) up = [-up[0], -up[1]];
  const Q = level || v2.add(at, v2.mul(up, 3 + DIM_PX / 2)); const ang = level ? 0 : Math.atan2(r[1], r[0]);
  g.save(); g.translate(Q[0], Q[1]); g.rotate(ang); g.fillStyle = col; g.textBaseline = 'middle'; g.fillText(txt, -tw / 2, 1); if (sel || hov) { g.strokeStyle = col; g.lineWidth = 1; g.strokeRect(-tw / 2 - 2, -DIM_PX / 2 - 2, tw + 4, DIM_PX + 4); } g.restore(); g.textBaseline = 'alphabetic';
  /* the box that can be clicked: the turned number's outline, square to the screen */
  const hw = tw / 2 + 3, hh = DIM_PX / 2 + 3, ca = Math.abs(Math.cos(ang)), sa = Math.abs(Math.sin(ang)); const bw = hw * ca + hh * sa, bh = hw * sa + hh * ca;
  d._screen = { x: Q[0] - bw, y: Q[1] - bh, w: bw * 2, h: bh * 2 };
  // lines that can be touched as well as the number (kept out of saved files)
  const segs = []; if (G.line) { const A = P(G.line[0]), B = P(G.line[1]); segs.push([A, B]); if (G.kind === 'linear') { const u = away(A, B); if (u) { const t = v2.dot(v2.sub(T, A), u), L = v2.dist(A, B); if (t < 0 || t > L) segs.push([t < 0 ? A : B, v2.add(A, v2.mul(u, t))]); } } }
  for (const [a, b] of G.ext || []) segs.push([P(a), P(b)]);
  if (G.kind === 'angle') { const C = P(G.c), rr = v2.dist(T, C), a1 = Math.atan2(...rev(v2.sub(P(v2.add(G.c, G.d1)), C))), a2 = Math.atan2(...rev(v2.sub(P(v2.add(G.c, G.d2)), C))); let da = a2 - a1; while (da > Math.PI) da -= 2 * Math.PI; while (da < -Math.PI) da += 2 * Math.PI; let last = null; for (let i = 0; i <= 16; i++) { const an = a1 + (da * i) / 16, q = [C[0] + rr * Math.cos(an), C[1] + rr * Math.sin(an)]; if (last) segs.push([last, q]); last = q; } }
  Object.defineProperty(d, '_segs', { value: segs, writable: true, enumerable: false, configurable: true });
}
const rev = (a) => [a[1], a[0]];

const GLYPH = { regular: 'P', horizontal: '—', vertical: '|', coincident: '●', pointOn: '◦', midpoint: 'M', parallel: '∥', offset: '⫽', perpendicular: '⊥', collinear: '⁄⁄', equal: '=', concentric: '◎', coradial: '⊚', tangent: 'T', symmetric: '⫴', intersection: 'X', fix: '⚓', merge: '•' };
export function glyphFor(t) { return GLYPH[t] || '?'; }
/** Relations drawn with their own icon (icon-designs/svg/rel*.svg); the rest keep the letter box. */
const REL_ICON = { horizontal: 'relHorizontal', vertical: 'relVertical', coincident: 'relCoincident', midpoint: 'relMidpoint', parallel: 'relParallel', perpendicular: 'relPerpendicular', collinear: 'relCollinear', equal: 'relEqual', concentric: 'relConcentric', tangent: 'relTangent', symmetric: 'relSymmetric', fix: 'relFix' };
/** HTML for a relation's symbol in lists and bars. */
export function relGlyph(t, size = 16) { return REL_ICON[t] ? icon(REL_ICON[t], size) : `<span class="relglyph">${glyphFor(t)}</span>`; }
let relRedraw = null; export function setRelRedraw(fn) { relRedraw = fn; }
const relImgs = new Map();
function relImage(t) { // the icon as a picture for the canvas, made once; the sketch is drawn again when it is ready
  const n = REL_ICON[t]; if (!n || typeof Image === 'undefined') return null; let im = relImgs.get(n);
  if (!im) { im = new Image(); im.onload = () => relRedraw?.(); im.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(icon(n, 32).replace('<svg ', '<svg xmlns="http://www.w3.org/2000/svg" ')); relImgs.set(n, im); }
  return im.complete && im.naturalWidth ? im : null;
}
function relBadge(g, x, y, t, hl) {
  const im = relImage(t);
  if (im) { if (hl) { g.fillStyle = '#ffe0a8'; g.strokeStyle = SK.hover; g.lineWidth = 1.5; g.fillRect(x - 2, y - 2, 18, 18); g.strokeRect(x - 2, y - 2, 18, 18); } g.drawImage(im, x - 1, y - 1, 16, 16); return; }
  g.fillStyle = hl ? '#ffe0a8' : '#e5f2da'; g.strokeStyle = hl ? SK.hover : '#5b9c3c'; g.lineWidth = 1; g.fillRect(x, y, 14, 14); g.strokeRect(x + 0.5, y + 0.5, 13, 13);
  g.fillStyle = '#2f6e1a'; g.font = 'bold 10px Arial'; g.textBaseline = 'middle'; const ch = glyphFor(t); g.fillText(ch, x + 7 - g.measureText(ch).width / 2, y + 7.5); g.textBaseline = 'alphabetic';
}
export function relAnchor(sk, r) {
  const g = (id) => sk.get(id); const mid = (e) => { const s = sk.sample(e); return s[Math.floor(s.length / 2)] || [0, 0]; };
  const it = g(r.refs[0]); if (!it) return null;
  if (r.type === 'coincident' || r.type === 'pointOn' || r.type === 'midpoint' || r.type === 'intersection') return sk.xy(r.refs[0]);
  if (it.type === 'point') return sk.xy(it.id);
  return mid(it);
}
function drawRelations(g, vp, S, o) {
  const sk = S.sk; const placed = []; S._glyphs = [];
  for (const r of sk.rels) {
    if (r.type === 'coincident' && !o.showCoincident) continue;
    { const asked = o.hoverRel === r.id || o.selRels?.has(r.id); /* picked in Display/Delete Relations: always shown */
      if (o.only) { if (!r.refs.every((x) => o.only.has(x))) continue; if (!asked && !r.refs.some((id) => o.sel?.has(id) || o.relFor?.has(id))) continue; } // Edit Block: only the selected member's relations inside the block
      else if (!asked && sk.blocks?.length && sk.blockOfRef(r) != null) continue; } // a block's own relations stay hidden; only its ties to the rest of the sketch show
    if (!o.showRels && o.hoverRel !== r.id && !o.selRels?.has(r.id) && !r.refs.some((id) => o.sel?.has(id))) continue; // symbols appear only for the selected items, unless all are switched on
    const a = relAnchor(sk, r); if (!a) continue; const s = scr(vp, S, a);
    // place glyph offset to the side and avoid overlaps
    let x = s[0] + 8, y = s[1] + 8; let guard = 0; while (placed.some((p) => Math.abs(p[0] - x) < 16 && Math.abs(p[1] - y) < 16) && guard++ < 10) x += 17; placed.push([x, y]);
    const hl = o.hoverRel === r.id || (o.selRels && o.selRels.has(r.id));
    relBadge(g, x, y, r.type, hl);
    S._glyphs.push({ id: r.id, x, y, w: 14, h: 14 });
    // secondary glyphs for two-entity relations
    if (r.refs.length > 1 && ['parallel', 'offset', 'perpendicular', 'equal', 'collinear', 'tangent', 'concentric', 'coradial'].includes(r.type)) { const b = sk.get(r.refs[1]); if (b && b.type !== 'point') { const s2 = scr(vp, S, b.type === 'point' ? sk.xy(b.id) : sk.sample(b)[Math.floor(sk.sample(b).length / 2)]); const x2 = s2[0] + 8, y2 = s2[1] + 8; relBadge(g, x2, y2, r.type, hl); S._glyphs.push({ id: r.id, x: x2, y: y2, w: 14, h: 14 }); } }
  }
}

/** Hit test in screen space. returns {kind, id, d} */
export function hitSketch(vp, S, sx, sy, o = {}) {
  const sk = S.sk; const only = S.only; /* Edit Block: only the block's members can be picked */ const tol = (o.tol ?? 6) * (vp.tolScale || 1); /* larger for fingers / Pencil */ let best = null; const consider = (kind, id, d, pri = 0) => { if (d <= tol && (!best || d - pri < best.d - best.pri)) best = { kind, id, d, pri }; };
  if (o.editing !== false) {
    for (const gl of S._glyphs || []) if (sx >= gl.x && sx <= gl.x + gl.w && sy >= gl.y && sy <= gl.y + gl.h) return { kind: 'rel', id: gl.id, d: 0 };
    const pad = ((vp.tolScale || 1) - 1) * 6; /* easier for a finger */ for (const d of sk.dims) { if (d.preview || (only && !d.refs.every((x) => only.has(x))) || dimInClosedBlock(sk, d, only)) continue; /* the dimension being placed follows the cursor: it must not catch the press */ const r = d._screen; if (r && sx >= r.x - pad && sx <= r.x + r.w + pad && sy >= r.y - pad && sy <= r.y + r.h + pad) return { kind: 'dim', id: d.id, d: 0 }; }
  }
  for (const p of sk.points()) { if ((!o.allowOrigin || only) && p.isOrigin) continue; if (sk.isRef(p.id)) continue; if (only && !only.has(p.id)) continue; if (!p.standalone && !sk.users(p.id).length && !p.isOrigin) continue; const s = scr(vp, S, sk.xy(p.id)); consider('point', p.id, Math.hypot(s[0] - sx, s[1] - sy), 3); }
  for (const e of sk.entities()) {
    if (o.skip && o.skip.has(e.id)) continue; if (only && !only.has(e.id)) continue; if (e.edgeRef) continue; /* part edges are picked as part edges (sketchModelEdge), never as a sketch line on top of them */
    if (e.type === 'text' && e.loops?.length) { const o = sk.xy(e.p); for (const l of e.loops) { let a = scr(vp, S, [o[0] + l[l.length - 1][0], o[1] + l[l.length - 1][1]]); for (const q of l) { const b = scr(vp, S, [o[0] + q[0], o[1] + q[1]]); const dx = b[0] - a[0], dy = b[1] - a[1], L = dx * dx + dy * dy; const t = L ? Math.max(0, Math.min(1, ((sx - a[0]) * dx + (sy - a[1]) * dy) / L)) : 0; consider('ent', e.id, Math.hypot(sx - a[0] - t * dx, sy - a[1] - t * dy)); a = b; } } let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity; for (const l of e.loops) for (const q of l) { const b = scr(vp, S, [o[0] + q[0], o[1] + q[1]]); x0 = Math.min(x0, b[0]); x1 = Math.max(x1, b[0]); y0 = Math.min(y0, b[1]); y1 = Math.max(y1, b[1]); } if (sx >= x0 && sx <= x1 && sy >= y0 && sy <= y1) consider('ent', e.id, tol * 0.9); continue; } // the outlines, or the space between the letters, so turned or mirrored text is found where it shows
    if (e.type === 'text') { const p = scr(vp, S, sk.xy(e.p)); const hpx = e.h / vp.wpp(); if (sx >= p[0] && sx <= p[0] + hpx * 0.6 * e.text.length && sy <= p[1] && sy >= p[1] - hpx) consider('ent', e.id, 0); continue; }
    const s = sk.sample(e).map((q) => scr(vp, S, q));
    for (let i = 1; i < s.length; i++) { const a = s[i - 1], b = s[i]; const dx = b[0] - a[0], dy = b[1] - a[1]; const L = dx * dx + dy * dy; let t = L ? ((sx - a[0]) * dx + (sy - a[1]) * dy) / L : 0; t = Math.max(0, Math.min(1, t)); consider('ent', e.id, Math.hypot(sx - a[0] - t * dx, sy - a[1] - t * dy)); }
  }
  // a dimension's line, arrows and extension lines, only if no sketch geometry is there
  if (!best && o.editing !== false) for (const d of sk.dims) for (const [a, b] of d.preview || (only && !d.refs.every((x) => only.has(x))) || dimInClosedBlock(sk, d, only) ? [] : d._segs || []) { const dx = b[0] - a[0], dy = b[1] - a[1], L = dx * dx + dy * dy; const t = L ? Math.max(0, Math.min(1, ((sx - a[0]) * dx + (sy - a[1]) * dy) / L)) : 0; consider('dim', d.id, Math.hypot(sx - a[0] - t * dx, sy - a[1] - t * dy)); }
  return best;
}
