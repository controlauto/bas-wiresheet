# Changelog

## 0.21.2

**HACS review fix.**

- Program Watch runs recovery history trimming in the executor, so decompilation during recovery cannot block the Home Assistant event loop.
- Regression tests cover the history limit, preservation of the last meaningful program, and duplicate recovery. No controller logic or permissions changed.

## 0.21.1

**HACS review fixes.**

- Program Watch retrieves last-good metadata without invoking the T3000 decompiler. Readback Check and Program Read render stored listings in the executor, preserving their response fields.
- Printable documentation escapes line labels, including legacy saved sheets. Draft save and import reject non-integer sequence metadata, including booleans.
- Added regression tests for the event-loop paths, sequence validation and documentation export. No controller logic or permissions changed.

## 0.21.0

Twenty improvements to what the panel says about programs, requests and names. Sheets, compiled code and the confirmations before a
controller write do not change.

**State of programs**

1. The tree and the program pages show On or Off, the size and the logic from the newest read. A program that was started after a recovery
   stayed *Off* there until the next nightly check.
2. The Program Recovery Center uses the same newest read. It could show an older direct read after a recovery.
3. Starting or stopping a program from the panel or through MCP shows in the tree at once.
4. The tree follows what is stored on the server, every 30 seconds and when the window is opened again. No controller is asked for it.
5. On and Off say when they were read.
6. A program page says when the controller holds a newer program than the stored copy, and can store it: *Check Programs Now*.

**MCP Approvals**

7. A point change reads as a table, *Now* and *After*. The full request can still be opened.
8. What waits comes first, the soonest to expire on top; finished requests are under *All*. No waiting request is left out of a long list.
9. Requests that change only labels and descriptions can be approved together, from a list of every change. Each one keeps its own check
   and is recorded on its own. Values, units and programs are always decided one by one.
10. The time left counts down, also for a request that was approved and not applied yet.
11. The Tools menu shows how many requests wait.
12. A name that would turn a point into a protected safety point, or a point that is locked, is said before the approval. Such a request is
    not part of a group.
13. A label that was written and read back appears in the panel without reading the controller again.

**Names of points**

14. *Read Point Names* on the program page.
15. The points a program writes have their names in the compiler, in Send to Controller and in the code editor.
16. Also in controller alarms and trend logs.
17. Also in connected programs and at the top of the references of a point.
18. I/O and Variables has a Label column, also in the CSV, and a filter for used points without a known label.
19. Ctrl+K finds a point by its controller label.

**Change History**

20. Changes of point configuration, schedules, PID loops, ports, output modes, HVAC parameters and alarms are listed under *Controller
    Changes*, with a readable name; program recoveries too. They were only under *All*. The list can be exported as CSV.

Also fixed: a jump picked in the execution flow could lose its mark when the page was redrawn at that moment.

## 0.20.1

**Names of points everywhere.** Several places showed only the address (`VAR25`) although the controller has a label for it.

- Blocks show the name in the title, and the address with the controller's label below it, also on blocks that set a point. A point
  that has none says *no label*, so it is clear that the name is missing in the controller and not in the sheet.
- Listings, Control Basic beside the sheet, stored copies, the recovery wizard, references and connected programs name the points of each line.
- Names that only repeat the address, such as *Object 35* or *IN 5*, no longer hide the label of the controller.
- A point table that the controller did not answer is asked again, and the names read before are used meanwhile.

## 0.20.0

**Recover Last Good Program.** A controller can lose the code of a program and still report its size. Such a slot was already blocked;
now the program can be put back from the copies of Program Watch, on any supported TEMCO controller. See
[the recovery guide](docs/program-recovery.md).

- A five-step wizard: diagnose, select source, validate, preview, verification. It needs a *Check Readback* in the last 10 minutes and the
  typed text `RECOVER PROGRAM n`. The program stays stopped until an operator starts it.
- The stored byte code is loaded as it is. T3000's compiler must prove the same logic first. Timer counts and local values start from
  zero, as after any load.
