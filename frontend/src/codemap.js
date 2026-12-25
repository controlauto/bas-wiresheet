// Which lines of Control Basic belong to which block, terminal and jump, and back. Blocks made from a program know
// their line; the rest are found by the point that a line sets. Every line and every block ends in one group of the
// coverage report: nothing is left out without saying so.
import { parseLines } from "./listing.js";

const POINT = /\b(?:IN|OUT|VAR)\d+\b/g, WORD = /\b[A-Z][A-Z0-9_]*\b/g, RESERVED = new Set("IF THEN ELSE GOTO GOSUB RETURN END REM AND OR NOT XOR MOD ABS MIN MAX SQR INT AVG TIME ON OFF INTERVAL WAIT START STOP LET TBL STATUS".split(" "));
const clean = (p) => String(p || "").replace(/^L:/, "").toUpperCase();

/** What one line does: {n, text, kind, writes: [{point, branch, expr}], reads: [points], cond, jumps: [{to, branch}]}. */
export function readLine({ n, text }) {
  const t = text.trim(), up = t.toUpperCase(), out = { n, text, kind: lineKind(t), writes: [], reads: [], cond: null, jumps: [] };
  if (/^REM\b/.test(up)) return { ...out, kind: "rem" };
  const m = /^IF\b(.*?)\bTHEN\b(.*?)(?:\bELSE\b(.*))?$/.exec(up), parts = m ? [["then", m[2]], ["else", m[3]]] : [["", up]], reads = new Set();
  const read = (x) => (x.match(WORD) || []).forEach((w) => { if (!RESERVED.has(w)) reads.add(w); });
  if (m) { out.cond = m[1].trim(); read(m[1]); }
  parts.filter((p) => p[1]).forEach(([branch, body]) => body.split(/\s:\s|:/).forEach((s) => {
    const a = /^\s*([A-Z][A-Z0-9_]*)\s*=(.*)$/.exec(s), g = /\bGO(?:TO|SUB)\s+(\d+)/.exec(s);
    if (a) { out.writes.push({ point: a[1], branch, expr: a[2].trim() }); read(a[2]); } else if (g) out.jumps.push({ to: Number(g[1]), branch }); else { const o = /^\s*(START|STOP)\s+([A-Z][A-Z0-9_]*)/.exec(s); if (o) out.writes.push({ point: o[2], branch, expr: o[1] === "START" ? "1" : "0" }); else read(s); }
  }));
  out.reads = [...reads]; return out;
}
export const readProgram = (listing) => parseLines(listing).filter((l) => l.n !== null).map(readLine);

/** The jumps as lines of their own: {from, to, cond, back, skips: [line numbers], ok}. A jump is control flow, never a signal. */
export function jumpsOf(lines) {
  const at = new Map(lines.map((l, i) => [l.n, i]));
  return lines.flatMap((l, i) => l.jumps.map((j) => { const k = at.get(j.to); return { from: l.n, to: j.to, cond: l.cond, branch: j.branch, ok: k !== undefined, back: k !== undefined && k <= i, skips: k !== undefined && k > i ? lines.slice(i + 1, k).map((x) => x.n) : [] }; }));
}

const SAFETY = /\b(FREEZE|FREEZESTAT|SMOKE|FIRE|SAFET(?:Y|IES)|TRIP(?:PED)?|FAULT|ALARM|EMERGENCY|E-?STOP|HI(?:GH)? ?(?:LIMIT|TEMP|PRES\w*)|LOW ?(?:LIMIT|TEMP|PRES\w*)|LIMIT|PROTECTION|INTERLOCK|SHUTDOWN|PROOF)\b/i, HAND = /\b(HAND|MANUAL|MAN|OVERRIDE|OVRD|OVR|HOA|FORCE[D]?|SERVICE)\b/i;
/**
 * Every line that sets a point, in order, with what kind of command it is. Safety and manual are told from the words in
 * comments and point names, and "why" says which: a guess is never shown as a fact. label(point) -> text.
 */
