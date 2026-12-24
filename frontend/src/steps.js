// Steps view: what a sheet does, in program order and in words. Display only: it is worked out from the blocks and
// wires on every change, and nothing here changes a sheet, its positions or the program.
//
// A program line such as "IF VAR20 = 0 THEN VAR29 = 0" is four blocks and six wires on the sheet. Here it is one row:
// "When VAR20 = 0: VAR29 = 0". Expressions are kept as small trees (not text), so tests can run the steps and compare
// them with the sheet's own runtime.

const NUM_OP = { add: "+", subtract: "−", multiply: "×", divide: "÷" };
const FN = { minimum: "min", maximum: "max", absolute: "abs", limit: "limit" };
const FLIP = { ">": "<=", ">=": "<", "<": ">=", "<=": ">", "==": "!=", "!=": "==" };
export const OP_TEXT = { ">": ">", ">=": "≥", "<": "<", "<=": "≤", "==": "=", "!=": "≠" };
const GATES = new Set(["and", "or", "not"]);
const WRITES = new Set(["t3_write", "modbus_write", "cb_local_write"]);
const PANELS = new Set(["t3_panel_in", "t3_panel_out"]);
const INLINE = new Set([...Object.keys(NUM_OP), ...Object.keys(FN), "compare", "and", "or", "not", "xor", "on_delay", "off_delay", "select"]);
const LEAF = new Set(["constant", "t3_read", "cb_local_read", "modbus_read", "entity_input"]);
const MAX_ENTRIES = 6; // rows without a common condition in one card
const LONG = 8; // comparisons in one condition before it gets a card of its own

const letter = (n) => (n >= 26 ? letter(Math.floor(n / 26) - 1) : "") + String.fromCharCode(65 + (n % 26));
const targetOf = (b) => { const t = String(b.assign || "").toUpperCase(); return t.startsWith("L:") ? t.slice(2) : t; };
export const pointKey = (b) => {
  const p = b.params || {};
  if (b.type === "t3_read" || b.type === "t3_write") return String(p.point || "").toUpperCase();
  if (b.type === "cb_local_read" || b.type === "cb_local_write") return String(p.name || "").toUpperCase();
  if (b.type === "modbus_read" || b.type === "modbus_write") return `Modbus ${p.slave}/${p.address}`;
  if (b.type === "entity_input") return String(p.entity_id || "");
  return "";
};

/* ---- conditions: exact two-valued simplification, so the merge of several IF … GOTO reads as one sentence ---- */
const litKey = (x) => (x.neg ? "!" : "") + x.key;
const inverse = (k) => (k[0] === "!" ? k.slice(1) : `!${k}`);
/** Sum of products of an and/or tree over literals, or null when it gets too large. Terms are Map(key -> literal). */
function terms(x) {
  if (x.k === "bool") return x.v ? [new Map()] : [];
  if (x.k === "or") { const out = []; for (const y of x.xs) { const t = terms(y); if (!t) return null; out.push(...t); if (out.length > 48) return null; } return out; }
  if (x.k === "and") {
    let out = [new Map()];
    for (const y of x.xs) {
      const t = terms(y); if (!t || t.length * out.length > 48) return null;
      out = out.flatMap((a) => t.map((b) => new Map([...a, ...b]))).filter((m) => ![...m.keys()].some((k) => m.has(inverse(k))));
    }
    return out;
  }
  return [new Map([[litKey(x), x]])];
}
const subset = (a, b, skip) => [...a.keys()].every((k) => k === skip || b.has(k));
export function simplify(x) {
  if (x.k !== "and" && x.k !== "or") return x;
  let ts = terms(x);
  if (!ts) return x;
  for (let again = true; again;) {
    again = false;
    for (const a of ts) for (const b of ts) {
      if (a === b) continue;
      for (const k of a.keys()) if (b.has(inverse(k)) && subset(a, b, k)) { b.delete(inverse(k)); again = true; } // lR + !lRS = lR + RS
    }
    const keep = ts.filter((b, i) => !ts.some((a, j) => a !== b && subset(a, b) && (a.size < b.size || j < i)));
    if (keep.length !== ts.length) { ts = keep; again = true; }
  }
  if (!ts.length) return { k: "bool", v: false };
  if (ts.some((t) => !t.size)) return { k: "bool", v: true };
  const common = [...ts[0].keys()].filter((k) => ts.every((t) => t.has(k)));
  const all = (list) => (list.length === 1 ? list[0] : { k: "and", xs: list });
  const rest = ts.map((t) => [...t].filter(([k]) => !common.includes(k)).map(([, v]) => v));
  const head = common.map((k) => ts[0].get(k));
  if (rest.some((r) => !r.length)) return all(head);
  const tail = ts.length > 1 ? { k: "or", xs: rest.map(all) } : null;
  const out = tail ? (head.length ? { k: "and", xs: [...head, tail] } : tail) : all(head);
  return size(out) <= size(x) ? out : x;
}
export function size(x) { return x.k === "and" || x.k === "or" ? x.xs.reduce((n, y) => n + size(y), 0) : x.k === "delay" ? size(x.x) : 1; }

