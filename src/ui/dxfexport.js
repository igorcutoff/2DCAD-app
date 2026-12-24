// Save As DXF from a part, as in SOLIDWORKS:
//   1. Save As (type DXF) → 2. "DXF/DWG Output" PropertyManager: Faces/Loops/Edges (select in the graphics area)
//      or Annotation views (Front, Top, Right, ... Current) → OK → 3. "DXF/DWG Clean-up" window: remove entities,
//      rotate / flip, then Save. Right-click a planar face › Export to DXF/DWG starts the same flow.
import { icon } from './icons.js';
import { attachTip } from './widgets.js';
import { facesToEntities, viewToEntities, transformEntities, extents, writeDXF } from '../io/dxf.js';

const VIEWS = ['Front', 'Top', 'Right', 'Back', 'Bottom', 'Left', 'Current'];

/** out: { save(text) → Promise<boolean>, cancel() } — where the file goes (opened Windows file, or a download) */
export function startDxfExport(app, out, preselect = []) {
  const values = { mode: 'Faces/Loops/Edges', items: preselect.filter((r) => r.t === 'face' || r.t === 'edge'), views: { Front: true }, sameFile: true };
  if (!values.items.length && app.selection.length) values.items = app.selection.filter((r) => r.t === 'face' || r.t === 'edge');
  const entitiesFor = (p) => {
    if (p.mode === 'Faces/Loops/Edges') {
      const items = []; for (const r of p.items || []) { if (r.t === 'face') { const F = app.ctx.findFace(r.fid); if (F) items.push({ face: F.face, T: F.T }); } else if (r.t === 'edge') { const E = app.ctx.resolveEdge(r); if (E) items.push({ edge: E.edge, T: E.T }); } }
      if (!items.length) throw new Error('Select planar faces, loops or edges to export');
      if (items.some((i) => i.face && !i.face.planar)) throw new Error('Only planar faces can be exported');
      return facesToEntities(items).entities;
    }
    const names = VIEWS.filter((v) => p.views[v]); if (!names.length) throw new Error('Select at least one view');
    const bodies = app.ctx.bodies.filter((b) => !b.hidden); const topos = bodies.map((b) => app.ctx.topo(b)); let all = []; let x = 0; const gap = 20;
    for (const v of names) { // views side by side in one file
      let ents = viewToEntities(bodies, topos, v === 'Current' ? { quat: app.vp.q } : { name: v }); const E = extents(ents);
      ents = transformEntities(ents, (q) => [q[0] - E.x0 + x, q[1] - E.y0]); x += E.x1 - E.x0 + gap; all = all.concat(ents);
    }
    return all;
  };
  const viewChecks = { type: 'custom', render: (p, pm) => {
    const w = document.createElement('div'); w.className = 'dxf-views';
    for (const v of VIEWS) { const l = document.createElement('label'); l.className = 'pm-check'; l.innerHTML = `<input type="checkbox" ${p.views[v] ? 'checked' : ''}> ${v === 'Current' ? '*Current' : '*' + v}`; l.querySelector('input').onchange = (e) => { p.views = { ...p.views, [v]: e.target.checked }; pm.change('views', p.views); }; w.appendChild(l); }
    return w; } };
  app.openCmdPM({
    title: 'DXF/DWG Output', icon: 'save', values,
    message: (p) => (p.mode === 'Faces/Loops/Edges' ? 'Select planar faces, loops or edges to export.' : 'Select the views to export (hidden lines removed).'),
    schema: () => [
      { title: 'Export', fields: [{ type: 'radio', key: 'mode', options: ['Faces/Loops/Edges', 'Annotation View(s)'] }, { type: 'info', text: '<span style="opacity:.55">Sheet metal: not available for this part</span>' }] },
      { title: 'Entities to Export', when: (q) => q.mode === 'Faces/Loops/Edges', fields: [{ type: 'sel', key: 'items', filter: ['planarFace', 'edge'], icon: 'sel_face', color: 'c1' }] },
      { title: 'Views to Export', when: (q) => q.mode !== 'Faces/Loops/Edges', fields: [viewChecks] },
    ],
    preview: () => app.redraw(),
    ok: (p) => {
      const D = app.doc, r = app._rbLast; if (app.current && (D._needsRebuild || D._stopped || D._partsStopped || (r && !r.done))) { /* from the part as it is now: OK goes on by itself once the rebuild is done */
        const C = app.cmdPM; app.pm.setError('Waiting for the rebuild to finish...'); app.current().then(() => { if (app.cmdPM === C) { app.pm.setError(null); app.pmOK(); } }, (e) => { if (app.cmdPM === C) app.pm.setError(e.message); }); return false; }
      let ents; try { ents = entitiesFor(p); } catch (e) { app.pm.setError(e.message); return false; }
      if (!ents.length) { app.pm.setError('Nothing to export'); return false; }
      setTimeout(() => cleanupWindow(app, ents, out), 0); return true;
    },
    cancel: () => out.cancel(),
  });
}

