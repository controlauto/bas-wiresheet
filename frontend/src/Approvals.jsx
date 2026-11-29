// MCP Approvals: what an MCP client (for example Claude) asks to change. A person reviews the exact change and approves
// or rejects it here; the server accepts the decision only from an interactive Home Assistant session.
import React, { useEffect, useState } from "react";

const CHIP = { pending_approval: "dq", approved: "ok", applying: "unk", done: "ok", rejected: "unk", expired: "unk", stale: "unk" };
const OUTCOME = { verified: "ok-txt", partial: "warn-txt", failed: "errtxt", state_unknown: "errtxt" };

function Preview({ preview }) {
  const { diff, listing, ...rest } = preview || {};
  const lines = Array.isArray(diff) ? diff : null;
  return (
    <>
      <pre className="mono small" style={{ whiteSpace: "pre-wrap", margin: "4px 0" }}>{JSON.stringify(diff && !lines ? { diff, ...rest } : rest, null, 2)}</pre>
      {lines && lines.length > 0 && <pre className="mono small diff">{lines.map((l, i) => <div key={i} className={l[0] === "+" ? "add" : l[0] === "-" ? "del" : l[0] === "@" ? "hunk" : ""}>{l}</div>)}</pre>}
      {listing && <details><summary className="small">Program listing</summary><pre className="mono small">{listing}</pre></details>}
    </>
  );
}

export function Approvals({ hass }) {
  const ws = (m) => hass.callWS(m);
  const [data, setData] = useState(null);
  const [err, setErr] = useState(null);
  const [busy, setBusy] = useState(false);
  const load = () => ws({ type: "bas_wiresheet/mcp_approvals" }).then((r) => { setData(r); setErr(null); }).catch((e) => setErr(e.message));
  useEffect(() => { load(); const h = setInterval(load, 5000); return () => clearInterval(h); }, []); // eslint-disable-line
  const decide = async (op, approve) => {
    setBusy(true); setErr(null);
    try { await ws({ type: "bas_wiresheet/mcp_decide", operation_id: op.operation_id, approve, fingerprint: op.fingerprint }); }
    catch (e) { setErr(e.message); }
    await load(); setBusy(false);
  };
  return (
    <div className="app" data-testid="approvals-view">
      <div className="xp-head"><div className="xp-title">MCP Approvals</div>
        <span className="muted small">Nothing listed here is applied until you approve it; the client then applies it once, and the result is shown here.</span></div>
      {err && <div className="errtxt pad">{err}</div>}
      <div className="pad xp-scroll">
        {data && !data.operations.length && <div className="muted">No requests.</div>}
        {data && data.operations.map((op) => (
          <div key={op.operation_id} className="box" data-testid={`approval-${op.tool}`}>
            <div className="box-h">{op.tool.replace(/_/g, " ")} · {op.target} <span className={`chip ${CHIP[op.status] || "unk"}`}>{op.status.replace(/_/g, " ")}</span>
              {op.outcome && <span className={OUTCOME[op.outcome]}> {op.outcome.replace("_", " ")}</span>}</div>
            <div className="small muted">Requested by {op.requested_by}{op.approved_by ? ` · approved by ${op.approved_by}` : ""}{op.rejected_by ? ` · rejected by ${op.rejected_by}` : ""}
              {op.status === "pending_approval" ? ` · expires in ${Math.round(op.expires_in_s / 60)} min` : ""}</div>
            <div className="small">Arguments</div>
            <pre className="mono small" style={{ whiteSpace: "pre-wrap", margin: "4px 0" }}>{JSON.stringify(op.arguments, null, 2)}</pre>
            <div className="small">What will change</div>
            <Preview preview={op.preview} />
            {op.result && <details><summary className="small">Result</summary><pre className="mono small">{JSON.stringify(op.result, null, 2)}</pre></details>}
            {op.status === "pending_approval" && <div className="row">
              <button className="btn primary" disabled={busy} onClick={() => decide(op, true)} data-testid="approval-approve">Approve this change</button>
              <button className="btn" disabled={busy} onClick={() => decide(op, false)} data-testid="approval-reject">Reject</button>
            </div>}
          </div>
        ))}
      </div>
    </div>
  );
}