- Seed programs, empty, incomplete and damaged copies, and copies of another controller or slot are recognized and refused.
- **Program Recovery Center** (*Tools*) for all controllers, signs with words in the project tree, stored copies with their
  differences, a recovery history, and a ZIP export that works while the controller returns no code.
- Six MCP tools to diagnose and prepare. None recovers a program: a person does that in the panel.

Changed
- New stored copies carry their controller, slot and SHA-256. The newest control program is never dropped from the history.
- A failed *Check Readback* voids an earlier one. The confirmed loss of a program is still shown after a restart.
- The previous version offered by the MCP tool `restore_previous_program` says when it is only a seed program.

Fixed
- *Export Stored Programs* left out programs whose code was missing in the controller although a good copy was stored.
- Loading a program over lost code could be refused because a status byte that the firmware changes by itself was compared.
- Editing a program with lost code said that the slot was empty.

## 0.19.1

Refines the workbench. The sheet format, stored sheets, sheet ids and deployment history do not change.

**One truth about each program slot**
- Every view shows the same state of a slot: verified, not verified, empty confirmed, inconsistent, communication error, stale,
  external change or unknown, with the reason, the time and the source. Old Program Watch records no longer pass as current, and
  Live Monitoring no longer clears an inconsistent readback.
- A slot whose code was lost can only be replaced after *Check Readback* has confirmed the loss, and after typing
  `REPLACE PROGRAM n`. Nothing is restored automatically. The other cases of *Send to Controller* are confirmed as before.
- *Accept This Change* makes a change found outside the panel the new reference.

**Views**
- *Overview, Sections, Logic, Code, Simulation, Monitor* in one selector, and a mark that says how you are working. New users start
  with Sections; whoever had a workspace keeps the full wire sheet. *Tools > Preferences*: first view, dark or light, density.
- Zoom is remembered per section, a reload returns to the same view, and unsaved work is offered back after the browser closed.
- Section boxes with description, state, data quality and alarm. A layout for phones (reading).

**Sheets of one slot**
- New copies get unique names. States come from evidence. *Compare Sheets of This Slot* shows which sheet is what the controller
  holds. Existing names and copies are never changed, merged or deleted.

**Code, blocks and execution**
- Terminals of the controller drawing are mapped to every line that sets them: normal, conditional, manual, safety, final.
- *Execution Flow* draws each `GOTO`, what it skips and the lines no path reaches. Coverage is counted per kind, and what has no match is named.
- The *Compiler* panel compares original and generated program: size, locals, temporaries, timers, first different byte.
- Trace upstream or downstream, go to source or destination, final assignment, safety overrides, related equipment of a point.
  *Why* sorts causes and says whether the values are simulated or live.

**Simulation**
- What a program writes is now read back in the next scan. Before, sequences that read their own outputs or variables were simulated wrong.
- Timeline, power cycle, saved state, and tests with expected and actual values.

See [the acceptance matrix](docs/acceptance-0.19.1.md) for what was tested, and what was not.

## 0.19.0

An engineering workbench around the wire sheet. The sheet format, the compiler rules and running programs do not change,
and everything below is display data: moving, renaming or collapsing something never changes a sheet, a slot or code.

**Finding your way**
- **Project tree**: site, controllers, equipment, programs, sections, blocks, and each controller's points, loops, schedules,
  alarms, trend logs, ports, history, backups and diagnostics. Search, filter, favorites, rename, drag. One click selects;
  a double-click or Enter opens.
- **Equipment**: several per controller, shared programs in more than one. *Suggest Equipment* proposes groups with the reason
  for each one; nothing is stored until an engineer accepts it.
- **Tabs, breadcrumbs, back and forward** (`Alt+←`, `Alt+→`), recent places, bookmarks and a search of the whole project
  (`Ctrl+K`). The workspace comes back as it was left.
- **Sections**: the parts of a program as closed boxes, opened by double-click. *Full Wire Sheet* stays one click away and is
  how a sheet opens.

