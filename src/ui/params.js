// The Parameters window: name values and formulas, see what each works out to and how often it is used.
// In a part there is one list. In an assembly there is the assembly's own list, then one section per part that came in
// with parameters. A part's rows may use the assembly's names, and the assembly may use a part's as Part.name.
import { dialog, STAY, toast, paramPicker } from './widgets.js';
import { padInput, numpadSync } from './numpad.js';
import { padText } from './textpad.js';
import { fmt } from '../util/math.js';
import { nameProblem, resolveTree, countUses, rewriteBindings, rewriteExprMap, applyParams, evalWith, renameIn, usesName } from '../doc/params.js';

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');

/** Live sketch dimensions follow too, and a value the sketch cannot take is refused rather than breaking its shape. */
function applyToLiveSketch(A, problems) {
  const sk = A.edit?.sk; if (!sk) return; let changed = false;
  for (const d of sk.dims) {
    if (!d.expr || d.driven) continue; const { v } = evalWith(d.expr, 'mm', A.doc.params); if (!isFinite(v) || v <= 0) { problems.push(d.expr); continue; } if (Math.abs(v - d.value) < 1e-9) continue;
    const old = d.value, P0 = sk.P.slice(); d.value = v; const r = sk.solveDim(d); if (r.ok) changed = true; else { d.value = old; sk.P = P0; sk.solve(); problems.push(d.expr); }
  }
  if (changed) A.afterSketchEdit();
}

