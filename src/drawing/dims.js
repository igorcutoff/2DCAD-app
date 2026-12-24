// Dimensions on drawing views. A dimension picks one or two items in a view (a line, a circle or arc, or a point at the
// end of a line) and measures them: a length, a distance, a diameter, a radius or an angle. Each item is tied to the
// model edge it shows (the same face-pair reference fillets use), so when the part changes the dimension measures the
// new edge; an item whose edge is gone makes the dimension "lost" (drawn red) rather than quietly showing a wrong number.
// Items that are not model edges (the outline of a cylinder seen side on) are found again by their place in the view.
// View coordinates (u, v) are model millimetres in the view's own frame; the paper is the view placed at its scale.
import * as THREE from 'three';

const cross3 = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const sub = (a, b) => [a[0] - b[0], a[1] - b[1]], add = (a, b) => [a[0] + b[0], a[1] + b[1]], mul = (a, k) => [a[0] * k, a[1] * k], dot = (a, b) => a[0] * b[0] + a[1] * b[1];
const len = (a) => Math.hypot(a[0], a[1]); const unit = (a) => { const l = len(a) || 1; return [a[0] / l, a[1] / l]; }; const perp = (a) => [-a[1], a[0]];
const cr = (a, b) => a[0] * b[1] - a[1] * b[0];
const DEG = 180 / Math.PI;

export const DIM = { h: 3.5, gap: 1, over: 2, arrow: 3, half: 0.55, w: 0.25 };

// ---------------- picking ----------------
function segDist(p, a, b) { const e = sub(b, a); const L = dot(e, e); const t = L ? Math.max(0, Math.min(1, dot(sub(p, a), e) / L)) : 0; return len(sub(add(a, mul(e, t)), p)); }
function arcHas(e, ang) { if (e.type === 'circle') return true; const s = (((ang - e.a0) % 360) + 360) % 360; let sw = e.a1 - e.a0; while (sw <= 0) sw += 360; return s <= sw + 1e-9; }
/** What lies under q (view coordinates) within tol: { kind: 'point'|'line'|'circle', g }, or null. Line ends win over
 *  the line itself, so a click near a corner picks the corner. lists: the view's curves, nearest first. */
export function pickItem(lists, q, tol) {
  let best = null; const offer = (d, item, bias = 0) => { if (d <= tol && (!best || d - bias < best.d)) best = { d: d - bias, item }; };
  for (const list of lists) for (const e of list) {
    if (e.type === 'line') { offer(len(sub(q, e.a)), { kind: 'point', g: { p: e.a } }, tol * 0.6); offer(len(sub(q, e.b)), { kind: 'point', g: { p: e.b } }, tol * 0.6); offer(segDist(q, e.a, e.b), { kind: 'line', g: { a: e.a, b: e.b } }); }
    else if (e.type === 'circle' || e.type === 'arc') { const d = Math.abs(len(sub(q, e.c)) - e.r); if (arcHas(e, Math.atan2(q[1] - e.c[1], q[0] - e.c[0]) * DEG)) offer(d, { kind: 'circle', g: { c: e.c, r: e.r, arc: e.type === 'arc' } }); }
  }
  return best?.item || null;
}
export function sameItem(a, b, tol = 1e-6) {
  if (!a || !b || a.kind !== b.kind) return false; const n = (p, q) => len(sub(p, q)) < tol;
  if (a.kind === 'point') return n(a.g.p, b.g.p); if (a.kind === 'circle') return n(a.g.c, b.g.c) && Math.abs(a.g.r - b.g.r) < tol;
  return (n(a.g.a, b.g.a) && n(a.g.b, b.g.b)) || (n(a.g.a, b.g.b) && n(a.g.b, b.g.a));
}

