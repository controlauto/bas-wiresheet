// Recover Last Good Program: the warning on a program's page, the stored copies, the five-step wizard and the Program
// Recovery Center. Reading and comparing change nothing; only the last button of the wizard writes, one program.
import React, { useCallback, useEffect, useMemo, useState } from "react";
import { fmtTime } from "./model.js";
import { lineDiff } from "./listing.js";
import { typedOk } from "./confirm.js";
import { downloadBase64 } from "./Extras.jsx";
import { listed } from "./names.js";
import { LineNames } from "./ProjectViews.jsx";
import { Mark } from "./Tree.jsx";
import { FILTERS, RECOVERY_TEXT, STEPS, counts, filterRows, marks, needsRecovery, reach, running, versionNote } from "./programRecovery.js";

const T = "bas_wiresheet/", when = (at) => (at ? fmtTime(typeof at === "number" ? at : Date.parse(at)) : "—"), size = (n) => (n == null ? "Not known" : `${n} bytes`), short = (h) => (h ? h.slice(0, 16) : "—");
const Marks = ({ r }) => marks(r).map((m) => <Mark key={m.id} m={{ ...m, text: m.label }} />);
const Lines = ({ text, short }) => <pre className="lst rc-lst">{text.split(/\r?\n/).filter(Boolean).map((l, i) => <div key={i}>{l}<LineNames line={l} short={short} /></div>)}</pre>;
const Changes = ({ rows }) => <pre className="diff rc-lst" data-testid="rc-diff">{rows.map((r, i) => <div key={i} className={r.t === "+" ? "add" : r.t === "-" ? "del" : ""}>{r.t} {r.s}</div>)}</pre>;
const Checks = ({ list, testid }) => <div className="rc-checks" data-testid={testid}>{list.map((c) => <div key={c.key} className={`chk-r ${{ pass: "ok", warning: "warn", fail: "bad" }[c.result]}`} data-testid={`rc-check-${c.key}`} data-result={c.result}><i>{{ pass: "✓", warning: "!", fail: "✖" }[c.result]}</i><div><b>{c.label}</b><div className="muted small">{c.detail}</div></div></div>)}</div>;
const KV = ({ rows }) => <div className="kv2">{rows.map(([k, v]) => <React.Fragment key={k}><span>{k}</span><b>{v}</b></React.Fragment>)}</div>;

export async function exportCopies(ws, instance, slot) { const r = await ws({ type: `${T}recovery_export`, instance, ...(slot ? { slot } : {}) }); downloadBase64(r.filename, r.zip_b64, "application/zip"); return r; }
const identity = (r) => [["Controller", r.controller], ["Device instance", r.instance], ["Program", `PRG${r.slot}`], ["Description", r.description || "Unnamed program"]];
const facts = (r) => [["Size the controller reports", size(r.reported_size)], ["Code that can be read", size(r.code_size)], ["Last successful read", when(r.last_good_read_at)],
  ["Last good copy", r.last_good ? `${when(r.last_good.at)} · ${size(r.last_good.used)}` : "None stored"], ["Logic verification", r.last_good ? (r.logic_verified ? `Digest matches · SHA-256 ${short(r.last_good.sha256)}` : "Not verified") : "—"],
  ["Recovery eligibility", r.eligibility.eligible ? "Ready" : r.eligibility.reason], ["Execution", running(r)], ["Recovery", RECOVERY_TEXT[r.recovery] || r.recovery]];

/** The state of one slot, from stored records. `again` reads the records again (no controller). */
function useProgram(ws, instance, slot, dep) {
  const [row, setRow] = useState(null), [err, setErr] = useState(null);
  const again = useCallback(async () => { try { const r = (await ws({ type: `${T}recovery_status`, instance, slot })).programs[0] || null; setRow(r); setErr(null); return r; } catch (e) { setErr(e.message); return null; } }, [ws, instance, slot]);
  useEffect(() => { again(); }, [again, dep]);
  return [row, again, err];
}

