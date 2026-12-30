// Opening an STL: the window with its size, units and faults, then its triangles as an Imported feature, in a new part
// (File > Open), in this one (Insert > STL) or in an assembly. Reading and repair are in io/stlread.js.
import { dialog, alertBox, toast } from './widgets.js';
import { readSTL, stlBodies, STL_UNITS } from '../io/stlread.js';
import { PartDoc } from '../doc/doc.js';
import { stlSteps, dropFailed } from '../doc/stlfeatures.js';

const esc = (t) => String(t).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
const many = (n, one, more = one + 's') => `${n.toLocaleString('en')} ${n === 1 ? one : more}`;
export const HEAVY = 150000; /* triangles from which picking and cutting get slow */
const SOLID_KEY = '2dcadcam.stlSolid'; /* the Convert to Solid tick, kept for the next file */
const lastSolid = () => { try { return localStorage.getItem(SOLID_KEY) === '1'; } catch { return false; } };
const nice = (x) => +x.toPrecision(1);

/** What the window opens with: units (an STL never says them) and, for a heavy file, how far the surface may move to save triangles. */
export function stlDefaults(R) { const heavy = R.triangles > HEAVY && !R.open; return { mm: 1, place: 'keep', solid: !R.open && lastSolid(), light: heavy, tol: Math.min(0.05, Math.max(0.001, nice(R.span * 1e-4))) }; }
/** What was found and repaired, in words. */
export function stlNotes(R) {
  const N = R.notes, L = []; if (N.cut) L.push(['The file ends too early. Only the part of it that is there is shown.', 1]);
  if (R.open) L.push(['The surface has gaps, so it is not a solid: its volume is only a guess, and cuts may fail.', 1]);
  const did = [N.holes && `${many(N.holes, 'gap')} closed`, N.turned && `${many(N.turned, 'triangle')} turned the right way round`, N.lost && `${many(N.lost, 'broken triangle')} left out`].filter(Boolean); if (did.length) L.push([`Repaired: ${did.join(', ')}.`]);
  if (N.moved) L.push(['It lies far from the origin. Centering it is better for accuracy.']); return L;
}

/** The window. Resolves its settings, or null when cancelled. */
function stlWindow(R, name, button) {
  const o = stlDefaults(R), body = document.createElement('div'); body.className = 'stl-imp'; const faces = R.bodies.reduce((n, b) => n + b.faces, 0); if (R.notes.moved) o.place = 'centre';
  body.innerHTML = `<table class="pm-table"><tr><td>Triangles</td><td>${R.triangles.toLocaleString('en')}</td></tr><tr><td>Bodies</td><td>${R.bodies.length}</td></tr><tr><td>Faces</td><td>${faces.toLocaleString('en')}</td></tr><tr><td>Size</td><td class="stl-size"></td></tr></table>
    <label>Units in the file <select data-k="mm">${STL_UNITS.map(([n, mm]) => `<option value="${mm}">${n}</option>`).join('')}</select></label><div class="stl-note">An STL does not say its units. Check the size.</div>
    <label>Position <select data-k="place"><option value="keep">As in the file</option><option value="centre">Center at the origin</option><option value="corner">Corner at the origin</option></select></label>
    ${R.open ? '' : `<label class="stl-c"><input type="checkbox" data-k="solid" ${o.solid ? 'checked' : ''}> Convert to Solid</label><div class="stl-note">Makes an exact part of it, as from a STEP file. If that is not possible, it opens as a mesh.</div>`}
    ${R.open ? '' : `<label class="stl-c"><input type="checkbox" data-k="light" ${o.light ? 'checked' : ''}> Fewer triangles, moving the surface at most <input data-k="tol" inputmode="decimal" value="${o.tol}"> mm</label>`}
    ${stlNotes(R).map(([t, bad]) => `<div class="${bad ? 'stl-warn' : 'stl-note'}">${esc(t)}</div>`).join('')}`;
  const q = (s) => body.querySelector(s), size = () => { q('.stl-size').textContent = `${[0, 1, 2].map((k) => ((R.box.max[k] - R.box.min[k]) * o.mm).toLocaleString('en', { maximumFractionDigits: 2 })).join(' × ')} mm`; }; q('[data-k="place"]').value = o.place; size();
  const read = () => { o.mm = +q('[data-k="mm"]').value; o.place = q('[data-k="place"]').value; if (q('[data-k="light"]')) { o.light = q('[data-k="light"]').checked; const v = parseFloat(q('[data-k="tol"]').value.replace(',', '.')); o.tol = Number.isFinite(v) && v > 0 ? Math.min(5, v) : o.tol; q('[data-k="tol"]').value = o.tol; } if (q('[data-k="solid"]')) { o.solid = q('[data-k="solid"]').checked; for (const k of ['light', 'tol']) q(`[data-k="${k}"]`).disabled = o.solid; /* the faces are found on the file's own triangles */ } size(); }; body.querySelectorAll('[data-k]').forEach((e) => { e.onchange = read; }); read();
  return dialog({ title: `Import STL: ${esc(name)}`, icon: 'imported', body, width: 400, buttons: [{ label: button, def: true, value: () => { read(); if (!R.open) try { localStorage.setItem(SOLID_KEY, o.solid ? '1' : '0'); } catch { /* storage full or blocked */ } return o; } }, { label: 'Cancel', value: null }] });
}

