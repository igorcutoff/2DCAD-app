// Menus, flyouts, tooltips, modal dialogs and the dimension Modify box.
import { padInput, numpadSync } from './numpad.js';
import { icon } from './icons.js';
import { fmt } from '../util/math.js';
import { evalField, paramList, openParamWindow } from '../doc/params.js';

const root = () => document.getElementById('menus');
let openMenu = null;
/** Whether a menu or flyout is open. */
export const menuOpen = () => root().childElementCount > 0;
export function closeMenus() { root().innerHTML = ''; openMenu = null; document.querySelectorAll('#menubar .mi.open').forEach((e) => e.classList.remove('open')); }
document.addEventListener('mousedown', (e) => { if (openMenu && !e.target.closest('.menu,.flyout,#menubar')) closeMenus(); }, true);

/** items: [{label, icon, kb, action, disabled, checked, sub:[...]} | '-'] */
export function showMenu(items, x, y, level = 0) {
  if (level === 0) closeMenus();
  const m = document.createElement('div'); m.className = 'menu'; m.dataset.level = level;
  for (const it of items) {
    if (it === '-') { const s = document.createElement('div'); s.className = 'msep'; m.appendChild(s); continue; }
    if (it.hidden) continue;
    const d = document.createElement('div'); d.className = 'mitem' + (it.disabled ? ' disabled' : '') + (it.sub ? ' sub' : '') + (it.checked ? ' checked' : '');
    d.innerHTML = `<span class="mico">${it.icon && !it.checked ? icon(it.icon, 16) : ''}</span><span>${it.label}</span>${it.kb ? `<span class="kb">${it.kb}</span>` : ''}`;
    d.addEventListener('mouseenter', () => { root().querySelectorAll(`.menu`).forEach((mm) => { if (+mm.dataset.level > level) mm.remove(); }); if (it.sub && !it.disabled) { const r = d.getBoundingClientRect(); showMenu(it.sub, r.right - 2, r.top - 3, level + 1); } });
    d.addEventListener('mouseup', (e) => { if (it.disabled || it.sub) return; e.stopPropagation(); closeMenus(); it.action && it.action(); });
    m.appendChild(d);
  }
  root().appendChild(m);
  const r = m.getBoundingClientRect(); if (x + r.width > innerWidth) x = Math.max(0, innerWidth - r.width - 2); if (y + r.height > innerHeight) y = Math.max(0, innerHeight - r.height - 2);
  m.style.left = x + 'px'; m.style.top = y + 'px'; openMenu = m; return m;
}
export function showFlyout(items, x, y) {
  closeMenus(); const m = document.createElement('div'); m.className = 'flyout';
  for (const it of items) { if (it === '-') { const s = document.createElement('div'); s.className = 'msep'; m.appendChild(s); continue; } const d = document.createElement('div'); d.className = 'fitem' + (it.disabled ? ' disabled' : ''); d.innerHTML = `${icon(it.icon, 20)}<span>${it.label}</span>`; d.title = it.tip || ''; d.addEventListener('mouseup', (e) => { e.stopPropagation(); closeMenus(); it.action(); }); m.appendChild(d); }
  root().appendChild(m); m.style.left = x + 'px'; m.style.top = y + 'px'; openMenu = m; return m;
}

