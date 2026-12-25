"""Full controller backup ("snapshot") of a TEMCO T3 controller: read, compare and selective restore.

A snapshot holds the raw T3000 records, so it can be compared field by field and written back exactly:
programs (status + code), IN/OUT/VAR points, PID controllers, weekly routines (record, times, ON/OFF flags),
annual routines (record, days), controller settings and monitor definitions.
Settings are kept for reference only and are never restored (they hold the network configuration).
"""
from __future__ import annotations

import difflib
import hashlib
from datetime import UTC, datetime
from typing import Any, Callable

from . import t3000_bacnet as tb
from . import t3000_points as tp
from . import t3000_settings as ts
from . import t3000_tables as tt

SNAPSHOT_VERSION = 1
MONITOR_CMD, MONITOR_SIZE, MONITOR_COUNT = 10, 104, 12
POINT_KINDS = ("OUT", "IN", "VAR")
RESTORABLE = ("program", "OUT", "IN", "VAR", "pid", "weekly", "annual")


def _read_monitor(client, index: int) -> bytes:
    data = tb.read_checked(client, tb.header(tb.PRIVATE_LEN, MONITOR_CMD, index, MONITOR_SIZE),
                           lambda d: len(d) == tb.PRIVATE_LEN + MONITOR_SIZE and d[2] == MONITOR_CMD, f"reading monitor {index + 1}")
    return data[tb.PRIVATE_LEN:]


def _optional(fn):
    try:
        return fn().hex()
    except (tb.BacnetError, tb.UploadRefused):
        return None  # e.g. firmware without the schedule flag table


def count_steps() -> int:
    return 16 * 2 + len(POINT_KINDS) + 16 + 8 * 3 + 4 * 2 + 1 + 1


def take(client, instance: int, progress: Callable[[int], None] | None = None) -> dict[str, Any]:
    """Read everything. progress(n) is called with the number of records read so far."""
    if client.identify() != instance:
        raise tb.UploadRefused("Wrong controller at this address")
    n = 0

    def step(value):
        nonlocal n
        n += 1
        if progress:
            progress(n)
        return value

    snap: dict[str, Any] = {"version": SNAPSHOT_VERSION, "instance": instance, "taken_at": datetime.now(UTC).isoformat()}
    settings = step(ts.read_raw(client))
    snap["settings"] = settings.hex()
    snap["panel"] = settings[ts.PANEL_NUMBER_OFFSET]
    programs = []
    for i in range(16):
        status = step(client.read_point(i))
        code = client.read_code(i)
        used = tb.code_used_length(code)
        programs.append({"status": status.hex(), "code": step(code[:used]).hex()})
    snap["programs"] = programs
    snap["points"] = {k: [r.hex() for r in step(tp.read_all(client, k))] for k in POINT_KINDS}
    snap["pid"] = [step(tt.read_table(client, "pid", i)).hex() for i in range(1, 17)]
    snap["weekly"] = [{"record": step(tt.read_table(client, "weekly", i)).hex(),
                       "times": step(tt.read_table(client, "weekly_times", i)).hex(),
                       "flags": step(_optional(lambda i=i: tt.read_table(client, "weekly_flags", i)))} for i in range(1, 9)]
    snap["annual"] = [{"record": step(tt.read_table(client, "annual", i)).hex(),
                       "days": step(tt.read_table(client, "annual_days", i)).hex()} for i in range(1, 5)]
    snap["monitors"] = [r.hex() for r in step(tb.read_range(client, MONITOR_CMD, 0, MONITOR_COUNT, MONITOR_SIZE, 4))]
    return snap


# ---------------- summary and comparison ----------------

def _program_info(p: dict) -> dict:
    status = bytes.fromhex(p["status"])
    d = tb.describe_status(status)
    return {"used": len(bytes.fromhex(p["code"])), "on": bool(status[tb.ON_OFF_OFFSET]), "label": d.get("label") or "", "description": d.get("description") or ""}


def summary(snap: dict) -> dict:
    progs = [_program_info(p) for p in snap["programs"]]
    named = lambda k: sum(1 for h in snap["points"][k] if tp.decode(k, bytes.fromhex(h))["label"].strip())  # noqa: E731
    return {"programs_used": sum(1 for p in progs if p["used"]), "programs_on": sum(1 for p in progs if p["used"] and p["on"]),
            "points_labelled": {k: named(k) for k in POINT_KINDS}, "panel": snap.get("panel"),
            "pid_used": sum(1 for h in snap["pid"] if tt.decode_pid(bytes.fromhex(h)).get("used"))}


POINT_FIELDS = ("description", "label", "auto_manual", "digital_analog", "range", "value")
PID_FIELDS = ("input", "setpoint", "action", "proportional", "reset", "rate", "bias", "auto_manual")


