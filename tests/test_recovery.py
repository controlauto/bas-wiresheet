"""Recover Last Good Program: a slot whose code the controller lost, on a simulated controller with made-up programs."""
import asyncio
import base64
import copy
import io
import json
import zipfile

import pytest

import ha_harness as h
from custom_components.bas_wiresheet import program_watch, readback, recovery, t3000_bacnet, t3000_import, t3000_toolchain
from custom_components.bas_wiresheet.mcp_tools import policy, server
from homeassistant.exceptions import HomeAssistantError

SOURCE = (h.ROOT / "tests" / "fixtures" / "recovery_program.txt").read_text().replace("\n", "\r\n")
OTHER = "10 IF IN7 > 50 THEN OUT5 = 1 ELSE OUT5 = 0\r\n20 END\r\n"
SEED = "10 VAR40 = 0\r\n20 END\r\n"
I = h.INSTANCE
MCP = {"mcp": {"enabled": True, "families": list(policy.FAMILIES), "agent_users": [h.AGENT.id]}}


@pytest.fixture(autouse=True)
def _fast(monkeypatch):
    monkeypatch.setattr(readback, "PAUSE_S", 0)


def full(code):
    return bytes(code).ljust(2000, b"\0")


def plant(lab, slot, source, on=True, text="Pump control"):
    """A program loaded some other way (T3000): code, name, size and ON in the controller."""
    code = t3000_toolchain.compile_source(source)
    code = code[:t3000_bacnet.code_used_length(full(code))]
    c, i = lab.controller, slot - 1
    c.code[i][:] = full(code)
    c.points[i][:21] = text.encode().ljust(21, b"\0")
    size = t3000_bacnet.run_size(len(code))
    c.points[i][t3000_bacnet.BYTES_OFFSET:t3000_bacnet.BYTES_OFFSET + 2] = size.to_bytes(2, "little")
    c.on[i] = on
    c.points[i][t3000_bacnet.ON_OFF_OFFSET] = int(on)
    return code


async def watch(lab):
    async def read(instance, fn):
        return await h.bws._t3_run(lab.hass, instance, h.bws._t3_require(lab.hass, instance), fn)
    return await lab.data["watch"].run([I], read, lab.repo.add_audit, "manual")


def lose(lab, slot=1):
    lab.controller.code[slot - 1][:] = bytes(2000)


def snapshot(lab):
    c = lab.controller
    return len(c.writes), len(c.point_writes), len(c.table_writes), [bytes(x) for x in c.code], copy.deepcopy(c.points)


async def row(lab, slot=1):
    return (await lab.call("recovery_status", instance=I, slot=slot)).result["programs"][0]


async def lost(lab, source=SOURCE, check=True):
    code = plant(lab, 1, source)
    await watch(lab)
    lose(lab)
    await watch(lab)
    if check:
        assert (await lab.call("t3_readback_check", instance=I, slot=1)).result["state"] == "code_lost"
    return code


async def preview(lab, **kw):
    return await lab.call("recovery_preview", instance=I, slot=1, **kw)


async def apply(lab, p, confirm="RECOVER PROGRAM 1", **kw):
    return await lab.call("recovery_apply", token=p["token"], confirm=confirm, **kw)


def test_01_normal_program_needs_no_recovery(tmp_path):
    async def scenario(lab):
        plant(lab, 1, SOURCE)
        await watch(lab)
        r = await row(lab)
        assert (r["state"], r["indicator"], r["available"], r["recovery"]) == ("verified", "green", False, "none")
        assert r["code_size"] == r["last_good"]["used"] and r["running"] is True and r["description"] == "Pump control"
        assert (await preview(lab)).code == "not_eligible"
    h.run(tmp_path, scenario)


