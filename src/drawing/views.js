// 2D drawings of a part: the sheet, its title block and the drawing views, as plain 2D primitives on the paper.
// The views are projected from the part as it is now, with hidden lines removed by the exact kernel (OpenCascade's
// HLR); a body that has no exact solid falls back to the mesh projection the DXF export uses (visible lines only).
// Paper coordinates are millimetres with y up, the origin at the lower left corner of the sheet (as in PDF and DXF).
// A view's place on the paper is where the part's origin lands: paper = (view.x + s·u, view.y + s·v), where u, v are
// the view's own 2D axes and s its scale, so views projected from one another stay lined up exactly.
import { brepOf, kernel, projectExact } from '../geom/kernel.js';
import { viewToEntities, VIEW_FRAMES } from '../io/dxf.js';

export const SHEETS = { A4: [297, 210], A3: [420, 297], A2: [594, 420], A1: [841, 594], A0: [1189, 841], Letter: [279.4, 215.9], Tabloid: [431.8, 279.4] };
export const SCALES = [10, 5, 2, 1, 0.5, 0.2, 0.1, 0.05, 0.02, 0.01];
export const scaleText = (s) => (s >= 1 ? `${+s.toFixed(3)}:1` : `1:${+(1 / s).toFixed(3)}`);
export function parseScale(t) { const m = /^\s*(\d+(?:\.\d+)?)\s*[:/]\s*(\d+(?:\.\d+)?)\s*$/.exec(String(t)); return m && +m[1] > 0 && +m[2] > 0 ? +m[1] / +m[2] : null; }

const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const neg = (a) => a.map((v) => -v);
const unit = (a) => { const l = Math.hypot(...a) || 1; return a.map((v) => v / l); };
/** Named orientations: n points from the part towards the viewer, x is the view's right. */
export const ORIENTS = {
  ...Object.fromEntries(Object.entries(VIEW_FRAMES).map(([k, F]) => [k, { n: F.n, x: F.x }])),
  Isometric: { n: unit([1, 1, 1]), x: unit([1, 0, -1]) },
};
export const ORIENT_NAMES = ['Front', 'Top', 'Right', 'Back', 'Bottom', 'Left', 'Isometric'];
/** The view placed on one side of its parent ('left' | 'right' | 'up' | 'down'). In first angle projection (ISO) the
 *  view of the part's right side goes on the left, in third angle (ANSI) on the right. */
export function projectedFrame(F, dir, projection) {
  const y = cross(F.n, F.x); const side = projection === 'third' ? dir : { left: 'right', right: 'left', up: 'down', down: 'up' }[dir];
  if (side === 'right') return { n: F.x, x: neg(F.n) };
  if (side === 'left') return { n: neg(F.x), x: F.n };
  if (side === 'up') return { n: y, x: F.x };
  return { n: neg(y), x: F.x };
}
export function orientName(F) { for (const k of ORIENT_NAMES) { const O = ORIENTS[k]; if (O.n.every((v, i) => Math.abs(v - F.n[i]) < 1e-6) && O.x.every((v, i) => Math.abs(v - F.x[i]) < 1e-6)) return k; } return null; }

