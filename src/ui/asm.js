// Assembly mode UI: CommandManager commands, FeatureManager tree, Insert Components, Move/Rotate Component,
// Mate PropertyManager, Interference Detection and Bill of Materials. Geometry and solving live in src/asm/.
import { embeddedBrowser, savePartFileAs, fileChanged } from '../io/files.js';
import { serverFilesReady, serverOpen, fileOf, serverRead, serverSave, serverNear, serverSameName, nativeFolderSaves, nativePickFolder, nativeOpenMany } from '../io/localfiles.js';
import * as THREE from 'three';
import { icon } from './icons.js';
import { showMenu, dialog, alertBox, confirmBox, toast, attachTip } from './widgets.js';
import { bboxOf, edgeLines } from '../geom/mesh.js';
import { findInterferences, findInterferencesInWorker } from '../asm/interference.js';
import { MATE_EXTRA, poseMatrix, partSig } from '../asm/asmdoc.js';
import { PartDoc } from '../doc/doc.js';
import { solveMates, rotationFreedom, movePose, xfPoint, clonePose, validTypes, defaultType, hasAlignment, qFromRotVec, qmul, MATE_TYPES, ADV_TYPES, mateComps, mateValid, mateProblem, symmetricPair, profilePair, widthInfo, entityWorld, hingeAxis, limitAngleOf, limitAngleRange, arcExcess } from '../asm/solver.js';
import { fmt, rad } from '../util/math.js';
import { refEnd, refDimNow } from '../asm/refdim.js';
import { samePath, inFolder, relPath, joinRel } from '../util/paths.js';

/** Which mate setting each PropertyManager box drives, so a formula typed there is kept with the mate. */
const MATE_LINK = { distance: { distance: 'value' }, angle: { angle: 'value' }, limitDistance: { distance: 'value', min: 'min', max: 'max' }, limitAngle: { angle: 'value', min: 'min', max: 'max' }, width: { widthDim: 'value' }, path: { pathDist: 'value', pathPct: 'value' }, profileCenter: { offset: 'value' } };
const keepMateLinks = (m, p) => { const map = MATE_LINK[m.type] || {}; const out = {}; for (const [box, field] of Object.entries(map)) if (p.exprs?.[box]) out[field] = p.exprs[box]; if (Object.keys(out).length) m.exprs = out; else delete m.exprs; return m; };
const showMateLinks = (v, m) => { const map = MATE_LINK[m.type] || {}; v.exprs = {}; for (const [box, field] of Object.entries(map)) if (m.exprs?.[field]) v.exprs[box] = m.exprs[field]; };
export const ASM_TABS = {
  Assembly: [
    [{ big: 'asmEditComp' }, { big: 'asmInsert', fly: ['asmInsert', 'asmNewPart', 'asmNewAsm', 'asmCopyMates'] }, { big: 'asmMate' }],
    [{ big: 'asmLinPattern', fly: ['asmLinPattern', 'asmCircPattern', 'asmMirror'] }, { big: 'asmFasteners' }, { big: 'asmMove', fly: ['asmMove', 'asmRotate'] }, { big: 'asmShowHidden' }],
    [{ big: 'asmFeatures' }, { big: 'asmRefGeom' }, { big: 'asmMotion' }, { big: 'asmBom' }, { big: 'asmExplode' }],
    [{ big: 'asmRefDim' }, { big: 'asmInterference', fly: ['asmInterference', 'asmClearance', 'asmHoleAlign'] }],
    [{ big: 'parameters' }],
  ],
  Evaluate: [[{ big: 'measure' }, { big: 'asmRefDim' }, { big: 'massProps' }, { big: 'sectionView' }], [{ big: 'asmInterference' }]],
};
export const ASM_OTHER_TABS = ['Layout', 'Sketch', 'Markup', 'CAM', 'STL'];
const ASM_OK = new Set(['new', 'open', 'save', 'saveAs', 'undo', 'redo', 'rebuild', 'selectTool', 'options', 'massProps', 'measure', 'sectionView', 'parameters', 'agentAccess']); /* Agent Access is for the whole program: the agent works on assemblies too */
const MATE_LABEL = { coincident: 'Coincident', parallel: 'Parallel', perpendicular: 'Perpendicular', tangent: 'Tangent', concentric: 'Concentric', lock: 'Lock', distance: 'Distance', angle: 'Angle', profileCenter: 'Profile Center', symmetric: 'Symmetric', width: 'Width', path: 'Path Mate', coupler: 'Linear/Linear Coupler', limitDistance: 'Distance Limit', limitAngle: 'Angle Limit' };
const MATE_ICON = { coincident: 'mateCoincident', parallel: 'mateParallel', perpendicular: 'matePerp', tangent: 'mateTangent', concentric: 'mateConcentric', lock: 'mateLock', distance: 'mateDistance', angle: 'mateAngle', profileCenter: 'mateProfile', symmetric: 'mateSymmetric', width: 'mateWidth', path: 'matePath', coupler: 'mateCoupler', limitDistance: 'mateLimitDistance', limitAngle: 'mateLimitAngle' };
const isAdv = (t) => ADV_TYPES.includes(t);
const ADV_PROMPT = { profileCenter: 'Select two rectangular, circular or regular polygon faces or edges. Their centers line up.', symmetric: 'Select the symmetry plane, then two similar entities.', width: 'Select two planar faces, or one cylindrical face or axis, for each width selection.', path: 'Select a vertex on the component, then contiguous edges for its path.', coupler: 'Select an entity on each component for its direction of motion.', limitDistance: 'Select two entities. Motion between them stays within the range.', limitAngle: 'Select two entities. The angle between them stays within the range.' };
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

export class AsmUI {
  constructor(app) { this.app = app; this.drag = null; this.ghost = null; this.installCommands(); }
  get doc() { return this.app.doc; }
  get ctx() { return this.app.ctx; }
  allowed(id, c) { return !!c.asm || ASM_OK.has(id); }

  installCommands() {
    const C = this.app.commands; const def = (id, o) => (C[id] = { icon: id, group: 'Assembly', asm: true, ...o });
    const later = (id, label, icn) => def(id, { label, icon: icn || id, unavailable: true });
    const inAsm = () => !!this.doc.isAssembly; const hasComps = () => inAsm() && this.doc.components.length > 0;
    def('asmInsert', { label: 'Insert Components', icon: 'asmInsert', tip: 'Adds a part from a 2DCAD part file or a STEP file to the assembly.', run: () => this.openInsert(), enabled: inAsm });
    def('asmMate', { label: 'Mate', icon: 'asmMate', tip: 'Positions two components relative to each other.', run: () => this.openMate(), enabled: () => hasComps() });
    def('asmMove', { label: 'Move Component', icon: 'asmMove', tip: 'Moves a component within its degrees of freedom.', run: () => this.openMove('Move'), enabled: hasComps });
    def('asmRotate', { label: 'Rotate Component', icon: 'asmRotate', tip: 'Rotates a component within its degrees of freedom.', run: () => this.openMove('Rotate'), enabled: hasComps });
    def('asmShowHidden', { label: 'Show Hidden Components', icon: 'asmShowHidden', tip: 'Shows all hidden components again.', run: () => this.showHidden(), enabled: hasComps });
    def('asmRefDim', { label: 'Reference Dimension', icon: 'smartDim', tip: 'Shows the distance (or angle) between two faces, edges, vertices or planes. It only reads the distance: it does not move anything, and it follows the parts when they move.', run: () => this.openRefDim(), enabled: () => hasComps() });
    def('asmInterference', { label: 'Interference Detection', icon: 'asmInterference', tip: 'Finds components that occupy the same space.', run: () => this.openInterference(), enabled: () => inAsm() && this.doc.components.length > 1 });
    def('asmBom', { label: 'Bill of Materials', icon: 'asmBom', tip: 'Lists the parts of the assembly with their quantities.', run: () => this.showBom(), enabled: hasComps });
    def('asmEditComp', { label: 'Edit Component', icon: 'asmEditComp', tip: 'Edits the selected part right here in the assembly: the other components turn see-through. Return to Assembly copies the changes in.', run: () => { const [u] = this.selectedComps(); const c = u != null ? this.doc.comp(u) : this.doc.components.length === 1 ? this.doc.components[0] : null; if (c) this.editPart(c); else toast('Select the component to edit, then click Edit Component.'); }, enabled: hasComps });
    def('asmNewPart', { label: 'New Part', icon: 'part', tip: 'Makes a new part right here in the assembly: select a plane or a flat face, and the part is sketched on it. Right-click it later to save it in a file of its own.', run: () => this.openNewPart(), enabled: inAsm });
    later('asmNewAsm', 'New Assembly', 'assembly'); later('asmCopyMates', 'Copy with Mates', 'asmInsert');
    later('asmLinPattern', 'Linear Component Pattern'); later('asmCircPattern', 'Circular Component Pattern'); later('asmMirror', 'Mirror Components'); later('asmFasteners', 'Smart Fasteners');
    later('asmFeatures', 'Assembly Features'); later('asmRefGeom', 'Reference Geometry', 'refgeom'); later('asmMotion', 'New Motion Study'); later('asmExplode', 'Exploded View');
    later('asmClearance', 'Clearance Verification', 'asmInterference'); later('asmHoleAlign', 'Hole Alignment', 'asmInterference');
  }

  // ================= File > New =================
  newDialog() {
    const body = document.createElement('div'); body.className = 'asm-new'; let kind = 'part';
    body.innerHTML = `<div class="card sel" data-k="part">${icon('part', 48)}<b>Part</b><small>a 3D representation of a single design component</small></div><div class="card" data-k="assembly">${icon('assembly', 48)}<b>Assembly</b><small>a 3D arrangement of parts and other assemblies</small></div>`;
    body.querySelectorAll('.card').forEach((c) => { c.onclick = () => { kind = c.dataset.k; body.querySelectorAll('.card').forEach((x) => x.classList.toggle('sel', x === c)); }; });
    return dialog({ title: 'New Document', icon: 'newDoc', body, width: 430, buttons: [{ label: 'OK', def: true, value: () => kind }, { label: 'Cancel', value: null }] });
  }

