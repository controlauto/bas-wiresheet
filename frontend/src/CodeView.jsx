// Control Basic beside the wire sheet: the original listing and what the sheet compiles to now. Selecting a line shows
// its blocks, selecting a block shows its lines. Text here is read only; the original is never changed.
import React, { useEffect, useMemo, useRef, useState } from "react";
import { codeMap, lineKind } from "./codemap.js";
import { lineDiff } from "./listing.js";
import { Diff } from "./ProjectViews.jsx";

export function CodeView({ sheet, build, imported, selected, onPick, onPoint, onClose }) {
  const origin = ((sheet.t3000 || {}).origin || {}).listing || "", made = build && build.listing ? build.listing : "", [tab, setTab] = useState(origin ? "original" : "generated"), box = useRef(null), mine = useRef(null);
  const show = tab === "original" && origin ? origin : tab === "generated" ? (imported ? origin : made) : made, map = useMemo(() => codeMap(sheet, show), [sheet, show]);
  const on = useMemo(() => new Set((selected || []).flatMap((id) => [...(map.byBlock.get(id) || [])])), [selected, map]), changed = new Set((build && build.changed_lines) || []), lost = useMemo(() => new Set(sheet.blocks.filter((b) => b.type === "cb_unmapped" && b.seq).map((b) => b.seq[0])), [sheet]);
  useEffect(() => { const first = [...on][0]; if (first === undefined || (mine.current && on.has(mine.current))) { mine.current = null; return; } const el = box.current && box.current.querySelector(`[data-line="${first}"]`); if (el) el.scrollIntoView({ block: "center" }); }, [on, tab]);
  const pick = (n) => { mine.current = n; onPick([...(map.byLine.get(n) || [])], n); };
  const errors = build && !made && !imported ? (build.issues || []).filter((i) => i.severity === "error") : [];
  return <aside className="code" data-testid="code-view"><div className="pane-h">Control Basic<button className="pane-x" onClick={onClose} title="Close the code" aria-label="Close the code" data-testid="code-close">×</button></div>
    <div className="tabs2">{origin && <button className={tab === "original" ? "on" : ""} onClick={() => setTab("original")} title="The program as it was read from the controller. It is the reference and is never changed" data-testid="code-original">Original</button>}{!imported && <button className={tab === "generated" ? "on" : ""} onClick={() => setTab("generated")} title="What this sheet compiles to now" data-testid="code-generated">From This Sheet</button>}{origin && made && <button className={tab === "diff" ? "on" : ""} onClick={() => setTab("diff")} data-testid="code-diff">Changes{changed.size ? ` (${changed.size})` : ""}</button>}</div>
    {tab === "diff" ? <Diff rows={lineDiff(origin, made)} /> : errors.length ? <div className="pad errtxt" data-testid="code-error">The sheet does not compile: {errors[0].message}{origin ? ". The original listing is kept." : ""}</div> : !show ? <div className="muted pad">{build === undefined ? "Compiling…" : "No code"}</div>
      : <div className="code-l" ref={box}>{map.lines.map((l, i) => { const has = map.byLine.has(l.n), cls = [on.has(l.n) && "on", lineKind(l.text), lost.has(l.n) && "lost", tab === "generated" && changed.has(l.n) && "chg"].filter(Boolean).join(" "); return <div key={i} data-line={l.n} className={cls} onClick={() => pick(l.n)} title={lost.has(l.n) ? "This line has no block. It is kept as it is, and the sheet cannot be compiled" : !has && lineKind(l.text) !== "rem" ? "No block belongs to this line" : undefined}><b>{l.n}</b><span>{l.text.split(/\b((?:IN|OUT|VAR)\d+)\b/).map((x, k) => (k % 2 ? <a key={k} onDoubleClick={(e) => { e.stopPropagation(); onPoint(x); }}>{x}</a> : x))}</span></div>; })}</div>}
    <div className="muted small pad">{lost.size ? `${lost.size} line${lost.size > 1 ? "s" : ""} without a block: kept in the original. ` : ""}Lines run from top to bottom in every scan. Double-click a point for its references.</div></aside>;
}