**Understanding a program**
- **Control Basic beside the sheet** (`C`): a line and its blocks point at each other. The original listing is the reference.
- **References**: every program, sheet and exposed parameter that reads or writes a point, over all controllers, and what
  several writers mean. A conflict is only named where there is evidence.
- **I/O and Variables**: one table for all controllers, terminal layouts, and a read-only comparison with a CSV point list or
  I/O schedule.
- **Why** is this output on or off, a **watch list** with expected values, and a simulation step of one scan.

**Safer changes**
- **Checks**: drawing, compilation, controller logic, bytes, readback and simulation are separate facts. A valid drawing no
  longer looks ready to send.
- **Inconsistent readback**: a slot that reports a size but returns no code is not an empty slot. The last good copy is kept,
  reconcile and replacement are blocked, and *Check Readback* reads the slot three times without writing.
- An edited copy keeps the structure of the original program when it compiles, so a small change stays a small change.
- **Program memory** of the original and of the edited program, with warning levels you can set.
- Replace a block and keep the wires that fit, insert a block into a wire, function blocks of your own, notes on blocks.

New MCP tool: `program_versions`. New commands: `project_get`, `project_save`, `program_versions`.

## 0.18.0

Back to one plain wire sheet, with the block style of 0.17.

- The sheet opens with every block at once. Folders, frames, tags and the Navigator are gone; sheets that had folders keep
  all their blocks and logic.
- The sheet commands are buttons on the toolbar again: *New Sheet*, *Import*, *Export*, *Document*, *Wires*, *Tidy Layout*,
  *Revisions*, *Delete Sheet*.
- Constants are small by default: the value and its wire. *Constants > On the input* hides them, *Full block* draws them as
  before.
- Generated sheets keep the program's layout. Their columns move apart until the wires fit, so no wire lies on top of another.
  A wire is drawn unless it has no free lane; then both ends are marked and the input names its source.
- Large sheets are auto-routed up to 1.5 million cells instead of falling back to elbows.

The sheet format, the compiler and running programs do not change.

## 0.17.1

Moving around a sheet without getting lost.

- **Back** (`B`): after any jump, a button at the top left names the place you came from and returns to it with the same zoom.
- **Navigator**: one click on a block of another folder no longer leaves the open level. It says which folder the block is in,
  marks that folder, and offers *Go there*. A double-click goes there.
- A jump (tag, *Find*, *Go there*) ends with its block in the middle of the window, large enough to read, and the block flashes.

**Wires that can be followed.** A wire that would cross several others, or lie on top of one, is no longer drawn across the
sheet: both ends get a short mark, and the input says where the value comes from. Point at a block, or select it, to see all
its wires. *View > Crossing Wires by Name* turns this off. Wires of different outputs keep to lanes of their own, also at corners.

## 0.17.0

One wire sheet, in the manner of professional BAS tools. The separate Flow view of 0.16.0 is gone: it was a second drawing of
the program without auto-routing, moving, map or alignment. The sheet format does not change.

**Blocks.** A title bar, a line that says what the block is, and one row per slot with its value. Everything is on a 10 px
grid, so wires between aligned blocks are straight. Points without a label show their number as the title.

**Wires.** Orthogonal auto-routing at every level, thinner lines, and a dot where the wires of one output part. Values are on
the slots instead of on labels over the wires. Amber is on, grey is off, blue is a number.

**Folders.** The sections of a controller program are folders, drawn between the controller's inputs and outputs; the sheet
opens with them closed.
- Open one (double-click) to work on its real blocks with every tool. Tags name the other end of the wires that leave it and
  lead there with a double-click.
- Blocks can be moved inside the folders of a program. These places are kept in the browser; the sheet does not change.
- *Folders | All Blocks* (`V`): the whole program at once, each folder in a frame with its name.
- *Make Folder* (Ctrl+G) now also works on sheets made from a program.

**Navigator** (library tab): the sheet as a tree of folders and blocks, with search.

**Tidy Layout** (`T`) works at every level, lines blocks up so that wires are straight, and replaces *Program Layout*.

