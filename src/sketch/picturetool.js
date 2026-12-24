// Sketch Picture: put a photo or drawing on the sketch plane to trace over, and scale it by matching points on it to sketch points.
import { Tool } from './tools.js';
import { scr, caught } from './draw.js';
import { registerPictures, pictureData, newPictureId, readPictureFile, placePicture, picValues, picWithValue, picLocal, picPoint, picInside, picCorners, fitPicture } from './pictures.js';

const MATCH_HELP = ['Click a point on the <b>picture</b> (1).', 'Now click the <b>sketch</b> point it belongs on (1).'];

export class PictureTool extends Tool {
  constructor(app, at) {
    super(app); this.name = 'Sketch Picture'; this.icon = 'picture'; this.cur = at ?? this.sk.pics.length - 1; this.match = false; this.pairs = []; this.half = null; this.drag = null;
    this.p = { x: 0, y: 0, w: 0, h: 0, ang: 0, clear: 50, keep: true, stretch: false }; this.sync();
    if (this.cur < 0) this.choose(false); /* straight to the file window, as SOLIDWORKS does */
  }
  get pic() { return this.sk.pics[this.cur] || null; }
  sync() { const P = this.pic; if (!P) return; Object.assign(this.p, picValues(P), { clear: Math.round((P.clear ?? 0.5) * 100) }); }
  pm() {
    const has = () => !!this.pic;
    return { title: 'Sketch Picture', icon: 'picture', values: this.p,
      message: () => (!has() ? 'Choose a picture to put on the sketch plane.' : this.match ? 'Match points: click a point on the picture, then the sketch point it belongs on. Two pairs scale, turn and move the picture; a third can also stretch it.' : 'Drag the picture to move it, or set its size below. To scale it to the sketch, draw a line of known length (or points a known distance apart) and use Match Points.'),
      schema: () => [
        { title: 'Picture', fields: [{ type: 'button', label: has() ? 'Change Picture...' : 'Choose Picture...', action: () => this.choose(has()) }, ...(has() ? [{ type: 'button', label: 'Insert Another...', action: () => this.choose(false) }, ...(this.sk.pics.length > 1 ? [{ type: 'button', label: 'Next Picture', action: () => { this.cur = (this.cur + 1) % this.sk.pics.length; this.stopMatch(); this.sync(); this.app.pm.render(); this.app.redraw(); } }] : []), { type: 'button', label: 'Hide Picture', action: () => this.hide() }, { type: 'button', label: 'Delete Picture', action: () => this.remove() }] : [])] },
        ...(has() ? [
          { title: 'Match Points', fields: [
            { type: 'info', text: () => (this.match ? `${this.pairs.length} pair${this.pairs.length === 1 ? '' : 's'} matched. ${MATCH_HELP[this.half ? 1 : 0].replace('(1)', `(${this.pairs.length + 1})`)}` : 'Line up points on the picture with sketch points whose distance you know.') },
            { type: 'button', label: this.match ? 'Start Again' : 'Match Points...', action: () => { this.match = true; this.pairs = []; this.half = null; this.app.pm.render(); this.app.redraw(); } },
            ...(this.match ? [{ type: 'check', key: 'stretch', label: 'With 3 points, stretch to fit them all (a photo taken at an angle)' }, { type: 'button', label: 'Scale to Match', action: () => this.apply() }, { type: 'button', label: 'Cancel Matching', action: () => { this.stopMatch(); this.app.pm.render(); this.app.redraw(); } }] : []) ] },
          { title: 'Position and Size', fields: [{ type: 'num', key: 'x', unit: 'mm', label: 'Centre X:' }, { type: 'num', key: 'y', unit: 'mm', label: 'Centre Y:' }, { type: 'num', key: 'w', unit: 'mm', min: 1e-3, label: 'Width:' }, { type: 'num', key: 'h', unit: 'mm', min: 1e-3, label: 'Height:' }, { type: 'check', key: 'keep', label: 'Keep proportions' }, { type: 'num', key: 'ang', unit: 'deg', label: 'Angle:' }] },
          { title: 'Transparency', fields: [{ type: 'int', key: 'clear', min: 0, max: 95, label: 'Clear (%):' }] },
        ] : []),
      ] };
  }
  /** A field changed in the PropertyManager. */
  changed(p, key) {
    const P = this.pic; if (!P) return;
    if (key === 'clear') { P.clear = Math.min(0.95, Math.max(0, p.clear / 100)); this.commit('Picture Transparency'); return; }
    if (!['x', 'y', 'w', 'h', 'ang'].includes(key)) return;
    Object.assign(P, picWithValue(P, key, p[key], p.keep)); this.sync(); this.app.pm.render(); this.commit('Picture Size');
  }
  commit(label) { this.app.sketchChanged(label); this.app.tree?.render(); this.app.redraw(); }
  async choose(replace) {
    const inp = document.createElement('input'); inp.type = 'file'; inp.accept = 'image/*'; inp.style.display = 'none'; document.body.appendChild(inp);
    const file = await new Promise((ok) => { inp.onchange = () => ok(inp.files?.[0] || null); inp.addEventListener('cancel', () => ok(null)); inp.click(); }); inp.remove();
    if (!file || this.app.tool !== this) return;
    let data; try { data = await readPictureFile(file); } catch (e) { this.app.toast(e.message || 'This file could not be read as a picture.'); return; }
    const A = this.app; const id = newPictureId(); A.doc.pictures = { ...(A.doc.pictures || {}), [id]: data }; registerPictures({ [id]: data });
    if (replace && this.pic) { const P = this.pic; const V = picValues(P); P.pic = id; Object.assign(P, picWithValue(P, 'h', (V.w * data.h) / data.w, false)); } /* same place and width, height by the new picture's proportions */
    else { const vp = A.vp; const c = A.mouseToSketch(vp.w / 2, vp.h / 2) || [0, 0]; const w = Math.max(1e-3, vp.wpp() * vp.w * 0.6); this.sk.pics.push({ id: 'p' + id, pic: id, ...placePicture(c, w, data), clear: 0.5 }); this.cur = this.sk.pics.length - 1; }
    globalThis.cad2dLog?.(`sketch picture: ${file.name || 'picture'} ${data.w}x${data.h} px, ${Math.round(data.src.length / 1024)} KB`);
    this.sync(); this.commit(replace ? 'Change Picture' : 'Sketch Picture'); A.pm.render();
  }
  remove() { if (!this.pic) return; this.sk.pics.splice(this.cur, 1); this.cur = this.sk.pics.length - 1; this.stopMatch(); this.sync(); this.commit('Delete Picture'); this.app.pm.render(); }
  /** Done with it: hidden (the tree's Sketch Picture row shows it again), and the tool closes. */
  hide() { const P = this.pic; if (!P) return; P.hidden = true; this.stopMatch(); this.commit('Hide Picture'); this.app.setTool(null); this.app.toast('Picture hidden. To show it again, right-click Sketch Picture under the sketch in the tree.'); }
  stopMatch() { this.match = false; this.pairs = []; this.half = null; }
  apply() {
    const P = this.pic; if (!P) return; if (this.pairs.length < 2) { this.app.toast('Match at least two points first'); return; }
    const r = fitPicture(P, this.pairs, this.p.stretch); if (!r) { this.app.toast('Those points cannot set the picture: pick points farther apart'); return; }
    Object.assign(P, { o: r.o, u: r.u, v: r.v }); const n = this.pairs.length; this.stopMatch(); this.sync();
    this.commit('Scale Picture'); this.app.pm.render();
    this.app.toast(n > 2 && r.miss > 1e-6 ? `Picture scaled; the points are off by up to ${r.miss.toFixed(2)} mm` : 'Picture scaled to the sketch points');
  }
  down(sx, sy) {
    const P = this.pic; if (!P) return; const q = this.app.mouseToSketch(sx, sy); if (!q) return;
    if (this.match) {
      if (!this.half) { const st = picLocal(P, q); if (!st || !picInside(P, q)) { this.app.toast('Click on the picture first'); return; } this.half = st; this.snapRes = null; }
      else { const s = this.snap(sx, sy); if (!s) return; this.pairs.push({ st: this.half, q: s.q.slice() }); this.half = null; if (this.pairs.length === 3 || (this.pairs.length === 2 && !this.p.stretch)) this.apply(); } /* two pairs (three with stretch) are all it can use: done */
      this.app.pm.render(); this.app.redraw(); return;
    }
    if (picInside(P, q)) this.drag = { q0: q, o0: P.o.slice(), moved: false };
  }
  move(sx, sy) {
    if (this.match && this.half) this.snap(sx, sy); else this.snapRes = null;
    const D = this.drag; if (D) { const q = this.app.mouseToSketch(sx, sy); if (q) { this.pic.o = [D.o0[0] + q[0] - D.q0[0], D.o0[1] + q[1] - D.q0[1]]; D.moved = true; this.sync(); } }
    this.app.redraw();
  }
  up() { const D = this.drag; this.drag = null; if (D?.moved) { this.commit('Move Picture'); this.app.pm.render(); } }
  key(e) { if (e.key === 'Escape' && this.match) { this.stopMatch(); this.app.pm.render(); this.app.redraw(); return true; } return false; }
  cancel() { this.drag = null; this.stopMatch(); this.app.redraw(); }
  draw(g) {
    super.draw(g); const P = this.pic; if (!P) return; const A = this.app; const S = (q) => scr(A.vp, A.edit, q);
    const k = JSON.stringify([P.o, P.u, P.v, P.clear]); if (k !== this._shown && !this.drag) { this._shown = k; const was = JSON.stringify(this.p); this.sync(); if (JSON.stringify(this.p) !== was) A.pm.render(); } /* Undo or Redo moved it: the panel follows */
    const C = picCorners(P).map(S); g.save(); g.setLineDash([6, 4]); g.strokeStyle = '#1e6fd9'; g.lineWidth = 1.2; g.beginPath(); C.forEach((c, i) => (i ? g.lineTo(c[0], c[1]) : g.moveTo(c[0], c[1]))); g.closePath(); g.stroke(); g.restore();
    if (!pictureData(P.pic)) return;
    const mark = (s, col, n) => { caught(g, s, col); g.save(); g.fillStyle = col; g.font = 'bold 12px Segoe UI, Arial'; g.fillText(String(n), s[0] + 7, s[1] - 7); g.restore(); };
    const line = (a, b) => { g.save(); g.setLineDash([4, 4]); g.strokeStyle = '#e07b00'; g.lineWidth = 1.2; g.beginPath(); g.moveTo(a[0], a[1]); g.lineTo(b[0], b[1]); g.stroke(); g.restore(); };
    this.pairs.forEach((pr, i) => { const a = S(picPoint(P, pr.st)), b = S(pr.q); line(a, b); mark(a, '#e07b00', i + 1); mark(b, '#1a9e3a', i + 1); });
    if (this.half) { const a = S(picPoint(P, this.half)); mark(a, '#e07b00', this.pairs.length + 1); if (this.snapRes) line(a, S(this.snapRes.q)); }
  }
}
