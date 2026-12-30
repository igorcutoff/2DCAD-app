// three.js viewport: orthographic camera, CAD-style navigation, body rendering and picking.
import * as THREE from 'three';
import { topology, edgeLines } from '../geom/mesh.js';
import { MeshBVH, acceleratedRaycast } from 'three-mesh-bvh';
import { displayGeometry } from './display.js';
import { outlineData, outlineInto } from './outline.js';
import { coarseGeometry, Turning } from './coarse.js';
export { displayGeometry };

export const COLORS = {
  body: new THREE.Color(0.56, 0.58, 0.67), faceSel: new THREE.Color(0.33, 0.66, 1.0), faceHover: new THREE.Color(0.95, 0.62, 0.25),
  edge: 0x101010, edgeSel: 0x2b8cff, edgeHover: 0xff8a1e, preview: 0xf7f08a, previewEdge: 0xc9b200, cutPreview: 0xf7f08a,
};

const VIEWS = {
  front: [new THREE.Vector3(0, 0, 1), new THREE.Vector3(0, 1, 0)],
  back: [new THREE.Vector3(0, 0, -1), new THREE.Vector3(0, 1, 0)],
  left: [new THREE.Vector3(-1, 0, 0), new THREE.Vector3(0, 1, 0)],
  right: [new THREE.Vector3(1, 0, 0), new THREE.Vector3(0, 1, 0)],
  top: [new THREE.Vector3(0, 1, 0), new THREE.Vector3(0, 0, -1)],
  bottom: [new THREE.Vector3(0, -1, 0), new THREE.Vector3(0, 0, 1)],
  isometric: [new THREE.Vector3(1, 1, 1).normalize(), new THREE.Vector3(0, 1, 0)],
  trimetric: [new THREE.Vector3(0.52, 0.42, 0.74).normalize(), new THREE.Vector3(0, 1, 0)],
  dimetric: [new THREE.Vector3(0.35, 0.35, 0.87).normalize(), new THREE.Vector3(0, 1, 0)],
};
export const VIEW_NAMES = { front: 'Front', back: 'Back', left: 'Left', right: 'Right', top: 'Top', bottom: 'Bottom', isometric: 'Isometric', trimetric: 'Trimetric', dimetric: 'Dimetric' };

function quatFor(dir, up) {
  const z = dir.clone().normalize(); const x = up.clone().cross(z).normalize(); const y = z.clone().cross(x);
  return new THREE.Quaternion().setFromRotationMatrix(new THREE.Matrix4().makeBasis(x, y, z));
}

