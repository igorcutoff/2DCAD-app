// Toolpath generation for 2.5D milling. Pure geometry: no three.js and no DOM, so it can be tested headless.
// All values are millimetres in the job's work plane; Z = 0 is the top of the stock and cutting goes to negative Z.
// An operation's result is a list of moves: { x, y, z, k } where k is
//   'rapid' (G00), 'plunge' (vertical or ramped feed at Fz) or 'cut' (feed at Fxy).
import ClipperLib from '../../vendor/clipper.module.js';

const SCALE = 1000; // Clipper works in integers: 1 micrometre resolution
const toC = (loop) => loop.map((p) => ({ X: Math.round(p[0] * SCALE), Y: Math.round(p[1] * SCALE) }));
const fromC = (path) => path.map((p) => [p.X / SCALE, p.Y / SCALE]);

export const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
export function signedArea(loop) { let s = 0; for (let i = 0; i < loop.length; i++) { const a = loop[i], b = loop[(i + 1) % loop.length]; s += a[0] * b[1] - b[0] * a[1]; } return s / 2; }
export const oriented = (loop, ccw) => ((signedArea(loop) > 0) === ccw ? loop.slice() : loop.slice().reverse());
export function pathLength(path) { let L = 0; for (let i = 1; i < path.length; i++) L += dist(path[i - 1], path[i]); return L; }
/** Open a closed loop's repeated last point, if it has one. */
export function openLoop(pts) { return pts.length > 1 && dist(pts[0], pts[pts.length - 1]) < 1e-6 ? pts.slice(0, -1) : pts.slice(); }

export function pointInLoop(q, loop) { let c = false; for (let i = 0, j = loop.length - 1; i < loop.length; j = i++) { const a = loop[i], b = loop[j]; if ((a[1] > q[1]) !== (b[1] > q[1]) && q[0] < ((b[0] - a[0]) * (q[1] - a[1])) / (b[1] - a[1]) + a[0]) c = !c; } return c; }
const inRegion = (q, rings) => { let n = 0; for (const r of rings) if (pointInLoop(q, r)) n++; return n % 2 === 1; };

/**
 * Which outline a click on a flat face means. A face with recesses in it gives the recess nearest the click for Hole and Pocket;
 * a face walled in from above (a pocket floor) gives its own outline, with any shapes standing on it as islands.
 * risesAbove(loop) says whether the walls on that outline go up from the plane.
 */
export function pickFaceLoop(loops, q, type, risesAbove) {
  const area = (l) => Math.abs(signedArea(l)); const byArea = loops.slice().sort((a, b) => area(b) - area(a)); const around = q ? byArea.filter((l) => pointInLoop(q, l)) : [];
  const outer = around.length ? around[around.length - 1] : byArea[0]; if (type !== 'hole' && type !== 'pocket') return { loop: outer, islands: [] };
  const inside = byArea.filter((l) => l !== outer && area(l) < area(outer) && pointInLoop(l[0], outer));
  if (inside.length && !risesAbove(outer)) { const gap = (l) => (q ? Math.min(...l.map((p) => dist(p, q))) : 0); return { loop: inside.slice().sort((a, b) => gap(a) - gap(b))[0], islands: [] }; }
  return { loop: outer, islands: type === 'pocket' ? inside : [] };
}
/** The outline an edge lies on: the loop passing closest to the clicked point, and the smaller loops inside it. */
export function pickEdgeLoop(loops, q) {
  const segGap = (l) => { let best = Infinity; for (let i = 0; i < l.length; i++) { const a = l[i], b = l[(i + 1) % l.length]; const dx = b[0] - a[0], dy = b[1] - a[1]; const t = Math.max(0, Math.min(1, ((q[0] - a[0]) * dx + (q[1] - a[1]) * dy) / (dx * dx + dy * dy || 1))); best = Math.min(best, Math.hypot(q[0] - a[0] - dx * t, q[1] - a[1] - dy * t)); } return best; };
  const loop = loops.slice().sort((a, b) => segGap(a) - segGap(b))[0]; if (!loop) return null; const area = (l) => Math.abs(signedArea(l));
  return { loop, islands: loops.filter((l) => l !== loop && area(l) < area(loop) && pointInLoop(l[0], loop)) };
}
/** Whether two loops trace one outline, even if they start elsewhere or are sampled differently (a pocket's top and bottom edge). */
export function sameLoop(a, b) { const box = (l) => { const r = [Infinity, Infinity, -Infinity, -Infinity]; for (const p of l) { r[0] = Math.min(r[0], p[0]); r[1] = Math.min(r[1], p[1]); r[2] = Math.max(r[2], p[0]); r[3] = Math.max(r[3], p[1]); } return r; }; const A = box(a), B = box(b); if (A.some((v, i) => Math.abs(v - B[i]) > 0.02)) return false; const x = Math.abs(signedArea(a)), y = Math.abs(signedArea(b)); return Math.abs(x - y) <= 0.01 * Math.max(x, y); }

