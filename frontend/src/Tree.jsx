// The navigation tree. One click selects and says where the item is; a double-click, Enter or the Open button goes there.
import React, { useEffect, useMemo, useRef, useState } from "react";
import { BlockIcon } from "./Icons.jsx";
import { ContextMenu } from "./Canvas.jsx";
import { filterTree, flatten, memoryLevel } from "./project.js";
import { marks } from "./programRecovery.js";

const ICON = { site: "site", controller: "t3_panel_in", equipment: "equipment", shared: "shared", program: "sheet", section: "folder", sheet: "sheet", folder: "folder", group: "folder", template: "template" };
const RES = { IN: "t3_read", OUT: "t3_write", VAR: "memory", PID: "pi", SCH: "on_delay", CAL: "on_delay", ALM: "alarm", MON: "average", PORT: "modbus_read", PRG: "sheet", HIS: "previous_scan", BAK: "memory", DIA: "heartbeat" };
const ROW = 26;

/** State of a program: a sign and a word, the color only repeats it. */
export const Mark = ({ m }) => <i className={`rc ${m.colour}`} title={m.title} aria-label={m.label} data-testid={`mark-${m.id}`}><b aria-hidden="true">{m.icon}</b><span>{m.text}</span></i>;

function Badges({ n }) {
  const list = (n.badges || []).filter((b) => b.id !== "on" && b.id !== "access" && !(n.recovery && ["readback", "recovery", "verification"].includes(b.id))), on = (n.badges || []).find((b) => b.id === "on"), level = n.bytes ? memoryLevel(n.bytes, n.limit) : null;
  return <>
    {n.shared && <i className="tr-ref" title={`Also shown under ${n.shared.join(", ")}. It is one program; it runs once.`}>shared</i>}
    {list.map((b) => <i key={b.id} className={`tr-dot ${b.cls}`} title={`${b.text}. ${b.title || ""}`} aria-label={b.text} />)}
    {marks(n.recovery).map((m) => <Mark key={m.id} m={m} />)}
    {level && level !== "green" && <i className={`tr-mem ${level}`} title={`${n.bytes} of ${n.limit} bytes`}>{Math.round((n.bytes / n.limit) * 100)}%</i>}
    {on && <i className={`tr-on ${on.cls}`} title={on.title}>{on.text}</i>}
  </>;
}