// ---------------- projection ----------------
/** Points along a 2D curve, about `step` apart. */
export function samples(e, step) {
  const arcPts = (c, r, a0, a1) => { let sw = a1 - a0; while (sw <= 0) sw += 360; const n = Math.max(2, Math.ceil(((sw * Math.PI) / 180) * r / step)); const P = []; for (let i = 0; i <= n; i++) { const a = ((a0 + (sw * i) / n) * Math.PI) / 180; P.push([c[0] + r * Math.cos(a), c[1] + r * Math.sin(a)]); } return P; };
  if (e.type === 'line') { const n = Math.max(1, Math.ceil(Math.hypot(e.b[0] - e.a[0], e.b[1] - e.a[1]) / step)); const P = []; for (let i = 0; i <= n; i++) P.push([e.a[0] + ((e.b[0] - e.a[0]) * i) / n, e.a[1] + ((e.b[1] - e.a[1]) * i) / n]); return P; }
  if (e.type === 'circle') return arcPts(e.c, e.r, 0, 360);
  if (e.type === 'arc') return arcPts(e.c, e.r, e.a0, e.a1);
  const P = e.closed ? [...e.pts, e.pts[0]] : e.pts; const out = [P[0]];
  for (let i = 1; i < P.length; i++) { const a = P[i - 1], b = P[i]; const n = Math.max(1, Math.ceil(Math.hypot(b[0] - a[0], b[1] - a[1]) / step)); for (let k = 1; k <= n; k++) out.push([a[0] + ((b[0] - a[0]) * k) / n, a[1] + ((b[1] - a[1]) * k) / n]); }
  return out;
}
/** A polyline that is really straight (a circle seen edge on) becomes a line. */
function straighten(e) {
  if (e.type !== 'poly' || e.closed) return e; const P = e.pts; let a = P[0], b = P[0], best = 0;
  for (const p of P) { const d = Math.hypot(p[0] - a[0], p[1] - a[1]); if (d > best) { best = d; b = p; } }
  for (const p of P) { const d = Math.hypot(p[0] - b[0], p[1] - b[1]); if (d > best) { best = d; a = p; } }
  if (best < 1e-9) return null; const dx = (b[0] - a[0]) / best, dy = (b[1] - a[1]) / best;
  for (const p of P) if (Math.abs((p[0] - a[0]) * dy - (p[1] - a[1]) * dx) > 1e-6 * Math.max(1, best)) return e;
  return { type: 'line', a, b };
}
/** Arcs of one circle that together go all round it become that circle (the kernel splits circles in halves). */
function wholeCircles(ents) {
  const groups = new Map(); const key = (e) => `${e.c[0].toFixed(4)},${e.c[1].toFixed(4)},${e.r.toFixed(4)}`;
  for (const e of ents) if (e.type === 'arc') { const k = key(e); if (!groups.has(k)) groups.set(k, []); groups.get(k).push(e); }
  const gone = new Set(); const add = [];
  for (const arcs of groups.values()) { if (arcs.length < 2) continue; let sw = 0; for (const e of arcs) { let d = e.a1 - e.a0; while (d <= 0) d += 360; sw += d; } if (Math.abs(sw - 360) < 0.01) { arcs.forEach((e) => gone.add(e)); add.push({ type: 'circle', c: arcs[0].c, r: arcs[0].r }); } }
  return gone.size ? ents.filter((e) => !gone.has(e)).concat(add) : ents;
}
export function bounds(ents) {
  let u0 = Infinity, v0 = Infinity, u1 = -Infinity, v1 = -Infinity; const add = (p) => { u0 = Math.min(u0, p[0]); v0 = Math.min(v0, p[1]); u1 = Math.max(u1, p[0]); v1 = Math.max(v1, p[1]); };
  for (const e of ents) { if (e.type === 'line') { add(e.a); add(e.b); } else if (e.type === 'poly') e.pts.forEach(add); else samples(e, Math.max(e.r / 8, 1e-3)).forEach(add); }
  return isFinite(u0) ? { u0, v0, u1, v1 } : { u0: -10, v0: -10, u1: 10, v1: 10 };
}
/** Drops curves that lie on top of ones kept before them: a back edge right behind a front edge, the hidden copy of a
 *  visible edge, or the same edge reported twice. `over` are curves already drawn that also cover. */
export function dropCovered(ents, tol, over = []) {
  const cell = tol * 40; const grid = new Map(); const key = (x, y) => `${Math.floor(x / cell)},${Math.floor(y / cell)}`;
  const addSegs = (e) => { const P = samples(e, cell / 2); for (let i = 1; i < P.length; i++) { const a = P[i - 1], b = P[i]; const k = key((a[0] + b[0]) / 2, (a[1] + b[1]) / 2); let l = grid.get(k); if (!l) grid.set(k, (l = [])); l.push([a, b]); } };
  const near = (p) => { const cx = Math.floor(p[0] / cell), cy = Math.floor(p[1] / cell); for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) { const l = grid.get(`${cx + dx},${cy + dy}`); if (!l) continue; for (const [a, b] of l) { const ex = b[0] - a[0], ey = b[1] - a[1]; const L = ex * ex + ey * ey; const t = L ? Math.max(0, Math.min(1, ((p[0] - a[0]) * ex + (p[1] - a[1]) * ey) / L)) : 0; if (Math.hypot(a[0] + ex * t - p[0], a[1] + ey * t - p[1]) <= tol) return true; } } return false; };
  for (const e of over) addSegs(e);
  const out = []; for (const e of ents) { if (samples(e, cell / 2).every(near)) continue; out.push(e); addSegs(e); }
  return out;
}
/** The box of the bodies' drawn triangles seen along F: what a view keeps while its exact projection is worked out in the
 *  build worker (within the triangles' sag of the projected box on curved outlines, exact on flat ones). */
