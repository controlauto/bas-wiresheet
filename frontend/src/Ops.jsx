// Operator tools: slot reconciliation, Find Sheet and the draft-conflict prompt.
import React, { useEffect, useMemo, useState } from "react";
import { FILTERS, findSheets, sheetStates, slotSummary } from "./findsheet.js";
import { diffSheets, fmtValue } from "./revdiff.js";

// ---- 1. Reconcile Controller Slot: which sheet owns a program slot (Wire Sheet records only) ----
export function ReconcileDialog({ ws, Modal, instance, slot, onClose, onDone }) {
  const [plan, setPlan] = useState(null);
  const [err, setErr] = useState(null);
  const [busy, setBusy] = useState(true);
  const [done, setDone] = useState(null);
  const preview = async () => {
    setBusy(true); setErr(null); setPlan(null);
    try { setPlan(await ws({ type: "bas_wiresheet/t3_reconcile_preview", instance, slot })); } catch (e) { setErr(e.message); }
    setBusy(false);
  };
  useEffect(() => { preview(); }, []); // eslint-disable-line
  const apply = async () => {
    setBusy(true); setErr(null);
    try { setDone(await ws({ type: "bas_wiresheet/t3_reconcile_apply", token: plan.token })); await onDone(); } catch (e) { setErr(e.message); }
    setBusy(false);
  };
  return (
    <Modal title={`Reconcile Controller ${instance} · Program ${slot}`} onClose={onClose}
      actions={plan && plan.token && !done && <button className="btn primary" disabled={busy} onClick={apply} data-testid="reconcile-apply">{plan.decision === "clear_uncertain" ? "Mark as Not Loaded" : plan.decision === "confirm" ? `Confirm ${plan.keep}` : `Keep ${plan.keep} · Mark Others Superseded`}</button>}>
      <p className="muted small">Reads the program in the slot and compares its logic with the revisions each sheet recorded as deployed.
        Applying changes the Wire Sheet records only: the controller program is not written, started, stopped, restored or erased.</p>
      {busy && !plan && <div className="muted">Reading the controller…</div>}
      {err && <div className="errtxt" data-testid="reconcile-error">{err}</div>}
      {plan && <div data-testid="reconcile-plan">
        <div className="kv"><span>Program in the slot</span><b>{plan.slot.empty ? "Empty" : `${plan.slot.used} bytes · ${plan.slot.on ? "running" : "stopped"}`}</b></div>
        <table className="tbl small">
          <thead><tr><th>Sheet</th><th>Recorded</th><th>Matches the slot</th><th>Result</th></tr></thead>
          <tbody>{plan.candidates.map((c) => (
            <tr key={c.sheet_id} data-testid={`reconcile-row-${c.sheet_id}`}>
              <td>{c.name} <span className="mono muted">{c.sheet_id}</span></td>
              <td>{c.rev == null ? "No revision" : `r${c.rev}`} · {c.status}</td>
              <td>{c.matches ? <span className="ok-txt">Yes</span> : c.logic ? "No" : "Unknown (no logic recorded)"}</td>
              <td>{plan.keep === c.sheet_id ? <b>Keep</b> : plan.supersede.includes(c.sheet_id) ? "Superseded" : (plan.clear || []).includes(c.sheet_id) ? "Not loaded" : "Pending"}</td>
            </tr>))}</tbody>
        </table>
        <div className={plan.decision === "keep_one" || plan.decision === "confirm" ? "ok-txt" : "warn-txt"} data-testid="reconcile-reason">{plan.reason}</div>
        {plan.decision === "pending" && <p className="muted small">Nothing is changed. Send the sheet that should own this program again, or use
          Remove from Controller; the verified deployment then becomes the only active one.</p>}
      </div>}
      {done && <div className="ok-txt" data-testid="reconcile-done">{(done.cleared || []).length ? `Marked as not loaded: ${done.cleared.join(", ")}.` : `Kept ${done.kept}. Superseded: ${done.superseded.join(", ") || "none"}.`} History and revisions are kept.</div>}
    </Modal>
  );
}

