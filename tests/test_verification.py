"""One verification state for a slot, whoever read it last."""
import time

import ha_harness as h
from custom_components.bas_wiresheet import readback, t3000_bacnet, verification as v
from test_readback import TGT, loaded, watch

NOW = 1_800_000_000_000.0
HOUR = 3_600_000


def entry(**kw):
    return {"used": 0, "on": True, "read_at": NOW - HOUR, "logic": "", "versions": [], **kw}


def slot(**kw):
    return {"ts": (NOW - 60_000) / 1000, "on": True, "logic": None, "used": 0, **kw}


def state(*args, **kw):
    r = v.assess(*args, now_ms=NOW, **kw)
    return r["state"], r["blocked"]


def test_every_state():
    good = entry(used=100, logic="a", metadata=91, versions=[{"logic": "a", "source": "first read"}])
    assert state(None) == (v.UNKNOWN, False)
    assert state(good) == (v.VERIFIED, False)
    assert state(entry(metadata=0)) == (v.EMPTY, False)
    assert state(entry()) == (v.UNVERIFIED, False)  # a record that never compared the size proves nothing
    assert state(entry(metadata=1407)) == (v.INCONSISTENT, True)
    assert state({**good, "read_at": NOW - 60 * HOUR}) == (v.STALE, False)
    assert state(good, None, {"ok": False, "at": NOW, "error": "timeout"}) == (v.COMM_ERROR, False)
    outside = {**good, "versions": [{"logic": "z", "source": "first read"}, {"logic": "a", "source": "outside the panel"}]}
    assert state(outside) == (v.EXTERNAL, False)
    assert state({**outside, "accepted": "a"}) == (v.VERIFIED, False)
    assert state(good, slot(logic="b", used=90)) == (v.EXTERNAL, False)  # a direct read found another program
    assert "not stored yet" in v.assess(good, slot(logic="b", used=90), now_ms=NOW, by_panel=lambda logic: True)["reason"]
    assert "matches the stored copy" in v.assess(good, now_ms=NOW)["reason"]
    assert state(good, slot(logic="b", used=90), by_panel=lambda logic: logic == "b") == (v.VERIFIED, False)


def test_the_newest_read_decides_and_an_old_record_does_not_hide_it():
    old = entry(versions=[{"logic": "a", "used": 1416, "source": "panel", "code_hex": "00"}, {"logic": "", "used": 0, "source": "outside the panel"}])
    assert state(old, slot(inconsistent=True, metadata=1407)) == (v.INCONSISTENT, True)
    # a failed read afterwards does not release the slot
    assert state(old, slot(inconsistent=True, metadata=1407), {"ok": False, "at": NOW, "error": "timeout"}) == (v.COMM_ERROR, True)
    # neither does a nightly record without the size
    assert state({**old, "read_at": NOW}, slot(inconsistent=True, metadata=1407)) == (v.INCONSISTENT, True)
    # a proven read does
    assert state(entry(read_at=NOW, used=10, logic="a", metadata=1), slot(inconsistent=True, metadata=1407)) == (v.VERIFIED, False)


def test_watch_tree_list_and_sheets_agree_after_a_direct_read(tmp_path, monkeypatch):
    """The case found on site: the nightly record was made before sizes were compared and said "current, not inconsistent"."""
    async def scenario(lab):
        await loaded(lab)
        await watch(lab)
        row = lab.data["watch"].data["devices"][str(h.INSTANCE)]["1"]
        good = row["logic"]
        # a record written by 0.18: the lost code was stored as an erased program, without the size
        row["versions"].append({"at": "2026-01-01T00:00:00+00:00", "used": 0, "logic": "", "code_hex": "", "source": "outside the panel"})
        row.update({"used": 0, "logic": ""})
        row.pop("metadata"), row.pop("inconsistent"), row.pop("last_seen", None)
        lab.repo._data["slot_state"].pop(TGT)
        lab.controller.code[0][:] = bytes(2000)

        async def everywhere():
            w = next(p for p in (await lab.call("program_watch_status")).result["programs"] if p["slot"] == 1)
            t = next(p for p in (await lab.call("project_get")).result["programs"] if p["slot"] == 1)
            l = (await lab.call("t3_program_list", instance=h.INSTANCE)).result["programs"][0]
            return w, t, l

        w, t, l = await everywhere()
        assert {x["verification"]["state"] for x in (w, t, l)} == {v.UNVERIFIED} and w["versions"][-1]["unproven"]
        assert (await lab.call("t3_program_read", instance=h.INSTANCE, slot=1)).result["verification"]["state"] == v.INCONSISTENT
        w, t, l = await everywhere()
        assert {x["verification"]["state"] for x in (w, t, l)} == {v.INCONSISTENT}
        assert w["inconsistent"] and w["metadata"] and w["last_good"]["logic"] == good and t["readback"] == "inconsistent"
        sheet = next(s for s in (await lab.call("list")).result["sheets"] if s["id"] == "prog-a")["slots"][0]["verified"]
        assert sheet["inconsistent"] and sheet["last_good"]["matches"]  # taken from the stored copies

        # Live Monitoring reads the slot too: it used to clear the mark
        assert (await lab.call("t3_program_state", instance=h.INSTANCE, slot=1)).result["readback"] == "inconsistent"
        assert lab.repo.slot_states()[TGT]["inconsistent"] and (await everywhere())[0]["inconsistent"]
        # nothing was erased from the history
        assert [x["used"] > 0 for x in row["versions"]] == [True, False]

    h.run(tmp_path, scenario)


