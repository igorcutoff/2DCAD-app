// CAM tab: milling operations on sketches and flat faces, a tool list, machine output settings, a toolpath
// simulation and G-code export. The toolpath maths is in src/cam; this file connects it to the app.
import * as THREE from 'three';
import { Frame } from '../util/math.js';
import { alertBox, dialog, showMenu, toast } from './widgets.js';
import { planeOutlineLoops, loopRisesAbove } from '../geom/mesh.js';
import { orderOperations, signedArea, pointInLoop, pickFaceLoop, pickEdgeLoop, sameLoop } from '../cam/toolpath.js';
import { PathBuilder } from '../cam/pathworker.js';
import { camWorker } from '../doc/buildworker.js';
import { MATERIALS, CUTTING, MACHINE_DEFAULTS, suggestFeeds, limitProblems, UP_DIRECTIONS, ZERO_POINTS, DEFAULT_STOCK, machineAxes, boxOf, thinnestUp, stockBox, stockProblem, zeroOf, faceLoop, fmtBox } from '../cam/stock.js';
import { writeGcode, programTime, formatTime, moveTime, DEFAULT_POST, DEFAULT_TOOL, POST_PRESETS, POST_FIELDS, presetOf } from '../cam/gcode.js';

export const CAM_TAB = [
  [{ big: 'camStock' }],
  [{ big: 'camFace' }, { big: 'camPart' }, { big: 'camHole' }, { big: 'camPocket' }, { big: 'camEngrave' }, { big: 'camDrill' }],
  [{ big: 'camTools' }, { big: 'camSetup' }],
  [{ big: 'camSim' }, { big: 'camSave' }],
];
const TYPES = {
  face: { title: 'Facing', icon: 'camFace', tip: 'Clears the top of the block down to the top of the part.', msg: 'Facing uses the block set in Stock: nothing to select.' },
  part: { title: 'Part', icon: 'camPart', tip: 'Cuts around the outside of a closed shape.', msg: 'Select closed shapes in a sketch, or a flat face for its outline.' },
  hole: { title: 'Hole', icon: 'camHole', tip: 'Cuts around the inside of a closed shape.', msg: 'Click each closed shape in a sketch, or a flat face next to each hole.' },
  pocket: { title: 'Pocket', icon: 'camPocket', tip: 'Clears all the material inside a closed shape.', msg: 'Click each closed shape in a sketch, or a flat face next to each recess, each pocket floor, or a top or bottom edge of each pocket. A shape selected inside another stays standing as an island.' },
  engrave: { title: 'Engraving', icon: 'camEngrave', tip: 'Follows a line, curve or shape, without or with an offset to one side.', msg: 'Select lines, curves or shapes in a sketch.' },
  drill: { title: 'Drill', icon: 'camDrill', tip: 'Drills straight down in steps at circle centres and points.', msg: 'Click a hole in the model (its round wall or edge), or circles and points in a sketch.' },
};
/** A direction fitted to facets is a hair off the world axes; put it back. */
const square = (v) => { const a = v.toArray().map((x) => (Math.abs(x) < 2e-3 ? 0 : x)); return new THREE.Vector3(...a).normalize(); };
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

export class CamUI {
  constructor(app) { this.app = app; this.dirty = true; this.sim = null; this.paths = new PathBuilder(camWorker, () => this._pathDone()); this.installCommands(); }
  get doc() { return this.app.doc; }
  /** The document's CAM data, created on first use. */
  get data() {
    const D = this.doc; if (!D.cam) D.cam = { tools: [{ ...DEFAULT_TOOL }], ops: [], nextOp: 1, job: { clearance: 5, safe: 0.5, climb: false, originX: 0, originY: 0 }, post: { ...DEFAULT_POST, ...POST_PRESETS.GRBL } }; // new documents start on the GRBL preset
    return D.cam;
  }
  installCommands() {
    const C = this.app.commands; const def = (id, o) => (C[id] = { icon: id, group: 'CAM', ...o }); const part = () => !this.doc.isAssembly;
    def('camStock', { label: 'Stock', tip: 'First step: the block or sheet the part is cut from, its material, which way is up on the machine, and the work zero (X0 Y0 Z0).', enabled: part, run: () => this.openStock() });
    const ready = () => part() && (!!this.doc.cam?.stock || !!this.doc.cam?.ops.length); // operations come after Stock; documents made before Stock keep working
    for (const [type, T] of Object.entries(TYPES)) def('cam' + type[0].toUpperCase() + type.slice(1), { label: T.title, icon: T.icon, tip: T.tip + ' Set the Stock first.', enabled: type === 'face' ? () => part() && this.doc.cam?.stock?.type === 'Block' : ready, run: () => (this.doc.cam?.stock || type !== 'face' ? this.openOp(type) : this.openStock()) });
    def('camTools', { label: 'Tool List', tip: 'Cutters with their diameter, depth per pass, ramp angle, feeds and spindle speed.', enabled: part, run: () => this.openTools() });
    def('camSetup', { label: 'CAM Setup', tip: 'Heights, milling direction, work zero and the text written at the start and end of the program.', enabled: part, run: () => this.openSetup() });
    def('camSim', { label: 'Simulate', tip: 'Plays the toolpaths and shows the machining time.', enabled: () => part() && this.data.ops.length > 0, run: () => this.openSim() });
    def('camSave', { label: 'Save G-code', tip: 'Writes the CNC program.', enabled: () => part() && this.data.ops.length > 0, run: () => this.saveProgram() });
  }

