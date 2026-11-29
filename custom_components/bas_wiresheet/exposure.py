"""HVAC application block parameters exposed to Home Assistant.

A parameter of an HVAC block on a T3000 sheet can be exposed as Adjustable (the program reads it from a dedicated VAR
every scan; Home Assistant writes that VAR) or Read Only (the program writes its value to the VAR; Home Assistant shows
it). The program keeps running on its own in the controller: Home Assistant only changes a VAR.

A link is live only while the revision loaded on the controller (the slot's active association) uses that VAR for that
parameter. This module holds the rules; ExposureManager (HA side) owns the entities, the polling and the writes.
"""
from __future__ import annotations

import math
import re
from typing import Any

from . import slots

VAR_RE = re.compile(r"^VAR([1-9]\d{0,2})$")
PENDING, NEEDS_DEPLOY, NEEDS_INIT, AVAILABLE = "pending_assignment", "needs_deploy", "needs_init", "available"
STATUS_TEXT = {PENDING: "Pending VAR assignment", NEEDS_DEPLOY: "Needs a new deployment", NEEDS_INIT: "VAR needs initializing",
               AVAILABLE: "Available in the loaded revision"}


def key(sheet_id: str, block_id: str, param: str) -> str:
    return f"{sheet_id}:{block_id}:{param}"


def exposures_of(sheet: dict, catalog: dict) -> list[dict]:
    """Every exposed parameter of a T3000 sheet with its catalog metadata (assigned VAR or None)."""
    if not isinstance(sheet, dict) or sheet.get("mode") != "t3000":
        return []
    t3 = sheet.get("t3000") or {}
    out = []
    for b in sheet.get("blocks") or []:
        d = catalog.get(b.get("type")) if isinstance(b, dict) else None
        if not d or not d.get("macro") or not isinstance(b.get("expose"), dict):
            continue
        for p in d.get("params", []):
            e = b["expose"].get(p["id"])
            h = p.get("ha")
            if not e or not h:
                continue
            mode = "adjustable" if e.get("mode") == "adjustable" and h.get("mode") == "adjustable" else "read_only"
            var = str(e.get("var") or "").upper() or None
            if var and (not VAR_RE.match(var) or int(var[3:]) > 128):
                var = None
            value = (b.get("params") or {}).get(p["id"], p.get("default"))
            out.append({"key": key(sheet["id"], b["id"], p["id"]), "sheet_id": sheet["id"], "sheet_name": sheet.get("name") or sheet["id"],
                        "block": b["id"], "block_label": b.get("label") or d.get("label") or b["type"], "block_type": b["type"],
                        "param": p["id"], "param_label": p.get("label") or p["id"], "mode": mode, "var": var,
                        "unit": h.get("unit") or "", "min": h.get("min"), "max": h.get("max"), "step": h.get("step"), "design_value": value,
                        "instance": t3.get("device_instance"), "slot": t3.get("program_slot")})
    return out


def entity_name(x: dict) -> str:
    return f"{x['sheet_name']} {x['block_label']} {x['param_label']}"


def linked(repo_sheets: list[dict], get_revision, catalog: dict) -> dict[str, dict]:
    """Exposures used by the revision loaded on each slot (active associations): {key: exposure + rev + target}."""
    out: dict[str, dict] = {}
    for a in slots.associations(repo_sheets):
        if a["status"] not in slots.ACTIVE or a.get("rev") is None:
            continue  # only a verified load of a known revision links entities (and accepts adjustments)
        try:
            sheet = get_revision(a["sheet_id"], a["rev"])
        except Exception:  # noqa: BLE001 - a revision past the history limit: nothing to link
            continue
        inst, slot = slots.split_target(a["target"])
        for x in exposures_of(sheet, catalog):
            if x["var"] and x["instance"] == inst and x["slot"] == slot:
                out[x["key"]] = {**x, "rev": a["rev"], "target": a["target"]}
    return out


def status_of(x: dict, live: dict[str, dict], initialized: set[str], value: float | None) -> str:
    """Link status of a draft exposure: what it still needs before Home Assistant can use it."""
    if not x["var"]:
        return PENDING
    cur = live.get(x["key"])
    if not cur or cur["var"] != x["var"] or cur["mode"] != x["mode"]:
        if x["mode"] == "adjustable":
            # the controller's value decides; the initialization record only counts when the value could not be read
            if value is not None and not in_range(x, value):
                return NEEDS_INIT
            if value is None and f"{x['instance']}:{x['var']}" not in initialized:
                return NEEDS_INIT
        return NEEDS_DEPLOY
    return AVAILABLE


def in_range(x: dict, value: Any) -> bool:
    if not isinstance(value, (int, float)) or isinstance(value, bool) or not math.isfinite(value):
        return False
    lo, hi = x.get("min"), x.get("max")
    return (lo is None or value >= lo - 1e-9) and (hi is None or value <= hi + 1e-9)


def check_setting(x: dict, value: Any, others: dict[str, float], relations: list[list[str]]) -> str | None:
    """Why this value cannot be set (None: it can). others: the current values of the block's other parameters."""
    if x["mode"] != "adjustable":
        return f"{x['param_label']} is read only"
    if not isinstance(value, (int, float)) or isinstance(value, bool) or not math.isfinite(value):
        return "The value must be a number"
    if not in_range(x, value):
        return f"{x['param_label']} must be between {x['min']} and {x['max']} {x['unit']}".rstrip()
    for a, op, b in relations:
        if x["param"] not in (a, b):
            continue
        va = value if a == x["param"] else others.get(a)
        vb = value if b == x["param"] else others.get(b)
        if va is None or vb is None:
            continue
        if op == "<" and not va < vb:
            return f"{a} must stay below {b} ({va} vs {vb})"
    return None
