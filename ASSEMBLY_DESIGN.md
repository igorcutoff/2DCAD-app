# Assembly mode: design note

This note covers how SOLIDWORKS (2022 era) assemblies work, what 2DCAD builds now, what comes later, and how it maps onto the code. The layout and workflow follow SOLIDWORKS; all code, icons and names of internals are original.

## How SOLIDWORKS assemblies work

- **Document:** a `.sldasm` file references its part files and stores component positions and mates. Parts stay separate files.
- **FeatureManager tree:** assembly name, History, Sensors, Annotations, Front/Top/Right Plane, Origin, then components as `Name<instance>`, then a **Mates** folder.
- **Prefixes on components:** `(f)` fixed, `(-)` under defined, `(+)` over defined, `(?)` not solved, and none when fully defined. A `(+)` or `(-)` also shows on the Mates folder when it holds problem mates.
- **Starting an assembly:** New Document > Assembly opens the **Begin Assembly / Insert Components** PropertyManager with Open documents and Browse. The first component lands at the origin and is fixed by default. Later components float and are placed with a click.
- **Moving:** Move Component and Rotate Component offer Free Drag, Along Assembly XYZ, Delta XYZ and To XYZ Position. A component can also be dragged directly in the graphics area, and only within the degrees of freedom its mates leave.
- **Mate PropertyManager:** one Entities to Mate box. After two picks, the system proposes a mate from the selection and moves the components as a preview. Invalid types are greyed out. Standard mates are Coincident, Parallel, Perpendicular, Tangent, Concentric, Lock, Distance and Angle, with Aligned/Anti-Aligned alignment. OK adds the mate and keeps the manager open for the next one.
- **Mate errors:** conflicting mates show `(+)` in the tree and What's Wrong explains them.
- **Assembly CommandManager tab:** Edit Component, Insert Components, Mate, Linear Component Pattern, Smart Fasteners, Move Component, Show Hidden Components, Assembly Features, Reference Geometry, New Motion Study, Bill of Materials, Exploded View, Interference Detection.
- **Interference Detection:** choose components, press Calculate, and each interference is listed with its volume.
- **Also in SOLIDWORKS:** Edit Part in context, exploded views, and BOM tables that count instances per part.

