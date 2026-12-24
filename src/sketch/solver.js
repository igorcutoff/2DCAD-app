// Damped least-squares (Levenberg–Marquardt) geometric constraint solver with
// rank / null-space analysis for degree-of-freedom reporting.
//
// A constraint is { deps: number[] (parameter indices), f: (P) => number[] residuals }.

function residuals(P, cons) {
  const out = [];
  for (const c of cons) { const r = c.f(P); for (let k = 0; k < r.length; k++) out.push(r[k] * (c.w || 1)); }
  return out;
}

function jacobian(P, cons, map, nFree) {
  const rows = [];
  for (const c of cons) {
    const r0 = c.f(P); const w = c.w || 1;
    const block = r0.map(() => new Float64Array(nFree));
    for (const i of new Set(c.deps)) { // a parameter listed twice must not count twice
      const j = map[i]; if (j < 0) continue;
      const old = P[i]; const h = 1e-7 * Math.max(1, Math.abs(old));
      P[i] = old + h; const rp = c.f(P); P[i] = old - h; const rm = c.f(P); P[i] = old;
      for (let k = 0; k < r0.length; k++) block[k][j] += ((rp[k] - rm[k]) / (2 * h)) * w;
    }
    // numeric derivatives carry noise; where a parameter truly has no effect the damping is tiny too, so that noise became a big jump (a point sliding far along a line when only its distance from it changed)
    for (const b of block) { for (let j = 0; j < nFree; j++) if (Math.abs(b[j]) < 1e-6) b[j] = 0; rows.push(b); }
  }
  return rows;
}

function solveLinear(A, b) { // Gaussian elimination with partial pivoting, A is n x n (array of Float64Array)
  const n = b.length;
  for (let i = 0; i < n; i++) {
    let piv = i, best = Math.abs(A[i][i]);
    for (let r = i + 1; r < n; r++) { const v = Math.abs(A[r][i]); if (v > best) { best = v; piv = r; } }
    if (best < 1e-18) { A[i][i] = 1e-18; continue; }
    if (piv !== i) { [A[i], A[piv]] = [A[piv], A[i]]; [b[i], b[piv]] = [b[piv], b[i]]; }
    const Ai = A[i], d = Ai[i];
    for (let r = i + 1; r < n; r++) {
      const f = A[r][i] / d; if (f === 0) continue; const Ar = A[r];
      for (let c = i; c < n; c++) Ar[c] -= f * Ai[c];
      b[r] -= f * b[i];
    }
  }
  const x = new Float64Array(n);
  for (let i = n - 1; i >= 0; i--) { let s = b[i]; for (let c = i + 1; c < n; c++) s -= A[i][c] * x[c]; x[i] = s / A[i][i]; }
  return x;
}

function freeMap(P, fixed, cons) {
  const map = new Int32Array(P.length).fill(-1); const free = [];
  for (const c of cons) for (const i of c.deps) if (!fixed.has(i) && map[i] < 0) { map[i] = free.length; free.push(i); }
  return { map, free };
}

const cost = (r) => r.reduce((s, v) => s + v * v, 0);

