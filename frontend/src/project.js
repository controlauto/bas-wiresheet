// The project tree: how controllers, equipment, programs, sections and sheets are shown together, who writes and reads
// each point, and suggestions to group programs by equipment. Names and references only: nothing here reaches a sheet,
// a program slot or the compiler.
import { folderName } from "./folders.js";
import { needsRecovery } from "./programRecovery.js";

export const LIMIT = 2000;
export const programRef = (instance, slot) => `program:${instance}:${slot}`;
export const sheetRef = (id) => `sheet:${id}`;
export const parseRef = (ref) => { const m = /^program:(\d+):(\d+)$/.exec(ref); return m ? { kind: "program", instance: Number(m[1]), slot: Number(m[2]) } : { kind: "sheet", id: String(ref).replace(/^sheet:/, "") }; };
export const emptyOrg = () => ({ version: 0, site: "", project: "", equipment: [], folders: [], sections: {}, dismissed: [] });

/* ---- memory ---- */
export const LEVELS = { yellow: 75, orange: 90 }; // percent of the slot; an engineer can change them
export const memoryLevel = (bytes, limit = LIMIT, at = LEVELS) => {
  if (bytes === null || bytes === undefined) return "unknown";
  const p = (bytes / limit) * 100;
  return p > 100 ? "red" : p >= at.orange ? "orange" : p >= at.yellow ? "yellow" : "green";
};

/* ---- state of a program, each fact on its own ---- */
const READ = { populated: ["ok", "Program read"], empty: ["", "Empty slot"], inconsistent: ["bad", "Inconsistent readback"], unproven: ["", "Reads empty, not verified"], unread: ["", "Not read yet"] };
/** The one verification state of a slot, as the server worked it out: {cls, text, title}. The same words everywhere. */
export const VERIFY_CLASS = { verified: "ok", empty_confirmed: "", inconsistent: "bad", communication_error: "warn", stale: "warn", external_change: "warn", unverified: "", unknown: "" };
export const verifyBadge = (v) => (!v ? null : { id: "verification", cls: VERIFY_CLASS[v.state] ?? "", text: v.label, title: `${v.reason || ""}${v.at ? ` Read ${new Date(v.at).toLocaleString("en-US")}` : ""}${v.source ? ` (${v.source})` : ""}` });
/** [{id, cls, text, title}] for a program row and the sheets of its slot. A sheet that exists proves nothing here. */
export const alarmBadge = (a) => (!a || !a.active ? [] : [{ id: "alarm", cls: "bad", text: `${a.active} alarm${a.active === 1 ? "" : "s"}`, title: a.error ? "Last reading failed" : `Active in the controller's alarm table. Read ${new Date(a.at * 1000).toLocaleString("en-US")}` }]);
export function programBadges(p, sheets = []) {
  const out = [];
  if (p.readback === "inconsistent") out.push({ id: "readback", cls: "bad", text: p.recovery && p.recovery.state === "code_lost" ? "Code lost" : "Inconsistent readback", title: `The controller reports ${p.metadata ?? "a program size"} bytes but the code reads empty. Not treated as an empty slot; the last good copy is kept.` });
  else if (p.verification && ["communication_error", "stale", "external_change"].includes(p.verification.state)) out.push(verifyBadge(p.verification));
  if (p.recovery && p.recovery.available) out.push({ id: "recovery", cls: "info", text: "Recovery available", title: "A verified copy of this program is stored" });
  if (p.readback !== "inconsistent" && p.used) out.push({ id: "on", cls: p.on ? "ok" : "warn", text: p.on ? "On" : "Off", title: `Program ${p.on ? "ON" : "OFF"} at the last read${p.read_at ? `, ${new Date(p.read_at).toLocaleString("en-US")}` : ""}` });
  if (p.commissioning) out.push({ id: "comm", cls: "comm", text: "Commissioning Pending", title: "Commissioning locks apply. Readings are not evidence of an equipment failure" });
  const slots = sheets.flatMap((s) => (s.slots || []).filter((x) => x.target === `t3000:${p.instance}:${p.slot}`));
  if (slots.some((x) => x.conflict || x.status === "uncertain")) out.push({ id: "conflict", cls: "bad", text: "Reconcile", title: "Several sheets claim this slot, or the last transfer was not verified" });
  else if (slots.some((x) => x.verified && x.verified.matches)) out.push({ id: "verified", cls: "ok", text: "Verified", title: "The controller ran exactly what was sent from a sheet at the last read" });
  return out;
}
/** The controller holds a newer program than the newest stored copy: the listing shown is the older one. */
export const copyIsOld = (p) => !!p && p.readback === "populated" && p.copy_current === false;
export const readText = (p) => (READ[p.readback] || READ.empty)[1];

