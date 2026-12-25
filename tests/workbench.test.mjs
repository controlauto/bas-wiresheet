// The workbench: tree, grouping, references, tabs, history, stored workspace, points database, code map and explanations.
import test from "node:test";
import assert from "node:assert/strict";
import * as P from "../frontend/src/project.js";
import * as W from "../frontend/src/workspace.js";
import * as D from "../frontend/src/pointsdb.js";
import { codeMap, lineKind } from "../frontend/src/codemap.js";
import { lineDiff } from "../frontend/src/listing.js";
import { leaves, why } from "../frontend/src/why.js";
import { compatibleReplacement, insertIntoWire } from "../frontend/src/editing.js";
import { addFunction, fromFunction, toFunction } from "../frontend/src/functions.js";

const sig = (writes, reads, comments = []) => ({ writes, reads, comments, locals: [], unread: 0 });
const prog = (slot, description, signals, more = {}) => ({ instance: 900001, slot, description, label: "", on: true, used: 400, limit: 2000, readback: "populated", versions: 1, signals, ...more });
const DATA = {
  site: "Demo", read_state: { 900001: { state: "current" } },
  controllers: [{ instance: 900001, name: "Plant", model: "T3-BB", device_id: "d1", caps: { full: true }, online: "unknown" }, { instance: 900009, name: "Sim", model: "T3-LB", device_id: null, simulated: true, caps: {}, online: "unknown" }],
  programs: [prog(1, "AHU-1 FANS", sig({ OUT1: [20], VAR5: [30] }, { IN1: [20] }, [[10, "AHU-1 SUPPLY FAN"], [40, "PROOF"]])), prog(2, "AHU-1 ALARMS", sig({ OUT1: [90], VAR9: [20, 40] }, { VAR5: [20] })),
    prog(3, "HX-1 PUMPS", sig({ OUT5: [20] }, { VAR30: [20] })), prog(4, "COMMON", sig({ VAR30: [20] }, { VAR9: [20] })), prog(5, "OLD", { ...sig({}, {}), comments: [] }, { used: 60, metadata: 60, readback: "inconsistent" }), prog(6, "", sig({}, {}), { used: 0, readback: "empty" })],
  sheets: [{ id: "p1", name: "Fans", mode: "t3000", instance: 900001, slot: 1, kind: "documentation", blocks: 9, reads: {}, writes: {}, entities: [], exposed: [] }, { id: "p1-edit", name: "Fans edit", mode: "t3000", instance: 900001, slot: 1, kind: "editable_copy", blocks: 9, reads: { IN1: ["a"] }, writes: { OUT1: ["b"] }, entities: [], exposed: [{ block: "k", param: "value", point: "VAR30" }] }, { id: "room", name: "Room", mode: "monitoring", instance: null, slot: null, kind: "monitoring", blocks: 3, reads: {}, writes: {}, entities: [], exposed: [] }],
};
const ROWS = [{ id: "p1", name: "Fans", mode: "t3000", instance: 900001, program: 1, slots: [] }, { id: "p1-edit", name: "Fans edit", mode: "t3000", instance: 900001, program: 1, slots: [{ target: "t3000:900001:1", status: "loaded", conflict: true }] }, { id: "room", name: "Room", mode: "monitoring", instance: null, program: null, slots: [] }];
const label = (nodes) => P.flatten(nodes).map((x) => x.node.label);

