// 0.20.0: signs, filters and steps of Recover Last Good Program.
import test from "node:test";
import assert from "node:assert/strict";
import { FILTERS, STATES, counts, filterRows, marks, needsRecovery, reach, running, versionNote } from "../frontend/src/programRecovery.js";
import { buildTree, emptyOrg, filterTree, flatten } from "../frontend/src/project.js";

const ready = { eligible: true }, no = { eligible: false };
const rows = [
  { instance: 2, slot: 1, state: "verified", available: false, recovery: "none", eligibility: no }, { instance: 1, slot: 4, state: "empty", available: false, recovery: "none", eligibility: no },
  { instance: 1, slot: 3, state: "code_lost", available: true, recovery: "available", eligibility: ready, running: true }, { instance: 1, slot: 2, state: "inconsistent", available: false, recovery: "none", eligibility: no },
  { instance: 1, slot: 5, state: "pending", available: true, recovery: "failed", eligibility: no }];

test("every state has a sign and words, not only a color", () => {
  for (const s of Object.values(STATES)) assert.ok(s.icon && s.text && s.label && s.title);
  assert.equal(new Set(Object.values(STATES).map((s) => s.icon)).size, Object.keys(STATES).length);
  assert.deepEqual(marks(rows[2]).map((m) => [m.id, m.colour]), [["code_lost", "red"], ["available", "blue"]]);
  assert.deepEqual(marks(rows[4]).map((m) => m.id), ["pending", "failed", "available"]);
  assert.deepEqual(marks(null), []); assert.deepEqual(marks({ state: "something new" }), []);
});

test("filters of the Program Recovery Center", () => {
  assert.deepEqual(counts(rows), { all: 5, healthy: 1, missing: 1, inconsistent: 1, available: 2, none: 1, failed: 1 });
  assert.equal(FILTERS.length, 7);
  assert.deepEqual(filterRows(rows, "all").map((r) => r.slot), [2, 3, 5, 1, 4], "what needs attention first, empty slots last");
  assert.deepEqual(filterRows(rows, "all", 2).map((r) => r.slot), [1]);
});

test("the wizard opens a step only when the one before allows it", () => {
  const row = rows[2], choice = { usable: true }, validation = { ok: true };
  assert.equal(reach({}), 0); assert.equal(reach({ row: rows[3], choice, validation, preview: {} }), 0, "no step without a fresh check");
  assert.equal(reach({ row, choice: { usable: false } }), 1); assert.equal(reach({ row, choice }), 2); assert.equal(reach({ row, choice, validation: { ok: false }, preview: {} }), 2);
  assert.equal(reach({ row, choice, validation }), 2); assert.equal(reach({ row, choice, validation, preview: {} }), 3); assert.equal(reach({ result: {} }), 4);
});

test("words for copies and for a program that is ON without code", () => {
  assert.match(versionNote({ kind: "seed", usable: false }), /not a recovery/); assert.equal(versionNote({ kind: "corrupt", usable: false, reason: "why" }), "why");
  assert.equal(versionNote({ usable: true, recommended: true, size_match: true }), "Last good program"); assert.match(versionNote({ usable: true, recommended: true, size_match: false }), /compare/);
  assert.match(running(rows[2]), /no code to run/); assert.equal(running({ state: "verified", running: false }), "Stopped (OFF)"); assert.equal(running({}), "Not known");
});

test("the tree carries the state and can show only what needs recovery", () => {
  const program = (slot, extra) => ({ instance: 1, slot, description: `P${slot}`, used: 100, readback: "populated", ...extra });
  const data = { controllers: [{ instance: 1, name: "C", caps: {} }], sheets: [], read_state: {}, programs: [program(1, { recovery: { state: "verified", available: false, recovery: "none" } }), program(2, { readback: "inconsistent", recovery: { state: "code_lost", available: true, recovery: "available" } })] };
  const tree = buildTree({ data, sheets: [], org: emptyOrg(), outlines: {}, dirty: new Set() }), found = filterTree(tree, "", { state: "recovery" });
  assert.equal(found.hits, 1); assert.ok(needsRecovery(flatten(found.tree).find((x) => x.node.slot === 2).node.recovery));
});
