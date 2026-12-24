// Planar arrangement of sketch curves -> bounded regions (faces with holes) and open chains.
import * as THREE from 'three';
import { v2, polyArea, pointInPoly, segSeg } from '../util/math.js';

function collectSegments(sk, filter, seg = 1) {
  const segs = [];
  for (const e of sk.entities()) {
    if (e.construction) continue;
    if (filter && !filter(e)) continue;
    if (e.type === 'text') { const o = sk.xy(e.p); for (const l of e.loops || []) l.forEach((q, i) => { const n = l[(i + 1) % l.length]; segs.push({ a: [o[0] + q[0], o[1] + q[1]], b: [o[0] + n[0], o[1] + n[1]], ent: e.id }); }); continue; } // its traced outlines are closed shapes like any other
    const s = sk.sample(e, seg);
    for (let i = 1; i < s.length; i++) if (v2.dist(s[i - 1], s[i]) > 1e-9) segs.push({ a: s[i - 1], b: s[i], ent: e.id });
  }
  return segs;
}

function splitSegments(segs) {
  const cuts = segs.map(() => [0, 1]);
  const pair = (i, j) => {
    const A = segs[i], B = segs[j];
    const ax0 = Math.min(A.a[0], A.b[0]) - 1e-7, ax1 = Math.max(A.a[0], A.b[0]) + 1e-7, ay0 = Math.min(A.a[1], A.b[1]) - 1e-7, ay1 = Math.max(A.a[1], A.b[1]) + 1e-7;
    if (Math.max(B.a[0], B.b[0]) < ax0 || Math.min(B.a[0], B.b[0]) > ax1 || Math.max(B.a[1], B.b[1]) < ay0 || Math.min(B.a[1], B.b[1]) > ay1) return;
    const x = segSeg(A.a, A.b, B.a, B.b);
    if (x) { cuts[i].push(Math.min(1, Math.max(0, x.t))); cuts[j].push(Math.min(1, Math.max(0, x.u))); return; }
    // collinear overlap: split each at the other's endpoints
    const d = v2.sub(A.b, A.a); const L2 = v2.dot(d, d);
    if (Math.abs(v2.cross(v2.sub(B.a, A.a), d)) < 1e-9 * Math.sqrt(L2) && Math.abs(v2.cross(v2.sub(B.b, A.a), d)) < 1e-9 * Math.sqrt(L2)) {
      for (const q of [B.a, B.b]) { const t = v2.dot(v2.sub(q, A.a), d) / L2; if (t > 0 && t < 1) cuts[i].push(t); }
      const e = v2.sub(B.b, B.a); const M2 = v2.dot(e, e);
      for (const q of [A.a, A.b]) { const t = v2.dot(v2.sub(q, B.a), e) / M2; if (t > 0 && t < 1) cuts[j].push(t); }
    }
  };
  /* only segments whose boxes can meet, found in squares: every one against every other took 5.7 s for a drawing of 5000 shapes */
  if (segs.length < 200) { for (let i = 0; i < segs.length; i++) for (let j = i + 1; j < segs.length; j++) pair(i, j); }
  else {
    const box = segs.map((s) => [Math.min(s.a[0], s.b[0]) - 1e-6, Math.min(s.a[1], s.b[1]) - 1e-6, Math.max(s.a[0], s.b[0]) + 1e-6, Math.max(s.a[1], s.b[1]) + 1e-6]); let X0 = Infinity, Y0 = Infinity, X1 = -Infinity, Y1 = -Infinity; for (const b of box) { X0 = Math.min(X0, b[0]); Y0 = Math.min(Y0, b[1]); X1 = Math.max(X1, b[2]); Y1 = Math.max(Y1, b[3]); }
    const n = Math.min(400, Math.ceil(Math.sqrt(segs.length))), w = (X1 - X0) / n || 1, h = (Y1 - Y0) / n || 1, grid = new Map(), last = new Int32Array(segs.length).fill(-1); const c = (v, o, d) => Math.max(0, Math.min(n - 1, Math.floor((v - o) / d)));
    segs.forEach((s, j) => { const b = box[j], x0 = c(b[0], X0, w), x1 = c(b[2], X0, w), y0 = c(b[1], Y0, h), y1 = c(b[3], Y0, h); for (let x = x0; x <= x1; x++) for (let y = y0; y <= y1; y++) { const k = x * n + y, l = grid.get(k); if (!l) { grid.set(k, [j]); continue; } for (const i of l) if (last[i] !== j) { last[i] = j; pair(i, j); } l.push(j); } });
  }
  const out = [];
  segs.forEach((s, i) => {
    const ts = [...new Set(cuts[i].map((t) => Math.round(t * 1e9) / 1e9))].sort((a, b) => a - b);
    for (let k = 1; k < ts.length; k++) if (ts[k] - ts[k - 1] > 1e-9) out.push({ a: v2.lerp(s.a, s.b, ts[k - 1]), b: v2.lerp(s.a, s.b, ts[k]), ent: s.ent });
  });
  return out;
}

