// How a sheet is shown and arranged in the editor. Nothing here changes what a sheet does: the display settings live in
// the browser, and a sheet saved with constants hidden is the same JSON as one saved with constants shown.

export const VIEW_DEFAULTS = {
  constants: "inline", // inline: the value is written on the input it feeds · small: a pill · full: a normal block
  compact: true, minimap: true, highlight: true, snap: true, library: true, inspector: true, otherBlocks: false,
  steps: true, stepsOwn: false, // Steps or Blocks: for sheets with program lines (generated from a controller) and for all others
  usedTerminals: true, stepsHint: true,
};
const VIEW_KEY = "bas_wiresheet.view";
export function loadView(storage) {
  try {
    const v = JSON.parse(storage.getItem(VIEW_KEY) || "{}"), out = { ...VIEW_DEFAULTS };
    Object.keys(out).forEach((k) => { if (v && typeof v[k] === typeof out[k]) out[k] = v[k]; });
    if (!["inline", "small", "full"].includes(out.constants)) out.constants = VIEW_DEFAULTS.constants;
    return out;
  } catch { return { ...VIEW_DEFAULTS }; }
}
export function saveView(storage, view) { try { storage.setItem(VIEW_KEY, JSON.stringify(view)); } catch { /* private browsing */ } }

/* ---- constants ---- */
export function constantText(block) {
  const p = block.params || {}, v = p.value;
  if (v === null || v === undefined || v === "") return "no value";
  if (p.value_type === "boolean" || typeof v === "boolean") return v === true || v === "true" ? "True" : "False";
  return `${v}${p.unit ? ` ${p.unit}` : ""}`;
}

/** The name an operator gave to a constant, or null when it only repeats the block type or the value. */
export function constantName(block) {
  const label = String(block.label || "").trim(), p = block.params || {};
  const same = (x) => label.toUpperCase() === String(x).trim().toUpperCase();
  if (!label || same("Constant") || same(p.value) || same(constantText(block)) || (Number.isFinite(Number(label)) && Number(label) === Number(p.value))) return null;
  return label;
}

/**
 * Constants drawn as a value on the inputs they feed.
 * A constant stays on the canvas when hiding it would hide something: no wire yet, a validation issue on it or on one of
 * its wires, or a wire into a controller faceplate (terminals have no room for a value).
 * Returns {hidden: Set of constant ids, wires: Set of their wire ids, at: {"block:port": {id, wire}}}.
 */
export function inlineConstants(nodes, edges, mode, hasIssue = () => false) {
  const hidden = new Set(), wires = new Set(), at = {};
  if (mode !== "inline") return { hidden, wires, at };
  const byId = new Map(nodes.map((n) => [n.id, n])), out = new Map();
  edges.forEach((e) => { const n = byId.get(e.source); if (n && n.data.block.type === "constant") out.set(e.source, [...(out.get(e.source) || []), e]); });
  out.forEach((es, id) => {
    if (hasIssue("block", id) || es.some((e) => hasIssue("wire", e.id) || !byId.has(e.target) || byId.get(e.target).type === "panel")) return;
    hidden.add(id);
    es.forEach((e) => { wires.add(e.id); at[`${e.target}:${e.targetHandle}`] = { id, wire: e.id }; });
  });
  return { hidden, wires, at };
}

/** The given blocks plus the hidden constants that feed only them: they are copied and deleted together. */
export function withOwnConstants(ids, edges, hidden) {
  const out = new Set(ids);
  hidden.forEach((c) => { const to = edges.filter((e) => e.source === c); if (to.length && to.every((e) => ids.has(e.target))) out.add(c); });
  return out;
}

/** After blocks moved: hidden constants whose blocks all moved follow them, so showing them again finds them alongside. */
export function carryConstants(before, after, edges, hidden) {
  if (!hidden.size) return after;
  const old = new Map(before.map((n) => [n.id, n.position])), now = new Map(after.map((n) => [n.id, n.position]));
  const delta = (id) => { const a = old.get(id), b = now.get(id); return a && b ? [b.x - a.x, b.y - a.y] : [0, 0]; };
  return after.map((n) => {
    if (!hidden.has(n.id) || delta(n.id).some(Boolean)) return n;
    const d = edges.filter((e) => e.source === n.id).map((e) => delta(e.target));
    if (!d.length || d.some(([x, y]) => !x && !y)) return n;
    return { ...n, position: { x: n.position.x + d[0][0], y: n.position.y + d[0][1] } };
  });
}

/* ---- inputs ---- */
/** Optional inputs without a wire or an issue: folded behind "+n inputs" (only when that saves at least two rows). */
export function foldedInputs(inputs, isUsed) {
  const idle = inputs.filter((p) => !p.required && !isUsed(p.id));
  return idle.length >= 2 ? idle.map((p) => p.id) : [];
}

/** First port of a block a wire of the given type can use, or null. typeOf(port) resolves the port's current type. */
export function compatiblePort(ports, type, typeOf, dir, isFree = () => true) {
  const fits = (p) => { const t = typeOf(p); return dir === "target" ? t === "any" || t === type : type === "any" || t === type; };
  return ports.find((p) => isFree(p) && fits(p)) || null;
}