/**
 * opts: catalog, title(block), rems [{seq, text}].
 * Returns {cards, sections, host: Map(block id -> card id), named: Map(block id -> name)}. A card is one of
 *   set   {when, entries: [{id, point, branches: [{when, otherwise, value}], keeps}]}   assignments, in order
 *   name  {name, bool, def}                                                             a result several cards use
 *   block {rows: [{port, label, x}]}                                                    any other block
 */
/** Wires without the ones that close a loop: such a sheet is not valid, but it must still open. Last Scan Value and
 *  faceplates are not followed: a loop through them is fine. */
function withoutLoops(blocks, wires) {
  const stops = new Set(blocks.filter((b) => b.type === "previous_scan" || PANELS.has(b.type)).map((b) => b.id));
  const from = new Map(), state = new Map(), drop = new Set();
  wires.forEach((w) => { if (!stops.has(w.source) && !stops.has(w.target)) from.set(w.target, [...(from.get(w.target) || []), w]); });
  const go = (id) => { state.set(id, 1); (from.get(id) || []).forEach((w) => { const x = state.get(w.source); if (x === 1) drop.add(w); else if (!x) go(w.source); }); state.set(id, 2); };
  blocks.forEach((b) => { if (!state.get(b.id)) go(b.id); });
  return drop.size ? wires.filter((w) => !drop.has(w)) : wires;
}