/* ---- what a sheet is and in what state: every badge is a fact of its own ---- */
const SB = (id, cls, text, title) => ({ id, cls, text, title });
export function sheetBadges(s, { info = {}, program = null, dirty = false } = {}) {
  const out = [], o = info.origin, c = info.compiled, kind = info.kind || s.kind, slots = s.slots || [], now = program && program.readback === "populated" ? program.logic : null, lost = program && program.readback === "inconsistent";
  if (kind === "documentation") { out.push(SB("documentation", "", "DOCUMENTATION", "Drawn from a controller program. It cannot be sent")); if (now && info.logic === now) out.push(SB("original", "ok", "ORIGINAL", "The controller held exactly this program at the last read")); }
  if (kind === "editable_copy") out.push(SB("working", "", "WORKING COPY", "Made from a controller program. The original code is kept with it"));
  const changed = dirty || (kind === "editable_copy" && (c && o ? c.logic !== o.logic : (s.draft_version || 1) > 1));
  if (changed) out.push(SB("modified", "warn", "MODIFIED", dirty ? "Has changes that are not saved" : c ? "Its logic differs from the original program" : "Was saved after it was made; not compiled since, so it is not known whether its logic differs"));
  if (c && !dirty) out.push(SB("compiled", "ok", "COMPILED", `${c.bytes} bytes${c.equivalence === "proven" ? ", read back and equal to the sheet" : ""}`));
  if (slots.length) out.push(SB("deployed", "", "DEPLOYED", slots.map((x) => `${x.target.replace("t3000:", "Controller ").replace(":", " program ")}${x.rev != null ? `, r${x.rev}` : ""}`).join("; ")));
  if (slots.some((x) => x.verified && x.verified.matches)) out.push(SB("verified", "ok", "VERIFIED", "The controller ran exactly what was sent from this sheet at the last read"));
  const mine = kind === "documentation" ? info.logic : o && o.logic, ours = c && now && c.logic === now;
  if (now && mine && mine !== now && !ours && !slots.some((x) => x.verified && x.verified.matches)) out.push(SB("outdated", "warn", "OUTDATED", "The program on the controller is no longer the one this sheet was made from"));
  if (slots.some((x) => x.conflict || x.status === "uncertain")) out.push(SB("conflict", "bad", "CONFLICT", "Several sheets claim this slot, or the last transfer was not verified. Use Reconcile"));
  if (lost) out.push(SB("readback", "bad", "INCONSISTENT READBACK", "The slot reports a size but its code reads empty"));
  return out;
}
/** Which sheet of a slot shows what the controller holds, from evidence only: {id, why} or {id: null, why}. */
export function authoritative(sheets, index, program) {
  if (!program || program.readback !== "populated" || !program.logic) return { id: null, why: program && program.readback === "inconsistent" ? "The readback of this slot is inconsistent, so no sheet can be confirmed" : "The slot was not read, so no sheet can be confirmed" };
  const at = (s) => index.get(s.id) || {}, sent = sheets.find((s) => (s.slots || []).some((x) => x.verified && x.verified.matches)); if (sent) return { id: sent.id, why: "It was sent to this slot, and the controller still holds it" };
  const doc = sheets.filter((s) => at(s).kind === "documentation" && at(s).logic === program.logic).sort((a, b) => String(b.draft_updated_at).localeCompare(String(a.draft_updated_at)))[0]; if (doc) return { id: doc.id, why: "It was drawn from the program the controller holds" };
  const same = sheets.find((s) => at(s).compiled && at(s).compiled.logic === program.logic); if (same) return { id: same.id, why: "It compiles to the logic the controller holds" };
  return { id: null, why: "No sheet has the logic that the controller holds" };
}
/** Names used by more than one sheet: these are shown with their id. Nothing is renamed. */
export const doubleNames = (rows) => { const n = new Map(); rows.forEach((s) => { const k = String(s.name).toLowerCase(); n.set(k, (n.get(k) || 0) + 1); }); return new Set([...n].filter(([, c]) => c > 1).map(([k]) => k)); };
export const uniqueName = (name, rows, what = "Working Copy") => { const taken = new Set(rows.map((s) => String(s.name).toLowerCase())), base = String(name).replace(/(?: \(editable\)| · (?:Working Copy|Controller Original) \d+)+$/, ""); for (let n = 1; ; n++) { const t = `${base} · ${what} ${String(n).padStart(2, "0")}`; if (!taken.has(t.toLowerCase())) return t; } };

