"""Programs compiled in the structure of their original: size, meaning, edits, brackets and compatibility.
The program below is made up; it has the shape that failed before 0.19 (many jumps, locals and timers in one slot)."""
import copy
import random
import re

import pytest

pytest.importorskip("homeassistant")

from custom_components.bas_wiresheet import program_build as pb
from custom_components.bas_wiresheet import t3000_anchor as anchor
from custom_components.bas_wiresheet import t3000_basic as basic
from custom_components.bas_wiresheet import t3000_import as imp
from custom_components.bas_wiresheet import t3000_toolchain as tc

FREE = ["VAR110-128"]


def ok(kind, index):
    return True, ""


def big_program(stages=8, rems=True):
    """A staged sequence: each stage may skip over the rest, so every later line depends on every jump before it."""
    out = []
    for i in range(stages):
        if rems:
            out.append(f"REM STAGE {i + 1} LIMITS AND TIMER")
        out += [f"DB{i} = VAR{40 + i} - 2", f"IF VAR{20 + i} = 0 THEN GOTO @{i}", f"IF IN{i + 1} > VAR{40 + i} THEN VAR{60 + i} = 1", f"IF IN{i + 1} < DB{i} THEN VAR{60 + i} = 0",
                f"IF TIME-ON( VAR{60 + i} ) >= 30 THEN OUT{i + 1} = VAR{80 + i} ELSE OUT{i + 1} = 0", f"IF VAR{60 + i} = 1 AND VAR19 = 0 THEN VAR39 = {i + 1}", f"LABEL{i}"]
    lines, labels = [], {}
    for x in out:
        if x.startswith("LABEL"):
            labels[x[5:]] = len(lines)
        else:
            lines.append(x)
    lines.append("END")
    return "\r\n".join(f"{(n + 1) * 10} " + re.sub(r"@(\d+)", lambda m: str((labels[m.group(1)] + 1) * 10), x) for n, x in enumerate(lines)) + "\r\n"


def copy_of(source, faceplates=False):
    code = tc.compile_source(source)
    res = imp.code_to_sheet(code, tc.decompile(code), sheet_id="doc", name="Doc", instance=1, slot=4, faceplates=faceplates)
    assert res["report"]["complete"], res["report"]["unmapped"]
    sheet, blockers = imp.make_editable(res["sheet"], new_id="edit", name="Edit", work_vars=FREE)
    assert not blockers
    return code, sheet


def run(code, points, watch, seed, tmp_path, scans=60):
    rnd, script = random.Random(seed), []
    split = lambda p: re.match(r"([A-Z]+)(\d+)", p).groups()  # noqa: E731
    for i in range(scans):
        script += [f"set {' '.join(split(p))} {rnd.choice([0, 0, 1, 1, rnd.randint(-5, 90)])}" for p in points if i == 0 or rnd.random() < 0.2]
        script.append(f"scan {rnd.choice([1, 1, 2, 9])} 1000")
        script += [f"get {' '.join(split(p))}" for p in watch]
    return tc.simulate(code, "\n".join(script) + "\n", str(tmp_path))


def same_behaviour(a, b, tmp_path, seeds=4):
    points = sorted(set(re.findall(r"\b(?:IN|OUT|VAR)\d+\b", tc.decompile(a))))
    watch = sorted(set(re.findall(r"\b((?:OUT|VAR)\d+) = ", tc.decompile(a))))
    return all(run(a, points, watch, s, tmp_path) == run(b, points, watch, s, tmp_path) for s in range(seeds))


def constant(sheet, value):
    return next(b for b in sheet["blocks"] if b["type"] == "constant" and b["params"]["value"] == value)


@pytest.mark.parametrize("faceplates", [False, True])
def test_a_large_program_with_jumps_compiles_to_its_own_bytes(faceplates):
    code, sheet = copy_of(big_program(), faceplates)
    assert len(code) > 1500
    plain = copy.deepcopy(sheet)
    plain["t3000"].pop("origin")
    with pytest.raises(tc.ToolchainError, match="2000 bytes"):
        tc.build(basic.generate(plain, ok)["source"])  # what every version before did
    out = pb.compile_sheet(sheet, ok, [])
    assert out["method"] == "original_structure" and out["identical"] and out["equivalence"]["status"] == "proven"
    assert bytes.fromhex(out["code_hex"]) == code and out["logic"] == imp.logic_digest(code)
    assert out["size"] == {"limit": 2000, "original": len(code), "generated": len(code), "estimated": None}
    # a copy made before the origin was stored uses the copy Program Watch has
    late = pb.compile_sheet(plain, ok, [code])
    assert late["method"] == "original_structure" and bytes.fromhex(late["code_hex"]) == code


