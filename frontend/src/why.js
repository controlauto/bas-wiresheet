// Why a value is what it is: walks back from a block through the inputs that decided it, with the values of one
// snapshot (simulation or live). It repeats what the blocks already calculated; it never calculates or guesses a value.
const on = (o) => (o && o.q !== undefined && o.q !== "good" ? undefined : o && (o.v === true || o.v === 1 || o.v === "true") ? true : o && (o.v === false || o.v === 0 || o.v === "false") ? false : undefined);
const num = (o) => (o && (o.q === undefined || o.q === "good") && Number.isFinite(Number(o.v)) ? Number(o.v) : null);
const SYM = { ">": "is above", ">=": "is at or above", "<": "is below", "<=": "is at or below", "==": "equals", "!=": "differs from" }, NOT = { ">": "is not above", ">=": "is below", "<": "is not below", "<=": "is above", "==": "differs from", "!=": "equals" };

/** env: {sheet, snapshot, title(block), text(output) , catalog}. Returns {id, text, value, state, children, note}. */
export function why(env, id, port = null, depth = 0, seen = new Set(), given = null) {
  const { sheet, snapshot, title, text, catalog } = env, b = env.index ? env.index.get(id) : (env.index = new Map(sheet.blocks.map((x) => [x.id, x]))).get(id);
  if (!b) return null;
  const into = (p) => sheet.wires.find((w) => w.to.block === id && w.to.port === p), val = (w) => (w && snapshot.wires[w.id]) || (w && ((snapshot.blocks[w.from.block] || {}).outputs || {})[w.from.port]) || null;
  const d = catalog.blocks[b.type] || { inputs: [], outputs: [] }, outs = (snapshot.blocks[id] || {}).outputs || {}, ins = (d.inputs.length ? d.inputs.map((p) => p.id) : sheet.wires.filter((w) => w.to.block === id).map((w) => w.to.port)).map((p) => ({ p, w: into(p) })).filter((x) => x.w);
  if (b.type === "t3_panel_out") { // a terminal: whatever is wired to it
    const w = into(port), o = val(w), c = w && why(env, w.from.block, w.from.port, depth + 1, seen, o); return { id, port, text: title(b, port), value: o ? text(o) : "no value", state: on(o), type: b.type, children: c ? [{ ...c, port: w.from.port, wire: w.id }] : [], rule: w ? "" : "Nothing is wired to it", other: 0 };
  }
  const isWrite = /_write$/.test(b.type), out = isWrite ? val(into("in")) : outs[port || Object.keys(outs)[0]] || given, value = out ? text(out) : "no value", node = { id, port, text: title(b, port), value, state: on(out), type: b.type, children: [] };
  if (out && out.q && out.q !== "good") node.note = `Data quality: ${out.q}${out.reason ? `. ${out.reason}` : ""}`;
  if (seen.has(`${id}:${port}`)) return { ...node, note: "Feedback: this value comes back around from the scan before" };
  if (depth > 24) return { ...node, note: "The chain continues" };
  const next = new Set(seen).add(`${id}:${port}`), go = (l) => l.filter((x) => x.w).map((x) => { const c = why(env, x.w.from.block, x.w.from.port, depth + 1, next, val(x.w)); return c && { ...c, port: x.w.from.port, via: x.p, wire: x.w.id }; }).filter(Boolean);
  const st = on(out), pick = (want) => { const l = ins.filter((x) => on(val(x.w)) === want); return l.length ? l : ins; }, by = (p) => ins.filter((x) => x.p === p);
  let use = ins;
  if (b.type === "and") { use = st === false ? pick(false) : ins; node.rule = st === false ? "One of its conditions is false" : st ? "All its conditions are true" : ""; }
  else if (b.type === "or") { use = st === true ? pick(true) : ins; node.rule = st === true ? "One of its conditions is true" : st === false ? "None of its conditions is true" : ""; }
  else if (b.type === "select") { const s = on(val(into("s"))), side = s === true ? "a" : "b"; use = s === undefined ? ins : [...by("s"), ...by(side)]; node.rule = s === undefined ? "" : `The condition is ${s ? "true" : "false"}, so it takes ${((d.inputs.find((p) => p.id === side) || {}).label || side)}`; if (s === undefined) node.note = node.note || "The condition has no good value"; }
  else if (b.type === "compare") { const a = val(into("a")), z = val(into("b")), op = b.params.op || ">", x = num(a), y = num(z); node.rule = x === null || y === null ? "" : `${text(a)} ${(st ? SYM : NOT)[op] || op} ${text(z)}`; }
  else if (b.type === "minimum" || b.type === "maximum") { const l = ins.filter((x) => num(val(x.w)) !== null && num(val(x.w)) === num(out)); if (l.length) { use = l; node.rule = `The ${b.type === "minimum" ? "lowest" : "highest"} input decides`; } }
  else if (b.type === "latch") { const s = on(val(into("set"))), r = on(val(into("reset"))); use = s ? by("set") : r ? by("reset") : ins; node.rule = s ? "Set now" : r ? "Reset now" : `Keeps its state from before (${st ? "set" : "reset"})`; }
  else if (b.type === "on_delay") node.rule = st ? "Its input has been true long enough" : on(val(into("in"))) ? "Its input is true, the time has not passed yet" : "Its input is false";
  else if (b.type === "off_delay") node.rule = st ? (on(val(into("in"))) ? "Its input is true" : "Its input is false, the time has not passed yet") : "Its input has been false long enough";
  else if (b.type === "previous_scan") node.rule = "The value from the scan before";
  else if (b.type === "limit") { const x = num(val(into("in"))), v = num(out); if (x !== null && v !== null && x !== v) node.rule = `Limited: the input is ${text(val(into("in")))}`; }
  else if (/^(entity_input|t3_read|t3_panel_in|modbus_read|constant|cb_local_read)$/.test(b.type)) node.rule = b.type === "constant" ? "A constant" : b.type === "cb_local_read" ? "Kept by the program from an earlier line or scan" : "Read from outside this sheet";
  node.children = go(use);
  node.other = ins.length - use.length;
  return node;
}
/** The end of the chain in one line: the values that decided it. */
export function leaves(n, out = []) { if (!n) return out; const real = n.children.filter((c) => c.type !== "constant"); if (!real.length || n.type === "compare") { if (!out.some((x) => x.id === n.id && x.port === n.port)) out.push(n); } else real.forEach((c) => leaves(c, out)); return out; }

