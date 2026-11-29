"""New from Template and compile / send: point mapping checks and the atomic save of a set of program sheets."""
import asyncio
import json
import subprocess

import pytest

import ha_harness as h

bws = h.bws
AHU = "hvac-ahu-vav-economizer"


def values(**over):
    tpl = h.templates()[AHU]
    v = {i["key"]: str(i["default"]) for i in tpl["template"]["inputs"]}
    v["instance"] = str(h.INSTANCE)
    v.update(over)
    return v


def js_issues(vals, template=AHU):
    code = """import {templateIssues} from "./frontend/src/templates.js";
    const [tpl, v] = JSON.parse(await new Response(process.stdin).text()); console.log(JSON.stringify(templateIssues(tpl, v)));"""
    r = subprocess.run(["node", "--input-type=module", "-e", code], input=json.dumps([h.templates()[template], vals]), cwd=h.ROOT,
                       capture_output=True, text=True, check=True)
    return json.loads(r.stdout)


CASES = [
    ({"fan_speed": "OUT2", "oa_damper": "OUT2"}, {"fan_speed", "oa_damper"}),
    ({"ahu_heartbeat": "OUT40"}, {"ahu_heartbeat"}),
    ({"ahu_heartbeat": "VAR999"}, {"ahu_heartbeat"}),
    ({"ahu_heartbeat": "VAR55"}, {"ahu_heartbeat"}),      # a work variable
    ({"ahu_fan_heartbeat": "VAR30"}, {"ahu_fan_heartbeat"}),
    ({"fan_start": "IN3"}, {"fan_start"}),
    ({"fan_status": "OUT9"}, {"fan_status"}),
    ({"sat": "IN65"}, {"sat"}),
    ({"static_sp": "OUT9"}, {"static_sp"}),
    ({"program_1": "3", "program_2": "03"}, {"program_1", "program_2"}),
    ({"program_1": "17"}, {"program_1"}),
    ({}, set()),
    ({"sat": "VAR40", "fan_status": "VAR41"}, set()),
]


@pytest.mark.parametrize("over,refused", CASES)
def test_dialog_and_server_apply_the_same_rules(over, refused):
    vals = values(**over)
    server, _ = bws.mapping.template_issues(h.templates()[AHU], vals)
    dialog = js_issues(vals)
    assert refused <= set(server) and refused <= set(dialog), (server, dialog)
    assert bool(server) == bool(refused) and set(server) == set(dialog), (server, dialog)


def test_analog_port_is_checked_when_the_model_says_and_reported_when_it_cannot():
    tpl = h.templates()[AHU]
    # T3-BB: OUT1-12 digital, OUT13-24 analog
    issues, pending = bws.mapping.template_issues(tpl, values(), "T3-BB")
    assert "fan_speed" in issues and "digital output" in issues["fan_speed"] and not pending
    good = values(fan_speed="OUT13", oa_damper="OUT14", heating_out="OUT15", cooling_out="OUT16")
    assert bws.mapping.template_issues(tpl, good, "T3-BB") == ({}, [])
    issues, pending = bws.mapping.template_issues(tpl, values(), None)
    assert not issues and any("model is unknown" in p for p in pending)


GOOD = {"fan_speed": "OUT13", "oa_damper": "OUT14", "heating_out": "OUT15", "cooling_out": "OUT16"}


async def create(lab, sheet_id="ahu", user=h.ADMIN, **over):
    return await lab.call("create_from_template", user=user, template_id=AHU, sheet_id=sheet_id, name="AHU", values=values(**{**GOOD, **over}))


def ids(lab):
    return sorted(s["id"] for s in lab.repo.all_sheets())


