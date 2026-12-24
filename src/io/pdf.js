// A one-page vector PDF of a drawing sheet: lines, circles, arcs and polylines in their true size (millimetres),
// and text in the PDF's built-in Helvetica, so it needs no fonts or libraries and prints at the right scale.
const PT = 72 / 25.4;
const num = (v) => { const r = Math.round(v * 1000) / 1000; return Object.is(r, -0) ? '0' : String(r); };
/** Cubic Bézier pieces of an arc, counter-clockwise from a0 to a1 (degrees), each at most 90°. */
function arcPath(c, r, a0, a1, move) {
  let sw = a1 - a0; while (sw <= 0) sw += 360; if (sw > 360) sw = 360; const n = Math.ceil(sw / 90); const d = ((sw / n) * Math.PI) / 180; const k = (4 / 3) * Math.tan(d / 4);
  let a = (a0 * Math.PI) / 180; const P = (t) => [c[0] + r * Math.cos(t), c[1] + r * Math.sin(t)]; const s = P(a); let out = move ? `${num(s[0])} ${num(s[1])} m\n` : '';
  for (let i = 0; i < n; i++) { const b = a + d; const p0 = P(a), p3 = P(b); const c1 = [p0[0] - k * r * Math.sin(a), p0[1] + k * r * Math.cos(a)], c2 = [p3[0] + k * r * Math.sin(b), p3[1] - k * r * Math.cos(b)]; out += `${num(c1[0])} ${num(c1[1])} ${num(c2[0])} ${num(c2[1])} ${num(p3[0])} ${num(p3[1])} c\n`; a = b; }
  return out;
}
const pdfText = (s) => String(s).replace(/[^\x20-\x7e\xa0-\xff]/g, '?').replace(/[\\()]/g, (c) => '\\' + c);
const CAP = 0.718; // Helvetica's cap height, as a part of the font size
const AW = { ' ': 0.278, '.': 0.278, ',': 0.278, '-': 0.333, '+': 0.584, '\xb1': 0.584, '/': 0.278, '\xd8': 0.778, '\xb0': 0.4, R: 0.722, '(': 0.333, ')': 0.333 };
const widthEm = (s) => { let w = 0; for (const c of s) w += AW[c] ?? (/[0-9]/.test(c) ? 0.556 : /[A-Z]/.test(c) ? 0.667 : /[a-z]/.test(c) ? 0.53 : 0.6); return w; };
const rgb = (hex) => { const m = /^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex || '#000000'); return m ? [1, 2, 3].map((i) => num(parseInt(m[i], 16) / 255)).join(' ') : '0 0 0'; };

/** W, H: the sheet in mm; prims: see src/drawing/views.js, or an array of them, one per page. Returns the file's bytes. */
export function writePDF(W, H, prims, info = {}) {
  const pages = Array.isArray(prims[0]) || prims.length === 0 ? (prims.length ? prims : [[]]) : [prims];
  const streams = pages.map(pageContent);
  // objects: 1 catalog, 2 page tree, 3 and 4 the fonts, then each page and its content, then the document info
  const n = pages.length; const pageObj = (i) => 5 + 2 * i; const info0 = 5 + 2 * n;
  const objs = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    `<< /Type /Pages /Kids [${pages.map((_, i) => `${pageObj(i)} 0 R`).join(' ')}] /Count ${n} >>`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>',
  ];
  streams.forEach((c, i) => { objs.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${num(W * PT)} ${num(H * PT)}] /Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ${pageObj(i) + 1} 0 R >>`, `<< /Length ${c.length} >>\nstream\n${c}endstream`); });
  objs.push(`<< /Title (${pdfText(info.title || '')}) /Producer (2DCAD) >>`);
  let out = '%PDF-1.4\n%\xe2\xe3\xcf\xd3\n'; const off = [];
  objs.forEach((o, i) => { off.push(out.length); out += `${i + 1} 0 obj\n${o}\nendobj\n`; });
  const x = out.length; out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n` + off.map((o) => String(o).padStart(10, '0') + ' 00000 n \n').join('');
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R /Info ${info0} 0 R >>\nstartxref\n${x}\n%%EOF\n`;
  const bytes = new Uint8Array(out.length); for (let i = 0; i < out.length; i++) bytes[i] = out.charCodeAt(i) & 0xff; return bytes;
}
function pageContent(prims) {
  let c = `q\n${num(PT)} 0 0 ${num(PT)} 0 0 cm\n1 J 1 j\n0 0 0 RG 0 0 0 rg\n`; let w = null, dash = null, col = '0 0 0';
  const ink = (hex) => { const k = rgb(hex); if (k !== col) { c += `${k} RG ${k} rg\n`; col = k; } };
  const pen = (pw, pd) => { if (pw !== w) { c += `${num(pw)} w\n`; w = pw; } const ds = pd ? `[${pd.map(num).join(' ')}] 0 d` : '[] 0 d'; if (ds !== dash) { c += ds + '\n'; dash = ds; } };
  for (const p of prims) {
    ink(p.color);
    if (p.k === 'text') { if (!p.s) continue; const fs = p.h / CAP; const s = pdfText(p.s); const raw = String(p.s); const dx = p.anchor === 'middle' ? -widthEm(raw) * fs / 2 : p.anchor === 'end' ? -widthEm(raw) * fs : 0; const r = ((p.rot || 0) * Math.PI) / 180, co = Math.cos(r), si = Math.sin(r);
      c += `BT /${p.bold ? 'F2' : 'F1'} ${num(fs)} Tf ${num(co)} ${num(si)} ${num(-si)} ${num(co)} ${num(p.p[0] + dx * co)} ${num(p.p[1] + dx * si)} Tm (${s}) Tj ET\n`; continue; }
    if (p.k === 'fill') { c += p.pts.map((q, i) => `${num(q[0])} ${num(q[1])} ${i ? 'l' : 'm'}`).join(' ') + ' h f\n'; continue; }
    pen(p.w ?? 0.35, p.dash ? [3, 1.5].map((v) => v * Math.max(0.6, (p.w ?? 0.35) / 0.25)) : null);
    if (p.k === 'line') c += `${num(p.a[0])} ${num(p.a[1])} m ${num(p.b[0])} ${num(p.b[1])} l S\n`;
    else if (p.k === 'circle') c += arcPath(p.c, p.r, 0, 360, true) + 'h S\n';
    else if (p.k === 'arc') c += arcPath(p.c, p.r, p.a0, p.a1, true) + 'S\n';
    else if (p.k === 'poly' && p.pts.length > 1) c += p.pts.map((q, i) => `${num(q[0])} ${num(q[1])} ${i ? 'l' : 'm'}`).join('\n') + (p.closed ? ' h' : '') + ' S\n';
  }
  c += 'Q\n';
  return c;
}
