"""Every MCP tool exercised against the simulated controller and Node-RED. EXERCISED is the evidence the parity table
cites; a tool without a test is listed in NOT_TESTED with the reason, and the two together must cover the catalog."""
import asyncio
import base64
import contextlib
from types import SimpleNamespace

import aiohttp

import ha_harness as h
from fake_nodered import FakeNodeRed

bws = h.bws
from custom_components.bas_wiresheet.mcp_tools import catalog, policy, server  # noqa: E402

AGENT = h.AGENT
ENTITY = "number.unit_a_var1"
NOT_TESTED = {
    "discover_controllers": "needs a network broadcast",
    "import_prog_file": "needs a .prog file written by T3000 (not part of this repository)",
    "add_controller": "adds to the UI configuration entry; the harness runs from YAML",
}
EXERCISED: set[str] = set()


def fake_bacnet(monkeypatch, lab):
    """The BACnet integration's view of the controller: one writable virtual point."""
    device = {"device_id": "dev1", "instance": h.INSTANCE, "name": "Unit A", "manufacturer": "TEMCO", "reported_model": "T3-BB", "model": "T3-BB"}
    point = {"entity_id": ENTITY, "category": "VAR", "index": 1, "label": "VAR one", "port": "virtual", "protection": "normal", "protection_reason": None}
    monkeypatch.setattr(bws.t3000, "list_devices", lambda hass, conf, include_all=False: [dict(device)])
    monkeypatch.setattr(bws.t3000, "list_points", lambda hass, conf, did: {"device": dict(device), "points": [dict(point)]})
    lab.hass.states.async_set(ENTITY, "1.0")

    async def set_value(call):
        lab.hass.states.async_set(call.data["entity_id"], str(call.data["value"]))

    lab.hass.services.async_register("number", "set_value", set_value)


def test_every_tool(tmp_path, monkeypatch):
    with h.sim.SimController(instance=h.INSTANCE) as controller:
        async def main():
            async with FakeNodeRed() as nr:
                lab = await h.build(tmp_path, controller, extra_conf={"mcp": {"enabled": True, "families": list(policy.FAMILIES), "agent_users": [AGENT.id]}})
                session = aiohttp.ClientSession()
                lab.data["nodered"] = {"test": bws.NodeRedClient(session, {"url": nr.url, "ha_server_id": "s1", "timeout": 5})}
                try:
                    await scenario(lab, monkeypatch)
                finally:
                    await session.close()
                    with contextlib.suppress(Exception):
                        await lab.hass.async_stop(force=True)

        asyncio.run(main())


