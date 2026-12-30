// File > Open / Save / Save As, following the SOLIDWORKS workflow:
//  - Save writes the part back to the file it came from; a part that was never saved goes to Save As.
//  - Save As shows the Windows "Save As" dialog with a "Save as type" list (2DCAD Part, STEP, STL).
//    Saving as a non-native type is an export: the open part keeps its own name and file (as in SOLIDWORKS).
//  - Export options (Tools > Options > Export) per format; STL shows its triangle count / size before saving.
//  - Open shows the Windows "Open" dialog with a file-type filter; STEP opens as a new part.
//  - New / Open / closing the tab with unsaved changes asks "Save changes to <part>?".
// Uses the File System Access API (Chrome / Edge) for real Windows dialogs; other browsers get an in-app
// Save As dialog and a download.
import { dialog, alertBox, toast } from '../ui/widgets.js';
import { serverFilesReady, serverOpen, fileOf, serverRead, serverSave, serverSaveAs, serverPick, serverWriteBlob, inIPadApp, nativeSaveAs, nativeReplacePick, nativeRemove, nativeFolderSaves, nativeOpenMany } from './localfiles.js';
import { icon } from '../ui/icons.js';
import { partSig } from '../asm/asmdoc.js';

export const SAVE_TYPES = [
  { id: '2dcad', label: '2DCAD Part (*.2dcad)', exts: ['.2dcad'], mime: 'application/json', native: true },
  { id: 'step', label: 'STEP AP214/AP242 (*.step;*.stp)', exts: ['.step', '.stp'], mime: 'application/step' },
  { id: 'stl', label: 'STL (*.stl)', exts: ['.stl'], mime: 'model/stl' },
  { id: 'dxf', label: 'DXF (*.dxf)', exts: ['.dxf'], mime: 'image/vnd.dxf', flow: 'dxf' },
];
// assemblies save to their own native type; STEP and STL export the positioned bodies
const ASM_SAVE_TYPES = [{ id: '2dasm', label: '2DCAD Assembly (*.2dasm)', exts: ['.2dasm'], mime: 'application/json', native: true }, SAVE_TYPES[1], SAVE_TYPES[2]];
const typesOf = (app) => (app.doc.isAssembly ? ASM_SAVE_TYPES : SAVE_TYPES);
const OPEN_TYPES = [
  { description: 'All 2DCAD files (*.2dcad;*.2dasm;*.step;*.stp;*.dxf;*.stl)', accept: { 'application/octet-stream': ['.2dcad', '.2dasm', '.step', '.stp', '.dxf', '.stl'] } },
  { description: '2DCAD Part (*.2dcad)', accept: { 'application/json': ['.2dcad'] } },
  { description: '2DCAD Assembly (*.2dasm)', accept: { 'application/json': ['.2dasm'] } },
  { description: 'STEP AP203/AP214/AP242 (*.step;*.stp)', accept: { 'application/step': ['.step', '.stp'] } },
  { description: 'DXF drawing (*.dxf)', accept: { 'image/vnd.dxf': ['.dxf'] } },
  { description: 'STL mesh (*.stl)', accept: { 'model/stl': ['.stl'] } },
];
export const EXPORT_DEFAULTS = { stlBinary: true, stlUnit: 'Millimeters', stlInfo: true, stlNoTranslate: false, stepSchema: 'AP214', dxfUnit: 'Millimeters' };
const UNIT_SCALE = { Millimeters: 1, Centimeters: 0.1, Meters: 0.001, Inches: 1 / 25.4, Feet: 1 / 304.8 };
// "Use the Windows Save As dialog" can be turned off (Tools > Options > Export) when the browser blocks file editing
const useNativeDialogs = () => localStorage.getItem('2dcadcam.downloadOnly') !== '1';
const hasPicker = () => typeof window.showSaveFilePicker === 'function' && useNativeDialogs();
export const embeddedBrowser = () => /(^|[^a-z])(Claude|Electron)[/]/i.test(navigator.userAgent); /* a browser built into a desktop app */
const typeOfName = (app, n) => typesOf(app).find((t) => t.exts.some((e) => n.toLowerCase().endsWith(e)));

export function exportOptions(app) {
  if (!app.exportOpts) { try { app.exportOpts = { ...EXPORT_DEFAULTS, ...JSON.parse(localStorage.getItem('2dcadcam.export') || '{}') }; } catch { app.exportOpts = { ...EXPORT_DEFAULTS }; } }
  return app.exportOpts;
}
function storeExportOptions(app) { localStorage.setItem('2dcadcam.export', JSON.stringify(app.exportOpts)); }