def test_a_set_is_created_whole_or_not_at_all(tmp_path, monkeypatch):
    async def scenario(lab):
        assert (await create(lab, fan_speed="OUT2", oa_damper="OUT2")).code == "invalid" and ids(lab) == []
        assert (await create(lab, user=h.OPERATOR)).code == "unauthorized" and ids(lab) == []

        # the second sheet's id is taken: nothing is created and the existing draft is untouched
        (await lab.call("save_draft", sheet=h.t3_sheet("ahu-temp"), create=True)).result
        before = json.dumps(lab.repo.get("ahu-temp"), sort_keys=True)
        r = await create(lab)
        assert r.code == "invalid" and "already exists" in r.message
        assert ids(lab) == ["ahu-temp"] and json.dumps(lab.repo.get("ahu-temp"), sort_keys=True) == before

        # storage fails
        real = lab.repo._save

        async def broken():
            raise OSError("disk full")

        monkeypatch.setattr(lab.repo, "_save", broken)
        r = await create(lab, sheet_id="unit2")
        assert r.code == "save_failed" and "Nothing was created" in r.message and ids(lab) == ["ahu-temp"]
        monkeypatch.setattr(lab.repo, "_save", real)

        # two requests with the same ids at the same time: one wins, completely
        a, b = await asyncio.gather(create(lab, sheet_id="unit3"), create(lab, sheet_id="unit3"))
        assert sorted([a.ok, b.ok]) == [False, True]
        assert ids(lab) == ["ahu-temp", "unit3-fan", "unit3-temp"]
        assert lab.repo.get("unit3-fan")["draft_version"] == 1

        # dry run saves nothing
        r = (await lab.call("create_from_template", template_id=AHU, sheet_id="x", name="x", values=values(**GOOD, ) | {"ahu_heartbeat": "OUT40"}, dry_run=True)).result
        assert "ahu_heartbeat" in r["issues"] and "x-fan" not in ids(lab)

    h.run(tmp_path, scenario)


def edit(sheet, label_point, new_point):
    for b in sheet["blocks"]:
        if b["type"] == "t3_write" and b["params"]["point"] == label_point:
            b["params"]["point"] = new_point
            return sheet
    raise AssertionError(label_point)


def test_edited_and_imported_sheets_cannot_become_deployable_with_an_invalid_mapping(tmp_path):
    async def scenario(lab):
        (await create(lab)).result
        fan, temp = (lab.repo.get(f"ahu-{p}")["draft"] for p in ("fan", "temp"))
        ok = (await lab.call("t3_compile", sheet=fan)).result
        assert ok.get("code_hex"), ok["issues"]

        # edited after creation: the damper of the other program now drives the fan speed output
        bad = edit(json.loads(json.dumps(temp)), "OUT14", "OUT13")
        (await lab.call("save_draft", sheet=bad)).result
        for sheet in (bad, fan):
            r = (await lab.call("t3_compile", sheet=sheet)).result
            assert not r.get("code_hex") and any(i["code"] == "t3_set_write_twice" for i in r["issues"]), r["issues"]
            assert (await lab.call("t3_send_preview", sheet=sheet)).code == "t3000"
        (await lab.call("commit", sheet_id="ahu-temp")).result
        assert (await lab.call("t3_upload_plan", sheet_id="ahu-temp", revision=1)).code == "t3000"

        # heartbeat moved to an output port, and out of range: refused by validation on save, compile and send
        for point in ("OUT40", "VAR999", "VAR100"):
            hb = edit(json.loads(json.dumps(temp)), "VAR30", point)
            r = (await lab.call("import", sheet=hb)).result
            assert not r["valid"], point
            assert (await lab.call("t3_send_preview", sheet=hb)).code in ("invalid", "t3000", "draft_conflict")

        # a work variable of the other program of the set
        other = edit(json.loads(json.dumps(temp)), "VAR30", "VAR55")
        r = (await lab.call("t3_compile", sheet=other)).result
        assert any(i["code"] == "t3_set_work_var" for i in r["issues"]) and not r.get("code_hex")

        # analog command on a digital port, by editing
        port = edit(json.loads(json.dumps(fan)), "OUT13", "OUT3")
        r = (await lab.call("t3_compile", sheet=port)).result
        assert any(i["code"] == "t3_port_type" for i in r["issues"]) and not r.get("code_hex")

    h.run(tmp_path, scenario)


def test_imported_sheet_sharing_a_write_with_a_loaded_program_is_warned_and_single_sheets_still_save(tmp_path):
    async def scenario(lab):
        first = h.t3_sheet("one", slot=1)
        (await lab.call("save_draft", sheet=first, create=True)).result
        p = (await lab.call("t3_send_preview", sheet=first)).result
        (await lab.call("t3_send_apply", token=p["token"], sheet=first)).result
        second = h.t3_sheet("two", slot=2)
        (await lab.call("save_draft", sheet=second, create=True)).result
        p = (await lab.call("t3_send_preview", sheet=second)).result
        assert any("VAR20 is also written by" in w for w in p["warnings"]), p["warnings"]

    h.run(tmp_path, scenario)


def test_generated_templates_have_one_writer_per_point_and_analog_marks():
    for tid, tpl in h.templates().items():
        writers = [b["params"]["point"] for s in tpl["sheets"] for b in s["sheet"]["blocks"] if b["type"] == "t3_write"]
        assert len(writers) == len(set(writers)), tid
        assert any(i.get("signal") == "analog" for i in tpl["template"]["inputs"]), tid