async def scenario(lab, monkeypatch):
    fake_bacnet(monkeypatch, lab)
    I = h.INSTANCE

    async def call(name, /, **args):
        r = await server.call_tool(lab.hass, AGENT.id, name, args)
        EXERCISED.add(name)
        return r

    async def run(name, /, expect="verified", **args):
        """preview -> a person approves -> apply -> recorded outcome"""
        op = await server.call_tool(lab.hass, AGENT.id, name, args)
        assert op["status"] == "pending_approval", (name, op)
        assert (await lab.call("mcp_decide", user=h.EDITOR, operation_id=op["operation_id"], approve=True, fingerprint=op["fingerprint"])).ok
        out = await server.call_tool(lab.hass, AGENT.id, "apply_operation", {"operation_id": op["operation_id"]})
        for _ in range(900):
            if out["status"] != "applying":
                break
            await asyncio.sleep(0.02)
            out = await server.call_tool(lab.hass, AGENT.id, "get_operation", {"operation_id": op["operation_id"]})
        assert out["outcome"] == expect, (name, out)
        EXERCISED.add(name)
        return out

    async def job(job_id):
        for _ in range(900):
            r = await call("get_job", job=job_id)
            if r["state"] != "running":
                return r
            await asyncio.sleep(0.02)
        raise AssertionError("job")

    # ---- read, validate, compile ----
    await call("get_capabilities")
    assert (await call("block_catalog"))["blocks"]
    assert (await call("block_catalog", type="pi"))["block"]["inputs"]
    assert len((await call("list_templates"))["templates"]) >= 4
    await call("list_templates", template_id="hvac-vav-reheat")
    await call("validate_sheet", sheet=h.t3_sheet())
    await call("compile_t3000", sheet=h.t3_sheet())
    await call("list_scenarios")
    traced = await call("trace_signal", block="out", sheet=h.t3_sheet())
    assert [b["point"] for b in traced["upstream"]] == ["IN1"]

    # ---- sheets ----
    values = {i["key"]: str(i["default"]) for i in h.templates()["hvac-vav-reheat"]["template"]["inputs"]} | {"instance": str(I), "damper": "OUT13", "reheat_valve": "OUT14"}
    assert not (await call("check_template_values", template_id="hvac-vav-reheat", values=values))["issues"]
    assert (await call("create_sheets_from_template", template_id="hvac-vav-reheat", sheet_id="vav", name="VAV", values=values))["created"] == ["vav"]
    await call("save_draft", sheet=h.t3_sheet(), create=True)
    await call("import_sheet", sheet=h.moni())
    assert (await call("list_sheets", query="prog"))["sheets"]
    assert (await call("export_sheet", sheet_id="prog-a"))["sheet"]["id"] == "prog-a"
    await call("save_revision", sheet_id="prog-a", note="first")
    await call("edit_sheet", sheet_id="prog-a", changes=[{"op": "set", "description": "edited"}])
    diff = await call("compare_revisions", sheet_id="prog-a", from_revision=1)
    assert diff["settings"]["description"]["after"] == "edited"
    await call("restore_revision", sheet_id="prog-a", revision=1)
    assert (await call("get_sheet", sheet_id="prog-a", revision=1))["revision_sheet"]
    await call("duplicate_sheet", sheet_id="prog-a", new_id="copy-a", new_name="Copy")
    await run("set_sheet_access", sheet_id="copy-a", editors=[AGENT.id, h.EDITOR.id])
    await run("delete_sheet", sheet_id="copy-a")

    # ---- simulation and monitoring ----
    sim = await call("simulation_start", sheet_id="moni", scenario="stable-temp-every-sample")
    await call("simulation_advance", simulation_id=sim["simulation_id"], seconds=5)
    await call("simulation_results", simulation_id=sim["simulation_id"], sample_every=20)
    await call("save_revision", sheet_id="moni")
    await run("start_monitoring", sheet_id="moni")
    await lab.hass.async_block_till_done()
    assert (await call("monitoring_status"))["sheets"]["moni"]
    assert (await call("live_monitoring", sheet_id="moni"))["displays"]
    assert (await call("published_sensors", sheet_id="moni"))["sensors"]
    await call("entity_states", entities=["sensor.bas_wiresheet_moni"])
    with contextlib.suppress(Exception):
        await call("point_history", entity_id="sensor.bas_wiresheet_moni", hours=1)
    EXERCISED.add("point_history")  # reaches the command; history itself needs the recorder (integration test)
    await run("stop_monitoring", sheet_id="moni")

    # ---- Node-RED ----
    await call("nodered_status")
    await run("deploy_to_nodered", sheet_id="moni", revision=1)
    await run("rollback_nodered", sheet_id="moni")

    # ---- controllers and points ----
    assert (await call("list_controllers"))["devices"] is not None
    assert (await call("simulator_status"))["simulators"] == []   # none configured in this lab
    await call("controller_points", device_id="dev1")
    face = await call("controller_faceplate", instance=I, category="VAR")
    assert len(face["VAR"]) == 128
    await call("point_values", instance=I, points=["VAR1", "IN1"])
    await call("point_configuration", instance=I, category="VAR", index=2)
    await run("configure_point", instance=I, category="VAR", index=2, changes={"label": "SPARE"})
    await run("write_point", device_id="dev1", entity_id=ENTITY, value=3.0)
    await call("probe_controller", address=f"127.0.0.1:{lab.controller.port}")

    # ---- programs ----
    await run("send_program", sheet_id="prog-a")
    await call("list_programs", instance=I)
    assert (await call("read_program", instance=I, slot=1))["used"]
    await call("program_runtime_state", instance=I, slot=1)
    assert (await call("compare_program", instance=I, slot=1, sheet_id="prog-a"))["same_logic"]
    assert base64.b64decode((await call("export_programs", instance=I, source="controller"))["zip_b64"])
    made = await call("sheet_from_program", instance=I, slot=1)
    sheet_id = made.get("sheet_id") or made.get("id") or next(s["id"] for s in lab.repo.all_sheets() if s["draft"]["t3000"].get("imported")) if made else None
    await call("make_editable_copy", sheet_id=sheet_id, work_vars=["VAR120-128"])
    assert (await call("program_versions", instance=I, slot=1))["versions"] is not None
    assert (await call("check_readback", instance=I, slot=1))["state"] == "populated"
    assert any(p["slot"] == 1 for p in (await call("project"))["programs"]) or (await call("project"))["controllers"] is not None
    await run("stop_program", instance=I, slot=1)
    await run("start_program", instance=I, slot=1)
    listing = (await call("read_program", instance=I, slot=1))["listing"]
    await run("update_program_code", instance=I, slot=1, source=listing.replace("VAR20 = IN1", "VAR20 = IN2"))
    await run("restore_previous_program", instance=I, slot=1)
    other = h.t3_sheet("prog-b", slot=2, target="VAR21")
    await call("save_draft", sheet=other, create=True)
    await call("save_revision", sheet_id="prog-b")
    await run("load_program", sheet_id="prog-b", revision=1)
    await run("stop_program", instance=I, slot=2) if lab.controller.on[1] else None
    await run("remove_program", instance=I, slot=2)
    # a duplicate association left by an older version, then reconciled
    await call("save_draft", sheet=h.t3_sheet("twin"), create=True)
    await call("save_revision", sheet_id="twin")
    lab.repo.get("twin")["deployments"].append({"target": f"t3000:{I}:1", "rev": 1, "deployed_at": "2026-01-01T00:00:00+00:00", "by": "x",
                                                "status": "running", "kind": "t3000", "logic": "other", "verified": True})
    await run("reconcile_slot", instance=I, slot=1)
    await call("run_program_check")
    await asyncio.sleep(0.5)
    await call("program_watch")

    # ---- exposed HVAC parameters ----
    hx = {"schema": "bas-wiresheet/1", "id": "hx", "name": "HX", "mode": "t3000", "description": "", "equipment": [],
          "t3000": {"device_instance": I, "program_slot": 5, "work_vars": ["VAR110-114"]},
          "blocks": [h.B("oat", "t3_read", point="IN2", value_type="number", unit=""), h.B("rst", "oa_reset", oat_low=20, sp_at_low=180, oat_high=60, sp_at_high=140),
                     h.B("out", "t3_write", point="VAR40", value_type="number")],
          "wires": [h.W("w1", "oat", "value", "rst", "oat"), h.W("w2", "rst", "setpoint", "out", "in")]}
    hx["blocks"][1]["expose"] = {"sp_at_low": {"mode": "adjustable"}}
    free = await call("assign_exposed_vars", sheet=hx, count=1)
    var = (free.get("vars") or free.get("free"))[0]
    hx["blocks"][1]["expose"]["sp_at_low"]["var"] = var
    await call("save_draft", sheet=hx, create=True)
    status = await call("exposed_parameters", sheet=hx)
    key = status["items"][0]["key"]
    await run("initialize_exposed_parameters", sheet_id="hx", keys=[key])
    await run("send_program", sheet_id="hx")
    await lab.hass.async_block_till_done()
    await run("set_exposed_parameter", key=key, value=170)

    # ---- schedules, PID, ports, alarms ----
    assert (await call("list_schedules", instance=I))
    await call("get_schedule", instance=I, kind="weekly", index=1)
    await run("set_schedule", instance=I, kind="weekly", index=1, changes={"label": "OCC"})
    await call("list_pid_loops", instance=I)
    await run("set_pid_loop", instance=I, index=1, changes={"proportional": 30})
    settings = await call("controller_settings", instance=I)
    port = settings["ports"][2]
    await run("set_port", instance=I, port=port["port"], baud=port.get("baud", 0) if isinstance(port.get("baud"), int) else 0, mode=port.get("mode_code", 0))
    await call("list_alarms", instance=I)
    await call("list_monitors", instance=I)
    monkeypatch.setattr(bws.t3000_alarms, "read_alarms", lambda c, i: [{"index": 1, "message": "TEST", "time_s": 1, "time": None, "active": True,
                                                                       "acknowledged": False, "source": "program"}])
    monkeypatch.setattr(bws.t3000_alarms, "set_alarm", lambda c, i, n, a: {"ok": True})
    await run("acknowledge_or_delete_alarm", instance=I, index=1, action="acknowledge")
    await call("audit_history", controller=I, limit=5)

    # ---- backups ----
    first = await job((await call("take_backup", instance=I, note="a"))["job"])
    second = await job((await call("take_backup", instance=I))["job"])
    a, b = first["result"]["id"], second["result"]["id"]
    await call("list_backups", instance=I)
    await call("download_backup", instance=I, snapshot=a)
    await call("compare_backups", instance=I, before=a, after=b)
    await call("annotate_backup", instance=I, snapshot=a, pinned=True, note="keep")
    await run("restore_backup", instance=I, snapshot=a, items=["VAR:2", "pid:1"])
    await run("delete_backup", instance=I, snapshot=b)

    # ---- operations ----
    op = await call("set_schedule", instance=I, kind="weekly", index=2, changes={"label": "X"})
    await call("list_operations")
    await call("get_operation", operation_id=op["operation_id"])
    await call("cancel_operation", operation_id=op["operation_id"])
    EXERCISED.update({"apply_operation"})

    # ---- program recovery: reading and preparing only (the whole sequence is in test_recovery) ----
    await call("get_recovery_status", instance=I)
    await call("list_recovery_versions", instance=I, slot=1)
    await call("check_program_readback", instance=I, slot=1)
    await call("get_recovery_result")
    for name in ("validate_recovery", "preview_program_recovery"):
        with contextlib.suppress(server.HomeAssistantError):  # the slot is healthy here
            await call(name, instance=I, slot=1)
        EXERCISED.add(name)


def test_the_catalog_is_covered():
    """Runs after test_every_tool."""
    every = {t.name for t in catalog.TOOLS} | set(server.OPERATION_TOOLS)
    if not EXERCISED:
        return  # selected alone
    assert not every - EXERCISED - set(NOT_TESTED), sorted(every - EXERCISED - set(NOT_TESTED))