// ---------------- writers ----------------
export async function buildFile(app, type, baseName) {
  if (type.native) await app.ensureBuilt?.(); /* held value changes are built before writing (plan 4.2.3) */ else await app.current?.(); /* what is exported is the part as it is now, not the one before a rebuild still running */
  const o = exportOptions(app); const bodies = app.ctx.bodies.filter((b) => !b.hidden);
  if (type.native) { const D = app.doc; if (D.isAssembly) await app.partSolidsDone?.(D); if (D.isAssembly && app.asm) await app.asm.writeParts(D); /* the parts edited in the assembly go into their own files first */ const j = D.fileJSON ? D.fileJSON() : D.toJSON(); if (D.withNewVersion) { D.pendingVersions = D.withNewVersion(); j.versions = D.pendingVersions; } if (!D.isAssembly && app.solidsFor) { const S = await app.solidsFor(D, j); if (S) j.solids = S; } D._builtSig = partSig(j); /* the finished solids, so opening needs no rebuild (plan 5.1) */ return new Blob([JSON.stringify(j, null, 1)], { type: type.mime }); } // a part file carries its last saved versions
  if (!bodies.length) throw new Error('There is no solid body to export.');
  if (type.id === 'step') { const { stepFile } = await import('./stepexact.js'); const r = await stepFile(app, bodies, baseName, o.stepSchema); const blob = new Blob([r.text], { type: type.mime }); if (!r.exact) { blob.note = 'A body has no exact solid, so its cones, spheres and free-form faces were written as small flat facets.'; app.toast?.(blob.note, 6000); } return blob; } /* exact solids (plan 3.1.5) */
  if (type.id === 'stl') return stlBlob(bodies, baseName, o);
  throw new Error('Unknown file type');
}
function stlTriangles(bodies, o) {
  const s = UNIT_SCALE[o.stlUnit] ?? 1; let n = 0; for (const b of bodies) n += b.geom.attributes.position.count / 3;
  const P = new Float32Array(n * 9); let k = 0; let mx = Infinity, my = Infinity, mz = Infinity;
  for (const b of bodies) { const a = b.geom.attributes.position.array; for (let i = 0; i < a.length; i += 3) { P[k] = a[i] * s; P[k + 1] = a[i + 1] * s; P[k + 2] = a[i + 2] * s; mx = Math.min(mx, P[k]); my = Math.min(my, P[k + 1]); mz = Math.min(mz, P[k + 2]); k += 3; } }
  if (!o.stlNoTranslate && n) for (let i = 0; i < P.length; i += 3) { P[i] -= mx; P[i + 1] -= my; P[i + 2] -= mz; } // positive space, as SOLIDWORKS does by default
  return { P, n };
}
function stlBlob(bodies, name, o) {
  const { P, n } = stlTriangles(bodies, o);
  const nrm = (i) => { const ux = P[i + 3] - P[i], uy = P[i + 4] - P[i + 1], uz = P[i + 5] - P[i + 2], vx = P[i + 6] - P[i], vy = P[i + 7] - P[i + 1], vz = P[i + 8] - P[i + 2]; const x = uy * vz - uz * vy, y = uz * vx - ux * vz, z = ux * vy - uy * vx; const l = Math.hypot(x, y, z) || 1; return [x / l, y / l, z / l]; };
  if (o.stlBinary) {
    const buf = new ArrayBuffer(84 + n * 50); const dv = new DataView(buf); const head = `2DCAD ${name}`.slice(0, 79); for (let i = 0; i < head.length; i++) dv.setUint8(i, head.charCodeAt(i) & 0x7f);
    dv.setUint32(80, n, true); let off = 84;
    for (let t = 0; t < n; t++) { const i = t * 9; const N = nrm(i); for (const v of N) { dv.setFloat32(off, v, true); off += 4; } for (let k = 0; k < 9; k++) { dv.setFloat32(off, P[i + k], true); off += 4; } dv.setUint16(off, 0, true); off += 2; }
    return new Blob([buf], { type: 'model/stl' });
  }
  const L = [`solid ${name}`]; const f = (x) => x.toExponential(6);
  for (let t = 0; t < n; t++) { const i = t * 9; const N = nrm(i); L.push(`  facet normal ${f(N[0])} ${f(N[1])} ${f(N[2])}`, '    outer loop'); for (let k = 0; k < 3; k++) L.push(`      vertex ${f(P[i + k * 3])} ${f(P[i + k * 3 + 1])} ${f(P[i + k * 3 + 2])}`); L.push('    endloop', '  endfacet'); }
  L.push(`endsolid ${name}`); return new Blob([L.join('\n') + '\n'], { type: 'model/stl' });
}
const kb = (bytes) => (bytes < 1024 * 1024 ? `${Math.max(1, Math.round(bytes / 1024))} KB` : `${(bytes / 1024 / 1024).toFixed(2)} MB`);

/** STL info before saving (System Options > Export > STL "Show STL info before file saving"). */
async function confirmStl(app, blob) {
  const o = exportOptions(app); if (!o.stlInfo) return true; const n = app.ctx.bodies.filter((b) => !b.hidden).reduce((s, b) => s + b.geom.attributes.position.count / 3, 0);
  const body = document.createElement('div');
  body.innerHTML = `<div style="display:flex;gap:10px">${icon('info', 28)}<table class="pm-table" style="min-width:230px"><tr><td>Number of triangles</td><td>${n.toLocaleString()}</td></tr><tr><td>File size</td><td>${kb(blob.size)}</td></tr><tr><td>Output as</td><td>${o.stlBinary ? 'Binary' : 'ASCII'}</td></tr><tr><td>Unit</td><td>${o.stlUnit}</td></tr></table></div><div style="margin-top:8px">Do you want to save the STL file?</div><label style="display:block;margin-top:6px"><input type="checkbox" id="stl-noshow"> Do not show this message again</label>`;
  const r = await dialog({ title: 'Save as STL', icon: 'save', body, width: 360, buttons: [{ label: 'Yes', def: true, value: (d) => ({ ok: true, hide: d.querySelector('#stl-noshow').checked }) }, { label: 'No', value: (d) => ({ ok: false, hide: d.querySelector('#stl-noshow').checked }) }] });
  if (r?.hide) { o.stlInfo = false; storeExportOptions(app); }
  return !!r?.ok;
}

