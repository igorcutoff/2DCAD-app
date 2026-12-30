// Generic PropertyManager renderer driven by feature/sketch-tool schemas.
import { icon } from './icons.js';
import { evalExpr, fmt } from '../util/math.js';
import { evalField } from '../doc/params.js';
import { paramPicker } from './widgets.js';
import { attachTip, attachHoldTip, showMenu } from './widgets.js';
import { HOLE_TYPES } from '../doc/features.js';
/** each Hole Wizard type its own icon (the owner's designs, 12 December 2026) */
/** what each Hole Wizard type is for, shown in its button's tip */
const HOLE_TYPE_TIP = { 'Counterbore': 'Clearance hole with a flat step, so a cap screw head sits below the surface.', 'Countersink': 'Clearance hole with a cone, so a flat-head screw sits flush.', 'Hole': 'Plain clearance hole: the screw passes through.', 'Straight Tap': 'Drilled at the tap drill size for a thread. Then use Thread to cut the real thread.', 'Tapered Tap': 'Drilled for a tapered (pipe) thread.', 'Legacy': 'Plain hole of any diameter you type.', 'Counterbore Slot': 'Long hole with a flat step for a cap screw head, so the part can slide.', 'Countersink Slot': 'Long hole with a cone for a flat-head screw, so the part can slide.', 'Slot': 'Plain long hole, so the part can slide.' };
const HOLE_TYPE_ICON = { 'Counterbore': 'holeCbore', 'Countersink': 'holeCsk', 'Hole': 'holePlain', 'Straight Tap': 'holeTap', 'Tapered Tap': 'holeTaperTap', 'Legacy': 'holeLegacy', 'Counterbore Slot': 'slotCbore', 'Countersink Slot': 'slotCsk', 'Slot': 'slotPlain' };
import { padInput, numpadSync } from './numpad.js';
import { padText, textTarget } from './textpad.js';

const UNIT_LABEL = { mm: 'mm', deg: '°', '': '' };

