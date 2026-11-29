import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
const src = readFileSync(new URL("../frontend/src/templates.js", import.meta.url), "utf8");
const { templateIssues, templateSheets } = await import("data:text/javascript," + encodeURIComponent(src));
const load = (n) => JSON.parse(readFileSync(new URL(`../custom_components/bas_wiresheet/templates/${n}.json`, import.meta.url), "utf8"));
const ALL = ["hvac-vav-reheat", "hvac-ahu-vav-economizer", "hvac-hx-steam", "hvac-hw-pumps", "demo-vav-ahu"];
const DUAL = ["hvac-ahu-vav-economizer", "hvac-hw-pumps"];

test("every T3000 template is valid with its defaults", () => {
  for (const n of ALL) assert.deepEqual(templateIssues(load(n), {}), {}, n);
});

test("two programs of a template cannot share a slot, and nothing is created", () => {
  for (const n of DUAL) {
    const tpl = load(n), v = { instance: "10", program_1: "3", program_2: "3" };
    const issues = templateIssues(tpl, v);
    assert.match(issues.program_1, /own slot/); assert.match(issues.program_2, /own slot/);
    assert.throws(() => templateSheets(tpl, "x", "x", v), /own slot/);
    assert.match(templateIssues(tpl, { program_1: "3", program_2: "03" }).program_2, /own slot/, "03 is slot 3");
    const ok = templateSheets(tpl, "x", "x", { instance: "10", program_1: "3", program_2: "4" });
    assert.deepEqual(ok.map((s) => [s.t3000.device_instance, s.t3000.program_slot]), [[10, 3], [10, 4]]);
    assert.equal(new Set(ok.map((s) => s.id)).size, 2);
  }
});

test("slots are whole numbers from 1 to 16", () => {
  const tpl = load("hvac-hw-pumps");
  for (const bad of ["0", "17", "3.5", "-1", "", "a", "1e1"]) assert.match(templateIssues(tpl, { program_1: bad }).program_1, /1 to 16/, bad);
  for (const good of ["1", "16"]) assert.equal(templateIssues(tpl, { program_1: good }).program_1, undefined, good);
  assert.match(templateIssues(load("hvac-vav-reheat"), { program_1: "20" }).program_1, /1 to 16/);
});

test("the heartbeat needs a variable of its own outside the work variables", () => {
  const tpl = load("hvac-ahu-vav-economizer");
  assert.match(templateIssues(tpl, { ahu_heartbeat: "VAR20" }).ahu_heartbeat, /used twice/);
  assert.match(templateIssues(tpl, { static_sp: "var30" }).static_sp, /needs a variable of its own/);
  assert.match(templateIssues(tpl, { ahu_heartbeat: "VAR60" }).ahu_heartbeat, /work variable/);
  assert.match(templateIssues(tpl, { ahu_heartbeat: "VAR100" }).ahu_heartbeat, /work variable/);
  const sheets = templateSheets(tpl, "a", "a", { ahu_heartbeat: "VAR35" });
  assert.equal(sheets[0].blocks.find((b) => b.id === "beat").params.point, "VAR35");
  assert.equal(sheets[1].blocks.find((b) => b.id === "o_beat").params.point, "VAR35");
});

test("no two programs of a template write the same point", () => {
  for (const n of ALL) {
    const writes = templateSheets(load(n), "a", "a", {}).flatMap((s) => s.blocks.filter((b) => b.type === "t3_write").map((b) => b.params.point));
    assert.equal(new Set(writes).size, writes.length, n);
  }
});

test("every heartbeat of a template needs a variable of its own", () => {
  const ahu = load("hvac-ahu-vav-economizer"), pumps = load("hvac-hw-pumps");
  assert.match(templateIssues(ahu, { ahu_fan_heartbeat: "VAR30" }).ahu_fan_heartbeat, /used twice/);
  assert.match(templateIssues(pumps, { p_heartbeat: "VAR5" }).p_heartbeat, /used twice/);
});