// ---------------- the model edge behind an item ----------------
function frameAxes(F) { const n = new THREE.Vector3(...F.n), x = new THREE.Vector3(...F.x); const y = new THREE.Vector3(...cross3(F.n, F.x)); return { n, x, y, P: (p) => [p.dot(x), p.dot(y)] }; }
/** The model edge an item is drawn from: { t:'edge', f, p } (as fillets store edges), or null when it is no model edge. */
export function linkItem(item, F, ctx) {
  const { n, P } = frameAxes(F); let best = null; const size = Math.max(1, ...ctx.bodies.map((b) => { b.geom.computeBoundingBox?.(); const s = b.geom.boundingBox; return s ? s.getSize(new THREE.Vector3()).length() : 1; })); const tol = Math.max(1e-4, size * 2e-5) * 10;
  const want = item.kind === 'point' ? 'point' : item.kind;
  for (const b of ctx.bodies) { if (b.hidden) continue; const T = ctx.topo(b);
    for (const e of T.edges) { if (!e.pts.length) continue; const depth = e.pts.reduce((s, p) => s + p.dot(n), 0) / e.pts.length; let score = null;
      if (want === 'line' && e.line) { const a = P(e.pts[0]), c = P(e.pts[e.pts.length - 1]); const L = len(sub(c, a)); if (L < tol) continue; const g = item.g; const dir = unit(sub(g.b, g.a)); const off = (q) => Math.abs(cr(dir, sub(q, g.a))); if (off(a) > tol || off(c) > tol) continue;
        const s0 = dot(sub(a, g.a), dir), s1 = dot(sub(c, g.a), dir), gl = len(sub(g.b, g.a)); const ov = Math.min(Math.max(s0, s1), gl) - Math.max(Math.min(s0, s1), 0); if (ov < gl * 0.5) continue; score = ov - Math.abs(L - gl); }
      else if (want === 'circle' && e.circle && Math.abs(e.circle.normal.dot(n)) > 0.9999) { const c = P(e.circle.center); if (len(sub(c, item.g.c)) > tol || Math.abs(e.circle.r - item.g.r) > tol) continue; score = 0; }
      else if (want === 'point' && !e.closed) { for (const q of [e.pts[0], e.pts[e.pts.length - 1]]) if (len(sub(P(q), item.g.p)) < tol) { score = 0; break; } }
      if (score == null) continue; if (!best || score > best.score + 1e-9 || (Math.abs(score - best.score) < 1e-9 && depth > best.depth)) best = { score, depth, e };
    } }
  if (!best) return null; const e = best.e; const m = e.pts[Math.floor(e.pts.length / 2)]; return { t: 'edge', f: e.faces.slice(), p: m.toArray() };
}
/** An item as it is now: { kind, g } in view coordinates, or null when its edge is gone. lists: the view's curves (for items with no edge). */
export function resolveItem(it, F, ctx, lists) {
  if (it.ref) {
    const E = ctx.resolveEdge(it.ref); if (!E) return null; const e = E.edge; const { n, P } = frameAxes(F);
    if (it.kind === 'circle') { if (!e.circle || Math.abs(e.circle.normal.dot(n)) < 0.999) return null; return { kind: 'circle', g: { c: P(e.circle.center), r: e.circle.r, arc: !e.closed } }; }
    if (it.kind === 'line') { const a = P(e.pts[0]), b = P(e.pts[e.pts.length - 1]); if (len(sub(b, a)) < 1e-9) return null; return { kind: 'line', g: { a, b } }; }
    const ends = e.closed ? [] : [P(e.pts[0]), P(e.pts[e.pts.length - 1])]; if (!ends.length) return null; ends.sort((p, q) => len(sub(p, it.g.p)) - len(sub(q, it.g.p))); return { kind: 'point', g: { p: ends[0] } };
  }
  // not a model edge: the curve of the same kind nearest to where it was
  let best = null; const lim = 0.15 * Math.max(1, it.kind === 'circle' ? it.g.r * 4 : it.kind === 'line' ? len(sub(it.g.b, it.g.a)) : 10);
  for (const list of lists) for (const e of list) {
    if (it.kind === 'line' && e.type === 'line') { let d = Math.min(len(sub(e.a, it.g.a)) + len(sub(e.b, it.g.b)), len(sub(e.a, it.g.b)) + len(sub(e.b, it.g.a)));
      { const L = len(sub(e.b, e.a)); if (L > 1e-9) { const u = mul(sub(e.b, e.a), 1 / L); const tol = Math.max(1e-4, L * 1e-5); const on = (q) => Math.abs(cr(u, sub(q, e.a))) < tol && dot(sub(q, e.a), u) > -tol && dot(sub(q, e.a), u) < L + tol; if (on(it.g.a) && on(it.g.b)) d = Math.min(d, 1e-3); } } // the stored line is a piece of this one (cut by a detail's circle): the whole edge
      if (d < lim && (!best || d < best.d)) best = { d, r: { kind: 'line', g: { a: e.a, b: e.b } } }; }
    else if (it.kind === 'circle' && (e.type === 'circle' || e.type === 'arc')) { const d = len(sub(e.c, it.g.c)) + Math.abs(e.r - it.g.r); if (d < lim && (!best || d < best.d)) best = { d, r: { kind: 'circle', g: { c: e.c, r: e.r, arc: e.type === 'arc' } } }; }
    else if (it.kind === 'point' && e.type === 'line') for (const q of [e.a, e.b]) { const d = len(sub(q, it.g.p)); if (d < lim && (!best || d < best.d)) best = { d, r: { kind: 'point', g: { p: q } } }; }
  }
  return best?.r || null;
}