test("suggested equipment: names, shared programs, reasons, and nothing stored before it is accepted", () => {
  const s = P.suggestEquipment(DATA), by = Object.fromEntries(s.map((g) => [g.name, g]));
  assert.deepEqual(by["AHU-1"].members.map((m) => m.slot), [1, 2]);
  assert.deepEqual(by["HX-1"].members.map((m) => m.slot), [3]);
  assert.deepEqual(by["Shared programs"].members.map((m) => m.slot), [4]);
  assert.match(by["Shared programs"].members[0].why, /connected to/);
  const org = P.emptyOrg(), placed = { ...org, equipment: [{ id: "e1", name: "My unit", instance: 900001, members: ["program:900001:2"], shared: false, commissioning: "" }] };
  const next = P.acceptSuggestions(placed, s);
  assert.deepEqual(next.equipment[0].members, ["program:900001:2"], "what an engineer placed stays");
  assert.deepEqual(next.equipment.find((e) => e.name === "AHU-1").members, ["program:900001:1"]);
  assert.equal(org.equipment.length, 0);
  assert.deepEqual(P.equipmentTags("CHW PUMP 2 for AHU205 and hx-402, not SHX5"), ["PUMP-2", "AHU-205", "HX-402"]);
});

test("suggested equipment: short names and programs with parts for several units", () => {
  const s = P.suggestEquipment({ controllers: [], sheets: [], programs: [prog(1, "AHU205 MAP", sig({}, {})), prog(2, "A205_ENABLE", sig({}, {})), prog(3, "HX_401-A", sig({}, {}, [[10, "HX401_A_DEMAND"]])), prog(4, "HX_402-A", sig({}, {}, [[10, "HX402_A_DEMAND"]])),
    prog(5, "HX_ALARMS", sig({}, {}, [[10, "HX_ALARMS_FINAL"], [30, "HX402 LOW DT"], [140, "HX401 LOW DT"], [230, "HX401 NORMAL"]]))] }), by = Object.fromEntries(s.map((g) => [g.name, g.members.map((m) => m.slot)]));
  assert.deepEqual(by, { "AHU-205": [1, 2], "HX-401": [3], "HX-402": [4], "Shared programs": [5] });
  assert.deepEqual(P.shortTags("C205 and A205", new Set(["CH-205", "CHWP-205", "AHU-205"])), ["AHU-205"], "an ambiguous short name is not guessed");
});

test("tree: controllers, equipment, shared references, virtual controllers, inconsistent slots and unsaved changes", () => {
  const org = { ...P.emptyOrg(), equipment: [{ id: "e1", name: "AHU-1", instance: 900001, members: ["program:900001:1", "program:900001:4"], shared: false, commissioning: "pending" }, { id: "e2", name: "HX-1", instance: 900001, members: ["program:900001:3", "program:900001:4"], shared: false, commissioning: "" }] };
  const before = JSON.stringify([DATA, ROWS, org]), tree = P.buildTree({ data: DATA, sheets: ROWS, org, dirty: new Set(["p1-edit"]) }), all = P.flatten(tree).map((x) => x.node);
  assert.equal(JSON.stringify([DATA, ROWS, org]), before, "building the tree changes nothing");
  assert.deepEqual(tree.map((n) => n.label), ["Demo", "Virtual Controllers", "Monitoring Sheets", "Templates and Libraries"]);
  const shared = all.filter((n) => n.ref === "program:900001:4"); assert.equal(shared.length, 2); assert.deepEqual(shared[0].shared, ["HX-1"]);
  const p1 = all.find((n) => n.ref === "program:900001:1"); assert.equal(p1.go.id, "p1"); assert.ok(p1.dirty); assert.ok(p1.badges.some((b) => b.id === "conflict"));
  assert.ok(p1.children.some((n) => n.label === "AHU-1 supply fan" && n.go.line === 10)); assert.ok(p1.children.some((n) => n.ref === "sheet:p1-edit"));
  const bad = all.find((n) => n.ref === "program:900001:5"); assert.equal(bad.badges[0].id, "readback"); assert.ok(!bad.badges.some((b) => b.id === "on")); assert.equal(bad.go.tab, "program");
  assert.ok(!all.some((n) => n.ref === "program:900001:6"), "empty slots are not listed");
  assert.ok(all.find((n) => n.key === "c:900001").badges.some((b) => b.id === "comm"));
  assert.deepEqual(all.filter((n) => n.type === "resource" && n.key.startsWith("c:900001")).length, P.RESOURCES.length);
  assert.equal(new Set(all.map((n) => n.key)).size, all.length, "keys are unique");
  const open = P.buildTree({ data: DATA, sheets: ROWS, org: { ...org, sections: { p1: { line10: "Start" } } }, outlines: { p1: { sections: [{ key: "line10", name: "x", blocks: [{ id: "b1", title: "AND", type: "and" }] }], loose: [] } } });
  const b = P.flatten(open).find((x) => x.node.type === "block"); assert.deepEqual(b.path.map((n) => n.label), ["Demo", "Plant", "AHU-1", "PRG1 – AHU-1 FANS", "Start", "AND"]);
});

