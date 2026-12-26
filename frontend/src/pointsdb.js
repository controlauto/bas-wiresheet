// The I/O and variable database: one row per controller point, built from the stored programs, Home Assistant and the
// controller tables read so far; and the read-only comparison with a point list or I/O schedule in CSV.
import { parseRef, writerState } from "./project.js";

export function pointRows({ data, refs, names, org }) {
  const keys = new Set([...refs.keys(), ...Object.keys(names)]), equip = new Map(), ctl = new Map((data.controllers || []).map((c) => [c.instance, c])), prog = new Map((data.programs || []).map((p) => [`${p.instance}:${p.slot}`, p]));
  org.equipment.forEach((e) => { if (!e.shared) e.members.forEach((r) => { const x = parseRef(r); if (x.kind === "program") { const k = `${x.instance}:${x.slot}`; equip.set(k, [...(equip.get(k) || []), e]); } }); });
  return [...keys].map((key) => {
    const [i, point] = key.split(":"), instance = Number(i), m = /^(IN|OUT|VAR)(\d+)$/.exec(point); if (!m) return null;
    const n = names[key] || {}, r = refs.get(key) || { instance, point, writers: [], readers: [] }, uses = [...r.writers, ...r.readers].filter((x) => x.kind === "program"), eq = [...new Set(uses.flatMap((x) => equip.get(`${instance}:${x.slot}`) || []))];
    const slots = (l) => [...new Set(l.filter((x) => x.kind === "program").map((x) => x.slot))].sort((a, b) => a - b), c = ctl.get(instance) || {}, out = writerState(r, org.dismissed);
    const pending = eq.some((e) => e.commissioning === "pending") || uses.some((x) => (prog.get(`${instance}:${x.slot}`) || {}).commissioning) || /commissioning/i.test(n.reason || "");
    return { key, instance, controller: c.name || `Controller ${instance}`, model: c.model || "", point, kind: m[1], index: Number(m[2]), name: n.name || "", description: n.description || "", label: n.label || "", unit: n.unit || "", range: n.range || "", type: n.kind || (n.port && /digital/.test(n.port) ? "digital" : n.port && /analog/.test(n.port) ? "analog" : ""), port: n.port || "", calibration: n.calibration ?? null, entity: n.entity || "",
      equipment: eq.map((e) => e.name).join(", "), writers: slots(r.writers), readers: slots(r.readers), ref: r, owner: out.level === "review" ? "Several writers" : r.writers.some((x) => x.kind === "ha") ? "Home Assistant" : slots(r.writers).length ? `PRG${slots(r.writers).join(", ")}` : m[1] === "IN" ? "Controller input" : uses.length ? "Setting or operator" : "", state: out,
      safety: n.protection === "locked" ? "Locked" : n.protection === "sandbox" ? "Test sandbox" : n.protection ? "Normal" : "", reason: n.reason || "", commissioning: pending ? "Pending" : "" };
  }).filter(Boolean).sort((a, b) => a.instance - b.instance || a.kind.localeCompare(b.kind) || a.index - b.index);
}
export function filterPoints(rows, { q = "", instance = null, kind = "", equipment = "", show = "" } = {}) {
  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  return rows.filter((r) => (instance === null || r.instance === instance) && (!kind || r.kind === kind) && (!equipment || r.equipment.split(", ").includes(equipment))
    && (!show || (show === "several" ? r.state.level === "review" : show === "unused" ? !r.writers.length && !r.readers.length : show === "nolabel" ? !r.label && r.writers.length + r.readers.length > 0 : show === "locked" ? r.safety === "Locked" : show === "pending" ? !!r.commissioning : show === "nowriter" ? r.kind !== "IN" && !r.writers.length && r.readers.length > 0 : true))
    && words.every((w) => (/^(in|out|var)\d+$/.test(w) ? r.point.toLowerCase() === w : /^prg\d+$/.test(w) ? [...r.writers, ...r.readers].includes(Number(w.slice(3))) : `${r.point} ${r.name} ${r.description} ${r.label} ${r.controller} ${r.instance} ${r.equipment} ${r.entity}`.toLowerCase().includes(w))));
}