  // ---------- geometry from references ----------
  /** The plane a reference lies on and its loops or points, in that plane's own coordinates. */
  source(ref, type) {
    const ctx = this.app.ctx;
    if (type === 'drill' && (ref.t === 'face' || ref.t === 'edge')) {
      const H = this.holeAt(ref); if (!H) throw new Error('Drilling needs round holes, circles or points'); const n = this.frame?.n || (ref.up && new THREE.Vector3(...ref.up)) || H.axis; if (Math.abs(H.axis.dot(n)) < 0.9999) throw new Error('This hole does not run in the machining direction of the first operation');
      let h = 0; if (H.wall) { const P = H.wall.body.geom.attributes.position.array; const V = new THREE.Vector3(); for (const t of H.wall.face.tris) for (let k = 0; k < 3; k++) { V.set(P[t * 9 + k * 3], P[t * 9 + k * 3 + 1], P[t * 9 + k * 3 + 2]); h = Math.max(h, V.sub(H.center).dot(n)); } }
      const frame = Frame.fromPointNormal(n.clone().multiplyScalar(H.center.dot(n) + h), n); return { frame, points: [frame.to2(H.center)] }; // the drill starts where the hole opens, whichever end was clicked
    }
    if (ref.t === 'skpt') { const S = ctx.sketches.get(ref.id); if (!S) throw new Error('The sketch is missing'); return { frame: S.frame, points: [S.sk.xy(ref.e)] }; }
    if (ref.t === 'skent') {
      const S = ctx.sketches.get(ref.id); const e = S?.sk.get(ref.e); if (!e) throw new Error('A selected sketch entity no longer exists');
      if (type === 'drill') { if (e.c != null) return { frame: S.frame, points: [S.sk.xy(e.c)] }; throw new Error('Drilling needs circles, arcs or points'); }
      const c = ctx.resolveCurve(ref); if (!c) throw new Error('The selected entity cannot be followed'); return { frame: S.frame, path: { pts: c.pts.map((p) => S.frame.to2(p)), closed: c.closed } };
    }
    if (ref.t === 'face') {
      const R = ctx.findFace(ref.fid); if (!R) throw new Error('A selected face no longer exists'); const frame = ctx.resolvePlane({ t: 'face', fid: ref.fid, p: ref.p });
      const loops = planeOutlineLoops(R.body.geom, frame); if (!loops.length) throw new Error('No outline was found on the selected face');
      const q = ref.p ? [frame.x, frame.y].map((a) => (ref.p[0] - frame.o.x) * a.x + (ref.p[1] - frame.o.y) * a.y + (ref.p[2] - frame.o.z) * a.z) : null;
      const got = pickFaceLoop(loops, q, type, (l) => loopRisesAbove(R.body.geom, frame, l));
      return { frame, path: { pts: got.loop, closed: true }, islands: got.islands };
    }
    if (ref.t === 'edge') {
      const E = ctx.resolveEdge(ref); if (!E) throw new Error('A selected edge no longer exists'); const near = (fid) => ctx.findFace(fid); const flats = E.edge.faces.map(near).filter((R) => R?.face.planar); const want = this.frame?.n || (ref.up && new THREE.Vector3(...ref.up));
      const R = flats.slice().sort((a, b) => (want ? b.face.normal.dot(want) - a.face.normal.dot(want) : b.face.area - a.face.area))[0]; if (!R || (this.frame && R.face.normal.dot(this.frame.n) < 0.9999)) throw new Error('Select a top or bottom edge of the shape');
      let frame = ctx.resolvePlane({ t: 'face', fid: R.face.id, p: ref.p }); const q = frame.to2(new THREE.Vector3(...ref.p)); const got = pickEdgeLoop(planeOutlineLoops(E.body.geom, frame), q); if (!got) throw new Error('No outline was found at the selected edge');
      // a bottom edge means the same pocket as its top edge: machining starts where the wall above it ends
      const wall = E.edge.faces.map(near).find((W) => W && W.face !== R.face); if (wall) { const P = wall.body.geom.attributes.position.array; const V = new THREE.Vector3(); let h = 0; for (const t of wall.face.tris) for (let k = 0; k < 3; k++) { V.set(P[t * 9 + k * 3], P[t * 9 + k * 3 + 1], P[t * 9 + k * 3 + 2]); h = Math.max(h, frame.dist(V)); } if (h > 1e-6) { frame = frame.clone(); frame.o.addScaledVector(frame.n, h); } }
      return { frame, path: { pts: got.loop, closed: true }, islands: got.islands };
    }
    throw new Error('That selection cannot be machined');
  }
  /** Axis and centre of a round face or edge, with the round wall if there is one, or null if it is not round. */
  holeAt(ref) {
    const ctx = this.app.ctx;
    if (ref.t === 'face') { const R = ctx.findFace(ref.fid); return R?.face.cyl ? { axis: square(R.face.cyl.axis), center: R.face.cyl.center, wall: R } : null; }
    const E = ctx.resolveEdge(ref); const c = E?.edge.circle; if (!c) return null; const wall = E.edge.faces.map((fid) => ctx.findFace(fid)).find((R) => R?.face.cyl && Math.abs(R.face.cyl.axis.dot(c.normal)) > 0.9999);
    return { axis: square(c.normal), center: c.center, wall };
  }
  /** Straight edges touch two flat faces, the floor or top and a wall. Keep the one the machine looks at: the first operation's side, or else the side looked at straight on; otherwise the side with the most flat area on the body, which is rarely a wall. */
  prepareRef(ref, type) {
    if (type === 'drill') { if (ref.t !== 'face' && ref.t !== 'edge') return ref; const H = this.holeAt(ref); if (!H) { toast('Click a round hole, a circle or a point'); return null; } const vp = this.app.vp; const look = vp.camera.position.clone().sub(vp.target); return { ...ref, up: H.axis.clone().multiplyScalar(H.axis.dot(look) < 0 ? -1 : 1).toArray() }; }
    if (ref.t !== 'edge' || this.frame && this.data.ops.length) return ref; const vp = this.app.vp; const look = vp.camera.position.clone().sub(vp.target).normalize(); const flats = ref.f.map((fid) => this.app.ctx.findFace(fid)?.face).filter((F) => F?.planar); if (!flats.length) return ref;
    const T = this.app.ctx.findFace(flats[0].id).T; const weight = (F) => { let s = 0; for (const G of T.faces.values()) if (G.planar && G.normal.dot(F.normal) > 0.9999) s += G.area; return s; };
    flats.sort((a, b) => { const d = b.normal.dot(look) - a.normal.dot(look); return Math.abs(d) > 0.5 ? d : weight(b) - weight(a); }); return { ...ref, up: flats[0].normal.toArray() };
  }
  /** Clicks on one face can mean different recesses, so two clicks there only count as the same item if they mean the same outline. */
  sameShape(a, b, type) {
    const onBody = (r) => r.t === 'face' || r.t === 'edge'; if (!onBody(a) || !onBody(b)) return this.app.refEq(a, b);
    if (type === 'drill') { const A = this.holeAt(a), B = this.holeAt(b); return !!A && !!B && A.center.clone().sub(B.center).cross(A.axis).length() < 0.01; }
    try { return sameLoop(this.source(a, type).path.pts, this.source(b, type).path.pts); } catch { return this.app.refEq(a, b); }
  }
  // ---------- stock ----------
  /** The part's bounding box in machine coordinates: its solid bodies, or else its sketches with the sheet thickness below them. */
  partBox(axes, s) {
    const ctx = this.app.ctx; let box = null; const grow = (b) => { if (!b) return; if (!box) box = { ...b }; else { box.x0 = Math.min(box.x0, b.x0); box.x1 = Math.max(box.x1, b.x1); box.y0 = Math.min(box.y0, b.y0); box.y1 = Math.max(box.y1, b.y1); box.z0 = Math.min(box.z0, b.z0); box.z1 = Math.max(box.z1, b.z1); } };
    for (const b of ctx?.bodies || []) if (!b.hidden && b.geom?.attributes?.position) grow(boxOf(b.geom.attributes.position.array, axes)); if (box) return { box, solid: true };
    for (const S of ctx?.sketches?.values() || []) { const B = S.bbox; if (!B) continue; const f = []; for (const x of [B.min.x, B.max.x]) for (const y of [B.min.y, B.max.y]) for (const z of [B.min.z, B.max.z]) f.push(x, y, z); grow(boxOf(f, axes)); }
    if (box) box.z0 = box.z1 - (s.sheetT || 10); return { box, solid: false };
  }
  /** Everything about a stock setting: machine axes, part and stock boxes, work zero, the machine frame (origin at the work zero). Heights are relative to the work zero. */
  stockGeo(s) {
    const axes = machineAxes(UP_DIRECTIONS[s.up] || UP_DIRECTIONS['+Z']); const pb = this.partBox(axes, s); const box = stockBox(pb.box, s); const problem = stockProblem(pb.box, box); if (!box) return { problem, solid: pb.solid };
    const zero = zeroOf(box, s); const V = (a) => new THREE.Vector3(...a); const o = V(axes.x).multiplyScalar(zero[0]).add(V(axes.y).multiplyScalar(zero[1])).add(V(axes.n).multiplyScalar(zero[2]));
    return { axes, part: pb.box, box, zero, solid: pb.solid, problem, frame: new Frame(o, V(axes.x), V(axes.y), V(axes.n)), top: box.z1 - zero[2], partTop: pb.box.z1 - zero[2] };
  }
  /** Heights and work zero for the toolpaths and program: with a stock, the clearance is above the block top and X0 Y0 is the stock's work zero. */
  jobFor(st, s = this.data.stock) {
    const D = this.data; if (!st?.frame || !s) return { ...D.job };
    return { ...D.job, clearance: st.top + D.job.clearance, originX: 0, originY: 0, notes: [`Stock: ${s.type} ${fmtBox(st.box)}, ${s.material}`, `Work zero: ${s.zero}, ${s.level.toLowerCase()} of the stock`] };
  }
  openStock() { if (this.app.doc._needsRebuild) { this.app.ensureBuilt().then(() => this.openStock()); return; } /* plan 4.2.3 */
    const A = this.app; const D = this.data; if (A.edit) A.exitSketch(true); if (A.ribbon.tab !== 'CAM') A.ribbon.setTab('CAM'); const self = this;
    const pts = []; for (const b of A.ctx?.bodies || []) if (!b.hidden && b.geom?.attributes?.position) { const P = b.geom.attributes.position.array; for (let i = 0; i < P.length; i += 9) pts.push(P[i], P[i + 1], P[i + 2]); }
    const v = { ...DEFAULT_STOCK, ...(D.stock || { up: pts.length ? thinnestUp(pts) : '+Z' }) }; if (!D.stock && !pts.length) v.type = 'Sheet';
    const geo = (p) => this.stockGeo(p); const info = (p) => { const g = geo(p); if (!g.box) return esc(g.problem || ''); const P = (b) => fmtBox(b); return `Part ${P(g.part)}<br>${p.type === 'Block' ? 'Block' : 'Sheet'} ${P(g.box)}` + (g.problem ? `<br><b>${esc(g.problem)}</b>` : '') + (p.type === 'Block' && g.top - g.partTop > 1e-6 ? `<br>${(g.top - g.partTop).toFixed(2)} mm above the part top` : ''); };
    const keys = Object.keys(DEFAULT_STOCK); const pick = (p) => Object.fromEntries(keys.map((k) => [k, p[k]]));
    const blockOff = (q) => q.type === 'Block' && q.size !== 'Fixed size'; const fixed = (q) => q.type === 'Block' && q.size === 'Fixed size';
    A.openCmdPM({ title: 'Stock', icon: 'camStock', values: v, message: 'Set the material the part is cut from before adding operations.',
      preview: (p) => { self.previewStock = pick(p); self.dirty = true; A.redraw(); }, cancel: () => { self.previewStock = null; self.dirty = true; A.redraw(); },
      schema: () => [
        { title: 'Material', fields: [{ type: 'combo', key: 'type', label: 'Stock', options: ['Block', 'Sheet'] }, { type: 'info', text: (q) => (q.type === 'Block' ? 'A piece bigger than the part, with extra material around it.' : 'Plywood, sheet metal or plate already at thickness: the part\'s own outline and thickness, nothing to face.') }, { type: 'combo', key: 'material', label: 'Material', options: Object.keys(MATERIALS) }, { type: 'combo', key: 'up', label: 'Up on the machine', options: Object.keys(UP_DIRECTIONS) }] },
        { title: 'Block Size', when: (q) => q.type === 'Block', fields: [{ type: 'combo', key: 'size', label: 'Size', options: ['Offsets around the part', 'Fixed size'] },
          { type: 'num', key: 'xp', unit: 'mm', label: '+X (right)', min: 0, when: blockOff }, { type: 'num', key: 'xn', unit: 'mm', label: '-X (left)', min: 0, when: blockOff }, { type: 'num', key: 'yp', unit: 'mm', label: '+Y (back)', min: 0, when: blockOff }, { type: 'num', key: 'yn', unit: 'mm', label: '-Y (front)', min: 0, when: blockOff },
          { type: 'num', key: 'lx', unit: 'mm', label: 'Length X', min: 0.1, when: fixed }, { type: 'num', key: 'ly', unit: 'mm', label: 'Width Y', min: 0.1, when: fixed }, { type: 'num', key: 'lz', unit: 'mm', label: 'Height Z', min: 0.1, when: fixed },
          { type: 'num', key: 'top', unit: 'mm', label: 'Top (above part)', min: 0 }, { type: 'num', key: 'bottom', unit: 'mm', label: 'Bottom (below part)', min: 0, when: blockOff }] },
        { title: 'Sheet', when: () => !geo(v).solid, fields: [{ type: 'num', key: 'sheetT', unit: 'mm', label: 'Thickness', min: 0.1 }, { type: 'info', text: 'There is no solid body, so the stock is sized on the sketches, with this thickness below them.' }] },
        { title: 'Work Zero (X0 Y0 Z0)', fields: [{ type: 'combo', key: 'zero', label: 'Point', options: [...Object.keys(ZERO_POINTS), 'Part origin'] }, { type: 'combo', key: 'level', label: 'On the', options: ['Top', 'Bottom'] }, { type: 'info', text: 'Where the program counts from: touch off the tool here on the machine. Front is the side facing you, low Y.' }] },
        { title: 'Facing', when: (q) => q.type === 'Block', fields: [{ type: 'check', key: 'face', label: 'Face the top (adds a Facing operation)' }] },
        { title: 'Result', fields: [{ type: 'info', text: (q) => info(q) }] },
      ],
      ok: (p) => {
        const g = geo(p); if (!g.box || g.problem) { A.pm.setError(g.problem); return false; } self.doc.pushUndo('Stock'); const was = D.stock?.material; D.stock = pick(p); if (was !== p.material && CUTTING[p.material]) toast(`Tool List > Use Suggested Values gives feeds and speeds for ${p.material}`, 3500);
        const wantFace = p.type === 'Block' && p.face && g.top - g.partTop > 1e-6; const has = D.ops.some((o) => o.type === 'face');
        if (wantFace && !has) { D.ops.unshift({ type: 'face', name: 'Facing 1', refs: [], tool: D.tools[0].id, depth: 0, start: 0, allow: 0, strategy: 'Linear', stepover: 75 }); D.nextOp++; }
        if (!wantFace && has) D.ops = D.ops.filter((o) => o.type !== 'face');
        self.previewStock = null; self.dirty = true; A.tree.render(); A.ribbon.render(); A.autosave(); A.redraw(); return true;
      } });
    A.preview?.();
  }
  drawStock(g) {
    const s = this.previewStock || this.doc.cam?.stock; if (!s) return; const st = this.previewStock ? this.stockGeo(s) : (this.dirty ? (this.update(true), this.stock) : this.stock); if (!st?.box) return;
    const vp = this.app.vp; const { axes, box: b, zero } = st; const W = (x, y, z) => vp.project(new THREE.Vector3(...axes.x).multiplyScalar(x).add(new THREE.Vector3(...axes.y).multiplyScalar(y)).add(new THREE.Vector3(...axes.n).multiplyScalar(z)));
    const c = [[b.x0, b.y0], [b.x1, b.y0], [b.x1, b.y1], [b.x0, b.y1]]; const lo = c.map(([x, y]) => W(x, y, b.z0)), hi = c.map(([x, y]) => W(x, y, b.z1)); const col = MATERIALS[s.material] || '#b4b4b4';
    g.save(); g.fillStyle = col + '30'; g.strokeStyle = col; g.lineWidth = 1.5; const quad = (q) => { g.beginPath(); g.moveTo(q[0][0], q[0][1]); for (const p of q.slice(1)) g.lineTo(p[0], p[1]); g.closePath(); g.fill(); g.stroke(); };
    quad(hi); quad(lo); for (let i = 0; i < 4; i++) quad([lo[i], lo[(i + 1) % 4], hi[(i + 1) % 4], hi[i]]);
    const o = W(...zero); const L = 34 * vp.wpp(); const ax = [[[L, 0, 0], '#d23b2c', 'X'], [[0, L, 0], '#2a9d3c', 'Y'], [[0, 0, L], '#1f6fff', 'Z']]; g.lineWidth = 2; g.font = 'bold 11px Arial';
    for (const [d, cc, t] of ax) { const e = W(zero[0] + d[0], zero[1] + d[1], zero[2] + d[2]); g.strokeStyle = cc; g.fillStyle = cc; g.beginPath(); g.moveTo(o[0], o[1]); g.lineTo(e[0], e[1]); g.stroke(); g.fillText(t, e[0] + 3, e[1] - 3); }
    g.fillStyle = '#2b3442'; g.beginPath(); g.arc(o[0], o[1], 3.5, 0, 7); g.fill(); g.fillText('X0 Y0 Z0', o[0] + 6, o[1] + 14); g.restore();
  }

