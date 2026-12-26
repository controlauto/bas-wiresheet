// Screenshots of the user manual, taken from the panel itself on made-up sites. See docs/manual/README.md.
//   PLAYWRIGHT=<playwright package> CHROME=<chrome> node docs/manual/shots.cjs <output folder> [part ...]
// Parts: tutorial (first, on a new bench), project, checks, explorer, monitor, templates, requests (last: it changes a program).
const path = require("node:path"), fs = require("node:fs"), assert = require("node:assert/strict");
const { chromium } = require(process.env.PLAYWRIGHT || "playwright"), URL = process.env.BENCH || "http://127.0.0.1:18921/";
const [, , out = "shots", ...only] = process.argv, SIZE = { width: 1440, height: 860 }, SIM = 900100;
const until = async (fn, what, ms = 25000) => { const end = Date.now() + ms; for (;;) { const v = await fn().catch(() => false); if (v) return v; if (Date.now() > end) throw new Error(`Timed out: ${what}`); await new Promise((r) => setTimeout(r, 200)); } };

async function session(browser) {
  const context = await browser.newContext({ viewport: SIZE, deviceScaleFactor: 1.5 }), p = await context.newPage(); p.setDefaultTimeout(9000); p.on("dialog", (d) => d.accept());
  await p.goto(URL); const t = (id) => p.getByTestId(id); await t("project-tree").waitFor();
  const shot = async (name, box) => { await p.waitForTimeout(350); await (box || p).screenshot({ path: path.join(out, `${name}.png`) }); };
  const open = async (q) => { await p.keyboard.press("Control+k"); await t("quick-input").fill(q); await p.waitForTimeout(200); await p.keyboard.press("Enter"); await t("quick").waitFor({ state: "detached" }); await p.waitForTimeout(1200); };
  const tool = async (id) => { await t("nav-tools").click(); await t(`view-${id}`).click(); await p.waitForTimeout(500); };
  const menu = async (m, item) => { await t(m).click(); await t(item).click(); await p.waitForTimeout(250); };
  const explorer = async (tab) => { if (!(await t("t3-explorer").count())) await tool("t3000"); await t(`t3-dev-${SIM}`).click(); await p.waitForTimeout(600); if (tab) { await t(`t3-tab-${tab}`).click(); await p.waitForTimeout(500); } };
  const modal = () => p.locator(".modal").last();
  const canvas = () => p.locator(".canvas").boundingBox();
  const add = async (type, fx, fy) => { const b = await canvas(), before = await p.locator(".react-flow__node").evaluateAll((l) => l.map((e) => e.dataset.id)); await t("lib-search").fill(""); await t(`lib-${type}`).scrollIntoViewIfNeeded(); await t(`lib-${type}`).dragTo(p.locator(".canvas"), { targetPosition: { x: b.width * fx, y: b.height * fy } }); return until(async () => (await p.locator(".react-flow__node").evaluateAll((l) => l.map((e) => e.dataset.id))).find((i) => !before.includes(i)), `block ${type}`); };
  const handle = (id, port) => p.locator(`.react-flow__handle[data-nodeid="${id}"][data-handleid="${port}"]`);
  const wire = async (a, ap, b, bp) => { const n = await p.locator(".react-flow__edge").count(), x = await handle(a, ap).boundingBox(), y = await handle(b, bp).boundingBox(); await p.mouse.move(x.x + x.width / 2, x.y + x.height / 2); await p.mouse.down(); await p.mouse.move((x.x + y.x) / 2, (x.y + y.y) / 2, { steps: 5 }); await p.mouse.move(y.x + y.width / 2, y.y + y.height / 2, { steps: 5 }); await p.mouse.up(); await until(async () => (await p.locator(".react-flow__edge").count()) > n, `wire ${ap} to ${bp}`, 4000); };
  const select = async (id) => { await t(`title-${id}`).click(); await t("side-properties").click(); }, set = async (label, v) => { const f = p.locator(".insp-pane .field", { hasText: label }).first().locator("input,textarea,select").first(); if ((await f.evaluate((e) => e.tagName)) === "SELECT") await f.selectOption(v); else { await f.fill(String(v)); await f.blur(); } };
  return { p, t, shot, open, tool, menu, explorer, modal, canvas, add, wire, select, set, close: () => context.close() };
}

