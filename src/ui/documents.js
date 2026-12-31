// Several documents open at once, as in SOLIDWORKS: New and Open add a window and leave the others open, the Window menu
// switches between them, File > Close closes one, and the Home button opens the Welcome window with New, Open and the
// recent documents. A browser cannot reopen a file by its path, so a recent document also keeps a copy of itself.
import { dialog, toast, showMenu } from './widgets.js';
import { icon } from './icons.js';
import { coffeeButton } from './support.js';
import { PartDoc } from '../doc/doc.js';
import { AssemblyDoc, docFromJSON, partSig } from '../asm/asmdoc.js';
import { confirmUnsaved, openDoc } from '../io/files.js';
import { serverFilesReady, serverRead, serverReveal } from '../io/localfiles.js';

const fresh = () => new URLSearchParams(location.search).has('fresh'); // a test tab keeps its own store and never touches the real one
const MAX_RECENT = 12;
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

function store() {
  return new Promise((resolve, reject) => { const r = indexedDB.open(fresh() ? '2dcadcam-scratch' : '2dcadcam', 1); r.onupgradeneeded = () => { const db = r.result; db.createObjectStore('recent', { keyPath: 'key' }); db.createObjectStore('session'); }; r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error); });
}
const tx = async (name, mode, work) => { const db = await store(); return new Promise((resolve, reject) => { const t = db.transaction(name, mode); const out = work(t.objectStore(name)); t.oncomplete = () => { db.close(); resolve(out?.result); }; t.onerror = () => { db.close(); reject(t.error); }; t.onabort = () => { db.close(); reject(t.error); }; }); };

export class Documents {
  constructor(app) { const back = (d) => { if (d.savedPrint !== undefined) d.dirty = this.modified(d); }; PartDoc.prototype.afterStep = back; AssemblyDoc.prototype.afterStep = back; /* Undo or Redo back to the saved state clears the * */ this.app = app; this.list = [app.doc]; this.views = new WeakMap(); this.closedParts = []; this.sessionT = 0; if (this.blank(app.doc)) this.mark(app.doc); }
  get current() { return this.app.doc; }

  // ---------- has it really changed? ----------
  /** What the document contains, as one number. Its name, id counters, tiny rounding from re-solving a sketch and an untouched CAM tab do not count. */
  fingerprint(doc) {
    const { name, nextUid, counters, ...j } = doc.toJSON(); if (doc.isAssembly) j.parts = doc.partsPrint(); if (j.cam && !j.cam.ops?.length && (j.cam.tools?.length || 0) <= 1) delete j.cam;
    const s = JSON.stringify(j, (k, v) => (k === 'result' || v === false ? undefined : typeof v === 'number' ? Math.round(v * 1e6) / 1e6 : v)); let h = 5381; for (let i = 0; i < s.length; i++) h = ((h * 33) ^ s.charCodeAt(i)) >>> 0; return `${h}:${s.length}`;
  }
  /** Remember the document as it is now: just created, opened or saved. */
  mark(doc) { doc.savedPrint = this.fingerprint(doc); }
  /** True when closing would lose something. A document with no remembered state counts as changed, to be safe. */
  modified(doc = this.current) { return doc.savedPrint === undefined || this.fingerprint(doc) !== doc.savedPrint; }

