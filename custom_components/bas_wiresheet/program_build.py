"""Sheet -> verified controller program (no Home Assistant imports).

Order of attempts: the structure of the original program (t3000_anchor) when it is known, then the ordinary compiler,
then the ordinary compiler without comments and with shorter tests. The size reported is always the size T3000's own
compiler gives; an estimate is only shown when the program does not fit, because then there is no compiled result.
"""
from __future__ import annotations

import re
from typing import Any

from . import t3000_anchor, t3000_basic, t3000_import, t3000_toolchain

LIMIT = 2000
KEYS = ("source", "issues", "reads", "writes", "work_vars", "state_map", "modbus_reads", "panel")
HEX_RE = re.compile(r"^(?:[0-9a-f]{2}){1,2000}$")


def embedded_origin(sheet: dict) -> bytes | None:
    origin = (sheet.get("t3000") or {}).get("origin")
    text = str(origin.get("code_hex") or "").lower() if isinstance(origin, dict) else ""
    return bytes.fromhex(text) if HEX_RE.match(text) else None


def facts(code: bytes, origin: bytes | None = None, listing: str = "") -> dict[str, Any]:
    """Counts from the tables of the compiled program, and where its bytes differ from the original."""
    def tables(c: bytes) -> tuple[set[str], int]:
        try:
            names = {v["name"].removeprefix("L:") for v in t3000_import._locals(c).values()}
        except Exception:  # noqa: BLE001 - counts are information only
            names = set()
        try:
            timers = len(t3000_import._timer_table(c))
        except Exception:  # noqa: BLE001
            timers = 0
        return names, timers
    names, timers = tables(code)
    rows = [re.sub(r"^\s*\d+\s*", "", x) for x in listing.splitlines() if x.strip()]
    out: dict[str, Any] = {"locals": len(names), "temporaries": 0, "timers": timers, "lines": len(rows), "comments": sum(1 for x in rows if x.upper().startswith("REM")),
                           "gotos": len(re.findall(r"\bGOTO\b", "\n".join(x for x in rows if not x.upper().startswith("REM"))))}
    if origin:
        was, was_timers = tables(origin)
        out["temporaries"] = len(names - was)
        out["original"] = {"locals": len(was), "timers": was_timers}
        differ = [i for i in range(max(len(code), len(origin))) if code[i:i + 1] != origin[i:i + 1]]
        out["bytes_changed"], out["first_change"] = len(differ), differ[0] if differ else None
    return out


def estimate(source: str) -> int | None:
    """Approximate size of a program that does not compile because of its size: compiled in parts and added up."""
    rows = [re.sub(r"^\d+ ", "", x) for x in source.splitlines() if x.strip()]
    total = 0
    try:
        empty = len(t3000_toolchain.compile_source("10 END\r\n"))
        for i in range(0, len(rows), 15):
            part = [re.sub(r"GOTO \d+", f"GOTO {(min(15, len(rows) - i) + 1) * 10}", r) for r in rows[i:i + 15] if r != "END"]
            text = "".join(f"{(n + 1) * 10} {r}\r\n" for n, r in enumerate(part)) + f"{(min(15, len(rows) - i) + 1) * 10} END\r\n"
            total += len(t3000_toolchain.compile_source(text)) - empty
    except t3000_toolchain.ToolchainError:
        return None
    return total + empty


def _proof(sheet: dict, built: dict) -> dict:
    """Does the compiled program compute what the sheet shows, for every point the sheet writes?"""
    try:
        flat = t3000_anchor.Graph(t3000_anchor._norm(sheet), t3000_anchor.Values())
        bad = t3000_anchor.prove(sheet, built["code"], built["listing"], only=set(flat.writes))
    except (t3000_anchor.AnchorError, KeyError, IndexError, ValueError, TypeError, RecursionError) as err:
        return {"status": "not_proven", "points": [], "detail": f"The compiled program could not be compared with the sheet: {err}"}
    if bad:
        return {"status": "not_proven", "points": [p.removeprefix("L:") for p in bad],
                "detail": "The compiler wrote this logic with work variables; compare it by simulation before relying on it"}
    return {"status": "proven", "points": [], "detail": "The compiled program was read back into blocks and equals the sheet"}