export function meshBox(bodies, F) {
  const y = cross(F.n, F.x); let u0 = Infinity, v0 = Infinity, u1 = -Infinity, v1 = -Infinity;
  for (const b of bodies) { const p = b.geom.attributes.position?.array || []; for (let i = 0; i + 2 < p.length; i += 3) { const u = p[i] * F.x[0] + p[i + 1] * F.x[1] + p[i + 2] * F.x[2], v = p[i] * y[0] + p[i + 1] * y[1] + p[i + 2] * y[2]; if (u < u0) u0 = u; if (u > u1) u1 = u; if (v < v0) v0 = v; if (v > v1) v1 = v; } }
  return u0 <= u1 ? { u0, v0, u1, v1 } : { u0: -10, v0: -10, u1: 10, v1: 10 };
}
/** The part seen along F = {n, x}: { vis, hid, tan, box }. bodies: [{geom}]; topo(b): its mesh topology (fallback only). */
export function projectBodies(bodies, F, topo) {
  const exact = []; let mesh = []; for (const b of bodies) { const X = brepOf(b.geom); if (X && kernel()) exact.push(X); else mesh.push(b); }
  let vis = [], hid = [], tan = [];
  if (exact.length) { try { const r = projectExact(exact, F.n, F.x); vis = r.visible; hid = r.hidden; tan = r.tangent; } catch (e) { console.warn('drawing view: exact projection failed, using the mesh', e); mesh = bodies; vis = []; hid = []; tan = []; } }
  if (mesh.length) { const y = cross(F.n, F.x); vis = vis.concat(viewToEntities(mesh, mesh.map(topo), { frame: { n: F.n, x: F.x, y } })); }
  const clean = (l) => wholeCircles(l.map(straighten).filter(Boolean));
  vis = clean(vis); hid = clean(hid); tan = clean(tan);
  const box = bounds([...vis, ...hid, ...tan]); const tol = Math.max(1e-4, Math.hypot(box.u1 - box.u0, box.v1 - box.v0) * 2e-5);
  vis = dropCovered(vis, tol); tan = dropCovered(tan, tol, vis); hid = dropCovered(hid, tol, [...vis, ...tan]);
  return { vis, hid, tan, box };
}

// ---------------- the drawing document ----------------
export function newDrawing(doc) {
  const m = doc.material; const material = typeof m === 'string' ? m : m?.name || '';
  return { sheet: { size: 'A3', orient: 'Landscape', scale: 1, projection: 'first', title: doc.name || '', number: '', material, drawn: '', date: new Date().toISOString().slice(0, 10) }, views: [], dims: [], nextId: 1, pages: 1 };
}
/** The sheet (page) a view is on, from 0; a drawing has dr.pages sheets, all with the same format and title block. */
export const pageOf = (v) => v.page || 0;
export const pageCount = (dr) => Math.max(1, dr.pages || 1);
export function sheetSize(sheet) { const [a, b] = SHEETS[sheet.size] || SHEETS.A3; return sheet.orient === 'Portrait' ? [b, a] : [a, b]; }
export const MARGIN = 10; export const TB = { w: 170, h: 30 };
/** The scale a view is drawn at: a projected view always takes its parent's. */
export function viewScale(dr, v) { const p = v.parent != null && dr.views.find((w) => w.id === v.parent); if (p) return viewScale(dr, p); return v.scale ?? dr.sheet.scale; }
/** A projected view stays lined up with its parent: only the free direction is its own. */
export function alignViews(dr) {
  const byId = new Map(dr.views.map((v) => [v.id, v])); const done = new Set();
  const fix = (v) => { if (done.has(v.id)) return; done.add(v.id); const p = byId.get(v.parent); if (!p) { delete v.parent; delete v.dir; return; } fix(p); if (v.dir === 'left' || v.dir === 'right') v.y = p.y; else v.x = p.x; };
  for (const v of dr.views) fix(v);
  for (const v of dr.views) if (v.parent != null && byId.has(v.parent)) { const p = byId.get(v.parent); if (pageOf(v) !== pageOf(p)) { if (p.page) v.page = p.page; else delete v.page; } } // a projected view stays on its parent's sheet
  for (const v of dr.views) if (v.detail) { const src = byId.get(v.detail.of); if (src) { v.n = src.n; v.xAxis = src.xAxis; } } // a detail looks the way its view does
}
/** A view's box on the paper. */
export function paperBox(dr, v, G) { const s = viewScale(dr, v); return { x0: v.x + s * G.box.u0, y0: v.y + s * G.box.v0, x1: v.x + s * G.box.u1, y1: v.y + s * G.box.v1 }; }

