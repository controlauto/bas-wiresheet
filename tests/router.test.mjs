import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
// router.js is an ES module bundled by esbuild; the repository has no "type": "module", so load it from source
const src = readFileSync(new URL("../frontend/src/router.js", import.meta.url), "utf8");
const { routeAll, simplify, junctions, crossings, overlaps, planRoutes, elbowPoints } = await import("data:text/javascript," + encodeURIComponent(src));

const inside = (p, r, m = 2) => p[0] > r.x + m && p[0] < r.x + r.w - m && p[1] > r.y + m && p[1] < r.y + r.h - m;
function segCrosses(a, b, r) {
  // sample the orthogonal segment every 2 px
  const n = Math.max(1, Math.ceil(Math.hypot(b[0] - a[0], b[1] - a[1]) / 2));
  for (let k = 0; k <= n; k++) { const p = [a[0] + ((b[0] - a[0]) * k) / n, a[1] + ((b[1] - a[1]) * k) / n]; if (inside(p, r)) return true; }
  return false;
}

test("routes are orthogonal, start and end at the handles and avoid other blocks", () => {
  const rects = [{ id: "a", x: 0, y: 0, w: 160, h: 80 }, { id: "b", x: 300, y: 0, w: 160, h: 200 }, { id: "c", x: 600, y: 60, w: 160, h: 80 }];
  const wires = [{ id: "w1", sx: 160, sy: 40, tx: 600, ty: 100, source: "a", target: "c" }, { id: "w2", sx: 160, sy: 60, tx: 300, ty: 150, source: "a", target: "b" }];
  const r = routeAll(rects, wires);
  for (const w of wires) {
    const p = r[w.id];
    assert.deepEqual(p[0], [w.sx, w.sy]); assert.deepEqual(p[p.length - 1], [w.tx, w.ty]);
    for (let i = 1; i < p.length; i++) assert.ok(p[i][0] === p[i - 1][0] || p[i][1] === p[i - 1][1], "orthogonal");
    assert.ok(p[1][0] > p[0][0], "leaves the output to the right");
    assert.ok(p[p.length - 2][0] < w.tx, "enters the input from the left");
  }
  // w1 must go around block b, which sits between a and c
  const p = r.w1;
  for (let i = 1; i < p.length; i++) assert.ok(!segCrosses(p[i - 1], p[i], rects[1]), "w1 crosses block b");
});

test("parallel wires get separate lanes", () => {
  const rects = [{ id: "a", x: 0, y: 0, w: 160, h: 120 }, { id: "b", x: 500, y: 200, w: 160, h: 120 }];
  const wires = [0, 1, 2].map((k) => ({ id: `w${k}`, sx: 160, sy: 30 + k * 30, tx: 500, ty: 230 + k * 30, source: "a", target: "b" }));
  const r = routeAll(rects, wires);
  const verticalX = wires.map((w) => simplify(r[w.id]).find((q, i, a) => i > 0 && a[i - 1][0] === q[0] && a[i - 1][1] !== q[1])[0]);
  assert.equal(new Set(verticalX).size, 3, `vertical runs overlap: ${verticalX}`);
});

test("backward wire loops around and elbow fallback is orthogonal", () => {
  const rects = [{ id: "a", x: 400, y: 0, w: 160, h: 80 }, { id: "b", x: 0, y: 0, w: 160, h: 80 }];
  const r = routeAll(rects, [{ id: "w", sx: 560, sy: 40, tx: 0, ty: 40, source: "a", target: "b" }]);
  const p = r.w;
  for (const rc of rects) for (let i = 2; i < p.length - 1; i++) assert.ok(!segCrosses(p[i - 1], p[i], rc), "crosses a block");
  const e = elbowPoints(0, 0, -100, 50);
  for (let i = 1; i < e.length; i++) assert.ok(e[i][0] === e[i - 1][0] || e[i][1] === e[i - 1][1]);
});

test("a dot where the wires of one output part ways, and only there", () => {
  const routes = { a: [[0, 0], [100, 0]], b: [[0, 0], [40, 0], [40, 50], [100, 50]], c: [[0, 20], [60, 20], [60, 90], [100, 90]], d: [[0, 0], [40, 0], [40, -50], [100, -50]] };
  const w = (id, source) => ({ id, source, sourceHandle: "out" });
  assert.deepEqual(junctions(routes, [w("a", "s"), w("b", "s"), w("c", "t"), w("d", "s")]), { a: [[40, 0]] }, "one dot, although three wires part there; another output has none");
  assert.deepEqual(junctions({ a: [[0, 0], [50, 0]], b: [[0, 0], [0, 40]] }, [w("a", "s"), w("b", "s")]), {}, "they part at the port itself");
  assert.deepEqual(junctions({}, [w("a", "s")]), {});
});

