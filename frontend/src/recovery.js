// Unsaved work of this browser, kept until it is saved or thrown away. A draft that was changed on the server meanwhile
// is offered with a warning; nothing is put back without a click.
const KEY = "bas_wiresheet.recovery", MAX = 8, LIMIT = 1500000;
const read = (s) => { try { const v = JSON.parse(s.getItem(KEY) || "{}"); return v && typeof v === "object" && !Array.isArray(v) ? v : {}; } catch { return {}; } };
export function keep(storage, sheet, base, now = Date.now()) {
  const all = read(storage), text = JSON.stringify(sheet); if (text.length > LIMIT) return false;
  const next = Object.fromEntries(Object.entries({ ...all, [sheet.id]: { at: now, base, sheet } }).sort((a, b) => b[1].at - a[1].at).slice(0, MAX));
  try { storage.setItem(KEY, JSON.stringify(next)); return true; } catch { return false; }
}
export function drop(storage, id) { const all = read(storage); if (!(id in all)) return; delete all[id]; try { storage.setItem(KEY, JSON.stringify(all)); } catch { /* blocked */ } }
/** {at, sheet, newer: the server has a later draft} or null when nothing is kept or it equals the saved draft. */
export function find(storage, id, draft, version) {
  const r = read(storage)[id]; if (!r || !r.sheet || !Array.isArray(r.sheet.blocks) || !Array.isArray(r.sheet.wires)) return null;
  const clean = (s) => { const { revision, ...x } = s || {}; return JSON.stringify(x); };
  return clean(r.sheet) === clean(draft) ? null : { at: r.at, sheet: r.sheet, newer: r.base !== version };
}