export function buildSteps(blocks, allWires, opts) {
  const { catalog } = opts;
  const wires = withoutLoops(blocks, allWires);
  const byId = new Map(blocks.map((b) => [b.id, b])), index = new Map(blocks.map((b, i) => [b.id, i]));
  const inc = new Map(), users = new Map();
  wires.forEach((w) => {
    if (!byId.has(w.source) || !byId.has(w.target)) return;
    inc.set(`${w.target}:${w.targetHandle}`, { id: w.source, port: w.sourceHandle });
    users.set(w.source, [...(users.get(w.source) || []), w]);
  });
  const src = (id, port) => inc.get(`${id}:${port}`);
  const def = (b) => (catalog.blocks[b.type] || { inputs: [], outputs: [], label: b.type });
  const inputsOf = (id) => { const b = byId.get(id); return PANELS.has(b.type) ? [] : def(b).inputs.map((p) => src(id, p.id)).filter(Boolean); };
  const pinAt = new Map(); // "faceplate#OUT17" -> the block that gives the terminal its value
  const lineOf = (id) => { const s = byId.get(pinAt.get(id) || id).seq; return Array.isArray(s) ? s[0] : null; };

  // ---- order: the program's own order; without program lines, each output after the logic that feeds it ----
  const hasLines = blocks.some((b) => Array.isArray(b.seq));
  const ord = new Map();
  let n = 0;
  const visit = (id) => {
    if (ord.has(id)) return;
    ord.set(id, 0); // also ends a loop
    inputsOf(id).forEach((s) => visit(s.id));
    const s = byId.get(id).seq;
    ord.set(id, hasLines ? (Array.isArray(s) ? s[0] * 1e5 + s[1] : Math.max(0, ...inputsOf(id).map((x) => ord.get(x.id) || 0)) + 0.5) : ++n);
  };
  const sinks = blocks.filter((b) => !(users.get(b.id) || []).length).sort((a, b) => (a.position?.y ?? 0) - (b.position?.y ?? 0) || (a.position?.x ?? 0) - (b.position?.x ?? 0));
  [...sinks, ...blocks].forEach((b) => visit(b.id));
  const before = (a, b) => ord.get(a) - ord.get(b) || index.get(a) - index.get(b);

  // ---- conditional assignments: an IF inside a line that is only reached under a condition is part of that line ----
  const isSet = (b) => !!b && b.type === "select" && !!b.assign;
  const sets = blocks.filter((b) => isSet(b));
  const inner = new Map(); // nested select -> the select it belongs to
  sets.forEach((b) => ["a", "b"].forEach((p) => {
    const s = src(b.id, p), x = s && byId.get(s.id);
    if (p === b.keep || !isSet(x) || targetOf(x) !== targetOf(b) || lineOf(x.id) !== lineOf(b.id) || (users.get(x.id) || []).length !== 1) return;
    const prev = b.keep && src(b.id, b.keep), kept = x.keep && src(x.id, x.keep);
    if (!x.keep || (prev && kept && prev.id === kept.id && prev.port === kept.port)) inner.set(x.id, b.id);
  }));
  const rootOf = (id) => { let r = id; while (inner.has(r)) r = inner.get(r); return r; };
  const setsOf = new Map();
  sets.filter((b) => !inner.has(b.id)).forEach((b) => setsOf.set(targetOf(b), [...(setsOf.get(targetOf(b)) || []), b.id]));
  /** Was the point assigned after `from` (null: the start of the scan) and before `at`? Then its name no longer means that value. */
  const changed = (point, from, at) => (setsOf.get(point) || []).some((id) => id !== at && id !== from && ord.get(id) < ord.get(at) && (from === null || ord.get(id) > ord.get(from)));
  // a result stored in a point by a plain assignment is called by that point in later lines
  const held = new Map();
  if (hasLines) blocks.forEach((b) => {
    if (!WRITES.has(b.type) || b.type === "modbus_write") return;
    const s = src(b.id, "in"), x = s && byId.get(s.id), pt = pointKey(b);
    if (pt && x && INLINE.has(x.type) && !isSet(x) && !setsOf.has(pt) && def(x).outputs[0]?.type === "number" && !held.has(s.id)) held.set(s.id, { pt, by: b.id });
  });

  const named = new Map(); // block id -> true (names are given at the end, in order)
  let used; // blocks shown by the card being built
  let grown; // a new name was needed: build again
  const need = (id) => { if (!named.has(id)) { named.set(id, true); grown = true; } };

  const missing = { k: "missing" };
  const refTo = (r, extra) => { used.add(r.id); return { k: "ref", id: r.id, port: r.port, key: `${r.id}:${r.port}`, ...extra }; };
  const isBool = (r) => {
    const b = byId.get(r.id);
    if (PANELS.has(b.type)) return ((b.params || {}).pins || {})[r.port] === "boolean";
    const o = def(b).outputs.find((p) => p.id === r.port), t = o && o.type;
    return (t && t.param ? (b.params || {})[t.param] : t) === "boolean";
  };

  /* at: the block whose card shows the expression; up: the block that uses this result directly.
     Returns a tree; `old` on the context is set when a point in it has been assigned since the expression was worked out. */
  const point = (name, r, at, from, ctx) => {
    used.add(r.id);
    const old = changed(name, from, at);
    if (old) ctx.old = true;
    return { k: "pt", name, id: r.id, port: r.port, key: `${r.id}:${r.port}`, ...(old ? { old: from === null ? 0 : lineOf(from) } : {}) };
  };
  const wrap = (r, at, up, ctx, make) => {
    // an expression whose points changed since: shown under a name, where it is worked out
    const own = {}, x = make(own);
    if (own.old) {
      if (up !== at && lineOf(up) === lineOf(r.id)) ctx.old = true; // the part of this line that contains it takes the name
      else { need(r.id); return refTo(r); }
    }
    return x;
  };
  const any = (r, at, up, ctx) => (!r ? missing : isBool(r) ? bool(r, at, up, ctx) : num(r, at, up, ctx));
  function num(r, at, up, ctx) {
    if (!r) return missing;
    const b = byId.get(r.id), p = b.params || {};
    if (b.type === "constant" && typeof p.value !== "object") { used.add(b.id); return { k: "num", v: p.value, unit: p.unit || "", id: b.id }; }
    if (PANELS.has(b.type)) return point(r.port, r, at, null, ctx);
    if (LEAF.has(b.type) && b.type !== "constant") return point(pointKey(b), r, at, null, ctx);
    if (isSet(b)) return point(targetOf(b), r, at, r.id, ctx);
    if (r.id !== at && named.has(b.id)) return refTo(r);
    const h = held.get(b.id);
    if (h && h.by !== at && ord.get(h.by) < ord.get(at)) { used.add(r.id); return { k: "pt", name: h.pt, id: r.id, port: r.port, key: `${r.id}:${r.port}` }; }
    if (!INLINE.has(b.type) || isBool(r)) return refTo(r);
    used.add(b.id);
    return wrap(r, at, up, ctx, (own) => {
      const q = (port) => num(src(b.id, port), at, b.id, own);
      if (NUM_OP[b.type]) return { k: "op", op: NUM_OP[b.type], a: q("a"), b: q("b"), id: b.id };
      if (b.type === "limit") return { k: "fn", fn: "limit", args: [q("in"), { k: "num", v: p.low ?? 0 }, { k: "num", v: p.high ?? 100 }], id: b.id };
      if (FN[b.type]) return { k: "fn", fn: FN[b.type], args: b.type === "absolute" ? [q("in")] : [q("a"), q("b")], id: b.id };
      return { k: "if", when: cond(src(b.id, "s"), at, b.id, own), a: q("a"), b: q("b"), id: b.id };
    });
  }
  function bool(r, at, up, ctx, neg = false) {
    if (!r) return missing;
    const b = byId.get(r.id), p = b.params || {};
    if (r.id !== at && named.has(b.id)) return refTo(r, { bool: true, neg });
    if (b.type === "constant") { used.add(b.id); return { k: "bool", v: (p.value === true) !== neg, id: b.id }; }
    if (LEAF.has(b.type) || PANELS.has(b.type)) return { ...num(r, at, up, ctx), k: "is", neg };
    if (!INLINE.has(b.type)) return refTo(r, { bool: true, neg });
    used.add(b.id);
    return wrap(r, at, up, ctx, (own) => {
      if (b.type === "not") return bool(src(b.id, "in"), at, b.id, own, !neg);
      if (GATES.has(b.type)) {
        const xs = def(b).inputs.map((i) => src(b.id, i.id)).filter(Boolean).map((s) => bool(s, at, b.id, own, neg));
        if (!xs.length) return missing;
        const k = (b.type === "and") !== neg ? "and" : "or";
        return { k, xs: xs.flatMap((x) => (x.k === k ? x.xs : [x])) };
      }
      const lit = { id: b.id, port: r.port, key: `${b.id}:${r.port}`, neg };
      if (b.type === "compare") return { ...lit, k: "cmp", op: p.op || ">", a: num(src(b.id, "a"), at, b.id, own), b: num(src(b.id, "b"), at, b.id, own) };
      if (b.type === "xor") return { ...lit, k: "xor", a: bool(src(b.id, "a"), at, b.id, own), b: bool(src(b.id, "b"), at, b.id, own) };
      return { ...lit, k: "delay", off: b.type === "off_delay", s: p.delay_s, x: simplify(bool(src(b.id, "in"), at, b.id, own)) }; // on_delay, off_delay
    });
  }
  const cond = (r, at, up, ctx, neg = false) => simplify(bool(r, at, up, ctx, neg));

  /** One assignment as branches [{conds: [{src, neg}], value source}] + whether it keeps its value otherwise. */
  const branches = (id) => {
    const out = [], b0 = byId.get(id);
    const prev = b0.keep ? src(id, b0.keep) : null;
    const walk = (x, conds) => {
      const b = byId.get(x);
      ["a", "b"].forEach((p) => {
        if (p === b.keep) return;
        const s = src(x, p), here = [...conds, { src: src(x, "s"), neg: p === "b", up: x }];
        if (s && inner.get(s.id) === x) walk(s.id, here); else out.push({ conds: here, value: s, up: x });
      });
    };
    walk(id, []);
    const pb = prev && byId.get(prev.id), same = pb && ((isSet(pb) && targetOf(pb) === targetOf(b0)) || (!isSet(pb) && pointKey(pb) === targetOf(b0)) || (PANELS.has(pb.type) && prev.port === targetOf(b0)));
    return { list: out, prev: prev && !same ? prev : null, keeps: !!prev && !!same };
  };
  const guardKey = (c) => (c.src ? `${c.src.id}:${c.src.port}:${c.neg}` : "?");

  // ---- what gets a card ----
  const absorbed = new Map(); // a write of the value its own assignment just gave
  const items = [];
  sets.filter((b) => !inner.has(b.id)).forEach((b) => items.push({ kind: "set", id: b.id, point: targetOf(b), ...branches(b.id) }));
  const plain = (b, point, s, extra = {}) => {
    const x = s && byId.get(s.id);
    if (isSet(x) && targetOf(x) === point && !changed(point, x.id, b.id)) { absorbed.set(`${b.id}:${extra.pin || ""}`, rootOf(x.id)); return; }
    let at = b.id;
    if (extra.pin) { at = `${b.id}#${extra.pin}`; pinAt.set(at, s.id); ord.set(at, (ord.get(s.id) || 0) + 0.5); index.set(at, index.get(b.id)); }
    items.push({ kind: "set", id: b.id, at, point, plain: s || null, ...extra });
  };
  blocks.forEach((b) => {
    if (WRITES.has(b.type)) plain(b, pointKey(b), src(b.id, "in"));
    else if (b.type === "t3_panel_out") wires.filter((w) => w.target === b.id && byId.has(w.source)).forEach((w) => plain(b, w.targetHandle, { id: w.source, port: w.sourceHandle }, { pin: w.targetHandle }));
    else if (b.type === "t3_panel_in" || isSet(b)) { /* its terminals are named where they are used */ }
    else if (LEAF.has(b.type) || INLINE.has(b.type)) { if (!(users.get(b.id) || []).length) items.push({ kind: "block", id: b.id, unused: true }); }
    else items.push({ kind: "block", id: b.id });
  });
  const itemOrd = (it) => ord.get(it.at || it.id);
  const rems = (opts.rems || []).map((r) => ({ at: r.seq[0] * 1e5 + r.seq[1], text: String(r.text || "").replace(/^REM\b[\s:*-]*/i, "").replace(/[\s*-]+$/, "").trim(), line: r.seq[0] })).filter((r) => r.text).sort((a, b) => a.at - b.at);
  const sectionAt = (o) => { let k = -1; rems.forEach((r, i) => { if (r.at < o) k = i; }); return k; };

  let cards;
  for (let round = 0; round < 60; round++) {
    grown = false;
    const list = [...items, ...[...named.keys()].map((id) => ({ kind: "name", id }))].sort((a, b) => itemOrd(a) - itemOrd(b) || (a.kind === "name" ? -1 : b.kind === "name" ? 1 : 0) || index.get(a.id) - index.get(b.id));
    cards = [];
    const guardUse = new Map(); // condition or result -> cards that spell it out
    const spell = (r, x, card) => { if (r && !named.has(r.id) && INLINE.has(byId.get(r.id).type) && !isSet(byId.get(r.id))) { const u = guardUse.get(r.id) || { cards: new Set(), size: 0 }; u.cards.add(card); u.size = Math.max(u.size, isBool(r) ? size(x) : depth(x)); guardUse.set(r.id, u); } };
    list.forEach((it) => {
      const sec = sectionAt(itemOrd(it)), last = cards[cards.length - 1];
      used = new Set([it.id]);
      const start = (kind, extra) => { const c = { id: it.pin ? `${it.id}#${it.pin}` : it.id, kind, section: sec, line: lineOf(it.at || it.id), members: new Set(), ...extra }; cards.push(c); return c; };
      const done = (c) => { used.forEach((u) => c.members.add(u)); };
      if (it.kind === "name") {
        const r = { id: it.id, port: def(byId.get(it.id)).outputs[0].id }, isB = isBool(r);
        const c = start("name", { bool: isB, def: isB ? cond(r, it.id, it.id, {}) : num(r, it.id, it.id, {}) });
        done(c); return;
      }
      if (it.kind === "block") {
        const b = byId.get(it.id);
        const c = start("block", { unused: !!it.unused });
        c.rows = LEAF.has(b.type) ? [] : def(b).inputs.filter((p) => p.required || src(b.id, p.id)).map((p) => { const r = src(b.id, p.id), x = r && isBool(r) ? cond(r, b.id, b.id, {}) : any(r, b.id, b.id, {}); spell(r, x, c); return { port: p.id, label: p.label, x }; });
        if (b.type === "cb_unmapped") { c.code = String((b.params || {}).code || ""); c.changes = [...new Set([...c.code.matchAll(/\b([A-Z_][A-Z0-9_]*)\s*=(?!=)/g)].map((m) => m[1]).filter((x) => !/^(IF|THEN|ELSE)$/.test(x)))]; }
        done(c); return;
      }
      const at = it.at || it.id, e = { id: it.id, point: it.point, line: lineOf(at), branches: [], keeps: false, ...(it.pin ? { pin: it.pin } : {}) };
      let guard = null;
      if (it.plain !== undefined) {
        const r = it.plain;
        if (r && isBool(r)) { const w = cond(r, at, at, {}); e.branches.push({ when: w, value: { k: "num", v: "On" }, sources: [r] }, { otherwise: true, value: { k: "num", v: "Off" } }); }
        else e.branches.push({ value: any(r, at, at, {}), valueRef: r });
      } else {
        const g = it.list.length && it.list[0].conds.length && it.list.every((b) => guardKey(b.conds[0]) === guardKey(it.list[0].conds[0])) ? it.list[0].conds[0] : null;
        guard = g && !it.prev ? g : null;
        it.list.forEach((b, i) => {
          const cs = guard ? b.conds.slice(1) : b.conds;
          const v = any(b.value, it.id, b.up, {});
          // IF c … ELSE …: the second branch is "otherwise"
          const pair = i > 0 && !it.prev && it.list.length === 2 && cs.length === 1 && it.list[0].conds.length === b.conds.length && guardKey({ ...cs[0], neg: !cs[0].neg }) === guardKey(it.list[0].conds[b.conds.length - 1]);
          const xs = cs.map((c) => cond(c.src, it.id, c.up, {}, c.neg));
          e.branches.push({ ...(cs.length && !pair ? { when: xs.length === 1 ? xs[0] : simplify({ k: "and", xs: xs.flatMap((x) => (x.k === "and" ? x.xs : [x])) }) } : {}), ...(pair ? { otherwise: true } : {}), value: v, valueRef: b.value, sources: cs.map((c) => c.src) });
        });
        if (it.prev) e.branches.push({ otherwise: true, value: any(it.prev, it.id, it.id, {}), valueRef: it.prev });
        e.keeps = it.keeps;
      }
      const key = guard ? guardKey(guard) : null;
      const line = lineOf(at);
      const join = last && last.kind === "set" && last.section === sec && last.key === key && (key || (last.entries.length < MAX_ENTRIES));
      const c = join ? last : start("set", { key, entries: [], when: null, pin: it.pin, guard });
      if (!join && guard) { c.when = cond(guard.src, it.id, guard.up, {}, guard.neg); spell(guard.src, c.when, c); }
      if (line !== null && c.line === null) c.line = line;
      c.entries.push(e);
      e.branches.forEach((b) => { if (b.when && (b.sources || []).length === 1) spell(b.sources[0], b.when, c); if (b.valueRef) spell(b.valueRef, b.value, c); });
      done(c);
    });
    // a long condition or result used by several cards, or a very long one, is written once under a name
    if (!grown) guardUse.forEach((u, id) => { if ((u.cards.size > 1 && u.size >= 3) || u.size > LONG) need(id); });
    if (!grown) break;
  }

  const names = new Map();
  let nc = 0, nv = 0;
  const simple = new Map(); // names that stand for one comparison: {def, line}
  cards.forEach((c) => {
    if (c.kind !== "name") return;
    if (c.bool && (c.def.k === "cmp" || c.def.k === "is")) { simple.set(c.id, { def: c.def, line: c.line }); c.name = "Checked here"; names.set(c.id, "This check"); c.simple = true; return; }
    c.name = c.bool ? `Condition ${letter(nc++)}` : `Result ${letter(nv++)}`;
    names.set(c.id, c.line === null ? c.name : `${c.name} (line ${c.line})`);
  });
  const host = new Map();
  cards.forEach((c) => { const own = c.kind === "set" ? c.entries.map((e) => e.id) : [c.id]; own.forEach((id) => { if (!host.has(id) || !c.pin) host.set(id, c.id); }); });
  cards.forEach((c) => c.members.forEach((id) => { if (!host.has(id)) host.set(id, c.id); }));
  absorbed.forEach((root, k) => { const id = k.split(":")[0]; if (host.has(root)) { if (!host.has(id)) host.set(id, host.get(root)); cards.find((c) => c.id === host.get(root)).members.add(id); } });
  inner.forEach((_, id) => { const h = host.get(rootOf(id)); if (h) { host.set(id, h); cards.find((c) => c.id === h).members.add(id); } });
  sets.forEach((b) => { const k = b.keep && src(b.id, b.keep), h = host.get(b.id); if (k && h && !host.has(k.id)) { host.set(k.id, h); cards.find((c) => c.id === h).members.add(k.id); } });
  cards.forEach((c, i) => { c.n = i + 1; });
  const sections = rems.map((r, i) => ({ ...r, i, cards: cards.filter((c) => c.section === i).map((c) => c.id) })).filter((s) => s.cards.length);
  const head = cards.filter((c) => c.section === -1).map((c) => c.id);
  if (head.length) sections.unshift({ i: -1, text: "", line: null, cards: head });
  return { cards, sections, host, named: names, simple, hasLines, links: links(cards, host, names, setsOf, ord) };
}
function depth(x) { return x.k === "op" ? 1 + depth(x.a) + depth(x.b) : x.k === "fn" ? 1 + x.args.reduce((n, y) => n + depth(y), 0) : x.k === "if" ? 1 + size(x.when) + depth(x.a) + depth(x.b) : 0; }

