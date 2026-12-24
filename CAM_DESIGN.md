# CAM tab: design note

The CAM tab turns sketches and flat faces into milling toolpaths and G-code for a 3-axis router or mill. The workflow follows Estlcam CAM 13, which was studied by using it and by reading the program it wrote for a test drawing. All code and icons here are original, and no Estlcam file or code is used.

## What Estlcam does, as observed

- **Layout:** tools on the left (Part, Hole, Engraving, Carve, Drill, Text, Zero, Preview), a tool table at the top right, and the selected object's values at the bottom right.
- **Workflow:** choose an operation, click a shape, and repeat. Preview asks for a cutting depth, then shows the order, the time and a playback.
- **Order:** inside work first and the part last, so it is not cut loose too early.
- **Tool values:** diameter, depth per pass, ramp angle, XY feed, Z feed, spindle speed.
- **Moves:** rapid to the clearance height, rapid to 0.5 mm above the stock, feed to Z0, then ramp down along the path. Each depth is one lap, and the last ramp's wedge is cut once more at full depth.
- **Direction:** conventional by default, so outsides run counter-clockwise and holes clockwise.
- **Pockets:** rows at 75 % of the tool diameter with the tool ramping along the first row, then a wall pass.
- **Drilling:** pecks one depth step at a time, retracts above the stock, and rapids back to 0.5 mm above the last depth.
- **Also in Estlcam, not built here:** Carve, Text, Thread, helical drill, chamfer, lead-ins, overcuts, manual tab and start point placement, biscuit dowels, inlay, the 3D stock preview, and machine control.

## What is built

| Operation | Behaviour |
|---|---|
| Part | Outside a closed shape by the tool radius, rounded outside corners, optional holding tabs and finishing allowance |
| Hole | Inside a closed shape by the tool radius, same options |
| Pocket | Linear or contour clearing, stepover %, islands, finishing allowance. Several shapes in one operation are cleared one after another. Contour: where the next ring would collapse to a line (a narrow part of the pocket), whatever the rings miss is traced as extra laps, so no ridge is left; only corners a round tool cannot reach stay (fixed 2026-12-12, Test 11) |
| Engraving | On the line, or to its left or right. An open line ramps down along its start, comes back to the start at depth, then runs the whole line, so the start is cut to depth too. Picking several segments of one chain gives that chain once, not once per segment (fixed 2026-12-12, Test 11) |
| Drill | Pecks at circle centres and points, or at holes in the model picked by a round wall or edge, starting where the hole opens |

Also: Tool List, CAM Setup (heights, climb milling, work zero, program text, arcs on or off), Simulate (playback, time, rapids, order) and Save G-code. Operations appear in the tree, can be edited and deleted, and follow sketch changes because they store references rather than coordinates. They save with the part and take part in undo.

## How it maps onto the code

| Piece | File | Notes |
|---|---|---|
| Toolpaths | `src/cam/toolpath.js` | Pure geometry with no three.js or DOM. Offsets use Clipper (`vendor/clipper.module.js`, Boost licence). |
| G-code | `src/cam/gcode.js` | Fits polylines back into G02/G03 within 0.01 mm. Time estimate assumes rapids of 3000 and 1500 mm/min. |
| UI | `src/ui/cam.js` | Commands, panels, tree, drawing, simulation. |
| Hooks | `app.js`, `ribbon.js`, `tree.js`, `doc.js` | Small: tab layout, draw call, tree call, `cam` in the saved file. |

## Coordinates

The plane of the first operation is the machine's XY plane, and Z0 is the stock top on that plane. Other operations must face the same way, and a selection on a parallel plane starts at that plane's height. Work zero defaults to the sketch origin, and CAM Setup can move it.

## Decisions worth checking later

