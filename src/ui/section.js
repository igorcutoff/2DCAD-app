// Section View (part): up to three section planes with offset and X/Y rotation, reverse direction,
// section caps, section-by-body, standard-plane buttons and an in-view manipulator (arrow = offset,
// rings = X/Y rotation) for every active section — following the SOLIDWORKS Planar section workflow.
import * as THREE from 'three';
import { icon } from './icons.js';
import { attachTip } from './widgets.js';
import { COLORS } from '../view/viewport.js';
import { v2 } from '../util/math.js';

const STD = ['front', 'top', 'right'];
const DEG = Math.PI / 180;
const hex = (c) => '#' + new THREE.Color(c).getHexString();

export function defaultSectionValues() {
  const v = { method: 'Planar', s2: false, s3: false, cap: true, keepColor: false, byBody: false, bodies: [], bodyMode: 'Include selected bodies' };
  for (let k = 1; k <= 3; k++) Object.assign(v, { ['plane' + k]: { t: 'plane', id: STD[k - 1] }, ['rev' + k]: false, ['off' + k]: 0, ['rx' + k]: 0, ['ry' + k]: 0, ['color' + k]: hex(COLORS.body) });
  return v;
}

/** Geometry of the enabled sections: [{ k, c, x, y, n, plane, corners, remove }] */
export function sectionGeometry(app, p) {
  const box = app.fitBox(); const ctr = box && !box.isEmpty() ? box.getCenter(new THREE.Vector3()) : new THREE.Vector3();
  const out = [];
  for (let k = 1; k <= 3; k++) {
    if ((k === 2 && !p.s2) || (k === 3 && (!p.s2 || !p.s3))) continue;
    let fr = null; try { fr = app.ctx.resolvePlane(p['plane' + k]); } catch { fr = null; } if (!fr) continue;
    const qx = new THREE.Quaternion().setFromAxisAngle(fr.x.clone().normalize(), (p['rx' + k] || 0) * DEG);
    const y1 = fr.y.clone().applyQuaternion(qx).normalize(), n1 = fr.n.clone().applyQuaternion(qx).normalize();
    const qy = new THREE.Quaternion().setFromAxisAngle(y1, (p['ry' + k] || 0) * DEG);
    const n = n1.clone().applyQuaternion(qy).normalize(), x = fr.x.clone().applyQuaternion(qy).normalize(), y = y1;
    // pivot: the model centre projected onto the reference plane, then moved by the offset
    const c0 = ctr.clone().addScaledVector(fr.n, -ctr.clone().sub(fr.o).dot(fr.n));
    const c = c0.clone().addScaledVector(n, p['off' + k] || 0);
    const rem = p['rev' + k] ? n.clone().negate() : n.clone(); // side that is cut away
    const plane = new THREE.Plane(rem.clone().negate(), rem.dot(c));
    // display rectangle: model extents in the plane, with a margin
    let ex = 10, ey = 10; if (box && !box.isEmpty()) for (let i = 0; i < 8; i++) { const q = new THREE.Vector3(i & 1 ? box.max.x : box.min.x, i & 2 ? box.max.y : box.min.y, i & 4 ? box.max.z : box.min.z).sub(c); ex = Math.max(ex, Math.abs(q.dot(x))); ey = Math.max(ey, Math.abs(q.dot(y))); }
    ex *= 1.15; ey *= 1.15;
    const corners = [[-1, -1], [1, -1], [1, 1], [-1, 1]].map(([a, b]) => c.clone().addScaledVector(x, a * ex).addScaledVector(y, b * ey));
    out.push({ k, c, x, y, n, rem, plane, corners });
  }
  return out;
}

function applySection(app, p, showPlanes) {
  const G = sectionGeometry(app, p); if (!G.length) { app.vp.setSection(null); app.secUI = null; return; }
  const bodyIds = p.byBody && (p.bodies || []).length ? new Set(p.bodies.map((r) => r.id)) : null;
  app.vp.setSection({
    planes: G.map((s) => ({ plane: s.plane, color: p.keepColor ? new THREE.Color(p['color' + s.k]) : undefined })), cap: p.cap,
    bodies: bodyIds ? { ids: bodyIds, mode: p.bodyMode.startsWith('Exclude') ? 'exclude' : 'include' } : null,
    show: showPlanes ? G.map((s) => ({ corners: s.corners, active: s.k === (app.secActive || 1) })) : null,
  });
  const act = G.find((s) => s.k === (app.secActive || 1)) || G[G.length - 1];
  app.secUI = showPlanes ? new SectionManipulator(app, [act], G) : null;
  app.redraw();
}