  /** Rebuild every operation from its references. The first operation's plane is the machine's XY plane.
   *  With `later` (drawing, the tree, a preview), a long toolpath is computed in the background and its result is
   *  { moves: [], pending: true } until then (plan 5.4.1); without, every result is complete when this returns. */
  update(later = false) {
    this.dirty = false; const D = this.data; const buildOperation = (o, t, j) => this.paths.get(o, t, j, later); let frame = null; this.frame = null;
    const st = D.stock ? this.stockGeo(D.stock) : null; this.stock = st; if (st?.frame) { frame = st.frame; this.frame = frame; }
    const faced = D.ops.some((o) => o.type === 'face'); const job = this.jobFor(st);
    for (const op of D.ops) {
      const tool = D.tools.find((t) => t.id === op.tool) || D.tools[0]; let inp;
      try {
        if (st?.problem) throw new Error(st.problem);
        if (op.type === 'face') {
          if (!st || D.stock.type !== 'Block') throw new Error('Facing needs a block: set Stock to Block'); const depth = st.top - st.partTop; if (depth < 1e-6) throw new Error('The block top is level with the part: there is nothing to face');
          op.result = buildOperation({ ...op, top: st.top, depth, start: 0, loops: [faceLoop(st.box, st.zero, tool.d)] }, tool, job); continue;
        }
        if (!op.refs.length) throw new Error(TYPES[op.type].msg); const srcs = [];
        for (const r of op.refs) { srcs.push(this.source(r, op.type)); if (!frame) { frame = srcs[0].frame; this.frame = frame; } } // later selections follow the first one's direction
        const map = (s, pts) => pts.map((q) => frame.to2(s.frame.to3(q))); const top = srcs[0].frame.o.clone().sub(frame.o).dot(frame.n);
        for (const s of srcs) { if (s.frame.n.dot(frame.n) < 0.9999) throw new Error(st ? 'This selection does not face up on the machine: check "Up on the machine" in Stock' : 'This selection is not on the same machining side as the first operation'); if (Math.abs(s.frame.o.clone().sub(frame.o).dot(frame.n) - top) > 1e-4) throw new Error('All selections of one operation must be at the same height'); }
        inp = { ...op, top, loops: [], islands: [], paths: [], points: [] };
        for (const s of srcs) { if (s.points) inp.points.push(...map(s, s.points)); if (s.path) { const pts = map(s, s.path.pts); if (op.type === 'engrave') inp.paths.push({ pts, closed: s.path.closed }); else if (!s.path.closed) throw new Error('This operation needs a closed shape. One selection is open: look for a gap in the sketch'); else inp.loops.push(pts); } }
        { const pts = []; for (const q of inp.points) if (!pts.some((u) => Math.hypot(u[0] - q[0], u[1] - q[1]) < 0.01)) pts.push(q); inp.points = pts; }
        { const uniq = []; for (const l of inp.loops) if (!uniq.some((u) => sameLoop(u, l))) uniq.push(l); inp.loops = uniq; }
        { const same = (a, b) => a.length === b.length && a.every((q, i) => Math.hypot(q[0] - b[i][0], q[1] - b[i][1]) < 0.01); const uniq = []; for (const p of inp.paths) if (!uniq.some((u) => u.closed === p.closed && (p.closed ? sameLoop(u.pts, p.pts) : same(u.pts, p.pts) || same(u.pts, p.pts.slice().reverse())))) uniq.push(p); inp.paths = uniq; } // two segments of one chain give the same path
        if (op.type === 'pocket') { const sorted = inp.loops.slice().sort((a, b) => Math.abs(signedArea(b)) - Math.abs(signedArea(a))); const outers = [], isl = []; for (const l of sorted) (outers.some((o) => pointInLoop(l[0], o)) ? isl : outers).push(l); inp.loops = outers; inp.islands = isl; for (const s of srcs) for (const l of s.islands || []) inp.islands.push(map(s, l)); }
        if (op.type === 'hole' || op.type === 'part') { /* every selected shape is cut on its own */ }
        let start = op.start || 0; if (st && !faced && Math.abs(top - st.partTop) < 1e-4 && st.top > st.partTop + 1e-6) start -= st.top - st.partTop; // not faced: cut from the block top
        op.result = buildOperation({ ...inp, start, allow: op.allow || 0, tabs: op.tabsOn && (op.type === 'part' || op.type === 'hole') ? { count: op.tabCount, width: op.tabW, height: op.tabH } : null }, tool, job);
      } catch (e) { op.result = { moves: [], error: e.message }; }
    }
    this.ordered = orderOperations(D.ops);
    if (later) { const wanted = new Set(this.doc._camNeed || []); /* what ready() waits for, of this document only: with one list for all, the box of another document's toolpath showed here (Windows 22b) */ for (const o of [...D.ops, this.preview]) if (o?.result?.pending) wanted.add(o.result.sig); const X = this.app.ctx; if (X && (X._placeholder || (X.doc && X.doc !== this.doc))) for (const x of this.doc._camWanted || []) wanted.add(x); /* back in front, its part not here yet: nothing can be told from its operations */ this.doc._camWanted = new Set(wanted); /* another open document's toolpath goes on while this one is in front (it was stopped and started again, Windows 21i) */ for (const d of this.app.docs?.list || []) if (d !== this.doc) for (const s of d._camWanted || []) wanted.add(s); this.paths.want(wanted); this._box(); if (!this.paths.busy && this._waits?.length) { const w = this._waits; this._waits = []; w.forEach((f) => f()); } /* the document waited for was closed */ }
  }
  /** Every toolpath complete, the long ones computed in the background. False when the person pressed Cancel or went to another document. `extra`: an operation not in the list yet. */
  async ready(extra = null) {
    const doc = this.doc; if (this.paths.stopped.size) { this.paths.retry(); this.dirty = true; this.app.tree?.render?.(); } /* a stopped one loses its warning */
    for (;;) {
      if (this.app.current) { try { await this.app.current(); } catch (e) { toast(e.message, 6000); return false; } if (this.doc !== doc) return false; } /* from the part as it is now, not the one before a rebuild still running */
      const D = this.data, keep = D.ops; if (extra) D.ops = [...keep, extra]; let ops; try { this.update(true); ops = D.ops; } finally { D.ops = keep; }
      if (ops.some((o) => o.result?.stopped)) return false; const left = ops.filter((o) => o.result?.pending).map((o) => o.result.sig); if (!left.length) return true;
      const need = (doc._camNeed ||= new Set()); left.forEach((x) => need.add(x)); await new Promise((res) => (this._waits ||= []).push(res)); left.forEach((x) => need.delete(x)); if (this.doc !== doc) return false;
    }
  }
  /** A toolpath computed in the background is there (or was stopped): shown, and whoever waits goes on. */
  _pathDone() {
    const A = this.app; this.dirty = true; this._box(); if (this.preview && A.cmdPM) A.preview?.(); else if (!this.doc?.isAssembly) A.tree?.render?.(); A.redraw?.();
    const w = this._waits || []; this._waits = []; w.forEach((f) => f());
  }
  /** The open document whose toolpath is being computed. */
  _owner() { const s = this.paths.running?.sig; return [this.doc, ...(this.app.docs?.list || [])].find((d) => d?._camWanted?.has(s)) || this.doc; }
  /** The box with Cancel while toolpaths are computed in the background for over a second. */
  _box() {
    const B = this._pbox, busy = this.paths.busy; if (!busy) { clearTimeout(this._boxT); this._boxT = null; } if (B && (!busy || B.el._doc !== this._owner())) { clearInterval(B.iv); B.el.remove(); this._pbox = null; } if (!busy) return;
    if (this._pbox || this._boxT) return; const doc = this._owner(); if (doc !== this.doc) return; /* only on the document it is for */
    this._boxT = setTimeout(() => { this._boxT = null; if (!this.paths.busy || this.doc !== doc || this._owner() !== doc) return; const say = (s) => { const n = this.paths.queue.size; return `computing ${this.paths.running?.name || 'a toolpath'}${n ? `, ${n} more after it` : ''} (${s + 1} s)`; };
      this._pbox = this.app._progressBox(doc, 'Computing toolpaths', true, { cancel: () => this.paths.cancel(), idle: say }); this._pbox.setId(0); }, 1000);
  }
  to3(m) { return this.frame.to3([m.x, m.y]).addScaledVector(this.frame.n, m.z); }

