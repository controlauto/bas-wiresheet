// Flow view: the pictures. What they show is worked out in flow.js.
import React, { useState } from "react";
import { Handle, Position, getBezierPath } from "@xyflow/react";
import { BlockIcon } from "./Icons.jsx";
import { ValueEditor, sliderRange } from "./Canvas.jsx";
import { rowsOf, portY, fnPortY, sizeOf } from "./flow.js";

const COMPARE = { ">": "is above", ">=": "is at least", "<": "is below", "<=": "is at most", "==": "is equal to", "!=": "is not" };
const COMPARE_ICON = { ">": "above", ">=": "above", "<": "below", "<=": "below", "==": "equal", "!=": "differ" };
const GATE = { and: "All of", or: "Any of", xor: "Only one of" };
const MATH = { "+": ["add", "plus"], "−": ["subtract", "minus"], "×": ["multiply", "times"], "÷": ["divide", "divided by"], min: ["minimum", "Lowest of"], max: ["maximum", "Highest of"], abs: ["absolute", "Without sign"], limit: ["limit", "Kept between"] };

const Lamp = ({ v }) => <i className={`fl-lamp ${v === true ? "on" : v === null || v === undefined ? "none" : ""}`} title={v === true ? "True now" : v === false ? "Not true now" : "Value shown in Simulation and Live Monitoring"} />;
const In = ({ id, y }) => <Handle type="target" position={Position.Left} id={id} isConnectable={false} style={{ top: y }} />;
const Out = ({ id, y }) => <Handle type="source" position={Position.Right} id={id} isConnectable={false} style={{ top: y }} />;

/** A fixed value of the program. On a sheet that can be edited: click it, then type or drag the slider. */
function Setting({ lit, s }) {
  const [edit, setEdit] = useState(false);
  const b = lit.id && s.constant(lit.id), text = typeof lit.v === "boolean" ? (lit.v ? "On" : "Off") : `${lit.v}${lit.unit ? ` ${lit.unit}` : ""}`;
  if (edit && b) return <ValueEditor type={b.params.value_type} value={b.params.value} onDone={(v) => { setEdit(false); if (v !== undefined && v !== b.params.value) s.setConstant(lit.id, v); }} />;
  return s.canEdit && b ? <button className="fl-set nodrag" data-const={lit.id} data-testid={`fl-val-${lit.id}`} title="Click to change" onClick={(e) => { e.stopPropagation(); setEdit(true); }}>{text}</button>
    : <b className="fl-set" data-const={lit.id} title={lit.id ? "Fixed value of the program" : ""}>{text}</b>;
}
const lit = (n, id) => (n.inputs.find((i) => i.id === id) || {}).lit;

function Name({ point, s, sub }) {
  const l = s.label(point);
  return <span className="fl-name" title={`${point}${l ? ` · ${l}` : ""}`}><b>{l || point || sub}</b>{(l || sub) && <small>{l ? point : ""}{sub ? `${l ? " · " : ""}${sub}` : ""}</small>}</span>;
}
function Value({ v }) { return v ? <span className={`fl-v ${v.cls}`}>{v.text}</span> : null; }

/** Where the value is now against the setting of a comparison. */
function Bar({ v, at }) {
  const x = Number(v), t = Number(at); if (!Number.isFinite(x) || !Number.isFinite(t)) return null;
  const r = sliderRange(x, t), pc = (q) => `${Math.max(0, Math.min(100, ((q - r.min) / (r.max - r.min)) * 100))}%`;
  return <span className="fl-bar" title={`Now ${x}, setting ${t}`}><u style={{ width: pc(x) }} /><i style={{ left: pc(t) }} /></span>;
}

function Rows({ n, s }) {
  return rowsOf(n).map((r, i) => {
    const l = r.lit && lit(n, r.lit), on = r.bool && r.port && s.live ? s.input(n, r.port) : null;
    return <div key={i} className={`fl-row ${r.head ? "head" : ""} ${r.muted ? "muted" : ""} ${on === true ? "on" : ""}`}>
      {r.head ? <><Name point={r.point} s={s} /><Value v={s.show(n.id, r.out, r.point)} /></> : <span>{r.text}</span>}
      {r.bool && s.live && <Lamp v={on} />}{l && <Setting lit={l} s={s} />}
    </div>;
  });
}