Sources: SOLIDWORKS Help pages [Mate PropertyManager](https://help.solidworks.com/2021/English/SolidWorks/sldworks/HIDD_NEW_ADD_MATE.htm), [FeatureManager tree in an assembly](https://help.solidworks.com/2021/english/SolidWorks/sldworks/c_featuremanager_design_tree_assembly.htm), [Fixing the position of a component](https://help.solidworks.com/2021/english/SolidWorks/sldworks/t_Fixing_the_Position_of_a_Component.htm), [Assembly toolbar](https://help.solidworks.com/2021/English/SolidWorks/Sldworks/r_Assembly_Toolbar.htm), [Insert Components/Begin Assembly](https://help.solidworks.com/2022/English/SolidWorks/sldworks/HIDD_DVE_INSERT_COMPONENT.htm) and [Detecting interferences](https://help.solidworks.com/2014/English/SolidWorks/sldworks/t_detecting_interferences.htm). Mate type, tree and toolbar behaviour was confirmed mostly on the 2021 pages rather than 2022. The default mate choice, direct dragging and keeping the Mate manager open come from general knowledge of the product and could not be confirmed against these pages.

## What is built now

- **Document:** Assembly is a new document type, chosen in the New Document dialog or with File > Make Assembly from Part. It saves as `.2dasm`.
- **Insert Components:** from `.2dcad` part files and STEP files, plus parts already in the assembly or open earlier in the session. It shows a ghost at the cursor and places on click. On touch, a tap places the part. The first component is fixed at the origin.
- **Tree:** components with `(f)`, `(-)` and `(+)` prefixes and a DOF count, their planes, origin and features, and a Mates folder. A long press opens the context menu on touch.
- **Component actions:** Fix/Float, Hide/Show, Rename, Delete and Appearance.
- **Move:** left-drag moves and right-drag rotates a floating component. A free component turns about its own centre. A component with one way left to turn (Concentric, or a plane mate) turns about that axis: facing the viewer it follows the cursor around the axis, and seen from the side a drag across the axis spins it. A fixed component, or one its mates leave no rotation, stays put and a message says why and what to do. Right-drag does nothing while a command other than Move/Rotate Component is open, and a message says to finish it first. The context menu opens only on a right-click without a drag. The Move/Rotate Component manager adds Along Assembly XYZ, Delta XYZ, To XYZ Position and rotation by delta. A finger drags a component only while this manager is open; otherwise a finger rotates the view. The Pencil drags directly.
- **Mates:** all eight standard types between planar and cylindrical faces, straight and circular edges, vertices, reference planes and origins. They have a live preview, greyed-out invalid types, alignment buttons and flip. They can be edited, suppressed and deleted. A mate that would over define the assembly is refused in the manager.
- **Advanced Mates:** Profile Center, Symmetric, Width, Path Mate, Linear/Linear Coupler, Distance Limit and Angle Limit. See the section below.
- **Status:** per-component DOF, an overall Fully/Under/Over Defined status in the status bar, and What's Wrong on mates.
- **Also working:** Interference Detection, Bill of Materials with CSV, undo/redo, autosave, and STEP/STL export of the positioned bodies. Measure, Mass Properties and Section View run on the assembly bodies.

## Advanced Mates

These were checked against the SOLIDWORKS Help pages for each type: [Advanced Mates](https://help.solidworks.com/2024/english/SolidWorks/sldworks/c_Advanced_Mates.htm), [Profile Center](https://help.solidworks.com/2020/english/SolidWorks/sldworks/t_profile_center_mate.htm), [Symmetry](https://help.solidworks.com/2024/english/SolidWorks/sldworks/t_symmetry_mate_swassy.htm), [Width](https://help.solidworks.com/2023/english/SolidWorks/sldworks/t_width_mates_swassy.htm), [Path](https://help.solidworks.com/2021/english/SolidWorks/sldworks/t_Path_Mate_SWassy.htm), [Linear/Linear Coupler](https://help.solidworks.com/2021/English/SolidWorks/sldworks/t_mates_linear-linear_coupler.htm) and [Limit](https://help.solidworks.com/2021/English/SolidWorks/sldworks/t_Limit_Mates_SWassy.htm). The pages are from 2020 to 2024, not all 2022.

| Mate | Selections | What it does here | DOF it removes | Where it differs from SOLIDWORKS |
|---|---|---|---|---|
| Distance Limit | Two entities, as for Distance | Start value, maximum, minimum, Flip Dimension. Keeps the same direction rule as Distance (two planes stay parallel). | Only the direction rows; the distance stays free inside the range | Minimum is 0 or more in the manager |
| Angle Limit | Two entities with a direction | Start, maximum, minimum, Flip Dimension | None; it only bounds motion | The angle has no sign, so a range around a hinge is measured from the reference faces on both sides (0 to 30 allows -30 to +30) |
| Symmetric | Plane or planar face, then two like entities | Points, lines, planes, cylinders and circles of equal radius mirror about the plane. Only the selected entities are related, not the whole component. | Point 3, plane 3, cylinder or line 4 | Spheres are not offered, because the kernel does not recognise spherical faces |
| Width | Two sets, each two planar faces or one cylindrical face or axis | Centered, Free, Dimension, Percent. Non-parallel (draft) faces use the plane bisecting them. Equal widths offer only Centered. | Planar tab: 3 (Free: 2). Cylinder tab: 2 | Non-parallel faces offer only Centered, not the angle forms of Dimension and Percent. At least one set must be planar. Each set must be on one component |
| Path Mate | Vertex, then contiguous edges | Free, Distance Along Path, Percent Along Path, Flip. Pitch/Yaw: Free or Follow Path (axis, flip). Roll: Free or Up Vector (axis, flip, a straight edge or planar face). The same axis cannot do both. | Free 2, along path 3, follow 2 more, Up Vector 1 more with follow (2 without) | Paths are model edges only, because an assembly has no sketches yet |
| Linear/Linear Coupler | One direction entity per component, optional reference components | Ratio entries and Reverse. Motion counts from where the components are when the mate is made or edited. | 1, shared by the two components | Motion is measured at the selected entity's point, so a component that also spins off that point adds to it |
| Profile Center | Two like profiles | Aligned/Anti-Aligned, Clockwise/Counterclockwise orientation, Offset, Lock Rotation for circles | Rectangle or polygon 6, circle 5 (6 locked), straight edge 5 | Lines up a rectangle with a rectangle and a circle with a circle, and refuses mixed shapes (the page does not cover this) |

**Limits of the mesh kernel:**

- **Profile Center:** outlines come from the mesh edges of a planar face. A rectangle may have filleted, chamfered or cut-off corners and internal cuts; a notch in a side is refused, as the Help describes. A corner treatment can reach up to 35% of the shorter side before it counts as a cut.
- **Profile Center on a cylindrical face:** the face stands for its closed circular end nearest the pick. A cylinder split into two faces has no full circular edge, so select a planar end face instead.
- **Path:** a curved edge is a chain of chords. The vertex follows those chords, so it is off the true curve by up to the chord error. Follow Path blends the tangent across joints. The vertex always goes to the nearest point on the path, so a path that doubles back close to itself can jump between branches during a drag.
- **Picking a vertex where two components touch:** a pick takes the first component with a vertex at that spot, except that Path Mate looks past the path's own component.

**Details the Help does not settle.** These are my reading of the pages:

- A single straight edge in Profile Center lines up midpoints and directions, and leaves the spin about that edge free.
- Percent in Width places the center of the narrower set that percent across the wider set's full width, so 50 is centered and 0 or 100 put its center on a wall.
- Limit mates count no freedom as removed by the range, even when a component rests on a bound, because it can still move back. A range with minimum equal to maximum counts as a fixed value.

**How it fits the solver:** a mate can now have any number of entities and reference components (`mateComps`), and connected groups and the Jacobian use all of them. A limit is a one-sided residual: zero inside the range, so a drag stops at the bound. `analyzeDof` leaves limit rows out, and treats a Free Path mate as the straight piece of path the vertex is on, so a joint in the path cannot add a false constraint. Selection rules are in `mateProblem`; outline recognition is in `src/asm/profile.js`.

## What comes later

These appear in the CommandManager but are disabled for now, except for the items that have no button:

- updating a component when its part file changes on disk
- in-context references while editing in place (sketching on, or converting edges of, another component)
- subassemblies
- exploded views
- linear and circular component patterns, and mirror
- Smart Fasteners
- assembly features and assembly reference geometry
- sketches in an assembly (no button yet)
- Collision Detection in Move Component (no button yet)
- Concentric's Lock Rotation option (no button yet)
- mechanical mates such as gear, cam, slot and hinge (no button yet)
- real `.sldasm` import, which depends on the `.sldprt` decision that is on hold

## How it maps onto the code

| Piece | File | Notes |
|---|---|---|
| Mate solver | `src/asm/solver.js` | No three.js or DOM. Levenberg-Marquardt per connected group of components, numeric Jacobian, angular residuals scaled to millimetres. Nudges off stationary points such as parallel faces asked to be perpendicular. |
| DOF analysis | `analyzeDof` in `solver.js` | Rank of the system's null space restricted to each component, so a part mated only to a free part still counts as free. |
| Assembly document | `src/asm/asmdoc.js` | `AssemblyDoc` offers the same surface as `PartDoc` (rebuild, undo, toJSON), so `App` holds either in `app.doc`. |
| Baking | `AssemblyDoc.bakeComp` | Each instance becomes world-space bodies with assembly-wide face ids, reusing the part's topology instead of recomputing it. Viewport picking, section view, measure and export then work unchanged. Only moved components are rebaked. |
| Interference | `src/asm/interference.js` | Shrinks one body slightly first, because mesh booleans on touching faces return slivers. |
| UI | `src/ui/asm.js` | Commands, tree, Insert, Move, Mate, Interference, BOM. Hooks in `app.js`, `ribbon.js`, `tree.js`, `commands.js`, `files.js` are small and guarded by `doc.isAssembly`. |
| Drag preview | `Viewport.setBodyOffsets` | Applies matrices to meshes during a drag or mate preview; the bodies are rebaked on release. Silhouettes are hidden until then. |

## Decisions worth checking later

- **Parts are embedded in the `.2dasm`, not referenced.** Safari and iPadOS have no file paths or File System Access, so an external reference could not be reopened there. The cost: editing a part file does not update an assembly, and instances share one embedded copy. File references can be added on platforms that allow them, using the embedded copy as a fallback.
- **Mates store entity geometry in part coordinates**, plus where it came from. This keeps mates solvable without rebuilding the part, but a mate will need re-resolving once parts can change. Paths and profiles are stored the same way, as a polyline and a center.
- **Undo snapshots leave most of the part library out.** They carry only parts that have parameters or were edited with Open Part, which keeps them small.
- **Open Part** (component right-click menu or its context toolbar) opens the embedded part in its own document window. When the assembly becomes the active window again, each changed part is copied back in (`Documents.syncInto` then `AssemblyDoc.updatePart`), as one undoable step. Every instance takes the change, and mates read their faces and edges again. An edge entity is found again by the two faces it lies between, nearest to where it was, because its place in the edge list shifts when the part changes. A mate whose face or edge is gone is left out of the solve and shows an error. Save on the opened part updates the assembly. If the part came from a file the app can still reach (a server or iPad token stored with the part, or a browser file handle kept for the session), Save and closing also offer to update that file.
- **Edit Part in place** (Edit Component on the Assembly tab, or the component's right-click menu and context toolbar) is Open Part shown in the assembly's place: the part is edited in its own coordinates, the view is turned so it looks exactly as the assembly did, and the other visible components are drawn see-through around it (`Viewport.setContext`). They cannot be selected. Zoom to Fit takes them in. The Return to Assembly icon in the top-right corner of the graphics area (icon `asmReturn`, its tip naming the part) closes the part (copying its changes in, and asking about its own file when it has one) and brings the assembly back as it was shown. Other instances of the same part show their old shape until then.
- **Autosave shares the part slot and includes embedded parts.** Large STEP parts can exceed the browser's storage quota. When that happens, autosave silently keeps the previous contents.
- **Limits of the mesh kernel:** only planar and cylindrical faces have usable geometry for mates, so cones, spheres, tori and free-form faces are refused with a message saying why; their circular edges can still be used. Cylinders are recognised from the mesh alone (`fitCylinder` in `src/geom/mesh.js`), because the STEP reader does not pass on surface types: the vertices decide, since triangles can lean where a seam divides the two end circles differently. A half or quarter round gets the axis and radius of the whole round, and pockets through the wall do not matter. Accuracy falls on narrow strips, because a short arc says little about its center: within 0.02 mm on a 5 degree strip of a 20 mm round and 0.05 mm on a 3 degree one in the tests, so prefer a larger face of the same round when there is one. A strip under about 2 degrees reads as planar and mates as a plane. A strip with too few points to prove its shape counts as a cylinder if it curves at all. A cone with less than about 0.2 degrees of draft counts as a cylinder. Interference shallower than the tessellation clearance is not reported.

## Tests

Run from `app/tests`:

```bash
node --import ./loader.mjs assembly.test.mjs
```