export class PropertyManager {
  constructor(app) { this.app = app; this.el = document.getElementById('pm-view'); this.cfg = null; this.collapsed = {}; this.activeKey = null; this.hlItem = null; }
  get open() { return !!this.cfg; }
  show(cfg) { this.pick = null;
    this.cfg = cfg; this.p = cfg.values; this.activeKey = null; this.error = null; this.warning = null; this.note = null; this._needSel = false; numpadSync(true); this.app.showPM(true);
    // first selection box becomes active
    const first = this.allFields().find((f) => (f.type === 'sel' || f.type === 'flipsel') && this.visible(f) && !f.optional);
    this.activeKey = cfg.activeKey || first?.key || null;
    this.render();
  }
  close() { this.cfg = null; this.el.innerHTML = ''; this.activeKey = null; this.app.showPM(false); numpadSync(); }
  allFields() { const out = []; for (const g of this.groups()) for (const f of g.fields || []) out.push(f); return out; }
  groups() { if (!this.cfg) return []; /* a late tap after the panel closed */ return (this.cfg.schema(this.p) || []).filter((g) => !g.hidden && (!g.when || g.when(this.p))); }
  visible(f) { return !f.when || f.when(this.p); }
  /** A yellow note under the error line: the feature was made, but not as asked (an approximate fillet). */
  setWarning(msg) { if (msg === this.warning) return; this.warning = msg; this.render(); }
  /** What the feature did (an STL tool: gaps closed, triangles left), under the message lines. */
  setNote(msg) { if (msg === this.note) return; this.note = msg; this.render(); }
  setError(msg) { this.error = msg; const m = this.el.querySelector('.pm-msg.err'); if (m) { if (msg) m.textContent = msg; else m.remove(); } else if (msg) this.render(); }
  emptySelBoxes() { return this.allFields().filter((f) => (f.type === 'sel' || f.type === 'flipsel') && !f.optional && this.visible(f) && (Array.isArray(this.p[f.key]) ? !this.p[f.key].length : !this.p[f.key])).map((f) => f.key); }
  change(key, val, rerender = true) {
    if (!this.cfg) return; // a number box losing focus as the panel closes: nothing left to change
    const before = new Set(this.emptySelBoxes()); const wasNeeded = this._needSel;
    if (!this._linking && this.p.exprs?.[key] != null) delete this.p.exprs[key]; /* a number set here replaces a formula */ this.p[key] = val;
    // a selection box that just appeared (e.g. Up To Surface's face box) becomes the active one, as in SOLIDWORKS
    const appeared = this.emptySelBoxes().find((k) => !before.has(k)); if (appeared) { this.activeKey = appeared; rerender = true; }
    if (wasNeeded && !this.missingSelections()) { this._needSel = false; this.error = null; rerender = true; }
    if (this.cfg.onChange) this.cfg.onChange(this.p, key);
    if (rerender) this.render(); else for (const [d, f] of this._infos || []) { try { const t = f.text(this.p); if (d.innerHTML !== t) d.innerHTML = t; } catch { /* keep the old text */ } } // texts that follow the values update while typing
  }
  /** Nothing has been selected yet, so Enter has nothing to act on. With at least one pick, trying OK decides (a plane's second reference is often not needed). Boxes in groups that start collapsed, such as Selected Contours, are extras. */
  missingSelections() { const boxes = this.groups().filter((g) => !g.collapsed).flatMap((g) => g.fields || []).filter((f) => (f.type === 'sel' || f.type === 'flipsel') && !f.optional && this.visible(f)); return boxes.length > 0 && boxes.every((f) => (Array.isArray(this.p[f.key]) ? !this.p[f.key].length : !this.p[f.key])); }
  filterOf(f) { return typeof f.filter === 'function' ? f.filter(this.p) : f.filter || []; }
  activeFilter() { const f = this.allFields().find((x) => x.key === this.activeKey && this.visible(x)); return f ? this.filterOf(f) : null; }
  activeField() { return this.allFields().find((x) => x.key === this.activeKey && this.visible(x)); }
  /** offer a viewport selection ref to the active box. returns true if consumed */
  offer(ref) {
    const f = this.activeField(); if (!f) return false; const flt = this.filterOf(f);
    if (!this.app.refMatches(ref, flt)) return false;
    if (f.prepare) { ref = f.prepare(ref); if (!ref) return true; } const multi = !f.single; let cur = this.p[f.key];
    if (multi) { cur = Array.isArray(cur) ? cur.slice() : []; const i = cur.findIndex((r) => (f.same ? f.same(r, ref) : this.app.refEq(r, ref))); if (i >= 0) cur.splice(i, 1); else cur.push(ref); this.change(f.key, cur); }
    else {
      if (cur && this.app.refEq(cur, ref)) this.change(f.key, null);
      else { this.change(f.key, ref, false); // advance to next selection box
        const sels = this.allFields().filter((x) => (x.type === 'sel' || x.type === 'flipsel') && this.visible(x)); const k = sels.findIndex((x) => x.key === f.key); const nx = sels.slice(k + 1).find((x) => !x.optional && !this.p[x.key] && (!Array.isArray(this.p[x.key]) || !this.p[x.key].length)); if (nx) this.activeKey = nx.key; this.render(); }
    }
    return true;
  }
  selectedRefs() { // refs of all boxes for highlighting [{ref, color}]
    const out = [];
    for (const f of this.allFields()) { if ((f.type !== 'sel' && f.type !== 'flipsel') || !this.visible(f)) continue; const v = this.p[f.key]; const list = Array.isArray(v) ? v : v ? [v] : []; for (const r of list) out.push({ ref: r, color: f.color || 'c1', active: f.key === this.activeKey }); }
    return out;
  }