/** DXF/DWG Clean-up: preview, pick entities (click / box), delete, rotate, flip, then Save. */
function cleanupWindow(app, ents0, out) {
  let ents = ents0.map((e, i) => ({ ...e, id: i })); const sel = new Set(); const undo = [];
  const back = document.createElement('div'); back.className = 'modal-back dim';
  const d = document.createElement('div'); d.className = 'dlg dxf-clean'; d.style.width = Math.min(900, innerWidth - 40) + 'px';
  d.innerHTML = `<div class="dlg-title">${icon('save', 16)}<span>DXF/DWG Clean-up</span><span class="x">✕</span></div>
    <div class="dxf-tools"></div><canvas class="dxf-cv"></canvas>
    <div class="dxf-status"></div><div class="dlg-btns"><button class="def" data-a="save">Save</button><button data-a="cancel">Cancel</button></div>`;
  document.getElementById('modal-root').append(back, d);
  d.style.left = Math.max(10, (innerWidth - d.offsetWidth) / 2) + 'px'; d.style.top = '40px';
  const cv = d.querySelector('.dxf-cv'); const H = Math.min(560, innerHeight - 220); cv.style.height = H + 'px'; cv.style.width = '100%';
  const ctx2 = cv.getContext('2d'); let view = null;
  const tools = [['deleteIcon', 'Remove Entities', 'Delete the selected entities (Delete key).', () => { if (!sel.size) return; undo.push(ents); ents = ents.filter((e) => !sel.has(e.id)); sel.clear(); draw(); }],
    ['rotate', 'Rotate 90° CCW', 'Rotate the output 90° counterclockwise.', () => apply((q) => [-q[1], q[0]])],
    ['rotate', 'Rotate 90° CW', 'Rotate the output 90° clockwise.', () => apply((q) => [q[1], -q[0]])],
    ['mirror', 'Flip Horizontal', 'Mirror left to right.', () => apply(Object.assign((q) => [-q[0], q[1]], { mirror: true }))],
    ['mirror', 'Flip Vertical', 'Mirror top to bottom.', () => apply(Object.assign((q) => [q[0], -q[1]], { mirror: true }))],
    ['undo', 'Undo', 'Undo the last change.', () => { if (undo.length) { ents = undo.pop(); sel.clear(); fit(); draw(); } }],
    ['zoomFit', 'Zoom to Fit', 'Fit the output in the window.', () => { fit(); draw(); }]];
  const tb = d.querySelector('.dxf-tools'); for (const [ic, t, tip, fn] of tools) { const b = document.createElement('span'); b.className = 'pm-iconbtn'; b.innerHTML = icon(ic, 20); attachTip(b, t, tip); b.onclick = fn; tb.appendChild(b); }
  const apply = (m) => { undo.push(ents); ents = transformEntities(ents, m).map((e, i) => ({ ...e, id: ents[i].id })); fit(); draw(); };
  const fit = () => { const E = extents(ents); const r = cv.getBoundingClientRect(); const s = Math.min(Math.max(1, r.width - 40) / Math.max(1e-6, E.x1 - E.x0), Math.max(1, r.height - 40) / Math.max(1e-6, E.y1 - E.y0)); view = { s, cx: (E.x0 + E.x1) / 2, cy: (E.y0 + E.y1) / 2, w: r.width, h: r.height }; };
  const P = (q) => [view.w / 2 + (q[0] - view.cx) * view.s, view.h / 2 - (q[1] - view.cy) * view.s];
  const draw = () => {
    const r = cv.getBoundingClientRect(); const dpr = devicePixelRatio || 1; cv.width = r.width * dpr; cv.height = r.height * dpr; ctx2.setTransform(dpr, 0, 0, dpr, 0, 0); if (!view) fit();
    ctx2.fillStyle = '#fff'; ctx2.fillRect(0, 0, r.width, r.height);
    for (const e of ents) {
      ctx2.strokeStyle = sel.has(e.id) ? '#1e90ff' : '#111'; ctx2.lineWidth = sel.has(e.id) ? 2.2 : 1.2; ctx2.beginPath();
      if (e.type === 'line') { const a = P(e.a), b = P(e.b); ctx2.moveTo(a[0], a[1]); ctx2.lineTo(b[0], b[1]); }
      else if (e.type === 'circle') { const c = P(e.c); ctx2.arc(c[0], c[1], e.r * view.s, 0, Math.PI * 2); }
      else if (e.type === 'arc') { const c = P(e.c); ctx2.arc(c[0], c[1], e.r * view.s, -(e.a0 * Math.PI) / 180, -(e.a1 * Math.PI) / 180, true); }
      else { e.pts.forEach((q, i) => { const s = P(q); i ? ctx2.lineTo(s[0], s[1]) : ctx2.moveTo(s[0], s[1]); }); if (e.closed) ctx2.closePath(); }
      ctx2.stroke();
    }
    if (box) { ctx2.strokeStyle = '#2050c8'; ctx2.setLineDash([4, 3]); ctx2.strokeRect(box[0], box[1], box[2] - box[0], box[3] - box[1]); ctx2.setLineDash([]); }
    const E = extents(ents); const n = ents.reduce((m, e) => ((m[e.type] = (m[e.type] || 0) + 1), m), {});
    d.querySelector('.dxf-status').textContent = `${ents.length} entities (${Object.entries(n).map(([k, v]) => `${v} ${k}${v > 1 ? 's' : ''}`).join(', ')}) · size ${(E.x1 - E.x0).toFixed(2)} × ${(E.y1 - E.y0).toFixed(2)} mm · ${sel.size} selected — click or drag a box to select, Delete to remove`;
  };
  const distTo = (e, q) => { // screen-space distance from point q (px) to an entity
    if (e.type === 'line') { const a = P(e.a), b = P(e.b); const dx = b[0] - a[0], dy = b[1] - a[1]; const t = Math.max(0, Math.min(1, ((q[0] - a[0]) * dx + (q[1] - a[1]) * dy) / (dx * dx + dy * dy || 1))); return Math.hypot(q[0] - a[0] - dx * t, q[1] - a[1] - dy * t); }
    if (e.type === 'circle' || e.type === 'arc') { const c = P(e.c); const dd = Math.abs(Math.hypot(q[0] - c[0], q[1] - c[1]) - e.r * view.s); if (e.type === 'circle') return dd; let a = (Math.atan2(-(q[1] - c[1]), q[0] - c[0]) * 180) / Math.PI; const n = (x) => ((x % 360) + 360) % 360; const sweep = n(e.a1 - e.a0); return n(a - e.a0) <= sweep ? dd : 1e9; }
    let best = 1e9; for (let i = 1; i < e.pts.length; i++) best = Math.min(best, distTo({ type: 'line', a: e.pts[i - 1], b: e.pts[i] }, q)); return best;
  };
  let box = null, down = null;
  const pos = (ev) => { const r = cv.getBoundingClientRect(); return [ev.clientX - r.left, ev.clientY - r.top]; };
  cv.addEventListener('pointerdown', (ev) => { ev.preventDefault(); down = { q: pos(ev), add: ev.ctrlKey || ev.shiftKey || ev.pointerType === 'touch' }; });
  cv.addEventListener('pointermove', (ev) => { if (!down) return; const q = pos(ev); if (Math.hypot(q[0] - down.q[0], q[1] - down.q[1]) > 5) { box = [Math.min(q[0], down.q[0]), Math.min(q[1], down.q[1]), Math.max(q[0], down.q[0]), Math.max(q[1], down.q[1])]; draw(); } });
  cv.addEventListener('pointerup', (ev) => {
    if (!down) return; const q = pos(ev); const tol = ev.pointerType === 'touch' ? 14 : 6;
    if (box) { if (!down.add) sel.clear(); const inside = (p) => p[0] >= box[0] && p[0] <= box[2] && p[1] >= box[1] && p[1] <= box[3]; for (const e of ents) { const pts = e.type === 'line' ? [e.a, e.b] : e.type === 'poly' ? e.pts : [[e.c[0] - e.r, e.c[1] - e.r], [e.c[0] + e.r, e.c[1] + e.r]]; if (pts.map(P).every(inside)) sel.add(e.id); } box = null; }
    else { let best = null, bd = tol; for (const e of ents) { const dd = distTo(e, q); if (dd < bd) { bd = dd; best = e; } } if (!down.add) sel.clear(); if (best) { if (sel.has(best.id) && down.add) sel.delete(best.id); else sel.add(best.id); } }
    down = null; draw();
  });
  cv.addEventListener('wheel', (ev) => { ev.preventDefault(); const q = pos(ev); const f = ev.deltaY > 0 ? 1 / 1.15 : 1.15; const wx = view.cx + (q[0] - view.w / 2) / view.s, wy = view.cy - (q[1] - view.h / 2) / view.s; view.s *= f; view.cx = wx - (q[0] - view.w / 2) / view.s; view.cy = wy + (q[1] - view.h / 2) / view.s; draw(); }, { passive: false });
  const close = () => { back.remove(); d.remove(); document.removeEventListener('keydown', onKey, true); };
  const onKey = (ev) => { if (ev.key === 'Delete' || ev.key === 'Backspace') { ev.preventDefault(); ev.stopPropagation(); tools[0][3](); } if (ev.key === 'Escape') { ev.stopPropagation(); close(); out.cancel(); } };
  document.addEventListener('keydown', onKey, true);
  d.querySelector('.x').onclick = () => { close(); out.cancel(); };
  d.querySelector('[data-a="cancel"]').onclick = () => { close(); out.cancel(); };
  d.querySelector('[data-a="save"]').onclick = async () => {
    if (!ents.length) return; const o = app.exportOpts || {}; const text = writeDXF(ents, { unit: o.dxfUnit || 'Millimeters' }); close(); await out.save(text);
  };
  requestAnimationFrame(() => { fit(); draw(); });
}
