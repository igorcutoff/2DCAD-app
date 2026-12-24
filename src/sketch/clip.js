// Copy and paste of sketch entities, as text on the system clipboard, so they go between parts, windows and the iPad, Mac and Windows apps.
// The copy holds the entities, their points, the relations and dimensions that lie wholly inside the copied set, and the blocks they belong to.
// Anything tied to what was not copied (the origin, other entities, part edges) is left behind, as in SOLIDWORKS.
import { v2 } from '../util/math.js';

export const CLIP_HEAD = '2DCADCAM sketch clip v1';

/** Build a clip from the selected ids (blocks are copied whole). Returns null when nothing can be copied. */
export function makeClip(sk, ids, name = '') {
  const want = sk.withBlocks ? sk.withBlocks(ids) : new Set(ids);
  const ents = [...want].map((i) => sk.get(i)).filter((it) => it && it.type !== 'point' && !it.edgeRef); /* part edges stay with the part */
  const pts = new Set(); for (const e of ents) sk.entPoints(e).forEach((p) => pts.add(p));
  for (const i of want) { const it = sk.get(i); if (it?.type === 'point' && !it.isOrigin && (it.standalone || it.block != null)) pts.add(i); }
  for (const p of [...pts]) if (sk.get(p)?.isOrigin) pts.delete(p); // an entity drawn from the origin gets its own point there
  if (!ents.length && !pts.size) return null;
  // the origin can be an entity's point: it is copied as a plain point
  const P = []; const items = []; const keep = new Set(); const par = (i) => { P.push(sk.P[i]); return P.length - 1; };
  const originUsers = ents.some((e) => sk.entPoints(e).includes(sk.origin));
  if (originUsers) { const o = sk.get(sk.origin); items.push({ id: o.id, type: 'point', x: par(o.x), y: par(o.y) }); keep.add(o.id); }
  for (const p of pts) { const it = sk.get(p); const { x, y, fixed, isOrigin, ...rest } = it; items.push({ ...rest, x: par(x), y: par(y) }); keep.add(p); }
  for (const e of ents) { const c = JSON.parse(JSON.stringify(e)); delete c.conv; delete c.fixed; if (e.r !== undefined) c.r = par(e.r); if (e.rb !== undefined) c.rb = par(e.rb); items.push(c); keep.add(e.id); }
  const inside = (r) => r.refs.every((x) => keep.has(x)) && (r.at == null || keep.has(r.at));
  const rels = sk.rels.filter(inside).map((r) => JSON.parse(JSON.stringify(r)));
  const relIds = new Set(rels.map((r) => r.id)); for (const r of rels) if (r.lead != null && !relIds.has(r.lead)) delete r.lead;
  const dims = sk.dims.filter((d) => inside(d) && !d.preview).map((d) => JSON.parse(JSON.stringify(d)));
  const usedBlocks = new Set(items.map((i) => i.block).filter((b) => b != null));
  const blocks = (sk.blocks || []).filter((b) => usedBlocks.has(b.id)).map((b) => ({ ...b }));
  // where the copy is held when placed: the middle of its extent
  const xy = items.filter((i) => i.type === 'point').map((i) => [P[i.x], P[i.y]]); const X = xy.map((q) => q[0]), Y = xy.map((q) => q[1]);
  const at = xy.length ? [(Math.min(...X) + Math.max(...X)) / 2, (Math.min(...Y) + Math.max(...Y)) / 2] : [0, 0];
  return { head: CLIP_HEAD, from: name, at, P, items, rels, dims, blocks };
}

export const clipText = (clip) => `${CLIP_HEAD}\n${JSON.stringify(clip)}`;
/** Read clipboard text back into a clip, or null if it is not one. */
export function parseClip(text) {
  if (typeof text !== 'string') return null; const t = text.trim(); if (!t.startsWith(CLIP_HEAD)) return null;
  try { const c = JSON.parse(t.slice(CLIP_HEAD.length)); return c && Array.isArray(c.items) && Array.isArray(c.P) ? c : null; } catch { return null; }
}

/** Put a clip into a sketch with its reference point at `to` (sketch coordinates). Returns the new item ids (entities and standalone points). */
export function pasteClip(sk, clip, to) {
  const d = to ? v2.sub(to, clip.at || [0, 0]) : [0, 0]; const idMap = new Map(); const par = new Map();
  const P = (i, k) => { if (!par.has(i)) par.set(i, sk.param(clip.P[i] + d[k])); return par.get(i); }; // a point's x moves by d[0], its y by d[1]
  const blockMap = new Map(); for (const b of clip.blocks || []) { const nb = { id: sk.nextId++, name: sk.blocks.some((x) => x.name === b.name) ? sk.nextBlockName() : b.name }; sk.blocks.push(nb); blockMap.set(b.id, nb.id); }
  for (const it of clip.items) if (it.type === 'point') { const id = sk.nextId++; idMap.set(it.id, id); const n = { ...it, id, x: P(it.x, 0), y: P(it.y, 1) }; if (it.block != null) n.block = blockMap.get(it.block); sk.items.set(id, n); }
  const out = []; const ref = (x) => idMap.get(x);
  for (const it of clip.items) if (it.type !== 'point') {
    const id = sk.nextId++; idMap.set(it.id, id); const n = JSON.parse(JSON.stringify(it)); n.id = id;
    for (const k of ['p1', 'p2', 'c', 'pa', 'pc', 'p']) if (n[k] != null) n[k] = ref(n[k]); if (n.pts) n.pts = n.pts.map(ref);
    if (it.r !== undefined) n.r = sk.param(clip.P[it.r]); if (it.rb !== undefined) n.rb = sk.param(clip.P[it.rb]);
    if (it.block != null) n.block = blockMap.get(it.block); sk.items.set(id, n); out.push(id);
  }
  for (const it of clip.items) if (it.type === 'point' && (it.standalone || it.block != null)) out.push(idMap.get(it.id));
  const relMap = new Map();
  for (const r of clip.rels || []) { const n = { ...JSON.parse(JSON.stringify(r)), id: sk.nextId++, refs: r.refs.map(ref) }; if (r.at != null) n.at = ref(r.at); relMap.set(r.id, n); sk.rels.push(n); }
  for (const n of relMap.values()) if (n.lead != null) { const l = relMap.get(n.lead); if (l) n.lead = l.id; else delete n.lead; }
  for (const dm of clip.dims || []) { const n = { ...JSON.parse(JSON.stringify(dm)), id: sk.nextId++, refs: dm.refs.map(ref) }; delete n.expr; /* a formula names parameters of the part it came from: the copy keeps the value */ if (n.pos) n.pos = v2.add(n.pos, d); sk.dims.push(n); }
  sk.pruneBlocks?.(); return out;
}
