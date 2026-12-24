// A blinking text cursor for the boxes the on-screen pads type into. On touch screens those boxes are read-only to
// the system (so Scribble and the iPad keyboard keep away), and Safari draws no cursor in a read-only box. This draws
// one where the typing goes. A value the next key will replace is shown highlighted instead, as if selected.
const PAD = 'input[data-num-key], .modify input, [data-text-pad]';
const isPadBox = (el) => !!el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') && el.readOnly && el.matches?.(PAD);
/** True when the next key replaces the whole value. */
const fresh = (box) => (box.matches('[data-text-pad]') ? box._padFresh === true : !box._padEdited);

let ctx = null;
const textWidth = (box, s) => { ctx = ctx || document.createElement('canvas').getContext('2d'); const cs = getComputedStyle(box); ctx.font = `${cs.fontStyle} ${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`; return ctx.measureText(s).width; };
const metrics = (box) => { const cs = getComputedStyle(box), r = box.getBoundingClientRect(); const bl = parseFloat(cs.borderLeftWidth) || 0, br = parseFloat(cs.borderRightWidth) || 0, pl = parseFloat(cs.paddingLeft) || 0, pr = parseFloat(cs.paddingRight) || 0; return { r, cs, left: r.left + bl + pl, right: r.right - br - pr, align: cs.textAlign }; };
/** Screen x where the text starts, for a one-line box. */
const textLeft = (box, m, full) => { const room = m.right - m.left; if (full < room && (m.align === 'right' || m.align === 'end')) return m.right - full; if (full < room && m.align === 'center') return m.left + (room - full) / 2; return m.left - box.scrollLeft; };

/** The character position nearest a tap at screen x (one-line boxes; a textarea goes to its end). */
export function caretIndexAt(box, clientX) {
  const v = box.value; if (box.tagName === 'TEXTAREA') return v.length;
  const m = metrics(box), x0 = textLeft(box, m, textWidth(box, v)); let best = v.length, bestD = Infinity;
  for (let i = 0; i <= v.length; i++) { const d = Math.abs(x0 + textWidth(box, v.slice(0, i)) - clientX); if (d < bestD) { bestD = d; best = i; } }
  return best;
}

/** Where the cursor sits in a textarea: a copy of the box measures the text before it. */
function areaPoint(box, i) {
  const cs = getComputedStyle(box), d = document.createElement('div'), r = box.getBoundingClientRect();
  for (const p of ['boxSizing', 'width', 'fontFamily', 'fontSize', 'fontWeight', 'fontStyle', 'lineHeight', 'letterSpacing', 'paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft', 'borderTopWidth', 'borderRightWidth', 'borderBottomWidth', 'borderLeftWidth', 'borderStyle', 'textAlign', 'tabSize']) d.style[p] = cs[p];
  Object.assign(d.style, { position: 'fixed', left: '-9999px', top: '0', visibility: 'hidden', whiteSpace: 'pre-wrap', overflowWrap: 'break-word', overflow: 'hidden' });
  d.textContent = box.value.slice(0, i); const mk = document.createElement('span'); mk.textContent = '​'; d.appendChild(mk); document.body.appendChild(d);
  const dr = d.getBoundingClientRect(), mr = mk.getBoundingClientRect(); d.remove();
  return { x: r.left + mr.left - dr.left - box.scrollLeft, y: r.top + mr.top - dr.top - box.scrollTop, h: mr.height || parseFloat(cs.fontSize) * 1.2 };
}

export function installPadCaret() {
  if (!matchMedia('(hover: none) and (pointer: coarse)').matches) return;
  const caret = document.createElement('div'); caret.id = 'pad-caret'; caret.className = 'hidden';
  const hi = document.createElement('div'); hi.id = 'pad-hilite'; hi.className = 'hidden';
  document.body.append(hi, caret);
  let raf = 0, last = '';
  const target = () => { const a = document.activeElement; if (isPadBox(a)) return a; const t = document.querySelector('.tp-target'); return isPadBox(t) ? t : null; };
  const hideAll = () => { caret.classList.add('hidden'); hi.classList.add('hidden'); last = ''; };
  const frame = () => {
    raf = 0; const box = target(); if (!box) { hideAll(); return; }
    const m = metrics(box), r = m.r;
    if (r.width === 0 || r.height === 0) { hideAll(); raf = requestAnimationFrame(frame); return; }
    const v = box.value, area = box.tagName === 'TEXTAREA';
    if (fresh(box) && v.length && !area) { // the next key replaces it: show it selected
      const full = textWidth(box, v), x0 = Math.max(textLeft(box, m, full), m.left), x1 = Math.min(textLeft(box, m, full) + full, m.right), fs = parseFloat(m.cs.fontSize) || 12, h = fs * 1.35;
      Object.assign(hi.style, { left: `${x0}px`, top: `${r.top + (r.height - h) / 2}px`, width: `${Math.max(0, x1 - x0)}px`, height: `${h}px` });
      hi.classList.remove('hidden'); caret.classList.add('hidden'); last = '';
    } else {
      hi.classList.add('hidden');
      const i = fresh(box) ? 0 : Math.min(box.selectionEnd ?? v.length, v.length); let x, y, h;
      if (area) ({ x, y, h } = areaPoint(box, i));
      else { const fs = parseFloat(m.cs.fontSize) || 12; h = fs * 1.3; x = textLeft(box, m, textWidth(box, v)) + textWidth(box, v.slice(0, i)); y = r.top + (r.height - h) / 2; }
      const inside = x >= r.left - 1 && x <= r.right + 1 && y >= r.top - 2 && y + h <= r.bottom + 2;
      if (!inside) caret.classList.add('hidden');
      else {
        const key = `${Math.round(x)},${Math.round(y)},${Math.round(h)}`;
        if (key !== last) { Object.assign(caret.style, { left: `${Math.round(x)}px`, top: `${y}px`, height: `${h}px` }); caret.classList.remove('blink'); void caret.offsetWidth; caret.classList.add('blink'); last = key; } // solid while it moves, then blinks
        caret.classList.remove('hidden');
      }
    }
    raf = requestAnimationFrame(frame);
  };
  const wake = () => { if (!raf) raf = requestAnimationFrame(frame); };
  for (const ev of ['focusin', 'focusout', 'pointerdown', 'pointerup', 'input', 'keydown']) document.addEventListener(ev, () => setTimeout(wake, 0), true);
}
