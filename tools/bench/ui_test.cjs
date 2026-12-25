// Browser regression of the workbench against tools/bench/bench.py (made-up site, simulated controllers).
//   PLAYWRIGHT=<playwright package folder> CHROME=<chrome> node tools/bench/ui_test.cjs [part] [screenshot folder]
// Parts: navigate, edit, wires, arrange, simulate, view, sizes. Without a part all of them run, one after the other.
const assert = require("node:assert/strict"), path = require("node:path");
const { chromium } = require(process.env.PLAYWRIGHT || "playwright"), URL = process.env.BENCH || "http://127.0.0.1:18919/";
const [, , part = "all", shots = ""] = process.argv;
const call = async (msg) => { const r = await (await fetch(`${URL}ws`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(msg) })).json(); return r && r.result !== undefined ? r.result : r; };
const writes = async () => (await fetch(`${URL}writes`)).text();
const EDIT = "t3-900001-prg3-edit";

async function session(browser, size = { width: 1920, height: 1080 }, as = "") {
  const context = await browser.newContext({ viewport: size }), p = await context.newPage(), errors = [];
  p.on("pageerror", (e) => errors.push(String(e))); p.on("console", (m) => { if (m.type() === "error" && !/404/.test(m.text())) errors.push(m.text()); }); p.setDefaultTimeout(8000);
  await p.goto(URL + (as && `?as=${as}`)); const t = (id) => p.getByTestId(id); await t("breadcrumbs").waitFor();
  const s = { p, t, errors, context, crumbs: async () => (await t("breadcrumbs").innerText()).replace(/\n/g, "").replace(/[☆★⌖]/g, ""), shot: (n) => shots && p.screenshot({ path: path.join(shots, `${n}.png`) }),
    open: async (q) => { await p.keyboard.press("Control+k"); await t("quick-input").fill(q); await p.waitForTimeout(150); await p.keyboard.press("Enter"); await t("quick").waitFor({ state: "detached" }); await p.waitForTimeout(1300); },
    menu: async (m, item) => { await t(m).click(); await t(item).click(); }, end: async () => { assert.deepEqual(errors, [], "no errors in the browser"); await context.close(); } };
  return s;
}
const until = async (fn, what, ms = 8000) => { const end = Date.now() + ms; for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) throw new Error(`Timed out: ${what}`); await new Promise((r) => setTimeout(r, 120)); } };

