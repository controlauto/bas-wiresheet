// The workspace: open tabs, back and forward, pinned items, recent places, bookmarks and panel sizes. Kept in this
// browser; a workspace that cannot be read opens empty instead of failing.
export const KEY = "bas_wiresheet.workspace";
export const PANELS = { tree: true, treeWidth: 280, right: true, rightWidth: 330, rightTab: "properties", bottom: false, bottomHeight: 240, bottomTab: "problems", focus: false, split: false, splitWidth: 420, memYellow: 75, memOrange: 90 };
export const blank = () => ({ tabs: [], active: null, expanded: ["site"], pinned: [], recent: [], bookmarks: [], panels: { ...PANELS }, places: {}, watch: {} });
export const tabKey = (t) => (t.tab === "sheet" ? `sheet:${t.id}` : t.tab === "equipment" ? `equipment:${t.id}` : t.tab === "program" ? `program:${t.instance}:${t.slot}` : t.tab === "controller" ? `controller:${t.instance}` : t.tab);

const texts = (v, max) => (Array.isArray(v) ? v.filter((x) => typeof x === "string").slice(0, max) : []);
export function load(storage) {
  try {
    const v = JSON.parse(storage.getItem(KEY) || "null"), out = blank(); if (!v || typeof v !== "object") return out;
    out.tabs = (Array.isArray(v.tabs) ? v.tabs : []).filter((t) => t && typeof t.tab === "string").slice(0, 20).map((t) => ({ ...t, key: tabKey(t) }));
    out.active = out.tabs.some((t) => t.key === v.active) ? v.active : out.tabs.length ? out.tabs[0].key : null;
    out.expanded = texts(v.expanded, 500); out.pinned = texts(v.pinned, 60);
    ["recent", "bookmarks"].forEach((k) => { out[k] = (Array.isArray(v[k]) ? v[k] : []).filter((x) => x && x.go && typeof x.label === "string").slice(0, 40); });
    Object.keys(PANELS).forEach((k) => { if (v.panels && typeof v.panels[k] === typeof PANELS[k]) out.panels[k] = v.panels[k]; });
    out.panels.focus = false; // never start with everything hidden
    ["places", "watch"].forEach((k) => { if (v[k] && typeof v[k] === "object" && !Array.isArray(v[k])) out[k] = Object.fromEntries(Object.entries(v[k]).slice(-40)); });
    return out;
  } catch { return blank(); }
}
export const save = (storage, w) => { try { storage.setItem(KEY, JSON.stringify(w)); } catch { /* private browsing */ } };

export function openTab(w, target, label) {
  const { tab, id, instance, slot, section } = target, key = tabKey(target), old = w.tabs.find((t) => t.key === key);
  const t = { ...(old || {}), tab, key, ...(id !== undefined ? { id } : {}), ...(instance !== undefined ? { instance } : {}), ...(slot !== undefined ? { slot } : {}), ...(tab === "controller" && section ? { section } : {}), label: label || (old && old.label) || id || tab };
  const at = w.tabs.findIndex((x) => x.key === w.active), tabs = old ? w.tabs.map((x) => (x.key === key ? t : x)) : [...w.tabs.slice(0, at + 1), t, ...w.tabs.slice(at + 1)];
  return { ...w, tabs, active: key };
}
export function closeTab(w, key) {
  const i = w.tabs.findIndex((t) => t.key === key); if (i < 0) return w;
  const tabs = w.tabs.filter((t) => t.key !== key);
  return { ...w, tabs, active: w.active === key ? (tabs[i] || tabs[i - 1] || { key: null }).key : w.active };
}
export const remember = (w, item) => ({ ...w, recent: [item, ...w.recent.filter((r) => r.label !== item.label)].slice(0, 15) });
export const toggleIn = (list, x) => (list.includes(x) ? list.filter((y) => y !== x) : [...list, x]);

/* back and forward over places: {go, label}. The same place twice in a row is one step. */
export const history = () => ({ past: [], future: [] });
const same = (a, b) => a && b && JSON.stringify({ ...a.go, vp: 0 }) === JSON.stringify({ ...b.go, vp: 0 });
export const leave = (h, place) => (!place || same(h.past[h.past.length - 1], place) ? { past: h.past, future: [] } : { past: [...h.past.slice(-49), place], future: [] });
export function back(h, here) { const to = h.past[h.past.length - 1]; return to ? { h: { past: h.past.slice(0, -1), future: here ? [here, ...h.future] : h.future }, to } : { h, to: null }; }
export function forward(h, here) { const to = h.future[0]; return to ? { h: { past: here ? [...h.past, here] : h.past, future: h.future.slice(1) }, to } : { h, to: null }; }
