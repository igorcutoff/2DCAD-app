/**
 * ISO metric threads (ISO 261 sizes, ISO 68-1 profile). Only metric for now, as decided with the user; inch threads
 * come later. All sizes in mm.
 *
 * For a nominal (major) diameter D and pitch P:
 *   internal minor diameter D1 = D - 1.082532 P   (the tapped hole's crest)
 *   external minor diameter d3 = D - 1.226869 P   (the bolt's root)
 *   tap drill                  = D - P            (the usual drill for about 75 % thread)
 */
const COARSE = { M1: 0.25, 'M1.2': 0.25, 'M1.6': 0.35, M2: 0.4, 'M2.5': 0.45, M3: 0.5, 'M3.5': 0.6, M4: 0.7, M5: 0.8, M6: 1, M8: 1.25, M10: 1.5, M12: 1.75, M14: 2, M16: 2, M18: 2.5, M20: 2.5, M22: 2.5, M24: 3, M27: 3, M30: 3.5, M33: 3.5, M36: 4, M42: 4.5, M48: 5, M56: 5.5, M64: 6 };
const FINE = { M8: [1], M10: [1.25, 1], M12: [1.5, 1.25], M14: [1.5], M16: [1.5], M18: [2, 1.5], M20: [2, 1.5], M22: [2, 1.5], M24: [2], M27: [2], M30: [2], M33: [2], M36: [3], M42: [3], M48: [3], M56: [4], M64: [4] };

export const THREAD_SIZES = Object.keys(COARSE);
export const nominal = (size) => parseFloat(String(size).replace(/^M/i, ''));
export const coarsePitch = (size) => COARSE[size] ?? null;
/** The pitches a size comes in: coarse first, then the fine ones. */
export const pitchesOf = (size) => (COARSE[size] == null ? [] : [COARSE[size], ...(FINE[size] || [])]);

/** Everything about one thread. `pitch` defaults to coarse. Fails on a size or pitch that is not in the table. */
export function threadSpec(size, pitch) {
  if (COARSE[size] == null) throw new Error(`${size} is not an ISO metric thread size (${THREAD_SIZES[0]} to ${THREAD_SIZES.at(-1)})`);
  const P = pitch == null || pitch === '' ? COARSE[size] : Number(pitch);
  if (!pitchesOf(size).some((x) => Math.abs(x - P) < 1e-9)) throw new Error(`${size} does not come with pitch ${pitch}: it comes in ${pitchesOf(size).join(', ')} mm`);
  const D = nominal(size); const coarse = Math.abs(P - COARSE[size]) < 1e-9;
  const r4 = (x) => Math.round(x * 1e4) / 1e4;
  return { size, pitch: P, coarse, major: D, minorInt: r4(D - 1.082532 * P), minorExt: r4(D - 1.226869 * P), tapDrill: r4(D - P), callout: coarse ? size : `${size}x${P}` };
}

/** The ISO size whose major diameter (external) or tap-drill/minor diameter (internal) best fits a face of diameter d, or null. */
export function sizeForDiameter(d, internal) {
  let best = null;
  for (const s of THREAD_SIZES) for (const P of pitchesOf(s)) {
    const t = threadSpec(s, P); const fit = internal ? Math.min(Math.abs(t.tapDrill - d), Math.abs(t.minorInt - d)) : Math.abs(t.major - d);
    if (fit <= Math.max(0.05, 0.03 * d) && (!best || fit < best.fit - 1e-9 || (Math.abs(fit - best.fit) < 1e-9 && t.coarse && !best.t.coarse))) best = { t, fit };
  }
  return best?.t || null;
}