/**
 * Open a writer on a picked file. Must run straight after the Windows dialog: Edge/Chrome only allow
 * createWritable() while the click that opened the dialog still counts as a user action, so building a large
 * STEP file first made the browser refuse ("not allowed by the user agent"). Returns null when refused.
 */
async function openWritable(handle) {
  try { return await handle.createWritable(); } catch (e) { if (e.name !== 'NotAllowedError' && e.name !== 'SecurityError') throw e; }
  try { if (handle.requestPermission && (await handle.requestPermission({ mode: 'readwrite' })) === 'granted') return await handle.createWritable(); } catch { /* refused */ }
  return null;
}
async function writeHandle(handle, blob, writer) {
  let w = writer || (await openWritable(handle));
  if (!w) { // ask once more from a button click (a fresh user action), otherwise download it under the same name
    const r0 = await dialog({ title: 'Save', icon: 'save', width: 470, body: `<div style="display:flex;gap:10px">${icon('warning', 28)}<div>The browser did not allow writing to <b>${handle.name}</b>.<br><br>This happens when <b>File editing</b> is blocked for this site. In Edge: click the icon left of the address bar &rsaquo; <b>Permissions for this site</b> &rsaquo; <b>File editing</b> &rsaquo; <b>Allow</b>, then click <b>Retry</b>.<br><br>Or click <b>Download</b> to save the file to your Downloads folder.<br><label style="display:block;margin-top:8px"><input type="checkbox" id="dl-always"> Always save to the Downloads folder (skip the Windows Save As dialog)</label></div></div>`, buttons: [{ label: 'Retry', def: true, value: (d) => ({ r: 'retry', always: d.querySelector('#dl-always').checked }) }, { label: 'Download', value: (d) => ({ r: 'download', always: d.querySelector('#dl-always').checked }) }, { label: 'Cancel', value: null }] });
    const r = r0?.r; if (r0?.always) localStorage.setItem('2dcadcam.downloadOnly', '1');
    if (r === 'retry') w = await openWritable(handle);
    if (!w && (r === 'download' || r === 'retry')) { download(handle.name, blob); return 'download'; }
    if (!w) throw Object.assign(new Error('Cancelled'), { name: 'AbortError' });
  }
  await w.write(blob); await w.close(); return 'written';
}
/** An output file (PDF, DXF of a drawing): on the iPad the Files Save window, elsewhere a download. Returns false when cancelled. */
export async function saveOutput(name, blob) {
  if (inIPadApp()) { const r = await iPadExport(name, blob); return !r.cancelled; }
  download(name, blob); return true;
}
/** iPad: the Files Save window. Google Drive answers Replace there by keeping the old file and saving the new one as "name (1)": when that
 *  happens the person is asked to pick the old file, which is then written over in place, and the extra copy is removed.
 *  Returns { name, token? } of the file that holds the data, or { cancelled }. */
async function iPadExport(name, blob) {
  toast('Choose the place in Files, then tap Save', 3500);
  const r = await nativeSaveAs(name, blob); if (r.cancelled) return r;
  const got = String(r.name || ''), m = /^(.*?) ?\(\d+\)(\.[^.]*)?$/.exec(got);
  if (!m || got.toLowerCase() === name.toLowerCase() || `${m[1]}${m[2] || ''}`.toLowerCase() !== name.toLowerCase()) return r;
  globalThis.cad2dLog?.(`save as: asked for ${name}, Files saved ${got}`);
  const how = await dialog({ title: 'Save As', icon: 'save', width: 440, body: `<div>The old <b>${esc(name)}</b> was not replaced: it was saved as <b>${esc(got)}</b> next to it (Google Drive does this).</div><div class="pm-info" style="margin-top:6px">To replace the old file, tap it in the next window. ${esc(got)} is then removed.</div>`, buttons: [{ label: 'Replace the old file', def: true, value: 'pick' }, { label: 'Keep both', value: null }] });
  if (!how) return r;
  try {
    const ext = (/\.[^.]+$/.exec(name) || [''])[0]; const p = await nativeReplacePick(ext, blob); if (p.cancelled) return r;
    if (String(p.name).toLowerCase() === got.toLowerCase()) return p; // the new copy itself was picked: it already holds the data
    let removed = false; if (r.token) { try { await nativeRemove(r.token); removed = true; } catch (e) { globalThis.cad2dLog?.(`save as: ${got} could not be removed (${e.message})`); } }
    globalThis.cad2dLog?.(`save as: replaced ${p.name} in place${removed ? `, removed ${got}` : ''}`); toast(`Replaced ${p.name}${removed ? '' : `; ${got} is still there`}`, 4000); return p;
  } catch (e) { toast(`The old file could not be replaced (${e.message}); ${got} holds the new file`, 5000); return r; }
}
function download(name, blob) { const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 4000); }

