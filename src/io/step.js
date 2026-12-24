// STEP (ISO 10303-21, AP214 automotive_design) export and import from triangles. Exact solids go through io/stepexact.js
// (performance plan 3.1.5); this is for a body without one, and gives an imported file's names and triangles.
//
// Export: every body becomes a MANIFOLD_SOLID_BREP rebuilt from the mesh: planar faces become PLANE faces
// with their real loops, cylindrical faces (holes, bosses, fillets along straight edges) become
// CYLINDRICAL_SURFACE faces, and the boundaries between faces are shared LINE / CIRCLE edges. Faces that
// are neither (cones, tori, splines) fall back to planar facets.
// Import: OpenCascade (occt-import-js, LGPL-2.1, vendored unmodified in vendor/occt/) reads the STEP B-rep
// and triangulates it per B-rep face; each face keeps its own face id here.
import { weldTol } from '../geom/mesh.js';

// ---------------- export ----------------
const num = (x) => { if (!isFinite(x) || Math.abs(x) < 1e-12) return '0.'; let s = String(+x.toPrecision(12)).toUpperCase(); if (s.includes('E')) { if (!s.split('E')[0].includes('.')) s = s.replace('E', '.E'); } else if (!s.includes('.')) s += '.'; return s; };
const str = (s) => `'${String(s).replace(/'/g, "''")}'`;
const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]], add = (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]], mul = (a, k) => [a[0] * k, a[1] * k, a[2] * k];
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]], dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2], len = (a) => Math.hypot(a[0], a[1], a[2]);
const unit = (a) => { const l = len(a) || 1; return [a[0] / l, a[1] / l, a[2] / l]; };
const perpTo = (n) => unit(Math.abs(n[0]) < 0.9 ? cross(n, [1, 0, 0]) : cross(n, [0, 1, 0]));
const HK = 4194304;

