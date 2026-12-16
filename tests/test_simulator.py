"""Virtual T3-BB inside Home Assistant: the integration's own commands talk to it over BACnet/IP like to a real panel,
and its programs run in T3000's interpreter."""
import asyncio
import contextlib
import socket
import struct
from types import SimpleNamespace

import pytest

import ha_harness as h

bws = h.bws
sim_mod = bws.t3000_sim
INST = 900077
pytestmark = pytest.mark.skipif(not sim_mod.ENGINE.is_file(), reason="T3000 engine not built")


def _free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def run(tmp_path, scenario, settle=0.0, **sim_conf):
    sim_mod.CODE_SETTLE_S = settle      # tests drive the scans right after a load
    port = _free_port()
    fake = SimpleNamespace(instance=INST, port=port)

    async def main():
        # a long scan period: the test drives the scans itself
        lab = await h.build(tmp_path, fake, t3000={"devices": {}, "simulators": {INST: {"port": port, "scan_ms": 10000, **sim_conf}}})
        try:
            return await scenario(lab, lab.data["simulators"].get(INST))
        finally:
            with contextlib.suppress(Exception):
                await lab.data["simulators"].stop()
            await lab.hass.async_stop(force=True)
    return asyncio.run(main())


async def values(lab, *points):
    r = (await lab.call("t3_point_values", instance=INST, points=list(points))).result
    return {k: v["value"] for k, v in r["values"].items()} if "values" in r else {k: v["value"] for k, v in r.items()}


async def scans(sim, n=3):
    for _ in range(n):
        await sim.scan(1000)


def test_listed_as_a_configured_controller(tmp_path):
    async def scenario(lab, sim):
        st = (await lab.call("sim_status")).result["simulators"]
        assert [s["instance"] for s in st] == [INST]
        assert st[0]["model"] == "T3-BB" and st[0]["engine"] is True and st[0]["physical_inputs"] == 32
        assert len(st[0]["outputs"]) == 24
        devs = (await lab.call("t3_devices")).result
        rows = devs["devices"] if isinstance(devs, dict) else devs
        assert any(d["instance"] == INST and d.get("direct") for d in rows)
        cfg = bws._t3_effective(lab.hass, INST)
        assert cfg["access"] == "full" and cfg["program_write_slots"] == list(range(1, 17))
    run(tmp_path, scenario)


def test_send_program_runs_and_follows_the_simulated_sensor(tmp_path):
    async def scenario(lab, sim):
        sheet = h.t3_sheet(source="IN1", target="VAR20", instance=INST)
        (await lab.call("save_draft", sheet=sheet, create=True)).result
        preview = (await lab.call("t3_send_preview", sheet=sheet)).result
        (await lab.call("t3_send_apply", token=preview["token"], sheet=sheet, start=True)).result
        assert sim.programs[0][bws.t3000_bacnet.ON_OFF_OFFSET] == 1
        (await lab.call("sim_control", instance=INST, action="set_input", input=1, value=55.5)).result
        await scans(sim)
        assert (await values(lab, "VAR20"))["VAR20"] == pytest.approx(55.5)
        sim.set_sensor(1, 61.25)
        await scans(sim)
        assert (await values(lab, "VAR20"))["VAR20"] == pytest.approx(61.25)
        listed = (await lab.call("t3_program_list", instance=INST)).result
        prog = next(p for p in listed["programs"] if p["program"] == 1)
        assert prog["on"] is True
        read = (await lab.call("t3_program_read", instance=INST, slot=1)).result
        assert "VAR20" in str(read)
        st = (await lab.call("sim_status", instance=INST)).result["simulators"][0]
        assert st["programs"][0]["running"] is True and st["programs"][0]["bytes"] > 0
        # stopping the program: values stay, no further scans change them
        r = await lab.call("t3_program_control", sheet_id=sheet["id"], action="stop", confirm="PROGRAM 1")
        assert r.ok, r.message
        await scans(sim, 1)
        sim.set_sensor(1, 10)
        await scans(sim)
        assert (await values(lab, "VAR20"))["VAR20"] == pytest.approx(61.25)
        assert not sim.status()["programs"][0]["running"]
    run(tmp_path, scenario)


