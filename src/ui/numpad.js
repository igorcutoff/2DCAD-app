// On-screen number pad for touch screens. It opens whenever a dimension box has the cursor, so a value can be
// typed on an iPad even when the system keyboard does not appear (Safari only raises it for a direct tap), and it
// leaves the model visible. A hardware keyboard keeps working, and the keyboard key opens the system keyboard for
// expressions such as 10*3 or 2in.
import { caretIndexAt } from './padcaret.js';
const SEL = 'input[data-num-key], .modify input';
export const touchScreen = () => matchMedia('(hover: none) and (pointer: coarse)').matches;
/** Call on a value box when it is created: stops Safari raising its keyboard over the pad. The pad and a hardware keyboard type into it from code. */
export function padInput(inp) { if (touchScreen()) { inp.inputMode = 'none'; inp.readOnly = true; } } /* read-only also keeps Scribble away: with an editable box focused, iPadOS holds back Pencil touches to see whether they are handwriting */

/** Match the pad to the box that has the cursor; fresh: a new panel opened, so a pad closed earlier comes back. */
let syncPad = () => {};
export function numpadSync(fresh) { syncPad(fresh); }

export function installNumpad() {
  if (!touchScreen()) return;
  const pad = document.createElement('div'); pad.id = 'numpad'; pad.className = 'hidden';
  const keys = ['7', '8', '9', '/', '⌫', '4', '5', '6', '*', 'C', '1', '2', '3', '-', '⌨', '0', '.', '=', '+', 'Enter']; const LABEL = { '/': '÷', '*': '×', '-': '−' }; const OPS = '+*/'; // formulas: =width+5, =L_W/2
  pad.innerHTML = `<div class="np-head"><span>Value</span><span class="np-x" data-k="x">✕</span></div><div class="np-keys">${keys.map((k) => `<span class="np-key${k === 'Enter' ? ' ok' : ''}${'+-*/='.includes(k) ? ' op' : ''}" data-k="${k}">${LABEL[k] ?? k}</span>`).join('')}</div>`;
  document.body.appendChild(pad);
  let dismissed = false, hideT = 0;
  const target = () => { const a = document.activeElement; return a && a.matches?.(SEL) ? a : null; };
  const place = () => { const left = document.getElementById('leftpane')?.getBoundingClientRect(); pad.style.left = (left ? left.right + 8 : 8) + 'px'; };
  const show = () => { clearTimeout(hideT); if (dismissed) return; place(); pad.classList.remove('hidden'); };
  const hide = () => pad.classList.add('hidden');
  syncPad = (fresh) => { if (fresh) dismissed = false; if (target()) show(); else hide(); };
  // the first key replaces the value shown: Safari may not keep the selection when it is made without a tap
  const insert = (inp, text) => { if (!inp._padEdited) { if (OPS.includes(text)) { const n = inp.value.length; inp.setSelectionRange(n, n); } else inp.value = ''; inp._padEdited = true; } /* + × ÷ go on after the value shown, as on a calculator */ const v = inp.value, a = inp.selectionStart ?? v.length, b = inp.selectionEnd ?? v.length; inp.value = v.slice(0, a) + text + v.slice(b); const c = a + text.length; inp.setSelectionRange(c, c); inp.dispatchEvent(new Event('input', { bubbles: true })); };
  const back = (inp) => { inp._padEdited = true; const v = inp.value; let a = inp.selectionStart ?? v.length; const b = inp.selectionEnd ?? v.length; if (a === b && a > 0) a--; inp.value = v.slice(0, a) + v.slice(b); inp.setSelectionRange(a, a); inp.dispatchEvent(new Event('input', { bubbles: true })); };
  pad.addEventListener('pointerdown', (e) => {
    e.preventDefault(); e.stopPropagation(); // the box keeps the cursor
    const k = e.target.closest('[data-k]')?.dataset.k; if (!k) return;
    if (k === 'x') { dismissed = true; hide(); return; }
    const inp = target(); if (!inp) return;
    if (k === '⌫') back(inp);
    else if (k === 'C') { inp._padEdited = true; inp.value = ''; inp.dispatchEvent(new Event('input', { bubbles: true })); }
    else if (k === 'Enter') { inp.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })); const now = target(); if (now) { now._padEdited = false; now.select(); } numpadSync(); }
    else if (k !== '⌨') insert(inp, k);
  });
  // the system keyboard must be raised from a completed tap, not from the press
  pad.addEventListener('click', (e) => { if (e.target.closest('[data-k]')?.dataset.k !== '⌨') return; const inp = target(); if (!inp) return; inp.inputMode = 'text'; inp.readOnly = false; inp.blur(); inp.focus(); dismissed = true; hide(); });
  document.addEventListener('keydown', (e) => { // a value typed while a Modify box is open goes into it even when the box did not get the focus (the first one in a session on an iPad)
    if (e._toBox || e.ctrlKey || e.metaKey || e.altKey || e.target?.closest?.('input, textarea, select, [contenteditable]')) return; const box = document.querySelector('.modify input'); if (!box || !(e.key.length === 1 || e.key === 'Backspace' || e.key === 'Enter' || e.key === 'Delete')) return;
    e.preventDefault(); e.stopImmediatePropagation(); window.cad2dLog?.(`key ${e.key.length === 1 ? 'char' : e.key} for the Modify box arrived on ${e.target?.tagName || '-'}: passed to the box`); box.focus();
    if (!box.readOnly && e.key !== 'Enter') { const a = box.selectionStart ?? box.value.length, b = box.selectionEnd ?? a; if (e.key === 'Backspace' || e.key === 'Delete') box.setRangeText('', a === b ? Math.max(0, a - (e.key === 'Backspace' ? 1 : 0)) : a, a === b && e.key === 'Delete' ? b + 1 : b, 'end'); else box.setRangeText(e.key, a, b, 'end'); box.dispatchEvent(new Event('input', { bubbles: true })); return; }
    const ev = new KeyboardEvent('keydown', { key: e.key, code: e.code, shiftKey: e.shiftKey, bubbles: true, cancelable: true }); ev._toBox = true; box.dispatchEvent(ev);
  }, true);
  document.addEventListener('keydown', (e) => { const inp = e.target; if (!inp.matches?.(SEL) || !inp.readOnly || e.ctrlKey || e.metaKey || e.altKey) return; if (e.key === 'Backspace') { e.preventDefault(); back(inp); } else if (e.key.length === 1) { e.preventDefault(); insert(inp, e.key); } }, true); // a hardware keyboard
  document.addEventListener('focusin', (e) => { if (e.target.matches?.(SEL)) show(); });
  document.addEventListener('focusout', () => { clearTimeout(hideT); hideT = setTimeout(() => { if (!target()) hide(); }, 120); }); // boxes are rebuilt when the panel redraws
  document.addEventListener('pointerdown', (e) => { const inp = e.target; if (inp.matches?.(SEL)) { dismissed = false; const again = document.activeElement === inp && inp.readOnly, at = again ? caretIndexAt(inp, e.clientX) : -1; if (inp.inputMode === 'text') { inp.inputMode = 'none'; inp.readOnly = true; } setTimeout(() => { if (at >= 0 && document.activeElement === inp) { inp._padEdited = true; inp.setSelectionRange(at, at); } show(); }, 0); } }, true); // tapping a box brings the pad back; a tap in a box that already has the cursor moves the cursor there
}