export function assignments(lines, point, label = () => "") {
  const all = []; let head = "";
  lines.forEach((l) => {
    if (l.kind === "rem") { head = l.text.replace(/^REM\s*/i, ""); return; }
    l.writes.filter((w) => w.point === point).forEach((w) => {
      const words = (l.cond || "").match(WORD) || [], named = (re) => { const p = words.find((x) => re.test(label(x) || "") || re.test(x)); return p ? `condition uses ${p}${label(p) ? ` (${label(p)})` : ""}` : re.test(head) ? `comment "${head}"` : null; };
      const prior = all.length > 0, hand = l.cond && named(HAND), safe = l.cond && prior && named(SAFETY);
      all.push({ line: l.n, text: l.text, branch: w.branch, value: w.expr, cond: l.cond, kind: safe ? "safety" : hand ? "manual" : l.cond ? "conditional" : "normal", why: safe || hand || (l.cond ? "runs only when its condition is met" : "runs whenever the line is reached") });
    });
  });
  if (all.length) all[all.length - 1].final = true;
  return all;
}
export const KIND_TEXT = { normal: "Normal command", conditional: "Conditional command", manual: "Manual override", safety: "Safety override" };

const flat = (t) => t.replace(/\bGOTO \d+/gi, "GOTO").replace(/\s+/g, "").toUpperCase();
/** Line numbers of one listing in another one: {old number: new number}. Lines that stand between the same two equal lines are the same place. */
export function alignLines(a, b) {
  const x = parseLines(a), y = parseLines(b), n = x.length, m = y.length, eq = (i, j) => flat(x[i].text) === flat(y[j].text), L = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1)), out = new Map();
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) L[i][j] = eq(i, j) ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
  let i = 0, j = 0, gi = [], gj = [];
  const gap = () => { if (gi.length && gi.length === gj.length) gi.forEach((q, k) => out.set(x[q].n, y[gj[k]].n)); gi = []; gj = []; };
  while (i < n && j < m) { if (eq(i, j)) { gap(); out.set(x[i++].n, y[j++].n); } else if (L[i + 1][j] >= L[i][j + 1]) gi.push(i++); else gj.push(j++); }
  while (i < n) gi.push(i++); while (j < m) gj.push(j++); gap();
  return out;
}

