// Text from real font files: the letters' own curves, flattened finely enough to stay smooth when zoomed, instead of a
// traced picture. The fonts are open-licence and stored with the app (vendor/fonts), so this works with no internet.
import * as opentype from '../../vendor/opentype.module.js';
import ClipperLib from '../../vendor/clipper.module.js';
import { keptData } from '../io/fontread.js';

export const FONT_LIST = [
  { name: 'Roboto', file: 'roboto', bold: true, sub: ['latin', 'latin-ext', 'cyrillic'] },
  { name: 'Open Sans', file: 'open-sans', bold: true, sub: ['latin', 'latin-ext', 'cyrillic'] },
  { name: 'Lato', file: 'lato', bold: true, sub: ['latin', 'latin-ext'] },
  { name: 'Montserrat', file: 'montserrat', bold: true, sub: ['latin', 'latin-ext', 'cyrillic'] },
  { name: 'Raleway', file: 'raleway', bold: true, sub: ['latin', 'latin-ext', 'cyrillic'] },
  { name: 'Oswald', file: 'oswald', bold: true, sub: ['latin', 'latin-ext', 'cyrillic'] },
  { name: 'Merriweather', file: 'merriweather', bold: true, sub: ['latin', 'latin-ext', 'cyrillic'] },
  { name: 'Playfair Display', file: 'playfair-display', bold: true, sub: ['latin', 'latin-ext', 'cyrillic'] },
  { name: 'Roboto Mono', file: 'roboto-mono', bold: true, sub: ['latin', 'latin-ext', 'cyrillic'] },
  { name: 'Bebas Neue', file: 'bebas-neue', bold: false, sub: ['latin', 'latin-ext'] },
  { name: 'Pacifico', file: 'pacifico', bold: false, sub: ['latin', 'latin-ext', 'cyrillic'] },
  { name: 'Allerta Stencil', file: 'allerta-stencil', bold: false, sub: ['latin'] },
];
export const DEFAULT_FONT = 'Roboto';

const cache = new Map(); // "name|bold" -> parsed fonts, or a promise while they load
const keyOf = (name, bold) => `${name}|${bold ? 1 : 0}`;
const entry = (name) => FONT_LIST.find((f) => f.name === name) || FONT_LIST[0];

// ---------- the user's own fonts (io/fontread.js reads and keeps them) ----------
const own = new Map(); // name -> its styles, [{ id, name, bold, italic }]
export const ownFonts = () => [...own.keys()].sort((a, b) => a.localeCompare(b));
export const hasFont = (name) => !name || own.has(name) || FONT_LIST.some((f) => f.name === name);
/** The names to choose from, the user's own first; also the one a text has now, when it is not on this device. */
export const fontNames = (now) => [...(hasFont(now) ? [] : [now]), ...ownFonts(), ...FONT_LIST.map((f) => f.name)];
/** Adds styles read from files (or the list kept on the device, without the files). A style that is there already is replaced. A name 2DCAD has itself gets "(own)", so parts made with 2DCAD's font do not change. */
export function addOwnFonts(faces) {
  return faces.map((f) => {
    const name = FONT_LIST.some((x) => x.name.toLowerCase() === f.name.toLowerCase()) ? `${f.name} (own)` : f.name; const a = { ...f, name, bold: !!f.bold, italic: !!f.italic }; a.id = `${name}|${+a.bold}|${+a.italic}`; const { data, font, ...plain } = a;
    own.set(name, [...(own.get(name) || []).filter((x) => x.id !== a.id), plain]); cache.delete('own|' + a.id); if (font) cache.set('own|' + a.id, styled([font], a)); return a;
  });
}
/** Takes a font out of the list; returns the ids of its styles. */
export function removeOwnFont(name) { const ids = (own.get(name) || []).map((f) => f.id); own.delete(name); for (const id of ids) cache.delete('own|' + id); return ids; }
const styled = (fonts, f) => Object.assign(fonts, { italic: f.italic });
/** The style nearest to what is asked: bold first, then italic (which can be made by leaning the letters). */
const nearest = (name, bold, italic) => own.get(name).slice().sort((a, b) => ((a.bold !== !!bold) - (b.bold !== !!bold)) * 2 + ((a.italic !== !!italic) - (b.italic !== !!italic)))[0];
/** Letters of the text that the font does not have. */
export const missingLetters = (fonts, text) => [...new Set([...String(text)].filter((ch) => /\S/.test(ch) && !fonts.some((f) => glyphOf(f, ch))))];
/** A character's number in a font, 0 when it has none. Symbol fonts keep theirs at F000. */
const glyphOf = (f, ch) => f.charToGlyphIndex(ch) || (ch.codePointAt(0) < 256 ? f.charToGlyphIndex(String.fromCharCode(0xf000 + ch.codePointAt(0))) : 0) || 0;

