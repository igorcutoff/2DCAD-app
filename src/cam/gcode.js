// G-code output and machining time. Straight polylines from the toolpath code are turned back into G02/G03 arcs
// where they fit within a small tolerance, which keeps files short and motion smooth.
const RAPID_XY = 3000, RAPID_Z = 1500; // mm/min, only used for the time estimate

export const DEFAULT_POST = {
  start: 'G21\nG90\nG94\nM03 S<s>',
  end: 'M05\nM30',
  toolChange: 'M05\nM06 T<t> (<n>)\nM03 S<s>',
  useArcs: true, decimals: 4, extension: 'nc', lineNumbers: false, programNumber: '', percent: false, upper: false,
};
/**
 * Ready-made post processors. A preset only fills the CAM Setup fields; they can still be edited (the list then shows Custom).
 * Placeholders: <s> spindle speed, <t> tool number, <n> tool name, <f> feed, <c> clearance height.
 *   lineNumbers: N10, N20... on every line; programNumber: an O line after %; percent: % at the start and end; upper: whole program in capitals.
 */
export const POST_PRESETS = {
  GRBL: { // GRBL 1.1 has no tool changer: a tool change stops the program (M00) so the tool can be changed by hand
    start: 'G21\nG90\nG94\nG17\nM03 S<s>', end: 'M05\nM30',
    toolChange: 'M05\n(Change to tool <t>: <n>, then resume)\nM00\nM03 S<s>',
    useArcs: true, decimals: 3, extension: 'nc', lineNumbers: false, programNumber: '', percent: false, upper: false,
  },
  Mach3: {
    start: 'G21\nG90\nG94\nG17\nG40\nG49\nG80\nT<t> M06 (<n>)\nG43 H<t>\nM03 S<s>', end: 'M05\nM30',
    toolChange: 'M05\nT<t> M06 (<n>)\nG43 H<t>\nM03 S<s>',
    useArcs: true, decimals: 4, extension: 'tap', lineNumbers: false, programNumber: '', percent: false, upper: false,
  },
  Mach4: {
    start: 'G21\nG90\nG94\nG17\nG40\nG49\nG80\nG54\nT<t> M06 (<n>)\nG43 H<t>\nM03 S<s>', end: 'M05\nM30',
    toolChange: 'M05\nT<t> M06 (<n>)\nG43 H<t>\nM03 S<s>',
    useArcs: true, decimals: 4, extension: 'tap', lineNumbers: false, programNumber: '', percent: false, upper: false,
  },
  LinuxCNC: {
    start: 'G21\nG90\nG94\nG17\nG40\nG49\nG64 P0.01\nT<t> M06 (<n>)\nG43 H<t>\nM03 S<s>', end: 'M05\nM02',
    toolChange: 'M05\nT<t> M06 (<n>)\nG43 H<t>\nM03 S<s>',
    useArcs: true, decimals: 4, extension: 'ngc', lineNumbers: false, programNumber: '', percent: true, upper: false,
  },
  Fanuc: {
    start: 'G21\nG17 G40 G49 G80 G90 G94\nG54\nT<t> M06 (<n>)\nG43 H<t> Z<c>\nM03 S<s>\nM08', end: 'M09\nM05\nG91 G28 Z0.\nG90\nM30',
    toolChange: 'M09\nM05\nG91 G28 Z0.\nG90\nT<t> M06 (<n>)\nG43 H<t> Z<c>\nM03 S<s>\nM08',
    useArcs: true, decimals: 3, extension: 'nc', lineNumbers: true, programNumber: 'O1000', percent: true, upper: true,
  },
};
export const POST_FIELDS = ['start', 'end', 'toolChange', 'useArcs', 'decimals', 'extension', 'lineNumbers', 'programNumber', 'percent', 'upper'];
/** The preset a post matches field by field, or 'Custom'. */
export function presetOf(post) { for (const [k, P] of Object.entries(POST_PRESETS)) if (POST_FIELDS.every((f) => (post[f] ?? DEFAULT_POST[f]) === P[f])) return k; return 'Custom'; }
export const DEFAULT_TOOL = { id: 1, name: '3 mm end mill', d: 3, flutes: 2, zPass: 1, ramp: 25, fxy: 600, fz: 300, s: 24000 };

