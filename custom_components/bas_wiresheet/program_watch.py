"""Nightly read of controller programs: dated copies and detection of changes made outside BAS Wire Sheet.

Read only on the controllers. A change made from this panel (load, update, restore, remove) is marked first, so the
next read records it as a panel change instead of raising an alert. A change made elsewhere (for example in T3000) is
recorded in History and raised as a Home Assistant notification with the listing difference.
"""
from __future__ import annotations

import difflib
import hashlib
import logging
import time
from datetime import UTC, datetime
from typing import Any, Awaitable, Callable

from homeassistant.core import HomeAssistant
from homeassistant.helpers.storage import Store

from . import readback, t3000_bacnet, t3000_import, t3000_toolchain, verification

_LOGGER = logging.getLogger(__name__)
STORE_KEY = "bas_wiresheet.programs"
MAX_VERSIONS = 20


class ProgramWatch:
    def __init__(self, hass: HomeAssistant) -> None:
        self.hass = hass
        self._store = Store(hass, 1, STORE_KEY)
        self.data: dict[str, Any] = {"devices": {}, "panel_changes": {}, "runs": []}
        self.running = False
        self._saved: dict[tuple[int, int], float] = {}

    async def async_load(self) -> None:
        self.data = await self._store.async_load() or self.data

    async def _save(self) -> None:
        await self._store.async_save(self.data)

    async def note_panel_change(self, instance: int, slot: int, logic: str | None = None) -> None:
        """logic: digest of what the panel left in the slot ("" erased), when it was verified. A different program found
        later was then changed outside the panel, even after a panel change."""
        self.data["panel_changes"][f"{instance}:{slot}"] = {"at": time.time() * 1000, "logic": logic}
        await self._save()

    def _by_panel(self, instance: int, slot: int, since: float, logic: str) -> bool:
        note = self.data["panel_changes"].get(f"{instance}:{slot}")
        if note is None:
            return False
        at, wrote = (note.get("at", 0), note.get("logic")) if isinstance(note, dict) else (note, None)
        return at > since and (wrote is None or wrote == logic)

    def latest(self, instance: int) -> list[dict]:
        """Last stored copy of each program of a controller (from the most recent read)."""
        out = []
        for slot, s in sorted((self.data["devices"].get(str(instance)) or {}).items(), key=lambda x: int(x[0])):
            code = bytes.fromhex(s["versions"][-1]["code_hex"]) if s["used"] and s["versions"] else b""
            out.append({"slot": int(slot), "on": s["on"], "description": s.get("description", ""), "label": s.get("label", ""),
                        "code": code, "read_at": s["read_at"]})
        return out

    def versions(self, instance: int, slot: int) -> list[dict]:
        s = (self.data["devices"].get(str(instance)) or {}).get(str(slot)) or {}
        out = []
        for v in reversed(s.get("versions") or []):
            row = {k: v.get(k) for k in ("at", "used", "logic", "source")}
            if not v.get("used") and v.get("metadata") is None:
                row["unproven"] = True
            out.append({**row, "listing": "\n".join(_listing(bytes.fromhex(v["code_hex"]))) if v.get("code_hex") else ""})
        return out

    def last_good(self, instance: int, slot: int) -> dict | None:
        """The newest stored copy with code of a slot, for display and recovery."""
        s = (self.data["devices"].get(str(instance)) or {}).get(str(slot)) or {}
        v = next((v for v in reversed(s.get("versions") or []) if v.get("code_hex")), None)
        if not v:
            return None
        code = bytes.fromhex(v["code_hex"])
        return {"at": v["at"], "used": v["used"], "logic": v["logic"], "source": v["source"], "listing": "\r\n".join(_listing(code)), "code_hex": v["code_hex"]}

    async def observe(self, instance: int, slot: int, seen: dict) -> None:
        """What a direct read found. Kept beside the nightly record: the history, the last good copy and the detection of
        outside changes stay with the nightly check, but no screen shows an older answer than the last read."""
        entry = (self.data["devices"].get(str(instance)) or {}).get(str(slot))
        if entry is None:  # never read by the nightly check: the slot state of the sheets holds this read
            return
        new = {"used": seen.get("used") or 0, "metadata": seen.get("metadata"), "logic": seen.get("logic") or "", "on": bool(seen.get("on")),
               "inconsistent": bool(seen.get("inconsistent")), "source": seen.get("source") or "direct_read"}
        old = entry.get("last_seen") or {}
        now = time.time() * 1000
        same = {k: old.get(k) for k in new} == new
        entry["last_seen"] = {**new, "at": now}
        if not same or now - self._saved.get((instance, slot), 0) > 600_000:
            self._saved[(instance, slot)] = now
            await self._save()

    def verification(self, instance: int, slot: int, slot_state: dict | None = None) -> dict:
        entry = (self.data["devices"].get(str(instance)) or {}).get(str(slot))
        since = (entry or {}).get("read_at") or 0
        return verification.assess(entry, slot_state, (self.data.get("device_state") or {}).get(str(instance)), time.time() * 1000,
                                   lambda logic: self._by_panel(instance, slot, since, logic))

    async def accept(self, instance: int, slot: int) -> bool:
        """The operator knows about an outside change: the program is no longer marked. Record only."""
        entry = (self.data["devices"].get(str(instance)) or {}).get(str(slot))
        logic = self.verification(instance, slot)["logic"] if entry else None
        if not logic:
            return False
        entry["accepted"] = logic
        await self._save()
        return True

    def status(self, watched: list[int] | None = None, slot_states: dict[str, dict] | None = None) -> dict:
        """Each stored copy says whether it is current: "current" (read by the last check), "unknown" (the last read
        failed: the copy is what was there before) or "not_watched" (the controller is disabled or no longer readable)."""
        states = self.data.get("device_state", {})
        devices = {}
        for inst in {*self.data["devices"], *states, *(str(d) for d in watched or [])}:
            st = states.get(inst) or {}
            state = "not_watched" if watched is not None and int(inst) not in watched else "unknown" if not st or not st.get("ok") else "current"
            devices[inst] = {"state": state, "at": st.get("at"), "error": st.get("error")}
        out = []
        for inst, slots in self.data["devices"].items():
            for slot, s in sorted(slots.items(), key=lambda x: int(x[0])):
                check = self.verification(int(inst), int(slot), (slot_states or {}).get(f"t3000:{inst}:{slot}"))
                good = next((v for v in reversed(s["versions"]) if v.get("code_hex")), None)
                out.append({"instance": int(inst), "slot": int(slot), "used": s["used"], "on": s["on"], "read_at": s["read_at"],
                            "inconsistent": check["blocked"], "metadata": check["metadata"], "logic": s["logic"], "state": devices[inst]["state"],
                            "verification": check, "last_good": {k: good[k] for k in ("at", "used", "logic")} if good else None,
                            # a stored "erased" without the size of the slot record was never proven
                            "versions": [{**{k: v[k] for k in ("at", "used", "logic", "source")}, **({"unproven": True} if not v["used"] and v.get("metadata") is None else {})}
                                         for v in s["versions"]]})
        return {"programs": out, "runs": self.data["runs"][-20:], "running": self.running, "device_state": devices}

    async def run(self, devices: list[int], read_fn: Callable[[int, Callable], Awaitable[Any]], audit, reason: str) -> dict:
        """Read every program of each device; read_fn(instance, fn) runs fn(client) for that controller."""
        if self.running:
            return {"ok": False, "error": "A program check is already running"}
        self.running = True
        started = time.time() * 1000
        summary = {"at": datetime.now(UTC).isoformat(), "reason": reason, "devices": {}, "changes": 0, "external": 0}
        try:
            for inst in devices:
                try:
                    progs = await read_fn(inst, _read_all(inst))
                except Exception as err:  # noqa: BLE001 - one unreachable controller must not stop the others
                    summary["devices"][str(inst)] = f"read failed: {err}"
                    self.data.setdefault("device_state", {})[str(inst)] = {"ok": False, "at": started, "error": str(err)[:200]}
                    _LOGGER.warning("BAS Wire Sheet program watch: device %s read failed: %s", inst, err)
                    continue
                summary["devices"][str(inst)] = "ok"
                self.data.setdefault("device_state", {})[str(inst)] = {"ok": True, "at": started}
                known = self.data["devices"].setdefault(str(inst), {})
                for slot, (status, code) in enumerate(progs, start=1):
                    used = t3000_bacnet.code_used_length(code)
                    logic = t3000_import.logic_digest(code) if used else ""
                    prev = known.get(str(slot))
                    entry = {"at": datetime.now(UTC).isoformat(), "used": used, "logic": logic,
                             "code_hex": code[:used].hex() if used else "", "source": "first read", "metadata": int(status.get("bytes") or 0)}
                    if prev is None:
                        known[str(slot)] = {"used": used, "on": status["on"], "read_at": started, "logic": logic, "versions": [entry] if used else [],
                                            "description": status.get("description", ""), "label": status.get("label", ""),
                                            "metadata": int(status.get("bytes") or 0),
                                            "inconsistent": readback.classify(int(status.get("bytes") or 0), code) == readback.INCONSISTENT}
                        continue
                    size = int(status.get("bytes") or 0)
                    was = bool(prev.get("inconsistent"))
                    prev["metadata"] = size
                    prev["inconsistent"] = readback.classify(size, code) == readback.INCONSISTENT
                    if prev["inconsistent"]:
                        # an empty answer with a program size in the record is not an erased program: the last good copy,
                        # its history and its digest stay, and the operator is told once
                        prev.update({"on": status["on"], "read_at": started})
                        if not was:
                            summary["inconsistent"] = summary.get("inconsistent", 0) + 1
                            text = readback.message(slot, size)
                            await audit({"by": "program watch", "action": "readback_inconsistent", "target": f"t3000:{inst}:{slot}", "ok": False, "detail": text})
                            _notify(self.hass, inst, slot, text, [])
                        continue
                    changed = prev["logic"] != logic
                    if changed:
                        summary["changes"] += 1
                        panel = self._by_panel(inst, slot, prev["read_at"], logic)
                        entry["source"] = "panel" if panel else "outside the panel"
                        old = bytes.fromhex(prev["versions"][-1]["code_hex"]) if prev["versions"] else b""
                        if not panel:
                            diff = await self.hass.async_add_executor_job(_listing_diff, old, code[:used])
                            summary["external"] += 1
                            detail = f"Program {slot}: {_size_text(prev['used'], used)} changed outside BAS Wire Sheet"
                            await audit({"by": "program watch", "action": "program_changed_outside", "target": f"t3000:{inst}:{slot}",
                                         "ok": False, "detail": detail + (" · " + " | ".join(diff[:12]) if diff else "")})
                            _notify(self.hass, inst, slot, detail, diff)
                        else:
                            await audit({"by": "program watch", "action": "program_checked", "target": f"t3000:{inst}:{slot}", "ok": True,
                                         "detail": f"Program {slot}: panel change confirmed on the controller ({_size_text(prev['used'], used)})"})
                        prev["versions"].append(entry)
                        del prev["versions"][:-MAX_VERSIONS]
                    prev.update({"used": used, "on": status["on"], "read_at": started, "logic": logic,
                                 "description": status.get("description", ""), "label": status.get("label", "")})
        finally:
            self.running = False
            summary["duration_s"] = round(time.time() - started / 1000, 1)
            self.data["runs"].append(summary)
            del self.data["runs"][:-60]
            await self._save()
        return {"ok": True, **summary}


