// Manifold (vendor/manifold, Apache-2.0): fast mesh booleans whose results are always closed and clean.
// Used for cuts and joins on meshes (the part without an exact solid, or when the exact kernel gives up). The older
// way (three-bvh-csg and many clean-up passes) took 40-200 s per chamfer on a finely meshed part; it stays as the fallback.
let wasm = null; let loading = null;
/** The Manifold module once loaded, else null (the older mesh booleans are used). */
export const manifold = () => wasm;
export function loadManifold() {
  if (loading) return loading;
  const base = new URL('../../vendor/manifold/', import.meta.url).href;
  loading = (async () => {
    let m, bin;
    if (globalThis.process?.versions?.node && base.startsWith('file:')) { const fs = globalThis.process.getBuiltinModule('fs'); /* not import('node:fs'): the app's one-file build would try to bundle it */ m = await import(/* @vite-ignore */ base + 'manifold.js'); bin = fs.readFileSync(new URL(base + 'manifold.wasm')); }
    else { const get = async (name, how) => { const r = await fetch(base + name); if (!r.ok) throw new Error(`${name}: ${r.status}`); return r[how](); }; const [js, w] = await Promise.all([get('manifold.js', 'text'), get('manifold.wasm', 'arrayBuffer')]); const url = URL.createObjectURL(new Blob([js], { type: 'text/javascript' })); m = await import(/* @vite-ignore */ url); URL.revokeObjectURL(url); bin = w; }
    const W = await m.default({ wasmBinary: bin, locateFile: (f) => base + f }); /* locateFile: it names the file even when handed the bytes, and from a blob: address that failed */ W.setup(); wasm = W; return W;
  })().catch((e) => { console.warn('Manifold not available, using the older mesh booleans:', e); wasm = null; return null; });
  return loading;
}