const kids = (x) => (!x ? [] : [x, ...(x.xs || []).flatMap(kids), ...(x.args || []).flatMap(kids), ...[x.a, x.b, x.x, x.when, x.def].flatMap(kids)]);
export const cardTrees = (c) => (c.kind === "name" ? [c.def] : c.kind === "block" ? c.rows.map((r) => r.x) : [c.when, ...c.entries.flatMap((e) => e.branches.flatMap((b) => [b.when, b.value]))].filter(Boolean));

/** Which card feeds which: names, other blocks, and points assigned in an earlier card. */
function links(cards, host, names, setsOf, ord) {
  const out = [], seen = new Set();
  const add = (a, b) => { if (a && b && a !== b && !seen.has(`${a}>${b}`)) { seen.add(`${a}>${b}`); out.push({ from: a, to: b }); } };
  const lastSet = new Map();
  cards.forEach((c) => {
    cardTrees(c).flatMap(kids).forEach((x) => {
      if (x.k === "ref") add(host.get(x.id), c.id);
      else if ((x.k === "pt" || x.k === "is") && lastSet.has(x.name)) add(lastSet.get(x.name), c.id);
    });
    if (c.kind === "set") c.entries.forEach((e) => { if (lastSet.has(e.point) && e.keeps) add(lastSet.get(e.point), c.id); lastSet.set(e.point, c.id); });
  });
  return out;
}