/** After a native save: the part takes the new name / file, an export leaves it as it was. */
/** The computer's own Save or Open window comes from a separate program and can open behind the browser: say where to look. */
const windowNote = (kind) => toast(kind === 'save' ? 'Choose where to save in the Save window. If you cannot see it, it may be behind this window.' : 'Choose the file in the Open window. If you cannot see it, it may be behind this window.', 6000);
function afterSave(app, type, fileName, handle, serverFile = null) {
  if (type.native) { if (app.doc.pendingVersions) { app.doc.versions = app.doc.pendingVersions; app.doc.pendingVersions = null; } app.doc.name = fileName.replace(/\.(2dcad|2dasm)$/i, ''); app.doc.fileHandle = handle || null; app.doc.serverFile = serverFile; app.doc.fileName = fileName; app.doc.dirty = false; app.doc.fileSig = app.doc._builtSig; app.doc._builtSig = undefined; app.updateStatus(); app.tree.render(); app.autosave(); app.docs?.mark(app.doc); app.docs?.noteRecent(); if (serverFile && !app.doc.isAssembly) app.docs?.fileWritten?.(serverFile, app.doc).catch?.(() => {}); }
  toast(type.native ? `Saved ${fileName}` : `Exported ${fileName}`);
}

// ---------------- the Library (src/io/library.js) ----------------
/** The current document as its own file, built as Save builds it (with its saved versions): { text, ext }. */
export async function libraryFileText(app) { if (app.edit) app.exitSketch(true); const nat = typesOf(app)[0]; return { text: await (await buildFile(app, nat, app.doc.name)).text(), ext: nat.exts[0] }; }
/** After a write into the Library: the document is linked to that file, so Save goes on writing to it. */
export function libraryAfterSave(app, r) { afterSave(app, typesOf(app)[0], r.name, r.handle || null, r.serverFile || null); }

// ---------------- Save / Save As ----------------
export async function saveDoc(app) {
  if (app.edit) app.exitSketch(true);
  const ready = await serverFilesReady(); globalThis.cad2dLog?.(`save ${app.doc.name}: file link ${app.doc.serverFile ? String(app.doc.serverFile.token).slice(0, 12) + '… ' + app.doc.serverFile.name : 'none'}, file windows ${ready}, handle ${!!app.doc.fileHandle}`);
  if (ready) { // linked: straight to the file with no window. Not linked yet: this PC's Save window, once
    const nat = typesOf(app)[0]; const link = app.doc.serverFile;
    try {
      if (link && await fileChanged(link.token, app.doc.fileSig)) { const v = await askChanged(link.name); if (v === 'as') return saveAs(app); if (v !== 'over') return false; }
      let text = await (await buildFile(app, nat, app.doc.name)).text(); if (link && app.doc.isAssembly) text = await app.asm.placeParts(app.doc, link.token, text);
      if (link) { try { const r = await serverSave(link.token, text); globalThis.cad2dLog?.(`saved ${r.name}${r.path ? ' at ' + r.path : ''}`); afterSave(app, nat, r.name, null, link); return true; } catch (e) { if (!e.gone) throw e; if (!(await fileGone(link.name))) return false; return saveAs(app); } } // Save only ever writes over its own file: when that file is gone, say so, and Save As (with its overwrite question) is the person's choice
      if (await nativeFolderSaves()) return saveAs(app); /* never saved: Save As, as in SOLIDWORKS */
      const r = await serverSaveAs(app.doc.fileName || `${app.doc.name || 'Part1'}${nat.exts[0]}`, nat.exts[0], text); if (r.cancelled) return false; await placeSaved(app, r.token, text); afterSave(app, nat, r.name, null, { token: r.token, name: r.name }); return true;
    } catch (e) { alertBox('Save', `Unable to save ${app.doc.name}: ${e.message}`, 'error'); return false; }
  }
  if (!app.doc.fileHandle && typeof window.showSaveFilePicker !== 'function' && app.docs) { // Safari on an iPad or Mac can never write to a file: Save keeps it on this device, under Home > Recent Documents, with no window. Save As still puts a copy in Files
    const nat = typesOf(app)[0]; if (!app.doc.fileName && !app.docs.list.some((d) => d !== app.doc && d.name === app.doc.name)) app.doc.name = await app.docs.freeStoredName(app.doc); navigator.storage?.persist?.().catch?.(() => {});
    app.doc.stored = true; if (!app.doc.isAssembly) await app.solidsFor?.(app.doc, app.doc.toJSON()); /* kept with it on this device */ if (app.doc.withNewVersion) app.doc.versions = app.doc.withNewVersion(); const name = app.doc.fileName || `${app.doc.name}${nat.exts[0]}`; if (await app.docs.noteRecent(app.doc)) { afterSave(app, nat, name, null); toast(`Saved ${app.doc.name} on this device (Home > Recent Documents). File > Save As makes a copy in Files.`); return true; }
    app.doc.stored = false; alertBox('Save', 'This device has no room to keep it. Use File > Save As to save a copy in Files.', 'error'); return false;
  }
  const h = app.doc.fileHandle;
  if (h) { try { const writer = await openWritable(h).catch(() => null); if (!writer && embeddedBrowser()) return saveAs(app, null, null, { force: true, startIn: h }); /* this browser forgets its permission when the page reloads: choose the file once more instead of a warning */ const nat = typesOf(app)[0]; const how = await writeHandle(h, await buildFile(app, nat, app.doc.name), writer); afterSave(app, nat, h.name, how === 'written' ? h : null); return true; } catch (e) { if (e.name !== 'AbortError') alertBox('Save', `Unable to save ${h.name}: ${e.message}`, 'error'); return false; } }
  return saveAs(app, null, null, { force: !!app.doc.fileName }); /* it came from a file, so the file is what has to change, not a copy in Downloads */
}

