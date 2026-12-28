"""Versioned sheet storage (Home Assistant .storage/bas_wiresheet.sheets)."""
from __future__ import annotations

import copy
from datetime import UTC, datetime
from typing import Any

from homeassistant.core import HomeAssistant
from homeassistant.helpers.storage import Store

from . import slots
from .validation import has_errors, sequence_error, validate_sheet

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


MAX_RECOVERIES = 200
MAX_PROGRAM_BACKUPS = 10


def _now() -> str:
    return datetime.now(UTC).isoformat()


class SheetRepository:
    def __init__(self, hass: HomeAssistant) -> None:
        self._store: Store = Store(hass, STORAGE_VERSION, STORAGE_KEY, private=True, atomic_writes=True)
        self._data: dict[str, Any] = {"sheets": {}}

    async def async_load(self) -> None:
        stored = await self._store.async_load()
        self.loaded_from_disk = stored is not None  # False: no file yet, so "no sheets" proves nothing about orphans
        self._data = stored or {"sheets": {}}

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

    def names(self) -> set[str]:
        """Names in use, in lower case: a new copy never gets one of them."""
        return {str(s["draft"].get("name") or s["id"]).lower() for s in self._data["sheets"].values()}

    @staticmethod
    def _verified(state: dict | None, assoc: dict) -> dict | None:
        if not state:
            return None
        if state.get("unknown"):
            return {"at": state.get("at"), "unknown": True, "error": state.get("error"), "on": None, "empty": False, "matches": False}
        if state.get("inconsistent"):
            good = state.get("last_good") or {}
            return {"at": state.get("at"), "on": state.get("on"), "inconsistent": True, "metadata": state.get("metadata"), "empty": False, "matches": False,
                    "last_good": {"at": good.get("at"), "matches": bool(good.get("logic")) and good.get("logic") == assoc.get("logic")} if good else None}
        same = bool(state.get("logic")) and state.get("logic") == assoc.get("logic")
        proven = state.get("metadata") == 0  # no code with a size that was not compared proves nothing
        return {"at": state.get("at"), "on": state.get("on"), "empty": not state.get("logic") and proven, "matches": same,
                **({"unproven": True} if not state.get("logic") and not proven else {})}

    def get(self, sheet_id: str) -> dict:
        s = self._data["sheets"].get(sheet_id)
        if not s:
            raise RepoError(f"Sheet {sheet_id} not found")
        return s

    def revision_saved_ms(self, sheet_id: str, rev: int) -> int | None:
        try:
            return int(datetime.fromisoformat(self.get_revision(sheet_id, rev)["saved_at"]).timestamp() * 1000)
        except (KeyError, TypeError, ValueError):
            return None

    async def save(self) -> None:
        await self._save()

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
    async def create_many(self, sheets: list[dict], user: str) -> list[dict]:
        """Create several new drafts as one operation: every id is checked first, they are saved in one write and none of
        them stays when anything fails. Existing drafts are never touched."""
        ids = [s.get("id") for s in sheets]
        if not sheets or not all(isinstance(i, str) and i for i in ids):
            raise RepoError("Sheet ids are required")
        if len(set(ids)) != len(ids):
            raise RepoError("The sheets of one set need different ids")
        taken = [i for i in ids if i in self._data["sheets"]]
        if taken:
            raise RepoError(f"A sheet with id {taken[0]} already exists")
        # build every record, then check and assign without awaiting in between (single event loop): no other request
        # can take one of these ids halfway
        records = {}
        for sheet in sheets:
            clean = copy.deepcopy(sheet)
            clean.pop("revision", None)
            records[sheet["id"]] = {"id": sheet["id"], "revisions": [], "deployments": [], "draft": clean, "draft_updated_at": _now(),
                                    "draft_updated_by": user, "draft_version": 1, "draft_dirty": True}
        self._data["sheets"].update(records)
        try:
            await self._save()
        except Exception:
            for sid, rec in records.items():
                if self._data["sheets"].get(sid) is rec:
                    del self._data["sheets"][sid]
            try:
                await self._save()
            except Exception:  # noqa: BLE001 - the original failure is the one to report
                pass
            raise
        return list(records.values())

    # ---- controller transfers (journal written before anything is sent) ----
    async def begin_transfer(self, entry: dict) -> str:
        items = self._data.setdefault("pending_transfers", {})
        tid = f"{entry['target']}@{_now()}#{len(items)}"
        items[tid] = {**entry, "at": _now()}
        try:
            await self._save()
        except Exception:
            items.pop(tid, None)
            raise
        return tid

    async def end_transfer(self, tid: str) -> None:
        if self._data.get("pending_transfers", {}).pop(tid, None) is not None:
            await self._save()

    def pending_transfers(self) -> dict[str, dict]:
        return dict(self._data.get("pending_transfers", {}))

    async def recover_transfers(self) -> list[dict]:
        """At start-up: a transfer still in the journal was interrupted. What the slot holds is unknown until it is read:
        the sheet's record says so and the previous program stays in the backups."""
        done = []
        for tid, p in self.pending_transfers().items():
            if p.get("sheet_id") in self._data["sheets"]:
                await self.record_deployment(p["sheet_id"], {
                    "target": p["target"], "rev": p.get("rev"), "deployed_at": p["at"], "by": p.get("by"), "status": slots.UNCERTAIN,
                    "kind": "t3000", "sha256": p.get("sha256"), "logic": p.get("logic"), "verified": False,
                    "error": "Interrupted before the result was recorded: read the controller and reconcile",
                    "backup": p.get("backup"), "backup_of": None, **({"content": p["content"]} if p.get("rev") is None and p.get("content") else {})})
            await self.note_slot_state(p["target"], {"unknown": True, "error": "A transfer was interrupted"})
            await self.add_audit({"by": p.get("by"), "action": "send", "target": p["target"], "ok": False,
                                  "detail": "A transfer was interrupted: controller state unknown until it is read and reconciled"})
            await self.end_transfer(tid)
            done.append(p)
        for r in self._data.get("recoveries", []):
            if r["status"] == "in_progress":  # Home Assistant stopped before the result was known
                r.update(status="state_unknown", finished_at=_now(), error="Home Assistant stopped during the recovery: run Check Readback")
                await self._save()
        return done

    # ---- program recoveries (kept apart from the sheets' deployments and from the program history) ----
    async def begin_recovery(self, entry: dict) -> str:
        items = self._data.setdefault("recoveries", [])
        rid = f"rec-{_now()}-{entry['instance']}-{entry['slot']}"
        items.append({"id": rid, "started_at": _now(), "status": "in_progress", **entry})
        try:
            await self._save()
        except Exception:
            items.pop()
            raise
        del items[:-MAX_RECOVERIES]
        return rid

    async def end_recovery(self, rid: str, result: dict) -> dict:
        row = next(r for r in self._data["recoveries"] if r["id"] == rid)
        row.update(finished_at=_now(), **result)
        await self._save()
        return dict(row)

    def recoveries(self, instance: int | None = None, slot: int | None = None) -> list[dict]:
        """Newest first."""
        return [dict(r) for r in reversed(self._data.get("recoveries", []))
                if instance in (None, r["instance"]) and slot in (None, r["slot"])]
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
        err = sequence_error(sheet)
        if err:
            raise RepoError(err)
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
                if old and old.get("status") in slots.ASSOCIATED:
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
        if not kept or kept.get("status") not in slots.ASSOCIATED:
            raise RepoError("The sheet to keep is no longer active on this slot; preview again")
        done = []
        for sid in sheet_ids:
            old = slots.latest_by_target(self.get(sid)).get(tgt)
            if old and old.get("status") in slots.ASSOCIATED:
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
        if state.get("unknown"):  # a read or a write failed: what was read before no longer describes the slot
            new = {"at": _now(), "ts": _time.time(), "unknown": True, "error": str(state.get("error") or "")[:200],
                   "on": None, "logic": None, "used": None}
        else:
            new = {"at": _now(), "ts": _time.time(), "on": bool(state.get("on")), "logic": state.get("logic"), "used": state.get("used"), "metadata": state.get("metadata")}
            if state.get("inconsistent"):
                # the controller says it holds a program and answered no code: what was verified before is kept beside it
                good = (old if old and old.get("logic") else (old or {}).get("last_good")) or state.get("last_good")
                new.update({"inconsistent": True,
                            "last_good": {k: good.get(k) for k in ("at", "logic", "used", "on")} if good else None})
        if old and bool(old.get("unknown")) == bool(new.get("unknown")) and old.get("on") == new["on"] and bool(old.get("inconsistent")) == bool(new.get("inconsistent")) and old.get("logic") == new["logic"] \
                and old.get("metadata") == new.get("metadata") and old.get("last_good") == new.get("last_good") \
                and _time.time() - old.get("ts", 0) < SLOT_STATE_REFRESH_S:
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

    async def add_program_backup(self, target: str, entry: dict) -> str:
        items = self._data.setdefault("program_backups", {}).setdefault(target, [])
        entry = {"id": f"{_now()}#{len(items)}", **entry}
        items.append(entry)
        del items[:-MAX_PROGRAM_BACKUPS]
        await self._save()
        return entry["id"]

    async def drop_program_backup(self, target: str, backup_id: str | None) -> None:
        """Remove exactly the backup a refused or undone transfer added (another one may have been stored meanwhile)."""
        items = self._data.get("program_backups", {}).get(target, [])
        keep = [b for b in items if b.get("id") != backup_id]
        if len(keep) != len(items):
            self._data["program_backups"][target] = keep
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
            if d.get("status") != "not_applied" and (d.get("kind") != "t3000" or slots.changes_slot(d)):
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