/** Offset closed loops: delta > 0 grows, delta < 0 shrinks. Outer loops CCW and holes CW give a proper region; corners that open up are rounded. */
export function offsetLoops(loops, delta, arcTol = 0.005) {
  const co = new ClipperLib.ClipperOffset(2, arcTol * SCALE); const clean = loops.map((l) => ClipperLib.Clipper.CleanPolygon(toC(l), 2)).filter((l) => l.length > 2);
  co.AddPaths(clean, ClipperLib.JoinType.jtRound, ClipperLib.EndType.etClosedPolygon);
  const out = new ClipperLib.Paths(); co.Execute(out, delta * SCALE);
  return out.map(fromC).filter((l) => Math.abs(signedArea(l)) > 1e-6);
}

// ---------------- moves ----------------
class Moves {
  constructor(z0 = 0) { this.m = []; this.z0 = z0; }
  add(x, y, z, k) { const l = this.m[this.m.length - 1]; if (l && Math.abs(l.x - x) < 1e-7 && Math.abs(l.y - y) < 1e-7 && Math.abs(l.z - z) < 1e-7) return; this.m.push({ x, y, z, k }); }
  get last() { return this.m[this.m.length - 1]; }
}
const depthsOf = (top, bottom, step) => { const out = []; const n = Math.max(1, Math.ceil((top - bottom) / step - 1e-6)); for (let i = 1; i <= n; i++) out.push(i === n ? bottom : top - i * step); return out; };
const rampLength = (step, deg) => { const a = Math.max(1, Math.min(89.9, deg ?? 25)); return step / Math.tan((a * Math.PI) / 180); };

/** Rotate a closed loop to start at the middle of its longest straight stretch, away from a corner. */
export function startAtLongest(loop) {
  let best = 0, bl = -1; for (let i = 0; i < loop.length; i++) { const l = dist(loop[i], loop[(i + 1) % loop.length]); if (l > bl) { bl = l; best = i; } }
  const a = loop[best], b = loop[(best + 1) % loop.length]; const mid = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
  const out = [mid]; for (let i = 1; i <= loop.length; i++) out.push(loop[(best + i) % loop.length]); out.push(mid); return out;
}

