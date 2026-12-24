# Native engine (performance plan, phase 1)

Native 64-bit OpenCascade for Windows and the Mac, as decided by the owner on 2026-12-15 (`handover-notes/performance-plan.md`).
Written on the Mac (the Mac session writes all the code); the Windows session runs it and measures on the PC.

## Setup (Mac, done 2026-12-15)

Everything lives outside Google Drive, in `~/2DCADCAM-native` (about 1 GB, nothing else on the Mac changed):
- `bootstrap/`: a small Python 3.9 environment (the Mac's own python3) holding `uv`;
- `python/`: Python 3.12.16 installed by uv;
- `env/`: the engine's environment: **cadquery-ocp 8.0.1** (OpenCascade 8.0, the same generation as today's WebAssembly engine, which reports 8.0), numpy, vtk;
- `cases/`: recorded operations (below).

To set it up again (Mac or Windows, adjust paths):
```
python3 -m venv ~/2DCADCAM-native/bootstrap && ~/2DCADCAM-native/bootstrap/bin/pip install uv
UV_PYTHON_INSTALL_DIR=~/2DCADCAM-native/python ~/2DCADCAM-native/bootstrap/bin/uv python install 3.12
UV_PYTHON_INSTALL_DIR=~/2DCADCAM-native/python ~/2DCADCAM-native/bootstrap/bin/uv venv --python 3.12 ~/2DCADCAM-native/env
VIRTUAL_ENV=~/2DCADCAM-native/env ~/2DCADCAM-native/bootstrap/bin/uv pip install cadquery-ocp
```
(uv also drops a `python3.12` link in `~/.local/bin`; it is not needed and was removed on the Mac.)

On Windows (PowerShell; done on the PC 2026-12-15 in `%USERPROFILE%\2DCADCAM-native`, outside Google Drive):
```
python -m venv $env:USERPROFILE\2DCADCAM-native\bootstrap
& $env:USERPROFILE\2DCADCAM-native\bootstrap\Scripts\pip.exe install uv
$env:UV_PYTHON_INSTALL_DIR = "$env:USERPROFILE\2DCADCAM-native\python"
& $env:USERPROFILE\2DCADCAM-native\bootstrap\Scripts\uv.exe python install 3.12
& $env:USERPROFILE\2DCADCAM-native\bootstrap\Scripts\uv.exe venv --python 3.12 $env:USERPROFILE\2DCADCAM-native\env
$env:VIRTUAL_ENV = "$env:USERPROFILE\2DCADCAM-native\env"
& $env:USERPROFILE\2DCADCAM-native\bootstrap\Scripts\uv.exe pip install cadquery-ocp
```
(uv also drops `python3.12.exe` in `%USERPROFILE%\.local\bin`; it is not needed and was removed on the PC.)
The engine's Python is then `%USERPROFILE%\2DCADCAM-native\env\Scripts\python.exe`.

## Mac mini (2026-12-18)

Set up again on the Mac mini with the commands above, into `~/2DCADCAM-native` (1.0 GB): Python 3.12.16, **cadquery-ocp 8.0.1.1** (OpenCascade 8.0, a newer build of the same release as the MacBook's 8.0.1), numpy 2.5.5, vtk 9.6.2. uv's `~/.local/bin/python3.12` link was made again (not needed).

## The native engine (performance plan 2.D)

- `engine/kernel_native.py`: `app/src/geom/kernel.js` ported to Python export by export, call for call, so a part comes out the same with the same face names. Ported: `booleanExact` (with its checks, sliver closing, face naming and merging).
- `tools/bench-record.mjs`: rebuilds a part in today's engine and saves every call of a ported export (inputs as binary BREP with their face names, options, result) through the `__exactBench` hook in kernel.js.
  `cd app/tests && F=<part.2dcad> OUT=~/2DCADCAM-native/bench/<name> node --import ./loader.mjs --import ./kernel-on.mjs ../../native-engine/tools/bench-record.mjs`
- `tools/bench-suite.mjs`: the same for a whole test suite (every call its tests make, named by test; `MAX` calls, default 400). `tools/bench-hook.mjs` is the recorder both share.
  `cd app/tests && OUT=~/2DCADCAM-native/bench/suites/<suite> node --import ./loader.mjs --import ./kernel-on.mjs --import ../../native-engine/tools/bench-suite.mjs <suite>.test.mjs`
- `tools/bench.py`: runs those calls natively (one core, or `--parallel`) and compares volume, faces matched by area and centre, and face names (S1, S2).
  `~/2DCADCAM-native/env/bin/python tools/bench.py ~/2DCADCAM-native/bench/<name> [--parallel]`
- `engine/server.py`: the engine process (2.D.2): `kernel_native.py` behind a local HTTP server, solids by id, token in a file (default `~/2DCADCAM-native/engine-token`). `app/src/geom/native.js` is the client; `app/tests/native-bridge.test.mjs` tests both.
  `~/2DCADCAM-native/env/bin/python engine/server.py [--port N] [--token-file F] [--parallel]`
- `tools/engine-memory.py`: the process's memory over repeated work (an intake manifold's booleans N times, freed after each).
- Python note: never `list()` an OpenCascade list (`Modified()` and the like): it took 3.4 ms a list; `kernel_native.list_of` reads it with First/RemoveFirst in a microsecond.

