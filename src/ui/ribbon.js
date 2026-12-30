// CommandManager layout (tabs, groups, big/small buttons, flyouts) and rendering.
import { icon } from './icons.js';
import { attachTip, showFlyout } from './widgets.js';
import { ASM_TABS, ASM_OTHER_TABS } from './asm.js';
import { CAM_TAB } from './cam.js';
import { DRAWING_TAB } from './drawing.js';

const STL_TAB = [ /* used left to right: open, put in place, change, make a solid of it, save */
  [{ big: 'stlImport' }, { big: 'stlRepair' }],
  [{ big: 'stlMove' }, { big: 'stlLayFlat' }, { big: 'stlScale' }],
  [{ big: 'stlPlaneCut' }, { big: 'stlCombine' }, { big: 'stlHollow' }, { big: 'stlSmooth' }, { big: 'stlFewer' }],
  [{ big: 'stlToSolid' }],
  [{ big: 'stlExport' }],
];
// layout items: {big: id, fly:[ids]} | {col:[{id, fly:[ids]} x3]} | {grid: [[...cols]]}
export const PART_TABS = {
  Features: [
    [{ big: 'extrude' }, { big: 'revolve' }, { big: 'sweep', fly: ['sweep', 'loft', 'boundary'] }],
    [{ big: 'cutExtrude' }, { big: 'hole', fly: ['hole', 'advancedHole', 'thread', 'cosThread', 'knurl', 'cosKnurl', 'stud'] }, { big: 'cutRevolve' }, { col: [{ id: 'cutSweep' }, { id: 'cutLoft' }, { id: 'cutBoundary' }] }],
    [{ big: 'fillet' }, { big: 'chamfer' }, { big: 'shell' }, { big: 'linPattern', fly: ['linPattern', 'circPattern', 'mirror', 'curvePattern', 'sketchPattern', 'tablePattern', 'fillPattern', 'varPattern'] }, { col: [{ id: 'rib' }, { id: 'draft' }] }, { col: [{ id: 'wrap' }, { id: 'intersect' }, { id: 'mirror' }] }],
    [{ big: 'refgeom', fly: ['plane', 'axis', 'csys', 'refPoint', 'com', 'mateRef'], noRun: true }, { big: 'curves', fly: ['splitLine', 'projCurve', 'compCurve', 'xyzCurve', 'refPtsCurve', 'helix'], noRun: true }, { big: 'instant3d' }],
    [{ big: 'parameters' }],
  ],
  Sketch: [
    [{ big: 'sketchCmd', fly: ['sketchCmd', 'sketch3d'] }, { big: 'smartDim', fly: ['smartDim', 'horizDim', 'vertDim', 'baselineDim', 'ordinateDim', 'chamferDim', 'pathLength'] }],
    [{ col: [{ id: 'line', fly: ['line', 'centerline', 'midpointLine'], noLabel: true }, { id: 'rect', fly: ['rect', 'centerRect', 'rect3pt', 'rect3ptCenter', 'parallelogram'], noLabel: true }, { id: 'slot', fly: ['slot', 'slotCenter', 'slotArc3', 'slotArcCenter'], noLabel: true }] },
      { col: [{ id: 'circle', fly: ['circle', 'perimCircle'], noLabel: true }, { id: 'centerArc', fly: ['centerArc', 'tangentArc', 'arc3pt'], noLabel: true }, { id: 'polygon', noLabel: true }] },
      { col: [{ id: 'spline', fly: ['spline', 'styleSpline', 'eqCurve'], noLabel: true }, { id: 'ellipse', fly: ['ellipse', 'partialEllipse', 'parabola', 'conic'], noLabel: true }, { id: 'sketchFillet', fly: ['sketchFillet', 'sketchChamfer'], noLabel: true }] },
      { col: [{ id: 'skPlane', noLabel: true }, { id: 'text', noLabel: true }, { id: 'point', noLabel: true }] }],
    [{ big: 'trim', fly: ['trim', 'extend', 'split'] }, { big: 'convert', fly: ['convert', 'intersectCurve', 'silhouette'] }, { big: 'offset' }, { big: 'offsetSurface' }],
    [{ col: [{ id: 'mirrorEnt', fly: ['mirrorEnt', 'dynMirror'] }, { id: 'linSkPattern', fly: ['linSkPattern', 'circSkPattern'] }, { id: 'moveEnt', fly: ['moveEnt', 'copyEnt', 'rotateEnt', 'scaleEnt', 'stretchEnt'] }] }],
    [{ col: [{ id: 'skGroup' }, { id: 'skExplode' }] }, { col: [{ id: 'skCopy' }, { id: 'skPaste' }] }],
    [{ big: 'sketchPicture' }],
    [{ col: [{ id: 'relHorizontal' }, { id: 'relVertical' }, { id: 'relCoincident' }] }, { col: [{ id: 'relCollinear' }, { id: 'relPerpendicular' }, { id: 'relParallel' }] },
      { col: [{ id: 'relTangent' }, { id: 'relConcentric' }, { id: 'relEqual' }] }, { col: [{ id: 'relMidpoint' }, { id: 'relSymmetric' }, { id: 'relFix' }] }],
  ],
  CAM: CAM_TAB,
  STL: STL_TAB,
  Drawing: DRAWING_TAB,
  Evaluate: [[{ big: 'measure' }, { big: 'massProps' }, { big: 'perfEval' }]],
};
export const PART_OTHER_TABS = ['Surfaces', 'Sheet Metal', 'Weldments', 'Mold Tools', 'MBD Dimensions'];