/** Walk a closed path (first point = last point) at a depth, ramping down from zFrom over `ramp` mm and lifting over tabs. */
function lap(M, path, zFrom, zTo, ramp, tabs, zTab) {
  const total = pathLength(path); const r = Math.min(ramp, total); const zAt = (s) => { const base = r > 0 && s < r ? zFrom + ((zTo - zFrom) * s) / r : zTo; return base; };
  const inTab = (s) => tabs.some(([a, b]) => s > a + 1e-6 && s < b - 1e-6);
  const stops = new Set([r]); for (const [a, b] of tabs) { stops.add(a); stops.add(b); }
  const breaks = [...stops].filter((s) => s > 1e-6 && s < total - 1e-6).sort((a, b) => a - b);
  let s = 0, bi = 0;
  const emit = (q, s1) => {
    const mid = (s + s1) / 2; const lifted = inTab(mid) && zAt(mid) < zTab; const z1 = lifted ? zTab : zAt(s1); const l = M.last;
    if (lifted && l.z < zTab - 1e-6) M.add(l.x, l.y, zTab, 'plunge');
    if (!lifted && l.z > zAt(s) + 1e-6 && s > 0) M.add(l.x, l.y, zAt(s), 'plunge');
    M.add(q[0], q[1], z1, z1 < l.z - 1e-7 && !lifted ? 'plunge' : 'cut'); s = s1;
  };
  for (let i = 1; i < path.length; i++) {
    const a = path[i - 1], b = path[i], L = dist(a, b); if (L < 1e-9) continue; const s0 = s, s1 = s0 + L;
    while (bi < breaks.length && breaks[bi] <= s0 + 1e-9) bi++;
    while (bi < breaks.length && breaks[bi] < s1 - 1e-9) { const t = (breaks[bi] - s0) / L; emit([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t], breaks[bi]); bi++; }
    emit(b, s1);
  }
}
/** The stretch of a closed path up to arc length L, used to finish off the ramp of the last pass. */
function pathHead(path, L) { const out = [path[0]]; let s = 0; for (let i = 1; i < path.length; i++) { const l = dist(path[i - 1], path[i]); if (s + l >= L) { const t = (L - s) / (l || 1); out.push([path[i - 1][0] + (path[i][0] - path[i - 1][0]) * t, path[i - 1][1] + (path[i][1] - path[i - 1][1]) * t]); return out; } out.push(path[i]); s += l; } return out; }

function tabIntervals(path, tabs, toolD) {
  if (!tabs || !tabs.count || !tabs.width || !tabs.height) return [];
  const total = pathLength(path), w = tabs.width + toolD; if (w * tabs.count >= total) return []; const out = [];
  for (let i = 0; i < tabs.count; i++) { const c = (total * (i + 0.5)) / tabs.count; out.push([c - w / 2, c + w / 2]); }
  return out;
}

const approach = (M, q, job, top) => { M.add(q[0], q[1], job.clearance, 'rapid'); M.add(q[0], q[1], top + (job.safe ?? 0.5), 'rapid'); M.add(q[0], q[1], top, 'plunge'); };
const retract = (M, job) => { const l = M.last; if (l) M.add(l.x, l.y, job.clearance, 'rapid'); };

/** One closed path, cut in depth steps with a ramp on every step. */
function contour(M, path, tool, job, top, bottom, tabs, zTab) {
  const step = tool.zPass; const ramp = rampLength(step, tool.ramp); approach(M, path[0], job, top); let z = top;
  for (const d of depthsOf(top, bottom, step)) { const r = rampLength(z - d, tool.ramp); lap(M, path, z, d, r, tabs, zTab); z = d; }
  lap(M, pathHead(path, Math.min(ramp, pathLength(path))), z, z, 0, tabs, zTab); // the last ramp left a wedge: go over it once at full depth
  retract(M, job);
}

