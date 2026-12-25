# Test matrix (0.11.0, workbench rows 0.19.0 and 0.19.1, recovery 0.20.0)

Evidence levels: **Repo** = unit tests of the repository; **Sim** = in-process Home Assistant core with the simulated TEMCO
controller, simulated Node-RED or the T3000 Control Basic interpreter; **Isolated HA** = a running Home Assistant with a
browser or a real MCP client and simulators; **HA read** = read-only check of a production installation; **Hardware** =
physical TEMCO controller. "Passed" means the function was exercised and its result checked; an endpoint or a button that
merely exists does not count. Nothing in this release was written to physical equipment by the tests.

| Module | Repo | Sim | Isolated HA | HA read | Hardware | Notes / evidence |
|---|---|---|---|---|---|---|
| Project tree, equipment, tabs, breadcrumbs, workspace (0.19.0) | Passed | Passed | Not Tested | Not Tested | n/a | `workbench.test.mjs`, `test_project.py`, `tools/bench/ui_test.cjs` parts navigate, arrange, view: browser on the simulated site |
| Sections, Control Basic view, references, points table (0.19.0) | Passed | Passed | Not Tested | Not Tested | n/a | Same files; no controller write and the same compiled code after navigation |
| Checks and inconsistent readback (0.19.0) | Passed | Passed | Not Tested | Not Tested | Not Tested | `test_readback.py`: code lost on a simulated controller |
| Large sheets, 50 to 1,000 blocks (0.19.0) | n/a | Passed | Not Tested | Not Tested | n/a | Browser on the simulated site: 1,000 blocks open in about 2 s |
| Slot states, sheet comparison, code mapping, execution flow, simulation tools (0.19.1) | Passed | Passed | Not Tested | Not Tested | Not Tested | See `acceptance-0.19.1.md` |
| Recover Last Good Program, Program Recovery Center (0.20.0) | Passed | Passed | Not Tested | Not Tested | Not Tested | `test_recovery.py` (normal, empty, lost, unstable, damaged, wrong controller or slot, expiry, changes after the preview, timers, outputs, failed write and verification, seeds, history, restart), `program_recovery.test.mjs`, `tools/bench/ui_test.cjs` part recover |
| Editor, blocks, wires | Passed | Passed | Passed (browser) | Not Tested | n/a | JS suites; MCP `edit_sheet`. Canvas gestures beyond the flows listed: Not Tested |
| Templates and point mapping | Passed | Passed | Passed (browser, MCP) | Not Tested | Not Tested | `test_audit_templates.py`; dialog and server agree on 13 cases |
| Import / export JSON | Passed | Passed | Not Tested | Not Tested | n/a | `test_audit_templates.py`, `test_mcp_tools.py` |
| `.prog` file import | Not Tested | Not Tested | Not Tested | Not Tested | Not Tested | No redistributable T3000 `.prog` fixture |
| Revisions, compare, restore | Passed | Passed | Passed (browser) | Not Tested | n/a | |
| Draft conflicts | Passed | Passed | Passed (browser) | Not Tested | n/a | |
| Simulation | Passed | Passed | Passed (browser, MCP) | Not Tested | n/a | Server simulation equals `runtime.js` on the VAV + AHU demo. The demo exceeds one 2000-byte program: block logic, not compiled code |
| Live monitoring (browser) | Passed | Not Tested | Passed (browser) | Not Tested | Not Tested | |
| HA monitoring runtime and sensors | Passed | Passed | Passed (reproduction of 0.10.2 defects) | Not Tested | n/a | `test_audit_runtime.py`: stop, delete, orphans, revision, commissioning |
| Explorer: devices, points, faceplate | Passed | Passed | Passed (browser) | Not Tested | Not Tested | Points through BACnet entities are simulated |
| Direct BACnet/IP controllers | Passed | Passed | Passed | Not Tested | Not Tested | Discovery broadcast: Not Tested |
| Modbus blocks | Passed | Not Tested | Not Tested | Not Tested | Not Tested | Compiled by T3000's compiler; no Modbus slave simulated |
| Programs: send, load, replace, start, stop, remove | Passed | Passed | Passed (browser, MCP) | Not Tested | Not Tested | `test_audit_transfers.py`: failures before, during and after writing |
| Program code edit / restore previous | Passed | Passed | Not Tested | Not Tested | Not Tested | |
| Slot reconciliation | Passed | Passed | Passed (browser) | Not Tested | Not Tested | Includes uncertain records |
| Point configuration and writes | Passed | Passed | Not Tested | Not Tested | Not Tested | |
| Schedules | Passed | Passed | Not Tested | Not Tested | Not Tested | |
| PID loops | Passed | Passed | Not Tested | Not Tested | Not Tested | |
| RS-485 ports | Passed | Passed | Not Tested | Not Tested | Not Tested | |
| Alarms | Passed | Passed (list); acknowledge on a stubbed table | Not Tested | Not Tested | Not Tested | The simulator has no alarm table |
| Trend logs and history | Passed | Not Tested | Not Tested | Not Tested | Not Tested | Recorder history not exercised by an automated test |
| Program Watch | Passed | Passed | Not Tested | Not Tested | Not Tested | Read errors, disabled device, outside change |
| Backups and restore | Passed | Passed | Passed (MCP backup job) | Not Tested | Not Tested | Partial, failed and uncertain restores per part. Which record bytes a real controller changes by itself: needs a bench |
| Exposed HVAC parameters | Passed | Passed | Not Tested | Not Tested | Not Tested | |
| Node-RED deploy / rollback | Passed | Passed (simulated Admin API) | Passed (MCP) | Not Tested | n/a | Not run against a real Node-RED |
| Generated Node-RED runtime | Passed | Passed (executed in Node) | Not Tested | Not Tested | n/a | Valid, unavailable, recovery, sample clock, restart |
| Permissions, locks, confirmations | Passed | Passed | Passed (MCP) | Not Tested | Not Tested | `test_audit_access.py` with all broad-access settings on |
| Credentials | Passed | Passed | Passed (logs and replies) | Not Tested | n/a | |
| MCP tools | Passed | Passed | Passed (HA 2026.2.3 and 2026.11.2) | Not Tested | Not Tested | See `mcp-parity.md`; `add_controller`, `discover_controllers`, `import_prog_file`: Not Tested |
| HVAC sequences (freeze, proof, heartbeat loss, recovery) | Passed | Passed (interpreter) | Not Tested | Not Tested | Not Tested | `test_hvac_package.py` |

Failed: none at the time of release. Blocked: a clean-environment install of the test dependencies could not be done on
the build host (no C compiler for one Home Assistant dependency); CI covers it.

## Program sizes (limit 2000 bytes)

| Template | Program | Bytes |
|---|---|---|
| VAV Terminal - Hot Water Reheat | 1 | 1845 |
| AHU - VAV with Economizer | Fan and Resets / Temperatures | 1781 / 1772 |
| Heat Exchanger - Steam to Hot Water | 1 | 1711 |
| Hot Water Pumps - Duplex VFD | Pump Sequence / Pump DP Control | 1142 / 1573 |

## Needs a bench with a physical TEMCO controller

1. Program transfer interrupted by power or network loss, and what the slot holds afterwards.
2. Whether VARs keep their values and timers restart after a power cycle (heartbeat restart guard, exposed parameters).
3. Which bytes of schedule and PID records the firmware changes by itself (restore verification).
4. Weekly flag table support on older firmware.
5. Analog versus digital output behaviour per model (port check).
6. The HVAC sequences on wired equipment, behind hard-wired protections.
