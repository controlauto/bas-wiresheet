import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
const src = readFileSync(new URL("../frontend/src/view.js", import.meta.url), "utf8");
const V = await import("data:text/javascript," + encodeURIComponent(src));

const node = (id, type, x = 0, y = 0, params = {}, extra = {}) => ({ id, type: type.startsWith("t3_panel") ? "panel" : "bas", position: { x, y }, data: { block: { id, type, params, ...extra } }, measured: { width: 100, height: 50 } });
const wire = (id, a, b, port = "b") => ({ id, source: a, sourceHandle: "value", target: b, targetHandle: port });

test("a wired constant is drawn on every input it feeds", () => {
  const n = [node("k", "constant"), node("a", "compare"), node("b", "compare")], e = [wire("w1", "k", "a"), wire("w2", "k", "b"), wire("w3", "a", "b", "a")];
  const r = V.inlineConstants(n, e, "inline");
  assert.deepEqual([...r.hidden], ["k"]); assert.deepEqual([...r.wires].sort(), ["w1", "w2"]);
  assert.deepEqual(r.at, { "a:b": { id: "k", wire: "w1" }, "b:b": { id: "k", wire: "w2" } });
  for (const mode of ["small", "full"]) assert.equal(V.inlineConstants(n, e, mode).hidden.size, 0);
});

test("a constant is never hidden when that would hide something", () => {
  assert.equal(V.inlineConstants([node("k", "constant"), node("a", "compare")], [], "inline").hidden.size, 0, "no wire");
  assert.equal(V.inlineConstants([node("k", "constant"), node("p", "t3_panel_out"), node("a", "compare")], [wire("w1", "k", "p", "OUT1"), wire("w2", "k", "a")], "inline").hidden.size, 0, "feeds a faceplate");
  const n = [node("k", "constant"), node("a", "compare")], e = [wire("w1", "k", "a")];
  assert.equal(V.inlineConstants(n, e, "inline", (kind, id) => kind === "block" && id === "k").hidden.size, 0, "issue on the block");
  assert.equal(V.inlineConstants(n, e, "inline", (kind, id) => kind === "wire" && id === "w1").hidden.size, 0, "issue on the wire");
  assert.equal(V.inlineConstants(n, [wire("w1", "k", "gone")], "inline").hidden.size, 0, "target missing");
});

test("constant text and name", () => {
  const b = (params, label) => ({ type: "constant", label, params });
  assert.equal(V.constantText(b({ value: 0 })), "0");
  assert.equal(V.constantText(b({ value: 72, unit: "°F" })), "72 °F");
  assert.equal(V.constantText(b({ value: false, value_type: "boolean" })), "False");
  assert.equal(V.constantText(b({ value: null })), "no value");
  assert.equal(V.constantName(b({ value: 1 }, "1.0")), null);
  assert.equal(V.constantName(b({ value: 1 }, "Constant")), null);
  assert.equal(V.constantName(b({ value: 60 }, "High Limit")), "High Limit");
});

test("copy, delete and move take the constants that belong only to those blocks", () => {
  const e = [wire("w1", "k1", "a"), wire("w2", "k2", "a", "a"), wire("w3", "k2", "b")], hidden = new Set(["k1", "k2"]);
  assert.deepEqual([...V.withOwnConstants(new Set(["a"]), e, hidden)], ["a", "k1"]);
  assert.deepEqual([...V.withOwnConstants(new Set(["a", "b"]), e, hidden)].sort(), ["a", "b", "k1", "k2"]);
  const before = [node("a", "compare", 100, 100), node("b", "compare", 300, 0), node("k1", "constant", 0, 100), node("k2", "constant", 0, 200)];
  const after = V.carryConstants(before, V.moveNodes(before, new Set(["a"]), 10, 20), e, hidden);
  assert.deepEqual(after.map((n) => [n.position.x, n.position.y]), [[110, 120], [300, 0], [10, 120], [0, 200]]);
});

test("unused optional inputs fold only when that saves room", () => {
  const p = (id, required) => ({ id, required });
  const four = [p("a", true), p("b", true), p("c", false), p("d", false)];
  assert.deepEqual(V.foldedInputs(four, () => false), ["c", "d"]);
  assert.deepEqual(V.foldedInputs(four, (id) => id === "c"), []);
});

test("a wire finds the first free port of its type", () => {
  const ports = [{ id: "a", type: "boolean" }, { id: "b", type: "number" }, { id: "c", type: "number" }], t = (p) => p.type;
  assert.equal(V.compatiblePort(ports, "number", t, "target").id, "b");
  assert.equal(V.compatiblePort(ports, "number", t, "target", (p) => p.id !== "b").id, "c");
  assert.equal(V.compatiblePort(ports, "sample", t, "target"), null);
  assert.equal(V.compatiblePort([{ id: "x", type: "any" }], "sample", t, "target").id, "x");
  assert.equal(V.compatiblePort([{ id: "x", type: "any" }], "number", t, "source"), null, "validation refuses any -> number");
});

test("align and space evenly", () => {
  const n = [node("a", "add", 0, 0), node("b", "add", 40, 60), node("c", "add", 90, 300)], ids = new Set(["a", "b", "c"]);
  assert.deepEqual(V.alignNodes(n, ids, "left").map((x) => x.position.x), [0, 0, 0]);
  assert.deepEqual(V.alignNodes(n, ids, "column").map((x) => x.position.y), [0, 150, 300]);
  const tight = V.alignNodes([node("a", "add", 0, 0), node("b", "add", 0, 10)], new Set(["a", "b"]), "column");
  assert.equal(tight[1].position.y, 70, "overlapping blocks are pulled apart");
  assert.equal(V.alignNodes(n, new Set(["a"]), "left"), n);
});