/** Front, top and right views laid out on the sheet, at the largest standard scale that fits. geo(F) projects a frame. */
export function standardViews(dr, geo, gap = 20) {
  const proj = dr.sheet.projection; const F = ORIENTS.Front; const T = projectedFrame(F, proj === 'third' ? 'up' : 'down', proj); const R = projectedFrame(F, proj === 'third' ? 'right' : 'left', proj);
  const [W, H] = sheetSize(dr.sheet); const gF = geo(F), gT = geo(T), gR = geo(R);
  const fw = gF.box.u1 - gF.box.u0, fh = gF.box.v1 - gF.box.v0, th = gT.box.v1 - gT.box.v0, rw = gR.box.u1 - gR.box.u0;
  const availW = W - 2 * MARGIN - 3 * gap, availH = H - 2 * MARGIN - TB.h - 3 * gap;
  const fit = Math.min(availW / Math.max(1e-6, fw + rw), availH / Math.max(1e-6, fh + th)); const s = SCALES.find((k) => k <= fit) ?? SCALES[SCALES.length - 1];
  const totW = s * (fw + rw) + gap, totH = s * (fh + th) + gap; const cx = W / 2, cy = MARGIN + TB.h + (H - 2 * MARGIN - TB.h) / 2;
  // the front view's box, with the right view beside it and the top view above or below it
  const fx0 = proj === 'third' ? cx - totW / 2 : cx - totW / 2 + s * rw + gap; const fy0 = proj === 'third' ? cy - totH / 2 : cy - totH / 2 + s * th + gap;
  const id = () => dr.nextId++;
  const front = { id: id(), name: 'Front', n: F.n, xAxis: F.x, hidden: true, tangent: true }; front.x = fx0 - s * gF.box.u0; front.y = fy0 - s * gF.box.v0;
  const top = { id: id(), name: 'Top', n: T.n, xAxis: T.x, parent: front.id, dir: proj === 'third' ? 'up' : 'down', hidden: true, tangent: true };
  top.x = front.x; top.y = proj === 'third' ? fy0 + s * fh + gap - s * gT.box.v0 : fy0 - gap - s * gT.box.v1;
  const right = { id: id(), name: 'Right', n: R.n, xAxis: R.x, parent: front.id, dir: proj === 'third' ? 'right' : 'left', hidden: true, tangent: true };
  right.y = front.y; right.x = proj === 'third' ? fx0 + s * fw + gap - s * gR.box.u0 : fx0 - gap - s * gR.box.u1;
  return { scale: s, views: [front, top, right] };
}
export const frameOf = (v) => ({ n: v.n, x: v.xAxis });

