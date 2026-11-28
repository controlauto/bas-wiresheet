import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const RT = require("../custom_components/bas_wiresheet/runtime/runtime.js");
const CAT = require("../custom_components/bas_wiresheet/runtime/blocks.json");
RT.setMacroCatalog(CAT.blocks);
const src = readFileSync(new URL("../frontend/src/trace.js", import.meta.url), "utf8");
const { traceSignal } = await import("data:text/javascript," + encodeURIComponent(src));

const B = (id, type, params = {}) => ({ id, type, position: { x: 0, y: 0 }, params });
const W = (id, a, ap, b, bp) => ({ id, from: { block: a, port: ap }, to: { block: b, port: bp } });
const tr = (sheet, start) => traceSignal(sheet, CAT, start, RT.expandMacros);
const ids = (s) => [...s].sort();

const hx = { id: "s", mode: "t3000", blocks: [B("sup", "t3_read", { point: "IN1", value_type: "number" }), B("oat", "t3_read", { point: "IN2", value_type: "number" }),
  B("hx", "hx_steam", {}), B("v", "t3_write", { point: "OUT7", value_type: "number" }), B("p", "t3_write", { point: "OUT8", value_type: "boolean" }),
  B("sp", "t3_write", { point: "VAR20", value_type: "number" }), B("cmp", "compare", { op: ">" }), B("alm", "t3_write", { point: "VAR21", value_type: "boolean" })],
  wires: [W("w1", "sup", "value", "hx", "supply_temp"), W("w2", "oat", "value", "hx", "oat"), W("w3", "hx", "valve", "v", "in"), W("w4", "hx", "pump", "p", "in"),
    W("w5", "hx", "setpoint", "sp", "in"), W("w6", "sup", "value", "cmp", "a"), W("w7", "hx", "setpoint", "cmp", "b"), W("w8", "cmp", "out", "alm", "in")] };

test("a path through an HVAC block follows its real inner wiring and says where it enters and leaves", () => {
  const r = tr(hx, { kind: "block", id: "sup" });
  assert.deepEqual(ids(r.down), ["alm", "cmp", "hx", "v"]);           // branch: to the HVAC block and to the compare
  assert.deepEqual(r.via.hx.down, { in: ["supply_temp"], out: ["valve"] }); // supply temperature reaches the valve only
  const s = tr(hx, { kind: "port", id: "hx", port: "setpoint", dir: "out" });
  assert.deepEqual(ids(s.up), ["oat"]); assert.deepEqual(s.via.hx.up, { in: ["oat"], out: ["setpoint"] });
  assert.deepEqual(ids(s.down), ["alm", "cmp", "sp"]); assert.deepEqual(ids(s.downWires), ["w5", "w7", "w8"]);
  assert.equal(s.feedback, false);
});

test("unconnected ports are reported, not traced", () => {
  const r = tr(hx, { kind: "port", id: "hx", port: "enable", dir: "in" });
  assert.match(r.notes[0], /Input enable is not connected \(it uses its default value\)/);
  assert.equal(r.up.size, 0); assert.deepEqual(ids(r.down), ["p", "v"]);
  const o = tr({ ...hx, wires: hx.wires.filter((w) => w.id !== "w4") }, { kind: "port", id: "hx", port: "pump", dir: "out" });
  assert.ok(o.notes.some((n) => n === "Output pump is not connected"));
});

test("a feedback loop through a point ends and is flagged", () => {
  const loop = { id: "l", mode: "t3000", blocks: [B("r", "t3_read", { point: "VAR5", value_type: "number" }), B("one", "constant", { value: 1, value_type: "number" }),
    B("add", "add"), B("w", "t3_write", { point: "VAR5", value_type: "number" }), B("out", "t3_write", { point: "OUT2", value_type: "number" })],
    wires: [W("a", "r", "value", "add", "a"), W("b", "one", "value", "add", "b"), W("c", "add", "out", "w", "in"), W("d", "add", "out", "out", "in")] };
  const r = tr(loop, { kind: "block", id: "add" });
  assert.equal(r.feedback, true);
  assert.deepEqual(ids(r.up), ["one", "r", "w"]); assert.deepEqual(ids(r.down), ["out", "r", "w"]);
  const p = tr(loop, { kind: "point", point: "var5" });
  assert.deepEqual(ids(p.up), ["add", "one", "r", "w"]); // the write of VAR5 and what feeds it (including the read: a loop)
  assert.ok(p.points.has("VAR5"));
});

test("a faceplate terminal is a point: its readers and writers are traced", () => {
  const fp = { id: "f", mode: "t3000", blocks: [B("pin", "t3_panel_in", { model: "Auto", show: "All" }), B("pout", "t3_panel_out", { model: "Auto", show: "All" }),
    B("lim", "limit", { low: 0, high: 100 }), B("mon", "t3_read", { point: "OUT8", value_type: "number" }), B("cmp", "compare", { op: ">" })],
    wires: [W("x", "pin", "IN3", "lim", "in"), W("y", "lim", "out", "pout", "OUT8"), W("z", "mon", "value", "cmp", "a")] };
  const r = tr(fp, { kind: "point", point: "OUT8" });
  assert.deepEqual(ids(r.up), ["lim", "pin", "pout"]); assert.deepEqual(ids(r.down), ["cmp", "mon"]);
  assert.equal(tr(fp, { kind: "point", point: "VAR99" }).notes[0], "VAR99 is not used on this sheet");
});

test("tracing never changes the sheet", () => {
  const before = JSON.stringify(hx);
  tr(hx, { kind: "block", id: "hx" }); tr(hx, { kind: "point", point: "IN2" }); tr(hx, { kind: "port", id: "cmp", port: "a", dir: "in" });
  assert.equal(JSON.stringify(hx), before);
});
