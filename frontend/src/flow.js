// Flow view: a program drawn as functions, and each function as a small circuit. Display only: everything here is worked
// out from the blocks, the wires and the program's own comments; the sheet, its positions and the program do not change.
//
// The circuit comes from the expression trees of steps.js. Every node can be calculated from its inputs, so the tests
// run the drawing and compare it with the sheet's own runtime.

const FLIP = { ">": "<=", ">=": "<", "<": ">=", "<=": ">", "==": "!=", "!=": "==" };
const ACRONYMS = new Set("SAT RAT MAT OAT DAT OA RA SA MA PI PID CT TL AHU VAV HX HW CHW CW DP SP VFD RH CO2 EF SF RF BAS BMS PLC HMI ID AI AO DI DO COV".split(" "));

/** "LOW AIR LIMITS, TL IS THE LOWER OF SAT AND DAT" -> "Low air limits". The full comment stays in the tooltip. */
export function functionName(text) {
  const t = String(text || "").replace(/\s+/g, " ").trim();
  if (!t) return "Start of program";
  const head = t.split(/[,;.](?:\s|$)/)[0].trim() || t;
  if (head !== head.toUpperCase()) return head;
  const words = head.split(" ").map((w) => (ACRONYMS.has(w) || /\d/.test(w) ? w : w.toLowerCase()));
  return words.join(" ").replace(/^[a-z]/, (c) => c.toUpperCase());
}

/**
 * steps: the result of buildSteps. Returns {functions, nodes, wires, points}.
 *   functions [{id, name, text, line, cards}]
 *   nodes     Map(id -> {id, kind, fn, inputs: [{id, label, neg, from: {node, port} | lit: {...}}], outputs: [{id, label}], ...})
 *   points    Map(point -> {writers: [fn], readers: Set(fn)})
 * kinds: sensor (a point of the controller), pin (a value from another function), compare, gate, delay, math, choose, set, block.
 */
