// Folders of a wire sheet: the sections of a controller program (from its comments) and the folders made by hand (the
// optional "group" key of a block). Display only: what is worked out here never changes the logic of a sheet.
import { folderSize, folderRows, folderPortY } from "./glyph.js";

const ACRONYMS = new Set("SAT RAT MAT OAT DAT OA RA SA MA PI PID CT TL AHU VAV HX HW CHW CW DP SP VFD RH CO2 EF SF RF BAS BMS PLC HMI ID AI AO DI DO COV".split(" "));

/** "LOW AIR LIMITS, TL IS THE LOWER OF SAT AND DAT" -> "Low air limits". The full comment stays in the tooltip. */
export function folderName(text) {
  const t = String(text || "").replace(/\s+/g, " ").trim();
  if (!t) return "Start of program";
  const head = t.split(/[,;.](?:\s|$)/)[0].trim() || t;
  if (head !== head.toUpperCase()) return head;
  const words = head.split(" ").map((w) => (ACRONYMS.has(w) || /\d/.test(w) ? w : w.toLowerCase()));
  return words.join(" ").replace(/^[a-z]/, (c) => c.toUpperCase());
}

/* ---- layout ---- */
/**
 * Columns from left to right by signal flow. items [{id, w, h, col: "first" | "last"}], links [{a, ay, b, by}] (ay and by: the
 * handles, from the top of their node). Sources stand next to the first node that uses them. Returns {id: {x, y}}.
 */