const CAUSE = [["Safety and interlocks", /FREEZE|SMOKE|TRIP|SAFETY|INTERLOCK|HIGH ?LIMIT|LOW ?LIMIT|E-?STOP|\bHLS?\b|\bLLS?\b/i], ["Alarms and faults", /ALARM|FAULT|\bALM\b|FAIL/i], ["Manual overrides", /MANUAL|OVERRIDE|\bOVRD?\b|\bHAND\b|\bHOA\b/i], ["Proof", /PROOF|STATUS|RUNNING|FEEDBACK|\bSTS?\b|\bAFS\b|\bDP ?SW/i], ["Enable conditions", /ENABLE|\bENAB?\b|\bOCC|SCHED|PERMIT|PERMISS|START|\bREQ|CALL/i]];
/** The values of the chain by what they are, told from their names only. A value whose name says nothing is left out. */
export function causes(root) {
  const seen = new Set(), all = []; const go = (n, d) => { const k = `${n.id}|${n.port}`; if (seen.has(k)) return; seen.add(k); if (d && n.type !== "constant") all.push(n); n.children.forEach((c) => go(c, d + 1)); }; go(root, 0);
  const used = new Set(), out = [];
  CAUSE.forEach(([t, re]) => { const l = all.filter((n) => !used.has(n) && re.test(n.text)); l.forEach((n) => used.add(n)); if (l.length) out.push([t, l.slice(0, 8)]); });
  const timers = all.filter((n) => /delay|timer|time_on|time_off|interval/.test(n.type) && !used.has(n)); if (timers.length) out.push(["Timers", timers.slice(0, 8)]);
  return out;
}
