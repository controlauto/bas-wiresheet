"""Regression coverage for HACS review: Program Watch must not block the event loop."""
import asyncio
import threading
import sys
from pathlib import Path
from types import SimpleNamespace

import pytest

pytest.importorskip("homeassistant")
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from custom_components.bas_wiresheet import program_watch


@pytest.mark.parametrize("panel_change", [False, True])
def test_listing_diff_runs_in_executor(monkeypatch, panel_change):
    async def scenario():
        loop_thread = threading.get_ident()
        diffs = []
        notifications = []
        audits = []

        async def save(_data):
            pass

        async def executor(fn, *args):
            return await asyncio.to_thread(fn, *args)

        hass = SimpleNamespace(async_add_executor_job=executor)
        monkeypatch.setattr(program_watch, "Store", lambda *_: SimpleNamespace(async_save=save))
        monkeypatch.setattr(program_watch.t3000_bacnet, "code_used_length", len)
        monkeypatch.setattr(program_watch.t3000_import, "logic_digest", bytes.hex)

        def listing_diff(old, new):
            assert threading.get_ident() != loop_thread
            diffs.append((old, new))
            return ["-old", "+new"]

        monkeypatch.setattr(program_watch, "_listing_diff", listing_diff)
        monkeypatch.setattr(program_watch, "_notify", lambda *args: notifications.append(args))
        watch = program_watch.ProgramWatch(hass)
        code = b"old"

        async def read(_instance, _fn):
            return [({"on": True}, code)]

        async def audit(entry):
            audits.append(entry)

        await watch.run([123], read, audit, "nightly")
        code = b"new"
        if panel_change:
            await watch.note_panel_change(123, 1, code.hex())
            # Ensure the note is strictly newer than the previous read even
            # when the clock's granularity is coarse.
            watch.data["panel_changes"]["123:1"]["at"] = watch.data["devices"]["123"]["1"]["read_at"] + 1
        summary = await watch.run([123], read, audit, "manual")

        assert summary["changes"] == 1
        assert summary["external"] == (0 if panel_change else 1)
        assert diffs == ([] if panel_change else [(b"old", b"new")])
        assert len(notifications) == (0 if panel_change else 1)
        assert audits[0]["action"] == ("program_checked" if panel_change else "program_changed_outside")
        assert watch.latest(123)[0]["code"] == b"new"
        assert not watch.running

    asyncio.run(scenario())
