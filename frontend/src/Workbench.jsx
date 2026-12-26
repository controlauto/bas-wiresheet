// The workbench around the editor: project tree on the left, tabs, breadcrumbs, back and forward. It decides what is
// shown; it never changes a sheet, a program slot or the order in which anything runs.
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Tree } from "./Tree.jsx";
import * as W from "./workspace.js";
import { LEVELS, buildTree, crossReferences, emptyOrg, flatten, newItemId, pathTo, programRef, uniqueName } from "./project.js";
import { needsRecovery } from "./programRecovery.js";
import { cleaned, merged, pointText, shortText } from "./names.js";
import { SheetsDialog } from "./Compare.jsx";
import { ContextMenu } from "./Canvas.jsx";
import { ControllerPage, EquipmentPage, ProgramPage, ProgramHistory, Diagnostics, SuggestDialog } from "./ProjectViews.jsx";
import { PointsDatabase } from "./Points.jsx";
import { RecoverWizard, RecoveryCenter, VersionsDialog } from "./Recovery.jsx";
import { FunctionLibrary } from "./Functions.jsx";

const TITLES = { points: "I/O and Variables", explorer: "T3000 Explorer", history: "Change History", simulator: "Simulator", approvals: "MCP Approvals", templates: "Templates", functions: "My Function Blocks", recovery: "Program Recovery Center" };
const NAMES = "bas_wiresheet.names"; // point names read from controllers, kept in this browser
const SECTION_TAB = { CAL: "SCH" };