def test_engine_scans_real_byte_code_with_manual_points_and_two_slots(tmp_path):
    tc = bws.t3000_toolchain

    async def scenario(lab, sim):
        a = tc.build("10 IF IN1 > 70 THEN VAR5 = 1 ELSE VAR5 = 0\r\n20 IF VAR5 > 0 THEN OUT1 = 1 ELSE OUT1 = 0\r\n"
                     "30 VAR3 = TIME-ON( VAR5 )\r\n")["code"]
        b = tc.build("10 IF IN1 > 0 THEN OUT13 = 50 ELSE OUT13 = 0\r\n")["code"]
        for slot, code in ((0, a), (1, b)):
            sim.code[slot][:] = code.ljust(bws.t3000_bacnet.CODE_SIZE, b"\0")
            sim.programs[slot][bws.t3000_bacnet.ON_OFF_OFFSET] = 1
        sim.set_sensor(1, 75)
        await scans(sim, 5)
        v = await values(lab, "OUT1", "OUT13", "VAR3", "VAR5")
        assert v["OUT1"] == 1 and v["OUT13"] == pytest.approx(50) and v["VAR5"] == 1 and v["VAR3"] >= 3
        # OUT1 in manual off: the program cannot drive it
        r = await lab.call("t3_point_config_write", instance=INST, category="OUT", index=1, changes={"auto_manual": "manual", "value": 0},
                           confirm="OUT1")
        assert r.ok, r.message
        await scans(sim, 2)
        assert (await values(lab, "OUT1"))["OUT1"] == 0
        r = await lab.call("t3_point_config_write", instance=INST, category="OUT", index=1, changes={"auto_manual": "auto"}, confirm="OUT1")
        assert r.ok, r.message
        await scans(sim, 2)
        assert (await values(lab, "OUT1"))["OUT1"] == 1
    run(tmp_path, scenario)


def test_open_sensor_raises_the_firmware_alarm_and_keeps_the_last_value(tmp_path):
    async def scenario(lab, sim):
        sim.set_sensor(6, 68.0)
        await scans(sim, 1)
        (await lab.call("sim_control", instance=INST, action="set_input", input=6, status="open")).result
        sim.set_sensor(6, 1.0)
        await scans(sim, 1)
        assert (await values(lab, "IN6"))["IN6"] == pytest.approx(68.0)
        alarms = (await lab.call("t3_alarms", instance=INST)).result
        items = alarms.get("alarms", alarms) if isinstance(alarms, dict) else alarms
        assert any("Open circuit on IN6" in a["message"] for a in items)
        cfg = (await lab.call("t3_point_config", instance=INST, category="IN", index=6)).result
        assert "'sensor_status': 'open'" in str(cfg)
    run(tmp_path, scenario)


def test_schedule_and_pid_follow_the_clock_and_the_loop(tmp_path):
    async def scenario(lab, sim):
        now = bws.t3000_sim.dt_util.now()
        day = now.weekday()
        times, flags = bytearray(144), bytearray([255] * 72)
        times[day * 16:day * 16 + 2] = bytes([0, 0])          # ON at 00:00
        flags[day * 8] = 1
        sim.tables[17][0], sim.tables[41][0] = times, flags
        await scans(sim, 1)
        assert sim.tables[5][0][30] == 1
        # PID 1: input IN2 (75), setpoint VAR1 = 70, reverse acting, band 10 -> P = -50 % -> output 0
        pid = sim.tables[4][0]
        pid[0:3] = bytes([1, 2, 0])
        pid[11:14] = bytes([0, 3, 0])
        struct.pack_into("<i", sim.tables[3][0], 30, 70000)
        sim.set_sensor(2, 75)
        await scans(sim, 2)
        assert struct.unpack_from("<i", pid, 7)[0] == 0
        sim.set_sensor(2, 65)          # 5 below setpoint -> P = +50 %
        await scans(sim, 2)
        assert 45000 <= struct.unpack_from("<i", pid, 7)[0] <= 60000
        pids = (await lab.call("t3_pids", instance=INST)).result
        assert "pids" in pids or pids
    run(tmp_path, scenario)


