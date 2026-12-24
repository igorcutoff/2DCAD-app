// Desktop wrapper for 2DCADCAM: serves the app's own files to its own window, on this computer only.
const { app, BrowserWindow, Menu, dialog, shell, session } = require('electron');
const http = require('http'), fs = require('fs'), path = require('path');

const ROOT = path.join(__dirname, 'web');
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.wasm': 'application/wasm', '.svg': 'image/svg+xml', '.png': 'image/png', '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf', '.txt': 'text/plain; charset=utf-8', '.step': 'text/plain', '.stp': 'text/plain', '.dxf': 'text/plain' };
const PORT = 51778; // a fixed port, so saved settings and recent documents are still there next time

function serve() {
  const server = http.createServer((req, res) => {
    const rel = decodeURIComponent(new URL(req.url, 'http://x').pathname); const file = path.normalize(path.join(ROOT, rel === '/' ? 'index.html' : rel));
    if (rel.startsWith('/api/')) { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{"ok":false}'); return; } // saving to disk goes through the system's own dialogs here
    if (req.method !== 'GET' || !file.startsWith(ROOT + path.sep)) { res.writeHead(404); res.end(); return; }
    fs.readFile(file, (err, data) => { if (err) { res.writeHead(404); res.end(); return; } res.writeHead(200, { 'Content-Type': TYPES[path.extname(file).toLowerCase()] || 'application/octet-stream', 'Cache-Control': 'no-cache' }); res.end(data); });
  });
  return new Promise((resolve, reject) => { server.once('error', () => { const s2 = server.listen(0, '127.0.0.1', () => resolve(s2.address().port)); s2.once('error', reject); }); server.listen(PORT, '127.0.0.1', () => resolve(PORT)); });
}

function menu() {
  const mac = process.platform === 'darwin';
  Menu.setApplicationMenu(Menu.buildFromTemplate([...(mac ? [{ label: '2DCADCAM', submenu: [{ role: 'about' }, { type: 'separator' }, { role: 'hide' }, { role: 'hideOthers' }, { role: 'unhide' }, { type: 'separator' }, { role: 'quit' }] }] : []), { label: 'Edit', submenu: [{ role: 'cut' }, { role: 'copy' }, { role: 'paste' }, { role: 'selectAll' }] }, { label: 'View', submenu: [{ role: 'togglefullscreen' }] }, { role: 'windowMenu' }]));
}

async function open() {
  const port = await serve();
  session.defaultSession.setPermissionRequestHandler((wc, perm, done) => done(perm === 'fileSystem' || perm === 'fullscreen' || perm === 'clipboard-sanitized-write'));
  session.defaultSession.setPermissionCheckHandler((wc, perm) => perm === 'fileSystem' || perm === 'fullscreen' || perm === 'clipboard-sanitized-write');
  const win = new BrowserWindow({ width: 1440, height: 900, minWidth: 900, minHeight: 600, title: '2DCADCAM', webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false } });
  win.webContents.setWindowOpenHandler(({ url }) => { if (/^https?:/.test(url) && !url.startsWith(`http://127.0.0.1:${port}`)) shell.openExternal(url); return { action: 'deny' }; });
  win.webContents.on('will-navigate', (e, url) => { if (!url.startsWith(`http://127.0.0.1:${port}`)) e.preventDefault(); });
  // the app asks before closing with unsaved work; a desktop window has to show that question itself
  win.webContents.on('will-prevent-unload', (e) => { const r = dialog.showMessageBoxSync(win, { type: 'warning', buttons: ['Close Without Saving', 'Cancel'], defaultId: 1, cancelId: 1, message: 'You have unsaved changes.', detail: 'Close anyway and lose them?' }); if (r === 0) e.preventDefault(); });
  await win.loadURL(`http://127.0.0.1:${port}/`);
}

app.whenReady().then(() => { menu(); return open(); });
app.on('window-all-closed', () => app.quit());
