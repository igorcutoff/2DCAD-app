// Application controller: wires document, viewport, CommandManager, FeatureManager and PropertyManager.
import { setPictureRedraw } from './sketch/pictures.js';
import { installNumpad } from './ui/numpad.js';
import { installTextpad, padText } from './ui/textpad.js';
import { parseColour } from './util/colour.js';
import { installPadCaret } from './ui/padcaret.js';
import { BuildWorker, workerWanted, nativePool, nativeInfo, askEngineNow } from './doc/buildworker.js';
import { kernel, kernelMB, restartKernel, exactFailures, kernelSuspect, kernelBroken, brepOf, imageQualityFactor } from './geom/kernel.js';
import { screenMesh } from './doc/pack.js';
import { perfReport, perfText, fmtMs, takePerf } from './doc/perf.js';
import { Documents } from './ui/documents.js';
import { classifyFace, depthAt, moveStart, startState, moveLineInSketch, setCircleInSketch } from './doc/instant3d.js';
import { setParamSource, setParamOpener } from './doc/params.js';
import { openParams } from './ui/params.js';
import * as THREE from 'three';
import { PartDoc, BuildCtx, newSketchFeature, STD_PLANE_NAMES } from './doc/doc.js';
import { saveDoc, saveAs, confirmUnsaved, libraryFileText, libraryAfterSave } from './io/files.js';
import { libraryWay, libraryFolder, pickLibrary, listLibrary, readLibrary, writeLibrary } from './io/library.js';
import { inIPadApp, nativeSavePhoto } from './io/localfiles.js';
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
import { installTouch } from './ui/touch.js';
import { FEATURES, autoRevolveAxis, cutOtherSide, cutPreviewMeshes, threadLines, knurlLines, coveredByModelled, holeBase, refreshConverted } from './doc/features.js';
import { Viewport, VIEW_NAMES, displayGeometry } from './view/viewport.js';
import { PropertyManager } from './ui/pm.js';
import { Tree } from './ui/tree.js';
import { AsmUI } from './ui/asm.js';
import { CamUI } from './ui/cam.js';
import { DrawingUI } from './ui/drawing.js';
import { AssemblyDoc, AsmCtx, docFromJSON, partSig } from './asm/asmdoc.js';
import { Ribbon } from './ui/ribbon.js';
import { icon } from './ui/icons.js';
import { WheelSense } from './ui/wheelsense.js';
import { showMenu, closeMenus, menuOpen, dialog, alertBox, confirmBox, modifyBox, toast, attachTip, hideTip, promptBox, STAY } from './ui/widgets.js';
import { Sketch, REL_NAMES } from './sketch/sketch.js';
import { drawSketch, hitSketch, scr, glyphFor, relGlyph, setRelRedraw, dimText, drawDim, caught } from './sketch/draw.js';
import { makeSnapper, Sketch3DLineTool, PasteTool } from './sketch/tools.js';
import { PictureTool } from './sketch/picturetool.js';
import { FONT_LIST } from './sketch/textfonts.js';
import { importFontFiles, pickFonts, removeFont, loadOwnFonts } from './ui/fontimport.js';
import { makeClip, clipText, parseClip, pasteClip } from './sketch/clip.js';
import { writeClip, readClip, keptText } from './ui/clipboard.js';
import { computeRegions, regionAt } from './sketch/regions.js';
import { mirrorEntities, convertEdge, dissolveText } from './sketch/ops.js';
import { buildCommands, MENUS, sketchPM, installSnapsMenu } from './commands.js';
import { installAgentLink } from './agent/link.js';
import { coffeeButton } from './ui/support.js';
import { faceFeature, csg } from './geom/mesh.js';
import { massProperties, measureCarefully, carefullyMeasured } from './doc/massprops.js';
import { Frame, fmt, v2 } from './util/math.js';

const SKETCH_FEATURES = new Set(['extrude', 'cutExtrude', 'revolve', 'cutRevolve']);
/** The cursor while a sketch tool is on: a blue crosshair with a white edge and an orange centre, easy to see over lines and the part. */
const TOOL_CURSOR = `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='32' height='32'%3E%3Cpath d='M16 3v10M16 19v10M3 16h10M19 16h10' stroke='white' stroke-width='4'/%3E%3Cpath d='M16 3v10M16 19v10M3 16h10M19 16h10' stroke='%231a5fc0' stroke-width='2'/%3E%3Ccircle cx='16' cy='16' r='2' fill='%23e07b00' stroke='white'/%3E%3C/svg%3E") 16 16, crosshair`;
export class App {
  /** How long a part worker (plan 3.3 step 3) may sit idle before it is closed and its engine emptied. */
  static PART_IDLE_MS = 60000; static SOLIDS_WAIT_MS = 30000; static PART_SOLIDS_MS = 100; /* a part of an assembly built quicker than this is not worth keeping solids for */
  constructor() {
    this.THREE = THREE; this.doc = new PartDoc(); this.selection = []; this.hover = null; this.edit = null; this.edit3d = null; this.tool = null; this.cmdPM = null;
    this.snaps = { point: true, center: true, midpoint: true, quadrant: true, intersection: true, nearest: true, tangent: true, perpendicular: true, parallel: true, hv: true, length: true, angle: true };
    this.opts = { inputDimValue: true, autoNormal: true, autoAngle: true }; try { this.holdRebuild = globalThis.localStorage?.getItem('2dcadcam.holdRebuild') === '1'; } catch { this.holdRebuild = false; } try { this.saveEvery = globalThis.localStorage?.getItem('2dcadcam.saveEverySolid') !== '0'; } catch { this.saveEvery = true; } /* on unless unticked. Its old name ('2dcadcam.saveEvery') is not read: every OK in Options wrote '0' there while it was off by default */ try { this.freezeBarOn = globalThis.localStorage?.getItem('2dcadcam.freezeBar') === '1'; } catch { this.freezeBarOn = false; } /* Tools > Options: Enable Freeze bar (plan 4.3) */ /* Tools > Options: hold rebuilds while changing values (plan 4.2), kept by this app or browser */ this.show = { planes: true, origins: false, /* the part's origin is hidden until View Origins is ticked; a sketch still shows its own */ sketches: true, relations: false, axes: true, points: true, curves: true, threads: true, knurls: true, dims: true, csys: true };
    this.flags = { rapid: false, instant2d: false, instant3d: false, shaded: false, dynMirror: null, grid: false };
    this.vp = new Viewport(document.getElementById('viewport'), document.getElementById('gl'), document.getElementById('overlay'));
    this.vp.onRender = (g) => this.drawOverlay(g);
    this.pm = new PropertyManager(this); this.tree = new Tree(this); this.ribbon = new Ribbon(this);
    installNumpad(); installTextpad(); installPadCaret(); setPictureRedraw(() => this.redraw()); setRelRedraw(() => this.redraw()); this.commands = buildCommands(this); this.asm = new AsmUI(this); this.cam = new CamUI(this); this.drawing = new DrawingUI(this); installSnapsMenu(this); this.snapper = makeSnapper(this); this.lastCmd = null;
    this.buildChrome(); this.bindViewport(); this.bindKeys();
    this._lastAutosave = new URLSearchParams(location.search).has('fresh') ? null : localStorage.getItem('2dcadcam.autosave'); /* not opened here: the app starts on Welcome, which offers the previous session (after a crash or a close, on the iPad and on computers alike) */
    document.addEventListener('contextmenu', (e) => { if (!e.target.closest?.('input, textarea, [contenteditable]')) e.preventDefault(); }, true); /* the browser's own Copy / Select All menu never shows over the app, only in boxes you type in. On Windows it fires after the app's menu has opened under the pointer, so it lands on that menu */
    setParamSource(() => (this.doc.isAssembly ? this.doc.paramChoices() : this.doc.params)); setParamOpener(() => openParams(this)); this.docs = new Documents(this); this.rebuild().after(() => this.vp.zoomToFit(this.ctx.bbox(), false)); this.ribbon.render(); this.started = this.docs.startup().catch(() => {});
    installAgentLink(this); /* Tools > Agent Access: an AI agent through app/agent/2dcad_mcp.py (src/agent) */
    const close = document.createElement('span'); close.id = 'doc-close'; close.textContent = '✕'; attachTip(close, 'Close', 'Closes this document. Others stay open.'); close.addEventListener('pointerup', (e) => { if (e.button !== 0) return; hideTip(); window.cad2dLog?.(`close ${this.doc?.name}: tapped (${e.pointerType})`); this.docs.close().catch((e) => { console.error('Close:', e); alertBox('Close', `Unable to close ${esc(this.doc?.name || '')}: ${esc(e.message)}`, 'error'); }); }); /* on the lift of the finger, not on click: an iPad may take the first tap as a hover and never send the click */ document.getElementById('viewport').appendChild(close);
    const none = document.createElement('div'); none.id = 'no-doc-view'; none.innerHTML = '<div class="nd-logo-img" role="img" aria-label="2DCAD 2026"></div>'; document.getElementById('workarea').appendChild(none);
  }
  // ================= commands =================
  cmd(id) { return this.commands[id] || { label: id, icon: 'featTree', run: () => this.toast(`${id} is not available`) }; }
  cmdState(id) { const c = this.cmd(id); return { disabled: c.unavailable || (c.enabled ? !c.enabled() : false), active: c.active ? c.active() : false }; }
  run(id) { closeMenus(); if (this.docs?.empty && !['new', 'open', 'options', 'agentAccess'].includes(id)) return; /* Agent Access needs no document: an agent can make one */ const c = this.cmd(id); if (c.unavailable) { this.toast(`${c.label} is not available in this version.`); return; } if (this.doc.isAssembly && !this.asm.allowed(id, c)) { this.toast(`${c.label} works in a part document. Open the part to use it.`); return; } if (c.enabled && !c.enabled()) return; if (!c.noRepeat) this.lastCmd = id; c.run(); this.refreshUI(); }
  refreshUI() { this.updateHeadsUp(); this.ribbon.render(); this.updateConfirmCorner(); this.updateStatus(); this.updateQuickbar(); }