test("tree search: by name, slot, point and state, with the parents of each hit", () => {
  const tree = P.buildTree({ data: DATA, sheets: ROWS, org: P.emptyOrg() });
  assert.ok(label(P.filterTree(tree, "alarms").tree).includes("PRG2 – AHU-1 ALARMS")); assert.ok(!label(P.filterTree(tree, "alarms").tree).includes("PRG3 – HX-1 PUMPS"));
  const byPoint = P.filterTree(tree, "out1"); assert.equal(byPoint.hits, 2); assert.ok(byPoint.open.has("c:900001"));
  assert.ok(label(P.filterTree(tree, "", { state: "problems" }).tree).includes("PRG5 – OLD")); assert.equal(P.filterTree(tree, "zzz").hits, 0);
});

test("references: writers and readers across programs, and what several writers mean", () => {
  const r = P.crossReferences(DATA);
  assert.deepEqual(r.get("900001:OUT1").writers.filter((w) => w.kind === "program").map((w) => w.slot), [1, 2]);
  assert.equal(P.writerState(r.get("900001:OUT1")).level, "review"); assert.equal(P.writerState(r.get("900001:OUT1"), ["writers:900001:OUT1"]).level, "ok");
  assert.equal(P.writerState(r.get("900001:VAR9")).level, "info", "several lines of one program are normal");
  assert.equal(P.writerState(r.get("900001:VAR30")).level, "review", "a program and a parameter exposed to Home Assistant");
  assert.equal(P.writerState({ point: "VAR99", writers: [{ kind: "sheet", draft: true }], readers: [] }).level, "single", "a draft is not a conflict");
  assert.equal(P.writerState(r.get("900001:IN1")).level, "none");
  assert.deepEqual(P.relatedPrograms(DATA, r, 900001, 4).map((x) => [x.slot, x.to, x.from]), [[2, [], ["VAR9"]], [3, ["VAR30"], []]]);
  assert.ok(!r.get("900001:OUT1").writers.some((w) => w.id === "p1"), "a documentation sheet does not repeat its program");
});

test("alarms: only what was read is said", () => { assert.deepEqual([undefined, { active: null, error: "x" }, { active: 0 }].map((a) => P.alarmBadge(a).length), [0, 0, 0]); assert.equal(P.alarmBadge({ active: 2, at: 1 })[0].text, "2 alarms"); });
test("memory levels", () => { assert.deepEqual([null, 1499, 1500, 1799, 1800, 2000, 2001].map((b) => P.memoryLevel(b)), ["unknown", "green", "yellow", "yellow", "orange", "orange", "red"]); assert.equal(P.memoryLevel(1000, 2000, { yellow: 40, orange: 60 }), "yellow"); });

