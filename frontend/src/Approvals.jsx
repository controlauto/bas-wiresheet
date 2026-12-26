// MCP Approvals: what an MCP client (for example Claude) asks to change. A person reviews the exact change and approves
// or rejects it here; the server accepts the decision only from an interactive Home Assistant session.
import React, { useEffect, useMemo, useRef, useState } from "react";
import { byState, changeRows, onlyTexts, remaining, renamed, title } from "./approvals.js";

const CHIP = { pending_approval: "dq", approved: "ok", applying: "unk", done: "ok", rejected: "unk", expired: "unk", stale: "unk" };
const OUTCOME = { verified: "ok-txt", partial: "warn-txt", failed: "errtxt", state_unknown: "errtxt" };
const json = (x) => <pre className="mono small" style={{ whiteSpace: "pre-wrap", margin: "4px 0" }}>{JSON.stringify(x, null, 2)}</pre>;
const ChangeTable = ({ rows }) => <table className="points" data-testid="approval-changes"><thead><tr><th>Point</th><th>Setting</th><th>Now</th><th>After</th></tr></thead><tbody>{rows.map((r) => <tr key={`${r.point}${r.field}`}><td className="mono">{r.point}</td><td>{r.field}</td><td className="mono">{r.from}</td><td className="mono"><b>{r.to}</b></td></tr>)}</tbody></table>;

function Change({ op }) {
  const rows = changeRows(op), { diff, listing, warnings, ...rest } = op.preview || {}, lines = Array.isArray(diff) ? diff : null;
  return <>
    {(warnings || []).map((w) => <div key={w} className="warn-txt" data-testid="approval-warning">{w}</div>)}
    {rows ? <ChangeTable rows={rows} /> : <><div className="small">Arguments</div>{json(op.arguments)}<div className="small">What will change</div>{json(diff && !lines ? { diff, ...rest } : rest)}</>}
    {lines && lines.length > 0 && <pre className="mono small diff">{lines.map((l, i) => <div key={i} className={l[0] === "+" ? "add" : l[0] === "-" ? "del" : l[0] === "@" ? "hunk" : ""}>{l}</div>)}</pre>}
    {listing && <details><summary className="small">Program listing</summary><pre className="mono small">{listing}</pre></details>}
    {rows && <details><summary className="small">Full request</summary>{json({ arguments: op.arguments, preview: op.preview })}</details>}
  </>;
}

