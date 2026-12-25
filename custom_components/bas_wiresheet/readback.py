"""What a read of a program slot proves (no Home Assistant imports).

A slot has a record (with the program's size) and the code itself, read separately. A size with no code behind it is a
contradiction: a lost packet, a controller that lost its code memory, or a slot written by something else. It is never
taken as an empty slot, however often it is read: a controlled check can only tell that the code is missing in the
controller and not in transit (CODE_LOST). After that check an operator may replace the slot with a typed confirmation;
tools and restores never do.
"""
from __future__ import annotations

from typing import Any

from . import t3000_bacnet, t3000_import

POPULATED, EMPTY, INCONSISTENT, CODE_LOST, UNSTABLE = "populated", "empty", "inconsistent", "code_lost", "unstable"
READS, PAUSE_S, TTL_S = 3, 2.0, 600


def classify(size: int, code: bytes) -> str:
    if t3000_bacnet.code_used_length(code):
        return POPULATED
    return INCONSISTENT if size or any(code) else EMPTY


def message(slot: int, size: int) -> str:
    return (f"Inconsistent readback: the controller reports {size} bytes in program {slot} but its code reads empty. The slot is not treated as empty; "
            "the last good copy is kept. Use Check Readback before any deployment decision")


def read_once(client, instance: int, slot: int) -> dict[str, Any]:
    if client.identify() != instance:
        raise t3000_bacnet.UploadRefused("Wrong controller at this address")
    point = client.read_point(slot - 1)
    code = client.read_code(slot - 1)
    status, used = t3000_bacnet.describe_status(point), t3000_bacnet.code_used_length(code)
    return {"on": status["on"], "bytes": status["bytes"], "used": used, "logic": t3000_import.logic_digest(code) if used else None,
            "state": classify(status["bytes"], code), "blank": not any(code), "status_hex": point.hex()}


def verdict(reads: list[dict]) -> dict[str, Any]:
    first = reads[0]
    if any((r["state"], r["bytes"], r["logic"]) != (first["state"], first["bytes"], first["logic"]) for r in reads):
        return {"state": UNSTABLE, "message": f"The controller gave different answers in {len(reads)} reads: communication is not reliable, decide nothing from it"}
    if first["state"] == POPULATED:
        return {"state": POPULATED, "message": f"The program was read the same way {len(reads)} times ({first['used']} bytes)"}
    if first["state"] == EMPTY:
        return {"state": EMPTY, "message": f"The slot is empty: size 0 and no code in {len(reads)} reads"}
    if all(r["blank"] for r in reads):
        return {"state": CODE_LOST, "message": f"The controller reports {first['bytes']} bytes but returned no code in {len(reads)} separate reads. The code is "
                "most likely lost in the controller, not in transit: every reply had the right slot and packet number. This is not an empty slot. "
                f"During the next {TTL_S // 60} minutes a program can be sent to it with a typed confirmation"}
    return {"state": INCONSISTENT, "message": f"The controller reports {first['bytes']} bytes and its code has no valid header in {len(reads)} reads"}