/** On the page of a program: a warning with what to do while its code is missing, and a quiet line otherwise. */
export function RecoveryBanner({ ws, wb, instance, slot, editor, lost, notify }) {
  const [row, again, bad] = useProgram(ws, instance, slot, wb.data), [check, setCheck] = useState(null), [busy, setBusy] = useState(""), [err, setErr] = useState(null);
  const run = async (what, fn) => { setBusy(what); setErr(null); try { await fn(); } catch (e) { setErr(e.message); } setBusy(""); };
  const read = () => run("read", async () => { try { setCheck(await ws({ type: `${T}t3_readback_check`, instance, slot })); } finally { await again(); await wb.reload(); } });
  const save = () => run("export", async () => { const r = await exportCopies(ws, instance, slot); notify(`${r.copies} stored ${r.copies === 1 ? "copy" : "copies"} exported`); });
  const buttons = <div className="row">
    <button className="btn" disabled={!!busy || !editor} onClick={read} title="Reads the size and the code three times, two seconds apart. Read only" data-testid="check-readback">{busy === "read" ? "Reading 3 times…" : "Check Readback"}</button>
    <button className="btn" disabled={!row || !row.last_good} onClick={() => wb.showVersions(instance, slot, "listing")} data-testid="view-last-good">View Last Good Copy</button>
    <button className="btn" onClick={() => wb.showVersions(instance, slot, "compare")} data-testid="compare-versions">Compare Versions</button>
    {(lost || needsRecovery(row)) && <button className="btn primary" disabled={!editor || !row || !row.available} title={!row ? "" : row.available ? "Opens the recovery steps. Nothing is written until the last one" : row.eligibility.reason} onClick={() => wb.recover(instance, slot)} data-testid="recover-open">Recover Last Good Program…</button>}
    <button className="btn" disabled={!!busy || !row || !row.last_good} onClick={save} data-testid="export-recovery">{busy === "export" ? "Preparing…" : "Export Recovery Backup"}</button></div>;
  const notes = <>{check && <div className={`eq-note ${check.state === "populated" ? "ok" : ""}`} data-testid="readback-result">{check.message}.</div>}{(err || bad) && <div className="errtxt" data-testid="recovery-error">{err || bad}</div>}</>;
  if (!lost && !needsRecovery(row)) return <div className="rc-quiet" data-testid="recovery-line">{row && <span className="rc-marks"><Marks r={row} /></span>}{buttons}{notes}</div>;
  return <section className="rc-warn" data-testid="inconsistent-note"><header><b>{row && row.state === "code_lost" ? "The code of this program is missing in the controller" : lost ? "Inconsistent readback" : "The last recovery was not verified"}</b><span className="rc-marks"><Marks r={row} /></span></header>
    <p>{lost ? `The controller reports ${row && row.reported_size != null ? `${row.reported_size} bytes` : "a size"} for this program, but its code reads empty. This is not proof of an empty slot. Automatic replacement and reconcile are blocked.` : "Read the slot again before you decide anything."} {row && !row.eligibility.eligible ? `${row.eligibility.reason}.` : ""}</p>
    {row && <div className="rc-cols"><KV rows={identity(row)} /><KV rows={facts(row)} /></div>}{buttons}{notes}</section>;
}

function useVersions(ws, instance, slot) {
  const [got, setGot] = useState(null), [err, setErr] = useState(null);
  const load = useCallback(() => ws({ type: `${T}recovery_versions`, instance, slot }).then((r) => { setGot(r); return r; }).catch((e) => { setErr(e.message); return null; }), [ws, instance, slot]);
  useEffect(() => { load(); }, [load]);
  return [got, load, err];
}
const VersionRows = ({ list, on, pick, all }) => <div className="rc-vers" role="radiogroup" data-testid="rc-versions">{list.map((v) => <label key={v.id} className={`${on === v.id ? "on" : ""} ${v.usable ? "" : "off"}`} data-testid={`rc-version-${v.kind}`}><input type="radio" name="rc-version" checked={on === v.id} disabled={!all && !v.usable} onChange={() => pick(v.id)} />
  <div><b>{when(v.at)}</b> <span className={`badge st ${v.recommended ? "ok" : v.usable ? "" : "warn"}`}>{v.recommended ? "Last good copy" : v.kind_label}</span> <span className="muted small">{size(v.used)} · {v.source}{v.by ? ` · ${v.by}` : ""}</span><div className="muted small">{versionNote(v)}{v.sha256 ? ` · SHA-256 ${short(v.sha256)}` : ""}</div></div></label>)}{!list.length && <div className="muted">No copy of this program is stored. Check Programs Now in Change History reads and stores the programs.</div>}</div>;