export function Workbench({ hass, boot, Editor, Explorer, History, Simulator, Approvals, Modal, TemplateDialog, NewDialog, blankSheet, setTheme, warning }) {
  const editor = boot.role === "editor", hassRef = useRef(hass); hassRef.current = hass;
  const ws = useCallback((m) => hassRef.current.callWS(m), []);
  const [kept, setW] = useState(() => { try { return W.load(window.localStorage); } catch { return W.blank(); } });
  // on a phone the panes at both sides start closed and lie over the sheet; what is stored for a wide screen stays
  const [narrow, setNarrow] = useState(() => window.innerWidth < 760), [slim, setSlim] = useState({ tree: false, right: false });
  useEffect(() => { const f = () => setNarrow(window.innerWidth < 760); window.addEventListener("resize", f); return () => window.removeEventListener("resize", f); }, []);
  const w = useMemo(() => (narrow ? { ...kept, panels: { ...kept.panels, ...slim } } : kept), [kept, slim, narrow]);
  const [data, setData] = useState(null), [sheets, setSheets] = useState([]), [org, setOrg] = useState(emptyOrg()), [err, setErr] = useState(null);
  const [outlines, setOutlines] = useState({}), [dirty, setDirty] = useState(() => new Set()), [names, setNames] = useState(() => { try { return cleaned(JSON.parse(window.localStorage.getItem(NAMES) || "{}")); } catch { return {}; } });
  const [where, setWhere] = useState(null), [target, setTarget] = useState(null), [hist, setHist] = useState(W.history), [reveal, setReveal] = useState(null);
  const [toast, setToast] = useState(null), [dialog, setDialog] = useState(null), [quick, setQuick] = useState(false), [menu, setMenu] = useState(null), [tabMenu, setTabMenu] = useState(null);
  const [preset, setPreset] = useState({}); // what the points page was asked to show
  const discard = useRef(null), stash = useRef(new Map()), hereRef = useRef(null), seq = useRef(0);
  const notify = (msg, kind = "ok") => { setToast({ msg, kind }); setTimeout(() => setToast(null), 5000); };
  useEffect(() => { try { W.save(window.localStorage, kept); } catch { /* blocked */ } }, [w]);

  useEffect(() => { if (setTheme) setTheme(w.theme); }, [w.theme]); // eslint-disable-line
  const reload = useCallback(async () => {
    try { const [p, l] = await Promise.all([ws({ type: "bas_wiresheet/project_get" }), ws({ type: "bas_wiresheet/list" })]); setData(p); setOrg(p.organization); setSheets(l.sheets); setErr(null); return l.sheets; } catch (e) { setErr(e.message); return []; }
  }, [ws]);
  useEffect(() => { reload().then((l) => setW((o) => { // tabs of sheets that no longer exist are dropped; an empty workspace opens the first sheet
    const tabs = o.tabs.filter((t) => t.tab !== "sheet" || l.some((s) => s.id === t.id)), active = tabs.some((t) => t.key === o.active) ? o.active : tabs.length ? tabs[0].key : null;
    const next = { ...o, tabs, active }; return tabs.length || !l.length ? next : W.openTab(next, { tab: "sheet", id: l[0].id }, l[0].name); })); }, []); // eslint-disable-line
  // names of points as Home Assistant has them: no controller is asked
  useEffect(() => { if (!data) return; let stop = false; Promise.all(data.controllers.filter((c) => c.device_id).map((c) => ws({ type: "bas_wiresheet/t3_points", device_id: c.device_id }).then((r) => r.points.map((p) => [`${c.instance}:${p.category}${p.index}`, p])).catch(() => []))).then((l) => { if (!stop) setNames((o) => ({ ...o, ...Object.fromEntries(l.flat().map(([k, p]) => [k, merged(o[k], { ha: p.label, unit: p.units, entity: p.entity_id, port: p.port, protection: p.protection, reason: p.protection_reason, ...((o[k] || {}).description ? {} : { description: p.description }) })])) })); }); return () => { stop = true; }; }, [data && data.controllers.length, ws]); // eslint-disable-line
  const learn = useCallback((instance, rows) => setNames((o) => { const n = { ...o }; let change = false; rows.forEach((r) => { const k = `${instance}:${r.category}${r.index}`, v = merged(o[k], { label: r.label, description: r.description, range: r.range_name, kind: r.digital_analog, ...(r.protection === undefined ? {} : { protection: r.protection, reason: r.protection_reason }) }); if (JSON.stringify(v) !== JSON.stringify(o[k])) { n[k] = v; change = true; } }); return change ? n : o; }), []);
  useEffect(() => { const t = setTimeout(() => { try { window.localStorage.setItem(NAMES, JSON.stringify(names)); } catch { /* blocked */ } }, 1500); return () => clearTimeout(t); }, [names]);
  const nameText = useMemo(() => Object.fromEntries(Object.entries(names).filter(([, v]) => v.name).map(([k, v]) => [k, v.name])), [names]);

  // a page about one program shows the labels of its points: read once per controller, in the background, when none is known
  const asked = useRef(new Set()), about = dialog && dialog.slot ? dialog.instance : (w.tabs.find((t) => t.key === w.active) || {}).tab === "program" ? w.tabs.find((t) => t.key === w.active).instance : null;
  useEffect(() => {
    if (!about || asked.current.has(about) || Object.keys(names).some((k) => k.startsWith(`${about}:`) && names[k].label)) return;
    asked.current.add(about); (async () => { for (const category of ["IN", "OUT", "VAR"]) { try { learn(about, (await ws({ type: "bas_wiresheet/t3_point_table", instance: about, category, background: true })).points); } catch { /* busy or no answer: addresses are shown */ } } })();
  }, [about]); // eslint-disable-line

  // the tree follows what is recorded on the server, such as a program that was started: stored data, no controller is asked
  const seen = useRef(""), [pending, setPending] = useState(0), asks = !!(boot.mcp && boot.mcp.enabled && editor);
  useEffect(() => {
    let busy = false;
    const look = async () => {
      if (busy || document.hidden) return; busy = true;
      try { const [p, l] = await Promise.all([ws({ type: "bas_wiresheet/project_get" }), ws({ type: "bas_wiresheet/list" })]), now = JSON.stringify([p, l.sheets]); if (now !== seen.current) { const first = !seen.current; seen.current = now; if (!first) { setData(p); setOrg((o) => ((p.organization.version || 0) >= (o.version || 0) ? p.organization : o)); setSheets(l.sheets); } } } catch { /* the next one */ }
      busy = false;
    };
    const h = setInterval(look, 30000); look(); window.addEventListener("focus", look); return () => { clearInterval(h); window.removeEventListener("focus", look); };
  }, [ws]);
  useEffect(() => { if (!asks) return undefined; const look = () => { if (!document.hidden) ws({ type: "bas_wiresheet/mcp_approvals" }).then((r) => setPending(r.pending)).catch(() => {}); }; look(); const h = setInterval(look, 15000); return () => clearInterval(h); }, [asks, ws]);

  const refs = useMemo(() => (data ? crossReferences(data) : new Map()), [data]);
  const tree = useMemo(() => (data ? buildTree({ data, sheets, org, outlines, dirty }) : []), [data, sheets, org, outlines, dirty]);
  const tab = w.tabs.find((t) => t.key === w.active) || null;
  LEVELS.yellow = Math.min(w.panels.memYellow, w.panels.memOrange); LEVELS.orange = Math.max(w.panels.memYellow, w.panels.memOrange);
  const setPanel = useCallback((k, v) => (narrow && (k === "tree" || k === "right") ? setSlim((o) => ({ tree: false, right: false, [k]: typeof v === "function" ? v(o[k]) : v })) : setW((o) => ({ ...o, panels: { ...o.panels, [k]: typeof v === "function" ? v(o.panels[k]) : v } }))), [narrow]);
  const nameOf = (go) => (go.tab === "sheet" ? (sheets.find((s) => s.id === go.id) || { name: go.id }).name : go.tab === "equipment" ? (org.equipment.find((e) => e.id === go.id) || { name: "Equipment" }).name : go.tab === "controller" ? ((data && data.controllers.find((c) => c.instance === go.instance)) || { name: `Controller ${go.instance}` }).name : go.tab === "program" ? `PRG${go.slot} · ${go.instance}` : TITLES[go.tab] || go.tab);

  /* ---- going places ---- */
  const here = () => (!tab ? null : tab.tab === "sheet" && hereRef.current && hereRef.current().go.id === tab.id ? hereRef.current() : { go: tab.tab === "controller" ? { tab: "controller", instance: tab.instance, section: tab.section } : { ...tab, label: undefined }, label: tab.label });
  const show = (go, label) => { if (go.tab === "points") setPreset(go); setMenu(null); setQuick(false); setW((o) => W.remember(W.openTab(o, go, label || nameOf(go)), { go: { ...go, vp: undefined }, label: label || nameOf(go) })); if (go.tab === "sheet") setTarget({ ...go, n: ++seq.current }); };
  const open = (go, label) => { setHist((h) => W.leave(h, here())); show(go, label); };
  const goBack = () => { const r = W.back(hist, here()); if (r.to) { setHist(r.h); show(r.to.go); } }, goForward = () => { const r = W.forward(hist, here()); if (r.to) { setHist(r.h); show(r.to.go); } };
  const markHere = useCallback((place) => setHist((h) => W.leave(h, place)), []);
  const activate = (t) => { if (t.key === w.active) return; setHist((h) => W.leave(h, here())); setW((o) => ({ ...o, active: t.key })); if (t.tab === "sheet") setTarget({ tab: "sheet", id: t.id, n: ++seq.current, keep: true }); };
  const close = (t) => {
    if (t.pin && !window.confirm(`${t.title || nameOf(t)} is pinned. Close it?`)) return;
    if (t.tab === "sheet" && dirty.has(t.id) && !window.confirm(`${t.label} has changes that are not saved. Close it and lose them?`)) return;
    stash.current.delete(t.id); if (t.tab === "sheet") { setDirty((o) => { const n = new Set(o); n.delete(t.id); return n; }); setOutlines((o) => { const { [t.id]: _, ...n } = o; return n; }); }
    const next = W.closeTab(w, t.key), to = next.tabs.find((x) => x.key === next.active); if (t.key === w.active && t.tab === "sheet") discard.current = t.id;
    setW(next); if (to && to.tab === "sheet" && t.key === w.active) setTarget({ tab: "sheet", id: to.id, n: ++seq.current, keep: true });
  };
  const reopen = () => { const next = W.reopenTab(w); if (next === w) return; const t = next.tabs.find((x) => x.key === next.active); if (t.tab === "sheet" && !sheets.some((s) => s.id === t.id)) { setW((o) => ({ ...o, closed: o.closed.slice(1) })); notify("That sheet no longer exists", "warn"); return; } setHist((h) => W.leave(h, here())); setW(next); if (t.tab === "sheet") setTarget({ tab: "sheet", id: t.id, n: ++seq.current, keep: true }); };
  const closeOthers = (t) => { const stay = (x) => x.key === t.key || x.pin || (x.tab === "sheet" && dirty.has(x.id)), left = w.tabs.filter((x) => !stay(x)); left.forEach((x) => stash.current.delete(x.id)); setW((o) => ({ ...o, tabs: o.tabs.filter(stay), closed: [...left, ...(o.closed || [])].slice(0, 15), active: t.key })); if (t.key !== w.active && t.tab === "sheet") setTarget({ tab: "sheet", id: t.id, n: ++seq.current, keep: true }); if (w.tabs.some((x) => x.key !== t.key && x.tab === "sheet" && dirty.has(x.id))) notify("Tabs with unsaved changes stay open", "warn"); };
  const onTabMenu = (e, t) => { e.preventDefault(); setTabMenu({ at: { x: e.clientX, y: e.clientY }, items: [{ head: t.title || nameOf(t) }, { label: "Rename Tab…", testid: "tab-rename", onClick: () => { const x = window.prompt("Name of this tab. The sheet keeps its own name", t.title || nameOf(t)); if (x !== null) setW((o) => W.nameTab(o, t.key, x)); } }, { label: t.pin ? "Unpin Tab" : "Pin Tab", testid: "tab-pin", onClick: () => setW((o) => W.pinTab(o, t.key)) }, "-",
    { label: "Close", onClick: () => close(t) }, { label: "Close Other Tabs", testid: "tab-close-others", disabled: w.tabs.length < 2, onClick: () => closeOthers(t) }, { label: "Reopen Closed Tab", keys: "Ctrl+Shift+T", testid: "tab-reopen", disabled: !(w.closed || []).length, onClick: reopen }] }); };
  useEffect(() => { if (!dirty.size) return undefined; const h = (e) => { e.preventDefault(); e.returnValue = ""; }; window.addEventListener("beforeunload", h); return () => window.removeEventListener("beforeunload", h); }, [dirty.size]);
  useEffect(() => { if (tab && tab.tab === "sheet" && !target) setTarget({ tab: "sheet", id: tab.id, n: ++seq.current, keep: true }); }, [tab]); // eslint-disable-line

  /* ---- the organization: only the tree ---- */
  const saveOrg = async (next, text) => {
    const was = org; setOrg({ ...next });
    try { const r = await ws({ type: "bas_wiresheet/project_save", organization: next, expected_version: was.version }); setOrg(r.organization); if (text) notify(text); return true; }
    catch (e) { notify(e.message, "bad"); await reload(); return false; }
  };
  const intoFolder = (ref, id) => saveOrg({ ...org, folders: org.folders.map((x) => (x.id === id && !x.items.includes(ref) ? { ...x, items: [...x.items, ref] } : x)) }, "Added to the folder. The program and its slot did not change");
  const move = (item, equipment) => {
    if (equipment && equipment.folder) { intoFolder(item.ref, equipment.folder); return; } // from the tree: to another equipment. Programs, slots and sheets stay as they are
    const next = { ...org, equipment: org.equipment.map((e) => { let m = e.members; if (item.from && item.from.equipment === e.id && e.id !== equipment) m = m.filter((r) => r !== item.ref); if (e.id === equipment && !m.includes(item.ref)) m = [...m, item.ref]; return { ...e, members: m }; }) };
    saveOrg(next, "Moved in the tree. The program and its slot did not change");
  };
  const rename = (n, text) => {
    const r = n.rename;
    if (r.kind === "site") saveOrg({ ...org, site: text });
    else if (r.kind === "equipment") saveOrg({ ...org, equipment: org.equipment.map((e) => (e.id === r.id ? { ...e, name: text } : e)) });
    else if (r.kind === "folder") saveOrg({ ...org, folders: org.folders.map((e) => (e.id === r.id ? { ...e, name: text } : e)) });
    else if (r.kind === "section") saveOrg({ ...org, sections: { ...org.sections, [r.sheet]: { ...(org.sections[r.sheet] || {}), [r.key]: text } } });
  };
  const addEquipment = (instance, members = []) => { const id = newItemId(org); saveOrg({ ...org, equipment: [...org.equipment, { id, name: "New equipment", instance, members, shared: false, commissioning: "" }] }); };
  /** A copy under a new id and a name nobody has. A sheet drawn from a controller goes through Make Editable, which keeps the original code. */
  const duplicate = async (s) => {
    try {
      const kind = ((data && data.sheets.find((x) => x.id === s.id)) || {}).kind;
      let id;
      if (kind === "documentation") { const r = await ws({ type: "bas_wiresheet/t3_make_editable", sheet_id: s.id }); if (!r.created) { notify(`No copy was made: ${((r.blockers || [])[0] || {}).message || "this program has parts without a block"}`, "bad"); return; } id = r.sheet_id; }
      else { const d = await ws({ type: "bas_wiresheet/get", sheet_id: s.id }), taken = new Set(sheets.map((x) => x.id)); let n = 1; do { id = `${s.id.replace(/-copy\d+$/, "").slice(0, 55)}-copy${n++}`; } while (taken.has(id)); await ws({ type: "bas_wiresheet/save_draft", sheet: { ...d.draft, id, name: uniqueName(s.name, sheets) }, create: true }); }
      await reload(); open({ tab: "sheet", id }); notify("A working copy was made. The sheet it came from did not change");
    } catch (e) { notify(e.message, "bad"); }
  };
  const newFolder = () => saveOrg({ ...org, folders: [...org.folders, { id: newItemId(org, "f"), name: "New folder", items: [] }] }, "Folder added at the end of the tree. Rename it with F2");
  const treeMenu = (n) => {
    const out = [], sheetId = n.go && n.go.tab === "sheet" && (n.type === "sheet" || n.type === "program") ? n.go.id : null, sheet = sheetId && sheets.find((s) => s.id === sheetId);
    if (n.type === "program") { const eq = org.equipment.find((e) => e.members.includes(n.ref)); if (eq) out.push({ label: "Equipment Overview", onClick: () => open({ tab: "equipment", id: eq.id }) }); }
    if (sheet && sheet.mode === "t3000") out.push({ label: "Compare Sheets of This Slot…", onClick: () => setDialog({ kind: "sheets", instance: sheet.instance, slot: sheet.program }), testid: "tree-compare" });
    if (sheet && editor) out.push({ label: "Duplicate as Working Copy", onClick: () => duplicate(sheet), testid: "tree-duplicate" });
    if (n.type === "program" && n.recovery) {
      const instance = Number(n.ref.split(":")[1]), slot = n.slot, lost = needsRecovery(n.recovery);
      if (lost) out.push(editor && n.recovery.available && { label: "Recover Last Good Program…", onClick: () => setDialog({ kind: "recover", instance, slot }), testid: "tree-recover" }, { label: "Check Readback…", onClick: () => open({ tab: "program", instance, slot }), testid: "tree-check" });
      out.push({ label: "Stored Copies and Versions…", onClick: () => setDialog({ kind: "versions", instance, slot }), testid: "tree-versions" });
    }
    if (n.type === "program") out.push({ label: "Program and Slot Details", onClick: () => open({ tab: "program", instance: Number(n.ref.split(":")[1]), slot: n.slot }), testid: "tree-details" }, { label: "Show Points Used", onClick: () => open({ tab: "points", filter: `prg${n.slot}`, instance: Number(n.ref.split(":")[1]) }) });
    if (editor && n.ref) {
      const inst = n.type === "program" ? Number(n.ref.split(":")[1]) : null, list = org.equipment.filter((e) => (inst === null || e.instance === inst) && !e.members.includes(n.ref));
      if (list.length) out.push("-", { head: "Also show under" }, ...list.slice(0, 12).map((e) => ({ label: e.name, onClick: () => move({ ref: n.ref }, e.id) })));
      if (inst !== null) out.push({ label: "New Equipment With This…", onClick: () => addEquipment(inst, [n.ref]), testid: "tree-new-eq" });
      const folders = org.folders.filter((f) => !f.items.includes(n.ref)); folders.slice(0, 8).forEach((f) => out.push({ label: `Add to Folder ${f.name}`, onClick: () => saveOrg({ ...org, folders: org.folders.map((x) => (x === f ? { ...x, items: [...x.items, n.ref] } : x)) }) }));
      if (n.member) out.push({ label: "Remove From Here", onClick: () => saveOrg({ ...org, equipment: org.equipment.map((e) => (e.id === n.member.equipment ? { ...e, members: e.members.filter((r) => r !== n.ref) } : e)), folders: org.folders.map((f) => (f.id === n.member.folder ? { ...f, items: f.items.filter((r) => r !== n.ref) } : f)) }, "Removed from this place in the tree. The program did not change"), testid: "tree-remove" });
    }
    if (n.type === "controller") out.push({ label: "Program Recovery Center", onClick: () => open({ tab: "recovery", instance: n.instance }), testid: "tree-recovery-center" });
    if (editor && n.type === "controller") out.push("-", { label: "New Equipment", onClick: () => addEquipment(n.instance), testid: "tree-add-eq" }, { label: "Suggest Equipment…", onClick: () => setDialog({ kind: "suggest", instance: n.instance }), testid: "tree-suggest" });
    if (editor && n.type === "site") out.push("-", { label: "New Sheet…", onClick: () => setDialog({ kind: "new" }) }, { label: "New Folder", onClick: newFolder, testid: "tree-new-folder" }, { label: "Suggest Equipment…", onClick: () => setDialog({ kind: "suggest" }) });
    if (editor && (n.equipment || n.folder)) out.push("-", n.equipment && { label: org.equipment.find((e) => e.id === n.equipment).shared ? "Not a Shared Group" : "Mark as Shared Programs", onClick: () => saveOrg({ ...org, equipment: org.equipment.map((e) => (e.id === n.equipment ? { ...e, shared: !e.shared } : e)) }) },
      { label: n.equipment ? "Delete This Equipment" : "Delete This Folder", danger: true, title: "Only the grouping: programs and sheets stay", onClick: () => saveOrg({ ...org, equipment: org.equipment.filter((e) => e.id !== n.equipment), folders: org.folders.filter((f) => f.id !== n.folder) }, "The grouping was deleted. Programs and sheets did not change"), testid: "tree-delete-group" });
    return out.filter(Boolean);
  };

  /* ---- where am I ---- */
  const crumbs = useMemo(() => {
    if (!tab) return [];
    const t = tab.tab === "sheet" ? sheets.find((s) => s.id === tab.id) : null, slotRef = tab.tab === "program" ? programRef(tab.instance, tab.slot) : t && t.instance != null && t.program ? programRef(t.instance, t.program) : null;
    let path = pathTo(tree, (n) => (tab.tab === "sheet" ? n.go && n.go.tab === "sheet" && n.go.id === tab.id && ["program", "sheet"].includes(n.type) : tab.tab === "equipment" ? n.equipment === tab.id : tab.tab === "controller" ? n.key === (tab.section && tab.section !== "OVR" ? `c:${tab.instance}/r:${tab.section}` : `c:${tab.instance}`) : n.ref && n.ref === slotRef));
    if (!path.length && slotRef) path = pathTo(tree, (n) => n.ref === slotRef);
    const out = path.filter((n) => !/\/(free|res)$/.test(n.key)).map((n) => ({ key: n.key, label: n.sheetName || n.label, go: n.type === "site" ? null : n.go }));
    if (tab.tab === "sheet" && where && where.id === tab.id && where.section) out.push({ key: "section", label: where.section.name, title: where.section.text, go: { tab: "sheet", id: tab.id, section: where.section.key } });
    if (!out.length) out.push({ key: tab.key, label: tab.label });
    return out;
  }, [tab, tree, where, sheets]);
  const activeNode = useMemo(() => { if (!tab) return null; const list = flatten(tree).map((x) => x.node); const same = (n) => n.go && n.go.tab === tab.tab && n.go.id === tab.id && n.go.instance === tab.instance;
    if (tab.tab === "sheet") return list.find((n) => n.go && n.go.tab === "sheet" && n.go.id === tab.id && where && where.id === tab.id && where.section && n.go.section === where.section.key && n.type === "section") || list.find((n) => n.go && n.go.tab === "sheet" && n.go.id === tab.id && ["program", "sheet"].includes(n.type));
    if (tab.tab === "controller") return list.find((n) => n.key === (tab.section && tab.section !== "OVR" ? `c:${tab.instance}/r:${tab.section}` : `c:${tab.instance}`)); return list.find(same); }, [tab, tree, where]);
  // the tree follows what is open: parents are expanded and the row is lit. A search in the tree is left alone
  useEffect(() => { if (activeNode) setReveal({ key: activeNode.key, soft: true, n: ++seq.current }); }, [activeNode && activeNode.key]); // eslint-disable-line
  const locate = useCallback((block) => { if (!tab) return; const list = flatten(tree).map((x) => x.node), n = (block && list.find((x) => x.type === "block" && x.go.id === tab.id && x.go.block === block)) || activeNode; if (n) { setPanel("tree", true); setReveal({ key: n.key, n: ++seq.current }); } }, [tab, tree, activeNode, setPanel]);
  const followed = useRef(null); // the tree follows the place that is open
  useEffect(() => { const at = tab && `${tab.key}/${tab.tab === "controller" ? tab.section || "" : ""}`; if (activeNode && tab && followed.current !== at) { followed.current = at; setReveal({ key: activeNode.key, n: ++seq.current }); } }, [activeNode, tab]);
  const marked = tab && w.bookmarks.some((b) => b.label === crumbs.map((c) => c.label).slice(-2).join(" › "));
  const bookmark = () => { const p = here(), label = crumbs.map((c) => c.label).slice(-2).join(" › "); setW((o) => ({ ...o, bookmarks: o.bookmarks.some((b) => b.label === label) ? o.bookmarks.filter((b) => b.label !== label) : [...o.bookmarks, { ...p, label }] })); };

  useEffect(() => {
    const h = (e) => {
      const mod = e.ctrlKey || e.metaKey, k = e.key.toLowerCase(), take = () => { e.preventDefault(); e.stopImmediatePropagation(); };
      if (mod && e.shiftKey && k === "t") { take(); reopen(); return; }
      if (mod && !e.shiftKey && (k === "k" || k === "p")) { take(); setQuick(true); } else if (mod && k === "b") { take(); setPanel("tree", (v) => !v); }
      else if (e.altKey && k === "arrowleft") { take(); goBack(); } else if (e.altKey && k === "arrowright") { take(); goForward(); }
    };
    window.addEventListener("keydown", h, true); return () => window.removeEventListener("keydown", h, true);
  });
  const drag = (key, from, sign, min, max) => (e) => { e.preventDefault(); const x0 = e.clientX, v0 = w.panels[key]; const mv = (ev) => setPanel(key, Math.max(min, Math.min(max, v0 + sign * (ev.clientX - x0)))); const up = () => { window.removeEventListener("pointermove", mv); window.removeEventListener("pointerup", up); }; window.addEventListener("pointermove", mv); window.addEventListener("pointerup", up); };

  const placesRef = useRef(w.places); placesRef.current = w.places; const lastRef = useRef(w.lastView); lastRef.current = w.lastView; const zoomRef = useRef(w.zooms); zoomRef.current = w.zooms;
  const readNames = async (instance) => { try { for (const k of ["IN", "OUT", "VAR"]) learn(instance, (await ws({ type: "bas_wiresheet/t3_point_table", instance, category: k })).points); return true; } catch (e) { notify(e.message, "bad"); return false; } };
  const wb = useMemo(() => ({ readNames, short: (i, p) => shortText(names[`${i}:${p}`]), models: (boot.catalog || {}).t3_models || {}, discard, removed: (id) => { discard.current = id; const next = W.closeTab(w, `sheet:${id}`), to = next.tabs.find((x) => x.key === next.active); setW(next); if (to && to.tab === "sheet") setTarget({ tab: "sheet", id: to.id, n: ++seq.current, keep: true }); }, data, sheets, org, refs, names, learn, nameText, saveOrg, open, markHere, setOutline: (id, o) => setOutlines((x) => (JSON.stringify(x[id]) === JSON.stringify(o) ? x : { ...x, [id]: o })), setDirty: (id, on) => setDirty((o) => { if (o.has(id) === on) return o; const n = new Set(o); if (on) n.add(id); else n.delete(id); return n; }),
    setWhere: (x) => setWhere((o) => (JSON.stringify(o) === JSON.stringify(x) ? o : x)), locate, reload, placeOf: (id) => placesRef.current[id], setPlace: (id, p) => setW((o) => ({ ...o, places: { ...o.places, [id]: p } })), watch: w.watch, setWatch: (id, l) => setW((o) => ({ ...o, watch: { ...o.watch, [id]: l } })), panels: w.panels, setPanel, openAs: w.openAs, theme: w.theme, density: w.density, lastView: (id) => lastRef.current[id], setLastView: (id, v) => setW((o) => (o.lastView[id] === v ? o : { ...o, lastView: { ...o.lastView, [id]: v } })), zoomOf: (id, fn) => (zoomRef.current[id] || {})[fn || "/"], setZoom: (id, fn, vp) => setW((o) => ({ ...o, zooms: { ...o.zooms, [id]: { ...(o.zooms[id] || {}), [fn || "/"]: vp } } })), newSheet: () => setDialog({ kind: "new" }), recover: (instance, slot) => setDialog({ kind: "recover", instance, slot }), showVersions: (instance, slot, view) => setDialog({ kind: "versions", instance, slot, view }), compareSheets: (instance, slot) => setDialog({ kind: "sheets", instance, slot }), duplicate, preferences: () => setDialog({ kind: "prefs" }), here: hereRef, stash: stash.current,
    back: hist.past.length ? { go: goBack } : null }), [data, sheets, org, refs, names, nameText, w.watch, w.panels, w.openAs, w.theme, w.density, hist, locate, tab]); // eslint-disable-line
  const focus = w.panels.focus, recent = w.recent.filter((r) => r.go.tab !== "sheet" || sheets.some((s) => s.id === r.go.id));
  const jump = (list, empty) => <div className="wb-menu" data-testid="wb-menu">{list.length ? list.map((r, i) => <button key={i} onClick={() => open(r.go)}>{r.label}</button>) : <div className="muted small pad">{empty}</div>}</div>;
  const extra = [["points", "I/O and Variables"], ["explorer", "T3000 Explorer"], ["history", "Change History"], ["recovery", "Program Recovery Center"], ...((boot.simulators || []).length ? [["simulator", "Simulator"]] : []), ...(boot.mcp && boot.mcp.enabled && editor ? [["approvals", "MCP Approvals"]] : [])];
  const ctl = tab && tab.tab === "controller" && data ? data.controllers.find((c) => c.instance === tab.instance) : null;
  const page = !tab ? <div className="app"><div className="wb-empty"><b>Nothing is open</b><span>Double-click a program in the project tree, or press Ctrl+K to search.</span>{editor && <button className="btn primary" onClick={() => setDialog({ kind: "new" })} data-testid="empty-new-sheet">New Sheet…</button>}</div></div>
    : tab.tab === "equipment" ? <EquipmentPage key={tab.key} wb={wb} id={tab.id} editor={editor} Modal={Modal} />
    : tab.tab === "program" ? <ProgramPage key={tab.key} wb={wb} ws={ws} instance={tab.instance} slot={tab.slot} editor={editor} notify={notify} />
    : tab.tab === "recovery" ? <RecoveryCenter wb={wb} ws={ws} editor={editor} notify={notify} instance={tab.instance} />
    : tab.tab === "points" ? <PointsDatabase wb={wb} ws={ws} preset={preset} />
    : tab.tab === "controller" ? (tab.section === "HIS" ? <ProgramHistory key={tab.key} ws={ws} wb={wb} instance={tab.instance} /> : !tab.section || tab.section === "OVR" ? <ControllerPage key={tab.key} wb={wb} instance={tab.instance} controller={ctl} editor={editor} onSuggest={() => setDialog({ kind: "suggest", instance: tab.instance })} /> : tab.section === "DIA" ? <Diagnostics key={tab.key} ws={ws} wb={wb} instance={tab.instance} controller={ctl} editor={editor} /> : <div className="app"><Explorer wb={wb} key={tab.key} hass={hass} role={boot.role} only={tab.instance} section={SECTION_TAB[tab.section] || tab.section} onOpenSheet={async (id) => { await reload(); open({ tab: "sheet", id }, id); }} /></div>)
    : tab.tab === "explorer" ? <div className="app"><Explorer wb={wb} hass={hass} role={boot.role} onOpenSheet={async (id) => { await reload(); open({ tab: "sheet", id }, id); }} /></div>
    : tab.tab === "history" ? <History hass={hass} role={boot.role} /> : tab.tab === "simulator" ? <Simulator hass={hass} admin={!!boot.is_admin} /> : tab.tab === "approvals" ? <Approvals hass={hass} wb={wb} onPending={setPending} />
    : tab.tab === "functions" ? <FunctionLibrary wb={wb} editor={editor} /> : tab.tab === "templates" ? <div className="app"><div className="wb-empty"><b>Program templates</b><span>A template makes new sheets. It never changes a controller.</span>{editor && <button className="btn primary" onClick={() => setDialog({ kind: "template" })}>New from Template…</button>}</div></div> : null;

  const goTree = (g, n) => { // the preferred first view of a program
    const eq = w.openAs === "overview" && n && n.type === "program" && org.equipment.find((e) => e.members.includes(n.ref)); if (eq && !(tab && tab.key === `equipment:${eq.id}`)) { open({ tab: "equipment", id: eq.id }); return; } setSlim({ tree: false, right: false }); open(g); };
  return <div className={`wb ${focus ? "focus" : ""} ${narrow ? "narrow" : ""} theme-${w.theme} density-${w.density}`} data-testid="workbench">
    {warning}
    <div className="wb-body">
      {!focus && w.panels.tree && data && <><div className="wb-tree" style={{ width: w.panels.treeWidth }}>
        <Tree tree={tree} expanded={w.expanded} setExpanded={(l) => setW((o) => ({ ...o, expanded: l }))} pinned={w.pinned} onPin={(k) => setW((o) => ({ ...o, pinned: W.toggleIn(o.pinned, k) }))} activeKey={activeNode && activeNode.key} reveal={reveal} onGo={goTree} recent={recent.slice(0, 5)} onOpen={(g) => open(g)} onRename={rename} onMenu={treeMenu} canEdit={editor} onMove={move} onHide={() => setPanel("tree", false)}
          tools={<>{editor && <button className="pane-x" onClick={(e) => { const r = e.currentTarget.getBoundingClientRect(); setTabMenu({ at: { x: r.left, y: r.bottom }, items: [{ label: "New Sheet…", testid: "tree-new-sheet", onClick: () => setDialog({ kind: "new" }) }, { label: "New from Template…", onClick: () => setDialog({ kind: "template" }) }, { label: "New Folder", testid: "tree-add-folder", onClick: newFolder }] }); }} title="New sheet, folder or template" aria-label="New" data-testid="tree-new">＋</button>}{editor && <button className="pane-x" onClick={() => setDialog({ kind: "suggest" })} title="Group programs by equipment" aria-label="Suggest equipment" data-testid="tree-suggest-all">✦</button>}<button className="pane-x" onClick={reload} title="Refresh" aria-label="Refresh the tree">↻</button></>} /></div>
        <div className="wb-split v" onPointerDown={drag("treeWidth", 0, 1, 200, 560)} title="Drag to resize" /></>}
      <div className="wb-main">
        {!focus && <div className="wb-tabs" role="tablist">
          {!w.panels.tree && <button className="wb-ico" onClick={() => setPanel("tree", true)} title="Show the project tree (Ctrl+B)" data-testid="show-tree">☰</button>}
          <button className="wb-ico" disabled={!hist.past.length} onClick={goBack} title={hist.past.length ? `Back to ${hist.past[hist.past.length - 1].label} (Alt+←)` : "Back"} aria-label="Back" data-testid="nav-back">←</button>
          <button className="wb-ico" disabled={!hist.future.length} onClick={goForward} title={hist.future.length ? `Forward to ${hist.future[0].label} (Alt+→)` : "Forward"} aria-label="Forward" data-testid="nav-forward">→</button>
          <div className="wb-tablist">{w.tabs.map((t) => <div key={t.key} role="tab" aria-selected={t.key === w.active} className={`wb-tab ${t.key === w.active ? "on" : ""}`} title={t.label} data-testid={`tab-${t.key}`} onClick={() => activate(t)} onContextMenu={(e) => onTabMenu(e, t)} onDoubleClick={() => setW((o) => W.pinTab(o, t.key))} onAuxClick={(e) => { if (e.button === 1) close(t); }}>
            {t.tab === "sheet" && dirty.has(t.id) && <b className="tr-dirty" title="Unsaved changes">●</b>}{t.pin && <i className="wb-pin" title="Pinned">⚲</i>}<span>{t.title || (t.tab === "sheet" || t.tab === "equipment" || t.tab === "controller" ? nameOf(t) : t.label)}</span><button onClick={(e) => { e.stopPropagation(); close(t); }} title="Close" aria-label={`Close ${t.label}`} data-testid={`close-${t.key}`}>×</button></div>)}</div>
          <button className="wb-ico wide" onClick={() => setQuick(true)} title="Search everything (Ctrl+K)" data-testid="quick-open">⌕ Search</button>
          <div className="wb-drop"><button className="wb-ico wide" onClick={() => setMenu(menu === "recent" ? null : "recent")} data-testid="nav-recent">Recent ▾</button>{menu === "recent" && jump(recent, "Nothing opened yet")}</div>
          <div className="wb-drop"><button className="wb-ico wide" onClick={() => setMenu(menu === "marks" ? null : "marks")} data-testid="nav-bookmarks">Bookmarks ▾</button>{menu === "marks" && jump(w.bookmarks, "Use the star beside the location to keep a place")}</div>
          <div className="wb-drop"><button className="wb-ico wide" onClick={() => setMenu(menu === "tools" ? null : "tools")} title={pending ? `${pending} MCP request${pending === 1 ? "" : "s"} waiting for your approval` : undefined} data-testid="nav-tools">Tools{pending > 0 && <em className="wb-count" data-testid="pending-count">{pending}</em>} ▾</button>{menu === "tools" && <div className="wb-menu">{extra.map(([id, label]) => <button key={id} onClick={() => open({ tab: id }, label)} data-testid={`view-${id === "explorer" ? "t3000" : id}`}>{label}{id === "approvals" && pending > 0 && <em className="wb-count">{pending}</em>}</button>)}<button onClick={() => { setMenu(null); setDialog({ kind: "prefs" }); }} data-testid="tools-prefs">Preferences…</button><button onClick={() => { setMenu(null); setDialog({ kind: "memory" }); }} data-testid="tools-memory">Memory Warning Levels…</button></div>}</div>
        </div>}
        {tab && <nav className="wb-crumbs" aria-label="Location" data-testid="breadcrumbs">
          {focus && <button className="wb-ico" disabled={!hist.past.length} onClick={goBack} title="Back" aria-label="Back">←</button>}
          {crumbs.map((c, i) => <React.Fragment key={c.key}>{i > 0 && <i>›</i>}{c.go && i < crumbs.length - 1 ? <button onClick={() => open(c.go)} title={c.title || `Open ${c.label}`}>{c.label}</button> : i < crumbs.length - 1 ? <span>{c.label}</span> : <b title={c.title}>{c.label}</b>}</React.Fragment>)}
          <button className={`wb-star ${marked ? "on" : ""}`} onClick={bookmark} title={marked ? "Remove the bookmark" : "Bookmark this place"} aria-label="Bookmark" data-testid="bookmark">{marked ? "★" : "☆"}</button>
          <button className="wb-star" onClick={() => locate(where && where.block)} title="Show this in the project tree" aria-label="Show in tree" data-testid="reveal">⌖</button>
          <span className="grow" />{focus && <button className="btn sm" onClick={() => setPanel("focus", false)} data-testid="focus-off">Leave Focus Mode</button>}</nav>}
        {err && <div className="notel pad">The project could not be read: {err}</div>}
        <div className="wb-page">{tab && tab.tab === "sheet" ? (target && <Editor hass={hass} boot={boot} wb={wb} target={target} />) : page}</div>
      </div>
    </div>
    {quick && data && <QuickOpen tree={tree} refs={refs} names={names} onClose={() => setQuick(false)} onGo={(g) => open(g)} />}
    {dialog && dialog.kind === "suggest" && data && <SuggestDialog Modal={Modal} data={data} org={org} names={nameText} instance={dialog.instance} onClose={() => setDialog(null)} onAccept={async (next) => { setDialog(null); await saveOrg(next, "Equipment added to the tree. Programs, slots and sheets did not change"); }} />}
    {dialog && dialog.kind === "memory" && <Modal title="Memory Warning Levels" onClose={() => setDialog(null)}><div className="row">{[["memYellow", "Yellow from"], ["memOrange", "Orange from"]].map(([k, label]) => <label key={k}>{label} <input type="number" min="1" max="100" value={w.panels[k]} onChange={(e) => { const v = Number(e.target.value); if (v >= 1 && v <= 100) setPanel(k, v); }} data-testid={k} /> %</label>)}</div><div className="muted small pad">Percent of the 2000 bytes of a program slot. Red always means that the program does not fit. Kept in this browser.</div></Modal>}
    {dialog && dialog.kind === "prefs" && <Modal title="Preferences" onClose={() => setDialog(null)}><div data-testid="prefs">
      <label className="field"><span>A program opens as</span><select value={w.openAs} onChange={(e) => setW((o) => ({ ...o, openAs: e.target.value }))} data-testid="pref-open">{W.OPEN_AS.map(([k, l]) => <option key={k} value={k}>{l}{k === "sections" ? " (recommended)" : ""}</option>)}</select><small>Only the first view. Overview, Sections, Logic and Code in the toolbar are always there. Sheets that are open stay as they are.</small></label>
      <label className="field"><span>Colors</span><select value={w.theme} onChange={(e) => setW((o) => ({ ...o, theme: e.target.value }))} data-testid="pref-theme"><option value="dark">Dark</option><option value="light">Light</option></select></label>
      <label className="field"><span>Density</span><select value={w.density} onChange={(e) => setW((o) => ({ ...o, density: e.target.value }))} data-testid="pref-density"><option value="compact">Compact</option><option value="normal">Normal</option><option value="roomy">Roomy</option></select></label><p className="muted small">Kept in this browser. No sheet or program changes.</p></div></Modal>}
    {dialog && dialog.kind === "new" && <NewDialog taken={sheets} onClose={() => setDialog(null)} onCreate={async (id, name, t3) => { try { await ws({ type: "bas_wiresheet/save_draft", sheet: blankSheet(id, name, t3), create: true }); setDialog(null); await reload(); open({ tab: "sheet", id }, name); } catch (e) { notify(e.message, "bad"); } }} />}
    {dialog && dialog.kind === "recover" && <RecoverWizard Modal={Modal} ws={ws} wb={wb} instance={dialog.instance} slot={dialog.slot} onClose={() => setDialog(null)} onDetails={() => { setDialog(null); open({ tab: "program", instance: dialog.instance, slot: dialog.slot }); }} />}
    {dialog && dialog.kind === "versions" && <VersionsDialog Modal={Modal} ws={ws} wb={wb} instance={dialog.instance} slot={dialog.slot} view={dialog.view} onClose={() => setDialog(null)} />}
    {dialog && dialog.kind === "sheets" && data && <SheetsDialog Modal={Modal} ws={ws} wb={wb} instance={dialog.instance} slot={dialog.slot} dirty={dirty} onClose={() => setDialog(null)} onOpen={(id) => { setDialog(null); open({ tab: "sheet", id }); }} />}
    {tabMenu && <ContextMenu at={tabMenu.at} items={tabMenu.items} onClose={() => setTabMenu(null)} />}
    {dialog && dialog.kind === "template" && <TemplateDialog ws={ws} hass={hass} Modal={Modal} onClose={() => setDialog(null)} onCreate={async (req) => { const r = req.template ? (await ws({ type: "bas_wiresheet/create_from_template", template_id: req.template, sheet_id: req.id, name: req.name, values: req.values })).created : [(await ws({ type: "bas_wiresheet/save_draft", sheet: req.sheets[0], create: true })) && req.sheets[0].id]; setDialog(null); await reload(); open({ tab: "sheet", id: r[0] }, r[0]); }} />}
    {toast && <div className={`toast ${toast.kind}`}>{toast.msg}</div>}
  </div>;
}

