// Exact cutters for a chamfer along a profile of lines and arcs on a flat face, wider than the arcs are round (a rail's or a toothed pulley's end:
// 0.5 mm along an edge that runs into R0.2 rounds). The kernel's own chamfer gives up there: the rounds' offset would turn inside out.
// The material to go is every point nearer to the profile than the chamfer reaches at its height, so it is the sum of simple pieces: along a line a
// straight prism of the triangular section, along an arc the section turned about the arc's axis, cut off at the axis where the chamfer reaches past it
// (what lies beyond is nearer to the lines beside it). The same holds for an inside corner, where the pieces are added.
// A fillet along such a profile is the same with a hollow round for the section's third side (round: true, d1 = d2 = the radius): how deep it goes depends on the
// distance from the profile alone there too.
import * as THREE from 'three';
import { edgeFrames } from '../geom/mesh.js';
import { prismExact, wedgeExact, roundCutterExact } from '../geom/kernel.js';

const near = (a, b, tol) => Math.abs(a - b) <= tol;
/** The cutters for one chain of edges [{ edge, rev }], as exact solids: { convex, tools }. d1 is measured on the chain's first edge's first face, d2 on the other. Throws when the chain is not such a profile. */
export function profileCutters(T, chain, d1, d2, fid, circles, round = false) {
  if (chain.length > 600) throw new Error('too many edges in one profile');
  const flat = chain[0].edge.faces.filter((f) => T.faces.get(f)?.planar && chain.every((c) => c.edge.faces.includes(f)));
  /* the flat face the profile lies on: every wall stands upright on it. A straight edge between two flat faces can lie on either */
  let why = null; for (const f of flat) { try { return cuttersOn(T, [chain], f, d1, d2, [fid], circles, round); } catch (e) { why = e; } } throw why || new Error('not a profile on a flat face');
}
/** The same for several chains that meet in corners on one flat face (the whole end of a rail: lines, rounds and bevels), cut and measured as one outline. */
export function outlineCutters(T, chains, face, d1, d2, fids, circles, round = false) { if (chains.reduce((n, c) => n + c.length, 0) > 600) throw new Error('too many edges in one outline'); return cuttersOn(T, chains, face, d1, d2, fids, circles, round); }
/** A fillet's cutter round a whole circle on a flat face (a hole's edge so near the outline that the two rounds meet, which the kernel does not join). */
export function ringCutter(T, edge, r, fid, circles) {
  const face = edge.faces.find((f) => { const F = T.faces.get(f); return F?.planar && circles.some((q) => near(Math.abs(q.n.dot(F.normal.clone().normalize())), 1, 1e-9) && edge.pts.every((p) => near(p.distanceTo(q.c), q.r, 2e-5 + 1e-5 * q.r))); }); if (face === undefined) throw new Error('not a circle on a flat face');
  const N = T.faces.get(face).normal.clone().normalize(), C = circles.find((q) => near(Math.abs(q.n.dot(N)), 1, 1e-9) && edge.pts.every((p) => near(p.distanceTo(q.c), q.r, 2e-5 + 1e-5 * q.r))), wall = T.faces.get(edge.faces.find((f) => f !== face)); if (!wall?.cyl || Math.abs(wall.cyl.axis.dot(N)) < 0.9999 || !near(wall.cyl.r, C.r, 1e-3 + 1e-3 * C.r)) throw new Error('the wall of the circle does not stand upright');
  const { frames, convex } = edgeFrames(T, edge, false), F = frames[0], out = edge.pts[0].clone().sub(C.c).normalize(), s = convex ? 1 : -1, k = (F.f1 === face ? F.u1 : F.u2).dot(out) > 0 ? 1 : -1, eps = Math.max(1e-3, r * 0.02) * 2, R = C.r; if (k < 0 && r >= R) throw new Error('the radius is too large for the circle');
  const tool = turnRound([[R + k * r, 0], [R, -s * r], [R - s * k * eps, -s * r], [R - s * k * eps, s * eps], [R + k * r, s * eps]], [R + k * r, -s * r], r, C.c, out, N, 2 * Math.PI, fid);
  return { convex, tools: [tool], want: (1 - Math.PI / 4) * r * r * 2 * Math.PI * (R + k * r * ((5 / 6 - Math.PI / 4) / (1 - Math.PI / 4))) };
}
function cuttersOn(T, chains, face, d1, d2, fids, circles, round) {
  const read = chains.map((c) => piecesOf(T, c, face, d1, d2, circles, chains.length > 1 || round, round)), [R0] = read; if (read.some((r) => r.convex !== R0.convex)) throw new Error('an edge turns from outside to inside'); if (read.some((r) => !near(r.dp, R0.dp, 1e-9) || !near(r.dq, R0.dq, 1e-9))) throw new Error('the two distances are not on the same side everywhere');
  const { convex, N, dp, dq, size, eps, ext } = R0, leans = round && read.some((q) => q.pieces.some((p) => p.th)); const s = convex ? 1 : -1;
  /* where two chains' ends meet (or one's own two ends): the way each leaves its end, and whether the face turns inwards or outwards there */
  const tangent = (q, x) => (q.C ? N.clone().cross(x.clone().sub(q.C.c)).normalize().multiplyScalar(Math.sign(q.sweep)) : q.t.clone()); const inP = (q, x) => (q.C ? x.clone().sub(q.C.c).normalize().multiplyScalar(q.inward ? -1 : 1) : q.uP);
  const ends = []; read.forEach(({ pieces }, c) => { if (chains[c].closed) return; const a = pieces[0], b = pieces[pieces.length - 1]; ends.push({ c, w: 0, round: !!a.C, th: a.th, v: a.a, out: tangent(a, a.a).negate(), uP: inP(a, a.a) }, { c, w: 1, round: !!b.C, th: b.th, v: b.b, out: tangent(b, b.b), uP: inP(b, b.b) }); });
  let more = 0; for (const e of ends) { const o = ends.filter((x) => x !== e && x.v.distanceTo(e.v) < 1e-4); if (o.length > 1) throw new Error('more than two edges meet in a corner'); if (!o.length) continue; e.mate = o[0]; const turn = -o[0].out.dot(e.uP); e.wide = turn < 1e-6; e.turned = e.wide && (e.round || o[0].round); if (e.wide && Math.abs((e.th || Math.PI / 2) - (o[0].th || Math.PI / 2)) > 1e-6) throw new Error('two walls that lean differently meet in an inside corner'); e.past = e.th || o[0].th ? 4 : 0; /* where a round ends in it: turned about the corner instead of mitred */
    if (e.wide && !e.turned) { const m = e.out.clone().sub(o[0].out).normalize(); if (m.dot(e.out) < 0.3) throw new Error('the outline turns back on itself'); e.m = m; const half = Math.acos(Math.min(1, m.dot(e.out))); more += (round ? dp ** 3 * (5 / 6 - Math.PI / 4) : (dq * dp * dp) / 6) * (Math.tan(half) - half); } } /* a wide corner of two lines is mitred: that much more goes than round the point */
  const endAt = (c, w) => ends.find((e) => e.c === c && e.w === w); const beside = new Set(chains.flatMap((ch) => ch.flatMap((c) => c.edge.faces)));
  const tools = read.flatMap(({ pieces }, c) => toolsOf(T, pieces, !!chains[c].closed, { N, s, eps, dp, dq, beside, fid: fids[c], endAt: (w) => endAt(c, w), round }));
  const done = new Set(); for (const e of ends) { if (!e.turned || done.has(e)) continue; done.add(e.mate); const a = Math.atan2(e.uP.clone().cross(e.mate.uP).dot(N), e.uP.dot(e.mate.uP)); if (Math.abs(a) < 1e-4) continue; const at = (r, h) => e.v.clone().addScaledVector(e.uP, r).addScaledVector(N, h);
    if (round) { tools.push(turnRound([[dp, 0], [0, -s * dp], [0, s * eps * 2], [dp, s * eps * 2]], [dp, -s * dp], dp, e.v, e.uP, N, a, fids[e.c])); continue; }
    tools.push(wedgeExact({ ring: [at(0, s * eps * 1.5), at(dp + eps * 1.5, s * eps * 1.5 * (dq / dp)), at(0, -s * dq)], A: e.v, D: N, sweep: a, fid: fids[e.c] })); }
  const open = (c, w) => { const e = endAt(c, w); return !!e && !e.mate; };
  if (leans) { /* walls that lean: each edge's section times its length, the corners allowed for */ let want = 0, n = 0; for (const q of read.flatMap((x) => x.pieces)) { const th = q.th || Math.PI / 2, A = q.bow?.area ?? dp * dp * (1 / Math.tan(th / 2) - (Math.PI - th) / 2); n++; want += A * (q.C ? Math.abs(q.sweep) * Math.max(0, q.C.r + (q.inward ? -0.223 : 0.223) * dp) : q.a.distanceTo(q.b)); } return { convex, tools, want, slack: want * 0.03 + 0.15 * n * dp ** 3 }; }
  return { convex, tools, want: R0.lean * amount(T, chains.map((chain, c) => ({ chain, ext: [0, 1].map((w) => (open(c, w) ? ext : 0)), stop: [0, 1].map((w) => (open(c, w) ? stopAt(T, read[c].pieces, w, face) : null)) })), face, N, dp, dq, round) + more };
}
/** In an inside corner a piece is cut back along the wall it runs into; one so short that it would lose most of itself (a 0.6 mm bevel between two such corners) ends square instead. */
const tooShort = (E, out, reach, len) => { const k = E.dot(out); return k < 0 && (reach * Math.sqrt(Math.max(0, 1 - k * k))) / -k > 0.4 * len; };
/** Where an outline ends in an inside corner, the wall it runs into: beyond it nothing goes. */
function stopAt(T, pieces, w, face) { const q = w ? pieces[pieces.length - 1] : pieces[0], v = w ? q.b : q.a; const t = q.C ? T.faces.get(face).normal.clone().normalize().cross(v.clone().sub(q.C.c)).normalize().multiplyScalar(Math.sign(q.sweep)) : q.t.clone(), back = w ? t.negate() : t; let n = null;
  for (const e of T.edges) { if (e.closed || !e.faces.includes(face) || !(e.pts[0].distanceTo(v) < 1e-4 || e.pts[e.pts.length - 1].distanceTo(v) < 1e-4)) continue; const o = e.pts[0].distanceTo(v) < 1e-4 ? e.pts[1] : e.pts[e.pts.length - 2]; if (o.clone().sub(v).normalize().dot(back) > 0.9999) continue; const id = e.faces.find((f) => f !== face), F = T.faces.get(id); n = F?.planar ? F.normal : wallAt(T, id, v); if (n && (q.C || !F?.planar || tooShort(n, back.clone().negate(), q.dp, q.a.distanceTo(q.b))) && n.dot(back) > 0) n = back; }
  return n && n.dot(back) > 1e-3 ? { v, n } : null; }