export function Tree({ tree, expanded, setExpanded, pinned, onPin, activeKey, reveal, onGo, onRename, onMenu, canEdit, onMove, onHide, tools, recent = [], onOpen }) {
  const [q, setQ] = useState(""), [state, setState] = useState(""), [sel, setSel] = useState(null), [menu, setMenu] = useState(null), [editing, setEditing] = useState(null);
  const box = useRef(null), [win, setWin] = useState({ top: 0, h: 600 });
  const found = useMemo(() => filterTree(tree, q, { state }), [tree, q, state]);
  const all = useMemo(() => flatten(tree), [tree]), byKey = useMemo(() => new Map(all.map((x) => [x.node.key, x])), [all]);
  const open = useMemo(() => new Set([...expanded, ...found.open]), [expanded, found]);
  const rows = useMemo(() => { const out = []; const go = (l, d) => l.forEach((n) => { const kids = n.children && n.children.length; out.push({ n, d, kids, open: open.has(n.key) }); if (kids && open.has(n.key)) go(n.children, d + 1); }); go(found.tree, 0); return out; }, [found, open]);
  const flip = (key) => setExpanded(open.has(key) ? expanded.filter((k) => k !== key) : [...new Set([...expanded, key])]);
  const show = (key, soft) => { const hit = byKey.get(key); if (!hit || (soft && (q || state))) return; setQ(""); setState(""); setSel(key); setExpanded([...new Set([...expanded, ...hit.path.slice(0, -1).map((n) => n.key)])]); setWin((w) => ({ ...w, want: key, n: (w.n || 0) + 1 })); };
  useEffect(() => { if (reveal && reveal.key) show(reveal.key, reveal.soft); }, [reveal && reveal.n]); // eslint-disable-line
  useEffect(() => { // bring the revealed row into view once the list has it
    const el = box.current, i = win.want ? rows.findIndex((r) => r.n.key === win.want) : -1; if (!el || i < 0) return;
    const y = i * ROW; if (y < el.scrollTop || y > el.scrollTop + el.clientHeight - ROW * 2) el.scrollTop = Math.max(0, y - el.clientHeight / 3);
    setWin((w) => ({ ...w, want: null }));
  }, [win.n, rows]); // eslint-disable-line
  useEffect(() => { const el = box.current; if (!el) return undefined; const ro = new ResizeObserver(() => setWin((w) => ({ ...w, h: el.clientHeight }))); ro.observe(el); return () => ro.disconnect(); }, []);
  const go = (n) => { if (n.go) onGo(n.go, n); else if (n.children) flip(n.key); };
  const lit = useMemo(() => { const hit = byKey.get(activeKey); if (!hit) return null; const shown = new Set(rows.map((r) => r.n.key)); return ([...hit.path].reverse().find((n) => shown.has(n.key)) || {}).key; }, [activeKey, byKey, rows]);
  const picked = sel && byKey.get(sel), at = rows.findIndex((r) => r.n.key === sel);
  const key = (e) => {
    if (editing) return; const move = (i) => { const r = rows[Math.max(0, Math.min(rows.length - 1, i))]; if (r) { setSel(r.n.key); setWin((w) => ({ ...w, want: r.n.key, n: (w.n || 0) + 1 })); } }, r = rows[at];
    const k = { ArrowDown: () => move(at + 1), ArrowUp: () => move(at - 1), ArrowRight: () => r && r.kids && (r.open ? move(at + 1) : flip(r.n.key)), ArrowLeft: () => r && (r.open && r.kids ? flip(r.n.key) : (() => { const p = byKey.get(sel), up = p && p.path[p.path.length - 2]; if (up) move(rows.findIndex((x) => x.n.key === up.key)); })()),
      Enter: () => r && go(r.n), F2: () => r && r.n.rename && canEdit && setEditing(r.n.key), Home: () => move(0), End: () => move(rows.length - 1) }[e.key];
    if (k) { e.preventDefault(); e.stopPropagation(); k(); }
  };
  const context = (e, n) => { e.preventDefault(); setSel(n.key); const at2 = { x: e.clientX, y: e.clientY }; setMenu({ at: at2, items: [{ head: n.label }, n.go && { label: "Open", keys: "Enter", onClick: () => onGo(n.go, n) }, n.go && { label: pinned.includes(n.key) ? "Remove from Favorites" : "Add to Favorites", onClick: () => onPin(n.key), testid: "tree-pin" }, n.rename && canEdit && { label: "Rename…", keys: "F2", onClick: () => setEditing(n.key), testid: "tree-rename" }, ...onMenu(n), n.children && n.children.length > 0 && { label: "Expand All Below", onClick: () => setExpanded([...new Set([...expanded, ...flatten([n]).map((x) => x.node.key)])]) }] }); };
  const from = Math.max(0, Math.floor(win.top / ROW) - 10), to = Math.min(rows.length, Math.ceil((win.top + win.h) / ROW) + 10);
  const fav = pinned.map((k) => byKey.get(k)).filter(Boolean);
  return <aside className="tree" data-testid="project-tree" aria-label="Project">
    <div className="pane-h">Project<span className="grow" />{tools}<button className="pane-x" onClick={() => setExpanded(all.filter((x) => x.node.children && x.node.children.length && x.node.type !== "section").map((x) => x.node.key).slice(0, 500))} title="Expand all" aria-label="Expand all" data-testid="tree-expand">⊞</button><button className="pane-x" onClick={() => setExpanded(["site"])} title="Collapse all" aria-label="Collapse all" data-testid="tree-collapse">⊟</button><button className="pane-x" onClick={onHide} title="Hide the project tree (Ctrl+B)" aria-label="Hide the project tree" data-testid="tree-hide">‹</button></div>
    <div className="tr-find"><input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search programs, equipment, OUT3…" data-testid="tree-search" aria-label="Search the project" onKeyDown={(e) => { if (e.key === "Escape") setQ(""); if (e.key === "ArrowDown") { e.preventDefault(); const r = rows.find((x) => x.n.hit) || rows[0]; if (r) { setSel(r.n.key); box.current.focus(); } } }} />
      <select value={state} onChange={(e) => setState(e.target.value)} title="Show only" aria-label="Show only" data-testid="tree-filter"><option value="">All</option><option value="changed">Unsaved changes</option><option value="recovery">Program recovery</option><option value="problems">Problems</option><option value="on">Programs ON</option><option value="commissioning">Commissioning</option></select></div>
    {(q || state) && <div className="muted small tr-hits" data-testid="tree-hits">{found.hits ? `${found.hits} found` : "Nothing found"}</div>}
    {!q && !state && fav.length > 0 && <div className="tr-fav" data-testid="tree-favorites"><div className="tr-fav-h">Favorites</div>{fav.map(({ node: n, path }) => <button key={n.key} onDoubleClick={() => go(n)} onClick={() => show(n.key)} title={path.map((p) => p.label).join(" › ")}><b>★</b>{n.label}</button>)}</div>}
    {!q && !state && recent.length > 0 && <details className="tr-fav tr-recent" data-testid="tree-recent"><summary className="tr-fav-h">Recently opened</summary>{recent.map((r, i) => <button key={i} onDoubleClick={() => onOpen(r.go)} onKeyDown={(e) => { if (e.key === "Enter") onOpen(r.go); }} title={`Double-click to open ${r.label}`}>{r.label}</button>)}</details>}
    <div className="tr-list" ref={box} tabIndex={0} role="tree" onKeyDown={key} onScroll={(e) => { const top = e.currentTarget.scrollTop; setWin((w) => ({ ...w, top })); }}>
      <div style={{ height: rows.length * ROW, position: "relative" }}>
        {rows.slice(from, to).map(({ n, d, kids, open: o }, i) => <div key={n.key} data-top={i} role="treeitem" aria-expanded={kids ? o : undefined} aria-selected={sel === n.key} aria-level={d + 1} data-testid={`tree-${n.key}`}
          className={`tr t-${n.type} ${sel === n.key ? "sel" : ""} ${lit === n.key ? "cur" : ""} ${n.hit ? "hit" : ""}`} style={{ top: (from + i) * ROW, height: ROW, paddingLeft: 4 + d * 14 }} title={n.title && n.title !== n.label ? n.title : undefined}
          draggable={canEdit && !!n.ref && !editing} onDragStart={(e) => { e.dataTransfer.setData("application/x-bas-ref", JSON.stringify({ ref: n.ref, from: n.member || null })); }}
          onDragOver={(e) => { if (n.drop && e.dataTransfer.types.includes("application/x-bas-ref")) { e.preventDefault(); e.currentTarget.classList.add("over"); } }} onDragLeave={(e) => e.currentTarget.classList.remove("over")}
          onDrop={(e) => { e.currentTarget.classList.remove("over"); const x = e.dataTransfer.getData("application/x-bas-ref"); if (x && n.drop) { e.preventDefault(); onMove(JSON.parse(x), n.drop); } }}
          onClick={() => setSel(n.key)} onDoubleClick={() => go(n)} onContextMenu={(e) => context(e, n)}>
          <button className="tr-x" tabIndex={-1} style={{ visibility: kids ? "visible" : "hidden" }} onClick={(e) => { e.stopPropagation(); flip(n.key); }} onDoubleClick={(e) => e.stopPropagation()} aria-label={o ? "Collapse" : "Expand"}>{o ? "▾" : "▸"}</button>
          {n.type === "controller" ? <i className={`tr-state ${n.state}`} title={{ online: "Online at the last contact", offline: "Offline: the last contact failed", disabled: "Disabled in Home Assistant", unknown: "Not contacted yet" }[n.state]} /> : <span className="tr-icon"><BlockIcon type={n.type === "resource" ? RES[n.icon] : n.type === "block" ? n.icon : ICON[n.type]} /></span>}
          {editing === n.key ? <input className="tr-edit" autoFocus defaultValue={n.label} onClick={(e) => e.stopPropagation()} onKeyDown={(e) => { e.stopPropagation(); if (e.key === "Enter") e.currentTarget.blur(); if (e.key === "Escape") { e.currentTarget.value = n.label; e.currentTarget.blur(); } }} onBlur={(e) => { const t = e.currentTarget.value.trim(); setEditing(null); if (t && t !== n.label) onRename(n, t); }} data-testid="tree-edit" />
            : <span className="tr-name">{n.dirty && <b className="tr-dirty" title="Unsaved changes">●</b>}{n.label}</span>}
          {n.note && <span className="tr-note">{n.note}</span>}<Badges n={n} /></div>)}
      </div>
    </div>
    <div className="tr-foot" data-testid="tree-place">{picked ? <><span title={picked.path.map((n) => n.label).join(" › ")}>{picked.path.slice(0, -1).map((n) => n.label).join(" › ")}{picked.path.length > 1 ? " › " : ""}<b>{picked.node.label}</b></span>{picked.node.go && activeKey !== picked.node.key && <button className="btn sm" onClick={() => go(picked.node)} data-testid="tree-open">Open</button>}</> : <span className="muted">Click to select, double-click to open</span>}</div>
    {menu && <ContextMenu at={menu.at} items={menu.items.filter(Boolean)} onClose={() => setMenu(null)} />}
  </aside>;
}
