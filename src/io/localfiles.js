// Opening and saving through the app's own server on this PC (serve.py), for browsers that refuse to link a page to a
// file. The server shows this PC's Open and Save windows and hands back a token for the chosen file, so Save can write
// to it from then on with no window, also after a refresh. Elsewhere (an iPad, a server without this) it is simply not
// available and the browser's own ways are used.
let known = null;
/* In the iPad app the same requests go to the app itself (FileWindows in App.swift), which shows the iPad's own windows. */
const nativeFiles = () => window.webkit?.messageHandlers?.cad2dFiles;
export const inIPadApp = () => !!nativeFiles();

async function post(what, body = {}) {
  const native = nativeFiles();
  if (native) { const j = await native.postMessage({ what, ...body }); if (j.error) throw Object.assign(new Error(j.error), { gone: !!j.gone }); return j; }
  const r = await fetch(`/api/${what}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const j = await r.json().catch(() => ({})); if (!r.ok) throw Object.assign(new Error(j.error || `The server answered ${r.status}`), { gone: r.status === 410 }); return j;
}
export function serverFilesReady() {
  if (nativeFiles()) return Promise.resolve(true);
  if (!known) known = ['localhost', '127.0.0.1'].includes(location.hostname) ? post('ping').then((j) => !!j.ok).catch(() => false) : Promise.resolve(false);
  return known;
}
export const serverOpen = () => post('open');
/** The file in an answer of open, read or near: its text, or its bytes (`data`, base64) when it is not text (an STL). */
export const fileOf = (r) => new File([r.data != null ? Uint8Array.from(atob(r.data), (c) => c.charCodeAt(0)) : r.text], r.name);
export const serverRead = (token) => post('read', { token });
/** A part of an assembly by name in the assembly's own folder (the assembly's own file token): { name, text, token }. With `rel` ('sub/Nut.2dcad') only exactly there. */
export const serverNear = (token, name, rel = null) => post('near', { token, name, ...(rel ? { rel } : {}) });
/** Every file this app has a link to with this name (one token per file): { tokens }. */
export const serverSameName = (name) => post('samename', { name });
/** Shows a linked file in the Files app (iPad), Finder (Mac) or Explorer (Windows). */
export const serverReveal = (token) => post('reveal', { token });
/** Windows: the app's window is Edge's, so a link would open there; the launcher opens the maker's page in the user's own browser instead. */
export const serverHasCoffee = () => (nativeFiles() || !['localhost', '127.0.0.1'].includes(location.hostname) ? Promise.resolve(false) : post('ping').then((j) => !!j.coffee).catch(() => false));
export const serverCoffee = () => post('coffee');
export const serverSave = (token, text) => post('save', { token, text });
export const serverSaveAs = (name, ext, text) => post('saveas', { name, ext, text });
/** The Save As window with every file type. Nothing is written yet: serverWriteBlob does that once the file is ready. */
export const serverPick = (name, types) => post('pick', { name, ext: types[0].exts[0], types: types.map((t) => [t.label.replace(/ \(\*[^)]*\)$/, ''), /* the window adds the endings itself */ t.exts.map((e) => `*${e}`).join(' ')]) });
const base64Of = (blob) => new Promise((resolve, reject) => { const r = new FileReader(); r.onload = () => resolve(String(r.result).split(',')[1] || ''); r.onerror = () => reject(r.error); r.readAsDataURL(blob); });
export const serverWriteBlob = async (token, blob) => post('save', { token, data: await base64Of(blob) });
/** iPad and Mac apps: a picture straight into the Photos library. */
export const nativeSavePhoto = async (name, blob) => post('savephoto', { name, data: await base64Of(blob) });
/** iPad app: Save As into a folder chosen in Files, so the app can say when the name is already there before it writes. */
let folders = null;
export const nativeFolderSaves = () => { if (!nativeFiles()) return Promise.resolve(false); if (!folders) folders = post('ping').then((j) => !!j.folders).catch(() => false); return folders; };
/** iPad app: several part files picked at once: { files: [{ name, text, token }] } or { cancelled }. */
export const nativeOpenMany = (near, all = false) => post('openmany', { ...(near ? { near } : {}), ...(all ? { all: true } : {}) });
export const nativePickFolder = (near) => post('pickfolder', near ? { near } : {});
export const nativeExists = (token, name) => post('exists', { token, name }).then((j) => !!j.exists);
export const nativeFolderWrite = async (token, name, blob) => post('folderwrite', { token, name, data: await base64Of(blob) });
/** iPad app only: the iPad's save window for a file that is already built. */
export const nativeSaveAs = async (name, blob) => post('saveas', { name, data: await base64Of(blob) });
/** iPad app: the person picks an existing file in Files and it is written over in place (Google Drive's Save window keeps the old file and adds "name (1)" instead of replacing). */
export const nativeReplacePick = async (ext, blob) => post('pickreplace', { ext, data: await base64Of(blob) });
/** iPad app: removes a linked file (the extra "name (1)" copy, once the old file has been replaced). */
export const nativeRemove = (token) => post('remove', { token });