/** A fillet of radius r along a straight edge between the flat face and a round wall that runs along it (a rail's side): its section in the plane across the edge at a. Points as [along the flat face, away from it into the ball's side], and the area it takes. */
function besideRound(a, t, uP, N, NQ, s, r, cyl, circles) {
  if (Math.abs(cyl.axis.dot(t)) < 0.99999) throw new Error('a round wall does not run along the edge'); let c = cyl.center, R = cyl.r;
  /* the exact centre and radius, where the wall's end is a circle's arc: the picture's are a little off */
  for (const q of circles) { if (Math.abs(q.n.dot(t)) < 1 - 1e-8 || !near(q.r, R, 2e-3 * R)) continue; const d = q.c.clone().sub(cyl.center); if (d.addScaledVector(t, -d.dot(t)).length() < 2e-3 * R) { c = q.c; R = q.r; break; } }
  const up = N.clone().multiplyScalar(-s), w = c.clone().sub(a), W = [w.dot(uP), w.dot(up)], within = -w.dot(NQ) * s > 0, D = within ? R - r : R + r; if (!near(Math.hypot(...W), R, 1e-3 + 1e-4 * R)) throw new Error('a round wall does not run along the edge'); if (D < 0.05 * r) throw new Error('the round wall is tighter than the radius');
  const q = D * D - (r - W[1]) ** 2; if (q < 0) throw new Error('no room for the radius beside the round wall'); const x = [W[0] - Math.sqrt(q), W[0] + Math.sqrt(q)].find((v) => v > 1e-9); if (x === undefined) throw new Error('no room for the radius beside the round wall');
  const C = [x, r], k = R / Math.hypot(C[0] - W[0], C[1] - W[1]), T2 = [W[0] + (C[0] - W[0]) * k, W[1] + (C[1] - W[1]) * k], T1 = [x, 0]; const L = Math.hypot(...T2); if (L > R) throw new Error('the radius is too large beside the round wall');
  const arc = (m, rr, p, z) => { const A = Math.atan2(p[1] - m[1], p[0] - m[0]); let B = Math.atan2(z[1] - m[1], z[0] - m[0]) - A; B = Math.atan2(Math.sin(B), Math.cos(B)); return Array.from({ length: 65 }, (_, i) => [m[0] + rr * Math.cos(A + (B * i) / 64), m[1] + rr * Math.sin(A + (B * i) / 64)]); };
  const round = arc(C, r, T1, T2), P = [[0, 0], ...round, ...arc(W, R, T2, [0, 0])]; let area = 0; P.forEach((p, i) => { const z = P[(i + 1) % P.length]; area += (p[0] * z[1] - z[0] * p[1]) / 2; });
  const n2 = [T2[0] - W[0], T2[1] - W[1]].map((v) => (v / R) * (within ? 1 : -1)), at = (p) => uP.clone().multiplyScalar(p[0]).addScaledVector(up, p[1]); return { T1: at(T1), T2: at(T2), mid: at(round[32]), out: at(n2), sag: (L * L) / (8 * R), area: Math.abs(area) };
}
function piecesOf(T, chain, face, d1, d2, circles, upright, round = false) {
  const N = T.faces.get(face).normal.clone().normalize(); const [dp, dq] = chain[0].edge.faces[0] === face ? [d1, d2] : [d2, d1]; const size = Math.max(d1, d2), eps = Math.max(1e-3, size * 0.02), ext = size * 1.5 + 0.05;
  let convex = null, lean = 1; const pieces = []; /* lean: a single straight edge may be between faces that are not square to each other (a rail's 45 degree flats): its section is that much smaller */
  for (const { edge, rev } of chain) {
    if (edge.closed) throw new Error('a closed edge'); const { frames, convex: cx } = edgeFrames(T, edge, rev); if (convex === null) convex = cx; else if (convex !== cx) throw new Error('an edge turns from outside to inside');
    const pts = rev ? [...edge.pts].reverse() : edge.pts, a = pts[0], b = pts[pts.length - 1]; const F = frames[Math.floor(frames.length / 2)]; const wall = edge.faces.find((f) => f !== face), W = T.faces.get(wall); if (!W) throw new Error('an edge with one face');
    const on = F.f1 === face, uQ = on ? F.u2 : F.u1;
    if (round && edge.line && W.cyl) { const t = b.clone().sub(a).normalize(); pieces.push({ a, b, t, uP: on ? F.u1 : F.u2, uQ, NQ: (on ? F.N2 : F.N1).clone().normalize(), dp, dq, th: Math.acos(Math.max(-1, Math.min(1, F.u1.dot(F.u2)))), bow: besideRound(a, t, on ? F.u1 : F.u2, N, (on ? F.N2 : F.N1), cx ? 1 : -1, dp, W.cyl, circles) }); continue; }
    if (edge.line && W.planar) { const t = b.clone().sub(a).normalize(), uP = on ? F.u1 : F.u2; const sin = Math.sqrt(Math.max(0, 1 - uP.dot(uQ) ** 2)); if (round && sin < 0.99999) { const th = Math.acos(uP.dot(uQ)); if (th < 0.35 || th > Math.PI - 0.1) throw new Error('a wall of the profile leans too far'); pieces.push({ a, b, t, uP, uQ, NQ: W.normal, dp, dq, th }); continue; } if ((upright || chain.length > 1) && sin < 0.999) throw new Error('a wall of the profile leans'); lean = sin; pieces.push({ a, b, t, uP, uQ, NQ: W.normal, dp, dq }); continue; }
    const m = pts[Math.floor(pts.length / 2)]; const C = circles.find((q) => near(Math.abs(q.n.dot(N)), 1, 1e-9) && [a, m, b].every((x) => near(x.distanceTo(q.c), q.r, 2e-5 + 1e-5 * q.r) && near(x.clone().sub(q.c).dot(N), 0, 2e-5))); if (!C) throw new Error('not a line or an arc');
    if (!W.cyl || pts.some((x) => !near(x.distanceTo(C.c), C.r, 1e-3))) throw new Error('a wall of the profile is not round'); const up = Math.sign(uQ.dot(N)); if (Math.abs(uQ.dot(N)) < 0.9999) throw new Error('a wall of the profile leans');
    const rel = (x) => x.clone().sub(C.c), turn = (x, y) => Math.atan2(rel(x).cross(rel(y)).dot(N), rel(x).dot(rel(y))); const s1 = turn(a, m), s2 = turn(m, b); if (s1 * s2 <= 0) throw new Error('an arc that is not read right');
    pieces.push({ a, b, C, sweep: s1 + s2, inward: (on ? F.u1 : F.u2).dot(rel(m)) < 0, up, dp, dq });
  }
  /* an arc drawn in two or more parts (a toothed pulley's rounds) is turned in one go */
  const joins = (p, q) => p.C && q.C && p.inward === q.inward && p.up === q.up && near(p.C.r, q.C.r, 1e-5) && p.C.c.distanceTo(q.C.c) < 1e-5 && p.sweep * q.sweep > 0 && Math.abs(p.sweep + q.sweep) < 6;
  for (let i = 0; i + 1 < pieces.length;) { const p = pieces[i], q = pieces[i + 1]; if (joins(p, q)) pieces.splice(i, 2, { ...p, b: q.b, sweep: p.sweep + q.sweep }); else i++; }
  if (chain.closed && pieces.length > 2 && joins(pieces[pieces.length - 1], pieces[0])) { const p = pieces.pop(); pieces[0] = { ...pieces[0], a: p.a, sweep: p.sweep + pieces[0].sweep }; }
  return { pieces, convex, N, dp, dq, size, eps, ext, lean };
}
/** Which way a round wall looks at the corner v (a rail's ball groove begins there): the piece before it ends on the plane that touches the wall there, or in an inside corner square to itself: a wall that turns off only a little would cut it back past its own start. */
function wallAt(T, id, v) { if (!T.faces.get(id)?.cyl) return null; for (const e of T.edges) { if (e.closed || !e.faces.includes(id)) continue; const k = e.pts[0].distanceTo(v) < 1e-4 ? 0 : e.pts[e.pts.length - 1].distanceTo(v) < 1e-4 ? -1 : null; if (k === null || e.line) continue; const F = edgeFrames(T, e, false).frames.at(k); /* the arc on the flat face: its other way in is along the wall */
  const n = (F.f1 === id ? F.N1 : F.N2).clone().normalize(); return n; } return null; }