**Fixed**: wires missing between closed functions of own sheets when their list of ports had changed.

## 0.16.0

Programs as pictures. The text steps of 0.15.0 are replaced by a visual view, in the style of Node-RED and Visuino.

**Flow view** (*Flow | Blocks* in the toolbar, or `V`) for sheets made from a controller program:
- The whole program on one screen: what it reads on the left, one box per function in the middle, what it writes on the
  right. The functions come from the program's comments. A program without comments opens as one circuit.
- *Open*, or a double-click, shows the circuit of a function: sensors, comparisons, "all of / any of", math, timers and
  the points it sets, with the fixed values on the blocks. *Program* goes back.
- In Simulation and Live Monitoring blue wires carry numbers, moving orange wires are on and grey wires are off; every
  block shows its value, a lamp or a bar with its setting.
- On a sheet that can be edited, click a setting to type a value or drag its slider.
- *Blocks* inside a function shows only the blocks of that function; the ends of the wires that leave it name the other
  side. Blocks added there belong to that function.
- It is a drawing of the same blocks: the sheet, their positions and the compiled program do not change.

**Functions on your own sheets.** Select blocks and choose *Make Function* (Ctrl+G) to close them into one named box; open,
rename, move or ungroup it at any time. The name is an optional `group` key on each block. Logic and wires stay the same.

**Library.** The block library keeps every block, category, search and Recent, now with a picture for each block. New tabs:
*Templates* (the same templates as *Sheet > New from Template*) and *Functions* (go to a function of the open sheet).

**Blocks** have the same look as the Flow view and no longer overlap on sheets with long names.

**Fixed**: Shift+click adds a block to the selection; after using the search box, a click on the canvas gives the keyboard
back to the blocks.

**Removed**: the Steps text view and its outline. *In Words* in the inspector and in the documentation stays.

## 0.15.0

Programs that can be read, a check against the controller, and feedback loops. The sheet format does not change and
no sheet has to be saved again.

**Fixed: a lost assignment in edited copies.** In an editable copy of a controller program, when an added block used the
value a point had *before* the program assigned it, the compiled program assigned a work variable instead of the point
(`WK1 = VAR101` in place of `VAR11 = VAR101`). Copies that were not changed in that way compile exactly as before. If
such a copy was sent to a controller with an earlier version, open it again and compare it with *Send to Controller*.

**Steps view.** *Steps | Blocks* in the toolbar (or `V`). Steps shows what the program does as numbered steps in words
instead of blocks and wires; sheets made from a controller program open in it. It is a view only: the sheet, its blocks
and their positions stay as they are.
1. One step per program line or group of lines, in program order: "When ... / if ... / otherwise".
2. Assignments with the same condition share one step.
3. "Reached" and "IF ->" are gone: every step says its condition.
4. A long condition used by several steps gets a name (Condition A, line 420) and its own step; a single comparison is
   always written out, with the line where it was checked.
5. Comparisons read as `=`, `≠`, `≤`, with NOT folded in and repeated conditions removed.
6. The inspector says when a point keeps its value.
7. Point names come without the equipment name they all share; the point number is always shown.
8. The program's comments are section titles.
9. An outline with sections, steps and a filter replaces the block library.
10. No wires until a step is selected.
11. Selecting a step shows what feeds it (blue) and what uses it (amber).
12. Simulation and Live Monitoring show values in the text, a dot for each condition, and dim the steps that do not run.
13. Click a point or value to inspect it; double-click a fixed value to change it.
14. Programs open at a readable size on the first step.

**Everywhere**

15. *In Words*: the inspector explains the selected block in one sentence. Block ID and tracing moved below.
16. Controller faceplates of generated sheets show only the terminals the program uses (*View > Only Used Terminals*).
17. Plain block names on generated sheets ("Set VAR29", "Line 30 runs when") and `≠`, `≤`, `≥` on Compare.
18. *Save Draft* is highlighted only when there is something to save.
19. The sheet list is grouped by controller, in program order.
20. A short note explains how to read the steps; the simulator lists points with their names; the documentation export
    has the program in words.