  // ================= tree =================
  renderTree(tree) {
    const A = this.app, D = this.doc; const st = A.ctx?.asm; const selKeys = new Set(A.selection.map((r) => A.refKey(r))); const match = (s) => !tree.filter || s.toLowerCase().includes(tree.filter);
    const over = st?.failed?.length > 0; const root = over ? '(+) ' : '';
    tree.node({ id: 'root', ico: 'assembly', name: `${root}${esc(D.name)} (Default) &lt;Display State-1&gt;`, onClick: () => A.select([]) });
    tree.node({ id: 'history', ico: 'history', name: 'History', level: 1, kids: true });
    for (const k of ['front', 'top', 'right']) { const ref = { t: 'plane', id: k }; tree.node({ id: k, ico: 'planeTree', name: A.ctx?.planes.get(k)?.name || k, level: 1, sel: selKeys.has(A.refKey(ref)), onClick: (e) => A.selectRef(ref, e.ctrlKey), onHover: (on) => A.hoverRef(on ? ref : null), onCtx: (e) => this.planeMenu(ref, e) }); }
    tree.node({ id: 'origin', ico: 'origin', name: 'Origin', level: 1, onClick: (e) => A.selectRef({ t: 'origin' }, e.ctrlKey) });
    const mateRow = (m, level, pre = 'm') => {
      const name = `${m.name} (${[...new Set(m.refs.map((E) => E.c))].map((u) => esc(D.label(D.comp(u)))).join(',')})`; if (!match(name)) return; const ref = { t: 'mate', id: m.uid }; const s = st?.mates.get(m.uid); const bad = s && !s.ok;
      const n = tree.node({ id: pre + m.uid, ico: MATE_ICON[m.type], name: (bad ? '(+) ' : '') + name, level, sel: selKeys.has(A.refKey(ref)), cls: `${m.suppressed || D.mateOff(m) ? 'suppressed' : ''}${bad ? ' error' : ''}`, badge: bad ? '⚠' : '', onClick: (e) => A.selectRef(ref, e.ctrlKey), onDbl: () => this.openMate(m), onCtx: (e) => this.mateMenu(m, e), onHover: (on) => A.hoverRef(on ? ref : null) });
      if (bad) n.title = s.message || 'This mate cannot be satisfied.'; else if (m.type === 'lock' && /^InPlace/.test(m.name)) n.title = 'Keeps a part made or edited in the assembly where it was drawn against this component.';
    };
    for (const c of D.components) {
      const label = D.label(c); if (!match(label)) continue; const ref = { t: 'comp', id: c.uid }; const dof = st?.dof.get(c.uid) ?? 0; const bad = D.mates.some((m) => st?.mates.get(m.uid)?.ok === false && m.refs.some((r) => r.c === c.uid));
      const off = !D.compOK(c); const pe = D.parts[c.part];
      const prefix = off ? '' : bad ? '(+) ' : c.fixed ? '(f) ' : dof > 0 ? '(-) ' : ''; const id = 'c' + c.uid; const err = A.ctx?.errors.get(c.uid);
      const virt = !off && pe && !this.linkOf(D, c.part).name && pe.virtual;
      const n = tree.node({ id, ico: c.hidden ? 'hide' : 'part', chip: c.color || (() => { try { return D.partDoc(c.part)?.color; } catch { return null; } })(), name: (!off && !err && D.lightParts.has(c.part) ? icon('lightweight', 12) + ' ' : '') + (virt ? `${prefix}[${esc(c.name)}^${esc(D.name)}]&lt;${c.inst}&gt; (Default)` : `${prefix}${esc(label)} (Default)`), level: 1, kids: !off, sel: selKeys.has(A.refKey(ref)), cls: `${c.hidden || off ? 'suppressed' : ''}${err ? ' error' : ''}`, badge: err ? '⚠' : !c.fixed && dof > 0 ? `${dof} DOF` : '', onClick: (e) => A.selectRef(ref, e.ctrlKey), onCtx: (e) => this.compMenu(c, e), onHover: (on) => A.hoverRef(on ? ref : null) });
      if (off) { n.title = pe?.missing ? `${pe.file?.name || pe.name} could not be found. Right-click > Locate File... to find it.` : 'Reading its part file...'; continue; }
      if (virt) { n.title = 'Kept inside the assembly. Right-click > Save Part (in External File) to give it a file of its own.'; }
      else n.title = err ? `Part error: ${err}` : c.fixed ? 'Fixed in place' : bad ? 'Over defined: a mate on this component conflicts' : dof > 0 ? `Under defined: ${dof} degree${dof === 1 ? '' : 's'} of freedom left` : 'Fully defined'; if (!off && !err && D.lightParts.has(c.part)) n.title += '. Lightweight: shown from its saved solids, its features not built (right-click > Set to Resolved builds them)';
      if (tree.open.has(id)) {
        for (const k of ['front', 'top', 'right']) { const pr = { t: 'plane', id: `c${c.uid}:${k}` }; tree.node({ id: `${id}${k}`, ico: 'planeTree', name: { front: 'Front Plane', top: 'Top Plane', right: 'Right Plane' }[k], level: 2, sel: selKeys.has(A.refKey(pr)), onClick: (e) => A.selectRef(pr, e.ctrlKey), onHover: (on) => A.hoverRef(on ? pr : null) }); }
        const po = { t: 'point', id: `c${c.uid}:origin` }; tree.node({ id: `${id}o`, ico: 'origin', name: 'Origin', level: 2, sel: selKeys.has(A.refKey(po)), onClick: (e) => A.selectRef(po, e.ctrlKey) });
        for (const f of D.partDoc(c.part)?.features || []) if (f.type !== 'sketch' && f.type !== 'sketch3d') tree.node({ id: `${id}f${f.uid}`, ico: 'featTree', name: esc(f.name), level: 2 });
        const own = D.mates.filter((m) => mateComps(m).includes(c.uid)); /* as in SOLIDWORKS, the component's own mates in a folder under it */
        if (own.length) { const mf = `${id}mates`; tree.node({ id: mf, ico: 'mateFolder', name: 'Mates', level: 2, kids: true, onClick: () => A.select([]) }); if (tree.open.has(mf)) for (const m of own) mateRow(m, 3, `${id}m`); }
      }
    }
    const folderOpen = !tree.closedMates; const anyBad = D.mates.some((m) => st?.mates.get(m.uid)?.ok === false);
    const fid = 'mates'; if (!tree.mateInit) { tree.open.add(fid); tree.mateInit = true; }
    tree.node({ id: fid, ico: 'mateFolder', name: `${anyBad ? '(+) ' : ''}Mates`, level: 1, kids: D.mates.length > 0, cls: anyBad ? 'error' : '', onClick: () => A.select([]) });
    if (folderOpen && tree.open.has(fid)) for (const m of D.mates) mateRow(m, 2);
    const rds = D.refDims || []; if (rds.length) { // reference dimensions: read-only distances, listed like SOLIDWORKS annotations
      const rf = 'refdims'; if (!tree.rdInit) { tree.open.add(rf); tree.rdInit = true; } tree.node({ id: rf, ico: 'smartDim', name: 'Reference Dimensions', level: 1, kids: true, onClick: () => A.select([]) });
      if (tree.open.has(rf)) for (const d of rds) { const m = refDimNow(D, d); const ref = { t: 'rdim', id: d.uid }; const n = tree.node({ id: 'rd' + d.uid, ico: 'smartDim', name: `${esc(d.name)} = ${m ? refDimText(m) : '?'}`, level: 2, sel: selKeys.has(A.refKey(ref)), cls: `${d.hidden ? 'suppressed' : ''}${m ? '' : ' error'}`, badge: m ? '' : '⚠', onClick: (e) => A.selectRef(ref, e.ctrlKey), onCtx: (e) => this.refDimMenu(d, e), onHover: (on) => A.hoverRef(on ? ref : null) }); if (!m) n.title = 'A face or edge this dimension used is no longer there.'; }
    }
  }
  planeMenu(ref, e) { const A = this.app; A.selectRef(ref); const hidden = this.doc.stdHidden[ref.id]; showMenu([{ label: 'Normal To', icon: 'normalTo', action: () => A.normalTo(ref) }, { label: hidden ? 'Show' : 'Hide', icon: hidden ? 'eye' : 'hide', action: () => { this.doc.stdHidden[ref.id] = !hidden; A.updatePlanes(); } }], e.clientX, e.clientY); }
  compMenu(c, e) {
    const A = this.app; if (!A.isSel({ t: 'comp', id: c.uid })) A.selectRef({ t: 'comp', id: c.uid });
    if (!this.doc.compOK(c)) { showMenu([{ label: 'Locate File...', icon: 'open', action: () => this.locate(this.doc, c.part) }, '-', { label: 'Delete...', icon: 'deleteIcon', kb: 'Delete', action: () => this.deleteItems([{ t: 'comp', id: c.uid }]) }], e.clientX, e.clientY); return; }
    const inside = !this.linkOf(this.doc, c.part).name;
    showMenu([{ label: 'Edit Part', icon: 'asmEditComp', action: () => this.editPart(c) }, { label: 'Open Part', icon: 'open', action: () => this.openPart(c) }, ...(this.doc.lightParts.has(c.part) ? [{ label: 'Set to Resolved', icon: 'rebuild', action: () => { this.doc.resolvePart(c.part); this.app.rebuild({ keepSel: true, parts: true }); } }] : []), ...(inside ? [{ label: 'Save Part (in External File)...', icon: 'save', action: () => this.saveExternal(this.doc, c.part) }] : [{ label: 'Reload from Part File', icon: 'open', action: () => this.reloadPart(this.doc, c.part) }, { label: 'File Location...', icon: 'open', action: () => this.app.docs.showLocation({ name: this.linkOf(this.doc, c.part).name, token: this.linkOf(this.doc, c.part).token }) }]), '-', { label: c.hidden ? 'Show Component' : 'Hide Component', icon: c.hidden ? 'eye' : 'hide', action: () => this.setHidden(c, !c.hidden) }, { label: c.fixed ? 'Float' : 'Fix', icon: 'asmFix', action: () => this.setFixed(c, !c.fixed) }, '-', { label: 'Move Component', icon: 'asmMove', action: () => A.run('asmMove') }, { label: 'Rotate Component', icon: 'asmRotate', action: () => A.run('asmRotate') }, { label: 'Mate', icon: 'asmMate', action: () => A.run('asmMate') }, '-', { label: c.showPlanes ? 'Hide Planes' : 'Show Planes', icon: 'planeTree', action: () => { c.showPlanes = !c.showPlanes; A.rebuild({ keepSel: true }); } }, { label: 'Appearance...', icon: 'appearance', action: () => A.editAppearance() }, { label: 'Rename', action: () => { const n = A.tree.el.querySelector(`.tn[data-id="c${c.uid}"] .nm`); if (n) A.tree.rename(c, n); } }, '-', { label: 'Delete...', icon: 'deleteIcon', kb: 'Delete', action: () => this.deleteItems([{ t: 'comp', id: c.uid }]) }], e.clientX, e.clientY);
  }
  refDimMenu(d, e) {
    const A = this.app; const ref = { t: 'rdim', id: d.uid }; if (!A.isSel(ref)) A.selectRef(ref);
    showMenu([{ label: d.hidden ? 'Show' : 'Hide', icon: d.hidden ? 'eye' : 'hide', action: () => { this.doc.pushUndo(d.hidden ? 'Show Dimension' : 'Hide Dimension'); d.hidden = !d.hidden; A.tree.render(); A.redraw(); } }, { label: 'Rename', action: () => { const n = A.tree.el.querySelector(`.tn[data-id="rd${d.uid}"] .nm`); if (n) { n.textContent = d.name; A.tree.rename(d, n); } } }, '-', { label: 'Delete...', icon: 'deleteIcon', kb: 'Delete', action: () => this.deleteItems([ref]) }], e.clientX, e.clientY);
  }
  /** Reference Dimension: pick two items, OK keeps a read-only dimension between them; the box stays open for the next one. */
  openRefDim() {
    const A = this.app, D = this.doc; const KINDS = ['face', 'edge', 'vertex', 'plane'];
    const ends = (p) => (p.items || []).map((r) => refEnd(D, this.ctx, r));
    const now = (p) => { const e = ends(p); return e.length === 2 && e.every(Boolean) ? refDimNow(D, { refs: e.map((x) => x.E), qs: e.map((x) => x.q) }) : null; };
    const info = () => { const p = A.pm.p; if ((p.items || []).length < 2) return 'Select two faces, edges, vertices or planes. The dimension only reads the distance between them, and it follows the parts when they move.'; const m = now(p); return m ? `${m.angle ? 'Angle' : 'Distance'}: ${refDimText(m)}<br>OK keeps it in the assembly.` : 'These two cannot be dimensioned.'; };
    this.rdNow = () => (A.cmdPM?.kind === 'asmRefDim' ? now(A.pm.p) : null);
    A.openCmdPM({ kind: 'asmRefDim', title: 'Reference Dimension', icon: 'smartDim', keep: true, values: { items: A.selection.filter((r) => KINDS.includes(r.t)).slice(-2) },
      schema: () => [{ title: 'Selections', fields: [{ type: 'sel', key: 'items', filter: KINDS, icon: 'smartDim' }, { type: 'info', text: () => info() }] }],
      changed: (p) => { if ((p.items || []).length > 2) p.items = p.items.slice(-2); },
      preview: () => { A.pm.render(); A.redraw(); },
      ok: (p) => { const e = ends(p); if (e.length !== 2 || !e.every(Boolean)) { A.toast(e.length === 2 ? 'These two cannot be dimensioned' : 'Select two items'); return false; }
        D.pushUndo('Reference Dimension'); (D.refDims ||= []).push({ uid: D.uid(), name: D.nextName('RD'), refs: e.map((x) => x.E), qs: e.map((x) => x.q) }); p.items = []; A.pm.activeKey = 'items'; A.tree.render(); A.applyHighlights(); A.redraw(); return true; } });
  }
  /** Draws the kept reference dimensions, and the one being picked, over the graphics area. */
  drawRefDims(g) {
    const A = this.app, D = this.doc; if (!D?.isAssembly) return; const sel = new Set(A.selection.filter((r) => r.t === 'rdim').map((r) => r.id)); const hov = A.hover?.t === 'rdim' ? A.hover.id : null;
    const list = (D.refDims || []).filter((d) => !d.hidden).map((d) => ({ m: refDimNow(D, d), color: sel.has(d.uid) ? '#1e6fd9' : hov === d.uid ? '#e07b00' : '#4a4a4a' }));
    const pre = this.rdNow?.(); if (pre) list.push({ m: pre, color: '#e07b00' });
    for (const { m, color } of list) if (m) drawRefDim(g, A.vp, m, color);
  }
  mateMenu(m, e) {
    const A = this.app; if (!A.isSel({ t: 'mate', id: m.uid })) A.selectRef({ t: 'mate', id: m.uid }); const s = A.ctx?.asm?.mates.get(m.uid);
    showMenu([{ label: 'Edit Feature', icon: 'editFeature', action: () => this.openMate(m) }, m.suppressed ? { label: 'Unsuppress', icon: 'unsuppress', action: () => this.setSuppressed(m, false) } : { label: 'Suppress', icon: 'suppress', action: () => this.setSuppressed(m, true) }, '-', { label: 'Rename', action: () => { const n = A.tree.el.querySelector(`.tn[data-id="m${m.uid}"] .nm`); if (n) { n.textContent = m.name; A.tree.rename(m, n); } } }, { label: 'Delete...', icon: 'deleteIcon', kb: 'Delete', action: () => this.deleteItems([{ t: 'mate', id: m.uid }]) }, '-', { label: "What's Wrong?", disabled: !s || s.ok, action: () => alertBox("What's Wrong", `${esc(m.name)}: ${s.message}`, 'error') }], e.clientX, e.clientY);
  }
  graphicsMenu(e, sx, sy) {
    const A = this.app; const f = A.vp.pickFace(sx, sy); const c = f?.body?.compUid != null ? this.doc.comp(f.body.compUid) : null; if (c) return this.compMenu(c, e);
    showMenu([{ label: 'Insert Components', icon: 'asmInsert', action: () => A.run('asmInsert') }, { label: 'Mate', icon: 'asmMate', disabled: !this.doc.components.length, action: () => A.run('asmMate') }, '-', { label: 'Zoom to Fit', icon: 'zoomFit', kb: 'F', action: () => A.vp.zoomToFit(A.fitBox()) }, { label: 'View Orientation...', icon: 'viewOrient', kb: 'Spacebar', action: () => A.orientationDialog() }, '-', { label: 'Mass Properties...', icon: 'massProps', action: () => A.run('massProps') }, { label: 'Measure...', icon: 'measure', action: () => A.run('measure') }], e.clientX, e.clientY);
  }
  contextBar(r, sx, sy) {
    const own = r.t === 'face' ? this.ctx.compOfFace(r.fid)?.comp : r.t === 'comp' ? r.id : null; const c = own != null ? this.doc.comp(own) : null; if (!c) { this.app.closeContextBar(); return; }
    const A = this.app; const bar = document.getElementById('ctxbar'); bar.innerHTML = ''; bar.className = 'ctx-toolbar';
    for (const [ic, t, fn] of [['asmEditComp', 'Edit Part', () => this.editPart(c)], ['open', 'Open Part', () => this.openPart(c)], ['asmMate', 'Mate', () => A.run('asmMate')], ['asmMove', 'Move Component', () => A.run('asmMove')], [c.hidden ? 'eye' : 'hide', c.hidden ? 'Show Component' : 'Hide Component', () => this.setHidden(c, !c.hidden)], ['asmFix', c.fixed ? 'Float' : 'Fix', () => this.setFixed(c, !c.fixed)]]) { const b = document.createElement('span'); b.className = 'hu'; b.innerHTML = icon(ic, 18); attachTip(b, t, ''); b.onmousedown = (e) => { e.preventDefault(); e.stopPropagation(); A.closeContextBar(); fn(); }; bar.appendChild(b); }
    const rect = A.vp.canvas.getBoundingClientRect(); bar.style.left = rect.left + sx + 12 + 'px'; bar.style.top = rect.top + sy - 40 + 'px'; bar.classList.remove('hidden'); clearTimeout(A._cbT); A._cbT = setTimeout(() => A.closeContextBar(), 4000);
  }
  // ---- Open Part: the part in its own window; its changes come back into the assembly
  openPart(c, quiet = false) {
    const A = this.app, D = this.doc; const e = D.parts[c.part]; if (!e) return; if (!D.compOK(c)) { toast(`${e.file?.name || e.name} could not be found: right-click it and choose Locate File... first.`); return; }
    const open = A.docs.list.find((d) => d.asmLink?.asm === D && d.asmLink.key === c.part); if (open) { if (!quiet) delete open.inPlace; A.docs.activate(open); return; }
    const d = new PartDoc(); d.loadJSON({ ...JSON.parse(JSON.stringify({ ...e.json, versions: e.versions || [] })), solids: D.solidsOf(c.part)?.S }); /* its saved solids too: shown at once */ d.name = e.name; d.dirty = false; d.xref = (x) => D.resolveXref(x, new Set([c.part])); /* its references to other parts follow them */ /* with the file's saved versions, so Save keeps its History */
    if (e.file?.token) { d.serverFile = { token: e.file.token, name: e.file.name }; d.fileName = e.file.name; d.fileSig = D.diskSig?.get(c.part); } const h = D.fileHandles?.get(c.part); if (h) { d.fileHandle = h; d.fileName = h.name; }
    A.docs.mark(d); d.asmLink = { asm: D, key: c.part, print: d.savedPrint }; A.docs.add(d); if (quiet) return; A.vp.zoomToFit(A.fitBox());
    const n = D.components.filter((x) => x.part === c.part).length; toast(`Editing ${e.name} from ${D.name}. Your changes show in ${n > 1 ? `all ${n} instances` : 'the assembly'} when you go back to it (Window menu, or close this part).`, 6000);
  }
  // ---- Edit Part: the part edited where it sits, with the rest of the assembly see-through around it
  editPart(c) {
    const A = this.app, D = this.doc; if (!D.parts[c.part]) return; if (!D.compOK(c)) { this.openPart(c); return; } if (c.hidden) { toast(`${D.label(c)} is hidden: show it first.`); return; }
    const ctx = A.ctx; const v = A.vp; const view = { q: v.q.clone(), t: v.target.clone(), h: v.halfH };
    const inv = poseMatrix(c.T).invert(); const context = ctx.bodies.filter((b) => b.compUid !== c.uid && !b.hidden).map((b) => ({ geom: b.dispGeom || b.geom, edges: b.topo.edges.map((e) => (e.closed ? [...e.pts, e.pts[0]] : e.pts)), matrix: inv, topo: b.topo, comp: b.compUid, body: b.bodyIndex })); /* topo: its edges and corners, for the sketch to snap to */
    this.openPart(c, true); const P = A.doc; if (!P.asmLink || P.asmLink.asm !== D) return;
    P.inPlace = { comp: c.uid, label: D.label(c), context }; v.setContext(context); this.showInPlace(P);
    const qc = new THREE.Quaternion(...c.T.q); v.q.copy(qc.clone().invert().multiply(view.q)); v.target.copy(view.t.clone().applyMatrix4(inv)); v.halfH = view.h; v.requestRender?.(); A.viewChanged?.(); A.refreshUI();
    toast(`Editing ${D.label(c)} in ${D.name}. Click the icon in the top-right corner to return to the assembly.`, 5000);
  }
  /** The bar over the graphics area while a part is edited in place, and the see-through assembly around it. Called whenever the active document changes. */
  showInPlace(doc) {
    const A = this.app; let bar = document.getElementById('inplace-bar'); const on = !!doc?.inPlace && A.docs?.linked(doc); A.vp.setContext(on ? doc.inPlace.context : []);
    if (!on) { bar?.remove(); return; }
    bar?.remove(); bar = document.createElement('div'); bar.id = 'inplace-bar'; bar.innerHTML = icon('asmReturn', 34); document.getElementById('viewport').appendChild(bar); /* the corner of the graphics area, as in SOLIDWORKS: one click goes back */
    attachTip(bar, 'Return to Assembly', `Editing ${esc(doc.inPlace.label)} in ${esc(doc.asmLink.asm.name)}. Click to bring the changes into the assembly.`); bar.onclick = () => this.returnToAssembly(doc);
  }
  /** Leave Edit Part: the changes go into the assembly (and, when asked, the part's own file), and the assembly comes back as it was shown. */
  async returnToAssembly(doc = this.app.doc) { const asm = doc.asmLink?.asm; if (!(await this.app.docs.close(doc))) return false; if (asm && this.app.docs.list.includes(asm)) this.app.docs.activate(asm); return true; }
  /** Remember the file a part came from, so Save on the opened part can offer to update it. */
  linkFile(key, L) { const e = key && this.doc.parts[key]; if (!e || !L) return; if (e.json && !e.fileSig) e.fileSig = partSig(e.json); /* as read from its file just now */ if (L.serverFile?.token) e.file = { token: L.serverFile.token, name: L.serverFile.name }; if (L.handle) (this.doc.fileHandles ||= new Map()).set(key, L.handle); }
  // ---- simple edits
  setHidden(c, on) { this.doc.pushUndo(on ? 'Hide Component' : 'Show Component'); c.hidden = on; this.app.rebuild({ keepSel: true }); }
  setFixed(c, on) { this.doc.pushUndo(on ? 'Fix' : 'Float'); c.fixed = on; this.app.rebuild({ keepSel: true }); }
  setSuppressed(m, on) { this.doc.pushUndo(on ? 'Suppress' : 'Unsuppress'); m.suppressed = on; this.app.rebuild({ keepSel: true }); }
  setColor(color) { const ids = this.selectedComps(); const list = ids.length ? ids.map((u) => this.doc.comp(u)) : this.doc.components; this.doc.pushUndo('Appearance'); for (const c of list) c.color = color; this.app.rebuild({ keepSel: true }); }
  showHidden() { const list = this.doc.components.filter((c) => c.hidden); if (!list.length) { toast('No components are hidden.'); return; } this.doc.pushUndo('Show Components'); for (const c of list) c.hidden = false; this.app.rebuild({ keepSel: true }); }
  selectedComps() { const out = new Set(); for (const r of this.app.selection) { if (r.t === 'comp') out.add(r.id); if (r.t === 'face') { const o = this.ctx.compOfFace(r.fid); if (o) out.add(o.comp); } } return [...out]; }
  deleteSelection() { const items = this.app.selection.filter((r) => r.t === 'comp' || r.t === 'mate' || r.t === 'rdim'); if (items.length) this.deleteItems(items); }
  deleteItems(items) {
    const D = this.doc; const comps = items.filter((r) => r.t === 'comp').map((r) => D.comp(r.id)).filter(Boolean); const mates = items.filter((r) => r.t === 'mate').map((r) => D.mate(r.id)).filter(Boolean); const rds = items.filter((r) => r.t === 'rdim').map((r) => D.refDim(r.id)).filter(Boolean);
    const extra = D.mates.filter((m) => !mates.includes(m) && comps.some((c) => mateComps(m).includes(c.uid))); const names = [...comps.map((c) => esc(D.label(c))), ...mates.map((m) => esc(m.name)), ...rds.map((d) => esc(d.name))].join(', ');
    confirmBox('Confirm Delete', `Delete ${names}?${extra.length ? `<br><br>These mates will also be deleted:<br>${extra.map((m) => esc(m.name)).join(', ')}` : ''}`, 'Yes', 'No').then((ok) => { if (!ok) return; D.pushUndo('Delete'); for (const c of comps) D.removeComponent(c.uid); D.mates = D.mates.filter((m) => !mates.includes(m)); D.refDims = (D.refDims || []).filter((d) => !rds.includes(d)); this.app.select([]); this.app.rebuild(); });
  }

