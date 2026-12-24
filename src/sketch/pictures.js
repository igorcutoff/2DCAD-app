// Sketch pictures: a photo or drawing placed on a sketch plane to trace over (SOLIDWORKS: Sketch Picture).
// The picture data (a data URL) is kept once per part, in PartDoc.pictures, by id; a sketch keeps only where each picture
// sits: { id, pic, o, u, v, clear } in sketch mm, o = its bottom-left corner, u = its bottom edge, v = its left edge
// (u and v need not be square to each other: a 3-point match may stretch it), clear = transparency 0..1.
// So Undo steps and the sketch's own history stay small, however big the photo.

const store = new Map(); /* picture id -> { src, w, h, name } */
const images = new Map(); /* picture id -> HTMLImageElement */
let redraw = null;
export const setPictureRedraw = (f) => { redraw = f; };
export function registerPictures(obj) { for (const [id, p] of Object.entries(obj || {})) if (p?.src) store.set(id, p); }
export const pictureData = (id) => store.get(id) || null;
export const newPictureId = () => 'pic' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);

/** The picture as an image ready to draw, or null while it loads (a redraw follows when it has). */
export function pictureImage(id) {
  const d = store.get(id); if (!d || typeof Image === 'undefined') return null;
  let im = images.get(id); if (im && im._src === d.src) return im.complete && im.naturalWidth ? im : null;
  im = new Image(); im._src = d.src; im.onload = () => redraw?.(); im.src = d.src; images.set(id, im); return null;
}

/** A picked image file as picture data, no wider or taller than 2400 px (a phone photo is 4000+ px and many MB: the part file carries it). */
export async function readPictureFile(file, max = 2400) {
  const url = URL.createObjectURL(file);
  try {
    const im = await new Promise((ok, bad) => { const i = new Image(); i.onload = () => ok(i); i.onerror = () => bad(new Error('This file could not be read as a picture.')); i.src = url; });
    const k = Math.min(1, max / Math.max(im.naturalWidth, im.naturalHeight)); const w = Math.max(1, Math.round(im.naturalWidth * k)), h = Math.max(1, Math.round(im.naturalHeight * k));
    const c = document.createElement('canvas'); c.width = w; c.height = h; const g = c.getContext('2d');
    const png = /png|gif|webp|svg/i.test(file.type) && file.size < 3e6; /* drawings with clear parts stay PNG; photos go to JPEG */
    if (!png) { g.fillStyle = '#fff'; g.fillRect(0, 0, w, h); }
    g.drawImage(im, 0, 0, w, h);
    return { src: png ? c.toDataURL('image/png') : c.toDataURL('image/jpeg', 0.88), w, h, name: file.name || 'Picture' };
  } finally { URL.revokeObjectURL(url); }
}

// ---------- geometry (sketch mm) ----------
const add = (a, b) => [a[0] + b[0], a[1] + b[1]], sub = (a, b) => [a[0] - b[0], a[1] - b[1]], mul = (a, k) => [a[0] * k, a[1] * k];
export const picCenter = (P) => add(P.o, mul(add(P.u, P.v), 0.5));
export const picCorners = (P) => [P.o, add(P.o, P.u), add(add(P.o, P.u), P.v), add(P.o, P.v)];
/** Sketch point -> place on the picture as [s, t], 0..1 across and up; null if u and v are parallel. */
export function picLocal(P, q) { const d = sub(q, P.o); const det = P.u[0] * P.v[1] - P.u[1] * P.v[0]; if (Math.abs(det) < 1e-12) return null; return [(d[0] * P.v[1] - d[1] * P.v[0]) / det, (P.u[0] * d[1] - P.u[1] * d[0]) / det]; }
export const picPoint = (P, st) => add(add(P.o, mul(P.u, st[0])), mul(P.v, st[1]));
export function picInside(P, q) { const st = picLocal(P, q); return !!st && st[0] >= 0 && st[0] <= 1 && st[1] >= 0 && st[1] <= 1; }

/** A new picture's place: centred on c, width w mm, height by the image's proportions, square to the sketch. */
export function placePicture(c, w, data) { const h = (w * data.h) / data.w; return { o: [c[0] - w / 2, c[1] - h / 2], u: [w, 0], v: [0, h] }; }

/** Size, angle and centre as the PropertyManager shows them. */
export function picValues(P) { const c = picCenter(P); return { x: c[0], y: c[1], w: Math.hypot(...P.u), h: Math.hypot(...P.v), ang: (Math.atan2(P.u[1], P.u[0]) * 180) / Math.PI }; }

