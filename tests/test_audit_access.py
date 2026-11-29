"""Access settings against what the server authorizes, on a simulated controller; slot and Program Watch states."""
import asyncio

import pytest

import ha_harness as h

bws = h.bws
TGT = f"t3000:{h.INSTANCE}:1"
BROAD = {"unrestricted": True, "full_access_all_devices": True, "unlock_protected_points": True,
         "locked_equipment": [{"name": "Unit X commissioning pending", "pattern": r"unit[\s_-]*x"}]}


def label(controller, kind: int, index: int, text: bytes, description: bytes = b""):
    raw = controller.tables[kind][index - 1]
    size = {1: 19, 2: 21, 3: 21}[kind]
    raw[0:len(description)] = description
    raw[size:size + len(text)] = text


VAR, OUT = 3, 1

WRITES = [
    ("t3_point_config_write", dict(instance=h.INSTANCE, category="VAR", index=7, changes={"value": 1}, confirm="VAR7")),
    ("t3_port_set", dict(instance=h.INSTANCE, port="COM0", mode=0, confirm="COM0")),
    ("t3_schedule_set", dict(instance=h.INSTANCE, kind="weekly", index=1, changes={"label": "A"}, confirm="WR1")),
    ("t3_pid_set", dict(instance=h.INSTANCE, index=1, changes={"proportional": 5}, confirm="PID1")),
    ("t3_alarm_set", dict(instance=h.INSTANCE, index=1, action="delete", confirm="ALARM 1")),
    ("t3_slot_control", dict(instance=h.INSTANCE, slot=1, action="stop", confirm="PROGRAM 1")),
    ("t3_code_restore", dict(instance=h.INSTANCE, slot=1, confirm="PROGRAM 1")),
    ("t3_snapshot_take", dict(instance=h.INSTANCE)),
    ("t3_snapshot_restore", dict(instance=h.INSTANCE, snapshot="x", items=["VAR:1"], confirm="RESTORE")),
    ("t3_send_preview", dict(sheet=h.t3_sheet())),
    ("save_draft", dict(sheet=h.t3_sheet(), create=True)),
    ("delete_sheet", dict(sheet_id="prog-a", confirm="prog-a")),
    ("sheet_access", dict(sheet_id="prog-a", editors=[])),
]


@pytest.mark.parametrize("command,args", WRITES, ids=[w[0] for w in WRITES])
def test_viewers_cannot_write_through_any_route(tmp_path, command, args):
    async def scenario(lab):
        before = (len(lab.controller.writes), len(lab.controller.table_writes), len(lab.controller.point_writes))
        r = await lab.call(command, user=h.OPERATOR, **args)
        assert not r.ok and r.code in ("unauthorized", "not_found"), r
        assert (len(lab.controller.writes), len(lab.controller.table_writes), len(lab.controller.point_writes)) == before

    h.run(tmp_path, scenario, t3000=BROAD)


@pytest.mark.parametrize("command,args", [(c, {k: v for k, v in a.items() if k != "confirm"}) for c, a in WRITES
                                          if c in ("t3_point_config_write", "t3_port_set", "t3_schedule_set", "t3_pid_set", "t3_alarm_set",
                                                   "t3_slot_control", "t3_code_restore", "t3_snapshot_restore")], ids=lambda x: x if isinstance(x, str) else "")
def test_confirmation_is_required_with_broad_access(tmp_path, command, args):
    async def scenario(lab):
        writes = (len(lab.controller.writes), len(lab.controller.table_writes))
        r = await lab.call(command, **args)
        assert not r.ok and r.code in ("confirm", "not_allowed"), r
        assert (len(lab.controller.writes), len(lab.controller.table_writes)) == writes

    h.run(tmp_path, scenario, t3000=BROAD)


@pytest.mark.parametrize("text", [b"FREEZE", b"UNITX"])
def test_safety_and_commissioning_points_stay_locked_with_broad_access(tmp_path, text):
    """The lock comes from the label the controller itself holds (no Home Assistant entity), under all three flags."""
    async def scenario(lab):
        label(lab.controller, VAR, 20, text)
        writes = len(lab.controller.table_writes)
        r = await lab.call("t3_point_config_write", instance=h.INSTANCE, category="VAR", index=20, changes={"value": 1}, confirm="VAR20")
        assert not r.ok and "locked" in r.message, r
        sheet = h.t3_sheet()  # writes VAR20
        r = await lab.call("t3_send_preview", sheet=sheet) if (await lab.call("save_draft", sheet=sheet, create=True)).ok else None
        assert not r.ok and "VAR20" in r.message, r
        taken = (await lab.call("t3_point_table", instance=h.INSTANCE, category="VAR")).result["points"][19]
        assert taken["protection"] == "locked"
        assert len(lab.controller.table_writes) == writes and not lab.controller.writes

    h.run(tmp_path, scenario, t3000=BROAD)


