// Drawing tab: a 2D drawing sheet of the part, in the same window (no separate drawing document). The sheet covers the
// 3D view while the tab is open; the views on it are projected from the part as it is now, so they follow every change.
// The geometry and layout are in src/drawing/views.js; this file is the sheet on screen, its PropertyManagers and output.
import * as THREE from 'three';
import { dialog, toast, showMenu } from './widgets.js';
import { SCALES, scaleText, parseScale, ORIENTS, ORIENT_NAMES, SHEETS, projectedFrame, orientName, projectBodies, meshBox, newDrawing, sheetSize, viewScale, alignViews, paperBox, standardViews, frameOf, viewPrims, sheetPrims, DASH, detailGeo, detailMarks, breakGeo, breakMap, breakPrims, pageOf, pageCount, detailLetterAt, nextDetailLabel, detailScale, MARGIN, TB } from '../drawing/views.js';
import { pickItem, sameItem, linkItem, resolveItem, dimKind, measure, dimPrims, textBox, formatValue } from '../drawing/dims.js';
import { writePDF } from '../io/pdf.js';
import { writeDXF } from '../io/dxf.js';
import { saveOutput } from '../io/files.js';

export const DRAWING_TAB = [
  [{ big: 'drwSheet' }],
  [{ big: 'drwStd3' }, { big: 'drwModel' }, { big: 'drwProj' }, { big: 'drwDetail' }, { big: 'drwBreak' }],
  [{ big: 'drwDim' }],
  [{ big: 'drwPDF' }, { big: 'drwDXF' }],
];
const esc = (t) => String(t).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
const f3 = (v) => { const r = Math.round(v * 1000) / 1000; return Object.is(r, -0) ? 0 : r; };
const CURRENT = 'Current 3D view';
const DETAIL_SCALES = [20, 10, 8, 5, 4, 3, 2.5, 2, 1.5, 1, 0.5, 0.25, 0.2, 0.1]; // details also take the in-between scales, to fit the paper there is

export class DrawingUI {
  constructor(app) { this.app = app; this.geoCache = new WeakMap(); this.ctxIds = new WeakMap(); this.nCtx = 0; this.sel = null; this.place = null; this.cam = null; this.page = 0; this.key = ''; this.el = null; this.installCommands(); }
  get doc() { return this.app.doc; }
  /** The document's drawing, created on first use. */
  get data() { const D = this.doc; if (!D.drawing) D.drawing = newDrawing(D); if (!D.drawing.dims) D.drawing.dims = []; return D.drawing; }
  installCommands() {
    const C = this.app.commands; const def = (id, o) => (C[id] = { icon: id, group: 'Drawing', ...o }); const part = () => !this.doc.isAssembly; const hasViews = () => part() && this.doc.drawing?.views.length > 0;
    def('drwSheet', { label: 'Sheet Format', tip: 'Sheet size, scale, projection (first or third angle) and the title block.', enabled: part, run: () => { this.show(); this.openSheet(); } });
    def('drwStd3', { label: 'Standard 3 View', tip: 'Front, top and right views of the part, lined up, at a standard scale that fits the sheet.', enabled: part, run: () => { this.show(); this.addStandard(); } });
    def('drwModel', { label: 'Model View', tip: 'One view of the part: a standard view, isometric, or the direction of the 3D view.', enabled: part, run: () => { this.show(); this.openModelView(); } });
    def('drwProj', { label: 'Projected View', tip: 'Views lined up with a view on the sheet: top, bottom, left, right or back. On an empty sheet, pick any of front, top, bottom, left, right, back and isometric.', enabled: part, run: () => { this.show(); this.openProjected(); } });
    def('drwDetail', { label: 'Detail View', tip: 'A circle of a view drawn larger: click the middle of the area, then the edge of the circle, then where the detail goes.', enabled: hasViews, active: () => !!(this.detailTool || this.place?.detail), run: () => { this.show(); this.startDetail(); } });
    def('drwBreak', { label: 'Break View', tip: 'Draw a long part shorter: leave out its middle, or keep only one end. Dimensions keep the true sizes.', enabled: hasViews, run: () => { this.show(); this.startBreak(); } });
    def('drwDim', { label: 'Smart Dimension', tip: 'Click a line for its length, a circle for its diameter, an arc for its radius, or two items for the distance or angle between them; then click where the dimension goes.', enabled: hasViews, run: () => { this.show(); this.startDim(); } });
    def('drwPDF', { label: 'Save PDF', tip: 'The sheet as a PDF, at its true size for printing.', enabled: hasViews, run: () => this.savePDF() });
    def('drwDXF', { label: 'Save DXF', tip: 'The drawing as a DXF: the sheet as drawn, or the views alone at full size.', enabled: hasViews, run: () => this.openDXF() });
  }
  show() { const A = this.app; if (A.edit) A.exitSketch(true); if (A.ribbon.tab !== 'Drawing') A.ribbon.setTab('Drawing'); }
  active() { const A = this.app; return !!A.doc && !A.doc.isAssembly && !A.edit && !A.edit3d && A.ribbon.tab === 'Drawing'; }
  /** Called whenever the CommandManager is drawn: shows or hides the sheet and brings it up to date. */
  sync() {
    const on = this.active(); if (on && !this.el) this.mount(); if (!this.el) return;
    this.el.classList.toggle('hidden', !on); document.getElementById('viewport')?.classList.toggle('drawing-on', on);
    if (on) this.render();
  }
  changed() { this.doc.dirty = true; this.app.autosave(); this.app.refreshUI(); }

  // ---------- projection ----------
  ctxId() { const c = this.app.ctx; if (!c) return 0; if (!this.ctxIds.has(c)) this.ctxIds.set(c, ++this.nCtx); return this.ctxIds.get(c); }
  /** The part seen along a frame, worked out once per rebuild. */
  geoFrame(F) {
    const ctx = this.app.ctx; const none = { vis: [], hid: [], tan: [], box: { u0: -10, v0: -10, u1: 10, v1: 10 } }; if (!ctx) return none;
    let m = this.geoCache.get(ctx); if (!m) this.geoCache.set(ctx, (m = new Map()));
    const k = [...F.n, ...F.x].map((v) => v.toFixed(9)).join(); if (m.has(k)) return m.get(k);
    const bodies = (ctx.bodies || []).filter((b) => !b.hidden); let G = none;
    if (bodies.length && ctx._wjson && this.app.buildWorker && !this.app.buildWorker.broken) return this.fromWorker(ctx, m, k, F, bodies);
    if (bodies.length) { try { G = projectBodies(bodies, F, (b) => ctx.topo(b)); } catch (e) { console.warn('drawing view', e); } }
    m.set(k, G); return G;
  }
  /** Build in Background: a build from the worker has no exact solids here, so its views are projected there (hidden lines
   *  and all, off the screen's thread). Until the answer comes the view is empty, with its size from the drawn triangles,
   *  and is drawn when it comes. Requests made together go together. */
  fromWorker(ctx, m, k, F, bodies) {
    const P = this.pend || (this.pend = new WeakMap()); let p = P.get(ctx); if (!p) P.set(ctx, (p = new Map()));
    let e = p.get(k); this.misses = (this.misses || 0) + 1;
    if (!e) {
      e = { F, box: meshBox(bodies, F) }; e.done = new Promise((res) => { e.res = res; }); p.set(k, e);
      if (!this.batch) { const B = (this.batch = { ctx, list: [] }); queueMicrotask(() => this.sendBatch(B)); }
      if (this.batch.ctx === ctx) this.batch.list.push([k, e]); else { const B = { ctx, list: [[k, e]] }; queueMicrotask(() => this.sendBatch(B)); }
    }
    return { vis: [], hid: [], tan: [], box: e.box, pending: true };
  }
  sendBatch(B) {
    if (this.batch === B) this.batch = null; if (!B.list.length) return;
    const m = this.geoCache.get(B.ctx); const t0 = performance.now(); const slow = setTimeout(() => toast('Projecting the drawing views in the background…', 2500), 600);
    const finish = (list) => { clearTimeout(slow); B.list.forEach(([k, e], i) => { m.set(k, list[i]); e.res(); }); this.pend?.get(B.ctx) && B.list.forEach(([k]) => this.pend.get(B.ctx).delete(k)); if (this.app.ctx === B.ctx && this.el && this.active()) this.render(true); }; /* true: nothing it is drawn from by name changed, only the lines came (the frames stayed empty after a document switch, Windows 21i) */
    (this.app._docWorker?.(B.ctx._wdoc) || this.app.buildWorker).project(B.ctx, B.list.map(([, e]) => e.F)).then((list) => { this.lastProjectMs = performance.now() - t0; finish(list); }, (err) => {
      console.warn('drawing view: projecting in the build worker failed, using the mesh', err);
      const bodies = (B.ctx.bodies || []).filter((b) => !b.hidden); finish(B.list.map(([, e]) => { try { return projectBodies(bodies, e.F, (b) => B.ctx.topo(b)); } catch { return { vis: [], hid: [], tan: [], box: e.box }; } }));
    });
  }
  /** Runs `fn` (which looks at views) again until every view it looked at was ready: for what fixes a layout or writes a file. */
  async settle(fn) {
    for (let i = 0; ; i++) {
      await this.app.built?.(); const ctx = this.app.ctx; this.misses = 0; const r = fn(); if (!this.misses || i > 20) return r;
      const p = this.pend?.get(ctx); await Promise.all(p ? [...p.values()].map((e) => e.done) : []);
    }
  }
  /** The view as drawn: with its break applied, if it has one. */
  geo(v) {
    const G = this.rawGeo(v); if (!v.brk) return G; const s = viewScale(this.data, v);
    let m = this.brkCache?.get(G); if (!m) { if (!this.brkCache) this.brkCache = new WeakMap(); this.brkCache.set(G, (m = new Map())); }
    const k = `${JSON.stringify(v.brk)}|${s}`; if (!m.has(k)) m.set(k, breakGeo(G, v.brk, s)); return m.get(k);
  }
  /** What dimensions pick and measure: the whole projection, neither broken nor cut to a detail's circle, so an edge that
   *  runs out of a detail is measured in full (a detail's n / xAxis are its view's, see alignViews). */
  /** In a detail, a length dimension whose ends lie outside the circle is drawn only up to the circle (no arrow there, as at
   *  a break); its value stays the whole length. */
  inLens(v, M) {
    if (!v?.detail || M.kind !== 'lin') return M; const C = v.detail.c, r = v.detail.r; const a = M.p1, b = M.p2; const d = [b[0] - a[0], b[1] - a[1]], f = [a[0] - C[0], a[1] - C[1]];
    const A = d[0] * d[0] + d[1] * d[1]; if (A < 1e-18) return M; const B = 2 * (f[0] * d[0] + f[1] * d[1]), K = f[0] * f[0] + f[1] * f[1] - r * r; const disc = B * B - 4 * A * K; if (disc <= 0) return M;
    const q = Math.sqrt(disc); const t0 = Math.max(0, (-B - q) / (2 * A)), t1 = Math.min(1, (-B + q) / (2 * A)); if (t1 - t0 < 1e-9 || (t0 < 1e-9 && t1 > 1 - 1e-9)) return M;
    const at = (t, cut) => { const p = [a[0] + d[0] * t, a[1] + d[1] * t]; if (cut) p.cut = true; return p; };
    return { ...M, p1: at(t0, t0 > 1e-9), p2: at(t1, t1 < 1 - 1e-9) };
  }
  measureGeo(v) { return this.geoFrame(frameOf(v)); }
  /** The view as projected (a break left out). */
  rawGeo(v) {
    if (!v.detail) return this.geoFrame(frameOf(v)); const src = this.data.views.find((w) => w.id === v.detail.of); const G = this.geoFrame(src ? frameOf(src) : frameOf(v));
    let m = this.detCache?.get(G); if (!m) { if (!this.detCache) this.detCache = new WeakMap(); this.detCache.set(G, (m = new Map())); }
    const k = `${v.detail.c.join()},${v.detail.r}`; if (!m.has(k)) m.set(k, detailGeo(G, v.detail)); return m.get(k);
  }

