// Agent Access (Tools > Agent Access...): connects this page to the agent bridge in serve.py, so an AI agent (through
// app/agent/2dcad_mcp.py) can work on the open documents. Off until the person turns it on, and only for this tab
// (a reload of the tab keeps it; a new tab or a restart starts with it off). While on, the status bar shows it, each
// change the agent makes is shown for a moment and written to the diagnostics log, and one click turns it off.
// Where it works: where serve.py or the Windows app serves the page (http://localhost: the page fetches the calls), and in
// the Mac app (which sets window.cad2dAgentHost and hands each call to window.cad2dAgent), and in the iPad app (the same, but it
// listens only while Agent Access is on, for a Mac paired with the iPad in Xcode: agent/2dcad_mcp.py --ipad). Not in the Portable file.
import { makeAgentAPI, AgentError, WRITES } from './api.js';
import { inIPadApp } from '../io/localfiles.js';
import { dialog, toast } from '../ui/widgets.js';

const KEY = '2dcadcam.agentAccess';
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const post = async (what, body = {}) => { const r = await fetch(`/api/${what}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }); const j = await r.json().catch(() => ({})); if (!r.ok) throw new Error(j.error || `The server answered ${r.status}`); return j; };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

export function installAgentLink(app) {
  const api = makeAgentAPI(app);
  const L = { on: false, calls: 0, last: null, error: null, loop: 0 };
  const host = () => (window.cad2dAgentHost && typeof window.cad2dAgentHost === 'object' ? window.cad2dAgentHost : null); /* the Mac or iPad app: it listens for the agent itself */
  const onIPad = () => !!host()?.ipad; /* the iPad app listens only while this is on, and is told so */
  const tellIPad = (on) => { const h = window.webkit?.messageHandlers?.cad2dAgentLink; if (!h) return; Promise.resolve(h.postMessage({ on })).then((r) => { if (L.on !== on) return; L.error = r && r.ok === false ? (r.error || 'not listening') : null; show(); if (L.error) window.cad2dLog?.(`agent access: ${L.error}`); }).catch((e) => { L.error = e.message || String(e); show(); }); };
  const possible = () => !!host() || (!inIPadApp() && ['localhost', '127.0.0.1'].includes(location.hostname) && location.protocol === 'http:');
  app.commands.agentAccess = { label: 'Agent Access...', icon: 'user', tip: 'Lets an AI agent work in 2DCAD through the MCP server (app/agent).', run: () => openWindow(), enabled: () => possible() };

  // ---- status bar
  const bar = document.getElementById('statusbar'); const chip = document.createElement('span'); chip.id = 'sb-agent'; chip.className = 'hidden'; chip.title = 'Agent Access is on: an AI agent can work on the open documents. Click to see or turn it off.'; chip.onclick = () => openWindow();
  bar?.insertBefore(chip, document.getElementById('sb-units')); const show = () => { chip.className = L.on ? (L.error ? 'waiting' : 'on') : 'hidden'; chip.textContent = L.on ? (L.error ? (onIPad() ? '● Agent: not listening' : '● Agent: waiting for the server') : L.last ? `● Agent: ${L.last}` : '● Agent Access on') : ''; };

  async function run(call) {
    const t0 = performance.now(); const write = WRITES.has(call.tool); let answer;
    try { const result = await api.call(call.tool, call.args || {}); answer = { ok: true, result }; }
    catch (e) { answer = { ok: false, error: e.message || String(e), kind: e instanceof AgentError ? 'refused' : 'fault' }; if (!(e instanceof AgentError)) console.error('agent call', call.tool, e); }
    L.calls++; L.last = call.tool.replace(/_/g, ' '); show();
    window.cad2dLog?.(`agent: ${call.tool} ${answer.ok ? 'ok' : `refused: ${answer.error}`} (${Math.round(performance.now() - t0)} ms)`);
    if (write && answer.ok && answer.result?.saved !== false) toast(`Agent: ${L.last}`, 1800); /* not after Don't Allow */
    return answer;
  }
  async function loop(n) {
    while (L.on && L.loop === n) {
      let got; try { got = await post('agent/poll', { acks: true }); L.error = null; show(); } catch (e) { if (!L.error) console.warn('Agent Access: the server cannot be reached:', e.message); L.error = e.message; show(); await wait(3000); continue; }
      const call = got.call; if (!L.on || L.loop !== n) { if (call) post('agent/reply', { id: call.id, ok: false, error: 'Agent Access was turned off in 2DCAD', kind: 'refused' }).catch(() => {}); break; } /* a call fetched just as it was turned off gets an answer, not a long wait */ if (!call) continue;
      let go = false; try { go = (await post('agent/ack', { id: call.id })).run === true; } catch { /* the server is gone: the call is not run */ }
      if (!go) continue; /* confirmed too late: the server already gave the call to another fetch, so it is not run twice */
      const answer = await run(call);
      for (let i = 0; i < 3; i++) { try { await post('agent/reply', { id: call.id, ...answer }); break; } catch (e) { if (i === 2) console.warn('Agent Access: the answer was not delivered:', e.message); else await wait(500); } }
    }
  }
  function setOn(on) {
    if (on && !possible()) return; L.on = !!on; L.error = null; L.loop++; try { if (L.on) sessionStorage.setItem(KEY, '1'); else sessionStorage.removeItem(KEY); } catch { /* private mode */ }
    window.cad2dLog?.(`agent access ${L.on ? 'on' : 'off'}`); show(); if (onIPad()) tellIPad(L.on); if (L.on && !host()) loop(L.loop);
  }
  async function openWindow() {
    if (!possible()) { dialog({ title: 'Agent Access', icon: 'user', body: '<div>Agent Access works in the installed 2DCAD for Mac and 2DCAD for Windows, and when 2DCAD runs from <b>python3 app/serve.py</b> (http://localhost:5177).</div><div style="margin-top:6px">It is not in the Portable file.</div>' }); return; }
    let info = null; if (host()) info = { ...host(), connected: L.on }; else try { info = await post('agent/info'); } catch { /* an older serve.py */ }
    if (!info?.mcp) { dialog({ title: 'Agent Access', icon: 'user', body: '<div>This 2DCAD server has no agent bridge. Restart it from the latest <b>app/serve.py</b>.</div>' }); return; }
    const py = info.python && /^python3?$/.test(info.python) ? info.python : 'python3';
    const args = [info.mcp, '--port', String(info.port), '--token-file', info.tokenFile]; /* named in full, so it works whatever port and folder this server uses */
    const conf = JSON.stringify({ mcpServers: { '2dcad': { command: py, args } } }, null, 2);
    if (onIPad()) args.splice(1, args.length - 1, '--ipad'); /* the Mac finds the iPad and reads its key through Xcode's pairing */
    const cli = `claude mcp add ${onIPad() ? '2dcad-ipad' : '2dcad'} -- ${py} ${args.map((a) => `"${a}"`).join(' ')}`;
    const body = document.createElement('div'); body.innerHTML = `
      <div><b>${L.on ? 'On' : 'Off'}</b> ${host() ? (L.on ? 'until you turn it off or quit 2DCAD' : 'in this 2DCAD window') : 'in this tab'}. ${L.on ? (info.connected ? (host() ? 'An agent can work on the open documents now.' : 'Connected to the server; an agent can work on the open documents now.') : 'Waiting for the server.') : 'While it is on, an AI agent can read and change the open documents. You see each change, and Ctrl+Z undoes it.'}</div>
      <div style="margin-top:8px">The agent cannot open, read or write files. Exports and G-code go to the agent as data; Save asks you first. G-code is never sent to a machine.</div>
      <div style="margin-top:10px">To connect an agent, add this MCP server to it${onIPad() ? ', on a Mac that is paired with this iPad in Xcode (by cable or Wi-Fi) and has 2DCAD for Mac installed' : ''}. Claude Code:</div>
      <textarea readonly rows="2" style="width:100%;font:11px monospace;margin-top:4px">${esc(cli)}</textarea>
      <div style="margin-top:6px">Claude Desktop, Cursor and other MCP apps (their MCP settings file):</div>
      <textarea readonly rows="8" style="width:100%;font:11px monospace;margin-top:4px">${esc(conf)}</textarea>
      <div style="margin-top:6px;color:#666;font-size:11px">${onIPad() ? `While it is on, this iPad listens on port ${info.port} for the paired Mac only, and does not lock by itself; keep 2DCAD in front. Each call is signed with a key kept on this iPad, which only a Mac paired with it can read; the key itself is never sent.` : `The server is on port ${info.port}, this computer only. The agent's key is in ${esc(info.tokenFile)}; delete that file and ${host() ? 'quit and reopen 2DCAD' : 'restart the server'} to change it.`}</div>`;
    for (const t of body.querySelectorAll('textarea')) t.onfocus = () => t.select();
    const v = await dialog({ title: 'Agent Access', icon: 'user', width: 520, body, buttons: [{ label: L.on ? 'Turn Off' : 'Turn On', value: 'toggle' }, { label: 'Close', value: null, def: true }] });
    if (v === 'toggle') { setOn(!L.on); toast(L.on ? (host() ? 'Agent Access is on until you turn it off or quit' : 'Agent Access is on in this tab') : 'Agent Access is off', 2600); }
  }
  app.agent = { get on() { return L.on; }, setOn, openWindow, api };
  /* the Mac app hands each call here (one at a time) and sends the answer back to the agent */
  window.cad2dAgent = async (tool, argsJSON) => {
    if (!host()) return JSON.stringify({ ok: false, error: 'Not available here', kind: 'refused' });
    if (!L.on) return JSON.stringify({ ok: false, error: '2DCAD is open, but Agent Access is off. Ask the person to turn it on: Tools > Agent Access... > Turn On.', kind: 'off' });
    let args = {}; try { args = JSON.parse(argsJSON || '{}'); } catch { /* the app sends JSON */ }
    return JSON.stringify(await run({ tool: String(tool), args }));
  };
  try { if (sessionStorage.getItem(KEY) === '1' && possible()) setOn(true); } catch { /* none */ }
  if (onIPad() && host().autoOn && !L.on) { /* the paired Mac started the iPad app with Agent Access on (ipad-agent-start.py), and maybe a file to open */
    setOn(true); window.cad2dLog?.('agent access turned on by the paired Mac at launch');
    setTimeout(() => { toast('Agent Access is on: started from the Mac paired with this iPad', 4000);
      Promise.resolve(window.webkit?.messageHandlers?.cad2dAgentLink?.postMessage({ take: true })).then((r) => {
        if (r?.error) toast(`Agent Access: ${r.error}`, 4000); else if (r?.text) app.openFile(new File([r.text], r.name)); else if (r?.base64) app.openFile(new File([Uint8Array.from(atob(r.base64), (c) => c.charCodeAt(0))], r.name)); /* its letters are not UTF-8: the file as it is */
      }).catch(() => {}); }, 1500);
  }
  return app.agent;
}
