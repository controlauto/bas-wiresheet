// Sections on the canvas: a closed section, the tags of wires that leave an open one, the frames on the full wire sheet.
import React, { useState } from "react";
import { Handle, Position } from "@xyflow/react";
import { BlockIcon } from "./Icons.jsx";
import { folderRows } from "./glyph.js";
import { Ctx } from "./ctx.js";

/** A closed folder: its wires, then the points it reads and sets. */
export function FolderNode({ data: f }) {
  const c = React.useContext(Ctx), s = c.folder, r = folderRows(f), st = s.status(f);
  const cell = (p, side) => { const v = !p.more && s.value(p.id); return (
    <div key={p.id} className={`slot ${side} ${p.point ? "pt" : ""}`} title={p.point && !p.more ? `${side === "in" ? "Reads" : "Sets"} ${p.id}` : p.label}>
      {!p.point && side === "in" && <Handle type="target" position={Position.Left} id={p.id} isConnectable={s.connect} />}
      <span>{p.label}</span>{v && <b className={`sv ${v.cls}`}>{v.text}</b>}
      {!p.point && side === "out" && <Handle type="source" position={Position.Right} id={p.id} isConnectable={s.connect} />}
    </div>); };
  return (
    <div className={`blk folder ${st.alarm ? "alarm" : ""} ${s.selected === f.key ? "sel" : ""} ${s.trace(f)}`} data-testid={`fn-${f.key}`} title={f.text || undefined}>
      <div className="blk-head"><span className="blk-icon"><BlockIcon type="folder" /></span><span className="blk-name">{f.name}</span>
        <button className="fold-open nodrag" onClick={(e) => { e.stopPropagation(); s.open(f.key); }} title="Open (double-click)" data-testid={`open-${f.key}`}>Open</button></div>
      <div className="blk-far" aria-hidden="true">{f.name}</div>
      <div className="blk-sub fold-text"><span>{f.text && f.text.toLowerCase() !== f.name.toLowerCase() ? f.text : f.own ? "Section made by hand" : "Section of the program"}</span></div>
      <div className="blk-sub"><span>{f.count} {f.count === 1 ? "block" : "blocks"}</span>{f.line ? <span className="mono">line {f.line}</span> : null}<span className="grow" />{st.text && <em className={`fold-st ${st.cls}`} title={st.title} data-testid="fold-state">{st.text}</em>}</div>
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
