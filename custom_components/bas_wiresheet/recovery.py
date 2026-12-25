"""Recovery of a program whose code a controller lost (no Home Assistant imports).

A slot can report the size of a program and answer no code. That is not an empty slot, and the program it held is still in
the stored copies of Program Watch. This module decides which copies can be trusted, which one is the last good program,
whether a slot may be recovered now, and what is proven about the bytes that would be written. It writes nothing.

The program is never rebuilt from blocks or from text. What is loaded is the stored byte code itself, with only the places
a running program writes into its own code area (timer counts, INTERVAL countdowns, local values) set back to their
initial value, so a recovered program starts as after a normal load and not in the middle of an old time delay.
"""
from __future__ import annotations

import difflib
import hashlib
import io
import json
import re
import zipfile
from datetime import datetime
from typing import Any

from . import readback, t3000_bacnet, t3000_import, t3000_policy, t3000_toolchain, verification

COMPLETE, SEED, EMPTY, INCOMPLETE, CORRUPT, FOREIGN = "complete", "seed", "empty", "incomplete", "corrupt", "foreign"
KIND_LABELS = {COMPLETE: "Complete program", SEED: "Seed program", EMPTY: "Empty", INCOMPLETE: "Incomplete copy", CORRUPT: "Damaged copy",
               FOREIGN: "Copy of another program"}
VERIFIED, FAILED, STATE_UNKNOWN, IN_PROGRESS = "verified", "failed", "state_unknown", "in_progress"
HEADLINES = {VERIFIED: "RECOVERY VERIFIED", FAILED: "RECOVERY FAILED", STATE_UNKNOWN: "STATE UNKNOWN", IN_PROGRESS: "RECOVERY IN PROGRESS"}
SEED_LINES = 3  # a slot prepared for a later load: a few constants and END
_CONST = re.compile(r"^[A-Z][A-Z0-9_]*\s*=\s*-?\d+(\.\d+)?$", re.I)


def confirm_text(slot: int) -> str:
    return f"RECOVER PROGRAM {slot}"


def _image(code: bytes) -> bytes:
    return code.ljust(t3000_bacnet.CODE_SIZE, b"\0")


def lines_of(listing: str) -> list[str]:
    return [x.rstrip() for x in listing.replace("\r", "").split("\n") if x.strip()]


def is_seed(listing: str) -> bool:
    """A placeholder, not a control program: up to three constant assignments (and remarks) before END. Such programs are
    loaded to prepare a slot, so one found in the history is never what a recovery is looking for."""
    body = [re.sub(r"^\d+\s*", "", x).strip() for x in lines_of(listing)]
    body = [x for x in body if x and x.upper() != "END" and not re.match(r"REM\b", x, re.I)]
    return len(body) <= SEED_LINES and all(_CONST.match(x) for x in body)


def when_ms(at: Any) -> float:
    """Milliseconds of a stored time (ISO text or milliseconds)."""
    if isinstance(at, (int, float)):
        return float(at)
    try:
        return datetime.fromisoformat(str(at)).timestamp() * 1000
    except ValueError:
        return 0.0


def inspect(row: dict, instance: int, slot: int) -> dict[str, Any]:
    """What a stored copy is. row: code_hex with at, logic, used, sha256, instance, slot and metadata as far as they were
    stored. The result carries the exact code, its digests and the reason when it cannot be used."""
    out: dict[str, Any] = {"at": row.get("at"), "source": row.get("source"), "origin": row.get("origin", "program_watch"), "by": row.get("by"),
                           "used": row.get("used") or 0, "logic": row.get("logic") or "", "metadata": row.get("metadata"), "listing": "",
                           "sha256": None, "sha_recorded": bool(row.get("sha256")), "code_hex": "", "reason": ""}

    def answer(kind: str, reason: str = "") -> dict:
        out["id"] = hashlib.sha256(f"{out['origin']}|{out['at']}|{out['sha256']}".encode()).hexdigest()[:16]
        return {**out, "kind": kind, "kind_label": KIND_LABELS[kind], "reason": reason, "usable": kind == COMPLETE}

    try:
        code = bytes.fromhex(row.get("code_hex") or "")
    except ValueError:
        return answer(CORRUPT, "The stored byte code is not readable")
    if row.get("instance") not in (None, instance) or row.get("slot") not in (None, slot):
        return answer(FOREIGN, f"This copy was taken from program {row.get('slot')} of controller {row.get('instance')}")
    if not any(code):
        return answer(EMPTY, "No code was stored in this copy")
    used = t3000_bacnet.code_used_length(_image(code))
    if not used or used > len(code) or (row.get("used") and row["used"] != used):
        return answer(INCOMPLETE, f"The stored code has {len(code)} bytes and its own headers ask for {used or 'an invalid size'}")
    code = code[:used]
    out.update(used=used, code_hex=code.hex(), sha256=hashlib.sha256(code).hexdigest())
    if row.get("sha256") and row["sha256"] != out["sha256"]:
        return answer(CORRUPT, "The byte code does not match its recorded SHA-256")
    try:
        logic = t3000_import.logic_digest(_image(code))
        out["listing"] = t3000_toolchain.decompile(_image(code))
    except Exception as err:  # noqa: BLE001 - whatever T3000's own code cannot read is not a program to load
        return answer(CORRUPT, f"T3000 cannot read this copy: {err}")
    if row.get("logic") and row["logic"] != logic:
        return answer(CORRUPT, "The byte code does not match its recorded logic digest")
    out["logic"] = logic
    if not lines_of(out["listing"]):
        return answer(CORRUPT, "T3000 finds no statements in this copy")
    if is_seed(out["listing"]):
        return answer(SEED, "A placeholder loaded to prepare the slot, not a control program")
    return answer(COMPLETE)