function lm(P, fixed, cons, maxIter, tol, finish = false) {
  const { map, free } = freeMap(P, fixed, cons); const n = free.length;
  let r = residuals(P, cons); let E = cost(r);
  if (n === 0) return { ok: E < tol, cost: E, iters: 0 };
  let big = 1; for (const i of free) big = Math.max(big, Math.abs(P[i])); const exact = Math.max(1e-26, r.length * (4 * Number.EPSILON * big) ** 2); /* what rounding alone leaves: no step can do better, and on an outline of thousands of arcs each step took seconds */
  let lambda = 1e-3; let it = 0;
  let polish = 0; /* once it is within tolerance, a few more steps take it the rest of the way (each step squares the error): points then sit exactly where the relations put them, not a millionth of a millimetre off, so faces drawn flush are flush */
  for (; it < maxIter && E > exact && (E > tol * 0.01 || (finish && polish++ < 6)); it++) {
    if (polish === 1) lambda = 1e-10; /* the last steps go almost undamped: a point a ten-millionth of a millimetre off makes only a tiny residual, and damping would leave it there */
    const J = jacobian(P, cons, map, n);
    const A = Array.from({ length: n }, () => new Float64Array(n)); const g = new Float64Array(n);
    for (let k = 0; k < J.length; k++) {
      const row = J[k], rk = r[k];
      for (let i = 0; i < n; i++) { const ri = row[i]; if (ri === 0) continue; g[i] += ri * rk; const Ai = A[i]; for (let j = i; j < n; j++) Ai[j] += ri * row[j]; }
    }
    for (let i = 0; i < n; i++) for (let j = 0; j < i; j++) A[i][j] = A[j][i];
    let maxD = 0; for (let i = 0; i < n; i++) maxD = Math.max(maxD, A[i][i]); const floor = Math.min(1, maxD);
    let improved = false;
    for (let tries = 0; tries < 12; tries++) {
      const M = A.map((row, i) => { const c = Float64Array.from(row); c[i] += lambda * (row[i] + floor); return c; }); /* the floor keeps the system well conditioned, so a parameter with almost no effect stays put; it is capped by the largest entry so that weak drag targets still pull at full speed */
      const dx = solveLinear(M, Array.from(g, (v) => -v));
      const old = free.map((i) => P[i]);
      for (let i = 0; i < n; i++) P[free[i]] += dx[i];
      const r2 = residuals(P, cons); const E2 = cost(r2);
      if (isFinite(E2) && E2 < E) { r = r2; E = E2; lambda = Math.max(1e-12, lambda / 4); improved = true; break; }
      for (let i = 0; i < n; i++) P[free[i]] = old[i];
      lambda *= 6;
    }
    if (!improved) break;
  }
  return { ok: E < tol, cost: E, iters: it };
}

/**
 * Solve constraints in-place. soft: extra low-priority constraints (e.g. mouse drag targets).
 * Strategy: (1) solve hard+soft together so the drag moves geometry, (2) re-solve hard only from
 * that start point so hard constraints are satisfied exactly with minimal additional motion.
 */
function solveDense(P, fixed, cons, soft = [], opts = {}) {
  const tol = opts.tol ?? 1e-10; const maxIter = opts.maxIter ?? 60;
  const backup = P.slice();
  if (soft.length) lm(P, fixed, cons.concat(soft.map((s) => ({ ...s, w: s.w ?? 0.02 }))), maxIter, tol);
  const res = lm(P, fixed, cons, maxIter, tol, !soft.length);
  if (!res.ok && soft.length) { // drag target unreachable: revert and solve hard only from original
    for (let i = 0; i < P.length; i++) P[i] = backup[i];
    const r2 = lm(P, fixed, cons, maxIter, tol);
    return { ...r2, dragFailed: true };
  }
  return res;
}

/**
 * Rank analysis of the constraint Jacobian.
 * Returns { rank, rows, determined:Set<paramIndex>, free:[paramIndex], redundant:boolean }
 */
