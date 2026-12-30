// File paths as the installed apps report them (Mac /a/b, Windows C:\\a\\b): where a part file is from its assembly's file.
const bits = (p) => String(p || '').normalize('NFC').split(/[\\/]+/).filter((b, i) => b || !i);
const low = (b) => b.toLowerCase();
export const samePath = (a, b) => !!a && !!b && low(bits(a).join('/')) === low(bits(b).join('/'));
/** True when `path` is in the folder of the file `from`, or below it. */
export const inFolder = (path, from) => { const d = bits(from).slice(0, -1), p = bits(path); return p.length > d.length && d.every((b, i) => low(b) === low(p[i])); };
/** `to` from the folder of the file `from`: 'sub/Nut.2dcad', '../parts/Nut.2dcad'. '' when there is no such way (another disk, or too far up). */
export function relPath(from, to) { const d = bits(from).slice(0, -1), p = bits(to); let n = 0; while (n < d.length && n < p.length - 1 && low(d[n]) === low(p[n])) n++; const up = d.length - n; return !n || up > 8 || (n === 1 && !d[0] && up) ? '' : [...Array(up).fill('..'), ...p.slice(n)].join('/'); }
/** The file at `rel` from the folder of the file `from`. */
export function joinRel(from, rel) { const d = bits(from).slice(0, -1); for (const b of String(rel).split('/')) { if (b === '..') d.pop(); else d.push(b); } return d.join('/'); }