  // ================= selection support =================
  refName(r) {
    const D = this.doc; const on = (uid) => esc(D.label(D.comp(uid))).replace(/&lt;/g, '<').replace(/&gt;/g, '>');
    switch (r.t) {
      case 'comp': return on(r.id);
      case 'mate': return D.mate(r.id)?.name || 'Mate';
      case 'face': { const o = this.ctx.compOfFace(r.fid); return o ? `Face<${o.fid % 4096}>@${on(o.comp)}` : 'Face'; }
      case 'edge': { const E = this.ctx.resolveEdge(r); return E ? `Edge<${E.edge.index + 1}>@${on(E.body.compUid)}` : 'Edge'; }
      case 'vertex': { const E = this.entity(r); return E ? `Vertex@${on(E.c)}` : 'Vertex'; }
      case 'point': { const m = /^c(\d+):origin$/.exec(String(r.id)); return m ? `Origin@${on(+m[1])}` : null; }
      default: return null;
    }
  }
  entity(r) { try { return this.doc.entityFrom(this.ctx, r); } catch { return null; } }
  candidates(r) { const out = [r]; if (r.t === 'face') { const o = this.ctx.compOfFace(r.fid); if (o) out.push({ t: 'comp', id: o.comp }); } return out; }
  mark(r, st, mark, faces) {
    if (r.t === 'comp') { for (const b of this.ctx.bodies) if (b.compUid === r.id) for (const id of b.topo.faces.keys()) faces.set(id, st); }
    if (r.t === 'mate') { const m = this.doc.mate(r.id); if (m) for (const E of m.refs) { if (E.kind === 'path') { for (const x of this.doc.pathRefs(this.ctx, E)) mark(x, st); continue; } const x = this.doc.refFrom(this.ctx, E); if (x) mark(x, st); } }
  }
  boxSelect(b, add) {
    const A = this.app; const [x0, y0, x1, y1] = [Math.min(b[0], b[2]), Math.min(b[1], b[3]), Math.max(b[0], b[2]), Math.max(b[1], b[3])]; const crossing = b[2] < b[0]; const sel = add ? A.selection.slice() : [];
    for (const c of this.doc.components) {
      if (c.hidden) continue; const pts = []; for (const body of this.ctx.bodies) { if (body.compUid !== c.uid) continue; const B = bboxOf(body.geom); for (let i = 0; i < 8; i++) pts.push(A.vp.project(new THREE.Vector3(i & 1 ? B.max.x : B.min.x, i & 2 ? B.max.y : B.min.y, i & 4 ? B.max.z : B.min.z))); }
      const inside = pts.filter((s) => s[0] >= x0 && s[0] <= x1 && s[1] >= y0 && s[1] <= y1).length; if (pts.length && (crossing ? inside > 0 : inside === pts.length)) sel.push({ t: 'comp', id: c.uid });
    }
    if (A.pm.open) { for (const r of sel) A.pm.offer(r); A.preview(); } else A.select(sel);
  }

  // ================= showing trial poses without rebaking =================
  showPoses(poses) {
    const D = this.doc; const M = new Map();
    for (const c of D.components) { const T = poses.get(c.uid); if (T && JSON.stringify(T) !== JSON.stringify(c.T)) M.set(c.uid, poseMatrix(T).multiply(poseMatrix(c.T).invert())); }
    this.app.vp.setBodyOffsets((b) => M.get(b.compUid) || null);
  }
  clearPoses() { this.app.vp.setBodyOffsets(() => null); }

  // ================= dragging components =================
  moveMode() { const C = this.app.cmdPM; return C?.kind === 'asmMove' ? this.app.pm.p : null; }
  /** Touch: a finger on a component only drags it while Move/Rotate Component is open; otherwise it rotates the view. */
  touchGrab(sx, sy) { if (!this.moveMode()) return false; const f = this.app.vp.pickFace(sx, sy); return f?.body?.compUid != null; }
  dragStart(sx, sy, e, rotate) {
    const A = this.app; const mm = this.moveMode(); if (A.pm.open && !mm && !rotate) return false; if (A.tool || A.zoomArea) return false;
    const f = A.vp.pickFace(sx, sy); const c = f?.body?.compUid != null ? this.doc.comp(f.body.compUid) : null; if (!c) return false;
    if (A.pm.open && !mm) { toast('Finish or cancel the open command to rotate a component.', 4000); return false; }
    const D = this.doc; const rotating = rotate || mm?.dragMode === 'Rotate'; const name = D.label(c);
    if (c.fixed) { if (mm || rotate) toast(`${name} is fixed, so it cannot ${rotating ? 'rotate' : 'move'}. Open its menu (right-click or long press) and choose Float to free it.`, 6000); return false; }
    const free = rotating ? this.turnFreedom(c.uid) : null;
    if (free && free.rank === 0) { toast(`${name} cannot rotate: its mates leave it no rotation. ${this.ctx.asm?.dof.get(c.uid) ? 'It can still move: drag it with the left button.' : 'Suppress or delete a mate to free it.'}`, 6000); return false; }
    this.drag = { uid: c.uid, x: sx, y: sy, sx, sy, moved: false, rotate: rotating, along: mm?.how === 'Along Assembly XYZ' ? mm.axis : null, poses: new Map(D.components.map((k) => [k.uid, clonePose(k.T)])), ctrl: e.ctrlKey || e.metaKey || e.shiftKey, button: rotate ? 2 : e.button };
    if (free?.rank === 1) this.findHinge(this.drag, free.axis);
    return true;
  }
  /** What the mates leave of this component's rotation; a component with no mates is simply free. */
  turnFreedom(uid) { const D = this.doc; const mated = D.mates.some((m) => !m.suppressed && mateComps(m).includes(uid)); return mated ? rotationFreedom(D.solverComps(), D.mates, this.ctx.asm?.mates, uid) : { rank: 3, axis: null }; }
  /** One way left to turn: a small trial turn gives the hinge line, which need not pass through the part's centre. */
  findHinge(G, axis) {
    const T = G.poses.get(G.uid); const pivot = xfPoint(T, this.doc.partData(this.doc.comp(G.uid).part).center.toArray()); const small = 0.02; const r = this.solveWith(G.poses, G.uid, movePose(T, [0, 0, 0], axis.map((x) => x * small), pivot));
    const h = new THREE.Vector3(...axis); const P = new THREE.Vector3(...pivot); const after = r?.get(G.uid); const dq = after ? qmul(after.q, [-T.q[0], -T.q[1], -T.q[2], T.q[3]]) : null; const turned = dq ? 2 * Math.atan2(h.x * dq[0] + h.y * dq[1] + h.z * dq[2], dq[3]) : 0; // the solver may turn it a little less than asked
    const moved = Math.abs(turned) > small / 10 ? new THREE.Vector3(...xfPoint(after, this.doc.partData(this.doc.comp(G.uid).part).center.toArray())).sub(P).multiplyScalar(1 / turned) : new THREE.Vector3();
    G.hinge = { axis: h, at: P.clone().add(h.clone().cross(moved)) };
    const view = new THREE.Vector3(0, 0, 1).applyQuaternion(this.app.vp.q); G.hinge.facing = h.dot(view); // decided once, so the feel does not change part way through a drag
  }
  /** Angle about the hinge for this cursor step. Facing the viewer, the part turns with the cursor around the hinge; seen from the side, a drag across the axis spins it. */
  hingeAngle(H, x0, y0, x1, y1, up, right) {
    if (Math.abs(H.facing) > 0.35) { const s = this.app.vp.project(H.at); const r0 = Math.hypot(x0 - s[0], y0 - s[1]), r1 = Math.hypot(x1 - s[0], y1 - s[1]); if (Math.min(r0, r1) < 10) return 0; let da = Math.atan2(y1 - s[1], x1 - s[0]) - Math.atan2(y0 - s[1], x0 - s[0]); if (da > Math.PI) da -= 2 * Math.PI; if (da < -Math.PI) da += 2 * Math.PI; return -da * Math.sign(H.facing); } // screen y points down
    return 0.01 * ((x1 - x0) * up.dot(H.axis) + (y1 - y0) * right.dot(H.axis));
  }
  dragMove(sx, sy) {
    const A = this.app; const G = this.drag; if (!G) return; const dx = sx - G.x, dy = sy - G.y; if (!G.moved && Math.hypot(sx - G.sx, sy - G.sy) < 4) return; G.moved = true; const x0 = G.x, y0 = G.y; G.x = sx; G.y = sy;
    const q = A.vp.q; const right = new THREE.Vector3(1, 0, 0).applyQuaternion(q), up = new THREE.Vector3(0, 1, 0).applyQuaternion(q); const T = G.poses.get(G.uid); let next;
    if (G.rotate) {
      if (G.hinge) next = movePose(T, [0, 0, 0], G.hinge.axis.clone().multiplyScalar(this.hingeAngle(G.hinge, x0, y0, sx, sy, up, right)).toArray(), G.hinge.at.toArray());
      else { const k = 0.01; const w = up.clone().multiplyScalar(dx * k).addScaledVector(right, dy * k); const c = this.doc.comp(G.uid); next = movePose(T, [0, 0, 0], w.toArray(), xfPoint(T, this.doc.partData(c.part).center.toArray())); }
    } else {
      const s = A.vp.wpp(); const d = right.clone().multiplyScalar(dx * s).addScaledVector(up, -dy * s);
      if (G.along) { const ax = { X: new THREE.Vector3(1, 0, 0), Y: new THREE.Vector3(0, 1, 0), Z: new THREE.Vector3(0, 0, 1) }[G.along]; const proj = A.vp.project(ax.clone()); const o = A.vp.project(new THREE.Vector3()); const sv = [proj[0] - o[0], proj[1] - o[1]]; const L = Math.hypot(sv[0], sv[1]) || 1; const amount = ((dx * sv[0] + dy * sv[1]) / L) * (1 / (L || 1)); d.copy(ax).multiplyScalar(amount); }
      next = { p: [T.p[0] + d.x, T.p[1] + d.y, T.p[2] + d.z], q: T.q.slice() };
    }
    const r = this.solveWith(G.poses, G.uid, next); if (r) { G.poses = r; this.showPoses(G.poses); this.statusPos(r.get(G.uid)); }
  }
  /** Poses after pushing one component to `next`, or null when the mates refuse. */
  solveWith(poses, uid, next) {
    const trial = new Map(poses); trial.set(uid, next); const D = this.doc; const touching = D.mates.some((m) => !m.suppressed && mateComps(m).includes(uid));
    if (!touching) return trial;
    const comps = D.solverComps().map((c) => ({ ...c, T: trial.get(c.uid) })); const ok = D.mates.filter((m) => this.ctx.asm?.mates.get(m.uid)?.ok !== false);
    const r = solveMates(comps, ok, { only: uid, nudges: 0, maxIter: 16, weights: new Map([[uid, 100]]) }); if (!r.ok) return null; return r.T;
  }
  statusPos(T) { this.app.status(`${fmt(T.p[0])}mm   ${fmt(T.p[1])}mm   ${fmt(T.p[2])}mm`); }
  dragEnd(sx, sy, e) {
    const A = this.app; const G = this.drag; this.drag = null; if (!G) return;
    if (!G.moved) { if (G.button === 0) A.clickPart(sx, sy, G.ctrl, e.detail); else A.contextMenu(e, sx, sy); return; }
    const c = this.doc.comp(G.uid); if (JSON.stringify(G.poses.get(G.uid)) === JSON.stringify(c.T)) { this.clearPoses(); if (G.rotate) toast(G.hinge ? `${this.doc.label(c)} can only turn about its mate axis. Drag across that axis to spin it.` : `${this.doc.label(c)} did not rotate: its mates hold it there.`, 4000); return; } // a limit or a conflict: nothing to undo
    this.commitPoses(G.poses, G.rotate ? 'Rotate Component' : 'Move Component');
  }
  commitPoses(poses, label) { const D = this.doc; D.pushUndo(label); for (const c of D.components) { const T = poses.get(c.uid); if (T) c.T = T; } this.app.rebuild({ keepSel: true }); }

  // ================= Move / Rotate Component PropertyManager =================
  openMove(dragMode = 'Move') {
    const A = this.app; const pre = this.selectedComps().map((id) => ({ t: 'comp', id }));
    const values = { comps: pre, dragMode, how: 'Free Drag', axis: 'X', dx: 0, dy: 0, dz: 0, rhow: 'Free Drag', rx: 0, ry: 0, rz: 0 };
    A.openCmdPM({ kind: 'asmMove', title: dragMode === 'Move' ? 'Move Component' : 'Rotate Component', icon: dragMode === 'Move' ? 'asmMove' : 'asmRotate', values, message: 'Drag a component in the graphics area. Mates limit where it can go.', ok: () => true, cancel: () => {},
      schema: (p) => [
        { title: 'Drag', fields: [{ type: 'radio', key: 'dragMode', options: ['Move', 'Rotate'] }] },
        { title: 'Move', when: (q) => q.dragMode === 'Move', fields: [{ type: 'combo', key: 'how', options: ['Free Drag', 'Along Assembly XYZ', 'Delta XYZ', 'To XYZ Position'] }, { type: 'combo', key: 'axis', label: 'Assembly axis', options: ['X', 'Y', 'Z'], when: (q) => q.how === 'Along Assembly XYZ' }, ...['x', 'y', 'z'].map((k) => ({ type: 'num', key: 'd' + k, label: `${p.how === 'To XYZ Position' ? '' : 'Δ'}${k.toUpperCase()}`, when: (q) => q.how === 'Delta XYZ' || q.how === 'To XYZ Position' })), { type: 'button', label: 'Apply', when: (q) => q.how === 'Delta XYZ' || q.how === 'To XYZ Position', action: (q) => this.applyMove(q) }] },
        { title: 'Rotate', when: (q) => q.dragMode === 'Rotate', fields: [{ type: 'combo', key: 'rhow', options: ['Free Drag', 'By Delta XYZ'] }, ...['x', 'y', 'z'].map((k) => ({ type: 'num', key: 'r' + k, unit: 'deg', label: `Δ${k.toUpperCase()}`, when: (q) => q.rhow === 'By Delta XYZ' })), { type: 'button', label: 'Apply', when: (q) => q.rhow === 'By Delta XYZ', action: (q) => this.applyMove(q) }] },
        { title: 'Components', fields: [{ type: 'sel', key: 'comps', filter: ['comp'], icon: 'part', optional: true, label: 'For Delta XYZ and To XYZ Position' }] },
      ] });
    A.pm.activeKey = 'comps'; A.pm.render();
  }
  applyMove(q) {
    const D = this.doc; const ids = (q.comps || []).map((r) => r.id).filter((id) => { const c = D.comp(id); return c && !c.fixed; }); if (!ids.length) { toast('Select a floating component first.'); return; }
    let poses = new Map(D.components.map((c) => [c.uid, clonePose(c.T)]));
    for (const id of ids) {
      const T = poses.get(id); let next;
      if (q.dragMode === 'Rotate') { const qd = qmul(qmul(qFromRotVec([0, 0, rad(q.rz)]), qFromRotVec([0, rad(q.ry), 0])), qFromRotVec([rad(q.rx), 0, 0])); const pivot = xfPoint(T, D.partData(D.comp(id).part).center.toArray()); const w = qd; const rotated = { p: T.p.slice(), q: qmul(w, T.q) }; const shift = xfPoint(rotated, D.partData(D.comp(id).part).center.toArray()); next = { p: [T.p[0] + pivot[0] - shift[0], T.p[1] + pivot[1] - shift[1], T.p[2] + pivot[2] - shift[2]], q: rotated.q }; }
      else if (q.how === 'To XYZ Position') next = { p: [q.dx, q.dy, q.dz], q: T.q.slice() };
      else next = { p: [T.p[0] + q.dx, T.p[1] + q.dy, T.p[2] + q.dz], q: T.q.slice() };
      const r = this.solveWith(poses, id, next); if (!r) { toast(`The mates do not allow that move of ${D.label(D.comp(id))}.`); continue; } poses = r;
    }
    this.commitPoses(poses, 'Move Component');
  }

