// While the view turns, a heavy model can be drawn with fewer triangles (performance plan 4.5.1). No second mesh is made:
// a shorter index into the same corners, normals and colours, where all corners of a face inside one small cell of space
// become one of them. Used only while a turn is really slow (Turning, below), and only while it goes on.
import * as THREE from 'three';

export const LEAST = 30000; // triangles: a body with fewer is drawn as it is

/** A shorter index for a display geometry (position, faceId), its cells `cell` wide; null when it would not save half. */
export function coarseIndex(pos, faceId, index, cell) {
  const nT = (index ? index.length : pos.length / 3) / 3, nV = pos.length / 3; const at = index ? (i) => index[i] : (i) => i;
  let x0 = Infinity, y0 = Infinity, z0 = Infinity, x1 = -Infinity, y1 = -Infinity; for (let i = 0; i < pos.length; i += 3) { if (pos[i] < x0) x0 = pos[i]; if (pos[i] > x1) x1 = pos[i]; if (pos[i + 1] < y0) y0 = pos[i + 1]; if (pos[i + 1] > y1) y1 = pos[i + 1]; if (pos[i + 2] < z0) z0 = pos[i + 2]; }
  const nx = Math.floor((x1 - x0) / cell) + 2, ny = Math.floor((y1 - y0) / cell) + 2; const cellOf = (i) => Math.floor((pos[3 * i] - x0) / cell) + nx * (Math.floor((pos[3 * i + 1] - y0) / cell) + ny * Math.floor((pos[3 * i + 2] - z0) / cell));
  /* each cell's own point: a corner where several faces meet if there is one, so faces beside each other move to the same place and no gap opens between them */
  const spots = new Map(), cells = new Float64Array(nV); for (let i = 0; i < nV; i++) { const c = (cells[i] = cellOf(i)); let s = spots.get(c); if (!s) { spots.set(c, { i, f: faceId[i], many: false }); continue; } if (!s.many && faceId[i] !== s.f && pos[3 * i] === pos[3 * s.i] && pos[3 * i + 1] === pos[3 * s.i + 1] && pos[3 * i + 2] === pos[3 * s.i + 2]) s.many = true; else if (!s.many && faceId[i] !== s.f && !s.other) s.other = i; }
  for (const s of spots.values()) if (!s.many && s.other != null) s.i = s.other;
  /* and each face's corner nearest to it */
  const faces = new Map(); const pick = new Uint32Array(nV);
  const far = (i, j) => (pos[3 * i] - pos[3 * j]) ** 2 + (pos[3 * i + 1] - pos[3 * j + 1]) ** 2 + (pos[3 * i + 2] - pos[3 * j + 2]) ** 2;
  for (let i = 0; i < nV; i++) { let m = faces.get(faceId[i]); if (!m) faces.set(faceId[i], (m = new Map())); const q = m.get(cells[i]); if (q === undefined || far(i, spots.get(cells[i]).i) < far(q, spots.get(cells[i]).i)) m.set(cells[i], i); }
  for (let i = 0; i < nV; i++) pick[i] = faces.get(faceId[i]).get(cells[i]);
  const out = new Uint32Array(nT * 3); let n = 0; for (let t = 0; t < nT; t++) { const a = pick[at(3 * t)], b = pick[at(3 * t + 1)], c = pick[at(3 * t + 2)]; if (a === b || b === c || a === c) continue; out[n++] = a; out[n++] = b; out[n++] = c; }
  return n > 0 && n <= (nT * 3) / 2 ? out.slice(0, n) : null;
}

/** The geometry drawn while turning: the same attributes (nothing copied) with the shorter index. Kept with the geometry; null when there is nothing to gain. */
const MADE = new WeakMap();
export function coarseGeometry(geo) {
  if (MADE.has(geo)) return MADE.get(geo); let C = null; const n = (geo.index ? geo.index.count : geo.attributes.position.count) / 3;
  if (n >= LEAST) { if (!geo.boundingSphere) geo.computeBoundingSphere(); let index = null; for (const k of [90, 60, 40]) { /* the finest that saves two thirds */ index = coarseIndex(geo.attributes.position.array, geo.attributes.faceId.array, geo.index?.array || null, Math.max(1e-4, geo.boundingSphere.radius / k)) || index; if (index && index.length <= n) break; } if (index) { C = new THREE.BufferGeometry(); for (const [k, a] of Object.entries(geo.attributes)) C.setAttribute(k, a); C.setIndex(new THREE.BufferAttribute(index, 1)); C.boundingSphere = geo.boundingSphere; C.boundingBox = geo.boundingBox; } }
  MADE.set(geo, C); return C;
}

/** Decides, from the time between frames while the view is moved, whether to draw coarser. Slow: the middle of the last frames above 24 ms (under 40 a second). If coarser does not help by a sixth (the time goes elsewhere), it is not used again for this model. */
export class Turning {
  /** What was measured since the last reset, for the agent's set_view with turn. */
  get state() { return { coarser: this.on, no_gain: this.off }; }
  constructor(say = null) { this.say = say; this.reset(); }
  reset() { this.last = -1e9; this.gaps = []; this.on = false; this.off = false; this.full = null; this.told = false; }
  /** A frame drawn while the camera moves, at `now` ms; returns whether to draw it coarser. */
  frame(now) {
    const gap = now - this.last; this.last = now; if (gap > 150) { this.gaps = []; return false; } /* a new turn: its first frame is drawn in full */
    this.gaps.push(gap); if (this.gaps.length < 8) return this.on; const mid = [...this.gaps].sort((a, b) => a - b)[4];
    if (!this.on) { if (!this.told) { this.told = true; this.say?.(`turning the view: ${mid.toFixed(0)} ms a frame`); } if (!this.off && mid > 24) { this.on = true; this.full = mid; } }
    else if (this.full != null) { const better = mid < this.full * (5 / 6); this.say?.(`turning the view: ${this.full.toFixed(0)} ms a frame, ${mid.toFixed(0)} ms drawn coarser${better ? '' : ': no gain, drawn in full again'}`); this.full = null; if (!better) { this.on = false; this.off = true; } }
    this.gaps = []; return this.on;
  }
}
