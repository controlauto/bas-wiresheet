import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import {
  ReactFlow, ReactFlowProvider, Background, Controls, MiniMap, Handle, Position, BaseEdge, EdgeLabelRenderer,
  getBezierPath, NodeChangeset, EdgeChangeset, useReactFlow, useInternalNodes, useViewportStore,
} from "@xyflow/react";
import { routeAll, roundedPath, elbowPoints, labelPoint, tidyLayout } from "./router.js";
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
  findBlocks, neighbours, sameEdit, hasImportLayout, programLayout, placeNodes, pushRecent, constantText, constantName,
} from "./view.js";
import { Menu, ContextMenu, Palette, FindBar, InlineValue, SetValue, ConstantPill, SHORTCUTS } from "./Canvas.jsx";
import { buildSteps, pointKey, commonPrefix, cardText, OP_TEXT } from "./steps.js";
import { InWords } from "./InWords.jsx";
import { BlockIcon } from "./Icons.jsx";
import { FlowNode, FunctionNode, StubNode, FlowEdge, FunctionList, TemplateList } from "./Flow.jsx";
import { buildFlow, buildProgram, flowValues, canvasView, realEnd, layoutColumns, sizeOf, portY, fnSize, fnPortY } from "./flow.js";
import { sheetGroups, plainLabel, closesLoop } from "./view.js";
import { ControllerMatch, MatchDialog, useControllerMatch } from "./Match.jsx";
import { traceSignal } from "./trace.js";
import { CompareDialog, DraftConflictDialog, ExposeDialog, FindSheetDialog, ReconcileDialog, isDraftConflict } from "./Ops.jsx";
import SCENARIOS from "./scenarios.js";
import Explorer from "./Explorer.jsx";
import { History, TrendChart, buildDocument, SheetRuntime, TemplateDialog } from "./Extras.jsx";

const unsaved = { current: false }; // changes not in the saved draft: asked about before another sheet or view replaces them
const leaveOk = () => !unsaved.current || window.confirm("This sheet has changes that are not saved. Discard them?");
const Ctx = createContext(null);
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
// blocks whose value box is always part of the block (Edit shows "—"): the block keeps its shape in every mode
const VALUE_BOX = new Set(["t3_read", "modbus_read", "t3_write", "modbus_write", "cb_local_write", "status_display", "alarm"]);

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
  const fr = out && out.outputs.status;
  const title = blockTitle(b, def, c, id); // top: what it is; the line below: its number, value or address
  const tr = c.trace;
  const tcls = !tr ? "" : tr.start.id === id && tr.start.kind !== "point" ? "trace-start" : tr.up.has(id) && tr.down.has(id) ? "trace-both"
    : tr.up.has(id) ? "trace-up" : tr.down.has(id) ? "trace-down" : "trace-dim";
  const near = c.focus && !tr && c.focus.blocks.has(id) && !selected ? "near" : "";
  if (b.type === "constant" && c.view.constants !== "full") {
    return <ConstantPill id={id} block={b} selected={selected} issues={issues} cls={`${tcls} ${near}`} wired={c.wiredOut.has(`${id}:value`)} color={c.catalog.port_types[b.params.value_type || "number"]?.color} />;
  }
  const wireAt = (p) => c.wiredIn.has(`${id}:${p}`);
  const folded = !c.view.compact || c.unfolded.has(id) ? [] : foldedInputs(def.inputs, (p) => wireAt(p) || issues.some((i) => i.port === p));
  const canFold = c.view.compact && c.unfolded.has(id) && foldedInputs(def.inputs, wireAt).length > 0;
  return (
    <div className={`${tcls} ${near} blk cat-${(def.category || "").replace(/\s+/g, "-").toLowerCase()} ${selected ? "sel" : ""} ${err ? "err" : warn ? "warn" : ""} ${disp && disp.value && disp.value.alarm ? "alarm-on" : ""}`}
      style={{ "--cat": colorOf(b.type, def) }} data-testid={`block-${id}`}>
      <div className="blk-head">
        <span className="blk-icon"><BlockIcon type={b.type} /></span>
        <span className="blk-type">{def.label}</span>
        <span className="blk-cat">{(CATEGORY_STYLE[def.category] || {}).tag || def.category}</span>
        {eq && <span className="badge comm" title={`${b.params.equipment}: ${eq.status} since ${eq.since}`}>Commissioning Pending</span>}
      </div>
      <div className="blk-far" aria-hidden="true">{title.text}</div>
      {title.text !== def.label && <div className={`blk-title ${title.none ? "muted" : ""}`} data-testid={`title-${id}`}>{title.text}</div>}
      {b.type === "entity_input" && <div className="blk-sub mono">{(b.params && b.params.entity_id) || "No entity selected"}</div>}
      {b.type === "data_freshness" && <div className="blk-sub">Stale after {b.params && b.params.stale_after_s} s</div>}
      {(b.type === "on_delay" || b.type === "off_delay") && (
        <div className="blk-sub">Delay {b.params && b.params.delay_s} s{out && out.state.remaining_s != null ? ` · ${Math.ceil(out.state.remaining_s)} s left` : ""}</div>
      )}
      {b.type === "constant" && <div className="blk-sub mono">{String(b.params && b.params.value)} {b.params && b.params.unit}</div>}
      {b.type === "compare" && <div className="blk-sub mono">A {OP_TEXT[b.params && b.params.op] || ">"} B</div>}
      {(b.type === "t3_read" || b.type === "t3_write") && <div className="blk-sub mono" data-testid={`pt-number-${id}`}>{b.params && b.params.point ? String(b.params.point).toUpperCase() : "No point selected"}</div>}
      {(b.type === "modbus_read" || b.type === "modbus_write") && <div className="blk-sub mono" data-testid={`mb-${id}`}>ID {b.params.slave} · {MB_SHORT[b.params.register_type] || b.params.register_type} {b.params.address}{b.params.scale !== undefined && Number(b.params.scale) !== 1 ? ` · ×${b.params.scale}` : ""}</div>}
      {b.type === "cb_unmapped" && <div className="blk-sub mono" style={{ whiteSpace: "pre-wrap", maxWidth: 260 }}>{b.params.code}</div>}
      {(b.type === "cb_local_read" || b.type === "cb_local_write") && <div className="blk-sub mono">{b.params.name}</div>}
      {def.macro && <div className="blk-sub mono" data-testid={`hvac-${id}`}>{def.params.slice(0, 3).map((p) => `${p.label.split(" (")[0]} ${(b.params || {})[p.id] ?? p.default}`).join(" · ")}</div>}
      {b.type === "limit" && <div className="blk-sub mono">{b.params.low} to {b.params.high}</div>}
      {b.type === "scale" && <div className="blk-sub mono">{b.params.in_low}..{b.params.in_high} to {b.params.out_low}..{b.params.out_high}</div>}
      {b.type === "hysteresis" && <div className="blk-sub mono">On ≥ {b.params.on_above} · Off ≤ {b.params.off_below}</div>}
      {b.type === "range_check" && <div className="blk-sub mono">{b.params.low} … {b.params.high}</div>}
      {b.type === "edge" && <div className="blk-sub mono">{b.params.edge} · pulse {b.params.pulse_s} s{out && out.state.remaining_s != null ? ` · ${Math.ceil(out.state.remaining_s)} s left` : ""}</div>}
      {(b.type === "average" || b.type === "rate") && <div className="blk-sub mono">window {b.params.window_s} s</div>}
      {b.type === "ramp" && <div className="blk-sub mono">max {b.params.rate_per_min} /min</div>}
      {b.type === "alarm" && <div className="blk-sub"><span className={`sev sev-${b.params.severity}`}>{b.params.severity}</span> {b.params.delay_s ? `after ${b.params.delay_s} s` : "immediate"}{out && out.state.remaining_s != null ? ` · ${Math.ceil(out.state.remaining_s)} s left` : ""}</div>}
      {b.type === "pi" && <div className="blk-sub mono">Kp {b.params.kp} · Ki {b.params.ki} · {b.params.out_min}..{b.params.out_max}</div>}
      {b.type === "pi" && (out && out.state.integral != null ? <div className="blk-sub mono" data-testid={`ctl-${id}`}>Integral {Number(out.state.integral).toFixed(2)} (controller)</div>
        : c.t3Instance && <div className="blk-sub mono dv-empty">Integral — (controller)</div>)}
      {(b.type === "on_delay" || b.type === "off_delay") && (out && out.state.elapsed_s != null ? <div className="blk-sub mono" data-testid={`ctl-${id}`}>Controller timer {out.state.elapsed_s.toFixed(1)} s</div>
        : c.t3Instance && <div className="blk-sub mono dv-empty">Controller timer —</div>)}
      {VALUE_BOX.has(b.type) && <DisplayValue reserve value={disp ? disp.value : (b.type === "t3_read" || b.type === "modbus_read") && out ? out.outputs.value : null} />}
      {!VALUE_BOX.has(b.type) && disp && <DisplayValue value={disp.value} />}
      {fr ? <div className={`chip ${FRESH_CLASS[fr.v] || "unk"}`}>{fr.v}</div> : b.type === "data_freshness" && <div className="chip dv-empty">—</div>}
      {b.type === "t3_write" && c.t3Instance && !(c.snapshot && c.snapshot.calculated && c.snapshot.calculated[id] !== undefined) && <div className="blk-sub mono dv-empty">Logic result —</div>}
      {b.type === "t3_write" && c.snapshot && c.snapshot.calculated && c.snapshot.calculated[id] !== undefined && (
        <div className={`blk-sub mono ${disp && disp.value.q === "good" && Math.abs(Number(disp.value.v) - c.snapshot.calculated[id]) > 0.05 ? "errtxt" : ""}`} data-testid={`calc-${id}`}>Logic result {Number(c.snapshot.calculated[id]).toFixed(2)}</div>
      )}
      <div className="ports">
        <div className="ports-in">
          {def.inputs.filter((p) => !folded.includes(p.id)).map((p) => {
            const t = resolvePortType(b, p, c.catalog);
            const fixed = c.inline.at[`${id}:${p.id}`] && c.nodeById[c.inline.at[`${id}:${p.id}`].id];
            const bad = issues.some((i) => i.port === p.id);
            return (
              <div key={p.id} className={`port in ${bad ? "bad" : ""}`} title={`${p.label}: ${c.catalog.port_types[t]?.label || t}${p.required ? "" : ", optional"}`}>
                <Handle type="target" position={Position.Left} id={p.id} style={{ background: c.catalog.port_types[t]?.color }} />
                <span>{p.label}{p.required || c.view.compact ? "" : " (opt)"}</span>{!c.view.compact && <em>{c.catalog.port_types[t]?.label}</em>}
                {fixed && <InlineValue constant={fixed} c={c} />}
                {!c.readOnly && !wireAt(p.id) && (t === "number" || t === "boolean") && <SetValue id={id} port={p.id} type={t} c={c} />}
              </div>
            );
          })}
          {(folded.length > 0 || canFold) && <button className="morein nodrag" onClick={(e) => { e.stopPropagation(); c.toggleFold(id); }} data-testid={`more-${id}`} title={folded.length ? "Show the optional inputs that are not used" : "Hide the optional inputs that are not used"}>{folded.length ? `+${folded.length} inputs` : "− inputs"}</button>}
        </div>
        <div className="ports-out">
          {def.outputs.map((p) => {
            const t = resolvePortType(b, p, c.catalog);
            const u = resolvePortUnit(b, p, c.hass);
            return (
              <div key={p.id} className="port out" title={`${p.label}: ${c.catalog.port_types[t]?.label || t}`}>
                {(() => { const pv = out && c.mode !== "Edit" && !c.wiredOut.has(`${id}:${p.id}`) ? fmtPortValue(out.outputs[p.id]) : null; return pv ? <b className={`pv ${pv.cls}`} data-testid={`pv-${id}-${p.id}`}>{pv.text}</b> : null; })()}
                <em>{c.view.compact ? u : `${c.catalog.port_types[t]?.label}${u ? ` · ${u}` : ""}`}</em><span>{p.label}</span>
                <Handle type="source" position={Position.Right} id={p.id} style={{ background: c.catalog.port_types[t]?.color }} />
              </div>
            );
          })}
        </div>
      </div>
      {issues.length > 0 && <div className="blk-issue">{issues[0].message}</div>}
    </div>
  );
}

