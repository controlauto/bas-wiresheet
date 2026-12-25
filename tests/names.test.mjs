// Point names: what counts as a name, and how every list, block and listing says it.
import test from "node:test";
import assert from "node:assert/strict";
import { cleaned, given, listed, merged, namesIn, pointText, shortText } from "../frontend/src/names.js";

test("a text that only repeats the address is not a name", () => {
  for (const t of ["Object 35", "VAR35", "var 35", "IN 1", "OUT7", "Input 3", "Analog Value 12", "", null, undefined, "  "]) assert.equal(given(t), null, String(t));
  for (const t of ["TESTOUT2", "Object Temp", "HX SP", "P1", "Zone 3 Setpoint", "304DB"]) assert.equal(given(t), t);
});
test("the controller's label is kept beside the name of Home Assistant, in any order of arrival", () => {
  const ha = { ha: "Supply Setpoint", entity: "number.sp" }, ctl = { label: "SATSP", description: "SAT SP F" };
  for (const n of [merged(merged(null, ha), ctl), merged(merged(null, ctl), ha)]) { assert.equal(pointText(n), "Supply Setpoint · SATSP"); assert.equal(shortText(n), "SATSP"); assert.equal(n.entity, "number.sp"); }
  assert.equal(pointText(merged(null, { ha: "Object 35", entity: "x" })), "");
  assert.equal(pointText(merged(merged(null, { ha: "Object 35", entity: "x" }), { label: "OATLIM" })), "OATLIM", "a generic name never hides the label");
  assert.equal(pointText(merged(null, { label: "FAN", description: "fan" })), "fan"); assert.equal(pointText(undefined), "");
});
test("names stored by an earlier version are cleaned", () => {
  const n = cleaned({ "1:VAR35": { name: "Object 35", entity: "number.a" }, "1:VAR2": { name: "SAT SP F", label: "SATSP", description: "SAT SP F" } });
  assert.equal(n["1:VAR35"].name, ""); assert.equal(pointText(n["1:VAR2"]), "SAT SP F · SATSP");
});
test("a line of code and a sentence name their points", () => {
  const short = (p) => ({ VAR2: "SATSP", OUT1: "FAN" })[p] || "";
  assert.deepEqual(namesIn("20 IF VAR2 > VAR9 THEN OUT1 = VAR2", short), [["VAR2", "SATSP"], ["OUT1", "FAN"]]);
  assert.deepEqual(namesIn("10 REM VAR2 IS THE SETPOINT", short), []); assert.deepEqual(namesIn("20 A = 5.VAR2 + MYVAR2", short), []);
  assert.equal(listed(["OUT1", "VAR9"], short), "OUT1 (FAN), VAR9");
});
