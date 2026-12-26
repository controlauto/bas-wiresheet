# The engineering workbench

The workbench is the frame around the wire sheet: where a program belongs, what it is connected to and whether it can be sent.
It never changes a program. Names, equipment, sections and tabs are stored beside the sheets, not in them.

## Layout

| Part | What it is for |
|---|---|
| Left: project tree (`Ctrl+B`) | Site, controllers, equipment, programs, sections, controller data |
| Center: tabs | Sheets, equipment pages, points, history, templates |
| Right (`]`) | Properties, References, Live, Docs, Checks |
| Toolbar | Overview, Sections, Logic, Code, Simulation, Monitor, and how you are working now |
| Bottom | Simulation or monitoring, Problems, Compiler, Watch, Why, Cross-references, Memory, History |

`\` hides everything except the sheet. Panels can be resized, and the browser keeps their size.

One click selects. A double-click or Enter opens. After any jump, *Back* (`Alt+←`) returns to the same place and zoom.

On and Off come from the newest read of a slot: the nightly check, a page that read the program, or a start or stop from the panel. The
tree follows the server every 30 seconds without asking a controller. When the controller holds a newer program than the stored copy, the
program page says so and *Check Programs Now* stores it.

## Equipment

*Suggest Equipment* (✦ above the tree) reads program names, point names, REM comments and shared points, and gives the reason for
each proposal. Nothing is stored until you accept it. A program that several units use can be in all of them; the tree then shows it
as shared. Dragging a program to another unit changes the tree only.

## Sections

The sections of a program come from its REM comments. *Sections* shows them as boxes with the signals between them; a
double-click opens one. Signals that leave a section end in a named tag: a double-click on the tag goes to the other end.
*Logic* shows every block. With values on
the sheet, a section also shows whether they are good and whether an alarm in it is on.

New users start with Sections. *Tools > Preferences* sets the first view: equipment overview, sections, full wire sheet, Control
Basic or the last one used. Whoever already had a workspace keeps the full wire sheet. A zoom you set is remembered per section.

## Control Basic and execution flow

*Code* shows the whole program; *Split Code* (`C`) shows it beside the sheet. A line, its blocks and its terminals point at each other.
A terminal lists every line that sets it: normal, conditional, manual override, safety override, and which one is final. These kinds
are told from conditions, comments and names, and each says why.

*Execution Flow* draws which lines always run together and where each `GOTO` goes. A jump is control flow and is never drawn as a
signal. The mapping is counted apart for logic blocks, terminals, statements, control flow, comments, lines that no path reaches and
unsupported lines, and everything without a match is named.

## Sheets of one slot

A copy gets a unique name (*Working Copy 01*, *Controller Original 01*). Sheets that already share a name keep it and are shown with
their id. The marks (ORIGINAL, DOCUMENTATION, WORKING COPY, MODIFIED, COMPILED, VERIFIED, DEPLOYED, OUTDATED, CONFLICT, INCONSISTENT
READBACK) come from evidence only: a compile counts as long as the draft is the one that was compiled. *Compare Sheets of This Slot*
names the sheet that shows what the controller holds, or says that none is confirmed.

## References

Select a point and open *References*, or type its address in `Ctrl+K`. The list is made from the stored copies of the programs and
from the sheets, so it does not read a controller. Writers outside this system, such as an operator at another workstation, are not
known to it and are never assumed.

## Checks before sending

| Check | Question it answers |
|---|---|
| Graphical validation | Is the drawing complete? |
| Compilation | Does T3000's compiler accept it, and how many bytes does it need? |
| Read back into blocks | Does the compiled code mean the same as the sheet? |
| Controller logic match | Does the controller run this logic? |
| Bytecode match | Is it the same byte for byte? |
| Readback | Do the size and the code of the slot agree? |
| Simulation | Was this version simulated? |

Every check stands alone. *Send to Controller* still reads the slot, shows the difference and writes only after you confirm.
Safety and commissioning locks are not part of the checks and cannot be skipped by them.

### Inconsistent readback

A slot that reports a program size but returns no code is **not** an empty slot. The panel keeps the last good copy, shows it, and
blocks reconcile and replacement. *Check Readback* reads the size and the code three times and writes nothing. Only after such a check
can *Send to Controller* replace a program whose code is lost, and the operator must type `REPLACE PROGRAM` and the slot number.

To put back the program that was there, use *Recover Last Good Program* (0.20.0), described in [program-recovery.md](program-recovery.md). *Tools >
Program Recovery Center* lists the programs of all controllers by state.

Every place in the panel shows the same state for a slot: verified, not verified, empty confirmed, inconsistent, communication error,
stale (older than 48 hours), external change or unknown, with the reason, the time and where it was read.

## Program memory

A slot holds 2000 bytes. The bar shows the original program and the edited one, from the actual compiler result. The warning
levels are in *Tools > Memory Warning Levels*. A program that does not fit is never divided over several slots.

## Simulation

What a program writes is read back in the next scan, as on a controller. *Timeline* shows the outputs over time, *Power Cycle* starts
timers, latches and locals again, and *Tests* repeat typed inputs and compare expected with actual values. `tests/test_sequences.py`
runs 14 control sequences in T3000's interpreter and in the blocks, scan by scan.

## Comparing point lists

*Tools > I/O and Variables > Compare CSV* reads a point list or an I/O schedule exported as CSV (for example from EPLAN), matches it
by address and lists what differs. It changes nothing.

## Limits

- An edited copy of a program with a backward `GOTO` cannot be compiled. The sheet says so, and the original listing stays the reference.
- The simulator runs the logic of the sheet. Network points, Modbus devices, the controller's own PID loops and firmware behavior are not simulated.
- A timer in the blocks can end up to one scan earlier than in the compiled code.
- What a controller keeps after a power loss depends on its firmware. *Power Cycle* assumes that point values stay and the rest is lost.
- Kinds of assignment and the groups in *Why* come from names and comments. A point without a telling name is not classified.
- Sheets of 1,000 blocks open in about 2 seconds, but dragging a block in them is slow. A program slot rarely holds more than 300.
- Simulation tests, unsaved work, colors and density are kept in the browser.
- One simulated scan is half a second or one second. A controller's scan time depends on its load.
- *Why* explains the blocks of the open sheet. For a value from another program, it names the point; open its references to go on.
- Reading EPLAN projects directly is not supported; export the schedule as CSV.
- Favorites, bookmarks, the watch list and warning levels are kept in the browser. Equipment, section names and function blocks are kept in Home Assistant and shared.

## Regression in a browser

`tools/bench/bench.py` serves the panel with a made-up site and two simulated controllers. `tools/bench/ui_test.cjs` drives it, and `tools/bench/acceptance.cjs` measures sheets of 50 to 1,000 blocks and takes the acceptance screenshots.