export class Viewport {
  constructor(el, glCanvas, overlay) {
    this.el = el; this.canvas = glCanvas; this.overlay = overlay; this.ctx = overlay.getContext('2d');
    this.renderer = new THREE.WebGLRenderer({ canvas: glCanvas, antialias: true, alpha: true, preserveDrawingBuffer: true, stencil: true });
    this.renderer.setPixelRatio(window.devicePixelRatio || 1); this.renderer.localClippingEnabled = true;
    this.scene = new THREE.Scene();
    this.ortho = new THREE.OrthographicCamera(-1, 1, 1, -1, -1e5, 1e5); this.perspCam = new THREE.PerspectiveCamera(30, 1, 0.1, 1e6);
    this.perspective = localStorage.getItem('2dcad.perspective') === '1'; this.camera = this.perspective ? this.perspCam : this.ortho;
    this.target = new THREE.Vector3(); this.q = quatFor(...VIEWS.trimetric); this.halfH = 60; this.viewName = 'Trimetric';
    // lights follow the camera
    this.ambient = new THREE.AmbientLight(0xffffff, 0.62); this.scene.add(this.ambient);
    this.key = new THREE.DirectionalLight(0xffffff, 2.1); this.fill = new THREE.DirectionalLight(0xdfe6ff, 0.35); this.rim = new THREE.DirectionalLight(0xffffff, 0.5);
    this.camera.add(this.key, this.fill, this.rim); this.key.position.set(-0.15, 1, 0.12); this.fill.position.set(0.9, 0.1, 0.4); this.rim.position.set(0, 0.2, 1); this.scene.add(this.camera);
    this.groups = {}; for (const g of ['bodies', 'edges', 'sil', 'planes', 'origin', 'refs', 'curves', 'preview', 'hl', 'caps', 'secplanes', 'context']) { this.groups[g] = new THREE.Group(); this.scene.add(this.groups[g]); }
    this.displayStyle = 'shadedEdges'; this.tolScale = 1; this.section = null; this.bodyMeshes = []; this.topos = [];
    this.faceState = new Map(); this.edgeState = new Map(); this.planeObjs = []; this.onRender = null; this.anim = null;
    this.clipPlanes = []; this.turning = new Turning((x) => globalThis.cad2dLog?.(`${x}, ${this.triangles().toLocaleString('en-US')} triangles`)); this.camMoved = false;
    this.resize(); new ResizeObserver(() => this.resize()).observe(el);
    this.buildOrigin();
  }
  resize() {
    const w = this.el.clientWidth, h = this.el.clientHeight; this.w = w; this.h = h;
    this.renderer.setSize(w, h, false); const dpr = window.devicePixelRatio || 1; this.overlay.width = w * dpr; this.overlay.height = h * dpr; this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    this.updateCamera(); this.requestRender();
  }
  updateCamera() {
    const a = this.w / Math.max(1, this.h); const c = this.camera;
    const dir = new THREE.Vector3(0, 0, 1).applyQuaternion(this.q);
    if (this.perspective) { // same framing as the orthographic view at the target depth
      const dist = this.halfH / Math.tan(THREE.MathUtils.degToRad(c.fov / 2)); c.aspect = a;
      c.position.copy(this.target).addScaledVector(dir, dist); c.near = Math.max(dist * 0.002, 1e-4); c.far = dist * 50 + 1e4;
    } else { c.left = -this.halfH * a; c.right = this.halfH * a; c.top = this.halfH; c.bottom = -this.halfH; c.position.copy(this.target).addScaledVector(dir, 2000); c.near = -1e5; c.far = 1e5; }
    c.quaternion.copy(this.q); c.updateProjectionMatrix(); c.updateMatrixWorld();
    this.camMoved = true; this.silTurned = true; /* the outlines depend only on the direction looked in: a pan or zoom keeps them (updateSilhouettes) */
  }
  setPerspective(on) { // View > Perspective: swap cameras, lights follow the active one
    this.perspective = !!on; localStorage.setItem('2dcad.perspective', on ? '1' : '0');
    const next = on ? this.perspCam : this.ortho; if (next === this.camera) return;
    for (const l of [this.key, this.fill, this.rim]) next.add(l); this.scene.remove(this.camera); this.camera = next; this.scene.add(next);
    this.updateCamera(); this.requestRender();
  }
  wpp() { return (2 * this.halfH) / Math.max(1, this.h); } // world units per pixel
  viewDir() { return new THREE.Vector3(0, 0, -1).applyQuaternion(this.q); }
  requestRender() { if (this._raf) return; this._raf = requestAnimationFrame(() => { this._raf = 0; this.render(true); }); }
  /** live: a frame of the screen's own; anything else (a picture for a file or the agent) is always drawn in full. */
  render(live = false) {
    if (this.anim) { const t = Math.min(1, (performance.now() - this.anim.t0) / this.anim.dur); const e = t < 0.5 ? 2 * t * t : 1 - (-2 * t + 2) ** 2 / 2; this.q.slerpQuaternions(this.anim.q0, this.anim.q1, e); this.target.lerpVectors(this.anim.p0, this.anim.p1, e); this.halfH = this.anim.h0 + (this.anim.h1 - this.anim.h0) * e; this.updateCamera(); if (t >= 1) this.anim = null; else this.requestRender(); }
    if (this.silDirty || this.silTurned) this.updateSilhouettes();
    this.updateOriginScale();
    const coarse = live && this.camMoved && this.turning.frame(performance.now()); this.camMoved = false; clearTimeout(this._fullTimer);
    if (coarse) { /* a slow turn of a heavy model: fewer triangles until it stops (view/coarse.js) */ const back = []; for (const m of this.bodyMeshes) { const C = m && coarseGeometry(m.geometry); if (C) { back.push([m, m.geometry]); m.geometry = C; } } try { this.renderer.render(this.scene, this.camera); } finally { for (const [m, g] of back) m.geometry = g; } if (back.length) this._fullTimer = setTimeout(() => this.requestRender(), 160); }
    else this.renderer.render(this.scene, this.camera);
    this.ctx.clearRect(0, 0, this.w, this.h);
    if (this.onRender) this.onRender(this.ctx);
    this.drawTriad();
  }
  project(v) { const p = v.clone().project(this.camera); return [((p.x + 1) / 2) * this.w, ((1 - p.y) / 2) * this.h]; }
  ray(sx, sy) { const ndc = new THREE.Vector2((sx / this.w) * 2 - 1, -(sy / this.h) * 2 + 1); const rc = new THREE.Raycaster(); rc.setFromCamera(ndc, this.camera); return rc; }