/** Save found its file gone (moved, renamed or deleted): asks before anything else is written. */
/** An assembly just written to a new place: where its parts are from there is known only now, so it is written once more with that. */
async function placeSaved(app, token, text, blob = null) { if (!app.doc.isAssembly || !token || !app.asm?.placeParts) return; try { const was = text ?? await blob.text(); const now = await app.asm.placeParts(app.doc, token, was); if (now !== was) await serverSave(token, now); } catch (e) { globalThis.cad2dLog?.(`save ${app.doc.name}: the places of its parts were not written: ${e.message}`); } }
/** True when a linked file no longer holds what it held when it was last read or written here (`sig`): something else wrote to it. Not known, or not readable just now: false. */
export async function fileChanged(token, sig) { if (!token || !sig) return false; try { return partSig(JSON.parse((await serverRead(token)).text)) !== sig; } catch { return false; } }
const askChanged = (name) => dialog({ title: 'Save', icon: 'save', width: 470, body: `<div style="display:flex;gap:10px">${icon('warning', 28)}<div><b>${String(name).replace(/&/g, '&amp;').replace(/</g, '&lt;')}</b> was changed after it was opened here: from an assembly, another window or another device.<br><br><b>Save Over It</b> replaces those changes with what is on the screen. <b>Save As</b> keeps both.</div></div>`, buttons: [{ label: 'Save As...', def: true, value: 'as' }, { label: 'Save Over It', value: 'over' }, { label: 'Cancel', value: null }] });
async function fileGone(name) {
  return dialog({ title: 'Save', icon: 'save', width: 440, body: `<div style="display:flex;gap:10px">${icon('warning', 28)}<div><b>${esc(name)}</b> is no longer where it was saved (it was moved, renamed or deleted), so Save cannot write to it.<br><br>Click <b>Save As</b> to choose where to keep it.</div></div>`, buttons: [{ label: 'Save As...', def: true, value: true }, { label: 'Cancel', value: false }] }).then((v) => !!v);
}
const esc = (t) => String(t).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);

/** iPad app: Save As asks the name here, then the place in the Files "Save" window (folder choosing is greyed out for Google Drive, the Save window is not);
 *  that window itself asks before it replaces a file of the same name. The saved file stays linked, so Save writes it in place afterwards. */
/** Exported files the iPad app can write again (STL, STEP), per part and type: Google Drive adds a second file of the same name on every export instead of replacing, so a repeat Save As offers to write into the file saved before. */
const EXPORT_LINKS = '2dcadcam.exportLinks';
const exportLinks = () => { try { return JSON.parse(localStorage.getItem(EXPORT_LINKS) || '{}'); } catch { return {}; } };
const exportKey = (app, type) => `${app.doc?.name || ''}|${type.id}`;
function rememberExport(app, type, link) { try { const m = exportLinks(); if (link) m[exportKey(app, type)] = link; else delete m[exportKey(app, type)]; localStorage.setItem(EXPORT_LINKS, JSON.stringify(m)); } catch { /* not kept */ } }
async function iPadSaveAs(app, type, name, blob) { // straight to the Files Save window (iPadExport handles Google Drive's "name (1)")
  const r = await iPadExport(name, blob); if (r.cancelled) return false;
  afterSave(app, type, r.name, null, type.native && r.token ? { token: r.token, name: r.name } : null); return true;
}

/** Save Part (in External File): a part's file text, saved under a name and place the person chooses (asking before a file of that name is replaced).
 *  Returns { name, serverFile? , handle? } (serverFile or handle: the link that lets it be written again), or null when cancelled. */
export async function savePartFileAs(app, base, text) {
  const ext = '.2dcad'; const blob = new Blob([text], { type: 'application/octet-stream' });
  if (inIPadApp()) { // iPad: the name here, the place in the Files Save window (which works on Google Drive and asks before replacing)
    const v = await dialog({ title: 'Save Part', icon: 'save', width: 420, body: `<div class="sa-row"><label>File name:</label><input id="sp-name" value="${esc(base)}"></div><div class="pm-info" style="margin-top:6px">Next you choose the place in Files.</div>`, buttons: [{ label: 'Save', def: true, value: (d) => d.querySelector('#sp-name').value }, { label: 'Cancel', value: null }] }); if (v == null) return null;
    let name = v.trim() || base; if (!name.toLowerCase().endsWith(ext)) name += ext;
    const r = await iPadExport(name, blob); if (r.cancelled) return null; return { name: r.name, serverFile: r.token ? { token: r.token, name: r.name } : null };
  }
  if (await serverFilesReady()) { windowNote('save'); const r = await serverSaveAs(base + ext, ext, text); if (r.cancelled) return null; return { name: r.name, serverFile: r.token ? { token: r.token, name: r.name } : null }; } // the Mac's or this PC's own Save window, which asks before replacing
  if (typeof window.showSaveFilePicker === 'function') { let h; try { h = await window.showSaveFilePicker({ id: '2dcadcam-open', suggestedName: base + ext, types: [{ description: '2DCAD Part', accept: { 'application/octet-stream': [ext] } }], excludeAcceptAllOption: true }); } catch (e) { if (e.name === 'AbortError') return null; throw e; } const how = await writeHandle(h, blob, null); return { name: h.name, handle: how === 'written' ? h : null }; }
  download(base + ext, blob); return { name: base + ext };
}