test("find looks at names, points, values and what the screen shows", () => {
  const n = [node("r", "t3_read", 0, 0, { point: "VAR20" }), node("k", "constant", 0, 0, { value: 75 }), node("c", "compare", 0, 0, {}, { label: "High temp" })];
  const f = (q) => V.findBlocks(n, q, (b) => (b.type === "t3_read" ? "Supply Setpoint" : b.type)).map((x) => x.id);
  assert.deepEqual(f("var20"), ["r"]); assert.deepEqual(f("setpoint supply"), ["r"]); assert.deepEqual(f("75"), ["k"]); assert.deepEqual(f("high"), ["c"]); assert.deepEqual(f("  "), []);
});

test("typing in one field is one undo step", () => {
  assert.equal(V.sameEdit({ key: "a.label", at: 1000 }, "a.label", 1500), true);
  assert.equal(V.sameEdit({ key: "a.label", at: 1000 }, "b.label", 1500), false);
  assert.equal(V.sameEdit({ key: "a.label", at: 1000 }, "a.label", 9000), false);
  assert.equal(V.sameEdit({ key: undefined, at: 1000 }, undefined, 1001), false);
});

test("stored display settings are checked", () => {
  const st = (v) => ({ getItem: () => v });
  assert.deepEqual(V.loadView(st(null)), V.VIEW_DEFAULTS);
  assert.deepEqual(V.loadView(st("not json")), V.VIEW_DEFAULTS);
  assert.equal(V.loadView(st('{"constants":"weird","minimap":"yes","compact":false}')).constants, "inline");
  assert.equal(V.loadView(st('{"constants":"small","minimap":"yes","compact":false}')).minimap, true);
  assert.equal(V.loadView(st('{"compact":false}')).compact, false);
  assert.deepEqual(V.pushRecent(["and", "or"], "or"), ["or", "and"]);
});

// two program lines on the importer's raster: r1, k -> cmp (line 10) and cmp -> out (line 20)
const imported = () => [node("r1", "t3_read", 0, 0, {}, { seq: [10, 1] }), node("k", "constant", 0, 165, {}, { seq: [10, 2] }), node("cmp", "compare", 270, 0, {}, { seq: [10, 3] }),
  node("r2", "t3_read", 0, 400, {}, { seq: [20, 4] }), node("out", "t3_write", 270, 400, {}, { seq: [20, 5] })];
const importedWires = [wire("w1", "r1", "cmp", "a"), wire("w2", "k", "cmp"), wire("w3", "r2", "out", "in")];
const overlap = (a, b) => a.x < b.x + 100 && b.x < a.x + 100 && a.y < b.y + 50 && b.y < a.y + 50;

test("a generated sheet is recognised until someone moves a block", () => {
  assert.equal(V.hasImportLayout(imported()), true);
  assert.equal(V.hasImportLayout(imported().map((n) => (n.id === "cmp" ? { ...n, position: { x: 283, y: 0 } } : n))), false, "moved by hand");
  assert.equal(V.hasImportLayout([node("a", "compare"), node("b", "compare", 270)]), false, "drawn by hand: no program lines");
});

test("program layout keeps the reading order, without overlaps", () => {
  const n = [node("in", "t3_panel_in"), ...imported(), node("po", "t3_panel_out")], pos = V.programLayout(n, importedWires);
  assert.equal(Object.keys(pos).length, n.length);
  assert.ok(pos.r1.x < pos.cmp.x && pos.r2.x < pos.out.x, "left to right");
  assert.ok(pos.r1.y < pos.r2.y, "line 10 above line 20");
  assert.ok(pos.in.x < pos.r1.x && pos.po.x > pos.cmp.x, "faceplates at the edges");
  const ids = n.filter((x) => x.type === "bas").map((x) => x.id);
  ids.forEach((a, i) => ids.slice(i + 1).forEach((b) => assert.ok(!overlap(pos[a], pos[b]), `${a} over ${b}`)));
});

test("program layout survives feedback inside a line and an empty sheet", () => {
  const n = [node("a", "or", 0, 0, {}, { seq: [10, 1] }), node("b", "and", 0, 0, {}, { seq: [10, 2] })];
  const pos = V.programLayout(n, [wire("w1", "a", "b"), wire("w2", "b", "a")]);
  assert.ok(!overlap(pos.a, pos.b)); assert.deepEqual(V.programLayout([], []), {});
});

test("hidden constants follow the block they feed; nothing else is touched", () => {
  const n = imported(), hidden = new Set(["k"]), pos = V.programLayout(n.filter((x) => x.id !== "k"), importedWires);
  const out = V.placeNodes(n, importedWires, hidden, pos), k = out.find((x) => x.id === "k");
  assert.ok(k.position.x < pos.cmp.x && pos.cmp.x - k.position.x < 100 && Math.abs(k.position.y - pos.cmp.y) < 60);
  assert.deepEqual(out.map((x) => x.data), n.map((x) => x.data)); assert.deepEqual(n[1].position, { x: 0, y: 165 }, "input not changed");
  const loose = [node("z", "constant", 7, 7)]; assert.equal(V.placeNodes(loose, [], new Set(), {})[0], loose[0]);
});