/** origin: the listing the numbers of the blocks belong to, when another one is shown. */
export function codeMap(sheet, listing, origin = null) {
  const lines = readProgram(listing), byBlock = new Map(), byLine = new Map(), byTerminal = new Map(), have = new Set(lines.map((l) => l.n)), to = origin && origin !== listing ? alignLines(origin, listing) : null;
  const add = (id, n) => { if (!byBlock.has(id)) byBlock.set(id, new Set()); byBlock.get(id).add(n); if (!byLine.has(n)) byLine.set(n, new Set()); byLine.get(n).add(id); };
  const used = {}, feeds = {}; sheet.wires.forEach((w) => { (used[w.from.block] = used[w.from.block] || []).push(w.to.block); (feeds[w.to.block] = feeds[w.to.block] || []).push(w); });
  sheet.blocks.forEach((b) => { if (!Array.isArray(b.seq)) return; const n = to ? to.get(b.seq[0]) : b.seq[0]; if (n !== undefined && have.has(n)) add(b.id, n); });
  const setters = new Map(), readers = new Map(), put = (m, k, n) => { if (!m.has(k)) m.set(k, []); if (!m.get(k).includes(n)) m.get(k).push(n); };
  lines.forEach((l) => { l.writes.forEach((w) => put(setters, w.point, l.n)); l.reads.forEach((p) => put(readers, p, l.n)); });
  // a terminal of a faceplate has its own lines: every line that sets it and every line that reads it
  sheet.blocks.filter((b) => b.type === "t3_panel_out" || b.type === "t3_panel_in").forEach((b) => {
    const ports = new Set([...Object.keys((b.params || {}).pins || {}), ...sheet.wires.flatMap((w) => [w.from.block === b.id && w.from.port, w.to.block === b.id && w.to.port]).filter(Boolean)]);
    ports.forEach((p) => { const k = clean(p), sets = setters.get(k) || [], reads = readers.get(k) || []; if (!sets.length && !reads.length) return; byTerminal.set(`${b.id}|${p}`, { block: b.id, port: p, point: k, writes: sets, reads }); [...(b.type === "t3_panel_out" ? sets : []), ...reads].forEach((n) => add(b.id, n)); });
  });
  sheet.blocks.forEach((b) => { if (byBlock.has(b.id)) return; const p = b.assign || (/_write$/.test(b.type) && (b.params || {}).point); if (p) (setters.get(clean(p)) || []).forEach((n) => add(b.id, n)); });
  // the block that writes a point at the end of the scan belongs to every line that sets this point
  sheet.blocks.forEach((b) => { if (/_write$/.test(b.type) && (b.params || {}).point) (setters.get(clean(b.params.point)) || []).forEach((n) => add(b.id, n)); else if (b.type === "cb_local_write") (setters.get(clean((b.params || {}).name)) || []).forEach((n) => add(b.id, n)); });
  // a block without a line of its own belongs to the line of what it feeds
  const from = (id, seen) => { if (byBlock.has(id)) return byBlock.get(id); if (seen.has(id)) return null; seen.add(id); for (const x of used[id] || []) { const l = from(x, seen); if (l) return l; } return null; };
  sheet.blocks.forEach((b) => { if (!byBlock.has(b.id)) { const l = from(b.id, new Set()); if (l) [...l].forEach((n) => add(b.id, n)); } });
  // a line that only passes a value on has no block of its own: it belongs to the block the value comes from
  lines.forEach((l) => { if (byLine.has(l.n) || !l.writes.length) return; const hit = sheet.blocks.filter((b) => (b.assign && l.reads.includes(clean(b.assign))) || (/_read$/.test(b.type) && l.reads.includes(clean((b.params || {}).point || (b.params || {}).name)))).sort((x, y) => (y.seq || [0])[0] - (x.seq || [0])[0]); const b = hit.find((x) => (x.seq || [0])[0] <= l.n) || hit[0]; if (b) add(b.id, l.n); });
  const jumps = jumpsOf(lines); return { lines, byBlock, byLine, byTerminal, setters, readers, jumps, coverage: coverage(sheet, lines, byBlock, byLine, byTerminal, jumps) };
}

/** Each kind of thing counted on its own, with the names of what is missing. */
export function coverage(sheet, lines, byBlock, byLine, byTerminal, jumps) {
  const count = (all, ok, name) => { const missing = all.filter((x) => !ok(x)).map(name); return { total: all.length, mapped: all.length - missing.length, missing }; };
  const lost = new Set(sheet.blocks.filter((b) => b.type === "cb_unmapped").flatMap((b) => (b.seq ? [b.seq[0]] : [])));
  const dead = new Set(executionFlow(lines).parts.filter((p) => p.dead).flatMap((p) => p.lines)), code = (l) => l.kind !== "rem" && !jump(l) && !isEnd(l) && !lost.has(l.n);
  const panel = (b) => b.type === "t3_panel_in" || b.type === "t3_panel_out", isEnd = (l) => /^\s*END\s*$/i.test(l.text), jump = (l) => l.jumps.length > 0 && !l.writes.length;
  const wired = sheet.blocks.filter(panel).flatMap((b) => [...new Set(sheet.wires.flatMap((w) => [w.from.block === b.id && w.from.port, w.to.block === b.id && w.to.port]).filter(Boolean))].map((p) => `${b.id}|${p}`));
  return {
    blocks: count(sheet.blocks.filter((b) => !panel(b) && b.type !== "cb_unmapped" && b.type !== "text"), (b) => byBlock.has(b.id), (b) => b.label || b.id),
    terminals: count(wired, (k) => byTerminal.has(k), (k) => k.split("|")[1]),
    statements: count(lines.filter((l) => code(l) && (!dead.has(l.n) || byLine.has(l.n))), (l) => byLine.has(l.n), (l) => l.n),
    control: count([...jumps.map((j) => ({ n: j.from, ok: j.ok })), ...lines.filter(isEnd).map((l) => ({ n: l.n, ok: true }))], (j) => j.ok, (j) => j.n),
    comments: { total: lines.filter((l) => l.kind === "rem").length },
    unreached: { total: lines.filter((l) => l.kind !== "rem" && !isEnd(l) && dead.has(l.n)).length, lines: lines.filter((l) => l.kind !== "rem" && !isEnd(l) && dead.has(l.n)).map((l) => l.n) },
    unsupported: { total: lost.size, lines: [...lost] },
  };
}
export const COVER_TEXT = [["blocks", "Logic blocks"], ["terminals", "Physical terminals"], ["statements", "Executable statements"], ["control", "Control-flow instructions"]];

