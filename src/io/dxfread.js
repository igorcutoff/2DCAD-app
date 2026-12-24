// DXF → sketch. Three steps, none of which needs the screen:
//   parseDXF(text)          what is in the file, blocks taken apart, in the file's own units
//   cleanDXF(drawing, opts) the chosen layers in mm, ends that almost touch joined, doubled lines removed
//   addToSketch(sk, shapes) sketch entities that share their end points, so closed shapes can be extruded
// Every round thing (circle, arc, ellipse, polyline bulge) is held as p = c + u cos t + v sin t: a block may turn, mirror or
// stretch it and it stays exact.

const TAU = Math.PI * 2, RAD = Math.PI / 180;
const add = (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]], mul = (a, k) => [a[0] * k, a[1] * k, a[2] * k];
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const unit = (a) => { const l = Math.hypot(a[0], a[1], a[2]); return l > 1e-12 ? mul(a, 1 / l) : [0, 0, 1]; };
const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
const LIMIT = 200000;

/** $INSUNITS → millimetres. */
export const DXF_UNITS = { 1: ['Inches', 25.4], 2: ['Feet', 304.8], 4: ['Millimeters', 1], 5: ['Centimeters', 10], 6: ['Meters', 1000], 8: ['Microinches', 25.4e-6], 9: ['Mils', 0.0254], 10: ['Yards', 914.4], 13: ['Microns', 0.001], 14: ['Decimeters', 100] };
const LEFT_OUT = { DIMENSION: 'dimension', ARC_DIMENSION: 'dimension', HATCH: 'hatch', MPOLYGON: 'hatch', LEADER: 'leader', MULTILEADER: 'leader', MLEADER: 'leader', TOLERANCE: 'tolerance frame', SOLID: 'filled shape', TRACE: 'filled shape', '3DFACE': '3D face', '3DSOLID': '3D solid', BODY: '3D solid', REGION: 'region', SURFACE: '3D surface', MESH: '3D mesh', IMAGE: 'picture', OLE2FRAME: 'embedded object', XLINE: 'endless line', RAY: 'endless line', MLINE: 'multiline', ACAD_TABLE: 'table', SHAPE: 'shape symbol', ACAD_PROXY_ENTITY: 'special object' };
const SILENT = new Set(['VIEWPORT', 'ATTDEF', 'WIPEOUT', 'SEQEND', 'VERTEX', 'LIGHT', 'SUN', 'UNDERLAY', 'PDFUNDERLAY']);

/** The text of a DXF as [code, value] pairs; refuses what is not an ASCII DXF. */
function pairs(text) {
  if (/^AC10\d\d/.test(text)) throw new Error('this is a DWG file, a closed format 2DCAD cannot read. Save it as DXF in the program it comes from.');
  if (text.startsWith('AutoCAD Binary DXF')) throw new Error('this is a binary DXF. Save it as an ASCII (text) DXF in the program it comes from.');
  const L = text.replace(/^\uFEFF/, '').split(/\r\n|\n|\r/), out = [];
  for (let i = 0; i + 1 < L.length; i += 2) { const c = Number(L[i]); if (L[i].trim() === '' || !Number.isInteger(c)) { if (L.slice(i).every((x) => !x.trim())) break; throw new Error(`this is not a DXF file, or it is damaged (line ${i + 1}).`); } out.push([c, L[i + 1]]); }
  return out;
}
/** An object of the file: its type and its codes. */
class Rec {
  constructor(type) { this.type = type; this.c = []; }
  num(code, d = 0) { for (const [k, v] of this.c) if (k === code) { const n = parseFloat(v); return Number.isFinite(n) ? n : d; } return d; }
  str(code, d = '') { for (const [k, v] of this.c) if (k === code) return v.trim(); return d; }
  has(code) { return this.c.some(([k]) => k === code); }
  all(code) { return this.c.filter(([k]) => k === code).map(([, v]) => parseFloat(v)); }
  pt(code, d = 0) { return [this.num(code, d), this.num(code + 10, d), this.num(code + 20, d)]; }
  /** Every point given by a repeated code, e.g. 10/20/30. */
  pts(code) { const out = []; for (const [k, v] of this.c) { if (k === code) out.push([parseFloat(v), 0, 0]); else if (out.length && k === code + 10) out[out.length - 1][1] = parseFloat(v); else if (out.length && k === code + 20) out[out.length - 1][2] = parseFloat(v); } return out; }
}
/** The axes of an object's own plane from its normal (the DXF arbitrary axis rule); null when it is the drawing's own. */
function ocs(r) {
  if (!r.has(210) && !r.has(220) && !r.has(230)) return null; const n = unit([r.num(210), r.num(220), r.num(230, 1)]); if (n[2] > 1 - 1e-12) return null;
  const x = unit(Math.abs(n[0]) < 1 / 64 && Math.abs(n[1]) < 1 / 64 ? cross([0, 1, 0], n) : cross([0, 0, 1], n)); return { x, y: cross(n, x), z: n, o: [0, 0, 0] };
}
const I = { x: [1, 0, 0], y: [0, 1, 0], z: [0, 0, 1], o: [0, 0, 0] };
const vec = (M, p) => add(add(mul(M.x, p[0]), mul(M.y, p[1])), mul(M.z, p[2] || 0)), at = (M, p) => add(vec(M, p), M.o);
const times = (A, B) => ({ x: vec(A, B.x), y: vec(A, B.y), z: vec(A, B.z), o: at(A, B.o) });

