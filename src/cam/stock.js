// CAM stock: the block or sheet the part is cut from, the machine's axes and the work zero (X0 Y0 Z0).
// Pure maths on plain arrays, no three.js, so it can be tested headless.
// Machine coordinates: x and y across the table, z up out of the material (the machining direction).
// A box is { x0, x1, y0, y1, z0, z1 } in those coordinates; "front" is low y, "left" is low x.

export const MATERIALS = {
  Aluminium: '#aeb4bd', Steel: '#7f8792', 'Stainless steel': '#9ea4ab', Brass: '#c9a648', Copper: '#c07a4a',
  Plastic: '#e4e0d2', Acrylic: '#bcd9ea', Hardwood: '#9c6a3c', Softwood: '#d6b077', Plywood: '#cfab76', MDF: '#a68a67', Foam: '#e8e2b0', Other: '#b4b4b4',
};
/**
 * Starting cutting data for a carbide end mill in each material: vc surface speed (m/min), chip load per tooth as a fraction of the
 * diameter (k, kept between 0.005 and 0.15 mm), depth per pass as a fraction of the diameter (ap), ramp angle (deg), plunge feed as a
 * fraction of the XY feed (plunge). Conservative values for a small router or mill: a start, to be checked on the machine.
 */
export const CUTTING = {
  Aluminium: { vc: 200, k: 0.008, ap: 0.25, ramp: 3, plunge: 0.3 }, Steel: { vc: 100, k: 0.006, ap: 0.15, ramp: 2, plunge: 0.25 },
  'Stainless steel': { vc: 60, k: 0.005, ap: 0.1, ramp: 2, plunge: 0.2 }, Brass: { vc: 150, k: 0.008, ap: 0.3, ramp: 3, plunge: 0.3 }, Copper: { vc: 120, k: 0.007, ap: 0.25, ramp: 3, plunge: 0.3 },
  Plastic: { vc: 300, k: 0.02, ap: 0.5, ramp: 10, plunge: 0.3 }, Acrylic: { vc: 250, k: 0.015, ap: 0.5, ramp: 10, plunge: 0.3 },
  Hardwood: { vc: 400, k: 0.025, ap: 0.5, ramp: 15, plunge: 0.3 }, Softwood: { vc: 500, k: 0.03, ap: 1, ramp: 20, plunge: 0.3 }, Plywood: { vc: 450, k: 0.025, ap: 0.5, ramp: 15, plunge: 0.3 },
  MDF: { vc: 450, k: 0.03, ap: 0.75, ramp: 15, plunge: 0.3 }, Foam: { vc: 600, k: 0.05, ap: 2, ramp: 30, plunge: 0.6 },
};
/** Tool values outside the machine's limits, as messages (the program is still written; the person decides). */
export function limitProblems(tools, machine = {}) {
  const M = { ...MACHINE_DEFAULTS, ...machine }; const out = [];
  for (const t of tools) {
    if (M.maxRpm > 0 && t.s > M.maxRpm) out.push(`${t.name}: ${t.s} rpm is above the machine's top speed of ${M.maxRpm} rpm`);
    if (M.minRpm > 0 && t.s > 0 && t.s < M.minRpm) out.push(`${t.name}: ${t.s} rpm is below the machine's lowest speed of ${M.minRpm} rpm`);
    for (const [k, n] of [['fxy', 'XY'], ['fz', 'Z']]) if (M.maxFeed > 0 && t[k] > M.maxFeed) out.push(`${t.name}: feed ${n} ${t[k]} mm/min is above the machine's top feed of ${M.maxFeed} mm/min`);
  }
  return out;
}
export const MACHINE_DEFAULTS = { maxRpm: 24000, minRpm: 0, maxFeed: 5000 };
/**
 * Suggested values for a tool in a material, inside the machine's limits: spindle speed from the surface speed (capped at the machine's
 * top speed, so the feed drops with it and the chip load stays), XY feed = rpm × flutes × chip load (capped at the machine's top feed),
 * plunge feed, depth per pass and ramp. null for a material with no data ("Other").
 */