def test_an_unrelated_origin_is_never_used():
    _, sheet = copy_of(big_program())
    sheet["t3000"].pop("origin")
    out = pb.compile_sheet(sheet, ok, [tc.compile_source("10 VAR1 = IN1\r\n20 END\r\n")])
    assert out.get("method") != "original_structure"


def test_an_edit_changes_only_its_line_and_the_meaning_follows(tmp_path):
    code, sheet = copy_of(big_program())
    constant(sheet, 2)["params"]["value"] = 60
    out = pb.compile_sheet(sheet, ok, [])
    assert out["method"] == "original_structure" and out["equivalence"]["status"] == "proven" and not out["identical"]
    before, after = tc.decompile(code).splitlines(), out["listing"].splitlines()
    different = [i for i, (x, y) in enumerate(zip(before, after)) if x != y]
    assert len(before) == len(after) and out["changed_lines"] == [(i + 1) * 10 for i in different]
    assert all(before[i].endswith("- 2") and after[i].endswith("- 60") for i in different)
    wanted = tc.compile_source("\r\n".join(re.sub(r"- 2$", "- 60", x) if i in different else x for i, x in enumerate(before)) + "\r\n")
    assert same_behaviour(wanted, bytes.fromhex(out["code_hex"]), tmp_path)
    assert not same_behaviour(code, bytes.fromhex(out["code_hex"]), tmp_path)


def test_a_new_write_is_added_after_the_program_and_marked_as_not_proven():
    code, sheet = copy_of(big_program(6))
    pos = {"x": 0, "y": 0}
    sheet["blocks"] += [{"id": "nr", "type": "t3_read", "label": "r", "params": {"point": "VAR9", "value_type": "number"}, "position": pos},
                        {"id": "nw", "type": "t3_write", "label": "w", "params": {"point": "VAR99", "value_type": "number"}, "position": pos}]
    sheet["wires"].append({"id": "nwire", "from": {"block": "nr", "port": "value"}, "to": {"block": "nw", "port": "in"}})
    out = pb.compile_sheet(sheet, ok, [])
    assert out["method"] == "original_structure" and out["equivalence"] == {**out["equivalence"], "status": "partly_proven", "points": ["VAR99"]}
    assert out["listing"].splitlines()[: len(tc.decompile(code).splitlines()) - 1] == tc.decompile(code).splitlines()[:-1]


def test_brackets_missing_in_the_listing_are_kept(tmp_path):
    code, sheet = copy_of("10 IF ( VAR2 > 0 OR VAR3 > 0 ) AND VAR1 > 0 THEN OUT1 = 1 ELSE OUT1 = 0\r\n20 VAR5 = ( - VAR6 ) - VAR7\r\n30 END\r\n")
    assert tc.compile_source(tc.decompile(code)) != code  # T3000's own listing changes this program
    out = pb.compile_sheet(sheet, ok, [])
    assert bytes.fromhex(out["code_hex"]) == code and out["bracketed_lines"] == [10, 20] and any(i["code"] == "t3_brackets" for i in out["issues"])
    assert same_behaviour(code, bytes.fromhex(out["code_hex"]), tmp_path)


def test_protected_points_stay_protected_in_the_original_structure():
    _, sheet = copy_of(big_program(4))
    out = pb.compile_sheet(sheet, lambda kind, index: (False, "Commissioning lock") if (kind, index) == ("OUT", 2) else (True, ""), [])
    assert any(i["severity"] == "error" and "OUT2" in i["message"] for i in out["issues"]) and "code_hex" not in out


