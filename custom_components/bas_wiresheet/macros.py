"""HVAC application blocks (Economizer, Heating Valve, Lead/Lag Pumps, …) are macros: each is defined once in
runtime/blocks.json as a small circuit of basic blocks and expanded before validation, compilation and running, so it
behaves the same in the browser, Node-RED, Home Assistant and on a T3000 controller. The same expansion exists in
runtime/runtime.js (expandMacros); keep them equal.
"""
from __future__ import annotations

import copy
import json
import re
from pathlib import Path
from typing import Any

SEP = "__"
_CATALOG: dict | None = None


def catalog() -> dict:
    global _CATALOG
    if _CATALOG is None:
        _CATALOG = json.loads((Path(__file__).parent / "runtime" / "blocks.json").read_text(encoding="utf-8"))["blocks"]
    return _CATALOG


def has_macros(sheet: Any, blocks: dict | None = None) -> bool:
    blocks = blocks or catalog()
    return isinstance(sheet, dict) and isinstance(sheet.get("blocks"), list) and any(
        isinstance(b, dict) and (blocks.get(b.get("type")) or {}).get("macro") for b in sheet["blocks"])


def _resolve(value: Any, params: dict) -> Any:
    if isinstance(value, str) and value.startswith("$"):
        return params.get(value[1:])
    return value


def _ref(macro_id: str, ref: str) -> tuple[str, str]:
    block, port = ref.split(".", 1)
    return f"{macro_id}{SEP}{block}", port


VAR_RE = re.compile(r"^VAR([1-9]\d{0,2})$")


def exposed(m: dict, d: dict) -> tuple[dict[str, str], dict[str, str]]:
    """Parameters of an HVAC block exposed to Home Assistant with a VAR: (adjustable {param: VAR}, read_only {param: VAR}).
    Only parameters the catalog marks exposable count; an adjustable one must be marked adjustable."""
    adj: dict[str, str] = {}
    ro: dict[str, str] = {}
    meta = {p["id"]: p.get("ha") for p in d.get("params", [])}
    for pid, e in (m.get("expose") or {}).items() if isinstance(m.get("expose"), dict) else []:
        h = meta.get(pid)
        var = str((e or {}).get("var") or "").upper()
        if not h or not VAR_RE.match(var) or int(var[3:]) > 128:
            continue
        if (e or {}).get("mode") == "adjustable" and h.get("mode") == "adjustable":
            adj[pid] = var
        elif (e or {}).get("mode") in ("read_only", "adjustable"):
            ro[pid] = var
    return adj, ro