export function suggestFeeds(material, tool, machine = {}) {
  const c = CUTTING[material]; const d = +tool?.d; if (!c || !(d > 0)) return null; const M = { ...MACHINE_DEFAULTS, ...machine }; const flutes = Math.max(1, Math.round(tool.flutes || 2));
  const ideal = (c.vc * 1000) / (Math.PI * d); let rpm = Math.min(ideal, M.maxRpm > 0 ? M.maxRpm : ideal); if (M.minRpm > 0 && !(M.maxRpm > 0 && M.minRpm > M.maxRpm)) rpm = Math.max(rpm, M.minRpm); // a lowest speed above the top speed is ignored
  const chip = Math.min(0.15, Math.max(0.005, c.k * d)); const full = rpm * flutes * chip; let fxy = full; if (M.maxFeed > 0) fxy = Math.min(fxy, M.maxFeed);
  const r = (v, step) => Math.max(step, Math.round(v / step) * step);
  return { s: r(rpm, 100), fxy: r(fxy, 10), fz: r(Math.min(fxy * c.plunge, M.maxFeed > 0 ? M.maxFeed : Infinity), 10), zPass: +r(c.ap * d, 0.05).toFixed(2), ramp: c.ramp, chip: +chip.toFixed(3), flutes, idealRpm: Math.round(ideal), capped: ideal > M.maxRpm && M.maxRpm > 0, feedCapped: fxy < full - 1e-9, fullFeed: Math.round(full) };
}
export const UP_DIRECTIONS = { '+Z': [0, 0, 1], '-Z': [0, 0, -1], '+Y': [0, 1, 0], '-Y': [0, -1, 0], '+X': [1, 0, 0], '-X': [-1, 0, 0] };
/** Work zero choices on the stock, as [fraction of x, fraction of y]. */
export const ZERO_POINTS = {
  'Front left': [0, 0], 'Front centre': [0.5, 0], 'Front right': [1, 0],
  'Centre left': [0, 0.5], 'Centre': [0.5, 0.5], 'Centre right': [1, 0.5],
  'Back left': [0, 1], 'Back centre': [0.5, 1], 'Back right': [1, 1],
};
export const DEFAULT_STOCK = {
  type: 'Block', material: 'Aluminium', up: '+Z', size: 'Offsets around the part',
  xp: 2, xn: 2, yp: 2, yn: 2, top: 1, bottom: 0, // offsets, mm
  lx: 100, ly: 100, lz: 20, // fixed size, mm (placed centred on the part, its top `top` above the part)
  sheetT: 10, // sheet thickness when there is no solid body
  zero: 'Front left', level: 'Top', face: true,
};

const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const unit = (a) => { const l = Math.hypot(...a) || 1; return a.map((v) => v / l); };

/**
 * Machine X and Y for a machining direction n: X is the world axis that lies flattest across the table (X first, then Z),
 * and Y = n x X, so looking down the machine X runs right and Y away from the front, as on a real machine.
 */