  // ---------- drawing ----------
  active() { return !this.doc.isAssembly && (this.doc.cam?.ops.length || this.doc.cam?.stock) && (this.app.ribbon.tab === 'CAM' || this.sim); }
  draw(g) {
    if (this.preview) { this.drawOps(g, [this.preview], this.preview.tool); }
    if (this.previewStock || this.active()) this.drawStock(g);
    if (this.active()) { if (this.dirty) this.update(true); if (this.frame) { if (this.sim) { this.drawSim(g); return; } this.drawOps(g, this.ordered.filter((o) => o !== this.editing && !(this.previewStock && o.type === 'face'))); } }
    if (this.previewStock) this.drawFacePreview(g); // the open Stock panel shows its own Facing, ticked or not, before OK
  }
  /** The Facing the open Stock panel would make, drawn on its block: also when there is no Facing operation yet. */
  drawFacePreview(g) {
    const s = this.previewStock; if (s.type !== 'Block' || !s.face) return; const st = this.stockGeo(s); if (!st?.box || st.problem || !st.frame || st.top - st.partTop < 1e-6) return;
    const D = this.data; const old = D.ops.find((o) => o.type === 'face'); const tool = D.tools.find((t) => t.id === old?.tool) || D.tools[0]; let result;
    try { result = this.paths.get({ type: 'face', stepover: 75, strategy: 'Linear', allow: 0, ...(old || {}), top: st.top, depth: st.top - st.partTop, start: 0, loops: [faceLoop(st.box, st.zero, tool.d)] }, tool, this.jobFor(st, s)); } catch { return; }
    const keep = this.frame; this.frame = st.frame; try { this.drawOps(g, [{ type: 'face', tool: tool.id, result }]); } finally { this.frame = keep; }
  }
  drawOps(g, ops) {
    if (!this.frame && this.dirty) this.update(true); const vp = this.app.vp; const tools = this.data.tools; if (!this.frame) return;
    for (const o of ops) {
      const mv = o.result?.moves || []; if (mv.length < 2) continue; const tool = tools.find((t) => t.id === o.tool) || tools[0]; const w = Math.max(1, tool.d / vp.wpp());
      g.save(); g.lineCap = 'round'; g.lineJoin = 'round'; g.strokeStyle = 'rgba(245, 205, 60, .38)'; g.lineWidth = w; g.beginPath();
      const Q = mv.map((m) => vp.project(this.to3(m))); this.trace(g, mv, Q); g.stroke();
      g.lineWidth = 1; g.strokeStyle = '#1f6fff'; g.beginPath(); this.trace(g, mv, Q); g.stroke(); g.restore();
    }
  }
  /** The cutting moves (or the rapids) up to move `n`, each run as one joined line: much quicker to draw than a line per move. */
  trace(g, mv, Q, n = mv.length, rapids = false) { let on = false; for (let i = 1; i < n; i++) { if ((mv[i].k === 'rapid') !== rapids) { on = false; continue; } if (!on) { g.moveTo(Q[i - 1][0], Q[i - 1][1]); on = true; } g.lineTo(Q[i][0], Q[i][1]); } }
  drawSim(g) {
    const S = this.sim; const vp = this.app.vp; const P = (m) => vp.project(this.to3(m)); const tool = (o) => this.data.tools.find((t) => t.id === o.tool) || this.data.tools[0]; let n = 0, here = null, hereTool = null;
    g.save(); g.lineCap = 'round'; g.lineJoin = 'round';
    for (const o of this.ordered) {
      const mv = o.result?.moves || []; const Q = mv.map(P); const w = Math.max(1, tool(o).d / vp.wpp()); g.strokeStyle = 'rgba(190, 195, 205, .7)'; g.lineWidth = 1; g.setLineDash([]); g.beginPath(); this.trace(g, mv, Q); g.stroke();
      const avail = Math.max(0, S.pos - n); const cnt = Math.min(mv.length, Math.ceil(avail)); g.strokeStyle = 'rgba(245, 190, 40, .55)'; g.lineWidth = w; g.beginPath(); this.trace(g, mv, Q, cnt); g.stroke();
      if (S.rapids) { g.strokeStyle = '#d23b2c'; g.lineWidth = 1; g.setLineDash([5, 4]); g.beginPath(); this.trace(g, mv, Q, mv.length, true); g.stroke(); g.setLineDash([]); }
      g.strokeStyle = '#1f6fff'; g.lineWidth = 1; g.beginPath(); this.trace(g, mv, Q, cnt); g.stroke();
      if (cnt > 0 && avail <= mv.length && !here) { here = mv[Math.max(0, cnt - 1)]; hereTool = tool(o); } n += mv.length;
    }
    if (!here) { const lo = this.ordered[this.ordered.length - 1]; here = lo?.result?.moves?.at(-1); hereTool = lo && tool(lo); }
    if (here) { const s = P(here); const r = Math.max(3, hereTool.d / vp.wpp() / 2); g.fillStyle = 'rgba(210, 59, 44, .35)'; g.strokeStyle = '#d23b2c'; g.lineWidth = 1.5; g.beginPath(); g.arc(s[0], s[1], r, 0, 7); g.fill(); g.stroke(); S.here = here; }
    g.restore();
  }

