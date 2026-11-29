# Changelog

## 0.10.0 (unreleased)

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