/* ---- who writes and who reads each point ---- */
/** Map "instance:POINT" -> {instance, point, writers, readers}. Programs come from stored copies of the controller's code. */
export function crossReferences(data) {
  const map = new Map();
  const at = (instance, point) => { const k = `${instance}:${point}`; if (!map.has(k)) map.set(k, { instance, point, writers: [], readers: [] }); return map.get(k); };
  (data.programs || []).forEach((p) => {
    if (!p.signals) return;
    const from = { kind: "program", instance: p.instance, slot: p.slot, name: p.description || `Program ${p.slot}`, on: p.on };
    Object.entries(p.signals.writes).forEach(([pt, lines]) => at(p.instance, pt).writers.push({ ...from, lines }));
    Object.entries(p.signals.reads).forEach(([pt, lines]) => at(p.instance, pt).readers.push({ ...from, lines }));
  });
  (data.sheets || []).forEach((s) => {
    if (s.instance === null || s.instance === undefined || s.kind === "documentation") return; // repeats its program
    const from = { kind: "sheet", id: s.id, name: s.name, slot: s.slot, instance: s.instance, draft: true };
    Object.entries(s.writes || {}).forEach(([pt, blocks]) => at(s.instance, pt).writers.push({ ...from, blocks }));
    Object.entries(s.reads || {}).forEach(([pt, blocks]) => at(s.instance, pt).readers.push({ ...from, blocks }));
    (s.exposed || []).forEach((e) => at(s.instance, e.point).writers.push({ ...from, kind: "ha", name: `Home Assistant (${s.name})`, blocks: [e.block] }));
  });
  return map;
}

/** What several writers of one point mean. Only programs on the controller count: a draft sheet does not run. */
export function writerState(ref, reviewed = []) {
  const running = ref.writers.filter((w) => w.kind === "program"), slots = new Set(running.map((w) => w.slot)), ha = ref.writers.filter((w) => w.kind === "ha");
  if (slots.size + (ha.length && running.length ? 1 : 0) > 1) {
    const ok = reviewed.includes(`writers:${ref.instance}:${ref.point}`);
    return { level: ok ? "ok" : "review", text: ok ? "Several writers, reviewed as intentional" : `Written by ${slots.size > 1 ? `${slots.size} programs` : "a program and Home Assistant"}: check which one must win` };
  }
  if (running.length === 1 && running[0].lines.length > 1) return { level: "info", text: `Written on ${running[0].lines.length} lines of one program: the last line that runs decides` };
  if (!ref.writers.length) return { level: "none", text: ref.point.startsWith("IN") ? "Input: measured by the controller" : "No program writes it: a setting, a schedule or an operator value" };
  return { level: "single", text: "One writer" };
}

/** Other programs connected to this one by points: [{ref, points: [written here and read there], from: [read here, written there]}] */
/** The equipment whose programs write or read a point, and through which slots. Drafts do not count: they do not run. */
export function relatedEquipment(org, instance, r) {
  const slots = (l, e) => [...new Set(l.filter((x) => x.kind === "program" && !x.draft && e.members.includes(programRef(instance, x.slot))).map((x) => `PRG${x.slot}`))];
  return org.equipment.map((e) => { const w = slots(r.writers, e), d = slots(r.readers, e); return { id: e.id, name: e.name, how: [w.length && `written by ${w.join(", ")}`, d.length && `read by ${d.join(", ")}`].filter(Boolean).join("; ") }; }).filter((e) => e.how);
}
export function relatedPrograms(data, refs, instance, slot) {
  const me = (data.programs || []).find((p) => p.instance === instance && p.slot === slot), by = new Map();
  if (!me || !me.signals) return [];
  const add = (w, key, pt) => { if (w.kind !== "program" || w.slot === slot) return; const k = programRef(w.instance, w.slot); if (!by.has(k)) by.set(k, { ref: k, name: w.name, slot: w.slot, to: [], from: [] }); by.get(k)[key].push(pt); };
  Object.keys(me.signals.writes).forEach((pt) => (refs.get(`${instance}:${pt}`) || { readers: [] }).readers.forEach((r) => add(r, "to", pt)));
  Object.keys(me.signals.reads).forEach((pt) => (refs.get(`${instance}:${pt}`) || { writers: [] }).writers.forEach((r) => add(r, "from", pt)));
  return [...by.values()].sort((a, b) => a.slot - b.slot);
}