class NodeIndex {
  constructor(tol) { this.tol = tol; this.grid = new Map(); this.nodes = []; }
  key(x, y) { return `${Math.floor(x / this.tol)},${Math.floor(y / this.tol)}`; }
  get(p) {
    const gx = Math.floor(p[0] / this.tol), gy = Math.floor(p[1] / this.tol);
    for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) {
      const l = this.grid.get(`${gx + dx},${gy + dy}`); if (!l) continue;
      for (const id of l) if (v2.dist(this.nodes[id], p) < this.tol) return id;
    }
    const id = this.nodes.length; this.nodes.push(p); const k = `${gx},${gy}`; if (!this.grid.has(k)) this.grid.set(k, []); this.grid.get(k).push(id); return id;
  }
}

/** seg > 1 divides arcs and circles more finely (revolves use it: a coarse profile makes coarse faces that fillets cannot follow smoothly). */
export function computeRegions(sk, filter, seg = 1) { return regionsFromSegments(collectSegments(sk, filter, seg)); }
/** Planar arrangement of 2D segments [{a, b, ent}] → bounded faces (outer, holes, sample point, nesting fill). */
export function regionsFromSegments(raw) {
  if (!raw.length) return { faces: [], segs: [] };
  let span = 1; for (const s of raw) span = Math.max(span, Math.abs(s.a[0]), Math.abs(s.a[1]));
  const segs = splitSegments(raw);
  const ni = new NodeIndex(Math.max(1e-5, span * 1e-7)); // ends a few µm apart are one point (converted model edges)
  const edges = new Map(); // key -> {u,v,ent}
  for (const s of segs) { const u = ni.get(s.a), v = ni.get(s.b); if (u === v) continue; const k = u < v ? `${u}_${v}` : `${v}_${u}`; if (!edges.has(k)) edges.set(k, { u, v, ent: s.ent }); }
  const nodes = ni.nodes;
  // prune dangling
  let E = [...edges.values()]; let changed = true;
  while (changed) { changed = false; const deg = new Map(); for (const e of E) { deg.set(e.u, (deg.get(e.u) || 0) + 1); deg.set(e.v, (deg.get(e.v) || 0) + 1); } const n = E.filter((e) => deg.get(e.u) > 1 && deg.get(e.v) > 1); if (n.length !== E.length) { E = n; changed = true; } }
  // half edges
  const out = new Map(); const hes = [];
  for (const e of E) { const h1 = { from: e.u, to: e.v, ent: e.ent }, h2 = { from: e.v, to: e.u, ent: e.ent }; h1.twin = h2; h2.twin = h1; hes.push(h1, h2); for (const h of [h1, h2]) { if (!out.has(h.from)) out.set(h.from, []); out.get(h.from).push(h); } }
  for (const [n, l] of out) { const p = nodes[n]; for (const h of l) h.ang = v2.angle(v2.sub(nodes[h.to], p)); l.sort((a, b) => a.ang - b.ang); l.forEach((h, i) => (h.idx = i)); }
  const cycles = [];
  for (const h of hes) {
    if (h.visited) continue; const cyc = []; let c = h; let guard = 0;
    while (!c.visited && guard++ < 100000) { c.visited = true; cyc.push(c); const l = out.get(c.to); const tw = c.twin; c = l[(tw.idx - 1 + l.length) % l.length]; }
    const pts = cyc.map((x) => nodes[x.from]); const C = { pts, hes: cyc, ents: cyc.map((x) => x.ent), area: polyArea(pts), nodes: cyc.map((x) => x.from) };
    cyc.forEach((x) => (x.cycle = C)); cycles.push(C);
  }
  // components
  const parent = nodes.map((_, i) => i); const find = (i) => { while (parent[i] !== i) i = parent[i] = parent[parent[i]]; return i; }; /* no recursion: an outline of 15,000 arcs overflowed the stack */
  for (const e of E) parent[find(e.u)] = find(e.v);
  const pos = cycles.filter((c) => c.area > 1e-12), neg = cycles.filter((c) => c.area <= 1e-12);
  const faces = pos.map((c, i) => { const f = { index: i, outer: c.pts, outerEnts: c.ents, holes: [], holeEnts: [], area: c.area, comp: find(c.nodes[0]), loops: [c] }; c.face = f; return f; });
  for (const n of neg) {
    const comp = find(n.nodes[0]); const p = n.pts[0]; let best = null;
    for (const f of faces) if (f.comp !== comp && f.area > -n.area && pointInPoly(p, f.outer) && (!best || f.area < best.area)) best = f;
    if (best) { best.holes.push(n.pts); best.holeEnts.push(n.ents); best.loops.push(n); n.face = best; } else n.face = null;
  }
  // nesting depth fill rule: a face is material when enclosed by an odd number of loop components
  for (const f of faces) {
    f.sample = interiorPoint(f);
    const comps = new Set(); comps.add(f.comp);
    for (const g of faces) if (g.comp !== f.comp && !comps.has(g.comp) && pointInPoly(f.sample, g.outer)) comps.add(g.comp);
    f.depth = comps.size; f.filled = comps.size % 2 === 1; f.netArea = f.area + f.holes.reduce((s, h) => s + polyArea(h), 0);
  }
  // loop edge twin faces (for building walls only between material and void)
  for (const f of faces) f.loopData = f.loops.map((c) => ({ pts: c.pts, ents: c.ents, twins: c.hes.map((h) => (h.twin.cycle ? h.twin.cycle.face : null)) }));
  return { faces, nodes, edges: E };
}