def test_02_a_truly_empty_slot_is_not_recovered(tmp_path):
    async def scenario(lab):
        await watch(lab)
        assert (await lab.call("t3_readback_check", instance=I, slot=2)).result["state"] == "empty"
        r = await row(lab, 2)
        assert (r["state"], r["indicator"], r["available"]) == ("empty", "gray", False) and r["eligibility"]["code"] == "not_needed"
        assert not (await lab.call("recovery_preview", instance=I, slot=2)).ok
    h.run(tmp_path, scenario)


def test_03_metadata_without_code_is_inconsistent_until_checked(tmp_path):
    async def scenario(lab):
        code = await lost(lab, check=False)
        r = await row(lab)
        assert (r["state"], r["indicator"], r["available"]) == ("inconsistent", "orange", True)
        assert r["reported_size"] == len(code) - 9 and r["code_size"] == 0 and r["size_match"] is True and r["last_good_read_at"]
        assert r["eligibility"] == {"eligible": False, "code": "check_needed", "reason": r["eligibility"]["reason"]}
        assert (await preview(lab)).code == "not_eligible"
        writes = snapshot(lab)[:3]
        # the older tools say where to go instead of calling the slot empty
        res = await lab.call("t3_code_check", instance=I, slot=1, source=SOURCE)
        assert not res.ok and "Recover Last Good Program" in res.message
        assert snapshot(lab)[:3] == writes
    h.run(tmp_path, scenario)


def test_04_intermittent_communication_blocks_recovery(tmp_path, monkeypatch):
    async def scenario(lab):
        await lost(lab)
        assert (await row(lab))["eligibility"]["eligible"]
        real, n = readback.read_once, []

        def flaky(client, instance, slot):
            n.append(1)
            if len(n) == 2:
                raise t3000_bacnet.BacnetError("No reply")
            return real(client, instance, slot)

        monkeypatch.setattr(readback, "read_once", flaky)
        assert not (await lab.call("t3_readback_check", instance=I, slot=1)).ok
        r = await row(lab)  # the earlier good check does not survive a failed one
        assert r["eligibility"]["code"] == "unstable" and r["state"] == "inconsistent"
        assert (await preview(lab)).code == "not_eligible"

        def unstable(client, instance, slot):
            out = real(client, instance, slot)
            n.append(1)
            return {**out, "bytes": out["bytes"] + len(n) % 2}

        monkeypatch.setattr(readback, "read_once", unstable)
        assert (await lab.call("t3_readback_check", instance=I, slot=1)).result["state"] == "unstable"
        assert (await row(lab))["eligibility"]["code"] == "unstable" and not (await preview(lab)).ok
    h.run(tmp_path, scenario)


def test_05_three_blank_reads_make_it_recoverable(tmp_path):
    async def scenario(lab):
        await lost(lab)
        r = await row(lab)
        assert (r["state"], r["indicator"], r["recovery"]) == ("code_lost", "red", "available") and r["eligibility"]["eligible"]
        assert r["check"]["reads"] == 3 and not lab.controller.writes
    h.run(tmp_path, scenario)


def test_05b_an_old_check_says_nothing_about_a_new_loss(tmp_path):
    async def scenario(lab):
        await lost(lab)
        plant(lab, 1, SOURCE)  # loaded again with T3000, read, and lost again
        await watch(lab)
        assert (await row(lab))["state"] == "verified"
        lose(lab)
        await watch(lab)
        assert (await row(lab))["state"] == "inconsistent"
    h.run(tmp_path, scenario)


def test_06_a_damaged_copy_is_refused(tmp_path):
    async def scenario(lab):
        await lost(lab)
        v = lab.data["watch"].entry(I, 1)["versions"][0]
        good = v["code_hex"]
        for change, kind in (({"code_hex": good[:20] + ("00" if good[20:22] != "00" else "11") + good[22:]}, "corrupt"),
                             ({"code_hex": good[:-40]}, "incomplete"), ({"code_hex": "zz"}, "corrupt"), ({"logic": "0" * 64}, "corrupt"),
                             ({"code_hex": ""}, "empty")):
            keep = dict(v)
            v.update(change)
            lab.data["watch"]._inspected.clear()
            got = (await lab.call("recovery_versions", instance=I, slot=1)).result
            assert got["versions"][0]["kind"] == kind and got["recommended"] is None, change
            assert (await row(lab))["eligibility"]["code"] == "no_backup" and not (await preview(lab)).ok
            assert not (await preview(lab, version=got["versions"][0]["id"])).ok
            v.update(keep)
        assert not lab.controller.writes
    h.run(tmp_path, scenario)


