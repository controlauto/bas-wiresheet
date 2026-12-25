// 0.19.1: states of sheets, unique names, tabs, views, unsaved work, causes, themes and simulation tests.
import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import * as P from "../frontend/src/project.js";
import * as W from "../frontend/src/workspace.js";
import * as R from "../frontend/src/recovery.js";
import { causes } from "../frontend/src/why.js";
import { runTest, sameValue, record, valueAtTime } from "../frontend/src/simtest.js";
import { lightColor, lightCss } from "../frontend/src/theme.js";
const RT = createRequire(import.meta.url)("../custom_components/bas_wiresheet/runtime/runtime.js");
const memory = () => { const m = new Map(); return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => m.set(k, v), removeItem: (k) => m.delete(k) }; };
const ids = (l) => l.map((b) => b.id), O = { sha256: "a", bytes: 10, logic: "L1" };

test("states of a sheet come from evidence only", () => {
  const program = { readback: "populated", logic: "L1" };
  assert.deepEqual(ids(P.sheetBadges({ id: "a" }, { info: { kind: "documentation", logic: "L1" }, program })), ["documentation", "original"]);
  assert.deepEqual(ids(P.sheetBadges({ id: "a" }, { info: { kind: "documentation", logic: "L0" }, program })), ["documentation", "outdated"]);
  assert.deepEqual(ids(P.sheetBadges({ id: "b", draft_version: 1 }, { info: { kind: "editable_copy", origin: O }, program })), ["working"], "a new copy is neither compiled nor verified");
  assert.deepEqual(ids(P.sheetBadges({ id: "b" }, { info: { kind: "editable_copy", origin: O, compiled: { logic: "L2", bytes: 12 } }, program })), ["working", "modified", "compiled"]);
  assert.ok(!ids(P.sheetBadges({ id: "b" }, { info: { kind: "editable_copy", origin: O, compiled: { logic: "L2" } }, program, dirty: true })).includes("compiled"), "unsaved changes were not compiled");
  const lost = ids(P.sheetBadges({ id: "a" }, { info: { kind: "documentation", logic: "L1" }, program: { readback: "inconsistent", logic: "L1" } })); assert.ok(lost.includes("readback") && !lost.includes("original"));
});
test("the authoritative sheet, and never a guess", () => {
  const index = new Map([["d", { kind: "documentation", logic: "L1" }], ["e", { kind: "editable_copy", compiled: { logic: "L1" } }]]), rows = [{ id: "e" }, { id: "d" }], p = { readback: "populated", logic: "L1" };
  assert.equal(P.authoritative(rows, index, p).id, "d"); assert.equal(P.authoritative([{ id: "e" }], index, p).id, "e");
  assert.equal(P.authoritative(rows, index, { ...p, logic: "L9" }).id, null); assert.equal(P.authoritative(rows, index, { ...p, readback: "inconsistent" }).id, null); assert.equal(P.authoritative(rows, index, null).id, null);
});
test("names: no two new copies share one", () => {
  const rows = [{ name: "Fans" }, { name: "Fans · Working Copy 01" }, { name: "Pumps" }, { name: "pumps" }];
  assert.equal(P.uniqueName("Fans", rows), "Fans · Working Copy 02"); assert.equal(P.uniqueName("Fans · Working Copy 01", rows), "Fans · Working Copy 02"); assert.equal(P.uniqueName("Fans (editable)", rows), "Fans · Working Copy 02");
  assert.deepEqual([...P.doubleNames(rows)], ["pumps"]);
});
test("opening view: sections for new users, the full sheet for who already had a workspace", () => {
  assert.equal(W.load(memory()).openAs, "sections");
  const s = memory(); s.setItem(W.KEY, JSON.stringify({ tabs: [], panels: {} })); assert.equal(W.load(s).openAs, "full"); assert.equal(W.load(s).theme, "dark");
  s.setItem(W.KEY, JSON.stringify({ tabs: [], openAs: "nonsense" })); assert.ok(W.OPEN_AS.some(([k]) => k === W.load(s).openAs));
});
test("tabs: reopened, pinned and renamed", () => {
  let w = W.openTab(W.openTab(W.blank(), { tab: "sheet", id: "a" }, "A"), { tab: "sheet", id: "b" }, "B");
  w = W.closeTab(w, "sheet:a"); assert.equal(w.tabs.length, 1); w = W.reopenTab(w); assert.equal(w.active, "sheet:a"); assert.equal(W.reopenTab(w), w);
  w = W.pinTab(w, "sheet:a"); assert.equal(w.tabs[0].key, "sheet:a"); w = W.nameTab(w, "sheet:a", " Fans "); assert.equal(w.tabs[0].title, "Fans"); assert.equal(W.nameTab(w, "sheet:a", "").tabs[0].title, undefined);
});
test("unsaved work is found again, and only when it differs", () => {
  const s = memory(), draft = { id: "a", blocks: [], wires: [], name: "A" }, mine = { ...draft, blocks: [{ id: "x", type: "and", params: {} }] };
  R.keep(s, mine, 3); assert.equal(R.find(s, "a", draft, 3).sheet.blocks.length, 1); assert.ok(!R.find(s, "a", draft, 3).newer); assert.ok(R.find(s, "a", draft, 4).newer);
  assert.equal(R.find(s, "a", mine, 3), null); assert.equal(R.find(s, "b", draft, 1), null); R.keep(s, mine, 3); R.drop(s, "a"); assert.equal(R.find(s, "a", draft, 3), null);
});
test("causes are sorted by name, and a name that says nothing is left out", () => {
  const n = (id, text, children = [], type = "t3_read") => ({ id, port: "value", text, value: "1", type, children });
  const got = causes(n("o", "OUT1 Fan", [n("f", "Freeze stat"), n("a", "Common alarm"), n("z", "VAR7"), n("d", "Delay", [], "on_delay"), n("m", "Manual override")]));
  assert.deepEqual(got.map(([t, l]) => [t, l.map((x) => x.id)]), [["Safety and interlocks", ["f"]], ["Alarms and faults", ["a"]], ["Manual overrides", ["m"]], ["Timers", ["d"]]]);
});
test("simulation tests: expected against actual, with a power cycle", () => {
  const b = (id, type, params = {}) => ({ id, type, params, position: { x: 0, y: 0 } }), w = (id, a, p, c, q) => ({ id, from: { block: a, port: p }, to: { block: c, port: q } });
  const sheet = { schema: "bas-wiresheet/1", id: "s", name: "s", mode: "t3000", equipment: [], blocks: [b("i", "t3_read", { point: "IN1", value_type: "boolean" }), b("d", "on_delay", { delay_s: 10 }), b("o", "t3_write", { point: "OUT1", value_type: "boolean" })], wires: [w("w1", "i", "value", "d", "in"), w("w2", "d", "out", "o", "in")] };
  const t = { duration_s: 60, points: {}, events: [{ t: 5, point: "IN1", value: 1 }, { t: 30, power: true }], expect: [{ t: 10, id: "o", value: "off" }, { t: 20, id: "o", value: "on" }, { t: 33, id: "o", value: "off" }, { t: 45, id: "o", value: "on" }] };
  const r = runTest(RT, sheet, t); assert.ok(r.ok, JSON.stringify(r.rows)); assert.equal(runTest(RT, sheet, { ...t, expect: [{ t: 20, id: "o", value: "off" }] }).ok, false); assert.equal(runTest(RT, sheet, { ...t, expect: [] }).ok, false, "nothing expected is not a pass");
  assert.ok(sameValue("on", 1) && sameValue("50", 50.01) && !sameValue("50", 51) && !sameValue("0", null));
  const l = []; [1, 1, 2].forEach((v, i) => record(l, i, v)); assert.equal(l.length, 2); assert.equal(valueAtTime(l, 1.5), 1);
});
test("light theme: grounds become light, text dark, and text on a solid color stays", () => {
  const lum = (h) => [1, 3, 5].reduce((s, i, k) => s + parseInt(h.slice(i, i + 2), 16) * [0.3, 0.59, 0.11][k], 0);
  assert.ok(lum(lightColor("0d1117")) > 225); assert.ok(lum(lightColor("e6edf3")) < 70); assert.equal(lightColor("0d1117cc").slice(7), "cc");
  assert.match(lightCss(".a { background: var(--accent); color: #111; }"), /color: #111/); assert.doesNotMatch(lightCss(".b { background: #111; }"), /#111/); assert.doesNotMatch(lightCss(":host { --pane2: #1b2430; }"), /1b2430/); assert.match(lightCss(".fp-tab { color: #fff; }"), /#fff/);
});

test("equipment related to a point: only what its running programs show", () => {
  const org = { equipment: [{ id: "a", name: "AHU-1", members: ["program:1:2", "program:1:3"] }, { id: "b", name: "HX-1", members: ["program:1:6"] }, { id: "c", name: "Other", members: ["program:2:2"] }] };
  const r = { writers: [{ kind: "program", slot: 2, lines: [10] }], readers: [{ kind: "program", slot: 3, lines: [20] }, { kind: "sheet", slot: 6, draft: true, blocks: ["x"] }] };
  assert.deepEqual(P.relatedEquipment(org, 1, r), [{ id: "a", name: "AHU-1", how: "written by PRG2; read by PRG3" }]);
});