export function exportSTEP(bodies, name = 'Part1', opts = {}) {
  const ap242 = opts.schema === 'AP242';
  const breps = bodies.map((b) => ({ b, s: bodyBrep(b.geom) })).filter((x) => x.s.faces.length);
  if (breps.length < bodies.length) throw new Error(`${bodies.length - breps.length} of ${bodies.length} bod${bodies.length === 1 ? 'y' : 'ies'} could not be written as STEP.`); /* never left out without a word */
  const tolMax = Math.max(1e-5, ...breps.map((x) => x.s.maxDev * 2)); // curves sit on the mesh points within this
  const out = []; let id = 0; const E = (txt) => { id++; out.push(`#${id}=${txt};`); return `#${id}`; };
  const pt = (v) => E(`CARTESIAN_POINT('',(${num(v[0])},${num(v[1])},${num(v[2])}))`);
  const dir = (v) => { const u = unit(v); return E(`DIRECTION('',(${num(u[0])},${num(u[1])},${num(u[2])}))`); };
  const ax = (o, z, x) => E(`AXIS2_PLACEMENT_3D('',${pt(o)},${dir(z)},${dir(x)})`);
  // product structure
  const appCtx = E(ap242 ? "APPLICATION_CONTEXT('managed model based 3d engineering')" : "APPLICATION_CONTEXT('core data for automotive mechanical design processes')");
  E(ap242 ? `APPLICATION_PROTOCOL_DEFINITION('international standard','ap242_managed_model_based_3d_engineering',2011,${appCtx})` : `APPLICATION_PROTOCOL_DEFINITION('international standard','automotive_design',2000,${appCtx})`);
  const prodCtx = E(`PRODUCT_CONTEXT('',${appCtx},'mechanical')`); const pdCtx = E(`PRODUCT_DEFINITION_CONTEXT('part definition',${appCtx},'design')`);
  const prod = E(`PRODUCT(${str(name)},${str(name)},'',(${prodCtx}))`); E(`PRODUCT_RELATED_PRODUCT_CATEGORY('part',$,(${prod}))`);
  const pdf = E(`PRODUCT_DEFINITION_FORMATION('','',${prod})`); const pd = E(`PRODUCT_DEFINITION('design','',${pdf},${pdCtx})`); const pds = E(`PRODUCT_DEFINITION_SHAPE('','',${pd})`);
  const lu = E('(LENGTH_UNIT()NAMED_UNIT(*)SI_UNIT(.MILLI.,.METRE.))'), au = E('(NAMED_UNIT(*)PLANE_ANGLE_UNIT()SI_UNIT($,.RADIAN.))'), su = E('(NAMED_UNIT(*)SI_UNIT($,.STERADIAN.)SOLID_ANGLE_UNIT())');
  const unc = E(`UNCERTAINTY_MEASURE_WITH_UNIT(LENGTH_MEASURE(${num(+tolMax.toPrecision(2))}),${lu},'distance_accuracy_value','confusion accuracy')`);
  const gctx = E(`(GEOMETRIC_REPRESENTATION_CONTEXT(3)GLOBAL_UNCERTAINTY_ASSIGNED_CONTEXT((${unc}))GLOBAL_UNIT_ASSIGNED_CONTEXT((${lu},${au},${su}))REPRESENTATION_CONTEXT('Context3D','3D Context'))`);
  const origin = ax([0, 0, 0], [0, 0, 1], [1, 0, 0]);
  const solids = []; const styled = [];
  for (const { b, s } of breps) {
    const V = new Map(); const vtx = (i) => { if (!V.has(i)) V.set(i, E(`VERTEX_POINT('',${pt(s.verts[i])})`)); return V.get(i); };
    const edgeIds = new Map();
    const edgeId = (e) => {
      if (edgeIds.has(e)) return edgeIds.get(e); let curve;
      if (e.kind === 'circle') curve = E(`CIRCLE('',${ax(e.center, e.axis, sub(s.verts[e.a], e.center))},${num(e.r)})`);
      else { const A = s.verts[e.a], B = s.verts[e.b]; const d = sub(B, A); curve = E(`LINE('',${pt(A)},${E(`VECTOR('',${dir(d)},${num(len(d) || 1)})`)})`); }
      const r = E(`EDGE_CURVE('',${vtx(e.a)},${vtx(e.b)},${curve},.T.)`); edgeIds.set(e, r); return r;
    };
    const faces = [];
    for (const F of s.faces) {
      const bounds = F.loops.map((L, li) => { const oes = L.map((u) => E(`ORIENTED_EDGE('',*,*,${edgeId(u.e)},${u.fwd ? '.T.' : '.F.'})`)); return E(`${li === 0 ? 'FACE_OUTER_BOUND' : 'FACE_BOUND'}('',${E(`EDGE_LOOP('',(${oes.join(',')}))`)},.T.)`); });
      const surf = F.kind === 'cyl' ? E(`CYLINDRICAL_SURFACE('',${ax(F.center, F.axis, perpTo(F.axis))},${num(F.r)})`) : E(`PLANE('',${ax(F.origin, F.N, perpTo(F.N))})`);
      faces.push(E(`ADVANCED_FACE('',(${bounds.join(',')}),${surf},${F.kind === 'cyl' && !F.sense ? '.F.' : '.T.'})`));
    }
    const shell = E(`CLOSED_SHELL('',(${faces.join(',')}))`); const solid = E(`MANIFOLD_SOLID_BREP(${str(b.name || 'Body')},${shell})`); solids.push(solid);
    // part colour so other CAD systems show the same grey
    const col = E("COLOUR_RGB('',0.69,0.71,0.78)"); const fill = E(`FILL_AREA_STYLE_COLOUR('',${col})`); const fa = E(`FILL_AREA_STYLE('',(${fill}))`); const ssf = E(`SURFACE_STYLE_FILL_AREA(${fa})`); const sss = E(`SURFACE_SIDE_STYLE('',(${ssf}))`); const ssu = E(`SURFACE_STYLE_USAGE(.BOTH.,${sss})`); const psa = E(`PRESENTATION_STYLE_ASSIGNMENT((${ssu}))`); styled.push(E(`STYLED_ITEM('color',(${psa}),${solid})`));
  }
  const rep = E(`ADVANCED_BREP_SHAPE_REPRESENTATION(${str(name)},(${[origin, ...solids].join(',')}),${gctx})`);
  E(`SHAPE_DEFINITION_REPRESENTATION(${pds},${rep})`);
  if (styled.length) E(`MECHANICAL_DESIGN_GEOMETRIC_PRESENTATION_REPRESENTATION('',(${styled.join(',')}),${gctx})`);
  const now = new Date().toISOString().slice(0, 19);
  return ['ISO-10303-21;', 'HEADER;', "FILE_DESCRIPTION(('2DCAD part'),'2;1');", `FILE_NAME(${str(name + '.step')},'${now}',(''),(''),'2DCAD','2DCAD','');`, ap242 ? "FILE_SCHEMA(('AP242_MANAGED_MODEL_BASED_3D_ENGINEERING_MIM_LF { 1 0 10303 442 1 1 4 }'));" : "FILE_SCHEMA(('AUTOMOTIVE_DESIGN { 1 0 10303 214 1 1 1 1 }'));", 'ENDSEC;', 'DATA;', ...out, 'ENDSEC;', 'END-ISO-10303-21;', ''].join('\n');
}

