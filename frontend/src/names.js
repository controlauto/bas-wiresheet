// What a controller point is called. Home Assistant may know a name, the controller has a label (short) and a description.
// "Object 35", "IN 5" or "VAR35" only repeat the address: they are what a system writes when nobody gave a name.
const GENERIC = /^(?:object|var(?:iable)?|in(?:put)?|out(?:put)?|(?:analog|binary|multi-?state)[ _-]?(?:input|output|value))[ _:-]*\d+$/i;
/** The text when it is a name that somebody gave, else null. */
export function given(t) { const v = t === undefined || t === null ? "" : String(t).trim(); return v && !GENERIC.test(v) ? v : null; }
/** One stored entry after news from Home Assistant or from the controller. What is not in the news stays. */
export function merged(old, news) {
  const v = { ...(old || {}), ...news };
  v.ha = given(v.ha) || ""; v.label = given(v.label) || ""; v.description = given(v.description) || "";
  v.name = v.ha || v.description || v.label;
  return v;
}
/** Entries kept in the browser by an earlier version. */
export const cleaned = (names) => Object.fromEntries(Object.entries(names || {}).map(([k, v]) => [k, merged(v, { ha: v.ha !== undefined ? v.ha : v.entity ? v.name : "" })]));
const same = (a, b) => a.toUpperCase() === b.toUpperCase();
/** Name and controller label of a point, for lists: "Supply Setpoint · SATSP". Empty when nobody named it. */
export function pointText(n) { if (!n) return ""; const a = n.name || "", l = n.label || ""; return a && l && !same(a, l) ? `${a} · ${l}` : a || l; }
/** The short text beside code: the label as T3000 shows it, else the name. */
export const shortText = (n) => (n ? n.label || n.name || "" : "");
/** Points of a line of Control Basic with their short texts: [[point, text]]. Points without a name are left out. */
export function namesIn(line, short) {
  if (/^\s*\d+\s+REM\b/i.test(line)) return [];
  return [...new Set([...String(line).matchAll(/(?<![\w.])(?:IN|OUT|VAR)\d+\b/g)].map((m) => m[0]))].map((p) => [p, short(p)]).filter(([, t]) => t);
}
/** "OUT1 (Fan), VAR2": for sentences. */
export const listed = (points, short) => points.map((p) => { const t = short(p); return t ? `${p} (${t})` : p; }).join(", ");
