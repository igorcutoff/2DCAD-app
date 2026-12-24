// A browser on a Mac does not say whether a wheel event came from a mouse or a trackpad, and what a mouse sends varies
// with the browser and the mouse. So this works from what both tend to do, and remembers what it last learned:
//   trackpad: Ctrl (a pinch) or sideways movement during a swipe, and a swipe is a long stream that starts with small steps
//   mouse:    no sideways movement, steps that are multiples of 120 or a little over a whole number (4.000244), lone clicks of the wheel
const GAP_MS = 200; // a longer pause starts a new gesture

export class WheelSense {
  constructor() { this.dev = null; this.t = -1e9; this.count = 0; this.sideways = false; this.guess = 'mouse'; }
  /** Something else showed which device is in use, such as a Force Touch press or a middle button press. */
  note(dev) { this.dev = dev; this.count = 0; }
  /** Returns 'pad' or 'mouse' for one wheel event. */
  feed(e, now) {
    const dy = Math.abs(e.deltaY);
    if (now - this.t > GAP_MS) {
      if (this.count > 0 && this.count <= 2 && !this.sideways) this.dev = 'mouse'; // one or two lone steps: the clicks of a wheel, not a swipe
      this.count = 0; this.sideways = false; this.guess = dy <= 3 ? 'pad' : 'mouse';
    }
    this.t = now; this.count++;
    if (e.ctrlKey || e.deltaX !== 0) { this.sideways = true; this.dev = 'pad'; return 'pad'; }
    const whole = Math.abs(e.wheelDeltaY || 0); const off = Math.abs(dy - Math.round(dy));
    if (e.deltaMode !== 0 || (off > 1e-4 && off < 0.01) || (this.count === 1 && whole > 0 && whole % 120 === 0)) { this.dev = 'mouse'; return 'mouse'; }
    return this.dev || this.guess;
  }
}