/** In-view manipulator: an arrow along the plane normal drags the offset; two rings drag X/Y rotation. */
class SectionManipulator {
  constructor(app, G, all) { this.app = app; this.G = G; this.all = all; this.hot = null; }
  parts(s) {
    const vp = this.app.vp; const L = vp.wpp() * 70, R = vp.wpp() * 38;
    const a = vp.project(s.c), b = vp.project(s.c.clone().addScaledVector(s.n, L));
    const ring = (u, w) => { const P = []; for (let i = 0; i <= 48; i++) { const t = (i / 48) * Math.PI * 2; P.push(vp.project(s.c.clone().addScaledVector(u, R * Math.cos(t)).addScaledVector(w, R * Math.sin(t)))); } return P; };
    return { a, b, L, R, rx: ring(s.y, s.n), ry: ring(s.n, s.x) }; // rx: rotation about x (y→n), ry: about y (n→x)
  }
  hit(sx, sy) {
    for (const s of this.G) {
      const P = this.parts(s); const segD = (p, A, B) => { const d = v2.sub(B, A); const t = Math.max(0, Math.min(1, v2.dot(v2.sub(p, A), d) / Math.max(1e-9, v2.dot(d, d)))); return v2.len(v2.sub(p, v2.add(A, v2.mul(d, t)))); };
      const k = this.app.vp.tolScale || 1; if (segD([sx, sy], P.a, P.b) < 7 * k) return { k: s.k, part: 'arrow', s };
      for (const part of ['rx', 'ry']) { const R = P[part]; for (let i = 1; i < R.length; i++) if (segD([sx, sy], R[i - 1], R[i]) < 5 * k) { const tan = v2.norm(v2.sub(R[i], R[i - 1])); return { k: s.k, part, s, tan, rpx: P.R / this.app.vp.wpp() }; } }
    }
    return null;
  }
  begin(h, sx, sy) { const key = { arrow: 'off', rx: 'rx', ry: 'ry' }[h.part] + h.k; return { kind: 'section', h, x: sx, y: sy, key, v0: this.app.pm.p[key] || 0 }; }
  drag(d, sx, sy) {
    const { h } = d; const dm = [sx - d.x, sy - d.y]; let v;
    if (h.part === 'arrow') { const P = this.parts(h.s); const u = v2.sub(P.b, P.a); const len = Math.max(8, v2.len(u)); v = d.v0 + (v2.dot(dm, v2.norm(u)) * P.L) / len * (this.app.pm.p['rev' + h.k] ? 1 : 1); v = Math.round(v * 100) / 100; }
    else { v = d.v0 + (v2.dot(dm, h.tan) / h.rpx) / DEG; v = ((v + 180) % 360 + 360) % 360 - 180; v = Math.round(v * 10) / 10; }
    this.app.pm.p[d.key] = v; this.app.pm.render(); applySection(this.app, this.app.pm.p, true);
  }
  draw(g) {
    for (const s of this.G) {
      const P = this.parts(s); const hot = (part) => this.hot && this.hot.k === s.k && this.hot.part === part;
      const ring = (pts, col, part) => { g.strokeStyle = hot(part) ? '#ffb000' : col; g.lineWidth = hot(part) ? 3 : 2; g.beginPath(); pts.forEach((q, i) => (i ? g.lineTo(q[0], q[1]) : g.moveTo(q[0], q[1]))); g.stroke(); };
      ring(P.rx, '#d23b2c', 'rx'); ring(P.ry, '#2f9a44', 'ry');
      const col = hot('arrow') ? '#ffb000' : '#2462b4'; g.strokeStyle = col; g.fillStyle = col; g.lineWidth = hot('arrow') ? 3.5 : 2.5;
      g.beginPath(); g.moveTo(P.a[0], P.a[1]); g.lineTo(P.b[0], P.b[1]); g.stroke();
      const an = Math.atan2(P.b[1] - P.a[1], P.b[0] - P.a[0]); g.beginPath(); g.moveTo(P.b[0] + Math.cos(an) * 9, P.b[1] + Math.sin(an) * 9); g.lineTo(P.b[0] + Math.cos(an + 2.5) * 8, P.b[1] + Math.sin(an + 2.5) * 8); g.lineTo(P.b[0] + Math.cos(an - 2.5) * 8, P.b[1] + Math.sin(an - 2.5) * 8); g.closePath(); g.fill();
      g.fillStyle = '#333'; g.beginPath(); g.arc(P.a[0], P.a[1], 3, 0, Math.PI * 2); g.fill();
      g.font = '11px Segoe UI, Arial'; g.fillStyle = '#1b3f75'; g.fillText(`Section ${s.k}`, P.b[0] + 10, P.b[1] - 6);
    }
  }
}