// ---- 3. Find Sheet ----
export function FindSheetDialog({ ws, Modal, onClose, onOpen, onReconcile }) {
  const [rows, setRows] = useState(null);
  const [q, setQ] = useState("");
  const [filters, setFilters] = useState([]);
  const [err, setErr] = useState(null);
  useEffect(() => { ws({ type: "bas_wiresheet/list" }).then((r) => setRows(r.sheets)).catch((e) => setErr(e.message)); }, []); // eslint-disable-line
  const found = useMemo(() => (rows ? findSheets(rows, q, filters) : []), [rows, q, filters]);
  const toggle = (f) => setFilters((x) => (x.includes(f) ? x.filter((y) => y !== f) : [...x, f]));
  return (
    <Modal title="Find Sheet" onClose={onClose}>
      <input className="field-in" autoFocus placeholder="Name, BACnet instance, program (P15) or instance:program (10:14)" value={q}
        onChange={(e) => setQ(e.target.value)} data-testid="find-query" />
      <div className="row" style={{ margin: "6px 0" }}>
        {FILTERS.map((f) => <button key={f} className={`chip ${filters.includes(f) ? "ok" : ""}`} onClick={() => toggle(f)} data-testid={`find-filter-${f}`}>{f}</button>)}
        <span className="muted small">{rows ? `${found.length} of ${rows.length}` : ""}</span>
      </div>
      {err && <div className="errtxt">{err}</div>}
      {!rows && !err && <div className="muted">Loading…</div>}
      {rows && <table className="tbl small" data-testid="find-results">
        <thead><tr><th>Sheet</th><th>Controller</th><th>Draft</th><th>Saved</th><th>Slot (recorded by Wire Sheet)</th><th>Controller (last read)</th><th /></tr></thead>
        <tbody>{found.map((r) => {
          const st = sheetStates(r);
          return (
            <tr key={r.id} data-testid={`find-row-${r.id}`}>
              <td><a href="#" onClick={(e) => { e.preventDefault(); onOpen(r.id); }}>{r.name}</a> <span className="mono muted">{r.id}</span></td>
              <td className="mono">{r.instance != null ? `${r.instance} · P${r.program}` : "Monitoring"}</td>
              <td>{st.has("Draft") ? <span className="chip unk">{r.latest_revision === null ? "Not saved" : "Modified"}</span> : <span className="muted">Saved</span>}</td>
              <td>{r.latest_revision === null ? "—" : `r${r.latest_revision}`}</td>
              <td>{(r.slots || []).length ? r.slots.map((s) => <div key={s.target}>{slotSummary(s).recorded}{s.conflict && <span className="chip bad" style={{ marginLeft: 4 }}>Conflict</span>}</div>) : <span className="muted">Not on a controller</span>}</td>
              <td>{(r.slots || []).map((s) => { const v = slotSummary(s); return <div key={s.target} className={v.mismatch ? "warn-txt" : ""}>{v.verified}</div>; })}</td>
              <td>{(r.slots || []).filter((s) => s.conflict).map((s) => <button key={s.target} className="btn sm" onClick={() => onReconcile(s.target)} data-testid={`find-reconcile-${r.id}`}>Reconcile…</button>)}</td>
            </tr>);
        })}</tbody>
      </table>}
    </Modal>
  );
}

// ---- 4. Draft changed elsewhere ----
export function DraftConflictDialog({ Modal, message, onReload, onSaveCopy, onClose }) {
  const [id, setId] = useState("");
  const [name, setName] = useState("");
  const [err, setErr] = useState(null);
  return (
    <Modal title="Draft Changed Elsewhere" onClose={onClose}>
      <div className="warn-txt" data-testid="draft-conflict">{message}</div>
      <p className="small">Your changes are still here, not saved. Choose what to do:</p>
      <div className="row"><button className="btn" onClick={onClose} data-testid="conflict-keep">Keep Editing</button>
        <button className="btn danger" onClick={onReload} data-testid="conflict-reload">Reload (discard my changes)</button></div>
      <hr />
      <div className="small">Save my changes as a new sheet:</div>
      <div className="row">
        <input className="field-in" placeholder="new-sheet-id" value={id} onChange={(e) => setId(e.target.value.trim())} data-testid="conflict-copy-id" />
        <input className="field-in" placeholder="Name" value={name} onChange={(e) => setName(e.target.value)} />
        <button className="btn primary" disabled={!/^[A-Za-z0-9_-]{1,64}$/.test(id)} data-testid="conflict-copy"
          onClick={async () => { try { setErr(null); await onSaveCopy(id, name.trim() || id); } catch (e) { setErr(e.message); } }}>Save as Copy</button>
      </div>
      {err && <div className="errtxt">{err}</div>}
    </Modal>
  );
}

