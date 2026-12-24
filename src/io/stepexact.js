// Exact STEP (performance plan 3.1.5): OpenCascade writes and reads the solids themselves, on the engine the part was
// built on (native on the computers, the browser engine on the iPad), so cones, spheres, rounds and free-form faces
// stay what they are. io/step.js is the older way, from the triangles: still used for a body with no exact solid.
import * as THREE from 'three';
import { kernel, brepOf, stepWrite, stepRead } from '../geom/kernel.js';
import { exactPlacer } from '../asm/interference.js';
import { importSTEP, exportSTEP, bodyNames, b64 } from './step.js';

const IDENTITY = new THREE.Matrix4().toArray();

// ---------------- the text the engine wrote, made ours ----------------
/** A STEP string: quotes and backslashes doubled, anything past plain ASCII as \X2\....\X0\. */
export const stepString = (s) => `'${String(s).replace(/\\/g, '\\\\').replace(/'/g, "''").replace(/[^\x20-\x7e]+/g, (t) => `\\X2\\${[...Array(t.length).keys()].map((i) => t.charCodeAt(i).toString(16).toUpperCase().padStart(4, '0')).join('')}\\X0\\`)}'`;
const rgb = (hex) => { const m = /^#?([0-9a-f]{6})$/i.exec(hex || ''); if (!m) return [0.69, 0.71, 0.78]; const n = parseInt(m[1], 16); return [n >> 16, (n >> 8) & 255, n & 255].map((x) => +(x / 255).toFixed(4)); };
const real = (x) => { const s = String(x); return s.includes('.') ? s : s + '.'; };

/** Puts the part's name, each body's name and colour into the engine's STEP text. `counts`: how many solids each body has, in order. */
export function dressSTEP(text, name, bodies, counts) {
  const head = text.indexOf('ENDSEC;'), data = text.indexOf('DATA;'), end = text.lastIndexOf('ENDSEC;'); if (head < 0 || data < 0 || end < data) throw new Error('the engine wrote no STEP data');
  const schema = /FILE_SCHEMA[\s\S]*?;/.exec(text.slice(0, head))?.[0].replace(/\s*\n\s*/g, ''); const N = stepString(name);
  const owner = counts.flatMap((n, i) => Array(n).fill(i)); const solids = [];
  let body = text.slice(data, end);
  body = body.replace(/#(\d+) = (MANIFOLD_SOLID_BREP|BREP_WITH_VOIDS)\(''/g, (all, id, kind) => { const b = bodies[owner[solids.length]]; solids.push([id, b]); return `#${id} = ${kind}(${stepString(b?.name || 'Body')}`; });
  if (!solids.length || solids.length !== owner.length) throw new Error(`the engine wrote ${solids.length} solids for ${owner.length}`);
  body = body.replace(/= PRODUCT\('[^']*',\s*'[^']*'/, () => `= PRODUCT(${N},${N}`);
  let context = null; body = body.replace(/= (?:ADVANCED_BREP_)?SHAPE_REPRESENTATION\(''(,\([^)]*\),(#\d+)\);)/, (all, rest, c) => { context = c; return `= ADVANCED_BREP_SHAPE_REPRESENTATION(${N}${rest}`; });
  if (!context) throw new Error('the engine wrote no shape');
  let id = 0; for (const m of body.slice(-20000).matchAll(/#(\d+) = /g)) id = Math.max(id, +m[1]); const out = []; const E = (t) => { out.push(`#${++id} = ${t};`); return `#${id}`; };
  const styles = new Map(); const style = (hex) => { if (!styles.has(hex)) { const col = E(`COLOUR_RGB('',${rgb(hex).map(real).join(',')})`), fill = E(`FILL_AREA_STYLE_COLOUR('',${col})`), fa = E(`FILL_AREA_STYLE('',(${fill}))`), area = E(`SURFACE_STYLE_FILL_AREA(${fa})`), side = E(`SURFACE_SIDE_STYLE('',(${area}))`), use = E(`SURFACE_STYLE_USAGE(.BOTH.,${side})`); styles.set(hex, E(`PRESENTATION_STYLE_ASSIGNMENT((${use}))`)); } return styles.get(hex); };
  const styled = solids.map(([s, b]) => E(`STYLED_ITEM('color',(${style(b?.color || '')}),#${s})`));
  E(`MECHANICAL_DESIGN_GEOMETRIC_PRESENTATION_REPRESENTATION('',(${styled.join(',')}),${context})`);
  const now = new Date().toISOString().slice(0, 19);
  return ['ISO-10303-21;', 'HEADER;', "FILE_DESCRIPTION(('2DCAD part'),'2;1');", `FILE_NAME(${stepString(name + '.step')},'${now}',(''),(''),'2DCAD','2DCAD','');`, schema, 'ENDSEC;', body.trimEnd(), ...out, 'ENDSEC;', 'END-ISO-10303-21;', ''].join('\n');
}

// ---------------- export ----------------
/** The exact solids of the shown bodies as { text, counts }, or null when one of them has none. */
async function writeExact(app, bodies, schema) {
  const D = app.doc, ctx = app.ctx;
  if (!D.isAssembly) {
    if (ctx._wjson) { const W = app._docWorker?.(ctx._wdoc) || app.buildWorker; return W ? W.step(ctx, bodies.length, schema) : null; }
    const X = kernel() ? bodies.map((b) => brepOf(b.geom)) : [null]; return X.every(Boolean) ? stepWrite(X, schema) : null;
  }
  const items = bodies.map((b) => { const c = D.comp(b.compUid), T = c.T; return { part: c.part, body: b.bodyIndex, m: new THREE.Matrix4().compose(new THREE.Vector3(...T.p), new THREE.Quaternion(...T.q), new THREE.Vector3(1, 1, 1)).toArray() }; });
  const keys = [...new Set(items.map((x) => x.part))]; const W = app.exactWorker?.() && (app.buildWorker || app.exactWorker());
  if (W && keys.every((k) => D.workerCanBuild(k))) return W.stepAssembly(D, Object.fromEntries(keys.map((k) => [k, D.workerJSON(k)])), items, schema, Object.fromEntries(keys.map((k) => [k, D.solidsOf?.(k)?.S])));
  if (!kernel()) return null;
  const place = exactPlacer((k) => { const [part, i] = k.split('#'); return brepOf(D.partData(part).bodies[+i].geom) || null; });
  const X = items.map((x) => { const key = x.part + '#' + x.body; return x.m.every((v, i) => v === IDENTITY[i]) ? brepOf(D.partData(x.part).bodies[x.body].geom) : place(key, x.m); }); return X.every(Boolean) ? stepWrite(X, schema) : null;
}

/** The STEP file of the shown bodies: { text, exact }. exact false: from the triangles, since a body has no exact solid. */
export async function stepFile(app, bodies, name, schema) {
  let why = 'a body has no exact solid';
  try { const r = await writeExact(app, bodies, schema); if (r?.bytes) return { text: dressSTEP(new TextDecoder().decode(r.bytes), name, bodies.map((b) => ({ name: b.name, color: b.color || app.doc.color || null })), r.counts), exact: true }; }
  catch (e) { why = e?.message || String(e); }
  console.warn(`STEP: written from the triangles (${why})`); globalThis.cad2dLog?.(`STEP export: from the triangles (${why})`);
  return { text: exportSTEP(bodies, name, { schema }), exact: false };
}

// ---------------- import ----------------
const meshSize = (pos) => { const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity]; let v = 0;
  for (let i = 0; i < pos.length; i += 9) { for (let k = 0; k < 9; k++) { const x = pos[i + k], a = k % 3; if (x < lo[a]) lo[a] = x; if (x > hi[a]) hi[a] = x; } const [a, b, c, d, e, f, g, h, j] = pos.subarray(i, i + 9); v += a * (e * j - f * h) + b * (f * g - d * j) + c * (d * h - e * g); }
  return { box: [...lo, ...hi], volume: v / 6 }; };
/** The solid that is mesh `m`: the same number of faces, place and volume (a curved face's triangles stand off a little). */
function solidFor(m, i, solids, used) {
  const n = new Set(m.face).size, s = meshSize(m.pos); const d = Math.hypot(s.box[3] - s.box[0], s.box[4] - s.box[1], s.box[5] - s.box[2]);
  const fits = (k) => { const S = solids[k]; return S && !used.has(k) && S.n === n && S.volume > 0 && Math.abs(S.volume - Math.abs(s.volume)) <= 0.03 * S.volume && S.box.every((x, q) => Math.abs(x - s.box[q]) <= 0.01 * d + 1e-3); };
  const k = fits(i) ? i : solids.findIndex((_, q) => fits(q)); if (k < 0) return null; used.add(k); return solids[k];
}
/** The body names of a STEP file that is one part of solids alone, else null. Such a file needs only the exact reader, its triangles made from the solids: the older reader, which is slower
 *  (a 13.8 MB lead screw: 57 s, the exact one 17 s), is for assemblies, loose surfaces, wires and older 2DCAD files (2026-12-23). */
function plainPart(bytes) {
  const { text, order, all, plain } = bodyNames(bytes); if (!all || order.length !== all || /FILE_NAME\([^;]*'2DCADCAM'/.test(text.slice(0, 4000))) return null;
  if (/=\s*(?:NEXT_ASSEMBLY_USAGE_OCCURRENCE|MAPPED_ITEM|SHELL_BASED_SURFACE_MODEL|FACE_BASED_SURFACE_MODEL|GEOMETRIC_SET|GEOMETRIC_CURVE_SET|FACETED_BREP|SHELL_BASED_WIREFRAME_MODEL|EDGE_BASED_WIREFRAME_MODEL|TESSELLATED_\w+|COMPLEX_TRIANGULATED_\w+|TRIANGULATED_\w+)\s*\(/.test(text)) return null;
  const parts = [...text.matchAll(/=\s*PRODUCT\s*\(\s*'(?:[^']|'')*'\s*,\s*'((?:[^']|'')*)'/g)]; if (parts.length !== 1) return null;
  return order.map((n) => n || plain(parts[0][1]) || 'Body');
}
/** A solid read with triangles that agree with it. */
const sound = (S) => { if (!S.pos?.length || !(S.volume > 0)) return false; const v = Math.abs(meshSize(S.pos).volume); return Math.abs(S.volume - v) <= 0.03 * S.volume; };
/** A STEP file as the bodies an Imported feature keeps: each one's triangles (what versions before this one show) and, where the
 *  engine read a sound solid, the solid itself. `worker`: the build worker, or null to read it here. */
export async function importBodies(buffer, worker = null) {
  const quick = worker || kernel() ? plainPart(new Uint8Array(buffer)) : null; let had = null;
  if (quick) { try { had = worker ? await worker.stepRead(buffer.slice(0), true) : stepRead(new Uint8Array(buffer), null, true); if (had.length === quick.length && had.every(sound)) return had.map((S, i) => ({ name: quick[i], pos: b64.enc(S.pos), face: b64.enc(S.face), brep: b64.enc(S.bytes), n: S.n })); } catch (e) { had = null; if (e?.cancelled) throw e; console.warn('STEP: the quick way did not work, both readers are used:', e); } }
  let solids = []; const exact = had ? Promise.resolve(had) : worker ? worker.stepRead(buffer.slice(0)) : null; exact?.catch(() => {}); /* both readers at the same time */ const meshes = await importSTEP(buffer);
  try { solids = exact ? await exact : kernel() ? stepRead(new Uint8Array(buffer)) : []; } catch (e) { console.warn('STEP: exact solids not read, using the triangles:', e); globalThis.cad2dLog?.(`STEP import: from the triangles (${e?.message || e})`); }
  const used = new Set(); return meshes.map((m, i) => { const S = solidFor(m, i, solids, used); return { name: m.name, pos: b64.enc(m.pos), face: b64.enc(m.face), ...(S ? { brep: b64.enc(S.bytes), n: S.n } : {}) }; });
}
