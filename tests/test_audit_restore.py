"""Selective restore of a controller backup: every persistent field is verified and partial results are told apart."""
import asyncio

import pytest

import ha_harness as h

bws = h.bws
snapmod = bws.t3000_snapshot
tt = bws.t3000_tables
CMD = {name: tt.TABLES[name][0] for name in tt.TABLES}


def fill(controller, mark: int):
    """Recognisable schedule content: record label, flags, times and days."""
    for name in ("weekly", "weekly_times", "weekly_flags", "annual", "annual_days"):
        cmd, size, count = tt.TABLES[name]
        for i in range(count):
            raw = bytearray([mark] * size)
            if name in ("weekly", "annual"):
                raw[:] = bytes(size)
                raw[0:4] = b"R%03d" % mark
                raw[21:25] = b"L%03d" % mark
                raw[31] = 1  # manual: the ON/OFF value is configuration too
            controller.tables[cmd][i] = raw


async def backup(lab):
    job = (await lab.call("t3_snapshot_take", instance=h.INSTANCE)).result
    return await finished(lab, job["job"])


async def finished(lab, job):
    for _ in range(600):
        j = (await lab.call("t3_job", job=job)).result
        if j["state"] != "running":
            return j
        await asyncio.sleep(0.02)
    raise AssertionError("job did not finish")


async def restore(lab, snap, items, user=h.ADMIN):
    r = await lab.call("t3_snapshot_restore", user=user, instance=h.INSTANCE, snapshot=snap, items=items, confirm="RESTORE")
    return await finished(lab, r.result["job"]) if r.ok else r


async def prepared(lab):
    """Back up content 1, then put content 2 on the controller. Returns the backup id."""
    fill(lab.controller, 1)
    taken = await backup(lab)
    fill(lab.controller, 2)
    return taken["result"]["id"]


def item_result(job, item="weekly:1"):
    return next(r for r in job["result"]["results"] if r["item"] == item)


@pytest.mark.parametrize("item,parts", [("weekly:1", ("weekly", "weekly_flags", "weekly_times")), ("annual:1", ("annual", "annual_days"))])
def test_each_part_of_a_routine_is_verified(tmp_path, item, parts):
    async def scenario(lab):
        snap = await prepared(lab)
        done = await restore(lab, snap, [item])
        assert done["result"]["status"] == "ok" and done["result"]["pre_restore"], done
        for lost in parts:
            fill(lab.controller, 2)
            lab.controller.ignore_tables = {CMD[lost]}
            done = await restore(lab, snap, [item])
            r = item_result(done, item)
            assert (r["status"], r["ok"]) == ("partial", False), (lost, r)
            assert done["result"]["status"] == "partial" and done["result"]["pre_restore"]
            key = {"weekly": "record", "annual": "record", "weekly_flags": "flags", "weekly_times": "times", "annual_days": "days"}[lost]
            assert r["parts"][key] == "unchanged" and [k for k, v in r["parts"].items() if v != "ok"] == [key], r
        fill(lab.controller, 2)
        lab.controller.ignore_tables = {CMD[p] for p in parts}
        done = await restore(lab, snap, [item])
        assert item_result(done, item)["status"] == "failed" and done["result"]["status"] == "failed"
        assert any("FAILED" in a["detail"] and "backup before restore" in a["detail"] for a in lab.repo.audit())

    h.run(tmp_path, scenario)


def test_unreadable_after_writing_is_uncertain(tmp_path, monkeypatch):
    async def scenario(lab):
        snap = await prepared(lab)
        real_write, real_read = tt.write_table, tt.read_table
        wrote = []

        def write(client, name, index, raw):
            real_write(client, name, index, raw)
            if name == "weekly":
                wrote.append(index)

        def read(client, name, index):
            if wrote and name.startswith("weekly"):
                raise bws.t3000_bacnet.BacnetError("No reply")
            return real_read(client, name, index)

        monkeypatch.setattr(tt, "write_table", write)
        monkeypatch.setattr(tt, "read_table", read)
        monkeypatch.setattr(bws, "_run_snapshot_job", _quick_backup(bws._run_snapshot_job))
        done = await restore(lab, snap, ["weekly:1"])
        assert item_result(done)["status"] == "uncertain" and done["result"]["status"] == "uncertain", done

    h.run(tmp_path, scenario)