  // ---------- switching ----------
  keepView() { const v = this.app.vp; v.settle?.(); this.views.set(this.current, { q: v.q.clone(), t: v.target.clone(), h: v.halfH }); }
  activate(doc) {
    const A = this.app; if (doc === A.doc) return; this.keepView(); if (A.edit || A.edit3d) { A.tool?.finish?.(); A.exitSketch(true); } if (A.tool) A.setTool(null); A.closePM(); A.closeContextBar?.();
    const lost = doc.isAssembly ? this.syncInto(doc) : [];
    A.doc = doc; A.showBoxes?.(); A.cam.sim = null; A.cam.dirty = true; A.select([]); A.skSel = new Set(); const built = A.rebuild(); A.ribbon.render(); A.tree.render(); const v = this.views.get(doc);
    if (v) { A.vp.anim = null; A.vp.q.copy(v.q); A.vp.target.copy(v.t); A.vp.halfH = v.h; A.vp.updateCamera?.(); A.vp.requestRender?.(); } else { A.vp.setView('trimetric', false); built.after(() => A.vp.zoomToFit(A.ctx.bbox(), false)); }
    A.asm?.showInPlace(doc); A.refreshUI(); A.viewChanged(); this.saveSession();
    if (doc.isAssembly) A.asm?.syncFiles(doc); /* its parts as their own files have them now */
    if (lost.length) toast(`${lost.length === 1 ? 'A mate' : `${lost.length} mates`} lost a face or edge of the edited part: ${lost.map((m) => m.name).join(', ')}. Edit ${lost.length === 1 ? 'it' : 'them'} to select new entities.`, 7000);
  }

