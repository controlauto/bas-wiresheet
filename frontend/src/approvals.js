// How the requests of an MCP client are listed: what waits first, a point change as "now -> after", and which requests
// change nothing but names. Display only: the server decides what may be approved and applied.
const TEXTS = ["label", "description"];
const FIELD = { label: "Label", description: "Description", auto_manual: "Auto / Manual", digital_analog: "Digital / Analog", range: "Units (range)", value: "Value", calibration: "Calibration" };
const say = (v) => (v === undefined || v === null || v === "" ? "—" : String(v));
export const title = (op) => { const t = op.tool.replace(/_/g, " "); return `${t[0].toUpperCase()}${t.slice(1)} · ${op.target}`; };
export function byState(ops) {
  const of = (...s) => ops.filter((o) => s.includes(o.status));
  return { pending: of("pending_approval").reverse().sort((a, b) => a.expires_in_s - b.expires_in_s), waiting: of("approved", "applying"), done: ops.filter((o) => !["pending_approval", "approved", "applying"].includes(o.status)) };
}
/** Rows of a point configuration change, or null when the request is of another kind. */
export function changeRows(op) {
  const c = op.tool === "configure_point" && op.preview && op.preview.changes; if (!c || !op.preview.current) return null;
  return Object.keys(c).map((k) => ({ point: op.preview.point, field: FIELD[k] || k, from: say(op.preview.current[k]), to: say(c[k]) }));
}
/** True only for a point change of nothing but its label and description, without a warning: that one is decided alone. */
export function onlyTexts(op) {
  if (op.tool !== "configure_point") return false;
  const keys = Object.keys((op.arguments || {}).changes || {}), shown = Object.keys((op.preview || {}).changes || {});
  return keys.length > 0 && !((op.preview || {}).warnings || []).length && keys.every((k) => TEXTS.includes(k)) && shown.length === keys.length && keys.every((k) => shown.includes(k)) && !!changeRows(op);
}
/** "4:05", counted down between two answers of the server. */
export function remaining(seconds, at, now) { const s = Math.max(0, Math.round(seconds - (now - at) / 1000)); return s ? `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}` : "expired"; }
/** The names a point has after a verified change: {instance, row} for the list of names, else null. */
export function renamed(op) {
  const a = op.result && op.result.after; if (op.tool !== "configure_point" || op.outcome !== "verified" || !a || !changeRows(op)) return null;
  return { instance: op.arguments.instance, row: { category: op.arguments.category, index: op.arguments.index, label: a.label, description: a.description, range_name: a.range_name, digital_analog: a.digital_analog } };
}
