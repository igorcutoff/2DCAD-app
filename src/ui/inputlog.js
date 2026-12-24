// A diagnostic recorder, switched on and off from the Help menu. It notes what a trackpad, mouse, keyboard, finger
// or Pencil sends the page (pointer, wheel, gesture, key and touch events), so support for an input device can be
// built from what really arrives. The log is kept in this device's storage under KEY and read off from there; it
// holds no drawing data. It only listens: it never stops or changes an event.
const KEY = '2dcadcam.inputlog';
const MAX = 4000;
let on = false, lines = [], t0 = 0, saveTimer = 0, badge = null;
const last = new Map();

const save = () => { saveTimer = 0; try { localStorage.setItem(KEY, lines.join('\n')); } catch { /* storage full or blocked */ } };
const note = (s) => { if (!on) return; lines.push(`${Math.round(performance.now() - t0)} ${s}`); if (lines.length > MAX) lines.splice(0, lines.length - MAX); if (!saveTimer) saveTimer = setTimeout(save, 800); };
/** At most one line per kind every `ms`, so a moving pointer does not flood the log. */
const every = (kind, ms) => { const now = performance.now(); if (now - (last.get(kind) || 0) < ms) return false; last.set(kind, now); return true; };
const where = (e) => { const t = e.target; if (!t || !t.tagName) return ''; return `${t.tagName.toLowerCase()}${t.id ? '#' + t.id : ''}${t.readOnly ? '(ro)' : ''}`; };
const mods = (e) => `${e.ctrlKey ? 'C' : ''}${e.metaKey ? 'M' : ''}${e.altKey ? 'A' : ''}${e.shiftKey ? 'S' : ''}`;
const xy = (e) => `${Math.round(e.clientX)},${Math.round(e.clientY)}`;

const handlers = {
  pointerdown: (e) => note(`pdown ${e.pointerType} id${e.pointerId} b${e.button} bs${e.buttons} ${xy(e)} p${(e.pressure ?? 0).toFixed(2)} w${Math.round(e.width || 0)} ${mods(e)} ${where(e)}`),
  pointerup: (e) => note(`pup ${e.pointerType} id${e.pointerId} b${e.button} bs${e.buttons} ${xy(e)} ${mods(e)}`),
  pointercancel: (e) => note(`pcancel ${e.pointerType} id${e.pointerId}`),
  pointermove: (e) => { if (every(`pm${e.pointerType}${e.buttons}`, 250)) note(`pmove ${e.pointerType} bs${e.buttons} ${xy(e)} ${mods(e)}`); },
  mousedown: (e) => note(`mdown b${e.button} bs${e.buttons} ${xy(e)} ${mods(e)} ${e.isTrusted ? '' : 'synthetic'}`),
  mouseup: (e) => note(`mup b${e.button} ${xy(e)} ${e.isTrusted ? '' : 'synthetic'}`),
  click: (e) => note(`click d${e.detail} ${xy(e)} ${where(e)}`),
  dblclick: (e) => note(`dblclick ${xy(e)}`),
  contextmenu: (e) => note(`contextmenu ${xy(e)} ${where(e)}`),
  wheel: (e) => { if (every('wheel', 60)) note(`wheel dx${e.deltaX.toFixed(1)} dy${e.deltaY.toFixed(1)} mode${e.deltaMode} ${mods(e)} ${xy(e)}`); },
  gesturestart: (e) => note(`gstart s${(e.scale ?? 1).toFixed(3)} r${(e.rotation ?? 0).toFixed(1)}`),
  gesturechange: (e) => { if (every('gchange', 80)) note(`gchange s${(e.scale ?? 1).toFixed(3)} r${(e.rotation ?? 0).toFixed(1)}`); },
  gestureend: (e) => note(`gend s${(e.scale ?? 1).toFixed(3)} r${(e.rotation ?? 0).toFixed(1)}`),
  touchstart: (e) => note(`tstart n${e.touches.length} type${[...e.changedTouches].map((t) => t.touchType || '?').join('/')}`),
  touchend: (e) => note(`tend n${e.touches.length}`),
  keydown: (e) => note(`kdown key=${JSON.stringify(e.key)} code=${e.code} ${mods(e)}${e.repeat ? ' repeat' : ''} ${where(e)}`),
  keyup: (e) => note(`kup key=${JSON.stringify(e.key)} code=${e.code}`),
  beforeinput: (e) => note(`binput ${e.inputType} ${JSON.stringify(e.data)} ${where(e)}`),
  focusin: (e) => note(`focus ${where(e)}`),
};

export const recording = () => on;

/** Starts or stops the recorder. Starting clears the last log. */
export function toggleInputLog() {
  on = !on;
  if (on) {
    lines = []; t0 = performance.now(); last.clear();
    const mm = (q) => (matchMedia(q).matches ? 'y' : 'n');
    note(`start ${navigator.userAgent}`);
    note(`media hover:${mm('(hover: hover)')} anyHover:${mm('(any-hover: hover)')} coarse:${mm('(pointer: coarse)')} anyFine:${mm('(any-pointer: fine)')} touchPoints:${navigator.maxTouchPoints} screen:${screen.width}x${screen.height}`);
    for (const [k, f] of Object.entries(handlers)) addEventListener(k, f, { capture: true, passive: true });
    badge = document.createElement('div'); badge.textContent = '● Recording input (Help menu to stop)';
    Object.assign(badge.style, { position: 'fixed', left: '50%', top: '4px', transform: 'translateX(-50%)', zIndex: 99999, background: '#c62828', color: '#fff', font: '12px sans-serif', padding: '3px 10px', borderRadius: '10px', pointerEvents: 'none' });
    document.body.appendChild(badge);
  } else {
    on = true; note('stop'); on = false; for (const [k, f] of Object.entries(handlers)) removeEventListener(k, f, { capture: true });
    clearTimeout(saveTimer); save(); badge?.remove(); badge = null;
  }
  return on;
}