def versions(entry: dict | None, backups: list[dict], instance: int, slot: int) -> list[dict]:
    """Every stored copy of a slot, newest first: Program Watch and the programs the panel kept before replacing them."""
    rows = [{**v} for v in (entry or {}).get("versions") or []]
    for b in backups or []:
        rows.append({"at": b.get("saved_at"), "by": b.get("by"), "code_hex": b.get("code_hex"), "source": "kept before a panel change",
                     "origin": "panel_backup", "sha256": b.get("sha256")})
    return sorted((inspect(r, instance, slot) for r in rows), key=lambda v: when_ms(v["at"]), reverse=True)


def recommend(rows: list[dict], size: int | None) -> dict | None:
    """The last good program: the newest complete copy of Program Watch, first among those with the size the controller
    still reports. Never a seed, an empty, an incomplete or a damaged copy."""
    good = [v for v in rows if v["usable"] and v["origin"] == "program_watch"]
    if size:
        same = [v for v in good if t3000_bacnet.run_size(v["used"]) == size]
        if same:
            return same[0]
    return good[0] if good else None


def size_matches(version: dict | None, size: int | None) -> bool | None:
    return t3000_bacnet.run_size(version["used"]) == size if version and size else None


# ---------------- the state of a slot ----------------
STATES = {  # key: (label, indicator)
    "verified": ("Verified", "green"), "pending": ("Verification Pending", "yellow"), "inconsistent": ("Inconsistent Readback", "orange"),
    "code_lost": ("Code Lost / Recovery Required", "red"), "empty": ("Empty Slot", "gray"),
}


def slot_state(check: dict, last_check: dict | None) -> str:
    """check: verification.assess(). last_check: the last controlled Check Readback of this slot."""
    if check["blocked"]:
        same = last_check and last_check.get("state") == readback.CODE_LOST and last_check.get("metadata") == check.get("metadata")
        return "code_lost" if same else "inconsistent"
    if check["state"] == verification.VERIFIED:
        return "verified"
    return "empty" if check["state"] == verification.EMPTY else "pending"


def eligibility(state: str, best: dict | None, last_check: dict | None, fresh: bool, writable: bool) -> dict[str, Any]:
    """Whether a recovery can be prepared now, and the first thing that is missing."""
    def no(code: str, reason: str) -> dict:
        return {"eligible": False, "code": code, "reason": reason}

    if state not in ("inconsistent", "code_lost"):
        return no("not_needed", {"verified": "The controller returns this program", "empty": "This slot is empty: there is nothing to recover"}.get(
            state, "The state of this slot is not known. Run Check Readback"))
    if best is None:
        return no("no_backup", "There is no complete copy of this program. Load it from its sheet or from a T3000 file")
    if last_check and last_check.get("state") in (readback.UNSTABLE, "communication_error"):
        return no("unstable", "Communication with the controller is not reliable: recovery is blocked until Check Readback gives the same answer every time")
    if state == "inconsistent":
        return no("check_needed", "Run Check Readback: the missing code has to be confirmed in separate reads")
    if not writable:
        return no("slot_locked", "This program slot is not enabled for writing in the BAS Wire Sheet settings")
    if not fresh:
        return no("check_expired", f"The last Check Readback is older than {readback.TTL_S // 60} minutes: run it again")
    return {"eligible": True, "code": "ready", "reason": "The code is missing in every read and a verified copy is available"}