  // ---------- navigation ----------
  setView(name, animate = true, frame) {
    let q1;
    if (name === 'normal' && frame) { q1 = quatFor(frame.n, frame.y); this.viewName = 'Normal To'; }
    else if (name === 'angled' && frame) { // the isometric corner on the sketch's side, keeping Y up; (1,1,1) unless that is behind or straight on to the sketch
      const up = VIEWS.isometric[1]; let best = null, bd = Infinity; for (const y of [1, -1]) for (const x of [1, -1]) for (const z of [1, -1]) { const d = new THREE.Vector3(x, y, z).normalize(); const score = Math.abs(d.dot(frame.n) - 0.6); if (score < bd - 1e-6) { bd = score; best = d; } }
      q1 = quatFor(best, up); this.viewName = VIEW_NAMES.isometric; }
    else if (VIEWS[name]) { q1 = quatFor(...VIEWS[name]); this.viewName = VIEW_NAMES[name]; }
    else return;
    this.animateTo(q1, this.target.clone(), this.halfH, animate);
  }
  /** A view turn still running jumps to its end (switching documents: the turn belongs to the one being left). */
  settle() { const a = this.anim; if (!a) return; this.anim = null; this.q.copy(a.q1); this.target.copy(a.p1); this.halfH = a.h1; this.updateCamera(); }
  animateTo(q1, p1, h1, animate = true) {
    if (!animate) { this.anim = null; this.q.copy(q1); this.target.copy(p1); this.halfH = h1; this.updateCamera(); this.requestRender(); return; } /* a turn still running would carry on over this view */
    this.anim = { t0: performance.now(), dur: 320, q0: this.q.clone(), q1, p0: this.target.clone(), p1, h0: this.halfH, h1 }; this.requestRender();
  }
  orbit(dx, dy) {
    const ang = 0.008; const right = new THREE.Vector3(1, 0, 0).applyQuaternion(this.q), up = new THREE.Vector3(0, 1, 0).applyQuaternion(this.q);
    const qa = new THREE.Quaternion().setFromAxisAngle(up, -dx * ang), qb = new THREE.Quaternion().setFromAxisAngle(right, -dy * ang);
    this.q.premultiply(qa).premultiply(qb).normalize(); this.viewName = ''; this.updateCamera(); this.requestRender();
  }
  roll(a) { const f = this.viewDir(); this.q.premultiply(new THREE.Quaternion().setFromAxisAngle(f, a)).normalize(); this.updateCamera(); this.requestRender(); }
  pan(dx, dy) { const s = this.wpp(); const right = new THREE.Vector3(1, 0, 0).applyQuaternion(this.q), up = new THREE.Vector3(0, 1, 0).applyQuaternion(this.q); this.target.addScaledVector(right, -dx * s).addScaledVector(up, dy * s); this.updateCamera(); this.requestRender(); }
  zoomAt(sx, sy, f) {
    const before = this.screenToWorldPlane(sx, sy); this.halfH = Math.min(1e5, Math.max(1e-3, this.halfH * f)); this.updateCamera();
    const after = this.screenToWorldPlane(sx, sy); this.target.add(before.sub(after)); this.updateCamera(); this.requestRender();
  }
  screenToWorldPlane(sx, sy) { const r = this.ray(sx, sy).ray; const n = this.viewDir(); const t = this.target.clone().sub(r.origin).dot(n) / r.direction.dot(n); return r.origin.clone().addScaledVector(r.direction, t); }
  zoomToFit(box, animate = true) {
    if (!box || box.isEmpty()) box = new THREE.Box3(new THREE.Vector3(-50, -50, -50), new THREE.Vector3(50, 50, 50));
    const c = box.getCenter(new THREE.Vector3()); const corners = []; for (let i = 0; i < 8; i++) corners.push(new THREE.Vector3(i & 1 ? box.max.x : box.min.x, i & 2 ? box.max.y : box.min.y, i & 4 ? box.max.z : box.min.z));
    const right = new THREE.Vector3(1, 0, 0).applyQuaternion(this.anim ? this.anim.q1 : this.q), up = new THREE.Vector3(0, 1, 0).applyQuaternion(this.anim ? this.anim.q1 : this.q);
    let mx = 0, my = 0; for (const k of corners) { const d = k.clone().sub(c); mx = Math.max(mx, Math.abs(d.dot(right))); my = Math.max(my, Math.abs(d.dot(up))); }
    const a = this.w / Math.max(1, this.h); const h = Math.max(my, mx / a, 1) * 1.12;
    this.animateTo(this.anim ? this.anim.q1 : this.q.clone(), c, h, animate);
  }

