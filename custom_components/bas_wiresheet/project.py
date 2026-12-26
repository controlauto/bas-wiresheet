"""The project tree: how controllers, equipment, programs and sheets are organized, and an index of their signals.

The organization is display data in its own store. It names programs by controller and slot and is never read by the
compiler, the transfer code or the runtimes, so moving something in the tree cannot change a program. The index is made
from stored copies (Program Watch) and sheets; no controller is contacted.
"""
from __future__ import annotations

import hashlib
import json
import re
from datetime import UTC, datetime
from typing import Any

from . import panels, t3000_import, t3000_policy, t3000_toolchain, verification

VERSION = 1
MAX_BYTES = 400_000
ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,40}$")
REF_RE = re.compile(r"^(program:\d{1,7}:([1-9]|1[0-6])|sheet:[A-Za-z0-9_-]{1,64})$")


class ProjectConflict(Exception):
    """The organization was changed by someone else."""


def empty() -> dict:
    return {"version": 0, "site": "", "project": "", "equipment": [], "folders": [], "sections": {}, "dismissed": [], "library": []}


def _text(v: Any, n: int = 80) -> str:
    return " ".join(str(v or "").split())[:n]


def clean(org: dict) -> dict:
    """Only known fields, valid references, no duplicate ids. A program may be listed under several equipment."""
    out = empty()
    out["site"], out["project"] = _text(org.get("site")), _text(org.get("project"))
    seen: set[str] = set()
    for kind, key in (("equipment", "members"), ("folders", "items")):
        for e in org.get(kind) or []:
            if not isinstance(e, dict) or not ID_RE.match(str(e.get("id") or "")):
                raise ValueError(f"Invalid {kind} entry")
            if e["id"] in seen:
                raise ValueError(f"Duplicate id {e['id']}")
            seen.add(e["id"])
            refs = []
            for ref in e.get(key) or []:
                if not REF_RE.match(str(ref)):
                    raise ValueError(f"Invalid reference {ref!r}")
                if ref not in refs:
                    refs.append(ref)
            item = {"id": e["id"], "name": _text(e.get("name")) or "Unnamed", key: refs}
            if kind == "equipment":
                item["instance"] = int(e["instance"]) if isinstance(e.get("instance"), int) else None
                item["shared"] = bool(e.get("shared"))
                item["commissioning"] = e.get("commissioning") if e.get("commissioning") in ("pending", "in_service") else ""
            out[kind].append(item)
    for sid, names in (org.get("sections") or {}).items():
        if isinstance(names, dict) and REF_RE.match(f"sheet:{sid}"):
            out["sections"][sid] = {_text(k, 40): _text(v) for k, v in names.items() if _text(v)}
    out["dismissed"] = [_text(x, 120) for x in org.get("dismissed") or [] if x][:500]
    for f in (org.get("library") or [])[:200]:  # reusable groups of blocks: copied into a sheet, never run from here
        if not isinstance(f, dict) or not ID_RE.match(str(f.get("id") or "")) or f["id"] in seen:
            raise ValueError("Invalid function block")
        blocks, wires = f.get("blocks"), f.get("wires")
        if not isinstance(blocks, list) or not isinstance(wires, list) or not 1 <= len(blocks) <= 200 or not all(isinstance(x, dict) for x in [*blocks, *wires]):
            raise ValueError("Invalid function block")
        seen.add(f["id"])
        out["library"].append({"id": f["id"], "name": _text(f.get("name")) or "Function", "description": _text(f.get("description"), 300), "blocks": blocks, "wires": wires})
    if len(json.dumps(out)) > MAX_BYTES:
        raise ValueError("The project organization is too large")
    return out


class ProjectStore:
    def __init__(self, hass) -> None:
        from homeassistant.helpers.storage import Store
        self._store = Store(hass, VERSION, "bas_wiresheet.project")
        self.data = empty()

    async def async_load(self) -> None:
        self.data = {**empty(), **(await self._store.async_load() or {})}

    async def save(self, org: dict, expected: int, by: str) -> dict:
        if expected != self.data["version"]:
            raise ProjectConflict("The project tree was changed elsewhere; it was loaded again")
        new = clean(org)
        new.update({"version": expected + 1, "saved_at": datetime.now(UTC).isoformat(), "saved_by": by})
        self.data = new
        await self._store.async_save(new)
        return new


