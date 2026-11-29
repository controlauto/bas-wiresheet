"""Send, Load, code update, start / stop and restore: every stage recorded as what was actually verified."""
import pytest

import ha_harness as h

bws = h.bws
TGT = f"t3000:{h.INSTANCE}:1"


async def loaded(lab, sheet=None):
    """A first program on slot 1, sent and verified. Returns the sheet."""
    sheet = sheet or h.t3_sheet()
    (await lab.call("save_draft", sheet=sheet, create=True)).result
    return await send(lab, sheet) and sheet


async def send(lab, sheet, start=True):
    preview = (await lab.call("t3_send_preview", sheet=sheet)).result
    return await lab.call("t3_send_apply", token=preview["token"], sheet=sheet, start=start)


async def changed(lab, sheet, source="IN2"):
    new = h.t3_sheet(sheet["id"], source=source)
    (await lab.call("save_draft", sheet=new)).result
    return new


def code_of(lab, slot=1):
    return bytes(lab.controller.code[slot - 1])


def last(lab, sid="prog-a"):
    return lab.repo.get(sid)["deployments"][-1]


def test_start_failure_after_a_verified_load_keeps_backup_record_and_last_state(tmp_path, monkeypatch):
    async def scenario(lab):
        sheet = await loaded(lab)
        previous = code_of(lab)
        new = await changed(lab, sheet)

        def boom(*a, **k):
            raise bws.t3000_bacnet.BacnetError("Program did not turn ON")

        preview = (await lab.call("t3_send_preview", sheet=new)).result
        monkeypatch.setattr(bws.t3000_bacnet, "start_program", boom)
        r = (await lab.call("t3_send_apply", token=preview["token"], sheet=new)).result
        assert (r["ok"], r["transfer"], r["start"], r["needs_reconcile"]) == (True, "verified", "failed", False), r
        assert "did not turn ON" in r["start_error"] and r["revision"] == 2
        assert code_of(lab) != previous                                       # the new program is there
        d = last(lab)
        assert d["status"] == r["status"] and d["verified"] and d["start"] == "failed" and d["rev"] == 2
        backups = lab.repo.program_backups(TGT)
        assert backups and bytes.fromhex(backups[-1]["code_hex"]) == previous     # the previous program is still there
        assert r["previous_backup"]["id"] == backups[-1]["id"]
        assert not lab.repo.pending_transfers()
        assert any("did not start" in a["detail"] for a in lab.repo.audit())
        state = lab.repo.slot_states()[TGT]
        assert state["logic"] == d["logic"] and not state.get("unknown")

    h.run(tmp_path, scenario)


def test_start_failure_with_unreadable_slot_is_uncertain_and_reconcilable(tmp_path, monkeypatch):
    async def scenario(lab):
        sheet = await loaded(lab)
        new = await changed(lab, sheet)
        preview = (await lab.call("t3_send_preview", sheet=new)).result
        monkeypatch.setattr(bws.t3000_bacnet, "start_program", lambda *a, **k: (_ for _ in ()).throw(OSError("link down")))
        monkeypatch.setattr(bws.protection, "probe", lambda *a, **k: None)
        r = (await lab.call("t3_send_apply", token=preview["token"], sheet=new)).result
        assert (r["status"], r["needs_reconcile"]) == ("uncertain", True), r
        row = next(s for s in (await lab.call("list")).result["sheets"] if s["id"] == "prog-a")
        assert row["slots"][0]["status"] == "uncertain" and row["slots"][0]["verified"]["unknown"]
        assert (await lab.call("delete_sheet", sheet_id="prog-a", confirm="prog-a")).code == "not_allowed"
        assert (await lab.call("t3_program_control", sheet_id="prog-a", action="stop", confirm="PROGRAM 1")).code == "not_loaded"

        plan = (await lab.call("t3_reconcile_preview", instance=h.INSTANCE, slot=1)).result
        assert plan["decision"] == "confirm", plan
        (await lab.call("t3_reconcile_apply", token=plan["token"])).result
        assert last(lab)["status"] in ("loaded", "running") and last(lab)["verified"]

    h.run(tmp_path, scenario)