export function Approvals({ hass, wb, onPending }) {
  const ws = (m) => hass.callWS(m);
  const [data, setData] = useState(null), [err, setErr] = useState(null), [busy, setBusy] = useState(false), [show, setShow] = useState("open"), [now, setNow] = useState(Date.now()), learnt = useRef(new Set());
  const load = () => ws({ type: "bas_wiresheet/mcp_approvals" }).then((r) => { setData({ ...r, at: Date.now() }); setErr(null); if (onPending) onPending(r.pending); }).catch((e) => setErr(e.message));
  useEffect(() => { load(); const h = setInterval(load, 5000), c = setInterval(() => setNow(Date.now()), 1000); return () => { clearInterval(h); clearInterval(c); }; }, []); // eslint-disable-line
  const ops = useMemo(() => byState(data ? data.operations : []), [data]);
  // a name that was written and read back is known at once, without asking the controller again
  // (requests that were finished before this page was opened only fill in names that are missing: others may be newer)
  useEffect(() => { if (!wb || !data) return; const l = learnt.current, first = !l.size; l.add("opened"); [...ops.done].reverse().forEach((op) => { const r = renamed(op); if (!r || l.has(op.operation_id)) return; l.add(op.operation_id); if (!first || !wb.short(r.instance, `${r.row.category}${r.row.index}`)) wb.learn(r.instance, [r.row]); }); }, [ops]); // eslint-disable-line
  const send = (op, approve) => ws({ type: "bas_wiresheet/mcp_decide", operation_id: op.operation_id, approve, fingerprint: op.fingerprint });
  const decide = async (op, approve) => { setBusy(true); setErr(null); try { await send(op, approve); } catch (e) { setErr(e.message); } await load(); setBusy(false); };
  const texts = ops.pending.filter(onlyTexts), list = show === "open" ? [...ops.pending, ...ops.waiting] : [...ops.pending, ...ops.waiting, ...ops.done];
  // each request is still approved on its own, with the fingerprint of the change listed here
  const all = async () => { setBusy(true); setErr(null); let bad = 0, why = ""; for (const op of texts) { try { await send(op, true); } catch (e) { bad++; why = e.message; } } await load(); if (bad) setErr(`${bad} of ${texts.length} were not approved: ${why}`); setBusy(false); };
  return (
    <div className="app" data-testid="approvals-view">
      <div className="xp-head"><div className="xp-title">MCP Approvals</div>
        <div className="seg" style={{ marginLeft: 12 }}>{[["open", `Open (${ops.pending.length + ops.waiting.length})`], ["all", "All"]].map(([k, l]) => <button key={k} className={`seg-b ${show === k ? "on" : ""}`} onClick={() => setShow(k)} data-testid={`approvals-${k}`}>{l}</button>)}</div>
        <span className="muted small">Nothing listed here is applied until you approve it; the client then applies it once, and the result is shown here.</span></div>
      {err && <div className="errtxt pad">{err}</div>}
      <div className="pad xp-scroll">
        {texts.length > 1 && <div className="box" data-testid="approval-group"><div className="box-h">{texts.length} requests change only names <span className="chip dq">pending approval</span></div>
          <div className="small muted">Labels and descriptions, listed below. Values, units and programs are not part of these requests. The first one expires in {remaining(Math.min(...texts.map((o) => o.expires_in_s)), data.at, now)}.</div>
          <ChangeTable rows={texts.flatMap((op) => changeRows(op).map((r) => ({ ...r, point: `${op.arguments.instance} ${r.point}` }))).sort((a, b) => a.point.localeCompare(b.point, "en", { numeric: true }))} />
          <div className="row" style={{ display: "flex", alignItems: "center", flexWrap: "wrap", gap: 8, marginTop: 6 }}><button className="btn primary" disabled={busy} onClick={all} data-testid="approval-approve-all">Approve These {texts.length} Name Changes</button><span className="muted small">Or decide one by one below.</span></div></div>}
        {data && !list.length && <div className="muted">{show === "open" ? "No request is waiting." : "No requests."}</div>}
        {list.map((op) => (
          <div key={op.operation_id} className="box" data-testid={`approval-${op.tool}`}>
            <div className="box-h">{title(op)} <span className={`chip ${CHIP[op.status] || "unk"}`}>{op.status.replace(/_/g, " ")}</span>
              {op.outcome && <span className={OUTCOME[op.outcome]}> {op.outcome.replace("_", " ")}</span>}</div>
            <div className="small muted">Requested by {op.requested_by}{op.approved_by ? ` · approved by ${op.approved_by}` : ""}{op.rejected_by ? ` · rejected by ${op.rejected_by}` : ""}
              {op.status === "pending_approval" ? <span data-testid="approval-left"> · expires in {remaining(op.expires_in_s, data.at, now)}</span> : op.status === "approved" ? ` · not applied yet: the client has ${remaining(op.expires_in_s, data.at, now)} to apply it` : ""}</div>
            <Change op={op} />
            {op.result && <details><summary className="small">Result</summary>{json(op.result)}</details>}
            {op.status === "pending_approval" && <div className="row" style={{ display: "flex", alignItems: "center", flexWrap: "wrap", gap: 8, marginTop: 6 }}>
              <button className="btn primary" disabled={busy} onClick={() => decide(op, true)} data-testid="approval-approve">Approve this change</button>
              <button className="btn" disabled={busy} onClick={() => decide(op, false)} data-testid="approval-reject">Reject</button>
            </div>}
          </div>
        ))}
      </div>
    </div>
  );
}
