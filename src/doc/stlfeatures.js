// The features of the STL tab: Check and Repair, Lay Flat, Scale, Plane Cut, Combine, Hollow, Smooth, Fewer Triangles and
// Convert to Solid. The work on triangles is in geom/meshtools.js, the finding of flat and round faces in geom/recognise.js.
// Lay Flat, Scale, Plane Cut and Combine work on exact bodies too and keep them exact.
import * as THREE from 'three';
import { Frame, rad } from '../util/math.js';
import { FACE, csg, isEmpty, transformGeom, remapFaces, makeGeom, orient, bboxOf, signedVolume, boxesOverlap } from '../geom/mesh.js';
import { brepOf, meshExact, transformExact, prismExact, booleanExact, volumeOf, shellExact } from '../geom/kernel.js';
import { checkMesh, repairMesh, lighterMesh, smoothMesh, hollowMesh } from '../geom/meshtools.js';
import { toExact } from '../geom/recognise.js';

const many = (n, one, more = one + 's') => `${n.toLocaleString('en')} ${n === 1 ? one : more}`;
const mm = (x) => `${+x.toPrecision(3)} mm`;
const triangles = (g) => g.attributes.position.count / 3;
const bodyField = (label = 'Bodies (none picked: all)') => ({ type: 'sel', key: 'bodies', filter: ['body'], icon: 'solidBodies', color: 'c1', optional: true, label });
/** The picked bodies, or all of them. */
function picked(ctx, refs) { const all = ctx.bodies.filter((b) => !b.hidden); if (!refs?.length) { if (!all.length) throw new Error('There is no body in this part'); return all; } const L = refs.map((r) => ctx.bodies.find((b) => b.id === r.id)).filter(Boolean); if (!L.length) throw new Error('The picked body no longer exists'); return L; }
/** The bodies made of triangles among them; says so when there are none. */
function meshes(ctx, refs, what) { const L = picked(ctx, refs).filter((b) => !brepOf(b.geom)); if (!L.length) throw new Error(`${what} is for bodies made of triangles (from an STL). This one is already an exact solid`); return L; }
const local = (id) => (id % 4096);

/** A body's shape moved, turned or scaled by m; an exact one stays exact while m keeps its angles. */
export function placed(g, m, rename = (id) => id) {
  const X = brepOf(g), s = [0, 1, 2].map((k) => new THREE.Vector3().setFromMatrixColumn(m, k).length()); if (X && Math.max(...s) - Math.min(...s) < 1e-9 * Math.max(...s)) return meshExact(transformExact(X, m, rename));
  return remapFaces(transformGeom(g, m), rename);
}
const about = (p, m) => new THREE.Matrix4().makeTranslation(p.x, p.y, p.z).multiply(m).multiply(new THREE.Matrix4().makeTranslation(-p.x, -p.y, -p.z));
const boxAll = (L) => L.reduce((B, b) => B.union(bboxOf(b.geom)), new THREE.Box3());

/** A block that starts at the plane and reaches r to every side and along its normal, as { geom, exact }, every face named fid. */
function halfSpace(fr, r, fid, exact) {
  const at = (x, y, z) => fr.o.clone().addScaledVector(fr.x, x * r).addScaledVector(fr.y, y * r).addScaledVector(fr.n, z * r); const ring = (z) => [at(-1, -1, z), at(1, -1, z), at(1, 1, z), at(-1, 1, z)], A = ring(0), B = ring(2);
  if (exact) return prismExact([A, B], fid);
  const P = [], q = (a, b, c, d) => { for (const v of [a, b, c, a, c, d]) P.push(v.x, v.y, v.z); }; q(A[0], A[3], A[2], A[1]); q(...B); for (let i = 0; i < 4; i++) { const j = (i + 1) % 4; q(A[i], A[j], B[j], B[i]); } return orient(makeGeom(P, new Array(P.length / 3).fill(fid)));
}
const DOWN = { 'Top Plane': [0, -1, 0], 'Front Plane': [0, 0, -1], 'Right Plane': [-1, 0, 0] };
/** The turn that brings direction a onto b; straight round when they are opposite. */
function turnTo(a, b) { const m = new THREE.Matrix4(), d = a.dot(b); if (d > 1 - 1e-14) return m; if (d < -1 + 1e-12) { const x = Math.abs(a.x) < 0.9 ? new THREE.Vector3(1, 0, 0) : new THREE.Vector3(0, 1, 0); return m.makeRotationAxis(x.cross(a).normalize(), Math.PI); } return m.makeRotationFromQuaternion(new THREE.Quaternion().setFromUnitVectors(a, b)); }
const noted = (ctx, f, t) => ctx.notes?.set(f.uid, t);