@pytest.mark.parametrize("field, value", [("instance", I + 1), ("slot", 5)])
def test_07_08_a_copy_of_another_controller_or_slot_is_refused(tmp_path, field, value):
    async def scenario(lab):
        await lost(lab)
        v = lab.data["watch"].entry(I, 1)["versions"][0]
        assert (v["instance"], v["slot"]) == (I, 1) and len(v["sha256"]) == 64
        p = (await preview(lab)).result
        v[field] = value
        lab.data["watch"]._inspected.clear()
        assert (await lab.call("recovery_versions", instance=I, slot=1)).result["versions"][0]["kind"] == "foreign"
        assert (await apply(lab, p)).code == "preview_stale" and not (await preview(lab)).ok
        assert not lab.controller.writes
    h.run(tmp_path, scenario)


def test_07b_another_controller_at_the_address(tmp_path):
    async def scenario(lab):
        await lost(lab)
        p = (await preview(lab)).result
        lab.controller.instance = I + 5
        r = await apply(lab, p)
        assert not r.ok and "Nothing was written" in r.message and not lab.controller.writes
        assert not (await preview(lab)).ok
        rec = (await lab.call("recovery_result", instance=I)).result["recoveries"][0]
        assert rec["headline"] == "RECOVERY FAILED" and rec["written"] is False
    h.run(tmp_path, scenario)


def test_09_expiry_confirmation_and_who_may_apply(tmp_path, monkeypatch):
    async def scenario(lab):
        await lost(lab)
        p = (await preview(lab)).result
        assert p["confirm"] == "RECOVER PROGRAM 1"
        for wrong in ("", "PROGRAM 1", "REPLACE PROGRAM 1", "RECOVER PROGRAM 11"):
            assert (await apply(lab, p, confirm=wrong)).code == "confirm"
        assert (await apply(lab, p, user=h.EDITOR)).code == "plan_required"
        assert (await apply(lab, p, user=h.OPERATOR)).code == "unauthorized"
        assert (await apply(lab, p, session="llat")).code == "unauthorized"  # an access token is not a person
        lab.data["t3_recovery"][p["token"]]["expires"] = 0
        assert (await apply(lab, p)).code == "plan_required"
        assert not (await lab.call("recovery_preview", user=h.OPERATOR, instance=I, slot=1)).ok
        p = (await preview(lab)).result
        monkeypatch.setattr(readback, "TTL_S", 0)  # the Check Readback behind the preview expired
        assert (await apply(lab, p)).code == "preview_stale"
        assert (await row(lab))["eligibility"]["code"] == "check_expired"
        assert not lab.controller.writes and not lab.controller.point_writes
    h.run(tmp_path, scenario)


def test_10_a_change_after_the_preview_voids_it(tmp_path):
    async def scenario(lab):
        await lost(lab)
        p = (await preview(lab)).result
        plant(lab, 1, OTHER)  # someone loaded a program with T3000 meanwhile
        kept = bytes(lab.controller.code[0])
        r = await apply(lab, p)
        assert not r.ok and "Nothing was written" in r.message
        assert not lab.controller.writes and bytes(lab.controller.code[0]) == kept
        assert (await apply(lab, p)).code == "plan_required"  # used once
        # only the record changed
        lose(lab)
        await lab.call("t3_readback_check", instance=I, slot=1)
        p = (await preview(lab)).result
        lab.controller.points[0][30] ^= 1
        assert not (await apply(lab, p)).ok and not lab.controller.writes
    h.run(tmp_path, scenario)


