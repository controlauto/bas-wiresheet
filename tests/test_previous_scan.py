"""Last Scan Value: loops are allowed only through it, and the simulator and the compiled program agree on every scan."""
import importlib
import json
import random
import subprocess

import pytest

from test_hvac_package import ALLOW, COMP, run_both, t


def block(bid, typ, **params):
    return {"id": bid, "type": typ, "position": {"x": 0, "y": 0}, "params": params}


def make(blocks, wires, **extra):
    return {"schema": "bas-wiresheet/1", "id": "loop", "name": "loop", "mode": "t3000", "description": "", "equipment": [],
            "t3000": {"device_instance": 999001, "program_slot": 1, "work_vars": ["VAR60-100"], **extra}, "blocks": blocks,
            "wires": [{"id": f"w{i}", "from": dict(zip(("block", "port"), a.split("."))), "to": dict(zip(("block", "port"), b.split(".")))}
                      for i, (a, b) in enumerate(wires)]}


def rd(n, vt="number"):
    return block(f"r{n}", "t3_read", point=f"VAR{n}", value_type=vt, unit="")


def wr(n, vt="number"):
    return block(f"o{n}", "t3_write", point=f"VAR{n}", value_type=vt)


def k(n, v):
    return block(n, "constant", value_type="number", value=v)


def same(sheet, phases, points, tmp_path):
    js, vm = run_both(sheet, phases, points, tmp_path)
    for n, (a, b) in enumerate(zip(js, vm)):
        for p in points:
            assert a[p] == pytest.approx(b[p], abs=0.01), (n + 1, p, js, vm)
    return js


def test_loop_needs_the_block():
    bad = make([block("a", "add"), k("one", 1), wr(1)], [("a.out", "a.a"), ("one.value", "a.b"), ("a.out", "o1.in")])
    assert any("Last Scan Value" in i["message"] and i["severity"] == "error" for i in t.validation.validate_sheet(bad))
    good = make([block("a", "add"), k("one", 1), wr(1), block("p", "previous_scan", value_type="number")],
                [("a.out", "p.in"), ("p.out", "a.a"), ("one.value", "a.b"), ("a.out", "o1.in")])
    assert not [i for i in t.validation.validate_sheet(good) if i["severity"] == "error"]


def test_scan_counter(tmp_path):
    s = make([block("a", "add"), k("one", 1), wr(1), block("p", "previous_scan", value_type="number")],
             [("a.out", "p.in"), ("p.out", "a.a"), ("one.value", "a.b"), ("a.out", "o1.in")])
    assert [r["VAR1"] for r in same(s, [(1, {}), (1, {}), (3, {})], ["VAR1"], tmp_path)] == [1, 2, 5]


def test_seal_in(tmp_path):
    s = make([rd(101, "boolean"), rd(102, "boolean"), block("or", "or"), block("and", "and"), wr(1, "boolean"), block("p", "previous_scan", value_type="boolean")],
             [("r101.value", "or.a"), ("p.out", "or.b"), ("or.out", "and.a"), ("r102.value", "and.b"), ("and.out", "p.in"), ("and.out", "o1.in")])
    rows = same(s, [(1, {"VAR101": 0, "VAR102": 1}), (1, {"VAR101": 1}), (2, {"VAR101": 0}), (1, {"VAR102": 0}), (2, {"VAR102": 1})], ["VAR1"], tmp_path)
    assert [r["VAR1"] for r in rows] == [0, 1, 1, 0, 0]


def test_change_since_last_scan_and_chain(tmp_path):
    p1, p2 = block("p1", "previous_scan", value_type="number"), block("p2", "previous_scan", value_type="number")
    s = make([rd(101), block("d", "subtract"), wr(1), wr(2), p1, p2], [("r101.value", "d.a"), ("p1.out", "d.b"), ("r101.value", "p1.in"),
                                                                    ("p1.out", "p2.in"), ("d.out", "o1.in"), ("p2.out", "o2.in")])
    rows = same(s, [(1, {"VAR101": 5}), (1, {"VAR101": 7}), (1, {"VAR101": 4}), (1, {})], ["VAR1", "VAR2"], tmp_path)
    assert [(r["VAR1"], r["VAR2"]) for r in rows] == [(5, 0), (2, 0), (-3, 5), (0, 7)]


