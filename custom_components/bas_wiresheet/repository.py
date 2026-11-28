"""Versioned sheet storage (Home Assistant .storage/bas_wiresheet.sheets)."""
from __future__ import annotations

import copy
from datetime import UTC, datetime
from typing import Any

from homeassistant.core import HomeAssistant
from homeassistant.helpers.storage import Store

from . import slots
from .validation import has_errors, validate_sheet

STORAGE_KEY = "bas_wiresheet.sheets"
STORAGE_VERSION = 1
MAX_REVISIONS = 100
MAX_DEPLOYMENTS = 50


class RepoError(Exception):
    """Invalid repository operation."""


class DraftConflict(RepoError):
    """The draft changed since the version the caller edited (another tab or operator saved it)."""

    def __init__(self, sheet_id: str, expected: int, current: int, by: str | None, at: str | None) -> None:
        super().__init__(f"The draft of {sheet_id} was changed by {by or 'someone else'} at {at or 'an unknown time'} "
                         f"(version {current}, you edited version {expected}). Your changes were not saved")
        self.expected, self.current, self.by, self.at = expected, current, by, at


SLOT_STATE_REFRESH_S = 600


MAX_PROGRAM_BACKUPS = 10


def _now() -> str:
    return datetime.now(UTC).isoformat()