// ---------------- the sheet as primitives ----------------
// {k:'line', a, b, w, dash?} {k:'circle', c, r, w} {k:'arc', c, r, a0, a1, w} {k:'poly', pts, closed, w} {k:'text', p, h, s, bold?}
// w: line width in mm; layer: 'VISIBLE' | 'HIDDEN' | 'TANGENT' | 'SHEET' for DXF.
export const WIDTH = { vis: 0.5, hid: 0.25, tan: 0.18, border: 0.7, frame: 0.35, thin: 0.25 };
export const DASH = [3, 1.5];
function place(e, x, y, s) {
  const m = (p) => [x + s * p[0], y + s * p[1]];
  if (e.type === 'line') return { k: 'line', a: m(e.a), b: m(e.b) };
  if (e.type === 'circle') return { k: 'circle', c: m(e.c), r: s * e.r };
  if (e.type === 'arc') return { k: 'arc', c: m(e.c), r: s * e.r, a0: e.a0, a1: e.a1 };
  return { k: 'poly', pts: e.pts.map(m), closed: !!e.closed };
}
/** One view's curves on the paper. */
export function viewPrims(dr, v, G) {
  const s = viewScale(dr, v); const out = [];
  if (v.hidden !== false) for (const e of G.hid) out.push({ ...place(e, v.x, v.y, s), w: WIDTH.hid, dash: true, layer: 'HIDDEN' });
  if (v.tangent !== false) for (const e of G.tan) out.push({ ...place(e, v.x, v.y, s), w: WIDTH.tan, layer: 'TANGENT' });
  for (const e of G.vis) out.push({ ...place(e, v.x, v.y, s), w: WIDTH.vis, layer: 'VISIBLE' });
  return out;
}
/** Border, title block and projection symbol. */
export function sheetPrims(dr, page = 0) {
  const S = dr.sheet; const [W, H] = sheetSize(S); const out = []; const L = (a, b, w = WIDTH.frame) => out.push({ k: 'line', a, b, w, layer: 'SHEET' }); const T = (x, y, h, s, bold) => out.push({ k: 'text', p: [x, y], h, s: String(s ?? ''), bold, layer: 'SHEET' });
  const rect = (x0, y0, x1, y1, w) => { L([x0, y0], [x1, y0], w); L([x1, y0], [x1, y1], w); L([x1, y1], [x0, y1], w); L([x0, y1], [x0, y0], w); };
  rect(MARGIN, MARGIN, W - MARGIN, H - MARGIN, WIDTH.border);
  const x0 = W - MARGIN - TB.w, y0 = MARGIN, x1 = W - MARGIN, y1 = MARGIN + TB.h; rect(x0, y0, x1, y1, WIDTH.border);
  const r1 = y0 + 9, r2 = y0 + 18; L([x0, r1], [x1, r1]); L([x0, r2], [x1, r2]);
  const cellText = (cx, cy, label, val, h = 3) => { T(cx + 1.5, cy - 2.6, 1.8, label); T(cx + 1.5, cy - 2.6 - 1.4 - h, h, val, h > 3); };
  // top row: title | drawing number
  L([x0 + 110, r2], [x0 + 110, y1]); cellText(x0, y1, 'TITLE', S.title, 4.5); cellText(x0 + 110, y1, 'DWG NO.', S.number, 3.5);
  // middle row: material | drawn by | date
  L([x0 + 70, r1], [x0 + 70, r2]); L([x0 + 115, r1], [x0 + 115, r2]); cellText(x0, r2, 'MATERIAL', S.material); cellText(x0 + 70, r2, 'DRAWN', S.drawn); cellText(x0 + 115, r2, 'DATE', S.date);
  // bottom row: scale | size | units | projection | sheet
  for (const dx of [30, 55, 80, 115]) L([x0 + dx, y0], [x0 + dx, r1]);
  cellText(x0, r1, 'SCALE', scaleText(S.scale)); cellText(x0 + 30, r1, 'SIZE', S.size); cellText(x0 + 55, r1, 'UNITS', 'mm'); cellText(x0 + 115, r1, 'SHEET', `${page + 1} OF ${pageCount(dr)}`);
  { // projection symbol: a truncated cone and its end view
    const cy = y0 + 3.2, h1 = 2, h2 = 1, tw = 7; const third = S.projection === 'third'; const tx = third ? x0 + 96 : x0 + 88, ccx = third ? x0 + 90 : x0 + 101; const w = WIDTH.thin;
    out.push({ k: 'line', a: [tx, cy - h2], b: [tx + tw, cy - h1], w, layer: 'SHEET' }, { k: 'line', a: [tx + tw, cy - h1], b: [tx + tw, cy + h1], w, layer: 'SHEET' }, { k: 'line', a: [tx + tw, cy + h1], b: [tx, cy + h2], w, layer: 'SHEET' }, { k: 'line', a: [tx, cy + h2], b: [tx, cy - h2], w, layer: 'SHEET' });
    out.push({ k: 'circle', c: [ccx, cy], r: h1, w, layer: 'SHEET' }, { k: 'circle', c: [ccx, cy], r: h2, w, layer: 'SHEET' });
    T(x0 + 81.5, y0 + 6.6, 1.6, third ? 'THIRD ANGLE' : 'FIRST ANGLE');
  }
  return out;
}


