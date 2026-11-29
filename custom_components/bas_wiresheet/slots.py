"""Which Wire Sheet owns each controller program slot (BACnet device + T3000 program).

A sheet's association with a slot is its latest T3000 deployment record for that slot. It is active while that record
says the program is loaded, running or stopped. Only one active association per slot is kept: a verified new
deployment supersedes the others, and duplicates left by older versions are reconciled by reading the slot's program
and comparing its logic digest with the revisions recorded as deployed.

Everything here works on the Wire Sheet records only. Nothing in this module talks to a controller.
"""
from __future__ import annotations

import hashlib
import json
from typing import Any

ACTIVE = ("loaded", "running", "stopped")  # what the slot holds was verified by reading it back
UNCERTAIN = "uncertain"  # a transfer whose result could not be verified: read the controller and reconcile
ASSOCIATED = (*ACTIVE, UNCERTAIN)
SUPERSEDED = "superseded"


def target(instance: int, slot: int) -> str:
    return f"t3000:{int(instance)}:{int(slot)}"


def split_target(tgt: str) -> tuple[int, int]:
    _, inst, slot = tgt.split(":")
    return int(inst), int(slot)


def changes_slot(d: dict) -> bool:
    """A failed send whose previous program was put back left the slot as it was: it is kept for diagnosis but does
    not change what the slot holds."""
    return not (d.get("status") == "failed" and (d.get("result") or {}).get("restored"))


def latest_by_target(sheet: dict) -> dict[str, dict]:
    """The latest T3000 deployment record of a sheet for each slot it was ever loaded to (restored failures skipped)."""
    last: dict[str, dict] = {}
    for d in sheet.get("deployments") or []:
        if d.get("kind") == "t3000" and isinstance(d.get("target"), str) and changes_slot(d):
            last[d["target"]] = d
    return last


def associations(sheets: list[dict]) -> list[dict]:
    """Every active association: one item per (sheet, slot) whose latest record is loaded, running or stopped."""
    out = []
    for s in sheets:
        for tgt, d in latest_by_target(s).items():
            if d.get("status") in ASSOCIATED:
                out.append({"sheet_id": s["id"], "name": (s.get("draft") or {}).get("name", s["id"]), "target": tgt,
                            "rev": d.get("rev"), "status": d.get("status"), "at": d.get("deployed_at"), "logic": d.get("logic"),
                            "sha256": d.get("sha256"), "verified": bool(d.get("verified"))})
    return sorted(out, key=lambda a: (a["target"], a["sheet_id"]))


def by_target(sheets: list[dict]) -> dict[str, list[dict]]:
    out: dict[str, list[dict]] = {}
    for a in associations(sheets):
        out.setdefault(a["target"], []).append(a)
    return out


def conflicts(sheets: list[dict]) -> dict[str, list[dict]]:
    """Slots claimed by more than one sheet."""
    return {t: items for t, items in by_target(sheets).items() if len(items) > 1}


def records_fingerprint(sheets: list[dict], sheet_ids: list[str], tgt: str) -> str:
    """Digest of the records a reconciliation looked at: any later change to them invalidates its plan."""
    by_id = {s["id"]: s for s in sheets}
    parts = []
    for sid in sorted(sheet_ids):
        s = by_id.get(sid)
        d = latest_by_target(s).get(tgt) if s else None
        parts.append([sid, len(s.get("deployments") or []) if s else None, d])
    return hashlib.sha256(json.dumps(parts, sort_keys=True, default=str).encode()).hexdigest()


def reconcile_plan(sheets: list[dict], tgt: str, slot_logic: str | None, logic_of=None) -> dict:
    """Decide which association of a slot to keep, from the logic digest of the program read from the slot.

    logic_of(association) may supply the logic digest of a record that has none (loads recorded before 0.6.2).
    Exactly one match: keep it, the others become Superseded. No match, or several: a conflict left to the operator.
    """
    cands = [a for a in associations(sheets) if a["target"] == tgt]
    for a in cands:
        if not a["logic"] and logic_of:
            a["logic"] = logic_of(a)
        a["matches"] = bool(slot_logic) and a["logic"] == slot_logic
    matches = [a for a in cands if a["matches"]]
    plan: dict[str, Any] = {"target": tgt, "candidates": cands, "slot_logic": slot_logic, "keep": None, "supersede": [], "decision": "pending"}
    unsure = [a for a in cands if a["status"] == UNCERTAIN]
    if unsure and len(matches) == 1:
        plan["keep"] = matches[0]["sheet_id"]
        plan["supersede"] = [a["sheet_id"] for a in cands if a is not matches[0]]
        plan["decision"] = "keep_one" if plan["supersede"] else "confirm"
        plan["reason"] = f"The program in the slot matches {matches[0]['name']} r{matches[0]['rev']}"
    elif unsure and not matches:
        plan["decision"] = "clear_uncertain"
        plan["clear"] = [a["sheet_id"] for a in unsure]
        plan["reason"] = ("The slot is empty" if not slot_logic else "The slot does not hold the unverified revision") + \
            ": its record will be marked as not loaded (the stored backup is kept)"
    elif len(cands) <= 1:
        plan["decision"] = "nothing_to_do"
        plan["reason"] = "This slot has at most one active sheet"
    elif not slot_logic:
        plan["reason"] = "The program slot is empty: no sheet matches it"
    elif len(matches) == 1:
        plan["keep"] = matches[0]["sheet_id"]
        plan["supersede"] = [a["sheet_id"] for a in cands if a is not matches[0]]
        plan["decision"] = "keep_one"
        plan["reason"] = f"Only {matches[0]['name']} r{matches[0]['rev']} matches the program in the slot"
    elif matches:
        plan["reason"] = f"{len(matches)} sheets match the program in the slot; choose by sending one of them again"
    else:
        plan["reason"] = "No recorded revision matches the program in the slot; it was changed outside Wire Sheet"
    plan["fingerprint"] = records_fingerprint(sheets, [a["sheet_id"] for a in cands], tgt)
    return plan


def superseded_entry(old: dict, tgt: str, by_sheet: str, by_rev: Any, when: str, user: str, reason: str) -> dict:
    """The record that ends an association; the old deployment records and revisions stay as they are."""
    return {"target": tgt, "rev": old.get("rev"), "deployed_at": when, "by": user, "status": SUPERSEDED, "kind": "t3000",
            "sha256": old.get("sha256"), "logic": old.get("logic"), "backup": None, "backup_of": None,
            "superseded_by": {"sheet": by_sheet, "rev": by_rev}, "reason": reason}
