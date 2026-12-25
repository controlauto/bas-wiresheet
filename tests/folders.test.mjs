import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
const root = new URL("../", import.meta.url), text = (p) => readFileSync(new URL(p, root), "utf8");
const url = (s) => "data:text/javascript," + encodeURIComponent(s);
const glyphUrl = url(text("frontend/src/glyph.js"));
const G = await import(glyphUrl), F = await import(url(text("frontend/src/folders.js").replace('"./glyph.js"', JSON.stringify(glyphUrl))));
const { routeAll } = await import(url(text("frontend/src/router.js")));
const { buildSteps } = await import(url(text("frontend/src/steps.js")));
const catalog = JSON.parse(text("custom_components/bas_wiresheet/runtime/blocks.json"));
const program = JSON.parse(text("tests/fixtures/steps_program.json"));
const PANEL = { t3_panel_in: "first", t3_panel_out: "last" };

const glyphOf = (b) => G.glyph(b, catalog.blocks[b.type], { title: b.label || b.type, sub: "x" });
const nodes = program.blocks.map((b) => ({ id: b.id, type: PANEL[b.type] ? "panel" : "bas", position: b.position || { x: 0, y: 0 }, data: { block: b } }));
const edges = program.wires.map((w) => ({ id: w.id, source: w.from.block, sourceHandle: w.from.port, target: w.to.block, targetHandle: w.to.port }));
const steps = buildSteps(program.blocks, edges, { catalog, rems: (program.t3000 || {}).rems || [] });
const section = new Map(steps.cards.map((c) => [c.id, `f${c.section}`]));
const groupOf = (id) => (PANEL[program.blocks.find((b) => b.id === id).type] ? null : section.get(steps.host.get(id)) || null);
const box = (n) => { const b = n.type === "stub" ? null : n.data.block; if (n.type === "panel") return { id: n.id, w: 280, h: 300, col: PANEL[b.type] }; if (b) { const g = glyphOf(b); return { id: n.id, w: g.w, h: g.h }; } return { id: n.id, w: n.width, h: n.height }; };
const portOf = (list) => (id, port, out) => { const n = list.find((x) => x.id === id); if (n.type === "stub") return 10; if (n.type === "folder") { const r = G.folderRows(n.data); return G.folderPortY(out ? r.outs : r.ins, port); } return n.type === "panel" ? 60 : G.portY(glyphOf(n.data.block), port, out); };
const apart = (items, pos, gap = 0) => items.forEach((a, i) => items.slice(i + 1).forEach((b) => { const p = pos[a.id], q = pos[b.id]; assert.ok(p.x >= q.x + b.w + gap || q.x >= p.x + a.w + gap || p.y >= q.y + b.h + gap || q.y >= p.y + a.h + gap, `${a.id} over ${b.id}`); }));
const onGrid = (pos) => Object.values(pos).forEach((p) => assert.ok(p.x % 10 === 0 && p.y % 10 === 0));

test("folder names come from the program's comments", () => {
  assert.equal(F.folderName("LOW AIR LIMITS, TL IS THE LOWER OF SAT AND DAT"), "Low air limits");
  assert.equal(F.folderName("Reset SAT setpoint. Then wait"), "Reset SAT setpoint"); assert.equal(F.folderName(""), "Start of program");
});

test("every block type has its slots in the order of the catalog, on the grid", () => {
  Object.entries(catalog.blocks).forEach(([type, def]) => {
    const params = Object.fromEntries(def.params.map((p) => [p.id, p.default])), g = G.glyph({ id: "b", type, params }, def, { title: def.label, controller: true });
    assert.ok(g.h % 10 === 0 && g.w % 10 === 0 && g.w >= 160, type);
    const at = [...def.outputs.map((p) => G.portY(g, p.id, true)), ...def.inputs.map((p) => G.portY(g, p.id, false))];
    assert.equal(new Set(at).size, at.length, `${type}: every port has a row of its own`);
    at.forEach((y) => assert.ok(y % 10 === 0 && y > G.HEAD && y < g.h, `${type}: port inside the block`));
    if (def.inputs.some((i) => i.id === (def.outputs[0] || {}).id)) assert.notEqual(G.portY(g, def.outputs[0].id, true), G.portY(g, def.outputs[0].id, false));
  });
});

test("folded inputs keep the ports of the others in place", () => {
  const def = catalog.blocks.and, b = { id: "b", type: "and", params: {} }, idle = def.inputs.slice(2).map((p) => p.id);
  const g = G.glyph(b, def, { title: "AND", folded: idle });
  assert.equal(g.rows.at(-1).kind, "more"); assert.equal(G.portY(g, def.inputs[0].id, false), G.portY(G.glyph(b, def, { title: "AND" }), def.inputs[0].id, false));
});

