# Development checklist, 0.19.0

Evidence: **U** unit tests (`tests/`), **B** browser regression (`tools/bench/ui_test.cjs`, simulated controllers), **V** looked at in
the browser only. Nothing here was tested on physical controllers.

| Phase | Feature | State | Evidence |
|---|---|---|---|
| 1 | Project tree: controllers, equipment, programs, sections, blocks, controller data, virtual controllers, templates | Done | U, B |
| 1 | Search, filter, favorites, rename, drag, unsaved marks, locate in tree | Done | U, B |
| 1 | Equipment, shared programs, suggestions with reasons | Done | U, B |
| 1 | Breadcrumbs, program header, tabs, back and forward, bookmarks, workspace restore | Done | U, B |
| 2 | Sections, full wire sheet, named tags to distant signals | Done | U, B |
| 2 | References, readers, writers, several writers, related programs | Done | U, B |
| 3 | Points table for all controllers, CSV comparison | Done | U, B |
| 3 | Terminal layouts | Done | B (opened), V |
| 3 | Replace block, notes, function blocks, duplicate section | Done | U, B |
| 3 | Insert into wire, compatible ports lit while wiring | Done | U, B |
| 4 | Control Basic beside the sheet | Done | U, B |
| 4 | Compiler keeps the original structure of an edited copy | Done, with a limit below | U |
| 4 | Program memory and warning levels | Done | U, B |
| 4 | Separate checks, inconsistent readback | Done | U, B |
| 5 | Why, watch list, expected values, single scan, live and simulated values apart | Done | U, B |
| 5 | Large sheets, 50 to 1,000 blocks; 1366x768, 1920x1080, 2560x1440 | Done | B, measured separately |

## Open limitations

- Edited copies of programs with a backward `GOTO` do not compile. The original is kept and shown.
- Without the original structure (a sheet drawn from nothing), code can be larger than hand-written Control Basic.
- EPLAN projects are not read directly; the comparison uses CSV.
- Writers outside this system cannot be detected.
- The simulator does not cover network points, Modbus devices, the controller's own PID loops or firmware behavior.
- Active alarms in the tree are those of the last alarm poll. With `alarm_poll_s: 0` the tree shows none, which is not proof of none.
- With no sheet at all, a first sheet can only be made from a template: *New Sheet* is in the menu of an open sheet.
