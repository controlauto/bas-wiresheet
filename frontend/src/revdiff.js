// Compare two saved Wire Sheet revisions (design changes, not Control Basic): blocks, wires and sheet settings that
// were added, changed or removed, matched by their ids. A wire redrawn with a new id but the same two ends is the same
// wire. Canvas positions can be ignored.

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const keysOf = (...objs) => [...new Set(objs.flatMap((o) => (o && typeof o === "object" ? Object.keys(o) : [])))].sort();
const endKey = (w) => `${w.from && w.from.block}.${w.from && w.from.port}>${w.to && w.to.block}.${w.to && w.to.port}`;
const SHEET_SKIP = new Set(["blocks", "wires", "revision"]);

function fieldChanges(a, b, prefix, skip = new Set()) {
  const out = [];
  for (const k of keysOf(a, b)) {
    if (skip.has(k)) continue;
    const x = a ? a[k] : undefined, y = b ? b[k] : undefined;
    if (same(x, y)) continue;
    const isObj = (v) => v && typeof v === "object" && !Array.isArray(v);
    if (isObj(x) && isObj(y)) out.push(...fieldChanges(x, y, `${prefix}${k}.`));
    else out.push({ field: `${prefix}${k}`, from: x, to: y });
  }
  return out;
}

export function diffSheets(a, b, { ignorePositions = false } = {}) {
  const ba = Object.fromEntries((a.blocks || []).map((x) => [x.id, x]));
  const bb = Object.fromEntries((b.blocks || []).map((x) => [x.id, x]));
  const blocks = { added: [], removed: [], modified: [] };
  for (const id of keysOf(ba, bb)) {
    const x = ba[id], y = bb[id];
    const info = (v) => ({ id, type: v.type, label: v.label || id });
    if (!x) { blocks.added.push(info(y)); continue; }
    if (!y) { blocks.removed.push(info(x)); continue; }
    const changes = fieldChanges(x, y, "", new Set(ignorePositions ? ["id", "position"] : ["id"]));
    if (changes.length) blocks.modified.push({ ...info(y), changes });
  }
  const wa = Object.fromEntries((a.wires || []).map((w) => [w.id, w]));
  const wb = Object.fromEntries((b.wires || []).map((w) => [w.id, w]));
  const wires = { added: [], removed: [], modified: [] };
  const removedByEnds = {};
  for (const id of keysOf(wa, wb)) {
    const x = wa[id], y = wb[id];
    if (x && y) {
      const changes = fieldChanges(x, y, "", new Set(["id"]));
      if (changes.length) wires.modified.push({ id, ends: endKey(y), changes });
    } else if (x) {
      removedByEnds[endKey(x)] = (removedByEnds[endKey(x)] || []).concat(id);
    }
  }
  for (const id of keysOf(wb)) {
    if (wa[id]) continue;
    const k = endKey(wb[id]);
    if (removedByEnds[k] && removedByEnds[k].length) { removedByEnds[k].shift(); continue; } // redrawn: same wire
    wires.added.push({ id, ends: k });
  }
  for (const [k, ids] of Object.entries(removedByEnds)) ids.forEach((id) => wires.removed.push({ id, ends: k }));
  const settings = fieldChanges(a, b, "", SHEET_SKIP);
  const count = blocks.added.length + blocks.removed.length + blocks.modified.length + wires.added.length + wires.removed.length
    + wires.modified.length + settings.length;
  return { blocks, wires, settings, count };
}

export const fmtValue = (v) => (v === undefined ? "—" : typeof v === "string" ? v : JSON.stringify(v));