def test_failure_before_writing_writes_nothing_and_leaves_no_record(tmp_path, monkeypatch):
    async def scenario(lab):
        sheet = await loaded(lab)
        new = await changed(lab, sheet)
        preview = (await lab.call("t3_send_preview", sheet=new)).result
        before, n, backups = code_of(lab), len(lab.repo.get("prog-a")["deployments"]), len(lab.repo.program_backups(TGT))

        def gone(self):
            raise bws.t3000_bacnet.BacnetError("No reply")

        monkeypatch.setattr(bws.t3000_bacnet.Client, "identify", gone)
        r = await lab.call("t3_send_apply", token=preview["token"], sheet=new)
        assert r.code == "t3000"
        assert code_of(lab) == before and len(lab.repo.get("prog-a")["deployments"]) == n
        assert len(lab.repo.program_backups(TGT)) == backups and not lab.repo.pending_transfers()
        # a retry with the same approval does nothing: a new preview is needed
        assert (await lab.call("t3_send_apply", token=preview["token"], sheet=new)).code == "plan_required"

    h.run(tmp_path, scenario)


def test_read_back_mismatch_restores_the_previous_program(tmp_path):
    async def scenario(lab):
        sheet = await loaded(lab)
        previous, assoc = code_of(lab), last(lab)
        new = await changed(lab, sheet)
        preview = (await lab.call("t3_send_preview", sheet=new)).result
        lab.controller.corrupt_write_once = True
        r = (await lab.call("t3_send_apply", token=preview["token"], sheet=new)).result
        assert (r["ok"], r["transfer"], r["status"]) == (False, "restored", "failed"), r
        assert code_of(lab)[:64] == previous[:64]
        assert last(lab)["result"]["restored"]
        assert [a["rev"] for a in bws.slots.associations(lab.repo.all_sheets())] == [assoc["rev"]]  # still the old load

    h.run(tmp_path, scenario)


def test_connection_lost_during_writing_is_uncertain_and_keeps_the_previous_program(tmp_path, monkeypatch):
    async def scenario(lab):
        sheet = await loaded(lab)
        previous = code_of(lab)
        new = await changed(lab, sheet)
        preview = (await lab.call("t3_send_preview", sheet=new)).result
        real = bws.t3000_bacnet.Client.write_packets

        def half(self, slot, image, count):
            real(self, slot, image, 1)

            def down(*a, **k):
                raise bws.t3000_bacnet.BacnetError("No reply (timeout)")

            monkeypatch.setattr(bws.t3000_bacnet.Client, "_transact", down)
            down()

        monkeypatch.setattr(bws.t3000_bacnet.Client, "write_packets", half)
        r = (await lab.call("t3_send_apply", token=preview["token"], sheet=new)).result
        assert (r["ok"], r["transfer"], r["status"], r["needs_reconcile"]) == (False, "uncertain", "uncertain", True), r
        assert bytes.fromhex(lab.repo.program_backups(TGT)[-1]["code_hex"]) == previous
        assert lab.repo.slot_states()[TGT]["unknown"]

    h.run(tmp_path, scenario)


def test_revision_or_record_failure_never_loses_what_was_written(tmp_path, monkeypatch):
    async def scenario(lab):
        sheet = await loaded(lab)
        new = await changed(lab, sheet)
        preview = (await lab.call("t3_send_preview", sheet=new)).result

        async def broken(*a, **k):
            raise RuntimeError("storage unavailable")

        monkeypatch.setattr(lab.repo, "commit_sent", broken)
        r = (await lab.call("t3_send_apply", token=preview["token"], sheet=new)).result
        assert r["transfer"] == "verified" and "revision could not be saved" in r["record_error"]
        d = last(lab)
        assert d["rev"] is None and d["content"]["blocks"] and d["verified"]
        (await lab.call("list")).result

        # nothing can be recorded at all: the journal entry stays and is recovered as uncertain at the next start
        monkeypatch.undo()
        newer = await changed(lab, sheet, "IN3")
        preview = (await lab.call("t3_send_preview", sheet=newer)).result
        monkeypatch.setattr(lab.repo, "record_deployment", broken)
        r = (await lab.call("t3_send_apply", token=preview["token"], sheet=newer)).result
        assert "could not be recorded" in r["record_error"] and lab.repo.pending_transfers()
        monkeypatch.undo()
        assert await lab.repo.recover_transfers()
        assert last(lab)["status"] == "uncertain" and not lab.repo.pending_transfers()
        assert lab.repo.slot_states()[TGT]["unknown"]

    h.run(tmp_path, scenario)


def test_nothing_is_written_when_the_backup_cannot_be_saved(tmp_path, monkeypatch):
    async def scenario(lab):
        sheet = await loaded(lab)
        new = await changed(lab, sheet)
        preview = (await lab.call("t3_send_preview", sheet=new)).result
        before = code_of(lab)

        async def broken(*a, **k):
            raise OSError("disk full")

        monkeypatch.setattr(lab.repo, "begin_transfer", broken)
        r = await lab.call("t3_send_apply", token=preview["token"], sheet=new)
        assert r.code == "record" and "Nothing was written" in r.message and code_of(lab) == before

    h.run(tmp_path, scenario)


