"""MCP tools: contract, permissions, approval, single application, outcomes and redaction (simulated equipment)."""
import asyncio
import json

import pytest
import voluptuous as vol

import ha_harness as h

bws = h.bws
from custom_components.bas_wiresheet.mcp_tools import api, catalog, policy, redact, server  # noqa: E402
from homeassistant.exceptions import HomeAssistantError  # noqa: E402
from voluptuous_openapi import convert  # noqa: E402

AGENT = h.AGENT
ALL = list(policy.FAMILIES)
TGT = f"t3000:{h.INSTANCE}:1"


def conf(families=ALL, enabled=True):
    return {"mcp": {"enabled": enabled, "families": families, "agent_users": [AGENT.id]}}


async def tool(lab, tool_name, user=AGENT, **args):
    return await server.call_tool(lab.hass, user.id, tool_name, args)


async def refused(lab, tool_name, match, user=AGENT, **args):
    with pytest.raises(HomeAssistantError, match=match):
        await server.call_tool(lab.hass, user.id, tool_name, args)


async def approve(lab, op, user=h.EDITOR, approve=True, **kw):
    return await lab.call("mcp_decide", user=user, operation_id=op["operation_id"], approve=approve, fingerprint=op["fingerprint"], **kw)


async def draft(lab, sheet=None):
    sheet = sheet or h.t3_sheet()
    exists = any(s["id"] == sheet["id"] for s in lab.repo.all_sheets())
    await tool(lab, "save_draft", sheet=sheet, create=not exists)
    return sheet


def writes(lab):
    return len(lab.controller.writes), len(lab.controller.table_writes), len(lab.controller.point_writes)


def test_every_tool_has_a_schema_a_family_and_fixed_commands():
    names = [t.name for t in catalog.TOOLS]
    assert len(names) == len(set(names))
    for t in catalog.TOOLS:
        assert t.family == policy.BASE or t.family in policy.FAMILIES, t.name
        assert t.description and (t.run or (t.plan and t.apply)), t.name
        for c in t.commands:
            assert hasattr(bws, f"ws_{c}"), (t.name, c)
    for t in api.tools():
        assert t.name.startswith("bas_") and json.dumps(convert(t.parameters, custom_serializer=lambda x: {"type": "string"}))
    assert not any("command" in str(k).lower() or "websocket" in str(k).lower() for t in catalog.TOOLS for k in t.params)


def test_every_panel_command_is_offered_or_explained():
    import re
    source = (h.ROOT / "custom_components" / "bas_wiresheet" / "__init__.py").read_text()
    commands = set(re.findall(r'vol\.Required\("type"\): "bas_wiresheet/(\w+)"', source))
    used = {c for t in catalog.TOOLS for c in t.commands}
    missing = commands - used - set(catalog.NOT_EXPOSED) - {"mcp_approvals", "mcp_decide"}
    assert not missing, missing


def test_off_by_default_and_read_only_until_families_are_enabled(tmp_path):
    async def off(lab):
        await refused(lab, "list_sheets", "turned off", user=h.ADMIN)

    async def reading(lab):
        assert (await tool(lab, "get_capabilities"))["enabled_families"] == {}
        assert (await tool(lab, "compile_t3000", sheet=h.t3_sheet()))["code_hex"]
        assert (await tool(lab, "validate_sheet", sheet=h.t3_sheet()))["valid"]
        assert (await tool(lab, "list_controllers", user=h.OPERATOR))
        for name in ("save_draft", "send_program", "take_backup", "deploy_to_nodered", "add_controller", "write_point"):
            await refused(lab, name, "not enabled", sheet=h.t3_sheet(), sheet_id="x", instance=h.INSTANCE, revision=1, address="192.0.2.1",
                          device_id="d", entity_id="number.x", value=1)
        await refused(lab, "list_sheets", "authenticated", user=h.User(id=None, name="", is_admin=False, is_active=True))

    h.run(tmp_path / "a", off)
    h.run(tmp_path / "b", reading, extra_conf=conf(families=[]))