// ---------------- tooltip ----------------
const tip = () => document.getElementById('tooltip'); let tipTimer = 0, tipHide = 0; const TIP_SHOWN_MS = 2000; export const hideTip = () => { clearTimeout(tipTimer); clearTimeout(tipHide); tip().classList.add('hidden'); };
export function attachTip(el, title, text) {
  el.addEventListener('mouseenter', (e) => { clearTimeout(tipTimer); clearTimeout(tipHide); tipTimer = setTimeout(() => { if (!el.isConnected) return; const t = tip(); t.innerHTML = `<b>${title}</b>${text || ''}`; t.classList.remove('hidden'); const r = el.getBoundingClientRect(); let x = r.left, y = r.bottom + 6; if (x + 290 > innerWidth) x = innerWidth - 290; t.style.left = x + 'px'; t.style.top = y + 'px'; tipHide = setTimeout(hideTip, TIP_SHOWN_MS); /* a touch screen never sends the leave event, and the tip would sit on top of other buttons */ }, 550); });
  el.addEventListener('mouseleave', hideTip);
  el.addEventListener('mousedown', hideTip);
}
/** A tip that stays up while the mouse or pencil is on the button and goes when it leaves (the Hole Wizard types); on a touch screen, which has no hover, a short press-and-hold shows it (for a few seconds), and letting go then does not click the button. */
export function attachHoldTip(el, title, text) {
  const show = (auto) => { clearTimeout(tipTimer); clearTimeout(tipHide); if (!el.isConnected) return; const t = tip(); t.innerHTML = `<b>${title}</b>${text || ''}`; t.classList.remove('hidden'); const r = el.getBoundingClientRect(); const pr = el.closest('.pm, #pm, aside, .panel')?.getBoundingClientRect(); let x = Math.max(r.right, pr ? pr.right : r.right) + 6, y = r.top; if (x + 290 > innerWidth) { x = Math.max(4, r.left); y = r.bottom + 6; } t.style.left = x + 'px'; t.style.top = y + 'px'; /* beside the panel, so it covers none of the other buttons */ if (auto) tipHide = setTimeout(hideTip, 2500); else { const watch = () => { if (!el.isConnected || !el.matches(':hover')) hideTip(); else tipHide = setTimeout(watch, 300); }; tipHide = setTimeout(watch, 300); /* the button can vanish under the pointer (panel closed or redrawn) without a leave event */ } };
  let hold = 0, held = false;
  el.addEventListener('pointerenter', (e) => { if (e.pointerType === 'touch') return; clearTimeout(tipTimer); tipTimer = setTimeout(() => show(false), 250); });
  el.addEventListener('pointerleave', (e) => { clearTimeout(hold); if (e.pointerType !== 'touch') hideTip(); });
  el.addEventListener('pointerdown', (e) => { if (e.pointerType !== 'touch') return; held = false; clearTimeout(hold); hold = setTimeout(() => { held = true; show(true); }, 450); });
  const stop = () => clearTimeout(hold); el.addEventListener('pointerup', stop); el.addEventListener('pointercancel', stop);
  el.addEventListener('click', (e) => { if (held) { held = false; e.stopImmediatePropagation(); e.preventDefault(); } }, true);
  el.addEventListener('contextmenu', (e) => e.preventDefault()); /* no iPad copy menu on the hold */
}