export const isDraftConflict = (e) => !!e && (e.code === "draft_conflict" || /was changed by .* \(version \d+, you edited version \d+\)/.test(e.message || ""));

// ---- 5. Compare Sheet Revisions (Wire Sheet design; the Control Basic diff against the controller stays in Send) ----
export function CompareDialog({ ws, Modal, sheetId, revisions, onClose, onLocate }) {
  const revs = revisions.map((r) => r.rev);
  const [a, setA] = useState(revs.length > 1 ? revs[revs.length - 2] : revs[0]);
  const [b, setB] = useState(revs[revs.length - 1]);
  const [ignorePos, setIgnorePos] = useState(true);
  const [sheets, setSheets] = useState({});
  const [err, setErr] = useState(null);
  const [note, setNote] = useState(null);
  useEffect(() => {
    [a, b].filter((r) => r && !sheets[r]).forEach((r) => ws({ type: "bas_wiresheet/get", sheet_id: sheetId, revision: r })
      .then((d) => setSheets((x) => ({ ...x, [r]: d.revision_sheet }))).catch((e) => setErr(e.message)));
  }, [a, b]); // eslint-disable-line
  const d = useMemo(() => (sheets[a] && sheets[b] ? diffSheets(sheets[a], sheets[b], { ignorePositions: ignorePos }) : null), [sheets, a, b, ignorePos]);
  const locate = (kind, id) => { setNote(onLocate(kind, id) ? null : `${id} is not in the sheet open on the canvas`); };
  const Item = ({ kind, id, children, tag }) => (
    <li data-testid={`cmp-${tag}-${id}`}>{children} <button className="btn sm" onClick={() => locate(kind, id)}>Locate</button></li>);
  const sel = (v, set, t) => <select value={v} onChange={(e) => set(Number(e.target.value))} data-testid={t}>{revs.map((r) => <option key={r} value={r}>r{r}</option>)}</select>;
  return (
    <Modal title="Compare Revisions" onClose={onClose}>
      <div className="row">From {sel(a, setA, "cmp-a")} to {sel(b, setB, "cmp-b")}
        <label className="small"><input type="checkbox" checked={ignorePos} onChange={(e) => setIgnorePos(e.target.checked)} data-testid="cmp-ignore-pos" /> Ignore canvas positions</label></div>
      {err && <div className="errtxt">{err}</div>}
      {note && <div className="muted small">{note}</div>}
      {!d && !err && <div className="muted">Loading revisions…</div>}
      {d && <div data-testid="cmp-result" className="small">
        {d.count === 0 && <div className="ok-txt">No differences{ignorePos ? " (canvas positions ignored)" : ""}.</div>}
        {d.settings.length > 0 && <><b>Sheet settings</b><ul>{d.settings.map((c) => <li key={c.field}>{c.field}: {fmtValue(c.from)} → {fmtValue(c.to)}</li>)}</ul></>}
        {d.blocks.added.length > 0 && <><b className="ok-txt">Blocks added</b><ul>{d.blocks.added.map((x) => <Item key={x.id} kind="block" id={x.id} tag="add">{x.label} <span className="muted">{x.type}</span></Item>)}</ul></>}
        {d.blocks.removed.length > 0 && <><b className="errtxt">Blocks removed</b><ul>{d.blocks.removed.map((x) => <Item key={x.id} kind="block" id={x.id} tag="del">{x.label} <span className="muted">{x.type}</span></Item>)}</ul></>}
        {d.blocks.modified.length > 0 && <><b className="warn-txt">Blocks changed</b><ul>{d.blocks.modified.map((x) => (
          <Item key={x.id} kind="block" id={x.id} tag="mod">{x.label} <span className="muted">{x.type}</span>
            <ul>{x.changes.map((c) => <li key={c.field} className="mono">{c.field}: {fmtValue(c.from)} → {fmtValue(c.to)}</li>)}</ul></Item>))}</ul></>}
        {d.wires.added.length > 0 && <><b className="ok-txt">Wires added</b><ul>{d.wires.added.map((w) => <Item key={w.id} kind="wire" id={w.id} tag="wadd"><span className="mono">{w.ends}</span></Item>)}</ul></>}
        {d.wires.removed.length > 0 && <><b className="errtxt">Wires removed</b><ul>{d.wires.removed.map((w) => <Item key={w.id} kind="wire" id={w.id} tag="wdel"><span className="mono">{w.ends}</span></Item>)}</ul></>}
        {d.wires.modified.length > 0 && <><b className="warn-txt">Wires changed</b><ul>{d.wires.modified.map((w) => (
          <Item key={w.id} kind="wire" id={w.id} tag="wmod"><span className="mono">{w.id}</span> {w.changes.map((c) => `${c.field}: ${fmtValue(c.from)} → ${fmtValue(c.to)}`).join("; ")}</Item>))}</ul></>}
      </div>}
      <p className="muted small">Compares saved Wire Sheet revisions. The Control Basic difference against the controller is shown by Send to Controller.</p>
    </Modal>
  );
}