def _notify(hass: HomeAssistant, inst: int, slot: int, detail: str, diff: list[str]) -> None:
    from homeassistant.components import persistent_notification
    persistent_notification.async_create(
        hass, f"{detail}\n\nSee BAS Wire Sheet > History." if not diff else f"{detail}.\n\nDifference:\n```\n" + "\n".join(diff[:40]) + "\n```\n\nSee BAS Wire Sheet > History.",
        title=f"Controller {inst} program {slot} changed", notification_id=f"bws_program_{inst}_{slot}")


def _size_text(a: int, b: int) -> str:
    if not a:
        return f"new program ({b} bytes)"
    if not b:
        return "program erased"
    return f"{a} to {b} bytes"


def _listing(code: bytes) -> list[str]:
    if not code or not t3000_bacnet.code_used_length(code.ljust(2000, b"\0")):
        return []
    try:
        return t3000_toolchain.decompile(code.ljust(2000, b"\0")).strip().splitlines()
    except Exception:  # noqa: BLE001 - a listing that cannot be produced is shown as a digest
        return [f"(no listing; SHA-256 {hashlib.sha256(code).hexdigest()[:16]})"]


def _listing_diff(old: bytes, new: bytes) -> list[str]:
    return [l for l in difflib.unified_diff(_listing(old), _listing(new), lineterm="", n=0) if not l.startswith(("---", "+++", "@@"))]


def _read_all(instance: int):
    def read(client):
        if client.identify() != instance:
            raise t3000_bacnet.UploadRefused("Wrong controller at this address")
        out = []
        for i in range(16):
            status = t3000_bacnet.describe_status(client.read_point(i))
            out.append((status, client.read_code(i)))
        return out
    return read
