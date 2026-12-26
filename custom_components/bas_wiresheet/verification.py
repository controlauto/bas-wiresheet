"""One answer to "what do we know about this program slot?" (no Home Assistant imports).

Three records describe a slot: the stored copy of Program Watch, the last direct read (any screen or tool) and the slot
state kept with the sheets. Each is an observation with a time; the newest one decides, and every screen, tool and list
shows the same result. A size with no code is INCONSISTENT READBACK until a read proves otherwise: a later failed read
does not clear it, and it is never an empty slot.
"""
from __future__ import annotations

from typing import Any

VERIFIED, UNVERIFIED, EMPTY, INCONSISTENT = "verified", "unverified", "empty_confirmed", "inconsistent"
COMM_ERROR, STALE, EXTERNAL, UNKNOWN = "communication_error", "stale", "external_change", "unknown"
LABELS = {VERIFIED: "VERIFIED", UNVERIFIED: "UNVERIFIED", EMPTY: "EMPTY CONFIRMED", INCONSISTENT: "INCONSISTENT READBACK",
          COMM_ERROR: "COMMUNICATION ERROR", STALE: "STALE", EXTERNAL: "EXTERNAL CHANGE", UNKNOWN: "UNKNOWN"}
STALE_S = 48 * 3600  # two missed nightly checks


def _observation(at: float | None, source: str, *, used, metadata, logic, on, inconsistent=None) -> dict[str, Any]:
    """metadata None = the size in the slot record was not compared (records written before 0.19)."""
    if inconsistent or (not used and not logic and metadata):
        kind = INCONSISTENT
    elif logic or used:
        kind = "populated"
    else:
        kind = EMPTY if metadata == 0 else UNVERIFIED
    return {"at": float(at or 0), "source": source, "kind": kind, "used": used or 0, "metadata": metadata, "logic": logic or None, "on": on}


def observations(entry: dict | None, slot_state: dict | None) -> list[dict]:
    out = []
    if entry:
        out.append(_observation(entry.get("read_at"), "program_watch", used=entry.get("used"), metadata=entry.get("metadata"),
                                logic=entry.get("logic"), on=entry.get("on"), inconsistent=entry.get("inconsistent")))
        seen = entry.get("last_seen")
        if seen:
            out.append(_observation(seen.get("at"), seen.get("source") or "direct_read", used=seen.get("used"), metadata=seen.get("metadata"),
                                    logic=seen.get("logic"), on=seen.get("on"), inconsistent=seen.get("inconsistent")))
    if slot_state:
        at = float(slot_state.get("ts") or 0) * 1000
        if slot_state.get("unknown"):
            out.append({"at": at, "source": "slot_record", "kind": COMM_ERROR, "error": slot_state.get("error") or "The last read or write failed"})
        else:
            out.append(_observation(at, "slot_record", used=slot_state.get("used"), metadata=slot_state.get("metadata"), logic=slot_state.get("logic"),
                                    on=slot_state.get("on"), inconsistent=slot_state.get("inconsistent")))
    return out


def newest(entry: dict | None) -> dict:
    """The record of a slot with what the last read found: the nightly check, a recovery or a direct read, whichever is
    later. A direct read that proves nothing (no code and no size) does not replace an older one that does."""
    if not entry:
        return {}
    seen = entry.get("last_seen") or {}
    if (seen.get("at") or 0) <= (entry.get("read_at") or 0) or seen.get("inconsistent") or not (seen.get("used") or seen.get("metadata") == 0):
        return entry
    return {**entry, **{k: seen.get(k) for k in ("used", "logic", "metadata", "on")}, "inconsistent": False, "read_at": seen["at"]}


def _external(entry: dict | None, logic: str | None) -> bool:
    """The program found is one that this system did not put there and nobody accepted yet."""
    versions = (entry or {}).get("versions") or []
    if not versions or not logic or logic == (entry or {}).get("accepted"):
        return False
    known = next((v for v in reversed(versions) if v.get("logic") == logic), None)
    return known.get("source") == "outside the panel" if known else True


def assess(entry: dict | None, slot_state: dict | None = None, device_state: dict | None = None, now_ms: float = 0.0,
           by_panel=None) -> dict[str, Any]:
    """state, label, reason, at, source, and `blocked`: replacing, reconciling and automatic deployment must not go on."""
    seen = sorted(observations(entry, slot_state), key=lambda o: o["at"])
    if device_state and device_state.get("at") and not device_state.get("ok"):
        seen.append({"at": float(device_state["at"]), "source": "program_watch", "kind": COMM_ERROR, "error": device_state.get("error") or "The last read failed"})
        seen.sort(key=lambda o: o["at"])
    reads = [o for o in seen if o["kind"] != COMM_ERROR]
    last, read = (seen[-1] if seen else None), (reads[-1] if reads else None)
    # an old record that never compared the size proves nothing against one that did
    if read and read["kind"] == UNVERIFIED:
        read = next((o for o in reversed(reads) if o["kind"] == INCONSISTENT), read)
    blocked = bool(read) and read["kind"] == INCONSISTENT
    out: dict[str, Any] = {"at": last["at"] if last else None, "source": last["source"] if last else None, "blocked": blocked,
                           "metadata": read.get("metadata") if read else None, "used": read.get("used") if read else None,
                           "logic": read.get("logic") if read else None, "read_at": read["at"] if read else None}

    def answer(state: str, reason: str) -> dict:
        return {"state": state, "label": LABELS[state], "reason": reason, **out}

    if not last:
        return answer(UNKNOWN, "This slot has not been read")
    if last["kind"] == COMM_ERROR:
        was = " The last successful read was inconsistent: the slot stays blocked." if blocked else " The data shown is from the last successful read." if read else ""
        return answer(COMM_ERROR, f"{last['error']}.{was}")
    if blocked:
        return answer(INCONSISTENT, f"The controller reports {read['metadata'] or 'a size of some'} bytes but its code reads empty. This is not an empty slot")
    if read["kind"] == UNVERIFIED:
        return answer(UNVERIFIED, "The code read empty, but the size in the slot record was not compared. This does not prove an empty slot")
    if now_ms and now_ms - read["at"] > STALE_S * 1000:
        return answer(STALE, f"The last read is {int((now_ms - read['at']) / 3600000)} hours old")
    if read["kind"] == EMPTY:
        return answer(EMPTY, "Size 0 and no code")
    if not (by_panel and by_panel(read["logic"])) and _external(entry, read["logic"]):
        return answer(EXTERNAL, "The program was changed outside BAS Wire Sheet")
    stored = [x.get("logic") for x in (entry or {}).get("versions") or [] if x.get("logic")]
    if stored and stored[-1] != read["logic"]:
        return answer(VERIFIED, "The program was read and is the one sent from this panel. Its copy is not stored yet")
    return answer(VERIFIED, "The program was read and matches the stored copy" if stored else "The program was read")
