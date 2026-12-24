import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
const root = new URL("../", import.meta.url), text = (p) => readFileSync(new URL(p, root), "utf8");
const load = (p) => import("data:text/javascript," + encodeURIComponent(text(p)));
const S = await load("frontend/src/steps.js"), F = await load("frontend/src/flow.js");
const RT = createRequire(import.meta.url)("../custom_components/bas_wiresheet/runtime/runtime.js");
const catalog = JSON.parse(text("custom_components/bas_wiresheet/runtime/blocks.json"));
RT.setMacroCatalog(catalog.blocks);
const program = JSON.parse(text("tests/fixtures/steps_program.json"));
const flowOf = (s) => {
  const by = new Map(s.blocks.map((b) => [b.id, b]));
  const st = S.buildSteps(s.blocks, s.wires.map((w) => ({ id: w.id, source: w.from.block, sourceHandle: w.from.port, target: w.to.block, targetHandle: w.to.port })), { catalog, rems: (s.t3000 || {}).rems || [] });
  return F.buildFlow(st, { blockOf: (id) => ({ outs: (catalog.blocks[by.get(id).type] || { outputs: [] }).outputs }) });
};
/** Runs the drawing and the sheet on the same points; returns the differences. */
export function compareFlow(sheet, runs, seed0 = 7) {
  const fl = flowOf(sheet), full = RT.expandPanels(sheet).sheet, pts = new Set(), consts = [0, 1], diff = new Set();
  full.blocks.forEach((b) => { const p = S.pointKey(b); if (p) pts.add((b.type.startsWith("cb_local") ? "L:" : "") + p); if (b.type === "constant" && Number.isFinite(Number(b.params.value))) consts.push(Number(b.params.value)); });
  let seed = seed0, checked = 0; const rnd = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
  for (let i = 0; i < runs; i++) {
    const rt = RT.createRuntime(sheet), env = {};
    pts.forEach((p) => { const c = consts[Math.floor(rnd() * consts.length)], v = rnd() < 0.6 ? c : rnd() < 0.5 ? c + Math.floor(rnd() * 3) - 1 : Math.round(rnd() * 200) / 2; env[p.replace("L:", "")] = v; rt.setPoint(p, v); });
    const snap = rt.tick(1000), at = (n) => env[n] ?? 0, v = F.flowValues(fl, (ref, n) => (n.kind === "sensor" ? at(n.point) : null), at);
    full.blocks.filter((b) => /_write$/.test(b.type)).forEach((b) => {
      const d = snap.displays[b.id].value, p = S.pointKey(b), w = fl.last.get(p); if (d.q !== "good") return;
      const got = w ? v.out(w.node, w.port) : at(p); checked++;
      if (Math.abs(Number(d.v) - Number(got)) > 1e-6 || got === null) diff.add(`${p}: sheet ${Number(d.v)}, drawing ${got}`);
    });
  }
  return { diff: [...diff], checked, flow: fl };
}

test("the drawing calculates what the sheet calculates", () => {
  const r = compareFlow(program, 3000);
  assert.ok(r.checked > 3000); assert.deepEqual(r.diff, []);
});

test("the program's comments are the functions, each with its own circuit", () => {
  const f = flowOf(program);
  assert.deepEqual(f.functions.map((x) => x.name).filter((x) => x !== "Start of program"), ["Fan and pump", "Low limit"]);
  f.wires.forEach((w) => { const a = f.nodes.get(w.from.node), b = f.nodes.get(w.to.node); assert.ok(a, w.from.node); assert.equal(a.fn, b.fn, "a wire stays inside its function; values of another function come through a pin"); });
  f.nodes.forEach((n) => { if (n.kind === "pin") assert.notEqual(f.nodes.get(n.src.node).fn, n.fn); assert.ok(!n.inputs.some((i) => i.missing), n.id); });
});

test("a constant stands on the right of a comparison", () => {
  const b = (id, type, params) => ({ id, type, params, position: { x: 0, y: 0 } }), w = (i, a, c) => ({ id: `w${i}`, from: { block: a[0], port: a[1] }, to: { block: c[0], port: c[1] } });
  const f = flowOf({ blocks: [b("k", "constant", { value: 40, value_type: "number" }), b("r", "t3_read", { point: "IN1" }), b("c", "compare", { op: ">" }), b("o", "t3_write", { point: "OUT1", value_type: "boolean" })],
    wires: [w(1, ["k", "value"], ["c", "a"]), w(2, ["r", "value"], ["c", "b"]), w(3, ["c", "out"], ["o", "in"])] });
  const c = [...f.nodes.values()].find((n) => n.kind === "compare");
  assert.equal(c.op, "<"); assert.equal(c.inputs[1].lit.v, 40);
});