const circleFrom3 = (a, b, c) => {
  const d = 2 * (a[0] * (b[1] - c[1]) + b[0] * (c[1] - a[1]) + c[0] * (a[1] - b[1])); if (Math.abs(d) < 1e-9) return null;
  const s = (p) => p[0] * p[0] + p[1] * p[1]; const x = (s(a) * (b[1] - c[1]) + s(b) * (c[1] - a[1]) + s(c) * (a[1] - b[1])) / d, y = (s(a) * (c[0] - b[0]) + s(b) * (a[0] - c[0]) + s(c) * (b[0] - a[0])) / d;
  return { x, y, r: Math.hypot(a[0] - x, a[1] - y) };
};
/** Longest arc starting at index i of a run of points at one Z, or null. */
function fitArc(pts, i, tol) {
  if (pts.length - i < 4) return null; let best = null;
  for (let j = i + 3; j < pts.length; j++) {
    const a = pts[i], b = pts[Math.floor((i + j) / 2)], c = pts[j]; const C = circleFrom3(a, b, c); if (!C || C.r > 1e5) break; let ok = true;
    for (let k = i; k <= j && ok; k++) { if (Math.abs(Math.hypot(pts[k][0] - C.x, pts[k][1] - C.y) - C.r) > tol) ok = false; if (ok && k > i) { const m = [(pts[k][0] + pts[k - 1][0]) / 2, (pts[k][1] + pts[k - 1][1]) / 2]; if (Math.abs(Math.hypot(m[0] - C.x, m[1] - C.y) - C.r) > tol) ok = false; } }
    if (!ok) break;
    const cross = (b[0] - a[0]) * (c[1] - b[1]) - (b[1] - a[1]) * (c[0] - b[0]); const ccw = cross > 0; const ang = (p) => Math.atan2(p[1] - C.y, p[0] - C.x); let sweep = 0, mono = true;
    for (let k = i + 1; k <= j; k++) { let d = ang(pts[k]) - ang(pts[k - 1]); while (d > Math.PI) d -= 2 * Math.PI; while (d < -Math.PI) d += 2 * Math.PI; if ((d > 0) !== ccw && Math.abs(d) > 1e-9) mono = false; sweep += Math.abs(d); }
    if (!mono || sweep > Math.PI * 1.5) break; best = { j, C, ccw };
  }
  return best;
}

/** Group moves into G-code blocks: { g, x, y, z, i, j, f } */
export function toBlocks(moves, tool, post) {
  const out = []; const useArcs = post.useArcs !== false; let n = 0;
  while (n < moves.length) {
    const m = moves[n];
    if (useArcs && m.k === 'cut' && n > 0) { // a run of cutting moves at one height, starting from the previous position
      let e = n; while (e + 1 < moves.length && moves[e + 1].k === 'cut' && Math.abs(moves[e + 1].z - m.z) < 1e-9) e++;
      const start = moves[n - 1]; if (Math.abs(start.z - m.z) < 1e-9 && e - n >= 2) {
        const pts = [[start.x, start.y], ...moves.slice(n, e + 1).map((q) => [q.x, q.y])]; let i = 0;
        while (i < pts.length - 1) { const A = fitArc(pts, i, 0.01); if (A) { const q = pts[A.j]; out.push({ g: A.ccw ? 3 : 2, x: q[0], y: q[1], z: m.z, i: A.C.x - pts[i][0], j: A.C.y - pts[i][1], f: tool.fxy }); i = A.j; } else { i++; out.push({ g: 1, x: pts[i][0], y: pts[i][1], z: m.z, f: tool.fxy }); } }
        n = e + 1; continue;
      }
    }
    out.push(m.k === 'rapid' ? { g: 0, x: m.x, y: m.y, z: m.z } : { g: 1, x: m.x, y: m.y, z: m.z, f: m.k === 'plunge' ? tool.fz : tool.fxy }); n++;
  }
  return out;
}