export function interiorPoint(f) {
  const tris = THREE.ShapeUtils.triangulateShape(f.outer.map((p) => new THREE.Vector2(p[0], p[1])), f.holes.map((h) => h.map((p) => new THREE.Vector2(p[0], p[1]))));
  const all = [...f.outer, ...f.holes.flat()]; let best = null, ba = -1;
  for (const t of tris) { const a = all[t[0]], b = all[t[1]], c = all[t[2]]; const ar = Math.abs(v2.cross(v2.sub(b, a), v2.sub(c, a))); if (ar > ba) { ba = ar; best = [(a[0] + b[0] + c[0]) / 3, (a[1] + b[1] + c[1]) / 3]; } }
  return best || f.outer[0];
}

/** Pick the profile region (face) containing sketch point q (smallest containing). */
export function regionAt(regions, q) {
  let best = null;
  for (const f of regions.faces) if (pointInPoly(q, f.outer) && !f.holes.some((h) => pointInPoly(q, h)) && (!best || f.area < best.area)) best = f;
  return best;
}

/** Ordered open/closed chains of connected entities (for paths, thin features, ribs). */
export function computeChains(sk, entIds) {
  const ents = (entIds ? entIds.map((i) => sk.get(i)).filter(Boolean) : sk.entities().filter((e) => !e.construction && e.type !== 'text'));
  const pts = new Map(); const used = new Set(); const chains = [];
  for (const e of ents) { if (sk.isClosedEnt(e)) { const s = sk.sample(e); if (s.length > 2 && v2.dist(s[0], s[s.length - 1]) < 1e-9) s.pop(); chains.push({ pts: s, ents: [e.id], closed: true }); used.add(e.id); continue; } for (const p of sk.endpoints(e)) { if (!pts.has(p)) pts.set(p, []); pts.get(p).push(e); } }
  // coincident relations merge endpoint ids for chaining
  const alias = new Map(); for (const r of sk.rels) if (r.type === 'coincident') { alias.set(r.refs[1], r.refs[0]); }
  const A = (p) => { let k = p; let g = 0; while (alias.has(k) && g++ < 50) k = alias.get(k); return k; };
  const byPt = new Map(); for (const e of ents) if (!used.has(e.id)) for (const p of sk.endpoints(e)) { const k = A(p); if (!byPt.has(k)) byPt.set(k, []); byPt.get(k).push(e); }
  const near = (a, b) => v2.dist(a, b) < 1e-6;
  for (const start of ents) {
    if (used.has(start.id)) continue;
    // walk to one end
    let cur = start, fromPt = null; let guard = 0;
    const other = (e, p) => { const [a, b] = sk.endpoints(e); return A(a) === p ? A(b) : A(a); };
    let end = A(sk.endpoints(start)[0]);
    while (guard++ < 1000) { const l = (byPt.get(end) || []).filter((x) => x !== cur && !used.has(x.id)); if (l.length !== 1 || l[0] === start) break; cur = l[0]; end = other(cur, end); if (cur === start) break; }
    // now traverse from 'end' forward
    const chain = { pts: [], ents: [], closed: false }; let p = end; let e = cur; guard = 0;
    const visited = new Set();
    while (e && !visited.has(e.id) && guard++ < 1000) {
      visited.add(e.id); used.add(e.id); chain.ents.push(e.id);
      let s = sk.sample(e); const [a] = sk.endpoints(e); if (A(a) !== p) s = s.slice().reverse();
      if (chain.pts.length && near(chain.pts[chain.pts.length - 1], s[0])) s = s.slice(1);
      chain.pts.push(...s); p = other(e, p);
      const l = (byPt.get(p) || []).filter((x) => !visited.has(x.id) && !used.has(x.id)); e = l.length === 1 ? l[0] : null;
    }
    if (chain.pts.length > 2 && near(chain.pts[0], chain.pts[chain.pts.length - 1])) { chain.closed = true; chain.pts.pop(); }
    chains.push(chain);
  }
  return chains;
}