## Tools

- `tools/record.mjs`: rebuilds a part with today's engine and saves every exact boolean and fillet over 50 ms as BREP files plus `cases.json` (time, result volume). Uses the `globalThis.__exactRecord` hook in `app/src/geom/kernel.js` (runBoolean, filletOnce), which does nothing unless a test sets it.
  `cd app/tests && F=<part.2dcad> OUT=~/2DCADCAM-native/cases/<name> node --import ./loader.mjs --import ./kernel-on.mjs ../../native-engine/tools/record.mjs`
- `tools/replay.py`: runs the same operations in native OpenCascade, one core and in parallel mode, compares volumes and validity, times reading the BREP; writes `replay.json`.
  `~/2DCADCAM-native/env/bin/python native-engine/tools/replay.py ~/2DCADCAM-native/cases/<name>`
  Windows: `%USERPROFILE%\2DCADCAM-native\env\Scripts\python.exe native-engine\tools\replay.py %USERPROFILE%\2DCADCAM-native\cases\<name>`; peak memory is the peak working set there (ru_maxrss on the Mac).

Results go in the plan (phase 1.3 and Part 5).

### More ports (2026-12-18)
`kernel_native.py` also has touchesExact, isValidExact, boxExact, volumeOf, planeOfFace, exactRefs, circlesOf (`QUERIES`) and filletExact with splitHoles and filletLocal (`SOLID_CALLS`). `bench.py` runs both kinds and reports a solid as same, **close (free-form)** or different; close means same faces and names but a spline blend approximated slightly differently (the WebAssembly build against the native one), and is never counted as same. The server answers `filletExact` (edges as their places in `edges_of`, the same order as kernel.js `benchEdges`) and `ask` (the questions).
The recorder saves each call's inputs just before it runs (OpenCascade can change a solid it works on, so a copy saved earlier can fillet differently). Compared 2026-12-18: OpenCascade 8.0, 7.9.3 and 7.8.1 give the same results; 7.8 cannot read today's saved solids and 7.9 is slower, so 8.0 is kept (`env`); the 7.9 and 7.8 installs were deleted after the comparison (the owner, 2026-12-18). 8.0.1.1 is the newest cadquery-ocp on PyPI.

### Shell and copies (Phase 3, 2026-12-19)
Also ported: shellExact (with refaceLoose), shellRecut (walls round the last cuts) and transformExact (Mirror and Pattern copies of bodies). kernel.js sends a shell's inner-wall names as a table (each face id with its innerId), a copy's new face names in face order, and shellRecut's solids as [part before the cuts, part, tools...]. Not native on purpose: projectExact (drawing views), commonSolid / commonMesh (Interference Detection, the cut preview's removed piece).

The engine measures a new solid as it sends it back (volume, box, looseness) only up to 2,000 faces (`server.py BIG`); a bigger one when asked. `NATIVE_TIMING=1` prints each call's time and each new solid's steps on stderr.

