import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
const src = readFileSync(new URL("../frontend/src/findsheet.js", import.meta.url), "utf8");
const { findSheets, sheetStates, slotSummary } = await import("data:text/javascript," + encodeURIComponent(src));

const rows = [
  { id: "da15-a", name: "DA Program 15", instance: 900412, program: 15, draft_dirty: true, latest_revision: 2,
    slots: [{ target: "t3000:900412:15", rev: 2, status: "running", conflict: true, verified: { at: new Date().toISOString(), on: true, matches: true } }] },
  { id: "da15-b", name: "DA Sandbox", instance: 900412, program: 15, draft_dirty: false, latest_revision: 1,
    slots: [{ target: "t3000:900412:15", rev: 1, status: "running", conflict: true, verified: null }] },
  { id: "t10-14", name: "HX Tstat10 test", instance: 10, program: 14, draft_dirty: false, latest_revision: 3,
    slots: [{ target: "t3000:10:14", rev: 3, status: "stopped", conflict: false }] },
  { id: "new", name: "New sheet", instance: 10, program: 2, draft_dirty: true, latest_revision: null, slots: [] },
  { id: "mon", name: "AHU monitoring", mode: "monitoring", draft_dirty: false, latest_revision: 1, slots: [] },
];
const ids = (r) => r.map((x) => x.id);

test("a sheet can be an edited draft, running and in conflict at the same time", () => {
  assert.deepEqual([...sheetStates(rows[0])].sort(), ["Conflict", "Draft", "Running"]);
  assert.deepEqual(ids(findSheets(rows, "", ["Draft"])), ["da15-a", "new"]);
  assert.deepEqual(ids(findSheets(rows, "", ["Running"])), ["da15-a", "da15-b"]);
  assert.deepEqual(ids(findSheets(rows, "", ["Draft", "Stopped"])), ["da15-a", "t10-14", "new"]);
  assert.deepEqual(ids(findSheets(rows, "", ["Conflict"])), ["da15-a", "da15-b"]);
  assert.equal(findSheets(rows, "", []).length, rows.length);
});

test("search by name, instance, program and instance:program", () => {
  assert.deepEqual(ids(findSheets(rows, "sandbox")), ["da15-b"]);
  assert.deepEqual(ids(findSheets(rows, "900412")), ["da15-a", "da15-b"]);
  assert.deepEqual(ids(findSheets(rows, "10:14")), ["t10-14"]);
  assert.deepEqual(ids(findSheets(rows, "P14")), ["t10-14"]);
  assert.deepEqual(ids(findSheets(rows, "program 2")), ["new"]);
  assert.deepEqual(ids(findSheets(rows, "900412:15", ["Draft"])), ["da15-a"]);
  assert.deepEqual(ids(findSheets(rows, "tstat10 14")), ["t10-14"]);
});

test("recorded and verified slot states are shown apart", () => {
  const a = slotSummary(rows[0].slots[0]);
  assert.equal(a.recorded, "r2 · Running"); assert.match(a.verified, /^Running/); assert.equal(a.mismatch, false);
  assert.equal(slotSummary(rows[1].slots[0]).verified, "Not read yet");
  const other = slotSummary({ rev: 1, status: "running", verified: { at: new Date().toISOString(), on: true, matches: false } });
  assert.match(other.verified, /^Other program in the slot/); assert.equal(other.mismatch, true);
});
