// The Library: one folder the person chooses on their own computer or iPad, holding the parts and assemblies they keep
// for later work (opening them, or inserting them into assemblies). The iPad and Mac apps and serve.py on a PC answer
// the lib* requests with their own folder window; a browser without them uses its own folder access where it has one.
// The page never names a path: only the chosen folder, then files in it by plain name.
import { serverFilesReady } from './localfiles.js';

const KEY = '2dcadcam.library'; // { name, token } for the apps and serve.py
const nativeFiles = () => window.webkit?.messageHandlers?.cad2dFiles;
const EXT = /\.(2dcad|2dasm)$/i;

async function post(what, body = {}) {
  const native = nativeFiles();
  if (native) { const j = await native.postMessage({ what, ...body }); if (j.error) throw Object.assign(new Error(j.error), { gone: !!j.gone }); return j; }
  const r = await fetch(`/api/${what}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const j = await r.json().catch(() => ({})); if (!r.ok) throw Object.assign(new Error(j.error || `The server answered ${r.status}`), { gone: r.status === 410 }); return j;
}
const saved = () => { try { return JSON.parse(localStorage.getItem(KEY) || 'null'); } catch { return null; } };

// ---- a browser's own folder access: the folder handle is kept in its own small store ----
const idb = (mode, fn) => new Promise((resolve, reject) => { const r = indexedDB.open('2dcadcam-library', 1); r.onupgradeneeded = () => r.result.createObjectStore('h'); r.onerror = () => reject(r.error); r.onsuccess = () => { const t = r.result.transaction('h', mode); const q = fn(t.objectStore('h')); t.oncomplete = () => resolve(q?.result); t.onerror = () => reject(t.error); }; });
const handleOf = () => idb('readonly', (s) => s.get('folder')).catch(() => null);
async function allowed(h, ask) { const o = { mode: 'readwrite' }; if ((await h.queryPermission?.(o)) === 'granted') return true; if (!ask) return false; return (await h.requestPermission?.(o)) === 'granted'; }

/** How this device reaches the Library: 'app' (the iPad or Mac app, or serve.py), 'browser', or null when it cannot. */
export async function libraryWay() { if (await serverFilesReady()) return 'app'; return typeof window.showDirectoryPicker === 'function' ? 'browser' : null; }

/** The Library folder chosen before, if any: { name }. */
export async function libraryFolder() { const way = await libraryWay(); if (way === 'app') { const s = saved(); return s?.token ? { name: s.name } : null; } if (way === 'browser') { const h = await handleOf(); return h ? { name: h.name } : null; } return null; }

/** Shows the folder window. Returns { name } or null if cancelled. */
export async function pickLibrary() {
  const way = await libraryWay(); if (!way) throw new Error('This browser cannot reach a folder on this computer. Use the 2DCAD app, or Chrome or Edge.');
  if (way === 'app') { const r = await post('libpick'); if (r.cancelled) return null; localStorage.setItem(KEY, JSON.stringify({ name: r.name, token: r.token })); return { name: r.name }; }
  let h; try { h = await window.showDirectoryPicker({ id: '2dcadcam-library', mode: 'readwrite' }); } catch (e) { if (e.name === 'AbortError') return null; throw e; }
  await idb('readwrite', (s) => s.put(h, 'folder')); return { name: h.name };
}

/** The parts and assemblies in the Library: { name, files: [{ name, mtime }] }. ask: may show the browser's permission question. */
export async function listLibrary(ask = true) {
  const way = await libraryWay();
  if (way === 'app') { const s = saved(); if (!s?.token) return null; const r = await post('liblist', { token: s.token }); return { name: r.name || s.name, files: r.files || [] }; }
  if (way !== 'browser') return null; const h = await handleOf(); if (!h) return null;
  if (!(await allowed(h, ask))) throw Object.assign(new Error('The browser has not been allowed into the Library folder yet.'), { needsAsk: true });
  const files = []; for await (const [name, e] of h.entries()) if (e.kind === 'file' && EXT.test(name)) { const f = await e.getFile(); files.push({ name, mtime: f.lastModified / 1000 }); }
  files.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' })); return { name: h.name, files };
}

/** One file from the Library: { file (a File), handle?, serverFile? }, ready for app.openFile, which keeps it linked so Save writes back to it. */
export async function readLibrary(name) {
  const way = await libraryWay();
  if (way === 'app') { const s = saved(); const r = await post('libread', { token: s?.token, name }); return { file: new File([r.text], r.name), serverFile: r.token ? { token: r.token, name: r.name } : null }; }
  const h = await handleOf(); if (!h || !(await allowed(h, true))) throw new Error('The Library folder cannot be reached.'); const fh = await h.getFileHandle(name); return { file: await fh.getFile(), handle: fh };
}

/** Writes a part or assembly into the Library under this name (a new file, or over the old one). Returns { name, handle?, serverFile? }. */
export async function writeLibrary(name, text) {
  const way = await libraryWay();
  if (way === 'app') { const s = saved(); const r = await post('libsave', { token: s?.token, name, text }); return { name: r.name, serverFile: r.token ? { token: r.token, name: r.name } : null }; }
  const h = await handleOf(); if (!h || !(await allowed(h, true))) throw new Error('The Library folder cannot be reached.');
  const fh = await h.getFileHandle(name, { create: true }); const w = await fh.createWritable(); await w.write(text); await w.close(); return { name, handle: fh };
}