test("closed folders: every wire between folders is on the canvas once, on a port that exists", () => {
  const v = F.canvasView(nodes, edges, { groupOf }), by = new Map(v.nodes.map((n) => [n.id, n]));
  assert.ok(v.nodes.filter((n) => n.type === "folder").length > 1); assert.ok(v.nodes.some((n) => n.type === "panel") === nodes.some((n) => n.type === "panel"));
  const seen = new Set(v.edges.map((e) => `${F.realEnd(e.source, e.sourceHandle).node}.${F.realEnd(e.source, e.sourceHandle).handle}>${e.target}`));
  edges.forEach((e) => { const a = groupOf(e.source), b = groupOf(e.target); if (a && a === b) return; assert.ok(seen.has(`${e.source}.${e.sourceHandle}>${b ? `g|${b}` : e.target}`), `wire ${e.id} is missing`); });
  v.edges.forEach((e) => [["source", "sourceHandle"], ["target", "targetHandle"]].forEach(([end, h]) => { const n = by.get(e[end]); if (n.type === "folder") assert.ok(n.handles.some((x) => x.type === end && x.id === e[h]), `${e.id}: ${end} port`); }));
});

test("an open folder: its blocks, and a tag for every wire that leaves it", () => {
  [...new Set(nodes.map((n) => groupOf(n.id)).filter(Boolean))].forEach((g) => {
    const v = F.canvasView(nodes, edges, { inside: (id) => groupOf(id) === g }), mine = edges.filter((e) => groupOf(e.source) === g || groupOf(e.target) === g);
    assert.deepEqual(v.edges.map((e) => e.id).sort(), mine.map((e) => e.id).sort(), g);
    v.edges.forEach((e) => { const o = edges.find((x) => x.id === e.id), a = F.realEnd(e.source, e.sourceHandle), z = F.realEnd(e.target, e.targetHandle); assert.deepEqual([a.node, a.handle, z.node, z.handle], [o.source, o.sourceHandle, o.target, o.targetHandle]); });
  });
});

test("layout: on the grid, nothing overlaps, and wires between neighbours can be straight", () => {
  const views = [F.canvasView(nodes, edges, { groupOf }), ...[...new Set(nodes.map((n) => groupOf(n.id)).filter(Boolean))].map((g) => F.canvasView(nodes, edges, { inside: (id) => groupOf(id) === g }))];
  views.forEach((v) => { const items = v.nodes.map(box), pos = F.arrangeView(items, v.edges, portOf(v.nodes), { fit: { w: 1700, h: 1000 } }); assert.equal(Object.keys(pos).length, items.length); onGrid(pos); apart(items, pos); });
  const two = [{ id: "a", w: 160, h: 90 }, { id: "b", w: 160, h: 130 }], pos = F.arrangeView(two, [{ source: "a", sourceHandle: "o", target: "b", targetHandle: "i" }], (id) => (id === "a" ? 60 : 100));
  assert.equal(pos.a.y + 60, pos.b.y + 100);
});

test("the whole sheet: folder after folder, each in a frame of its own, and every wire is routed", () => {
  const items = nodes.map((n) => ({ ...box(n), folder: groupOf(n.id) })), order = steps.sections.map((s) => `f${s.i}`), pos = F.arrangeSheet(items, edges, portOf(nodes), order);
  onGrid(pos); apart(items, pos);
  const frames = F.framesOf(items.filter((n) => !n.col).map((n) => ({ ...n, ...pos[n.id] })));
  assert.equal(frames.length, new Set(items.map((n) => n.folder).filter(Boolean)).size);
  const port = portOf(nodes), wires = edges.map((e) => { const a = items.find((n) => n.id === e.source); return { id: e.id, source: e.source, target: e.target, sx: pos[e.source].x + a.w, sy: pos[e.source].y + port(e.source, e.sourceHandle, true), tx: pos[e.target].x, ty: pos[e.target].y + port(e.target, e.targetHandle, false) }; });
  const routes = routeAll(items.map((n) => ({ ...n, ...pos[n.id] })), wires);
  assert.equal(Object.keys(routes).length, edges.length);
});

test("no frames when folders are mixed on the sheet, and an empty sheet has a layout", () => {
  const n = (id, folder, x) => ({ id, folder, x, y: 0, w: 100, h: 50 });
  assert.equal(F.framesOf([n("a", "A", 0), n("b", "B", 200), n("c", "A", 400)]).length, 0);
  assert.deepEqual(F.arrangeSheet([], [], () => 0, []), {}); assert.deepEqual(F.arrangeView([], [], () => 0), {});
});

test("many sections without a wire between them fill the window instead of one column", () => {
  const nodes = Array.from({ length: 100 }, (_, i) => ({ id: `n${i}`, w: 340, h: 150 })), at = F.layoutColumns(nodes, [], { fit: { w: 1300, h: 900 } }), xs = new Set(Object.values(at).map((p) => p.x)), H = Math.max(...Object.values(at).map((p) => p.y)) + 150, W = Math.max(...xs) + 340;
  assert.ok(xs.size > 5 && W / H > 0.8 && W / H < 2.6, `${W} x ${H}`); assert.equal(new Set(Object.values(at).map((p) => `${p.x},${p.y}`)).size, 100, "none on top of another"); assert.ok(at.n0.y <= at.n1.y && at.n0.x < at.n1.x, "in the order of the program");
});
