import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
const src = readFileSync(new URL("../frontend/src/revdiff.js", import.meta.url), "utf8");
const { diffSheets } = await import("data:text/javascript," + encodeURIComponent(src));

const B = (id, type, x, params = {}, extra = {}) => ({ id, type, label: id, position: { x, y: 0 }, params, ...extra });
const W = (id, a, ap, b, bp) => ({ id, from: { block: a, port: ap }, to: { block: b, port: bp } });
const r1 = { id: "s", name: "HX", mode: "t3000", t3000: { device_instance: 10, program_slot: 14, work_vars: [] },
  blocks: [B("oat", "t3_read", 0, { point: "IN1" }), B("reset", "oa_reset", 200, { sp_at_low: 180, sp_at_high: 140 }), B("old", "constant", 400, { value: 1 })],
  wires: [W("w1", "oat", "value", "reset", "oat"), W("w2", "old", "value", "reset", "oat")] };
const r2 = { id: "s", name: "HX-1", mode: "t3000", t3000: { device_instance: 10, program_slot: 14, work_vars: ["VAR120"] },
  blocks: [B("oat", "t3_read", 50, { point: "IN1" }), B("reset", "oa_reset", 200, { sp_at_low: 175, sp_at_high: 140 }), B("out", "t3_write", 600, { point: "VAR5" })],
  wires: [W("w9", "oat", "value", "reset", "oat"), W("w3", "reset", "setpoint", "out", "in")] };

test("added, changed and removed blocks, wires and settings", () => {
  const d = diffSheets(r1, r2);
  assert.deepEqual(d.blocks.added.map((x) => x.id), ["out"]);
  assert.deepEqual(d.blocks.removed.map((x) => x.id), ["old"]);
  const reset = d.blocks.modified.find((x) => x.id === "reset");
  assert.deepEqual(reset.changes, [{ field: "params.sp_at_low", from: 180, to: 175 }]);
  assert.ok(d.blocks.modified.find((x) => x.id === "oat").changes.some((c) => c.field === "position.x"));
  assert.deepEqual(d.wires.added.map((w) => w.id), ["w3"]);                // w9 is w1 redrawn: same ends
  assert.deepEqual(d.wires.removed.map((w) => w.id), ["w2"]);
  assert.deepEqual(d.settings.map((c) => c.field).sort(), ["name", "t3000.work_vars"]);
});

test("ignoring canvas positions hides moves only", () => {
  const d = diffSheets(r1, r2, { ignorePositions: true });
  assert.equal(d.blocks.modified.find((x) => x.id === "oat"), undefined);
  assert.ok(d.blocks.modified.find((x) => x.id === "reset"));
  const moved = { ...r1, blocks: r1.blocks.map((b) => ({ ...b, position: { x: b.position.x + 30, y: 9 } })) };
  assert.equal(diffSheets(r1, moved, { ignorePositions: true }).count, 0);
  assert.equal(diffSheets(r1, moved).blocks.modified.length, 3);
});

test("a changed wire end is a modified wire", () => {
  const r3 = { ...r1, wires: [W("w1", "oat", "value", "reset", "oat"), W("w2", "old", "value", "reset", "enable")] };
  const d = diffSheets(r1, r3);
  assert.deepEqual(d.wires.modified.map((w) => [w.id, w.changes[0].field]), [["w2", "to.port"]]);
});