  // ---------- the sheet on screen ----------
  mount() {
    const vp = document.getElementById('viewport'); const el = document.createElement('div'); el.id = 'drawing'; el.className = 'hidden';
    el.innerHTML = '<svg xmlns="http://www.w3.org/2000/svg"></svg>'; vp.appendChild(el); this.el = el; this.svg = el.firstChild;
    new ResizeObserver(() => this.applyCam()).observe(el);
    { // zoom buttons in the corner of the sheet
      const bar = document.createElement('div'); bar.className = 'drw-zoom'; const zb = (txt, tip, fn) => { const b = document.createElement('button'); b.textContent = txt; b.title = tip; b.addEventListener('pointerdown', (e) => e.stopPropagation()); b.addEventListener('click', (e) => { e.stopPropagation(); fn(); }); bar.appendChild(b); };
      const mid = () => { const r = el.getBoundingClientRect(); return [r.width / 2, r.height / 2]; };
      zb('+', 'Zoom in', () => this.zoomAt(mid(), Math.min(200, this.cam.z * 1.4))); zb('−', 'Zoom out', () => this.zoomAt(mid(), Math.max(0.05, this.cam.z / 1.4))); zb('Fit', 'The whole sheet (F)', () => { this.cam = null; this.applyCam(); });
      el.appendChild(bar);
      const pg = document.createElement('div'); pg.className = 'drw-pages'; el.appendChild(pg); this.pagesEl = pg;
    }
    const pts = new Map(); let drag = null, pan = null, pinch = null, press = null, swallow = false;
    const client = (e) => [e.clientX, e.clientY];
    el.addEventListener('pointerdown', (e) => {
      if (e.button > 0) return; el.setPointerCapture(e.pointerId); pts.set(e.pointerId, client(e)); clearTimeout(press?.timer); press = null;
      if (pts.size === 1 && !this.place && !this.dimTool && !this.detailTool) { const p0 = this.toPaper(e); { const ch = this.chipHit(p0); if (ch) { ch.action(); swallow = true; return; } } // the Delete button beside what is selected
        if (e.pointerType !== 'mouse') { const c0 = client(e); press = { c0, timer: setTimeout(() => { if (!press) return; press = null; drag = null; pan = null; swallow = true; this.menuAt(p0, c0[0], c0[1]); }, 550) }; } } // hold still: the same menu as a right click
      if (pts.size === 2) { const [a, b] = [...pts.values()]; pinch = { d: Math.hypot(a[0] - b[0], a[1] - b[1]), z: this.cam.z, mid: [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2], c: [this.cam.cx, this.cam.cy] }; drag = null; pan = null; return; }
      const p = this.toPaper(e); if (this.place) { this.place.at = p; this.render(); return; }
      if (this.detailTool && !this.detailTool.c) { const v = this.hit(p); if (v && !v.detail) { const T = this.detailTool; T.view = v.id; T.c = this.toView(v, p); T.at = p; drag = { circle: true, c0: client(e) }; this.render(); this.pmRefresh(); return; } }
      if (this.dimTool) { const dm = this.dimHit(p, true); if (dm) { const v = this.viewOf(dm.view); drag = { dim: dm, p0: p, t0: dm.t.slice(), s: v ? viewScale(this.data, v) : 1, moved: false, tool: true }; return; } } // a dimension's value can be moved while dimensioning
      if (this.dimTool || this.detailTool) { pan = { c0: client(e), cam: { ...this.cam }, moved: false, p }; return; }
      const bh = this.breakHit(p); if (bh) { const s = viewScale(this.data, bh.v); drag = { brk: bh.v, line: bh.line, p0: p, a0: bh.v.brk.a, b0: bh.v.brk.b, s, moved: false }; return; }
      const mk = this.markHit(p); if (mk) { const src = this.viewOf(mk.detail.of); drag = { mark: mk, p0: p, lp0: detailLetterAt(mk.detail).slice(), s: src ? viewScale(this.data, src) : 1, moved: false }; return; }
      const dm = this.dimHit(p); if (dm) { const v = this.data.views.find((w) => w.id === dm.view); drag = { dim: dm, p0: p, t0: dm.t.slice(), s: v ? viewScale(this.data, v) : 1, moved: false }; return; }
      const L = this.lensAt(p); if (L) { const s = viewScale(this.data, L); drag = { lens: L, p0: p, c0: L.detail.c.slice(), P: [L.x + s * L.detail.c[0], L.y + s * L.detail.c[1]], s, moved: false }; return; }
      const v = this.hit(p); if (v) drag = { v, p0: p, start: this.data.views.map((w) => ({ w, x: w.x, y: w.y })), moved: false };
      else pan = { c0: client(e), cam: { ...this.cam }, moved: false };
    });
    el.addEventListener('pointermove', (e) => {
      if (pts.has(e.pointerId)) pts.set(e.pointerId, client(e)); if (press && Math.hypot(e.clientX - press.c0[0], e.clientY - press.c0[1]) > 8) { clearTimeout(press.timer); press = null; }
      if (pinch && pts.size === 2) { // the paper under the fingers stays under them
        const [a, b] = [...pts.values()]; const d = Math.hypot(a[0] - b[0], a[1] - b[1]); const z = Math.max(0.05, Math.min(200, (pinch.z * d) / Math.max(1, pinch.d))); const r = el.getBoundingClientRect();
        const m0 = [pinch.mid[0] - r.left - r.width / 2, pinch.mid[1] - r.top - r.height / 2], m1 = [(a[0] + b[0]) / 2 - r.left - r.width / 2, (a[1] + b[1]) / 2 - r.top - r.height / 2];
        const wx = pinch.c[0] + m0[0] / pinch.z, wy = pinch.c[1] + m0[1] / pinch.z; this.cam = { z, cx: wx - m1[0] / z, cy: wy - m1[1] / z }; this.applyCam(); return; }
      if (this.place) { this.place.at = this.toPaper(e); this.render(); return; }
      if (drag?.circle) { this.detailTool.at = this.toPaper(e); if (Math.hypot(e.clientX - drag.c0[0], e.clientY - drag.c0[1]) >= 6) drag.moved = true; this.render(); return; }
      if (this.detailTool && !(pan && pan.moved) && !(pan && Math.hypot(e.clientX - pan.c0[0], e.clientY - pan.c0[1]) >= 4)) { this.detailTool.at = this.toPaper(e); this.render(); return; }
      if (this.dimTool && !drag?.dim && !(pan && pan.moved) && !(pan && Math.hypot(e.clientX - pan.c0[0], e.clientY - pan.c0[1]) >= 4)) { this.dimTool.at = this.toPaper(e); this.render(); return; }
      if (drag?.brk) { const p = this.toPaper(e); const v = drag.brk; const i = v.brk.axis === 'v' ? 1 : 0; const d = (p[i] - drag.p0[i]) / drag.s; if (!drag.moved && Math.abs(d * drag.s) * this.cam.z < 4) return; if (!drag.moved) { drag.moved = true; this.doc.pushUndo('Move Break'); }
        const R = this.rawGeo(v).box; const lo = i ? R.v0 : R.u0, hi = i ? R.v1 : R.u1; const k = v.brk.keep || 'both'; const r4 = (x) => +x.toFixed(3);
        if (k === 'both' && v.brk.sym !== false) { const e = drag.line === 1 ? hi - (drag.b0 + d) : drag.a0 + d - lo; const E = Math.max(0.5, Math.min((hi - lo) / 2 - 0.5, e)); v.brk.a = r4(lo + E); v.brk.b = r4(hi - E); } // both ends stay the same length
        else if (k === 'end' || (k === 'both' && drag.line === 1)) v.brk.b = r4(Math.max(v.brk.keep === 'end' ? lo + 0.5 : drag.a0 + 0.5, Math.min(hi - 0.5, drag.b0 + d))); else v.brk.a = r4(Math.max(lo + 0.5, Math.min(k === 'both' ? drag.b0 - 0.5 : hi - 0.5, drag.a0 + d)));
        this.render(); return; } // a break line follows the finger: more or less of the part is left out
      if (drag?.mark) { const p = this.toPaper(e); const dx = p[0] - drag.p0[0], dy = p[1] - drag.p0[1]; if (!drag.moved && Math.hypot(dx, dy) * this.cam.z < 4) return; if (!drag.moved) { drag.moved = true; this.doc.pushUndo('Move Detail Letter'); } drag.mark.detail.lp = [+(drag.lp0[0] + dx / drag.s).toFixed(4), +(drag.lp0[1] + dy / drag.s).toFixed(4)]; this.render(); return; }
      if (drag?.lens) { const p = this.toPaper(e); const dx = p[0] - drag.p0[0], dy = p[1] - drag.p0[1]; if (!drag.moved && Math.hypot(dx, dy) * this.cam.z < 4) return; if (!drag.moved) { drag.moved = true; this.doc.pushUndo('Move Detail Content'); } const L = drag.lens; L.detail.c = [+(drag.c0[0] - dx / drag.s).toFixed(4), +(drag.c0[1] - dy / drag.s).toFixed(4)]; L.x = drag.P[0] - drag.s * L.detail.c[0]; L.y = drag.P[1] - drag.s * L.detail.c[1]; this.render(); return; } // the part slides under the circle
      if (drag?.dim) { const p = this.toPaper(e); const dx = p[0] - drag.p0[0], dy = p[1] - drag.p0[1]; if (!drag.moved && Math.hypot(dx, dy) * this.cam.z < 4) return; if (!drag.moved) { drag.moved = true; this.doc.pushUndo('Move Dimension'); } drag.dim.t = [drag.t0[0] + dx / drag.s, drag.t0[1] + dy / drag.s]; this.render(); return; }
      if (drag) {
        const p = this.toPaper(e); let dx = p[0] - drag.p0[0], dy = p[1] - drag.p0[1]; if (!drag.moved && Math.hypot(dx, dy) * this.cam.z < 4) return;
        if (!drag.moved) { drag.moved = true; this.doc.pushUndo('Move View'); }
        const v = drag.v; if (v.parent != null) { if (v.dir === 'left' || v.dir === 'right') dy = 0; else dx = 0; }
        const moving = this.family(v); for (const s of drag.start) if (moving.has(s.w)) { s.w.x = s.x + dx; s.w.y = s.y + dy; }
        this.render(); return;
      }
      if (pan) { const c = client(e); const dx = c[0] - pan.c0[0], dy = c[1] - pan.c0[1]; if (!pan.moved && Math.hypot(dx, dy) < 4) return; pan.moved = true; this.cam.cx = pan.cam.cx - dx / this.cam.z; this.cam.cy = pan.cam.cy - dy / this.cam.z; this.applyCam(); }
    });
    const up = (e) => {
      if (!pts.has(e.pointerId)) return; /* it began on a button over the sheet (zoom, sheet tabs) */ pts.delete(e.pointerId); if (press) { clearTimeout(press.timer); press = null; } if (swallow) { if (!pts.size) swallow = false; return; } if (pinch) { if (pts.size < 2) pinch = null; return; }
      if (this.place) { if (e.type === 'pointerup') this.finishPlace(this.toPaper(e)); return; }
      if (drag?.circle) { const d = drag; drag = null; if (d.moved && e.type === 'pointerup') this.detailClick(this.toPaper(e)); return; } // a drag sets the size at once; a tap leaves the centre for a second tap
      if (drag?.brk) { const d = drag; drag = null; if (d.moved) this.changed(); else this.select(d.brk.id); return; }
      if (drag?.mark) { const d = drag; drag = null; if (d.moved) this.changed(); else this.select(d.mark.id); return; }
      if (drag?.lens) { const d = drag; drag = null; if (d.moved) this.changed(); return; }
      if (drag?.dim) { const d = drag; drag = null; if (d.moved) this.changed(); else if (d.tool) { if (e.type === 'pointerup') this.dimClick(this.toPaper(e)); } else this.selectDim(d.dim.id); return; }
      if (drag) { const d = drag; drag = null; if (d.moved) this.changed(); else this.select(d.v.id); return; }
      if (pan) { const p = pan; pan = null; if (!p.moved && this.dimTool) { if (e.type === 'pointerup') this.dimClick(this.toPaper(e)); return; } if (!p.moved && this.detailTool) { if (e.type === 'pointerup') this.detailClick(this.toPaper(e)); return; } if (!p.moved && (this.sel != null || this.selDim != null)) { this.select(null); } }
    };
    el.addEventListener('pointerup', up); el.addEventListener('pointercancel', up);
    el.addEventListener('wheel', (e) => { e.preventDefault(); if (this.lensWheel(this.toPaper(e), e.ctrlKey ? e.deltaY * 5 : e.deltaY)) return; const r = el.getBoundingClientRect(); const at = [e.clientX - r.left, e.clientY - r.top]; const k = Math.exp(-Math.max(-60, Math.min(60, e.deltaY)) * (e.ctrlKey ? 0.02 : 0.004)); this.zoomAt(at, Math.max(0.05, Math.min(200, this.cam.z * k))); }, { passive: false });
    el.addEventListener('contextmenu', (e) => { e.preventDefault(); if (e.pointerType === 'touch' || performance.now() - (this._menuT || 0) < 1000 || this.place || this.dimTool || this.detailTool) return; const r = this.svg.getBoundingClientRect(); if (!r.width) return; this.menuAt(this.toPaper(e), e.clientX, e.clientY); });
    document.addEventListener('keydown', (e) => {
      if (!this.active() || /^(INPUT|TEXTAREA|SELECT)$/.test(e.target?.tagName)) return;
      if ((e.key === 'Delete' || e.key === 'Backspace') && this.selDim != null && !this.place && !this.dimTool) { e.preventDefault(); e.stopPropagation(); this.deleteDim(this.selDim); }
      else if ((e.key === 'Delete' || e.key === 'Backspace') && this.sel != null && !this.place && !this.dimTool) { e.preventDefault(); e.stopPropagation(); this.deleteView(this.sel); }
      else if (e.key === 'Escape' && this.dimTool?.items.length) { e.preventDefault(); e.stopPropagation(); this.dimTool.items = []; this.dimTool.view = null; this.render(); }
      else if (e.key === 'f' || e.key === 'F') { if (e.ctrlKey || e.metaKey) return; e.stopPropagation(); this.cam = null; this.applyCam(); }
    }, true);
  }
  /** A view and the views projected from it (and from those), which move with it. */
  family(v) { const out = new Set([v]); let grew = true; while (grew) { grew = false; for (const w of this.data.views) if (!out.has(w) && [...out].some((o) => o.id === w.parent)) { out.add(w); grew = true; } } return out; }
  hit(p) { const dr = this.data; let best = null, bd = Infinity; for (const v of dr.views) { if (pageOf(v) !== this.page) continue; const B = paperBox(dr, v, this.geo(v)); const m = 3; if (p[0] >= B.x0 - m && p[0] <= B.x1 + m && p[1] >= B.y0 - m && p[1] <= B.y1 + m) { const d = (B.x1 - B.x0) * (B.y1 - B.y0); if (d < bd) { bd = d; best = v; } } } return best; }
  toPaper(e) { const r = this.svg.getBoundingClientRect(); const [, H] = sheetSize(this.data.sheet); const C = this.cam; const w = r.width / C.z, h = r.height / C.z; const sx = C.cx - w / 2 + (e.clientX - r.left) / C.z, sy = C.cy - h / 2 + (e.clientY - r.top) / C.z; return [sx, H - sy]; }
  /** A Magic Keyboard trackpad gesture from the iPad app (window.cad2dTrackpad): pinch zooms at the pointer, two fingers move the sheet. */
  padGesture(kind, x, y, a, b) {
    if (!this.active() || !this.el || !this.cam) return false; const t = document.elementFromPoint(x, y); if (!t || !this.el.contains(t)) return false; const r = this.el.getBoundingClientRect();
    if (kind === 'pinch' && this.lensWheel(this.toPaper({ clientX: x, clientY: y }), a * 5)) return true;
    if (kind === 'pinch') this.zoomAt([x - r.left, y - r.top], Math.max(0.05, Math.min(200, this.cam.z * Math.exp(-a / 100))));
    else { this.cam.cx += a / this.cam.z; this.cam.cy += b / this.cam.z; this.applyCam(); }
    return true;
  }
  zoomAt(at, z) { const r = this.el.getBoundingClientRect(); const C = this.cam; const wx = C.cx + (at[0] - r.width / 2) / C.z, wy = C.cy + (at[1] - r.height / 2) / C.z; C.z = z; C.cx = wx - (at[0] - r.width / 2) / z; C.cy = wy - (at[1] - r.height / 2) / z; this.applyCam(); }
  applyCam() {
    if (!this.el || this.el.classList.contains('hidden')) return; const r = this.el.getBoundingClientRect(); if (r.width < 2 || r.height < 2) return;
    const [W, H] = sheetSize(this.data.sheet); if (!this.cam) { const z = Math.min(r.width / (W * 1.06), r.height / (H * 1.06)); this.cam = { z, cx: W / 2, cy: H / 2 }; }
    const C = this.cam; const w = r.width / C.z, h = r.height / C.z; this.svg.setAttribute('viewBox', `${C.cx - w / 2} ${C.cy - h / 2} ${w} ${h}`);
    const zk = Math.round(Math.log(C.z) * 8); if (zk !== this._zk) { this._zk = zk; this.render(true); }
  }
  /** Lines thinner than a pixel on screen are drawn a pixel wide, so a whole sheet seen at once stays readable. */
  svgPrims(prims, minW) {
    const groups = new Map(); const add = (p, d) => { const w = Math.max(p.w ?? 0.35, minW); const k = `${w.toFixed(4)}|${p.dash ? 1 : 0}|${p.color || ''}|${p.k === 'fill' ? 1 : 0}`; groups.set(k, (groups.get(k) || '') + d); };
    for (const p of prims) {
      if (p.k === 'fill') { add(p, p.pts.map((q, i) => `${i ? 'L' : 'M'}${f3(q[0])} ${f3(q[1])}`).join('') + 'Z'); continue; }
      if (p.k === 'line') add(p, `M${f3(p.a[0])} ${f3(p.a[1])}L${f3(p.b[0])} ${f3(p.b[1])}`);
      else if (p.k === 'circle') add(p, `M${f3(p.c[0] + p.r)} ${f3(p.c[1])}A${f3(p.r)} ${f3(p.r)} 0 1 1 ${f3(p.c[0] - p.r)} ${f3(p.c[1])}A${f3(p.r)} ${f3(p.r)} 0 1 1 ${f3(p.c[0] + p.r)} ${f3(p.c[1])}`);
      else if (p.k === 'arc') { let sw = p.a1 - p.a0; while (sw <= 0) sw += 360; const P = (a) => [p.c[0] + p.r * Math.cos((a * Math.PI) / 180), p.c[1] + p.r * Math.sin((a * Math.PI) / 180)]; const a = P(p.a0), b = P(p.a1); add(p, `M${f3(a[0])} ${f3(a[1])}A${f3(p.r)} ${f3(p.r)} 0 ${sw > 180 ? 1 : 0} 1 ${f3(b[0])} ${f3(b[1])}`); }
      else if (p.k === 'poly' && p.pts.length > 1) add(p, p.pts.map((q, i) => `${i ? 'L' : 'M'}${f3(q[0])} ${f3(q[1])}`).join('') + (p.closed ? 'Z' : ''));
    }
    let s = ''; for (const [k, d] of groups) { const [w, dash, col, fill] = k.split('|'); s += `<path d="${d}" stroke-width="${w}"${col ? ` stroke="${col}"` : ''}${fill === '1' ? ` fill="${col || '#000'}" stroke="none"` : ''}${dash === '1' ? ` stroke-dasharray="${DASH.map((x) => x * Math.max(1, +w / 0.25)).join(' ')}"` : ''}/>`; } return s;
  }
  svgText(prims, H) { return prims.filter((p) => p.k === 'text' && p.s).map((p) => `<text x="${f3(p.p[0])}" y="${f3(H - p.p[1])}" font-size="${f3(p.h / 0.718)}"${p.bold ? ' font-weight="bold"' : ''}${p.anchor === 'middle' ? ' text-anchor="middle"' : ''}${p.rot ? ` transform="rotate(${f3(-p.rot)} ${f3(p.p[0])} ${f3(H - p.p[1])})"` : ''}${p.color ? ` fill="${p.color}"` : ''}>${esc(p.s)}</text>`).join(''); }
  render(force) {
    if (!this.el || this.el.classList.contains('hidden')) return; const dr = this.data; alignViews(dr); this.evenBreaks(dr); this.page = Math.min(this.page, pageCount(dr) - 1); this.renderPages(); if (this.sel != null && !dr.views.some((v) => v.id === this.sel && pageOf(v) === this.page)) this.sel = null;
    const [W, H] = sheetSize(dr.sheet); const sizeKey = `${W}x${H}`; if (sizeKey !== this.sizeKey) { this.sizeKey = sizeKey; this.cam = null; this.applyCam(); }
    const key = `${JSON.stringify(dr)}|${this.page}|${this.ctxId()}|${this.sel}|${this.selDim}|${JSON.stringify(this.place ? [this.place.at, this.place.n] : null)}|${JSON.stringify(this.dimTool ? [this.dimTool.at, this.dimTool.items.length] : null)}|${JSON.stringify(this.detailTool ? [this.detailTool.at, this.detailTool.c] : null)}|${this.projPlan ? this.projPlan.map((w) => w.name).join() : ''}|${this._zk}`; if (!force && key === this.key) return; this.key = key;
    const minW = 1 / (this.cam?.z || 1); const sheet = sheetPrims(dr, this.page); let s = `<rect x="${W * 0.004}" y="${W * 0.004}" width="${W}" height="${H}" fill="rgba(0,0,0,.25)"/><rect x="0" y="0" width="${W}" height="${H}" fill="#fff"/>`;
    s += `<g transform="matrix(1 0 0 -1 0 ${H})" fill="none" stroke="#000" stroke-linecap="round" stroke-linejoin="round">${this.svgPrims(sheet, minW)}`;
    this.breakHits = []; for (const v of dr.views) {
      if (pageOf(v) !== this.page) continue; const G = this.geo(v); const BP = breakPrims(dr, v, G); s += `<g>${this.svgPrims([...viewPrims(dr, v, G), ...BP], minW)}</g>`; if (v.brk) BP.forEach((q, k) => this.breakHits.push({ v, line: k, pts: q.pts }));
      if (v.id === this.sel) { const B = paperBox(dr, v, G); s += `<rect x="${f3(B.x0 - 2)}" y="${f3(B.y0 - 2)}" width="${f3(B.x1 - B.x0 + 4)}" height="${f3(B.y1 - B.y0 + 4)}" stroke="#1e88e5" stroke-width="${Math.max(0.35, 1.5 * minW)}" stroke-dasharray="${4 * Math.max(0.35, 1.5 * minW)} ${3 * Math.max(0.35, 1.5 * minW)}"/>`; }
      if (!G.vis.length && !G.hid.length) { const B = paperBox(dr, v, G); s += `<rect x="${f3(B.x0)}" y="${f3(B.y0)}" width="${f3(B.x1 - B.x0)}" height="${f3(B.y1 - B.y0)}" stroke="#c62828" stroke-width="${minW}" stroke-dasharray="2 2"/>`; }
    }
    const marks = this.marksPrims(this.page); this.markHits = marks.filter((q) => q.mark != null).map((q) => ({ v: dr.views.find((w) => w.id === q.mark), box: textBox(q) })).filter((h) => h.v); const P = this.ghost(); if (P) s += `<g stroke="#1e88e5" opacity=".75">${this.svgPrims(P.prims, minW)}</g>`;
    const dims = this.dimsPrims(true, this.page); const tool = [...this.dimToolPrims(minW), ...this.detailToolPrims()]; this.dimHits = dims.hits;
    s += this.svgPrims([...marks, ...dims.prims, ...tool], minW);
    s += `</g><g font-family="Helvetica, Arial, sans-serif" fill="#000">${this.svgText([...sheet, ...marks, ...dims.prims, ...tool, ...(P?.prims || [])], H)}</g>`;
    s += this.chipSvg(H); this.svg.innerHTML = s;
  }
  /** What is selected, with a Delete button beside it on the sheet (the iPad has no Delete key). */
  chipSvg(H) {
    this.chips = []; if (this.place || this.dimTool || this.detailTool || !this.cam) return ''; const dr = this.data; let B = null, del = null;
    const v = this.sel != null && this.viewOf(this.sel); const d = this.selDim != null && dr.dims.find((x) => x.id === this.selDim);
    if (v) { B = paperBox(dr, v, this.geo(v)); del = () => this.deleteView(v.id); }
    else if (d) { const h = (this.dimHits || []).find((q) => q.d === d); if (h) { B = h.box; del = () => this.deleteDim(d.id); } }
    if (!B) return ''; const z = this.cam.z; const h = 24 / z, g = 6 / z, x0 = B.x1 + 3 / z, top = B.y1 + 2 + h; // paper mm, the same size on screen at any zoom
    const add = (x, y1, w, label, color, action) => this.chips.push({ x0: x, y0: y1 - h, x1: x + w, y1, label, color, action });
    add(x0, top, 66 / z, '✕ Delete', '#e24c3f', del);
    if (v?.detail) { const w = 30 / z; add(x0, top - h - g, w, '+', '#1e88e5', () => this.lensZoom(v.id, 1)); add(x0 + w + g, top - h - g, w, '−', '#1e88e5', () => this.lensZoom(v.id, -1)); }
    return this.chips.map((c) => `<g><rect x="${f3(c.x0)}" y="${f3(H - c.y1)}" width="${f3(c.x1 - c.x0)}" height="${f3(h)}" rx="${f3(4 / z)}" fill="${c.color}"/><text x="${f3((c.x0 + c.x1) / 2)}" y="${f3(H - c.y1 + h * 0.68)}" font-size="${f3((c.label.length < 2 ? 17 : 13) / z)}" font-weight="${c.label.length < 2 ? 'bold' : 'normal'}" font-family="Helvetica, Arial, sans-serif" fill="#fff" text-anchor="middle">${esc(c.label)}</text></g>`).join('');
  }
  chipHit(p) { return (this.chips || []).find((c) => p[0] >= c.x0 && p[0] <= c.x1 && p[1] >= c.y0 && p[1] <= c.y1) || null; }
  /** The selected detail whose circle is under a paper point: inside it the content moves and zooms, the circle stays. */
  /** Wheel or pinch over the selected detail's circle: its content zooms in steps. */
  lensWheel(p, dy) { const v = this.lensAt(p); if (!v) return false; this._lensAcc = (performance.now() - (this._lensT || 0) > 400 ? 0 : this._lensAcc || 0) + dy; this._lensT = performance.now(); if (Math.abs(this._lensAcc) >= 60) { this.lensZoom(v.id, this._lensAcc < 0 ? 1 : -1); this._lensAcc = 0; } return true; }
  lensAt(p) { const v = this.sel != null && this.viewOf(this.sel); if (!v?.detail) return null; const s = viewScale(this.data, v); const c = [v.x + s * v.detail.c[0], v.y + s * v.detail.c[1]]; return Math.hypot(p[0] - c[0], p[1] - c[1]) <= s * v.detail.r ? v : null; }
  /** Zooms the content of a detail one step (dir +1 larger, -1 smaller): the circle keeps its place and size on the sheet, so it shows less or more of the part. */
  lensZoom(id, dir) {
    const v = this.viewOf(id); if (!v?.detail) return; const s0 = viewScale(this.data, v); const list = [...new Set([...DETAIL_SCALES, ...SCALES])].sort((a, b) => a - b);
    const s1 = dir > 0 ? list.find((k) => k > s0 * 1.001) : [...list].reverse().find((k) => k < s0 / 1.001); if (!s1) return;
    const c = v.detail.c; const P = [v.x + s0 * c[0], v.y + s0 * c[1]], R = s0 * v.detail.r; this.doc.pushUndo('Detail Zoom');
    v.scale = s1; v.detail.r = +(R / s1).toFixed(4); v.x = P[0] - s1 * c[0]; v.y = P[1] - s1 * c[1]; this.changed(); if (this.app.cmdPM?.kind === 'drwView' && this.sel === id) this.openView(v);
  }
  /** Right click, or hold a finger still: what is under it, with Delete. */
  menuAt(p, cx, cy) {
    this._menuT = performance.now(); const dr = this.data; const mk = this.markHit(p); const d = !mk && this.dimHit(p); const v = mk || (!d && this.hit(p)); const items = [];
    if (d) items.push({ label: 'Properties...', action: () => this.selectDim(d.id) }, '-', { label: 'Delete Dimension', action: () => this.deleteDim(d.id) });
    else if (v) { const n = dr.views.filter((w) => w.parent === v.id || w.detail?.of === v.id).length; items.push({ label: 'Properties...', action: () => this.select(v.id) }, '-', { label: `Delete ${v.name}${n ? ' (and the views taken from it)' : ''}`, action: () => this.deleteView(v.id) }); }
    if (items.length) showMenu(items, cx, cy);
  }
  select(id) {
    this.sel = id; this.selDim = null; this.render(); const v = this.data.views.find((w) => w.id === id);
    if (v) this.openView(v); else if (this.app.cmdPM?.kind === 'drwView' || this.app.cmdPM?.kind === 'drwDimEdit') this.app.pmCancel();
  }

