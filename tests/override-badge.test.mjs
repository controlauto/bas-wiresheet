import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";

const source = readFileSync(new URL(
  "../custom_components/bas_wiresheet/frontend/bws-override.js", import.meta.url,
), "utf8");

class SvgNode {
  constructor(tagName) {
    this.tagName = tagName;
    this.children = [];
    this.style = {};
    this.isConnected = true;
  }

  addEventListener() {}
  setAttribute() {}
  getBBox() { return { x: 0, y: 0, width: 100, height: 50 }; }
  appendChild(child) { this.children.push(child); child.parent = this; }
  remove() { this.parent.children.splice(this.parent.children.indexOf(this), 1); }
  set innerHTML(_) { assert.fail("Badge nodes must not parse HTML"); }
}

test("override badge renders state as SVG text and keeps normal labels", () => {
  const window = {};
  const document = { createElementNS: (_, name) => new SvgNode(name) };
  runInNewContext(source, { window, document });

  const svg = new SvgNode("svg");
  const symbol = new SvgNode("path");
  symbol.ownerSVGElement = svg;
  const render = (state) => window.bwsOverride.bind(symbol, { entity_id: "sensor.output_mode", state });

  for (const [state, expected] of [["manual", "MAN"], ["hand", "HAND"], ["off", "OFF"], ["<b>label</b> & more", "<B>LABEL</B> & MORE"]]) {
    render(state);
    assert.equal(svg.children.length, 1);
    const badge = svg.children[0];
    assert.deepEqual(badge.children.map((node) => node.tagName), ["rect", "text"]);
    assert.equal(badge.children[1].textContent, expected);
    assert.equal(badge.children[1].children.length, 0);
  }

  for (const state of ["auto", "unknown", "unavailable"]) {
    render("manual");
    render(state);
    assert.equal(svg.children.length, 0);
  }
});