# ---------------- what is proven about a copy ----------------
def validate(version: dict, instance: int, slot: int, model: str | None, size: int | None) -> dict[str, Any]:
    """Every check on a stored copy that needs no controller. `image` is what a recovery would write."""
    checks: list[dict] = []

    def add(key: str, label: str, ok: bool | None, detail: str, block: bool = True) -> bool:
        checks.append({"key": key, "label": label, "result": "pass" if ok else "fail" if block else "warning", "detail": detail})
        return bool(ok)

    out: dict[str, Any] = {"checks": checks, "image": None, "outputs": [], "variables": [], "dynamic": None, "lines": 0}
    if not add("source", "Stored copy", version["usable"], version["reason"] or f"Program {slot} of controller {instance}: complete, digest matches"
               + (", SHA-256 matches its record" if version["sha_recorded"] else " (the SHA-256 was not recorded when it was stored)")):
        return {**out, "ok": False}
    original, listing = bytes.fromhex(version["code_hex"]), version["listing"]
    full = _image(original)
    out["lines"] = len(lines_of(listing))

    compiled, error = None, ""
    try:
        compiled = t3000_toolchain.compile_source(listing)
    except (t3000_toolchain.ToolchainError, UnicodeEncodeError) as err:
        error = str(err)
    same = compiled is not None and t3000_import.logic_digest(_image(compiled)) == version["logic"]
    add("compile", "T3000 compiler", same, f"{out['lines']} lines compile to the same logic" if same else
        error or "T3000's listing of this program does not compile back to the same logic, so its equivalence cannot be proven. The stored byte code itself is intact: export it")
    if compiled is not None:
        again = lines_of(t3000_toolchain.decompile(_image(compiled))) == lines_of(listing)
        add("round_trip", "Decompile and recompile", again, "The compiled program lists every line again, unchanged" if again else
            "The compiled program does not list the same lines")

    image = t3000_import.fresh_image(full)
    if image is None and same:
        image = compiled
    kept = image is not None and t3000_import.logic_digest(_image(image)) == version["logic"] and t3000_toolchain.decompile(_image(image)) == listing
    changed = sum(a != b for a, b in zip(image or b"", original))
    add("instructions", "Original instructions kept", kept, (f"Every instruction is the stored byte code; {changed} bytes of running values (timers, local variables) start "
        "from their initial value" if changed else "Identical to the stored byte code") if kept else "The running values cannot be told apart from the program")
    if kept:
        out["image"] = image
        state = t3000_import.program_state(full)
        out["dynamic"] = {"timers": len(state["timers"]), "locals": sorted(state["locals"]), "bytes_reset": changed}
    add("memory", "Program size", len(original) < t3000_bacnet.CODE_SIZE, f"{len(original)} of {t3000_bacnet.CODE_SIZE - 1} bytes")
    if size:
        fits = size_matches(version, size)
        add("size", "Size the controller reports", fits, f"{size} bytes, the size of this copy" if fits else
            f"The controller reports {size} bytes and this copy is a program of {t3000_bacnet.run_size(version['used'])}: it is another version", block=False)

    targets = t3000_import.program_targets(full, listing)
    out["outputs"] = [t for t in targets["targets"] if t.startswith("OUT")]
    out["variables"] = [t for t in targets["targets"] if not t.startswith("OUT")]
    if targets["unknown"]:
        add("targets", "Points written", False, f"{len(targets['unknown'])} lines whose target cannot be told: {'; '.join(targets['unknown'][:3])}", block=False)
    prof = t3000_policy.MODEL_PROFILES.get(model or "")
    points = {m for m in re.findall(r"\b(?:IN|OUT)\d+\b", listing)}
    # beyond the physical terminals a T3 controller has expansion points: worth a look, not an error
    beyond = sorted(p for p in points if prof and int(p.lstrip("INOUT")) > (prof["inputs"] if p.startswith("IN") else prof["out_analog"][1]))
    add("model", "Controller model", not beyond and prof is not None, "The controller model is not configured" if prof is None else
        f"{', '.join(beyond)}: beyond the terminals of a {model} (expansion or virtual points)" if beyond else f"Every input and output exists on a {model}", block=False)
    return {**out, "ok": not any(c["result"] == "fail" for c in checks)}