**Same as controller?** Opening a T3000 sheet reads its program from the controller, once and read only, and the header
says whether it is the program the sheet shows: same, stopped, different, not on the controller, or not read. Click it
for the details, to check again, or to open the current program as a new sheet.

**Last Scan Value** (Logic). A wire can now lead back to a block that feeds it, through this block: it gives the value
from the scan before (0 or Off on the first scan). Use it for seal-ins, counting, or comparing with the previous value.
Drawing a wire that closes a loop adds the block by itself. It works in the panel, Home Assistant, Node-RED and on
T3000 controllers, where it takes one work variable (a local variable in editable copies). Loops without it are still
an error.

## 0.14.0

An easier wire sheet. Everything here is about how a sheet is shown and edited: the sheet format, the compiler and the
programs already on controllers do not change, and no sheet has to be saved again.

**Constants.** A constant looked like a function block and took as much room; in imported programs one block in four or
five is a constant. It is now written on the input it feeds (`B 75`). *Constants* in the toolbar also offers small pills
or the full block. A constant stays on the canvas when it has no wire, has a validation problem or feeds a controller
faceplate. Click the value to select it, double-click to change it; `x3` means three inputs share it. Copy, delete and
move take along the constants that belong only to those blocks.

**Imported programs.** Sheets made from a controller program are packed by program line, so the constants leave no gaps
and blocks no longer overlap. Nothing is saved until you change the sheet, and a sheet arranged by hand is left as it is.
*Arrange > Program Layout* applies the same order at any time.

**Reading a sheet**
1. Compact blocks: port data types, category tags and "(opt)" moved to tooltips (*View > Compact Blocks*).
2. A block without a name of its own no longer repeats its type as the title.
3. Unused optional inputs fold behind *+n inputs*.
4. Zoomed out, blocks show their name in large type; the zoom goes further out, so large programs fit.
5. Selecting a block highlights its wires and neighbours and dims the other wires.
6. The map uses the colour of each block family and can be hidden.
7. *Find Block* (Ctrl+F) by name, point, value or type.

**Building a sheet**

8. Double-click the canvas (or `/`) to add a block by typing its name.
9. Drop a wire on the empty canvas to add the next block already wired; drop it on a block to use its first free input.
10. *= value* on an input without a wire sets a fixed value there.
11. Right-click menu on blocks, wires and the canvas.
12. Align, space evenly, snap to grid, and arrow keys to move the selection.
13. The library lists only blocks this kind of sheet can use (search still finds the others, marked).
14. Library categories collapse.
15. Recently used blocks at the top of the library.

**Around the canvas**

16. One-row toolbar: occasional commands moved to the *Sheet*, *Revisions*, *Arrange* and *View* menus.
17. The library and the inspector can be hidden (`[` and `]`).
18. The validation button goes to the next problem and selects it.

**Fixes**

19. Changing sheet, view or page discarded unsaved changes without asking.
20. Undo went back one keystroke at a time in text fields; typing in one field is now one step.

- A sheet is fitted to the window after its blocks are measured; tall sheets opened with the top cut off.
- *Documentation* draws the diagram like the editor. Its Blocks table still lists every constant.
- Ctrl+S saves the draft; `?` lists the shortcuts. Display settings are kept per browser.
- The user manual (PDF) describes the new toolbar, mouse and keyboard commands, with new screenshots.

## 0.13.5

- **Auto-route on large sheets.** On programs with hundreds of blocks (imported T3000 programs) the router ran out of
  search budget for about one wire in ten. Those wires fell back to a plain elbow that crossed blocks and lay on top
  of other wires. The search now uses a weighted heuristic and retries once before giving up. On the four largest
  sheets of a production site: no fallbacks (was 5–47 per sheet), no wires through blocks (was up to 42), overlap
  between different wires down from up to 44 000 px to under 600 px, about half the bends, and routing about ten
  times faster.