// ---------------- detail views ----------------
// A detail view is a circle of another view drawn larger: { detail: { of: view id, c: [u, v], r }, label, scale }, where
// c and r are in that view's own 2D coordinates (part millimetres), so the circle stays on the same spot of the part.
// Its x, y follow the same rule as any view (where the part's origin would land), so dimensions work in it unchanged.
const inCircle = (p, C, R) => Math.hypot(p[0] - C[0], p[1] - C[1]) <= R * (1 + 1e-9);
function clipSeg(a, b, C, R) {
  const d = [b[0] - a[0], b[1] - a[1]], f = [a[0] - C[0], a[1] - C[1]]; const A = d[0] * d[0] + d[1] * d[1]; if (A < 1e-24) return inCircle(a, C, R) ? [0, 1] : null;
  const B = 2 * (f[0] * d[0] + f[1] * d[1]), K = f[0] * f[0] + f[1] * f[1] - R * R; const disc = B * B - 4 * A * K; if (disc <= 0) return null;
  const q = Math.sqrt(disc); const t0 = Math.max(0, (-B - q) / (2 * A)), t1 = Math.min(1, (-B + q) / (2 * A)); return t1 - t0 > 1e-9 ? [t0, t1] : null;
}
/** Pieces of a counter-clockwise arc [a0, a0 + sw] (degrees) inside [s0, s0 + w]. */
function arcOverlap(a0, sw, s0, w) {
  const out = []; for (const k of [-720, -360, 0, 360, 720]) { const lo = Math.max(a0, s0 + k), hi = Math.min(a0 + sw, s0 + k + w); if (hi - lo > 1e-7) out.push([lo, hi]); }
  return out;
}
/** The parts of 2D curves inside the circle (C, R). */
export function clipToCircle(ents, C, R) {
  const out = []; const lerp = (a, b, t) => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
  for (const e of ents) {
    if (e.type === 'line') { const t = clipSeg(e.a, e.b, C, R); if (t) out.push({ type: 'line', a: lerp(e.a, e.b, t[0]), b: lerp(e.a, e.b, t[1]) }); continue; }
    if (e.type === 'circle' || e.type === 'arc') {
      const d = Math.hypot(e.c[0] - C[0], e.c[1] - C[1]); const full = e.type === 'circle'; let a0 = full ? 0 : e.a0, sw = full ? 360 : e.a1 - e.a0; while (sw <= 0) sw += 360;
      if (d + e.r <= R) { out.push(e); continue; } if (d >= e.r + R || d + R <= e.r) continue;
      const phi = (Math.atan2(C[1] - e.c[1], C[0] - e.c[0]) * 180) / Math.PI; const al = (Math.acos(Math.max(-1, Math.min(1, (d * d + e.r * e.r - R * R) / (2 * d * e.r)))) * 180) / Math.PI;
      if (full) { out.push({ type: 'arc', c: e.c, r: e.r, a0: phi - al, a1: phi + al }); continue; }
      for (const [lo, hi] of arcOverlap(a0, sw, phi - al, 2 * al)) out.push({ type: 'arc', c: e.c, r: e.r, a0: lo, a1: hi });
      continue;
    }
    if (e.type === 'poly') { // runs of the polyline that stay inside
      const P = e.closed ? [...e.pts, e.pts[0]] : e.pts; let run = null; const flush = () => { if (run && run.length > 1) out.push(run.length === 2 ? { type: 'line', a: run[0], b: run[1] } : { type: 'poly', pts: run, closed: false }); run = null; };
      for (let i = 1; i < P.length; i++) { const t = clipSeg(P[i - 1], P[i], C, R); if (!t) { flush(); continue; } const a = lerp(P[i - 1], P[i], t[0]), b = lerp(P[i - 1], P[i], t[1]); if (run && t[0] < 1e-9) run.push(b); else { flush(); run = [a, b]; } if (t[1] < 1 - 1e-9) flush(); }
      flush();
    }
  }
  return out;
}
/** The view's projection cut down to the detail circle. */
export function detailGeo(G, det) {
  const C = det.c, R = det.r; return { vis: clipToCircle(G.vis, C, R), hid: clipToCircle(G.hid, C, R), tan: clipToCircle(G.tan, C, R), box: { u0: C[0] - R, v0: C[1] - R, u1: C[0] + R, v1: C[1] + R } };
}
/** The next free detail letter: A, B, ... Z, AA, ... */
export function nextDetailLabel(dr) { const used = new Set(dr.views.filter((v) => v.detail).map((v) => v.label)); for (let i = 0; ; i++) { const L = i < 26 ? String.fromCharCode(65 + i) : String.fromCharCode(65 + Math.floor(i / 26) - 1) + String.fromCharCode(65 + (i % 26)); if (!used.has(L)) return L; } }
/** The detail scale offered first: the standard scale nearest to twice the view's. */
export function detailScale(s) { const want = 2 * s; return SCALES.reduce((b, k) => (Math.abs(Math.log(k / want)) < Math.abs(Math.log(b / want)) ? k : b), SCALES[0]); }
/** Where the letter goes on the view a detail is taken from, in that view's coordinates: where it was dragged (detail.lp),
 *  else just outside the top right of the area. */