/** A fillet's section turned about the axis through A along N: [where it leaves the flat face, where it leaves the wall, the corners outside], as [distance from the axis along out, height], the round between the first two about `mid`; cut off at the axis. */
function turnRound(Q, mid, r, A, out, N, sweep, fid) {
  let [T1, T2, ...rest] = Q; const at = ([x, h]) => A.clone().addScaledVector(out, x).addScaledVector(N, h), dir = (q) => Math.atan2(q[1] - mid[1], q[0] - mid[0]); const o = rest[rest.length - 1];
  if (T1[0] < -1e-9) { if (T2[0] <= 1e-9) throw new Error('nothing to turn'); const up = Math.sign(T1[1] - mid[1]), h = Math.sqrt(Math.max(0, r * r - mid[0] ** 2)); T1 = [0, mid[1] + up * h]; rest = [...rest.slice(0, -1), [0, o[1]]]; }
  let a = dir(T1), b = dir(T2); while (b - a > Math.PI) b -= 2 * Math.PI; while (b - a < -Math.PI) b += 2 * Math.PI; if (Math.abs(b - a) < 1e-6) throw new Error('nothing to turn'); const m = [mid[0] + r * Math.cos((a + b) / 2), mid[1] + r * Math.sin((a + b) / 2)];
  return roundCutterExact({ ring: [T1, T2, ...rest].map(at), mid: at(m), turn: { A, D: N, sweep }, fid });
}
function toolsOf(T, pieces, closed, { N, s, eps, dp, dq, beside, fid, endAt, round }) {
  /* a fillet's: from the flat face round to the wall, then outside a hair off both */
  const bow = (p, uP, uQ, NQ, th = Math.PI / 2, B = null) => { if (B) { const on = (v) => p.clone().add(v), h = eps * 2, w = h + 2 * B.sag; return { ring: [on(B.T1), on(B.T2), on(B.T2).addScaledVector(B.out, w), p.clone().addScaledVector(NQ, s * w).addScaledVector(N, s * h), on(B.T1).addScaledVector(N, s * h)], mid: on(B.mid) }; }
     const L = dp / Math.tan(th / 2), T1 = p.clone().addScaledVector(uP, L), T2 = p.clone().addScaledVector(uQ, L), h = s * eps * 2; return { ring: [T1, T2, T2.clone().addScaledVector(NQ, h), p.clone().addScaledVector(NQ, h).addScaledVector(N, h), T1.clone().addScaledVector(N, h)], mid: p.clone().addScaledVector(uP.clone().add(uQ).normalize(), dp / Math.sin(th / 2) - dp) }; };
  /* the section at p: a triangle, its corner a hair out past both faces */
  const section = (p, uP, uQ, NQ) => { const T1 = p.clone().addScaledVector(uP, dp), T2 = p.clone().addScaledVector(uQ, dq), ch = T1.clone().sub(T2).normalize(); return [T1.addScaledVector(ch, eps * 1.5), p.clone().addScaledVector(N.clone().add(NQ).normalize(), s * eps * 2), T2.addScaledVector(ch, -eps * 1.5)]; };
  const n = pieces.length;
  /* an open end: on past the corner, and back onto the flat face it runs into there, so it neither stops short nor digs in beyond */
  const endFace = (v, out) => { const L = new Set(); for (const e of T.edges) if (!e.closed && (e.pts[0].distanceTo(v) < 1e-4 || e.pts[e.pts.length - 1].distanceTo(v) < 1e-4)) for (const f of e.faces) if (f !== -1 && !beside.has(f)) L.add(f); if (L.size !== 1) return null; const id = [...L][0], F = T.faces.get(id); if (F?.planar) return F.normal; const n = wallAt(T, id, v); return n && n.dot(out) < 0 ? out.clone() : n; };
  return pieces.flatMap((q, i) => {
    const first = !closed && i === 0 ? endAt(0) : null, last = !closed && i === n - 1 ? endAt(1) : null;
    if (!q.C && round) { const stop = (p, out, end) => { if (end?.turned) return { o: p, n: out }; if (end?.mate && !end.wide) return { o: p.clone().addScaledVector(out, end.past ? end.past * dp : eps), n: out }; /* beyond a wall that leans outwards there is still some of the part */
        let E = end?.mate ? end.m : end ? endFace(p, out) : out; if (E && end && !end.mate && tooShort(E, out, dp, q.a.distanceTo(q.b))) E = out; if (!E) throw new Error('the profile ends in a corner that is not flat'); const k = E.dot(out); if (Math.abs(k) < 0.15) throw new Error('the profile ends along a face'); return { o: p, n: k < 0 ? E.clone().negate() : E }; };
      return roundCutterExact({ ...bow(q.a, q.uP, q.uQ, q.NQ, q.th, q.bow), run: { t: q.t, ends: [stop(q.a, q.t.clone().negate(), first), stop(q.b, q.t, last)] }, fid }); }
    if (!q.C) { const ring = (p, out, end) => { const R = section(p, q.uP, q.uQ, q.NQ); if (!end) return R; if (end.turned) return R; if (end.mate && !end.wide) return R.map((x) => x.addScaledVector(out, eps)); /* the next edge takes what lies beyond: only a hair over */
        let E = end.mate ? end.m : endFace(p, out); if (E && !end.mate && tooShort(E, out, dp, q.a.distanceTo(q.b))) E = out; if (!E) throw new Error('the profile ends in a corner that is not flat'); const k = E.dot(out); if (Math.abs(k) < 0.15) throw new Error('the profile ends along a face'); return R.map((x) => x.addScaledVector(out, E.dot(p.clone().sub(x)) / k)); };
      return prismExact([ring(q.a, q.t.clone().negate(), first), ring(q.b, q.t, last)], fid); }
    const more = []; for (const e of [first, last]) { if (!e || e.mate) continue; const E = endFace(e.v, e.out), v = e.v.clone().sub(q.C.c).normalize(); if (!E || Math.abs(E.dot(N)) > 1e-4) throw new Error('the profile ends in the middle of a round'); if (Math.abs(E.dot(v)) <= 1e-4 || E.dot(e.out) < 0) continue; /* the face at the end goes through the axis: the turned piece ends on it. In an inside corner it ends square to itself */
      /* past an outside corner the section goes on straight, as far as the face there */
      const k = E.dot(e.out); if (k < 0.15) throw new Error('the profile ends in the middle of a round'); const uP = v.clone().multiplyScalar(q.inward ? -1 : 1), uQ = N.clone().multiplyScalar(q.up), NQ = v.clone().multiplyScalar(q.inward ? 1 : -1).multiplyScalar(s); if (round) { more.push(roundCutterExact({ ...bow(e.v, uP, uQ, v.clone().multiplyScalar(q.inward ? 1 : -1).multiplyScalar(s)), run: { t: e.out, ends: [{ o: e.v.clone().addScaledVector(e.out, -eps / 4), n: e.out.clone().negate() }, { o: e.v.clone().addScaledVector(e.out, eps), n: E }] }, fid })); continue; } const R = section(e.v, uP, uQ, NQ); const far = R.map((x) => x.clone().addScaledVector(e.out, E.dot(e.v.clone().sub(x)) / k)); if (Math.min(...far.map((x, i) => x.clone().sub(R[i]).dot(e.out))) < -eps * 3) throw new Error('the profile ends in the middle of a round'); more.push(prismExact([R.map((x) => x.clone().addScaledVector(e.out, -eps / 4)), far.map((x) => x.addScaledVector(e.out, eps))], fid)); }
    const out = q.a.clone().sub(q.C.c).normalize(), uP = out.clone().multiplyScalar(q.inward ? -1 : 1), uQ = N.clone().multiplyScalar(q.up), NQ = out.clone().multiplyScalar(q.inward ? 1 : -1).multiplyScalar(s);
    if (round) { const { ring } = bow(q.a, uP, uQ, NQ), flat2 = (x) => { const w = x.clone().sub(q.C.c); return [w.dot(out), w.dot(N)]; }; return [turnRound(ring.map(flat2), flat2(q.a.clone().addScaledVector(uP, dp).addScaledVector(uQ, dp)), dp, q.C.c, out, N, q.sweep, fid), ...more]; }
    let R = section(q.a, uP, uQ, NQ).map((x) => { const w = x.clone().sub(q.C.c); return [w.dot(out), w.dot(N)]; }); /* distance from the axis, height */
    const cut = []; R.forEach((x, k) => { const y = R[(k + 1) % R.length]; if (x[0] >= 0) cut.push(x); if (x[0] * y[0] < 0) { const w = x[0] / (x[0] - y[0]); cut.push([0, x[1] + (y[1] - x[1]) * w]); } }); if (cut.length < 3) throw new Error('nothing to turn');
    return [wedgeExact({ ring: cut.map(([r, h]) => q.C.c.clone().addScaledVector(out, r).addScaledVector(N, h)), A: q.C.c, D: N, sweep: q.sweep, fid }), ...more];
  });
}
/** How much the chamfer takes away (or adds), worked out apart from the cutters: every spot of the flat face at distance w < dp from the profile goes to the depth dq (1 - w / dp). Summed over a fine grid
 *  on the face's triangles. (The mesh cutter is no measure here: past tight rounds it folds over itself and takes up to 7% too much.) */