/** Search over everything: programs, sheets, sections, equipment and points. */
function QuickOpen({ tree, refs, names, onClose, onGo }) {
  const [q, setQ] = useState(""), [at, setAt] = useState(0), box = useRef(null);
  const list = useMemo(() => {
    const words = q.toLowerCase().split(/\s+/).filter(Boolean), seen = new Set(), out = [];
    flatten(tree).forEach(({ node: n, path }) => { if (!n.go) return; const id = JSON.stringify(n.go), text = `${n.label} ${n.note || ""} ${n.search || ""} ${path.map((p) => p.label).join(" ")}`.toLowerCase(); if (seen.has(id) || !words.every((x) => text.includes(x)) || (!words.length && n.type === "block")) return; seen.add(id); out.push({ go: n.go, label: n.label, where: path.slice(0, -1).map((p) => p.label).join(" › "), type: n.type, rank: words.length && n.label.toLowerCase().startsWith(words[0]) ? 0 : n.type === "block" ? 2 : 1 }); });
    if (words.length) [...refs.values()].forEach((r) => { const name = pointText(names[`${r.instance}:${r.point}`]); if (words.every((x) => `${r.point} ${name} ${r.instance}`.toLowerCase().includes(x))) out.push({ go: { tab: "points", filter: r.point, instance: r.instance, point: r.point }, label: `${r.point}${name ? ` · ${name}` : ""}`, where: `Point of controller ${r.instance}: ${r.writers.length} writers, ${r.readers.length} readers`, type: "point", rank: r.point.toLowerCase() === words[0] ? 0 : 1 }); });
    return out.sort((a, b) => a.rank - b.rank).slice(0, 60);
  }, [q, tree, refs, names]);
  useEffect(() => { setAt(0); }, [q]); useEffect(() => { const el = box.current && box.current.querySelector(".on"); if (el) el.scrollIntoView({ block: "nearest" }); }, [at]);
  return <div className="modal-bg top" onMouseDown={(e) => e.target === e.currentTarget && onClose()}><div className="wb-quick" role="dialog" aria-label="Search" data-testid="quick">
    <input autoFocus value={q} onChange={(e) => setQ(e.target.value)} placeholder="Program, equipment, section, block, OUT3, controller number…" data-testid="quick-input" onKeyDown={(e) => { e.stopPropagation(); if (e.key === "Escape") onClose(); if (e.key === "ArrowDown") { e.preventDefault(); setAt(Math.min(list.length - 1, at + 1)); } if (e.key === "ArrowUp") { e.preventDefault(); setAt(Math.max(0, at - 1)); } if (e.key === "Enter" && list[at]) onGo(list[at].go); }} />
    <div ref={box}>{list.map((r, i) => <button key={i} className={i === at ? "on" : ""} onMouseEnter={() => setAt(i)} onClick={() => onGo(r.go)}><b>{r.label}</b><span>{r.where}</span><em>{r.type}</em></button>)}{!list.length && <div className="muted pad">Nothing found.</div>}</div></div></div>;
}
