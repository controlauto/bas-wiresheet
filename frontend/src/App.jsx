import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import {
  ReactFlow, ReactFlowProvider, Background, Controls, MiniMap, Handle, Position, BaseEdge, EdgeLabelRenderer,
  getBezierPath, NodeChangeset, EdgeChangeset, useReactFlow, useInternalNodes, useViewportStore,
} from "@xyflow/react";
import { routeAll, planRoutes, roundedPath, elbowPoints, labelPoint, junctions } from "./router.js";
import RT from "../../custom_components/bas_wiresheet/runtime/runtime.js";
import {
  sheetToFlow, flowToSheet, defaultParams, newId, resolvePortType, resolvePortUnit, fmtValue, fmtTime, fmtAge,
  qualityLabel, FRESH_CLASS, SCHEMA, t3LiveSnapshot, stateMapPoints, cloneSelection, nodeTypeOf,
} from "./model.js";
import { Faceplate, PANEL_TYPES, TerminalPanel } from "./Faceplate.jsx";
import { transferText, typedOk } from "./confirm.js";
import { Approvals } from "./Approvals.jsx";
import { Simulator } from "./Simulator.jsx";
import { pollLoop } from "./poll.js";
import {
  loadView, saveView, inlineConstants, withOwnConstants, carryConstants, foldedInputs, compatiblePort, alignNodes, moveNodes,
  findBlocks, neighbours, sameEdit, hasImportLayout, spreadColumns, programLayout, placeNodes, pushRecent, constantText, constantName,
} from "./view.js";
import { Menu, ContextMenu, Palette, FindBar, InlineValue, SetValue, ConstantPill, SHORTCUTS } from "./Canvas.jsx";
import { buildSteps, pointKey, commonPrefix, cardText, OP_TEXT } from "./steps.js";
import { InWords } from "./InWords.jsx";
import { BlockIcon } from "./Icons.jsx";
import { FolderNode, TagNode, FrameNode } from "./Folders.jsx";
import { folderName, canvasView, realEnd, arrangeView, arrangeSheet, framesOf, snap } from "./folders.js";
import { given, listed, shortText } from "./names.js";
import { glyph, portY, folderPortY, folderRows, HEAD, SUB } from "./glyph.js";
import { plainLabel, closesLoop } from "./view.js";
import { assignments, codeMap } from "./codemap.js";
import * as Recovery from "./recovery.js";
import { SimTimeline, SimTests } from "./SimTools.jsx";
import { outputOf, record } from "./simtest.js";
import { ControllerMatch, MatchDialog, useControllerMatch } from "./Match.jsx";
import { traceSignal } from "./trace.js";
import { CompareDialog, DraftConflictDialog, ExposeDialog, FindSheetDialog, ReconcileDialog, isDraftConflict } from "./Ops.jsx";
import SCENARIOS from "./scenarios.js";
import Explorer from "./Explorer.jsx";
import { Workbench } from "./Workbench.jsx";
import { CodeView } from "./CodeView.jsx";
import { Checks, Compiler, CrossRefs, Docs, LivePanel, Memory, ProgramHeader, References, SheetEvents, SimLimits, Watch, WhyPanel, checksOf } from "./Side.jsx";
import { addFunction, fromFunction, toFunction } from "./functions.js";
import { compatibleReplacement, insertIntoWire, suggestionsFor } from "./editing.js";
import { programRef } from "./project.js";
import { History, TrendChart, buildDocument, SheetRuntime, TemplateDialog } from "./Extras.jsx";



import { Ctx } from "./ctx.js";
const useCtx = () => useContext(Ctx);
const CONTROLLER_TEXT = {
  ok: "timers and locals from the running controller program",
  none: "reading the controller program…",
  error: "controller program could not be read: timers show No Telemetry",
  stale: "controller program read is old: timers show No Telemetry",
  empty: "the controller program slot is empty: timers show No Telemetry",
  different: "the program on the controller is not this sheet: timers show No Telemetry",
  unverified: "this sheet cannot be matched to the controller program: timers show No Telemetry",
  stopped: "the controller program is stopped: timers show No Telemetry",
};
const MODE = { EDIT: "Edit", SIM: "Simulation", LIVE: "Live Monitoring" };

/* ======================= block identity ======================= */
// One hue per block family (reference categorical palette, dark steps, validated on the panel surface).
export const CATEGORY_STYLE = {
  Inputs: { color: "#1f9d6b", tag: "IN" }, T3000: { color: "#199e70", tag: "T3" }, Modbus: { color: "#2fb5c4", tag: "MB" }, Logic: { color: "#9085e9", tag: "LOG" },
  Math: { color: "#c98500", tag: "MATH" }, Control: { color: "#d55181", tag: "CTL" }, Timers: { color: "#d95926", tag: "TMR" },
  "Data Quality": { color: "#0ca30c", tag: "DQ" }, Alarms: { color: "#e66767", tag: "ALM" }, Displays: { color: "#8b97a8", tag: "DSP" },
  HVAC: { color: "#e0a526", tag: "HVAC" },
};
/* Blocks that run only on one kind of sheet (shown everywhere, marked elsewhere). */
const T3_ONLY = ["t3_read", "t3_write", "t3_panel_in", "t3_panel_out", "modbus_read", "modbus_write", "cb_local_read", "cb_local_write"];
const MONITORING_ONLY = ["entity_input", "data_freshness", "average", "rate", "ramp"];
function libOnly(type, mode) {
  if (type === "cb_unmapped") return "Generated sheets only";
  if (mode === "t3000" && MONITORING_ONLY.includes(type)) return "Monitoring sheets only";
  if (mode !== "t3000" && T3_ONLY.includes(type)) return "T3000 sheets only";
  return null;
}

function fmtPortValue(o) {
  if (!o) return null;
  if (o.q !== "good") return { text: o.q === "no_telemetry" ? "—" : o.q === "unavailable" ? "n/a" : "?", cls: "bad" };
  const v = o.v;
  if (v === true) return { text: "ON", cls: "on" };
  if (v === false) return { text: "OFF", cls: "off" };
  if (typeof v === "number") return { text: `${Math.abs(v) >= 1000 ? v.toFixed(0) : Number(v.toFixed(2))}${o.unit ? ` ${o.unit}` : ""}`, cls: "num" };
  return { text: String(v).slice(0, 14), cls: "txt" };
}

/* ======================= block node ======================= */
/** What the second line of a block says: the kind of block when the title is a name, then its number, address or setting. */
function subOf(b, def, title, c = {}) {
  const p = b.params || {};
  // a point: its address, then the controller's label when the title is another name, or that the controller has none
  const at = /^t3_(read|write)$/.test(b.type) ? String(p.point || "").toUpperCase() : b.assign && !/^L:/.test(b.assign) ? String(b.assign) : "";
  if (at) { const l = c.pointTag ? c.pointTag(at) : null, kind = title === def.label ? "" : def.label; return { kind: b.assign ? "" : kind, what: [title.toUpperCase().includes(at) ? "" : at, l === "" ? "no label" : l && !title.toUpperCase().includes(l.toUpperCase()) ? l : "", b.assign && Array.isArray(b.seq) ? `line ${b.seq[0]}` : ""].filter(Boolean).join(" · ") }; }
  const what = { t3_read: p.point ? String(p.point).toUpperCase() : "No point selected", t3_write: p.point ? String(p.point).toUpperCase() : "No point selected", compare: `A ${OP_TEXT[p.op] || ">"} B`,
    modbus_read: `ID ${p.slave} · ${MB_SHORT[p.register_type] || p.register_type} ${p.address}`, modbus_write: `ID ${p.slave} · ${MB_SHORT[p.register_type] || p.register_type} ${p.address}`,
    entity_input: p.entity_id || "No entity selected", constant: constantText(b), cb_local_read: p.name, cb_local_write: p.name, cb_unmapped: p.code, alarm: p.severity, edge: p.edge }[b.type];
  return { kind: title === def.label ? "" : def.label, what: (b.label === "Reached" && Array.isArray(b.seq) ? `line ${b.seq[0]}` : "") || (what === title ? "" : what) || (b.assign ? String(b.assign).replace(/^L:/, "") : "") };
}
/** The shape of a block: what it shows, its size and where its ports are (glyph.js). */
function glyphOf(b, c) {
  const def = c.catalog.blocks[b.type]; if (!def) return null;
  const title = blockTitle(b, def, c, b.id), sub = subOf(b, def, title.text, c), issues = c.issuesByBlock[b.id] || [], wireAt = (p) => c.wiredIn.has(`${b.id}:${p}`);
  const idle = c.view.compact ? foldedInputs(def.inputs, (p) => wireAt(p) || issues.some((i) => i.port === p)) : [], open = c.unfolded.has(b.id);
  const macro = def.macro ? def.params.slice(0, 3).map((p) => ({ id: `p:${p.id}`, label: p.label.split(" (")[0], set: String((b.params || {})[p.id] ?? p.default) })) : [];
  return { ...glyph(b, def, { title: title.text, sub: sub.kind || sub.what ? "1" : "", folded: open ? [] : idle, canFold: open && idle.length > 0, macro, controller: !!c.t3Instance }), sub: sub.kind || sub.what ? sub : null, none: title.none, folded: !open && idle.length > 0 };
}

function BlockNode({ id, data, selected }) {
  const c = useCtx();
  const b = data.block;
  const def = c.catalog.blocks[b.type];
  if (!def) return <div className="blk blk-unknown">Unknown block {b.type}</div>;
  const issues = c.issuesByBlock[id] || [];
  const err = issues.some((i) => i.severity === "error");
  const warn = !err && issues.length > 0;
  const out = c.snapshot && c.snapshot.blocks[id];
  const eq = b.type === "entity_input" && b.params && b.params.equipment && c.equipment[b.params.equipment];
  const disp = c.snapshot && c.snapshot.displays[id];
  const tr = c.trace;
  const tcls = !tr ? "" : tr.start.id === id && tr.start.kind !== "point" ? "trace-start" : tr.up.has(id) && tr.down.has(id) ? "trace-both"
    : tr.up.has(id) ? "trace-up" : tr.down.has(id) ? "trace-down" : "trace-dim";
  const near = c.focus && !tr && c.focus.blocks.has(id) && !selected ? "near" : "";
  if (b.type === "constant" && c.view.constants !== "full") {
    return <ConstantPill id={id} block={b} selected={selected} issues={issues} cls={`${tcls} ${near}`} wired={c.wiredOut.has(`${id}:value`)} color={c.catalog.port_types[b.params.value_type || "number"]?.color} />;
  }
  const g = c.glyphOf(b), idle = c.mode === MODE.EDIT;
  const calc = c.snapshot && c.snapshot.calculated && c.snapshot.calculated[id];
  const off = calc !== undefined && calc !== null && disp && disp.value.q === "good" && Math.abs(Number(disp.value.v) - calc) > 0.05;
  const st = (out && out.state) || {};
  const state = { remaining: st.remaining_s != null ? `${Math.ceil(st.remaining_s)} s` : null, elapsed: st.elapsed_s != null ? `${st.elapsed_s.toFixed(1)} s` : st.remaining_s != null ? `${Math.ceil(st.remaining_s)} s left` : null, integral: st.integral != null ? Number(st.integral).toFixed(2) : null };
  const show = (v) => { const f = v && fmtPortValue(v); return f ? <b className={`sv ${f.cls}`} title={v.reason || ""}>{f.text}</b> : idle ? null : <b className="sv none">—</b>; };
  return (
    <div className={`${tcls} ${near} blk cat-${(def.category || "").replace(/\s+/g, "-").toLowerCase()} ${selected ? "sel" : ""} ${c.arrived === id ? "arrived" : ""} ${err ? "err" : warn ? "warn" : ""} ${disp && disp.value && disp.value.alarm ? "alarm-on" : ""}`}
      style={{ "--cat": colorOf(b.type, def), width: g.w, height: g.h }} data-testid={`block-${id}`} title={issues.length ? issues[0].message : undefined}>
      <div className="blk-head">
        <span className="blk-icon"><BlockIcon type={b.type} /></span>
        <span className={`blk-name ${g.none ? "muted" : ""}`} data-testid={`title-${id}`} title={g.title}>{g.title}</span>
        {b.note && <span className="blk-note" title={b.note} data-testid={`note-${id}`}>✎</span>}
        {issues.length > 0 && <span className="blk-flag">!</span>}
        {eq && <span className="blk-flag comm" title={`${b.params.equipment}: ${eq.status} since ${eq.since}`}>CP</span>}
      </div>
      <div className="blk-far" aria-hidden="true">{g.title}</div>
      {g.sub && <div className="blk-sub"><span>{g.sub.kind}</span><span className="mono" title={g.sub.what} data-testid={/^t3_/.test(b.type) ? `pt-number-${id}` : `sub-${id}`}>{g.sub.what}</span></div>}
      {g.rows.map((r) => {
        if (r.kind === "more") return <button key="more" className="slot more nodrag" onClick={(e) => { e.stopPropagation(); c.toggleFold(id); }} data-testid={`more-${id}`} title={g.folded ? "Show the optional inputs that are not used" : "Hide the optional inputs that are not used"}>{g.folded ? "▸" : "▾"} {r.label}</button>;
        if (r.kind === "prop") {
          const v = r.id === "display" ? show(disp && disp.value) : r.set !== undefined ? <b className="sv set">{r.set}</b> : state[r.id] ? <b className="sv num" data-testid={`ctl-${id}`}>{state[r.id]}</b> : <b className="sv none">—</b>;
          return <div key={`p${r.id}`} className="slot prop" data-testid={r.id === "display" ? `disp-${id}` : undefined}><span>{r.label}</span>{v || <b className="sv none">—</b>}</div>;
        }
        const p = r.port, t = resolvePortType(b, p, c.catalog), type = c.catalog.port_types[t] || {};
        if (r.kind === "out") {
          const u = resolvePortUnit(b, p, c.hass);
          return <div key={`o${p.id}`} className="slot out" title={`${p.label}: ${type.label || t}`}><span>{p.label}</span><span data-testid={`pv-${id}-${p.id}`} className="svs">{show(out && out.outputs[p.id])}{idle && u && <em>{u}</em>}</span>
            <Handle type="source" position={Position.Right} id={p.id} className={`pt-${t}`} style={{ "--port": type.color }} /></div>;
        }
        const fixed = c.inline.at[`${id}:${p.id}`] && c.nodeById[c.inline.at[`${id}:${p.id}`].id], wire = c.wireInto[`${id}:${p.id}`];
        return <div key={`i${p.id}`} className={`slot in ${issues.some((i) => i.port === p.id) ? "bad" : ""}`} title={`${p.label}: ${type.label || t}${p.required ? "" : ", optional"}`}>
          <Handle type="target" position={Position.Left} id={p.id} className={`pt-${t}${wire ? " wired" : ""}`} style={{ "--port": type.color }} />
          <span>{p.label}</span>
          {fixed ? <InlineValue constant={fixed} c={c} /> : b.type === "t3_write" && calc !== undefined && calc !== null ? <b className={`sv ${off ? "diff" : "num"}`} title={off ? "The point does not have the value that the logic gives" : "Result of the logic"} data-testid={`calc-${id}`}>{Number(calc.toFixed ? calc.toFixed(2) : calc)}</b>
            : wire && c.mode === MODE.EDIT && c.namedInto[`${id}:${p.id}`] ? <i className="ref" title={`From ${c.namedInto[`${id}:${p.id}`]}`} data-testid={`ref-${id}-${p.id}`}>‹ {c.namedInto[`${id}:${p.id}`]}</i> : wire ? show(c.snapshot && c.snapshot.wires[wire]) : !c.readOnly && (t === "number" || t === "boolean") ? <SetValue id={id} port={p.id} type={t} c={c} /> : null}
        </div>;
      })}
    </div>
  );
}

/* ======================= wire ======================= */
const TRACE_UP = "#39c5e8", TRACE_DOWN = "#f5a524", TRACE_BOTH = "#d062e8";
function traceStyle(tr, id, base) {
  if (!tr) return base;
  const up = tr.upWires.has(id), down = tr.downWires.has(id);
  if (!up && !down) return { ...base, opacity: 0.18 };
  return { ...base, stroke: up && down ? TRACE_BOTH : up ? TRACE_UP : TRACE_DOWN, strokeWidth: 3.5, strokeDasharray: up && !down ? "7 4" : base.strokeDasharray };
}

function TraceControls({ node, pin }) {
  const c = useCtx();
  const b = node.data.block;
  const def = c.catalog.blocks[b.type] || { inputs: [], outputs: [] };
  const point = pin || (b.params && typeof b.params.point === "string" && /^(IN|OUT|VAR)\d+$/i.test(b.params.point) ? b.params.point.toUpperCase() : null);
  const t = c.trace;
  const name = (id) => { const n = c.nodeById[id]; return n ? n.data.block.label || id : id; };
  return (
    <div className="insp trace-box" data-testid="trace-box">
      <div className="pane-h sub">Trace Signal</div>
      <div className="row">
        <button className="btn sm" onClick={() => c.setTraceStart({ kind: "block", id: node.id })} data-testid="trace-block">Trace Block</button>
        {point && <button className="btn sm" onClick={() => c.setTraceStart({ kind: "point", point })} data-testid="trace-point">Trace {point}</button>}
      </div>
      {!PANEL_TYPES[b.type] && <div className="trace-ports small">
        {def.inputs.map((p) => <button key={`i${p.id}`} className="btn xs" onClick={() => c.setTraceStart({ kind: "port", id: node.id, port: p.id, dir: "in" })} data-testid={`trace-in-${p.id}`}>⇠ {p.label}</button>)}
        {def.outputs.map((p) => <button key={`o${p.id}`} className="btn xs" onClick={() => c.setTraceStart({ kind: "port", id: node.id, port: p.id, dir: "out" })} data-testid={`trace-out-${p.id}`}>{p.label} ⇢</button>)}
      </div>}
      {t && <div className="small" data-testid="trace-summary">
        <div><span className="trace-key up" /> Upstream {t.up.size} · <span className="trace-key down" /> Downstream {t.down.size}{t.points.size ? ` · points ${[...t.points].join(", ")}` : ""}</div>
        {t.notes.map((n) => <div key={n} className={/Feedback/.test(n) ? "warn-txt" : "muted"}>{n}</div>)}
        {Object.entries(t.via).map(([mid, v]) => (
          <div key={mid} className="mono" data-testid={`trace-via-${mid}`}>{name(mid)}:{" "}
            {v.up.in.length || v.up.out.length ? `upstream enters at ${v.up.in.join(", ") || "—"}, leaves at ${v.up.out.join(", ") || "—"}; ` : ""}
            {v.down.in.length || v.down.out.length ? `downstream enters at ${v.down.in.join(", ") || "—"}, leaves at ${v.down.out.join(", ") || "—"}` : ""}</div>))}
        <button className="btn sm" onClick={() => c.setTraceStart(null)} data-testid="trace-clear-insp">Clear Trace</button>
      </div>}
    </div>
  );
}
/* The block or wire under the pointer. Kept outside React state: only the wires that change are drawn again. */
const hover = { id: null, subs: new Set(), timer: 0, set(id, wait = 180) { clearTimeout(hover.timer); hover.timer = setTimeout(() => { if (hover.id !== id) { hover.id = id; hover.subs.forEach((f) => f()); } }, wait); } };
const subscribeHover = (f) => { hover.subs.add(f); return () => hover.subs.delete(f); };
const NONE = new Set();
const SIGNAL = { on: "#f2a93b", off: "#6b7684", num: "#5aa9e6", none: "#525c68" };
function BasEdge(props) {
  const c = useCtx();
  const { id, sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition, selected } = props;
  const pointed = React.useSyncExternalStore(subscribeHover, () => hover.id !== null && (hover.id === id || hover.id === props.source || hover.id === props.target));
  const byName = c.wireStyle !== "curved" && c.byName.has(id), closed = byName && !pointed && !selected && !c.revealed.has(id) && !(c.trace && (c.trace.upWires.has(id) || c.trace.downWires.has(id)));
  let path, lx, ly;
  if (c.wireStyle === "curved") [path, lx, ly] = getBezierPath({ sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition });
  else {
    let pts = c.routes && c.routes[id];
    // the cached route is valid only while both ends are where it was computed (not while a block is dragged)
    const ok = pts && Math.abs(pts[0][0] - sourceX) < 2 && Math.abs(pts[0][1] - sourceY) < 2
      && Math.abs(pts[pts.length - 1][0] - targetX) < 2 && Math.abs(pts[pts.length - 1][1] - targetY) < 2;
    if (!ok) pts = elbowPoints(sourceX, sourceY, targetX, targetY);
    else { pts = pts.map((q) => [...q]); pts[0] = [sourceX, sourceY]; pts[pts.length - 1] = [targetX, targetY]; }
    path = roundedPath(pts, 4);
    [lx, ly] = labelPoint(pts);
  }
  const issues = c.issuesByWire[id] || [];
  const v = c.snapshot && c.snapshot.wires[id];
  // with values: blue carries a number, amber is on, grey is off
  const sig = !v ? "" : v.q !== "good" ? "none" : typeof v.v === "boolean" ? (v.v ? "on" : "off") : "num";
  const color = issues.some((i) => i.severity === "error") ? "var(--bad)" : sig ? SIGNAL[sig] : c.wireColor(id);
  if (closed && !issues.length) return (<g className="by-name" opacity={c.trace ? 0.18 : 1}>
    <BaseEdge id={id} path={`M${sourceX},${sourceY} h13 M${targetX - 13},${targetY} h13`} interactionWidth={14} style={{ stroke: color, strokeWidth: 1.6 }} />
    <circle cx={sourceX + 16} cy={sourceY} r="3" fill="none" stroke={color} strokeWidth="1.6" /><circle cx={targetX - 16} cy={targetY} r="3" fill="none" stroke={color} strokeWidth="1.6" /></g>);
  return (
    <>
      <BaseEdge id={id} path={path} interactionWidth={18} style={traceStyle(c.trace, id, { stroke: color, strokeWidth: selected || (byName && pointed) || (c.focus && c.focus.wires.has(id)) ? 3 : sig === "on" ? 2.2 : 1.6, strokeDasharray: issues.length ? "6 4" : undefined, ...(c.focus && !c.trace && !issues.length && !c.focus.wires.has(id) ? { opacity: 0.3 } : {}) })} />
      {(c.joints[id] || []).map(([x, y]) => <circle key={`${x},${y}`} cx={x} cy={y} r="3.2" fill={color} opacity={c.trace || (c.focus && !c.focus.wires.has(id)) ? 0.3 : 1} />)}
      {issues.length > 0 && (
        <EdgeLabelRenderer>
          <div className="edge-label bad" style={{ transform: `translate(-50%,-50%) translate(${lx}px,${ly}px)` }}>
            Invalid connection
          </div>
        </EdgeLabelRenderer>
      )}
    </>
  );
}

function PanelNode({ id, data, selected }) {
  const c = useCtx();
  return <Faceplate id={id} block={data.block} selected={selected} c={c} />;
}

// what a block reads is green and what it writes is blue, whatever its category
const BLOCK_COLOR = { t3_write: "#2f7fd6", modbus_write: "#2f7fd6", constant: "#7d8b9c" };
const colorOf = (type, d) => BLOCK_COLOR[type] || (CATEGORY_STYLE[(d || {}).category] || {}).color || "#8b97a8";
const nodeTypes = { bas: BlockNode, panel: PanelNode, folder: FolderNode, stub: TagNode, frame: FrameNode };
const edgeTypes = { bas: BasEdge };
const GRID = [10, 10];

/* ======================= inspector ======================= */
function ParamField({ def, value, onChange, readOnly, hass, error, options }) {
  const id = `p-${def.id}`;
  let input;
  if (def.kind === "enum") {
    input = (
      <select id={id} value={value ?? ""} disabled={readOnly} onChange={(e) => onChange(e.target.value)}>
        {def.options.map((o) => <option key={o} value={o}>{o}</option>)}
      </select>
    );
  } else if (def.kind === "number") {
    input = <input id={id} type="number" value={value ?? ""} disabled={readOnly} onChange={(e) => onChange(e.target.value === "" ? null : Number.isNaN(e.target.valueAsNumber) ? e.target.value : e.target.valueAsNumber)} />;
  } else if (def.kind === "entity") {
    input = (
      <>
        <input id={id} list="bas-entities" value={value ?? ""} disabled={readOnly} onChange={(e) => onChange(e.target.value.trim())} placeholder="sensor.example" />
        <datalist id="bas-entities">{Object.keys(hass.states).sort().map((k) => <option key={k} value={k}>{hass.states[k].attributes.friendly_name}</option>)}</datalist>
      </>
    );
  } else if (options) {
    input = (
      <>
        <input id={id} list="bas-points" value={value ?? ""} disabled={readOnly} onChange={(e) => onChange(e.target.value.trim().toUpperCase())} placeholder="VAR120" data-testid="point-input" />
        <datalist id="bas-points">{options.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}</datalist>
      </>
    );
  } else if (def.kind === "list") {
    input = <input id={id} value={(value || []).join(", ")} disabled={readOnly} onChange={(e) => onChange(e.target.value.split(",").map((s) => s.trim()).filter(Boolean))} placeholder="comma separated" />;
  } else if (def.kind === "text") {
    input = <textarea id={id} rows={4} value={value ?? ""} disabled={readOnly} onChange={(e) => onChange(e.target.value)} />;
  } else if (def.kind === "value") {
    input = null;
  } else {
    input = <input id={id} value={value ?? ""} disabled={readOnly} onChange={(e) => onChange(e.target.value)} />;
  }
  if (!input) return null;
  return (
    <label className={`field ${error ? "bad" : ""}`} htmlFor={id}>
      <span>{def.label}{def.required ? " *" : ""}{def.unit ? ` (${def.unit})` : ""}</span>
      {input}
      {def.help && <small>{def.help}</small>}
      {error && <small className="errtxt">{error}</small>}
    </label>
  );
}

/** Point label as configured on the controller (falls back to null when the point is unknown). */
// The block's title says what it is; the line below gives its number, value or address. A title never repeats that line.
const own = (t, not) => { const v = t === undefined || t === null ? "" : String(t).trim(); return v && !not.some((n) => n && v.toUpperCase() === String(n).trim().toUpperCase()) ? v : null; };
function blockTitle(b, def, c, id) {
  const p = b.params || {};
  if (b.type === "t3_read" || b.type === "t3_write") {
    const pt = p.point ? String(p.point).toUpperCase() : "";
    // the controller's label or description of the point; a block name that only repeats the point number does not count
    const name = (c.pointLabel && c.pointLabel(pt)) || own(String(b.label || "").replace(new RegExp(`^${pt}\\b\\s*`, "i"), ""), [pt, def.label]);
    const as = c.view && c.view.names; if (name && pt && as === "addresses") return { text: pt }; if (name && pt && as === "both") return { text: `${pt} ${name}` };
    return name ? { text: name } : { text: pt || def.label };
  }
  if (b.type === "status_display") return { text: own(p.label, []) || own(b.label, []) || def.label };
  if (b.assign) { const pt = String(b.assign); const nm = !/^L:/.test(pt) && c.pointLabel && c.pointLabel(pt), as = c.view && c.view.names; return { text: `Set ${!nm || as === "addresses" ? pt.replace(/^L:/, "") : as === "both" ? `${pt} ${nm}` : nm}` }; }
  if (b.type === "constant") return { text: own(b.label, [p.value, `${p.value} ${p.unit || ""}`, def.label]) || def.label };
  if (b.type === "cb_local_read" || b.type === "cb_local_write") return { text: own(b.label, [p.name, def.label]) || p.name || def.label };
  if (b.type === "entity_input") {
    const st = p.entity_id && c.hass && c.hass.states[p.entity_id];
    return { text: own(b.label, [p.entity_id, def.label]) || (st && own(st.attributes.friendly_name, [p.entity_id])) || (p.entity_id ? String(p.entity_id).split(".").pop() : def.label) };
  }
  if (b.label === "Reached" && (b.type === "and" || b.type === "or")) return { text: def.label };
  // the summary shown below the title (A > B, Delay 60 s, 0 to 100...) never doubles as the title
  const summary = { compare: `A ${p.op} B`, on_delay: `Delay ${p.delay_s} s`, off_delay: `Delay ${p.delay_s} s`, limit: `${p.low} to ${p.high}`,
    hysteresis: `On ≥ ${p.on_above} · Off ≤ ${p.off_below}`, range_check: `${p.low} … ${p.high}`, cb_unmapped: p.code }[b.type];
  return { text: own(plainLabel(b), [summary]) || own(p.label, [summary]) || def.label || id };
}

function pointName(points, point) {
  if (!points || !point) return null;
  const r = points.find((x) => `${x.category}${x.index}` === String(point).toUpperCase());
  if (!r) return null;
  // the name in Home Assistant, or the description when the name only repeats the address (OUT7, Object 35)
  return given(r.label) || given(r.description);
}
const MB_SHORT = { holding: "HR", input_register: "IR", coil: "Coil", discrete_input: "DI", holding_float_abcd: "HR float ABCD", holding_float_cdab: "HR float CDAB",
  holding_float_badc: "HR float BADC", holding_float_dcba: "HR float DCBA", input_float_abcd: "IR float ABCD", input_float_cdab: "IR float CDAB",
  input_float_badc: "IR float BADC", input_float_dcba: "IR float DCBA" };

function pointOptions(points, type) {
  return (points || [])
    .filter((p) => ["IN", "OUT", "VAR"].includes(p.category) && (type === "t3_read" || (p.category !== "IN" && p.protection !== "locked")))
    .map((p) => ({ value: `${p.category}${p.index}`, label: `${p.label} · ${p.value}${p.units ? ` ${p.units}` : ""}${p.protection === "locked" ? " · Locked" : ""}` }));
}