function analyzeDense(P, fixed, cons, extraParams = []) {
  const { map, free } = freeMap(P, fixed, cons);
  for (const i of extraParams) if (!fixed.has(i) && map[i] < 0) { map[i] = free.length; free.push(i); }
  const n = free.length; const J = jacobian(P, cons, map, n);
  const m = J.length; const R = J.map((r) => Float64Array.from(r));
  // row-normalize to make tolerances scale independent
  for (const row of R) { let mx = 0; for (const v of row) mx = Math.max(mx, Math.abs(v)); if (mx > 0) for (let i = 0; i < n; i++) row[i] /= mx; }
  const pivCols = []; let rank = 0;
  for (let col = 0; col < n && rank < m; col++) {
    let piv = -1, best = 1e-6; // numeric derivatives carry noise around 1e-8; below this a pivot is noise, not a real constraint
    for (let r = rank; r < m; r++) { const v = Math.abs(R[r][col]); if (v > best) { best = v; piv = r; } }
    if (piv < 0) continue;
    [R[rank], R[piv]] = [R[piv], R[rank]];
    const pr = R[rank]; const d = pr[col]; for (let c = 0; c < n; c++) pr[c] /= d;
    for (let r = 0; r < m; r++) { if (r === rank) continue; const f = R[r][col]; if (Math.abs(f) < 1e-15) continue; const rr = R[r]; for (let c = 0; c < n; c++) rr[c] -= f * pr[c]; }
    pivCols.push(col); rank++;
  }
  const isPiv = new Uint8Array(n); pivCols.forEach((c) => (isPiv[c] = 1));
  const determined = new Set();
  for (let r = 0; r < rank; r++) {
    const pc = pivCols[r]; let ok = true;
    for (let c = 0; c < n; c++) if (!isPiv[c] && Math.abs(R[r][c]) > 1e-6) { ok = false; break; }
    if (ok) determined.add(free[pc]);
  }
  return { rank, rows: m, n, determined, free, redundant: rank < m };
}

/** True when the extra constraint rows add no new rank to the existing system. */
export function isRedundant(P, fixed, cons, extra) {
  const all = cons.concat(extra); const comps = components(fixed, all); const ex = new Set(extra);
  for (const c of comps) { if (!c.cons.some((k) => ex.has(k))) continue; const base = c.cons.filter((k) => !ex.has(k)); const a = analyzeDense(P, fixed, base, [...c.params]); const b = analyzeDense(P, fixed, c.cons, [...c.params]); if (b.rank > a.rank) return false; }
  return true;
}

/** Split constraints into independent clusters that share no free parameters. */
export function components(fixed, cons) {
  const parent = new Map(); const find = (x) => { let r = x; while (parent.get(r) !== r) r = parent.get(r); let y = x; while (parent.get(y) !== r) { const n = parent.get(y); parent.set(y, r); y = n; } return r; };
  const add = (x) => { if (!parent.has(x)) parent.set(x, x); };
  for (const c of cons) { let first = null; for (const i of c.deps) { if (fixed.has(i)) continue; add(i); if (first == null) first = i; else { const a = find(first), b = find(i); if (a !== b) parent.set(a, b); } } }
  const groups = new Map(); const none = { cons: [], params: new Set() };
  for (const c of cons) { const fd = c.deps.find((i) => !fixed.has(i)); if (fd == null) { none.cons.push(c); continue; } const r = find(fd); if (!groups.has(r)) groups.set(r, { cons: [], params: new Set() }); groups.get(r).cons.push(c); }
  for (const [x] of parent) { const r = find(x); if (groups.has(r)) groups.get(r).params.add(x); }
  const out = [...groups.values()]; if (none.cons.length) out.push(none); return out;
}
export function solve(P, fixed, cons, soft = [], opts = {}) {
  const comps = components(fixed, cons.concat(soft)); const softSet = new Set(soft); let ok = true, cost = 0, dragFailed = false;
  for (const c of comps) { const hard = c.cons.filter((k) => !softSet.has(k)), sf = c.cons.filter((k) => softSet.has(k)); const r = solveDense(P, fixed, hard, sf, opts); ok = ok && r.ok; cost += r.cost; if (r.dragFailed) dragFailed = true; }
  return { ok, cost, dragFailed };
}
export function analyze(P, fixed, cons, extraParams = []) {
  const comps = components(fixed, cons); const determined = new Set(); const free = []; let rank = 0, rows = 0, n = 0; const seen = new Set();
  for (const c of comps) { const a = analyzeDense(P, fixed, c.cons, [...c.params]); a.determined.forEach((i) => determined.add(i)); a.free.forEach((i) => { free.push(i); seen.add(i); }); rank += a.rank; rows += a.rows; n += a.n; }
  for (const i of extraParams) if (!fixed.has(i) && !seen.has(i)) { free.push(i); seen.add(i); n++; }
  return { rank, rows, n, determined, free, redundant: rank < rows };
}
