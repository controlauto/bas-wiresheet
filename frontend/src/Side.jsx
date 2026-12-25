// The panels around the wire sheet: header of the program, references, live values, documentation and checks on the
// right; problems, compiler, watch list, cross-references, memory and history at the bottom.
import React, { useEffect, useMemo, useState } from "react";
import { MemoryBar, pointName } from "./ProjectViews.jsx";
import { PointRefs } from "./Points.jsx";
import { memoryLevel, relatedPrograms, writerState } from "./project.js";
import { fmtTime } from "./model.js";
import { leaves, why } from "./why.js";

/* ---- checks: every statement stands alone; none is implied by another ---- */
export function checksOf({ sheet, errors, warnings, build, match, imported, simRun, info, program, dirty, conflict }) {
  const t3 = sheet.mode === "t3000", eq = build && build.equivalence, size = build && build.size, out = [];
  const add = (id, name, state, text) => out.push({ id, name, state, text });
  add("graph", "Graphical validation", errors ? "bad" : warnings ? "warn" : "ok", errors ? `${errors} errors` : warnings ? `${warnings} warnings, no errors` : "No errors in the drawing");
  if (!t3) { add("sim", "Simulation", simRun ? "ok" : "none", simRun ? "Was run on this version. Look at the results: nothing is judged automatically" : "Not run on this version"); return { list: out, ready: null }; }
  const failed = build && build.issues && build.issues.find((i) => i.severity === "error");
  if (imported) add("compile", "Compilation", "none", "Not compiled: this sheet documents the program. The original code is kept with it");
  else add("compile", "Compilation", !build ? "none" : failed ? "bad" : "ok", !build ? "Not compiled yet" : failed ? failed.message : `${size.generated} bytes, ${build.method === "original_structure" ? "in the structure of the original program" : "from the blocks"}`);
  if (!imported) add("equivalence", "Read back into blocks", !eq || failed ? "none" : eq.status === "proven" ? "ok" : eq.status === "partly_proven" ? "warn" : "bad", !eq || failed ? "Not available" : `${eq.detail}${eq.points && eq.points.length ? `: ${eq.points.join(", ")}` : ""}`);
  add("logic", "Controller logic match", !match ? "none" : ["same", "stopped"].includes(match.kind) ? (dirty ? "warn" : "ok") : match.kind === "different" ? "warn" : match.kind === "inconsistent" ? "bad" : "none", !match || match.kind === "reading" ? "Reading…" : ["same", "stopped"].includes(match.kind) ? (dirty ? "The saved draft matches. The unsaved changes were not compared" : "The controller has the same logic as this sheet" + (match.kind === "stopped" ? ". The program is stopped" : "")) : match.kind === "different" ? "The controller has another program" : match.kind === "empty" ? "The slot is empty" : match.kind === "inconsistent" ? "Not comparable while the readback is inconsistent" : match.why || "Not known");
  const code = build && build.code_hex && match && match.sha, same = code && match.sha === build.sha256;
  add("bytes", "Bytecode match", imported ? "none" : !code ? "none" : same ? "ok" : "warn", imported ? "Not applicable to a documentation sheet" : !code ? "Needs a compiled sheet and a read program" : same ? "Byte for byte the same" : "The bytes differ. The logic can still be the same");
  const inc = (match && match.kind === "inconsistent") || (program && program.readback === "inconsistent");
  add("readback", "Readback", inc ? "bad" : match && ["same", "stopped", "different", "empty"].includes(match.kind) ? "ok" : "none", inc ? "INCONSISTENT READBACK: a size is recorded but the code reads empty. Not an empty slot" : match && ["same", "stopped", "different", "empty"].includes(match.kind) ? `Size and code agree. Read ${match.at ? fmtTime(match.at) : "now"}` : "Not read");
  add("sim", "Simulation", simRun ? "ok" : "none", simRun ? "Was run on this version. Nothing is judged automatically" : "Not run on this version");
  const why2 = [imported && "it is documentation: use Make Editable", errors && "the drawing has errors", !imported && (!build || failed) && "it does not compile yet", size && size.generated > size.limit && "the program is too large", !imported && eq && !failed && eq.status === "not_proven" && "the result was not proven equal to the sheet", inc && "the readback is inconsistent", conflict && "the slot needs Reconcile", info && info.can_edit === false && "you cannot edit this sheet", (!match || ["reading", "unread"].includes(match.kind)) && !inc && "the slot was not read"].filter(Boolean);
  return { list: out, ready: { ok: !why2.length, why: why2 } };
}
const MARK = { ok: "✓", warn: "!", bad: "✕", none: "–" };
export function Checks({ checks, build, imported, sheet, program, onReadback, levels }) {
  const size = (build && build.size) || {}, bytes = (((sheet || {}).t3000 || {}).origin || {}).bytes;
  return <div className="chk" data-testid="checks">{checks.list.map((c) => <div key={c.id} className={`chk-r ${c.state}`} data-testid={`check-${c.id}`} data-state={c.state}><i>{MARK[c.state]}</i><div><b>{c.name}</b><span>{c.text}</span></div></div>)}
    {checks.ready && <div className={`chk-ready ${checks.ready.ok ? "ok" : "no"}`} data-testid="readiness"><b>{checks.ready.ok ? "Can be sent for review" : "Not ready to send"}</b><span>{checks.ready.ok ? "Send to Controller still reads the slot again, shows the difference and asks for confirmation." : `Because ${checks.ready.why.join("; ")}.`}</span></div>}
    {program && program.readback === "inconsistent" && onReadback && <button className="btn" onClick={onReadback} data-testid="side-readback">Program and Readback…</button>}
    {sheet && sheet.mode === "t3000" && <Memory size={size} bytes={bytes} imported={imported} levels={levels} />}</div>;
}
export function Memory({ size, bytes, imported, levels }) {
  const orig = size.original ?? bytes ?? null, gen = size.generated ?? null, limit = size.limit || 2000, now = gen ?? orig;
  return <div className="mem-box" data-testid="memory"><h4>Program memory</h4>{orig !== null && <MemoryBar used={orig} limit={limit} label="Original" levels={levels} />}{!imported && <MemoryBar used={gen} limit={limit} label="This sheet" levels={levels} />}
    {gen !== null && orig !== null && <div className="kv"><span>Difference</span><b>{gen - orig > 0 ? "+" : ""}{gen - orig} bytes</b></div>}{size.estimated != null && <div className="kv"><span>Estimated before compiling</span><b>{size.estimated} bytes</b></div>}{gen !== null && <div className="muted small">Actual size from T3000's compiler.</div>}
    {now !== null && memoryLevel(now, limit, levels) !== "green" && <div className="muted small">{limit - now >= 0 ? `Only ${limit - now} bytes are left for changes.` : "The program does not fit in a slot."} A program is never divided over several slots automatically: that changes the order of execution, the shared variables and what happens when one part stops.</div>}</div>;
}

export function ProgramHeader({ meta, sheet, info, program, equipment, controller, match, imported, build, dirty, latestRev, kind, levels, children }) {
  const t3 = meta && meta.mode === "t3000" && meta.t3000, bytes = build && build.size && build.size.generated != null ? build.size.generated : ((t3 && t3.origin) || {}).bytes ?? (program && program.used), run = match && match.on !== undefined && match.on !== null ? match.on : program && program.used ? program.on : null;
  const pending = [...new Set([...((meta && meta.equipment) || []).map((e) => e.tag), ...equipment.filter((e) => e.commissioning === "pending").map((e) => e.name), ...(program && program.commissioning ? ["This program"] : [])])];
  return <header className="ph" data-testid="program-header"><div className="ph-t"><b title={meta && meta.id}>{dirty && <i className="tr-dirty" title="Unsaved changes">●</i>}{meta ? meta.name : ""}</b>
      <span>{t3 ? <>{equipment.length > 0 && <>{equipment.map((e) => e.name).join(", ")} · </>}{controller ? controller.name : "Controller"} {t3.device_instance ?? "not set"} · PRG{t3.program_slot ?? "?"}{program && program.description ? ` · ${program.description}` : ""}</> : "Monitoring sheet"}</span></div>
    <span className={`badge kind ${kind}`} data-testid="sheet-kind" title={{ documentation: "Drawn from the program on the controller. It cannot be sent", editable_copy: "Made from a controller program. The original code is kept with it", seed: "A starting sheet with no logic of its own", program: "Drawn here. Nothing says it is on a controller", monitoring: "Reads Home Assistant. It is not on a controller" }[kind]}>{{ documentation: "From Controller · Documentation", editable_copy: "Editable Copy", seed: "Seed Sheet", program: "Draft Program", monitoring: "Monitoring" }[kind] || ""}</span>
    {t3 && run !== null && <span className={`badge st ${run ? "ok" : "warn"}`} title="State of the slot at the last read, not of this sheet">Slot {run ? "On" : "Off"}</span>}
    {children}
    {pending.map((t) => <span key={t} className="badge comm">{t} · Commissioning Pending</span>)}
    <span className="grow" />{t3 && <MemoryBar used={bytes ?? null} small levels={levels} />}<span className="ph-rev" title="Latest saved revision of this sheet">{latestRev ? `r${latestRev}` : "No revision"}</span>{info && info.can_edit === false && <span className="badge st">View Only</span>}</header>;
}

/* ---- right side ---- */
export function LivePanel({ rows, mode, onPick }) {
  return <div className="live" data-testid="live-panel">{mode === "Edit" ? <div className="muted pad">Values are shown in Simulation and in Live Monitoring.</div> : <><div className={`own ${mode === "Simulation" ? "sim" : "single"}`}>{mode === "Simulation" ? "Simulated values, not from the field" : "Values from the field"}</div>{rows.map((r) => <button key={r.point} className="live-r" onClick={() => onPick(r.id)}><b className="mono">{r.point}</b><span>{r.name}</span><em className={r.q && r.q !== "good" ? "dq" : ""}>{r.value}</em><small>{r.detail}</small></button>)}</>}</div>;
}
export function Docs({ words, meta, block, def, notes, readOnly, onNotes }) {
  return <div className="insp" data-testid="docs">{block ? <><h3>{block.label || (def && def.label)}</h3><p>{def && def.description}</p>{(def ? def.inputs : []).map((p) => <div key={p.id} className="kv"><span>In: {p.label || p.id}</span><b>{p.description || ""}</b></div>)}{(def ? def.outputs : []).map((p) => <div key={p.id} className="kv"><span>Out: {p.label || p.id}</span><b>{p.description || ""}</b></div>)}
      <label className="field"><span>Notes on this block</span><textarea rows={4} value={notes || ""} disabled={readOnly} onChange={(e) => onNotes(e.target.value)} data-testid="block-notes" /><small>Kept with the sheet. Notes are not part of the program.</small></label></>
    : <><h3>{meta && meta.name}</h3><p className="pre">{(meta && meta.description) || "No description. Select nothing and open Properties to write one."}</p>{words.map((s, i) => <section key={i} className="words"><h4>{s.title || "Start of program"}</h4>{s.lines.map((l) => <p key={l.n}>{l.line ? <b className="mono">{l.line}</b> : null} {l.text}</p>)}</section>)}</>}</div>;
}
export function References({ wb, instance, slot, sheetId, points, picked, onHere, onPoint }) {
  const pt = picked && points.includes(picked) ? picked : points.length === 1 ? points[0] : null, related = slot ? relatedPrograms(wb.data, wb.refs, instance, slot) : [];
  if (instance === null || instance === undefined || !wb.data) return <div className="muted pad">References are for controller programs. This sheet reads Home Assistant.</div>;
  return <div data-testid="references">{pt ? <>{points.length > 1 && <button className="link pad" onClick={() => onPoint(null)}>‹ All points</button>}<PointRefs wb={wb} instance={instance} point={pt} here={{ slot, id: sheetId }} onHere={onHere} /></>
    : <div className="refs"><h4>Points here <em>{points.length}</em></h4>{points.map((p) => { const r = wb.refs.get(`${instance}:${p}`), st = r ? writerState(r, wb.org.dismissed) : null; return <button key={p} className={`live-r ${st ? st.level : ""}`} onClick={() => onPoint(p)}><b className="mono">{p}</b><span>{pointName(wb, instance, p)}</span><em>{r ? `${new Set(r.writers.filter((x) => !x.draft).map((x) => x.slot)).size} w · ${new Set(r.readers.filter((x) => !x.draft).map((x) => x.slot)).size} r` : "not known"}</em></button>; })}
      <h4>Connected programs</h4>{related.map((r) => <div key={r.ref} className="ref"><span><b>PRG{r.slot}</b> {r.name}<small>{r.to.length ? `gets ${r.to.join(", ")}` : ""}{r.to.length && r.from.length ? "; " : ""}{r.from.length ? `gives ${r.from.join(", ")}` : ""}</small></span><button className="btn sm" onClick={() => { const d = wb.data.sheets.find((s) => s.instance === instance && s.slot === r.slot); wb.open(d ? { tab: "sheet", id: d.id } : { tab: "program", instance, slot: r.slot }); }}>Go</button></div>)}{!related.length && <div className="muted small">None found</div>}</div>}</div>;
}

/* ---- why ---- */
function WhyNode({ n, onPick, d = 0 }) {
  const [open, setOpen] = useState(d < 5);
  return <div className="why-n"><div className="why-r"><button className="tr-x" style={{ visibility: n.children.length ? "visible" : "hidden" }} onClick={() => setOpen(!open)} aria-label={open ? "Collapse" : "Expand"}>{open ? "▾" : "▸"}</button><button className="link" onClick={() => onPick(n.id)}>{n.text}</button><em className={n.state === true ? "t" : n.state === false ? "f" : ""}>{n.value}</em><span>{n.rule}{n.note ? ` ${n.note}` : ""}{n.other > 0 ? ` (${n.other} other input${n.other > 1 ? "s" : ""} did not decide)` : ""}</span></div>{open && n.children.length > 0 && <div className="why-c">{n.children.map((c, i) => <WhyNode key={i} n={c} onPick={onPick} d={d + 1} />)}</div>}</div>;
}
export function WhyPanel({ env, target, outputs, onTarget, onPick, mode }) {
  const root = useMemo(() => { try { const [id, pin] = String(target || "").split("|"); return env.snapshot && target ? why({ ...env, index: null }, id, pin || null) : null; } catch { return null; } }, [env.snapshot, env.sheet, target]); // eslint-disable-line
  return <div className="why" data-testid="why"><div className="row"><label className="tb-field">Why is <select value={target || ""} onChange={(e) => onTarget(e.target.value || null)} data-testid="why-target"><option value="">choose an output</option>{outputs.map((o) => <option key={o.id} value={o.id}>{o.text}</option>)}</select></label>{root && <b className={root.state === true ? "t" : root.state === false ? "f" : ""}>{root.value}{mode === "Simulation" ? " (simulated)" : ""}?</b>}</div>
    {!env.snapshot ? <div className="muted">Start Simulation or Live Monitoring: the explanation needs values.</div> : root ? <><div className="why-sum" data-testid="why-summary">Decided by {leaves(root).slice(0, 6).map((l, i) => <React.Fragment key={`${l.id}${l.port}`}>{i ? ", " : ""}<b>{l.text}</b> {l.type === "compare" ? `is ${l.state ? "true" : l.state === false ? "false" : l.value}${l.rule ? ` (${l.rule})` : ""}` : `= ${l.value}`}</React.Fragment>)}.</div><WhyNode n={root} onPick={onPick} /></> : <div className="muted">Choose an output, or select one on the sheet.</div>}</div>;
}

/* ---- bottom ---- */
const SIM_LIMITS = ["Points of other controllers (network points) are not read: they hold the value you type.", "Modbus registers are not read: they hold the value you type.", "PID loops run in the controller firmware, outside Control Basic. Their outputs are not simulated here.", "Firmware details such as the exact scan rate, auto/manual, and what is kept after a power loss are not simulated.", "Lines without a block are not simulated."];
export function SimLimits() { return <details className="small sim-lim" data-testid="sim-limits"><summary>What this simulation does not cover</summary><ul>{SIM_LIMITS.map((x) => <li key={x}>{x}</li>)}</ul></details>; }

export function Watch({ rows, choices, onAdd, onRemove, onPick, onExpect, log, mode }) {
  const [add, setAdd] = useState("");
  return <div data-testid="watch"><div className="row"><select value={add} onChange={(e) => { if (e.target.value) onAdd(e.target.value); setAdd(""); }} aria-label="Add to the watch list" data-testid="watch-add"><option value="">Add a point, timer or local…</option>{choices.map((c) => <option key={c.id} value={c.id}>{c.text}</option>)}</select><span className="muted small">{mode === "Simulation" ? "Simulated values" : mode === "Live Monitoring" ? "Values from the field" : "Values are shown in Simulation and Live Monitoring"}</span></div>
    {rows.length > 0 && <table className="points"><thead><tr><th>Name</th><th>Value</th><th>State</th><th>Expected</th><th>Last values</th><th /></tr></thead><tbody>{rows.map((r) => { const bad = r.expect !== undefined && r.expect !== "" && r.value !== "" && !same(r.expect, r.raw); return <tr key={r.id}><td><button className="link" onClick={() => onPick(r.id)}>{r.text}</button></td><td className="mono">{r.value || "—"}</td><td className="small">{r.state}</td><td><input value={r.expect ?? ""} onChange={(e) => onExpect(r.id, e.target.value)} placeholder="any" aria-label={`Expected value of ${r.text}`} className={bad ? "bad" : ""} />{r.expect ? <em className={bad ? "f" : "t"}>{bad ? "differs" : r.value === "" ? "" : "as expected"}</em> : null}</td><td className="mono small">{(log[r.id] || []).slice(-8).join("  ")}</td><td><button className="pane-x" onClick={() => onRemove(r.id)} aria-label="Remove">×</button></td></tr>; })}</tbody></table>}</div>;
}
const same = (want, raw) => { const w = String(want).trim().toLowerCase(); if (raw === null || raw === undefined) return false; if (["on", "true", "1"].includes(w) && (raw === true || raw === 1)) return true; if (["off", "false", "0"].includes(w) && (raw === false || raw === 0)) return true; const n = Number(w); return Number.isFinite(n) && w !== "" ? Math.abs(n - Number(raw)) < 0.05 : String(raw).toLowerCase() === w; };

export function Compiler({ build, imported, busy, onRun, sheet, onLine }) {
  if (sheet.mode !== "t3000") return <div className="muted">Monitoring sheets run in Home Assistant or Node-RED. They are not compiled.</div>;
  if (imported) return <div className="muted" data-testid="compiler">This sheet documents a controller program and is not compiled. Its original code ({((sheet.t3000 || {}).origin || {}).bytes ?? "?"} bytes) is kept as it was read.</div>;
  if (!build) return <div className="muted" data-testid="compiler">{busy ? "Compiling…" : "Not compiled."}</div>;
  return <div data-testid="compiler"><div className="row"><button className="btn sm" onClick={onRun} disabled={busy}>{busy ? "Compiling…" : "Compile Again"}</button><span className="muted small">T3000's own compiler. Nothing is sent to a controller.</span></div>
    {(build.issues || []).map((i, k) => <div key={k} className={i.severity === "error" ? "errtxt" : "warn-txt"}>{i.block ? `${i.block}: ` : ""}{i.message}</div>)}
    {build.sha256 && <><div className="kv2"><span>Result</span><b>{build.identical ? "Identical to the original code, byte for byte" : build.method === "original_structure" ? `Structure of the original kept, ${build.changed_lines.length} lines changed` : "Written from the blocks"}</b><span>Changed lines</span><b>{(build.changed_lines || []).map((n) => <button key={n} className="link" onClick={() => onLine(n)}>{n} </button>)}{!(build.changed_lines || []).length && "None"}</b><span>Check</span><b>{build.equivalence.detail}</b><span>Writes</span><b className="mono">{build.writes.join(", ") || "Nothing"}</b><span>Work variables</span><b className="mono">{build.work_vars.join(", ") || "None"}</b><span>SHA-256</span><b className="mono small">{build.sha256}</b></div></>}</div>;
}
export function CrossRefs({ wb, instance, slot, points, onPoint }) {
  if (instance === null || instance === undefined) return <div className="muted">Cross-references are for controller programs.</div>;
  return <table className="points" data-testid="cross-refs"><thead><tr><th>Point</th><th>Name</th><th>Written by</th><th>Read by</th><th>Ownership</th></tr></thead><tbody>{points.map((p) => { const r = wb.refs.get(`${instance}:${p}`); if (!r) return null; const f = (l) => l.filter((x) => x.kind === "program").map((x) => `PRG${x.slot} (${x.lines.join(", ")})`).join("; "); const st = writerState(r, wb.org.dismissed); return <tr key={p} onDoubleClick={() => onPoint(p)}><td className="mono"><button className="link" onClick={() => onPoint(p)}>{p}</button></td><td>{pointName(wb, instance, p)}</td><td>{f(r.writers)}</td><td>{f(r.readers)}</td><td className={st.level === "review" ? "warn-txt" : ""}>{st.text}</td></tr>; })}</tbody></table>;
}
export function SheetEvents({ info }) {
  const l = info ? [...info.revisions.map((r) => ({ at: r.saved_at, what: `Revision r${r.rev} saved`, who: r.saved_by, detail: r.note })), ...info.deployments.map((d) => ({ at: d.deployed_at, what: `${d.kind} ${d.target}`, who: d.by, detail: `${d.status}${d.rev != null ? `, r${d.rev}` : ""}` }))].sort((a, b) => String(b.at).localeCompare(String(a.at))) : [];
  return l.length ? <table className="points" data-testid="sheet-events"><tbody>{l.map((r, i) => <tr key={i}><td>{fmtTime(Date.parse(r.at))}</td><td>{r.what}</td><td>{r.who}</td><td>{r.detail}</td></tr>)}</tbody></table> : <div className="muted">No revisions or transfers of this sheet yet.</div>;
}