/* ---- words ---- */
/** Names shown for points: "VAR29 OA Damper Command". A prefix all labels share (the equipment tag) is left out. */
export function commonPrefix(labels) {
  const ws = [...new Set(labels.filter(Boolean))].map((l) => l.split(/\s+/));
  if (ws.length < 3) return "";
  const first = new Map();
  ws.forEach((w) => { if (w.length > 1) first.set(w[0].toUpperCase(), (first.get(w[0].toUpperCase()) || 0) + 1); });
  const best = [...first].sort((a, b) => b[1] - a[1])[0];
  if (!best || !/\d/.test(best[0]) || best[1] < ws.length * 0.6) return ""; // an equipment tag has a number (AHU-1)
  const same = ws.filter((w) => w.length > 1 && w[0].toUpperCase() === best[0]), out = [best[0]];
  while (same.every((w) => w.length > out.length + 1 && w[out.length].toUpperCase() === same[0][out.length].toUpperCase())) out.push(same[0][out.length].toUpperCase());
  return out.join(" ");
}
const num2 = (v) => (typeof v === "number" ? String(Number(v.toFixed(6))) : v === null || v === undefined || v === "" ? "no value" : String(v));

/** A tree as tokens: {t: "text" | "op" | "pt" | "num" | "ref" | "miss", s, id…}. w: {label(point), refName(id, port)}. */
export function tokens(x, w, level = 0) {
  const T = (s) => ({ t: "text", s }), O = (s) => ({ t: "op", s });
  const paren = (on, list) => (on ? [T("("), ...list, T(")")] : list);
  const lit = (y) => ({ of: y.key, neg: !!y.neg });
  switch (x.k) {
    case "missing": return [{ t: "miss", s: "not connected" }];
    case "num": return [{ t: "num", s: `${num2(x.v)}${x.unit ? ` ${x.unit}` : ""}`, id: x.id }];
    case "pt": return [{ t: "pt", s: x.name, label: w.label(x.name), id: x.id, port: x.port, note: x.old === undefined ? "" : x.old ? `as set at line ${x.old}` : "as it was at the start" }];
    case "ref": {
      const d = x.bool && w.defOf && w.defOf(x.id); // a single comparison is written out, with the line where it was checked
      if (d) return [...tokens({ ...d.def, neg: !!d.def.neg !== !!x.neg }, w, level), ...(d.line === null ? [] : [{ t: "at", s: `(checked at line ${d.line})` }])];
      const r = { t: "ref", s: w.refName(x.id, x.port), id: x.id, port: x.port, ...lit(x) };
      return x.bool ? [r, O(x.neg ? "is not met" : "is met")] : [r];
    }
    case "op": { const p = x.op === "+" || x.op === "−" ? 1 : 2; return paren(level > p, [...tokens(x.a, w, p), O(x.op), ...tokens(x.b, w, x.op === "+" || x.op === "×" ? p : p + 1)]); }
    case "fn": {
      const a = x.args.map((y) => tokens(y, w));
      if (x.fn === "abs") return [T("|"), ...a[0], T("|")];
      if (x.fn === "limit") return paren(level > 0, [...a[0], O("kept between"), ...a[1], O("and"), ...a[2]]);
      return [O(x.fn === "min" ? "the lower of" : "the higher of"), T("("), ...a[0], O("and"), ...a[1], T(")")];
    }
    case "if": return paren(true, [...tokens(x.a, w), O("if"), ...tokens(x.when, w), T(","), O("else"), ...tokens(x.b, w)]);
    case "bool": return [T(x.v ? "always" : "never")];
    case "is": return [...tokens({ ...x, k: "pt" }, w), O(x.neg ? "is off" : "is on")];
    case "cmp": return [...tokens(x.a, w), O(OP_TEXT[x.neg ? FLIP[x.op] : x.op] || x.op), ...tokens(x.b, w)];
    case "xor": return paren(level > 0, [O(x.neg ? "both or neither of" : "only one of"), ...tokens(x.a, w, 1), T(","), ...tokens(x.b, w, 1)]);
    case "delay": {
      const inside = paren(x.x.k === "and" || x.x.k === "or" || x.neg, tokens(x.x, w));
      if (x.off) return x.neg ? [O("not"), ...inside, O(`now or in the last ${num2(x.s)} s`)] : [...inside, O(`now or in the last ${num2(x.s)} s`)];
      return [...(x.neg ? [O("not yet")] : []), ...inside, O(`for ${num2(x.s)} s`)];
    }
    case "and": case "or": return paren(level > 0, x.xs.flatMap((y, i) => [...(i ? [{ t: "join", s: x.k }] : []), ...tokens(y, w, 1)]));
    default: return [T("?")];
  }
}
const named = (pt, label) => (label ? `${label} (${pt})` : pt);
export const tokenText = (list) => list.map((t) => (t.t === "pt" ? `${named(t.s, t.label)}${t.note ? ` (${t.note})` : ""}` : t.s)).join(" ").replace(/\( /g, "(").replace(/ \)/g, ")").replace(/ ,/g, ",").replace(/\| (.*?) \|/g, "|$1|");