// ---------------- pockets ----------------
/** Spans of a horizontal line inside a region given by rings (even-odd). */
function scanSpans(y, rings) {
  const xs = []; for (const r of rings) for (let i = 0; i < r.length; i++) { const a = r[i], b = r[(i + 1) % r.length]; if ((a[1] > y) !== (b[1] > y)) xs.push(a[0] + ((y - a[1]) * (b[0] - a[0])) / (b[1] - a[1])); }
  xs.sort((a, b) => a - b); const out = []; for (let i = 0; i + 1 < xs.length; i += 2) if (xs[i + 1] - xs[i] > 1e-6) out.push([xs[i], xs[i + 1]]); return out;
}
function segCrossesRings(a, b, rings) {
  const cross = (p, q, r) => (q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0]);
  for (const R of rings) for (let i = 0; i < R.length; i++) { const c = R[i], d = R[(i + 1) % R.length]; const d1 = cross(a, b, c), d2 = cross(a, b, d), d3 = cross(c, d, a), d4 = cross(c, d, b); if (d1 * d2 < -1e-12 && d3 * d4 < -1e-12) return true; }
  return false;
}
/** Back-and-forth raster inside a region. Returns chains of points; a new chain means the tool must lift to get there. */
function rasterChains(rings, step) {
  let y0 = Infinity, y1 = -Infinity; for (const r of rings) for (const p of r) { y0 = Math.min(y0, p[1]); y1 = Math.max(y1, p[1]); }
  const H = y1 - y0; if (!(H > 0)) return []; const n = Math.max(0, Math.floor((H - step) / step + 1e-9)); /* the wall pass cleans what is left at the top and bottom */ const first = y0 + (H - n * step) / 2; const rows = [];
  for (let i = 0; i <= n; i++) { const y = first + i * step; const inset = i === 0 && n > 0 && first - y0 < 1e-6 ? y + 1e-4 : y; const spans = scanSpans(inset, rings); if (spans.length) rows.push({ y: inset, spans: spans.slice() }); }
  const chains = []; let cur = null;
  const take = () => { // nearest unused span, preferring the next row up
    let best = null, bd = Infinity; const from = cur ? cur[cur.length - 1] : null;
    for (const row of rows) for (const sp of row.spans) { if (!from) { if (row.y + sp[0] * 1e-6 < bd) { bd = row.y + sp[0] * 1e-6; best = { row, sp, q: [sp[0], row.y], e: [sp[1], row.y] }; } continue; } for (const [q, e] of [[[sp[0], row.y], [sp[1], row.y]], [[sp[1], row.y], [sp[0], row.y]]]) { const d = dist(from, q); if (d < bd) { bd = d; best = { row, sp, q, e }; } } }
    return best;
  };
  for (let t = take(); t; t = take()) {
    t.row.spans.splice(t.row.spans.indexOf(t.sp), 1); const from = cur && cur[cur.length - 1];
    if (from && dist(from, t.q) <= step * 1.5 && !segCrossesRings(from, t.q, rings) && inRegion([(from[0] + t.q[0]) / 2, (from[1] + t.q[1]) / 2], rings)) cur.push(t.q, t.e);
    else { cur = [t.q, t.e]; chains.push(cur); }
  }
  return chains;
}
/** Enter a pocket on a straight run: ramp down and back along the first stretch instead of plunging. */
function rampIn(M, chain, zFrom, zTo, tool) {
  const A = chain[0], B = chain[1]; const L = dist(A, B); const want = rampLength(zFrom - zTo, tool.ramp) / 2; const len = Math.min(want, L);
  if (len < 1e-6) { M.add(A[0], A[1], zTo, 'plunge'); return; } const t = len / L; const C = [A[0] + (B[0] - A[0]) * t, A[1] + (B[1] - A[1]) * t];
  M.add(C[0], C[1], (zFrom + zTo) / 2, 'plunge'); M.add(A[0], A[1], zTo, 'plunge');
}
function runChains(M, chains, z, zPrev, tool, job, top) {
  for (const ch of chains) {
    const l = M.last; const here = l && dist([l.x, l.y], ch[0]) < 1e-6;
    if (!here || !l || Math.abs(l.z - zPrev) > 1e-6) { const safe = top + (job.safe ?? 0.5); if (l && l.z < safe) M.add(l.x, l.y, safe, 'rapid'); M.add(ch[0][0], ch[0][1], safe, 'rapid'); M.add(ch[0][0], ch[0][1], zPrev + 0.5 < safe ? zPrev + 0.5 : safe, 'rapid'); M.add(ch[0][0], ch[0][1], zPrev, 'plunge'); }
    rampIn(M, ch, zPrev, z, tool); for (let i = 1; i < ch.length; i++) M.add(ch[i][0], ch[i][1], z, 'cut');
  }
}
const closeRing = (r) => [...r, r[0]];
/** Material inside the pocket that no pass reaches: the region the tool centre may use, grown by the radius, minus every pass grown by the radius. Corners the tool cannot reach are not in it. */
function uncutLoops(rings, paths, r) {
  const co = new ClipperLib.ClipperOffset(2, 0.005 * SCALE); co.AddPaths(paths.map(toC), ClipperLib.JoinType.jtRound, ClipperLib.EndType.etOpenRound);
  const cut = new ClipperLib.Paths(); co.Execute(cut, (r + 0.02) * SCALE);
  const c = new ClipperLib.Clipper(); c.AddPaths(offsetLoops(rings, r).map(toC), ClipperLib.PolyType.ptSubject, true); c.AddPaths(cut, ClipperLib.PolyType.ptClip, true);
  const out = new ClipperLib.Paths(); c.Execute(ClipperLib.ClipType.ctDifference, out, ClipperLib.PolyFillType.pftNonZero, ClipperLib.PolyFillType.pftNonZero);
  return out.map(fromC).filter((l) => l.length > 2 && Math.abs(signedArea(l)) > 0.05);
}