// A large imported program (hundreds of blocks and wires): plain A* with bend and lane costs ran out of search budget,
// and those wires fell back to straight elbows drawn across blocks and on top of other wires.
function bigSheet() {
  const rects = [], wires = [];
  let seed = 7; const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
  for (let c = 0; c < 14; c++) for (let r = 0; r < 12; r++) rects.push({ id: `b${c}_${r}`, x: c * 420, y: r * 220 + (c % 2) * 60, w: 200, h: 120 });
  let n = 0; const taken = new Set(); // one wire per input, as on a real sheet
  for (let c = 0; c < 13; c++) for (let r = 0; r < 12; r++) for (let k = 0; k < 2; k++) {
    const a = rects[c * 12 + r];
    for (let tries = 0; tries < 20; tries++) {
      const tc = Math.min(13, c + 1 + Math.floor(rnd() * 4)), tr = Math.floor(rnd() * 12), port = Math.floor(rnd() * 3), b = rects[tc * 12 + tr];
      if (taken.has(`${b.id}:${port}`)) continue;
      taken.add(`${b.id}:${port}`);
      wires.push({ id: `w${n++}`, sx: a.x + a.w, sy: a.y + 40 + 40 * k, tx: b.x, ty: b.y + 30 + 30 * port, source: `${a.id}:o${k}`, target: b.id });
      break;
    }
  }
  return { rects, wires };
}
const sameAsElbow = (p, w) => JSON.stringify(p) === JSON.stringify(elbowPoints(w.sx, w.sy, w.tx, w.ty, 16));
function overlapPx(r, wires) {
  const H = {}, V = {};
  wires.forEach((w, wi) => { const p = r[w.id]; for (let i = 1; i < p.length; i++) { const [a, b] = [p[i - 1], p[i]];
    if (a[1] === b[1] && a[0] !== b[0]) (H[a[1]] ||= []).push([Math.min(a[0], b[0]), Math.max(a[0], b[0]), wi]);
    else if (a[0] === b[0] && a[1] !== b[1]) (V[a[0]] ||= []).push([Math.min(a[1], b[1]), Math.max(a[1], b[1]), wi]); } });
  let tot = 0;
  for (const L of [...Object.values(H), ...Object.values(V)]) for (let i = 0; i < L.length; i++) for (let j = i + 1; j < L.length; j++) {
    if (wires[L[i][2]].source === wires[L[j][2]].source) continue;
    tot += Math.max(0, Math.min(L[i][1], L[j][1]) - Math.max(L[i][0], L[j][0]));
  }
  return tot;
}

test("large sheets: every wire is routed around blocks and wires barely overlap", () => {
  const { rects, wires } = bigSheet();
  const r = routeAll(rects, wires);
  const elbows = wires.filter((w) => sameAsElbow(r[w.id], w)).length;
  assert.equal(elbows, 0, `${elbows} of ${wires.length} wires fell back to elbows`);
  for (const w of wires) { const p = r[w.id]; for (const rc of rects) for (let i = 2; i < p.length - 1; i++) assert.ok(!segCrosses(p[i - 1], p[i], rc), `${w.id} crosses ${rc.id}`); }
  const ov = overlapPx(r, wires);
  assert.ok(ov < wires.length * 3, `overlap ${ov} px for ${wires.length} wires`);
});

// Eight outputs in reverse order of their inputs: drawn, every wire crosses all the others.
const fan = () => { const rects = [{ id: "a", x: 0, y: 0, w: 100, h: 200 }, { id: "b", x: 400, y: 0, w: 100, h: 200 }]; return { rects, wires: Array.from({ length: 8 }, (_, i) => ({ id: `w${i}`, source: "a", target: "b", sx: 100, sy: 20 + i * 20, tx: 400, ty: 160 - i * 20 })) }; };
test("wires that cross many others are shown by name, and those left can be followed", () => {
  const { rects, wires } = fan(), all = crossings(routeAll(rects, wires), wires), sum = (h) => Object.values(h).reduce((t, x) => t + x.size, 0);
  const { routes, named } = planRoutes(rects, wires), left = wires.filter((w) => !named.has(w.id)), hit = crossings(routes, left);
  assert.ok(named.size > 0 && left.length > 0); assert.ok(sum(hit) < sum(all) / 4); left.forEach((w) => assert.ok(hit[w.id].size <= 1, w.id));
  assert.deepEqual(Object.keys(routes).sort(), wires.map((w) => w.id).sort(), "a wire shown by name still has a route, for when it is pointed at");
});
test("wires that cross nothing are all drawn, and wires of one output do not count as crossing", () => {
  const { rects } = fan(), wires = Array.from({ length: 6 }, (_, i) => ({ id: `w${i}`, source: "a", target: "b", sx: 100, sy: 20 + i * 20, tx: 400, ty: 20 + i * 20 }));
  assert.equal(planRoutes(rects, wires).named.size, 0);
  const bus = wires.map((w) => ({ ...w, sy: 100 })); assert.equal(planRoutes(rects, bus).named.size, 0);
});
test("two outputs never share a lane while there is room", () => {
  const { rects, wires } = fan(), routes = routeAll(rects, wires), seen = new Map();
  wires.forEach((w) => { const p = routes[w.id]; for (let k = 1; k < p.length; k++) { const [a, b] = [p[k - 1], p[k]]; if (a[0] !== b[0]) continue; for (let y = Math.min(a[1], b[1]); y < Math.max(a[1], b[1]); y += 10) { const c = `${a[0]}|${y}`; assert.ok(!seen.has(c) || seen.get(c) === w.id, c); seen.set(c, w.id); } } });
});

test("blocks too close for the lanes: what would lie on another wire is shown by name", () => {
  const rects = [{ id: "a", x: 0, y: 0, w: 100, h: 400 }, { id: "b", x: 140, y: 0, w: 100, h: 400 }];
  const wires = Array.from({ length: 8 }, (_, i) => ({ id: `w${i}`, source: "a", target: "b", sx: 100, sy: 20 + i * 20, tx: 140, ty: 180 + i * 20 }));
  const p = planRoutes(rects, wires, { keep: new Set(wires.map((w) => w.id)) }), left = wires.filter((w) => !p.named.has(w.id));
  assert.ok(Object.values(overlaps(p.routes, left)).every((s) => !s.size));
});
