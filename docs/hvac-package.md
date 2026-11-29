# HVAC Package (VAV, AHU, Heat Exchanger, Hydronic Pumps)

Six HVAC application blocks and four prebuilt T3000 wire sheets. Every block and template compiles to Control Basic and
runs on a TEMCO controller on its own; nothing in this package is monitoring-only. Chillers and cooling towers are not
covered.

## Blocks

| Block | Outputs | Notes |
|---|---|---|
| VAV Hot Water Reheat | Damper %, Reheat Valve %, Active Airflow Setpoint, Active DAT Setpoint, Cooling, Deadband, Heating, Static Pressure Request, Cooling Request | Each zone loop starts once the zone passes its setpoint (1 °F hysteresis). Heating raises the DAT setpoint at heating minimum airflow first, then airflow. Uses the Heating Valve block for the reheat valve. |
| Duct Static Pressure Reset | Active Setpoint (inWC), Effective Requests | Trim & respond. Defaults 0.5-1.5 inWC, every 120 s, trim -0.05, respond +0.06 per request (max 0.15), 2 ignored requests. |
| Supply Air Temp Reset | Active Setpoint (°F), Effective Requests | Defaults 55-65 °F, more cooling requests lower it. |
| Hydronic DP Reset | Active Setpoint (psi), Effective Requests | Defaults 5-20 psi, every 300 s. Connect it to Pump DP Control. |
| Pump DP Control | Speed Command %, Run Command, Run Status, Fail to Prove, DP Sensor Fail | Uses the Fan with Proof block for start proof. For a duplex system the Lead/Lag Pumps block chooses the pump. |
| Filter DP Alarm | Filter Alarm, DP Sensor Fail | Only while the fan is proven; a fan stop restarts the delay. |

Basic blocks added for them: **Trim & Respond** (setpoint reset by requests), **Toggle** (alternates on each rising edge,
used to alternate the lead pump), and **Heartbeat** / **Activity Monitor** (one program supervises that another one is
running).

### Lost signals

On a controller a lost sensor reads as an out-of-range value, so each block checks its sensors:
VAV zone sensor out of 30-120 °F: deadband, reheat closed; airflow out of range: damper at its fallback position; DAT out
of range: reheat closed. Pump DP out of range: fallback speed and DP Sensor Fail. Filter DP out of range: Sensor Fail,
no filter alarm. A negative request count holds a reset setpoint. In the simulator a missing point is never shown as a
good value.

## Templates

New from Template in the editor. Points are generic (IN, OUT, VAR) and editable in the dialog; map them to the real
wiring before sending. The analog outputs (damper, valves, VFD and fan speeds) must be analog outputs of the controller.

| Template | Programs | Code size (bytes of 2000) |
|---|---|---|
| VAV Terminal - Hot Water Reheat | 1 | 1845 |
| AHU - VAV with Economizer | 2: *Fan and Resets*, *Temperatures* | 1713 + 1394 |
| Heat Exchanger - Steam to Hot Water | 1 | 1711 |
| Hot Water Pumps - Duplex VFD | 2: *Pump Sequence*, *Pump DP Control* | 1074 + 1052 |

The AHU and duplex pump sequences do not fit in one 2000-byte program, so their templates create two sheets for the same
controller, linked by shared variables (AHU: VAR20 freeze trip, VAR23 fan proven, VAR30 Temperatures heartbeat; pumps:
VAR1 enable, VAR5 run proof). **Load and run both.** The dialog requires a different slot (1-16) for each program, checks
that no mapped variable is a work variable, and that the heartbeat variable is used for nothing else. If one program is
stopped, the variables it writes keep their last value; the AHU fan program supervises *Temperatures* for that reason.

### AHU: supervision of the Temperatures program

*Temperatures* writes a heartbeat (VAR30 by default) that changes every second. *Fan and Resets* watches it with
Activity Monitor (timeout 10 s). The fan command is: AHU Enable AND no Freeze Trip AND *Temperatures* active.