@pytest.mark.parametrize("change", ["draft", "slot_access", "role", "lock", "controller", "expired", "other_user"])
def test_apply_revalidates_and_a_stale_preview_writes_nothing(tmp_path, change):
    async def scenario(lab):
        sheet = await loaded(lab)
        new = await changed(lab, sheet)
        preview = (await lab.call("t3_send_preview", sheet=new)).result
        before = code_of(lab)
        user = h.ADMIN
        devices = lab.data["conf"]["t3000"]["devices"]
        if change == "draft":
            (await lab.call("save_draft", sheet=h.t3_sheet(source="IN5"))).result
            new_msg = new
        elif change == "slot_access":
            devices[h.INSTANCE].update(access="restricted", program_write_slots=[2])
        elif change == "role":
            user = h.OPERATOR
        elif change == "lock":
            bws.t3000_policy.set_site_patterns([{"name": "Unit X", "pattern": "var20"}])
        elif change == "controller":
            lab.controller.code[0][4] ^= 0x01
            before = code_of(lab)
        elif change == "expired":
            lab.data["t3_send"][preview["token"]]["expires"] = 0
        elif change == "other_user":
            user = h.EDITOR
        try:
            r = await lab.call("t3_send_apply", user=user, token=preview["token"], sheet=new)
        finally:
            bws.t3000_policy.set_site_patterns([])
        assert not r.ok or not r.result["ok"], r
        assert code_of(lab) == before

    h.run(tmp_path, scenario)


def test_sheet_access_is_checked_again_when_applying(tmp_path):
    async def scenario(lab):
        sheet = await loaded(lab)
        new = await changed(lab, sheet)
        preview = (await lab.call("t3_send_preview", user=h.EDITOR, sheet=new)).result
        (await lab.call("sheet_access", sheet_id="prog-a", editors=[h.ADMIN.id])).result
        before = code_of(lab)
        assert (await lab.call("t3_send_apply", user=h.EDITOR, token=preview["token"], sheet=new)).code == "unauthorized"
        assert code_of(lab) == before

    h.run(tmp_path, scenario)


def test_stop_and_remove_need_confirmation_under_every_access_setting(tmp_path):
    async def scenario(lab):
        await loaded(lab)
        for action in ("stop", "remove"):
            assert (await lab.call("t3_slot_control", instance=h.INSTANCE, slot=1, action=action)).code == "confirm"
            assert (await lab.call("t3_program_control", sheet_id="prog-a", action=action)).code == "confirm"
        assert lab.controller.on[0] or code_of(lab)
        (await lab.call("t3_slot_control", instance=h.INSTANCE, slot=1, action="stop", confirm="PROGRAM 1")).result
        (await lab.call("t3_slot_control", instance=h.INSTANCE, slot=1, action="remove", confirm="PROGRAM 1")).result

    h.run(tmp_path, scenario, t3000={"unrestricted": True, "full_access_all_devices": True, "unlock_protected_points": True})


def test_failed_stop_leaves_the_slot_state_unknown(tmp_path, monkeypatch):
    async def scenario(lab):
        await loaded(lab)

        def lost(*a, **k):
            raise bws.t3000_bacnet.BacnetError("No reply")

        monkeypatch.setattr(bws.t3000_bacnet, "stop_program", lost)
        r = await lab.call("t3_slot_control", instance=h.INSTANCE, slot=1, action="stop", confirm="PROGRAM 1")
        assert r.code == "uncertain" and lab.repo.slot_states()[TGT]["unknown"]

    h.run(tmp_path, scenario)


def test_code_restore_failure_keeps_both_versions(tmp_path, monkeypatch):
    async def scenario(lab):
        sheet = await loaded(lab)
        first = code_of(lab)
        assert (await send(lab, await changed(lab, sheet))).result["ok"]
        second = code_of(lab)
        assert (await lab.call("t3_code_restore", instance=h.INSTANCE, slot=1)).code == "confirm"
        monkeypatch.setattr(bws.t3000_bacnet, "apply_replace", lambda *a, **k: {"ok": False, "error": "lost", "restored": False})
        r = (await lab.call("t3_code_restore", instance=h.INSTANCE, slot=1, confirm="PROGRAM 1")).result
        assert r["needs_reconcile"]
        kept = [bytes.fromhex(b["code_hex"]) for b in lab.repo.program_backups(TGT)]
        assert first in kept and second in kept

    h.run(tmp_path, scenario)
