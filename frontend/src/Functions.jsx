// My Function Blocks: groups of blocks kept with a name, to use again on any sheet. Inserting copies the blocks; the
// copies are ordinary blocks and nothing links them to the saved function afterwards.
import React from "react";
import { functionPoints } from "./functions.js";

export function FunctionLibrary({ wb, editor }) {
  const list = wb.org.library || [], put = (l) => wb.saveOrg({ ...wb.org, library: l });
  return <div className="app page" data-testid="function-library"><header className="eq-head"><h2>My Function Blocks</h2><span className="muted">Select blocks on a sheet and use Save as Function Block in the right-click menu</span></header>
    <div className="fn-grid">{list.map((f) => <article key={f.id} data-testid={`fnlib-${f.id}`}><input key={f.name} defaultValue={f.name} disabled={!editor} aria-label="Name" onBlur={(e) => { const t = e.target.value.trim(); if (t && t !== f.name) put(list.map((x) => (x === f ? { ...x, name: t } : x))); }} /><div className="muted small">{f.blocks.length} blocks, {f.wires.length} wires{functionPoints(f).length ? `. Uses ${functionPoints(f).join(", ")}` : ""}</div>{editor && <button className="btn sm" onClick={() => window.confirm(`Delete the function block ${f.name}? Sheets that used it keep their blocks.`) && put(list.filter((x) => x !== f))}>Delete</button>}</article>)}{!list.length && <div className="muted">None saved yet.</div>}</div></div>;
}