  // ---------- views ----------
  newId() { const dr = this.data; return dr.nextId++; }
  hasModel() { return (this.app.ctx?.bodies || []).some((b) => !b.hidden); }
  async addStandard() {
    const dr = this.data; if (!this.hasModel()) { toast('The part has no solid body to draw yet'); return; }
    const here = dr.views.filter((v) => pageOf(v) === this.page);
    if (here.length) { const r = await dialog({ title: 'Standard 3 View', body: 'This sheet already has views. Replace them with the standard three views?', buttons: [{ label: 'Replace', value: 'replace', def: true }, { label: 'Add', value: 'add' }, { label: 'Cancel', value: null }] }); if (!r) return; this.doc.pushUndo('Standard 3 View'); if (r === 'replace') this.removeViews(new Set(here)); }
    else this.doc.pushUndo('Standard 3 View');
    await this.settle(() => standardViews(JSON.parse(JSON.stringify(dr)), (F) => this.geoFrame(F))); /* on a copy: every view projected first (Build in Background), without using up view numbers */
    const r = standardViews(dr, (F) => this.geoFrame(F)); if (!dr.views.length) dr.sheet.scale = r.scale; else r.views[0].scale = r.scale;
    if (this.page) for (const v of r.views) v.page = this.page; dr.views.push(...r.views); this.changed(); this.cam = null; this.applyCam(); this.render(true);
    toast(`Front, top and right views at ${scaleText(r.scale)}, ${dr.sheet.projection === 'third' ? 'third' : 'first'} angle projection. Drag a view to move it.`, 4000);
  }
  frameFor(name) {
    if (name === CURRENT) { const q = this.app.vp.q; const n = new THREE.Vector3(0, 0, 1).applyQuaternion(q), x = new THREE.Vector3(1, 0, 0).applyQuaternion(q); return { n: n.toArray(), x: x.toArray() }; }
    return ORIENTS[name] || ORIENTS.Front;
  }
  /** A view being placed follows the pointer until a click puts it down. */
  ghost() {
    if (this.projPlan?.length) { const dr = this.data; const out = []; for (const w of this.projPlan) { const par = this.viewOf(typeof w.parentRef === 'object' ? -1 : w.parentRef); const v = { ...w, id: -1, scale: undefined, parent: undefined, hidden: par ? par.hidden !== false : true, tangent: true }; const s = w.s ?? (par ? viewScale(dr, par) : viewScale(dr, this.viewOf(this.projPlan[0].parentRef) || {})); if (w.s != null) v.hidden = true; out.push(...viewPrims(dr, { ...v, scale: s }, this.geoFrame({ n: w.n, x: w.xAxis }))); } return { prims: out }; }
    const P = this.place; if (!P?.at) return null; const dr = this.data; const G = this.geoFrame(P.F); const v = this.placedView(P, P.at, G); if (!v) return null;
    if (v.detail) return { prims: [...viewPrims(dr, v, this.geo(v)), ...detailMarks(dr, v).map((q) => ({ ...q, color: '#1e88e5' }))] };
    return { prims: viewPrims(dr, { ...v, hidden: v.hidden, tangent: v.tangent }, G) };
  }
  placedView(P, at, G) {
    const dr = this.data; const base = { id: -1, name: P.name, n: P.F.n, xAxis: P.F.x, hidden: P.hidden, tangent: true };
    if (P.detail) { const s = P.scale; const c = P.detail.c; return { ...base, tangent: P.tangent, detail: { ...P.detail }, label: P.label, scale: s, x: at[0] - s * c[0], y: at[1] - s * c[1] }; }
    if (P.parent) {
      const par = dr.views.find((w) => w.id === P.parent); if (!par) return null; const s = viewScale(dr, par); const PB = paperBox(dr, par, this.geo(par)); const dx = at[0] - (PB.x0 + PB.x1) / 2, dy = at[1] - (PB.y0 + PB.y1) / 2;
      const dir = Math.abs(dx) >= Math.abs(dy) ? (dx > 0 ? 'right' : 'left') : dy > 0 ? 'up' : 'down'; const F = projectedFrame(frameOf(par), dir, dr.sheet.projection);
      if (P.dir !== dir) { P.dir = dir; P.F = F; P.name = orientName(F) || 'Projected'; G = this.geoFrame(F); }
      const v = { ...base, n: F.n, xAxis: F.x, name: P.name, parent: par.id, dir }; if (dir === 'left' || dir === 'right') { v.y = par.y; v.x = at[0] - s * (G.box.u0 + G.box.u1) / 2; } else { v.x = par.x; v.y = at[1] - s * (G.box.v0 + G.box.v1) / 2; }
      return v;
    }
    const s = P.scale ?? dr.sheet.scale; return { ...base, scale: P.scale, x: at[0] - s * (G.box.u0 + G.box.u1) / 2, y: at[1] - s * (G.box.v0 + G.box.v1) / 2 };
  }
  finishPlace(at) {
    const P = this.place; if (!P) return; const G = this.geoFrame(P.F); const v = this.placedView(P, at, G); if (!v) return;
    this.doc.pushUndo(P.detail ? 'Detail View' : P.parent ? 'Projected View' : 'Model View'); v.id = this.newId(); if (v.scale == null) delete v.scale; if (this.page) v.page = this.page; this.data.views.push(v);
    this.place = null; this.sel = v.id; const A = this.app; if (A.cmdPM?.kind === 'drwPlace' || A.cmdPM?.kind === 'drwDetail') { A.cmdPM = null; A.pm.close(); } this.changed(); setTimeout(() => { if (this.sel === v.id) this.openView(v); }, 0); // after an OK has closed its own panel
  }
  endPlace() { this.place = null; this.render(); }
  openModelView() {
    if (!this.hasModel()) { toast('The part has no solid body to draw yet'); return; }
    const A = this.app; const dr = this.data; const v = { orient: 'Isometric', useSheet: true, scale: scaleText(dr.sheet.scale), hidden: false };
    const start = (p) => { const F = this.frameFor(p.orient); this.place = { F, name: p.orient === CURRENT ? 'Current' : p.orient, hidden: !!p.hidden, scale: p.useSheet ? null : parseScale(p.scale) ?? null, at: this.place?.at || null }; this.render(); };
    A.openCmdPM({ kind: 'drwPlace', title: 'Model View', icon: 'drwModel', values: v, message: 'Choose the direction, then click on the sheet where the view goes.', preview: (p) => start(p), cancel: () => this.endPlace(), ok: () => { if (this.place) { const [W, H] = sheetSize(dr.sheet); this.finishPlace(this.place.at || [W / 2, H / 2]); } return true; },
      schema: () => [{ title: 'Orientation', fields: [{ type: 'combo', key: 'orient', options: [...ORIENT_NAMES, CURRENT] }] }, { title: 'Scale', fields: [{ type: 'check', key: 'useSheet', label: 'Use sheet scale' }, { type: 'combo', key: 'scale', options: SCALES.map(scaleText), when: (p) => !p.useSheet }] }, { title: 'Display', fields: [{ type: 'check', key: 'hidden', label: 'Hidden lines visible' }] }] });
    start(v);
  }
  /** Projected View: tick the views wanted (top, bottom, left, right, back of the view chosen); they are shown in place
   *  at once and ✓ adds them, lined up with it as first or third angle projection puts them. */
  openProjected() {
    const dr = this.data; const A = this.app; const here = dr.views.filter((w) => pageOf(w) === this.page && !w.detail);
    const sel = here.find((w) => w.id === this.sel); const par = sel || here.find((w) => w.parent == null && orientName(frameOf(w)) === 'Front') || here.find((w) => w.parent == null) || here[0];
    if (!par) { this.openViewSet(); return; } // an empty sheet: choose the views themselves
    const proj = dr.sheet.projection; const s = viewScale(dr, par); const gap = 20;
    const kids = (v) => dr.views.filter((w) => w.parent === v.id);
    const nameOf = (F, fb) => orientName(F) || fb;
    const sides = { up: 'above', down: 'below', left: 'on the left', right: 'on the right' };
    let opts = Object.keys(sides).map((dir) => { const F = projectedFrame(frameOf(par), dir, proj); const name = nameOf(F, 'Projected'); const have = kids(par).some((w) => w.dir === dir); return { key: dir, dir, F, name, have, label: `${name} (${sides[dir]})${have ? ' — already there' : ''}` }; });
    // back: seen from behind, beside the view of the left or right side (projected once more the same way)
    const backOn = (side) => { const sF = projectedFrame(frameOf(par), side, proj); return { side, sF, bF: projectedFrame(sF, side, proj), have: kids(par).find((w) => w.dir === side) }; };
    const backs = [backOn(proj === 'third' ? 'right' : 'left'), backOn(proj === 'third' ? 'left' : 'right')]; const backF = backs[0].bF;
    const backHave = backs.some((b) => b.have && kids(b.have).some((w) => w.dir === b.side));
    opts.push({ key: 'back', back: true, F: backF, name: nameOf(backF, 'Back'), have: backHave, label: `${nameOf(backF, 'Back')} (beside a side view, where there is room)${backHave ? ' — already there' : ''}` });
    const [SW] = sheetSize(dr.sheet);
    const order = ['Top', 'Bottom', 'Left', 'Right', 'Back']; const rank = (o) => { const i = order.indexOf(o.name); return o.back ? 50 : i < 0 ? 20 : i; }; opts = opts.sort((a, b) => rank(a) - rank(b));
    const vals = {}; for (const o of opts) vals[o.key] = false;
    const boxOf = (v, G) => ({ x0: v.x + s * G.box.u0, y0: v.y + s * G.box.v0, x1: v.x + s * G.box.u1, y1: v.y + s * G.box.v1 });
    const beside = (pv, PG, dir, F) => { const G = this.geoFrame(F); const B = boxOf(pv, PG); const v = { n: F.n, xAxis: F.x, dir };
      if (dir === 'right') { v.y = pv.y; v.x = B.x1 + gap - s * G.box.u0; } else if (dir === 'left') { v.y = pv.y; v.x = B.x0 - gap - s * G.box.u1; } else if (dir === 'up') { v.x = pv.x; v.y = B.y1 + gap - s * G.box.v0; } else { v.x = pv.x; v.y = B.y0 - gap - s * G.box.v1; } return { v, G }; };
    const plan = (p) => { const out = []; const PG = this.geo(par);
      for (const o of opts) if (p[o.key] && !o.back && !o.have) { const { v } = beside(par, PG, o.dir, o.F); out.push({ ...v, name: o.name, parentRef: par.id }); }
      if (p.back && !backHave) { // on the side where it fits on the sheet; the first one if neither does
        const tries = backs.map((b) => { let side = b.have || out.find((w) => w.parentRef === par.id && w.dir === b.side); const add = []; if (!side) { const { v } = beside(par, PG, b.side, b.sF); side = { ...v, name: nameOf(b.sF, 'Side'), parentRef: par.id }; add.push(side); }
          const { v, G } = beside(side, this.geoFrame(b.sF), b.side, b.bF); add.push({ ...v, name: nameOf(b.bF, 'Back'), parentRef: side.id ?? side }); const B = boxOf(v, G); return { add, fits: B.x0 >= MARGIN && B.x1 <= SW - MARGIN }; });
        out.push(...(tries.find((t) => t.fits) || tries[0]).add); }
      return out; };
    const preview = (p) => { this.projPlan = plan(p); this.render(); };
    A.openCmdPM({ kind: 'drwPlace', title: 'Projected View', icon: 'drwProj', values: vals,
      message: `Views of <b>${esc(par.name)}</b>${sel ? '' : ' (tap another view first to project from it)'}: tick the ones you want, they show in blue, then ✓ adds them. Drag them afterwards to move them; each stays lined up with ${esc(par.name)}.`,
      preview: (p) => preview(p), cancel: () => { this.projPlan = null; this.render(); },
      ok: (p) => { const list = plan(p); this.projPlan = null; if (!list.length) { this.render(); return true; } this.doc.pushUndo('Projected View'); const made = new Map();
        for (const w of list) { const parentId = typeof w.parentRef === 'object' ? made.get(w.parentRef) : w.parentRef; const v = { id: this.newId(), name: w.name, n: w.n, xAxis: w.xAxis, parent: parentId, dir: w.dir, hidden: par.hidden !== false, tangent: par.tangent !== false, x: w.x, y: w.y }; if (pageOf(par)) v.page = pageOf(par); dr.views.push(v); made.set(w, v.id); }
        this.changed(); const [SH, SV] = [SW, sheetSize(dr.sheet)[1]]; const off = [...made.values()].map((id) => this.viewOf(id)).filter((v) => { const B = paperBox(dr, v, this.geo(v)); return B.x0 < MARGIN || B.x1 > SH - MARGIN || B.y0 < MARGIN || B.y1 > SV - MARGIN; });
        toast(`Added ${list.map((w) => w.name).join(', ')}` + (off.length ? `. ${off.map((v) => v.name).join(', ')} ${off.length > 1 ? 'run' : 'runs'} off the sheet: choose a smaller scale in Sheet Format, or drag ${off.length > 1 ? 'them' : 'it'}.` : ''), off.length ? 6000 : 3000); return true; },
      schema: () => [{ title: 'Views to add', fields: opts.map((o) => ({ type: 'check', key: o.key, label: o.label })) }] });
    this.projPlan = []; this.render();
  }
  /** Projected View on a sheet with no view yet: tick any of the six standard views and the isometric; they are laid out
   *  around the front view (first or third angle), at the largest standard scale that fits, and lined up with the front
   *  view when it is one of them. */
  openViewSet() {
    const dr = this.data; const A = this.app; if (!this.hasModel()) { toast('The part has no solid body to draw yet'); return; }
    const proj = dr.sheet.projection; const F = ORIENTS.Front; const [W, H] = sheetSize(dr.sheet); const gap = 20;
    const at = {}; for (const dir of ['up', 'down', 'left', 'right']) { const f = projectedFrame(F, dir, proj); at[orientName(f)] = { dir, F: f }; }
    const names = ['Front', 'Top', 'Bottom', 'Left', 'Right', 'Back', 'Isometric']; const where = (k) => (k === 'Front' ? 'the main view' : k === 'Isometric' ? 'in a free corner' : k === 'Back' ? 'beside a side view' : { up: 'above', down: 'below', left: 'on the left', right: 'on the right' }[at[k].dir]);
    const vals = { Front: true }; for (const k of names.slice(1)) vals[k] = false;
    const box = (G, s, x, y) => ({ x0: x + s * G.box.u0, y0: y + s * G.box.v0, x1: x + s * G.box.u1, y1: y + s * G.box.v1 });
    const plan = (p) => {
      const pick = names.filter((k) => p[k]); if (!pick.length) return [];
      const g = (f) => this.geoFrame(f); const GF = g(F); const wd = (G) => G.box.u1 - G.box.u0, ht = (G) => G.box.v1 - G.box.v0;
      const sideOf = (dir) => Object.keys(at).find((k) => at[k].dir === dir); const leftK = sideOf('left'), rightK = sideOf('right');
      const backSide = p[rightK] && !p[leftK] ? 'right' : p[leftK] && !p[rightK] ? 'left' : proj === 'third' ? 'right' : 'left'; const sideK = backSide === 'left' ? leftK : rightK; const backF = projectedFrame(at[sideK].F, backSide, proj);
      const has = (k) => !!p[k]; const Gs = (k) => g(at[k].F);
      // the block of views: columns left | front | right (| back), rows up | front | down
      const colL = (has(leftK) || (has('Back') && backSide === 'left') ? wd(Gs(leftK)) : 0) + (has('Back') && backSide === 'left' ? gap + wd(g(backF)) : 0);
      const colR = (has(rightK) || (has('Back') && backSide === 'right') ? wd(Gs(rightK)) : 0) + (has('Back') && backSide === 'right' ? gap + wd(g(backF)) : 0);
      const upK = sideOf('up'), dnK = sideOf('down'); const rowU = has(upK) ? ht(Gs(upK)) : 0, rowD = has(dnK) ? ht(Gs(dnK)) : 0;
      const totW = (s) => s * (colL + wd(GF) + colR) + gap * ((colL ? 1 : 0) + (colR ? 1 : 0)); const totH = (s) => s * (rowU + ht(GF) + rowD) + gap * ((rowU ? 1 : 0) + (rowD ? 1 : 0));
      const availW = W - 2 * MARGIN - 20, availH = H - 2 * MARGIN - TB.h - 20; const sc = SCALES.find((k) => totW(k) <= availW && totH(k) <= availH) ?? SCALES[SCALES.length - 1];
      const cx = W / 2, cy = MARGIN + TB.h + (H - 2 * MARGIN - TB.h) / 2; const bx0 = cx - totW(sc) / 2, by0 = cy - totH(sc) / 2;
      const fx0 = bx0 + (colL ? sc * colL + gap : 0), fy0 = by0 + (rowD ? sc * rowD + gap : 0); const front = { name: 'Front', n: F.n, xAxis: F.x, x: fx0 - sc * GF.box.u0, y: fy0 - sc * GF.box.v0, s: sc, key: 'Front' };
      const FB = box(GF, sc, front.x, front.y); const out = []; if (has('Front')) out.push(front);
      const beside = (pv, PB, dir, f, name) => { const G = g(f); const v = { name, n: f.n, xAxis: f.x, dir, s: sc, key: name };
        if (dir === 'right') { v.y = pv.y; v.x = PB.x1 + gap - sc * G.box.u0; } else if (dir === 'left') { v.y = pv.y; v.x = PB.x0 - gap - sc * G.box.u1; } else if (dir === 'up') { v.x = pv.x; v.y = PB.y1 + gap - sc * G.box.v0; } else { v.x = pv.x; v.y = PB.y0 - gap - sc * G.box.v1; } v.box = box(G, sc, v.x, v.y); return v; };
      for (const k of [upK, dnK, leftK, rightK]) if (has(k)) out.push({ ...beside(front, FB, at[k].dir, at[k].F, k), parentKey: has('Front') ? 'Front' : null });
      if (has('Back')) { const side = out.find((w) => w.key === sideK) || beside(front, FB, backSide, at[sideK].F, sideK); out.push({ ...beside(side, side.box, backSide, backF, orientName(backF) || 'Back'), parentKey: out.includes(side) ? sideK : null }); }
      if (has('Isometric')) { const I = ORIENTS.Isometric; const G = g(I); const taken = out.map((w) => w.box || FB); const fits = (x0, y0) => { const b = { x0, y0, x1: x0 + sc * wd(G), y1: y0 + sc * ht(G) }; return b.x0 >= MARGIN + 5 && b.x1 <= W - MARGIN - 5 && b.y0 >= MARGIN + TB.h + 5 && b.y1 <= H - MARGIN - 5 && taken.every((t) => b.x1 + 8 < t.x0 || b.x0 - 8 > t.x1 || b.y1 + 8 < t.y0 || b.y0 - 8 > t.y1); };
        let spot = null; for (const [x0, y0] of [[W - MARGIN - 10 - sc * wd(G), H - MARGIN - 10 - sc * ht(G)], [MARGIN + 10, H - MARGIN - 10 - sc * ht(G)], [W - MARGIN - 10 - sc * wd(G), MARGIN + TB.h + 10], [MARGIN + 10, MARGIN + TB.h + 10]]) if (fits(x0, y0)) { spot = [x0, y0]; break; }
        if (!spot) spot = [W - MARGIN - 10 - sc * wd(G), H - MARGIN - 10 - sc * ht(G)]; out.push({ name: 'Isometric', n: I.n, xAxis: I.x, x: spot[0] - sc * G.box.u0, y: spot[1] - sc * G.box.v0, s: sc, key: 'Isometric', hiddenOff: true }); }
      return out;
    };
    A.openCmdPM({ kind: 'drwPlace', title: 'Projected View', icon: 'drwProj', values: vals,
      message: 'Tick the views to put on this sheet. They show in blue, laid out as the projection in Sheet Format puts them, at a scale that fits; ✓ adds them. The views around the front view stay lined up with it.',
      preview: (p) => { this.projPlan = plan(p); this.render(); }, cancel: () => { this.projPlan = null; this.render(); },
      ok: (p) => { const list = plan(p); this.projPlan = null; if (!list.length) { this.render(); return true; } this.doc.pushUndo('Projected View'); const ids = {}; const first = !dr.views.length; const sc = list[0].s; if (first) dr.sheet.scale = sc;
        for (const w of list) { const v = { id: this.newId(), name: w.name, n: w.n, xAxis: w.xAxis, hidden: !w.hiddenOff, tangent: true, x: w.x, y: w.y }; if (w.parentKey && ids[w.parentKey] != null) { v.parent = ids[w.parentKey]; v.dir = w.dir; } else if (!first) v.scale = sc; if (this.page) v.page = this.page; dr.views.push(v); ids[w.key] = v.id; }
        this.changed(); toast(`Added ${list.map((w) => w.name).join(', ')} at ${scaleText(sc)}`); return true; },
      schema: () => [{ title: 'Views to add', fields: names.map((k) => ({ type: 'check', key: k, label: `${k} (${where(k)})` })) }] });
    this.projPlan = plan(vals); this.render();
  }
  deleteView(id) {
    const dr = this.data; const v = dr.views.find((w) => w.id === id); if (!v) return; this.doc.pushUndo('Delete View'); const gone = this.removeViews(new Set([v])); this.sel = null; if (this.app.cmdPM?.kind === 'drwView') { this.app.cmdPM = null; this.app.pm.close(); } this.changed();
    if (gone.size > 1) toast(`Deleted ${v.name} and the ${gone.size - 1} view${gone.size > 2 ? 's' : ''} taken from it`);
  }
  /** A break in the middle with both ends the same length (the default) stays so: b mirrors a about the part's middle. */
  evenBreaks(dr) { for (const v of dr.views) { const k = v.brk; if (!k || (k.keep || 'both') !== 'both' || k.sym === false) continue; const B = this.rawGeo(v).box; const lo = k.axis === 'v' ? B.v0 : B.u0, hi = k.axis === 'v' ? B.v1 : B.u1;
    const e = Math.max(0.5, Math.min((hi - lo) / 2 - 0.5, Math.min(k.a, k.b) - lo)); const a = +(lo + e).toFixed(3), b = +(hi - e).toFixed(3); if (k.a !== a || k.b !== b) { k.a = a; k.b = b; } } }
  /** Break View: on the view tapped (or the longest view on the sheet), leave out the middle, then open its panel to adjust. */
  startBreak() {
    const dr = this.data; const here = dr.views.filter((w) => pageOf(w) === this.page && !w.detail); let v = here.find((w) => w.id === this.sel);
    if (!v) v = here.slice().sort((a, b) => { const L = (w) => { const B = this.rawGeo(w).box; return Math.max(B.u1 - B.u0, B.v1 - B.v0) * viewScale(dr, w); }; return L(b) - L(a); })[0];
    if (!v) { toast('Put a view on this sheet first'); return; }
    if (!v.brk) { const B = this.rawGeo(v).box; const ax = B.v1 - B.v0 > B.u1 - B.u0 ? 'v' : 'h'; const o = ax === 'v' ? B.v0 : B.u0, L = ax === 'v' ? B.v1 - B.v0 : B.u1 - B.u0; this.doc.pushUndo('Break View'); v.brk = { axis: ax, a: +(o + L * 0.35).toFixed(3), b: +(o + L * 0.65).toFixed(3), keep: 'both' }; this.changed(); toast(`${v.name}: the middle is left out. Drag the break lines, or choose in the panel to keep only one end.`, 4500); }
    this.select(v.id);
  }
  /** Removes views with the views projected from them and their details, and the dimensions on them. Returns what went. */
  removeViews(gone) {
    const dr = this.data; for (const v of [...gone]) for (const w of this.family(v)) gone.add(w);
    for (let grew = true; grew;) { grew = false; for (const w of dr.views) if (!gone.has(w) && (w.detail && [...gone].some((o) => o.id === w.detail.of) || [...gone].some((o) => o.id === w.parent))) { gone.add(w); grew = true; } }
    dr.views = dr.views.filter((w) => !gone.has(w)); dr.dims = dr.dims.filter((d) => dr.views.some((w) => w.id === d.view)); return gone;
  }