// ---------------- dialogs ----------------
/** A button's value function returns this to keep the dialog open. */
export const STAY = Symbol('stay');
/* open dialogs, newest last: only the top one answers Return and Escape when one opens another */
const openDialogs = [];
/** The list behind each ƒ button. onPick(name). list: what to offer, by default the part's parameters. */
export function paramPicker(e, onPick, list = paramList(), noManage = false) {
  e.preventDefault(); e.stopPropagation(); const r = e.currentTarget.getBoundingClientRect(); const values = list.map((p) => { const { v } = evalField(p.name, 'mm'); return { label: `${p.name}  =  ${isFinite(v) ? fmt(v, 3) : p.expr}`, action: () => onPick(p.name) }; });
  const items = values.length ? values : [{ label: noManage ? 'No other parameters yet' : 'No parameters yet', disabled: true }]; if (!noManage) items.push('-', { label: 'Parameters...', action: () => openParamWindow() }); showMenu(items, r.left, r.bottom + 2);
}
export function dialog({ title, body, buttons = [{ label: 'OK', value: true, def: true }], width = 380, icon: ic, closeWhen = null, middle = false }) { /* closeWhen: a promise; when it settles first, the dialog closes as if cancelled. middle: centred on the window's height (the Welcome window); others sit 60 px above the middle */
  return new Promise((resolve) => {
    const back = document.createElement('div'); back.className = 'modal-back dim';
    const d = document.createElement('div'); d.className = 'dlg'; d.style.width = width + 'px';
    d.innerHTML = `<div class="dlg-title">${ic ? icon(ic, 16) : ''}<span>${title}</span><span class="x">✕</span></div><div class="dlg-body"></div><div class="dlg-btns"></div>`;
    const b = d.querySelector('.dlg-body'); if (typeof body === 'string') b.innerHTML = body; else b.appendChild(body);
    let done = false; let sizeWatch = null; const close = (v) => { if (done || v === STAY) return; done = true; sizeWatch?.disconnect(); back.remove(); d.remove(); document.removeEventListener('keydown', onKey, true); openDialogs.splice(openDialogs.indexOf(d), 1); resolve(v); };
    /* iPadOS sometimes takes a finger tap on a button as a hover and sends no click (the button only turns blue): a touch or pen lift on it answers too, as the document's ✕ does */
    const press = (el, label, act) => { const go = (how) => { if (done) return; globalThis.cad2dLog?.(`dialog "${String(title).replace(/<[^>]*>/g, '')}": ${label} (${how})`); act(); }; let lifted = -Infinity; /* not 0: a click in the page's first 0.8 s (Welcome closed for a file opened from Finder at start-up) was ignored */ el.onclick = () => { if (performance.now() - lifted < 800) return; /* the click that follows a lift already answered */ go('click'); }; el.addEventListener('pointerup', (e) => { if (e.pointerType !== 'mouse' && e.button === 0 && el.contains(document.elementFromPoint(e.clientX, e.clientY))) { lifted = performance.now(); go(e.pointerType); } }); };
    const onKey = (e) => { if (openDialogs.at(-1) !== d) return; if (e.key === 'Escape') { e.stopPropagation(); close(null); } if (e.key === 'Enter' && e.target.tagName !== 'TEXTAREA') { e.stopPropagation(); e.preventDefault(); const def = buttons.find((x) => x.def) || buttons[0]; close(typeof def.value === 'function' ? def.value(d) : def.value); } };
    for (const bt of buttons) { const e = document.createElement('button'); e.textContent = bt.label; if (bt.def) e.className = 'def'; press(e, bt.label, () => close(typeof bt.value === 'function' ? bt.value(d) : bt.value)); d.querySelector('.dlg-btns').appendChild(e); }
    press(d.querySelector('.x'), 'closed with ✕', () => close(null));
    document.getElementById('modal-root').append(back, d);
    d.style.left = Math.max(10, (innerWidth - width) / 2) + 'px'; const place = () => { d.style.top = Math.max(10, innerHeight / 2 - d.offsetHeight / 2 - (middle ? 0 : 60)) + 'px'; }; place();
    /* a dialog whose content arrives after it opens (the Welcome window's recent documents and pictures) grows downward: keep it centred as it grows, until it is dragged */
    sizeWatch = typeof ResizeObserver === 'function' ? new ResizeObserver(place) : null; sizeWatch?.observe(d); d.querySelector('.dlg-title').addEventListener('mousedown', () => { sizeWatch?.disconnect(); sizeWatch = null; }, { once: true });
    dragBy(d.querySelector('.dlg-title'), d); openDialogs.push(d); document.addEventListener('keydown', onKey, true);
    const f = d.querySelector('input,select,textarea'); if (f) setTimeout(() => f.focus(), 0);
    closeWhen?.then(() => close(null), () => close(null));
  });
}
export const alertBox = (title, msg, ic = 'warning') => dialog({ title, body: `<div style="display:flex;gap:10px;align-items:flex-start">${icon(ic, 28)}<div>${msg}</div></div>`, buttons: [{ label: 'OK', value: true, def: true }] });
export const confirmBox = (title, msg, yes = 'Yes', no = 'No', ic = 'warning') => dialog({ title, body: `<div style="display:flex;gap:10px;align-items:flex-start">${icon(ic, 28)}<div>${msg}</div></div>`, buttons: [{ label: yes, value: true, def: true }, { label: no, value: false }] });
export function promptBox(title, label, value = '') { const body = document.createElement('div'); body.innerHTML = `<div style="margin-bottom:6px">${label}</div><input style="width:100%" value="${String(value).replace(/"/g, '&quot;')}">`; return dialog({ title, body, buttons: [{ label: 'OK', def: true, value: (d) => d.querySelector('input').value }, { label: 'Cancel', value: null }] }); }
function dragBy(handle, el) { handle.addEventListener('mousedown', (e) => { if (e.target.closest('.x')) return; const sx = e.clientX - el.offsetLeft, sy = e.clientY - el.offsetTop; const mv = (ev) => { el.style.left = ev.clientX - sx + 'px'; el.style.top = ev.clientY - sy + 'px'; }; const up = () => { removeEventListener('mousemove', mv); removeEventListener('mouseup', up); }; addEventListener('mousemove', mv); addEventListener('mouseup', up); }); }