def test_programs_and_points_survive_a_restart_and_factory_reset_needs_confirmation(tmp_path):
    async def scenario(lab, sim):
        sim.code[3][:5] = b"\x01\x02\x03\x04\x05"
        struct.pack_into("<i", sim.tables[3][9], 30, 4242)
        await sim.stop()
        again = sim_mod.VirtualController(lab.hass, INST, {"port": _free_port(), "scan_ms": 10000})
        await again.start()
        try:
            assert bytes(again.code[3][:5]) == b"\x01\x02\x03\x04\x05"
            assert struct.unpack_from("<i", again.tables[3][9], 30)[0] == 4242
            lab.data["simulators"].sims[INST] = again
            r = await lab.call("sim_control", instance=INST, action="factory_reset")
            assert r.code == "invalid"
            r = await lab.call("sim_control", instance=INST, action="factory_reset", confirm="RESET")
            assert r.ok
            assert not any(again.code[3])
            r = await lab.call("sim_control", user=h.EDITOR, instance=INST, action="power_cycle")
            assert r.code == "unauthorized"
        finally:
            await again.stop()
    run(tmp_path, scenario)


def test_who_is_and_identity():
    s = sim_mod.VirtualController.__new__(sim_mod.VirtualController)
    s.instance, s.name, s.model = 1234, "SIM", "T3-BB"
    who = bytes([0x81, 0x0B, 0x00, 0x08, 0x01, 0x00, 0x10, 0x08])
    iam = s.handle_frame(who)
    assert iam and iam[6:9] == bytes([0x10, 0x00, 0xC4]) and struct.unpack(">I", iam[9:13])[0] & 0x3FFFFF == 1234
    ranged = bytes([0x81, 0x0B, 0x00, 0x0C, 0x01, 0x00, 0x10, 0x08, 0x09, 0x01, 0x19, 0x05])
    assert s.handle_frame(ranged) is None


def test_scan_loop_runs_by_itself_and_hvac_template_programs_run_without_errors(tmp_path):
    """Real time: the panel scans on its own; every HVAC package component loads and scans cleanly."""

    async def scenario(lab, sim):
        sheet = h.t3_sheet(source="IN3", target="VAR30", instance=INST)
        (await lab.call("save_draft", sheet=sheet, create=True)).result
        preview = (await lab.call("t3_send_preview", sheet=sheet)).result
        (await lab.call("t3_send_apply", token=preview["token"], sheet=sheet, start=True)).result
        sim.set_sensor(3, 42.0)
        for _ in range(40):
            await asyncio.sleep(0.1)
            if sim.scans >= 3 and (await values(lab, "VAR30"))["VAR30"] == pytest.approx(42.0):
                break
        assert sim.scans >= 3 and (await values(lab, "VAR30"))["VAR30"] == pytest.approx(42.0)
        # every HVAC package component, compiled for T3000, loads into a free slot and scans without a runtime error
        import test_hvac_package as hp
        built = 0
        for typ in hp.NEW:
            sheet, _ins, _outs = hp.component(typ)
            code = hp.compiled(sheet)
            sim.code[15][:] = code.ljust(bws.t3000_bacnet.CODE_SIZE, b"\0")
            sim.programs[15][bws.t3000_bacnet.ON_OFF_OFFSET] = 1
            before = sim.scans
            while sim.scans < before + 3:
                await asyncio.sleep(0.05)
            assert sim.status()["programs"][15]["running"], typ
            assert 16 not in sim.program_errors, f"{typ}: runtime error"
            built += 1
        return built
    assert run(tmp_path, scenario, scan_ms=100) > 0


