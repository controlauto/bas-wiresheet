// Folders on the canvas and in the library: a closed folder, the tags of wires that leave an open one, the frames of open
// folders, the navigator and the list of templates.
import React, { useState } from "react";
import { Handle, Position } from "@xyflow/react";
import { BlockIcon } from "./Icons.jsx";
import { folderRows } from "./glyph.js";
import { Ctx } from "./ctx.js";

/** A closed folder: its wires, then the points it reads and sets. */
export function FolderNode({ data: f }) {
  const c = React.useContext(Ctx), s = c.folder, r = folderRows(f);
  const cell = (p, side) => { const v = !p.more && s.value(p.id); return (
    <div key={p.id} className={`slot ${side} ${p.point ? "pt" : ""}`} title={p.point && !p.more ? `${side === "in" ? "Reads" : "Sets"} ${p.id}` : p.label}>
      {!p.point && side === "in" && <Handle type="target" position={Position.Left} id={p.id} isConnectable={s.connect} />}
      <span>{p.label}</span>{v && <b className={`sv ${v.cls}`}>{v.text}</b>}
      {!p.point && side === "out" && <Handle type="source" position={Position.Right} id={p.id} isConnectable={s.connect} />}
    </div>); };
  return (
    <div className={`blk folder ${s.selected === f.key ? "sel" : ""} ${s.trace(f)}`} data-testid={`fn-${f.key}`} title={f.text || undefined}>
      <div className="blk-head"><span className="blk-icon"><BlockIcon type="folder" /></span><span className="blk-name">{f.name}</span>
        <button className="fold-open nodrag" onClick={(e) => { e.stopPropagation(); s.open(f.key); }} title="Open (double-click)" data-testid={`open-${f.key}`}>Open</button></div>
      <div className="blk-far" aria-hidden="true">{f.name}</div>
      <div className="blk-sub"><span>Folder · {f.count} {f.count === 1 ? "block" : "blocks"}</span>{f.line ? <span className="mono">line {f.line}</span> : null}</div>
      <div className="fold-cols"><div>{r.ins.map((p) => cell(p, "in"))}</div><div>{r.outs.map((p) => cell(p, "out"))}</div></div>
    </div>
  );
}

/** The other end of a wire that leaves the open folder. */
export function TagNode({ data }) {
  const c = React.useContext(Ctx), v = c.folder.value(`${data.block}|${data.port}`);
  return (
    <div className={`tag ${data.dir}`} title={`${data.title}${data.where ? ` · ${data.where}` : ""}. Double-click to go there`}>
      <span>{data.title}</span>{v && <b className={`sv ${v.cls}`}>{v.text}</b>}
      {data.dir === "from" ? <Handle type="source" position={Position.Right} id="out" /> : <Handle type="target" position={Position.Left} id="in" />}
    </div>);
}

/** Behind the blocks of a folder when every block is on the sheet. */
export function FrameNode({ data }) { return <div className="frame"><span>{data.name}</span></div>; }

/** Library tab: the sheet as a tree of folders and blocks. */
export function Navigator({ name, folders, blocks, groupOf, open, selected, peek, onFolder, onBlock, onOpenFolder, onOpenBlock }) {
  const [shown, setShown] = useState(() => new Set(open ? [open] : [])), [q, setQ] = useState("");
  const w = q.trim().toLowerCase(), hit = (b) => !w || `${b.title} ${b.id}`.toLowerCase().includes(w);
  const of = (g) => blocks.filter((b) => groupOf(b.id) === g && hit(b)), loose = of(null);
  const flip = (g) => setShown((o) => { const n = new Set(o); if (!n.delete(g)) n.add(g); return n; });
  const row = (b, deep) => <button key={b.id} className={`nav-row ${deep ? "deep" : ""} ${selected === b.id || (peek && peek.id === b.id) ? "on" : ""}`} style={{ "--cat": b.color }} onClick={() => onBlock(b.id)} onDoubleClick={() => onOpenBlock(b.id)} title={`${b.title}. Double-click to go there`} data-testid={`nav-${b.id}`}><BlockIcon type={b.type} /><span>{b.title}</span></button>;
  return <div className="nav" data-testid="navigator">
    <input className="lib-search" placeholder="Search this sheet" value={q} onChange={(e) => setQ(e.target.value)} data-testid="nav-search" />
    <button className={`nav-row root ${!open ? "on" : ""}`} onClick={() => onFolder(null)} onDoubleClick={() => onOpenFolder(null)}><BlockIcon type="sheet" /><span>{name}</span></button>
    {folders.map((f) => { const list = of(f.key), wide = w ? list.length > 0 : shown.has(f.key); if (w && !list.length && !f.name.toLowerCase().includes(w)) return null; return <React.Fragment key={f.key}>
      <div className={`nav-row fold ${open === f.key || selected === `g|${f.key}` ? "on" : ""}`}><button className="nav-x" onClick={() => flip(f.key)} aria-label={wide ? "Close" : "Expand"} data-testid={`nav-x-${f.key}`}>{wide ? "▾" : "▸"}</button>
        <button className="nav-go" onClick={() => onFolder(f.key)} onDoubleClick={() => onOpenFolder(f.key)} title={`${f.text || f.name}. Double-click to open`} data-testid={`fnlist-${f.key}`}><BlockIcon type="folder" /><span>{f.name}</span><em>{f.count}</em></button></div>
      {wide && list.map((b) => row(b, true))}</React.Fragment>; })}
    {loose.map((b) => row(b))}
    {!folders.length && <div className="muted small pad">To make a folder, select two or more blocks and press Ctrl+G.</div>}
  </div>;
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