test("tabs, back and forward, and a workspace that comes back", () => {
  let w = W.blank(); w = W.openTab(w, { tab: "sheet", id: "a" }, "A"); w = W.openTab(w, { tab: "sheet", id: "b", block: "x", vp: { x: 1 } }, "B"); w = W.openTab(w, { tab: "controller", instance: 1, section: "IN" }, "C"); w = W.openTab(w, { tab: "controller", instance: 1, section: "BAK" });
  assert.deepEqual(w.tabs.map((t) => t.key), ["sheet:a", "sheet:b", "controller:1"]); assert.equal(w.tabs[2].section, "BAK"); assert.equal(w.tabs[1].block, undefined, "a tab is a sheet, not a place in it");
  w = W.closeTab(w, "controller:1"); assert.equal(w.active, "sheet:b"); w = W.closeTab(w, "sheet:a"); assert.equal(w.active, "sheet:b"); assert.equal(W.closeTab(w, "sheet:b").active, null);
  const store = new Map(), s = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v) };
  w = { ...w, pinned: ["c:1"], places: { b: { fn: "f1", folders: true, vp: { x: 1, y: 2, zoom: 1 } } }, panels: { ...w.panels, treeWidth: 333, focus: true } }; W.save(s, w);
  const again = W.load(s); assert.equal(again.active, "sheet:b"); assert.deepEqual(again.places, w.places); assert.equal(again.panels.treeWidth, 333); assert.equal(again.panels.focus, false); assert.deepEqual(again.pinned, ["c:1"]);
  store.set(W.KEY, "{broken"); assert.deepEqual(W.load(s), W.blank()); store.set(W.KEY, '{"tabs":7,"panels":{"tree":"yes"}}'); assert.equal(W.load(s).panels.tree, true);
  const at = (id, x) => ({ go: { tab: "sheet", id, vp: { x } }, label: id }); let h = W.leave(W.leave(W.history(), at("a", 1)), at("a", 9)); assert.equal(h.past.length, 1, "the same place twice is one step");
  let r = W.back(h, at("b", 0)); assert.equal(r.to.label, "a"); r = W.forward(r.h, at("a", 1)); assert.equal(r.to.label, "b"); assert.equal(W.back(W.history(), at("a")).to, null);
});

test("points database: rows, filters, CSV lists and I/O schedules", () => {
  const refs = P.crossReferences(DATA), names = { "900001:IN1": { name: "SUPPLY TEMP", unit: "Deg.F" }, "900001:OUT1": { name: "SF START", protection: "locked", reason: "Protected safety point" }, "900001:VAR100": { name: "SPARE" } };
  const rows = D.pointRows({ data: DATA, refs, names, org: { ...P.emptyOrg(), equipment: [{ id: "e", name: "AHU-1", instance: 900001, members: ["program:900001:1"], commissioning: "pending" }] } }), out1 = rows.find((r) => r.point === "OUT1");
  assert.deepEqual([out1.writers, out1.equipment, out1.safety, out1.commissioning, out1.owner], [[1, 2], "AHU-1", "Locked", "Pending", "Several writers"]);
  assert.deepEqual(D.filterPoints(rows, { q: "prg3" }).map((r) => r.point), ["OUT5", "VAR30"]); assert.deepEqual(D.filterPoints(rows, { q: "out1" }).map((r) => r.point), ["OUT1"]); assert.deepEqual(D.filterPoints(rows, { show: "unused" }).map((r) => r.point), ["VAR100"]);
  assert.deepEqual(["IN-07", "AI 7", "DO3", "bv:12", "UI7", "X4", "OUT 001"].map(D.pointAddress), ["IN7", "IN7", "OUT3", "VAR12", "IN7", null, "OUT1"]);
  const csv = D.parseCsv('\uFEFFAddress;Function text;Units\r\nAI1;"SUPPLY ""TEMP""; AIR";Deg.C\r\nDO1;SF START;\r\nDO1;TWICE;\r\nAI30;NOT THERE;\r\nterm;x;\r\n'), cols = D.guessColumns(csv[0]);
  assert.deepEqual(csv[1], ["AI1", 'SUPPLY "TEMP"; AIR', "Deg.C"]); assert.equal(cols.address, 0); assert.equal(cols.unit, 2);
  const res = D.comparePoints(csv.slice(1), { ...cols, name: 1, description: undefined }, rows, 900001), by = (s) => res.filter((r) => r.state === s).map((r) => r.point || r.address);
  assert.deepEqual([by("different"), by("same"), by("duplicate"), by("missing"), by("skipped"), by("extra")], [["IN1"], ["OUT1"], ["OUT1"], ["IN30"], ["term"], ["OUT5"]]);
  assert.equal(D.toCsv(["a"], [["=1+1"], ["-5"], ['x"y,']]), 'a\r\n\'=1+1\r\n-5\r\n"x""y,"');
});

