"""Home Assistant side of HVAC parameters exposed to Home Assistant: entities, polling and adjustments.

The controller is the source of every value: entities show the VAR read from the controller (read only, in the
background, never queued in front of operator work). An adjustment writes only that VAR and counts only when the
controller reads back the same value; nothing is recompiled. An entity whose VAR the loaded program no longer uses (for
example after rolling back to an older revision) keeps showing the value but refuses adjustments.
"""
from __future__ import annotations

import logging
import time
from datetime import timedelta
from typing import Any, Callable

from homeassistant.core import HomeAssistant
from homeassistant.exceptions import HomeAssistantError
from homeassistant.helpers.event import async_track_time_interval

from . import exposure
from .const import DOMAIN

_LOGGER = logging.getLogger(__name__)
POLL = timedelta(seconds=30)
FAILS_UNAVAILABLE = 2


class ExposureManager:
    def __init__(self, hass: HomeAssistant, repo, catalog: Callable[[], dict], run, may_adjust, protected, audit) -> None:
        self.hass, self.repo, self.catalog, self.run = hass, repo, catalog, run
        self.may_adjust, self.protected, self.audit = may_adjust, protected, audit
        self.entities: dict[str, Any] = {}
        self.number_add: Callable | None = None
        self.sensor_add: Callable | None = None
        self.links: dict[str, dict] = {}
        self.values: dict[tuple[int, str], float | None] = {}
        self.failures: dict[int, int] = {}
        self._unsub = None

    # ---- links and entities ----
    def compute_links(self) -> dict[str, dict]:
        cat = self.catalog()
        return exposure.linked(self.repo.all_sheets(), lambda sid, rev: self.repo.get_revision(sid, rev)["sheet"], cat)

    async def refresh(self) -> None:
        """Call after anything that changes what is loaded on a slot (send, reconcile, remove, startup)."""
        self.links = await self.hass.async_add_executor_job(self.compute_links)
        reg = self.repo.exposure_registry()
        changed = False
        for k, x in self.links.items():
            meta = {f: x[f] for f in ("sheet_id", "sheet_name", "block", "block_label", "param", "param_label", "mode", "var", "unit", "min", "max", "step",
                                      "instance", "slot")}
            if reg.get(k) != meta:
                reg[k] = meta
                changed = True
        if changed:
            await self.repo.save_exposure_registry(reg)
        self._ensure_entities(reg)
        for k, ent in self.entities.items():
            ent.set_link(k in self.links and self.links[k]["var"] == reg[k]["var"])
        await self.poll()
        if self._unsub is None:
            self._unsub = async_track_time_interval(self.hass, self._tick, POLL)

    def _ensure_entities(self, reg: dict) -> None:
        from .number import ExposedNumber
        from .sensor import ExposedValueSensor
        for k, meta in reg.items():
            if k in self.entities:
                self.entities[k].set_meta(meta)
                continue
            if meta["mode"] == "adjustable" and self.number_add:
                ent = ExposedNumber(self, k, meta)
                self.entities[k] = ent
                self.number_add([ent])
            elif meta["mode"] != "adjustable" and self.sensor_add:
                ent = ExposedValueSensor(self, k, meta)
                self.entities[k] = ent
                self.sensor_add([ent])

    async def forget_sheet(self, sheet_id: str) -> None:
        """A deleted sheet: its exposure entities go away."""
        from homeassistant.helpers import entity_registry as er
        reg = self.repo.exposure_registry()
        gone = [k for k, m in reg.items() if m["sheet_id"] == sheet_id]
        er_ = er.async_get(self.hass)
        for k in gone:
            reg.pop(k, None)
            ent = self.entities.pop(k, None)
            for domain in ("number", "sensor"):
                eid = er_.async_get_entity_id(domain, DOMAIN, f"bas_wiresheet_expose:{k}")
                if eid:
                    er_.async_remove(eid)
            if ent is not None and ent.hass is not None and ent.registry_entry is None:
                await ent.async_remove()
        if gone:
            await self.repo.save_exposure_registry(reg)

    # ---- values (the controller is the source) ----
    async def _tick(self, _now=None) -> None:
        try:
            await self.poll(background=True)
        except Exception:  # noqa: BLE001 - polling must never stop
            _LOGGER.exception("BAS Wire Sheet: reading exposed HVAC parameters failed")

    async def poll(self, background: bool = True) -> None:
        from . import t3000_points
        from .t3000_bacnet import ControllerBusy
        reg = self.repo.exposure_registry()
        by_inst: dict[int, set[str]] = {}
        for m in reg.values():
            if m.get("instance") is not None and m.get("var"):
                by_inst.setdefault(int(m["instance"]), set()).add(m["var"])
        for inst, names in by_inst.items():
            def read(client, inst=inst, names=names):
                if client.identify() != inst:
                    raise HomeAssistantError("Wrong controller at this address")
                return t3000_points.read_values(client, sorted(names))
            try:
                vals = await self.run(inst, read, background)
            except ControllerBusy:
                continue  # busy with operator work: keep the last values, try again next time
            except Exception as err:  # noqa: BLE001 - communication lost: unavailable after repeated failures
                self.failures[inst] = self.failures.get(inst, 0) + 1
                if self.failures[inst] >= FAILS_UNAVAILABLE:
                    for k, m in reg.items():
                        if m.get("instance") == inst and k in self.entities:
                            self.entities[k].apply_reading(None, available=False, reason=str(err))
                continue
            self.failures[inst] = 0
            for k, m in reg.items():
                if m.get("instance") == inst and k in self.entities:
                    v = (vals.get(m["var"]) or {}).get("value")
                    self.values[(inst, m["var"])] = v
                    self.entities[k].apply_reading(v, available=True)

    # ---- adjustments ----
    async def set_value(self, k: str, value: Any, user_id: str | None, by: str = "Home Assistant") -> dict:
        """Backend checks for every adjustment (panel, entity, service, automation): permission, active link, read-only,
        type, limits and relations with the block's other parameters, VAR protection; then write + read back."""
        from . import t3000_points
        reg = self.repo.exposure_registry()
        meta = reg.get(k)
        if not meta:
            raise HomeAssistantError("Unknown exposed parameter")
        if not await self.may_adjust(user_id, meta["sheet_id"]):
            raise HomeAssistantError("Not allowed: only Wire Sheet editors of this sheet can adjust it")
        link = self.links.get(k)
        if not link or link["var"] != meta["var"]:
            raise HomeAssistantError(f"{meta['param_label']} is not used by the program now loaded on the controller; adjustments are disabled")
        others = self._block_values(link)
        cat = self.catalog()
        relations = ((cat.get(link["block_type"]) or {}).get("macro") or {}).get("ha_relations", [])
        x = {**link, "mode": meta["mode"]}
        why = exposure.check_setting(x, value, others, relations)
        if why:
            raise HomeAssistantError(why)
        reason = self.protected(meta["instance"], meta["var"])
        if reason:
            raise HomeAssistantError(f"{meta['var']} is protected: {reason}")
        inst, idx = int(meta["instance"]), int(meta["var"][3:])
        try:
            result = await self.run(inst, lambda c: t3000_points.write_var_value(c, inst, idx, float(value)), False)
        except Exception as err:  # noqa: BLE001 - reported to the caller and the audit, never half-applied silently
            await self.audit({"by": by, "action": "hvac_adjust", "target": f"t3000:{inst}:{meta['var']}", "ok": False,
                              "detail": f"{exposure.entity_name(link)} = {value} failed: {err}"})
            raise HomeAssistantError(f"Not applied: {err}") from err
        self.values[(inst, meta["var"])] = result["after"]
        ent = self.entities.get(k)
        if ent:
            ent.apply_reading(result["after"], available=True)
        await self.audit({"by": by, "action": "hvac_adjust", "target": f"t3000:{inst}:{meta['var']}", "ok": True,
                          "detail": f"{exposure.entity_name(link)}: {result['before']} -> {result['after']} (read back)"})
        return result

    def _block_values(self, link: dict) -> dict[str, float]:
        """Current values of the block's parameters: the VAR for linked adjustable ones, the design value otherwise."""
        out: dict[str, float] = {}
        for x in self.links.values():
            if x["sheet_id"] == link["sheet_id"] and x["block"] == link["block"]:
                v = self.values.get((int(x["instance"]), x["var"])) if x["mode"] == "adjustable" else None
                out[x["param"]] = v if v is not None else x["design_value"]
        try:
            rev = self.repo.get_revision(link["sheet_id"], link["rev"])["sheet"]
            b = next(b for b in rev["blocks"] if b["id"] == link["block"])
            for p, v in (b.get("params") or {}).items():
                out.setdefault(p, v)
        except Exception:  # noqa: BLE001
            pass
        return out


def entity_attrs(meta: dict, linked: bool, reason: str | None = None) -> dict:
    out = {"sheet_id": meta["sheet_id"], "block_id": meta["block"], "parameter": meta["param"], "var": meta["var"], "controller": meta["instance"],
           "program": meta["slot"], "linked": linked,
           "status": exposure.STATUS_TEXT[exposure.AVAILABLE] if linked else "Not used by the program now loaded; adjustments disabled"}
    if reason:
        out["last_error"] = reason
    return out


def now() -> float:
    return time.time()