function DisplayValue({ value, reserve = false }) {
  // reserve: the box is part of the block in every mode, so Edit, Simulation and Live Monitoring keep the same shape
  if (!value) return reserve ? <div className="chip big dv-empty" title="Value shown in Simulation and Live Monitoring">—</div> : null;
  const isFresh = typeof value.v === "string" && FRESH_CLASS[value.v];
  if (isFresh) return <div className={`chip big ${FRESH_CLASS[value.v]}`}>{value.v}</div>;
  if (value.q !== "good") return <div className="chip big dq" title={value.reason || ""}>{qualityLabel(value.q)}</div>;
  return <div className="chip big val mono">{fmtValue(value)}</div>;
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
const SIGNAL = { on: "#ffb52e", off: "#53657a", num: "#3fa7ff", none: "#53657a" };
function BasEdge(props) {
  const c = useCtx();
  const { id, sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition, selected } = props;
  let path, lx, ly;
  if (c.wireStyle === "curved") [path, lx, ly] = getBezierPath({ sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition });
  else {
    let pts = c.routes && c.routes[id];
    // the cached route is valid only while both ends are where it was computed (not while a block is dragged)
    const ok = pts && Math.abs(pts[0][0] - sourceX) < 2 && Math.abs(pts[0][1] - sourceY) < 2
      && Math.abs(pts[pts.length - 1][0] - targetX) < 2 && Math.abs(pts[pts.length - 1][1] - targetY) < 2;
    if (!ok) pts = elbowPoints(sourceX, sourceY, targetX, targetY);
    else { pts = pts.map((q) => [...q]); pts[0] = [sourceX, sourceY]; pts[pts.length - 1] = [targetX, targetY]; }
    path = roundedPath(pts, 7);
    [lx, ly] = labelPoint(pts);
  }
  const issues = c.issuesByWire[id] || [];
  const v = c.snapshot && c.snapshot.wires[id];
  // with values: blue carries a number, moving orange is on, grey is off
  const sig = !v ? "" : v.q !== "good" ? "none" : typeof v.v === "boolean" ? (v.v ? "on" : "off") : "num";
  const color = issues.some((i) => i.severity === "error") ? "var(--bad)" : sig ? SIGNAL[sig] : c.wireColor(id);
  return (
    <>
      <BaseEdge id={id} path={path} interactionWidth={18} className={sig === "on" && !c.trace && !issues.length ? "sig-on" : ""} style={traceStyle(c.trace, id, { stroke: color, strokeWidth: selected || (c.focus && c.focus.wires.has(id)) ? 4 : 2.6, strokeDasharray: issues.length ? "6 4" : undefined, ...(c.focus && !c.trace && !issues.length && !c.focus.wires.has(id) ? { opacity: 0.3 } : {}) })} />
      {(v || issues.length > 0) && (
        <EdgeLabelRenderer>
          <div className={`edge-label ${issues.length ? "bad" : v && v.q !== "good" ? "dq" : ""}`} style={{ transform: `translate(-50%,-50%) translate(${lx}px,${ly}px)` }}>
            {issues.length ? "Invalid connection" : fmtValue(v)}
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
const nodeTypes = { bas: BlockNode, panel: PanelNode, flow: FlowNode, fnbox: FunctionNode, stub: StubNode };
const edgeTypes = { bas: BasEdge, flow: FlowEdge };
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
    return name ? { text: name } : { text: pt ? "No label on the controller" : def.label, none: !!pt };
  }
  if (b.type === "status_display") return { text: own(p.label, []) || own(b.label, []) || def.label };
  if (b.type === "constant") return { text: own(b.label, [p.value, `${p.value} ${p.unit || ""}`, def.label]) || def.label };
  if (b.type === "cb_local_read" || b.type === "cb_local_write") return { text: own(b.label, [p.name, def.label]) || def.label };
  if (b.type === "entity_input") {
    const st = p.entity_id && c.hass && c.hass.states[p.entity_id];
    return { text: own(b.label, [p.entity_id, def.label]) || (st && own(st.attributes.friendly_name, [p.entity_id])) || def.label };
  }
  // the summary shown below the title (A > B, Delay 60 s, 0 to 100...) never doubles as the title
  const summary = { compare: `A ${p.op} B`, on_delay: `Delay ${p.delay_s} s`, off_delay: `Delay ${p.delay_s} s`, limit: `${p.low} to ${p.high}`,
    hysteresis: `On ≥ ${p.on_above} · Off ≤ ${p.off_below}`, range_check: `${p.low} … ${p.high}`, cb_unmapped: p.code }[b.type];
  return { text: own(plainLabel(b), [summary]) || own(p.label, [summary]) || def.label || id };
}

function pointName(points, point) {
  if (!points || !point) return null;
  const r = points.find((x) => `${x.category}${x.index}` === String(point).toUpperCase());
  if (!r) return null;
  // the controller label, or its description when the label is still the default point name (e.g. OUT7 "Supply Fan")
  const own = (t) => t && String(t).trim() && String(t).trim().toUpperCase() !== String(point).toUpperCase() ? String(t).trim() : null;
  return own(r.label) || own(r.description) || null;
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
  const [tick, setTick] = useState(0);
  const sim = useRef(null);
  const sheetKey = useMemo(() => JSON.stringify({ b: sheet.blocks.map((b) => [b.id, b.type, b.params]), w: sheet.wires }), [sheet]);
  const build = useCallback((scenario) => {
    let rt;
    try {
      let sh = sheet;
      if (scenario && scenario.param_overrides) {
        sh = JSON.parse(JSON.stringify(sheet));
        sh.blocks.forEach((b) => { const o = scenario.param_overrides[b.id]; if (o) Object.assign(b.params, o); });
      }
      rt = RT.createRuntime(sh);
    } catch (e) { sim.current = { error: e.message }; setTick((x) => x + 1); return; }
    const src = RT.createSourceEmulator(rt);
    const start = scenario ? Date.parse(scenario.start) : Date.now();
    if (scenario) Object.entries(scenario.entities || {}).forEach(([id, o]) => src.configure(id, o));
    else rt.entityIds().forEach((id) => src.configure(id, { write_mode: "every_sample" }));
    const initial = (scenario && scenario.points) || {};
    RT.expandPanels(sheet).sheet.blocks.forEach((b) => { if (b.type === "t3_read" && b.params.point) rt.setPoint(b.params.point, 0); if (b.type === "modbus_read") rt.setPoint(RT.modbusKey(b.params), 0); });
    Object.entries(initial).forEach(([p, v]) => rt.setPoint(p, v));
    const points = { ...initial };
    sim.current = { rt, src, start, clock: start, scenario, points, ei: 0, events: scenario ? [...scenario.events].sort((a, b) => a.t - b.t) : [], playing: false, speed: 1, snapshot: rt.tick(start), log: [] };
    setTick((x) => x + 1);
  }, [sheet]);
  useEffect(() => { if (active) build(sim.current && sim.current.scenario); }, [active, sheetKey]); // eslint-disable-line
  const advance = useCallback((sec) => {
    const s = sim.current; if (!s || !s.rt) return;
    for (let i = 0; i < sec; i++) {
      s.clock += 1000;
      while (s.ei < s.events.length && s.start + s.events[s.ei].t * 1000 <= s.clock) {
        const ev = s.events[s.ei++];
        s.src.apply(ev, s.start + ev.t * 1000);
        if (ev.point !== undefined) s.points[ev.point] = ev.value;
      }
      s.snapshot = s.rt.tick(s.clock);
    }
    setTick((x) => x + 1);
  }, []);
  useEffect(() => {
    if (!active) return undefined;
    const h = setInterval(() => { const s = sim.current; if (s && s.playing) advance(s.speed); }, 1000);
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
      s.points[name] = value;
      s.snapshot = s.rt.tick(s.clock);
      setTick((x) => x + 1);
    },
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

function SimPanel({ sim, sheet, label }) {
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
        <button className="btn" onClick={() => sim.advance(1)}>Step 1 s</button>
        <button className="btn" onClick={() => sim.advance(15)}>+15 s</button>
        <button className="btn" onClick={() => sim.advance(60)} data-testid="adv60">+60 s</button>
        <label>Speed <select value={s.speed} onChange={(e) => sim.speed(Number(e.target.value))}>{[1, 5, 15, 60].map((n) => <option key={n} value={n}>{n}x</option>)}</select></label>
        <button className="btn" onClick={sim.reset}>Reset</button>
        <span className="mono simclock">Sim Clock {fmtTime(s.clock)} · T+{Math.round((s.clock - s.start) / 1000)} s</span>
      </div>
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

/* ======================= main editor ======================= */
const STEP_W = 400;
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

function Editor({ hass, boot, initialSheet }) {
  const { catalog, role, targets, production } = boot;
  const rf = useReactFlow();
  const [sheets, setSheets] = useState([]);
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
  const [finding, setFinding] = useState(false);
  const pointer = useRef(null); // last pointer position over the canvas
  const constClick = useRef(0); // a value on an input was clicked (read by onNodeClick)
  const fileInput = useRef(null);
  const packed = useRef(null); // positions given by the last automatic program layout (null: the blocks are where the sheet has them)
  // Every sheet opened gets a number. Pending layouts name the one they are for: an effect of the previous sheet that
  // runs late (slow browser) must never place its blocks in the sheet that is open now.
  const loads = useRef(0);
  const [opened, setOpened] = useState(0);
  const fitPending = useRef(0); // fit that sheet once its blocks have been measured
  const issueAt = useRef(-1);
  const packPending = useRef(0); // lay out that generated sheet once its blocks have been measured
  const far = useViewportStore((st) => st.transform[2] < 0.42);
  useEffect(() => { unsaved.current = dirty; return () => { unsaved.current = false; }; }, [dirty]);
  useEffect(() => {
    if (!dirty) return undefined;
    const h = (e) => { e.preventDefault(); e.returnValue = ""; };
    window.addEventListener("beforeunload", h);
    return () => window.removeEventListener("beforeunload", h);
  }, [dirty]);
  const sheetLocked = !!(info && info.can_edit === false);
  const readOnly = role !== "editor" || mode !== MODE.EDIT || sheetLocked;
  const wrapper = useRef(null);

  const sheet = useMemo(() => (meta ? flowToSheet(meta, nodes, edges) : null), [meta, nodes, edges]);
  const notify = (msg, kind = "ok") => { setToast({ msg, kind }); setTimeout(() => setToast(null), 5000); };
  const hassRef = useRef(hass);
  hassRef.current = hass;
  const ws = useCallback((msg) => hassRef.current.callWS(msg), []);

  const refreshList = useCallback(async () => { const r = await ws({ type: "bas_wiresheet/list" }); setSheets(r.sheets); return r.sheets; }, [ws]);

  const loadSheet = useCallback(async (id, sheetObj) => {
    const n = ++loads.current;
    const d = await ws({ type: "bas_wiresheet/get", sheet_id: id });
    if (n !== loads.current) return; // another sheet was opened meanwhile
    const s = sheetObj || d.draft;
    const { blocks, wires, ...m } = s;
    const f = sheetToFlow(s);
    setOpened(n); setMeta(m); setNodes(f.nodes); setEdges(f.edges); setInfo(d); setSheetId(id); setSelection(null); setOpenFn(null); setDirty(false); setTraceStart(null); setUnfolded(new Set()); setMenu(null); setPalette(null); issueAt.current = -1; packed.current = null; packPending.current = hasImportLayout(f.nodes) ? n : 0; fitPending.current = 0;
    hist.current = { past: [], future: [] };
    setTimeout(() => { if (n !== loads.current || packPending.current) return; if (s.t3000 && s.t3000.imported) rf.setViewport({ x: 10, y: 10, zoom: 0.8 }); else if (f.nodes.length) fitPending.current = n; else rf.setViewport({ x: 0, y: 0, zoom: 1 }); }, 80);
  }, [ws, rf]);

  useEffect(() => { refreshList().then((l) => { if (l.length) loadSheet(initialSheet && l.some((x) => x.id === initialSheet) ? initialSheet : l[0].id); }); }, []); // eslint-disable-line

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
    (sheet ? sheet.blocks : []).forEach((b) => { const m = (b.type === "t3_read" || b.type === "t3_write") && /^(IN|OUT|VAR)\d+$/i.exec(String((b.params || {}).point || "")); if (m) k.add(m[1].toUpperCase()); });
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
      for (const k of tableKinds) { // one table at a time; each one is used as soon as it arrives
        const rows = await get(k, bg);
        if (stop) return;
        if (rows) setT3Table((old) => ({ ...(old || {}), [k]: rows, at: Date.now() }));
      }
    };
    if (mode !== MODE.LIVE) { load(); return () => { stop = true; }; }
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

  const sim = useSimulation(sheet || { blocks: [], wires: [] }, mode === MODE.SIM && !!sheet);

  // ---- history ----
  const snapshotState = () => ({ nodes, edges, meta });
  // key: edits with the same key in quick succession (typing in one field) are one undo step
  const pushHist = (key) => { const t = Date.now(), same = sameEdit(hist.current.last, key, t); hist.current.last = key ? { key, at: t } : null; if (same) { setDirty(true); return; } hist.current.past.push(snapshotState()); if (hist.current.past.length > 100) hist.current.past.shift(); hist.current.future = []; setDirty(true); };
  const undo = () => { const h = hist.current; h.last = null; if (!h.past.length) return; h.future.push(snapshotState()); const p = h.past.pop(); setNodes(p.nodes); setEdges(p.edges); setMeta(p.meta); setDirty(true); };
  const redo = () => { const h = hist.current; h.last = null; if (!h.future.length) return; h.past.push(snapshotState()); const p = h.future.pop(); setNodes(p.nodes); setEdges(p.edges); setMeta(p.meta); setDirty(true); };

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
  const flowOn = !!(meta && hasLines && view.flow && !exporting); // sheets made from a program are drawn as functions
  const fixed = readOnly || flowOn; // blocks are added, moved and wired in the Blocks view
  const copySelected = () => {
    if (!selectedNodes.length) return false;
    const ids = withOwnConstants(new Set(selectedNodes.map((n) => n.id)), edges, inline.hidden);
    clipboard.current = { nodes: JSON.parse(JSON.stringify(nodes.filter((n) => ids.has(n.id)))), edges: JSON.parse(JSON.stringify(edges.filter((e) => ids.has(e.source) && ids.has(e.target)))) };
    notify(`${selectedNodes.length} block(s) copied`);
    return true;
  };
  const pasteClipboard = () => {
    const c = clipboard.current;
    if (fixed || !c) return false;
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
    if (fixed) return;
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
      if (step && !mod && !e.altKey && selectedNodes.length && !fixed) { take(); const d = e.shiftKey ? 1 : 10; arrange((ns) => moveNodes(ns, new Set(selectedNodes.map((n) => n.id)), step[0] * d, step[1] * d), "nudge"); return; }
      if (mod && k === "f") { take(); setFinding(true); return; }
      if (mod && k === "s") { take(); if (sheet && mode === MODE.EDIT && !sheetLocked && role === "editor") saveDraft().catch((x) => notify(x.message, "bad")); return; }
      if (!mod && !e.altKey) {
        if (k === "escape") { if (menu) setMenu(null); else if (finding) setFinding(false); else if (traceStart) setTraceStart(null); else if (selection || selectedNodes.length) clearSelection(); else if (openFn) goFunction(null); return; }
        if (k === "/" && !readOnly) { take(); openPalette(); return; }
        if (k === "?") { take(); setDialog({ kind: "shortcuts" }); return; }
        if (k === "v" && sheet) { take(); if (hasLines) showFlow(!flowOn); return; }
        if (k === "[") { take(); setView("library", !view.library); return; }
        if (k === "]") { take(); setView("inspector", !view.inspector); return; }
        if (k === "f") { take(); rf.fitView({ padding: 0.1, maxZoom: 1, duration: 300 }); return; }
      }
      if ((e.ctrlKey || e.metaKey) && k === "z" && !e.shiftKey) { e.preventDefault(); if (!readOnly) undo(); }
      else if ((e.ctrlKey || e.metaKey) && (k === "y" || (k === "z" && e.shiftKey))) { e.preventDefault(); if (!readOnly) redo(); }
      else if ((e.ctrlKey || e.metaKey) && k === "c") { if (!flowOn && copySelected()) e.preventDefault(); }
      else if ((e.ctrlKey || e.metaKey) && k === "v") { if (pasteClipboard()) e.preventDefault(); }
      else if (mod && k === "g") { e.preventDefault(); if (canGroup) makeFunction(); }
      else if ((e.ctrlKey || e.metaKey) && k === "d") { if (!fixed && copySelected()) { e.preventDefault(); pasteClipboard(); } }
      else if ((e.ctrlKey || e.metaKey) && k === "a") { if (nodes.length && !flowOn) { e.preventDefault(); const seen = new Set(shownNodes.map((x) => x.id)); setNodes((n) => n.map((x) => ({ ...x, selected: seen.has(x.id) }))); setSelection(null); } }
      else if (k === "delete" || k === "backspace") { if ((selection || selectedNodes.length) && !fixed) { e.preventDefault(); deleteSelection(); } }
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
      if (pickRef.current(d.id)) return; // a node of the Flow view, a closed function, the end of a wire
      const add = e.shiftKey || e.ctrlKey || e.metaKey;
      setNodes((ns) => ns.map((n) => (n.id === d.id ? { ...n, selected: true } : add ? n : { ...n, selected: false })));
      if (!add) setEdges((es) => es.map((x) => ({ ...x, selected: false })));
      setSelection(add ? null : { kind: "node", id: d.id });
    };
    el.addEventListener("pointerdown", onDown, true);
    el.addEventListener("pointerup", onUp, true);
    return () => { el.removeEventListener("pointerdown", onDown, true); el.removeEventListener("pointerup", onUp, true); };
  }, []);

  const pickRef = useRef(() => false);
  const selectNode = (id) => { setNodes((ns) => ns.map((n) => (n.selected === (n.id === id) ? n : { ...n, selected: n.id === id }))); setEdges((es) => es.map((x) => (x.selected ? { ...x, selected: false } : x))); setSelection({ kind: "node", id }); };
  const clearSelection = () => { setNodes((ns) => ns.map((n) => (n.selected ? { ...n, selected: false } : n))); setEdges((es) => es.map((x) => (x.selected ? { ...x, selected: false } : x))); setSelection(null); };

  // ---- flow handlers ----
  const dragStart = useRef(null);
  const onNodesChange = (cs) => {
    const arr = cs.toArray ? cs.toArray() : cs;
    if (flowOn) return; // its nodes have fixed sizes and places
    // a closed function moves all its blocks; the blocks of an open program function are moved on screen only
    arr.filter((c) => c.type === "position" && c.position && c.id.startsWith("g|")).forEach((c) => {
      const g = c.id.slice(2);
      setNodes((ns) => { const mine = ns.filter((n) => groups.of(n.id) === g && !inline.hidden.has(n.id)); if (!mine.length) return ns; const x = Math.min(...mine.map((n) => n.position.x)), y = Math.min(...mine.map((n) => n.position.y)), ids = new Set(mine.map((n) => n.id));
        return ns.map((n) => (ids.has(n.id) ? { ...n, position: { x: n.position.x + c.position.x - x, y: n.position.y + c.position.y - y } } : n)); });
    });
    if (localPos) { const m = arr.filter((c) => c.type === "position" && c.position && nodeById[c.id]); if (m.length) setScopePos((o) => ({ ...o, moved: { ...o.moved, ...Object.fromEntries(m.map((c) => [c.id, c.position])) } })); }
    const filtered = arr.filter((c) => nodeById[c.id] && (readOnly || localPos ? c.type === "select" || c.type === "dimensions" : c.type !== "remove"));
    const set = new NodeChangeset(filtered);
    setNodes((n) => set.applyTo(n));
  };
  const onEdgesChange = (cs) => {
    if (flowOn) return;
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
    const type = e.dataTransfer.getData("application/x-bas-block");
    if (!type || readOnly) return;
    addBlock(type, rf.screenToFlowPosition({ x: e.clientX, y: e.clientY }));
  };
  const addBlock = (type, pos, from) => {
    if (flowOn) { showFlow(false); notify("Blocks are placed and wired here. Use Flow to see the circuit again"); }
    pushHist();
    const taken = new Set(nodes.map((n) => n.id));
    const id = newId(type.replace(/_/g, ""), taken);
    const block = { id, type, label: catalog.blocks[type].label, params: defaultParams(catalog, type), position: pos, ...inGroup() };
    const f = from && nodeTypeOf(type) !== "panel" ? portFor(block, from.dir, from.type, () => true) : null;
    if (f) Object.assign(block.params, f.params);
    setNodes((n) => [...n.map((x) => (x.selected ? { ...x, selected: false } : x)), { id, type: nodeTypeOf(type), position: pos, data: { block }, selected: true }]);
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
  const arrange = (fn, key) => { pushHist(key); setNodes((ns) => carryConstants(ns, fn(ns), edges, inline.hidden)); };
  const updateBlock = (id, fn, key) => { pushHist(key); setNodes((n) => n.map((x) => (x.id === id ? { ...x, data: { block: fn({ ...x.data.block, params: { ...x.data.block.params } }) } } : x))); };

  // ---- persistence ----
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
      selectNode(id);
      if (flowOn) goCard(steps.host.get(id), id); else { const g = groups.of(id); if (g !== openFn && (g || openFn)) { goFunction(hasLines ? null : g, id); } else rf.fitView({ nodes: shownAs(id), padding: 0.6, maxZoom: 1.2, duration: 300 }); }
      return true;
    }
    const e = edges.find((x) => x.id === id);
    if (!e) return false;
    setSelection({ kind: "edge", id });
    if (flowOn) { goCard(steps.host.get(e.target) || steps.host.get(e.source), e.target); return true; }
    if (groups.of(e.target) !== openFn) { goFunction(hasLines ? null : groups.of(e.target), e.target); return true; }
    rf.fitView({ nodes: [...shownAs(e.source), { id: e.target }], padding: 0.4, maxZoom: 1.2, duration: 300 });
    return true;
  };
  const saveAsCopy = async (id, name) => {
    await ws({ type: "bas_wiresheet/save_draft", sheet: { ...sheet, id, name }, create: true });
    setDialog(null); await refreshList(); await loadSheet(id); notify(`Your changes were saved as ${name}`);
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
      await refreshList(); await loadSheet(r.imported);
      notify(r.valid ? `Imported ${r.imported}` : `Imported ${r.imported} with validation errors`, r.valid ? "ok" : "warn");
    } catch (e) { notify(`Import failed: ${e.message}`, "bad"); }
  };
  const newSheet = async (id, name, t3) => {
    // a new T3000 program sheet starts with the controller: inputs on the left, outputs on the right
    const face = t3 ? [{ id: "ctl_in", type: "t3_panel_in", label: "Controller Inputs", position: { x: 40, y: 40 }, params: { model: "Auto", show: "All" } },
      { id: "ctl_out", type: "t3_panel_out", label: "Controller Outputs", position: { x: 1100, y: 40 }, params: { model: "Auto", show: "All" } }] : [];
    const s = { schema: SCHEMA, id, name, mode: t3 ? "t3000" : "monitoring", description: "", equipment: [], blocks: face, wires: [], ...(t3 ? { t3000: t3 } : {}) };
    try { await ws({ type: "bas_wiresheet/save_draft", sheet: s, create: true }); } catch (e) { notify(e.message, "bad"); return false; }
    await refreshList(); await loadSheet(id); return true;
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
  const flow = useMemo(() => (hasLines ? buildFlow(steps, { blockOf: (id) => ({ outs: nodeById[id] && !PANEL_TYPES[nodeById[id].data.block.type] ? (catalog.blocks[nodeById[id].data.block.type] || { outputs: [] }).outputs : [] }) }) : null), [steps, hasLines]); // eslint-disable-line
  const program = useMemo(() => (flow ? buildProgram(flow) : null), [flow]);
  const onlyFn = flow && flow.functions.length === 1 ? flow.functions[0].id : null; // a program without comments has one circuit
  // which function a block belongs to; a constant goes with the blocks that use it
  const groups = useMemo(() => {
    const m = new Map(), sec = new Map(steps.cards.map((c) => [c.id, `f${c.section}`])), names = new Map((flow ? flow.functions : []).map((f) => [f.name, f.id]));
    nodes.forEach((n) => { const b = n.data.block, g = b.group ? (hasLines ? names.get(b.group) : b.group) : null; m.set(n.id, g || (hasLines ? sec.get(steps.host.get(n.id)) || null : null)); });
    nodes.forEach((n) => { const b = n.data.block; if (b.type !== "constant" || b.group) return; const to = [...new Set(edges.filter((e) => e.source === n.id).map((e) => m.get(e.target)))]; if (to.length === 1) m.set(n.id, to[0]); });
    return { of: (id) => m.get(id) || null, names: [...new Set(nodes.map((n) => (hasLines ? null : n.data.block.group)).filter(Boolean))] };
  }, [blockKey, steps, flow]); // eslint-disable-line
  const localPos = hasLines && !flowOn && !!openFn && !exporting; // the blocks of one program function: placed for this view only
  const [scopePos, setScopePos] = useState({ key: "", moved: {} });
  const ctxRef = useRef({}); // the latest names; this is worked out before them
  const inGroup = () => (openFn ? { group: hasLines ? ((flow.functions.find((f) => f.id === openFn) || {}).name || undefined) : openFn } : {});
  const view0 = useMemo(() => {
    if (flowOn || exporting || (hasLines && !openFn)) return { nodes: plainNodes, edges: plainEdges };
    const c = ctxRef.current, label = (p) => (c.pointLabel ? c.pointLabel(p) : null);
    const name = (id, port) => { const n = nodeById[id]; if (!n) return id; if (PANEL_TYPES[n.type] || PANEL_TYPES[n.data.block.type]) return label(port) || port; const b = n.data.block, d = catalog.blocks[b.type] || { label: b.type, outputs: [] }; const pt = b.assign || (b.params || {}).point; return (b.assign && label(pt)) || b.assign || blockTitle(b, d, c, id).text; };
    const fnTitle = (id) => { const g = groups.of(id); return g ? (hasLines ? (flow.functions.find((f) => f.id === g) || { name: "" }).name : g) : ""; };
    if (!openFn) return canvasView(plainNodes, plainEdges, { groupOf: groups.of, name });
    const inside = (id) => groups.of(id) === openFn;
    if (!localPos) return canvasView(plainNodes, plainEdges, { inside, name, where: fnTitle });
    const mine = plainNodes.filter((n) => inside(n.id)), size = (n) => ({ w: (n.measured && n.measured.width) || 210, h: (n.measured && n.measured.height) || 110 });
    const pos = layoutColumns(mine.map((n) => ({ id: n.id, ...size(n) })), plainEdges.map((e) => ({ a: e.source, ay: 50, b: e.target, by: 50 })), { gapX: 80, gapY: 24 });
    const moved = scopePos.key === openFn ? scopePos.moved : {};
    return canvasView(plainNodes.map((n) => (pos[n.id] ? { ...n, position: moved[n.id] || pos[n.id] } : n)), plainEdges, { inside, name, where: fnTitle });
  }, [plainNodes, plainEdges, flowOn, exporting, openFn, groups, localPos, scopePos, flow, t3Points]); // eslint-disable-line
  const shownNodes = view0.nodes, shownEdges = view0.edges;
  const constUses = useMemo(() => { const m = {}; edges.forEach((e) => { m[e.source] = (m[e.source] || 0) + 1; }); return m; }, [edges]);
  const wiredIn = useMemo(() => new Set(edges.map((e) => `${e.target}:${e.targetHandle}`)), [edges]);
  // ---- wire auto-routing (orthogonal, around blocks, separated lanes) ----
  const [wireStyle, setWireStyle] = useState(() => { try { return localStorage.getItem("bas_wiresheet.wire_style") || "routed"; } catch { return "routed"; } });
  useEffect(() => { try { localStorage.setItem("bas_wiresheet.wire_style", wireStyle); } catch { /* ignore */ } }, [wireStyle]);
  const nodeIds = useMemo(() => (flowOn ? [] : shownNodes.map((n) => n.id)), [shownNodes, flowOn]);
  const internals = useInternalNodes(nodeIds);
  useEffect(() => {
    const fit = fitPending.current === opened, pack = packPending.current === opened && !openFn;
    if (flowOn || !opened || !(fit || pack) || !internals.length || internals.length !== shownNodes.length) return;
    // measured, and measured as blocks of this sheet: two sheets can use the same block ids
    if (!internals.every((n, i) => n.measured && n.measured.width && n.data.block === shownNodes[i].data.block)) return;
    if (pack) {
      // a generated sheet nobody has arranged: close the gaps of its raster. Positions only, and not an unsaved change
      const first = !packed.current;
      packPending.current = 0; fitPending.current = 0;
      const next = placeNodes(nodes, edges, inline.hidden, programLayout(internals, shownEdges));
      packed.current = positionsOf(next); setNodes(next);
      if (first) rf.setViewport({ x: 10, y: 10, zoom: 0.8 });
      return;
    }
    fitPending.current = 0;
    const at = pendingAt.current; pendingAt.current = null;
    rf.fitView(at && shownNodes.some((n) => n.id === at) ? { nodes: [{ id: at }], padding: 0.6, maxZoom: 1.1 } : { padding: 0.1, maxZoom: 1 });
  });
  const dragging = nodes.some((n) => n.dragging);
  const geometry = useMemo(() => (wireStyle === "curved" || flowOn ? null : wireGeometry(internals, shownEdges)), [internals, shownEdges, wireStyle, flowOn]);
  const [routes, setRoutes] = useState({});
  const routeKey = useRef("");
  useEffect(() => {
    if (!geometry || dragging || geometry.key === routeKey.current) return;
    const t = setTimeout(() => {
      routeKey.current = geometry.key;
      const r = routeAll(geometry.rects, geometry.wires);
      setRoutes(r || {});
    }, 30);
    return () => clearTimeout(t);
  }, [geometry, dragging]);
  // Constants drawn another way take another room: lay the sheet out again, unless blocks were moved since the last time
  const constantsAs = (v) => { if (packed.current && packed.current === positionsOf(nodes)) packPending.current = opened; setView("constants", v); };
  const programOrder = () => { if (readOnly || !hasLines) return; const pos = programLayout(plainNodes, plainEdges); arrange(() => placeNodes(nodes, edges, inline.hidden, pos)); setTimeout(() => rf.fitView({ padding: 0.1, maxZoom: 1, duration: 300 }), 350); };
  const tidy = () => {
    if (readOnly || !nodes.length) return;
    const pos = tidyLayout(shownNodes, shownEdges);
    const minY = Math.min(...shownNodes.map((n) => n.position.y)), minX = Math.min(...shownNodes.map((n) => n.position.x));
    arrange((ns) => ns.map((n) => {
      if (pos[n.id]) return { ...n, position: { x: Math.round(minX + pos[n.id].x), y: Math.round(minY + pos[n.id].y) } };
      const g = !openFn && groups.of(n.id), box = g && shownNodes.find((x) => x.id === `g|${g}`); // the blocks of a closed function move with it
      return box && pos[box.id] ? { ...n, position: { x: Math.round(n.position.x - box.position.x + minX + pos[box.id].x), y: Math.round(n.position.y - box.position.y + minY + pos[box.id].y) } } : n;
    }));
    setTimeout(() => rf.fitView({ padding: 0.15, maxZoom: 1, duration: 300 }), 350);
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
    if (!n) return "#667";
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
    try { return { start: traceStart, ...traceSignal(sheet, catalog, traceStart, RT.expandMacros) }; } catch { return null; }
  }, [traceStart, sheet, catalog]);
  const wiredOut = useMemo(() => new Set(edges.map((e) => `${e.source}:${e.sourceHandle}`)), [edges]);
  // what a controller point is: its label (or description) from HA, from the controller's tables or from Live reads
  const pointLabel = useCallback((pt) => {
    if (!pt) return null;
    const fromHa = pointName(t3Points, pt);
    if (fromHa) return fromHa;
    const m = /^(IN|OUT|VAR)(\d+)$/.exec(pt);
    const row = m && t3Table && (t3Table[m[1]] || []).find((r) => Number(r.index) === Number(m[2]));
    const own2 = (t) => t && String(t).trim() && String(t).trim().toUpperCase() !== pt ? String(t).trim() : null;
    if (row && (own2(row.label) || own2(row.description))) return own2(row.label) || own2(row.description);
    const live = (ctlRows || []).find((r) => `${r.category}${r.index}` === pt);
    return live ? own2(live.label) : null;
  }, [t3Points, t3Table, ctlRows]);
  const selectedId = selection && selection.kind === "node" ? selection.id : null;
  const focus = useMemo(() => (view.highlight && selectedId ? neighbours(selectedId, edges) : null), [view.highlight, selectedId, edges]);
  const setConstant = (id, v) => updateBlock(id, (b) => { b.params.value = v; return b; });
  const toggleFold = (id) => setUnfolded((o) => { const n = new Set(o); if (!n.delete(id)) n.add(id); return n; });
  const ctx = ctxRef.current = { onlyWired: view.usedTerminals && hasLines, view, inline, wiredIn, constUses, unfolded, toggleFold, focus: focus && focus.wires.size ? focus : null, selectedId, selectNode, setConstant, addConstantFor, pointLabel, openExpose: (id) => setDialog({ kind: "expose", id }), trace, setTraceStart, wiredOut, t3Points, t3Device, t3Settings, t3SettingsError, t3Instance, t3Table, selectedPin, pickPin, usedPins, catalog, hass, issuesByBlock, issuesByWire, snapshot, mode, readOnly, equipment, now: mode === MODE.SIM && sim.state ? sim.state.clock : now, nodeById, liveOk, wireColor, routes, wireStyle };

  // ---- Flow view: names, values and the drawing on the canvas ----
  const labelOf = useMemo(() => {
    const m = {};
    nodes.forEach((n) => { const b = n.data.block, p = b.params || {}, pt = b.type === "entity_input" ? p.entity_id : String(p.point || p.name || "").toUpperCase(); if (pt && /^(t3_|cb_local|entity_input|modbus)/.test(b.type)) { const t = blockTitle(b, catalog.blocks[b.type] || { label: "" }, ctx, b.id); if (!t.none && t.text !== (catalog.blocks[b.type] || {}).label && t.text.toUpperCase() !== pt) m[pt] = t.text; } if (PANEL_TYPES[b.type]) edges.forEach((e) => { const pin = e.source === b.id ? e.sourceHandle : e.target === b.id ? e.targetHandle : null; if (pin && pointLabel(pin)) m[pin] = pointLabel(pin); }); });
    nodes.forEach((n) => { const a = n.data.block.assign; if (a && !m[a] && pointLabel(a)) m[a] = pointLabel(a); });
    const pre = commonPrefix(Object.values(m));
    return { get: (p) => { const l = m[p] || ""; return pre && l.toUpperCase().startsWith(`${pre} `) ? l.slice(pre.length + 1) : l; } };
  }, [blockKey, catalog, pointLabel, hass.states]); // eslint-disable-line
  const wireOf = useMemo(() => { const m = {}; edges.forEach((e) => { m[`${e.source}:${e.sourceHandle}`] = m[`${e.source}:${e.sourceHandle}`] || e.id; }); return m; }, [edges]);
  const valueAt = (id, port) => { if (!snapshot) return null; const b = snapshot.blocks[id]; return (b && b.outputs && b.outputs[port]) || (wireOf[`${id}:${port}`] && snapshot.wires[wireOf[`${id}:${port}`]]) || null; };
  const titleOf = (b) => (b ? blockTitle(b, catalog.blocks[b.type] || { label: b.type }, ctx, b.id).text : "");
  const stepCtx = {
    words: { label: labelOf.get, defOf: (id) => steps.simple.get(id), refName: (id, port) => steps.named.get(id) || (() => { const b = nodeById[id] && nodeById[id].data.block, d = b && catalog.blocks[b.type]; const o = d && d.outputs.length > 1 && d.outputs.find((x) => x.id === port); return `${titleOf(b) || id}${o ? ` · ${o.label}` : ""}`; })() },
    blockOf: (id) => nodeById[id] && nodeById[id].data.block, title: titleOf, setConstant, canEdit: !readOnly, live: mode !== MODE.EDIT && !!snapshot,
  };
  /* values of the drawing: what the blocks read, and the rest worked out from it */
  const pointValue = useMemo(() => { const m = new Map(); if (snapshot && flow) nodes.forEach((n) => { const b = n.data.block, o = (snapshot.blocks[b.id] || {}).outputs; if (!o) return; if (PANEL_TYPES[b.type]) Object.entries(o).forEach(([pin, v]) => { if (!m.has(pin)) m.set(pin, v); }); else if (/_read$/.test(b.type)) { const k = pointKey(b); if (!m.has(k)) m.set(k, o.value || o[Object.keys(o)[0]]); } }); return m; }, [snapshot, flow]); // eslint-disable-line
  const good = (x) => (x && x.q === "good" ? x.v : null);
  const fv = useMemo(() => (flow && snapshot ? flowValues(flow, (ref) => (ref ? good(valueAt(ref.id, ref.port)) : null), (p) => good(pointValue.get(p))) : null), [flow, snapshot, pointValue]); // eslint-disable-line
  const boolPoints = useMemo(() => { const x = new Set(); nodes.forEach((n) => { const b = n.data.block; if ((b.params || {}).value_type === "boolean" && pointKey(b)) x.add(pointKey(b)); }); return x; }, [blockKey]); // eslint-disable-line
  const showValue = (node, port, pt) => { if (!fv || mode === MODE.EDIT) return null; const v = fv.out(node, port); if (v === null) return { text: "—", cls: "bad" }; const u = pt && pointValue.get(pt); return fmtPortValue({ v: pt && boolPoints.has(pt) ? Number(v) !== 0 : v === "On" ? true : v === "Off" ? false : v, q: "good", unit: u && u.unit }); };
  const describeSrc = (src) => {
    const n = flow.nodes.get(src.node); if (!n) return "";
    if (n.kind === "set") { const pt = n.rows[Number(src.port.slice(1))].point; return labelOf.get(pt) || pt; }
    if (n.kind === "block") return `${titleOf(nodeById[n.block].data.block)}${n.outputs.length > 1 ? ` · ${(n.outputs.find((o) => o.id === src.port) || {}).label}` : ""}`;
    if (n.kind === "compare") { const side = (i) => (i.lit ? String(i.lit.v) : i.from ? describeSrc(i.from) : ""); return `${side(n.inputs[0])} ${{ "==": "=", "!=": "≠", ">=": "≥", "<=": "≤" }[n.op] || n.op} ${side(n.inputs[1])}`; }
    if (n.kind === "sensor" || n.kind === "pin") return n.kind === "pin" ? describeSrc(n.src) : labelOf.get(n.point) || n.point;
    return n.kind === "gate" ? (n.gate === "and" ? "All conditions" : "Any condition") : n.kind === "delay" ? "Delayed signal" : "Calculated value";
  };
  const shownFn = openFn || onlyFn;
  const nodeOfBlock = (n, id) => !!id && ((n.ref && n.ref.id === id && n.kind !== "pin") || (n.kind === "set" && n.rows.some((q) => q.id === id)) || n.inputs.some((i) => i.lit && i.lit.id === id));
  const flowTrace = useMemo(() => {
    if (!traceStart || !flowOn) return null;
    const list = [...flow.nodes.values()], from = list.filter((n) => (traceStart.kind === "point" ? n.point === traceStart.point || (n.kind === "set" && n.rows.some((q) => q.point === traceStart.point)) : nodeOfBlock(n, traceStart.id) || (!list.some((m) => nodeOfBlock(m, traceStart.id)) && n.card === steps.host.get(traceStart.id)))).map((n) => n.id);
    const links = [...flow.wires.map((w) => [w.from.node, w.to.node]), ...list.filter((n) => n.kind === "pin").map((n) => [n.src.node, n.id]), ...list.flatMap((n) => (n.kind === "set" ? n.rows.filter((q) => q.prev).map((q) => [q.prev.node, n.id]) : []))];
    const walk = (a, b) => { const got = new Set(), q = [...from]; while (q.length) { const x = q.pop(); links.forEach((l) => { if (l[a] === x && !got.has(l[b]) && !from.includes(l[b])) { got.add(l[b]); q.push(l[b]); } }); } return got; };
    return { from: new Set(from), up: walk(1, 0), down: walk(0, 1) };
  }, [traceStart, flowOn, flow]); // eslint-disable-line
  const traceClass = (ids) => { const t = flowTrace; if (!t) return ""; const has = (q) => ids.some((x) => q.has(x)); return has(t.from) ? "trace-start" : has(t.up) ? (has(t.down) ? "trace-both" : "trace-up") : has(t.down) ? "trace-down" : "trace-dim"; };
  const selFlow = selection && selection.flow;
  const flowCtx = {
    live: !!fv && mode !== MODE.EDIT, canEdit: !readOnly, label: labelOf.get, show: showValue, value: (id, port = "out") => (fv ? fv.out(id, port) : null), input: (n, id) => (fv ? fv.input(n, id) : null),
    constant: (id) => nodeById[id] && nodeById[id].data.block, setConstant, title: titleOf, type: (id) => nodeById[id] && nodeById[id].data.block.type, describe: describeSrc,
    fnName: (src) => (flow.functions.find((f) => f.id === (flow.nodes.get(src.node) || {}).fn) || { name: "" }).name,
    selected: (n) => (selFlow ? selFlow === n.id : selection && selection.kind === "node" && n.inputs && nodeOfBlock(n, selection.id)),
    issue: (n) => { const id = n.ref && n.kind !== "pin" && n.ref.id, l = [...((id && issuesByBlock[id]) || []), ...(n.inputs || []).flatMap((i) => (i.lit && i.lit.id && issuesByBlock[i.lit.id]) || [])]; return l.length ? l[0].message : null; },
    trace: (n) => traceClass(n.kind === "output" ? [n.src.node] : [n.node || n.id]), traceFn: (f) => traceClass([...flow.nodes.values()].filter((n) => n.fn === f.key).map((n) => n.id)),
    selectedFn: selection && selection.kind === "fn" ? selection.id : null, open: (id) => goFunction(id),
  };
  // places depend on the program only, so a new value never moves anything
  const flowPlan = useMemo(() => {
    if (!flow) return null;
    const box = wrapper.current && wrapper.current.querySelector(".canvas"), r = box && box.getBoundingClientRect(), room = r && r.width ? { w: r.width - 40, h: r.height - 74 } : { w: 1100, h: 800 };
    if (!shownFn) {
      const items = [...program.sensors.map((n) => ({ id: n.id, ...sizeOf(n), col: "first" })), ...[...program.functions.values()].map((f) => ({ id: f.id, ...fnSize(f) })), ...program.outputs.map((n) => ({ id: n.id, ...sizeOf(n), col: "last" }))];
      const y = (id, port, out) => { const f = program.functions.get(id); return f ? fnPortY(out ? f.outs : f.ins, port) : 24; };
      return { items, pos: layoutColumns(items, program.wires.map((w) => ({ a: w.from.node, ay: y(w.from.node, w.from.port, true), b: w.to.node, by: y(w.to.node, w.to.port) })), { gapX: 110, gapY: 14, pull: false, fit: room }) };
    }
    const list = [...flow.nodes.values()].filter((n) => n.fn === shownFn), items = list.map((n) => ({ id: n.id, ...sizeOf(n) }));
    return { items, pos: layoutColumns(items, flow.wires.filter((w) => w.fn === shownFn).map((w) => ({ a: w.from.node, ay: portY(flow.nodes.get(w.from.node), w.from.port, true), b: w.to.node, by: portY(flow.nodes.get(w.to.node), w.to.port) })), { fit: room }) };
  }, [flow, program, shownFn]);
  const wireState = (src, bool, neg) => { if (!fv || mode === MODE.EDIT) return bool ? "bool" : "num"; const v = fv.out(src.node, src.port); if (v === null) return "none"; if (!bool && typeof v !== "boolean") return "num"; void neg; return Number(v === true || (v !== false && Number(v) !== 0)) ? "on" : "off"; };
  const isBoolOut = (src) => { const n = flow.nodes.get(src.node); return !!n && (["compare", "gate", "delay"].includes(n.kind) || (n.kind === "pin" && isBoolOut(n.src))); };
  const flowNodes = !flowOn || !flowPlan ? null : flowPlan.items.map((it) => {
    const f = !shownFn && program.functions.get(it.id), n = shownFn ? flow.nodes.get(it.id) : f ? null : program.sensors.find((x) => x.id === it.id) || program.outputs.find((x) => x.id === it.id);
    const data = f ? { s: flowCtx, f: { ...f, key: f.id, ins: f.ins.map((p) => { const l = p.src ? describeSrc(p.src) : labelOf.get(p.point) || p.point; return { ...p, label: l, title: `${p.point || ""} ${l}${p.memory ? " · what the last scan left" : ""}` }; }), outs: f.outs.map((o) => ({ ...o, label: describeSrc(o.src), title: `${o.point || ""} ${describeSrc(o.src)}`, value: showValue(o.src.node, o.src.port, o.point) })) } }
      : { s: flowCtx, n: shownFn ? n : { inputs: [], outputs: n.kind === "sensor" ? [{ id: "out" }] : [], ...n } };
    return { id: it.id, type: f ? "fnbox" : "flow", position: flowPlan.pos[it.id], width: it.w, height: it.h, measured: { width: it.w, height: it.h }, draggable: false, connectable: false, data };
  });
  const flowEdges = !flowOn || !flowPlan ? null : (shownFn ? flow.wires.filter((w) => w.fn === shownFn) : program.wires).map((w) => {
    const src = shownFn ? w.from : w.src, hot = selFlow ? selFlow === w.from.node || selFlow === w.to.node : flowCtx.selectedFn ? flowCtx.selectedFn === w.from.node || flowCtx.selectedFn === w.to.node : null;
    const tr = flowTrace && shownFn ? (((flowTrace.up.has(w.from.node) && (flowTrace.up.has(w.to.node) || flowTrace.from.has(w.to.node))) || (flowTrace.down.has(w.to.node) && (flowTrace.down.has(w.from.node) || flowTrace.from.has(w.from.node)))) ? "hot" : "dim") : "";
    return { id: w.id, source: w.from.node, sourceHandle: w.from.port, target: w.to.node, targetHandle: w.to.port, type: "flow", selectable: false, data: { state: wireState(src, w.bool || isBoolOut(src), w.neg), neg: w.neg, back: flowPlan.pos[w.to.node].x <= flowPlan.pos[w.from.node].x, cls: tr || (hot === null || !view.highlight ? "" : hot ? "hot" : "dim") } };
  });
  // a view opens with everything on one screen
  const flowSeen = useRef(""), pendingAt = useRef(null), flowKey = `${opened}|${shownFn || ""}|${mode === MODE.EDIT}`;
  useEffect(() => {
    if (!flowOn || !flowPlan || !flowPlan.items.length || (flowSeen.current === flowKey && !pendingAt.current)) return;
    const at = pendingAt.current, was = flowSeen.current === flowKey; pendingAt.current = null; flowSeen.current = flowKey;
    const box = wrapper.current.querySelector(".canvas").getBoundingClientRect(), top = 54, r = flowPlan.items.map((i) => ({ ...i, ...flowPlan.pos[i.id] }));
    const w = Math.max(...r.map((q) => q.x + q.w)), h = Math.max(...r.map((q) => q.y + q.h)), all = Math.min(1, (box.width - 40) / w, (box.height - top - 20) / h);
    const n = at && r.find((q) => q.id === at);
    if (n && all < 0.6) rf.setCenter(n.x + n.w / 2, n.y + n.h / 2, { zoom: 0.85, duration: was ? 300 : 0 });
    else rf.setViewport({ x: (box.width - w * all) / 2, y: top + Math.max(0, (box.height - top - 20 - h * all) / 2), zoom: all }, { duration: was ? 300 : 0 });
  });
  const goFunction = (id, at = null) => {
    setMenu(null); setPalette(null); setOpenFn(id); setScopePos({ key: id || "", moved: {} });
    if (!at) clearSelection(); // the selection belongs to the level that is left
    pendingAt.current = at; flowSeen.current = "";
    if (!flowOn) fitPending.current = opened;
  };
  const goCard = (cid, block) => {
    if (!cid || !flow) return;
    const list = [...flow.nodes.values()], n = list.find((x) => nodeOfBlock(x, block)) || list.find((x) => x.card === cid && x.kind === "set") || list.filter((x) => x.card === cid && !["sensor", "pin"].includes(x.kind)).pop() || list.find((x) => x.card === cid);
    if (!n) return;
    if (n.fn !== shownFn) goFunction(n.fn, n.id); else pendingAt.current = n.id;
    const id = block || cid.split("#")[0]; selectNode(id); setSelection({ kind: "node", id, flow: n.id });
  };
  const pickCard = (cid) => goCard(cid);
  pickRef.current = (id) => {
    if (flowOn) {
      if (program.functions.has(id)) { clearSelection(); setSelection({ kind: "fn", id }); return true; }
      const outer = !shownFn && (program.sensors.find((x) => x.id === id) || program.outputs.find((x) => x.id === id)), n = outer ? flow.nodes.get(outer.node || outer.src.node) : flow.nodes.get(id);
      if (!n) return true;
      const row = outer && outer.src && n.kind === "set" ? n.rows[Number(outer.src.port.slice(1))] : null, bid = row ? row.id : n.ref ? n.ref.id : n.card.split("#")[0];
      selectNode(bid); setSelection({ kind: "node", id: bid, flow: id }); return true;
    }
    if (id.startsWith("g|")) { clearSelection(); setSelection({ kind: "fn", id: id.slice(2) }); return true; }
    return !nodeById[id];
  };
  const openNode = (id) => { // double-click
    if (flowOn) {
      if (program.functions.has(id)) { goFunction(id); return; }
      const out = !shownFn && program.outputs.find((x) => x.id === id), n = flow.nodes.get(id);
      if (out) goFunction(out.fn, out.src.node); else if (n && n.kind === "pin") goFunction(flow.nodes.get(n.src.node).fn, n.src.node);
      return;
    }
    if (id.startsWith("g|")) { goFunction(id.slice(2)); return; }
    const m = /^(from|to)\|(.+)\|([^|]+)$/.exec(id); if (m && !nodeById[id]) goFunction(groups.of(m[2]), m[2]);
  };
  const showFlow = (on) => {
    if (on === flowOn) return;
    setMenu(null); setPalette(null); flowSeen.current = ""; pendingAt.current = null; setView("flow", on);
    if (!on && !(packPending.current && !openFn)) fitPending.current = opened;
  };
  // stable objects: the canvas measures these nodes, and a new object on every render would never settle
  const goRef = useRef(null); goRef.current = goFunction;
  const canvasNodes = useMemo(() => (flowOn || !groups.names.length ? shownNodes : shownNodes.map((n) => (n.type !== "fnbox" ? n : { ...n, data: { s: { selectedFn: flowCtx.selectedFn, connect: !readOnly, open: (id) => goRef.current(id) },
    f: { ...n.data, key: n.data.name, ins: n.data.ins.map((p) => ({ ...p, title: p.label })), outs: n.data.outs.map((p) => { const k = p.id.lastIndexOf("|"); return { ...p, title: p.label, value: mode === MODE.EDIT ? null : fmtPortValue(valueAt(p.id.slice(0, k), p.id.slice(k + 1))) }; }) } } }))), [shownNodes, flowOn, groups, flowCtx.selectedFn, readOnly, mode, snapshot]); // eslint-disable-line
  const fnList = hasLines ? (flow ? flow.functions : []).map((f) => ({ ...f, key: f.id })) : groups.names.map((g) => ({ key: g, name: g }));
  const fnTitle = shownFn && (fnList.find((f) => f.key === shownFn) || { name: shownFn });
  // grouping: a function of an own sheet is a name on its blocks; the logic and the wires stay the same
  const canGroup = !hasLines && !fixed && !openFn && selectedNodes.length > 1;
  const makeFunction = () => {
    let k = 1; while (groups.names.includes(`Function ${k}`)) k++;
    const g = `Function ${k}`, ids = withOwnConstants(new Set(selectedNodes.map((n) => n.id)), edges, inline.hidden);
    pushHist(); setNodes((ns) => ns.map((n) => (ids.has(n.id) ? { ...n, selected: false, data: { block: { ...n.data.block, group: g } } } : n.selected ? { ...n, selected: false } : n)));
    setView("inspector", true); setSelection({ kind: "fn", id: g });
    setTimeout(() => { const f = wrapper.current && wrapper.current.querySelector('[data-testid="fn-name"]'); if (f) { f.focus(); f.select(); } }, 80);
  };
  const regroup = (g, to) => { pushHist(); setNodes((ns) => ns.map((n) => { if (n.data.block.group !== g) return n; const { group, ...b } = n.data.block; return { ...n, data: { block: to ? { ...b, group: to } : b } }; })); if (openFn === g) setOpenFn(to); setSelection(to ? { kind: "fn", id: to } : null); };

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
    if (!flowOn && !openFn && !groups.names.length) { await exportNow(); return; }
    // the diagram of the document is drawn from the measured blocks: show all of them for a moment
    setExporting(true);
    for (let i = 0; i < 60; i++) { await new Promise((res) => setTimeout(res, 100)); if (runSelected.current.exporting && runSelected.current.ready) break; }
    await new Promise((res) => setTimeout(res, 400));
    try { await runSelected.current.exportNow(); } finally { setExporting(false); flowSeen.current = ""; if (!flowOn) fitPending.current = opened; }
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

  const paletteEntries = () => Object.entries(catalog.blocks).filter(([t]) => !libOnly(t, meta && meta.mode)).filter(([t]) => {
    if (!palette || !palette.from) return true;
    return nodeTypeOf(t) !== "panel" && !!portFor({ id: "", type: t, params: defaultParams(catalog, t) }, palette.from.dir, palette.from.type, () => true);
  }).sort(([a], [b]) => (recent.includes(b) ? recent.length - recent.indexOf(b) : 0) - (recent.includes(a) ? recent.length - recent.indexOf(a) : 0))
    .map(([type, d]) => ({ type, label: d.label, description: d.description, category: d.category, icon: <BlockIcon type={type} />, color: colorOf(type, d) }));
  const describe = (b) => { const d = catalog.blocks[b.type]; return d ? `${d.label} ${blockTitle(b, d, ctx, b.id).text}` : b.type; };
  const search = (q) => (flowOn && q.trim() ? steps.cards.filter((c) => { const t = `${cardText(c, stepCtx.words)} ${c.line ?? ""}`.toLowerCase(); return q.toLowerCase().split(/\s+/).filter(Boolean).every((x) => t.includes(x)); }).map((c) => ({ id: c.id, title: `${c.n}. ${c.kind === "name" && !c.simple ? c.name : cardText(c, stepCtx.words, true).slice(0, 70)}`, detail: c.line !== null ? `line ${c.line}` : "" })) : findBlocks(nodes, q, describe).map((n) => { const b = n.data.block, d = catalog.blocks[b.type], t = d ? blockTitle(b, d, ctx, b.id).text : b.type;
    return { id: n.id, title: b.type === "constant" ? constantText(b) : t, detail: [d && d.label !== t ? d.label : "", b.params && (b.params.point || b.params.entity_id)].filter(Boolean).join(" · ") }; }));
  const nextIssue = () => { const l = errors.length ? errors : issues; if (!l.length) { clearSelection(); return; } issueAt.current = (issueAt.current + 1) % l.length; pickIssue(l[issueAt.current]); if (!l[issueAt.current].block && !l[issueAt.current].wire) clearSelection(); };
  const openMenu = (ev, kind, id) => {
    ev.preventDefault();
    const at = { x: ev.clientX, y: ev.clientY };
    const edit = !readOnly;
    let items;
    if (kind === "node") {
      if (String(id).startsWith("g|") || (flowOn && program.functions.has(id))) {
        const g = flowOn ? id : id.slice(2); pickRef.current(id);
        items = [{ head: (fnList.find((f) => f.key === g) || { name: g }).name }, { label: "Open", onClick: () => goFunction(g), testid: "ctx-open" }, !flowOn && edit && { label: "Rename…", onClick: () => { setView("inspector", true); setTimeout(() => { const f = wrapper.current.querySelector('[data-testid="fn-name"]'); if (f) { f.focus(); f.select(); } }, 60); } },
          !flowOn && edit && { label: "Ungroup", onClick: () => regroup(g, null), testid: "ctx-ungroup" }];
        setPalette(null); setMenu({ at, items }); return;
      }
      const val = ev.target.closest && ev.target.closest("[data-const]");
      if (!flowOn && !nodeById[id]) return;
      if (flowOn) {
        pickRef.current(id); const n = flow.nodes.get(id), sid = val ? val.getAttribute("data-const") : n ? (n.ref ? n.ref.id : n.card.split("#")[0]) : (program.sensors.find((x) => x.id === id) || { ref: { id: null } }).ref.id;
        items = [sid && { head: titleOf(nodeById[sid].data.block) }, sid && { label: "Trace Signal", onClick: () => setTraceStart({ kind: "block", id: sid }), testid: "ctx-trace" }, { label: "Go to Its Function", disabled: !(n && n.kind === "pin") && !program.outputs.some((x) => x.id === id), onClick: () => openNode(id) },
          { label: "Show Blocks", keys: "V", onClick: () => showFlow(false), testid: "ctx-blocks" }].filter(Boolean);
        setPalette(null); setMenu({ at, items }); return;
      }
      const nid = val ? val.getAttribute("data-const") : id, b = nodeById[nid].data.block, many = selectedNodes.length > 1 && selectedNodes.some((n) => n.id === nid);
      if (!many) selectNode(nid);
      items = [{ head: many ? `${selectedNodes.length} blocks` : blockTitle(b, catalog.blocks[b.type] || { label: b.type }, ctx, nid).text },
        !many && { label: "Trace Signal", onClick: () => setTraceStart({ kind: "block", id: nid }), testid: "ctx-trace" },
        !many && edit && { label: "Rename…", onClick: () => { setView("inspector", true); setTimeout(() => { const f = wrapper.current && wrapper.current.querySelector('[data-testid="insp-block-name"]'); if (f) { f.focus(); f.select(); } }, 60); } },
        ...(edit ? ["-", { label: "Duplicate", keys: "Ctrl+D", onClick: () => runSelected.current.duplicate(), testid: "ctx-duplicate" }, { label: "Copy", keys: "Ctrl+C", onClick: () => runSelected.current.copy() },
          ...(many && canGroup ? [{ label: "Make Function", keys: "Ctrl+G", onClick: () => runSelected.current.group(), testid: "ctx-group" }] : []), ...(many ? alignItems() : []), "-", { label: "Delete", keys: "Del", danger: true, onClick: () => runSelected.current.remove(), testid: "ctx-delete" }] : [])];
    } else if (kind === "edge") {
      setSelection({ kind: "edge", id }); setNodes((ns) => ns.map((n) => (n.selected ? { ...n, selected: false } : n))); setEdges((es) => es.map((x) => ({ ...x, selected: x.id === id })));
      const e = edges.find((x) => x.id === id);
      items = [{ head: "Wire" }, { label: "Go to Source", onClick: () => locateOnCanvas("block", e.source) }, { label: "Go to Destination", onClick: () => locateOnCanvas("block", e.target) },
        edit && { label: "Delete Wire", keys: "Del", danger: true, onClick: () => runSelected.current.remove(), testid: "ctx-delete" }];
    } else {
      items = [edit && { label: "Add Block…", keys: "/", onClick: () => openPalette(at), testid: "ctx-add" }, edit && { label: "Paste", keys: "Ctrl+V", disabled: !clipboard.current, onClick: pasteClipboard },
        { label: "Find on Sheet…", keys: "Ctrl+F", onClick: () => setFinding(true) }, { label: "Fit to Window", keys: "F", onClick: () => rf.fitView({ padding: 0.1, maxZoom: 1, duration: 300 }) }];
    }
    setPalette(null); setMenu({ at, items });
  };
  // the menu is built before the right-clicked block is selected: its commands use the selection of the latest render
  const runSelected = useRef({});
  runSelected.current = { exportNow, exporting, showFlow, ready: internals.length > 0 && internals.length === shownNodes.length && internals.every((n) => n.measured && n.measured.width) && fitPending.current !== opened && packPending.current !== opened, locate: (id) => locateOnCanvas("block", id), copy: copySelected, group: makeFunction, remove: deleteSelection, duplicate: () => { if (copySelected()) pasteClipboard(); } };
  const alignItems = () => [{ head: "Align" }, ...[["left", "Left Edges"], ["right", "Right Edges"], ["top", "Top Edges"], ["column", "Space Evenly, Vertical"], ["row", "Space Evenly, Horizontal"]]
    .map(([how, label]) => ({ label, disabled: readOnly || selectedNodes.length < 2, title: selectedNodes.length < 2 ? "Select two or more blocks first" : "", testid: `align-${how}`, onClick: () => { const ids = new Set(selectedNodes.map((n) => n.id)); arrange((ns) => alignNodes(ns, ids, how)); } }))];
  const constantsHidden = nodes.filter((n) => n.data.block.type === "constant").length;
  const pickIssue = (i) => {
    if (i.wire) { clearSelection(); setEdges((e) => e.map((x) => (x.id === i.wire ? { ...x, selected: true } : x))); locateOnCanvas("wire", i.wire); }
    else if (i.block) locateOnCanvas("block", i.block);
  };

  return (
    <Ctx.Provider value={ctx}>
      <div className="app" ref={wrapper}>
        <header className="top">
          <div className="brand">BAS Wire Sheet</div>
          <select value={sheetId || ""} onChange={(e) => { if (leaveOk()) loadSheet(e.target.value); }} data-testid="sheet-select">
            {sheetGroups(sheets).map((g) => <optgroup key={g.name} label={g.name}>{g.sheets.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}</optgroup>)}
          </select>
          <button className="btn sm" onClick={() => setDialog({ kind: "find" })} data-testid="find-sheet" title="Search sheets by name, BACnet instance or program">Find…</button>
          {imported && <span className="badge comm" data-testid="imported-badge" title="Generated from a controller program. It documents that program and cannot be loaded back.">From Program · Documentation</span>}
          <ControllerMatch match={match} onOpen={() => setDialog({ kind: "match" })} />
          {meta && (meta.equipment || []).map((e) => <span key={e.tag} className="badge comm" title={`Since ${e.since} · ${e.source}`}>{e.tag} · Commissioning Pending</span>)}
          <div className="seg" role="tablist">
            {Object.values(MODE).map((m) => <button key={m} className={`seg-b ${mode === m ? "on" : ""}`} onClick={() => setMode(m)} data-testid={`mode-${m}`}>{m}</button>)}
          </div>
          <span className="grow" />
          <span className={`badge role ${role}`}>{role === "editor" ? "Editor" : "Operator · View Only"}</span>
        </header>
        <div className="toolbar">
          <Menu label="Sheet" testid="menu-sheet" items={[
            role === "editor" && { label: "New Sheet…", onClick: () => leaveOk() && setDialog({ kind: "new" }), testid: "new-sheet" },
            role === "editor" && { label: "New from Template…", onClick: () => leaveOk() && setDialog({ kind: "template" }), testid: "new-from-template" },
            role === "editor" && { label: "Import…", onClick: () => leaveOk() && fileInput.current.click(), testid: "import-sheet" },
            role === "editor" && "-",
            { label: "Export", disabled: !sheet, onClick: exportSheet, testid: "export-sheet" },
            { label: "Documentation", disabled: !sheet, onClick: exportDocument, testid: "export-doc" },
            role === "editor" && "-",
            role === "editor" && { label: "Delete Sheet…", danger: true, disabled: !sheet || sheetLocked || activeTargets.length > 0, testid: "delete-sheet",
              title: activeTargets.length ? `Still active on ${activeTargets.join(", ")}. Use Remove from Controller, or Reconcile if another sheet owns the slot.` : "Delete this sheet and its revisions", onClick: () => setDialog({ kind: "delete" }) },
          ]} />
          <input ref={fileInput} type="file" accept="application/json,.json" hidden onChange={(e) => { const f = e.target.files[0]; e.target.value = ""; if (f) importSheet(f); }} data-testid="import-file" />
          {role === "editor" && <>
            <button className={`btn ${dirty ? "primary" : ""}`} disabled={!sheet || mode !== MODE.EDIT || sheetLocked} onClick={saveDraft} title="Ctrl+S" data-testid="save-draft">Save Draft{dirty ? " *" : ""}</button>
            <button className="btn" disabled={!sheet || errors.length > 0 || sheetLocked} onClick={() => setDialog({ kind: "commit" })} title={errors.length ? "Fix validation errors first" : ""} data-testid="save-revision">Save Revision</button>
          </>}
          <Menu label={`Revisions${latestRev ? ` (r${latestRev})` : ""}`} testid="menu-revisions" items={[
            { label: "Revisions and Deployments…", disabled: !info, onClick: () => setDialog({ kind: "revisions" }), testid: "revisions" },
            ...(role === "editor" ? ["-", { head: "Node-RED" },
              { label: "Deploy to Test…", disabled: !latestRev || !targets.length || !!(sheet && sheet.mode === "t3000") || sheetLocked, onClick: () => setDialog({ kind: "deploy", rev: latestRev }), testid: "deploy" },
              { label: "Rollback Test…", disabled: !lastDeploy || sheetLocked, onClick: () => setDialog({ kind: "rollback" }), testid: "rollback" },
              { label: "Publish to Production", disabled: true, title: production.reason, onClick: () => {} }] : []),
          ]} />
          <span className="sep" />
          {hasLines && <div className="seg vw" role="group" aria-label="View of the program">
            <button className={`seg-b ${flowOn ? "on" : ""}`} onClick={() => showFlow(true)} title="The program as functions and circuits (V)" data-testid="view-flow">Flow</button>
            <button className={`seg-b ${flowOn ? "" : "on"}`} onClick={() => showFlow(false)} title="Every block and wire: add, move and connect (V)" data-testid="view-blocks">Blocks</button></div>}
          {role === "editor" && <>
            <button className="btn icon" disabled={mode !== MODE.EDIT || !hist.current.past.length} onClick={undo} title="Undo (Ctrl+Z)" aria-label="Undo" data-testid="undo">↶</button>
            <button className="btn icon" disabled={mode !== MODE.EDIT || !hist.current.future.length} onClick={redo} title="Redo (Ctrl+Shift+Z)" aria-label="Redo" data-testid="redo">↷</button>
            {!flowOn && <Menu label="Arrange" testid="menu-arrange" items={[
              { label: "Tidy Layout", disabled: !sheet || readOnly || imported, onClick: tidy, testid: "tidy-layout", title: imported ? "Generated sheets keep the program layout" : "Arrange blocks left to right by signal flow (undo with Ctrl+Z)" },
              hasLines && { label: "Program Layout", disabled: !sheet || readOnly, onClick: programOrder, testid: "program-layout", title: "Program lines from top to bottom, without empty space (undo with Ctrl+Z)" },
              { label: "Snap to Grid", checked: view.snap, onClick: () => setView("snap", !view.snap), testid: "view-snap" }, "-", !hasLines && { label: "Make Function", keys: "Ctrl+G", disabled: !canGroup, title: canGroup ? "Close the selected blocks into one box with a name" : "Select two or more blocks on the whole sheet first", onClick: makeFunction, testid: "make-function" }, !hasLines && "-", ...alignItems()]} />}
          </>}
          <Menu label="View" testid="menu-view" items={[
            ...(flowOn ? [{ label: "Highlight Connections", checked: view.highlight, onClick: () => setView("highlight", !view.highlight), testid: "view-highlight" }, "-"] : [
            { label: "Compact Blocks", checked: view.compact, onClick: () => setView("compact", !view.compact), testid: "view-compact", title: "Less text on each block; the details are in tooltips and in the inspector" },
            { label: "Highlight Connections", checked: view.highlight, onClick: () => setView("highlight", !view.highlight), testid: "view-highlight" },
            { label: "Auto-route Wires", checked: wireStyle !== "curved", onClick: () => setWireStyle(wireStyle === "curved" ? "routed" : "curved"), testid: "wire-style", title: "Orthogonal auto-routed wires, or curved wires" },
            hasLines && { label: "Only Used Terminals", checked: view.usedTerminals, onClick: () => setView("usedTerminals", !view.usedTerminals), testid: "view-terminals", title: "Controller faceplates of generated sheets show only the terminals the program uses" }, "-"]),
            { label: "Library", keys: "[", checked: view.library, onClick: () => setView("library", !view.library), testid: "view-library" },
            { label: "Inspector", keys: "]", checked: view.inspector, onClick: () => setView("inspector", !view.inspector), testid: "view-inspector" },
            { label: "Map", checked: view.minimap, onClick: () => setView("minimap", !view.minimap), testid: "view-minimap" }, "-",
            { label: "Fit to Window", keys: "F", onClick: () => rf.fitView({ padding: 0.1, maxZoom: 1, duration: 300 }) },
            { label: "Shortcuts…", keys: "?", onClick: () => setDialog({ kind: "shortcuts" }), testid: "shortcuts" }]} />
          {!flowOn && <label className="tb-field" title="How constants are drawn. The sheet and the program stay the same.">Constants{constantsHidden ? ` (${constantsHidden})` : ""}
            <select value={view.constants} onChange={(e) => constantsAs(e.target.value)} data-testid="view-constants"><option value="inline">On the input</option><option value="small">Small</option><option value="full">Full block</option></select></label>}
          <button className="btn" disabled={!sheet} onClick={() => setFinding(!finding)} title="Find a block on this sheet (Ctrl+F)" data-testid="find-block">Find</button>
          {trace && <button className="btn trace-clear" onClick={() => setTraceStart(null)} title="Esc" data-testid="trace-clear">Clear Trace</button>}
          {role === "editor" && sheet && sheet.mode === "t3000" && <>
            <span className="sep" />
            {imported && <button className="btn primary" onClick={() => leaveOk() && setDialog({ kind: "editable" })} title="Make an editable copy of this generated sheet that can be sent to the controller" data-testid="make-editable">Make Editable</button>}
            {!imported && <button className="btn" onClick={() => setDialog({ kind: "t3compile" })} data-testid="t3-compile">Compile T3000</button>}
            {!imported && <button className="btn primary send" disabled={sheetLocked || mode !== MODE.EDIT || errors.length > 0} title={errors.length ? "Fix validation errors first" : "Save, compile and load this sheet to its controller in one step"} onClick={() => setDialog({ kind: "send" })} data-testid="t3-send">Send to Controller</button>}
            <button className="btn" disabled={sheetLocked || !t3Instance} title="Program status on the controller: start, stop, remove, send" onClick={() => setDialog({ kind: "t3upload" })} data-testid="t3-upload">Controller…</button>
          </>}
          <span className="grow" />
          {lastDeploy && <span className="muted small">Test: r{lastDeploy.rev ?? "—"} {lastDeploy.status}</span>}
          <button className={`vstate ${errors.length ? "bad" : issues.length ? "warn" : "ok"}`} onClick={nextIssue} title={issues.length ? "Go to the next problem" : ""} data-testid="validation">{errors.length ? `${errors.length} Validation Error(s) ›` : issues.length ? `${issues.length} Warning(s) ›` : "Validation Passed"}</button>
        </div>
        <div className={`main ${view.library ? "" : "no-lib"} ${view.inspector ? "" : "no-insp"}`}>
          {view.library && <aside className="lib">
            <div className="pane-h">{{ blocks: "Block Library", templates: "Templates", functions: "Functions" }[libTab]}<button className="pane-x" onClick={() => setView("library", false)} title="Hide ( [ )" aria-label="Hide the block library" data-testid="hide-library">‹</button></div>
            <div className="lib-tabs" role="tablist">{[["blocks", "Blocks"], ["templates", "Templates"], ["functions", "Functions"]].map(([k, l]) => <button key={k} role="tab" aria-selected={libTab === k} className={libTab === k ? "on" : ""} onClick={() => setLibTab(k)} data-testid={`lib-tab-${k}`}>{l}</button>)}</div>
            {libTab === "functions" && <FunctionList list={fnList} current={shownFn || (selection && selection.kind === "fn" && selection.id)} onGo={(g) => goFunction(g)} />}
            {libTab !== "functions" && <input className="lib-search" placeholder={libTab === "blocks" ? "Search blocks" : "Search templates"} value={libFilter} onChange={(e) => setLibFilter(e.target.value)} data-testid="lib-search" />}
            {libTab === "templates" && <TemplateList list={templates.list} error={templates.error} q={libFilter.trim().toLowerCase()} disabled={role !== "editor"} onPick={(id) => leaveOk() && setDialog({ kind: "template", id })} />}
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
                <label className="lib-other muted small"><input type="checkbox" checked={view.otherBlocks} onChange={(e) => setView("otherBlocks", e.target.checked)} data-testid="lib-other" /> Show blocks for other sheet types</label>
              </>;
            })()}
            {libTab === "blocks" && readOnly && <div className="muted small pad">{imported ? "This sheet documents a controller program. Use Make Editable to change a copy." : role === "editor" ? "Switch to Edit mode to change the sheet." : "View only. Editing requires editor permission."}</div>}
          </aside>}
          <section className={`canvas ${far ? "far" : ""} ${view.compact ? "compact" : ""}`} onPointerMove={(e) => { pointer.current = { x: e.clientX, y: e.clientY }; }} onPointerLeave={() => { pointer.current = null; }}
            onDoubleClick={(e) => { if (e.target.classList && e.target.classList.contains("react-flow__pane")) openPalette({ x: e.clientX, y: e.clientY }); }} onDragOver={(e) => { e.preventDefault(); e.dataTransfer.dropEffect = "move"; }} onDrop={onDrop}>
            {mode !== MODE.EDIT && <div className={`canvas-mode ${mode === MODE.SIM ? "sim" : "live"}`}>{mode === MODE.SIM ? "SIMULATION · values are simulated" : liveOk ? (liveSnap.controller ? `LIVE MONITORING · ${CONTROLLER_TEXT[liveSnap.controller] || liveSnap.controller}` : (liveSnap.runtime && liveSnap.runtime.host === "home-assistant" ? `LIVE MONITORING · running in Home Assistant · r${liveSnap.revision} · updated ${fmtAge(now - liveNow.received_at)} ago` : liveSnap.browser ? `LIVE MONITORING · calculated in this browser from Home Assistant states · timers started ${fmtAge(now - liveSnap.started_at)} ago` : `LIVE MONITORING · runtime rev ${liveSnap.revision} · updated ${fmtAge(now - liveNow.received_at)} ago`)) : "LIVE MONITORING · No live telemetry from the runtime"}</div>}
            {!view.library && <button className="pane-tab left" onClick={() => setView("library", true)} title="Show the library ( [ )" data-testid="show-library">Library ›</button>}
            {!view.inspector && <button className="pane-tab right" onClick={() => setView("inspector", true)} title="Inspector ( ] )" data-testid="show-inspector">‹ Inspector</button>}
            {fnTitle && !onlyFn && <div className="crumbs" data-testid="crumbs"><button className="btn sm" onClick={() => goFunction(null)} data-testid="back-to-program">← {hasLines ? "Program" : "Sheet"}</button><b title={fnTitle.text || undefined}>{fnTitle.name}</b></div>}
            {sheet && !nodes.length && role === "editor" && <div className="fl-empty" data-testid="empty-sheet"><b>This sheet is empty</b><span>Drag a block here from the library, or start from a template.</span><button className="btn" onClick={() => { setView("library", true); setLibTab("templates"); }}>Show Templates</button></div>}
            {finding && <FindBar search={search} onGo={(id) => (flowOn ? pickCard(id) : locateOnCanvas("block", id))} onClose={() => setFinding(false)} />}
            <ReactFlow nodes={flowNodes || canvasNodes} edges={flowEdges || shownEdges} onNodeDoubleClick={(_, n) => openNode(n.id)} nodeTypes={nodeTypes} edgeTypes={edgeTypes}
              onNodesChange={onNodesChange} onEdgesChange={onEdgesChange} onConnect={onConnect} onConnectEnd={onConnectEnd}
              onNodeContextMenu={(ev, n) => openMenu(ev, "node", n.id)} onEdgeContextMenu={(ev, e) => { if (flowOn) ev.preventDefault(); else openMenu(ev, "edge", e.id); }} onPaneContextMenu={(ev) => openMenu(ev, "pane")}
              snapToGrid={view.snap} snapGrid={GRID} zoomOnDoubleClick={false} disableKeyboardA11y
              onNodeDragStart={() => { dragStart.current = localPos ? null : snapshotState(); }}
              onNodeDragStop={() => { const was = dragStart.current; if (was) { hist.current.past.push(was); hist.current.future = []; hist.current.last = null; dragStart.current = null; setDirty(true); setNodes((ns) => carryConstants(was.nodes, ns, edges, inline.hidden)); } }}
              onNodeClick={(ev, n) => { if (Date.now() - constClick.current < 500) return; const pk = pinClick.current; pinClick.current = null; if (flowOn || !nodeById[n.id]) { pickRef.current(n.id); return; } setSelection({ kind: "node", id: n.id, ...(pk && pk.id === n.id && Date.now() - pk.at < 1000 ? { pin: pk.pin } : {}) }); }}
              onEdgeClick={(_, e) => { if (!flowOn) setSelection({ kind: "edge", id: e.id }); }}
              onPaneClick={(ev) => { const path = ev.nativeEvent && ev.nativeEvent.composedPath ? ev.nativeEvent.composedPath() : []; if (path.some((el) => el.classList && (el.classList.contains("react-flow__node") || el.classList.contains("react-flow__edge")))) return; setSelection(null); }}
              nodesDraggable={!fixed} nodesConnectable={!fixed} elementsSelectable deleteKeyCode={null} multiSelectionKeyCode={["Meta", "Control", "Shift"]}
              minZoom={0.1} maxZoom={2.5} proOptions={{ hideAttribution: true }} fitView fitViewOptions={{ maxZoom: 1 }} colorMode="dark">
              <Background gap={20} size={1} color="#243041" />
              <Controls showInteractive={false} />
              {view.minimap && !flowOn && <MiniMap pannable zoomable nodeColor={(n) => (!n.data.block /* a closed function or a node of the other view */ ? "#3b4a5e" : (issuesByBlock[n.id] || []).some((i) => i.severity === "error") ? "#e5484d" : issuesByBlock[n.id] ? "#e08a2e" : (CATEGORY_STYLE[(catalog.blocks[n.data.block.type] || {}).category] || {}).color || "#3b4a5e")} maskColor="rgba(10,14,20,.7)" />}
            </ReactFlow>
          </section>
          {view.inspector && <aside className="insp-pane">
            <div className="pane-h">Inspector<button className="pane-x" onClick={() => setView("inspector", false)} title="Hide ( ] )" aria-label="Hide the inspector" data-testid="hide-inspector">›</button></div>
            {selNode ? (
              <>
              <InWords steps={steps} id={selNode.id} pin={selection.pin} s={stepCtx} onGo={flowOn || !hasLines ? null : (cid) => { showFlow(true); setTimeout(() => runSelected.current.locate(cid.split("#")[0]), 300); }} />
              {selection.pin && PANEL_TYPES[selNode.data.block.type] && (
                <TerminalPanel key={`${selNode.id}:${selection.pin}`} ws={ws} c={ctx} node={selNode} pin={selection.pin} edges={edges} canEdit={role === "editor"} TrendChart={TrendChart}
                  onPinType={(t) => updateBlock(selNode.id, (b) => { b.params.pins = { ...(b.params.pins || {}), [selection.pin]: t }; return b; })}
                  onReloadTable={() => setTableTick((x) => x + 1)} />
              )}
              <Details key={`${selNode.id}:${flowOn}`} fold={flowOn && (!!selNode.data.block.assign || ["and", "or", "not"].includes(selNode.data.block.type))}><BlockInspector node={selNode}
                onParam={(k, v) => updateBlock(selNode.id, (b) => { b.params[k] = v; return b; }, `${selNode.id}.${k}`)}
                onLabel={(v) => updateBlock(selNode.id, (b) => { b.label = v; return b; }, `${selNode.id}#label`)}
                onDelete={flowOn ? null : deleteSelection} /></Details>
              <TraceControls node={selNode} pin={selection.pin && PANEL_TYPES[selNode.data.block.type] ? selection.pin : null} />
              {trendEntity && <div className="insp"><TrendChart key={trendEntity} ws={ws} entityId={trendEntity} title={selNode.data.block.label || trendEntity} /></div>}
              </>
            ) : selection && selection.kind === "fn" && fnList.some((f) => f.key === selection.id) ? (
              <FunctionInspector key={selection.id} f={fnList.find((f) => f.key === selection.id)} box={flowOn ? (flowNodes.find((n) => n.id === selection.id) || { data: {} }).data.f : (shownNodes.find((n) => n.id === `g|${selection.id}`) || { data: null }).data} own={!hasLines && !readOnly} names={groups.names} onOpen={() => goFunction(selection.id)} onRename={(t) => regroup(selection.id, t)} onUngroup={() => regroup(selection.id, null)} />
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
          </aside>}
        </div>
        {sheet && mode !== MODE.EDIT && (
          <div className="bottom">
            {mode === MODE.SIM && <SimPanel sim={sim} sheet={sheet} label={labelOf.get} />}
            {mode === MODE.LIVE && meta && meta.mode === "t3000" && <div className="muted small pad" data-testid="t3-live-note">Point values come from the controller through Home Assistant (points without an entity are read straight from the controller every 5 s) and logic between blocks is recalculated from them. Timers, latches, PI and local variables are read from the running controller program every 10 s (read only) when it matches this sheet; otherwise they show No Telemetry.</div>}
            {mode === MODE.LIVE && !liveOk && <div className="notel pad">No Telemetry: no result from the Node-RED runtime for this sheet{liveNow ? ` (last ${fmtAge(now - liveNow.received_at)} ago)` : ""}. Deploy a revision to the test runtime to monitor.</div>}
            <PointsTable sheet={sheet} snapshot={snapshot} equipment={equipment} />
          </div>
        )}
        {toast && <div className={`toast ${toast.kind}`}>{toast.msg}</div>}
        {menu && <ContextMenu at={menu.at} items={menu.items} onClose={() => setMenu(null)} />}
        {palette && <Palette at={palette.at} title={palette.from ? "Add and connect…" : "Add a block…"} entries={paletteEntries()} onClose={() => setPalette(null)}
          onPick={(t) => { const p = rf.screenToFlowPosition(palette.at); addBlock(t, view.snap ? { x: Math.round(p.x / 10) * 10, y: Math.round(p.y / 10) * 10 } : p, palette.from); setPalette(null); }} />}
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
          await refreshList(); await loadSheet(created[0]); setDialog(null);
          notify(`Created ${created.join(" and ")}${invalid ? " with validation issues" : ""}`, invalid ? "warn" : "ok");
        }} />}
        {dialog && dialog.kind === "new" && <NewDialog onClose={() => setDialog(null)} onCreate={async (id, name, t3) => { if (await newSheet(id, name, t3)) setDialog(null); }} />}
        {dialog && dialog.kind === "commit" && <CommitDialog onClose={() => setDialog(null)} onCommit={async (n) => { try { await commit(n); setDialog(null); } catch (e) { notify(e.message, "bad"); } }} />}
        {dialog && dialog.kind === "revisions" && info && (
          <RevisionsDialog onCompare={() => setDialog({ kind: "compare" })} info={info} role={role} onClose={() => setDialog(null)}
            onView={async (rev) => { const d = await ws({ type: "bas_wiresheet/get", sheet_id: sheetId, revision: rev }); await loadSheet(sheetId, d.revision_sheet); setMode(MODE.EDIT); setDialog(null); notify(`Viewing revision ${rev} (not saved as draft)`, "warn"); setDirty(true); }}
            onRestore={async (rev) => { try { await ws({ type: "bas_wiresheet/restore", sheet_id: sheetId, revision: rev, expected_version: draftVersion }); } catch (e) { if (conflictPrompt(e)) return; throw e; } await loadSheet(sheetId); setDialog(null); notify(`Revision ${rev} restored as draft`); }}
            onDeploy={(rev) => setDialog({ kind: "deploy", rev })} />
        )}
        {dialog && dialog.kind === "send" && <SendDialog ws={ws} sheet={sheet} draftVersion={draftVersion} onClose={() => setDialog(null)}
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
          onImported={async (id) => { setDialog(null); if (!leaveOk()) { await refreshList(); return; } await refreshList(); await loadSheet(id); notify(`Opened ${id}: the program as it is on the controller now`); }} />}
        {dialog && dialog.kind === "find" && <FindSheetDialog ws={ws} Modal={Modal} onClose={() => setDialog(null)}
          onOpen={async (id) => { setDialog(null); if (!leaveOk()) return; await loadSheet(id); }}
          onReconcile={(tgt) => { const [, i, p] = tgt.split(":"); setDialog({ kind: "reconcile", instance: Number(i), slot: Number(p) }); }} />}
        {dialog && dialog.kind === "reconcile" && <ReconcileDialog ws={ws} Modal={Modal} instance={dialog.instance} slot={dialog.slot} onClose={() => setDialog(null)}
          onDone={async () => { await refreshList(); if (sheetId) setInfo(await ws({ type: "bas_wiresheet/get", sheet_id: sheetId })); }} />}
        {dialog && dialog.kind === "conflict" && <DraftConflictDialog Modal={Modal} message={dialog.message} onClose={() => setDialog(null)}
          onReload={async () => { setDialog(null); await loadSheet(sheetId); notify("Reloaded the saved draft"); }} onSaveCopy={saveAsCopy} />}
        {dialog && dialog.kind === "delete" && <DeleteDialog ws={ws} sheet={sheet} onClose={() => setDialog(null)} onDone={async () => { setDialog(null); const r = await ws({ type: "bas_wiresheet/list" }); await refreshList(); if (r.sheets.length) await loadSheet(r.sheets[0].id); else window.location.reload(); notify("Sheet deleted"); }} />}
        {dialog && dialog.kind === "editable" && <EditableDialog ws={ws} sheet={sheet} onClose={() => setDialog(null)}
          onPick={(bid) => { setDialog(null); locateOnCanvas("block", bid); }}
          onOpen={async (id) => { setDialog(null); await refreshList(); await loadSheet(id); setMode(MODE.EDIT); notify(`Opened ${id}: editable copy`); }} />}
        {dialog && dialog.kind === "t3compile" && <T3CompileDialog ws={ws} sheet={sheet} onClose={() => setDialog(null)} />}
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
}