def test_a_program_of_locked_equipment_cannot_be_replaced_stopped_or_removed(tmp_path):
    async def scenario(lab):
        sheet = h.t3_sheet()
        (await lab.call("save_draft", sheet=sheet, create=True)).result
        p = (await lab.call("t3_send_preview", sheet=sheet)).result
        assert (await lab.call("t3_send_apply", token=p["token"], sheet=sheet)).result["ok"]
        label(lab.controller, VAR, 20, b"UNITX")  # the program now writes locked equipment
        code = bytes(lab.controller.code[0])
        for action in ("stop", "remove"):
            r = await lab.call("t3_slot_control", instance=h.INSTANCE, slot=1, action=action, confirm="PROGRAM 1")
            assert not r.ok and "VAR20" in r.message, r
        other = h.t3_sheet(target="VAR30")
        r = await lab.call("t3_send_preview", sheet=other)
        assert not r.ok and "no longer does" in r.message, r
        assert bytes(lab.controller.code[0]) == code

    h.run(tmp_path, scenario, t3000=BROAD)


def test_catalog_announces_the_access_settings_and_restricted_devices_stay_restricted(tmp_path):
    async def scenario(lab):
        cat = (await lab.call("catalog")).result
        assert cat["access_policy"] == {"unrestricted": False, "full_access_all_devices": False, "unlock_protected_points": False}
        lab.data["conf"]["t3000"]["devices"][h.INSTANCE].update(access="restricted", program_write_slots=[2], allow_point_writes=False,
                                                                 allow_editing_physical_outputs=False)
        sheet = h.t3_sheet()
        (await lab.call("save_draft", sheet=sheet, create=True)).result
        assert not (await lab.call("t3_send_preview", sheet=sheet)).ok                          # slot 1 not enabled
        assert (await lab.call("t3_slot_control", instance=h.INSTANCE, slot=1, action="stop", confirm="PROGRAM 1")).code == "t3000"
        assert (await lab.call("t3_pid_set", instance=h.INSTANCE, index=1, changes={"proportional": 1}, confirm="PID1")).code == "not_allowed"
        assert (await lab.call("t3_point_config_write", instance=h.INSTANCE, category="VAR", index=1, changes={"value": 1}, confirm="VAR1")).code == "not_allowed"

    h.run(tmp_path, scenario)


def test_slot_and_program_watch_states_are_told_apart(tmp_path, monkeypatch):
    async def scenario(lab):
        sheet = h.t3_sheet()
        (await lab.call("save_draft", sheet=sheet, create=True)).result
        p = (await lab.call("t3_send_preview", sheet=sheet)).result
        (await lab.call("t3_send_apply", token=p["token"], sheet=sheet)).result

        async def row():
            return next(s for s in (await lab.call("list")).result["sheets"])["slots"][0]

        async def watch():
            await bws._watch_run(lab.hass, "test")
            return (await lab.call("program_watch_status")).result

        st = await watch()
        assert st["device_state"][str(h.INSTANCE)]["state"] == "current" and (await row())["verified"]["matches"]

        # changed outside the panel, after a panel change
        lab.controller.code[0][4] ^= 0x01
        st = await watch()
        assert any(a["action"] == "program_changed_outside" for a in lab.repo.audit())
        assert not (await row())["verified"]["matches"]

        # read errors: unknown, never the old verified state
        def down(self):
            raise bws.t3000_bacnet.BacnetError("No reply")

        monkeypatch.setattr(bws.t3000_bacnet.Client, "identify", down)
        st = await watch()
        assert st["device_state"][str(h.INSTANCE)]["state"] == "unknown" and all(p["state"] == "unknown" for p in st["programs"])
        assert (await row())["verified"]["unknown"]
        monkeypatch.undo()

        lab.data["conf"]["t3000"]["devices"][h.INSTANCE].update(access="restricted", allow_program_read=False)
        st = (await lab.call("program_watch_status")).result
        assert st["device_state"][str(h.INSTANCE)]["state"] == "not_watched"

    h.run(tmp_path, scenario)


def test_options_form_never_returns_the_stored_password(monkeypatch):
    from types import SimpleNamespace

    from custom_components.bas_wiresheet import config_flow as cf

    secret = "FAKE-secret-123"
    entry = SimpleNamespace(options={"nodered": {"url": "http://192.0.2.10:1880", "ha_server_id": "s1", "auth": "basic", "username": "fake", "password": secret}})
    monkeypatch.setattr(cf.BasWireSheetOptionsFlow, "config_entry", property(lambda self: entry))
    flow = cf.BasWireSheetOptionsFlow()

    async def scenario():
        form = await flow.async_step_nodered()
        defaults = [str(k.default()) for k in form["data_schema"].schema if callable(getattr(k, "default", None))]
        assert secret not in " ".join(defaults) and secret not in str(form)
        kept = await flow.async_step_nodered({"url": "http://192.0.2.10:1880", "ha_server_id": "s1", "auth": "basic", "username": "fake"})
        assert kept["data"]["nodered"]["password"] == secret
        cleared = await flow.async_step_nodered({"url": "http://192.0.2.10:1880", "ha_server_id": "s1", "auth": "none"})
        assert "password" not in cleared["data"]["nodered"]

    asyncio.run(scenario())