def online(hass, device: dict) -> str:
    """online / offline / unknown, from the BACnet/IP integration's heartbeat and entry state only."""
    entry = device.get("entry") or {}
    if entry.get("disabled"):
        return "disabled"
    beat = (device.get("heartbeat") or {}).get("last_poll")
    if beat is None:
        return "unknown"
    limit = max(3 * (entry.get("polling_interval") or 30), 90)
    return "online" if datetime.now(UTC).timestamp() - beat / 1000 <= limit else "offline"


# ---------------- signals of a program ----------------
def _points(e: Any, out: set[str]) -> None:
    if isinstance(e, tuple):
        if len(e) == 2 and e[0] == "point":
            out.add(e[1])
            return
        for x in e:
            _points(x, out)
    elif isinstance(e, list):
        for x in e:
            _points(x, out)


def _walk(stmts: list, line: int, reads: dict, writes: dict) -> None:
    for s in stmts:
        found: set[str] = set()
        _points(s.expr, found)
        for p in found:
            reads.setdefault(p, []).append(line) if line not in reads.get(p, []) else None
        if s.kind == "assign":
            writes.setdefault(s.target, []).append(line) if line not in writes.get(s.target, []) else None
        _walk(s.then, line, reads, writes)
        _walk(s.other, line, reads, writes)


_CACHE: dict[str, dict] = {}


def signals(code: bytes) -> dict:
    """{'reads': {point: [lines]}, 'writes': …, 'locals': [...], 'comments': [[line, text]], 'unread': [lines]}"""
    key = t3000_import.logic_digest(code)
    hit = _CACHE.get(key)
    if hit:
        return hit
    reads: dict[str, list] = {}
    writes: dict[str, list] = {}
    comments, unread = [], []
    try:
        listing = t3000_toolchain.decompile(code)
        table = t3000_import._locals(code)
    except (t3000_toolchain.ToolchainError, IndexError):
        return {"reads": {}, "writes": {}, "locals": [], "comments": [], "unread": [], "error": "The program could not be listed"}
    try:
        timers = t3000_import._timer_table(code)
    except Exception:  # noqa: BLE001 - lines with timers are then reported as unread
        timers = {}
    for num, start, stop, text in t3000_import._line_spans(code, listing):
        body = re.sub(r"^\d+\s*", "", text).strip()
        if body.upper().startswith("REM"):
            if body[3:].strip():
                comments.append([num, body[3:].strip()])
            continue
        try:
            _walk(t3000_import._statements(code, start, stop, timers, num, table), num, reads, writes)
        except Exception:  # noqa: BLE001
            unread.append(num)
    named = lambda d: {p: v for p, v in sorted(d.items()) if not p.startswith("L:")}  # noqa: E731
    out = {"reads": named(reads), "writes": named(writes), "locals": sorted({p[2:] for p in [*reads, *writes] if p.startswith("L:")}),
           "comments": comments, "unread": unread}
    if len(_CACHE) > 400:
        _CACHE.clear()
    _CACHE[key] = out
    return out


def index_programs(watch_data: dict, slot_states: dict, verify=None) -> list[dict]:
    """One row per stored program slot, from the last good copy."""
    out = []
    for inst, rows in (watch_data.get("devices") or {}).items():
        for slot, s in sorted(rows.items(), key=lambda x: int(x[0])):
            state = slot_states.get(f"t3000:{inst}:{slot}") or {}
            good = next((v for v in reversed(s.get("versions") or []) if v.get("code_hex")), None)
            check = verify(int(inst), int(slot), state or None) if verify else verification.assess(s, state or None)
            s = verification.newest(s)
            doubtful = check["blocked"]
            row = {"instance": int(inst), "slot": int(slot), "description": s.get("description") or "", "label": s.get("label") or "", "on": s.get("on"),
                   "used": s.get("used"), "limit": 2000, "read_at": s.get("read_at"), "logic": s.get("logic"), "metadata": check["metadata"], "verification": check,
                   "readback": "inconsistent" if doubtful else "populated" if s.get("used") else "unproven" if check["state"] == verification.UNVERIFIED else "empty", "versions": len(s.get("versions") or [])}
            if good and (s.get("used") or doubtful):
                code = bytes.fromhex(good["code_hex"])
                row.update({"signals": signals(code), "copy_at": good["at"], "copy_used": good.get("used"),
                            "copy_current": doubtful or not s.get("logic") or good.get("logic") == s.get("logic")})
                hit = t3000_policy.site_match(" ".join([row["description"], row["label"], *(c[1] for c in row["signals"]["comments"])]))
                row["commissioning"] = hit or None
            out.append(row)
    return out