/** The picture with one of those values changed (keep: width and height change together). Returns { o, u, v }. */
export function picWithValue(P, key, val, keep) {
  const V = picValues(P); const c = [V.x, V.y]; let u = P.u.slice(), v = P.v.slice();
  if (key === 'w' && val > 0 && V.w > 0) { const k = val / V.w; u = mul(u, k); if (keep) v = mul(v, k); }
  else if (key === 'h' && val > 0 && V.h > 0) { const k = val / V.h; v = mul(v, k); if (keep) u = mul(u, k); }
  else if (key === 'ang') { const a = ((val - V.ang) * Math.PI) / 180, cs = Math.cos(a), sn = Math.sin(a); const rot = (w) => [w[0] * cs - w[1] * sn, w[0] * sn + w[1] * cs]; u = rot(u); v = rot(v); }
  const nc = key === 'x' ? [val, c[1]] : key === 'y' ? [c[0], val] : c;
  return { o: sub(nc, mul(add(u, v), 0.5)), u, v };
}

/**
 * Move, turn and scale (and with stretch, skew) the picture so its points land on the sketch's: pairs = [{ st, q }], st the place on
 * the picture (picLocal), q the sketch point. Two pairs: scale, turn and move, proportions kept. Three or more: with stretch, an exact
 * fit of the first three (a photo taken a little at an angle is stretched more one way); without, the best fit that keeps the
 * proportions. Returns { o, u, v, miss } (miss: how far the farthest point is left off, mm) or null.
 */
export function fitPicture(P, pairs, stretch = false) {
  if (pairs.length < 2) return null;
  if (stretch && pairs.length >= 3) {
    const [a, b, c] = pairs; const m = [b.st[0] - a.st[0], c.st[0] - a.st[0], b.st[1] - a.st[1], c.st[1] - a.st[1]]; const det = m[0] * m[3] - m[1] * m[2];
    if (Math.abs(det) > 1e-9) {
      const d1 = sub(b.q, a.q), d2 = sub(c.q, a.q); const i = [m[3] / det, -m[1] / det, -m[2] / det, m[0] / det]; /* [u v] = [d1 d2] · m⁻¹ */
      const u = [d1[0] * i[0] + d2[0] * i[2], d1[1] * i[0] + d2[1] * i[2]], v = [d1[0] * i[1] + d2[0] * i[3], d1[1] * i[1] + d2[1] * i[3]];
      const o = sub(sub(a.q, mul(u, a.st[0])), mul(v, a.st[1])); const R = { o, u, v }; return { ...R, miss: missOf(R, pairs) };
    } /* the three are in a line: no stretch can be told from them, so keep the proportions */
  }
  // similarity, in complex numbers: z = k·w + t, least squares (exact for two pairs)
  const W = pairs.map((p) => picPoint(P, p.st)), Z = pairs.map((p) => p.q); const n = pairs.length;
  const wm = mul(W.reduce(add, [0, 0]), 1 / n), zm = mul(Z.reduce(add, [0, 0]), 1 / n);
  let re = 0, im = 0, den = 0; for (let i = 0; i < n; i++) { const w = sub(W[i], wm), z = sub(Z[i], zm); re += z[0] * w[0] + z[1] * w[1]; im += z[1] * w[0] - z[0] * w[1]; den += w[0] * w[0] + w[1] * w[1]; }
  if (den < 1e-12) return null; const k = [re / den, im / den]; const cm = (a) => [k[0] * a[0] - k[1] * a[1], k[0] * a[1] + k[1] * a[0]];
  const o = add(sub(zm, cm(wm)), cm(P.o)); const R = { o, u: cm(P.u), v: cm(P.v) }; return { ...R, miss: missOf(R, pairs) };
}
const missOf = (R, pairs) => Math.max(0, ...pairs.map((p) => { const q = picPoint(R, p.st); return Math.hypot(q[0] - p.q[0], q[1] - p.q[1]); }));

/** Draws a sketch's pictures under its lines (g: the 2D overlay; P(q): sketch mm -> screen px). */
export function drawPictures(g, sk, P) {
  for (const p of sk.pics || []) {
    if (p.hidden) continue; const im = pictureImage(p.pic); if (!im) continue;
    const s0 = P(p.o), su = P(add(p.o, p.u)), sv = P(add(p.o, p.v)); const W = im.naturalWidth, H = im.naturalHeight;
    g.save(); g.globalAlpha = Math.max(0.05, 1 - (p.clear ?? 0.5));
    g.transform((su[0] - s0[0]) / W, (su[1] - s0[1]) / W, (s0[0] - sv[0]) / H, (s0[1] - sv[1]) / H, sv[0], sv[1]); /* image px (0,0) is its top-left corner, o + v */
    g.drawImage(im, 0, 0); g.restore();
  }
}