export function openParams(A) {
  const doc = A.doc; const live = A.edit?.sk; const asm = !!doc.isAssembly; const rowsOf = (list) => (list || []).map((p) => ({ name: p.name, expr: p.expr, from: p.name }));
  const quals = asm ? doc.partQuals() : new Map();
  const sections = [{ title: asm ? 'Assembly' : null, key: null, qual: null, rows: rowsOf(doc.params) }];
  for (const [key, qual] of quals) { const e = doc.parts[key]; const n = doc.components.filter((c) => c.part === key).length; sections.push({ title: e.name, note: `used ${n} time${n === 1 ? '' : 's'} in this assembly`, key, qual, rows: rowsOf(e.json.params) }); }
  for (const s of sections) { s.saved = s.rows.map((r) => ({ name: r.name, expr: r.expr })); s.rows.forEach((r) => { r.sec = s; }); }
  const blank = (s) => ({ name: '', expr: '', from: null, sec: s });
  if (!sections[0].rows.length) sections[0].rows.push(blank(sections[0]));
  const body = document.createElement('div'); body.className = 'params';
  const allRows = () => sections.flatMap((s) => s.rows);
  const filled = (s) => s.rows.filter((x) => x.name.trim() || x.expr.trim());
  const listOf = (s) => filled(s).map((r) => ({ name: r.name.trim(), expr: r.expr.trim() }));
  const keyOf = (r) => (r.sec.qual ? `${r.sec.qual}.${r.name.trim()}` : r.name.trim()).toLowerCase();
  const entries = () => allRows().filter((r) => r.name.trim() && r.expr.trim()).map((r) => ({ key: keyOf(r), expr: r.expr.trim(), scope: r.sec.qual?.toLowerCase() ?? null }));

  /** Messages per row; empty when everything can be applied. */
  const check = () => {
    const { errors } = resolveTree(entries()); const out = new Map();
    for (const s of sections) filled(s).forEach((r) => { const others = filled(s).filter((x) => x !== r).map((x) => x.name.trim()); const bad = nameProblem(r.name.trim(), others) || (r.expr.trim() ? errors.get(keyOf(r)) : 'Give it a value'); if (bad) out.set(r, bad); });
    return out;
  };
  const usedCount = (r) => { if (!r.from) return ''; if (!asm) return String(countUses(doc, r.from, live, A.edit?.feat)); return String(doc.paramUses(r.sec.key, r.from)); };
  const refresh = () => {
    const bad = check(); const { values } = resolveTree(entries()); const rows = allRows();
    body.querySelectorAll('.pr-row').forEach((tr) => { const r = rows[+tr.dataset.i]; const msg = bad.get(r); const v = values.get(keyOf(r)); tr.querySelector('.pr-res').textContent = msg ? '' : r.expr.trim() && isFinite(v) ? fmt(v, 3) : ''; tr.nextElementSibling.querySelector('.pr-msg').textContent = msg || ''; tr.classList.toggle('bad', !!msg); tr.querySelector('.pr-used').textContent = usedCount(r); });
  };
  /** A name changing in the window: formulas that use it change with it, so nothing turns red. */
  const renameLive = (r, oldName, newName) => {
    if (!oldName || !newName || nameProblem(newName, [])) return; const s = r.sec;
    for (const x of allRows()) {
      if (x === r) continue; let e = x.expr;
      if (x.sec === s) e = renameIn(e, oldName, newName);
      else if (s.qual) e = renameIn(e, `${s.qual}.${oldName}`, `${s.qual}.${newName}`);
      else if (!x.sec.rows.some((o) => o.name.trim().toLowerCase() === oldName.toLowerCase())) e = renameIn(e, oldName, newName); // a part's own name of the same spelling comes first
      if (e !== x.expr) { x.expr = e; const i = allRows().indexOf(x); const box = body.querySelector(`.pr-row[data-i="${i}"] .pr-expr`); if (box) box.value = e; }
    }
  };
  const choices = (r) => { const out = []; for (const s of sections) for (const x of filled(s)) { if (x === r || !x.name.trim()) continue; const here = s === r.sec; if (here) out.push({ name: x.name.trim(), expr: x.expr.trim() }); else if (s.qual) out.push({ name: `${s.qual}.${x.name.trim()}`, expr: x.expr.trim() }); else out.push({ name: x.name.trim(), expr: x.expr.trim() }); } return out; };
  const headRow = (s) => (s.title ? `<tr class="pr-sec${s.key ? ' part' : ''}"><th colspan="4">${s.key ? `Part: <b>${esc(s.title)}</b> <span class="pr-secnote">${esc(s.note)}, write <b>${esc(s.qual)}.name</b> to use one elsewhere</span>` : `<b>${esc(s.title)}</b>`}</th><th>${s.key ? '' : ''}<span class="pr-secadd" data-s="${sections.indexOf(s)}" title="Add a parameter here">+</span></th></tr>` : '');
  const rowHtml = (r, i) => `<tr class="pr-row" data-i="${i}"><td><input class="pr-name" value="${esc(r.name)}" placeholder="width" spellcheck="false" autocapitalize="off"></td><td class="pr-val"><input class="pr-expr" data-num-key="param${i}" value="${esc(r.expr)}" placeholder="40" spellcheck="false" autocapitalize="off"><span class="pm-fx" title="Use another parameter">ƒ</span></td><td class="pr-res"></td><td class="pr-used"></td><td><span class="pr-del" title="Remove">✕</span></td></tr><tr class="pr-note" data-i="${i}"><td colspan="5" class="pr-msg"></td></tr>`;
  const render = (focus) => {
    let i = 0; const help = asm ? 'Assembly values and each part\'s values are listed separately. Use one in a mate by typing its name, or press <b>ƒ</b> beside the box. A part\'s formula can use an assembly name, such as <b>gap*2</b>.' : 'Name a value, then use it in any dimension or feature box: type its name, or a formula such as <b>width/2+5</b>, or press <b>ƒ</b> beside the box.';
    body.innerHTML = `<div class="pr-help">${help}</div><div class="pr-scroll"><table class="pr-table"><thead><tr><th>Name</th><th>Value or formula</th><th>Result</th><th title="Dimensions, values and mates that follow it">Used</th><th></th></tr></thead><tbody>${sections.map((s) => headRow(s) + s.rows.map((r) => rowHtml(r, i++)).join('')).join('')}</tbody></table></div><div class="pr-actions">${asm ? '' : '<button class="pr-add">Add Parameter</button>'}<button class="pr-apply" title="Update the model and keep this window open">Apply</button></div>`;
    const rows = allRows();
    body.querySelectorAll('.pr-row').forEach((tr) => {
      const n = +tr.dataset.i; const r = rows[n]; const nm = tr.querySelector('.pr-name'), ex = tr.querySelector('.pr-expr');
      padText(nm); padInput(ex); nm.oninput = () => { const old = r.name.trim(); r.name = nm.value; renameLive(r, old, r.name.trim()); refresh(); }; ex.oninput = () => { r.expr = ex.value; refresh(); };
      ex.addEventListener('focus', () => numpadSync(true));
      tr.querySelector('.pm-fx').onclick = (e) => paramPicker(e, (name) => { r.expr = r.expr.trim() ? `${r.expr}${/[+\-*/(]$/.test(r.expr.trim()) ? '' : '+'}${name}` : name; ex.value = r.expr; refresh(); }, choices(r), true);
      tr.querySelector('.pr-del').onclick = () => { const s = r.sec; s.rows.splice(s.rows.indexOf(r), 1); if (!allRows().length) sections[0].rows.push(blank(sections[0])); render(); };
    });
    const addTo = (s) => { s.rows.push(blank(s)); const list = allRows(); render(list.indexOf(s.rows[s.rows.length - 1])); };
    body.querySelector('.pr-add')?.addEventListener('click', () => addTo(sections[0]));
    body.querySelectorAll('.pr-secadd').forEach((b) => { b.onclick = () => addTo(sections[+b.dataset.s]); });
    body.querySelector('.pr-apply').onclick = () => commit();
    refresh();
    if (focus != null) setTimeout(() => { const nm = body.querySelector(`.pr-row[data-i="${focus}"] .pr-name`); nm?.focus(); nm?.click?.(); }, 0);
  };
  const changesOf = (s) => ({ renames: filled(s).filter((r) => r.from && r.from !== r.name.trim()).map((r) => [r.from, r.name.trim()]), removed: s.saved.map((p) => p.name).filter((n) => !filled(s).some((r) => r.from === n)) });
  const commit = () => {
    const bad = check(); if (bad.size) { refresh(); toast('Fix the marked parameters first'); return false; }
    if (sections.every((s) => JSON.stringify(listOf(s)) === JSON.stringify(s.saved))) return true;
    doc.pushUndo('Parameters');
    if (asm) {
      const renames = [], removed = [];
      for (const s of sections) {
        const c = changesOf(s); const q = (n) => (s.qual ? `${s.qual}.${n}` : n);
        for (const [a, b] of c.renames) renames.push([q(a), q(b)]); for (const n of c.removed) removed.push(q(n));
        if (s.key) { rewriteBindings(doc.parts[s.key].json, c.renames, c.removed); doc.parts[s.key].json.params = listOf(s); doc.parts[s.key].unsaved = true; /* the assembly's Save writes it to the part file */ } else doc.params = listOf(s);
      }
      for (const m of doc.mates) if (m.exprs) rewriteExprMap(m.exprs, renames, removed);
    } else { const c = changesOf(sections[0]); rewriteBindings(doc, c.renames, c.removed, live); doc.params = listOf(sections[0]); }
    for (const s of sections) { filled(s).forEach((r) => { r.from = r.name.trim(); }); s.saved = listOf(s); }
    const problems = asm ? [] : applyParams(doc); if (!asm) applyToLiveSketch(A, problems); A.rebuild({ keepSel: !asm, hold: true }).after(() => {
      if (A.featDims) A.showFeatureDims(A.featDims.uid); if (A.pm?.cfg) A.pm.render(); A.tree.render(); refresh();
      const failed = asm ? (A.ctx.asm?.failed || []).map((m) => m.name || 'a mate').concat(doc.components.filter((c) => A.ctx.errors?.has(c.uid)).map((c) => doc.label(c))) : doc.features.filter((f) => A.ctx.errors?.has(f.uid)).map((f) => f.name);
      if (problems.length) toast(`Could not use: ${problems.slice(0, 3).join(', ')}. A dimension must be above zero and the sketch must be able to take it.`, 5000);
      else if (failed.length) toast(`The new values leave ${failed.slice(0, 3).join(', ')} with a problem. Check the tree.`, 5000);
    });
    return true;
  };
  // Enter in a name goes on to its value. Enter in a value applies everything, then the cursor goes to the value box in the row below. OK is the button
  const onEnter = (e) => {
    if (e.key !== 'Enter' || !e.target.closest?.('.pr-table')) return; e.preventDefault(); e.stopPropagation();
    const place = (box) => { box?.focus(); box?.select?.(); box?.scrollIntoView?.({ block: 'nearest' }); numpadSync(true); };
    if (e.target.classList.contains('pr-name')) { place(e.target.closest('.pr-row').querySelector('.pr-expr')); return; }
    if (!commit()) { place(e.target); return; } // a marked mistake keeps the cursor where it is to be fixed
    const values = [...body.querySelectorAll('.pr-expr')]; place(values[values.indexOf(e.target) + 1] || e.target); // the last row stays where it is
  };
  window.addEventListener('keydown', onEnter, true);
  const startEmpty = !allRows().some((r) => r.name.trim());
  render(startEmpty ? 0 : null);
  dialog({ title: 'Parameters', icon: 'parameters', width: Math.min(asm ? 640 : 560, innerWidth - 24), body, buttons: [{ label: 'OK', def: true, value: () => (commit() ? true : STAY) }, { label: 'Cancel', value: null }] }).then(() => window.removeEventListener('keydown', onEnter, true));
}
