// Trace Signal: everything upstream (what feeds the selection) and downstream (what it feeds), read only.
// The trace runs on the sheet with HVAC application blocks expanded into their inner circuits, so a path through an
// HVAC block follows its real inner wiring (which input reaches which output). A write to a point (VAR5, OUT3) feeds
// every read of that point on the next scan, so the trace crosses it too; feedback loops are visited once.

const POINT_RE = /^(IN|OUT|VAR)(\d+)$/;
const pointOf = (b) => {
  const p = b && b.params && b.params.point;
  return typeof p === "string" && POINT_RE.test(p.toUpperCase()) ? p.toUpperCase() : null;
};
const isRead = (t) => t === "t3_read" || t === "modbus_read" || t === "cb_local_read";
const isWrite = (t) => t === "t3_write" || t === "modbus_write" || t === "cb_local_write";
const localOf = (b) => (b.type === "cb_local_read" || b.type === "cb_local_write") && b.params && b.params.name ? `L:${String(b.params.name).toUpperCase()}` : null;
const topWire = (id) => String(id).split("__")[0];

export function traceSignal(sheet, catalog, start, expand) {
  const ex = expand ? expand(sheet) : { sheet, origin: {}, outputs: {} };
  const flat = ex.sheet, origin = ex.origin || {}, mouts = ex.outputs || {};
  const byId = Object.fromEntries(flat.blocks.map((b) => [b.id, b]));
  const top = (bid) => origin[bid] || bid;
  const inW = {}, outW = {};
  for (const w of flat.wires || []) {
    if (!w || !w.from || !w.to || !byId[w.from.block] || !byId[w.to.block]) continue;
    (inW[w.to.block] = inW[w.to.block] || []).push(w);
    (outW[w.from.block] = outW[w.from.block] || []).push(w);
  }
  // point links: writes of a point feed its reads (faceplate pins are T3000 points too)
  const readers = {}, writers = {};
  const pinKey = (b, port) => (b.type === "t3_panel_in" || b.type === "t3_panel_out") && POINT_RE.test(String(port).toUpperCase()) ? String(port).toUpperCase() : null;
  for (const b of flat.blocks) {
    const key = pointOf(b) || localOf(b);
    if (!key) continue;
    if (isRead(b.type)) (readers[key] = readers[key] || []).push(b.id);
    if (isWrite(b.type)) (writers[key] = writers[key] || []).push(b.id);
  }
  const panelBlocks = flat.blocks.filter((b) => b.type === "t3_panel_in" || b.type === "t3_panel_out");

  let startId = null, feedbackHit = false;
  const reach = (set, bid, outer) => {         // a block on the path; coming back to the start only counts from outside it
    const t = top(bid);
    if (t === startId) { if (outer) feedbackHit = true; return; }
    set.add(t);
  };
  const isOuter = (w) => !String(w.id).includes("__") || (sheet.wires || []).some((x) => x.id === topWire(w.id));
  const res = { up: new Set(), down: new Set(), upWires: new Set(), downWires: new Set(), points: new Set(), via: {}, notes: [], feedback: false };
  const via = (mid, dir, side, port) => {
    const v = (res.via[mid] = res.via[mid] || { up: { in: new Set(), out: new Set() }, down: { in: new Set(), out: new Set() } });
    v[dir][side].add(port);
  };
  // record how a wire enters or leaves an HVAC block (the wire ids of a macro's outer wires keep their own ids)
  const noteMacro = (w, dir) => {
    const fm = origin[w.from.block], tm = origin[w.to.block];
    if (tm && fm !== tm && !String(w.id).startsWith(`${tm}__`)) {
      const port = macroInPort(sheet, tm, w);
      if (port) via(tm, dir, "in", port);
    }
    if (fm && fm !== tm) {
      const port = Object.entries(mouts[fm] || {}).find(([, ref]) => ref[0] === w.from.block && ref[1] === w.from.port);
      if (port) via(fm, dir, "out", port[0]);
    }
  };
  const addWire = (w, dir) => {
    const id = topWire(w.id);
    if (String(w.id).includes("__") && !(sheet.wires || []).some((x) => x.id === id)) return; // inside an HVAC block
    (dir === "up" ? res.upWires : res.downWires).add(id);
  };

  const walk = (seeds, dir) => {
    const seen = new Set(), queue = [...seeds];
    while (queue.length) {
      const { block, port } = queue.shift();
      const key = `${block}|${port || "*"}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const b = byId[block];
      if (!b) continue;
      if (dir === "up") {
        for (const w of inW[block] || []) {
          if (port && w.to.port !== port) continue;
          addWire(w, "up"); noteMacro(w, "up");
          reach(res.up, w.from.block, isOuter(w));
          queue.push({ block: w.from.block, port: null });
        }
        const pk = pointOf(b) || localOf(b);
        if (pk && isRead(b.type)) { res.points.add(pk); for (const wid of writers[pk] || []) { reach(res.up, wid, true); queue.push({ block: wid, port: null }); } }
        if (pk && isRead(b.type)) for (const pb of panelBlocks) if (pb.type === "t3_panel_out" && pk.startsWith("OUT")) { reach(res.up, pb.id, true); queue.push({ block: pb.id, port: pk }); }
      } else {
        for (const w of outW[block] || []) {
          if (port && w.from.port !== port) continue;
          addWire(w, "down"); noteMacro(w, "down");
          reach(res.down, w.to.block, isOuter(w));
          queue.push({ block: w.to.block, port: null });
        }
        const pk = pointOf(b) || localOf(b);
        if (pk && isWrite(b.type)) { res.points.add(pk); for (const rid of readers[pk] || []) { reach(res.down, rid, true); queue.push({ block: rid, port: null }); } }
        if (b.type === "t3_panel_out" && port) for (const rid of readers[port] || []) { res.points.add(port); reach(res.down, rid, true); queue.push({ block: rid, port: null }); }
      }
    }
  };

  // ---- seeds from the selection ----
  const startTop = start.id;
  startId = start.kind === "point" ? null : startTop;
  const startBlock = sheet.blocks.find((b) => b.id === startTop);
  const inner = (mid) => flat.blocks.filter((b) => origin[b.id] === mid).map((b) => b.id);
  const isMacro = (id) => inner(id).length > 0;
  const def = startBlock && catalog.blocks[startBlock.type];
  const upSeeds = [], downSeeds = [];
  if (start.kind === "point") {
    const pk = String(start.point).toUpperCase();
    res.points.add(pk);
    for (const id of writers[pk] || []) upSeeds.push({ block: id, port: null }), res.up.add(top(id));
    for (const id of readers[pk] || []) downSeeds.push({ block: id, port: null }), res.down.add(top(id));
    for (const pb of panelBlocks) {
      if (pb.type === "t3_panel_in" && (outW[pb.id] || []).some((w) => w.from.port === pk)) { res.down.add(pb.id); downSeeds.push({ block: pb.id, port: pk }); }
      if (pb.type === "t3_panel_out" && (inW[pb.id] || []).some((w) => w.to.port === pk)) { res.up.add(pb.id); upSeeds.push({ block: pb.id, port: pk }); }
    }
    if (!upSeeds.length && !downSeeds.length) res.notes.push(`${pk} is not used on this sheet`);
  } else if (!startBlock) {
    res.notes.push(`${startTop} is not on this sheet`);
  } else if (start.kind === "port") {
    const isIn = start.dir === "in";
    const panelPin = pinKey(startBlock, start.port);
    if (isMacro(startTop)) {
      if (isIn) {
        const targets = ((def.macro || {}).inputs || {})[start.port] || [];
        const outer = (sheet.wires || []).find((w) => w.to && w.to.block === startTop && w.to.port === start.port);
        if (!outer) res.notes.push(`Input ${start.port} is not connected${def.macro && def.macro.defaults && start.port in def.macro.defaults ? " (it uses its default value)" : ""}`);
        else for (const fw of (flat.wires || []).filter((w) => topWire(w.id) === outer.id)) {   // upstream: what feeds this input
          addWire(fw, "up"); res.up.add(top(fw.from.block)); upSeeds.push({ block: fw.from.block, port: null }); break;
        }
        for (const ref of targets) downSeeds.push({ block: `${startTop}__${ref.split(".")[0]}`, port: null }); // downstream: inside the block
        via(startTop, "down", "in", start.port);
      } else {
        const ref = (mouts[startTop] || {})[start.port];
        if (ref) { upSeeds.push({ block: ref[0], port: null }); via(startTop, "up", "out", start.port); }
        for (const ow of (sheet.wires || []).filter((w) => w.from && w.from.block === startTop && w.from.port === start.port)) {
          for (const fw of (flat.wires || []).filter((w) => topWire(w.id) === ow.id)) {   // only what this output feeds outside
            addWire(fw, "down"); reach(res.down, fw.to.block, true); downSeeds.push({ block: fw.to.block, port: null });
          }
          via(startTop, "down", "out", start.port);
        }
        if (!(sheet.wires || []).some((w) => w.from.block === startTop && w.from.port === start.port)) res.notes.push(`Output ${start.port} is not connected`);
      }
    } else if (isIn) {
      if (!(inW[startTop] || []).some((w) => w.to.port === start.port)) res.notes.push(`Input ${start.port} is not connected`);
      upSeeds.push({ block: startTop, port: start.port });
      downSeeds.push({ block: startTop, port: panelPin || null });
    } else {
      if (!(outW[startTop] || []).some((w) => w.from.port === start.port)) res.notes.push(`Output ${start.port} is not connected`);
      upSeeds.push({ block: startTop, port: panelPin || null });
      downSeeds.push({ block: startTop, port: start.port });
    }
  } else {
    const ids = isMacro(startTop) ? inner(startTop) : [startTop];
    ids.forEach((id) => { upSeeds.push({ block: id, port: null }); downSeeds.push({ block: id, port: null }); });
    const ins = (def && def.inputs) || [], outs = (def && def.outputs) || [];
    if (ins.length && !ins.some((p) => (sheet.wires || []).some((w) => w.to.block === startTop && w.to.port === p.id))) res.notes.push("No input is connected");
    if (outs.length && !outs.some((p) => (sheet.wires || []).some((w) => w.from.block === startTop && w.from.port === p.id))) res.notes.push("No output is connected");
  }
  walk(upSeeds, "up");
  walk(downSeeds, "down");
  res.feedback = feedbackHit || [...res.up].some((x) => res.down.has(x));
  if (res.feedback) res.notes.push("Feedback loop: part of the path leads back to where it started");
  // plain sets of port names, for display
  const via2 = {};
  for (const [mid, v] of Object.entries(res.via)) via2[mid] = { up: { in: [...v.up.in].sort(), out: [...v.up.out].sort() }, down: { in: [...v.down.in].sort(), out: [...v.down.out].sort() } };
  res.via = via2;
  return res;
}

// the HVAC input port an outer wire feeds (outer wires into a macro keep the id of the wire drawn on the sheet)
function macroInPort(sheet, mid, w) {
  const outer = (sheet.wires || []).find((x) => x.id === topWire(w.id) && x.to && x.to.block === mid);
  return outer ? outer.to.port : null;
}
