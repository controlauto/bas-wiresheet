"""Point mapping of T3000 program sheets: what New from Template accepts and what may be compiled or sent (no Home
Assistant imports). The editor's dialog applies the same input rules (frontend/src/templates.js)."""
from __future__ import annotations

import copy
import json
import re
from typing import Any

from . import macros, panels
from .t3000_basic import POINT_LIMITS, expand_points, parse_point
from .t3000_policy import port_kind

POINT_RE = re.compile(r"^(IN|OUT|VAR)([1-9]\d{0,2})$")
ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,64}$")


def _range_text(kind: str) -> str:
    return f"{kind}1-{POINT_LIMITS[kind]}"


def input_types(item: dict) -> tuple[str, ...]:
    """Point categories a template input accepts, from what its default is: a sensor (IN or a VAR fed from the network),
    a physical command (OUT, or a VAR while testing), or an internal value (VAR only)."""
    default = str(item.get("default", ""))
    if item.get("exclusive") or default.startswith("VAR"):
        return ("VAR",)
    return ("IN", "VAR") if default.startswith("IN") else ("OUT", "VAR")


def _value(item: dict, values: dict) -> str:
    v = values.get(item["key"])
    return str(item.get("default", "") if v is None else v).strip()


def _work_vars(tpl: dict) -> set[str]:
    used: set[str] = set()
    for item in tpl.get("sheets") or []:
        used.update(expand_points((item["sheet"].get("t3000") or {}).get("work_vars")))
    return used


def template_issues(tpl: dict, values: dict, model: str | None = None) -> tuple[dict[str, str], list[str]]:
    """({input key: why it is refused}, [checks that could not be made])."""
    out: dict[str, str] = {}
    pending: list[str] = []
    inputs = tpl["template"]["inputs"]
    slots = [i for i in inputs if i["key"].startswith("program_")]
    for i in inputs:
        v = _value(i, values)
        if i in slots:
            if not v.isdigit() or not 1 <= int(v) <= 16:
                out[i["key"]] = "A program slot from 1 to 16"
        elif i.get("kind") == "integer":
            if not v.isdigit() or not 1 <= int(v) < 4194303:
                out[i["key"]] = "A BACnet device instance"
        else:
            m = POINT_RE.match(v.upper())
            types = input_types(i)
            if not m:
                out[i["key"]] = "IN, OUT or VAR and its number"
            elif m.group(1) not in types:
                out[i["key"]] = f"{' or '.join(types)} only"
            elif int(m.group(2)) > POINT_LIMITS[m.group(1)]:
                out[i["key"]] = f"{m.group(1)} goes from {_range_text(m.group(1))}"
    numbers = {i["key"]: int(_value(i, values)) for i in slots if i["key"] not in out}
    for key, n in numbers.items():
        if list(numbers.values()).count(n) > 1:
            out[key] = "Each program of this template needs its own slot on the controller"
    points = [i for i in inputs if i.get("kind") == "point" and i["key"] not in out]
    work = _work_vars(tpl)
    for i in points:
        v = _value(i, values).upper()
        if v in work:
            out[i["key"]] = f"{v} is a work variable of this template's programs"
            continue
        other = next((o for o in points if o is not i and (i.get("exclusive") or o.get("exclusive")) and _value(o, values).upper() == v), None)
        if other:
            out[i["key"]] = f"{v} is used twice; {(i if i.get('exclusive') else other)['label']} needs a variable of its own"
    # one writer per point across every program of the set (any number of readers)
    writers: dict[str, list[str]] = {}
    for item in tpl.get("sheets") or []:
        for b in item["sheet"].get("blocks") or []:
            m = re.fullmatch(r"\{\{(\w+)\}\}", str((b.get("params") or {}).get("point", ""))) if b.get("type") == "t3_write" else None
            i = m and next((x for x in points if x["key"] == m.group(1)), None)
            if i:
                writers.setdefault(_value(i, values).upper(), []).append(i["key"])
    for point, keys in writers.items():
        if len(keys) > 1:
            names = [next(x["label"] for x in inputs if x["key"] == k) for k in keys]
            for k in keys:
                out.setdefault(k, f"{point} would be written twice: {' and '.join(dict.fromkeys(names))}")
    # analog outputs, when the model says which ports can do it
    for i in points:
        v = _value(i, values).upper()
        if i.get("signal") == "analog" and v.startswith("OUT") and i["key"] not in out:
            kind = port_kind(model, "OUT", int(v[3:]))
            if kind == "physical-digital":
                out[i["key"]] = f"{v} is a digital output of the {model}: this command needs an analog output"
            elif kind == "unknown":
                pending.append(f"{v} ({i['label']}): the controller model is unknown, so it is not checked that this is an analog output")
    return out, pending