/** The program as pieces that always run together, and how control goes between them: {parts: [{id, from, to, lines, name, sets}], links: [{a, b, kind: "next" | "jump", cond, line}]}. */
export function executionFlow(lines) {
  const jumps = jumpsOf(lines), starts = new Set([lines.length ? lines[0].n : null]), at = new Map(lines.map((l, i) => [l.n, i]));
  jumps.forEach((j) => { starts.add(j.to); const nx = lines[at.get(j.from) + 1]; if (nx) starts.add(nx.n); });
  lines.forEach((l, i) => { if (l.kind === "rem" && i && lines[i - 1].kind !== "rem") starts.add(l.n); });
  const parts = []; let name = "";
  lines.forEach((l) => { if (starts.has(l.n) || !parts.length) parts.push({ id: `p${l.n}`, from: l.n, to: l.n, lines: [], name: "", sets: [] }); const p = parts[parts.length - 1]; p.lines.push(l.n); p.to = l.n; if (l.kind === "rem") { name = l.text.replace(/^REM\s*/i, ""); if (!p.name) p.name = name; } l.writes.forEach((w) => { if (!p.sets.includes(w.point)) p.sets.push(w.point); }); });
  const partOf = (n) => parts.find((p) => p.lines.includes(n)), links = [];
  parts.forEach((p, i) => {
    const last = lines[at.get(p.to)], ends = /^\s*END\s*$/i.test(last.text), always = last.jumps.length > 0 && last.cond === null;
    if (!ends && !always && parts[i + 1]) links.push({ a: p.id, b: parts[i + 1].id, kind: "next", cond: last.jumps.length ? `NOT ( ${last.cond} )` : null, line: last.n });
    last.jumps.forEach((j) => { const t = partOf(j.to); if (t) links.push({ a: p.id, b: t.id, kind: "jump", cond: last.cond, line: last.n, to: j.to, back: t.from <= p.from }); });
  });
  const reach = new Set(); const go = (id) => { if (!id || reach.has(id)) return; reach.add(id); links.filter((l) => l.a === id).forEach((l) => go(l.b)); }; if (parts.length) go(parts[0].id);
  parts.forEach((p) => { p.dead = !reach.has(p.id) && p.lines.some((n) => lines[at.get(n)].kind !== "rem"); });
  return { parts, links };
}

/** What each line does, for the colors and the notes of the code view. */
export function lineKind(text) {
  const t = text.toUpperCase();
  return /^REM\b/.test(t) ? "rem" : /\bGOTO\b|\bGOSUB\b|\bRETURN\b/.test(t) ? "jump" : /\bINTERVAL\b|\bTIME-ON\b|\bTIME-OFF\b|\bWAIT\b/.test(t) ? "time" : /^IF/.test(t) ? "if" : "";
}
