# Output Auto/Manual in Home Assistant

TEMCO controllers do not carry an output's Auto/Manual over BACnet: their binary outputs report *overridden* and
*out-of-service* in every mode. BAS Wire Sheet reads it from the controller's own output table instead and publishes it
as a sensor, and the `bas_wiresheet.set_output_mode` action sets an output to Auto, or to Manual with an override value.

## Setup

Settings > Devices & services > BAS Wire Sheet > Configure > A controller: list the outputs under **Outputs with
Auto/Manual in Home Assistant**, for example `OUT1-5, OUT13-19`. In YAML:

```yaml
bas_wiresheet:
  t3000:
    devices:
      900100:
        access: full
        output_modes: [OUT1-5, OUT13-19]
```

Each listed output gets `sensor.<controller name>_out<N>_mode`:

| State | Meaning |
|---|---|
| `auto` | The controller program drives the output |
| `manual` | The output holds its manual (override) value |
| `hand` / `off` | The hand-off-auto switch on the panel overrides the output (cannot be changed remotely) |

Attributes: `label`, `description`, `software_mode` (auto/manual), `hw_switch` (auto/hand/off), `value`, `digital`,
`units`, `instance`, `output`, `read_at`. The table is read every 30 s in the background; operator work goes first, so a
busy controller keeps the last values. After two failed reads the sensors become unavailable.

## Action `bas_wiresheet.set_output_mode`

| Field | |
|---|---|
| `entity_id` | The output's Auto/Manual sensor (or `instance` + `output`) |
| `mode` | `auto` or `manual` |
| `value` | Manual only. Digital: `1` = ON, `0` = OFF. Analog: engineering value. Left out: the present value is kept |

The output is written, read back and verified; the response gives the new mode and value. Every change, and every
failed one, is recorded in the History tab.

Refused (nothing is written) unless all of these hold:
- the caller is a Wire Sheet editor, in person: calls without a user (automations, scripts run by Home Assistant) and
  MCP agent accounts are refused;
- the controller has full access;
- the output is listed in `output_modes`;
- the point is not a safety or Commissioning Pending point. Both Home Assistant's labels and the controller's own label
  and description are checked, under every access setting.

## On a P&ID: press and hold the output's symbol 3 s

BAS Wire Sheet loads a small page script on every Home Assistant page (`bws-override.js`). It turns any SVG element of a
floorplan (ha-floorplan) drawing into an override control for one output:

- **press and hold 3 s**: a ring fills around the symbol; releasing earlier cancels and nothing happens;
- a dialog shows the output, its device and present mode, and offers **AUTO**, **MANUAL ON** / **MANUAL OFF** (digital)
  or **MANUAL** at a value (analog); the choice must be **confirmed**;
- the write goes through `bas_wiresheet.set_output_mode` with all its checks; refusals are shown in the dialog;
- the symbol carries a **MAN** (amber), **HAND** or **OFF** (red) badge while the output is not in Auto;
- outputs that are locked (safety, Commissioning Pending) or held by the panel's HOA switch open the dialog with the
  reason and no actions.

Each sensor carries the output's BACnet entity (`point_entity_id`) and the lock reason (`locked`), so dashboards can
find the sensor of a symbol. Rule to add to a floorplan card (BMS Equipment Builder 1.21.0 adds it automatically):

```yaml
- entity: sensor.my_controller_out1_mode
  elements: [pump1, pump1_status]   # the symbol(s) that show this output
  tap_action: false
  hover_action: false
  state_action:
    service: floorplan.execute
    service_data:
      bws_override: '> window.bwsOverride && window.bwsOverride.bind(element, entity); return true;'
```

Keep override rules out of display-only (TV / kiosk) dashboards.

## Other cards: button-card example (hold 3 s, then confirm)

Home Assistant's own hold action fires after about half a second. With
[button-card](https://github.com/custom-cards/button-card) a longer hold can be built from `press_action` and
`release_action`: pressing starts a 3 s timer, releasing earlier cancels it, and after 3 s a confirmation asks before
anything is written. Keep such cards in a separate CONTROL area, away from indicators, and out of TV or kiosk views.

```yaml
type: custom:button-card
entity: sensor.ahu_1_out1_mode
name: "[[[ return entity.attributes.label || entity.attributes.point ]]]"
show_state: true
press_action:
  action: javascript
  javascript: |
    [[[
      clearTimeout(window.__bwsHold);
      window.__bwsHold = setTimeout(() => {
        const a = entity.attributes;
        const pick = window.prompt(`${a.point} ${a.label} is ${entity.state.toUpperCase()}.\n`
          + (a.digital ? "Type AUTO, ON or OFF" : "Type AUTO, or a manual value"));
        if (!pick) return;
        const p = pick.trim().toUpperCase();
        const data = { entity_id: entity.entity_id };
        if (p === "AUTO") data.mode = "auto";
        else if (a.digital && (p === "ON" || p === "OFF")) Object.assign(data, { mode: "manual", value: p === "ON" ? 1 : 0 });
        else if (!a.digital && !isNaN(parseFloat(p))) Object.assign(data, { mode: "manual", value: parseFloat(p) });
        else return;
        hass.callService("bas_wiresheet", "set_output_mode", data);
      }, 3000);
    ]]]
release_action:
  action: javascript
  javascript: "[[[ clearTimeout(window.__bwsHold); ]]]"
tap_action:
  action: more-info
```
