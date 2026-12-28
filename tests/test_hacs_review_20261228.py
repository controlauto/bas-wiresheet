"""HACS regressions: readback rendering and stored sequence metadata."""
import threading
from unittest.mock import Mock

import pytest
import ha_harness as h
from custom_components.bas_wiresheet import program_watch, readback

GOOD = {"at": 123, "used": 3, "logic": "known", "source": "panel", "code_hex": "616263"}


def test_last_good_display_and_control_paths(tmp_path, monkeypatch):
    async def scenario(lab):
        loop = threading.get_ident()
        calls = []
        watch = lab.data["watch"]
        watch.data["devices"][str(h.INSTANCE)] = {"1": {"versions": [GOOD, {"code_hex": ""}]}}
        def listing(code):
            assert threading.get_ident() != loop
            assert code == b"abc"
            calls.append(code)
            return ["10 END", "20 REM stored"]
        monkeypatch.setattr(program_watch, "_listing", listing)
        assert watch.last_good(h.INSTANCE, 1) == GOOD
        assert watch.last_good(h.INSTANCE, 2) is None
        # Guard construction uses bytes but must not render a listing.
        monkeypatch.setattr(h.bws, "_t3_point_texts", lambda *a: {})
        refusal = Mock(return_value=None)
        monkeypatch.setattr(h.bws.protection, "program_refusal", refusal)
        monkeypatch.setattr(h.bws.protection, "require", lambda x: x)
        guard = h.bws._lock_check(lab.hass, h.INSTANCE, 1, b"new")
        guard(object())
        assert refusal.call_args.kwargs["last_good"].startswith(b"abc")

        # Simulate an inconsistent read: _observe needs only metadata.
        async def noop(*a, **kw): pass
        monkeypatch.setattr(watch, "observe", noop)
        monkeypatch.setattr(watch, "verification", lambda *a: {"blocked": True})
        seen = {"inconsistent": True, "used": 0, "metadata": 3, "on": True, "logic": ""}
        assert await h.bws._observe(lab.hass, h.INSTANCE, 1, seen) == {"blocked": True}
        assert lab.repo.slot_states()[f"t3000:{h.INSTANCE}:1"]["last_good"] == {
            "at": 123, "used": 3, "logic": "known", "on": None}
        assert calls == []

        # Both user-facing readback paths preserve the listing and run it off-loop.
        # Use the simulated controller and fake only its readback result.
        async def fake_run(*a):
            return {"program": 1, "status": {"on": True, "bytes": 3}, "readback": readback.INCONSISTENT,
                    "used": 0, "empty": True, "logic": None}
        monkeypatch.setattr(h.bws, "_t3_run", fake_run)
        result = (await lab.call("t3_program_read", instance=h.INSTANCE, slot=1)).result
        assert result["last_good"] == {**GOOD, "listing": "10 END\r\n20 REM stored"}

        async def fake_check(*a):
            return {"state": readback.INCONSISTENT, "bytes": 3, "logic": None, "blank": False,
                    "used": 0, "on": True, "status_hex": "00"}
        monkeypatch.setattr(h.bws, "_t3_run", fake_check)
        monkeypatch.setattr(readback, "PAUSE_S", 0)
        check = (await lab.call("t3_readback_check", instance=h.INSTANCE, slot=1)).result
        assert check["last_good"] == result["last_good"]
        assert len(calls) == 2
        # Existing variable-usage scan runs in the executor and needs the same listing.
        known = await lab.hass.async_add_executor_job(h.bws._known_listings, watch, h.INSTANCE, [({"bytes": 3}, b"")])
        assert known == [result["last_good"]["listing"]]
        assert len(calls) == 3
        assert await watch.async_last_good_with_listing(h.INSTANCE, 2) is None
        assert len(calls) == 3
        assert watch.last_good(h.INSTANCE, 1) == GOOD

    h.run(tmp_path, scenario)


@pytest.mark.parametrize("command", ["save_draft", "import"])
def test_sequence_metadata_is_rejected_before_storage(tmp_path, command):
    async def scenario(lab):
        for value in ["7", [1, "2"], [True], [1.5], None, {"line": 1}, [[1]]]:
            sheet = h.t3_sheet()
            sheet["blocks"][0]["seq"] = value
            reply = await lab.call(command, sheet=sheet)
            assert not reply.ok and reply.code == "invalid" and "seq" in reply.message
            assert not lab.repo.list()
        sheet = h.t3_sheet()
        sheet["t3000"]["rems"] = [{"seq": ["comment"], "text": "invalid"}]
        reply = await lab.call(command, sheet=sheet)
        assert not reply.ok and reply.code == "invalid" and "seq" in reply.message
        assert not lab.repo.list()
        sheet = h.t3_sheet()
        sheet["blocks"][0]["seq"] = [10, 1]
        assert (await lab.call(command, sheet=sheet)).ok
        sheet["blocks"][0].pop("seq")
        assert (await lab.call(command, sheet=sheet)).ok

    h.run(tmp_path, scenario)