export async function saveAs(app, preferType, preselect, how = {}) {
  if (app.edit) app.exitSketch(true);
  const TYPES = typesOf(app); const base = app.doc.name || 'Part1'; const order = preferType ? [TYPES.find((t) => t.id === preferType), ...TYPES.filter((t) => t.id !== preferType)] : TYPES;
  if (!inIPadApp() && await serverFilesReady()) { // one window, this PC's own, with every file type
    try {
      windowNote('save'); const r = await serverPick(base, order); if (r.cancelled) return false; const type = typeOfName(app, r.name) || order[0];
      if (type.flow === 'dxf') { const { startDxfExport } = await import('../ui/dxfexport.js'); startDxfExport(app, { save: async (text) => { try { await serverWriteBlob(r.token, new Blob([text], { type: type.mime })); toast(`Exported ${r.name}`); return true; } catch (e) { alertBox('Save As', `Unable to save ${r.name}: ${e.message}`, 'error'); return false; } }, cancel: () => {} }, preselect || []); return true; }
      const blob = await buildFile(app, type, r.name.replace(/\.[^.]+$/, '')); if (type.id === 'stl' && !(await confirmStl(app, blob))) return false;
      await serverWriteBlob(r.token, blob); if (type.native) await placeSaved(app, r.token, null, blob); afterSave(app, type, r.name, null, type.native ? { token: r.token, name: r.name } : null); return true;
    } catch (e) { alertBox('Save As', `Unable to save: ${e.message}`, 'error'); return false; }
  }
  if (hasPicker() || (how.force && typeof window.showSaveFilePicker === 'function')) {
    let handle;
    try { handle = await window.showSaveFilePicker({ id: '2dcadcam-open', suggestedName: base + order[0].exts[0], types: order.map((t) => ({ description: t.label, accept: { [t.mime]: t.exts } })), excludeAcceptAllOption: true, ...(how.startIn ? { startIn: how.startIn } : {}) }); }
    catch (e) { if (e.name !== 'AbortError') alertBox('Save As', e.message, 'error'); return false; }
    const type = typeOfName(app, handle.name) || TYPES[0];
    let writer = null; try { writer = await openWritable(handle); } catch { writer = null; } // right away, while the dialog's click still counts
    if (type.flow === 'dxf') { // DXF/DWG Output PropertyManager → Clean-up → Save
      const { startDxfExport } = await import('../ui/dxfexport.js');
      startDxfExport(app, { save: async (text) => { try { await writeHandle(handle, new Blob([text], { type: type.mime }), writer); toast(`Exported ${handle.name}`); return true; } catch (e) { if (e.name !== 'AbortError') alertBox('Save As', `Unable to save ${handle.name}: ${e.message}`, 'error'); return false; } },
        cancel: () => { if (writer) writer.abort().catch(() => {}); handle.remove?.().catch?.(() => {}); } }, preselect || []);
      return true;
    }
    try {
      const blob = await buildFile(app, type, handle.name.replace(/\.[^.]+$/, ''));
      if (type.id === 'stl' && !(await confirmStl(app, blob))) { if (writer) await writer.abort().catch(() => {}); return false; }
      const how = await writeHandle(handle, blob, writer); afterSave(app, type, handle.name, type.native && how === 'written' ? handle : null); return true;
    } catch (e) { if (writer) await writer.abort().catch(() => {}); if (e.name !== 'AbortError') alertBox('Save As', `Unable to save ${handle.name}: ${e.message}`, 'error'); return false; }
  }
  // fallback: in-app Save As dialog, then a download
  const r = await saveAsDialog(app, base, order[0].id); if (!r) return false;
  const type = TYPES.find((t) => t.id === r.type); let name = r.name.trim() || base; if (!type.exts.some((e) => name.toLowerCase().endsWith(e))) name += type.exts[0];
  if (type.flow === 'dxf') { const { startDxfExport } = await import('../ui/dxfexport.js'); startDxfExport(app, { save: async (text) => { download(name, new Blob([text], { type: type.mime })); toast(`Exported ${name}`); return true; }, cancel: () => {} }, preselect || []); return true; }
  try { const blob = await buildFile(app, type, name.replace(/\.[^.]+$/, '')); if (type.id === 'stl' && !(await confirmStl(app, blob))) return false; if (inIPadApp()) return await iPadSaveAs(app, type, name, blob); download(name, blob); afterSave(app, type, name, null); return true; }
  catch (e) { alertBox('Save As', e.message, 'error'); return false; }
}