export function openSectionPM(app) {
  if (app.vp.section && !app.pm.open) { app.vp.setSection(null); app.secUI = null; app.refreshUI(); app.redraw(); return; } // toggle off
  let last = '{}'; const prev = app.vp.section; const values = JSON.parse(JSON.stringify(app.secValues || defaultSectionValues()));
  const planeButtons = (k) => ({ type: 'custom', render: (p, pm) => {
    const w = document.createElement('div'); w.className = 'pm-row sec-planes';
    for (const id of STD) { const b = document.createElement('span'); const cur = p['plane' + k]; b.className = 'pm-iconbtn' + (cur && cur.t === 'plane' && cur.id === id ? ' on' : ''); b.innerHTML = icon('sec' + id[0].toUpperCase() + id.slice(1), 20); attachTip(b, id[0].toUpperCase() + id.slice(1), `Section with the ${id[0].toUpperCase() + id.slice(1)} Plane.`); b.onclick = () => { pm.activeKey = 'plane' + k; pm.change('plane' + k, { t: 'plane', id }); }; w.appendChild(b); }
    return w; } });
  const colorButton = (k) => ({ type: 'custom', render: (p, pm) => {
    const r = document.createElement('div'); r.className = 'pm-row'; const sp = document.createElement('span'); sp.innerHTML = icon('capColor', 20); const b = document.createElement('button'); b.className = 'pm-button'; b.textContent = 'Edit Color...';
    const sw = document.createElement('span'); sw.style.cssText = `display:inline-block;width:14px;height:14px;border:1px solid #888;margin-left:6px;background:${p['color' + k]}`;
    const inp = document.createElement('input'); inp.type = 'color'; inp.value = p['color' + k]; inp.style.cssText = 'position:absolute;opacity:0;width:0;height:0;pointer-events:none';
    inp.oninput = () => { p['color' + k] = inp.value; p.keepColor = true; pm.change('color' + k, inp.value); }; b.onclick = () => inp.click();
    r.append(sp.firstChild, b, sw, inp); return r; } });
  const sectionFields = (k) => [planeButtons(k),
    { type: 'flipsel', key: 'plane' + k, flip: 'rev' + k, filter: ['plane', 'planarFace'], single: true, color: 'c1', label: 'Reference Section Plane/Face' },
    { type: 'num', key: 'off' + k, unit: 'mm', icon: 'offset' },
    { type: 'num', key: 'rx' + k, unit: 'deg', icon: 'rotX', min: -180, max: 180 },
    { type: 'num', key: 'ry' + k, unit: 'deg', icon: 'rotY', min: -180, max: 180 },
    colorButton(k)];
  const methodField = { type: 'custom', render: (p) => {
    const w = document.createElement('div');
    for (const [o, ok] of [['Planar', true], ['Zonal', false]]) { const l = document.createElement('label'); l.className = 'pm-radio'; l.innerHTML = `<input type="radio" name="secmethod" ${p.method === o ? 'checked' : ''} ${ok ? '' : 'disabled'}> ${o}`; if (!ok) { l.style.opacity = 0.5; l.title = 'Zonal sectioning is not available in this version'; } w.appendChild(l); }
    return w; } };
  app.openCmdPM({
    title: 'Section View', icon: 'sectionView', values,
    message: 'Select up to three section planes or planar faces. Drag the arrow to offset a section and the rings to rotate it.',
    schema: (p) => [
      { title: 'Section Method', fields: [methodField] },
      { title: 'Section 1', fields: sectionFields(1) },
      { title: 'Section 2', check: 's2', fields: sectionFields(2) },
      { title: 'Section 3', check: 's3', when: (q) => q.s2, fields: sectionFields(3) },
      { title: 'Section by body', check: 'byBody', fields: [{ type: 'sel', key: 'bodies', filter: ['body'], color: 'c2', icon: 'solidBodies', optional: true, label: 'Bodies' }, { type: 'radio', key: 'bodyMode', options: ['Include selected bodies', 'Exclude selected bodies'] }] },
      { title: 'Section Options', fields: [{ type: 'check', key: 'cap', label: 'Show section cap' }, { type: 'check', key: 'keepColor', label: 'Keep cap color' }] },
    ],
    init: (p) => { app.secActive = 1; last = JSON.stringify(p); applySection(app, p, true); },
    preview: (p) => { // the section whose value just changed (or whose box is active) gets the manipulator
      const was = JSON.parse(last); last = JSON.stringify(p);
      const changed = Object.keys(p).find((k) => JSON.stringify(p[k]) !== JSON.stringify(was[k]));
      const m = changed && /^(plane|rev|off|rx|ry|color)([123])$/.exec(changed); if (m) app.secActive = +m[2];
      if (changed === 's2' && p.s2) app.secActive = 2; if (changed === 's3' && p.s3) app.secActive = 3;
      if (changed === 's2' && !p.s2 && app.secActive > 1) app.secActive = 1; if (changed === 's3' && !p.s3 && app.secActive === 3) app.secActive = p.s2 ? 2 : 1;
      const ak = /^plane([123])$/.exec(app.pm.activeKey || ''); if (!changed && ak) app.secActive = +ak[1];
      applySection(app, p, true); },
    ok: (p) => { app.secValues = JSON.parse(JSON.stringify(p)); applySection(app, p, false); app.secUI = null; setTimeout(() => app.refreshUI(), 0); return true; },
    cancel: () => { app.secUI = null; app.vp.setSection(prev || null); app.redraw(); },
  });
}