  // ================= chrome =================
  buildChrome() {
    const mb = document.getElementById('menubar');
    for (const [name, fn] of Object.entries(MENUS)) { const m = document.createElement('span'); m.className = 'mi'; m.dataset.m = name; m.textContent = name; m.addEventListener('mousedown', (e) => { e.preventDefault(); const r = m.getBoundingClientRect(); const open = m.classList.contains('open'); closeMenus(); if (!open) { m.classList.add('open'); showMenu(fn(this), r.left, r.bottom); } }); m.addEventListener('mouseenter', () => { if (document.querySelector('#menubar .mi.open') && !m.classList.contains('open')) { const r = m.getBoundingClientRect(); closeMenus(); m.classList.add('open'); showMenu(fn(this), r.left, r.bottom); } }); mb.appendChild(m); }
    this.updateQuickbar();
    this.setupFullScreen();
    const tabs = document.getElementById('lp-tabs'); [['FeatureManager design tree', 'part'], ['PropertyManager', 'propTree'], ['ConfigurationManager', 'configTree'], ['DimXpertManager', 'dimxpert'], ['DisplayManager', 'displayMgr']].forEach(([t, ic], i) => { const e = document.createElement('span'); e.className = 'lp-tab' + (i === 0 ? ' active' : ''); e.innerHTML = icon(ic, 18); attachTip(e, t, ''); e.onclick = () => { if (i === 0) this.showPM(false, true); if (i === 1 && this.pm.open) this.showPM(true); }; tabs.appendChild(e); });
    document.querySelector('#fm-filter .filter-ico').innerHTML = icon('filter', 14);
    // heads-up toolbar
    const hu = document.getElementById('headsup'); const H = [ /* Zoom to Fit stays on F and the right-click menu */ ['sectionView', 'Section View', () => this.run('sectionView'), () => !!this.vp.section], '-', ['viewOrient', 'View Orientation', (e) => this.viewOrientMenu(e), null, true], ['normalTo', 'Normal To', () => this.normalToSelection(), null, false, () => this.canNormalTo()], ['displayStyle', 'Display Style', (e) => this.displayStyleMenu(e), null, true], ['hideShow', 'Hide/Show Items', (e) => this.hideShowMenu(e), null, true], ['appearance', 'Edit Appearance', () => this.editAppearance()], ['scene', 'Apply Scene', (e) => this.sceneMenu(e), null, true], ['viewSettings', 'View Settings', (e) => this.viewSettingsMenu(e), null, true]];
    for (const it of H) { if (it === '-') { hu.appendChild(Object.assign(document.createElement('span'), { className: 'hu-sep' })); continue; } const [ic, t, fn, act, dd, vis] = it; const b = document.createElement('span'); b.className = 'hu'; b.innerHTML = icon(ic, 20) + (dd ? '<span class="dd"><span class="caret"></span></span>' : ''); attachTip(b, t, ''); b.addEventListener('mousedown', (e) => { e.preventDefault(); e.stopPropagation(); fn(e); this.updateHeadsUp(); }); b._act = act; b._vis = vis; hu.appendChild(b); }
    // task pane
    const tp = document.getElementById('taskpane'); for (const [ic, t] of [['taskResources', 'Resources'], ['taskLibrary', 'Library: your folder of parts and assemblies'], ['libSave', 'Save to Library'], ['taskAppearance', 'Appearances, Scenes, and Decals'], ['notes', 'Notes for this model']]) { const e = document.createElement('span'); e.className = 'tp'; e.innerHTML = icon(ic, 18); attachTip(e, t, 'Task pane'); e.onclick = () => (ic === 'taskAppearance' ? this.editAppearance() : ic === 'notes' ? this.toggleNotes() : ic === 'taskLibrary' ? this.toggleLibrary() : ic === 'libSave' ? this.saveToLibrary() : this.toast(`${t} is not part of this version.`)); tp.appendChild(e); }
    // splitter
    const sp = document.getElementById('splitter'); sp.addEventListener('mousedown', (e) => { e.preventDefault(); const lp = document.getElementById('leftpane'); const x0 = e.clientX, w0 = lp.offsetWidth; const mv = (ev) => { lp.style.width = Math.max(150, Math.min(600, w0 + ev.clientX - x0)) + 'px'; }; const up = () => { removeEventListener('mousemove', mv); removeEventListener('mouseup', up); }; addEventListener('mousemove', mv); addEventListener('mouseup', up); });
    document.getElementById('cm-collapse').onclick = () => document.getElementById('commandmanager').classList.toggle('collapsed');
    // command search
    const si = document.getElementById('cmdsearch'), sr = document.getElementById('searchresults');
    si.addEventListener('input', () => { const q = si.value.trim().toLowerCase(); sr.innerHTML = ''; if (!q) { sr.classList.add('hidden'); return; } const hits = Object.entries(this.commands).filter(([, c]) => c.label && c.label.toLowerCase().includes(q) && !c.hiddenFromSearch).slice(0, 14); for (const [id, c] of hits) { const d = document.createElement('div'); d.className = 'sr'; d.innerHTML = `${icon(c.icon, 16)}<span>${c.label}</span><small>${c.group || ''}</small>`; d.onmousedown = (e) => { e.preventDefault(); sr.classList.add('hidden'); si.value = ''; this.run(id); }; sr.appendChild(d); } sr.classList.toggle('hidden', !hits.length); });
    si.addEventListener('keydown', (e) => { e.stopPropagation(); if (e.key === 'Enter') { const f = sr.querySelector('.sr'); if (f) f.dispatchEvent(new MouseEvent('mousedown')); } if (e.key === 'Escape') { si.value = ''; sr.classList.add('hidden'); si.blur(); } });
    si.addEventListener('blur', () => setTimeout(() => sr.classList.add('hidden'), 150));
    loadOwnFonts();
    document.getElementById('fileinput').addEventListener('change', (e) => this.openFile(e.target.files[0]));
    document.getElementById('stepinput').addEventListener('change', (e) => { const f = e.target.files[0]; e.target.value = ''; if (f) this.importStep(f, false); }); document.getElementById('stlinput').addEventListener('change', (e) => { const f = e.target.files[0]; e.target.value = ''; if (f) this.importStl(f, false); }); document.getElementById('dxfinput').addEventListener('change', (e) => { const f = e.target.files[0]; e.target.value = ''; if (f) this.importDxf(f, false); });
    const keepNow = () => { this.autosave(); return this.docs?.writeSession(); }; window.cad2dKeepNow = keepNow; // the iPad and Mac apps can close without warning: keep everything the moment the app goes to the background
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') keepNow(); }); window.addEventListener('pagehide', keepNow);
    window.addEventListener('beforeunload', (e) => { keepNow(); if (this.doc.dirty && this.doc.fileHandle) { e.preventDefault(); e.returnValue = ''; } });
  }
  updateQuickbar() {
    const qb = document.getElementById('quickbar'); qb.innerHTML = '';
    const items = [['home', 'Welcome', () => this.docs.showHome()], ['newDoc', 'New (Ctrl+N)', () => this.run('new'), true], ['open', 'Open (Ctrl+O)', () => this.run('open'), true], ['save', 'Save (Ctrl+S)', () => this.run('save'), true], ['snapshot', 'Picture of the model', () => this.snapshot()], ['undo', 'Undo (Ctrl+Z)', () => this.run('undo'), true, () => !this.canUndo()], ['redo', 'Redo (Ctrl+Y)', () => this.run('redo'), true, () => !this.canRedo()], ['select', 'Select', () => this.run('selectTool'), true, null, () => !this.tool && !this.pm.open], ['rebuild', 'Rebuild (Ctrl+B)', () => this.run('rebuild')], ['propTree', 'File Properties', () => this.fileProps()], ['options', 'Options', () => this.run('options'), true]];
    for (const [ic, t, fn, dd, dis, act] of items) { const b = document.createElement('span'); b.className = 'qb' + (dis && dis() ? ' disabled' : '') + (act && act() ? ' active' : ''); b.dataset.ic = ic; b.innerHTML = icon(ic, 18) + (dd ? '<svg class="dd" viewBox="0 0 8 10"><path d="M1 4l3 3 3-3z" fill="#333"/></svg>' : ''); attachTip(b, t, ''); b.onmousedown = (e) => { e.preventDefault(); if (ic === 'save' && e.target.closest('.dd')) { const r = b.getBoundingClientRect(); showMenu([{ label: 'Save', icon: 'save', kb: 'Ctrl+S', action: () => this.run('save') }, { label: 'Save As...', icon: 'save', action: () => this.run('saveAs') }], r.left, r.bottom + 2); return; } fn(); }; qb.appendChild(b); }
  }
  /** The camera button: the model and its background as a PNG, with none of the buttons, names or triad over it. */
  snapshot() {
    const V = this.vp; V.render(); const src = V.renderer.domElement; const W = src.width, H = src.height; if (!W || !H) return;
    // framed on the model: the drawn pixels (the view's background is see-through) with the same margin all round, so it sits in the middle of the picture whatever the window's shape
    const probe = document.createElement('canvas'); probe.width = W; probe.height = H; const pg = probe.getContext('2d', { willReadFrequently: true }); pg.drawImage(src, 0, 0); const px = pg.getImageData(0, 0, W, H).data;
    let x0 = W, y0 = H, x1 = -1, y1 = -1; for (let y = 0; y < H; y++) { const row = y * W * 4; for (let x = 0; x < W; x++) if (px[row + x * 4 + 3] > 8) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; } }
    if (x1 < 0) { x0 = 0; y0 = 0; x1 = W - 1; y1 = H - 1; } const bw = x1 - x0 + 1, bh = y1 - y0 + 1, aspect = W / H;
    let ch = Math.ceil(Math.max(bh, bw / aspect) / 0.75), cw = Math.ceil(ch * aspect); // the view's own shape, the model filling about three quarters of it
    const m = { x: Math.round((cw - bw) / 2), y: Math.round((ch - bh) / 2) };
    const c = document.createElement('canvas'); c.width = cw; c.height = ch; const g = c.getContext('2d');
    const bg = g.createLinearGradient(0, 0, 0, ch); bg.addColorStop(0, '#ffffff'); bg.addColorStop(0.4, '#f1f4f8'); bg.addColorStop(1, '#d6deea'); g.fillStyle = bg; g.fillRect(0, 0, cw, ch); // the view's own background
    g.drawImage(src, x0, y0, bw, bh, m.x, m.y, bw, bh);
    const base = (this.doc.name || 'Part').replace(/[\\/:*?"<>|]/g, '_'); const key = '2dcadcam.shots'; let n = 1; try { const all = JSON.parse(localStorage.getItem(key) || '{}'); n = (all[base] || 0) + 1; all[base] = n; localStorage.setItem(key, JSON.stringify(all)); } catch { n = (this._shots = (this._shots || 0) + 1); }
    const name = `${base}-sht${String(n).padStart(2, '0')}.png`; // each picture of a part gets the next number: 34p-sht01, 34p-sht02...
    c.toBlob(async (blob) => { if (!blob) { this.toast('The picture could not be made.'); return; }
      if (inIPadApp()) { // the iPad and Mac apps: into Photos, or a file wherever the person chooses
        const b = document.querySelector('.qb[data-ic="snapshot"]')?.getBoundingClientRect(); const pick = await new Promise((res) => { showMenu([{ label: 'Save to Photos', icon: 'snapshot', action: () => res('photos') }, { label: 'Save as File...', icon: 'save', action: () => res('file') }], b ? b.left : 200, b ? b.bottom + 2 : 60); /* closed without a choice: nothing happens */ });
        if (!pick) return; if (pick === 'photos') { try { await nativeSavePhoto(name, blob); this.toast(`Saved a picture of the model in Photos: ${name}`); } catch (e) { alertBox('Save to Photos', esc(e.message), 'error'); } return; }
      }
      const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name; document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 4000); this.toast(`Saved a picture of the model: ${name}`); }, 'image/png');
  }
  updateHeadsUp() { document.querySelectorAll('#headsup .hu').forEach((b) => { b.classList.toggle('active', !!(b._act && b._act())); if (b._vis) b.classList.toggle('hidden', !b._vis()); }); }
  showPM(on, userClick) { document.getElementById('fm-view').classList.toggle('hidden', on); document.getElementById('pm-view').classList.toggle('hidden', !on); document.querySelectorAll('.lp-tab').forEach((t, i) => t.classList.toggle('active', on ? i === 1 : i === 0)); if (userClick && this.pm.open) { /* allow peeking the tree while a PM is open */ } }
  toast(m, ms) { toast(m, ms); }
  /** A build that left the native engine: the engine stopping is told (the part was built in the browser engine); the rest only logged. */
  _nativeLeft(n) { window.cad2dLog?.(`native engine not used: ${n.why}`); if (n.stopped && nativeInfo.canLink) askEngineNow(); /* an iPad whose computer went away: its own engine from the next build */ if (n.stopped) this.toast(n.why.charAt(0).toUpperCase() + n.why.slice(1) + '.', 6000); }
  status(t) { document.getElementById('sb-coords').textContent = t; }
  /** The Library (right side): a folder the person chooses, listing its parts and assemblies. A click opens one, or in an assembly inserts the part; Save to Library puts the model there. */
  async toggleLibrary() {
    let P = document.getElementById('lib-pad'); if (P) { P.remove(); return; }
    P = document.createElement('div'); P.id = 'lib-pad'; P.innerHTML = '<div class="np-head"><span class="np-title">Library</span><span class="np-x" title="Close">✕</span></div><div class="lib-bar"></div><div class="lib-list"></div>';
    document.body.appendChild(P); P.querySelector('.np-x').onclick = () => P.remove(); await this.fillLibrary(false);
  }
  async fillLibrary(ask = true) {
    const P = document.getElementById('lib-pad'); if (!P) return; const bar = P.querySelector('.lib-bar'), list = P.querySelector('.lib-list'), title = P.querySelector('.np-title');
    const btn = (label, fn, main) => { const b = document.createElement('button'); b.type = 'button'; b.className = 'lib-btn' + (main ? ' main' : ''); b.textContent = label; b.onclick = fn; return b; };
    const say = (t) => { const d = document.createElement('div'); d.className = 'lib-msg'; d.textContent = t; list.appendChild(d); };
    const choose = async () => { try { if (await pickLibrary()) await this.fillLibrary(true); } catch (e) { alertBox('Library', esc(e.message), 'error'); } };
    bar.innerHTML = ''; list.innerHTML = '';
    if (!(await libraryWay())) { title.textContent = 'Library'; say('This browser cannot reach a folder on this computer. Use the 2DCAD app, or Chrome or Edge.'); return; }
    const folder = await libraryFolder(); if (!folder) { title.textContent = 'Library'; say('Choose a folder on this device for the parts and assemblies you keep for later work. 2DCAD remembers it, and opens it here from now on. To use another folder later: Tools > Options.'); bar.append(btn('Choose Folder...', choose, true)); return; }
    title.textContent = `Library: ${folder.name}`; bar.append(btn('↻', () => this.fillLibrary(true))); // the folder is changed in Tools > Options
    let L; try { L = await listLibrary(ask); } catch (e) { if (e.needsAsk) { say('Allow 2DCAD into the folder to see what is in it.'); bar.prepend(btn('Allow', () => this.fillLibrary(true), true)); return; } say(e.gone ? 'The Library folder is no longer there. Choose it again.' : e.message); if (e.gone) bar.prepend(btn('Choose Folder...', choose, true)); return; }
    this.libFiles = L?.files || []; if (!this.libFiles.length) { say('The folder has no parts or assemblies yet. The Save to Library button, under this one on the right, puts a model there.'); return; }
    const asm = this.doc.isAssembly; if (asm) say('Click a part to insert it into this assembly.');
    for (const f of this.libFiles) {
      const isAsm = /\.2dasm$/i.test(f.name); const row = document.createElement('div'); row.className = 'lib-row'; const when = f.mtime ? new Date(f.mtime * 1000) : null;
      row.innerHTML = `${icon(isAsm ? 'assembly' : 'part', 16)}<span class="lib-name"></span><span class="lib-date">${when && !isNaN(when) ? when.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: '2-digit' }) : ''}</span>`; row.querySelector('.lib-name').textContent = f.name.replace(/\.(2dcad|2dasm)$/i, ''); row.title = f.name;
      row.onclick = () => this.openFromLibrary(f.name); list.appendChild(row);
    }
  }
  async openFromLibrary(name) {
    try {
      const r = await readLibrary(name);
      if (this.doc.isAssembly && /\.2dcad$/i.test(name)) { if (this.cmdPM?.kind !== 'asmInsert') this.run('asmInsert'); const key = await this.asm.addFiles([r.file]); if (key) this.asm.pickPart(key); return; }
      await this.openFile(r.file, r.handle || null, r.serverFile || null);
    } catch (e) { alertBox('Library', `Unable to open ${esc(name)}: ${esc(e.message)}`, 'error'); }
  }
  async saveToLibrary() {
    try {
      if (!(await libraryWay())) { alertBox('Save to Library', 'This browser cannot reach a folder on this computer. Use the 2DCAD app, or Chrome or Edge.', 'error'); return; }
      if (!(await libraryFolder()) && !(await pickLibrary())) return; // no Library yet: choose its folder first
      if (!document.getElementById('lib-pad')) { try { this.libFiles = (await listLibrary(true))?.files || []; } catch { this.libFiles = []; } } // to warn before replacing a file
      const { text, ext } = await libraryFileText(this); const base = (this.doc.fileName && this.doc.fileName.toLowerCase().endsWith(ext) ? this.doc.fileName : `${this.doc.name || 'Part1'}${ext}`).replace(/[\\/:*?"<>|]/g, '_');
      if ((this.libFiles || []).some((f) => f.name.toLowerCase() === base.toLowerCase()) && !(await confirmBox('Save to Library', `${esc(base)} is already in the Library. Replace it with this one?`, 'Replace', 'Cancel'))) return;
      const r = await writeLibrary(base, text); libraryAfterSave(this, r); this.toast(`Saved ${r.name} in the Library`); await this.fillLibrary(true);
    } catch (e) { alertBox('Save to Library', esc(e.message), 'error'); }
  }
  /** The Notes pad (right side): free text kept in the model's own file, for whatever the model needs remembering. */
  toggleNotes(show) {
    let P = document.getElementById('notes-pad'); if (P && show !== true) { P.remove(); return; }
    if (!P) {
      P = document.createElement('div'); P.id = 'notes-pad'; P.innerHTML = '<div class="np-head"><span class="np-title"></span><span class="np-x" title="Close">✕</span></div><textarea placeholder="Notes for this model. They are saved in its file."></textarea>';
      document.body.appendChild(P); P.querySelector('.np-x').onclick = () => P.remove();
      const T = P.querySelector('textarea'); T.addEventListener('keydown', (e) => e.stopPropagation()); // typing here is text, not shortcuts
      T.addEventListener('input', () => { const D = P._doc; if (!D) return; D.notes = T.value; D.dirty = true; this.updateStatus(); clearTimeout(this._notesT); this._notesT = setTimeout(() => this.autosave(), 700); });
    }
    this.bindNotes(true);
  }
  bindNotes(force) { const P = document.getElementById('notes-pad'); if (!P || (!force && P._doc === this.doc)) return; P._doc = this.doc; P.querySelector('.np-title').textContent = `Notes: ${this.doc.name}`; P.querySelector('textarea').value = this.doc.notes || ''; }
  updateStatus() { this.bindNotes();
    const st = document.getElementById('sb-state'); st.className = '';
    if (this.edit) { const s = this.edit.sk.status; st.textContent = s; st.className = s === 'Under Defined' ? 'under' : s === 'Fully Defined' ? 'full' : 'over'; document.getElementById('sb-left').textContent = `Editing ${this.edit.feat.name}`; }
    else if (this.edit3d) { st.textContent = 'Editing 3DSketch'; document.getElementById('sb-left').textContent = `Editing ${this.edit3d.feat.name}`; }
    else if (this.doc.isAssembly) { const s = this.ctx?.asm?.status || 'Under Defined'; st.textContent = `${s}   Editing Assembly`; st.className = s === 'Under Defined' ? 'under' : s === 'Fully Defined' ? 'full' : 'over'; document.getElementById('sb-left').textContent = '2DCAD 2026'; }
    else if (this.doc._needsRebuild) { st.textContent = 'Rebuild needed (Ctrl+B)   Editing Part'; st.className = 'needs'; document.getElementById('sb-left').textContent = '2DCAD 2026'; }
    else { st.textContent = 'Editing Part'; document.getElementById('sb-left').textContent = '2DCAD 2026'; }
    document.getElementById('doctitle').textContent = this.edit ? `${this.edit.feat.name} of ${this.doc.name}` : this.doc.name + (this.doc.dirty ? ' *' : '');
    document.title = this.docs?.empty ? '2DCAD' : `2DCAD — ${this.doc.name}${this.docs?.linked(this.doc) ? ` (in ${this.doc.asmLink.asm.name})` : ''}`;
    document.querySelector('#quickbar .qb[data-ic=rebuild]')?.classList.toggle('needs', !!this.doc._needsRebuild && !this.doc.isAssembly); /* plan 4.2.1: the Rebuild button turns yellow while a held change waits */
    const bc = document.getElementById('vp-breadcrumb'); bc.innerHTML = `<span style="opacity:.8">${icon(this.doc.isAssembly ? 'assembly' : 'part', 14)}</span><span>${this.doc.name} (Default)</span>`;
  }
  updateConfirmCorner() {
    const cc = document.getElementById('confirm-corner'); cc.innerHTML = '';
    const add = (ic, tip, fn) => { const b = document.createElement('span'); b.className = 'cc'; b.innerHTML = icon(ic, 30); attachTip(b, tip, ''); b.onmousedown = (e) => { e.preventDefault(); e.stopPropagation(); fn(); }; cc.appendChild(b); };
    if (this.pm.open && this.pm.cfg.onOK) { add('ok', 'OK', () => this.pmOK()); add('cancel', 'Cancel', () => this.pmCancel()); }
    else if (this.edit || this.edit3d) { add('exitSketch', 'Exit Sketch', () => this.exitSketch(true)); add('cancel', 'Discard changes and exit', () => this.discardSketch()); }
  }

  // ================= rebuild & display =================
  /** Rebuilds and shows the document. Returns a promise of the finished build (performance plan 2.A): today the build runs at once and the promise is already settled; once it runs in a worker (2.B) it comes later. Code that reads this.ctx, lastRebuildMs or the errors after a rebuild waits for it: `.after(fn)` runs fn at once when the build is already done (so today nothing changes order) and when it arrives otherwise. A newer rebuild replaces one not started yet. `globalThis.__deferRebuild` (tests) makes every rebuild come later, to find code that does not wait. */
  rebuild(opts = {}) {
    if (opts.hold && this.holdRebuild && !this.doc.isAssembly) { /* plan 4.2.1: a value change is kept and the part marked "Rebuild needed" until Ctrl+B (or Save, Export, CAM, Mass Properties) */
      this.doc._needsRebuild = true; this.updateStatus(); this.redraw?.(); const q = Promise.resolve(this.ctx); q.done = true; q.after = (fn) => fn(this.ctx); return q; }
    if (!opts.live && opts.upto == null && !this.edit && !this.edit3d && this.doc._needsRebuild) { this.doc._needsRebuild = false; this.updateStatus(); } /* this build takes in the held changes */
    let p;
    if (this._useWorker()) { /* plan 2.B/2.C, Help > Build in Background (on by default): the part is built in the worker; the screen keeps the last build until the new one arrives */
      const gen = (this._rbGen = (this._rbGen || 0) + 1); const doc = this.doc; const W = this._docWorker(doc); /* its own, so it does not wait for another document's build (plan 5.3.2) */
      if (!this.ctx || this.ctx.doc !== doc) { this.ctx = new BuildCtx(doc); this.ctx._placeholder = true; this.updateScene(); } /* a document's first build (start-up, open, switch): its planes until the part arrives, never another document's part */
      const upto = opts.upto ?? this._buildUpto(); const key = this._uptoKey(doc, upto); /* opts.upto: an Instant3D drag step builds the part only up to the dragged feature (plan 4.1.1) */
      const send = () => {
        if (gen !== this._rbGen) { /* a newer rebuild was asked for while the worker was busy: only that one is built */
          if (doc === this.doc || !doc._openBox) return this._rbLast;
          if (!this.docs?.list.includes(doc)) { this._openDone(doc, false); return this._rbLast; } /* closed meanwhile */
        } /* but a part being opened, with another document opened after it, is still built: it was dropped, and stayed on "Opening" (Windows 21h) */
        const sent = W.build(doc, upto, { live: !!opts.live }); W._building = sent.catch(() => {});
        const job = this._buildJob(doc, sent.id, opts);
        return sent.then(({ ctx, ms, perf, mb, saved }) => { job.end(); if (saved) window.cad2dLog?.(`open ${doc.name}: shown from the solids in its file`); takePerf(doc, perf, mb); doc._stopped = false; ctx._uptoKey = key;
          if (gen !== this._rbGen || doc !== this.doc) { if (doc !== this.doc) this._openDone(doc, false); else if (key === this._wantKey) this._applyBuild(ctx, ms, { ...opts, keepSel: true, live: true }); /* an older state of the same part (an Instant3D drag): shown while the newest is built */ return this._rbLast; }
          const first = !!this.ctx?._placeholder && !doc._openBox; this._applyBuild(ctx, ms, opts); this._openDone(doc); if (first && doc === this.doc && this.ctx?.bodies?.length) this.vp.zoomToFit(this.fitBox()); /* the part shown for the first time after its opening was stopped (Cancel, then Ctrl+B): zoomed to it, as opening does (Windows 18a) */ return this.ctx; },
        (e) => { job.end(); if (e?.cancelled) { takePerf(doc, e.perf, e.mb); const opening = !!doc._openBox, on = e.hard ? 'starts again from the last saved solids, or from the first feature (the engine was in the middle of a step and had to be ended)' : 'goes on from where it stopped'; this._openDone(doc, false); doc._stopped = true; if (doc === this.doc) { this.toast(opening || this.ctx?._placeholder ? `Opening stopped: ${doc.name} is not built yet. Rebuild (Ctrl+B) ${on}.` : `Rebuild stopped: the model shows the last finished rebuild. Rebuild (Ctrl+B), or the next change, ${on}.`, 6000); window.cad2dLog?.(`rebuild ${doc.name} stopped by the user`); } return this.ctx; } /* Cancel: what was built so far is kept in the worker, so the next build goes on from there */
          console.warn('build worker:', e); this.workerFallbacks = (this.workerFallbacks || 0) + 1; /* counted, so a check cannot pass on the old way unnoticed */ if (gen !== this._rbGen) return this._rbLast; this._rebuildNow(opts); this._openDone(doc); return this.ctx; }); };
      this._wantKey = key; p = W._building ? W._building.then(send) : send(); /* one build in each worker at a time: rebuilds asked for meanwhile wait, and only the newest is sent */
      const q = p; q.then(() => { q.done = true; }, () => { q.done = true; }); /* settled: .after runs at once from now on */ }
    else if (this.doc?.isAssembly && this.exactWorker() && this._partsToBuild(this.doc).length && this.doc._partsStopped && !opts.parts) { p = Promise.resolve(this.ctx); p.done = true; } /* Cancel stopped its parts: kept as it is until Rebuild (or inserting a part) asks for them again; putting it together here would build them here, the window frozen */
    else if (this.doc?.isAssembly && this.exactWorker() && this._partsToBuild(this.doc).length) { /* plan 2.B: an assembly whose parts are not built yet gets them from the worker first (an intake manifold took 13 s here, the window frozen); then it is put together here, which is quick */
      const gen = (this._rbGen = (this._rbGen || 0) + 1); const doc = this.doc;
      if (!this.ctx || this.ctx.doc !== doc) { this.ctx = new AsmCtx(doc); this.ctx._placeholder = true; this.updateScene(); }
      p = this.partsReady(doc).then((r) => { if (gen !== this._rbGen || doc !== this.doc) return this._rbLast;
        if (r?.stopped) { const n = this._partsToBuild(doc).length; this.toast(`Stopped: ${n} part${n > 1 ? 's are' : ' is'} not built${this.ctx?._placeholder ? ', so the assembly is not shown yet' : ''}. Rebuild (Ctrl+B) builds ${n > 1 ? 'them' : 'it'}, going on from where it stopped.`, 6000); return this.ctx; }
        const first = !!this.ctx?._placeholder; this._rebuildNow(opts); if (first && doc === this.doc && this.ctx?.bodies?.length) this.vp.zoomToFit(this.fitBox()); /* the assembly shown for the first time (opened, or built after a Cancel): zoomed to it, as a part is (Windows 17e) */ return this.ctx; });
      const q = p; q.then(() => { q.done = true; }, () => { q.done = true; }); }
    else if (!globalThis.__deferRebuild) { this._rebuildNow(opts); p = Promise.resolve(this.ctx); p.done = true; }
    else { const gen = (this._rbGen = (this._rbGen || 0) + 1); p = new Promise((res, rej) => setTimeout(() => { if (gen !== this._rbGen) { res(this._rbLast); return; } try { this._rebuildNow(opts); res(this.ctx); } catch (e) { rej(e); } }, 0)); }
    p.after = (fn) => (p.done ? fn(this.ctx) : p.then(() => fn(this.ctx)));
    this._rbLast = p; return p;
  }
  /** Tools > Options, "Hold rebuilds while changing values" (plan 4.2.1). Turning it off builds any held change at once. */
  /** Tools > Options, Document Properties, Image Quality (plan 4.4): the part's screen copy, 0 coarsest to 8 finest, 4 standard. Saved in the part; the part is built again (kept builds: only its screen copy is new). */
  setImageQuality(q) { const D = this.doc; if (!D || D.isAssembly) return; q = Math.max(0, Math.min(8, Math.round(+q))); if (!Number.isFinite(q) || q === (D.imageQuality ?? 4)) return; D.imageQuality = q; D.dirty = true; this.tree?.render?.(); for (const b of this.ctx?.bodies || []) delete b.dispGeom; this.rebuild({ keepSel: true }); }
  /** Tools > Options, Enable Freeze bar (plan 4.3): shows the bar in the tree; a part with frozen features shows it anyway. */
  setFreezeBar(on) { on = !!on; this.freezeBarOn = on; try { globalThis.localStorage?.setItem('2dcadcam.freezeBar', on ? '1' : '0'); } catch { /* private mode */ } this.tree?.render(); }
  /** Moves the freeze bar to just before feature index `i` (0: nothing frozen). It cannot go below the rollback bar. Features above it are kept as built and never built again (plan 4.3). */
  freezeTo(i) { const D = this.doc; if (D.isAssembly) return; i = Math.max(0, Math.min(i, D.activeCount())); if (i === (D.freeze || 0)) { this.tree?.render(); return; } D.freeze = i; D.dirty = true; this.tree?.render(); if (i) this.rebuild({ keepSel: true }); /* they are built already: this only keeps their build apart */ }
  /** A change to features that are frozen asks to move the freeze bar above them first (plan 4.3). Returns true when the change must stop here; `again` runs it once the bar has moved. */
  frozenStop(uids, again, what = 'edit') { const D = this.doc; if (D.isAssembly || !D.freeze) return false; const idx = [].concat(uids).map((u) => D.indexOf(u)).filter((i) => i >= 0 && i < D.freeze); if (!idx.length) return false;
    const first = Math.min(...idx); const f = D.features[first];
    confirmBox('Frozen Feature', `<b>${esc(f.name)}</b> is above the freeze bar, so it is not built again. To ${what} it, the freeze bar must move to just above it (the features from it down are then built again when they change).<br><br>Move the freeze bar?`, 'Move Freeze Bar', 'Cancel').then((ok) => { if (!ok) return; this.freezeTo(first); again?.(); });
    return true; }
  setHoldRebuild(on) { on = !!on; if (on === this.holdRebuild) return; this.holdRebuild = on; try { globalThis.localStorage?.setItem('2dcadcam.holdRebuild', on ? '1' : '0'); } catch { /* private mode */ } if (!on && this.doc._needsRebuild) this.rebuild({ keepSel: true }); this.updateStatus(); }
  /** Before anything that reads the part (Save, Export, CAM, Mass Properties): builds the changes held by the option above, if any (plan 4.2.3). */
  ensureBuilt() { if (!this.doc?._needsRebuild || this.doc.isAssembly) return Promise.resolve(); return new Promise((res) => this.rebuild({ keepSel: true }).after(() => res())); }
  /** Rebuild (Ctrl+B, plan 4.2.2): builds only what changed: features before the first changed one come from kept builds. Force Rebuild (Ctrl+Q) makes every feature again. */
  /** The document as it is now, on the screen: held changes built, and a rebuild still running waited for. For everything written out
   *  of it (export, G-code): an STL saved during a rebuild was the part before the change, without a word. Throws when it cannot be
   *  had: the rebuild was stopped with Cancel, or another document was brought to the front. */
  async current() {
    const doc = this.doc; await this.ensureBuilt(); let p = this._rbLast; while (p && !p.done && this.doc === doc) { await p; if (this._rbLast === p) break; p = this._rbLast; }
    if (this.doc !== doc) throw new Error('Another document was brought to the front while the rebuild was running, so nothing was written. Try again.');
    if (doc?._stopped || doc?._partsStopped) throw new Error('The rebuild was stopped, so the screen does not show the model as it is now, and nothing was written. Rebuild (Ctrl+B) first.');
  }
  rebuildNeeded() { const t0 = performance.now(), asm = this.doc.isAssembly; this.rebuild({ keepSel: true, parts: true }).after(() => !this.doc._stopped && !this.doc._partsStopped && this.toast(`Rebuilt in ${Math.round(asm ? performance.now() - t0 : this.lastRebuildMs || 0)} ms${this.ctx.errors.size ? ` — ${this.ctx.errors.size} error(s)` : ''}`)); }
  /** Whether this rebuild goes to the build worker: only when asked for, and for a part. While a sketch is edited, the worker builds the part up to it. */
  _useWorker(doc = this.doc) { return !!doc && !doc.isAssembly && !!this.exactWorker(); }
  /** Build in Background: the parts of assembly `doc` (every component's, or those of `keys`) not built yet are built in the worker; resolves when they are in. Parts it cannot build (set by the assembly's formulas, referring to other parts) and any it fails on are built here when they are needed, as before. */
  partsReady(doc, keys = null) {
    const W = doc?.isAssembly && this.exactWorker(); if (!W) return Promise.resolve();
    doc.applyParams?.(); /* the values the assembly's formulas set in its parts, worked out before the parts are sent (they go with them) */ const want = this._partsToBuild(doc, keys); if (!want.length) return Promise.resolve();
    const jobs = (doc._partJobs ||= new Map()); doc._partsStopped = false; const box = this._partsBox(doc);
    const where = this._spreadParts(doc, want.filter((k) => !jobs.has(k)), W); /* plan 3.3 step 3: several parts at once, each worker on its own engine */
    return Promise.all(want.map((k) => {
      let p = jobs.get(k);
      if (!p) { const json = doc.parts[k].json; const pd = doc.newPartDoc(k); const t0 = performance.now(); const sig = doc.numericSig?.(k); const Wk = where.get(k) || W;
        const sent = Wk.buildPart(doc, k, doc.workerJSON?.(k) ?? json, pd, { solids: doc.solidsOf?.(k)?.S, drop: !!doc._resolve?.delete(k) }); box.add(k, sent.id);
        p = sent.then(({ ctx, saved, ms, cost }) => { const kept = doc.setBuiltPart(k, json, pd, ctx, sig); if (kept) { if (saved) doc.lightParts?.add(k); else doc.lightParts?.delete(k); const have = !!doc.solidsOf?.(k); if (saved ? !have /* the worker had them still, after Undo */ : ms >= App.PART_SOLIDS_MS || (cost >= App.PART_SOLIDS_MS && !have) /* built earlier in its own tab */) this._keepPartSolids(doc, k, Wk, json); } window.cad2dLog?.(`assembly part ${doc.parts[k]?.name} ${saved ? 'shown from its saved solids' : 'built in the worker'}${kept ? '' : ' but not used (changed meanwhile)'}, ${Math.round(performance.now() - t0)} ms`); },
          (e) => { if (e?.cancelled) { doc._partsStopped = true; return; } /* Cancel: not built, and not built here either; Rebuild builds it */ console.warn('build worker:', e); this.workerFallbacks = (this.workerFallbacks || 0) + 1; (doc._workerFailed ||= new WeakSet()).add(json); /* built here from now on, not tried again in the worker every rebuild */ }).finally(() => jobs.delete(k));
        p.finally(() => box.done(k)); jobs.set(k, p); }
      return p; })).then(() => ({ stopped: !!doc._partsStopped })).finally(() => this._idleParts());
  }
  /** Performance plan 3.3 step 3: which worker builds which part. With the native engine and its pool, an assembly with two or more
   *  parts to build gets up to one worker per engine (the page's own worker and part workers on slots 1, 2, ...); the biggest parts
   *  go first, each to the worker with the least to do. Otherwise every part goes to the page's own worker, as before. */
  _spreadParts(doc, keys, W) {
    const where = new Map(); const pool = this._enginePool();
    if (pool > 1) for (const k of keys) { const H = this._openPartWorker(doc, k); if (H) where.set(k, H); } /* open in its own tab with the same features: built there already */
    const free = (n) => { const L = []; for (let i = 0; i < pool && L.length < n; i++) { const P = i ? this._partWorker(i) : W; if (P && !P.busy) L.push(P); } return L; }; /* not behind another document's build (plan 5.3) */
    const light = keys.filter((k) => !where.has(k) && doc.solidsOf?.(k)); if (light.length && W.busy) { const P = free(1)[0]; if (P) for (const k of light) where.set(k, P); } /* one with saved solids takes a worker a moment: not worth starting another, unless the page's own is busy */
    keys = keys.filter((k) => !where.has(k) && !doc.solidsOf?.(k)); if (!keys.length) return where;
    const n = Math.min(pool, keys.length); const workers = pool > 1 ? free(n) : [W]; if (!workers.length) workers.push(W);
    if (workers.length < 2 && workers[0] === W) return where;
    const size = new Map(keys.map((k) => [k, JSON.stringify(doc.parts[k].json).length])); const load = new Map(workers.map((w) => [w, 0]));
    for (const k of [...keys].sort((a, b) => size.get(b) - size.get(a))) { let best = workers[0]; for (const w of workers) if (load.get(w) < load.get(best)) best = w; load.set(best, load.get(best) + size.get(k)); where.set(k, best); }
    window.cad2dLog?.(`assembly ${doc.name}: ${keys.length} parts over ${workers.length} workers`);
    return where;
  }
  /** The solids of a part just built for assembly `doc`, asked of the worker that built it and kept for Save (plan 5.2). */
  _keepPartSolids(doc, k, W, json) {
    if (!W.partSolids || !doc.solids) return; const J = (doc._solidJobs ||= new Set());
    const p = W.partSolids(doc, k, doc.workerJSON(k)).then((r) => { if (r.solids && doc.parts[k]?.json === json) doc.solids.set(k, { S: r.solids, file: false, sig: partSig(json) }); }, (e) => { if (!e?.cancelled) console.warn('saving a part\'s solids:', e); }).finally(() => J.delete(p)); J.add(p);
  }
  /** Save of an assembly waits for the solids still being collected, half a minute at most. */
  async partSolidsDone(doc) { if (!doc?._solidJobs?.size) return; let timer = 0; await Promise.race([Promise.all([...doc._solidJobs]), new Promise((r) => { timer = setTimeout(r, App.SOLIDS_WAIT_MS); })]); clearTimeout(timer); }
  /** The worker of document `doc` (plan 5.3.2): each open part has its own, with its own engine, while the pool has one free, so
   *  documents build at the same time; more documents than engines share them. Assemblies, parts opened from one, and everything
   *  without the native engine's pool use the page's own worker. A document keeps its worker (its builds are kept there). */
  _docWorker(doc) {
    const E = this.exactWorker(); const W = this.buildWorker || E; const pool = this._enginePool(); if (!W || !doc || doc.isAssembly || doc.asmLink) return W;
    const M = (this._homeOf ||= new WeakMap()); const had = M.get(doc); if (had && !had.broken) return had;
    if (pool < 2 || !doc.features?.length) return W; /* an empty part takes none yet */
    let best = 0, score = Infinity; for (let i = 0; i < pool; i++) { const P = i ? this._partWorkers?.get(i) : W; const s = P && !P.broken ? this._homes(P) + (P.busy ? 0.5 : 0) : 0.25; /* one not started yet: after a free one that is running */ if (s < score) { score = s; best = i; } }
    const P = best ? this._partWorker(best) || W : W; M.set(doc, P); return P;
  }
  /** How many open documents have worker `P` as their own. */
  _homes(P) { let n = 0; for (const d of new Set([...(this.docs?.list || []), this.doc])) if (d && this._homeOf?.get(d) === P) n++; return n; }
  /** The worker that has part `k` of assembly `doc` built already, because the same part is open as a document of its own; or null. */
  _openPartWorker(doc, k) { let sig = null; for (const d of this.docs?.list || []) { const P = !d.isAssembly && this._homeOf?.get(d); if (!P || P.broken) continue; sig ??= partSig(doc.workerJSON(k)); if (partSig(d.toJSON()) === sig) return P; } return null; }
  /** A document was closed: its worker is ended after a while when no other document uses it. */
  docClosed(doc) { for (const P of [this.buildWorker, ...(this._partWorkers?.values() || [])]) P?.abandonDoc?.(doc); /* nobody waits for its builds and previews any more */ if (this._homeOf?.delete(doc)) this._idleParts(); }
  /** How many engines the app's server may run for this page (its pool), 1 without the native engine. */
  _enginePool() { return nativePool(); }
  /** Part worker `slot` (engine `slot` of the app's pool), started when first needed. */
  _partWorker(slot) {
    const M = (this._partWorkers ||= new Map()); let P = M.get(slot);
    if (P && !P.broken) return P;
    try { P = new BuildWorker(slot); P.onProgress = (m) => this._buildProgress(m); P.onNative = (n) => this._nativeLeft(n); P.onStop = () => window.cad2dLog?.(`part worker ${slot}: ended in the middle of a step, started again`); P.onRestart = (m) => window.cad2dLog?.(`part worker ${slot}: exact engine restarted (${m.cause}, ${m.mb} MB)`); M.set(slot, P); return P; } catch (e) { console.warn('part worker:', e); return null; }
  }
  /** Part workers with nothing to do for a minute are closed, and their engines emptied (each holds its parts' solids). */
  _idleParts() {
    clearTimeout(this._idleT); if (!this._partWorkers?.size) return;
    this._idleT = setTimeout(() => { for (const [k, P] of this._partWorkers) { if (P.busy || this._homes(P)) continue; P.close(); this._partWorkers.delete(k);
      fetch(`/api/engine/call?slot=${k}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ fn: 'reset' }) }).catch(() => {}); }
      if (this._partWorkers.size) this._idleParts(); }, App.PART_IDLE_MS);
  }
  /** Progress and Cancel for the parts an assembly gets from the build worker (partsReady): one box per assembly, shown after a
   *  moment: "Part 1 of 2: an intake manifold: building 19 of 56: Runner 1", a bar and Cancel, which stops every part still to come. */
  _partsBox(doc) {
    if (doc._partsBox) return doc._partsBox;
    const ids = (this._partIds ||= new Map()); const keys = []; const left = new Map(); let B = null, timer = null;
    const name = (k) => doc.parts[k]?.name || 'part';
    const show = () => { B = this._progressBox(doc, `Building parts for ${doc.name}`, false, {
      prefix: () => { const k = B?.cur; /* (B is not set yet on the box's first tick) */ const i = k != null ? keys.indexOf(k) : -1; if (i < 0) return ''; /* no part under way yet: the idle line says how many */ return `${keys.length > 1 ? `Part ${i + 1} of ${keys.length}: ` : ''}${name(k)}: `; },
      idle: (s) => `building ${keys.length} part${keys.length > 1 ? 's' : ''} in the background: ${s} s`,
      nothingAfter: () => left.size <= 1, /* the last part is preparing to show: Windows 17e saw Cancel stay up then */
      cancel: () => { for (const id of left.values()) for (const w of [this.buildWorker, ...(this._partWorkers?.values() || [])]) w?.cancel(id); /* whichever worker has it (ids are unique across workers) */ window.cad2dLog?.(`assembly ${doc.name}: Cancel pressed while building parts`); } });
      B.setId(1); for (const [k, id] of left) ids.set(id, { key: k, box: B }); };
    const R = doc._partsBox = {
      add: (k, id) => { keys.push(k); left.set(k, id); if (B) ids.set(id, { key: k, box: B }); else if (!timer) timer = setTimeout(show, 300); },
      done: (k) => { ids.delete(left.get(k)); left.delete(k); if (left.size) return; clearTimeout(timer); if (B) { clearInterval(B.iv); B.el.remove(); } doc._partsBox = null; },
    };
    return R;
  }
  _partsToBuild(doc, keys = null) { return doc.partsToBuild(keys).filter((k) => !doc._workerFailed?.has(doc.parts[k].json)); }
  /** The build worker when Build in Background is on (the default since plan 2.C) and the exact engine is on (else null). Assemblies are put together here, from parts built in it (partsReady), and use it for Interference Detection. */
  exactWorker() {
    if (!workerWanted() || typeof Worker === 'undefined' || !kernel()) return null; /* with the exact engine off, parts build here as meshes */
    try { if (!this.buildWorker) { this.buildWorker = new BuildWorker(); this.buildWorker.onProgress = (m) => this._buildProgress(m); this.buildWorker.onNative = (n) => this._nativeLeft(n); this.buildWorker.onStop = () => window.cad2dLog?.('build worker: ended in the middle of a step, started again'); this.buildWorker.onRestart = (m) => { const cause = m.cause === 'memory' ? 'Freeing memory for the exact geometry' : 'Rebuilding the exact geometry'; (this.perfLog || (this.perfLog = { restarts: [] })).restarts.push({ time: new Date().toLocaleTimeString(), cause: cause + (m.kept ? ' (background; builds kept)' : ' (background)'), mb: m.mb, document: this.doc?.name }); window.cad2dLog?.(`build worker: exact engine restarted (${m.cause}, ${m.mb} MB${m.kept ? ', builds kept' : ''})`); }; } } catch (e) { console.warn('build worker:', e); return null; }
    return this.buildWorker.broken ? null : this.buildWorker;
  }
  /** How far a rebuild goes: up to the sketch being edited, else every active feature. */
  _buildUpto() { return this.edit ? this.doc.indexOf(this.edit.feat.uid) : this.edit3d ? this.doc.indexOf(this.edit3d.feat.uid) : this.doc.activeCount(); }
  /** Which features a build up to `upto` holds (Build in Background): a build already on screen is used again when it holds the same ones. */
  _uptoKey(doc, upto) { return doc.features.slice(0, upto).map((f) => f.uid + (f.suppressed ? 's' : '')).join(','); }
  /** Shows a finished build: what every rebuild ends with. `live` (an Instant3D drag): only the model, not the tree or a save. */
  _applyBuild(ctx, ms, opts = {}) {
    this.ctx = ctx; this.lastRebuildMs = ms;
    window.cad2dLog?.(`rebuild ${this.doc.name} ${Math.round(ms)} ms (worker), errors: ${[...ctx.errors.entries()].map(([u, m]) => (this.doc.get(u)?.name || u) + ': ' + m).join('; ') || 'none'}`);
    if (!opts.keepSel) this.selection = this.selection.filter((r) => this.refAlive(r));
    this.cam.dirty = true; this.updateScene(); if (opts.live) { this.redraw(); return; } this.tree.render(); this.refreshUI(); this.autosave();
  }
  /** What Save puts in the part file beside its features `json` (doc/solids.js, plan 5.1): the finished solids, so opening shows the part at once. Null when there are none to keep (no worker, not built, a failure or half a minute gone): the file is then saved without them and opens by rebuilding, as before. */
  async solidsFor(doc, json) {
    doc._saved = null; const W = doc.isAssembly || !doc.activeCount() || doc._stopped || !this.exactWorker() ? null : this._docWorker(doc); if (!W) return null;
    const j = { ...json }; delete j.versions; let timer = 0;
    try { const r = await Promise.race([W.solids(doc, j, this.saveEvery), new Promise((_, no) => { timer = setTimeout(() => no(new Error('it took too long')), App.SOLIDS_WAIT_MS); })]);
      doc._saved = r.solids || null; window.cad2dLog?.(`save ${doc.name}: solids ${r.solids ? `${Math.round(r.solids.data.length / 1024)} KB` : 'none'}, ${Math.round(r.ms)} ms`); return doc._saved; }
    catch (e) { console.warn('saving the solids:', e); window.cad2dLog?.(`save ${doc.name}: without its solids (${e?.message || e}); it opens by rebuilding`); return null; } finally { clearTimeout(timer); }
  }
  /** Tools > Options, "Save every feature's solid" (plan 5.1.2; on by default since 2026-12-22): somewhat bigger files, and a feature anywhere in the tree is quick to change right after opening. */
  setSaveEvery(on) { this.saveEvery = !!on; try { globalThis.localStorage?.setItem('2dcadcam.saveEverySolid', on ? '1' : '0'); } catch { /* private mode */ } }
  /** The build the latest rebuild gives, when it is ready. */
  built() { return this._rbLast || Promise.resolve(this.ctx); }
  _rebuildNow(opts = {}) {
    const t0 = performance.now(); const upto = opts.upto ?? (this.edit ? this.doc.indexOf(this.edit.feat.uid) : this.edit3d ? this.doc.indexOf(this.edit3d.feat.uid) : this.doc.activeCount());
    const f0 = exactFailures(); this.ctx = this.doc.rebuild(upto, { live: !!opts.live }); this.doc._stopped = false; this.lastRebuildMs = performance.now() - t0;
    window.cad2dLog?.(`rebuild ${this.doc.name} ${Math.round(this.lastRebuildMs)} ms, errors: ${[...this.ctx.errors.entries()].map(([u, m]) => (this.doc.get(u)?.name || u) + ': ' + m).join('; ') || 'none'}`); // kept on the device for diagnosis
    const fresh = (msg) => { this._kernelFresh = true; this.toast(msg); (this.perfLog || (this.perfLog = { restarts: [] })).restarts.push({ time: new Date().toLocaleTimeString(), cause: msg.replace(/…$/, ''), mb: Math.round(kernelMB()), document: this.doc.name }); /* for Performance Evaluation */ restartKernel().then(() => { for (const x of this.docs?.list || []) { const d = x?.doc || x; if (d) d.dropBuilds?.(); } this.doc.dropBuilds?.(); this.rebuild({ ...opts, afterRestart: true }); this.redraw?.(); }).catch((e) => console.warn('kernel restart', e)).finally(() => { setTimeout(() => { this._kernelFresh = false; }, 0); }); };
    if (opts.afterRestart) { this._kernelBase = kernelMB(); /* what this part needs after a fresh start (a holder part: about 620 MB): later restarts only when memory grows well past it */ /* never restart twice in a row: on the iPad a part whose rebuild fails a boolean every time (a holder part with Fillet1 above Shell3) restarted and rebuilt for ever, and the app never finished opening */ }
    else if (!this._kernelFresh && kernelMB() > Math.max(globalThis.__kernelBudget ?? 600, 1.5 * (this._kernelBase || 0))) fresh('Freeing memory for the exact geometry…'); /* the kernel never gives memory back: past 600 MB it is started afresh and the part rebuilt from scratch, so the iPad does not run out */
    else if (!this._kernelFresh && exactFailures() > f0 && performance.now() - (this._failRestart ?? -1e9) > 30000) { this._failRestart = performance.now(); window.cad2dLog?.('an exact boolean failed: restarting the kernel and rebuilding'); fresh('Rebuilding the exact geometry…'); } /* on the iPad the kernel went bad after a while (the same cut right, then wrong every time, even on fresh copies); a fresh kernel gets it right. At most once in 30 s, so a cut that is wrong anyway does not loop */
    if (!this._kernelFresh && kernelBroken()) { this._kernelFresh = true; window.cad2dLog?.('the exact kernel crashed or is full: restarted'); restartKernel().then(() => { for (const x of this.docs?.list || []) (x?.doc || x)?.dropBuilds?.(); this.doc.dropBuilds?.(); }).catch((e) => console.warn('kernel restart', e)).finally(() => { this._kernelFresh = false; }); } /* whenever the lines above did not: never kept for the next step or part, which would come out wrong or as triangles. What is shown stays; the next rebuild makes it again */
    if (!opts.keepSel) this.selection = this.selection.filter((r) => this.refAlive(r));
    this.cam.dirty = true; this.updateScene(); if (opts.live) { this.redraw(); return; } this.tree.render(); this.refreshUI(); this.autosave();
  }
  autosave() { if (this.docs?.held) return; /* the previous session waits on Welcome: nothing overwrites it until a choice is made */ try { localStorage.setItem(new URLSearchParams(location.search).has('fresh') ? '2dcadcam.autosave.scratch' : '2dcadcam.autosave', JSON.stringify({ ...this.doc.toJSON(), versions: undefined })); } catch { /* quota */ } this.docs?.saveSession(); } // ?fresh never overwrites the real autosave
  updateScene(previewCtx) {
    const tS = performance.now(); this._updateScene(previewCtx); if (!previewCtx) this.lastSceneMs = performance.now() - tS; /* display meshing and drawing time, for Performance Evaluation */
  }
  _updateScene(previewCtx) {
    const ctx = previewCtx || this.ctx; for (const b of ctx.bodies) if (!b.hidden && ctx.topo) ctx.topo(b); /* the build's own topology (a fillet's lines between its faces), not the view's plain one */
    const k = ctx.doc && !ctx.doc.isAssembly ? imageQualityFactor(ctx.doc.imageQuality) : 1; /* Image Quality (plan 4.4): a part built here gets its screen copy at the part's setting (one from the build worker comes with it) */
    if (k !== 1 && !previewCtx) for (const b of ctx.bodies) if (!b.hidden && !b.dispGeom && brepOf(b.geom)) { const m = screenMesh(b.geom, k); if (m !== b.geom) b.dispGeom = displayGeometry(m); }
    this.vp.imageSlack = k > 1 && ctx.bodies.length ? ctx.bbox().getSize(new THREE.Vector3()).length() * 2e-4 * k * 1.5 : 0; /* a coarser screen copy lies off the true surface by up to its deviation: points and edges on the part are not hidden by it */
    this.vp.setBodies(ctx.bodies);
    this.updatePlanes(ctx); this.updateCurves(ctx); this.applyHighlights();
  }
  fitBox() { const b = this.ctx.bbox().clone(); if (this.doc.inPlace && this.docs?.linked(this.doc) && !this.edit) { for (const m of this.vp.groups.context.children) if (m.isMesh) b.union(new THREE.Box3().setFromObject(m)); return b; } if (this.edit) { const E = this.edit; const sb = new THREE.Box3(); for (const e of E.sk.entities()) for (const q of E.sk.sample(e)) sb.expandByPoint(E.frame.to3(q)); if (!sb.isEmpty()) return this.ctx.bodies.length ? b.union(sb) : sb; } return b; }
  planeSize(ctx) { const b = ctx.bbox(); const s = b.getSize(new THREE.Vector3()); return Math.max(40, Math.max(s.x, s.y, s.z) * 1.2); }
  updatePlanes(ctx = this.ctx) {
    const sel = new Set(this.selection.filter((r) => r.t === 'plane').map((r) => String(r.id))); const hov = this.hover && this.hover.t === 'plane' ? String(this.hover.id) : null; const pmRefs = this.pm.open ? this.pm.selectedRefs().filter((x) => x.ref.t === 'plane').map((x) => String(x.ref.id)) : [];
    const sz = this.planeSize(ctx); const list = [];
    for (const P of ctx.planes.values()) {
      const id = String(P.id); const st = sel.has(id) || pmRefs.includes(id) ? 'sel' : hov === id ? 'hover' : null;
      const f = P.uid ? this.doc.get(P.uid) : null; const userHidden = P.asmHidden ?? (P.std ? this.doc.stdHidden[P.id] : f?.hidden);
      const vis = this.show.planes && (!userHidden || st) || st;
      const editing = this.edit && this.edit.planeId === id;
      let center = [0, 0]; if (!P.std) { const c = P.frame.to2(new THREE.Vector3()); center = [0, 0]; }
      list.push({ id: P.id, frame: P.frame, size: [sz, sz], center, visible: vis && !editing, state: st });
    }
    this.vp.setPlanes(list);
  }
  updateCurves(ctx = this.ctx) {
    const cs = []; const big = this.planeSize(ctx) * 0.6;
    if (this.show.curves) for (const C of ctx.curves.values()) { const f = this.doc.get(C.id); if (f?.hidden) continue; for (const pts of C.all || [C.pts]) cs.push({ pts, closed: C.closed, color: this.isSel({ t: 'curve', id: C.id }) ? 0x1ea0ff : 0x1a3ad0 }); }
    if (this.show.knurls !== false) for (const [id, recs] of ctx.knurls || []) { const f = this.doc.get(id); if (f?.hidden || f?.suppressed) continue; const sel = this.isSel({ t: 'feature', id }); for (const k of recs) if (!k.modelled) for (const L of knurlLines(k)) cs.push({ ...L, onPart: true, color: sel ? 0x1ea0ff : 0x6a6a6a }); } /* cosmetic knurls: the grooves drawn on the face (a cut knurl shows itself) */
    const allRecs = [...(ctx.threads?.values() || [])].flat(); /* a cosmetic thread under a real one is not drawn */
    if (this.show.threads !== false) for (const [id, recs] of ctx.threads || []) { const f = this.doc.get(id); if (f?.hidden || f?.suppressed) continue; /* a modelled thread shows its real groove, so no cosmetic lines on it (its panel preview is not modelled, so it is drawn) */ const sel = this.isSel({ t: 'feature', id }); for (const t of recs) if (!t.modelled && !coveredByModelled(t, allRecs)) for (const L of threadLines(t)) cs.push({ ...L, onPart: true, color: sel ? 0x1ea0ff : 0x6a6a6a }); }
    if (this.show.axes) for (const A of ctx.axes.values()) { const f = this.doc.get(A.id); if (f?.hidden) continue; cs.push({ pts: [A.p.clone().addScaledVector(A.d, -big / 2), A.p.clone().addScaledVector(A.d, big / 2)], dashed: true, color: this.isSel({ t: 'axis', id: A.id }) ? 0x1ea0ff : 0x3050a0 }); }
    for (const S of ctx.sketches.values()) if (S.is3d && this.sketchVisible(S.feat)) for (const s of S.segs) cs.push({ pts: [new THREE.Vector3(...s[0]), new THREE.Vector3(...s[1])], color: this.edit3d && this.edit3d.feat.uid === S.feat.uid ? 0x1530ff : this.isSel({ t: 'sketch', id: S.feat.uid }) ? 0x1ea0ff : 0x555555 });
    if (this.edit3d) for (const s of this.edit3d.segs) cs.push({ pts: [new THREE.Vector3(...s[0]), new THREE.Vector3(...s[1])], color: 0x1530ff });
    this.vp.setCurves(cs);
  }
  sketchVisible(f) { if (!this.show.sketches) return false; if (f.shown) return true; if (f.hidden) return false; return !this.doc.consumers(f.uid).some((c) => this.doc.indexOf(c.uid) < this.doc.activeCount()); }
  redraw() { this.vp.requestRender(); this.ribbon?.relHints(); }

  // ================= selection =================
  refKey(r) { if (!r) return ''; switch (r.t) { case 'face': return `face:${r.fid}`; case 'edge': return `edge:${r.f.join(',')}:${r.p.map((x) => Math.round(x * 100)).join(',')}`; case 'vertex': return `v:${r.p.map((x) => Math.round(x * 1000)).join(',')}`; case 'skent': case 'skpt': return `${r.t}:${r.id}:${r.e}`; case 'skitem': return `ski:${r.id}`; case 'region': return `reg:${r.id}:${r.q.map((x) => Math.round(x * 100)).join(',')}`; default: return `${r.t}:${r.id}`; } }
  refEq(a, b) { return this.refKey(a) === this.refKey(b); }
  isSel(r) { const k = this.refKey(r); return this.selection.some((x) => this.refKey(x) === k); }
  refAlive(r) { if (r.t === 'comp') return !!this.doc.comp?.(r.id); if (r.t === 'mate') return !!this.doc.mate?.(r.id); if (r.t === 'rdim') return !!this.doc.refDim?.(r.id); if (r.t === 'feature' || r.t === 'sketch') return !!this.doc.get(r.id); if (r.t === 'face') return !!this.ctx.findFace(r.fid); if (r.t === 'edge') return !!this.ctx.resolveEdge(r); return true; }
  refName(r) {
    const D = this.doc; const fn = (id) => D.get(id)?.name || '?';
    if (D.isAssembly) { const n = this.asm.refName(r); if (n) return n; }
    switch (r.t) {
      case 'plane': return STD_PLANE_NAMES[r.id] || this.ctx.planes.get(r.id)?.name || fn(r.id);
      case 'face': return `Face<${(r.fid % 4096)}>@${fn(faceFeature(r.fid))}`;
      case 'edge': return `Edge<${r.f[0] % 4096}-${r.f[1] % 4096}>`;
      case 'vertex': return `Vertex<${r.p.map((x) => fmt(x, 1)).join(',')}>`;
      case 'sketch': return fn(r.id); case 'feature': return fn(r.id);
      case 'skent': { const S = this.ctx.sketches.get(r.id) || (this.edit?.feat.uid === r.id ? this.edit : null); const e = S?.sk.get(r.e); return `${e ? cap(e.type) : 'Entity'}${r.e}@${fn(r.id)}`; }
      case 'skpt': return `Point${r.e}@${fn(r.id)}`;
      case 'skitem': { const e = this.edit?.sk.get(r.id); return e ? `${e.type === 'point' ? 'Point' : cap(e.type)}${r.id}` : `Item${r.id}`; }
      case 'axis': return fn(r.id); case 'point': return fn(r.id); case 'curve': return fn(r.id); case 'csys': return fn(r.id);
      case 'body': return this.ctx.bodies.find((b) => b.id === r.id)?.name || 'Body';
      case 'region': return `Region@${fn(r.id)}`; case 'origin': return 'Origin';
      default: return r.t;
    }
  }
  /** does a ref satisfy a PM filter list */
  refMatches(r, flt) {
    if (r.t === 'sketch' && this.doc.get?.(r.id)?.type === 'sketch3d' && !flt.includes('curve') && !flt.includes('edge')) return false; /* a 3D sketch is a path, never a profile (3D Sketch test) */
    for (const k of flt) {
      if (k === r.t) { if (k === 'comp' || k === 'mate' || k === 'face' || k === 'edge' || k === 'plane' || k === 'vertex' || k === 'sketch' || k === 'feature' || k === 'body' || k === 'axis' || k === 'point' || k === 'curve' || k === 'region' || k === 'csys' || k === 'skent' || k === 'skpt' || k === 'skitem') return true; }
      if (k === 'planarFace' && r.t === 'face') { const F = this.ctx.findFace(r.fid); if (F && F.face.planar) return true; }
      if (k === 'skline' && r.t === 'skent') { const S = this.ctx.sketches.get(r.id); if (S?.sk.get(r.e)?.type === 'line') return true; }
      if (k === 'skpt' && r.t === 'origin') return true;
      if (k === 'point' && r.t === 'origin') return true;
    }
    return false;
  }
  /** alternative interpretations of a picked item, in order of preference */
  candidates(r) {
    if (this.doc.isAssembly) return this.asm.candidates(r);
    const out = [r];
    if (r.t === 'skent') out.push({ t: 'sketch', id: r.id });
    if (r.t === 'skpt') out.push({ t: 'sketch', id: r.id });
    if (r.t === 'face') { out.push({ t: 'feature', id: faceFeature(r.fid) }); const B = this.ctx.findFace(r.fid); if (B) out.push({ t: 'body', id: B.body.id }); }
    if (r.t === 'edge') { out.push({ t: 'feature', id: faceFeature(r.f[1]) }); }
    if (r.t === 'sketch') out.push({ t: 'feature', id: r.id });
    return out;
  }
  select(list) { this.selection = list; this.afterSelection(); }
  selectRef(r, toggle) {
    if (this.awaitPlane) { const sk = (r.t === 'sketch' || r.t === 'feature') && this.doc.get(r.id)?.type === 'sketch' ? { t: 'sketch', id: r.id } : null;
      if (r.t === 'plane' || (sk && this.awaitPlane.sketchOK)) { const cb = this.awaitPlane; this.awaitPlane = null; cb(sk || r); return; } }
    if (this.pm.open) { for (const c of this.candidates(r)) if (this.pm.offer(c)) { this.preview(); this.applyHighlights(); return; } }
    if (this.edit && this.cmdPM) { return; }
    if (toggle) { if (this.isSel(r)) this.selection = this.selection.filter((x) => !this.refEq(x, r)); else this.selection.push(r); } else this.selection = [r];
    this.afterSelection();
  }
  afterSelection() { this.applyHighlights(); this.tree.render(); this.updateHeadsUp(); if (this.edit && !this.tool && !this.pm.open) this.showSketchItemPM(); }
  hoverRef(r) { this.hover = r; this.applyHighlights(); }
  applyHighlights() {
    const fs = new Map(), es = new Map(); const ctx = this.previewCtx || this.ctx;
    const mark = (r, st) => { if (!r) return; if (r.t === 'face') fs.set(r.fid, st); if (r.t === 'edge') { const E = ctx.resolveEdge(r); if (E) es.set(E.edge.key, st); } if (r.t === 'feature' && st !== 'hover') { for (const b of ctx.bodies) { const T = ctx.topo(b); for (const F of T.faces.values()) if (faceFeature(F.id) === r.id) fs.set(F.id, st === 'sel' ? 'sel' : st); } } if (r.t === 'body') { const b = ctx.bodies.find((x) => x.id === r.id); if (b) for (const F of ctx.topo(b).faces.values()) fs.set(F.id, st); } if (r.t === 'comp' || r.t === 'mate') this.asm.mark(r, st, mark, fs); };
    for (const r of this.selection) mark(r, 'sel');
    if (this.pm.open) for (const { ref, color } of this.pm.selectedRefs()) mark(ref, color === 'c2' ? 'ref' : color === 'c3' ? 'ref2' : 'sel');
    if (this.hover) mark(this.hover, 'hover');
    this.vp.faceState = fs; this.vp.edgeState = es; this.vp.refreshHighlights(); this.updatePlanes(ctx); this.updateCurves(ctx);
  }
  selectSketchItems(ids) { this.skSel = new Set(ids); this.redraw(); }
  hoverSketch(id) { if (this.skHover !== id) { this.skHover = id; this.redraw(); } }

  // ================= viewport mouse =================
  /** touch: does a finger drag at (sx, sy) move something (tool, handle, sketch geometry) rather than rotate the view? */
  touchGrab(sx, sy) {
    if (this.tool) return true; if (this.doc.isAssembly && this.asm.touchGrab(sx, sy)) return true; if (this.secUI && this.secUI.hit(sx, sy)) return true; if (this.instant3dHandle && this.hitHandle(sx, sy)) return true;
    if (this.edit) { const h = hitSketch(this.vp, this.edit, sx, sy, { tol: 6 }); return !!(h && h.kind !== 'rel'); }
    return false;
  }
  touchHitsSomething(sx, sy) { if (this.edit) return !!hitSketch(this.vp, this.edit, sx, sy, { tol: 6 }) || (!this.cmdPM && !!this.sketchModelEdge(sx, sy)); return !!this.pick(sx, sy); } // in a sketch a tap on a part edge adds it to the picked sketch items, as a tap on a sketch line does
  /** A part edge under the cursor in a sketch, of any body, that lies along the sketch plane (an edge seen end-on has no length in the sketch and is passed over). */
  sketchModelEdge(sx, sy) {
    const fr = this.edit?.frame; if (!fr || !this.vp?.pickEdge || this.edit.only) return null;
    const along = (e) => { const P = e.pts; if (!P || P.length < 2) return false; const flat = (w) => fr.to2(w.clone().addScaledVector(fr.n, -fr.dist(w))); const a = flat(P[0]); let far = 0; for (const w of P) far = Math.max(far, v2.dist(a, flat(w))); return far > 1e-6 * (1 + (e.length || 0)); };
    return this.vp.pickEdge(sx, sy, 6, along);
  }
  /** Brings a picked part edge into the sketch as a construction line that follows the edge (or finds the one already there), so it can be related or dimensioned to, like an edge picked in a SOLIDWORKS sketch. Until something uses it, it is only a pick (`edgePick`): when it is let go unused it goes again. */
  edgeIntoSketch(pe) {
    const sk = this.edit.sk, fr = this.edit.frame; const ref = { t: 'edge', f: pe.edge.faces, p: pe.point.toArray() }; const q = fr.to2(pe.point.clone().addScaledVector(fr.n, -fr.dist(pe.point)));
    const near = (e) => sk.distTo(e, q) < 1e-4 * (1 + v2.len(q)); const same = (e) => e.conv?.f && e.conv.f.length === ref.f.length && e.conv.f.every((x) => ref.f.includes(x)) && near(e); /* a mirrored body has the same face names: the line must also lie on this edge */
    const had = sk.entities().filter(same); if (had.length) return had.reduce((a, e) => (sk.distTo(e, q) < sk.distTo(a, q) ? e : a)).id;
    let T = null; try { T = pe.body ? this.ctx.topo(pe.body) : null; } catch { T = null; } let ids = []; try { ids = convertEdge(sk, fr, pe.edge, T); } catch { return null; } /* the edge under the tap itself: looking it up again by its two faces and the tap point could land on another edge with the same faces (a mirrored body, a hole), far from the tap */ if (!ids.length) return null;
    for (const id of ids) Object.assign(sk.get(id), { construction: true, edgeRef: true, edgePick: true });
    const all = ids.map((i) => sk.get(i)); return all.reduce((a, e) => (sk.distTo(e, q) < sk.distTo(a, q) ? e : a)).id;
  }
  /** Part edges picked into the sketch that nothing uses and that are no longer picked are taken out again; one a relation or dimension uses stays for good. */
  dropEdgePicks() {
    const sk = this.edit?.sk; if (!sk) return; const used = new Set([...sk.rels.flatMap((r) => r.refs), ...sk.dims.flatMap((d) => d.refs)]); const sel = new Set([...(this.skSel || []), ...(this.tool?.picks || []).map((p) => p?.id)]); const gone = []; /* one the dimension being placed has picked stays */
    for (const e of sk.entities()) { if (!e.edgePick && !e.edgeRef) continue; if (used.has(e.id) || sk.entPoints(e).some((p) => used.has(p))) { delete e.edgePick; continue; } /* a centre counts as used too */ if (!sel.has(e.id)) gone.push(e.id); } /* an edge reference nothing uses any more (its rectangle was deleted, say) goes too */
    if (gone.length) sk.deleteItems(gone);
  }
  mouseToSketch(sx, sy) { const E = this.edit; if (!E) return null; const p = E.frame.intersectRay(this.vp.ray(sx, sy).ray); return p ? E.frame.to2(p) : null; }
  bindViewport() {
    const el = this.vp.canvas; let drag = null; let lastMove = 0;
    this.cancelPress = () => { drag = null; this.skDown = null; this.skDragStart = null; this.skDimDrag = null; this.box = null; if (this.tool) { this.tool.dimDrag = null; this.tool.press = null; this.tool.pressEnt = null; } }; // a press that became a long press: no click, no drag
    const pos = (e) => { const r = el.getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top]; };
    el.addEventListener('contextmenu', (e) => e.preventDefault());
    { const held = { Shift: false, Meta: false }; addEventListener('keydown', (e) => { if (e.key in held) held[e.key] = true; }, true); addEventListener('keyup', (e) => { if (e.key in held) held[e.key] = false; }, true); addEventListener('blur', () => { held.Shift = held.Meta = false; });
      for (const n of ['mousedown', 'mousemove', 'mouseup', 'click', 'dblclick']) addEventListener(n, (e) => { if (held.Shift && !e.shiftKey) Object.defineProperty(e, 'shiftKey', { value: true }); if (held.Meta && !e.metaKey) Object.defineProperty(e, 'metaKey', { value: true }); }, true); } /* the iPad's trackpad clicks do not always say that Shift or Cmd is held on the Magic Keyboard: the keys are watched here, so Shift/Cmd + click adds to the selection there too */
    this.appleInput = /Mac|iPhone|iPad/.test(navigator.platform);
    // View > Mac Input. Automatic: Safari reports pressure only from a Force Touch trackpad, so a press with pressure rotates and a press without it (a mouse) selects
    this.wheelSense = new WheelSense(); this.macInput = localStorage.getItem('2dcadcam.macInput') || 'auto'; this.lastForce = -1e9; this.pressT = 0; for (const n of ['webkitmouseforcewillbegin', 'webkitmouseforcedown', 'webkitmouseforcechanged']) el.addEventListener(n, () => { this.lastForce = performance.now(); this.wheelSense.note('pad'); });
    for (const n of ['mousedown', 'mouseup', 'click', 'pointerdown', 'pointerup']) addEventListener(n, (e) => { const R = this._rightAt; if (!R || !e.isTrusted || e.button !== 0 || performance.now() - R.t > 600 || Math.hypot(e.clientX - R.x, e.clientY - R.y) > 30) return; e.stopImmediatePropagation(); e.preventDefault(); }, true); /* the iPad also sends a plain left click for a two-finger click: right after the right-click it would close the menu just opened (in the tree, say), so it is dropped */
    window.cad2dTrackpad = (kind, x, y, a, b, shift) => { // the iPad app passes on Magic Keyboard trackpad gestures here (build-ipad.py), which iPadOS keeps from the page: they work as on a Mac trackpad
      this.vp.tolScale = 1; this.lastPointer = 'mouse'; if ((kind === 'pinch' || kind === 'scroll') && this.drawing?.padGesture(kind, x, y, a, b)) return; /* over the Drawing sheet: it zooms and moves the sheet */ if (kind === 'twist') { if (this.drawing?.active()) return; window.cad2dRotate?.(a, !!b); return; }
      const t = document.elementFromPoint(x, y) || el; const o = { clientX: x, clientY: y, bubbles: true, cancelable: true, shiftKey: !!shift };
      if (kind === 'secondary') { this._rightAt = { t: performance.now(), x, y }; for (const [n, more] of [['mousedown', { button: 2, buttons: 2 }], ['mouseup', { button: 2, buttons: 0 }], ['contextmenu', { button: 2 }]]) t.dispatchEvent(new MouseEvent(n, { ...o, ...more })); return; } // the two-finger click: right-click menus
      if (t === el || el.contains(t)) { const w = new WheelEvent('wheel', { ...o, deltaX: kind === 'pinch' ? 0 : a, deltaY: kind === 'pinch' ? a : b, ctrlKey: kind === 'pinch' }); w._pad = true; el.dispatchEvent(w); return; }
      if (kind === 'scroll') { let s = t; while (s && s !== document.body && !(s.scrollHeight > s.clientHeight + 1 && /(auto|scroll)/.test(getComputedStyle(s).overflowY))) s = s.parentElement; if (s && s !== document.body) s.scrollBy(a, b); } // over a panel: it scrolls
    };
    window.cad2dForce = () => { this.lastForce = performance.now(); this.wheelSense.note('pad'); }; /* the Mac app passes on trackpad pressure here */ this.dragRotates = () => { if (!this.appleInput || this.macInput === 'mouse') return false; return this.macInput === 'trackpad' || navigator.maxTouchPoints > 1 || this.lastForce >= this.pressT - 400; }; /* on an iPad the pointer is the Magic Keyboard's trackpad */
    { let last = 1, lastRot = 0, rolling = false; { let turn = 0, on = false, owed = 0, raf = 0; const step = () => { raf = 0; const take = Math.abs(owed) < 0.0005 ? owed : owed * 0.8; owed -= take; this.vp.roll(take); this.viewChanged(); this.redraw(); if (owed !== 0) raf = requestAnimationFrame(step); }; // the turns that arrive between two frames are added up and eased in, a little each frame, so the model glides instead of stepping
      window.cad2dRotate = (deg, start) => { this.nativeTurn = true; if (this.edit) return; /* a sketch keeps its view: two fingers only zoom there */ this.turnAt = performance.now(); if (start) { turn = 0; on = false; } turn += deg; if (!on && Math.abs(turn) > 7) on = true; else if (on) { owed += (deg * Math.PI) / 180; if (!raf) raf = requestAnimationFrame(step); } }; } /* the Mac app passes on a trackpad twist here (anticlockwise positive) */ el.addEventListener('gesturestart', () => { last = 1; lastRot = 0; rolling = false; }); el.addEventListener('gesturechange', (e) => { if (!this.appleInput || navigator.maxTouchPoints > 1) return; const [sx, sy] = pos(e); this.vp.zoomAt(sx, sy, last / (e.scale || 1)); last = e.scale || 1; const rot = this.nativeTurn ? 0 : e.rotation || 0; if (!rolling && Math.abs(rot) > 7) { rolling = true; lastRot = rot; } if (rolling && !this.edit) { this.vp.roll(-((rot - lastRot) * Math.PI) / 180); lastRot = rot; } this.viewChanged(); this.redraw(); }); } // Safari on a Mac reports a trackpad pinch as gesture events: spread zooms, a twist turns the model the same way (after a small start, so a pinch does not tip it) // Safari on a Mac reports a trackpad pinch as gesture events
    el.addEventListener('mousedown', (e) => { this.pressT = performance.now(); if (e.button === 1) this.wheelSense.note('mouse');
      clearTimeout(this._hold?.t); this._hold = null; if (e.button === 0 && !e._synthetic && !e.altKey && !e.shiftKey && !e.ctrlKey && !e.metaKey) { const [hx, hy] = pos(e); const H = { x: hx, y: hy, cx: e.clientX, cy: e.clientY }; H.t = setTimeout(() => { if (this._hold !== H || !this.dragRotates() || (this.tool && !this.tool.allowLongPress?.(hx, hy)) || this.skDragStart || this.skDimDrag) return; /* a press on a sketch item or dimension is the start of a drag, however long it rests first (the two-finger click opens the menu) */ this._hold = null; this.cancelPress?.(); el.dispatchEvent(Object.assign(new MouseEvent('mousedown', { clientX: H.cx, clientY: H.cy, button: 2, buttons: 2, bubbles: true, cancelable: true }), { _synthetic: true })); dispatchEvent(Object.assign(new MouseEvent('mouseup', { clientX: H.cx, clientY: H.cy, button: 2, bubbles: true, cancelable: true }), { _synthetic: true })); }, 550); this._hold = H; } /* a trackpad press held still opens the right-click menu, as a long press on the screen does (not while a drawing tool places points) */
      closeMenus(); document.activeElement?.blur?.(); const [sx, sy] = pos(e); this.mouse = [sx, sy];
      if (e.button === 0 && e.altKey && this.appleInput) { e.preventDefault(); drag = { kind: 'orbit', x: sx, y: sy, sx, sy }; this._prevView = { q: this.vp.q.clone(), t: this.vp.target.clone(), h: this.vp.halfH }; return; } // Option + click-drag: a trackpad has no middle button
      if (e.button === 1 || (e.button === 2 && e.ctrlKey && e.shiftKey)) { e.preventDefault(); drag = { kind: e.ctrlKey ? 'pan' : e.shiftKey ? 'zoom' : e.altKey ? 'roll' : 'orbit', x: sx, y: sy, sx, sy }; this._prevView = { q: this.vp.q.clone(), t: this.vp.target.clone(), h: this.vp.halfH }; return; }
      if (e.button === 2) { drag = { kind: 'rclick', x: sx, y: sy }; return; }
      if (e.button !== 0) return;
      if (this.zoomArea) { drag = { kind: 'zoomArea', x: sx, y: sy, sx, sy }; return; }
      if (this.tool) { if (this.tool.selectMade && this.skSel?.size) this.skSel = new Set(); this.tool.down(sx, sy, e); this.redraw(); drag = { kind: 'tool', sx, sy }; return; }
      if (this.secUI) { const h = this.secUI.hit(sx, sy); if (h) { drag = this.secUI.begin(h, sx, sy); return; } }
      if (this.instant3dHandle && this.hitHandle(sx, sy)) { drag = { kind: 'instant3d', x: sx, y: sy, h: this.instant3dHandle, v0: this.instant3dHandle.key ? this.instant3dHandle.feat.p[this.instant3dHandle.key] : 0 }; return; }
      if (this.doc.isAssembly && this.asm.dragStart(sx, sy, e)) { drag = { kind: 'asm' }; return; }
      if (this.edit && (!this.pm.open || this.cmdPM || this.pm.cfg?.sketchItem)) { // sketch selection & dragging (the properties shown for a selected item must not block adding to the selection)
        const h = hitSketch(this.vp, this.edit, sx, sy, { tol: 6, allowOrigin: true }); this.skDown = { sx, sy, h, moved: false, ctrl: e.ctrlKey || e.metaKey || e.shiftKey };
        const pressed = h && h.kind === 'dim' && !this.cmdPM ? this.edit.sk.dims.find((x) => x.id === h.id) : null; this.skDimDrag = pressed ? { dim: pressed, moved: false, snap: JSON.stringify(this.edit.sk.toJSON()) } : null;
        if (h && (h.kind === 'point' || h.kind === 'ent') && !this.cmdPM) { const it = this.edit.sk.get(h.id); if (it && !(it.type === 'point' && it.isOrigin)) { this.skDragStart = { id: h.id, q0: this.mouseToSketch(sx, sy), P0: this.edit.sk.P.slice(), snap: this.edit.sk.toJSON() }; } }
        drag = { kind: 'sketch', x: sx, y: sy }; return;
      }
      drag = { kind: 'pick', x: sx, y: sy, ctrl: e.ctrlKey || e.metaKey || e.shiftKey };
    });
    addEventListener('mousemove', (e) => {
      const [sx, sy] = pos(e); this.mouse = [sx, sy]; if (this._hold && Math.hypot(sx - this._hold.x, sy - this._hold.y) > 5) { clearTimeout(this._hold.t); this._hold = null; }
      if (drag) {
        const dx = sx - drag.x, dy = sy - drag.y;
        if (drag.kind === 'orbit') { this.vp.orbit(dx, dy); drag.x = sx; drag.y = sy; this.viewChanged(); return; }
        if (drag.kind === 'roll') { this.vp.roll(dx * 0.01); drag.x = sx; drag.y = sy; return; }
        if (drag.kind === 'pan') { this.vp.pan(dx, dy); drag.x = sx; drag.y = sy; return; }
        if (drag.kind === 'zoom') { this.vp.zoomAt(drag.sx, drag.sy, Math.exp(dy * 0.01)); drag.x = sx; drag.y = sy; return; }
        if (drag.kind === 'asm') { this.asm.dragMove(sx, sy); return; }
        if (drag.kind === 'rclick' && Math.hypot(dx, dy) > 6) { if (this.doc.isAssembly && this.asm.dragStart(drag.x, drag.y, e, true)) { drag = { kind: 'asm' }; this.asm.dragMove(sx, sy); return; } drag.kind = 'gesture'; }
        if (drag.kind === 'sketch' && this.skDimDrag) { const D = this.skDimDrag; if (D.moved || Math.hypot(sx - drag.x, sy - drag.y) > 5) { D.moved = true; if (this.skDown) this.skDown.moved = true; const q = this.mouseToSketch(sx, sy); if (q) { D.dim.pos = q; this.redraw(); } } return; } // drag a dimension to place it
        if (this.dragRotates() && !e._synthetic && !e.shiftKey && (drag.kind === 'pick' || (drag.kind === 'sketch' && !this.skDragStart)) && Math.hypot(sx - drag.x, sy - drag.y) > 5) { this._prevView = { q: this.vp.q.clone(), t: this.vp.target.clone(), h: this.vp.halfH }; this.skDown = null; drag = { kind: 'orbit', x: sx, y: sy, sx, sy }; return; } // Mac trackpad: click-drag rotates, like a finger on the iPad; Shift + drag is box select
        if (drag.kind === 'zoomArea' || drag.kind === 'box' || (drag.kind === 'pick' && Math.hypot(sx - drag.x, sy - drag.y) > 5) || (drag.kind === 'sketch' && !this.skDragStart && Math.hypot(sx - drag.x, sy - drag.y) > 5)) { if (drag.kind === 'pick' || drag.kind === 'sketch') drag = { ...drag, kind: 'box', sx: drag.x, sy: drag.y }; this.box = [drag.sx ?? drag.x, drag.sy ?? drag.y, sx, sy]; this.redraw(); return; }
        if (drag.kind === 'tool' && this.tool) { this.tool.move(sx, sy, e); return; }
        if (drag.kind === 'sketch' && this.skDragStart) { if (!this.skDragStart.moved && Math.hypot(sx - drag.x, sy - drag.y) < 3) return; this.dragSketch(sx, sy); return; } /* a press that has not moved is still a click: the iPad sends a move with no distance after every trackpad press */
        if (drag.kind === 'instant3d') { this.dragInstant3d(drag, sx, sy); return; }
        if (drag.kind === 'section') { this.secUI?.drag(drag, sx, sy); return; }
        return;
      }
      if (e.target !== el) return;
      if (this.tool) { this.tool.move(sx, sy, e); this.coords(sx, sy); return; }
      if (this.doc.isAssembly && this.asm.hoverMove(sx, sy)) return;
      if (this.secUI) { const h = this.secUI.hit(sx, sy); const key = h ? h.k + h.part : null; if (key !== (this.secUI.hot ? this.secUI.hot.k + this.secUI.hot.part : null)) { this.secUI.hot = h; el.style.cursor = h ? 'pointer' : ''; this.redraw(); } if (h) return; }
      const now = performance.now(); if (now - lastMove < 30) return; lastMove = now; this.coords(sx, sy);
      if (this.edit) { const h = hitSketch(this.vp, this.edit, sx, sy, { tol: 6, allowOrigin: true }); const id = h ? h.id : null; if (h?.kind === 'rel') { this.skHoverRel = h.id; this.hoverSketch(null); } else { this.skHoverRel = null; this.hoverSketch(id); } if (!this.pm.open || !this.cmdPM) { const pe = !h && !this.tool && this.sketchModelEdge(sx, sy); if ((pe?.edge || null) !== (this._hovEdge || null) || (!pe && this.hover)) { this._hovEdge = pe?.edge || null; this.hoverRef(pe ? { t: 'edge', f: pe.edge.faces, p: pe.point.toArray() } : null); } return; } }
      const pk = this.pick(sx, sy); const key = this.refKey(pk); if (key !== this.refKey(this.hover)) { this.hover = pk; this.applyHighlights(); }
    });
    addEventListener('mouseup', (e) => { if (this._hold && !e._synthetic) { clearTimeout(this._hold.t); this._hold = null; } if (e.target === el) setTimeout(() => this.pm.focusValue(), 0); // back to the value box after clicking or orbiting in the view
      const [sx, sy] = pos(e); const d = drag; drag = null; if (!d) return;
      if (e.button === 2 && d.kind !== 'rclick') { const swallow = (ev) => { ev.preventDefault(); ev.stopPropagation(); }; addEventListener('contextmenu', swallow, { capture: true, once: true }); setTimeout(() => removeEventListener('contextmenu', swallow, { capture: true }), 300); } // browsers fire contextmenu after the release, on whatever is under the cursor (the tree, the ribbon)
      if (d.kind === 'tool' && this.tool) { this.tool.up && this.tool.up(sx, sy, e); if (this.tool?.dragPlaces && Math.hypot(sx - d.sx, sy - d.sy) > 8) this.tool.down(sx, sy, e); this.redraw(); return; } // press, drag and release also places the next point of a multi-point tool (finger, Pencil or mouse)
      if (d.kind === 'asm') { this.asm.dragEnd(sx, sy, e); return; }
      if (d.kind === 'rclick') { this.contextMenu(e, sx, sy); return; }
      if (d.kind === 'zoomArea') { this.box = null; this.finishZoomArea(d.sx, d.sy, sx, sy); return; }
      if (d.kind === 'box') { const b = this.box; this.box = null; this.boxSelect(b, e.ctrlKey || e.metaKey || e.shiftKey); this.redraw(); return; }
      if (d.kind === 'instant3d') { this.endInstant3d(d); return; }
      if (d.kind === 'section') return;
      if (d.kind === 'sketch') { const DD = this.skDimDrag; this.skDimDrag = null; if (DD?.moved) { this.skDown = null; this.skUndo.push(DD.snap); this.skRedo = []; this.afterSketchEdit(); return; } if (this.skDragStart) { const moved = this.skDragStart.moved; const snap = this.skDragStart.snap; const hit = this.skDragStart.hit, hid = this.skDragStart.id; this.skDragStart = null; if (moved) { if (hit) this.tieDragged(hid, hit); this.skUndo.push(JSON.stringify(snap)); this.skRedo = []; this.afterSketchEdit(); return; } } const s = this.skDown; this.skDown = null; if (s && !s.moved) this.clickSketch(s.h, s.ctrl); return; }
      if (d.kind === 'pick') { this.clickPart(sx, sy, d.ctrl, e.detail); }
    });
    el.addEventListener('dblclick', (e) => { const [sx, sy] = pos(e); if (this.tool && this.tool.dbl) { this.tool.dbl(sx, sy); this.redraw(); return; } if (!this.edit && !this.pm.open) { const f = this.vp.pickFace(sx, sy); if (f) this.showFeatureDims(faceFeature(f.fid)); else this.clearFeatureDims(); } });
    installTouch(this, el); // fingers and Apple Pencil (src/ui/touch.js)
    el.addEventListener('wheel', (e) => { e.preventDefault(); const [sx, sy] = pos(e);
      // Apple trackpad: two fingers rotate, Shift + two fingers pan, pinch zooms (browsers report a pinch as a wheel event with Ctrl). A real mouse wheel still zooms.
      const pad = e._pad || (this.appleInput && this.macInput !== 'mouse' && (this.macInput === 'trackpad' || this.wheelSense.feed(e, performance.now()) === 'pad'));
      if (pad && performance.now() - (this.turnAt || 0) < 200 && !(e.ctrlKey && Math.abs(e.deltaY) > 4)) return; // during a two-finger twist the fingers drift a little: that must not tumble or zoom the model under the turn (a clear pinch still zooms)
      if (pad) { if (e.ctrlKey) this.vp.zoomAt(sx, sy, Math.exp(e.deltaY * 0.01)); else if (e.shiftKey) this.vp.pan(-e.deltaX, -e.deltaY); else this.vp.zoomAt(sx, sy, Math.exp((this.reverseWheel ? -1 : 1) * e.deltaY * 0.004)); this.viewChanged(); this.redraw(); return; } /* as on the touch screen: two fingers zoom (scroll or pinch), Shift + two fingers pan, a click-drag rotates */
      const f = e.deltaY > 0 ? 1.15 : 1 / 1.15; this.vp.zoomAt(sx, sy, this.reverseWheel ? 1 / f : f); this.viewChanged(); }, { passive: false });
  }
  viewChanged() { document.getElementById('viewname').textContent = this.vp.viewName ? '*' + this.vp.viewName : ''; }
  coords(sx, sy) {
    if (this.edit) { const q = this.mouseToSketch(sx, sy); if (q) { const w = this.edit.frame.to3(q); this.status(`${fmt(w.x)}mm   ${fmt(w.y)}mm   ${fmt(w.z)}mm`); } return; }
    const f = this.vp.pickFace(sx, sy); if (f) this.status(`${fmt(f.point.x)}mm   ${fmt(f.point.y)}mm   ${fmt(f.point.z)}mm`); else this.status('');
  }
  /** pick a model item at screen position (respecting PM filter if open) */
  pick(sx, sy, filterOverride) {
    const flt = filterOverride || (this.pm.open ? this.pm.activeFilter() : null); const want = (k) => !flt || flt.some((f) => f === k || (k === 'face' && f === 'planarFace') || (k === 'skent' && (f === 'sketch' || f === 'skline' || f === 'skent' || f === 'curve')) || (k === 'face' && (f === 'feature' || f === 'body' || f === 'comp')) || (k === 'edge' && f === 'feature') || (k === 'skpt' && (f === 'point' || f === 'vertex')) || (k === 'vertex' && f === 'point'));
    if (this.edit && flt && flt.includes('region')) { const q = this.mouseToSketch(sx, sy); if (q) return { t: 'region', id: this.edit.feat.uid, q }; }
    if (want('vertex')) { const v = this.vp.pickVertex(sx, sy); if (v) return { t: 'vertex', p: v.point.toArray() }; }
    if (want('skent') || want('skpt') || want('region')) { const r = this.pickSketchEntity(sx, sy, flt); if (r) return r; }
    if (want('axis') || want('point') || want('curve') || want('sketch')) { const r = this.pickRefItems(sx, sy); if (r && want(r.t)) return r; }
    if (want('edge')) { const e = this.vp.pickEdge(sx, sy); if (e) return { t: 'edge', f: e.edge.faces, p: e.point.toArray() }; }
    if (want('face')) { const f = this.vp.pickFace(sx, sy); if (f) { if (flt && flt.includes('planarFace') && !flt.includes('face') && !f.face?.planar) { /* skip */ } else return { t: 'face', fid: f.fid, p: f.point.toArray() }; } }
    if (want('plane')) { const p = this.vp.pickPlane(sx, sy); if (p) return { t: 'plane', id: p.id }; }
    return null;
  }
  pickSketchEntity(sx, sy, flt) {
    let best = null;
    for (const S of this.ctx.sketches.values()) {
      if (S.is3d || !this.sketchVisible(S.feat) && !(this.pm.open && flt && !flt.includes('visibleSketches'))) continue; if (this.edit && S.feat.uid === this.edit.feat.uid) continue;
      if (flt && flt.includes('region') && !flt.includes('sketch')) { const q = S.frame.intersectRay(this.vp.ray(sx, sy).ray); if (q) { const q2 = S.frame.to2(q); const R = computeRegions(S.sk); const f = regionAt(R, q2); if (f) return { t: 'region', id: S.feat.uid, q: q2 }; } continue; }
      const h = hitSketch(this.vp, S, sx, sy, { tol: 6, editing: false }); if (h && (!best || h.d < best.d)) best = { ...h, S };
    }
    if (!best) return null;
    if (best.kind === 'point') return { t: 'skpt', id: best.S.feat.uid, e: best.id };
    return { t: 'skent', id: best.S.feat.uid, e: best.id };
  }
  pickRefItems(sx, sy) {
    let best = null; const consider = (r, d) => { if (d < 7 && (!best || d < best.d)) best = { r, d }; };
    for (const A of this.ctx.axes.values()) { const big = this.planeSize(this.ctx) * 0.6; const a = this.vp.project(A.p.clone().addScaledVector(A.d, -big / 2)), b = this.vp.project(A.p.clone().addScaledVector(A.d, big / 2)); consider({ t: 'axis', id: A.id }, segD([sx, sy], a, b)); }
    for (const P of this.ctx.points.values()) { const s = this.vp.project(P.p); consider({ t: 'point', id: P.id }, Math.hypot(s[0] - sx, s[1] - sy)); }
    for (const C of this.ctx.curves.values()) { const s = C.pts.map((p) => this.vp.project(p)); for (let i = 1; i < s.length; i++) consider({ t: 'curve', id: C.id }, segD([sx, sy], s[i - 1], s[i])); }
    if (!this.edit3d) for (const S of this.ctx.sketches.values()) if (S.is3d && this.sketchVisible(S.feat)) for (const g of S.segs) consider({ t: 'sketch', id: S.feat.uid }, segD([sx, sy], this.vp.project(new THREE.Vector3(...g[0])), this.vp.project(new THREE.Vector3(...g[1])))); /* a 3D sketch is picked by its lines, as a whole (a Sweep path) */
    return best ? best.r : null;
  }
  clickPart(sx, sy, ctrl, detail) {
    const r = this.pick(sx, sy);
    if (this.featDims) { const hd = this.hitFeatureDim(sx, sy); if (hd) { this.editFeatureDim(hd); return; } }
    if (this.awaitPlane) { const rr = this.pick(sx, sy, this.awaitPlane.sketchOK ? ['skent', 'planarFace', 'plane'] : ['planarFace', 'plane']); if (rr) { const cb = this.awaitPlane; this.awaitPlane = null; cb(rr.t === 'skent' ? { t: 'sketch', id: rr.id } : rr); } return; }
    if (this.pm.open) { if (this.pm.cfg.onPartClick && this.pm.cfg.onPartClick(sx, sy, r)) return; if (r) this.selectRef(r); return; }
    if (!r) { if (!ctrl) this.select([]); this.clearFeatureDims(); this.instant3dHandle = null; this.redraw(); return; }
    this.selectRef(r, ctrl);
    if (this.flags.instant3d && r.t === 'face') this.setupInstant3d(r);
    if (this.doc.isAssembly) { this.asm.contextBar(r, sx, sy); return; }
    if (this.flags.rapid && (r.t === 'plane' || (r.t === 'face' && this.ctx.findFace(r.fid)?.face.planar))) { /* rapid sketch: show sketch icon near cursor */ this.rapidAt = { r, sx, sy }; }
    this.showContextBar(r, sx, sy);
  }
  boxSelect(b, add) {
    if (!b) return; const [x0, y0, x1, y1] = [Math.min(b[0], b[2]), Math.min(b[1], b[3]), Math.max(b[0], b[2]), Math.max(b[1], b[3])]; const crossing = b[2] < b[0];
    const inBox = (s) => s[0] >= x0 && s[0] <= x1 && s[1] >= y0 && s[1] <= y1;
    // a crossing box selects whatever passes through it, even if no end or sample point lies inside
    const segInBox = (a, b) => { let t0 = 0, t1 = 1; const dx = b[0] - a[0], dy = b[1] - a[1]; for (const [p, q] of [[-dx, a[0] - x0], [dx, x1 - a[0]], [-dy, a[1] - y0], [dy, y1 - a[1]]]) { if (p === 0) { if (q < 0) return false; continue; } const r = q / p; if (p < 0) { if (r > t1) return false; if (r > t0) t0 = r; } else { if (r < t0) return false; if (r < t1) t1 = r; } } return true; };
    const crosses = (pts) => pts.some(inBox) || pts.some((q, i) => i > 0 && segInBox(pts[i - 1], q));
    if (this.edit) { const sk = this.edit.sk; const ids = new Set(add ? this.skSel || [] : []);
      for (const e of sk.entities()) { if (e.edgeRef) continue; const pts = sk.sample(e).map((q) => scr(this.vp, this.edit, q)); if (crossing ? crosses(pts) : pts.every(inBox)) ids.add(e.id); }
      for (const p of sk.points()) { if (p.isOrigin || sk.isRef(p.id)) continue; if (inBox(scr(this.vp, this.edit, sk.xy(p.id)))) ids.add(p.id); }
      if (this.edit.only) for (const id of [...ids]) if (!this.edit.only.has(id)) ids.delete(id); this.skSel = this.cmdPM ? ids : this.growSel([...ids]); this.dropEdgePicks(); if (this.cmdPM) for (const id of ids) this.pm.offer({ t: 'skitem', id }); this.showSketchItemPM(); this.redraw(); return; }
    if (this.doc.isAssembly) { this.asm.boxSelect(b, add); return; }
    // part mode: box-select edges
    const sel = add ? this.selection.slice() : []; for (const T of this.vp.topos) { if (!T) continue; for (const e of T.edges) { const pts = e.pts.map((p) => this.vp.project(p)); const ok = crossing ? crosses(pts) : pts.every(inBox); if (ok) sel.push({ t: 'edge', f: e.faces, p: e.pts[Math.floor(e.pts.length / 2)].toArray() }); } }
    if (this.pm.open) { for (const r of sel) this.pm.offer(r); this.preview(); } else this.select(sel);
  }
  // ---------- sketch-mode clicks & drags ----------
  clickSketch(h, ctrl) {
    const sk = this.edit.sk;
    if (this.cmdPM) { if (h && h.kind !== 'dim' && h.kind !== 'rel') { if (!this.pm.offer({ t: 'skitem', id: h.id })) this.toast('That item is not valid for the active selection box'); this.skSel = new Set(this.pm.selectedRefs().filter((x) => x.ref.t === 'skitem').map((x) => x.ref.id)); this.preview(); } else { const q = this.mouse && this.pick(...this.mouse); if (q && (q.t === 'edge' || q.t === 'face' || q.t === 'vertex' || q.t === 'skent')) { this.pm.offer(q); this.preview(); this.applyHighlights(); } } this.redraw(); return; }
    if (!h) { const pe = this.mouse && this.sketchModelEdge(...this.mouse); const eid = pe ? this.edgeIntoSketch(pe) : null; if (eid != null) { const s = new Set(ctrl ? this.skSel || [] : []); if (s.has(eid) && ctrl) s.delete(eid); else s.add(eid); this.skSel = s; this.skSelDims = new Set(); this.skSelRels = new Set(); this.dropEdgePicks(); if (this.selection?.length) this.select([]); this.hoverRef(null); this.showSketchItemPM(); this.showContextBar({ t: 'skitem', id: eid }, ...this.mouse); this.redraw(); return; } /* a part edge, of any body, is picked like a sketch line: it comes in as a construction line that follows the edge, to relate or dimension to */
      if (!ctrl) { this.skSel = new Set(); this.skSelDims = new Set(); this.skSelRels = new Set(); this.dropEdgePicks(); } const q = this.pick(...this.mouse, ['edge', 'face', 'vertex', 'plane']); if (q) this.selectRef(q, ctrl); else if (!ctrl) this.select([]); this.showSketchItemPM(); this.redraw(); return; }
    if (h.kind === 'dim') { this.dimClick(h.id, ...this.mouse); return; }
    if (h.kind === 'rel') { this.skSelRels = new Set([h.id]); this.showSketchItemPM(); this.redraw(); return; }
    const s = new Set(ctrl ? this.skSel || [] : []); const grp = this.growSel([h.id]); /* a block is picked as one */ if (s.has(h.id) && ctrl) grp.forEach((i) => s.delete(i)); else grp.forEach((i) => s.add(i)); this.skSel = s; this.skSelDims = new Set(); this.skSelRels = new Set(); this.dropEdgePicks();
    this.showSketchItemPM(); this.showContextBar({ t: 'skitem', id: h.id }, ...this.mouse); this.redraw();
  }
  dragSketch(sx, sy) {
    const D = this.skDragStart; const sk = this.edit.sk; const q = this.mouseToSketch(sx, sy); if (!q) return; D.moved = true;
    sk.P = D.P0.slice(); const it = sk.get(D.id); const dq = v2.sub(q, D.q0); let drag; const blk = this.edit.only ? null : sk.blockOf(D.id); /* inside Edit Block the members move one by one */
    if (blk != null) drag = sk.blockPoints(blk).map((pid) => ({ pid, to: v2.add([D.P0[sk.get(pid).x], D.P0[sk.get(pid).y]], dq) })); /* a block moves as one, whatever part of it is dragged */
    else if (it.type === 'point') { const r = this.dragSnap(it, sx, sy); D.hit = r; drag = [{ pid: it.id, to: r ? r.q : q }]; } /* a dragged point catches points, sketch lines and the part's edges and corners, and is tied there when let go */
    else if (it.type === 'circle') drag = [{ param: it.r, val: v2.dist(sk.xy(it.c), q) }];
    else if (it.type === 'arc') { const c = sk.xy(it.c); const r = v2.dist(c, q); drag = [{ pid: it.p1, to: v2.add(c, v2.mul(v2.norm(v2.sub(sk.xy(it.p1), c)), r)) }, { pid: it.p2, to: v2.add(c, v2.mul(v2.norm(v2.sub(sk.xy(it.p2), c)), r)) }]; }
    else if (!this.edit.only && sk.moveWithRiders(it, dq)) drag = null; /* shapes sitting on the dragged line go with it as one piece, unless something holds them */
    else drag = sk.entPoints(it).map((pid) => ({ pid, to: v2.add([D.P0[sk.get(pid).x], D.P0[sk.get(pid).y]], dq) }));
    if (drag) sk.solve(drag); if (blk != null) this.keepBlockRigid(blk, D, dq); sk.analyzeStatus(); this.updateStatus(); this.redraw();
  }
  /** A dragged block moves as one rigid piece. If relations to geometry outside it hold part of it back, the whole block goes only as far as it can all go, or stays. */
  keepBlockRigid(blk, D, dq) {
    const sk = this.edit.sk; const pts = sk.blockPoints(blk); const at = (P, pid) => [P[sk.get(pid).x], P[sk.get(pid).y]];
    if (this.blockOnOrigin(blk)) { sk.P = D.P0.slice(); if (!D.warned) { D.warned = true; this.toast(`${sk.blocks.find((x) => x.id === blk)?.name || 'The block'} is on the sketch origin, which cannot move`); } return; }
    const moved = pts.map((pid) => v2.sub(sk.xy(pid), at(D.P0, pid))); const off = (d) => Math.max(0, ...moved.map((m) => v2.dist(m, d)));
    const tol = 1e-3; /* the solver is good to a few millionths: anything under a thousandth of a millimetre counts as rigid */ if (!pts.length || off(dq) < tol) return; const mean = v2.mul(moved.reduce((s, m) => v2.add(s, m), [0, 0]), 1 / moved.length);
    sk.P = D.P0.slice(); sk.solve(pts.map((pid) => ({ pid, to: v2.add(at(D.P0, pid), mean) })));
    const again = pts.map((pid) => v2.sub(sk.xy(pid), at(D.P0, pid))); if (Math.max(0, ...again.map((m) => v2.dist(m, again[0]))) > tol) sk.P = D.P0.slice();
    if (!D.warned && v2.dist(mean, dq) > 1e-3) { D.warned = true; const b = sk.blocks.find((x) => x.id === blk); this.toast(`${b?.name || 'The block'} is held in place by a relation or dimension, so it cannot move as one`); }
  }
  /** What a dragged sketch point lands on: another point, a sketch entity or a part edge or corner (alignment hints are left out: a drag is free). */
  dragSnap(it, sx, sy) {
    const sk = this.edit.sk; const ex = new Set([it.id]); for (const r of sk.rels) if (r.type === 'coincident' && r.refs.includes(it.id)) r.refs.forEach((x) => ex.add(x));
    const own = new Set(sk.users(it.id).map((e) => e.id)); for (const e of sk.users(it.id)) sk.entPoints(e).forEach((x) => ex.add(x)); /* not onto its own line's other end */ const r = this.snapper(sx, sy, { exclude: ex, skipEnts: own });
    if (!r || r.hv || (r.pt == null && r.on == null && r.mid == null && !r.ext)) return null; if (r.pt != null && sk.rels.some((x) => x.type === 'coincident' && x.refs.includes(r.pt) && x.refs.includes(it.id))) return null;
    r.alignH = r.alignV = null; return r;
  }
  tieDragged(id, r) {
    const sk = this.edit.sk; if (!sk.get(id)) return;
    if (r.pt != null) sk.addRel('coincident', [r.pt, id]); else if (r.attach) r.attach(sk, id); else if (r.mid != null) sk.addRel('midpoint', [id, r.mid]); else if (r.on != null && r.on2 != null) sk.addRel('intersection', [id, r.on, r.on2]); else if (r.on != null) { const e = sk.get(r.on); if (e && ['line', 'circle', 'arc', 'ellipse', 'ellarc'].includes(e.type)) sk.addRel('pointOn', [id, r.on]); }
    sk.solve(); sk.analyzeStatus(); this.updateStatus();
  }
  // ================= sketch editing =================
  /** A selected item that can carry a sketch: a plane picked in the view, or a plane feature (Plane2) picked in the tree, which the tree hands over as a feature. */
  asPlane(r) { if (!r) return null; if (r.t === 'plane') return r; if (r.t === 'feature' && this.ctx?.planes?.has(r.id)) return { t: 'plane', id: r.id }; return null; }
  startSketch(planeRef) {
    planeRef = planeRef && planeRef.t !== 'face' ? this.asPlane(planeRef) || planeRef : planeRef;
    if (!planeRef) { this.promptPlane((r) => this.startSketch(r)); return; }
    if (planeRef.t === 'face') { const F = this.ctx.findFace(planeRef.fid); if (!F || !F.face.planar) { this.toast('Select a planar face'); return; } }
    this.doc.pushUndo('Sketch'); const f = newSketchFeature(this.doc, planeRef.t === 'face' ? { t: 'face', fid: planeRef.fid, p: planeRef.p } : { t: 'plane', id: planeRef.id });
    const at = this.doc.activeCount(); this.doc.features.splice(at, 0, f); if (this.doc.rollback != null) this.doc.rollback++;
    this.enterSketch(f, true);
  }
  promptPlane(cb, opts = {}) {
    this.closePM(); this.doc._tempPlanes = { ...this.doc.stdHidden }; this.doc.stdHidden = { front: false, top: false, right: false }; this.updatePlanes();
    const restore = () => { if (this.doc._tempPlanes) { this.doc.stdHidden = this.doc._tempPlanes; this.doc._tempPlanes = null; } };
    this.cmdPM = { kind: 'planePrompt', cancel: () => { this.awaitPlane = null; restore(); this.updatePlanes(); } };
    this.pm.show({ title: opts.title || 'Edit Sketch', icon: opts.icon || 'sketch', values: {}, message: opts.message || 'Select a plane on which to create a sketch for the entity.', schema: () => [], preview: false });
    this.awaitPlane = (r) => { restore(); this.cmdPM = null; this.pm.close(); cb(r); }; this.awaitPlane.sketchOK = !!opts.sketchOK;
    this.refreshUI();
  }
  enterSketch(f, isNew) {
    if (!isNew && this.frozenStop(f.uid, () => this.enterSketch(f, isNew))) return;
    this.woken = []; this.wokenMid = []; // centres and midpoints woken in another sketch do not carry over
    this.closeContextBar();
    this.closePM(); this.clearFeatureDims();
    if (f.type === 'sketch3d') { this.edit3d = { feat: f, segs: JSON.parse(JSON.stringify(f.p.segs || [])) }; this.rebuild(); this.ribbon.setTab('Sketch'); this.setTool(new Sketch3DLineTool(this)); this.refreshUI(); return; }
    const sk = Sketch.fromJSON(f.p.data); sk.solve(); sk.analyzeStatus();
    const tok = (this._enterTok = {}); const idx = this.doc.indexOf(f.uid);
    if (this._useWorker()) { /* Build in Background: the part up to the sketch comes from the worker (building it here froze the page for the whole part). A new sketch at the end uses the build on screen */
      const doc = this.doc; const key = this._uptoKey(doc, idx);
      if (this.ctx?.doc === doc && this.ctx._uptoKey === key && this._rbLast?.done) { this._enterSketchOn(f, isNew, sk, this.ctx); return; }
      const slow = setTimeout(() => { if (this._enterTok === tok) this.toast('Opening the sketch…'); }, 300);
      this._docWorker(doc).build(doc, idx).then(({ ctx }) => { clearTimeout(slow); ctx._uptoKey = key; if (this._enterTok !== tok || this.doc !== doc || this.edit || this.edit3d || !doc.features.includes(f)) return; this._enterSketchOn(f, isNew, sk, ctx); },
        (e) => { clearTimeout(slow); console.warn('build worker:', e); this.workerFallbacks = (this.workerFallbacks || 0) + 1; if (this._enterTok === tok && this.doc === doc && !this.edit && doc.features.includes(f)) this._enterSketchOn(f, isNew, sk, null); });
      return;
    }
    this._enterSketchOn(f, isNew, sk, null);
  }
  /** Edit Sketch, once the part up to the sketch is built (`ctx`; null: built here). */
  _enterSketchOn(f, isNew, sk, ctx) {
    this._enterTok = null;
    this.skUndo = []; this.skRedo = []; this.skSel = new Set(); this.skSelDims = new Set(); this.skSelRels = new Set(); this.skLast = null;
    this.edit = { feat: f, sk, frame: null, isNew }; { const d = this.doc, E = this.edit; d.liveSketch = () => (this.edit === E && d.features.includes(f) ? { uid: f.uid, data: E.sk.toJSON() } : null); } this.ctx = ctx || this.doc.rebuild(this.doc.indexOf(f.uid)); // roll back to the sketch position
    const frame = this.ctx.resolvePlane(f.p.plane); if (!frame) { this.edit = null; alertBox('Edit Sketch', 'The sketch plane or face is missing. Edit the sketch plane first.', 'error'); this.rebuild(); return; }
    if (refreshConverted(this.ctx, sk, frame)) { if (!sk.solve(sk.keepRadii()).ok) sk.solve(); sk.analyzeStatus(); } /* edges taken from the part follow it here too, as in the rebuild: without this the sketch opened on where the edges were when it was last closed, and what was tied to them was held there (2026-12-15) */
    this.edit.frame = frame; this.rebuild(); this.edit.planeId = f.p.plane.t === 'plane' ? String(f.p.plane.id) : null; this.skUndo = []; this.skRedo = []; this.skSel = new Set(); this.skSelDims = new Set(); this.skSelRels = new Set();
    this.select([]); this.ribbon.setTab('Sketch'); this.updatePlanes();
    if (this.opts.autoNormal) { this.vp.setView('normal', true, frame); this.viewChanged(); }
    this.refreshUI(); this.redraw();
  }
  sketchChanged(label) {
    const sk = this.edit.sk; this.skUndo.push(this.skLast || JSON.stringify(this.edit.feat.p.data)); this.skRedo = [];
    if (this.blockEdit != null && sk.blocks.some((b) => b.id === this.blockEdit)) { const before = this.skLast ? new Set(JSON.parse(this.skLast).items.map((i) => i.id)) : new Set(); for (const it of sk.items.values()) if (!before.has(it.id) && (it.type !== 'point' || it.standalone)) it.block = this.blockEdit; } // what is drawn inside Edit Block becomes part of the block
    if (this.flags.dynMirror != null) { const before = this.skLast ? new Set(JSON.parse(this.skLast).items.map((i) => i.id)) : new Set(); const fresh = sk.entities().filter((e) => !before.has(e.id) && e.id !== this.flags.dynMirror).map((e) => e.id); if (fresh.length && sk.get(this.flags.dynMirror)) mirrorEntities(sk, fresh, this.flags.dynMirror, true); }
    this.afterSketchEdit();
  }
  afterSketchEdit() { const sk = this.edit.sk; this.dropEdgePicks(); sk.solve(); sk.analyzeStatus(); this.skLast = JSON.stringify(sk.toJSON()); this.edit.dirty = true; this.doc.dirty = true; clearTimeout(this.skSaveT); this.skSaveT = setTimeout(() => this.autosave(), 800); this.edit.regions = null; this.updateStatus(); if (this.blockEdit != null && !sk.blocks.some((b) => b.id === this.blockEdit)) this.exitBlockEdit(); { const bk = sk.blocks.map((b) => b.id + b.name).join(); if (bk !== this._blkKey) { this._blkKey = bk; this.tree.render(); } } /* blocks are listed under the sketch in the tree */ this.redraw(); if (!this.tool && !this.pm.open) this.showSketchItemPM(); else if (this.pm.open && this.pm.cfg.sketchItem) this.showSketchItemPM(); }
  sketchUndo() { if (!this.skUndo.length) return false; const cur = JSON.stringify(this.edit.sk.toJSON()); this.skRedo.push(cur); const j = this.skUndo.pop(); this.edit.sk = Sketch.fromJSON(JSON.parse(j)); this.edit.sk.openBlock = this.blockEdit ?? null; this.skLast = j; this.edit.sk.solve(); this.edit.sk.analyzeStatus(); this.skSel = new Set(); this.updateStatus(); this.redraw(); return true; }
  sketchRedo() { if (!this.skRedo.length) return false; this.skUndo.push(JSON.stringify(this.edit.sk.toJSON())); const j = this.skRedo.pop(); this.edit.sk = Sketch.fromJSON(JSON.parse(j)); this.edit.sk.openBlock = this.blockEdit ?? null; this.skLast = j; this.edit.sk.solve(); this.edit.sk.analyzeStatus(); this.updateStatus(); this.redraw(); return true; }
  exitSketch(save = true) { this.woken = []; this.wokenMid = []; if (save && this.edit) this.tool?.finish?.(); /* leaving with text still typed keeps it */
    if (this.edit3d) { const E = this.edit3d; this.setTool(null, save); if (save) { E.feat.p.segs = E.segs; if (!E.segs.length) { this.doc.features = this.doc.features.filter((f) => f !== E.feat); } } else if (!E.feat.p.segs?.length) this.doc.features = this.doc.features.filter((f) => f !== E.feat); this.edit3d = null; this.rebuild(); this.refreshUI(); return; }
    if (!this.edit) return; const E = this.edit; this.skSel = new Set(); this.dropEdgePicks(); this.setTool(null, save); this.closePM(); this.flags.dynMirror = null; for (const d of this.docs?.list || [this.doc]) delete d.liveSketch;
    if (save) { E.feat.p.data = E.sk.toJSON(); if (E.isNew && E.sk.entities().length === 0 && !E.sk.points().some((p) => p.standalone) && !E.sk.pics.length) { this.doc.features = this.doc.features.filter((f) => f !== E.feat); this.toast('The sketch was empty, so it was not kept'); } }
    else if (E.isNew) this.doc.features = this.doc.features.filter((f) => f !== E.feat);
    this.exitBlockEdit(); this.edit = null; this.skSel = new Set(); this.rebuild(); this.ribbon.setTab(this.ribbon.tab); this.refreshUI(); this.tree.render();
    const kept = save && this.doc.get(E.feat.uid);
    if (kept) this.select([{ t: 'sketch', id: E.feat.uid }]); // like SOLIDWORKS, the sketch you just closed stays selected
    const resume = this.afterSketch; this.afterSketch = null;
    if (resume && kept && !this._inStartFeature) setTimeout(() => this.startFeature(resume), 0);
    return E.feat;
  }
  /** Discard changes and exit: asks first when the sketch holds work, and Edit > Undo still brings it back afterwards. */
  async discardSketch() {
    if (this.edit3d) { this.exitSketch(false); return; }
    const E = this.edit; if (!E) return; const work = E.dirty || (E.isNew && (E.sk.entities().length > 0 || E.sk.points().some((p) => p.standalone)));
    if (work && !(await confirmBox('Discard Changes', `Throw away what was drawn in <b>${esc(E.feat.name || 'this sketch')}</b> since it was opened?<br>Edit &rsaquo; Undo can still bring it back.`, 'Discard', 'Keep Editing'))) return;
    if (this.edit !== E) return; if (work) this.doc.pushUndo('Discard Sketch'); /* taken while the sketch is still open, so it holds the drawing */ this.exitSketch(false);
  }
  /** Ticking "For construction" in a drawing tool right after a shape was drawn changes that shape too, not only the next one. */
  constructionOfMade(on) { if (!this.edit || !this.tool?.selectMade || !this.skSel?.size) return; const sk = this.edit.sk; const its = [...this.skSel].map((i) => sk.get(i)).filter((e) => e && e.type !== 'point' && !!e.construction !== on); if (!its.length) return; const snap = JSON.stringify(sk.toJSON()); for (const e of its) e.construction = on; this.skUndo.push(snap); this.skRedo = []; this.afterSketchEdit(); }
  setTool(t, keep = true) {
    if (keep && this.edit && this.tool && this.tool !== t) this.tool.finish?.(); /* picking another tool keeps what was drawn but not confirmed yet (a dragged circle waiting for its diameter, typed text...) */
    if (this.tool && this.tool.cancel) this.tool.cancel(); this.tool = t; this.closeContextBar();
    if (this.pm.open && !this.cmdPM) this.pm.close();
    if (t && t.pm) { const cfg = t.pm(); this.pm.show({ ...cfg, onOK: () => { this.tool?.finish?.(); this.setTool(null); }, onCancel: true, preview: false, onChange: (p, key) => { if (key === 'construction') this.constructionOfMade(!!p.construction); this.tool?.changed?.(p, key); this.redraw(); } }); }
    else if (!t && this.pm.open && !this.cmdPM) this.pm.close();
    this.vp.canvas.style.cursor = t ? TOOL_CURSOR : 'default'; this.refreshUI(); this.redraw();
  }
  askDriven() { return dialog({ title: 'Make Dimension Driven?', icon: 'warning', body: `<div style="display:flex;gap:10px">${icon('warning', 28)}<div>Adding this dimension will make the sketch over defined or unable to solve. Do you want to add it as a driven dimension instead?<br><br><label><input type="radio" name="dd" checked> Make this dimension driven</label><br><label><input type="radio" name="dd" id="dd2"> Leave this dimension driving</label></div></div>`, buttons: [{ label: 'OK', def: true, value: (d) => !d.querySelector('#dd2').checked }, { label: 'Cancel', value: true }] }); }
  /** One click or tap on a dimension selects it, for deleting or moving. A second one on its number opens the Modify window. */
  dimClick(id, sx, sy) {
    const d = this.edit.sk.dims.find((x) => x.id === id); const r = d?._screen; const pad = 2 + ((this.vp.tolScale || 1) - 1) * 6; const onNumber = !!r && sx >= r.x - pad && sx <= r.x + r.w + pad && sy >= r.y - pad && sy <= r.y + r.h + pad;
    const now = performance.now(); const L = this.lastDimClick; const second = onNumber && L && L.id === id && L.onNumber && now - L.t < 500 && Math.hypot(sx - L.x, sy - L.y) < 24; this.lastDimClick = second ? null : { id, t: now, x: sx, y: sy, onNumber };
    this.skSel = new Set(); this.skSelRels = new Set(); this.skSelDims = second ? new Set() : new Set([id]); this.showSketchItemPM(); if (second) this.editDimension(id); this.redraw();
  }
  /** Puts the cursor in a number box of the open PropertyManager (a drawing tool asking for its next value). */
  pmField(key) { return document.querySelector(`#pm input[data-num-key="${key}"], input[data-num-key="${key}"]`); }
  focusPMField(key) { const inp = this.pmField(key); if (!inp) return false; inp.focus(); inp.select(); return true; }
  /** Shows a value a drawing tool is measuring (a circle being dragged out) in its PropertyManager box, unless the number pad has started typing there. */
  showPMValue(key, text) { const inp = this.pmField(key); if (inp && !inp._padEdited) { inp.value = text; if (document.activeElement === inp) inp.select(); } }
  editDimension(did, fresh) {
    const sk = this.edit.sk; const d = sk.dims.find((x) => x.id === did); if (!d) return; if (d.driven) { this.toast('Driven dimensions cannot be edited. Right-click to make it driving.'); return; }
    const r = d._screen; const rect = this.vp.canvas.getBoundingClientRect(); const before = JSON.stringify(sk.toJSON()); const orig = d.value; const unit = d.type === 'angle' ? 'deg' : 'mm';
    const apply = (v) => { if (!(v > 0 || (d.type !== 'radius' && d.type !== 'diameter' && d.type !== 'length' && v >= 0))) return false; const P0 = sk.P.slice(); d.value = v; const res = sk.solveDim(d); if (!res.ok) { d.value = orig; sk.P = P0; sk.solve(); sk.analyzeStatus(); this.toast('That value cannot be solved with the current relations'); this.redraw(); return false; } sk.analyzeStatus(); this.updateStatus(); this.redraw(); return true; };
    modifyBox({ x: rect.left + (r ? r.x + r.w + 4 : this.mouse[0]), y: rect.top + (r ? r.y - 4 : this.mouse[1]), name: `D${sk.dims.indexOf(d) + 1}@${this.edit.feat.name}`, value: d.value, expr: d.expr, unit, onChange: (v) => apply(v), onDone: (v, formula) => { if (v == null) { d.value = orig; sk.solve(); sk.analyzeStatus(); this.redraw(); this.updateStatus(); return; } if (apply(v)) { if (formula) d.expr = formula; else delete d.expr; this.skUndo.push(before); this.skRedo = []; this.afterSketchEdit(); } }, onFlip: () => { if (d.sign != null) { d.sign = -d.sign; sk.solve(); this.redraw(); } } });
  }
  // ---------- sketch item PropertyManager (selected entity properties) ----------
  showSketchItemPM() {
    if (!this.edit || this.tool || this.cmdPM) return; const sk = this.edit.sk; const ids = [...(this.skSel || [])].filter((i) => sk.get(i));
    const dims = [...(this.skSelDims || [])].map((i) => sk.dims.find((d) => d.id === i)).filter(Boolean);
    if (!ids.length && !dims.length) { if (this.pm.open && this.pm.cfg.sketchItem) this.pm.close(); return; }
    this.pm.show(sketchPM(this, ids, dims));
  }
  drawInference(g, r) {
    const P = (q) => scr(this.vp, this.edit, q);
    g.save(); g.setLineDash([4, 3]); g.lineWidth = 1;
    for (const inf of r.infer) { const a = P(inf.a), b = P(inf.b); g.strokeStyle = inf.rel ? '#e0a000' : '#3a7be0'; g.beginPath(); g.moveTo(a[0], a[1]); g.lineTo(b[0], b[1]); g.stroke(); }
    g.setLineDash([]); const s = P(r.q);
    if (r.pt != null || r.mid != null || r.on != null) { g.fillStyle = r.pt != null ? '#ff8a1e' : '#e0a000'; g.beginPath(); g.arc(s[0], s[1], 4, 0, 7); g.fill(); }
    if (r.glyph) { g.fillStyle = '#fff6c8'; g.strokeStyle = '#b08a00'; g.fillRect(s[0] + 12, s[1] + 12, 15, 15); g.strokeRect(s[0] + 12.5, s[1] + 12.5, 14, 14); g.fillStyle = '#6b5000'; g.font = 'bold 10px Arial'; g.textBaseline = 'middle'; const ch = r.glyph === 'quadrant' ? 'Q' : glyphFor(r.glyph); g.fillText(ch, s[0] + 19.5 - g.measureText(ch).width / 2, s[1] + 20); g.textBaseline = 'alphabetic'; }
    // pencil cursor glyph
    const cross = () => { g.beginPath(); g.moveTo(s[0] - 9, s[1]); g.lineTo(s[0] - 2, s[1]); g.moveTo(s[0] + 2, s[1]); g.lineTo(s[0] + 9, s[1]); g.moveTo(s[0], s[1] - 9); g.lineTo(s[0], s[1] - 2); g.moveTo(s[0], s[1] + 2); g.lineTo(s[0], s[1] + 9); g.stroke(); }; /* blue with a white edge, so it shows over black lines and the part */
    g.strokeStyle = '#fff'; g.lineWidth = 3.5; cross(); g.strokeStyle = '#1a5fc0'; g.lineWidth = 1.6; cross(); g.fillStyle = '#e07b00'; g.beginPath(); g.arc(s[0], s[1], 1.6, 0, 7); g.fill();
    g.restore();
  }
  // ================= overlay =================
  drawOverlay(g) {
    const ctx = this.previewCtx || this.ctx; const pmSk = this.pm.open ? this.pm.selectedRefs() : [];
    for (const S of ctx.sketches.values()) {
      if (S.is3d) continue; if (this.edit && S.feat.uid === this.edit.feat.uid) continue;
      const sel = new Set([...this.selection, ...pmSk.map((x) => x.ref)].filter((r) => (r.t === 'skent' || r.t === 'skpt') && r.id === S.feat.uid).map((r) => r.e));
      const whole = [...this.selection, ...pmSk.map((x) => x.ref)].some((r) => r.t === 'sketch' && r.id === S.feat.uid);
      const hov = this.hover && (this.hover.t === 'skent' || this.hover.t === 'skpt') && this.hover.id === S.feat.uid ? this.hover.e : null; const hovWhole = this.hover && this.hover.t === 'sketch' && this.hover.id === S.feat.uid;
      if (!this.sketchVisible(S.feat) && !whole && !hovWhole && !sel.size) continue;
      const contourHL = pmSk.filter((x) => x.ref.t === 'region' && x.ref.id === S.feat.uid).map((x) => ({ face: regionAt(S.regions || (S.regions = computeRegions(S.sk)), x.ref.q), color: 'rgba(80,160,255,.35)' })).filter((x) => x.face);
      const allSel = whole ? new Set(S.sk.entities().map((e) => e.id)) : sel;
      drawSketch(g, this.vp, S, { editing: false, sel: allSel, hover: hovWhole ? null : hov, contourHL, ref: hovWhole ? new Set(S.sk.entities().map((e) => e.id)) : null });
    }
    if (this.edit) {
      const E = this.edit; const regions = this.flags.shaded || (this.pm.open && this.pm.activeFilter()?.includes('region')) ? (E.regions || (E.regions = computeRegions(E.sk))) : null;
      const pmIds = new Set(pmSk.filter((x) => x.ref.t === 'skitem').map((x) => x.ref.id)); const sel = new Set([...(this.skSel || []), ...pmIds]);
      const contourHL = pmSk.filter((x) => x.ref.t === 'region' && x.ref.id === E.feat.uid).map((x) => ({ face: regionAt(regions || computeRegions(E.sk), x.ref.q), color: 'rgba(80,160,255,.35)' })).filter((x) => x.face);
      drawSketch(g, this.vp, E, { editing: true, sel, drag: this.skDragStart?.moved ? this.skDragStart.id : null, relFor: this.tool?.recent, hover: this.skHover, selDims: this.skSelDims, selRels: this.skSelRels, hoverRel: this.skHoverRel, shaded: this.flags.shaded, regions, showRels: this.show.relations || this.cmdPM?.title === 'Display/Delete Relations', showDims: this.show.dims, contourHL });
      if (this.flags.dynMirror != null) { const l = E.sk.get(this.flags.dynMirror); if (l) { g.fillStyle = '#2a8a2a'; g.font = '11px Segoe UI'; const s = scr(this.vp, E, E.sk.xy(l.p2)); g.fillText('⇋ Dynamic mirror', s[0] + 6, s[1] - 6); } }
    }
    if (this.doc?.isAssembly) this.asm.drawRefDims(g);
    if (this.tool && this.tool.draw) this.tool.draw(g);
    if (this.edit && this.tool && this.woken?.length) { const fr = this.edit.frame; for (const W of this.woken) { const c = fr.to2(W.c.clone().addScaledVector(fr.n, -fr.dist(W.c))); const p = scr(this.vp, this.edit, c); g.save(); g.setLineDash([]); g.strokeStyle = '#e07b00'; g.lineWidth = 1.5; g.beginPath(); g.arc(p[0], p[1], 4, 0, 7); g.moveTo(p[0] - 8, p[1]); g.lineTo(p[0] + 8, p[1]); g.moveTo(p[0], p[1] - 8); g.lineTo(p[0], p[1] + 8); g.stroke(); g.restore(); } } // centres woken by pointing at a round part edge: they can be snapped to
    if (this.edit && this.tool && this.wokenMid?.length) { const sk = this.edit.sk; for (const id of this.wokenMid) { const e = sk.get(id); if (!e || e.type !== 'line') continue; const p = scr(this.vp, this.edit, v2.mul(v2.add(sk.xy(e.p1), sk.xy(e.p2)), 0.5)); g.save(); g.setLineDash([]); g.fillStyle = '#fff'; g.strokeStyle = '#e07b00'; g.lineWidth = 1.5; g.beginPath(); g.arc(p[0], p[1], 3.5, 0, 7); g.fill(); g.stroke(); g.restore(); } } // midpoints woken by passing over a line: they can be snapped to
    else if (this.edit && this.skDragStart?.hit) { const r = this.skDragStart.hit; this.drawInference(g, r); caught(g, scr(this.vp, this.edit, r.pt != null && this.edit.sk.get(r.pt) ? this.edit.sk.xy(r.pt) : r.q), '#e07b00', true); }
    this.cam.draw(g);
    // ref points / csys / com
    if (this.show.points) for (const P of ctx.points.values()) { const s = this.vp.project(P.p); const sel = this.isSel({ t: 'point', id: P.id }); g.fillStyle = sel ? '#1ea0ff' : P.com ? '#111' : '#7a3ec0'; if (P.com) { g.beginPath(); g.arc(s[0], s[1], 6, 0, 7); g.strokeStyle = '#111'; g.stroke(); g.beginPath(); g.moveTo(s[0], s[1]); g.arc(s[0], s[1], 6, -Math.PI / 2, 0); g.lineTo(s[0], s[1]); g.arc(s[0], s[1], 6, Math.PI / 2, Math.PI); g.fill(); } else { g.beginPath(); g.moveTo(s[0], s[1] - 6); g.lineTo(s[0] + 2, s[1]); g.lineTo(s[0], s[1] + 6); g.lineTo(s[0] - 2, s[1]); g.closePath(); g.fill(); g.beginPath(); g.moveTo(s[0] - 6, s[1]); g.lineTo(s[0], s[1] - 2); g.lineTo(s[0] + 6, s[1]); g.lineTo(s[0], s[1] + 2); g.closePath(); g.fill(); } }
    if (this.show.csys) for (const C of ctx.csys.values()) { const o = this.vp.project(C.frame.o); const L = this.vp.wpp() * 30; for (const [d, c] of [[C.frame.x, '#d22'], [C.frame.y, '#2a2'], [C.frame.n, '#22d']]) { const e = this.vp.project(C.frame.o.clone().addScaledVector(d, L)); g.strokeStyle = c; g.lineWidth = 2; g.beginPath(); g.moveTo(o[0], o[1]); g.lineTo(e[0], e[1]); g.stroke(); } g.fillStyle = '#333'; g.font = '11px Segoe UI'; g.fillText(C.name, o[0] + 6, o[1] + 14); }
    // world origin
    if (this.show.origins && !this.edit) { const o = this.vp.project(new THREE.Vector3()); const L = this.vp.wpp() * 18; g.strokeStyle = '#505a6a'; g.lineWidth = 1; for (const d of [new THREE.Vector3(1, 0, 0), new THREE.Vector3(0, 1, 0), new THREE.Vector3(0, 0, 1)]) { const e = this.vp.project(d.multiplyScalar(L)); g.beginPath(); g.moveTo(o[0], o[1]); g.lineTo(e[0], e[1]); g.stroke(); } }
    this.vp.groups.origin.visible = false;
    // hole positions preview
    if (this.pm.open && this.pm.cfg.points) for (const q of this.pm.p[this.pm.cfg.points] || []) { const s = this.vp.project(new THREE.Vector3(...q)); g.strokeStyle = '#1530ff'; g.lineWidth = 1.2; g.beginPath(); g.moveTo(s[0] - 6, s[1]); g.lineTo(s[0] + 6, s[1]); g.moveTo(s[0], s[1] - 6); g.lineTo(s[0], s[1] + 6); g.stroke(); g.beginPath(); g.arc(s[0], s[1], 3, 0, 7); g.stroke(); }
    if (this.featDims) this.drawFeatureDims(g);
    if (this.instant3dHandle) this.drawHandle(g);
    if (this.secUI) this.secUI.draw(g);
    if (this.box) { const [x0, y0, x1, y1] = this.box; g.save(); g.strokeStyle = x1 < x0 ? '#2a9a2a' : '#2050c8'; g.setLineDash(x1 < x0 ? [5, 3] : []); g.fillStyle = x1 < x0 ? 'rgba(60,170,60,.08)' : 'rgba(40,90,220,.08)'; g.fillRect(x0, y0, x1 - x0, y1 - y0); g.strokeRect(x0, y0, x1 - x0, y1 - y0); g.restore(); }
  }

  // ================= PropertyManager-driven features =================
  startFeature(type, editFeat) {
    if (editFeat && this.frozenStop(editFeat.uid, () => this.startFeature(type, editFeat))) return;
    const def = FEATURES[type]; if (!def) return; let sketchUid = null; this.afterSketch = null;
    this._inStartFeature = true; try { if (this.edit) { const f = this.exitSketch(true); if (f && this.doc.get(f.uid)) sketchUid = f.uid; } } finally { this._inStartFeature = false; }
    if (this.edit3d) { const f = this.exitSketch(true); if (f && this.doc.get(f.uid)) sketchUid = f.uid; }
    this.closePM(); this.setTool(null); this.clearFeatureDims();
    const p = editFeat ? JSON.parse(JSON.stringify(editFeat.p)) : def.defaults();
    if (!editFeat) this.preselect(type, p, sketchUid);
    if (!editFeat && SKETCH_FEATURES.has(type) && !p.sketch) { // no profile yet: sketch one first, then come back (as SOLIDWORKS does)
      const face = this.selection.find((r) => r.t === 'plane' || (r.t === 'face' && this.ctx.findFace(r.fid)?.face.planar));
      const go = (r) => { if (r.t === 'sketch') { this.select([r]); this.startFeature(type); return; } this.afterSketch = type; this.startSketch(r); };
      if (face) { this.select([]); go(face); return; }
      this.promptPlane(go, { title: def.title, icon: def.icon, sketchOK: true, message: 'Select:<br>1) A plane, planar face, or edge on which to sketch a feature cross-section.<br>2) An existing sketch, planar face or region to extrude.' });
      return;
    }
    const uid = editFeat ? editFeat.uid : this.doc.nextUid; const name = editFeat ? editFeat.name : null;
    const index = editFeat ? this.doc.indexOf(editFeat.uid) : this.doc.activeCount();
    const inWorker = this._useWorker();
    if (!inWorker) { this.baseCtx = this.doc.rebuild(index); this.ctx = this.baseCtx; this.updateScene(); }
    else { const cur = this.ctx && this.ctx.doc === this.doc && !this.ctx._placeholder && this._rbLast?.done && index === this.doc.activeCount(); this.baseCtx = this.ctx?.doc === this.doc ? this.ctx : new BuildCtx(this.doc); this._baseReady = !!cur; } /* Build in Background: a new feature at the end starts from the build on screen; otherwise the worker sends the build up to the feature with the first preview (building it here too froze the page for the whole part) */
    let axisFor = null; const fillAxis = () => { if (!('axis' in p) || p.axis || !p.sketch || axisFor === p.sketch.id) return false; axisFor = p.sketch.id; const S = this.baseCtx.sketches.get(p.sketch.id); const e = S && !S.is3d && autoRevolveAxis(S); if (!e) return false; p.axis = { t: 'skent', id: p.sketch.id, e: e.id }; return true; }; /* a sketch's centerline is the axis unless another is chosen; clearing the box leaves it clear */
    if (!editFeat) fillAxis();
    this.pmFeature = { type, def, p, editFeat, uid, index, baseReady: inWorker ? this._baseReady : true };
    this.pm.show({ title: editFeat ? editFeat.name : def.title.replace(/-/, '-'), icon: def.icon, values: p, schema: (q) => def.pm(q), tabs: def.tabs, onOK: true, onChange: () => { if (!editFeat && fillAxis()) this.pm.render(); this.preview(); }, points: type === 'hole' ? 'points' : null }); if (type === 'extrude' || type === 'cutExtrude') this.angleForExtrude(p);
    if (type === 'hole') this.pm.cfg.onPartClick = (sx, sy) => {
      const q = this.pm.p; if ((q.tab || 'Type') !== 'Positions') return false; const f = this.vp.pickFace(sx, sy); if (!f || !f.face?.planar) { this.toast('Click on a planar face'); return true; }
      if (!q.face || q.face.fid !== f.fid) { if (q.face && q.points?.length) { this.toast('All hole positions must be on the same face'); return true; } q.face = { t: 'face', fid: f.fid, p: f.point.toArray() }; q.points = []; }
      const pts = q.points || (q.points = []); const hit = pts.findIndex((p) => { const s = this.vp.project(new THREE.Vector3(...p)); return Math.hypot(s[0] - sx, s[1] - sy) < 8; });
      if (hit >= 0) pts.splice(hit, 1); else { // snap to circular edges' centres and vertices
        let P = f.point.clone(); const v = this.vp.pickVertex(sx, sy); if (v) P = v.point; else { const e = this.vp.pickEdge(sx, sy, 10); if (e && e.edge.circle) P = e.edge.circle.center.clone(); }
        pts.push(P.toArray()); }
      this.pm.render(); this.preview(); return true; };
    this.pm.cfg.onTab = () => this.preview();
    this.refreshUI(); this.preview(true);
  }
  preselect(type, p, sketchUid) {
    const def = FEATURES[type]; const sel = this.selection.slice(); if (sketchUid) sel.unshift({ t: 'sketch', id: sketchUid });
    const fields = []; for (const g of def.pm(p)) for (const f of g.fields || []) if (f.type === 'sel' || f.type === 'flipsel') fields.push(f);
    const used = new Set();
    for (const f of fields) {
      const flt = typeof f.filter === 'function' ? f.filter(p) : f.filter; if ((f.when && !f.when(p)) || f.optional) continue; // optional boxes (direction refs) are never filled from the preselection
      for (const r of sel) { const k = this.refKey(r); if (used.has(k)) continue; let c = this.candidates(r).find((x) => this.refMatches(x, flt)); if (!c) continue; if (f.single) { if (!p[f.key]) { p[f.key] = c; used.add(k); } } else { (p[f.key] = p[f.key] || []).push(c); used.add(k); } }
    }
    // a selected sketch (or one of its entities) is the profile
    if (!p.sketch && 'sketch' in p) { const r = sel.find((x) => (x.t === 'sketch' || x.t === 'skent' || x.t === 'feature') && this.doc.get(x.id)?.type === 'sketch'); if (r) p.sketch = { t: 'sketch', id: r.id }; }
    // a lone sketch selected for sketch-based features
    if (!p.sketch && 'sketch' in p) { const last = [...this.doc.features].slice(0, this.doc.activeCount()).reverse().find((f) => f.type === 'sketch' && !this.doc.consumers(f.uid).length); if (last && (sketchUid || !sel.length)) p.sketch = { t: 'sketch', id: last.uid }; }
    if (type === 'sweep' && !p.profile && p.path) { /* user selects */ }
  }
  preview(immediate) {
    if (this.cmdPM && this.cmdPM.preview) { this.cmdPM.preview(this.pm.p); return; }
    if (!this.pmFeature) { this.redraw(); return; }
    if (this._useWorker()) { clearTimeout(this._pvT); const F0 = this.pmFeature; if (F0.okTry && F0.okTry.json !== JSON.stringify(F0.p)) { this._dropTrials(F0); this.toast('The value was changed: press OK again'); } /* what OK is trying is not what would be added */ this._staleNote(F0); const goW = () => this._previewInWorker(F0); if (immediate || !F0.baseReady) goW(); else this._pvT = setTimeout(goW, 90); return; }
    clearTimeout(this._pvT); const go = () => {
      const F = this.pmFeature; let ctx = this.baseCtx.clone(); ctx.light = true; /* features that are slow to make (a modelled thread) preview a light stand-in; OK builds them for real */ const feat = { uid: F.uid, type: F.type, name: F.editFeat?.name || F.def.title, p: F.p };
      const f0 = exactFailures(); let err = null; try { F.def.build(ctx, feat); } catch (e) { err = e.message || String(e); console.warn(e); }
      if (err && !F.editFeat && !F.sideTried && F.type === 'cutExtrude' && F.p.sketch && /does not intersect the model/.test(err)) { /* a new cut whose sketch sits on a plane off the part, facing it, goes away from it: start it on the side that reaches the part (Reverse Direction flips it back) */
        F.sideTried = true; const c2 = cutOtherSide(this.baseCtx, feat);
        if (c2) { ctx = c2; err = null; this.pm.render(); window.cad2dLog?.('cut-extrude: the sketch faces away from the part, so the cut starts reversed'); }
      }
      if (!err && F.p.sketch) F.sideTried = true; /* only a cut's first try, so a cut the user turned away later still says it misses */
      if (exactFailures() > f0 && !this._kernelFresh && performance.now() - (this._failRestart ?? -1e9) > 30000) { /* the kernel got this preview wrong: start it afresh, rebuild the part up to here, and preview again (the iPad's kernel goes bad; its next answers hung the app) */
        this._failRestart = performance.now(); this._kernelFresh = true; window.cad2dLog?.(`an exact boolean failed in the ${F.def.title} preview: restarting the kernel and rebuilding`); this.toast('Rebuilding the exact geometry…');
        restartKernel().then(() => { for (const x of this.docs?.list || []) { const d = x?.doc || x; if (d) d.dropBuilds?.(); } this.doc.dropBuilds?.(); if (this.pmFeature === F) { this.baseCtx = this.doc.rebuild(F.index); this.ctx = this.baseCtx; } }).catch((e) => console.warn('kernel restart', e)).finally(() => { this._kernelFresh = false; if (this.pmFeature === F) this.preview(true); });
        return;
      }
      this.pm.setError(err); this.pm.setWarning(err ? null : ctx.warnings.get(F.uid) || null); this.pm.setNote(err ? null : ctx.notes.get(F.uid) || null); this.pmFeature.lastError = err; this.pmFeature.previewCtx = ctx;
      const showResult = this.pm.cfg.detailed || ['mod', 'pattern', 'ref', 'curve'].includes(F.def.kind) || ctx.lightShown; /* a light stand-in (the Thread's cosmetic lines) leaves the body as it was: show it */
      this.previewCtx = err ? this.baseCtx : showResult ? ctx : this.baseCtx;
      this.updateScene(this.previewCtx);
      const tools = !err && !showResult ? ctx.tools.get(F.uid) || [] : []; this.vp.setPreview(tools.flatMap((t) => (t.op === 'subtract' ? this.cutPreview(t.geom) : [{ geom: t.geom, kind: 'boss' }])).concat(this._marks(F)));
      this.redraw();
    };
    if (immediate) go(); else this._pvT = setTimeout(go, 90);
  }
  pmOK(quiet) { // quiet: from Enter in a value box, a failure is a message and the panel stays open
    if (!this.cmdPM && !this.pmFeature) this.tool?.finish?.(); // text typed but not placed yet goes on the sketch rather than being lost
    if (this.cmdPM) { const C = this.cmdPM; const r = C.ok ? C.ok(this.pm.p) : true; if (r === false) return; if (C.keep) { this.pm.render(); return; } this.cmdPM = null; this.pm.close(); this.skSel = new Set(); this.vp.setPreview([]); this.previewCtx = null; this.refreshUI(); this.redraw(); return; }
    if (this.pmFeature) {
      clearTimeout(this._pvT); const F = this.pmFeature; const refuse = (err) => { if (quiet) this.toast(`The feature cannot be created: ${err}`); else alertBox('Rebuild Errors', `The feature cannot be created:<br><b>${err}</b>`, 'error'); };
      if (this._useWorker()) { /* Build in Background: tried in full in the worker (where the part's exact solids are), then added */
        if (F.okTry) return; const feat = this._panelFeat(F); const T = this._okBegin(F, feat); /* T: this press of OK; once it is over (dropped, stopped) its answer counts for nothing */
        this._panelTrial(F, feat, { validate: true }).then((r) => { if (F.okTry !== T) return; this._okEnd(F); if (this.pmFeature !== F) return; if (r.err) { refuse(r.err); return; } this._commitFeature(F); },
          (e) => { if (F.okTry !== T) return; this._okEnd(F); if (e?.cancelled) { if (T.stopped && this.pmFeature === F) this.toast(`${feat.name} was stopped and not added. Change a value, or press OK to try again.`, 6000); return; } console.warn('build worker:', e); this.workerFallbacks = (this.workerFallbacks || 0) + 1; if (this.pmFeature !== F) return; this.baseCtx = this.doc.rebuild(F.index); this._checkAndCommit(F, refuse); });
        return;
      }
      this._checkAndCommit(F, refuse); return;
    }
    if (this.tool) { this.setTool(null); return; }
    this.pm.close(); this.refreshUI();
  }
  pmCancel() {
    if (this.cmdPM) { const C = this.cmdPM; this.cmdPM = null; C.cancel && C.cancel(); this.pm.close(); this.skSel = new Set(); this.vp.setPreview([]); this.previewCtx = null; if (this.edit) this.redraw(); this.updateScene(); this.refreshUI(); return; }
    if (this.pmFeature) { this._dropTrials(this.pmFeature); this.pmFeature = null; this.pm.close(); this.previewCtx = null; this.vp.setPreview([]); this.rebuild(); return; }
    if (this.tool) { this.setTool(null); return; }
    if (this.pm.cfg?.sketchItem) { this.skSel = new Set(); this.skSelDims = new Set(); }
    this.pm.close(); this.refreshUI(); this.redraw();
  }
  /** A cut previews the material it takes away (its tool within the bodies), as SOLIDWORKS shows it, not the whole tool, which can run on into a hole already there. */
  /** OK on a feature's panel, the page way: built in full on the build up to it, then added. */
  _checkAndCommit(F, refuse) { const ctx = this.baseCtx.clone(); const feat = { uid: F.uid, type: F.type, name: 'tmp', p: F.p }; let err = null; try { F.def.build(ctx, feat); } catch (e) { err = e.message; } if (err) { refuse(err); return; } this._commitFeature(F); }
  /** Adds (or changes) the panel's feature in the document and rebuilds. */
  _commitFeature(F) {
    this.doc.pushUndo(F.editFeat ? 'Edit Feature' : F.def.title);
    if (F.editFeat) F.editFeat.p = F.p;
    else { const uid = this.doc.uid(); const f = { uid, type: F.type, name: this.doc.nextName(this._nameBase(F)), p: F.p }; /* holes: 'M5 Hole1', 'M5 Slot1', 'M6 Straight Tap Hole1', each size and type numbered on its own */ this.doc.features.splice(F.index, 0, f); if (this.doc.rollback != null) this.doc.rollback++; this.tree.open.delete('f' + uid); } // a new feature starts closed, its sketch under the arrow
    this.pmFeature = null; this.pm.close(); this.previewCtx = null; this.vp.setPreview([]); this.select([]); this.rebuild();
  }
  /** A panel's feature tried in the document's worker, noted on the panel so closing it can drop it (_dropTrials). */
  /** The panel's feature as it will be added: with the number and the name OK gives it, so what the worker makes for the preview is used again for OK and the rebuild (doc.js tryStep). */
  _panelFeat(F) { const p = JSON.parse(JSON.stringify(F.p)); return { uid: F.uid, type: F.type, name: F.editFeat?.name || this.doc.peekName(this._nameBase(F)), p }; }
  _nameBase(F) { return F.type === 'hole' ? holeBase(F.p) : F.def.base || F.def.title.replace(/\s/g, ''); }
  _panelTrial(F, feat, opts) { const W = this._docWorker(this.doc); const p = W.trial(this.doc, F.index, feat, opts); const T = (F.trials ||= new Map()); T.set(p.id, W); const end = () => T.delete(p.id); p.then(end, end); return p; }
  /** OK in the worker takes as long as the feature does: after a second a box says so, with Cancel (the panel stays open). */
  _okBegin(F, feat) {
    const T = F.okTry = { json: JSON.stringify(F.p), box: null, stopped: false }; const doc = this.doc;
    T.timer = setTimeout(() => {
      T.box = this._progressBox(doc, `Building ${feat.name}`, true, { idle: (s) => `building the feature in the background: ${s} s`, cancel: () => { T.stopped = true; F.again = false; window.cad2dLog?.(`OK on ${feat.name}: Cancel pressed`); for (const [id, W] of [...(F.trials || [])]) W.cancel(id); } });
      T.box.setId(0); T.box.tick();
    }, 1000);
    return T;
  }
  _okEnd(F) { const T = F.okTry; if (!T) return; F.okTry = null; clearTimeout(T.timer); if (T.box) { clearInterval(T.box.iv); T.box.el.remove(); } }
  _dropTrials(F) { this._okEnd(F); for (const [id, W] of F.trials || []) W.abandon?.(id); }
  /** Build in Background: the panel's preview made in the worker. One at a time; a change made meanwhile is previewed when it comes back (only the newest). The first one also brings the build up to the feature when the screen does not have it. */
  /** A value changed: the note of the last try (say "Select a face", picked now) goes when the new one takes longer than a moment. */
  _staleNote(F) { clearTimeout(F.noteT); if (!F.lastError && !F.lastWarning) return; F.noteT = setTimeout(() => { if (this.pmFeature !== F) return; if (F.lastError && this.pm.error === F.lastError) this.pm.setError(null); if (F.lastWarning && this.pm.warning === F.lastWarning) this.pm.setWarning(null); F.lastError = F.lastWarning = null; }, 400); }
  _previewInWorker(F) {
    if (F.busy) { F.again = true; this._dropTrials(F); /* its answer is out of date: one that runs on for ever is ended, so the new values are tried */ return; } F.busy = true;
    const feat = this._panelFeat(F);
    const trySide = !F.editFeat && !F.sideTried && F.type === 'cutExtrude' && !!F.p.sketch;
    this._panelTrial(F, feat, { wantBase: !F.baseReady, detailed: !!this.pm.cfg.detailed, trySide }).then((r) => {
      if (this.pmFeature !== F) return;
      if (r.base) { this.baseCtx = r.base; this.ctx = r.base; F.baseReady = true; }
      if (r.flipped) { F.p.rev1 = r.rev1; this.pm.render(); window.cad2dLog?.('cut-extrude: the sketch faces away from the part, so the cut starts reversed'); }
      if (trySide) F.sideTried = true;
      if (F.again && r.err) return; /* about values changed since: the newest are tried next */
      clearTimeout(F.noteT); this.pm.setError(r.err); this.pm.setWarning(r.err ? null : r.warning || null); this.pm.setNote(r.err ? null : r.note || null); F.lastError = r.err; F.lastWarning = r.err ? null : r.warning || null; F.previewCtx = r.result || null;
      this.previewCtx = r.err ? this.baseCtx : r.result || this.baseCtx;
      this.updateScene(this.previewCtx); this.vp.setPreview((!r.err && !r.showResult ? r.shapes || [] : []).concat(this._marks(F))); this.redraw();
    }, (e) => { if (e?.cancelled) return; console.warn('build worker:', e); this.workerFallbacks = (this.workerFallbacks || 0) + 1; if (this.pmFeature === F) this.pm.setError(`Preview failed: ${e.message}`); })
      .finally(() => { F.busy = false; if (F.again && this.pmFeature === F) { F.again = false; this._previewInWorker(F); } });
  }
  /** What a feature draws on the part while its panel is open (Check and Repair: the faults, in red), worked out once for the part it starts from. */
  _marks(F) { if (!F.def.marks || !this.baseCtx) return []; const key = JSON.stringify(F.p.bodies || []); if (F.marksOf !== this.baseCtx || F.marksKey !== key) { F.marksOf = this.baseCtx; F.marksKey = key; try { F.marks = F.def.marks(this.baseCtx, F.p); } catch (e) { console.warn(e); F.marks = null; } } return F.marks?.length ? [{ marks: F.marks }] : []; }
  cutPreview(tool) { return cutPreviewMeshes(this.baseCtx?.bodies, tool); }
  closePM() { if (this.pm.open) { if (this.cmdPM) { const C = this.cmdPM; this.cmdPM = null; C.cancel && C.cancel(); } if (this.pmFeature) this._dropTrials(this.pmFeature); this.pmFeature = null; this.pm.close(); this.previewCtx = null; this.vp.setPreview([]); } }
  /** open a PM for a non-feature command (sketch tools with selections, dialogs) */
  openCmdPM(cfg) { this.closeContextBar(); if (this.tool) this.setTool(null); this.closePM(); this.cmdPM = cfg; this.pm.show({ ...cfg, onOK: true, onChange: (p, key) => { cfg.changed?.(p, key); this.preview(); }, onLive: cfg.live ? (key, v) => { cfg.live(this.pm.p, key, v); this.preview(); } : undefined }); if (cfg.init) cfg.init(this.pm.p); this.refreshUI(); this.redraw(); }

  // ================= feature tree actions =================
  editFeature(f) { if (f.type === 'sketch' || f.type === 'sketch3d') return this.enterSketch(f); this.startFeature(f.type, f); }
  /** After a line is added to the open 3D sketch: draw it at once (the lines showed only after OK). */
  sketch3dChanged() { this.updateCurves(); this.redraw(); }
  treeDouble(f) { if (f.type === 'sketch3d') { this.enterSketch(f); return; } if (f.type === 'sketch') { this.showSketchDims(f); return; } this.showFeatureDims(f.uid); }
  deleteFeatures(uids) {
    if (this.frozenStop(uids, () => this.deleteFeatures(uids), 'delete')) return;
    const all = new Set(uids); let grew = true; while (grew) { grew = false; for (const f of this.doc.features) if (!all.has(f.uid) && [...all].some((u) => this.doc.dependents(u).includes(f))) { all.add(f.uid); grew = true; } }
    const names = this.doc.features.filter((f) => all.has(f.uid)).map((f) => f.name);
    const extra = names.length > uids.length ? `<br><br>The following dependent items will also be deleted:<br>${names.join(', ')}` : '';
    confirmBox('Confirm Delete', `Delete ${uids.map((u) => this.doc.get(u)?.name).join(', ')}?${extra}`, 'Yes', 'No').then((ok) => { if (!ok) return; this.doc.pushUndo('Delete'); this.doc.features = this.doc.features.filter((f) => !all.has(f.uid)); if (this.doc.rollback != null) this.doc.rollback = Math.min(this.doc.rollback, this.doc.features.length); this.select([]); this.rebuild(); });
  }
  /** Moves a feature's tree row to just before the row of `beforeUid` (null: to the end), with Undo. */
  moveFeature(uid, beforeUid) { { const D = this.doc; const to = beforeUid == null ? D.features.length : D.indexOf(beforeUid); if (D.freeze && (D.isFrozen(uid) || to < D.freeze)) { this.frozenStop([uid, ...(to < D.freeze ? [D.features[Math.max(0, to)]?.uid] : [])].filter(Boolean), () => this.moveFeature(uid, beforeUid), 'move'); return; } } if (this.doc.rollback != null) { this.toast('Roll to End before moving features'); return; } const r = this.doc.moveUnit(uid, beforeUid, true); if (r.error) { this.toast(r.error); return; } if (r.same) return; this.doc.pushUndo('Move Feature'); this.doc.moveUnit(uid, beforeUid); this.rebuild({ keepSel: true }); }
  /** The row one place up (-1) or down (1) from a feature's row, as moveFeature's `beforeUid`; undefined when there is none. */
  moveTarget(uid, dir) { const U = this.doc.rows(); const i = U.findIndex((x) => x.uids.includes(uid)); if (i < 0) return undefined; if (dir < 0) return i > 0 ? U[i - 1].uid : undefined; return i < U.length - 1 ? (U[i + 2]?.uid ?? null) : undefined; }
  suppress(uids, on) { if (this.frozenStop(uids, () => this.suppress(uids, on), on ? 'suppress' : 'unsuppress')) return; this.doc.pushUndo(on ? 'Suppress' : 'Unsuppress'); const all = new Set(uids); if (on) for (const u of uids) for (const d of this.doc.dependents(u)) all.add(d.uid); for (const f of this.doc.features) if (all.has(f.uid) && (on || uids.includes(f.uid))) f.suppressed = on; this.rebuild(); }
  rollbackTo(i) { if (i < (this.doc.freeze || 0)) { this.toast('The rollback bar cannot go above the freeze bar: move the freeze bar up first.', 4000); i = this.doc.freeze; } this.doc.rollback = i >= this.doc.features.length ? null : i; this.tree?.render(); this.rebuild(); }
  selectedFeatureUids() { return [...new Set(this.selection.filter((r) => r.t === 'feature' || r.t === 'sketch' || r.t === 'face').map((r) => (r.t === 'face' ? faceFeature(r.fid) : r.id)))].filter((u) => this.doc.get(u)); }
  // ---------- feature dimensions (double-click) ----------
  showFeatureDims(uid) {
    const f = this.doc.get(uid); if (!f) return; const def = FEATURES[f.type]; const list = [];
    for (const s of def?.uses ? def.uses(f.p) : []) { const S = this.ctx.sketches.get(s); if (S) for (const d of S.sk.dims) if (!d.driven) list.push({ kind: 'sketch', S, d, feat: this.doc.get(s) }); }
    if (def?.dims) for (const d of def.dims(f.p)) list.push({ kind: 'feat', feat: f, key: d.key, label: d.label, unit: d.unit });
    this.featDims = { uid, list }; this.redraw(); if (!list.length) this.toast('This feature has no editable dimensions');
  }
  showSketchDims(f) { const S = this.ctx.sketches.get(f.uid); if (!S) return; this.featDims = { uid: f.uid, list: S.sk.dims.filter((d) => !d.driven).map((d) => ({ kind: 'sketch', S, d, feat: f })) }; this.redraw(); }
  clearFeatureDims() { if (this.featDims) { this.featDims = null; this.redraw(); } }
  drawFeatureDims(g) {
    const fd = this.featDims; const ctx = this.ctx; let anchor = null; const f = this.doc.get(fd.uid); const fb = ctx.featBodies.get(fd.uid);
    for (const b of ctx.bodies) { const T = ctx.topo(b); for (const F of T.faces.values()) if (faceFeature(F.id) === fd.uid) { anchor = F.centroid; break; } if (anchor) break; }
    let k = 0; g.font = '12px "Century Gothic", Arial'; fd.rects = [];
    for (const it of fd.list) {
      if (it.kind === 'sketch') { const v = this.heldDimValue(it); const d = v === it.d.value ? it.d : { ...it.d, value: v }; /* a held change shows its new value (plan 4.2) */ drawDimSafe(g, this.vp, it.S, d); it.rect = d._screen; fd.rects.push(it); continue; }
      const s = anchor ? this.vp.project(anchor) : [this.vp.w / 2, this.vp.h / 2]; const txt = `${fmt(this.heldDimValue(it))}${it.unit === 'deg' ? '°' : ''}`; const x = s[0] + 20, y = s[1] - 20 - 18 * k++;
      const w = g.measureText(txt).width; g.fillStyle = '#000'; g.fillText(txt, x, y); it.rect = { x: x - 2, y: y - 13, w: w + 4, h: 17 }; g.strokeStyle = '#999'; g.beginPath(); g.moveTo(s[0], s[1]); g.lineTo(x - 2, y - 4); g.stroke(); fd.rects.push(it);
    }
  }
  hitFeatureDim(sx, sy) { const fd = this.featDims; if (!fd || !fd.rects) return null; return fd.rects.find((it) => it.rect && sx >= it.rect.x && sx <= it.rect.x + it.rect.w && sy >= it.rect.y && sy <= it.rect.y + it.rect.h) || null; }
  /** A shown dimension's value from the document itself, not from the last build: with rebuilds held (plan 4.2) the build still has the old value. The feature is looked up again by uid, as a Cancel reloads the document and replaces it. */
  heldDimValue(it) { const f = this.doc.get(it.feat.uid) || it.feat; if (it.kind === 'sketch') return f.p.data?.dims?.find((d) => d.id === it.d.id)?.value ?? it.d.value; return f.p[it.key]; }
  editFeatureDim(it) {
    if (this.frozenStop(it.feat.uid, () => this.editFeatureDim(it), 'change')) return;
    { const f = this.doc.get(it.feat.uid); if (f) it.feat = f; } /* the current feature (a Cancel reloads the document) */
    const rect = this.vp.canvas.getBoundingClientRect(); const val = this.heldDimValue(it); const unit = it.kind === 'sketch' ? (it.d.type === 'angle' ? 'deg' : 'mm') : it.unit;
    const set = (v, formula) => { if (it.kind === 'sketch') { const data = it.feat.p.data; const dj = data.dims.find((d) => d.id === it.d.id); if (dj) { dj.value = v; if (formula) dj.expr = formula; else delete dj.expr; } } else { it.feat.p[it.key] = v; if (formula) it.feat.p.exprs = { ...(it.feat.p.exprs || {}), [it.key]: formula }; else if (it.feat.p.exprs) delete it.feat.p.exprs[it.key]; } };
    const snap = this.doc.snapshot(); const held0 = !!this.doc._needsRebuild;
    modifyBox({ x: rect.left + it.rect.x + it.rect.w + 6, y: rect.top + it.rect.y, name: it.kind === 'sketch' ? `D@${it.feat.name}` : `${it.label}@${it.feat.name}`, value: val, expr: it.kind === 'sketch' ? it.feat.p.data.dims.find((d) => d.id === it.d.id)?.expr : it.feat.p.exprs?.[it.key], unit, onChange: (v) => { set(v); this.rebuild({ keepSel: true, hold: true }).after(() => { if (this.featDims) this.showFeatureDims(this.featDims.uid); }); }, onDone: (v, formula) => { if (v == null) { if (this.doc.snapshot() === snap) { if (!held0 && this.doc._needsRebuild) { this.doc._needsRebuild = false; this.updateStatus(); } return; } /* Cancel: the document is as it was, so nothing to build; a value tried while held leaves no "Rebuild needed" behind */ this.doc.loadJSON(JSON.parse(snap), true); this.rebuild({ keepSel: true, hold: true }); return; } /* hold: a Cancel keeps held changes held (Ctrl+B builds them) */ set(v, formula); if (this.doc.snapshot() === snap) return; /* the same value: no Undo step, nothing to build or hold */ this.doc.undoStack.push({ label: 'Modify', s: snap }); this.doc.redoStack = []; this.doc.dirty = true; this.rebuild({ keepSel: true, hold: true }).after(() => { if (this.featDims) this.showFeatureDims(this.featDims.uid); }); } });
  }
  // ---------- Instant3D ----------
  setupInstant3d(r) {
    if (this.doc.isAssembly) { this.instant3dHandle = null; return; }
    const H = classifyFace(this.doc, this.ctx, r.fid, r.p); if (H.why) { this.instant3dHandle = null; this.toast(H.why, 4000); this.redraw(); return; }
    { const fu = [H.feat?.uid, H.sketchUid].find((u) => u != null && this.doc.isFrozen(u)); if (fu != null) { this.instant3dHandle = null; this.toast(`${this.doc.get(fu).name} is above the freeze bar: move the freeze bar above it to drag it.`, 4000); this.redraw(); return; } } /* plan 4.3 */
    H.ref = r; this.instant3dHandle = H; this.redraw();
  }
  handleScreen() { const H = this.instant3dHandle; const a = this.vp.project(H.p), b = this.vp.project(H.p.clone().addScaledVector(H.n, this.vp.wpp() * 40)); return { a, b }; }
  hitHandle(sx, sy) { const { a, b } = this.handleScreen(); return segD([sx, sy], a, b) < 7 * (this.vp.tolScale || 1); }
  handleText(H) { if (H.mode === 'depth') return fmt(H.feat.p[H.key]); if (H.mode === 'start') return fmt(H.feat.p.d1); if (H.mode === 'circle') return `R${fmt(H.shown ?? H.r0)}`; return H.shown == null ? '' : `${H.shown >= 0 ? '+' : ''}${fmt(H.shown)}`; }
  drawHandle(g) { const { a, b } = this.handleScreen(); g.strokeStyle = '#1a9a2a'; g.fillStyle = '#1a9a2a'; g.lineWidth = 3; g.beginPath(); g.moveTo(a[0], a[1]); g.lineTo(b[0], b[1]); g.stroke(); const an = Math.atan2(b[1] - a[1], b[0] - a[0]); g.beginPath(); g.moveTo(b[0] + 8 * Math.cos(an), b[1] + 8 * Math.sin(an)); g.lineTo(b[0] + 8 * Math.cos(an + 2.3), b[1] + 8 * Math.sin(an + 2.3)); g.lineTo(b[0] + 8 * Math.cos(an - 2.3), b[1] + 8 * Math.sin(an - 2.3)); g.fill(); g.beginPath(); g.arc(a[0], a[1], 4, 0, 7); g.fill(); g.font = '12px Century Gothic, Arial'; g.fillStyle = '#000'; g.fillText(this.handleText(this.instant3dHandle), b[0] + 10, b[1] - 6); }
  /** Pointer moves only note where the pointer is. The model updates once per screen frame, so it keeps moving while the pointer does, and a heavy part simply updates less often. */
  dragInstant3d(d, sx, sy) {
    d.sx = sx; d.sy = sy; if (d.raf) return;
    d.raf = requestAnimationFrame(() => { d.raf = 0; this.stepInstant3d(d); });
  }
  stepInstant3d(d, final = false) {
    const H = d.h; if (d.sx == null) return; if (!d.p0) d.p0 = H.p.clone(); const P0 = this.vp.project(d.p0), P1 = this.vp.project(d.p0.clone().addScaledVector(H.n, this.vp.wpp() * 40)); if (v2.len(v2.sub(P1, P0)) < 2) return; /* the arrow points straight at the viewer, so the pointer has no direction to follow along it */ const u = v2.norm(v2.sub(P1, P0)); const q = final ? 100 : 10; const t = Math.round((v2.dot(v2.sub([d.sx, d.sy], [d.x, d.y]), u) * this.vp.wpp() / Math.max(0.2, v2.len(v2.sub(P1, P0)) / 40)) * q) / q; /* 0.1 mm steps while dragging, 0.01 mm where it is let go (plan 4.1.3) */ if (t === d.lastT) return; d.lastT = t; if (!d.snap) d.snap = this.doc.snapshot(); const p = H.feat.p; let went = t;
    if (H.mode === 'depth') { if (p.exprs) delete p.exprs[H.key]; /* dragging sets a plain number */ p[H.key] = depthAt(d.v0, t, H.factor); went = (p[H.key] - d.v0) / H.factor; }
    else if (H.mode === 'start') { if (!d.from) d.from = startState(p, H.along); if (p.exprs) delete p.exprs.d1; if (!moveStart(p, d.from, t)) return; }
    else { const S = this.doc.get(H.sketchUid); if (!d.data0) d.data0 = JSON.parse(JSON.stringify(S.p.data)); const r = H.mode === 'line' ? moveLineInSketch(d.data0, H.entId, [H.n2[0] * t, H.n2[1] * t]) : setCircleInSketch(d.data0, H.entId, Math.max(0.01, H.r0 + t)); if (!r) return; S.p.data = r.data; d.unlinked = r.unlinked; H.shown = H.mode === 'line' ? r.moved : r.r; d.moved = H.mode === 'line' ? Math.abs(r.moved) > 1e-3 : Math.abs(r.r - H.r0) > 1e-3; d.tried = true; went = H.mode === 'line' ? r.moved : r.r - H.r0; }
    H.p = d.p0.clone().addScaledVector(H.n, went); // the arrow stays on the moving face
    if (final) return; /* the release builds the whole part (endInstant3d) */
    const upto = this.doc.indexOf(H.feat.uid) + 1; /* plan 4.1.1: while dragging, the part is built only up to the dragged feature (the features before it come from kept builds); the ones after it come back on release */
    if (upto < this.doc.activeCount() && !this._toldI3d) { this._toldI3d = true; this.toast(`While you drag, the part is shown up to ${H.feat.name}; the features after it come back when you let go.`, 5000); }
    if (this._useWorker()) { this.rebuild({ keepSel: true, live: true, upto }); return; } /* Build in Background: the worker builds it; drag steps made meanwhile are merged, and the newest is built next */
    this._rebuildNow({ keepSel: true, live: true, upto }); /* with the memory and failure checks of every rebuild: drag steps built past them, and a drag on an intake manifold filled the engine's 4 GB, its meshes failed and the screen crashed (2DCAM_TEST Test 18) */
  }
  endInstant3d(d) { if (d.raf) { cancelAnimationFrame(d.raf); d.raf = 0; } this.stepInstant3d(d, true); const H = d.h; if (d.snap && d.snap !== this.doc.snapshot()) { this.doc.undoStack.push({ label: 'Instant3D', s: d.snap }); this.doc.redoStack = []; this.doc.dirty = true; } /* a drag that moved nothing (the arrow pointing at the viewer, or held by relations) leaves no Undo step (Windows 16h) */ const built = this.rebuild({ keepSel: true }); if (d.tried && !d.moved) this.toast('The sketch relations hold this face where it is. Change them in the sketch to move it.', 4000); else if (d.unlinked) this.toast('A dimension that followed a parameter now has the new number, and no longer follows it.', 4000); H.shown = undefined; built.after(() => { if (this.instant3dHandle === H) this.setupInstant3d(H.ref); }); }

  /** The top-right button: the app fills the whole screen, with the browser's own bars out of the way. Safari still uses the older webkit names. */
  setupFullScreen() {
    const coffee = coffeeButton(20); if (coffee) document.getElementById('searchbox').before(coffee);
    const box = document.getElementById('titleicons'), root = document.documentElement;
    const mac = window.webkit?.messageHandlers?.cad2dWindow; if (mac) { // the Mac app: the window's own full screen, which Esc does not leave, so Esc stays free for the tools
      const b = document.createElement('button'); b.id = 'fullscreen-btn'; b.type = 'button'; box.appendChild(b); let yes = false;
      const show = () => { b.innerHTML = icon(yes ? 'exitFullScreen' : 'fullScreen', 20); b.title = yes ? 'Exit full screen (Ctrl+Cmd+F)' : 'Full screen'; b.setAttribute('aria-label', b.title); };
      b.addEventListener('click', () => mac.postMessage('toggleFullScreen')); window.addEventListener('cad2d-fullscreen', (e) => { yes = !!e.detail; show(); }); show(); return;
    }
    const enter = root.requestFullscreen || root.webkitRequestFullscreen; if (!enter || navigator.standalone || matchMedia('(display-mode: standalone)').matches) return; // an iPhone has no full screen for pages, and an app opened from the Home Screen already fills the screen
    const on = () => !!(document.fullscreenElement || document.webkitFullscreenElement);
    const b = document.createElement('button'); b.id = 'fullscreen-btn'; b.type = 'button'; box.appendChild(b);
    const iPad = /iPad/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1); /* an iPad in full screen keeps its own X button and top bar over the page, and pages cannot hide them */ const show = () => { const yes = on(); root.classList.toggle('fs-ipad', yes && iPad); b.innerHTML = icon(yes ? 'exitFullScreen' : 'fullScreen', 20); b.title = yes ? 'Exit full screen (Esc)' : 'Full screen'; b.setAttribute('aria-label', b.title); };
    b.addEventListener('click', async () => { try { if (on()) await (document.exitFullscreen || document.webkitExitFullscreen).call(document); else await enter.call(root); } catch { this.toast('This browser did not allow full screen here.', 4000); } show(); });
    document.addEventListener('fullscreenchange', show); document.addEventListener('webkitfullscreenchange', show); show();
  }

  // ================= menus / context =================
  contextMenu(e, sx, sy) {
    if (this.doc.isAssembly && !this.pm.open && !this.tool) return this.asm.graphicsMenu(e, sx, sy);
    let r = null; if (this.edit) { const h = hitSketch(this.vp, this.edit, sx, sy, { tol: 6 }); if (h) { if (h.kind === 'dim') return this.dimMenu(h.id, e); if (h.kind === 'rel') return this.relMenu(h.id, e); if (!this.skSel?.has(h.id)) this.skSel = this.growSel([h.id]); this.redraw(); return this.sketchItemMenu(e, this.mouseToSketch(sx, sy)); } return this.sketchMenu(e, this.mouseToSketch(sx, sy)); }
    if (this.tool) { showMenu([{ label: 'Select', icon: 'select', action: () => this.setTool(null) }, { label: 'End chain (double-click)', action: () => this.tool.cancel(), hidden: !(this.tool.line) }], e.clientX, e.clientY); return; }
    r = this.pick(sx, sy, ['vertex', 'skent', 'axis', 'point', 'curve', 'edge', 'face', 'plane']); if (r && !this.isSel(r) && !this.pm.open) this.selectRef(r);
    if (this.pm.open) { showMenu([{ label: 'OK', icon: 'ok', action: () => this.pmOK() }, { label: 'Cancel', icon: 'cancel', action: () => this.pmCancel() }, '-', { label: 'Clear Selections', action: () => { const f = this.pm.activeField(); if (f) this.pm.change(f.key, f.single ? null : []); this.preview(); } }], e.clientX, e.clientY); return; }
    const items = [];
    if (r && (r.t === 'face' || r.t === 'plane')) { if (r.t === 'plane' || this.ctx.findFace(r.fid)?.face.planar) items.push({ label: 'Sketch', icon: 'sketch', action: () => this.startSketch(r) }, { label: 'Normal To', icon: 'normalTo', action: () => this.normalTo(r) }); if (r.t === 'face' && this.ctx.findFace(r.fid)?.face.planar) items.push({ label: 'Export to DXF/DWG', icon: 'save', action: () => saveAs(this, 'dxf', [r]) }); }
    if (r && r.t === 'face') { const uid = faceFeature(r.fid); const f = this.doc.get(uid); if (f) items.push({ label: `Edit Feature (${f.name})`, icon: 'editFeature', action: () => this.editFeature(f) }); items.push({ label: 'Hide Body', icon: 'hide', action: () => { const B = this.ctx.findFace(r.fid); if (B) this.toggleBody(B.body.id); } }); }
    if (r && r.t === 'skent') { const f = this.doc.get(r.id); items.push({ label: `Edit Sketch (${f.name})`, icon: 'editSketch', action: () => this.enterSketch(f) }, { label: 'Hide Sketch', icon: 'hide', action: () => { f.shown = false; f.hidden = true; this.rebuild(); } }); }
    if (r && r.t === 'edge') { items.push({ label: 'Fillet', icon: 'fillet', action: () => this.run('fillet') }, { label: 'Chamfer', icon: 'chamfer', action: () => this.run('chamfer') }); }
    items.push('-', { label: 'Zoom to Fit', icon: 'zoomFit', kb: 'F', action: () => this.vp.zoomToFit(this.fitBox()) }, { label: 'View Orientation...', icon: 'viewOrient', kb: 'Spacebar', action: () => this.orientationDialog() }, { label: 'Recent Commands', sub: this.lastCmd ? [{ label: this.cmd(this.lastCmd).label, icon: this.cmd(this.lastCmd).icon, action: () => this.run(this.lastCmd) }] : [{ label: '(none)', disabled: true }] }, '-', { label: 'Mass Properties...', icon: 'massProps', action: () => this.run('massProps') }, { label: 'Measure...', icon: 'measure', action: () => this.run('measure') });
    showMenu(items, e.clientX, e.clientY);
  }
  /** Copy, Paste, Group and Explode for the sketch menus (right-click, or a long press on the iPad). A paste from a menu goes where it was opened. */
  clipMenuItems(at) { const sel = [...(this.skSel || [])].filter((i) => this.edit.sk.get(i)); const blocks = this.skSelBlocks(); return [{ label: 'Copy', icon: 'copy', kb: 'Ctrl+C', disabled: !sel.length, action: () => this.copySketch() }, { label: 'Paste', icon: 'paste', kb: 'Ctrl+V', action: () => this.pasteSketch(null, at) }, { label: 'Group', icon: 'skGroup', hidden: sel.length < 1 || this.blockEdit != null || (blocks.length === 1 && sel.every((i) => this.edit.sk.blockOf(i) === blocks[0])), action: () => this.groupSelection() }, { label: 'Explode', icon: 'skExplode', hidden: !blocks.length || this.blockEdit != null, action: () => this.explodeSelection() }, { label: 'Edit Block', icon: 'skGroup', hidden: blocks.length !== 1 || this.blockEdit != null, action: () => this.editBlock(blocks[0]) }, { label: 'Exit Block', icon: 'blockReturn', hidden: this.blockEdit == null, action: () => this.exitBlockEdit() }]; }
  sketchMenu(e, at) { showMenu([{ label: 'Exit Sketch', icon: 'exitSketch', action: () => this.exitSketch(true) }, { label: 'Discard changes and exit', icon: 'cancel', action: () => this.discardSketch() }, '-', ...this.clipMenuItems(at), '-', { label: 'Select', icon: 'select', action: () => this.setTool(null) }, { label: 'Smart Dimension', icon: 'smartDim', action: () => this.run('smartDim') }, { label: 'Line', icon: 'line', action: () => this.run('line') }, { label: 'Rectangle', icon: 'rect', action: () => this.run('rect') }, { label: 'Circle', icon: 'circle', action: () => this.run('circle') }, '-', { label: 'Display/Delete Relations...', icon: 'relations', action: () => this.run('relations') }, { label: 'Fully Define Sketch...', icon: 'fullyDefine', action: () => this.run('fullyDefine') }, { label: 'Zoom to Fit', icon: 'zoomFit', action: () => this.vp.zoomToFit(this.fitBox()) }, { label: 'Normal To', icon: 'normalTo', action: () => this.vp.setView('normal', true, this.edit.frame) }], e.clientX, e.clientY); }
  /** Fit Spline: the picked splines (Select Chain picks a whole outline) become one smooth spline, so their wall is one face. */
  /** Dissolve Sketch Text: the picked texts become lines and splines that can be trimmed and joined to other shapes. */
  dissolveTextSel() {
    const sk = this.edit?.sk; if (!sk) return; const ids = [...(this.skSel || [])].filter((i) => sk.get(i)?.type === 'text'); if (!ids.length) { this.toast('Select a sketch text to dissolve'); return; }
    const made = []; let waiting = 0; for (const id of ids) { const r = dissolveText(sk, id); if (r) made.push(...r); else waiting++; }
    if (!made.length) { this.toast('The text outlines are still loading; try again in a moment'); return; }
    this.skSel = new Set(made); this.sketchChanged('Dissolve Sketch Text'); this.toast(`Text dissolved into ${made.length} lines and splines${waiting ? `; ${waiting} text${waiting > 1 ? 's were' : ' was'} still loading and stayed as text` : ''}. Undo puts the text back.`);
  }
  fitSplineSel() {
    const sk = this.edit.sk; const r = sk.fitSpline([...(this.skSel || [])]); if (r.error) { this.toast(r.error); return; }
    this.skSel = new Set([r.id]); this.sketchChanged('Fit Spline'); window.cad2dLog?.(`fit spline: ${r.count} splines -> one ${r.closed ? 'closed ' : ''}spline, curve moved up to ${r.dev.toFixed(4)} mm, ${r.dims} dimension(s) dropped`);
    this.toast(`${r.count} splines joined into one ${r.closed ? 'closed ' : ''}spline; the curve moved up to ${r.dev < 0.001 ? 'under 0.001' : r.dev.toFixed(3)} mm at the joints${r.dims ? `; ${r.dims} dimension${r.dims > 1 ? 's' : ''} on them removed` : ''}. A Shell next to cuts on this wall may fail; Undo puts the splines back.`);
  }
  sketchItemMenu(e, at) {
    const sk = this.edit.sk; const ids = [...this.skSel]; const ents = ids.map((i) => sk.get(i)).filter(Boolean);
    showMenu([...this.clipMenuItems(at), '-', { label: 'Construction Geometry', icon: 'constructionGeom', action: () => this.run('construction') }, { label: 'Add Relation...', icon: 'addRelation', action: () => this.run('addRelation') }, { label: 'Display/Delete Relations...', icon: 'relations', action: () => this.run('relations') }, '-', { label: 'Smart Dimension', icon: 'smartDim', action: () => this.run('smartDim') }, { label: 'Fix', icon: 'fullyDefine', action: () => { for (const id of ids) sk.addRel('fix', [id]); this.sketchChanged('Fix'); } }, { label: 'Select Chain', action: () => this.selectChain() }, ...(ents.some((x) => x.type === 'text') ? [{ label: 'Dissolve Sketch Text', icon: 'text', action: () => this.dissolveTextSel() }] : []), ...(ents.filter((x) => x.type === 'spline' && !x.closed).length > 1 ? [{ label: 'Fit Spline', icon: 'spline', action: () => this.fitSplineSel() }] : []), '-', { label: 'Delete', icon: 'deleteIcon', kb: 'Delete', action: () => this.deleteSelection() }], e.clientX, e.clientY);
  }
  dimMenu(did, e) { const sk = this.edit.sk; const d = sk.dims.find((x) => x.id === did); showMenu([{ label: 'Edit Value...', action: () => this.editDimension(did), disabled: d.driven }, { label: d.driven ? 'Driving' : 'Driven', action: () => { const snap = JSON.stringify(sk.toJSON()); if (d.driven) { d.driven = false; d.value = sk.measure(d); const r = sk.solve(); if (!r.ok) { d.driven = true; this.toast('Making this dimension driving would over define the sketch'); } } else d.driven = true; this.skUndo.push(snap); this.afterSketchEdit(); } }, '-', { label: 'Delete', icon: 'deleteIcon', action: () => { this.skUndo.push(JSON.stringify(sk.toJSON())); sk.dims = sk.dims.filter((x) => x !== d); this.afterSketchEdit(); } }], e.clientX, e.clientY); }
  relMenu(rid, e) { const sk = this.edit.sk; showMenu([{ label: 'Delete Relation', icon: 'deleteIcon', action: () => { this.skUndo.push(JSON.stringify(sk.toJSON())); sk.rels = sk.rels.filter((r) => r.id !== rid); this.afterSketchEdit(); } }], e.clientX, e.clientY); }
  featureMenu(f, e) {
    if (!this.isSel({ t: f.type === 'sketch' ? 'sketch' : 'feature', id: f.uid })) this.selectRef({ t: f.type === 'sketch' || f.type === 'sketch3d' ? 'sketch' : 'feature', id: f.uid });
    const isSk = f.type === 'sketch' || f.type === 'sketch3d'; const def = FEATURES[f.type];
    const items = [isSk ? { label: 'Edit Sketch', icon: 'editSketch', action: () => this.enterSketch(f) } : { label: 'Edit Feature', icon: 'editFeature', action: () => this.editFeature(f) }];
    if (!isSk && def?.uses) for (const s of def.uses(f.p)) { const sf = this.doc.get(s); if (sf) items.push({ label: `Edit Sketch (${sf.name})`, icon: 'editSketch', action: () => this.enterSketch(sf) }); }
    items.push(f.suppressed ? { label: 'Unsuppress', icon: 'unsuppress', action: () => this.suppress([f.uid], false) } : { label: 'Suppress', icon: 'suppress', action: () => this.suppress([f.uid], true) });
    items.push({ label: 'Roll Back', icon: 'rollback', action: () => this.rollbackTo(this.doc.indexOf(f.uid)) });
    if (this.doc.rollback != null) items.push({ label: 'Roll to End', action: () => this.rollbackTo(this.doc.features.length) });
    { const up = this.moveTarget(f.uid, -1), down = this.moveTarget(f.uid, 1); items.push({ label: 'Move Up', disabled: up === undefined, action: () => this.moveFeature(f.uid, up) }, { label: 'Move Down', disabled: down === undefined, action: () => this.moveFeature(f.uid, down) }); } // a row with its absorbed sketches; on the iPad, where a long press opens this menu, this is how features are reordered
    if (isSk || ['plane', 'axis', 'point', 'csys', 'helix', 'projCurve', 'compCurve', 'xyzCurve', 'refPtsCurve'].includes(f.type)) items.push(this.sketchVisibleOrRef(f) ? { label: 'Hide', icon: 'hide', action: () => { f.hidden = true; f.shown = false; this.rebuild(); } } : { label: 'Show', icon: 'eye', action: () => { f.hidden = false; f.shown = true; this.rebuild(); } });
    if (f.type === 'sketch') items.push({ label: 'Normal To', icon: 'normalTo', action: () => { const S = this.ctx.sketches.get(f.uid); if (S) this.vp.setView('normal', true, S.frame); } });
    items.push('-', { label: 'Rename', action: () => { const n = this.tree.el.querySelector(`.tn[data-id="f${f.uid}"] .nm`); if (n) this.tree.rename(f, n); } }, { label: 'Delete...', icon: 'deleteIcon', kb: 'Delete', action: () => this.deleteFeatures(this.selectedFeatureUids().length ? this.selectedFeatureUids() : [f.uid]) }, '-', { label: 'Feature Properties...', action: () => alertBox('Feature Properties', `<b>${f.name}</b><br>Type: ${def?.title || f.type}<br>Id: ${f.uid}<br>Suppressed: ${f.suppressed ? 'Yes' : 'No'}${this.ctx.errors.get(f.uid) ? `<br><span style="color:#c00">Error: ${this.ctx.errors.get(f.uid)}</span>` : ''}`, 'info') }, { label: 'What\'s Wrong?', disabled: !this.ctx.errors.get(f.uid), action: () => alertBox('What\'s Wrong', `${f.name}: ${this.ctx.errors.get(f.uid)}`, 'error') });
    showMenu(items, e.clientX, e.clientY);
  }
  sketchVisibleOrRef(f) { return f.type === 'sketch' || f.type === 'sketch3d' ? this.sketchVisible(f) : !f.hidden; }
  planeMenu(ref, e) { this.selectRef(ref); const hidden = this.doc.stdHidden[ref.id]; showMenu([{ label: 'Sketch', icon: 'sketch', action: () => this.startSketch(ref) }, { label: 'Normal To', icon: 'normalTo', action: () => this.normalTo(ref) }, { label: hidden ? 'Show' : 'Hide', icon: hidden ? 'eye' : 'hide', action: () => { this.doc.stdHidden[ref.id] = !hidden; this.updatePlanes(); } }, '-', { label: 'Plane (reference)', icon: 'refPlane', action: () => this.run('plane') }], e.clientX, e.clientY); }
  bodyMenu(b, e) { showMenu([{ label: b.hidden ? 'Show' : 'Hide', action: () => this.toggleBody(b.id) }, { label: 'Move/Copy...', icon: 'moveCopyBodies', action: () => this.run('moveBodies') }, { label: 'Appearance...', icon: 'appearance', action: () => this.editAppearance() }], e.clientX, e.clientY); }
  materialMenu(e) { showMenu([{ label: 'Edit Material', icon: 'material', action: () => this.editMaterial() }, ...Object.keys(MATERIALS).slice(0, 6).map((m) => ({ label: m, action: () => { this.doc.pushUndo('Material'); this.doc.material = { name: m, density: MATERIALS[m] }; this.tree.render(); } }))], e.clientX, e.clientY); }
  toggleBody(id) { this.doc.hiddenBodies = this.doc.hiddenBodies || {}; this.doc.hiddenBodies[id] = !this.doc.hiddenBodies[id]; for (const b of this.ctx.bodies) b.hidden = !!this.doc.hiddenBodies[b.id]; this.updateScene(); }
  normalTo(r) { const fr = this.ctx.resolvePlane(r.t === 'face' ? { t: 'face', fid: r.fid } : r); if (fr) this.vp.setView('normal', true, fr); this.viewChanged(); }
  // context toolbar (appears near the cursor after selecting)
  showContextBar(r, sx, sy) {
    const bar = document.getElementById('ctxbar'); const items = [];
    if (r.t === 'face' || r.t === 'plane') { if (r.t === 'plane' || this.ctx.findFace(r.fid)?.face.planar) items.push(['sketch', 'Sketch', () => this.startSketch(r)], ['normalTo', 'Normal To', () => this.normalTo(r)]); if (r.t === 'face') { const f = this.doc.get(faceFeature(r.fid)); if (f) items.push(['editFeature', 'Edit Feature', () => this.editFeature(f)]); } }
    else if (r.t === 'edge') items.push(['fillet', 'Fillet', () => this.run('fillet')], ['chamfer', 'Chamfer', () => this.run('chamfer')]);
    else if (r.t === 'skent') { const f = this.doc.get(r.id); items.push(['editSketch', 'Edit Sketch', () => this.enterSketch(f)], ['normalTo', 'Normal To', () => this.normalToSketch(f.uid)], ['extrude', 'Boss Extrude', () => { this.selection = [{ t: 'sketch', id: r.id }]; this.run('extrude'); }]); }
    else if (r.t === 'skitem' && this.edit) { const sk = this.edit.sk; const ids = [...this.skSel]; items.push(['constructionGeom', 'Construction Geometry', () => this.run('construction')]); for (const rel of applicableRelations(sk, ids).slice(0, 5)) items.push([null, rel.label, () => this.addRelation(rel.type, ids), rel.type]); }
    if (!items.length) { this.closeContextBar(); return; }
    bar.innerHTML = ''; bar.className = 'ctx-toolbar';
    for (const [ic, t, fn, relType] of items) { const b = document.createElement('span'); b.className = 'hu'; b.innerHTML = ic ? icon(ic, 18) : relGlyph(relType); attachTip(b, t, ''); b.onmousedown = (e) => { e.preventDefault(); e.stopPropagation(); this.closeContextBar(); fn(); }; bar.appendChild(b); }
    const rect = this.vp.canvas.getBoundingClientRect(); bar.classList.remove('hidden'); const [bx, by] = r.t === 'skitem' && this.edit ? this.barClearOfLines(bar, sx, sy, rect) : [sx + 12, sy - 40]; bar.style.left = rect.left + bx + 'px'; bar.style.top = rect.top + by + 'px';
    clearTimeout(this._cbT); this._cbT = setTimeout(() => this.closeContextBar(), 4000);
  }
  /** Toolbar above a sketch's tree row. */
  showSketchBar(f, rect, x) {
    const bar = document.getElementById('ctxbar'); bar.innerHTML = ''; bar.className = 'ctx-toolbar'; const items = [['normalTo', 'Normal To', () => this.normalToSketch(f.uid)]]; if (this.edit?.feat.uid !== f.uid) items.unshift(['editSketch', 'Edit Sketch', () => this.enterSketch(f)]);
    for (const [ic, t, fn] of items) { const b = document.createElement('span'); b.className = 'hu'; b.innerHTML = icon(ic, 18); attachTip(b, t, ''); b.onmousedown = (e) => { e.preventDefault(); e.stopPropagation(); this.closeContextBar(); fn(); }; bar.appendChild(b); }
    bar.style.left = x + 'px'; bar.style.top = Math.max(0, rect.top - 34) + 'px'; bar.classList.remove('hidden'); clearTimeout(this._cbT); this._cbT = setTimeout(() => this.closeContextBar(), 4000);
  }
  /** Where the relation bar goes: near the tap, but not over the selected lines or their midpoints. */
  barClearOfLines(bar, sx, sy, rect) {
    const w = bar.offsetWidth || 150, h = bar.offsetHeight || 36, gap = 30; const sk = this.edit.sk; const segs = [...(this.skSel || [])].map((id) => sk.get(id)).filter((e) => e?.type === 'line').map((e) => [scr(this.vp, this.edit, sk.xy(e.p1)), scr(this.vp, this.edit, sk.xy(e.p2))]);
    const spots = [[sx + 12, sy - h - gap], [sx - w / 2, sy - h - gap], [sx + gap, sy - h / 2], [sx + 12, sy + gap], [sx - w - gap, sy - h / 2], [sx - w / 2, sy + gap], [sx + 12, sy - h - gap * 2.5], [sx + 12, sy + gap * 2.5]];
    const fits = ([x, y]) => x >= 0 && y >= 0 && x + w <= rect.width && y + h <= rect.height; const inBox = ([x, y], q, pad) => q[0] >= x - pad && q[0] <= x + w + pad && q[1] >= y - pad && q[1] <= y + h + pad;
    const coversLine = (s) => segs.some(([a, c]) => { for (let i = 0; i <= 40; i++) if (inBox(s, [a[0] + ((c[0] - a[0]) * i) / 40, a[1] + ((c[1] - a[1]) * i) / 40], 4)) return true; return false; }); const coversMid = (s) => segs.some(([a, c]) => inBox(s, [(a[0] + c[0]) / 2, (a[1] + c[1]) / 2], 12));
    return spots.find((s) => fits(s) && !coversLine(s)) || spots.find((s) => fits(s) && !coversMid(s)) || spots[0];
  }
  closeContextBar() { const b = document.getElementById('ctxbar'); if (b) b.className = 'hidden'; }
  /** What a relation is added between: a whole block that is picked takes no relation itself (it is one item), so only the other picked items count. Block members picked one by one (in the Add Relations panel, or inside Edit Block) count as usual. */
  relIds(ids) {
    const sk = this.edit?.sk; if (!sk || this.blockEdit != null || !sk.blocks?.length) return [...ids]; const set = new Set(ids);
    const whole = new Set(sk.blocks.filter((b) => { const m = sk.blockMembers(b.id); return m.length && m.every((i) => set.has(i)); }).map((b) => b.id));
    return [...ids].filter((i) => { const b = sk.blockOf(i); return b == null || !whole.has(b); });
  }
  addRelation(type, ids) {
    ids = this.relIds(ids); if (!ids.length) { this.toast('A block takes no relations itself: pick the entities to relate'); return; }
    const sk = this.edit.sk; const snap = JSON.stringify(sk.toJSON()); let refs = ids.slice();
    const items = refs.map((i) => sk.get(i)); const lines = items.filter((x) => x.type === 'line'), pts = items.filter((x) => x.type === 'point');
    if (type === 'midpoint') refs = [pts[0].id, lines[0].id]; if (type === 'pointOn') refs = [pts[0].id, items.find((x) => x.type !== 'point').id]; if (type === 'symmetric') { const L = lines.find((l) => l.construction) || lines[lines.length - 1]; const others = refs.filter((x) => x !== L.id); refs = [...others.slice(0, 2), L.id]; } if (type === 'intersection') refs = [pts[0].id, ...items.filter((x) => x.type !== 'point').map((x) => x.id).slice(0, 2)];
    const multi = ['horizontal', 'vertical', 'fix'].includes(type) && refs.every((r) => sk.get(r).type !== 'point') ? refs.map((r) => [r]) : type === 'equal' || type === 'parallel' ? refs.slice(1).map((r) => [refs[0], r]) : [refs];
    if (type === 'merge') { sk.setXY(refs[1], sk.xy(refs[0])); sk.mergePoints(refs[0], refs[1]); this.skUndo.push(snap); this.afterSketchEdit(); return; }
    for (const rr of multi) { const r = { id: sk.nextId++, type, refs: rr }; const res = sk.tryAdd(r, false); if (!res.ok) { this.toast(res.collapse ? `${REL_NAMES[type] || 'That relation'} was not added to ${sk.get(rr[0])?.type || 'an item'} ${rr[0]}: it would collapse the shape` : res.redundant ? (res.consistent ? 'The relation already exists or is redundant' : 'Adding this relation would over define the sketch') : 'The relation cannot be solved'); } }
    this.skUndo.push(snap); this.skRedo = []; this.afterSketchEdit();
  }
  selectChain() { const sk = this.edit.sk; const start = [...this.skSel][0]; const e = sk.get(start); if (!e || e.type === 'point') return; const ids = new Set([start]); let grew = true; const ends = (x) => sk.endpoints(x).flatMap((p) => [p, ...sk.rels.filter((r) => r.type === 'coincident' && r.refs.includes(p)).flatMap((r) => r.refs)]); while (grew) { grew = false; const E = new Set([...ids].flatMap((i) => ends(sk.get(i)))); for (const o of sk.entities()) if (!ids.has(o.id) && ends(o).some((p) => E.has(p))) { ids.add(o.id); grew = true; } } this.skSel = ids; this.showSketchItemPM(); this.redraw(); }
  // ================= sketch blocks and copy / paste =================
  /** A block's row in the FeatureManager tree: picks the block in the sketch being edited, or the sketch otherwise. */
  pickBlock(f, b, add) { if (this.edit?.feat.uid !== f.uid) { this.selectRef({ t: 'sketch', id: f.uid }, add); return; } const sk = this.edit.sk; const m = sk.blockMembers(b.id); const s = new Set(add ? this.skSel || [] : []); m.forEach((i) => s.add(i)); this.skSel = s; this.skSelDims = new Set(); this.skSelRels = new Set(); this.showSketchItemPM(); this.tree.render(); this.redraw(); }
  /** Right-click on a sketch picture in the tree. */
  pictureMenu(f, i, e) {
    const inEdit = this.edit?.feat.uid === f.uid; const P = (inEdit ? this.edit.sk.pics : f.p?.data?.pics || [])[i]; if (!P) return;
    showMenu([{ label: 'Edit Picture', icon: 'picture', action: () => this.editPicture(f, i) }, { label: P.hidden ? 'Show Picture' : 'Hide Picture', icon: 'hideShow', action: () => this.setPicture(f, i, (q) => { q.hidden = !q.hidden; }, P.hidden ? 'Show Picture' : 'Hide Picture') }, '-', { label: 'Delete', icon: 'deleteIcon', action: () => this.setPicture(f, i, null, 'Delete Picture') }], e.clientX, e.clientY);
  }
  /** Edit Picture: into the sketch if not there yet, the picture shown again, and Sketch Picture on it. */
  editPicture(f, i) {
    if (this.edit?.feat.uid !== f.uid) this.enterSketch(f); if (this.edit?.feat.uid !== f.uid) return; const P = this.edit.sk.pics[i]; if (!P) return;
    if (P.hidden) { P.hidden = false; this.sketchChanged('Show Picture'); } this.setTool(new PictureTool(this, i)); this.tree.render();
  }
  /** Hide, show or delete a sketch picture, in the sketch being edited or in a closed one. */
  setPicture(f, i, change, label) {
    if (this.edit?.feat.uid === f.uid) { const pics = this.edit.sk.pics; if (!pics[i]) return; if (change) change(pics[i]); else pics.splice(i, 1); if (this.tool instanceof PictureTool) { this.tool.cur = Math.min(this.tool.cur, pics.length - 1); this.tool.sync(); this.pm.render(); } this.sketchChanged(label); this.tree.render(); return; }
    const pics = f.p?.data?.pics; if (!pics?.[i]) return; this.doc.pushUndo(label); if (change) change(pics[i]); else pics.splice(i, 1); this.rebuild({ keepSel: true }); this.tree.render(); this.redraw();
  }
  blockMenu(f, b, e) { const inEdit = this.edit?.feat.uid === f.uid; showMenu(inEdit ? [{ label: 'Select', icon: 'select', action: () => this.pickBlock(f, b) }, { label: this.blockEdit === b.id ? 'Exit Block' : 'Edit Block', icon: 'skGroup', action: () => (this.blockEdit === b.id ? this.exitBlockEdit() : this.editBlock(b.id)) }, { label: 'Copy', icon: 'copy', action: () => { this.pickBlock(f, b); this.copySketch(); } }, { label: 'Explode', icon: 'skExplode', action: () => { this.pickBlock(f, b); this.explodeSelection(); } }] : [{ label: 'Edit Sketch', icon: 'editSketch', action: () => this.enterSketch(f) }], e.clientX, e.clientY); }
  /** What a pick selects: the whole block, except inside Edit Block where each member is picked on its own. */
  growSel(ids) { return this.edit?.only ? new Set(ids) : this.edit.sk.withBlocks(ids); }
  /** Edit Block: only the block's members can be picked, dragged and changed; the rest of the sketch is dimmed. New geometry joins the block. The corner icon (or Exit Block in the menus) finishes. */
  editBlock(bid) {
    if (!this.edit) return; const sk = this.edit.sk; bid ??= this.skSelBlocks()[0]; const b = sk.blocks.find((x) => x.id === bid); if (!b) { this.toast('Select a block to edit'); return; }
    this.setTool(null); this.blockEdit = bid; sk.openBlock = bid; /* this block's members solve freely while it is open */ const app = this; Object.defineProperty(this.edit, 'only', { configurable: true, get() { if (app.blockEdit == null || app.edit !== this) return null; const m = this.sk.blockMembers(app.blockEdit); return m.length ? new Set([...m, ...this.sk.blockPoints(app.blockEdit)]) : null; } });
    this.skSel = new Set(); this.skSelDims = new Set(); this.skSelRels = new Set(); this.showBlockBar(); this.showSketchItemPM(); this.tree.render(); this.redraw(); this.toast(`Editing ${b.name}`);
  }
  exitBlockEdit() { if (this.blockEdit == null) return; const E = this.edit; this.blockEdit = null; if (E) { delete E.only; E.sk.openBlock = null; } document.getElementById('blockedit-bar')?.remove(); this.skSel = new Set(); if (E) { this.showSketchItemPM(); this.redraw(); } this.tree.render(); }
  showBlockBar() {
    document.getElementById('blockedit-bar')?.remove(); if (this.blockEdit == null || !this.edit) return; const b = this.edit.sk.blocks.find((x) => x.id === this.blockEdit);
    const bar = document.createElement('div'); bar.id = 'blockedit-bar'; bar.innerHTML = icon('blockReturn', 34); document.getElementById('viewport').appendChild(bar); attachTip(bar, 'Exit Block', `Editing ${b?.name || 'the block'}. Click to finish editing the block.`); bar.onclick = () => this.exitBlockEdit();
  }
  /** Rotate or Scale typed in the block's Properties: the boxes hold the block's angle (degrees) and scale (1 = as made); a new value turns or scales it about its centre from where it stands. */
  transformBlock(bid, key, v) {
    const sk = this.edit?.sk; const b = sk?.blocks.find((x) => x.id === bid); if (!b || !isFinite(v)) return; const snap = JSON.stringify(sk.toJSON());
    const about = this.blockOnOrigin(bid) ? sk.xy(sk.origin).slice() : null; // a block drawn from the origin turns and scales about the origin, which stays put
    if (key === 'brot') { const d = v - (b.angle || 0); if (Math.abs(d) < 1e-9) return; sk.rotateBlock(bid, d, about); b.angle = v; }
    else { if (!(v > 0)) { this.toast('The scale must be more than 0'); this.showSketchItemPM(); return; } const k = v / (b.scale || 1); if (Math.abs(k - 1) < 1e-12) return; sk.scaleBlock(bid, k, about); b.scale = v; }
    const want = sk.blockPoints(bid).map((p) => [p, sk.xy(p).slice()]); const res = sk.solve(); const bent = want.some(([p, q]) => v2.dist(sk.xy(p), q) > 1e-3); /* the block must turn or scale whole: if something outside holds it (the origin, a relation, a dimension), it is left as it was */
    if (!res.ok || bent) { this.edit.sk = Sketch.fromJSON(JSON.parse(snap)); this.edit.sk.openBlock = this.blockEdit ?? null; this.edit.sk.solve(); this.toast(`${b.name} cannot be ${key === 'brot' ? 'turned' : 'scaled'}: relations or dimensions to geometry outside it hold it`); this.afterSketchEdit(); return; }
    this.skUndo.push(snap); this.skRedo = []; this.afterSketchEdit(); if (about) this.toast(`${b.name} is on the sketch origin, so it was ${key === 'brot' ? 'turned' : 'scaled'} about the origin`);
  }
  /** A block with an entity drawn from the sketch origin cannot move, turn or scale as one (the origin stays put). */
  blockOnOrigin(bid) { const sk = this.edit.sk; return sk.blockMembers(bid).some((id) => { const it = sk.get(id); return it.type !== 'point' && sk.entPoints(it).includes(sk.origin); }); }
  skSelBlocks() { const sk = this.edit?.sk; if (!sk) return []; return [...new Set([...(this.skSel || [])].map((i) => sk.blockOf(i)).filter((b) => b != null))]; }
  groupSelection() {
    const sk = this.edit?.sk; if (!sk) return; if (this.blockEdit != null) { this.toast('Finish editing the block first (Exit Block)'); return; } const ids = [...(this.skSel || [])].filter((i) => sk.get(i)); const snap = JSON.stringify(sk.toJSON()); const b = sk.makeBlock(ids);
    if (!b) { this.toast('Select the sketch entities to group first'); return; } const n = sk.blockMembers(b.id).filter((i) => sk.get(i).type !== 'point').length;
    this.skSel = new Set(sk.blockMembers(b.id)); this.skUndo.push(snap); this.skRedo = []; this.afterSketchEdit(); this.toast(`${b.name}: ${n} entit${n === 1 ? 'y' : 'ies'} grouped`);
  }
  explodeSelection() {
    const sk = this.edit?.sk; if (!sk) return; const bs = this.skSelBlocks(); if (!bs.length) { this.toast('Select a block to explode'); return; } const snap = JSON.stringify(sk.toJSON());
    const names = bs.map((b) => sk.blocks.find((x) => x.id === b)?.name).filter(Boolean); for (const b of bs) sk.explodeBlock(b); this.skUndo.push(snap); this.skRedo = []; this.afterSketchEdit(); this.toast(`${names.join(', ')} exploded`);
  }
  /** Copy the selected sketch entities (blocks whole) to the clipboard as text. `ev` is the browser's copy event, when there is one. */
  async copySketch(ev) {
    if (!this.edit) return false; const sk = this.edit.sk; const ids = [...(this.skSel || [])].filter((i) => sk.get(i) && !sk.get(i).isOrigin);
    if (!ids.length) { if (!ev) this.toast('Select the sketch entities to copy first'); return false; } const clip = makeClip(sk, ids, this.edit.feat.name); if (!clip) return false;
    const n = clip.items.filter((i) => i.type !== 'point').length; const sys = await writeClip(clipText(clip), ev);
    this.toast(`Copied ${n} entit${n === 1 ? 'y' : 'ies'}${clip.blocks.length ? ` (${clip.blocks.map((b) => b.name).join(', ')})` : ''}${sys ? '' : ' (inside 2DCAD only)'}`); return true;
  }
  /** Paste sketch entities from the clipboard. With `at` (sketch coordinates) they go there; otherwise the next click or tap places them. */
  async pasteSketch(ev, at) {
    if (!this.edit) { this.toast('Open a sketch to paste into'); return; } if (ev) ev.preventDefault();
    const { text, system } = await readClip(ev); let clip = parseClip(text); if (!clip && system) clip = parseClip(keptText());
    if (!clip) { this.toast('There are no sketch entities on the clipboard'); return; } if (!this.edit) return;
    if (at) { this.placeClip(clip, at); return; } this.setTool(new PasteTool(this, clip)); this.toast('Click or tap where to place the copy');
  }
  placeClip(clip, at) { const sk = this.edit.sk; const snap = JSON.stringify(sk.toJSON()); const ids = pasteClip(sk, clip, at); this.skSel = new Set(ids); this.skSelDims = new Set(); this.skSelRels = new Set(); this.skUndo.push(snap); this.skRedo = []; this.afterSketchEdit(); }
  deleteSelection() {
    if (this.doc.isAssembly) { this.asm.deleteSelection(); return; }
    if (this.edit) { const sk = this.edit.sk; const snap = JSON.stringify(sk.toJSON()); let any = false;
      if (this.skSelDims?.size) { sk.dims = sk.dims.filter((d) => !this.skSelDims.has(d.id)); any = true; this.skSelDims = new Set(); }
      if (this.skSelRels?.size) { sk.rels = sk.rels.filter((r) => !this.skSelRels.has(r.id)); any = true; this.skSelRels = new Set(); this.skUndo.push(snap); this.skRedo = []; this.afterSketchEdit(); return; } // a clicked symbol: only that relation goes; its entity stays selected
      const ids = [...(this.skSel || [])].filter((i) => sk.get(i) && !sk.get(i).isOrigin); if (ids.length) { sk.deleteItems(ids); any = true; }
      if (any && this.tool && 'pending' in this.tool) { const T = this.tool; T.pending = null; T.picks = []; T.press = null; T.dimDrag = null; sk.dims = sk.dims.filter((d) => !d.preview); } // a dimension half made by the tool must not outlive what it was on
      if (any) { this.skUndo.push(snap); this.skRedo = []; this.skSel = new Set(); if (this.pm.open) this.pm.close(); this.afterSketchEdit(); } return; }
    const uids = this.selectedFeatureUids(); if (uids.length) this.deleteFeatures(uids);
  }
  // ================= keyboard =================
  bindKeys() {
    const typing = (t) => t?.closest?.('input, textarea, select, [contenteditable]');
    document.addEventListener('copy', (e) => { if (!this.edit || typing(e.target) || !this.skSel?.size) return; this.clipKey = null; this.copySketch(e); });
    document.addEventListener('paste', (e) => { if (!this.edit || typing(e.target)) return; this.clipKey = null; this.pasteSketch(e); });
    // Esc ends a tool or closes a panel. On an iPad with the Magic Keyboard (no Esc key) it comes as Cmd-period: from the
    // page, or from the iPad app (window.cad2dEscape, build-ipad.py). The same press can arrive both ways, so one within 120 ms
    // of another is dropped. It works from a panel's text box too, which with a hardware keyboard often has focus.
    let escT = 0; const escape = (how, t) => { const now = performance.now(); if (now - escT < 120) return true; escT = now; window.cad2dLog?.(`key Esc (${how}) on ${t?.tagName || '-'}${t?.id ? '#' + t.id : ''}, tool ${this.tool?.name || this.tool?.constructor?.name || 'none'}, panel ${this.pm?.open ? 'open' : 'closed'}`);
      if (menuOpen()) { closeMenus(); return true; } /* only the menu: it also cancelled the open panel (Windows 21i) */
      if (t && /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName)) { if (t.closest('.dlg')) return false; t.blur(); } return false; };
    window.cad2dEscape = () => { const t = document.activeElement; if (escape('iPad app', t)) return; const ev = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }); ev._esc = true; document.dispatchEvent(ev); };
    document.addEventListener('keydown', (e) => { // before a text box's own handler, so Cmd-period and Esc are seen there too
      const cmdDot = e.metaKey && (e.key === '.' || e.code === 'Period'); if (!cmdDot && e.key !== 'Escape') return; if (e._esc) return;
      const t = e.target; const inBox = /^(INPUT|TEXTAREA|SELECT)$/.test(t?.tagName); if (!cmdDot && !inBox) { if (escape('Esc', t)) { e.preventDefault(); e.stopImmediatePropagation(); } return; }
      if (inBox && t.closest('.dlg, #search, .search, .modify')) return; /* the Modify box's own Esc is its Cancel */ e.preventDefault(); e.stopImmediatePropagation(); if (escape(cmdDot ? 'Cmd-period' : 'Esc in a box', t)) return;
      const ev = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }); ev._esc = true; document.dispatchEvent(ev);
    }, true);
    document.addEventListener('keydown', (e) => {
      if (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA' || e.target.tagName === 'SELECT') return;
      const k = e.key; const ctrl = e.ctrlKey || e.metaKey; if (this.docs?.empty && !(ctrl && /^[nNoO]$/.test(k))) return; // with no document open only New and Open mean anything
      if (this.tool && this.tool.key && this.tool.key(e)) { e.preventDefault(); this.redraw(); return; }
      if (k === 'Escape') { closeMenus(); if (this.zoomArea) { this.zoomArea = false; return; } if (this.tool) { this.setTool(null); this.showSketchItemPM(); return; } if (this.pm.open) { this.pmCancel(); return; } this.clearFeatureDims(); this.instant3dHandle = null; this.skSel = new Set(); this.skSelDims = new Set(); this.skSelRels = new Set(); this.select([]); this.redraw(); return; }
      if (ctrl && k.toLowerCase() === 'z') { e.preventDefault(); this.run(e.shiftKey ? 'redo' : 'undo'); return; } /* Cmd+Shift+Z is Redo on the Mac and iPad */
      if (ctrl && k.toLowerCase() === 'y') { e.preventDefault(); this.run('redo'); return; }
      if (ctrl && k.toLowerCase() === 's') { e.preventDefault(); this.run('save'); return; }
      if (ctrl && k.toLowerCase() === 'o') { e.preventDefault(); this.run('open'); return; }
      if (ctrl && k.toLowerCase() === 'n') { e.preventDefault(); this.run('new'); return; }
      if (ctrl && k.toLowerCase() === 'b') { e.preventDefault(); this.run('rebuild'); return; }
      if (ctrl && k.toLowerCase() === 'q') { e.preventDefault(); this.run('forceRebuild'); return; }
      if (ctrl && k.toLowerCase() === 'a' && this.edit) { e.preventDefault(); this.skSel = new Set(this.edit.sk.entities().map((x) => x.id)); this.showSketchItemPM(); this.redraw(); return; }
      if (ctrl && /^[1-8]$/.test(k)) { e.preventDefault(); const v = ['front', 'back', 'left', 'right', 'top', 'bottom', 'isometric'][+k - 1]; if (v) this.vp.setView(v); else this.normalToSelection(); this.viewChanged(); return; }
      if (ctrl && !e.altKey && (k === 'c' || k === 'C' || k === 'v' || k === 'V') && this.edit) { const what = k.toLowerCase() === 'c' ? 'copy' : 'paste'; this.clipKey = what; setTimeout(() => { if (this.clipKey !== what) return; this.clipKey = null; if (what === 'copy') this.copySketch(); else this.pasteSketch(); }, 40); return; } // the browser's own copy / paste event follows and does it (below); where none comes, this does
      if (k === 'Delete' || k === 'Backspace') { e.preventDefault(); if (this.pm.deletePicked()) return; this.deleteSelection(); return; } // an item picked in a selection box goes first // the delete key on a Mac reports itself as Backspace; Cmd + delete reaches here too
      if (k === 'Enter' && this.pm.open && this.pm.cfg.onOK) { this.pmOK(); return; }
      if (k === 'Enter' && this.lastCmd) { this.run(this.lastCmd); return; }
      if (k === 'f' || k === 'F') { this.vp.zoomToFit(this.fitBox()); return; }
      if (k === 'z') { this.vp.zoomAt(this.vp.w / 2, this.vp.h / 2, 1.25); return; } if (k === 'Z') { this.vp.zoomAt(this.vp.w / 2, this.vp.h / 2, 0.8); return; }
      if (k === ' ') { e.preventDefault(); this.orientationDialog(); return; }
      if (k.startsWith('Arrow')) { e.preventDefault(); const dx = k === 'ArrowLeft' ? -1 : k === 'ArrowRight' ? 1 : 0, dy = k === 'ArrowUp' ? -1 : k === 'ArrowDown' ? 1 : 0; if (ctrl) this.vp.pan(dx * 20, dy * 20); else if (e.altKey) this.vp.roll(dx * 0.26); else this.vp.orbit(dx * (e.shiftKey ? 196 : 33), dy * (e.shiftKey ? 196 : 33)); this.viewChanged(); return; }
      if (k === 's' || k === 'S') { this.shortcutBar(); return; }
      if (k === 'l' && this.edit) { this.run('line'); return; }
      if (k === 'd' && this.edit) { this.run('smartDim'); return; }
    });
  }
  /** Looking straight at the profile hides an extrude's depth, so turn to an isometric view. A view that is already angled stays as the user set it. */
  angleForExtrude(p) { if (!this.opts.autoAngle) return; const fr = this.ctx.sketches.get(p.sketch?.id)?.frame; if (!fr || Math.abs(this.vp.viewDir().dot(fr.n)) < 0.95) return; this.vp.setView('angled', true, fr); this.viewChanged(); }
  normalToSketch(uid) { const fr = this.edit?.feat.uid === uid ? this.edit.frame : this.ctx.sketches.get(uid)?.frame; if (fr) { this.vp.setView('normal', true, fr); this.viewChanged(); } }
  canNormalTo() { return !!this.edit || this.selection.some((x) => x.t === 'sketch' || x.t === 'skent' || x.t === 'plane' || (x.t === 'face' && this.ctx?.findFace(x.fid)?.face.planar)); }
  normalToSelection() { const k = this.selection.find((x) => x.t === 'sketch' || x.t === 'skent'); if (k) { this.normalToSketch(k.id); return; } const r = this.selection.find((x) => x.t === 'face' || x.t === 'plane'); if (r) this.normalTo(r); else if (this.edit) this.vp.setView('normal', true, this.edit.frame); }
  shortcutBar() { const items = this.doc.isAssembly ? ['asmInsert', 'asmMate', 'asmMove', 'asmRotate', 'asmInterference', 'measure'] : this.edit ? ['smartDim', 'line', 'rect', 'circle', 'centerArc', 'spline', 'trim', 'offset', 'mirrorEnt', 'addRelation'] : ['sketchCmd', 'extrude', 'cutExtrude', 'revolve', 'fillet', 'chamfer', 'shell', 'linPattern', 'plane', 'hole']; const m = this.mouse || [200, 200]; const r = this.vp.canvas.getBoundingClientRect(); showMenu(items.map((id) => ({ label: this.cmd(id).label, icon: this.cmd(id).icon, action: () => this.run(id) })), r.left + m[0], r.top + m[1]); }
  // ================= view helpers =================
  prevView() { if (!this._prevView) return; const p = this._prevView; this._prevView = { q: this.vp.q.clone(), t: this.vp.target.clone(), h: this.vp.halfH }; this.vp.animateTo(p.q, p.t, p.h); }
  startZoomArea() { this.zoomArea = true; this.vp.canvas.style.cursor = 'zoom-in'; this.toast('Drag a rectangle to zoom'); }
  finishZoomArea(x0, y0, x1, y1) { this.zoomArea = false; this.vp.canvas.style.cursor = this.tool ? TOOL_CURSOR : 'default'; const w = Math.abs(x1 - x0), h = Math.abs(y1 - y0); if (w < 4 || h < 4) return; const c = this.vp.screenToWorldPlane((x0 + x1) / 2, (y0 + y1) / 2); const f = Math.max(w / this.vp.w, h / this.vp.h); this.vp.animateTo(this.vp.q.clone(), c, this.vp.halfH * f); }
  viewOrientMenu(e) { const r = e.currentTarget.getBoundingClientRect(); showMenu([...['front', 'back', 'left', 'right', 'top', 'bottom', 'isometric', 'trimetric', 'dimetric'].map((v) => ({ label: VIEW_NAMES[v], icon: v === 'isometric' || v === 'trimetric' || v === 'dimetric' ? 'iso' : 'front', kb: { front: 'Ctrl+1', back: 'Ctrl+2', left: 'Ctrl+3', right: 'Ctrl+4', top: 'Ctrl+5', bottom: 'Ctrl+6', isometric: 'Ctrl+7' }[v], action: () => { this.vp.setView(v); this.viewChanged(); } })), '-', { label: 'Normal To', icon: 'normalTo', kb: 'Ctrl+8', action: () => this.normalToSelection() }, { label: 'Orientation dialog...', kb: 'Spacebar', action: () => this.orientationDialog() }], r.left, r.bottom + 2); }
  orientationDialog() {
    const body = document.createElement('div'); body.className = 'orient-dlg'; const g = document.createElement('div'); g.className = 'grid'; const lst = document.createElement('div'); lst.className = 'lst';
    for (const v of ['front', 'back', 'left', 'right', 'top', 'bottom', 'isometric', 'trimetric', 'dimetric']) { const s = document.createElement('span'); s.innerHTML = icon(v.endsWith('metric') ? 'iso' : 'front', 22); s.title = VIEW_NAMES[v]; s.onclick = () => { this.vp.setView(v); this.viewChanged(); }; g.appendChild(s); const d = document.createElement('div'); d.textContent = '*' + VIEW_NAMES[v]; d.onclick = s.onclick; lst.appendChild(d); }
    const n = document.createElement('span'); n.innerHTML = icon('normalTo', 22); n.title = 'Normal To'; n.onclick = () => this.normalToSelection(); g.appendChild(n); body.append(g, lst); dialog({ title: 'Orientation', body, buttons: [{ label: 'Close', value: true, def: true }], width: 220 });
  }
  displayStyleMenu(e) { const r = e.currentTarget.getBoundingClientRect(); const s = this.vp.displayStyle; showMenu([['shadedEdges', 'Shaded With Edges'], ['shaded', 'Shaded'], ['hlr', 'Hidden Lines Removed'], ['hlv', 'Hidden Lines Visible'], ['wireframe', 'Wireframe']].map(([k, t]) => ({ label: t, icon: 'displayStyle', checked: s === k, action: () => { this.vp.displayStyle = k; this.vp.applyDisplayStyle(); } })), r.left, r.bottom + 2); }
  hideShowMenu(e) { const r = e.currentTarget.getBoundingClientRect(); const T = (k, t, ic) => ({ label: t, icon: ic, checked: this.show[k], action: () => { this.show[k] = !this.show[k]; this.updateScene(); this.redraw(); } }); showMenu([T('planes', 'View Planes', 'refPlane'), T('axes', 'View Axes', 'refAxis'), T('points', 'View Points', 'refPoint'), T('csys', 'View Coordinate Systems', 'csys'), T('origins', 'View Origins', 'origin'), T('curves', 'View Curves', 'curves'), T('threads', 'View Cosmetic Threads', 'cosThread'), T('knurls', 'View Cosmetic Knurls', 'cosKnurl'), T('sketches', 'View Sketches', 'sketch'), T('relations', 'View Sketch Relations', 'relations'), T('dims', 'View Sketch Dimensions', 'smartDim')], r.left, r.bottom + 2); }
  sceneMenu(e) { const r = e.currentTarget.getBoundingClientRect(); const set = (bg) => { document.getElementById('viewport').style.background = bg; }; showMenu([{ label: 'Plain White', action: () => set('#fff') }, { label: 'Ambient Occlusion (default gradient)', action: () => set('') }, { label: 'Grid Room', action: () => set('repeating-linear-gradient(0deg,#eef1f5 0 39px,#dfe4ea 39px 40px),repeating-linear-gradient(90deg,#eef1f5 0 39px,#dfe4ea 39px 40px)') }, { label: 'Studio Dark', action: () => set('linear-gradient(#5b6575,#2c323b)') }], r.left, r.bottom + 2); }
  viewSettingsMenu(e) { const r = e.currentTarget.getBoundingClientRect(); showMenu([{ label: 'Perspective', checked: this.vp.perspective, action: () => this.vp.setPerspective(!this.vp.perspective) }, { label: 'Shadows In Shaded Mode', disabled: true }, { label: 'Reverse mouse wheel zoom direction', checked: !!this.reverseWheel, action: () => { this.reverseWheel = !this.reverseWheel; } }], r.left, r.bottom + 2); }
  editAppearance() {
    /* says where the colour goes: the dialog keeps the tree out of reach while it is open, so pick the components first */
    const asm = this.doc.isAssembly; const ids = asm ? this.asm.selectedComps() : []; const target = asm ? (ids.length ? ids.map((u) => this.doc.label(this.doc.comp(u))).join(', ') : 'every component (none is selected)') : this.doc.name;
    const esc = (t) => String(t).replace(/&/g, '&amp;').replace(/</g, '&lt;');
    const cur = parseColour((asm ? (ids.length ? this.doc.comp(ids[0]) : this.doc.components[0])?.color : this.doc.color) || '');
    const body = document.createElement('div'); body.innerHTML = `<div style="margin-bottom:6px">Applies to: <b>${esc(target)}</b></div><div style="display:grid;grid-template-columns:repeat(8,24px);gap:4px">${['#bcc2d0', '#9aa6b8', '#c8a060', '#d8d8d8', '#5070c0', '#c04040', '#50a050', '#e0c040', '#303030', '#f0f0f0', '#a05ad0', '#40b0c0', '#d07030', '#806040', '#b0c8e0', '#ffd0d0'].map((c) => `<span data-c="${c}" style="width:24px;height:24px;background:${c};border:1px solid #888;display:inline-block;cursor:default"></span>`).join('')}</div><div style="margin-top:8px;display:flex;align-items:center;gap:8px"><label style="display:flex;align-items:center;gap:6px">Custom <input type="color" class="ap-pick" value="${cur || '#bcc2d0'}"></label><button class="ap-none ap-btn" type="button">Default</button></div><div style="margin-top:8px;display:flex;align-items:center;gap:6px"><label for="ap-code">Code</label><input type="text" id="ap-code" class="ap-code" value="${cur || ''}" placeholder="#c04040 or 192,64,64" spellcheck="false" autocomplete="off" style="width:160px"><button class="ap-apply ap-btn" type="button">Apply</button><button class="ap-codewin ap-btn" type="button" title="Type a colour code in its own window">Code...</button></div><div class="ap-msg"></div>`;
    const pick = body.querySelector('.ap-pick'), code = body.querySelector('.ap-code'), msg = body.querySelector('.ap-msg'); padText(code);
    let last = cur; const show = (c) => { last = c; code.value = c || ''; if (c) pick.value = c; msg.textContent = ''; };
    const set = (c) => { show(c); if (asm) { this.asm.setColor(c); return; } if ((this.doc.color || null) === c) return; this.doc.pushUndo('Appearance'); this.doc.color = c; this.rebuild({ keepSel: true }); };
    /* the code box: a typed code is applied on Apply, Return or leaving the box; a bad code says so and changes nothing */
    const fromCode = () => { const t = code.value.trim(); if (!t) return 'empty'; const c = parseColour(t); if (!c) { msg.textContent = `"${t}" is not a colour code. Use #rrggbb, #rgb, or red, green, blue (0-255).`; return 'bad'; } if (c === last) { show(c); return 'same'; } set(c); return 'set'; };
    code.addEventListener('blur', fromCode); body.querySelector('.ap-apply').onclick = fromCode;
    /* Return in the code box applies a new code and keeps the window open; Return again (nothing new) closes it */
    const onClose = (d) => (d.contains(document.activeElement) && document.activeElement === code && fromCode() !== 'same' && code.value.trim() ? STAY : true);
    /* Code...: its own window for the code, with a swatch that shows the colour as it is typed; OK with a bad code keeps the window open */
    const codeWindow = () => {
      const hint = 'Use #rrggbb, #rgb, or red, green, blue (0-255).'; const w = document.createElement('div');
      w.innerHTML = `<div style="margin-bottom:6px">Colour for <b>${esc(target)}</b></div><div style="display:flex;gap:8px;align-items:center"><span class="cw-sw" style="width:32px;height:32px;flex:none;border:1px solid #888;background:${last || 'transparent'}"></span><input type="text" class="cw-in ap-code" value="${last || ''}" placeholder="#c04040 or 192,64,64" spellcheck="false" autocomplete="off" style="flex:1;min-width:0;font-size:15px"></div><div class="cw-msg ap-msg"></div>`;
      const inp = w.querySelector('.cw-in'), sw = w.querySelector('.cw-sw'), m = w.querySelector('.cw-msg'); padText(inp);
      inp.oninput = () => { sw.style.background = parseColour(inp.value) || 'transparent'; m.textContent = ''; };
      const ok = () => { const c = parseColour(inp.value); if (c) return c; m.textContent = inp.value.trim() ? `"${inp.value.trim()}" is not a colour code. ${hint}` : `Type a colour code. ${hint}`; return STAY; };
      dialog({ title: 'Colour Code', body: w, width: 320, buttons: [{ label: 'OK', value: ok, def: true }, { label: 'Cancel', value: null }] }).then((c) => { if (!c) return; if (c === last) show(c); else set(c); });
    };
    body.querySelector('.ap-codewin').onclick = codeWindow;
    body.querySelectorAll('span[data-c]').forEach((s) => (s.onclick = () => set(s.dataset.c))); pick.onchange = (e) => set(e.target.value); body.querySelector('.ap-none').onclick = () => set(null);
    dialog({ title: 'Appearances', body, buttons: [{ label: 'Close', value: onClose, def: true }], width: 340 });
  }
  editMaterial() { const body = document.createElement('div'); body.innerHTML = `<select size="10" style="width:100%">${Object.keys(MATERIALS).map((m) => `<option ${this.doc.material?.name === m ? 'selected' : ''}>${m}</option>`).join('')}</select><div class="pm-info">Density is used by Mass Properties.</div>`; dialog({ title: 'Material', icon: 'material', body, buttons: [{ label: 'Apply', def: true, value: (d) => d.querySelector('select').value }, { label: 'Close', value: null }], width: 300 }).then((m) => { if (!m) return; this.doc.pushUndo('Material'); this.doc.material = { name: m, density: MATERIALS[m] }; this.tree.render(); }); }
  fileProps() { const body = document.createElement('div'); body.innerHTML = `<table class="pm-table"><tr><td>File name</td><td><input id="fp-name" value="${this.doc.name}"></td></tr><tr><td>Features</td><td>${this.doc.features.length}</td></tr><tr><td>Bodies</td><td>${this.ctx.bodies.length}</td></tr><tr><td>Units</td><td>MMGS (millimeter, gram, second)</td></tr><tr><td>Last rebuild</td><td>${fmt(this.lastRebuildMs, 0)} ms</td></tr></table>`; dialog({ title: 'Summary Information', body, buttons: [{ label: 'OK', def: true, value: (d) => d.querySelector('#fp-name').value }, { label: 'Cancel', value: null }] }).then((n) => { if (n && n !== this.doc.name) { this.doc.name = n; this.tree.render(); this.updateStatus(); } }); }
  // ================= files =================
  canUndo() { return this.edit ? (this.skUndo || []).length > 0 : this.doc.undoStack.length > 0; }
  canRedo() { return this.edit ? (this.skRedo || []).length > 0 : this.doc.redoStack.length > 0; }
  /** File > New: asks Part or Assembly (SOLIDWORKS New Document dialog); kind skips the question. */
  async newDoc(kind) {
    if (!kind) { kind = await this.asm.newDialog(); if (!kind) return; }
    this.docs.newDoc(kind);
  }
  save(as) { if (this.doc?._needsRebuild) return this.ensureBuilt().then(() => this.save(as)); /* plan 4.2.3 */ if (this.docs?.linked(this.doc)) { if (!as) return this.docs.saveLinked(); return saveAs(this).then((ok) => { if (ok) { this.docs.syncInto(this.doc.asmLink.asm); this.docs.relink(this.doc); } return ok; }); } return as ? saveAs(this) : saveDoc(this); } // File > Save / Save As (src/io/files.js). A part opened from an assembly saves into the assembly first
  /** STEP → Imported feature. asNew: open as a new part (File > Open); otherwise insert into this part. */
  async importStep(file, asNew) {
    toast(`Reading ${file.name}...`);
    try {
      const { importBodies } = await import('./io/stepexact.js'); const bodies = await importBodies(await file.arrayBuffer(), this.exactWorker() && this.buildWorker);
      if (!asNew) { if (this.edit) this.exitSketch(true); this.closePM(); } // the sketch being drawn is kept, never thrown away by an import
      if (asNew) { const d = new PartDoc(); d.name = file.name.replace(/\.(step|stp)$/i, ''); this.docs.add(d); }
      this.doc.pushUndo('Import STEP');
      const f = { uid: this.doc.uid(), type: 'imported', name: this.doc.nextName('Imported'), p: { source: file.name, bodies } };
      this.doc.features.push(f); this.select([]); this.rebuild().after(() => this.vp.zoomToFit(this.fitBox()));
      const tri = bodies.filter((b) => !b.brep).length, how = `Imported ${bodies.length} bod${bodies.length === 1 ? 'y' : 'ies'} from ${file.name}`; if (tri && kernel()) { window.cad2dLog?.(`${file.name}: ${tri} of ${bodies.length} bodies have no exact solid`); toast(`${how}. ${tri === bodies.length ? 'The exact engine could not read it' : `The exact engine could not read ${tri} of them`}, so the shape is approximate.`, 9000); } else toast(how);
    } catch (e) { console.warn(e); alertBox('Import STEP', `Unable to import ${file.name}: ${e.message}`, 'error'); }
  }
  /** STL → Imported feature, after its window (ui/stlimport.js). asNew as above. */
  async importStl(file, asNew) { const { importStl } = await import('./ui/stlimport.js'); return importStl(this, file, asNew); }
  /** The user's own fonts for Sketch Text (ui/fontimport.js). pm: the text panel that asked; it then uses the new font. */
  async importFont(pm, files = null) { const cfg = pm?.cfg, F = files ? await importFontFiles(files) : await pickFonts(); if (F && cfg?.title === 'Sketch Text' && pm.cfg === cfg) pm.change('font', F); return F; }
  async removeFont(pm) { const cfg = pm.cfg, name = pm.p.font; if (!await removeFont(name)) return; if (this.lastTextFont === name) this.lastTextFont = null; if (pm.cfg !== cfg) return; if (this.tool?.p === pm.p) pm.change('font', FONT_LIST[0].name); else pm.render(); /* a text already made keeps its letters and its font's name */ }
  /** DXF → a sketch, after its window (ui/dxfimport.js). asNew: a new part (File > Open); otherwise into this part. */
  async importDxf(file, asNew) { const { importDxf } = await import('./ui/dxfimport.js'); return importDxf(this, file, asNew); }
  /** History: a saved version opens as a new part beside this one, with no file of its own, so nothing is changed until it is saved. */
  openVersion(v, label) { try { const d = docFromJSON(v.json); d.name = `${this.doc.name} - ${label.replace(/^Saved /, '').replace(/ \(last save\)$/, '')}`; d.versions = []; d.fileHandle = null; d.serverFile = null; d.fileName = null; d.dirty = true; this.docs.add(d); this.vp.zoomToFit(this.fitBox()); this.toast(`Opened ${d.name}. File > Save As keeps it, or saving it over the part brings it back.`, 5000); } catch (e) { alertBox('History', `Unable to open that version: ${e.message}`, 'error'); } }
  /** A file the system hands over (a double-click in Finder): waits until start-up has emptied the window and shown Welcome, which would otherwise wipe a file opened during a cold start, then closes Welcome and opens it. */
  async openFromSystem(file, handle = null, serverFile = null) { await this.started; this.docs.closeHome(); return this.openFile(file, handle, serverFile); }
  /**
   * Builds a part that is being opened one feature at a time, letting the window draw between them, with a bar saying which feature it is on.
   * A big model (a manifold with fillets round lofted runners: about 12 s) otherwise looked as if it had not opened. The part keeps each feature's
   * result, so the rebuild that follows when it is shown reuses them all. Only shown once it has taken more than a moment.
   */
  async preRebuild(d) {
    if (!d || d.isAssembly || !d.features?.length) return;
    if (this._useWorker(d)) { this._openBox(d); return; } /* Build in Background: the worker builds it once the document is added; building it here first too froze the page feature by feature (up to 2.7 s at a time on an intake manifold, Windows 16d) */
    if (d._saved && kernel()) { const { readSolids } = await import('./doc/solids.js'); d._seed = await readSolids(d._saved); } /* the solids in its file (plan 5.1) */
    const n = d.activeCount(); const t0 = performance.now(); let el = null, last = 0;
    const show = (i, f) => {
      if (!el) { el = document.createElement('div'); el.id = 'open-progress'; el.innerHTML = '<b></b><div class="bar"><i></i></div><span></span>'; el.querySelector('b').textContent = `Opening ${d.name}`; document.body.appendChild(el); /* on the page itself: with no document open yet, the view area is hidden behind the logo */ }
      el.querySelector('i').style.width = `${Math.round((100 * (i - 1)) / n)}%`; el.querySelector('span').textContent = `Rebuilding ${i} of ${n}: ${f.name}`;
    };
    try {
      for (let i = 1; i <= n; i++) { const now = performance.now(); if (now - t0 > 300 && now - last > 50) { show(i, d.features[i - 1]); last = now; await Promise.race([new Promise((r) => requestAnimationFrame(() => setTimeout(r, 0))), new Promise((r) => setTimeout(r, 120))]); /* a frame to draw the bar; but a hidden window draws no frames, so never wait for one long */ } d.rebuild(i); }
    } catch (e) { console.warn('open: step-by-step rebuild', e); } finally { el?.remove(); d._openMs = performance.now() - t0; /* Performance Evaluation: how long opening took to build the part */ }
  }
  /** Opening with Build in Background: the same "Opening <name>" box, saying the part is being built in the background; it lets clicks through, so the view can be used meanwhile, and goes when the part arrives (_openDone). */
  _openBox(d) { d._openBox = this._progressBox(d, `Opening ${d.name}`); }
  /** Build in Background, Progress and Cancel: the box of a build in the worker: which feature it is on, a bar, the seconds and
   *  Cancel (shown once the build is sent). Only the Cancel button takes clicks; the view can be used meanwhile. */
  _progressBox(d, title, rebuilding = false, own = {}) {
    const el = document.createElement('div'); el.id = 'open-progress'; el._doc = d; if (own.cancel && d !== this.doc) el.style.display = 'none'; /* another document is in front (showBoxes) */ if (rebuilding) el.className = 'rebuilding'; el.style.pointerEvents = 'none';
    el.innerHTML = '<b></b><div class="bar"><i></i></div><span></span><button type="button" hidden>Cancel</button>'; el.querySelector('b').textContent = title;
    const B = { el, t0: performance.now(), id: null, step: null }; const btn = el.querySelector('button');
    btn.onclick = () => { if (own.cancel) { own.cancel(); btn.disabled = true; btn.textContent = 'Stopping…'; return; } if (B.id == null || !this.buildWorker) return; this._docWorker(d).cancel(B.id); btn.disabled = true; btn.textContent = 'Stopping…'; window.cad2dLog?.(`rebuild ${d.name}: Cancel pressed`); };
    B.setId = (id) => { B.id = id; btn.hidden = id == null; };
    B.tick = () => { const s = Math.round((performance.now() - B.t0) / 1000); const P = B.step; const pre = own.prefix?.() || ''; el.querySelector('span').textContent = pre + (P?.done ? `all ${P.n} features built; preparing the model for display (${s} s)` : P ? `building ${P.i + 1} of ${P.n}: ${P.name} (${s} s)` : own.idle ? own.idle(s) : `building ${d.activeCount()} features in the background: ${s} s`).replace(/^./, (c) => (pre ? c : c.toUpperCase())); el.querySelector('i').style.width = P ? `${Math.round((100 * P.i) / P.n)}%` : '0'; if (P?.done) { if (!own.cancel || own.nothingAfter?.()) btn.hidden = true; /* nothing left to stop */ } else if (B.id != null) btn.hidden = false; /* (a next part under way) */ };
    B.tick(); B.iv = setInterval(B.tick, 1000); document.body.appendChild(el); return B;
  }
  /** A build sent to the worker: the opening box gets its Cancel, and any other build taking over a second gets a "Rebuilding" box (not for an Instant3D drag). `end()` when it settles. */
  _buildJob(doc, id, opts = {}) {
    const job = { id, doc, step: null, box: null }; this._wbJob = job; const all = (this._wbJobs ||= new Map()); all.set(id, job); /* documents build at the same time (plan 5.3.2) */
    if (doc._openBox) doc._openBox.setId(id);
    else if (!opts.live) job.timer = setTimeout(() => { if (this._wbJob !== job || doc !== this.doc) return; job.box = this._progressBox(doc, `Rebuilding ${doc.name}`, true); job.box.step = job.step; job.box.setId(id); job.box.tick(); }, 1000);
    job.end = () => { all.delete(id); clearTimeout(job.timer); if (job.box) { clearInterval(job.box.iv); job.box.el.remove(); job.box = null; } if (this._wbJob === job) this._wbJob = null; };
    return job;
  }
  /** The worker's 'progress' for the build under way: shown in its box. */
  _buildProgress(m) { const PJ = this._partIds?.get(m.id); if (PJ) { PJ.box.step = m; PJ.box.cur = PJ.key; PJ.box.tick(); return; } /* a part built for an assembly (partsReady) */
    const J = this._wbJobs?.get(m.id); if (!J) return; J.step = m; const B = J.doc._openBox || J.box; if (B) { B.step = m; B.tick(); } }
  /** Only the document in front shows its progress box. */
  showBoxes() { document.querySelectorAll('[id=open-progress]').forEach((el) => { if (el._doc) el.style.display = el._doc === this.doc ? '' : 'none'; }); }
  _openDone(d, zoom = true) {
    const B = d?._openBox; if (!B) return; d._openBox = null; clearInterval(B.iv); B.el.remove(); d._openMs = performance.now() - B.t0; /* Performance Evaluation: how long opening took to build the part */
    if (zoom && d === this.doc) this.vp.zoomToFit(this.fitBox());
  }
  async openFile(file, handle = null, serverFile = null) { if (!file) return; document.getElementById('fileinput').value = ''; if (/\.(step|stp)$/i.test(file.name)) { this.importStep(file, true); return; } if (/\.(dxf|dwg)$/i.test(file.name)) return this.importDxf(file, true); if (/\.stl$/i.test(file.name)) return this.importStl(file, true); if (/\.(ttf|otf|ttc|otc|woff2?)$/i.test(file.name)) return this.importFont(this.pm, [file]); const name = file.name.replace(/\.(2dcad|2dasm|json)$/i, ''); const kind = /\.2dasm$/i.test(file.name) ? 'assembly' : /\.2dcad$/i.test(file.name) ? 'part' : null; const already = this.docs.findOpen(name, handle, kind); if (already) { const { same, here, there } = await this.docs.sameFile(already, file, handle, serverFile); this.docs.activate(already); /* another file of that name is never linked to the open document: Save would write over it */ if (!same) { alertBox('Open', `Another ${already.isAssembly ? 'assembly' : 'part'} called <b>${esc(name)}</b> is already open${here ? `, from <span style="word-break:break-all">${esc(here)}</span>` : already.fileName ? '' : ' and is not saved in a file yet'}.<br><br>${there ? `<span style="word-break:break-all">${esc(there)}</span>` : 'The file you chose'} was not opened. Close the open one first, or save it under another name.`); return; } if (serverFile && !already.serverFile) { already.serverFile = serverFile; this.docs.saveSession(); toast(`${name} is linked to its file: Save now writes to ${there ? esc(there) : 'it'}`, 6000); } else if (handle && !already.fileHandle) { already.fileHandle = handle; this.docs.saveSession(); toast(`${name} is linked to its file: Save now writes to it`); } else toast(`${name} is already open`); return; } file.text().then(async (t) => { try { const d = docFromJSON(JSON.parse(t)); d.name = name; d.fileHandle = handle; d.serverFile = serverFile; d.fileName = file.name; d.fileSig = partSig(JSON.parse(t)); d.dirty = false; await this.preRebuild(d); this.docs.add(d); this.vp.zoomToFit(this.fitBox()); this.docs.noteRecent(d); } catch (e) { alertBox('Open', `Unable to open ${file.name}: ${e.message}`, 'error'); } }).catch((e) => alertBox('Open', `Unable to read ${file.name}: ${e.message}`, 'error')); }
  /**
   * Evaluate > Performance Evaluation (as in SOLIDWORKS): which features cost the time and the memory. Every feature's last build is
   * timed by the part itself (doc.js buildFeature); Rebuild All and Measure builds every feature again so all the numbers are fresh.
   * A row selects its feature in the tree; Copy puts the table on the clipboard as text. Phase 0.1 of handover-notes/performance-plan.md.
   */
  perfEval() {
    if (this.doc.isAssembly) { this.toast('Performance Evaluation is for parts'); return; }
    const esc = (t) => String(t).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
    const body = document.createElement('div'); body.className = 'perf-eval';
    const draw = () => {
      const R = perfReport(this.doc, this);
      const head = `<div class="perf-sum"><div><b>${R.features.length}</b> features, <b>${fmtMs(R.total_ms)}</b> in all</div>`
        + (R.engine === 'background' ? `<div>Built in the background (Help &gt; Build in Background): times and memory are the background engine's</div><div>Background engine memory: <b>${R.engine_mb != null ? R.engine_mb + ' MB' : '-'}</b></div>` : `<div>Engine memory: <b>${R.engine_mb ? R.engine_mb + ' MB' : 'not loaded'}</b></div>`)
        + (R.last_rebuild ? `<div>Last rebuild: ${fmtMs(R.last_rebuild.ms)}, ${R.last_rebuild.rebuilt} built, ${R.last_rebuild.kept} kept from before${R.last_rebuild.full ? '' : ' (times of kept features are from when they were last built)'}</div>` : '')
        + (R.open_ms != null ? `<div>Opening built the part in ${fmtMs(R.open_ms)}</div>` : '') + (R.display_ms != null ? `<div>Drawing the model: ${fmtMs(R.display_ms)}</div>` : '')
        + `<div>Engine restarts this session: ${R.restarts.length ? R.restarts.map((x) => `${esc(x.time)} ${esc(x.cause)} (${x.mb} MB, ${esc(x.document)})`).join('; ') : 'none'}</div></div>`;
      const rows = R.features.map((r) => `<tr data-uid="${r.uid}" data-sk="${/^sketch/.test(r.type) ? 1 : 0}"${r.error ? ' class="err"' : ''}><td>${esc(r.name)}${r.rebuilt ? '' : ' <span class="kept" title="Kept from an earlier build: not built this time">kept</span>'}</td><td>${r.ms == null ? '-' : fmtMs(r.ms)}</td><td><i style="width:${Math.min(100, r.share || 0)}%"></i><span>${r.share == null ? '-' : r.share + '%'}</span></td><td>${r.mb == null ? '-' : r.mb > 0 ? '+' + r.mb + ' MB' : '0'}</td><td>${r.mesh ? 'mesh' : r.error ? 'error' : ''}</td></tr>`).join('');
      body.innerHTML = head + `<div class="perf-wrap"><table class="pm-table perf-table"><tr><th>Feature (slowest first)</th><th>Time</th><th>Share</th><th>Memory</th><th>Exact?</th></tr>${rows}</table></div><div class="perf-note">Memory is how much the exact geometry engine grew; it never gives memory back. "mesh" means the feature fell back to a mesh instead of an exact solid.</div>`;
      for (const tr of body.querySelectorAll('tr[data-uid]')) tr.onclick = () => { const id = Number(tr.dataset.uid); this.select([{ t: tr.dataset.sk === '1' ? 'sketch' : 'feature', id }]); this.tree.render(); };
    };
    draw();
    const measure = () => { body.querySelector('.perf-sum').innerHTML = '<div><b>Rebuilding every feature and measuring…</b></div>'; setTimeout(() => { this.doc.dropBuilds?.(); this.rebuild({ keepSel: true }).after(() => { this.redraw?.(); draw(); }); }, 30); return STAY; };
    const copy = () => { const t = perfText(perfReport(this.doc, this)); (navigator.clipboard?.writeText(t) || Promise.reject()).then(() => this.toast('Performance table copied'), () => promptBox('Performance Evaluation', 'Copy the table:', t)); return STAY; };
    dialog({ title: 'Performance Evaluation', icon: 'perfEval', width: 620, body, buttons: [{ label: 'Rebuild All and Measure', value: measure }, { label: 'Copy', value: copy }, { label: 'Close', value: true, def: true }] });
  }
  massProps() { if (this.doc._needsRebuild) { this.ensureBuilt().then(() => this.massProps()); return; }
    const ctx = this.ctx, doc = this.doc, rho = doc.material?.density ?? 1; const W = ctx._wjson && (this._docWorker?.(ctx._wdoc) || this.buildWorker); const el = document.createElement('div');
    const show = (state) => { const M = massProperties(ctx.bodies); const V = M.volume, A = M.area, [cx, cy, cz] = M.centre, [sx, sy, sz] = M.size; const q = state === 'measuring' ? '≈ ' : '', e = q.trim() || '=';
      const how = (!M.mesh ? 'Measured on the exact solid.' : !M.exact ? 'Values are computed from the tessellated solid; curved faces are approximated.' : `${M.exact} of ${M.bodies} bodies measured on the exact solid; the other ${M.mesh} from the tessellated solid, where curved faces are approximated.`) + (state === 'measuring' ? ' Volume, mass and center of mass are being measured more closely…' : state === 'quick' && M.exact ? ' Volume, mass and center of mass come from the quick measure, a little off on spline-shaped faces.' : '');
      el.innerHTML = `<table class="pm-table"><tr><td>Material</td><td>${doc.material?.name || '&lt;not specified&gt; (density 1 g/cm³)'}</td></tr><tr><td>Volume</td><td>${q}${fmt(V, 3)} mm³</td></tr><tr><td>Surface area</td><td>${fmt(A, 3)} mm²</td></tr><tr><td>Mass</td><td>${q}${fmt((V * rho) / 1000, 3)} g</td></tr><tr><td>Center of mass</td><td>X ${e} ${fmt(cx, 3)}<br>Y ${e} ${fmt(cy, 3)}<br>Z ${e} ${fmt(cz, 3)} mm</td></tr><tr><td>Bounding box</td><td>${fmt(sx)} × ${fmt(sy)} × ${fmt(sz)} mm</td></tr><tr><td>Bodies</td><td>${M.bodies}</td></tr></table><div class="pm-info">${how}</div>`; };
    const known = carefullyMeasured(ctx.bodies), ask = !known && !!W && !doc.isAssembly; show(known ? 'careful' : ask ? 'measuring' : 'quick');
    if (ask) measureCarefully(W, ctx).then((ok) => show(ok ? 'careful' : 'quick'), (e) => { console.warn('Mass Properties: the careful measure failed:', e); show('quick'); });
    const body = document.createElement('div'); body.style.cssText = 'display:flex;gap:10px;align-items:flex-start'; body.innerHTML = icon('massProps', 28); body.appendChild(el);
    dialog({ title: 'Mass Properties', body, buttons: [{ label: 'OK', value: true, def: true }] });
  }
}

export const MATERIALS = { 'AISI 1020 Steel': 7.9, 'Plain Carbon Steel': 7.8, 'AISI 304 Stainless': 8.0, '6061 Alloy (Aluminum)': 2.7, '7075-T6 Aluminum': 2.81, 'Brass': 8.5, 'Copper': 8.9, 'Titanium Ti-6Al-4V': 4.43, 'ABS': 1.02, 'Nylon 6/10': 1.4, 'PC (Polycarbonate)': 1.2, 'Gray Cast Iron': 7.2, 'Oak': 0.66 };
function cap(s) { return s.charAt(0).toUpperCase() + s.slice(1); }
function segD(p, a, b) { const dx = b[0] - a[0], dy = b[1] - a[1]; const L = dx * dx + dy * dy; let t = L ? ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / L : 0; t = Math.max(0, Math.min(1, t)); return Math.hypot(p[0] - a[0] - t * dx, p[1] - a[1] - t * dy); }
function drawDimSafe(g, vp, S, d) { drawDim(g, vp, S, d, {}); }

/** Relations applicable to a selection of sketch items */
export function applicableRelations(sk, ids) {
  const it = ids.map((i) => sk.get(i)).filter(Boolean); const n = (t) => it.filter((x) => x.type === t).length; const lines = n('line'), pts = n('point'), circ = it.filter((x) => x.type === 'circle' || x.type === 'arc').length; const total = it.length; const out = [];
  const add = (type, label) => out.push({ type, label });
  if (total === 1) { if (lines === 1) { add('horizontal', 'Horizontal'); add('vertical', 'Vertical'); } add('fix', 'Fix'); }
  if (lines >= 1 && pts === 0 && circ === 0 && lines === total && total > 1) { add('horizontal', 'Horizontal'); add('vertical', 'Vertical'); add('collinear', 'Collinear'); add('parallel', 'Parallel'); if (total === 2) add('perpendicular', 'Perpendicular'); add('equal', 'Equal'); }
  if (pts === 2 && total === 2) { add('horizontal', 'Horizontal'); add('vertical', 'Vertical'); add('coincident', 'Coincident'); add('merge', 'Merge'); }
  if (pts === 1 && lines === 1 && total === 2) { add('pointOn', 'Coincident'); add('midpoint', 'Midpoint'); }
  if (pts === 1 && circ === 1 && total === 2) { add('pointOn', 'Coincident'); add('concentric', 'Concentric'); }
  if (pts === 1 && (lines + circ) === 2 && total === 3) add('intersection', 'Intersection');
  if (circ >= 2 && circ === total) { add('equal', 'Equal'); add('concentric', 'Concentric'); add('coradial', 'Coradial'); add('tangent', 'Tangent'); }
  if (lines === 1 && circ === 1 && total === 2) add('tangent', 'Tangent');
  if (((pts === 2 && lines === 1) || (lines === 3) || (circ === 2 && lines === 1)) && total === 3) add('symmetric', 'Symmetric');
  if (total > 1) add('fix', 'Fix');
  return out;
}
