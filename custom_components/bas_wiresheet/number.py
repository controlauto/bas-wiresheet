"""Adjustable HVAC parameters exposed to Home Assistant (one number entity per parameter)."""
from __future__ import annotations

from homeassistant.components.number import NumberEntity, NumberMode
from homeassistant.core import HomeAssistant

from .const import DOMAIN


async def async_setup_platform(hass: HomeAssistant, config, async_add_entities, discovery_info=None) -> None:
    hass.data[DOMAIN]["number_add"] = async_add_entities
    mgr = hass.data[DOMAIN].get("exposures")
    if mgr is not None:
        mgr.number_add = async_add_entities
        mgr._ensure_entities(mgr.repo.exposure_registry())


class ExposedNumber(NumberEntity):
    """A setpoint or tuning value the controller program reads from a VAR. The controller is the source of the value."""

    _attr_should_poll = False
    _attr_mode = NumberMode.BOX
    _attr_icon = "mdi:tune-vertical"

    def __init__(self, mgr, key: str, meta: dict) -> None:
        self._mgr, self._key, self._linked = mgr, key, False
        self._attr_unique_id = f"bas_wiresheet_expose:{key}"  # stable: renaming or redeploying the sheet keeps the entity
        self._attr_available = False
        self._attr_native_value = None
        self._reason = None
        self.set_meta(meta, write=False)

    def set_meta(self, meta: dict, write: bool = True) -> None:
        from .exposure import entity_name
        self._meta = meta
        self._attr_name = entity_name(meta)
        self._attr_native_unit_of_measurement = meta.get("unit") or None
        self._attr_native_min_value = meta["min"] if meta.get("min") is not None else -1e9
        self._attr_native_max_value = meta["max"] if meta.get("max") is not None else 1e9
        self._attr_native_step = meta.get("step") or 0.1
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

    async def async_set_native_value(self, value: float) -> None:
        ctx = self._context
        await self._mgr.set_value(self._key, value, ctx.user_id if ctx else None, by="Home Assistant entity")