function amount(T, lines, face, N, dp, dq, round = false) {
  const u = new THREE.Vector3(1, 0, 0); if (Math.abs(N.x) > 0.9) u.set(0, 1, 0); u.addScaledVector(N, -u.dot(N)).normalize(); const w = N.clone().cross(u); const to2 = (p) => [p.dot(u), p.dot(w)];
  const segs = [], xs = [], ys = []; for (const { chain, ext, stop } of lines) { const line = []; for (const { edge, rev } of chain) { const p = rev ? [...edge.pts].reverse() : edge.pts; for (const x of line.length ? p.slice(1) : p) line.push(to2(x)); }
    for (const [i, j, e] of [[0, 1, ext[0]], [line.length - 1, line.length - 2, ext[1]]]) { if (!e) continue; const L = Math.hypot(line[i][0] - line[j][0], line[i][1] - line[j][1]) || 1; line[i] = [0, 1].map((k) => line[i][k] + ((line[i][k] - line[j][k]) / L) * e); }
    /* the last pieces of a round end reach past it too */ const by = (h) => { const o = h ? line[line.length - 1] : line[0]; return line.slice(1).map((b, i) => i === (h ? line.length - 2 : 0) || Math.min(Math.hypot(b[0] - o[0], b[1] - o[1]), Math.hypot(line[i][0] - o[0], line[i][1] - o[1])) < (ext[h] || 0) + 2 * dp); }, at0 = by(0), at1 = by(1); const halt = (k) => (stop?.[k] ? [...to2(stop[k].v), ...to2(stop[k].n)] : null); line.slice(1).forEach((b, i) => segs.push([line[i][0], line[i][1], b[0], b[1], at0[i] ? halt(0) : null, at1[i] ? halt(1) : null])); for (const p of line) { xs.push(p[0]); ys.push(p[1]); } }
  const x0 = Math.min(...xs) - dp, x1 = Math.max(...xs) + dp, y0 = Math.min(...ys) - dp, y1 = Math.max(...ys) + dp;
  /* a round goes down steeply right at the edge, where a regular grid's rows all fall just inside or just outside it (up to 5% off): there each spot is taken at its own place in its square */
  const jit = round ? (i, j) => { const h = Math.sin(i * 127.1 + j * 311.7) * 43758.5453; return h - Math.floor(h); } : () => 0.5;
  const step = Math.max(dp / 24, Math.sqrt(((x1 - x0) * (y1 - y0)) / 4e6)); const nx = Math.ceil((x1 - x0) / step), ny = Math.ceil((y1 - y0) / step); const D = new Float32Array(nx * ny).fill(dp);
  for (const [ax, ay, bx, by, h0, h1] of segs) { const i0 = Math.max(0, Math.floor((Math.min(ax, bx) - dp - x0) / step)), i1 = Math.min(nx - 1, Math.ceil((Math.max(ax, bx) + dp - x0) / step)), j0 = Math.max(0, Math.floor((Math.min(ay, by) - dp - y0) / step)), j1 = Math.min(ny - 1, Math.ceil((Math.max(ay, by) + dp - y0) / step)); const dx = bx - ax, dy = by - ay, L2 = dx * dx + dy * dy || 1;
    for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) { const x = x0 + (i + jit(i, j)) * step, y = y0 + (j + jit(j, i + 7919)) * step; const k = Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / L2)); if ((h0 && (x - h0[0]) * h0[2] + (y - h0[1]) * h0[3] < 0) || (h1 && (x - h1[0]) * h1[2] + (y - h1[1]) * h1[3] < 0)) continue; const d = Math.hypot(x - ax - k * dx, y - ay - k * dy); if (d < D[j * nx + i]) D[j * nx + i] = d; } }
  const inside = new Uint8Array(nx * ny); const { tv, verts } = T, fa = T.fattr;
  for (let t = 0; t < tv.length; t += 3) { if (fa[t] !== face) continue; const [A, B, C] = [0, 1, 2].map((k) => to2(verts[tv[t + k]])); const area = (B[0] - A[0]) * (C[1] - A[1]) - (B[1] - A[1]) * (C[0] - A[0]); if (!area) continue;
    const i0 = Math.max(0, Math.floor((Math.min(A[0], B[0], C[0]) - x0) / step - 0.5)), i1 = Math.min(nx - 1, Math.ceil((Math.max(A[0], B[0], C[0]) - x0) / step)), j0 = Math.max(0, Math.floor((Math.min(A[1], B[1], C[1]) - y0) / step - 0.5)), j1 = Math.min(ny - 1, Math.ceil((Math.max(A[1], B[1], C[1]) - y0) / step));
    for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) { if (inside[j * nx + i] || D[j * nx + i] >= dp) continue; const x = x0 + (i + jit(i, j)) * step, y = y0 + (j + jit(j, i + 7919)) * step; const e = (P, Q) => ((Q[0] - P[0]) * (y - P[1]) - (Q[1] - P[1]) * (x - P[0])) / area; if (e(A, B) >= 0 && e(B, C) >= 0 && e(C, A) >= 0) inside[j * nx + i] = 1; } }
  let V = 0; for (let q = 0; q < D.length; q++) if (inside[q]) V += round ? dp - Math.sqrt(Math.max(0, D[q] * (2 * dp - D[q]))) : dq * (1 - D[q] / dp); return V * step * step;
}