/** The file's Imported feature data after the window, { bodies, note }, or null when cancelled. */
async function ask(file, button) {
  toast(`Reading ${file.name}...`); await new Promise((r) => setTimeout(r, 30)); /* the note is drawn before the reading holds the page */ const R = readSTL(new Uint8Array(await file.arrayBuffer())); const o = await stlWindow(R, file.name, button); if (!o) return null;
  const name = file.name.replace(/\.stl$/i, ''); const bodies = await stlBodies(R, name, { mm: o.mm, place: o.place, tol: o.light && !o.solid && !R.open ? o.tol : 0 }); const n = bodies.reduce((s, b) => s + b.tris, 0); for (const b of bodies) delete b.tris;
  globalThis.cad2dLog?.(`${file.name}: ${R.triangles} triangles, ${bodies.length} bodies, ${R.open} open sides, kept ${n}`); return { bodies, solid: !!o.solid, note: `${many(bodies.length, 'body', 'bodies')} from ${file.name}, ${many(n, 'triangle')}${R.open ? '. It has gaps, so it is not a solid' : ''}` };
}
/** A part made of an STL (for an assembly), or null when cancelled. */
export async function stlPart(file, button = 'Open') { const r = await ask(file, button); if (!r) return null; const d = new PartDoc(); d.name = file.name.replace(/\.stl$/i, ''); d.features.push(...stlSteps(d, file, r)); return d; }

/** An STL into the app. asNew: as a new part; otherwise its bodies go into this part. */
export async function importStl(app, file, asNew) {
  try {
    const doc = app.doc, r = await ask(file, asNew ? 'Open' : 'Insert'); if (!r) return false; let d = doc;
    if (asNew) { d = new PartDoc(); d.name = file.name.replace(/\.stl$/i, ''); app.docs.add(d); } else { if (app.doc !== doc || doc.isAssembly) { toast('Another document came to the front, so nothing was inserted'); return false; } if (app.edit) app.exitSketch(true); app.closePM(); }
    d.pushUndo('Import STL'); const S = stlSteps(d, file, r); d.features.splice(d.activeCount(), 0, ...S); if (d.rollback != null) d.rollback += S.length; app.select([]);
    app.rebuild().after(() => {
      if (app.doc !== d) return; app.vp.zoomToFit(app.fitBox()); if (!r.solid || app.ctx?.doc && app.ctx.doc !== d) return;
      const why = dropFailed(d, app.ctx, S[1].uid); if (why) { app.rebuild({ keepSel: true }); alertBox('Convert to Solid', `${esc(file.name)} could not be made an exact solid, so it was opened as a mesh. You can still measure, cut and join it.<br><br>${esc(why)}.`, 'info'); }
    }); toast(`${r.note}.`, 5000); return true;
  } catch (e) { console.warn(e); alertBox(asNew ? 'Open' : 'Import STL', `Unable to open ${esc(file.name)}: ${esc(e.message)}`, 'error'); return false; }
}