  // ---------- sheets ----------
  /** The sheet tabs under the drawing: one per sheet, and + to add one. */
  renderPages() {
    if (!this.pagesEl) return; const n = pageCount(this.data); const key = `${n}|${this.page}`; if (key === this._pagesKey) return; this._pagesKey = key; this.pagesEl.innerHTML = '';
    const tab = (txt, tip, fn, on) => { const b = document.createElement('button'); b.textContent = txt; b.title = tip; if (on) b.className = 'on'; b.addEventListener('pointerdown', (e) => e.stopPropagation()); b.addEventListener('click', (e) => { e.stopPropagation(); fn(); }); this.pagesEl.appendChild(b); return b; };
    for (let i = 0; i < n; i++) { const b = tab(`Sheet ${i + 1}`, i === this.page ? 'This sheet. Right click, or hold, to delete it.' : `Show sheet ${i + 1}`, () => this.setPage(i), i === this.page); const menu = (x, y) => { this._menuT = performance.now(); showMenu([{ label: 'Add Sheet', action: () => this.addPage() }, { label: `Delete Sheet ${i + 1}`, disabled: n < 2, action: () => this.deletePage(i) }], x, y); };
      b.addEventListener('contextmenu', (e) => { e.preventDefault(); e.stopPropagation(); menu(e.clientX, e.clientY); }); let t = 0; b.addEventListener('touchstart', (e) => { const p = e.touches[0]; t = setTimeout(() => menu(p.clientX, p.clientY), 550); }, { passive: true }); for (const k of ['touchend', 'touchmove', 'touchcancel']) b.addEventListener(k, () => clearTimeout(t), { passive: true }); }
    tab('+', 'Add a sheet: a second page of the drawing for more views of the same part', () => this.addPage());
  }
  setPage(i) { this.page = Math.max(0, Math.min(pageCount(this.data) - 1, i)); this.sel = null; this.selDim = null; const A = this.app; if (A.cmdPM?.kind === 'drwView' || A.cmdPM?.kind === 'drwDimEdit') A.pmCancel(); this.render(); }
  addPage() { const dr = this.data; this.doc.pushUndo('Add Sheet'); dr.pages = pageCount(dr) + 1; this.changed(); this.setPage(dr.pages - 1); toast(`Sheet ${dr.pages} added: put views on it with Model View or Detail View. Save PDF gives one page per sheet.`, 4000); }
  async deletePage(i) {
    const dr = this.data; const n = pageCount(dr); if (n < 2) return; const here = dr.views.filter((v) => pageOf(v) === i);
    if (here.length) { const ok = await dialog({ title: 'Delete Sheet', body: `Delete sheet ${i + 1} and the ${here.length} view${here.length > 1 ? 's' : ''} on it?`, buttons: [{ label: 'Delete', value: true, def: true }, { label: 'Cancel', value: null }] }); if (!ok) return; }
    this.doc.pushUndo('Delete Sheet'); this.removeViews(new Set(here)); for (const v of dr.views) if (pageOf(v) > i) { v.page = pageOf(v) - 1; if (!v.page) delete v.page; }
    dr.pages = n - 1; this.page = Math.min(this.page >= i && this.page > 0 ? this.page - 1 : this.page, pageCount(dr) - 1); this.sel = null; this.changed(); this.render(true);
  }
  /** Moves a view, with the views projected from it, to another sheet. */
  moveToPage(w, pg) { if (pageOf(w) === pg) return; for (const c of this.family(w)) { if (pg) c.page = pg; else delete c.page; } this.sel = null; this.setPage(pg); toast(`${w.name} moved to sheet ${pg + 1}`); }

