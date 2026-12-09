"""Auto / Manual of controller outputs in Home Assistant: one sensor per chosen output and a service to change it.

BACnet does not carry a TEMCO output's Auto/Manual (T3 binary outputs report overridden + out-of-service in every
mode), so the mode is read from the controller's own output table, in the background, every 30 s. The service
`bas_wiresheet.set_output_mode` writes Auto, or Manual with an override value, to one output and reads it back.

Checks on every change, under every access setting: the caller is a Wire Sheet editor (a call without a user, such as
an automation, and MCP agent accounts are refused), the controller has full access, the output is one of the outputs
chosen for this controller (`output_modes`), and safety and Commissioning Pending locks apply (Home Assistant labels
and the controller's own label and description). Every change goes to the Wire Sheet history.
"""
from __future__ import annotations

import logging
import time
from datetime import timedelta
from typing import Any, Awaitable, Callable

from homeassistant.components.sensor import SensorDeviceClass, SensorEntity
from homeassistant.core import HomeAssistant
from homeassistant.exceptions import HomeAssistantError, ServiceValidationError
from homeassistant.helpers.event import async_track_time_interval
from homeassistant.util import slugify

from . import t3000_policy

_LOGGER = logging.getLogger(__name__)
POLL = timedelta(seconds=30)
FAILS_UNAVAILABLE = 2
MODES = ("auto", "manual")


def outputs_of(devcfg: dict | None) -> list[int]:
    """Output numbers chosen for Auto/Manual entities on this controller ([] = none)."""
    ranges = (devcfg or {}).get("output_modes") or []
    return sorted(t3000_policy.parse_ranges(ranges)["OUT"]) if ranges else []


def state_of(rec: dict) -> str:
    """The output's effective mode: a hand/off switch on the panel overrides the software Auto/Manual."""
    hw = rec.get("hw_switch")
    if hw in ("hand", "off"):
        return hw
    return rec.get("auto_manual", "auto")


