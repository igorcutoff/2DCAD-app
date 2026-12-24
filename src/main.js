import { App } from './app.js';
window.addEventListener('error', (e) => console.error('Uncaught:', e.message, e.filename, e.lineno));
window.addEventListener('unhandledrejection', (e) => console.error('Uncaught (async):', e.reason?.message || e.reason, e.reason?.stack || '')); /* a step that failed after a wait (Close, Save) left no trace otherwise */
import { loadKernel, kernelMB } from './geom/kernel.js';
import { loadManifold } from './geom/manifold.js';
// Warnings and errors are also kept on the device (the last 300, with the kernel's memory at the time), so a problem
// that only shows on the iPad can be read off it afterwards (localStorage '2dcadcam.warnlog').
{ const KEY = '2dcadcam.warnlog'; let lines = []; try { lines = (localStorage.getItem(KEY) || '').split('\n').filter(Boolean); } catch { /* none */ } let t = 0;
  const keep = (kind, args) => { try { const msg = args.map((a) => (a instanceof Error ? `${a.message} | ${(a.stack || '').split('\n').slice(0, 3).join(' / ')}` : typeof a === 'string' ? a : JSON.stringify(a))).join(' ').slice(0, 600); lines.push(`${new Date().toISOString()} ${kind} [${kernelMB().toFixed(0)} MB] ${msg}`); if (lines.length > 300) lines = lines.slice(-300); clearTimeout(t); t = setTimeout(() => { try { localStorage.setItem(KEY, lines.join('\n')); } catch { /* full */ } }, 300); } catch { /* never let logging break the app */ } };
  for (const kind of ['warn', 'error']) { const orig = console[kind].bind(console); console[kind] = (...a) => { keep(kind, a); orig(...a); }; }
  window.cad2dLog = (msg) => keep('note', [msg]); }
// the exact geometry kernel first (about a second), so the first rebuild already uses it; without it the app works on meshes as before
/* when the exact kernel is started afresh to free memory (app.js rebuild): 600 MB on the iPad, which runs out; a Mac or PC has room up to the kernel's 4 GB, and each restart throws away the builds Undo reuses (an intake manifold: 619 MB open, 1005 MB after one edit, so Undo rebuilt for 24 s; Test 15) */
globalThis.__kernelBudget ??= (navigator.maxTouchPoints || 0) > 1 ? 600 : 2400;
Promise.all([loadKernel().then((k) => { window.exactKernel = !!k; }), loadManifold()]).finally(() => { window.app = new App(); }); /* both load side by side before the app starts */