function BlockInspector({ node, onParam, onLabel, onDelete }) {
  const c = useCtx();
  const b = node.data.block;
  const def = c.catalog.blocks[b.type];
  const issues = c.issuesByBlock[node.id] || [];
  const ro = c.readOnly;
  const errFor = (pid) => (issues.find((i) => i.param === pid) || {}).message;
  const ent = b.type === "entity_input" && b.params.entity_id ? c.hass.states[b.params.entity_id] : null;
  return (
    <div className="insp">
      <h3>{def.label}</h3>
      <div className="muted small">{def.description}</div>
      <label className="field"><span>Block Name</span><input value={plainLabel(b) || ""} disabled={ro} onChange={(e) => onLabel(e.target.value)} data-testid="insp-block-name" /></label>
      {def.macro && c.t3Instance && def.params.some((p) => p.ha) && <div className="row">
        <button className="btn sm" disabled={ro} onClick={() => c.openExpose(node.id)} data-testid="expose-open">Expose to Home Assistant…</button>
        {b.expose && Object.keys(b.expose).length > 0 && <span className="chip ok small">{Object.keys(b.expose).length} exposed</span>}</div>}
      {def.inputs.some((p) => c.inline.at[`${node.id}:${p.id}`]) && <div className="box" data-testid="fixed-values">
        <div className="box-h">Fixed Values</div>
        {def.inputs.filter((p) => c.inline.at[`${node.id}:${p.id}`]).map((p) => { const k = c.nodeById[c.inline.at[`${node.id}:${p.id}`].id]; return k && (
          <div key={p.id} className="kv"><span>{p.label}{constantName(k.data.block) ? ` · ${constantName(k.data.block)}` : ""}</span><b><a href="#" onClick={(e) => { e.preventDefault(); c.selectNode(k.id); }} data-testid={`fixed-${p.id}`}>{constantText(k.data.block)}</a></b></div>); })}
      </div>}
      {b.type === "constant" && (c.constUses[node.id] || 0) > 1 && <div className="warn-txt small" data-testid="const-shared">Used by {c.constUses[node.id]} inputs: a change applies to all of them.</div>}
      {def.params.filter((p) => !(p.id.startsWith("ha_") && c.t3Instance)).map((p) => ( // publishing to HA: monitoring sheets only
        <ParamField key={p.id} def={p} value={b.params[p.id]} readOnly={ro} hass={c.hass} error={errFor(p.id)} onChange={(v) => onParam(p.id, v)}
          options={p.id === "point" && (b.type === "t3_read" || b.type === "t3_write") ? pointOptions(c.t3Points, b.type) : undefined} />
      ))}
      {b.type === "constant" && (
        <label className={`field ${errFor("value") ? "bad" : ""}`}>
          <span>Value *</span>
          {b.params.value_type === "boolean"
            ? <select value={String(b.params.value === true)} disabled={ro} onChange={(e) => onParam("value", e.target.value === "true")}><option value="true">True</option><option value="false">False</option></select>
            : <input type="number" value={b.params.value ?? ""} disabled={ro} onChange={(e) => onParam("value", e.target.value === "" ? null : e.target.valueAsNumber)} />}
          {errFor("value") && <small className="errtxt">{errFor("value")}</small>}
        </label>
      )}
      {b.type === "entity_input" && (
        <div className="box">
          <div className="box-h">Home Assistant Entity</div>
          {ent ? (
            <>
              <div className="kv"><span>Name</span><b>{ent.attributes.friendly_name}</b></div>
              <div className="kv"><span>State</span><b className="mono">{ent.state} {ent.attributes.unit_of_measurement || ""}</b></div>
              <div className="kv"><span>Last Report</span><b>{fmtTime(Date.parse(ent.last_reported || ""))}</b></div>
              <div className="kv"><span>Last Value Change</span><b>{fmtTime(Date.parse(ent.last_changed))}</b></div>
            </>
          ) : <div className="muted">Entity not found in this Home Assistant instance.</div>}
          {b.params.equipment && c.equipment[b.params.equipment] && (
            <div className="kv"><span>Equipment</span><b><span className="badge comm">Commissioning Pending</span> {b.params.equipment}</b></div>
          )}
        </div>
      )}
      {issues.length > 0 && <IssueList issues={issues} />}
      {!ro && onDelete && <button className="btn danger" onClick={onDelete}>Delete Block</button>}
      <div className="kv small"><span>Block ID</span><b className="mono">{node.id}</b></div>
    </div>
  );
}

function WireInspector({ edge, onDelete }) {
  const c = useCtx();
  const v = c.snapshot && c.snapshot.wires[edge.id];
  const issues = c.issuesByWire[edge.id] || [];
  const src = c.nodeById[edge.source], dst = c.nodeById[edge.target];
  const sdef = src && c.catalog.blocks[src.data.block.type], ddef = dst && c.catalog.blocks[dst.data.block.type];
  const sp = sdef && sdef.outputs.find((p) => p.id === edge.sourceHandle);
  const type = sp ? resolvePortType(src.data.block, sp, c.catalog) : "any";
  const unit = sp ? resolvePortUnit(src.data.block, sp, c.hass) : "";
  const now = c.now;
  const noTelemetry = c.mode !== MODE.EDIT && (!v || v.q === "no_telemetry" || (c.mode === MODE.LIVE && !c.liveOk));
  return (
    <div className="insp" data-testid="wire-inspector">
      <h3>Wire</h3>
      <div className={`modebar ${c.mode === MODE.SIM ? "sim" : c.mode === MODE.LIVE ? "live" : "edit"}`}>{c.mode === MODE.EDIT ? "Edit Mode · no values" : c.mode}</div>
      <div className="kv"><span>Wire ID</span><b className="mono">{edge.id}</b></div>
      <div className="kv"><span>From</span><b>{src ? `${src.data.block.label || src.id} · ${sp ? sp.label : edge.sourceHandle}` : "Missing block"}</b></div>
      <div className="kv"><span>To</span><b>{dst ? `${dst.data.block.label || dst.id} · ${edge.targetHandle}` : "Missing block"}</b></div>
      <div className="kv"><span>Type</span><b>{c.catalog.port_types[type]?.label || type}</b></div>
      {c.mode !== MODE.EDIT && (
        <div className="box">
          {noTelemetry && <div className="notel">No Telemetry{c.mode === MODE.LIVE && !c.liveOk ? " · no live result from the runtime" : ""}</div>}
          <div className="kv"><span>Value</span><b className="mono big">{v ? fmtValue({ ...v, unit: null }) : "—"}</b></div>
          <div className="kv"><span>Unit</span><b>{(v && v.unit) || unit || "None"}</b></div>
          <div className="kv"><span>Quality</span><b className={`q-${v ? v.q : "none"}`}>{v ? qualityLabel(v.q) : "—"}</b></div>
          {v && v.reason && <div className="kv"><span>Detail</span><b>{v.reason}</b></div>}
          <div className="kv"><span>Source Entity</span><b className="mono">{(v && v.src) || "Derived (no direct source)"}</b></div>
          <div className="kv"><span>Last Report</span><b>{fmtTime(v && v.reported)}</b></div>
          <div className="kv"><span>Data Age</span><b>{v && v.reported != null ? fmtAge(now - v.reported) : "Not available"}</b></div>
          <div className="kv"><span>Last Value Change</span><b>{fmtTime(v && v.changed)}</b></div>
          <div className="muted small">Last Report is the time Home Assistant last wrote the state (last_reported). Data Age is measured from it, never from the value-change time.</div>
        </div>
      )}
      {issues.length > 0 && <IssueList issues={issues} />}
      {!c.readOnly && <button className="btn danger" onClick={onDelete}>Delete Wire</button>}
    </div>
  );
}

function IssueList({ issues, onPick }) {
  return (
    <ul className="issues">
      {issues.map((i, k) => (
        <li key={k} className={i.severity} onClick={onPick ? () => onPick(i) : undefined}>
          <b>{i.severity === "error" ? "Error" : "Warning"}</b> {i.message}
          {(i.block || i.wire) && <span className="mono muted"> [{i.wire ? `wire ${i.wire}` : `block ${i.block}`}{i.param ? ` · ${i.param}` : ""}{i.port ? ` · ${i.port}` : ""}]</span>}
        </li>
      ))}
    </ul>
  );
}

/* ======================= simulation ======================= */
function useSimulation(sheet, active) {
  const outs = useMemo(() => sheet.blocks.filter((b) => /_write$/.test(b.type) || b.assign || /^(alarm|latch|on_delay|off_delay)$/.test(b.type)).map((b) => b.id), [sheet]);
  const [tick, setTick] = useState(0);
  const sim = useRef(null);
  const sheetKey = useMemo(() => JSON.stringify({ b: sheet.blocks.map((b) => [b.id, b.type, b.params]), w: sheet.wires }), [sheet]);
  const note = (s) => outs.forEach((id) => { const o = outputOf(sheet, s.snapshot, id); record((s.lines[id] = s.lines[id] || []), (s.clock - s.start) / 1000, o && (o.q === undefined || o.q === "good") ? o.v : null); });
  const build = useCallback((scenario) => {
    let rt;
    try {
      let sh = sheet;
      if (scenario && scenario.param_overrides) {
        sh = JSON.parse(JSON.stringify(sheet));
        sh.blocks.forEach((b) => { const o = scenario.param_overrides[b.id]; if (o) Object.assign(b.params, o); });
      }
      rt = RT.createRuntime(sh, { feedback: true });
    } catch (e) { sim.current = { error: e.message }; setTick((x) => x + 1); return; }
    const src = RT.createSourceEmulator(rt);
    const start = scenario ? Date.parse(scenario.start) : Date.now();
    if (scenario) Object.entries(scenario.entities || {}).forEach(([id, o]) => src.configure(id, o));
    else rt.entityIds().forEach((id) => src.configure(id, { write_mode: "every_sample" }));
    const initial = (scenario && scenario.points) || {};
    RT.expandPanels(sheet).sheet.blocks.forEach((b) => { if (b.type === "t3_read" && b.params.point) rt.setPoint(b.params.point, 0); if (b.type === "modbus_read") rt.setPoint(RT.modbusKey(b.params), 0); });
    Object.entries(initial).forEach(([p, v]) => rt.setPoint(p, v));
    const points = { ...initial };
    sim.current = { rt, src, start, clock: start, scenario, points, ei: 0, events: scenario ? [...scenario.events].sort((a, b) => a.t - b.t) : [], playing: false, speed: 1, snapshot: rt.tick(start), lines: {}, inputs: [], first: { ...points } };
    note(sim.current);
    setTick((x) => x + 1);
  }, [sheet]);
  useEffect(() => { if (active) build(sim.current && sim.current.scenario); }, [active, sheetKey]); // eslint-disable-line
  const advance = useCallback((sec, ms = 1000) => { // ms: time between two scans
    const s = sim.current; if (!s || !s.rt) return;
    const outs = (x) => { const m = new Map(); Object.entries((x && x.blocks) || {}).forEach(([id, b]) => { const o = b.outputs || {}, k = Object.keys(o)[0]; if (k) m.set(id, o[k].v); }); return m; }, before = outs(s.snapshot);
    for (let i = 0; i < sec; i++) {
      s.clock += ms; s.scans = (s.scans || 0) + 1;
      while (s.ei < s.events.length && s.start + s.events[s.ei].t * 1000 <= s.clock) {
        const ev = s.events[s.ei++];
        s.src.apply(ev, s.start + ev.t * 1000);
        if (ev.point !== undefined) s.points[ev.point] = ev.value;
      }
      s.snapshot = s.rt.tick(s.clock); note(s);
    }
    Object.assign(s.points, s.rt.points());
    s.changed = [...outs(s.snapshot)].filter(([id, v]) => before.has(id) && before.get(id) !== v).map(([id, v]) => ({ id, from: before.get(id), to: v }));
    setTick((x) => x + 1);
  }, [sheet, outs]); // eslint-disable-line
  useEffect(() => {
    if (!active) return undefined;
    const h = setInterval(() => { const s = sim.current; if (s && s.playing) advance(Math.max(1, s.speed), Math.min(1, s.speed) * 1000); }, 1000);
    return () => clearInterval(h);
  }, [active, advance]);
  const api = {
    state: sim.current, tick,
    load: (name) => build(name ? SCENARIOS[name] : null),
    reset: () => build(sim.current && sim.current.scenario),
    play: (on) => { if (sim.current) { sim.current.playing = on; setTick((x) => x + 1); } },
    speed: (n) => { if (sim.current) { sim.current.speed = n; setTick((x) => x + 1); } },
    advance,
    point: (name, value) => {
      const s = sim.current; if (!s || !s.rt) return;
      s.rt.setPoint(name, value);
      s.points[name] = value; s.inputs.push({ t: (s.clock - s.start) / 1000, point: name, value });
      s.snapshot = s.rt.tick(s.clock);
      setTick((x) => x + 1);
    },
    /** Timers, latches and locals start again; the values of the points stay. */
    power: () => { const s = sim.current; if (!s || !s.rt) return; s.rt.reset(); s.inputs.push({ t: (s.clock - s.start) / 1000, power: true }); s.snapshot = s.rt.tick(s.clock); note(s); setTick((x) => x + 1); },
    keep: () => { const s = sim.current; if (s && s.rt) { s.kept = { state: s.rt.exportState(), at: s.clock, points: { ...s.points } }; setTick((x) => x + 1); } },
    back: () => { const s = sim.current; if (!s || !s.kept) return; s.rt.reset(); s.rt.importState(s.kept.state, s.kept.at, s.clock); Object.entries(s.kept.points).forEach(([p, v]) => { s.rt.setPoint(p, v); s.points[p] = v; }); s.snapshot = s.rt.tick(s.clock); note(s); setTick((x) => x + 1); },
    write: (entity, ev) => {
      const s = sim.current; if (!s || !s.src) return;
      if (ev.write_mode || ev.ts_missing !== undefined) s.src.configure(entity, ev);
      else s.src.apply({ entity_id: entity, ...ev }, s.clock);
      s.snapshot = s.rt.tick(s.clock);
      setTick((x) => x + 1);
    },
  };
  return api;
}