// ---------------- what the items measure ----------------
const anchor = (it) => (it.kind === 'point' ? it.g.p : it.kind === 'circle' ? it.g.c : null);
/** The kind of dimension a set of items makes, or null: 'lin' (with a mode), 'dia', 'rad' or 'ang'. */
export function dimKind(items) {
  if (items.length === 1) { const [a] = items; if (a.kind === 'line') return { kind: 'lin', mode: 'auto' }; if (a.kind === 'circle') return { kind: a.g.arc ? 'rad' : 'dia' }; return null; }
  if (items.length !== 2) return null; const [a, b] = items;
  if (a.kind === 'line' && b.kind === 'line') { const da = unit(sub(a.g.b, a.g.a)), db = unit(sub(b.g.b, b.g.a)); return Math.abs(cr(da, db)) < 1e-6 ? { kind: 'lin', mode: 'perp' } : { kind: 'ang' }; }
  if (a.kind === 'line' || b.kind === 'line') return { kind: 'lin', mode: 'perp' };
  return { kind: 'lin', mode: 'auto' };
}
/** h (horizontal), v (vertical) or a (aligned), from where the text is put, as Smart Dimension does. */
export function autoMode(p1, p2, t) {
  const x0 = Math.min(p1[0], p2[0]), x1 = Math.max(p1[0], p2[0]), y0 = Math.min(p1[1], p2[1]), y1 = Math.max(p1[1], p2[1]);
  const xin = t[0] > x0 && t[0] < x1, yin = t[1] > y0 && t[1] < y1;
  if (x1 - x0 < 1e-9) return 'v'; if (y1 - y0 < 1e-9) return 'h';
  if (xin && !yin) return 'h'; if (yin && !xin) return 'v'; return 'a';
}
/** The measurement: { kind, value, ... } in view coordinates. dim: { kind, mode, t }. */
export function measure(dim, items) {
  const T = dim.t;
  if (dim.kind === 'dia' || dim.kind === 'rad') { const c = items[0]; if (c?.kind !== 'circle') return null; return { kind: dim.kind, c: c.g.c, r: c.g.r, value: dim.kind === 'dia' ? 2 * c.g.r : c.g.r }; }
  if (dim.kind === 'ang') {
    const [a, b] = items; if (a?.kind !== 'line' || b?.kind !== 'line') return null; const da = sub(a.g.b, a.g.a), db = sub(b.g.b, b.g.a); const den = cr(da, db); if (Math.abs(den) < 1e-12) return null;
    const s = cr(sub(b.g.a, a.g.a), db) / den; const O = add(a.g.a, mul(da, s)); const far = (g) => (len(sub(g.a, O)) > len(sub(g.b, O)) ? g.a : g.b);
    const r1 = unit(sub(far(a.g), O)), r2 = unit(sub(far(b.g), O)); const t = unit(sub(T, O)); const ang = (p, q) => Math.acos(Math.max(-1, Math.min(1, dot(p, q))));
    let pick = null; for (const s1 of [1, -1]) for (const s2 of [1, -1]) { const p = mul(r1, s1), q = mul(r2, s2); const A = ang(p, q); if (Math.abs(ang(p, t) + ang(t, q) - A) < 1e-6) pick = { p, q, A }; }
    if (!pick) pick = { p: r1, q: r2, A: ang(r1, r2) };
    return { kind: 'ang', O, r1: pick.p, r2: pick.q, value: pick.A * DEG, ends: [a.g, b.g] };
  }
  // linear
  if (items.length === 1) { const L = items[0]; if (L?.kind !== 'line') return null; return linear(L.g.a, L.g.b, dim.mode, T); }
  const [a, b] = items; if (!a || !b) return null;
  if (a.kind === 'line' && b.kind === 'line') { const d = unit(perp(sub(a.g.b, a.g.a))); const onA = clampOn(a.g, T), onB = clampOn(b.g, onA); return { ...linear(onA, onB, 'perp', T, d), value: Math.abs(dot(sub(onB, onA), d)) }; }
  if (a.kind === 'line' || b.kind === 'line') { const L = a.kind === 'line' ? a : b, Q = a.kind === 'line' ? b : a; const p = anchor(Q); const dir = unit(sub(L.g.b, L.g.a)); const foot = add(L.g.a, mul(dir, dot(sub(p, L.g.a), dir))); const onL = clampOn(L.g, foot); const d = unit(perp(dir)); return { ...linear(p, onL, 'perp', T, d), value: Math.abs(dot(sub(p, L.g.a), d)) }; }
  return linear(anchor(a), anchor(b), dim.mode, T);
}
function clampOn(g, q) { const e = sub(g.b, g.a); const L = dot(e, e); const t = L ? Math.max(0, Math.min(1, dot(sub(q, g.a), e) / L)) : 0; return add(g.a, mul(e, t)); }
function linear(p1, p2, mode, T, dPerp) {
  const m = mode === 'auto' ? autoMode(p1, p2, T) : mode; const d = m === 'h' ? [1, 0] : m === 'v' ? [0, 1] : m === 'perp' ? dPerp || unit(perp(sub(p2, p1))) : unit(sub(p2, p1));
  return { kind: 'lin', mode: m, p1, p2, d, value: Math.abs(dot(sub(p2, p1), d)) };
}