| Situation | Fan start | Fan speed | VAR28 Temperatures Active | VAR27 Temperatures Program Lost |
|---|---|---|---|---|
| Start-up, no heartbeat yet (including old values kept in variables) | off | 0 % | 0 | 0 |
| After 3 heartbeat changes (about 5 s after the program starts) | allowed | PID | 1 | 0 |
| No change for 10 s | off | 0 % | 0 | 1 (latched) |
| Heartbeat back, AHU Enable still on | off | 0 % | 0 | 1 |
| AHU Enable turned off, then on (heartbeat running) | allowed | PID | 1 | 0 |

- **Re-enabling:** after a loss the fan stays stopped until the heartbeat is running again **and** AHU Enable has been
  turned off and on (the same convention as Fan with Proof failures). A restart of *Fan and Resets* also clears the latch,
  and then requires fresh heartbeat changes.
- VAR27 is separate from Freeze Trip (VAR20). *Fan and Resets* never writes VAR20: a freeze already detected keeps the
  fan off whether or not the heartbeat is alive, and freeze protection and its manual reset (VAR4) are unchanged in
  *Temperatures*.
- **What supervision does not do:** while *Temperatures* is stopped, the outputs it drives (outdoor air damper, heating
  and cooling valves) hold their last commands; the fan program only stops the fan. Use a damper that closes when the fan
  stops and a hard-wired freezestat.
- **Restart behaviour relied on:** values kept in variables are discarded during the first 2 s using a timer, which
  T3000's interpreter clears on the first scan after a program load or restart. This was checked in the interpreter, not
  on a physical controller. If a controller did not clear timers on restart, a restart of *Fan and Resets* with a dead
  *Temperatures* could keep the fan allowed for up to the 10 s timeout.
- **Not supervised:** the reverse direction. If *Fan and Resets* stops, *Temperatures* keeps reading the last Fan Proven
  value. The duplex pump template has the same pattern (Run Proof from *Pump Sequence*).

Sheets created from the 0.10.0 template are not changed: create them again from the template.

Sequences to note:
- AHU: SAT Reset runs in *Temperatures* (its only user); static pressure reset stays in *Fan and Resets*.
- AHU: freeze protection (mixed air) stops the supply fan, closes the outdoor damper and opens the heating valve until
  reset (VAR4). It is a software protection in the program and does not replace a hard-wired freezestat.
- Heat exchanger: the steam valve opens only after a pump is proven; the lead pump alternates each time the system stops.
- Duplex pumps: a pump that does not prove in 15 s is failed and the other one starts; if neither proves, Pump DP Control
  sets Fail to Prove after 45 s.

## Demo: VAV Reheat + AHU

1. New from Template, **Demo: VAV Reheat + AHU (simulation)**.
2. Choose **Simulation**, scenario **vav-ahu-static-reset**, press **Run** (or +60 s).
3. At T+30 s the zone warms to 78 °F; the box opens its damper but gets 500 cfm, so it requests static pressure. The
   static setpoint steps up every 30 s and the fan speed follows. At T+240 s the box gets its airflow, the request ends
   and the setpoint trims down.

The demo is a simulation only (it puts a VAV box and the AHU static reset on one sheet; in the field they run in
different controllers, and together they exceed one program).

## Exposing parameters to Home Assistant: size limits

Each adjustable parameter adds code. In the templates, all adjustable parameters fit except: VAV Terminal, **one** at a
time; Heat Exchanger, 5 of 8. Send to Controller reports when the program is over 2000 bytes.

## Tests

`tests/test_hvac_package.py` runs mode changes, reset limits, lost signals, missing proof, pump transfer and the filter
alarm delay in both the JavaScript simulator and T3000's Control Basic interpreter; `tests/test_t3000_compiler.py`
compares every HVAC block output between the two; `tests/hvac_demo.test.js` checks the demo. Not verified on physical
controllers.