def test_writes_need_a_non_admin_agent_with_editor_role(tmp_path):
    async def scenario(lab):
        for user in (h.ADMIN, h.EDITOR, h.OPERATOR):
            await refused(lab, "save_draft", "MCP agent", user=user, sheet=h.t3_sheet(), create=True)
        lab.data["conf"]["mcp"]["agent_users"] = [h.ADMIN.id, AGENT.id]
        await refused(lab, "save_draft", "must not be an administrator", user=h.ADMIN, sheet=h.t3_sheet(), create=True)
        lab.data["conf"]["editors"] = []
        await refused(lab, "save_draft", "editor role", sheet=h.t3_sheet(), create=True)

    h.run(tmp_path, scenario, extra_conf=conf())


def test_an_agent_cannot_use_panel_writes_or_approve(tmp_path):
    async def scenario(lab):
        await draft(lab)
        for command, args in (("save_draft", {"sheet": h.t3_sheet()}), ("t3_send_preview", {"sheet": h.t3_sheet()}),
                              ("delete_sheet", {"sheet_id": "prog-a", "confirm": "prog-a"}),
                              ("t3_slot_control", {"instance": h.INSTANCE, "slot": 1, "action": "stop", "confirm": "PROGRAM 1"})):
            r = await lab.call(command, user=AGENT, session="llat", **args)
            assert r.code == "unauthorized" and "MCP agent" in r.message, (command, r)
        op = await tool(lab, "send_program", sheet_id="prog-a")
        assert (await approve(lab, op, user=AGENT)).code == "unauthorized"
        assert (await approve(lab, op, user=AGENT, session="llat")).code == "unauthorized"
        assert (await approve(lab, op, user=h.EDITOR, session="llat")).code == "unauthorized"   # a token is not a person
        assert (await approve(lab, op, user=h.OPERATOR)).code == "unauthorized"
        assert (await lab.call("mcp_decide", user=h.EDITOR, operation_id=op["operation_id"], approve=True, fingerprint="0" * 16)).code == "conflict"
        await refused(lab, "apply_operation", "Waiting for an operator", operation_id=op["operation_id"])
        assert not lab.controller.writes

    h.run(tmp_path, scenario, extra_conf=conf())


def test_send_preview_approval_apply_once_and_read_back(tmp_path):
    async def scenario(lab):
        await draft(lab)
        op = await tool(lab, "send_program", sheet_id="prog-a")
        assert op["status"] == "pending_approval" and op["preview"]["writes"] == ["VAR20"] and op["preview"]["kind"] == "load"
        assert not lab.controller.writes
        (await approve(lab, op)).result
        done = await tool(lab, "apply_operation", operation_id=op["operation_id"])
        assert (done["status"], done["outcome"]) == ("done", "verified"), done
        n = writes(lab)
        again = await tool(lab, "apply_operation", operation_id=op["operation_id"])   # a retry after a client timeout
        assert again["outcome"] == "verified" and writes(lab) == n
        await refused(lab, "get_operation", "Unknown operation", user=h.EDITOR, operation_id=op["operation_id"])
        entry = next(a for a in reversed(lab.repo.audit()) if a.get("approved_by"))
        assert entry["by"] == "Claude agent (MCP)" and entry["approved_by"] == "Editor" and "verified" in entry["detail"]

    h.run(tmp_path, scenario, extra_conf=conf())


def test_concurrent_applies_write_once(tmp_path):
    async def scenario(lab):
        await draft(lab)
        op = await tool(lab, "send_program", sheet_id="prog-a")
        (await approve(lab, op)).result
        results = await asyncio.gather(*(tool(lab, "apply_operation", operation_id=op["operation_id"]) for _ in range(4)), return_exceptions=True)
        applied = [r for r in results if isinstance(r, dict) and r["outcome"] == "verified"]
        assert len(applied) >= 1 and len(lab.repo.get("prog-a")["deployments"]) == 1, results

    h.run(tmp_path, scenario, extra_conf=conf())


