// Steps view: the cards, the program outline and the "In Words" box. The logic behind them is in steps.js.
import React, { useEffect, useRef, useState } from "react";
import { Handle, Position, ViewportPortal } from "@xyflow/react";
import { tokens, tokenText, cardText, entryText, truth } from "./steps.js";
import { fmtValue } from "./model.js";
import { ValueEditor } from "./Canvas.jsx";

const NUMBER = (x) => (x && x.q === "good" ? (typeof x.v === "boolean" ? (x.v ? "On" : "Off") : fmtValue({ ...x, unit: null })) : null);

/** Tokens of an expression. Click a point, value or name to select its block; double-click a value to change it. */
function Words({ x, s, skip, level = 0 }) {
  return tokens(x, s.words, level).map((t, i) => <React.Fragment key={i}>{i > 0 && " "}<Token t={t} s={s} skip={skip} /></React.Fragment>); // real spaces: long lines must wrap
}
function Token({ t, s, skip }) {
  const [edit, setEdit] = useState(false);
  if (t.t === "num" && t.id) {
    const b = s.blockOf(t.id);
    if (edit && b) return <ValueEditor type={b.params.value_type} value={b.params.value} onDone={(v) => { setEdit(false); if (v !== undefined && v !== b.params.value) s.setConstant(t.id, v); }} />;
    return <b className={`st-num ${s.selectedId === t.id ? "sel" : ""}`} data-const={t.id} data-testid={`st-num-${t.id}`} title={s.canEdit ? "Double-click to change" : ""} onDoubleClick={(e) => { e.stopPropagation(); if (s.canEdit) setEdit(true); }}>{t.s}</b>;
  }
  if (t.t === "num") return <b className="st-num">{t.s}</b>;
  if (t.t === "pt") {
    const v = s.live ? NUMBER(s.value(t.id, t.port)) : null, label = t.label && t.s !== skip ? t.label : "";
    return <span className={`st-pt ${s.selectedId === t.id ? "sel" : ""}`} data-const={t.id} title={`${t.s}${t.label ? ` · ${t.label}` : ""}`}>{label && <span>{label} </span>}<i>{t.s}</i>{t.note && <em> ({t.note})</em>}{v !== null && <u>{v}</u>}</span>;
  }
  if (t.t === "ref") {
    const v = s.live ? NUMBER(s.value(t.id, t.port)) : null;
    return <span className={`st-ref ${s.selectedId === t.id ? "sel" : ""}`} data-const={t.id} title={s.refText(t.id)}>{t.s}{v !== null && <u>{v}</u>}</span>;
  }
  if (t.t === "miss") return <span className="st-miss">{t.s}</span>;
  if (t.t === "at") return <span className="st-at">{t.s}</span>;
  return <span className={t.t === "op" ? "st-op" : t.t === "join" ? "st-join" : ""}>{t.s}</span>;
}

const Dot = ({ v }) => (v === null || v === undefined ? null : <i className={`st-dot ${v ? "on" : ""}`} title={v ? "True now" : "Not true now"} />);

/** One line per comparison; the parts of an "or" stay together. */
function Condition({ x, s, lead }) {
  const parts = x.k === "and" ? x.xs : [x];
  return <div className="st-cond">{parts.map((p, i) => (
    <div key={i}><span className="st-kw">{i ? "and" : lead}</span><span className="st-ex"><Words x={p} s={s} /></span>{s.live && <Dot v={truth(p, s.bool)} />}</div>))}</div>;
}