def test_two_values_that_swap(tmp_path):
    """x = last y + 1, y = last x * 2: neither may see the other's new value."""
    s = make([k("one", 1), k("two", 2), block("a", "add"), block("m", "multiply"), block("px", "previous_scan", value_type="number"),
              block("py", "previous_scan", value_type="number"), wr(1), wr(2)],
             [("py.out", "a.a"), ("one.value", "a.b"), ("px.out", "m.a"), ("two.value", "m.b"), ("a.out", "px.in"), ("m.out", "py.in"), ("a.out", "o1.in"), ("m.out", "o2.in")])
    rows = same(s, [(1, {})] * 5, ["VAR1", "VAR2"], tmp_path)
    assert [(r["VAR1"], r["VAR2"]) for r in rows] == [(1, 0), (1, 2), (3, 2), (3, 6), (7, 6)]


def test_unused_block_takes_no_code(tmp_path):
    base = [rd(101), wr(1)], [("r101.value", "o1.in")]
    s = make(base[0] + [block("p", "previous_scan", value_type="number")], base[1] + [("r101.value", "p.in")])
    assert t.basic.generate(s, ALLOW)["source"] == t.basic.generate(make(*base), ALLOW)["source"]


@pytest.mark.parametrize("seed", range(40))
def test_random_loops_agree(seed, tmp_path):
    rng = random.Random(seed)
    nums, bools = ["r101.value", "r102.value", "k1.value"], ["r103.value"]
    blocks, wires = [rd(101), rd(102), rd(103, "boolean"), k("k1", rng.choice([1, 2, 3]))], []
    prev = [(f"p{i}", rng.choice(["number", "number", "boolean"])) for i in range(rng.randint(1, 4))]
    for n, vt in prev:
        blocks.append(block(n, "previous_scan", value_type=vt))
        (nums if vt == "number" else bools).append(f"{n}.out")
    for i in range(rng.randint(3, 8)):
        typ = rng.choice(["add", "subtract", "minimum", "maximum", "select", "compare", "and", "or", "not", "xor"])
        blocks.append(block(f"b{i}", typ, **({"op": rng.choice([">", "<", ">=", "<="])} if typ == "compare" else {})))
        pool = bools if typ in ("and", "or", "not", "xor") else nums
        for port in (["in"] if typ == "not" else ["a", "b"]):
            wires.append((rng.choice(pool), f"b{i}.{port}"))
        if typ == "select":
            wires.append((rng.choice(bools), f"b{i}.s"))
        out = f"b{i}.out"
        if typ in ("add", "subtract"):  # keeps loops from growing past the simulated number range
            blocks.append(block(f"l{i}", "limit", low=-500, high=500))
            wires.append((out, f"l{i}.in"))
            out = f"l{i}.out"
        (bools if typ in ("compare", "and", "or", "not", "xor") else nums).append(out)
    for n, vt in prev:
        wires.append((rng.choice((nums if vt == "number" else bools)[-4:]), f"{n}.in"))
    outs = [(rng.choice(nums[-4:]), "number"), (rng.choice(bools[-3:]), "boolean"), (rng.choice(nums), "number")]
    for i, (src, vt) in enumerate(outs):
        blocks.append(wr(i + 1, vt))
        wires.append((src, f"o{i + 1}.in"))
    s = make(blocks, wires)
    phases = [(1, {"VAR101": rng.randint(-9, 9), "VAR102": rng.randint(-9, 9), "VAR103": rng.randint(0, 1)}) for _ in range(12)]
    same(s, phases, ["VAR1", "VAR2", "VAR3"], tmp_path)


JS_LOOP = ("const RT=require(process.argv[1]);const d=JSON.parse(require('fs').readFileSync(0,'utf8'));const rt=RT.createRuntime(d.sheet);"
           "const w={};d.sheet.blocks.forEach(b=>{if(b.type==='t3_read')rt.setPoint(b.params.point,0);if(b.type==='t3_write')w[b.params.point]=b.id});"
           "let now=0;const out=[];for(const ph of d.phases){Object.entries(ph).forEach(([k,v])=>rt.setPoint(k,v));now+=1000;const r=rt.tick(now),row={};"
           "for(const p in w){const x=r.displays[w[p]].value;row[p]=x.q==='good'?Number(x.v):null;if(row[p]!==null)rt.setPoint(p,row[p]);}out.push(row);}"
           "console.log(JSON.stringify(out));")


def js_with_writes(sheet, phases):
    """The simulator as on a controller: what the program writes to a point is what it reads there on the next scan."""
    r = subprocess.run(["node", "-e", JS_LOOP, str(COMP / "runtime" / "runtime.js")], input=json.dumps({"sheet": sheet, "phases": phases}),
                       capture_output=True, text=True, check=True)
    return json.loads(r.stdout)


