// Editor helpers drawn over or around the canvas: menus, add-block palette, find on sheet, values on inputs, shortcuts.
import React, { useEffect, useRef, useState } from "react";
import { Handle, Position } from "@xyflow/react";
import { constantName, constantText } from "./view.js";

/** Toolbar menu. Items: {label, onClick, disabled, title, testid, checked, danger} · "-" for a line · {head}. */
export function Menu({ label, items, testid, title }) {
  const [open, setOpen] = useState(false);
  const box = useRef(null);
  useEffect(() => {
    if (!open) return undefined;
    const down = (e) => { if (!e.composedPath().includes(box.current)) setOpen(false); };
    const key = (e) => { if (e.key === "Escape") { e.stopImmediatePropagation(); setOpen(false); } };
    window.addEventListener("pointerdown", down, true); window.addEventListener("keydown", key, true);
    return () => { window.removeEventListener("pointerdown", down, true); window.removeEventListener("keydown", key, true); };
  }, [open]);
  return (
    <div className="menu" ref={box}>
      <button className={`btn ${open ? "open" : ""}`} aria-haspopup="menu" aria-expanded={open} title={title} onClick={() => setOpen(!open)} data-testid={testid}>{label} <i className="caret" /></button>
      {open && <MenuList items={items} onDone={() => setOpen(false)} />}
    </div>
  );
}

function MenuList({ items, onDone, style }) {
  return (
    <div className="menu-list" role="menu" style={style}>
      {items.filter(Boolean).map((it, k) => (it === "-" ? <hr key={k} /> : it.head ? <div key={k} className="menu-head">{it.head}</div> : (
        <button key={k} role={it.checked === undefined ? "menuitem" : "menuitemcheckbox"} aria-checked={it.checked} disabled={it.disabled} title={it.title || ""}
          className={it.danger ? "danger" : ""} data-testid={it.testid} onClick={() => { onDone(); it.onClick(); }}>
          <span className="tick">{it.checked ? "✓" : ""}</span><span className="grow">{it.label}</span>{it.keys && <kbd>{it.keys}</kbd>}
        </button>
      )))}
    </div>
  );
}

export function ContextMenu({ at, items, onClose }) {
  const box = useRef(null);
  const [pos, setPos] = useState({ left: at.x, top: at.y });
  useEffect(() => {
    const r = box.current.getBoundingClientRect(); // keep the menu on the screen
    setPos({ left: Math.max(4, Math.min(at.x, window.innerWidth - r.width - 8)), top: Math.max(4, Math.min(at.y, window.innerHeight - r.height - 8)) });
    const down = (e) => { if (!e.composedPath().includes(box.current)) onClose(); };
    const key = (e) => { if (e.key === "Escape") { e.stopImmediatePropagation(); onClose(); } };
    window.addEventListener("pointerdown", down, true); window.addEventListener("keydown", key, true);
    return () => { window.removeEventListener("pointerdown", down, true); window.removeEventListener("keydown", key, true); };
  }, [at]); // eslint-disable-line
  return <div className="ctx-menu" ref={box} style={pos} data-testid="context-menu"><MenuList items={items} onDone={onClose} /></div>;
}

/** Add a block by typing its name. entries: [{type, label, description, icon, color, category}] already filtered. */
export function Palette({ at, title, entries, onPick, onClose }) {
  const [q, setQ] = useState("");
  const [cur, setCur] = useState(0);
  const box = useRef(null);
  const w = q.trim().toLowerCase();
  const starts = (e) => (e.label.toLowerCase().startsWith(w) ? 0 : e.label.toLowerCase().includes(w) ? 1 : 2);
  const list = entries.filter((e) => !w || `${e.label} ${e.description} ${e.category}`.toLowerCase().includes(w));
  if (w) list.sort((a, b) => starts(a) - starts(b));
  useEffect(() => {
    const down = (e) => { if (!e.composedPath().includes(box.current)) onClose(); };
    window.addEventListener("pointerdown", down, true);
    return () => window.removeEventListener("pointerdown", down, true);
  }, []); // eslint-disable-line
  useEffect(() => { const el = box.current && box.current.querySelector(".pal-item.on"); if (el) el.scrollIntoView({ block: "nearest" }); }, [cur]);
  const key = (e) => {
    if (e.key === "Escape") onClose();
    else if (e.key === "ArrowDown") setCur(Math.min(list.length - 1, cur + 1));
    else if (e.key === "ArrowUp") setCur(Math.max(0, cur - 1));
    else if (e.key === "Enter") { if (list[cur]) onPick(list[cur].type); }
    else return;
    e.preventDefault(); e.stopPropagation();
  };
  return (
    <div className="palette" ref={box} data-testid="palette" style={{ left: Math.max(4, Math.min(at.x, window.innerWidth - 310)), top: Math.max(4, Math.min(at.y, window.innerHeight - 370)) }}>
      <input autoFocus placeholder={title} value={q} onChange={(e) => { setQ(e.target.value); setCur(0); }} onKeyDown={key} data-testid="palette-search" />
      <div className="pal-list">
        {list.map((e, k) => (
          <div key={e.type} className={`pal-item ${k === cur ? "on" : ""}`} style={{ "--cat": e.color }} title={e.description} onMouseMove={() => k !== cur && setCur(k)} onClick={() => onPick(e.type)} data-testid={`pal-${e.type}`}>
            <span className="lib-icon">{e.icon}</span><span className="grow">{e.label}</span><span className="muted small">{e.category}</span>
          </div>
        ))}
        {!list.length && <div className="muted pad small">No block matches.</div>}
      </div>
    </div>
  );
}