function saveAsDialog(app, base, typeId, nameOnly = false) {
  const body = document.createElement('div'); body.className = 'saveas';
  body.innerHTML = `<div class="sa-row"><label>File name:</label><input id="sa-name" value="${base.replace(/"/g, '&quot;')}"></div>
    <div class="sa-row"><label>Save as type:</label><select id="sa-type">${typesOf(app).map((t) => `<option value="${t.id}" ${t.id === typeId ? 'selected' : ''}>${t.label}</option>`).join('')}</select></div>
    <div class="sa-row"><label></label><button id="sa-opt" class="pm-button">Options...</button></div>
    <div class="pm-info" style="margin-top:6px">${nameOnly ? 'The same folder, under this name.' : inIPadApp() ? 'Next you choose the folder in Files. If Google Drive saves it as a second file with (1) in the name instead of replacing, the app offers to replace the old file.' : typeof window.showSaveFilePicker === 'function' ? 'Saving to the Downloads folder (Tools &rsaquo; Options &rsaquo; Export options turns the Windows Save As dialog back on).' : "This browser can't show the Windows Save As dialog; the file goes to your Downloads folder."}</div>`;
  body.querySelector('#sa-opt').onclick = () => optionsExportPage(app, body.querySelector('#sa-type').value);
  return dialog({ title: 'Save As', icon: 'save', body, width: 460, buttons: [{ label: 'Save', def: true, value: (d) => ({ name: d.querySelector('#sa-name').value, type: d.querySelector('#sa-type').value }) }, { label: 'Cancel', value: null }] });
}

/** System Options > Export (also reachable from Save As > Options...). */
export async function optionsExportPage(app, fmt = 'stl') {
  if (fmt !== 'step' && fmt !== 'dxf') fmt = 'stl'; const o = exportOptions(app); const body = document.createElement('div'); body.className = 'export-opts';
  const render = () => {
    const f = body.querySelector('#ex-fmt')?.value || fmt;
    body.innerHTML = `<label style="display:block;margin-bottom:6px"><input type="checkbox" id="ex-native" ${(o._native ?? useNativeDialogs()) ? 'checked' : ''} ${typeof window.showSaveFilePicker === 'function' ? '' : 'disabled'}> Use the Windows Save As dialog (otherwise files go to the Downloads folder)</label><div class="sa-row"><label>File Format:</label><select id="ex-fmt"><option value="stl" ${f === 'stl' ? 'selected' : ''}>STL</option><option value="step" ${f === 'step' ? 'selected' : ''}>STEP</option><option value="dxf" ${f === 'dxf' ? 'selected' : ''}>DXF</option></select></div>` + (f === 'dxf' ? `<fieldset><legend>Output</legend><div class="sa-row"><label>Version:</label><select disabled><option>R12 (AC1009)</option></select></div><div class="sa-row"><label>Units:</label><select id="ex-dunit">${['Millimeters', 'Inches'].map((u) => `<option ${u === o.dxfUnit ? 'selected' : ''}>${u}</option>`).join('')}</select></div></fieldset><div class="pm-info">Scale 1:1. Curves are written as true lines, arcs and circles. DWG is not available (closed Autodesk format).</div>` : '') + (f === 'dxf' ? '' :
      (f === 'stl' ? `<fieldset><legend>Output as</legend><label><input type="radio" name="ex-bin" value="1" ${o.stlBinary ? 'checked' : ''}> Binary</label> <label><input type="radio" name="ex-bin" value="0" ${o.stlBinary ? '' : 'checked'}> ASCII</label></fieldset>
        <div class="sa-row"><label>Unit:</label><select id="ex-unit">${Object.keys(UNIT_SCALE).map((u) => `<option ${u === o.stlUnit ? 'selected' : ''}>${u}</option>`).join('')}</select></div>
        <label><input type="checkbox" id="ex-info" ${o.stlInfo ? 'checked' : ''}> Show STL info before file saving</label><br>
        <label><input type="checkbox" id="ex-notr" ${o.stlNoTranslate ? 'checked' : ''}> Do not translate STL output data to positive space</label>
        <div class="pm-info">Resolution follows the model's display tessellation.</div>`
        : `<fieldset><legend>Output as</legend><label><input type="radio" name="ex-ap" value="AP214" ${o.stepSchema !== 'AP242' ? 'checked' : ''}> AP214</label> <label><input type="radio" name="ex-ap" value="AP242" ${o.stepSchema === 'AP242' ? 'checked' : ''}> AP242</label></fieldset>
        <div class="pm-info">Solid bodies are written as B-rep solids in millimeters, with planar and cylindrical faces as true surfaces.</div>`));
    body.querySelector('#ex-fmt').onchange = () => { read(); render(); };
  };
  const read = () => {
    const b = body.querySelector('input[name="ex-bin"]:checked'); if (b) o.stlBinary = b.value === '1';
    const u = body.querySelector('#ex-unit'); if (u) o.stlUnit = u.value; const i = body.querySelector('#ex-info'); if (i) o.stlInfo = i.checked; const t = body.querySelector('#ex-notr'); if (t) o.stlNoTranslate = t.checked;
    const ap = body.querySelector('input[name="ex-ap"]:checked'); if (ap) o.stepSchema = ap.value;
    const du = body.querySelector('#ex-dunit'); if (du) o.dxfUnit = du.value;
    const nat = body.querySelector('#ex-native'); if (nat && !nat.disabled) o._native = nat.checked;
  };
  const before = JSON.stringify(o); render();
  const ok = await dialog({ title: 'System Options - Export', icon: 'options', body, width: 430, buttons: [{ label: 'OK', def: true, value: () => { read(); return true; } }, { label: 'Cancel', value: null }] });
  if (ok) { if (o._native !== undefined) { localStorage.setItem('2dcadcam.downloadOnly', o._native ? '0' : '1'); delete o._native; } storeExportOptions(app); } else Object.assign(o, JSON.parse(before));
}