  // ---------- operation panel ----------
  fields(type) {
    const toolNames = this.data.tools.map((t) => t.name); const common = { title: 'Cutting', fields: [{ type: 'combo', key: 'toolName', options: toolNames, label: 'Tool' }, { type: 'num', key: 'depth', unit: 'mm', label: 'Cutting depth', min: 0.001 }, { type: 'num', key: 'start', unit: 'mm', label: 'Start depth', min: 0 }] }; const groups = [common];
    if (type === 'part' || type === 'hole') { common.fields.push({ type: 'num', key: 'allow', unit: 'mm', label: 'Finishing allowance', min: 0 }); groups.push({ title: 'Holding Tabs', check: 'tabsOn', collapsed: false, fields: [{ type: 'int', key: 'tabCount', label: 'Count', min: 1 }, { type: 'num', key: 'tabW', unit: 'mm', label: 'Width', min: 0.1 }, { type: 'num', key: 'tabH', unit: 'mm', label: 'Height', min: 0.1 }] }); }
    if (type === 'pocket') { common.fields.push({ type: 'num', key: 'allow', unit: 'mm', label: 'Finishing allowance', min: 0 }); groups.push({ title: 'Pocketing', fields: [{ type: 'combo', key: 'strategy', options: ['Linear', 'Contour'], label: 'Strategy' }, { type: 'int', key: 'stepover', label: 'Stepover %', min: 5, max: 95 }] }); }
    if (type === 'engrave') groups.push({ title: 'Alignment', fields: [{ type: 'combo', key: 'side', options: ['Centered', 'Left', 'Right'], label: 'Tool position' }] });
    return groups;
  }
  openOp(type, edit) { if (this.app.doc._needsRebuild) { this.app.ensureBuilt().then(() => this.openOp(type, edit)); return; }
    const A = this.app; const D = this.data; const T = TYPES[type]; if (A.edit) A.exitSketch(true); const filter = type === 'drill' ? ['skent', 'skpt', 'edge', 'face', 'visibleSketches'] : type === 'engrave' ? ['skent'] : type === 'pocket' ? ['skent', 'edge', 'planarFace', 'visibleSketches'] : ['skent', 'planarFace']; if (A.ribbon.tab !== 'CAM') A.ribbon.setTab('CAM');
    const toolOf = (id) => D.tools.find((t) => t.id === id) || D.tools[0]; const pre = edit ? edit.refs : A.selection.filter((r) => r.t === 'skent' || r.t === 'skpt' || (r.t === 'face' && filter.includes('planarFace')));
    this.paths.retry(); if (this.dirty) this.update(true); const st = this.stock?.box ? this.stock : null; const tall = st ? +(st.partTop - (st.part.z0 - st.zero[2])).toFixed(4) : null; // with a stock, cut-outs and holes go through the part by default
    const v = { refs: pre.slice(), toolName: toolOf(edit?.tool).name, depth: edit?.depth ?? (tall && ['part', 'hole', 'drill'].includes(type) ? tall : Math.min(this.lastDepth ?? 5, tall ?? Infinity)), start: edit?.start ?? 0, allow: edit?.allow ?? 0, tabsOn: edit?.tabsOn ?? false, tabCount: edit?.tabCount ?? 4, tabW: edit?.tabW ?? 5, tabH: edit?.tabH ?? 1, strategy: edit?.strategy ?? 'Linear', stepover: edit?.stepover ?? 75, side: edit?.side ?? 'Centered' };
    const make = (p) => ({ type, name: edit?.name || `${T.title} ${D.ops.filter((o) => o.type === type).length + 1}`, refs: (p.refs || []).map((r) => JSON.parse(JSON.stringify(r))), tool: D.tools.find((t) => t.name === p.toolName)?.id ?? D.tools[0].id, depth: p.depth, start: p.start, allow: p.allow, tabsOn: p.tabsOn, tabCount: p.tabCount, tabW: p.tabW, tabH: p.tabH, strategy: p.strategy, stepover: p.stepover, side: p.side });
    this.editing = edit || null; const self = this;
    const refresh = (p) => { const trial = make(p); const list = D.ops; const keep = D.ops.slice(); const at = edit ? keep.indexOf(edit) : keep.length; const tmp = keep.slice(); tmp[at] = trial; self.preview = trial; D.ops = tmp; self.update(true); D.ops = list; A.pm.setError(trial.result?.error && (p.refs?.length || type === 'face') ? trial.result.error : null); A.redraw(); };
    A.openCmdPM({ title: edit ? edit.name : T.title, icon: T.icon, values: v, message: T.msg, preview: (p) => refresh(p), cancel: () => { self.preview = null; self.editing = null; self.dirty = true; A.redraw(); },
      schema: () => (type === 'face' ? [{ title: 'Cutting', fields: [{ type: 'combo', key: 'toolName', options: D.tools.map((t) => t.name), label: 'Tool' }, { type: 'info', text: 'From the block top down to the part top, set in Stock.' }] }, { title: 'Facing', fields: [{ type: 'int', key: 'stepover', label: 'Stepover %', min: 5, max: 95 }] }]
        : [{ title: 'Shapes', fields: [{ type: 'sel', key: 'refs', filter, icon: T.icon, same: (a, b) => self.sameShape(a, b, type), prepare: (r) => self.prepareRef(r, type) }] }, ...self.fields(type)]),
      ok: (p) => {
        if (!p.refs?.length && type !== 'face') { A.pm.setError(T.msg); return false; } const op = make(p); const tmp = D.ops.slice(); const at = edit ? tmp.indexOf(edit) : tmp.length; tmp[at] = op; const keep = D.ops; D.ops = tmp; self.update(true); D.ops = keep; if (op.result?.error && !op.result.stopped) { A.pm.setError(op.result.error); return false; }
        self.doc.pushUndo(edit ? 'Edit Operation' : T.title); delete op.result; if (edit) Object.assign(edit, op); else { D.ops.push(op); D.nextOp++; } self.lastDepth = p.depth; self.preview = null; self.editing = null; self.dirty = true; A.select([]); A.tree.render(); A.ribbon.render(); A.autosave(); toast(`${op.name} added`); A.redraw(); return true;
      } });
    if (v.refs.length || type === 'face') A.preview();
  }
  renderTree(tree) {
    const ops = this.doc.cam?.ops; const stock = this.doc.cam?.stock; if (!ops?.length && !stock) return; if (this.dirty && this.app.ctx) this.update(true); tree.node({ id: 'camfolder', ico: 'camPart', name: 'CAM Operations', level: 1, kids: true }); if (!tree.open.has('camfolder')) tree.open.add('camfolder');
    if (stock) { const err = this.stock?.problem; const n = tree.node({ id: 'camstock', ico: 'camStock', name: esc(`Stock (${stock.type}, ${stock.material})`), level: 2, cls: err ? 'error' : '', badge: err ? '⚠' : '', onDbl: () => this.openStock(), onCtx: (e) => showMenu([{ label: 'Edit Stock', action: () => this.openStock() }], e.clientX, e.clientY) }); if (err) n.title = err; }
    for (const op of this.ordered || ops) { const err = op.result?.error; const n = tree.node({ id: 'cam' + op.name, ico: TYPES[op.type].icon, name: esc(op.name), level: 2, cls: err ? 'error' : '', badge: err ? '⚠' : '', onDbl: () => this.openOp(op.type, op), onCtx: (e) => this.opMenu(op, e) }); if (err) n.title = err; }
  }
  opMenu(op, e) { showMenu([{ label: 'Edit Operation', action: () => this.openOp(op.type, op) }, '-', { label: 'Delete', icon: 'deleteIcon', action: () => { this.doc.pushUndo('Delete Operation'); this.data.ops = this.data.ops.filter((o) => o !== op); this.dirty = true; this.app.tree.render(); this.app.ribbon.render(); this.app.autosave(); this.app.redraw(); } }], e.clientX, e.clientY); }