def test_nothing_replaces_or_erases_a_slot_whose_code_is_missing(tmp_path, monkeypatch):
    monkeypatch.setattr(readback, "PAUSE_S", 0)

    async def scenario(lab):
        await loaded(lab)
        await watch(lab)
        (await lab.call("t3_slot_control", instance=h.INSTANCE, slot=1, action="stop", confirm="PROGRAM 1")).result
        lab.controller.code[0][:] = bytes(2000)
        writes = len(lab.controller.writes)
        for _ in range(2):  # before and after a controlled check
            r = await lab.call("t3_upload_plan", sheet_id="prog-a", revision=1, allow_replace=True)
            assert not r.ok and "Inconsistent readback" in r.message
            (await lab.call("t3_readback_check", instance=h.INSTANCE, slot=1)).result
        assert len(lab.controller.writes) == writes
        lab.data["t3_code_lost"].clear()
        r = await lab.call("t3_slot_control", instance=h.INSTANCE, slot=1, action="remove", confirm="PROGRAM 1")
        assert not r.ok and "nothing is erased" in r.message and len(lab.controller.writes) == writes

    h.run(tmp_path, scenario)


def test_variables_of_a_missing_program_are_not_free(tmp_path):
    async def scenario(lab):
        import custom_components.bas_wiresheet as bws
        await loaded(lab)
        await watch(lab)
        w = lab.data["watch"]
        status = {"bytes": 50, "on": True}
        listings = bws._known_listings(w, h.INSTANCE, [(status, bytes(2000))])
        assert "VAR20" in listings[0]
        try:
            bws._known_listings(w, h.INSTANCE, [({"bytes": 0, "on": True}, bytes(2000)), (status, bytes(2000))])
        except t3000_bacnet.UploadRefused as err:
            assert "not known" in str(err)
        else:
            raise AssertionError("a program without any copy must stop the search")

    h.run(tmp_path, scenario)


def test_an_outside_change_is_marked_until_it_is_accepted(tmp_path):
    async def scenario(lab):
        await loaded(lab)
        await watch(lab)
        sheet = h.t3_sheet(sid="other", slot=2, target="VAR21")
        (await lab.call("save_draft", sheet=sheet, create=True)).result
        p = (await lab.call("t3_send_preview", sheet=sheet)).result
        (await lab.call("t3_send_apply", token=p["token"], sheet=sheet, start=True)).result
        time.sleep(0.01)
        lab.controller.code[0][:], lab.controller.points[0][:] = lab.controller.code[1], lab.controller.points[1]  # someone else loads slot 1
        r = (await lab.call("t3_program_read", instance=h.INSTANCE, slot=1)).result
        assert r["verification"]["state"] == v.EXTERNAL
        await watch(lab)
        get = lambda: lab.data["watch"].verification(h.INSTANCE, 1, lab.repo.slot_states()[TGT])["state"]  # noqa: E731
        assert get() == v.EXTERNAL
        assert not (await lab.call("program_accept", user=h.OPERATOR, instance=h.INSTANCE, slot=1)).ok
        assert (await lab.call("program_accept", instance=h.INSTANCE, slot=1)).ok and get() == v.VERIFIED

    h.run(tmp_path, scenario)


def test_start_and_stop_from_the_panel_are_not_outside_changes(tmp_path):
    async def scenario(lab):
        await loaded(lab)
        await watch(lab)
        for action in ("stop", "start"):
            (await lab.call("t3_slot_control", instance=h.INSTANCE, slot=1, action=action, confirm="PROGRAM 1")).result
            assert lab.data["watch"].verification(h.INSTANCE, 1, lab.repo.slot_states()[TGT])["state"] == v.VERIFIED

    h.run(tmp_path, scenario)