/** How Convert to Solid's warning starts when no body could be converted (with "Leave a body that cannot be converted"). */
export const NOT_SOLID = 'Not converted, still a mesh: ';

export const STL_FEATURES = {
  meshRepair: {
    title: 'Check and Repair', icon: 'stlRepair', kind: 'mod', uses: () => [],
    defaults: () => ({ bodies: [], gaps: true, specks: true }),
    marks: (ctx, p) => { const L = []; for (const b of picked(ctx, p.bodies)) if (!brepOf(b.geom)) for (const q of checkMesh(b.geom).lines) { L.push(...q); if (L.length > 1.2e6) break; } return new Float32Array(L); },
    pm: () => [{ title: 'Bodies', fields: [bodyField()] }, { title: 'What to repair', fields: [{ type: 'check', key: 'gaps', label: 'Close the gaps' }, { type: 'check', key: 'specks', label: 'Remove loose specks' }, { type: 'info', text: 'Triangles facing the wrong way, doubled or without width are always put right. The faults found are drawn in red.' }] }],
    build(ctx, f) {
      const L = meshes(ctx, f.p.bodies, 'Check and Repair'), sum = { holes: 0, turned: 0, lost: 0, specks: 0 }; let open = 0, touch = 0, k = 0;
      for (const b of L) { const from = k, R = repairMesh(b.geom, { gaps: f.p.gaps, specks: f.p.specks, name: (i) => { k = Math.max(k, from + i + 1); return FACE(f.uid, 1 + ((from + i) % 4000)); } }); if (isEmpty(R.geom)) throw new Error('Nothing would be left of this body'); for (const q in sum) sum[q] += R.did[q]; open += R.open; touch += R.touch; ctx.replaceBody(b, R.geom); }
      const did = [sum.holes && `${many(sum.holes, 'gap')} closed`, sum.turned && `${many(sum.turned, 'triangle')} turned the right way round`, sum.lost && `${many(sum.lost, 'broken triangle')} removed`, sum.specks && `${many(sum.specks, 'loose speck')} removed`].filter(Boolean);
      if (open) ctx.warnings.set(f.uid, `${many(open, 'side')} still open, so this is not a solid yet${f.p.gaps ? '' : ': tick "Close the gaps"'}`); noted(ctx, f, `${did.length ? `Repaired: ${did.join(', ')}.` : open ? '' : touch ? 'The surface is closed.' : 'No faults were found. The surface is closed and sound.'}${touch && !open ? ' It touches itself along some edges, which is fine for a mesh but not for Convert to Solid.' : ''}`.trim());
    },
  },
  layFlat: {
    title: 'Lay Flat', icon: 'stlLayFlat', kind: 'mod', uses: () => [],
    defaults: () => ({ face: null, plane: 'Top Plane', centre: false }),
    pm: () => [{ title: 'Face that goes down', fields: [{ type: 'sel', key: 'face', filter: ['planarFace'], icon: 'sel_face', single: true, color: 'c1' }] }, { title: 'Lay it on', fields: [{ type: 'combo', key: 'plane', options: Object.keys(DOWN) }, { type: 'check', key: 'centre', label: 'Center it on the origin' }, { type: 'info', text: 'The whole part turns with the face.' }] }],
    build(ctx, f) {
      const p = f.p; if (!p.face) throw new Error('Select the flat face that goes down'); const R = ctx.faceRef(p.face); if (!R) throw new Error('The picked face no longer exists'); if (!R.face.planar) throw new Error('The picked face is not flat');
      const down = new THREE.Vector3(...(DOWN[p.plane] || DOWN['Top Plane'])), n = R.face.normal.clone().normalize(), T = turnTo(n, down); const at = (R.face.point || R.face.centroid).clone().applyMatrix4(T); let L = ctx.bodies;
      const M = new THREE.Matrix4().makeTranslation(...down.clone().multiplyScalar(-at.dot(down)).toArray()).multiply(T); const box = new THREE.Box3(); const G = L.map((b) => { const g = placed(b.geom, M); if (p.centre) box.union(bboxOf(g)); return g; });
      const c = p.centre ? box.getCenter(new THREE.Vector3()).negate() : null; if (c) c.addScaledVector(down, -c.dot(down)); L.forEach((b, i) => ctx.replaceBody(b, c && c.length() > 1e-9 ? placed(b.geom, new THREE.Matrix4().makeTranslation(c.x, c.y, c.z).multiply(M)) : G[i]));
    },
  },
  scaleBody: {
    title: 'Scale', icon: 'stlScale', kind: 'mod', uses: () => [],
    defaults: () => ({ bodies: [], how: 'By a factor', k: 1, kx: 1, ky: 1, kz: 1, same: true, along: 'Longest side', size: 100, from: 'Origin' }),
    pm: () => [{ title: 'Bodies', fields: [bodyField()] }, { title: 'Scale', fields: [{ type: 'radio', key: 'how', options: ['By a factor', 'To a size', 'Inches read as mm (× 25.4)', 'mm read as inches (÷ 25.4)'] },
      { type: 'check', key: 'same', label: 'Same in all directions', when: (q) => q.how === 'By a factor' }, { type: 'num', key: 'k', unit: '', label: 'Factor', min: 1e-6, step: 0.1, when: (q) => q.how === 'By a factor' && q.same }, ...['x', 'y', 'z'].map((a) => ({ type: 'num', key: 'k' + a, unit: '', label: `Factor ${a.toUpperCase()}`, min: 1e-6, step: 0.1, when: (q) => q.how === 'By a factor' && !q.same })),
      { type: 'combo', key: 'along', label: 'Side', options: ['Longest side', 'X', 'Y', 'Z'], when: (q) => q.how === 'To a size' }, { type: 'num', key: 'size', unit: 'mm', label: 'New size', min: 1e-3, when: (q) => q.how === 'To a size' }] }, { title: 'About', fields: [{ type: 'combo', key: 'from', options: ['Origin', 'Middle of the bodies'] }] }],
    build(ctx, f) {
      const p = f.p, L = picked(ctx, p.bodies), box = boxAll(L), s = box.getSize(new THREE.Vector3()); let k = [1, 1, 1];
      if (p.how === 'To a size') { const now = { X: s.x, Y: s.y, Z: s.z }[p.along] ?? Math.max(s.x, s.y, s.z); if (!(now > 1e-9)) throw new Error('The body has no size in this direction'); k.fill(p.size / now); } else if (/25\.4/.test(p.how)) k.fill(/÷/.test(p.how) ? 1 / 25.4 : 25.4); else k = p.same !== false ? [p.k, p.k, p.k] : [p.kx, p.ky, p.kz];
      if (!k.every((x) => x > 0 && Number.isFinite(x))) throw new Error('A scale factor must be above 0'); const M = about(p.from === 'Origin' ? new THREE.Vector3() : box.getCenter(new THREE.Vector3()), new THREE.Matrix4().makeScale(...k)); const exact = L.some((b) => brepOf(b.geom));
      for (const b of L) { const g = placed(b.geom, M); if (isEmpty(g)) throw new Error('The scaled body would be too small'); ctx.replaceBody(b, g); }
      if (exact && L.some((b) => !brepOf(b.geom))) ctx.warnings.set(f.uid, 'Scaled differently in each direction, a round face is no longer round, so the body is a mesh from here on'); const t = boxAll(L).getSize(new THREE.Vector3()); noted(ctx, f, `New size: ${[t.x, t.y, t.z].map((x) => +x.toFixed(2)).join(' × ')} mm.`);
    },
    dims: (p) => (p.how === 'To a size' ? [{ key: 'size', label: 'Size', unit: 'mm' }] : []),
  },
  planeCut: {
    title: 'Plane Cut', icon: 'stlPlaneCut', kind: 'mod', uses: () => [],
    defaults: () => ({ plane: null, off: 0, rev: false, keep: 'One side', bodies: [] }),
    pm: () => [{ title: 'Cutting plane', fields: [{ type: 'flipsel', key: 'plane', flip: 'rev', filter: ['plane', 'planarFace'], single: true, color: 'c1' }, { type: 'num', key: 'off', unit: 'mm', label: 'Offset' }] }, { title: 'Keep', fields: [{ type: 'radio', key: 'keep', options: ['One side', 'Both sides'] }, { type: 'info', text: 'The arrow button swaps the side that is kept.', when: (q) => q.keep !== 'Both sides' }] }, { title: 'Bodies', collapsed: true, fields: [bodyField()] }],
    build(ctx, f) {
      const p = f.p; if (!p.plane) throw new Error('Select a plane or a flat face to cut with'); const fr0 = ctx.resolvePlane(p.plane); if (!fr0) throw new Error('Select a plane or a flat face to cut with'); const L = picked(ctx, p.bodies), box = boxAll(L);
      const n = fr0.n.clone(), o = fr0.o.clone().addScaledVector(n, p.off || 0), mid = box.getCenter(new THREE.Vector3()); o.add(mid.clone().sub(o).projectOnPlane(n)); const r = box.getSize(new THREE.Vector3()).length() * 1.1 + Math.abs(mid.clone().sub(o).dot(n)) + 1;
      const side = (up, fid) => { const fr = Frame.fromPointNormal(o, up ? n : n.clone().negate()); fr.o.copy(o); return { mesh: null, exact: null, of(exact) { return exact ? (this.exact ||= halfSpace(fr, r, fid, true)) : (this.mesh ||= halfSpace(fr, r, fid, false)); } }; };
      const gone = side(!p.rev, FACE(f.uid, 1)), kept = side(!!p.rev, FACE(f.uid, 2)); let met = false; const more = [];
      const cut = (g, S) => { const X = brepOf(g); if (X) { const Y = booleanExact(X, S.of(true), 'subtract'); return volumeOf(Y) < 1e-9 ? null : meshExact(Y); } if (!boxesOverlap(g, S.of(false))) return g; const q = csg(g, S.of(false), 'subtract'); return isEmpty(q) ? null : q; };
      for (const b of L) { const B = bboxOf(b.geom); const d = [0, 1, 2, 3, 4, 5, 6, 7].map((i) => new THREE.Vector3(i & 1 ? B.max.x : B.min.x, i & 2 ? B.max.y : B.min.y, i & 4 ? B.max.z : B.min.z).sub(o).dot(n)); if (Math.max(...d) < 1e-6 || Math.min(...d) > -1e-6) continue; /* all on one side */
        const V = Math.abs(brepOf(b.geom) ? volumeOf(brepOf(b.geom)) : signedVolume(b.geom)), a = cut(b.geom, gone); if (a && Math.abs(Math.abs(signedVolume(a)) - V) < V * 1e-9) continue; const c = p.keep === 'Both sides' ? cut(b.geom, kept) : null; met = true; if (a) ctx.replaceBody(b, a); else ctx.bodies = ctx.bodies.filter((x) => x !== b); if (c) more.push({ id: `${f.uid}-${more.length}`, geom: c, name: `${b.name} (other side)`, uid: f.uid }); }
      if (!met) throw new Error('The plane does not go through the part. Change its offset, or pick another plane'); ctx.bodies.push(...more); if (!ctx.bodies.length) throw new Error('Nothing would be left');
    },
    dims: () => [{ key: 'off', label: 'Offset', unit: 'mm' }],
  },
  combine: {
    title: 'Combine', icon: 'stlCombine', kind: 'mod', uses: () => [],
    defaults: () => ({ op: 'Add', main: null, bodies: [] }),
    pm: () => [{ title: 'Operation', fields: [{ type: 'radio', key: 'op', options: ['Add', 'Subtract', 'Common'] }] }, { title: 'Main body', when: (q) => q.op === 'Subtract', fields: [{ type: 'sel', key: 'main', filter: ['body'], icon: 'solidBodies', single: true, color: 'c1', when: (q) => q.op === 'Subtract' }] }, { title: 'Bodies', fields: [{ type: 'sel', key: 'bodies', filter: ['body'], icon: 'solidBodies', color: 'c2' }] }],
    build(ctx, f) {
      const p = f.p, get = (r) => ctx.bodies.find((b) => b.id === r?.id), sub = p.op === 'Subtract'; let L = [...new Set((p.bodies || []).map(get).filter(Boolean))]; const main = sub ? get(p.main) : L[0]; if (sub && !main) throw new Error('Select the main body, the one that is cut'); L = L.filter((b) => b !== main); if (!main || !L.length) throw new Error(sub ? 'Select the bodies to cut away from the main body' : 'Select at least two bodies');
      const op = { Add: 'union', Subtract: 'subtract', Common: 'intersect' }[p.op]; let g = main.geom; const V0 = signedVolume(g), apart = L.filter((b) => !boxesOverlap(main.geom, b.geom)); let took = false;
      if (op === 'intersect' && apart.length) throw new Error('These bodies share no material');
      for (const b of L) { const X = brepOf(g), Y = brepOf(b.geom); let r = null;
        if (X && Y) { const Z = op === 'intersect' ? (() => { const rest = booleanExact(X, Y, 'subtract'); return volumeOf(rest) < 1e-9 ? X : volumeOf(X) - volumeOf(rest) < 1e-9 ? null : booleanExact(X, rest, 'subtract'); })() : booleanExact(X, Y, op); if (Z && volumeOf(Z) > 1e-9) r = meshExact(Z); }
        else r = op !== 'union' && !boxesOverlap(g, b.geom) ? (op === 'subtract' ? g : null) : csg(g, b.geom, op);
        if (!r || isEmpty(r)) throw new Error(op === 'intersect' ? 'These bodies share no material' : 'Nothing would be left of the main body'); g = r; }
      took = Math.abs(signedVolume(g) - V0) > 1e-9 * Math.abs(V0); if (sub && !took) ctx.warnings.set(f.uid, 'These bodies do not reach into the main body, so nothing was cut'); ctx.bodies = ctx.bodies.filter((b) => !L.includes(b)); ctx.replaceBody(main, g); delete main.loose;
    },
  },
  hollow: {
    title: 'Hollow', icon: 'stlHollow', kind: 'mod', uses: () => [],
    defaults: () => ({ t: 2, faces: [], bodies: [] }),
    pm: () => [{ title: 'Wall', fields: [{ type: 'num', key: 't', unit: 'mm', icon: 'depth', min: 0.01 }] }, { title: 'Open faces', fields: [{ type: 'sel', key: 'faces', filter: ['face'], icon: 'sel_face', color: 'c2', optional: true, label: 'None picked: closed all round' }] }, { title: 'Bodies', collapsed: true, fields: [bodyField()] }],
    build(ctx, f) {
      const p = f.p, open = new Map(); for (const r of p.faces || []) { const R = ctx.faceRef(r); if (R) (open.get(R.body) || open.set(R.body, new Set()).get(R.body)).add(R.face.id); } const L = p.bodies?.length ? picked(ctx, p.bodies) : open.size ? [...open.keys()] : picked(ctx, null); const id = (fid) => FACE(f.uid, 16 + 2 * (local(fid) % 1000)); let cells = 0;
      for (const b of L) { const rm = open.get(b) || new Set(), X = brepOf(b.geom); if (X) { let Y; try { Y = shellExact(X, rm, p.t, false, id); } catch { throw new Error('This exact body could not be hollowed. Use Shell on the Features tab, or another thickness'); } if (!(volumeOf(Y) < volumeOf(X) - 1e-9)) throw new Error('This exact body could not be hollowed all round. Pick a face to leave open'); ctx.replaceBody(b, meshExact(Y)); continue; }
        const R = hollowMesh(b.geom, { t: p.t, open: rm, innerId: id }); cells = Math.max(cells, R.cells); ctx.replaceBody(b, R.geom); }
      noted(ctx, f, cells ? `The hollow follows the shape in steps of about ${mm(cells)}.` : ''); if (!open.size) ctx.notes?.set(f.uid, `${ctx.notes.get(f.uid) || ''} It is closed all round: for printing with resin or powder, cut a hole to let the rest out.`.trim());
    },
    dims: () => [{ key: 't', label: 'T', unit: 'mm' }],
  },
  smoothMesh: {
    title: 'Smooth', icon: 'stlSmooth', kind: 'mod', uses: () => [],
    defaults: () => ({ rounds: 10, keepEdges: true, angle: 40, bodies: [] }),
    pm: () => [{ title: 'Smoothing', fields: [{ type: 'int', key: 'rounds', label: 'Strength', min: 1, max: 200 }, { type: 'check', key: 'keepEdges', label: 'Keep sharp edges and flat faces' }, { type: 'num', key: 'angle', unit: 'deg', label: 'Sharp from', min: 1, max: 179, when: (q) => q.keepEdges }] }, { title: 'Bodies', collapsed: true, fields: [bodyField()] }],
    build(ctx, f) { let far = 0; for (const b of meshes(ctx, f.p.bodies, 'Smooth')) { const R = smoothMesh(b.geom, f.p); far = Math.max(far, R.far); ctx.replaceBody(b, R.geom); } noted(ctx, f, `The surface moved ${mm(far)} at most.`); },
  },
  fewerTriangles: {
    title: 'Fewer Triangles', icon: 'stlFewer', kind: 'mod', uses: () => [],
    defaults: () => ({ how: 'Limit how far the surface moves', tol: 0.01, pct: 50, bodies: [] }),
    pm: () => [{ title: 'Fewer triangles', fields: [{ type: 'radio', key: 'how', options: ['Limit how far the surface moves', 'Keep a share of the triangles'] }, { type: 'num', key: 'tol', unit: 'mm', label: 'At most', min: 1e-5, step: 0.01, when: (q) => !/share/.test(q.how) }, { type: 'num', key: 'pct', unit: '', label: 'Keep %', min: 0.1, max: 100, when: (q) => /share/.test(q.how) }] }, { title: 'Bodies', collapsed: true, fields: [bodyField()] }],
    build(ctx, f) { let a = 0, z = 0, far = 0, short = false; for (const b of meshes(ctx, f.p.bodies, 'Fewer Triangles')) { const n = triangles(b.geom), R = lighterMesh(b.geom, /share/.test(f.p.how) ? { want: Math.max(4, Math.round((n * f.p.pct) / 100)) } : { tol: f.p.tol }); a += n; z += triangles(R.geom); far = Math.max(far, R.tol); if (R.short) short = true; ctx.replaceBody(b, R.geom); } if (short) ctx.warnings.set(f.uid, 'This is as few as the shape allows: with fewer, its edges would be lost'); noted(ctx, f, `${many(a, 'triangle')} became ${z.toLocaleString('en')}. The surface moved ${mm(far)} at most.`); },
  },
  toSolid: {
    title: 'Convert to Solid', base: 'ConvertToSolid', icon: 'stlToSolid', kind: 'mod', uses: () => [],
    defaults: () => ({ bodies: [], auto: true, tol: 0.01, keep: false }),
    pm: (p) => [{ title: 'Bodies', fields: [p.from ? bodyField('Bodies (none picked: those of the STL)') : bodyField(), { type: 'check', key: 'keep', label: 'Leave a body that cannot be converted' }] }, { title: 'Finding faces', fields: [{ type: 'check', key: 'auto', label: 'Find the accuracy by itself' }, { type: 'num', key: 'tol', unit: 'mm', label: 'Accuracy', min: 1e-5, step: 0.01, when: (q) => !q.auto }, { type: 'info', text: 'Finds flat faces, cylinders, cones, spheres and rounds, and makes an exact solid of them. A free curved surface stays as small flat faces.' }] }],
    build(ctx, f) {
      const own = f.p.from && !f.p.bodies?.length ? ctx.bodies.filter((b) => b.uid === f.p.from).map((b) => ({ t: 'body', id: b.id })) : null; if (own && !own.length) throw new Error('The imported body no longer exists'); /* from: the import it was added with (its tick box), so other bodies of the part are left alone */
      const L = meshes(ctx, own || f.p.bodies, 'Convert to Solid'), sum = {}, not = []; let k = 0, left = 0; for (const b of L) { const from = k; let R; try { R = toExact(b.geom, { tol: f.p.auto === false ? f.p.tol : 0, name: (i) => { k = Math.max(k, from + i + 1); return FACE(f.uid, 1 + ((from + i) % 4000)); } }); } catch (e) { if (!f.p.keep) throw e; k = from; not.push([b.name, e.message]); continue; } for (const [q, n] of Object.entries(R.found)) sum[q] = (sum[q] || 0) + n; left += R.left; ctx.replaceBody(b, meshExact(R.solids[0])); R.solids.slice(1).forEach((X, i) => ctx.bodies.push({ id: `${f.uid}-${b.id}-${i + 1}`, geom: meshExact(X), name: `${b.name} ${i + 2}`, uid: f.uid })); }
      const word = { plane: 'flat face', cyl: 'cylinder', cone: 'cone', sphere: 'sphere', torus: 'round' }; if (not.length) ctx.warnings.set(f.uid, not.length === L.length ? `${NOT_SOLID}${not[0][1]}` : `${not.length} of ${L.length} bodies stayed a mesh. ${not[0][0]}: ${not[0][1]}`); if (not.length === L.length) return;
      noted(ctx, f, `Exact solid: ${Object.entries(word).filter(([q]) => sum[q]).map(([q, w]) => many(sum[q], w)).join(', ')}.`); if (left) ctx.warnings.set(f.uid, `${not.length ? `${ctx.warnings.get(f.uid)}. ` : ''}${many(left, 'triangle')} on free curved surfaces stayed as small flat faces. The part is an exact solid, but those areas are not smooth`);
    },
  },
};
/** The Imported feature, and with the tick box a Convert to Solid step for its bodies after it. */
export function stlSteps(d, file, r) { const f = { uid: d.uid(), type: 'imported', name: d.nextName('Imported'), p: { source: file.name, bodies: r.bodies } }; return r.solid ? [f, { uid: d.uid(), type: 'toSolid', name: d.nextName('ConvertToSolid'), p: { ...STL_FEATURES.toSolid.defaults(), from: f.uid, keep: true } }] : [f]; }
/** After the build: a Convert to Solid step that converted nothing is taken out again, and the reason said. Returns the reason, or null. */
export function dropFailed(d, ctx, uid) {
  const i = d.features.findIndex((f) => f.uid === uid); if (i < 0) return null; const e = ctx.errors.get(uid), w = ctx.warnings.get(uid); const why = e || (w?.startsWith(NOT_SOLID) ? w.slice(NOT_SOLID.length) : null); if (!why) return null;
  d.features.splice(i, 1); if (d.rollback != null && d.rollback > i) d.rollback--; return why;
}
export const rotation = (p) => new THREE.Matrix4().makeRotationFromEuler(new THREE.Euler(rad(p.rx || 0), rad(p.ry || 0), rad(p.rz || 0), 'ZYX'));
export { about, boxAll };