function SimPanel({ sim, sheet, label, name, onPick }) {
  const word = (v) => (v === true ? "On" : v === false ? "Off" : typeof v === "number" ? String(Math.round(v * 100) / 100) : v === null || v === undefined ? "no value" : String(v));
  const s = sim.state;
  const [manual, setManual] = useState({});
  if (!s) return null;
  if (s.error) return <div className="simpanel"><div className="errtxt">Simulation cannot start: {s.error}. Validate the sheet.</div></div>;
  const inputs = sheet.blocks.filter((b) => b.type === "entity_input" && b.params.entity_id);
  const ents = s.src.entities();
  return (
    <div className="simpanel" data-testid="sim-panel">
      <div className="simbar">
        <span className="modebar sim">Simulation</span>
        <label>Scenario
          <select value={s.scenario ? s.scenario.name : ""} onChange={(e) => sim.load(e.target.value)} data-testid="scenario-select">
            <option value="">Manual Inputs</option>
            {Object.keys(SCENARIOS).filter((k) => !!SCENARIOS[k].t3000 === (sheet.mode === "t3000")).map((k) => <option key={k} value={k}>{k}</option>)}
          </select>
        </label>
        <button className="btn" onClick={() => sim.play(!s.playing)}>{s.playing ? "Pause" : "Run"}</button>
        <button className="btn" onClick={() => sim.advance(1, 500)} title="Runs every block once, half a second later" data-testid="scan1">1 Scan</button>
        <button className="btn" onClick={() => sim.advance(1)}>Step 1 s</button>
        <button className="btn" onClick={() => sim.advance(15)}>+15 s</button>
        <button className="btn" onClick={() => sim.advance(60)} data-testid="adv60">+60 s</button>
        <label>Speed <select value={s.speed} onChange={(e) => sim.speed(Number(e.target.value))}>{[0.25, 0.5, 1, 5, 15, 60].map((n) => <option key={n} value={n}>{n}x</option>)}</select></label>
        <button className="btn" onClick={sim.reset}>Reset</button>
        <button className="btn" onClick={sim.power} title="Timers, latches and locals start again, point values stay. What a real controller keeps depends on its firmware" data-testid="sim-power">Power Cycle</button>
        <button className="btn" onClick={sim.keep} title="Remember timers, latches and inputs as they are now" data-testid="sim-keep">Keep State</button>{s.kept && <button className="btn" onClick={sim.back} data-testid="sim-back">Back to Kept State</button>}
        <span className="mono simclock">Sim Clock {fmtTime(s.clock)} · T+{Math.round((s.clock - s.start) / 100) / 10} s · Scan {s.scans || 0}</span>
      </div>
      {s.changed && <div className="small sim-changed" data-testid="sim-changed">{s.changed.length ? <>Changed in the last step: {s.changed.slice(0, 12).map((c) => <button key={c.id} className="link" onClick={() => onPick(c.id)}>{name(c.id)} {word(c.from)} → {word(c.to)}</button>)}{s.changed.length > 12 ? ` and ${s.changed.length - 12} more` : ""}</> : <span className="muted">Nothing changed in the last step.</span>}</div>}
      {s.scenario && <div className="muted small">{s.scenario.description}</div>}
      {sheet.mode === "t3000" && <table className="simtab" data-testid="sim-t3-points"><thead><tr><th>Controller Point</th><th>Simulated Value</th></tr></thead>
        <tbody>{[...new Set([...RT.expandPanels(sheet).sheet.blocks.filter((b) => b.type === "t3_read" && b.params.point).map((b) => b.params.point.toUpperCase()), ...sheet.blocks.filter((b) => b.type === "modbus_read").map((b) => RT.modbusKey(b.params))])].map((pt) => (
          <tr key={pt}><td><span className="mono">{pt}</span> <span className="muted">{label(pt)}</span></td><td><input type="number" step="any" className="mono" key={`${pt}:${(s.points || {})[pt] ?? 0}`} defaultValue={(s.points || {})[pt] ?? 0} onChange={(ev) => { if (ev.target.value !== "") sim.point(pt, Number(ev.target.value)); }} data-testid={`sim-point-${pt}`} /></td></tr>
        ))}</tbody></table>}
      <table className="simtab">
        <thead><tr><th>Entity</th><th>Write Mode</th><th>Omit last_reported</th><th>Current</th><th>Manual State</th><th></th></tr></thead>
        <tbody>
          {[...new Set(inputs.map((b) => b.params.entity_id))].map((id) => {
            const e = ents[id] || {};
            return (
              <tr key={id}>
                <td className="mono">{id}</td>
                <td><select value={e.write_mode || "on_change"} onChange={(ev) => sim.write(id, { write_mode: ev.target.value })}><option value="every_sample">Every Sample</option><option value="on_change">Changes Only</option></select></td>
                <td><input type="checkbox" checked={!!e.ts_missing} onChange={(ev) => sim.write(id, { ts_missing: ev.target.checked })} /></td>
                <td className="mono">{e.cur ? `${e.cur.state} @ T+${Math.round((e.cur.last_reported - s.start) / 1000)} s` : "No telemetry"}</td>
                <td><input className="mono" value={manual[id] ?? ""} placeholder="e.g. 72.9" onChange={(ev) => setManual({ ...manual, [id]: ev.target.value })} data-testid={`manual-${id}`} /></td>
                <td>
                  <button className="btn sm" onClick={() => sim.write(id, { sample: manual[id] ?? (e.cur ? e.cur.state : "") })} data-testid={`report-${id}`}>Report Sample</button>
                  <button className="btn sm" onClick={() => sim.write(id, { unavailable: true })}>Set Unavailable</button>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function PointsTable({ sheet, snapshot, equipment }) {
  const rows = sheet.blocks.filter((b) => b.type === "data_freshness").map((f) => {
    const w = sheet.wires.find((x) => x.to.block === f.id && x.to.port === "sample");
    const inp = w && sheet.blocks.find((b) => b.id === w.from.block);
    const fo = snapshot && snapshot.blocks[f.id] && snapshot.blocks[f.id].outputs.status;
    const io = snapshot && inp && snapshot.blocks[inp.id] && snapshot.blocks[inp.id].outputs.value;
    return { f, inp, fo, io };
  });
  if (!rows.length) return null;
  return (
    <table className="points" data-testid="points-table">
      <thead><tr><th>Point</th><th>Freshness</th><th>Data Quality</th><th>Value</th><th>Equipment Status</th><th>Detail</th></tr></thead>
      <tbody>
        {rows.map(({ f, inp, fo, io }) => {
          const eq = inp && inp.params.equipment && equipment[inp.params.equipment];
          return (
            <tr key={f.id}>
              <td>{inp ? inp.label || inp.params.entity_id : f.label}</td>
              <td><span className={`chip ${fo ? FRESH_CLASS[fo.v] : "unk"}`}>{fo ? fo.v : "—"}</span></td>
              <td>{io ? <span className={`chip ${io.q === "good" ? "ok" : "dq"}`}>{qualityLabel(io.q)}</span> : "—"}</td>
              <td className="mono">{io && io.q === "good" ? fmtValue(io) : "—"}</td>
              <td>{eq ? <span className="badge comm">Commissioning Pending</span> : <span className="muted">Not Specified</span>}</td>
              <td className="muted small">{fo && fo.reason}</td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

/* ======================= dialogs ======================= */
function Modal({ title, children, onClose, actions }) {
  return (
    <div className="modal-bg" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal" role="dialog" aria-label={title}>
        <div className="modal-h"><b>{title}</b><button className="btn sm" onClick={onClose}>Close</button></div>
        <div className="modal-b">{children}</div>
        {actions && <div className="modal-f">{actions}</div>}
      </div>
    </div>
  );
}

/** An empty sheet. A controller program starts with the controller: inputs on the left, outputs on the right. */
export function blankSheet(id, name, t3) {
  const face = t3 ? [{ id: "ctl_in", type: "t3_panel_in", label: "Controller Inputs", position: { x: 40, y: 40 }, params: { model: "Auto", show: "All" } }, { id: "ctl_out", type: "t3_panel_out", label: "Controller Outputs", position: { x: 1100, y: 40 }, params: { model: "Auto", show: "All" } }] : [];
  return { schema: SCHEMA, id, name, mode: t3 ? "t3000" : "monitoring", description: "", equipment: [], blocks: face, wires: [], ...(t3 ? { t3000: t3 } : {}) };
}

/* ======================= main editor ======================= */
const STEP_W = 400;
const PLACES = "bas_wiresheet.places"; // {sheet: {folder: {node: {x, y}}}}, the last 30 sheets
const readPlaces = () => { try { return JSON.parse(localStorage.getItem(PLACES) || "{}") || {}; } catch { return {}; } };
const loadPlaces = (id) => readPlaces()[id] || {};
const savePlaces = (id, v) => { try { const { [id]: _, ...o } = readPlaces(); localStorage.setItem(PLACES, JSON.stringify(Object.fromEntries([...Object.entries(o).slice(-29), [id, v]]))); } catch { /* private browsing */ } };
const positionsOf = (ns) => ns.map((n) => `${n.id}:${n.position.x},${n.position.y}`).join("|");
const readList = (k) => { try { const v = JSON.parse(localStorage.getItem(`bas_wiresheet.${k}`)); return Array.isArray(v) ? v.filter((x) => typeof x === "string") : []; } catch { return []; } };
const writeList = (k, v) => { try { localStorage.setItem(`bas_wiresheet.${k}`, JSON.stringify(v)); } catch { /* ignore */ } return v; };
/** Block rectangles and handle-to-handle wires in flow coordinates, or null until React Flow has measured every node. */
function wireGeometry(internals, edges) {
  const rects = [], hb = {};
  for (const n of internals) {
    const w = n.measured && n.measured.width, h = n.measured && n.measured.height;
    if (!w || !h || !n.internals.handleBounds) return null; // not measured yet
    const p = n.internals.positionAbsolute;
    rects.push({ id: n.id, x: p.x, y: p.y, w, h });
    const pos = {};
    (n.internals.handleBounds.source || []).forEach((b) => { pos["s:" + b.id] = [p.x + b.x + b.width, p.y + b.y + b.height / 2]; });
    (n.internals.handleBounds.target || []).forEach((b) => { pos["t:" + b.id] = [p.x + b.x, p.y + b.y + b.height / 2]; });
    hb[n.id] = pos;
  }
  const wires = [];
  for (const e of edges) {
    const a = hb[e.source] && hb[e.source]["s:" + e.sourceHandle], b = hb[e.target] && hb[e.target]["t:" + e.targetHandle];
    if (a && b) wires.push({ id: e.id, sx: a[0], sy: a[1], tx: b[0], ty: b[1], source: e.source, target: e.target });
  }
  const key = JSON.stringify([rects.map((r) => [r.id, Math.round(r.x), Math.round(r.y), Math.round(r.w), Math.round(r.h)]), wires.map((w) => [w.id, Math.round(w.sx), Math.round(w.sy), Math.round(w.tx), Math.round(w.ty)])]);
  return { rects, wires, key, ports: hb };
}

const Editor = React.memo(function Editor({ hass, boot, wb, target }) {
  const { catalog, role, targets, production } = boot;
  const rf = useReactFlow();
  const sheets = wb.sheets, panels = wb.panels;
  const [sheetId, setSheetId] = useState(null);
  const [meta, setMeta] = useState(null);
  const [nodes, setNodes] = useState([]);
  const [edges, setEdges] = useState([]);
  const [info, setInfo] = useState(null);
  const [libFilter, setLibFilter] = useState("");
  const [issues, setIssues] = useState([]);
  const [selection, setSelection] = useState(null);
  const pinClick = useRef(null); // terminal clicked on a controller faceplate (read by onNodeClick)
  const [mode, setMode] = useState(MODE.EDIT);
  const [toast, setToast] = useState(null);
  const [dialog, setDialog] = useState(null);
  const [live, setLive] = useState(null);
  const [now, setNow] = useState(Date.now());
  const [dirty, setDirty] = useState(false);
  const [traceStart, setTraceStart] = useState(null); // Trace Signal: read only, never part of the sheet
  const hist = useRef({ past: [], future: [] });
  // ---- display settings: kept in this browser, never part of the sheet ----
  const [view, setViewState] = useState(() => { try { return loadView(window.localStorage); } catch { return loadView(null); } });
  const setView = (k, v) => setViewState((o) => { const n = { ...o, [k]: v }; try { saveView(window.localStorage, n); } catch { /* storage blocked */ } return n; });
  const [closedCats, setClosedCats] = useState(() => readList("closed_categories"));
  const [recent, setRecent] = useState(() => readList("recent_blocks"));
  const [unfolded, setUnfolded] = useState(() => new Set());
  const [menu, setMenu] = useState(null); // right-click menu
  const [palette, setPalette] = useState(null); // add-block palette
  const [finding, setFinding] = useState(false), [linking, setLinking] = useState(""); // a wire is being drawn: the ports it fits are lit
  const pointer = useRef(null); // last pointer position over the canvas
  const constClick = useRef(0); // a value on an input was clicked (read by onNodeClick)
  const fileInput = useRef(null);
  const packed = useRef(null); // positions given by the last automatic program layout (null: the blocks are where the sheet has them)
  // Every sheet opened gets a number. Pending layouts name the one they are for: an effect of the previous sheet that
  // runs late (slow browser) must never place its blocks in the sheet that is open now.
  const loads = useRef(0);
  const [opened, setOpened] = useState(0);
  const [folders, setFolders] = useState(false); // the sheet as its sections, or every block (Full Wire Sheet)
  const [main, setMain] = useState("canvas"); // what fills the middle: the wire sheet, or the code of the whole program
  const [rescue, setRescue] = useState(null); // unsaved work of an earlier session
  const [arrived, setArrived] = useState(null); // places left behind; what the navigator points at on another level; the block a jump led to
  const viewportPending = useRef(null);
  const fitPending = useRef(0); // fit that sheet once its blocks have been measured
  const issueAt = useRef(-1);
  const packPending = useRef(0); // lay out that generated sheet once its blocks have been measured
  const far = useViewportStore((st) => st.transform[2] < 0.42);
  const sheetLocked = !!(info && info.can_edit === false);
  const readOnly = role !== "editor" || mode !== MODE.EDIT || sheetLocked;
  const wrapper = useRef(null);

  const sheet = useMemo(() => (meta ? flowToSheet(meta, nodes, edges) : null), [meta, nodes, edges]);
  const notify = (msg, kind = "ok") => { setToast({ msg, kind }); setTimeout(() => setToast(null), 5000); };
  const hassRef = useRef(hass);
  hassRef.current = hass;
  const ws = useCallback((msg) => hassRef.current.callWS(msg), []);

  const refreshList = useCallback(async () => { return wb.reload(); }, [wb.reload]);

  const blank = () => { setSelection(null); setTraceStart(null); setUnfolded(new Set()); setMenu(null); setPalette(null); setDialog(null); issueAt.current = -1; packed.current = null; packPending.current = 0; };
  const loadSheet = useCallback(async (id, sheetObj) => {
    const n = ++loads.current;
    const d = await ws({ type: "bas_wiresheet/get", sheet_id: id });
    if (n !== loads.current) return; // another sheet was opened meanwhile
    const kept = !sheetObj && wb.stash.get(id), same = kept && (kept.dirty || kept.info.draft_version === d.draft_version); // changes that were not saved come back with their undo steps
    wb.stash.delete(id); blank(); setOpened(n); setSheetId(id); setInfo(same && kept.dirty ? kept.info : d); fitPending.current = n;
    if (same) { setMeta(kept.meta); setNodes(kept.nodes); setEdges(kept.edges); setDirty(kept.dirty); hist.current = kept.hist; return; }
    const s = sheetObj || d.draft;
    const { blocks, wires, ...m } = s;
    const f = sheetToFlow(s);
    setMeta(m); setNodes(hasImportLayout(f.nodes) ? spreadColumns(f.nodes, f.edges) : f.nodes); setEdges(f.edges); setDirty(false);
    hist.current = { past: [], future: [] };
    if (!f.nodes.length) rf.setViewport({ x: 0, y: 0, zoom: 1 });
    try { const r = sheetObj || role !== "editor" ? null : Recovery.find(window.localStorage, id, d.draft, d.draft_version); setRescue(r && { ...r, id }); } catch { setRescue(null); }
  }, [ws, rf]); // eslint-disable-line
  // ---- tabs: only the open sheet is drawn; what is left behind keeps its changes, its undo steps and its place ----
  const placeNow = () => ({ fn: openFn, folders, vp: rf.getViewport(), ...(main === "code" ? { main } : {}) });
  const putAway = useRef(() => {});
  putAway.current = () => {
    if (!sheetId || !meta) return;
    if (wb.discard.current === sheetId) { wb.discard.current = null; return; }
    wb.stash.set(sheetId, { info, meta, nodes: nodes.map((x) => (x.selected || x.dragging ? { ...x, selected: false, dragging: false } : x)), edges: edges.map((x) => (x.selected ? { ...x, selected: false } : x)), dirty, hist: hist.current });
    wb.setPlace(sheetId, placeNow());
  };
  useEffect(() => () => { putAway.current(); loads.current += 1; wb.here.current = null; }, []); // eslint-disable-line
  const goal = useRef(null); // where to go in the sheet once it is there
  useEffect(() => {
    if (!target) return;
    const bare = !target.vp && !target.block && target.section === undefined && target.line === undefined, at = bare ? wb.placeOf(target.id) : null;
    if (target.id !== sheetId) {
      putAway.current(); goal.current = { ...target, ...(at || {}) };
      const way = wb.openAs === "last" ? wb.lastView(target.id) || "sections" : wb.openAs === "overview" ? "sections" : wb.openAs, fresh = !at && !target.vp;
      if (fresh) goal.current.folders = way !== "full";
      setMain((fresh && way === "code" && bare) || (at && at.main === "code") ? "code" : "canvas");
      setFolders(!!(goal.current.folders)); setOpenFn(goal.current.fn || null); if (goal.current.vp) viewportPending.current = goal.current.vp;
      loadSheet(target.id).catch((e) => { goal.current = null; notify(e.message, "bad"); });
    } else if (!bare) { goal.current = target; bump((x) => x + 1); }
  }, [target && target.n]); // eslint-disable-line
  const [, bump] = useState(0);
  // unsaved work is kept in this browser every few seconds, and thrown away once it is saved or undone
  useEffect(() => {
    if (!sheet || !info || info.id !== sheetId || (rescue && rescue.id === sheetId)) return undefined;
    const h = setTimeout(() => { try { if (dirty) Recovery.keep(window.localStorage, sheet, info.draft_version); else Recovery.drop(window.localStorage, sheetId); } catch { /* storage blocked */ } }, 1500);
    return () => clearTimeout(h);
  }, [sheet, dirty, info, rescue]); // eslint-disable-line
  const restoreWork = () => { const s = rescue.sheet, f = sheetToFlow(s), { blocks, wires, ...m } = s; hist.current.past.push({ nodes, edges, meta, places }); hist.current.future = []; setMeta(m); setNodes(f.nodes); setEdges(f.edges); setDirty(true); setRescue(null); fitPending.current = opened; notify("Your unsaved work is back. Undo returns to the saved draft"); };
  const dropWork = () => { try { Recovery.drop(window.localStorage, rescue.id); } catch { /* storage blocked */ } setRescue(null); };
  // backend validation (debounced)
  useEffect(() => {
    if (!sheet) return undefined;
    const h = setTimeout(() => ws({ type: "bas_wiresheet/validate", sheet }).then((r) => setIssues(r.issues)).catch(() => {}), 300);
    return () => clearTimeout(h);
  }, [sheet, ws]);

  useEffect(() => { const h = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(h); }, []);

  // live monitoring subscription
  useEffect(() => {
    if (mode !== MODE.LIVE || !sheetId || (meta && meta.mode === "t3000")) { setLive(null); return undefined; }
    let unsub = null, cancelled = false;
    hassRef.current.connection.subscribeMessage((ev) => setLive(ev), { type: "bas_wiresheet/subscribe_live", sheet_id: sheetId })
      .then((u) => { if (cancelled) u(); else unsub = u; }).catch((e) => notify(e.message, "bad"));
    return () => { cancelled = true; if (unsub) unsub(); };
  }, [mode, sheetId]);

  // T3000 sheets: controller points as Home Assistant reports them (point picker and Live Monitoring)
  const [t3Points, setT3Points] = useState(null);
  const [t3Device, setT3Device] = useState(null);
  const t3Instance = meta && meta.mode === "t3000" && meta.t3000 ? meta.t3000.device_instance : null;
  useEffect(() => {
    if (t3Instance === null || t3Instance === undefined) { setT3Points(null); setT3Device(null); return undefined; }
    let stop = false, deviceId = null;
    const load = async () => {
      try {
        if (!deviceId) {
          const d = (await ws({ type: "bas_wiresheet/t3_devices" })).devices.find((x) => x.instance === t3Instance);
          if (!d) { if (!stop) setT3Points([]); return; }
          deviceId = d.device_id;
        }
        const r = await ws({ type: "bas_wiresheet/t3_points", device_id: deviceId });
        if (!stop) { setT3Points(r.points); setT3Device(r.device); }
      } catch { if (!stop) setT3Points([]); }
    };
    if (mode !== MODE.LIVE) { load(); return () => { stop = true; }; }
    const cancel = pollLoop(load, 5000);
    return () => { stop = true; cancel(); };
  }, [t3Instance, mode, ws]);
  // Controller Outputs faceplate: port modes from the controller settings (read once per controller)
  const hasOutPanel = !!(sheet && sheet.blocks.some((b) => b.type === "t3_panel_out"));
  const [t3Settings, setT3Settings] = useState(null);
  const [t3SettingsError, setT3SettingsError] = useState(null);
  useEffect(() => {
    setT3Settings(null); setT3SettingsError(null);
    if (!t3Instance || !hasOutPanel) return undefined;
    let stop = false;
    ws({ type: "bas_wiresheet/t3_settings", instance: t3Instance })
      .then((r) => { if (!stop) setT3Settings(r); }).catch((e) => { if (!stop) setT3SettingsError(e.message); });
    return () => { stop = true; };
  }, [t3Instance, hasOutPanel, ws]);
  // Controller faceplates: point configuration straight from the controller point tables (labels, ranges, switches)
  const hasPanel = !!(sheet && sheet.blocks.some((b) => PANEL_TYPES[b.type]));
  // point tables needed on this sheet: IN and OUT for faceplates, plus the kinds its point blocks use (for their labels)
  const tableKinds = useMemo(() => {
    const k = new Set(hasPanel ? ["IN", "OUT"] : []);
    (sheet ? sheet.blocks : []).forEach((b) => { const m = (b.type === "t3_read" || b.type === "t3_write") && /^(IN|OUT|VAR)\d+$/i.exec(String((b.params || {}).point || "")) || /^(IN|OUT|VAR)\d+$/i.exec(String(b.assign || "")); if (m) k.add(m[1].toUpperCase()); });
    return ["IN", "OUT", "VAR"].filter((x) => k.has(x));
  }, [sheet && sheet.blocks, hasPanel]); // eslint-disable-line
  const [t3Table, setT3Table] = useState(null);
  const [tableTick, setTableTick] = useState(0);
  useEffect(() => {
    if (!t3Instance || !tableKinds.length) { setT3Table(null); return undefined; }
    let stop = false;
    // labels, ranges and switches change rarely: read on open, then every 60 s in Live Monitoring, one table at a time
    const load = async () => {
      const get = async (k, background) => { try { return (await ws({ type: "bas_wiresheet/t3_point_table", instance: t3Instance, category: k, background })).points; } catch { return null; } };
      const bg = mode === MODE.LIVE;
      let missed = false;
      for (const k of tableKinds) { // one table at a time; each one is used as soon as it arrives
        const rows = await get(k, bg);
        if (stop) return;
        if (!rows) missed = true; else wb.learn(t3Instance, rows);
        if (rows) setT3Table((old) => ({ ...(old || {}), [k]: rows, at: Date.now() }));
      }
      return missed;
    };
    if (mode !== MODE.LIVE) { let again = null; const first = async (n) => { if ((await load()) && !stop && n < 2) again = setTimeout(() => first(n + 1), 5000); }; first(0); return () => { stop = true; clearTimeout(again); }; } // a table that was not answered is asked twice more
    const cancel = pollLoop(load, 60000);
    return () => { stop = true; cancel(); };
  }, [t3Instance, tableKinds.join(","), mode, tableTick, ws]); // eslint-disable-line
  // Live Monitoring of T3000 sheets: timers and locals from the running program (read only, every 10 s)
  const t3Slot = meta && meta.mode === "t3000" && meta.t3000 ? meta.t3000.program_slot : null;
  const t3Imported = !!(meta && meta.t3000 && meta.t3000.imported);
  const [t3Ctl, setT3Ctl] = useState(null);
  const [t3Build, setT3Build] = useState(null);
  useEffect(() => {
    if (mode !== MODE.LIVE || !t3Instance || !t3Slot) { setT3Ctl(null); return undefined; }
    let stop = false;
    const load = () => ws({ type: "bas_wiresheet/t3_program_state", instance: t3Instance, slot: t3Slot, background: true })
      .then((r) => { if (!stop) setT3Ctl(r); })
      .catch((e) => { if (!stop && !/busy/i.test(e.message)) setT3Ctl({ error: e.message }); }); // busy: keep the last reading
    const cancel = pollLoop(load, 10000);
    return () => { stop = true; cancel(); };
  }, [mode, t3Instance, t3Slot, ws]);
  useEffect(() => {
    if (mode !== MODE.LIVE || !sheet || !meta || meta.mode !== "t3000" || t3Imported) { setT3Build(null); return; }
    ws({ type: "bas_wiresheet/t3_compile", sheet }).then((r) => setT3Build(r)).catch(() => setT3Build(null));
  }, [mode, sheetId, t3Imported]); // eslint-disable-line
  // Does the controller run what this sheet shows? One read when the sheet is opened or saved (read only)
  const match = useControllerMatch({ ws, sheet, meta, imported: t3Imported, version: info && info.id === sheetId ? info.draft_version : null, opened, dirty });
  // Live values of points that have no Home Assistant entity (for example a controller added by IP): read straight
  // from the controller every 5 s (read only) and used like the entity values
  const sheetPoints = useMemo(() => {
    if (!sheet || sheet.mode !== "t3000") return [];
    const flat = RT.expandPanels(RT.expandMacros(sheet, null, { expose: true }).sheet).sheet;
    const pts = flat.blocks.filter((b) => (b.type === "t3_read" || b.type === "t3_write") && b.params && b.params.point).map((b) => String(b.params.point).toUpperCase());
    flat.blocks.forEach((b) => Object.values(b.params || {}).forEach((v) => { if (v && typeof v === "object" && typeof v.var === "string") pts.push(v.var.toUpperCase()); }));
    pts.push(...stateMapPoints(t3Build && t3Build.state_map)); // block state kept in work variables
    return [...new Set(pts)];
  }, [sheet, t3Build]);
  const [ctlRows, setCtlRows] = useState(null);
  useEffect(() => {
    setCtlRows(null);
    if (mode !== MODE.LIVE || !t3Instance || !t3Points) return undefined;
    const have = new Set(t3Points.map((r) => `${r.category}${r.index}`));
    const missing = sheetPoints.filter((p) => !have.has(p));
    if (!missing.length) return undefined;
    let stop = false;
    const load = () => ws({ type: "bas_wiresheet/t3_point_values", instance: t3Instance, points: missing.slice(0, 320), background: true }).then((r) => {
      if (stop) return;
      setCtlRows(Object.entries(r.values).map(([name, v]) => {
        const m = /^(IN|OUT|VAR)(\d+)$/.exec(name);
        return { category: m[1], index: Number(m[2]), value: v.digital ? (v.value ? "on" : "off") : v.value, units: v.digital ? "" : v.units, label: v.label,
          auto_manual: v.manual ? "Manual" : "Auto", entity_id: null,
          ...(Date.now() / 1000 - r.at > 60 ? { freshness: "Stale", freshness_reason: `Last read from the controller ${Math.round(Date.now() / 1000 - r.at)} s ago` }
            : { freshness: "Fresh", freshness_reason: "Read from the controller" }),
          last_reported: r.at * 1000, last_changed: null, source: "controller" };
      }));
    }).catch((e) => {
      if (stop || /busy/i.test(e.message)) return; // busy with other work: keep the last values
      setCtlRows([]); notify(`Live values from the controller: ${e.message}`, "bad");
    });
    const cancel = pollLoop(load, 5000);
    return () => { stop = true; cancel(); };
  }, [mode, t3Instance, t3Points && t3Points.length, sheetPoints.join(","), ws]); // eslint-disable-line
  const livePoints = useMemo(() => (t3Points ? [...t3Points, ...(ctlRows || [])] : null), [t3Points, ctlRows]);
  const t3Live = useMemo(() => (mode === MODE.LIVE && meta && meta.mode === "t3000" && livePoints && sheet
    ? { data: t3LiveSnapshot(sheet, livePoints, Date.now(), RT, t3Ctl, t3Build && t3Build.state_map, t3Build && t3Build.logic), received_at: Date.now() } : null),
  [mode, meta, livePoints, sheet, t3Ctl, t3Build]);

  const [build, setBuild] = useState(undefined), [building, setBuilding] = useState(false), [simRun, setSimRun] = useState(null), [whyOf, setWhyOf] = useState(null), [refPoint, setRefPoint] = useState(null);
  const sim = useSimulation(sheet || { blocks: [], wires: [] }, mode === MODE.SIM && !!sheet);

  const latestSheet = useRef(null); latestSheet.current = sheet; const imported0 = !!(meta && meta.t3000 && meta.t3000.imported);
  // ---- history ----
  const snapshotState = () => ({ nodes, edges, meta, places });
  // key: edits with the same key in quick succession (typing in one field) are one undo step
  const pushHist = (key) => { keepPlaces(); const t = Date.now(), same = sameEdit(hist.current.last, key, t); hist.current.last = key ? { key, at: t } : null; if (same) { setDirty(true); return; } hist.current.past.push(snapshotState()); if (hist.current.past.length > 100) hist.current.past.shift(); hist.current.future = []; setDirty(true); };
  // an entry with "view" only moved blocks inside a folder: the sheet itself did not change
  const step = (from, to) => { const h = hist.current; h.last = null; if (!h[from].length) return; const p = h[from].pop(); h[to].push({ ...snapshotState(), view: p.view }); setPlaces(p.places); if (p.view) return; setNodes(p.nodes); setEdges(p.edges); setMeta(p.meta); setDirty(true); };
  const undo = () => step("past", "future"), redo = () => step("future", "past");

  const hasLines = nodes.some((n) => Array.isArray(n.data.block.seq)); // made from a controller program
  const clipboard = useRef(null);
  const selectedNodes = nodes.filter((n) => n.selected);

  const [exporting, setExporting] = useState(false); // the documentation draws the whole sheet
  const [openFn, setOpenFn] = useState(null); // the function that is open: a section of the program, or a group of an own sheet
  const [libTab, setLibTab] = useState("blocks");
  const [templates, setTemplates] = useState({ list: null });
  useEffect(() => { // the templates of the library, read when its tab is opened
    if (libTab === "templates" && !templates.list) ws({ type: "bas_wiresheet/templates" }).then((r) => setTemplates({ list: r.templates })).catch((e) => setTemplates({ list: null, error: e.message }));
  }, [libTab]); // eslint-disable-line
  // Where blocks were put inside the folders of a program: the sheet keeps one place for each block (All Blocks), so the
  // places inside a folder are kept in this browser.
  const [places, setPlaces] = useState({});
  useEffect(() => { if (sheetId) setPlaces(loadPlaces(sheetId)); }, [sheetId, opened]);
  useEffect(() => { if (sheetId && Object.keys(places).length) savePlaces(sheetId, places); }, [places]); // eslint-disable-line
  const keepPlaces = () => { if (localPos) setPlaces((o) => ({ ...o, [scope]: { ...Object.fromEntries(shownNodes.map((n) => [n.id, n.position])), ...(o[scope] || {}) } })); };
  const copySelected = () => {
    if (!selectedNodes.length) return false;
    const ids = withOwnConstants(new Set(selectedNodes.map((n) => n.id)), edges, inline.hidden);
    clipboard.current = { nodes: JSON.parse(JSON.stringify(nodes.filter((n) => ids.has(n.id)))), edges: JSON.parse(JSON.stringify(edges.filter((e) => ids.has(e.source) && ids.has(e.target)))) };
    notify(`${selectedNodes.length} block(s) copied`);
    return true;
  };
  const pasteClipboard = () => {
    const c = clipboard.current;
    if (readOnly || !c) return false;
    pushHist();
    if (openFn) c.nodes.forEach((n) => { n.data.block = { ...n.data.block, ...inGroup() }; });
    const copy = cloneSelection(c.nodes, c.edges, new Set(nodes.map((n) => n.id)), new Set(edges.map((e) => e.id)));
    setNodes((n) => [...n.map((x) => ({ ...x, selected: false })), ...copy.nodes]);
    setEdges((e) => [...e.map((x) => ({ ...x, selected: false })), ...copy.edges]);
    clipboard.current = { nodes: JSON.parse(JSON.stringify(copy.nodes)), edges: JSON.parse(JSON.stringify(copy.edges)) };
    setSelection(copy.nodes.length === 1 ? { kind: "node", id: copy.nodes[0].id } : null);
    return true;
  };
  const deleteSelection = () => {
    if (readOnly) return;
    const multi = selectedNodes.length > 1 || edges.filter((e) => e.selected).length > 1 || (selectedNodes.length === 1 && !selection);
    if (multi) {
      const ids = withOwnConstants(new Set(selectedNodes.map((n) => n.id)), edges, inline.hidden);
      pushHist();
      setNodes((n) => n.filter((x) => !ids.has(x.id)));
      setEdges((e) => e.filter((x) => !x.selected && !ids.has(x.source) && !ids.has(x.target)));
      setSelection(null);
      return;
    }
    if (!selection) return;
    pushHist();
    if (selection.kind === "node") { const ids = withOwnConstants(new Set([selection.id]), edges, inline.hidden); setNodes((n) => n.filter((x) => !ids.has(x.id))); setEdges((e) => e.filter((x) => !ids.has(x.source) && !ids.has(x.target))); }
    else setEdges((e) => e.filter((x) => x.id !== selection.id));
    setSelection(null);
  };

  // keyboard (shadow-DOM safe: ignore keys typed into form fields)
  useEffect(() => {
    const h = (e) => {
      const path = e.composedPath ? e.composedPath() : [e.target];
      if (path.some((el) => el && el.tagName && /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName))) return;
      if (!wrapper.current || !path.includes(wrapper.current.getRootNode().host || wrapper.current)) { /* event from elsewhere in HA */ }
      if (dialog || palette) return;
      const k = e.key.toLowerCase(), mod = e.ctrlKey || e.metaKey;
      const take = () => { e.preventDefault(); e.stopImmediatePropagation(); }; // Home Assistant has single-key shortcuts of its own
      const step = { arrowleft: [-1, 0], arrowright: [1, 0], arrowup: [0, -1], arrowdown: [0, 1] }[k];
      if (step && !mod && !e.altKey && selectedNodes.length && (!readOnly || localPos)) { take(); const d = e.shiftKey ? 1 : 10; arrange((ns) => moveNodes(ns, new Set(selectedNodes.map((n) => n.id)), step[0] * d, step[1] * d), "nudge"); return; }
      if (mod && k === "f") { take(); setFinding(true); return; }
      if (mod && k === "s") { take(); if (sheet && mode === MODE.EDIT && !sheetLocked && role === "editor") saveDraft().catch((x) => notify(x.message, "bad")); return; }
      if (!mod && !e.altKey) {
        if (k === "escape") { if (menu) setMenu(null); else if (finding) setFinding(false); else if (traceStart) setTraceStart(null); else if (panels.focus) wb.setPanel("focus", false); else if (selection || selectedNodes.length) clearSelection(); else if (openFn) goFolder(null); return; }
        if (k === "b" && wb.back) { take(); wb.back.go(); return; }
        if (k === "c") { take(); wb.setPanel("split", !panels.split); return; }
        if (k === "/" && !readOnly) { take(); openPalette(); return; }
        if (k === "?") { take(); setDialog({ kind: "shortcuts" }); return; }
        
        if (k === "[") { take(); setView("library", !view.library); return; }
        if (k === "]") { take(); wb.setPanel("right", !panels.right); return; }
        if (k === "\\") { take(); wb.setPanel("focus", !panels.focus); return; }
        if (k === "t") { take(); tidy(); return; }
        if (k === "f") { take(); fitAll(300); return; }
      }
      if ((e.ctrlKey || e.metaKey) && k === "z" && !e.shiftKey) { e.preventDefault(); if (!readOnly || localPos) undo(); }
      else if ((e.ctrlKey || e.metaKey) && (k === "y" || (k === "z" && e.shiftKey))) { e.preventDefault(); if (!readOnly || localPos) redo(); }
      else if ((e.ctrlKey || e.metaKey) && k === "c") { if (copySelected()) e.preventDefault(); }
      else if ((e.ctrlKey || e.metaKey) && k === "v") { if (pasteClipboard()) e.preventDefault(); }
      else if (mod && k === "g") { e.preventDefault(); if (canGroup) makeFolder(); }
      else if ((e.ctrlKey || e.metaKey) && k === "d") { if (!readOnly && copySelected()) { e.preventDefault(); pasteClipboard(); } }
      else if ((e.ctrlKey || e.metaKey) && k === "a") { if (nodes.length) { e.preventDefault(); const seen = new Set(shownNodes.map((x) => x.id)); setNodes((n) => n.map((x) => ({ ...x, selected: seen.has(x.id) }))); setSelection(null); } }
      else if (k === "delete" || k === "backspace") { if ((selection || selectedNodes.length) && !readOnly) { e.preventDefault(); deleteSelection(); } }
    };
    window.addEventListener("keydown", h, true);
    return () => window.removeEventListener("keydown", h, true);
  });

  // The drag library swallows the click on a block inside Home Assistant's shadow DOM, so block selection comes from the pointer.
  useEffect(() => {
    const el = wrapper.current;
    if (!el) return undefined;
    let down = null;
    const nodeIn = (path) => path.find((x) => x.classList && x.classList.contains("react-flow__node"));
    const onDown = (e) => {
      const path = e.composedPath(), on = el.getRootNode().activeElement;
      // a click on the canvas leaves the search box: the keys are for the blocks again
      if (on && /^(INPUT|TEXTAREA|SELECT)$/.test(on.tagName) && !path.includes(on) && path.some((x) => x.classList && x.classList.contains("canvas")) && !on.closest(".num-edit, .val-edit")) on.blur();
      const n = e.button === 0 && !path.some((x) => x.classList && x.classList.contains("react-flow__handle")) ? nodeIn(path) : null;
      down = n ? { id: n.getAttribute("data-id"), x: e.clientX, y: e.clientY } : null;
    };
    const onUp = (e) => {
      const d = down; down = null;
      if (!d || Math.hypot(e.clientX - d.x, e.clientY - d.y) > 4) return;
      const val = e.composedPath().find((x) => x.getAttribute && x.getAttribute("data-const"));
      if (val) { constClick.current = Date.now(); selectNode(val.getAttribute("data-const")); return; }
      if (pickRef.current(d.id)) return; // a closed folder, the end of a wire
      const add = e.shiftKey || e.ctrlKey || e.metaKey;
      setNodes((ns) => ns.map((n) => (n.id === d.id ? { ...n, selected: true } : add ? n : { ...n, selected: false })));
      if (!add) setEdges((es) => es.map((x) => ({ ...x, selected: false })));
      setSelection(add ? null : { kind: "node", id: d.id });
    };
    el.addEventListener("pointerdown", onDown, true);
    el.addEventListener("pointerup", onUp, true);
    return () => { el.removeEventListener("pointerdown", onDown, true); el.removeEventListener("pointerup", onUp, true); };
  }, []);

  useEffect(() => { if (!arrived) return undefined; const t = setTimeout(() => setArrived(null), 2400); return () => clearTimeout(t); }, [arrived]);
  const pickRef = useRef(() => false), pendingRef = useRef(null), fitIds = useRef(null);
  const selectNode = (id) => { setNodes((ns) => ns.map((n) => (n.selected === (n.id === id) ? n : { ...n, selected: n.id === id }))); setEdges((es) => es.map((x) => (x.selected ? { ...x, selected: false } : x))); setSelection({ kind: "node", id }); };
  const clearSelection = () => { setNodes((ns) => ns.map((n) => (n.selected ? { ...n, selected: false } : n))); setEdges((es) => es.map((x) => (x.selected ? { ...x, selected: false } : x))); setSelection(null); };

  // ---- flow handlers ----
  const dragStart = useRef(null);
  const onNodesChange = (cs) => {
    const arr = cs.toArray ? cs.toArray() : cs;
    // a closed folder moves all its blocks; in the folders of a program blocks have places of their own
    if (!localPos) arr.filter((c) => c.type === "position" && c.position && c.id.startsWith("g|")).forEach((c) => {
      const g = c.id.slice(2);
      setNodes((ns) => { const mine = ns.filter((n) => groups.of(n.id) === g && !inline.hidden.has(n.id)); if (!mine.length) return ns; const x = Math.min(...mine.map((n) => n.position.x)), y = Math.min(...mine.map((n) => n.position.y)), ids = new Set(mine.map((n) => n.id));
        return ns.map((n) => (ids.has(n.id) ? { ...n, position: { x: n.position.x + c.position.x - x, y: n.position.y + c.position.y - y } } : n)); });
    });
if (localPos) { const m = arr.filter((c) => c.type === "position" && c.position); if (m.length) setPlaces((o) => ({ ...o, [scope]: { ...(o[scope] || {}), ...Object.fromEntries(m.map((c) => [c.id, c.position])) } })); }
    const filtered = arr.filter((c) => nodeById[c.id] && (readOnly || localPos ? c.type === "select" || c.type === "dimensions" : c.type !== "remove"));
    const set = new NodeChangeset(filtered);
    setNodes((n) => set.applyTo(n));
  };
  const onEdgesChange = (cs) => {
    const arr = cs.toArray ? cs.toArray() : cs;
    const set = new EdgeChangeset(arr.filter((c) => c.type === "select"));
    setEdges((e) => set.applyTo(e));
  };
  const typeAt = (n, port) => { const b = n.data.block; return PANEL_TYPES[b.type] ? ((b.params.pins || {})[port] || "number") : resolvePortType(b, [...catalog.blocks[b.type].inputs, ...catalog.blocks[b.type].outputs].find((p) => p.id === port) || {}, catalog); };
  /** Port of a block type for a wire of type t; a port whose type is a setting of the block takes the wire's type. */
  const portFor = (block, dir, t, isFree) => {
    const d = catalog.blocks[block.type], ports = dir === "target" ? d.inputs : d.outputs;
    if (t === "number" || t === "boolean") {
      const p = ports.find((x) => x.type && x.type.param && isFree(x) && ((d.params.find((q) => q.id === x.type.param) || {}).options || []).includes(t));
      if (p && !edges.some((e) => e.source === block.id || e.target === block.id)) return { port: p.id, params: { [p.type.param]: t, ...(block.type === "constant" ? { value: t === "boolean" ? false : 0 } : {}) } };
    }
    const p = compatiblePort(ports, t, (x) => resolvePortType(block, x, catalog), dir, isFree);
    return p && { port: p.id, params: {} };
  };
  // a wire dropped on a block uses its first free input that fits; dropped on the empty canvas it asks for the next block
  const onConnectEnd = (ev, st) => {
    if (readOnly || !st || !st.fromNode || !st.fromHandle || st.toHandle) return;
    const end = realEnd(st.fromNode.id, st.fromHandle.id), src = nodeById[end.node]; if (!src) return;
    const pt = ev.changedTouches ? ev.changedTouches[0] : ev;
    const root = wrapper.current.getRootNode(), hit = (root.elementFromPoint ? root : document).elementFromPoint(pt.clientX, pt.clientY);
    if (!hit) return;
    const dir = st.fromHandle.type === "source" ? "target" : "source", t = typeAt(src, end.handle);
    const over = hit.closest(".react-flow__node"), from = { node: src.id, port: end.handle, dir, type: t };
    if (over) {
      const dst = nodeById[over.getAttribute("data-id")];
      if (!dst || dst.id === src.id || dst.type === "panel") return;
      const f = portFor(dst.data.block, dir, t, (p) => dir === "source" || !wiredIn.has(`${dst.id}:${p.id}`));
      if (!f) { notify(`No free ${dir === "target" ? "input" : "output"} of this type on ${dst.data.block.label || dst.id}`, "warn"); return; }
      onConnect(dir === "target" ? { source: src.id, sourceHandle: from.port, target: dst.id, targetHandle: f.port } : { source: dst.id, sourceHandle: f.port, target: src.id, targetHandle: from.port });
      if (Object.keys(f.params).length) setNodes((ns) => ns.map((n) => (n.id === dst.id ? { ...n, data: { block: { ...n.data.block, params: { ...n.data.block.params, ...f.params } } } } : n)));
    } else if (hit.closest(".react-flow__pane")) openPalette({ x: pt.clientX, y: pt.clientY }, from);
  };
  const onConnect = (drawn) => {
    if (readOnly) return;
    // drawn on a closed function or on the end of a wire: the block behind it
    const a = realEnd(drawn.source, drawn.sourceHandle), z = realEnd(drawn.target, drawn.targetHandle);
    const c = { ...drawn, source: a.node, sourceHandle: a.handle, target: z.node, targetHandle: z.handle };
    pushHist();
    const taken = new Set(edges.map((e) => e.id));
    if (closesLoop(nodes, edges, c)) { connectLoop(c, taken); return; }
    // a faceplate terminal carries the value type of the block it is wired to (number or boolean)
    const portType = (nid, handle, dir) => {
      const n = nodeById[nid]; if (!n) return null;
      const b = n.data.block, d = catalog.blocks[b.type];
      const pd = d && d[dir].find((x) => x.id === handle);
      const t = pd ? resolvePortType(b, pd, catalog) : null;
      return t === "number" || t === "boolean" ? t : null;
    };
    const src = nodeById[c.source], dst = nodeById[c.target];
    const pinSet = (nid, pin, t) => { if (t) setNodes((ns) => ns.map((x) => (x.id === nid ? { ...x, data: { block: { ...x.data.block, params: { ...x.data.block.params, pins: { ...((x.data.block.params || {}).pins || {}), [pin]: t } } } } } : x))); };
    if (dst && dst.data.block.type === "t3_panel_out") pinSet(c.target, c.targetHandle, portType(c.source, c.sourceHandle, "outputs"));
    if (src && src.data.block.type === "t3_panel_in") pinSet(c.source, c.sourceHandle, portType(c.target, c.targetHandle, "inputs"));
    // an input accepts one wire: replace the existing one
    setEdges((e) => [...e.filter((x) => !(x.target === c.target && x.targetHandle === c.targetHandle)), { ...c, id: newId("w", taken), type: "bas" }]);
  };
  /** A wire back to a block that feeds this one: the loop needs the value from the scan before, so that block goes in between. */
  const connectLoop = (c, taken) => {
    const a = nodeById[c.source], b = nodeById[c.target], t = typeAt(a, c.sourceHandle) === "boolean" ? "boolean" : "number";
    const id = newId("previous", new Set(nodes.map((n) => n.id))), position = { x: Math.round((a.position.x + b.position.x) / 20) * 10, y: Math.round((Math.max(a.position.y, b.position.y) + 140) / 10) * 10 };
    const w1 = newId("w", taken); taken.add(w1);
    setNodes((ns) => [...ns, { id, type: "bas", position, data: { block: { id, type: "previous_scan", label: catalog.blocks.previous_scan.label, params: { ...defaultParams(catalog, "previous_scan"), value_type: t }, position, ...inGroup() } } }]);
    setEdges((e) => [...e.filter((x) => !(x.target === c.target && x.targetHandle === c.targetHandle)), { id: w1, source: c.source, sourceHandle: c.sourceHandle, target: id, targetHandle: "in", type: "bas" }, { id: newId("w", taken), source: id, sourceHandle: "out", target: c.target, targetHandle: c.targetHandle, type: "bas" }]);
    notify("This wire closes a loop: a Last Scan Value block was added in it", "warn");
  };
  const onDrop = (e) => {
    e.preventDefault();
    const fid = e.dataTransfer.getData("application/x-bas-function"), fnBlock = fid && (wb.org.library || []).find((f) => f.id === fid); if (fnBlock) { insertFunction(fnBlock, rf.screenToFlowPosition({ x: e.clientX, y: e.clientY })); return; }
    const type = e.dataTransfer.getData("application/x-bas-block");
    if (!type || readOnly) return;
    addBlock(type, rf.screenToFlowPosition({ x: e.clientX, y: e.clientY }));
  };
  const addBlock = (type, pos, from) => {
    pushHist();
    const taken = new Set(nodes.map((n) => n.id));
    const id = newId(type.replace(/_/g, ""), taken);
    let position = pos;
    if (localPos) { // here it goes where it was dropped; on the whole sheet, under the blocks of this folder
      const mine = nodes.filter((n) => groups.of(n.id) === openFn);
      position = mine.length ? { x: Math.min(...mine.map((n) => n.position.x)), y: Math.max(...mine.map((n) => n.position.y)) + 200 } : pos;
      setPlaces((o) => ({ ...o, [scope]: { ...(o[scope] || {}), [id]: pos } }));
    }
    const block = { id, type, label: catalog.blocks[type].label, params: defaultParams(catalog, type), position, ...inGroup() };
    const f = from && nodeTypeOf(type) !== "panel" ? portFor(block, from.dir, from.type, () => true) : null;
    if (f) Object.assign(block.params, f.params);
    setNodes((n) => [...n.map((x) => (x.selected ? { ...x, selected: false } : x)), { id, type: nodeTypeOf(type), position, data: { block }, selected: true }]);
    if (f) {
      const w = { id: newId("w", new Set(edges.map((e) => e.id))), type: "bas", ...(from.dir === "target" ? { source: from.node, sourceHandle: from.port, target: id, targetHandle: f.port } : { source: id, sourceHandle: f.port, target: from.node, targetHandle: from.port }) };
      setEdges((e) => [...e.filter((x) => !(x.target === w.target && x.targetHandle === w.targetHandle)), w]);
    }
    setSelection({ kind: "node", id });
    setRecent((l) => writeList("recent_blocks", pushRecent(l, type)));
  };
  const addConstantFor = (nid, port, t, value) => { // "= value" on an input
    if (readOnly) return;
    const dst = nodeById[nid]; if (!dst) return;
    pushHist();
    const id = newId("constant", new Set(nodes.map((n) => n.id)));
    const row = Math.max(0, catalog.blocks[dst.data.block.type].inputs.findIndex((p) => p.id === port));
    const position = { x: dst.position.x - 130, y: dst.position.y + 40 + row * 30 };
    setNodes((n) => [...n, { id, type: "bas", position, data: { block: { id, type: "constant", label: "Constant", params: { ...defaultParams(catalog, "constant"), value_type: t, value }, position, ...inGroup() } } }]);
    setEdges((e) => [...e.filter((x) => !(x.target === nid && x.targetHandle === port)), { id: newId("w", new Set(e.map((x) => x.id))), source: id, sourceHandle: "value", target: nid, targetHandle: port, type: "bas" }]);
  };
  const openPalette = (at, from) => { if (readOnly) return; const box = wrapper.current.querySelector(".canvas").getBoundingClientRect(); setMenu(null); setPalette({ at: at || pointer.current || { x: box.left + box.width / 2, y: box.top + box.height / 3 }, from }); };
  /** Move blocks as one undoable change; hidden constants go with the blocks that use them. */
  const arrange = (fn, key) => {
    if (localPos) { hist.current.past.push({ ...snapshotState(), view: true }); hist.current.future = []; const was = new Map(shownNodes.map((n) => [n.id, n.position])), now = fn(shownNodes); setPlaces((o) => ({ ...o, [scope]: { ...Object.fromEntries(was), ...Object.fromEntries(now.map((n) => [n.id, n.position])) } })); return; }
    pushHist(key); setNodes((ns) => carryConstants(ns, fn(ns), edges, inline.hidden));
  };
  const updateBlock = (id, fn, key) => { pushHist(key); setNodes((n) => n.map((x) => (x.id === id ? { ...x, data: { block: fn({ ...x.data.block, params: { ...x.data.block.params } }) } } : x))); };

  // ---- persistence ----
  useEffect(() => { if (sheetId && opened) wb.setLastView(sheetId, main === "code" ? "code" : folders ? "sections" : "full"); }, [sheetId, main, folders]); // eslint-disable-line
  useEffect(() => { if (!sheetId || !opened) return undefined; const h = setTimeout(() => wb.setPlace(sheetId, placeNow()), 1200); return () => clearTimeout(h); }, [sheetId, main, folders, openFn]); // eslint-disable-line -- a reload returns to the same view
  // every save names the draft version it was edited from: a draft changed meanwhile (other tab or operator) is not
  // overwritten; the operator keeps the local changes and chooses Reload or Save as Copy
  const draftVersion = info && info.id === sheetId ? info.draft_version : undefined;
  const conflictPrompt = (e) => { if (isDraftConflict(e)) { setDialog({ kind: "conflict", message: e.message }); return true; } return false; };
  const saveVersioned = async (s) => {
    try { return await ws({ type: "bas_wiresheet/save_draft", sheet: s, expected_version: draftVersion }); } catch (e) { if (conflictPrompt(e)) return null; throw e; }
  };
  const saveDraft = async () => {
    const r = await saveVersioned(sheet);
    if (!r) return;
    setDirty(false); setIssues(r.issues); await refreshList();
    setInfo(await ws({ type: "bas_wiresheet/get", sheet_id: sheet.id }));
    notify(r.valid ? "Draft saved" : `Draft saved with ${r.issues.filter((i) => i.severity === "error").length} validation error(s)`, r.valid ? "ok" : "warn");
  };
  // select a block or wire of the open sheet and bring it into view (Compare Revisions, Trace Signal)
  const shownAs = (id) => (inline.hidden.has(id) ? edges.filter((e) => e.source === id).map((e) => ({ id: e.target })) : [{ id }]);
  const locateOnCanvas = (kind, id) => {
    if (kind === "block") {
      if (!nodes.some((n) => n.id === id)) return false;
      const g = foldersOn ? groups.of(id) : null; if (g !== openFn) goFolder(g, id); else mark();
      selectNode(id); setArrived(id); if (g === openFn) rf.fitView({ nodes: shownAs(id), padding: 0.6, maxZoom: 1.2, duration: 300 });
      return true;
    }
    const e = edges.find((x) => x.id === id);
    if (!e) return false;
    setSelection({ kind: "edge", id });
    const g = foldersOn ? groups.of(e.target) : null;
    if (g !== openFn) { goFolder(g, e.target); return true; }
    mark();
    rf.fitView({ nodes: [...shownAs(e.source), { id: e.target }], padding: 0.4, maxZoom: 1.2, duration: 300 });
    return true;
  };
  const openOther = async (id, name) => { await refreshList(); wb.open({ tab: "sheet", id }, name || id); };
  const saveAsCopy = async (id, name) => {
    await ws({ type: "bas_wiresheet/save_draft", sheet: { ...sheet, id, name }, create: true });
    setDialog(null); await openOther(id, name); notify(`Your changes were saved as ${name}`);
  };
  const commit = async (note) => {
    if (dirty && !(await saveVersioned(sheet))) return;
    const r = await ws({ type: "bas_wiresheet/commit", sheet_id: sheet.id, note });
    setDirty(false); await refreshList(); setInfo(await ws({ type: "bas_wiresheet/get", sheet_id: sheet.id }));
    notify(`Revision ${r.rev} saved`);
  };
  const exportSheet = () => {
    const blob = new Blob([JSON.stringify(sheet, null, 2)], { type: "application/json" });
    const a = document.createElement("a"); a.href = URL.createObjectURL(blob); a.download = `${sheet.id}.wiresheet.json`; a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  };
  const importSheet = async (file) => {
    let obj;
    try { obj = JSON.parse(await file.text()); } catch { notify("Import failed: file is not valid JSON", "bad"); return; }
    try {
      // importing over the open sheet: the same draft-version check as a save (another tab may have changed it)
      let r;
      try { r = await ws({ type: "bas_wiresheet/import", sheet: obj, ...(obj && obj.id === sheetId ? { expected_version: draftVersion } : {}) }); }
      catch (e) { if (conflictPrompt(e)) return; throw e; }
      if (r.imported === sheetId) { wb.stash.delete(sheetId); await refreshList(); await loadSheet(r.imported); } else { wb.stash.delete(r.imported); await openOther(r.imported); }
      notify(r.valid ? `Imported ${r.imported}` : `Imported ${r.imported} with validation errors`, r.valid ? "ok" : "warn");
    } catch (e) { notify(`Import failed: ${e.message}`, "bad"); }
  };
  const newSheet = async (id, name, t3) => {
    try { await ws({ type: "bas_wiresheet/save_draft", sheet: blankSheet(id, name, t3), create: true }); } catch (e) { notify(e.message, "bad"); return false; }
    await openOther(id, name); return true;
  };

  const issuesByBlock = useMemo(() => { const m = {}; issues.forEach((i) => { if (i.block && !i.wire) (m[i.block] = m[i.block] || []).push(i); if (i.block && i.port && i.wire) (m[i.block] = m[i.block] || []).push(i); }); return m; }, [issues]);
  const issuesByWire = useMemo(() => { const m = {}; issues.forEach((i) => { if (i.wire) (m[i.wire] = m[i.wire] || []).push(i); }); return m; }, [issues]);
  const nodeById = useMemo(() => Object.fromEntries(nodes.map((n) => [n.id, n])), [nodes]);
  // ---- what the canvas shows: constants are drawn on the inputs they feed unless chosen otherwise ----
  const inline = useMemo(() => inlineConstants(nodes, edges, view.constants, (kind, id) => !!((kind === "wire" ? issuesByWire : issuesByBlock)[id] || []).length), [nodes, edges, view.constants, issuesByBlock, issuesByWire]);
  const plainNodes = useMemo(() => (inline.hidden.size ? nodes.filter((n) => !inline.hidden.has(n.id)) : nodes), [nodes, inline]);
  const plainEdges = useMemo(() => (inline.wires.size ? edges.filter((e) => !inline.wires.has(e.id)) : edges), [edges, inline]);
  // ---- the program as steps, and the steps as a drawing: worked out from the blocks, never changing them ----
  const rems = (meta && meta.t3000 && meta.t3000.rems) || [];
  const blockKey = useMemo(() => JSON.stringify([nodes.map((n) => { const b = n.data.block; return [b.id, b.type, b.params, b.assign, b.keep, b.seq, b.group, hasLines ? 0 : n.position.y]; }), edges.map((e) => [e.source, e.sourceHandle, e.target, e.targetHandle]), meta && meta.t3000 && meta.t3000.rems]), [nodes, edges, meta, hasLines]);
  const steps = useMemo(() => buildSteps(nodes.map((n) => ({ ...n.data.block, position: n.position })), edges, { catalog, rems }), [blockKey, catalog]); // eslint-disable-line
  // the folders of a program are its sections, named by its comments; a program with one section has none
  const sections = useMemo(() => (hasLines && steps.sections.length > 1 ? steps.sections.map((x) => ({ key: `f${x.i}`, id: `line${x.line || 0}`, name: folderName(x.text), text: x.text, line: x.line || 0 })) : []), [steps, hasLines]);
  // what a controller point is: its label (or description) from HA, from the controller's tables or from Live reads
  const pointLabel = useCallback((pt) => {
    if (!pt) return null;
    const fromHa = pointName(t3Points, pt);
    if (fromHa) return fromHa;
    const m = /^(IN|OUT|VAR)(\d+)$/.exec(pt);
    const row = m && t3Table && (t3Table[m[1]] || []).find((r) => Number(r.index) === Number(m[2]));
    if (row && (given(row.label) || given(row.description))) return given(row.label) || given(row.description);
    const live = (ctlRows || []).find((r) => `${r.category}${r.index}` === pt), kept = wb.names[`${t3Instance}:${pt}`]; // kept: read before, when the controller does not answer now
    return (live && given(live.label)) || (kept && (kept.ha || kept.label || kept.description)) || null;
  }, [t3Points, t3Table, ctlRows, wb.names, t3Instance]);
  // the label in the controller itself: "" when its table was read and nobody gave one, null when it is not known
  const pointTag = useCallback((pt) => {
    const m = /^(IN|OUT|VAR)(\d+)$/.exec(pt || ""), row = m && t3Table && (t3Table[m[1]] || []).find((r) => Number(r.index) === Number(m[2])), kept = wb.names[`${t3Instance}:${pt}`];
    return row ? given(row.label) || given(row.description) || (pointLabel(pt) ? null : "") : (kept && kept.label) || null;
  }, [t3Table, wb.names, t3Instance, pointLabel]);
  const labelOf = useMemo(() => {
    const m = {};
    nodes.forEach((n) => { const b = n.data.block, p = b.params || {}, pt = b.type === "entity_input" ? p.entity_id : String(p.point || p.name || "").toUpperCase(); if (pt && /^(t3_|cb_local|entity_input|modbus)/.test(b.type)) { const t = blockTitle(b, catalog.blocks[b.type] || { label: "" }, { pointLabel, hass }, b.id); if (!t.none && t.text !== (catalog.blocks[b.type] || {}).label && t.text.toUpperCase() !== pt) m[pt] = t.text; } if (PANEL_TYPES[b.type]) edges.forEach((e) => { const pin = e.source === b.id ? e.sourceHandle : e.target === b.id ? e.targetHandle : null; if (pin && pointLabel(pin)) m[pin] = pointLabel(pin); }); });
    nodes.forEach((n) => { const a = n.data.block.assign; if (a && !m[a] && pointLabel(a)) m[a] = pointLabel(a); });
    const pre = commonPrefix(Object.values(m));
    return { get: (p) => { const l = m[p] || ""; return pre && l.toUpperCase().startsWith(`${pre} `) ? l.slice(pre.length + 1) : l; } };
  }, [blockKey, catalog, pointLabel, hass.states]); // eslint-disable-line
  // which folder a block belongs to; a constant goes with the blocks that use it
  const groups = useMemo(() => {
    const m = new Map(), sec = new Map(steps.cards.map((c) => [c.id, `f${c.section}`])), byName = new Map(sections.map((f) => [f.name, f.key]));
    nodes.forEach((n) => { const b = n.data.block; m.set(n.id, PANEL_TYPES[b.type] ? null : b.group ? byName.get(b.group) || b.group : sections.length ? sec.get(steps.host.get(n.id)) || null : null); });
    nodes.forEach((n) => { const b = n.data.block; if (b.type !== "constant" || b.group) return; const to = [...new Set(edges.filter((e) => e.source === n.id).map((e) => m.get(e.target)))]; if (to.length === 1) m.set(n.id, to[0]); });
    const count = new Map(), sets = new Map(), reads = new Map(), add = (g, map, p) => { if (g && p) { if (!map.has(g)) map.set(g, new Set()); map.get(g).add(p); } };
    nodes.forEach((n) => { const b = n.data.block, g = m.get(n.id); if (!g || inline.hidden.has(n.id)) return; count.set(g, (count.get(g) || 0) + 1); add(g, sets, b.assign && !/^L:/.test(b.assign) ? b.assign : null); if (/^t3_(read|write)$/.test(b.type)) add(g, b.type === "t3_read" ? reads : sets, pointKey(b)); });
    const own = [...new Set(nodes.map((n) => n.data.block.group).filter((g) => g && !byName.has(g)))];
    const list = [...sections, ...own.map((g) => ({ key: g, name: g, own: true }))].filter((f) => count.has(f.key)).map((f) => ({ ...f, count: count.get(f.key), sets: [...(sets.get(f.key) || [])], reads: [...(reads.get(f.key) || [])].filter((p) => !(sets.get(f.key) || new Set()).has(p)) }));
    const given = (wb.org.sections || {})[sheetId] || {}; list.forEach((f) => { f.id = f.id || f.key; f.base = f.name; f.name = given[f.id] || f.name; }); // names given in the tree
    const by = new Map(list.map((f) => [f.key, f]));
    return { of: (id) => { const g = m.get(id); return g && by.has(g) ? g : null; }, names: list.map((f) => f.name), list, get: (k) => by.get(k) };
  }, [blockKey, steps, sections, inline, wb.org.sections, sheetId]); // eslint-disable-line
  const folderList = groups.list, hasFolders = folderList.length > 0;
  const foldersOn = hasFolders && folders && !exporting;
  const localPos = foldersOn && (hasLines || !openFn); // the folders of a program are laid out on their own
  const scope = openFn || "/";
  const inGroup = () => (openFn ? { group: (groups.get(openFn) || { base: openFn }).base } : {});
  const wiredIn = useMemo(() => new Set(edges.map((e) => `${e.target}:${e.targetHandle}`)), [edges]);
  const wireInto = useMemo(() => Object.fromEntries(edges.map((e) => [`${e.target}:${e.targetHandle}`, e.id])), [edges]);
  const glyphs = useMemo(() => { const m = new Map(), c = { catalog, issuesByBlock, wiredIn, unfolded, view, t3Instance, pointLabel, pointTag, hass }; return (b) => { if (!m.has(b)) m.set(b, glyphOf(b, c)); return m.get(b); }; }, [catalog, issuesByBlock, wiredIn, unfolded, view, t3Instance, pointLabel, pointTag]); // eslint-disable-line
  // the port of any node of the canvas, from the top of the node; the terminals of a faceplate are measured
  const portAt = (view) => { const by = new Map(view.map((n) => [n.id, n])); return (id, port, out) => {
    const n = by.get(id); if (!n) return 40;
    if (n.type === "stub") return 10;
    if (n.type === "folder") { const r = folderRows(n.data); return folderPortY(out ? r.outs : r.ins, port); }
    if (n.type === "panel") { const el = rf.getInternalNode(id), h = el && el.internals.handleBounds && (el.internals.handleBounds[out ? "source" : "target"] || []).find((x) => x.id === port); return h ? h.y + h.height / 2 : 60; }
    const b = n.data.block, g = b.type === "constant" && view0c.current !== "full" ? null : glyphs(b); return g ? portY(g, port, out) : 12;
  }; };
  const view0c = useRef(view.constants); view0c.current = view.constants;
  const boxOf = (n) => { const b = n.data.block, g = b && n.type === "bas" && (b.type !== "constant" || view.constants === "full") ? glyphs(b) : null, z = g || { w: (n.measured && n.measured.width) || n.width || (n.type === "panel" ? 280 : 90), h: (n.measured && n.measured.height) || n.height || (n.type === "panel" ? 400 : 24) };
    return { id: n.id, w: z.w, h: z.h, ...(n.type === "panel" ? { col: b.type === "t3_panel_in" ? "first" : "last" } : {}) }; };
  // a value in a few words: the point it is, or what is compared
  const valueName = (id, port) => { const n = nodeById[id]; if (!n) return id; const b = n.data.block; if (PANEL_TYPES[b.type]) return labelOf.get(port) || port; const d = catalog.blocks[b.type] || { label: b.type, outputs: [] }, pt = b.assign || (b.params || {}).point; if (pt) return labelOf.get(pt) || String(pt).replace(/^L:/, "");
      if (b.type === "compare") { const side = (p) => { const e = edges.find((x) => x.target === id && x.targetHandle === p), k = e && nodeById[e.source]; return !k ? "?" : k.data.block.type === "constant" ? constantText(k.data.block) : k.data.block.type === "compare" ? "…" : valueName(e.source, e.sourceHandle); }; return `${side("a")} ${OP_TEXT[b.params.op] || ">"} ${side("b")}`; }
      return blockTitle(b, d, { pointLabel, hass }, id).text; };
  const view1 = useMemo(() => {
    if (!foldersOn) return { nodes: plainNodes, edges: plainEdges };
    const point = (p) => ({ id: p, label: labelOf.get(p) || p }), info = (g) => { const f = groups.get(g); return { ...f, reads: f.reads.map(point), sets: f.sets.map(point) }; };
    const name = valueName, where = (id) => (groups.get(groups.of(id)) || { name: "" }).name;
    return canvasView(plainNodes, plainEdges, openFn ? { inside: (id) => groups.of(id) === openFn, name, where, portY: portAt(plainNodes) } : { groupOf: groups.of, name, info });
  }, [plainNodes, plainEdges, foldersOn, openFn, groups, labelOf, glyphs]); // eslint-disable-line
  const panelKey = plainNodes.filter((n) => n.type === "panel").map((n) => (n.measured ? `${n.measured.width}x${n.measured.height}` : "")).join();
  const viewKey = `${scope}|${view1.nodes.map((n) => n.id).join()}|${view1.edges.map((e) => `${e.source}.${e.sourceHandle}>${e.target}.${e.targetHandle}`).join()}|${panelKey}`;
  const autoPos = useMemo(() => (localPos ? arrangeView(view1.nodes.map(boxOf), view1.edges, portAt(view1.nodes), { fit: { w: 1700, h: 1000 }, ...(openFn ? {} : { gapX: 150, gapY: 40 }) }) : null), [localPos, viewKey, glyphs]); // eslint-disable-line
  // the whole level in the window, with the wide faceplates counted at their real size
  const fitAll = (duration = 0) => {
    const el = wrapper.current && wrapper.current.querySelector(".canvas"); if (!el || !shownNodes.length) return;
    const r = el.getBoundingClientRect(), xs = shownNodes.map((n) => ({ ...boxOf(n), ...n.position })), x = Math.min(...xs.map((q) => q.x)), y = Math.min(...xs.map((q) => q.y)), w = Math.max(...xs.map((q) => q.x + q.w)) - x, h = Math.max(...xs.map((q) => q.y + q.h)) - y;
    const zoom = Math.max(0.1, Math.min(1, (r.width - 80) / w, (r.height - 100) / h)); rf.setViewport({ x: (r.width - w * zoom) / 2 - x * zoom, y: (r.height - h * zoom) / 2 - y * zoom, zoom }, { duration });
  };
  const shownNodes = useMemo(() => (autoPos ? view1.nodes.map((n) => ({ ...n, position: (places[scope] || {})[n.id] || autoPos[n.id] || n.position })) : view1.nodes), [view1, autoPos, places, scope]);
  const shownEdges = view1.edges;
  const constUses = useMemo(() => { const m = {}; edges.forEach((e) => { m[e.source] = (m[e.source] || 0) + 1; }); return m; }, [edges]);
  // ---- wire auto-routing (orthogonal, around blocks, separated lanes) ----
  const [wireStyle, setWireStyle] = useState(() => { try { return localStorage.getItem("bas_wiresheet.wire_style") || "routed"; } catch { return "routed"; } });
  useEffect(() => { try { localStorage.setItem("bas_wiresheet.wire_style", wireStyle); } catch { /* ignore */ } }, [wireStyle]);
  const nodeKey = shownNodes.map((n) => n.id).join("\n"), nodeIds = useMemo(() => shownNodes.map((n) => n.id), [nodeKey]); // eslint-disable-line
  const internals = useInternalNodes(nodeIds);
  useEffect(() => {
    const fit = fitPending.current === opened, pack = packPending.current === opened && !foldersOn;
    if (!opened || !(fit || pack) || !internals.length || internals.length !== shownNodes.length) return;
    // measured, and measured as blocks of this sheet: two sheets can use the same block ids
    if (!internals.every((n, i) => n.measured && n.measured.width && n.id === shownNodes[i].id && n.data.block === shownNodes[i].data.block && n.type === shownNodes[i].type)) return;
    if (pack) {
      // a generated sheet nobody has arranged: close the gaps of its raster. Positions only, and not an unsaved change
      const first = !packed.current;
      packPending.current = 0; fitPending.current = 0;
      const next = placeNodes(nodes, edges, inline.hidden, sheetLayout());
      packed.current = positionsOf(next); setNodes(next);
      if (first) rf.setViewport({ x: 10, y: 10, zoom: 0.8 });
      return;
    }
    fitPending.current = 0;
    if (viewportPending.current) { const v = viewportPending.current; viewportPending.current = null; pendingRef.current = null; rf.setViewport(v); return; } // back to a place, as it was left
    if (!foldersOn && hasLines && !pendingRef.current && !fitIds.current) { rf.setViewport({ x: 10, y: 10, zoom: 0.8 }); return; } // a whole program does not fit in a window
    if (fitIds.current) { const ids = fitIds.current; fitIds.current = null; pendingRef.current = null; rf.fitView({ nodes: ids, padding: 0.15, maxZoom: 1, duration: 300 }); return; }
    const at = pendingRef.current; pendingRef.current = null;
    if (openFn && !at) { // a folder opens large enough to read, from its first blocks
      const r = wrapper.current.querySelector(".canvas").getBoundingClientRect(), xs = shownNodes.map((n) => ({ ...boxOf(n), ...n.position })), x = Math.min(...xs.map((q) => q.x)), y = Math.min(...xs.map((q) => q.y));
      const w = Math.max(...xs.map((q) => q.x + q.w)) - x, h = Math.max(...xs.map((q) => q.y + q.h)) - y, all = Math.min(1, (r.width - 60) / w, (r.height - 90) / h), zoom = Math.max(0.7, all);
      rf.setViewport({ x: zoom > all ? 30 - x * zoom : (r.width - w * zoom) / 2 - x * zoom, y: zoom > all ? 60 - y * zoom : (r.height + 30 - h * zoom) / 2 - y * zoom, zoom }, { duration: 250 }); return;
    }
    const to = at && shownNodes.find((n) => shownAs(at).some((x) => x.id === n.id));
    if (to) { const b = boxOf(to); rf.setCenter(to.position.x + b.w / 2, to.position.y + b.h / 2, { zoom: 1 }); return; } // a jump ends at its block, in the middle and large enough to read
    fitAll();
  });
  const [moving, setMoving] = useState(false), dragging = moving || nodes.some((n) => n.dragging);
  const geometry = useMemo(() => (wireStyle === "curved" ? null : wireGeometry(internals, shownEdges)), [internals, shownEdges, wireStyle]);
  const [{ routes, named }, setPlan] = useState({ routes: {}, named: new Set() }), byName = named, joints = useMemo(() => junctions(routes, shownEdges.filter((e) => !byName.has(e.id))), [routes, shownEdges, byName]);
  const routeKey = useRef(""), titleRef = useRef(() => "");
  useEffect(() => {
    if (!geometry || dragging || routeKey.current === geometry.key) return;
    const t = setTimeout(() => {
      routeKey.current = geometry.key;
      const r = planRoutes(geometry.rects, geometry.wires, { limit: Infinity, maxCells: 1500000 });
      setPlan(r && r.routes ? r : { routes: {}, named: NONE });
    }, 30);
    return () => clearTimeout(t);
  }, [geometry, dragging]);
  // Constants drawn another way take another room: lay the sheet out again, unless blocks were moved since the last time
  const constantsAs = (v) => { if (packed.current && packed.current === positionsOf(nodes)) packPending.current = opened; setView("constants", v); };
  /** The whole sheet: every folder laid out on its own, one after another; hand-drawn sheets from left to right by signal flow. */
  const sheetLayout = () => (view.outlines || hasLines ? arrangeSheet(shownNodes.map((n) => ({ ...boxOf(n), folder: view.outlines ? groups.of(n.id) : null })), shownEdges, portAt(shownNodes), [...(view.outlines ? folderList.map((f) => f.key) : []), ""]) : arrangeView(shownNodes.map(boxOf), shownEdges, portAt(shownNodes)));
  const fitSoon = () => setTimeout(() => fitAll(300), 350);
  const tidy = () => {
    if (!nodes.length || (readOnly && !localPos)) return;
    if (localPos) { hist.current.past.push({ ...snapshotState(), view: true }); hist.current.future = []; setPlaces((o) => ({ ...o, [scope]: {} })); fitSoon(); return; }
    const pos = foldersOn ? arrangeView(shownNodes.map(boxOf), shownEdges, portAt(shownNodes)) : sheetLayout();
    const minY = foldersOn ? snap(Math.min(...shownNodes.map((n) => n.position.y))) : 0, minX = foldersOn ? snap(Math.min(...shownNodes.map((n) => n.position.x))) : 0;
    arrange((ns) => placeNodes(ns, edges, inline.hidden, Object.fromEntries(ns.flatMap((n) => {
      if (pos[n.id]) return [[n.id, { x: minX + pos[n.id].x, y: minY + pos[n.id].y }]];
      const g = foldersOn && !openFn && groups.of(n.id), box = g && shownNodes.find((x) => x.id === `g|${g}`); // the blocks of a closed folder move with it
      return box && pos[box.id] ? [[n.id, { x: n.position.x - box.position.x + minX + pos[box.id].x, y: n.position.y - box.position.y + minY + pos[box.id].y }]] : [];
    }))));
    fitSoon();
  };
  const equipment = useMemo(() => Object.fromEntries(((meta && meta.equipment) || []).map((e) => [e.tag, e])), [meta]);
  // Monitoring sheets without a Node-RED result: calculate in this browser from Home Assistant states (read only).
  const nodeRedLive = !!(live && Date.now() - live.received_at < 90000);
  const [browserLive, setBrowserLive] = useState(null);
  const browserRt = useRef(null);
  useEffect(() => {
    if (mode !== MODE.LIVE || !sheet || !meta || meta.mode === "t3000" || nodeRedLive) { browserRt.current = null; setBrowserLive(null); return undefined; }
    let rt;
    try { rt = RT.createRuntime({ ...sheet, revision: null }); } catch { setBrowserLive(null); return undefined; }
    browserRt.current = rt;
    let stop = false, pollOk = 0;
    const ids = rt.entityIds();
    const poll = () => ws({ type: "bas_wiresheet/live_states", entities: ids }).then((r) => {
      if (stop) return;
      Object.entries(r.states).forEach(([id, x]) => { if (x) rt.ingest({ entity_id: id, state: x[0], attributes: x[1], last_reported: x[2], last_changed: x[3] }, Date.now()); });
      pollOk = Date.now(); rt.setTimestampSource(true);
    }).catch(() => { if (!stop) rt.setTimestampSource(false, "Home Assistant states could not be read"); });
    const tick = () => {
      if (stop) return;
      if (pollOk && Date.now() - pollOk > 20000) rt.setTimestampSource(false, `Home Assistant states not read for ${Math.round((Date.now() - pollOk) / 1000)} s`);
      setBrowserLive({ data: { ...rt.tick(Date.now()), browser: true, started_at: startedAt }, received_at: Date.now() });
    };
    const startedAt = Date.now();
    poll().then(tick);
    const hp = setInterval(poll, 5000), ht = setInterval(tick, 1000);
    return () => { stop = true; clearInterval(hp); clearInterval(ht); };
  }, [mode, sheetId, meta && meta.mode, nodeRedLive, sheet && JSON.stringify(sheet.blocks), sheet && JSON.stringify(sheet.wires)]); // eslint-disable-line
  const liveNow = t3Live || (nodeRedLive ? live : browserLive) || live;
  const liveSnap = liveNow && liveNow.data;
  const liveOk = !!(liveSnap && now - liveNow.received_at < 90000);
  const snapshot = mode === MODE.SIM ? sim.state && sim.state.snapshot : mode === MODE.LIVE ? liveSnap : null;
  const wireColor = (id) => {
    const e = edges.find((x) => x.id === id); const n = e && nodeById[e.source];
    if (!n) return "#8794a2";
    if (PANEL_TYPES[n.data.block.type]) return catalog.port_types[(n.data.block.params.pins || {})[e.sourceHandle] || "number"]?.color;
    const p = catalog.blocks[n.data.block.type]?.outputs.find((o) => o.id === e.sourceHandle);
    return p ? catalog.port_types[resolvePortType(n.data.block, p, catalog)]?.color : "#667";
  };
  const errors = issues.filter((i) => i.severity === "error");
  const usedPins = useMemo(() => {
    const m = {};
    edges.forEach((e) => { (m[e.source] = m[e.source] || new Set()).add(e.sourceHandle); (m[e.target] = m[e.target] || new Set()).add(e.targetHandle); });
    return m;
  }, [edges]);
  const selectedPin = selection && selection.kind === "node" && selection.pin ? { id: selection.id, pin: selection.pin } : null;
  const pickPin = (id, pin) => { pinClick.current = { id, pin, at: Date.now() }; setSelection({ kind: "node", id, pin }); };
  // outputs with a wire: their live value is on the wire label, so the block shows no extra tag for them
  const trace = useMemo(() => {
    if (!traceStart || !sheet || !catalog) return null;
    try { const t = traceSignal(sheet, catalog, traceStart, RT.expandMacros), none = new Set(); return { start: traceStart, ...t, ...(traceStart.only === "up" ? { down: none, downWires: none } : traceStart.only === "down" ? { up: none, upWires: none } : {}) }; } catch { return null; }
  }, [traceStart, sheet, catalog]);
  const wiredOut = useMemo(() => new Set(edges.map((e) => `${e.source}:${e.sourceHandle}`)), [edges]);
  const selectedId = selection && selection.kind === "node" ? selection.id : null;
  const focus = useMemo(() => (view.highlight && selectedId ? neighbours(selectedId, edges) : null), [view.highlight, selectedId, edges]);
  const setConstant = (id, v) => updateBlock(id, (b) => { b.params.value = v; return b; });
  const toggleFold = (id) => setUnfolded((o) => { const n = new Set(o); if (!n.delete(id)) n.add(id); return n; });
  const wireOf = useMemo(() => { const m = {}; edges.forEach((e) => { m[`${e.source}:${e.sourceHandle}`] = m[`${e.source}:${e.sourceHandle}`] || e.id; }); return m; }, [edges]);
  const pointValue = useMemo(() => { const m = new Map(); if (snapshot) nodes.forEach((n) => { const b = n.data.block, o = (snapshot.blocks[b.id] || {}).outputs || {}, d = snapshot.displays[b.id]; if (PANEL_TYPES[b.type]) edges.forEach((e) => { const v = e.source === b.id && snapshot.wires[e.id]; if (v && !m.has(e.sourceHandle)) m.set(e.sourceHandle, v); }), Object.entries(o).forEach(([pin, v]) => { if (!m.has(pin)) m.set(pin, v); }); else if (/_read$/.test(b.type)) { const k = pointKey(b), v = o.value || o[Object.keys(o)[0]]; if (v && !m.has(k)) m.set(k, v); } else if (b.type === "t3_write" && d) m.set(pointKey(b), d.value); else if (b.assign && Object.values(o)[0]) m.set(b.assign, Object.values(o)[0]); }); return m; }, [snapshot]); // eslint-disable-line
  const valueAt = (id, port) => { if (!snapshot) return null; const b = snapshot.blocks[id]; return (b && b.outputs && b.outputs[port]) || (wireOf[`${id}:${port}`] && snapshot.wires[wireOf[`${id}:${port}`]]) || null; };
  const namedInto = Object.fromEntries(shownEdges.filter((e) => byName.has(e.id)).map((e) => { const r = realEnd(e.source, e.sourceHandle); return [`${e.target}:${e.targetHandle}`, valueName(r.node, r.handle)]; }));
  const atNode = selection && selection.kind === "fn" ? `g|${selection.id}` : selectedId, revealed = new Set(atNode ? shownEdges.filter((e) => e.source === atNode || e.target === atNode).map((e) => e.id) : []);
  const ctx = { byName, namedInto, revealed, onlyWired: view.usedTerminals && hasLines, view, inline, wiredIn, constUses, unfolded, toggleFold, focus: focus && focus.wires.size ? focus : null, selectedId, selectNode, setConstant, addConstantFor, pointLabel, openExpose: (id) => setDialog({ kind: "expose", id }), trace, setTraceStart, wiredOut, t3Points, t3Device, t3Settings, t3SettingsError, t3Instance, t3Table, selectedPin, pickPin, usedPins, catalog, hass, issuesByBlock, issuesByWire, snapshot, mode, readOnly, equipment, now: mode === MODE.SIM && sim.state ? sim.state.clock : now, nodeById, liveOk, wireColor, routes, wireStyle, joints, glyphOf: glyphs, wireInto, arrived, folder: { selected: selection && selection.kind === "fn" ? selection.id : null, connect: !readOnly, open: (id) => goFolder(id), status: (f) => {
      if (mode === MODE.EDIT) return { text: "" };
      const outs = f.members.flatMap((x) => { const o = snapshot && snapshot.blocks[x] && snapshot.blocks[x].outputs; return o ? Object.values(o) : []; }), bad = outs.filter((o) => o.q && o.q !== "good").length;
      const lit = f.members.find((x) => nodeById[x] && nodeById[x].data.block.type === "alarm" && Object.values(((snapshot && snapshot.blocks[x]) || {}).outputs || {}).some((o) => o.v === true)) || (f.sets || []).map((p) => p.id || p).find((p) => { const v = pointValue.get(p); return /ALARM|FAULT|TRIP|\bALM\b/i.test(labelOf.get(p) || "") && v && (v.v === true || v.v === 1); });
      if (lit) return { text: "Alarm", cls: "bad", alarm: true, title: `${labelOf.get(lit) || (nodeById[lit] && titleOf(nodeById[lit].data.block)) || lit} is on` };
      if (!outs.length) return { text: "No values", cls: "dq", title: "Nothing was calculated or read for this section" };
      return bad ? { text: `${bad} without a good value`, cls: "dq", title: "Data quality of the values inside" } : { text: "Values good", cls: "ok", title: "Every value inside has good quality" }; }, value: (id) => { const k = id.lastIndexOf("|"); return mode === MODE.EDIT ? null : fmtPortValue(k < 0 ? pointValue.get(id) : valueAt(id.slice(0, k), id.slice(k + 1))); }, trace: (f) => { if (!trace) return ""; const up = f.members.some((x) => trace.up.has(x)), down = f.members.some((x) => trace.down.has(x)); return f.members.includes(trace.start.id) ? "trace-start" : up && down ? "trace-both" : up ? "trace-up" : down ? "trace-down" : "trace-dim"; } } };

  const titleOf = (b) => (b ? blockTitle(b, catalog.blocks[b.type] || { label: b.type }, ctx, b.id).text : "");
  titleRef.current = titleOf;
  const stepCtx = {
    words: { label: labelOf.get, defOf: (id) => steps.simple.get(id), refName: (id, port) => steps.named.get(id) || (() => { const b = nodeById[id] && nodeById[id].data.block, d = b && catalog.blocks[b.type]; const o = d && d.outputs.length > 1 && d.outputs.find((x) => x.id === port); return `${titleOf(b) || id}${o ? ` · ${o.label}` : ""}`; })() },
    blockOf: (id) => nodeById[id] && nodeById[id].data.block, title: titleOf, setConstant, canEdit: !readOnly, live: mode !== MODE.EDIT && !!snapshot,
  };
  // what this sheet compiles to: worked out again a moment after each change. Nothing is saved and nothing is sent
  const buildKey = meta && meta.mode === "t3000" && !imported0 && sheet ? blockKey : null, buildSeq = useRef(0);
  const compileNow = async () => { const n = ++buildSeq.current; setBuilding(true); try { const b = await ws({ type: "bas_wiresheet/t3_compile", sheet: latestSheet.current }); if (n === buildSeq.current) setBuild(b); } catch (e) { if (n === buildSeq.current) setBuild({ issues: [{ severity: "error", message: e.message }], size: {} }); } if (n === buildSeq.current) setBuilding(false); };
  useEffect(() => { buildSeq.current += 1; setBuild(undefined); }, [sheetId]);
  useEffect(() => { if (!buildKey || mode !== MODE.EDIT) return undefined; const t = setTimeout(compileNow, 900); return () => clearTimeout(t); }, [buildKey, mode, sheetId]); // eslint-disable-line
  useEffect(() => { const s = sim.state; if (mode === MODE.SIM && s && s.clock > s.start && simRun !== blockKey) setSimRun(blockKey); }, [sim.tick, mode]); // eslint-disable-line
  // ---- what the workbench shows about this sheet ----
  useEffect(() => { if (sheetId && meta && meta.id === sheetId) wb.setDirty(sheetId, dirty); }, [dirty, sheetId, meta]); // eslint-disable-line
  const hereSection = openFn || (selection && selection.kind === "node" ? groups.of(selection.id) : null);
  useEffect(() => { if (sheetId) wb.setWhere({ id: sheetId, section: hereSection && groups.get(hereSection) ? { key: groups.get(hereSection).id, name: groups.get(hereSection).name, text: groups.get(hereSection).text } : null, block: selection && selection.kind === "node" ? selection.id : null }); }, [sheetId, hereSection, selection, groups]); // eslint-disable-line
  useEffect(() => {
    if (!sheetId || !meta) return undefined;
    const t = setTimeout(() => { const item = (n) => ({ id: n.id, title: titleRef.current(n.data.block) || n.id, type: n.data.block.type }), shown = nodes.filter((n) => !inline.hidden.has(n.id) && n.data.block.type !== "constant");
      wb.setOutline(sheetId, { sections: groups.list.map((f) => ({ key: f.id, name: f.base, text: f.text, own: !!f.own, blocks: shown.filter((n) => groups.of(n.id) === f.key).map(item) })), loose: shown.filter((n) => !groups.of(n.id)).map(item) }); }, 400);
    return () => clearTimeout(t);
  }, [sheetId, blockKey, groups, labelOf]); // eslint-disable-line
  // ---- sections and places ----
  // Every jump leaves a place behind, so that Back leads to the same view with the same zoom.
  const sectionAt = (g) => (g && groups.get(g) ? groups.get(g).name : null);
  wb.here.current = () => ({ go: { tab: "sheet", id: sheetId, ...placeNow() }, label: `${meta ? meta.name : sheetId}${sectionAt(openFn) ? ` › ${sectionAt(openFn)}` : ""}` });
  const mark = () => { if (sheetId) wb.markHere(wb.here.current()); };
  const goFolder = (g, at = null, quiet = false) => {
    setMenu(null); setPalette(null); if (!quiet && (g !== openFn || !foldersOn)) mark();
    if (g && !foldersOn) { fitIds.current = nodes.filter((n) => groups.of(n.id) === g && !inline.hidden.has(n.id)).map((n) => ({ id: n.id })); fitPending.current = opened; bump((x) => x + 1); return; }
    const vp = !at && wb.zoomOf(sheetId, g); if (vp && !quiet) viewportPending.current = vp;
    setMain("canvas"); setOpenFn(g); if (!at) clearSelection(); // the selection belongs to the level that is left
    pendingRef.current = at; fitPending.current = opened;
  };
  useEffect(() => { // a goal from the tree, a reference, Back or a restored workspace
    const t = goal.current; if (!t || t.id !== sheetId || !opened || !nodes.length) return;
    goal.current = null;
    if (t.vp) { setMain(t.main || "canvas"); const fn = t.fn && groups.get(t.fn) ? t.fn : null; setFolders(!!t.folders); setOpenFn(fn); clearSelection(); viewportPending.current = t.vp; fitPending.current = opened; bump((x) => x + 1); return; }
    if (t.block && nodeById[t.block]) { const g = foldersOn ? groups.of(t.block) : null; if (g !== openFn) goFolder(g, t.block, true); else { pendingRef.current = t.block; fitPending.current = opened; } selectNode(t.block); setArrived(t.block); return; }
    if (t.line !== undefined && t.point) { const b = nodes.find((n) => n.data.block.seq && n.data.block.seq[0] === t.line && [n.data.block.assign, String((n.data.block.params || {}).point || "").toUpperCase()].includes(t.point)) || nodes.find((n) => n.data.block.seq && n.data.block.seq[0] === t.line); if (b) { const id = inline.hidden.has(b.id) ? shownAs(b.id)[0].id : b.id, g = foldersOn ? groups.of(id) : null; if (g !== openFn) goFolder(g, id, true); else { pendingRef.current = id; fitPending.current = opened; } selectNode(id); setArrived(id); return; } }
    if (t.section !== undefined || t.line !== undefined) { const f = t.section !== undefined ? groups.list.find((x) => x.id === t.section || x.key === t.section) : [...groups.list].reverse().find((x) => !x.own && x.line <= t.line); if (f) goFolder(f.key, null, true); else if (t.section === null && foldersOn) goFolder(null, null, true); }
  });
  pickRef.current = (id) => { if (id.startsWith("g|")) { clearSelection(); setSelection({ kind: "fn", id: id.slice(2) }); return true; } return !nodeById[id]; };
  const openNode = (id) => { // double-click
    if (id.startsWith("g|") || id.startsWith("frame|")) { goFolder(id.slice(id.indexOf("|") + 1)); return; }
    const m = /^(from|to)\|(.+)\|([^|]+)$/.exec(id); if (m && !nodeById[id]) { goFolder(groups.of(m[2]), m[2]); selectNode(m[2]); setArrived(m[2]); }
  };
  const showFolders = (on) => { if (main !== "canvas") setMain("canvas"); if (on === foldersOn) return; mark(); setMenu(null); setPalette(null); setOpenFn(null); clearSelection(); setFolders(on); fitPending.current = opened; };
  const frames = useMemo(() => (hasFolders && view.outlines && !foldersOn && !exporting ? framesOf(shownNodes.filter((n) => n.type !== "panel").map((n) => ({ ...boxOf(n), ...n.position, folder: groups.of(n.id) }))).map((f) => ({ id: `frame|${f.folder}`, type: "frame", position: { x: f.x, y: f.y }, width: f.w, height: f.h, measured: { width: f.w, height: f.h }, zIndex: -1, selectable: false, draggable: false, connectable: false, focusable: false, data: { key: f.folder, name: (groups.get(f.folder) || {}).name } })) : []), [shownNodes, hasFolders, foldersOn, exporting, glyphs, groups, view.outlines]); // eslint-disable-line
  // a folder made by hand is a name on its blocks; the logic and the wires stay the same
  const canGroup = !readOnly;
  const makeFolder = () => {
    let k = 1; while (groups.list.some((f) => f.name === `Section ${k}`)) k++;
    const g = `Section ${k}`, ids = withOwnConstants(new Set(selectedNodes.map((n) => n.id)), edges, inline.hidden);
    pushHist(); if (openFn) goFolder(null); setNodes((ns) => ns.map((n) => (ids.has(n.id) ? { ...n, selected: false, data: { block: { ...n.data.block, group: g } } } : n.selected ? { ...n, selected: false } : n)));
    showSide("properties"); setSelection({ kind: "fn", id: g });
    setTimeout(() => { const f = wrapper.current && wrapper.current.querySelector('[data-testid="fn-name"]'); if (f) { f.focus(); f.select(); } }, 80);
  };
  const showSide = (tab) => { wb.setPanel("right", true); wb.setPanel("rightTab", tab); };
  const regroup = (g, to) => { pushHist(); setNodes((ns) => ns.map((n) => { if (n.data.block.group !== g) return n; const { group, ...b } = n.data.block; return { ...n, data: { block: to ? { ...b, group: to } : b } }; })); if (openFn === g) setOpenFn(to); if (!to) return setSelection(null); setSelection(to ? { kind: "fn", id: to } : null); };

  const selNode = selection && selection.kind === "node" && nodeById[selection.id];
  const trendEntity = (() => {
    const b = selNode && selNode.data && selNode.data.block;
    if (!b) return null;
    const p = b.params || {};
    if (b.type === "entity_input") return p.entity_id && hass.states[p.entity_id] ? p.entity_id : null;
    if ((b.type === "t3_read" || b.type === "t3_write") && p.point && t3Points) {
      const r = t3Points.find((x) => `${x.category}${x.index}` === String(p.point).toUpperCase());
      return r ? r.entity_id : null;
    }
    return null;
  })();
  /** The program in words, section by section, for the documentation. */
  const programWords = () => (hasLines ? steps.sections.map((sec) => ({ title: sec.text, lines: sec.cards.map((id) => { const c = steps.cards.find((x) => x.id === id); return { n: c.n, line: c.line, text: cardText(c, stepCtx.words) }; }) })) : []);
  const exportDocument = async () => {
    if (!foldersOn) { await exportNow(); return; }
    // the diagram of the document is drawn from the measured blocks: show all of them for a moment
    setExporting(true);
    for (let i = 0; i < 60; i++) { await new Promise((res) => setTimeout(res, 100)); if (runSelected.current.exporting && runSelected.current.ready) break; }
    await new Promise((res) => setTimeout(res, 400));
    try { await runSelected.current.exportNow(); } finally { setExporting(false); fitPending.current = opened; }
  };
  const exportNow = async () => {
    const sizes = Object.fromEntries(nodes.map((n) => [n.id, { w: (n.measured && n.measured.width) || n.width || 200, h: (n.measured && n.measured.height) || n.height || 80 }]));
    let t3Build = null;
    if (sheet.mode === "t3000" && !(sheet.t3000 && sheet.t3000.imported)) { try { t3Build = await ws({ type: "bas_wiresheet/t3_compile", sheet }); } catch { t3Build = null; } }
    // the diagram uses the same orthogonal auto-routing as the editor, whichever wire style is on screen
    const g = wireGeometry(internals, shownEdges);
    const values = g ? edges.filter((e) => inline.wires.has(e.id)).map((e) => ({ at: g.ports[e.target] && g.ports[e.target]["t:" + e.targetHandle], port: e.targetHandle, text: constantText(nodeById[e.source].data.block) })).filter((v) => v.at) : [];
    const layout = g ? { rects: g.rects, routes: routeAll(g.rects, g.wires) || {}, hidden: inline.hidden, hiddenWires: inline.wires, values } : null;
    const html = buildDocument({ words: programWords(), sheet, sizes, layout, info, catalog: catalog && catalog.blocks, t3Build, t3Points, user: hass.user && hass.user.name, site: hass.config && hass.config.location_name });
    const blob = new Blob([html], { type: "text/html" });
    const url = URL.createObjectURL(blob);
    const win = window.open(url, "_blank");
    const a = document.createElement("a"); a.href = url; a.download = `${sheet.id}-documentation.html`;
    if (!win) a.click();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
    notify(win ? "Documentation opened in a new tab: use Print / Save as PDF" : "Documentation downloaded");
  };
  const selEdge = selection && selection.kind === "edge" && edges.find((e) => e.id === selection.id);
  const imported = !!(meta && meta.t3000 && meta.t3000.imported);
  const activeTargets = (info && info.active_targets) || [];
  const t3Target = t3Instance && meta && meta.t3000 ? `t3000:${t3Instance}:${meta.t3000.program_slot}` : null;
  const slotConflict = !!(t3Target && sheets.some((r) => (r.slots || []).some((x) => x.target === t3Target && (x.conflict || x.status === "uncertain"))));
  const latestRev = info && info.revisions.length ? info.revisions[info.revisions.length - 1].rev : null;
  const lastDeploy = info && [...info.deployments].reverse().find((d) => d.target === "test");

  // ---- the panels around the canvas ----
  const isT3 = !!(meta && meta.mode === "t3000"), program = isT3 && wb.data ? wb.data.programs.find((p) => p.instance === t3Instance && p.slot === t3Slot) || null : null;
  const placed = isT3 && t3Slot ? wb.org.equipment.filter((e) => !e.shared && e.members.includes(programRef(t3Instance, t3Slot))) : [], sheetKind = ((wb.data ? wb.data.sheets.find((x) => x.id === sheetId) : null) || {}).kind || (imported ? "documentation" : isT3 ? "program" : "monitoring");
  const checks = sheet ? checksOf({ sheet, errors: errors.length, warnings: issues.length - errors.length, build, match, imported, simRun: simRun === blockKey, info, program, dirty, conflict: slotConflict }) : null;
  const pointsHere = useMemo(() => [...new Set(nodes.flatMap((n) => { const b = n.data.block, p = String((b.params || {}).point || "").toUpperCase(); return PANEL_TYPES[b.type] ? [...(usedPins[b.id] || [])] : [p, String(b.assign || "").toUpperCase()]; }))].filter((p) => /^(IN|OUT|VAR)\d+$/.test(p)).sort((a, b) => a.localeCompare(b, "en", { numeric: true })), [blockKey, usedPins]); // eslint-disable-line
  const blockWith = (p) => (nodes.find((n) => n.data.block.type === "t3_write" && pointKey(n.data.block) === p) || nodes.find((n) => String(n.data.block.assign || "").toUpperCase() === p) || nodes.find((n) => pointKey(n.data.block) === p) || {}).id || (nodes.find((n) => PANEL_TYPES[n.data.block.type] && usedPins[n.id] && usedPins[n.id].has(p)) || {}).id;
  const selPoint = selNode && selNode.data.block ? [selection.pin, String(selNode.data.block.assign || "").toUpperCase(), String((selNode.data.block.params || {}).point || "").toUpperCase()].find((p) => p && /^(IN|OUT|VAR)\d+$/.test(p)) || null : null;
  const rawOf = (id) => { if (!snapshot || !nodeById[id]) return null; const b = nodeById[id].data.block, d = snapshot.displays[id]; if (/_write$/.test(b.type) && d) return d.value; const o = (snapshot.blocks[id] || {}).outputs || {}; return o[Object.keys(o)[0]] || null; };
  const stateOf = (id) => { const x = snapshot && snapshot.blocks[id] && snapshot.blocks[id].state; return x ? Object.entries(x).filter(([, v]) => v !== null && typeof v !== "object").map(([k, v]) => `${k.replace(/_s$/, "").replace(/_/g, " ")} ${typeof v === "number" ? Math.round(v * 10) / 10 : v}${/_s$/.test(k) ? " s" : ""}`).join(", ") : ""; };
  const watchName = (b) => `${titleOf(b)}${b.seq && b.assign ? ` line ${b.seq[0]}` : ""}`; // a point written on several lines has several blocks
  const watchable = useMemo(() => nodes.map((n) => n.data.block).filter((b) => !PANEL_TYPES[b.type] && b.type !== "constant").map((b) => ({ id: b.id, text: `${titleRef.current(b)}${b.seq && b.assign ? ` line ${b.seq[0]}` : ""}${b.params && b.params.point ? ` (${b.params.point})` : b.assign ? ` (${String(b.assign).replace(/^L:/, "local ")})` : ""}`, rank: b.assign || /_(read|write)$/.test(b.type) ? 0 : /delay|latch|timer|counter|pi$/.test(b.type) ? 1 : 2 })).sort((a, b) => a.rank - b.rank || a.text.localeCompare(b.text, "en", { numeric: true })), [blockKey, labelOf]);
  const watched = (wb.watch[sheetId] || []).filter((x) => nodeById[x.id]), watchLog = useRef({});
  useEffect(() => { if (mode === MODE.EDIT) { watchLog.current = {}; return; } watched.forEach((x) => { const o = rawOf(x.id), t = o ? (fmtPortValue(o) || {}).text : "—", l = (watchLog.current[x.id] = watchLog.current[x.id] || []); if (l[l.length - 1] !== t) l.push(t); if (l.length > 50) l.shift(); }); }, [snapshot]); // eslint-disable-line
  const outputsHere = useMemo(() => nodes.map((n) => n.data.block).filter((b) => /_write$/.test(b.type) || (b.assign && !/^L:/.test(b.assign)) || b.type === "alarm" || b.type === "status_display").map((b) => ({ id: b.id, text: `${titleRef.current(b)}${b.seq ? `, line ${b.seq[0]}` : ""}`, n: /^(t3|modbus)_write$|^alarm$/.test(b.type) ? 0 : 1 })).concat(edges.filter((e) => nodeById[e.target] && nodeById[e.target].data.block.type === "t3_panel_out").map((e) => ({ id: `${e.target}|${e.targetHandle}`, text: `${e.targetHandle}${labelOf.get(e.targetHandle) ? ` ${labelOf.get(e.targetHandle)}` : ""}`, n: 0 }))).sort((a, b) => a.n - b.n || a.text.localeCompare(b.text, "en", { numeric: true })), [blockKey, labelOf]);
  const pointOfBlock = (b) => { const p = String((b.assign && !/^L:/.test(b.assign) ? b.assign : (b.params || {}).point) || "").toUpperCase(); return /^(IN|OUT|VAR)\d+$/.test(p) ? p : null; };
  /** Where a point comes from or goes to in this program. What is not found here is looked for in the references of all programs. */
  const jumpTo = (p, what) => {
    const code = (build && build.listing) || ((sheet.t3000 || {}).origin || {}).listing || "", map = codeMap(sheet, code), l = assignments(map.lines, p, labelOf.get(p) || ""), all = () => { setRefPoint(p); showSide("references"); };
    const go = (n, ids, text) => { const id = [...ids].find((x) => nodeById[x]); if (id) locateOnCanvas("block", id); else all(); notify(text); };
    if (what === "dest") { const rd = map.lines.filter((x) => x.reads.includes(p)); if (!rd.length) { notify(`${p} is not read in this program. See its references`); all(); return; } go(rd[0].n, map.byLine.get(rd[0].n) || [], `${p} is read on line ${rd.map((x) => x.n).join(", ")}`); return; }
    if (!l.length) { notify(`${p} is not set by this program. See its references`); all(); return; }
    const x = what === "source" ? l[0] : what === "final" ? l.find((q) => q.final) || l[l.length - 1] : l.find((q) => q.kind === "safety"); if (!x) { notify(`No safety override of ${p} was recognized in this program. Kinds are told from names and comments`, "warn"); return; }
    go(x.line, map.byLine.get(x.line) || [], what === "source" ? `${p} is set on line ${l.map((q) => q.line).join(", ")}` : `Line ${x.line}: ${p} = ${x.value}. ${x.why || ""}`);
  };
  const traceWay = (id, dir) => setTraceStart({ kind: "block", id, only: dir });
  const showBottom = (tab) => { wb.setPanel("bottom", true); wb.setPanel("bottomTab", tab); };
  const askWhy = (id) => { setWhyOf(id); showBottom("why"); if (mode === MODE.EDIT) notify("Start Simulation or Live Monitoring to see the values behind it", "warn"); };
  const replaceBlock = (id, type) => {
    const r = compatibleReplacement(nodeById[id].data.block, type, defaultParams(catalog, type), edges, catalog, (nid, port) => typeAt(nodeById[nid], port));
    if (r.lost.length && !window.confirm(`${r.kept} wire${r.kept === 1 ? "" : "s"} can stay. ${r.lost.length} cannot be connected to ${catalog.blocks[type].label} and will be removed. Replace the block?`)) return;
    pushHist(); setNodes((ns) => ns.map((n) => (n.id === id ? { ...n, type: nodeTypeOf(type), data: { block: r.block } } : n))); setEdges(r.edges);
    notify(r.lost.length ? `Replaced. ${r.lost.length} wire${r.lost.length === 1 ? " was" : "s were"} removed` : "Replaced. All wires were kept", r.lost.length ? "warn" : "ok");
  };
  const putInWire = (edgeId, type, at) => {
    const e = edges.find((x) => x.id === edgeId); if (!e) return; const id = newId(type.replace(/_/g, ""), new Set(nodes.map((n) => n.id))), block = { id, type, label: catalog.blocks[type].label, params: defaultParams(catalog, type), position: at, ...inGroup() }, t = typeAt(nodeById[e.source], e.sourceHandle), tp = Object.values(catalog.blocks[type].inputs[0] || {}).length && catalog.blocks[type].inputs[0].type && catalog.blocks[type].inputs[0].type.param; if (tp) block.params[tp] = t;
    const p = insertIntoWire(block, t, catalog); if (!p) { notify("This block has no input and output of the type of the wire", "warn"); return; }
    pushHist(); const taken = new Set(edges.map((x) => x.id)), w1 = newId("w", taken); taken.add(w1);
    setNodes((ns) => [...ns.map((x) => (x.selected ? { ...x, selected: false } : x)), { id, type: nodeTypeOf(type), position: at, data: { block }, selected: true }]);
    setEdges((es) => [...es.filter((x) => x.id !== e.id), { id: w1, type: "bas", source: e.source, sourceHandle: e.sourceHandle, target: id, targetHandle: p.in }, { id: newId("w", taken), type: "bas", source: id, sourceHandle: p.out, target: e.target, targetHandle: e.targetHandle }]);
    setSelection({ kind: "node", id });
  };
  const saveFunction = () => { const ids = withOwnConstants(new Set(selectedNodes.map((n) => n.id)), edges, inline.hidden), name = window.prompt("Name of the function block", groups.get(openFn) ? groups.get(openFn).name : "My function"); if (name && name.trim()) wb.saveOrg(addFunction(wb.org, toFunction(nodes, edges, ids, name.trim())), `Saved ${name.trim()} in My Function Blocks`); };
  const insertFunction = (f, at) => { if (readOnly) return; pushHist(); const raw = fromFunction(f, at, nodeTypeOf), copy = cloneSelection(raw.nodes, raw.edges, new Set(nodes.map((n) => n.id)), new Set(edges.map((e) => e.id))); if (openFn) copy.nodes.forEach((n) => { n.data.block = { ...n.data.block, ...inGroup() }; }); setNodes((n) => [...n.map((x) => ({ ...x, selected: false })), ...copy.nodes]); setEdges((e) => [...e, ...copy.edges]); setSelection(null); notify(`Inserted ${f.name}. Check the points it reads and writes`, "warn"); };
  const duplicateSection = (g) => { const ids = withOwnConstants(new Set(nodes.filter((n) => groups.of(n.id) === g).map((n) => n.id)), edges, inline.hidden); pushHist(); let k = 2; const base = groups.get(g).name; while (groups.list.some((f) => f.name === `${base} ${k}`)) k++; const name = `${base} ${k}`; const src = nodes.filter((n) => ids.has(n.id)).map((n) => { const { seq, ...b } = n.data.block; return { ...n, data: { block: { ...b, group: name } } }; }), h = Math.max(...src.map((n) => n.position.y)) - Math.min(...src.map((n) => n.position.y)) + 240;
    const copy = cloneSelection(src, edges.filter((e) => ids.has(e.source) && ids.has(e.target)), new Set(nodes.map((n) => n.id)), new Set(edges.map((e) => e.id))); copy.nodes.forEach((n) => { n.position = { ...n.position, y: n.position.y + h }; }); setNodes((n) => [...n.map((x) => ({ ...x, selected: false })), ...copy.nodes]); setEdges((e) => [...e, ...copy.edges]); setSelection(null); notify(`${name} was added. It writes the same points as ${base} until you change them`, "warn"); };
  const intoSection = (ids, name) => { pushHist(); setNodes((ns) => ns.map((n) => { if (!ids.has(n.id)) return n; const { group, ...b } = n.data.block; return { ...n, data: { block: name ? { ...b, group: name } : b } }; })); };

  const paletteEntries = () => Object.entries(catalog.blocks).filter(([t]) => !libOnly(t, meta && meta.mode)).filter(([t]) => {
    if (!palette || !palette.from) return true;
    return nodeTypeOf(t) !== "panel" && !!portFor({ id: "", type: t, params: defaultParams(catalog, t) }, palette.from.dir, palette.from.type, () => true);
  }).filter(([t]) => !palette || !palette.wire || insertIntoWire({ id: "", type: t, params: { ...defaultParams(catalog, t), ...(((catalog.blocks[t].inputs[0] || {}).type || {}).param ? { [catalog.blocks[t].inputs[0].type.param]: palette.type } : {}) } }, palette.type, catalog)).filter(([t]) => !palette || !palette.replace || (t !== nodeById[palette.replace].data.block.type && nodeTypeOf(t) !== "panel"))
    .sort(([a], [b]) => { const l = palette && (palette.from || palette.wire) ? suggestionsFor(palette.from ? palette.from.type : palette.type, [a, b]) : []; return l.includes(a) && !l.includes(b) ? -1 : l.includes(b) && !l.includes(a) ? 1 : 0; }).sort(([a], [b]) => (palette && (palette.from || palette.wire) ? 0 : 1) * ((recent.includes(b) ? recent.length - recent.indexOf(b) : 0) - (recent.includes(a) ? recent.length - recent.indexOf(a) : 0)))
    .map(([type, d]) => ({ type, label: d.label, description: d.description, category: d.category, icon: <BlockIcon type={type} />, color: colorOf(type, d) }));
  const describe = (b) => { const d = catalog.blocks[b.type]; return d ? `${d.label} ${blockTitle(b, d, ctx, b.id).text}` : b.type; };
  const search = (q) => (findBlocks(nodes, q, describe).map((n) => { const b = n.data.block, d = catalog.blocks[b.type], t = d ? blockTitle(b, d, ctx, b.id).text : b.type;
    return { id: n.id, title: b.type === "constant" ? constantText(b) : t, detail: [d && d.label !== t ? d.label : "", b.params && (b.params.point || b.params.entity_id)].filter(Boolean).join(" · ") }; }));
  const nextIssue = () => { const l = errors.length ? errors : issues; if (!l.length) { clearSelection(); return; } issueAt.current = (issueAt.current + 1) % l.length; pickIssue(l[issueAt.current]); if (!l[issueAt.current].block && !l[issueAt.current].wire) clearSelection(); };
  const openMenu = (ev, kind, id) => {
    ev.preventDefault();
    const at = { x: ev.clientX, y: ev.clientY };
    const edit = !readOnly;
    let items;
    if (kind === "node") {
      if (String(id).startsWith("g|")) {
        const g = id.slice(2), f = groups.get(g) || { name: g }; pickRef.current(id);
        items = [{ head: f.name }, { label: "Open", onClick: () => goFolder(g), testid: "ctx-open" }, { label: "Rename…", onClick: () => { const t = window.prompt("Name of this section", f.name); if (t && t.trim() && !f.own) wb.saveOrg({ ...wb.org, sections: { ...wb.org.sections, [sheetId]: { ...(wb.org.sections[sheetId] || {}), [f.id]: t.trim() } } }); else if (t && t.trim()) regroup(g, t.trim()); }, disabled: role !== "editor" }, edit && { label: "Duplicate Section", onClick: () => duplicateSection(g), testid: "ctx-dup-section" }, 
          f.own && edit && { label: "Ungroup", onClick: () => regroup(g, null), testid: "ctx-ungroup" }];
        setPalette(null); setMenu({ at, items }); return;
      }
      const val = ev.target.closest && ev.target.closest("[data-const]");
      if (!nodeById[id]) return;
      const nid = val ? val.getAttribute("data-const") : id, b = nodeById[nid].data.block, many = selectedNodes.length > 1 && selectedNodes.some((n) => n.id === nid);
      if (!many) selectNode(nid);
      items = [{ head: many ? `${selectedNodes.length} blocks` : blockTitle(b, catalog.blocks[b.type] || { label: b.type }, ctx, nid).text },
        !many && { label: "Trace Signal", onClick: () => setTraceStart({ kind: "block", id: nid }), testid: "ctx-trace" },
        !many && (/_write$|^alarm$|^status_display$/.test(b.type) || b.assign) && { label: "Why Is It On or Off?", onClick: () => askWhy(nid), testid: "ctx-why" },
        !many && isT3 && (b.assign && !/^L:/.test(b.assign) || (b.params || {}).point) && { label: "Find All References", onClick: () => { setRefPoint(String(b.assign || b.params.point).toUpperCase()); showSide("references"); }, testid: "ctx-refs" },
        ...(!many && isT3 && pointOfBlock(b) ? [{ head: pointOfBlock(b) }, { label: "Go to Source", onClick: () => jumpTo(pointOfBlock(b), "source"), testid: "ctx-source" }, { label: "Go to Destination", onClick: () => jumpTo(pointOfBlock(b), "dest"), testid: "ctx-dest" }, { label: "Show Final Assignment", onClick: () => jumpTo(pointOfBlock(b), "final"), testid: "ctx-final" }, { label: "Show Safety Overrides", onClick: () => jumpTo(pointOfBlock(b), "safety"), testid: "ctx-safety" }] : []),
        !many && { label: "Trace Upstream", onClick: () => traceWay(nid, "up"), testid: "ctx-up" }, !many && { label: "Trace Downstream", onClick: () => traceWay(nid, "down"), testid: "ctx-down" },
        !many && { label: "Watch Value", onClick: () => { if (!watched.some((x) => x.id === nid)) wb.setWatch(sheetId, [...watched, { id: nid }]); showBottom("watch"); }, testid: "ctx-watch" },
        !many && { label: "Show in Project Tree", onClick: () => { wb.locate(nid); }, testid: "ctx-tree" },
        !many && edit && nodeTypeOf(b.type) !== "panel" && { label: "Replace Block…", onClick: () => setPalette({ at, replace: nid }), testid: "ctx-replace" },
        !many && edit && { label: "Rename…", onClick: () => { showSide("properties"); setTimeout(() => { const f = wrapper.current && wrapper.current.querySelector('[data-testid="insp-block-name"]'); if (f) { f.focus(); f.select(); } }, 60); } },
        ...(edit ? ["-", { label: "Duplicate", keys: "Ctrl+D", onClick: () => runSelected.current.duplicate(), testid: "ctx-duplicate" }, { label: "Copy", keys: "Ctrl+C", onClick: () => runSelected.current.copy() },
          ...(many && canGroup ? [{ label: "Make Section", keys: "Ctrl+G", onClick: () => runSelected.current.group(), testid: "ctx-group" }] : []), ...(canGroup && folderList.length ? [{ head: "Section" }, ...folderList.filter((f) => f.key !== groups.of(nid)).slice(0, 8).map((f) => ({ label: `Move to ${f.name}`, onClick: () => intoSection(many ? new Set(selectedNodes.map((n) => n.id)) : new Set([nid]), f.base) })), b.group && { label: "Remove From Section", onClick: () => intoSection(many ? new Set(selectedNodes.map((n) => n.id)) : new Set([nid]), null) }] : []), { label: "Save as Function Block…", onClick: () => setTimeout(() => runSelected.current.saveFunction(), 0), testid: "ctx-function" }, ...(many ? alignItems() : []), "-", { label: "Delete", keys: "Del", danger: true, onClick: () => runSelected.current.remove(), testid: "ctx-delete" }] : [])];
    } else if (kind === "edge") {
      setSelection({ kind: "edge", id }); setNodes((ns) => ns.map((n) => (n.selected ? { ...n, selected: false } : n))); setEdges((es) => es.map((x) => ({ ...x, selected: x.id === id })));
      const e = edges.find((x) => x.id === id);
      items = [{ head: "Wire" }, { label: "Go to Source", onClick: () => locateOnCanvas("block", e.source) }, { label: "Go to Destination", onClick: () => locateOnCanvas("block", e.target) },
        { label: "Highlight Path", onClick: () => setTraceStart({ kind: "block", id: e.source }), testid: "ctx-path" }, edit && { label: "Insert Block Here…", onClick: () => setPalette({ at, wire: e.id, type: typeAt(nodeById[e.source], e.sourceHandle) }), testid: "ctx-insert" },
        edit && { label: "Delete Wire", keys: "Del", danger: true, onClick: () => runSelected.current.remove(), testid: "ctx-delete" }];
    } else {
      items = [edit && { label: "Add Block…", keys: "/", onClick: () => openPalette(at), testid: "ctx-add" }, edit && { label: "Paste", keys: "Ctrl+V", disabled: !clipboard.current, onClick: pasteClipboard },
        { label: "Find on Sheet…", keys: "Ctrl+F", onClick: () => setFinding(true) }, { label: "Fit to Window", keys: "F", onClick: () => fitAll(300) }];
    }
    setPalette(null); setMenu({ at, items });
  };
  // the menu is built before the right-clicked block is selected: its commands use the selection of the latest render
  const runSelected = useRef({});
  runSelected.current = { exportNow, exporting, ready: internals.length > 0 && internals.length === shownNodes.length && internals.every((n) => n.measured && n.measured.width) && fitPending.current !== opened && packPending.current !== opened, saveFunction, locate: (id) => locateOnCanvas("block", id), copy: copySelected, group: makeFolder, remove: deleteSelection, duplicate: () => { if (copySelected()) pasteClipboard(); } };
  const alignItems = () => [{ head: "Align" }, ...[["left", "Left Edges"], ["right", "Right Edges"], ["top", "Top Edges"], ["column", "Space Evenly, Vertical"], ["row", "Space Evenly, Horizontal"]]
    .map(([how, label]) => ({ label, disabled: readOnly || selectedNodes.length < 2, title: selectedNodes.length < 2 ? "Select two or more blocks first" : "", testid: `align-${how}`, onClick: () => { const ids = new Set(selectedNodes.map((n) => n.id)); arrange((ns) => alignNodes(ns, ids, how)); } }))];
  const constantsHidden = nodes.filter((n) => n.data.block.type === "constant").length;
  const pickIssue = (i) => {
    if (i.wire) { clearSelection(); setEdges((e) => e.map((x) => (x.id === i.wire ? { ...x, selected: true } : x))); locateOnCanvas("wire", i.wire); }
    else if (i.block) locateOnCanvas("block", i.block);
  };

  const libOn = view.library && !readOnly && !imported && !panels.focus && main === "canvas", codeMain = main === "code" && isT3 && !!sheet, codeOn = panels.split && isT3 && !!sheet && !codeMain, sideOn = panels.right && !panels.focus, bottomOn = panels.bottom && !panels.focus;
  const bottomTabs = [...(mode === MODE.SIM ? [["simulation", "Simulation"]] : mode === MODE.LIVE ? [["monitor", "Monitoring"]] : []), ["problems", "Problems", issues.length], ["compiler", "Compiler"], ["watch", "Watch", watched.length], ["why", "Why"], ["refs", "Cross-references"], ["memory", "Memory"], ["history", "History"]], bottomTab = bottomTabs.some((t) => t[0] === panels.bottomTab) ? panels.bottomTab : bottomTabs[0][0];
  const widen = (key, min, max) => (e) => { e.preventDefault(); const x0 = e.clientX, v0 = panels[key], mv = (ev) => wb.setPanel(key, Math.max(min, Math.min(max, v0 - (ev.clientX - x0)))), up = () => { window.removeEventListener("pointermove", mv); window.removeEventListener("pointerup", up); }; window.addEventListener("pointermove", mv); window.addEventListener("pointerup", up); };
  const whySheet = sheet;
  const goMode = (m) => { setMode(m); if (m !== MODE.EDIT) showBottom(m === MODE.SIM ? "simulation" : "monitor"); };
  // one of five ways of working, always in sight
  const pill = dialog && dialog.kind === "send" ? ["review", "Deployment Review", "Nothing is written before you confirm"] : mode === MODE.SIM ? ["sim", "Simulation", "Simulated values, not from the field"] : mode === MODE.LIVE ? ["live", "Live · Read Only", "Values from the field. Nothing is written"] : readOnly || imported ? ["offline", "Offline · Read Only", imported ? "This sheet documents a controller program. Make Editable makes a copy to change" : "This sheet cannot be edited by you"] : ["edit", "Editing", "Changes stay in this sheet until it is sent to a controller"];

  const liveText = (p) => { const v = pointValue.get(p) || (mode === MODE.SIM && sim.state && sim.state.points && sim.state.points[p] !== undefined ? { v: sim.state.points[p], q: "good" } : null); return v ? (fmtPortValue(v) || {}).text : null; };
  const shortOf = (p) => shortText(wb.names[`${t3Instance}:${p}`]) || labelOf.get(p) || "";
  const codeView = (full) => <CodeView full={full} sheet={sheet} build={build} imported={imported} pin={selection && selection.pin} label={(p) => labelOf.get(p)} short={shortOf} valueOf={mode === MODE.EDIT ? null : liveText} sectionName={(n) => { const f = [...groups.list].reverse().find((x) => !x.own && x.line <= n); return f ? f.name : ""; }}
    selected={selectedNodes.length ? selectedNodes.map((n) => n.id) : selection && selection.kind === "node" ? [selection.id] : []} onClose={() => (full ? showFolders(foldersOn) || setMain("canvas") : wb.setPanel("split", false))} onPoint={(p) => { setRefPoint(p); showSide("references"); }}
    onPick={(ids) => { const seen = ids.filter((id) => nodeById[id]); if (!seen.length) { clearSelection(); return; } const pickOnly = () => { setNodes((ns) => ns.map((n) => (n.selected === seen.includes(n.id) ? n : { ...n, selected: seen.includes(n.id) }))); setSelection(seen.length === 1 ? { kind: "node", id: seen[0] } : null); }; if (full) { pickOnly(); return; }
      const first = seen.find((id) => groups.of(id)) || seen[0], g = foldersOn ? groups.of(first) : null; if (g !== openFn) goFolder(g, first); pickOnly(); if (g === openFn) rf.fitView({ nodes: seen.flatMap(shownAs), padding: 0.5, maxZoom: 1.1, duration: 300 }); }} />;

  return (
    <Ctx.Provider value={ctx}>
      <div className="app" ref={wrapper}>
        {!panels.focus && <ProgramHeader meta={meta} sheet={sheet} info={info} program={program} equipment={placed} controller={wb.data && wb.data.controllers.find((c) => c.instance === t3Instance)} match={match} imported={imported} build={build} dirty={dirty} latestRev={latestRev} kind={sheetKind}>
          <ControllerMatch match={match} onOpen={() => setDialog({ kind: "match" })} /></ProgramHeader>}
        <div className="toolbar">
          <div className="seg views" role="tablist" aria-label="View" data-testid="views">
            <button className="seg-b" onClick={() => { if (isT3) wb.open(placed.length ? { tab: "equipment", id: placed[0].id } : t3Slot ? { tab: "program", instance: t3Instance, slot: t3Slot } : { tab: "controller", instance: t3Instance, section: "OVR" }); else if (openFn) goFolder(null); else fitAll(300); }} title={placed.length ? `Equipment overview of ${placed[0].name}` : "Overview of the program and its slot"} data-testid="level-overview">Overview</button>
            <button className={`seg-b ${main === "canvas" && foldersOn ? "on" : ""}`} disabled={!hasFolders} onClick={() => (main === "canvas" && foldersOn && openFn ? goFolder(null) : showFolders(true))} title={hasFolders ? "The program as its functional sections" : "This sheet has no sections. Select blocks and press Ctrl+G to make one"} data-testid="level-sections">Sections</button>
            <button className={`seg-b ${main === "canvas" && !foldersOn ? "on" : ""}`} onClick={() => showFolders(false)} title="Full Wire Sheet: every block" data-testid="level-full">Logic</button>
            {isT3 && <button className={`seg-b ${main === "code" ? "on" : ""}`} onClick={() => { mark(); setMain(main === "code" ? "canvas" : "code"); fitPending.current = opened; }} title="Control Basic of the whole program, and the way it runs" data-testid="level-code">Code</button>}
            <button className={`seg-b sim ${mode === MODE.SIM ? "on" : ""}`} onClick={() => goMode(mode === MODE.SIM ? MODE.EDIT : MODE.SIM)} title="Values are calculated in this browser. Nothing reaches a controller" data-testid="mode-Simulation">Simulation</button>
            <button className={`seg-b live ${mode === MODE.LIVE ? "on" : ""}`} onClick={() => goMode(mode === MODE.LIVE ? MODE.EDIT : MODE.LIVE)} title="Values from the field. Read only" data-testid="mode-Live Monitoring">Monitor</button></div>
          <span className={`mode-pill ${pill[0]}`} title={pill[2]} data-testid="work-mode">{pill[1]}{mode !== MODE.EDIT && <button onClick={() => goMode(MODE.EDIT)} title={`Leave ${mode}`} aria-label={`Leave ${mode}`} data-testid="mode-Edit">×</button>}</span>
          <input ref={fileInput} type="file" accept="application/json,.json" hidden onChange={(e) => { const f = e.target.files[0]; e.target.value = ""; if (f) importSheet(f); }} data-testid="import-file" />
          {role === "editor" && !imported && <>
            <button className={`btn ${dirty ? "primary" : ""}`} disabled={!sheet || mode !== MODE.EDIT || sheetLocked} onClick={saveDraft} title="Ctrl+S" data-testid="save-draft">Save Draft</button>
            <button className="btn ico" disabled={mode !== MODE.EDIT || !hist.current.past.length} onClick={undo} title="Undo (Ctrl+Z)" aria-label="Undo" data-testid="undo">↶</button>
            <button className="btn ico" disabled={mode !== MODE.EDIT || !hist.current.future.length} onClick={redo} title="Redo (Ctrl+Shift+Z)" aria-label="Redo" data-testid="redo">↷</button></>}
          <Menu label="Sheet" testid="menu-sheet" items={[
            role === "editor" && { label: "New Sheet…", onClick: () => setDialog({ kind: "new" }), testid: "new-sheet" }, role === "editor" && { label: "New from Template…", onClick: () => setDialog({ kind: "template" }), testid: "new-from-template" },
            role === "editor" && { label: "Import…", onClick: () => fileInput.current.click(), testid: "import-sheet" }, { label: "Export", disabled: !sheet, onClick: exportSheet, testid: "export-sheet" }, { label: "Document…", disabled: !sheet, onClick: exportDocument, title: "Printable documentation of this sheet", testid: "export-doc" }, "-",
            role === "editor" && { label: "Save Revision…", disabled: !sheet || errors.length > 0 || sheetLocked, title: errors.length ? "Fix validation errors first" : "", onClick: () => setDialog({ kind: "commit" }), testid: "save-revision" }, { label: `Revisions${latestRev ? ` (r${latestRev})` : ""}…`, disabled: !info, onClick: () => setDialog({ kind: "revisions" }), testid: "revisions" }, { label: "Find Sheet or Slot…", onClick: () => setDialog({ kind: "find" }), testid: "find-sheet" },
            ...(role === "editor" && !isT3 ? ["-", { head: "Node-RED" }, { label: "Deploy to Test…", disabled: !latestRev || !targets.length || sheetLocked, onClick: () => setDialog({ kind: "deploy", rev: latestRev }), testid: "deploy" }, { label: "Rollback Test…", disabled: !lastDeploy || sheetLocked, onClick: () => setDialog({ kind: "rollback" }), testid: "rollback" }, { label: "Publish to Production", disabled: true, title: production.reason }] : []),
            ...(role === "editor" ? ["-", { label: "Delete Sheet…", danger: true, disabled: !sheet || sheetLocked || activeTargets.length > 0, title: activeTargets.length ? `Still active on ${activeTargets.join(", ")}. Use Remove from Controller, or Reconcile if another sheet owns the slot.` : "Delete this sheet and its revisions", onClick: () => setDialog({ kind: "delete" }), testid: "delete-sheet" }] : [])].filter(Boolean)} />
          <Menu label="View" testid="menu-view" items={[
            { head: "Points shown by" }, ...[["names", "Engineering Names"], ["addresses", "Point Addresses"], ["both", "Names and Addresses"]].map(([k, l]) => ({ label: l, checked: view.names === k, onClick: () => setView("names", k), testid: `names-${k}` })), "-",
            { label: "Compact Blocks", checked: view.compact, onClick: () => setView("compact", !view.compact), testid: "view-compact", title: "Off: detailed blocks with every input" },
            { label: "Highlight Connections", checked: view.highlight, onClick: () => setView("highlight", !view.highlight), testid: "view-highlight" },
            hasFolders && !foldersOn && { label: "Section Outlines", checked: view.outlines, onClick: () => setView("outlines", !view.outlines), testid: "view-outlines", title: "A frame and a name around the blocks of each section. Tidy Layout then keeps sections apart" },
            role === "editor" && { label: "Snap to Grid", checked: view.snap, onClick: () => setView("snap", !view.snap), testid: "view-snap" },
            { label: "Auto-routed Wires", checked: wireStyle !== "curved", onClick: () => setWireStyle(wireStyle === "curved" ? "routed" : "curved"), testid: "wire-style", title: "Orthogonal wires around the blocks, or curved wires" },
            hasLines && { label: "Only Used Terminals", checked: view.usedTerminals, onClick: () => setView("usedTerminals", !view.usedTerminals), testid: "view-terminals", title: "Controller faceplates of generated sheets show only the terminals the program uses" }, "-",
            { head: "Constants" }, ...[["inline", "On the Input"], ["small", "Small"], ["full", "Full Block"]].map(([k, l]) => ({ label: l, checked: view.constants === k, onClick: () => constantsAs(k), testid: `constants-${k}` })), "-",
            !readOnly && !imported && { label: "Block Library", keys: "[", checked: view.library, onClick: () => setView("library", !view.library), testid: "view-library" }, { label: "Side Panel", keys: "]", checked: panels.right, onClick: () => wb.setPanel("right", !panels.right), testid: "view-inspector" }, { label: "Bottom Panel", checked: panels.bottom, onClick: () => wb.setPanel("bottom", !panels.bottom), testid: "view-bottom" },
            isT3 && { label: "Control Basic", keys: "C", checked: panels.split, onClick: () => wb.setPanel("split", !panels.split), testid: "view-code" }, { label: "Map", checked: view.minimap, onClick: () => setView("minimap", !view.minimap), testid: "view-minimap" }, { label: "Focus Mode", keys: "\\", checked: panels.focus, onClick: () => wb.setPanel("focus", !panels.focus), testid: "view-focus" }].filter(Boolean)} />
          <Menu label="Go" testid="menu-go" items={[{ label: "Fit Program", keys: "F", onClick: () => { mark(); fitAll(300); }, testid: "fit-program" }, { label: "Fit Section", disabled: !hereSection, onClick: () => { mark(); if (foldersOn) fitAll(300); else goFolder(hereSection, null, true); }, testid: "fit-section" }, { label: "Fit Selection", disabled: !selectedNodes.length, onClick: () => { mark(); rf.fitView({ nodes: selectedNodes.map((n) => ({ id: n.id })), padding: 0.4, maxZoom: 1.4, duration: 300 }); }, testid: "fit-selection" }, { label: "Center Selected Block", disabled: !selectedId, onClick: () => locateOnCanvas("block", selectedId) }, "-", { label: "Find on Sheet…", keys: "Ctrl+F", onClick: () => setFinding(true) }, { label: "Show in Project Tree", onClick: () => wb.locate(selectedId) }, { label: "Why Is an Output On or Off?", onClick: () => { if (selectedId) setWhyOf(selectedId); showBottom("why"); }, testid: "go-why" }, { label: "Shortcuts…", keys: "?", onClick: () => setDialog({ kind: "shortcuts" }), testid: "shortcuts" }]} />
          {!readOnly && !imported && <button className="btn" disabled={!sheet} onClick={tidy} title="Arrange blocks left to right by signal flow (T). Undo with Ctrl+Z" data-testid="tidy-layout">Tidy</button>}
          <button className="btn" disabled={!sheet} onClick={() => setFinding(!finding)} title="Find a block on this sheet (Ctrl+F)" data-testid="find-block">Find</button>
          {isT3 && main === "canvas" && <button className={`btn ${panels.split ? "on" : ""}`} onClick={() => wb.setPanel("split", !panels.split)} title="Control Basic beside the sheet (C)" data-testid="toggle-code">Split Code</button>}
          {trace && <button className="btn trace-clear" onClick={() => setTraceStart(null)} title="Esc" data-testid="trace-clear">Clear Trace</button>}
          <span className="grow" />
          <button className={`vstate ${errors.length ? "bad" : issues.length ? "warn" : "ok"}`} onClick={() => (issues.length ? nextIssue() : showSide("checks"))} title={issues.length ? "Go to the next problem" : "The drawing has no errors. This does not say it is ready for a controller: see Checks"} data-testid="validation">{errors.length ? `${errors.length} error${errors.length > 1 ? "s" : ""} ›` : issues.length ? `${issues.length} warning${issues.length > 1 ? "s" : ""} ›` : "Drawing OK"}</button>
          {role === "editor" && isT3 && <>
            {imported && <button className="btn primary" onClick={() => setDialog({ kind: "editable" })} title="Make an editable copy of this generated sheet that can be sent to the controller" data-testid="make-editable">Make Editable…</button>}
            {!imported && <button className="btn" onClick={() => setDialog({ kind: "t3compile" })} data-testid="t3-compile">Compile</button>}
            <button className="btn" disabled={sheetLocked || !t3Instance} title="Program status on the controller: start, stop, remove, send" onClick={() => setDialog({ kind: "t3upload" })} data-testid="t3-upload">Controller…</button>
            {!imported && <button className="btn send" disabled={sheetLocked || mode !== MODE.EDIT || errors.length > 0} title={errors.length ? "Fix validation errors first" : match && match.kind === "inconsistent" ? "The readback of this slot is inconsistent. The review refuses it until Check Readback confirms that the code is lost" : "Preview first: the draft is compiled, the slot is read and the difference is shown"} onClick={() => setDialog({ kind: "send" })} data-testid="t3-send">Send to Controller…</button>}
          </>}
        </div>
        {rescue && rescue.id === sheetId && <div className="rescue" data-testid="rescue"><b>Unsaved work was found</b> from {fmtTime(rescue.at)}.{rescue.newer ? " The saved draft was changed after it, so putting it back would replace those changes when you save." : ""}<button className="btn sm" onClick={restoreWork} data-testid="rescue-restore">Put It Back</button><button className="btn sm" onClick={dropWork} data-testid="rescue-drop">Discard It</button></div>}
        <div className="main" style={{ gridTemplateColumns: `${libOn ? "200px " : ""}minmax(200px, 1fr)${codeOn ? ` ${panels.splitWidth}px` : ""}${sideOn ? ` ${panels.rightWidth}px` : ""}` }}>
          {libOn && <aside className="lib">
            <div className="pane-h">Block Library<button className="pane-x" onClick={() => setView("library", false)} title="Hide ( [ )" aria-label="Hide the block library" data-testid="hide-library">‹</button></div>
            <input className="lib-search" placeholder="Search blocks" value={libFilter} onChange={(e) => setLibFilter(e.target.value)} data-testid="lib-search" />
            {libTab === "blocks" && (() => {
              const q = libFilter.trim().toLowerCase();
              const item = ([t, d], tag = "") => { const only = libOnly(t, meta && meta.mode); return (
                <div key={t} className={`lib-item ${readOnly ? "dis" : ""} ${only ? "elsewhere" : ""}`} style={{ "--cat": colorOf(t, d) }} draggable={!readOnly} title={only ? `${only}. ${d.description}` : d.description}
                  onDragStart={(e) => { e.dataTransfer.setData("application/x-bas-block", t); e.dataTransfer.effectAllowed = "move"; }}
                  onDoubleClick={() => { const r = wrapper.current.querySelector(".canvas").getBoundingClientRect(); if (!readOnly) addBlock(t, rf.screenToFlowPosition({ x: r.left + r.width / 2, y: r.top + r.height / 3 })); }} data-testid={`${tag}lib-${t}`}>
                  <span className="lib-icon"><BlockIcon type={t} /></span><span className="lib-label">{d.label}</span>
                  {only && <span className="lib-only" data-testid={`lib-only-${t}`}>{only}</span>}
                  {q && <span className="lib-desc">{d.description}</span>}
                </div>); };
              // a block that cannot run on this kind of sheet is listed only on request or when searched for, and says why
              const usable = ([t]) => q || view.otherBlocks || !libOnly(t, meta && meta.mode);
              const last = recent.filter((t) => catalog.blocks[t] && !libOnly(t, meta && meta.mode));
              return <>
                {!q && last.length > 0 && <div className="lib-cat"><div className="lib-cat-h plain">Recent</div>{last.map((t) => item([t, catalog.blocks[t]], "recent-"))}</div>}
                {catalog.categories.map((cat) => {
                  const items = Object.entries(catalog.blocks).filter(([t, d]) => d.category === cat && usable([t]) && (!q || `${d.label} ${d.description} ${cat}`.toLowerCase().includes(q)));
                  if (!items.length) return null;
                  const shut = !q && closedCats.includes(cat);
                  return (
                    <div key={cat} className="lib-cat" style={{ "--cat": (CATEGORY_STYLE[cat] || {}).color }}>
                      <button className="lib-cat-h" aria-expanded={!shut} data-testid={`cat-${cat}`} onClick={() => setClosedCats((l) => writeList("closed_categories", l.includes(cat) ? l.filter((x) => x !== cat) : [...l, cat]))}>
                        <span className="lib-dot" />{cat}<span className="grow" /><span className="muted">{shut ? `${items.length} ▸` : "▾"}</span></button>
                      {!shut && items.map((x) => item(x))}
                    </div>);
                })}
                {(wb.org.library || []).filter((f) => !q || f.name.toLowerCase().includes(q)).length > 0 && <div className="lib-cat"><div className="lib-cat-h plain">My Function Blocks</div>{(wb.org.library || []).filter((f) => !q || f.name.toLowerCase().includes(q)).map((f) => <div key={f.id} className={`lib-item ${readOnly ? "dis" : ""}`} title={`${f.blocks.length} blocks. Double-click to insert a copy`} draggable={!readOnly} onDragStart={(e) => e.dataTransfer.setData("application/x-bas-function", f.id)} onDoubleClick={() => { const r = wrapper.current.querySelector(".canvas").getBoundingClientRect(); insertFunction(f, rf.screenToFlowPosition({ x: r.left + r.width / 3, y: r.top + r.height / 3 })); }} data-testid={`fn-lib-${f.id}`}><span className="lib-icon"><BlockIcon type="template" /></span><span className="lib-label">{f.name}</span></div>)}</div>}
                <label className="lib-other muted small"><input type="checkbox" checked={view.otherBlocks} onChange={(e) => setView("otherBlocks", e.target.checked)} data-testid="lib-other" /> Show blocks for other sheet types</label>
              </>;
            })()}
            {libTab === "blocks" && readOnly && <div className="muted small pad">{imported ? "This sheet documents a controller program. Use Make Editable to change a copy." : role === "editor" ? "Switch to Edit mode to change the sheet." : "View only. Editing requires editor permission."}</div>}
          </aside>}
          {codeMain && codeView(true)}
          <section style={codeMain ? { display: "none" } : undefined} className={`canvas ${far ? "far" : ""} ${view.compact ? "compact" : ""} ${linking}`} onPointerMove={(e) => { pointer.current = { x: e.clientX, y: e.clientY }; }} onPointerLeave={() => { pointer.current = null; }}
            onDoubleClick={(e) => { if (e.target.classList && e.target.classList.contains("react-flow__pane")) openPalette({ x: e.clientX, y: e.clientY }); }} onDragOver={(e) => { e.preventDefault(); e.dataTransfer.dropEffect = "move"; }} onDrop={onDrop}>
            {mode !== MODE.EDIT && <div className={`canvas-mode ${mode === MODE.SIM ? "sim" : "live"}`}>{mode === MODE.SIM ? "SIMULATION · values are simulated" : liveOk ? (liveSnap.controller ? `LIVE MONITORING · ${CONTROLLER_TEXT[liveSnap.controller] || liveSnap.controller}` : (liveSnap.runtime && liveSnap.runtime.host === "home-assistant" ? `LIVE MONITORING · running in Home Assistant · r${liveSnap.revision} · updated ${fmtAge(now - liveNow.received_at)} ago` : liveSnap.browser ? `LIVE MONITORING · calculated in this browser from Home Assistant states · timers started ${fmtAge(now - liveSnap.started_at)} ago` : `LIVE MONITORING · runtime rev ${liveSnap.revision} · updated ${fmtAge(now - liveNow.received_at)} ago`)) : "LIVE MONITORING · No live telemetry from the runtime"}</div>}
            {!libOn && !readOnly && !imported && !panels.focus && <button className="pane-tab left" onClick={() => setView("library", true)} title="Show the library ( [ )" data-testid="show-library">Library ›</button>}
            {!panels.right && !panels.focus && <button className="pane-tab right" onClick={() => wb.setPanel("right", true)} title="Inspector ( ] )" data-testid="show-inspector">‹ Inspector</button>}
            {sheet && !nodes.length && role === "editor" && <div className="fl-empty" data-testid="empty-sheet"><b>This sheet is empty</b><span>Drag a block here from the library, or start from a template.</span><button className="btn" onClick={() => { setDialog({ kind: "template" }); }}>Show Templates</button></div>}
            {finding && <FindBar search={search} onGo={(id) => locateOnCanvas("block", id)} onClose={() => setFinding(false)} />}
            <ReactFlow nodes={frames.length ? [...frames, ...shownNodes] : shownNodes} edges={shownEdges} onNodeDoubleClick={(_, n) => openNode(n.id)} onNodeMouseEnter={(_, n) => hover.set(n.id)} onNodeMouseLeave={() => hover.set(null, 80)} onEdgeMouseEnter={(_, e) => hover.set(e.id)} onEdgeMouseLeave={() => hover.set(null, 80)} nodeTypes={nodeTypes} edgeTypes={edgeTypes}
              onNodesChange={onNodesChange} onEdgesChange={onEdgesChange} onConnect={onConnect} onConnectStart={(_, x) => { const end = realEnd(x.nodeId, x.handleId), n = nodeById[end.node]; if (n && !readOnly) setLinking(`linking link-${x.handleType === "source" ? "in" : "out"} link-${typeAt(n, end.handle)}`); }} onConnectEnd={(ev, st) => { setLinking(""); onConnectEnd(ev, st); }}
              onNodeContextMenu={(ev, n) => openMenu(ev, "node", n.id)} onEdgeContextMenu={(ev, e) => openMenu(ev, "edge", e.id)} onPaneContextMenu={(ev) => openMenu(ev, "pane")}
              snapToGrid={view.snap} snapGrid={GRID} zoomOnDoubleClick={false} disableKeyboardA11y
              onNodeDragStart={() => { keepPlaces(); setMoving(true); dragStart.current = snapshotState(); }}
              onNodeDragStop={() => { setMoving(false); const was = dragStart.current; if (was && localPos) { hist.current.past.push({ ...was, view: true }); hist.current.future = []; hist.current.last = null; dragStart.current = null; } else if (was) { hist.current.past.push(was); hist.current.future = []; hist.current.last = null; dragStart.current = null; setDirty(true); setNodes((ns) => carryConstants(was.nodes, ns, edges, inline.hidden)); } }}
              onNodeClick={(ev, n) => { if (Date.now() - constClick.current < 500) return; const pk = pinClick.current; pinClick.current = null; if (!nodeById[n.id]) { pickRef.current(n.id); return; } setSelection({ kind: "node", id: n.id, ...(pk && pk.id === n.id && Date.now() - pk.at < 1000 ? { pin: pk.pin } : {}) }); }}
              onEdgeClick={(_, e) => setSelection({ kind: "edge", id: e.id })}
              onPaneClick={(ev) => { const path = ev.nativeEvent && ev.nativeEvent.composedPath ? ev.nativeEvent.composedPath() : []; if (path.some((el) => el.classList && (el.classList.contains("react-flow__node") || el.classList.contains("react-flow__edge")))) return; setSelection(null); }}
              nodesDraggable={!readOnly || localPos} nodesConnectable={!readOnly} elementsSelectable deleteKeyCode={null} multiSelectionKeyCode={["Meta", "Control", "Shift"]}
              minZoom={0.1} maxZoom={2.5} proOptions={{ hideAttribution: true }} fitView fitViewOptions={{ maxZoom: 1 }} onMoveEnd={(ev, vp) => { if (ev && foldersOn && main === "canvas") wb.setZoom(sheetId, openFn, vp); }} colorMode={wb.theme}>
              <Background id="fine" variant="lines" gap={20} lineWidth={1} color={wb.theme === "light" ? "#e6eaef" : "#171c23"} /><Background id="coarse" variant="lines" gap={100} lineWidth={1} color={wb.theme === "light" ? "#d8dee6" : "#1e252e"} />
              <Controls showInteractive={false} />
              {view.minimap && <MiniMap pannable zoomable nodeColor={(n) => (n.type === "frame" ? "transparent" : !n.data.block /* a closed folder */ ? "#c9a24a" : (issuesByBlock[n.id] || []).some((i) => i.severity === "error") ? "#e5484d" : issuesByBlock[n.id] ? "#e08a2e" : (CATEGORY_STYLE[(catalog.blocks[n.data.block.type] || {}).category] || {}).color || "#3b4a5e")} maskColor={wb.theme === "light" ? "rgba(200,208,218,.55)" : "rgba(10,14,20,.7)"} />}
            </ReactFlow>
          </section>
          {codeOn && <div className="side-w"><div className="wb-split v in" onPointerDown={widen("splitWidth", 260, 900)} title="Drag to resize" />{codeView(false)}</div>}
          {sideOn && <div className="side-w"><div className="wb-split v in" onPointerDown={widen("rightWidth", 260, 720)} title="Drag to resize" /><aside className="insp-pane">
            <div className="tabs2">{[["properties", "Properties"], ["references", "References"], ["live", "Live"], ["docs", "Docs"], ["checks", "Checks"]].map(([k, l]) => <button key={k} className={panels.rightTab === k ? "on" : ""} onClick={() => wb.setPanel("rightTab", k)} data-testid={`side-${k}`}>{l}{k === "checks" && checks && checks.list.some((c) => c.state === "bad") ? <i className="tr-dot bad" /> : null}</button>)}<button className="pane-x" onClick={() => wb.setPanel("right", false)} title="Hide ( ] )" aria-label="Hide the side panel" data-testid="hide-inspector">›</button></div>
            {panels.rightTab === "references" ? <References wb={wb} instance={t3Instance} slot={t3Slot} sheetId={sheetId} points={pointsHere} picked={refPoint || selPoint} onPoint={setRefPoint} onHere={(x) => { const b = (x.blocks && nodeById[x.blocks[0]]) || nodes.find((n) => n.data.block.seq && x.lines && n.data.block.seq[0] === x.lines[0]) || nodeById[blockWith(refPoint || selPoint)]; if (b) locateOnCanvas("block", b.id); }} />
              : panels.rightTab === "live" ? <LivePanel mode={mode} onPick={(id) => locateOnCanvas("block", id)} rows={pointsHere.map((p) => { const id = blockWith(p), v = pointValue.get(p) || (mode === MODE.SIM && sim.state && sim.state.points && sim.state.points[p] !== undefined ? { v: sim.state.points[p], q: "good" } : id && rawOf(id)), row = (livePoints || []).find((x) => `${x.category}${x.index}` === p); return { point: p, id, name: labelOf.get(p), value: v ? (fmtPortValue(v) || {}).text : "—", q: v && v.q, detail: mode === MODE.LIVE && row ? [row.auto_manual, row.freshness, row.last_reported ? fmtTime(typeof row.last_reported === "number" ? row.last_reported : Date.parse(row.last_reported)) : ""].filter(Boolean).join(" · ") : "" }; })} />
              : panels.rightTab === "docs" ? <Docs words={selNode ? [] : programWords()} meta={meta} block={selNode && selNode.data.block} def={selNode && catalog.blocks[selNode.data.block.type]} notes={selNode && selNode.data.block.note} readOnly={readOnly} onNotes={(t) => updateBlock(selNode.id, (b) => { if (t) b.note = t; else delete b.note; return b; }, `${selNode.id}#note`)} />
              : panels.rightTab === "checks" && checks ? <Checks checks={checks} build={build} imported={imported} sheet={sheet} program={program} onReadback={() => wb.open({ tab: "program", instance: t3Instance, slot: t3Slot })} />
              : <>
            {selNode ? (
              <>
              <InWords steps={steps} id={selNode.id} pin={selection.pin} s={stepCtx} />
              {selection.pin && PANEL_TYPES[selNode.data.block.type] && (
                <TerminalPanel key={`${selNode.id}:${selection.pin}`} ws={ws} c={ctx} node={selNode} pin={selection.pin} edges={edges} canEdit={role === "editor"} TrendChart={TrendChart}
                  onPinType={(t) => updateBlock(selNode.id, (b) => { b.params.pins = { ...(b.params.pins || {}), [selection.pin]: t }; return b; })}
                  onReloadTable={() => setTableTick((x) => x + 1)} />
              )}
              <BlockInspector node={selNode}
                onParam={(k, v) => updateBlock(selNode.id, (b) => { b.params[k] = v; return b; }, `${selNode.id}.${k}`)}
                onLabel={(v) => updateBlock(selNode.id, (b) => { b.label = v; return b; }, `${selNode.id}#label`)}
                onDelete={deleteSelection} />
              <TraceControls node={selNode} pin={selection.pin && PANEL_TYPES[selNode.data.block.type] ? selection.pin : null} />
              {trendEntity && <div className="insp"><TrendChart key={trendEntity} ws={ws} entityId={trendEntity} title={selNode.data.block.label || trendEntity} /></div>}
              </>
            ) : selection && selection.kind === "fn" && groups.get(selection.id) ? (
              <FolderInspector key={selection.id} f={groups.get(selection.id)} label={(p) => labelOf.get(p)} value={(p) => (mode === MODE.EDIT ? null : fmtPortValue(pointValue.get(p)))} edit={!readOnly} names={folderList.map((f) => f.name)} onOpen={() => goFolder(selection.id)} onRename={(t) => regroup(selection.id, t)} onUngroup={() => regroup(selection.id, null)} />
            ) : selEdge ? (
              <WireInspector edge={selEdge} onDelete={deleteSelection} />
            ) : meta ? (
              <div className="insp">
                <h3>Sheet</h3>
                <div className="kv"><span>Sheet ID</span><b className="mono">{meta.id}</b></div>
                <label className="field"><span>Name</span><input value={meta.name} disabled={readOnly} onChange={(e) => { pushHist("meta.name"); setMeta({ ...meta, name: e.target.value }); }} /></label>
                <label className="field"><span>Description</span><textarea rows={4} value={meta.description || ""} disabled={readOnly} onChange={(e) => { pushHist("meta.description"); setMeta({ ...meta, description: e.target.value }); }} /></label>
                <div className="kv"><span>Mode</span><b>{sheet && sheet.mode === "t3000" ? "T3000 Program" : "Monitoring Only"}</b></div>
                {meta.mode === "t3000" && <T3Fields value={meta.t3000} disabled={readOnly} onChange={(t) => { pushHist("meta.t3000"); setMeta({ ...meta, t3000: t }); }} />}
                <div className="kv"><span>Draft Saved</span><b>{info ? `${fmtTime(Date.parse(info.draft_updated_at))} by ${info.draft_updated_by}` : "—"}</b></div>
                <div className="kv"><span>Latest Revision</span><b>{latestRev ? `r${latestRev}` : "None"}</b></div>
                {info && <SheetRuntime ws={ws} sheetId={sheetId} info={info} role={role} latestRev={latestRev} mode={meta.mode} onChanged={async () => setInfo(await ws({ type: "bas_wiresheet/get", sheet_id: sheetId }))} />}
                {role === "editor" && info && <SheetAccess ws={ws} sheetId={sheetId} info={info} onSaved={async () => setInfo(await ws({ type: "bas_wiresheet/get", sheet_id: sheetId }))} />}
                {(meta.equipment || []).map((e) => <div key={e.tag} className="kv"><span>{e.tag}</span><b><span className="badge comm">Commissioning Pending</span> since {e.since}</b></div>)}
                <div className="pane-h sub">Validation</div>
                {issues.length ? <IssueList issues={issues} onPick={pickIssue} /> : <div className="ok-txt">No issues. The sheet can be simulated and saved as a revision.</div>}
              </div>
            ) : <div className="muted pad">No sheet loaded.</div>}
            </>}
          </aside></div>}
        </div>
        {sheet && bottomOn ? <div className="bottom" style={{ height: panels.bottomHeight }}><div className="wb-split h" onPointerDown={(e) => { e.preventDefault(); const y0 = e.clientY, v0 = panels.bottomHeight, mv = (ev) => wb.setPanel("bottomHeight", Math.max(110, Math.min(window.innerHeight * 0.65, v0 - (ev.clientY - y0)))), up = () => { window.removeEventListener("pointermove", mv); window.removeEventListener("pointerup", up); }; window.addEventListener("pointermove", mv); window.addEventListener("pointerup", up); }} title="Drag to resize" />
          <div className="tabs2">{bottomTabs.map(([k, l, n]) => <button key={k} className={bottomTab === k ? "on" : ""} onClick={() => wb.setPanel("bottomTab", k)} data-testid={`bottom-${k}`}>{l}{n ? ` (${n})` : ""}</button>)}<span className="grow" /><button className="pane-x" onClick={() => wb.setPanel("bottom", false)} title="Hide the bottom panel" aria-label="Hide the bottom panel" data-testid="hide-bottom">⌄</button></div>
          <div className="bottom-b" data-testid={`panel-${bottomTab}`}>
            {bottomTab === "simulation" && <><SimPanel sim={sim} sheet={sheet} label={labelOf.get} name={(id) => (nodeById[id] ? watchName(nodeById[id].data.block) : id)} onPick={(id) => locateOnCanvas("block", id)} />{sim.state && !sim.state.error && <><SimTimeline state={sim.state} ids={(watched.length ? watched.map((x) => x.id) : outputsHere.map((o) => o.id.split("|")[0])).filter((id) => sim.state.lines[id])} name={(id) => (nodeById[id] ? watchName(nodeById[id].data.block) : id)} onPick={(id) => locateOnCanvas("block", id)} />{isT3 && <SimTests key={sheetId} RT={RT} sheet={sheet} sheetId={sheetId} state={sim.state} choices={watchable} name={(id) => (nodeById[id] ? watchName(nodeById[id].data.block) : id)} />}</>}<SimLimits /></>}
            {bottomTab === "monitor" && <>{isT3 && <div className="muted small" data-testid="t3-live-note">Point values come from the controller through Home Assistant (points without an entity are read straight from the controller every 5 s) and logic between blocks is recalculated from them. Timers, latches, PI and local variables are read from the running controller program every 10 s (read only) when it matches this sheet; otherwise they show No Telemetry.</div>}
              {!liveOk && <div className="notel pad">No Telemetry: no result from the Node-RED runtime for this sheet{liveNow ? ` (last ${fmtAge(now - liveNow.received_at)} ago)` : ""}. Deploy a revision to the test runtime to monitor.</div>}<PointsTable sheet={sheet} snapshot={snapshot} equipment={equipment} /></>}
            {bottomTab === "problems" && (issues.length ? <IssueList issues={issues} onPick={pickIssue} /> : <div className="ok-txt">No problems in the drawing. Checks, on the right, shows everything else that has to be true before it can be sent.</div>)}
            {bottomTab === "compiler" && <Compiler short={shortOf} build={build} imported={imported} busy={building} onRun={compileNow} sheet={sheet} onLine={() => { wb.setPanel("split", true); }} />}
            {bottomTab === "watch" && <Watch mode={mode} rows={watched.map((x) => { const o = rawOf(x.id), b = nodeById[x.id].data.block; return { id: x.id, text: watchName(b), value: o ? (fmtPortValue(o) || {}).text : "", raw: o && o.q === "good" ? o.v : null, state: stateOf(x.id), expect: x.expect }; })} choices={watchable} log={watchLog.current} onPick={(id) => locateOnCanvas("block", id)} onAdd={(id) => !watched.some((x) => x.id === id) && wb.setWatch(sheetId, [...watched, { id }])} onRemove={(id) => wb.setWatch(sheetId, watched.filter((x) => x.id !== id))} onExpect={(id, v) => wb.setWatch(sheetId, watched.map((x) => (x.id === id ? { ...x, expect: v } : x)))} />}
            {bottomTab === "why" && <WhyPanel mode={mode} env={{ sheet: whySheet, snapshot, title: (b, port) => (PANEL_TYPES[b.type] ? `${port}${labelOf.get(port) ? ` ${labelOf.get(port)}` : ""}` : `${b.type === "compare" ? valueName(b.id) : titleOf(b)}${b.seq && b.assign ? ` (line ${b.seq[0]})` : ""}`), text: (o) => (fmtPortValue(o) || { text: "—" }).text, catalog }} target={whyOf && nodeById[whyOf.split("|")[0]] ? whyOf : null} outputs={outputsHere.some((o) => o.id === whyOf) || !whyOf || !nodeById[whyOf.split("|")[0]] ? outputsHere : [{ id: whyOf, text: titleOf(nodeById[whyOf.split("|")[0]].data.block) }, ...outputsHere]} onTarget={setWhyOf} onPick={(id) => locateOnCanvas("block", id)} />}
            {bottomTab === "refs" && <CrossRefs wb={wb} instance={t3Instance} slot={t3Slot} points={pointsHere} onPoint={(p) => { setRefPoint(p); showSide("references"); }} />}
            {bottomTab === "memory" && (isT3 ? <Memory size={(build && build.size) || {}} bytes={((meta.t3000 || {}).origin || {}).bytes} imported={imported} /> : <div className="muted">Monitoring sheets use no controller memory.</div>)}
            {bottomTab === "history" && <SheetEvents info={info} />}</div></div>
          : !panels.focus && sheet && <button className="bottom-tab" onClick={() => wb.setPanel("bottom", true)} data-testid="show-bottom">{mode === MODE.EDIT ? "Problems, compiler, watch, memory" : "Values, watch, why"} ⌃</button>}
        {toast && <div className={`toast ${toast.kind}`}>{toast.msg}</div>}
        {menu && <ContextMenu at={menu.at} items={menu.items} onClose={() => setMenu(null)} />}
        {palette && <Palette at={palette.at} title={palette.replace ? "Replace with…" : palette.wire ? "Insert into this wire…" : palette.from ? "Add and connect…" : "Add a block…"} entries={paletteEntries()} onClose={() => setPalette(null)}
          onPick={(t) => { const p = rf.screenToFlowPosition(palette.at); if (palette.replace) replaceBlock(palette.replace, t); else if (palette.wire) putInWire(palette.wire, t, { x: Math.round(p.x / 10) * 10, y: Math.round(p.y / 10) * 10 }); else addBlock(t, view.snap ? { x: Math.round(p.x / 10) * 10, y: Math.round(p.y / 10) * 10 } : p, palette.from); setPalette(null); }} />}
        {dialog && dialog.kind === "shortcuts" && <Modal title="Shortcuts" onClose={() => setDialog(null)}><table className="simtab" data-testid="shortcut-list"><tbody>{SHORTCUTS.map(([what, how]) => <tr key={what}><td>{what}</td><td><b>{how}</b></td></tr>)}</tbody></table></Modal>}
        {dialog && dialog.kind === "template" && <TemplateDialog initial={dialog.id} ws={ws} hass={hass} Modal={Modal} onClose={() => setDialog(null)} onCreate={async (req) => {
          const wanted = req.template ? req.ids : req.sheets.map((s) => s.id);
          const taken = wanted.filter((i) => sheets.some((x) => x.id === i));
          if (taken.length) throw new Error(`A sheet with id ${taken[0]} already exists: choose another name`);
          let created = wanted, invalid = false;
          if (req.template) { // one server operation: every program sheet of the template, or none
            created = (await ws({ type: "bas_wiresheet/create_from_template", template_id: req.template, sheet_id: req.id, name: req.name, values: req.values })).created;
          } else {
            const r = await ws({ type: "bas_wiresheet/save_draft", sheet: req.sheets[0], create: true }); invalid = r && r.valid === false;
          }
          setDialog(null); await openOther(created[0]);
          notify(`Created ${created.join(" and ")}${invalid ? " with validation issues" : ""}`, invalid ? "warn" : "ok");
        }} />}
        {dialog && dialog.kind === "new" && <NewDialog taken={sheets} onClose={() => setDialog(null)} onCreate={async (id, name, t3) => { if (await newSheet(id, name, t3)) setDialog(null); }} />}
        {dialog && dialog.kind === "commit" && <CommitDialog onClose={() => setDialog(null)} onCommit={async (n) => { try { await commit(n); setDialog(null); } catch (e) { notify(e.message, "bad"); } }} />}
        {dialog && dialog.kind === "revisions" && info && (
          <RevisionsDialog onCompare={() => setDialog({ kind: "compare" })} info={info} role={role} onClose={() => setDialog(null)}
            onView={async (rev) => { const d = await ws({ type: "bas_wiresheet/get", sheet_id: sheetId, revision: rev }); await loadSheet(sheetId, d.revision_sheet); setMode(MODE.EDIT); setDialog(null); notify(`Viewing revision ${rev} (not saved as draft)`, "warn"); setDirty(true); }}
            onRestore={async (rev) => { try { await ws({ type: "bas_wiresheet/restore", sheet_id: sheetId, revision: rev, expected_version: draftVersion }); } catch (e) { if (conflictPrompt(e)) return; throw e; } await loadSheet(sheetId); setDialog(null); notify(`Revision ${rev} restored as draft`); }}
            onDeploy={(rev) => setDialog({ kind: "deploy", rev })} />
        )}
        {dialog && dialog.kind === "send" && <SendDialog short={shortOf} ws={ws} sheet={sheet} draftVersion={draftVersion} onClose={() => setDialog(null)}
          onDone={async (r) => { if (r.draft_updated !== false) setDirty(false); else notify("Sent. The draft was changed elsewhere meanwhile: it keeps that change; the sent content is saved as a revision", "warn");
            await refreshList(); setInfo(await ws({ type: "bas_wiresheet/get", sheet_id: sheetId })); }} />}
        {dialog && dialog.kind === "t3upload" && <T3UploadDialog ws={ws} sheetId={sheetId} instance={t3Instance} slot={meta.t3000.program_slot} imported={imported}
          conflict={slotConflict} onReconcile={() => setDialog({ kind: "reconcile", instance: t3Instance, slot: meta.t3000.program_slot })}
          canSend={!imported && !sheetLocked && errors.length === 0} onSend={() => setDialog({ kind: "send" })} onClose={() => setDialog(null)} onChanged={async () => setInfo(await ws({ type: "bas_wiresheet/get", sheet_id: sheetId }))} />}
        {dialog && dialog.kind === "expose" && nodeById[dialog.id] && <ExposeDialog ws={ws} Modal={Modal} sheet={sheet} block={nodeById[dialog.id].data.block}
          def={catalog.blocks[nodeById[dialog.id].data.block.type]} dirty={dirty} onClose={() => setDialog(null)}
          onSend={() => setDialog({ kind: "send" })}
          onApply={(ex) => updateBlock(dialog.id, (b) => { if (Object.keys(ex).length) b.expose = ex; else delete b.expose; return b; })} />}
        {dialog && dialog.kind === "compare" && info && <CompareDialog ws={ws} Modal={Modal} sheetId={sheetId} revisions={info.revisions}
          onClose={() => setDialog(null)} onLocate={locateOnCanvas} />}
        {dialog && dialog.kind === "match" && <MatchDialog Modal={Modal} ws={ws} match={match} meta={meta} imported={imported} editor={role === "editor"} dirty={dirty} onClose={() => setDialog(null)}
          canSend={!sheetLocked && mode === MODE.EDIT && errors.length === 0} onSend={() => setDialog({ kind: "send" })}
          onImported={async (id) => { setDialog(null); wb.stash.delete(id); if (id === sheetId) { await refreshList(); await loadSheet(id); } else await openOther(id); notify(`Opened ${id}: the program as it is on the controller now`); }} />}
        {dialog && dialog.kind === "find" && <FindSheetDialog ws={ws} Modal={Modal} onClose={() => setDialog(null)}
          onOpen={(id) => { setDialog(null); wb.open({ tab: "sheet", id }); }}
          onReconcile={(tgt) => { const [, i, p] = tgt.split(":"); setDialog({ kind: "reconcile", instance: Number(i), slot: Number(p) }); }} />}
        {dialog && dialog.kind === "reconcile" && <ReconcileDialog ws={ws} Modal={Modal} instance={dialog.instance} slot={dialog.slot} onClose={() => setDialog(null)}
          onDone={async () => { await refreshList(); if (sheetId) setInfo(await ws({ type: "bas_wiresheet/get", sheet_id: sheetId })); }} />}
        {dialog && dialog.kind === "conflict" && <DraftConflictDialog Modal={Modal} message={dialog.message} onClose={() => setDialog(null)}
          onReload={async () => { setDialog(null); await loadSheet(sheetId); notify("Reloaded the saved draft"); }} onSaveCopy={saveAsCopy} />}
        {dialog && dialog.kind === "delete" && <DeleteDialog ws={ws} sheet={sheet} onClose={() => setDialog(null)} onDone={async () => { setDialog(null); setDirty(false); wb.removed(sheetId); await refreshList(); }} />}
        {dialog && dialog.kind === "editable" && <EditableDialog ws={ws} sheet={sheet} onClose={() => setDialog(null)}
          onPick={(bid) => { setDialog(null); locateOnCanvas("block", bid); }}
          onOpen={async (id) => { setDialog(null); await openOther(id); setMode(MODE.EDIT); notify(`Opened ${id}: editable copy`); }} />}
        {dialog && dialog.kind === "t3compile" && <T3CompileDialog short={shortOf} ws={ws} sheet={sheet} onClose={() => setDialog(null)} />}
        {dialog && dialog.kind === "deploy" && <DeployDialog ws={ws} sheetId={sheetId} rev={dialog.rev} onClose={() => setDialog(null)} onDone={async (r) => { setDialog(null); setInfo(await ws({ type: "bas_wiresheet/get", sheet_id: sheetId })); notify(r.status === "deployed" ? `Revision ${r.rev} deployed to test Node-RED and verified` : `Revision ${r.rev}: ${r.status === "not_applied" ? "nothing was changed" : r.status === "uncertain" ? "NOT verified, check Node-RED" : "verification failed"}${r.detail ? `: ${r.detail}` : ""}`, r.status === "deployed" ? "ok" : "bad"); }} />}
        {dialog && dialog.kind === "rollback" && (
          <Modal title="Rollback Test Deployment" onClose={() => setDialog(null)} actions={<button className="btn danger" onClick={async () => {
            try { const r = await ws({ type: "bas_wiresheet/rollback", sheet_id: sheetId, confirm: "ROLLBACK" }); setDialog(null); setInfo(await ws({ type: "bas_wiresheet/get", sheet_id: sheetId })); if (!r.verified) notify(`Rollback NOT verified (${r.status}): ${r.detail || "check Node-RED"}`, "bad"); else notify(r.removed ? "Rolled back: generated tab removed from test Node-RED" : `Rolled back to revision ${r.restored_rev}`); }
            catch (e) { notify(e.message, "bad"); }
          }}>Roll Back</button>}>
            <p>Restores the backup taken before the last deployment of this sheet to the test Node-RED instance (r{lastDeploy && lastDeploy.rev}). If no tab existed before, the generated tab is removed. Other Node-RED tabs are never touched.</p>
          </Modal>
        )}
      </div>
    </Ctx.Provider>
  );
});

/** Block settings, folded in the Flow view for blocks whose sentence already says everything. */
/** Inspector of a function: its name, what goes in and what comes out. */
function FolderInspector({ f, label, value, edit, names, onOpen, onRename, onUngroup }) {
  const [name, setName] = useState(f.name), t = name.trim(), taken = t !== f.name && names.includes(t), own = f.own && edit;
  const done = () => { if (t && !taken && t !== f.name) onRename(t); else setName(f.name); };
  return (
    <div className="insp" data-testid="fn-inspector">
      <h3>{own ? "Folder" : f.name}</h3>
      {f.text && <div className="muted small">{f.text}{f.line ? ` · line ${f.line}` : ""}</div>}
      {own && <label className="field"><span>Name</span><input value={name} onChange={(e) => setName(e.target.value)} onBlur={done} onKeyDown={(e) => { if (e.key === "Enter") done(); }} data-testid="fn-name" /></label>}
      {taken && <div className="errtxt">Another folder has this name.</div>}
      <div className="row"><button className="btn sm primary" onClick={onOpen} data-testid="fn-open">Open</button>{own && <button className="btn sm" onClick={onUngroup} title="Put its blocks back on the sheet. Blocks and wires stay the same." data-testid="fn-ungroup">Ungroup</button>}</div>
      <div className="kv"><span>Blocks</span><b>{f.count}</b></div>
      {[["Reads", f.reads], ["Sets", f.sets]].map(([h, l]) => <React.Fragment key={h}><div className="pane-h sub">{h}</div>{l.length ? l.map((p) => { const v = value(p); return <div key={p} className="kv"><span>{label(p) || p}</span><b className="mono">{v ? v.text : label(p) ? p : ""}</b></div>; }) : <div className="muted small">No controller points</div>}</React.Fragment>)}
    </div>);
}

function T3Fields({ value, onChange, disabled }) {
  const v = value || {};
  const set = (k, x) => onChange({ ...v, [k]: x });
  return (
    <>
      <label className="field"><span>Controller (BACnet Instance)</span><input type="number" value={v.device_instance ?? ""} disabled={disabled} onChange={(e) => set("device_instance", e.target.value === "" ? null : Number(e.target.value))} data-testid="t3-device" /></label>
      <label className="field"><span>Program (1-16)</span><input type="number" min={1} max={16} value={v.program_slot ?? ""} disabled={disabled} onChange={(e) => set("program_slot", e.target.value === "" ? null : Number(e.target.value))} data-testid="t3-slot" /></label>
      <label className="field"><span>Work Variables</span><input value={(v.work_vars || []).join(", ")} disabled={disabled} placeholder="VAR125-128" onChange={(e) => set("work_vars", e.target.value.split(",").map((x) => x.trim().toUpperCase()).filter(Boolean))} data-testid="t3-work" /><small>Sandbox variables the program may use for timers and intermediate results.</small></label>
    </>
  );
}

function NewDialog({ onClose, onCreate, taken = [] }) {
  const [name, setName] = useState("");
  const [kind, setKind] = useState("monitoring");
  const [t3, setT3] = useState({ device_instance: null, program_slot: 16, work_vars: ["VAR125-128"] });
  const id = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 64);
  const clash = taken.find((s) => s.id === id || String(s.name).toLowerCase() === name.trim().toLowerCase());
  const ready = id && !clash && (kind === "monitoring" || (t3.device_instance !== null && t3.program_slot));
  return (
    <Modal title="New Sheet" onClose={onClose} actions={<button className="btn primary" disabled={!ready} onClick={() => onCreate(id, name, kind === "t3000" ? t3 : null)} data-testid="create-sheet">Create</button>}>
      <label className="field"><span>Name</span><input autoFocus value={name} onChange={(e) => setName(e.target.value)} data-testid="new-name" /></label>
      <label className="field"><span>Type</span><select value={kind} onChange={(e) => setKind(e.target.value)} data-testid="new-kind"><option value="monitoring">Monitoring (Home Assistant)</option><option value="t3000">T3000 Controller Program</option></select></label>
      {kind === "t3000" && <T3Fields value={t3} onChange={setT3} />}
      <div className="kv"><span>Sheet ID</span><b className="mono">{id || "—"}</b></div>{clash && <div className="warn-txt" data-testid="new-clash">There is already a sheet with this name. Choose another one.</div>}
    </Modal>
  );
}
function CommitDialog({ onClose, onCommit }) {
  const [note, setNote] = useState("");
  return (
    <Modal title="Save Revision" onClose={onClose} actions={<button className="btn primary" onClick={() => onCommit(note)} data-testid="commit">Save Revision</button>}>
      <p>Saves the current draft as a new immutable revision. Only valid sheets can be saved as revisions.</p>
      <label className="field"><span>Change Note</span><input autoFocus value={note} onChange={(e) => setNote(e.target.value)} /></label>
    </Modal>
  );
}
function RevisionsDialog({ info, role, onClose, onView, onRestore, onDeploy, onCompare }) {
  return (
    <Modal title="Revisions" onClose={onClose}>
      {info.revisions.length > 1 && <button className="btn sm" onClick={onCompare} data-testid="compare-revisions">Compare Revisions…</button>}
      <table className="simtab">
        <thead><tr><th>Revision</th><th>Saved</th><th>By</th><th>Note</th><th></th></tr></thead>
        <tbody>
          {[...info.revisions].reverse().map((r) => (
            <tr key={r.rev}>
              <td className="mono">r{r.rev}</td><td>{fmtTime(Date.parse(r.saved_at))}</td><td>{r.saved_by}</td><td>{r.note}</td>
              <td>
                <button className="btn sm" onClick={() => onView(r.rev)}>View</button>
                {role === "editor" && <button className="btn sm" onClick={() => onRestore(r.rev)}>Restore as Draft</button>}
                {role === "editor" && <button className="btn sm" onClick={() => onDeploy(r.rev)}>Deploy to Test</button>}
              </td>
            </tr>
          ))}
          {!info.revisions.length && <tr><td colSpan={5} className="muted">No revisions yet.</td></tr>}
        </tbody>
      </table>
      <div className="pane-h sub">Deployment History</div>
      <table className="simtab">
        <thead><tr><th>When</th><th>Target</th><th>Action</th><th>Revision</th><th>Status</th><th>By</th></tr></thead>
        <tbody>{[...info.deployments].reverse().map((d, k) => <tr key={k}><td>{fmtTime(Date.parse(d.deployed_at))}</td><td>{d.target}</td><td>{d.kind}</td><td>{d.rev != null ? `r${d.rev}` : "—"}</td><td>{d.status}</td><td>{d.by}</td></tr>)}</tbody>
      </table>
    </Modal>
  );
}
function T3CompileDialog({ short = () => "", ws, sheet, onClose }) {
  const [r, setR] = useState(null);
  const [err, setErr] = useState(null);
  useEffect(() => { ws({ type: "bas_wiresheet/t3_compile", sheet }).then(setR).catch((e) => setErr(e.message)); }, []); // eslint-disable-line
  const problems = r ? r.issues.filter((i) => i.severity === "error") : [];
  return (
    <Modal title="Compile for T3000 controller" onClose={onClose}>
      {err && <div className="errtxt">{err}</div>}
      {!r && !err && <div className="muted">Compiling…</div>}
      {problems.map((i, k) => <div className="errtxt" key={k}>{i.block ? `${i.block}: ` : ""}{i.message}</div>)}
      {r && r.sha256 && (
        <div data-testid="t3-result">
          <div className="kv"><span>Controller</span><b>{sheet.t3000.device_instance} · Program {sheet.t3000.program_slot}</b></div>
          <div className="kv"><span>Size</span><b>{r.length} of 2000 bytes</b></div>
          <div className="kv"><span>Writes</span><b className="mono">{listed(r.writes, short)}</b></div>
          <div className="kv"><span>Work Variables</span><b className="mono">{r.work_vars.join(", ") || "None"}</b></div>
          <div className="kv"><span>SHA-256</span><b className="mono small">{r.sha256}</b></div>
          <pre className="mono small" data-testid="t3-listing">{r.listing}</pre>
          <p className="muted small">Compiled with T3000's own compiler and verified by round trip. Nothing has been sent to a controller.</p>
        </div>
      )}
    </Modal>
  );
}

function DeleteDialog({ ws, sheet, onClose, onDone }) {
  const [err, setErr] = useState(null);
  return (
    <Modal title={`Delete ${sheet.name}`} onClose={onClose} actions={<button className="btn danger" data-testid="confirm-delete" onClick={async () => { try { await ws({ type: "bas_wiresheet/delete_sheet", sheet_id: sheet.id, confirm: sheet.id }); onDone(); } catch (e) { setErr(e.message); } }}>Delete</button>}>
      <p>This permanently deletes the sheet and all its revisions. A sheet that is still deployed or loaded on a controller cannot be deleted.</p>
      {err && <div className="errtxt">{err}</div>}
    </Modal>
  );
}

function SheetAccess({ ws, sheetId, info, onSaved }) {
  const [data, setData] = useState(null);
  const [sel, setSel] = useState([]);
  const [err, setErr] = useState(null);
  const [msg, setMsg] = useState(null);
  useEffect(() => {
    let stop = false;
    ws({ type: "bas_wiresheet/sheet_access", sheet_id: sheetId }).then((r) => { if (!stop) { setData(r); setSel(r.editors); } }).catch((e) => !stop && setErr(e.message));
    return () => { stop = true; };
  }, [sheetId]); // eslint-disable-line
  if (!data) return err ? <div className="errtxt">{err}</div> : null;
  const can = info.can_edit !== false;
  const toggle = (id) => setSel((x) => (x.includes(id) ? x.filter((y) => y !== id) : [...x, id]));
  const save = async () => {
    setErr(null); setMsg(null);
    try { const r = await ws({ type: "bas_wiresheet/sheet_access", sheet_id: sheetId, editors: sel }); setData({ ...data, editors: r.editors }); setMsg("Access saved"); await onSaved(); }
    catch (e) { setErr(e.message); }
  };
  const changed = JSON.stringify([...sel].sort()) !== JSON.stringify([...data.editors].sort());
  return (
    <div data-testid="sheet-access">
      <div className="pane-h sub">Who Can Edit</div>
      {!can && <div className="errtxt" data-testid="sheet-locked">This sheet is restricted: you can view, simulate and monitor it, but not change it.</div>}
      <div className="muted small">{data.editors.length ? "Only the selected users (and administrators) can change, load or deploy this sheet." : "Every editor can change this sheet. Select users to restrict it."}</div>
      {data.users.map((u) => (
        <label key={u.id} className="field" style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
          <input type="checkbox" disabled={!can} checked={sel.includes(u.id)} onChange={() => toggle(u.id)} data-testid={`access-${u.name}`} />
          <span>{u.name}{u.admin ? " (administrator)" : ""}</span>
        </label>
      ))}
      {can && <button className="btn sm" disabled={!changed} onClick={save} data-testid="access-save">Save Access</button>}
      {msg && <div className="ok-txt small">{msg}</div>}
      {err && <div className="errtxt small" data-testid="access-error">{err}</div>}
    </div>
  );
}

/* One-step send: save revision, compile, compare with the controller, then write + verify + start with one click. */
function SendDialog({ short = () => "", ws, sheet, draftVersion, onClose, onDone }) {
  // Preview first, without saving: the local draft is compiled as it is and the slot is read. Nothing is saved, no
  // revision is created and nothing is written until Send is confirmed; closing the dialog leaves everything as it was.
  const [check, setCheck] = useState(null);
  const [err, setErr] = useState(null);
  const [stale, setStale] = useState(false);
  const [busy, setBusy] = useState(true);
  const [start, setStart] = useState(true);
  const [done, setDone] = useState(null), [typed, setTyped] = useState("");
  const run = async () => {
    setBusy(true); setErr(null); setCheck(null); setStale(false);
    try {
      const r = await ws({ type: "bas_wiresheet/t3_send_preview", sheet, expected_version: draftVersion });
      setCheck(r); setStart(true);
    } catch (e) { setErr(e.message); }
    setBusy(false);
  };
  useEffect(() => { run(); }, []); // eslint-disable-line
  const send = async () => {
    setBusy(true); setErr(null);
    try {
      // the plan is bound to this exact content, the draft version and the slot state: any change asks for a new preview
      const r = await ws({ type: "bas_wiresheet/t3_send_apply", token: check.token, start, sheet, ...(check.confirm ? { confirm: typed } : {}) });
      setDone(r); await onDone(r);
    } catch (e) {
      setErr(e.message);
      if (/preview again|changed since the check|plan_required|expired/i.test(e.message || "")) setStale(true);
    }
    setBusy(false);
  };
  const t3 = sheet.t3000 || {};
  return (
    <Modal title="Send to Controller" onClose={onClose}
      actions={check && !done && <button className="btn primary" disabled={busy || (check.confirm && !typedOk(typed, check.confirm))} onClick={send} data-testid="send-apply">{check.kind === "replace" ? `Replace Program ${check.program}` : `Load Program ${check.program}`}{start ? " and Run" : ""}</button>}>
      {busy && !check && !done && <div className="muted" data-testid="send-busy">Compiling the draft and reading the controller (nothing is saved)…</div>}
      {err && <div className="errtxt" data-testid="send-error">{err}</div>}
      {err && (!check || stale) && <button className="btn" onClick={run} data-testid="send-repreview">{stale ? "Preview Again" : "Try Again"}</button>}
      {check && !done && <div data-testid="send-check">
        <div className="send-steps">
          <span className="muted" data-testid="send-not-saved">{check.new_revision ? "Not saved yet: confirming saves this draft as a new revision" : `Same as revision ${check.revision}`}</span>
          <span className="ok-txt">✓ Compiled · {check.new_bytes} bytes</span>
          <span className="ok-txt">✓ Controller read</span>
        </div>
        <div className="kv"><span>Controller</span><b>{check.instance} · Program {check.program}</b></div>
        <div className="kv"><span>On the controller now</span><b data-testid="send-kind">{check.kind === "replace" ? `A program${check.running ? ", running" : ", stopped"}: it will be replaced (a backup is kept; Restore in Programs)` : "Empty: first load"}</b></div>
        {check.same && <div className="chip ok">Same logic as the controller already runs</div>}
        <div className="kv"><span>Writes</span><b className="mono">{listed(check.writes, short) || "None"}</b></div>
        {check.modbus_reads.length > 0 && <div className="kv"><span>Modbus reads</span><b className="mono">{check.modbus_reads.join(", ")}</b></div>}
        {(check.warnings || []).map((w) => <div key={w} className="warn-txt small" data-testid="send-warning">{w}</div>)}
        {check.diff.length > 0 ? <pre className="mono small diff" data-testid="send-diff">{check.diff.slice(2).map((l, i) => <div key={i} className={l[0] === "+" ? "add" : l[0] === "-" ? "del" : l[0] === "@" ? "hunk" : ""}>{l}</div>)}</pre>
          : <pre className="mono small">{check.listing}</pre>}
        {check.confirm && <div className="notel" data-testid="send-confirm">This slot lost its code: a controlled check read a program size and only empty code. The copy that was lost is kept in the history. Type <b className="mono">{check.confirm}</b> to put this program in its place.<input className="mono" value={typed} onChange={(e) => setTyped(e.target.value)} aria-label={`Type ${check.confirm}`} data-testid="send-typed" /></div>}
        <label className="field"><span><input type="checkbox" checked={start} onChange={(e) => setStart(e.target.checked)} data-testid="send-start" /> Run the program after sending</span></label>
        <p className="muted small">Writes program {check.program} on controller {t3.device_instance}, reads it back and {start ? "starts it" : "leaves it as it was"}. On any error the previous program is put back.</p>
      </div>}
      {done && <div data-testid="send-done" data-outcome={done.transfer === "verified" && done.start !== "failed" ? "ok" : done.transfer === "verified" ? "start-failed" : done.transfer}>
        <div className={done.transfer === "verified" && done.start !== "failed" ? "ok-txt" : done.transfer === "uncertain" ? "errtxt" : "warn-txt"}><b>{transferText(done, check.program)}</b>{done.revision != null && ` Revision ${done.revision}.`}</div>
        {done.record_error && <div className="errtxt">{done.record_error}</div>}
        <div className="row" style={{ marginTop: 8 }}><button className="btn primary" onClick={onClose}>Close</button></div>
      </div>}
    </Modal>
  );
}

function T3UploadDialog({ ws, sheetId, instance, slot, imported, canSend, onSend, onClose, onChanged, conflict, onReconcile }) {
  // Reads the slot's real state from the controller (read only) and starts, stops or removes whatever program is in it,
  // whether it was loaded by this sheet, by Send or by T3000. Loading this sheet goes through Send to Controller.
  const [st, setSt] = useState(null);
  const [err, setErr] = useState(null);
  const [busy, setBusy] = useState(false);
  const [typed, setTyped] = useState("");
  const read = () => ws({ type: "bas_wiresheet/t3_program_read", instance, slot }).then(setSt);
  const act = async (fn) => { setBusy(true); setErr(null); try { await fn(); } catch (e) { setErr(e.message); } setBusy(false); };
  useEffect(() => { act(read); }, []); // eslint-disable-line
  const control = (action) => act(async () => {
    await ws({ type: "bas_wiresheet/t3_slot_control", instance, slot, action, confirm: typed });
    setTyped(""); await read(); await onChanged();
  });
  const on = st && st.status.on;
  return (
    <Modal title={`Controller ${instance} · Program ${slot}`} onClose={onClose}>
      {err && <div className="errtxt" data-testid="t3-error">{err}</div>}
      {!st && !err && <div className="muted">Reading the controller…</div>}
      {st && <>
        <div className="kv"><span>Status</span><b data-testid="t3-status">{st.empty || !st.used ? "Empty" : on ? "Running" : "Loaded, stopped"}</b></div>
        <div className="kv"><span>Size</span><b>{st.used} / 2000 bytes</b></div>
        {st.status.label && <div className="kv"><span>Label</span><b>{st.status.label}</b></div>}
        <div className="row">
          <button className="btn" disabled={busy || on || !st.used} onClick={() => control("start")} data-testid="t3-start">Start</button>
          <button className="btn" disabled={busy || !on || !typedOk(typed, `PROGRAM ${slot}`)} onClick={() => control("stop")} data-testid="t3-stop">Stop</button>
          <button className="btn" disabled={busy} onClick={() => act(read)} data-testid="t3-refresh">Refresh</button>
        </div>
        {on && <label className="field"><span>Type <b className="mono">PROGRAM {slot}</b> to stop it</span><input data-confirm value={typed} onChange={(e) => setTyped(e.target.value)} data-testid="t3-stop-confirm" /></label>}
        {!on && st.used > 0 && <div className="row">
          <label className="field"><span>Type <b className="mono">PROGRAM {slot}</b> to erase</span><input data-confirm value={typed} onChange={(e) => setTyped(e.target.value)} /></label>
          <button className="btn danger" disabled={busy || !typedOk(typed, `PROGRAM ${slot}`)} onClick={() => control("remove")} data-testid="t3-remove">Remove from Controller</button>
        </div>}
        {conflict && <div className="warn-txt" data-testid="t3-slot-conflict">More than one sheet is recorded as loaded on this slot.
          <button className="btn sm" onClick={onReconcile} data-testid="t3-reconcile">Reconcile…</button></div>}
        <hr />
        <button className="btn primary" disabled={!canSend} title={imported ? "This sheet documents the program; make an editable copy to load it" : ""} onClick={onSend} data-testid="t3-send-from-ctl">Send This Sheet to Controller…</button>
        <p className="muted small">Send saves a revision if needed, shows the difference with what the controller holds, keeps a backup and loads it.</p>
      </>}
      {busy && st && <div className="muted">Working with the controller…</div>}
    </Modal>
  );
}

function DeployDialog({ ws, sheetId, rev, onClose, onDone }) {
  const [p, setP] = useState(null);
  const [err, setErr] = useState(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => { ws({ type: "bas_wiresheet/deploy_preview", sheet_id: sheetId, revision: rev }).then(setP).catch((e) => setErr(e.message)); }, []); // eslint-disable-line
  return (
    <Modal title={`Deploy r${rev} to Test Node-RED`} onClose={onClose}
      actions={p && <button className="btn primary" disabled={busy} data-testid="confirm-deploy" onClick={async () => { setBusy(true); try { onDone(await ws({ type: "bas_wiresheet/deploy", token: p.token })); } catch (e) { setErr(e.message); setBusy(false); } }}>Deploy to {p.target_name}</button>}>
      {err && <div className="errtxt">{err}</div>}
      {!p && !err && <div className="muted">Building preview…</div>}
      {p && (
        <div data-testid="deploy-preview">
          <div className="kv"><span>Target</span><b>{p.target_name} (test)</b></div>
          <div className="kv"><span>Tab</span><b className="mono">{p.label} · {p.tab_id}</b></div>
          <div className="kv"><span>Currently Deployed</span><b>{p.currently_deployed_rev ? `r${p.currently_deployed_rev}` : "Nothing"}</b></div>
          <div className="kv"><span>Backup</span><b>{p.backup}</b></div>
          <div className="kv"><span>Change Summary</span><b>{p.diff.summary}</b></div>
          <table className="simtab"><thead><tr><th>Node</th><th>Type</th><th>Change</th><th>Fields</th></tr></thead>
            <tbody>{p.diff.nodes.map((n) => <tr key={n.id}><td>{n.name}</td><td className="mono">{n.type}</td><td className={`chg-${n.change}`}>{n.change}</td><td className="mono small">{(n.fields || []).join(", ")}</td></tr>)}
              {!p.diff.nodes.length && <tr><td colSpan={4} className="muted">No node changes.</td></tr>}</tbody></table>
          <p className="muted small">Only this generated tab is created or replaced. The runtime is monitoring-only: it reads entity states and fires the bas_wiresheet_result event. Production publishing is locked pending explicit approval.</p>
        </div>
      )}
    </Modal>
  );
}

export default function App({ hass, setTheme }) {
  const [boot, setBoot] = useState(null);
  const [err, setErr] = useState(null);
  useEffect(() => { hass.callWS({ type: "bas_wiresheet/catalog" }).then((b) => { RT.setMacroCatalog(b.catalog.blocks); setBoot(b); }).catch((e) => setErr(e.message)); }, []); // eslint-disable-line
  if (err) return <div className="app"><div className="notel pad">BAS Wire Sheet backend error: {err}</div></div>;
  if (!boot) return <div className="app"><div className="muted pad">Loading BAS Wire Sheet…</div></div>;
  return <Shell hass={hass} boot={boot} setTheme={setTheme} />;
}

const SheetEditor = React.memo(function SheetEditor(props) { return <ReactFlowProvider><Editor {...props} /></ReactFlowProvider>; });

function Shell({ hass, boot, setTheme }) {
  const policy = boot.access_policy || {};
  const broad = [policy.unrestricted && "unrestricted", policy.full_access_all_devices && "full_access_all_devices"].filter(Boolean);
  const warning = (broad.length > 0 || policy.unlock_protected_points) ? <div className="warn-txt small pad" data-testid="access-policy">
    {broad.length > 0 && `Broad controller access is on (${broad.join(", ")}). Safety and Commissioning Pending points stay locked and destructive actions still need confirmation. `}
    {policy.unlock_protected_points && "unlock_protected_points is set but no longer unlocks anything."}
  </div> : null;
  return <div className="shell"><Workbench hass={hass} boot={boot} Editor={SheetEditor} Explorer={Explorer} History={History} Simulator={Simulator} Approvals={Approvals} Modal={Modal} TemplateDialog={TemplateDialog} NewDialog={NewDialog} blankSheet={blankSheet} setTheme={setTheme} warning={warning} /></div>;
}

/* Editable copy of a sheet generated from a controller program (the generated sheet stays as documentation). */
function EditableDialog({ ws, sheet, onClose, onPick, onOpen }) {
  const [work, setWork] = useState("");
  const [busy, setBusy] = useState(false);
  const [res, setRes] = useState(null);
  const [err, setErr] = useState(null);
  const t3 = sheet.t3000 || {};
  const make = async () => {
    setBusy(true); setErr(null);
    try { setRes(await ws({ type: "bas_wiresheet/t3_make_editable", sheet_id: sheet.id, work_vars: work.split(",").map((x) => x.trim().toUpperCase()).filter(Boolean) })); }
    catch (e) { setErr(e.message); }
    setBusy(false);
  };
  const errors = res && res.created ? (res.issues || []).filter((i) => i.severity === "error") : [];
  return (
    <Modal title="Make Editable" onClose={onClose} actions={!res
      ? <button className="btn primary" disabled={busy} onClick={make} data-testid="editable-make">{busy ? "Working…" : "Create Editable Copy"}</button>
      : res.created ? <button className="btn primary" onClick={() => onOpen(res.sheet_id)} data-testid="editable-open">Open {res.sheet_id}</button> : null}>
      {!res && <>
        <p>This sheet documents program {t3.program_slot} of controller {t3.device_instance}. An editable copy is created next to it. You can change the copy and send it with <b>Send to Controller</b>, which replaces the program on the controller with the code compiled from the sheet (a backup is kept).</p>
        <label className="field"><span>Work Variables</span><input className="mono" value={work} placeholder="Automatic" onChange={(e) => setWork(e.target.value)} data-testid="editable-work" />
          <small>Leave empty to pick them automatically: the 16 programs of the controller are read (read only) and VARs that none of them uses are chosen. Or enter free VARs yourself, for example VAR120-124; no program on this controller may use them, including this one.</small></label>
      </>}
      {err && <div className="errtxt" data-testid="editable-error">{err}</div>}
      {res && !res.created && <div data-testid="editable-blockers">
        <div className="errtxt">This program has parts that have no block, so the sheet cannot be compiled back to the same program:</div>
        <ul>{(res.blockers || []).map((b, i) => <li key={i}>{b.block ? <a href="#" onClick={(e) => { e.preventDefault(); onPick(b.block); }}>{b.message}</a> : b.message}</li>)}</ul>
        <div className="muted small">Edit this program as code instead: T3000 Explorer &gt; Programs &gt; View &gt; Update Controller.</div>
      </div>}
      {res && res.created && <div data-testid="editable-done">
        <div className="ok-txt">Created <b className="mono">{res.sheet_id}</b>.</div>
        <div className="kv"><span>Work Variables{res.work_auto ? " (picked automatically)" : ""}</span><b className="mono">{(res.work_vars || []).join(", ") || "None"}</b></div>
        {errors.length ? <><div className="warn-txt">Fix before sending:</div><ul>{errors.map((i, n) => <li key={n}>{i.message}</li>)}</ul></>
          : <div className="muted">Compiles to {res.bytes} bytes · writes {(res.writes || []).join(", ") || "nothing"}. Review the difference in Send to Controller before replacing the program.</div>}
      </div>}
    </Modal>
  );
}
