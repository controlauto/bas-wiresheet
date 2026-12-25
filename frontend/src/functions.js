// Groups of blocks kept to use again: taken from a sheet, and put on one as ordinary blocks.
import { newItemId } from "./project.js";

/** The blocks and wires to keep: positions from the top left corner, without line numbers or section of the program they came from. */
export function toFunction(nodes, edges, ids, name, description = "") {
  const mine = nodes.filter((n) => ids.has(n.id)), x = Math.min(...mine.map((n) => n.position.x)), y = Math.min(...mine.map((n) => n.position.y));
  return { name, description, blocks: mine.map((n) => { const { seq, group, ...b } = n.data.block; return { ...JSON.parse(JSON.stringify(b)), position: { x: n.position.x - x, y: n.position.y - y } }; }), wires: edges.filter((e) => ids.has(e.source) && ids.has(e.target)).map((e) => ({ id: e.id, from: [e.source, e.sourceHandle], to: [e.target, e.targetHandle] })) };
}
export const fromFunction = (f, at, typeOf) => ({ nodes: f.blocks.map((b) => ({ id: b.id, type: typeOf(b.type), position: { x: at.x + b.position.x, y: at.y + b.position.y }, data: { block: JSON.parse(JSON.stringify(b)) } })), edges: f.wires.map((w) => ({ id: w.id, source: w.from[0], sourceHandle: w.from[1], target: w.to[0], targetHandle: w.to[1], type: "bas" })) });
export const addFunction = (org, f) => ({ ...org, library: [...(org.library || []), { id: newItemId({ equipment: org.library || [], folders: [] }, "fn"), ...f }] });
/** Points that a function writes: they must be chosen again for the new place. */
export const functionPoints = (f) => [...new Set(f.blocks.flatMap((b) => [(b.params || {}).point, b.assign]).filter((p) => p && /^(IN|OUT|VAR)\d+$/i.test(p)))];