  openView(v) {
    if (v.detail) { this.openDetailView(v); return; }
    const A = this.app; const dr = this.data; const isChild = v.parent != null; const name = orientName(frameOf(v));
    const pages = Array.from({ length: pageCount(dr) }, (_, i) => `Sheet ${i + 1}`);
    const KEEP = { none: 'No break', both: 'Leave out the middle', start: 'Keep only the start', end: 'Keep only the end' }; const AX = { h: 'Along the width (left to right)', v: 'Along the height (bottom to top)' };
    const R0 = this.rawGeo(v).box; const startOf = (ax) => (ax === 'v' ? R0.v0 : R0.u0); const lenOf = (ax) => (ax === 'v' ? R0.v1 - R0.v0 : R0.u1 - R0.u0); const ax0 = v.brk?.axis || (R0.v1 - R0.v0 > R0.u1 - R0.u0 ? 'v' : 'h');
    const vals = { brkSym: v.brk?.sym !== false, brkKeep: KEEP[v.brk?.keep || (v.brk ? 'both' : 'none')], brkAxis: AX[ax0], brkA: +((v.brk ? v.brk.a : startOf(ax0) + lenOf(ax0) * 0.35) - startOf(ax0)).toFixed(2), brkB: +((v.brk ? v.brk.b : startOf(ax0) + lenOf(ax0) * 0.65) - startOf(ax0)).toFixed(2), sheetNo: pages[pageOf(v)], name: v.name, orient: name || '(custom)', useSheet: v.scale == null, scale: scaleText(viewScale(dr, v)), hidden: v.hidden !== false, tangent: v.tangent !== false };
    let undone = false; const before = () => { if (!undone) { undone = true; this.doc.pushUndo('Drawing View'); } };
    const apply = (p) => {
      const w = dr.views.find((x) => x.id === v.id); if (!w) return; before();
      w.name = (p.name || '').trim() || w.name; w.hidden = !!p.hidden; w.tangent = !!p.tangent;
      if (!isChild) { if (p.orient !== (orientName(frameOf(w)) || '(custom)') && ORIENTS[p.orient]) { const F = ORIENTS[p.orient]; const G0 = this.geo(w), s = viewScale(dr, w); const cx = w.x + s * (G0.box.u0 + G0.box.u1) / 2, cy = w.y + s * (G0.box.v0 + G0.box.v1) / 2; w.n = F.n; w.xAxis = F.x; const G = this.geo(w); w.x = cx - s * (G.box.u0 + G.box.u1) / 2; w.y = cy - s * (G.box.v0 + G.box.v1) / 2; for (const c of this.family(w)) if (c !== w) { const cf = projectedFrame(frameOf(dr.views.find((q) => q.id === c.parent)), c.dir, dr.sheet.projection); c.n = cf.n; c.xAxis = cf.x; c.name = orientName(cf) || c.name; } }
        if (p.useSheet) delete w.scale; else { const s = parseScale(p.scale); if (s) w.scale = s; } }
      { const keep = Object.keys(KEEP).find((k) => KEEP[k] === p.brkKeep) || 'none'; if (keep === 'none') delete w.brk; else { const ax = p.brkAxis === AX.v ? 'v' : 'h'; const o = startOf(ax), L = lenOf(ax); let a = Math.max(0.5, Math.min(L - 0.5, +p.brkA || L * 0.35)), b = Math.max(0.5, Math.min(L - 0.5, +p.brkB || L * 0.65)); if (keep === 'both' && p.brkSym) { a = Math.min(a, L / 2 - 0.5); b = L - a; } if (keep === 'both' && b <= a + 0.5) b = Math.min(L - 0.25, a + 1); w.brk = { axis: ax, a: +(o + a).toFixed(3), b: +(o + b).toFixed(3), keep }; if (keep === 'both' && !p.brkSym) w.brk.sym = false; } }
      this.doc.dirty = true; this.render(); const pg = pages.indexOf(p.sheetNo); if (!isChild && pg >= 0 && pg !== pageOf(w)) this.moveToPage(w, pg);
    };
    A.openCmdPM({ kind: 'drwView', title: 'Drawing View', icon: 'drwModel', values: vals, message: isChild ? `Projected from ${esc(dr.views.find((w) => w.id === v.parent)?.name || 'a view')}: it keeps that view's scale and stays lined up with it.` : 'Drag the view on the sheet to move it; the views projected from it move along.',
      preview: (p) => apply(p), ok: (p) => { apply(p); if (this.sel === v.id) this.sel = null; this.changed(); return true; }, cancel: () => { if (this.sel === v.id) this.sel = null; this.changed(); },
      schema: () => [{ title: 'View', fields: [{ type: 'text', key: 'name', label: 'Name' }, ...(isChild ? [] : [{ type: 'combo', key: 'orient', label: 'Orientation', options: name ? ORIENT_NAMES : ['(custom)', ...ORIENT_NAMES] }])] },
        ...(isChild ? [] : [{ title: 'Scale', fields: [{ type: 'check', key: 'useSheet', label: `Use sheet scale (${scaleText(dr.sheet.scale)})` }, { type: 'combo', key: 'scale', options: SCALES.map(scaleText), when: (p) => !p.useSheet }] }]),
        { title: 'Display', fields: [{ type: 'check', key: 'hidden', label: 'Hidden lines visible' }, { type: 'check', key: 'tangent', label: 'Tangent edges visible' }] },
        { title: 'Break (long parts)', fields: [{ type: 'combo', key: 'brkKeep', options: Object.values(KEEP) }, { type: 'combo', key: 'brkAxis', options: Object.values(AX), when: (p) => p.brkKeep !== KEEP.none },
          { type: 'check', key: 'brkSym', label: 'Both ends the same length (break in the middle)', when: (p) => p.brkKeep === KEEP.both },
          { type: 'num', key: 'brkA', unit: 'mm', label: 'Each end shows', min: 0, when: (p) => p.brkKeep === KEEP.both && p.brkSym }, { type: 'num', key: 'brkA', unit: 'mm', label: 'Break at (from the start)', min: 0, when: (p) => (p.brkKeep === KEEP.both && !p.brkSym) || p.brkKeep === KEEP.start }, { type: 'num', key: 'brkB', unit: 'mm', label: 'Part resumes at (from the start)', min: 0, when: (p) => p.brkKeep === KEEP.both && !p.brkSym }, { type: 'num', key: 'brkB', unit: 'mm', label: 'Break at (from the start)', min: 0, when: (p) => p.brkKeep === KEEP.end },
          { type: 'info', text: 'Dimensions keep the part\'s true sizes. You can also drag a break line on the sheet.', when: (p) => p.brkKeep !== KEEP.none }] },
        ...(!isChild && pages.length > 1 ? [{ title: 'Sheet', fields: [{ type: 'combo', key: 'sheetNo', options: pages }] }] : []),
        { title: 'View', fields: [{ type: 'button', label: 'Delete View', action: () => this.deleteView(v.id) }] }] });
    this.sel = v.id; this.render();
  }