function kasa(ids, verts, e1, e2, axis) { // algebraic circle fit in the plane normal to the axis
  let Sx = 0, Sy = 0, Sxx = 0, Syy = 0, Sxy = 0, Sxz = 0, Syz = 0, Sz = 0; const N = ids.length;
  for (const i of ids) { const v = verts[i]; const x = dot(v, e1), y = dot(v, e2), z = x * x + y * y; Sx += x; Sy += y; Sxx += x * x; Syy += y * y; Sxy += x * y; Sxz += x * z; Syz += y * z; Sz += z; }
  const M = [[Sxx, Sxy, Sx, Sxz], [Sxy, Syy, Sy, Syz], [Sx, Sy, N, Sz]];
  for (let i = 0; i < 3; i++) { let p = i; for (let k = i + 1; k < 3; k++) if (Math.abs(M[k][i]) > Math.abs(M[p][i])) p = k; [M[i], M[p]] = [M[p], M[i]]; if (!M[i][i]) return null; for (let k = 0; k < 3; k++) { if (k === i) continue; const f = M[k][i] / M[i][i]; for (let c = i; c < 4; c++) M[k][c] -= f * M[i][c]; } }
  const cx = M[0][3] / M[0][0] / 2, cy = M[1][3] / M[1][1] / 2; const r = Math.sqrt(Math.max(0, M[2][3] / M[2][2] + cx * cx + cy * cy)); if (!(r > 1e-6) || r > 1e5) return null;
  return { center: add(mul(e1, cx), mul(e2, cy)), r };
}
/** Cylinder through a curved face group, or null: { axis, center, r, dev, sense } (sense: normal points away from the axis) */
function triArea(t, tv, verts) { return len(cross(sub(verts[tv[t * 3 + 1]], verts[tv[t * 3]]), sub(verts[tv[t * 3 + 2]], verts[tv[t * 3]]))) / 2; }
function fitCyl(tris, tv, verts, triN) {
  // axis: least-weighted direction of the area-weighted normal covariance (slivers barely count)
  const C = [[0, 0, 0], [0, 0, 0], [0, 0, 0]]; let A = 0;
  for (const t of tris) { const a = triArea(t, tv, verts), n = triN[t]; A += a; for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) C[i][j] += a * n[i] * n[j]; }
  let axis = null; { const rows = C.map((r, i) => r.map((x, j) => x - (i === j ? 0 : 0))); // smallest eigenvector via inverse-free trick: cross of two rows of (C - λmin I)
    const tr = C[0][0] + C[1][1] + C[2][2]; let v = [1, 1, 1]; for (let it = 0; it < 60; it++) { const w = [0, 1, 2].map((i) => tr * v[i] - dot(C[i], v)); v = unit(w); } axis = v; void rows; }
  { let spread = 1; const n0 = triN[tris.reduce((m, t) => (triArea(t, tv, verts) > triArea(m, tv, verts) ? t : m), tris[0])]; for (const t of tris) if (triArea(t, tv, verts) > A * 1e-4) spread = Math.min(spread, dot(n0, triN[t])); if (spread > 0.9998) return null; }
  let off = 0; for (const t of tris) if (Math.abs(dot(triN[t], axis)) > 2e-3) off += triArea(t, tv, verts); if (off > A * 1e-4) return null;
  const e1 = perpTo(axis), e2 = cross(axis, e1); let ids = [...new Set(tris.flatMap((t) => [tv[t * 3], tv[t * 3 + 1], tv[t * 3 + 2]]))];
  // boundary points lying on a straight run (chord split points, tangent-seam scatter) are not surface points
  { const he = new Set(); for (const t of tris) for (let k = 0; k < 3; k++) he.add(tv[t * 3 + k] * HK + tv[t * 3 + ((k + 1) % 3)]);
    const nxt = new Map(), prv = new Map(); for (const h of he) { const a = Math.floor(h / HK), b = h % HK; if (he.has(b * HK + a)) continue; nxt.set(a, b); prv.set(b, a); }
    const skip = new Set(); for (const [v, n] of nxt) { const pv = prv.get(v); if (pv == null) continue; const A = verts[pv], Bv = verts[v], Cv = verts[n]; const d = sub(Cv, A); const l2 = dot(d, d); if (l2 < 1e-18) continue; const tt = dot(sub(Bv, A), d) / l2; if (tt > 0 && tt < 1 && len(sub(Bv, add(A, mul(d, tt)))) < 1e-5 * Math.sqrt(l2) + 1e-6) skip.add(v); }
    const clean = ids.filter((i) => !skip.has(i)); if (clean.length >= 6) ids = clean; }
  if (ids.length < 4) return null;
  // points on facet chords sit inside the true circle: trim them progressively and refit
  for (const lim of [3e-3, 1e-3, 1e-5]) { const r0 = kasa(ids, verts, e1, e2, axis); if (!r0) return null; const res = ids.map((i) => { const q = sub(verts[i], r0.center); return len(sub(q, mul(axis, dot(q, axis)))) - r0.r; });
    const mx = Math.max(...res); const keep = ids.filter((_, k) => res[k] > mx - Math.max(lim * r0.r, 1e-4)); if (keep.length < 4) return null; ids = keep; }
  const N = ids.length;
  const K = kasa(ids, verts, e1, e2, axis); if (!K || N < 4) return null; const { center, r } = K; let dev = 0;
  for (const i of ids) { const q = sub(verts[i], center); dev = Math.max(dev, Math.abs(len(sub(q, mul(axis, dot(q, axis)))) - r)); }
  if (dev > Math.max(3e-4, r * 3e-5)) return null;
  const t = tris[0]; const c = mul(add(add(verts[tv[t * 3]], verts[tv[t * 3 + 1]]), verts[tv[t * 3 + 2]]), 1 / 3); const q = sub(c, center);
  return { axis, center, r, dev, sense: dot(triN[t], sub(q, mul(axis, dot(q, axis)))) > 0 };
}