  // ---------- a part opened from an assembly (Open Part) ----------
  /** True while the part's assembly is still open, so its changes have somewhere to go. */
  linked(d) { return !!d?.asmLink && this.list.includes(d.asmLink.asm); }
  /** Copy every changed part opened from this assembly back into it. Returns the mates that lost an entity. */
  syncInto(asm) {
    const lost = [];
    for (const d of this.list) { const L = d.asmLink; if (!L || L.asm !== asm) continue; const p = this.fingerprint(d); if (p === L.print) continue; L.print = p; lost.push(...asm.updatePart(L.key, { ...d.toJSON(), versions: undefined }, `Edit ${d.name}`)); }
    return [...new Set(lost)];
  }
  /** Save on a part opened from an assembly: the assembly's copy always updates; a part that came from a file can update that file too. */
  async saveLinked(d = this.current) {
    const A = this.app; const asm = d.asmLink.asm; if (A.edit || A.edit3d) A.exitSketch(true); this.syncInto(asm); const file = d.serverFile?.name || d.fileHandle?.name || null;
    if (file) { /* as in SOLIDWORKS: Save on the part writes its own file, and the assembly shows it */ const { saveDoc } = await import('../io/files.js'); const ok = await saveDoc(A); if (ok) { this.relink(d); const e = asm.parts[d.asmLink.key]; if (e) { delete e.unsaved; e.versions = d.versions; if (e.json) e.fileSig = partSig(e.json); if (d.fileSig) asm.noteDisk?.(d.asmLink.key, d.fileSig); if (d._saved && e.json) asm.solids.set(d.asmLink.key, { S: d._saved, file: true, sig: e.fileSig }); } } return ok; }
    d.dirty = false; this.mark(d); A.updateStatus(); A.tree.render(); toast(`${d.name} updated in ${asm.name}. Save ${asm.name} to keep it.`, 4000); this.saveSession(); return true;
  }
  /** After the part was saved to a file, the assembly remembers that file for next time. */
  relink(d) { const L = d.asmLink; const e = L?.asm.parts[L.key]; if (!e) return; if (d.serverFile?.token) e.file = { token: d.serverFile.token, name: d.serverFile.name, ...(e.file?.token === d.serverFile.token && e.file.rel != null ? { rel: e.file.rel } : {}) }; if (d.fileHandle) (L.asm.fileHandles ||= new Map()).set(L.key, d.fileHandle); }
  /** Closing a part opened from an assembly: its changes go into the assembly, so only its own file is asked about. */
  async confirmLinked(d) {
    this.syncInto(d.asmLink.asm); const file = d.serverFile?.name || d.fileHandle?.name || null; if (!file || !this.modified(d)) return true;
    toast(`${d.name}'s changes are in ${d.asmLink.asm.name}: saving it also saves ${file}.`, 5000); return true; // as in SOLIDWORKS, the assembly's Save writes them to the part file
  }
  /** A blank document nobody has touched gives way to the next one that opens, as it does in SOLIDWORKS. */
  blank(d) { return !d.dirty && !d.fileHandle && !d.fileName && !(d.isAssembly ? d.components?.length : d.features.length); }
  /** No document open: only the program itself shows, with a short File menu, as in SOLIDWORKS. */
  setEmpty(on) { this.empty = !!on; document.body.classList.toggle('no-doc', this.empty); this.app.refreshUI(); this.saveSession(); }
  add(doc) { if (this.held) { this.held = false; this.pending = null; globalThis.cad2dLog?.('start: previous session set aside'); } /* a new or opened document instead of the previous session */ if (this.empty) this.setEmpty(false); doc._closed = false; if (doc.savedPrint === undefined) this.mark(doc); const old = this.current; const replace = this.blank(old); if (!this.list.includes(doc)) this.list.push(doc); this.activate(doc); if (replace && old !== doc) this.list = this.list.filter((d) => d !== old); this.saveSession(); }
  /** The name for a new document: Part1, Part2, Assembly1... whichever is free. */
  freeName(base) { let n = 1; while (this.list.some((d) => d.name === `${base}${n}`)) n++; return `${base}${n}`; }
  newDoc(kind) { const d = kind === 'assembly' ? new AssemblyDoc() : new PartDoc(); d.name = this.freeName(kind === 'assembly' ? 'Assembly' : 'Part'); this.add(d); if (kind === 'assembly') this.app.asm.openInsert(true); return d; }
  /** The open document of this name; with a kind ('part' or 'assembly') only of that kind: a part and an assembly may share a name, as in SOLIDWORKS. */
  findOpen(name, handle, kind = null) { return this.list.find((d) => (d.name === name && (!kind || (kind === 'assembly') === !!d.isAssembly)) || (handle && d.fileHandle === handle)); }
  /** Is the open document `d` the file now being opened? { same, here, there }: the two paths when known. The paths are compared, not the links: the Mac and iPad apps make a new link each time a file is opened. */
  async sameFile(d, file, handle = null, serverFile = null) {
    const path = (t) => (t ? serverRead(t).then((r) => r.path || null, () => null) : null);
    if (d.serverFile?.token && serverFile?.token) {
      if (d.serverFile.token === serverFile.token) return { same: true };
      const [here, there] = await Promise.all([path(d.serverFile.token), path(serverFile.token)]);
      const norm = (p) => p.normalize('NFC').toLowerCase(); return { same: !!here && !!there && norm(here) === norm(there), here, there }; // not known (its file is gone): not the same, to be safe
    }
    if (d.fileHandle?.isSameEntry && handle) return { same: await d.fileHandle.isSameEntry(handle).catch(() => false) };
    /* one of the two has no link: the name alone cannot tell a document's own file from another of that name. It is its own only when it holds what the document held when it was last opened or saved */
    let same = !!d.fileName && d.fileName.toLowerCase() === file.name.toLowerCase() && d.savedPrint != null; if (same) { try { const f = docFromJSON(JSON.parse(await file.text())); same = !!f.isAssembly === !!d.isAssembly && this.fingerprint(f) === d.savedPrint; } catch { same = false; } }
    return { same, here: await path(d.serverFile?.token), there: await path(serverFile?.token) };
  }
  /** `from` was just written to this file: the same file open in another window shows it, unless it has changes of its own (its Save then asks first). A part opened from an assembly follows its assembly. */
  async fileWritten(serverFile, from = null) {
    const low = (s) => String(s || '').toLowerCase(); if (!serverFile?.token) return;
    for (const d of [...this.list]) {
      if (d === from || d.isAssembly || !d.serverFile?.token || this.linked(d) || low(d.serverFile.name) !== low(serverFile.name)) continue;
      if (!(await this.sameFile(d, null, null, serverFile)).same) continue;
      if (d !== this.current && !this.modified(d)) await this.reload(d); else toast(`${d.name} is also open in its own window with changes that are not in this file. Save there asks before it writes over it.`, 7000);
    }
  }
  /** An open, unchanged document that is not on the screen takes what its file holds now. */
  async reload(d) {
    let j; try { j = JSON.parse((await serverRead(d.serverFile.token)).text); } catch { return false; } if (partSig(j) === d.fileSig) return false;
    const n = docFromJSON(j); for (const k of ['name', 'fileName', 'fileHandle', 'serverFile', 'stored']) n[k] = d[k]; n.fileSig = partSig(j); n.dirty = false; this.mark(n);
    const i = this.list.indexOf(d); if (i < 0 || d === this.current || this.modified(d)) return false; /* closed, shown or changed while its file was read */
    const v = this.views.get(d); if (v) this.views.set(n, v); this.list[i] = n; d._closed = true; this.app.docClosed?.(d); this.saveSession(); globalThis.cad2dLog?.(`${n.name}: its file was written from another window: taken`); return true;
  }

