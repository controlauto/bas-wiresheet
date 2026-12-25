"""The project tree and its index: display data only, no controller contact, nothing that reaches a compiler."""
import copy

import pytest

import ha_harness as h
from custom_components.bas_wiresheet import project
from custom_components.bas_wiresheet import t3000_toolchain as tc


def org(**k):
    return {**project.empty(), **k}


def test_only_valid_references_are_stored():
    good = project.clean(org(equipment=[{"id": "ahu", "name": " Air  handler ", "instance": 5, "members": ["program:5:1", "program:5:1", "sheet:abc"], "shared": False, "junk": 1}]))
    assert good["equipment"] == [{"id": "ahu", "name": "Air handler", "members": ["program:5:1", "sheet:abc"], "instance": 5, "shared": False, "commissioning": ""}]
    for bad in ("program:5:17", "program:5:0", "../x", "sheet:a b", 5):
        with pytest.raises(ValueError):
            project.clean(org(equipment=[{"id": "a", "name": "a", "members": [bad]}]))
    with pytest.raises(ValueError):
        project.clean(org(equipment=[{"id": "a", "members": []}], folders=[{"id": "a", "items": []}]))


def test_signals_name_readers_writers_and_lines():
    code = tc.compile_source("10 REM SUPPLY AIR\r\n20 FLAG = VAR1 + 1\r\n30 IF IN1 > VAR2 THEN OUT1 = 1 ELSE OUT1 = 0\r\n40 IF TIME-ON( VAR3 ) >= 5 THEN VAR3 = FLAG\r\n50 END\r\n")
    s = project.signals(code)
    assert s["reads"] == {"IN1": [30], "VAR1": [20], "VAR2": [30], "VAR3": [40]} and s["writes"] == {"OUT1": [30], "VAR3": [40]}
    assert s["locals"] == ["FLAG"] and s["comments"] == [[10, "SUPPLY AIR"]] and not s["unread"]


def test_the_tree_never_touches_sheets_or_the_controller(tmp_path):
    async def scenario(lab):
        sheet = h.t3_sheet()
        (await lab.call("save_draft", sheet=sheet, create=True)).result
        before, writes = copy.deepcopy(lab.repo.get("prog-a")), len(lab.controller.writes)
        compiled = (await lab.call("t3_compile", sheet=sheet)).result["code_hex"] if "code_hex" in (await lab.call("t3_compile", sheet=sheet)).result else (await lab.call("t3_compile", sheet=sheet)).result["sha256"]
        n = lab.controller.requests
        got = (await lab.call("project_get")).result
        assert lab.controller.requests == n
        row = next(s for s in got["sheets"] if s["id"] == "prog-a")
        assert row["reads"] == {"IN1": ["in"]} and row["writes"] == {"VAR20": ["out"]} and row["kind"] == "program"
        new = org(equipment=[{"id": "e1", "name": "Unit", "instance": h.INSTANCE, "members": [f"program:{h.INSTANCE}:3", "sheet:prog-a"]}])
        saved = (await lab.call("project_save", organization=new, expected_version=0)).result["organization"]
        assert saved["version"] == 1
        assert (await lab.call("project_save", organization=new, expected_version=0)).code == "project_conflict"
        assert not (await lab.call("project_save", user=h.OPERATOR, organization=new, expected_version=1)).ok
        assert (await lab.call("project_save", organization={"equipment": [{"id": "x", "members": ["program:1:99"]}]}, expected_version=1)).code == "invalid"
        assert lab.repo.get("prog-a") == before and len(lab.controller.writes) == writes
        after = (await lab.call("t3_compile", sheet=sheet)).result
        assert compiled in (after.get("code_hex"), after["sha256"])

    h.run(tmp_path, scenario)