/* ---- suggested equipment ---- */
const KINDS = "AHU|RTU|MAU|DOAS|ERV|HRU|FCU|VAV|CAV|UH|CUH|HX|CHWP|CWP|HWP|CH|CHLR|CHILLER|CT|BLR|BOILER|EF|TEF|GEF|PUMP|HP|CRAC|CRAH|TANK|DHW";
const TAG = new RegExp(`(?:^|[^A-Z0-9])(${KINDS})[\\s#-]*0*(\\d{1,4}[A-Z]?)(?![A-Z0-9])`, "gi");
export const equipmentTags = (text) => [...String(text || "").matchAll(TAG)].map((m) => `${m[1].toUpperCase()}-${m[2].toUpperCase()}`);

/** Short forms such as A205 for AHU-205: only when one known name on the controller has that number and those first letters. */
export const shortTags = (text, known) => [...String(text || "").toUpperCase().matchAll(/(?:^|[^A-Z0-9])([A-Z]{1,3})-?0*(\d{3,4})(?!\d)/g)].flatMap((m) => {
  const hit = [...known].filter((t) => { const [kind, no] = t.split("-"); return no === m[2] && kind !== m[1] && kind.startsWith(m[1]); }); return hit.length === 1 ? hit : [];
});

/**
 * Equipment proposed from program names, comments, point names and the points programs share. Every proposal says why;
 * nothing is stored until an engineer accepts it. names: {"instance:POINT": text}.
 */