  // ---------- closing ----------
  async close(doc = this.current) {
    const A = this.app; if (doc !== this.current) this.activate(doc); if (A.edit || A.edit3d) { A.tool?.finish?.(); A.exitSketch(true); }
    const log = (m) => globalThis.cad2dLog?.(`close ${doc.name}: ${m}`); log(`asking (${this.linked(doc) ? 'opened from an assembly' : this.modified(doc) ? 'changed since saved' : 'unchanged'})`);
    if (!(await (this.linked(doc) ? this.confirmLinked(doc) : confirmUnsaved(A)))) { log('kept open'); return false; } if (A.tool) A.setTool(null); A.closePM(); log('closing');
    if (!doc.isAssembly && doc.features.length) this.closedParts = [{ name: doc.name, json: doc.toJSON(), serverFile: doc.serverFile || null, handle: doc.fileHandle || null }, ...this.closedParts.filter((s) => s.name !== doc.name)].slice(0, 8); // still offered in Insert Components
    const i = this.list.indexOf(doc); this.list.splice(i, 1); doc.dirty = false; doc._closed = true; for (const f of doc._onClosed || []) f(); doc._onClosed = null; /* questions still on the screen about it (asm.js whenClosed) */ A.docClosed?.(doc);
    if (this.list.length) this.activate(this.list[Math.min(i, this.list.length - 1)]);
    else { const d = new PartDoc(); d.name = this.freeName('Part'); this.activate(d); this.list = []; this.setEmpty(true); } // nothing left open: the bare program window (the blank document behind it is never shown)
    this.saveSession(); toast(`${doc.name} closed`); return true;
  }
  async closeAll() { for (const d of [...this.list]) if (!(await this.close(d))) return; }
  /** Parts to offer in Insert Components: what is open now, then what was closed this session. */
  get insertable() { return [...this.list.filter((d) => !d.isAssembly && d !== this.current && d.features.length).map((d) => ({ name: d.name, json: d.keepJSON(), serverFile: d.serverFile || null, handle: d.fileHandle || null })), ...this.closedParts.filter((s) => !this.list.some((d) => d.name === s.name))]; }