function pocket(M, op, tool, job, top, bottom, ccw) {
  const r = tool.d / 2; const step = tool.d * Math.min(0.95, Math.max(0.05, (op.stepover ?? 75) / 100)); const allow = op.allow || 0;
  const region = [...op.loops.filter((l) => l.outer !== false).map((l) => oriented(l.pts || l, true)), ...(op.islands || []).map((l) => oriented(l, false))];
  const rings = offsetLoops(region, -(r + allow)); if (!rings.length) return `The tool (Ø${tool.d} mm) does not fit in this pocket`;
  const raster = op.strategy !== 'Contour'; const chains = [];
  if (raster) { const inner = offsetLoops(rings, -step * 0.1); chains.push(...rasterChains(inner.length ? inner : rings, step)); }
  else { let cur = rings; const stack = []; for (let i = 0; i < 2000; i++) { cur = offsetLoops(cur, -step); if (!cur.length) break; stack.push(cur); } for (const lv of stack.reverse()) for (const ring of lv) chains.push(closeRing(oriented(ring, ring === lv[0] || signedArea(ring) > 0 ? ccw : !ccw))); }
  const walls = rings.map((ring) => closeRing(oriented(ring, signedArea(ring) > 0 ? ccw : !ccw)));
  if (!raster) for (let k = 0; k < 4; k++) { // a ring whose next offset collapses to a line leaves a strip in the middle: trace what is left
    const left = uncutLoops(rings, [...chains, ...walls], r); if (!left.length) break; chains.unshift(...left.map((l) => closeRing(oriented(l, signedArea(l) > 0 ? ccw : !ccw))));
  }
  const seq = [...chains, ...walls].filter((c) => c.length > 1); if (!seq.length) return 'Nothing to machine in this pocket';
  approach(M, seq[0][0], job, top); let z = top;
  for (const d of depthsOf(top, bottom, tool.zPass)) { runChains(M, seq, d, z, tool, job, top); z = d; }
  if (allow > 0) for (const w of offsetLoops(region, -r)) { const p = closeRing(oriented(w, signedArea(w) > 0 ? ccw : !ccw)); const safe = top + (job.safe ?? 0.5); const l = M.last; M.add(l.x, l.y, safe, 'rapid'); M.add(p[0][0], p[0][1], safe, 'rapid'); M.add(p[0][0], p[0][1], bottom, 'plunge'); for (let i = 1; i < p.length; i++) M.add(p[i][0], p[i][1], bottom, 'cut'); }
  retract(M, job); return null;
}

