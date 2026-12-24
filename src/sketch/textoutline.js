// Text as closed outlines, so sketch text can be extruded or cut like any other closed shape. There is no font file to
// read curves from in a browser, so the text is drawn large on a hidden canvas and the edge of the ink is traced. The
// outlines are stored in the sketch, so the shape does not change later on a device with different fonts.
const PX = 160; // pixels per text height: fine enough that a small letter still looks smooth

/** Boundary loops of a bitmap, ink(x, y) -> bool, as [[x, y], ...] in pixel corners, with the ink on the left of the direction of travel. */
export function traceBitmap(ink, w, h) {
  const at = (x, y) => x >= 0 && y >= 0 && x < w && y < h && ink(x, y); const out = new Map(); const key = (x, y) => x + y * (w + 2);
  const edge = (ax, ay, bx, by) => { const k = key(ax, ay); if (!out.has(k)) out.set(k, []); out.get(k).push([bx, by]); };
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { if (!at(x, y)) continue; if (!at(x, y - 1)) edge(x, y, x + 1, y); if (!at(x + 1, y)) edge(x + 1, y, x + 1, y + 1); if (!at(x, y + 1)) edge(x + 1, y + 1, x, y + 1); if (!at(x - 1, y)) edge(x, y + 1, x, y); }
  const loops = [];
  for (const start of [...out.keys()]) {
    while (out.get(start)?.length) {
      const sx = start % (w + 2), sy = Math.floor(start / (w + 2)); const loop = [[sx, sy]]; let [cx, cy] = [sx, sy]; let dx = 0, dy = 0; let guard = 0;
      do {
        const list = out.get(key(cx, cy)); if (!list?.length) break; let pick = 0; if (list.length > 1) { const score = (n) => { const ex = n[0] - cx, ey = n[1] - cy; return dx * ey - dy * ex; }; list.forEach((n, i) => { if (score(n) > score(list[pick])) pick = i; }); } // two loops touch at a corner: keep them apart
        const [n] = list.splice(pick, 1); dx = n[0] - cx; dy = n[1] - cy; cx = n[0]; cy = n[1]; if (cx !== sx || cy !== sy) loop.push([cx, cy]);
      } while ((cx !== sx || cy !== sy) && guard++ < 1e7);
      if (loop.length >= 4) loops.push(loop);
    }
  }
  return loops;
}

/** Fewer points on a closed loop, staying within tol. */
export function simplifyLoop(loop, tol) {
  const n = loop.length; if (n < 4) return loop.slice(); let far = 0, best = -1; for (let i = 1; i < n; i++) { const d = Math.hypot(loop[i][0] - loop[0][0], loop[i][1] - loop[0][1]); if (d > best) { best = d; far = i; } }
  const keep = new Uint8Array(n); keep[0] = keep[far] = 1; const stack = [[0, far], [far, n]];
  while (stack.length) { const [a, b] = stack.pop(); if (b - a < 2) continue; const P = loop[a], Q = loop[b % n]; const dx = Q[0] - P[0], dy = Q[1] - P[1], L = Math.hypot(dx, dy) || 1; let m = -1, md = tol; for (let i = a + 1; i < b; i++) { const d = Math.abs((loop[i][0] - P[0]) * dy - (loop[i][1] - P[1]) * dx) / L; if (d > md) { md = d; m = i; } } if (m >= 0) { keep[m] = 1; stack.push([a, m], [m, b]); } }
  return loop.filter((_, i) => keep[i]);
}

/** Outlines of the text with its start at (0, 0) on the first baseline, in sketch units. Empty where there is no canvas. */
export function textLoops(text, h, o = {}) {
  if (typeof document === 'undefined' || !text?.trim()) return [];
  const lines = String(text).split('\n'); const font = `${o.italic ? 'italic ' : ''}${o.bold ? 'bold ' : ''}${PX}px Century Gothic, Arial`; const c = document.createElement('canvas'); const m = c.getContext('2d', { willReadFrequently: true }); m.font = font;
  const pad = Math.ceil(PX * 0.4); const width = Math.ceil(Math.max(...lines.map((l) => m.measureText(l).width)) + pad * 2); const height = Math.ceil(lines.length * PX * 1.2 + pad * 2); const limit = 8000; const shrink = Math.min(1, limit / width, limit / height); // a very long text is traced more coarsely rather than not at all
  c.width = Math.ceil(width * shrink); c.height = Math.ceil(height * shrink); const g = c.getContext('2d', { willReadFrequently: true }); g.scale(shrink, shrink); g.font = font; g.fillStyle = '#000'; g.textBaseline = 'alphabetic'; const base = pad + PX; lines.forEach((l, i) => g.fillText(l, pad, base + i * PX * 1.2));
  const { data, width: W, height: H } = g.getImageData(0, 0, c.width, c.height); const k = (h / PX) / shrink;
  return traceBitmap((x, y) => data[(x + y * W) * 4 + 3] >= 128, W, H).map((l) => simplifyLoop(l, 0.8)).filter((l) => l.length >= 3).map((l) => l.map(([x, y]) => [(x - pad * shrink) * k, (base * shrink - y) * k]));
}