// ---------------- the text ----------------
export function formatValue(dim, M) {
  const dec = dim.dec ?? 2; let v = M.value.toFixed(dec); if (dim.zeros !== true && v.includes('.')) v = v.replace(/0+$/, '').replace(/\.$/, '');
  if (v === '-0') v = '0'; const pre = M.kind === 'dia' ? 'Ø' : M.kind === 'rad' ? 'R' : ''; const unitS = M.kind === 'ang' ? '°' : '';
  const tolF = (x) => { let s = (+x).toFixed(dec); if (dim.zeros !== true && s.includes('.')) s = s.replace(/0+$/, '').replace(/\.$/, ''); return s; };
  let tol = ''; if (dim.tol === 'sym') tol = ` ±${tolF(Math.abs(dim.up ?? 0))}${unitS}`; else if (dim.tol === 'dev') tol = ` +${tolF(Math.abs(dim.up ?? 0))}/-${tolF(Math.abs(dim.lo ?? 0))}`;
  return `${dim.pre || ''}${pre}${v}${unitS}${tol}${dim.suf || ''}`;
}
const W = { ' ': 0.278, '.': 0.278, ',': 0.278, '-': 0.333, '+': 0.584, '±': 0.584, '/': 0.278, 'Ø': 0.778, '°': 0.4, R: 0.722, '(': 0.333, ')': 0.333, x: 0.5, '×': 0.584 };
/** The width of a text in Helvetica at a cap height h (mm), near enough to centre it. */
export function textWidth(s, h) { let w = 0; for (const c of String(s)) w += W[c] ?? (/[0-9]/.test(c) ? 0.556 : /[A-Z]/.test(c) ? 0.667 : /[a-z]/.test(c) ? 0.53 : 0.6); return (w * h) / 0.718; }