def test_code_is_loaded_only_after_the_packets_settle_and_a_bad_program_does_not_stop_the_panel(tmp_path):
    tc = bws.t3000_toolchain

    async def scenario(lab, sim):
        good = tc.build("10 VAR7 = VAR7 + 1\r\n")["code"]
        sim.code[0][:] = good.ljust(bws.t3000_bacnet.CODE_SIZE, b"\0")
        sim.programs[0][bws.t3000_bacnet.ON_OFF_OFFSET] = 1
        sim._code_written[0] = __import__("time").monotonic()      # a packet just arrived
        await scans(sim, 2)
        assert not sim.status()["programs"][0]["running"]
        sim._code_written[0] = 0.0
        await scans(sim, 2)
        assert sim.status()["programs"][0]["running"]
        # slot 2 gets a program and the interpreter dies in that scan: it restarts without slot 2, slot 1 keeps scanning
        other = tc.build("10 VAR8 = 1\r\n")["code"]
        sim.code[1][:] = other.ljust(bws.t3000_bacnet.CODE_SIZE, b"\0")
        sim.programs[1][bws.t3000_bacnet.ON_OFF_OFFSET] = 1
        sim.engine.proc.kill()
        await sim.engine.proc.wait()
        with pytest.raises((ConnectionError, asyncio.TimeoutError)):
            await sim.scan(1000)
        await sim.recover_engine()
        st = sim.status()["programs"]
        assert "interpreter" in st[1]["error"] and not st[1]["running"]
        before = struct.unpack_from("<i", sim.tables[3][6], 30)[0]
        await scans(sim, 3)
        assert struct.unpack_from("<i", sim.tables[3][6], 30)[0] > before
        assert not sim.status()["programs"][1]["running"]
        # new code in slot 2: tried again
        sim.code[1][:] = tc.build("10 VAR8 = 2\r\n")["code"].ljust(bws.t3000_bacnet.CODE_SIZE, b"\0")
        await scans(sim, 2)
        assert sim.status()["programs"][1]["running"] and struct.unpack_from("<i", sim.tables[3][7], 30)[0] == 2000
    run(tmp_path, scenario, settle=2.0)


def test_running_program_reports_its_timers_like_a_real_panel(tmp_path):
    tc, imp = bws.t3000_toolchain, bws.t3000_import

    async def scenario(lab, sim):
        code = tc.build("10 IF IN1 > 70 THEN VAR5 = 1 ELSE VAR5 = 0\r\n20 IF TIME-ON( VAR5 ) >= 3 THEN OUT1 = 1 ELSE OUT1 = 0\r\n")["code"]
        sim.code[0][:] = code.ljust(bws.t3000_bacnet.CODE_SIZE, b"\0")
        written = bytes(sim.code[0])
        sim.programs[0][bws.t3000_bacnet.ON_OFF_OFFSET] = 1
        assert sim._code_area(0) == written                       # not running yet: exactly what was written
        sim.set_sensor(1, 75)
        await scans(sim, 8)
        st = (await lab.call("t3_program_state", instance=INST, slot=1)).result
        assert st["timers"]["VAR5"]["on"] is True and st["timers"]["VAR5"]["elapsed_s"] >= 3
        assert (await values(lab, "OUT1"))["OUT1"] == 1
        assert st["logic"] == imp.logic_digest(written)           # the timer state does not change the logic
        assert bytes(sim.code[0]) == written                      # and is not stored as program code
        sim.code[0][0:200] = bytes(200)                           # new code arriving reads back as written
        assert sim._code_area(0) == bytes(sim.code[0])
        sim.code[0][:] = written
        await sim.power_cycle()
        assert sim._code_area(0) == written
    run(tmp_path, scenario)


def test_make_editable_picks_free_work_variables(tmp_path):
    async def scenario(lab, sim):
        code = bws.t3000_toolchain.build("10 IF IN1 >= 78 THEN VAR125 = 1\r\n20 IF IN1 <= 74 THEN VAR125 = 0\r\n"
                                         "30 IF VAR125 > 0 THEN VAR126 = 1 ELSE VAR126 = 0\r\n"
                                         "40 IF VAR126 > 0 AND TIME-ON( VAR126 ) >= 10 THEN OUT1 = 1 ELSE OUT1 = 0\r\n")["code"]
        sim.code[0][:] = code.ljust(bws.t3000_bacnet.CODE_SIZE, b"\0")
        made = (await lab.call("t3_program_to_sheet", instance=INST, slot=1)).result
        copy = (await lab.call("t3_make_editable", sheet_id=made["sheet_id"], work_vars=[])).result
        assert copy["created"] and copy["work_auto"]
        assert not [i for i in copy["issues"] if i["severity"] == "error"]
        assert not {"VAR125", "VAR126"} & set(copy["work_vars"])
        assert copy["bytes"] and set(copy["writes"]) == {"OUT1", "VAR125", "VAR126"}
    run(tmp_path, scenario)
