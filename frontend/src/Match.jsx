// Does the controller run the program this sheet shows? Read only: one program read when the sheet is opened or saved.
import React, { useCallback, useEffect, useRef, useState } from "react";
import { fmtTime } from "./model.js";

const TEXT = {
  reading: ["", "Checking controller…"], same: ["ok", "Same as controller"], stopped: ["warn", "Same as controller · stopped"], different: ["bad", "Different from controller"],
  empty: ["warn", "Not on the controller"], inconsistent: ["bad", "Inconsistent readback"], unread: ["unk", "Controller not read"], unknown: ["unk", "Cannot compare yet"],
};

export function matchState(want, r) {
  if (r.readback === "inconsistent") return "inconsistent"; // a size but no code: not an empty slot
  if (!r.used) return "empty";
  if (!want) return "unknown";
  return r.logic !== want ? "different" : r.on ? "same" : "stopped";
}

export function useControllerMatch({ ws, sheet, meta, imported, version, opened, dirty }) {
  const [state, setState] = useState(null);
  const [again, setAgain] = useState(0);
  const latest = useRef(null);
  latest.current = sheet;
  const t3 = meta && meta.mode === "t3000" && meta.t3000, inst = t3 ? t3.device_instance : null, slot = t3 ? t3.program_slot : null;
  const logic = imported && t3 ? t3.logic : null;
  useEffect(() => {
    setState(null);
    if (!opened || inst === null || inst === undefined || !slot || version === null) return undefined;
    let stop = false, timer = null, tries = 0;
    const put = (x) => { if (!stop) setState(x); };
    const go = async () => {
      put({ kind: "reading" });
      try {
        let want = logic, why = null;
        if (!imported) { const b = await ws({ type: "bas_wiresheet/t3_compile", sheet: latest.current }).catch((e) => ({ error: e.message })); want = b.logic || null; if (!want) why = b.error || ((b.issues || []).find((i) => i.severity === "error") || {}).message || "The sheet does not compile"; }
        if (stop) return;
        const r = await ws({ type: "bas_wiresheet/t3_program_state", instance: inst, slot, background: true });
        put({ kind: matchState(want, r), at: r.read_at, on: r.on, used: r.used, sha: r.sha256, why });
      } catch (e) {
        if (stop) return;
        if (/busy/i.test(e.message) && tries++ < 4) timer = setTimeout(go, 4000); // the controller answers one request at a time
        else put({ kind: "unread", why: e.message });
      }
    };
    timer = setTimeout(go, 600); // sheets opened one after the other: only the last one is read
    return () => { stop = true; clearTimeout(timer); };
  }, [opened, inst, slot, version, logic, imported, again, ws]);
  const check = useCallback(() => setAgain((n) => n + 1), []);
  return state && { ...state, dirty, check, instance: inst, slot };
}

export function ControllerMatch({ match, onOpen }) {
  if (!match) return null;
  const [cls, text] = TEXT[match.kind];
  return <button className={`badge match ${cls}`} onClick={onOpen} data-testid="controller-match" data-state={match.kind} title={`Controller ${match.instance} · Program ${match.slot}. Click for details`}>{text}{match.dirty && match.kind !== "reading" ? " *" : ""}</button>;
}

export function MatchDialog({ Modal, ws, match, imported, editor, dirty, canSend, onSend, onImported, onClose }) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState(null);
  if (!match) return null;
  const read = async () => { setBusy(true); setErr(null); try { const r = await ws({ type: "bas_wiresheet/t3_program_to_sheet", instance: match.instance, slot: match.slot }); await onImported(r.sheet_id); } catch (e) { setErr(e.message); setBusy(false); } };
  const what = {
    reading: "Reading the program from the controller…",
    same: "The controller runs exactly the logic this sheet shows.",
    stopped: "The controller holds exactly the logic this sheet shows, but the program is stopped.",
    different: imported ? "The program on the controller was changed after this sheet was made. The sheet shows the earlier program." : "The controller holds another program than the one this sheet compiles to: the sheet was changed and not sent, or the program was changed elsewhere.",
    inconsistent: "The controller reports a size for this program, but its code reads empty. This is not proof of an empty slot: nothing is replaced or reconciled until a verified read. The last good copy is kept.",
    empty: "This program slot is empty on the controller.",
    unread: "The controller did not answer, so it is not known whether it runs this program.",
    unknown: "The controller was read, but this sheet gives no program to compare it with.",
  }[match.kind];
  return (
    <Modal title="Sheet and Controller" onClose={onClose}>
      <div data-testid="match-dialog">
        <p>{what}</p>
        <div className="kv"><span>Controller</span><b>{match.instance} · Program {match.slot}</b></div>
        {match.at && <div className="kv"><span>Read</span><b>{fmtTime(match.at)}</b></div>}
        {match.used !== undefined && <div className="kv"><span>On the controller</span><b>{match.used ? `${match.used} bytes, ${match.on ? "running" : "stopped"}` : "Empty"}</b></div>}
        {match.why && <div className="warn-txt small">{match.why}</div>}
        {dirty && <div className="warn-txt small">Changes since the last save are not part of this check.</div>}
        {err && <div className="errtxt">{err}</div>}
        <div className="row">
          <button className="btn" disabled={busy || match.kind === "reading"} onClick={match.check} data-testid="match-check">Check Again</button>
          {editor && imported && match.kind === "different" && <button className="btn primary" disabled={busy} onClick={read} data-testid="match-read">{busy ? "Reading…" : "Open the Current Program"}</button>}
          {editor && !imported && ["different", "empty"].includes(match.kind) && <button className="btn" disabled={!canSend} onClick={onSend} data-testid="match-send">See the Difference…</button>}
        </div>
        <p className="muted small">{editor && imported && match.kind === "different" ? "Open the Current Program makes a new sheet; this one is kept. " : ""}{!imported && ["different", "empty"].includes(match.kind) ? "See the Difference opens the Send to Controller preview: nothing is written until you confirm there. " : ""}This check only reads.</p>
      </div>
    </Modal>
  );
}
