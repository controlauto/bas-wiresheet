// The "In Words" box of the inspector. The logic behind it is in steps.js.
import React from "react";
import { tokens, tokenText, cardText, entryText } from "./steps.js";

/** What the selected block does, in one sentence. */
export function InWords({ steps, id, pin, s, onGo }) {
  const host = steps.host.get(id), c = steps.cards.find((x) => x.id === (pin && steps.cards.some((y) => y.id === `${id}#${pin}`) ? `${id}#${pin}` : host));
  if (!c) return null;
  const row = c.kind === "set" && c.entries.find((e) => e.id === id && (!pin || e.pin === pin));
  const when = row && c.when ? tokenText(tokens(c.when, s.words)) : null;
  const text = row ? entryText(row, s.words) : cardText(c, s.words);
  return (
    <div className="insp in-words" data-testid="in-words">
      <div className="pane-h sub">In Words</div>
      <p>{when && <>When {when}: </>}{text}.{row && row.keeps && <span className="muted"> Otherwise it keeps its value.</span>}</p>
      {onGo && <button className="btn sm" onClick={() => onGo(c.id)} data-testid="show-flow">Show in Flow{c.line !== null ? ` · line ${c.line}` : ""}</button>}
    </div>
  );
}

