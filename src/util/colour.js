// Colour codes typed by the user (Appearances window) or sent by an agent (set_appearance).
// Takes #rrggbb, rrggbb, #rgb, rgb, rgb(r, g, b) and "r, g, b" or "r g b" (each 0-255).
// Gives "#rrggbb" in lower case, or null when the text is not a colour code.
export function parseColour(text) {
  const t = String(text ?? '').trim().toLowerCase();
  let m = /^#?([0-9a-f]{6})$/.exec(t);
  if (m) return '#' + m[1];
  m = /^#?([0-9a-f])([0-9a-f])([0-9a-f])$/.exec(t);
  if (m) return '#' + m[1] + m[1] + m[2] + m[2] + m[3] + m[3];
  m = /^(?:rgb\s*\(\s*)?(\d{1,3})\s*[,\s]\s*(\d{1,3})\s*[,\s]\s*(\d{1,3})\s*\)?$/.exec(t);
  if (m && (t.startsWith('rgb') === t.endsWith(')'))) {
    const n = [m[1], m[2], m[3]].map(Number);
    if (n.every((v) => v <= 255)) return '#' + n.map((v) => v.toString(16).padStart(2, '0')).join('');
  }
  return null;
}