def _listing(code: bytes, decompile) -> list[str]:
    if not code:
        return []
    try:
        return decompile(code).splitlines()
    except Exception:  # noqa: BLE001 - compiler unavailable (e.g. ARM host): fall back to a byte comparison
        return [f"<{len(code)} bytes, sha {code.hex()[:12]}…>"]


def compare(a: dict, b: dict, decompile=None) -> list[dict]:
    """Changes from snapshot a (older / reference) to b. Each: {item, section, field, before, after[, diff]}."""
    out: list[dict] = []
    for i, (pa, pb) in enumerate(zip(a["programs"], b["programs"]), start=1):
        ia, ib = _program_info(pa), _program_info(pb)
        if pa["code"] != pb["code"]:
            entry = {"item": f"program:{i}", "section": "Programs", "field": "code", "before": f"{ia['used']} bytes", "after": f"{ib['used']} bytes"}
            if decompile:
                entry["diff"] = list(difflib.unified_diff(_listing(bytes.fromhex(pa["code"]), decompile), _listing(bytes.fromhex(pb["code"]), decompile),
                                                          "before", "after", lineterm="", n=1))[2:]
            out.append(entry)
        if ia["used"] and ib["used"] and ia["on"] != ib["on"]:
            out.append({"item": f"program:{i}", "section": "Programs", "field": "on", "before": ia["on"], "after": ib["on"]})
    for k in POINT_KINDS:
        for i, (ha, hb) in enumerate(zip(a["points"][k], b["points"][k]), start=1):
            if ha == hb:
                continue
            da, db = tp.decode(k, bytes.fromhex(ha)), tp.decode(k, bytes.fromhex(hb))
            for f in POINT_FIELDS:
                if f == "value" and (k == "IN" or db["auto_manual"] == "auto"):
                    continue  # live values: only a manual value is configuration
                if da.get(f) != db.get(f):
                    out.append({"item": f"{k}:{i}", "section": {"OUT": "Outputs", "IN": "Inputs", "VAR": "Variables"}[k], "field": f, "before": da.get(f), "after": db.get(f)})
    for i, (ha, hb) in enumerate(zip(a["pid"], b["pid"]), start=1):
        if ha != hb:
            da, db = tt.decode_pid(bytes.fromhex(ha)), tt.decode_pid(bytes.fromhex(hb))
            for f in PID_FIELDS:
                if da.get(f) != db.get(f):
                    out.append({"item": f"pid:{i}", "section": "PID", "field": f, "before": da.get(f), "after": db.get(f)})
    for i, (wa, wb) in enumerate(zip(a["weekly"], b["weekly"]), start=1):
        ta = tt.decode_times(bytes.fromhex(wa["times"]), bytes.fromhex(wa["flags"]) if wa.get("flags") else None)
        tb_ = tt.decode_times(bytes.fromhex(wb["times"]), bytes.fromhex(wb["flags"]) if wb.get("flags") else None)
        if ta != tb_:
            for d, (x, y) in enumerate(zip(ta, tb_)):
                if x != y:
                    out.append({"item": f"weekly:{i}", "section": "Schedules", "field": tt.DAYS[d], "before": x, "after": y})
        ra, rb = tt.decode_weekly(bytes.fromhex(wa["record"])), tt.decode_weekly(bytes.fromhex(wb["record"]))
        for f in ("label", "description", "auto_manual"):
            if ra.get(f) != rb.get(f):
                out.append({"item": f"weekly:{i}", "section": "Schedules", "field": f, "before": ra.get(f), "after": rb.get(f)})
    for i, (wa, wb) in enumerate(zip(a["annual"], b["annual"]), start=1):
        if wa["days"] != wb["days"]:
            year = datetime.now(UTC).year
            da, db = set(tt.decode_days(bytes.fromhex(wa["days"]), year)), set(tt.decode_days(bytes.fromhex(wb["days"]), year))
            out.append({"item": f"annual:{i}", "section": "Holidays", "field": "days", "before": sorted(da - db), "after": sorted(db - da)})
    return out


# ---------------- restore ----------------
# Every item is checked completely before its first write, every persistent field it wrote is read back, and the result
# says what the controller holds now:
#   ok         everything written was read back
#   partial    some of it holds the snapshot's content, some does not
#   failed     nothing of the item changed
#   uncertain  it could not be read back

COUNTS = {"program": 16, "OUT": 64, "IN": 64, "VAR": 128, "pid": 16, "weekly": 8, "annual": 4}
# PID: input_value is measured; the output belongs to the loop in auto; the setpoint value is live when it comes from a point
PID_VERIFY = ("input", "setpoint", "units", "auto_manual", "action", "i_time_unit", "sample_time", "proportional", "reset", "rate", "bias")
# Routine records: byte 30 is the present ON/OFF state (computed by the controller in auto), 32-33 are the present values
# of the override points.
WEEKLY_LIVE, ANNUAL_LIVE = (32, 33), ()


