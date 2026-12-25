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


def test_function_blocks_are_checked_before_they_are_kept():
    fn = {"id": "fn1", "name": " Fan  proof ", "blocks": [{"id": "a", "type": "and", "params": {}, "position": {"x": 0, "y": 0}}], "wires": []}
    kept = project.clean(org(library=[fn]))["library"]
    assert kept[0]["name"] == "Fan proof" and kept[0]["blocks"][0]["type"] == "and"
    for bad in ({**fn, "id": "../x"}, {**fn, "blocks": "x"}):
        with pytest.raises(ValueError):
            project.clean(org(library=[bad]))


def test_sections_and_notes_change_no_code(tmp_path):
    async def scenario(lab):
        plain = h.t3_sheet()
        marked = copy.deepcopy(plain)
        for i, b in enumerate(marked["blocks"]):
            b.update(group=f"Section {i}", note="Checked on site", position={"x": 1000 - 50 * i, "y": 77 * i})
        a, b = [(await lab.call("t3_compile", sheet=s)).result for s in (plain, marked)]
        assert a["sha256"] == b["sha256"] and a["code_size"] == b["code_size"] if "code_size" in a else a["sha256"] == b["sha256"]

    h.run(tmp_path, scenario)


def test_stored_versions_and_alarms_need_no_controller_request(tmp_path):
    async def scenario(lab):
        n = lab.controller.requests
        lab.data["alarm_watch"].latest[h.INSTANCE] = {"at": 1.0, "error": None, "alarms": [{"active": True}, {"active": False}]}
        assert (await lab.call("project_get")).result["alarms"][str(h.INSTANCE)]["active"] == 1
        lab.data["alarm_watch"].latest[h.INSTANCE] = {"at": 1.0, "error": "timeout", "alarms": None}
        assert (await lab.call("project_get")).result["alarms"][str(h.INSTANCE)]["active"] is None
        code = tc.compile_source("10 VAR1 = 5").hex() if isinstance(tc.compile_source("10 VAR1 = 5"), bytes) else None
        lab.data["watch"].data["devices"][str(h.INSTANCE)] = {"2": {"versions": [{"at": "2026-01-01", "used": 20, "code_hex": code}, {"at": "2026-01-02", "used": 0}]}}
        got = (await lab.call("program_versions", instance=h.INSTANCE, slot=2)).result["versions"]
        assert [v["at"] for v in got] == ["2026-01-02", "2026-01-01"] and got[0]["listing"] == "" and (code is None or "VAR1 = 5" in got[1]["listing"])
        assert lab.controller.requests == n

    h.run(tmp_path, scenario)
