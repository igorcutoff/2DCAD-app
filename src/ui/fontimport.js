// Import Font and Remove Font in the Sketch Text panel. Reading and keeping the files is in io/fontread.js.
import { alertBox, confirmBox, toast } from './widgets.js';
import { readFontFile, keepFaces, dropFaces, keptFaces, FONT_EXTS } from '../io/fontread.js';
import { addOwnFonts, removeOwnFont, ownFonts } from '../sketch/textfonts.js';

const esc = (t) => String(t).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
const LARGEST = 60e6;

/** At the start: the fonts kept on this device join the list. */
export async function loadOwnFonts() { if (typeof indexedDB === 'undefined') return; try { addOwnFonts(await keptFaces()); } catch (e) { console.warn('own fonts:', e); } }

/** Font files into the list. Returns the name of the first new font, or null. */
export async function importFontFiles(files) {
  const faces = [], bad = [];
  for (const f of files) { try { if (f.size > LARGEST) throw new Error('it is larger than 60 MB.'); faces.push(...readFontFile(await f.arrayBuffer(), f.name)); } catch (e) { bad.push(`${esc(f.name)}: ${esc(e.message)}`); } }
  let first = null;
  if (faces.length) {
    const added = addOwnFonts(faces); const names = [...new Set(added.map((a) => a.name))]; first = (added.find((a) => !a.bold && !a.italic) || added[0]).name; let kept = true;
    try { await keepFaces(added); } catch (e) { kept = false; console.warn('keeping fonts:', e); }
    globalThis.cad2dLog?.(`fonts imported: ${names.length}, ${added.length} styles, kept ${kept}`);
    if (!kept) alertBox('Import Font', `The font works now, but it could not be stored on this device, so it will be gone when 2DCAD closes.`); else toast(names.length === 1 ? `Font imported: ${names[0]}` : `${names.length} fonts imported: ${names.slice(0, 3).join(', ')}${names.length > 3 ? '...' : ''}`, 4000);
  }
  if (bad.length) await alertBox('Import Font', `Not imported:<br>${bad.join('<br>')}`, 'error'); return first;
}
/** Asks for font files (several at once: a font's bold and italic are often files of their own). */
export async function pickFonts() {
  const inp = document.createElement('input'); inp.type = 'file'; inp.accept = FONT_EXTS.join(','); inp.multiple = true; inp.style.display = 'none'; document.body.appendChild(inp);
  const files = await new Promise((ok) => { inp.onchange = () => ok([...inp.files]); inp.addEventListener('cancel', () => ok([])); inp.click(); }); inp.remove(); return files.length ? importFontFiles(files) : null;
}
/** Takes a font out of 2DCAD, after a question. Returns true when it is gone. */
export async function removeFont(name) {
  if (!ownFonts().includes(name) || !await confirmBox('Remove Font', `Remove the font ${esc(name)} from 2DCAD?<br><br>Texts already made with it keep their letters. To change such a text later, import the font again or choose another one. Your own font file is not touched.`, 'Remove', 'Cancel')) return false;
  const ids = removeOwnFont(name); try { await dropFaces(ids); } catch (e) { console.warn('removing a font:', e); } toast(`Font removed: ${name}`); return true;
}