/** Every stored copy, what it is, its listing and its differences. The six records are named, so none is taken for another. */
export function VersionsDialog({ Modal, ws, wb, instance, slot, view = "listing", onClose }) {
  const [got, , err] = useVersions(ws, instance, slot), [sel, setSel] = useState(null), [mode, setMode] = useState(view), short = (p) => wb.short(instance, p);
  const list = got ? got.versions : [], best = got && list.find((v) => v.id === got.recommended), first = mode === "compare" ? list.find((v) => v !== best && v.listing) : null, cur = list.find((v) => v.id === sel) || first || best || list[0];
  const other = cur && best && cur !== best ? best : list.find((v) => v !== cur && v.listing), diff = useMemo(() => (cur && other && cur.listing && other.listing ? lineDiff(other.listing, cur.listing) : null), [cur, other]);
  const r = got && got.records, brief = (v) => (v ? `${when(v.at)} · ${size(v.used)}` : "None");
  return <Modal title={`Stored Copies · Controller ${instance} · PRG${slot}`} onClose={onClose}><div className="wide" data-testid="versions-dialog">{err && <div className="errtxt">{err}</div>}{!got && !err && <div className="muted">Loading…</div>}
    {got && <><KV rows={[["Current controller state", `${r.controller_state.state_label} · reports ${size(r.controller_state.reported_size)}`], ["Last successful read", when(r.last_successful_read)], ["Last good copy", brief(r.last_good_copy)], ["Previous deployed version", r.previous_deployed ? `${brief(r.previous_deployed)} · ${r.previous_deployed.kind === "seed" ? "seed program" : "kept before a panel change"}` : "None"], ["Seed programs", r.seed_programs.length || "None"], ["Recoveries", r.recovery_history.length || "None"]]} />
      <div className="rc-split"><VersionRows list={list} on={cur && cur.id} pick={setSel} all /><div><div className="row"><button className={`btn sm ${mode === "listing" ? "on" : ""}`} onClick={() => setMode("listing")} data-testid="rc-mode-listing">Listing</button><button className={`btn sm ${mode === "compare" ? "on" : ""}`} onClick={() => setMode("compare")} data-testid="rc-mode-compare">Differences</button>{mode === "compare" && other && <span className="muted small">from {best === other ? "the last good copy" : when(other.at)} to the copy of {when(cur.at)}</span>}</div>
        {!cur ? null : mode === "compare" ? (diff ? <Changes rows={diff} /> : <div className="muted">There is no other copy with code to compare with.</div>) : cur.listing ? <Lines short={short} text={cur.listing} /> : <div className="muted">{cur.reason}</div>}</div></div></>}</div></Modal>;
}