/* ---- arrange ---- */
const size = (n) => ({ w: (n.measured && n.measured.width) || 160, h: (n.measured && n.measured.height) || 80 });
export function alignNodes(nodes, ids, how) {
  const sel = nodes.filter((n) => ids.has(n.id));
  if (sel.length < 2) return nodes;
  const box = sel.map((n) => ({ id: n.id, x: n.position.x, y: n.position.y, ...size(n) })), to = {};
  const left = Math.min(...box.map((b) => b.x)), top = Math.min(...box.map((b) => b.y));
  const right = Math.max(...box.map((b) => b.x + b.w)), bottom = Math.max(...box.map((b) => b.y + b.h));
  const spread = (pos, len, from, end) => {
    const s = [...box].sort((a, b) => a[pos] - b[pos]), used = s.reduce((t, b) => t + b[len], 0);
    const gap = Math.max(20, (end - from - used) / (s.length - 1)); // blocks that overlapped end up 20 px apart
    let p = from;
    s.forEach((b) => { to[b.id] = { [pos]: Math.round(p) }; p += b[len] + gap; });
  };
  if (how === "left") box.forEach((b) => { to[b.id] = { x: left }; });
  else if (how === "right") box.forEach((b) => { to[b.id] = { x: Math.round(right - b.w) }; });
  else if (how === "top") box.forEach((b) => { to[b.id] = { y: top }; });
  else if (how === "column") spread("y", "h", top, bottom);
  else if (how === "row") spread("x", "w", left, right);
  return nodes.map((n) => (to[n.id] ? { ...n, position: { ...n.position, ...to[n.id] } } : n));
}

export function moveNodes(nodes, ids, dx, dy) {
  return nodes.map((n) => (ids.has(n.id) ? { ...n, position: { x: n.position.x + dx, y: n.position.y + dy } } : n));
}

/* ---- find ---- */
/** Blocks whose name, type, point, entity, value or code contains every word. describe(block) adds what the screen shows. */
export function findBlocks(nodes, query, describe) {
  const words = String(query || "").toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return [];
  return nodes.filter((n) => {
    const b = n.data.block, p = b.params || {};
    const text = [b.id, b.label, p.point, p.entity_id, p.label, p.name, p.code, b.type === "constant" ? constantText(b) : "", describe(b)].filter(Boolean).join(" ").toLowerCase();
    return words.every((w) => text.includes(w));
  });
}

/** Wires and neighbours of one block. A hidden constant counts through the blocks that show its value. */
export function neighbours(id, edges) {
  const wires = new Set(), blocks = new Set([id]);
  edges.forEach((e) => { if (e.source === id || e.target === id) { wires.add(e.id); blocks.add(e.source); blocks.add(e.target); } });
  return { wires, blocks };
}

/** Undo: typing in one field is one step, not one step per key. */
export function sameEdit(last, key, now, gap = 1500) { return !!key && !!last && last.key === key && now - last.at < gap; }

export function pushRecent(list, type, max = 6) { return [type, ...list.filter((t) => t !== type)].slice(0, max); }

/* ---- sheets generated from a controller program ---- */
const lineOf = (n) => (Array.isArray(n.data.block.seq) ? n.data.block.seq[0] : null);

/** True while a generated sheet still has the importer's fixed raster (270 x 165 inside each program line), which leaves
 *  room for full-size constants. One block moved by hand, or a saved closer layout, makes it false: that work is kept. */
export function hasImportLayout(nodes) {
  const lines = new Map();
  nodes.forEach((n) => { const l = lineOf(n); if (l !== null) lines.set(l, [...(lines.get(l) || []), n.position]); });
  const several = [...lines.values()].filter((ps) => ps.length > 1);
  return several.length > 0 && several.every((ps) => { const x = Math.min(...ps.map((p) => p.x)), y = Math.min(...ps.map((p) => p.y)); return ps.every((p) => (p.x - x) % 270 === 0 && (p.y - y) % 165 === 0); });
}

/**
 * Program lines from top to bottom, each read left to right, packed by the real size of the blocks on screen.
 * nodes / edges: only what is shown. Returns {id: {x, y}}; controller faceplates go to the left and right edges.
 */