/** Plain text of a card (outline, find, tooltip, "In Words"). short: points without their labels. */
export function cardText(c, w, short = false) {
  const ww = short ? { ...w, label: () => "" } : w, tx = (x) => tokenText(tokens(x, ww));
  if (c.kind === "name") return `${c.name}: ${tx(c.def)}`;
  if (c.code) return `Program line without a block: ${c.code}`;
  if (c.kind === "block") return c.rows.map((r) => `${r.label}: ${tx(r.x)}`).join("; ");
  const body = c.entries.map((e) => entryText(e, ww)).join("; ");
  return `${c.when ? `When ${tx(c.when)}: ` : ""}${body}`;
}
export function entryText(e, w) {
  const tx = (x) => tokenText(tokens(x, w)), name = named(e.point, w.label(e.point));
  return e.branches.map((b) => `${b.otherwise ? "otherwise " : b.when ? `if ${tx(b.when)}, ` : ""}${name} = ${tx(b.value)}`).join(", ");
}

/** Is a condition true now? get(id, port) gives the live or simulated value of a block output. null: not known. */
export function truth(x, get) {
  if (!x) return null;
  if (x.k === "bool") return x.v;
  if (x.k === "and" || x.k === "or") {
    const v = x.xs.map((y) => truth(y, get)), stop = x.k === "or";
    return v.includes(stop) ? stop : v.includes(null) ? null : !stop;
  }
  if (x.k === "missing") return null;
  const v = get(x.id, x.port);
  return typeof v === "boolean" ? v !== !!x.neg : null;
}