export function buildFlow(steps, { blockOf }) {
  const functions = steps.sections.map((s) => ({ id: `f${s.i}`, name: functionName(s.text), text: s.text, line: s.line, cards: s.cards }));
  const fnOf = new Map(functions.flatMap((f) => f.cards.map((c) => [c, f.id])));
  const nodes = new Map(), order = [], shared = new Map(), refs = new Map(), cur = new Map();
  const setPoints = new Set(steps.cards.flatMap((c) => (c.kind === "set" ? c.entries.map((e) => e.point) : [])));
  const points = new Map();
  const seen = (p) => { if (!points.has(p)) points.set(p, { writers: [], readers: new Set() }); return points.get(p); };
  let fn, card, count = 0;
  const add = (n) => { n.fn = fn; n.card = card; nodes.set(n.id, n); order.push(n.id); return n; };
  /** The same expression drawn twice in one function is one node with two wires. */
  const once = (key, make) => { const k = `${fn}|${key}`; if (!shared.has(k)) shared.set(k, add({ id: `n${count++}`, ...make() }).id); return shared.get(k); };
  const at = (from) => (from.lit ? JSON.stringify(from.lit) : `${from.from.node}.${from.from.port}${from.neg ? "!" : ""}`);
  const wire = (node, port = "out", neg = false) => ({ from: { node, port }, neg });
  /** A value worked out in another function comes in through a pin that carries its name. */
  const local = (src, label, ref) => {
    const n = nodes.get(src.node);
    if (!n || n.fn === fn) return wire(src.node, src.port);
    return wire(once(`pin:${src.node}.${src.port}`, () => ({ kind: "pin", src, point: label, ref, inputs: [], outputs: [{ id: "out", label: "" }] })));
  };
  const point = (x) => {
    const p = seen(x.name), w = x.old === undefined ? cur.get(x.name) : null, ref = { id: x.id, port: x.port };
    p.readers.add(fn);
    if (w) return local(w, x.name, ref);
    // not given a value yet in this scan: it comes from the controller, or it is what an earlier scan left
    return wire(once(`pt:${x.name}`, () => ({ kind: "sensor", point: x.name, memory: setPoints.has(x.name), ref, inputs: [], outputs: [{ id: "out", label: "" }] })));
  };
  const flip = (s) => (s.lit ? { lit: { ...s.lit, v: !s.lit.v } } : { ...s, neg: !s.neg });
  const refer = (x) => {
    const r = refs.get(`${x.id}:${x.port}`) || refs.get(x.id);
    if (r && r.lit) return r;
    const s = r ? { ...local(r.from, "", { id: x.id, port: x.port }), neg: r.neg } : wire(`b:${x.id}`, x.port); // a block drawn later: a loop through Last Scan Value
    return s;
  };
  const tree = (x) => {
    switch (x.k) {
      case "num": return { lit: { v: x.v, unit: x.unit || "", id: x.id } };
      case "bool": return { lit: { v: x.v, bool: true, id: x.id } };
      case "pt": return point(x);
      case "is": return x.neg ? flip(point(x)) : point(x);
      case "ref": { const r = refer(x); return x.neg ? flip(r) : r; }
      case "cmp": { const a = tree(x.a), b = tree(x.b), op = x.neg ? FLIP[x.op] : x.op;
        // the constant on the right: "VAR1 is below 40", not "40 is above VAR1"
        const [l, r, o] = a.lit && !b.lit ? [b, a, { ">": "<", ">=": "<=", "<": ">", "<=": ">=" }[op] || op] : [a, b, op];
        return wire(once(`cmp${o}${at(l)}|${at(r)}`, () => ({ kind: "compare", op: o, ref: { id: x.id, port: x.port, neg: !!x.neg }, inputs: [{ id: "a", label: "", ...l }, { id: "b", label: "", ...r }], outputs: [{ id: "out", label: "" }] }))); }
      case "and": case "or": { const xs = x.xs.map(tree); return wire(once(`${x.k}${xs.map(at).sort().join("|")}`, () => ({ kind: "gate", gate: x.k, inputs: xs.map((s, i) => ({ id: `i${i}`, label: "", bool: true, ...s })), outputs: [{ id: "out", label: "" }] }))); }
      case "xor": { const a = tree(x.a), b = tree(x.b); return { ...wire(once(`xor${at(a)}|${at(b)}`, () => ({ kind: "gate", gate: "xor", ref: { id: x.id, port: x.port }, inputs: [{ id: "i0", label: "", bool: true, ...a }, { id: "i1", label: "", bool: true, ...b }], outputs: [{ id: "out", label: "" }] }))), neg: !!x.neg }; }
      case "delay": { const a = tree(x.x); return { ...wire(once(`delay${x.id}`, () => ({ kind: "delay", off: x.off, s: x.s, ref: { id: x.id, port: x.port }, inputs: [{ id: "in", label: "", bool: true, ...a }], outputs: [{ id: "out", label: "" }] }))), neg: !!x.neg }; }
      case "op": { const a = tree(x.a), b = tree(x.b); return wire(once(`op${x.op}${at(a)}|${at(b)}`, () => ({ kind: "math", op: x.op, ref: { id: x.id, port: "out" }, inputs: [{ id: "a", label: "", ...a }, { id: "b", label: "", ...b }], outputs: [{ id: "out", label: "" }] }))); }
      case "fn": { const xs = x.args.map(tree); return wire(once(`fn${x.fn}${xs.map(at).join("|")}`, () => ({ kind: "math", op: x.fn, ref: { id: x.id, port: "out" }, inputs: xs.map((s, i) => ({ id: `i${i}`, label: x.fn === "limit" ? ["", "Low", "High"][i] : "", ...s })), outputs: [{ id: "out", label: "" }] }))); }
      case "if": { const w = tree(x.when), a = tree(x.a), b = tree(x.b); return wire(once(`if${at(w)}|${at(a)}|${at(b)}`, () => ({ kind: "choose", ref: { id: x.id, port: "out" }, inputs: [{ id: "s", label: "When", bool: true, ...w }, { id: "a", label: "Then", ...a }, { id: "b", label: "Else", ...b }], outputs: [{ id: "out", label: "" }] }))); }
      default: return { missing: true };
    }
  };

  steps.cards.forEach((c) => {
    fn = fnOf.get(c.id); card = c.id;
    if (c.kind === "name") { refs.set(c.id, tree(c.def)); return; }
    if (c.kind === "block") {
      const b = blockOf(c.id);
      const inputs = c.rows.map((r) => ({ id: r.port, label: r.label, ...tree(r.x) }));
      const n = add({ id: `b:${c.id}`, kind: "block", block: c.id, ref: { id: c.id }, code: c.code, inputs, outputs: [] });
      (b && b.outs ? b.outs : []).forEach((o) => { n.outputs.push({ id: o.id, label: o.label }); refs.set(`${c.id}:${o.id}`, wire(n.id, o.id)); });
      return;
    }
    // one node for each condition; assignments without a common condition are separate nodes, and so is one that needs the
    // result of an earlier row: wires always go forward
    const when = c.when ? tree(c.when) : null;
    const needs = (from, id, met = new Set()) => { if (from === id) return true; if (met.has(from)) return false; met.add(from); const n = nodes.get(from); return !!n && n.inputs.some((i) => i.from && needs(i.from.node, id, met)); };
    let open = null;
    const close = () => { if (!open) return; const { id, rows, inputs } = open; open = null;
      add({ id, kind: "set", rows, inputs, outputs: rows.map((r, i) => ({ id: `o${i}`, label: r.point })), ref: { id: rows[0].id } });
      rows.forEach((r) => { const p = seen(r.point); if (!p.writers.includes(fn)) p.writers.push(fn); }); };
    c.entries.forEach((e) => {
      const onOff = e.branches.length === 2 && e.branches[0].value.v === "On" && e.branches[1].value.v === "Off";
      const parts = e.branches.map((b) => ({ when: b.when ? tree(b.when) : null, value: onOff ? null : tree(b.value) }));
      const prev = cur.get(e.point), keeps = !!(e.keeps || when);
      if (open && (!when || (prev && prev.node === open.id) || parts.some((b) => [b.when, b.value].some((x) => x && x.from && needs(x.from.node, open.id))))) close();
      if (!open) open = { id: `s:${e.id}${e.pin ? `#${e.pin}` : ""}`, rows: [], inputs: when ? [{ id: "when", label: "When", bool: true, ...when }] : [] };
      const { inputs, rows } = open, k = rows.length, row = { id: e.id, point: e.point, pin: e.pin, keeps, branches: [] };
      if (onOff) { inputs.push({ id: `v${k}`, label: "", bool: true, ...parts[0].when }); row.branches.push({ value: `v${k}` }); }
      else parts.forEach((b, j) => {
        const br = {};
        if (b.when) { br.when = `c${k}_${j}`; inputs.push({ id: br.when, label: "", bool: true, ...b.when }); }
        br.value = `v${k}_${j}`; inputs.push({ id: br.value, label: "", ...b.value });
        row.branches.push(br);
      });
      if (prev && keeps) { row.prev = prev; if (nodes.get(prev.node).fn === fn) { row.before = `p${k}`; inputs.push({ id: row.before, label: "Else", ...wire(prev.node, prev.port) }); } }
      rows.push(row); cur.set(e.point, { node: open.id, port: `o${k}` });
    });
    close();
  });
  const list = order.map((id) => nodes.get(id));
  // which function reads a value: through its pins
  const used = new Set(list.flatMap((n) => n.inputs.filter((i) => i.from).map((i) => i.from.node)));
  const keep = list.filter((n) => used.has(n.id) || !["sensor", "pin"].includes(n.kind));
  const wires = keep.flatMap((n) => n.inputs.filter((i) => i.from).map((i) => ({ id: `${n.id}:${i.id}`, fn: n.fn, from: i.from, to: { node: n.id, port: i.id }, neg: !!i.neg, bool: !!i.bool })));
  return { functions, nodes: new Map(keep.map((n) => [n.id, n])), wires, points, last: cur };
}

/* ---- values ---- */
const CMP = { ">": (a, b) => a > b, ">=": (a, b) => a >= b, "<": (a, b) => a < b, "<=": (a, b) => a <= b, "==": (a, b) => a === b, "!=": (a, b) => a !== b };
const MATH = { "+": (a, b) => a + b, "−": (a, b) => a - b, "×": (a, b) => a * b, "÷": (a, b) => (b === 0 ? null : a / b), min: Math.min, max: Math.max, abs: Math.abs, limit: (v, lo, hi) => Math.max(lo, Math.min(hi, v)) };
const asNum = (v) => (v === null || v === undefined ? null : v === true || v === "On" ? 1 : v === false || v === "Off" ? 0 : Number.isFinite(Number(v)) ? Number(v) : null);
const asBool = (v) => (v === null || v === undefined ? null : typeof v === "boolean" ? v : Number(v) !== 0);

/**
 * What every output of the drawing carries. read(ref, node) gives the value of a block's output, readPoint(name) the value
 * a point had when the scan began; both give null when it is not known, and null stays unknown all the way to the end.
 * Returns {out(node, port), input(node, inputId)}.
 */
export function flowValues(flow, read, readPoint) {
  const memo = new Map(), busy = new Set();
  const input = (n, id) => {
    const i = n.inputs.find((x) => x.id === id);
    if (!i || i.missing) return null;
    if (i.lit) return i.bool ? asBool(i.lit.v) : i.lit.v;
    const v = out(i.from.node, i.from.port);
    if (!i.bool) return i.neg ? (asBool(v) === null ? null : !asBool(v)) : v;
    const b = asBool(v);
    return b === null ? null : b !== !!i.neg;
  };
  const row = (n, r) => {
    const before = () => (r.prev ? out(r.prev.node, r.prev.port) : readPoint(r.point));
    if (n.inputs.some((i) => i.id === "when")) { const w = input(n, "when"); if (w === null) return null; if (!w) return before(); }
    for (const b of r.branches) { const w = b.when ? input(n, b.when) : true; if (w === null) return null; if (w) return input(n, b.value); }
    return r.keeps ? before() : null;
  };
  const work = (n, port) => {
    const all = () => n.inputs.map((i) => input(n, i.id));
    switch (n.kind) {
      case "sensor": return read(n.ref, n);
      case "pin": return out(n.src.node, n.src.port);
      case "compare": { const [a, b] = all().map(asNum); return a === null || b === null ? null : CMP[n.op](a, b); }
      case "gate": { const xs = all(); return xs.some((x) => x === null) ? null : n.gate === "and" ? xs.every(Boolean) : n.gate === "or" ? xs.some(Boolean) : xs[0] !== xs[1]; }
      case "math": { const xs = all().map(asNum); return xs.some((x) => x === null) ? null : MATH[n.op](...xs); }
      case "choose": { const w = input(n, "s"); return w === null ? null : input(n, w ? "a" : "b"); }
      case "set": return row(n, n.rows[Number(port.slice(1))]);
      default: return read({ ...n.ref, port: n.ref.port || port }, n);
    }
  };
  const out = (id, port = "out") => {
    const k = `${id}|${port}`;
    if (memo.has(k)) return memo.get(k);
    const n = flow.nodes.get(id);
    if (!n || busy.has(k)) return null;
    busy.add(k); const v = work(n, port); busy.delete(k); memo.set(k, v === undefined ? null : v);
    return memo.get(k);
  };
  return { out, input };
}

/* ---- program level: the functions, what comes from the controller and what goes back to it ---- */
const CONTROLLER_POINT = /^(IN|OUT|VAR)\d+$|^Modbus /;
/** Returns {functions: Map(fn id -> {id, name, ins, outs, count}), sensors, outputs, wires} with one port per value. */
export function buildProgram(flow) {
  const fns = new Map(flow.functions.map((f) => [f.id, { ...f, ins: [], outs: [], count: 0 }]));
  const wires = [], sensors = new Map(), outputs = [], usedOutside = new Map();
  const outPort = (src) => { const n = flow.nodes.get(src.node), f = fns.get(n.fn), id = `${src.node}|${src.port}`;
    if (!f.outs.some((o) => o.id === id)) f.outs.push({ id, src, point: n.kind === "set" ? n.rows[Number(src.port.slice(1))].point : null });
    return id; };
  flow.nodes.forEach((n) => {
    const f = fns.get(n.fn); if (!f) return;
    if (n.kind === "sensor") {
      f.ins.push({ id: n.id, point: n.point, memory: n.memory, node: n.id });
      if (n.memory) return; // what this program left in the last scan: shown on the function, not as a wire
      if (!sensors.has(n.point)) sensors.set(n.point, { id: `in:${n.point}`, kind: "sensor", point: n.point, ref: n.ref, node: n.id });
      wires.push({ id: `${n.point}>${n.id}`, from: { node: `in:${n.point}`, port: "out" }, to: { node: f.id, port: n.id }, src: { node: n.id, port: "out" } });
    } else if (n.kind === "pin") {
      const from = flow.nodes.get(n.src.node); if (!from) return;
      f.ins.push({ id: n.id, point: n.point, node: n.id, src: n.src });
      usedOutside.set(`${n.src.node}|${n.src.port}`, true);
      wires.push({ id: `p>${n.id}`, from: { node: from.fn, port: outPort(n.src) }, to: { node: f.id, port: n.id }, src: n.src });
    } else f.count++;
  });
  flow.last.forEach((src, pt) => {
    if (!flow.nodes.has(src.node) || !CONTROLLER_POINT.test(pt)) return;
    // a value that only feeds later functions is a wire between them; outputs and final results stand on the right
    if (!/^OUT/.test(pt) && usedOutside.has(`${src.node}|${src.port}`)) return;
    const n = flow.nodes.get(src.node), id = `out:${pt}`, port = outPort(src);
    outputs.push({ id, kind: "output", point: pt, src, fn: n.fn });
    wires.push({ id: `>${pt}`, from: { node: n.fn, port }, to: { node: id, port: "in" }, src });
  });
  return { functions: fns, sensors: [...sensors.values()], outputs, wires };
}

/* ---- size and place of each node: fixed row heights, so nothing has to be measured on the screen ---- */
export const ROW = 22, HEAD = 40;
const wired = (n, id) => !!(n.inputs.find((i) => i.id === id) || {}).from;
/** Rows of a node: [{port?, out?, text, lit?}]; port and out are the handles on the left and on the right of the row. */
export function rowsOf(n) {
  if (n.kind === "set") {
    const rows = [], single = n.rows.length === 1, when = n.inputs.some((i) => i.id === "when");
    if (when) rows.push({ port: "when", text: "When", bool: true });
    n.rows.forEach((r, i) => {
      if (!single) rows.push({ out: `o${i}`, text: "", point: r.point, head: true });
      r.branches.forEach((b, j) => {
        const last = j > 0 && !b.when;
        if (b.when && wired(n, b.value)) { rows.push({ port: b.when, text: j ? "Else if" : "If", bool: true }); rows.push({ port: b.value, text: "use" }); }
        else rows.push({ port: b.when || b.value, bool: !!b.when, text: b.when ? (j ? "Else if" : "If") : last ? "Else" : when ? "set" : "", ...(wired(n, b.value) ? {} : { lit: b.value }) });
      });
      if (r.keeps && !(r.branches.some((b) => !b.when) && !when)) rows.push(r.before ? { port: r.before, text: "Else" } : { text: "Else it stays", muted: true });
    });
    return rows;
  }
  if (n.kind === "choose" || n.kind === "block") return n.inputs.map((i) => ({ port: i.id, text: i.label, bool: !!i.bool, ...(i.from ? {} : { lit: i.id }) }));
  return [];
}
export function sizeOf(n) {
  const w = { sensor: 212, output: 212, pin: 212, compare: 176, gate: 128, math: 176, delay: 176, choose: 190, set: 214, block: 230 }[n.kind] || 200;
  if (n.kind === "gate") return { w, h: Math.max(48, n.inputs.length * 18 + 8) };
  if (n.kind === "set" || n.kind === "choose") return { w, h: HEAD + rowsOf(n).length * ROW + 8 };
  if (n.kind === "block") return { w, h: HEAD + Math.max(rowsOf(n).length, n.outputs.length) * ROW + 8 + (n.code ? 40 : 0) };
  return { w, h: 48 };
}
/** Where a handle is, from the top of its node. */
export function portY(n, port, out) {
  const { h } = sizeOf(n);
  if (n.kind === "gate" && !out) { const i = n.inputs.findIndex((x) => x.id === port), k = n.inputs.length; return h / 2 + (i - (k - 1) / 2) * 18; }
  if (n.kind === "set" || n.kind === "choose" || n.kind === "block") {
    if (out && n.kind === "block") return HEAD + ROW * (Math.max(0, n.outputs.findIndex((o) => o.id === port)) + 0.5);
    const i = rowsOf(n).findIndex((r) => (out ? r.out === port : r.port === port));
    return i < 0 ? HEAD / 2 : HEAD + ROW * (i + 0.5);
  }
  if (out) return h / 2;
  const list = n.inputs.filter((i) => i.from), i = list.findIndex((x) => x.id === port);
  return list.length < 2 ? h / 2 : h / 2 + (i - (list.length - 1) / 2) * 20;
}
export const fnSize = (f) => ({ w: 260, h: HEAD + 22 + Math.max(1, f.ins.length, f.outs.length) * ROW + 10 });
export const fnPortY = (list, id) => HEAD + ROW * (Math.max(0, list.findIndex((p) => p.id === id)) + 0.5) + 2;

/**
 * Columns from left to right by signal flow. items [{id, w, h, col: "first" | "last"}], links [{a, ay, b, by}] (ay and by: the
 * handles, from the top of their node). Sources stand next to the first node that uses them. Returns {id: {x, y}}.
 */
export function layoutColumns(items, links, { gapX = 90, gapY = 16, pull = true, fit = null } = {}) {
  const by = new Map(items.map((n) => [n.id, n])), ins = new Map(items.map((n) => [n.id, []])), outs = new Map(items.map((n) => [n.id, []]));
  links.forEach((l) => { if (by.has(l.a) && by.has(l.b) && l.a !== l.b) { ins.get(l.b).push(l); outs.get(l.a).push(l); } });
  const col = new Map(), busy = new Set();
  const depth = (id) => {
    if (col.has(id)) return col.get(id);
    if (busy.has(id)) return 0;
    busy.add(id); const d = Math.max(0, ...ins.get(id).map((l) => depth(l.a) + 1)); busy.delete(id);
    col.set(id, d); return d;
  };
  items.forEach((n) => depth(n.id));
  if (pull) items.forEach((n) => { if (n.col !== "first" && !ins.get(n.id).length && outs.get(n.id).length) col.set(n.id, Math.max(0, Math.min(...outs.get(n.id).map((l) => col.get(l.b))) - 1)); });
  const end = Math.max(0, ...items.filter((n) => n.col !== "last").map((n) => col.get(n.id)));
  items.forEach((n) => { if (n.col === "last") col.set(n.id, end + 1); });
  const cols = [];
  items.forEach((n) => { const c = col.get(n.id); (cols[c] = cols[c] || []).push(n); });
  const all = cols.filter(Boolean), y = new Map();
  let near = null; // the nodes placed together
  const want = (n, side) => { // where its wires would be straight
    const ps = (side < 0 ? ins : outs).get(n.id).filter((l) => near.has(side < 0 ? l.a : l.b)); if (!ps.length) return null;
    return ps.reduce((s, l) => s + (side < 0 ? y.get(l.a) + l.ay - l.by : y.get(l.b) + l.by - l.ay), 0) / ps.length;
  };
  const settle = (c, side) => {
    const w = c.map((n) => { const v = want(n, side); return { n, v: v === null ? y.get(n.id) : v }; }).sort((a, b) => a.v - b.v);
    // blocks that would overlap move together, as little as possible
    const groups = [];
    w.forEach(({ n, v }) => {
      let g = { list: [n], h: n.h, sum: v, k: 1, top: v };
      while (groups.length && groups[groups.length - 1].top + groups[groups.length - 1].h + gapY > g.top) {
        const p = groups.pop(), shift = p.h + gapY;
        g = { list: [...p.list, ...g.list], h: p.h + gapY + g.h, k: p.k + g.k, sum: p.sum + g.sum - shift * g.k };
        g.top = g.sum / g.k;
      }
      groups.push(g);
    });
    groups.forEach((g) => { let t = g.top; g.list.forEach((n) => { y.set(n.id, t); t += n.h + gapY; }); });
    c.sort((a, b) => y.get(a.id) - y.get(b.id));
  };
  /** Places these columns; parts without a wire between them do not push each other. Returns their size; y is from 0. */
  const place = (list0) => {
    const mine = new Set(list0.flat().map((n) => n.id)), done = new Set(), parts = [], floor = list0.map(() => 0);
    mine.forEach((first) => {
      if (done.has(first)) return;
      const q = [first], ids = new Set(q); while (q.length) { const id = q.pop(); [...ins.get(id).map((l) => l.a), ...outs.get(id).map((l) => l.b)].forEach((o) => { if (mine.has(o) && !ids.has(o)) { ids.add(o); q.push(o); } }); }
      ids.forEach((id) => done.add(id)); parts.push(ids);
    });
    parts.sort((a, b) => b.size - a.size).forEach((ids) => {
      near = ids;
      const cs = list0.map((c) => c.filter((n) => ids.has(n.id))), list = cs.filter((c) => c.length);
      list.forEach((c) => { let t = 0; c.forEach((n) => { y.set(n.id, t); t += n.h + gapY; }); });
      for (let i = 0; i < 12; i++) { list.forEach((c) => settle(c, -1)); [...list].reverse().forEach((c) => settle(c, 1)); }
      const used = cs.map((c, i) => (c.length ? i : -1)).filter((i) => i >= 0), a = used[0], b = used[used.length - 1], base = Math.max(...floor.slice(a, b + 1)), top = Math.min(...list.flat().map((n) => y.get(n.id)));
      list.flat().forEach((n) => y.set(n.id, y.get(n.id) - top + base));
      const end = Math.max(...list.flat().map((n) => y.get(n.id) + n.h)) + gapY * 2; for (let i = a; i <= b; i++) floor[i] = end;
    });
    return Math.max(...floor) - gapY * 2;
  };
  const wide = (c) => Math.max(...c.map((n) => n.w)), sum = (cs) => cs.reduce((t, c) => t + wide(c) + gapX, 0) - gapX;
  const put = (cs, x0, y0, pos) => { let x = x0; cs.forEach((c) => { c.forEach((n) => { pos[n.id] = { x, y: Math.round(y.get(n.id) + y0) }; }); x += wide(c) + gapX; }); };
  const one = {}, h1 = place(all); put(all, 0, 0, one);
  if (!fit || all.length < 6) return one;
  // a long chain becomes several rows, read like text, when that makes it clearly larger on the screen
  const zoom = (w, h) => Math.min(1, fit.w / w, fit.h / h);
  let best = { z: zoom(sum(all), h1) * 1.2, pos: one };
  const left = all[0].filter((n) => n.col === "first"), right = all[all.length - 1].filter((n) => n.col === "last"), body = all.map((c) => c.filter((n) => !n.col)).filter((c) => c.length);
  for (let k = 2; k <= Math.min(6, body.length); k++) {
    const rows = [], full = sum(body) / k; let at = 0;
    body.forEach((c) => { const r = rows[rows.length - 1]; if (!r || (at + wide(c) / 2 > full * rows.length && rows.length < k)) rows.push([c]); else r.push(c); at += wide(c) + gapX; });
    const pos = {}, x0 = left.length ? wide(left) + gapX : 0; let top = 0;
    rows.forEach((r) => { const h = place(r); put(r, x0, top, pos); top += h + 56; });
    top -= 56;
    const w = Math.max(...rows.map(sum));
    // the ends stand beside the rows, each near the blocks it is wired to
    const side = (list, x) => { if (!list.length) return; Object.entries(pos).forEach(([id, p]) => y.set(id, p.y)); let t = Math.max(0, (top - list.reduce((q, n) => q + n.h + gapY, 0)) / 2);
      list.forEach((n) => { const ls = [...ins.get(n.id).map((l) => y.get(l.a) + l.ay), ...outs.get(n.id).map((l) => y.get(l.b) + l.by)]; y.set(n.id, ls.length ? ls.reduce((q, v) => q + v, 0) / ls.length : 0); });
      [...list].sort((a, b) => y.get(a.id) - y.get(b.id)).forEach((n) => { pos[n.id] = { x, y: Math.round(t) }; t += n.h + gapY; }); };
    side(left, 0); side(right, x0 + w + gapX);
    const W = x0 + w + (right.length ? gapX + wide(right) : 0), H = Math.max(...items.map((n) => pos[n.id].y + n.h)), z = zoom(W, H);
    if (z > best.z) best = { z, pos };
  }
  return best.pos;
}

/* ---- own sheets: blocks grouped into named functions (the optional "group" key of a block) ---- */
/**
 * What the canvas shows. inside(block id) says which blocks are open; null: the whole sheet, with each group closed into one
 * box. Wires that leave the open blocks end at a stub that names the other side. The ids of the wires do not change.
 */
export function canvasView(nodes, edges, { inside = null, groupOf = () => null, name = (id) => id, where = () => "" }) {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  if (inside) {
    const list = nodes.filter((n) => inside(n.id)), stubs = new Map(), out = [];
    const right = Math.max(0, ...list.map((n) => n.position.x + 220)), left = Math.min(...(list.length ? list : [{ position: { x: 0 } }]).map((n) => n.position.x));
    const stub = (block, port, dir, other) => {
      const id = `${dir}|${block}|${port}`;
      if (!stubs.has(id)) stubs.set(id, { id, type: "stub", position: { x: dir === "from" ? left - 290 : right + 90, y: other.position.y + [...stubs.values()].filter((s) => s.data.at === other.id && s.data.dir === dir).length * 44 },
        width: 200, height: 34, measured: { width: 200, height: 34 }, draggable: false, data: { dir, at: other.id, block, port, title: name(block, port), where: where(block) } });
      return id;
    };
    edges.forEach((e) => {
      const a = inside(e.source), b = inside(e.target);
      if (!byId.has(e.source) || !byId.has(e.target) || (!a && !b)) return;
      if (a && b) out.push(e);
      else if (b) out.push({ ...e, source: stub(e.source, e.sourceHandle, "from", byId.get(e.target)), sourceHandle: "out" });
      else out.push({ ...e, target: stub(e.target, e.targetHandle, "to", byId.get(e.source)), targetHandle: "in" });
    });
    const col = { from: -Infinity, to: -Infinity };
    [...stubs.values()].sort((a, b) => a.position.y - b.position.y).forEach((s) => { s.position.y = Math.max(s.position.y, col[s.data.dir] + 42); col[s.data.dir] = s.position.y; });
    return { nodes: [...list, ...stubs.values()], edges: out };
  }
  const groups = new Map();
  nodes.forEach((n) => { const g = groupOf(n.id); if (g) groups.set(g, [...(groups.get(g) || []), n]); });
  if (!groups.size) return { nodes, edges };
  const box = new Map([...groups].map(([g, ns]) => [g, { id: `g|${g}`, type: "fnbox", position: { x: Math.min(...ns.map((n) => n.position.x)), y: Math.min(...ns.map((n) => n.position.y)) }, selected: false, data: { name: g, ins: [], outs: [], count: ns.length, members: ns.map((n) => n.id) } }]));
  const out = [];
  edges.forEach((e) => {
    const a = groupOf(e.source), b = groupOf(e.target);
    if (a && a === b) return;
    const x = { ...e };
    if (a) { const p = `${e.source}|${e.sourceHandle}`, d = box.get(a).data; if (!d.outs.some((o) => o.id === p)) d.outs.push({ id: p, label: name(e.source, e.sourceHandle) }); x.source = `g|${a}`; x.sourceHandle = p; }
    if (b) { const d = box.get(b).data, from = `${e.source}|${e.sourceHandle}`; let p = d.ins.find((o) => o.from === from); if (!p) { p = { id: `${e.target}|${e.targetHandle}`, from, label: name(e.source, e.sourceHandle) }; d.ins.push(p); } x.target = `g|${b}`; x.targetHandle = p.id; }
    out.push(x);
  });
  box.forEach((n) => { const { w, h } = fnSize(n.data); Object.assign(n, { width: w, height: h, measured: { width: w, height: h } }); });
  return { nodes: [...nodes.filter((n) => !groupOf(n.id)), ...box.values()], edges: out };
}
/** The real block and port behind the end of a wire drawn on a stub or on a closed function. */
export function realEnd(node, handle) {
  const m = /^(from|to)\|(.+)\|([^|]+)$/.exec(node);
  if (m) return { node: m[2], handle: m[3] };
  if (String(node).startsWith("g|")) { const i = String(handle).lastIndexOf("|"); return { node: handle.slice(0, i), handle: handle.slice(i + 1) }; }
  return { node, handle };
}
