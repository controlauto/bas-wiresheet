# Engineering acceptance matrix, 0.19.1

All tests ran on December 25, 2026 on a development branch, with made-up programs and simulated controllers. **No physical
controller, production Home Assistant or building equipment was used.** PASS means that the behavior was exercised and its result
checked there. It is not evidence about hardware.

Evidence: **PY** `pytest tests` (530 passed), **JS** `node --test tests` (121 passed), **UI** `tools/bench/ui_test.cjs` (8 parts passed),
**AC** `tools/bench/acceptance.cjs` (walk, light, sizes, performance), **V** screenshots looked at by a reviewer.

## Findings of the baseline

| Feature | Previous condition | Implemented correction | Test performed | Actual result | Evidence | Remaining limitation | Status |
|---|---|---|---|---|---|---|---|
| Duplicate sheet names | Two copies could share one name | Unique names for new copies; shared old names are marked with the id | Copy twice; compare | All new names differ, old ids stay | PY `test_refinement`, JS, UI refine | Existing equal names are left as they are | PASS |
| Graphical to code mapping | Some blocks and lines without a match, not named | Mapping of blocks, terminals, statements, jumps, comments, counted apart | Fixture programs with every construct | Everything is mapped or named | JS `codemap`, UI, V | Fixtures are sanitized equivalents; the site programs were not measured again | PASS |
| Output terminal references | A terminal had no lines | Every line that sets it, with its kind and which is final | Terminals of fixture programs | Own lines only | JS `codemap`, UI, V | Kinds are told from conditions, comments and names | PASS |
| Unconditional `GOTO` | Not mapped | Execution flow with source, target and skipped lines | Forward, conditional and unconditional jumps | Shown; never drawn as a signal | JS `codemap`, V | None known | PASS |
| Controller readback consistency | Views disagreed about one slot | One state for each slot, computed in one place | Lost code, short code, old record, link error, outside change | Same state everywhere | PY `test_verification`, `test_readback`, UI | Not repeated on a physical controller | PASS |
| Program Watch synchronization | Old records without data shown as current | Direct reads update the record; old records say so | Simulated reads and changes | State and time follow the last read | PY `test_verification` | Production records were only read, before the correction | PASS |
| Opening view | Always the full wire sheet | Five choices; Sections for new users | New and existing workspace | New: Sections. Existing: unchanged | JS `refinement`, UI refine | Kept per browser | PASS |
| Visual acceptance | Incomplete | Repeatable script for four screens, a phone, light and dark | See *Browser* | Faults found were corrected | AC, V | One reviewer; no test with operators | PASS |
| Backward `GOTO` | Not supported | The line is kept, marked and explained; compilation is refused | Loops of several forms | Never compiled, never approximated | PY `test_refinement` | Edit such a program as code. Translating a loop into blocks could change its behavior | PARTIAL |
| Virtual controller in production | None active | None: activating one changes production configuration | None | - | - | Needs authorization | BLOCKED |

## Features

| Feature | Previous condition | Implemented correction | Test performed | Actual result | Evidence | Remaining limitation | Status |
|---|---|---|---|---|---|---|---|
| View selector and working mode | Separate buttons | One selector and a mark | Every view, and back | Program and compiled code unchanged | UI, AC walk | None known | PASS |
| Project tree | No recent places, partial menus | Recent, controller data, shared programs, menus | Search, drag, rename, expand | No sheet, slot or code changes | JS, UI navigate and arrange | None known | PASS |
| Section blocks | Name and signals | Description, state, live values, quality, alarm | Generated and manual sections | Shown; program unchanged | JS `folders`, UI, V | Sections follow the comments of the program | PASS |
| Sheet states and comparison | None | States from evidence; differences in logic, memory, blocks, wires, code | Copies of one slot | Equal logic recognized, nothing merged | JS, UI refine, V | Modified by: only what the draft and the revision record | PASS |
| Compiler panel | Size only | Original against generated, warnings before the limit | Compile a copy | Values match the compiler | PY `test_refinement`, V | "Equivalent" compares logic, not timing on hardware | PASS |
| Trace and references | Trace in both directions | Source, destination, final, safety, up, down, related programs and equipment | Traces on fixtures | Expected blocks | JS, UI, V | Writers outside this system are not known | PASS |
| Why is it on or off | A tree of blocks | Causes in groups, and the source of the values | Freeze protection, economizer | Names the deciding input | JS `why`, `refinement`, V | Explains the open program; a point without a telling name is not classified | PARTIAL |
| Simulation of feedback | Writes were not read back | Fed back in the next scan | 14 sequences in the interpreter and in the blocks | Same results | PY `test_sequences` | A timer in the blocks may end one scan earlier | PASS |
| Simulation tests, timeline, power cycle | None | Added | Record, run, power cycle | Expected and actual compared | JS `refinement`, UI simulate | Kept in the browser; what hardware keeps after a power loss is assumed | PASS |
| Live monitoring in the new layout | Existing | Mode mark, values stay apart from simulation | Simulated controller | Values shown, no write | UI, manual tutorial | Not tested on a physical controller | PARTIAL |
| Recovery of unsaved work | None | Offered after a reload | Change, reload, restore, undo | Work is back, undo returns to the draft | JS, UI refine | One browser only | PASS |
| Replacing a lost program | Refused | Check first, then typed confirmation | Preview up to the button | Refused before the check | PY `test_readback` (sent to a simulated controller), UI refine | Never sent in the browser test, never done on hardware | PARTIAL |
| Safety, commissioning and access locks | In force | Unchanged | Whole test suite | Locks refuse as before | PY | None known | PASS |
| Frontend build | Reproducible | Unchanged process | Clean `npm ci` and build in an empty folder | Same SHA-256 as the file in the repository | Build script | Checked on one computer | PASS |
| MCP, Node-RED, templates, import and export | Existing | Compatible | Their tests | Passed | PY | No running Home Assistant or Node-RED was used for this version | PASS |

## Browser

1366x768, 1920x1080, 2560x1440, 3840x2160 and a phone (reading): no overlap or lost control was found (AC sizes, V). At 1366 the
toolbar takes two rows. On a phone the side panels start closed.

| Blocks | Open sections | Open one section | Full sheet | Zoom | Drag | Drop and route | Search | Change tab | Memory |
|---|---|---|---|---|---|---|---|---|---|
| 50 | 170 ms | 184 ms | 158 ms | 41 fps | 61 fps | 59 ms | 108 ms | 390 ms | 21 MB |
| 150 | 185 ms | 199 ms | 352 ms | 39 fps | 60 fps | 51 ms | 178 ms | 511 ms | 60 MB |
| 276 | 172 ms | 170 ms | 605 ms | 35 fps | 54 fps | 87 ms | 212 ms | 739 ms | 72 MB |
| 300 | 177 ms | 169 ms | 647 ms | 34 fps | 52 fps | 194 ms | 241 ms | 753 ms | 196 MB |
| 500 | 265 ms | 192 ms | 962 ms | 31 fps | 36 fps | 267 ms | 329 ms | 789 ms | 80 MB |
| 1,000 | 316 ms | 209 ms | 1,714 ms | 41 fps | 14 fps | 555 ms | 871 ms | 1,614 ms | 251 MB |

One run each on one computer. 276 and 1,000 were measured on the final build, the others on the build before it. Status: PASS up to
500 blocks, PARTIAL at 1,000 (dragging is slow).

## Not tested

- Physical controllers, and any write to them.
- This version inside a running Home Assistant, in HACS or beside a real Node-RED.
- Browsers other than Chromium, and a real phone.
- Several people editing at once in the new views.