function Entry({ e, s, active }) {
  const l = s.words.label(e.point);
  const name = <span className="st-pt target" title={e.point}>{l && <span>{l} </span>}<i>{e.point}</i></span>;
  const known = e.branches.map((b) => (b.when ? truth(b.when, s.bool) : null));
  return (
    <div className={`st-entry ${s.rowSelected === e.id && (!e.pin || s.rowPin === undefined || s.rowPin === e.pin) ? "sel" : ""}`} data-const={e.id} data-testid={`step-row-${e.id}`}>
      {e.branches.map((b, i) => {
        const on = !s.live || active === null ? null : b.when ? known[i] : b.otherwise ? (known.slice(0, i).includes(null) ? null : !known.slice(0, i).includes(true)) : true;
        return (
          <div key={i} className={`st-branch ${s.live && active === false ? "idle" : on === false ? "idle" : ""}`}>
            {b.when && <Condition x={b.when} s={s} lead="if" />}
            {b.otherwise && <div className="st-cond"><div><span className="st-kw">otherwise</span></div></div>}
            <div className={`st-set ${b.when || b.otherwise ? "in" : ""}`}>{name} <span className="st-eq">=</span> <Words x={b.value} s={s} skip={e.point} /></div>
          </div>);
      })}
    </div>
  );
}

export function StepCard({ data }) {
  const { card: c, s } = data;
  const active = c.when ? truth(c.when, s.bool) : null;
  const issues = s.issues(c), tr = s.trace(c);
  const where = c.line !== null ? `line ${c.line}` : "";
  const b = c.kind === "block" ? s.blockOf(c.id) : null;
  return (
    <div className={`step k-${c.kind} ${s.selectedCard === c.id ? "sel" : ""} ${tr} ${issues.length ? (issues.some((i) => i.severity === "error") ? "err" : "warn") : ""} ${s.live && active ? "active" : ""} ${s.live && active === false ? "idle" : ""}`} data-testid={`step-${c.id}`}>
      <Handle type="target" position={Position.Left} id="in" isConnectable={false} /><Handle type="source" position={Position.Right} id="out" isConnectable={false} />
      <div className="st-head"><span className="st-n">{c.n}</span>
        {c.kind === "name" && <b className="st-name">{c.name}</b>}
        {c.kind === "block" && <b className="st-name plain">{c.code ? "Program line without a block" : s.title(b)}</b>}
        <span className="grow" />{c.kind === "name" && s.live && c.bool && <Dot v={truth(c.def, s.bool)} />}{c.when && s.live && <Dot v={active} />}
        <span className="st-line">{where}</span></div>
      {c.kind === "name" && <div className="st-body">{c.bool ? <Condition x={c.def} s={s} lead="is" /> : <div className="st-set"><span className="st-eq">=</span> <Words x={c.def} s={s} /></div>}</div>}
      {c.kind === "set" && <>
        {c.when && <div className="st-when"><Condition x={c.when} s={s} lead="When" /></div>}
        <div className="st-body">{c.entries.map((e, i) => <Entry key={e.id + (e.pin || "") + i} e={e} s={s} active={c.when ? active : true} />)}</div>
      </>}
      {c.kind === "block" && <div className="st-body">
        {c.code && <><code>{c.code}</code>{c.changes.length > 0 && <div className="st-note">Steps that use {c.changes.join(", ")} can differ from the controller.</div>}</>}
        {b && !c.code && s.params(b).map(([k, v]) => <div key={k} className="st-param"><span>{k}</span><b>{v}</b></div>)}
        {c.rows.map((r) => <div key={r.port} className="st-in"><span className="st-kw">{r.label}</span><span className="st-ex"><Words x={r.x} s={s} /></span></div>)}
        {c.unused && <div className="st-note">Not connected to anything</div>}
        {s.live && b && s.outputs(b).map(([k, v]) => <div key={k} className="st-param"><span>{k}</span><u>{v}</u></div>)}
      </div>}
      {issues.length > 0 && <div className="st-issue">{issues[0].message}</div>}
    </div>
  );
}

/** Titled frames behind the cards, one per comment of the program. */
export function Frames({ frames }) {
  return <ViewportPortal><div className="st-frames">{frames.map((f) => (
    <div key={f.key} className={`st-frame ${f.text ? "" : "bare"}`} style={{ transform: `translate(${f.x}px,${f.y}px)`, width: f.w, height: f.h }}>{f.text && <div className="st-frame-h">{f.text}</div>}</div>))}</div></ViewportPortal>;
}