/**
 * B-rep faces of a closed triangle mesh: { verts, faces: [{ kind:'plane'|'cyl', loops:[[{ e, fwd }]], ... }], maxDev }.
 * Face boundaries are cut into chains at vertices shared by 3+ faces; each chain becomes one LINE or CIRCLE
 * edge used by both neighbouring faces. A cylinder with a boundary that is neither falls back to facets.
 */
function bodyBrep(g) {
  // a non-manifold mesh (edges shared by more than two triangles) can't be stitched into curve chains
  // reliably: write it with one straight edge per mesh segment instead, which every reader sews back
  const r = bodyBrepTry(g, false); if (!r.faces.length) return bodyBrepTry(g, true); /* its rounds could not be fitted: as facets */
  const uses = new Map(); for (const F of r.faces) for (const L of F.loops) for (const u of L) uses.set(u.e, (uses.get(u.e) || 0) + 1);
  for (const n of uses.values()) if (n !== 2) return bodyBrepTry(g, true);
  return r;
}
function bodyBrepTry(g, simple) {
  const p = g.attributes.position.array, fa = g.attributes.faceId.array; const nT = p.length / 9;
  const W = weldTol(p); const verts = W.verts.map((v) => [v.x, v.y, v.z]); const tv = W.tv;
  const triN = new Array(nT).fill(null), keep = [];
  for (let t = 0; t < nT; t++) { const a = tv[t * 3], b = tv[t * 3 + 1], c = tv[t * 3 + 2]; if (a === b || b === c || a === c) continue; const n = cross(sub(verts[b], verts[a]), sub(verts[c], verts[a])); const l = len(n); if (l < 1e-12) continue; triN[t] = mul(n, 1 / l); keep.push(t); }
  const byFid = new Map(); for (const t of keep) { const f = fa[t * 3]; if (!byFid.has(f)) byFid.set(f, []); byFid.get(f).push(t); }
  // surfaces of each face group (cylinder fits are cached; a demoted cylinder becomes facets)
  const cylFit = new Map(); const demoted = new Set(); const extraCorners = new Set(); const tol = 2e-4;
  for (let attempt = 0; attempt < 8; attempt++) {
    const groups = [];
    for (const [fid, tris] of byFid) {
      let nsum = [0, 0, 0], A = 0, off = 0; for (const t of tris) { const a = triArea(t, tv, verts); A += a; nsum = add(nsum, mul(triN[t], a)); } const N = unit(nsum);
      for (const t of tris) if (dot(triN[t], N) < 0.99999) off += triArea(t, tv, verts);
      if (off < A * 1e-4) { const d = dot(N, verts[tv[tris[0] * 3]]); if (tris.every((t) => [0, 1, 2].every((k) => Math.abs(dot(N, verts[tv[t * 3 + k]]) - d) < 1e-4))) { groups.push({ kind: 'plane', tris, N }); continue; } }
      if (!simple && !demoted.has(fid)) { if (!cylFit.has(fid)) cylFit.set(fid, fitCyl(tris, tv, verts, triN)); const C = cylFit.get(fid); if (C) { groups.push({ kind: 'cyl', tris, fid, ...C }); continue; } }
      for (const t of tris) groups.push({ kind: 'plane', tris: [t], N: triN[t] });
    }
    // connected components → faces
    const faces = []; const triFace = new Int32Array(nT).fill(-1);
    for (const G of groups) {
      let comps = [G.tris];
      if (G.tris.length > 1) {
        comps = []; const eMap = new Map(); const ek = (a, b) => (a < b ? a * HK + b : b * HK + a);
        for (const t of G.tris) for (let k = 0; k < 3; k++) { const key = ek(tv[t * 3 + k], tv[t * 3 + ((k + 1) % 3)]); if (!eMap.has(key)) eMap.set(key, []); eMap.get(key).push(t); }
        const seen = new Set(); for (const t0 of G.tris) { if (seen.has(t0)) continue; const comp = []; const st = [t0]; seen.add(t0); while (st.length) { const t = st.pop(); comp.push(t); for (let k = 0; k < 3; k++) for (const u of eMap.get(ek(tv[t * 3 + k], tv[t * 3 + ((k + 1) % 3)]))) if (!seen.has(u)) { seen.add(u); st.push(u); } } comps.push(comp); }
      }
      for (const comp of comps) { const fi = faces.length; faces.push({ ...G, tris: comp, loops: [] }); for (const t of comp) triFace[t] = fi; }
    }
    const owner = new Map(); for (const t of keep) for (let k = 0; k < 3; k++) owner.set(tv[t * 3 + k] * HK + tv[t * 3 + ((k + 1) % 3)], triFace[t]);
    // boundary loops (vertex ids, counter-clockwise around the outward normal)
    for (let fi = 0; fi < faces.length; fi++) {
      const F = faces[fi]; const next = new Map();
      for (const t of F.tris) for (let k = 0; k < 3; k++) { const a = tv[t * 3 + k], b = tv[t * 3 + ((k + 1) % 3)]; const tw = owner.get(b * HK + a); if (tw === undefined || tw === fi) continue; if (!next.has(a)) next.set(a, []); next.get(a).push(b); }
      const used = new Set();
      for (const [a0, outs] of next) for (const b0 of outs) {
        if (used.has(a0 * HK + b0)) continue; const L = [a0]; let a = a0, b = b0; used.add(a0 * HK + b0); let guard = 0;
        while (b !== a0 && guard++ < 1e6) { L.push(b); const cand = (next.get(b) || []).filter((c) => !used.has(b * HK + c)); if (!cand.length) break; a = b; b = cand[0]; used.add(a * HK + b); }
        if (b === a0 && L.length >= 2) F.loops.push(L);
      }
      if (F.kind === 'plane') { const area = (L) => { let s2 = [0, 0, 0]; for (let i = 0; i < L.length; i++) s2 = add(s2, cross(verts[L[i]], verts[L[(i + 1) % L.length]])); return dot(s2, F.N); }; F.loops.sort((x, y) => area(y) - area(x)); }
    }
    // a boolean split point lying on the straight segment between its neighbours (not a real curve point)
    const onChord = (L, i, open) => { const n = L.length; if (open && (i === 0 || i === n - 1)) return false; const a = verts[L[(i - 1 + n) % n]], b = verts[L[i]], c = verts[L[(i + 1) % n]]; const d = sub(c, a); const l2 = dot(d, d); if (l2 < 1e-18) return false; const t = dot(sub(b, a), d) / l2; if (t <= 0 || t >= 1) return false; return len(sub(b, add(a, mul(d, t)))) < 1e-6 * Math.sqrt(l2) + 1e-7; };
    // corners: vertices on more or fewer than two faces, plus splits requested by an earlier attempt
    const facesAt = new Map(); faces.forEach((F, fi) => F.loops.forEach((L) => L.forEach((v) => { if (!facesAt.has(v)) facesAt.set(v, new Set()); facesAt.get(v).add(fi); })));
    const isCorner = (v) => simple || facesAt.get(v).size !== 2 || extraCorners.has(v);
    // chains
    const chains = new Map(); let maxDev = 0; let retry = false;
    const classify = (seq, closed, A, B) => {
      const P = seq.filter((v, i) => i === 0 || i === seq.length - 1 || !onChord(seq, i, true)).map((v) => verts[v]); const cyls = [A, B].filter((F) => F && F.kind === 'cyl');
      const p0 = P[0], p1 = P[P.length - 1]; const d = sub(p1, p0); const L = len(d);
      if (!closed && L > 1e-9) {
        const u = mul(d, 1 / L); let dev = 0; for (const q of P) { const w = sub(q, p0); dev = Math.max(dev, len(sub(w, mul(u, dot(w, u))))); }
        // along a cylinder (tangent fillet seams) boolean points scatter a little; only the end points are written
        if (dev < tol || (cyls.length && dev < Math.max(tol, 2e-3 * Math.min(...cyls.map((C) => C.r))) && cyls.every((C) => Math.abs(dot(u, C.axis)) > 0.99999))) { dev = 0; for (const C of cyls) { if (Math.abs(dot(u, C.axis)) < 0.99999) return null; for (const q of [p0, p1]) { const w = sub(q, C.center); dev = Math.max(dev, Math.abs(len(sub(w, mul(C.axis, dot(w, C.axis)))) - C.r)); } } if (dev > tol * 5) return null; maxDev = Math.max(maxDev, dev); return { kind: 'line' }; }
      }
      for (const C of cyls) { // circle: constant height along the axis and the cylinder radius
        const h = P.map((q) => dot(sub(q, C.center), C.axis)); const h0 = h.reduce((x, y) => x + y, 0) / h.length; let dev = 0; for (const x of h) dev = Math.max(dev, Math.abs(x - h0));
        const ctr = add(C.center, mul(C.axis, h0)); let endDev = dev; P.forEach((q, i) => { const e = Math.abs(len(sub(q, ctr)) - C.r); dev = Math.max(dev, e); if (i === 0 || i === P.length - 1) endDev = Math.max(endDev, e); });
        if (endDev > tol * 5 || dev > Math.max(tol * 5, C.r * 6e-3) || P.length < 3) continue; dev = endDev; const other = cyls.find((x) => x !== C); if (other && Math.abs(Math.abs(dot(other.axis, C.axis)) - 1) > 1e-6) continue;
        let axis = C.axis; if (dot(cross(sub(P[0], ctr), sub(P[1], ctr)), axis) < 0) axis = mul(axis, -1);
        maxDev = Math.max(maxDev, dev); return { kind: 'circle', center: ctr, axis, r: C.r };
      }
      return null;
    };
    for (let fi = 0; fi < faces.length && !retry; fi++) {
      const F = faces[fi];
      F.uses = F.loops.map((L) => {
        const n = L.length; let start = L.findIndex(isCorner); let closed = false;
        if (start < 0) { closed = true; let m = -1; for (let i = 0; i < n; i++) if (!onChord(L, i) && (m < 0 || L[i] < L[m])) m = i; start = m < 0 ? 0 : m; } // same start for both faces
        const R = [...L.slice(start), ...L.slice(0, start)]; const uses = []; let cur = [R[0]];
        const flush = (endV) => { cur.push(endV); const f1 = cur.join(','), r1 = [...cur].reverse().join(','); const key = f1 <= r1 ? f1 : r1; uses.push({ key, fwd: key === f1, seq: cur }); cur = [endV]; };
        for (let i = 1; i < n; i++) { if (isCorner(R[i])) flush(R[i]); else cur.push(R[i]); }
        flush(R[0]);
        for (const u of uses) {
          if (chains.has(u.key)) continue; const nb = owner.get(u.seq[1] * HK + u.seq[0]); const canon = u.fwd ? u.seq : [...u.seq].reverse();
          const c = classify(canon, closed && uses.length === 1, F, faces[nb]);
          if (c) { chains.set(u.key, { ...c, a: canon[0], b: canon[canon.length - 1] }); continue; }
          retry = true; const cyl = [F, faces[nb]].filter((X) => X && X.kind === 'cyl');
          if (cyl.length) cyl.forEach((X) => demoted.add(X.fid)); else canon.slice(1, -1).forEach((v) => extraCorners.add(v)); // planar: split into straight pieces
        }
        return uses;
      });
    }
    if (retry) continue;
    for (const F of faces) {
      F.loops = F.uses.map((uses) => uses.map((u) => ({ e: chains.get(u.key), fwd: u.fwd }))); delete F.uses;
      if (F.kind === 'plane') F.origin = verts[tv[F.tris[0] * 3]];
    }
    return { verts, faces: faces.filter((F) => F.loops.length), maxDev };
  }
  return { verts, faces: [], maxDev: 0 };
}