- Lane sharing between different wires costs more, and the first and last horizontal runs stay on the exact pin row,
  so wires no longer step onto the grid right next to a block.
- **Documentation.** The diagram in *Documentation* now uses the same orthogonal auto-routing as the editor, whatever
  wire style is on screen, and shows the port name at both ends of each wire. It was drawn with curves from the
  middle of each block.

## 0.13.4

- A running program that uses `INTERVAL` could no longer be edited (*T3000's listing of this program does not compile
  back to the same logic*), and Program Watch would report it as changed outside BAS Wire Sheet: the controller keeps
  each INTERVAL's countdown in the program's own code and rewrites it while the program runs. The logic digest now
  leaves those four bytes out, as it already did for timers and local values. Programs without INTERVAL keep the same
  digest as before.

## 0.13.3

- Program edits: the write check now understands `INTERVAL( hh:mm:ss )` and time literals such as `00:05:00`.
  A program that counts real seconds with `IF INTERVAL( 00:00:01 ) THEN ...` was refused with *Cannot verify what this
  new line writes*. INTERVAL only reads its own countdown in the program's code area, so it writes no point; a point
  written in its THEN branch is still checked like any other write. Sheets generated from a program still show such a
  line as Unmapped Code.

## 0.13.2

- Require Home Assistant administrator access to add or update a controller by IP.
- Render output override badge states as plain SVG text.

## 0.13.1

### Fixes
- Live Monitoring shows the state of Hysteresis, SR Latch, PI Loop and the other blocks that keep it in a work variable
  when that VAR has no Home Assistant entity (for example a controller added by IP, or the virtual controller): those
  VARs are now read from the controller with the sheet's points. State kept in program-local variables (editable copies)
  is shown too. Both showed *No Telemetry* before.
- Virtual controller: a running program's timers and local variables are now part of the program code it returns, as on
  a real panel. Live Monitoring and *Show Live Values* showed 0.0 s, so On Delay read as false with its output on.
- Make Editable picks free work variables automatically. The dialog always sent VAR125-128, which failed when the
  original program already used them; leave the field empty for automatic, or enter your own.
- README: the block count is 58, not 48. The user manual is updated to match these fixes.

## 0.13.0

### New: output Auto/Manual in Home Assistant
- Per controller, `output_modes` (YAML list or UI field, for example `OUT1-12, OUT13`) chooses outputs that get a
  sensor with their Auto/Manual: `sensor.<controller>_out<N>_mode`, state `auto`, `manual`, or `hand` / `off` when the
  panel's hand-off-auto switch overrides the output. Attributes: label, description, software mode, switch position,
  value, digital/analog and units. Read from the controller's own output table every 30 s, in the background (operator
  work goes first).