  // ---------- recent documents ----------
  thumbnail() { try { const A = this.app; A.vp.render?.(); const src = A.vp.canvas; const c = document.createElement('canvas'); c.width = 200; c.height = 150; const g = c.getContext('2d'); g.fillStyle = '#eef1f5'; g.fillRect(0, 0, 200, 150); const k = Math.min(200 / src.width, 150 / src.height); const w = src.width * k, h = src.height * k; g.drawImage(src, (200 - w) / 2, (150 - h) / 2, w, h); return c.toDataURL('image/jpeg', 0.75); } catch { return null; } }
  async noteRecent(doc = this.current) {
    try { const kind = doc.isAssembly ? 'assembly' : 'part'; const rec = { key: `${kind}:${doc.name}`, name: doc.name, kind, time: Date.now(), thumb: this.thumbnail(), json: doc.keepJSON ? doc.keepJSON() : doc.toJSON(), fileName: doc.fileName || null }; if (doc.fileHandle) rec.handle = doc.fileHandle; if (doc.fileHandles?.size) rec.fileHandles = [...doc.fileHandles]; if (doc.serverFile) rec.serverFile = doc.serverFile; if (doc.fileSig) rec.fileSig = doc.fileSig; if (doc.stored) rec.stored = true; await tx('recent', 'readwrite', (s) => s.put(rec)); const all = await this.recent(); for (const old of all.filter((r) => !r.stored).slice(MAX_RECENT)) await tx('recent', 'readwrite', (s) => s.delete(old.key)); return true; } catch (e) { console.warn('Recent documents:', e); return false; }
  }
  /** A name no document kept on this device has, so a new Part1 never replaces an earlier one. */
  async freeStoredName(doc) { const base = doc.name.replace(/\d+$/, '') || 'Part'; const kind = doc.isAssembly ? 'assembly' : 'part'; const taken = new Set((await this.recent()).filter((r) => r.kind === kind).map((r) => r.name)); if (!taken.has(doc.name)) return doc.name; let n = 1; while (taken.has(`${base}${n}`) || this.list.some((d) => d !== doc && d.name === `${base}${n}`)) n++; return `${base}${n}`; }
  async recent() { try { const all = await tx('recent', 'readonly', (s) => s.getAll()); return (all || []).sort((a, b) => b.time - a.time); } catch { return []; } }
  async openRecent(rec) {
    const open = this.findOpen(rec.name, null, rec.kind); if (open) { this.activate(open); return; } let json = rec.json, handle = null, link = null, sig = rec.fileSig;
    if (rec.serverFile && await serverFilesReady()) { link = rec.serverFile; try { json = JSON.parse((await serverRead(rec.serverFile.token)).text); sig = partSig(json); } catch { /* not readable just now (a cloud file not on this device yet, or moved): open the copy kept here. Save writes to the file if it is still there, and says so if it was moved, so it never turns into a second file */ setTimeout(() => this.app.toast?.(`${rec.name}: its file could not be read, so this is the copy kept on this device. If the file was moved, Save will say so.`, 7000), 300); } }
    if (rec.handle) { try { const ok = (await rec.handle.queryPermission({ mode: 'readwrite' })) === 'granted' || (await rec.handle.requestPermission({ mode: 'readwrite' })) === 'granted'; if (ok) { json = JSON.parse(await (await rec.handle.getFile()).text()); handle = rec.handle; } } catch (e) { if (e.name === 'NotAllowedError') handle = rec.handle; /* this browser will not read it back but may still write: use the copy, and Save still goes to the file. Otherwise the file moved: use the copy on its own */ } }
    const d = docFromJSON(json); d.name = rec.name; d.fileName = rec.fileName; d.fileHandle = handle; d.serverFile = link; d.stored = !!rec.stored; d.fileSig = link ? sig : undefined; if (rec.fileHandles) d.fileHandles = new Map(rec.fileHandles); d.dirty = false; await this.app.preRebuild?.(d); this.add(d); this.app.vp.zoomToFit(this.app.fitBox()); this.noteRecent(d);
  }
  async forget(rec) { await tx('recent', 'readwrite', (s) => s.delete(rec.key)); }