class SheetRepository:
    def __init__(self, hass: HomeAssistant) -> None:
        self._store: Store = Store(hass, STORAGE_VERSION, STORAGE_KEY, private=True, atomic_writes=True)
        self._data: dict[str, Any] = {"sheets": {}}

    async def async_load(self) -> None:
        self._data = await self._store.async_load() or {"sheets": {}}

    async def _save(self) -> None:
        await self._store.async_save(self._data)

    # ---- queries ----
    def list(self) -> list[dict]:
        sheets = list(self._data["sheets"].values())
        assoc = slots.by_target(sheets)
        states = self._data.get("slot_state", {})
        out = []
        for s in sheets:
            revs = s["revisions"]
            last_dep = s["deployments"][-1] if s["deployments"] else None
            draft = s["draft"]
            t3 = draft.get("t3000") if isinstance(draft.get("t3000"), dict) else {}
            mine = [a for items in assoc.values() for a in items if a["sheet_id"] == s["id"]]
            out.append({
                "id": s["id"], "name": draft.get("name", s["id"]), "mode": draft.get("mode"),
                "instance": t3.get("device_instance"), "program": t3.get("program_slot"),
                "draft_updated_at": s["draft_updated_at"], "draft_updated_by": s["draft_updated_by"],
                "draft_version": s.get("draft_version", 0),
                "latest_revision": revs[-1]["rev"] if revs else None,
                "draft_dirty": s.get("draft_dirty", True),
                "deployed": {k: last_dep[k] for k in ("target", "rev", "deployed_at", "status")} if last_dep else None,
                # what Wire Sheet recorded for each slot this sheet is active on, and what the controller showed last
                "slots": [{"target": a["target"], "rev": a["rev"], "status": a["status"], "at": a["at"],
                           "conflict": len(assoc.get(a["target"], [])) > 1,
                           "verified": self._verified(states.get(a["target"]), a)} for a in mine],
                "editors": list(s.get("access", {}).get("editors", [])),
            })
        return sorted(out, key=lambda x: x["name"].lower())

    @staticmethod
    def _verified(state: dict | None, assoc: dict) -> dict | None:
        if not state:
            return None
        same = bool(state.get("logic")) and state.get("logic") == assoc.get("logic")
        return {"at": state.get("at"), "on": state.get("on"), "empty": not state.get("logic"), "matches": same}

    def get(self, sheet_id: str) -> dict:
        s = self._data["sheets"].get(sheet_id)
        if not s:
            raise RepoError(f"Sheet {sheet_id} not found")
        return s

    def get_revision(self, sheet_id: str, rev: int) -> dict:
        for r in self.get(sheet_id)["revisions"]:
            if r["rev"] == rev:
                return r
        raise RepoError(f"Revision {rev} of {sheet_id} not found")

    def describe(self, sheet_id: str) -> dict:
        s = self.get(sheet_id)
        return {
            "id": s["id"], "draft": s["draft"], "draft_updated_at": s["draft_updated_at"], "draft_version": s.get("draft_version", 0),
            "draft_updated_by": s["draft_updated_by"], "draft_dirty": s.get("draft_dirty", True),
            "revisions": [{k: r[k] for k in ("rev", "saved_at", "saved_by", "note")} for r in s["revisions"]],
            "deployments": [{k: d.get(k) for k in ("target", "rev", "deployed_at", "by", "status", "backup_of", "kind", "verified", "superseded_by",
                                                     "reason", "error")} for d in s["deployments"]],
            "ha_runtime": s.get("ha_runtime"),
            "active_targets": self.active_targets(sheet_id),
            "access": {"editors": list(s.get("access", {}).get("editors", [])), "updated_at": s.get("access", {}).get("updated_at"),
                       "updated_by": s.get("access", {}).get("updated_by")},
        }

    async def set_ha_runtime(self, sheet_id: str, value: dict | None) -> None:
        s = self.get(sheet_id)
        if value is None:
            s.pop("ha_runtime", None)
        else:
            s["ha_runtime"] = value
        await self._save()

    def editors_of(self, sheet_id: str) -> list[str]:
        """User ids allowed to change this sheet; empty means every editor."""
        s = self._data["sheets"].get(sheet_id)
        return list(s.get("access", {}).get("editors", [])) if s else []

    async def set_editors(self, sheet_id: str, editors: list[str], user: str) -> None:
        s = self.get(sheet_id)
        s["access"] = {"editors": sorted(set(editors)), "updated_at": _now(), "updated_by": user}
        await self._save()

    # ---- mutations ----
    def check_draft_version(self, sheet_id: str, expected: int | None) -> None:
        """Raise DraftConflict when the stored draft is no longer the version the caller edited.
        expected None: a caller that does not track versions (older panel); accepted as before."""
        s = self._data["sheets"].get(sheet_id)
        if s is None or expected is None:
            return
        current = s.get("draft_version", 0)  # drafts saved before versions existed are version 0
        if current != expected:
            raise DraftConflict(sheet_id, expected, current, s.get("draft_updated_by"), s.get("draft_updated_at"))

    async def save_draft(self, sheet: dict, user: str, *, create_only: bool = False, expected_version: int | None = None) -> dict:
        sid = sheet.get("id")
        if not isinstance(sid, str):
            raise RepoError("Sheet id is required")
        s = self._data["sheets"].get(sid)
        if s and create_only:
            raise RepoError(f"A sheet with id {sid} already exists")
        # check and change without awaiting in between: no other save can slip in (single event loop)
        self.check_draft_version(sid, expected_version)
        clean = copy.deepcopy(sheet)
        clean.pop("revision", None)
        if not s:
            s = self._data["sheets"][sid] = {"id": sid, "revisions": [], "deployments": []}
        s["draft"] = clean
        s["draft_updated_at"] = _now()
        s["draft_updated_by"] = user
        s["draft_version"] = s.get("draft_version", 0) + 1
        s["draft_dirty"] = not s["revisions"] or _strip(s["revisions"][-1]["sheet"]) != _strip(clean)
        await self._save()
        return s

    async def commit(self, sheet_id: str, user: str, note: str, known_entities: dict | None) -> dict:
        s = self.get(sheet_id)
        issues = validate_sheet(s["draft"], known_entities=known_entities)
        if has_errors(issues):
            raise RepoError("The draft has validation errors; fix them before saving a revision")
        rev = (s["revisions"][-1]["rev"] + 1) if s["revisions"] else 1
        snap = copy.deepcopy(s["draft"])
        snap["revision"] = rev
        s["revisions"].append({"rev": rev, "saved_at": _now(), "saved_by": user, "note": note or "", "sheet": snap})
        if len(s["revisions"]) > MAX_REVISIONS:
            s["revisions"] = s["revisions"][-MAX_REVISIONS:]
        s["draft_dirty"] = False
        await self._save()
        return s["revisions"][-1]

    async def commit_sent(self, sheet_id: str, content: dict, user: str, note: str, known_entities: dict | None,
                          expected_version: int | None) -> tuple[dict, bool]:
        """Keep the exact content that was sent to a controller as a revision (the latest one is reused when it is the
        same). The draft becomes that content only if nobody changed it since the preview; otherwise the other
        change stays in the draft and the sent content lives in the revision. Returns (revision, draft_updated)."""
        s = self.get(sheet_id)
        clean = _strip(content)
        if has_errors(validate_sheet(clean, known_entities=known_entities)):
            raise RepoError("The sent content has validation errors")
        if s["revisions"] and _strip(s["revisions"][-1]["sheet"]) == clean:
            entry = s["revisions"][-1]
        else:
            rev = (s["revisions"][-1]["rev"] + 1) if s["revisions"] else 1
            snap = copy.deepcopy(clean)
            snap["revision"] = rev
            s["revisions"].append({"rev": rev, "saved_at": _now(), "saved_by": user, "note": note or "", "sheet": snap})
            if len(s["revisions"]) > MAX_REVISIONS:
                s["revisions"] = s["revisions"][-MAX_REVISIONS:]
            entry = s["revisions"][-1]
        draft_updated = expected_version is None or s.get("draft_version", 0) == expected_version
        if draft_updated:
            s["draft"] = copy.deepcopy(clean)
            s["draft_updated_at"], s["draft_updated_by"] = _now(), user
            s["draft_version"] = s.get("draft_version", 0) + 1
        s["draft_dirty"] = _strip(s["revisions"][-1]["sheet"]) != _strip(s["draft"])
        await self._save()
        return entry, draft_updated

    async def restore(self, sheet_id: str, rev: int, user: str, expected_version: int | None = None) -> dict:
        r = self.get_revision(sheet_id, rev)
        return await self.save_draft(r["sheet"], user, expected_version=expected_version)

    async def record_deployment(self, sheet_id: str, entry: dict) -> list[str]:
        """Append a deployment record. A verified T3000 load (read back from the controller) becomes the slot's only
        active association: other sheets active on that slot get a Superseded record. Returns those sheet ids."""
        s = self.get(sheet_id)
        superseded = []
        if entry.get("kind") == "t3000" and entry.get("status") in slots.ACTIVE and entry.get("verified"):
            for other in self._data["sheets"].values():
                if other["id"] == sheet_id:
                    continue
                old = slots.latest_by_target(other).get(entry["target"])
                if old and old.get("status") in slots.ACTIVE:
                    self._append(other, slots.superseded_entry(old, entry["target"], sheet_id, entry.get("rev"), entry.get("deployed_at") or _now(),
                                                              entry.get("by") or "", "A newer deployment to this slot was verified"))
                    superseded.append(other["id"])
        self._append(s, entry)
        await self._save()
        return superseded

    @staticmethod
    def _append(s: dict, entry: dict) -> None:
        s["deployments"].append(entry)
        if len(s["deployments"]) > MAX_DEPLOYMENTS:
            s["deployments"] = s["deployments"][-MAX_DEPLOYMENTS:]

    async def supersede(self, tgt: str, keep: str, sheet_ids: list[str], fingerprint: str, user: str, reason: str) -> list[str]:
        """Reconciliation: end the associations of sheet_ids on tgt, keeping `keep`. Refused when the records changed
        since the plan was made. Changes the Wire Sheet records only."""
        sheets = self.all_sheets()
        involved = sorted(set(sheet_ids) | {keep})
        if slots.records_fingerprint(sheets, involved, tgt) != fingerprint:
            raise RepoError("The deployment records of this slot changed since the preview; preview again")
        kept = slots.latest_by_target(self.get(keep)).get(tgt)
        if not kept or kept.get("status") not in slots.ACTIVE:
            raise RepoError("The sheet to keep is no longer active on this slot; preview again")
        done = []
        for sid in sheet_ids:
            old = slots.latest_by_target(self.get(sid)).get(tgt)
            if old and old.get("status") in slots.ACTIVE:
                self._append(self.get(sid), slots.superseded_entry(old, tgt, keep, kept.get("rev"), _now(), user, reason))
                done.append(sid)
        await self._save()
        return done

    # ---- HVAC parameters exposed to Home Assistant ----
    def exposure_registry(self) -> dict[str, dict]:
        """Every exposure that was ever linked to a loaded program: its entity stays (unlinked ones refuse adjustments)."""
        return self._data.setdefault("exposures", {})

    async def save_exposure_registry(self, reg: dict[str, dict]) -> None:
        self._data["exposures"] = reg
        await self._save()

    def initialized_vars(self) -> set[str]:
        return set(self._data.get("exposure_init", {}))

    async def note_initialized(self, instance: int, var: str, value: float, user: str) -> None:
        self._data.setdefault("exposure_init", {})[f"{instance}:{var}"] = {"at": _now(), "value": value, "by": user}
        await self._save()

    def slot_states(self) -> dict[str, dict]:
        return dict(self._data.get("slot_state", {}))

    async def note_slot_state(self, tgt: str, state: dict) -> None:
        """Last state of a slot read from the controller (on/off, logic digest). Stored when it changed, or every 10 min."""
        import time as _time
        states = self._data.setdefault("slot_state", {})
        old = states.get(tgt)
        new = {"at": _now(), "ts": _time.time(), "on": bool(state.get("on")), "logic": state.get("logic"), "used": state.get("used")}
        if old and old.get("on") == new["on"] and old.get("logic") == new["logic"] and _time.time() - old.get("ts", 0) < SLOT_STATE_REFRESH_S:
            return
        states[tgt] = new
        await self._save()

    async def add_audit(self, entry: dict) -> None:
        """Controller and access actions, newest last (kept: 2000)."""
        items = self._data.setdefault("audit", [])
        items.append({"at": _now(), **entry})
        del items[:-2000]
        await self._save()

    def audit(self) -> list[dict]:
        return list(self._data.get("audit", []))

    def all_sheets(self) -> list[dict]:
        return list(self._data["sheets"].values())

    async def add_program_backup(self, target: str, entry: dict) -> None:
        items = self._data.setdefault("program_backups", {}).setdefault(target, [])
        items.append(entry)
        del items[:-MAX_PROGRAM_BACKUPS]
        await self._save()

    def program_backups(self, target: str) -> list[dict]:
        return self._data.get("program_backups", {}).get(target, [])

    async def pop_program_backup(self, target: str) -> None:
        self._data["program_backups"][target].pop()
        await self._save()

    def active_targets(self, sheet_id: str) -> list[str]:
        """Targets where this sheet is still deployed or loaded (a Superseded slot association no longer counts)."""
        last: dict[str, dict] = {}
        for d in self.get(sheet_id)["deployments"]:
            if d.get("kind") != "t3000" or slots.changes_slot(d):
                last[d["target"]] = d
        return sorted(t for t, d in last.items() if d.get("status") not in ("removed", "rolled_back", "program_removed", "failed", slots.SUPERSEDED))

    async def delete(self, sheet_id: str) -> None:
        active = self.active_targets(sheet_id)
        if active:
            raise RepoError(f"Sheet is still active on: {', '.join(active)}. Roll back or remove it first")
        del self._data["sheets"][sheet_id]
        await self._save()

    def last_deployment(self, sheet_id: str, target: str) -> dict | None:
        for d in reversed(self.get(sheet_id)["deployments"]):
            if d["target"] == target:
                return d
        return None


def _strip(sheet: dict) -> dict:
    c = copy.deepcopy(sheet)
    c.pop("revision", None)
    return c