/** Diagnose, choose the source, validate, preview, recover and verify. */
export function RecoverWizard({ Modal, ws, wb, instance, slot, onClose, onDetails }) {
  const short = (p) => wb.short(instance, p);
  const [row, again, bad] = useProgram(ws, instance, slot, 0), [got, load] = useVersions(ws, instance, slot);
  const [step, setStep] = useState(0), [sel, setSel] = useState(null), [validation, setValidation] = useState(null), [preview, setPreview] = useState(null), [result, setResult] = useState(null), [typed, setTyped] = useState(""), [busy, setBusy] = useState(""), [err, setErr] = useState(null), [left, setLeft] = useState(0);
  const list = got ? got.versions : [], choice = list.find((v) => v.id === (sel || got.recommended)) || null, far = reach({ row, choice, validation, preview, result });
  const run = async (what, fn) => { setBusy(what); setErr(null); try { await fn(); } catch (e) { setErr(e.message); } setBusy(""); };
  const drop = () => { setValidation(null); setPreview(null); setTyped(""); };
  const read = () => run("Reading the slot three times…", async () => { drop(); try { await ws({ type: `${T}t3_readback_check`, instance, slot }); } finally { await again(); await load(); wb.reload(); } });
  const validate = () => run("Compiling and reading the locks of the controller…", async () => { setStep(2); drop(); setValidation(await ws({ type: `${T}recovery_validate`, instance, slot, version: choice.id })); });
  const prepare = () => run("Reading the slot…", async () => { setTyped(""); setPreview(null); try { const p = await ws({ type: `${T}recovery_preview`, instance, slot, version: choice.id }); setPreview({ ...p, until: Date.now() + p.expires_in_s * 1000 }); setStep(3); } catch (e) { await again(); throw e; } });
  const recover = () => run("Writing, reading back and verifying. Do not close this window…", async () => {
    const p = preview; setPreview(null); setTyped("");
    const last = async () => (await ws({ type: `${T}recovery_result`, instance, slot })).recoveries[0], before = await last();
    try { const r = await ws({ type: `${T}recovery_apply`, token: p.token, confirm: p.confirm }); setResult(r.recovery); setStep(4); } catch (e) {
      // refused before it began: the message is enough. Begun: its record says how it ended, also when the answer was lost
      let rec = null; for (let i = 0; i < 20; i++) { rec = await last().catch(() => null); if (rec && (rec.status !== "in_progress" || (before && rec.id === before.id))) break; if (rec === undefined) break; await new Promise((f) => setTimeout(f, 1000)); }
      if (rec === undefined || (rec && before && rec.id === before.id)) throw e;
      setResult(rec && rec.status !== "in_progress" ? rec : { status: "state_unknown", headline: "STATE UNKNOWN", error: e.message, checks: [] }); setStep(4);
    } finally { await again(); await load(); wb.reload(); } });
  useEffect(() => { if (!preview) return undefined; const f = () => { const s = Math.round((preview.until - Date.now()) / 1000); setLeft(s); if (s <= 0) { setPreview(null); setErr("The preview expired. Preview the recovery again"); } }; f(); const t = setInterval(f, 1000); return () => clearInterval(t); }, [preview]);
  const close = () => { if (!busy) onClose(); }, stop = err && step === 3 && !preview;
  const actions = <><span className="muted small grow" data-testid="rc-busy">{busy}</span>{step > 0 && step < 4 && <button className="btn" disabled={!!busy} onClick={() => { setErr(null); setStep(step - 1); }} data-testid="rc-back">Back</button>}
    {step === 0 && <><button className="btn" disabled={!!busy} onClick={read} data-testid="rc-check">Check Readback</button><button className="btn primary" disabled={!!busy || far < 1} onClick={() => setStep(1)} data-testid="rc-next">Select Source</button></>}
    {step === 1 && <button className="btn primary" disabled={!!busy || !choice || !choice.usable} onClick={validate} data-testid="rc-next">Validate This Copy</button>}
    {step === 2 && <button className="btn primary" disabled={!!busy || !validation || !validation.ok} onClick={prepare} data-testid="rc-next">Preview Recovery</button>}
    {stop && <button className="btn primary" disabled={!!busy} onClick={() => { setErr(null); setStep(0); }} data-testid="rc-restart">Diagnose Again</button>}
    {step === 3 && preview && <button className="btn primary" disabled={!!busy || !typedOk(typed, preview.confirm)} onClick={recover} data-testid="rc-apply">Recover Program {slot}</button>}
    {step === 4 && <><button className="btn" onClick={onDetails} data-testid="rc-details">Program and Slot Details</button><button className="btn primary" onClick={onClose} data-testid="rc-done">Done</button></>}</>;
  return <Modal title={`Recover Last Good Program · PRG${slot}`} onClose={close} actions={actions}><div className="wide rc-wiz" data-testid="recover-wizard" data-step={step}>
    <ol className="rc-steps">{STEPS.map((s, i) => <li key={s} className={i === step ? "on" : i < step ? "done" : ""} aria-current={i === step ? "step" : undefined}><b>{i < step ? "✓" : i + 1}</b>{s}</li>)}</ol>
    {row && <div className="rc-id">{row.controller} · {instance} · PRG{slot} {row.description}<span className="rc-marks"><Marks r={row} /></span></div>}
    {(err || bad) && <div className="notel" role="alert" data-testid="rc-error">{err || bad}</div>}
    {step === 0 && (row ? <><div className="rc-cols"><KV rows={[...identity(row), ["Model", row.model || "Not configured"]]} /><KV rows={facts(row)} /></div>{row.check && <p className="muted small">Last Check Readback {when(row.check.at)}: {row.check.message}</p>}
      <p className={row.eligibility.eligible ? "ok-txt" : ""} data-testid="rc-eligibility">{row.eligibility.reason}.</p></> : !bad && <div className="muted">Loading…</div>)}
    {step === 1 && <><p>The recovery loads one of the stored copies, byte by byte. Seed, empty, incomplete and damaged copies cannot be chosen.</p><div className="rc-split"><VersionRows list={list} on={choice && choice.id} pick={(id) => { setSel(id); drop(); }} /><div>{choice && <>{choice.diff.length > 0 && <><h4>Differences from the last good copy</h4><Changes rows={choice.diff.map((x) => ({ t: x[0], s: x.slice(1) }))} /></>}<h4>Listing</h4><Lines short={short} text={choice.listing} /></>}</div></div></>}
    {step === 2 && (validation ? <><p className={validation.ok ? "ok-txt" : ""} data-testid="rc-valid">{validation.ok ? "This copy can be loaded." : "This copy cannot be loaded. Nothing was written."}</p><div className="rc-cols"><Checks list={validation.checks} testid="rc-checks" /><KV rows={[["Physical outputs written", listed(validation.outputs, short) || "None"], ["Variables written", listed(validation.variables, short) || "None"], ["Lines", validation.lines], ["Timers", validation.dynamic ? validation.dynamic.timers : "—"], ["Local variables", validation.dynamic ? validation.dynamic.locals.join(", ") || "None" : "—"], ["Logic digest", short(validation.version.logic)], ["SHA-256", short(validation.version.sha256)]]} /></div>
      {validation.dynamic && <p className="muted small">Timer counts and local values are running data, not program. They start again from zero, as after any load.</p>}</> : <div className="muted">Checking…</div>)}
    {step === 3 && preview && <><table className="points" data-testid="rc-change"><thead><tr><th>PRG{slot}</th><th>Now in the controller</th><th>After the recovery</th></tr></thead><tbody>
        <tr><td>Description</td><td>{preview.before.description || "—"}</td><td>{preview.after.description || "—"}</td></tr><tr><td>Code</td><td>No code can be read</td><td>{size(preview.after.code)} · copy of {when(preview.version.at)}</td></tr>
        <tr><td>Size in the slot record</td><td>{size(preview.before.bytes)}</td><td>{size(preview.after.bytes)}</td></tr><tr><td>State</td><td>{preview.before.on ? "Marked ON" : "OFF"}</td><td><b>OFF</b>: an operator starts it separately</td></tr><tr><td>SHA-256</td><td>—</td><td className="mono small">{short(preview.after.sha256)}</td></tr></tbody></table>
      <div className="rc-cols"><div><h4>Written</h4><ul>{preview.writes.map((x) => <li key={x}>{x}</li>)}</ul></div><div><h4>Not touched</h4><ul>{preview.not_written.map((x) => <li key={x}>{x}</li>)}</ul></div></div>
      {preview.outputs.length > 0 && <p>When this program is started it commands {listed(preview.outputs, short)}. Check the equipment before you start it.</p>}<details><summary>Listing that will be loaded</summary><Lines short={short} text={preview.version.listing} /></details>
      <label className="field"><span>Type {preview.confirm} to confirm. The preview is valid for {Math.max(0, Math.floor(left / 60))}:{String(Math.max(0, left % 60)).padStart(2, "0")}</span><input data-confirm="1" value={typed} onChange={(e) => setTyped(e.target.value)} autoComplete="off" data-testid="rc-typed" /></label></>}
    {step === 4 && result && <Result r={result} slot={slot} />}</div></Modal>;
}

