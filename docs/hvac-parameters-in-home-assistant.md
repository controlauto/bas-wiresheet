# HVAC Parameters in Home Assistant

BAS Wire Sheet can expose the parameters of an HVAC application block (Heating Valve, Cooling Valve, Economizer,
Outdoor Air Reset, Steam Heat Exchanger, Lead/Lag Pumps, Fan Proof, Freeze Protection) on a T3000 program sheet to
Home Assistant. The Control Basic program keeps running inside the TEMCO controller on its own; Home Assistant and
Node-RED can be offline without affecting the sequence.

## How it works

| Mode | In the program | In Home Assistant |
|---|---|---|
| Adjustable | The program reads the parameter from its own VAR on every scan; if the VAR holds a value outside the parameter's limits (for example after a restart that cleared it) the program uses the design value instead. | `number` entity. A change writes only that VAR and is accepted only when the controller reads back the same value. Nothing is recompiled. |
| Read Only | The program writes the parameter's value to its VAR on every scan. | `sensor` entity (state class `measurement`). |

The controller is the source of every value. Entities read the VARs from the controller every 30 s in the
background (never queued in front of operator work) and become unavailable after two failed reads in a row.

Which parameters may be adjustable is defined in the block catalog (`runtime/blocks.json`, key `ha` of each
parameter, with unit, limits and step). Interlocks and safeties can only be read: Freeze Protection limit and delay,
proof delays of Lead/Lag Pumps and Fan Proof, valve output limits, the steam valve delay and the pump post-run.
Parameters that depend on each other are checked together (`ha_relations`): for example *Heat on below* must stay
below *Heat off above*, and *OAT low* below *OAT high* (otherwise the reset would divide by zero in the controller).

## Steps (all explicit)

1. **Expose to Home Assistant** (inspector of the HVAC block, T3000 sheets): choose Read Only or Adjustable per
   parameter and **Apply to Draft**. This only changes the draft.
2. **Assign VARs**: reads the 16 programs of the controller (read only) and picks VARs that no program uses, that are
   not work variables, not exposed by another sheet and not locked by the safety or commissioning patterns (the
   operator's unlock setting does not apply here).
3. **Initialize VARs** (adjustable parameters on new VARs): writes the design value with read-back after an explicit
   confirmation. Send to Controller refuses to load a program while an adjustable VAR holds a value outside its limits,
   so a new program never starts with a setpoint of 0.
4. **Send to Controller**: the preview lists the exposed VARs with their current values. After the verified load, the
   entities appear (or come back) linked to the loaded revision.

## Link status

| Status | Meaning |
|---|---|
| Pending VAR assignment | Exposed in the draft, no VAR yet. |
| VAR needs initializing | Adjustable, its VAR does not hold a valid value. |
| Needs a new deployment | Ready; the program on the controller does not use it yet. |
| Available in the loaded revision | The loaded program uses it; adjustments are accepted. |

The link follows the slot's active association. If the slot is loaded with a revision that no longer uses a VAR
(for example a rollback), the entity stays but refuses adjustments (attribute `linked: false`).

## Checks on every adjustment

The same checks apply to the panel, the entity, the `number.set_value` service and automations: the caller must be a
Wire Sheet editor of the sheet (a call without a user, such as an automation run by Home Assistant itself, is
accepted), the parameter must be adjustable and linked to the loaded revision, the value must be a finite number within
the limits and the relations, and the VAR must not be locked. The write is confirmed by reading the VAR back; every
adjustment is in the History audit.

## Values kept

Redeploying never writes exposed VARs: adjusted values are kept. A VAR is written with its design value only by
**Initialize VARs**, and only for a VAR the loaded program does not use yet. Entities have stable ids
(`bas_wiresheet_expose:<sheet>:<block>:<parameter>`): renaming or redeploying the sheet keeps the same entity.

## Retention after a controller restart: what was verified

- Verified in the simulator and the T3000 Control Basic interpreter (test Home Assistant, 2026-11-28): the program
  reads the adjusted VAR on the next scan without recompiling; with Home Assistant stopped the program stays ON and
  keeps computing with the last value (Outdoor Air Reset: OAT 40 °F with *Setpoint at OAT low* 175 °F gives 157.5 °F).
- Verified in the interpreter: with the VAR at 0 or outside the limits the program uses the design value
  (OAT 20 °F gives 180 °F), so a cleared VAR never becomes a setpoint.
- Not verified: whether a TEMCO controller keeps VAR values after a power cycle. The simulator does not model power
  loss, and no writes were made to site controllers. Until this is checked on the controller model in use, treat
  adjusted values as possibly lost on power loss: the program then runs with the design values (safe), and the
  entities show what the controller holds; Initialize VARs writes the design values explicitly.