function Body({ n, s }) {
  const b = n.inputs[1] && n.inputs[1].lit, a = n.inputs[0];
  switch (n.kind) {
    case "sensor": return <><Name point={n.point} s={s} sub={n.memory ? "last scan" : ""} /><Value v={s.show(n.node || n.id, "out", n.point)} /></>;
    case "output": return <><Name point={n.point} s={s} /><Value v={s.show(n.src.node, n.src.port, n.point)} /></>;
    case "pin": return <><span className="fl-name" title={s.describe(n.src)}><b>{s.describe(n.src)}</b><small>from {s.fnName(n.src)}</small></span><Value v={s.show(n.id, "out", n.point)} /></>;
    case "compare": return <><span className="fl-txt"><span>{COMPARE[n.op]} {b && <Setting lit={b} s={s} />}</span>{s.live && b && !(a && a.lit) && <Bar v={s.input(n, "a")} at={b.v} />}</span><Lamp v={s.live ? s.value(n.id) : null} /></>;
    case "gate": return <><span className="fl-txt">{GATE[n.gate]}</span><Lamp v={s.live ? s.value(n.id) : null} /></>;
    case "delay": return <><span className="fl-txt"><span>{n.off ? "Off after" : "On after"} <b>{n.s} s</b></span></span><Lamp v={s.live ? s.value(n.id) : null} /></>;
    case "math": return <><span className="fl-txt"><span>{MATH[n.op][1]} {n.inputs.filter((i) => i.lit).map((i) => <Setting key={i.id} lit={i.lit} s={s} />)}</span></span><Value v={s.show(n.id, "out")} /></>;
    default: return null;
  }
}
const ICON = (n, s) => (n.kind === "sensor" ? (n.memory ? "memory" : "sensor") : n.kind === "compare" ? COMPARE_ICON[n.op] : n.kind === "gate" ? n.gate : n.kind === "math" ? MATH[n.op][0] : n.kind === "delay" ? (n.off ? "off_delay" : "on_delay")
  : n.kind === "set" ? (n.rows.some((r) => /^OUT/.test(r.point)) ? "output" : "select") : n.kind === "choose" ? "select" : n.kind === "block" ? (s.type(n.ref.id) || "function") : n.kind);

export function FlowNode({ data }) {
  const { n, s } = data, tall = ["set", "choose", "block"].includes(n.kind), inputs = n.inputs || [], b = n.kind === "block" ? s.constant(n.block) : null;
  const issue = s.issue(n);
  return (
    <div className={`fl k-${n.kind} ${tall ? "tall" : ""} ${s.selected(n) ? "sel" : ""} ${s.trace(n)} ${issue ? "err" : ""}`} data-testid={`fl-${n.id}`} title={issue || undefined}>
      <span className="fl-ic"><BlockIcon type={ICON(n, s)} /></span>
      {!tall && <div className="fl-body"><Body n={n} s={s} /></div>}
      {tall && <div className="fl-head">
        {n.kind === "set" && n.rows.length === 1 ? <><Name point={n.rows[0].point} s={s} /><Value v={s.show(n.id, "o0", n.rows[0].point)} /></>
          : <><span className="fl-name"><b>{n.kind === "set" ? "Set together" : n.kind === "choose" ? "Choose" : n.code ? "Line without a block" : s.title(b)}</b></span>{n.kind === "choose" && <Value v={s.show(n.id, "out")} />}</>}
      </div>}
      {tall && <div className="fl-rows"><Rows n={n} s={s} />{n.kind === "block" && n.outputs.length > 0 && <div className="fl-outs">{n.outputs.map((o) => <div key={o.id} className="fl-row"><Value v={s.show(n.id, o.id)} /><span>{o.label}</span></div>)}</div>}
        {n.code && <code title={n.code}>{n.code}</code>}</div>}
      {inputs.filter((i) => i.from).map((i) => <In key={i.id} id={i.id} y={portY(n, i.id)} />)}
      {n.kind === "output" && <In id="in" y={24} />}
      {(n.outputs || []).map((o) => <Out key={o.id} id={o.id} y={portY(n, o.id, true)} />)}
    </div>
  );
}