@pytest.mark.parametrize("change", ["draft", "controller", "permission", "role", "expired", "rejected", "family"])
def test_changes_between_preview_and_apply_write_nothing(tmp_path, change):
    async def scenario(lab):
        await draft(lab)
        op = await tool(lab, "send_program", sheet_id="prog-a")
        if change == "rejected":
            (await approve(lab, op, approve=False)).result
        else:
            (await approve(lab, op)).result
        if change == "draft":
            await draft(lab, h.t3_sheet(source="IN7"))
        elif change == "controller":
            other = h.t3_sheet("other", source="IN3")
            p = (await lab.call("t3_send_preview", sheet=other)) if (await lab.call("save_draft", sheet=other, create=True)).ok else None
            (await lab.call("t3_send_apply", token=p.result["token"], sheet=other)).result
        elif change == "permission":
            (await lab.call("sheet_access", sheet_id="prog-a", editors=[h.ADMIN.id])).result
        elif change == "role":
            lab.data["conf"]["editors"] = [AGENT.id]  # the approver is no longer an editor
        elif change == "expired":
            server.store(lab.data).get(op["operation_id"]).expires = 0
        elif change == "family":
            lab.data["conf"]["mcp"]["families"] = ["sheets"]
        before = writes(lab), bytes(lab.controller.code[0])
        with pytest.raises(HomeAssistantError):
            r = await tool(lab, "apply_operation", operation_id=op["operation_id"])
            raise AssertionError(r)
        assert (writes(lab), bytes(lab.controller.code[0])) == before

    h.run(tmp_path, scenario, extra_conf=conf())


def test_outcomes_after_a_failed_write_and_recovery(tmp_path, monkeypatch):
    async def scenario(lab):
        await draft(lab)

        async def run_op():
            op = await tool(lab, "send_program", sheet_id="prog-a")
            (await approve(lab, op)).result
            return await tool(lab, "apply_operation", operation_id=op["operation_id"])

        assert (await run_op())["outcome"] == "verified"
        await draft(lab, h.t3_sheet(source="IN2"))
        lab.controller.corrupt_write_once = True
        assert (await run_op())["outcome"] == "failed"                       # read-back differed, previous restored

        monkeypatch.setattr(bws.t3000_bacnet, "start_program", lambda *a, **k: (_ for _ in ()).throw(bws.t3000_bacnet.BacnetError("no start")))
        r = await run_op()
        assert r["outcome"] == "partial" and lab.repo.program_backups(TGT)   # loaded, not started: backup kept
        monkeypatch.undo()

        await draft(lab, h.t3_sheet(source="IN3"))
        monkeypatch.setattr(bws.t3000_bacnet, "apply_replace", lambda *a, **k: {"ok": False, "error": "lost", "restored": False})
        r = await run_op()
        assert r["outcome"] == "state_unknown" and "Read the target again" in r["reconcile"]
        monkeypatch.undo()
        op = await tool(lab, "reconcile_slot", instance=h.INSTANCE, slot=1)
        (await approve(lab, op)).result
        assert (await tool(lab, "apply_operation", operation_id=op["operation_id"]))["outcome"] == "verified"

    h.run(tmp_path, scenario, extra_conf=conf())


def test_point_schedule_and_restore_flows_with_partial_restore(tmp_path):
    async def scenario(lab):
        async def do(name, **args):
            op = await tool(lab, name, **args)
            (await approve(lab, op)).result
            out = await tool(lab, "apply_operation", operation_id=op["operation_id"])
            for _ in range(600):
                if out["status"] != "applying":
                    return out
                await asyncio.sleep(0.02)
                out = await tool(lab, "get_operation", operation_id=op["operation_id"])
            raise AssertionError(out)

        assert (await do("configure_point", instance=h.INSTANCE, category="VAR", index=3, changes={"label": "SPACE"}))["outcome"] == "verified"
        assert (await do("set_schedule", instance=h.INSTANCE, kind="weekly", index=1, changes={"label": "OCC"}))["outcome"] == "verified"
        job = await tool(lab, "take_backup", instance=h.INSTANCE)
        for _ in range(600):
            state = await tool(lab, "get_job", job=job["job"])
            if state["state"] != "running":
                break
            await asyncio.sleep(0.02)
        snap = state["result"]["id"]
        cmd = bws.t3000_tables.TABLES["weekly_times"][0]
        lab.controller.tables[cmd][0][0] ^= 1
        lab.controller.ignore_tables = {cmd}
        r = await do("restore_backup", instance=h.INSTANCE, snapshot=snap, items=["weekly:1"])
        assert r["outcome"] == "failed" or r["outcome"] == "partial", r
        assert r["result"]["pre_restore"] and r["result"]["results"][0]["parts"]["times"] == "unchanged"
        lab.controller.ignore_tables = set()
        assert (await do("restore_backup", instance=h.INSTANCE, snapshot=snap, items=["weekly:1"]))["outcome"] == "verified"
        # an item changed after the preview: stale
        op = await tool(lab, "restore_backup", instance=h.INSTANCE, snapshot=snap, items=["weekly:1"])
        (await approve(lab, op)).result
        lab.controller.tables[cmd][0][0] ^= 1
        await refused(lab, "apply_operation", "target changed", operation_id=op["operation_id"])

    h.run(tmp_path, scenario, extra_conf=conf())


