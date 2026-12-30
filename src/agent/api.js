// Agent API: the calls another program (an AI agent through the MCP server in app/agent, or a script) can make on the
// documents open in 2DCAD. Each call works on the open documents through the same code the ribbon uses, and each
// change is one Undo step labelled "Agent: ...", so Ctrl+Z takes it back. A call that cannot be done changes nothing
// and answers with an error the agent can read.
// What it never does: name, open, read or write a file on disk (exports and G-code come back to the caller as data,
// and Save asks the person first), or send anything to a machine.
// The list of calls with their descriptions and inputs is app/agent/tools.json (read by the MCP server); a test
// checks that every call there has a handler here and the other way round.
import { parseColour } from '../util/colour.js';
import * as THREE from 'three';
import { Sketch } from '../sketch/sketch.js';
import { FEATURES, holeBase, chains3d, trialFeature, fillRevolveAxis } from '../doc/features.js';
import { PartDoc, newSketchFeature, STD_PLANE_NAMES } from '../doc/doc.js';
import { AssemblyDoc, docFromJSON } from '../asm/asmdoc.js';
import { signedVolume, faceFeature } from '../geom/mesh.js';
import { validTypes, MATE_TYPES } from '../asm/solver.js';
import { nameProblem, evalWith } from '../doc/params.js';
import { perfReport } from '../doc/perf.js';
import { builtBy } from '../doc/buildworker.js';
import { brepOf, kernel, volumeOf as exactVolume, exactMeasures } from '../geom/kernel.js';
import { measureCarefully, carefulVolume } from '../doc/massprops.js';
import { MATERIALS, UP_DIRECTIONS, ZERO_POINTS, DEFAULT_STOCK, fmtBox, thinnestUp, limitProblems } from '../cam/stock.js';

/** An error the caller made (bad input, nothing open...): its message goes back to the agent as it is. */
export class AgentError extends Error {}
const fail = (msg) => { throw new AgentError(msg); };
/** How long a call waits for the careful volume: after a change, and when the model is read. */
const EDIT_MS = 3000, READ_MS = 10000, FIRST_MS = 60000;
const QUICK = 'the quick measure: right on flat and round faces, up to about 1% off on free-form ones (threads, spline shapes); do not compare it closely with a volume that has no such note';

/** How long the Allow window for save_document waits for the person (the Mac app and serve.py wait 15 minutes for the answer). */
const SAVE_WAIT_MS = 14 * 60 * 1000;
const r3 = (x) => (Number.isFinite(x) ? Math.round(x * 1e4) / 1e4 : x);
const rFit = (x) => (Number.isFinite(x) ? Math.round(x * 1e3) / 1e3 : x); /* sizes fitted to the mesh (radii, cone diameters) are good to about 0.0002: shown to 0.001 so a Ø5.5 hole reads 5.5 */
const v3 = (v) => (v ? [r3(v.x ?? v[0]), r3(v.y ?? v[1]), r3(v.z ?? v[2])] : null);
const num = (v, what) => { const x = Number(v); if (!Number.isFinite(x)) fail(`${what} must be a number`); return x; };
const pt2 = (v, what) => { if (!Array.isArray(v) || v.length !== 2) fail(`${what} must be [x, y]`); return [num(v[0], what), num(v[1], what)]; };
const STD = ['front', 'top', 'right'];
/** Feature parameters an agent sees: everything but the sketch drawing itself (that is get_sketch). */
const shownParams = (p) => { const o = {}; for (const [k, v] of Object.entries(p || {})) if (k !== 'data' && k !== 'segs') o[k] = v; return o; };
/** Feature types an agent can add: the solid, cut, pattern and reference features (sketches have their own call). */
const ADDABLE = Object.keys(FEATURES).filter((k) => !k.startsWith('_') && !['sketch', 'sketch3d', 'imported'].includes(k));