const Result = ({ r, slot }) => <div data-testid="rc-result" data-status={r.status}><div className={`rc-head ${r.status}`}>{r.status === "verified" ? "✓" : r.status === "failed" ? "✖" : "?"} {r.headline}</div>
  <p>{r.status === "verified" ? `Program ${slot} was loaded, read back and verified. It is stopped: start it from the program list when the equipment is ready.` : r.status === "failed" ? `${r.error || "The recovery failed"}. The slot holds what it held before. The stored copies did not change.` : `${r.error || "The result is not known"}. The state of program ${slot} is not known and it was not started. Run Check Readback before anything else.`}</p>
  {(r.checks || []).length > 0 && <Checks list={r.checks} testid="rc-result-checks" />}</div>;

/** All controllers: which programs are healthy, which lost their code and which can be recovered. */
export function RecoveryCenter({ wb, ws, editor, notify, instance }) {
  const [got, setGot] = useState(null), [hist, setHist] = useState([]), [err, setErr] = useState(null), [f, setF] = useState("all"), [inst, setInst] = useState(instance ?? null), [busy, setBusy] = useState(false);
  const load = useCallback(async () => { try { const [a, b] = await Promise.all([ws({ type: `${T}recovery_status` }), ws({ type: `${T}recovery_result` })]); setGot(a); setHist(b.recoveries); setErr(null); } catch (e) { setErr(e.message); } }, [ws]);
  useEffect(() => { load(); }, [load, wb.data]); useEffect(() => { if (instance !== undefined) setInst(instance); }, [instance]);
  const rows = got ? got.programs : [], mine = rows.filter((r) => inst == null || r.instance === inst), n = counts(mine), shown = filterRows(rows, f, inst);
  const save = async (i, slot) => { setBusy(true); try { const r = await exportCopies(ws, i, slot); notify(`${r.copies} stored ${r.copies === 1 ? "copy" : "copies"} exported`); } catch (e) { notify(e.message, "bad"); } setBusy(false); };
  return <div className="app page rc-center" data-testid="recovery-center"><header className="eq-head"><h2>Program Recovery Center</h2><span className="muted">From the last reads and the stored copies. Opening this page reads no controller</span><span className="grow" />
    <select value={inst ?? ""} onChange={(e) => setInst(e.target.value ? Number(e.target.value) : null)} aria-label="Controller" data-testid="rc-controller"><option value="">All controllers</option>{(got ? got.controllers : []).map((c) => <option key={c.instance} value={c.instance}>{c.name} · {c.instance}</option>)}</select>
    <button className="btn" disabled={busy || inst == null} title={inst == null ? "Choose a controller first" : "Every verified copy of this controller, with digests"} onClick={() => save(inst)} data-testid="rc-export-all">Export Verified Copies</button><button className="btn" onClick={wb.reload}>Refresh</button></header>
    <div className="rc-filters" role="group" aria-label="Show">{FILTERS.map(([id, label]) => <button key={id} className={`btn sm ${f === id ? "on" : ""}`} aria-pressed={f === id} onClick={() => setF(id)} data-testid={`rc-filter-${id}`}>{label} <em>{n[id]}</em></button>)}</div>
    {err && <div className="errtxt">{err}</div>}
    <div className="rc-scroll"><table className="points" data-testid="rc-table"><thead><tr><th>Program</th><th>State</th><th>Reported / read</th><th>Last good copy</th><th>Execution</th><th>Recovery</th><th /></tr></thead><tbody>{shown.map((r) => <tr key={`${r.instance}:${r.slot}`} data-testid={`rc-row-${r.instance}-${r.slot}`} onDoubleClick={(e) => { if (!e.target.closest("button")) wb.open({ tab: "program", instance: r.instance, slot: r.slot }); }} title="Double-click to open the program">
        <td><b className="mono">PRG{r.slot}</b> {r.description || "Unnamed program"}<div className="muted small">{r.controller} · {r.instance}</div></td><td><span className="rc-marks"><Marks r={r} /></span></td><td className="small">{r.reported_size ?? "—"} / {r.code_size ?? "—"}</td><td className="small">{r.last_good ? <>{when(r.last_good.at)}<div className="muted">{size(r.last_good.used)}</div></> : r.state === "empty" ? "—" : "None"}</td><td className="small">{r.state === "empty" ? "—" : running(r)}</td>
        <td className="small">{RECOVERY_TEXT[r.recovery]}{r.last_recovery && <div className="muted">{when(r.last_recovery.finished_at || r.last_recovery.started_at)}</div>}</td>
        <td><div className="rc-act"><button className="btn sm" onClick={() => wb.open({ tab: "program", instance: r.instance, slot: r.slot })}>Details</button>{r.last_good && <button className="btn sm" onClick={() => wb.showVersions(r.instance, r.slot)}>Versions</button>}{editor && r.available && <button className="btn sm primary" onClick={() => wb.recover(r.instance, r.slot)} data-testid={`rc-recover-${r.instance}-${r.slot}`}>Recover…</button>}</div></td></tr>)}</tbody></table>
      {got && !shown.length && <div className="muted pad" data-testid="rc-none">{rows.length ? "No program in this state." : "No program was read yet. Check Programs Now in Change History reads and stores the programs."}</div>}
      <h4>Recovery history</h4>{hist.filter((h) => inst == null || h.instance === inst).map((h) => <div key={h.id} className="kv" data-testid="rc-history"><span>{when(h.finished_at || h.started_at)} · {h.instance} PRG{h.slot} · {h.by}</span><b>{h.headline}{h.error ? `: ${h.error}` : ""}</b></div>)}{!hist.length && <div className="muted">No program was recovered yet.</div>}</div></div>;
}