test("Control Basic lines and blocks point at each other", () => {
  const sheet = { blocks: [{ id: "a", type: "t3_read", params: { point: "IN1" } }, { id: "c", type: "compare", params: {}, seq: [20, 1] }, { id: "w", type: "t3_write", params: { point: "OUT1" } }, { id: "x", type: "constant", params: {} }], wires: [{ from: { block: "a" }, to: { block: "c" } }, { from: { block: "c" }, to: { block: "w" } }] };
  const m = codeMap(sheet, "10 REM FAN\r\n20 IF IN1 > 5 THEN OUT1 = 1 ELSE OUT1 = 0\r\n30 VAR2 = OUT1\r\n40 GOTO 10");
  assert.deepEqual([...m.byBlock.get("c")], [20]); assert.deepEqual([...m.byBlock.get("w")], [20]); assert.deepEqual([...m.byBlock.get("a")], [20], "goes with the line it feeds"); assert.equal(m.byBlock.has("x"), false); assert.equal(m.byLine.has(30), false);
  assert.deepEqual(m.lines.map((l) => lineKind(l.text)), ["rem", "if", "", "jump"]);
  assert.deepEqual(lineDiff("10 A\n20 B\n30 C", "10 A\n20 X\n30 C").map((r) => r.t), [" ", "-", "+", " "]);
});

const CAT = { port_types: {}, blocks: Object.fromEntries([["t3_read", [], ["value"]], ["constant", [], ["value"]], ["compare", ["a", "b"], ["out"]], ["and", ["a", "b", "c"], ["out"]], ["or", ["a", "b"], ["out"]], ["not", ["in"], ["out"]], ["select", ["s", "a", "b"], ["out"]], ["t3_write", ["in"], []]].map(([t, i, o]) => [t, { label: t, params: [], inputs: i.map((id) => ({ id, label: id, type: ["compare", "t3_write"].includes(t) || (t === "select" && id !== "s") ? "number" : "boolean" })), outputs: o.map((id) => ({ id, label: id, type: ["t3_read", "constant", "select"].includes(t) ? "number" : "boolean" })) }])) };
test("why an output is off: only what decided it, with simulated or live values as they are", () => {
  const w = (id, f, t, p) => ({ id, from: { block: f, port: f === "t" || f === "k" ? "value" : "out" }, to: { block: t, port: p } });
  const sheet = { blocks: [{ id: "t", type: "t3_read", params: {} }, { id: "k", type: "constant", params: {} }, { id: "c", type: "compare", params: { op: ">" } }, { id: "n", type: "not", params: {} }, { id: "g", type: "and", params: {} }, { id: "o", type: "t3_write", params: {} }], wires: [w("1", "t", "c", "a"), w("2", "k", "c", "b"), w("3", "c", "g", "a"), w("4", "n", "g", "b"), w("5", "g", "o", "in"), w("6", "g", "n", "in")] };
  const v = (x) => ({ v: x, q: "good" }), snapshot = { wires: { 1: v(50), 2: v(60), 3: v(false), 4: v(true), 5: v(false), 6: v(false) }, displays: {}, blocks: { t: { outputs: { value: v(50) } }, k: { outputs: { value: v(60) } }, c: { outputs: { out: v(false) } }, n: { outputs: { out: v(true) } }, g: { outputs: { out: v(false) } } } };
  const env = { sheet, snapshot, title: (b) => b.id, text: (o) => String(o.v), catalog: CAT }, r = why(env, "o");
  assert.equal(r.state, false); assert.deepEqual(r.children[0].children.map((x) => x.id), ["c"], "the true input did not decide"); assert.equal(r.children[0].other, 1);
  assert.equal(r.children[0].children[0].rule, "50 is not above 60"); assert.deepEqual(leaves(r).map((x) => x.id), ["c"]);
  snapshot.wires[3] = v(true); snapshot.blocks.c.outputs.out = v(true); snapshot.blocks.n.outputs.out = snapshot.wires[4] = v(false); env.index = null;
  assert.match(JSON.stringify(why(env, "o")), /Feedback/); snapshot.blocks.t.outputs.value = snapshot.wires[1] = { v: null, q: "stale", reason: "old" }; env.index = null; const q = why(env, "c"); assert.equal(q.rule, ""); assert.match(q.children[0].note, /stale. old/);
});

