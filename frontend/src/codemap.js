// Which lines of Control Basic belong to which block, and back. Blocks made from a program know their line; the rest
// are found by the point that a line sets.
import { parseLines } from "./listing.js";
const SETS = /(?:^|\bTHEN\s+|\bELSE\s+|:\s*)((?:IN|OUT|VAR)\d+|[A-Z][A-Z0-9_]*)\s*=/g;

export function codeMap(sheet, listing) {
  const lines = parseLines(listing), byBlock = new Map(), byLine = new Map(), have = new Set(lines.map((l) => l.n)), add = (id, n) => { if (!byBlock.has(id)) byBlock.set(id, new Set()); byBlock.get(id).add(n); if (!byLine.has(n)) byLine.set(n, new Set()); byLine.get(n).add(id); };
  const used = {}; sheet.wires.forEach((w) => { (used[w.from.block] = used[w.from.block] || []).push(w.to.block); });
  sheet.blocks.forEach((b) => { if (Array.isArray(b.seq) && have.has(b.seq[0])) add(b.id, b.seq[0]); });
  const setters = new Map(); lines.forEach((l) => { if (!/^REM/i.test(l.text)) for (const m of l.text.matchAll(SETS)) { const k = m[1].toUpperCase(); setters.set(k, [...(setters.get(k) || []), l.n]); } });
  sheet.blocks.forEach((b) => { if (byBlock.has(b.id)) return; const p = b.assign || (/_write$/.test(b.type) && (b.params || {}).point); if (p) (setters.get(String(p).replace(/^L:/, "").toUpperCase()) || []).forEach((n) => add(b.id, n)); });
  // a block without a line of its own belongs to the line of what it feeds
  const from = (id, seen) => { if (byBlock.has(id)) return byBlock.get(id); if (seen.has(id)) return null; seen.add(id); for (const to of used[id] || []) { const l = from(to, seen); if (l) return l; } return null; };
  sheet.blocks.forEach((b) => { if (!byBlock.has(b.id)) { const l = from(b.id, new Set()); if (l) [...l].forEach((n) => add(b.id, n)); } });
  return { lines, byBlock, byLine };
}

/** What each line does, for the colors and the notes of the code view. */
export function lineKind(text) {
  const t = text.toUpperCase();
  return /^REM\b/.test(t) ? "rem" : /\bGOTO\b|\bGOSUB\b|\bRETURN\b/.test(t) ? "jump" : /\bINTERVAL\b|\bTIME-ON\b|\bTIME-OFF\b|\bWAIT\b/.test(t) ? "time" : /^IF/.test(t) ? "if" : "";
}
