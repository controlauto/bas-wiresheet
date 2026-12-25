# Development checklist, 0.19.1

Results and evidence are in [the acceptance matrix](acceptance-0.19.1.md).

| Priority | Work | State |
|---|---|---|
| P0 | One state per program slot, Program Watch in step, lost code confirmed before replacement | Done |
| P1 | Views, opening mode, tree, sections, unique names, sheet comparison | Done |
| P1 | Mapping of terminals and jumps, execution flow, coverage per kind | Done |
| P1 | Browser acceptance on four screens and a phone, 50 to 1,000 blocks | Done |
| P2 | Simulation feedback, tests, timeline, power cycle, 14 sequences | Done |
| P2 | Compiler panel, trace commands, causes in *Why* | Done |
| P2 | Light colors, density, manual, documentation | Done |
| - | Backward `GOTO` in an edited copy | Refused and explained |
| - | Active virtual controller in production | Waits for authorization |
| - | Test in a running Home Assistant and on a controller | Not done |

## Before a release

- [ ] Review of the branch
- [ ] Try the build in an isolated Home Assistant
- [ ] Merge, tag and release, each after authorization