  // ================= Insert Components =================
  /** PartDoc JSON from a chosen file. */
  async readPartFile(file) {
    if (/\.(step|stp)$/i.test(file.name)) {
      const { importBodies } = await import('../io/stepexact.js'); const bodies = await importBodies(await file.arrayBuffer(), this.app.exactWorker() && this.app.buildWorker); const d = new PartDoc(); d.name = file.name.replace(/\.(step|stp)$/i, '');
      d.features.push({ uid: d.uid(), type: 'imported', name: d.nextName('Imported'), p: { source: file.name, bodies } });
      return { json: d.toJSON(), name: d.name, source: 'step' };
    }
    if (/\.stl$/i.test(file.name)) { const { stlPart } = await import('./stlimport.js'); const d = await stlPart(file, 'Insert'); return d && { json: d.toJSON(), name: d.name, source: 'stl' }; }
    const j = JSON.parse(await file.text()); if (j.format === '2DCADCAM-assembly') throw new Error('Inserting an assembly as a subassembly is not available yet.'); if (j.format !== '2DCADCAM-part') throw new Error('Not a 2DCAD part file');
    return { json: j, name: file.name.replace(/\.(2dcad|json)$/i, ''), source: '2dcad' };
  }
  /** Read files into the assembly's part library; the last good one becomes the part to place. */
  async addFiles(files, links = []) {
    let last = null;
    for (const [i, file] of files.entries()) {
      try {
        toast(`Reading ${file.name}...`); const P = await this.readPartFile(file); if (!P) continue; /* its window was cancelled */ const key = this.doc.addPart(P.json, P.name, P.source); if (P.source === '2dcad') this.linkFile(key, links[i]);
        if ((await this.app.partsReady?.(this.doc, [key]))?.stopped) { toast(`${P.name}: stopped before it was built. Insert it again to build it.`); continue; } /* Build in Background: built in the worker, not here */ if (!this.doc.partData(key).bodies.length) throw new Error('The part has no solid bodies.'); last = key;
      } catch (e) { console.warn(e); alertBox('Insert Components', `Unable to insert ${esc(file.name)}: ${esc(e.message)}`, 'error'); }
    }
    return last;
  }
  /** This device's Open window. Returns [{ file, link }] (link: what lets the part's own file be read and written again later), or null when cancelled. */
  async pickFiles(multiple = true, exts = ['.2dcad', '.step', '.stp', '.stl']) {
    const types = [{ description: `Parts (${exts.map((x) => '*' + x).join(';')})`, accept: { 'application/octet-stream': exts } }];
    if (await serverFilesReady()) { /* this PC's (or the iPad's, or the Mac's) own Open window: the part stays linked to its file */ let r; try { r = await serverOpen(); } catch (e) { alertBox('Insert Components', esc(e.message), 'error'); return null; } if (r.cancelled) return null; return [{ file: fileOf(r), link: r.token ? { serverFile: { token: r.token, name: r.name } } : null }]; }
    if (typeof window.showOpenFilePicker === 'function' && !embeddedBrowser()) { let hs; /* a browser built into a desktop app shows that window and then refuses the files, so it uses the plain chooser below, which can also take several at once */ try { hs = await window.showOpenFilePicker({ id: '2dcadcam-insert', types, multiple }); } catch (e) { if (e.name !== 'AbortError') alertBox('Insert Components', esc(e.message), 'error'); return null; } try { const files = await Promise.all(hs.map((h) => h.getFile())); return files.map((file, i) => ({ file, link: { handle: hs[i] } })); } catch (e) { alertBox('Insert Components', `The browser would not hand over that file: ${esc(e.message)}`, 'error'); return null; } }
    const inp = document.getElementById('asminput'); inp.value = ''; inp.multiple = multiple;
    return new Promise((res) => { inp.onchange = () => { const list = [...inp.files]; inp.value = ''; res(list.length ? list.map((file) => ({ file, link: null })) : null); }; inp.oncancel = () => res(null); inp.click(); });
  }
  async browse() { const got = await this.pickFiles(true); if (got?.length) this.pickPart(await this.addFiles(got.map((g) => g.file), got.map((g) => g.link))); }