def test_a_program_that_cannot_fit_reports_its_size_and_is_not_split():
    code, sheet = copy_of(big_program(9))
    pos = {"x": 0, "y": 0}
    for n in range(40):
        sheet["blocks"] += [{"id": f"r{n}", "type": "t3_read", "label": "r", "params": {"point": f"IN{n % 30 + 1}", "value_type": "number"}, "position": pos},
                            {"id": f"a{n}", "type": "absolute", "label": "a", "params": {}, "position": pos},
                            {"id": f"w{n}", "type": "t3_write", "label": "w", "params": {"point": f"VAR{n + 130 if n + 130 < 128 else n % 19 + 90 if n < 19 else n % 19 + 1}", "value_type": "number"}, "position": pos}]
        sheet["wires"] += [{"id": f"x{n}", "from": {"block": f"r{n}", "port": "value"}, "to": {"block": f"a{n}", "port": "in"}},
                           {"id": f"y{n}", "from": {"block": f"a{n}", "port": "out"}, "to": {"block": f"w{n}", "port": "in"}}]
    out = pb.compile_sheet(sheet, ok, [])
    assert "code_hex" not in out and any(i["severity"] == "error" for i in out["issues"])
    assert out["size"]["generated"] is None and out["size"]["original"] == len(code)


def test_random_programs_keep_their_meaning(tmp_path):
    """Original against the compiled copy in T3000's interpreter: random jumps, ELSE, locals, timers and brackets."""
    rnd = random.Random(19)
    kept = 0
    for _ in range(40):
        cond = lambda: rnd.choice([f"VAR{rnd.randint(1, 9)} > {rnd.randint(0, 50)}", f"IN{rnd.randint(1, 5)} <= VAR{rnd.randint(1, 9)}", f"TIME-ON( VAR{rnd.randint(20, 29)} ) >= {rnd.choice([3, 10])}",  # noqa: E731
                                   f"VAR{rnd.randint(1, 9)} = 0 OR VAR{rnd.randint(1, 9)} = 1", f"VAR{rnd.randint(1, 9)} > 0 AND ( IN1 > 20 OR IN2 > 30 )", f"( IN1 > 20 OR VAR{rnd.randint(1, 9)} > 30 ) AND IN2 > 10"])
        term = lambda: rnd.choice([f"VAR{rnd.randint(1, 9)}", f"IN{rnd.randint(1, 5)}", str(rnd.randint(0, 80)), f"IN1 - VAR{rnd.randint(1, 9)}", f"MAX( IN2 , VAR{rnd.randint(1, 9)} )", "LA"])  # noqa: E731
        n = rnd.randint(8, 22)
        lines = ["LA = IN3 + 1"]
        for i in range(1, n):
            t = rnd.choice(["LA", *(f"VAR{k}" for k in range(1, 10)), *(f"VAR{k}" for k in range(20, 30)), "OUT1", "OUT2"])
            kind = rnd.random()
            lines.append(f"IF {cond()} THEN GOTO {rnd.randint(i + 2, n + 1) * 10}" if kind < 0.25 else f"IF {cond()} THEN {t} = {term()}" if kind < 0.6 else
                         f"IF {cond()} THEN {t} = {term()} ELSE {t} = {term()}" if kind < 0.75 else f"{t} = {term()}" if kind < 0.93 else "REM NOTE ,  TWO  SPACES")
        source = "\r\n".join(f"{(i + 1) * 10} {x}" for i, x in enumerate([*lines, "END"])) + "\r\n"
        code, sheet = copy_of(source, rnd.random() < 0.5)
        out = pb.compile_sheet(sheet, ok, [])
        assert "code_hex" in out, (out["issues"], source)
        kept += out["method"] == "original_structure"
        assert same_behaviour(code, bytes.fromhex(out["code_hex"]), tmp_path, 2), source
    assert kept == 40


def test_the_origin_survives_an_export_and_a_tampered_one_is_ignored():
    code, sheet = copy_of(big_program(4))
    assert pb.embedded_origin(sheet) == code
    bad = copy.deepcopy(sheet)
    bad["t3000"]["origin"]["code_hex"] = "zz"
    assert pb.embedded_origin(bad) is None
    out = pb.compile_sheet(bad, ok, [])
    assert out["method"] == "blocks"
    wrong = copy.deepcopy(sheet)
    wrong["t3000"]["origin"]["code_hex"] = tc.compile_source("10 VAR1 = 5\r\n20 END\r\n").hex()
    assert pb.compile_sheet(wrong, ok, [])["method"] == "blocks"


def test_equal_values_only_by_exact_rules():
    v = anchor.Values()
    a, b, k = v.read("VAR1"), v.read("VAR2"), v.const(5)
    assert v.compare(">", a, k) == v.compare("<", k, a) and v.negate(v.compare(">", a, k)) == v.compare("<=", a, k)
    assert v.group("and", [v.compare(">", a, k), v.compare("<=", a, k)]) == v.const(0)
    assert v.make("subtract", a, b) != v.make("subtract", b, a)