/** A function, closed: what goes in, what comes out, and a button to look inside. */
export function FunctionNode({ id, data }) {
  const { f, s } = data;
  return (
    <div className={`fl fn ${s.selectedFn === f.key ? "sel" : ""} ${s.traceFn ? s.traceFn(f) : ""}`} data-testid={`fn-${f.key}`} title={`${f.text || f.name} · ${f.count} ${f.count === 1 ? "block" : "blocks"}${f.line ? ` · line ${f.line}` : ""}`}>
      <span className="fl-ic"><BlockIcon type="function" /></span>
      <div className="fl-head"><span className="fl-name"><b>{f.name}</b></span>
        <button className="fl-open nodrag" onClick={(e) => { e.stopPropagation(); s.open(f.key); }} data-testid={`open-${f.key}`}>Open</button></div>
      <div className="fn-ports"><div>{f.ins.map((p) => <div key={p.id} className="fl-row" title={p.title}><span>{p.label}</span>{p.memory && <em title="What the last scan left">↺</em>}</div>)}</div>
        <div>{f.outs.map((p) => <div key={p.id} className="fl-row out" title={p.title}><span>{p.label}</span><Value v={p.value} /></div>)}</div></div>
      {f.ins.map((p) => !p.memory && <Handle key={p.id} type="target" position={Position.Left} id={p.id} isConnectable={!!s.connect} style={{ top: fnPortY(f.ins, p.id) }} />)}
      {f.outs.map((p) => <Handle key={p.id} type="source" position={Position.Right} id={p.id} isConnectable={!!s.connect} style={{ top: fnPortY(f.outs, p.id) }} />)}
    </div>
  );
}

/** The other end of a wire that leaves the open function. */
export function StubNode({ data }) {
  return (
    <div className={`fl-stub ${data.dir}`} title={`${data.title}${data.where ? ` · ${data.where}` : ""}. Double-click to go there`}>
      <b>{data.title}</b>{data.where && <small>{data.where}</small>}
      {data.dir === "from" ? <Handle type="source" position={Position.Right} id="out" /> : <Handle type="target" position={Position.Left} id="in" />}
    </div>);
}

export function FlowEdge({ id, sourceX, sourceY, targetX, targetY, data }) {
  const [d] = getBezierPath({ sourceX, sourceY, targetX, targetY, sourcePosition: Position.Right, targetPosition: Position.Left });
  return <g className={`fl-wire ${data.state} ${data.back ? "back" : ""} ${data.cls || ""}`} data-testid={`wire-${id}`}><path d={d} />{data.neg && <circle cx={targetX - 11} cy={targetY} r="5"><title>Inverted: works when this is off</title></circle>}</g>;
}

/** Library tab: the functions of the open sheet. */
export function FunctionList({ list, current, onGo }) {
  return <div className="fn-list">{list.map((f) => <button key={f.key} className={`lib-item ${current === f.key ? "on" : ""}`} style={{ "--cat": "#6f9bd1" }} onClick={() => onGo(f.key)} title={f.text || f.name} data-testid={`fnlist-${f.key}`}>
    <span className="lib-icon"><BlockIcon type="function" /></span><span className="lib-label">{f.name}</span></button>)}
    {!list.length && <div className="muted small pad">No functions yet. Select two or more blocks, then right-click and choose Make Function.</div>}</div>;
}

/** Library tab: the templates. A click opens the same dialog as Sheet > New from Template. */
export function TemplateList({ list, error, q, disabled, onPick }) {
  if (error) return <div className="errtxt pad">{error}</div>;
  if (!list) return <div className="muted small pad">Reading templates…</div>;
  const hit = list.filter((t) => `${t.template.name} ${t.template.description || ""} ${t.template.category || ""}`.toLowerCase().includes(q));
  return <div className="tpl-list">{hit.map((t) => <button key={t.template.id} className={`lib-item ${disabled ? "dis" : ""}`} disabled={disabled} style={{ "--cat": "#e0a526" }} onClick={() => onPick(t.template.id)} title={t.template.description} data-testid={`tpl-${t.template.id}`}>
    <span className="lib-icon"><BlockIcon type="template" /></span><span className="lib-label">{t.template.name}</span><span className="lib-desc">{t.template.description}</span></button>)}
    {!hit.length && <div className="muted small pad">No template matches.</div>}</div>;
}
export { sizeOf };