def running(code):
    """The same program after days of running: INTERVAL countdown, timer states and counts and locals rewritten."""
    out, base = bytearray(code), code[0] | code[1] << 8
    for at in t3000_import._interval_countdowns(full(code), base):
        out[at:at + 4] = b"\x11\x22\x33\x04"
    pos = 2 + base + 3
    for at in t3000_import._locals(full(code)):
        out[pos + 2 + at:pos + 2 + at + 4] = (7000).to_bytes(4, "little")
    pos += 2 + (code[pos] | code[pos + 1] << 8)
    for key in t3000_import._timer_table(full(code)):
        out[pos + 2 + key - 1:pos + 2 + key + 4] = b"\x01" + (90_000_000).to_bytes(4, "little")
    return bytes(out)


@pytest.mark.parametrize("text", [
    "IF INTERVAL( 00:00:10 ) THEN TICK = 1",                                                      # 11
    "IF VAR12 = 0 AND TIME-OFF( VAR12 ) >= VAR13 * 60 THEN VAR14 = 1",                            # 12, 13
    "IF TIME-ON( IN3 ) > VAR15 THEN VAR16 = 1", "IF TIME-ON( IN4 ) > 00:05:00 THEN VAR14 = 0",    # 12, 13
    "IF VAR14 = 1 AND VAR16 = 0 THEN OUT3 = 1 ELSE OUT3 = 0", "OUT14 = ( VAR17 + IN5 ) / 2",      # 14
])
def test_11_to_14_instructions_survive_exactly(tmp_path, text):
    async def scenario(lab):
        code = plant(lab, 1, SOURCE)
        lived = running(code)
        assert lived != code and t3000_import.logic_digest(full(lived)) == t3000_import.logic_digest(full(code))
        lab.controller.code[0][:] = full(lived)
        await watch(lab)
        lose(lab)
        await lab.call("t3_readback_check", instance=I, slot=1)
        p = (await preview(lab)).result
        squeeze = lambda s: "".join(s.split())  # noqa: E731
        assert squeeze(text) in squeeze(p["version"]["listing"])
        assert p["ok"] and p["outputs"] == ["OUT14", "OUT3"] and p["variables"] == ["VAR11", "VAR14", "VAR16"]
        assert p["dynamic"]["timers"] == 3 and p["dynamic"]["locals"] == ["TICK"] and p["dynamic"]["bytes_reset"] > 0
        assert {c["key"] for c in p["checks"]} >= {"source", "compile", "round_trip", "instructions", "memory", "size", "model", "slot", "locks"}
        assert (await apply(lab, p)).ok
        got = bytes(lab.controller.code[0])
        assert squeeze(text) in squeeze(t3000_toolchain.decompile(got))
        assert got[:len(code)] == code  # as after a first load: no delay starts already elapsed
    h.run(tmp_path, scenario)


def test_15_recovery_and_verification(tmp_path):
    async def scenario(lab):
        lab.controller.runtime_state = True
        plant(lab, 9, OTHER)
        code = await lost(lab)
        before = snapshot(lab)
        p = (await preview(lab)).result
        assert snapshot(lab)[:4] == before[:4]
        assert p["before"]["code"] == 0 and p["before"]["on"] and p["after"]["on"] is False and p["after"]["code"] == len(code)
        r = (await apply(lab, p)).result
        rec = r["recovery"]
        assert rec["headline"] == "RECOVERY VERIFIED" and [c["result"] for c in rec["checks"]] == ["pass"] * 5
        assert not lab.controller.on[0] and bytes(lab.controller.code[0]) == full(code)  # stopped until someone starts it
        s = await row(lab)
        assert (s["state"], s["recovery"], s["available"], s["running"]) == ("verified", "verified", False, False)
        # Program Watch, the project tree and the history follow
        tree = next(x for x in (await lab.call("project_get")).result["programs"] if x["slot"] == 1)
        assert tree["verification"]["state"] == "verified"
        assert (await watch(lab))["external"] == 0 and len(lab.data["watch"].entry(I, 1)["versions"]) == 1
        audit = [a for a in lab.repo.audit() if a["action"] == "program_recovery"]
        assert len(audit) == 1 and audit[0]["ok"] and audit[0]["by"] == "Admin"
        saved = lab.repo.recoveries(I, 1)[0]
        assert saved["source"]["logic"] == r["recovery"]["source"]["logic"] and saved["previous_status_hex"] and saved["status"] == "verified"
        # starting it is a separate action
        assert (await lab.call("t3_slot_control", instance=I, slot=1, action="start")).ok and lab.controller.on[0]
    h.run(tmp_path, scenario)


