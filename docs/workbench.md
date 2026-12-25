# The engineering workbench

The workbench is the frame around the wire sheet: where a program belongs, what it is connected to and whether it can be sent.
It never changes a program. Names, equipment, sections and tabs are stored beside the sheets, not in them.

## Layout

| Part | What it is for |
|---|---|
| Left: project tree (`Ctrl+B`) | Site, controllers, equipment, programs, sections, controller data |
| Center: tabs | Sheets, equipment pages, points, history, templates |
| Right (`]`) | Properties, References, Live, Docs, Checks |
| Bottom | Simulation or monitoring, Problems, Compiler, Watch, Why, Cross-references, Memory, History |

`\` hides everything except the sheet. Panels can be resized, and the browser keeps their size.

One click selects. A double-click or Enter opens. After any jump, *Back* (`Alt+←`) returns to the same place and zoom.

## Equipment

*Suggest Equipment* (✦ above the tree) reads program names, point names, REM comments and shared points, and gives the reason for
each proposal. Nothing is stored until you accept it. A program that several units use can be in all of them; the tree then shows it
as shared. Dragging a program to another unit changes the tree only.

## Sections

The sections of a program come from its REM comments. *Sections* shows them as boxes with the signals between them; a
double-click opens one. Signals that leave a section end in a named tag: a double-click on the tag goes to the other end.
*Full Wire Sheet* shows every block and is how a sheet opens.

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
blocks reconcile and replacement. *Check Readback* reads the size and the code three times and writes nothing.

## Program memory

A slot holds 2000 bytes. The bar shows the original program and the edited one, from the actual compiler result. The warning
levels are in *Tools > Memory Warning Levels*. A program that does not fit is never divided over several slots.

## Comparing point lists

*Tools > I/O and Variables > Compare CSV* reads a point list or an I/O schedule exported as CSV (for example from EPLAN), matches it
by address and lists what differs. It changes nothing.

## Limits

- An edited copy of a program with a backward `GOTO` cannot be compiled. The sheet says so, and the original listing stays the reference.
- The simulator runs the logic of the sheet. Network points, Modbus devices, the controller's own PID loops and firmware behavior are not simulated.
- One simulated scan is half a second or one second. A controller's scan time depends on its load.
- *Why* explains the blocks of the open sheet. For a value from another program, it names the point; open its references to go on.
- Reading EPLAN projects directly is not supported; export the schedule as CSV.
- Favorites, bookmarks, the watch list and warning levels are kept in the browser. Equipment, section names and function blocks are kept in Home Assistant and shared.

## Regression in a browser

`tools/bench/bench.py` serves the panel with a made-up site and two simulated controllers. `tools/bench/ui_test.cjs` drives it.
