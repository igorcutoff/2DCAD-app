# Free software inside 2DCAD

2DCAD's own code is under the MIT licence ([LICENSE](LICENSE)). It uses the software below, each under its own licence. The full
texts are beside each library in `vendor/`, and all of them are in the app under **Help > About 2DCAD**.

## In the app

| Part | Licence | Source |
|---|---|---|
| OpenCascade (OCCT) 8.0.1, WebAssembly build `replicad-opencascadejs` 1.2.1 | LGPL 2.1 with the Open CASCADE exception | [OCCT V8_0_1](https://github.com/Open-Cascade-SAS/OCCT/tree/V8_0_1); how it is built: [opencascade.js v3.1.0](https://github.com/taucad/opencascade.js/tree/v3.1.0), [replicad](https://github.com/sgenoud/replicad/tree/5e4ad9bb5a35bb9ae0571e91c25fa1897ba0570c/packages/replicad-opencascadejs) |
| occt-import-js 0.0.23, on OpenCascade 7.6.1 | LGPL 2.1; OpenCascade with its exception | [occt-import-js 0.0.23](https://github.com/kovacsv/occt-import-js/tree/0.0.23), [OCCT V7_6_1](https://github.com/Open-Cascade-SAS/OCCT/tree/V7_6_1) |
| Manifold 3.5.5 | Apache 2.0 | https://github.com/elalish/manifold |
| Clipper2, inside Manifold | Boost 1.0 | https://github.com/AngusJohnson/Clipper2 |
| three.js, three-mesh-bvh (one line changed, marked `2DCADCAM patch`), three-bvh-csg | MIT | https://threejs.org, https://github.com/gkjohnson |
| Clipper (clipper-lib) | Boost 1.0 | http://www.angusj.com |
| JSBN by Tom Wu, inside Clipper | JSBN licence | http://www-cs-students.stanford.edu/~tjw/jsbn/ |
| opentype.js, with tiny-inflate | MIT | https://github.com/opentypejs/opentype.js, https://github.com/foliojs/tiny-inflate |
| Emscripten's runtime, inside the WebAssembly files | MIT | https://emscripten.org |
| 12 font families | SIL Open Font License 1.1 | `vendor/fonts/LICENSES.txt` |

The OpenCascade files are unchanged and separate in `vendor/`, so you can replace them with your own build.

## In the native engine (Mac and Windows, a separate download)

From [2DCAD-engine](https://github.com/igorcutoff/2DCAD-engine). All the texts are in [ENGINE-LICENCES.txt](ENGINE-LICENCES.txt).

| Part | Licence |
|---|---|
| OpenCascade (OCCT) [8.0.1](https://github.com/Open-Cascade-SAS/OCCT/tree/V8_0_1) | LGPL 2.1 with the Open CASCADE exception |
| OCP (`cadquery-ocp` 8.0.1.1.0), with pybind11 and RapidJSON | Apache 2.0; BSD; MIT |
| Python 3.12, with OpenSSL, SQLite, libffi, bzip2, XZ Utils, zlib, Zstandard, mpdecimal, Expat, libedit, ncurses, libuuid, Berkeley DB, Tcl/Tk and pip | PSF; each its own |
| numpy 2.5.5, with OpenBLAS and LAPACK | BSD 3-Clause; each its own |
| VTK 9.6.2, with KWSys, DICOMParser, MetaIO, Verdict, token, Expat, {fmt}, glad, KISS FFT, Loguru, LZ4, XZ Utils, pugixml and scnlib | BSD 3-Clause; each its own |
| Picture and font libraries that come with OCP: FreeImage 3.18.0, LibRaw, FreeType, libjpeg-turbo, libpng, libtiff, libwebp, OpenJPEG, OpenJPH, OpenEXR, Imath, jxrlib, LERC, Little CMS, libdeflate, {fmt}, XZ Utils, zlib, Zstandard, libc++ | each its own |
| Microsoft Visual C++ runtime (Windows) | Microsoft's redistributable terms |

This software is based in part on the work of the Independent JPEG Group. Portions of this software are copyright (c) The FreeType
Project (https://freetype.org). This software uses the FreeImage open source image library, under the FIPL, version 1.0; see
http://freeimage.sourceforge.net.

## In the iPad app's own engine

OpenCascade 8.0.1 (LGPL 2.1 with exception), Python 3.13 (PSF, built by https://github.com/beeware/Python-Apple-support), numpy
and pybind11 (BSD). How it is put together: `tooling/native-engine/ipad/`.
