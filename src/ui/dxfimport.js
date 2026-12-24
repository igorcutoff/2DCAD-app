// Opening a DXF: the window with its preview, layers, units and clean-up, then the drawing as a sketch, in a new part
// (File > Open) or in this one (Insert > DXF). Reading and clean-up are in io/dxfread.js.
import { dialog, alertBox, toast, STAY } from './widgets.js';
import { parseDXF, dxfText, cleanDXF, addToSketch, outline, DXF_UNITS } from '../io/dxfread.js';
import { Sketch } from '../sketch/sketch.js';
import { PartDoc, newSketchFeature } from '../doc/doc.js';
import { textOutlines } from '../sketch/tools.js';
import { fontsReady, DEFAULT_FONT } from '../sketch/textfonts.js';

const esc = (t) => String(t).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
const many = (n, one, more = one + 's') => `${n.toLocaleString('en')} ${n === 1 ? one : more}`;
const LARGE = 5000; /* shapes from which a sketch gets slow */

/** The settings the window opens with. */
export function dxfDefaults(D) {
  const on = D.layers.filter((l) => l.on && l.name.toUpperCase() !== 'DEFPOINTS').map((l) => l.name); const o = { mm: D.unit.mm, layers: new Set(on.length ? on : D.layers.map((l) => l.name)), tol: 0.01, place: 'keep', points: false, text: false };
  const b = cleanDXF(D, o).box; if (b) { const s = Math.max(b.x1 - b.x0, b.y1 - b.y0); if (b.x0 > s || b.y0 > s || b.x1 < -s || b.y1 < -s) o.place = 'corner'; } /* drawn far from the origin */ return o;
}