- **Safety:** nothing checks for collisions with clamps or stock, and nothing checks that a cut fits the tool's flute length. Air-cut first.
- **Stock (2026-12-12), the first CAM step:** the Stock button opens the CAM tab; the operation buttons stay greyed until a stock is set (documents that already had operations keep working without one, as before). Code: `src/cam/stock.js` (pure maths) and `CamUI.openStock/stockGeo/jobFor/drawStock`.
  - **Block** (a piece bigger than the part: offsets on +X, -X, +Y, -Y, top and bottom of the part's bounding box, or a fixed size centred on it with its top a set height above the part) or **Sheet** (plywood, sheet metal, plate at thickness: the part's own box). With no solid body the stock is sized on the sketches, with a typed thickness below them.
  - **Material:** recorded, drawn in its colour and written in the G-code header, and it drives the suggested feeds and speeds.
  - **Feeds and speeds** (cam/stock.js `CUTTING`, `suggestFeeds`): starting data for a carbide end mill in each material (surface speed, chip load per tooth as a share of the diameter, depth per pass, ramp, plunge share). rpm = surface speed / (π × D), capped by the machine's top speed (and raised to its lowest speed); XY feed = rpm × flutes × chip load, capped by the machine's top feed; plunge feed a share of it. Tool List shows the suggestion for the selected tool and **Use Suggested Values** writes it into the tool; nothing changes on its own. Changing the material in Stock only reminds you with a message. CAM Setup > Machine holds top/lowest spindle speed and top feed (defaults 24000, 0, 5000; 0 = no limit). Tools have a Flutes field (default 2). "Other" has no data. **Limits are checked, not only suggested:** a tool used by an operation whose speed or feeds are outside CAM Setup > Machine is named in the Tool List, in a message after CAM Setup OK, in a Save G-code question (Cancel / Save Anyway) and as `(WARNING: …)` lines in the program header; the values are never changed silently. A lowest speed above the top speed is refused. The suggestion text follows edits while typing and says when the speed or the feed was held back. Agent: `cam_set_tool` `suggest`, `flutes`, `machine_max_rpm/min_rpm/max_feed`; `cam_status` lists each tool's suggestion; `cam_set_tool` answers `outside_machine_limits`, `cam_gcode` answers `warnings`.
  - **Up on the machine:** +Z, -Z, +Y, -Y, +X or -X, defaulting to the direction the part is thinnest in. Machine X is the world X (or Z), machine Y = up x X, so Y runs away from the front.
  - **Work zero (X0 Y0 Z0):** one of nine points on the stock (corners, edge middles, centre) or the part origin, on the stock top or bottom. The machine frame's origin is this point; Z0 is that level; the clearance height is above the stock top. CAM Setup's old Work Zero section is hidden once a stock is set.
  - **Facing:** a block taller than the part gets a Facing operation (on by default): a linear clearing of the whole block top, run 1 mm plus the tool radius past every edge, down to the part top. It always runs first. Without facing, an operation on the part's top face starts from the block top instead.
  - With a stock, a new Part, Hole or Drill operation offers the part's height as its depth (through the part); Pocket and Engraving offer the last depth used, at most the part's height. Unticking Facing in the open Stock panel hides the Facing toolpath at once. `cam_set_stock` (agent) starts on the part's thinnest direction as up, as the panel does.
  - The block is drawn see-through in the material's colour with an X/Y/Z marker at the work zero; the tree shows Stock first under CAM Operations.
- **Post processors (2026-12-12):** CAM Setup > Post Processor > Machine control picks a preset: **GRBL**, **Mach3**, **Mach4**, **LinuxCNC** or **Fanuc**. A preset fills the Program Output fields, which stay editable; an edited preset shows as **Custom**. New documents start on GRBL; documents made earlier keep their old output and show Custom. Presets live in `POST_PRESETS` in `src/cam/gcode.js`.
  - GRBL: G21 G90 G94 G17, 3 decimals, `.nc`. GRBL 1.1 has no tool changer, so a tool change is M05, a comment naming the tool, M00 (pause), M03.
  - Mach3 and Mach4: the usual safe start (G40 G49 G80; Mach4 also G54), `T<t> M06` with `G43 H<t>` for the first tool and each change, 4 decimals, `.tap`.
  - LinuxCNC: as Mach, plus `G64 P0.01` path blending, ends with M02, `%` at start and end, `.ngc`.
  - Fanuc: `%`, `O1000 (NAME)`, N10/N20 line numbers, all capitals, 3 decimals, G54, `G43 H<t> Z<clearance>`, coolant M08/M09, `G91 G28 Z0.` home before a tool change and at the end, M30.
  - Fields: start, end, tool change (placeholders `<s>` speed, `<t>` tool number, `<n>` tool name, `<f>` feed, `<c>` clearance), arcs, decimals, extension, line numbers, program number, `%`, capitals. The program body (G00/G01/G02/G03 with I J, F feeds, `( )` comments) is the same for all.
  - Not checked on real controllers: every preset was written from each controller's documented G-code, not run on a machine. Check a new program in the air first.
- **Assemblies:** the tab is shown greyed out there. Machining works on a part.
- **Edges (Pocket only):** a top or bottom edge gives the outline it lies on, and machining starts at the top of the wall, so both edges mean the same pocket. Islands are found only on the clicked edge's level. The machining side comes from the first operation, else from the face looked at straight on, else from the side with the most flat area.
- **Faces:** clicks on one face next to different recesses count as different shapes, and a pocket floor gives its own outline with its islands. A floor is treated as the height it sits at, so a floor chosen first becomes Z0. A face's loops come from the mesh, so curved outlines are as accurate as the tessellation, while sketch shapes follow their own sampling.
- **Sketch-based depth:** depth is relative to the plane, not to the model's height, so through cuts need the depth typed in.

## Tests

From `app/tests`, reference numbers come from Estlcam's output for the same drawing:

```bash
node --import ./loader.mjs cam.test.mjs
```
