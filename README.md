# BAS Wire Sheet for TEMCO

**Design. Simulate. Compile. Deploy. Monitor.**

Open-source visual control engineering for Home Assistant and TEMCO T3 controllers.

[Releases](https://github.com/controlauto/bas-wiresheet/releases) · [Report an issue](https://github.com/controlauto/bas-wiresheet/issues) · [Companion: BMS Equipment Builder](https://github.com/controlauto/bms-equipment-builder)

### At a glance

| Engineering capability | What you can do |
| --- | --- |
| Visual programming | Build control sequences with 58 blocks in 11 families |
| Controller engineering | Explore points, edit Control Basic, configure schedules and PID loops |
| Simulation | Test logic and supported programs with a virtual controller before field deployment |
| Deployment | Compile supported sheets, review changes, transfer and verify programs |
| Operations | Monitor live values, alarms, trends, backups and program history |

Designed for HVAC controls engineers, system integrators and advanced Home Assistant users. Controller programming targets TEMCO hardware; monitoring sheets can use Home Assistant entities from other integrations. Compiler and full virtual-controller execution require an x86-64 Linux host.

### The ControlAuto ecosystem

Use **BAS Wire Sheet** for control logic and controller engineering, and [**BMS Equipment Builder**](https://github.com/controlauto/bms-equipment-builder) for equipment modeling, P&ID dashboards, diagnostics and commissioning. Each integration can be used independently.

**User manual:** [BAS Wire Sheet User Manual (PDF)](docs/BAS_Wire_Sheet_User_Manual.pdf), with a step-by-step first program on the virtual controller.

**Get started:** see [Requirements](#requirements) and [Installation](#installation). Available in the [official HACS catalog](https://github.com/hacs/default/pull/14888).

A Home Assistant panel for **TEMCO Controls** T3 controllers: visual logic sheets (wire sheets), a T3000 Control Basic
compiler, program upload and editing, a point explorer, live monitoring and change history. BACnet/IP controllers
and TEMCO controllers on **BACnet MS/TP** behind a BACnet router are supported.

> This integration can change controller programs and point values that drive real equipment. Every change needs an
> editor account and a typed confirmation, is read back from the controller and is recorded in History. Configure
> access deliberately (see *Access and safety*).

## Features

**Workbench**
- Project tree by equipment, tabs, breadcrumbs, search over all programs, sections, Control Basic beside the sheet, references
  between programs, one table of all points, and separate checks before a program can be sent. Execution flow of every `GOTO`,
  comparison of the sheets of a slot, repeatable simulation tests, dark and light colors. See
  [The engineering workbench](docs/workbench.md) and the [acceptance matrix](docs/acceptance-0.19.1.md).

**Controllers (TEMCO only)**
- **Explorer**: inputs, outputs and variables of each controller with value, units, auto/manual, port type, freshness.
  Write values; edit description, label, auto/manual, and variable type and units (T3000 point tables, read back to verify).
  **Control** any output or variable directly on the controller (Manual with ON/OFF or a value, or back to Auto), also
  points that have no Home Assistant entity; **Read from Controller** lists all 64 outputs, 64 inputs and 128 variables.
- **Programs**: read all 16 programs, view the Control Basic listing, edit and compile it, compare with the controller,
  update the running program (typed confirmation), restore the previous version, start, stop and remove.
- **Program Watch**: every night (and on request) all programs are read and stored (last 20 versions); a change made
  outside the panel (for example in T3000) is recorded with the listing difference and raised as a notification.
- **Schedules**: weekly routines (Monday to Sunday plus two holiday days, 4 ON/OFF pairs per day, with a timeline) and
  annual routines (holiday calendar), edited on the controller and read back.
- **PID loops**: the 16 T3000 PID controllers (input, setpoint, output, P, I, D, bias, action, auto/manual) with tuning.
- **Export**: programs as T3000 program-editor text files (`PRGnn.txt`, *Load File* in T3000) plus exact byte code.
- **Ports**: panel number and the RS-485 ports (Modbus Master, Modbus Slave, BACnet MS/TP, unused) with baud rate.
- **Backups**: a full backup of a controller in seconds (16 programs, all inputs, outputs and variables, PID loops,
  schedules, trend log definitions and settings); up to 12 per controller with notes, pinning and JSON download.
  **Compare** two backups field by field (with the program listing difference) and **restore** selected items, each one
  read back; a backup is taken automatically before every restore. Network settings are never restored.
- **Alarms**: the controller's own alarm table (firmware and program alarms) with Acknowledge and Delete; Home Assistant
  polls it (every 60 s by default, `alarm_poll_s`), keeps one sensor per controller with the active alarm count and
  raises a notification for each new alarm.
- **Trend Logs**: the controller's 12 monitors (inputs and interval), with charts of their points from the recorder.
- **Live values in code**: the Control Basic listing with the current value of every point next to each line (manual
  points highlighted), the program's local variables and timers; refreshed every 5 s, read only.
- **Virtual controller (simulator)**: a T3-BB (or another listed model) that runs inside Home Assistant, for tests
  without hardware. It answers the same requests as a real panel, so the Explorer, Send/Load, program editing, backups,
  schedules, PID loops, alarms and the MCP tools work on it unchanged. Programs really run in T3000's own interpreter
  (`bin/t3000sim`, every slot scanned against shared OUT/IN/VAR tables, manual points keep their value); weekly and
  annual routines follow the clock and PID loops compute their output. The **Simulator** view sets what each input's
  sensor reads (or an open/short circuit, which raises the firmware alarm), shows outputs, variables and programs, and
  offers Power Cycle and Factory Reset. See [Virtual controller](#virtual-controller).
- **Controllers by IP address**: *Add by IP* identifies a TEMCO controller at an address and adds it — no BACnet router
  and no BACnet/IP integration entry needed. This covers controllers the BACnet/IP integration cannot add, such as a
  Tstat10 on Wi-Fi that answers as a routed device (virtual network). Its points are read from the controller's own
  tables; Tstat10-class controllers are paced more gently.
- **Discovery**: Who-Is through the BACnet/IP integration; TEMCO controllers on BACnet/IP and MS/TP.

**Wire sheets**
- 58 blocks in 11 families, each with its own colour and symbol: inputs, T3000 points, logic (AND, OR, NOT, XOR, SR latch,
  edge pulse), math (add … moving average, rate of change, counter), control (limit, scale, hysteresis, select, PI,
  rate limit), timers, Modbus, data quality (freshness), alarms (range check, alarm with delay and severity) and displays.
- **Modbus Read / Modbus Write** blocks for any Modbus RTU device (meters, drives, other brands) on a controller port in
  Modbus Master mode: holding and input registers, coils, discrete inputs and 32-bit floats in any byte order, with scaling.
  They compile to Control Basic remote points (`<panel>.<slave>.MB_REG<n>`).
- Edge Pulse, Counter and Alarm also run on the controller. Moving Average, Rate of Change and Rate Limit need a sample
  history and are offered on monitoring sheets only. Each controller block is checked in T3000's interpreter against the
  browser runtime.
- **HVAC application blocks**: Economizer, Heating Valve, Cooling Valve, Outdoor Air Reset, Heat Exchanger (steam/HW
  with reset, heat request, pump post-run and proven-pump valve enable), Lead/Lag Pumps (failover, held failures, both
  failed alarm), Fan with Proof and Freeze Protection. Each is a small circuit of basic blocks defined once in
  `blocks.json`, so it runs the same in the browser, Node-RED, Home Assistant and compiled on a T3000 controller; every
  output is checked in T3000's interpreter and with engineering scenarios (`tests/hvac.test.js`).
- **HVAC package** (0.10.0): VAV Hot Water Reheat, Duct Static Pressure Reset, Supply Air Temp Reset, Hydronic DP Reset,
  Pump DP Control and Filter DP Alarm blocks, plus four T3000 templates: VAV Terminal - Hot Water Reheat, AHU - VAV with
  Economizer, Heat Exchanger - Steam to Hot Water and Hot Water Pumps - Duplex VFD. Everything compiles to TEMCO Control
  Basic (the AHU and duplex pump templates use two programs). Try the simulation: New from Template, **Demo: VAV Reheat +
  AHU**, Simulation, scenario `vav-ahu-static-reset`. Details and limits: [docs/hvac-package.md](docs/hvac-package.md).
- **Make Editable**: a sheet generated from a controller program becomes an editable copy that can be sent back. Work
  variables are picked automatically (VARs no program on the controller uses); intermediate values live in program-local
  variables. The copy is compiled back the way the program was written (IF … THEN point = value, in program order,
  nested IFs keeping the condition of their line, REM comments in their place), so it stays close to the original size; each conversion is checked
  in T3000's interpreter against the original program. Programs that still exceed T3000's 2000-byte limit, or that loop
  with a backward GOTO, are reported and stay editable as Control Basic. Local variables are available as blocks on T3000 sheets.
- **Send to Controller**: one step from a T3000 sheet — saves a revision, compiles, shows the change against the
  controller, then loads or replaces the program, verifies it, keeps a backup and starts it.
- **Recover Last Good Program**: when a controller reports a program but returns no code, the last good copy is validated with T3000's
  compiler and put back after a typed confirmation, then read back and left stopped. *Program Recovery Center* shows all controllers:
  [docs/program-recovery.md](docs/program-recovery.md).
- **Controller faceplates** (*Controller Inputs* and *Controller Outputs*): the controller drawn as terminal strips with
  the point label, live value, status light and hand/auto switch per terminal, plus its ports (Ethernet, COM0-COM2 with
  mode and baud rate) and status lights. Wire straight to a terminal: a wire from an input terminal reads that input, a
  wire into an output terminal writes that output (same Control Basic as T3000 Read / Write). Terminals follow the
  model: T3-BB 32 IN / 12 DO / 12 AO, T3-LB 16 / 6 / 4, T3-TB 8 / 8 / 6, T3-TB-11I 11 / 6 / 5, TSTAT10 8 / 5 / 2.
  *Wired only* hides unused terminals. Click a terminal to configure that point on the controller: label, description,
  analog/digital, sensor type or range (T3000's own range lists), input calibration, auto/manual and the manual value,
  with the position of the output's hardware Hand/Off/Auto switch. New T3000 sheets start with both faceplates, and
  sheets generated from a controller program draw physical inputs and outputs on them.
- One **wire sheet** for everything. Each block has a title and one row per slot, with the live value on the row. Wires are
  orthogonal and **auto-routed** around blocks (or curved), with a dot where they part. A wire that would
  cross several others is shown by its name at both ends; point at a block to see it. **Tidy Layout** (`T`), alignment,
  map and signal trace work at every level.
- **One sheet**: a sheet made from a controller program shows every block, in the order of the program. Its columns are
  spaced so that no wire lies on top of another; a wire without a free lane is shown by name at both ends.
- **Library** with every block; templates are under *New from Template*. **Back** (`B`) returns after a jump.
- **Same as controller?** The header says whether the controller still runs the program a sheet shows (read only).
- **Feedback loops** through the *Last Scan Value* block.
- **Constants on the inputs they feed** instead of full blocks, add-block palette (double-click or `/`), Find Block, and
  compact blocks. `?` lists the shortcuts.
- **T3000 sheets** compile to Control Basic and load to a controller program; generated code is checked to survive
  T3000's listing round trip. A sheet can also be **generated from an existing controller program**.
- **Monitoring sheets** use Home Assistant entities: data freshness from `last_reported`, logic and alarms.
- **Live Monitoring**: T3000 sheets show controller values and the program's own timers and local variables; monitoring
  sheets run in the browser, in Node-RED, or **continuously inside Home Assistant** (one status sensor per sheet,
  notifications for alarms and lost data). The Python and JavaScript runtimes are tested to give identical results.
- Simulation, revisions, per-sheet edit permissions, trends from the recorder, printable documentation, templates.

## Requirements

Check these before installing. The first four are needed for the integration to work; the rest are needed only for the
features named.

### Required

| What | Why | Notes |
|---|---|---|
| **Home Assistant 2026.2 or later** | Minimum version declared to HACS. | Tested on 2026.11. Home Assistant OS, Supervised, Container and Core all work if the network points below are met. |
| **[BACnet IP integration](https://github.com/CervezaStallone/Home-Assistant-BACnet-integration)** (custom integration, domain `bacnet`, installed from HACS) | Provides the controllers as Home Assistant devices and entities: point values, value writes from the Explorer, the poll heartbeat (`*_last_successful_poll` sensor) and Who-Is discovery. | Tested with version 1.0.56. Add each TEMCO controller in that integration first. The BACnet object name and description are used as the point label and description. |
| **TEMCO Controls T3 controllers on BACnet/IP** | The panel works only with TEMCO controllers (manufacturer contains "TEMCO"). Programs, point configuration, schedules, PID loops and ports use TEMCO's T3000 private transfer. | Tested on T3-LB and T3-BB. T3-TB, T3-TB-11I and TSTAT10 are recognised for port classification. Controllers on **BACnet MS/TP** need a BACnet/IP-to-MS/TP router (see *MS/TP*). |
| **Direct UDP/IP access from the Home Assistant host to each controller (port 47808)** | Program, configuration and control commands are sent straight from Home Assistant to the controller, not through the BACnet IP integration. | Same IP network or routed without NAT; no firewall blocking UDP 47808 in either direction. With Home Assistant Container, use host networking (`network_mode: host`). Discovery also needs BACnet broadcasts to reach the network. |

### Needed for some features

| What | Needed for | Without it |
|---|---|---|
| **x86-64 (Intel/AMD) Linux host** | The bundled T3000 compiler and interpreter (`bin/t3000c`, `bin/t3000vm`, `bin/t3000sim`, static 32-bit x86 builds), also used by the virtual controller to run programs. They compile T3000 sheets, show program listings, edit and compare program code, generate sheets from programs, export programs and send programs to a controller. | On ARM hosts (for example Raspberry Pi) these features report a compiler error. The Explorer (points, Control, Configure), schedules, PID loops, ports, monitoring sheets, history and trends still work. |
| **Recorder** (Home Assistant default) | Trends in the inspector and point history. | No trend charts. |
| **Full access** in the configuration (`access: full` per device or `full_access_all_devices: true`) | Writing programs to any slot, controlling physical outputs, point configuration, schedules, PID tuning and port changes. | Restricted mode: program read where enabled, writes only to listed program slots and sandbox points. |
| **Administrator or listed editor account** | Any change (sheets, programs, points). | Other users can view only. |
| **A controller RS-485 port in Modbus Master mode**, wired to the Modbus RTU devices with matching baud rate and unique slave IDs | Modbus Read / Modbus Write blocks. | The program loads, but the Modbus points have no data. Set the port in Explorer > Ports. |
| **Node-RED add-on or server** with `node-red-contrib-home-assistant-websocket` (`nodered_test` setting) | Running monitoring sheets in Node-RED (Deploy to Test). | Monitoring sheets can still run in the browser or continuously inside Home Assistant. |
| **A modern desktop browser** (Chrome, Edge, Firefox, Safari) | The panel (wire sheet editor and Explorer). | The mobile app works for viewing; editing is designed for a desktop screen. |

### Before the first change on a real controller

- Back up the controller programs (Explorer > Programs > Export, or T3000).
- Know which points a Home Assistant automation or another BACnet client also writes: they overwrite manual values.
- Try a change on a test program slot and sandbox points first (`sandbox:` and `program_write_slots:` in restricted mode).

## Installation

1. Open HACS > Integrations (or *Settings > Marketplace* on Home Assistant versions with the built-in Marketplace).
   Search for **BAS Wire Sheet for TEMCO**. No custom repository is required.
2. Install **BAS Wire Sheet for TEMCO** and restart Home Assistant.
3. *Settings > Devices & services > Add integration > BAS Wire Sheet*. **No YAML is needed.** The options menu sets
   access, each controller, MS/TP routers, locked equipment (name, pattern, tag, keep out of monitoring sheets) and
   Node-RED; changes apply without a restart (except the Program Watch time).

If BAS Wire Sheet has not appeared in your installation's catalog yet, wait for the next catalog refresh. As a temporary
fallback, you can add `https://github.com/controlauto/bas-wiresheet` as a custom repository in the *Integration* category.
Existing installations do not need to be reinstalled.

**Moving from YAML:** an existing `bas_wiresheet:` YAML configuration is copied into a UI entry automatically on the first
start of 0.9.7 (a notification says so). Remove the YAML configuration and restart: the UI entry then carries exactly the
same settings. While the YAML is present it stays in use. YAML remains supported; the reference below lists its keys.

## Configuration

```yaml
bas_wiresheet:
  admins_are_editors: true          # administrators may edit; other editors by user id below
  editors: []
  t3000:
    full_access_all_devices: false  # true: every TEMCO controller, all programs and points (see Access and safety)
    unlock_protected_points: false  # obsolete: unlocks nothing (see Access and safety)
    program_watch: true
    program_watch_time: "02:30:00"
    alarm_poll_s: 60                # controller alarm table poll interval, 0 = off
    mstp_routers:                   # BACnet network number -> router IP[:port], for MS/TP controllers
      2001: 192.0.2.20
    locked_equipment:               # optional: equipment to lock by name pattern (labels, entity ids, programs)
      - name: "Boiler 2 commissioning"
        pattern: "blr[_ -]?2"
    devices:
      123456:                       # BACnet device instance
        model: T3-LB                # T3-BB, T3-LB, T3-TB, T3-TB-11I or TSTAT10 (port classification)
        access: restricted          # or full
        allow_program_read: true
        program_write_slots: [16]
        allow_point_writes: true
        sandbox: [VAR120-128]       # points writable in restricted mode
        locked: [OUT1-10]           # never writable
        address: 192.0.2.10         # optional; MS/TP: "192.0.2.20/2001:5" (router / network:MAC)
```

### Virtual controller

```yaml
bas_wiresheet:
  t3000:
    simulators:
      900100:                       # BACnet device instance of the virtual panel
        name: T3-BB Test Bench
        model: T3-BB                # default; any model listed under devices
        port: 47850                 # UDP port on 127.0.0.1 (default 47850; use one port per simulator)
        scan_ms: 1000               # program scan period (100-10000 ms)
        inputs:                     # optional: simulated sensors that follow a Home Assistant entity
          1: sensor.lab_temperature
          5: input_boolean.fan_proof
```

The simulator is added to `devices` with `access: full`, all 16 program slots and point writes enabled. Safety and
Commissioning Pending locks still apply by label, as on any controller. Programs, points, schedules, PID loops, alarms
and settings are kept in Home Assistant storage (`.storage/bas_wiresheet.simulator_<instance>`) and survive a restart.
It listens on 127.0.0.1 only (`bind:` can change that) and never sends anything to the network on its own.

Administrators change the simulated field from the **Simulator** view or with the services
`bas_wiresheet.simulator_set_input` (`instance`, `input`, `value` and/or `status: ok|open|short`),
`bas_wiresheet.simulator_power_cycle` and `bas_wiresheet.simulator_factory_reset`.

Differences from a real panel: programs can read and write only IN, OUT and VAR points (no network points, no
Modbus registers), `ALARM` statements in programs do not raise alarms, the PID loop is a plain P+I(+bias) calculation
and trend logs (monitors) are stored but not sampled. The engine needs the same x86-64 host as the compiler; elsewhere
the simulator still stores and returns programs, but does not run them.

## Access and safety

Typed confirmations for destructive actions are checked by the server under every setting. Safety points (interlock,
freeze, frost, safety, lockout, high/low limit, low water, emergency stop, fire, smoke), `locked_equipment` (for example
Commissioning Pending) and a device's `locked:` list stay locked under every setting. Points are judged by their labels
in Home Assistant and on the controller itself, and a program that writes a locked point is not stopped, removed or
replaced by one that no longer writes it.

| Setting | What it widens | What it never skips |
|---|---|---|
| restricted (default) | Program read where enabled; writes only to listed program slots; point writes only to sandbox points on virtual ports | - |
| `access: full` / `full_access_all_devices` | All program slots and points of the device(s), physical outputs included; point configuration, schedules, PID, ports, alarms, restore | Locks, confirmations |
| `unrestricted` ("Broad access") | As full access on every TEMCO controller, also without `allow_point_writes`; program edits whose T3000 listing changes logic are warned, not refused | Locks, confirmations, slot identity checks, read-back, backups, restore on failure |
| `unlock_protected_points` | **Nothing since 0.11.0** (accepted so that existing configurations load; a warning is logged) | - |

The panel shows a banner while broad access is on. Points that a Home Assistant automation also writes are overwritten by
it at its next cycle. These rules govern BAS Wire Sheet; they do not restrict Home Assistant services or other BACnet
clients.

**Program transfers** (send, load, code update, restore) are recorded in stages: what was written and verified by reading
back, then whether the program started. A start failure keeps the previous program in the backups. When a result cannot be
verified the slot is shown as *not verified*: read the controller and use Reconcile. Restores report `ok`, `partial`,
`failed` or `uncertain` per item. Node-RED deployments are "deployed" only when the whole tab reads back as sent.

## MCP (Claude and other clients)

Optional, off by default: [docs/mcp.md](docs/mcp.md) (setup, approval of writes, examples) and
[docs/mcp-parity.md](docs/mcp-parity.md).

## MS/TP

TEMCO controllers on MS/TP are reached through a BACnet/IP router (for example a T3 controller acting as router).
List the router per network under `mstp_routers`, or give the device `address: router_ip/network:mac`.

## Building from source

- Panel: `cd frontend && npm ci && npm run build` (pinned versions; the committed bundle must match a fresh build) (writes `custom_components/bas_wiresheet/frontend/bas-wiresheet-panel.js`).
- Compiler: `bin/t3000c`, `bin/t3000vm` and `bin/t3000sim` (the virtual controller's scan engine) are built from TEMCO's T3000 source (MIT)
  as static 32-bit x86 Linux executables (musl), which run on x86-64 hosts. The source (T3000 pinned at commit `e2cc801d`,
  unmodified), the Linux shims and drivers, and the build script are in [`tools/t3000c/`](tools/t3000c/README.md).
  The *T3000 toolchain* workflow rebuilds them on every change and fails if the committed binaries differ; the *Release*
  workflow builds them from source for every release and attaches `bas_wiresheet.zip`, which is what HACS installs.

## Tests

`node --test tests/*.test.js tests/*.test.mjs` and `pytest tests/test_runtime_parity.py` (random sheets and telemetry run through both runtimes).

## License

MIT. Third-party components: see `THIRD_PARTY_NOTICES.md` and `THIRD_PARTY_T3000_LICENSE.txt`.
This project is not affiliated with TEMCO Controls.