/** The window. Resolves the cleaned drawing (cleanDXF's answer), or null when cancelled. */
export function dxfWindow(D, name, button) {
  const o = dxfDefaults(D); let R = null, view = null, down = null; const body = document.createElement('div'); body.className = 'dxf-imp';
  const has = (k) => D.ents.filter((e) => e.kind === k).length; const nText = has('text'), nPoint = has('point');
  const units = Object.values(DXF_UNITS).filter((u) => ['Millimeters', 'Centimeters', 'Meters', 'Inches', 'Feet'].includes(u[0]) || u[0] === D.unit.name).sort((a, b) => (a[0] > b[0] ? 1 : -1));
  body.innerHTML = `<div class="dxf-side">
      <label>Units in the file<select data-k="unit">${units.map((u) => `<option value="${u[1]}" ${u[1] === D.unit.mm ? 'selected' : ''}>${u[0]}</option>`).join('')}</select></label>${D.unit.sure ? '' : '<div class="dxf-warn">The file does not say its units. Check the size below.</div>'}
      <div class="dxf-h">Layers <span><a data-a="all">All</a> · <a data-a="none">None</a></span></div><div class="dxf-layers"></div>
      ${nText ? `<label class="dxf-c"><input type="checkbox" data-k="text"> Text (${nText})</label>` : ''}${nPoint ? `<label class="dxf-c"><input type="checkbox" data-k="points"> Points (${nPoint})</label>` : ''}
      <label>Position<select data-k="place"><option value="keep">As in the file</option><option value="corner">Lower left corner at the origin</option><option value="centre">Center at the origin</option></select></label>
      <label>Join ends closer than<span><input data-k="tol" inputmode="decimal" value="${o.tol}"> mm</span></label></div>
    <div class="dxf-main"><canvas></canvas><div class="dxf-info"></div></div>`;
  const q = (s) => body.querySelector(s), cv = q('canvas'), g = cv.getContext('2d'), LB = q('.dxf-layers'); q('[data-k="place"]').value = o.place;
  for (const l of D.layers) { const e = document.createElement('label'); e.className = 'dxf-c'; e.innerHTML = `<input type="checkbox" ${o.layers.has(l.name) ? 'checked' : ''}> ${esc(l.name)} <i>${l.count}${l.on ? '' : ', off in the file'}</i>`; e.querySelector('input').onchange = (ev) => { if (ev.target.checked) o.layers.add(l.name); else o.layers.delete(l.name); update(); }; LB.appendChild(e); }
  const all = (on) => { o.layers = new Set(on ? D.layers.map((l) => l.name) : []); LB.querySelectorAll('input').forEach((x) => { x.checked = on; }); update(); }; q('[data-a="all"]').onclick = () => all(true); q('[data-a="none"]').onclick = () => all(false);
  body.querySelectorAll('[data-k]').forEach((e) => { e.onchange = () => { const k = e.dataset.k; if (k === 'unit') o.mm = +e.value; else if (k === 'tol') { const v = parseFloat(String(e.value).replace(',', '.')); o.tol = Number.isFinite(v) ? Math.min(5, Math.max(0, v)) : 0.01; e.value = o.tol; } else if (e.type === 'checkbox') o[k] = e.checked; else o[k] = e.value; update(); }; });

  const fit = () => { const r = cv.getBoundingClientRect(), b = R.all || { x0: 0, y0: 0, x1: 1, y1: 1 }; view = { s: Math.min(Math.max(1, r.width - 40) / Math.max(1e-6, b.x1 - b.x0), Math.max(1, r.height - 40) / Math.max(1e-6, b.y1 - b.y0)), x: (b.x0 + b.x1) / 2, y: (b.y0 + b.y1) / 2 }; };
  const draw = () => {
    const r = cv.getBoundingClientRect(), d = devicePixelRatio || 1; if (!r.width) return; cv.width = r.width * d; cv.height = r.height * d; g.setTransform(d, 0, 0, d, 0, 0); g.fillStyle = '#fff'; g.fillRect(0, 0, r.width, r.height); if (!view) fit();
    const P = (p) => [r.width / 2 + (p[0] - view.x) * view.s, r.height / 2 - (p[1] - view.y) * view.s];
    { const c = P([0, 0]); g.strokeStyle = '#d33'; g.lineWidth = 1; g.beginPath(); g.moveTo(c[0] - 9, c[1]); g.lineTo(c[0] + 9, c[1]); g.moveTo(c[0], c[1] - 9); g.lineTo(c[0], c[1] + 9); g.stroke(); }
    for (const cons of [true, false]) { g.beginPath(); for (const e of R.shapes) { if (!!e.cons !== cons || e.type === 'text' || e.type === 'point') continue; outline(e, 72).forEach((p, i) => { const s = P(p); if (i) g.lineTo(s[0], s[1]); else g.moveTo(s[0], s[1]); }); } g.strokeStyle = cons ? '#8a8a8a' : '#111'; g.lineWidth = cons ? 1 : 1.3; g.setLineDash(cons ? [9, 3, 2, 3] : []); g.stroke(); } g.setLineDash([]);
    g.fillStyle = '#1530ff'; for (const e of R.shapes) { const s = e.p && P(e.p); if (e.type === 'point') g.fillRect(s[0] - 2, s[1] - 2, 4, 4); else if (e.type === 'text' && e.h * view.s > 2) { g.save(); g.translate(s[0], s[1]); g.rotate((-e.angle * Math.PI) / 180); g.font = `${e.h * view.s * 1.35}px sans-serif`; g.textAlign = ['left', 'center', 'right'][Math.round((e.hx || 0) * 2)]; g.fillText(e.s, 0, (e.vy || 0) * e.h * view.s); g.restore(); } }
    g.strokeStyle = '#e0301e'; g.lineWidth = 2; for (const p of R.loose.slice(0, 2000)) { const s = P(p); g.beginPath(); g.arc(s[0], s[1], 5, 0, 7); g.stroke(); }
  };
  const update = () => {
    const was = R && JSON.stringify(R.all); R = cleanDXF(D, o); if (JSON.stringify(R.all) !== was) view = null; const n = R.shapes.length, b = R.box; const L = [];
    L.push(n ? `<b>${many(n, 'shape')}</b>, ${(b.x1 - b.x0).toFixed(2)} × ${(b.y1 - b.y0).toFixed(2)} mm` : '<b>Nothing chosen.</b> Tick a layer.');
    if (R.joined || R.doubles) L.push([R.joined && `${many(R.joined, 'end')} joined`, R.doubles && `${many(R.doubles, 'doubled line')} removed`].filter(Boolean).join(', '));
    if (R.loose.length) L.push(`<span class="dxf-warn">${many(R.loose.length, 'open end')} (red circles): an open shape cannot be extruded as a solid.</span>`);
    if (R.shapes.some((e) => e.cons)) L.push('Center lines become construction lines.');
    if (D.leftOut.length) L.push(`Left out: ${D.leftOut.slice(0, 6).map(([w, c]) => many(c, esc(w), w.endsWith('h') ? `${esc(w)}es` : undefined)).join(', ')}${D.leftOut.length > 6 ? '...' : ''}`);
    if (D.flattened) L.push('The drawing has heights (3D): it is seen from above and made flat.');
    if (n > LARGE) L.push(`<span class="dxf-warn">A sketch with this many shapes is slow. Untick the layers you do not need.</span>`);
    q('.dxf-info').innerHTML = L.map((x) => `<div>${x}</div>`).join(''); draw();
  };
  const pos = (e) => { const r = cv.getBoundingClientRect(); return [e.clientX - r.left - r.width / 2, e.clientY - r.top - r.height / 2]; }; const zoom = (p, f) => { const x = view.x + p[0] / view.s, y = view.y - p[1] / view.s; view.s *= f; view.x = x - p[0] / view.s; view.y = y + p[1] / view.s; };
  const T = new Map(); cv.onpointerdown = (e) => { cv.setPointerCapture?.(e.pointerId); T.set(e.pointerId, pos(e)); down = true; e.preventDefault(); };
  cv.onpointermove = (e) => { if (!T.has(e.pointerId) || !view) return; const a = T.get(e.pointerId), b = pos(e); if (T.size === 1) { view.x -= (b[0] - a[0]) / view.s; view.y += (b[1] - a[1]) / view.s; } else { const c = [...T].find(([k]) => k !== e.pointerId)[1]; const d0 = Math.hypot(a[0] - c[0], a[1] - c[1]), d1 = Math.hypot(b[0] - c[0], b[1] - c[1]); if (d0 > 5) zoom(c, d1 / d0); } T.set(e.pointerId, b); draw(); }; cv.onpointerup = cv.onpointercancel = (e) => { T.delete(e.pointerId); };
  cv.addEventListener('wheel', (e) => { e.preventDefault(); if (view) { zoom(pos(e), Math.exp(-e.deltaY * 0.0015)); draw(); } }, { passive: false }); cv.ondblclick = () => { fit(); draw(); };
  const RO = new ResizeObserver(() => { view = null; if (R) draw(); }); RO.observe(cv); const w = Math.min(900, innerWidth - 24); if (w < 640) body.classList.add('narrow'); body.style.setProperty('--dxf-h', `${Math.max(180, Math.min(520, innerHeight - (w < 640 ? 420 : 200)))}px`);
  const p = dialog({ title: `Import DXF: ${esc(name)}`, icon: 'drwDXF', body, width: w, middle: true, buttons: [{ label: button, def: true, value: () => { document.activeElement?.dataset?.k === 'tol' && document.activeElement.onchange(); return R.shapes.length ? R : STAY; } }, { label: 'Cancel', value: null }] });
  update(); return p.finally(() => RO.disconnect());
}

