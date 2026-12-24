// Help > Native Engine for an iPad... (on a computer) and Help > Native Engine on a Computer... (on the iPad): an iPad's parts built by
// a computer's native engine over their own Tailscale network (performance plan 6.3.1). Off on the computer until it is turned on there;
// the iPad then needs the address and key the computer shows. When the computer is not reachable, the iPad builds by itself as before.
import { dialog, toast, STAY } from './widgets.js';
import { writeClip, readClip } from './clipboard.js';
import { padText, textTarget } from './textpad.js';
import { nativeInfo, askEngineNow, setNativeWanted } from '../doc/buildworker.js';

const post = async (what, body = {}) => { const r = await fetch(`/api/engine/${what}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }); const j = await r.json().catch(() => ({})); if (!r.ok) throw new Error(j.error || `2DCAD answered ${r.status}`); return j; };
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
/** The key in groups of four, easier to read across. */
export const grouped = (k) => String(k || '').replace(/(.{4})(?=.)/g, '$1-');

/** The address and key in what Copy copied (or null). */
export const pairIn = (t) => { const m = /\b(\d{1,3}(?:\.\d{1,3}){3})\b\s+((?:[A-Z0-9]{4}-?){6})(?![A-Z0-9-])/i.exec(String(t || '')); return m ? { address: m[1], key: m[2].replace(/-/g, '').toUpperCase() } : null; };

/** The Help menu's lines for this, where they apply. */
export const engineLinkMenu = (app) => [...(nativeInfo.canShare ? [{ label: 'Native Engine for an iPad...', action: () => shareWindow() }] : []), ...(nativeInfo.canLink ? [{ label: (nativeInfo.computer && nativeInfo.installed && !nativeInfo.inside ? '✓ ' : '') + 'Native Engine on a Computer...', action: () => linkWindow(app) }] : [])];

/** On the computer: turn it on or off, and show what to type on the iPad. */
export async function shareWindow() {
  let S = await post('share').catch((e) => ({ error: e.message }));
  for (;;) {
    const how = S.on && S.running ? `<div style="margin-top:10px">On the iPad: <b>Help > Native Engine on a Computer...</b></div><table style="margin-top:6px;font-size:14px;user-select:text"><tr><td style="padding-right:12px">Address</td><td><b>${esc(S.address)}</b></td></tr><tr><td>Key</td><td><b style="font-family:monospace">${esc(grouped(S.key))}</b></td></tr></table><div style="margin-top:8px;color:#666;font-size:11px">Keep the key to yourself: whoever has it and is on your Tailscale network can use this engine. New Key shuts out every iPad paired before.</div>`
      : S.on ? `<div style="margin-top:10px">Not running: ${esc(S.error || 'starting')}. 2DCAD keeps trying.</div>` : '';
    const v = await dialog({ title: 'Native Engine for an iPad', icon: 'options', width: 440, body: `<div><b>${S.on ? 'On' : 'Off'}</b>. ${S.on ? 'Your iPad can build its parts on this computer while 2DCAD is open here.' : 'When it is on, 2DCAD on your iPad can build its parts on this computer, which is much faster for heavy parts. Both need Tailscale, signed in to the same account.'}</div>${how}`,
      buttons: [{ label: S.on ? 'Turn Off' : 'Turn On', value: 'toggle' }, ...(S.on && S.running ? [{ label: 'Copy', value: () => { writeClip(`${S.address} ${grouped(S.key)}`, null, true); toast('Copied: address and key. On the iPad, tap Paste.', 3000); return STAY; } }, { label: 'New Key', value: 'key' }] : []), { label: 'Close', value: null, def: true }] });
    if (!v) return; S = await post('share', v === 'key' ? { newKey: true } : { on: !S.on }).catch((e) => ({ error: e.message, on: S.on }));
  }
}

/** On the iPad: pair with a computer, or forget it. */
export async function linkWindow(app) {
  const I = await askEngineNow(); let bad = '';
  if (I.computer) { const v = await dialog({ title: 'Native Engine on a Computer', icon: 'options', width: 420, body: `<div>Paired with the computer at <b>${esc(I.computer)}</b>. ${I.installed && !I.inside ? 'It is answering: parts build there.' : `It is not answering now (${esc(I.away || I.error || 'no answer')}), so parts build on this iPad.`}</div>`, buttons: [{ label: 'Forget It', value: 'off' }, { label: 'Close', value: null, def: true }] }); if (v !== 'off') return; await post('link', { off: true }); await askEngineNow(); app.rebuild(); toast('Parts build on this iPad again', 2600); return; }
  let a = '', k = '';
  for (;;) {
    const body = document.createElement('div'); body.innerHTML = `<div>On the computer, open <b>Help > Native Engine for an iPad...</b>, turn it on, and type here what it shows.</div><div style="margin-top:10px">Address<br><input class="el-a" style="width:100%;font-size:15px" placeholder="100." autocapitalize="off" autocorrect="off" spellcheck="false"></div><div style="margin-top:8px">Key<br><input class="el-k" style="width:100%;font:15px monospace" autocapitalize="characters" autocorrect="off" spellcheck="false"></div><div style="margin-top:8px"><button class="el-p">Paste</button> <span style="color:#666;font-size:11px">what Copy on the computer copied</span></div><div class="el-bad" style="margin-top:8px;color:#b00020">${esc(bad)}</div>`;
    const A = body.querySelector('.el-a'), K = body.querySelector('.el-k'); A.value = a; K.value = k; let pasted = -1e9; const P = body.querySelector('.el-p'); const paste = async () => { if (performance.now() - pasted < 800) return; pasted = performance.now(); const p = pairIn((await readClip()).text); body.querySelector('.el-bad').textContent = p ? '' : 'The clipboard has no address and key. Tap Copy on the computer first.'; if (!p) return; /* in the window: the on-screen keyboard covers messages at the bottom */ A.value = p.address; K.value = grouped(p.key); }; P.onclick = paste; P.onpointerup = (e) => { if (e.pointerType !== 'mouse') paste(); }; /* iPadOS sometimes sends no click for a finger tap */ padText(A); padText(K); /* on the iPad: the app's own keyboard, as the system's does not come up for a box focused from code */ setTimeout(() => textTarget(A), 30);
    const v = await dialog({ title: 'Native Engine on a Computer', icon: 'options', width: 440, body, buttons: [{ label: 'Pair', value: (d) => ({ a: d.querySelector('.el-a').value, k: d.querySelector('.el-k').value }), def: true }, { label: 'Cancel', value: null }] });
    if (!v) return; ({ a, k } = v); const r = await post('link', { address: a, key: k }).catch((e) => ({ ok: false, error: e.message }));
    if (r.ok) { setNativeWanted(true); await askEngineNow(); app.rebuild(); toast('Paired: parts now build on the computer', 3000); return; } bad = r.error || 'The computer did not answer.';
  }
}