  // ---------- documents still open after a reload ----------
  /** At start: the bare program window and Welcome, offering what was open when the app last closed (it may have crashed or been closed). Nothing is rebuilt until it is chosen. */
  async startup() {
    if (fresh() && !new URLSearchParams(location.search).has('session')) return;
    let S = null; try { S = await tx('session', 'readonly', (s) => s.get('open')); } catch { /* no store */ }
    let items = S?.items?.length && !S.empty && S.items.some((it) => { try { const d = docFromJSON(it.json); d.fileName = it.fileName; return it.dirty || !this.blank(d); } catch { return false; } }) ? S.items : null; /* an untouched empty Part1 is not worth offering */
    if (!items && !S && this.app._lastAutosave) { try { const j = JSON.parse(this.app._lastAutosave); const d = docFromJSON(j); if (!this.blank(d)) items = [{ json: j, name: j.name }]; S = { items, active: 0 }; } catch { /* unreadable */ } } /* an older version kept only the autosave */
    this.pending = items ? S : null; this.held = !!items;
    this.list = []; this.setEmpty(true); globalThis.cad2dLog?.(`start: ${items ? `previous session offered (${items.map((it) => it.name).join(', ')})` : 'no previous session'}`);
    this.showHome();
  }
  /** Welcome's Restore: opens the previous session as it was kept. */
  async resumeSession() { const S = this.pending; this.held = false; this.pending = null; if (!S) return; globalThis.cad2dLog?.('start: previous session restored'); await this.restoreSession(S); }
  saveSession() { if (this.restoring || this.held) return; clearTimeout(this.sessionT); this.sessionT = setTimeout(() => this.writeSession(), 600); }
  async writeSession() { if (this.held) return; try { const items = this.list.map((d) => { const o = { json: d.keepJSON ? d.keepJSON() : d.toJSON(), name: d.name, fileName: d.fileName || null, dirty: !!d.dirty, saved: d.savedPrint }; if (d.fileHandle) o.handle = d.fileHandle; if (d.fileHandles?.size) o.fileHandles = [...d.fileHandles]; if (this.linked(d)) o.asmLink = { asm: this.list.indexOf(d.asmLink.asm), key: d.asmLink.key, print: d.asmLink.print }; if (d.serverFile) o.serverFile = d.serverFile; if (d.fileSig) o.fileSig = d.fileSig; if (d.stored) o.stored = true; return o; }); await tx('session', 'readwrite', (s) => s.put({ items, empty: !!this.empty, active: this.list.indexOf(this.current) }, 'open')); } catch (e) { console.warn('Session:', e); } }
  async restoreSession(S) {
    if (!S?.items?.length) return;
    this.restoring = true; try { const docs = [], byItem = new Map(); for (const it of S.items) { try { const d = docFromJSON(it.json); if (!d.isAssembly && !this.app.doc?.isAssembly && this.app.doc?._cache?.length && JSON.stringify(d.toJSON()) === JSON.stringify(this.app.doc.toJSON())) d._cache = this.app.doc._cache; /* the same part the app just built from its autosave: keep what was built (a holder part was built twice on every start, 94 s each on the iPad) */ d.name = it.name; d.fileName = it.fileName; d.fileHandle = it.handle || null; d.serverFile = it.serverFile || null; d.stored = !!it.stored; d.fileSig = it.fileSig; d.dirty = it.dirty; if (it.fileHandles) d.fileHandles = new Map(it.fileHandles); if (it.saved !== undefined) d.savedPrint = it.saved; else if (!it.dirty) this.mark(d); docs.push(d); byItem.set(S.items.indexOf(it), d); } catch { /* skip one that will not load */ } } for (const [i, d] of byItem) { const L = S.items[i].asmLink; const asm = L && byItem.get(L.asm); if (asm?.isAssembly) d.asmLink = { asm, key: L.key, print: L.print }; } if (docs.length) { const target = docs[S.active] || docs[0]; this.list = [this.current, ...docs]; if (this.empty) { this.empty = false; document.body.classList.remove('no-doc'); } this.activate(target); this.list = docs; this.app.vp.zoomToFit(this.app.fitBox()); this.app.refreshUI(); } } finally { this.restoring = false; } this.saveSession();
  }