def compile_sheet(sheet: dict, guard, origins: list[bytes], blocked: bool = False) -> dict[str, Any]:
    out = _compile_sheet(sheet, guard, origins, blocked)
    if out.get("code_hex"):
        out["facts"] = facts(bytes.fromhex(out["code_hex"]), embedded_origin(sheet), out.get("listing") or "")
    return out


def _compile_sheet(sheet: dict, guard, origins: list[bytes], blocked: bool = False) -> dict[str, Any]:
    imported_copy = bool((sheet.get("t3000") or {}).get("work_locals"))
    own = embedded_origin(sheet) if imported_copy else None
    notes: list[dict] = []
    reason = None
    if own and not blocked:
        out, reason = _anchored(sheet, guard, [own])
        if out:
            return out
    gen = t3000_basic.generate(sheet, guard)
    out = {k: gen[k] for k in KEYS}
    size: dict[str, Any] = {"limit": LIMIT, "original": len(own) if own else None, "generated": None, "estimated": None}
    out["size"] = size
    if not gen["source"] or blocked:
        return out
    built, error = _build(gen["source"])
    if built is None and "2000" in error:
        if origins and not own:
            anchored, reason = _anchored(sheet, guard, origins)
            if anchored:
                return anchored
        for kw, note in (({"rems": False}, "Comments (REM) were left out so the program fits in 2000 bytes"),
                         ({"rems": False, "squeeze": True}, "Comments (REM) were left out and conditions shortened so the program fits in 2000 bytes")):
            if not imported_copy:
                break
            shorter = t3000_basic.generate(sheet, guard, **kw)
            built, error2 = _build(shorter["source"])
            if built:
                out.update({k: shorter[k] for k in KEYS})
                notes.append({"severity": "warning", "code": "t3_rems_left_out", "message": note})
                break
    if built is None:
        size["estimated"] = estimate(gen["source"]) if "2000" in error else None
        why = f". The original structure could not be kept: {reason}" if reason else ""
        out["issues"] = [*out["issues"], {"severity": "error", "code": "t3_compile", "message": error + why}]
        return out
    out.update({k: built[k] for k in ("length", "sha256", "listing", "code_hex")})
    out["logic"] = t3000_import.logic_digest(built["code"])
    out["method"] = "blocks"
    size["generated"] = built["length"]
    if imported_copy:
        out["equivalence"] = _proof(sheet, built)
        if own and reason:
            notes.append({"severity": "warning", "code": "t3_structure", "message": f"Compiled from the blocks, not in the original structure: {reason}"})
    out["issues"] = [*out["issues"], *notes]
    return out


def _build(source: str) -> tuple[dict | None, str]:
    try:
        return t3000_toolchain.build(source), ""
    except t3000_toolchain.ToolchainError as err:
        return None, str(err)


def _anchored(sheet: dict, guard, origins: list[bytes]) -> tuple[dict | None, str | None]:
    reason = None
    for code in origins:
        for rems in (True, False):
            try:
                r = t3000_anchor.generate(sheet, code, guard, rems)
            except (t3000_anchor.AnchorError, ValueError, TypeError) as err:
                reason = reason or str(err)
                if "2000" in str(err):
                    continue
                break
            issues = [] if rems else [{"severity": "warning", "code": "t3_rems_left_out", "message": "Comments (REM) were left out so the program fits in 2000 bytes"}]
            if r["bracketed"]:
                issues.append({"severity": "warning", "code": "t3_brackets", "message": "T3000's listing leaves out brackets that lines "
                               + ", ".join(map(str, r["bracketed"])) + " of the original program need. The compiled code keeps them; do not load this program from its listing"})
            new = r["unproven"]
            proof = ({"status": "proven", "points": [], "detail": "The compiled program was read back into blocks and equals the sheet"} if not new else
                     {"status": "partly_proven", "points": new, "detail": "The original logic equals the sheet; the points listed were added to it and are compiled "
                                                                         "with work variables: compare them by simulation"})
            return {**{k: r[k] for k in ("source", "reads", "writes", "work_vars", "state_map", "modbus_reads", "length", "sha256", "listing", "code_hex")},
                    "issues": issues, "panel": (sheet.get("t3000") or {}).get("panel") or 0, "logic": t3000_import.logic_digest(r["code"]),
                    "method": "original_structure", "changed_lines": r["changed"], "bracketed_lines": r["bracketed"], "identical": r["identical"], "equivalence": proof,
                    "size": {"limit": LIMIT, "original": len(code), "generated": r["length"], "estimated": None}}, None
    return None, reason