export function suggestEquipment(data, names = {}, { minimum = 3 } = {}) {
  const out = [], shared = [];
  const of = new Map();
  const programs = (data.programs || []).filter((p) => p.signals);
  const why = new Map();
  const known = new Map(); // full names seen on each controller
  programs.forEach((p) => { const k = known.get(p.instance) || new Set(); known.set(p.instance, k); [p.description, p.label, ...p.signals.comments.map((c) => c[1])].forEach((t) => equipmentTags(t).forEach((x) => k.add(x))); });
  programs.forEach((p) => {
    const score = new Map(), because = new Map();
    const add = (list, n, text) => new Set(list).forEach((t) => { score.set(t, (score.get(t) || 0) + n); if (!because.has(t)) because.set(t, text); });
    const tags = (t) => [...equipmentTags(t), ...shortTags(t, known.get(p.instance))], comments = p.signals.comments, title = [p.description, p.label, comments[0] && comments[0][1]].flatMap(tags);
    add(tags(p.description), 6, "program name"); add(tags(p.label), 4, "program label");
    comments.forEach(([line, text], i) => add(tags(text), i ? 2 : 4, `comment on line ${line}`));
    if (!title.length && score.size > 1) { of.set(p, null); why.set(p, `names ${[...score.keys()].slice(0, 3).join(" and ")}`); return; } // parts for several units, none of them in its title
    Object.keys(p.signals.writes).forEach((pt) => add(equipmentTags(names[`${p.instance}:${pt}`]), 2, `name of ${pt}, which it writes`));
    Object.keys(p.signals.reads).forEach((pt) => add(equipmentTags(names[`${p.instance}:${pt}`]), 1, `name of ${pt}, which it reads`));
    const best = [...score].sort((a, b) => b[1] - a[1]);
    if (best.length && best[0][1] >= minimum && (best.length < 2 || best[0][1] >= best[1][1] * 2)) { of.set(p, best[0][0]); why.set(p, because.get(best[0][0])); }
    else if (best.length > 1 && best[1][1] >= minimum - 1) { of.set(p, null); why.set(p, `names ${best.slice(0, 3).map((b) => b[0]).join(" and ")}`); }
  });
  // a program without a name of its own goes where its results are used
  const refs = crossReferences(data);
  programs.filter((p) => !of.has(p)).forEach((p) => {
    const users = new Map();
    Object.keys(p.signals.writes).forEach((pt) => (refs.get(`${p.instance}:${pt}`) || { readers: [] }).readers.forEach((r) => { const q = programs.find((x) => x.instance === r.instance && x.slot === r.slot && x !== p), e = q && r.kind === "program" && of.get(q); if (e) users.set(e, [...(users.get(e) || []), pt]); }));
    const feeds = new Set(); // equipment whose results it reads
    Object.keys(p.signals.reads).forEach((pt) => (refs.get(`${p.instance}:${pt}`) || { writers: [] }).writers.forEach((r) => { const q = programs.find((x) => x.instance === r.instance && x.slot === r.slot && x !== p), e = q && r.kind === "program" && of.get(q); if (e) feeds.add(e); }));
    const all = new Set([...users.keys(), ...feeds]);
    if (all.size > 1) { of.set(p, null); why.set(p, `connected to ${[...all].join(" and ")}`); return; }
    if (users.size === 1) { const [e, pts] = [...users][0]; of.set(p, e); why.set(p, `only ${e} uses ${[...new Set(pts)].slice(0, 3).join(", ")}, which it writes`); }
  });
  const groups = new Map();
  programs.forEach((p) => {
    const e = of.get(p), item = { ref: programRef(p.instance, p.slot), slot: p.slot, name: p.description || `Program ${p.slot}`, why: why.get(p) || "no equipment name found" };
    if (e === undefined) return;
    if (e === null) { shared.push({ ...item, instance: p.instance }); return; }
    const k = `${p.instance}|${e}`; if (!groups.has(k)) groups.set(k, { name: e, instance: p.instance, members: [] }); groups.get(k).members.push(item);
  });
  groups.forEach((g) => out.push(g));
  const byInst = new Map(); shared.forEach((s) => byInst.set(s.instance, [...(byInst.get(s.instance) || []), s]));
  byInst.forEach((members, instance) => out.push({ name: "Shared programs", instance, shared: true, members }));
  return out.sort((a, b) => a.instance - b.instance || !!a.shared - !!b.shared || a.name.localeCompare(b.name, "en", { numeric: true }));
}
export const newItemId = (org, prefix = "e") => { const taken = new Set([...org.equipment, ...org.folders].map((x) => x.id)); let n = 1; while (taken.has(`${prefix}${n}`)) n++; return `${prefix}${n}`; };
/** Accepts proposals: programs already placed by an engineer stay where they are. */
export function acceptSuggestions(org, list) {
  const out = { ...org, equipment: org.equipment.map((e) => ({ ...e, members: [...e.members] })) };
  list.forEach((g) => {
    const placed = new Set(out.equipment.flatMap((e) => e.members)), members = g.members.map((m) => m.ref).filter((r) => !placed.has(r));
    if (!members.length) return;
    const same = out.equipment.find((e) => e.instance === g.instance && e.name.toLowerCase() === g.name.toLowerCase());
    if (same) same.members.push(...members); else out.equipment.push({ id: newItemId(out), name: g.name, instance: g.instance, members, shared: !!g.shared, commissioning: "" });
  });
  return out;
}

/* ---- the tree ---- */
export const RESOURCES = [["IN", "Physical Inputs"], ["OUT", "Physical Outputs"], ["VAR", "Variables"], ["PID", "PID Loops"], ["SCH", "Weekly Schedules"], ["CAL", "Annual Schedules"], ["ALM", "Alarms"], ["MON", "Trend Logs"],
  ["PORT", "Communication Ports"], ["PRG", "Program Slots"], ["HIS", "Program History"], ["BAK", "Backups"], ["DIA", "Diagnostics"]];

/** Sections of a program that is not open: from the comments of its stored copy. */
export const programSections = (p) => ((p.signals && p.signals.comments) || []).filter((c, i, l) => !i || c[0] !== l[i - 1][0]).map(([line, text]) => ({ key: `line${line}`, line, name: folderName(text), text }));