def test_16_failed_writes_and_failed_verification(tmp_path, monkeypatch):
    async def scenario(lab):
        await lost(lab)
        p = (await preview(lab)).result
        lab.controller.corrupt_write_once = True  # the readback of the transfer sees it and puts the slot back as it was
        r = (await apply(lab, p)).result
        assert r["recovery"]["headline"] == "RECOVERY FAILED" and r["transfer"] == "restored"
        s = await row(lab)
        assert s["recovery"] == "failed" and s["state"] != "verified" and s["available"]
        assert len(lab.data["watch"].entry(I, 1)["versions"]) == 1

        await lab.call("t3_readback_check", instance=I, slot=1)
        p = (await preview(lab)).result
        real = recovery.verify_written

        def lost_again(client, *a):
            lose(lab)
            return real(client, *a)

        monkeypatch.setattr(recovery, "verify_written", lost_again)
        r = (await apply(lab, p)).result
        assert r["recovery"]["headline"] == "STATE UNKNOWN" and not r["ok"] and not lab.controller.on[0]
        assert {c["key"]: c["result"] for c in r["recovery"]["checks"]}["code"] == "fail"
        assert (await row(lab))["recovery"] == "failed" and (await row(lab))["state"] != "verified"

        def silent(*a):
            raise t3000_bacnet.BacnetError("No reply")

        monkeypatch.setattr(recovery, "verify_written", silent)
        await lab.call("t3_readback_check", instance=I, slot=1)
        p = (await preview(lab)).result
        assert (await apply(lab, p)).result["recovery"]["headline"] == "STATE UNKNOWN" and not lab.controller.on[0]
    h.run(tmp_path, scenario)


def test_17_nothing_else_is_written(tmp_path):
    async def scenario(lab):
        plant(lab, 2, OTHER)
        plant(lab, 15, SOURCE, text="Alarms")
        await lost(lab)
        before = snapshot(lab)
        tables = copy.deepcopy(lab.controller.tables)
        p = (await preview(lab)).result
        assert (await apply(lab, p)).ok
        after = snapshot(lab)
        assert {s for s, _packet in lab.controller.writes} == {0} and after[2] == before[2] == 0  # no table: points, schedules, PID, network, alarms
        assert after[3][1:] == before[3][1:] and after[4][1:] == before[4][1:] and lab.controller.tables == tables
        assert lab.controller.on[1] and lab.controller.on[14]
    h.run(tmp_path, scenario)