/** Block settings, folded in the Flow view for blocks whose sentence already says everything. */
/** Inspector of a function: its name, what goes in and what comes out. */
function FunctionInspector({ f, box, own, names, onOpen, onRename, onUngroup }) {
  const [name, setName] = useState(f.name), t = name.trim(), taken = t !== f.name && names.includes(t);
  const done = () => { if (t && !taken && t !== f.name) onRename(t); else setName(f.name); };
  return (
    <div className="insp" data-testid="fn-inspector">
      <h3>{own ? "Function" : f.name}</h3>
      {f.text && <div className="muted small">{f.text}{f.line ? ` · line ${f.line}` : ""}</div>}
      {own && <label className="field"><span>Name</span><input value={name} onChange={(e) => setName(e.target.value)} onBlur={done} onKeyDown={(e) => { if (e.key === "Enter") done(); }} data-testid="fn-name" /></label>}
      {taken && <div className="errtxt">Another function has this name.</div>}
      <div className="row"><button className="btn sm primary" onClick={onOpen} data-testid="fn-open">Open</button>{own && <button className="btn sm" onClick={onUngroup} title="Show its blocks on the sheet again. Blocks and wires stay the same." data-testid="fn-ungroup">Ungroup</button>}</div>
      {box && [["Goes in", box.ins], ["Comes out", box.outs]].map(([h, l]) => <React.Fragment key={h}><div className="pane-h sub">{h}</div>{(l || []).length ? l.map((p) => <div key={p.id} className="kv"><span>{p.label}{p.memory ? " (last scan)" : ""}</span><b>{p.value ? p.value.text : p.point && p.point !== p.label ? p.point : ""}</b></div>) : <div className="muted small">Nothing</div>}</React.Fragment>)}
    </div>);
}
function Details({ fold, children }) { return fold ? <details className="insp-more"><summary>Block Details</summary>{children}</details> : children; }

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