def check_item(snap: dict, instance: int, item: str) -> tuple[str, int]:
    """Type, index, controller and content of one item of a snapshot. Raises UploadRefused; touches nothing."""
    kind, _, num = item.partition(":")
    if kind not in RESTORABLE or not num.isdigit():
        raise tb.UploadRefused(f"{item} cannot be restored")
    index = int(num)
    if not 1 <= index <= COUNTS[kind]:
        raise tb.UploadRefused(f"{item} does not exist (1-{COUNTS[kind]})")
    if snap.get("instance") != instance or snap.get("version") != SNAPSHOT_VERSION:
        raise tb.UploadRefused("This snapshot belongs to another controller or another format")
    try:
        if kind == "program":
            p = snap["programs"][index - 1]
            code = bytes.fromhex(p["code"])
            if len(bytes.fromhex(p["status"])) != tb.PROGRAM_POINT_SIZE or len(code) >= tb.CODE_SIZE or (code and tb.code_used_length(code) != len(code)):
                raise ValueError("program")
        elif kind in POINT_KINDS:
            if len(bytes.fromhex(snap["points"][kind][index - 1])) != tp.KINDS[kind][1]:
                raise ValueError("point")
        elif kind == "pid":
            if len(bytes.fromhex(snap["pid"][index - 1])) != tt.TABLES["pid"][1]:
                raise ValueError("pid")
        elif kind == "weekly":
            w = snap["weekly"][index - 1]
            for name, key in (("weekly", "record"), ("weekly_times", "times"), ("weekly_flags", "flags")):
                if (w.get(key) or key != "flags") and len(bytes.fromhex(w[key])) != tt.TABLES[name][1]:
                    raise ValueError(key)
        else:
            w = snap["annual"][index - 1]
            for name, key in (("annual", "record"), ("annual_days", "days")):
                if len(bytes.fromhex(w[key])) != tt.TABLES[name][1]:
                    raise ValueError(key)
    except (KeyError, IndexError, TypeError, ValueError) as err:
        raise tb.UploadRefused(f"The snapshot content of {item} is damaged or incomplete") from err
    return kind, index


def _routine_same(live: tuple[int, ...]):
    def same(want: bytes, have: bytes) -> list[str]:
        skip = set(live) | ({30} if not want[31] else set())
        return ["record"] if any(a != b for i, (a, b) in enumerate(zip(want, have)) if i not in skip) or len(want) != len(have) else []
    return same


def _bytes_same(name: str):
    return lambda want, have: [] if want == have else [name]


def _point_same(kind: str):
    def same(want: bytes, have: bytes) -> list[str]:
        a, b = tp.decode(kind, want), tp.decode(kind, have)
        fields = [*POINT_FIELDS, *(("calibration", "filter") if kind == "IN" else ())]
        return [f for f in fields if not (f == "value" and (kind == "IN" or a["auto_manual"] == "auto")) and a.get(f) != b.get(f)]
    return same


def _pid_same(want: bytes, have: bytes) -> list[str]:
    a, b = tt.decode_pid(want), tt.decode_pid(have)
    fields = [*PID_VERIFY, *(("setpoint_value",) if not a.get("setpoint") else ()), *(("output",) if a.get("auto_manual") == "manual" else ())]
    return [f for f in fields if a.get(f) != b.get(f)]


def _parts(client, snap: dict, kind: str, index: int) -> list[tuple]:
    """(name, wanted bytes, write(bytes), read(), differences(want, have)) in the order they are written."""
    def table(name, part, raw, same):
        return (part, raw, lambda b: tt.write_table(client, name, index, b), lambda: tt.read_table(client, name, index), same)

    if kind in POINT_KINDS:
        return [(kind, bytes.fromhex(snap["points"][kind][index - 1]), lambda b: tp.write_struct(client, kind, index, b),
                 lambda: tp.read_struct(client, kind, index), _point_same(kind))]
    if kind == "pid":
        return [table("pid", "pid", bytes.fromhex(snap["pid"][index - 1]), _pid_same)]
    if kind == "weekly":
        w = snap["weekly"][index - 1]
        out = []
        if w.get("flags"):
            out.append(table("weekly_flags", "flags", bytes.fromhex(w["flags"]), _bytes_same("flags")))
        out.append(table("weekly_times", "times", bytes.fromhex(w["times"]), _bytes_same("times")))
        out.append(table("weekly", "record", bytes.fromhex(w["record"]), _routine_same(WEEKLY_LIVE)))
        return out
    w = snap["annual"][index - 1]
    return [table("annual_days", "days", bytes.fromhex(w["days"]), _bytes_same("days")),
            table("annual", "record", bytes.fromhex(w["record"]), _routine_same(ANNUAL_LIVE))]


