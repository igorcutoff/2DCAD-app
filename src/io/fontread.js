// The user's own fonts: what a font file holds, and the fonts kept on this device (IndexedDB). A font is never written
// into a part: a text keeps its letters' outlines, so the part looks the same where the font is missing.
import * as opentype from '../../vendor/opentype.module.js';

export const FONT_EXTS = ['.ttf', '.otf', '.ttc', '.otc', '.woff'];
const tag = (v, at) => String.fromCharCode(v.getUint8(at), v.getUint8(at + 1), v.getUint8(at + 2), v.getUint8(at + 3));

/** The fonts of a collection (.ttc), each as a font file of its own: its table list, then its tables. */
export function splitCollection(buf) {
  const v = new DataView(buf), n = v.getUint32(8), out = [];
  for (let i = 0; i < n; i++) {
    const at = v.getUint32(12 + i * 4), count = v.getUint16(at + 4), head = 12 + count * 16; let size = head;
    for (let k = 0; k < count; k++) size += (v.getUint32(at + 12 + k * 16 + 12) + 3) & ~3;
    const u = new Uint8Array(size), w = new DataView(u.buffer); u.set(new Uint8Array(buf, at, head)); let to = head;
    for (let k = 0; k < count; k++) { const e = 12 + k * 16, from = v.getUint32(at + e + 8), len = v.getUint32(at + e + 12); u.set(new Uint8Array(buf, from, len), to); w.setUint32(e + 8, to); to += (len + 3) & ~3; }
    out.push(u.buffer);
  }
  return out;
}

/** A copy of a font file whose character table names only its best part, or null if there is none. A font can hold several, and opentype.js takes one it cannot read in many Mac fonts (Menlo, Times, Courier). */
export function plainCmap(buf) {
  const v = new DataView(buf), n = v.getUint16(4); let at = 0; for (let i = 0; i < n; i++) if (tag(v, 12 + i * 16) === 'cmap') at = v.getUint32(12 + i * 16 + 8); if (!at) return null;
  let best = null, top = 0; for (let i = 0, k = v.getUint16(at + 2); i < k; i++) {
    const r = at + 4 + i * 8, pf = v.getUint16(r), en = v.getUint16(r + 2), off = v.getUint32(r + 4), fmt = v.getUint16(at + off); if (fmt !== 4 && fmt !== 12) continue;
    const score = (pf === 3 && (en === 1 || en === 10)) || (pf === 0 && en !== 5) ? 2 + (fmt === 12) : pf === 3 && en === 0 ? 1 : 0; if (score > top) { top = score; best = [pf, pf === 0 ? 3 : en, off]; }
  }
  if (!best) return null; const out = buf.slice(0), w = new DataView(out); w.setUint16(at + 2, 1); w.setUint16(at + 4, best[0]); w.setUint16(at + 6, best[1]); w.setUint32(at + 8, best[2]); return out;
}

/** The name in the font list and which style of it a file is. Styles other than bold and italic (Light, Medium...) are fonts of their own. */
export function faceName(family, style) {
  const s = String(style || '').trim(), t = s.toLowerCase(); if (/^(regular|normal|roman|book|standard|plain|)$/.test(t)) return { name: family, bold: false, italic: false };
  if (/^(bold ?)?(italic|oblique)?$/.test(t)) return { name: family, bold: t.startsWith('bold'), italic: /italic|oblique/.test(t) };
  const italic = /\s*(italic|oblique)$/i.test(s), rest = s.replace(/\s*(italic|oblique)$/i, '').trim(); return { name: family.toLowerCase().endsWith(rest.toLowerCase()) ? family : `${family} ${rest}`, bold: false, italic };
}
const said = (font, key) => { for (const p of ['windows', 'unicode', 'macintosh']) { const T = font.names?.[p]?.[key]; const t = T && (T.en || Object.values(T)[0]); if (t && String(t).trim()) return String(t).trim(); } return null; };
const hasLetters = (font) => { const n = Math.min(font.glyphs.length, 400); for (let i = 1; i < n; i++) if (font.glyphs.get(i).getPath(0, 0, 100).commands.length > 2) return true; return false; };

/** The usable fonts in a file: [{ name, bold, italic, data, font }]. Throws, in words for the user, when there is none. */
export function readFontFile(buf, file) {
  if (buf.byteLength < 12) throw new Error('it is not a font file.'); const kind = tag(new DataView(buf), 0);
  if (kind === 'wOF2') throw new Error('it is a WOFF2 web font. Use the TTF or OTF file of the same font.');
  if (!['\0\x01\0\0', 'true', 'typ1', 'OTTO', 'wOFF', 'ttcf'].includes(kind)) throw new Error('it is not a font file (TTF, OTF, TTC or WOFF).');
  let parts; try { parts = kind === 'ttcf' ? splitCollection(buf) : [buf]; } catch { throw new Error('the file is damaged or incomplete.'); }
  const out = []; let why = null;
  for (let data of parts) {
    try { let font; try { font = opentype.parse(data); } catch (e) { const d = kind === 'wOFF' ? null : plainCmap(data); if (!d) throw e; data = d; font = opentype.parse(d); } if (!hasLetters(font)) { why = 'its letters are pictures, not outlines.'; continue; } const F = faceName(said(font, 'fontFamily') || file.replace(/\.\w+$/, ''), said(font, 'fontSubfamily')); if (F.name.startsWith('.')) F.name = F.name.slice(1); out.push({ ...F, data, font }); }
    catch (e) { console.warn(file, e); why ||= 'the file is damaged, or of a kind that cannot be read.'; }
  }
  if (!out.length) throw new Error(why); return out;
}

// ---------- kept on this device ----------
const NAME = '2dcadcam-fonts';
const open = () => new Promise((ok, no) => { const r = indexedDB.open(NAME, 1); r.onupgradeneeded = () => { r.result.createObjectStore('face', { keyPath: 'id' }); r.result.createObjectStore('data'); }; r.onsuccess = () => ok(r.result); r.onerror = () => no(r.error); });
const tx = async (mode, work) => { const db = await open(); try { return await new Promise((ok, no) => { const t = db.transaction(['face', 'data'], mode); const out = work(t.objectStore('face'), t.objectStore('data')); t.oncomplete = () => ok(out?.result); t.onerror = t.onabort = () => no(t.error); }); } finally { db.close(); } };
/** What is kept: [{ id, name, bold, italic }], without the files themselves. */
export const keptFaces = () => tx('readonly', (f) => f.getAll());
export const keptData = (id) => tx('readonly', (_, d) => d.get(id));
export const keepFaces = (list) => tx('readwrite', (f, d) => { for (const { id, name, bold, italic, data } of list) { f.put({ id, name, bold, italic }); d.put(data, id); } });
export const dropFaces = (ids) => tx('readwrite', (f, d) => { for (const id of ids) { f.delete(id); d.delete(id); } });