COPY_RE = re.compile(r"(?: \(editable\)| · Working Copy \d+| · Controller Original \d+)+$")


def copy_name(name: str, taken: set[str], what: str = "Working Copy") -> str:
    """A name no other sheet has. Existing sheets are never renamed."""
    base, n = COPY_RE.sub("", name) or name, 1
    while f"{base} · {what} {n:02d}".lower() in taken:
        n += 1
    return f"{base} · {what} {n:02d}"


def content_hash(sheet: dict) -> str:
    """Identity of what a sheet does: names, notes and places of blocks do not count."""
    t3 = {k: v for k, v in (sheet.get("t3000") or {}).items() if k != "panel"} if isinstance(sheet.get("t3000"), dict) else None
    blocks = [{k: v for k, v in b.items() if k not in ("position", "label", "note", "group")} for b in sheet.get("blocks") or [] if isinstance(b, dict)]
    text = json.dumps([sheet.get("mode"), t3, sorted(blocks, key=lambda x: str(x.get("id"))), sorted(sheet.get("wires") or [], key=lambda w: json.dumps(w, sort_keys=True))], sort_keys=True, default=str)
    return hashlib.sha256(text.encode()).hexdigest()


def compiled_record(sheet_hash: str, out: dict) -> dict | None:
    """What the last successful compilation of a sheet gave; valid only while the sheet has this content."""
    if not out.get("sha256"):
        return None
    return {"content": sheet_hash, "bytes": out.get("length"), "sha256": out["sha256"], "logic": out.get("logic"), "method": out.get("method"),
            "equivalence": (out.get("equivalence") or {}).get("status"), "at": datetime.now(UTC).isoformat()}


def origin_info(sheet: dict) -> dict | None:
    o = (sheet.get("t3000") or {}).get("origin") if isinstance(sheet.get("t3000"), dict) else None
    if not isinstance(o, dict) or not o.get("code_hex"):
        return None
    try:
        return {"sha256": hashlib.sha256(bytes.fromhex(o["code_hex"])).hexdigest(), "bytes": o.get("bytes"), "logic": o.get("logic")}
    except ValueError:
        return None


def index_sheets(items: list[tuple[str, dict]]) -> list[dict]:
    """Points each sheet reads and writes. Documentation sheets repeat their program and are marked, not counted twice."""
    out = []
    for sid, sheet in items:
        t3 = sheet.get("t3000") if isinstance(sheet.get("t3000"), dict) else {}
        row: dict[str, Any] = {"id": sid, "name": sheet.get("name") or sid, "mode": sheet.get("mode"), "instance": t3.get("device_instance"),
                               "slot": t3.get("program_slot"), "kind": kind(sheet), "origin": origin_info(sheet), "logic": t3.get("logic") if t3.get("imported") else None, "blocks": len(sheet.get("blocks") or []),
                               "equipment": [e.get("tag") for e in sheet.get("equipment") or [] if isinstance(e, dict) and e.get("tag")]}
        reads, writes, entities = {}, {}, {}
        try:
            for b in panels.expand(sheet)[0].get("blocks") or []:
                p = b.get("params") or {}
                if b.get("type") == "t3_read" and p.get("point"):
                    reads.setdefault(str(p["point"]).upper(), []).append(b["id"])
                elif b.get("type") == "t3_write" and p.get("point"):
                    writes.setdefault(str(p["point"]).upper(), []).append(b["id"])
                elif b.get("type") == "entity_input" and p.get("entity_id"):
                    entities.setdefault(p["entity_id"], []).append(b["id"])
                for param, e in (b.get("expose") or {}).items() if isinstance(b.get("expose"), dict) else []:
                    if isinstance(e, dict) and e.get("var"):
                        row.setdefault("exposed", []).append({"point": str(e["var"]).upper(), "param": param, "block": b["id"], "mode": e.get("mode")})
        except (KeyError, TypeError, AttributeError):
            row["error"] = "The sheet could not be read"
        row.update({"reads": reads, "writes": writes, "entities": entities})
        out.append(row)
    return out


def kind(sheet: dict) -> str:
    """What a sheet is: never mistaken for a verified program."""
    t3 = sheet.get("t3000") if isinstance(sheet.get("t3000"), dict) else {}
    if sheet.get("mode") != "t3000":
        return "monitoring"
    if t3.get("imported"):
        return "documentation"
    if t3.get("work_locals"):
        return "editable_copy"
    if re.search(r"\bseed\b", str(sheet.get("name") or ""), re.I):
        return "seed"
    return "program"