function NewDialog({ onClose, onCreate }) {
  const [name, setName] = useState("");
  const [kind, setKind] = useState("monitoring");
  const [t3, setT3] = useState({ device_instance: null, program_slot: 16, work_vars: ["VAR125-128"] });
  const id = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 64);
  const ready = id && (kind === "monitoring" || (t3.device_instance !== null && t3.program_slot));
  return (
    <Modal title="New Sheet" onClose={onClose} actions={<button className="btn primary" disabled={!ready} onClick={() => onCreate(id, name, kind === "t3000" ? t3 : null)} data-testid="create-sheet">Create</button>}>
      <label className="field"><span>Name</span><input autoFocus value={name} onChange={(e) => setName(e.target.value)} data-testid="new-name" /></label>
      <label className="field"><span>Type</span><select value={kind} onChange={(e) => setKind(e.target.value)} data-testid="new-kind"><option value="monitoring">Monitoring (Home Assistant)</option><option value="t3000">T3000 Controller Program</option></select></label>
      {kind === "t3000" && <T3Fields value={t3} onChange={setT3} />}
      <div className="kv"><span>Sheet ID</span><b className="mono">{id || "—"}</b></div>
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
function T3CompileDialog({ ws, sheet, onClose }) {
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
          <div className="kv"><span>Writes</span><b className="mono">{r.writes.join(", ")}</b></div>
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
function SendDialog({ ws, sheet, draftVersion, onClose, onDone }) {
  // Preview first, without saving: the local draft is compiled as it is and the slot is read. Nothing is saved, no
  // revision is created and nothing is written until Send is confirmed; closing the dialog leaves everything as it was.
  const [check, setCheck] = useState(null);
  const [err, setErr] = useState(null);
  const [stale, setStale] = useState(false);
  const [busy, setBusy] = useState(true);
  const [start, setStart] = useState(true);
  const [done, setDone] = useState(null);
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
      const r = await ws({ type: "bas_wiresheet/t3_send_apply", token: check.token, start, sheet });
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
      actions={check && !done && <button className="btn primary" disabled={busy} onClick={send} data-testid="send-apply">{check.kind === "replace" ? `Replace Program ${check.program}` : `Load Program ${check.program}`}{start ? " and Run" : ""}</button>}>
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
        <div className="kv"><span>Writes</span><b className="mono">{check.writes.join(", ") || "None"}</b></div>
        {check.modbus_reads.length > 0 && <div className="kv"><span>Modbus reads</span><b className="mono">{check.modbus_reads.join(", ")}</b></div>}
        {(check.warnings || []).map((w) => <div key={w} className="warn-txt small" data-testid="send-warning">{w}</div>)}
        {check.diff.length > 0 ? <pre className="mono small diff" data-testid="send-diff">{check.diff.slice(2).map((l, i) => <div key={i} className={l[0] === "+" ? "add" : l[0] === "-" ? "del" : l[0] === "@" ? "hunk" : ""}>{l}</div>)}</pre>
          : <pre className="mono small">{check.listing}</pre>}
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

export default function App({ hass }) {
  const [boot, setBoot] = useState(null);
  const [err, setErr] = useState(null);
  useEffect(() => { hass.callWS({ type: "bas_wiresheet/catalog" }).then((b) => { RT.setMacroCatalog(b.catalog.blocks); setBoot(b); }).catch((e) => setErr(e.message)); }, []); // eslint-disable-line
  if (err) return <div className="app"><div className="notel pad">BAS Wire Sheet backend error: {err}</div></div>;
  if (!boot) return <div className="app"><div className="muted pad">Loading BAS Wire Sheet…</div></div>;
  return <Shell hass={hass} boot={boot} />;
}

function Shell({ hass, boot }) {
  const [view, setViewNow] = useState("sheets");
  const setView = (v) => { if (v !== view && leaveOk()) setViewNow(v); }; // leaving the editor closes the open sheet
  const [openSheet, setOpenSheet] = useState(null);
  const policy = boot.access_policy || {};
  const broad = [policy.unrestricted && "unrestricted", policy.full_access_all_devices && "full_access_all_devices"].filter(Boolean);
  return (
    <div className="shell">
      {(broad.length > 0 || policy.unlock_protected_points) && <div className="warn-txt small pad" data-testid="access-policy">
        {broad.length > 0 && `Broad controller access is on (${broad.join(", ")}). Safety and Commissioning Pending points stay locked and destructive actions still need confirmation. `}
        {policy.unlock_protected_points && "unlock_protected_points is set but no longer unlocks anything."}
      </div>}
      <nav className="shell-nav">
        <button className={`seg-b ${view === "sheets" ? "on" : ""}`} onClick={() => setView("sheets")} data-testid="view-sheets">Wire Sheets</button>
        <button className={`seg-b ${view === "t3000" ? "on" : ""}`} onClick={() => setView("t3000")} data-testid="view-t3000">T3000 Explorer</button>
        <button className={`seg-b ${view === "history" ? "on" : ""}`} onClick={() => setView("history")} data-testid="view-history">History</button>
        {(boot.simulators || []).length > 0 && <button className={`seg-b ${view === "simulator" ? "on" : ""}`} onClick={() => setView("simulator")} data-testid="view-simulator">Simulator</button>}
        {boot.mcp && boot.mcp.enabled && boot.role === "editor" && <button className={`seg-b ${view === "approvals" ? "on" : ""}`} onClick={() => setView("approvals")} data-testid="view-approvals">MCP Approvals</button>}
      </nav>
      {view === "simulator" ? <Simulator hass={hass} admin={!!boot.is_admin} /> : view === "approvals" ? <Approvals hass={hass} /> : view === "history" ? <History hass={hass} role={boot.role} /> : view === "sheets" ? <ReactFlowProvider><Editor key={openSheet || "editor"} hass={hass} boot={boot} initialSheet={openSheet} /></ReactFlowProvider> : <div className="app"><Explorer hass={hass} role={boot.role} onOpenSheet={(id) => { setOpenSheet(id); setView("sheets"); }} /></div>}
    </div>
  );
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