def _quick_backup(real):
    async def run(hass, job, instance, by, note, reason):
        return {"id": "pre-restore-backup"}
    return run


def test_points_and_pid_are_verified_and_volatile_values_ignored(tmp_path):
    async def scenario(lab):
        raw = lab.controller.tables[3][0]
        raw[0:5] = b"Old\0\0"
        raw[34] = 0  # auto: the value belongs to the program
        taken = (await backup(lab))["result"]["id"]
        raw = lab.controller.tables[3][0]
        raw[0:5] = b"New\0\0"
        done = await restore(lab, taken, ["VAR:1", "pid:1"])
        assert done["result"]["status"] == "ok", done
        assert bytes(lab.controller.tables[3][0][0:3]) == b"Old"
        lab.controller.tables[3][0][0:3] = b"New"
        lab.controller.ignore_tables = {3}
        done = await restore(lab, taken, ["VAR:1"])
        assert item_result(done, "VAR:1")["status"] == "failed"

    h.run(tmp_path, scenario)


def test_items_are_checked_before_anything_is_written(tmp_path):
    async def scenario(lab):
        snap = await prepared(lab)
        store = lab.data["snapshots"]
        writes = len(lab.controller.table_writes)
        for items in (["weekly:9"], ["VAR:500"], ["settings:1"], ["weekly:1", "annual:7"]):
            r = await lab.call("t3_snapshot_restore", instance=h.INSTANCE, snapshot=snap, items=items, confirm="RESTORE")
            assert r.code == "invalid", (items, r)
        good = store.get(h.INSTANCE, snap)
        good["weekly"][0]["times"] = "00"
        r = await lab.call("t3_snapshot_restore", instance=h.INSTANCE, snapshot=snap, items=["weekly:1"], confirm="RESTORE")
        assert r.code == "invalid" and "damaged" in r.message
        with pytest.raises(bws.t3000_bacnet.UploadRefused):
            snapmod.check_item(good, h.INSTANCE + 1, "annual:1")
        assert (await lab.call("t3_snapshot_restore", instance=h.INSTANCE, snapshot=snap, items=["annual:1"])).code == "not_allowed"
        assert (await lab.call("t3_snapshot_restore", user=h.OPERATOR, instance=h.INSTANCE, snapshot=snap, items=["annual:1"], confirm="RESTORE")).code == "unauthorized"
        assert len(lab.controller.table_writes) == writes

    h.run(tmp_path, scenario)


def test_program_restore_honours_slots_and_locks_and_never_restores_settings(tmp_path):
    async def scenario(lab):
        sheet = h.t3_sheet()
        (await lab.call("save_draft", sheet=sheet, create=True)).result
        preview = (await lab.call("t3_send_preview", sheet=sheet)).result
        (await lab.call("t3_send_apply", token=preview["token"], sheet=sheet)).result
        taken = (await backup(lab))["result"]["id"]
        snap = lab.data["snapshots"].get(h.INSTANCE, taken)
        assert "settings" not in snapmod.RESTORABLE
        with pytest.raises(bws.t3000_bacnet.UploadRefused):
            snapmod.check_item(snap, h.INSTANCE, "settings:1")
        with bws.t3000_bacnet.Client("127.0.0.1", lab.controller.port) as c:
            # slot not enabled: refused also when the backup would only empty it
            for item in ("program:1", "program:5"):
                with pytest.raises(bws.t3000_bacnet.UploadRefused):
                    await lab.hass.async_add_executor_job(snapmod.restore_item, c, h.INSTANCE, snap, item, [2], bws.t3000_import.logic_digest)
        bws.t3000_policy.set_site_patterns([{"name": "Unit X", "pattern": "var20"}])
        try:
            lab.controller.code[0][:] = bytes(len(lab.controller.code[0]))
            done = await restore(lab, taken, ["program:1"])
        finally:
            bws.t3000_policy.set_site_patterns([])
        r = item_result(done, "program:1")
        assert r["status"] == "failed" and "locked" in r["error"], r
        assert not any(lab.controller.code[0])

    h.run(tmp_path, scenario, t3000={"unlock_protected_points": True, "unrestricted": True})