  // ---- New Part: a part made right here, sketched on a plane or flat face, as in SOLIDWORKS
  openNewPart() {
    const A = this.app; const pre = A.selection.find((r) => r.t === 'plane' || (r.t === 'face' && A.ctx.findFace(r.fid)?.face.planar)) || null;
    if (pre) { this.makeNewPart(pre); return; }
    let made = false; const go = (r) => { if (made) return; made = true; setTimeout(() => { if (A.cmdPM?.kind === 'asmNewPart') A.closePM(); this.makeNewPart(r); }); }; /* after the panel has finished taking the pick */
    A.openCmdPM({ kind: 'asmNewPart', title: 'New Part', icon: 'part', values: { on: null }, preview: (p) => { if (p.on) go(p.on); }, cancel: () => {}, /* as soon as a plane or face is picked, the sketch opens on it */
      ok: (p) => { if (!p.on) { toast('Select a plane or a flat face first'); return false; } if (!made) { made = true; setTimeout(() => this.makeNewPart(p.on)); } return true; },
      message: () => 'Select a plane or a flat face of a component. The new part is sketched on it, and stays attached to it.',
      schema: () => [{ title: 'Place the new part on', fields: [{ type: 'sel', key: 'on', single: true, filter: ['planarFace', 'plane'], icon: 'planeTree', label: 'Plane or flat face' }] }] });
  }
  /** Where a plane or flat face is in the assembly, and the component it belongs to (0: the assembly itself). */
  placeOf(ref) {
    const ctx = this.ctx; const V = THREE.Vector3;
    if (ref.t === 'plane') { const P = ctx.planes.get(ref.id); if (!P) return null; const m = /^c(\d+):/.exec(ref.id); return { o: P.frame.o.clone(), x: P.frame.x.clone(), y: P.frame.y.clone(), n: P.frame.n.clone(), owner: m ? +m[1] : 0 }; }
    if (ref.t === 'face') {
      const F = ctx.findFace(ref.fid)?.face; if (!F?.planar) return null; const n = F.normal.clone().normalize(); const o = (F.centroid || F.point).clone(); const d = F.normal.dot(o) - n.dot(F.point || o); o.addScaledVector(n, -d);
      let x = new V(1, 0, 0).addScaledVector(n, -n.x); if (x.lengthSq() < 1e-6) x = new V(0, 1, 0).addScaledVector(n, -n.y); x.normalize(); const y = new V().crossVectors(n, x);
      return { o, x, y, n, owner: ctx.compOfFace(ref.fid)?.comp || 0 };
    }
    return null;
  }
  makeNewPart(ref) {
    const A = this.app, D = this.doc; const at = this.placeOf(ref); if (!at) { toast('Select a plane or a flat face'); return; }
    const taken = new Set([...Object.values(D.parts).map((e) => e.name), ...A.docs.list.map((d) => d.name)]); let n = 1; while (taken.has(`Part${n}`)) n++;
    const P = new PartDoc(); P.name = `Part${n}`;
    D.pushUndo('New Part'); const key = D.addPart(P.toJSON(), P.name); D.parts[key].virtual = true;
    const q = new THREE.Quaternion().setFromRotationMatrix(new THREE.Matrix4().makeBasis(at.x, at.y, at.n));
    const c = D.addComponent(key, { p: at.o.toArray(), q: [q.x, q.y, q.z, q.w] }, at.owner === 0);
    if (at.owner) { const m = D.addMate({ type: 'lock', refs: [{ c: at.owner, kind: 'comp', src: { t: 'comp' } }, { c: c.uid, kind: 'comp', src: { t: 'comp' } }] }); m.name = D.nextName('InPlace'); } // keeps it on that component when it moves
    A.rebuild({ keepSel: false }); A.tree.render();
    this.editPart(c); if (A.doc.asmLink?.key !== key) return;
    A.startSketch({ t: 'plane', id: 'front' });
    toast(`${P.name} is made on the selected ${ref.t === 'face' ? 'face' : 'plane'}. Sketch it, add features, then click the icon in the top-right corner to return to ${D.name}.`, 7000);
  }
  /** Save Part (in External File): a part kept inside the assembly gets a file of its own; the assembly links to it from then on, mates and all. */
  async saveExternal(D, key) {
    const A = this.app; const e = D.parts[key]; if (!e?.json) return;
    const open = A.docs.list.find((d) => d.asmLink?.asm === D && d.asmLink.key === key); if (open) A.docs.syncInto(D);
    const base = String(D.components.find((c) => c.part === key)?.name || e.name).replace(/[\\/:*?"<>|]/g, '_'); /* the name it was given in the assembly tree (renamed there, it keeps that name) */
    const p = new PartDoc(); p.loadJSON(JSON.parse(JSON.stringify({ ...e.json, versions: e.versions || [] }))); p.name = base; const versions = p.withNewVersion();
    let r; try { r = await savePartFileAs(A, base, JSON.stringify({ ...p.toJSON(), versions, solids: D.solidsOf(key)?.S }, null, 1)); } catch (err) { alertBox('Save Part', esc(err.message), 'error'); return; } if (!r) return;
    if (r.serverFile) e.file = { token: r.serverFile.token, name: r.serverFile.name }; else if (r.handle) { e.file = { name: r.handle.name }; (D.fileHandles ||= new Map()).set(key, r.handle); }
    else { toast(`Saved a copy as ${r.name}. This browser cannot link the assembly to a file, so the part stays inside it.`, 6000); return; }
    const name = r.name.replace(/\.2dcad$/i, ''); if (!D.solidsOf(key)) D.solids.delete(key); /* outdated */ if (name !== e.name) { e.name = name; for (const c of D.components) if (c.part === key) c.name = name; } e.json.name = p.name; /* as the file has it, so fileSig fits the file: a part still called Part1 inside made the assembly count as changed at every open (Windows 21g) */
    e.versions = versions; e.fileSig = partSig(e.json); delete e.unsaved; delete e.virtual; D.dirty = true; if (D.solids.has(key)) Object.assign(D.solids.get(key), { file: true, sig: e.fileSig });
    if (open) { open.name = name; open.fileName = r.name; open.serverFile = r.serverFile || null; open.fileHandle = r.handle || null; open.versions = versions; open.dirty = false; A.docs.mark(open); }
    if (A.doc === D) { A.rebuild({ keepSel: true }); A.tree.render(); } A.updateStatus?.(); A.docs.saveSession(); toast(`${name} is saved in ${r.name}, and ${D.name} now uses that file. Save ${D.name} to keep the link.`, 6000);
  }

  // ---- part files: as in SOLIDWORKS the assembly only links to each part's own file. It reads them when it opens and
  // each time it comes back to the front (so a part edited on its own shows here), and Save writes the parts edited here back to them.
  linkOf(D, key) { const e = D.parts[key]; const h = D.fileHandles?.get(key) || null; return { token: e?.file?.token || null, handle: h, name: e?.file?.name || h?.name || null }; }
  /** { json } when read, { gone } when the file is not there (or this device has no way to it), { failed } when it could not be read just now. */
  async readLinked(L) {
    try {
      if (L.token && await serverFilesReady()) { const f = await serverRead(L.token); return { json: JSON.parse(f.text), path: f.path || null, modified: f.modified || null }; }
      if (L.handle) { let ok = (await L.handle.queryPermission?.({ mode: 'readwrite' })) === 'granted'; if (!ok) { try { ok = (await L.handle.requestPermission({ mode: 'readwrite' })) === 'granted'; } catch { ok = false; } } if (!ok) return { failed: 'not allowed' }; return { json: JSON.parse(await (await L.handle.getFile()).text()) }; }
      return { gone: true };
    } catch (e) { return e.gone || e.name === 'NotFoundError' ? { gone: true } : { failed: e.message }; }
  }
  /** Reads every linked part file into the assembly. The first time (the assembly opening) a part that cannot be found asks Locate or Skip. */
  syncFiles(D) {
    if (D._syncing) return D._syncing;
    D._syncing = (async () => {
      const A = this.app; const ask = !D._filesChecked; D._filesChecked = true; let changed = false; const missing = []; const side = {}; /* one answer for all the parts of a copied folder */
      const recent = ask ? await A.docs.recent() : [];
      for (const [key, e] of Object.entries(D.parts)) {
        if (D._closed) return; /* closed while its parts were being read: nothing to ask or show */
        let L = this.linkOf(D, key);
        if (!L.name && ask && e.source !== 'step' && e.source !== 'stl') { // a part put in without a link to its file (an older assembly, or inserted from an open document): its file, found by name among the parts opened on this device
          const open = A.docs.list.find((d) => !d.isAssembly && d.name === e.name && (d.serverFile || d.fileHandle));
          const rec = open ? null : recent.find((r) => r.kind === 'part' && r.name === e.name && (r.serverFile || r.handle));
          const sf = open?.serverFile || rec?.serverFile, h = open?.fileHandle || rec?.handle;
          const own = (sf || h) && (!e.json || await this.readLinked({ token: sf?.token || null, handle: sf ? null : h }).then((r) => r.json?.format === '2DCADCAM-part' && partSig(r.json) === partSig(e.json))); /* only when it holds this very part: another file of its name would be written over by Save */
          if (own) { if (sf) e.file = { token: sf.token, name: sf.name }; else { e.file = { name: h.name }; (D.fileHandles ||= new Map()).set(key, h); } D.dirty = true; L = this.linkOf(D, key); }
          else if (sf || h) globalThis.cad2dLog?.(`${D.name}: part ${e.name}: a file of that name was opened here before, but it holds another part (or could not be read): not linked, the part stays inside the assembly`);
        }
        if (!L.name) continue; /* a part with no file of its own lives inside the assembly */
        if (e.missing && !ask) continue;
        let r = await this.readLinked(L);
        const log = (m) => globalThis.cad2dLog?.(`${D.name}: part ${L.name}: ${m}`); /* each step, so a part asked for can be explained afterwards */
        log(r.json ? 'read through its link' : r.gone ? 'not where its link points' : `not read just now (${r.failed})`);
        if (r.gone && !D.serverFile?.token) log('the assembly is not linked to its own file here, so its folder cannot be searched');
        if (r.gone && await serverFilesReady()) { const f = await this.findMoved(D, key, L, ask, log); if (D._closed) return; if (f) r = f; } // moved, or a link made on another device
        else if (ask && L.token && r.json && r.path && await serverFilesReady()) { const f = await this.findBeside(D, key, L, r, side, log); if (D._closed) return; if (f) { r = f; D.dirty = true; } } // a copied project folder: its own part files, not the first folder's
        if (r.path && e.file?.token) (D._paths ||= new Map()).set(e.file.token, r.path);
        if (D._closed) return;
        if (r.json?.format === '2DCADCAM-part') {
          const fs = partSig(r.json); const mine = e.json ? partSig(e.json) : null;
          if (!e.json || mine === fs) { if (D.loadPartFile(key, r.json)) changed = true; log('the same as the assembly has it'); } // the same, or nothing here yet
          else if (e.fileSig === fs) { e.unsaved = true; D.noteDisk?.(key, fs); log('the file has not changed since the assembly last read it: the assembly keeps its own, newer copy (Reload from Part File takes the file)'); } // the file has not changed since the assembly last saw it: the assembly's is the newer one, and Save writes it to the file
          else if (D._kept?.get(key) === fs) log('both changed: asked before, the assembly keeps its own');
          else if (e.fileSig && !e.unsaved) { if (D.loadPartFile(key, r.json)) changed = true; log('the file is newer: taken'); } // only the file changed (the part edited on its own): the assembly takes it
          else if (await this.askNewer(D, key, L.name) === 'file') { if (D.loadPartFile(key, r.json)) changed = true; log('both changed: Use Part File chosen'); } // both differ and it cannot tell which is newer: never thrown away without asking
          else { e.unsaved = true; (D._kept ||= new Map()).set(key, fs); D.noteDisk?.(key, e.fileSig || 'unknown'); /* the file was not taken: Save asks before it writes over it */ D.dirty = true; changed = true; log("both changed: Keep Assembly's chosen"); }
        }
        else if (r.json || r.gone || !e.json) { if (ask) missing.push(key); else if (!e.json && !e.missing) { e.missing = true; changed = true; } }
        /* otherwise it could not be read just now (a cloud file not on this device yet): the copy read last time stands in */
      }
      const todo = new Set(missing); let skipAll = false; /* asked one by one; a folder chosen or several files picked can settle the rest at once */
      for (const key of missing) {
        if (D._closed) return; if (!todo.has(key)) continue; changed = true; const e = D.parts[key];
        if (skipAll) { e.missing = true; todo.delete(key); continue; }
        const v = await this.askMissing(D, key, todo.size - 1, [...todo]); todo.delete(key);
        if (v === 'skipall') skipAll = true;
        else if (v === 'folder') { for (const k of [...todo]) if (await this.findNear(D, k)) todo.delete(k); }
        else if (v === 'many') { for (const k of this._found || []) todo.delete(k); }
      }
      if (changed && A.doc === D) { A.rebuild({ keepSel: true }); A.tree.render(); A.docs?.saveSession(); }
    })().finally(() => { D._syncing = null; });
    return D._syncing;
  }
  /** Reload from Part File: the part as its own file has it now replaces the assembly's copy, in every component that uses that file. */
  async reloadPart(D, key) {
    const A = this.app; const e = D.parts[key]; const L = this.linkOf(D, key); if (!e || !L.name) return; const fn = String(L.name).toLowerCase();
    const keys = Object.keys(D.parts).filter((k) => String(this.linkOf(D, k).name || '').toLowerCase() === fn);
    const log = (m) => globalThis.cad2dLog?.(`${D.name}: reload ${L.name}: ${m}`);
    const own = A.docs.list.find((d) => d !== D && !d.isAssembly && d.dirty && String(d.fileName || d.serverFile?.name || d.fileHandle?.name || '').toLowerCase() === fn);
    if (own) { toast(`${own.name} is open with changes that are not saved: save it first, then reload.`, 5000); log('the part is open with unsaved changes'); return; }
    if (keys.some((k) => D.parts[k].unsaved)) {
      const v = await dialog({ title: 'Reload from Part File', icon: 'asmInsert', width: 460, body: `<div style="display:flex;gap:10px">${icon('warning', 28)}<div><b>${esc(D.name)}</b> has its own copy of <b>${esc(e.name)}</b> that differs from <b>${esc(L.name)}</b> (changed inside the assembly, or kept when it asked). Reloading replaces that copy with the part as the file has it now.</div></div>`, buttons: [{ label: 'Reload', value: 'yes' }, { label: 'Cancel', def: true, value: 'no' }] });
      if (v !== 'yes') return;
    }
    let r = await this.readLinked(L);
    if (r.gone && D.serverFile?.token && await serverFilesReady()) { const f = await this.findMoved(D, key, L, true, log); if (f) { r = f; for (const k of keys) { D.parts[k].file = { ...e.file }; D.fileHandles?.delete(k); } } }
    if (!r.json) { log(r.gone ? 'not where its link points' : `not read (${r.failed})`); alertBox('Reload from Part File', r.gone ? `${esc(L.name)} could not be found where the assembly links to it. Use Locate File... to point the assembly at it.` : `${esc(L.name)} could not be read just now (${esc(r.failed || '')}). Try again in a moment.`, 'error'); return; }
    if (r.json.format !== '2DCADCAM-part') { alertBox('Reload from Part File', `${esc(L.name)} is not a 2DCAD part file.`, 'error'); return; }
    log(`linked file ${r.path || L.token || '?'} saved ${r.modified || '?'}`);
    /* another file of the same name, open here or opened lately (another folder): when it differs, the person picks which one the assembly uses */
    const other = await this.sameNamed(D, L, fn, partSig(r.json), r.path);
    if (other) {
      const when = (t) => (t ? new Date(t).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }) : 'unknown time'); const newer = other.modified && r.modified ? other.modified > r.modified : true;
      log(`another ${L.name}: ${other.path || other.token} saved ${other.modified || '?'}`);
      const v = await dialog({ title: 'Reload from Part File', icon: 'asmInsert', width: 520, body: `<div style="display:flex;gap:10px">${icon('warning', 28)}<div>${other.recent ? `<b>${esc(L.name)}</b> is not the same as the last copy you had open.` : `There is more than one file named <b>${esc(L.name)}</b>, with different contents.`}<br><br><b>${esc(D.name)}</b> is linked to the one saved <b>${esc(when(r.modified))}</b>${this.placeName(r.path) ? ` <span style="opacity:.7">(${esc(this.placeName(r.path))})</span>` : ''}.<br>${other.recent ? `The copy 2DCAD kept when you last had ${esc(e.name)} open, <b>${esc(when(other.modified))}</b>, is different${newer ? ' and newer' : ''}.<br><br>Use that copy? Saving ${esc(D.name)} then writes it into ${esc(L.name)}.` : `Another one, ${newer ? 'the newest' : 'older'}, was saved <b>${esc(when(other.modified))}</b>${this.placeName(other.path) ? ` <span style="opacity:.7">(${esc(this.placeName(other.path))})</span>` : ''}.<br><br>Use that one? The assembly then links to it.`}</div></div>`, buttons: [{ label: other.recent ? 'Use That Copy' : 'Use That File', def: newer, value: 'other' }, { label: 'Keep the Linked One', def: !newer, value: 'linked' }] });
      if (v === 'other' && other.recent) { const linkedSig = partSig(r.json); for (const k of keys) { D.loadPartFile(k, other.json); D.parts[k].unsaved = true; D.parts[k].fileSig = linkedSig; } D.dirty = true; log('the recent copy taken: saving the assembly writes it to the part file'); if (A.doc === D) { A.rebuild({ keepSel: true }); A.tree.render(); } A.docs.saveSession(); A.updateStatus?.(); toast(`${e.name} now has your last opened copy. Save ${D.name} to write it into ${L.name}.`, 6000); return; }
      if (v === 'other') { r = other; for (const k of keys) { D.parts[k].file = { token: other.token, name: other.name || L.name }; D.fileHandles?.delete(k); } await this.noteDevLink(D, L.name, other.token); D.dirty = true; log('the assembly now links to that file'); }
      else if (v !== 'linked') return;
    }
    let changed = false; for (const k of keys) if (D.loadPartFile(k, r.json)) changed = true;
    log(changed ? `taken into ${keys.length} part entr${keys.length === 1 ? 'y' : 'ies'}` : 'already the same as the assembly has it');
    D.dirty = D.dirty || changed; if (A.doc === D) { A.rebuild({ keepSel: true }); A.tree.render(); } A.docs.saveSession(); A.updateStatus?.();
    toast(changed ? `${e.name} reloaded from ${L.name}. Save ${D.name} to keep it.` : `${D.name} already uses ${e.name} as ${L.name} has it. If your changes are not showing, they were saved to another file: open that file and save it over ${L.name}.`, 6000);
  }
  /** A file with the same name as a part's linked file (open here, among the recent documents, or any file this app has a link to), whose part differs from the linked one: { token, name, path, modified, json }, the newest if several. */
  async sameNamed(D, L, fn, sig, linkedPath = null) {
    if (!(await serverFilesReady())) return null; const A = this.app; const tokens = new Map();
    for (const d of A.docs.list) if (!d.isAssembly && d.serverFile?.token && String(d.serverFile.name || '').toLowerCase() === fn) tokens.set(d.serverFile.token, d.serverFile.name);
    for (const r of await A.docs.recent()) if (r.kind === 'part' && r.serverFile?.token && String(r.serverFile.name || '').toLowerCase() === fn) tokens.set(r.serverFile.token, r.serverFile.name);
    try { for (const t of (await serverSameName(L.name)).tokens || []) if (!tokens.has(t)) tokens.set(t, L.name); } catch { /* an older app without the list */ }
    tokens.delete(L.token); let best = null; const seen = new Set(linkedPath ? [linkedPath] : []); const log = (m) => globalThis.cad2dLog?.(`${D.name}: reload ${L.name}: ${m}`);
    const take = (c) => { if (!best || (c.modified || '') > (best.modified || '')) best = c; };
    for (const [token, name] of tokens) {
      try { const f = await serverRead(token); if (f.path && seen.has(f.path)) { log(`link ${token.slice(0, 8)}: the same file`); continue; } if (f.path) seen.add(f.path); const j = JSON.parse(f.text); const same = j.format === '2DCADCAM-part' && partSig(j) === sig; log(`link ${token.slice(0, 8)}: ${f.path || '?'} saved ${f.modified || '?'}, ${j.format !== '2DCADCAM-part' ? 'not a part' : same ? 'same contents' : 'different contents'}`); if (j.format !== '2DCADCAM-part' || same) continue; take({ token, name: f.name || name, path: f.path || null, modified: f.modified || null, json: j }); } catch (e) { log(`link ${token.slice(0, 8)}: not read (${e.message})`); }
    }
    /* the copy this app kept of the part when it was last open (the Welcome window's recent list): it can hold work whose file the app can no longer reach */
    const base = fn.replace(/\.2dcad$/, '');
    for (const r of await A.docs.recent()) {
      if (r.kind !== 'part' || !r.json || !(String(r.serverFile?.name || '').toLowerCase() === fn || String(r.fileName || '').toLowerCase() === fn || String(r.name).toLowerCase() === base)) continue;
      const same = partSig(r.json) === sig; log(`recent copy ${r.name} from ${new Date(r.time).toISOString()}: ${same ? 'same contents' : 'different contents'}`);
      if (!same) take({ token: null, recent: true, name: r.fileName || `${r.name}.2dcad`, path: null, modified: new Date(r.time).toISOString(), json: r.json });
    }
    return best;
  }
  /** The folder a file is in, as a short name (cloud folders on the iPad have long ids: the last readable part). */
  placeName(path) { if (!path || /File Provider Storage/.test(path)) return ''; /* the iPad's cloud folders are named by file ids, which tell the person nothing */ const parts = String(path).split(/[\\/]/).filter(Boolean); parts.pop(); return parts.slice(-1)[0] || ''; }
  /** The part file and the assembly's copy of the part differ and either could be the newer one (an assembly saved before parts were linked, or both edited). */
  async askNewer(D, key, file) {
    const e = D.parts[key];
    const v = await dialog({ closeWhen: this.whenClosed(D), title: D.name, icon: 'asmInsert', width: 490, body: `<div style="display:flex;gap:10px">${icon('warning', 28)}<div><b>${esc(e.name)}</b> in <b>${esc(D.name)}</b> is different from its part file <b>${esc(file)}</b>.<br><br><b>Keep Assembly's</b> keeps the part as this assembly has it. ${esc(file)} is left alone: Save asks before it writes to it.<br><b>Use Part File</b> takes the part as ${esc(file)} has it.</div></div>`, buttons: [{ label: "Keep Assembly's", def: true, value: 'asm' }, { label: 'Use Part File', value: 'file' }] });
    return v === 'file' ? 'file' : 'asm';
  }
  /** Where each part file of an assembly is on this device (links are this device's own: another device saving the assembly replaces them in the file). */
  devKey(D, name, place = null) { return `${(place || D.fileName || D.name || '').normalize('NFC').toLowerCase()}|${String(name).toLowerCase()}`; }
  /** Where the assembly's own file is (its whole path), or null when not known: two assemblies of one file name in different folders each have their own parts. */
  async placeOf(D) { const t = D.serverFile?.token; if (!t) return null; if (D._place?.t !== t) { const p = await serverRead(t).then((r) => r.path || null, () => null); if (!p) return null; D._place = { t, p }; } return D._place.p; }
  /** Is `j` (a part file found by its name) the part the assembly last used? It is when it holds the same, or when its own saved history does (the same part, changed since). A file of the same name alone proves nothing: Save would write the assembly's changes into it. */
  isPart(e, j) { if (j?.format !== '2DCADCAM-part') return false; const sig = partSig(j); return sig === e.fileSig || (!!e.json && sig === partSig(e.json)) || (!!e.fileSig && (j.versions || []).some((v) => v?.json && partSig(v.json) === e.fileSig)); }
  /** A linked part that is not where its link points: looked for where this device found it last time, then by name in the assembly's folder and below. The same part is taken; a different one only when the person says so (`ask`). Returns { json, path } with the link set, or null. */
  async findMoved(D, key, L, ask, log = () => {}) {
    const e = D.parts[key]; const place = await this.placeOf(D); const links = this.devLinks(); let other = null;
    const take = (f, how, rel) => this.takeFile(D, key, L, f, how, log, rel); const read = (t) => this.readFile(t); const rel = e.file?.rel;
    if (rel && D.serverFile?.token) { const f = await this.readAt(D, L.name, rel); if (f && this.isPart(e, f.json)) return take(f, 'found where it was saved, from the assembly', rel); if (f) other = f; }
    const mine = place && links[this.devKey(D, L.name, place)]; if (mine && mine !== L.token) { const f = await read(mine); if (f && this.isPart(e, f.json)) return take(f, 'found where this device had it last time'); if (f) other = f; }
    if (D.serverFile?.token) try { const n = await serverNear(D.serverFile.token, L.name); const f = { token: n.token, name: n.name, json: JSON.parse(n.text) }; if (f.token && this.isPart(e, f.json)) return take(f, 'found in the assembly\'s folder'); if (f.token) other = f; } catch (err) { log(`not found by name: ${err.message}`); if (/did not let/.test(err.message)) D._denied = err.message; }
    const old = links[this.devKey(D, L.name)]; if (old && old !== L.token && old !== mine) { const f = await read(old); if (f && this.isPart(e, f.json)) return take(f, 'found where this device had it last time'); } /* kept by the assembly's name only (no folder): it can be another assembly's, so a different part there is never offered */
    if (!other || other.json?.format !== '2DCADCAM-part') return null; if (!other.path) other.path = (await read(other.token))?.path || null; log(`another ${L.name} is at ${other.path || '?'}: ${ask ? 'asking' : 'not taken'}`); if (!ask || D._closed) return null;
    const v = await dialog({ closeWhen: this.whenClosed(D), title: D.name, icon: 'asmInsert', width: 500, body: `<div style="display:flex;gap:10px">${icon('warning', 28)}<div><b>${esc(L.name)}</b> is not where <b>${esc(D.name)}</b> last had it. A file of that name was found, but it is <b>not the same</b> as the part the assembly used: it can be another part, or a newer one.${this.placeName(other.path) ? `<br><br><span style="word-break:break-all">${esc(other.path)}</span>` : ''}<br><br><b>Use This File</b> links the assembly to it: changes made in the assembly are then saved into it.</div></div>`, buttons: [{ label: 'Do Not Use It', def: true, value: 'no' }, { label: 'Use This File', value: 'yes' }] });
    return v === 'yes' && !D._closed ? take(other, 'another part, chosen by the person') : null;
  }
  devLinks() { try { return JSON.parse(localStorage.getItem('2dcadcam.partLinks') || '{}'); } catch { return {}; } }
  /** A part file read through a link: { token, name, path, modified, json } or null. */
  async readFile(t) { try { const r = await serverRead(t); return { token: t, name: r.name, path: r.path || null, modified: r.modified || null, json: JSON.parse(r.text) }; } catch { return null; } }
  /** The part file exactly at `rel` from the assembly's folder, or null. (An older app without `rel` looks by name: its answer is used only when it is that place.) */
  async readAt(D, name, rel) { let n; try { n = await serverNear(D.serverFile.token, name, rel); } catch { return null; } const f = n.token && await this.readFile(n.token); if (!f) return null; const place = await this.placeOf(D); return (await nativeFolderSaves()) || (place && samePath(f.path, joinRel(place, rel))) ? f : null; }
  async takeFile(D, key, L, f, how, log = () => {}, rel = null) { D.parts[key].file = { token: f.token, name: f.name || L.name, ...(rel ? { rel } : {}) }; D.fileHandles?.delete(key); await this.noteDevLink(D, L.name, f.token); log(`${how}${f.path ? `: ${f.path}` : ''}`); return { json: f.json, path: f.path || null, modified: f.modified || null }; }
  /** A project folder copied on the same computer: the copied assembly still links to the first folder's part files, and Save would write into them. Its own part is the one at the same place from the assembly (`rel`, kept at each Save). An assembly from before that asks once, when the same part is also below its folder. Returns { json, path } with the link changed, or null: the link is right. */
  async findBeside(D, key, L, r, side, log) {
    const e = D.parts[key], rel = e.file?.rel; if (rel === '') return null; /* on another disk: only its link */ const place = await this.placeOf(D); if (!place) return null; const app = await nativeFolderSaves();
    if (rel) {
      if (samePath(r.path, joinRel(place, rel))) return null; const f = await this.readAt(D, L.name, rel); if (!f || samePath(f.path, r.path)) return null;
      if (this.isPart(e, f.json)) return this.takeFile(D, key, L, f, 'the assembly is in another folder than where it was saved: the part beside it is used', log, rel);
      if (app) return null; return await this.askBeside(D, L, r.path, f.path, false) === 'beside' ? this.takeFile(D, key, L, f, 'the part beside the assembly, chosen by the person', log, rel) : null;
    }
    if (app || inFolder(r.path, place)) return null; let n; try { n = await serverNear(D.serverFile.token, L.name); } catch { return null; }
    const f = n.token && await this.readFile(n.token); if (!f || samePath(f.path, r.path) || !this.isPart(e, f.json)) return null;
    side.v ||= await this.askBeside(D, L, r.path, f.path, true) || 'linked'; if (D._closed) return null; D.dirty = true; /* saving keeps the answer */
    return side.v === 'beside' ? this.takeFile(D, key, L, f, 'the part beside the assembly, chosen by the person', log) : null;
  }
  askBeside(D, L, linked, beside, same) {
    const at = (p) => `<span style="word-break:break-all">${esc(p || '?')}</span>`;
    return dialog({ closeWhen: this.whenClosed(D), title: D.name, icon: 'asmInsert', width: 520, body: `<div style="display:flex;gap:10px">${icon('warning', 28)}<div><b>${esc(D.name)}</b> uses <b>${esc(L.name)}</b> from another folder:<br>${at(linked)}<br><br>${same ? 'The same part is also with the assembly:' : 'A file of that name is also with the assembly, but it is <b>not the same</b>:'}<br>${at(beside)}<br><br>If this folder is a copy, use the parts in it. Otherwise changes made here are saved into the other folder.${same ? ' The answer is used for all parts found this way.' : ''}</div></div>`, buttons: [{ label: 'Use Parts in This Folder', def: true, value: 'beside' }, { label: 'Keep the Other Folder', value: 'linked' }] });
  }
  /** At Save: where each linked part is, from the assembly's own file (`token`), written into its text and kept. The iPad's paths say nothing to other devices: there the places stay as they are. */
  async placeParts(D, token, text) {
    if (await nativeFolderSaves()) return text; const place = (await this.readFile(token).catch(() => null))?.path || await serverRead(token).then((r) => r.path || null, () => null); if (!place) return text; const j = JSON.parse(text); let changed = false;
    for (const [k, e] of Object.entries(D.parts)) {
      const t = e.file?.token; if (!t || !j.parts?.[k]?.file) continue; let p = D._paths?.get(t); if (!p) { p = await serverRead(t).then((r) => r.path || null, () => null); if (p) (D._paths ||= new Map()).set(t, p); }
      const rel = p ? relPath(place, p) : e.file.rel; if (rel == null) continue; e.file.rel = rel; if (j.parts[k].file.rel !== rel) { j.parts[k].file.rel = rel; changed = true; }
    }
    if (!changed) return text; D._builtSig = partSig(j); return JSON.stringify(j, null, 1);
  }
  async noteDevLink(D, name, token) { if (!token || !name) return; const place = await this.placeOf(D), app = await nativeFolderSaves(); try { const m = this.devLinks(); if (place) m[this.devKey(D, name, place)] = token; if (!place || app) /* the iPad's paths can change when the app is installed again */ m[this.devKey(D, name)] = token; localStorage.setItem('2dcadcam.partLinks', JSON.stringify(m)); } catch { /* storage full or blocked */ } }
  /** Locate Files (iPad): several part files picked at once, matched to the missing parts by file name. Returns the keys found. */
  async locateMany(D, keys) {
    let r; try { r = await nativeOpenMany(D.serverFile?.token); } catch (e) { alertBox('Locate Files', esc(e.message), 'error'); return []; } if (r.cancelled) return [];
    const found = [];
    for (const f of r.files || []) {
      let j; try { j = JSON.parse(f.text); } catch { continue; } if (j.format !== '2DCADCAM-part') continue; const fn = String(f.name).toLowerCase();
      const key = keys.find((k) => { const L = this.linkOf(D, k); return String(L.name || `${D.parts[k].name}.2dcad`).toLowerCase() === fn; }) || keys.find((k) => `${D.parts[k].name}.2dcad`.toLowerCase() === fn);
      if (!key) continue; const e = D.parts[key]; if (f.token) { e.file = { token: f.token, name: f.name }; await this.noteDevLink(D, f.name, f.token); } delete e.missing; D.loadPartFile(key, j); found.push(key);
    }
    return found;
  }
  /** The part by name in the assembly's own folder; true when found (the link now points there). */
  async findNear(D, key) {
    const e = D.parts[key]; const L = this.linkOf(D, key); if (!L.name || !D.serverFile?.token || !(await serverFilesReady())) return false;
    const f = await this.findMoved(D, key, L, true, (m) => globalThis.cad2dLog?.(`${D.name}: part ${L.name}: ${m}`)); if (!f) return false; delete e.missing; D.loadPartFile(key, f.json); return true;
  }
  /** Settles when the document is closed (documents.js close): a question about it goes with it. */
  whenClosed(D) { return new Promise((res) => { if (D._closed) res(); else (D._onClosed ||= []).push(res); }); }
  async askMissing(D, key, more, pending = [key]) {
    const e = D.parts[key]; const name = this.linkOf(D, key).name || e.name; const iPad = await nativeFolderSaves();
    const v = await dialog({ closeWhen: this.whenClosed(D), title: D.name, icon: 'asmInsert', width: 470, body: `<div style="display:flex;gap:10px">${icon('warning', 28)}<div><b>${esc(name)}</b>, used in <b>${esc(D.name)}</b>, could not be found. It may have been moved, renamed or deleted, or it is not on this device.<br><br>${iPad ? 'Tap <b>Locate Files</b> and select every part file the assembly needs (several at once): the iPad remembers them for next time.' : 'Click <b>Locate</b> to find it.'}${D._denied ? `<br><br><b>macOS kept 2DCAD out of the assembly's folder</b>, so its parts could not be found by name. In System Settings &gt; Privacy &amp; Security &gt; Files &amp; Folders (or Full Disk Access), allow 2DCAD, then open the assembly again.` : ''} Or <b>Skip</b> to open the assembly without it: it shows grey in the tree, and you can locate it later from its right-click menu.</div></div>`, buttons: [...(iPad ? [{ label: 'Locate Files...', def: true, value: 'many' }, ...(D.serverFile?.token ? [{ label: 'Choose Folder...', value: 'folder' }] : [])] : [{ label: 'Locate...', def: true, value: 'locate' }]), { label: 'Skip', value: 'skip' }, ...(more > 0 ? [{ label: 'Skip All', value: 'skipall' }] : [])] });
    if (v === 'folder') { /* the iPad lets the app into a folder only once it is chosen: the assembly's folder (or one above it), once; its parts are then found by name, now and next time */ toast('Choose the folder that holds the assembly and its parts, then tap Open', 4000); let f = null; try { f = await nativePickFolder(D.serverFile.token); } catch { f = null; } if (f && !f.cancelled && await this.findNear(D, key)) return 'folder'; if (f && !f.cancelled) toast(`${name} is not in that folder`); return this.askMissing(D, key, more, pending); }
    if (v === 'many') { /* Google Drive on the iPad lets files be picked but not folders: all the missing part files at once */ toast('Select all the part files the assembly needs, then tap Open', 4000); const found = await this.locateMany(D, pending); this._found = found; if (found.includes(key)) return 'many'; if (found.length) toast(`${name} was not among the files picked`); return this.askMissing(D, key, more, pending.filter((k) => !found.includes(k))); }
    if (v === 'locate' && await this.locate(D, key, true)) return 'ok';
    if (D._closed) return 'closed'; e.missing = true; return v === 'skipall' ? 'skipall' : 'skip';
  }
  /** Locate File: the person finds the part's file; the assembly links to it from now on. */
  async locate(D, key, quiet = false) {
    const e = D.parts[key]; if (!e) return false; const got = await this.pickFiles(false, ['.2dcad']); const g = got?.[0]; if (!g) return false;
    let j; try { j = JSON.parse(await g.file.text()); if (j.format !== '2DCADCAM-part') throw new Error('Not a 2DCAD part file'); } catch (err) { alertBox('Locate File', `Unable to use ${esc(g.file.name)}: ${esc(err.message)}`, 'error'); return false; }
    D.fileHandles?.delete(key);
    if (g.link?.serverFile) { e.file = { token: g.link.serverFile.token, name: g.link.serverFile.name }; await this.noteDevLink(D, g.link.serverFile.name, g.link.serverFile.token); }
    else if (g.link?.handle) { e.file = { name: g.link.handle.name }; (D.fileHandles ||= new Map()).set(key, g.link.handle); }
    else delete e.file; /* this browser cannot link to a file: the part is kept inside the assembly instead */
    delete e.unsaved; D.loadPartFile(key, j); D.dirty = true;
    if (!quiet && this.app.doc === D) { this.app.rebuild({ keepSel: true }); this.app.tree.render(); } toast(`${e.name} now comes from ${g.file.name}`); return true;
  }
  /** Assembly Save: each part edited here goes into its own file first (with a new saved version, as Save on the part does). One that cannot be written stays inside the assembly file until it can. */
  async writeParts(D) {
    const A = this.app; const failed = [];
    for (const [key, e] of Object.entries(D.parts)) {
      if (!e.unsaved || !e.json) continue; const L = this.linkOf(D, key); if (!L.name) continue;
      try {
        if (L.token && await serverFilesReady() && await fileChanged(L.token, D.diskSig?.get(key))) { /* written by something else since the assembly read it */
          const v = await dialog({ title: 'Save', icon: 'save', width: 470, body: `<div style="display:flex;gap:10px">${icon('warning', 28)}<div><b>${esc(L.name)}</b> was changed after <b>${esc(D.name)}</b> read it: in another window or on another device.<br><br><b>Save Over It</b> replaces those changes with the part as the assembly has it. <b>Keep in Assembly</b> leaves the file as it is and keeps the assembly's part inside the assembly file.</div></div>`, buttons: [{ label: 'Keep in Assembly', def: true, value: 'keep' }, { label: 'Save Over It', value: 'over' }] });
          if (v !== 'over') { globalThis.cad2dLog?.(`${D.name}: save: part ${L.name} was changed by something else: kept in the assembly`); continue; }
        }
        const p = new PartDoc(); p.loadJSON(JSON.parse(JSON.stringify({ ...e.json, versions: e.versions || [] }))); const versions = p.withNewVersion(); const text = JSON.stringify({ ...p.toJSON(), versions, solids: D.solidsOf(key)?.S /* used only while they fit its features */ }, null, 1);
        if (L.token && await serverFilesReady()) await serverSave(L.token, text);
        else if (L.handle) { const w = await L.handle.createWritable(); await w.write(new Blob([text], { type: 'application/octet-stream' })); await w.close(); }
        else throw new Error('this device has no way to that file');
        e.versions = versions; e.fileSig = partSig(e.json); const sig = partSig(JSON.parse(text)); D.noteDisk?.(key, sig); delete e.unsaved; if (D.solidsOf(key)) D.solids.get(key).file = true;
        globalThis.cad2dLog?.(`${D.name}: save: part ${L.name} written to its file`);
        for (const d of A.docs?.list || []) if (d.asmLink?.asm === D && d.asmLink.key === key) { d.versions = versions; d.dirty = false; d.fileSig = sig; A.docs.mark(d); }
        if (L.token) await A.docs?.fileWritten?.({ token: L.token, name: L.name });
      } catch (err) { failed.push(`${L.name}: ${err.message}`); globalThis.cad2dLog?.(`${D.name}: save: part ${L.name} NOT written: ${err.message}`); }
    }
    if (failed.length) alertBox('Save', `These part files could not be updated, so their changes are kept inside ${esc(D.name)} until the next Save:<br><br>${failed.map(esc).join('<br>')}`, 'error');
  }
  openInsert(begin = false) {
    const A = this.app; const D = this.doc; const parts = () => Object.values(D.parts);
    A.openCmdPM({ kind: 'asmInsert', title: begin ? 'Begin Assembly' : 'Insert Component', icon: 'asmInsert', pin: true, values: { part: null }, preview: () => {}, cancel: () => this.clearGhost(), ok: (p) => { if (p.part) this.place(p.part, null); this.clearGhost(); return true; },
      message: (p) => (p.part ? (D.components.length ? 'Click in the graphics area to place the component, or OK to place it beside the others.' : 'Click OK to place the first component at the assembly origin, where it will be fixed.') : 'Select a part to insert from the list, or click Browse.'),
      schema: () => [{ title: 'Part/Assembly to Insert', fields: [
        { type: 'info', text: 'Open documents:' },
        { type: 'list', items: () => [...parts().map((e) => ({ label: esc(e.name), glyph: icon('part', 16), sel: A.pm.p.part === e.key, onClick: () => this.pickPart(e.key) })), ...A.docs.insertable.filter((s) => !parts().some((e) => e.name === s.name)).map((s) => ({ label: esc(s.name), glyph: icon('part', 16), onClick: () => { const key = D.addPart(s.json, s.name); this.linkFile(key, s); this.pickPart(key); } }))] },
        { type: 'button', label: 'Browse...', action: () => this.browse() } ] }] });
    if (!begin || !A.docs.insertable.length) this.browse(); // as in SOLIDWORKS: the Open window comes straight up with the command (a new assembly with parts already open lists them instead); cancel it to pick from the open documents
  }
  async pickPart(key) {
    const A = this.app; if (!key || A.cmdPM?.kind !== 'asmInsert') return; A.pm.p.part = key;
    if (A.partsReady && A._partsToBuild?.(this.doc, [key]).length) { const D = this.doc; toast(`Building ${D.parts[key]?.name || 'the part'} in the background...`); const r = await A.partsReady(D, [key]); if (r?.stopped || this.doc !== D || A.cmdPM?.kind !== 'asmInsert' || A.pm.p.part !== key) return; } /* Build in Background: the window stays usable meanwhile */
    const d = this.doc.partData(key); this.clearGhost(); this.ghost = { key, center: d.center.clone() };
    A.vp.setPreview(d.bodies.map((b) => ({ geom: b.geom, kind: 'ghost', disp: b.disp, lines: (b.lines ||= edgeLines(b.topo)) }))); /* the part's own shaded copy and edges (made in the build worker with Build in Background): making them again here froze the window about 1 s on an intake manifold (Windows 17a) */ A.vp.groups.preview.visible = this.doc.components.length > 0 && !this.ghost.placed; A.vp.groups.preview.position.set(0, 0, 0); A.pm.render();
    A.pm.cfg.onPartClick = (sx, sy) => { if (!this.doc.components.length) return true; const at = A.vp.screenToWorldPlane(sx, sy).sub(d.center); this.place(key, Number.isFinite(at.x + at.y + at.z) ? at : null); if (!A.pm.cfg?.keep) A.pmCancel(); return true; };
    A.updateConfirmCorner();
  }
  hoverMove(sx, sy) { const G = this.ghost; if (!G || !this.doc.components.length) return false; const vp = this.app.vp; const at = vp.screenToWorldPlane(sx, sy).sub(G.center); if (!Number.isFinite(at.x + at.y + at.z)) return false; vp.groups.preview.visible = true; vp.groups.preview.position.copy(at); vp.requestRender(); return true; }
  clearGhost() { const vp = this.app.vp; this.ghost = null; vp.setPreview([]); vp.groups.preview.position.set(0, 0, 0); vp.groups.preview.visible = true; }
  /** Add a component. at = world position of its origin; null picks one that does not overlap the others. */
  place(key, at) {
    const A = this.app; const D = this.doc; let p = at ? at.toArray() : [0, 0, 0];
    if (!at && D.components.length) { const box = A.ctx.bbox(); const d = D.partData(key); p = [box.max.x + d.size * 0.25 - d.box.min.x, -d.center.y + box.getCenter(new THREE.Vector3()).y, -d.center.z + box.getCenter(new THREE.Vector3()).z]; }
    const first = !D.components.length; D.pushUndo('Insert Component'); const c = D.addComponent(key, { p, q: [0, 0, 0, 1] }); A.rebuild().after(() => { if (first || !at) A.vp.zoomToFit(A.fitBox()); }); return c;
  }

  // ================= Mate PropertyManager =================
  openMate(edit = null) {
    const A = this.app; const D = this.doc; if (edit && !edit.refs) edit = null;
    const pre = edit ? (isAdv(edit.type) ? [] : edit.refs.map((E) => D.refFrom(A.ctx, E)).filter(Boolean)) : A.selection.filter((r) => r.t !== 'mate' && r.t !== 'origin').slice(0, 2);
    const values = { refs: pre, type: edit?.type || null, align: edit?.align || 'aligned', flip: !!edit?.flip, distance: edit?.type === 'distance' ? edit.value : 10, angle: edit?.type === 'angle' ? edit.value : 90, _edit: edit, _key: edit ? JSON.stringify(pre.map((r) => A.refKey(r))) : null,
      sp: null, w1: [], w2: [], pv: null, pp: [], up: null, fr1: null, fr2: null, min: 0, max: 100, widthMode: 'Centered', widthDim: 5, widthPct: 50, pathCons: 'Free', pathDist: 0, pathPct: 50, followOn: 'Free', followAxis: 'X', followFlip: false, rollOn: 'Free', rollAxis: 'Z', rollFlip: false, ratio1: 1, ratio2: 1, reverse: false, offset: 0, lockRot: false, lockAngle: 0, clock: 0, _advKey: null };
    if (edit && isAdv(edit.type)) this.loadAdvanced(values, edit); if (edit) showMateLinks(values, edit);
    A.openCmdPM({ kind: 'asmMate', title: edit ? edit.name : 'Mate', icon: 'asmMate', values, preview: (p) => this.matePreview(p), ok: (p) => this.mateOK(p), cancel: () => this.clearPoses(), changed: (p, key) => { p._show = key; p._live = null; }, live: (p, key, v) => { p._live = { key, v }; }, /* Angle Limit: the part moves to the angle being set, so its direction and limits can be seen */
      message: (p) => (isAdv(p.type) ? ADV_PROMPT[p.type] : (p.refs || []).length < 2 ? 'Select two faces, edges, vertices or planes to mate. The components move as you choose a mate.' : ''),
      schema: (p) => [
        { title: 'Mate Selections', fields: [
          { type: 'sel', key: 'sp', single: true, filter: ['planarFace', 'plane'], icon: 'mateSymmetric', label: 'Symmetry Plane', when: (q) => q.type === 'symmetric' },
          { type: 'sel', key: 'w1', filter: ['face', 'plane', 'edge'], icon: 'mateWidth', label: 'Width selections 1', when: (q) => q.type === 'width' },
          { type: 'sel', key: 'w2', filter: ['face', 'plane', 'edge'], icon: 'mateWidth', color: 'c2', label: 'Width selections 2', when: (q) => q.type === 'width' },
          { type: 'sel', key: 'pv', single: true, filter: ['vertex', 'point'], icon: 'matePath', label: 'Component Vertex', when: (q) => q.type === 'path' },
          { type: 'sel', key: 'pp', filter: ['edge'], icon: 'matePath', color: 'c2', label: 'Path Selection', when: (q) => q.type === 'path' },
          { type: 'sel', key: 'refs', filter: (q) => (q.type === 'coupler' || q.type === 'profileCenter' ? ['face', 'edge', 'plane'] : ['face', 'edge', 'vertex', 'plane', 'point', 'comp']), icon: 'asmMate', when: (q) => q.type !== 'width' && q.type !== 'path', label: isAdv(p.type) ? 'Entities to Mate' : undefined },
          { type: 'sel', key: 'fr1', single: true, optional: true, filter: ['comp'], icon: 'part', label: 'Reference Component for Entity 1 (blank = assembly origin)', when: (q) => q.type === 'coupler' },
          { type: 'sel', key: 'fr2', single: true, optional: true, filter: ['comp'], icon: 'part', color: 'c2', label: 'Reference Component for Entity 2 (blank = assembly origin)', when: (q) => q.type === 'coupler' },
        ] },
        { title: 'Standard Mates', fields: [{ type: 'custom', render: (q) => this.mateButtons(q) },
          { type: 'num', key: 'distance', label: 'Distance', min: 0, when: (q) => q.type === 'distance' }, { type: 'num', key: 'angle', label: 'Angle', unit: 'deg', min: 0, max: 180, when: (q) => q.type === 'angle' },
          { type: 'check', key: 'flip', label: p.type === 'tangent' ? 'Other side' : 'Flip dimension', when: (q) => q.type === 'distance' || q.type === 'angle' || q.type === 'tangent' },
          { type: 'custom', when: (q) => !isAdv(q.type) && this.showsAlign(q), render: (q) => this.alignButtons(q) }] },
        { title: 'Advanced Mates', fields: [{ type: 'custom', render: (q) => this.advButtons(q) }, ...this.advFields(p)] },
      ] });
    if (edit && isAdv(edit.type)) { A.pm.activeKey = A.pm.allFields().find((f) => f.type === 'sel' && A.pm.visible(f))?.key || null; A.pm.render(); }
    A.preview();
  }
  /** Settings shown below the Advanced Mates buttons for the chosen type. */
  advFields(p) {
    const t = (...k) => (q) => k.includes(q.type); const sels = (q) => q.pathCons === 'Free';
    return [
      { type: 'num', key: 'distance', label: 'Start distance', min: 0, when: t('limitDistance') }, { type: 'num', key: 'angle', label: 'Start angle', unit: 'deg', min: 0, max: 360, when: t('limitAngle') },
      { type: 'num', key: 'max', label: 'Maximum', min: 0, when: t('limitDistance') }, { type: 'num', key: 'min', label: 'Minimum', min: 0, when: t('limitDistance') }, { type: 'num', key: 'max', label: 'Maximum', unit: 'deg', min: 0, max: 360, when: t('limitAngle') }, { type: 'num', key: 'min', label: 'Minimum', unit: 'deg', min: 0, max: 360, when: (q) => q.type === 'limitAngle' && !q.both },
      { type: 'check', key: 'flip', label: 'Reverse direction', when: t('limitAngle') }, { type: 'check', key: 'both', label: 'Direction 2 (the other way too)', when: t('limitAngle') }, { type: 'num', key: 'max2', label: 'Maximum, direction 2', unit: 'deg', min: 0, max: 360, when: (q) => q.type === 'limitAngle' && q.both },
      { type: 'check', key: 'flip', label: 'Flip dimension', when: (q) => t('limitDistance', 'profileCenter')(q) || (q.type === 'width' && q.widthMode !== 'Centered' && q.widthMode !== 'Free') || (q.type === 'path' && !sels(q)) },
      { type: 'combo', key: 'widthMode', label: 'Constraint', options: this.widthModes(p), when: t('width') }, { type: 'num', key: 'widthDim', label: 'Distance', min: 0, when: (q) => q.type === 'width' && q.widthMode === 'Dimension' }, { type: 'num', key: 'widthPct', label: 'Percent (%)', unit: '', min: 0, max: 100, when: (q) => q.type === 'width' && q.widthMode === 'Percent' },
      { type: 'combo', key: 'pathCons', label: 'Path Constraint', options: ['Free', 'Distance Along Path', 'Percent Along Path'], when: t('path') }, { type: 'num', key: 'pathDist', label: 'Distance', min: 0, when: (q) => q.type === 'path' && q.pathCons === 'Distance Along Path' }, { type: 'num', key: 'pathPct', label: 'Percent (%)', unit: '', min: 0, max: 100, when: (q) => q.type === 'path' && q.pathCons === 'Percent Along Path' },
      { type: 'combo', key: 'followOn', label: 'Pitch/Yaw', options: ['Free', 'Follow Path'], when: t('path') }, { type: 'combo', key: 'followAxis', label: 'Follow axis', options: ['X', 'Y', 'Z'], when: (q) => q.type === 'path' && q.followOn === 'Follow Path' }, { type: 'check', key: 'followFlip', label: 'Flip follow axis', when: (q) => q.type === 'path' && q.followOn === 'Follow Path' },
      { type: 'combo', key: 'rollOn', label: 'Roll', options: ['Free', 'Up Vector'], when: t('path') }, { type: 'sel', key: 'up', single: true, filter: ['edge', 'planarFace', 'plane'], icon: 'matePath', color: 'c3', label: 'Up Vector: a straight edge or planar face', when: (q) => q.type === 'path' && q.rollOn === 'Up Vector' }, { type: 'combo', key: 'rollAxis', label: 'Up axis', options: ['X', 'Y', 'Z'], when: (q) => q.type === 'path' && q.rollOn === 'Up Vector' }, { type: 'check', key: 'rollFlip', label: 'Flip up axis', when: (q) => q.type === 'path' && q.rollOn === 'Up Vector' },
      { type: 'num', key: 'ratio1', label: 'Ratio: first', unit: '', when: t('coupler') }, { type: 'num', key: 'ratio2', label: 'Ratio: second', unit: '', when: t('coupler') }, { type: 'check', key: 'reverse', label: 'Reverse', when: t('coupler') },
      { type: 'num', key: 'offset', label: 'Offset', min: 0, when: (q) => q.type === 'profileCenter' && this.profileShape(q) !== 'line' }, { type: 'check', key: 'lockRot', label: 'Lock Rotation', when: (q) => q.type === 'profileCenter' && this.profileShape(q) === 'circle' },
      { type: 'button', label: 'Orientation: Clockwise', when: (q) => q.type === 'profileCenter' && ['rect', 'poly'].includes(this.profileShape(q)), action: (q) => { q.clock -= 1; this.app.preview(); } }, { type: 'button', label: 'Orientation: Counterclockwise', when: (q) => q.type === 'profileCenter' && ['rect', 'poly'].includes(this.profileShape(q)), action: (q) => { q.clock += 1; this.app.preview(); } },
      { type: 'custom', when: (q) => isAdv(q.type) && this.showsAlign(q), render: (q) => this.alignButtons(q) },
    ];
  }
  /** Fill the manager's boxes and values from an existing advanced mate. */
  loadAdvanced(v, m) {
    const D = this.doc; const ctx = this.app.ctx; const rf = (E) => D.refFrom(ctx, E); const R = m.refs; v.type = m.type; v.align = m.align; v.flip = !!m.flip;
    switch (m.type) {
      case 'limitDistance': case 'limitAngle': { v.refs = R.map(rf).filter(Boolean); const now = D.mateDefaults(m.type === 'limitAngle' ? 'angle' : 'distance', R).value; if (m.type === 'limitAngle' && m.axis) { const v0 = limitAngleOf(m, entityWorld(R[0], D.poseOf(R[0].c)), entityWorld(R[1], D.poseOf(R[1].c)), D.poseOf(R[0].c)) ?? 0; v.angle = Math.round(v0 * 1000) / 1000; v.both = !!m.both; v.max2 = m.max2 ?? 45; } else if (m.type === 'limitAngle') { v.angle = Math.round((m.flip ? 180 - now : now) * 1000) / 1000; const axis = hingeAxis(D.mates.filter((x) => x !== m), R[0], R[1], (c) => D.poseOf(c)); if (axis) { const v0 = limitAngleOf({ axis, flip: false }, entityWorld(R[0], D.poseOf(R[0].c)), entityWorld(R[1], D.poseOf(R[1].c)), D.poseOf(R[0].c)) ?? 0; v.flip = v0 > 180 + 1e-9; v.angle = Math.round((v.flip ? 360 - v0 : v0) * 1000) / 1000; v.both = m.min <= 0; v.max2 = m.max; } } /* an older limit, the same both ways: it opens as both directions, each up to its maximum */ else v.distance = Math.round(now * 1000) / 1000; v.min = m.min; v.max = m.max; break; }
      case 'symmetric': v.sp = rf(R[0]); v.refs = R.slice(1).map(rf).filter(Boolean); break;
      case 'width': v.w1 = R.slice(0, m.split).map(rf).filter(Boolean); v.w2 = R.slice(m.split).map(rf).filter(Boolean); v.widthMode = { centered: 'Centered', free: 'Free', dimension: 'Dimension', percent: 'Percent' }[m.mode || 'centered']; if (m.mode === 'dimension') v.widthDim = m.value; if (m.mode === 'percent') v.widthPct = m.value; break;
      case 'path': v.pv = rf(R[0]); v.pp = D.pathRefs(ctx, R[1]); v.pathCons = { free: 'Free', distance: 'Distance Along Path', percent: 'Percent Along Path' }[m.mode || 'free']; if (m.mode === 'distance') v.pathDist = m.value; if (m.mode === 'percent') v.pathPct = m.value; if (m.follow) { v.followOn = 'Follow Path'; v.followAxis = m.follow.axis; v.followFlip = !!m.follow.flip; } if (m.up) { v.rollOn = 'Up Vector'; v.rollAxis = m.up.axis; v.rollFlip = !!m.up.flip; v.up = R[2] ? rf(R[2]) : null; } break;
      case 'coupler': v.refs = R.map(rf).filter(Boolean); v.ratio1 = m.ratio[0]; v.ratio2 = m.ratio[1]; v.reverse = !!m.reverse; if (m.frames?.[0]) v.fr1 = { t: 'comp', id: m.frames[0] }; if (m.frames?.[1]) v.fr2 = { t: 'comp', id: m.frames[1] }; break;
      case 'profileCenter': v.refs = R.map(rf).filter(Boolean); v.offset = m.value || 0; v.clock = m.clock || 0; v.lockRot = !!m.lockRot; v.lockAngle = m.lockAngle || 0; break;
      default: break;
    }
    v._advKey = this.advKey(v);
  }
  advKey(p) { const k = (r) => this.app.refKey(r); return JSON.stringify([p.type, (p.refs || []).map(k), p.sp && k(p.sp), (p.w1 || []).map(k), (p.w2 || []).map(k), p.pv && k(p.pv), (p.pp || []).map(k)]); }
  profileEnts(p) { return (p.refs || []).map((r) => { try { return this.doc.profileFrom(this.ctx, r); } catch { return null; } }); }
  profileShape(p) { const E = this.profileEnts(p); return E[0]?.shape || E[1]?.shape || null; }
  /** The Width constraints these selections allow: unequal, parallel widths have all four. */
  widthModes(p) {
    const A = (p.w1 || []).map((r) => this.entity(r)), B = (p.w2 || []).map((r) => this.entity(r)); if (!A.length || !B.length || A.concat(B).some((e) => !e)) return ['Centered', 'Free', 'Dimension', 'Percent'];
    const ok = (S) => (S.length === 2 && S.every((e) => e.kind === 'plane')) || (S.length === 1 && (S[0].kind === 'cyl' || S[0].kind === 'line')); if (!ok(A) || !ok(B)) return ['Centered']; const I = widthInfo([...A, ...B], A.length); return I.parallel && I.span > 1e-6 ? ['Centered', 'Free', 'Dimension', 'Percent'] : ['Centered'];
  }
  /** Which advanced types fit what is selected; with nothing yet, the type is chosen first as in SOLIDWORKS. */
  advAllowed(p) {
    const refs = p.refs || []; if (refs.length !== 2) return ADV_TYPES; const [a, b] = this.ents(p); const out = []; const edge = (r) => r.t === 'edge';
    if (a && b) { if (mateValid('limitDistance', a, b)) out.push('limitDistance'); if (mateValid('limitAngle', a, b)) out.push('limitAngle'); if (a.c !== b.c && mateValid('coupler', a, b)) out.push('coupler'); if (symmetricPair(a, b)) out.push('symmetric'); if (a.kind === 'plane' && b.kind === 'plane' && a.c === b.c) out.push('width'); }
    const P = this.profileEnts(p); if (P[0] && P[1] && profilePair(P[0], P[1])) out.push('profileCenter');
    if ((a?.kind === 'point' && edge(refs[1])) || (b?.kind === 'point' && edge(refs[0]))) out.push('path');
    return out;
  }
  advButtons(p) {
    const box = document.createElement('div'); box.className = 'asm-mates'; const ok = this.advAllowed(p);
    for (const t of ADV_TYPES) { const b = document.createElement('div'); const can = ok.includes(t); b.className = `asm-mate${p.type === t ? ' on' : ''}${can ? '' : ' off'}`; b.title = MATE_LABEL[t]; b.innerHTML = `${icon(MATE_ICON[t], 20)}<span>${MATE_LABEL[t]}</span>`; if (can) b.onclick = () => this.setType(p, t); box.appendChild(b); }
    return box;
  }
  /** The mate as the boxes describe it: { m } when complete, { error } when wrong, {} when waiting for selections. */
  buildAdvanced(p) {
    const D = this.doc; const ctx = this.ctx; const base = { uid: -1, type: p.type, align: p.align, flip: !!p.flip };
    const two = () => { const E = this.ents(p); if (E.length < 2) return null; return E; }; const unusable = { get error() { return D.refusal(ctx, [...(p.refs || []), p.sp, ...(p.w1 || []), ...(p.w2 || [])].filter(Boolean), (r) => A_.refName(r)); } }; const A_ = this.app;
    switch (p.type) {
      case 'limitDistance': { const E = two(); if (!E) return {}; if (!E[0] || !E[1]) return unusable; return { m: { ...base, refs: E, value: p.distance, min: p.min, max: p.max } }; }
      case 'limitAngle': { const E = two(); if (!E) return {}; if (!E[0] || !E[1]) return unusable; if (!mateValid('limitAngle', E[0], E[1])) return { m: { ...base, refs: E } }; /* mateProblem names it */ const axis = hingeAxis(D.mates.filter((m) => m !== p._edit), E[0], E[1], (c) => D.poseOf(c)); if (!axis) return { error: 'The turning axis cannot be told: add the hinge (a Concentric mate between these two components) first, or turn one of them off 0° or 180°.' }; return { m: { ...base, refs: E, value: p.angle, min: p.both ? 0 : p.min, max: p.max, axis, both: !!p.both, max2: p.both ? p.max2 || 0 : undefined } }; }
      case 'symmetric': { const E = two(); const S = p.sp && this.entity(p.sp); if (!E || !p.sp) return {}; if (!S || !E[0] || !E[1]) return unusable; if (!symmetricPair(E[0], E[1])) return { error: 'The two entities must be alike: two points, lines or planes, or two cylinders of equal radius.' }; return { m: { ...base, refs: [S, E[0], E[1]] } }; }
      case 'width': { const A = (p.w1 || []).map((r) => this.entity(r)), B = (p.w2 || []).map((r) => this.entity(r)); if (!A.length || !B.length) return {}; if (A.concat(B).some((e) => !e)) return unusable; const mode = p.widthMode.toLowerCase(); return { m: { ...base, refs: [...A, ...B], split: A.length, mode, value: mode === 'dimension' ? p.widthDim : mode === 'percent' ? p.widthPct : 0 } }; }
      case 'path': {
        if (!p.pv || !(p.pp || []).length) return {}; const why = {}; const path = D.pathFrom(ctx, p.pp, why); if (!path) return { error: why.message || 'That path cannot be used.' }; let V = this.entity(p.pv); if (V?.c === path.c) V = this.entity({ ...p.pv, not: path.c }) || V; // a vertex resting on the path's own corner if (!V || V.kind !== 'point') return { error: 'Select a vertex on the component.' };
        const mode = { Free: 'free', 'Distance Along Path': 'distance', 'Percent Along Path': 'percent' }[p.pathCons]; const follow = p.followOn === 'Follow Path' ? { axis: p.followAxis, flip: !!p.followFlip } : undefined; const up = p.rollOn === 'Up Vector' ? { axis: p.rollAxis, flip: !!p.rollFlip } : undefined; if (follow && up && follow.axis === up.axis) return { error: 'You cannot use the same axis for both Pitch/Yaw and Roll.' };
        const refs = [V, path]; if (up) { if (!p.up) return {}; const U = this.entity(p.up); if (!U || (U.kind !== 'plane' && U.kind !== 'line')) return { error: 'The Up Vector must be a straight edge or a planar face.' }; refs.push(U); }
        return { m: { ...base, refs, mode, value: mode === 'distance' ? p.pathDist : mode === 'percent' ? p.pathPct : 0, follow, up } };
      }
      case 'coupler': { const E = two(); if (!E) return {}; if (!E[0] || !E[1]) return unusable; const frames = [p.fr1?.id || 0, p.fr2?.id || 0]; if (frames[0] === E[0].c || frames[1] === E[1].c) return { error: 'A component cannot be its own reference.' }; return { m: { ...base, refs: E, ratio: [p.ratio1, p.ratio2], reverse: !!p.reverse, frames, base: D.couplerBases(E, frames) } }; }
      case 'profileCenter': { const E = this.profileEnts(p); if (E.length < 2) return {}; if (!E[0] || !E[1]) return { error: 'Profile Center needs a full circle, a straight edge, a regular polygon or a rectangle. Corners may be filleted, chamfered or cut off, but the sides must not have cuts.' }; return { m: { ...base, refs: E, value: p.offset, clock: p.clock, lockRot: !!p.lockRot, lockAngle: p.lockAngle } }; }
      default: return {};
    }
  }
  /** Values that follow from the selections, set once each time the selections change. */
  advDefaults(p, m) {
    const D = this.doc; const R = m.refs; if (p.type === 'limitDistance' || p.type === 'limitAngle') { const ang = p.type === 'limitAngle'; const d = D.mateDefaults(ang ? 'angle' : 'distance', R); p.align = d.align; p.flip = d.flip; const v = Math.round(d.value * 1000) / 1000; const keep = (k, x) => { if (!this.typedValue(p, k)) p[k] = x; }; const start = this.typedValue(p, ang ? 'angle' : 'distance') ? p[ang ? 'angle' : 'distance'] : v; keep(ang ? 'angle' : 'distance', v); keep('min', 0); keep('max', ang ? Math.min(180, Math.ceil(start + 45)) : Math.ceil(Math.max(start * 2, start + 10))); p._chosen = false; }
    if (p.type === 'limitAngle' && m.axis) { /* about the hinge: the direction the parts stand apart in now is Direction 1, so the start angle is the one they show */
      const a = entityWorld(R[0], D.poseOf(R[0].c)), b = entityWorld(R[1], D.poseOf(R[1].c)); const v0 = limitAngleOf({ axis: m.axis, flip: false }, a, b, D.poseOf(R[0].c)) ?? 0; const keep = (k, x) => { if (!this.typedValue(p, k)) p[k] = x; };
      p.flip = v0 > 180 + 1e-9; const v = Math.round((p.flip ? 360 - v0 : v0) * 1000) / 1000; const start = this.typedValue(p, 'angle') ? p.angle : v; keep('angle', v); keep('max', Math.min(360, Math.ceil(start + 45))); keep('max2', 45); if (p.both === undefined) p.both = false;
    }
    if (p.type === 'symmetric' && R[1].kind !== 'point') { const S = entityWorld(R[0], D.poseOf(R[0].c)); const a = entityWorld(R[1], D.poseOf(R[1].c)), b = entityWorld(R[2], D.poseOf(R[2].c)); const u = a.n || a.d, v = b.n || b.d; const k = 2 * (u[0] * S.n[0] + u[1] * S.n[1] + u[2] * S.n[2]); p.align = (u[0] - k * S.n[0]) * v[0] + (u[1] - k * S.n[1]) * v[1] + (u[2] - k * S.n[2]) * v[2] < 0 ? 'anti' : 'aligned'; }
    if (p.type === 'profileCenter') { const d = D.mateDefaults('parallel', R); p.align = d.align; const q = D.profileDefaults(R, {}); p.clock = q.clock; p.lockAngle = q.lockAngle; }
  }
  advPreview(p) {
    const A = this.app; const D = this.doc; const trim = (k, other) => { if (p[k].length > 2) p[k] = p[k].slice(-2); const v = p[k]; const full = v.length === 2 || (v.length === 1 && this.entity(v[0])?.kind === 'cyl'); if (A.pm.activeKey === k && full && !(p[other] || []).length) { A.pm.activeKey = other; A.pm.render(); } };
    if (p.type === 'width') { trim('w1', 'w2'); if (p.w2.length > 2) p.w2 = p.w2.slice(-2); const modes = this.widthModes(p); if (!modes.includes(p.widthMode)) p.widthMode = 'Centered'; }
    p._poses = null; const key = this.advKey(p); let B = this.buildAdvanced(p);
    if (B.m && key !== p._advKey) { p._advKey = key; this.advDefaults(p, B.m); A.pm.render(); B = this.buildAdvanced(p); }
    const fail = (msg) => { p._error = msg; A.pm.setError(msg); this.clearPoses(); A.redraw(); };
    if (!B.m) return fail(B.error || null);
    const problem = mateProblem(B.m); if (problem) return fail(problem);
    const others = D.mates.filter((m) => m !== p._edit); let comps = D.solverComps(); const over = 'This mate would over define the assembly. Consider editing or deleting one of the mates on these components.';
    if (B.m.type === 'limitDistance' || B.m.type === 'limitAngle') { // the start value places the components; after that only the range applies
      if (B.m.axis) { const [lo, hi] = limitAngleRange(B.m); if (Math.abs(arcExcess(B.m.value, lo, hi)) > 1e-9) return fail(B.m.both ? 'The start angle must lie within the range: up to the maximum in this direction, or within direction 2 the other way (360 minus that angle).' : 'The start angle must be between the minimum and the maximum.'); }
      else if (B.m.value < B.m.min || B.m.value > B.m.max) return fail('The start value must be between the minimum and the maximum.');
      const start = solveMates(comps, [...others, B.m.axis ? { ...B.m, uid: -2, both: false, min: B.m.value, max: B.m.value } : { ...B.m, uid: -2, type: B.m.type === 'limitAngle' ? 'angle' : 'distance' }]); /* about a hinge the start can be past 180, which a plain Angle mate cannot place */ if (!start.ok) return fail(over); comps = comps.map((c) => ({ ...c, T: start.T.get(c.uid) }));
    }
    const r = solveMates(comps, [...others, B.m]); p._error = r.ok ? null : over; A.pm.setError(p._error); p._poses = r.T; /* the start: OK keeps it */
    const at = r.ok && B.m.axis ? this.limitShown(p, B.m) : null; /* the angle being set, shown with the part turned to it */
    if (at != null) { const s = solveMates(comps, [...others, { ...B.m, uid: -3, both: false, min: at, max: at }]); if (s.ok) { this.showPoses(s.T); return; } }
    this.showPoses(r.T);
  }
  /** Angle Limit about a hinge: the angle (along Direction 1, 0 to 360) to show the part at while a value is set: the maximum while the maximum is
   *  typed or changed, Direction 2's limit the other way, the start angle otherwise. Reverse direction shows the maximum, so the way it turns can be seen. */
  limitShown(p, m) {
    const key = p._live?.key ?? p._show; const val = (k) => (p._live?.key === k ? p._live.v : p[k]) || 0;
    switch (key) {
      case 'angle': return val('angle');
      case 'max': case 'flip': return val('max');
      case 'min': return m.both ? null : val('min');
      case 'max2': case 'both': return m.both ? 360 - val('max2') : null;
      default: return null;
    }
  }
  advOK(p) {
    const A = this.app; const D = this.doc; if (p._error) { alertBox('Mate', p._error, 'error'); return false; } const B = this.buildAdvanced(p); if (!B.m) { alertBox('Mate', B.error || 'Finish the selections for this mate first.', 'error'); return false; }
    D.pushUndo(p._edit ? 'Edit Mate' : 'Mate'); if (p._poses && (B.m.type === 'limitDistance' || B.m.type === 'limitAngle')) for (const c of D.components) { const T = p._poses.get(c.uid); if (T) c.T = T; }
    const { uid, ...o } = B.m;
    if (p._edit) { for (const k of MATE_EXTRA) delete p._edit[k]; delete p._edit.rel; Object.assign(p._edit, o); keepMateLinks(p._edit, p); } else keepMateLinks(D.addMate(o), p);
    A.select([]); A.rebuild(); this.clearPoses(); if (p._edit) { A.cmdPM.keep = false; return true; }
    Object.assign(p, { refs: [], type: null, sp: null, w1: [], w2: [], pv: null, pp: [], up: null, fr1: null, fr2: null, _key: JSON.stringify([]), _advKey: null, _error: null, _poses: null, _chosen: false, _init: null }); A.pm.activeKey = 'refs'; A.cmdPM.keep = true; A.pm.setError(null); A.applyHighlights(); return true;
  }
  ents(p) { return (p.refs || []).map((r) => this.entity(r)); }
  showsAlign(p) { if (p.type === 'profileCenter') { const P = this.profileEnts(p); return P.length === 2 && P[0] && P[1]; } if (p.type === 'width' || p.type === 'path' || p.type === 'coupler') return false; const E = this.ents(p); return p.type && E.length === 2 && E[0] && E[1] && hasAlignment(p.type, E[0], E[1]); }
  mateButtons(p) {
    const box = document.createElement('div'); box.className = 'asm-mates'; const E = this.ents(p); const ready = E.length === 2 && E[0] && E[1]; const ok = E.some((x) => !x) ? [] : ready ? validTypes(E[0], E[1]) : MATE_TYPES;
    for (const t of MATE_TYPES) { const b = document.createElement('div'); const can = ok.includes(t); b.className = `asm-mate${p.type === t ? ' on' : ''}${can ? '' : ' off'}`; b.innerHTML = `${icon(MATE_ICON[t], 20)}<span>${MATE_LABEL[t]}</span>`; if (can) b.onclick = () => this.setType(p, t); box.appendChild(b); }
    return box;
  }
  alignButtons(p) {
    const box = document.createElement('div'); box.className = 'asm-align'; box.innerHTML = '<span class="pm-info">Mate alignment:</span>';
    for (const [v, ic, t] of [['aligned', 'alignSame', 'Aligned'], ['anti', 'alignAnti', 'Anti-Aligned']]) { const b = document.createElement('span'); b.className = 'pm-iconbtn' + (p.align === v ? ' on' : ''); b.innerHTML = icon(ic, 18); attachTip(b, t, ''); b.onclick = () => { p.align = v; this.app.pm.render(); this.app.preview(); }; box.appendChild(b); }
    return box;
  }
  setType(p, t) {
    const A = this.app; const E = this.ents(p); p.type = t; p._chosen = (p.refs || []).length < 2; p._init = { distance: p.distance, angle: p.angle, min: p.min, max: p.max }; // chosen first: the type stays through the picks, and a value typed meanwhile stands
    if (isAdv(t)) { // what is already selected moves to the boxes this type uses
      const refs = p.refs || []; p._advKey = null;
      if (t === 'width' && !p.w1.length) { p.w1 = refs.slice(0, 2); p.refs = []; }
      if (t === 'path' && !p.pv) { const v = refs.find((r) => r.t === 'vertex' || r.t === 'point'); if (v) p.pv = v; p.pp = [...p.pp, ...refs.filter((r) => r.t === 'edge')]; p.refs = []; }
      A.pm.render(); A.pm.activeKey = A.pm.emptySelBoxes()[0] || A.pm.allFields().find((f) => f.type === 'sel' && A.pm.visible(f))?.key || null;
    } else { A.pm.activeKey = 'refs'; if (E.length === 2 && E[0] && E[1]) this.applyDefaults(p, t, E); }
    A.pm.render(); A.preview();
  }
  typedValue(p, k) { return p._chosen && p._init && p[k] !== p._init[k]; }
  applyDefaults(p, t, E) { const d = this.doc.mateDefaults(t, E); p.align = d.align; p.flip = d.flip; if (t === 'distance' && !this.typedValue(p, 'distance')) p.distance = Math.round(d.value * 1000) / 1000; if (t === 'angle' && !this.typedValue(p, 'angle')) p.angle = Math.round(d.value * 1000) / 1000; p._chosen = false; }
  trialMate(p, E) {
    const m = { uid: -1, type: p.type, refs: E, align: p.align, flip: p.flip, value: p.type === 'distance' ? p.distance : p.type === 'angle' ? p.angle : 0 };
    if (p.type === 'lock') m.rel = p._edit?.type === 'lock' ? p._edit.rel : this.doc.lockPose(E[0].c, E[1].c); return m;
  }
  matePreview(p) {
    const A = this.app; const D = this.doc; if ((p.refs || []).length > 2) { p.refs = p.refs.slice(-2); A.pm.render(); }
    if (isAdv(p.type)) return this.advPreview(p);
    const E = this.ents(p); const key = JSON.stringify((p.refs || []).map((r) => A.refKey(r))); const changed = key !== p._key;
    if (E.length < 2 || !E[0] || !E[1]) { p._error = null; this.clearPoses(); if (changed) { p._key = key; if (!p._edit && !p._chosen) p.type = null; A.pm.render(); } A.pm.setError(D.refusal(this.ctx, p.refs || [], (r) => A.refName(r))); A.redraw(); return; }
    if (changed) { p._key = key; if (!p.type || !validTypes(E[0], E[1]).includes(p.type)) p.type = defaultType(E[0], E[1]); this.applyDefaults(p, p.type, E); A.pm.render(); }
    if (E[0].c === E[1].c) { p._error = 'A mate must join two different components.'; this.clearPoses(); A.pm.setError(p._error); return; }
    const others = D.mates.filter((m) => m !== p._edit); const r = solveMates(D.solverComps(), [...others, this.trialMate(p, E)]);
    p._error = r.ok ? null : 'This mate would over define the assembly. Consider editing or deleting one of the mates on these components.'; A.pm.setError(p._error); this.showPoses(r.T);
  }
  mateOK(p) {
    const A = this.app; const D = this.doc; const E = this.ents(p);
    const nothing = !(p.refs || []).length && !p.sp && !(p.w1 || []).length && !(p.w2 || []).length && !p.pv && !(p.pp || []).length;
    if (nothing) { this.clearPoses(); A.cmdPM.keep = false; return true; }
    if (isAdv(p.type)) return this.advOK(p);
    if (E.length < 2) { this.clearPoses(); A.cmdPM.keep = false; return true; }
    if (p._error || !p.type || !E[0] || !E[1]) { alertBox('Mate', p._error || 'These two selections cannot be mated.', 'error'); return false; }
    D.pushUndo(p._edit ? 'Edit Mate' : 'Mate'); const t = this.trialMate(p, E);
    if (p._edit) { for (const k of MATE_EXTRA) delete p._edit[k]; Object.assign(p._edit, { type: t.type, refs: t.refs, align: t.align, flip: t.flip, value: t.value, rel: t.rel }); keepMateLinks(p._edit, p); } else keepMateLinks(D.addMate(t), p);
    A.select([]); A.rebuild(); this.clearPoses();
    if (p._edit) { A.cmdPM.keep = false; return true; }
    Object.assign(p, { refs: [], type: null, exprs: {}, _key: JSON.stringify([]), _error: null, _chosen: false, _init: null }); A.pm.activeKey = 'refs'; A.cmdPM.keep = true; A.pm.setError(null); A.applyHighlights(); return true; // stays open for the next mate, as in SOLIDWORKS; OK with nothing selected closes
  }

  // ================= Interference Detection =================
  openInterference() {
    const A = this.app; A.openCmdPM({ kind: 'asmInterf', title: 'Interference Detection', icon: 'asmInterference', values: { comps: this.selectedComps().map((id) => ({ t: 'comp', id })), results: null, pick: null }, preview: () => {}, ok: () => true, cancel: () => {},
      schema: () => [
        { title: 'Selected Components', fields: [{ type: 'sel', key: 'comps', filter: ['comp'], icon: 'part', optional: true, label: 'Empty = the whole assembly' }, { type: 'button', label: 'Calculate', action: (q) => { const tok = (q.tok = (q.tok || 0) + 1); q.results = 'busy'; q.pick = null; A.vp.setPreview([]); A.pm.render(); /* the panel says so while the worker works */
          this.detectInterference((q.comps || []).map((r) => r.id)).then((list) => { if (q.tok !== tok || A.pm?.p !== q) return; q.results = list; A.vp.setPreview(list.map((x) => ({ geom: x.geom, kind: 'cut', disp: x.disp, lines: x.lines }))); A.pm.render(); }, (e) => { if (q.tok !== tok) return; console.warn('Interference Detection:', e); q.results = null; A.pm.render(); alertBox('Interference Detection', `It could not be calculated: ${e.message}`); }); } }] },
        { title: 'Results', fields: [{ type: 'custom', render: (q) => { const d = document.createElement('div'); if (!q.results) { d.className = 'pm-info'; d.textContent = 'Click Calculate.'; return d; } if (q.results === 'busy') { d.className = 'pm-info'; d.textContent = 'Calculating…'; return d; } if (!q.results.length) { d.className = 'pm-info'; d.textContent = 'No Interferences'; return d; } d.className = 'pm-list'; q.results.forEach((x, i) => { const li = document.createElement('div'); li.className = 'li' + (q.pick === i ? ' sel' : ''); li.innerHTML = `<span>Interference${i + 1}: ${esc(x.names)} — ${fmt(x.volume, 3)} mm³</span>`; li.onclick = () => { q.pick = i; A.vp.setPreview([{ geom: x.geom, kind: 'cut', disp: x.disp, lines: x.lines }]); A.pm.render(); }; d.appendChild(li); }); return d; } }] },
      ] });
  }
  /** A promise of [{ a, b, names, volume, geom, exact }]: in the build worker when Build in Background is ticked (asm/interference.js), else here. */
  async detectInterference(ids = []) { const W = this.app.exactWorker?.(); return W ? findInterferencesInWorker(this.doc, this.ctx, ids, W) : findInterferences(this.doc, this.ctx, ids); }

  // ================= Bill of Materials =================
  bomRows() { const D = this.doc; const rows = new Map(); for (const c of D.components) { const e = D.parts[c.part]; if (!rows.has(c.part)) rows.set(c.part, { name: e.name, source: e.source, qty: 0 }); rows.get(c.part).qty++; } return [...rows.values()].map((r, i) => ({ item: i + 1, ...r })); }
  showBom() {
    const rows = this.bomRows(); const body = document.createElement('div'); body.innerHTML = `<table class="pm-table" style="width:100%"><tr><th>ITEM NO.</th><th>PART NUMBER</th><th>SOURCE</th><th>QTY.</th></tr>${rows.map((r) => `<tr><td>${r.item}</td><td>${esc(r.name)}</td><td>${{ step: 'STEP', stl: 'STL' }[r.source] || '2DCAD part'}</td><td>${r.qty}</td></tr>`).join('')}</table>`;
    dialog({ title: 'Bill of Materials', icon: 'asmBom', body, width: 440, buttons: [{ label: 'Save CSV', value: 'csv' }, { label: 'Close', def: true, value: null }] }).then((v) => { if (v !== 'csv') return; const csv = ['ITEM NO.,PART NUMBER,SOURCE,QTY.', ...rows.map((r) => `${r.item},"${r.name.replace(/"/g, '""')}",${{ step: 'STEP', stl: 'STL' }[r.source] || '2DCAD part'},${r.qty}`)].join('\r\n'); const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv' })); a.download = `${this.doc.name} BOM.csv`; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 4000); });
  }

}

const refDimText = (m) => (m.angle ? `${fmt(m.value, 2)}°` : `${fmt(m.value, 2)} mm`);
/** A dimension line between two world points: arrows at both ends and the value in a box at its middle. */
function drawRefDim(g, vp, m, color) {
  const a = vp.project(new THREE.Vector3(...m.a)), b = vp.project(new THREE.Vector3(...m.b)); const dx = b[0] - a[0], dy = b[1] - a[1], L = Math.hypot(dx, dy);
  g.save(); g.setLineDash([]); g.strokeStyle = color; g.fillStyle = color; g.lineWidth = 1.2;
  for (const [p, q] of m.ext || []) { const s0 = vp.project(new THREE.Vector3(...p)), s1 = vp.project(new THREE.Vector3(...q)); const ex = s1[0] - s0[0], ey = s1[1] - s0[1], el = Math.hypot(ex, ey); if (el < 2) continue; g.lineWidth = 0.8; g.beginPath(); g.moveTo(s0[0], s0[1]); g.lineTo(s1[0] + (ex / el) * 6, s1[1] + (ey / el) * 6); g.stroke(); } // helper lines, a little past the dimension line
  g.lineWidth = 1.2;
  if (L > 1) { g.beginPath(); g.moveTo(a[0], a[1]); g.lineTo(b[0], b[1]); g.stroke(); const ux = dx / L, uy = dy / L, s = Math.min(9, L / 3);
    for (const [p, k] of [[a, -1], [b, 1]]) { g.beginPath(); g.moveTo(p[0], p[1]); g.lineTo(p[0] - k * ux * s - uy * s * 0.35, p[1] - k * uy * s + ux * s * 0.35); g.lineTo(p[0] - k * ux * s + uy * s * 0.35, p[1] - k * uy * s - ux * s * 0.35); g.closePath(); g.fill(); } }
  const txt = refDimText(m); g.font = '12px Segoe UI, Arial'; const w = g.measureText(txt).width + 8, cx = (a[0] + b[0]) / 2, cy = (a[1] + b[1]) / 2 - (L > 1 ? 0 : 14);
  g.fillStyle = 'rgba(255,255,255,.92)'; g.fillRect(cx - w / 2, cy - 9, w, 18); g.strokeRect(cx - w / 2 + 0.5, cy - 8.5, w - 1, 17); g.fillStyle = color; g.textBaseline = 'middle'; g.fillText(txt, cx - w / 2 + 4, cy + 0.5);
  g.restore();
}
