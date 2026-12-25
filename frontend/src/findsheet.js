// Find Sheet: search by name, BACnet instance and program number, filter by state. A sheet can be in several states
// at once (an edited draft that is also running on its slot), so the filters are not exclusive: a sheet matches when it
// has any of the selected states.

export const FILTERS = ["Draft", "Running", "Stopped", "Conflict"];

export function sheetStates(row) {
  const slots = row.slots || [];
  const states = new Set();
  if (row.draft_dirty || row.latest_revision === null || row.latest_revision === undefined) states.add("Draft");
  if (slots.some((s) => s.status === "running")) states.add("Running");
  if (slots.some((s) => s.status === "stopped" || s.status === "loaded")) states.add("Stopped");
  if (slots.some((s) => s.conflict || s.status === "uncertain")) states.add("Conflict");
  return states;
}

function tokenMatches(row, token) {
  const name = `${row.name || ""} ${row.id || ""}`.toLowerCase();
  if (name.includes(token)) return true;
  const inst = row.instance === null || row.instance === undefined ? "" : String(row.instance);
  const prog = row.program === null || row.program === undefined ? "" : String(row.program);
  const pair = /^(\d+)[:/.](\d+)$/.exec(token);           // 900412:15
  if (pair) return inst === pair[1] && prog === pair[2];
  const p = /^(?:p|prg|program)(\d+)$/.exec(token);       // P15, prg15, program15
  if (p) return prog === p[1];
  if (/^\d+$/.test(token)) return inst === token || inst.startsWith(token) || prog === token;
  return (row.slots || []).some((s) => (s.target || "").toLowerCase().includes(token));
}

export function findSheets(rows, query = "", filters = []) {
  const tokens = String(query).toLowerCase().replace(/\bprogram\s+(\d+)/g, "program$1").split(/\s+/).filter(Boolean);
  const want = new Set(filters);
  return rows.filter((r) => {
    if (!tokens.every((t) => tokenMatches(r, t))) return false;
    if (!want.size) return true;
    const st = sheetStates(r);
    return [...want].some((f) => st.has(f));
  });
}

// What the operator sees per slot: the state Wire Sheet recorded, and the last state read from the controller
export function slotSummary(s, now = Date.now()) {
  const recorded = { running: "Running", stopped: "Stopped", loaded: "Loaded, stopped", uncertain: "Not verified: reconcile" }[s.status] || s.status;
  const v = s.verified;
  let verified = "Not read yet";
  if (v) {
    const age = v.at ? Math.max(0, Math.round((now - Date.parse(v.at)) / 60000)) : null;
    const when = age === null ? "" : age < 1 ? " · just now" : ` · ${age} min ago`;
    verified = v.inconsistent ? `Inconsistent readback: size recorded, code empty${when}` : v.unknown ? `Unknown: last read or write failed${when}` : v.empty ? `Empty slot${when}` : !v.matches ? `Other program in the slot${when}` : `${v.on ? "Running" : "Stopped"}${when}`;
  }
  return { recorded: `${s.rev == null ? "No revision" : `r${s.rev}`} · ${recorded}`, verified,
    mismatch: s.status === "uncertain" || !!(v && (v.unknown || v.inconsistent || !v.matches || v.on !== (s.status === "running"))) };
}
