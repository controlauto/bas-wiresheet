import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { runSteps } from "./steps_exec.mjs";
const root = new URL("../", import.meta.url), text = (p) => readFileSync(new URL(p, root), "utf8");
const S = await import("data:text/javascript," + encodeURIComponent(text("frontend/src/steps.js")));
const V = await import("data:text/javascript," + encodeURIComponent(text("frontend/src/view.js")));
const RT = createRequire(import.meta.url)("../custom_components/bas_wiresheet/runtime/runtime.js");
const catalog = JSON.parse(text("custom_components/bas_wiresheet/runtime/blocks.json"));
RT.setMacroCatalog(catalog.blocks);
const program = JSON.parse(text("tests/fixtures/steps_program.json"));
const edges = (s) => s.wires.map((w) => ({ id: w.id, source: w.from.block, sourceHandle: w.from.port, target: w.to.block, targetHandle: w.to.port }));
const build = (s) => S.buildSteps(s.blocks, edges(s), { catalog, rems: (s.t3000 || {}).rems || [] });
const words = { label: () => "", refName: (id) => id };
const block = (id, type, params = {}, extra = {}) => ({ id, type, params, position: { x: 0, y: 0 }, ...extra });
const wires = (l) => l.map(([a, b], i) => ({ id: `w${i}`, from: { block: a.split(".")[0], port: a.split(".")[1] }, to: { block: b.split(".")[0], port: b.split(".")[1] } }));

test("every block is on a card, and the program's comments are the sections", () => {
  const st = build(program);
  assert.deepEqual(program.blocks.filter((b) => !st.host.has(b.id)).map((b) => b.id), []);
  assert.deepEqual(st.sections.map((s) => s.text).filter(Boolean), ["FAN AND PUMP", "LOW LIMIT"]);
  assert.ok(st.cards.length < program.blocks.length / 3, `${program.blocks.length} blocks, ${st.cards.length} cards`);
  const all = st.cards.map((c) => S.cardText(c, words)).join("\n");
  assert.ok(!/Reached|IF →|undefined|null|NaN/.test(all), all);
  assert.match(all, /VAR10 > 100/);
});

test("the words calculate what the sheet calculates", () => {
  const st = build(program), full = RT.expandPanels(program).sheet, pts = new Set();
  full.blocks.forEach((b) => { const p = S.pointKey(b); if (p) pts.add((b.type.startsWith("cb_local") ? "L:" : "") + p); });
  let seed = 7; const rnd = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
  for (let i = 0; i < 3000; i++) {
    const rt = RT.createRuntime(program), env = {};
    pts.forEach((p) => { const v = [0, 1, 38, 40, 100, 60, Math.round(rnd() * 200) / 2][Math.floor(rnd() * 7)]; env[p.replace("L:", "")] = v; rt.setPoint(p, v); });
    const snap = rt.tick(1000), r = runSteps(st, env);
    full.blocks.filter((b) => /_write$/.test(b.type)).forEach((b) => { const d = snap.displays[b.id].value, p = S.pointKey(b); if (d.q === "good") assert.ok(Math.abs(Number(d.v) - r[p]) < 1e-6, `${p}: sheet ${d.v}, words ${r[p]}, ${JSON.stringify(env)}`); });
  }
});

test("a loop through a Last Scan Value block is shown, not followed forever", () => {
  const s = { blocks: [block("start", "t3_read", { point: "VAR1", value_type: "boolean" }), block("or", "or"), block("p", "previous_scan", { value_type: "boolean" }), block("o", "t3_write", { point: "OUT1", value_type: "boolean" })],
    wires: wires([["start.value", "or.a"], ["p.out", "or.b"], ["or.out", "p.in"], ["or.out", "o.in"]]) };
  const st = build(s);
  s.blocks.forEach((b) => assert.ok(st.host.has(b.id), b.id));
  assert.ok(st.cards.length <= 3);
});

test("a loop without that block does not hang the view", () => {
  const s = { blocks: [block("a", "add"), block("b", "add"), block("o", "t3_write", { point: "VAR1" })], wires: wires([["a.out", "b.a"], ["b.out", "a.a"], ["b.out", "o.in"]]) };
  assert.ok(build(s).cards.length);
});

test("cards of a section do not overlap", () => {
  const st = build(program), h = (id) => 60 + (id.length * 37) % 200, { pos, frames } = S.stepsLayout(st, (id) => ({ w: 400, h: h(id) }), 1.6);
  const r = st.cards.map((c) => ({ ...pos[c.id], h: h(c.id) }));
  r.forEach((a, i) => r.slice(i + 1).forEach((b) => assert.ok(a.x + 400 <= b.x || b.x + 400 <= a.x || a.y + a.h <= b.y || b.y + b.h <= a.y)));
  assert.ok(r.every((a) => frames.some((f) => a.x >= f.x && a.x + 400 <= f.x + f.w && a.y >= f.y && a.y + a.h <= f.y + f.h)));
});

test("names without the equipment they all share", () => {
  assert.equal(S.commonPrefix(["AHU-1 Supply Temp", "AHU-1 Mixed Temp", "AHU-1 Fan"]), "AHU-1");
  assert.ok(!S.commonPrefix(["Supply Temp", "Mixed Temp", "Fan"]));
});

test("plain block names, sheet groups", () => {
  assert.equal(V.plainLabel({ type: "select", label: "Reached → VAR29", assign: "VAR29" }), "Set VAR29");
  assert.equal(V.plainLabel({ type: "and", label: "Reached", seq: [30, 0] }), "Line 30 runs when");
  assert.equal(V.plainLabel({ type: "and", label: "Fan ready" }), "Fan ready");
  const g = V.sheetGroups([{ id: "m", name: "Loop", mode: "monitoring" }, { id: "b", name: "x", mode: "t3000", instance: 7, program: 10 }, { id: "a", name: "z", mode: "t3000", instance: 7, program: 2 }]);
  assert.deepEqual(g.map((x) => [x.name, x.sheets.map((s) => s.id)]), [["Controller 7", ["a", "b"]], ["Monitoring", ["m"]]]);
});

test("a wire closes a loop only without a Last Scan Value block on the way", () => {
  const n = (id, type) => ({ id, type: "bas", data: { block: { id, type } } }), w = (a, b) => ({ source: a, sourceHandle: "out", target: b, targetHandle: "a" });
  const ns = [n("a", "add"), n("b", "add"), n("p", "previous_scan")];
  assert.equal(V.closesLoop(ns, [w("a", "b")], w("b", "a")), true);
  assert.equal(V.closesLoop(ns, [], w("a", "a")), true);
  assert.equal(V.closesLoop(ns, [w("a", "b")], w("a", "b")), false);
  assert.equal(V.closesLoop(ns, [w("a", "b"), w("b", "p")], w("p", "a")), false);
  assert.equal(V.closesLoop(ns, [w("a", "p"), w("p", "b")], w("b", "a")), false);
});