export function machineAxes(n) {
  n = unit(n); const cands = [[1, 0, 0], [0, 0, 1], [0, 1, 0]]; let x = cands.find((c) => Math.abs(dot(c, n)) < 1e-6);
  if (!x) { const c = cands.slice().sort((a, b) => Math.abs(dot(a, n)) - Math.abs(dot(b, n)))[0]; x = unit(c.map((v, i) => v - dot(c, n) * n[i])); }
  return { x, y: cross(n, x), n };
}
/** Bounding box of world points (flat array x,y,z,...) in machine coordinates. */
export function boxOf(flat, axes) {
  const b = { x0: Infinity, x1: -Infinity, y0: Infinity, y1: -Infinity, z0: Infinity, z1: -Infinity };
  for (let i = 0; i + 2 < flat.length; i += 3) {
    const p = [flat[i], flat[i + 1], flat[i + 2]]; const x = dot(p, axes.x), y = dot(p, axes.y), z = dot(p, axes.n);
    if (x < b.x0) b.x0 = x; if (x > b.x1) b.x1 = x; if (y < b.y0) b.y0 = y; if (y > b.y1) b.y1 = y; if (z < b.z0) b.z0 = z; if (z > b.z1) b.z1 = z;
  }
  return b.x0 <= b.x1 ? b : null;
}
/** The world axis direction in which a box of world points is thinnest, pointing up: the usual way a plate lies on the table. */
export function thinnestUp(flat) {
  let best = '+Z', bl = Infinity;
  for (const [k, v] of [['+Z', [0, 0, 1]], ['+Y', [0, 1, 0]], ['+X', [1, 0, 0]]]) { let lo = Infinity, hi = -Infinity; for (let i = 0; i + 2 < flat.length; i += 3) { const d = flat[i] * v[0] + flat[i + 1] * v[1] + flat[i + 2] * v[2]; lo = Math.min(lo, d); hi = Math.max(hi, d); } if (hi - lo < bl - 1e-9) { bl = hi - lo; best = k; } }
  return best;
}
/** The stock box in machine coordinates around the part box. A sheet is the part's own outline and thickness. */
export function stockBox(part, s) {
  if (!part) return null;
  if (s.type !== 'Block') return { ...part };
  if (s.size === 'Fixed size') { const cx = (part.x0 + part.x1) / 2, cy = (part.y0 + part.y1) / 2, z1 = part.z1 + (s.top || 0); return { x0: cx - s.lx / 2, x1: cx + s.lx / 2, y0: cy - s.ly / 2, y1: cy + s.ly / 2, z0: z1 - s.lz, z1 }; }
  return { x0: part.x0 - (s.xn || 0), x1: part.x1 + (s.xp || 0), y0: part.y0 - (s.yn || 0), y1: part.y1 + (s.yp || 0), z0: part.z0 - (s.bottom || 0), z1: part.z1 + (s.top || 0) };
}
/** Why a stock box cannot hold the part, or null. */
export function stockProblem(part, box) {
  if (!part || !box) return 'There is no part to size the stock on: make a solid body or a sketch first';
  const t = 1e-6; if (box.x0 > part.x0 + t || box.x1 < part.x1 - t || box.y0 > part.y0 + t || box.y1 < part.y1 - t || box.z0 > part.z0 + t || box.z1 < part.z1 - t) return 'The block is smaller than the part: make it bigger or move it';
  return null;
}
/** The work zero in machine coordinates: a point on the stock's top or bottom face, or the part origin on that level. */
export function zeroOf(box, s, originXY = [0, 0]) {
  const z = s.level === 'Bottom' ? box.z0 : box.z1;
  if (s.zero === 'Part origin') return [originXY[0], originXY[1], z];
  const f = ZERO_POINTS[s.zero] || ZERO_POINTS['Front left']; return [box.x0 + (box.x1 - box.x0) * f[0], box.y0 + (box.y1 - box.y0) * f[1], z];
}
/** The facing outline: the stock top grown so the tool clears its edges, in work coordinates (zero subtracted). */
export function faceLoop(box, zero, toolD) {
  const g = toolD / 2 + 1; const x0 = box.x0 - zero[0] - g, x1 = box.x1 - zero[0] + g, y0 = box.y0 - zero[1] - g, y1 = box.y1 - zero[1] + g;
  return [[x0, y0], [x1, y0], [x1, y1], [x0, y1]];
}
export const fmtBox = (b) => `${(b.x1 - b.x0).toFixed(1)} x ${(b.y1 - b.y0).toFixed(1)} x ${(b.z1 - b.z0).toFixed(1)} mm`;