  // ---------- tools and setup ----------
  openTools() {
    const A = this.app; const D = this.data; const v = { pick: D.tools[0].name, ...D.tools[0], flutes: D.tools[0].flutes || 2 }; const load = (p, t) => Object.assign(p, { pick: t.name, name: t.name, d: t.d, flutes: t.flutes || 2, zPass: t.zPass, ramp: t.ramp, fxy: t.fxy, fz: t.fz, s: t.s }); const current = (p) => D.tools.find((t) => t.id === p.id) || D.tools[0]; v.id = D.tools[0].id;
    const save = (p) => { const t = current(p); Object.assign(t, { name: (p.name || t.name).trim() || t.name, d: p.d, flutes: Math.max(1, Math.round(p.flutes || 2)), zPass: p.zPass, ramp: p.ramp, fxy: p.fxy, fz: p.fz, s: p.s }); p.pick = t.name; this.dirty = true; A.redraw(); };
    A.openCmdPM({ title: 'Tool List', icon: 'camTools', values: v, message: 'Choose a tool and edit its values.', preview: (p) => save(p), ok: () => { A.autosave(); return true; },
      schema: () => [{ title: 'Tools', fields: [{ type: 'list', items: () => D.tools.map((t) => ({ label: esc(`${t.name}  (Ø${t.d})`), sel: t.id === v.id, onClick: () => { save(v); v.id = t.id; load(v, t); A.pm.render(); } })) }, { type: 'button', label: 'Add Tool', action: () => { save(v); const id = Math.max(...D.tools.map((t) => t.id)) + 1; const t = { ...current(v), id, name: `Tool ${id}` }; D.tools.push(t); v.id = id; load(v, t); A.pm.render(); } }, { type: 'button', label: 'Delete Tool', action: () => { if (D.tools.length < 2) { toast('Keep at least one tool'); return; } if (D.ops.some((o) => o.tool === v.id)) { toast('An operation uses this tool'); return; } D.tools = D.tools.filter((t) => t.id !== v.id); v.id = D.tools[0].id; load(v, D.tools[0]); A.pm.render(); } }] },
        { title: 'Selected Tool', fields: [{ type: 'text', key: 'name', label: 'Name' }, { type: 'num', key: 'd', unit: 'mm', label: 'Diameter', min: 0.01 }, { type: 'num', key: 'zPass', unit: 'mm', label: 'Depth per pass', min: 0.01 }, { type: 'num', key: 'ramp', unit: 'deg', label: 'Ramp angle', min: 1, max: 89 }, { type: 'int', key: 'fxy', label: 'Feed XY mm/min', min: 1 }, { type: 'int', key: 'fz', label: 'Feed Z mm/min', min: 1 }, { type: 'int', key: 's', label: 'Spindle rpm', min: 0 }, { type: 'int', key: 'flutes', label: 'Flutes', min: 1, max: 12 }] },
        { title: 'Suggested Feeds and Speeds', fields: [{ type: 'info', text: (p) => this.suggestText(p) }, { type: 'button', label: 'Use Suggested Values', action: (p) => { const g = this.suggestFor(p); if (!g) { toast(D.stock ? `There is no cutting data for ${D.stock.material}` : 'Set the Stock material first'); return; } Object.assign(p, { s: g.s, fxy: g.fxy, fz: g.fz, zPass: g.zPass, ramp: g.ramp }); save(p); A.pm.render(); toast(`Feeds and speeds for ${D.stock.material} set on ${p.name}`); } }] }] });
  }
  /** Machine limits from CAM Setup (older documents: the defaults). */
  machine() { const j = this.data.job; return { maxRpm: j.maxRpm ?? MACHINE_DEFAULTS.maxRpm, minRpm: j.minRpm ?? MACHINE_DEFAULTS.minRpm, maxFeed: j.maxFeed ?? MACHINE_DEFAULTS.maxFeed }; }
  suggestFor(tool) { const m = this.data.stock?.material; return m ? suggestFeeds(m, tool, this.machine()) : null; }
  suggestText(tool) {
    const D = this.data; if (!D.stock) return 'Set the Stock material first: the suggestions follow it.'; const g = this.suggestFor(tool); if (!g) return `There is no cutting data for ${esc(D.stock.material)}: set the values by hand.`;
    return `For <b>${esc(D.stock.material)}</b>, carbide, Ø${tool.d} with ${g.flutes} flute${g.flutes > 1 ? 's' : ''}:<br>${g.s} rpm, feed XY ${g.fxy}, feed Z ${g.fz} mm/min, ${g.zPass} mm per pass, ramp ${g.ramp}°<br>Chip load ${g.chip} mm per tooth.` + (g.capped ? ` The machine's top speed (${this.machine().maxRpm} rpm) is below the ideal ${g.idealRpm} rpm, so the feed is lower to keep the chip load.` : '') + (g.feedCapped ? ` The feed is held at the machine's top feed (${this.machine().maxFeed} mm/min) instead of ${g.fullFeed}, so the chip load is smaller.` : '') + (() => { const w = limitProblems([{ ...tool, name: 'This tool' }], this.machine()); return w.length ? `<br><b>${w.map(esc).join('<br>')}</b>` : ''; })() + '<br>A starting point: check the first cut and adjust.';
  }
  openSetup() {
    const A = this.app; const D = this.data; const v = { ...this.machine(), ...D.job, ...DEFAULT_POST, ...D.post }; v.preset = presetOf(v); let shown = v.preset;
    const apply = (p) => {
      if (p.preset !== shown && POST_PRESETS[p.preset]) { Object.assign(p, POST_PRESETS[p.preset]); shown = p.preset; setTimeout(() => A.pm?.render(), 0); } // a preset fills the output fields
      else if (p.preset !== 'Custom' || shown !== 'Custom') { const now = presetOf(p); if (now !== p.preset) { p.preset = now; shown = now; } } // an edited preset becomes Custom
      Object.assign(D.job, { clearance: p.clearance, safe: p.safe, climb: p.climb, originX: p.originX, originY: p.originY, maxRpm: p.maxRpm, minRpm: p.minRpm, maxFeed: p.maxFeed }); for (const f of POST_FIELDS) D.post[f] = p[f]; this.dirty = true; A.redraw();
    };
    A.openCmdPM({ title: 'CAM Setup', icon: 'camSetup', values: v, preview: (p) => apply(p), ok: (p) => { if (p.minRpm > 0 && p.maxRpm > 0 && p.minRpm > p.maxRpm) { A.pm.setError(`The lowest spindle speed (${p.minRpm} rpm) is above the top speed (${p.maxRpm} rpm)`); return false; } apply(p); A.autosave(); const w = this.limitWarnings(); if (w.length) toast(`Tools outside the machine limits: ${w.join('; ')}`, 6000); return true; },
      schema: () => [{ title: 'Heights', fields: [{ type: 'num', key: 'clearance', unit: 'mm', label: 'Clearance above stock', min: 0.1 }, { type: 'num', key: 'safe', unit: 'mm', label: 'Fast approach down to', min: 0 }, { type: 'info', text: 'Z zero is the top of the stock, on the plane of the first operation.' }] }, { title: 'Milling', fields: [{ type: 'check', key: 'climb', label: 'Climb milling' }] },
        { title: 'Machine', fields: [{ type: 'int', key: 'maxRpm', label: 'Top spindle speed rpm', min: 0 }, { type: 'int', key: 'minRpm', label: 'Lowest spindle speed rpm', min: 0 }, { type: 'int', key: 'maxFeed', label: 'Top feed mm/min', min: 0 }, { type: 'info', text: 'Suggested feeds and speeds stay inside these. 0 means no limit.' }] },
        { title: 'Work Zero', when: () => !D.stock, fields: [{ type: 'num', key: 'originX', unit: 'mm', label: 'X' }, { type: 'num', key: 'originY', unit: 'mm', label: 'Y' }, { type: 'button', label: 'Lower Left of the Toolpaths', action: async (p) => { if (!(await this.ready()) || !A.cmdPM) return; let x = Infinity, y = Infinity; for (const o of D.ops) for (const m of o.result?.moves || []) { if (m.k === 'rapid') continue; x = Math.min(x, m.x); y = Math.min(y, m.y); } if (isFinite(x)) { p.originX = x; p.originY = y; apply(p); A.pm.render(); } } }] },
        { title: 'Post Processor', fields: [{ type: 'combo', key: 'preset', label: 'Machine control', options: [...Object.keys(POST_PRESETS), 'Custom'] }, { type: 'info', text: 'GRBL: a tool change stops the program (M00) to change the tool by hand. Mach3, Mach4, LinuxCNC and Fanuc: T M06 with G43 tool length. Fanuc: % and O1000, N line numbers, capitals, coolant M08. Check every new program in the air first.' }] },
        { title: 'Program Output', collapsed: true, fields: [{ type: 'check', key: 'useArcs', label: 'Use arcs (G02/G03)' }, { type: 'text', key: 'extension', label: 'File extension' }, { type: 'int', key: 'decimals', label: 'Decimals', min: 1, max: 6 }, { type: 'check', key: 'lineNumbers', label: 'Line numbers (N10, N20…)' }, { type: 'text', key: 'programNumber', label: 'Program number (e.g. O1000)' }, { type: 'check', key: 'percent', label: '% at start and end' }, { type: 'check', key: 'upper', label: 'All capitals' }, { type: 'text', multiline: true, key: 'start', label: 'Program start' }, { type: 'text', multiline: true, key: 'end', label: 'Program end' }, { type: 'text', multiline: true, key: 'toolChange', label: 'Tool change' }, { type: 'info', text: '&lt;s&gt; spindle speed, &lt;t&gt; tool number, &lt;n&gt; tool name, &lt;f&gt; feed, &lt;c&gt; clearance height.' }] }] });
  }