  // ---------- sheet ----------
  openSheet() {
    const A = this.app; const dr = this.data; const S = dr.sheet; let undone = false;
    const v = { size: S.size, orient: S.orient, scale: scaleText(S.scale), projection: S.projection === 'third' ? 'Third angle (ANSI)' : 'First angle (ISO)', title: S.title, number: S.number, material: S.material, drawn: S.drawn, date: S.date };
    const apply = (p) => { if (!undone) { undone = true; this.doc.pushUndo('Sheet Format'); } const was = S.projection; Object.assign(S, { size: p.size, orient: p.orient, scale: parseScale(p.scale) || S.scale, projection: /^Third/.test(p.projection) ? 'third' : 'first', title: p.title, number: p.number, material: p.material, drawn: p.drawn, date: p.date });
      if (S.projection !== was) this.flipSides(dr);
      this.doc.dirty = true; this.render(); };
    A.openCmdPM({ kind: 'drwSheet', title: 'Sheet Format', icon: 'drwSheet', values: v, preview: (p) => apply(p), ok: (p) => { apply(p); this.changed(); return true; },
      schema: () => [{ title: 'Sheet', fields: [{ type: 'combo', key: 'size', label: 'Size', options: Object.keys(SHEETS) }, { type: 'combo', key: 'orient', label: 'Orientation', options: ['Landscape', 'Portrait'] }, { type: 'combo', key: 'scale', label: 'Scale', options: SCALES.map(scaleText) }] },
        { title: 'Projection', fields: [{ type: 'radio', key: 'projection', options: ['First angle (ISO)', 'Third angle (ANSI)'] }, { type: 'info', text: 'First angle puts the top view below the front view and the right view on its left; third angle puts them above and on the right. Views already on the sheet move to their new side.' }] },
        { title: 'Title Block', fields: [{ type: 'text', key: 'title', label: 'Title' }, { type: 'text', key: 'number', label: 'Drawing number' }, { type: 'text', key: 'material', label: 'Material' }, { type: 'text', key: 'drawn', label: 'Drawn by' }, { type: 'text', key: 'date', label: 'Date' }] }] });
  }