/** Dimension Modify box: returns {close(), el}. onChange(value) for live update, onDone(value|null). */
export function modifyBox({ x, y, name, value, unit = 'mm', expr = null, onChange, onDone, onFlip }) {
  document.querySelectorAll('.modify').forEach((m) => { m._drop?.(); m.remove(); }); /* a box replaced by a new one (a double-click opens it twice) is dropped for good: it never writes its value back */
  const el = document.createElement('div'); el.className = 'modify';
  el.innerHTML = `<div class="mt">Modify<span class="x">✕</span></div><div class="mrow"><input value="${fmt(value, unit === 'deg' ? 2 : 2)}${unit === 'deg' ? '°' : unit}"></div><div class="mbtns"><span title="Save the current value and exit the dialog">${icon('ok', 16)}</span><span title="Restore the original value and exit the dialog">${icon('cancel', 16)}</span><span title="Regenerate the model with the current value">${icon('rebuild', 16)}</span><span title="Reverse the sense of the dimension">${icon('reverse', 16)}</span><span title="Mark dimension to be imported into a drawing" style="font-size:10px">±</span><span style="margin-left:auto;font-size:10px;color:#555;width:auto">${name || ''}</span></div>`;
  document.body.appendChild(el); const r = el.getBoundingClientRect(); el.style.left = Math.min(x, innerWidth - r.width - 4) + 'px'; el.style.top = Math.min(y, innerHeight - r.height - 4) + 'px';
  const inp = el.querySelector('input'); padInput(inp); const orig = value; let done = false, formula = null, tried = false; /* tried: a value was tried on the model (Rebuild, arrows, wheel), so Cancel must put the old one back */ if (expr) { inp.value = `=${expr}`; el.classList.add('linked'); }
  const parse = () => { const r = evalField(inp.value.replace('°', ''), unit === 'deg' ? 'deg' : 'mm'); formula = r.expr; return r.v; };
  const res = document.createElement('div'); res.className = 'mres'; el.querySelector('.mrow').after(res); /* what a formula works out to, while it is typed */
  const showRes = () => { const t = inp.value.trim(); if (!/[A-Za-z_(*/+]|.-/.test(t.replace(/(mm|cm|in|m|°)$/, ''))) { res.textContent = ''; return; } const v = parse(); res.textContent = isFinite(v) ? `= ${fmt(v)}${unit === 'deg' ? '°' : ' mm'}` : 'Not a value or formula'; res.classList.toggle('bad', !isFinite(v)); };
  inp.addEventListener('input', showRes); setTimeout(showRes, 0);
  const finish = (v) => { if (done) return; done = true; el.remove(); numpadSync(); document.removeEventListener('mousedown', outside, true); onDone && onDone(v, v == null ? null : formula); };
  const outside = (e) => { if (e.target.closest?.('.menu')) return; /* choosing from the parameter list */ if (!el.contains(e.target)) { const v = parse(); finish(isFinite(v) ? v : null); } };
  el._drop = () => { done = true; document.removeEventListener('mousedown', outside, true); };
  setTimeout(() => { if (!done) document.addEventListener('mousedown', outside, true); }, 0);
  const cancel = () => { if (tried && onChange) onChange(orig); finish(null); };
  inp.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.key === 'Enter') { const v = parse(); if (isFinite(v)) finish(v); else inp.style.background = '#fde6e4'; }
    if (e.key === 'Escape') cancel();
    if (e.key === 'ArrowUp' || e.key === 'ArrowDown') { e.preventDefault(); const v = parse(); if (!isFinite(v)) return; const nv = v + (e.key === 'ArrowUp' ? 1 : -1) * (unit === 'deg' ? 1 : 10 ** Math.floor(Math.log10(Math.max(Math.abs(v), 1)) - 1)); inp.value = fmt(nv) + (unit === 'deg' ? '°' : unit); tried = true; onChange && onChange(nv); }
  });
  inp.addEventListener('wheel', (e) => { e.preventDefault(); const v = parse(); if (!isFinite(v)) return; const step = unit === 'deg' ? 1 : Math.max(0.1, 10 ** Math.floor(Math.log10(Math.max(Math.abs(v), 1)) - 1)); const nv = v + (e.deltaY < 0 ? step : -step); inp.value = fmt(nv) + (unit === 'deg' ? '°' : unit); tried = true; onChange && onChange(nv); });
  el.addEventListener('mousedown', (e) => { if (e.target !== inp) e.preventDefault(); }); /* a click on the title, a button or the box's empty parts (the second click of a double-click lands there) keeps the keyboard in the value, so Esc, Return and typing still reach the box */
  const [bOk, bCancel, bRebuild, bFlip] = el.querySelectorAll('.mbtns span');
  const fx = document.createElement('span'); fx.className = 'pm-fx'; fx.textContent = 'ƒ'; fx.title = 'Use a parameter'; fx.onmousedown = (e) => e.preventDefault(); fx.onclick = (e) => paramPicker(e, (n) => { inp.value = `=${n}`; inp._padEdited = true; el.classList.add('linked'); showRes(); const v = parse(); if (isFinite(v)) onChange && onChange(v); inp.focus(); }); bFlip.parentNode.insertBefore(fx, bFlip.nextSibling.nextSibling);
  bOk.onclick = () => { const v = parse(); if (isFinite(v)) finish(v); };
  bCancel.onclick = cancel;
  el.querySelector('.x').onclick = cancel;
  bRebuild.onclick = () => { const v = parse(); if (isFinite(v)) { tried = true; onChange && onChange(v); } };
  bFlip.onclick = () => onFlip && onFlip();
  setTimeout(() => { inp.focus(); inp.select(); numpadSync(true); }, 0);
  return { el, close: () => finish(null) };
}

export function toast(msg, ms = 2600) { const m = document.getElementById('vp-message'); m.textContent = msg; m.classList.remove('hidden'); clearTimeout(toast._t); toast._t = setTimeout(() => m.classList.add('hidden'), ms); }
export function h(tag, cls, html) { const e = document.createElement(tag); if (cls) e.className = cls; if (html != null) e.innerHTML = html; return e; }