const decode = (s) => s.replace(/\\U\+([0-9A-Fa-f]{4})/g, (_, h) => String.fromCharCode(parseInt(h, 16))).replace(/%%c/gi, 'Ø').replace(/%%d/gi, '°').replace(/%%p/gi, '±').replace(/%%[uo]/gi, '').replace(/%%%/g, '%');
/** MTEXT without its formatting: one string per line. */
const plain = (s) => decode(s.replace(/\\\\/g, '\u0001').replace(/\\P/g, '\n').replace(/\\~/g, ' ').replace(/\\S([^;]*?)[\^#/]([^;]*);/g, '$1/$2').replace(/\\[ACFfHQTWp][^;]*;/g, '').replace(/\\[LlOoKkN]/g, '').replace(/\\([{}])/g, (_, b) => (b === '{' ? '\u0002' : '\u0003')).replace(/[{}]/g, '')).replace(/\u0001/g, '\\').replace(/\u0002/g, '{').replace(/\u0003/g, '}').split('\n').map((x) => x.trim());

/** What a DXF holds: { ents, layers: [{name, on, ltype, count}], unit: {name, mm, sure}, leftOut: [[what, n]], flattened }. */
/** A DXF file's bytes as text: UTF-8 (2007 and later), else the letters of the code page the file names (ANSI_1251 is Cyrillic), else Western. */
export function dxfText(bytes) {
  try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { /* an older file, in the letters of its own computer */ }
  const page = /\$DWGCODEPAGE\s+3\s+(?:ANSI_|DOS)?(\d+)/i.exec(new TextDecoder('windows-1252').decode(bytes.subarray(0, 200000)))?.[1];
  const name = { 866: 'ibm866', 874: 'windows-874', 932: 'shift_jis', 936: 'gbk', 949: 'euc-kr', 950: 'big5' }[page] || (/^125[0-8]$/.test(page || '') ? `windows-${page}` : 'windows-1252');
  return new TextDecoder(name).decode(bytes);
}
export function parseDXF(text) {
  text = text.replace(/\\U\+([0-9A-Fa-f]{4})/g, (a, h) => { const c = parseInt(h, 16); return c < 0xa0 ? a : String.fromCharCode(c); }); /* how older files write a letter outside their code page */
  const P = pairs(text); let i = 0; const header = new Map(), layers = new Map(), blocks = new Map(), leftOut = new Map(), out = []; let flattened = false, top = [];
  const record = () => { const r = new Rec(P[i][1].trim().toUpperCase()); i++; while (i < P.length && P[i][0] !== 0) r.c.push(P[i++]); return r; };
  /** The objects up to the end of a section or block; a POLYLINE takes its vertices along, an INSERT its attributes. */
  const list = (end) => { const L = []; while (i < P.length) { if (P[i][0] !== 0) { i++; continue; } const r = record(); if (r.type === end || r.type === 'EOF') break;
    if (r.type === 'POLYLINE') { r.v = []; while (i < P.length && P[i][1].trim().toUpperCase() === 'VERTEX') r.v.push(record()); }
    L.push(r); } return L; };
  while (i < P.length) {
    if (P[i][0] !== 0 || P[i][1].trim() !== 'SECTION') { i++; continue; } const sec = record(), name = sec.str(2).toUpperCase();
    if (name === 'HEADER') { let v = null; for (const [k, x] of sec.c) if (k === 9) v = x.trim(); else if (v && !header.has(v)) header.set(v, x.trim()); }
    else if (name === 'TABLES') for (const r of list('ENDSEC')) { if (r.type === 'LAYER') layers.set(r.str(2), { name: r.str(2), on: r.num(62, 7) >= 0 && !(r.num(70) & 1), ltype: r.str(6), count: 0 }); }
    else if (name === 'BLOCKS') { while (i < P.length) { if (P[i][0] !== 0) { i++; continue; } const r = record(); if (r.type === 'ENDSEC' || r.type === 'EOF') break; if (r.type === 'BLOCK') blocks.set(r.str(2).toUpperCase(), { base: r.pt(10), list: list('ENDBLK') }); } }
    else if (name === 'ENTITIES') top = list('ENDSEC');
  }
  if (!top.length) throw new Error('there is no drawing in this file.');

  const miss = (what) => leftOut.set(what, (leftOut.get(what) || 0) + 1);
  const put = (e, r, ctx) => { if (out.length >= LIMIT) throw new Error(`the drawing has more than ${LIMIT.toLocaleString('en')} lines and curves, too many for a sketch.`);
    let la = r.str(8, '0') || '0'; if (la === '0' && ctx.layer) la = ctx.layer; if (!layers.has(la)) layers.set(la, { name: la, on: true, ltype: '', count: 0 }); layers.get(la).count++;
    let lt = r.str(6).toUpperCase(); if (lt === 'BYBLOCK') lt = ctx.ltype || ''; if (!lt || lt === 'BYLAYER') lt = (layers.get(la).ltype || '').toUpperCase(); if (/CENT(ER|RE)|DASHDOT|DIVIDE|PHANTOM|CHAIN|MITTE/.test(lt)) e.centre = true; e.layer = la; out.push(e); };
  const flat = (...ps) => { for (const p of ps) if (Math.abs(p[2]) > 1e-6) flattened = true; };
  const line = (M, a, b, r, ctx) => { const p = at(M, a), q = at(M, b); flat(p, q); put({ kind: 'line', a: p, b: q }, r, ctx); };
  const conic = (M, c, u, v, t0, t1, r, ctx) => { const e = { kind: 'conic', c: at(M, c), u: vec(M, u), v: vec(M, v), t0, t1 }; flat(e.c, e.u, e.v); put(e, r, ctx); };
  /** A polyline: straight pieces, and an arc where a vertex has a bulge (the tangent of a quarter of its angle). */
  const poly = (M, V, closed, r, ctx) => { const n = V.length; for (let k = 0; k < (closed ? n : n - 1); k++) { const a = V[k].p, b = V[(k + 1) % n].p, w = V[k].bulge || 0; const L = dist(a, b); if (Math.abs(w) < 1e-9 || L < 1e-12) { line(M, a, b, r, ctx); continue; }
    const h = (1 / w - w) / 4; const c = [(a[0] + b[0]) / 2 - (b[1] - a[1]) * h, (a[1] + b[1]) / 2 + (b[0] - a[0]) * h, a[2]]; const R = dist(c, a), t0 = Math.atan2(a[1] - c[1], a[0] - c[0]), sw = 4 * Math.atan(w);
    if (sw > 0) conic(M, c, [R, 0, 0], [0, R, 0], t0, t0 + sw, r, ctx); else conic(M, c, [R, 0, 0], [0, R, 0], t0 + sw, t0, r, ctx); } };
  const text1 = (M, p, dir, h, s, hx, vy, r, ctx) => { if (!s.trim() || !(h > 0)) return; const d = vec(M, [Math.cos(dir), Math.sin(dir), 0]), up = vec(M, [-Math.sin(dir), Math.cos(dir), 0]); put({ kind: 'text', p: at(M, p), s: s.trim(), h: h * Math.hypot(up[0], up[1]), angle: Math.atan2(d[1], d[0]) / RAD, hx, vy }, r, ctx); };

  const walk = (L, M, ctx, depth) => { for (const r of L) {
    if (r.num(60) === 1 || (!depth && r.num(67) === 1)) continue; /* hidden, or on a paper sheet */ const O = ocs(r), MO = O ? times(M, O) : M;
    switch (r.type) {
      case 'LINE': line(M, r.pt(10), r.pt(11), r, ctx); break; /* a line is given in the drawing's own axes whatever its normal says */
      case 'CIRCLE': case 'ARC': { const R = r.num(40); if (!(R > 0)) break; const a = r.type === 'ARC'; const t0 = a ? r.num(50) * RAD : 0; let t1 = a ? r.num(51) * RAD : TAU; if (a) while (t1 <= t0 + 1e-12) t1 += TAU; conic(MO, r.pt(10), [R, 0, 0], [0, R, 0], t0, t1, r, ctx); break; }
      case 'ELLIPSE': { const u = r.pt(11), n = O ? O.z : [0, 0, 1], v = mul(cross(n, u), r.num(40, 1)); const t0 = r.num(41, 0); let t1 = r.num(42, TAU); while (t1 <= t0 + 1e-9) t1 += TAU; conic(M, r.pt(10), u, v, t0, t1, r, ctx); break; }
      case 'LWPOLYLINE': { const V = []; for (const [k, v] of r.c) { const n = parseFloat(v); if (k === 10) V.push({ p: [n, 0, r.num(38)] }); else if (V.length && k === 20) V[V.length - 1].p[1] = n; else if (V.length && k === 42) V[V.length - 1].bulge = n; } poly(MO, V, !!(r.num(70) & 1), r, ctx); break; }
      case 'POLYLINE': { const f = r.num(70); if (f & 80) { miss('3D mesh'); break; } const V = r.v.filter((v) => !(v.num(70) & 16)).map((v) => ({ p: v.pt(10), bulge: v.num(42) })); poly(f & 8 ? M : MO, V, !!(f & 1), r, ctx); break; }
      case 'SPLINE': { const deg = r.num(71, 3), ctrl = r.pts(10).map((p) => at(M, p)), knots = r.all(40), w = r.all(41), fit = r.pts(11).map((p) => at(M, p)); flat(...ctrl, ...fit);
        if (ctrl.length > deg && knots.length === ctrl.length + deg + 1) put({ kind: 'spline', deg, ctrl, knots, w: w.length === ctrl.length && w.some((x) => Math.abs(x - w[0]) > 1e-9) ? w : null }, r, ctx); else if (fit.length > 1) put({ kind: 'spline', fit }, r, ctx); else miss('damaged spline'); break; }
      case 'POINT': { const p = at(M, r.pt(10)); flat(p); put({ kind: 'point', p }, r, ctx); break; }
      case 'TEXT': case 'ATTRIB': { if (r.type === 'ATTRIB' && r.num(70) & 1) break; const hj = r.num(72), vj = r.num(r.type === 'ATTRIB' ? 74 : 73), al = (hj || vj) && r.has(11); text1(MO, al && hj !== 3 && hj !== 5 ? r.pt(11) : r.pt(10), r.num(50) * RAD, r.num(40), decode(r.str(1)), !al || hj === 3 || hj === 5 ? 0 : hj === 2 ? 1 : hj ? 0.5 : 0, !al || hj === 3 || hj === 5 ? 0 : hj === 4 || vj === 2 ? 0.5 : vj === 3 ? 1 : 0, r, ctx); break; }
      case 'MTEXT': { const S = plain(r.c.filter(([k]) => k === 3 || k === 1).map(([, v]) => v).join('')), h = r.num(40), a = r.num(71, 1), dir = r.has(11) ? Math.atan2(r.num(21), r.num(11)) : r.num(50) * RAD; const step = h * 1.667 * (r.num(44, 1) || 1), tall = h + step * (S.length - 1), row = Math.floor((a - 1) / 3), y0 = [0, tall / 2, tall][row] - h;
        S.forEach((s, k) => { const y = y0 - k * step; text1(MO, add(r.pt(10), [-Math.sin(dir) * y, Math.cos(dir) * y, 0]), dir, h, s, [0, 0.5, 1][(a - 1) % 3], 0, r, ctx); }); break; }
      case 'INSERT': { const B = blocks.get(r.str(2).toUpperCase()); if (!B) { miss('block that is not in the file'); break; } if (depth > 15) break; const a = r.num(50) * RAD, c = Math.cos(a), s = Math.sin(a), sx = r.num(41, 1) || 1, sy = r.num(42, 1) || 1, sz = r.num(43, 1) || 1, p = r.pt(10);
        let la = r.str(8, '0') || '0'; if (la === '0' && ctx.layer) la = ctx.layer; const inner = { layer: la, ltype: r.str(6).toUpperCase() };
        for (let q = 0; q < Math.max(1, r.num(71, 1)); q++) for (let k = 0; k < Math.max(1, r.num(70, 1)); k++) { const dx = k * r.num(44), dy = q * r.num(45); const T = { x: [c * sx, s * sx, 0], y: [-s * sy, c * sy, 0], z: [0, 0, sz], o: [p[0] + c * dx - s * dy, p[1] + s * dx + c * dy, p[2]] }; T.o = at(T, mul(B.base, -1)); walk(B.list, times(MO, T), inner, depth + 1); } break; }
      default: if (!SILENT.has(r.type)) miss(LEFT_OUT[r.type] || r.type.toLowerCase());
    }
  } };
  walk(top, I, { layer: null, ltype: '' }, 0);
  const iu = parseInt(header.get('$INSUNITS'), 10), me = header.get('$MEASUREMENT'); const U = DXF_UNITS[iu] || (me === '0' ? DXF_UNITS[1] : DXF_UNITS[4]);
  return { ents: out, layers: [...layers.values()].filter((l) => l.count), unit: { name: U[0], mm: U[1], sure: !!DXF_UNITS[iu] || (!Number.isInteger(iu) && me != null) }, leftOut: [...leftOut].sort((a, b) => b[1] - a[1]), flattened };
}

// ---------------- curves ----------------
/** A point of a B-spline of any degree, with or without weights (de Boor). */
function nurbs({ deg: p, ctrl, knots: U, w }, t) {
  const n = ctrl.length; let k = p; while (k < n - 1 && U[k + 1] <= t) k++; const d = [];
  for (let j = 0; j <= p; j++) { const q = ctrl[j + k - p], ww = w ? w[j + k - p] : 1; d.push([q[0] * ww, q[1] * ww, ww]); }
  for (let r = 1; r <= p; r++) for (let j = p; j >= r; j--) { const lo = U[j + k - p], den = U[j + 1 + k - r] - lo, a = den > 0 ? (t - lo) / den : 0; d[j] = [0, 1, 2].map((c) => d[j - 1][c] * (1 - a) + d[j][c] * a); }
  return [d[p][0] / d[p][2], d[p][1] / d[p][2]];
}
/** The curve through fit points when a file gives only those: a natural cubic spline over the chord lengths. */
function throughPoints(Q0) {
  const Q = Q0.filter((q, i) => !i || dist(q, Q0[i - 1]) > 1e-9), n = Q.length; if (n < 2) return null; const T = [0]; for (let i = 1; i < n; i++) T.push(T[i - 1] + dist(Q[i], Q[i - 1]));
  const M = [0, 1].map((c) => { const m = new Array(n).fill(0), cp = [0], dp = [0]; for (let i = 1; i < n - 1; i++) { const h0 = T[i] - T[i - 1], h1 = T[i + 1] - T[i], y = 6 * ((Q[i + 1][c] - Q[i][c]) / h1 - (Q[i][c] - Q[i - 1][c]) / h0), b = 2 * (h0 + h1) - h0 * cp[i - 1]; cp[i] = h1 / b; dp[i] = (y - h0 * dp[i - 1]) / b; } for (let i = n - 2; i > 0; i--) m[i] = dp[i] - cp[i] * m[i + 1]; return m; });
  return { a: 0, b: T[n - 1], spans: n - 1, cuts: [], f: (t) => { let i = 1; while (i < n - 1 && T[i] < t) i++; const h = T[i] - T[i - 1], A = (T[i] - t) / h, B = (t - T[i - 1]) / h; return [0, 1].map((c) => A * Q[i - 1][c] + B * Q[i][c] + ((A ** 3 - A) * M[c][i - 1] + (B ** 3 - B) * M[c][i]) * h * h / 6); } };
}
const knot = (i, n) => (i <= 3 ? 0 : i >= n ? n - 3 : i - 3);
/** The four B-spline weights at t for the sketch's own kind of curve (cubic, even knots, clamped ends), and the first control point they act on. */
function basis(t, n) {
  let k = 3; while (k < n - 1 && knot(k + 1, n) <= t) k++; const N = [1, 0, 0, 0];
  for (let r = 1; r <= 3; r++) { let s = 0; for (let j = 0; j < r; j++) { const R = knot(k + j + 1, n), L = knot(k + 1 - r + j, n), x = N[j] / (R - L); N[j] = s + (R - t) * x; s = (t - L) * x; } N[r] = s; }
  return [N, k - 3];
}
/** Control points of the sketch's B-spline that follows the curve within tol, with as few as it takes. fs: the curve over 0..1 in its own parameter (exact when its knots fall on the even ones) and at even speed (for one whose own speed jumps). */
function fitCubic(fs, tol) {
  let best = null, bestE = Infinity;
  for (const m of [1, 2, 3, 4, 5, 6, 8, 10, 12, 16, 20, 24, 32, 48, 64, 96, 128, 192, 256]) for (const f of fs) {
    const n = m + 3, A = [], B = []; for (let i = 0; i < n; i++) { const g = (knot(i + 1, n) + knot(i + 2, n) + knot(i + 3, n)) / 3; const [N, o] = basis(g, n); const row = new Map(); N.forEach((x, j) => { if (x) row.set(o + j, x); }); A.push(row); B.push(f(g / m).slice()); }
    for (let i = 0; i < n; i++) for (let k = i + 1; k < Math.min(n, i + 4); k++) { const q = A[k].get(i); if (!q) continue; const z = q / A[i].get(i); for (const [j, x] of A[i]) A[k].set(j, (A[k].get(j) || 0) - z * x); A[k].delete(i); B[k][0] -= z * B[i][0]; B[k][1] -= z * B[i][1]; }
    for (let i = n - 1; i >= 0; i--) { for (const [j, x] of A[i]) if (j > i) { B[i][0] -= x * B[j][0]; B[i][1] -= x * B[j][1]; } const p = A[i].get(i); B[i][0] /= p; B[i][1] /= p; }
    let e = 0; const S = Math.max(24, m * 6); for (let i = 1; i < S && e <= tol; i++) { const s = i / S, [N, o] = basis(Math.min(s * m, m - 1e-9), n), q = [0, 0]; N.forEach((x, j) => { q[0] += x * B[o + j][0]; q[1] += x * B[o + j][1]; }); const c = f(s), g = f(Math.min(1, s + 1e-3)), l = dist(c, g) || 1; e = Math.max(e, Math.abs((q[0] - c[0]) * (g[1] - c[1]) - (q[1] - c[1]) * (g[0] - c[0])) / l, dist(q, c) / 20); /* beside the curve; along it does not matter */ }
    if (e < bestE || !best) { best = B; bestE = e; } if (e <= tol) return B;
  }
  return best;
}
/** A spline as shapes: a line, arc or circle when that is what it is, otherwise B-splines, cut at its corners. k: file units → mm. */
function splineShapes(e, k) {
  const sc = (q) => [q[0] * k, q[1] * k]; let C;
  if (e.fit) { C = throughPoints(e.fit.map(sc)); if (!C) return []; }
  else {
    const S = { deg: e.deg, ctrl: e.ctrl.map(sc), knots: e.knots, w: e.w }, n = S.ctrl.length, a = S.knots[e.deg], b = S.knots[n]; if (!(b > a)) return [];
    const inner = [...new Set(S.knots.slice(e.deg + 1, n))].filter((x) => x > a && x < b);
    if (e.deg === 3 && !e.w && S.knots.slice(0, 4).every((x) => x === a) && S.knots.slice(n).every((x) => x === b) && inner.length === n - 4 && inner.every((x, i) => Math.abs(x - a - ((b - a) * (i + 1)) / (n - 3)) < 1e-9 * (b - a)) && dist(S.ctrl[0], S.ctrl[n - 1]) > 1e-6 && n > 4) return [{ type: 'bspline', pts: S.ctrl }]; /* already the sketch's own kind */
    C = { a, b, spans: inner.length + 1, cuts: inner.filter((x) => S.knots.filter((y) => y === x).length >= e.deg), f: (t) => nurbs(S, Math.min(t, b - (b - a) * 1e-12)) };
  }
  const out = [];
  const piece = (a, b, whole) => {
    const n = Math.min(8000, Math.max(1200, C.spans * 60)), Q = Array.from({ length: n + 1 }, (_, i) => C.f(a + ((b - a) * i) / n)), L = [0]; for (let i = 1; i <= n; i++) L.push(L[i - 1] + dist(Q[i], Q[i - 1])); const len = L[n]; if (len < 1e-6) return;
    const p = Q[0], q = Q[n], chord = dist(p, q), closed = chord < 1e-6 * Math.max(1, len);
    if (!closed && Q.every((x) => Math.abs((x[0] - p[0]) * (q[1] - p[1]) - (x[1] - p[1]) * (q[0] - p[0])) / chord < 1e-4) && Math.abs(len - chord) < 1e-4) { out.push({ type: 'line', a: p, b: q }); return; }
    { const A = p, B = Q[Math.floor(n / 3)], D = Q[Math.floor((2 * n) / 3)], d = 2 * (A[0] * (B[1] - D[1]) + B[0] * (D[1] - A[1]) + D[0] * (A[1] - B[1])); if (Math.abs(d) > 1e-9) { const s = (x) => x[0] ** 2 + x[1] ** 2, c = [(s(A) * (B[1] - D[1]) + s(B) * (D[1] - A[1]) + s(D) * (A[1] - B[1])) / d, (s(A) * (D[0] - B[0]) + s(B) * (A[0] - D[0]) + s(D) * (B[0] - A[0])) / d], r = dist(c, A);
      if (r < 1e5 && Q.every((x) => Math.abs(dist(x, c) - r) < 1e-3) && Math.abs(len) < TAU * r * 1.001) { if (closed) out.push({ type: 'circle', c, r }); else out.push(d > 0 ? { type: 'arc', c, r, a: p, b: q } : { type: 'arc', c, r, a: q, b: p }); return; } } }
    if (closed && whole) { const m = (a + b) / 2; piece(a, m, false); piece(m, b, false); return; } /* a closed curve is two halves in the sketch */
    const tAt = (s) => { const x = s * len; let lo = 0, hi = n; while (hi - lo > 1) { const m = (lo + hi) >> 1; if (L[m] <= x) lo = m; else hi = m; } return a + ((b - a) * (lo + (L[hi] > L[lo] ? (x - L[lo]) / (L[hi] - L[lo]) : 0))) / n; };
    const ends = (g) => (s) => (s <= 0 ? p : s >= 1 ? q : g(s)); const pts = fitCubic([ends((s) => C.f(a + (b - a) * s)), ends((s) => C.f(tAt(s)))], 1e-3); pts[0] = p.slice(); pts[pts.length - 1] = q.slice(); out.push({ type: 'bspline', pts });
  };
  const at = [C.a, ...C.cuts, C.b]; for (let i = 1; i < at.length; i++) piece(at[i - 1], at[i], at.length === 2); return out;
}
/** A round thing as a circle, arc, ellipse or part of one, counterclockwise; a line when it is seen edge-on. */
function conicShapes(e, k) {
  let { t0, t1 } = e; const full = t1 - t0 > TAU - 1e-9, c = [e.c[0] * k, e.c[1] * k], u = [e.u[0] * k, e.u[1] * k], v = [e.v[0] * k, e.v[1] * k], P = (t) => [c[0] + u[0] * Math.cos(t) + v[0] * Math.sin(t), c[1] + u[1] * Math.cos(t) + v[1] * Math.sin(t)];
  const s = 0.5 * Math.atan2(2 * (u[0] * v[0] + u[1] * v[1]), u[0] ** 2 + u[1] ** 2 - v[0] ** 2 - v[1] ** 2); const A = [u[0] * Math.cos(s) + v[0] * Math.sin(s), u[1] * Math.cos(s) + v[1] * Math.sin(s)], B = [v[0] * Math.cos(s) - u[0] * Math.sin(s), v[1] * Math.cos(s) - u[1] * Math.sin(s)]; const ra = Math.hypot(...A), rb = Math.hypot(...B);
  if (ra < 1e-6) return [];
  if (rb < 1e-4 && ra > 1e-3) { const T = [t0, t1]; for (let q = -8; q <= 8; q++) { const t = s + q * Math.PI; if (t > t0 && t < t1) T.push(t); } const X = T.map((t) => Math.cos(t - s)), lo = Math.min(...X), hi = Math.max(...X); return [{ type: 'line', a: [c[0] + A[0] * lo, c[1] + A[1] * lo], b: [c[0] + A[0] * hi, c[1] + A[1] * hi] }]; }
  const ccw = u[0] * v[1] - u[1] * v[0] > 0, a = P(ccw ? t0 : t1), b = P(ccw ? t1 : t0);
  if (Math.abs(ra - rb) < 1e-4) { const r = (ra + rb) / 2; if (full) return [{ type: 'circle', c, r }]; if (r * (1 - Math.cos((t1 - t0) / 2)) < 1e-4) return [{ type: 'line', a, b }]; return [{ type: 'arc', c, r, a, b, big: t1 - t0 > Math.PI }]; }
  const el = { c, pa: [c[0] + A[0], c[1] + A[1]], rb }; return full ? [{ type: 'ellipse', ...el }] : [{ type: 'ellarc', ...el, a, b, big: t1 - t0 > Math.PI }];
}

// ---------------- clean-up ----------------
/** Points closer than tol are one. */
class Joints {
  constructor(tol) { this.tol = Math.max(tol, 1e-9); this.cell = this.tol; this.g = new Map(); this.p = []; this.moved = 0; }
  id(q) { const x = Math.floor(q[0] / this.cell), y = Math.floor(q[1] / this.cell); let best = -1, bd = this.tol; for (let i = -1; i <= 1; i++) for (let j = -1; j <= 1; j++) for (const k of this.g.get(`${x + i},${y + j}`) || []) { const d = dist(this.p[k], q); if (d <= bd) { bd = d; best = k; } }
    if (best >= 0) { if (bd > 1e-6) this.moved++; return best; } const n = this.p.push([q[0], q[1]]) - 1, key = `${x},${y}`; if (!this.g.has(key)) this.g.set(key, []); this.g.get(key).push(n); return n; }
}
const ang = (c, p) => Math.atan2(p[1] - c[1], p[0] - c[0]), turn = (a, b) => { let d = (b - a) % TAU; if (d < 0) d += TAU; return d; };
/** The box round shapes: { x0, y0, x1, y1 }, or null for none. */
export function shapeBox(S) {
  let b = null; const put = (p) => { if (!b) b = { x0: p[0], y0: p[1], x1: p[0], y1: p[1] }; else { b.x0 = Math.min(b.x0, p[0]); b.y0 = Math.min(b.y0, p[1]); b.x1 = Math.max(b.x1, p[0]); b.y1 = Math.max(b.y1, p[1]); } };
  for (const e of S) for (const p of outline(e, 24)) put(p);
  for (const e of S) if (e.type === 'circle') { put([e.c[0] - e.r, e.c[1] - e.r]); put([e.c[0] + e.r, e.c[1] + e.r]); } else if (e.type === 'arc') { const t = ang(e.c, e.a), w = turn(t, ang(e.c, e.b)); for (let q = 0; q < 4; q++) if (turn(t, q * Math.PI / 2) < w) put([e.c[0] + e.r * Math.cos(q * Math.PI / 2), e.c[1] + e.r * Math.sin(q * Math.PI / 2)]); }
  return b;
}
/** A shape as points, for drawing it and measuring to it. */
export function outline(e, n = 48) {
  const round = (c, ax, bx, t, w, m) => Array.from({ length: m + 1 }, (_, i) => { const x = t + (w * i) / m; return [c[0] + ax[0] * Math.cos(x) + bx[0] * Math.sin(x), c[1] + ax[1] * Math.cos(x) + bx[1] * Math.sin(x)]; });
  if (e.type === 'line') return [e.a, e.b]; if (e.type === 'point' || e.type === 'text') return [e.p];
  if (e.type === 'circle') return round(e.c, [e.r, 0], [0, e.r], 0, TAU, n);
  if (e.type === 'arc') { const t = ang(e.c, e.a), w = turn(t, ang(e.c, e.b)) || TAU; return round(e.c, [e.r, 0], [0, e.r], t, w, Math.max(4, Math.ceil((n * w) / TAU))); }
  if (e.type === 'ellipse' || e.type === 'ellarc') { const A = [e.pa[0] - e.c[0], e.pa[1] - e.c[1]], a = Math.hypot(...A), B = [(-A[1] / a) * e.rb, (A[0] / a) * e.rb]; if (e.type === 'ellipse') return round(e.c, A, B, 0, TAU, n); const T = (p) => { const x = p[0] - e.c[0], y = p[1] - e.c[1]; return Math.atan2((x * B[0] + y * B[1]) / e.rb ** 2, (x * A[0] + y * A[1]) / a ** 2); }; const t = T(e.a), w = turn(t, T(e.b)) || TAU; return round(e.c, A, B, t, w, Math.max(6, Math.ceil((n * w) / TAU))); }
  const c = e.pts, N = c.length; if (N < 4) return c; const m = N - 3, S = Math.max(n >> 2, m * 6); return Array.from({ length: S + 1 }, (_, i) => { if (i === S) return c[N - 1]; const [W, o] = basis((i / S) * m, N), q = [0, 0]; W.forEach((x, j) => { q[0] += x * c[o + j][0]; q[1] += x * c[o + j][1]; }); return q; });
}
const nearSeg = (p, a, b) => { const x = b[0] - a[0], y = b[1] - a[1], t = Math.max(0, Math.min(1, ((p[0] - a[0]) * x + (p[1] - a[1]) * y) / (x * x + y * y || 1))); return Math.hypot(p[0] - a[0] - x * t, p[1] - a[1] - y * t); };

/**
 * The drawing as sketch shapes in mm. o: { mm: millimetres per file unit, layers: Set of names, tol: ends closer than this are
 * joined, place: 'keep' | 'corner' | 'centre', points, text: take those too }.
 * Returns { shapes, box, joined, doubles, loose: [ends that meet nothing] }.
 */
export function cleanDXF(D, o) {
  const k = o.mm, tol = Math.max(0, o.tol ?? 0.01); let S = []; const extra = [];
  for (const e of D.ents) {
    if (o.layers && !o.layers.has(e.layer)) continue; const cons = !!e.centre;
    if (e.kind === 'point') { if (o.points) extra.push({ type: 'point', p: [e.p[0] * k, e.p[1] * k] }); continue; }
    if (e.kind === 'text') { if (o.text) extra.push({ type: 'text', p: [e.p[0] * k, e.p[1] * k], s: e.s, h: e.h * k, angle: e.angle, hx: e.hx, vy: e.vy }); continue; }
    const L = e.kind === 'line' ? [{ type: 'line', a: [e.a[0] * k, e.a[1] * k], b: [e.b[0] * k, e.b[1] * k] }] : e.kind === 'conic' ? conicShapes(e, k) : splineShapes(e, k); for (const s of L) { if (cons) s.cons = true; S.push(s); }
  }
  let n0 = S.length; const near = Math.min(Math.max(tol, 1e-6), 0.01);
  // doubled circles and arcs: arcs on one circle that overlap become one
  { const J = new Joints(near), at = new Map(); for (const e of S) if (e.type === 'circle' || e.type === 'arc') { const i = J.id(e.c); if (!at.has(i)) at.set(i, []); at.get(i).push(e); }
    const gone = new Set(); for (const G of at.values()) for (let i = 0; i < G.length; i++) for (let j = 0; j < G.length; j++) { const a = G[i], b = G[j]; if (i === j || gone.has(a) || gone.has(b) || Math.abs(a.r - b.r) > near || (a.cons && !b.cons)) continue;
      if (a.type === 'circle') { if (b.type === 'arc' || j > i) gone.add(b); continue; } if (b.type === 'circle') continue; const ta = ang(a.c, a.a), wa = turn(ta, ang(a.c, a.b)), sb = turn(ta, ang(b.c, b.a)), wb = turn(ang(b.c, b.a), ang(b.c, b.b)), eps = near / a.r; const s = sb > TAU - eps ? 0 : sb;
      if (s < wa - eps) { gone.add(b); if (s + wb >= TAU - eps) { a.type = 'circle'; delete a.a; delete a.b; delete a.big; } else if (s + wb > wa) { a.b = b.b; j = -1; } } }
    S = S.filter((e) => !gone.has(e)); }
  // lines on top of each other become one
  { const B = new Map(); const L = S.filter((e) => e.type === 'line' && dist(e.a, e.b) > 1e-9); for (const e of L) { let t = ang(e.a, e.b); if (t < 0) t += Math.PI; if (t >= Math.PI) t -= Math.PI; const q = Math.round(t / 2e-3) % 1571; e._q = q; if (!B.has(q)) B.set(q, []); B.get(q).push(e); }
    /* only lines on the same track can lie on each other: each direction's lines sorted by how far to the side they lie (every line against every other of its direction took 11 s on 16 000 lines) */
    const side = (q, e) => { const x = -Math.sin(q * 2e-3), y = Math.cos(q * 2e-3), u = e.a[0] * x + e.a[1] * y, v = e.b[0] * x + e.b[1] * y; return [Math.min(u, v), Math.max(u, v)]; };
    const sorted = new Map(); for (const [q, M] of B) { const R = M.map((e, i) => { const [lo, hi] = side(q, e); return { e, i, lo, hi }; }).sort((x, y) => x.lo - y.lo); let w = 0; for (const x of R) w = Math.max(w, x.hi - x.lo); sorted.set(q, { R, w }); }
    const beside = (q, a) => { const T = sorted.get(q); if (!T) return []; const [lo, hi] = side(q, a), g = near * 1.01 + 1e-9, { R, w } = T; let i = 0, j = R.length; while (i < j) { const m = (i + j) >> 1; if (R[m].lo < lo - w - g) i = m + 1; else j = m; } const out = []; for (; i < R.length && R[i].lo <= hi + g; i++) if (R[i].hi >= lo - g) out.push(R[i]); return out.sort((x, y) => x.i - y.i).map((x) => x.e); };
    const gone = new Set(); for (const a of L.slice().sort((x, y) => dist(y.a, y.b) - dist(x.a, x.b))) { if (gone.has(a)) continue; for (let again = true; again;) { again = false; const len = dist(a.a, a.b), x = (a.b[0] - a.a[0]) / len, y = (a.b[1] - a.a[1]) / len; look: for (const dq of [-1, 0, 1]) for (const b of beside((a._q + dq + 1571) % 1571, a)) { if (b === a || gone.has(b) || (a.cons && !b.cons)) continue;
      const p = [b.a, b.b].map((q) => { const dx = q[0] - a.a[0], dy = q[1] - a.a[1]; return [dx * x + dy * y, Math.abs(dy * x - dx * y), q]; }); if (p[0][1] > near || p[1][1] > near) continue; if (p[0][0] > p[1][0]) p.reverse(); if (p[0][0] > len - near || p[1][0] < near) continue; if (b.cons && !a.cons && (p[0][0] < -near || p[1][0] > len + near)) continue; gone.add(b); const a0 = a.a; if (p[0][0] < -near) { a.a = p[0][2]; again = true; } if (p[1][0] > len + near) { a.b = p[1][2]; again = true; } if (a0 !== a.a || again) break look; /* the line has changed: measured afresh, else a longer one could be cut back to the next line's end */ } } }
    for (const e of L) delete e._q; S = S.filter((e) => !gone.has(e)); }
  const doubles = n0 - S.length;
  // the drawing's place, before the ends are joined: far from the origin digits are lost
  const real = () => { const r = S.filter((e) => !e.cons); return r.length ? r : S.length ? S : extra; }; /* the size is the part's, without center lines and texts */ const box = shapeBox(real()); let mv = [0, 0]; if (box) { if (o.place === 'corner') mv = [-box.x0, -box.y0]; else if (o.place === 'centre') mv = [-(box.x0 + box.x1) / 2, -(box.y0 + box.y1) / 2]; }
  const go = (p) => [p[0] + mv[0], p[1] + mv[1]]; for (const e of [...S, ...extra]) { for (const x of ['a', 'b', 'c', 'pa', 'p']) if (e[x]) e[x] = go(e[x]); if (e.pts) e.pts = e.pts.map(go); }
  // ends that almost touch become one point; curves say where, lines follow, so radii stay as drawn
  const J = new Joints(Math.max(tol, 1e-6)), ends = (e) => (e.type === 'line' || e.type === 'arc' || e.type === 'ellarc' ? ['a', 'b'] : e.type === 'bspline' ? [0, e.pts.length - 1] : []);
  const get = (e, x) => (typeof x === 'number' ? e.pts[x] : e[x]); for (const pass of [0, 1]) for (const e of S) if ((e.type === 'line') === !!pass) e.j = ends(e).map((x) => J.id(get(e, x)));
  S = S.filter((e) => { if (!e.j?.length) return true; const [i, j] = e.j; if (i === j) { if (e.type === 'arc' && e.big) { e.type = 'circle'; delete e.a; delete e.b; delete e.j; return true; } if (e.type === 'ellarc' && e.big) { e.type = 'ellipse'; delete e.a; delete e.b; delete e.j; return true; } if (e.type === 'bspline') { const P = outline(e); let l = 0; for (let q = 1; q < P.length; q++) l += dist(P[q], P[q - 1]); return l > 4 * tol; } return false; }
    ends(e).forEach((x, q) => { const p = J.p[e.j[q]]; if (typeof x === 'number') e.pts[x] = p.slice(); else e[x] = p.slice(); });
    if (e.type === 'arc') { /* the centre again exactly in the middle between both ends */ const m = [(e.a[0] + e.b[0]) / 2, (e.a[1] + e.b[1]) / 2], l = dist(e.a, e.b), x = (e.b[0] - e.a[0]) / l, y = (e.b[1] - e.a[1]) / l, d = (e.c[0] - m[0]) * x + (e.c[1] - m[1]) * y; e.c = [e.c[0] - d * x, e.c[1] - d * y]; e.r = dist(e.c, e.a); } return true; });
  const use = new Map(); for (const e of S) if (!e.cons) for (const i of e.j || []) use.set(i, (use.get(i) || 0) + 1);
  const single = [...use].filter(([, n]) => n === 1).map(([i]) => i); let loose = single; if (single.length && single.length * S.length < 4e6) { const O = S.filter((e) => !e.cons).map((e) => { const P = outline(e, 72); let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity; for (const p of P) { x0 = Math.min(x0, p[0]); y0 = Math.min(y0, p[1]); x1 = Math.max(x1, p[0]); y1 = Math.max(y1, p[1]); } return { e, P, x0, y0, x1, y1 }; }); const g = near + 1e-6;
    loose = single.filter((i) => { const p = J.p[i]; return !O.some(({ e, P, x0, y0, x1, y1 }) => { if (e.j?.includes(i) || p[0] < x0 - 1 || p[0] > x1 + 1 || p[1] < y0 - 1 || p[1] > y1 + 1) return false; if (e.type === 'circle' || (e.type === 'arc' && turn(ang(e.c, e.a), ang(e.c, p)) <= turn(ang(e.c, e.a), ang(e.c, e.b)))) return Math.abs(dist(p, e.c) - e.r) < g; for (let q = 1; q < P.length; q++) if (nearSeg(p, P[q - 1], P[q]) < (e.type === 'line' ? g : 0.02)) return true; return false; }); }); }
  const shapes = [...S, ...extra]; return { shapes, box: shapeBox(real()), all: shapeBox(shapes), joined: J.moved, doubles, loose: loose.map((i) => J.p[i]) };
}

/** Shapes into a sketch, ends that are one joint sharing one point. texts(e) gives a text's outlines. Returns the new entities' ids. */
export function addToSketch(sk, shapes, texts = null) {
  const J = new Map(), ids = []; const joint = (i, p) => { if (!J.has(i)) J.set(i, sk.addPoint(p[0], p[1])); return J.get(i); }, pt = (p) => sk.addPoint(p[0], p[1]);
  for (const e of shapes) {
    const c = e.cons ? { construction: true } : {}; const [i, j] = e.j || [];
    switch (e.type) {
      case 'line': ids.push(sk.addLine(joint(i, e.a), joint(j, e.b), c)); break;
      case 'circle': ids.push(sk.addCircle(pt(e.c), e.r, c)); break;
      case 'arc': ids.push(sk.addArc(pt(e.c), joint(i, e.a), joint(j, e.b), c)); break;
      case 'ellipse': ids.push(sk.addEllipse(pt(e.c), pt(e.pa), e.rb, c)); break;
      case 'ellarc': ids.push(sk.addEllArc(pt(e.c), pt(e.pa), e.rb, joint(i, e.a), joint(j, e.b), c)); break;
      case 'bspline': ids.push(sk.addBSpline(e.pts.map((p, q) => (q === 0 ? joint(i, p) : q === e.pts.length - 1 ? joint(j, p) : pt(p))), c)); break;
      case 'point': ids.push(sk.addPoint(e.p[0], e.p[1], { standalone: true })); break;
      case 'text': { const loops = texts?.(e) || []; let w = 0; for (const l of loops) for (const q of l) w = Math.max(w, q[0] * Math.cos(e.angle * RAD) + q[1] * Math.sin(e.angle * RAD)); const x = -w * (e.hx || 0), y = -e.h * (e.vy || 0), a = e.angle * RAD; ids.push(sk.addText(sk.addPoint(e.p[0] + x * Math.cos(a) - y * Math.sin(a), e.p[1] + x * Math.sin(a) + y * Math.cos(a)), e.s, e.h, { angle: e.angle, loops })); break; }
      default:
    }
  }
  return ids;
}
