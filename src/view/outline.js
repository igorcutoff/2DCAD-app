// The outlines of curved faces (where a face turns away from the viewer), worked out again for every direction the
// part is seen from. Kept as plain numbers (performance plan 4.5): on big models this was most of the time of a frame
// (24 intake manifolds: 15 of 20 ms on the Mac mini), more than drawing all their triangles.

const DATA = new WeakMap();
/** What the outlines of topology `T` are worked out from, made once: the normals of the curved faces' triangles, and each joint between two of them as [corner a, corner b, triangle 1, triangle 2]. */
export function outlineData(T) {
  let D = DATA.get(T); if (D) return D;
  const flat = new Map(); const planar = (fid) => { let p = flat.get(fid); if (p === undefined) flat.set(fid, p = !!T.faces.get(fid)?.planar); return p; };
  const seg = [], nrm = [], at = new Map(); const K = T.packed; /* straight from the build worker's arrays (doc/pack.js), so its thousands of small objects need not be made */
  if (K) { const s = K.smooth, n = K.triN; const tri = (t) => { let i = at.get(t); if (i === undefined) { at.set(t, i = nrm.length / 3); nrm.push(n[t * 3], n[t * 3 + 1], n[t * 3 + 2]); } return i; };
    for (let k = 0; k < s.length; k += 5) if (!planar(s[k + 2])) seg.push(s[k], s[k + 1], tri(s[k + 3]), tri(s[k + 4])); }
  else { const tri = (t, v) => { let i = t == null ? undefined : at.get(t); if (i === undefined) { i = nrm.length / 3; if (t != null) at.set(t, i); nrm.push(v.x, v.y, v.z); } return i; };
    for (const e of T.smooth) if (!planar(e.fid)) seg.push(e.a, e.b, tri(e.t1, e.n1), tri(e.t2, e.n2)); }
  let verts = K?.verts; if (!verts) { verts = new Float64Array(T.verts.length * 3); T.verts.forEach((v, i) => { verts[i * 3] = v.x; verts[i * 3 + 1] = v.y; verts[i * 3 + 2] = v.z; }); }
  D = { seg: Int32Array.from(seg), nrm: Float64Array.from(nrm), dot: new Float64Array(nrm.length / 3), verts };
  DATA.set(T, D); return D;
}
/** Adds the outlines seen along `v` to `buf` = { a: Float32Array, n: numbers used } (xyz of both ends of each line); the array grows when it is full. */
export function outlineInto(D, v, buf) {
  let out = buf.a, at = buf.n; const { seg, nrm, dot, verts } = D; const x = v.x, y = v.y, z = v.z;
  for (let i = 0, k = 0; i < dot.length; i++, k += 3) dot[i] = nrm[k] * x + nrm[k + 1] * y + nrm[k + 2] * z;
  for (let k = 0; k < seg.length; k += 4) { if (!(dot[seg[k + 2]] * dot[seg[k + 3]] < 0)) continue;
    if (at + 6 > out.length) { const big = new Float32Array(Math.max(6144, out.length * 2)); big.set(out); out = big; }
    const a = seg[k] * 3, b = seg[k + 1] * 3; out[at] = verts[a]; out[at + 1] = verts[a + 1]; out[at + 2] = verts[a + 2]; out[at + 3] = verts[b]; out[at + 4] = verts[b + 1]; out[at + 5] = verts[b + 2]; at += 6; }
  buf.a = out; buf.n = at;
}