// ---------------- operations ----------------
function peck(M, q, tool, job, top, bottom) {
  const safe = top + (job.safe ?? 0.5); M.add(q[0], q[1], job.clearance, 'rapid'); M.add(q[0], q[1], safe, 'rapid'); let z = top;
  for (const d of depthsOf(top, bottom, tool.zPass)) { if (z < top) M.add(q[0], q[1], z + 0.5, 'rapid'); M.add(q[0], q[1], d, 'plunge'); M.add(q[0], q[1], safe, 'rapid'); z = d; }
  M.m.pop(); retract(M, job);
}
function shiftOpen(path, d) { // parallel copy of an open path; corners keep their mitre
  const out = []; for (let i = 0; i < path.length; i++) { const a = path[Math.max(0, i - 1)], b = path[Math.min(path.length - 1, i + 1)]; const l = dist(a, b) || 1; out.push([path[i][0] - ((b[1] - a[1]) / l) * d, path[i][1] + ((b[0] - a[0]) / l) * d]); } return out;
}
function engrave(M, op, tool, job, top, bottom) {
  for (const src of op.paths || []) {
    const pts = src.closed ? openLoop(src.pts) : src.pts; const side = op.side === 'Left' ? 1 : op.side === 'Right' ? -1 : 0; const r = tool.d / 2;
    if (src.closed) { const ccw = signedArea(pts) > 0; const offs = side ? offsetLoops([oriented(pts, true)], ((ccw ? 1 : -1) * -side) * r) : [pts]; for (const o of offs) contour(M, closeRing(o), tool, job, top, bottom, [], -Infinity); continue; }
    const path = side ? shiftOpen(pts, side * r) : pts; const total = pathLength(path); approach(M, path[0], job, top); let z = top;
    for (const d of depthsOf(top, bottom, tool.zPass)) {
      const ramp = Math.min(rampLength(z - d, tool.ramp), total); if (M.last.z > z + 1e-6) M.add(path[0][0], path[0][1], z, 'plunge');
      // ramp down along the start, come back to the start at depth, then cut the whole line: the start is cut to depth too
      const head = pathHead(path, ramp); let s = 0; for (let i = 1; i < head.length; i++) { s += dist(head[i - 1], head[i]); M.add(head[i][0], head[i][1], z + (d - z) * Math.min(1, s / (ramp || 1)), 'plunge'); }
      if (ramp > 1e-6) for (let i = head.length - 2; i >= 0; i--) M.add(head[i][0], head[i][1], d, 'cut');
      M.add(path[0][0], path[0][1], d, 'plunge'); for (let i = 1; i < path.length; i++) M.add(path[i][0], path[i][1], d, 'cut');
      const last = M.last; if (d > bottom + 1e-9) { const safe = top + (job.safe ?? 0.5); M.add(last.x, last.y, safe, 'rapid'); M.add(path[0][0], path[0][1], safe, 'rapid'); } z = d;
    }
    retract(M, job);
  }
  return (op.paths || []).length ? null : 'Select a line, curve or shape to engrave';
}

/**
 * Build one operation.
 *   op: { type: 'part'|'hole'|'pocket'|'engrave'|'drill'|'face', loops, islands, paths, points, depth, start, allow, tabs, strategy, stepover, side }
 *   tool: { d, zPass, ramp, fxy, fz, s }   job: { clearance, safe, climb }
 * Returns { moves, error }. Conventional milling is the default: outside contours run CCW, holes CW; job.climb reverses both.
 */
