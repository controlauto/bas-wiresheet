// Graphical blocks, terminals and jumps against the lines of Control Basic. The programs are the made-up ones of the bench.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as C from "../frontend/src/codemap.js";

const F = JSON.parse(readFileSync(new URL("./fixtures/mapping_programs.json", import.meta.url)));
const map = (s) => C.codeMap(s, s.t3000.origin.listing), LABEL = { IN9: "FREEZE", VAR2: "OVERRIDE", VAR12: "UNIT ENABLE" };

test("every block, terminal, statement and jump of the programs is mapped, each counted on its own", () => {
  for (const id of ["p2", "p3", "p4", "p6"]) {
    const { coverage: c } = map(F[id]);
    for (const k of ["blocks", "terminals", "statements", "control"]) assert.deepEqual([c[k].mapped, c[k].missing], [c[k].total, []], `${id} ${k}`);
    assert.ok(c.comments.total > 0 && c.unsupported.total === 0 && c.terminals.total > 0);
  }
});

test("a terminal of a faceplate knows its own lines, and only those", () => {
  const m = map(F.p3), panel = F.p3.blocks.find((b) => b.type === "t3_panel_out"), out8 = m.byTerminal.get(`${panel.id}|OUT8`), out9 = m.byTerminal.get(`${panel.id}|OUT9`);
  assert.deepEqual(out8.writes, [80, 110, 130]); assert.deepEqual(out9.writes, [170, 190, 210]);
  assert.ok(m.byBlock.get(panel.id).has(80) && m.byBlock.get(panel.id).has(210));
  const inp = F.p3.blocks.find((b) => b.type === "t3_panel_in"); assert.ok(m.byTerminal.get(`${inp.id}|IN9`).reads.includes(210));
});

test("normal, conditional, manual, safety and final assignments are told apart, with the reason", () => {
  const { lines } = map(F.p3), a = C.assignments(lines, "OUT9", (p) => LABEL[p]);
  assert.deepEqual(a.map((x) => [x.line, x.kind, !!x.final]), [[170, "normal", false], [190, "normal", false], [210, "safety", true]]);
  assert.match(a[2].why, /IN9 \(FREEZE\)/);
  const p = C.readProgram("10 REM FAN\r\n20 IF VAR1 = 1 THEN OUT1 = 1 ELSE OUT1 = 0\r\n30 IF VAR2 = 1 THEN OUT1 = 1\r\n40 REM SMOKE SHUTDOWN\r\n50 IF IN3 = 1 THEN OUT1 = 0\r\n60 END"), k = C.assignments(p, "OUT1", (x) => LABEL[x]);
  assert.deepEqual(k.map((x) => [x.line, x.branch, x.kind]), [[20, "then", "conditional"], [20, "else", "conditional"], [30, "then", "manual"], [50, "then", "safety"]]);
  assert.match(k[3].why, /SMOKE SHUTDOWN/); assert.equal(k.filter((x) => x.final).length, 1);
});

test("jumps are control flow: source, destination, condition and the lines that are skipped", () => {
  const m = map(F.p3), j = m.jumps;
  assert.deepEqual(j.map((x) => [x.from, x.to, !!x.cond, x.back]), [[60, 130, true, false], [70, 110, true, false], [90, 140, false, false], [120, 140, false, false], [160, 200, true, false], [180, 210, false, false]]);
  assert.deepEqual(m.coverage.unreached.lines, [190], "a line no path leads to is named");
  assert.deepEqual(C.jumpsOf(C.readProgram("10 A = 1\r\n20 GOTO 50\r\n30 A = 2\r\n40 A = 3\r\n50 IF A < 3 THEN GOTO 10\r\n60 GOTO 999\r\n70 END")).map((x) => [x.from, x.to, x.skips, x.back, x.ok]), [[20, 50, [30, 40], false, true], [50, 10, [], true, true], [60, 999, [], false, false]]);
});

test("execution flow: pieces, both ways of a condition, code that is never reached", () => {
  const { parts, links } = C.executionFlow(C.readProgram("10 IF VAR1 = 0 THEN GOTO 40\r\n20 OUT1 = 1\r\n30 GOTO 50\r\n40 OUT1 = 0\r\n50 GOTO 70\r\n60 OUT2 = 1\r\n70 END"));
  assert.deepEqual(parts.map((p) => [p.from, p.to, !!p.dead]), [[10, 10, false], [20, 30, false], [40, 40, false], [50, 50, false], [60, 60, true], [70, 70, false]]);
  assert.deepEqual(links.map((l) => [l.a, l.b, l.kind]), [["p10", "p20", "next"], ["p10", "p40", "jump"], ["p20", "p50", "jump"], ["p40", "p50", "next"], ["p50", "p70", "jump"], ["p60", "p70", "next"]]);
  assert.match(links[0].cond, /^NOT/);
});

test("the blocks of an edited copy point at the right lines of the code it compiles to", () => {
  const s = F.p3e, m = C.codeMap(s, F.p3e_listing, s.t3000.origin.listing), k = s.blocks.find((b) => b.type === "constant" && b.params.value === 58);
  const [line] = [...m.byBlock.get(k.id)]; assert.match(m.lines.find((l) => l.n === line).text, /58/);
  // a line put in between moves the numbers: the same text stays the same place
  const a = "10 A = 1\r\n20 B = 2\r\n30 GOTO 50\r\n40 C = 3\r\n50 END", b = "10 A = 1\r\n20 X = 9\r\n30 B = 2\r\n40 GOTO 60\r\n50 C = 4\r\n60 END";
  assert.deepEqual([...C.alignLines(a, b)], [[10, 10], [20, 30], [30, 40], [40, 50], [50, 60]]);
});

test("a line without a block is reported, not hidden", () => {
  const s = { blocks: [{ id: "u", type: "cb_unmapped", seq: [20, 1], params: {} }, { id: "x", type: "add", params: {} }], wires: [] }, { coverage: c } = C.codeMap(s, "10 OUT1 = 1\r\n20 GOTO 10\r\n30 END");
  assert.deepEqual(c.unsupported.lines, [20]); assert.deepEqual(c.statements.missing, [10]); assert.deepEqual(c.blocks.missing, ["x"]);
});
