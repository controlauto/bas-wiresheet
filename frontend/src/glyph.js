// The shape of a block on the canvas: a title bar, an optional line that says what it is, and one row per slot.
// Every measure is a multiple of 10 px and a port is always in the middle of its row, so wires between aligned blocks are
// straight and the layout knows the place of a port without measuring the page.
export const HEAD = 30, SUB = 20, ROW = 20, FOLDER_W = 340, MAX_POINTS = 5;

const text = (v) => (v === undefined || v === null || v === "" ? "—" : String(v));
/** Settings and values of the running block that are shown between the title and the ports: [{id, label, set}] (set: fixed text). */
export function propRows(b, { controller = false } = {}) {
  const p = b.params || {}, row = (label, set, id) => ({ id: id || label, label, set });
  switch (b.type) {
    case "limit": return [row("Low", text(p.low)), row("High", text(p.high))];
    case "scale": return [row("In", `${text(p.in_low)} … ${text(p.in_high)}`), row("Out", `${text(p.out_low)} … ${text(p.out_high)}`)];
    case "hysteresis": return [row("On at", `≥ ${text(p.on_above)}`), row("Off at", `≤ ${text(p.off_below)}`)];
    case "range_check": return [row("Range", `${text(p.low)} … ${text(p.high)}`)];
    case "edge": return [row("Pulse", `${text(p.pulse_s)} s`), row("Remaining", undefined, "remaining")];
    case "average": case "rate": return [row("Window", `${text(p.window_s)} s`)];
    case "ramp": return [row("Maximum", `${text(p.rate_per_min)} /min`)];
    case "data_freshness": return [row("Stale after", `${text(p.stale_after_s)} s`)];
    case "on_delay": case "off_delay": return [row("Delay", `${text(p.delay_s)} s`), row(controller ? "Elapsed" : "Remaining", undefined, controller ? "elapsed" : "remaining")];
    case "pi": return [row("Kp · Ki", `${text(p.kp)} · ${text(p.ki)}`), row("Output", `${text(p.out_min)} … ${text(p.out_max)}`), ...(controller ? [row("Integral", undefined, "integral")] : [])];
    case "alarm": return [row("Delay", p.delay_s ? `${p.delay_s} s` : "None"), row("State", undefined, "display")];
    case "status_display": case "cb_local_write": return [row("Value", undefined, "display")];
    case "t3_write": case "modbus_write": return [row("Point Value", undefined, "display")];
    default: return [];
  }
}

/** One block: {title, sub, rows, w, h}. rows: {kind: "prop" | "out" | "in" | "more", id, label, ...}; portY(id, out) below. */
export function glyph(b, def, { title, sub = "", folded = [], canFold = false, macro = [], controller = false }) {
  const rows = [
    ...macro.map((m) => ({ kind: "prop", ...m })),
    ...propRows(b, { controller }).map((r) => ({ kind: "prop", ...r })),
    ...def.outputs.map((p) => ({ kind: "out", id: p.id, label: p.label, port: p })),
    ...def.inputs.filter((p) => !folded.includes(p.id)).map((p) => ({ kind: "in", id: p.id, label: p.label, port: p })),
    ...(folded.length || canFold ? [{ kind: "more", id: "more", label: folded.length ? `${folded.length} more inputs` : "Fewer inputs" }] : []),
  ];
  const n = String(title).length, long = Math.max(0, ...rows.map((r) => String(r.label).length + String(r.set || "").length));
  const w = n > 29 ? 250 : n > 24 || long > 24 ? 220 : n > 17 || long > 17 ? 190 : 160;
  return { title, sub, rows, w, h: HEAD + (sub ? SUB : 0) + rows.length * ROW + 10 };
}
export function portY(g, id, out) {
  const i = g.rows.findIndex((r) => r.id === id && r.kind === (out ? "out" : "in"));
  return HEAD + (g.sub ? SUB : 0) + ROW * Math.max(0, i) + ROW / 2;
}

/** Rows of a closed folder: its wires first, then the points it reads and sets (without a port). */
export function folderRows(f) {
  const side = (ports, points) => { const own = new Set(ports.map((p) => p.label)), l = (points || []).filter((p) => !own.has(p.label)); const show = l.length > MAX_POINTS ? l.slice(0, MAX_POINTS - 1) : l; return [...ports, ...show.map((p) => ({ ...p, point: true })), ...(l.length > show.length ? [{ id: "more", label: `${l.length - show.length} more`, point: true, more: true }] : [])]; };
  return { ins: side(f.ins, f.reads), outs: side(f.outs, f.sets) };
}
export function folderSize(f) { const r = folderRows(f); return { w: FOLDER_W, h: HEAD + SUB * 2 + Math.max(1, r.ins.length, r.outs.length) * ROW + 10 }; }
export const folderPortY = (list, id) => HEAD + SUB * 2 + ROW * Math.max(0, list.findIndex((p) => p.id === id)) + ROW / 2;