// ---------------- import ----------------
let occtPromise = null;
function loadOcct() {
  if (occtPromise) return occtPromise;
  const base = new URL('../../vendor/occt/', import.meta.url).href;
  occtPromise = new Promise((res, rej) => {
    const go = () => globalThis.occtimportjs({ locateFile: (f) => base + f }).then(res, rej);
    if (globalThis.occtimportjs) return go();
    const s = document.createElement('script'); s.src = base + 'occt-import-js.js'; s.onload = go; s.onerror = () => rej(new Error('Unable to load the STEP reader')); document.head.appendChild(s);
  });
  return occtPromise;
}
export function setOcctLoader(fn) { occtPromise = fn(); } // headless tests

/** A STEP file's text and its solids' own names, in the file's order ('' where it has none). `all`: how many solids it writes. Also runs in the reading worker, as readMeshes does. */
export function bodyNames(bytes) {
  let text; try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); } /* some programs write names in the computer's own letters instead: Western, or Cyrillic where several such letters follow each other */
  catch { text = new TextDecoder('windows-1252').decode(bytes); if (/[\u00c0-\u00ff]{3}/.test(text)) text = new TextDecoder('windows-1251').decode(bytes); }
  const names = new Map(); for (const [, id, n] of text.matchAll(/#(\d+)\s*=\s*(?:MANIFOLD_SOLID_BREP|BREP_WITH_VOIDS)\s*\(\s*'((?:[^']|'')*)'/g)) names.set(id, n);
  const order = []; for (const [, l] of text.matchAll(/SHAPE_REPRESENTATION\s*\(\s*'(?:[^']|'')*'\s*,\s*\(([^)]*)\)/g)) for (const [, id] of l.matchAll(/#(\d+)/g)) if (names.has(id) && !order.includes(id)) order.push(id);
  /* the ways a STEP file writes letters outside plain ASCII: \X2\00F6\X0\, \X4\0001F600\X0\, \X\F6 (one byte), \S\v (a letter 128 lower) */
  const hex = (h, n) => (h.match(new RegExp(`.{${n}}`, 'g')) || []).map((c) => { const q = parseInt(c, 16); return q <= 0x10ffff ? String.fromCodePoint(q) : ''; }).join('');
  const plain = (s) => s.replace(/''/g, "'").replace(/\\\\|\\X2\\([0-9A-Fa-f]*)\\X0\\|\\X4\\([0-9A-Fa-f]*)\\X0\\|\\X\\([0-9A-Fa-f]{2})|\\S\\([\x20-\x7e])|\\P[A-I]\\|\\N\\/g, (a, x2, x4, x1, sh) => (a === '\\\\' ? '\\' : x2 != null ? String.fromCharCode(...(x2.match(/.{4}/g) || []).map((c) => parseInt(c, 16))) : x4 != null ? hex(x4, 8) : x1 != null ? hex(x1, 2) : sh ? String.fromCharCode(sh.charCodeAt(0) + 128) : a === '\\N\\' ? ' ' : '')).trim();
  return { text, order: order.map((id) => { const n = plain(names.get(id)); return /^none$/i.test(n) ? '' : n; }), all: names.size, plain };
}
/** What the reader does with a file. Text of this function also runs in the reading worker (readInWorker), so it uses nothing outside itself. */
function readMeshes(occt, bytes, merge, bodyNames) {
  const r = occt.ReadStepFile(bytes, { linearUnit: 'millimeter', linearDeflectionType: 'bounding_box_ratio', linearDeflection: 0.0015, angularDeflection: 0.25 });
  if (!r || !r.success) throw new Error('The file could not be read as STEP');
  const out = [];
  for (const m of r.meshes) {
    const P = m.attributes.position.array, I = m.index.array; const nT = I.length / 3; const pos = new Float32Array(nT * 9); const face = new Int32Array(nT).fill(0);
    for (let t = 0; t < nT; t++) for (let k = 0; k < 3; k++) { const v = I[t * 3 + k]; pos[t * 9 + k * 3] = P[v * 3]; pos[t * 9 + k * 3 + 1] = P[v * 3 + 1]; pos[t * 9 + k * 3 + 2] = P[v * 3 + 2]; }
    (m.brep_faces || []).forEach((bf, i) => { for (let t = bf.first; t <= bf.last; t++) face[t] = i; });
    out.push({ name: m.name || '', pos, face, color: m.color || null });
  }
  if (!out.length) throw new Error('The STEP file contains no solid or surface geometry');
  const { text, order, all } = bodyNames(bytes);
  // older 2DCAD files stored curved faces as single-triangle facets: join them back into smooth faces
  if (/FILE_NAME\([^;]*'2DCADCAM'/.test(text.slice(0, 4000))) for (const m of out) m.face = merge(m.pos, m.face);
  // several solids in one part all come with the part's name, or none: each solid's own name is in the file, in the same order
  if (out.every((m) => m.name === out[0].name) || out.some((m) => m.name.includes('\ufffd'))) {
    if (order.length === out.length && all === out.length) out.forEach((m, i) => { if (order[i]) m.name = order[i]; });
  }
  for (const m of out) m.name ||= 'Body';
  return out;
}
/** The same in a worker of its own, so a large file does not freeze the window (Windows 22b: 26 s). Null where there are no workers, or it does not start. */
async function readInWorker(buffer) {
  if (typeof Worker === 'undefined' || typeof document === 'undefined') return null; let w = null, url = null;
  try {
    const base = new URL('../../vendor/occt/', import.meta.url).href; const get = async (f) => { const r = await fetch(base + f); if (!r.ok) throw new Error(`${f}: ${r.status}`); return r; };
    const code = document.getElementById('occt-src')?.textContent /* the one-file app */ || await (await get('occt-import-js.js')).text(); const wasm = await (await get('occt-import-js.wasm')).arrayBuffer();
    url = URL.createObjectURL(new Blob([code, `\n;self.onmessage = async (e) => { try { const occt = await occtimportjs({ wasmBinary: e.data.wasm }); self.postMessage({ up: true }); const out = (${readMeshes})(occt, new Uint8Array(e.data.buf), ${mergeFacets}, ${bodyNames}); self.postMessage({ out }, out.flatMap((m) => [m.pos.buffer, m.face.buffer])); } catch (x) { self.postMessage({ err: String(x?.message || x) }); } };`], { type: 'text/javascript' }));
    let up = false; const buf = buffer.slice(0); w = new Worker(url);
    const r = await new Promise((res, rej) => { w.onerror = (e) => rej(new Error(e.message || 'the STEP worker did not start')); w.onmessage = ({ data }) => { if (data.up) up = true; else res(data); }; w.postMessage({ wasm, buf }, [wasm, buf]); });
    if (r.out) return r.out; if (up) throw Object.assign(new Error(r.err), { read: true }); throw new Error(r.err);
  } catch (e) { if (e.read) throw e; console.warn('STEP is read on the page:', e); return null; }
  finally { w?.terminate(); if (url) URL.revokeObjectURL(url); }
}
/** Read a STEP file → [{ name, pos: Float32Array (non-indexed xyz), face: Int32Array (per triangle B-rep face index), color }] */
export async function importSTEP(buffer) {
  if (!buffer.byteLength) throw new Error('The file is empty (0 KB). It holds no model, so pick another copy or export it again.');
  return (await readInWorker(buffer)) || readMeshes(await loadOcct(), new Uint8Array(buffer), mergeFacets, bodyNames);
}

function mergeFacets(pos, face) {
  const nT = face.length; const count = new Map(); for (let t = 0; t < nT; t++) count.set(face[t], (count.get(face[t]) || 0) + 1);
  const key = (i) => `${Math.round(pos[i] * 1e4)},${Math.round(pos[i + 1] * 1e4)},${Math.round(pos[i + 2] * 1e4)}`;
  const N = []; for (let t = 0; t < nT; t++) { const o = t * 9; const ux = pos[o + 3] - pos[o], uy = pos[o + 4] - pos[o + 1], uz = pos[o + 5] - pos[o + 2], vx = pos[o + 6] - pos[o], vy = pos[o + 7] - pos[o + 1], vz = pos[o + 8] - pos[o + 2]; const n = [uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx]; const l = Math.hypot(...n) || 1; N.push(n.map((x) => x / l)); }
  const parent = new Map(); const find = (x) => { while (parent.get(x) !== x) { parent.set(x, parent.get(parent.get(x))); x = parent.get(x); } return x; };
  for (let t = 0; t < nT; t++) parent.set(face[t], face[t]);
  const edges = new Map();
  for (let t = 0; t < nT; t++) { if (count.get(face[t]) !== 1) continue; for (let k = 0; k < 3; k++) { const a = key(t * 9 + k * 3), b = key(t * 9 + ((k + 1) % 3) * 3); const e = a < b ? a + '|' + b : b + '|' + a; const o = edges.get(e); if (o == null) edges.set(e, t); else { const n1 = N[o], n2 = N[t]; if (n1[0] * n2[0] + n1[1] * n2[1] + n1[2] * n2[2] > 0.9) parent.set(find(face[o]), find(face[t])); } } }
  const out = new Int32Array(nT); for (let t = 0; t < nT; t++) out[t] = find(face[t]); return out;
}
// compact storage of imported meshes inside the part file
export const b64 = { enc(arr) { const u = new Uint8Array(arr.buffer, arr.byteOffset, arr.byteLength); let s = ''; for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode.apply(null, u.subarray(i, i + 0x8000)); return btoa(s); }, dec(str, T) { const s = atob(str); const u = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) u[i] = s.charCodeAt(i); return new T(u.buffer); } };
