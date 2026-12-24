// Packs the whole app into one HTML file that opens by double-click, with no server, install or signing.
//   node build-portable.mjs <path to esbuild's lib/main.js>
import { readFileSync, writeFileSync, mkdirSync, readdirSync, copyFileSync } from 'node:fs';
import { join, dirname } from 'node:path'; import { fileURLToPath, pathToFileURL } from 'node:url';
const HERE = dirname(fileURLToPath(import.meta.url)), APP = join(HERE, '..', 'app'), OUT = join(HERE, '..', '2DCADCAM-Portable');
const esbuild = (await import(pathToFileURL(process.argv[2]).href)).default;
const r = await esbuild.build({ entryPoints: [join(APP, 'src/main.js')], bundle: true, format: 'esm', write: false, minify: true, target: 'es2020', charset: 'utf8', legalComments: 'none',
  alias: { three: join(APP, 'vendor/three.module.js'), 'three-mesh-bvh': join(APP, 'vendor/three-mesh-bvh.js'), 'three-bvh-csg': join(APP, 'vendor/three-bvh-csg.js') },
  define: { 'import.meta.url': JSON.stringify('https://2dcadcam.embedded/src/x/y.js') } });
const code = r.outputFiles[0].text.replace(/<\/script/gi, '<\\/script');
/* the build worker (performance plan 2.B, src/worker/build-worker.js): bundled on its own, inside this file, and next to index.html for the served app */
const ALIAS = { three: join(APP, 'vendor/three.module.js'), 'three-mesh-bvh': join(APP, 'vendor/three-mesh-bvh.js'), 'three-bvh-csg': join(APP, 'vendor/three-bvh-csg.js') };
const worker = (define) => esbuild.build({ entryPoints: [join(APP, 'src/worker/build-worker.js')], bundle: true, format: 'esm', write: false, minify: true, target: 'es2020', charset: 'utf8', legalComments: 'none', alias: ALIAS, define });
const wcode = (await worker({ 'import.meta.url': JSON.stringify('https://2dcadcam.embedded/src/x/y.js') })).outputFiles[0].text.replace(/<\/script/gi, '<\\/script');
/* the served copy is committed with each backup (Windows has no esbuild); its first line names every source it was made from and their hash, which tests/worker-bundle.test.mjs checks */
const served = await esbuild.build({ entryPoints: ['src/worker/build-worker.js'], absWorkingDir: APP, bundle: true, format: 'esm', write: false, minify: true, target: 'es2020', charset: 'utf8', legalComments: 'none', alias: ALIAS, metafile: true });
const { createHash } = await import('node:crypto'); const srcs = Object.keys(served.metafile.inputs).sort(), H = createHash('sha256');
for (const f of srcs) H.update(f + '\0' + readFileSync(join(APP, f), 'utf8').replace(/\r\n/g, '\n') + '\0');
writeFileSync(join(APP, 'build-worker.js'), `/* build-worker sources sha256:${H.digest('hex')} ${srcs.join(',')} */\n` + served.outputFiles[0].text);
const files = {}; for (const f of readdirSync(join(APP, 'vendor/fonts'))) if (f.endsWith('.woff')) files['vendor/fonts/' + f] = readFileSync(join(APP, 'vendor/fonts', f)).toString('base64');
files['vendor/occt/occt-import-js.wasm'] = readFileSync(join(APP, 'vendor/occt/occt-import-js.wasm')).toString('base64');
for (const f of ['replicad_single.js', 'replicad_single.wasm']) files['vendor/occt-kernel/' + f] = readFileSync(join(APP, 'vendor/occt-kernel', f)).toString('base64'); // the exact geometry kernel, fetched at start-up
for (const f of ['manifold.js', 'manifold.wasm']) files['vendor/manifold/' + f] = readFileSync(join(APP, 'vendor/manifold', f)).toString('base64'); // Manifold, the fast mesh booleans, fetched at start-up
const occt = readFileSync(join(APP, 'vendor/occt/occt-import-js.js'), 'utf8').replace(/<\/script/gi, '<\\/script');
const shim = `(function(){var D=null,H='https://2dcadcam.embedded/',F=window.fetch.bind(window);window.fetch=function(u,o){var s=typeof u==='string'?u:(u&&u.url)||String(u);if(s.indexOf(H)!==0)return F(u,o);if(!D)D=JSON.parse(document.getElementById('embedded-files').textContent);var b=D[s.slice(H.length)];if(!b)return Promise.resolve(new Response('',{status:404}));var t=atob(b),a=new Uint8Array(t.length);for(var i=0;i<t.length;i++)a[i]=t.charCodeAt(i);return Promise.resolve(new Response(a,{status:200,headers:{'Content-Type':s.slice(-5)==='.wasm'?'application/wasm':'font/woff'}}));};})();`;
let html = readFileSync(join(APP, 'index.html'), 'utf8');
const swap = (from, to) => { if (!html.includes(from)) throw new Error('index.html changed: ' + from); html = html.split(from).join(to); };
swap('<link rel="stylesheet" href="css/app.css">', '<style>' + readFileSync(join(APP, 'css/app.css'), 'utf8') + '</style>');
html = html.replace(/<script type="importmap">[\s\S]*?<\/script>\s*/, '');
const tail = '<script type="text/plain" id="build-worker-src">' + wcode + '</script>\n<script type="application/json" id="embedded-files">' + JSON.stringify(files) + '</script>\n<script>' + shim + '</script>\n<script id="occt-src">' + occt + '\nself.occtimportjs = self.occtimportjs || occtimportjs;</script>\n<script type="module">' + code + '</script>';
swap('<script type="module" src="src/main.js"></script>', tail);
mkdirSync(OUT, { recursive: true }); writeFileSync(join(OUT, '2DCAD.html'), html);
writeFileSync(join(OUT, 'READ ME.txt'), `2DCAD portable test version

Copy this folder anywhere on your Mac, then double-click 2DCAD.html.
There is nothing to install and no internet connection is needed.

Best in Google Chrome or Microsoft Edge: if your Mac opens the file in Safari,
right-click it and choose Open With > Chrome. Saving works best there.

In Safari, Save keeps your part inside Safari (Home > Recent Documents), and
File > Save As puts a copy in your Downloads folder. Use Save As to keep a copy.

If something goes wrong, please send a screenshot and say what you clicked.
`);
console.log(Math.round(html.length / 1048576 * 10) / 10, 'MB');