def expand(sheet: dict, blocks: dict | None = None, expose: bool = False) -> tuple[dict, dict[str, str], dict[str, dict], list[dict]]:
    """Return (flat sheet, origin {inner block id: macro id}, outputs {macro id: {port: (inner id, port)}}, issues).

    expose=True (T3000 sheets, compiling and Live Monitoring): an adjustable parameter exposed to Home Assistant is read
    from its VAR (a constant becomes a T3000 Read; any other use becomes {"var": "VARn"}), and a read-only one is written
    to its VAR every scan, so the controller program keeps running on its own with the values set from Home Assistant."""
    blocks = blocks or catalog()
    if not has_macros(sheet, blocks):
        return sheet, {}, {}, []
    macros = {b["id"]: b for b in sheet["blocks"] if isinstance(b, dict) and (blocks.get(b.get("type")) or {}).get("macro") and isinstance(b.get("id"), str)}
    flat = {k: v for k, v in sheet.items() if k not in ("blocks", "wires")}
    out_blocks = [copy.deepcopy(b) for b in sheet["blocks"] if not (isinstance(b, dict) and b.get("id") in macros)]
    out_wires: list[Any] = []
    origin: dict[str, str] = {}
    outputs: dict[str, dict] = {}
    issues: list[dict] = []
    wired_inputs: set[tuple[str, str]] = set()
    for w in sheet.get("wires") or []:
        try:
            if w["to"]["block"] in macros:
                wired_inputs.add((w["to"]["block"], w["to"]["port"]))
        except (KeyError, TypeError):
            pass
    for mid, m in macros.items():
        d = blocks[m["type"]]
        spec = d["macro"]
        params = {p["id"]: p.get("default") for p in d.get("params", [])}
        params.update({k: v for k, v in (m.get("params") or {}).items() if v is not None})
        pos = copy.deepcopy(m.get("position") or {"x": 0, "y": 0})
        name = m.get("label") or d.get("label") or m["type"]
        adj, ro = exposed(m, d) if expose and sheet.get("mode") == "t3000" else ({}, {})
        meta = {p["id"]: p.get("ha") or {} for p in d.get("params", [])}

        def var_of(raw):
            """An adjustable parameter: read from its VAR every scan, with the design value as fallback whenever the VAR
            holds a value outside the parameter's limits (for example after a controller restart that cleared it)."""
            if not (isinstance(raw, str) and raw.startswith("$") and raw[1:] in adj):
                return None
            pid = raw[1:]
            return {"var": adj[pid], "min": meta[pid].get("min"), "max": meta[pid].get("max"), "fallback": params.get(pid)}

        for ib in spec["blocks"]:
            bid = f"{mid}{SEP}{ib['id']}"
            raw = ib.get("params") or {}
            out_blocks.append({"id": bid, "type": ib["type"], "label": f"{name} · {ib['id']}",
                               "params": {k: (var_of(v) or _resolve(v, params)) for k, v in raw.items()},
                               "position": copy.deepcopy(pos)})
            origin[bid] = mid
        for pid, var in sorted(ro.items()):  # read-only: the program publishes the value in its VAR every scan
            cid, wid = f"{mid}{SEP}ha_{pid}", f"{mid}{SEP}ha_{pid}_w"
            out_blocks.append({"id": cid, "type": "constant", "label": f"{name} · {pid}", "params": {"value_type": "number", "value": params.get(pid), "unit": ""},
                               "position": copy.deepcopy(pos)})
            out_blocks.append({"id": wid, "type": "t3_write", "label": f"{name} · {pid} → {var}", "params": {"point": var, "value_type": "number"},
                               "position": copy.deepcopy(pos)})
            out_wires.append({"id": f"{mid}{SEP}ha_{pid}_wire", "from": {"block": cid, "port": "value"}, "to": {"block": wid, "port": "in"}})
            origin[cid] = origin[wid] = mid
        for n, (src, dst) in enumerate(spec.get("wires", [])):
            fb, fp = _ref(mid, src)
            tb, tp = _ref(mid, dst)
            out_wires.append({"id": f"{mid}{SEP}w{n}", "from": {"block": fb, "port": fp}, "to": {"block": tb, "port": tp}})
        outputs[mid] = {port: _ref(mid, ref) for port, ref in spec.get("outputs", {}).items()}
        for ip in d.get("inputs", []):
            port = ip["id"]
            if (mid, port) in wired_inputs:
                continue
            if port in spec.get("defaults", {}):
                value = _resolve(spec["defaults"][port], params)
                cid = f"{mid}{SEP}in_{port}"
                vt = "boolean" if isinstance(value, bool) else "number"
                out_blocks.append({"id": cid, "type": "constant", "label": f"{name} · {port}",
                                   "params": {"value_type": vt, "value": var_of(spec["defaults"][port]) or value, "unit": ""}, "position": copy.deepcopy(pos)})
                origin[cid] = mid
                for k, ref in enumerate(spec["inputs"].get(port, [])):
                    tb, tp = _ref(mid, ref)
                    out_wires.append({"id": f"{mid}{SEP}in_{port}_{k}", "from": {"block": cid, "port": "value"}, "to": {"block": tb, "port": tp}})
            elif ip.get("required"):
                issues.append({"severity": "error", "code": "input_unconnected", "message": f"Input {ip.get('label') or port} is not connected",
                               "block": mid, "port": port})
    for w in sheet.get("wires") or []:
        try:
            src, dst = w["from"], w["to"]
            fb, fp, tb, tp = src["block"], src["port"], dst["block"], dst["port"]
        except (KeyError, TypeError):
            out_wires.append(copy.deepcopy(w))
            continue
        frm = {"block": fb, "port": fp}
        if fb in macros:
            ref = outputs[fb].get(fp)
            if ref is None:
                issues.append({"severity": "error", "code": "unknown_port", "message": f"Unknown output {fp}", "block": fb, "wire": w.get("id")})
                continue
            frm = {"block": ref[0], "port": ref[1]}
        if tb in macros:
            targets = blocks[macros[tb]["type"]]["macro"]["inputs"].get(tp)
            if not targets:
                issues.append({"severity": "error", "code": "unknown_port", "message": f"Unknown input {tp}", "block": tb, "wire": w.get("id")})
                continue
            for k, ref in enumerate(targets):
                ib, iport = _ref(tb, ref)
                out_wires.append({**copy.deepcopy(w), "id": w.get("id") if k == 0 else f"{w.get('id')}{SEP}{k}", "from": dict(frm), "to": {"block": ib, "port": iport}})
            continue
        out_wires.append({**copy.deepcopy(w), "from": frm})
    flat["blocks"], flat["wires"] = out_blocks, out_wires
    if has_macros(flat, blocks):  # an HVAC block built with another one (VAV Reheat uses Heating Valve)
        flat, origin2, outputs2, issues2 = expand(flat, blocks, expose=False)
        present = {b["id"] for b in flat["blocks"]}
        merged = {k: origin.get(v, v) for k, v in origin2.items()}
        merged.update({k: v for k, v in origin.items() if k in present})
        outputs = {mid: {port: (outputs2.get(ref[0], {}).get(ref[1], ref)) for port, ref in ports.items()} for mid, ports in outputs.items()}
        issues += [{**i, "block": origin.get(i.get("block"), i.get("block"))} for i in issues2]
        origin = merged
    return flat, origin, outputs, issues


def map_issues(issues: list[dict], origin: dict[str, str]) -> list[dict]:
    """Issues found inside a macro are shown on the macro block (input-not-connected inside is reported once, on the macro)."""
    out = []
    for i in issues:
        mid = origin.get(i.get("block"))
        if mid is None:
            out.append(i)
            continue
        if i.get("code") == "input_unconnected":
            continue  # reported on the macro's own input
        i = {**i, "block": mid, "message": f"{i.get('message', '')} (inside)"}
        i.pop("param", None)
        i.pop("port", None)
        out.append(i)
    return out