- Action `bas_wiresheet.set_output_mode`: Auto, or Manual with an override value (digital 1/0, analog engineering
  value; without a value the output keeps its present value). Written, read back and verified, and recorded in the
  History. Refused unless: the caller is a Wire Sheet editor in person (automations and MCP agent accounts are refused),
  the controller has full access, the output is listed in `output_modes`, and it is not a safety or Commissioning
  Pending point (Home Assistant labels and the controller's own label and description are both checked).
- **Override from the P&ID**: a page script (`bws-override.js`, loaded on every page) makes a floorplan symbol a
  3-second press-and-hold for Auto / Manual ON / OFF / Manual value, with confirmation, and badges the symbol MAN / HAND
  / OFF while not in Auto. Sensors carry `point_entity_id` (the output's BACnet entity) and `locked` (the reason, if
  any) so dashboards can find and pre-check each output. BMS Equipment Builder 1.21.0 places these rules on generated
  pages. See `docs/output-auto-manual.md`.
- The hold ring is a fixed 44 px on screen, sits under the finger and fills over the 3 s; only moving more than 12 px or releasing cancels it (the drawing redrawing under the pointer no longer does). One MAN / HAND / OFF badge per output, at a fixed size.
- If the controller does not keep a change (for example another writer puts the value back), the output is put back exactly as it was and the error says so, instead of staying half changed.
- Manual ON / OFF of a digital output now sets the output's control byte as well as its value. T3 firmware recomputes a digital output's value from that byte on every scan, so before this Manual ON never held on digital outputs (fans, pumps); analog outputs were not affected.

### Fixes
- The point list (Explorer, `controller_points` MCP tool) no longer shows Auto/Manual taken from BACnet's
  out-of-service flag: TEMCO binary outputs report overridden + out-of-service in Auto too, so every digital output
  showed as Manual. Auto/Manual now comes from the controller's table for outputs listed in `output_modes`, and is
  `Unknown` (shown as —) otherwise; the point's own configuration still shows it.

## 0.12.2

- Program Watch runs program listing diffs in Home Assistant's executor instead of on the event loop, and only for
  changes made outside the panel (a decompile could block Home Assistant for up to 5 seconds per changed program).
- Reproducible T3000 binaries: the source of `bin/t3000c`, `bin/t3000vm` and `bin/t3000sim` is now in `tools/t3000c/`
  (T3000 at commit `e2cc801d`, unmodified, plus the Linux shims, drivers and build script). A workflow rebuilds them on
  every change and checks they match the committed files byte for byte; the release workflow builds them from source
  and attaches `bas_wiresheet.zip`, which HACS installs (`zip_release`).

## 0.12.1

- MCP tools follow Home Assistant 2026.11's LLM tool contract: every tool names its integration and returns a
  `ToolResult`. This removes the start-up warnings "provides the LLM tool ... without an integration" (enforced from
  Home Assistant 2027.10) and "returns a JSON object from a tool" (enforced from 2027.11). Older Home Assistant releases
  keep receiving the plain result.

## 0.12.0

### New: virtual controller
- `t3000: simulators:` runs a virtual TEMCO panel (T3-BB by default) inside Home Assistant. It answers BACnet/IP like a
  real controller (identity, Who-Is, programs, IN/OUT/VAR tables, PID loops, weekly and annual routines, alarms,
  monitors, settings), so every panel and MCP feature works on it: read, send, load, edit, start, stop and remove
  programs; configure and control points; schedules; PID tuning; backups and restore.
- Programs run in T3000's own interpreter (`bin/t3000sim`, a persistent build of decode.c): all running slots scan
  against shared tables every `scan_ms`; points in manual keep their value; TIME-ON/OFF and the clock functions work.
- Simulated field: each input reads a simulated sensor (value, or open/short circuit with the firmware alarm), set from
  the new **Simulator** view, the `simulator_set_input` service, or bound to a Home Assistant entity.
- Power Cycle and Factory Reset (typed `RESET`), administrators only; state kept in Home Assistant storage.
- MCP: read-only `simulator_status` tool.
- Tests: the in-process Home Assistant harness also runs on Home Assistant 2026.11 (device registry set-up).

## 0.11.1

- Inputs report `sensor_status` (`ok`, `open`, `short`) from the low nibble of the controller's status byte. Before, the
  whole byte, which also holds the signal type, was shown as `decommissioned`, so working inputs appeared decommissioned.
- Program Watch no longer reads controllers whose BACnet entry is disabled; their stored copies show `not_watched`.

## 0.11.0

### Behaviour changes - read before upgrading
- **Safety points and Commissioning Pending equipment are locked under every access setting.** `unlock_protected_points`
  no longer unlocks anything, and `unrestricted` no longer overrides locks or a device's `locked:` list. Programs that
  write such points can no longer be sent, edited, stopped or removed from the panel.
- **Typed confirmations are always required** (also with `unrestricted`), now also for stopping a program, deleting an
  alarm, deleting a sheet and rolling back Node-RED; the server checks them.
- New from Template refuses mappings it accepted before (double writes, wrong point categories or ranges, analog commands
  on digital ports when the model is known).

### Fixes
- Send / Load / code update: a start failure after a verified load keeps the previous program, records the load and shows
  the last verified state; unverifiable results are *uncertain* and reconcilable; a journal written before the transfer
  survives a record failure or restart. Permissions, locks, destination and draft are checked again when applying.
- Backup restore: every persistent field is read back (routine records, flags, times and days); results are ok, partial,
  failed or uncertain; items are validated before writing; slot access and locks apply, also when emptying a slot.
- Node-RED: the whole tab is compared, not only node ids; a recoverable record is stored before writing; rollback detects
  outside changes and is verified.
- Templates: one writer per point across the programs of a set; heartbeat in a reserved VAR; both sheets of a template are
  saved in one server operation; edited and imported sheets are checked when compiled or sent.
- Monitoring runtime: Delete removes sensors and saved state (orphans from earlier versions are removed at start-up); a
  recreated sheet starts clean; a revision change is published; Commissioning Pending sheets raise no fault notifications.
- Program Watch and slot records distinguish current, unknown, not watched and changed outside.
- The options form no longer sends the stored Node-RED password back.
- Duplex pump documentation: only *Pump DP Control* supervises *Pump Sequence*. The 0.10.2 entry below wrongly said that
  both pump programs supervise each other.

### New
- Optional MCP support (off by default) through Home Assistant's Model Context Protocol Server integration: tools over
  the same backend as the panel, operator approval for every write, outcomes verified / partial / failed / state_unknown.
  See `docs/mcp.md`.
- Panel: MCP Approvals view; History shows who approved.

## 0.10.2
- Heartbeat supervision in both directions in the AHU template, and of *Pump Sequence* by *Pump DP Control* in the duplex
  pump template. AHU: if *Fan and Resets* stops,
  *Temperatures* closes the outdoor damper and disables heating and cooling (freeze protection still acts) until it
  returns. Duplex pumps: if *Pump Sequence* stops, the VFD holds 50 % and VAR12 latches until Pumping Enable is turned off
  and on. New shared variables: VAR31 (AHU), VAR11 (pumps); VAR29 and VAR12 are diagnostics. Sheets created from earlier
  templates must be created again.

## 0.10.1
- AHU - VAV with Economizer: *Fan and Resets* supervises the *Temperatures* program with a heartbeat. The fan runs only
  while it is active; if it stops, the fan stops (speed 0), VAR27 latches "Temperatures Program Lost" until AHU Enable is
  turned off and on. Freeze Trip behaviour is unchanged. SAT Reset moved to *Temperatures*. New basic blocks Heartbeat and
  Activity Monitor. Sheets created from the 0.10.0 template must be created again.
- New from Template: each program of a two-program template needs its own slot (1-16); mapped variables may not be work
  variables, and the AHU heartbeat needs a variable of its own. Nothing is saved until every field is valid.

## 0.10.0

### HVAC package
- New HVAC blocks: VAV Hot Water Reheat, Duct Static Pressure Reset, Supply Air Temp Reset, Hydronic DP Reset,
  Pump DP Control, Filter DP Alarm. All compile to TEMCO Control Basic.
- New basic blocks: Trim & Respond, Toggle. HVAC blocks can be built with other HVAC blocks.
- New T3000 templates: VAV Terminal - Hot Water Reheat; AHU - VAV with Economizer (two programs); Heat Exchanger -
  Steam to Hot Water; Hot Water Pumps - Duplex VFD (two programs). Points are mapped in the New from Template dialog.
- Simulation demo "VAV Reheat + AHU" with the scenario `vav-ahu-static-reset`; T3000 simulation scenarios can drive
  controller points.
- Programs of sheets with HVAC blocks are more compact (shared results, direct writes, one-line linear scales). The
  code of such sheets differs from earlier versions; their behaviour does not.
- See `docs/hvac-package.md`.

## 0.9.22
- A negative number inside a condition with AND / OR is written as `( 0 - n )`: Outdoor Air Reset and Heat Exchanger with
  OAT low exposed to Home Assistant could not be loaded.
- Expose to Home Assistant reads current values in the foreground instead of showing blanks when the controller is busy.

Earlier versions: see the GitHub releases.