const PARTS = {
  async tutorial({ p, t, shot, open, tool, menu, explorer, modal, canvas, add, wire, select, set }) {
    // step 1: names of the points
    const name = async (pt, d, l) => { await t(`t3-config-${pt}`).click(); await t("t3-cfg-description").fill(d); await t("t3-cfg-label").fill(l); await t("t3-cfg-confirm").fill(pt); if (pt === "IN1") { await t(`t3-config-row-${pt}`).scrollIntoViewIfNeeded(); await shot("configure-point"); } await t("t3-cfg-save").click(); await t("t3-cfg-done").waitFor(); };
    await explorer("IN"); if (!(await t("t3-direct-table").count())) await t("t3-direct-toggle").click(); await t("t3-direct-table").waitFor(); await name("IN1", "Zone Temperature", "ZONETEMP");
    await t("t3-tab-OUT").click(); await until(() => t("t3-config-OUT1").count(), "outputs"); await name("OUT1", "Exhaust Fan 1", "EF1CMD");
    // step 2: the sheet
    await open("room monitor"); await menu("menu-sheet", "new-sheet"); await t("new-name").fill("Exhaust Fan EF-1"); await t("new-kind").selectOption("t3000"); await t("t3-device").fill(String(SIM)); await t("t3-slot").fill("1"); await shot("new-sheet", modal()); await t("create-sheet").click(); await modal().waitFor({ state: "detached" }); await p.waitForTimeout(1500);
    // steps 3 and 4: blocks and wires
    const ins = await p.locator(".react-flow__node", { hasText: /INPUTS 1/ }).first().getAttribute("data-id"), outs = await p.locator(".react-flow__node", { hasText: /OUTPUTS 1/ }).first().getAttribute("data-id");
    // closer: the upper part of both terminal strips fills the window
    const closer = async () => { await p.waitForTimeout(400); const b = await canvas(), f = await p.locator(".react-flow__node", { hasText: /INPUTS 1/ }).first().boundingBox(), x = b.x + b.width / 2; await p.mouse.move(x, f.y); const z = async () => (await p.locator(".react-flow__node", { hasText: /INPUTS 1/ }).first().boundingBox()).width; const w0 = await z(); for (let i = 0; i < 40 && (await z()) < w0 * 1.4; i++) { await p.mouse.wheel(0, -20); await p.waitForTimeout(120); } const g = await p.locator(".react-flow__node", { hasText: /INPUTS 1/ }).first().boundingBox(); await p.mouse.move(x, b.y + b.height * 0.8); await p.mouse.down(); await p.mouse.move(x, b.y + b.height * 0.8 + (b.y + 20 - g.y), { steps: 6 }); await p.mouse.up(); await p.waitForTimeout(400); };
    await t("tree-hide").click(); await menu("menu-view", "view-minimap"); await p.locator(".react-flow__controls-fitview").click(); await p.waitForTimeout(600); await closer();
    const hy = await add("hysteresis", 0.29, 0.12), od = await add("on_delay", 0.52, 0.12);
    await select(hy); await t("insp-block-name").fill("Zone too warm"); await set("On Above", 78); await set("Off Below", 74); await shot("block-settings");
    await select(od); await t("insp-block-name").fill("Start delay"); await set("Delay", 10);
    await wire(ins, "IN1", hy, "in"); await wire(hy, "out", od, "in"); await wire(od, "out", outs, "OUT1"); await until(async () => /Drawing OK/.test(await t("validation").innerText()), "drawing ok"); await p.keyboard.press("Escape"); await shot("finished-sheet");
    // step 5: save
    await t("save-draft").click(); await p.waitForTimeout(800); await menu("menu-sheet", "save-revision"); await modal().locator("input,textarea").first().fill("First version"); await t("commit").click(); await modal().waitFor({ state: "detached" }); await p.waitForTimeout(4500);
    // step 6: simulate
    await t("mode-Simulation").click(); await t("sim-panel").waitFor(); await t("sim-point-IN1").fill("80"); await t("adv60").waitFor(); for (let i = 0; i < 5; i++) await p.getByRole("button", { name: /Step 1 s/ }).click(); await p.getByRole("button", { name: "+15 s" }).click(); await p.waitForTimeout(400); await shot("simulation");
    // step 7: the checks and the code
    await t("mode-Edit").click(); await t("hide-bottom").click(); await t("side-checks").click(); await until(async () => (await t("check-compile").getAttribute("data-state")) === "ok", "compiled"); await p.waitForTimeout(800); await shot("checks-first"); await t("t3-compile").click(); await t("t3-listing").waitFor(); await shot("compile", modal()); await p.keyboard.press("Escape"); if (await p.locator(".modal").count()) await modal().getByRole("button", { name: "Close" }).click();
    // step 8: send
    await t("t3-send").click(); await t("send-check").waitFor(); await shot("send-preview", modal()); await t("send-apply").click(); await t("send-done").waitFor({ timeout: 30000 }); await shot("send-done", modal()); await modal().getByRole("button", { name: "Close" }).first().click();
    // step 9: live
    await tool("simulator"); const row = t("simulator-view").locator("tr", { hasText: "IN1" }).first(); await t("sim-in-1-value").fill("80"); await row.getByRole("button", { name: "Set" }).click(); await until(async () => /80/.test(await row.innerText()), "the sensor reads 80"); await row.scrollIntoViewIfNeeded(); await p.mouse.move(700, 500); await p.mouse.wheel(0, 420); await shot("simulator"); await p.waitForTimeout(12000);
    await open("exhaust fan"); await t("mode-Live Monitoring").click(); await p.waitForTimeout(12000); await shot("live");
    await t("mode-Edit").click(); if (await t("hide-bottom").count()) await t("hide-bottom").click(); await select(hy); await t("trace-block").click(); await shot("trace");
    },
  // a site with two controllers whose programs were read before
  async project({ p, t, shot, open, tool, menu, modal }) {
    await t("tree-suggest-all").click(); await shot("suggest", modal()); await t("suggest-accept").click(); await p.waitForTimeout(4500);
    if (!(await p.locator('[data-testid="tree-c:900001"][aria-expanded="true"]').count())) await p.locator('[data-testid="tree-c:900001"] .tr-x').click();
    const eq = p.locator(".tr.t-equipment", { hasText: "AHU-1" }).first(); await eq.dblclick(); await p.waitForTimeout(800); if ((await eq.getAttribute("aria-expanded")) !== "true") await eq.locator(".tr-x").click(); await shot("equipment");
    await p.locator('[data-testid="eq-program:900001:3"] .eq-secs button', { hasText: "Economizer" }).dblclick(); await p.waitForTimeout(1800);
    await t("level-sections").click(); await p.locator(".react-flow__node-folder").first().waitFor(); await p.waitForTimeout(800); await shot("sections");
    await p.locator(".react-flow__node-folder", { hasText: "Economizer" }).dblclick(); await p.waitForTimeout(1000); await shot("section"); await t("menu-view").click(); await t("view-inspector").click(); await p.waitForTimeout(300); await p.locator(".react-flow__controls-fitview").click(); await p.waitForTimeout(600); await shot("workbench-cover"); await menu("menu-view", "view-inspector");
    await t("level-full").click(); await p.waitForTimeout(600); await t("tree-hide").click(); await t("toggle-code").click(); await p.locator('.code-l [data-line="150"]').click(); await p.waitForTimeout(900); await shot("code"); await t("toggle-code").click(); await t("level-code").click(); await t("flow-both").click(); await t("jump-90").click(); await p.waitForTimeout(400); await shot("flow"); await t("level-full").click(); await t("show-tree").click(); await p.locator(".tr.cur").first().click({ button: "right" }); await t("tree-compare").click(); await t("sheets-diff").waitFor(); await shot("compare", modal()); await p.locator(".modal-h .btn").click();
    await p.keyboard.press("Control+k"); await t("quick-input").fill("valve"); await p.waitForTimeout(400); await shot("search", p.locator(".wb-quick")); await t("quick-input").fill("var12"); await p.waitForTimeout(300); await p.keyboard.press("Enter"); await t("point-refs").waitFor(); await p.waitForTimeout(500); await shot("points");
  },
  async checks({ p, t, shot, open, menu, modal }) {
    await open("t3-900001-prg3-edit"); await t("side-checks").click(); await until(async () => (await t("check-logic").getAttribute("data-state")) === "ok", "compared"); await shot("checks", p.locator(".insp-pane"));
    await t("tree-hide").click(); await t("level-sections").click(); await p.locator(".react-flow__node-folder", { hasText: "Economizer" }).dblclick(); await p.waitForTimeout(900); for (const k of ["small", "full"]) { await menu("menu-view", `constants-${k}`); await p.locator(".react-flow__controls-fitview").click(); await p.waitForTimeout(700); const b = await p.locator(".canvas").boundingBox(); const n = await p.locator(".react-flow__node").evaluateAll((l) => l.map((e) => e.getBoundingClientRect()).map((r) => [r.left, r.top, r.right, r.bottom])); const x = Math.max(b.x, Math.min(...n.map((r) => r[0])) - 12), y = Math.max(b.y, Math.min(...n.map((r) => r[1])) - 12); await p.screenshot({ path: path.join(out, `constants-${k}.png`), clip: { x, y, width: Math.min(520, b.x + b.width - x), height: Math.min(330, b.y + b.height - y) } }); } await menu("menu-view", "constants-small"); await t("level-full").click(); await t("show-tree").click();
    await open("vav-1 lost"); await t("inconsistent-note").waitFor(); await p.waitForTimeout(500); await shot("inconsistent");
    await t("recover-open").click(); await t("rc-eligibility").waitFor(); await t("rc-check").click(); await until(() => t("rc-next").isEnabled(), "checked", 15000); await t("rc-next").click(); await t("rc-next").click(); await t("rc-valid").waitFor({ timeout: 15000 }); await t("rc-next").click(); await t("rc-change").waitFor({ timeout: 15000 }); await shot("recover-preview", modal()); await p.locator(".modal-h .btn").click();
    await open("t3-900001-prg3-edit"); await t("tree-hide").click(); await t("mode-Simulation").click(); await t("sim-panel").waitFor(); const set = (n, v) => t(`sim-point-${n}`).fill(String(v)); await set("IN3", 40); await set("IN9", 1); await t("adv60").click(); await t("bottom-why").click(); const o = await t("why-target").locator("option").allInnerTexts(); await t("why-target").selectOption({ label: o.find((x) => /^OUT9/.test(x)) }); await p.waitForTimeout(500); await shot("why");
    await t("bottom-watch").click(); for (const i of [1, 2, 3, 5]) { await t("watch-add").selectOption({ index: i }); await p.waitForTimeout(250); } await t("adv60").count(); await p.waitForTimeout(300); await shot("watch", p.locator(".bottom:has(.bottom-b)"));
  },
  async explorer({ p, t, shot, explorer, tool, menu, open }) {
    await t("tree-hide").click(); await explorer("OUT"); if (!(await t("t3-direct-table").count())) await t("t3-direct-toggle").click(); await until(() => t("t3-control-OUT2").count(), "outputs"); await t("t3-control-OUT2").click(); await t("t3-ctl-am").selectOption("manual"); await p.waitForTimeout(300); await t("t3-ctl-on").click(); await t("t3-ctl-confirm").fill("OUT2"); await shot("override");
    await t("t3-tab-PRG").click(); await t("t3-read-list").click(); await t("t3-view-1").click(); await t("t3-live-toggle").click(); await p.waitForTimeout(7000); await shot("live-code");
    await t("t3-tab-SCH").click(); await t("wr-open-1").click(); for (const d of [0, 1, 2, 3, 4]) { await t(`wr-${d}-0-on`).fill("07:00"); await t(`wr-${d}-0-off`).fill("18:00"); } await t("wr-confirm").fill("WR1"); await shot("schedule");
    await t("t3-tab-BAK").click(); await t("t3-backup-note").fill("Before changes"); await t("t3-backup-take").click(); await until(async () => /Before changes/.test(await t("t3-backup-table").innerText()), "backup", 60000); await p.waitForTimeout(1500); await shot("backup");
    await tool("history"); await t("history-kind-all").click().catch(() => {}); await p.waitForTimeout(600); await shot("history");
  },
  async monitor({ p, t, shot, open, menu, modal, add, wire, select, set }) {
    await open("room monitor"); await t("tree-hide").click(); await menu("menu-sheet", "new-sheet"); await t("new-name").fill("Supply Air Monitor"); await t("create-sheet").click(); await modal().waitFor({ state: "detached" }); await p.waitForTimeout(1200); await menu("menu-view", "view-minimap");
    const e = await add("entity_input", 0.08, 0.2), r = await add("range_check", 0.38, 0.1), a = await add("alarm", 0.68, 0.1), f = await add("data_freshness", 0.38, 0.48), d = await add("status_display", 0.68, 0.48);
    await select(e); await set("Entity", "sensor.supply_air_temperature"); await set("Unit", "°F"); await select(r); await set("Low", 50); await set("High", 65); await select(a); await set("Alarm Text", "Supply air out of range"); await select(f); await set("Stale After", 300); await set("Threshold Basis", "The sensor reports every 60 s");
    await wire(e, "value", r, "in"); await wire(r, "out", a, "in"); await wire(e, "sample", f, "sample"); await wire(f, "status", d, "in"); await t("tidy-layout").click(); await p.waitForTimeout(700); await t("save-draft").click(); await p.waitForTimeout(4500); await p.keyboard.press("Escape"); await t("mode-Live Monitoring").click(); await p.waitForTimeout(1500); await p.locator(".react-flow__controls-fitview").click(); await p.waitForTimeout(3500); await shot("monitoring");
  },
  async templates({ p, t, shot, open, menu, modal }) {
    await open("room monitor"); await menu("menu-sheet", "new-from-template"); await t("tpl-select").selectOption({ label: (await t("tpl-select").locator("option").allInnerTexts()).find((x) => /Heat Exchanger - Steam/.test(x)) }); await t("tpl-name").fill("HX-1 Control"); await modal().locator(".field", { hasText: /BACnet instance/i }).locator("input").fill(String(SIM)); await p.waitForTimeout(700); await modal().locator(".field", { hasText: /Steam valve/i }).first().scrollIntoViewIfNeeded(); await shot("template", modal());
    await modal().getByRole("button", { name: "Close" }).first().click(); await menu("menu-sheet", "new-from-template"); await t("tpl-select").selectOption({ label: (await t("tpl-select").locator("option").allInnerTexts()).find((x) => /^Demo/.test(x)) }); await t("tpl-name").fill("VAV and AHU demo"); await p.waitForTimeout(500); await t("tpl-create").click(); await modal().waitFor({ state: "detached" }); await p.waitForTimeout(1500);
    await t("tree-hide").click(); await t("mode-Simulation").click(); const sc = t("scenario-select"); await sc.selectOption({ label: (await sc.locator("option").allInnerTexts()).find((x) => /vav-ahu/.test(x)) }); for (let i = 0; i < 3; i++) await t("adv60").click(); await p.locator(".react-flow__controls-fitview").click(); await p.waitForTimeout(4000); await shot("demo");
  },
  // what an MCP client asks for, and a program that is newer than its stored copy
  async requests({ p, t, shot, tool }) {
    const I = 900001, post = async (to, body) => { const r = await (await fetch(`${URL}${to}`, { method: "POST", body: JSON.stringify(body) })).json(); assert.ok(!r.error, JSON.stringify(r)); return r.result ?? r; };
    const ask = async (index, changes) => assert.ok((await post("agent", { tool: "configure_point", args: { instance: I, category: "VAR", index, changes } })).operation_id, `request for VAR${index}`), call = (m) => post("ws", m);
    await tool("points"); await t("pdb-controller").selectOption(String(I)); await t("pdb-show").selectOption("nolabel"); await p.waitForTimeout(500); await shot("no-label");
    await ask(21, { value: 2 }); await p.waitForTimeout(1500); await ask(31, { label: "MIN OA POS", description: "Minimum outdoor air" }); await ask(40, { label: "SAT HIGH" }); await ask(70, { label: "HX1 ENABLE" });
    await tool("approvals"); await t("approval-group").waitFor(); await p.waitForTimeout(500); await shot("approvals");
    for (let n = await t("approval-reject").count(); n; n--) { await t("approval-reject").first().click(); await until(async () => (await t("approval-reject").count()) < n, "rejected"); }
    const now = await call({ type: "bas_wiresheet/t3_program_read", instance: I, slot: 4 }), chk = await call({ type: "bas_wiresheet/t3_code_check", instance: I, slot: 4, source: `${now.listing.replace(/\r?\n\d+ END\s*$/, "")}\r\n9000 VAR99 = 1\r\n9010 END\r\n` });
    await call({ type: "bas_wiresheet/t3_code_apply", token: chk.token, confirm: "PROGRAM 4" }); await p.evaluate(() => window.dispatchEvent(new Event("focus"))); await p.waitForTimeout(1000);
    if (!(await p.locator('[data-testid="tree-c:900001"][aria-expanded="true"]').count())) await p.locator('[data-testid="tree-c:900001"] .tr-x').click();
    const row = p.locator(`[data-testid*="program:${I}:4"]`).first();
    if (!(await row.count())) for (const e of await p.locator(".tr.t-equipment .tr-x").all()) { await e.click(); await p.waitForTimeout(200); if (await row.count()) break; }
    await row.click({ button: "right" }); await t("tree-details").click(); await t("copy-old").waitFor(); await shot("copy-old");
  },
};
(async () => { fs.mkdirSync(out, { recursive: true }); const browser = await chromium.launch(process.env.CHROME ? { executablePath: process.env.CHROME } : {}); let bad = 0;
  for (const name of only.length ? only : Object.keys(PARTS)) { const s = await session(browser), t0 = Date.now(); try { await PARTS[name](s); console.log(`ok ${name} (${((Date.now() - t0) / 1000).toFixed(1)} s)`); } catch (e) { bad = 1; console.log(`NOT OK ${name}: ${String(e.stack || e).slice(0, 700)}`); await s.p.screenshot({ path: path.join(out, `failed-${name}.png`) }).catch(() => {}); } await s.close(); }
  await browser.close(); process.exit(bad); })();
