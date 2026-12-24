// Named parameters of a part: width = 40, height = width / 2. A sketch dimension or any feature value can follow one by
// holding a formula instead of only a number, and takes its new value on the next rebuild.
//   doc.params      [{ name, expr }]
//   f.p.exprs       { d1: 'width*2' }   a feature value that follows a formula
//   dim.expr        'width'             a sketch dimension that follows a formula
import { evalExpr } from '../util/math.js';

/** Words a formula already understands, so they cannot be parameter names. */
const RESERVED = new Set(['pi', 'sqrt', 'sin', 'cos', 'tan', 'abs', 'mm', 'cm', 'm', 'in', 'ft', 'um', 'deg', 'rad', 'e']);
const TOKEN = /[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)?/g; // Part.name reaches a part's parameter from an assembly
/** Runs fn on each word of a formula, leaving the unit in 10mm and the exponent in 2e5 alone. */
const words = (s, fn) => String(s).replace(TOKEN, (w, at, all) => { const before = all[at - 1]; return before && /[\d.]/.test(before) ? w : fn(w); });
const clean = (s) => String(s).trim().replace(/^=/, '').replace(/"([A-Za-z_][A-Za-z0-9_]*)"/g, '$1').trim(); // "width" as SOLIDWORKS writes it

/** Why a name cannot be used, or null if it can. taken: the other names. */
export function nameProblem(name, taken = []) {
  if (!name) return 'Give it a name';
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) return 'Use letters, digits and _ , starting with a letter';
  if (RESERVED.has(name.toLowerCase())) return 'That word is used in formulas';
  if (taken.some((t) => t.toLowerCase() === name.toLowerCase())) return 'That name is already used';
  return null;
}

/** Every value in a list of { key, expr, scope }, keys in lower case. A word in a formula means, in order: the same scope's name, the plain name, then a full Part.name. values: key to number. errors: key to message. */
export function resolveTree(entries = []) {
  const byKey = new Map(entries.map((p) => [p.key, p])); const values = new Map(), errors = new Map(), busy = new Set();
  const visit = (key) => {
    if (values.has(key)) return values.get(key); if (errors.has(key)) return NaN;
    if (busy.has(key)) { errors.set(key, 'It depends on itself'); return NaN; }
    busy.add(key); let missing = null, broken = false; const me = byKey.get(key);
    const text = words(clean(me.expr), (w) => { const k = w.toLowerCase(); const hit = me.scope && byKey.has(`${me.scope}.${k}`) ? `${me.scope}.${k}` : byKey.has(k) ? k : null; if (hit) { const v = visit(hit); if (!isFinite(v)) broken = true; return `(${v})`; } if (!RESERVED.has(k)) missing = w; return w; });
    busy.delete(key); if (errors.has(key)) return NaN;
    if (missing) { errors.set(key, `Unknown name: ${missing}`); return NaN; }
    if (broken) { errors.set(key, 'It uses a parameter with a problem'); return NaN; }
    const v = evalExpr(text, 'mm'); if (!isFinite(v)) { errors.set(key, text.trim() ? 'Not a value or formula' : 'Give it a value'); return NaN; }
    values.set(key, v); return v;
  };
  for (const k of byKey.keys()) visit(k);
  return { values, errors };
}
/** One flat list, as in a part. */
export const resolveParams = (params = []) => resolveTree(params.map((p) => ({ key: p.name.toLowerCase(), expr: p.expr, scope: null })));

/** A value from typed text. expr is the formula to keep when it uses a parameter, otherwise null. */
export function evalWith(text, unit, params = []) {
  const t = clean(text); const { values } = resolveParams(params); let used = false;
  const s = words(t, (w) => { const k = w.toLowerCase(); if (values.has(k)) { used = true; return `(${values.get(k)})`; } return w; });
  return { v: evalExpr(s, unit), expr: used ? t : null };
}

/** Each stored formula in the document: visit(expr, set), where set(null) removes the link. */
function eachBinding(doc, visit, skip = null) {
  for (const f of doc.features || []) {
    if (f === skip) continue;
    const ex = f.p?.exprs; if (ex) for (const k of Object.keys(ex)) visit(ex[k], (e) => { if (e == null) delete ex[k]; else ex[k] = e; });
    const dims = f.p?.data?.dims; if (Array.isArray(dims)) for (const d of dims) if (d.expr) visit(d.expr, (e) => { if (e == null) delete d.expr; else d.expr = e; });
  }
}
/** The same changes for a plain { field: formula } map, such as a mate's. */
export function rewriteExprMap(map, renames, removed) { const to = new Map(renames.map(([a, b]) => [a.toLowerCase(), b])); for (const k of Object.keys(map)) { if (removed.some((n) => usesName(map[k], n))) delete map[k]; else map[k] = words(map[k], (w) => to.get(w.toLowerCase()) ?? w); } }
export function sketchBindings(sk, visit) { for (const d of sk.dims) if (d.expr) visit(d.expr, (e) => { if (e == null) delete d.expr; else d.expr = e; }); }

export const usesName = (expr, name) => { let hit = false; words(expr, (w) => { if (w.toLowerCase() === name.toLowerCase()) hit = true; return w; }); return hit; };
export const renameIn = (expr, from, to) => words(expr, (w) => (w.toLowerCase() === from.toLowerCase() ? to : w));

/** How many dimensions and values follow a parameter. */
export function countUses(doc, name, liveSketch, liveFeature) {
  let n = 0; const see = (e) => { if (usesName(e, name)) n++; }; eachBinding(doc, see, liveFeature); if (liveSketch) sketchBindings(liveSketch, see); return n; /* the sketch being edited counts once, from its live copy */
}
/** Applies renames ([from, to]) and unlinks whatever uses a removed name, keeping its current number. */
export function rewriteBindings(doc, renames, removed, liveSketch) {
  const map = new Map(renames.map(([a, b]) => [a.toLowerCase(), b])); // one pass, so swapping two names cannot mix them up
  const fix = (e, set) => { if (removed.some((n) => usesName(e, n))) { set(null); return; } set(words(e, (w) => map.get(w.toLowerCase()) ?? w)); };
  eachBinding(doc, fix); if (liveSketch) sketchBindings(liveSketch, fix);
}

/** Puts every formula's current value into the document. Returns messages for values that could not be used. */
export function applyParams(doc) {
  const params = doc.params || []; const problems = [];
  const fz = doc.freeze || 0; /* frozen features keep the values they were frozen with (plan 4.3) */
  for (const [i, f] of (doc.features || []).entries()) { if (i < fz) continue;
    const ex = f.p?.exprs; if (ex) for (const k of Object.keys(ex)) { const { v } = evalWith(ex[k], 'mm', params); if (isFinite(v)) f.p[k] = v; else problems.push(`${f.name}: ${ex[k]}`); }
    const dims = f.p?.data?.dims; if (Array.isArray(dims)) for (const d of dims) if (d.expr && !d.driven) { const { v } = evalWith(d.expr, 'mm', params); if (isFinite(v) && v > 0) d.value = v; else problems.push(`${f.name}: ${d.expr}`); }
  }
  return problems;
}

// The number boxes and the Modify box reach the open document's parameters through this.
let source = () => [], opener = () => {};
export const setParamSource = (fn) => { source = fn; };
export const setParamOpener = (fn) => { opener = fn; };
export const paramList = () => source() || [];
export const openParamWindow = () => opener();
export const evalField = (text, unit) => evalWith(text, unit, paramList());