const PARTS = {
  async navigate(browser) {
    const before = await writes(), sheet = async () => { const s = (await call({ type: "bas_wiresheet/get", sheet_id: EDIT })).draft, b = await call({ type: "bas_wiresheet/t3_compile", sheet: s }); return [JSON.stringify(s), b.sha256]; }, was = await sheet();
    const { p, t, crumbs, open, menu, shot, end } = await session(browser);
    if (await p.locator(".tr.t-equipment").count() === 0) { await t("tree-suggest-all").click(); assert.match(await p.locator(".sg").first().innerText(), /program name/); await shot("suggested-equipment"); await t("suggest-accept").click(); }
    if (!(await p.locator('[data-testid="tree-c:900001"][aria-expanded="true"]').count())) await p.locator('[data-testid="tree-c:900001"] .tr-x').click();
    const eq = p.locator(".tr.t-equipment", { hasText: "AHU-1" }).first(); await eq.click(); assert.ok(!(await crumbs()).endsWith("AHU-1"), "one click never leaves the page"); await eq.dblclick(); await until(async () => (await crumbs()).endsWith("AHU-1"), "equipment page"); await shot("equipment-overview");
    await p.locator('[data-testid="eq-program:900001:3"] .eq-secs button', { hasText: "Economizer" }).dblclick(); await until(async () => /PRG3/.test(await crumbs()), "program"); await p.waitForTimeout(1200); await shot("full-wire-sheet");
    await t("level-sections").click(); await p.locator(".react-flow__node-folder").first().waitFor(); await p.waitForTimeout(700); { const c = await p.locator(".canvas").boundingBox(); for (const b of await p.locator(".react-flow__node").all()) { const r = await b.boundingBox(); assert.ok(r.x >= c.x + 8 && r.x + r.width <= c.x + c.width - 8, "a fitted level leaves a margin"); } } await shot("sections");
    await p.locator(".react-flow__node-folder", { hasText: "Economizer" }).dblclick(); await until(async () => /› ?Economizer$/.test((await crumbs()).trim()), "section"); await p.waitForTimeout(700); await shot("section-detail");
    const tag = p.locator(".react-flow__node .tag.from").first(); if (await tag.count()) { await tag.dblclick(); await p.waitForTimeout(700); }
    await t("nav-back").click(); await p.waitForTimeout(500); assert.match(await crumbs(), /Economizer/, "Back returns to the section"); await t("nav-back").click(); await p.waitForTimeout(400); await t("nav-forward").click(); await p.waitForTimeout(400); assert.match(await crumbs(), /Economizer/);
    await t("bookmark").click(); await t("nav-bookmarks").click(); assert.match(await t("wb-menu").innerText(), /Economizer/); await t("nav-bookmarks").click();
    // the code and the drawing point at each other
    await t("toggle-code").click(); await p.locator('.code-l [data-line="150"]').click(); await until(async () => /Heating valve/.test(await crumbs()), "a line opens its section"); assert.ok(await p.locator(".react-flow__node.selected").count() >= 1); await p.waitForTimeout(500); await shot("control-basic");
    // references across programs
    await open("VAR12"); await t("point-refs").waitFor(); assert.match(await t("point-refs").innerText(), /PRG1[\s\S]*Read by[\s\S]*PRG3/); await shot("point-database"); await p.locator(".ref .btn", { hasText: "Go" }).first().click(); await until(async () => /PRG1/.test(await crumbs()), "go to the writer"); assert.ok(await until(() => p.locator(".react-flow__node.selected").count(), "the writer is selected"));
    // the workspace comes back
    await open(EDIT); await menu("menu-view", "view-minimap"); await menu("menu-view", "view-minimap"); const tabs = await p.locator(".wb-tab").allInnerTexts(), at = await crumbs(); await p.waitForTimeout(300); await p.reload(); await t("breadcrumbs").waitFor(); await until(async () => (await crumbs()) === at, "same place after a reload"); assert.deepEqual(await p.locator(".wb-tab").allInnerTexts(), tabs);
    await t("tree-search").fill("prg4"); await p.waitForTimeout(200); assert.match(await p.locator(".tree").innerText(), /ALARMS/); await t("tree-search").fill("");
    // the slot that lost its code
    await open("vav-1 lost"); assert.match(await t("inconsistent-note").innerText(), /not proof of an empty slot/); assert.ok(await t("make-sheet").isDisabled()); assert.match(await t("listing").innerText(), /VAV-1/); await shot("inconsistent-readback");
    await open("Diagnostics"); await shot("diagnostics");
    assert.equal(await writes(), before, "navigation writes nothing to a controller"); assert.deepEqual(await sheet(), was, "navigation changes neither the sheet nor its compiled code"); await end();
  },
  async edit(browser) {
    const { p, t, open, menu, shot, end } = await session(browser); await open(EDIT); if (!(await t("references").count())) await t("side-checks").click();
    const count = () => p.locator(".react-flow__node").count(), state = async (id) => (await t(`check-${id}`)).getAttribute("data-state"), tidyMenu = async (loc, item) => { await loc.click({ button: "right" }); await t(item).click(); };
    await until(async () => (await state("compile")) === "ok" && (await state("logic")) === "ok", "compiled and compared"); assert.equal(await state("bytes"), "ok"); await shot("checks");
    await t("level-full").click(); await p.waitForTimeout(700); const n0 = await count(), not = p.locator(".react-flow__node-bas", { has: p.locator(".blk-name", { hasText: /^NOT$/ }) }).first(); await not.scrollIntoViewIfNeeded().catch(() => {});
    await t("level-sections").click(); await p.locator(".react-flow__node-folder", { hasText: "Economizer" }).dblclick(); await p.waitForTimeout(800);
    // replace AND by OR: every wire can stay
    await tidyMenu(p.locator(".react-flow__node-bas", { has: p.locator(".blk-name", { hasText: /^AND$/ }) }).first(), "ctx-replace"); await p.keyboard.type("OR"); await p.keyboard.press("Enter"); await p.waitForTimeout(400); assert.ok(await p.locator(".blk-name", { hasText: /^OR$/ }).count()); await t("undo").click(); await p.waitForTimeout(300); assert.equal(await p.locator(".blk-name", { hasText: /^OR$/ }).count(), 0);
    // a block note is kept with the sheet and changes no code
    await p.locator(".react-flow__node-bas", { has: p.locator(".blk-name", { hasText: /^MIN$/ }) }).first().click(); await t("side-docs").click(); await t("block-notes").fill("Limits the damper"); await p.waitForTimeout(1800); await t("side-checks").click(); await until(async () => (await state("compile")) === "ok", "compiled again"); assert.equal(await state("bytes"), "ok", "a note does not change the code");
    // unsaved changes survive another tab
    await open("room"); assert.equal(await p.locator(".wb-tab .tr-dirty").count(), 1); await p.locator(`[data-testid="tab-sheet:${EDIT}"]`).click(); await p.waitForTimeout(1200); assert.ok(await p.locator(".blk-note").count(), "the note is still there"); assert.ok(await t("undo").isEnabled()); await t("undo").click(); await p.waitForTimeout(300);
    // a section made by hand, on a sheet drawn by hand
    await t("level-full").click(); await p.waitForTimeout(500); assert.equal(await count(), n0);
    await shot("editable-copy"); await end();
  },
  async wires(browser) {
    const before = await writes(), { p, t, open, shot, end } = await session(browser); await open(EDIT); await t("level-sections").click(); await p.locator(".react-flow__node-folder", { hasText: "Economizer" }).dblclick(); await p.waitForTimeout(900);
    // while a wire is drawn, the inputs it fits stand out
    const src = p.locator(".react-flow__node-bas", { has: p.locator(".blk-name", { hasText: /^NOT$/ }) }).first().locator(".react-flow__handle.source"), b = await src.boundingBox(); await p.mouse.move(b.x + b.width / 2, b.y + b.height / 2); await p.mouse.down(); await p.mouse.move(b.x + 60, b.y + 300, { steps: 6 });
    const look = (c) => p.locator(`.linking .blk .react-flow__handle.target.${c}`).first().evaluate((e) => Number(getComputedStyle(e).opacity)); assert.equal(await look("pt-boolean"), 1); assert.ok((await look("pt-number")) < 0.5); await shot("compatible-ports"); await p.mouse.move(b.x + b.width / 2, b.y + b.height / 2, { steps: 4 }); await p.mouse.up(); await p.waitForTimeout(200); await p.keyboard.press("Escape"); assert.equal(await p.locator(".linking").count(), 0);
    // a block put into a wire is wired on both sides
    const n0 = await p.locator(".react-flow__node").count(), e0 = await p.locator(".react-flow__edge").count(); const at = await p.locator(".react-flow__edge").evaluateAll((es) => { for (const e of es) { const w = e.querySelector("path"), m = w.getScreenCTM(), l = w.getTotalLength(); for (const f of [0.5, 0.3, 0.7]) { const q = w.getPointAtLength(l * f), x = q.x * m.a + m.e, y = q.y * m.d + m.f; let hit = e.getRootNode().elementFromPoint(x, y); if (hit && hit.closest(".react-flow__edge") === e) return { x, y }; } } return null; });
    assert.ok(at, "a wire can be reached with the mouse"); await p.mouse.click(at.x, at.y, { button: "right" }); await t("ctx-insert").click(); await p.waitForTimeout(200); await shot("insert-into-wire"); await p.keyboard.type(process.env.INSERT || "abs"); await p.waitForTimeout(150); await p.keyboard.press("Enter"); await p.waitForTimeout(700); assert.equal(await p.locator(".react-flow__node").count(), n0 + 1, "one more block"); assert.equal(await p.locator(".react-flow__edge").count(), e0 + 1, "and one more wire"); await t("undo").click();
    // favorites, terminals, warning levels
    if (!(await p.locator('[data-testid="tree-c:900001"][aria-expanded="true"]').count())) await p.locator('[data-testid="tree-c:900001"] .tr-x').click();
    await t("tree-c:900001").click({ button: "right" }); await p.getByText(/Favorite/).first().click(); assert.match(await t("tree-favorites").innerText(), /Plant controller/);
    await t("nav-tools").click(); await p.locator('[data-testid^="view-"]', { hasText: "I/O and Variables" }).click(); await p.getByRole("button", { name: "Terminals" }).click(); await p.waitForTimeout(700); await shot("terminals");
    await open("PRG3 temperature"); await t("nav-tools").click(); await t("tools-memory").click(); await t("memYellow").fill("20"); await p.waitForTimeout(200); await shot("memory-levels"); assert.ok(await p.locator(".membar.yellow, .mem.yellow, [data-level='yellow']").count(), "the bar changes color"); assert.equal(await writes(), before); await end();
  },
  async arrange(browser) {
    const before = await writes(), { p, t, open, menu, shot, end } = await session(browser), org = async () => (await call({ type: "bas_wiresheet/project_get" })).organization; let answer = "yes", asked = "";
    p.on("dialog", (d) => { asked = d.message(); answer === null ? d.dismiss() : d.accept(answer); });
    if (await p.locator(".tr.t-equipment").count() === 0) { await t("tree-suggest-all").click(); await t("suggest-accept").click(); }
    if (!(await p.locator('[data-testid="tree-c:900001"][aria-expanded="true"]').count())) await p.locator('[data-testid="tree-c:900001"] .tr-x').click();
    // rename, move a program to another equipment and back, pin a favorite: the sheets stay as they are
    const drafts = async () => JSON.stringify((await call({ type: "bas_wiresheet/project_get" })).sheets.map((s) => [s.id, s.instance, s.slot, s.blocks])), was = await drafts(), eq = (n) => p.locator(".tr.t-equipment", { hasText: n }).first();
    await eq("HX-1").click(); await p.keyboard.press("F2"); await t("tree-edit").fill("HX-1 Hot water"); await p.keyboard.press("Enter"); await until(async () => (await org()).equipment.some((e) => e.name === "HX-1 Hot water"), "renamed"); await eq("HX-1 Hot water").click(); await p.keyboard.press("F2"); await t("tree-edit").fill("HX-1"); await p.keyboard.press("Enter"); await until(async () => (await org()).equipment.some((e) => e.name === "HX-1"), "named back");
    if ((await eq("AHU-1").getAttribute("aria-expanded")) !== "true") await eq("AHU-1").locator(".tr-x").click(); const members = async (n) => (await org()).equipment.find((e) => e.name === n).members, m0 = await members("HX-1");
    const row = p.locator(".tr", { hasText: "AHU-1 ALARMS" }).first(); await row.dragTo(eq("HX-1")); await until(async () => (await members("HX-1")).includes("program:900001:4"), "moved to the other equipment"); assert.equal(await drafts(), was, "moving in the tree changes no sheet, controller or slot");
    if ((await eq("HX-1").getAttribute("aria-expanded")) !== "true") await eq("HX-1").locator(".tr-x").click(); await p.locator(".tr", { hasText: "AHU-1 ALARMS" }).first().dragTo(eq("AHU-1")); await until(async () => !(await members("HX-1")).includes("program:900001:4"), "moved back"); assert.deepEqual(await members("HX-1"), m0);
    // function block: saved from a selection, inserted on a sheet as ordinary blocks
    await open(EDIT); const count = () => p.locator(".react-flow__node").count(), n0 = await count(); await t("level-sections").click(); await p.locator(".react-flow__node-folder", { hasText: "Heating valve" }).click({ button: "right" }); await t("ctx-dup-section").click(); await p.waitForTimeout(600); assert.equal(await p.locator(".react-flow__node-folder", { hasText: "Heating valve" }).count(), 2, "the section is there twice"); await t("undo").click(); await p.waitForTimeout(400);
    await p.locator(".react-flow__node-folder", { hasText: "Economizer" }).first().dblclick(); await p.waitForTimeout(800); const block = (n) => p.locator(".react-flow__node-bas", { has: p.locator(".blk-name", { hasText: n }) }).first(); await block(/^MIN$/).click(); await p.keyboard.down("Control"); await block(/^AND$/).click(); await p.keyboard.up("Control"); answer = "Bench function"; await block(/^AND$/).click({ button: "right" }); await t("ctx-function").click(); await until(async () => (await org()).library.some((f) => f.name === "Bench function"), "function block saved");
    await t("level-full").click(); await p.waitForTimeout(500); const full0 = await count(); await p.locator(".lib-item", { hasText: "Bench function" }).first().dblclick(); await p.waitForTimeout(700); assert.equal(await count(), full0 + 2, "its blocks are on the sheet"); await shot("function-block");
    // closing a sheet with unsaved work asks first
    answer = null; await t(`close-sheet:${EDIT}`).click(); assert.match(asked, /not saved/); assert.equal(await t(`tab-sheet:${EDIT}`).count(), 1); answer = "yes"; await t(`close-sheet:${EDIT}`).click(); await until(async () => (await t(`tab-sheet:${EDIT}`).count()) === 0, "closed"); await open(EDIT); assert.ok(await t("level-full").evaluate((e) => e.classList.contains("on")), "it opens in the view it was left in"); assert.equal(await count(), full0, "the discarded changes are gone"); await t("level-sections").click(); await p.waitForTimeout(500); assert.equal(await count(), n0, "and the same sections");
    const o = await org(); await call({ type: "bas_wiresheet/project_save", organization: { ...o, library: o.library.filter((f) => f.name !== "Bench function") }, expected_version: o.version }); assert.equal(await writes(), before); await end();
  },
  async view(browser) { // a user who may only look
    const before = await writes(), { p, t, open, shot, end } = await session(browser, undefined, "viewer"); await open(EDIT); await p.waitForTimeout(800); await shot("viewer");
    assert.equal(await p.locator(".lib-item, [data-testid='suggest-accept'], [data-testid='tree-suggest-all']").count(), 0); assert.equal(await p.getByRole("button", { name: "Save Draft" }).count(), 0); const send = p.getByRole("button", { name: /Send to Controller/ }); assert.ok(!(await send.count()) || (await send.isDisabled()));
    await open("PRG2 fans"); await t("mode-Live Monitoring").click(); await t("side-live").click(); await until(async () => /IN5\s+SFSTATUS\s+(0|OFF)/i.test(await t("live-panel").innerText()), "live inputs have their value");
    await open("Program History"); await open("Physical Inputs"); await until(async () => /Physical Inputs/.test(await t("tree-place").innerText()), "the tree follows the page"); await p.locator(`[data-testid="tab-sheet:${EDIT}"]`).click(); await p.waitForTimeout(900);
    await open("PRG4 alarms"); await t("mode-Simulation").click(); await t("sim-panel").waitFor(); const r = await p.evaluate(() => document.querySelector("bas-wiresheet-panel").hass.callWS({ type: "bas_wiresheet/project_save", organization: { equipment: [] }, expected_version: 0 }).then(() => "saved", (e) => e.code || String(e))); assert.notEqual(r, "saved"); assert.equal(await writes(), before); await end();
  },
  async simulate(browser) {
    const { p, t, open, menu, shot, end } = await session(browser); await open(EDIT); await t("mode-Simulation").click(); await t("sim-panel").waitFor(); const rows = p.locator('[data-testid="sim-t3-points"] tr'), set = async (pt, v) => rows.filter({ hasText: pt }).first().locator("input").fill(String(v));
    await t("scan1").click(); assert.match(await t("sim-panel").innerText(), /Scan 1/); await set("IN3", 40); await set("IN9", 1); await t("adv60").click(); await t("bottom-why").click(); const opts = await t("why-target").locator("option").allInnerTexts(); await t("why-target").selectOption({ label: opts.find((o) => /^OUT9/.test(o)) }); await until(async () => /IN9|FREEZE/.test(await t("why-summary").innerText()), "the freeze input explains the valve"); await shot("why-output");
    await t("bottom-watch").click(); await t("watch-add").selectOption({ index: 1 }); await p.waitForTimeout(200); await p.locator('[data-testid="watch"] tbody input').first().fill("12345"); assert.match(await t("watch").innerText(), /differs/); await t("side-live").click(); assert.match(await t("live-panel").innerText(), /Simulated values, not from the field/); assert.match(await t("live-panel").innerText(), /IN3\s+OAT\s+40/); await shot("watch");
    await t("mode-Edit").click(); await t("side-checks").click(); assert.equal(await t("check-sim").getAttribute("data-state"), "ok"); await end();
  },
  async refine(browser) { // 0.19.1: preferences, new and copied sheets, comparison, unsaved work, a slot that lost its code
    const before = await writes(), { p, t, open, shot, end, errors } = await session(browser); p.on("dialog", (d) => d.accept(d.defaultValue()));
    await t("nav-tools").click(); await t("tools-prefs").click(); await t("pref-open").selectOption("code"); await t("pref-theme").selectOption("light"); assert.ok(await p.locator(".wb.theme-light").count()); await t("pref-theme").selectOption("dark"); await p.locator(".modal-h .btn").click();
    await open("PRG2 fans"); await t("code-view").waitFor(); assert.ok(await t("level-code").evaluate((e) => e.classList.contains("on")), "opens as Control Basic when asked"); await t("nav-tools").click(); await t("tools-prefs").click(); await t("pref-open").selectOption("sections"); await p.locator(".modal-h .btn").click();
    // a second copy gets a name of its own, and the sheets of the slot can be compared
    const names = async () => (await call({ type: "bas_wiresheet/list" })).sheets.map((s) => s.name), n0 = (await names()).length; await open(EDIT); await p.locator(".tr.cur").first().click({ button: "right" }); await t("tree-duplicate").click(); await until(async () => (await names()).length === n0 + 1, "a copy was made"); const all = await names(); assert.equal(new Set(all).size, all.length, "every sheet has a name of its own");
    await open("PRG3 temperature"); await p.locator('[data-testid^="tree-program:900001:3"], .tr:has-text("PRG3")').first().click({ button: "right" }); await t("tree-compare").click(); await t("sheets-diff").waitFor(); assert.match(await t("authoritative").innerText(), /Temperature/i); assert.match(await t("sheets-logic").innerText(), /Equal/); assert.ok(await p.locator(".modal-b").last().evaluate((e) => e.scrollWidth <= e.clientWidth + 1), "the comparison fits its window"); await shot("compare-sheets"); await p.locator(".modal-h .btn").click();
    // unsaved work comes back after the browser was closed, and only when asked
    await open(EDIT); await t("level-full").click(); await p.waitForTimeout(500); await p.locator(".react-flow__node-bas", { has: p.locator(".blk-name", { hasText: /^NOT$/ }) }).first().dispatchEvent("click"); await t("side-properties").click(); await t("insp-block-name").fill("Kept name"); await p.waitForTimeout(2200); await p.reload(); await t("rescue").waitFor(); await shot("unsaved-work"); assert.ok(await t("level-full").evaluate((e) => e.classList.contains("on")), "the same view after a reload"); await t("rescue-restore").click(); await until(() => p.locator(".blk-name", { hasText: "Kept name" }).count(), "the work is back"); await t("undo").click(); await until(async () => !(await p.locator(".blk-name", { hasText: "Kept name" }).count()), "and can be undone");
    // a slot that lost its code: refused, then a controlled check, then only with the typed text
    if (!(await names()).includes("Replace lost")) await call({ type: "bas_wiresheet/save_draft", create: true, sheet: { schema: "bas-wiresheet/1", id: "replace-lost", name: "Replace lost", mode: "t3000", description: "", equipment: [], t3000: { device_instance: 900002, program_slot: 2 }, blocks: [{ id: "r", type: "t3_read", label: "r", params: { point: "IN2", value_type: "number" }, position: { x: 0, y: 0 } }, { id: "o", type: "t3_write", label: "o", params: { point: "VAR2", value_type: "number" }, position: { x: 300, y: 0 } }], wires: [{ id: "w", from: { block: "r", port: "value" }, to: { block: "o", port: "in" } }] } });
    await p.reload(); await t("breadcrumbs").waitFor(); await open("replace-lost"); await t("t3-send").click(); await p.waitForTimeout(1500); assert.equal(await t("send-confirm").count(), 0); assert.ok(!(await t("send-apply").count()) || (await t("send-apply").isDisabled()), "refused before the check"); await shot("lost-slot-refused"); await p.locator(".modal-h .btn").click();
    const r = await call({ type: "bas_wiresheet/t3_readback_check", instance: 900002, slot: 2 }); await t("t3-send").click(); await t("send-confirm").waitFor({ timeout: 15000 }); assert.ok(await t("send-apply").isDisabled()); await t("send-typed").fill("yes"); assert.ok(await t("send-apply").isDisabled()); await t("send-typed").fill("REPLACE PROGRAM 2"); assert.ok(await t("send-apply").isEnabled()); await shot("lost-slot-confirm");
    assert.equal(await writes(), before, "nothing was written"); await end();
  },
  async sizes(browser) {
    for (const [w, h] of [[1366, 768], [1920, 1080], [2560, 1440]]) {
      const { p, t, open, shot, end } = await session(browser, { width: w, height: h }); await open("t3-900001-prg2"); await p.waitForTimeout(500);
      const box = await p.locator(".canvas").boundingBox(); assert.ok(box.width > w * 0.36 && box.height > h * 0.6, `the sheet keeps most of ${w}x${h}: ${Math.round(box.width)}x${Math.round(box.height)}`);
      const wide = await p.evaluate(() => document.documentElement.scrollWidth > window.innerWidth); assert.ok(!wide, "no sideways scroll"); await shot(`size-${w}`);
      await t("menu-view").click(); await t("view-focus").click(); await p.waitForTimeout(300); const f = await p.locator(".canvas").boundingBox(); assert.ok(f.width > w * 0.95); await t("focus-off").click(); await end();
    }
  },
};
(async () => { const browser = await chromium.launch(process.env.CHROME ? { executablePath: process.env.CHROME } : {}); let bad = 0;
  for (const name of part === "all" ? Object.keys(PARTS) : [part]) { const s = Date.now(); try { await PARTS[name](browser); console.log(`ok ${name} (${((Date.now() - s) / 1000).toFixed(1)} s)`); } catch (e) { bad++; console.log(`NOT OK ${name}: ${String(e.stack || e).slice(0, 900)}`); if (shots) for (const c of browser.contexts()) for (const q of c.pages()) await q.screenshot({ path: path.join(shots, `failed-${name}.png`) }).catch(() => {}); } }
  await browser.close(); process.exit(bad ? 1 : 0); })();
