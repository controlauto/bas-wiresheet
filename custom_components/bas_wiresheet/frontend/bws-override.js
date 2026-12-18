/* BAS Wire Sheet: output Auto/Manual override from a P&ID (floorplan) symbol.
 *
 * Loaded on every Home Assistant page. A floorplan rule binds a symbol to an output's Auto/Manual sensor:
 *
 *   - entity: sensor.<controller>_out1_mode
 *     element: fan_symbol
 *     tap_action: false
 *     hover_action: false
 *     state_action:
 *       service: floorplan.execute
 *       service_data:
 *         bws_override: '> window.bwsOverride && window.bwsOverride.bind(element, entity); return true;'
 *
 * Press and hold the symbol for 3 s (a ring fills while holding; releasing earlier cancels), choose Auto, Manual ON /
 * OFF or a manual value, confirm, and bas_wiresheet.set_output_mode writes it (its server-side checks decide). The
 * symbol shows MAN / HAND / OFF while the output is not in Auto.
 */
(() => {
  if (window.bwsOverride) return;
  const HOLD_MS = 3000;
  const NS = "http://www.w3.org/2000/svg";
  const bound = new WeakMap();
  const badgeOwner = new WeakMap(); // svg -> Map(entity -> element carrying the badge)

  const hass = () => {
    const ha = document.querySelector("home-assistant");
    return ha && ha.hass;
  };
  const stateOf = (eid) => {
    const h = hass();
    return h && h.states ? h.states[eid] : undefined;
  };
  const esc = (t) => String(t == null ? "" : t).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

  // ---------- geometry (in the root SVG's user space) ----------
  function boxOf(el) {
    const svg = el.ownerSVGElement || (el.tagName && el.tagName.toLowerCase() === "svg" ? el : null);
    if (!svg || !el.getBBox) return null;
    let b;
    try { b = el.getBBox(); } catch (e) { return null; }
    const m = svg.getScreenCTM && el.getScreenCTM ? svg.getScreenCTM().inverse().multiply(el.getScreenCTM()) : null;
    const pts = [[b.x, b.y], [b.x + b.width, b.y], [b.x, b.y + b.height], [b.x + b.width, b.y + b.height]].map(([x, y]) => {
      if (!m) return [x, y];
      return [m.a * x + m.c * y + m.e, m.b * x + m.d * y + m.f];
    });
    const xs = pts.map((p) => p[0]), ys = pts.map((p) => p[1]);
    return { svg, x: Math.min(...xs), y: Math.min(...ys), w: Math.max(...xs) - Math.min(...xs), h: Math.max(...ys) - Math.min(...ys) };
  }

  // ---------- badge (MAN / HAND / OFF) ----------
  function badge(el, st) {
    const info = bound.get(el);
    if (!info) return;
    if (info.badge) { info.badge.remove(); info.badge = null; }
    const s = st && st.state;
    if (!s || s === "auto" || s === "unavailable" || s === "unknown") return;
    const box = boxOf(el);
    if (!box) return;
    // one badge per output per drawing: the first symbol bound to it carries it
    let owners = badgeOwner.get(box.svg);
    if (!owners) { owners = new Map(); badgeOwner.set(box.svg, owners); }
    const owner = owners.get(info.entity);
    if (owner && owner !== el && owner.isConnected && bound.has(owner)) return;
    owners.set(info.entity, el);
    const text = s === "manual" ? "MAN" : s.toUpperCase();
    const color = s === "manual" ? "#f59e0b" : "#ef4444";
    const g = document.createElementNS(NS, "g");
    g.setAttribute("class", "bws-override-badge");
    g.setAttribute("pointer-events", "none");
    const ctm = box.svg.getScreenCTM && box.svg.getScreenCTM();
    const k = 1 / ((ctm && Math.hypot(ctm.a, ctm.b)) || 1); // fixed on-screen size
    const w = (8 * text.length + 10) * k, h = 16 * k;
    const x = box.x + box.w - w / 2, y = box.y - h / 2;
    const rect = document.createElementNS(NS, "rect");
    const label = document.createElementNS(NS, "text");
    for (const [key, value] of Object.entries({
      x, y, width: w, height: h, rx: 4 * k, fill: color, stroke: "#0d151d", "stroke-width": 1.2 * k,
    })) rect.setAttribute(key, value);
    for (const [key, value] of Object.entries({
      x: x + w / 2, y: y + 11.8 * k, "text-anchor": "middle",
      "font-family": "Roboto,Arial,sans-serif", "font-size": 10.5 * k, "font-weight": "700", fill: "#0d151d",
    })) label.setAttribute(key, value);
    label.textContent = text;
    g.appendChild(rect);
    g.appendChild(label);
    box.svg.appendChild(g);
    info.badge = g;
  }

  // ---------- 3 s hold ----------
  const RING_PX = 22; // on-screen radius, whatever the drawing's scale

  // the ring sits where the finger / pointer is, at a fixed screen size, and fills over HOLD_MS
  function ring(el, ev) {
    const svg = el.ownerSVGElement || (el.tagName && el.tagName.toLowerCase() === "svg" ? el : null);
    const ctm = svg && svg.getScreenCTM && svg.getScreenCTM();
    if (!ctm) return null;
    const inv = ctm.inverse();
    const cx = inv.a * ev.clientX + inv.c * ev.clientY + inv.e;
    const cy = inv.b * ev.clientX + inv.d * ev.clientY + inv.f;
    const scale = Math.hypot(ctm.a, ctm.b) || 1;
    const r = RING_PX / scale, w = 5 / scale, len = 2 * Math.PI * r;
    const g = document.createElementNS(NS, "g");
    g.setAttribute("class", "bws-override-ring");
    g.setAttribute("pointer-events", "none");
    g.innerHTML = `<circle cx="${cx}" cy="${cy}" r="${r}" fill="rgba(13,21,29,.55)" stroke="#0d151d" stroke-opacity="0.7" stroke-width="${w + 2 / scale}"/>`
      + `<circle class="bws-fill" cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke="#38bdf8" stroke-width="${w}" stroke-linecap="round"`
      + ` stroke-dasharray="${len}" stroke-dashoffset="${len}" transform="rotate(-90 ${cx} ${cy})"/>`;
    svg.appendChild(g);
    const arc = g.querySelector(".bws-fill");
    const t0 = performance.now();
    let raf = 0;
    const step = (t) => {
      const k = Math.min(1, (t - t0) / HOLD_MS);
      arc.setAttribute("stroke-dashoffset", String(len * (1 - k)));
      if (k < 1 && g.isConnected) raf = requestAnimationFrame(step);
    };
    raf = requestAnimationFrame(step);
    return { remove: () => { cancelAnimationFrame(raf); g.remove(); } };
  }

  const MOVE_PX = 12; // moving the finger / pointer further than this cancels the hold

  function attach(el) {
    const info = bound.get(el);
    let timer = null, shown = null, fired = false, start = null;
    const off = () => {
      window.removeEventListener("pointermove", move, true);
      window.removeEventListener("pointerup", end, true);
      window.removeEventListener("pointercancel", end, true);
      window.removeEventListener("blur", cancel);
    };
    const cancel = () => {
      if (timer) { clearTimeout(timer); timer = null; }
      if (shown) { shown.remove(); shown = null; }
      start = null;
      off();
    };
    // the drawing redraws under the finger (pointerout fires at once), so only distance and release count
    const move = (ev) => {
      if (start && ev.pointerId === start.id && Math.hypot(ev.clientX - start.x, ev.clientY - start.y) > MOVE_PX) cancel();
    };
    const end = (ev) => { if (start && ev.pointerId === start.id) cancel(); };
    el.addEventListener("pointerdown", (ev) => {
      if (ev.button !== undefined && ev.button !== 0) return;
      cancel();
      fired = false;
      start = { id: ev.pointerId, x: ev.clientX, y: ev.clientY };
      shown = ring(el, ev);
      window.addEventListener("pointermove", move, true);
      window.addEventListener("pointerup", end, true);
      window.addEventListener("pointercancel", end, true);
      window.addEventListener("blur", cancel);
      timer = setTimeout(() => {
        timer = null;
        if (shown) { shown.remove(); shown = null; }
        start = null;
        off();
        fired = true;
        if (navigator.vibrate) navigator.vibrate(40);
        openDialog(info.entity);
        setTimeout(() => { fired = false; }, 800); // the release lands on the dialog: never leave the symbol muted
      }, HOLD_MS);
    }, true);
    // after a completed hold, the release must not also act as a tap or a hold on the symbol's own rule
    const swallow = (ev) => { if (fired) { ev.stopImmediatePropagation(); ev.preventDefault(); } };
    for (const t of ["click", "pointerup", "mouseup", "touchend", "contextmenu"]) el.addEventListener(t, swallow, true);
    el.addEventListener("contextmenu", (ev) => { if (timer) ev.preventDefault(); }, true); // long-press menu on touch
    el.style.touchAction = "none";
    el.style.webkitUserSelect = "none";
    el.style.userSelect = "none";
    el.style.cursor = "pointer";
  }

  function bind(el, entity) {
    if (!el || !entity) return;
    const eid = typeof entity === "string" ? entity : entity.entity_id;
    let info = bound.get(el);
    if (!info) {
      info = { entity: eid, badge: null };
      bound.set(el, info);
      attach(el);
    }
    info.entity = eid;
    badge(el, typeof entity === "string" ? stateOf(eid) : entity);
  }

  // ---------- dialog ----------
  let dlg = null;
  function close() { if (dlg) { dlg.remove(); dlg = null; } }

  function openDialog(eid) {
    close();
    const st = stateOf(eid);
    if (!st) return;
    const a = st.attributes || {};
    // controllers often keep the default label ("OUT1"): show the description then
    const own = a.label && a.label !== a.point ? a.label : a.description;
    const name = `${a.point || ""}${own ? " \u00b7 " + own : ""}`;
    const sub = own === a.description ? "" : a.description;
    const now = st.state === "manual" ? `MANUAL ${a.digital ? (a.value ? "ON" : "OFF") : a.value + " " + (a.units || "")}`
      : String(st.state || "").toUpperCase();
    const hw = st.state === "hand" || st.state === "off";
    const blocked = a.locked ? `Locked: ${esc(a.locked)}` : hw ? `The panel's HOA switch is in ${esc(st.state.toUpperCase())}: it cannot be changed from here.` : "";
    const wrap = document.createElement("div");
    wrap.setAttribute("style", "position:fixed;inset:0;z-index:9999;background:rgba(0,0,0,.55);display:flex;align-items:center;justify-content:center;font-family:var(--paper-font-body1_-_font-family,Roboto,sans-serif)");
    const card = document.createElement("div");
    card.setAttribute("style", "background:var(--card-background-color,#101922);color:var(--primary-text-color,#e8eef4);border:1px solid #f59e0b;border-radius:14px;min-width:300px;max-width:92vw;padding:18px 20px;box-shadow:0 12px 40px rgba(0,0,0,.5)");
    const btn = (id, text, color) => `<button data-act="${id}" style="flex:1;min-width:84px;padding:10px 12px;border-radius:9px;border:1px solid ${color};background:transparent;color:${color};font-weight:600;font-size:14px;cursor:pointer">${text}</button>`;
    card.innerHTML = `
      <div style="font-size:12px;letter-spacing:.08em;color:#f59e0b;font-weight:700">OUTPUT OVERRIDE \u00b7 CONTROL</div>
      <div style="font-size:18px;font-weight:600;margin:4px 0 2px">${esc(name)}</div>
      <div style="font-size:13px;color:var(--secondary-text-color,#7d8fa1)">${esc(a.device || "")}${sub ? " \u00b7 " + esc(sub) : ""}</div>
      <div style="margin:12px 0;font-size:14px">Now: <b>${esc(now)}</b></div>
      ${blocked ? `<div style="margin:8px 0;color:#ef4444;font-size:14px">${blocked}</div>` : `
      <div data-step="pick" style="display:flex;gap:8px;flex-wrap:wrap">
        ${btn("auto", "AUTO", "#34d399")}
        ${a.digital ? btn("on", "MANUAL ON", "#f59e0b") + btn("off", "MANUAL OFF", "#f59e0b")
        : `<div style="display:flex;gap:8px;flex:2;align-items:center"><input data-val type="number" step="0.1" value="${esc(a.value ?? "")}" style="width:90px;padding:9px;border-radius:8px;border:1px solid #3b4b5b;background:transparent;color:inherit;font-size:14px"/><span style="font-size:13px">${esc(a.units || "")}</span>${btn("value", "MANUAL", "#f59e0b")}</div>`}
      </div>`}
      <div data-msg style="min-height:20px;margin-top:10px;font-size:14px"></div>
      <div style="display:flex;justify-content:flex-end;gap:8px;margin-top:6px">
        <button data-act="cancel" style="padding:8px 14px;border-radius:8px;border:1px solid #3b4b5b;background:transparent;color:inherit;cursor:pointer">Close</button>
      </div>`;
    wrap.appendChild(card);
    wrap.addEventListener("click", (ev) => { if (ev.target === wrap) close(); });
    const msg = card.querySelector("[data-msg]");
    card.addEventListener("click", (ev) => {
      const act = ev.target && ev.target.getAttribute && ev.target.getAttribute("data-act");
      if (!act) return;
      if (act === "cancel") return close();
      let data, text;
      if (act === "auto") { data = { mode: "auto" }; text = "AUTO (the controller program drives it)"; }
      else if (act === "on" || act === "off") { data = { mode: "manual", value: act === "on" ? 1 : 0 }; text = `MANUAL ${act.toUpperCase()}`; }
      else if (act === "value") {
        const v = parseFloat(card.querySelector("[data-val]").value);
        if (!Number.isFinite(v)) { msg.innerHTML = `<span style="color:#ef4444">Enter a value</span>`; return; }
        data = { mode: "manual", value: v }; text = `MANUAL ${v} ${a.units || ""}`;
      } else if (act === "confirm") {
        return send(eid, card.__pending, msg);
      } else return;
      card.__pending = data;
      const pick = card.querySelector("[data-step=pick]");
      if (pick) pick.style.display = "none";
      msg.innerHTML = `Set <b>${esc(name)}</b> to <b>${esc(text)}</b>?`
        + (data.mode === "manual" ? `<div style="color:var(--secondary-text-color,#7d8fa1);font-size:13px;margin-top:4px">In Manual the controller program no longer drives this output until it is set back to Auto.</div>` : "")
        + `<div style="display:flex;gap:8px;margin-top:10px">${btn("confirm", "CONFIRM", "#f59e0b")}</div>`;
    });
    document.body.appendChild(wrap);
    dlg = wrap;
  }

  async function send(eid, data, msg) {
    const h = hass();
    if (!h || !data) return;
    msg.innerHTML = "Writing\u2026";
    try {
      await h.callService("bas_wiresheet", "set_output_mode", { entity_id: eid, ...data });
      msg.innerHTML = `<span style="color:#34d399">Done: written and read back.</span>`;
      setTimeout(close, 1500);
    } catch (err) {
      msg.innerHTML = `<span style="color:#ef4444">${esc((err && (err.message || err.error && err.error.message)) || err)}</span>`;
    }
  }

  window.bwsOverride = { bind, open: openDialog, HOLD_MS };
})();