def test_18_a_seed_program_is_never_the_recovery(tmp_path):
    async def scenario(lab):
        code = plant(lab, 1, SOURCE)
        await watch(lab)
        await lab.repo.add_program_backup(f"t3000:{I}:1", {"saved_at": "2020-01-01T00:00:00+00:00", "by": "Admin", "code_hex": full(t3000_toolchain.compile_source(SEED)).hex(),
                                                             "status_hex": "00"})
        plant(lab, 1, SEED)  # and one that Program Watch itself read later
        await watch(lab)
        lose(lab)
        lab.controller.points[0][t3000_bacnet.BYTES_OFFSET:t3000_bacnet.BYTES_OFFSET + 2] = (len(code) - 9).to_bytes(2, "little")
        await watch(lab)
        await lab.call("t3_readback_check", instance=I, slot=1)
        got = (await lab.call("recovery_versions", instance=I, slot=1)).result
        assert [v["kind"] for v in got["versions"]] == ["seed", "complete", "seed"] and got["recommended"] == got["versions"][1]["id"]
        assert len(got["records"]["seed_programs"]) == 2 and got["records"]["last_good_copy"]["used"] == len(code)
        for v in (got["versions"][0], got["versions"][2]):
            assert not (await preview(lab, version=v["id"])).ok
        assert (await preview(lab)).result["version"]["kind"] == "complete"
        # with nothing but seeds there is no recovery
        lab.data["watch"].entry(I, 1)["versions"] = [x for x in lab.data["watch"].entry(I, 1)["versions"] if x["used"] < 60]
        assert (await row(lab))["eligibility"]["code"] == "no_backup"
        r = await lab.call("t3_code_restore", instance=I, slot=1, confirm="PROGRAM 1")
        assert not r.ok and "Recover Last Good Program" in r.message and not lab.controller.writes
    h.run(tmp_path, scenario)


def test_19_the_last_good_copy_outlives_everything(tmp_path):
    async def scenario(lab):
        code = await lost(lab)
        for _ in range(3):
            await watch(lab)
        assert len(lab.data["watch"].entry(I, 1)["versions"]) == 1
        # old records: an "erased" that never compared the size, then a full history of placeholders
        e = lab.data["watch"].entry(I, 1)
        e["versions"].append({"at": "2020-01-02T00:00:00+00:00", "used": 0, "logic": "", "code_hex": "", "source": "outside the panel"})
        e.update(used=0, logic="")
        z = await lab.call("program_export", instance=I)
        with zipfile.ZipFile(io.BytesIO(base64.b64decode(z.result["zip_b64"]))) as f:
            assert "PRG01.txt" in f.namelist()
            meta = json.loads(f.read("programs.json"))["programs"][0]
            assert meta["bytes"] == len(code) and meta["code_missing_in_controller"] and "returned no code for programs 1" in f.read("README.txt").decode()
        x = (await lab.call("recovery_export", instance=I, slot=1)).result
        with zipfile.ZipFile(io.BytesIO(base64.b64decode(x["zip_b64"]))) as f:
            assert x["copies"] == 1 and f.read("PRG01/last-good.bin") == code and b"TIME-OFF" in f.read("PRG01/last-good.txt")
            assert json.loads(f.read("recovery.json"))["programs"][0]["copies"][0]["sha256"]
        seed = t3000_toolchain.compile_source(SEED)
        rows = [e["versions"][0]] + [program_watch._version(I, 1, seed, str(n), 9, "outside the panel") for n in range(30)]
        program_watch._trim(rows)
        assert len(rows) == program_watch.MAX_VERSIONS and rows[0]["used"] == len(code)
    h.run(tmp_path, scenario)


def test_20_a_restart_with_a_recovery_pending_or_running(tmp_path):
    kept = {}

    async def first(lab):
        kept["code"] = await lost(lab)
        kept["preview"] = (await preview(lab)).result
        rid = await lab.repo.begin_recovery({"by": "Admin", "instance": I, "slot": 1, "source": {}, "previous_status_hex": "00"})
        await lab.repo.begin_transfer({"target": f"t3000:{I}:1", "sheet_id": None, "rev": None, "content": None, "sha256": "x", "logic": "x", "by": "Admin", "backup": {}})
        kept["id"] = rid

    async def second(lab):
        plant(lab, 1, SOURCE)
        lose(lab)
        assert (await apply(lab, kept["preview"])).code == "plan_required"
        rec = (await lab.call("recovery_result", recovery_id=kept["id"])).result["recoveries"][0]
        assert rec["headline"] == "STATE UNKNOWN" and not lab.repo.pending_transfers()
        r = await row(lab)  # the copy is still there, and nothing goes on without a new check
        assert r["available"] and not r["eligibility"]["eligible"] and r["recovery"] == "failed"
        assert not lab.controller.writes
        await lab.call("t3_readback_check", instance=I, slot=1)
        assert (await apply(lab, (await preview(lab)).result)).result["recovery"]["status"] == "verified"
        assert (await row(lab))["recovery"] == "verified"

    h.run(tmp_path, first)
    h.run(tmp_path, second)