/** Left pane of the Steps view: sections and steps, in order. */
export function Outline({ steps, s, onGo, onHide }) {
  const [q, setQ] = useState("");
  const cur = useRef(null), byId = new Map(steps.cards.map((c) => [c.id, c])), w = q.trim().toLowerCase();
  useEffect(() => { if (cur.current) cur.current.scrollIntoView({ block: "nearest" }); }, [s.selectedCard]);
  const line = (c) => (c.kind === "name" ? (c.simple ? tokenText(tokens(c.def, s.words)) : c.name) : c.kind === "block" ? (c.code ? "Line without a block" : s.title(s.blockOf(c.id))) : [...new Set(c.entries.map((e) => s.words.label(e.point) || e.point))].join(", "));
  return (
    <aside className="lib outline" data-testid="outline">
      <div className="pane-h">Program<button className="pane-x" onClick={onHide} title="Hide ( [ )" aria-label="Hide the program outline" data-testid="hide-library">‹</button></div>
      <input className="lib-search" placeholder="Filter: point, name, value" value={q} onChange={(e) => setQ(e.target.value)} data-testid="outline-filter" />
      {steps.sections.map((sec) => {
        const cs = sec.cards.map((id) => byId.get(id)).filter((c) => !w || `${cardText(c, s.words)} ${line(c)}`.toLowerCase().includes(w));
        return cs.length > 0 && <div key={sec.i} className="ol-sec">
          {sec.text && <button className="ol-h" onClick={() => onGo(sec.cards[0])}>{sec.text}</button>}
          {cs.map((c) => { const on = s.live && c.when ? truth(c.when, s.bool) : null; return (
            <button key={c.id} ref={s.selectedCard === c.id ? cur : null} className={`ol-i ${s.selectedCard === c.id ? "on" : ""}`} onClick={() => onGo(c.id)} title={cardText(c, s.words)} data-testid={`ol-${c.id}`}>
              <span className="st-n">{c.n}</span><span className="grow">{line(c)}</span><Dot v={on} /></button>); })}
        </div>;
      })}
    </aside>
  );
}

/** What the selected block does, in one sentence. */
export function InWords({ steps, id, pin, s, onGo }) {
  const host = steps.host.get(id), c = steps.cards.find((x) => x.id === (pin && steps.cards.some((y) => y.id === `${id}#${pin}`) ? `${id}#${pin}` : host));
  if (!c) return null;
  const row = c.kind === "set" && c.entries.find((e) => e.id === id && (!pin || e.pin === pin));
  const when = row && c.when ? tokenText(tokens(c.when, s.words)) : null;
  const text = row ? entryText(row, s.words) : cardText(c, s.words);
  return (
    <div className="insp in-words" data-testid="in-words">
      <div className="pane-h sub">In Words</div>
      <p>{when && <>When {when}: </>}{text}.{row && row.keeps && <span className="muted"> Otherwise it keeps its value.</span>}</p>
      {onGo && <button className="btn sm" onClick={() => onGo(c.id)} data-testid="show-step">Step {c.n}{c.line !== null ? ` · line ${c.line}` : ""}</button>}
    </div>
  );
}

/** Links of the selected card. Cards of one column are joined along their left side, so the line never crosses the text. */
export function StepLink({ sourceX, sourceY, targetX, targetY, data }) {
  const left = sourceX - data.w, same = Math.abs(left - targetX) < 60, back = !same && targetX < left;
  const [x1, x2] = same ? [left, targetX] : back ? [left, targetX + data.w] : [sourceX, targetX];
  const k = same ? 14 + Math.min(16, Math.abs(targetY - sourceY) / 40) : Math.max(24, Math.abs(x2 - x1) / 2);
  const c1 = same || back ? x1 - k : x1 + k, c2 = same ? x2 - k : back ? x2 + k : x2 - k;
  return <><path className={`st-link ${data.dir}`} d={`M${x1},${sourceY} C${c1},${sourceY} ${c2},${targetY} ${x2},${targetY}`} fill="none" /><circle className={`st-end ${data.dir}`} cx={x2} cy={targetY} r="4" /></>;
}
