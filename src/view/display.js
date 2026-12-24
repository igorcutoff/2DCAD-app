// The shaded copy of a body's display mesh (smooth normals) and its picking index. Made on the screen, or in the
// build worker (performance plan 2.B), which sends them ready-made (packDisplay / unpackDisplay) so the screen
// does not freeze making them for a heavy part.
import * as THREE from 'three';
import { MeshBVH } from 'three-mesh-bvh';

/** Smooth-shaded display copy: normals averaged per faceId when the crease is small. */
export function displayGeometry(g, withColor = true) {
  const p = g.attributes.position.array, f = g.attributes.faceId.array; const n = p.length / 3;
  const fn = []; for (let t = 0; t < n / 3; t++) { const a = new THREE.Vector3(p[t * 9], p[t * 9 + 1], p[t * 9 + 2]), b = new THREE.Vector3(p[t * 9 + 3], p[t * 9 + 4], p[t * 9 + 5]), c = new THREE.Vector3(p[t * 9 + 6], p[t * 9 + 7], p[t * 9 + 8]); fn.push(new THREE.Vector3().subVectors(b, a).cross(new THREE.Vector3().subVectors(c, a)).normalize()); }
  const acc = new Map(); const key = (i) => `${Math.round(p[i * 3] * 1e4)},${Math.round(p[i * 3 + 1] * 1e4)},${Math.round(p[i * 3 + 2] * 1e4)},${f[i]}`;
  for (let i = 0; i < n; i++) { const k = key(i); if (!acc.has(k)) acc.set(k, []); acc.get(k).push(Math.floor(i / 3)); }
  const nrm = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) {
    const t = Math.floor(i / 3); const base = fn[t]; const s = new THREE.Vector3();
    for (const u of acc.get(key(i))) if (fn[u].dot(base) > 0.82) s.add(fn[u]);
    s.normalize(); nrm[i * 3] = s.x; nrm[i * 3 + 1] = s.y; nrm[i * 3 + 2] = s.z;
  }
  const out = new THREE.BufferGeometry(); out.setAttribute('position', new THREE.Float32BufferAttribute(p.slice(), 3)); out.setAttribute('normal', new THREE.BufferAttribute(nrm, 3)); out.setAttribute('faceId', new THREE.Float32BufferAttribute(f.slice(), 1));
  if (withColor) out.setAttribute('color', new THREE.Float32BufferAttribute(new Float32Array(n * 3), 3));
  out.computeBoundingSphere(); out.computeBoundingBox();
  return out;
}

/** In the worker: the shaded copy's arrays and its picking index, as plain data; their buffers are added to `transfer`. */
export function packDisplay(g, transfer) {
  const D = displayGeometry(g, false); const S = MeshBVH.serialize(new MeshBVH(D)); const A = D.attributes;
  const out = { position: A.position.array, normal: A.normal.array, faceId: A.faceId.array, bvh: { roots: S.roots, index: S.index, indirectBuffer: S.indirectBuffer || null } };
  transfer.push(out.position.buffer, out.normal.buffer, out.faceId.buffer, ...S.roots); if (S.index) transfer.push(S.index.buffer); if (S.indirectBuffer) transfer.push(S.indirectBuffer.buffer);
  return out;
}
/** On the screen: the same geometry displayGeometry(g) gives, with its picking index already built. */
export function unpackDisplay(P) {
  const out = new THREE.BufferGeometry(); const n = P.position.length / 3;
  out.setAttribute('position', new THREE.BufferAttribute(P.position, 3)); out.setAttribute('normal', new THREE.BufferAttribute(P.normal, 3)); out.setAttribute('faceId', new THREE.BufferAttribute(P.faceId, 1));
  out.setAttribute('color', new THREE.BufferAttribute(new Float32Array(n * 3), 3));
  out.boundsTree = MeshBVH.deserialize(P.bvh, out, { setIndex: true });
  out.computeBoundingSphere(); out.computeBoundingBox();
  return out;
}