class OutputModeManager:
    def __init__(self, hass: HomeAssistant, *, devices: Callable[[], dict[int, dict]], names: Callable[[int], str],
                 run: Callable[..., Awaitable[Any]], lock: Callable[[int, str], Callable[..., str | None]],
                 permission: Callable[[str | None], Awaitable[str | None]], access: Callable[[int], str | None],
                 audit: Callable[[dict], Awaitable[None]], points: Callable[[int], dict[int, str]] | None = None) -> None:
        self.hass = hass
        self.points = points or (lambda inst: {})
        self.devices, self.names, self.run, self.lock = devices, names, run, lock
        self.permission, self.access, self.audit = permission, access, audit
        self.entities: dict[tuple[int, int], OutputModeSensor] = {}
        self.records: dict[tuple[int, int], dict] = {}
        self.failures: dict[int, int] = {}
        self.sensor_add: Callable | None = None
        self._unsub = None

    # ---- configuration and entities ----
    def wanted(self) -> dict[int, list[int]]:
        out = {}
        for inst, cfg in (self.devices() or {}).items():
            try:
                nums = outputs_of(cfg)
            except ValueError as err:
                _LOGGER.warning("BAS Wire Sheet: output_modes of controller %s: %s", inst, err)
                continue
            if nums:
                out[int(inst)] = nums
        return out

    async def refresh(self) -> None:
        """Create the entities for the configured outputs, read them once and start the periodic read."""
        self._ensure_entities()
        if self.wanted():
            await self.poll(background=False)
            if self._unsub is None:
                self._unsub = async_track_time_interval(self.hass, self._tick, POLL)

    def stop(self) -> None:
        if self._unsub is not None:
            self._unsub()
            self._unsub = None

    def _ensure_entities(self) -> None:
        if self.sensor_add is None:
            return
        new = []
        for inst, nums in self.wanted().items():
            for n in nums:
                if (inst, n) not in self.entities:
                    ent = OutputModeSensor(self, inst, n, self.names(inst))
                    self.entities[(inst, n)] = ent
                    new.append(ent)
        if new:
            self.sensor_add(new)

    def entity_key(self, entity_id: str) -> tuple[int, int] | None:
        for k, ent in self.entities.items():
            if ent.entity_id == entity_id:
                return k
        return None

    def mode_of(self, instance: int, output: int) -> str | None:
        """'auto' / 'manual' as last read from the controller, None when this output is not read."""
        rec = self.records.get((int(instance), int(output)))
        return rec.get("auto_manual") if rec else None

    # ---- reading (the controller is the source) ----
    async def _tick(self, _now=None) -> None:
        try:
            await self.poll(background=True)
        except Exception:  # noqa: BLE001 - polling must never stop
            _LOGGER.exception("BAS Wire Sheet: reading output Auto/Manual failed")

    async def poll(self, background: bool = True, only: int | None = None) -> None:
        from . import t3000_points
        from .t3000_bacnet import ControllerBusy
        for inst, nums in self.wanted().items():
            if only is not None and inst != only:
                continue

            def read(client, inst=inst, nums=nums):
                if client.identify() != inst:
                    raise HomeAssistantError("Wrong controller at this address")
                return t3000_points.read_outputs(client, nums)
            try:
                recs = await self.run(inst, read, background)
            except ControllerBusy:
                continue  # busy with operator work: keep the last values, try again next time
            except Exception as err:  # noqa: BLE001 - communication lost: unavailable after repeated failures
                self.failures[inst] = self.failures.get(inst, 0) + 1
                if self.failures[inst] >= FAILS_UNAVAILABLE:
                    for n in nums:
                        self.records.pop((inst, n), None)
                        if (inst, n) in self.entities:
                            self.entities[(inst, n)].apply(None, str(err))
                continue
            self.failures[inst] = 0
            now = time.time()
            linked = self.points(inst)
            for n, rec in recs.items():
                rec = {**rec, "read_at": now, "point_entity_id": linked.get(n), "locked": self._lock_reason(inst, n, rec)}
                self.records[(inst, n)] = rec
                if (inst, n) in self.entities:
                    self.entities[(inst, n)].apply(rec)

    # ---- changes ----
    async def set_mode(self, instance: int, output: int, mode: str, value: float | None, user_id: str | None, by: str) -> dict:
        from . import t3000_points
        instance, output, name = int(instance), int(output), f"OUT{int(output)}"
        target = f"t3000:{instance}:{name}"
        if mode not in MODES:
            raise ServiceValidationError("mode must be auto or manual")
        if mode == "auto" and value is not None:
            raise ServiceValidationError("In Auto the controller program owns the output: give a value only with Manual")
        refused = await self.permission(user_id)
        if refused:
            raise ServiceValidationError(refused)
        if output not in self.wanted().get(instance, []):
            raise ServiceValidationError(f"{name} of controller {instance} is not one of its Auto/Manual outputs (output_modes)")
        refused = self.access(instance)
        if refused:
            raise ServiceValidationError(refused)
        locked = self.lock(instance, name)  # safety / commissioning patterns on Home Assistant's labels
        reason = locked()
        if reason:
            raise ServiceValidationError(f"{name} is locked ({reason})")
        changes: dict[str, Any] = {"auto_manual": mode}
        if value is not None:
            changes["value"] = value

        def edit(client):
            if client.identify() != instance:
                raise HomeAssistantError("Wrong controller at this address")
            raw_before = t3000_points.read_struct(client, "OUT", output)
            own = t3000_points.decode("OUT", raw_before)
            why = locked(own["label"], own["description"])  # the controller's own label decides too
            if why:
                raise ServiceValidationError(f"{name} is locked ({why})")
            if mode == "manual" and value is not None and own["digital_analog"] == "digital" and float(value) not in (0, 1):
                raise ServiceValidationError(f"{name} is digital: the manual value is 1 (ON) or 0 (OFF)")
            try:
                return own, t3000_points.edit_point(client, instance, "OUT", output, changes)
            except t3000_points.BacnetError as err:
                # never leave an output half changed (e.g. Manual kept, value not): put the previous record back
                try:
                    t3000_points.write_struct(client, "OUT", output, raw_before)
                    back = t3000_points.decode("OUT", t3000_points.read_struct(client, "OUT", output))
                    kept = back["auto_manual"] == own["auto_manual"] and (
                        own["auto_manual"] == "auto" or back["value_raw"] == own["value_raw"])
                    note = (f"restored to {self._describe(own['auto_manual'], own['value'] if own['auto_manual'] == 'manual' else None)}"
                            if kept else "COULD NOT restore the previous mode: check the output")
                except Exception as back_err:  # noqa: BLE001 - reported with the original error
                    note = f"COULD NOT restore the previous mode ({back_err}): check the output"
                raise t3000_points.BacnetError(f"{err}; {note}") from err

        try:
            own, result = await self.run(instance, edit, False)
        except ServiceValidationError:
            raise
        except Exception as err:  # noqa: BLE001 - reported to the caller and kept in the history
            await self.audit({"by": by, "action": "output_mode", "target": target, "ok": False,
                              "detail": f"{name} -> {self._describe(mode, value)} failed: {err}"})
            raise HomeAssistantError(f"{name}: {err}") from err
        after = result["after"]
        await self.audit({"by": by, "action": "output_mode", "target": target, "ok": True,
                          "detail": f"{name} ({after.get('label') or own.get('label') or ''}): "
                                    f"{self._describe(result['before']['auto_manual'], result['before']['value'] if result['before']['auto_manual'] == 'manual' else None)} -> "
                                    f"{self._describe(after['auto_manual'], after['value'] if after['auto_manual'] == 'manual' else None)}"})
        rec = {**after, "read_at": time.time(), "point_entity_id": self.points(instance).get(output),
               "locked": self._lock_reason(instance, output, after)}
        self.records[(instance, output)] = rec
        if (instance, output) in self.entities:
            self.entities[(instance, output)].apply(rec)
        return {"instance": instance, "output": output, "auto_manual": after["auto_manual"], "value": after["value"],
                "hw_switch": after.get("hw_switch"), "changed": result["changed"]}

    def _lock_reason(self, instance: int, output: int, rec: dict) -> str | None:
        try:
            return self.lock(instance, f"OUT{output}")(rec.get("label") or "", rec.get("description") or "")
        except Exception:  # noqa: BLE001 - shown as locked when the check itself fails
            return "Protection check failed"

    @staticmethod
    def _describe(mode: str, value) -> str:
        return mode.upper() if value is None else f"{mode.upper()} {value:g}" if isinstance(value, (int, float)) else f"{mode.upper()} {value}"