  /** First ⇄ third angle: each projected view keeps what it shows and moves to the other side of its parent. */
  flipSides(dr) {
    const byId = new Map(dr.views.map((v) => [v.id, v])); const ctr = (v) => { const B = paperBox(dr, v, this.geo(v)); return [(B.x0 + B.x1) / 2, (B.y0 + B.y1) / 2]; };
    const kids = dr.views.filter((w) => byId.has(w.parent)); const off = new Map(kids.map((w) => { const a = ctr(w), b = ctr(byId.get(w.parent)); return [w, [a[0] - b[0], a[1] - b[1]]]; }));
    const depth = (w) => (byId.has(w.parent) ? 1 + depth(byId.get(w.parent)) : 0); kids.sort((a, b) => depth(a) - depth(b));
    for (const w of kids) { const par = byId.get(w.parent); const o = off.get(w); const pc = ctr(par), wc = ctr(w); w.dir = { left: 'right', right: 'left', up: 'down', down: 'up' }[w.dir];
      if (w.dir === 'left' || w.dir === 'right') { w.x += pc[0] - o[0] - wc[0]; w.y = par.y; } else { w.y += pc[1] - o[1] - wc[1]; w.x = par.x; } }
  }

  // ---------- dimensions ----------
  viewOf(id) { return this.data.views.find((w) => w.id === id); }
  lists(v, G) { return [G.vis, G.tan, v.hidden !== false ? G.hid : []]; }
  toView(v, p) { const s = viewScale(this.data, v); const q = [(p[0] - v.x) / s, (p[1] - v.y) / s]; return v.brk ? breakMap(v.brk, s).back(q) : q; }
  placer(v) { const s = viewScale(this.data, v); const M = v.brk && breakMap(v.brk, s); return (q) => { const r = M ? M.forward(q) : q; const out = [v.x + s * r[0], v.y + s * r[1]]; if (r.cut) out.cut = true; return out; }; }
  /** A dimension's items as they are now; lost: an item's edge is gone, so the items as they were are used. */
  dimItems(d) { const v = this.viewOf(d.view); if (!v || !this.app.ctx) return null; const G = this.measureGeo(v); if (G.pending) return null; /* its projection is still coming from the build worker */ let lost = false; const items = d.items.map((it) => { const r = resolveItem(it, frameOf(v), this.app.ctx, this.lists(v, G)); if (!r) { lost = true; return { kind: it.kind, g: it.g }; } return r; }); return { v, items, lost }; }
  dimsPrims(screen, page) {
    const out = [], hits = []; for (const d of this.data.dims) {
      const R = this.dimItems(d); if (!R || (page != null && pageOf(R.v) !== page)) continue; let M = null; try { M = measure(d, R.items); } catch (e) { console.warn('dimension', e); } if (!M) continue; M = this.inLens(R.v, M);
      const color = R.lost ? '#c62828' : screen && d.id === this.selDim ? '#1e88e5' : undefined; const P = dimPrims(d, M, this.placer(R.v), viewScale(this.data, R.v), color ? { color } : {});
      out.push(...P); const t = P.find((p) => p.k === 'text'); if (t) hits.push({ d, box: textBox(t), segs: P.filter((q) => q.k === 'line').map((q) => [q.a, q.b]) });
    }
    return { prims: out, hits };
  }
  /** The dimension under a paper point: its value (with a finger's width around it), or, unless textOnly, one of its lines. */
  dimHit(p, textOnly) {
    const m = Math.max(1, 10 / (this.cam?.z || 1)); for (const h of this.dimHits || []) { const b = h.box; if (p[0] >= b.x0 - m && p[0] <= b.x1 + m && p[1] >= b.y0 - m && p[1] <= b.y1 + m) return h.d; }
    if (textOnly) return null; const tol = Math.max(0.8, 7 / (this.cam?.z || 1)); let best = null, bd = tol;
    for (const h of this.dimHits || []) for (const [a, b] of h.segs || []) { const ex = b[0] - a[0], ey = b[1] - a[1]; const L = ex * ex + ey * ey; const t = L ? Math.max(0, Math.min(1, ((p[0] - a[0]) * ex + (p[1] - a[1]) * ey) / L)) : 0; const d = Math.hypot(a[0] + ex * t - p[0], a[1] + ey * t - p[1]); if (d < bd) { bd = d; best = h.d; } }
    return best;
  }
  startDim() { const A = this.app; this.sel = null; this.selDim = null; this.dimTool = { items: [], view: null, at: null };
    A.openCmdPM({ kind: 'drwDim', title: 'Smart Dimension', icon: 'drwDim', values: {}, message: 'Click a line, a circle or arc, a corner, or two of them in one view; then click where the dimension goes. Drag a dimension\'s value to move it. Drag on empty paper to move around; Esc starts the dimension again.', cancel: () => { this.dimTool = null; this.render(); }, ok: () => { this.dimTool = null; this.render(); return true; }, schema: () => [] }); this.render(); }
  /** What the pointer is on: { v, item } in the view the dimension uses so far. */
  pickAt(p) { const T = this.dimTool; const v = T?.view != null ? this.viewOf(T.view) : this.hit(p); if (!v) return null; const G = this.measureGeo(v); const s = viewScale(this.data, v); const item = pickItem(this.lists(v, G), this.toView(v, p), 8 / (this.cam.z * s)); return item ? { v, item } : null; }
  dimClick(p) {
    const T = this.dimTool; if (!T) return; const k = dimKind(T.items); const h = this.pickAt(p);
    if (h && T.items.length < 2 && !T.items.some((it) => sameItem(it, h.item)) && (T.items.length === 0 || dimKind([...T.items, h.item]))) {
      const ref = linkItem(h.item, frameOf(h.v), this.app.ctx); T.items.push({ ...h.item, ...(ref ? { ref } : {}) }); T.view = h.v.id; this.render(); return; }
    if (!k) { if (!h) toast('Click a line, circle, arc or corner in a view'); return; }
    const v = this.viewOf(T.view); const t = this.toView(v, p); const d = { id: this.newId(), view: v.id, kind: k.kind, mode: k.mode, items: T.items.map((it) => ({ kind: it.kind, ...(it.ref ? { ref: it.ref } : {}), g: it.g })), t, dec: 2 };
    const M = measure(d, T.items); if (!M) return; if (d.kind === 'lin') d.mode = M.mode;
    this.doc.pushUndo('Dimension'); this.data.dims.push(d); T.items = []; T.view = null; this.changed();
  }
  dimToolPrims() {
    const T = this.dimTool; if (!T) return []; const out = []; const hl = (v, it, color) => { const P = this.placer(v); const s = viewScale(this.data, v); const g = it.g; const st = { w: 0.5, color };
      if (it.kind === 'line') out.push({ k: 'line', a: P(g.a), b: P(g.b), ...st }); else if (it.kind === 'circle') out.push({ k: 'circle', c: P(g.c), r: g.r * s, ...st }); else out.push({ k: 'circle', c: P(g.p), r: 0.8, ...st }); };
    const v = T.view != null ? this.viewOf(T.view) : null; if (v) for (const it of T.items) hl(v, it, '#1e88e5');
    if (!T.at) return out; const h = this.pickAt(T.at);
    if (h && T.items.length < 2 && !T.items.some((it) => sameItem(it, h.item))) hl(h.v, h.item, '#ff8c00');
    else { const k = dimKind(T.items); if (k && v) { const d = { kind: k.kind, mode: k.mode, t: this.toView(v, T.at), dec: 2, items: T.items }; const M = measure(d, T.items); if (M) out.push(...dimPrims(d, this.inLens(v, M), this.placer(v), viewScale(this.data, v), { color: '#ff8c00' })); } }
    return out;
  }
  selectDim(id) {
    const d = this.data.dims.find((x) => x.id === id); if (!d) return; this.sel = null; const A = this.app; const R = this.dimItems(d); const M = R && measure(d, R.items);
    const vals = { dec: String(d.dec ?? 2), zeros: !!d.zeros, as: d.kind === 'rad' ? 'Radius' : 'Diameter', tol: d.tol === 'sym' ? 'Symmetric ±' : d.tol === 'dev' ? 'Deviation +/-' : 'None', up: d.up ?? 0.1, lo: d.lo ?? 0.1, pre: d.pre || '', suf: d.suf || '' };
    let undone = false; const apply = (p) => { const x = this.data.dims.find((q) => q.id === id); if (!x) return; if (!undone) { undone = true; this.doc.pushUndo('Dimension'); }
      x.dec = +p.dec; x.zeros = !!p.zeros; if (x.kind === 'dia' || x.kind === 'rad') x.kind = p.as === 'Radius' ? 'rad' : 'dia'; x.tol = p.tol === 'Symmetric ±' ? 'sym' : p.tol === 'Deviation +/-' ? 'dev' : undefined; if (!x.tol) delete x.tol; x.up = +p.up || 0; x.lo = +p.lo || 0; x.pre = p.pre; x.suf = p.suf; if (!x.pre) delete x.pre; if (!x.suf) delete x.suf; this.doc.dirty = true; this.render(); };
    const unit = d.kind === 'ang' ? 'deg' : 'mm';
    A.openCmdPM({ kind: 'drwDimEdit', title: 'Dimension', icon: 'drwDim', values: vals, message: R?.lost ? 'An edge this dimension measured is no longer in the model, so it shows the last value it had (red). Delete it and dimension the new edge.' : 'Drag the value or the dimension line on the sheet to move the dimension.',
      preview: (p) => apply(p), ok: (p) => { apply(p); if (this.selDim === id) this.selDim = null; this.changed(); return true; }, cancel: () => { if (this.selDim === id) this.selDim = null; this.changed(); },
      schema: () => [{ title: 'Value', fields: [{ type: 'info', text: () => { const x = this.data.dims.find((q) => q.id === id); const r = x && this.dimItems(x); const m = r && measure(x, r.items); return m ? `<b>${esc(formatValue(x, m))}</b>` : ''; } }, ...(d.kind === 'dia' || d.kind === 'rad' ? [{ type: 'radio', key: 'as', options: ['Diameter', 'Radius'] }] : [])] },
        { title: 'Precision', fields: [{ type: 'combo', key: 'dec', label: 'Decimal places', options: ['0', '1', '2', '3', '4'] }, { type: 'check', key: 'zeros', label: 'Keep trailing zeros' }] },
        { title: 'Tolerance', fields: [{ type: 'combo', key: 'tol', options: ['None', 'Symmetric ±', 'Deviation +/-'] }, { type: 'num', key: 'up', unit, label: 'Upper', min: 0, when: (p) => p.tol !== 'None' }, { type: 'num', key: 'lo', unit, label: 'Lower', min: 0, when: (p) => p.tol === 'Deviation +/-' }] },
        { title: 'Text', fields: [{ type: 'text', key: 'pre', label: 'Before the value (e.g. 4× )' }, { type: 'text', key: 'suf', label: 'After the value' }] },
        { title: 'Dimension', fields: [{ type: 'button', label: 'Delete Dimension', action: () => this.deleteDim(id) }] }] });
    this.selDim = id; this.render(); void M;
  }
  deleteDim(id) { const dr = this.data; if (!dr.dims.some((d) => d.id === id)) return; this.doc.pushUndo('Delete Dimension'); dr.dims = dr.dims.filter((d) => d.id !== id); this.selDim = null; if (this.app.cmdPM?.kind === 'drwDimEdit') { this.app.cmdPM = null; this.app.pm.close(); } this.changed(); }