/** Parsed font files for a family, or null until they have loaded (loading starts on the first call). */
export function fontsReady(name, bold, onLoaded, italic = false) {
  if (own.has(name)) {
    const f = nearest(name, bold, italic), id = 'own|' + f.id, have = cache.get(id); if (Array.isArray(have)) return have;
    if (!have) { const p = keptData(f.id).then((data) => { const fonts = styled([opentype.parse(data)], f); if (cache.get(id) === p) cache.set(id, fonts); return fonts; }).catch((e) => { console.warn(name, e); if (cache.get(id) === p) cache.delete(id); return []; }); cache.set(id, p); }
    if (onLoaded) cache.get(id).then(onLoaded); return null;
  }
  const F = entry(name); const useBold = bold && F.bold; const k = keyOf(F.name, useBold); const got = cache.get(k);
  if (Array.isArray(got)) return got;
  if (!got) {
    const base = new URL(`../../vendor/fonts/`, import.meta.url).href;
    const p = Promise.all(F.sub.map(async (s) => { const r = await fetch(`${base}${F.file}-${s}-${useBold ? 700 : 400}-normal.woff`); if (!r.ok) return null; return opentype.parse(await r.arrayBuffer()); })).then((list) => { const fonts = list.filter(Boolean); cache.set(k, fonts); return fonts; }).catch(() => { cache.delete(k); return []; });
    cache.set(k, p);
  }
  if (onLoaded) Promise.resolve(cache.get(k)).then(onLoaded);
  return null;
}

/** Curves of a path as closed polylines, tol = largest distance from the true curve. */
function flatten(cmds, tol) {
  const loops = []; let cur = null, x = 0, y = 0;
  const steps = (dev) => Math.max(1, Math.min(48, Math.ceil(Math.sqrt(dev / tol))));
  for (const c of cmds) {
    if (c.type === 'M') { if (cur && cur.length > 2) loops.push(cur); cur = [[c.x, c.y]]; x = c.x; y = c.y; }
    else if (c.type === 'L') { cur.push([c.x, c.y]); x = c.x; y = c.y; }
    else if (c.type === 'Q') { const dev = Math.hypot(x - 2 * c.x1 + c.x, y - 2 * c.y1 + c.y) / 4; const n = steps(dev); for (let i = 1; i <= n; i++) { const t = i / n, u = 1 - t; cur.push([u * u * x + 2 * u * t * c.x1 + t * t * c.x, u * u * y + 2 * u * t * c.y1 + t * t * c.y]); } x = c.x; y = c.y; }
    else if (c.type === 'C') { const dev = 0.75 * Math.max(Math.hypot(x - 2 * c.x1 + c.x2, y - 2 * c.y1 + c.y2), Math.hypot(c.x1 - 2 * c.x2 + c.x, c.y1 - 2 * c.y2 + c.y)); const n = steps(dev); for (let i = 1; i <= n; i++) { const t = i / n, u = 1 - t; const a = u * u * u, b = 3 * u * u * t, d = 3 * u * t * t, e = t * t * t; cur.push([a * x + b * c.x1 + d * c.x2 + e * c.x, a * y + b * c.y1 + d * c.y2 + e * c.y]); } x = c.x; y = c.y; }
    else if (c.type === 'Z') { if (cur && cur.length > 2) loops.push(cur); cur = null; }
  }
  if (cur && cur.length > 2) loops.push(cur);
  return loops;
}

/** Outlines of the text from parsed fonts, starting at (0, 0) on the first baseline, y up. Overlaps between strokes and joined script letters are merged. */
export function outlineText(fonts, text, h, o = {}) {
  if (!fonts?.length || !text?.trim()) return []; const tol = h / 1500; const raw = [];
  String(text).split('\n').forEach((line, row) => {
    let x = 0, prev = null; const baseY = row * h * 1.2;
    for (const ch of line) {
      const font = fonts.find((f) => glyphOf(f, ch)) || fonts[0]; const g = font.glyphs.get(glyphOf(font, ch)); const scale = h / font.unitsPerEm;
      if (prev && prev.font === font) x += font.getKerningValue(prev.g, g) * scale;
      for (const l of flatten(g.getPath(x, baseY, h).commands, tol)) raw.push(l.map(([px, py]) => [px + (o.italic && !fonts.italic ? 0.2 * (baseY - py) : 0), -py]));
      x += g.advanceWidth * scale; prev = { font, g };
    }
  });
  if (!raw.length) return [];
  const S = 2e5 / h; const c = new ClipperLib.Clipper(); c.AddPaths(raw.map((l) => l.map(([px, py]) => ({ X: Math.round(px * S), Y: Math.round(py * S) }))), ClipperLib.PolyType.ptSubject, true); const out = []; c.Execute(ClipperLib.ClipType.ctUnion, out, ClipperLib.PolyFillType.pftNonZero, ClipperLib.PolyFillType.pftNonZero);
  return out.filter((l) => l.length > 2).map((l) => l.map((q) => [q.X / S, q.Y / S]));
}