/** Find on the open sheet: Enter / Shift+Enter walk through the matches. */
export function FindBar({ search, onGo, onClose }) {
  const [q, setQ] = useState("");
  const [cur, setCur] = useState(-1);
  const hits = search(q);
  const go = (k) => { if (!hits.length) return; const i = (k + hits.length) % hits.length; setCur(i); onGo(hits[i].id); };
  return (
    <div className="findbar" data-testid="findbar">
      <div className="row">
        <input autoFocus placeholder="Name, point (VAR20), value…" value={q} onChange={(e) => { setQ(e.target.value); setCur(-1); }} data-testid="find-input"
          onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); go(e.shiftKey ? (cur < 0 ? -1 : cur - 1) : cur + 1); } else if (e.key === "Escape") { e.stopPropagation(); onClose(); } }} />
        <span className="muted small" data-testid="find-count">{q.trim() ? (hits.length ? `${cur < 0 ? "" : `${cur + 1} of `}${hits.length}` : "None") : ""}</span>
        <button className="btn sm" onClick={onClose} aria-label="Close">×</button>
      </div>
      {hits.length > 0 && <div className="find-list">{hits.slice(0, 60).map((h, k) => (
        <div key={h.id} className={k === cur ? "on" : ""} onClick={() => go(k)}><b>{h.title}</b><span className="muted small">{h.detail}</span></div>
      ))}{hits.length > 60 && <div className="muted small">{hits.length - 60} more: type more to narrow it down</div>}</div>}
    </div>
  );
}

export function ValueEditor({ type, value, onDone }) {
  const done = useRef(false);
  const end = (v) => { if (!done.current) { done.current = true; onDone(v); } }; // Enter also blurs: one answer only
  const parse = (t) => (String(t).trim() !== "" && Number.isFinite(Number(t)) ? Number(t) : undefined);
  if (type === "boolean") {
    return <select autoFocus className="val-edit nodrag" defaultValue={value === undefined ? "" : String(value === true)} data-testid="value-edit" onChange={(e) => end(e.target.value === "true")} onBlur={() => end(undefined)}
      onKeyDown={(e) => { if (e.key === "Escape") { e.stopPropagation(); end(undefined); } }}>{value === undefined && <option value="" disabled>…</option>}<option value="true">True</option><option value="false">False</option></select>;
  }
  return <NumberEditor value={value} end={end} parse={parse} />;
}

/** A range that suits a value: 0 to 100 for most settings, wider or narrower when the value asks for it. */
export function sliderRange(...values) {
  const vs = values.filter((v) => Number.isFinite(v)), top = Math.max(0, ...vs.map(Math.abs));
  const max = top <= 1 ? 1 : top <= 10 ? 10 : top <= 100 ? 100 : 2 * 10 ** Math.ceil(Math.log10(top) - 0.31);
  return { min: vs.some((v) => v < 0) ? -max : 0, max, step: max <= 1 ? 0.01 : max <= 10 ? 0.1 : max <= 100 ? 0.5 : max / 200 };
}
/** Type the number, or drag the slider under it. Enter or a click elsewhere keeps the value; Esc leaves it as it was. */
function NumberEditor({ value, end, parse }) {
  const [text, setText] = useState(value ?? ""), [r] = useState(() => sliderRange(Number(value)));
  const box = useRef(null);
  return (
    <span className="num-edit nodrag nowheel" ref={box} onClick={(e) => e.stopPropagation()} onDoubleClick={(e) => e.stopPropagation()} onBlur={(e) => { if (!box.current || !box.current.contains(e.relatedTarget)) end(parse(text)); }}
      onKeyDown={(e) => { if (e.key === "Enter") { e.stopPropagation(); end(parse(text)); } else if (e.key === "Escape") { e.stopPropagation(); end(undefined); } }}>
      <input autoFocus type="number" step="any" className="val-edit" value={text} data-testid="value-edit" onFocus={(e) => e.target.select()} onChange={(e) => setText(e.target.value)} />
      <input type="range" min={r.min} max={r.max} step={r.step} value={Number(text) || 0} aria-label="Value" data-testid="value-slider" onChange={(e) => setText(e.target.value)} />
    </span>);
}