export function programLayout(nodes, edges, opts = {}) {
  const gapX = opts.gapX || 80, gapY = opts.gapY || 34, gapLine = opts.gapLine || 50, gapPage = opts.gapPage || 130;
  const panels = nodes.filter((n) => n.type === "panel"), rest = nodes.filter((n) => n.type !== "panel"), pos = {};
  const byId = new Map(rest.map((n) => [n.id, n])), key = (n) => lineOf(n) ?? Infinity;
  const inside = new Map(rest.map((n) => [n.id, []]));
  edges.forEach((e) => { const a = byId.get(e.source), b = byId.get(e.target); if (a && b && key(a) === key(b)) inside.get(b.id).push(a.id); });
  const depth = new Map(), open = new Set();
  const level = (id) => {
    if (depth.has(id)) return depth.get(id);
    if (open.has(id)) return 0; // feedback inside one line
    open.add(id);
    const d = inside.get(id).reduce((m, s) => Math.max(m, level(s) + 1), 0);
    open.delete(id); depth.set(id, d);
    return d;
  };
  const lines = new Map();
  rest.forEach((n) => { level(n.id); lines.set(key(n), [...(lines.get(key(n)) || []), n]); });
  const bands = [...lines.keys()].sort((a, b) => a - b).map((k) => {
    const cols = [];
    [...lines.get(k)].sort((a, b) => ((a.data.block.seq || [])[1] || 0) - ((b.data.block.seq || [])[1] || 0)).forEach((n) => { const d = depth.get(n.id); (cols[d] = cols[d] || []).push(n); });
    let x = 0, h = 0; const at = {};
    cols.filter(Boolean).forEach((col) => {
      let y = 0, w = 0;
      col.forEach((n) => { const s = size(n); at[n.id] = [x, y]; y += s.h + gapY; w = Math.max(w, s.w); });
      x += w + gapX; h = Math.max(h, y - gapY);
    });
    return { at, w: x - gapX, h };
  });
  const area = bands.reduce((t, b) => t + (b.w + gapPage) * (b.h + gapLine), 0);
  const tallest = Math.max(0, ...panels.map((n) => size(n).h));
  const limit = Math.max(900, tallest, Math.sqrt(area * 0.6));
  const ins = panels.filter((n) => n.data.block.type === "t3_panel_in"), outs = panels.filter((n) => !ins.includes(n));
  let x = 40, y = 40, wide = 0;
  ins.forEach((n) => { pos[n.id] = { x, y: 40 }; x += size(n).w + gapPage; });
  bands.forEach((b) => {
    if (y > 40 && y + b.h > limit) { x += wide + gapPage; y = 40; wide = 0; }
    Object.entries(b.at).forEach(([id, [dx, dy]]) => { pos[id] = { x: Math.round(x + dx), y: Math.round(y + dy) }; });
    wide = Math.max(wide, b.w); y += b.h + gapLine;
  });
  x += wide + gapPage;
  outs.forEach((n) => { pos[n.id] = { x, y: 40 }; x += size(n).w + gapPage; });
  return pos;
}

/** Apply a layout of the shown blocks; hidden constants go next to the first block that uses them. */
export function placeNodes(nodes, edges, hidden, pos) {
  const row = {};
  return nodes.map((n) => {
    if (pos[n.id]) return { ...n, position: pos[n.id] };
    const e = hidden.has(n.id) && edges.find((x) => x.source === n.id && pos[x.target]);
    if (!e) return n;
    const k = row[e.target] = (row[e.target] || 0) + 1, t = pos[e.target];
    return { ...n, position: { x: t.x - 70, y: t.y + 6 + k * 28 } };
  });
}

/* ---- names ---- */
/** The importer's internal names, in words. The sheet keeps its own. */
export function plainLabel(b) {
  const l = String(b.label || "").trim();
  if (b.assign) return `Set ${String(b.assign).replace(/^L:/, "")}`;
  if (l === "Reached" && (b.type === "and" || b.type === "or")) return Array.isArray(b.seq) ? `Line ${b.seq[0]} runs when` : "Runs when";
  return b.label;
}

/** Sheets for the picker: by controller (programs in order), then the monitoring sheets. */
export function sheetGroups(sheets) {
  const by = new Map();
  sheets.forEach((s) => { const k = s.mode === "t3000" && s.instance !== undefined && s.instance !== null ? `Controller ${s.instance}` : s.mode === "t3000" ? "T3000 programs" : "Monitoring"; by.set(k, [...(by.get(k) || []), s]); });
  return [...by].sort(([a], [b]) => (a === "Monitoring") - (b === "Monitoring") || a.localeCompare(b, "en", { numeric: true }))
    .map(([name, l]) => ({ name, sheets: l.sort((a, b) => (a.program || 0) - (b.program || 0) || a.name.localeCompare(b.name, "en", { numeric: true })) }));
}

/** Would this wire close a loop that has no Last Scan Value block in it? */
export function closesLoop(nodes, edges, c) {
  const memory = new Set(nodes.filter((n) => n.data.block.type === "previous_scan" || n.type === "panel").map((n) => n.id));
  if (c.source === c.target) return !memory.has(c.source);
  if (memory.has(c.source) || memory.has(c.target)) return false;
  const next = new Map(); edges.forEach((e) => { if (!(e.target === c.target && e.targetHandle === c.targetHandle)) next.set(e.source, [...(next.get(e.source) || []), e.target]); });
  const seen = new Set(), q = [c.target];
  while (q.length) { const n = q.pop(); if (n === c.source) return true; if (seen.has(n) || memory.has(n)) continue; seen.add(n); q.push(...(next.get(n) || [])); }
  return false;
}