def difference(old: dict | None, new: dict) -> list[str]:
    """Listing lines that differ between two copies."""
    if not old:
        return []
    return [x for x in difflib.unified_diff(lines_of(old["listing"]), lines_of(new["listing"]), lineterm="", n=0) if not x.startswith(("---", "+++", "@@"))]


# ---------------- a file outside Home Assistant ----------------
def export_zip(instance: int, name: str, groups: list[tuple[dict, list[dict], dict | None]], at: str) -> tuple[bytes, int]:
    """Verified copies as T3000 text, exact byte code and digests. groups: (slot row, versions, recommended) per program."""
    mem, count = io.BytesIO(), 0
    meta: dict[str, Any] = {"controller": instance, "name": name, "exported_at": at, "programs": []}
    with zipfile.ZipFile(mem, "w", zipfile.ZIP_DEFLATED) as z:
        for row, rows, best in groups:
            part = {"program": row["slot"], "description": row["description"], "state": row["state_label"], "reported_size": row["reported_size"],
                    "last_good": best["id"] if best else None, "copies": []}
            for n, v in enumerate(v for v in rows if v["kind"] in (COMPLETE, SEED)):
                count += 1
                stem = f"PRG{row['slot']:02d}/" + ("last-good" if best and v["id"] == best["id"] else f"{'seed' if v['kind'] == SEED else 'copy'}-{n + 1:02d}")
                z.writestr(f"{stem}.txt", "\r\n".join(lines_of(v["listing"])).encode("latin-1", "replace") + b"\r\n")
                z.writestr(f"{stem}.bin", bytes.fromhex(v["code_hex"]))
                part["copies"].append({"file": stem, **{k: v[k] for k in ("id", "at", "kind", "origin", "source", "used", "logic", "sha256", "code_hex")}})
            meta["programs"].append(part)
        z.writestr("recovery.json", json.dumps(meta, indent=1))
        z.writestr("README.txt", (
            f"Stored program copies of controller {instance} ({name}), exported {at} by BAS Wire Sheet.\r\n\r\n"
            "last-good: the newest complete copy of the program. copy-NN: older or replaced versions. seed-NN: placeholders, not control programs.\r\n"
            ".txt is the T3000 listing, .bin the exact byte code. recovery.json has the time, size, SHA-256 and logic digest of each copy.\r\n"
            "Each copy belongs only to the controller and program number it is listed under.\r\n").encode("latin-1", "replace"))
    return mem.getvalue(), count


# ---------------- after the write ----------------
def verify_written(client, instance: int, slot: int, image: bytes, others: dict[int, str]) -> list[dict]:
    """Read the slot again, apart from the readback of the transfer itself. others: status records of the other programs
    before the write."""
    if client.identify() != instance:
        raise t3000_bacnet.BacnetError("Another controller answered at this address after the write")
    status = t3000_bacnet.describe_status(client.read_point(slot - 1))
    code = client.read_code(slot - 1)
    used = t3000_bacnet.code_used_length(code)
    want = hashlib.sha256(image).hexdigest()
    changed = [n for n, was in other_records(client, slot).items() if others.get(n) != was]

    def row(key: str, label: str, ok: bool, detail: str, block: bool = True) -> dict:
        return {"key": key, "label": label, "result": "pass" if ok else "fail" if block else "warning", "detail": detail}

    sha = hashlib.sha256(code[:used]).hexdigest() if used else ""
    logic = t3000_import.logic_digest(code) if used else ""
    return [
        row("code", "Code read back", sha == want, f"{used} bytes, SHA-256 {sha[:16] or 'none'}"),
        row("logic", "Logic equivalence", bool(logic) and logic == t3000_import.logic_digest(_image(image)), "Same logic digest as the stored copy" if logic else "No logic was read"),
        row("size", "Size in the slot record", status["bytes"] == t3000_bacnet.run_size(len(image)), f"{status['bytes']} bytes"),
        row("stopped", "Program stopped", not status["on"], "OFF: an operator starts it separately" if not status["on"] else "The program is ON"),
        row("others", "Other programs", not changed, "The records of the other 15 programs did not change" if not changed else
            f"The records of programs {', '.join(map(str, changed))} changed meanwhile (not written by this recovery)", block=False),
    ]


def other_records(client, slot: int) -> dict[int, str]:
    return {i + 1: t3000_bacnet.stable_status(client.read_point(i)).hex() for i in range(16) if i != slot - 1}
