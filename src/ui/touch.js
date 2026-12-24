// Touch and Apple Pencil input for the graphics area (iPadOS, touch-screen Windows, Mac with tablets).
// Pointer events are translated into the mouse events the viewport already understands, so every tool, handle
// and PropertyManager selection works the same with a finger, a pen or a mouse.
//
//   Finger                          Apple Pencil / pen
//   tap ............ select (adds)  tap ............ select (adds) / place point
//   drag ........... rotate view    drag ........... drag (draw, move sketch geometry, box select)
//   drag on handle . drag handle    hover .......... highlight (Pencil hover)
//                                   hold still ..... right-click menu (not while a drawing tool is active)
//   2-finger drag .. pan            double-tap ..... double-click
//   pinch .......... zoom           2 fingers while drawing pan / zoom as usual
//   long-press ..... right-click menu
//   double-tap ..... double-click (end a line chain, edit a dimension)
//   in a sketch tool, a 1-finger drag draws like the Pencil
const MOVE = 8, LONG = 550, DTAP = 320;

export function installTouch(app, el) {
  el.style.touchAction = 'none'; el.style.webkitUserSelect = 'none'; el.style.webkitTouchCallout = 'none';
  const pts = new Map(); // pointerId -> {x, y, sx, sy, type}
  let one = null;        // single-finger / pen state
  let two = null;        // two-finger gesture state
  let lastTap = null;
  const canLongPress = (x, y) => !app.tool || !!app.tool.allowLongPress?.(x, y); // while drawing a press places points, but a tool may offer a menu on what is under it
  const rect = () => el.getBoundingClientRect();
  const local = (e) => { const r = rect(); return [e.clientX - r.left, e.clientY - r.top]; };
  const fire = (type, x, y, o = {}) => { const r = rect(); const ev = new MouseEvent(type, { clientX: x + r.left, clientY: y + r.top, button: o.button ?? 0, buttons: o.buttons ?? (type === 'mouseup' ? 0 : 1), ctrlKey: !!o.ctrl, shiftKey: !!o.shift, detail: o.detail ?? 1, bubbles: true, cancelable: true, view: window }); ev._synthetic = true; el.dispatchEvent(ev); };
  const setScale = (type) => { app.vp.tolScale = type === 'touch' ? 2.4 : type === 'pen' ? 1.4 : 1; app.lastPointer = type; };

  let lastHover = 0;
  // --- Pencil hover (iPad Pro / M2+): pointermove without contact behaves as mouse hover
  el.addEventListener('pointermove', (e) => { if (e.pointerType === 'pen' && !pts.has(e.pointerId)) { setScale('pen'); const now = performance.now(); if (now - lastHover < 50) return; lastHover = now; const [x, y] = local(e); fire('mousemove', x, y, { buttons: 0 }); } }); // hover arrives very fast and each one looks for what is under the tip, so taps had to queue behind them

  el.addEventListener('pointerdown', (e) => {
    if (e.pointerType === 'mouse') { setScale('mouse'); return; } // the mouse keeps its own handlers
    e.preventDefault(); setScale(e.pointerType); try { el.setPointerCapture(e.pointerId); } catch { /* ignore */ }
    const [x, y] = local(e); pts.set(e.pointerId, { x, y, sx: x, sy: y, type: e.pointerType });
    const fingers = [...pts.values()].filter((p) => p.type === 'touch');
    if (fingers.length === 2) { // second finger: leave single-finger mode and pan / zoom
      if (one) { clearTimeout(one.timer); if (one.down) fire('mouseup', one.x, one.y, { button: one.button }); one = null; }
      const [a, b] = fingers; two = { mx: (a.x + b.x) / 2, my: (a.y + b.y) / 2, d: Math.hypot(a.x - b.x, a.y - b.y) || 1, ang: Math.atan2(b.y - a.y, b.x - a.x), turn: 0, rolling: false }; return;
    }
    if (pts.size > 1 || two) return;
    one = { id: e.pointerId, type: e.pointerType, x, y, sx: x, sy: y, down: false, button: 0, moved: false };
    if (e.pointerType === 'pen') { fire('mousemove', x, y, { buttons: 0 }); fire('mousedown', x, y, { ctrl: !app.tool && !!(app.touchHitsSomething && app.touchHitsSomething(x, y)) }); one.down = true; one.lp = canLongPress(x, y); if (one.lp) one.timer = setTimeout(() => { if (one && !one.moved && one.type === 'pen') { one.longPressed = true; app.cancelPress && app.cancelPress(); one.down = false; fire('mousedown', one.sx, one.sy, { button: 2, buttons: 2 }); fire('mouseup', one.sx, one.sy, { button: 2 }); } }, LONG); return; } // Pencil = precise left button; holding it still is a right-click, as with a finger
    one.grab = app.touchGrab ? app.touchGrab(x, y) : false; // finger on a handle / sketch geometry / inside a sketch tool → drag it
    fire('mousemove', x, y, { buttons: 0 }); // hover first so tools see the snap target
    if (canLongPress(x, y)) one.timer = setTimeout(() => { if (one && !one.moved && !one.down) { one.longPressed = true; fire('mousedown', one.x, one.y, { button: 2, buttons: 2 }); fire('mouseup', one.x, one.y, { button: 2 }); } }, LONG);
  }, { passive: false });

  el.addEventListener('pointermove', (e) => {
    const p = pts.get(e.pointerId); if (!p) return; e.preventDefault(); const [x, y] = local(e); p.x = x; p.y = y;
    if (two) { const f = [...pts.values()].filter((q) => q.type === 'touch'); if (f.length < 2) return; const [a, b] = f; const mx = (a.x + b.x) / 2, my = (a.y + b.y) / 2, d = Math.hypot(a.x - b.x, a.y - b.y) || 1;
      app.vp.pan(mx - two.mx, my - two.my); if (Math.abs(d / two.d - 1) > 0.002) app.vp.zoomAt(mx, my, two.d / d); two.mx = mx; two.my = my; two.d = d;
      { const ang = Math.atan2(b.y - a.y, b.x - a.x); let da = ang - two.ang; if (da > Math.PI) da -= 2 * Math.PI; if (da < -Math.PI) da += 2 * Math.PI; two.ang = ang; two.turn += da; if (!two.rolling && Math.abs(two.turn) > 0.12) two.rolling = true; else if (two.rolling && !app.edit) app.vp.roll(-da); } /* a twist of the two fingers turns the model the same way, once it is clearly a twist (about 7 degrees); not while a sketch is open, where two fingers only zoom and pan */ app.viewChanged && app.viewChanged(); app.redraw(); return; }
    if (!one || one.id !== e.pointerId) return;
    one.x = x; one.y = y; if (one.longPressed) return; // the menu is open: lifting or sliding afterwards does nothing
    if (!one.down && Math.hypot(x - one.sx, y - one.sy) > MOVE) { // start a drag: geometry/handles/tools get a left drag, empty space rotates
      clearTimeout(one.timer); one.moved = true; one.button = one.grab ? 0 : 1; fire('mousedown', one.sx, one.sy, { button: one.button, buttons: one.button === 1 ? 4 : 1 }); one.down = true;
    }
    if (one.type === 'pen' && !one.moved && one.lp) { if (Math.hypot(x - one.sx, y - one.sy) <= MOVE) return; clearTimeout(one.timer); one.moved = true; } // a hand is never quite still: until the Pencil really moves, nothing gets dragged
    if (one.down) fire('mousemove', x, y, { buttons: one.button === 1 ? 4 : 1 });
  }, { passive: false });

  const end = (e) => {
    const p = pts.get(e.pointerId); if (!p) return; e.preventDefault(); pts.delete(e.pointerId);
    if (two) { if (![...pts.values()].some((q) => q.type === 'touch')) two = null; return; }
    if (!one || one.id !== e.pointerId) return; clearTimeout(one.timer); const o = one; one = null; if (o.longPressed || e.type === 'pointercancel') { if (o.down) fire('mouseup', o.x, o.y, { button: o.button }); return; }
    const [x, y] = local(e);
    if (o.down) { fire('mouseup', x, y, { button: o.button }); if (o.type !== 'pen' || o.moved || Math.hypot(x - o.sx, y - o.sy) > MOVE) { lastTap = null; return; } }
    else { // finger tap: a click; selections add up (no Ctrl key on a tablet), a tap on empty space clears
      const additive = o.type === 'touch' && !app.tool && !!(app.touchHitsSomething && app.touchHitsSomething(x, y));
      fire('mousedown', x, y, { ctrl: additive }); fire('mouseup', x, y, { ctrl: additive });
    }
    const now = performance.now();
    if (lastTap && now - lastTap.t < DTAP && Math.hypot(x - lastTap.x, y - lastTap.y) < 24) { const r = rect(); const ev = new MouseEvent('dblclick', { clientX: x + r.left, clientY: y + r.top, bubbles: true, detail: 2 }); ev._synthetic = true; el.dispatchEvent(ev); lastTap = null; }
    else lastTap = { t: now, x, y };
  };
  el.addEventListener('pointerup', end, { passive: false }); el.addEventListener('pointercancel', end, { passive: false });
  // native mouse events a browser derives from touches would double the input
  for (const t of ['mousedown', 'mouseup', 'mousemove', 'dblclick']) window.addEventListener(t, (e) => { if (e.target !== el || e._synthetic || !app.lastPointer || app.lastPointer === 'mouse') return; e.stopImmediatePropagation(); if (t === 'mousedown') e.preventDefault(); /* nor may it move the cursor out of a value box */ }, true); // Safari sends them after every tap, so one tap placed two points; a real mouse or trackpad always announces itself first with a mouse pointer event
  el.addEventListener('pointermove', (e) => { if (e.pointerType === 'mouse' && app.lastPointer !== 'mouse') setScale('mouse'); });
  // Safari page pinch-zoom on the canvas
  el.addEventListener('gesturestart', (e) => e.preventDefault()); el.addEventListener('gesturechange', (e) => e.preventDefault());
}