/**
 * nodes: {key, type, label, note, badges, children, go, ref}. outlines: {sheetId: {sections: [{key, name, line, blocks: [{id, title, type}]}], loose: [...]}} for open sheets.
 */
export function buildTree({ data: raw, sheets, org, outlines = {}, dirty = new Set() }) {
  const data = { read_state: {}, ...raw };
  const programs = new Map((data.programs || []).map((p) => [programRef(p.instance, p.slot), p])), index = new Map((data.sheets || []).map((s) => [s.id, s]));
  const twice = doubleNames(sheets), shown = (s) => (twice.has(String(s.name).toLowerCase()) ? `${s.name} [${s.id}]` : s.name), badges = (s) => sheetBadges(s, { info: index.get(s.id), program: programs.get(programRef(s.instance, s.program)), dirty: dirty.has(s.id) });
  const rows = sheets.map((s) => ({ ...s, kind: (index.get(s.id) || {}).kind || (s.mode === "t3000" ? "program" : "monitoring"), blocks: (index.get(s.id) || {}).blocks }));
  const inSlot = (i, n) => rows.filter((s) => s.instance === i && s.program === n), equipped = new Map();
  org.equipment.forEach((e) => e.members.forEach((r) => equipped.set(r, [...(equipped.get(r) || []), e])));
  const blockNode = (sheet, b, at) => ({ key: `${at}/b:${b.id}`, type: "block", icon: b.type, label: b.title, go: { tab: "sheet", id: sheet, block: b.id }, search: b.id });
  const sectionNodes = (sid, at) => {
    const o = outlines[sid]; if (!o) return [];
    return [...o.sections.map((x) => ({ key: `${at}/s:${x.key}`, type: "section", label: (org.sections[sid] || {})[x.key] || x.name, note: `${x.blocks.length}`, title: x.text, go: { tab: "sheet", id: sid, section: x.key }, rename: x.own ? null : { kind: "section", sheet: sid, key: x.key }, children: x.blocks.map((b) => blockNode(sid, b, `${at}/s:${x.key}`)) })),
      ...o.loose.map((b) => blockNode(sid, b, at))];
  };
  const KIND = { documentation: "From controller", editable_copy: "Editable copy", seed: "Seed sheet", program: "Draft program", monitoring: "Monitoring" };
  const sheetNode = (s, at) => ({ key: `${at}/w:${s.id}`, type: "sheet", kind: s.kind, label: shown(s), sheetName: s.name, note: KIND[s.kind], ref: sheetRef(s.id), dirty: dirty.has(s.id), search: s.id, go: { tab: "sheet", id: s.id }, badges: badges(s).filter((b) => b.cls), title: badges(s).map((b) => b.text).join(" · "), children: sectionNodes(s.id, `${at}/w:${s.id}`) });
  const programNode = (p, at, extra = {}) => {
    const mine = inSlot(p.instance, p.slot), doc = mine.find((s) => s.kind === "documentation") || mine[0], ref = programRef(p.instance, p.slot), key = `${at}/${ref}`, rest = mine.filter((s) => s !== doc);
    const open = doc && outlines[doc.id];
    return { key, type: "program", label: `PRG${p.slot} – ${p.description || (doc ? doc.name : p.used ? "no name" : "unnamed program")}`, slot: p.slot, recovery: p.recovery || null, bytes: p.used, limit: p.limit || LIMIT, ref, dirty: mine.some((s) => dirty.has(s.id)), badges: programBadges(p, mine), title: `Controller ${p.instance} · Program ${p.slot}${doc ? ` · ${KIND[doc.kind]}: ${doc.name}` : ""}`,
      go: doc ? { tab: "sheet", id: doc.id } : { tab: "program", instance: p.instance, slot: p.slot }, search: `prg${p.slot} ${p.instance} ${doc ? `${doc.id} ${doc.name}` : ""}`, points: p.signals ? [...new Set([...Object.keys(p.signals.writes), ...Object.keys(p.signals.reads)])] : [],
      children: [...(open ? sectionNodes(doc.id, key) : programSections(p).map((x) => ({ key: `${key}/s:${x.key}`, type: "section", label: x.name, title: x.text, note: `line ${x.line}`, go: doc ? { tab: "sheet", id: doc.id, line: x.line } : { tab: "program", instance: p.instance, slot: p.slot, line: x.line } }))), ...rest.map((s) => sheetNode(s, key))], ...extra };
  };
  const used = (p) => p.used || p.readback === "inconsistent" || inSlot(p.instance, p.slot).length > 0;
  const missing = (ref) => { const r = parseRef(ref); return r.kind === "program" ? { instance: r.instance, slot: r.slot, description: "", used: null, readback: "unread" } : null; };
  const all = (i) => { const known = (data.programs || []).filter((p) => p.instance === i && used(p)), have = new Set(known.map((p) => p.slot)); // sheets of slots that were never read
    return [...known, ...[...new Set(rows.filter((s) => s.instance === i && s.program && !have.has(s.program)).map((s) => s.program))].map((n) => programs.get(programRef(i, n)) || missing(programRef(i, n)))].sort((a, b) => a.slot - b.slot); };
  const controllerNode = (c) => {
    const at = `c:${c.instance}`, list = all(c.instance), eq = org.equipment.filter((e) => e.instance === c.instance);
    const state = c.online === "online" || c.online === "offline" || c.online === "disabled" ? c.online : { current: "online", unknown: (data.read_state[c.instance] || {}).error ? "offline" : "unknown" }[(data.read_state[c.instance] || {}).state] || "unknown";
    const can = c.caps && c.caps.full ? "Editable" : c.caps && (c.caps.write_slots || []).length ? "Limited writes" : "Read-only";
    const pending = list.some((p) => p.commissioning) || eq.some((e) => e.commissioning === "pending"), bad = list.filter((p) => p.readback === "inconsistent").length;
    const member = (r, e) => { const x = parseRef(r), several = (equipped.get(r) || []).length > 1; if (x.kind === "sheet") { const s = rows.find((q) => q.id === x.id); return s ? { ...sheetNode(s, `${at}/e:${e.id}`), member: { equipment: e.id, ref: r } } : null; }
      const p = programs.get(r) || list.find((q) => programRef(q.instance, q.slot) === r) || missing(r); return programNode(p, `${at}/e:${e.id}`, { member: { equipment: e.id, ref: r }, ...(several ? { shared: (equipped.get(r) || []).filter((o) => o !== e).map((o) => o.name) } : {}) }); };
    const free = list.filter((p) => !equipped.has(programRef(p.instance, p.slot)));
    return { key: at, type: "controller", label: c.name || `Controller ${c.instance}`, note: `${c.model || "Model not set"} · ${c.instance}`, state, instance: c.instance, simulated: !!c.simulated, go: { tab: "controller", instance: c.instance, section: "OVR" }, search: `${c.instance} ${c.model || ""}`,
      badges: [...alarmBadge((data.alarms || {})[c.instance]), { id: "access", cls: can === "Read-only" ? "" : "edit", text: can, title: can === "Read-only" ? "Programs and points of this controller are not written from here" : "Writes are allowed by the configuration. Safety and commissioning locks always apply" }, ...(bad ? [{ id: "readback", cls: "bad", text: `${bad} inconsistent`, title: "Programs whose size and code do not agree" }] : []), ...(pending ? [{ id: "comm", cls: "comm", text: "Commissioning", title: "Has equipment with Commissioning Pending" }] : [])],
      children: [...[...eq].sort((a, b) => !!a.shared - !!b.shared).map((e) => ({ key: `${at}/e:${e.id}`, type: e.shared ? "shared" : "equipment", label: e.name, equipment: e.id, rename: { kind: "equipment", id: e.id }, drop: e.id, instance: c.instance, note: `${e.members.length}`, go: { tab: "equipment", id: e.id }, badges: e.commissioning === "pending" ? [{ id: "comm", cls: "comm", text: "Commissioning Pending", title: "Marked by an engineer" }] : [], children: e.members.map((r) => member(r, e)).filter(Boolean) })),
        ...(eq.length ? (free.length ? [{ key: `${at}/free`, type: "group", label: "Not assigned", note: `${free.length}`, children: free.map((p) => programNode(p, `${at}/free`)) }] : []) : free.map((p) => programNode(p, at))),
        ...RESOURCES.map(([id, label]) => ({ key: `${at}/r:${id}`, type: "resource", icon: id, label, go: { tab: "controller", instance: c.instance, section: id } }))] };
  };
  const known = new Set((data.controllers || []).map((c) => c.instance));
  const ghosts = [...new Set([...rows.filter((s) => s.mode === "t3000" && s.instance !== null && s.instance !== undefined).map((s) => s.instance), ...(data.programs || []).map((p) => p.instance)])].filter((i) => !known.has(i)).map((i) => ({ instance: i, name: `Controller ${i}`, model: null, online: "unknown", caps: {} }));
  const list = [...(data.controllers || []), ...ghosts], folder = (f) => ({ key: `f:${f.id}`, type: "folder", label: f.name, rename: { kind: "folder", id: f.id }, folder: f.id, drop: { folder: f.id }, children: f.items.map((r) => { const x = parseRef(r); if (x.kind === "sheet") { const s = rows.find((q) => q.id === x.id); return s && { ...sheetNode(s, `f:${f.id}`), member: { folder: f.id, ref: r } }; } return { ...programNode(programs.get(r) || missing(r), `f:${f.id}`), member: { folder: f.id, ref: r } }; }).filter(Boolean) });
  const plain = rows.filter((s) => s.mode !== "t3000"), lost = rows.filter((s) => s.mode === "t3000" && (s.instance === null || s.instance === undefined));
  return [{ key: "site", type: "site", label: org.site || data.site || "Site", rename: { kind: "site" }, children: list.filter((c) => !c.simulated).map(controllerNode) },
    ...(list.some((c) => c.simulated) ? [{ key: "virtual", type: "group", label: "Virtual Controllers", children: list.filter((c) => c.simulated).map(controllerNode) }] : []),
    ...(lost.length ? [{ key: "loose", type: "group", label: "Programs without controller", children: lost.map((s) => sheetNode(s, "loose")) }] : []),
    { key: "moni", type: "group", label: "Monitoring Sheets", note: `${plain.length}`, children: plain.map((s) => sheetNode(s, "moni")) },
    ...org.folders.map(folder),
    { key: "tpl", type: "group", label: "Templates and Libraries", children: [{ key: "tpl/t", type: "template", label: "Program templates", go: { tab: "templates" } }, { key: "tpl/f", type: "template", label: "My function blocks", go: { tab: "functions" } }] }];
}