/** The value of a hidden constant, on the input it feeds: click selects the constant, double-click changes it. */
export function InlineValue({ constant, c }) {
  const [edit, setEdit] = useState(false);
  const b = constant.data.block, name = constantName(b), uses = c.constUses[constant.id] || 1;
  if (edit && !c.readOnly) {
    return <ValueEditor type={b.params.value_type} value={b.params.value} onDone={(v) => { setEdit(false); if (v !== undefined && v !== b.params.value) c.setConstant(constant.id, v); }} />;
  }
  return (
    <b className={`cval ${b.params.value_type === "boolean" ? "bool" : ""} ${c.selectedId === constant.id ? "sel" : ""}`} data-const={constant.id} data-testid={`const-${constant.id}`}
      title={`${name ? `${name}: ` : "Constant "}${constantText(b)}${uses > 1 ? ` · used by ${uses} inputs` : ""}${c.readOnly ? "" : " · double-click to change"}`}
      onDoubleClick={(e) => { e.stopPropagation(); if (!c.readOnly) setEdit(true); }}>
      {constantText(b)}{uses > 1 && <sup>×{uses}</sup>}
    </b>
  );
}

/** On an input without a wire: type a fixed value there instead of adding and wiring a Constant block. */
export function SetValue({ id, port, type, c }) {
  const [edit, setEdit] = useState(false);
  if (edit) return <ValueEditor type={type} onDone={(v) => { setEdit(false); if (v !== undefined) c.addConstantFor(id, port, type, v); }} />;
  return <button className="setval nodrag" title="Set a fixed value on this input" data-testid={`setval-${id}-${port}`} onDoubleClick={(e) => e.stopPropagation()} onClick={(e) => { e.stopPropagation(); setEdit(true); }}>set</button>;
}

/** A constant as a small pill (unwired, or "Small" chosen in the toolbar). */
export function ConstantPill({ id, block, selected, color, issues, cls, wired }) {
  const name = constantName(block);
  return (
    <div className={`${cls} cpill ${selected ? "sel" : ""} ${issues.length ? "err" : ""}`} data-testid={`block-${id}`} title={issues.length ? issues[0].message : wired ? "Constant" : "Constant without a wire: connect it to an input"}>
      {name && <span className="cname">{name}</span>}<b>{constantText(block)}</b>
      <Handle type="source" position={Position.Right} id="value" style={{ "--port": color }} />
    </div>
  );
}

export const SHORTCUTS = [
  ["Add a block here", "Double-click the canvas, or /"], ["Add the next block, already wired", "Drag a wire onto the empty canvas"], ["Connect to the first free input", "Drop a wire on a block"],
  ["Fixed value on an input", "Point at the block, then “set”"], ["Change a fixed value", "Double-click the value"], ["Find on this sheet", "Ctrl+F"],
  ["Move the selection", "Arrow keys (Shift: 1 px)"], ["Select several blocks", "Shift+drag, or Ctrl+click"], ["Copy, paste, duplicate", "Ctrl+C, Ctrl+V, Ctrl+D"], ["Undo, redo", "Ctrl+Z, Ctrl+Shift+Z"],
  ["Save Draft", "Ctrl+S"], ["Library, side panel", "[ and ]"], ["Control Basic beside the sheet", "C"], ["Only the sheet, without panels", "\\"], ["Search the whole project", "Ctrl+K"], ["Back and forward", "Alt+← and Alt+→"], ["Project tree", "Ctrl+B"], ["Fit the sheet to the window", "F"], ["Tidy layout", "T"], ["Back to the place you came from", "B"], ["Clear trace, then selection", "Esc"], ["Block and wire commands", "Right-click"],
];