def _result(item: str, status: str, error: str | None = None, **extra) -> dict:
    return {"item": item, "status": status, "ok": status == "ok", **({"error": error} if error else {}), **extra}


def restore_item(client, instance: int, snap: dict, item: str, allowed_slots: list[int], digest, check=None) -> dict:
    """Write one item of a snapshot back to the controller and verify it. item: 'program:3', 'OUT:7', 'pid:1', ...

    check(client, kind, index, wanted) raises UploadRefused for locked points and equipment; it runs before any write.
    """
    kind, index = check_item(snap, instance, item)
    if client.identify() != instance:
        raise tb.UploadRefused("This snapshot belongs to another controller")
    if kind == "program":
        return _restore_program(client, instance, snap["programs"][index - 1], index, allowed_slots, digest, check)
    parts = _parts(client, snap, kind, index)
    if check:
        check(client, kind, index, parts[-1][1])
    before = {}
    for name, _want, _write, read, _same in parts:
        try:
            before[name] = read()
        except (tb.BacnetError, tb.UploadRefused) as err:
            return _result(item, "failed", f"Nothing was written: {name} cannot be read ({err})", parts={name: "unreadable"})
    error = None
    for name, want, write, _read, _same in parts:
        try:
            write(want)
        except Exception as err:  # noqa: BLE001 - stop writing, then see what the controller holds
            error = f"Writing {name} failed: {err}"
            break
    states, unread, changed, wrong = {}, False, False, []
    for name, want, _write, read, same in parts:
        try:
            have = read()
        except Exception:  # noqa: BLE001
            states[name], unread = "unreadable", True
            continue
        diff = same(want, have)
        changed = changed or have != before[name]
        states[name] = "ok" if not diff else ("unchanged" if have == before[name] else "differs")
        wrong += diff
    if unread:
        return _result(item, "uncertain", error or "The item could not be read back", parts=states)
    if not wrong:
        return _result(item, "ok", None, parts=states)
    what = error or f"The controller did not keep {', '.join(dict.fromkeys(wrong))}"
    return _result(item, "partial" if changed else "failed", f"{item}: {what}", parts=states)


def _restore_program(client, instance: int, p: dict, slot: int, allowed_slots: list[int], digest, check=None) -> dict:
    item = f"program:{slot}"
    if slot not in allowed_slots:  # also for emptying a slot or only changing ON/OFF
        raise tb.UploadRefused(f"Program {slot} is not enabled for writing")
    code = bytes.fromhex(p["code"])
    want_on = bool(bytes.fromhex(p["status"])[tb.ON_OFF_OFFSET])
    if check:
        check(client, "program", slot, code)
    current = client.read_code(slot - 1)
    had = tb.code_used_length(current)
    if not code and tb.describe_status(bytes.fromhex(p["status"]))["bytes"]:
        raise tb.UploadRefused(f"Program {slot} had no readable code when this backup was taken (inconsistent readback): the slot is not emptied from it")
    if not code:
        if not had and tb.describe_status(client.read_point(slot - 1))["bytes"]:
            raise tb.UploadRefused(f"Program {slot} reports a size but its code reads empty (inconsistent readback): the slot is not touched")
        if not had:
            return _result(item, "ok", action="already empty")
        try:
            tb.remove_program(client, instance, slot)
        except tb.UploadRefused:
            raise
        except Exception as err:  # noqa: BLE001
            return _result(item, "uncertain", f"Emptying the slot was not verified: {err}")
        return _result(item, "ok", action="emptied")
    action, written = "same code", False
    if had and digest(current) == digest(code):
        pass
    else:
        if had:
            plan, backup = tb.plan_replace(client, instance, slot, allowed_slots, code, digest)
            result = tb.apply_replace(client, plan, code, backup, plan.token, digest)
        else:
            plan, backup = tb.plan_upload(client, instance, slot, allowed_slots, code, allow_replace=True)
            result = tb.apply_upload(client, plan, code, backup, plan.token)
        if not result.get("ok"):
            return _result(item, "failed" if result.get("restored") else "uncertain", result.get("error"),
                           previous_restored=bool(result.get("restored")))
        action, written = "written", True
    try:
        if want_on:
            tb.start_program(client, instance, slot, hashlib.sha256(code).hexdigest(), digest(code), digest)
        else:
            tb.stop_program(client, instance, slot)
    except Exception as err:  # noqa: BLE001 - the code is verified; only ON/OFF is not
        return _result(item, "partial" if written else "failed", f"The code is in the slot but ON/OFF was not set: {err}", action=action)
    return _result(item, "ok", action=action, on=want_on)


def overall(results: list[dict]) -> str:
    states = {r.get("status") for r in results}
    if states <= {"ok"}:
        return "ok"
    if "uncertain" in states:
        return "uncertain"
    if states == {"failed"}:
        return "failed"
    return "partial"