  // ---------- origin / planes ----------
  buildOrigin() {
    const g = this.groups.origin; g.clear();
    const mk = (d, c) => { const geo = new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(), d]); return new THREE.Line(geo, new THREE.LineBasicMaterial({ color: c, depthTest: false })); };
    this.originAxes = [mk(new THREE.Vector3(1, 0, 0), 0x404040), mk(new THREE.Vector3(0, 1, 0), 0x404040), mk(new THREE.Vector3(0, 0, 1), 0x404040)];
    for (const l of this.originAxes) { l.renderOrder = 10; g.add(l); }
    g.visible = true;
  }
  updateOriginScale() { const s = this.wpp() * 28; this.groups.origin.scale.setScalar(s); }
  setPlanes(planes) { // [{id, frame, size:[w,h], center:[x,y], visible, name, state}]
    const g = this.groups.planes; g.clear(); this.planeObjs = [];
    for (const p of planes) {
      if (!p.visible) continue;
      const [w, h] = p.size; const c = p.center || [0, 0]; const fr = p.frame;
      const corners = [[c[0] - w / 2, c[1] - h / 2], [c[0] + w / 2, c[1] - h / 2], [c[0] + w / 2, c[1] + h / 2], [c[0] - w / 2, c[1] + h / 2]].map((q) => fr.to3(q));
      const col = p.state === 'sel' ? 0x2b8cff : p.state === 'hover' ? 0xff8a1e : 0x3a6fc0;
      const geo = new THREE.BufferGeometry().setFromPoints([corners[0], corners[1], corners[2], corners[0], corners[2], corners[3]]);
      const fill = new THREE.Mesh(geo, new THREE.MeshBasicMaterial({ color: p.state === 'sel' ? 0x7cc1ff : p.state === 'hover' ? 0xffc890 : 0x9fbfe8, transparent: true, opacity: p.state ? 0.32 : 0.16, side: THREE.DoubleSide, depthWrite: false }));
      const border = new THREE.LineLoop(new THREE.BufferGeometry().setFromPoints(corners), new THREE.LineBasicMaterial({ color: col, transparent: true, opacity: 0.9 }));
      fill.renderOrder = 2; border.renderOrder = 3; g.add(fill, border); this.planeObjs.push({ id: p.id, mesh: fill, corners, p });
    }
    this.requestRender();
  }

  // ---------- bodies ----------
  setBodies(bodies) {
    for (const g of ['bodies', 'edges', 'sil']) this.groups[g].clear();
    this.bodyMeshes = []; this.topos = []; this.turning.reset();
    for (const b of bodies) {
      if (b.hidden) { this.topos.push(null); this.bodyMeshes.push(null); continue; }
      const T = b.topo || (b.topo = topology(b.geom)); this.topos.push(T);
      const geo = b.dispGeom || displayGeometry(b.geom); const mat = new THREE.MeshPhongMaterial({ vertexColors: true, shininess: 30, specular: 0x303038, polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1, side: THREE.DoubleSide, clippingPlanes: this.clipPlanes });
      const mesh = new THREE.Mesh(geo, mat); mesh.userData.body = b; this.groups.bodies.add(mesh); this.bodyMeshes.push(mesh);
      mesh.raycast = acceleratedRaycast; if (!geo.boundsTree) geo.boundsTree = new MeshBVH(geo); mesh.userData.T = T; // fast hover picking on heavy parts
      // edges
      const pos = []; const edgeIndex = [];
      T.edges.forEach((e, ei) => { if (e.smooth) return; const P = e.closed ? [...e.pts, e.pts[0]] : e.pts; for (let i = 1; i < P.length; i++) { pos.push(P[i - 1].x, P[i - 1].y, P[i - 1].z, P[i].x, P[i].y, P[i].z); edgeIndex.push(ei); } });
      const eg = new THREE.BufferGeometry(); eg.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3)); eg.setAttribute('color', new THREE.Float32BufferAttribute(new Float32Array(pos.length).fill(0.06), 3));
      const lines = new THREE.LineSegments(eg, new THREE.LineBasicMaterial({ vertexColors: true, clippingPlanes: this.clipPlanes })); lines.userData.edgeIndex = edgeIndex; lines.userData.T = T; lines.renderOrder = 1;
      this.groups.edges.add(lines); mesh.userData.lines = lines;
    }
    this.applyDisplayStyle(); this.refreshHighlights(); if (this.section) { this.applySectionMaterials(); this.buildCaps(); } this.silDirty = true; this.requestRender();
  }
  triangles() { return this.bodyMeshes.reduce((n, m) => n + (m ? (m.geometry.index ? m.geometry.index.count : m.geometry.attributes.position.count) / 3 : 0), 0); }
  /** Assemblies: show bodies at trial positions without rebuilding them. offsetOf(body) -> Matrix4 | null */
  setBodyOffsets(offsetOf) {
    let any = false; const set = (o, M) => { o.matrixAutoUpdate = false; if (M) o.matrix.copy(M); else o.matrix.identity(); o.matrixWorldNeedsUpdate = true; };
    for (const m of this.bodyMeshes) { if (!m) continue; const M = offsetOf(m.userData.body); if (M) any = true; set(m, M); set(m.userData.lines, M); }
    this.groups.sil.visible = !any && this.displayStyle !== 'shaded'; this.requestRender();
  }
  applyDisplayStyle() {
    const s = this.displayStyle;
    for (const m of this.bodyMeshes) {
      if (!m) continue; m.visible = s !== 'wireframe' && s !== 'hlv'; m.material.colorWrite = s !== 'hlr'; m.material.depthWrite = true;
      if (s === 'hlr') { m.visible = true; m.material.colorWrite = false; }
      m.userData.lines.visible = s !== 'shaded'; m.userData.lines.material.depthTest = s !== 'wireframe' && s !== 'hlv';
    }
    this.groups.sil.visible = s !== 'shaded'; this.silDirty = true; /* none are made while Shaded is on */ this.requestRender();
  }
  /**
   * Section view. state: null | THREE.Plane | { planes: [{ plane: THREE.Plane, color }], cap, bodies: {ids, mode} , show: [{ corners, color }] }
   * Several planes remove the region that lies on the removed side of ALL of them (a corner/wedge), as
   * SOLIDWORKS does. Caps are drawn with the stencil technique, one plane at a time.
   */
  setSection(state) {
    if (state && state.isPlane) state = { planes: [{ plane: state }], cap: true };
    this.section = state && state.planes.length ? state : null;
    this.clipPlanes.length = 0; if (this.section) for (const s of this.section.planes) this.clipPlanes.push(s.plane);
    this.applySectionMaterials(); this.buildCaps(); this.buildSectionPlanes(); this.silDirty = true; this.requestRender();
  }
  bodySectioned(b) { const S = this.section; if (!S) return false; const f = S.bodies; if (!f || !f.ids || !f.ids.size) return true; return f.mode === 'exclude' ? !f.ids.has(b.id) : f.ids.has(b.id); }
  applySectionMaterials() {
    const multi = this.clipPlanes.length > 1;
    for (const m of this.bodyMeshes) if (m) { const on = this.bodySectioned(m.userData.body); for (const mat of [m.material, m.userData.lines.material]) { mat.clippingPlanes = on ? this.clipPlanes : []; mat.clipIntersection = multi; mat.needsUpdate = true; } }
    for (const l of this.groups.sil.children) if (l.material) { l.material.clipIntersection = multi; l.material.needsUpdate = true; }
    for (const l of this.groups.curves.children) if (l.userData.onPart) this.clipCurve(l);
  }
  /** A cosmetic thread's or knurl's lines are cut by the section with the body they are drawn on. */
  clipCurve(l) { const on = !!this.section && this.bodySectioned(this.bodyNear(l.userData.onPart)); l.material.clippingPlanes = on ? this.clipPlanes : []; l.material.clipIntersection = this.clipPlanes.length > 1; l.material.needsUpdate = true; }
  /** The body whose surface is nearest point `p` (asked only when a section is on some bodies). */
  bodyNear(p) { const ms = this.bodyMeshes.filter((m) => m); if (!this.section?.bodies?.ids?.size || ms.length < 2) return ms[0]?.userData.body || {}; let best = ms[0], d = Infinity; for (const m of ms) { const h = m.geometry.boundsTree?.closestPointToPoint(p); if (h && h.distance < d) { d = h.distance; best = m; } } return best.userData.body; }
  /** true when a world point lies in the removed region */
  isSectionedAway(p, body) {
    const S = this.section; if (!S || (body && !this.bodySectioned(body))) return false;
    return S.planes.length > 1 ? S.planes.every((s) => s.plane.distanceToPoint(p) < 0) : S.planes[0].plane.distanceToPoint(p) < 0;
  }
  buildCaps() {
    const g = this.groups.caps; for (const c of g.children) { c.geometry !== this._capGeo && c.geometry.dispose?.(); c.material.dispose?.(); } g.clear();
    const S = this.section; if (!S || S.cap === false) return;
    const box = new THREE.Box3(); for (const m of this.bodyMeshes) if (m && this.bodySectioned(m.userData.body)) box.expandByObject(m); if (box.isEmpty()) return;
    const size = box.getSize(new THREE.Vector3()).length() * 2 + 10; const ctr = box.getCenter(new THREE.Vector3());
    S.planes.forEach((s, i) => {
      const P = s.plane; const base = 200 + i * 3;
      for (const m of this.bodyMeshes) { if (!m || !this.bodySectioned(m.userData.body)) continue;
        for (const [side, op] of [[THREE.BackSide, THREE.IncrementWrapStencilOp], [THREE.FrontSide, THREE.DecrementWrapStencilOp]]) {
          const mat = new THREE.MeshBasicMaterial({ side, colorWrite: false, depthWrite: false, depthTest: false, clippingPlanes: [P], stencilWrite: true, stencilFunc: THREE.AlwaysStencilFunc, stencilFail: op, stencilZFail: op, stencilZPass: op });
          const sm = new THREE.Mesh(m.geometry, mat); sm.renderOrder = base; g.add(sm);
        } }
      // the cap only exists where the other planes remove material too
      const others = S.planes.filter((_, j) => j !== i).map((o) => o.plane.clone().negate());
      const cmat = new THREE.MeshPhongMaterial({ color: s.color ?? COLORS.body, shininess: 10, side: THREE.DoubleSide, clippingPlanes: others, stencilWrite: true, stencilRef: 0, stencilFunc: THREE.NotEqualStencilFunc, stencilFail: THREE.ReplaceStencilOp, stencilZFail: THREE.ReplaceStencilOp, stencilZPass: THREE.ReplaceStencilOp });
      const cap = new THREE.Mesh(new THREE.PlaneGeometry(size, size), cmat); const q = P.coplanarPoint(new THREE.Vector3()); const on = ctr.clone().sub(P.normal.clone().multiplyScalar(P.distanceToPoint(ctr)));
      cap.position.copy(on.lengthSq() ? on : q); cap.lookAt(cap.position.clone().sub(P.normal)); cap.renderOrder = base + 1;
      cap.onAfterRender = (r) => r.clearStencil(); g.add(cap);
    });
  }
  buildSectionPlanes() { // translucent section planes shown while the Section View PropertyManager is open
    const g = this.groups.secplanes; for (const c of g.children) { c.geometry.dispose(); c.material.dispose(); } g.clear();
    const S = this.section; if (!S || !S.show) return;
    for (const sp of S.show) {
      const geo = new THREE.BufferGeometry().setFromPoints([sp.corners[0], sp.corners[1], sp.corners[2], sp.corners[0], sp.corners[2], sp.corners[3]]);
      const m = new THREE.Mesh(geo, new THREE.MeshBasicMaterial({ color: sp.color ?? 0x7fa6d8, transparent: true, opacity: 0.18, side: THREE.DoubleSide, depthWrite: false })); m.renderOrder = 300; g.add(m);
      const lg = new THREE.BufferGeometry().setFromPoints([...sp.corners, sp.corners[0]]); const l = new THREE.Line(lg, new THREE.LineBasicMaterial({ color: sp.active ? 0xe08a00 : 0x5f7fa8 })); l.renderOrder = 301; g.add(l);
    }
  }
  refreshHighlights() {
    this.bodyMeshes.forEach((m) => {
      if (!m) return; const g = m.geometry; const fid = g.attributes.faceId.array; const col = g.attributes.color.array; const base = m.userData.body.color ? new THREE.Color(m.userData.body.color) : COLORS.body;
      for (let i = 0; i < fid.length; i++) { const st = this.faceState.get(fid[i]); const c = st === 'sel' ? COLORS.faceSel : st === 'hover' ? COLORS.faceHover : st === 'ref' ? new THREE.Color(0.95, 0.55, 0.85) : st === 'ref2' ? new THREE.Color(0.5, 0.85, 0.5) : base; col[i * 3] = c.r; col[i * 3 + 1] = c.g; col[i * 3 + 2] = c.b; }
      g.attributes.color.needsUpdate = true;
      const L = m.userData.lines; const ec = L.geometry.attributes.color.array; const idx = L.userData.edgeIndex; const T = L.userData.T;
      for (let i = 0; i < idx.length; i++) { const e = T.edges[idx[i]]; const st = this.edgeState.get(edgeKey(e)); const c = new THREE.Color(st === 'sel' ? COLORS.edgeSel : st === 'hover' ? COLORS.edgeHover : st === 'ref' ? 0xd23bc0 : COLORS.edge); for (let k = 0; k < 2; k++) { ec[i * 6 + k * 3] = c.r; ec[i * 6 + k * 3 + 1] = c.g; ec[i * 6 + k * 3 + 2] = c.b; } }
      L.geometry.attributes.color.needsUpdate = true;
    });
    this.requestRender();
  }
  /** The outlines of curved faces for the direction looked in (view/outline.js; performance plan 4.5): one line object and buffer kept and written again, only when the direction, the bodies, the section or the display style changed. */
  updateSilhouettes() {
    const v = this.viewDir(); const same = !this.silDirty && this._silDir?.equals(v); this.silDirty = this.silTurned = false; if (same) return;
    const g = this.groups.sil; g.clear(); if (this.displayStyle === 'shaded') { this._silDir = null; return; } this._silDir = v;
    const buf = this._silBuf ||= { a: new Float32Array(0), n: 0 }; buf.n = 0; for (const T of this.topos) if (T) outlineInto(outlineData(T), v, buf);
    if (!buf.n) return; let l = this._silLines;
    if (!l) { l = this._silLines = new THREE.LineSegments(new THREE.BufferGeometry(), new THREE.LineBasicMaterial({ color: 0x101010, clippingPlanes: this.clipPlanes })); l.renderOrder = 1; l.frustumCulled = false; }
    let at = l.geometry.attributes.position; if (at?.array !== buf.a) { l.geometry.dispose(); l.geometry = new THREE.BufferGeometry(); at = new THREE.BufferAttribute(buf.a, 3); at.setUsage(THREE.DynamicDrawUsage); l.geometry.setAttribute('position', at); }
    at.clearUpdateRanges(); at.addUpdateRange(0, buf.n); at.needsUpdate = true; l.geometry.setDrawRange(0, buf.n / 3);
    const multi = this.clipPlanes.length > 1; if (l.material.clipIntersection !== multi) { l.material.clipIntersection = multi; l.material.needsUpdate = true; } g.add(l);
  }
  /** The rest of the assembly, see-through and not selectable, while one of its parts is edited in place: [{ geom, edges: [[Vector3]], matrix }] */
  setContext(list) {
    const g = this.groups.context; g.clear();
    /* their edges and corners, in this part's own coordinates, so a sketch drawn in place can snap to them */
    this.ctxTopos = (list || []).filter((it) => it.topo).map((it) => { const M = it.matrix; const pt = (v) => v.clone().applyMatrix4(M); const dir = (v) => v.clone().transformDirection(M);
      return { edges: it.topo.edges.map((e) => ({ ...e, faces: [], src: it.comp != null ? { c: it.comp, body: it.body, index: e.index } : null, pts: e.pts.map(pt), circle: e.circle ? { ...e.circle, center: pt(e.circle.center), normal: dir(e.circle.normal) } : e.circle })), vertices: (it.topo.vertices || []).map(pt) }; });
    for (const it of list || []) {
      const m = new THREE.Mesh(it.geom, new THREE.MeshPhongMaterial({ color: 0x9fb0c8, transparent: true, opacity: 0.2, depthWrite: false, side: THREE.DoubleSide, shininess: 10 })); m.applyMatrix4(it.matrix); m.renderOrder = 3; m.raycast = () => {}; g.add(m);
      const pos = []; for (const P of it.edges || []) for (let i = 1; i < P.length; i++) pos.push(P[i - 1].x, P[i - 1].y, P[i - 1].z, P[i].x, P[i].y, P[i].z);
      if (pos.length) { const eg = new THREE.BufferGeometry(); eg.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3)); const l = new THREE.LineSegments(eg, new THREE.LineBasicMaterial({ color: 0x55657d, transparent: true, opacity: 0.45, depthWrite: false })); l.applyMatrix4(it.matrix); l.renderOrder = 3; l.raycast = () => {}; g.add(l); }
    }
    this.requestRender();
  }
  setPreview(list) { // [{geom, kind:'boss'|'cut'|'ghost', disp?, lines?}]: disp = the shaded copy made ahead (the build worker), lines = its edge segments as xyz pairs
    const g = this.groups.preview; g.clear();
    for (const it of list || []) {
      if (it.marks) { const eg = new THREE.BufferGeometry(); eg.setAttribute('position', new THREE.BufferAttribute(it.marks, 3)); const l = new THREE.LineSegments(eg, new THREE.LineBasicMaterial({ color: 0xe00020, depthTest: false })); l.renderOrder = 8; g.add(l); const pt = new THREE.Points(eg, new THREE.PointsMaterial({ color: 0xe00020, size: 5, sizeAttenuation: false, depthTest: false })); pt.renderOrder = 8; g.add(pt); continue; } /* faults, seen through the part */
      const geo = it.disp || displayGeometry(it.geom, false);
      const mat = new THREE.MeshPhongMaterial({ color: it.kind === 'cut' ? 0xf4ea7a : 0xf6ee86, transparent: true, opacity: it.kind === 'ghost' ? 0.25 : 0.55, depthWrite: false, depthTest: it.kind !== 'cut', side: THREE.DoubleSide, shininess: 10, emissive: 0x3a3500 }); // a cut is the material it takes away, inside the part: it shows through
      const m = new THREE.Mesh(geo, mat); m.renderOrder = 5; g.add(m);
      const pos = it.lines || edgeLines(topology(it.geom));
      const eg = new THREE.BufferGeometry(); eg.setAttribute('position', new THREE.BufferAttribute(pos, 3)); const l = new THREE.LineSegments(eg, new THREE.LineBasicMaterial({ color: 0xd6c400, transparent: true, opacity: .9, depthTest: it.kind !== 'cut' })); l.renderOrder = 6; g.add(l);
    }
    this.requestRender();
  }
  setCurves(curves) { // [{pts:[Vector3], closed, color, dashed, onPart}] onPart: drawn on the part (a cosmetic thread), so a section view cuts it
    const g = this.groups.curves; g.clear();
    for (const c of curves) { const P = c.closed ? [...c.pts, c.pts[0]] : c.pts; if (P.length < 2) continue; const geo = new THREE.BufferGeometry().setFromPoints(P); const mat = c.dashed ? new THREE.LineDashedMaterial({ color: c.color ?? 0x2040c0, dashSize: this.wpp() * 8, gapSize: this.wpp() * 4 }) : new THREE.LineBasicMaterial({ color: c.color ?? 0x2040c0 }); const l = new THREE.Line(geo, mat); if (c.dashed) l.computeLineDistances(); l.renderOrder = 4; if (c.onPart) { l.userData.onPart = P[P.length >> 1]; this.clipCurve(l); } g.add(l); }
    this.requestRender();
  }

  // ---------- picking ----------
  pickFace(sx, sy) {
    const rc = this.ray(sx, sy); const meshes = this.bodyMeshes.filter((m) => m && m.visible !== false);
    const hits = rc.intersectObjects(meshes, false).filter((h) => !this.isSectionedAway(h.point, h.object.userData.body));
    if (!hits.length) return null; const h = hits[0]; const fid = h.object.geometry.attributes.faceId.array[h.face.a];
    const T = h.object.userData.T; return { kind: 'face', fid, point: h.point.clone(), body: h.object.userData.body, face: T.faces.get(fid), dist: h.distance };
  }
  /** The edge nearest the cursor that can be seen. Two edges often lie on one line on screen (the front and back outline of a plate seen square on): the hidden one never hides the visible one. `accept` can leave edges out. */
  pickEdge(sx, sy, tol = 6, accept = null) { tol *= this.tolScale || 1;
    const found = [];
    const all = [...this.topos.map((T, bi) => [T, this.bodyMeshes[bi]?.userData.body, false]), ...(this.ctxTopos || []).map((T) => [T, null, true])]; /* with the rest of the assembly while a part is edited in place */
    all.forEach(([T, body, ctx]) => { if (!T) return; for (const e of T.edges) { if (accept && !accept(e)) continue; const P = e.closed ? [...e.pts, e.pts[0]] : e.pts; let best = null; for (let i = 1; i < P.length; i++) { const a = this.project(P[i - 1]), b = this.project(P[i]); const d = segDist([sx, sy], a, b); if (d.d < tol && (!best || d.d < best.d)) { const w = P[i - 1].clone().lerp(P[i], d.t); best = { kind: 'edge', edge: e, d: d.d, point: w, body, ...(ctx ? { ctx: true } : {}) }; } } if (best) found.push(best); } });
    found.sort((a, b) => a.d - b.d || this.depthOf(a.point) - this.depthOf(b.point));
    for (const f of found.slice(0, 12)) if (this.visiblePoint(f.point)) return f;
    return null;
  }
  depthOf(p) { const rc = this.ray(...this.project(p)); return rc.ray.origin.distanceTo(p); }
  pickVertex(sx, sy, tol = 7) { tol *= this.tolScale || 1;
    let best = null;
    this.topos.forEach((T, bi) => { if (!T) return; for (const v of T.vertices) { const p = this.project(v); const d = Math.hypot(p[0] - sx, p[1] - sy); if (d < tol && (!best || d < best.d)) best = { kind: 'vertex', point: v.clone(), d, body: this.bodyMeshes[bi].userData.body }; } });
    for (const T of this.ctxTopos || []) for (const v of T.vertices) { const p = this.project(v); const d = Math.hypot(p[0] - sx, p[1] - sy); if (d < tol && (!best || d < best.d)) best = { kind: 'vertex', point: v.clone(), d, body: null, ctx: true }; }
    if (best && !this.visiblePoint(best.point)) return null;
    return best;
  }
  visiblePoint(p) { // occlusion test against bodies
    const s = this.project(p); const rc = this.ray(s[0], s[1]); const hits = rc.intersectObjects(this.bodyMeshes.filter(Boolean), false);
    if (!hits.length) return true; const dp = rc.ray.origin.distanceTo(p); return hits[0].distance > dp - Math.max(0.05, this.wpp() * 3, this.imageSlack || 0); /* imageSlack: a coarser Image Quality's deviation (plan 4.4) */
  }
  pickPlane(sx, sy) {
    const rc = this.ray(sx, sy); let best = null;
    for (const o of this.planeObjs) {
      const h = rc.intersectObject(o.mesh, false)[0];
      // border proximity in screen space
      let bd = Infinity; const C = o.corners.map((c) => this.project(c)); for (let i = 0; i < 4; i++) bd = Math.min(bd, segDist([sx, sy], C[i], C[(i + 1) % 4]).d);
      if (bd < 6 || h) { const score = bd < 6 ? bd : 50 + (h ? h.distance * 1e-6 : 0); if (!best || score < best.score) best = { kind: 'plane', id: o.id, score, point: h ? h.point : null, border: bd < 6 }; }
    }
    return best;
  }

  // ---------- triad ----------
  drawTriad() {
    const c = this.ctx; const ox = 34, oy = this.h - 42; const L = 26;
    const axes = [[new THREE.Vector3(1, 0, 0), '#d22', 'X'], [new THREE.Vector3(0, 1, 0), '#2a2', 'Y'], [new THREE.Vector3(0, 0, 1), '#22d', 'Z']];
    const inv = this.q.clone().invert();
    const pr = axes.map(([v, col, t]) => { const d = v.clone().applyQuaternion(inv); return { x: d.x, y: d.y, z: d.z, col, t }; }).sort((a, b) => a.z - b.z);
    for (const a of pr) {
      const ex = ox + a.x * L, ey = oy - a.y * L; c.strokeStyle = a.col; c.lineWidth = 2; c.beginPath(); c.moveTo(ox, oy); c.lineTo(ex, ey); c.stroke();
      const ang = Math.atan2(ey - oy, ex - ox); if (Math.hypot(ex - ox, ey - oy) > 4) { c.fillStyle = a.col; c.beginPath(); c.moveTo(ex, ey); c.lineTo(ex - 6 * Math.cos(ang - 0.4), ey - 6 * Math.sin(ang - 0.4)); c.lineTo(ex - 6 * Math.cos(ang + 0.4), ey - 6 * Math.sin(ang + 0.4)); c.fill(); }
      c.fillStyle = a.col; c.font = '10px Arial'; c.fillText(a.t, ex + 3 * Math.sign(a.x || 1), ey - 2);
    }
  }
}

export function edgeKey(e) { return e.key; }
function segDist(p, a, b) { const dx = b[0] - a[0], dy = b[1] - a[1]; const L = dx * dx + dy * dy; let t = L ? ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / L : 0; t = Math.max(0, Math.min(1, t)); return { d: Math.hypot(p[0] - a[0] - t * dx, p[1] - a[1] - t * dy), t }; }

