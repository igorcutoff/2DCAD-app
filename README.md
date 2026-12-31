# 2DCAD

An installed CAD/CAM app for the iPad, the Mac and Windows: sketch a part, model it in 3D, put parts together in assemblies, make
the 2D drawing, and write the G-code to cut it. The same app and the same files on all three.

- **Exact solids.** Parts are built with OpenCascade, a real B-rep geometry engine, not with triangle meshes.
- **History-driven.** Every sketch and feature stays editable in the tree, with parameters and formulas.
- **A familiar workflow.** Ribbon tabs, a feature tree and property panels, in the style of SOLIDWORKS. The code, icons and
  artwork are original; 2DCAD is not connected with or endorsed by Dassault Systèmes.
- **Works offline**, with files on your own disk, iPad or cloud folder.

**Status: beta.** It is free (MIT licence) and made by one person, and until now only that person
has used it, on their own computers. Expect faults, keep copies of your work, and check what matters with another program. Please
report what goes wrong under **Issues**, with the file if you can share it.

2DCAD is free. If it helps you, you can [buy me a coffee](https://buymeacoffee.com/igorcutoff).

**Not tried yet:**

- the G-code on a real machine;
- a real Intel Mac (only its engine, on an Apple silicon Mac that imitates one).

## Get the app

Download it under [Releases](https://github.com/igorcutoff/2DCAD-app/releases):

| Computer | File | The first time you open it |
|---|---|---|
| Mac (Apple silicon; Intel not tried yet) | `2DCAD-Mac-<number>.pkg` | The installer is not signed by an Apple developer account, so the Mac says "Not Opened" and "Apple could not verify" it. Click Done (not Move to Bin), then allow it in System Settings > Privacy & Security > Open Anyway |
| Windows 10 and 11 | `2DCAD-Windows-<version>.exe` | The installer is not signed, so a blue window says "Windows protected your PC": click More info, then Run anyway. If Defender names a virus or a trojan, do not install it and tell us under Issues |

On the first start 2DCAD downloads its geometry engine once, from
[2DCAD-engine](https://github.com/igorcutoff/2DCAD-engine); after that it works offline.

2DCAD also runs on the iPad, but Apple allows that only through the App Store, where it is not available yet.

**Before you cut anything:** the G-code from 2DCAD has not been run on a real machine yet. Read every program, simulate it and
run it in the air first, with your hand on the stop button. 2DCAD comes without any warranty.

## What it does

### Sketch

| Group | Tools |
|---|---|
| Sketch | Sketch / Exit Sketch, 3D Sketch (lines on XY/XZ/YZ, Tab switches plane) |
| Dimensions | Smart (aligned/horizontal/vertical by cursor placement, length, distance, point–line, parallel lines, angle, radius, diameter, ellipse axis), Horizontal, Vertical, Baseline, Ordinate, Path Length (driven). Redundant dimensions prompt "Make driven?"; Modify box with expressions (`=25/2`, `1in`) |
| Entities | Line, Centerline, Midpoint Line; Corner/Center/3-Point Corner/3-Point Center Rectangle, Parallelogram; Straight, Centerpoint Straight, 3-Point Arc and Centerpoint Arc Slots; Circle, Perimeter Circle; Centerpoint, Tangent and 3-Point Arc; Polygon (inscribed/circumscribed); Spline, Style Spline, Equation Driven Curve (explicit/parametric); Ellipse, Partial Ellipse, Parabola, Conic (Rho); Sketch Fillet/Chamfer; Text; Point; Plane (reference) |
| Tools | Trim (power trim, corner, inside, outside, to closest), Extend, Split; Convert Entities (edges, faces, other sketches; stay associative to model edges), Intersection Curve, Silhouette Entities; Offset Entities (reverse, chain, bi-directional, base construction, dimension), Offset On Surface (planar faces); Mirror, Dynamic Mirror; Linear and Circular Sketch Pattern; Move, Copy, Rotate, Scale, Stretch |
| Relations | Display/Delete, Add Relation (horizontal, vertical, coincident, midpoint, collinear, parallel, perpendicular, equal, concentric, coradial, tangent, symmetric, intersection, fix, merge), Fully Define Sketch |
| Other | Sketch Picture, Group / Explode blocks, Copy / Paste, Fit Spline, Repair Sketch, Quick Snaps (point, center, midpoint, quadrant, intersection, nearest, H/V, grid), Rapid Sketch, Instant2D, Shaded Sketch Contours, Move/Copy Bodies, construction toggle |

Snaps and relations appear while drawing, and any dimension takes a formula. Geometry is blue (under defined), black
(fully defined) or red (over defined).

### Features

- **Bosses and cuts:** extrude, revolve, sweep, loft and boundary, with end conditions, draft and thin features.
- **Holes, threads and knurls:** Hole Wizard; cosmetic and modelled ISO metric threads; cosmetic and cut DIN 82 knurls.
- **Shaping:** fillet, chamfer, shell, rib, draft, wrap (emboss, deboss, scribe), intersect, move / copy bodies.
- **Patterns:** linear, circular, mirror, curve driven, sketch driven, table driven and fill.
- **Reference geometry and curves:** planes, axes, points, coordinate systems, center of mass, split line, projected and
  composite curves, curves through points, helix and spiral.
- **Editing:** Instant3D, rollback, freeze bar, suppress, reordering features, Undo and Redo.

### Drawings

Standard, model, projected, detail and break views with hidden lines removed; dimensions that follow the model, with
tolerances; several sheets, first or third angle, a title block. Saves as vector PDF and DXF.

### Evaluate

Measure, Mass Properties, Section View with up to three planes, and Performance Evaluation.

## Assemblies

File > New > Assembly, or File > Make Assembly from Part. Assemblies save as `.2dasm`. A part that has a file of its own is linked to it; the others are kept inside the assembly. Parts open from their saved solids and are built only when they change.

1. **Insert Components:** pick a part from the list or Browse to a `.2dcad` or STEP file. The first component goes to the origin and is fixed; later ones are placed with a click or tap.
2. **Mate:** pick two faces, edges, vertices or planes. The components move as a preview, the likely mate is chosen for you, and OK adds it. Pressing OK with nothing selected closes the manager.
3. **Move:** with a mouse, left-drag moves and right-drag rotates a floating component. On touch, open Move Component or Rotate Component first, then drag with a finger. Mates limit where it can go.

**Advanced Mates** are in the same manager. Choose the type, then fill its selection boxes; a tap or a click fills the active box.

- **Distance Limit, Angle Limit:** a start value, minimum and maximum. Dragging stops at the bounds.
- **Symmetric:** a plane, then two like entities.
- **Width:** two planar faces, or one cylindrical face or axis, for each set. Centered, Free, Dimension or Percent.
- **Path Mate:** a vertex and contiguous edges, with optional Follow Path and Up Vector.
- **Linear/Linear Coupler:** a direction on each component, optional reference components, a ratio and Reverse.
- **Profile Center:** two rectangles, circles or regular polygons, or two straight edges. It can be offset, reoriented or, for circles, rotation-locked.

The tree shows `(f)` fixed, `(-)` under defined with its DOF count, and `(+)` over defined. A long press opens the context menu on touch. Edit Part in place, Interference Detection, Reference Dimension, Bill of Materials, Measure, Mass Properties and Section View work on the assembly.

See [ASSEMBLY_DESIGN.md](ASSEMBLY_DESIGN.md) for scope and design.

## CAM

G-code for a 3-axis router or mill from sketches and flat faces: Facing, Part, Hole, Pocket, Engraving and Drill. With
stock and materials, suggested feeds and speeds, a tool list, simulation, and presets for GRBL, Mach3, Mach4, LinuxCNC
and Fanuc.

**Check every program before cutting:** simulate it and air-cut it first. Nothing in the app checks for clamps or
fixtures. See [CAM_DESIGN.md](CAM_DESIGN.md).

## Files

| Type | Open | Save |
|---|---|---|
| 2DCAD part (`.2dcad`) and assembly (`.2dasm`) | yes | yes |
| STEP (AP214, AP242) | yes | yes |
| STL | yes, as a mesh part to measure, cut and join, with an STL tab to repair, change and convert it to an exact solid | yes |
| DXF | yes, as a sketch to extrude | yes, from faces, edges, views and drawings |
| PDF, G-code | no | yes |

A saved part keeps its finished solids, so it opens at once instead of being rebuilt, and also its last saved versions.

## AI agents

An AI agent can work in the 2DCAD you have open, through an MCP server that comes with the app: read the model, draw
sketches, add features, build assemblies, export, and set up CAM. You see each change as it happens and can undo it.
It is off until you turn it on in **Tools > Agent Access**. See [agent/README.md](agent/README.md).

## Touch and Apple Pencil

Finger: tap = select (taps add to the selection; tap empty space to clear) · drag = rotate · drag on a handle,
sketch geometry or inside a sketch tool = drag/draw · two-finger drag = pan · pinch = zoom · long-press =
right-click menu · double-tap = double-click (ends a line chain, edits a dimension).
Apple Pencil / pen: works like a precise mouse — tap = click, drag = draw / move geometry / box select, hover =
highlight (Pencil hover), double-tap = double-click; use fingers to navigate at the same time.
Pick and snap distances grow for fingers (×2.4) and pens (×1.4).

## Mouse and keys (SOLIDWORKS defaults)

Middle-drag rotate · Ctrl+middle pan · Shift+middle zoom · wheel zoom at cursor · F zoom to fit ·
Space orientation dialog · Ctrl+1…7 standard views, Ctrl+8 Normal To · arrows rotate, Ctrl+arrows pan,
Alt+arrows roll · Enter repeats the last command · Esc cancels · S shortcut bar · Ctrl+Z/Y undo/redo ·
Ctrl+B rebuild · Delete deletes. In a sketch: double-click ends a line chain, drag under-defined geometry,
double-click a dimension to edit it. Double-click a feature face to show its dimensions; click one to edit.

## Parameters

Features ribbon (after Instant3D) or Tools > Parameters: name values and formulas such as `width = 60` and `height = width/2`. In any dimension or feature value box, type a name or formula, or press the f button beside it. Linked boxes show the formula on green, linked sketch dimensions show a sigma, and typing a plain number removes the link. Parameters save with the part. Stored in `doc.params`, `f.p.exprs` and `dim.expr`; see `src/doc/params.js`.

## Known limits

- STEP keeps exact solids both ways. Only a body the exact engine could not build is exported as small flat facets; the
  app says so. An assembly is exported as one part with all its solids. DWG is not supported.
- Fillets have a constant radius. Loft and Boundary have no guide curves, and Boundary builds the same solid as Loft.
- Threads are ISO metric only.
- Not made yet: surfaces, sheet metal, weldments, Variable Pattern, Advanced Hole, and in assemblies component patterns,
  mirror, exploded views and motion studies.

## For developers

### Run from source

```bash
python3 serve.py 5177
```

Then open http://127.0.0.1:5177/ (add `?fresh=1` to ignore the autosaved part). There is no install step; opening
`index.html` straight from disk does not work, because ES modules need a server. This browser version is for development and testing, as is
the whole app in one file, `2DCAD.html`, which `tooling/mac-build/build-portable.mjs` makes. After changing anything the build
worker uses, `build-worker.js` must be made again with `tooling/mac-build/build-portable.mjs`.

### How it is put together

Plain JavaScript modules with three.js for the view. Geometry runs off the screen's thread, in a worker, on one of two
builds of OpenCascade: WebAssembly (the iPad, the Portable file, and as the fallback) or native (the faster one, used by
the Mac and Windows apps, which download it once from
[2DCAD-engine](https://github.com/igorcutoff/2DCAD-engine)).

| Folder | Holds |
|---|---|
| `src/sketch` | Sketch model, constraint solver, tools |
| `src/doc` | Features, history and rebuilds, parameters, saved solids |
| `src/geom` | The geometry engine's functions, native and WebAssembly |
| `src/worker` | The build worker |
| `src/asm`, `src/cam`, `src/drawing` | Assemblies, CAM, drawings |
| `src/view`, `src/ui` | The 3D view; ribbon, tree, panels, icons, touch |
| `src/io`, `src/agent` | File formats; Agent Access |
| `tooling` | A copy of the sources that build the native engine and the Mac, iPad, Windows and Portable apps |

[ASSEMBLY_DESIGN.md](ASSEMBLY_DESIGN.md) and [CAM_DESIGN.md](CAM_DESIGN.md) hold the design of those two.


## Third-party files

`vendor/` holds the libraries 2DCAD uses, each with its licence beside it: OpenCascade (`occt-kernel`, the exact engine, and `occt`,
the STEP reader), Manifold with Clipper2, three.js with `three-mesh-bvh` and `three-bvh-csg`, Clipper with JSBN, opentype.js with
tiny-inflate, and 12 fonts. All are unchanged, except one line in `three-mesh-bvh.js` marked `2DCADCAM patch`. The full list, with
the native engine's libraries, is in Help > About 2DCAD.

## Contributors

- **[igorcutoff](https://github.com/igorcutoff)**: idea, design and decisions, icons, testing.
- **[Claude](https://claude.com/claude-code)** (Anthropic's AI, through Claude Code): code, tests and documentation. It is the
  author or co-author of the commits.

## Licence

MIT, see [LICENSE](LICENSE). The libraries inside keep their own: [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).