### Every export an intake manifold needs (2026-12-18)
Also ported: edgeBetween (its answer is the edge's place among the solid's edges, which filletExact and chamferExact take), chamferExact, meshExact (retighten, meshFine), extrudeExact, revolveExact, loftExact, sweepExact, threadExact, knurlExact (from plain profile data: kernel.js `profilePieces`, built by `face_from_pieces`) and exactFilletPicks. kernel.js `profilePieces` is the app's side and `faceFromPieces` the engine's. The server answers `make` (extrude, revolve, loft) and `mesh`. The bench compares meshes per face and reports curved faces cut into triangles differently as close.

### Where the meshing time goes (2026-12-18)
`tools/mesh-timing.py <bench folder> [--clean] [--numpy] [--parallel]` runs every meshExact call of a recording with a clock on each part: mending, OpenCascade's meshing, and the two Python steps (points read out, triangles gathered). It also counts the faces that came with a triangulation in the saved solid. `--clean` removes those first, `--numpy` tries the triangle step in numpy, `--parallel` meshes the whole solid on all cores. Results go to `mesh-timing*.json` in the folder.
Mac mini, an intake manifold (mp06i): today 5.39 s; native 4.44 s = mend 0.06 + OpenCascade 2.61 + Python points 0.89 + Python triangles 0.88. 2,433 of 2,983 faces came with a triangulation (made earlier in the rebuild and kept in the solid, as in the app). With `--clean` OpenCascade takes 5.08 s (native 6.90 s); with `--parallel` 2.08 s (native 3.93 s). numpy saves only 0.24 s, since reading the points dominates.
Since 2026-12-18 the native mesh read-out uses OpenCascade's binary STL writer and numpy (`gather_mesh`), and parallel mode meshes the whole solid on all cores. Mac mini, an intake manifold: native meshExact 3.07 s on one core, 2.60 s in parallel mode (today 5.39 s); bench results unchanged.
Since Windows' run the same day: one STL file per solid (StlAPI_Writer), not one per face, because on Windows each newly written file costs about 5.5 ms to read back. Mac mini, an intake manifold: read-out 0.21 s.

### Started with the app (2026-12-18)
`app/serve.py` starts `engine/server.py` (parallel mode, `--exit-with-stdin`) where the engine is installed, and passes the page's calls on at `/api/engine/call`, adding the secret itself; `/api/engine/info` tells the page whether it is ready. `serve.py --no-engine` leaves it off. Test: `app/tests/native_serve_test.py` (6). The Mac and Windows apps' own servers do not start it yet (Phase 6).

## A whole part on the native engine (plan 2.D.5)

`tools/native-build.mjs` builds a part with today's engine, then with the native engine as Help > Native Engine does, and compares them body by body (volume, face names, meshes). A part that leaves the native engine is built again in the browser engine, as the build worker does, and says which export sent it back.

    cd app/tests && F=<part.2dcad> PARALLEL=1 node --import ./loader.mjs --import ./kernel-on.mjs ../../native-engine/tools/native-build.mjs

### Checking a part closely, and call times
- `tools/native-drift.mjs` (F=<part>, SAVE=<folder>): the volume after every feature both ways, and the last build's solids saved; `python tools/native-drift.py <folder>` measures them precisely (`--json`: precise volume, centre of mass and every face's area, as `native-build.mjs` uses). The app's quick volume of curved blends moves with how surfaces are stored; the precise measures tell the real difference. (Subtracting one solid from the other was dropped: on Windows it gave up on identical solids.) `native-build.mjs` does this by itself when quick volumes differ.
- `python tools/call-latency.py`: 300 calls straight to the engine and through serve.py, new connection each and one kept-open, in ms.

## A big solid's time, piece by piece (2026-12-19)

`tools/knurl-timing.py <bench folder>` takes the recorded solid with the most faces (Knurl Cut Bar: 9,828) and times the
native engine's work on it after making it: mend, the parts of the mesh (vertex box, surface-type loop, free-form faces
face by face or in one call, the rest), the triangles read out, and the three measurements the app asks for after each
build (volume and centre, area, exact box). Since then the server keeps a solid's measurements with it, and kernel_native
meshes free-form faces and tori in one call per group (all cores in parallel mode; the same triangles).