  render() {
    const c = this.cfg; if (!c) return; this._infos = []; const el = this.el; const scroll = el.scrollTop; const act = document.activeElement; const typing = act && el.contains(act) && act.dataset.numKey ? { key: act.dataset.numKey, value: act.value, a: act.selectionStart, b: act.selectionEnd, edited: act._padEdited } : null; el.innerHTML = '';
    const head = document.createElement('div'); head.className = 'pm-head'; head.innerHTML = `${icon(c.icon || 'featTree', 18)}<span class="t">${c.title}</span><span class="pm-btn" title="Help">${icon('help', 16)}</span>`; el.appendChild(head);
    const btns = document.createElement('div'); btns.className = 'pm-btns';
    const mk = (ic, tipTitle, tipText, fn, dis) => { const b = document.createElement('span'); b.className = 'pm-btn' + (dis ? ' disabled' : ''); b.innerHTML = icon(ic, 18); b.onclick = fn; attachTip(b, tipTitle, tipText); btns.appendChild(b); return b; };
    if (c.onOK) mk('ok', 'OK', 'Accept the changes and close.', () => this.app.pmOK());
    if (c.onCancel !== false) mk('cancel', 'Cancel', 'Cancel and close.', () => this.app.pmCancel());
    if (c.preview !== false && c.onOK) { const b = mk('eye', 'Detailed Preview', 'Show a detailed preview of the result.', () => { c.detailed = !c.detailed; b.classList.toggle('on', c.detailed); this.app.preview(); }); }
    if (c.pin) mk('pushpin', 'Keep Visible', 'Keep this PropertyManager open after OK.', () => { c.keep = !c.keep; this.render(); });
    if (c.undo) mk('undo', 'Undo', 'Undo the last step.', () => c.undo());
    el.appendChild(btns);
    if (c.message) { const m = document.createElement('div'); m.className = 'pm-msg'; m.innerHTML = typeof c.message === 'function' ? c.message(this.p) : c.message; el.appendChild(m); }
    if (this.error) { const m = document.createElement('div'); m.className = 'pm-msg err'; m.textContent = this.error; el.appendChild(m); }
    if (this.warning && !this.error) { const m = document.createElement('div'); m.className = 'pm-msg warn'; m.textContent = this.warning; el.appendChild(m); }
    if (this.note && !this.error) { const m = document.createElement('div'); m.className = 'pm-msg note'; m.textContent = this.note; el.appendChild(m); }
    if (c.tabs) { const t = document.createElement('div'); t.className = 'pm-tabs'; for (const name of c.tabs) { const s = document.createElement('span'); s.className = 'pm-tab' + ((this.p.tab || c.tabs[0]) === name ? ' active' : ''); s.textContent = name; s.onclick = () => { this.p.tab = name; this.activeKey = null; this.render(); const first = this.allFields().find((f) => f.type === 'sel' && this.visible(f)); this.activeKey = first?.key || null; this.render(); this.cfg.onTab && this.cfg.onTab(name); }; t.appendChild(s); } el.appendChild(t); }
    for (const g of this.groups()) el.appendChild(this.renderGroup(g));
    el.scrollTop = scroll;
    if (typing) { const inp = [...el.querySelectorAll('input[data-num-key]')].find((x) => x.dataset.numKey === typing.key); if (inp) { inp._keep = true; inp._padEdited = typing.edited; inp.value = typing.value; inp.focus({ preventScroll: true }); inp.setSelectionRange(typing.a, typing.b); return; } }
    this.focusValue(); this.focusTextOnce();
  }
  /** A box the panel opens on, such as Sketch Text's: on a touch screen this brings up the keyboard. */
  focusTextOnce() { if (!this.cfg?.focusText || this.cfg._textDone) return; this.cfg._textDone = true; const box = this.el.querySelector('textarea, input.pm-text'); if (!box) return; const go = () => { if (!document.contains(box) || document.activeElement === box) return; box.focus({ preventScroll: true }); box.select?.(); textTarget(box); }; go(); setTimeout(go, 0); setTimeout(go, 150); /* the press that opened the panel can take the focus away again */ }
  /** Put the cursor straight in the first value box so a number can be typed at once (on a touch screen this opens the number pad). Not for item properties or live drawing tools, where keys and clicks mean something else. */
  focusValue() {
    if (!this.cfg || this.cfg.sketchItem || this.app.tool) return;
    if (document.querySelector('.modal-back')) return;
    const a = document.activeElement; if (a && a !== document.body && !this.el.contains(a) && /^(INPUT|TEXTAREA|SELECT)$/.test(a.tagName)) return;
    if (a && this.el.contains(a) && a.dataset.numKey) return;
    const inp = this.el.querySelector('input[data-num-key]:not(:disabled)'); if (inp) { inp.focus({ preventScroll: true }); inp.select(); } numpadSync();
  }
  renderGroup(g) {
    const box = document.createElement('div'); box.className = 'pm-group';
    const gh = document.createElement('div'); gh.className = 'pm-gh';
    const key = g.title; const enabled = g.check ? !!this.p[g.check] : true;
    let collapsed = this.collapsed[key] ?? (g.check ? !enabled : !!g.collapsed);
    gh.innerHTML = `${g.check ? `<input type="checkbox" ${enabled ? 'checked' : ''}>` : ''}<span class="gt">${g.title}</span><span class="gc">︿</span>`;
    if (collapsed) gh.classList.add('collapsed');
    const body = document.createElement('div'); body.className = 'pm-gb' + (collapsed ? ' collapsed' : '');
    gh.addEventListener('click', (e) => { if (e.target.tagName === 'INPUT') return; this.collapsed[key] = !collapsed; this.render(); });
    if (g.check) gh.querySelector('input').addEventListener('change', (e) => { this.collapsed[key] = !e.target.checked; this.change(g.check, e.target.checked); });
    box.append(gh, body);
    if (!collapsed) for (const f of g.fields || []) if (this.visible(f)) { const r = this.renderField(f, enabled); if (r) body.appendChild(r); }
    return box;
  }
  numInput(f, unit) {
    const wrap = document.createElement('div'); wrap.className = 'pm-num'; const inp = document.createElement('input'); const v = this.p[f.key];
    const isInt = f.type === 'int'; const fmtV = (x) => (isInt ? String(Math.round(x)) : fmt(x ?? 0, unit === 'deg' ? 2 : 2) + (UNIT_LABEL[unit] ?? unit));
    const linkOf = () => this.p.exprs?.[f.key]; inp.value = linkOf() ? `=${linkOf()}` : fmtV(v); if (linkOf()) wrap.classList.add('linked'); inp.dataset.numKey = f.key; padInput(inp); let shown = inp.value; const sp = document.createElement('div'); sp.className = 'spin'; sp.innerHTML = '<span>▲</span><span>▼</span>';
    const commit = () => { if (inp.value === shown) return; /* untouched: the box shows a rounded value, so re-reading it would change the real one */ const got = evalField(inp.value.replace('°', ''), unit === 'deg' ? 'deg' : 'mm'); let x = got.v; if (!isFinite(x)) { inp.classList.add('bad'); return false; } if (isInt) x = Math.round(x); if (f.min != null && x < f.min) x = f.min; if (f.max != null && x > f.max) x = f.max; inp.classList.remove('bad'); const was = linkOf() ?? null; inp.value = shown = got.expr ? `=${got.expr}` : fmtV(x); wrap.classList.toggle('linked', !!got.expr); if (got.expr) this.p.exprs = { ...(this.p.exprs || {}), [f.key]: got.expr }; else if (was != null) delete this.p.exprs[f.key]; if (x !== this.p[f.key] || was !== got.expr) { this._linking = true; try { this.change(f.key, x, false); } finally { this._linking = false; } return true; } };
    inp.addEventListener('keydown', (e) => { e.stopPropagation(); if (e.key === 'Escape') { e.preventDefault(); shown = inp.value; this.app.pmCancel(); return; } if ((e.ctrlKey || e.metaKey) && /^[1-8]$/.test(e.key)) { e.preventDefault(); document.body.dispatchEvent(new KeyboardEvent('keydown', { key: e.key, ctrlKey: e.ctrlKey, metaKey: e.metaKey, bubbles: true })); return; } if (e.key === 'Enter') { const r = commit(); if (r === false || e.repeat) return; if (this.cfg?.onEnter?.(f.key)) { document.activeElement?.select?.(); return; } /* a drawing tool used the value, e.g. a circle's diameter */ if (this.cfg?.onOK) { if (this.missingSelections()) { this._needSel = true; this.setError('Value set. Now select the items in the graphics area, then press Enter.'); document.activeElement?.select?.(); return; } if (r !== true) { this.app.pmOK(true); if (!document.contains(inp)) return; } } document.activeElement?.select?.(); } /* first Enter on a new value applies it and shows the preview; Enter with nothing new acts like the green check */ if (e.key === 'ArrowUp' || e.key === 'ArrowDown') { e.preventDefault(); step(e.key === 'ArrowUp' ? 1 : -1); } });
    if (this.cfg?.onLive) inp.addEventListener('input', () => { const got = evalField(inp.value.replace('°', ''), unit === 'deg' ? 'deg' : 'mm'); if (isFinite(got.v)) this.cfg.onLive(f.key, got.v); }); /* a tool can preview while a value is typed (the number pad types through input events too) */
    inp.addEventListener('blur', commit); inp.addEventListener('focus', () => setTimeout(() => { if (inp._keep) inp._keep = false; else if (document.activeElement === inp) inp.select(); }, 0));
    inp.addEventListener('wheel', (e) => { if (document.activeElement !== inp) return; e.preventDefault(); step(e.deltaY < 0 ? 1 : -1); });
    const step = (s) => { let x = this.p[f.key] ?? 0; const inc = isInt ? 1 : unit === 'deg' ? 1 : (f.step || (Math.abs(x) >= 100 ? 10 : 1)); x = x + s * inc; if (f.min != null && x < f.min) x = f.min; if (f.max != null && x > f.max) x = f.max; wrap.classList.remove('linked'); inp.value = shown = fmtV(x); this.change(f.key, x, false); };
    const fx = document.createElement('span'); fx.className = 'pm-fx'; fx.textContent = 'ƒ'; fx.title = 'Use a parameter'; fx.onmousedown = (e) => e.preventDefault(); fx.onclick = (e) => paramPicker(e, (n) => { inp.value = `=${n}`; commit(); });
    const [up, dn] = sp.querySelectorAll('span'); up.onmousedown = (e) => { e.preventDefault(); step(1); }; dn.onmousedown = (e) => { e.preventDefault(); step(-1); };
    wrap.append(inp, fx, sp); return wrap;
  }
  selBox(f) {
    const box = document.createElement('div'); box.className = `pm-sel ${f.color || 'c1'}${this.activeKey === f.key ? ' active' : ''}`;
    const v = this.p[f.key]; const list = Array.isArray(v) ? v : v ? [v] : []; const pk = this.pick && this.pick.key === f.key ? this.pick.ref : null;
    const activate = () => { if (this.activeKey === f.key) return false; this.activeKey = f.key; return true; };
    const refresh = (changed) => { this.render(); if (changed) { if (this.app.cmdPM) this.app.preview(); else this.app.redraw(); } };
    for (const r of list) {
      const it = document.createElement('div'); const on = pk && this.app.refEq(pk, r); it.className = 'it' + (on ? ' hl' : ''); it.textContent = this.app.refName(r);
      const menu = (x, y) => { this.pick = { key: f.key, ref: r }; refresh(activate()); this.app.hoverRef(r); showMenu([{ label: 'Delete', icon: 'deleteIcon', action: () => this.removeRef(f, r) }, { label: 'Clear Selections', action: () => this.change(f.key, f.single ? null : []) }], x, y); };
      it.addEventListener('contextmenu', (e) => { e.preventDefault(); e.stopPropagation(); menu(e.clientX, e.clientY); });
      longPress(it, menu); // iPadOS never fires contextmenu: a long press opens the same menu
      it.addEventListener('mousedown', (e) => { if (e.button !== 0) return; e.stopPropagation(); if (performance.now() < heldUntil) return; this.pick = on ? null : { key: f.key, ref: r }; refresh(activate()); this.app.hoverRef(on ? null : r); }); // a tap or click picks the item (and lights it in the view); again to let go
      it.addEventListener('mouseenter', () => { if (!pk) this.app.hoverRef(r); }); it.addEventListener('mouseleave', () => this.app.hoverRef(pk || null)); box.appendChild(it);
    }
    box.addEventListener('mousedown', () => { if (this.pick?.key === f.key) { this.pick = null; this.app.hoverRef(null); refresh(activate()); return; } if (activate()) refresh(true); });
    const clearMenu = (x, y) => showMenu([{ label: 'Clear Selections', action: () => this.change(f.key, f.single ? null : []) }], x, y);
    box.addEventListener('contextmenu', (e) => { e.preventDefault(); clearMenu(e.clientX, e.clientY); }); longPress(box, clearMenu);
    box.title = f.label || ''; return box;
  }
  /** Delete or Backspace takes the picked item out of its box. Returns true when it did. */
  deletePicked() { const P = this.pick; if (!P) return false; const f = this.allFields().find((x) => x.key === P.key && this.visible(x)); this.pick = null; this.app.hoverRef(null); if (!f) return false; this.removeRef(f, P.ref); return true; }
  removeRef(f, r) { if (this.pick && this.pick.key === f.key && this.app.refEq(this.pick.ref, r)) { this.pick = null; this.app.hoverRef(null); } const v = this.p[f.key]; if (Array.isArray(v)) this.change(f.key, v.filter((x) => !this.app.refEq(x, r))); else this.change(f.key, null); }
  renderField(f, enabled) {
    const row = (...kids) => { const r = document.createElement('div'); r.className = 'pm-row'; r.append(...kids.filter(Boolean)); return r; };
    const ic = (name) => { const s = document.createElement('span'); s.innerHTML = icon(typeof name === 'function' ? name(this.p) : name || 'featTree', 20); return s.firstChild; };
    const unit = typeof f.unit === 'function' ? f.unit(this.p) : f.unit ?? 'mm';
    const labelEl = (t) => { const s = document.createElement('span'); s.className = 'pm-label'; s.textContent = t; return s; };
    switch (f.type) {
      case 'sel': { const wrap = document.createElement('div'); if (f.label) wrap.appendChild(Object.assign(document.createElement('div'), { className: 'pm-info', textContent: f.label })); wrap.appendChild(row(ic(f.icon || 'select'), this.selBox(f))); return wrap; }
      case 'flipsel': { const b = document.createElement('span'); b.className = 'pm-iconbtn' + (this.p[f.flip] ? ' on' : ''); b.innerHTML = icon('reverse', 16); b.title = 'Reverse Direction'; b.onclick = () => this.change(f.flip, !this.p[f.flip]); return row(b, this.selBox(f)); }
      case 'num': case 'int': { const lead = f.label ? labelEl(f.label) : ic(f.icon || 'depth'); if (f.label) lead.style.minWidth = '70px'; return row(lead, this.numInput(f, f.type === 'int' ? '' : unit)); }
      case 'combo': { const s = document.createElement('select'); for (const o of f.options) { const op = document.createElement('option'); op.textContent = o; op.value = o; if (this.p[f.key] === o) op.selected = true; s.appendChild(op); } if (!f.options.includes(this.p[f.key])) s.value = f.options[0]; s.onchange = () => this.change(f.key, s.value); s.onkeydown = (e) => e.stopPropagation(); return f.label ? (() => { const w = document.createElement('div'); w.appendChild(Object.assign(document.createElement('div'), { className: 'pm-info', textContent: f.label })); w.appendChild(row(ic(f.icon || 'blank'), s)); w.querySelector('.ico') && (w.querySelector('.pm-row > *').style.visibility = f.icon ? 'visible' : 'hidden'); return w; })() : row(f.icon ? ic(f.icon) : Object.assign(document.createElement('span'), { style: 'width:24px' }), s); }
      case 'flip': { const b = document.createElement('span'); b.className = 'pm-iconbtn' + (this.p[f.key] ? ' on' : ''); b.innerHTML = icon(f.icon || 'reverse', 16); b.title = 'Reverse Direction'; b.onclick = () => this.change(f.key, !this.p[f.key]); const s = document.createElement('select'); for (const o of f.combo.options) { const op = document.createElement('option'); op.textContent = o; if (this.p[f.combo.key] === o) op.selected = true; s.appendChild(op); } s.onchange = () => this.change(f.combo.key, s.value); s.onkeydown = (e) => e.stopPropagation(); return row(b, s); }
      case 'check': { const l = document.createElement('label'); l.className = 'pm-check' + (f.noindent ? ' noindent' : ''); l.innerHTML = `<input type="checkbox" ${this.p[f.key] ? 'checked' : ''}> ${f.label}`; l.querySelector('input').onchange = (e) => this.change(f.key, e.target.checked); return l; }
      case 'radio': { const w = document.createElement('div'); const cur = f.bind ? Object.keys(f.map).find((k) => f.map[k] === !!this.p[f.bind]) : this.p[f.key] ?? f.options[0]; for (const o of f.options) { const l = document.createElement('label'); l.className = 'pm-radio'; l.innerHTML = `<input type="radio" name="r_${f.key}" ${cur === o ? 'checked' : ''}> ${o}`; l.querySelector('input').onchange = () => (f.bind ? this.change(f.bind, f.map[o]) : this.change(f.key, o)); w.appendChild(l); } return w; }
      case 'info': { const d = document.createElement('div'); d.className = 'pm-info'; d.innerHTML = typeof f.text === 'function' ? f.text(this.p) : f.text; if (typeof f.text === 'function') this._infos?.push([d, f]); return d; }
      case 'button': { const b = document.createElement('button'); b.className = 'pm-button'; b.textContent = f.label; b.onclick = () => f.action(this.p, this); return row(Object.assign(document.createElement('span'), { style: 'width:24px' }), b); }
      case 'text': { const t = document.createElement(f.multiline ? 'textarea' : 'input'); t.className = f.multiline ? 'pm-textarea' : 'pm-text'; t.value = this.p[f.key] ?? ''; if (f.placeholder) t.placeholder = f.placeholder; padText(t); t.onkeydown = (e) => e.stopPropagation(); t.oninput = () => this.change(f.key, t.value, false); return f.label ? (() => { const w = document.createElement('div'); w.appendChild(Object.assign(document.createElement('div'), { className: 'pm-info', textContent: f.label })); w.appendChild(row(ic(f.icon || 'text'), t)); return w; })() : row(ic(f.icon || 'text'), t); }
      case 'draft': { const on = !!this.p[f.key]; const b = document.createElement('span'); b.className = 'pm-iconbtn' + (on ? ' on' : ''); b.innerHTML = icon('draft', 16); b.title = 'Draft On/Off'; b.onclick = () => this.change(f.key, !on); const w = document.createElement('div'); const n = this.numInput({ key: f.angle, min: 0, max: 89 }, 'deg'); if (!on) { n.style.opacity = .5; n.querySelector('input').disabled = true; } w.appendChild(row(b, n)); if (on) { const l = document.createElement('label'); l.className = 'pm-check'; l.innerHTML = `<input type="checkbox" ${this.p[f.out] ? 'checked' : ''}> Draft outward`; l.querySelector('input').onchange = (e) => this.change(f.out, e.target.checked); w.appendChild(l); } return w; }
      case 'table': {
        const rows = this.p[f.key] || []; const t = document.createElement('table'); t.className = 'pm-table'; t.innerHTML = `<tr><th>#</th>${f.cols.map((c) => `<th>${c}</th>`).join('')}</tr>`;
        const all = [...rows, f.cols.map(() => '')];
        all.forEach((r, i) => { const tr = document.createElement('tr'); tr.innerHTML = `<td>${i + 1}</td>`; f.cols.forEach((_, j) => { const td = document.createElement('td'); const inp = document.createElement('input'); inp.value = r[j] === '' || r[j] == null ? '' : r[j]; inp.onkeydown = (e) => e.stopPropagation(); inp.onchange = () => { const nv = rows.map((x) => x.slice()); if (i >= nv.length) nv.push(f.cols.map(() => 0)); const v = evalExpr(inp.value); if (inp.value.trim() === '' && i < rows.length && nv[i].every((_, k) => k === j || nv[i][k] === 0)) nv.splice(i, 1); else nv[i][j] = isFinite(v) ? v : 0; this.change(f.key, nv); }; td.appendChild(inp); tr.appendChild(td); }); t.appendChild(tr); });
        return t;
      }
      case 'holetypes': { const w = document.createElement('div'); w.style.cssText = 'display:grid;grid-template-columns:repeat(3,1fr);gap:3px;margin:2px 0 6px'; for (const ty of HOLE_TYPES) { const b = document.createElement('span'); b.className = 'pm-iconbtn' + (this.p[f.key] === ty ? ' on' : ''); b.style.height = '30px'; b.innerHTML = icon(HOLE_TYPE_ICON[ty] || 'holeWizard', 22); attachHoldTip(b, ty, HOLE_TYPE_TIP[ty] || ''); b.onclick = () => this.change(f.key, ty); /* the name and use show on hover (press and hold on the iPad), before choosing */ w.appendChild(b); } const lab = document.createElement('div'); lab.className = 'pm-info'; lab.textContent = this.p[f.key]; const o = document.createElement('div'); o.append(w, lab); return o; }
      case 'filletTypes': case 'chamferTypes': { const opts = f.type === 'filletTypes' ? [['Constant Size Fillet', 'fillet'], ['Variable Size Fillet', 'fillet'], ['Face Fillet', 'sel_face'], ['Full Round Fillet', 'fillet']] : [['Angle Distance', 'chamfer'], ['Distance Distance', 'chamfer'], ['Vertex', 'sel_vertex'], ['Offset Face', 'offset'], ['Face Face', 'sel_face']]; const w = document.createElement('div'); w.style.cssText = 'display:flex;gap:3px;margin:2px 0 4px 2px'; for (const [nm, ic2] of opts) { const supported = !['Variable Size Fillet', 'Full Round Fillet', 'Offset Face', 'Face Face'].includes(nm); const b = document.createElement('span'); b.className = 'pm-iconbtn' + (this.p[f.key] === nm ? ' on' : ''); b.style.cssText = `width:30px;height:28px;${supported ? '' : 'opacity:.35'}`; b.innerHTML = icon(ic2, 20); b.title = nm + (supported ? '' : ' (not available in this version)'); if (supported) b.onclick = () => this.change(f.key, nm); w.appendChild(b); } return w; }
      case 'points': { const pts = this.p[f.key] || []; const d = document.createElement('div'); d.className = 'pm-info'; d.innerHTML = `${pts.length} position${pts.length === 1 ? '' : 's'}${pts.length ? ':<br>' + pts.map((q, i) => `&nbsp;${i + 1}: (${q.map((x) => fmt(x)).join(', ')})`).join('<br>') : ''}`; return d; }
      case 'list': { const l = document.createElement('div'); l.className = 'pm-list'; for (const it of f.items(this.p)) { const li = document.createElement('div'); li.className = 'li' + (it.sel ? ' sel' : ''); li.innerHTML = `${it.glyph || ''}<span>${it.label}</span>`; li.onclick = () => it.onClick && it.onClick(); li.oncontextmenu = (e) => { e.preventDefault(); it.onContext && it.onContext(e); }; l.appendChild(li); } return row(l); }
      case 'relbuttons': { const w = document.createElement('div'); w.className = 'pm-relbtns'; for (const it of f.items(this.p)) { const b = document.createElement('div'); b.className = 'pm-relbtn'; b.innerHTML = `${it.glyph}<span>${it.label}</span>`; b.onclick = () => it.onClick(); w.appendChild(b); } if (!w.children.length) { w.innerHTML = '<div class="pm-info">No relations available for the selection.</div>'; } return w; }
      case 'custom': return f.render(this.p, this);
      default: return null;
    }
  }
}

let heldUntil = 0; // until then, a tap is the end of a long press, not a new tap
/** Calls cb(x, y) after a finger or Pencil rests on el for a moment without moving; the mouse uses contextmenu instead. The tap that ends it is ignored. */
function longPress(el, cb) { let t = null, x0 = 0, y0 = 0; const stop = () => { clearTimeout(t); t = null; }; el.addEventListener('pointerdown', (e) => { if (e.pointerType === 'mouse') return; e.stopPropagation(); stop(); x0 = e.clientX; y0 = e.clientY; t = setTimeout(() => { t = null; heldUntil = Infinity; cb(x0, y0); }, 550); }); el.addEventListener('pointermove', (e) => { if (t && Math.hypot(e.clientX - x0, e.clientY - y0) > 10) stop(); }); for (const k of ['pointerup', 'pointercancel', 'pointerleave']) el.addEventListener(k, stop); }
addEventListener('pointerup', () => { if (heldUntil === Infinity) heldUntil = performance.now() + 500; }, true); addEventListener('pointercancel', () => { if (heldUntil === Infinity) heldUntil = performance.now() + 500; }, true);
