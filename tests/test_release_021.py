"""0.21.0: the newest read decides what every page shows, and what an MCP request says before it is approved."""
import ha_harness as h
from custom_components.bas_wiresheet import project, verification as v
from custom_components.bas_wiresheet import t3000_bacnet as tb
from custom_components.bas_wiresheet import t3000_toolchain as tc
from custom_components.bas_wiresheet.mcp_tools import server
from test_readback import loaded, watch

MCP = {"mcp": {"enabled": True, "families": ["points"], "agent_users": [h.AGENT.id]}}


def seen(**kw):
    return {"at": 2000.0, "used": 90, "metadata": 81, "logic": "b", "on": True, "inconsistent": False, "source": "direct_read", **kw}


def test_the_newest_read_wins_in_both_directions():
    old = {"read_at": 1000.0, "used": 80, "metadata": 71, "logic": "a", "on": False, "inconsistent": False}
    assert v.newest(None) == {}
    now = v.newest({**old, "last_seen": seen()})
    assert (now["on"], now["used"], now["logic"], now["read_at"]) == (True, 90, "b", 2000.0)
    assert v.newest({**old, "read_at": 3000.0, "last_seen": seen()})["on"] is False  # a recovery after the direct read
    # a read that proves nothing hides nothing; an erased slot is a fact
    assert v.newest({**old, "last_seen": seen(used=0, metadata=None, logic="")})["used"] == 80
    assert v.newest({**old, "last_seen": seen(used=0, metadata=81, logic="", inconsistent=True)})["used"] == 80
    assert v.newest({**old, "last_seen": seen(used=0, metadata=0, logic="", on=False)})["used"] == 0


def test_the_tree_shows_a_program_started_after_it_was_recovered():
    code = tc.compile_source("10 VAR1 = 1\r\n20 END\r\n")
    copy = {"at": "2026-01-01T00:00:00+00:00", "used": len(code), "logic": "a", "source": "recovery", "code_hex": code.hex()}
    entry = {"read_at": 1000.0, "used": len(code), "metadata": 20, "logic": "a", "on": False, "versions": [copy]}

    def row(**last):
        return project.index_programs({"devices": {"5": {"1": {**entry, **({"last_seen": seen(**last)} if last else {})}}}}, {})[0]

    assert row()["on"] is False and row()["copy_current"]
    started = row(logic="a", used=len(code))
    assert started["on"] is True and started["copy_current"] and started["read_at"] == 2000.0
    newer = row(logic="b", used=90)
    assert newer["used"] == 90 and newer["copy_current"] is False and newer["copy_used"] == len(code) and newer["signals"]["writes"]


def test_start_and_stop_reach_the_tree_and_the_recovery_center(tmp_path):
    async def scenario(lab):
        await loaded(lab)
        await watch(lab)

        async def shown():
            tree = next(p for p in (await lab.call("project_get")).result["programs"] if p["slot"] == 1)
            rows = (await lab.call("recovery_status")).result
            rec = next(r for r in rows["programs"] if r["slot"] == 1)
            return tree["on"], rec["running"]

        assert await shown() == (True, True)
        for action, on in (("stop", False), ("start", True), ("stop", False)):
            r = await lab.call("t3_slot_control", instance=h.INSTANCE, slot=1, action=action, confirm="PROGRAM 1")
            assert r.ok, r
            assert await shown() == (on, on)

    h.run(tmp_path, scenario)


def test_a_name_that_locks_a_point_is_said_before_approval(tmp_path):
    async def scenario(lab):
        async def ask(index, **changes):
            return (await server.call_tool(lab.hass, h.AGENT.id, "configure_point", {"instance": h.INSTANCE, "category": "VAR", "index": index, "changes": changes}))

        writes = len(lab.controller.writes)
        assert (await ask(3, label="FANCMD"))["preview"]["warnings"] == []
        assert "protected point" in (await ask(3, label="FREEZE"))["preview"]["warnings"][0]
        lab.controller.tables[3][3][21:30] = b"SMOKE".ljust(9, b"\0")
        locked = await ask(4, label="FREE")
        assert "will be refused" in locked["preview"]["warnings"][0] and locked["preview"]["current"]["locked"]
        assert len(lab.controller.writes) == writes

        # the page of approvals never leaves out a request that waits
        for i in range(60):
            await ask(10 + i, label=f"L{i}")
        got = (await lab.call("mcp_approvals")).result
        assert got["pending"] == len([o for o in got["operations"] if o["status"] == "pending_approval"]) == 63

    h.run(tmp_path, scenario, extra_conf=MCP)


assert tb  # the simulator needs the protocol module loaded first