const NAMES = { part: 'Part machining', hole: 'Hole machining', pocket: 'Pocketing', engrave: 'Engraving', drill: 'Drill machining' };
const fill = (tpl, tool, c = '') => (tpl || '').replace(/<s>/g, Math.round(tool.s)).replace(/<t>/g, tool.id).replace(/<n>/g, tool.name).replace(/<f>/g, tool.fxy).replace(/<c>/g, c);

/** Write the whole program. ops are in machining order, each with a .result.moves and a .tool id. */
export function writeGcode(ops, tools, job, post = DEFAULT_POST, name = 'Part') {
  const dec = Math.max(0, Math.min(6, Math.round(Number(post.decimals ?? 4)) || 0)); const N = (v) => (Math.abs(v) < 0.5 * 10 ** -dec ? 0 : v).toFixed(dec); const ox = job.originX || 0, oy = job.originY || 0;
  const toolOf = (o) => tools.find((t) => t.id === o.tool) || tools[0]; const used = []; for (const o of ops) { const t = toolOf(o); if (!used.includes(t)) used.push(t); }
  const L = [`(Project ${name})`, '(Created with 2DCAD)', ...(job.notes || []).map((n) => `(${n})`), `(Machining time about ${formatTime(programTime(ops, tools))})`, '', '(Required tools:)', ...used.map((t) => `(${t.name})`), '', fill(post.start, used[0] || tools[0], N(job.clearance)), `G00 Z${N(job.clearance)}`];
  let cur = used[0], px = null, py = null, pz = null, pf = null;
  ops.forEach((o, idx) => {
    const t = toolOf(o); L.push('');
    if (t !== cur) { L.push(`G00 Z${N(job.clearance)}`, fill(post.toolChange, t, N(job.clearance)), `G00 Z${N(job.clearance)}`); cur = t; }
    L.push(`(No. ${idx + 1} ${NAMES[o.type] || o.type}: ${o.name})`);
    const blocks = toBlocks(o.result?.moves || [], t, post);
    for (const b of blocks) {
      let s = `G0${b.g}`; const x = b.x - ox, y = b.y - oy; if (px === null || N(x) !== N(px)) s += ` X${N(x)}`; if (py === null || N(y) !== N(py)) s += ` Y${N(y)}`; if (pz === null || N(b.z) !== N(pz)) s += ` Z${N(b.z)}`;
      if (b.g >= 2) s += ` I${N(b.i)} J${N(b.j)}`; if (b.g !== 0 && b.f != null && b.f !== pf) { s += ` F${Math.round(b.f)}`; pf = b.f; }
      if (s.length > 3) L.push(s); px = x; py = y; pz = b.z;
    }
  });
  L.push('', `G00 Z${N(job.clearance)}`, `G00 X0 Y0`, '', fill(post.end, cur || tools[0], N(job.clearance)), '');
  let lines = L.join('\n').split('\n');
  if (post.lineNumbers) { let n = 0; lines = lines.filter((l) => l.trim()).map((l) => `N${(n += 10)} ${l}`); }
  if (post.programNumber) lines.unshift(`${post.programNumber} (${name})`);
  if (post.percent) { lines = ['%', ...lines.filter((l, i) => i < lines.length - 1 || l.trim())]; lines.push('%'); }
  let text = lines.join('\n'); if (post.upper) text = text.toUpperCase(); if (!text.endsWith('\n')) text += '\n';
  return text;
}

export function moveTime(a, b, tool) {
  const dxy = Math.hypot(b.x - a.x, b.y - a.y), dz = Math.abs(b.z - a.z);
  if (b.k === 'rapid') return Math.max(dxy / RAPID_XY, dz / RAPID_Z);
  const f = b.k === 'plunge' ? tool.fz : tool.fxy; return Math.hypot(dxy, dz) / (f || 1);
}
/** Minutes. */
export function programTime(ops, tools) { let t = 0; for (const o of ops) { const tool = tools.find((x) => x.id === o.tool) || tools[0]; const m = o.result?.moves || []; for (let i = 1; i < m.length; i++) t += moveTime(m[i - 1], m[i], tool); } return t; }
export function formatTime(min) { const s = Math.round(min * 60); const p = (v) => String(v).padStart(2, '0'); return `${p(Math.floor(s / 3600))}:${p(Math.floor(s / 60) % 60)}:${p(s % 60)} hours`; }