export const detailLetterAt = (det) => det.lp || [det.c[0] + det.r * Math.SQRT1_2, det.c[1] + det.r * Math.SQRT1_2];
/** Only the letter on the view a detail is taken from (it carries mark: the detail's id, so it can be dragged), and the
 *  circle with the title under it around the detail itself. */
export function detailMarks(dr, v) {
  const out = []; if (!v.detail) return out; const src = dr.views.find((w) => w.id === v.detail.of); const { c, r } = v.detail; const st = { w: WIDTH.thin, layer: 'DIM' };
  if (src) { const s0 = viewScale(dr, src); const L = detailLetterAt(v.detail); out.push({ k: 'text', p: [src.x + s0 * L[0], src.y + s0 * L[1] - 2.5], h: 5, s: v.label || '', bold: true, anchor: 'middle', layer: 'DIM', mark: v.id, page: pageOf(src) }); }
  const s = viewScale(dr, v); const cc = [v.x + s * c[0], v.y + s * c[1]], rr = s * r;
  out.push({ k: 'circle', c: cc, r: rr, ...st, page: pageOf(v) });
  out.push({ k: 'text', p: [cc[0], cc[1] - rr - 7], h: 3.5, s: `DETAIL ${v.label || ''}`, bold: true, anchor: 'middle', layer: 'DIM', page: pageOf(v) }, { k: 'text', p: [cc[0], cc[1] - rr - 12], h: 2.5, s: `SCALE ${scaleText(s)}`, anchor: 'middle', layer: 'DIM', page: pageOf(v) });
  return out;
}

