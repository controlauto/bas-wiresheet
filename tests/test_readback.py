"""An empty answer with a program size in the slot record: never an empty slot, never a reason to replace anything."""
import asyncio

import ha_harness as h
from custom_components.bas_wiresheet import readback, t3000_bacnet


def test_classification():
    code = b"\x10\x00\x01" + b"\x00" * 1997
    assert readback.classify(0, bytes(2000)) == "empty" and readback.classify(1407, bytes(2000)) == "inconsistent"
    assert readback.classify(0, b"\xff" * 2000) == "inconsistent"
    assert readback.classify(16, code) == ("populated" if t3000_bacnet.code_used_length(code) else "inconsistent")


def one(state, size=1407, logic=None, blank=True):
    return {"state": state, "bytes": size, "logic": logic, "blank": blank, "used": 0, "on": True, "status_hex": "00"}


def test_verdict_needs_every_read_to_agree():
    assert readback.verdict([one("inconsistent")] * 3)["state"] == "code_lost"
    assert readback.verdict([one("inconsistent"), one("populated", logic="a"), one("populated", logic="a")])["state"] == "unstable"
    assert readback.verdict([one("inconsistent", blank=False)] * 3)["state"] == "inconsistent"
    assert readback.verdict([one("empty", 0)] * 3)["state"] == "empty"


TGT = f"t3000:{h.INSTANCE}:1"


async def loaded(lab):
    sheet = h.t3_sheet()
    (await lab.call("save_draft", sheet=sheet, create=True)).result
    p = (await lab.call("t3_send_preview", sheet=sheet)).result
    (await lab.call("t3_send_apply", token=p["token"], sheet=sheet, start=True)).result
    return sheet


async def watch(lab):
    async def audit(entry):
        await lab.repo.add_audit(entry)

    async def read(instance, fn):
        return await bws_read(lab, instance, fn)
    return await lab.data["watch"].run([h.INSTANCE], read, audit, "manual")


async def bws_read(lab, instance, fn):
    import custom_components.bas_wiresheet as bws
    return await bws._t3_run(lab.hass, instance, bws._t3_require(lab.hass, instance), fn)


def test_lost_code_is_reported_and_never_treated_as_an_empty_slot(tmp_path, monkeypatch):
    monkeypatch.setattr(readback, "PAUSE_S", 0)

    async def scenario(lab):
        sheet = await loaded(lab)
        await watch(lab)
        good = lab.repo.slot_states()[TGT]["logic"]
        assert good
        saved = bytes(lab.controller.code[0])
        lab.controller.code[0][:] = bytes(2000)  # the record still gives the size and ON
        read = (await lab.call("t3_program_read", instance=h.INSTANCE, slot=1)).result
        assert read["readback"] == "inconsistent" and read["status"]["bytes"] > 0 and "not treated as empty" in read["message"]
        assert bytes.fromhex(read["last_good"]["code_hex"]) == saved[:len(read["last_good"]["code_hex"]) // 2]
        state = lab.repo.slot_states()[TGT]
        assert state["inconsistent"] and state["last_good"]["logic"] == good
        row = next(s for s in (await lab.call("list")).result["sheets"] if s["id"] == "prog-a")["slots"][0]
        assert row["verified"]["inconsistent"] and not row["verified"]["empty"] and row["verified"]["last_good"]["matches"]

        # Program Watch: told once, the last good copy and its history stay
        first, second = await watch(lab), await watch(lab)
        assert first["inconsistent"] == 1 and "inconsistent" not in second
        assert first["changes"] == second["changes"] == 0
        slot = lab.data["watch"].data["devices"][str(h.INSTANCE)]["1"]
        assert slot["logic"] == good and slot["used"] and slot["inconsistent"]
        assert sum(a["action"] == "readback_inconsistent" for a in lab.repo.audit()) == 1

        # nothing is reconciled or loaded from it
        assert (await lab.call("t3_reconcile_preview", instance=h.INSTANCE, slot=1)).code == "inconsistent_readback"
        writes = len(lab.controller.writes)
        p = await lab.call("t3_send_preview", sheet=sheet)
        r = await lab.call("t3_send_apply", token=p["result"]["token"], sheet=sheet, start=True) if "result" in p else p
        assert not r.ok and "Check Readback" in r.message, r
        assert len(lab.controller.writes) == writes

        # a controlled check settles it; only then the program can be sent again
        check = (await lab.call("t3_readback_check", instance=h.INSTANCE, slot=1)).result
        assert check["state"] == "code_lost" and len(check["reads"]) == readback.READS
        assert lab.repo.slot_states()[TGT]["inconsistent"]  # still not "empty": the program is missing
        p = (await lab.call("t3_send_preview", sheet=sheet)).result
        assert p["confirm"] == "REPLACE PROGRAM 1"  # the code is missing, not the slot empty: replaced knowingly or not at all
        r = await lab.call("t3_send_apply", token=p["token"], sheet=sheet, start=True)
        assert r.code == "confirm" and len(lab.controller.writes) == writes
        p = (await lab.call("t3_send_preview", sheet=sheet)).result
        r = (await lab.call("t3_send_apply", token=p["token"], sheet=sheet, start=True, confirm=p["confirm"])).result
        assert r["transfer"] == "verified" and bytes(lab.controller.code[0]) == saved
        assert not lab.repo.slot_states()[TGT].get("inconsistent")
        assert (await lab.call("t3_program_read", instance=h.INSTANCE, slot=1)).result["readback"] == "populated"
        await watch(lab)
        assert not lab.data["watch"].data["devices"][str(h.INSTANCE)]["1"]["inconsistent"]

    h.run(tmp_path, scenario)


def test_a_check_needs_an_editor_and_expires(tmp_path, monkeypatch):
    monkeypatch.setattr(readback, "PAUSE_S", 0)

    async def scenario(lab):
        sheet = await loaded(lab)
        lab.controller.code[0][:] = bytes(2000)
        assert not (await lab.call("t3_readback_check", user=h.OPERATOR, instance=h.INSTANCE, slot=1)).ok
        assert (await lab.call("t3_readback_check", instance=h.INSTANCE, slot=1)).result["state"] == "code_lost"
        monkeypatch.setattr(readback, "TTL_S", 0)
        await asyncio.sleep(0.01)
        p = await lab.call("t3_send_preview", sheet=sheet)
        r = await lab.call("t3_send_apply", token=p["result"]["token"], sheet=sheet, start=True) if "result" in p else p
        assert not r.ok

    h.run(tmp_path, scenario)