// ---------------- Open ----------------
export async function openDoc(app) {
  if (await nativeFolderSaves()) { // iPad: several files at once, so an assembly can be opened together with its part files; the iPad then remembers where they are
    let r; try { r = await nativeOpenMany(null, true); } catch (e) { alertBox('Open', `Unable to open the file: ${e.message}`, 'error'); return; } if (r.cancelled || !r.files?.length) return;
    const asms = r.files.filter((f) => /\.2dasm$/i.test(f.name)); const parts = r.files.filter((f) => !/\.2dasm$/i.test(f.name));
    for (const a of asms) for (const p of parts) if (p.token) await app.asm?.noteDevLink({ fileName: a.name, serverFile: a.token ? { token: a.token, name: a.name } : null }, p.name, p.token);
    for (const f of asms.length ? asms : r.files) { if (f.error) { alertBox('Open', `Unable to open ${f.name || 'the file'}: ${f.error}`, 'error'); continue; } await app.openFile(fileOf(f), null, f.token ? { token: f.token, name: f.name } : null); }
    if (asms.length && parts.length) toast(`${parts.length} part file${parts.length === 1 ? '' : 's'} linked to ${asms.map((a) => a.name).join(', ')}`);
    return;
  }
  if (await serverFilesReady()) { // this PC's own Open window, through the app's server: the document stays linked to its file
    try { windowNote('open'); const r = await serverOpen(); if (r.cancelled) return; return app.openFile(fileOf(r), null, r.token ? { token: r.token, name: r.name } : null); } catch (e) { alertBox('Open', `Unable to open the file: ${e.message}`, 'error'); return; }
  }
  /* a browser built into a desktop app (the Claude pane, Electron) refused a file opened for reading only: ask for reading and writing together, so Save can then write to that same file. The plain chooser gives no link back to the file, so it is only the last resort */
  const embedded = embeddedBrowser();
  if (typeof window.showOpenFilePicker === 'function' && localStorage.getItem('2dcadcam.plainOpen2') !== '1') {
    let h; try { [h] = await window.showOpenFilePicker({ id: '2dcadcam-open', types: OPEN_TYPES, excludeAcceptAllOption: false, multiple: false, ...(embedded ? { mode: 'readwrite' } : {}) }); } catch (e) { if (e.name !== 'AbortError') alertBox('Open', e.message, 'error'); return; }
    /* some embedded browsers show the dialog and then refuse to hand over the file: fall back on the plain file chooser, which always can, and stop offering this dialog here */
    let file; try { file = await h.getFile().catch(async (e) => { if (e.name === 'NotAllowedError' && h.requestPermission && (await h.requestPermission({ mode: embedded ? 'readwrite' : 'read' })) === 'granted') return h.getFile(); throw e; }); } catch (e) { console.warn('Open: the browser refused the file', e); if (e.name !== 'NotAllowedError') { alertBox('Open', `Unable to read ${h.name}: ${e.message}`, 'error'); return; } localStorage.setItem('2dcadcam.plainOpen2', '1'); const again = await dialog({ title: 'Open', icon: 'open', width: 420, body: `This browser would not hand over <b>${h.name.replace(/&/g, '&amp;').replace(/</g, '&lt;')}</b> from that window. Please choose it once more. From now on Open goes straight to the window that works here.`, buttons: [{ label: 'Choose File', def: true, value: true }, { label: 'Cancel', value: null }] }); if (again) document.getElementById('fileinput').click(); return; }
    return app.openFile(file, /\.(2dcad|2dasm)$/i.test(file.name) ? h : null);
  }
  document.getElementById('fileinput').click();
}

/** "Save changes to Part1?" — Save / Don't Save / Cancel. Resolves true when it is OK to continue. */
export async function confirmUnsaved(app) {
  if (!(app.docs ? app.docs.modified(app.doc) : app.doc.dirty)) return true;
  const r = await dialog({ title: '2DCAD', icon: 'save', width: 400, body: `<div style="display:flex;gap:10px;align-items:flex-start">${icon('warning', 28)}<div><b>Save changes to ${app.doc.name}?</b><br>Your changes will be lost if you don't save them.</div></div>`, buttons: [{ label: 'Save', def: true, value: 'save' }, { label: "Don't Save", value: 'discard' }, { label: 'Cancel', value: null }] });
  if (r === 'save') return saveDoc(app);
  return r === 'discard';
}
