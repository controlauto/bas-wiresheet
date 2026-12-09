"""One status sensor per monitoring sheet that runs inside Home Assistant (recorded in history)."""
from __future__ import annotations

import math

from homeassistant.util import slugify
from homeassistant.components.sensor import SensorEntity, SensorStateClass
from homeassistant.core import HomeAssistant

from .const import DOMAIN


async def async_setup_platform(hass: HomeAssistant, config, async_add_entities, discovery_info=None) -> None:
    runner = hass.data[DOMAIN]["runner"]
    runner.add_entities = async_add_entities
    hass.data[DOMAIN]["sensor_add"] = async_add_entities  # the alarm watch may be created after this platform
    watch = hass.data[DOMAIN].get("alarm_watch")
    if watch is not None:
        watch.add_entities = async_add_entities
    for sid, run in runner.sheets.items():
        runner._ensure_entity(sid, run.sheet.get("name", sid))
    modes = hass.data[DOMAIN].get("output_modes")
    if modes is not None:
        modes.sensor_add = async_add_entities
        modes._ensure_entities()
    mgr = hass.data[DOMAIN].get("exposures")
    if mgr is not None:
        mgr.sensor_add = async_add_entities
        mgr._ensure_entities(mgr.repo.exposure_registry())


class SheetStatusSensor(SensorEntity):
    _attr_should_poll = False
    _attr_icon = "mdi:sitemap-outline"

    def __init__(self, sheet_id: str, name: str) -> None:
        self._sheet_id = sheet_id
        self._attr_unique_id = f"bas_wiresheet_sheet_{sheet_id}"
        self.entity_id = f"sensor.bas_wiresheet_{sheet_id.replace('-', '_')}"
        self._attr_name = f"Wire Sheet {name}"
        self._attr_native_value = None
        self._attr_extra_state_attributes = {"sheet_id": sheet_id}
        self._attr_available = True

    def set_name(self, name: str) -> None:
        self._attr_name = f"Wire Sheet {name}"

    def update_status(self, status: str, per: dict[str, str], rev: int, commissioning: bool = False) -> None:
        attrs = {"sheet_id": self._sheet_id, "revision": rev, "points": dict(per)}
        if commissioning:  # so that automations do not take these readings for operating faults
            attrs["commissioning_pending"] = True
        changed = status != self._attr_native_value or attrs != self._attr_extra_state_attributes or not self._attr_available
        self._attr_native_value = status
        self._attr_available = True
        self._attr_extra_state_attributes = attrs
        if changed and self.hass is not None:
            self.async_write_ha_state()

    def set_stopped(self) -> None:
        self._attr_available = False
        if self.hass is not None:
            self.async_write_ha_state()


class DisplayValueSensor(SensorEntity):
    """A numeric display explicitly published by the HA sheet runner."""

    _attr_should_poll = False
    _attr_available = False
    _attr_native_value = None
    _attr_state_class = SensorStateClass.MEASUREMENT  # numeric values: long-term statistics in Home Assistant

    def __init__(self, sheet_id: str, block_id: str, name: str) -> None:
        self._attr_unique_id = f"bas_wiresheet_display:{sheet_id}:{block_id}"
        self._attr_name = name
        self.entity_id = f"sensor.{slugify(name) or 'wire_sheet_display'}"
        self._attr_extra_state_attributes = {"sheet_id": sheet_id, "block_id": block_id}

    def update_display(self, name: str, unit: str | None, signal: dict) -> None:
        value = signal.get("v")
        available = signal.get("q") == "good" and type(value) in (int, float) and math.isfinite(value)
        value = value if available else None
        state = (name, unit, available, value)
        if state == (self.name, self.native_unit_of_measurement, self.available, self.native_value):
            return
        self._attr_name, self._attr_native_unit_of_measurement, self._attr_available, self._attr_native_value = state
        if self.hass is not None:
            self.async_write_ha_state()

    def set_stopped(self) -> None:
        self.update_display(self.name, self.native_unit_of_measurement, {})


class ExposedValueSensor(SensorEntity):
    """A read-only HVAC parameter: the controller program writes its value to a VAR every scan; read from the controller."""

    _attr_should_poll = False
    _attr_icon = "mdi:information-outline"
    _attr_state_class = SensorStateClass.MEASUREMENT

    def __init__(self, mgr, key: str, meta: dict) -> None:
        self._mgr, self._key, self._linked, self._reason = mgr, key, False, None
        self._attr_unique_id = f"bas_wiresheet_expose:{key}"
        self._attr_available = False
        self._attr_native_value = None
        self.set_meta(meta, write=False)

    def set_meta(self, meta: dict, write: bool = True) -> None:
        from .exposure import entity_name
        self._meta = meta
        self._attr_name = entity_name(meta)
        self._attr_native_unit_of_measurement = meta.get("unit") or None
        if write and self.hass is not None:
            self.async_write_ha_state()

    @property
    def extra_state_attributes(self):
        from .exposure_ha import entity_attrs
        return entity_attrs(self._meta, self._linked, self._reason)

    def set_link(self, linked: bool) -> None:
        self._linked = linked
        if self.hass is not None:
            self.async_write_ha_state()

    def apply_reading(self, value, available: bool, reason: str | None = None) -> None:
        self._attr_native_value, self._attr_available, self._reason = value, available, reason
        if self.hass is not None:
            self.async_write_ha_state()
