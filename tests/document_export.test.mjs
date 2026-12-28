import test from "node:test";
import assert from "node:assert/strict";
import { build } from "../frontend/node_modules/esbuild/lib/main.js";
import { fileURLToPath } from "node:url";

// Bundle the real export entrypoint, not a copied interpolation.
const result = await build({
  entryPoints: [fileURLToPath(new URL("../frontend/src/Extras.jsx", import.meta.url))],
  bundle: true, format: "esm", platform: "node", write: false,
  loader: { ".css": "text" }, jsx: "automatic",
});
const { buildDocument } = await import("data:text/javascript;base64," + Buffer.from(result.outputFiles[0].text).toString("base64"));

test("Program in Words escapes legacy stored line values in printable HTML", () => {
  const html = buildDocument({
    sheet: { id: "doc", name: "doc", blocks: [], wires: [] },
    words: [{ title: "Program", lines: [
      { n: 1, text: "Legacy", line: '<sample & "quoted">' },
      { n: 2, text: "Normal", line: 20 },
      { n: 3, text: "Unnumbered", line: null },
    ] }],
  });
  assert.match(html, /line &lt;sample &amp; &quot;quoted&quot;&gt;/);
  assert.ok(!html.includes('<sample & "quoted">'));
  assert.match(html, /line 20<\/td>/);
  assert.ok(!html.includes("line null"));
});