def instantiate(tpl: dict, base_id: str, name: str, values: dict, model: str | None = None) -> tuple[list[dict], list[str]]:
    """The program sheets of a template with the operator's points. Raises ValueError with the input problems."""
    if not ID_RE.match(base_id or "") or not str(name or "").strip():
        raise ValueError("A sheet name is required")
    issues, pending = template_issues(tpl, values, model)
    if issues:
        raise ValueError("; ".join(f"{k}: {v}" for k, v in issues.items()))
    inputs = tpl["template"]["inputs"]
    many = len(tpl["sheets"]) > 1
    out = []
    for item in tpl["sheets"]:
        txt = json.dumps(item["sheet"]).replace("{{set}}", base_id)
        for i in inputs:
            v = _value(i, values)
            txt = txt.replace(json.dumps("{{%s}}" % i["key"]), str(int(v))) if i.get("kind") == "integer" else txt.replace("{{%s}}" % i["key"], v.upper())
        sheet = json.loads(txt)
        sheet.update({"id": f"{base_id}{item.get('suffix', '')}", "name": f"{name.strip()} - {item['title']}" if many else name.strip(),
                      "description": " ".join(f"{tpl['template']['description']} {item.get('note') or ''} Created from template \"{tpl['template']['name']}\".".split())})
        out.append(sheet)
    return out, pending


# ---------------- compile and send: edited and imported sheets ----------------
def flat_blocks(sheet: dict) -> tuple[list[dict], list[dict]]:
    """The basic blocks and wires a sheet runs (HVAC blocks and controller faceplates expanded)."""
    flat = macros.expand(sheet)[0] if macros.has_macros(sheet) else sheet
    if panels.has_panels(flat):
        flat = panels.expand(flat)[0]
    return flat.get("blocks") or [], flat.get("wires") or []


def writes_of(sheet: dict) -> dict[str, str]:
    """{point: label of the block that writes it}."""
    out: dict[str, str] = {}
    for b in flat_blocks(sheet)[0]:
        if b.get("type") == "t3_write":
            parsed = parse_point((b.get("params") or {}).get("point"))
            if parsed:
                out[f"{parsed[0]}{parsed[1]}"] = b.get("label") or b.get("id")
    return out


def _set_of(sheet: dict) -> tuple[Any, Any, Any] | None:
    t3 = sheet.get("t3000") or {}
    meta = t3.get("template")
    if not isinstance(meta, dict) or not meta.get("set"):
        return None
    return (meta["set"], meta.get("part"), t3.get("device_instance"))


def mapping_issues(sheet: dict, others: list[dict], model: str | None = None) -> list[dict]:
    """Problems that only show with the controller and the other programs known. others: [{"id", "name", "sheet",
    "slot_loaded": bool}] - the latest content of other T3000 sheets and of what they have loaded."""
    issues: list[dict] = []
    t3 = sheet.get("t3000") or {}
    if t3.get("imported"):
        return issues
    writes = writes_of(sheet)
    mine = _set_of(sheet)
    reported: set[str] = set()
    for o in others:
        other = o["sheet"]
        ot3 = other.get("t3000") or {}
        if o["id"] == sheet.get("id") or ot3.get("device_instance") != t3.get("device_instance") or ot3.get("imported"):
            continue
        theirs = _set_of(other)
        same_set = bool(mine and theirs and mine[0] == theirs[0] and mine[1] != theirs[1])
        if not same_set and not (o.get("slot_loaded") and ot3.get("program_slot") != t3.get("program_slot")):
            continue
        if same_set:  # a point of this program must not be a scratch variable of the other one
            try:
                theirs_work = set(expand_points(ot3.get("work_vars")))
            except ValueError:
                theirs_work = set()
            used = {f"{p[0]}{p[1]}" for b in flat_blocks(sheet)[0] if b.get("type") in ("t3_read", "t3_write")
                    for p in [parse_point((b.get("params") or {}).get("point"))] if p}
            for point in sorted(used & theirs_work):
                issues.append({"severity": "error", "code": "t3_set_work_var",
                               "message": f"{point} is a work variable of \"{o['name']}\", the other program of this template"})
        for point in sorted(set(writes) & set(writes_of(other))):
            if point in reported:
                continue
            reported.add(point)
            if same_set:
                issues.append({"severity": "error", "code": "t3_set_write_twice",
                               "message": f"{point} is also written by \"{o['name']}\", the other program of this template: one writer per point"})
            else:
                issues.append({"severity": "warning", "code": "t3_shared_write",
                               "message": f"{point} is also written by \"{o['name']}\", loaded on program {ot3.get('program_slot')} of this controller"})
    for b in flat_blocks(sheet)[0]:
        if b.get("type") != "t3_write" or b.get("signal") != "analog":
            continue
        parsed = parse_point((b.get("params") or {}).get("point"))
        if not parsed or parsed[0] != "OUT":
            continue
        kind = port_kind(model, "OUT", parsed[1])
        if kind == "physical-digital":
            issues.append({"severity": "error", "code": "t3_port_type", "block": b.get("id"),
                           "message": f"OUT{parsed[1]} is a digital output of the {model}: {b.get('label') or 'this command'} needs an analog output"})
        elif kind == "unknown":
            issues.append({"severity": "warning", "code": "t3_port_unknown", "block": b.get("id"),
                           "message": f"Controller model unknown: it is not checked that OUT{parsed[1]} is an analog output"})
    return issues