test("function names are short and keep equipment names", () => {
  assert.equal(F.functionName("LOW AIR LIMITS, TL IS THE LOWER OF SAT AND DAT"), "Low air limits");
  assert.equal(F.functionName("PUMP P1 PROOF BY SAT"), "Pump P1 proof by SAT");
  assert.equal(F.functionName("Freeze Protection"), "Freeze Protection");
});

test("nodes of a drawing do not overlap, and every wire goes to the right", () => {
  const f = flowOf(program), pr = F.buildProgram(f);
  const clear = (items, pos) => items.forEach((a, i) => items.slice(i + 1).forEach((b) => { const p = pos[a.id], q = pos[b.id]; assert.ok(p.x + a.w <= q.x || q.x + b.w <= p.x || p.y + a.h <= q.y || q.y + b.h <= p.y, `${a.id} ${b.id}`); }));
  f.functions.forEach((fn) => {
    const items = [...f.nodes.values()].filter((n) => n.fn === fn.id).map((n) => ({ id: n.id, ...F.sizeOf(n) }));
    const ws = f.wires.filter((w) => w.fn === fn.id), pos = F.layoutColumns(items, ws.map((w) => ({ a: w.from.node, ay: F.portY(f.nodes.get(w.from.node), w.from.port, true), b: w.to.node, by: F.portY(f.nodes.get(w.to.node), w.to.port) })));
    clear(items, pos); ws.forEach((w) => { if (w.from.node !== w.to.node) assert.ok(pos[w.from.node].x < pos[w.to.node].x); });
    ws.forEach((w) => { const n = f.nodes.get(w.to.node), y = F.portY(n, w.to.port); assert.ok(y > 0 && y < F.sizeOf(n).h); if (n.kind === "set") assert.ok(F.rowsOf(n).some((r) => r.port === w.to.port), `${w.id} has a row`); });
  });
  const items = [...pr.sensors.map((n) => ({ id: n.id, ...F.sizeOf(n), col: "first" })), ...[...pr.functions.values()].map((x) => ({ id: x.id, ...F.fnSize(x) })), ...pr.outputs.map((n) => ({ id: n.id, ...F.sizeOf(n), col: "last" }))];
  clear(items, F.layoutColumns(items, pr.wires.map((w) => ({ a: w.from.node, ay: 20, b: w.to.node, by: 20 })), { pull: false }));
  pr.wires.forEach((w) => assert.ok(items.some((i) => i.id === w.from.node) && items.some((i) => i.id === w.to.node), w.id));
});

test("a group of an own sheet closes into one box; wires keep their ids and lead back to the real blocks", () => {
  const n = (id, x) => ({ id, type: "bas", position: { x, y: 0 }, data: { block: { id } } }), e = (id, a, b) => ({ id, source: a, sourceHandle: "out", target: b, targetHandle: "in" });
  const nodes = [n("a", 0), n("b", 100), n("c", 200), n("d", 300)], edges = [e("1", "a", "b"), e("2", "b", "c"), e("3", "c", "d"), { ...e("4", "a", "c"), targetHandle: "s" }], groupOf = (id) => ("bc".includes(id) ? "G" : null);
  const v = F.canvasView(nodes, edges, { groupOf });
  assert.deepEqual(v.nodes.map((x) => x.id), ["a", "d", "g|G"]); assert.deepEqual(v.edges.map((x) => x.id), ["1", "3", "4"]);
  const box = v.nodes[2].data; assert.equal(box.ins.length, 1, "one input for one source"); assert.equal(box.outs.length, 1);
  assert.deepEqual(F.realEnd(v.edges[0].target, v.edges[0].targetHandle), { node: "b", handle: "in" });
  const o = F.canvasView(nodes, edges, { inside: (id) => "bc".includes(id) });
  assert.deepEqual(o.edges.map((x) => x.id), ["1", "2", "3", "4"]); assert.equal(o.nodes.length, 4);
  assert.deepEqual(F.realEnd(o.edges[0].source, o.edges[0].sourceHandle), { node: "a", handle: "out" });
  assert.deepEqual(F.realEnd(o.edges[2].target, o.edges[2].targetHandle), { node: "d", handle: "in" });
});
