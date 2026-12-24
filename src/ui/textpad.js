// On-screen keyboard for text boxes on touch screens. iPadOS only raises its own keyboard for a finger tap in an
// editable box; a Pencil tap gets the small Scribble bar instead, and a box focused from code gets nothing. This one
// always appears, and the boxes stay read-only to the system so Scribble keeps away. Its keyboard key switches to
// the iPad's own keyboard (tap it with a finger), and a hardware keyboard keeps working.
import { touchScreen } from './numpad.js';
import { caretIndexAt } from './padcaret.js';

const SEL = '[data-text-pad]';
const ROWS = {
  lower: [['1', '2', '3', '4', '5', '6', '7', '8', '9', '0', 'back'], ['q', 'w', 'e', 'r', 't', 'y', 'u', 'i', 'o', 'p'], ['a', 's', 'd', 'f', 'g', 'h', 'j', 'k', 'l', 'enter'], ['shift', 'z', 'x', 'c', 'v', 'b', 'n', 'm', ',', '.', 'shift'], ['syms', 'system', 'space', 'hide']],
  syms: [['1', '2', '3', '4', '5', '6', '7', '8', '9', '0', 'back'], ['-', '/', ':', ';', '(', ')', '$', '&', '@', '"'], ["'", '!', '?', '#', '%', '*', '+', '=', '_', 'enter'], ['[', ']', '{', '}', '<', '>', '~', '\\', '|', '^', '°'], ['abc', 'system', 'space', 'hide']],
};
const LABEL = { back: '⌫', enter: 'return', shift: '⇧', syms: '#+=', abc: 'ABC', system: '⌨ iPad', space: 'space', hide: 'Hide' };

/** Call on a text box when it is created. */
let toTarget = () => {};
/** The panel opened on this box: the keyboard types into it even if the system would not give it the cursor without a tap. */
export function textTarget(box) { toTarget(box); }
export function padText(box) { if (!touchScreen()) return; box.dataset.textPad = '1'; box.inputMode = 'none'; box.readOnly = true; }

export function installTextpad() {
  if (!touchScreen()) return;
  const pad = document.createElement('div'); pad.id = 'textpad'; pad.className = 'hidden'; document.body.appendChild(pad);
  let layer = 'lower', shift = false, caps = false, lastShift = -1e9, dismissed = false, hideT = 0; const upper = () => (shift || caps) && layer === 'lower';
  let wanted = null; const target = () => { const a = document.activeElement; if (a && a.matches?.(SEL)) return a; return wanted && document.contains(wanted) ? wanted : null; };
  const mark = (box) => { document.querySelectorAll('.tp-target').forEach((x) => x.classList.remove('tp-target')); box?.classList.add('tp-target'); };
  const draw = () => { pad.innerHTML = ROWS[layer].map((row) => `<div class="tp-row">${row.map((k) => { const text = k === 'shift' && caps ? '⇪' : LABEL[k] ?? (upper() ? k.toUpperCase() : k); return `<span class="tp-key tp-${LABEL[k] ? k : 'char'}${k === 'shift' && (shift || caps) ? ' on' : ''}${k === 'shift' && caps ? ' caps' : ''}" data-k="${k.replace(/&/g, '&amp;').replace(/"/g, '&quot;')}">${text.replace(/&/g, '&amp;').replace(/</g, '&lt;')}</span>`; }).join('')}</div>`).join(''); };
  const show = () => { clearTimeout(hideT); if (dismissed) return; pad.classList.remove('hidden'); mark(target()); };
  const hide = () => { pad.classList.add('hidden'); mark(null); };
  toTarget = (box) => { if (!box.matches?.(SEL)) return; wanted = box; box._padFresh = box._padFresh ?? true; dismissed = false; draw(); show(); };
  const put = (box, text) => { const fresh = box._padFresh; box._padFresh = false; const v = fresh ? '' : box.value; const a = fresh ? 0 : box.selectionStart ?? v.length, b = fresh ? 0 : box.selectionEnd ?? v.length; box.value = v.slice(0, a) + text + v.slice(b); const c = a + text.length; box.setSelectionRange(c, c); box.dispatchEvent(new Event('input', { bubbles: true })); };
  const back = (box) => { box._padFresh = false; const v = box.value; let a = box.selectionStart ?? v.length; const b = box.selectionEnd ?? v.length; if (a === b && a > 0) a--; box.value = v.slice(0, a) + v.slice(b); box.setSelectionRange(a, a); box.dispatchEvent(new Event('input', { bubbles: true })); };
  const enter = (box) => { if (box.tagName === 'TEXTAREA') put(box, '\n'); else box.blur(); };
  pad.addEventListener('pointerdown', (e) => {
    e.preventDefault(); e.stopPropagation(); // the box keeps the cursor
    const k = e.target.closest('[data-k]')?.dataset.k; if (!k) return;
    if (k === 'hide') { dismissed = true; hide(); return; }
    if (k === 'shift') { const now = performance.now(); if (caps) { caps = false; shift = false; } else if (now - lastShift < 450) { caps = true; shift = false; } else shift = !shift; lastShift = caps ? -1e9 : now; draw(); return; } // twice quickly: caps lock, until shift is tapped again
    if (k === 'syms' || k === 'abc') { layer = k === 'syms' ? 'syms' : 'lower'; shift = false; draw(); return; } // caps lock stays on through the symbols
    if (k === 'system') return; // on the click below: the system keyboard must be raised from a completed tap
    const box = target(); if (!box) return;
    if (k === 'back') back(box); else if (k === 'enter') enter(box); else if (k === 'space') put(box, ' ');
    else { put(box, upper() ? k.toUpperCase() : k); if (shift) { shift = false; draw(); } }
  });
  pad.addEventListener('click', (e) => { if (e.target.closest('[data-k]')?.dataset.k !== 'system') return; const box = target(); if (!box) return; box.readOnly = false; box.inputMode = 'text'; box.blur(); box.focus(); dismissed = true; hide(); });
  document.addEventListener('keydown', (e) => { const box = e.target; if (!box.matches?.(SEL) || !box.readOnly || e.ctrlKey || e.metaKey || e.altKey) return; if (e.key === 'Backspace') { e.preventDefault(); back(box); } else if (e.key === 'Enter') { e.preventDefault(); enter(box); } else if (e.key.length === 1) { e.preventDefault(); put(box, e.key); } }, true); // a hardware keyboard
  document.addEventListener('focusin', (e) => { if (e.target.matches?.(SEL)) { e.target._padFresh = e.target._padFresh ?? true; dismissed = false; draw(); show(); } });
  document.addEventListener('focusout', () => { clearTimeout(hideT); hideT = setTimeout(() => { if (!target()) hide(); }, 120); }); // boxes are rebuilt when the panel redraws
  document.addEventListener('pointerdown', (e) => { const box = e.target; if (!box.matches?.(SEL)) { if (!pad.contains(box)) { wanted = null; clearTimeout(hideT); hideT = setTimeout(() => { if (!target()) hide(); }, 200); } return; } wanted = box; dismissed = false; box._padFresh = false; if (box.inputMode === 'text') { box.inputMode = 'none'; box.readOnly = true; } const at = caretIndexAt(box, e.clientX); setTimeout(() => { if (document.activeElement !== box && document.contains(box) && !box.disabled) box.focus(); /* iPadOS does not always give a tapped box the cursor (the second box of a window kept typing into the first) */ if (document.activeElement === box) box.setSelectionRange(at, at); draw(); show(); }, 0); }, true); // the cursor goes where the box was tapped (past the end: the end)
  draw();
}
