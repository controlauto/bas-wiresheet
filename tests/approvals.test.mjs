// Requests of an MCP client: order, plain words, and what may be approved together.
import test from "node:test";
import assert from "node:assert/strict";
import { byState, changeRows, onlyTexts, remaining, renamed, title } from "../frontend/src/approvals.js";
import { copyIsOld, programBadges } from "../frontend/src/project.js";
import { filterPoints } from "../frontend/src/pointsdb.js";

const op = (changes, more = {}) => ({ operation_id: "a", tool: "configure_point", target: "controller 5 VAR3", status: "pending_approval", expires_in_s: 100, arguments: { instance: 5, category: "VAR", index: 3, changes }, preview: { point: "VAR3", current: { label: "", description: "Old", value: 1 }, changes }, ...more });

test("a point change reads as now and after", () => {
  assert.deepEqual(changeRows(op({ label: "FAN", description: "" })), [{ point: "VAR3", field: "Label", from: "—", to: "FAN" }, { point: "VAR3", field: "Description", from: "Old", to: "—" }]);
  assert.equal(changeRows({ ...op({}), tool: "write_point" }), null); assert.equal(title(op({})), "Configure point · controller 5 VAR3");
});
test("only label and description may be approved together", () => {
  assert.ok(onlyTexts(op({ label: "A" }))); assert.ok(onlyTexts(op({ label: "A", description: "B" })));
  for (const c of [{}, { value: 1 }, { label: "A", value: 1 }, { auto_manual: "manual" }, { range: 2, label: "A" }]) assert.ok(!onlyTexts(op(c)), JSON.stringify(c));
  assert.ok(!onlyTexts({ ...op({ label: "A" }), preview: { ...op({ label: "A" }).preview, warnings: ["locks the point"] } }), "a warning is decided alone");
  assert.ok(!onlyTexts({ ...op({ label: "A" }), tool: "update_program_code" }));
  assert.ok(!onlyTexts({ ...op({ label: "A" }), preview: { ...op({}).preview, changes: { label: "A", value: 4 } } }), "what is shown must be what is asked");
});
test("what waits comes first, the soonest to expire on top", () => {
  const l = byState([op({}, { operation_id: "1", status: "done" }), op({}, { operation_id: "2", expires_in_s: 50 }), op({}, { operation_id: "3", expires_in_s: 9 }), op({}, { operation_id: "4", status: "approved" })]);
  assert.deepEqual([l.pending, l.waiting, l.done].map((x) => x.map((o) => o.operation_id)), [["3", "2"], ["4"], ["1"]]);
  assert.equal(remaining(245, 0, 0), "4:05"); assert.equal(remaining(10, 0, 5000), "0:05"); assert.equal(remaining(3, 0, 9000), "expired");
});
test("only a verified change teaches a name", () => {
  const done = op({ label: "FAN" }, { outcome: "verified", result: { after: { label: "FAN", description: "Old" } } });
  assert.equal(renamed(done).row.label, "FAN"); assert.equal(renamed({ ...done, outcome: "failed" }), null); assert.equal(renamed(op({ label: "FAN" })), null);
});
test("a program says when its state was read, and when the stored copy is older", () => {
  const b = programBadges({ readback: "populated", used: 9, on: true, read_at: 1000, instance: 1, slot: 1 }).find((x) => x.id === "on"); assert.equal(b.text, "On"); assert.match(b.title, /ON at the last read, /);
  assert.ok(copyIsOld({ readback: "populated", copy_current: false })); assert.ok(!copyIsOld({ readback: "populated", copy_current: true })); assert.ok(!copyIsOld({ readback: "inconsistent", copy_current: false })); assert.ok(!copyIsOld(undefined));
});
test("points in use without a label can be listed", () => {
  const r = (o) => ({ instance: 1, kind: "VAR", point: "VAR1", equipment: "", writers: [], readers: [], label: "", state: {}, ...o });
  assert.deepEqual(filterPoints([r({ readers: [2] }), r({ point: "VAR2", readers: [2], label: "X" }), r({ point: "VAR3" })], { show: "nolabel" }).map((x) => x.point), ["VAR1"]);
});