def test_audit_findings_through_mcp(tmp_path):
    async def scenario(lab):
        tpl = h.templates()["hvac-ahu-vav-economizer"]
        values = {i["key"]: str(i["default"]) for i in tpl["template"]["inputs"]} | {"instance": str(h.INSTANCE), "fan_speed": "OUT13",
                                                                                   "oa_damper": "OUT13", "heating_out": "OUT15", "cooling_out": "OUT16"}
        r = await tool(lab, "check_template_values", template_id=tpl["template"]["id"], values=values)
        assert "fan_speed" in r["issues"]
        await refused(lab, "create_sheets_from_template", "twice", template_id=tpl["template"]["id"], sheet_id="ahu", name="AHU", values=values)
        await refused(lab, "create_sheets_from_template", "ahu_heartbeat", template_id=tpl["template"]["id"], sheet_id="ahu", name="AHU",
                      values=values | {"oa_damper": "OUT14", "ahu_heartbeat": "VAR999"})
        assert lab.repo.all_sheets() == []
        await tool(lab, "create_sheets_from_template", template_id=tpl["template"]["id"], sheet_id="ahu", name="AHU", values=values | {"oa_damper": "OUT14"})
        assert len(lab.repo.all_sheets()) == 2
        # agent edits introducing the duplicate cannot become deployable
        temp = await tool(lab, "get_sheet", sheet_id="ahu-temp")
        block = next(b for b in temp["draft"]["blocks"] if b["params"].get("point") == "OUT14")
        await tool(lab, "edit_sheet", sheet_id="ahu-temp", changes=[{"op": "update_block", "id": block["id"], "params": {"point": "OUT13"}}])
        await refused(lab, "send_program", "also written", sheet_id="ahu-temp")

    h.run(tmp_path, scenario, extra_conf=conf())


def test_simulation_demo_through_mcp(tmp_path):
    async def scenario(lab):
        tpl = h.templates()["demo-vav-ahu"]
        sheet = bws.mapping.instantiate(tpl, "demo", "Demo", {"instance": "1"})[0][0]
        r = await tool(lab, "simulation_start", user=h.OPERATOR, sheet=sheet, scenario="vav-ahu-static-reset", sample_every=30)
        t = {row["t"]: row["outputs"] for row in r["timeline"]}
        assert t[0]["VAR9"] == 0 and t[60]["VAR9"] == 1 and t[240 - 30]["VAR22"] > t[30]["VAR22"]    # requests raise the static setpoint
        assert t[390]["VAR9"] == 0 and t[390]["VAR22"] < t[270]["VAR22"] + 0.2
        more = await tool(lab, "simulation_advance", user=h.OPERATOR, simulation_id=r["simulation_id"], seconds=2, inputs=[{"point": "IN1", "value": 72}])
        assert len(more["timeline"]) == 2
        await refused(lab, "simulation_results", "private", simulation_id=r["simulation_id"], user=AGENT)
        assert not lab.controller.writes

    h.run(tmp_path, scenario, extra_conf=conf())