export class Ribbon {
  constructor(app) { this.app = app; this.body = document.getElementById('cm-body'); this.tabsEl = document.getElementById('cm-tabs'); this.tab = 'Features'; this.flyByDoc = new WeakMap(); }
  /** The last choice from each dropdown button, kept per document: a new document starts with every button on its first command (plain Line, not Centerline). */
  get lastFly() { const d = this.app.doc || this; if (!this.flyByDoc.has(d)) this.flyByDoc.set(d, {}); return this.flyByDoc.get(d); }
  setTab(t) { this.tab = t; this.render(); }
  render() {
    const A = this.app; this.tabsEl.innerHTML = ''; const TABS = A.doc.isAssembly ? ASM_TABS : PART_TABS; const OTHER_TABS = A.doc.isAssembly ? ASM_OTHER_TABS : PART_OTHER_TABS; if (!TABS[this.tab]) this.tab = Object.keys(TABS)[0];
    for (const t of [...Object.keys(TABS), ...OTHER_TABS]) { const e = document.createElement('span'); e.className = 'cm-tab' + (t === this.tab ? ' active' : '') + (TABS[t] ? '' : ' disabled'); e.textContent = t; e.onclick = () => (TABS[t] ? this.setTab(t) : A.toast(`The ${t} CommandManager tab is not part of this version.`)); this.tabsEl.appendChild(e); }
    this.body.innerHTML = '';
    for (const grp of TABS[this.tab]) {
      const g = document.createElement('div'); g.className = 'cm-group';
      for (const it of grp) {
        if (it.big) g.appendChild(this.bigBtn(it));
        else if (it.col) { const c = document.createElement('div'); c.className = 'cm-col'; for (const s of it.col) c.appendChild(this.smallBtn(s)); g.appendChild(c); }
      }
      this.body.appendChild(g);
    }
    this._relKey = null; this.relHints(); A.drawing?.sync();
  }
  /** Suggest relations: with sketch items selected, the constraints that fit are highlighted and the rest dimmed. */
  relHints() {
    const A = this.app; const sk = A.edit?.sk; const ids = sk ? [...(A.skSel || [])].filter((i) => sk.get(i)) : []; const key = ids.join(); if (key === this._relKey) return; this._relKey = key;
    for (const b of this.body.querySelectorAll('[data-rel]')) { const yes = ids.length > 0 && A.cmd(b.dataset.rel).applies(ids); b.classList.toggle('rel-yes', yes); b.classList.toggle('rel-no', ids.length > 0 && !yes); }
  }
  cur(it, id) { const k = it.big || it.id; return it.fly ? this.lastFly[k] || id : id; }
  bigBtn(it) {
    const A = this.app; const id = this.cur(it, it.big); const C = A.cmd(id) || A.cmd(it.big); const base = A.cmd(it.big);
    const b = document.createElement('div'); b.className = 'cm-big'; const lbl = (it.fly && !it.noRun ? C : base).label;
    b.innerHTML = `${icon((it.fly && !it.noRun ? C : base).icon, 30)}<span class="lbl">${lbl.replace(/ (?=[^ ]*$)/, '<br>')}</span>`;
    const state = A.cmdState(it.noRun ? it.big : id); if (state.disabled) b.classList.add('disabled'); if (state.active) b.classList.add('active');
    attachTip(b, lbl, C.tip || '');
    if (it.fly || it.snaps) { const dd = document.createElement('span'); dd.className = 'dd'; dd.innerHTML = '<span class="caret"></span>'; b.appendChild(dd); dd.addEventListener('mousedown', (e) => { e.stopPropagation(); e.preventDefault(); this.openFly(it, dd); }); }
    b.addEventListener('mousedown', (e) => { if (e.button !== 0 || e.target.closest('.dd')) return; e.preventDefault(); if (it.noRun || it.snaps) { this.openFly(it, b); return; } A.run(id); });
    if (it.noRun || it.snaps) b.classList.remove('disabled');
    return b;
  }
  smallBtn(s) {
    const A = this.app; const id = this.cur(s, s.id); const C = A.cmd(id); const b = document.createElement('div'); b.className = 'cm-small';
    b.innerHTML = `${icon(C.icon, 20)}${s.noLabel ? '' : `<span class="lbl">${C.label}</span>`}`;
    const state = A.cmdState(id); if (state.disabled) b.classList.add('disabled'); if (state.active) b.classList.add('active'); if (C.applies) b.dataset.rel = id;
    attachTip(b, C.label, C.tip || '');
    if (s.fly) { const dd = document.createElement('span'); dd.className = 'dd'; dd.innerHTML = '<span class="caret"></span>'; b.appendChild(dd); dd.addEventListener('mousedown', (e) => { e.stopPropagation(); e.preventDefault(); this.openFly(s, dd); }); }
    b.addEventListener('mousedown', (e) => { if (e.button !== 0 || e.target.closest('.dd')) return; e.preventDefault(); A.run(id); });
    return b;
  }
  openFly(it, anchor) {
    const A = this.app; const r = anchor.getBoundingClientRect(); const key = it.big || it.id;
    if (it.snaps) { A.showSnapsMenu(r.left, r.bottom + 2); return; }
    showFlyout(it.fly.map((fid) => { const C = A.cmd(fid); const st = A.cmdState(fid); return { label: C.label, icon: C.icon, disabled: st.disabled || C.unavailable, tip: C.unavailable ? 'Not available in this version' : C.tip, action: () => { if (!it.noRun) this.lastFly[key] = fid; A.run(fid); this.render(); } }; }), r.left, r.bottom + 2);
  }
}