  // ---------- where a document's file is ----------
  /** File Location: the file's name, when it was saved and where it is, with a button that shows it in Files / Finder / Explorer. */
  async showLocation({ name, token }) {
    const log = (m) => globalThis.cad2dLog?.(`file location ${name || '?'}: ${m}`);
    if (!token || !(await serverFilesReady())) { log('no file link'); return dialog({ title: 'File Location', icon: 'open', width: 420, body: `<b>${esc(name || 'This document')}</b> has no file on this device that 2DCAD can point to (it is kept inside the app, or was linked on another device).`, buttons: [{ label: 'OK', value: true, def: true }] }); }
    let f; try { f = await serverRead(token); } catch (e) { log(`not read: ${e.message}`); return dialog({ title: 'File Location', icon: 'open', width: 420, body: `<b>${esc(name)}</b> could not be found where 2DCAD last saw it (${esc(e.message)}). It may have been moved, renamed or deleted.`, buttons: [{ label: 'OK', value: true, def: true }] }); }
    const iPad = navigator.maxTouchPoints > 1; const mac = !iPad && /Mac/.test(navigator.platform || '');
    const cloud = /File Provider Storage/.test(f.path || ''); log(`${f.path || '?'} saved ${f.modified || '?'}`);
    const where = !f.path ? 'not reported by this version of the app' : cloud ? 'In Google Drive (or another cloud service). The iPad does not tell 2DCAD the folder\'s name: tap Show in Files to see it.' : esc(f.path);
    const v = await dialog({ title: 'File Location', icon: 'open', width: 520, body: `<div style="display:grid;grid-template-columns:auto 1fr;gap:6px 12px"><b>File</b><span>${esc(f.name || name)}</span><b>Saved</b><span>${f.modified ? esc(new Date(f.modified).toLocaleString()) : 'unknown'}</span><b>Location</b><span style="${cloud ? '' : 'word-break:break-all'}">${where}</span></div>${cloud ? `<div style="margin-top:8px;font-size:11px;opacity:.6;word-break:break-all">${esc(f.path)}</div>` : ''}`, buttons: [{ label: iPad ? 'Show in Files' : mac ? 'Show in Finder' : 'Show in Folder', value: 'show', def: true }, { label: 'Close', value: null }] });
    if (v !== 'show') return;
    try { const r = await serverReveal(token); log(`shown (${JSON.stringify(r)})`); if (r?.ok === false) toast(`The ${iPad ? 'Files app' : 'folder'} could not be opened at ${f.name || name}.`, 4000); } catch (e) { log(`show failed: ${e.message}`); toast(`Unable to show the file: ${e.message}`, 5000); }
  }

