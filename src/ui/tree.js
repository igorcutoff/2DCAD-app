// FeatureManager design tree with absorbed sketches, rollback bar, rename and context menus.
import { icon } from './icons.js';
import { showMenu } from './widgets.js';
import { FEATURES } from '../doc/features.js';

export class Tree {
  constructor(app) { this.app = app; this.el = document.getElementById('tree'); this.open = new Set(['bodies']); this.filter = ''; document.getElementById('treefilter').addEventListener('input', (e) => { this.filter = e.target.value.toLowerCase(); this.render(); }); }
  node({ id, ico, name, level = 0, kids, sel, cls = '', onClick, onDbl, onCtx, onHover, badge, chip }) { /* chip: '#rrggbb', the colour given in Appearances, shown as a small square after the icon */
    const n = document.createElement('div'); n.className = `tn ${cls}${sel ? ' sel' : ''}`; n.style.paddingLeft = 4 + level * 16 + 'px'; n.dataset.id = id;
    n.innerHTML = `<span class="tw ${kids && this.open.has(id) ? 'open' : ''}">${kids ? '▶' : ''}</span>${icon(ico, 16)}${/^#[0-9a-f]{6}$/i.test(chip || '') ? `<span class="chip" style="background:${chip}" title="Colour ${chip}"></span>` : ''}<span class="nm">${name}</span>${badge ? `<span class="badge">${badge}</span>` : ''}`;
    if (kids) n.querySelector('.tw').addEventListener('mousedown', (e) => { e.stopPropagation(); this.open.has(id) ? this.open.delete(id) : this.open.add(id); this.render(); });
    /* a double-click is found by timing two presses on the same item: the first press selects it and the tree is drawn again, so the second press lands on a new row and the browser never fires dblclick (Test 16: double-clicking 3DSketch1 or Sweep1 only selected it) */
    n.addEventListener('mousedown', (e) => { if (e.button !== 0) return; const L = Tree.lastDown, now = performance.now();
      if (onDbl && L && L.id === id && now - L.t < 500 && Math.hypot(e.clientX - L.x, e.clientY - L.y) < 6) { Tree.lastDown = null; Tree.dblAt = now; onDbl(e); return; }
      Tree.lastDown = { id, t: now, x: e.clientX, y: e.clientY }; if (onClick) onClick(e); });
    n.addEventListener('dblclick', (e) => { if (onDbl && performance.now() - (Tree.dblAt || -1e9) > 600) onDbl(e); }); /* when the row was not drawn again in between */
    n.addEventListener('contextmenu', (e) => { e.preventDefault(); if (onCtx) onCtx(e); });
    // touch path for the context menu: iPadOS Safari never fires contextmenu, so a long press opens it
    if (onCtx) { let lp = null; const stop = () => { clearTimeout(lp); lp = null; }; n.addEventListener('pointerdown', (e) => { if (e.pointerType === 'mouse') return; stop(); const { clientX, clientY } = e; lp = setTimeout(() => { lp = null; onCtx({ clientX, clientY, preventDefault() {} }); }, 550); }); for (const t of ['pointerup', 'pointercancel', 'pointerleave']) n.addEventListener(t, stop); }
    n.addEventListener('mouseenter', () => onHover && onHover(true)); n.addEventListener('mouseleave', () => onHover && onHover(false));
    this.el.appendChild(n); return n;
  }
  render() {
    const A = this.app; const D = A.doc; const ctx = A.ctx; this.el.innerHTML = ''; if (D.isAssembly) { A.asm.renderTree(this); return; } const selKeys = new Set(A.selection.map((r) => A.refKey(r)));
    const match = (s) => !this.filter || s.toLowerCase().includes(this.filter);
    this.node({ id: 'root', ico: 'part', chip: D.color, name: `${D.name} (Default) &lt;&lt;Default&gt;_Display State 1&gt;`, onClick: () => A.select([]) });
    const vers = D.versions || []; this.node({ id: 'history', ico: 'history', name: 'History', level: 1, kids: true, badge: vers.length ? String(vers.length) : '' });
    if (this.open.has('history') && !vers.length) this.node({ id: 'v-none', ico: 'history', name: 'No saved versions yet: each Save adds one', level: 2, cls: 'muted' });
    if (this.open.has('history')) [...vers].reverse().forEach((v, i) => { const when = new Date(v.t); const label = isNaN(when) ? 'Saved version' : `Saved ${when.toLocaleDateString(undefined, { day: 'numeric', month: 'short' })} ${when.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit' })}${i === 0 ? ' (last save)' : ''}`; this.node({ id: 'v' + v.t, ico: 'part', name: label, level: 2, onClick: () => A.openVersion(v, label), onCtx: (e) => showMenu([{ label: 'Open This Version', icon: 'open', action: () => A.openVersion(v, label) }], e.clientX, e.clientY) }); }); // the part as it was at each of its last saves; one opens as a new part beside this one
    const bodies = ctx?.bodies || [];
    this.node({ id: 'bodies', ico: 'solidBodies', name: `Solid Bodies(${bodies.length})`, level: 1, kids: bodies.length > 0 });
    if (this.open.has('bodies')) bodies.forEach((b) => { const ref = { t: 'body', id: b.id }; this.node({ id: 'b' + b.id, ico: 'solidBodies', chip: b.color, name: b.name || 'Body', level: 2, sel: selKeys.has(A.refKey(ref)), onClick: (e) => A.selectRef(ref, e.ctrlKey), onCtx: (e) => A.bodyMenu(b, e) }); });
    this.node({ id: 'material', ico: 'material', name: D.material ? D.material.name : 'Material &lt;not specified&gt;', level: 1, onCtx: (e) => A.materialMenu(e), onDbl: () => A.editMaterial() });
    for (const k of ['front', 'top', 'right']) { const ref = { t: 'plane', id: k }; this.node({ id: k, ico: 'planeTree', name: ctx?.planes.get(k)?.name || k, level: 1, sel: selKeys.has(A.refKey(ref)), onClick: (e) => A.selectRef(ref, e.ctrlKey), onHover: (on) => A.hoverRef(on ? ref : null), onCtx: (e) => A.planeMenu(ref, e), onDbl: () => {} }); }
    this.node({ id: 'origin', ico: 'origin', name: 'Origin', level: 1, onClick: (e) => A.selectRef({ t: 'origin' }, e.ctrlKey) });
    const consumed = new Map(); for (const f of D.features) { const d = FEATURES[f.type]; if (d && d.uses && f.type !== 'sketch') for (const s of d.uses(f.p)) if (!consumed.has(s)) consumed.set(s, f.uid); }
    const active = D.activeCount(); let rollbackDrawn = false; const fz = D.freeze || 0; const showFz = !D.isAssembly && (A.freezeBarOn || fz > 0); let freezeDrawn = !showFz; /* the freeze bar (plan 4.3) */
    D.features.forEach((f, i) => {
      if (i === fz && !freezeDrawn) { this.freezebar(); freezeDrawn = true; }
      if (i === active && !rollbackDrawn) { this.rollbar(i); rollbackDrawn = true; }
      if ((f.type === 'sketch' || f.type === 'sketch3d') && consumed.has(f.uid) && D.indexOf(consumed.get(f.uid)) > i && D.indexOf(consumed.get(f.uid)) < active) return; // drawn under consumer
      if (!match(f.name)) return;
      this.featNode(f, 1, i >= active, selKeys, i < fz);
      const d = FEATURES[f.type]; const kids = d && d.uses ? d.uses(f.p).map((u) => D.get(u)).filter((s) => s && D.indexOf(s.uid) < i) : [];
      if (kids.length && this.open.has('f' + f.uid)) for (const s of kids) this.featNode(s, 2, i >= active, selKeys, D.indexOf(s.uid) < fz);
    });
    if (!freezeDrawn) this.freezebar();
    if (!rollbackDrawn) this.rollbar(D.features.length);
    A.cam.renderTree(this);
  }
  featNode(f, level, rolled, selKeys, frozen = false) {
    const A = this.app; const D = A.doc; const d = FEATURES[f.type]; const ref = { t: f.type === 'sketch' || f.type === 'sketch3d' ? 'sketch' : 'feature', id: f.uid };
    const kids = d && d.uses && f.type !== 'sketch' ? d.uses(f.p).filter((u) => D.get(u) && D.indexOf(u) < D.indexOf(f.uid)) : [];
    const err = A.ctx?.errors.get(f.uid); let name = f.name;
    if (f.type === 'sketch' && !rolled) { const S = A.ctx?.sketches.get(f.uid); if (S && S.sk.status === 'Under Defined') name = '(-) ' + name; if (S && S.sk.status === 'Over Defined') name = '(+) ' + name; }
    const ico = f.type === 'sketch' ? 'sketchTree' : f.type === 'sketch3d' ? 'sketch3d' : d?.icon || 'featTree';
    const editing = A.edit && A.edit.feat.uid === f.uid; const blocks = f.type === 'sketch' ? (editing ? A.edit.sk.blocks : f.p?.data?.blocks) || [] : []; // a sketch's blocks are listed under it
    const pics = f.type === 'sketch' ? (editing ? A.edit.sk.pics : f.p?.data?.pics) || [] : []; // and its pictures
    if ((blocks.length || pics.length) && editing && !this.blkOpened?.has(f.uid)) { (this.blkOpened ||= new Set()).add(f.uid); this.open.add('f' + f.uid); }
    const n = this.node({ id: 'f' + f.uid, ico, name, level, kids: kids.length > 0 || blocks.length > 0 || pics.length > 0, sel: selKeys.has(A.refKey(ref)) || (ref.t === 'sketch' && selKeys.has(A.refKey({ t: 'feature', id: f.uid }))), cls: `${f.suppressed ? 'suppressed' : ''}${err ? ' error' : ''}${rolled ? ' rolled' : ''}${frozen ? ' frozen' : ''}${A.edit && A.edit.feat.uid === f.uid ? ' sel' : ''}`,
      badge: err ? '⚠' : '', onClick: (e) => { const rect = e.currentTarget.getBoundingClientRect(); A.selectRef(ref, e.ctrlKey); if (f.type === 'sketch' && !rolled && !e.ctrlKey) A.showSketchBar(f, rect, e.clientX); }, onDbl: () => A.treeDouble(f), onCtx: (e) => A.featureMenu(f, e), onHover: (on) => A.hoverRef(on ? ref : null) });
    if (err) n.title = err;
    if (level === 1) { n.dataset.unit = f.uid; n.addEventListener('mousedown', (e) => { if (e.button === 0 && !e.ctrlKey && !e.shiftKey && !A.edit) this.dragRow(f, n, e); }); } // mouse only: on touch a long press is the right-click menu, which has Move Up and Move Down
    n.addEventListener('mousedown', (e) => { if (e.button !== 0 || e.detail !== 1) return; const nm = n.querySelector('.nm'); if (n.classList.contains('sel') && e.target === nm) { clearTimeout(this._ren); this._ren = setTimeout(() => this.rename(f, nm), 700); } });
    n.addEventListener('dblclick', () => clearTimeout(this._ren));
    if (kids.length && !this.open.has('f' + f.uid) && this.autoOpen?.has(f.uid)) { this.open.add('f' + f.uid); }
    if (blocks.length && this.open.has('f' + f.uid)) for (const b of blocks) { const sk = editing ? A.edit.sk : null; const m = sk ? sk.blockMembers(b.id) : []; const picked = !!sk && m.length > 0 && m.every((i) => A.skSel?.has(i));
      this.node({ id: 'k' + f.uid + '_' + b.id, ico: 'skGroup', name: b.name, level: level + 1, sel: picked, onClick: (e) => A.pickBlock(f, b, e.ctrlKey || e.shiftKey), onCtx: (e) => A.blockMenu(f, b, e), onHover: (on) => { if (sk && m.length) A.hoverSketch(on ? m[0] : null); } }); }
    if (pics.length && this.open.has('f' + f.uid)) pics.forEach((P, i) => { const on = editing && A.tool?.icon === 'picture' && A.tool.cur === i;
      this.node({ id: 'p' + f.uid + '_' + i, ico: 'picture', name: `Sketch Picture${i + 1}${P.hidden ? ' (hidden)' : ''}`, level: level + 1, sel: on, cls: P.hidden ? 'pic-hidden' : '', onClick: () => {}, onDbl: () => A.editPicture(f, i), onCtx: (e) => A.pictureMenu(f, i, e) }); });
  }
  /** Mouse drag of a feature row to a new place; a blue line shows where it will go. */
  dragRow(f, n, e) {
    const y0 = e.clientY; let line = null, target;
    const mv = (ev) => {
      if (!line) { if (Math.abs(ev.clientY - y0) < 6) return; clearTimeout(this._ren); line = document.createElement('div'); line.className = 'dropline'; this.el.appendChild(line); n.classList.add('dragging'); }
      const R = [...this.el.querySelectorAll('.tn[data-unit]')]; if (!R.length) return; let y = null; target = null;
      for (const r of R) { const b = r.getBoundingClientRect(); if (ev.clientY < b.top + b.height / 2) { target = +r.dataset.unit; y = b.top; break; } }
      if (y == null) y = R[R.length - 1].getBoundingClientRect().bottom;
      const box = this.el.getBoundingClientRect(); line.style.top = (y - box.top + this.el.scrollTop - 1) + 'px';
      if (ev.clientY < box.top + 12) this.el.scrollTop -= 8; else if (ev.clientY > box.bottom - 12) this.el.scrollTop += 8;
    };
    const up = () => { removeEventListener('mousemove', mv); removeEventListener('mouseup', up); if (!line) return; line.remove(); n.classList.remove('dragging'); this.app.moveFeature(f.uid, target); this.render(); };
    addEventListener('mousemove', mv); addEventListener('mouseup', up);
  }
  rename(f, nm) {
    const inp = document.createElement('input'); inp.className = 'rename'; inp.value = f.name; nm.replaceWith(inp); inp.focus(); inp.select();
    const done = (ok) => { const v = inp.value.trim(); const other = ok && v && v !== f.name && this.app.doc.features.find((g) => g !== f && g.name.toLowerCase() === v.toLowerCase()); /* names stay unique: a sketch and its boss with one name made the name pick the sketch (Test 15, T15-9) */ if (other) this.app.toast?.(`"${v}" is already the name of ${other.type === 'sketch' ? 'a sketch' : 'a feature'} in this part. Feature names must be different.`); else if (ok && v && v !== f.name) { this.app.doc.pushUndo('Rename'); f.name = v; } this.render(); };
    inp.addEventListener('keydown', (e) => { e.stopPropagation(); if (e.key === 'Enter') done(true); if (e.key === 'Escape') done(false); }); inp.addEventListener('blur', () => done(true));
  }
  /** The freeze bar (plan 4.3): dragged like the rollback bar; the features above it are frozen. */
  freezebar() {
    const r = document.createElement('div'); r.className = 'freezebar'; r.title = 'Freeze bar — drag down to freeze the features above it (they are not built again)'; this.el.appendChild(r);
    r.addEventListener('mousedown', (e) => {
      e.preventDefault(); r.classList.add('drag'); const nodes = [...this.el.querySelectorAll('.tn')].filter((n) => n.dataset.id.startsWith('f') && n.dataset.unit);
      const mv = (ev) => { let idx = this.app.doc.features.length; for (const n of nodes) { const b = n.getBoundingClientRect(); if (ev.clientY < b.top + b.height / 2) { idx = this.app.doc.indexOf(+n.dataset.unit); break; } }
        this._ftarget = idx; r.style.transform = `translateY(${ev.clientY - r.getBoundingClientRect().top - 3}px)`; };
      const up = () => { removeEventListener('mousemove', mv); removeEventListener('mouseup', up); r.classList.remove('drag'); if (this._ftarget != null) this.app.freezeTo(this._ftarget); this._ftarget = null; this.render(); };
      addEventListener('mousemove', mv); addEventListener('mouseup', up);
    });
    r.addEventListener('contextmenu', (e) => { e.preventDefault(); const A = this.app; showMenu([{ label: 'Freeze to Rollback Bar', action: () => A.freezeTo(A.doc.activeCount()) }, { label: 'Unfreeze All', action: () => A.freezeTo(0), disabled: !A.doc.freeze }], e.clientX, e.clientY); });
  }
  rollbar(i) {
    const r = document.createElement('div'); r.className = 'rollbar'; r.title = 'Rollback bar — drag to roll back the model'; this.el.appendChild(r);
    r.addEventListener('mousedown', (e) => {
      e.preventDefault(); r.classList.add('drag'); const nodes = [...this.el.querySelectorAll('.tn')].filter((n) => n.dataset.id.startsWith('f'));
      const mv = (ev) => { // compute target index
        let idx = this.app.doc.features.length; for (const n of nodes) { const b = n.getBoundingClientRect(); if (ev.clientY < b.top + b.height / 2) { idx = this.app.doc.indexOf(+n.dataset.id.slice(1)); break; } }
        this._target = idx; r.style.transform = `translateY(${ev.clientY - r.getBoundingClientRect().top - 3}px)`;
      };
      const up = () => { removeEventListener('mousemove', mv); removeEventListener('mouseup', up); r.classList.remove('drag'); if (this._target != null) this.app.rollbackTo(this._target); this._target = null; this.render(); };
      addEventListener('mousemove', mv); addEventListener('mouseup', up);
    });
  }
}
