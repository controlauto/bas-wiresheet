// Test scenarios of the simulation: inputs over time, and the values that must come out. A test runs the same block
// logic as the panel, scan by scan, and never judges anything that was not written down as expected.
export const sameValue = (want, raw) => { const w = String(want).trim().toLowerCase(); if (raw === null || raw === undefined) return false; if (["on", "true", "1"].includes(w) && (raw === true || raw === 1)) return true; if (["off", "false", "0"].includes(w) && (raw === false || raw === 0)) return true; const n = Number(w); return Number.isFinite(n) && w !== "" ? Math.abs(n - Number(raw)) < 0.05 : String(raw).toLowerCase() === w; };
/** The value of a block in a snapshot: its first output, or for a write what arrives at it. */
export function outputOf(sheet, snap, id) {
  const o = Object.values(((snap && snap.blocks[id]) || {}).outputs || {})[0]; if (o) return o;
  const w = sheet.wires.find((x) => x.to.block === id); return (w && snap && ((snap.wires || {})[w.id] || (((snap.blocks[w.from.block] || {}).outputs || {})[w.from.port]))) || null;
}
/** Only the changes are kept: a day of scans stays small. */
export function record(line, t, value) { const l = line[line.length - 1]; if (!l || l.v !== value) line.push({ t, v: value }); if (line.length > 2000) line.shift(); return line; }
export const valueAtTime = (line, t) => { let v; for (const x of line) { if (x.t > t) break; v = x.v; } return v; };
/** test: {step_ms, duration_s, points, events: [{t, point, value} | {t, power: true}], expect: [{t, id, value}]}. Returns {rows, ok, lines}. */
export function runTest(RT, sheet, test) {
  const rt = RT.createRuntime(sheet, { feedback: true }), step = test.step_ms || 1000, start = Date.parse(test.start || "2026-01-01T12:00:00Z"), lines = {}, rows = [];
  RT.expandPanels(sheet).sheet.blocks.forEach((b) => { if (b.type === "t3_read" && b.params.point) rt.setPoint(b.params.point, 0); if (b.type === "modbus_read") rt.setPoint(RT.modbusKey(b.params), 0); });
  Object.entries(test.points || {}).forEach(([p, v]) => rt.setPoint(p, v));
  const evs = [...(test.events || [])].sort((a, b) => a.t - b.t), ex = [...(test.expect || [])].sort((a, b) => a.t - b.t), ids = [...new Set(ex.map((x) => x.id))], end = Math.max(test.duration_s || 0, ...ex.map((x) => x.t), 0); let e = 0, k = 0;
  for (let ms = 0; ms <= end * 1000; ms += step) {
    while (e < evs.length && evs[e].t * 1000 <= ms) { const v = evs[e++]; if (v.power) rt.reset(); else rt.setPoint(v.point, v.value); }
    const snap = rt.tick(start + ms); ids.forEach((id) => { const o = outputOf(sheet, snap, id); record((lines[id] = lines[id] || []), ms / 1000, o ? o.v : null); });
    while (k < ex.length && ex[k].t * 1000 < ms + step) { const x = ex[k++], o = outputOf(sheet, snap, x.id), actual = o && (o.q === undefined || o.q === "good") ? o.v : null; rows.push({ ...x, actual, ok: sameValue(x.value, actual) }); }
  }
  return { rows, ok: rows.length > 0 && rows.every((r) => r.ok), lines };
}
