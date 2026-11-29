"""Home Assistant monitoring runtime: stop, delete, orphans, published revision and Commissioning Pending."""
import asyncio

from homeassistant.helpers import entity_registry as er

import ha_harness as h

bws = h.bws


async def settle(lab):
    for _ in range(3):
        await lab.hass.async_block_till_done()


async def start(lab, sheet=None, **kw):
    sheet = sheet or h.moni()
    exists = any(s["id"] == sheet["id"] for s in lab.repo.all_sheets())
    (await lab.call("save_draft", sheet=sheet, create=not exists)).result
    (await lab.call("commit", sheet_id=sheet["id"])).result
    r = (await lab.call("sheet_run", sheet_id=sheet["id"], enabled=True)).result
    await settle(lab)
    return r


def registry(lab, sid="moni"):
    reg = er.async_get(lab.hass)
    return sorted(e.unique_id for e in reg.entities.values() if e.platform == bws.DOMAIN and sid in e.unique_id)


def test_revision_change_is_published_with_identical_status_and_points(tmp_path):
    async def scenario(lab):
        await start(lab)
        assert lab.hass.states.get("sensor.bas_wiresheet_moni").attributes["revision"] == 1
        before = lab.hass.states.get("sensor.bas_wiresheet_moni")
        d = h.moni()
        d["description"] = "same logic"
        await start(lab, d)
        after = lab.hass.states.get("sensor.bas_wiresheet_moni")
        assert after.attributes["revision"] == 2 and after.state == before.state and after.attributes["points"] == before.attributes["points"]

    h.run(tmp_path, scenario)


def test_stop_keeps_state_for_the_same_revision_and_marks_unavailable(tmp_path):
    async def scenario(lab):
        await start(lab)
        states = lab.states("moni")
        assert states["sensor.bas_wiresheet_moni"][0] == "OK" and any(v[0] == "7.0" for v in states.values()), states
        (await lab.call("sheet_run", sheet_id="moni", enabled=False)).result
        await settle(lab)
        stopped = [s for s in lab.hass.states.async_all("sensor")]
        assert stopped and all(s.state == "unavailable" for s in stopped), stopped
        assert lab.data["runner"]._saved["moni"]["revision"] == 1
        r = (await lab.call("sheet_run", sheet_id="moni", enabled=True)).result
        assert r["restored"] >= 1

    h.run(tmp_path, scenario)


def test_delete_removes_entities_and_state_and_a_recreated_sheet_starts_clean(tmp_path):
    async def scenario(lab):
        await start(lab)
        assert len(registry(lab)) == 2
        assert (await lab.call("delete_sheet", sheet_id="moni")).code == "confirm"
        (await lab.call("delete_sheet", sheet_id="moni", confirm="moni")).result
        await settle(lab)
        assert registry(lab) == [] and lab.states("moni") == {}
        assert "moni" not in lab.data["runner"]._saved
        assert "moni" not in (await lab.data["runner"]._store.async_load() or {})
        r = await start(lab)
        assert (r["revision"], r["restored"]) == (1, 0), r

    h.run(tmp_path, scenario)


def test_state_left_by_an_older_version_is_not_inherited(tmp_path):
    async def scenario(lab):
        await start(lab)
        (await lab.call("sheet_run", sheet_id="moni", enabled=False)).result
        stale = lab.data["runner"]._saved["moni"]
        # as 0.10.2 left it: sheet deleted without removing the runtime state, then created again
        await lab.repo.delete("moni")
        await asyncio.sleep(0.01)
        lab.data["runner"]._saved["moni"] = stale
        r = await start(lab)
        assert r["restored"] == 0, r

    h.run(tmp_path, scenario)


def test_orphans_are_reconciled_and_existing_stopped_sheets_kept(tmp_path):
    async def scenario(lab):
        await start(lab)
        await start(lab, h.moni("kept", "kept"))
        (await lab.call("sheet_run", sheet_id="kept", enabled=False)).result
        await settle(lab)
        await lab.repo.delete("moni")  # entities and state left behind, as an earlier version did
        runner = lab.data["runner"]
        runner._saved["gone"] = {"revision": 1, "at": 0, "state": {}}
        removed = await runner.reconcile({s["id"] for s in lab.repo.all_sheets()})
        assert removed == ["gone", "moni"], removed
        await settle(lab)
        assert registry(lab) == [] or all("moni" not in u.split(":")[0] for u in registry(lab))
        assert registry(lab, "kept") and "kept" in runner._saved

    h.run(tmp_path, scenario)


def test_commissioning_sheets_never_raise_fault_notifications(tmp_path, monkeypatch):
    async def scenario(lab):
        seen = []
        from homeassistant.components import persistent_notification
        monkeypatch.setattr(persistent_notification, "async_create", lambda *a, **k: seen.append(k.get("notification_id")))
        sheet = h.moni(equipment=[{"tag": "UNIT-X", "status": "Commissioning Pending", "since": "2026-01-01", "source": "test"}])
        sheet["blocks"] = [h.B("c", "constant", value=True, value_type="boolean"), h.B("al", "alarm", delay_s=0, label="Bad", severity="warning"),
                           h.B("dsp", "status_display", label="Alarm Point")]
        sheet["wires"] = [h.W("w1", "c", "value", "al", "in"), h.W("w2", "al", "out", "dsp", "in")]
        await start(lab, sheet)
        runner = lab.data["runner"]
        await runner._tick_one("moni", runner.sheets["moni"])
        await settle(lab)
        state = lab.hass.states.get("sensor.bas_wiresheet_moni")
        assert state.attributes["commissioning_pending"] is True
        assert not seen and not any(a["action"] == "sheet_alert" for a in lab.repo.audit())
        assert not lab.controller.writes and not lab.controller.table_writes

    h.run(tmp_path, scenario)
