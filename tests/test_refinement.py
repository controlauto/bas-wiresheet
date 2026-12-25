"""0.19.1: names of copies, state of a sheet, compiler facts, jumps backwards. The programs are made up."""
import json

import pytest

pytest.importorskip("homeassistant")

import ha_harness as h
from custom_components.bas_wiresheet import program_build as pb
from custom_components.bas_wiresheet import project
from custom_components.bas_wiresheet import t3000_bacnet as tb
from custom_components.bas_wiresheet import t3000_import as imp
from custom_components.bas_wiresheet import t3000_toolchain as tc

SRC = "\r\n".join(["10 REM FAN", "20 ERR = IN1 - VAR1", "30 IF VAR2 = 0 THEN GOTO 60", "40 OUT1 = ERR * 2", "50 GOTO 70", "60 OUT1 = 0", "70 REM TIMER", "80 IF TIME-ON( VAR2 ) >= 30 THEN VAR3 = 1 ELSE VAR3 = 0", "90 END"]) + "\r\n"


def guard(kind, index):
    return True, ""


def test_copy_names_are_unique_and_never_stack():
    taken = {"fan"}
    names = []
    for source in ("Fan", "Fan", "Fan (editable)", "Fan · Working Copy 01"):
        n = project.copy_name(source, taken)
        names.append(n)
        taken.add(n.lower())
    assert names == ["Fan · Working Copy 01", "Fan · Working Copy 02", "Fan · Working Copy 03", "Fan · Working Copy 04"]
    assert project.copy_name("Fan", taken, "Controller Original") == "Fan · Controller Original 01"


def test_two_copies_of_one_sheet_have_different_names(tmp_path):
    code = tc.compile_source(SRC)

    async def go(lab):
        async def ask(command, **kw):
            return (await lab.call(command, **kw)).result
        c = lab.controller
        c.code[2][: len(code)] = code
        c.points[2][:] = tb.status_with(bytes(c.points[2]), on=True, size=tb.run_size(len(code)))
        first = await ask("t3_program_to_sheet", instance=h.INSTANCE, slot=3)
        again = await ask("t3_program_to_sheet", instance=h.INSTANCE, slot=3)
        a = await ask("t3_make_editable", sheet_id=first["sheet_id"])
        b = await ask("t3_make_editable", sheet_id=first["sheet_id"])
        rows = {s["id"]: s for s in (await ask("list"))["sheets"]}
        names = [rows[x]["name"] for x in (first["sheet_id"], again["sheet_id"], a["sheet_id"], b["sheet_id"])]
        assert len(set(names)) == 4, names
        assert names[2].endswith("Working Copy 01") and names[3].endswith("Working Copy 02")
        index = {s["id"]: s for s in (await ask("project_get"))["sheets"]}
        doc, copy = index[first["sheet_id"]], index[a["sheet_id"]]
        assert doc["origin"]["sha256"] == copy["origin"]["sha256"] and doc["origin"]["bytes"] == len(code)
        assert copy["compiled"]["logic"] == copy["origin"]["logic"] and copy["compiled"]["equivalence"] == "proven"
        # an edit makes the record of the last compilation void until the sheet is compiled again
        draft = (await ask("get", sheet_id=a["sheet_id"]))["draft"]
        const = next(x for x in draft["blocks"] if x["type"] == "constant" and x["params"]["value"] == 2)
        const["params"]["value"] = 4
        await ask("save_draft", sheet=draft)
        index = {s["id"]: s for s in (await ask("project_get"))["sheets"]}
        assert index[a["sheet_id"]]["compiled"] is None and index[b["sheet_id"]]["compiled"]
    h.run(tmp_path, go)


def test_moving_blocks_keeps_the_content_hash():
    code = tc.compile_source(SRC)
    sheet = imp.code_to_sheet(code, tc.decompile(code), sheet_id="d", name="D", instance=1, slot=3)["sheet"]
    was = project.content_hash(sheet)
    moved = json.loads(json.dumps(sheet))
    for b in moved["blocks"]:
        b["position"] = {"x": 5, "y": 6}
        b["note"] = "text"
    assert project.content_hash(moved) == was
    moved["wires"].pop()
    assert project.content_hash(moved) != was


def test_facts_of_a_compiled_copy():
    code = tc.compile_source(SRC)
    sheet = imp.code_to_sheet(code, tc.decompile(code), sheet_id="d", name="D", instance=1, slot=3)["sheet"]
    copy, blockers = imp.make_editable(sheet, new_id="e", name="E", work_vars=["VAR110-128"])
    assert not blockers
    out = pb.compile_sheet(copy, guard, [])
    f = out["facts"]
    assert out["identical"] and f["bytes_changed"] == 0 and f["first_change"] is None
    assert (f["locals"], f["temporaries"], f["timers"], f["gotos"], f["comments"], f["lines"]) == (1, 0, 1, 2, 2, 9)
    assert out["size"]["generated"] == out["size"]["original"] == len(code)


@pytest.mark.parametrize("line,text", [("IF VAR3 < 5 THEN GOTO 20", "returns to line 20"), ("GOTO 20", "returns to line 20")])
def test_a_jump_backwards_is_kept_explained_and_never_compiled(line, text):
    src = "\r\n".join(["10 VAR3 = 0", "20 VAR3 = VAR3 + 1", f"30 {line}", "40 OUT1 = VAR3", "50 END"]) + "\r\n"
    code = tc.compile_source(src)
    res = imp.code_to_sheet(code, tc.decompile(code), sheet_id="d", name="D", instance=1, slot=3)
    lost = res["report"]["unmapped"]
    assert [x["line"] for x in lost] == [30] and text in lost[0]["reason"] and "once per scan" in lost[0]["reason"]
    assert any("jumps back to line 20" in n for n in res["report"]["notes"])
    assert res["sheet"]["t3000"]["origin"]["code_hex"] == code[: res["sheet"]["t3000"]["origin"]["bytes"]].hex(), "the original is kept exactly"
    copy, blockers = imp.make_editable(res["sheet"], new_id="e", name="E", work_vars=["VAR110-128"])
    assert copy is None and blockers