export function layoutColumns(items, links, { gapX = 90, gapY = 16, pull = true, fit = null } = {}) {
  if (fit) { // many nodes without a wire make a grid below the others, in the order of the program, not one tall column
    const tied = new Set(links.flatMap((l) => [l.a, l.b])), loose = items.filter((n) => !tied.has(n.id) && !n.col);
    if (loose.length > 5) {
      const rest = items.filter((n) => !loose.includes(n)), pos = rest.length ? layoutColumns(rest, links, { gapX, gapY, pull, fit }) : {}, w = Math.max(...loose.map((n) => n.w)) + gapX, h = loose.reduce((t, n) => t + n.h + gapY, 0) / loose.length, k = Math.max(2, Math.min(loose.length, Math.round(Math.sqrt((loose.length * h * fit.w) / (fit.h * w)))));
      const x0 = Math.max(0, ...rest.filter((n) => n.col === "first").map((n) => n.w + gapX)); let y = Math.max(0, ...rest.filter((n) => !n.col).map((n) => pos[n.id].y + n.h + 40));
      for (let i = 0; i < loose.length; i += k) { const row = loose.slice(i, i + k); row.forEach((n, j) => { pos[n.id] = { x: x0 + j * w, y }; }); y += Math.max(...row.map((n) => n.h)) + gapY; }
      const end = x0 + k * w; rest.filter((n) => n.col === "last").forEach((n) => { pos[n.id].x = Math.max(pos[n.id].x, end); }); return pos;
    }
  }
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
  /** Places these columns; parts without a wire between them do not push each other and stay in the order of the items. Returns their size; y is from 0. */
  const place = (list0) => {
    const mine = new Set(list0.flat().map((n) => n.id)), done = new Set(), parts = [], floor = list0.map(() => 0);
    mine.forEach((first) => {
      if (done.has(first)) return;
      const q = [first], ids = new Set(q); while (q.length) { const id = q.pop(); [...ins.get(id).map((l) => l.a), ...outs.get(id).map((l) => l.b)].forEach((o) => { if (mine.has(o) && !ids.has(o)) { ids.add(o); q.push(o); } }); }
      ids.forEach((id) => done.add(id)); parts.push(ids);
    });
    parts.forEach((ids) => {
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

/** Layout of what is on the canvas. nodes: {id, w, h, col}; port(id, port, out) is the height of a port. On the 10 px grid. */
export function arrangeView(nodes, edges, port, opts = {}) {
  const pos = layoutColumns(nodes, edges.map((e) => ({ a: e.source, ay: port(e.source, e.sourceHandle, true), b: e.target, by: port(e.target, e.targetHandle, false) })), { gapX: 90, gapY: 20, ...opts });
  return Object.fromEntries(Object.entries(pos).map(([id, p]) => [id, { x: snap(p.x), y: snap(p.y) }]));
}
export const snap = (v) => Math.round(v / 10) * 10;

/**
 * The whole sheet, folder by folder: each folder is laid out on its own and the folders follow each other in columns.
 * items: {id, w, h, folder, col}. col "first" / "last": controller faceplates, on the left and right edges.
 */
export function arrangeSheet(items, edges, port, order) {
  const pos = {}, free = items.filter((n) => !n.col), first = items.filter((n) => n.col === "first"), last = items.filter((n) => n.col === "last");
  const keys = [...new Set(free.map((n) => n.folder || ""))].sort((a, b) => order.indexOf(a) - order.indexOf(b));
  const parts = keys.map((k) => {
    const mine = free.filter((n) => (n.folder || "") === k), ids = new Set(mine.map((n) => n.id));
    const at = arrangeView(mine, edges.filter((e) => ids.has(e.source) && ids.has(e.target)), port);
    return { at, w: Math.max(...mine.map((n) => at[n.id].x + n.w)), h: Math.max(...mine.map((n) => at[n.id].y + n.h)) };
  });
  const area = parts.reduce((t, p) => t + (p.w + 140) * (p.h + 90), 0), tall = Math.max(900, ...parts.map((p) => p.h), Math.sqrt(area * 0.6));
  let x = 40, y = 80, wide = 0;
  first.forEach((n) => { pos[n.id] = { x, y: 40 }; x += n.w + 140; });
  parts.forEach((p) => {
    if (y > 80 && y + p.h > tall) { x += wide + 140; y = 80; wide = 0; }
    Object.entries(p.at).forEach(([id, q]) => { pos[id] = { x: snap(x + q.x), y: snap(y + q.y) }; });
    wide = Math.max(wide, p.w); y = snap(y + p.h + 90);
  });
  x += wide + 140;
  last.forEach((n) => { pos[n.id] = { x: snap(x), y: 40 }; x += n.w + 140; });
  return pos;
}

/** Frames with the folder's name behind its blocks when folders are open on the sheet; none when they would overlap. */
export function framesOf(items) {
  const by = new Map(); items.forEach((n) => { if (n.folder) by.set(n.folder, [...(by.get(n.folder) || []), n]); });
  const out = [...by].map(([folder, l]) => { const x = Math.min(...l.map((n) => n.x)) - 20, y = Math.min(...l.map((n) => n.y)) - 40; return { folder, x, y, w: Math.max(...l.map((n) => n.x + n.w)) + 20 - x, h: Math.max(...l.map((n) => n.y + n.h)) + 20 - y }; });
  const hit = (a, b) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
  return out.some((a, i) => out.slice(i + 1).some((b) => hit(a, b)) || items.some((n) => n.folder !== a.folder && hit(a, n))) ? [] : out;
}

/* ---- what the canvas shows ---- */
/**
 * inside(block id) says which blocks are open; null: the whole sheet, with each folder closed into one block.
 * Wires that leave the open folder end at a tag that names the other side. The ids of the wires do not change.
 * info(folder) -> {name, points: {reads: [], sets: []}} for the rows of a closed folder.
 */
export function canvasView(nodes, edges, { inside = null, groupOf = () => null, name = (id) => id, where = () => "", info = (g) => ({ name: g }), portY = () => 40 }) {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  if (inside) {
    const list = nodes.filter((n) => inside(n.id)), tags = new Map(), out = [];
    const right = Math.max(0, ...list.map((n) => n.position.x + 240)), left = Math.min(...(list.length ? list : [{ position: { x: 0 } }]).map((n) => n.position.x));
    const tag = (block, port, dir, other, otherPort) => {
      const id = `${dir}|${block}|${port}`;
      if (!tags.has(id)) tags.set(id, { id, type: "stub", position: { x: snap(dir === "from" ? left - 280 : right + 80), y: snap(other.position.y + portY(other.id, otherPort, dir === "to") - 10) },
        width: 200, height: 20, measured: { width: 200, height: 20 }, handles: [dir === "from" ? handle("source", "out", 200, 10) : handle("target", "in", 0, 10)], data: { dir, at: other.id, block, port, title: name(block, port), where: where(block) } });
      return id;
    };
    edges.forEach((e) => {
      const a = inside(e.source), b = inside(e.target);
      if (!byId.has(e.source) || !byId.has(e.target) || (!a && !b)) return;
      if (a && b) out.push(e);
      else if (b) out.push({ ...e, source: tag(e.source, e.sourceHandle, "from", byId.get(e.target), e.targetHandle), sourceHandle: "out" });
      else out.push({ ...e, target: tag(e.target, e.targetHandle, "to", byId.get(e.source), e.sourceHandle), targetHandle: "in" });
    });
    const col = { from: -Infinity, to: -Infinity };
    [...tags.values()].sort((a, b) => a.position.y - b.position.y).forEach((s) => { s.position.y = Math.max(s.position.y, col[s.data.dir] + 30); col[s.data.dir] = s.position.y; });
    return { nodes: [...list, ...tags.values()], edges: out };
  }
  const groups = new Map();
  nodes.forEach((n) => { const g = groupOf(n.id); if (g) groups.set(g, [...(groups.get(g) || []), n]); });
  if (!groups.size) return { nodes, edges };
  const box = new Map([...groups].map(([g, ns]) => [g, { id: `g|${g}`, type: "folder", position: { x: Math.min(...ns.map((n) => n.position.x)), y: Math.min(...ns.map((n) => n.position.y)) }, selected: false, data: { key: g, ...info(g), ins: [], outs: [], count: ns.length, members: ns.map((n) => n.id) } }]));
  const out = [];
  edges.forEach((e) => {
    const a = groupOf(e.source), b = groupOf(e.target);
    if (a && a === b) return;
    const x = { ...e };
    if (a) { const p = `${e.source}|${e.sourceHandle}`, d = box.get(a).data; if (!d.outs.some((o) => o.id === p)) d.outs.push({ id: p, label: name(e.source, e.sourceHandle) }); x.source = `g|${a}`; x.sourceHandle = p; }
    if (b) { const d = box.get(b).data, from = `${e.source}|${e.sourceHandle}`; let p = d.ins.find((o) => o.from === from); if (!p) { p = { id: `${e.target}|${e.targetHandle}`, from, label: name(e.source, e.sourceHandle) }; d.ins.push(p); } x.target = `g|${b}`; x.targetHandle = p.id; }
    out.push(x);
  });
  box.forEach((n) => { const { w, h } = folderSize(n.data); Object.assign(n, { width: w, height: h, measured: { width: w, height: h }, handles: folderHandles(n.data, w) }); });
  return { nodes: [...nodes.filter((n) => !groupOf(n.id)), ...box.values()], edges: dedupe(out) };
}
/* the ports of folders and tags are given to the canvas, not measured: a wire never waits for the page */
const handle = (type, id, x, y) => ({ id, type, position: type === "source" ? "right" : "left", x: x - 4.5, y: y - 4.5, width: 9, height: 9 });
const folderHandles = (f, w) => { const r = folderRows(f); return [...r.ins.filter((p) => !p.point).map((p) => handle("target", p.id, 0, folderPortY(r.ins, p.id))), ...r.outs.filter((p) => !p.point).map((p) => handle("source", p.id, w, folderPortY(r.outs, p.id)))]; };
/** Several wires between the same two ports of closed folders are one line on the canvas. */
const dedupe = (edges) => { const seen = new Set(); return edges.filter((e) => { const k = [e.source, e.sourceHandle, e.target, e.targetHandle].join("\n"); if (seen.has(k)) return false; seen.add(k); return true; }); };
/** The real block and port behind the end of a wire drawn on a stub or on a closed function. */
export function realEnd(node, handle) {
  const m = /^(from|to)\|(.+)\|([^|]+)$/.exec(node);
  if (m) return { node: m[2], handle: m[3] };
  if (String(node).startsWith("g|")) { const i = String(handle).lastIndexOf("|"); return { node: handle.slice(0, i), handle: handle.slice(i + 1) }; }
  return { node, handle };
}
