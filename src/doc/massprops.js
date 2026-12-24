// Mass Properties for a part: volume, surface area, centre of mass and bounding box of its bodies.
// Each body is measured on its exact solid where it has one (here, or as measured in the build worker,
// plan 2.B), and from its drawn triangles otherwise (a mesh body, or an assembly's placed copy).
// The triangles read a little off on curved faces: 236 mm³ high on an intake manifold's 348,309 mm³.
import { exactMeasures } from '../geom/kernel.js';

/** Volume, area and the volume-weighted centre of one body's triangles, and their box. */
function fromTriangles(g) {
  const p = g.attributes.position?.array || []; let V = 0, A = 0, cx = 0, cy = 0, cz = 0;
  const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i + 8 < p.length; i += 9) {
    const ax = p[i], ay = p[i + 1], az = p[i + 2], bx = p[i + 3], by = p[i + 4], bz = p[i + 5], qx = p[i + 6], qy = p[i + 7], qz = p[i + 8];
    const ux = bx - ax, uy = by - ay, uz = bz - az, vx = qx - ax, vy = qy - ay, vz = qz - az;
    A += Math.hypot(uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx) / 2;
    const v = (ax * (by * qz - bz * qy) + ay * (bz * qx - bx * qz) + az * (bx * qy - by * qx)) / 6;
    V += v; cx += ((ax + bx + qx) * v) / 4; cy += ((ay + by + qy) * v) / 4; cz += ((az + bz + qz) * v) / 4;
    for (let k = 0; k < 9; k++) { const j = k % 3, x = p[i + k]; if (x < lo[j]) lo[j] = x; if (x > hi[j]) hi[j] = x; }
  }
  return { volume: V, area: A, moment: [cx, cy, cz], box: lo[0] <= hi[0] ? [...lo, ...hi] : null };
}

const kept = new WeakMap(); /* a body's careful measures, by its geometry: a changed body has a new one */
/** The bodies of `ctx`, a build from worker W, measured carefully: true when all of them are. Later massProperties calls use it. */
export async function measureCarefully(W, ctx) {
  const L = ctx.bodies; if (L.every((b) => kept.has(b.geom))) return true;
  const R = await W.careful(ctx, L.length); R.forEach((m, i) => { if (m) kept.set(L[i].geom, m); }); return R.every(Boolean);
}
/** A body's careful volume, once measured; else null. */
export const carefulVolume = (geom) => kept.get(geom)?.volume ?? null;
export const carefullyMeasured = (bodies) => bodies.every((b) => kept.has(b.geom));

/** The whole part's mass properties. `exact` counts the bodies measured on their exact solid, `mesh` those from triangles. */
export function massProperties(bodies) {
  let V = 0, A = 0, exact = 0, mesh = 0; const m = [0, 0, 0]; const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
  for (const b of bodies) {
    const E0 = exactMeasures(b.geom, true), E = E0 && { ...E0, ...kept.get(b.geom) }; /* the careful volume and centre once measured */
    const ok = E && Number.isFinite(E.volume) && E.volume > 0 && E.centre && Number.isFinite(E.area) && E.box;
    const T = ok ? null : fromTriangles(b.geom);
    const v = ok ? E.volume : T.volume, box = ok ? E.box : T.box;
    V += v; A += ok ? E.area : T.area;
    for (let j = 0; j < 3; j++) m[j] += ok ? E.centre[j] * v : T.moment[j];
    if (box) for (let j = 0; j < 3; j++) { lo[j] = Math.min(lo[j], box[j]); hi[j] = Math.max(hi[j], box[j + 3]); }
    if (ok) exact++; else mesh++;
  }
  const centre = Math.abs(V) > 1e-9 ? m.map((x) => x / V) : [0, 0, 0];
  const size = lo[0] <= hi[0] ? [0, 1, 2].map((j) => hi[j] - lo[j]) : [0, 0, 0];
  return { volume: V, area: A, centre, size, bodies: bodies.length, exact, mesh };
}