def _entity_id(device_name: str, instance: int, output: int) -> str:
    return f"sensor.{slugify(device_name) or f't3_{instance}'}_out{output}_mode"


class OutputModeSensor(SensorEntity):
    """Effective mode of one controller output: auto, manual, or hand/off from the panel's switch."""

    _attr_should_poll = False
    _attr_device_class = SensorDeviceClass.ENUM
    _attr_options = ["auto", "manual", "hand", "off"]

    def __init__(self, mgr: OutputModeManager, instance: int, output: int, device_name: str) -> None:
        self._mgr, self._instance, self._output = mgr, instance, output
        self._attr_unique_id = f"bas_wiresheet_output_mode:{instance}:{output}"
        self.entity_id = _entity_id(device_name, instance, output)
        self._device_name = device_name
        self._attr_name = f"{device_name} OUT{output} Auto/Manual"
        self._attr_available = False
        self._attr_native_value = None
        self._attrs: dict[str, Any] = {"instance": instance, "output": output, "point": f"OUT{output}"}

    @property
    def icon(self):
        return {"auto": "mdi:alpha-a-circle-outline", "manual": "mdi:hand-back-right", "hand": "mdi:hand-back-right-outline",
                "off": "mdi:power-plug-off-outline"}.get(self._attr_native_value or "", "mdi:help-circle-outline")

    @property
    def extra_state_attributes(self):
        return self._attrs

    def apply(self, rec: dict | None, reason: str | None = None) -> None:
        if rec is None:
            self._attr_available = False
            self._attrs = {**self._attrs, "reason": reason}
        else:
            label = rec.get("label") or ""
            self._attr_available = True
            self._attr_native_value = state_of(rec)
            self._attr_name = f"{self._device_name} OUT{self._output} Auto/Manual" + (f" ({label})" if label else "")
            self._attrs = {"instance": self._instance, "output": self._output, "point": f"OUT{self._output}",
                           "label": label, "description": rec.get("description") or "",
                           "software_mode": rec.get("auto_manual"), "hw_switch": rec.get("hw_switch"),
                           "digital": rec.get("digital_analog") == "digital", "value": rec.get("value"),
                           "units": rec.get("units") or rec.get("range_name") or "", "read_at": rec.get("read_at"),
                           "point_entity_id": rec.get("point_entity_id"), "locked": rec.get("locked"),
                           "device": self._device_name}
        if self.hass is not None:
            self.async_write_ha_state()