/** Every node with its path, in display order. */
export function flatten(nodes, path = [], out = []) { nodes.forEach((n) => { const p = [...path, n]; out.push({ node: n, path: p }); flatten(n.children || [], p, out); }); return out; }

/** Nodes that match the text or the filters, with their parents: {tree, open: keys to expand, hits}. A point name finds the programs that use it. */
export function filterTree(nodes, query, { state = "" } = {}) {
  const words = String(query || "").toLowerCase().split(/\s+/).filter(Boolean), open = new Set(); let hits = 0;
  const point = words.length === 1 && /^(in|out|var)\d+$/.test(words[0]) ? words[0].toUpperCase() : null;
  const ok = (n) => (!words.length || (point && n.points && n.points.includes(point)) || words.every((w) => `${n.label} ${n.note || ""} ${n.search || ""}`.toLowerCase().includes(w)))
    && (!state || (state === "changed" ? n.dirty : state === "problems" ? (n.badges || []).some((b) => b.cls === "bad") : state === "recovery" ? needsRecovery(n.recovery) : state === "on" ? (n.badges || []).some((b) => b.id === "on" && b.cls === "ok") : state === "commissioning" ? (n.badges || []).some((b) => b.id === "comm") : true));
  const go = (n) => { const kids = (n.children || []).map(go).filter(Boolean), me = ok(n) && (!state || n.type !== "group"); if (me) hits++; if (kids.length) open.add(n.key); return me || kids.length ? { ...n, children: me && !kids.length ? n.children : kids, hit: me && !!(words.length || state) } : null; };
  if (!words.length && !state) return { tree: nodes, open, hits: 0 };
  return { tree: nodes.map(go).filter(Boolean), open, hits };
}

/** The way from the site to a place, for the breadcrumbs. */
export function pathTo(nodes, match) { const hit = flatten(nodes).find((x) => match(x.node)); return hit ? hit.path : []; }