/** Texts' outlines, once the font is there (five seconds at most). */
async function outlines(shapes) {
  if (!shapes.some((e) => e.type === 'text')) return null; await Promise.race([new Promise((r) => { const f = fontsReady(DEFAULT_FONT, false, r); if (Array.isArray(f) && f.length) r(); }), new Promise((r) => setTimeout(r, 5000))]);
  return (e) => textOutlines({ text: e.s, h: e.h, angle: e.angle });
}

/** A DXF into the app. asNew: as a new part, its drawing a sketch on the Front Plane; otherwise into the open sketch, or on a plane or flat face the person picks. */
export async function importDxf(app, file, asNew) {
  const fail = (e) => { console.warn(e); alertBox(asNew ? 'Open' : 'Import DXF', `Unable to open ${esc(file.name)}: ${esc(e.message)}`, 'error'); };
  try {
    const D = parseDXF(dxfText(new Uint8Array(await file.arrayBuffer()))); const doc = app.doc; if (!D.ents.length) throw new Error(`nothing in it can become a sketch${D.leftOut.length ? ` (it holds only: ${D.leftOut.map(([w]) => w).join(', ')})` : ''}.`);
    const R = await dxfWindow(D, file.name, asNew ? 'Open' : 'Insert'); if (!R) return false; const tx = await outlines(R.shapes); const done = () => toast(`${many(R.shapes.length, 'shape')} from ${file.name}`);
    if (asNew) {
      const d = new PartDoc(); d.name = file.name.replace(/\.dxf$/i, ''); const f = newSketchFeature(d, { t: 'plane', id: 'front' }); const sk = Sketch.fromJSON(f.p.data); addToSketch(sk, R.shapes, tx); f.p.data = sk.toJSON(); app.docs.add(d); app.doc.pushUndo('Import DXF'); d.features.push(f);
      app.vp.setView('front', false); app.viewChanged?.(); app.rebuild().after(() => { if (app.doc !== d) return; app.vp.zoomToFit(app.fitBox()); app.select([{ t: 'sketch', id: f.uid }]); }); done(); return true;
    }
    if (app.doc !== doc || doc.isAssembly) { toast('Another document came to the front, so nothing was inserted'); return false; }
    if (app.edit) { app.skLast ||= JSON.stringify(app.edit.sk.toJSON()); app.skSel = new Set(addToSketch(app.edit.sk, R.shapes, tx)); app.sketchChanged('Import DXF'); done(); return true; }
    app.promptPlane((r) => {
      if (app.doc !== doc) return; if (r.t === 'face' && !app.ctx.findFace(r.fid)?.face.planar) { toast('Select a planar face'); return; }
      doc.pushUndo('Import DXF'); const f = newSketchFeature(doc, r.t === 'face' ? { t: 'face', fid: r.fid, p: r.p } : { t: 'plane', id: r.id }); const sk = Sketch.fromJSON(f.p.data); addToSketch(sk, R.shapes, tx); f.p.data = sk.toJSON();
      doc.features.splice(doc.activeCount(), 0, f); if (doc.rollback != null) doc.rollback++; app.rebuild().after(() => { if (app.doc === doc) app.select([{ t: 'sketch', id: f.uid }]); }); done();
    }, { title: 'Import DXF', icon: 'drwDXF', message: 'Select a plane or a flat face for the drawing.' });
    return true;
  } catch (e) { fail(e); return false; }
}
