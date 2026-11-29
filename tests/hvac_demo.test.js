// The VAV Reheat + AHU demo: a VAV request moves the static pressure setpoint and the fan speed follows.
const test = require("node:test"); const assert = require("node:assert");
const RT = require("../custom_components/bas_wiresheet/runtime/runtime.js");
const CAT = require("../custom_components/bas_wiresheet/runtime/blocks.json");
const tpl = require("../custom_components/bas_wiresheet/templates/demo-vav-ahu.json");
const scenario = require("../scenarios/vav-ahu-static-reset.json");
RT.setMacroCatalog(CAT.blocks);

function demoSheet() {
  let txt = JSON.stringify(tpl.sheets[0].sheet);
  tpl.template.inputs.forEach((i) => { txt = txt.split(`"{{${i.key}}}"`).join(JSON.stringify(i.default)); });
  return { ...JSON.parse(txt), id: "demo", name: "demo" };
}

test("a VAV box request raises the static setpoint and the fan speed, then the setpoint trims", () => {
  const out = RT.runScenario(demoSheet(), scenario, ["o_preq", "o_stsp", "o_speed", "o_damper"].map((x) => `display.${x}`));
  const rows = out;
  const at = (t, k) => { const r = rows.find((x) => x.t === t); const v = r[`display.${k}`]; return v && typeof v === "object" ? v.v : v; };
  assert.equal(at(20, "o_preq"), 0);
  assert.equal(at(20, "o_stsp"), 1.0);
  assert.equal(at(100, "o_preq"), 1, "box starved of air asks for pressure");
  assert.ok(at(230, "o_stsp") >= 1.3, `setpoint steps up: ${at(230, "o_stsp")}`);
  assert.ok(at(230, "o_speed") > at(40, "o_speed") + 10, `fan speeds up: ${at(40, "o_speed")} -> ${at(230, "o_speed")}`);
  assert.equal(at(300, "o_preq"), 0, "request ends once the box has its air");
  assert.ok(at(420, "o_stsp") < at(240, "o_stsp"), "setpoint trims back down");
});