SOURCES = ["10 IF VAR101 > 3 THEN VAR10 = VAR10 + 1\n20 IF VAR10 > 5 THEN VAR10 = 0\n30 IF VAR102 > 0 THEN VAR11 = VAR10 ELSE VAR11 = VAR101\n",
           "10 IF VAR103 > 0 THEN VAR10 = VAR101 , VAR11 = VAR10 + VAR102\n20 IF VAR11 > VAR10 THEN VAR12 = 1 ELSE VAR12 = 0\n30 VAR10 = VAR10 + VAR12\n",
           "10 VAR12 = VAR11\n20 VAR11 = VAR101\n30 IF VAR12 <> VAR11 THEN VAR10 = VAR10 + 1\n"]


@pytest.mark.parametrize("seed", range(60))
def test_editable_copy_of_a_program(seed, tmp_path):
    """Editable copies assign points in place, in program order; the block remembers what the sheet shows."""
    imp = importlib.import_module("bwshvac.t3000_import")
    rng = random.Random(seed)
    code = t.tc.build(SOURCES[seed % len(SOURCES)].replace("\n", "\r\n"))["code"]
    sheet = imp.code_to_sheet(code, t.tc.decompile(code), sheet_id="p", name="p", instance=999001, slot=1)["sheet"]
    copy, blockers = imp.make_editable(sheet, new_id="e", name="e", work_vars=["VAR60-100"])
    assert copy, blockers
    outs = [f"{b['id']}.out" for b in copy["blocks"] if b["type"] in ("select", "add")] + [f"{b['id']}.value" for b in copy["blocks"] if b["type"] == "t3_read"]
    flags = [f"{b['id']}.out" for b in copy["blocks"] if b["type"] == "compare"]
    extra = [block("p1", "previous_scan", value_type="number"), block("p2", "previous_scan", value_type="boolean"), wr(1), wr(2, "boolean"), block("sum", "add")]
    wires = [(rng.choice(outs), "p1.in"), (rng.choice(flags), "p2.in"), ("p1.out", "sum.a"), (rng.choice(outs), "sum.b"), ("sum.out", "o1.in"), ("p2.out", "o2.in")]
    copy["blocks"] += extra
    copy["wires"] += [{"id": f"x{i}", "from": dict(zip(("block", "port"), a.split("."))), "to": dict(zip(("block", "port"), b.split(".")))} for i, (a, b) in enumerate(wires)]
    phases = [(1, {"VAR101": rng.randint(0, 8), "VAR102": rng.randint(-1, 2), "VAR103": rng.randint(0, 1)}) for _ in range(12)]
    js = js_with_writes(copy, [v for _, v in phases])
    _, vm = run_both(copy, phases, ["VAR1", "VAR2"], tmp_path)
    for n, (a, b) in enumerate(zip(js, vm)):
        assert (a["VAR1"], a["VAR2"]) == (pytest.approx(b["VAR1"]), b["VAR2"]), (n + 1, wires, js, vm, t.basic.generate(copy, ALLOW)["source"])


def test_edited_copy_keeps_the_assignment_and_the_old_value():
    """A later block still uses the value a point had before the program assigned it: the value is put aside and the
    point is still assigned (up to 0.14.0 the assignment itself was redirected to the work variable)."""
    imp = importlib.import_module("bwshvac.t3000_import")
    code = t.tc.build("10 IF VAR11 > 3 THEN VAR10 = 1 ELSE VAR10 = 0\r\n20 VAR11 = VAR101\r\n30 VAR1 = VAR11 + 1\r\n")["code"]
    sheet = imp.code_to_sheet(code, t.tc.decompile(code), sheet_id="p", name="p", instance=999001, slot=1)["sheet"]
    copy, _ = imp.make_editable(sheet, new_id="e", name="e", work_vars=["VAR60-100"])
    read = next(b["id"] for b in copy["blocks"] if b["type"] == "t3_read" and b["params"]["point"] == "VAR11")
    copy["blocks"] += [block("abs", "absolute"), wr(20)]
    copy["wires"] += [{"id": "x1", "from": {"block": read, "port": "value"}, "to": {"block": "abs", "port": "in"}},
                      {"id": "x2", "from": {"block": "abs", "port": "out"}, "to": {"block": "o20", "port": "in"}}]
    src = t.basic.generate(copy, ALLOW)["source"]
    assert "VAR11 = VAR101" in src and "WK1 = VAR11" in src and "ABS( WK1 )" in src, src