  // ---------- simulation and output ----------
  errors() { return this.data.ops.filter((o) => o.result?.error).map((o) => `${o.name}: ${o.result.error}`); }
  /** The tools the operations use whose speed or feeds are outside CAM Setup > Machine. */
  limitWarnings() { const D = this.data; const used = D.tools.filter((t) => D.ops.some((o) => (o.tool ?? D.tools[0].id) === t.id)); return limitProblems(used, this.machine()); }
  async openSim() { if (!(await this.ready())) return;
    const A = this.app; this.update(); const D = this.data; const total = this.ordered.reduce((s, o) => s + (o.result?.moves?.length || 0), 0); const S = (this.sim = { pos: total, rapids: true, playing: false }); const v = { speed: '10x', rapids: true };
    const stop = () => { S.playing = false; cancelAnimationFrame(S.raf); };
    const tick = (t0) => { if (!S.playing) return; const tool = (o) => D.tools.find((x) => x.id === o.tool) || D.tools[0]; const dt = (performance.now() - t0) / 60000 * parseFloat(v.speed); let left = dt; let n = 0; let p = S.pos; for (const o of this.ordered) { const mv = o.result?.moves || []; for (let i = 0; i < mv.length; i++, n++) { if (n < Math.floor(p) || i === 0) continue; const need = moveTime(mv[i - 1], mv[i], tool(o)); if (left < need) { n = -1; break; } left -= need; p = n + 1; } if (n < 0) break; } S.pos = Math.max(p, S.pos + 0.0001); if (S.slider) S.slider.value = S.pos; A.redraw(); if (S.pos >= total) { stop(); return; } const now = performance.now(); S.raf = requestAnimationFrame(() => tick(now)); };
    A.openCmdPM({ title: 'Simulate', icon: 'camSim', values: v, message: () => `Machining time about ${formatTime(programTime(this.ordered, D.tools))}.`, preview: (p) => { S.rapids = p.rapids; A.redraw(); }, ok: () => { stop(); this.sim = null; A.redraw(); return true; }, cancel: () => { stop(); this.sim = null; A.redraw(); },
      schema: () => [{ title: 'Playback', fields: [{ type: 'custom', render: () => { const w = document.createElement('div'); w.className = 'cam-sim'; const r = document.createElement('input'); r.type = 'range'; r.min = 0; r.max = total; r.step = 1; r.value = S.pos; r.oninput = () => { stop(); S.pos = +r.value; A.redraw(); }; S.slider = r; const b = document.createElement('button'); b.className = 'pm-button'; b.textContent = 'Play'; b.onclick = () => { if (S.pos >= total) { S.pos = 0; r.value = 0; } S.playing = !S.playing; b.textContent = S.playing ? 'Pause' : 'Play'; if (S.playing) tick(performance.now()); }; w.append(r, b); return w; } }, { type: 'combo', key: 'speed', options: ['1x', '10x', '50x', '200x'], label: 'Speed' }, { type: 'check', key: 'rapids', label: 'Show rapid moves' }] },
        { title: 'Operations in Order', fields: [{ type: 'list', items: () => this.ordered.map((o, i) => ({ label: esc(`${i + 1}. ${o.name}`) + (o.result?.error ? ' ⚠' : ''), onClick: () => { let n = 0; for (const q of this.ordered) { if (q === o) break; n += q.result?.moves?.length || 0; } stop(); S.pos = n; if (S.slider) S.slider.value = n; A.redraw(); } })) }] }] });
    A.redraw();
  }
  program() { this.update(); const job = this.jobFor(this.stock); const w = this.limitWarnings(); if (w.length) job.notes = [...(job.notes || []), ...w.map((x) => `WARNING: ${x}`)]; return writeGcode(this.ordered.filter((o) => !o.result?.error), this.data.tools, job, this.data.post, this.doc.name || 'Part'); }
  async saveProgram() { if (!(await this.ready())) return;
    this.update(); const errs = this.errors(); if (errs.length) { alertBox('Save G-code', `These operations have errors and cannot be written:<br>${errs.map(esc).join('<br>')}`, 'error'); return; }
    const warn = this.limitWarnings(); if (warn.length) { const go = await dialog({ title: 'Save G-code', icon: 'warning', width: 470, body: `These tools are outside the machine limits in CAM Setup &gt; Machine:<br><br>${warn.map(esc).join('<br>')}<br><br>Change them in Tool List (Use Suggested Values keeps inside the limits), or save as it is.`, buttons: [{ label: 'Cancel', value: false, def: true }, { label: 'Save Anyway', value: true }] }); if (!go) return; }
    const text = this.program(); const name = `${this.doc.name || 'Part'}.${(this.data.post.extension || 'nc').replace(/^\./, '')}`; const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([text], { type: 'text/plain' })); a.download = name; document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 4000);
    toast(`Saved ${name}. Check it in the air before cutting.`, 4000);
  }
}