/* ---- layout ---- */
/** Cards from top to bottom, sections kept together, wrapped into columns. size(id) -> {w, h}. */
export function stepsLayout(steps, sizeOf, aspect = 1.6) {
  const gap = 14, head = 34, pad = 14, between = 26, colGap = 46;
  const boxes = steps.sections.map((s) => { const z = s.cards.map((id) => ({ id, ...sizeOf(id) })); return { s, z, w: Math.max(...z.map((q) => q.w)) + 2 * pad, h: (s.text ? head : pad) + z.reduce((t, q) => t + q.h + gap, 0) - gap + pad }; });
  const area = boxes.reduce((t, b) => t + (b.w + colGap) * (b.h + between), 0);
  const limit = Math.max(620, Math.sqrt(area / aspect));
  const pos = {}, frames = [];
  let x = 0, y = 0, wide = 0;
  boxes.forEach((b) => {
    if (y > 0 && y + b.h > limit * 1.08) { x += wide + colGap; y = 0; wide = 0; }
    // a section taller than a column continues in the next one
    let top = y, cy = y + (b.s.text ? head : pad), part = 0;
    const close = (bottom) => frames.push({ key: `${b.s.i}-${part}`, text: b.s.text ? b.s.text + (part ? " (continued)" : "") : "", line: b.s.line, x, y: top, w: b.w, h: bottom - top });
    b.z.forEach((q, i) => {
      if (i && cy + q.h + pad > Math.max(limit, 620) * 1.25) { close(cy - gap + pad); part += 1; x += Math.max(wide, b.w) + colGap; wide = 0; top = 0; cy = b.s.text ? head : pad; }
      pos[q.id] = { x: x + pad, y: Math.round(cy) }; cy += q.h + gap;
    });
    close(cy - gap + pad);
    wide = Math.max(wide, b.w); y = cy - gap + pad + between;
  });
  return { pos, frames };
}
