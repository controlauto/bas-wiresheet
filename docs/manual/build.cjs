// Builds docs/BAS_Wire_Sheet_User_Manual.pdf from manual.html, the block catalog and the screenshots. See README.md.
//   PLAYWRIGHT=<playwright package> CHROME=<chrome> [FONTS=<folder with inter.woff2 and mono.woff2>] node docs/manual/build.cjs <screenshot folder> [output.pdf]
const path = require("node:path"), fs = require("node:fs"), { chromium } = require(process.env.PLAYWRIGHT || "playwright");
const here = __dirname, root = path.resolve(here, "../.."), read = (f) => fs.readFileSync(path.join(root, f), "utf8");
const [, , shots, out = path.join(root, "docs/BAS_Wire_Sheet_User_Manual.pdf")] = process.argv, FONTS = process.env.FONTS;
const T3 = ["t3_read", "t3_write", "t3_panel_in", "t3_panel_out", "modbus_read", "modbus_write", "cb_local_read", "cb_local_write"], MONITORING = ["entity_input", "data_freshness", "average", "rate", "ramp"]; // as libOnly in App.jsx
const esc = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;");
function blocks() {
  const cat = JSON.parse(read("custom_components/bas_wiresheet/runtime/blocks.json")), all = Object.entries(cat.blocks);
  return cat.categories.map((c) => { const l = all.filter(([, b]) => b.category === c); return l.length ? `<h3>${esc(c)}</h3><table><thead><tr><th style="width:26%">Block</th><th>What it does</th><th style="width:19%">Sheet type</th></tr></thead><tbody>${l.map(([t, b]) => `<tr><td>${esc(b.label)}</td><td>${esc(b.description)}</td><td>${t === "cb_unmapped" ? "Generated sheets" : T3.includes(t) ? "T3000" : MONITORING.includes(t) ? "Monitoring" : "Both"}</td></tr>`).join("")}</tbody></table>` : ""; }).join("");
}
const pages = (pdf) => (pdf.toString("latin1").match(/\/Type\s*\/Page\b(?!s)/g) || []).length;
(async () => {
  let n = 0, fig = 0; const names = [], version = JSON.parse(read("custom_components/bas_wiresheet/manifest.json")).version, date = process.env.MANUAL_DATE || new Date().toLocaleDateString("en-US", { month: "long", year: "numeric" });
  let html = fs.readFileSync(path.join(here, "manual.html"), "utf8").replace("{{version}}", version).replace("{{date}}", date).replace("{{blocks}}", blocks());
  html = html.replace(/<section><h1>(.*?)<\/h1>/g, (_, t) => { n++; names.push(t); return `<section id="c${n}"><h1>${n}. ${t}</h1>`; }).replace(/<figcaption>/g, () => `<figcaption><b>Figure ${++fig}.</b> `);
  html = html.replace(/<img src="([^"]+)">/g, (_, f) => { const file = path.join(path.resolve(shots), `${f}.png`); if (!fs.existsSync(file)) throw new Error(`Missing screenshot ${f}`); return `<img src="data:image/png;base64,${fs.readFileSync(file).toString("base64")}" alt="">`; });
  const face = FONTS ? `<style>${[["Inter", "inter"], ["JetBrains Mono", "mono"]].map(([a, f]) => `@font-face{font-family:"${a}";font-weight:100 900;src:url(data:font/woff2;base64,${fs.readFileSync(path.join(FONTS, `${f}.woff2`)).toString("base64")})}`).join("")}</style>` : "";
  html = html.replace('<link rel="stylesheet" href="manual.css">', `${face}<style>${fs.readFileSync(path.join(here, "manual.css"), "utf8")}</style>`);
  const browser = await chromium.launch(process.env.CHROME ? { executablePath: process.env.CHROME } : {}), p = await browser.newPage();
  const foot = '<div style="width:100%;font:7px Arial;color:#55606e;padding:0 0.7in;display:flex;justify-content:space-between"><span>BAS Wire Sheet User Manual</span><span class="pageNumber"></span></div>';
  const print = async (doc) => { await p.setContent(doc, { waitUntil: "load" }); await p.evaluate(() => document.fonts.ready); return p.pdf({ preferCSSPageSize: true, printBackground: true, displayHeaderFooter: true, headerTemplate: "<span></span>", footerTemplate: foot, outline: true, tagged: true }); };
  const toc = (at) => names.map((t, i) => `<a href="#c${i + 1}"><span>${i + 1}. ${t}</span><span>${at[i]}</span></a>`).join("");
  // a chapter starts on the page after everything that comes before it
  const at = []; let start = pages(await print(html.replace("{{toc}}", toc(names)).replace(/<section[\s\S]*<\/section>/, ""))) + 1;
  for (let i = 1; i <= n; i++) { at.push(start); if (i < n) { const only = html.replace(/<div class="cover">[\s\S]*?(?=<section id="c1")/, "").replace(/<section id="c(\d+)">[\s\S]*?<\/section>/g, (m, k) => (Number(k) === i ? m : "")); start += pages(await print(only)); } }
  const pdf = await print(html.replace("{{toc}}", toc(at))); fs.writeFileSync(out, pdf); console.log(`${out}: ${pages(pdf)} pages, ${fig} figures, ${(pdf.length / 1e6).toFixed(1)} MB; chapters at ${at.join(", ")}`); await browser.close();
})().catch((e) => { console.error(e); process.exit(1); });
