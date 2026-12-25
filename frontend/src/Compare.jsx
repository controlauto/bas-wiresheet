// The sheets of one program slot side by side: which one shows what the controller holds, in what state each one is, and
// the differences between any two of them. Nothing here changes, merges or deletes a sheet.
import React, { useEffect, useMemo, useState } from "react";
import { Badge, Diff, MemoryBar } from "./ProjectViews.jsx";
import { authoritative, doubleNames, programRef, sheetBadges, verifyBadge } from "./project.js";
import { diffSheets } from "./revdiff.js";
import { lineDiff } from "./listing.js";
import { fmtTime } from "./model.js";

const short = (h) => (h ? h.slice(0, 12) : "—");
export function SheetsDialog({ Modal, ws, wb, instance, slot, dirty, onClose, onOpen }) {
  const program = wb.data.programs.find((p) => programRef(p.instance, p.slot) === programRef(instance, slot)) || null, index = useMemo(() => new Map(wb.data.sheets.map((s) => [s.id, s])), [wb.data]);
  const rows = wb.sheets.filter((s) => s.instance === instance && s.program === slot), main = authoritative(rows, index, program), twice = doubleNames(wb.sheets);
  const [a, setA] = useState((rows.find((s) => (index.get(s.id) || {}).kind === "documentation") || rows[0] || {}).id), [b, setB] = useState((rows.find((s) => s.id !== a) || rows[0] || {}).id), [got, setGot] = useState({}), [err, setErr] = useState(null);
  useEffect(() => { [a, b].filter((id) => id && !got[id]).forEach(async (id) => {
    try { const d = await ws({ type: "bas_wiresheet/get", sheet_id: id }), t3 = d.draft.t3000 || {}, origin = (t3.origin || {}).listing || "", build = t3.imported ? null : await ws({ type: "bas_wiresheet/t3_compile", sheet: d.draft }).catch(() => null);
      setGot((o) => ({ ...o, [id]: { sheet: d.draft, listing: build ? build.listing || "" : origin, bytes: build ? (build.size || {}).generated : (t3.origin || {}).bytes, logic: build ? build.logic : t3.logic, failed: build && !build.listing ? ((build.issues || []).find((i) => i.severity === "error") || {}).message || "It does not compile" : null } })); } catch (e) { setErr(e.message); } }); }, [a, b]); // eslint-disable-line
  const x = got[a], y = got[b], d = useMemo(() => (x && y && a !== b ? diffSheets(x.sheet, y.sheet, { ignorePositions: true }) : null), [x, y, a, b]), lines = useMemo(() => (x && y && x.listing && y.listing ? lineDiff(x.listing, y.listing) : null), [x, y]);
  const pick = (v, set, id) => <select value={v} onChange={(e) => set(e.target.value)} data-testid={id}>{rows.map((s) => <option key={s.id} value={s.id}>{s.name} [{s.id}]</option>)}</select>;
  const names = (l) => l.slice(0, 12).map((q) => q.label || q.ends).join(", ") + (l.length > 12 ? ` and ${l.length - 12} more` : "");
  return <Modal title={`Sheets of Controller ${instance} · PRG${slot}`} onClose={onClose}><div className="wide" data-testid="sheets-dialog">
    <div className="kv"><span>Shows what the controller holds</span><b data-testid="authoritative">{main.id ? `${rows.find((s) => s.id === main.id).name} [${main.id}]` : "None confirmed"}</b></div><div className="muted small">{main.why}.</div>
    {program && program.verification && <div className="row"><Badge b={verifyBadge(program.verification)} /><span className="muted small">{program.verification.reason}</span></div>}
    <table className="points"><thead><tr><th>Sheet</th><th>State</th><th>Changed</th><th>Original code</th><th /></tr></thead><tbody>{rows.map((s) => { const i = index.get(s.id) || {}; return <tr key={s.id} className={s.id === main.id ? "hit" : ""}><td>{s.name}<div className="mono small muted">{s.id}{twice.has(String(s.name).toLowerCase()) ? " · same name as another sheet" : ""}</div></td>
      <td>{sheetBadges(s, { info: i, program, dirty: dirty.has(s.id) }).map((q) => <Badge key={q.id} b={q} />)}</td><td className="small">{fmtTime(Date.parse(s.draft_updated_at))}<div className="muted">{s.draft_updated_by}{s.latest_revision ? ` · r${s.latest_revision}` : ""}</div></td><td className="mono small" title={i.origin ? `SHA-256 ${i.origin.sha256}` : undefined}>{i.origin ? <>{i.origin.bytes} bytes<div className="muted">{short(i.origin.sha256)}</div></> : "—"}</td><td><button className="btn sm" onClick={() => onOpen(s.id)}>Open</button></td></tr>; })}</tbody></table>
    {rows.length > 1 && <><h4>Compare</h4><div className="row">{pick(a, setA, "sheets-a")} with {pick(b, setB, "sheets-b")}</div>{err && <div className="errtxt">{err}</div>}
      {a === b ? <div className="muted">Choose two different sheets.</div> : !x || !y ? <div className="muted">Reading and compiling…</div> : <div data-testid="sheets-diff">
        {[x, y].map((q, i) => q.failed && <div key={i} className="warn-txt">{i ? "The second" : "The first"} sheet does not compile: {q.failed}</div>)}
        <div className="kv"><span>Logic</span><b className={x.logic && x.logic === y.logic ? "ok-txt" : ""} data-testid="sheets-logic">{!x.logic || !y.logic ? "Not known for both" : x.logic === y.logic ? "Equal: both do the same" : "Different"}</b></div>
        <div className="kv"><span>Memory</span><b>{x.bytes ?? "?"} → {y.bytes ?? "?"} bytes{x.bytes != null && y.bytes != null ? ` (${y.bytes - x.bytes > 0 ? "+" : ""}${y.bytes - x.bytes})` : ""}</b></div>{y.bytes != null && <MemoryBar used={y.bytes} small />}
        {[["Blocks added", d.blocks.added], ["Blocks removed", d.blocks.removed], ["Blocks changed", d.blocks.modified], ["Wires added", d.wires.added], ["Wires removed", d.wires.removed], ["Wires changed", d.wires.modified]].map(([t, l]) => <div key={t} className="kv"><span>{t}</span><b className="small">{l.length ? `${l.length}: ${names(l)}` : "0"}</b></div>)}
        {lines && <details open><summary>Control Basic</summary><Diff rows={lines} /></details>}</div>}</>}
    <p className="muted small">Sheets are only compared here. None is deleted, overwritten or merged.</p></div></Modal>;
}