/** The calls. `app` is the running App (or, in tests, an object with the same parts: doc, ctx, rebuild, docs...). */
export function makeAgentAPI(app) {
  /* one name, one open document (as File > Open already keeps it): a second one of the same name could not be told apart by switch_document or insert_component */
  const freeToUse = (name) => { if (name == null) return; const n = String(name).trim(); if (!n) fail('name is empty: give the document a name, or leave name out (or null) for the default one'); /* as set_appearance refuses an empty colour: empty text is a mistake, not "the default" */ const taken = (app.docs?.list || []).find((x) => x.name.toLowerCase() === n.toLowerCase()); if (taken) fail(`A ${taken.isAssembly ? 'assembly' : 'part'} called "${taken.name}" is already open: choose another name, or use switch_document to go to it.`); };
  const doc = () => { if (app.docs?.empty || !app.doc) fail('No document is open in 2DCAD. Use new_part or new_assembly, or ask the person to open one.'); return app.doc; };
  const part = () => { const D = doc(); if (D.isAssembly) fail(`${D.name} is an assembly; this call works on parts. Use switch_document to go to a part.`); return D; };
  const asm = () => { const D = doc(); if (!D.isAssembly) fail(`${D.name} is a part; this call works on assemblies.`); return D; };
  /** Changes wait while the person is in the middle of something: their open command, sketch or tool is theirs. */
  const idle = () => {
    if (app.edit || app.edit3d) fail('The person is editing a sketch in 2DCAD. Ask them to exit the sketch first.');
    if (app.pmFeature || app.cmdPM || app.pm?.open) fail('A command is open in 2DCAD (a PropertyManager panel). Ask the person to finish or cancel it first.');
    if (app.tool) fail('A sketch tool is active in 2DCAD. Ask the person to finish it first.');
  };
  /** Undo steps the call added are labelled as the agent's. */
  const labelSince = (D, n) => { const u = D.undoStack[D.undoStack.length - 1]; if (u && !/^Agent: /.test(u.label) && (D.undoStack.length > n || D.undoStack.length >= 100)) u.label = `Agent: ${u.label}`; }; /* the step this call just added (the stack keeps 100, so its length may not grow) */
  const rebuild = async () => { await app.rebuild(); return app.ctx; }; /* the build may come later (plan 2.A) */

  // ---------- finding things by name or id ----------
  const nameFree = (D, name, self = null) => { if (name == null) return; const n = String(name).trim(); const other = D.features.find((g) => g !== self && g.name.toLowerCase() === n.toLowerCase()); if (other) fail(`"${n}" is already the name of ${other.type === 'sketch' ? 'a sketch' : 'the feature'} ${other.type === 'sketch' ? '' : `(${other.type}) `}in ${D.name}. Feature and sketch names must be different.`); };
  const featureOf = (x, D = part()) => {
    if (x == null || x === '') fail('Say which feature: give "feature" its name or uid (get_model lists them).'); /* a wrong argument name, e.g. {name: ...}, said: no feature "undefined" (Test 15, T15-6) */
    if (x && typeof x === 'object' && x.id != null) x = x.id;
    const f = typeof x === 'number' ? D.get(x) : typeof x === 'string' ? (() => { const all = D.features.filter((g) => g.name.toLowerCase() === x.toLowerCase()); return all.find((g) => g.type !== 'sketch') || all[0]; })() /* a file from before names were kept unique can have a sketch and its feature with one name: a feature tool means the feature (T15-9) */ || (/^\d+$/.test(x) ? D.get(+x) : null) : null;
    if (!f) fail(`There is no feature "${x}" in ${D.name}. get_model lists the features.`); return f;
  };
  const sketchOf = (x, D = part()) => { const f = featureOf(x, D); if (f.type !== 'sketch') fail(`${f.name} is not a 2D sketch`); return f; };
  const compOf = (x, D = asm()) => {
    if (typeof x === 'number') { const c = D.comp(x); if (c) return c; }
    const s = String(x).toLowerCase(); const c = D.components.find((k) => D.label(k).toLowerCase() === s || String(k.uid) === s) || D.components.filter((k) => k.name.toLowerCase() === s).sort((a, b) => a.inst - b.inst)[0];
    if (!c) fail(`There is no component "${x}" in ${D.name}. get_model lists them as name<instance>.`); return c;
  };
  const mateOf = (x, D = asm()) => { const m = typeof x === 'number' ? D.mate(x) : D.mates.find((k) => k.name.toLowerCase() === String(x).toLowerCase() || String(k.uid) === String(x)); if (!m) fail(`There is no mate "${x}"`); return m; };

  /** A reference given the easy way ("front", "Sketch1", {sketch, entity}) as the ref object the features store. */
  const planeRef = (v, D) => {
    if (typeof v === 'string') { const s = v.toLowerCase().replace(/ plane$/, ''); if (STD.includes(s)) return { t: 'plane', id: s }; const f = D.features.find((g) => g.name.toLowerCase() === v.toLowerCase()); if (f && f.type === 'plane') return { t: 'plane', id: f.uid }; fail(`"${v}" is not a plane. Use front, top, right, a reference plane's name, or a face from get_geometry.`); }
    return v;
  };
  const normRef = (v, D) => {
    if (v == null || typeof v !== 'object' || Array.isArray(v)) return v;
    if (v.t) return v;
    /* a sketch line or point: { sketch, entity } (or id), { sketch, point }; the entity by its number (get_sketch) or by the name given it in add_sketch */
    const skId = (f, x, what) => { const s = String(x); if (typeof x === 'number' || /^\d+$/.test(s)) return +s; const id = sketchNames.get(f.uid)?.get(s); if (id == null) fail(`${what} "${s}" is not in ${f.name}: give its number id from get_sketch, or the name it was given in add_sketch.`); return id; };
    if (v.sketch != null && (v.entity ?? v.id) != null) { const f = sketchOf(v.sketch, D); return { t: 'skent', id: f.uid, e: skId(f, v.entity ?? v.id, 'entity') }; }
    if (v.sketch != null && v.point != null) { const f = sketchOf(v.sketch, D); return { t: 'skpt', id: f.uid, e: skId(f, v.point, 'point') }; }
    if (v.face != null) return { t: 'face', fid: num(v.face, 'face') };
    return v;
  };
  /** A revolve axis given as a line of the profile sketch: its number id, or the name given it in add_sketch ("AX"). */
  const sketchAxis = (v, sref, D) => {
    if (!sref) fail('axis: give "sketch" too, or leave axis out to use the sketch\'s centerline');
    const f = sketchOf(sref.id, D); const sk = Sketch.fromJSON(f.p.data); const s = String(v); const id = typeof v === 'number' || /^\d+$/.test(s) ? +s : sketchNames.get(f.uid)?.get(s);
    const e = id != null && sk.get(id); if (!e || e.type !== 'line') fail(`axis "${s}" is not a line of ${f.name}. Leave axis out to use the sketch's centerline, or give the line's number id (get_sketch lists them).`);
    return { t: 'skent', id: f.uid, e: id };
  };
  /** Every setting a feature type has: its defaults and every field its panel can show (some, like a hole's side countersinks, are only set when used). */
  const settingNames = (type) => {
    const def = FEATURES[type]; const out = new Set(Object.keys(def.defaults?.() || {}));
    const walk = (x) => { if (Array.isArray(x)) x.forEach(walk); else if (x && typeof x === 'object') { if (typeof x.key === 'string') out.add(x.key); for (const v of Object.values(x)) if (v && typeof v === 'object') walk(v); } };
    for (const tab of def.tabs || [null]) { try { const p = { ...def.defaults?.(), ...(tab ? { tab } : {}) }; walk(def.pm?.(p, { doc: null })); for (const [k, v] of Object.entries(p)) if (v !== undefined) out.add(k); } catch { /* a panel that needs the screen: its defaults still count */ } }
    return out;
  };
  /** A setting the feature does not have was ignored without a word (an agent sent a fillet "radius"; its setting is "r"), so the change silently did nothing. */
  const knownParams = (type, p, had = null) => {
    const def = FEATURES[type]; const ok = new Set([...settingNames(type), ...Object.keys(had || {}), 'exprs']);
    const bad = Object.keys(p || {}).filter((k) => !ok.has(k)); if (bad.length) fail(`${def.title} has no setting ${bad.map((k) => `"${k}"`).join(', ')}. Its settings: ${[...ok].filter((k) => k !== 'exprs').join(', ')} (list_feature_types describes them). Nothing was changed.`);
  };
  const normParams = (type, p, D, sketchFor = null) => {
    const out = {};
    for (const [k, v] of Object.entries(p || {})) {
      if (['sketch', 'profile', 'path'].includes(k) && (typeof v === 'number' || typeof v === 'string')) { const f = featureOf(v, D); out[k] = { t: 'sketch', id: f.uid }; continue; }
      if (k === 'features' && Array.isArray(v)) { out[k] = v.map((x) => (x && typeof x === 'object' && x.t ? x : { t: 'feature', id: featureOf(x, D).uid })); continue; }
      if (k === 'profiles' && Array.isArray(v)) { out[k] = v.map((x) => (typeof x === 'number' || typeof x === 'string' ? { t: 'sketch', id: featureOf(x, D).uid } : normRef(x, D))); continue; }
      if (typeof v === 'string' && ['plane', 'dir1', 'dir2', 'neutral', 'r1', 'r2', 'r3', 'face'].includes(k) && STD.includes(v.toLowerCase().replace(/ plane$/, ''))) { out[k] = planeRef(v, D); continue; }
      if (typeof v === 'string' && k === 'plane') { out[k] = planeRef(v, D); continue; }
      if (k === 'axis' && (typeof v === 'number' || typeof v === 'string')) continue; /* below, once the sketch is known */
      out[k] = Array.isArray(v) ? v.map((x) => normRef(x, D)) : normRef(v, D);
    }
    const ax = p?.axis; if (typeof ax === 'number' || typeof ax === 'string') out.axis = sketchAxis(ax, out.sketch || sketchFor, D);
    return out;
  };

  // ---------- reading ----------
  /** The body's true extent: from the exact solid where there is one (the display mesh cuts across round faces, so a 108 mm circle measured 107.995 on it). */
  const exactBox = (g) => {
    const M = kernel() && exactMeasures(g); if (M?.box) return new THREE.Box3(new THREE.Vector3(M.box[0], M.box[1], M.box[2]), new THREE.Vector3(M.box[3], M.box[4], M.box[5])); /* also for a body built in the worker (plan 2.B) */
    g.computeBoundingBox(); return g.boundingBox.clone();
  };
  /** The bodies of the active part measured as Mass Properties does (kernel.js carefulMeasures), in the worker that built them: true when they are. The quick measure is 0.7% high on
   *  a lead screw's thread. Most parts take under 0.3 s; one that does not answer in time (spline walls: up to 25 s) keeps the quick volume, marked, and later edits of it do not wait again. */
  const asked = new WeakMap(), slow = new WeakSet();
  const closely = async (ctx, ms) => {
    const D = app.doc; if (D?.isAssembly || !kernel() || !ctx?.bodies?.length || !ctx._wjson || (ms <= EDIT_MS && slow.has(D))) return false; const W = app._docWorker?.(ctx._wdoc) || app.buildWorker; if (!W?.careful) return false;
    let p = asked.get(ctx); if (!p) { p = measureCarefully(W, ctx).catch((e) => { asked.delete(ctx); console.warn('agent: the careful volume failed:', e?.message || e); return false; }); asked.set(ctx, p); }
    let T = 0; const late = new Promise((res) => { T = setTimeout(() => { slow.add(D); res(false); }, ms); }); const ok = await Promise.race([p, late]); clearTimeout(T); return ok;
  };
  /** A part just opened shows an empty model until its first build is there: asked then, get_model answered 0 bodies and 0 mm³ as if that were the part (a lead screw, 4 s). */
  const firstBuild = async () => { let T = 0; const late = new Promise((res) => { T = setTimeout(() => res('late'), FIRST_MS); }); const r = await Promise.race([Promise.resolve(app.built?.()).catch(() => {}), late]); clearTimeout(T); if (r === 'late') fail(`${app.doc?.name || 'The part'} is still being built. Ask again in a while.`); };
  const bodyStats = (ctx) => {
    let V = 0; const box = new THREE.Box3(); let mesh = 0, quick = 0;
    for (const b of ctx.bodies) { if (b.hidden) continue; const M = kernel() && exactMeasures(b.geom); const cv = M ? carefulVolume(b.geom) : null; const v = cv ?? (M ? M.volume : null); if (M && cv == null) quick++; V += Number.isFinite(v) && v > 0 ? v : signedVolume(b.geom); if (!M) mesh++; box.union(exactBox(b.geom)); } /* the exact solid's volume where there is one: a thread's faces are drawn coarser, and their triangles read 1% high */
    /* a body with no exact solid (a feature fell back to the mesh, see its warning) is measured on its triangles: round faces then come out a little small (108 read 107.994) */
    const note = mesh && kernel() ? 'measured on the display mesh, not the exact solid: the exact kernel could not build or keep it (a feature that failed exactly, or a kernel restart; Rebuild makes it again), so round faces read a little small' : null;
    return { bodies: ctx.bodies.filter((b) => !b.hidden).length, volume_mm3: r3(V), ...(quick && !app.doc?.isAssembly ? { volume_note: QUICK } : {}), bbox: box.isEmpty() ? null : { min: v3(box.min), max: v3(box.max), size: v3(box.getSize(new THREE.Vector3())), exact: !mesh && !!kernel(), ...(note ? { note } : {}) } };
  };
  const featureRow = (D, ctx, f, i) => ({ uid: f.uid, name: f.name, type: f.type, ...(f.suppressed ? { suppressed: true } : {}), ...(D.rollback != null && i >= D.rollback ? { rolledBack: true } : {}), ...(ctx.errors.get(f.uid) ? { error: ctx.errors.get(f.uid) } : {}), ...(ctx.warnings?.get(f.uid) ? { warning: ctx.warnings.get(f.uid) } : {}), params: shownParams(f.p) });
  const quickVolume = (ctx) => r3(ctx.bodies.reduce((n, b) => { if (b.hidden) return n; const v = kernel() && exactMeasures(b.geom)?.volume; return n + (Number.isFinite(v) && v > 0 ? v : signedVolume(b.geom)); }, 0));
  const modelOf = () => {
    const D = doc(); const ctx = app.ctx;
    const out = { name: D.name, kind: D.isAssembly ? 'assembly' : 'part', units: 'mm', ...(D.params?.length ? { parameters: D.params.map((p) => ({ ...p })) } : {}), ...bodyStats(ctx) };
    if (!D.isAssembly) {
      out.material = D.material?.name || null; out.color = D.color || null; /* as set_appearance sets it; null is the default grey */ out.features = D.features.map((f, i) => featureRow(D, ctx, f, i));
      for (const row of out.features) { if (row.type !== 'sketch') continue; const S = ctx.sketches.get(row.uid); if (S?.sk) row.sketch = { status: S.sk.status, entities: S.sk.entities().length, dims: S.sk.dims.length }; }
      const thr = [...(ctx?.threads || [])].flatMap(([uid, recs]) => (D.get(uid)?.suppressed ? [] : recs.map((t) => ({ feature: t.name, callout: t.callout, size: t.size, pitch_mm: t.pitch, kind: t.internal ? 'internal' : 'external', major_diameter: t.major, minor_diameter: t.minor, ...(t.internal ? { tap_drill: t.tapDrill } : {}), face_diameter: r3(2 * t.r), length: r3(t.length), start: [t.start.x, t.start.y, t.start.z].map(r3), direction: [t.dir.x, t.dir.y, t.dir.z].map((x) => r3(x) || 0), cosmetic: !t.modelled, ...(t.modelled ? { hand: t.hand } : {}) }))));
      const kn = [...(ctx?.knurls || [])].flatMap(([uid, recs]) => (D.get(uid)?.suppressed ? [] : recs.map((k) => ({ feature: k.name, callout: k.callout, modelled: !!k.modelled, pattern: k.pattern, code: k.code, pitch_mm: k.pitch, diameter: rFit(k.diameter), length: rFit(k.length), start: v3(k.start), dir: v3(k.dir) })))); if (kn.length) out.knurls = kn; /* knurls: cosmetic (drawn only) and cut (modelled: true) */
      if (thr.length) out.threads = thr; /* cosmetic threads (Cosmetic Thread features and tapped Hole Wizard holes): the solid is not cut */
      if (D.cam?.ops?.length) out.cam = { operations: D.cam.ops.map((o) => o.name) };
      return out;
    }
    const s = D.solve ? (() => { try { return D.solve(); } catch { return null; } })() : null;
    out.components = D.components.map((c) => ({ uid: c.uid, name: D.label(c), part: D.parts[c.part]?.name, fixed: !!c.fixed, ...(c.hidden ? { hidden: true } : {}), color: c.color || null, shown_color: c.color || (() => { try { return D.partDoc(c.part)?.color || null; } catch { return null; } })(), position: c.T.p.map(r3), rotation_quat: c.T.q.map(r3), ...(D.compOK(c) ? {} : { missing: true }) }));
    out.mates = D.mates.map((m) => ({ uid: m.uid, name: m.name, type: m.type, ...(m.type === 'distance' || m.type === 'angle' ? { value: m.value } : {}), align: m.align, ...(m.flip ? { flip: true } : {}), ...(m.suppressed ? { suppressed: true } : {}), components: (m.refs || []).map((E) => (E.c ? D.label(D.comp(E.c)) : 'Assembly')), ...(s?.mates?.get(m.uid) && !s.mates.get(m.uid).ok ? { error: s.mates.get(m.uid).message || 'not solved' } : {}) }));
    if (s) out.status = s.status;
    return out;
  };
  const sketchJSON = (f, S) => {
    const sk = S?.sk || Sketch.fromJSON(f.p.data); const P = (id) => sk.xy(id).map(r3);
    const ents = sk.entities().filter((e) => !e.edgeRef).map((e) => {
      const o = { id: e.id, type: e.type, ...(e.construction ? { construction: true } : {}) };
      if (e.type === 'line') Object.assign(o, { start: P(e.p1), end: P(e.p2), points: [e.p1, e.p2] });
      else if (e.type === 'circle') Object.assign(o, { center: P(e.c), radius: r3(sk.radius(e)), points: [e.c] });
      else if (e.type === 'arc') Object.assign(o, { center: P(e.c), start: P(e.p1), end: P(e.p2), radius: r3(sk.radius(e)), points: [e.c, e.p1, e.p2] });
      else if (e.pts) Object.assign(o, { through: e.pts.map(P), points: [...e.pts] });
      if (e.type === 'text') Object.assign(o, { text: e.text, height: e.h });
      return o;
    });
    const pts = sk.points().filter((p) => p.standalone).map((p) => ({ id: p.id, at: P(p.id) }));
    return { uid: f.uid, name: f.name, plane: f.p.plane, status: sk.status, origin_point: sk.origin, entities: ents, points: pts,
      relations: sk.rels.map((r) => ({ id: r.id, type: r.type, refs: r.refs })), dimensions: sk.dims.map((d) => ({ id: d.id, type: d.type, refs: d.refs, value: r3(d.value), ...(d.driven ? { driven: true } : {}), ...(d.expr ? { expr: d.expr } : {}) })) };
  };
  /** The point halfway along a polyline of length L (the middle of a straight edge, not its far end). */
  const halfway = (pts, L) => { let left = L / 2; for (let i = 1; i < pts.length; i++) { const s = pts[i].distanceTo(pts[i - 1]); if (s >= left && s > 0) return pts[i - 1].clone().lerp(pts[i], left / s); left -= s; } return pts[pts.length - 1]; };
  const geometry = (a = {}) => {
    const D = doc(); const ctx = app.ctx; const faces = [], edges = []; const max = Math.min(2000, Math.max(1, a.limit ?? 400));
    const owner = (fid) => { if (!D.isAssembly) return { feature: D.get(faceFeature(fid))?.name || null }; const o = ctx.compOfFace?.(fid); const c = o && D.comp(o.comp); return { component: c ? D.label(c) : null }; };
    for (const b of ctx.bodies) {
      if (b.hidden) continue; const T = ctx.topo ? ctx.topo(b) : null; if (!T) continue;
      for (const F of T.faces.values()) {
        const o = { ref: { t: 'face', fid: F.id, p: v3(F.centroid) }, surface: F.planar ? 'plane' : F.cyl ? 'cylinder' : F.cone ? 'cone' : 'other', area_mm2: r3(F.area), center: v3(F.centroid), ...owner(F.id) };
        if (F.planar) o.normal = v3(F.normal); if (F.cyl) Object.assign(o, { axis: v3(F.cyl.axis), axis_point: v3(F.cyl.center), radius: rFit(F.cyl.r) }); if (F.cone) Object.assign(o, { axis: v3(F.cone.axis), apex: [F.cone.apex.x, F.cone.apex.y, F.cone.apex.z].map(rFit), included_angle_deg: Math.round(200 * F.cone.halfAngle) / 100, half_angle_deg: Math.round(100 * F.cone.halfAngle) / 100, diameter_small: rFit(2 * F.cone.r0), diameter_large: rFit(2 * F.cone.r1), length: rFit(F.cone.length) }); /* a countersink, drill point or chamfered hole: its angle and diameters */
        faces.push(o);
      }
      for (const e of T.edges) {
        if (e.smooth) continue; let L = 0; for (let i = 1; i < e.pts.length; i++) L += e.pts[i].distanceTo(e.pts[i - 1]); const mid = halfway(e.pts, L);
        const o = { ref: { t: 'edge', f: [...e.faces], p: v3(mid) }, curve: e.circle ? (e.circle.closed ? 'circle' : 'arc') : e.pts.length === 2 ? 'line' : 'curve', length_mm: r3(L), start: v3(e.pts[0]), end: v3(e.pts[e.pts.length - 1]), mid: v3(mid) };
        if (e.circle) Object.assign(o, { center: v3(e.circle.center), radius: rFit(e.circle.r ?? e.circle.radius), normal: v3(e.circle.normal) });
        edges.push(o);
      }
    }
    const want = a.kinds || ['faces', 'edges']; const out = { document: D.name };
    if (want.includes('faces')) { out.faces = faces.slice(0, max); if (faces.length > max) out.faces_more = faces.length - max; }
    if (want.includes('edges')) { out.edges = edges.slice(0, max); if (edges.length > max) out.edges_more = edges.length - max; }
    out.note = 'Pass a face or edge "ref" as it is to add_feature (fillet items, faces), add_mate or cam_add_operation.';
    return out;
  };

  // ---------- sketches ----------
  /** A dimension's value: its number, or its formula of parameters ("expr"), which the dimension then follows as in the Modify box. */
  const dimValue = (x, params) => {
    if (x.expr == null || !String(x.expr).trim()) return { v: num(x.value, `${x.type} value`), expr: null };
    const r = evalWith(String(x.expr), x.type === 'angle' ? 'deg' : 'mm', params); if (!Number.isFinite(r.v)) fail(`The formula "${x.expr}" cannot be worked out: set_parameter adds a parameter, get_model lists them`);
    if (r.v <= 0 && x.type !== 'angle') fail(`The formula "${x.expr}" gives ${r.v}: a ${x.type} must be above 0`); return { v: r.v, expr: r.expr };
  };
  /** The names an agent gave sketch items (L1, AX...), kept per sketch so later calls can use them too, e.g. a revolve's axis. */
  const sketchNames = new Map();
  /** Draws entities, relations and dimensions into a sketch. Names the agent gives (id) map to the sketch's own ids. Ends that meet are one point, as when drawing a chain. */
  const drawInto = (sk, a, names, params = []) => {
    const errors = [];
    const pointAt = (q) => { for (const p of sk.points()) { if (p.isOrigin) { if (Math.hypot(q[0], q[1]) < 1e-9) return p.id; continue; } const [x, y] = sk.xy(p.id); if (Math.hypot(x - q[0], y - q[1]) < 1e-6 && (p.standalone || sk.users(p.id).length)) return p.id; } return sk.addPoint(q[0], q[1]); };
    const name = (e, id) => { if (e.id != null) { if (names.has(String(e.id))) fail(`The name "${e.id}" is used twice`); names.set(String(e.id), id); } };
    for (const e of a.entities || []) {
      const o = { construction: !!e.construction }; const t = e.type;
      if (t === 'line' || t === 'centerline') { const id = sk.addLine(pointAt(pt2(e.start, 'line start')), pointAt(pt2(e.end, 'line end')), { construction: t === 'centerline' || o.construction }); name(e, id); }
      else if (t === 'circle') { const r = num(e.radius ?? (e.diameter != null ? e.diameter / 2 : NaN), 'circle radius'); if (r <= 0) fail('A circle needs a radius above 0'); const id = sk.addCircle(pointAt(pt2(e.center, 'circle center')), r, o); name(e, id); }
      else if (t === 'arc') { const c = pt2(e.center, 'arc center'), s = pt2(e.start, 'arc start'); const r = Math.hypot(s[0] - c[0], s[1] - c[1]); let q = pt2(e.end, 'arc end'); const d = Math.hypot(q[0] - c[0], q[1] - c[1]); if (r < 1e-9 || d < 1e-9) fail('An arc needs its start and end away from its center'); q = [c[0] + ((q[0] - c[0]) * r) / d, c[1] + ((q[1] - c[1]) * r) / d]; const id = sk.addArc(pointAt(c), pointAt(s), pointAt(q), o); name(e, id); }
      else if (t === 'rectangle') {
        const A = pt2(e.corner1, 'rectangle corner1'), B = pt2(e.corner2, 'rectangle corner2'); if (Math.abs(A[0] - B[0]) < 1e-9 || Math.abs(A[1] - B[1]) < 1e-9) fail('A rectangle needs a width and a height');
        const c = [A, [B[0], A[1]], B, [A[0], B[1]]].map((q) => pointAt(q)); const L = [0, 1, 2, 3].map((i) => sk.addLine(c[i], c[(i + 1) % 4], o));
        for (const i of [0, 2]) sk.tryAdd({ id: sk.nextId++, type: 'horizontal', refs: [L[i]] }, false); for (const i of [1, 3]) sk.tryAdd({ id: sk.nextId++, type: 'vertical', refs: [L[i]] }, false);
        if (e.id != null) ['bottom', 'right', 'top', 'left'].forEach((s, i) => name({ id: `${e.id}.${s}` }, L[i]));
      }
      else if (t === 'point') { const q = pt2(e.at, 'point at'); const id = sk.addPoint(q[0], q[1], { standalone: true }); name(e, id); }
      else if (t === 'spline') { if (!Array.isArray(e.through) || e.through.length < 2) fail('A spline needs "through": at least 2 points'); const pts = e.through.map((q, i) => (e.closed && i === e.through.length - 1 && Math.hypot(q[0] - e.through[0][0], q[1] - e.through[0][1]) < 1e-9 ? null : sk.addPoint(...pt2(q, 'spline point')))).filter((x) => x != null); const id = sk.addSpline(pts, { ...o, closed: !!e.closed }); name(e, id); }
      else if (t === 'polygon') {
        const c = pt2(e.center, 'polygon center'); const n = Math.round(num(e.sides, 'polygon sides')); const R = num(e.radius, 'polygon radius'); if (n < 3 || R <= 0) fail('A polygon needs 3 or more sides and a radius (to its corners) above 0');
        const a0 = ((e.angle ?? 90) * Math.PI) / 180; const P = Array.from({ length: n }, (_, i) => pointAt([c[0] + R * Math.cos(a0 + (2 * Math.PI * i) / n), c[1] + R * Math.sin(a0 + (2 * Math.PI * i) / n)])); const L = P.map((p, i) => sk.addLine(p, P[(i + 1) % n], o)); name(e, L[0]); if (e.id != null) L.forEach((l, i) => name({ id: `${e.id}.${i + 1}` }, l));
      }
      else fail(`Unknown sketch entity type "${t}". Use line, centerline, circle, arc, rectangle, polygon, point or spline.`);
    }
    /** "L1", "L1.start", "C1.center", "origin" or a number -> the sketch's own id */
    const ref = (r) => {
      if (typeof r === 'number') { if (!sk.get(r)) fail(`The sketch has no item ${r}`); return r; }
      const s = String(r); if (s === 'origin') return sk.origin;
      if (names.has(s)) return names.get(s);
      const m = /^(.*)\.(start|end|center|mid)$/.exec(s); if (m) { const id = names.has(m[1]) ? names.get(m[1]) : /^\d+$/.test(m[1]) ? +m[1] : null; const e = id != null && sk.get(id); if (!e) fail(`Unknown sketch item "${m[1]}"`); const k = { start: 'p1', end: 'p2', center: 'c' }[m[2]]; if (m[2] === 'mid' || e[k] == null) fail(`"${s}" is not a point of ${e.type} ${m[1]}: use start, end or center`); return e[k]; }
      if (/^\d+$/.test(s) && sk.get(+s)) return +s; fail(`Unknown sketch item "${s}"`);
    };
    const add = (x, isDim) => {
      const refs = (x.refs || []).map(ref); let item; if (!isDim && x.type === 'coincident' && refs.length === 2 && refs[0] === refs[1]) return null; /* already one point (ends at the same place, or a corner on the origin, are joined when drawn) */
      if (isDim) { const { v, expr } = dimValue(x, params); item = { id: sk.nextId++, type: x.type, refs, value: v, driven: false, ...(expr ? { expr } : {}) }; }
      else { if (x.type === 'coincident' && refs.length === 2 && sk.get(refs[1])?.type !== 'point' && sk.get(refs[0])?.type === 'point') item = { id: sk.nextId++, type: 'pointOn', refs }; else if (x.type === 'coincident' && refs.length === 2 && sk.get(refs[0])?.type !== 'point' && sk.get(refs[1])?.type === 'point') item = { id: sk.nextId++, type: 'pointOn', refs: [refs[1], refs[0]] }; else item = { id: sk.nextId++, type: x.type, refs }; }
      const r = sk.tryAdd(item, isDim);
      if (!r.ok) errors.push(`${isDim ? 'Dimension' : 'Relation'} ${x.type} on ${(x.refs || []).join(', ')}: ${r.redundant ? (r.consistent ? 'not added, it is already held by other relations or dimensions' : 'not added, it disagrees with relations or dimensions already there') : r.collapse ? 'not added, it would shrink an entity to nothing' : 'not added, the sketch cannot be solved with it'}`);
      return r.ok ? item.id : null;
    };
    const REL = new Set(['coincident', 'midpoint', 'horizontal', 'vertical', 'parallel', 'perpendicular', 'collinear', 'equal', 'concentric', 'coradial', 'tangent', 'symmetric', 'fix']);
    const DIM = new Set(['distance', 'hdist', 'vdist', 'length', 'radius', 'diameter', 'angle']);
    const added = { relations: [], dimensions: [] };
    for (const x of a.relations || []) { if (!REL.has(x.type)) fail(`Unknown relation "${x.type}". Use ${[...REL].join(', ')}.`); const id = add(x, false); if (id != null) added.relations.push(id); }
    for (const x of a.dimensions || []) { if (!DIM.has(x.type)) fail(`Unknown dimension "${x.type}". Use ${[...DIM].join(', ')}.`); const id = add(x, true); if (id != null) added.dimensions.push(id); }
    sk.solve(); sk.analyzeStatus();
    return { errors, added };
  };
  const sketchResult = (f, names, drawn) => { const S = app.ctx.sketches.get(f.uid); const sk = S?.sk || Sketch.fromJSON(f.p.data); return { sketch: { uid: f.uid, name: f.name }, status: sk.status, ids: Object.fromEntries(names), ...drawn.added, ...(drawn.errors.length ? { problems: drawn.errors } : {}), ...(app.ctx.errors.get(f.uid) ? { error: app.ctx.errors.get(f.uid) } : {}) }; };

  // ---------- features ----------
  /** Builds the feature on a copy of the model first, so a feature that fails is never added (doc/features.js trialFeature).
   *  With Build in Background the copy is built in the worker (plan 2.B), where the part's builds are kept: here it froze
   *  the page for the whole part (an intake manifold: about 13 s). Returns { error } or { warning, reversed, rev1, axis, ctx? }. */
  const tryBuild = async (D, feat, index, mayFlip) => {
    const W = app._useWorker?.(D) && (app._docWorker?.(D) || app.buildWorker);
    if (W) { try { const r = await W.trial(D, index, feat, { agent: true, mayFlip: !!mayFlip, validate: true }); if (r.agent) { if ('rev1' in r.agent) feat.p.rev1 = r.agent.rev1; if (r.agent.axis) feat.p.axis = r.agent.axis; return r.agent; } } catch (e) { if (e?.cancelled) return { error: 'Stopped before it was finished' }; console.warn('build worker:', e); app.workerFallbacks = (app.workerFallbacks || 0) + 1; } }
    fillRevolveAxis(D, feat.p); return trialFeature(D, feat, index, mayFlip);
  };

  // ---------- assemblies ----------
  const mateEnt = (D, x, what) => {
    let r = x; if (typeof x === 'string') fail(`${what}: give a face or edge ref from get_geometry, or {component, plane} or {component, origin: true}`);
    if (x && x.component != null && !x.t) { const c = compOf(x.component, D); r = x.plane ? { t: 'plane', id: `c${c.uid}:${String(x.plane).toLowerCase().replace(/ plane$/, '')}` } : x.origin ? { t: 'point', id: `c${c.uid}:origin` } : { t: 'comp', id: c.uid }; }
    else if (x && typeof x.plane === 'string' && !x.t) r = { t: 'plane', id: x.plane.toLowerCase().replace(/ plane$/, '') };
    const E = D.entityFrom(app.ctx, r); if (!E) fail(`${what} cannot take part in a mate (use a flat or round face, a straight or round edge, a plane or an origin)`); return E;
  };
  const quatAxisAngle = (axis, deg) => { const v = new THREE.Vector3(...axis.map((x) => num(x, 'axis'))); if (v.lengthSq() < 1e-12) fail('The rotation axis cannot be zero'); const q = new THREE.Quaternion().setFromAxisAngle(v.normalize(), (num(deg, 'angle') * Math.PI) / 180); return [q.x, q.y, q.z, q.w]; };

  // ---------- CAM ----------
  const camUI = () => { const D = part(); if (!app.cam) fail('CAM is not available here'); return { D, C: app.cam, data: app.cam.data }; };
  const camReady = async (op) => { if (!(await app.cam.ready(op))) fail('The toolpaths were not computed: the person pressed Cancel or went to another document.'); };
  const CAM_TYPES = ['face', 'part', 'hole', 'pocket', 'engrave', 'drill'];

  const H = {
    // ===== reading =====
    list_documents() { if (!app.docs || app.docs.empty) return { documents: [] }; return { documents: app.docs.list.map((d) => ({ name: d.name, kind: d.isAssembly ? 'assembly' : 'part', active: d === app.doc, ...(app.docs.modified?.(d) ? { unsaved_changes: true } : {}), ...(!d.fileName && !d.stored ? { never_saved: true } : {}) })) }; }, /* never_saved: no file yet (a new document or a copy), so save_document will ask where */
    get_model() { return modelOf(); },
    get_sketch(a) { const D = part(); const g = featureOf(a.sketch, D); if (g.type === 'sketch3d') { /* a 3D sketch: its lines and the chains they make (3D Sketch test) */
        const r = (x) => Math.round(x * 1e4) / 1e4; const segs = g.p.segs || []; const C = chains3d(segs); const len = segs.reduce((t, q) => t + Math.hypot(q[1][0] - q[0][0], q[1][1] - q[0][1], q[1][2] - q[0][2]), 0);
        return { sketch: g.name, uid: g.uid, kind: '3d', lines: segs.map((q, i) => ({ id: i + 1, start: q[0].map(r), end: q[1].map(r), length: r(Math.hypot(q[1][0] - q[0][0], q[1][1] - q[0][1], q[1][2] - q[0][2])) })), total_length: r(len), chains: C.map((c) => ({ points: c.pts.length, closed: c.closed })), ...(C.length > 1 ? { note: `${C.length} separate pieces: a Sweep needs one connected chain` } : {}) }; }
      const f = sketchOf(a.sketch, D); return sketchJSON(f, app.ctx.sketches.get(f.uid)); },
    get_geometry(a) { return geometry(a); },
    list_feature_types() { return { types: ADDABLE.map((k) => ({ type: k, title: FEATURES[k].title, kind: FEATURES[k].kind || 'solid', defaults: FEATURES[k].defaults ? shownParams(FEATURES[k].defaults()) : {} })), note: 'Give add_feature only the parameters you want to change from these defaults. A sketch is named by its name or uid; a face or edge by a ref from get_geometry.' }; },
    async screenshot(a) {
      doc(); const vp = app.vp; if (!vp?.canvas) fail('There is no view to take a picture of here');
      vp.render?.(); const src = vp.canvas, ov = vp.overlay; const W = Math.max(64, Math.min(2000, a.width ?? 1000)); const k = Math.min(1, W / src.width);
      const c = document.createElement('canvas'); c.width = Math.round(src.width * k); c.height = Math.round(src.height * k); const g = c.getContext('2d'); g.fillStyle = '#ffffff'; g.fillRect(0, 0, c.width, c.height); g.drawImage(src, 0, 0, c.width, c.height); if (ov) g.drawImage(ov, 0, 0, c.width, c.height);
      return { image_png_base64: c.toDataURL('image/png').split(',')[1], width: c.width, height: c.height };
    },
    async set_view(a) {
      doc(); const views = ['front', 'back', 'left', 'right', 'top', 'bottom', 'isometric', 'trimetric', 'dimetric']; const v = String(a.view || 'isometric').toLowerCase(); if (!views.includes(v)) fail(`Unknown view "${a.view}". Use ${views.join(', ')}.`);
      app.vp.setView(v, false); if (a.fit !== false) app.vp.zoomToFit(app.fitBox ? app.fitBox() : app.ctx.bbox(), false); app.viewChanged?.(); app.redraw?.(); const deg = Number(a.turn) || 0; if (!deg) return { view: v };
      /* turned on the screen as a hand would, and timed (performance plan 4.5.1): the middle time between frames, before and after it is drawn coarser */
      const V = app.vp, step = Math.sign(deg) * 2, n = Math.min(720, Math.max(1, Math.round(Math.abs(deg / step)))), full = [], coarse = []; let last = null; for (let i = 0; i < n; i++) { V.orbit((step * Math.PI) / 180 / 0.008, 0); await new Promise((ok) => { const t = setTimeout(ok, 1000); requestAnimationFrame((now) => { clearTimeout(t); if (last != null) (V.turning.on ? coarse : full).push(now - last); last = now; ok(); }); }); }
      const mid = (L) => (L.length ? Math.round([...L].sort((x, y) => x - y)[L.length >> 1] * 10) / 10 : null); return { view: v, turned_deg: n * step, frames: n, triangles: V.triangles(), ms_a_frame: mid(full), ms_a_frame_coarser: mid(coarse), ...V.turning.state };
    },

    // ===== documents =====
    async new_part(a) { idle(); if (!app.docs) fail('Documents are not available here'); freeToUse(a.name); const d = new PartDoc(); d.name = a.name ? String(a.name).trim() : app.docs.freeName('Part'); app.docs.add(d); await app.built?.(); return { document: d.name, kind: 'part' }; },
    async new_assembly(a) { idle(); if (!app.docs) fail('Documents are not available here'); freeToUse(a.name); const d = new AssemblyDoc(); d.name = a.name ? String(a.name).trim() : app.docs.freeName('Assembly'); app.docs.add(d); await app.built?.(); return { document: d.name, kind: 'assembly', note: 'Use insert_component with the name of a part that is open (list_documents).' }; },
    async switch_document(a) { idle(); const all = app.docs?.list || []; const want = String(a.name ?? ''); const same = all.filter((x) => x.name === want); const like = all.filter((x) => x.name.toLowerCase() === want.toLowerCase()); const hits = same.length ? same : like; /* the exact name first, then any capitals */
      if (hits.length > 1) fail(`${hits.length} open documents are called "${hits[0].name}" (${hits.map((x) => (x.isAssembly ? 'assembly' : 'part')).join(', ')}), so it is not clear which one. Ask the person to close or rename one.`); const d = hits[0]; if (!d) fail(`"${a.name}" is not open. list_documents shows what is.`); app.docs.activate(d); await app.built?.(); return { document: d.name, kind: d.isAssembly ? 'assembly' : 'part' }; },

    // ===== parts: sketches =====
    async add_sketch(a) {
      idle(); const D = part(); let plane;
      if (a.plane && typeof a.plane === 'object') { const r = normRef(a.plane, D); if (r.t !== 'face' && r.t !== 'plane') fail('plane must be front, top, right, a reference plane name, or a face ref from get_geometry'); plane = r; } else plane = planeRef(a.plane ?? 'front', D);
      if (plane.t === 'face') { const F = app.ctx.findFace(plane.fid); if (!F || !F.face.planar) fail('That face is not flat, or is no longer there: get_geometry lists the faces'); plane = { t: 'face', fid: plane.fid, p: plane.p || v3(F.face.centroid) }; }
      nameFree(D, a.name); const n0 = D.undoStack.length; const f = newSketchFeature(D, plane); if (a.name) f.name = String(a.name); const sk = Sketch.fromJSON(f.p.data); const names = new Map();
      const drawn = drawInto(sk, a, names, D.params); f.p.data = sk.toJSON(); sketchNames.set(f.uid, new Map(names));
      D.pushUndo('Sketch'); const at = D.activeCount(); D.features.splice(at, 0, f); if (D.rollback != null) D.rollback++; labelSince(D, n0); await rebuild();
      return sketchResult(f, names, drawn);
    },
    async edit_sketch(a) {
      idle(); const D = part(); const f = sketchOf(a.sketch, D); const built = app.ctx.sketches.get(f.uid)?.sk; const sk = built && !app.edit ? built.clone() : Sketch.fromJSON(f.p.data); /* the built sketch: its part edges are where the part is now (refreshConverted), not where they were when it was last saved */ const n0 = D.undoStack.length; const before = JSON.stringify(f.p.data);
      if (Array.isArray(a.delete) && a.delete.length) { const ids = a.delete.map((x) => num(x, 'delete id')); const items = ids.filter((i) => sk.get(i)); const dims = new Set(ids.filter((i) => sk.dims.some((d) => d.id === i))); const rels = new Set(ids.filter((i) => sk.rels.some((r) => r.id === i))); const bad = ids.filter((i) => !sk.get(i) && !dims.has(i) && !rels.has(i)); if (bad.length) fail(`The sketch has no item ${bad.join(', ')}`); if (items.includes(sk.origin)) fail('The sketch origin cannot be deleted'); sk.dims = sk.dims.filter((d) => !dims.has(d.id)); sk.rels = sk.rels.filter((r) => !rels.has(r.id)); if (items.length) sk.deleteItems(items); }
      const names = new Map(); const drawn = drawInto(sk, a, names, D.params); f.p.data = sk.toJSON(); sketchNames.set(f.uid, new Map([...(sketchNames.get(f.uid) || []), ...names]));
      if (JSON.stringify(f.p.data) === before) return { sketch: { uid: f.uid, name: f.name }, unchanged: true };
      const snap = JSON.parse(before); const now = f.p.data; f.p.data = snap; D.pushUndo('Edit Sketch'); f.p.data = now; labelSince(D, n0); await rebuild();
      return sketchResult(f, names, drawn);
    },
    async set_dimension(a) {
      idle(); const D = part(); const f = sketchOf(a.sketch, D); const id = num(a.dimension, 'dimension'); const d = f.p.data.dims.find((x) => x.id === id); if (!d) fail(`${f.name} has no dimension ${id}. get_sketch lists them.`); if (d.driven) fail('That dimension is driven (a reference): it cannot be set');
      const { v, expr } = dimValue({ type: d.type, value: a.value, expr: a.expr }, D.params); if (v <= 0 && d.type !== 'angle') fail('The value must be above 0'); const n0 = D.undoStack.length; D.pushUndo('Modify'); d.value = v; if (expr) d.expr = expr; else delete d.expr; labelSince(D, n0); await rebuild();
      const S = app.ctx.sketches.get(f.uid); const got = S?.sk.dims.find((x) => x.id === id); const err = app.ctx.errors.get(f.uid);
      if (err || (got && Math.abs(got.value - v) > 1e-6) || (S && !S.sk.solveOk)) { D.undo(); D.redoStack.pop(); await rebuild(); fail(`The sketch cannot be solved with ${v}${err ? `: ${err}` : ''}. Nothing was changed.`); }
      return { sketch: f.name, dimension: id, value: v, ...(expr ? { expr } : {}), ...bodyStats(app.ctx) };
    },

    // ===== parts: features =====
    async add_feature(a) {
      idle(); const D = part(); const type = String(a.type || ''); const def = FEATURES[type]; if (!def || !ADDABLE.includes(type)) fail(`Unknown feature type "${a.type}". list_feature_types lists them.`);
      knownParams(type, a.params); const p = { ...def.defaults(), ...normParams(type, a.params, D) }; if ('sketch' in p && p.sketch == null && type !== 'hole') fail(`${def.title} needs "sketch": the name or uid of a sketch (add_sketch makes one)`);
      nameFree(D, a.name); const index = D.activeCount(); const name = a.name ? String(a.name) : null; const base = type === 'hole' ? holeBase(p) : def.base || def.title.replace(/\s/g, ''); let fname = name || `${base}${(D.counters[base] || 0) + 1}`; /* the name it will get (nextName counts on only once it is added, after the Undo point) */ const feat = { uid: D.nextUid, type, name: fname, p };
      const t = await tryBuild(D, feat, index, !(a.params && 'rev1' in a.params)); /* the agent chose the direction: keep it, and warn if it misses */ if (t.error) { await rebuild(); fail(`${def.title} cannot be created: ${t.error}. Nothing was changed.`); }
      const n0 = D.undoStack.length; D.pushUndo(def.title); if (!name) D.nextName(base); const f = { uid: D.uid(), type, name: fname, p };
      D.features.splice(index, 0, f); if (D.rollback != null) D.rollback++; else if (t.ctx && !t.reversed && f.uid === feat.uid && index === D.features.length - 1) D.keepBuilt(index, t.ctx, { ms: t.ms, mesh: t.mesh }); /* the trial build is this feature exactly: not made twice */ labelSince(D, n0); await rebuild();
      return { feature: { uid: f.uid, name: f.name, type }, ...(app.ctx.errors.get(f.uid) ? { error: app.ctx.errors.get(f.uid) } : {}), ...(t.warning ? { warning: t.warning } : {}), ...(t.reversed ? { note: 'The sketch faces away from the part, so the cut was reversed (rev1: true) to reach it, as the app does.' } : {}), ...bodyStats(app.ctx) };
    },
    async edit_feature(a) {
      idle(); const D = part(); const f = featureOf(a.feature, D); if (f.type === 'sketch' || f.type === 'sketch3d') fail('Use edit_sketch or set_dimension for sketches');
      knownParams(f.type, a.params, f.p); const p = { ...JSON.parse(JSON.stringify(f.p)), ...normParams(f.type, a.params, D, f.p.sketch) }; if (a.params?.exprs === undefined && f.p.exprs) { p.exprs = { ...f.p.exprs }; for (const k of Object.keys(a.params || {})) delete p.exprs[k]; }
      if (sameValue(p, f.p) && (a.name == null || String(a.name) === f.name)) return { feature: { uid: f.uid, name: f.name, type: f.type }, changed: false, note: 'It already has those settings: nothing was changed and no Undo step was added', ...(app.ctx.errors.get(f.uid) ? { error: app.ctx.errors.get(f.uid) } : {}), ...bodyStats(app.ctx) }; /* Windows' 16k check: a repeated edit added an Undo step that changed nothing (as Instant3D did) */
      const t = await tryBuild(D, { ...f, p }, D.indexOf(f.uid)); if (t.error) { await rebuild(); fail(`${f.name} cannot be rebuilt that way: ${t.error}. Nothing was changed.`); }
      nameFree(D, a.name, f); const n0 = D.undoStack.length; D.pushUndo('Edit Feature'); f.p = p; if (a.name) f.name = String(a.name); labelSince(D, n0); await rebuild();
      return { feature: { uid: f.uid, name: f.name, type: f.type }, ...(app.ctx.errors.get(f.uid) ? { error: app.ctx.errors.get(f.uid) } : {}), ...(t.warning ? { warning: t.warning } : {}), ...bodyStats(app.ctx) };
    },
    async delete_feature(a) {
      idle(); const D = part(); const f = featureOf(a.feature, D); const all = new Set([f.uid]); let grew = true; while (grew) { grew = false; for (const g of D.features) if (!all.has(g.uid) && [...all].some((u) => D.dependents(u).includes(g))) { all.add(g.uid); grew = true; } }
      const deps = D.features.filter((g) => all.has(g.uid) && g.uid !== f.uid).map((g) => g.name); if (deps.length && !a.with_dependents) fail(`${f.name} is used by ${deps.join(', ')}. Call again with with_dependents: true to delete them too.`);
      const n0 = D.undoStack.length; D.pushUndo('Delete'); D.features = D.features.filter((g) => !all.has(g.uid)); if (D.rollback != null) D.rollback = Math.min(D.rollback, D.features.length); labelSince(D, n0); app.select?.([]); await rebuild();
      return { deleted: [f.name, ...deps], ...bodyStats(app.ctx) };
    },
    /* the tree's drag and Move Up/Down: a feature moves with the sketches drawn under it, and never above what it is built from */
    async move_feature(a) {
      idle(); const D = part(); const f = featureOf(a.feature, D); if (D.rollback != null) fail('The part is rolled back: roll it to the end first (rebuild does not; ask the person, or undo the rollback)');
      const given = ['before', 'after', 'to_end'].filter((k) => a[k] != null && a[k] !== false); if (given.length !== 1) fail('Give exactly one of before (a feature), after (a feature) or to_end: true');
      const U = D.rows(); const rowOf = (g) => U.find((x) => x.uids.includes(g.uid));
      let beforeUid = null; if (a.before != null) beforeUid = rowOf(featureOf(a.before, D)).uid; else if (a.after != null) { const t = featureOf(a.after, D); const i = U.indexOf(rowOf(t)); beforeUid = U[i + 1]?.uid ?? null; }
      if (beforeUid === f.uid || (beforeUid != null && rowOf(f) === U.find((x) => x.uid === beforeUid))) return { feature: f.name, moved: false, note: 'It is already there', order: D.rows().map((r) => D.get(r.uid).name) };
      const dry = D.moveUnit(f.uid, beforeUid, true); if (dry.error) fail(dry.error); if (dry.same) return { feature: f.name, moved: false, note: 'It is already there', order: D.rows().map((r) => D.get(r.uid).name) };
      await closely(app.ctx, EDIT_MS); const s0 = bodyStats(app.ctx), q0 = quickVolume(app.ctx); const n0 = D.undoStack.length; D.pushUndo('Move Feature'); D.moveUnit(f.uid, beforeUid); labelSince(D, n0); await rebuild();
      const ctx = app.ctx; const problems = D.features.map((g, i) => featureRow(D, ctx, g, i)).filter((r) => r.error || r.warning).map((r) => ({ feature: r.name, ...(r.error ? { error: r.error } : {}), ...(r.warning ? { warning: r.warning } : {}) }));
      await closely(ctx, EDIT_MS); const st = bodyStats(ctx); let v0 = s0.volume_mm3; if (!s0.volume_note !== !st.volume_note) { v0 = q0; st.volume_mm3 = quickVolume(ctx); st.volume_note = QUICK; } /* never one kind of volume against the other */ const dv = st.volume_mm3 - v0; const changed = Math.abs(dv) > 1e-6 * Math.max(Math.abs(v0), Math.abs(st.volume_mm3)) + 1e-3; /* a new order can change what the features do (a cut moved above the material it cut leaves it filled), with no error anywhere */
      return { feature: f.name, moved: true, order: D.rows().map((r) => D.get(r.uid).name), ...(problems.length ? { problems } : {}), volume_before_mm3: v0, volume_change_mm3: r3(dv) || 0, ...(changed ? { warning: `The volume changed by ${dv > 0 ? '+' : ''}${r3(dv)} mm³ (${v0} → ${st.volume_mm3}): the new order changes what the features do. Undo puts it back.` } : {}), ...st };
    },
    /* a copy of the active document as a new open document, not saved to any file yet (save_document saves it under its own name) */
    async copy_document(a) {
      idle(); const D = doc(); if (!app.docs) fail('Documents are not available here'); freeToUse(a.name);
      const base = `${D.name} copy`; let name = a.name ? String(a.name).trim() : base; if (!a.name) { let n = 2; while ((app.docs.list || []).some((x) => x.name.toLowerCase() === name.toLowerCase())) name = `${base} ${n++}`; }
      const d = docFromJSON(JSON.parse(JSON.stringify(D.toJSON()))); d.name = name; d.fileName = null; d.fileHandle = null; d.serverFile = null; d.stored = false; d.versions = []; d.dirty = true; app.docs.add(d); await app.built?.(); d.savedPrint = null; /* a copy has never been saved: it counts as unsaved (and closing it asks) */
      return { document: d.name, kind: d.isAssembly ? 'assembly' : 'part', copied_from: D.name, note: 'Not saved yet: it is a new document. The original is unchanged.' };
    },
    async suppress_feature(a) { idle(); const D = part(); const f = featureOf(a.feature, D); const on = a.suppressed !== false; const n0 = D.undoStack.length; D.pushUndo(on ? 'Suppress' : 'Unsuppress'); f.suppressed = on; if (!on) delete f.suppressed; labelSince(D, n0); await rebuild(); return { feature: f.name, suppressed: on, ...bodyStats(app.ctx) }; },
    async set_parameter(a) {
      idle(); const D = doc(); const n = String(a.name || ''); const list = D.params || (D.params = []); const old = list.find((p) => p.name.toLowerCase() === n.toLowerCase());
      if (a.delete) { if (!old) fail(`There is no parameter "${n}"`); const n0 = D.undoStack.length; D.pushUndo('Parameters'); D.params = list.filter((p) => p !== old); labelSince(D, n0); await rebuild(); return { deleted: old.name }; }
      if (!old) { const why = nameProblem(n, list.map((p) => p.name)); if (why) fail(why); } const expr = String(a.expr ?? a.value ?? ''); if (!expr.trim()) fail('Give the parameter a value or formula in "expr"');
      const n0 = D.undoStack.length; D.pushUndo('Parameters'); if (old) old.expr = expr; else list.push({ name: n, expr }); labelSince(D, n0); await rebuild(); return { parameter: old ? old.name : n, expr, ...bodyStats(app.ctx) };
    },
    async undo() { idle(); const D = doc(); const l = D.undo(); if (!l) return { undone: null, note: 'Nothing to undo' }; await rebuild(); return { undone: l }; },
    async redo() { idle(); const D = doc(); const l = D.redo(); if (!l) return { redone: null, note: 'Nothing to redo' }; await rebuild(); return { redone: l }; },
    async performance(a) { idle(); const D = doc(); if (D.isAssembly) fail('Performance Evaluation is for parts: activate a part'); if (a?.rebuild_all) { D.dropBuilds(); await rebuild(); } const R = perfReport(D, app); if (R.engine === 'background') R.built_by = builtBy(app.exactWorker?.()?.lastNative); R.features = R.features.map(({ uid, ...r }) => r); return R; },
    async rebuild() { idle(); doc(); if (!app.doc.isAssembly) app.doc.dropBuilds(); await rebuild(); return { errors: Object.fromEntries([...app.ctx.errors.entries()].map(([u, m]) => [app.doc.get?.(u)?.name || u, m])), ...bodyStats(app.ctx) }; },

    // ===== assemblies =====
    async insert_component(a) {
      idle(); const D = asm(); const want = String(a.part || '').toLowerCase(); let key = Object.values(D.parts).find((e) => e.name.toLowerCase() === want)?.key;
      if (!key) { const s = (app.docs?.insertable || []).find((x) => x.name.toLowerCase() === want); if (!s) fail(`"${a.part}" is not open as a part with features. Open or make it first (list_documents shows what is open); the agent cannot open files itself.`); key = D.addPart(s.json, s.name); app.asm?.linkFile?.(key, s); }
      if ((await app.partsReady?.(D, [key]))?.stopped) fail('Building the part was stopped (Cancel), so it was not inserted. Call insert_component again to build it.'); /* Build in Background: the part is built in the worker, not here (an intake manifold: 13 s frozen) */
      const n0 = D.undoStack.length; let c;
      if (app.asm?.place) c = app.asm.place(key, a.position ? new THREE.Vector3(...a.position.map((x) => num(x, 'position'))) : null);
      else { D.pushUndo('Insert Component'); c = D.addComponent(key, { p: (a.position || [0, 0, 0]).map((x) => num(x, 'position')), q: [0, 0, 0, 1] }); await rebuild(); }
      if (a.fixed != null && !!a.fixed !== !!c.fixed) { c.fixed = !!a.fixed; await rebuild(); } labelSince(D, n0);
      return { component: { uid: c.uid, name: D.label(c), fixed: !!c.fixed, position: c.T.p.map(r3) } };
    },
    async add_mate(a) {
      idle(); const D = asm(); const type = String(a.type || '').toLowerCase(); if (!MATE_TYPES.includes(type)) fail(`Unknown mate "${a.type}". Use ${MATE_TYPES.join(', ')}.`);
      const E = [mateEnt(D, a.a, 'a'), mateEnt(D, a.b, 'b')]; if (E[0].c === E[1].c) fail('A mate must join two different components');
      if (!validTypes(E[0], E[1]).includes(type)) fail(`A ${type} mate does not fit these two (${E[0].kind} and ${E[1].kind}). These do: ${validTypes(E[0], E[1]).join(', ') || 'none'}.`);
      const d = D.mateDefaults(type, E); const align = a.align ? (a.align === 'anti' || a.align === 'anti-aligned' ? 'anti' : 'aligned') : d.align;
      const m = { uid: -1, type, refs: E, align, flip: a.flip != null ? !!a.flip : d.flip, value: type === 'distance' || type === 'angle' ? (a.value != null ? num(a.value, 'value') : d.value) : 0 }; if (type === 'lock') m.rel = D.lockPose(E[0].c, E[1].c);
      const r = D.trySolve(m); if (!r.ok) fail('This mate would over define the assembly, or cannot be solved. Nothing was changed.');
      const n0 = D.undoStack.length; D.pushUndo('Mate'); const { uid, ...o } = m; const made = D.addMate(o); labelSince(D, n0); await rebuild();
      return { mate: { uid: made.uid, name: made.name, type, align: made.align, value: made.value }, status: D.solve().status };
    },
    async edit_mate(a) {
      idle(); const D = asm(); let m = mateOf(a.mate, D); const uid = m.uid; const value = a.value != null ? num(a.value, 'value') : null; const n0 = D.undoStack.length; D.pushUndo('Edit Mate');
      if (value != null) m.value = value; if (a.align) m.align = a.align === 'anti' || a.align === 'anti-aligned' ? 'anti' : 'aligned'; if (a.flip != null) m.flip = !!a.flip; if (a.suppressed != null) { if (a.suppressed) m.suppressed = true; else delete m.suppressed; }
      const s = D.solve(); if (!s.ok && s.failed.includes(uid)) { D.undo(); D.redoStack.pop(); await rebuild(); fail('The mates cannot be solved that way. Nothing was changed.'); }
      labelSince(D, n0); await rebuild(); m = D.mate(uid) || m; return { mate: { uid: m.uid, name: m.name, type: m.type, value: m.value, align: m.align, ...(m.suppressed ? { suppressed: true } : {}) }, status: s.status };
    },
    async delete_mate(a) { idle(); const D = asm(); const m = mateOf(a.mate, D); const n0 = D.undoStack.length; D.pushUndo('Delete'); D.mates = D.mates.filter((x) => x !== m); labelSince(D, n0); await rebuild(); return { deleted: m.name }; },
    async delete_component(a) { idle(); const D = asm(); const c = compOf(a.component, D); const n0 = D.undoStack.length; D.pushUndo('Delete'); D.removeComponent(c.uid); labelSince(D, n0); await rebuild(); return { deleted: D.label(c) }; },
    async move_component(a) {
      idle(); const D = asm(); const c = compOf(a.component, D); if (c.fixed) fail(`${D.label(c)} is fixed. Call set_component with fixed: false first.`);
      const T = { p: c.T.p.slice(), q: c.T.q.slice() }; if (a.position) T.p = a.position.map((x) => num(x, 'position')); if (a.rotation) T.q = quatAxisAngle(a.rotation.axis || [0, 0, 1], a.rotation.angle ?? 0); if (!a.position && !a.rotation) fail('Give a position [x, y, z] and/or a rotation {axis, angle}');
      const n0 = D.undoStack.length; D.pushUndo('Move Component'); c.T = T; labelSince(D, n0); await rebuild(); const now = D.comp(c.uid).T;
      const held = Math.hypot(...now.p.map((x, i) => x - T.p[i])) > 1e-6; return { component: D.label(c), position: now.p.map(r3), rotation_quat: now.q.map(r3), ...(held ? { note: 'Its mates held it where they allow, so it is not exactly where asked.' } : {}) };
    },
    async set_appearance(a) {
      idle(); const D = doc(); const toDefault = a.color === null || String(a.color).trim().toLowerCase() === 'default'; /* an empty text is refused, not taken for Default: an empty field sent by mistake must not quietly take a colour away */
      if (a.color === undefined || (typeof a.color === 'string' && !a.color.trim())) fail('color is missing or empty: give a colour code ("#c04040", "#c44" or "192, 64, 64"), or null (or "default") to go back to the default colour');
      const c = toDefault ? null : parseColour(a.color); if (c == null && !toDefault) fail('color must be a colour code: "#rrggbb" (e.g. "#c04040"), "#rgb" or "r, g, b" (0-255), or null (or "default") for the default');
      const n0 = D.undoStack.length;
      if (!D.isAssembly) { if (a.components?.length) fail(`${D.name} is a part: leave components out`); D.pushUndo('Appearance'); D.color = c; labelSince(D, n0); await rebuild(); return { document: D.name, color: c }; }
      if (!Array.isArray(a.components) || !a.components.length) fail('Name the components to colour in "components" (get_model lists them)'); const list = a.components.map((x) => compOf(x, D));
      D.pushUndo('Appearance'); for (const k of list) k.color = c; labelSince(D, n0); await rebuild(); return { components: list.map((k) => D.label(k)), color: c };
    },
    async set_component(a) { idle(); const D = asm(); const c = compOf(a.component, D); const n0 = D.undoStack.length; D.pushUndo('Component'); if (a.fixed != null) c.fixed = !!a.fixed; if (a.hidden != null) c.hidden = !!a.hidden; labelSince(D, n0); await rebuild(); return { component: D.label(c), fixed: !!c.fixed, hidden: !!c.hidden }; },
    async interference(a) {
      const D = asm(); const ids = (a.components || []).map((x) => compOf(x, D).uid); const list = app.asm?.detectInterference ? await app.asm.detectInterference(ids) : [];
      return { interferences: list.map((x, i) => ({ name: `Interference${i + 1}`, between: x.names, volume_mm3: r3(x.volume) })) };
    },

    // ===== export and CAM =====
    async export(a) {
      const D = doc(); const fmt = String(a.format || '').toLowerCase(); if (!['step', 'stl'].includes(fmt)) fail('format must be step or stl');
      const { buildFile, SAVE_TYPES } = await import('../io/files.js'); const type = SAVE_TYPES.find((t) => t.id === fmt);
      let blob; try { blob = await buildFile(app, type, D.name); } catch (e) { fail(e.message); }
      const name = `${D.name}${type.exts[0]}`;
      if (fmt === 'step') return { name, mime: type.mime, text: await blob.text(), ...(blob.note ? { note: blob.note } : {}) };
      const b = new Uint8Array(await blob.arrayBuffer()); let s = ''; for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000));
      return { name, mime: type.mime, base64: btoa(s), bytes: b.length };
    },
    async cam_status() {
      camUI(); await camReady(); const { C, data } = camUI(); C.update();
      const st = C.stock; return { stock: data.stock ? { ...data.stock, ...(st?.box ? { size: fmtBox(st.box), part_size: fmtBox(st.part), top_above_part: +(st.top - st.partTop).toFixed(3) } : {}), ...(st?.problem ? { problem: st.problem } : {}) } : null, tools: data.tools.map((t) => ({ ...t, flutes: t.flutes || 2, ...(C.suggestFor(t) ? { suggested: C.suggestFor(t) } : {}) })), setup: { ...C.machine(), ...data.job, ...data.post }, operations: (C.ordered || data.ops).map((o) => ({ name: o.name, type: o.type, tool: data.tools.find((t) => t.id === o.tool)?.name, depth: o.depth, start: o.start, refs: o.refs, ...(o.result?.error ? { error: o.result.error } : { moves: o.result?.moves?.length || 0 }) })) };
    },
    async cam_add_operation(a) {
      idle(); const { D, C, data } = camUI(); const type = String(a.type || '').toLowerCase(); if (!CAM_TYPES.includes(type)) fail(`type must be ${CAM_TYPES.join(', ')}`);
      if (!data.stock && !data.ops.length) fail('Set the stock first with cam_set_stock (block or sheet, material, work zero)');
      if (type === 'face') a = { ...a, refs: [], depth: a.depth ?? 1 }; else if (!Array.isArray(a.refs) || !a.refs.length) fail('refs: give the shapes to machine (sketch entities {sketch, entity}, sketch points {sketch, point}, or face/edge refs from get_geometry)');
      const refs = (a.refs || []).map((r) => { const x = normRef(r, D); if (!x?.t) fail('Each ref must be {sketch, entity}, {sketch, point} or a face/edge ref'); return (x.t === 'face' || x.t === 'edge') && !x.up && C.prepareRef && app.vp ? C.prepareRef(x, type) || x : x; });
      const tool = a.tool != null ? data.tools.find((t) => t.name.toLowerCase() === String(a.tool).toLowerCase() || t.id === a.tool) : data.tools[0]; if (!tool) fail(`There is no tool "${a.tool}". cam_status lists the tools; cam_set_tool adds one.`);
      const depth = num(a.depth, 'depth'); if (depth <= 0) fail('depth must be above 0');
      const T = { face: 'Facing', part: 'Part', hole: 'Hole', pocket: 'Pocket', engrave: 'Engraving', drill: 'Drill' }[type];
      const op = { type, name: a.name ? String(a.name) : `${T} ${data.ops.filter((o) => o.type === type).length + 1}`, refs, tool: tool.id, depth, start: a.start ?? 0, allow: a.allow ?? 0, tabsOn: !!a.tabs, tabCount: a.tabs?.count ?? 4, tabW: a.tabs?.width ?? 5, tabH: a.tabs?.height ?? 1, strategy: a.strategy ?? 'Linear', stepover: a.stepover ?? 75, side: a.side ?? 'Centered' };
      if (data.ops.some((o) => o.name === op.name)) fail(`There is already an operation named ${op.name}`);
      await camReady(op); idle(); if (camUI().data !== data || data.ops.some((o) => o.name === op.name)) fail('The document changed while the toolpath was computed. Nothing was changed: try again.'); /* computed in the background (plan 5.4.1); the update below finds it ready */
      const keep = data.ops; data.ops = [...keep, op]; try { C.update(); } finally { data.ops = keep; } const err = op.result?.error; delete op.result; C.dirty = true; if (err) { C.update(); fail(`${op.name} cannot be made: ${err}. Nothing was changed.`); }
      const n0 = D.undoStack.length; D.pushUndo(T); data.ops.push(op); data.nextOp++; labelSince(D, n0); C.dirty = true; app.tree?.render(); app.ribbon?.render(); app.autosave?.(); app.redraw?.();
      return { operation: op.name, type, tool: tool.name, depth };
    },
    cam_set_stock(a) {
      idle(); const { D, C, data } = camUI(); const s = { ...DEFAULT_STOCK, ...(data.stock || {}) };
      if (!data.stock && a.up == null) { const pts = []; for (const b of app.ctx?.bodies || []) if (!b.hidden && b.geom?.attributes?.position) { const P = b.geom.attributes.position.array; for (let i = 0; i < P.length; i += 9) pts.push(P[i], P[i + 1], P[i + 2]); } if (pts.length) s.up = thinnestUp(pts); } // as the panel: the part's thinnest direction is up
      const map = { type: 'type', material: 'material', up: 'up', size: 'size', offset_px: 'xp', offset_nx: 'xn', offset_py: 'yp', offset_ny: 'yn', top: 'top', bottom: 'bottom', length_x: 'lx', width_y: 'ly', height_z: 'lz', sheet_thickness: 'sheetT', zero: 'zero', level: 'level', face: 'face' };
      for (const [k, f] of Object.entries(map)) if (a[k] != null) s[f] = typeof DEFAULT_STOCK[f] === 'number' ? num(a[k], k) : a[k];
      const cap = (x) => String(x).charAt(0).toUpperCase() + String(x).slice(1).toLowerCase(); s.type = cap(s.type); s.level = cap(s.level); if (a.size != null) s.size = String(a.size).toLowerCase().startsWith('fix') ? 'Fixed size' : 'Offsets around the part';
      if (!['Block', 'Sheet'].includes(s.type)) fail('type must be block or sheet'); if (!UP_DIRECTIONS[s.up]) fail(`up must be one of ${Object.keys(UP_DIRECTIONS).join(', ')}`); if (!MATERIALS[s.material]) fail(`material must be one of ${Object.keys(MATERIALS).join(', ')}`);
      if (!ZERO_POINTS[s.zero] && s.zero !== 'Part origin') fail(`zero must be one of ${[...Object.keys(ZERO_POINTS), 'Part origin'].join(', ')}`); if (!['Top', 'Bottom'].includes(s.level)) fail('level must be top or bottom');
      const g = C.stockGeo(s); if (!g.box || g.problem) fail(`The stock cannot be set: ${g.problem}. Nothing was changed.`);
      const n0 = D.undoStack.length; D.pushUndo('Stock'); data.stock = s; const wantFace = s.type === 'Block' && s.face && g.top - g.partTop > 1e-6; const has = data.ops.some((o) => o.type === 'face');
      if (wantFace && !has) { data.ops.unshift({ type: 'face', name: 'Facing 1', refs: [], tool: data.tools[0].id, depth: 0, start: 0, allow: 0, strategy: 'Linear', stepover: 75 }); data.nextOp++; } if (!wantFace && has) data.ops = data.ops.filter((o) => o.type !== 'face');
      labelSince(D, n0); C.dirty = true; C.update(true); app.tree?.render(); app.ribbon?.render(); app.autosave?.(); app.redraw?.();
      return { stock: s.type, material: s.material, up: s.up, size: fmtBox(g.box), part_size: fmtBox(g.part), work_zero: `${s.zero}, ${s.level.toLowerCase()}`, facing: wantFace };
    },
    cam_delete_operation(a) { idle(); const { D, C, data } = camUI(); const op = data.ops.find((o) => o.name.toLowerCase() === String(a.name).toLowerCase()); if (!op) fail(`There is no operation "${a.name}"`); const n0 = D.undoStack.length; D.pushUndo('Delete Operation'); data.ops = data.ops.filter((o) => o !== op); labelSince(D, n0); C.dirty = true; app.tree?.render(); app.ribbon?.render(); app.autosave?.(); app.redraw?.(); return { deleted: op.name }; },
    cam_set_tool(a) {
      idle(); const { D, C, data } = camUI(); const name = String(a.name || '').trim(); if (!name) fail('Give the tool a name'); let t = data.tools.find((x) => x.name.toLowerCase() === name.toLowerCase()); const n0 = D.undoStack.length; D.pushUndo('Tool List');
      if (!t) { t = { ...data.tools[0], id: Math.max(...data.tools.map((x) => x.id)) + 1, name }; data.tools.push(t); }
      const back = (m) => { D.undo(); D.redoStack.pop(); fail(m); };
      for (const [k, key] of [['machine_max_rpm', 'maxRpm'], ['machine_min_rpm', 'minRpm'], ['machine_max_feed', 'maxFeed']]) if (a[k] != null) { const v = num(a[k], k); if (v < 0) back(`${k} must be 0 (no limit) or more`); data.job[key] = v; }
      { const m = C.machine(); if (m.minRpm > 0 && m.maxRpm > 0 && m.minRpm > m.maxRpm) back(`The lowest spindle speed (${m.minRpm} rpm) is above the top speed (${m.maxRpm} rpm)`); }
      if (a.flutes != null) { const v = num(a.flutes, 'flutes'); if (!(v >= 1 && v <= 12) || Math.round(v) !== v) back('flutes must be a whole number from 1 to 12'); t.flutes = v; }
      if (a.diameter != null) { const v = num(a.diameter, 'diameter'); if (v <= 0) back('diameter must be above 0'); t.d = v; }
      let suggested = null; if (a.suggest) { suggested = C.suggestFor(t); if (!suggested) back(data.stock ? `There is no cutting data for ${data.stock.material}: give the values` : 'Set the stock material first with cam_set_stock'); Object.assign(t, { s: suggested.s, fxy: suggested.fxy, fz: suggested.fz, zPass: suggested.zPass, ramp: suggested.ramp }); }
      for (const [k, key] of [['depth_per_pass', 'zPass'], ['ramp_angle', 'ramp'], ['feed_xy', 'fxy'], ['feed_z', 'fz'], ['spindle_rpm', 's']]) if (a[k] != null) { const v = num(a[k], k); if (v <= 0 && k !== 'spindle_rpm') back(`${k} must be above 0`); t[key] = v; } // given values win over the suggestion
      labelSince(D, n0); C.dirty = true; app.autosave?.(); app.redraw?.(); const outside = limitProblems([t], C.machine()); return { tool: { ...t, flutes: t.flutes || 2 }, ...(suggested ? { suggested_for: data.stock.material, suggested } : {}), machine: C.machine(), ...(outside.length ? { outside_machine_limits: outside } : {}) };
    },
    async cam_gcode() {
      camUI(); await camReady(); const { D, C } = camUI(); C.update(); const errs = C.errors(); if (errs.length) fail(`These operations have errors, so no program was made: ${errs.join('; ')}`); if (!C.data.ops.length) fail('There are no CAM operations. cam_add_operation adds one.');
      const text = C.program(); const warn = C.limitWarnings(); return { ...(warn.length ? { warnings: warn } : {}), name: `${D.name || 'Part'}.${(C.data.post.extension || 'nc').replace(/^\./, '')}`, gcode: text, lines: text.split('\n').length, note: '2DCAD has not saved this program or sent it anywhere. Show it to the person; they check it in the air before cutting.' };
    },
    async save_document() {
      idle(); const D = doc(); const { dialog } = await import('../ui/widgets.js');
      let expired = false; const late = new Promise((res) => setTimeout(() => { expired = true; res(); }, SAVE_WAIT_MS)); /* before the agent's own wait (15 minutes) runs out: an Allow then would answer nobody */
      const ok = await dialog({ closeWhen: late, title: 'Agent wants to save', icon: 'warning', body: `<div>An agent connected to 2DCAD asks to save <b>${String(D.name).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]))}</b>.</div><div style="margin-top:6px">${D.fileName || D.serverFile || D.fileHandle ? 'It will be written to its own file.' : 'It has never been saved, so the Save As window will open.'}</div>`, buttons: [{ label: 'Allow', value: true }, { label: 'Don\'t Allow', value: false, def: true }] }); /* Enter (typed for something else) never allows it */
      if (expired) return { saved: false, note: 'Nobody answered the Allow window within 14 minutes, so it was closed. Ask the person, then call save_document again.' };
      if (!ok) return { saved: false, note: 'The person did not allow it.' };
      const { saveDoc } = await import('../io/files.js'); await saveDoc(app); return { saved: true, document: D.name, unsaved_changes: !!app.docs?.modified?.(D) };
    },
  };
  return {
    names: Object.keys(H),
    /** Runs one call. Returns its result, or throws AgentError (the caller's mistake) or another Error (a fault in the app). */
    async call(name, args = {}) { const h = Object.prototype.hasOwnProperty.call(H, name) ? H[name] : null; if (!h) fail(`Unknown call "${name}"`); if (args == null || typeof args !== 'object' || Array.isArray(args)) fail('The arguments must be an object'); if (app.doc?.isAssembly && name !== 'list_documents') await app.built?.(); /* an assembly still opening: its parts come from the worker; asked before that, the page built them itself (iPad: frozen 24 s) */ else if (app.ctx?._placeholder && name !== 'list_documents') await firstBuild(); const r = await h(args);
      if (r && typeof r === 'object' && 'volume_mm3' in r && r.volume_note && name !== 'move_feature') { const ctx = app.ctx; if (await closely(ctx, name === 'get_model' ? READ_MS : EDIT_MS)) { const st = bodyStats(ctx); r.volume_mm3 = st.volume_mm3; if (st.volume_note) r.volume_note = st.volume_note; else delete r.volume_note; } }
      return r; },
  };
}
/** Calls that change something (the rest only read). */
/** Same settings, whatever the order of their keys (an edit that gives a feature the values it already has changes nothing). */
function sameValue(x, y) {
  if (x === y) return true; if (typeof x !== 'object' || typeof y !== 'object' || !x || !y || Array.isArray(x) !== Array.isArray(y)) return false;
  const kx = Object.keys(x).filter((k) => x[k] !== undefined), ky = Object.keys(y).filter((k) => y[k] !== undefined);
  return kx.length === ky.length && kx.every((k) => sameValue(x[k], y[k]));
}
export const WRITES = new Set(['new_part', 'new_assembly', 'copy_document', 'move_feature', 'switch_document', 'add_sketch', 'edit_sketch', 'set_dimension', 'add_feature', 'edit_feature', 'delete_feature', 'suppress_feature', 'set_parameter', 'undo', 'redo', 'rebuild', 'insert_component', 'add_mate', 'edit_mate', 'delete_mate', 'delete_component', 'move_component', 'set_component', 'set_appearance', 'cam_add_operation', 'cam_delete_operation', 'cam_set_tool', 'save_document', 'set_view']);
export { STD_PLANE_NAMES };
