"""Safety and Commissioning Pending locks for anything that writes to a controller (no Home Assistant imports).

These locks hold under every access setting, including `unrestricted`, `full_access_all_devices` and
`unlock_protected_points`. A point is judged by its labels as Home Assistant knows them and as the controller itself
reports them, so controllers added by IP address are protected the same way.
"""
from __future__ import annotations

from typing import Any

from . import t3000_bacnet, t3000_import, t3000_points, t3000_policy, t3000_toolchain


def controller_texts(client, known: dict[str, str] | None = None) -> dict[str, str]:
    """{point: text} with the controller's own label and description added to what is already known."""
    texts = dict(known or {})
    for kind in ("IN", "OUT", "VAR"):
        for i, raw in enumerate(t3000_points.read_all(client, kind), start=1):
            d = t3000_points.decode(kind, raw)
            name = f"{kind}{i}"
            texts[name] = f"{texts.get(name, '')} {d['label']} {d['description']}".strip()
    return texts


def point_lock(cfg, name: str, *texts: str) -> str | None:
    """Reason a point is locked, or None."""
    parsed = name.rstrip("0123456789"), name.lstrip("ABCDEFGHIJKLMNOPQRSTUVWXYZ")
    if parsed[0] not in ("IN", "OUT", "VAR") or not parsed[1].isdigit():
        return None
    state, reason = t3000_policy.protection(cfg, parsed[0], int(parsed[1]), " ".join([name, *[t or "" for t in texts]]))
    return (reason or "Locked") if state == "locked" else None


def _program(code: bytes, status: dict | None) -> tuple[str, list[str], list[str]]:
    """(text that identifies the program, points it writes, lines whose target cannot be told) of a program."""
    identity = " ".join(str((status or {}).get(k, "")) for k in ("description", "label"))
    used = t3000_bacnet.code_used_length(code)
    if not used:
        return identity, [], []
    image = code.ljust(t3000_bacnet.CODE_SIZE, b"\0")
    listing = t3000_toolchain.decompile(image)
    targets = t3000_import.program_targets(image, listing)
    return f"{identity} {listing}", list(targets["targets"]), list(targets.get("unknown") or [])


def program_refusal(client, cfg, slot: int, new_code: bytes | None, texts: dict[str, str] | None = None, *, action: str = "replace",
                    last_good: bytes | None = None) -> str | None:
    """Why the program in a slot may not be replaced (new_code), or started / stopped / removed. Reads only.

    Commissioning Pending: neither the program in the slot nor the new one may refer to locked equipment. Safety
    points: a new program may not write one it does not already keep writing, and a program that writes one may not be
    stopped, removed or replaced by one that no longer writes it. When the controller reports a program but returns no
    code, the last good copy (last_good) stands for it, so the locks still hold.
    """
    status = t3000_bacnet.describe_status(client.read_point(slot - 1))
    code = client.read_code(slot - 1)
    if status["bytes"] and last_good and not t3000_bacnet.code_used_length(code):
        code = last_good
    old_text, old_writes, _ = _program(code, status)
    hit = t3000_policy.site_match(old_text)
    if hit:
        return f"Program {slot} belongs to locked equipment ({hit}): it is not changed from this panel"
    new_text, new_writes = "", []
    if new_code is not None:
        new_text, new_writes, _ = _program(new_code, None)
        hit = t3000_policy.site_match(new_text)
        if hit:
            return f"The new program refers to locked equipment ({hit})"
    if action == "start" or not (old_writes or new_writes):
        return None
    texts = controller_texts(client, texts)
    for name in sorted(set(old_writes) | set(new_writes)):
        reason = point_lock(cfg, name, texts.get(name, ""))
        if not reason:
            continue
        if new_code is None:
            return f"Program {slot} writes {name} ({reason}): it cannot be stopped or removed from this panel"
        if name not in old_writes:
            return f"The new program would write {name}: {reason}"
        if name not in new_writes:
            return f"Program {slot} writes {name} ({reason}) and the new program no longer does: not replaced"
    return None


def require(reason: str | None) -> None:
    if reason:
        raise t3000_bacnet.UploadRefused(reason)


# ---------------- what a transfer left behind ----------------
def probe(client, slot: int, logic: str | None) -> dict[str, Any] | None:
    """Read the slot after something failed: the last state that can be verified, or None when it cannot be read."""
    try:
        status = t3000_bacnet.describe_status(client.read_point(slot - 1))
        code = client.read_code(slot - 1)
        used = t3000_bacnet.code_used_length(code)
        found = t3000_import.logic_digest(code) if used else None
        return {"on": bool(status["on"]), "used": used, "logic": found, "matches": bool(logic) and found == logic}
    except Exception:  # noqa: BLE001 - "cannot be read" is the answer
        return None


def outcome(result: dict, start_requested: bool) -> dict[str, Any]:
    """Transfer, verification and start are separate stages. result: of apply_replace / apply_upload, with "start" and
    "last_known" added by the caller. Returns transfer, start, status, verified and keep_backup."""
    if not result.get("ok"):
        if result.get("restored"):
            return {"transfer": "restored", "start": "not_attempted", "status": "failed", "verified": False, "keep_backup": False}
        return {"transfer": "uncertain", "start": "not_attempted", "status": "uncertain", "verified": False, "keep_backup": True}
    start = result.get("start")
    running = bool(result.get("running"))
    if not start_requested:
        return {"transfer": "verified", "start": "not_requested", "status": "running" if running else "loaded", "verified": True, "keep_backup": True}
    if start and start.get("ok"):
        return {"transfer": "verified", "start": "started", "status": "running", "verified": True, "keep_backup": True}
    last = result.get("last_known")
    if last and last.get("matches"):
        return {"transfer": "verified", "start": "failed", "status": "running" if last["on"] else "loaded", "verified": True, "keep_backup": True}
    return {"transfer": "uncertain", "start": "failed", "status": "uncertain", "verified": False, "keep_backup": True}