test("editing: replace a block and keep what fits, insert into a wire, function blocks", () => {
  const e = (id, s, sh, t, th) => ({ id, source: s, sourceHandle: sh, target: t, targetHandle: th }), edges = [e("1", "x", "out", "g", "a"), e("2", "y", "out", "g", "b"), e("3", "g", "out", "z", "in"), e("9", "x", "out", "z", "b")], bool = () => "boolean";
  const r = compatibleReplacement({ id: "g", type: "and", label: "and", params: {} }, "or", {}, edges, CAT, bool); assert.equal(r.kept, 3); assert.equal(r.block.label, "or"); assert.equal(r.edges.length, 4);
  const n = compatibleReplacement({ id: "g", type: "and", label: "Mine", params: {} }, "not", {}, edges, CAT, bool); assert.deepEqual(n.lost.map((x) => x.id), ["2"], "what does not fit is reported"); assert.equal(n.block.label, "Mine");
  assert.deepEqual(insertIntoWire({ type: "not", params: {} }, "boolean", CAT), { in: "in", out: "out" }); assert.equal(insertIntoWire({ type: "not", params: {} }, "number", CAT), null);
  const nodes = [{ id: "a", position: { x: 50, y: 60 }, data: { block: { id: "a", type: "and", params: {}, seq: [10, 1], group: "S" } } }, { id: "b", position: { x: 90, y: 60 }, data: { block: { id: "b", type: "not", params: {} } } }];
  const org = addFunction(P.emptyOrg(), toFunction(nodes, [e("w", "a", "out", "b", "in"), e("v", "b", "out", "q", "in")], new Set(["a", "b"]), "F")), f = org.library[0]; assert.equal(f.id, "fn1"); assert.equal(f.wires.length, 1); assert.equal(f.blocks[0].seq, undefined);
  assert.deepEqual(fromFunction(f, { x: 5, y: 5 }, () => "bas").nodes[1].position, { x: 45, y: 5 });
});

test("a project with 50 controllers and 800 programs stays quick", () => {
  const controllers = Array.from({ length: 50 }, (_, i) => ({ instance: 1000 + i, name: `C${i}`, model: "T3-BB", caps: {}, online: "unknown" })), programs = controllers.flatMap((c) => Array.from({ length: 16 }, (_, k) => ({ ...prog(k + 1, `AHU-${k >> 2} P${k}`, sig(Object.fromEntries(Array.from({ length: 20 }, (_, n) => [`VAR${n + k * 5}`, [10]])), Object.fromEntries(Array.from({ length: 20 }, (_, n) => [`VAR${n + k * 5 + 10}`, [10]])))), instance: c.instance })));
  const data = { ...DATA, controllers, programs, sheets: [] }, t0 = performance.now(), refs = P.crossReferences(data), tree = P.buildTree({ data, sheets: [], org: P.acceptSuggestions(P.emptyOrg(), P.suggestEquipment(data)) }); P.filterTree(tree, "ahu-2 p9"); D.pointRows({ data, refs, names: {}, org: P.emptyOrg() });
  const ms = performance.now() - t0; assert.ok(ms < 1500, `${Math.round(ms)} ms`);
});