export function buildOperation(op, tool, job) {
  const M = new Moves(); const top = (op.top ?? 0) - (op.start || 0); const bottom = (op.top ?? 0) - (op.depth || 0); let error = null;
  if (!(tool && tool.d > 0 && tool.zPass > 0)) return { moves: [], error: 'The tool needs a diameter and a depth per pass' };
  if (!(bottom < top)) return { moves: [], error: 'The cutting depth must be larger than the start depth' };
  const r = tool.d / 2; const allow = op.allow || 0;
  if (op.type === 'part' || op.type === 'hole') {
    const outside = op.type === 'part'; const ccw = job.climb ? !outside : outside; let any = false;
    for (const loop of op.loops || []) {
      const rings = offsetLoops([oriented(openLoop(loop), true)], outside ? r + allow : -(r + allow));
      if (!rings.length) { error = `The tool (Ø${tool.d} mm) does not fit in this hole`; continue; }
      for (const ring of rings) {
        const path = startAtLongest(oriented(ring, ccw)); const zTab = op.tabs?.count ? bottom + op.tabs.height : -Infinity; const tabs = tabIntervals(path, op.tabs, tool.d);
        contour(M, path, tool, job, top, bottom, tabs, zTab); any = true;
        if (allow > 0) for (const fin of offsetLoops([oriented(openLoop(loop), true)], outside ? r : -r)) { const p = startAtLongest(oriented(fin, ccw)); const t2 = tabIntervals(p, op.tabs, tool.d); approach(M, p[0], job, top); M.add(p[0][0], p[0][1], bottom, 'plunge'); lap(M, p, bottom, bottom, 0, t2, zTab); retract(M, job); }
      }
    }
    if (!any && !error) error = 'Select a closed shape';
  } else if (op.type === 'pocket') {
    const ccw = job.climb ? true : false; if (!(op.loops || []).length) error = 'Select a closed shape to pocket'; else { const islands = (op.islands || []).map((l) => openLoop(l)); for (const l of op.loops) { const outer = openLoop(l); error = pocket(M, { ...op, loops: [outer], islands: islands.filter((i) => pointInLoop(i[0], outer)) }, tool, job, top, bottom, ccw); if (error) break; } }
  } else if (op.type === 'face') { // the stock top down to the part top: a linear clearing of the whole block, run off its edges
    if (!(op.loops || []).length) error = 'Define a block in Stock first'; else error = pocket(M, { ...op, islands: [], allow: 0, strategy: 'Linear', loops: [op.loops[0]] }, tool, job, top, bottom, !!job.climb);
  } else if (op.type === 'engrave') { error = engrave(M, op, tool, job, top, bottom); }
  else if (op.type === 'drill') { if (!(op.points || []).length) error = 'Select circles or points to drill'; for (const q of op.points || []) peck(M, q, tool, job, top, bottom); }
  else error = `Unknown operation ${op.type}`;
  return { moves: M.m, error };
}

/**
 * Machining order: inside work before the part is cut free, holes and drills by nearest neighbour, tools grouped.
 * Returns the operations in order.
 */
export function orderOperations(ops) {
  const rank = (o) => (o.type === 'face' ? 0 : o.type === 'part' ? 2 : 1); const out = []; let at = [0, 0]; // facing first, the part cut free last
  for (const r of [0, 1, 2]) { const left = ops.filter((o) => rank(o) === r); while (left.length) { let bi = 0, bd = Infinity; left.forEach((o, i) => { const m = o.result?.moves?.find((x) => x.k !== undefined); const d = m ? dist(at, [m.x, m.y]) : 0; if (d < bd) { bd = d; bi = i; } }); const o = left.splice(bi, 1)[0]; out.push(o); const mv = o.result?.moves; if (mv?.length) at = [mv[mv.length - 1].x, mv[mv.length - 1].y]; } }
  const byTool = []; for (const o of out) if (!byTool.some((x) => x.tool === o.tool)) for (const q of out) if (q.tool === o.tool) byTool.push(q);
  return [...byTool.filter((o) => o.type === 'face'), ...byTool.filter((o) => o.type !== 'face')]; // the block is faced before anything else, whatever its tool
}