// ---------------- break views ----------------
// A long part drawn shorter: v.brk = { axis: 'h' | 'v', a, b, keep: 'both' | 'start' | 'end' } in the view's own 2D
// coordinates (part millimetres) along u ('h') or v ('v'). 'both' leaves out what lies between a and b and draws the two
// ends BREAK_GAP mm apart on the paper; 'start' keeps only up to a (the left or bottom end), 'end' only from b on.
// Dimensions still measure the part itself: a point in the part left out is drawn at the break (cut: true).
export const BREAK_GAP = 8;
const along = (brk) => (brk.axis === 'v' ? 1 : 0);
/** forward(q): a view point as drawn (with q.cut when it lies in a part left out); back(q): the drawn point to the view. */
export function breakMap(brk, s) {
  const i = along(brk), g = BREAK_GAP / s, keep = brk.keep || 'both'; const a = keep === 'both' ? Math.min(brk.a, brk.b) : brk.a, b = keep === 'both' ? Math.max(brk.a, brk.b) : brk.b; // one end kept: a is where the start stops, b where the end begins
  const set = (q, c, cut) => { const r = q.slice(); r[i] = c; if (cut) r.cut = true; return r; };
  const forward = (q) => { const c = q[i];
    if (keep === 'start') return c <= a ? q : set(q, a + g * 0.6, true);
    if (keep === 'end') return c >= b ? q : set(q, b - g * 0.6, true);
    return c <= a ? q : c >= b ? set(q, c - (b - a) + g) : set(q, a + g / 2, true); };
  const back = (q) => { const c = q[i]; if (keep !== 'both' || c <= a) return q; return c >= a + g ? set(q, c + (b - a) - g) : q; };
  return { forward, back, a, b, g, keep, i };
}
function clipAlong(ents, i, lo, hi) {
  const out = []; const lerp = (p, q, t) => [p[0] + (q[0] - p[0]) * t, p[1] + (q[1] - p[1]) * t];
  const seg = (p, q) => { const c0 = p[i], c1 = q[i]; let t0 = 0, t1 = 1; const d = c1 - c0; if (Math.abs(d) < 1e-12) return c0 >= lo && c0 <= hi ? [0, 1] : null;
    const ta = (lo - c0) / d, tb = (hi - c0) / d; t0 = Math.max(t0, Math.min(ta, tb)); t1 = Math.min(t1, Math.max(ta, tb)); return t1 - t0 > 1e-9 ? [t0, t1] : null; };
  const polyRuns = (P) => { let run = null; const flush = () => { if (run && run.length > 1) out.push(run.length === 2 ? { type: 'line', a: run[0], b: run[1] } : { type: 'poly', pts: run, closed: false }); run = null; };
    for (let k = 1; k < P.length; k++) { const t = seg(P[k - 1], P[k]); if (!t) { flush(); continue; } const a = lerp(P[k - 1], P[k], t[0]), b = lerp(P[k - 1], P[k], t[1]); if (run && t[0] < 1e-9) run.push(b); else { flush(); run = [a, b]; } if (t[1] < 1 - 1e-9) flush(); } flush(); };
  for (const e of ents) {
    if (e.type === 'line') { const t = seg(e.a, e.b); if (t) out.push({ type: 'line', a: lerp(e.a, e.b, t[0]), b: lerp(e.a, e.b, t[1]) }); continue; }
    if (e.type === 'poly') { polyRuns(e.closed ? [...e.pts, e.pts[0]] : e.pts); continue; }
    const B = bounds([e]); const m0 = i ? B.v0 : B.u0, m1 = i ? B.v1 : B.u1; if (m0 >= lo && m1 <= hi) { out.push(e); continue; } if (m1 < lo || m0 > hi) continue;
    polyRuns(samples(e, Math.max(e.r / 60, 1e-3))); // a circle or arc cut by the break: drawn as a fine polyline
  }
  return out;
}
const moveAlong = (e, i, d) => { if (!d) return e; const m = (p) => { const r = p.slice(); r[i] += d; return r; }; if (e.type === 'line') return { ...e, a: m(e.a), b: m(e.b) }; if (e.type === 'poly') return { ...e, pts: e.pts.map(m) }; return { ...e, c: m(e.c) }; };
/** The view's projection with the break applied, as drawn (box included). */
export function breakGeo(G, brk, s) {
  const M = breakMap(brk, s); const { i, a, b, g, keep } = M; const doList = (L) => {
    if (keep === 'start') return clipAlong(L, i, -Infinity, a); if (keep === 'end') return clipAlong(L, i, b, Infinity);
    return [...clipAlong(L, i, -Infinity, a), ...clipAlong(L, i, b, Infinity).map((e) => moveAlong(e, i, g - (b - a)))]; };
  const vis = doList(G.vis), hid = doList(G.hid), tan = doList(G.tan); const box = bounds([...vis, ...hid, ...tan]);
  return { vis, hid, tan, box, raw: G };
}
/** The wavy break lines of a view on the paper. G: the view as drawn. */
export function breakPrims(dr, v, G) {
  if (!v.brk) return []; const s = viewScale(dr, v); const M = breakMap(v.brk, s); const { i, a, b, g, keep } = M; const o = 1 - i; const out = [];
  const lo = (o ? G.box.v0 : G.box.u0) - 3 / s, hi = (o ? G.box.v1 : G.box.u1) + 3 / s; const amp = 1.6 / s, n = 24;
  const wave = (c) => { const pts = []; for (let k = 0; k <= n; k++) { const t = k / n; const q = [0, 0]; q[o] = lo + (hi - lo) * t; q[i] = c + amp * Math.sin(t * Math.PI * 4); pts.push([v.x + s * q[0], v.y + s * q[1]]); } out.push({ k: 'poly', pts, closed: false, w: WIDTH.thin, layer: 'VISIBLE' }); };
  if (keep === 'start') wave(a); else if (keep === 'end') wave(b); else { wave(a); wave(a + g); }
  return out;
}
