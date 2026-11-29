# Changelog

## 0.10.2
- Two-program templates now supervise in both directions (heartbeat + Activity Monitor). AHU: if *Fan and Resets* stops,
  *Temperatures* closes the outdoor damper and disables heating and cooling (freeze protection still acts) until it
  returns. Duplex pumps: if *Pump Sequence* stops, the VFD holds 50 % and VAR12 latches until Pumping Enable is turned off
  and on. New shared variables: VAR31 (AHU), VAR11 (pumps); VAR29 and VAR12 are diagnostics. Sheets created from earlier
  templates must be created again.

## 0.10.1
- AHU - VAV with Economizer: *Fan and Resets* supervises the *Temperatures* program with a heartbeat. The fan runs only
  while it is active; if it stops, the fan stops (speed 0), VAR27 latches "Temperatures Program Lost" until AHU Enable is
  turned off and on. Freeze Trip behaviour is unchanged. SAT Reset moved to *Temperatures*. New basic blocks Heartbeat and
  Activity Monitor. Sheets created from the 0.10.0 template must be created again.
- New from Template: each program of a two-program template needs its own slot (1-16); mapped variables may not be work
  variables, and the AHU heartbeat needs a variable of its own. Nothing is saved until every field is valid.

## 0.10.0

### HVAC package
- New HVAC blocks: VAV Hot Water Reheat, Duct Static Pressure Reset, Supply Air Temp Reset, Hydronic DP Reset,
  Pump DP Control, Filter DP Alarm. All compile to TEMCO Control Basic.
- New basic blocks: Trim & Respond, Toggle. HVAC blocks can be built with other HVAC blocks.
- New T3000 templates: VAV Terminal - Hot Water Reheat; AHU - VAV with Economizer (two programs); Heat Exchanger -
  Steam to Hot Water; Hot Water Pumps - Duplex VFD (two programs). Points are mapped in the New from Template dialog.
- Simulation demo "VAV Reheat + AHU" with the scenario `vav-ahu-static-reset`; T3000 simulation scenarios can drive
  controller points.
- Programs of sheets with HVAC blocks are more compact (shared results, direct writes, one-line linear scales). The
  code of such sheets differs from earlier versions; their behaviour does not.
- See `docs/hvac-package.md`.

## 0.9.22
- A negative number inside a condition with AND / OR is written as `( 0 - n )`: Outdoor Air Reset and Heat Exchanger with
  OAT low exposed to Home Assistant could not be loaded.
- Expose to Home Assistant reads current values in the foreground instead of showing blanks when the controller is busy.

Earlier versions: see the GitHub releases.