  // ---------- detail views ----------
  breakHit(p) { const tol = Math.max(0.8, 9 / (this.cam?.z || 1)); for (const h of this.breakHits || []) for (let k = 1; k < h.pts.length; k++) { const a = h.pts[k - 1], b = h.pts[k]; const ex = b[0] - a[0], ey = b[1] - a[1]; const L = ex * ex + ey * ey; const t = L ? Math.max(0, Math.min(1, ((p[0] - a[0]) * ex + (p[1] - a[1]) * ey) / L)) : 0; if (Math.hypot(a[0] + ex * t - p[0], a[1] + ey * t - p[1]) < tol) return h; } return null; }
  markHit(p) { for (const h of this.markHits || []) { const b = h.box; if (p[0] >= b.x0 - 1.5 && p[0] <= b.x1 + 1.5 && p[1] >= b.y0 - 1.5 && p[1] <= b.y1 + 1.5) return h.v; } return null; }
  marksPrims(page) { const dr = this.data; const out = []; for (const v of dr.views) if (v.detail) out.push(...detailMarks(dr, v)); return page == null ? out : out.filter((q) => (q.page || 0) === page); }
  startDetail() {
    const A = this.app; const dr = this.data; this.sel = null; this.selDim = null; this.dimTool = null; const label = nextDetailLabel(dr);
    this.detailTool = { c: null, view: null, at: null, label, scale: 'Twice the view' };
    const vals = { label, scale: 'Twice the view' }; const msg = () => (this.detailTool?.c ? '<b>2.</b> Tap the edge of the circle.' : this.place?.detail ? '<b>3.</b> Tap the sheet where the detail goes, or ✓ to keep it where it is shown.' : '<b>1.</b> Drag a circle over the area to show larger: put your finger on its middle and pull out to its size.');
    A.openCmdPM({ kind: 'drwDetail', title: 'Detail View', icon: 'drwDetail', values: vals, message: 'Drag a circle over the area of a view (or tap its middle, then its edge), then tap where the detail goes. Drag on empty paper to move around.',
      preview: (p) => { const T = this.detailTool || this.place; if (T) { T.label = (p.label || '').trim() || label; T.scaleOpt = p.scale; if (this.place?.detail) { this.place.name = `Detail ${this.place.label}`; this.place.scale = this.detailScaleFor(this.place.detail.of, p.scale); } } this.render(); },
      cancel: () => { this.detailTool = null; this.endPlace(); this.app.ribbon.render(); },
      ok: () => { if (this.place?.detail?.r && this.place.at) this.finishPlace(this.place.at); else { this.detailTool = null; this.endPlace(); } return true; },
      schema: () => [{ title: 'Detail', fields: [{ type: 'info', text: () => msg() }, { type: 'text', key: 'label', label: 'Letter' }, { type: 'combo', key: 'scale', label: 'Scale', options: ['Twice the view', ...DETAIL_SCALES.map(scaleText)] }] }] });
    this.render();
  }
  detailScaleFor(of, opt) { const src = this.viewOf(of); const s0 = src ? viewScale(this.data, src) : this.data.sheet.scale; return (opt && opt !== 'Twice the view' && parseScale(opt)) || detailScale(s0); }
  detailClick(p) {
    const T = this.detailTool; if (!T) return;
    if (!T.c) { const v = this.hit(p); if (!v || v.detail) { toast(v ? 'Take the detail from the view itself, not from a detail' : 'Click inside a view'); return; } T.view = v.id; T.c = this.toView(v, p); this.render(); this.pmRefresh(); return; }
    const v = this.viewOf(T.view); if (!v) { this.detailTool = null; return; } const q = this.toView(v, p); const r = Math.hypot(q[0] - T.c[0], q[1] - T.c[1]); if (r * viewScale(this.data, v) < 1) return;
    this.detailTool = null; this.place = { detail: { of: v.id, c: T.c.map((x) => +x.toFixed(4)), r: +r.toFixed(4) }, F: frameOf(v), name: `Detail ${T.label}`, label: T.label, scale: this.detailScaleFor(v.id, T.scaleOpt), hidden: v.hidden !== false, tangent: v.tangent !== false, at: null };
    const P = this.place; const s0 = viewScale(this.data, v); let spot = this.freeSpot(v, P.scale * r);
    if (!spot.free && (!T.scaleOpt || T.scaleOpt === 'Twice the view')) for (const k of DETAIL_SCALES) { if (k >= P.scale || k <= s0 * 1.01) continue; const q = this.freeSpot(v, k * r); if (q.free) { P.scale = k; spot = q; break; } } // too big for the empty paper: the largest standard scale that fits, still larger than the view
    P.at = spot.at; this.render(); this.pmRefresh();
  }
  pmRefresh() { const A = this.app; if (A.cmdPM?.kind === 'drwDetail' && A.pm?.cfg) A.pm.render(); A.ribbon.render(); }
  /** Where a new detail of radius R (paper mm) is first shown: beside its view, on empty paper if there is some. */
  freeSpot(v, R) {
    const dr = this.data; const [W, H] = sheetSize(dr.sheet); const B = paperBox(dr, v, this.geo(v)); const mx = (B.x0 + B.x1) / 2, my = (B.y0 + B.y1) / 2;
    const boxes = [...dr.views.filter((w) => pageOf(w) === this.page).map((w) => paperBox(dr, w, this.geo(w))), { x0: W - MARGIN - TB.w, y0: MARGIN, x1: W - MARGIN, y1: MARGIN + TB.h }];
    // every spot on a 5 mm grid: as little overlap with other views (and the title block) as possible, then nearest the view
    const lap = (x, y) => { let a = 0; const c = { x0: x - R, y0: y - R - 14, x1: x + R, y1: y + R }; for (const b of boxes) a += Math.max(0, Math.min(c.x1, b.x1 + 3) - Math.max(c.x0, b.x0 - 3)) * Math.max(0, Math.min(c.y1, b.y1 + 3) - Math.max(c.y0, b.y0 - 3)); return a; };
    let best = [W / 2, H / 2], bc = Infinity; const x0 = Math.min(W / 2, MARGIN + 2 + R), x1 = Math.max(W / 2, W - MARGIN - 2 - R), y0 = Math.min(H / 2, MARGIN + 16 + R), y1 = Math.max(H / 2, H - MARGIN - 2 - R);
    for (let x = x0; x <= x1 + 1e-9; x += 5) for (let y = y0; y <= y1 + 1e-9; y += 5) { const c = lap(x, y) * 1000 + Math.hypot(x - mx, y - my); if (c < bc) { bc = c; best = [x, y]; } }
    return { at: best, free: lap(...best) === 0 };
  }
  detailToolPrims() {
    const T = this.detailTool; if (!T?.c) return []; const v = this.viewOf(T.view); if (!v) return []; const P = this.placer(v); const s = viewScale(this.data, v); const k = 7 / (this.cam?.z || 1); const m = P(T.c); const out = [{ k: 'line', a: [m[0] - k, m[1]], b: [m[0] + k, m[1]], w: 0.35, color: '#ff8c00' }, { k: 'line', a: [m[0], m[1] - k], b: [m[0], m[1] + k], w: 0.35, color: '#ff8c00' }];
    if (T.at) { const q = this.toView(v, T.at); const r = Math.hypot(q[0] - T.c[0], q[1] - T.c[1]); out.push({ k: 'circle', c: P(T.c), r: r * s, w: 0.35, color: '#ff8c00' }); }
    return out;
  }
  openDetailView(v) {
    const A = this.app; const dr = this.data; const src = this.viewOf(v.detail.of);
    const pages = Array.from({ length: pageCount(dr) }, (_, i) => `Sheet ${i + 1}`);
    const vals = { sheetNo: pages[pageOf(v)], name: v.name, label: v.label || '', scale: scaleText(viewScale(dr, v)), r: v.detail.r, hidden: v.hidden !== false, tangent: v.tangent !== false };
    let undone = false; const before = () => { if (!undone) { undone = true; this.doc.pushUndo('Detail View'); } };
    const apply = (p) => {
      const w = dr.views.find((x) => x.id === v.id); if (!w) return; before(); const oldName = `Detail ${w.label}`;
      const L = (p.label || '').trim() || w.label; if (L !== w.label) { if (w.name === oldName) w.name = `Detail ${L}`; w.label = L; } else w.name = (p.name || '').trim() || w.name;
      w.hidden = !!p.hidden; w.tangent = !!p.tangent; if (+p.r > 0) w.detail.r = +p.r;
      const s0 = viewScale(dr, w), s1 = parseScale(p.scale) || s0; const c = w.detail.c; const cx = w.x + s0 * c[0], cy = w.y + s0 * c[1]; w.scale = s1; w.x = cx - s1 * c[0]; w.y = cy - s1 * c[1];
      this.doc.dirty = true; this.render(); const pg = pages.indexOf(p.sheetNo); if (pg >= 0 && pg !== pageOf(w)) this.moveToPage(w, pg);
    };
    A.openCmdPM({ kind: 'drwView', title: 'Detail View', icon: 'drwDetail', values: vals, message: `Detail of ${esc(src?.name || 'a view')}. Drag the view on the sheet to move it, and drag its letter on ${esc(src?.name || 'the view')} to where it reads best. Once selected, drag inside the circle to slide the part in it, and + / − beside it to zoom.`,
      preview: (p) => apply(p), ok: (p) => { apply(p); if (this.sel === v.id) this.sel = null; this.changed(); return true; }, cancel: () => { if (this.sel === v.id) this.sel = null; this.changed(); },
      schema: () => [{ title: 'Detail', fields: [{ type: 'text', key: 'name', label: 'Name' }, { type: 'text', key: 'label', label: 'Letter' }, { type: 'combo', key: 'scale', label: 'Scale', options: [...new Set([...DETAIL_SCALES, viewScale(dr, v)])].sort((a, b) => b - a).map(scaleText) }, { type: 'num', key: 'r', unit: 'mm', label: 'Circle radius (on the part)', min: 0.01 }] },
        { title: 'Display', fields: [{ type: 'check', key: 'hidden', label: 'Hidden lines visible' }, { type: 'check', key: 'tangent', label: 'Tangent edges visible' }] },
        ...(pages.length > 1 ? [{ title: 'Sheet', fields: [{ type: 'combo', key: 'sheetNo', options: pages }] }] : []),
        { title: 'View', fields: [{ type: 'button', label: 'Delete View', action: () => this.deleteView(v.id) }] }] });
    this.sel = v.id; this.render();
  }

  // ---------- output ----------
  /** Everything on one sheet, as printed. */
  allPrims(page = this.page) { const dr = this.data; alignViews(dr); const out = []; for (const v of dr.views) if (pageOf(v) === page) { const G = this.geo(v); out.push(...viewPrims(dr, v, G), ...breakPrims(dr, v, G)); } return out.concat(this.marksPrims(page), this.dimsPrims(false, page).prims, sheetPrims(dr, page)); }
  pagesPrims() { return Array.from({ length: pageCount(this.data) }, (_, i) => this.allPrims(i)); }
  fileBase() { return (this.data.sheet.number || this.doc.name || 'Drawing').replace(/[\\/:*?"<>|]/g, '_'); }
  async savePDF() {
    const dr = this.data; const [W, H] = sheetSize(dr.sheet); const bytes = writePDF(W, H, await this.settle(() => this.pagesPrims()), { title: dr.sheet.title || this.doc.name }); // one page per sheet
    const name = this.fileBase() + '.pdf'; if (await saveOutput(name, new Blob([bytes], { type: 'application/pdf' }))) toast(`Saved ${name}`);
  }
  openDXF() {
    const A = this.app; const v = { what: 'The sheet as drawn' };
    A.openCmdPM({ kind: 'drwDXF', title: 'Save DXF', icon: 'drwDXF', values: v, ok: (p) => { this.saveDXF(p.what !== 'The sheet as drawn'); return true; },
      schema: () => [{ title: 'Contents', fields: [{ type: 'radio', key: 'what', options: ['The sheet as drawn', 'The views at full size (1:1)'] }, { type: 'info', text: (p) => (p.what === 'The sheet as drawn' ? 'Border, title block, views and dimensions, at the size they have on paper.' : 'Only the views, at the true size of the part, laid out as on the sheet, without dimensions: for cutting or for CAM.') }] }] });
  }
  async saveDXF(full) {
    await this.settle(() => { for (const v of this.data.views) this.rawGeo(v); return this.pagesPrims(); }); /* every view projected first (Build in Background) */
    const dr = this.data; alignViews(dr); const toEnt = (p) => (p.k === 'line' ? { type: 'line', a: p.a, b: p.b } : p.k === 'circle' ? { type: 'circle', c: p.c, r: p.r } : p.k === 'arc' ? { type: 'arc', c: p.c, r: p.r, a0: p.a0, a1: p.a1 } : p.k === 'poly' ? { type: 'poly', pts: p.pts, closed: p.closed } : p.k === 'fill' ? { type: 'solid', pts: p.pts } : { type: 'text', p: p.p, h: p.h, s: p.s, rot: p.rot, anchor: p.anchor });
    let ents = [];
    const [W] = sheetSize(dr.sheet); const gapX = (pg) => pg * (W + 20); // sheet 2 and on beside sheet 1, to the right
    if (full) { for (const v of dr.views) { if (v.detail) continue; /* the same edges again, larger: not wanted in a 1:1 file */ const s = viewScale(dr, v); const ox = gapX(pageOf(v)) / s; for (const p of viewPrims(dr, v, this.rawGeo(v))) { const e = toEnt(p); const m = (q) => [q[0] / s + ox, q[1] / s]; /* full size: the whole part, never broken */ ents.push({ ...e, ...(e.a ? { a: m(e.a), b: m(e.b) } : {}), ...(e.c ? { c: m(e.c), r: e.r / s } : {}), ...(e.pts ? { pts: e.pts.map(m) } : {}), layer: p.layer }); } } }
    else { const sh = (q, dx) => [q[0] + dx, q[1]]; this.pagesPrims().forEach((P, pg) => { const dx = gapX(pg); for (const p of P) { const e = toEnt(p); ents.push({ ...e, ...(e.a ? { a: sh(e.a, dx), b: sh(e.b, dx) } : {}), ...(e.c ? { c: sh(e.c, dx) } : {}), ...(e.p ? { p: sh(e.p, dx) } : {}), ...(e.pts ? { pts: e.pts.map((q) => sh(q, dx)) } : {}), layer: p.layer }); } }); }
    const text = writeDXF(ents, { unit: 'Millimeters', layers: [{ name: 'VISIBLE', color: 7 }, { name: 'HIDDEN', ltype: 'DASHED', color: 8 }, { name: 'TANGENT', color: 8 }, ...(full ? [] : [{ name: 'DIM', color: 7 }, { name: 'SHEET', color: 7 }])] });
    const name = this.fileBase() + '.dxf'; if (await saveOutput(name, new Blob([text], { type: 'application/dxf' }))) toast(`Saved ${name}`);
  }
}