/* ---- CSV ---- */
export function parseCsv(text) {
  const src = String(text).replace(/^\uFEFF/, ""), first = src.split(/\r?\n/, 1)[0], sep = [",", ";", "\t"].sort((a, b) => first.split(b).length - first.split(a).length)[0], rows = [];
  let row = [], cell = "", quoted = false;
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (quoted) { if (c === '"') { if (src[i + 1] === '"') { cell += '"'; i++; } else quoted = false; } else cell += c; } else if (c === '"' && !cell) quoted = true; else if (c === sep) { row.push(cell); cell = ""; } else if (c === "\n" || c === "\r") { if (c === "\r" && src[i + 1] === "\n") i++; row.push(cell); rows.push(row); row = []; cell = ""; } else cell += c;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  return rows.map((r) => r.map((x) => x.trim())).filter((r) => r.some(Boolean));
}
const WORDS = { address: /^(point|address|addr|terminal|tag|io|i\/o|plc address|connection point|symbolic address|object|port)$/i, controller: /(controller|instance|device|panel|bacnet)/i, name: /^(name|label|point name|signal|function text|text)$/i, description: /(description|desc|comment|function)/i, unit: /^(unit|units|eng\.? units?)$/i, type: /^(type|kind|signal type|data type|channel type)$/i };
/** Which column holds what; the operator can correct it. */
export function guessColumns(head) { const out = {}; Object.entries(WORDS).forEach(([k, rx]) => { const i = head.findIndex((h, n) => rx.test(h.trim()) && !Object.values(out).includes(n)); if (i >= 0) out[k] = i; }); return out; }
/** "IN-07", "AI 7", "DO3", "UI7" -> IN7, IN7, OUT3, IN7; null when it is not a point. */
export function pointAddress(text) { const m = /^(IN|INPUT|AI|DI|BI|UI|OUT|OUTPUT|AO|DO|BO|VAR|AV|BV)[\s_.:#-]*0*(\d{1,3})$/i.exec(String(text || "").trim()); if (!m) return null; const k = m[1].toUpperCase(); return `${/^(IN|INPUT|AI|DI|BI|UI)$/.test(k) ? "IN" : /^(VAR|AV|BV)$/.test(k) ? "VAR" : "OUT"}${Number(m[2])}`; }
const plain = (x) => String(x || "").toUpperCase().replace(/[^A-Z0-9]+/g, "");
/** Compares by address. Nothing is changed on either side. */
export function comparePoints(csv, columns, rows, instance = null) {
  const seen = new Set(), out = [], by = new Map(rows.map((r) => [r.key, r]));
  csv.forEach((c, i) => {
    const get = (k) => (columns[k] === undefined ? "" : c[columns[k]] || ""), point = pointAddress(get("address")), num = Number((/\d{2,7}/.exec(get("controller")) || [])[0]), inst = rows.some((r) => r.instance === num) ? num : instance;
    const line = { line: i + 2, address: get("address"), name: get("name"), description: get("description"), unit: get("unit") };
    if (!point) { out.push({ ...line, state: "skipped", text: "The address is not an input, output or variable" }); return; }
    if (inst === null) { out.push({ ...line, point, state: "skipped", text: "Choose a controller for this list" }); return; }
    const key = `${inst}:${point}`, r = by.get(key); if (seen.has(key)) { out.push({ ...line, key, point, instance: inst, state: "duplicate", text: "The list has this address more than once" }); return; } seen.add(key);
    if (!r) { out.push({ ...line, key, point, instance: inst, state: "missing", text: "In the list, not known on the controller" }); return; }
    const diff = []; const mine = [r.name, r.description, r.label].filter(Boolean), theirs = [line.name, line.description].filter(Boolean);
    if (theirs.length && mine.length && !theirs.some((t) => mine.some((m) => plain(t) === plain(m)))) diff.push(`name: "${theirs[0]}" in the list, "${mine[0]}" on the controller`);
    if (theirs.length && !mine.length) diff.push(`no name read from the controller; "${theirs[0]}" in the list`);
    if (line.unit && r.unit && plain(line.unit) !== plain(r.unit)) diff.push(`units: ${line.unit} in the list, ${r.unit} on the controller`);
    out.push({ ...line, key, point, instance: inst, state: diff.length ? "different" : "same", text: diff.join("; ") });
  });
  const covered = new Set(out.map((r) => r.instance).filter((x) => x !== undefined));
  rows.filter((r) => covered.has(r.instance) && !seen.has(r.key) && (r.writers.length || r.readers.length) && r.kind !== "VAR").forEach((r) => out.push({ key: r.key, point: r.point, instance: r.instance, name: r.name, state: "extra", text: "Used by a program, not in the list" }));
  return out;
}
export const toCsv = (head, rows) => [head, ...rows].map((r) => r.map((x) => { let t = String(x ?? ""); if (/^[=+\-@\t]/.test(t) && !/^-?\d+(\.\d+)?$/.test(t)) t = `'${t}`; return /[",\n]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t; }).join(",")).join("\r\n");
