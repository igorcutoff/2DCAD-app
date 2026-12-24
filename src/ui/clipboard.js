// Text on the system clipboard, wherever the app runs. The iPad and Mac apps answer through their native bridge (no permission
// needed from a tap); a browser uses the copy/paste event when there is one, then navigator.clipboard. What was copied last is
// also kept in the app (and in local storage), so Paste still works when the system clipboard cannot be read.
const KEY = '2dcadcam.sketchClip';
const native = () => window.webkit?.messageHandlers?.cad2dFiles;
let kept = null;

function keep(text) { kept = text; try { localStorage.setItem(KEY, text); } catch { /* full or blocked */ } }
export function keptText() { if (kept != null) return kept; try { return localStorage.getItem(KEY); } catch { return null; } }

/** Put text on the clipboard. `ev` is a copy event, when there is one. Resolves true when the system clipboard took it. */
export async function writeClip(text, ev, secret = false) { /* secret: not kept in the app */
  if (!secret) keep(text);
  if (ev?.clipboardData) { try { ev.clipboardData.setData('text/plain', text); ev.preventDefault(); return true; } catch { /* go on */ } }
  const n = native(); if (n) { try { const r = await n.postMessage({ what: 'clipSet', text }); if (r?.ok) return true; } catch { /* an older app: go on */ } }
  try { if (navigator.clipboard?.writeText) { await navigator.clipboard.writeText(text); return true; } } catch { /* not allowed here */ }
  try { const t = document.createElement('textarea'); t.value = text; t.setAttribute('readonly', ''); t.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0'; document.body.appendChild(t); t.select(); const ok = document.execCommand('copy'); t.remove(); return ok; } catch { return false; }
}

/** Read clipboard text. `ev` is a paste event, when there is one. Falls back to what the app copied last. Resolves { text, system }. */
export async function readClip(ev) {
  if (ev?.clipboardData) { const t = ev.clipboardData.getData('text/plain'); if (t) return { text: t, system: true }; }
  const n = native(); if (n) { try { const r = await n.postMessage({ what: 'clipGet' }); if (r && typeof r.text === 'string') return { text: r.text, system: true }; } catch { /* go on */ } }
  try { if (navigator.clipboard?.readText) { const t = await navigator.clipboard.readText(); if (t) return { text: t, system: true }; } } catch { /* not allowed, or no gesture */ }
  return { text: keptText(), system: false };
}