def test_mcp_prepares_and_never_applies(tmp_path):
    async def scenario(lab):
        async def tool(name, user=h.AGENT, **kw):
            return await server.call_tool(lab.hass, user.id, name, kw)

        await lost(lab, check=False)
        assert (await tool("get_recovery_status", instance=I, slot=1))["programs"][0]["state"] == "inconsistent"
        assert (await tool("check_program_readback", instance=I, slot=1))["program"]["state"] == "code_lost"
        assert (await tool("list_recovery_versions", instance=I, slot=1))["recommended"]
        assert (await tool("validate_recovery", instance=I, slot=1))["ok"]
        p = await tool("preview_program_recovery", instance=I, slot=1)
        assert "token" not in p and "Only an operator" in p["next"] and not lab.data.get("t3_recovery")
        assert any(a["action"] == "recovery_prepared" for a in lab.repo.audit())
        with pytest.raises(HomeAssistantError, match="Unknown tool"):
            await tool("recovery_apply", token="x", confirm="RECOVER PROGRAM 1")
        mine = (await preview(lab, user=h.EDITOR)).result  # an agent cannot use a person's preview in the panel either
        assert (await apply(lab, mine, user=h.AGENT)).code == "unauthorized"
        from custom_components.bas_wiresheet.mcp_tools import bridge
        with policy.acting_through_mcp(), pytest.raises(bridge.CommandError, match="MCP agent cannot"):
            await bridge.command(lab.hass, h.ADMIN, "recovery_apply", token=mine["token"], confirm="RECOVER PROGRAM 1")
        assert not lab.controller.writes
        assert (await apply(lab, mine, user=h.EDITOR)).ok
        assert (await tool("get_recovery_result", instance=I, slot=1))["recoveries"][0]["status"] == "verified"
    h.run(tmp_path, scenario, extra_conf=MCP)


def test_slot_and_equipment_restrictions_hold(tmp_path):
    async def scenario(lab):
        await lost(lab)
        dev = lab.data["conf"]["t3000"]["devices"][I]
        dev.update(access="restricted", program_write_slots=[2])
        assert (await row(lab))["eligibility"]["code"] == "slot_locked" and not (await preview(lab)).ok
        dev.update(access="full")
        p = (await preview(lab)).result
        from custom_components.bas_wiresheet import t3000_policy
        t3000_policy.set_site_patterns([{"name": "Pump under commissioning", "pattern": "pump control"}])
        try:
            assert (await preview(lab)).code == "not_valid"
            r = await apply(lab, p)
            assert not r.ok and "commissioning" in r.message and not lab.controller.writes
        finally:
            t3000_policy.set_site_patterns([])
    h.run(tmp_path, scenario)


@pytest.mark.parametrize("source, seed", [(SEED, True), ("10 REM prepared\r\n20 VAR1 = 0\r\n30 VAR2 = 5\r\n40 END\r\n", True), ("10 END\r\n", True),
                                          ("10 OUT1 = IN1\r\n20 END\r\n", False), (OTHER, False), (SOURCE, False)])
def test_seed_detection(source, seed):
    assert recovery.is_seed(source) is seed


def test_fresh_image_equals_what_the_compiler_makes():
    for source in (SOURCE, OTHER, SEED):
        code = t3000_toolchain.compile_source(source)
        used = t3000_bacnet.code_used_length(full(code))
        assert t3000_import.fresh_image(full(running(code[:used]))) == code[:used]
