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
| AHU - VAV with Economizer | 2: *Fan and Resets*, *Temperatures* | 1781 + 1772 |
| Heat Exchanger - Steam to Hot Water | 1 | 1711 |
| Hot Water Pumps - Duplex VFD | 2: *Pump Sequence*, *Pump DP Control* | 1142 + 1573 |

The AHU and duplex pump sequences do not fit in one 2000-byte program, so their templates create two sheets for the same
controller, linked by shared variables (AHU: VAR20 freeze trip, VAR23 fan proven, VAR30 *Temperatures* heartbeat,
VAR31 *Fan and Resets* heartbeat; pumps: VAR1 enable, VAR5 run proof, VAR11 *Pump Sequence* heartbeat). **Load and run
both.** The dialog requires a different slot (1-16) for each program, checks that no mapped variable is a work variable,
and that each heartbeat variable is used for nothing else. If one program is stopped, the variables it writes keep their
last value. Who supervises whom:

| Template | Supervising program | Supervised program |
|---|---|---|
| AHU | *Fan and Resets* | *Temperatures* |
| AHU | *Temperatures* | *Fan and Resets* |
| Duplex pumps | *Pump DP Control* | *Pump Sequence* |

In the duplex pump template **only *Pump DP Control* supervises**: *Pump Sequence* does not watch *Pump DP Control*. If
*Pump DP Control* stops, the pumps keep running under *Pump Sequence* and the VFD speed holds its last value. Adding
that reverse supervision is a change of sequence that needs its own decision and tests.

When a T3000 sheet of a template set is compiled or sent, no point may be written by both programs of the set, and a
program may not use the other one's work variables.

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

### AHU: supervision of the Fan and Resets program

*Fan and Resets* writes a heartbeat (VAR31 by default). While *Temperatures* does not see it change (timeout 10 s, and
for about 5 s after a start), the retained Fan Proven value does not count: outdoor air damper closed, heating and
cooling disabled, VAR29 "Fan and Resets Program Active" = 0. Freeze protection is not affected (it still opens the
heating valve). Nothing is latched: control resumes when the heartbeat returns.

The outputs *Fan and Resets* drives (fan start and speed) hold their last commands while it is stopped. With the fan
possibly still running, the outdoor damper is closed and the coils are off until the program is running again.

### Duplex pumps: supervision of the Pump Sequence program

*Pump Sequence* writes a heartbeat (VAR11 by default). If *Pump DP Control* sees it stop for 10 s while Pumping Enable is
on, the VFD speed is held at **50 %** (*Speed if Pump Sequence is lost*, adjustable in the sheet) and VAR12 "Pump
Sequence Program Lost" latches until Pumping Enable is turned off and on. The speed is not set to 0 because the pump
commands keep their last value: hot water keeps circulating, without DP control, lead/lag or proof supervision. Check
that the default speed suits the pumps and the system before use.

Sheets created from the 0.10.0, 0.10.1 or 0.10.2 templates are not changed (0.11.0 adds the set information and the
analog-output marks: create sheets again to have those checks); sheets created before 0.10.2 also lack the supervision: create them again from the template.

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