def test_server_simulation_matches_the_panel_runtime_for_the_demo():
    import subprocess
    from custom_components.bas_wiresheet.mcp_tools import simulate
    sheet = bws.mapping.instantiate(h.templates()["demo-vav-ahu"], "demo", "Demo", {"instance": "1"})[0][0]
    scenario = simulate.scenarios()["vav-ahu-static-reset"]
    js = """const R = require("./custom_components/bas_wiresheet/runtime/runtime.js"); const d = JSON.parse(require("fs").readFileSync(0));
    R.setMacroCatalog && R.setMacroCatalog(require("./custom_components/bas_wiresheet/runtime/blocks.json").blocks);
    const w = d.sheet.blocks.filter((b) => b.type === "t3_write");
    const rows = R.runScenario(d.sheet, d.scenario, w.map((b) => "display." + b.id));
    console.log(JSON.stringify(rows.map((r) => Object.fromEntries(w.map((b) => [b.params.point, r["display." + b.id]])))));"""
    out = subprocess.run(["node", "-e", js], input=json.dumps({"sheet": sheet, "scenario": scenario}), cwd=h.ROOT, capture_output=True, text=True, check=True)
    panel = json.loads(out.stdout)
    session = simulate.Session(sheet, scenario, "x")
    server_rows = session.advance(scenario["duration_s"])
    for i in (0, 31, 61, 151, 241, 331, 419):
        for point, value in server_rows[i]["outputs"].items():
            assert value == pytest.approx(panel[i][point], abs=1e-6), (i, point)


def test_bundled_scenarios_are_the_ones_the_panel_uses():
    a = {p.name: p.read_text() for p in (h.ROOT / "scenarios").glob("*.json")}
    b = {p.name: p.read_text() for p in (h.ROOT / "custom_components" / "bas_wiresheet" / "scenarios").glob("*.json")}
    assert a == b


def test_redaction():
    secret = "FAKE-secret-123"
    r = redact.redact({"options": [{"name": "password", "default": secret}], "nodered": {"url": f"http://user:{secret}@192.0.2.10", "password": secret,
                       "username": "fake-user", "nested": {"auth": {"access_token": secret}}}, "error": f"401 password={secret} Bearer {secret}abcdefgh"})
    assert secret not in json.dumps(r) and "fake-user" not in json.dumps(r)


def test_secrets_never_reach_a_client(tmp_path):
    secret = "FAKE-secret-123"
    extra = conf() | {"nodered_test": {"url": "http://127.0.0.1:9", "ha_server_id": "s", "auth": "basic", "username": "fake-user", "password": secret}}

    async def scenario(lab):
        seen = [await tool(lab, "get_capabilities"), await tool(lab, "nodered_status"), await tool(lab, "audit_history")]
        await draft(lab, h.moni())
        await tool(lab, "save_revision", sheet_id="moni")
        try:
            await tool(lab, "deploy_to_nodered", sheet_id="moni", revision=1)
        except HomeAssistantError as err:
            seen.append(str(err))
        assert secret not in json.dumps(seen, default=str) and "fake-user" not in json.dumps(seen, default=str)
        assert secret not in json.dumps(lab.repo.audit())

    h.run(tmp_path, scenario, extra_conf=extra)


def test_llm_api_tools_name_their_integration_and_return_tool_results(tmp_path, monkeypatch):
    """Home Assistant 2026.11+: no deprecation reports (tool without an integration, JSON object instead of ToolResult)."""
    from homeassistant.core import Context
    from homeassistant.helpers import frame, llm

    reports = []
    monkeypatch.setattr(frame, "report_usage", lambda what, **kw: reports.append(what))

    async def scenario(lab):
        instance = await api.BasWireSheetApi(lab.hass).async_get_api_instance(
            llm.LLMContext(platform="test", context=Context(user_id=AGENT.id), language="en", assistant=None, device_id=None))
        assert all(t.integration == bws.DOMAIN for t in instance.tools)
        # what APIInstance.async_call_tool does, without the conversation trace (its component needs hassil)
        cap = next(t for t in instance.tools if t.name == "bas_get_capabilities")
        result = await cap.async_call(lab.hass, llm.ToolInput(tool_name=cap.name, tool_args={}), instance.llm_context)
        data = result.data if hasattr(llm, "ToolResult") else result
        assert data["version"] == bws.VERSION
        if hasattr(llm, "ToolResult"):
            assert isinstance(result, llm.ToolResult) and not result.error
    h.run(tmp_path, scenario, extra_conf=conf())
    assert not reports, reports
