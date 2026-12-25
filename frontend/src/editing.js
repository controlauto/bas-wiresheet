// Editing helpers: replace a block, put a block into a wire, suggestions. They return new nodes and wires; the editor
// records one undo step. Nothing is dropped without being named.
import { resolvePortType } from "./model.js";

const fits = (a, b) => a === "any" || b === "any" || a === b;
const typed = (block, port, catalog) => resolvePortType(block, port, catalog);

/** Changes the type of a block and keeps the wires whose ports still fit. Returns {block, edges, kept, lost: [edge]}. */
export function compatibleReplacement(block, type, params, edges, catalog, typeOf) {
  const def = catalog.blocks[type], old = catalog.blocks[block.type], next = { ...block, type, params: { ...params } };
  Object.keys(params).forEach((k) => { if (k in (block.params || {}) && typeof block.params[k] === typeof params[k]) next.params[k] = block.params[k]; });
  if (!block.label || (old && block.label === old.label)) next.label = def.label;
  const out = [], lost = [], taken = new Set();
  const place = (e, dir) => { const ports = dir === "in" ? def.inputs : def.outputs, was = dir === "in" ? e.targetHandle : e.sourceHandle, list = [...ports.filter((p) => p.id === was), ...ports.filter((p) => p.id !== was)], other = typeOf(dir === "in" ? e.source : e.target, dir === "in" ? e.sourceHandle : e.targetHandle);
    const p = list.find((x) => (dir === "out" || !taken.has(x.id)) && fits(typed(next, x, catalog), other)); if (!p) { lost.push(e); return; } if (dir === "in") taken.add(p.id); out.push({ ...e, [dir === "in" ? "targetHandle" : "sourceHandle"]: p.id }); };
  const self = (e) => e.source === block.id && e.target === block.id;
  edges.filter((e) => e.target === block.id && !self(e)).forEach((e) => place(e, "in"));
  edges.filter((e) => e.source === block.id && !self(e)).forEach((e) => place(e, "out"));
  edges.filter(self).forEach((e) => lost.push(e));
  return { block: next, edges: [...edges.filter((e) => e.source !== block.id && e.target !== block.id), ...out], kept: out.length, lost };
}
/** Ports for a block put into a wire that carries this type: {in, out} or null. */
export function insertIntoWire(block, valueType, catalog) {
  const d = catalog.blocks[block.type], i = d.inputs.find((p) => fits(typed(block, p, catalog), valueType)), o = d.outputs.find((p) => fits(typed(block, p, catalog), valueType));
  return i && o ? { in: i.id, out: o.id } : null;
}
const USUAL = { boolean: ["and", "or", "not", "on_delay", "off_delay", "latch", "t3_write", "alarm"], number: ["compare", "limit", "minimum", "maximum", "select", "pi", "t3_write", "scale", "average"] };
/** Block types that usually follow a value of this type, first. */
export const suggestionsFor = (type, usable) => (USUAL[type] || []).filter((t) => usable.includes(t));