// ---------------- on the paper ----------------
/** The dimension's lines, arrows and text on the paper. place(q) maps view coordinates to the paper, s is the view scale. */
export function dimPrims(dim, M, place, s, extra = {}) {
  const out = []; const H = DIM.h; const st = { w: DIM.w, layer: 'DIM', ...extra }; const L = (a, b) => out.push({ k: 'line', a, b, ...st });
  const arrow = (tip, dir) => { const b = sub(tip, mul(dir, DIM.arrow)), n = mul(perp(dir), DIM.half); out.push({ k: 'fill', pts: [tip, add(b, n), sub(b, n)], ...st }); };
  const text = String(formatValue(dim, M)); const T = place(dim.t); const tw = textWidth(text, H);
  const label = (at, dir) => { let a = Math.atan2(dir[1], dir[0]) * DEG; if (a > 90.001) a -= 180; else if (a <= -89.999) a += 180; const r = (a * Math.PI) / 180; const up = [-Math.sin(r), Math.cos(r)]; const p = add(at, mul(up, DIM.gap)); out.push({ k: 'text', p, h: H, s: text, rot: a, anchor: 'middle', ...st }); return { p, rot: a }; };
  if (M.kind === 'lin') {
    const P1 = place(M.p1), P2 = place(M.p2); const d = M.d; const nrm = perp(d); const o = dot(T, nrm); const F1 = add(P1, mul(nrm, o - dot(P1, nrm))), F2 = add(P2, mul(nrm, o - dot(P2, nrm)));
    for (const [P, F] of [[P1, F1], [P2, F2]]) { if (P.cut) continue; /* that end of the part is left out of a break view: no extension line */ const e = sub(F, P); const l = len(e); if (l > DIM.gap) { const u = unit(e); L(add(P, mul(u, DIM.gap)), add(F, mul(u, DIM.over))); } }
    const s1 = dot(F1, d), s2 = dot(F2, d); const [A, B] = s1 <= s2 ? [F1, F2] : [F2, F1]; const [cutA, cutB] = s1 <= s2 ? [P1.cut, P2.cut] : [P2.cut, P1.cut]; const span = Math.abs(s2 - s1); const ts = T.cut ? (dot(A, d) + dot(B, d)) / 2 : dot(T, d); // a value placed where the part is left out: in the middle of what shows
    if (cutA || cutB) { L(A, B); if (!cutA) arrow(A, mul(d, -1)); if (!cutB) arrow(B, d); } // one end at a break: the line runs into it with no arrow there
    else if (span > 2 * DIM.arrow + 1) { L(A, B); arrow(A, mul(d, -1)); arrow(B, d); } else { L(sub(A, mul(d, DIM.arrow + 3)), add(B, mul(d, DIM.arrow + 3))); arrow(A, d); arrow(B, mul(d, -1)); }
    if (ts < dot(A, d) - 1) L(add(A, mul(d, ts - dot(A, d) - tw / 2)), A); else if (ts > dot(B, d) + 1) L(B, add(B, mul(d, ts - dot(B, d) + tw / 2)));
    label(add(A, mul(d, ts - dot(A, d))), d);
  } else if (M.kind === 'dia' || M.kind === 'rad') {
    const C = place(M.c), R = M.r * s; let dir = sub(T, C); if (len(dir) < 1e-9) dir = [1, 0]; dir = unit(dir); const near = add(C, mul(dir, R)), outside = len(sub(T, C)) > R;
    if (M.kind === 'dia') { const farP = sub(C, mul(dir, R)); L(farP, outside ? T : near); arrow(near, dir); arrow(farP, mul(dir, -1)); }
    else { L(C, outside ? T : near); arrow(near, dir); }
    if (outside) { const side = dir[0] >= 0 ? 1 : -1; const end = add(T, [side * (tw + 1), 0]); L(T, end); out.push({ k: 'text', p: [T[0] + side * (tw / 2 + 0.5), T[1] + DIM.gap], h: H, s: text, rot: 0, anchor: 'middle', ...st }); }
    else out.push({ k: 'text', p: [T[0], T[1] + DIM.gap], h: H, s: text, rot: 0, anchor: 'middle', ...st });
  } else if (M.kind === 'ang') {
    const O = place(M.O); const rho = Math.max(2, len(sub(T, O))); const a0 = Math.atan2(M.r1[1], M.r1[0]) * DEG, a1 = Math.atan2(M.r2[1], M.r2[0]) * DEG; const ccw = cr(M.r1, M.r2) > 0; const [from, to] = ccw ? [a0, a1] : [a1, a0];
    out.push({ k: 'arc', c: O, r: rho, a0: from, a1: to, ...st }); const at = (a) => add(O, mul([Math.cos(a / DEG), Math.sin(a / DEG)], rho));
    arrow(at(from), [Math.sin(from / DEG), -Math.cos(from / DEG)]); arrow(at(to), [-Math.sin(to / DEG), Math.cos(to / DEG)]);
    for (const [r, g] of [[M.r1, M.ends[0]], [M.r2, M.ends[1]]]) { const far = Math.max(dot(sub(place(g.a), O), r), dot(sub(place(g.b), O), r)); if (far < rho - DIM.gap) L(add(O, mul(r, far + DIM.gap)), add(O, mul(r, rho + DIM.over))); }
    out.push({ k: 'text', p: [T[0], T[1] + DIM.gap], h: H, s: text, rot: 0, anchor: 'middle', ...st });
  }
  return out;
}
/** The box round a dimension's text on the paper, to pick it. */
export function textBox(p) { const w = textWidth(p.s, p.h); const r = ((p.rot || 0) * Math.PI) / 180; const c = Math.cos(r), sn = Math.sin(r); const x0 = p.anchor === 'middle' ? -w / 2 : 0; const pts = [[x0, -0.5], [x0 + w, -0.5], [x0 + w, p.h + 0.5], [x0, p.h + 0.5]].map(([x, y]) => [p.p[0] + x * c - y * sn, p.p[1] + x * sn + y * c]); return { x0: Math.min(...pts.map((q) => q[0])), y0: Math.min(...pts.map((q) => q[1])), x1: Math.max(...pts.map((q) => q[0])), y1: Math.max(...pts.map((q) => q[1])) }; }