// ---- 7. Expose HVAC parameters to Home Assistant ----
const STATUS_CLS = { pending_assignment: "unk", needs_deploy: "unk", needs_init: "bad", available: "ok" };
export function ExposeDialog({ ws, Modal, sheet, block, def, dirty, onApply, onSend, onClose }) {
  const params = def.params.filter((p) => p.ha);
  const [rows, setRows] = useState(() => Object.fromEntries(params.map((p) => {
    const e = (block.expose || {})[p.id];
    return [p.id, { mode: e ? (e.mode === "adjustable" && p.ha.mode === "adjustable" ? "adjustable" : "read_only") : "off", var: (e && e.var) || "" }];
  })));
  const [status, setStatus] = useState(null);
  const [err, setErr] = useState(null);
  const [busy, setBusy] = useState(false);
  const [typed, setTyped] = useState("");
  const [setVals, setSetVals] = useState({});
  const expose = () => Object.fromEntries(Object.entries(rows).filter(([, r]) => r.mode !== "off").map(([pid, r]) => [pid, { mode: r.mode, var: r.var || null }]));
  const local = useMemo(() => ({ ...sheet, blocks: sheet.blocks.map((b) => (b.id === block.id ? { ...b, expose: expose() } : b)) }), [rows]); // eslint-disable-line
  const act = async (fn) => { setBusy(true); setErr(null); try { await fn(); } catch (e) { setErr(e.message); } setBusy(false); };
  const refresh = () => act(async () => setStatus(await ws({ type: "bas_wiresheet/t3_expose_status", sheet: local })));
  useEffect(() => { refresh(); }, []); // eslint-disable-line
  const st = (pid) => status && status.items.find((x) => x.block === block.id && x.param === pid);
  const changed = JSON.stringify(expose()) !== JSON.stringify(block.expose || {});
  const missing = Object.entries(rows).filter(([, r]) => r.mode !== "off" && !r.var).map(([pid]) => pid);
  const assign = () => act(async () => {
    const r = await ws({ type: "bas_wiresheet/t3_expose_assign", sheet: local, count: missing.length });
    setRows((x) => { const y = { ...x }; missing.forEach((pid, i) => { y[pid] = { ...y[pid], var: r.vars[i] }; }); return y; });
  });
  const needInit = (status ? status.items : []).filter((x) => x.block === block.id && x.status === "needs_init");
  const init = () => act(async () => {
    const r = await ws({ type: "bas_wiresheet/t3_expose_init", sheet_id: sheet.id, keys: needInit.map((x) => x.key), confirm: typed });
    if (r.refused.length) setErr(r.refused.map((x) => `${x.key.split(":").pop()}: ${x.reason}`).join("; "));
    setTyped(""); setStatus(await ws({ type: "bas_wiresheet/t3_expose_status", sheet: local }));
  });
  const adjust = (x) => act(async () => {
    await ws({ type: "bas_wiresheet/t3_expose_set", key: x.key, value: Number(setVals[x.param]) });
    setStatus(await ws({ type: "bas_wiresheet/t3_expose_status", sheet: local }));
  });
  return (
    <Modal title={`Expose to Home Assistant · ${block.label || def.label}`} onClose={onClose}>
      <p className="muted small">The program keeps running in the controller on its own. An adjustable parameter is read by the program from its own VAR;
        Home Assistant only changes that VAR (written and read back, never recompiled). Read-only parameters are published by the program.
        Interlock and safety parameters can only be read.</p>
      {err && <div className="errtxt" data-testid="expose-error">{err}</div>}
      {status && status.read_error && <div className="warn-txt">Current values could not be read: {status.read_error}</div>}
      <table className="tbl small" data-testid="expose-table">
        <thead><tr><th>Parameter</th><th>Limits</th><th>Expose as</th><th>VAR</th><th>Status</th><th>Controller value</th><th>Entity</th></tr></thead>
        <tbody>{params.map((p) => {
          const r = rows[p.id], s = st(p.id);
          return (
            <tr key={p.id} data-testid={`expose-row-${p.id}`}>
              <td>{p.label}<div className="muted">design {String((block.params || {})[p.id] ?? p.default)} {p.ha.unit}</div></td>
              <td className="mono">{p.ha.mode === "adjustable" ? `${p.ha.min} … ${p.ha.max} · step ${p.ha.step}` : "read only"}</td>
              <td><select value={r.mode} onChange={(e) => setRows((x) => ({ ...x, [p.id]: { ...x[p.id], mode: e.target.value } }))} data-testid={`expose-mode-${p.id}`}>
                <option value="off">Not exposed</option><option value="read_only">Read Only</option>
                {p.ha.mode === "adjustable" && <option value="adjustable">Adjustable</option>}</select></td>
              <td className="mono">{r.mode === "off" ? "—" : r.var || <span className="muted">not assigned</span>}</td>
              <td>{r.mode === "off" ? "—" : s && !changed ? <span className={`chip ${STATUS_CLS[s.status]}`} data-testid={`expose-status-${p.id}`}>{s.status_text}</span>
                : <span className="chip unk">{r.var ? "Apply to the draft" : "Pending VAR assignment"}</span>}</td>
              <td className="mono">{s && s.value != null ? `${s.value} ${p.ha.unit}` : "—"}
                {s && s.status === "available" && s.mode === "adjustable" && <div className="row">
                  <input className="field-in sm" style={{ width: 70 }} value={setVals[p.id] ?? ""} placeholder={String(s.value ?? "")}
                    onChange={(e) => setSetVals((x) => ({ ...x, [p.id]: e.target.value }))} data-testid={`expose-set-${p.id}`} />
                  <button className="btn xs" disabled={busy || setVals[p.id] === undefined || setVals[p.id] === ""} onClick={() => adjust(s)} data-testid={`expose-apply-${p.id}`}>Set</button></div>}</td>
              <td className="mono small">{s && !changed ? s.entity_id : "—"}</td>
            </tr>);
        })}</tbody>
      </table>
      <div className="row" style={{ marginTop: 8 }}>
        <button className="btn" disabled={busy || !missing.length} onClick={assign} data-testid="expose-assign" title="Reads the 16 programs of the controller (read only) and picks VARs no program uses">Assign VARs ({missing.length})</button>
        <button className="btn primary" disabled={busy || !changed} onClick={() => { onApply(expose()); onClose(); }} data-testid="expose-apply-draft">Apply to Draft</button>
        <button className="btn" disabled={busy} onClick={refresh}>Refresh</button>
      </div>
      {needInit.length > 0 && !changed && <div className="box" data-testid="expose-init-box">
        <div className="warn-txt small">These VARs are new and do not hold a valid value yet. Initialize them with the design value before sending:
          {needInit.map((x) => ` ${x.var} (${x.param_label} = ${x.design_value})`).join(",")}.</div>
        {dirty ? <div className="muted small">Save the draft first: initialization uses the saved draft.</div> : <div className="row">
          <label className="field"><span>Type <b className="mono">INITIALIZE</b></span><input data-confirm value={typed} onChange={(e) => setTyped(e.target.value)} /></label>
          <button className="btn danger" disabled={busy || typed !== "INITIALIZE"} onClick={init} data-testid="expose-init">Initialize VARs</button></div>}
      </div>}
      {status && !changed && status.items.some((x) => x.block === block.id && x.status === "needs_deploy") && <div className="row">
        <span className="muted small">Ready: the program uses these VARs once this sheet is sent.</span>
        <button className="btn" onClick={onSend} data-testid="expose-send">Send to Controller…</button></div>}
    </Modal>
  );
}