  // ---------- the Home button ----------
  /** Closes Welcome if it is open (a file handed over by the system is being opened instead). */
  closeHome() { document.querySelector('.dlg .home')?.closest('.dlg')?.querySelector('.x')?.click(); }
  async showHome() {
    if (this._home) { globalThis.cad2dLog?.('welcome: already open, not opened twice'); return; } this._home = true; globalThis.cad2dLog?.('welcome: opened');
    try { await this.showHomeWindow(); } finally { this._home = false; globalThis.cad2dLog?.('welcome: closed'); }
  }
  async showHomeWindow() {
    const body = document.createElement('div'); body.className = 'home'; const shut = () => body.closest('.dlg')?.querySelector('.x')?.click();
    const tile = (ic, label, fn) => { const b = document.createElement('div'); b.className = 'home-new'; b.innerHTML = `${icon(ic, 34)}<span>${label}</span>`; b.onclick = () => { shut(); fn(); }; return b; };
    const row = document.createElement('div'); row.className = 'home-row home-top'; // one row: Part / Assembly / Open on the left, Restore against the right edge (swapped 2026-12-13, the user's choice)
    row.append(tile('part', 'Part', () => this.newDoc('part')), tile('assembly', 'Assembly', () => this.newDoc('assembly')), tile('open', 'Open', () => openDoc(this.app)), Object.assign(document.createElement('div'), { className: 'home-gap' }));
    if (this.pending) { const names = this.pending.items.map((it) => it.name || 'Untitled'); const t = tile('open', 'Restore', () => this.resumeSession().catch((e) => toast(`Unable to restore the previous session: ${e.message}`, 5000))); t.title = `Open what was open when 2DCAD last closed: ${names.join(', ')}`; row.append(t); }
    body.append(row);
    if (this.list.length > 1 || (this.list.length && !this.blank(this.current))) { const wrap = document.createElement('div'); wrap.className = 'home-open'; for (const d of this.list) { const it = document.createElement('div'); it.className = 'home-doc' + (d === this.current ? ' on' : ''); it.innerHTML = `${icon(d.isAssembly ? 'assembly' : 'part', 16)}<span>${esc(d.name)}${d.dirty ? ' *' : ''}</span>`; it.onclick = () => { shut(); this.activate(d); }; wrap.appendChild(it); } body.append(Object.assign(document.createElement('div'), { className: 'home-h', textContent: 'Open Documents' }), wrap); }
    body.append(Object.assign(document.createElement('div'), { className: 'home-h', textContent: 'Recent Documents' })); const grid = document.createElement('div'); grid.className = 'home-grid'; body.append(grid);
    const fill = async () => { grid.innerHTML = ''; const all = await this.recent(); if (!all.length) { grid.append(Object.assign(document.createElement('div'), { className: 'home-empty', textContent: 'Documents you open or save will appear here.' })); return; } for (const r of all) { const c = document.createElement('div'); c.className = 'home-card'; c.title = r.fileName || r.name; c.innerHTML = `<div class="home-thumb">${r.thumb ? `<img src="${r.thumb}" alt="">` : icon(r.kind === 'assembly' ? 'assembly' : 'part', 40)}</div><div class="home-name">${icon(r.kind === 'assembly' ? 'assembly' : 'part', 14)}<span>${esc(r.name)}</span></div><div class="home-when">${new Date(r.time).toLocaleString()}</div><span class="home-x" title="Remove from this list">✕</span>`; c.onclick = (e) => { if (c._held) { c._held = false; return; } if (e.target.closest('.home-x')) { this.forget(r).then(fill); return; } shut(); this.openRecent(r).catch((err) => toast(`Unable to open ${r.name}: ${err.message}`)); };
      const menu = (x, y) => showMenu([{ label: 'Open', icon: 'open', action: () => { shut(); this.openRecent(r).catch((err) => toast(`Unable to open ${r.name}: ${err.message}`)); } }, { label: 'File Location...', icon: 'open', action: () => this.showLocation({ name: r.serverFile?.name || r.fileName || r.name, token: r.serverFile?.token }) }, '-', { label: 'Remove from This List', icon: 'deleteIcon', action: () => this.forget(r).then(fill) }], x, y);
      c.oncontextmenu = (e) => { e.preventDefault(); e.stopPropagation(); menu(e.clientX, e.clientY); };
      c.addEventListener('pointerdown', (e) => { if (e.pointerType !== 'touch' && e.pointerType !== 'pen') return; clearTimeout(c._t); const x = e.clientX, y = e.clientY; c._t = setTimeout(() => { c._held = true; menu(x, y); }, 550); }); /* a finger held on a tile gives the same menu */
      for (const ev of ['pointerup', 'pointercancel', 'pointermove']) c.addEventListener(ev, (e) => { if (ev === 'pointermove' && Math.hypot(e.movementX || 0, e.movementY || 0) < 3) return; clearTimeout(c._t); });
      grid.appendChild(c); } };
    fill(); const shown = dialog({ title: 'Welcome - 2DCAD', icon: 'home', width: Math.min(760, innerWidth - 24), middle: true, body, buttons: [{ label: 'Close', value: null, def: true }] });
    const coffee = coffeeButton(20); if (coffee) body.closest('.dlg').querySelector('.dlg-btns').prepend(coffee); await shown;
  }
}
