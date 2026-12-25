// The way the program runs, as a drawing of its own: pieces that always run together, and the jumps between them. A jump
// is control flow; it is never drawn as a signal between blocks.
import React, { useMemo } from "react";
import { executionFlow } from "./codemap.js";

const W = 330, GAP = 26, HEAD = 24, LINE = 16;
export function ExecutionFlow({ lines, picked, onPick, jump, onJump, sectionName = () => "" }) {
  const { parts, links } = useMemo(() => executionFlow(lines), [lines]), text = useMemo(() => new Map(lines.map((l) => [l.n, l.text])), [lines]);
  const at = new Map(); let y = 14; parts.forEach((p) => { const rows = Math.min(3, p.lines.length), h = HEAD + rows * LINE + (p.lines.length > 3 ? LINE : 0) + 10; at.set(p.id, { y, h }); y += h + GAP; });
  const jumps = links.filter((l) => l.kind === "jump"), lanes = []; // each jump has a lane of its own beside the ones it overlaps
  const drawn = jumps.map((l) => { const a = at.get(l.a), b = at.get(l.b), top = Math.min(a.y + a.h, b.y), end = Math.max(a.y + a.h, b.y); let k = 0; while (lanes[k] && lanes[k].some(([s, e]) => top < e + 6 && end > s - 6)) k++; (lanes[k] = lanes[k] || []).push([top, end]); return { ...l, k, y1: a.y + a.h - 12, y2: b.y + 12 }; });
  const wide = W + 40 + lanes.length * 16 + 60, hot = (l) => jump && l.line === jump.from && l.to === jump.to;
  return <div className="flow" data-testid="execution-flow"><div className="flow-in" style={{ width: wide, height: y }}>
    <svg width={wide} height={y} aria-hidden="true"><defs><marker id="fl-a" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="7" markerHeight="7" orient="auto"><path d="M0 0L8 4L0 8z" fill="context-stroke" /></marker></defs>
      {links.filter((l) => l.kind === "next").map((l, i) => { const a = at.get(l.a), b = at.get(l.b); return <path key={i} d={`M${W / 2 + 12} ${a.y + a.h}V${b.y - 2}`} className="fl-next" markerEnd="url(#fl-a)" />; })}
      {drawn.map((l, i) => { const x = W + 24 + l.k * 16; return <path key={i} d={`M${W + 12} ${l.y1}H${x}V${l.y2}H${W + 15}`} className={`fl-jump ${l.back ? "back" : ""} ${hot(l) ? "hot" : ""}`} markerEnd="url(#fl-a)"><title>{`Line ${l.line} goes to line ${l.to}${l.cond ? ` when ${l.cond}` : ", always"}`}</title></path>; })}</svg>
    {parts.map((p) => { const b = at.get(p.id), out = jumps.filter((l) => l.a === p.id), on = p.lines.some((n) => picked && picked.has(n)), target = jump && p.lines.includes(jump.to), skipped = jump && jump.skips.length > 0 && p.lines.every((n) => jump.skips.includes(n));
      return <div key={p.id} role="button" tabIndex={0} className={`fl-p ${on ? "on" : ""} ${target ? "to" : ""} ${skipped ? "skip" : ""} ${p.dead ? "dead" : ""}`} style={{ top: b.y, height: b.h, width: W }} onClick={() => onPick(p.lines)} onKeyDown={(e) => { if (e.key === "Enter") onPick(p.lines); }} data-testid={`flow-${p.id}`} title={p.dead ? "No path leads here: these lines never run" : undefined}>
        <header><b>{p.from === p.to ? p.from : `${p.from}–${p.to}`}</b><span>{p.name || sectionName(p.from)}</span>{p.dead && <em>never reached</em>}</header>
        {p.lines.slice(0, 3).map((n) => <code key={n}>{text.get(n)}</code>)}{p.lines.length > 3 && <code className="muted">… {p.lines.length - 3} more lines</code>}
        {out.map((l) => <button key={l.to} className="fl-go" onClick={(e) => { e.stopPropagation(); onJump({ from: l.line, to: l.to }); }} title={l.cond ? `When ${l.cond}` : "Always"} data-testid={`flow-jump-${l.line}`}>{l.cond ? "if true" : "always"} → {l.to}</button>)}</div>; })}</div></div>;
}
