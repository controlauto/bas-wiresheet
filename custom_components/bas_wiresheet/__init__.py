"""BAS Wire Sheet: visual monitoring logic editor for Home Assistant, executed by Node-RED."""
from __future__ import annotations

import asyncio
import base64
import binascii
import copy
import difflib
import hashlib
import json
import logging
import re
import secrets
import struct
import time
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

import voluptuous as vol

from homeassistant.components import frontend, panel_custom, persistent_notification, websocket_api
from homeassistant.components.http import StaticPathConfig
from homeassistant.core import HomeAssistant, callback
from homeassistant.helpers import config_validation as cv
from homeassistant.helpers.aiohttp_client import async_get_clientsession
from homeassistant.helpers.typing import ConfigType

from homeassistant.helpers.dispatcher import async_dispatcher_connect, async_dispatcher_send
from homeassistant.helpers.event import async_track_time_change
from homeassistant.helpers import discovery
from homeassistant.const import EVENT_HOMEASSISTANT_STARTED, EVENT_HOMEASSISTANT_STOP
from homeassistant.core import CoreState

from .compiler import compile_sheet, diff_flows, load_runtime, tab_id, to_flow_payload
from .const import (
    CONF_EDITORS, CONF_NODERED_TEST, DOMAIN, PANEL_ICON, PANEL_TITLE, PANEL_URL_PATH,
    PREVIEW_TTL_S, STATIC_URL, TARGET_PRODUCTION, TARGET_TEST, VERSION,
)
from . import t3000, t3000_alarms, t3000_bacnet, t3000_basic, t3000_import, t3000_points, t3000_policy, t3000_settings, t3000_sim, t3000_snapshot, t3000_tables, t3000_toolchain
from .controller_tools import AlarmWatch, SnapshotStore
from .t3000_policy import make_guard
from . import exposure, mapping, program_build, program_watch, project, protection, readback, recovery, slots, verification
from .mcp_tools import policy as mcp_policy
from .program_watch import ProgramWatch
from .sheet_runner import SheetRunner
from .nodered import NodeRedClient, NodeRedError, flow_differences
from .repository import DraftConflict, RepoError, SheetRepository
from .validation import ID_RE, has_errors, load_catalog, sequence_error, validate_sheet

_LOGGER = logging.getLogger(__name__)

NODERED_SCHEMA = vol.Schema({
    vol.Required("url"): cv.url,
    vol.Required("ha_server_id"): cv.string,
    vol.Optional("auth", default="none"): vol.In(["none", "token", "basic"]),
    vol.Optional("username"): cv.string,
    vol.Optional("password"): cv.string,
    vol.Optional("verify_ssl", default=True): cv.boolean,
    vol.Optional("name", default="Test Node-RED"): cv.string,
})

T3_RANGE = vol.Match(r"^(IN|OUT|VAR)\d+(-\d+)?$")
T3_DEVICE_SCHEMA = vol.Schema({
    vol.Optional("model"): vol.In(list(t3000.MODEL_PROFILES)),
    vol.Optional("locked", default=[]): vol.All(cv.ensure_list, [vol.All(cv.string, vol.Upper, T3_RANGE)]),
    vol.Optional("sandbox", default=[]): vol.All(cv.ensure_list, [vol.All(cv.string, vol.Upper, T3_RANGE)]),
    # Controller program access is off unless enabled per device and per program slot.
    vol.Optional("allow_program_read", default=False): cv.boolean,
    vol.Optional("program_write_slots", default=[]): vol.All(cv.ensure_list, [vol.All(vol.Coerce(int), vol.Range(min=1, max=16))]),
    # Editing a program that already writes physical or locked points needs this second, explicit switch.
    vol.Optional("allow_editing_physical_outputs", default=False): cv.boolean,
    # IP controller: "192.0.2.10[:47808]". MS/TP controller behind a router: "router_ip[:port]/network:mac".
    vol.Optional("address"): vol.Match(r"^[0-9.]+(:\d+)?(/\d+:(\d+|0x[0-9a-fA-F]+))?$"),
    vol.Optional("name"): cv.string,  # shown for controllers reached by address only
    # Explorer may write a value only to sandbox points on virtual ports of a device that enables this.
    vol.Optional("allow_point_writes", default=False): cv.boolean,
    # "full": every program slot and every point may be changed, physical outputs included. Safety points
    # (interlocks, limits, freeze, fire, smoke, emergency stop) and Commissioning Pending equipment stay locked
    # under every setting.
    vol.Optional("access", default="restricted"): vol.In(["restricted", "full"]),
    # Outputs that get an Auto/Manual sensor and can be set to Auto or Manual (with an override value) from Home
    # Assistant with bas_wiresheet.set_output_mode. Changing them still needs full access and an editor.
    vol.Optional("output_modes", default=[]): vol.All(cv.ensure_list, [vol.All(cv.string, vol.Upper, vol.Match(r"^OUT\d+(-\d+)?$"))]),
})
# Virtual controller inside Home Assistant (t3000_sim): answers like a real panel, programs run in T3000's interpreter.
T3_SIM_SCHEMA = vol.Schema({
    vol.Optional("name"): cv.string,
    vol.Optional("model", default="T3-BB"): vol.In(list(t3000.MODEL_PROFILES)),
    vol.Optional("bind", default="127.0.0.1"): vol.Match(r"^\d{1,3}(\.\d{1,3}){3}$"),
    vol.Optional("port", default=t3000_sim.DEFAULT_PORT): vol.All(vol.Coerce(int), vol.Range(min=1024, max=65535)),
    vol.Optional("scan_ms", default=1000): vol.All(vol.Coerce(int), vol.Range(min=100, max=10000)),
    vol.Optional("access", default="full"): vol.In(["restricted", "full"]),
    vol.Optional("locked", default=[]): vol.All(cv.ensure_list, [vol.All(cv.string, vol.Upper, T3_RANGE)]),
    vol.Optional("sandbox", default=[]): vol.All(cv.ensure_list, [vol.All(cv.string, vol.Upper, T3_RANGE)]),
    # simulated sensors that follow a Home Assistant entity: input number -> entity id
    vol.Optional("inputs", default={}): {vol.All(vol.Coerce(int), vol.Range(min=1, max=64)): cv.entity_id},
})
T3000_SCHEMA = vol.Schema({vol.Optional("devices", default={}): {vol.Coerce(int): T3_DEVICE_SCHEMA},
                           vol.Optional("simulators", default={}): {vol.All(vol.Coerce(int), vol.Range(min=1, max=4194302)): T3_SIM_SCHEMA},
                           # Applies "full" access to every BACnet controller in Home Assistant, including ones added later.
                           vol.Optional("full_access_all_devices", default=False): cv.boolean,
                           # BACnet network number -> router IP[:port], for TEMCO controllers on MS/TP (address "network:mac").
                           vol.Optional("mstp_routers", default={}): {vol.Coerce(int): vol.Match(r"^[0-9.]+(:\d+)?$")},
                           # Obsolete: accepted so existing configurations load, but it no longer unlocks anything.
                           vol.Optional("unlock_protected_points", default=False): cv.boolean,
                           # Site equipment to lock (for example Commissioning Pending): name, regex pattern on labels/entity ids/programs.
                           vol.Optional("locked_equipment", default=[]): [vol.Schema({vol.Required("name"): cv.string, vol.Required("pattern"): cv.string,
                                                                                      vol.Optional("tag"): cv.string,
                                                                                      vol.Optional("exclude_from_sheets", default=False): cv.boolean})],
                           # Nightly read of every readable controller's programs; changes made outside this panel are reported.
                           vol.Optional("program_watch", default=True): cv.boolean,
                           # broad access: every TEMCO controller, all slots, no sandbox or physical-output rules. Safety and
                           # Commissioning Pending locks, typed confirmations, identity checks, read-back, backups and
                           # restore-on-failure stay.
                           vol.Optional("unrestricted", default=False): cv.boolean,
                           vol.Optional("alarm_poll_s", default=60): vol.All(vol.Coerce(int), vol.Range(min=0, max=3600)),
                           vol.Optional("program_watch_time", default="02:30:00"): cv.time})

CONFIG_SCHEMA = vol.Schema({
    DOMAIN: vol.Schema({
        vol.Optional(CONF_EDITORS, default=[]): vol.All(cv.ensure_list, [cv.string]),
        vol.Optional("admins_are_editors", default=True): cv.boolean,
        vol.Optional(CONF_NODERED_TEST): NODERED_SCHEMA,
        vol.Optional("t3000", default={}): T3000_SCHEMA,
        # Model Context Protocol access (off by default): see docs/mcp.md
        vol.Optional("mcp", default={}): vol.Schema({
            vol.Optional("enabled", default=False): cv.boolean,
            vol.Optional("families", default=[]): vol.All(cv.ensure_list, [vol.In(list(mcp_policy.FAMILIES))]),
            vol.Optional("agent_users", default=[]): vol.All(cv.ensure_list, [cv.string]),
        }),
    })
}, extra=vol.ALLOW_EXTRA)


async def async_setup(hass: HomeAssistant, config: ConfigType) -> bool:
    conf = config.get(DOMAIN)
    if conf is None:
        return True  # set up from the UI (config entry) instead
    hass.data.setdefault(f"{DOMAIN}_yaml", True)
    ok = await _async_setup_core(hass, conf, config)
    if not hass.config_entries.async_entries(DOMAIN):
        # copy the YAML settings into a UI entry (inactive while the YAML exists), so the YAML can be removed later
        from homeassistant.config_entries import SOURCE_IMPORT
        from .config_flow import conf_to_options
        hass.async_create_task(hass.config_entries.flow.async_init(DOMAIN, context={"source": SOURCE_IMPORT}, data=conf_to_options(conf)))
        persistent_notification.async_create(
            hass, "The BAS Wire Sheet YAML configuration was copied to Settings > Devices & services > BAS Wire Sheet. "
            "To manage it from there, remove the `bas_wiresheet:` YAML configuration and restart Home Assistant. "
            "Until then the YAML configuration stays in use.", title="BAS Wire Sheet", notification_id="bas_wiresheet_yaml_imported")
    return ok


async def async_setup_entry(hass: HomeAssistant, entry) -> bool:
    """UI configuration. When YAML configuration exists it wins and the entry only says so."""
    if hass.data.get(f"{DOMAIN}_yaml"):
        _LOGGER.warning("BAS Wire Sheet is configured in YAML; the settings of the UI entry are not used")
        return True
    from .config_flow import options_to_conf
    conf = CONFIG_SCHEMA({DOMAIN: options_to_conf(dict(entry.options))})[DOMAIN]
    if DOMAIN in hass.data:  # already running (options changed): apply the new settings in place
        _apply_conf(hass, conf)
    else:
        await _async_setup_core(hass, conf, {})
    entry.async_on_unload(entry.add_update_listener(_entry_updated))
    return True


async def _entry_updated(hass: HomeAssistant, entry) -> None:
    from .config_flow import options_to_conf
    _apply_conf(hass, CONFIG_SCHEMA({DOMAIN: options_to_conf(dict(entry.options))})[DOMAIN])


async def async_unload_entry(hass: HomeAssistant, entry) -> bool:
    return True  # the panel stays registered until Home Assistant restarts; new settings apply on reload


def _apply_conf(hass: HomeAssistant, conf: dict) -> None:
    """Access and controller settings take effect at once (they are read on every command)."""
    data = hass.data[DOMAIN]
    conf = _with_simulators(conf)
    data["conf"] = conf
    if "simulators" in data:
        hass.async_create_task(data["simulators"].apply(conf.get("t3000", {}).get("simulators", {})))
    t3000_policy.set_site_patterns(conf.get("t3000", {}).get("locked_equipment", []))
    if conf.get("t3000", {}).get("unlock_protected_points"):
        _LOGGER.warning("BAS Wire Sheet: unlock_protected_points no longer unlocks safety or Commissioning Pending points; remove it")
    from .validation import set_excluded_equipment
    set_excluded_equipment(conf.get("t3000", {}).get("locked_equipment", []))
    _register_mcp(hass)
    watch = data.get("alarm_watch")
    if watch is not None:
        watch.stop()
        watch.interval_s = conf.get("t3000", {}).get("alarm_poll_s", 60)
        watch.start()
    data.pop("t3_settings", None)
    modes = data.get("output_modes")
    if modes is not None and hass.state is CoreState.running:
        hass.async_create_task(modes.refresh())


def _with_simulators(conf: dict) -> dict:
    """Virtual controllers appear under t3000: devices, reached at their own address."""
    t3 = conf.get("t3000") or {}
    if not t3.get("simulators"):
        return conf
    return {**conf, "t3000": t3000_sim.merge_devices(t3)}


SIM_SET_INPUT_SCHEMA = vol.Schema({
    vol.Required("instance"): vol.Coerce(int),
    vol.Required("input"): vol.All(vol.Coerce(int), vol.Range(min=1, max=64)),
    vol.Optional("value"): vol.Coerce(float),
    vol.Optional("status"): vol.In(list(t3000_sim.SENSOR_STATES)),
})
SIM_INSTANCE_SCHEMA = vol.Schema({vol.Required("instance"): vol.Coerce(int)})
SET_OUTPUT_MODE_SCHEMA = vol.All(vol.Schema({
    vol.Optional("entity_id"): cv.entity_id,
    vol.Optional("instance"): vol.Coerce(int),
    vol.Optional("output"): vol.All(vol.Coerce(int), vol.Range(min=1, max=64)),
    vol.Required("mode"): vol.In(["auto", "manual"]),
    vol.Optional("value"): vol.Coerce(float),
}), cv.has_at_least_one_key("entity_id", "instance"))


def _register_output_mode_service(hass: HomeAssistant) -> None:
    """bas_wiresheet.set_output_mode: Auto, or Manual with an override value, on one output (see output_modes.py)."""
    from homeassistant.exceptions import ServiceValidationError
    from homeassistant.core import SupportsResponse

    async def set_output_mode(call):
        mgr = hass.data[DOMAIN]["output_modes"]
        d = call.data
        if d.get("entity_id"):
            key = mgr.entity_key(d["entity_id"])
            if key is None:
                raise ServiceValidationError(f"{d['entity_id']} is not a BAS Wire Sheet output Auto/Manual sensor")
            instance, output = key
        else:
            if "output" not in d:
                raise ServiceValidationError("Give entity_id, or instance and output")
            instance, output = d["instance"], d["output"]
        user = await hass.auth.async_get_user(call.context.user_id) if call.context.user_id else None
        by = user.name if user else "Home Assistant"
        return await mgr.set_mode(instance, output, d["mode"], d.get("value"), call.context.user_id, by)

    if not hass.services.has_service(DOMAIN, "set_output_mode"):
        hass.services.async_register(DOMAIN, "set_output_mode", set_output_mode, SET_OUTPUT_MODE_SCHEMA,
                                     supports_response=SupportsResponse.OPTIONAL)


async def _output_mode_permission(hass: HomeAssistant, user_id: str | None) -> str | None:
    """Who may switch a physical output between Auto and Manual from Home Assistant: a Wire Sheet editor, in person."""
    if user_id is None:
        return "Auto/Manual of a controller output is changed only by a person (a Wire Sheet editor), not by an automation"
    refused = mcp_policy.write_refused(hass.data[DOMAIN]["conf"], user_id)
    if refused:
        return refused
    user = await hass.auth.async_get_user(user_id)
    if user is None or _role(hass, user) != "editor":
        return "Editor permission is required to change Auto/Manual of a controller output"
    return None


def _output_mode_access(hass: HomeAssistant, instance: int) -> str | None:
    if (_t3_effective(hass, instance) or {}).get("access") != "full":
        return f"Auto/Manual can be changed only with full access (device {instance})"
    return None


def _output_mode_lock(hass: HomeAssistant, instance: int, name: str):
    """Safety and Commissioning Pending locks of one point: Home Assistant's texts now, the controller's own label later."""
    t3conf = hass.data[DOMAIN]["conf"].get("t3000", {})
    devcfg = t3000_policy.device_configs(t3conf).get(int(instance))
    known = _t3_point_texts(hass, int(instance)).get(name, "")
    return lambda *own: protection.point_lock(devcfg, name, known, *own)


def _output_mode_devices(hass: HomeAssistant) -> dict[int, dict]:
    return {int(k): v for k, v in (hass.data[DOMAIN]["conf"].get("t3000", {}).get("devices") or {}).items()}


def _output_entities(hass: HomeAssistant, instance: int) -> dict[int, str]:
    """Output number -> the BACnet/IP integration's entity of that output (how dashboards find the Auto/Manual sensor)."""
    conf = hass.data[DOMAIN]["conf"].get("t3000", {})
    device = next((d for d in t3000.list_devices(hass, conf, include_all=True) if d["instance"] == instance), None)
    if not device or device.get("direct"):
        return {}
    return {int(p["index"]): p["entity_id"] for p in t3000.list_points(hass, conf, device["device_id"])["points"]
            if p["category"] == "OUT" and p.get("index") is not None}


def _device_name(hass: HomeAssistant, instance: int) -> str:
    conf = hass.data[DOMAIN]["conf"].get("t3000", {})
    for d in t3000.list_devices(hass, conf, include_all=True):
        if d["instance"] == instance:
            return d["name"] or f"Controller {instance}"
    return f"Controller {instance}"


def _register_sim_services(hass: HomeAssistant) -> None:
    """Admin services for the virtual controllers: the simulated field (sensors) and the panel's power switch."""
    from homeassistant.exceptions import HomeAssistantError
    from homeassistant.helpers.service import async_register_admin_service

    def _sim(call):
        try:
            return hass.data[DOMAIN]["simulators"].get(call.data["instance"])
        except ValueError as err:
            raise HomeAssistantError(str(err)) from err

    async def set_input(call) -> None:
        try:
            _sim(call).set_sensor(call.data["input"], call.data.get("value"), call.data.get("status"))
        except ValueError as err:
            raise HomeAssistantError(str(err)) from err

    async def power_cycle(call) -> None:
        await _sim(call).power_cycle()

    async def factory_reset(call) -> None:
        await _sim(call).factory_reset()

    if hass.services.has_service(DOMAIN, "simulator_set_input"):
        return
    async_register_admin_service(hass, DOMAIN, "simulator_set_input", set_input, SIM_SET_INPUT_SCHEMA)
    async_register_admin_service(hass, DOMAIN, "simulator_power_cycle", power_cycle, SIM_INSTANCE_SCHEMA)
    async_register_admin_service(hass, DOMAIN, "simulator_factory_reset", factory_reset, SIM_INSTANCE_SCHEMA)


def _register_mcp(hass: HomeAssistant) -> None:
    """Offer the MCP tools as a Home Assistant LLM API while MCP access is enabled (the Model Context Protocol Server
    integration serves it); withdraw them when it is turned off."""
    data = hass.data[DOMAIN]
    wanted = mcp_policy.settings(data["conf"])["enabled"]
    if wanted and "mcp_unregister" not in data:
        from homeassistant.helpers import llm

        from .mcp_tools.api import BasWireSheetApi
        data["mcp_unregister"] = llm.async_register_api(hass, BasWireSheetApi(hass))
    elif not wanted and "mcp_unregister" in data:
        data.pop("mcp_unregister")()


async def _async_setup_core(hass: HomeAssistant, conf: dict, config: ConfigType) -> bool:
    await hass.async_add_executor_job(load_catalog)
    await hass.async_add_executor_job(load_runtime)
    from . import macros as _macros
    await hass.async_add_executor_job(_macros.catalog)  # HVAC block definitions, read once outside the event loop
    repo = SheetRepository(hass)
    await repo.async_load()
    if conf.get("t3000", {}).get("unlock_protected_points"):
        _LOGGER.warning("BAS Wire Sheet: unlock_protected_points no longer unlocks safety or Commissioning Pending points; remove it")
    for p in await repo.recover_transfers():
        _LOGGER.warning("BAS Wire Sheet: a transfer to %s was interrupted; read the controller and reconcile", p.get("target"))
    conf = _with_simulators(conf)
    data: dict[str, Any] = {
        "repo": repo, "conf": conf, "previews": {}, "live": {},
        "nodered": {TARGET_TEST: NodeRedClient(async_get_clientsession(hass), {**conf[CONF_NODERED_TEST]})} if CONF_NODERED_TEST in conf else {},
    }
    hass.data[DOMAIN] = data
    sims = t3000_sim.SimulatorManager(hass)
    data["simulators"] = sims
    await sims.apply(conf.get("t3000", {}).get("simulators", {}))
    _register_sim_services(hass)

    async def _sims_stop(_event=None) -> None:
        await sims.stop()

    hass.bus.async_listen_once(EVENT_HOMEASSISTANT_STOP, _sims_stop)
    data["templates"] = await hass.async_add_executor_job(_load_templates)
    _register_mcp(hass)
    t3000_policy.set_site_patterns(conf.get("t3000", {}).get("locked_equipment", []))
    from .validation import set_excluded_equipment
    set_excluded_equipment(conf.get("t3000", {}).get("locked_equipment", []))
    runner = SheetRunner(hass, SIGNAL_LIVE, data["live"], repo.add_audit)
    await runner.async_load()
    data["runner"] = runner
    hass.async_create_task(discovery.async_load_platform(hass, "sensor", DOMAIN, {}, config))

    async def _start_runtimes(_event=None) -> None:
        if repo.loaded_from_disk:  # without the sheet storage nothing can be called an orphan
            ids = {s["id"] for s in repo.all_sheets()}
            gone = await runner.reconcile(ids)
            exposures = hass.data[DOMAIN].get("exposures")
            if exposures is not None:
                for sid in {m.get("sheet_id") for m in repo.exposure_registry().values()} - ids:
                    await exposures.forget_sheet(sid)
            if gone:
                _LOGGER.info("BAS Wire Sheet: removed sensors and saved state of deleted sheets: %s", ", ".join(gone))
        for s in repo.all_sheets():
            hr = s.get("ha_runtime") or {}
            if hr.get("enabled"):
                try:
                    rev = repo.get_revision(s["id"], hr["rev"])["sheet"]
                    await runner.start(s["id"], rev, hr["rev"], hr.get("by", "?"), repo.revision_saved_ms(s["id"], hr["rev"]))
                except (RepoError, ValueError, KeyError) as err:
                    _LOGGER.warning("BAS Wire Sheet: sheet %s could not start in Home Assistant: %s", s["id"], err)

    async def _save_runtimes(_event=None) -> None:
        for sid in list(runner.sheets):
            await runner.stop(sid)

    if hass.state is CoreState.running:
        hass.async_create_task(_start_runtimes())
    else:
        hass.bus.async_listen_once(EVENT_HOMEASSISTANT_STARTED, _start_runtimes)
    hass.bus.async_listen_once(EVENT_HOMEASSISTANT_STOP, _save_runtimes)
    watch = ProgramWatch(hass)
    await watch.async_load()
    data["watch"] = watch
    data["project"] = project.ProjectStore(hass)
    await data["project"].async_load()
    snapshots = SnapshotStore(hass)
    await snapshots.async_load()
    data["snapshots"] = snapshots

    def _alarm_devices() -> list[dict]:
        out = []
        for d in t3000.list_devices(hass, hass.data[DOMAIN]["conf"].get("t3000", {})):  # current settings (UI changes apply at once)
            if (_t3_effective(hass, d["instance"]) or {}).get("allow_program_read"):
                out.append(d)
        return out

    async def _alarm_run(instance: int, fn, background: bool = True):
        # the periodic poll is skipped while the controller is busy; Read Alarms in the panel waits its turn
        return await _t3_run(hass, instance, _t3_require(hass, instance), fn, background=background)

    alarm_watch = AlarmWatch(hass, _alarm_devices, _alarm_run, repo.add_audit, conf.get("t3000", {}).get("alarm_poll_s", 60))
    data["alarm_watch"] = alarm_watch
    # HVAC parameters exposed to Home Assistant: number / sensor entities fed from the controller's VARs
    from .exposure_ha import ExposureManager

    async def _expose_run(instance: int, fn, background: bool):
        return await _t3_run(hass, instance, _t3_require(hass, instance), fn, background=background)

    exposures = ExposureManager(hass, repo, lambda: load_catalog()["blocks"], _expose_run,
                                lambda uid, sid: _user_may_adjust(hass, uid, sid), lambda inst, var: _var_protected(hass, inst, var), repo.add_audit)
    exposures.number_add, exposures.sensor_add = data.get("number_add"), data.get("sensor_add")
    data["exposures"] = exposures
    hass.async_create_task(discovery.async_load_platform(hass, "number", DOMAIN, {}, config))
    hass.async_create_task(exposures.refresh())
    # Auto/Manual of chosen outputs: sensors read from the controller, changed with bas_wiresheet.set_output_mode
    from .output_modes import OutputModeManager

    async def _modes_run(instance: int, fn, background: bool):
        return await _t3_run(hass, instance, _t3_effective(hass, instance) or {}, fn, background=background)

    modes = OutputModeManager(hass, devices=lambda: _output_mode_devices(hass), names=lambda inst: _device_name(hass, inst), run=_modes_run,
                              lock=lambda inst, name: _output_mode_lock(hass, inst, name),
                              permission=lambda uid: _output_mode_permission(hass, uid),
                              access=lambda inst: _output_mode_access(hass, inst), audit=repo.add_audit,
                              points=lambda inst: _output_entities(hass, inst))
    modes.sensor_add = data.get("sensor_add")
    data["output_modes"] = modes
    _register_output_mode_service(hass)

    async def _modes_start(_event=None) -> None:  # after start: the BACnet/IP integration has named the controllers
        try:
            await modes.refresh()
        except Exception:  # noqa: BLE001 - a controller that does not answer must not stop the integration
            _LOGGER.exception("BAS Wire Sheet: first read of output Auto/Manual failed")

    if hass.state is CoreState.running:
        hass.async_create_task(_modes_start())
    else:
        hass.bus.async_listen_once(EVENT_HOMEASSISTANT_STARTED, _modes_start)

    @callback
    def _modes_stop(_event=None) -> None:
        modes.stop()

    hass.bus.async_listen_once(EVENT_HOMEASSISTANT_STOP, _modes_stop)
    if data.get("sensor_add"):  # the sensor platform was set up first
        alarm_watch.add_entities = data["sensor_add"]
    @callback
    def _alarms_start(_event=None) -> None:
        alarm_watch.start()

    @callback
    def _alarms_stop(_event=None) -> None:
        alarm_watch.stop()

    if hass.state is CoreState.running:
        _alarms_start()
    else:
        hass.bus.async_listen_once(EVENT_HOMEASSISTANT_STARTED, _alarms_start)
    hass.bus.async_listen_once(EVENT_HOMEASSISTANT_STOP, _alarms_stop)
    t3conf = conf.get("t3000", {})
    if t3conf.get("program_watch", True):
        at = t3conf.get("program_watch_time")

        async def _nightly(now) -> None:
            await _watch_run(hass, "nightly")

        async_track_time_change(hass, _nightly, hour=at.hour, minute=at.minute, second=at.second)

    frontend_dir = Path(__file__).parent / "frontend"
    runtime_dir = Path(__file__).parent / "runtime"
    await hass.http.async_register_static_paths([
        StaticPathConfig(f"{STATIC_URL}/frontend", str(frontend_dir), True),
        StaticPathConfig(f"{STATIC_URL}/runtime", str(runtime_dir), True),
    ])
    asset_v = await hass.async_add_executor_job(_asset_hash, frontend_dir / "bas-wiresheet-panel.js")
    # dashboards: press and hold an output on a P&ID for 3 s to set Auto / Manual (see docs/output-auto-manual.md)
    override_v = await hass.async_add_executor_job(_asset_hash, frontend_dir / "bws-override.js")
    frontend.add_extra_js_url(hass, f"{STATIC_URL}/frontend/bws-override.js?v={override_v}")
    await panel_custom.async_register_panel(
        hass,
        frontend_url_path=PANEL_URL_PATH,
        webcomponent_name="bas-wiresheet-panel",
        sidebar_title=PANEL_TITLE,
        sidebar_icon=PANEL_ICON,
        module_url=f"{STATIC_URL}/frontend/bas-wiresheet-panel.js?v={asset_v}",
        require_admin=False,
        config={"version": VERSION},
    )
    for handler in (ws_sim_status, ws_sim_control, ws_mcp_approvals, ws_mcp_decide, ws_create_from_template, ws_catalog, ws_config_info, ws_t3_make_editable, ws_t3_probe, ws_t3_add_direct, ws_t3_slot_control, ws_t3_reconcile_preview, ws_t3_readback_check, ws_recovery_status, ws_recovery_versions, ws_recovery_validate,
                    ws_recovery_preview, ws_recovery_apply, ws_recovery_result, ws_recovery_export, ws_project_get, ws_project_save, ws_program_versions,
                    ws_t3_send_preview, ws_t3_expose_status, ws_t3_expose_assign, ws_t3_expose_init, ws_t3_expose_set,
                    ws_t3_reconcile_apply, ws_list, ws_get, ws_validate, ws_save_draft, ws_import, ws_commit, ws_restore,
                    ws_deploy_preview, ws_deploy, ws_rollback, ws_target_status, ws_subscribe_live, ws_push_result,
                    ws_t3_devices, ws_t3_points, ws_t3_compile, ws_delete_sheet, ws_t3_program_list, ws_t3_program_read,
                    ws_t3_upload_plan, ws_t3_upload_apply, ws_t3_program_control, ws_t3_program_to_sheet, ws_t3_prog_file,
                    ws_t3_code_check, ws_t3_code_apply, ws_t3_code_restore, ws_t3_program_state, ws_t3_point_write, ws_t3_point_table,
                    ws_t3_discover, ws_sheet_access, ws_live_states, ws_history, ws_point_history,
                    ws_program_watch_status, ws_program_watch_run, ws_program_accept, ws_sheet_run, ws_sheet_run_status, ws_templates, ws_program_export, ws_t3_point_config, ws_t3_point_config_write,
                    ws_t3_schedules, ws_t3_schedule_get, ws_t3_schedule_set, ws_t3_pids, ws_t3_pid_set, ws_t3_settings, ws_t3_port_set, ws_t3_send_check, ws_t3_send_apply, ws_t3_snapshot_take, ws_t3_job, ws_t3_snapshots,
                    ws_t3_snapshot_compare, ws_t3_snapshot_download, ws_t3_snapshot_update, ws_t3_snapshot_restore, ws_t3_alarms, ws_t3_alarm_set,
                    ws_t3_monitors, ws_t3_point_values):
        websocket_api.async_register_command(hass, handler)
    return True


def _asset_hash(p: Path) -> str:
    try:
        return hashlib.sha1(p.read_bytes()).hexdigest()[:10]
    except OSError:
        return VERSION


# ---------------- permissions ----------------

async def _user_may_adjust(hass: HomeAssistant, user_id: str | None, sheet_id: str) -> bool:
    """An adjustment of an exposed HVAC parameter: allowed for Wire Sheet editors of that sheet. A call without a user
    (an automation or script run by Home Assistant itself) is allowed; limits and the active link are still checked."""
    if user_id is None:
        return True
    user = await hass.auth.async_get_user(user_id)
    if mcp_policy.write_refused(hass.data[DOMAIN]["conf"], user_id):
        return False
    if user is None or _role(hass, user) != "editor":
        return False
    allowed = _repo(hass).editors_of(sheet_id)
    return not allowed or user.is_admin or user.id in allowed


def _var_protected(hass: HomeAssistant, instance: int, var: str) -> str | None:
    """Safety and commissioning locks always apply to exposed VARs (the operator's unlock setting does not)."""
    t3conf = hass.data[DOMAIN]["conf"].get("t3000", {})
    devcfg = t3000_policy.device_configs(t3conf).get(int(instance))
    texts = _t3_point_texts(hass, int(instance))
    state, reason = t3000_policy.protection(devcfg, "VAR", int(var[3:]), f"{var} {texts.get(var, '')}")
    return (reason or "locked") if state == "locked" else None


def _role(hass: HomeAssistant, user) -> str:
    conf = hass.data[DOMAIN]["conf"]
    if user is None:
        return "operator"
    if user.id in conf[CONF_EDITORS] or (conf["admins_are_editors"] and user.is_admin):
        return "editor"
    return "operator"


def _require_editor(hass, connection, msg) -> bool:
    refused = mcp_policy.write_refused(hass.data[DOMAIN]["conf"], connection.user.id if connection.user else None)
    if refused:
        connection.send_error(msg["id"], "unauthorized", refused)
        return False
    if _role(hass, connection.user) != "editor":
        connection.send_error(msg["id"], "unauthorized", "Editor permission is required for this action")
        return False
    return True


def _require_person(hass, connection, msg, what: str) -> bool:
    """A decision that belongs to a person in the Home Assistant interface: never an MCP agent, never an access token."""
    user = connection.user
    if user is None or getattr(connection, "bas_mcp", False) or mcp_policy.is_agent(hass.data[DOMAIN]["conf"], user.id):
        connection.send_error(msg["id"], "unauthorized", f"An MCP agent cannot {what}")
        return False
    token = hass.auth.async_get_refresh_token(connection.refresh_token_id) if connection.refresh_token_id else None
    if token is None or token.token_type != "normal":
        connection.send_error(msg["id"], "unauthorized", f"Use the Home Assistant interface: access tokens cannot {what}")
        return False
    return True


def _sheet_allowed(hass, connection, msg, sheet_id) -> bool:
    """Per-sheet permission: a sheet with an editor list can only be changed by those users (and administrators)."""
    if not isinstance(sheet_id, str):
        return True
    allowed = _repo(hass).editors_of(sheet_id)
    u = connection.user
    if allowed and not (u and (u.is_admin or u.id in allowed)):
        connection.send_error(msg["id"], "unauthorized", "This sheet can only be changed by the users listed in its access settings")
        return False
    return True


def _user_label(connection) -> str:
    u = connection.user
    return u.name if u and u.name else (u.id if u else "unknown")


def _known_entities(hass: HomeAssistant) -> dict[str, dict]:
    return {s.entity_id: {"unit": s.attributes.get("unit_of_measurement", "") or ""} for s in hass.states.async_all()}


def _repo(hass) -> SheetRepository:
    return hass.data[DOMAIN]["repo"]


# ---------------- read commands (operator + editor) ----------------

@websocket_api.websocket_command({vol.Required("type"): "bas_wiresheet/config_info"})
@callback
def ws_config_info(hass, connection, msg):
    """Where the configuration comes from and a digest of it (no secrets), to compare a YAML and a UI setup."""
    import hashlib
    conf = hass.data[DOMAIN]["conf"]
    plain = json.loads(json.dumps(conf, default=str))
    if isinstance(plain.get(CONF_NODERED_TEST), dict):
        plain[CONF_NODERED_TEST] = {k: v for k, v in plain[CONF_NODERED_TEST].items() if k not in ("password", "username")}
    t3 = plain.get("t3000", {})
    connection.send_result(msg["id"], {
        "source": "yaml" if hass.data.get(f"{DOMAIN}_yaml") else "ui", "entries": len(hass.config_entries.async_entries(DOMAIN)),
        "digest": hashlib.sha256(json.dumps(plain, sort_keys=True).encode()).hexdigest()[:16],
        "summary": {"devices": sorted(t3.get("devices", {})), "locked_equipment": [i.get("name") for i in t3.get("locked_equipment", [])],
                    "full_access_all_devices": t3.get("full_access_all_devices"), "unlock_protected_points": t3.get("unlock_protected_points"),
                    "program_watch_time": t3.get("program_watch_time"), "editors": len(plain.get("editors", [])),
                    "nodered": bool(plain.get(CONF_NODERED_TEST))}})


@websocket_api.websocket_command({vol.Required("type"): "bas_wiresheet/sim_status", vol.Optional("instance"): vol.Coerce(int)})
@callback
def ws_sim_status(hass, connection, msg):
    """Virtual controllers: simulated sensors, outputs, variables and programs (read only)."""
    sims = hass.data[DOMAIN].get("simulators")
    items = [s.status() for i, s in sorted((sims.sims if sims else {}).items()) if msg.get("instance") in (None, i)]
    connection.send_result(msg["id"], {"simulators": items})


@websocket_api.websocket_command({vol.Required("type"): "bas_wiresheet/sim_control", vol.Required("instance"): vol.Coerce(int),
                                  vol.Required("action"): vol.In(["set_input", "power_cycle", "factory_reset"]),
                                  vol.Optional("input"): vol.All(vol.Coerce(int), vol.Range(min=1, max=64)),
                                  vol.Optional("value"): vol.Coerce(float), vol.Optional("status"): vol.In(list(t3000_sim.SENSOR_STATES)),
                                  vol.Optional("confirm"): str})
@websocket_api.async_response
async def ws_sim_control(hass, connection, msg):
    """Simulated field changes on a virtual controller (admins). Factory reset erases its programs: type RESET."""
    if not connection.user.is_admin:
        connection.send_error(msg["id"], "unauthorized", "Only administrators change a virtual controller")
        return
    try:
        sim = hass.data[DOMAIN]["simulators"].get(msg["instance"])
        if msg["action"] == "set_input":
            if "input" not in msg:
                raise ValueError("input is required")
            result = sim.set_sensor(msg["input"], msg.get("value"), msg.get("status"))
        elif msg["action"] == "power_cycle":
            await sim.power_cycle()
            result = {"ok": True}
        else:
            if msg.get("confirm") != "RESET":
                raise ValueError("Type RESET to erase the virtual controller's programs and points")
            await sim.factory_reset()
            result = {"ok": True}
    except (ValueError, KeyError) as err:
        connection.send_error(msg["id"], "invalid", str(err))
        return
    await _repo(hass).add_audit({"action": f"sim_{msg['action']}", "instance": msg["instance"], "by": connection.user.name,
                           **{k: msg[k] for k in ("input", "value", "status") if k in msg}})
    connection.send_result(msg["id"], result)


@websocket_api.websocket_command({vol.Required("type"): "bas_wiresheet/t3_make_editable", vol.Required("sheet_id"): str,
                                  vol.Optional("work_vars", default=[]): vol.All([vol.All(str, vol.Upper, vol.Match(r"^VAR\d+(-\d+)?$"))], vol.Length(max=20))})
@websocket_api.async_response
async def ws_t3_make_editable(hass, connection, msg):
    """Editable copy of a sheet generated from a controller program (the generated sheet stays as documentation).
    Nothing is sent to a controller; the copy is compiled to show what Send to Controller would do."""
    if not _require_editor(hass, connection, msg):
        return
    repo = _repo(hass)
    try:
        src = repo.get(msg["sheet_id"])["draft"]
    except RepoError as err:
        connection.send_error(msg["id"], "not_found", str(err))
        return
    existing = {s["id"] for s in repo.list()}
    base = f"{msg['sheet_id']}-edit"[:60]
    new_id, n = base, 2
    while new_id in existing:
        new_id, n = f"{base}-{n}", n + 1
    work = msg["work_vars"]
    picked_from_controller = False
    original = program_build.embedded_origin(src)
    if not work:
        # automatic: VARs that no program on the controller uses (all 16 programs read now, read only)
        instance = (src.get("t3000") or {}).get("device_instance")
        try:
            cfg = _t3_require(hass, instance)
            progs = await _t3_run(hass, instance, cfg, program_watch._read_all(instance))
            listings = await hass.async_add_executor_job(
                _known_listings, hass.data[DOMAIN]["watch"], instance, progs)
        except (*T3_ERRORS, IndexError, struct.error) as err:
            connection.send_error(msg["id"], "t3000", f"Could not read the controller programs to pick free work variables ({err}). Enter them instead.")
            return
        work, picked_from_controller = t3000_import.free_vars(listings, src), True
        if original is None:  # a sheet generated before 0.19 does not hold its program: take it when the slot still has it
            logic = (src.get("t3000") or {}).get("logic")
            original = next((code for i, (_status, code) in enumerate(progs, start=1) if i == src["t3000"].get("program_slot")
                             and logic and t3000_import.logic_digest(code) == logic), None)
    sheet, blockers = t3000_import.make_editable(src, new_id=new_id, name=project.copy_name(str(src.get("name") or src["id"]), repo.names()), work_vars=work)
    if sheet is None:
        connection.send_result(msg["id"], {"created": False, "blockers": blockers})
        return
    if original and not (sheet["t3000"].get("origin") or {}).get("code_hex"):
        listing = await hass.async_add_executor_job(t3000_toolchain.decompile, original)
        sheet["t3000"]["origin"] = t3000_import.origin_of(original, listing)
    if picked_from_controller:  # keep only the work variables the compiled program really uses
        guard0 = _t3_guard(hass, sheet["t3000"]["device_instance"])
        trial = await hass.async_add_executor_job(program_build.compile_sheet, sheet, guard0, [])
        sheet["t3000"]["work_vars"] = list(trial.get("work_vars") or [])
    try:
        await repo.save_draft(sheet, _user_label(connection), create_only=True)
    except RepoError as err:
        connection.send_error(msg["id"], "invalid", str(err))
        return
    issues = validate_sheet(sheet, known_entities=_known_entities(hass))
    compiled = {}
    if not has_errors(issues):
        devices = hass.data[DOMAIN]["conf"].get("t3000", {}).get("devices", {})
        guard = _t3_guard(hass, sheet["t3000"]["device_instance"])
        await _t3_fill_panel(hass, sheet)
        mark = project.content_hash(sheet)
        compiled = await hass.async_add_executor_job(_t3_compile, sheet, devices, guard, None, _t3_origins(hass, sheet))
        _note_compiled(hass, sheet, mark, compiled)
    await repo.add_audit({"by": _user_label(connection), "action": "make_editable", "target": new_id, "ok": True,
                          "detail": f"Editable copy of {msg['sheet_id']}"})
    connection.send_result(msg["id"], {"created": True, "sheet_id": new_id, "issues": issues + list(compiled.get("issues") or []),
                                       "bytes": compiled.get("length"), "size": compiled.get("size"),
                                       "equivalence": compiled.get("equivalence"), "method": compiled.get("method"), "writes": compiled.get("writes"), "work_vars": sheet["t3000"]["work_vars"],
                                       "work_auto": picked_from_controller})


@websocket_api.websocket_command({vol.Required("type"): "bas_wiresheet/t3_probe", vol.Required("address"): vol.Match(r"^\d{1,3}(\.\d{1,3}){3}(:\d+)?$")})
@websocket_api.async_response
async def ws_t3_probe(hass, connection, msg):
    """Read only: which TEMCO controller answers T3000 requests at this IP address (no router, no BACnet/IP entry needed)."""
    if not _require_editor(hass, connection, msg):
        return
    host, _, port = msg["address"].partition(":")

    def probe():
        with t3000_bacnet.Client(host, int(port or 47808), timeout=4.0, retries=4, gap=0.45) as c:
            inst = c.identify()
            try:
                name = t3000_settings.decode(t3000_settings.read_raw(c)).get("panel_name") or ""
            except (t3000_bacnet.BacnetError, IndexError, struct.error):
                name = ""
            return inst, name

    try:
        inst, name = await hass.async_add_executor_job(probe)
    except (t3000_bacnet.BacnetError, OSError) as err:
        connection.send_error(msg["id"], "t3000", f"No TEMCO controller answered at {msg['address']}: {err}")
        return
    known = inst in (hass.data[DOMAIN]["conf"].get("t3000", {}).get("devices") or {})
    in_ha = any(d["instance"] == inst and not d.get("direct") for d in t3000.list_devices(hass, hass.data[DOMAIN]["conf"].get("t3000", {})))
    connection.send_result(msg["id"], {"instance": inst, "panel_name": name, "configured": known, "in_bacnet_integration": in_ha,
                                       "ui_config": not hass.data.get(f"{DOMAIN}_yaml")})


@websocket_api.websocket_command({vol.Required("type"): "bas_wiresheet/t3_add_direct", vol.Required("address"): vol.Match(r"^\d{1,3}(\.\d{1,3}){3}(:\d+)?$"),
                                  vol.Required("instance"): int, vol.Optional("model", default=""): vol.In(["", *t3000.MODEL_PROFILES]),
                                  vol.Optional("name", default=""): str})
@websocket_api.require_admin
@websocket_api.async_response
async def ws_t3_add_direct(hass, connection, msg):
    """Add a controller reached by IP address to the UI configuration (identity checked first)."""
    if not _require_editor(hass, connection, msg):
        return
    if hass.data.get(f"{DOMAIN}_yaml"):
        connection.send_error(msg["id"], "not_allowed", "The configuration is in YAML: add the controller under t3000: devices with its address")
        return
    entries = hass.config_entries.async_entries(DOMAIN)
    if not entries:
        connection.send_error(msg["id"], "not_found", "BAS Wire Sheet has no UI configuration entry")
        return
    host, _, port = msg["address"].partition(":")

    def check():
        with t3000_bacnet.Client(host, int(port or 47808), timeout=4.0, retries=4, gap=0.45) as c:
            return c.identify()

    try:
        got = await hass.async_add_executor_job(check)
    except (t3000_bacnet.BacnetError, OSError) as err:
        connection.send_error(msg["id"], "t3000", f"No reply from {msg['address']}: {err}")
        return
    if got != msg["instance"]:
        connection.send_error(msg["id"], "t3000", f"The controller at {msg['address']} is device {got}, not {msg['instance']}")
        return
    entry = entries[0]
    opts = dict(entry.options)
    devices = {k: dict(v) for k, v in (opts.get("devices") or {}).items()}
    dev = devices.get(str(got), {"access": "restricted", "allow_program_read": True, "allow_point_writes": False, "program_write_slots": "",
                                 "sandbox": "", "locked": ""})
    dev.update({"address": msg["address"]})
    if msg["model"]:
        dev["model"] = msg["model"]
    if msg["name"].strip():
        dev["name"] = msg["name"].strip()
    devices[str(got)] = dev
    hass.config_entries.async_update_entry(entry, options={**opts, "devices": devices})
    await _repo(hass).add_audit({"by": _user_label(connection), "action": "controller_added", "target": f"t3000:{got}", "ok": True,
                                 "detail": f"Controller {got} added by address {msg['address']}"})
    connection.send_result(msg["id"], {"added": True, "instance": got})


@websocket_api.websocket_command({vol.Required("type"): "bas_wiresheet/catalog"})
@websocket_api.async_response
async def ws_catalog(hass, connection, msg):
    catalog = await hass.async_add_executor_job(load_catalog)
    targets = [{"id": k, "name": c.name} for k, c in hass.data[DOMAIN]["nodered"].items()]
    connection.send_result(msg["id"], {
        "catalog": catalog, "role": _role(hass, connection.user), "version": VERSION, "unrestricted": _unrestricted(hass),
        "mcp": {"enabled": mcp_policy.settings(hass.data[DOMAIN]["conf"])["enabled"]},
        "access_policy": {k: bool(hass.data[DOMAIN]["conf"].get("t3000", {}).get(k))
                          for k in ("unrestricted", "full_access_all_devices", "unlock_protected_points")},
        "simulators": sorted((hass.data[DOMAIN].get("simulators").sims if hass.data[DOMAIN].get("simulators") else {})),
        "is_admin": bool(connection.user and connection.user.is_admin),
        "runtime_url": f"{STATIC_URL}/runtime/runtime.js", "targets": targets,
        "production": {"available": False, "reason": "Production publish is locked pending explicit approval"},
    })


@websocket_api.websocket_command({vol.Required("type"): "bas_wiresheet/list"})
@callback
def ws_list(hass, connection, msg):
    connection.send_result(msg["id"], {"sheets": _repo(hass).list()})


@websocket_api.websocket_command({vol.Required("type"): "bas_wiresheet/get", vol.Required("sheet_id"): str, vol.Optional("revision"): int})
@callback
def ws_get(hass, connection, msg):
    repo = _repo(hass)
    try:
        d = repo.describe(msg["sheet_id"])
        if "revision" in msg:
            d["revision_sheet"] = repo.get_revision(msg["sheet_id"], msg["revision"])["sheet"]
    except RepoError as err:
        connection.send_error(msg["id"], "not_found", str(err))
        return
    allowed = d["access"]["editors"]
    u = connection.user
    d["can_edit"] = _role(hass, u) == "editor" and (not allowed or bool(u and (u.is_admin or u.id in allowed)))
    connection.send_result(msg["id"], d)


@websocket_api.websocket_command({vol.Required("type"): "bas_wiresheet/validate", vol.Required("sheet"): dict})
@callback
def ws_validate(hass, connection, msg):
    issues = validate_sheet(msg["sheet"], known_entities=_known_entities(hass))
    connection.send_result(msg["id"], {"valid": not has_errors(issues), "issues": issues})


# ---------------- T3000 Variable Explorer (read-only) ----------------

@websocket_api.websocket_command({vol.Required("type"): "bas_wiresheet/t3_devices"})
@callback
def ws_t3_devices(hass, connection, msg):
    conf = hass.data[DOMAIN]["conf"].get("t3000", {})
    devices = t3000.list_devices(hass, conf)
    links = hass.data[DOMAIN].get("t3_links", {})
    for d in devices:
        d["programs"] = _t3_caps(_t3_effective(hass, d["instance"]))
        if d["instance"] in links:
            d["link"] = links[d["instance"]].as_dict()  # learned pace, reply timeout and losses since start
    connection.send_result(msg["id"], {"devices": devices, "models": {k: v["source"] for k, v in t3000.MODEL_PROFILES.items()},
                                       "read_only": True})


@websocket_api.websocket_command({vol.Required("type"): "bas_wiresheet/t3_points", vol.Required("device_id"): str})
@callback
def ws_t3_points(hass, connection, msg):
    conf = hass.data[DOMAIN]["conf"].get("t3000", {})
    try:
        res = t3000.list_points(hass, conf, msg["device_id"])
    except ValueError as err:
        connection.send_error(msg["id"], "not_found", str(err))
        return
    cfg = _t3_effective(hass, res["device"]["instance"]) or {}
    full = cfg.get("access") == "full"
    res["device"]["access"] = "full" if full else "restricted"
    for r in res["points"]:
        domain = r["entity_id"].split(".")[0]
        r["writable"] = bool(cfg.get("allow_point_writes")) and r["protection"] != "locked" and domain in ("number", "switch") and (
            full or (r["protection"] == "sandbox" and r["port"] == "virtual"))
    connection.send_result(msg["id"], res)


SIGNAL_LIVE = "bas_wiresheet_live_{}"
MAX_RESULT_BYTES = 256_000


def _t3_model(hass, instance) -> str | None:
    """The controller model: configured, else as the BACnet/IP integration reports it."""
    cfg = (hass.data[DOMAIN]["conf"].get("t3000", {}).get("devices") or {}).get(instance) or {}
    if cfg.get("model"):
        return cfg["model"]
    for d in t3000.list_devices(hass, hass.data[DOMAIN]["conf"].get("t3000", {})):
        if d["instance"] == instance:
            return d.get("model")
    return None


def _mapping_issues(hass, sheet: dict) -> list[dict]:
    """Checks that need the controller model and the other sheets of the same controller."""
    t3 = sheet.get("t3000")
    if not isinstance(t3, dict):
        return []
    repo = _repo(hass)
    others = []
    for s in repo.all_sheets():
        if isinstance(s.get("draft"), dict) and s["draft"].get("mode") == "t3000":
            others.append({"id": s["id"], "name": s["draft"].get("name", s["id"]), "sheet": s["draft"], "slot_loaded": False})
    for a in slots.associations(repo.all_sheets()):
        if a.get("rev") is None:
            continue
        try:
            rev = repo.get_revision(a["sheet_id"], a["rev"])["sheet"]
        except RepoError:
            continue
        others.append({"id": a["sheet_id"], "name": a["name"], "sheet": rev, "slot_loaded": True})
    try:
        return mapping.mapping_issues(sheet, others, _t3_model(hass, t3.get("device_instance")))
    except (KeyError, TypeError, ValueError):
        return []  # a malformed sheet is reported by its own validation


def _t3_origins(hass, sheet: dict) -> list[bytes]:
    """Stored copies of the program in the sheet's slot (newest first), for editable copies made before the original was
    kept inside the sheet. No controller is read."""
    t3 = sheet.get("t3000") or {}
    watch = hass.data[DOMAIN].get("watch")
    if not t3.get("work_locals") or t3.get("origin") or watch is None:
        return []
    slot = (watch.data.get("devices", {}).get(str(t3.get("device_instance"))) or {}).get(str(t3.get("program_slot"))) or {}
    return [bytes.fromhex(v["code_hex"]) for v in reversed(slot.get("versions") or []) if v.get("code_hex")]


def _t3_compile(sheet: dict, devices: dict, guard=None, extra: list[dict] | None = None, origins: list[bytes] | None = None) -> dict:
    """origins: earlier copies of the original program, used when the sheet does not carry it."""
    guard = guard or make_guard(devices, sheet["t3000"]["device_instance"])
    out = program_build.compile_sheet(sheet, guard, origins or [], blocked=any(i["severity"] == "error" for i in extra or []))
    if extra:
        out["issues"] = [*out["issues"], *extra]
    return out


def _note_compiled(hass, sheet: dict, content: str, out: dict) -> None:
    """Remembered until the next restart, for the state shown beside a sheet. It never replaces a compilation."""
    rec, notes = project.compiled_record(content, out), hass.data[DOMAIN].setdefault("compiled", {})
    if rec:
        notes[str(sheet.get("id"))] = rec
        while len(notes) > 300:
            notes.pop(next(iter(notes)))


@websocket_api.websocket_command({vol.Required("type"): "bas_wiresheet/t3_compile", vol.Required("sheet"): dict})
@websocket_api.async_response
async def ws_t3_compile(hass, connection, msg):
    """Compile only. Nothing is sent to a controller from Home Assistant."""
    sheet = msg["sheet"]
    issues = validate_sheet(sheet, known_entities=_known_entities(hass))
    if sheet.get("mode") != "t3000":
        issues = [*issues, {"severity": "error", "code": "mode", "message": "This is not a T3000 program sheet"}]
    if has_errors(issues):
        connection.send_result(msg["id"], {"issues": issues})
        return
    devices = hass.data[DOMAIN]["conf"].get("t3000", {}).get("devices", {})
    guard = _t3_guard(hass, sheet["t3000"]["device_instance"]) if isinstance(sheet.get("t3000"), dict) else None
    mark = project.content_hash(sheet)
    panel_issue = await _t3_fill_panel(hass, sheet)
    result = await hass.async_add_executor_job(_t3_compile, sheet, devices, guard, _mapping_issues(hass, sheet), _t3_origins(hass, sheet))
    _note_compiled(hass, sheet, mark, result)
    if panel_issue:
        result["issues"] = [*result.get("issues", []), panel_issue]
    connection.send_result(msg["id"], result)


def _uses_modbus(sheet: dict) -> bool:
    return any(b.get("type") in ("modbus_read", "modbus_write") for b in sheet.get("blocks", []))


async def _t3_settings(hass, instance: int, refresh: bool = False) -> dict:
    """Controller settings (panel number, ports), cached for 10 minutes."""
    cache = hass.data[DOMAIN].setdefault("t3_settings", {})
    hit = cache.get(instance)
    if hit and not refresh and time.monotonic() - hit[0] < 600:
        return hit[1]
    cfg = _t3_require(hass, instance)
    data = await _t3_run(hass, instance, cfg, lambda c: t3000_settings.read_settings(c, instance))
    cache[instance] = (time.monotonic(), data)
    return data


async def _t3_fill_panel(hass, sheet: dict) -> dict | None:
    """Modbus points name the controller's own panel number: take it from the controller when the sheet has none."""
    t3 = sheet.get("t3000")
    if not isinstance(t3, dict) or t3.get("panel") or not _uses_modbus(sheet):
        return None
    try:
        t3["panel"] = (await _t3_settings(hass, int(t3["device_instance"])))["panel"]
    except (*T3_ERRORS, KeyError, ValueError, TypeError) as err:
        return {"severity": "warning", "code": "t3_panel", "message": f"Could not read the controller's panel number: {err}"}
    return None


# ---------------- T3000 controller programs ----------------
# Off by default. A device needs allow_program_read; each writable slot must be in program_write_slots.

class T3AccessError(Exception):
    """The operation is not enabled for this device or slot."""


def _t3_caps(cfg: dict | None) -> dict:
    cfg = cfg or {}
    return {"read": bool(cfg.get("allow_program_read")), "write_slots": sorted(cfg.get("program_write_slots", [])),
            "point_writes": bool(cfg.get("allow_point_writes")), "full": cfg.get("access") == "full"}


def _unrestricted(hass) -> bool:
    return bool(hass.data[DOMAIN]["conf"].get("t3000", {}).get("unrestricted"))


def _confirmed(hass, given: str | None, expected: str) -> bool:
    """Typed confirmation of a destructive action, checked here on the server under every access setting."""
    return (given or "").strip().upper() == expected.upper()


def _t3_effective(hass, instance: int) -> dict | None:
    """Device access after applying full access (per device, or to every controller with full_access_all_devices)."""
    t3 = hass.data[DOMAIN]["conf"].get("t3000", {})
    cfg = t3.get("devices", {}).get(instance)
    all_full = bool(t3.get("full_access_all_devices") or t3.get("unrestricted")) and _is_temco(hass, instance)
    if cfg is None and not all_full:
        return None
    cfg = dict(cfg or {})
    if all_full or cfg.get("access") == "full":
        cfg.update({"access": "full", "allow_program_read": True, "program_write_slots": list(range(1, 17)),
                    "allow_editing_physical_outputs": True, "allow_point_writes": True})
    return cfg


def _is_temco(hass, instance: int) -> bool:
    """T3000 access only applies to TEMCO controllers (not UPS units or other BACnet devices)."""
    dev = (hass.data[DOMAIN]["conf"].get("t3000", {}).get("devices") or {}).get(instance)
    if dev and dev.get("address"):
        return True  # configured by address: the operator says it is a TEMCO controller (checked by identity on every request)
    for d in t3000.list_devices(hass, {}, include_all=True):
        if d["instance"] == instance:
            return t3000.is_temco(d.get("manufacturer"), d.get("reported_model"))
    return False


def _watch_devices(hass) -> list[int]:
    """Controllers Program Watch reads. One whose BACnet entry is disabled is left out (its stored copies show "not_watched"),
    unless an address is configured for it here."""
    out = []
    for d in t3000.list_devices(hass, hass.data[DOMAIN]["conf"].get("t3000", {})):
        cfg = _t3_effective(hass, d["instance"]) or {}
        if cfg.get("allow_program_read") and (cfg.get("address") or not (d.get("entry") or {}).get("disabled")):
            out.append(d["instance"])
    return sorted(set(out))


async def _watch_run(hass, reason: str) -> dict:
    async def read_fn(inst, fn):
        cfg = _t3_require(hass, inst)
        return await _t3_run(hass, inst, cfg, fn)
    watch, repo = hass.data[DOMAIN]["watch"], _repo(hass)
    result = await watch.run(_watch_devices(hass), read_fn, repo.add_audit, reason)
    # what the check read (or could not read) is also the latest knowledge about the slots sheets are recorded on
    claimed = set(slots.by_target(repo.all_sheets()))
    for inst, outcome in (result.get("devices") or {}).items():
        for slot in range(1, 17):
            tgt = slots.target(int(inst), slot)
            if tgt not in claimed:
                continue
            seen = (watch.data["devices"].get(inst) or {}).get(str(slot))
            if outcome != "ok":
                await repo.note_slot_state(tgt, {"unknown": True, "error": outcome})
            elif seen:
                bad = bool(seen.get("inconsistent"))
                await _observe(hass, int(inst), slot, {"on": seen["on"], "logic": None if bad else seen["logic"] or None, "used": 0 if bad else seen["used"],
                                                       "inconsistent": bad, "metadata": seen.get("metadata"), "source": "program_watch"})
    return result


async def _panel_changed(hass, instance: int, slot: int, logic: str | None = None) -> None:
    await hass.data[DOMAIN]["watch"].note_panel_change(instance, slot, logic)


@websocket_api.websocket_command({vol.Required("type"): "bas_wiresheet/sheet_run", vol.Required("sheet_id"): str,
                                  vol.Required("enabled"): bool, vol.Optional("revision"): int})
@websocket_api.async_response
async def ws_sheet_run(hass, connection, msg):
    """Run a monitoring sheet revision continuously inside Home Assistant, or stop it. Monitoring only."""
    if not _require_editor(hass, connection, msg) or not _sheet_allowed(hass, connection, msg, msg["sheet_id"]):
        return
    repo, runner = _repo(hass), hass.data[DOMAIN]["runner"]
    try:
        s = repo.get(msg["sheet_id"])
        if not msg["enabled"]:
            await runner.stop(msg["sheet_id"])
            await repo.set_ha_runtime(msg["sheet_id"], None)
            await repo.add_audit({"by": _user_label(connection), "action": "sheet_run_stop", "target": None, "sheet": msg["sheet_id"], "ok": True,
                                  "detail": "Stopped running in Home Assistant"})
            connection.send_result(msg["id"], {"running": False})
            return
        if not s["revisions"]:
            raise RepoError("Save a revision first")
        rev = msg.get("revision") or s["revisions"][-1]["rev"]
        sheet = repo.get_revision(msg["sheet_id"], rev)["sheet"]
    except RepoError as err:
        connection.send_error(msg["id"], "not_found", str(err))
        return
    if sheet.get("mode") != "monitoring":
        connection.send_error(msg["id"], "invalid", "Only monitoring sheets run in Home Assistant; T3000 programs run on the controller")
        return
    if has_errors(validate_sheet(sheet, known_entities=_known_entities(hass))):
        connection.send_error(msg["id"], "invalid", f"Revision r{rev} has validation errors")
        return
    try:
        restored = await runner.start(msg["sheet_id"], sheet, rev, _user_label(connection), repo.revision_saved_ms(msg["sheet_id"], rev))
    except ValueError as err:
        connection.send_error(msg["id"], "invalid", str(err))
        return
    await repo.set_ha_runtime(msg["sheet_id"], {"enabled": True, "rev": rev, "since": datetime.now(UTC).isoformat(), "by": _user_label(connection)})
    await repo.add_audit({"by": _user_label(connection), "action": "sheet_run_start", "target": None, "sheet": msg["sheet_id"], "ok": True,
                          "detail": f"Running r{rev} in Home Assistant" + (f" ({restored} timer state(s) restored)" if restored else "")})
    connection.send_result(msg["id"], {"running": True, "revision": rev, "restored": restored,
                                       "entity_id": f"sensor.bas_wiresheet_{msg['sheet_id'].replace('-', '_')}"})


@websocket_api.websocket_command({vol.Required("type"): "bas_wiresheet/sheet_run_status"})
@callback
def ws_sheet_run_status(hass, connection, msg):
    connection.send_result(msg["id"], {"sheets": hass.data[DOMAIN]["runner"].status()})


# ---------------- project: organization and cross-references (nothing here reaches a controller) ----------------
@websocket_api.websocket_command({vol.Required("type"): "bas_wiresheet/project_get"})
@websocket_api.async_response
async def ws_project_get(hass, connection, msg):
    """Organization of the project, and an index of every program and sheet made from stored copies. Reads no controller."""
    data = hass.data[DOMAIN]
    conf = data["conf"].get("t3000", {})
    devices = []
    for d in t3000.list_devices(hass, conf):
        cfg = _t3_effective(hass, d["instance"]) or {}
        devices.append({**{k: d.get(k) for k in ("instance", "name", "model", "device_id", "simulated")}, "caps": _t3_caps(cfg) if cfg.get("allow_program_read") else {"read": False},
                        "disabled": bool((d.get("entry") or {}).get("disabled")), "online": project.online(hass, d)})
    watch, repo = data["watch"], _repo(hass)
    states = repo.slot_states()
    programs = await hass.async_add_executor_job(project.index_programs, watch.data, states, watch.verification)
    readable = _recovery_devices(hass)

    def recoveries():
        for row in programs:
            if row["instance"] in readable:
                r = _recovery_row(hass, row["instance"], row["slot"], readable[row["instance"]])
                row["recovery"] = {k: r[k] for k in ("state", "state_label", "indicator", "available", "recovery")}

    await hass.async_add_executor_job(recoveries)
    drafts = [(x["id"], copy.deepcopy(x["draft"])) for x in repo.all_sheets()]
    sheets = await hass.async_add_executor_job(project.index_sheets, drafts)
    notes = data.get("compiled", {})
    known = await hass.async_add_executor_job(lambda: {sid: project.content_hash(d) for sid, d in drafts if sid in notes})
    for row in sheets:
        rec = notes.get(row["id"])
        row["compiled"] = rec if rec and rec["content"] == known.get(row["id"]) else None
    status = watch.status(_watch_devices(hass), states)
    # what the alarm watch read last; None = not read, so the tree never says "no alarms" without a reading
    alarms = {str(i): {"at": v["at"], "error": v["error"], "active": None if v["alarms"] is None else sum(1 for a in v["alarms"] if a["active"])}
              for i, v in data["alarm_watch"].latest.items()}
    connection.send_result(msg["id"], {"alarms": alarms, "organization": data["project"].data, "controllers": devices, "programs": programs, "sheets": sheets,
                                       "read_state": status["device_state"], "site": hass.config.location_name})


@websocket_api.websocket_command({vol.Required("type"): "bas_wiresheet/program_versions", vol.Required("instance"): int,
                                  vol.Required("slot"): vol.All(int, vol.Range(min=1, max=16))})
@websocket_api.async_response
async def ws_program_versions(hass, connection, msg):
    """Stored copies of a program, newest first, with their listings. Reads no controller."""
    rows = await hass.async_add_executor_job(hass.data[DOMAIN]["watch"].versions, msg["instance"], msg["slot"])
    connection.send_result(msg["id"], {"instance": msg["instance"], "slot": msg["slot"], "versions": rows})


@websocket_api.websocket_command({vol.Required("type"): "bas_wiresheet/project_save", vol.Required("organization"): dict,
                                  vol.Required("expected_version"): vol.All(int, vol.Range(min=0))})
@websocket_api.async_response
async def ws_project_save(hass, connection, msg):
    """Folders, equipment and names of the navigation tree. Never touches a sheet, a program or a controller."""
    if not _require_editor(hass, connection, msg):
        return
    try:
        saved = await hass.data[DOMAIN]["project"].save(msg["organization"], msg["expected_version"], _user_label(connection))
    except project.ProjectConflict as err:
        connection.send_error(msg["id"], "project_conflict", str(err))
        return
    except ValueError as err:
        connection.send_error(msg["id"], "invalid", str(err))
        return
    connection.send_result(msg["id"], {"organization": saved})


def _load_templates() -> list[dict]:
    out = []
    for f in sorted((Path(__file__).parent / "templates").glob("*.json")):
        try:
            out.append(json.loads(f.read_text()))
        except (OSError, ValueError) as err:
            _LOGGER.warning("BAS Wire Sheet: template %s not loaded: %s", f.name, err)
    return out


@websocket_api.websocket_command({vol.Required("type"): "bas_wiresheet/templates"})
@callback
def ws_templates(hass, connection, msg):
    connection.send_result(msg["id"], {"templates": hass.data[DOMAIN]["templates"]})


@websocket_api.websocket_command({vol.Required("type"): "bas_wiresheet/mcp_approvals"})
@websocket_api.async_response
async def ws_mcp_approvals(hass, connection, msg):
    """MCP operations waiting for an operator, and the latest decided ones."""
    if not _require_editor(hass, connection, msg):
        return
    from .mcp_tools import server
    store = server.store(hass.data[DOMAIN])
    ops = [store.get(i) for i in list(store.items)]
    for op in ops:
        await server._settle_job(hass, hass.data[DOMAIN], op)
    connection.send_result(msg["id"], {"operations": [o.public() for n, o in enumerate(reversed(ops)) if n < 50 or o.status in ("pending_approval", "approved", "applying")], "pending": len(store.pending())})


@websocket_api.websocket_command({vol.Required("type"): "bas_wiresheet/mcp_decide", vol.Required("operation_id"): str, vol.Required("approve"): bool,
                                  vol.Required("fingerprint"): str})
@websocket_api.async_response
async def ws_mcp_decide(hass, connection, msg):
    """Approve or reject one exact MCP operation. Only a person in an interactive Home Assistant session: never an MCP
    agent, never a long-lived access token. fingerprint: of the preview the person is looking at."""
    if not _require_editor(hass, connection, msg):
        return
    user = connection.user
    if not _require_person(hass, connection, msg, "approve operations"):
        return
    from .mcp_tools import server
    store = server.store(hass.data[DOMAIN])
    op = store.get(msg["operation_id"])
    if op is None:
        connection.send_error(msg["id"], "not_found", "Unknown operation")
        return
    if op.public()["fingerprint"] != msg["fingerprint"]:
        connection.send_error(msg["id"], "conflict", "This is not the change shown to you; reload the list")
        return
    if isinstance(op.args.get("sheet_id"), str) and not _sheet_allowed(hass, connection, msg, op.args["sheet_id"]):
        return
    try:
        op = store.decide(op.id, msg["approve"], user)
    except ValueError as err:
        connection.send_error(msg["id"], "invalid", str(err))
        return
    persistent_notification.async_dismiss(hass, f"bws_mcp_{op.id}")
    await _repo(hass).add_audit({"by": _user_label(connection), "action": f"mcp_{'approve' if msg['approve'] else 'reject'}", "target": op.target,
                                 "ok": True, "detail": f"{'Approved' if msg['approve'] else 'Rejected'} {op.tool} requested by {op.user_name} ({op.id})"})
    connection.send_result(msg["id"], op.public())


@websocket_api.websocket_command({vol.Required("type"): "bas_wiresheet/create_from_template", vol.Required("template_id"): str,
                                  vol.Required("sheet_id"): str, vol.Required("name"): str, vol.Required("values"): {str: vol.Coerce(str)},
                                  vol.Optional("dry_run", default=False): bool})
@websocket_api.async_response
async def ws_create_from_template(hass, connection, msg):
    """Check the whole set a T3000 template creates (inputs, ids, destinations, permissions) and save it in one
    operation: all of its sheets or none. dry_run only checks."""
    if not _require_editor(hass, connection, msg):
        return
    tpl = next((t for t in hass.data[DOMAIN]["templates"] if t["template"]["id"] == msg["template_id"] and t.get("sheets")), None)
    if not tpl:
        connection.send_error(msg["id"], "not_found", "Unknown T3000 template")
        return
    values = msg["values"]
    instance = str(values.get("instance", "")).strip()
    model = _t3_model(hass, int(instance)) if instance.isdigit() else None
    issues, pending = mapping.template_issues(tpl, values, model)
    if msg["dry_run"]:
        connection.send_result(msg["id"], {"issues": issues, "pending": pending})
        return
    try:
        sheets, pending = mapping.instantiate(tpl, msg["sheet_id"], msg["name"], values, model)
    except ValueError as err:
        connection.send_error(msg["id"], "invalid", str(err))
        return
    for sheet in sheets:
        if not _sheet_allowed(hass, connection, msg, sheet["id"]):
            return
        errors = [i["message"] for i in validate_sheet(sheet, known_entities=_known_entities(hass)) if i["severity"] == "error"]
        if errors:
            connection.send_error(msg["id"], "invalid", f"{sheet['name']}: {errors[0]}")
            return
    try:
        await _repo(hass).create_many(sheets, _user_label(connection))
    except RepoError as err:
        connection.send_error(msg["id"], "invalid", str(err))
        return
    except Exception as err:  # noqa: BLE001
        _LOGGER.exception("BAS Wire Sheet: template sheets could not be saved")
        connection.send_error(msg["id"], "save_failed", f"Nothing was created: {err}")
        return
    connection.send_result(msg["id"], {"created": [s["id"] for s in sheets], "pending": pending})


def _program_export_zip(instance: int, name: str, programs: list[dict], source: str) -> tuple[bytes, dict]:
    """Zip of T3000 program text files (T3000 program editor > Load File) plus exact byte code. Runs in the executor."""
    import io
    import zipfile
    mem, meta = io.BytesIO(), {"controller": instance, "name": name, "source": source, "exported_at": datetime.now(UTC).isoformat(), "programs": []}
    with zipfile.ZipFile(mem, "w", zipfile.ZIP_DEFLATED) as z:
        for p in programs:
            code = p["code"]
            if not code:
                meta["programs"].append({"program": p["slot"], **({"code_missing_in_controller": True, "no_stored_copy": True} if p.get("code_missing") else {"empty": True})})
                continue
            image = code.ljust(t3000_bacnet.CODE_SIZE, b"\0")
            listing = t3000_toolchain.decompile(image)
            safe = _listing_is_safe(image, listing)
            z.writestr(f"PRG{p['slot']:02d}.txt", listing.replace("\r\n", "\n").replace("\n", "\r\n").encode("latin-1", "replace"))
            meta["programs"].append({"program": p["slot"], "description": p.get("description", ""), "label": p.get("label", ""), "on": p.get("on"),
                                     **({"code_missing_in_controller": True, "copy_at": p.get("copy_at")} if p.get("code_missing") else {}),
                                     "bytes": len(code), "sha256": hashlib.sha256(code).hexdigest(), "logic": t3000_import.logic_digest(image),
                                     "listing_compiles_to_same_logic": safe, "code_hex": code.hex()})
        unsafe = [x["program"] for x in meta["programs"] if x.get("listing_compiles_to_same_logic") is False]
        z.writestr("programs.json", json.dumps(meta, indent=1))
        missing = [x["program"] for x in meta["programs"] if x.get("code_missing_in_controller")]
        z.writestr("README.txt", (
            f"T3000 programs of controller {instance} ({name}), {source}, exported {meta['exported_at']} by BAS Wire Sheet.\r\n\r\n"
            "PRGnn.txt: program text for the T3000 program editor (open the program in T3000, Load File, then Send).\r\n"
            "Loading a text file changes only that program; it never touches inputs, outputs, variables, schedules or users.\r\n"
            "programs.json: description, label, ON/OFF, size, SHA-256 and the exact byte code of each program.\r\n\r\n"
            + (f"NOTE: the controller returned no code for programs {', '.join(map(str, missing))}; {'their last good copy is included' if source != 'read from the controller' else 'they are not in this file: export the stored copies instead'}.\r\n\r\n" if missing else "")
            + (f"WARNING: programs {', '.join(map(str, unsafe))}: T3000's listing does not compile back to the same logic "
               "(it drops brackets around AND/OR groups or divisors). Do not load those .txt files into a controller; "
               "use BAS Wire Sheet's Restore or the byte code in programs.json instead.\r\n" if unsafe else
               "Every listing compiles back to the same logic as the controller code.\r\n")
            + "\r\nThis is not a .prog file: a complete .prog (all tables, including user logins) is made by T3000 itself (File > Save).\r\n").encode())
    return mem.getvalue(), meta


@websocket_api.websocket_command({vol.Required("type"): "bas_wiresheet/program_export", vol.Required("instance"): int,
                                  vol.Optional("source", default="stored"): vol.In(["stored", "controller"])})
@websocket_api.async_response
async def ws_program_export(hass, connection, msg):
    """Download a controller's programs as T3000 program text files. 'controller' reads them now (read only)."""
    import base64
    from .program_watch import _read_all
    instance = msg["instance"]
    names = {d["instance"]: d["name"] for d in t3000.list_devices(hass, {})}
    try:
        cfg = _t3_require(hass, instance)
        if msg["source"] == "controller":
            raw = await _t3_run(hass, instance, cfg, _read_all(instance))
            programs = [{"slot": i + 1, "on": st["on"], "description": st["description"], "label": st["label"],
                         "code": code[:t3000_bacnet.code_used_length(code)],
                         "code_missing": readback.classify(st["bytes"], code) == readback.INCONSISTENT} for i, (st, code) in enumerate(raw)]
            source = "read from the controller"
        else:
            programs = hass.data[DOMAIN]["watch"].latest(instance)
            if not programs:
                raise T3AccessError("No stored copy yet: use Check Programs Now, or export from the controller")
            source = f"Program Watch copy of {datetime.fromtimestamp(programs[0]['read_at'] / 1000, UTC).isoformat()}"
        data, meta = await hass.async_add_executor_job(_program_export_zip, instance, names.get(instance, str(instance)), programs, source)
    except (*T3_ERRORS, IndexError, struct.error, t3000_import.Unsupported) as err:
        connection.send_error(msg["id"], "t3000", str(err))
        return
    stamp = datetime.now(UTC).strftime("%Y%m%d-%H%M")
    connection.send_result(msg["id"], {"filename": f"{instance}-programs-{stamp}.zip", "zip_b64": base64.b64encode(data).decode(),
                                       "programs": [{k: v for k, v in x.items() if k != "code_hex"} for x in meta["programs"]]})


@websocket_api.websocket_command({vol.Required("type"): "bas_wiresheet/t3_point_config", vol.Required("instance"): int,
                                  vol.Required("category"): vol.In(["IN", "OUT", "VAR"]), vol.Required("index"): vol.All(int, vol.Range(min=1, max=128))})
@websocket_api.async_response
async def ws_t3_point_config(hass, connection, msg):
    """Read one point's configuration from the controller (description, label, auto/manual, units). Read only."""
    instance, kind, index = msg["instance"], msg["category"], msg["index"]

    def read(client):
        if client.identify() != instance:
            raise t3000_bacnet.UploadRefused("Wrong controller at this address")
        return t3000_points.decode(kind, t3000_points.read_struct(client, kind, index))

    try:
        cfg = _t3_require(hass, instance)
        result = await _t3_run(hass, instance, cfg, read)
    except (*T3_ERRORS, IndexError, struct.error) as err:
        connection.send_error(msg["id"], "t3000", str(err))
        return
    ranges = t3000_points.range_lists(kind)
    devcfg = t3000_policy.device_configs(hass.data[DOMAIN]["conf"].get("t3000", {})).get(instance)
    name = f"{kind}{index}"
    result["locked"] = protection.point_lock(devcfg, name, _t3_point_texts(hass, instance).get(name, ""), result["label"], result["description"])
    connection.send_result(msg["id"], {**result, "units_analog": ranges["analog"], "units_digital": ranges["digital"],
                                       "description_max": t3000_points.KINDS[kind][3] - 1, "label_max": t3000_points.LABEL_LEN - 1})


@websocket_api.websocket_command({vol.Required("type"): "bas_wiresheet/t3_point_config_write", vol.Required("instance"): int,
                                  vol.Required("category"): vol.In(["IN", "OUT", "VAR"]), vol.Required("index"): vol.All(int, vol.Range(min=1, max=128)),
                                  vol.Required("changes"): dict, vol.Optional("confirm", default=""): str})
@websocket_api.async_response
async def ws_t3_point_config_write(hass, connection, msg):
    """Change a point's description, label, auto/manual, digital/analog or units on the controller (read back to verify)."""
    if not _require_editor(hass, connection, msg):
        return
    instance, kind, index = msg["instance"], msg["category"], msg["index"]
    name = f"{kind}{index}"
    cfg = _t3_effective(hass, instance) or {}
    if cfg.get("access") != "full":
        connection.send_error(msg["id"], "not_allowed", f"Point configuration can be changed only with full access (device {instance})")
        return
    if not _confirmed(hass, msg.get("confirm"), name):
        connection.send_error(msg["id"], "not_allowed", f"Type {name} to confirm")
        return
    t3conf = hass.data[DOMAIN]["conf"].get("t3000", {})
    texts = _t3_point_texts(hass, instance)
    devcfg = t3000_policy.device_configs(t3conf).get(instance)
    reason = protection.point_lock(devcfg, name, texts.get(name, ""))
    if reason:
        connection.send_error(msg["id"], "not_allowed", f"{name} is locked ({reason})")
        return

    def edit(client):
        # the controller's own label decides too, and a new label may not be used to lift a lock
        own = t3000_points.decode(kind, t3000_points.read_struct(client, kind, index))
        protection.require((lambda r: r and f"{name} is locked ({r})")(protection.point_lock(devcfg, name, texts.get(name, ""), own["label"], own["description"])))
        return t3000_points.edit_point(client, instance, kind, index, msg["changes"])

    try:
        result = await _t3_run(hass, instance, cfg, edit)
    except (*T3_ERRORS, IndexError, struct.error, ValueError) as err:
        await _repo(hass).add_audit({"by": _user_label(connection), "action": "point_config", "target": f"t3000:{instance}:{name}", "ok": False,
                                     "detail": f"{name} configuration change failed: {err}"})
        connection.send_error(msg["id"], "t3000", str(err))
        return
    diff = ", ".join(f"{k}: {result['before'].get(k)!r} -> {result['after'].get(k)!r}" for k in msg["changes"] if result["before"].get(k) != result["after"].get(k))
    await _repo(hass).add_audit({"by": _user_label(connection), "action": "point_config", "target": f"t3000:{instance}:{name}", "ok": True,
                                 "detail": f"{name}: {diff or 'no change'}"})
    connection.send_result(msg["id"], result)


@websocket_api.websocket_command({vol.Required("type"): "bas_wiresheet/t3_point_table", vol.Required("instance"): int,
                                  vol.Required("category"): vol.In(["IN", "OUT", "VAR"]), vol.Optional("background", default=False): bool})
@websocket_api.async_response
async def ws_t3_point_table(hass, connection, msg):
    """Read only: every IN, OUT or VAR of a controller straight from its point table (no Home Assistant entity needed)."""
    instance, kind = msg["instance"], msg["category"]
    t3conf = hass.data[DOMAIN]["conf"].get("t3000", {})
    texts = _t3_point_texts(hass, instance)
    devcfg = t3000_policy.device_configs(t3conf).get(instance)

    def read(client):
        if client.identify() != instance:
            raise t3000_bacnet.UploadRefused("Wrong controller at this address")
        rows = []
        for i, raw in enumerate(t3000_points.read_all(client, kind), start=1):
            d = t3000_points.decode(kind, raw)
            d.pop("value_raw", None)
            rows.append({"category": kind, "index": i, **d})
        return rows

    bg = hass.data[DOMAIN].setdefault("t3_bg_cache", {})
    stale = False
    try:
        cfg = _t3_require(hass, instance)
        rows = await _t3_run(hass, instance, cfg, read, background=msg["background"], share=("table", kind))
        bg[("table", instance, kind)] = copy.deepcopy(rows)
    except T3Busy as err:
        if ("table", instance, kind) not in bg:
            connection.send_error(msg["id"], "busy", str(err))
            return
        rows, stale = copy.deepcopy(bg[("table", instance, kind)]), True
    except (*T3_ERRORS, IndexError, struct.error) as err:
        connection.send_error(msg["id"], "t3000", str(err))
        return
    for r in rows:
        name = f"{kind}{r['index']}"
        r["protection"], r["protection_reason"] = t3000_policy.protection(devcfg, kind, r["index"], f"{name} {r['label']} {r['description']} {texts.get(name, '')}")
    connection.send_result(msg["id"], {"points": rows, "access": (_t3_effective(hass, instance) or {}).get("access"), "stale": stale})


@websocket_api.websocket_command({vol.Required("type"): "bas_wiresheet/t3_settings", vol.Required("instance"): int})
@websocket_api.async_response
async def ws_t3_settings(hass, connection, msg):
    """Read only: panel number and RS-485 port modes / baud rates of a controller."""
    try:
        data = await _t3_settings(hass, msg["instance"], refresh=True)
    except (*T3_ERRORS, IndexError, struct.error) as err:
        connection.send_error(msg["id"], "t3000", str(err))
        return
    cfg = _t3_effective(hass, msg["instance"]) or {}
    if cfg.get("model") == "TSTAT10" and cfg.get("address"):
        data = {**data, "ip": cfg["address"].split("/")[0].split(":")[0]}  # the Tstat10 settings block keeps its IP elsewhere
    connection.send_result(msg["id"], {**data, "modes": t3000_settings.EDITABLE_MODES, "bauds": sorted(t3000_settings.BAUD_RATES)})


@websocket_api.websocket_command({vol.Required("type"): "bas_wiresheet/t3_port_set", vol.Required("instance"): int,
                                  vol.Required("port"): vol.In(t3000_settings.PORTS), vol.Optional("mode"): int, vol.Optional("baud"): int,
                                  vol.Optional("confirm", default=""): str})
@websocket_api.async_response
async def ws_t3_port_set(hass, connection, msg):
    """Change one RS-485 port's mode (Unused, MS/TP, Modbus Slave, Modbus Master) or baud rate. Full access, typed confirmation."""
    if not _require_editor(hass, connection, msg):
        return
    instance, port = msg["instance"], msg["port"]
    cfg = _t3_effective(hass, instance) or {}
    if cfg.get("access") != "full":
        connection.send_error(msg["id"], "not_allowed", f"Ports can be changed only with full access (device {instance})")
        return
    if not _confirmed(hass, msg.get("confirm"), port):
        connection.send_error(msg["id"], "not_allowed", f"Type {port} to confirm")
        return
    try:
        result = await _t3_run(hass, instance, cfg, lambda c: t3000_settings.set_port(c, instance, port, msg.get("mode"), msg.get("baud")))
    except (*T3_ERRORS, IndexError, struct.error, ValueError) as err:
        await _repo(hass).add_audit({"by": _user_label(connection), "action": "port", "target": f"t3000:{instance}:{port}", "ok": False,
                                     "detail": f"{port} change failed: {err}"})
        connection.send_error(msg["id"], "t3000", str(err))
        return
    i = t3000_settings.PORTS.index(port)
    b, a = result["before"]["ports"][i], result["after"]["ports"][i]
    await _repo(hass).add_audit({"by": _user_label(connection), "action": "port", "target": f"t3000:{instance}:{port}", "ok": True,
                                 "detail": f"{port}: {b['mode']} {b['baud']} -> {a['mode']} {a['baud']}"})
    hass.data[DOMAIN].setdefault("t3_settings", {}).pop(instance, None)
    connection.send_result(msg["id"], result)


# ---------------- controller backups (snapshots) ----------------

def _snap(hass) -> SnapshotStore:
    return hass.data[DOMAIN]["snapshots"]


async def _run_snapshot_job(hass, job: dict, instance: int, by: str, note: str, reason: str) -> dict:
    def progress(n):
        job["done"] = n

    cfg = _t3_require(hass, instance)
    snap = await _t3_run(hass, instance, cfg, lambda c: t3000_snapshot.take(c, instance, progress))
    snap.update({"by": by, "note": note, "reason": reason})
    return await _snap(hass).add(snap)


@websocket_api.websocket_command({vol.Required("type"): "bas_wiresheet/t3_snapshot_take", vol.Required("instance"): int,
                                  vol.Optional("note", default=""): vol.All(str, vol.Length(max=200))})
@websocket_api.async_response
async def ws_t3_snapshot_take(hass, connection, msg):
    """Start a full read of the controller in the background. Read only on the controller."""
    if not _require_editor(hass, connection, msg):
        return
    instance = msg["instance"]
    try:
        _t3_require(hass, instance)
    except T3_ERRORS as err:
        connection.send_error(msg["id"], "t3000", str(err))
        return
    store = _snap(hass)
    if any(j["instance"] == instance and j["state"] == "running" for j in store.jobs.values()):
        connection.send_error(msg["id"], "busy", "A backup or restore of this controller is already running")
        return
    job = store.new_job(instance, "snapshot", t3000_snapshot.count_steps())
    by = _user_label(connection)

    async def run():
        try:
            snap = await _run_snapshot_job(hass, job, instance, by, msg["note"], "manual")
            job.update(state="done", result={"id": snap["id"]})
            await _repo(hass).add_audit({"by": by, "action": "snapshot", "target": f"t3000:{instance}", "ok": True, "detail": f"Full backup {snap['id']}"})
        except Exception as err:  # noqa: BLE001 - reported to the panel through the job
            job.update(state="failed", error=str(err))
            await _repo(hass).add_audit({"by": by, "action": "snapshot", "target": f"t3000:{instance}", "ok": False, "detail": f"Full backup failed: {err}"})

    hass.async_create_task(run())
    connection.send_result(msg["id"], {"job": job["id"], "total": job["total"]})


@websocket_api.websocket_command({vol.Required("type"): "bas_wiresheet/t3_job", vol.Required("job"): str})
@callback
def ws_t3_job(hass, connection, msg):
    job = _snap(hass).jobs.get(msg["job"])
    if not job:
        connection.send_error(msg["id"], "not_found", "Unknown job")
        return
    connection.send_result(msg["id"], {k: job[k] for k in ("id", "instance", "kind", "done", "total", "state", "result", "error")})


@websocket_api.websocket_command({vol.Required("type"): "bas_wiresheet/t3_snapshots", vol.Required("instance"): int})
@callback
def ws_t3_snapshots(hass, connection, msg):
    store = _snap(hass)
    running = [{k: j[k] for k in ("id", "kind", "done", "total", "state")} for j in store.jobs.values() if j["instance"] == msg["instance"] and j["state"] == "running"]
    connection.send_result(msg["id"], {"snapshots": list(reversed(store.list(msg["instance"]))), "jobs": running})


@websocket_api.websocket_command({vol.Required("type"): "bas_wiresheet/t3_snapshot_compare", vol.Required("instance"): int,
                                  vol.Required("before"): str, vol.Required("after"): str})
@websocket_api.async_response
async def ws_t3_snapshot_compare(hass, connection, msg):
    try:
        a, b = _snap(hass).get(msg["instance"], msg["before"]), _snap(hass).get(msg["instance"], msg["after"])
    except KeyError as err:
        connection.send_error(msg["id"], "not_found", str(err))
        return
    changes = await hass.async_add_executor_job(t3000_snapshot.compare, a, b, t3000_toolchain.decompile)
    connection.send_result(msg["id"], {"changes": changes, "before": {"id": a["id"], "taken_at": a["taken_at"]}, "after": {"id": b["id"], "taken_at": b["taken_at"]}})


@websocket_api.websocket_command({vol.Required("type"): "bas_wiresheet/t3_snapshot_download", vol.Required("instance"): int, vol.Required("snapshot"): str})
@callback
def ws_t3_snapshot_download(hass, connection, msg):
    try:
        connection.send_result(msg["id"], _snap(hass).get(msg["instance"], msg["snapshot"]))
    except KeyError as err:
        connection.send_error(msg["id"], "not_found", str(err))


@websocket_api.websocket_command({vol.Required("type"): "bas_wiresheet/t3_snapshot_update", vol.Required("instance"): int, vol.Required("snapshot"): str,
                                  vol.Optional("note"): vol.All(str, vol.Length(max=200)), vol.Optional("pinned"): bool,
                                  vol.Optional("delete", default=False): bool})
@websocket_api.async_response
async def ws_t3_snapshot_update(hass, connection, msg):
    if not _require_editor(hass, connection, msg):
        return
    store = _snap(hass)
    try:
        store.get(msg["instance"], msg["snapshot"])
        if msg["delete"]:
            await store.delete(msg["instance"], msg["snapshot"])
        else:
            await store.update(msg["instance"], msg["snapshot"], **{k: msg[k] for k in ("note", "pinned") if k in msg})
    except KeyError as err:
        connection.send_error(msg["id"], "not_found", str(err))
        return
    connection.send_result(msg["id"], {"ok": True})


@websocket_api.websocket_command({vol.Required("type"): "bas_wiresheet/t3_snapshot_restore", vol.Required("instance"): int, vol.Required("snapshot"): str,
                                  vol.Required("items"): vol.All([str], vol.Length(min=1, max=400)), vol.Optional("confirm", default=""): str})
@websocket_api.async_response
async def ws_t3_snapshot_restore(hass, connection, msg):
    """Write selected items of a backup back to the controller. A fresh full backup is taken first."""
    if not _require_editor(hass, connection, msg):
        return
    instance = msg["instance"]
    cfg = _t3_effective(hass, instance) or {}
    if cfg.get("access") != "full":
        connection.send_error(msg["id"], "not_allowed", f"Restoring needs full access (device {instance})")
        return
    if not _confirmed(hass, msg.get("confirm"), "RESTORE"):
        connection.send_error(msg["id"], "not_allowed", "Type RESTORE to confirm")
        return
    store = _snap(hass)
    try:
        snap = store.get(instance, msg["snapshot"])
    except KeyError as err:
        connection.send_error(msg["id"], "not_found", str(err))
        return
    try:  # every selected item is checked (type, index, controller, content) before anything is written
        items = list(dict.fromkeys(msg["items"]))
        for item in items:
            kind, index = t3000_snapshot.check_item(snap, instance, item)
            if kind == "program" and index not in cfg.get("program_write_slots", []):
                raise t3000_bacnet.UploadRefused(f"Program {index} is not enabled for writing")
    except t3000_bacnet.UploadRefused as err:
        connection.send_error(msg["id"], "invalid", str(err))
        return
    devcfg = t3000_policy.device_configs(hass.data[DOMAIN]["conf"].get("t3000", {})).get(instance)
    texts = _t3_point_texts(hass, instance)
    for item in items:
        kind, _, num = item.partition(":")
        if kind in ("OUT", "IN", "VAR"):
            reason = protection.point_lock(devcfg, f"{kind}{int(num)}", texts.get(f"{kind}{int(num)}", ""))
            if reason:
                connection.send_error(msg["id"], "not_allowed", f"{kind}{int(num)} is locked ({reason})")
                return
    if any(j["instance"] == instance and j["state"] == "running" for j in store.jobs.values()):
        connection.send_error(msg["id"], "busy", "A backup or restore of this controller is already running")
        return
    job = store.new_job(instance, "restore", t3000_snapshot.count_steps() + len(items))
    by = _user_label(connection)

    async def run():
        results = []
        try:
            pre = await _run_snapshot_job(hass, job, instance, by, f"Before restoring {snap['id']}", "pre-restore")
            job["pre_restore"] = pre["id"]
            for item in items:
                try:
                    now_cfg = _t3_effective(hass, instance) or {}  # access as it is now, per item
                    if now_cfg.get("access") != "full" or _role(hass, connection.user) != "editor":
                        raise T3AccessError("Access was revoked during the restore")
                    r = await _t3_run(hass, instance, now_cfg, lambda c, item=item: t3000_snapshot.restore_item(
                        c, instance, snap, item, now_cfg["program_write_slots"], t3000_import.logic_digest,
                        _restore_lock_check(devcfg, texts)))
                except (T3AccessError, T3Busy, t3000_bacnet.UploadRefused) as err:  # refused before any write
                    r = {"ok": False, "status": "failed", "item": item, "error": str(err)}
                except Exception as err:  # noqa: BLE001 - it cannot be told how far it got
                    r = {"ok": False, "status": "uncertain", "item": item, "error": str(err)}
                results.append(r)
                job["done"] += 1
                if item.startswith("program:") and r.get("status") != "failed":
                    await _panel_changed(hass, instance, int(item.split(":")[1]))
                    if r.get("status") != "ok":
                        await _repo(hass).note_slot_state(slots.target(instance, int(item.split(":")[1])), {"unknown": True, "error": r.get("error")})
            status = t3000_snapshot.overall(results)
            ok = status == "ok"
            job.update(state="done", result={"results": results, "pre_restore": pre["id"], "ok": ok, "status": status})
            await _repo(hass).add_audit({"by": by, "action": "snapshot_restore", "target": f"t3000:{instance}", "ok": ok,
                                         "detail": f"Restore from {snap['id']}: {status.upper()} - " + ", ".join(
                                             f"{r['item']} {r.get('status')}" for r in results) + f" (backup before restore: {pre['id']})"})
        except Exception as err:  # noqa: BLE001
            job.update(state="failed", error=str(err), result={"results": results, "status": "uncertain" if results else "failed",
                                                               "pre_restore": (job.get("pre_restore"))})
            await _repo(hass).add_audit({"by": by, "action": "snapshot_restore", "target": f"t3000:{instance}", "ok": False, "detail": f"Restore failed: {err}"})

    hass.async_create_task(run())
    connection.send_result(msg["id"], {"job": job["id"], "total": job["total"]})


def _restore_lock_check(devcfg, texts: dict[str, str]):
    """Locks for one restored item, with the labels the controller holds now and the ones the backup would write."""
    def check(client, kind: str, index: int, wanted: bytes) -> None:
        if kind == "program":
            protection.require(protection.program_refusal(client, devcfg, index, wanted or None, texts))
            return
        if kind in ("OUT", "IN", "VAR"):
            name = f"{kind}{index}"
            now, then = t3000_points.decode(kind, t3000_points.read_struct(client, kind, index)), t3000_points.decode(kind, wanted)
            reason = protection.point_lock(devcfg, name, texts.get(name, ""), now["label"], now["description"], then["label"], then["description"])
        elif kind == "pid":
            own = protection.controller_texts(client, texts)
            loop = t3000_tables.decode_pid(wanted)
            current = t3000_tables.decode_pid(t3000_tables.read_table(client, "pid", index))
            name = f"PID{index}"
            reason = next((r for p in (loop["input"], loop["setpoint"], current["input"], current["setpoint"]) if p
                           for r in [protection.point_lock(devcfg, p, own.get(p, ""))] if r), None)
        else:
            name = f"{'WR' if kind == 'weekly' else 'AR'}{index}"
            current = t3000_tables.read_table(client, kind, index)
            reason = t3000_policy.site_match(" ".join(t3000_points._text(x) for x in (wanted[0:21], wanted[21:30], current[0:21], current[21:30])))
        if reason:
            raise t3000_bacnet.UploadRefused(f"{name} is locked ({reason})")
    return check


# ---------------- controller alarms and monitors ----------------

def _t3_device_id(hass, instance: int) -> str | None:
    for d in t3000.list_devices(hass, hass.data[DOMAIN]["conf"].get("t3000", {})):
        if d["instance"] == instance:
            return d["device_id"]
    return None


@websocket_api.websocket_command({vol.Required("type"): "bas_wiresheet/t3_alarms", vol.Required("instance"): int})
@websocket_api.async_response
async def ws_t3_alarms(hass, connection, msg):
    instance = msg["instance"]
    watch = hass.data[DOMAIN]["alarm_watch"]
    try:
        _t3_require(hass, instance)
    except T3_ERRORS as err:
        connection.send_error(msg["id"], "t3000", str(err))
        return
    name = next((d["name"] for d in t3000.list_devices(hass, hass.data[DOMAIN]["conf"].get("t3000", {})) if d["instance"] == instance), str(instance))
    alarms = await watch.refresh(instance, name, background=False)
    latest = watch.latest.get(instance, {})
    if alarms is None:
        connection.send_error(msg["id"], "t3000", latest.get("error") or "No reply")
        return
    connection.send_result(msg["id"], {"alarms": alarms, "poll_s": watch.interval_s, "sensor": f"sensor.bas_wiresheet_t3_{instance}_alarms"})


@websocket_api.websocket_command({vol.Required("type"): "bas_wiresheet/t3_alarm_set", vol.Required("instance"): int,
                                  vol.Required("index"): vol.All(int, vol.Range(min=1, max=16)), vol.Required("action"): vol.In(["acknowledge", "delete"]),
                                  vol.Optional("confirm", default=""): str})
@websocket_api.async_response
async def ws_t3_alarm_set(hass, connection, msg):
    if not _require_editor(hass, connection, msg):
        return
    instance = msg["instance"]
    cfg = _t3_effective(hass, instance) or {}
    if cfg.get("access") != "full":
        connection.send_error(msg["id"], "not_allowed", f"Alarms can be acknowledged only with full access (device {instance})")
        return
    if msg["action"] == "delete" and not _confirmed(hass, msg.get("confirm"), f"ALARM {msg['index']}"):
        connection.send_error(msg["id"], "confirm", f"Type ALARM {msg['index']} to confirm")
        return
    try:
        result = await _t3_run(hass, instance, cfg, lambda c: t3000_alarms.set_alarm(c, instance, msg["index"], msg["action"]))
    except T3_ERRORS as err:
        connection.send_error(msg["id"], "t3000", str(err))
        return
    from homeassistant.components import persistent_notification
    persistent_notification.async_dismiss(hass, f"bas_wiresheet_t3_alarm_{instance}_{msg['index']}")
    await _repo(hass).add_audit({"by": _user_label(connection), "action": "alarm", "target": f"t3000:{instance}", "ok": True,
                                 "detail": f"Alarm {msg['index']} {msg['action']}d"})
    connection.send_result(msg["id"], result)


@websocket_api.websocket_command({vol.Required("type"): "bas_wiresheet/t3_monitors", vol.Required("instance"): int})
@websocket_api.async_response
async def ws_t3_monitors(hass, connection, msg):
    instance = msg["instance"]
    try:
        cfg = _t3_require(hass, instance)
        monitors = await _t3_run(hass, instance, cfg, lambda c: t3000_alarms.read_monitors(c, instance))
    except T3_ERRORS as err:
        connection.send_error(msg["id"], "t3000", str(err))
        return
    points = {f"{r['category']}{r['index']}": r for r in (t3000.list_points(hass, hass.data[DOMAIN]["conf"].get("t3000", {}),
                                                                          _t3_device_id(hass, instance))["points"] if _t3_device_id(hass, instance) else [])}
    for m in monitors:
        m["entities"] = {p: points[p]["entity_id"] for p in m["inputs"] if p in points}
    connection.send_result(msg["id"], {"monitors": monitors})


@websocket_api.websocket_command({vol.Required("type"): "bas_wiresheet/t3_point_values", vol.Required("instance"): int,
                                  vol.Required("points"): vol.All([vol.All(str, vol.Upper, vol.Match(r"^(IN|OUT|VAR)[1-9]\d{0,2}$"))], vol.Length(max=320)),
                                  vol.Optional("background", default=False): bool})
@websocket_api.async_response
async def ws_t3_point_values(hass, connection, msg):
    """Read only: current value, auto/manual and label of the listed points, straight from the controller."""
    instance = msg["instance"]

    def read(client):
        if client.identify() != instance:
            raise t3000_bacnet.UploadRefused("Wrong controller at this address")
        return t3000_points.read_values(client, msg["points"])

    bg = hass.data[DOMAIN].setdefault("t3_bg_cache", {})
    key = ("values", instance, tuple(sorted(set(msg["points"]))))
    try:
        cfg = _t3_require(hass, instance)
        values = await _t3_run(hass, instance, cfg, read, background=msg["background"], share=key[1:])
        bg[key] = (values, time.time())
    except T3Busy as err:
        if key not in bg:
            connection.send_error(msg["id"], "busy", str(err))
            return
        connection.send_result(msg["id"], {"values": bg[key][0], "at": bg[key][1], "stale": True})
        return
    except (*T3_ERRORS, ValueError) as err:
        connection.send_error(msg["id"], "t3000", str(err))
        return
    connection.send_result(msg["id"], {"values": values, "at": time.time()})


def _local_year(hass) -> int:
    from homeassistant.util import dt as dt_util
    return dt_util.now().year


@websocket_api.websocket_command({vol.Required("type"): "bas_wiresheet/t3_schedules", vol.Required("instance"): int})
@websocket_api.async_response
async def ws_t3_schedules(hass, connection, msg):
    """Read only: weekly and annual routines (names and state) of a controller."""
    instance = msg["instance"]

    def read(client):
        if client.identify() != instance:
            raise t3000_bacnet.UploadRefused("Wrong controller at this address")
        weekly = [{"index": i, **t3000_tables.decode_weekly(t3000_tables.read_table(client, "weekly", i))} for i in range(1, 9)]
        annual = [{"index": i, **t3000_tables.decode_annual(t3000_tables.read_table(client, "annual", i))} for i in range(1, 5)]
        return {"weekly": weekly, "annual": annual}

    try:
        cfg = _t3_require(hass, instance)
        result = await _t3_run(hass, instance, cfg, read)
    except (*T3_ERRORS, IndexError, struct.error) as err:
        connection.send_error(msg["id"], "t3000", str(err))
        return
    connection.send_result(msg["id"], {**result, "days": t3000_tables.DAYS})


@websocket_api.websocket_command({vol.Required("type"): "bas_wiresheet/t3_schedule_get", vol.Required("instance"): int,
                                  vol.Required("kind"): vol.In(["weekly", "annual"]), vol.Required("index"): vol.All(int, vol.Range(min=1, max=8))})
@websocket_api.async_response
async def ws_t3_schedule_get(hass, connection, msg):
    instance, kind, index = msg["instance"], msg["kind"], msg["index"]
    year = _local_year(hass)
    fn = (lambda c: t3000_tables.read_weekly(c, index)) if kind == "weekly" else (lambda c: t3000_tables.read_annual(c, index, year))
    try:
        cfg = _t3_require(hass, instance)
        result = await _t3_run(hass, instance, cfg, fn)
    except (*T3_ERRORS, IndexError, struct.error) as err:
        connection.send_error(msg["id"], "t3000", str(err))
        return
    connection.send_result(msg["id"], {**result, "kind": kind, "days_names": t3000_tables.DAYS})


@websocket_api.websocket_command({vol.Required("type"): "bas_wiresheet/t3_schedule_set", vol.Required("instance"): int,
                                  vol.Required("kind"): vol.In(["weekly", "annual"]), vol.Required("index"): vol.All(int, vol.Range(min=1, max=8)),
                                  vol.Required("changes"): dict, vol.Optional("confirm", default=""): str})
@websocket_api.async_response
async def ws_t3_schedule_set(hass, connection, msg):
    """Change a weekly or annual routine on the controller (read back to verify). Full access only."""
    if not _require_editor(hass, connection, msg):
        return
    instance, kind, index = msg["instance"], msg["kind"], msg["index"]
    name = f"{'WR' if kind == 'weekly' else 'AR'}{index}"
    cfg = _t3_effective(hass, instance) or {}
    if cfg.get("access") != "full":
        connection.send_error(msg["id"], "not_allowed", f"Schedules can be changed only with full access (device {instance})")
        return
    if not _confirmed(hass, msg.get("confirm"), name):
        connection.send_error(msg["id"], "not_allowed", f"Type {name} to confirm")
        return
    year = _local_year(hass)
    write = (lambda c: t3000_tables.edit_weekly(c, instance, index, msg["changes"])) if kind == "weekly" else \
        (lambda c: t3000_tables.edit_annual(c, instance, index, msg["changes"], year))

    def fn(client):
        current = t3000_tables.read_table(client, kind, index)
        hit = t3000_policy.site_match(" ".join([t3000_points._text(current[0:21]), t3000_points._text(current[21:30]),
                                                str(msg["changes"].get("label", "")), str(msg["changes"].get("description", ""))]))
        if hit:
            raise t3000_bacnet.UploadRefused(f"{name} is locked ({hit})")
        return write(client)
    try:
        result = await _t3_run(hass, instance, cfg, fn)
    except (*T3_ERRORS, IndexError, struct.error, ValueError) as err:
        await _repo(hass).add_audit({"by": _user_label(connection), "action": "schedule", "target": f"t3000:{instance}:{name}", "ok": False,
                                     "detail": f"{name} change failed: {err}"})
        connection.send_error(msg["id"], "t3000", str(err))
        return
    what = ", ".join(sorted(msg["changes"]))
    await _repo(hass).add_audit({"by": _user_label(connection), "action": "schedule", "target": f"t3000:{instance}:{name}", "ok": True,
                                 "detail": f"{name} ({result['after'].get('label') or result['after'].get('description')}): {what} changed"})
    connection.send_result(msg["id"], result)


@websocket_api.websocket_command({vol.Required("type"): "bas_wiresheet/t3_pids", vol.Required("instance"): int})
@websocket_api.async_response
async def ws_t3_pids(hass, connection, msg):
    """Read only: the 16 PID controllers of a controller."""
    instance = msg["instance"]

    def read(client):
        if client.identify() != instance:
            raise t3000_bacnet.UploadRefused("Wrong controller at this address")
        return t3000_tables.read_pids(client)

    try:
        cfg = _t3_require(hass, instance)
        loops = await _t3_run(hass, instance, cfg, read)
    except (*T3_ERRORS, IndexError, struct.error) as err:
        connection.send_error(msg["id"], "t3000", str(err))
        return
    connection.send_result(msg["id"], {"loops": loops})


@websocket_api.websocket_command({vol.Required("type"): "bas_wiresheet/t3_pid_set", vol.Required("instance"): int,
                                  vol.Required("index"): vol.All(int, vol.Range(min=1, max=16)), vol.Required("changes"): dict,
                                  vol.Optional("confirm", default=""): str})
@websocket_api.async_response
async def ws_t3_pid_set(hass, connection, msg):
    """Tune a PID controller on the controller (read back to verify). Full access only."""
    if not _require_editor(hass, connection, msg):
        return
    instance, index = msg["instance"], msg["index"]
    name = f"PID{index}"
    cfg = _t3_effective(hass, instance) or {}
    if cfg.get("access") != "full":
        connection.send_error(msg["id"], "not_allowed", f"PID controllers can be changed only with full access (device {instance})")
        return
    if not _confirmed(hass, msg.get("confirm"), name):
        connection.send_error(msg["id"], "not_allowed", f"Type {name} to confirm")
        return
    devcfg = t3000_policy.device_configs(hass.data[DOMAIN]["conf"].get("t3000", {})).get(instance)
    texts = _t3_point_texts(hass, instance)

    def edit(client):
        loop = t3000_tables.decode_pid(t3000_tables.read_table(client, "pid", index))
        own = protection.controller_texts(client, texts)
        for point in (loop["input"], loop["setpoint"]):
            reason = point and protection.point_lock(devcfg, point, own.get(point, ""))
            if reason:
                raise t3000_bacnet.UploadRefused(f"{name} uses {point}, which is locked ({reason})")
        return t3000_tables.edit_pid(client, instance, index, msg["changes"])

    try:
        result = await _t3_run(hass, instance, cfg, edit)
    except (*T3_ERRORS, IndexError, struct.error, ValueError) as err:
        await _repo(hass).add_audit({"by": _user_label(connection), "action": "pid", "target": f"t3000:{instance}:{name}", "ok": False,
                                     "detail": f"{name} change failed: {err}"})
        connection.send_error(msg["id"], "t3000", str(err))
        return
    diff = ", ".join(f"{k}: {result['before'].get(k)} -> {result['after'].get(k)}" for k in msg["changes"])
    await _repo(hass).add_audit({"by": _user_label(connection), "action": "pid", "target": f"t3000:{instance}:{name}", "ok": True, "detail": f"{name}: {diff}"})
    connection.send_result(msg["id"], result)


@websocket_api.websocket_command({vol.Required("type"): "bas_wiresheet/program_watch_status"})
@callback
def ws_program_watch_status(hass, connection, msg):
    """Read only. Last program reads, stored versions and runs."""
    st = hass.data[DOMAIN]["watch"].status(_watch_devices(hass), _repo(hass).slot_states())
    t3 = hass.data[DOMAIN]["conf"].get("t3000", {})
    at = t3.get("program_watch_time")
    connection.send_result(msg["id"], {**st, "enabled": t3.get("program_watch", True), "time": at.isoformat() if at else None,
                                       "devices": _watch_devices(hass)})


@websocket_api.websocket_command({vol.Required("type"): "bas_wiresheet/program_accept", vol.Required("instance"): int,
                                  vol.Required("slot"): vol.All(int, vol.Range(min=1, max=16))})
@websocket_api.async_response
async def ws_program_accept(hass, connection, msg):
    """The operator knows about a change made outside the panel: stop marking it. Changes a record only."""
    if not _require_editor(hass, connection, msg):
        return
    if not await hass.data[DOMAIN]["watch"].accept(msg["instance"], msg["slot"]):
        connection.send_error(msg["id"], "invalid", "There is no stored program to accept in this slot")
        return
    await _repo(hass).add_audit({"by": _user_label(connection), "action": "program_change_accepted", "target": slots.target(msg["instance"], msg["slot"]), "ok": True,
                                 "detail": f"Program {msg['slot']}: the change made outside BAS Wire Sheet is known"})
    connection.send_result(msg["id"], {"accepted": True})


@websocket_api.websocket_command({vol.Required("type"): "bas_wiresheet/program_watch_run"})
@websocket_api.async_response
async def ws_program_watch_run(hass, connection, msg):
    """Read every program now (read only on the controllers). Runs in the background."""
    if not _require_editor(hass, connection, msg):
        return
    if hass.data[DOMAIN]["watch"].running:
        connection.send_error(msg["id"], "busy", "A program check is already running")
        return
    hass.async_create_task(_watch_run(hass, f"requested by {_user_label(connection)}"))
    connection.send_result(msg["id"], {"started": True, "devices": _watch_devices(hass)})


def _t3_guard(hass, instance: int):
    """Which points a program may write. Safety and Commissioning Pending locks hold under every access setting."""
    cfg = _t3_effective(hass, instance) or {}
    devices = hass.data[DOMAIN]["conf"].get("t3000", {}).get("devices", {})
    if cfg.get("access") == "full":
        return make_guard(devices, instance, full=True, labels=_t3_point_texts(hass, instance))
    return make_guard(devices, instance, labels=_t3_point_texts(hass, instance))


def _lock_check(hass, instance: int, slot: int, new_code: bytes | None, action: str = "replace"):
    """A function of the client that raises when a program operation would touch a lock (reads only)."""
    devcfg = t3000_policy.device_configs(hass.data[DOMAIN]["conf"].get("t3000", {})).get(int(instance))
    texts = _t3_point_texts(hass, int(instance))
    good = hass.data[DOMAIN]["watch"].last_good(int(instance), slot)
    last = bytes.fromhex(good["code_hex"]).ljust(t3000_bacnet.CODE_SIZE, b"\0") if good else None
    return lambda client: protection.require(protection.program_refusal(client, devcfg, slot, new_code, texts, action=action, last_good=last))


def _t3_cfg(hass, instance: int) -> dict:
    cfg = _t3_effective(hass, instance)
    if not cfg:
        raise T3AccessError(f"Device {instance} is not configured for T3000 access")
    return cfg


def _t3_require(hass, instance: int, slot: int | None = None) -> dict:
    cfg = _t3_cfg(hass, instance)
    if slot is None:
        if not cfg.get("allow_program_read"):
            raise T3AccessError(f"Program access is not enabled for device {instance}")
    elif slot not in cfg.get("program_write_slots", []):
        raise T3AccessError(f"Program {slot} of device {instance} is not enabled for writing")
    return cfg


def _t3_address(hass, instance: int, cfg: dict) -> tuple[str, int, int | None, bytes]:
    """Where to send T3000 requests: the configured address, else the BACnet/IP integration's device address.

    MS/TP controllers appear as "network:mac"; the router for that network comes from t3000: mstp_routers.
    """
    raw = cfg.get("address")
    if not raw:
        for entry in hass.config_entries.async_entries(t3000.BACNET_DOMAIN):
            if entry.unique_id == str(instance):
                raw = entry.data.get("device_address")
                break
    if not raw:
        raise T3AccessError(f"No network address known for device {instance}")
    m = re.fullmatch(r"(\d+):(\d+|0x[0-9a-fA-F]+)", str(raw))
    if m and int(m.group(1)) > 0 and "." not in str(raw):
        routers = hass.data[DOMAIN]["conf"].get("t3000", {}).get("mstp_routers", {})
        router = routers.get(int(m.group(1)))
        if not router:
            raise T3AccessError(f"Device {instance} is on BACnet network {m.group(1)} (MS/TP); add its router under t3000: mstp_routers")
        raw = f"{router}/{raw}"
    try:
        return t3000_bacnet.parse_route(str(raw))
    except ValueError as err:
        raise T3AccessError(str(err)) from err


T3Busy = t3000_bacnet.ControllerBusy


async def _t3_run(hass, instance: int, cfg: dict, fn, *, background: bool = False, share: Any = None):
    """Run fn(client) with the controller to itself (one request at a time per controller).

    Work the operator asked for goes first: background reads (Live Monitoring polls, the alarm watch) are not queued
    behind it or behind each other; when the controller is busy, or someone is waiting for it, they raise T3Busy and the
    caller shows the last values. share: a key; callers asking the same read at the same time get one read."""
    host, port, dnet, dadr = _t3_address(hass, instance, cfg)
    data = hass.data[DOMAIN]
    lock = data.setdefault("t3_locks", {}).setdefault(instance, asyncio.Lock())
    waiting = data.setdefault("t3_waiting", {})
    flights = data.setdefault("t3_flights", {})

    # pace and reply timeout learned from this controller's own replies (same rules for every controller)
    profile = data.setdefault("t3_links", {}).setdefault(instance, t3000_bacnet.LinkProfile())

    def job():
        with t3000_bacnet.Client(host, port, dnet=dnet, dadr=dadr, **profile.client_kwargs()) as client:
            try:
                return fn(client)
            finally:
                profile.learn(client)

    if share is not None and (instance, share) in flights:
        return await asyncio.shield(flights[(instance, share)])

    async def locked():
        if background:
            if lock.locked() or waiting.get(instance):
                raise T3Busy("The controller is busy with another request")
            async with lock:
                return await hass.async_add_executor_job(job)
        waiting[instance] = waiting.get(instance, 0) + 1
        counted = True
        try:
            async with lock:
                waiting[instance] -= 1
                counted = False
                return await hass.async_add_executor_job(job)
        finally:
            if counted:
                waiting[instance] -= 1

    if share is None:
        return await locked()
    task = hass.async_create_task(locked())
    flights[(instance, share)] = task
    try:
        return await asyncio.shield(task)
    finally:
        if flights.get((instance, share)) is task and task.done():
            flights.pop((instance, share), None)


T3_ERRORS = (T3AccessError, T3Busy, t3000_bacnet.BacnetError, t3000_bacnet.UploadRefused, t3000_toolchain.ToolchainError, OSError)


PROGRAM_STATE_TTL_S = 10.0


@websocket_api.websocket_command({vol.Required("type"): "bas_wiresheet/t3_program_state", vol.Required("instance"): int,
                                  vol.Required("slot"): vol.All(int, vol.Range(min=1, max=16)), vol.Optional("background", default=False): bool})
@websocket_api.async_response
async def ws_t3_program_state(hass, connection, msg):
    """Read only. Timer and local-variable state of one program, for Live Monitoring; at most one read per 10 s."""
    instance, slot = msg["instance"], msg["slot"]
    cache = hass.data[DOMAIN].setdefault("t3_state_cache", {})
    hit = cache.get((instance, slot))
    if hit and time.time() - hit["read_at"] / 1000 < PROGRAM_STATE_TTL_S:
        connection.send_result(msg["id"], hit)
        return

    def read(client):
        if client.identify() != instance:
            raise t3000_bacnet.UploadRefused("Wrong controller at this address")
        status = t3000_bacnet.describe_status(client.read_point(slot - 1))
        code = client.read_code(slot - 1)
        used = t3000_bacnet.code_used_length(code)
        return {"program": slot, "on": status["on"], "used": used, "metadata": status["bytes"], "readback": readback.classify(status["bytes"], code),
                "sha256": hashlib.sha256(code[:used]).hexdigest() if used else None, "logic": t3000_import.logic_digest(code) if used else None,
                **t3000_import.program_state(code), "read_at": time.time() * 1000}

    try:
        cfg = _t3_require(hass, instance)
        result = await _t3_run(hass, instance, cfg, read, background=msg["background"], share=("state", slot))
    except T3Busy as err:
        if hit:
            connection.send_result(msg["id"], hit)  # the last reading (read_at tells its age)
            return
        connection.send_error(msg["id"], "busy", str(err))
        return
    except (*T3_ERRORS, IndexError, struct.error, t3000_import.Unsupported) as err:
        connection.send_error(msg["id"], "t3000", str(err))
        return
    cache[(instance, slot)] = result
    result["verification"] = await _observe(hass, instance, slot, {"on": result["on"], "logic": result["logic"], "used": result["used"], "metadata": result["metadata"],
                                                                   "inconsistent": result["readback"] == readback.INCONSISTENT, "source": "live_monitoring"})
    connection.send_result(msg["id"], result)


@websocket_api.websocket_command({vol.Required("type"): "bas_wiresheet/t3_point_write", vol.Required("device_id"): str,
                                  vol.Required("entity_id"): str, vol.Required("value"): vol.Coerce(float),
                                  vol.Optional("confirm", default=""): str})
@websocket_api.async_response
async def ws_t3_point_write(hass, connection, msg):
    """Write one value to a controller point through the BACnet integration's own entity.

    Restricted access: Test Sandbox points on virtual ports only. Full access: any writable point, physical outputs
    included, except points locked by the safety and commissioning patterns or the device's locked list.
    """
    if not _require_editor(hass, connection, msg):
        return
    conf = hass.data[DOMAIN]["conf"].get("t3000", {})
    try:
        data = t3000.list_points(hass, conf, msg["device_id"])
    except ValueError as err:
        connection.send_error(msg["id"], "not_found", str(err))
        return
    instance = data["device"]["instance"]
    row = next((r for r in data["points"] if r["entity_id"] == msg["entity_id"]), None)
    cfg = _t3_effective(hass, instance) or {}
    full = cfg.get("access") == "full"
    name = f"{row['category']}{row['index']}" if row else "?"
    domain = msg["entity_id"].split(".")[0]
    refuse = None
    free = _unrestricted(hass)
    if not free and not cfg.get("allow_point_writes"):
        refuse = f"Point writes are not enabled for device {instance} (allow_point_writes)"
    elif row is None:
        refuse = "This entity is not a point of the selected controller"
    elif row["protection"] == "locked":
        refuse = f"{name} is locked ({row['protection_reason']})"
    elif not full and row["protection"] != "sandbox":
        refuse = f"{name} is not a sandbox point"
    elif not full and row["port"] != "virtual":
        refuse = f"{name} is a {row['port']} port; only virtual points can be written"
    elif domain not in ("number", "switch"):
        refuse = f"{name} is read only in Home Assistant ({domain})"
    elif domain == "switch" and msg["value"] not in (0, 1):
        refuse = f"{name} is on/off: write 1 or 0"
    elif not -1000000 <= msg["value"] <= 1000000:
        refuse = "Value out of range"
    elif not _confirmed(hass, msg.get("confirm"), name):
        refuse = f"Type {name} to confirm"
    if refuse:
        connection.send_error(msg["id"], "not_allowed", refuse)
        return
    before = hass.states.get(msg["entity_id"])
    try:
        if domain == "switch":
            await hass.services.async_call("switch", "turn_on" if msg["value"] == 1 else "turn_off", {"entity_id": msg["entity_id"]}, blocking=True)
        else:
            await hass.services.async_call("number", "set_value", {"entity_id": msg["entity_id"], "value": msg["value"]}, blocking=True)
    except Exception as err:  # noqa: BLE001 - report the integration's own error to the operator
        await _repo(hass).add_audit({"by": _user_label(connection), "action": "point_write", "target": f"t3000:{instance}:{name}", "ok": False,
                                     "detail": f"{name} = {msg['value']:g} failed: {err}", "entity_id": msg["entity_id"]})
        connection.send_error(msg["id"], "write_failed", str(err))
        return
    _LOGGER.warning("BAS Wire Sheet: %s wrote %s = %s on device %s (was %s; %s port)", _user_label(connection), name, msg["value"],
                    instance, before.state if before else None, row["port"])
    await _repo(hass).add_audit({"by": _user_label(connection), "action": "point_write", "target": f"t3000:{instance}:{name}", "ok": True,
                                 "detail": f"{name} = {msg['value']:g} (was {before.state if before else '?'}; {row['port']} port)", "entity_id": msg["entity_id"]})
    after = hass.states.get(msg["entity_id"])
    connection.send_result(msg["id"], {"ok": True, "point": name, "requested": msg["value"], "port": row["port"],
                                       "state": after.state if after else None, "previous": before.state if before else None})


DISCOVERY_TTL_S = 300.0


@websocket_api.websocket_command({vol.Required("type"): "bas_wiresheet/t3_discover", vol.Optional("refresh", default=False): bool})
@websocket_api.async_response
async def ws_t3_discover(hass, connection, msg):
    """Who-Is on the BACnet network through the BACnet integration's client. Read only; cached for 5 minutes."""
    if not _require_editor(hass, connection, msg):
        return
    cache = hass.data[DOMAIN].get("t3_discovery")
    if not cache or msg["refresh"] and time.time() - cache["at"] / 1000 > 30 or time.time() - cache["at"] / 1000 > DISCOVERY_TTL_S:
        clients = (hass.data.get(t3000.BACNET_DOMAIN) or {}).get("_port_clients") or {}
        client = next((v.get("client") for v in clients.values() if isinstance(v, dict) and v.get("client")), None)
        if client is None or not hasattr(client, "discover_devices"):
            connection.send_error(msg["id"], "unavailable", "The BACnet integration does not offer discovery")
            return
        try:
            found = await client.discover_devices(timeout=5)
        except Exception as err:  # noqa: BLE001
            connection.send_error(msg["id"], "discovery_failed", str(err))
            return
        cache = {"at": time.time() * 1000, "devices": found}
        hass.data[DOMAIN]["t3_discovery"] = cache
    known = {d["instance"]: d for d in t3000.list_devices(hass, hass.data[DOMAIN]["conf"].get("t3000", {}), include_all=True)}
    routers = hass.data[DOMAIN]["conf"].get("t3000", {}).get("mstp_routers", {})
    cfg = hass.data[DOMAIN]["conf"].get("t3000", {}).get("devices", {})
    rows = []
    for d in cache["devices"]:
        inst = int(d.get("device_id"))
        k = known.get(inst)
        addr = str(d.get("address") or "")
        mm = re.fullmatch(r"(\d+):(\d+|0x[0-9a-fA-F]+)", addr)
        rows.append({"instance": inst, "name": d.get("device_name"), "address": addr or None, "vendor": d.get("vendor_name") or "",
                     "mstp_network": int(mm.group(1)) if mm else None, "mstp_mac": mm.group(2) if mm else None,
                     "router_configured": bool(mm and int(mm.group(1)) in routers),
                     "model": d.get("model_name") or "", "firmware": d.get("firmware_version") or "",
                     "temco": t3000.is_temco(d.get("vendor_name"), d.get("model_name")), "in_home_assistant": k is not None,
                     "ha_name": k["name"] if k else None, "configured": inst in cfg})
    for inst, k in known.items():
        if all(r["instance"] != inst for r in rows):
            rows.append({"instance": inst, "name": k["name"], "address": None, "vendor": k.get("manufacturer") or "", "model": k.get("reported_model") or "",
                         "firmware": k.get("sw_version") or "", "temco": "temco" in (k.get("manufacturer") or "").lower(), "in_home_assistant": True,
                         "ha_name": k["name"], "configured": inst in cfg, "not_answering": True})
    rows.sort(key=lambda r: r["instance"])
    connection.send_result(msg["id"], {"at": cache["at"], "devices": rows})


def _t3_target(instance: int, slot: int) -> str:
    return f"t3000:{instance}:{slot}"


@websocket_api.websocket_command({vol.Required("type"): "bas_wiresheet/sheet_access", vol.Required("sheet_id"): str,
                                  vol.Optional("editors"): [str]})
@websocket_api.async_response
async def ws_sheet_access(hass, connection, msg):
    """Read or set which users may change a sheet. Empty list: every editor."""
    repo = _repo(hass)
    try:
        repo.get(msg["sheet_id"])
    except RepoError as err:
        connection.send_error(msg["id"], "not_found", str(err))
        return
    users = [{"id": u.id, "name": u.name or u.id, "admin": u.is_admin} for u in await hass.auth.async_get_users()
             if u.is_active and not u.system_generated and _role(hass, u) == "editor"]
    if "editors" in msg:
        if not _require_editor(hass, connection, msg) or not _sheet_allowed(hass, connection, msg, msg["sheet_id"]):
            return
        known = {u["id"] for u in users}
        bad = [e for e in msg["editors"] if e not in known]
        if bad:
            connection.send_error(msg["id"], "invalid", "Only users with editor permission can be listed")
            return
        me = connection.user
        if msg["editors"] and me and not me.is_admin and me.id not in msg["editors"]:
            connection.send_error(msg["id"], "invalid", "Keep yourself in the list, or ask an administrator")
            return
        await repo.set_editors(msg["sheet_id"], msg["editors"], _user_label(connection))
        await repo.add_audit({"by": _user_label(connection), "action": "sheet_access", "target": None, "sheet": msg["sheet_id"], "ok": True,
                              "detail": f"Editors: {', '.join(msg['editors']) or 'every editor'}"})
    connection.send_result(msg["id"], {"editors": repo.editors_of(msg["sheet_id"]), "users": users})


@websocket_api.websocket_command({vol.Required("type"): "bas_wiresheet/delete_sheet", vol.Required("sheet_id"): str,
                                  vol.Optional("confirm", default=""): str})
@websocket_api.async_response
async def ws_delete_sheet(hass, connection, msg):
    if not _require_editor(hass, connection, msg):
        return
    if not _sheet_allowed(hass, connection, msg, msg["sheet_id"]):
        return
    if (msg.get("confirm") or "") != msg["sheet_id"]:
        connection.send_error(msg["id"], "confirm", "Deleting a sheet needs its id as confirmation")
        return
    try:
        await _repo(hass).delete(msg["sheet_id"])
    except RepoError as err:
        connection.send_error(msg["id"], "not_allowed", str(err))
        return
    await hass.data[DOMAIN]["exposures"].forget_sheet(msg["sheet_id"])
    runner = hass.data[DOMAIN].get("runner")
    if runner is not None:  # a deleted sheet leaves no sensors and no saved timers behind
        await runner.remove(msg["sheet_id"])
    connection.send_result(msg["id"], {"deleted": msg["sheet_id"]})


@websocket_api.websocket_command({vol.Required("type"): "bas_wiresheet/t3_program_list", vol.Required("instance"): int})
@websocket_api.async_response
async def ws_t3_program_list(hass, connection, msg):
    instance = msg["instance"]

    def read(client):
        if client.identify() != instance:
            raise t3000_bacnet.UploadRefused("Wrong controller at this address")
        return [{"program": i + 1, **t3000_bacnet.describe_status(client.read_point(i))} for i in range(16)]

    try:
        cfg = _t3_require(hass, instance)
        programs = await _t3_run(hass, instance, cfg, read)
    except T3_ERRORS as err:
        connection.send_error(msg["id"], "t3000", str(err))
        return
    states = _repo(hass).slot_states()
    for row in programs:
        row["verification"] = hass.data[DOMAIN]["watch"].verification(instance, row["program"], states.get(slots.target(instance, row["program"])))
    connection.send_result(msg["id"], {"programs": programs, "caps": _t3_caps(cfg)})


@websocket_api.websocket_command({vol.Required("type"): "bas_wiresheet/t3_slot_control", vol.Required("instance"): int,
                                  vol.Required("slot"): vol.All(int, vol.Range(min=1, max=16)), vol.Required("action"): vol.In(["start", "stop", "remove"]),
                                  vol.Optional("confirm", default=""): str})
@websocket_api.async_response
async def ws_t3_slot_control(hass, connection, msg):
    """Start, stop or remove whatever program is in a slot (not only one this panel loaded). Stop and remove need the
    typed confirmation."""
    if not _require_editor(hass, connection, msg):
        return
    instance, slot, action = msg["instance"], msg["slot"], msg["action"]
    if action != "start" and not _confirmed(hass, msg.get("confirm"), f"PROGRAM {slot}"):
        connection.send_error(msg["id"], "confirm", f"Type PROGRAM {slot} to confirm")
        return

    def run(client):
        if action == "start":
            code = client.read_code(slot - 1)
            used = t3000_bacnet.code_used_length(code)
            if not used:
                raise t3000_bacnet.UploadRefused(f"Program {slot} is empty")
            return t3000_bacnet.start_program(client, instance, slot, hashlib.sha256(code[:used]).hexdigest())
        if action == "stop":
            return t3000_bacnet.stop_program(client, instance, slot)
        return t3000_bacnet.remove_program(client, instance, slot, _code_lost(hass, instance, slot))

    result = await _program_action(hass, connection, msg, instance, slot, action, run)
    if result is not None:
        connection.send_result(msg["id"], result)


def _known_listings(watch, instance: int, progs: list) -> list[str]:
    """Listings of every program of a controller, to find VARs nobody uses. A slot whose code is missing counts with its
    last good copy: its variables are not free."""
    out = []
    for slot, (status, code) in enumerate(progs, start=1):
        if any(code):
            out.append(t3000_toolchain.decompile(code))
        elif status["bytes"]:
            good = watch.last_good(instance, slot)
            if not good:
                raise t3000_bacnet.UploadRefused(f"{readback.message(slot, status['bytes'])}. The variables it uses are not known")
            out.append(watch.with_listing(good)["listing"])
    return out


async def _observe(hass, instance: int, slot: int, seen: dict) -> dict:
    """Every read of a slot is recorded here, for the sheets and for Program Watch alike. Returns its verification."""
    repo, watch, tgt = _repo(hass), hass.data[DOMAIN]["watch"], slots.target(instance, slot)
    good = watch.last_good(instance, slot) if seen.get("inconsistent") else None
    await repo.note_slot_state(tgt, {**seen, **({"last_good": {k: good[k] for k in ("at", "logic", "used")}} if good else {})})
    if not seen.get("unknown"):
        await watch.observe(instance, slot, seen)
    return watch.verification(instance, slot, repo.slot_states().get(tgt))


def _slot_read(client, instance: int, slot: int) -> dict:
    """Read only: what the slot holds now (on/off, size, logic digest of the code)."""
    if client.identify() != instance:
        raise t3000_bacnet.UploadRefused("Wrong controller at this address")
    point = client.read_point(slot - 1)
    code = client.read_code(slot - 1)
    used = t3000_bacnet.code_used_length(code)
    size = t3000_bacnet.describe_status(point)["bytes"]
    return {"inconsistent": readback.classify(size, code) == readback.INCONSISTENT, "metadata": size,
            "on": t3000_bacnet.describe_status(point)["on"], "used": used, "logic": t3000_import.logic_digest(code) if used else None,
            "stable": t3000_bacnet.stable_status(point).hex()}


def _code_lost(hass, instance: int, slot: int) -> str | None:
    """Status image of a slot whose code a controlled check found missing every time, for readback.TTL_S."""
    hit = hass.data[DOMAIN].get("t3_code_lost", {}).get((instance, slot))
    return hit[1] if hit and time.monotonic() - hit[0] < readback.TTL_S else None


@websocket_api.websocket_command({vol.Required("type"): "bas_wiresheet/t3_readback_check", vol.Required("instance"): int,
                                  vol.Required("slot"): vol.All(int, vol.Range(min=1, max=16))})
@websocket_api.async_response
async def ws_t3_readback_check(hass, connection, msg):
    """Controlled retry of a doubtful read: size record and code read several times with a pause. Read only."""
    if not _require_editor(hass, connection, msg):
        return
    instance, slot = msg["instance"], msg["slot"]
    reads: list[dict] = []
    store, watch = hass.data[DOMAIN].setdefault("t3_code_lost", {}), hass.data[DOMAIN]["watch"]
    store.pop((instance, slot), None)  # an earlier answer does not outlive a check that fails now
    try:
        cfg = _t3_require(hass, instance)
        for n in range(readback.READS):
            if n:
                await asyncio.sleep(readback.PAUSE_S)
            reads.append(await _t3_run(hass, instance, cfg, lambda c: readback.read_once(c, instance, slot)))
    except T3_ERRORS as err:
        if not isinstance(err, T3AccessError):
            await watch.note_check(instance, slot, {"state": "communication_error", "metadata": None, "reads": len(reads), "message": str(err)[:200]})
        connection.send_error(msg["id"], "t3000", f"Read {len(reads) + 1} of {readback.READS} failed: {err}")
        return
    result = readback.verdict(reads)
    if result["state"] == readback.CODE_LOST:
        store[(instance, slot)] = (time.monotonic(), t3000_bacnet.stable_status(bytes.fromhex(reads[-1]["status_hex"])).hex())
    last = reads[-1]
    await watch.note_check(instance, slot, {"state": result["state"], "metadata": last["bytes"], "reads": len(reads), "message": result["message"]})
    check = await _observe(hass, instance, slot, {"on": last["on"], "logic": last["logic"], "used": last["used"], "metadata": last["bytes"], "source": "readback_check",
                                                  "inconsistent": result["state"] in (readback.INCONSISTENT, readback.CODE_LOST)
                                                  or (result["state"] == readback.UNSTABLE and any(r["state"] == readback.INCONSISTENT for r in reads))})
    await _repo(hass).add_audit({"by": _user_label(connection), "action": "readback_check", "target": slots.target(instance, slot),
                                 "ok": result["state"] == readback.POPULATED, "detail": result["message"]})
    connection.send_result(msg["id"], {**result, "instance": instance, "slot": slot, "valid_s": readback.TTL_S, "verification": check,
                                       "reads": [{k: v for k, v in r.items() if k != "status_hex"} for r in reads],
                                       "last_good": await watch.async_last_good_with_listing(instance, slot)})


RECONCILE_TTL_S = 300


@websocket_api.websocket_command({vol.Required("type"): "bas_wiresheet/t3_reconcile_preview", vol.Required("instance"): int,
                                  vol.Required("slot"): vol.All(int, vol.Range(min=1, max=16))})
@websocket_api.async_response
async def ws_t3_reconcile_preview(hass, connection, msg):
    """Read the slot and say which sheet's association to keep. Reads the controller only; changes nothing."""
    if not _require_editor(hass, connection, msg):
        return
    instance, slot = msg["instance"], msg["slot"]
    tgt = slots.target(instance, slot)
    try:
        cfg = _t3_require(hass, instance)
        state = await _t3_run(hass, instance, cfg, lambda c: _slot_read(c, instance, slot))
    except T3_ERRORS as err:
        connection.send_error(msg["id"], "t3000", str(err))
        return
    repo = _repo(hass)
    await _observe(hass, instance, slot, state)
    if state["inconsistent"]:  # an empty answer is not proof of an empty slot: no record is changed from it
        connection.send_error(msg["id"], "inconsistent_readback", readback.message(slot, state["metadata"]))
        return

    def logic_of(a):
        try:
            return _t3_loaded_logic(hass, a["sheet_id"], slots.latest_by_target(repo.get(a["sheet_id"]))[tgt])
        except (RepoError, KeyError):
            return None

    plan = await hass.async_add_executor_job(slots.reconcile_plan, repo.all_sheets(), tgt, state["logic"], logic_of)
    out = {**plan, "slot": {"on": state["on"], "used": state["used"], "empty": not state["used"]}}
    if plan["decision"] in ("keep_one", "confirm", "clear_uncertain"):
        token = secrets.token_urlsafe(18)
        hass.data[DOMAIN].setdefault("t3_reconcile", {})[token] = {
            "user": connection.user.id if connection.user else None, "expires": time.time() + RECONCILE_TTL_S, "instance": instance, "slot": slot,
            "target": tgt, "keep": plan["keep"], "supersede": plan["supersede"], "fingerprint": plan["fingerprint"],
            "slot_logic": state["logic"], "slot_stable": state["stable"], "decision": plan["decision"], "clear": plan.get("clear", [])}
        out["token"] = token
    connection.send_result(msg["id"], out)


@websocket_api.websocket_command({vol.Required("type"): "bas_wiresheet/t3_reconcile_apply", vol.Required("token"): str})
@websocket_api.async_response
async def ws_t3_reconcile_apply(hass, connection, msg):
    """Keep one association, mark the others Superseded. Checks the slot (read only) and the records again first.
    Changes the Wire Sheet records only: never writes, starts, stops, restores or erases a controller program."""
    if not _require_editor(hass, connection, msg):
        return
    p = hass.data[DOMAIN].setdefault("t3_reconcile", {}).pop(msg["token"], None)
    if not p or p["expires"] < time.time() or p["user"] != (connection.user.id if connection.user else None):
        connection.send_error(msg["id"], "plan_required", "Preview expired, already used or owned by another user; preview again")
        return
    try:
        cfg = _t3_require(hass, p["instance"])
        state = await _t3_run(hass, p["instance"], cfg, lambda c: _slot_read(c, p["instance"], p["slot"]))
    except T3_ERRORS as err:
        connection.send_error(msg["id"], "t3000", str(err))
        return
    if state["inconsistent"] or state["logic"] != p["slot_logic"] or state["stable"] != p["slot_stable"]:
        connection.send_error(msg["id"], "conflict", "The program in the slot changed since the preview; preview again")
        return
    repo = _repo(hass)
    by, done, cleared = _user_label(connection), [], []
    try:
        if p["supersede"]:
            done = await repo.supersede(p["target"], p["keep"], p["supersede"], p["fingerprint"], by,
                                        "Reconciled: the program in the slot matches another sheet")
        if p.get("decision") == "clear_uncertain":
            for sid in p["clear"]:
                last = slots.latest_by_target(repo.get(sid)).get(p["target"])
                if not last or last.get("status") != slots.UNCERTAIN:
                    raise RepoError("The records of this slot changed since the preview; preview again")
                await repo.record_deployment(sid, {**last, "status": "failed", "result": {"restored": False}, "verified": False,
                                                   "deployed_at": datetime.now(UTC).isoformat(), "by": by,
                                                   "error": "Reconciled: the slot does not hold this revision"})
                cleared.append(sid)
        elif p["keep"]:
            last = slots.latest_by_target(repo.get(p["keep"])).get(p["target"])
            if last and last.get("status") == slots.UNCERTAIN:
                await repo.record_deployment(p["keep"], {**last, "status": "running" if state["on"] else "loaded", "verified": True,
                                                         "transfer": "verified", "error": None, "deployed_at": datetime.now(UTC).isoformat(), "by": by})
    except RepoError as err:
        connection.send_error(msg["id"], "conflict", str(err))
        return
    await _observe(hass, p["instance"], p["slot"], state)
    await repo.add_audit({"by": by, "action": "reconcile", "target": p["target"], "ok": True,
                          "detail": (f"Not loaded: {', '.join(cleared)}" if cleared else f"Kept {p['keep']}; superseded {', '.join(done) or 'none'}")
                          + " (records only, controller not written)"})
    await hass.data[DOMAIN]["exposures"].refresh()
    connection.send_result(msg["id"], {"kept": p["keep"], "superseded": done, "cleared": cleared})


# ---------------- HVAC parameters exposed to Home Assistant ----------------

def _expose_meta(hass, sheet: dict) -> list[dict]:
    return exposure.exposures_of(sheet, load_catalog()["blocks"])


async def _read_vars(hass, instance: int, names: list[str], background: bool = False) -> dict[str, float | None]:
    if not names:
        return {}
    vals = await _t3_run(hass, instance, _t3_require(hass, instance),
                         lambda c: t3000_points.read_values(c, sorted(set(names))), background=background)
    return {k: (v or {}).get("value") for k, v in vals.items()}


@websocket_api.websocket_command({vol.Required("type"): "bas_wiresheet/t3_expose_status", vol.Required("sheet"): dict})
@websocket_api.async_response
async def ws_t3_expose_status(hass, connection, msg):
    """Read only. Each exposed parameter of the (draft) sheet: VAR, link status, current value from the controller and
    the Home Assistant entity it has or will get."""
    sheet = msg["sheet"]
    items = _expose_meta(hass, sheet)
    mgr = hass.data[DOMAIN]["exposures"]
    links = mgr.links
    values, err = {}, None
    inst = (sheet.get("t3000") or {}).get("device_instance")
    if items and inst is not None:
        try:
            # the operator opened the dialog: this read waits its turn (a background read would show blank values when busy)
            values = await _read_vars(hass, int(inst), [x["var"] for x in items if x["var"]])
        except (*T3_ERRORS, ValueError) as e:
            err = str(e)
    from homeassistant.helpers import entity_registry as er
    from homeassistant.util import slugify
    reg = er.async_get(hass)
    init = _repo(hass).initialized_vars()
    out = []
    for x in items:
        domain = "number" if x["mode"] == "adjustable" else "sensor"
        eid = reg.async_get_entity_id(domain, DOMAIN, f"bas_wiresheet_expose:{x['key']}") or f"{domain}.{slugify(exposure.entity_name(x))}"
        v = values.get(x["var"]) if x["var"] else None
        st = exposure.status_of(x, links, init, v)
        out.append({**x, "status": st, "status_text": exposure.STATUS_TEXT[st], "value": v, "entity_id": eid,
                    "protected": _var_protected(hass, x["instance"], x["var"]) if x["var"] else None})
    connection.send_result(msg["id"], {"items": out, "read_error": err})


@websocket_api.websocket_command({vol.Required("type"): "bas_wiresheet/t3_expose_assign", vol.Required("sheet"): dict,
                                  vol.Required("count"): vol.All(int, vol.Range(min=1, max=40))})
@websocket_api.async_response
async def ws_t3_expose_assign(hass, connection, msg):
    """Read only: free VARs for new exposures. Free = no program of the controller uses it (all 16 read now), not used by
    this sheet, not a work variable, not exposed by another sheet, not locked. The panel puts them in the draft."""
    if not _require_editor(hass, connection, msg):
        return
    sheet = msg["sheet"]
    inst = (sheet.get("t3000") or {}).get("device_instance")
    try:
        cfg = _t3_require(hass, inst)
        progs = await _t3_run(hass, inst, cfg, program_watch._read_all(inst))
        listings = await hass.async_add_executor_job(_known_listings, hass.data[DOMAIN]["watch"], inst, progs)
    except (*T3_ERRORS, IndexError, struct.error) as err:
        connection.send_error(msg["id"], "t3000", f"Could not read the controller programs to find free VARs: {err}")
        return
    free = t3000_import.free_vars(listings, sheet)
    try:
        work = set(t3000_basic.expand_points((sheet.get("t3000") or {}).get("work_vars") or []))
    except ValueError:
        work = set()
    taken = {m["var"] for m in _repo(hass).exposure_registry().values() if m.get("instance") == inst and m.get("var")}
    taken |= {x["var"] for x in _expose_meta(hass, sheet) if x["var"]}
    free = [v for v in free if v not in work and v not in taken and not _var_protected(hass, inst, v)]
    if len(free) < msg["count"]:
        connection.send_error(msg["id"], "no_free_vars", f"Only {len(free)} free VARs on controller {inst}")
        return
    connection.send_result(msg["id"], {"vars": free[: msg["count"]]})


@websocket_api.websocket_command({vol.Required("type"): "bas_wiresheet/t3_expose_init", vol.Required("sheet_id"): str,
                                  vol.Required("keys"): [str], vol.Optional("confirm", default=""): str})
@websocket_api.async_response
async def ws_t3_expose_init(hass, connection, msg):
    """Explicit action: write the design value into newly provisioned VARs of adjustable parameters (saved draft), with
    read-back. Refused for a VAR the loaded program already uses (adjust that one from its entity: its value is kept)."""
    if not _require_editor(hass, connection, msg) or not _sheet_allowed(hass, connection, msg, msg["sheet_id"]):
        return
    if not _confirmed(hass, msg.get("confirm"), "INITIALIZE"):
        connection.send_error(msg["id"], "confirm", "Type INITIALIZE to confirm")
        return
    repo = _repo(hass)
    try:
        draft = repo.get(msg["sheet_id"])["draft"]
    except RepoError as err:
        connection.send_error(msg["id"], "not_found", str(err))
        return
    items = {x["key"]: x for x in _expose_meta(hass, draft)}
    mgr = hass.data[DOMAIN]["exposures"]
    done, refused = [], []
    for k in msg["keys"]:
        x = items.get(k)
        if not x or x["mode"] != "adjustable" or not x["var"]:
            refused.append({"key": k, "reason": "Not an adjustable parameter with a VAR in the saved draft"}); continue
        if any(l["var"] == x["var"] and l["instance"] == x["instance"] for l in mgr.links.values()):
            refused.append({"key": k, "reason": f"{x['var']} is used by the program now loaded: its value is kept; adjust it from its entity"}); continue
        why = _var_protected(hass, x["instance"], x["var"]) or (None if exposure.in_range(x, x["design_value"]) else "design value outside the limits")
        if why:
            refused.append({"key": k, "reason": why}); continue
        inst, idx = int(x["instance"]), int(x["var"][3:])
        try:
            r = await _t3_run(hass, inst, _t3_require(hass, inst), lambda c, inst=inst, idx=idx, v=x["design_value"]: t3000_points.write_var_value(c, inst, idx, float(v)))
        except (*T3_ERRORS, ValueError) as err:
            refused.append({"key": k, "reason": str(err)}); continue
        await repo.note_initialized(inst, x["var"], r["after"], _user_label(connection))
        await repo.add_audit({"by": _user_label(connection), "action": "hvac_init", "target": f"t3000:{inst}:{x['var']}", "ok": True,
                              "detail": f"{exposure.entity_name(x)}: {x['var']} initialized to {r['after']} (read back)"})
        done.append({"key": k, "var": x["var"], "value": r["after"]})
    connection.send_result(msg["id"], {"initialized": done, "refused": refused})


@websocket_api.websocket_command({vol.Required("type"): "bas_wiresheet/t3_expose_set", vol.Required("key"): str, vol.Required("value"): vol.Coerce(float)})
@websocket_api.async_response
async def ws_t3_expose_set(hass, connection, msg):
    """Adjust from the panel: same checks as the entity (permission, active link, limits, relations), write + read back."""
    from homeassistant.exceptions import HomeAssistantError
    try:
        r = await hass.data[DOMAIN]["exposures"].set_value(msg["key"], msg["value"], connection.user.id if connection.user else None, by=_user_label(connection))
    except HomeAssistantError as err:
        connection.send_error(msg["id"], "refused", str(err))
        return
    connection.send_result(msg["id"], r)


@websocket_api.websocket_command({vol.Required("type"): "bas_wiresheet/t3_program_read", vol.Required("instance"): int,
                                  vol.Required("slot"): vol.All(int, vol.Range(min=1, max=16))})
@websocket_api.async_response
async def ws_t3_program_read(hass, connection, msg):
    instance, slot = msg["instance"], msg["slot"]

    def read(client):
        if client.identify() != instance:
            raise t3000_bacnet.UploadRefused("Wrong controller at this address")
        status = t3000_bacnet.describe_status(client.read_point(slot - 1))
        code = client.read_code(slot - 1)
        used = t3000_bacnet.code_used_length(code)
        listing = t3000_toolchain.decompile(code) if used else ""
        return {"program": slot, "status": status, "readback": readback.classify(status["bytes"], code), "used": used, "empty": not any(code),
                "sha256": hashlib.sha256(code[:used]).hexdigest() if used else None, "listing": listing,
                "listing_safe": _listing_is_safe(code, listing) if used else True,
                "logic": t3000_import.logic_digest(code) if used else None}

    try:
        cfg = _t3_require(hass, instance)
        result = await _t3_run(hass, instance, cfg, read)
    except T3_ERRORS as err:
        connection.send_error(msg["id"], "t3000", str(err))
        return
    state = {"on": result["status"]["on"], "logic": result["logic"], "used": result["used"], "metadata": result["status"]["bytes"]}
    result["verification"] = await _observe(hass, instance, slot, {**state, "inconsistent": result["readback"] == readback.INCONSISTENT})
    if result["readback"] == readback.INCONSISTENT:
        result["message"] = readback.message(slot, result["status"]["bytes"])
        result["last_good"] = await hass.data[DOMAIN]["watch"].async_last_good_with_listing(instance, slot)
    connection.send_result(msg["id"], result)


def _t3_point_texts(hass, instance: int) -> dict[str, str]:
    """Label, description and entity id of every point, so the safety and commissioning patterns can see what it is."""
    device = next((d for d in t3000.list_devices(hass, {}) if d["instance"] == instance), None)
    if not device:
        return {}
    conf = hass.data[DOMAIN]["conf"].get("t3000", {})
    return {f"{p['category']}{p['index']}": f"{p.get('label') or ''} {p.get('description') or ''} {p['entity_id']}"
            for p in t3000.list_points(hass, conf, device["device_id"])["points"]}


def _t3_labels(hass, instance: int) -> dict[str, str]:
    """Point labels Home Assistant already knows for this controller."""
    conf = hass.data[DOMAIN]["conf"].get("t3000", {})
    device = next((d for d in t3000.list_devices(hass, conf) if d["instance"] == instance), None)
    if not device:
        return {}
    out: dict[str, str] = {}
    for p in t3000.list_points(hass, conf, device["device_id"])["points"]:
        label = str(p.get("label") or "")
        name = f"{p['category']}{p['index']}"
        if label and not re.fullmatch(r"(IN|OUT|VAR|Object)\s*\d+", label, re.I):
            out[name] = label
    return out


async def _t3_store_import(hass, connection, code: bytes, instance: int, slot: int, title: str) -> dict:
    labels = _t3_labels(hass, instance)
    devcfg = t3000_policy.device_configs(hass.data[DOMAIN]["conf"].get("t3000", {})).get(instance)
    model = devcfg.model if devcfg else None
    repo = _repo(hass)
    existing = {s["id"] for s in repo.list()}
    base = f"t3-{instance}-prg{slot}"
    if title.lower() in repo.names():  # read again: the earlier sheet keeps its name
        title = project.copy_name(title, repo.names(), "Controller Original")
    sheet_id, n = base, 2
    while sheet_id in existing:
        sheet_id, n = f"{base}-{n}", n + 1

    def build():
        listing = t3000_toolchain.decompile(code)
        return t3000_import.code_to_sheet(code, listing, sheet_id=sheet_id, name=title, instance=instance, slot=slot, labels=labels,
                                          faceplates=True, model=model), listing

    result, listing = await hass.async_add_executor_job(build)
    if result["report"]["too_large"]:
        raise t3000_bacnet.UploadRefused("This program is too large to show as a wire sheet")
    await repo.save_draft(result["sheet"], _user_label(connection), create_only=True)
    return {"sheet_id": sheet_id, "report": result["report"], "listing": listing}


@websocket_api.websocket_command({vol.Required("type"): "bas_wiresheet/t3_program_to_sheet", vol.Required("instance"): int,
                                  vol.Required("slot"): vol.All(int, vol.Range(min=1, max=16))})
@websocket_api.async_response
async def ws_t3_program_to_sheet(hass, connection, msg):
    """Read a program from the controller and create a documentation sheet. Nothing is written to the controller."""
    if not _require_editor(hass, connection, msg):
        return
    instance, slot = msg["instance"], msg["slot"]

    def read(client):
        if client.identify() != instance:
            raise t3000_bacnet.UploadRefused("Wrong controller at this address")
        return client.read_point(slot - 1), client.read_code(slot - 1)

    try:
        cfg = _t3_require(hass, instance)
        point, code = await _t3_run(hass, instance, cfg, read)
        if not any(code):
            raise t3000_bacnet.UploadRefused(f"Program {slot} is empty")
        status = t3000_bacnet.describe_status(point)
        title = f"{instance} PRG{slot}" + (f" {status['description']}" if status["description"] else "")
        connection.send_result(msg["id"], await _t3_store_import(hass, connection, code, instance, slot, title))
    except (*T3_ERRORS, ValueError, RepoError) as err:
        connection.send_error(msg["id"], "t3000", str(err))


@websocket_api.websocket_command({vol.Required("type"): "bas_wiresheet/t3_prog_file", vol.Required("data"): str, vol.Required("instance"): int,
                                  vol.Optional("slot"): vol.All(int, vol.Range(min=1, max=16))})
@websocket_api.async_response
async def ws_t3_prog_file(hass, connection, msg):
    """A saved T3000 .prog file: list its programs, or create a documentation sheet from one. No controller traffic."""
    if not _require_editor(hass, connection, msg):
        return
    try:
        data = base64.b64decode(msg["data"], validate=True)
        programs = t3000_import.parse_prog_file(data)
        if "slot" not in msg:
            connection.send_result(msg["id"], {"programs": [{k: v for k, v in p.items() if k != "code"} for p in programs]})
            return
        p = programs[msg["slot"] - 1]
        if p["empty"]:
            raise ValueError(f"Program {msg['slot']} is empty")
        title = f"{msg['instance']} PRG{msg['slot']}" + (f" {p['description']}" if p["description"] else "") + " (file)"
        connection.send_result(msg["id"], await _t3_store_import(hass, connection, p["code"], msg["instance"], msg["slot"], title))
    except (binascii.Error, ValueError, RepoError, t3000_toolchain.ToolchainError, t3000_bacnet.UploadRefused) as err:
        connection.send_error(msg["id"], "t3000", str(err))


def _listing_is_safe(code: bytes, listing: str) -> bool:
    """T3000's listing can lose grouping: editing is only safe when it compiles back to the same logic."""
    try:
        return t3000_import.logic_digest(t3000_toolchain.compile_source(listing)) == t3000_import.logic_digest(code)
    except t3000_toolchain.ToolchainError:
        return False


def _site_locked(text: str) -> str | None:
    """Name of the configured locked equipment (t3000: locked_equipment) this text refers to, if any."""
    return t3000_policy.site_match(text)


def _t3_review_change(old: bytes, source: str, guard, status: dict | None = None, allow_physical: bool = False,
                      unrestricted: bool = False) -> dict:
    """Compile an edited program and decide whether it may replace the current one. Runs in the executor."""
    old_listing = t3000_toolchain.decompile(old)
    identity = " ".join(str((status or {}).get(k, "")) for k in ("description", "label"))
    hit = _site_locked(identity) or _site_locked(old_listing) or _site_locked(source)
    warnings: list[str] = []
    if hit:
        raise t3000_bacnet.UploadRefused(f"This program belongs to locked equipment ({hit}): its logic is locked")
    if not _listing_is_safe(old, old_listing):
        raise t3000_bacnet.UploadRefused("T3000's listing of this program does not compile back to the same logic, so it cannot be edited safely")
    text = source.replace("\r\n", "\n").strip().upper().replace("\n", "\r\n") + "\r\n"
    try:
        text.encode("ascii")
    except UnicodeEncodeError as err:
        raise t3000_bacnet.UploadRefused("The program can only contain plain ASCII characters") from err
    code = t3000_toolchain.compile_source(text)
    listing = t3000_toolchain.decompile(code)
    if t3000_import.logic_digest(t3000_toolchain.compile_source(listing)) != t3000_import.logic_digest(code):
        msg_ = "T3000's listing of the new code changes its logic (grouping in AND/OR or a divisor). Use an intermediate variable"
        if not unrestricted:
            raise t3000_bacnet.UploadRefused(msg_)
        warnings.append(msg_ + ": if this program is opened and saved in T3000, its logic changes")
    before, after = t3000_import.program_targets(old, old_listing), t3000_import.program_targets(code, listing)
    known = {re.sub(r"^\d+\s*", "", l).strip() for l in old_listing.splitlines()}
    unknown = [l for l in after["unknown"] if l not in known]
    if unknown:  # a line that cannot be told could write a locked point
        raise t3000_bacnet.UploadRefused("Cannot verify what this new line writes: " + unknown[0])
    added = sorted(set(after["targets"]) - set(before["targets"]))
    for point in added:
        parsed = t3000_basic.parse_point(point)
        allowed, reason = guard(*parsed) if parsed else (False, "unknown point")
        if not allowed:
            raise t3000_bacnet.UploadRefused(f"The new code would write {point}: {reason}")
    if not allow_physical and not unrestricted:
        for point in after["targets"]:
            parsed = t3000_basic.parse_point(point)
            allowed, reason = guard(*parsed) if parsed else (False, "unknown point")
            if not allowed:
                raise t3000_bacnet.UploadRefused(f"This program writes {point} ({reason}). Editing it needs allow_editing_physical_outputs for this controller")
    diff = [l for l in difflib.unified_diff(old_listing.splitlines(), listing.splitlines(), "current", "new", lineterm="", n=1)][2:]
    return {"code": code, "listing": listing, "diff": diff, "added_writes": added,
            "removed_writes": sorted(set(before["targets"]) - set(after["targets"])), "writes": after["targets"], "changed": t3000_import.logic_digest(code) != t3000_import.logic_digest(old),
            "warnings": warnings}


@websocket_api.websocket_command({vol.Required("type"): "bas_wiresheet/t3_code_check", vol.Required("instance"): int,
                                  vol.Required("slot"): vol.All(int, vol.Range(min=1, max=16)), vol.Required("source"): vol.All(str, vol.Length(min=1, max=20000))})
@websocket_api.async_response
async def ws_t3_code_check(hass, connection, msg):
    """Compile an edited program and compare it with the controller. Reads only."""
    if not _require_editor(hass, connection, msg):
        return
    instance, slot = msg["instance"], msg["slot"]
    try:
        cfg = _t3_require(hass, instance, slot)
        guard = _t3_guard(hass, instance)
        locks = _lock_check(hass, instance, slot, None, "start")

        def check(client):
            if client.identify() != instance:
                raise t3000_bacnet.UploadRefused("Wrong controller at this address")
            locks(client)
            current = client.read_code(slot - 1)
            if not t3000_bacnet.code_used_length(current):
                size = t3000_bacnet.describe_status(client.read_point(slot - 1))["bytes"]
                if size:
                    raise t3000_bacnet.UploadRefused(f"{readback.message(slot, size)}. Use Recover Last Good Program")
                raise t3000_bacnet.UploadRefused(f"Program {slot} is empty; use a T3000 sheet and Load Program")
            status = t3000_bacnet.describe_status(client.read_point(slot - 1))
            review = _t3_review_change(current, msg["source"], guard, status, cfg.get("allow_editing_physical_outputs", False),
                                       unrestricted=_unrestricted(hass))
            if not review["changed"]:
                return review, None, None
            plan, backup = t3000_bacnet.plan_replace(client, instance, slot, cfg["program_write_slots"], review["code"], t3000_import.logic_digest)
            return review, plan, backup

        review, plan, backup = await _t3_run(hass, instance, cfg, check)
    except T3_ERRORS as err:
        connection.send_error(msg["id"], "t3000", str(err))
        return
    out = {k: review[k] for k in ("diff", "added_writes", "removed_writes", "writes", "changed", "listing")}
    out["new_bytes"] = len(review["code"])
    if plan:
        token = secrets.token_urlsafe(18)
        hass.data[DOMAIN].setdefault("t3_replace", {})[token] = {
            "user": connection.user.id if connection.user else None, "expires": time.time() + PREVIEW_TTL_S, "plan": plan,
            "code": review["code"], "backup": backup, "instance": instance, "slot": slot, "source": msg["source"]}
        out.update({"token": token, "running": plan.was_on, "expires_in_s": PREVIEW_TTL_S})
    connection.send_result(msg["id"], out)


@websocket_api.websocket_command({vol.Required("type"): "bas_wiresheet/t3_code_apply", vol.Required("token"): str, vol.Optional("confirm", default=""): str})
@websocket_api.async_response
async def ws_t3_code_apply(hass, connection, msg):
    """Replace a program on the controller. The previous version is stored first; access and locks are checked again."""
    if not _require_editor(hass, connection, msg):
        return
    plans = hass.data[DOMAIN].setdefault("t3_replace", {})
    p = plans.get(msg["token"])
    if not p or p["expires"] < time.time() or p["user"] != (connection.user.id if connection.user else None):
        plans.pop(msg["token"], None)
        connection.send_error(msg["id"], "plan_required", "Check expired, already used or owned by another user; check again")
        return
    expected = f"PROGRAM {p['slot']}"
    if not _confirmed(hass, msg.get("confirm"), expected):
        connection.send_error(msg["id"], "confirm", f"Type {expected} to confirm")
        return
    plans.pop(msg["token"], None)
    instance, slot = p["instance"], p["slot"]
    try:
        cfg = _t3_require(hass, instance, slot)
        guard = _t3_guard(hass, instance)
        locks = _lock_check(hass, instance, slot, p["code"])

        def apply(client):
            locks(client)
            review = _t3_review_change(p["backup"], p["source"], guard, t3000_bacnet.describe_status(client.read_point(slot - 1)),
                                       cfg.get("allow_editing_physical_outputs", False), unrestricted=_unrestricted(hass))
            if review["code"] != p["code"]:
                raise t3000_bacnet.UploadRefused("Permissions or settings changed after the check; check again")
            return t3000_bacnet.apply_replace(client, p["plan"], p["code"], p["backup"], p["plan"].token, t3000_import.logic_digest)
    except T3_ERRORS as err:
        connection.send_error(msg["id"], "t3000", str(err))
        return
    res = await _transfer(hass, connection, msg, cfg, apply, instance=instance, slot=slot, sheet_id=None, rev=None, content=None,
                          sha=hashlib.sha256(p["code"]).hexdigest(), logic=t3000_import.logic_digest(p["code"]), used=len(p["code"]),
                          previous=p["backup"], previous_status=p["plan"].old_status, keep_program_backup=True, start_requested=False,
                          action="code_update", by=_user_label(connection))
    if res is not None:
        connection.send_result(msg["id"], {**res, "backups": len(_repo(hass).program_backups(_t3_target(instance, slot)))})


@websocket_api.websocket_command({vol.Required("type"): "bas_wiresheet/t3_code_restore", vol.Required("instance"): int,
                                  vol.Required("slot"): vol.All(int, vol.Range(min=1, max=16)), vol.Optional("confirm", default=""): str})
@websocket_api.async_response
async def ws_t3_code_restore(hass, connection, msg):
    """Put back the version stored before the last update."""
    if not _require_editor(hass, connection, msg):
        return
    instance, slot = msg["instance"], msg["slot"]
    if not _confirmed(hass, msg.get("confirm"), f"PROGRAM {slot}"):
        connection.send_error(msg["id"], "confirm", f"Type PROGRAM {slot} to confirm")
        return
    target = _t3_target(instance, slot)
    repo = _repo(hass)
    saved = repo.program_backups(target)
    if not saved:
        connection.send_error(msg["id"], "no_backup", "No stored version for this program")
        return
    used_backup = saved[-1]
    image = bytes.fromhex(used_backup["code_hex"])
    code = image[:t3000_bacnet.code_used_length(image)]
    try:
        cfg = _t3_require(hass, instance, slot)
        locks = _lock_check(hass, instance, slot, code)

        def plan_(client):
            locks(client)
            return t3000_bacnet.plan_replace(client, instance, slot, cfg["program_write_slots"], code, t3000_import.logic_digest)

        plan, current = await _t3_run(hass, instance, cfg, plan_)
    except T3_ERRORS as err:
        connection.send_error(msg["id"], "t3000", str(err))
        return
    res = await _transfer(hass, connection, msg, cfg,
                          lambda c: t3000_bacnet.apply_replace(c, plan, code, current, plan.token, t3000_import.logic_digest),
                          instance=instance, slot=slot, sheet_id=None, rev=None, content=None, sha=hashlib.sha256(code).hexdigest(),
                          logic=t3000_import.logic_digest(code), used=len(code), previous=current, previous_status=plan.old_status,
                          keep_program_backup=False, start_requested=False, action="code_restore", by=_user_label(connection))
    if res is None:
        return
    if res["ok"]:
        if used_backup.get("id"):
            await repo.drop_program_backup(target, used_backup["id"])
        else:
            await repo.pop_program_backup(target)  # stored by an earlier version (no id)
    elif res["needs_reconcile"]:  # keep both: the version being restored and the one that was on the controller
        await repo.add_program_backup(target, {"saved_at": datetime.now(UTC).isoformat(), "by": _user_label(connection),
                                               "code_hex": current.hex(), "status_hex": plan.old_status})
    connection.send_result(msg["id"], {**res, "backups": len(repo.program_backups(target))})


@websocket_api.websocket_command({vol.Required("type"): "bas_wiresheet/t3_upload_plan", vol.Required("sheet_id"): str,
                                  vol.Required("revision"): int, vol.Optional("allow_replace", default=False): bool})
@websocket_api.async_response
async def ws_t3_upload_plan(hass, connection, msg):
    """Read-only on the controller. Uses an immutable revision, never the draft."""
    if not _require_editor(hass, connection, msg):
        return
    if not _sheet_allowed(hass, connection, msg, msg["sheet_id"]):
        return
    try:
        sheet = _repo(hass).get_revision(msg["sheet_id"], msg["revision"])["sheet"]
    except RepoError as err:
        connection.send_error(msg["id"], "not_found", str(err))
        return
    if sheet.get("mode") != "t3000" or has_errors(validate_sheet(sheet, known_entities=_known_entities(hass))):
        connection.send_error(msg["id"], "invalid", "Revision is not a valid T3000 program sheet")
        return
    if sheet["t3000"].get("imported"):
        connection.send_error(msg["id"], "invalid", "This sheet documents an existing controller program and cannot be loaded")
        return
    instance, slot = sheet["t3000"]["device_instance"], sheet["t3000"]["program_slot"]
    try:
        cfg = _t3_require(hass, instance, slot)
        devices = hass.data[DOMAIN]["conf"].get("t3000", {}).get("devices", {})
        await _t3_fill_panel(hass, sheet)
        built = await hass.async_add_executor_job(_t3_compile, sheet, devices, _t3_guard(hass, instance), _mapping_issues(hass, sheet), _t3_origins(hass, sheet))
        if "code_hex" not in built:
            raise t3000_bacnet.UploadRefused("; ".join(i["message"] for i in built["issues"] if i["severity"] == "error"))
        code = bytes.fromhex(built["code_hex"])
        plan, backup = await _t3_run(hass, instance, cfg, lambda c: t3000_bacnet.plan_upload(
            c, instance, slot, cfg["program_write_slots"], code, allow_replace=msg["allow_replace"]))
    except T3_ERRORS as err:
        connection.send_error(msg["id"], "t3000", str(err))
        return
    token = secrets.token_urlsafe(18)
    hass.data[DOMAIN].setdefault("t3_plans", {})[token] = {
        "user": connection.user.id if connection.user else None, "expires": time.time() + PREVIEW_TTL_S, "plan": plan, "code": code,
        "backup": backup, "sheet_id": msg["sheet_id"], "rev": msg["revision"], "instance": instance, "slot": slot}
    connection.send_result(msg["id"], {
        "token": token, "instance": instance, "program": slot, "revision": msg["revision"], "new_bytes": plan.new_length, "existing_bytes": plan.old_used,
        "currently_on": bool(bytes.fromhex(plan.old_status)[t3000_bacnet.ON_OFF_OFFSET]), "sha256": plan.new_sha,
        "writes": built["writes"], "reads": built["reads"], "work_vars": built["work_vars"], "listing": built["listing"], "expires_in_s": PREVIEW_TTL_S})


# ---------------- Send to Controller: one check, one confirmation ----------------
# Saves a revision when the draft has changes, compiles it, compares with what the controller holds and prepares either a
# first load (empty program) or a replacement (existing program, running or not). Apply writes, verifies, keeps a backup
# of the previous program (Restore in Programs) and starts the program when asked.

async def _t3_send_prepare(hass, sheet: dict):
    """Compile a T3000 sheet and read its slot (read only). Returns (built, code, kind, plan, backup, old_listing, running)."""
    instance, slot = sheet["t3000"]["device_instance"], sheet["t3000"]["program_slot"]
    cfg = _t3_require(hass, instance, slot)
    devices = hass.data[DOMAIN]["conf"].get("t3000", {}).get("devices", {})
    await _t3_fill_panel(hass, sheet)
    built = await hass.async_add_executor_job(_t3_compile, sheet, devices, _t3_guard(hass, instance), _mapping_issues(hass, sheet), _t3_origins(hass, sheet))
    if "code_hex" not in built:
        raise t3000_bacnet.UploadRefused("; ".join(i["message"] for i in built["issues"] if i["severity"] == "error"))
    code = bytes.fromhex(built["code_hex"])

    locks = _lock_check(hass, instance, slot, code)

    def check(client):
        if client.identify() != instance:
            raise t3000_bacnet.UploadRefused("Wrong controller at this address")
        locks(client)
        current = client.read_code(slot - 1)
        used = t3000_bacnet.code_used_length(current)
        old_listing = t3000_toolchain.decompile(current[:used]) if used else ""
        if used:
            plan, backup = t3000_bacnet.plan_replace(client, instance, slot, cfg["program_write_slots"], code, t3000_import.logic_digest)
            return "replace", plan, backup, old_listing, plan.was_on
        plan, backup = t3000_bacnet.plan_upload(client, instance, slot, cfg["program_write_slots"], code, allow_replace=True,
                                                code_lost=_code_lost(hass, instance, slot))
        return "load", plan, backup, old_listing, False

    kind, plan, backup, old_listing, running = await _t3_run(hass, instance, cfg, check)
    return built, code, kind, plan, backup, old_listing, running


def _lost_confirm(kind: str, plan, slot: int) -> str | None:
    """Text to type when the slot reports a program whose code is missing: it is replaced knowingly or not at all."""
    status = bytes.fromhex(plan.old_status)
    return f"REPLACE PROGRAM {slot}" if kind == "load" and t3000_bacnet.describe_status(status)["bytes"] and not plan.old_used else None


def _same_content(a: dict, b: dict) -> bool:
    strip = lambda x: {k: v for k, v in x.items() if k != "revision"}  # noqa: E731
    return json.dumps(strip(a), sort_keys=True) == json.dumps(strip(b), sort_keys=True)


@websocket_api.websocket_command({vol.Required("type"): "bas_wiresheet/t3_send_preview", vol.Required("sheet"): dict,
                                  vol.Optional("expected_version"): vol.Any(None, vol.All(int, vol.Range(min=0)))})
@websocket_api.async_response
async def ws_t3_send_preview(hass, connection, msg):
    """Send to Controller, first step: compile the local draft as it is and read the slot. Saves nothing, creates no
    revision and writes nothing to the controller; opening and cancelling it leaves everything as it was."""
    sheet = copy.deepcopy(msg["sheet"])
    if not _require_editor(hass, connection, msg) or not _sheet_allowed(hass, connection, msg, sheet.get("id")):
        return
    err = _check_sheet_shape(sheet)
    if err or sheet.get("mode") != "t3000":
        connection.send_error(msg["id"], "invalid", err or "Only T3000 program sheets can be sent to a controller")
        return
    if (sheet.get("t3000") or {}).get("imported"):
        connection.send_error(msg["id"], "invalid", "This sheet documents an existing controller program and cannot be sent")
        return
    repo = _repo(hass)
    try:
        repo.check_draft_version(sheet["id"], msg.get("expected_version"))
        rec = repo.get(sheet["id"])
    except DraftConflict as e:
        connection.send_error(msg["id"], "draft_conflict", str(e))
        return
    except RepoError as e:
        connection.send_error(msg["id"], "invalid", str(e))
        return
    if has_errors(validate_sheet(sheet, known_entities=_known_entities(hass))):
        connection.send_error(msg["id"], "invalid", "Fix the validation errors before sending")
        return
    instance, slot = sheet["t3000"]["device_instance"], sheet["t3000"]["program_slot"]
    try:
        built, code, kind, plan, backup, old_listing, running = await _t3_send_prepare(hass, sheet)
    except (*T3_ERRORS, t3000_toolchain.ToolchainError) as err:
        connection.send_error(msg["id"], "t3000", str(err))
        return
    # exposed HVAC parameters: the program will read these VARs at once, so each must already hold a valid value
    exp = _expose_meta(hass, sheet)
    adj = [x for x in exp if x["mode"] == "adjustable" and x["var"]]
    try:
        vals = await _read_vars(hass, instance, [x["var"] for x in adj])
    except (*T3_ERRORS, ValueError) as err:
        connection.send_error(msg["id"], "t3000", f"Could not read the exposed VARs: {err}")
        return
    bad = [x for x in adj if not exposure.in_range(x, vals.get(x["var"]))]
    if bad:
        connection.send_error(msg["id"], "expose_init", "Initialize these VARs before sending (Expose to Home Assistant > Initialize): " + "; ".join(
            f"{x['var']} ({x['param_label']}) holds {vals.get(x['var'])}, outside {x['min']}-{x['max']} {x['unit']}".rstrip() for x in bad))
        return
    exposures_out = [{"var": x["var"], "param": x["param_label"], "block": x["block_label"], "mode": x["mode"], "value": vals.get(x["var"])} for x in exp if x["var"]]
    pending = [f"{x['block_label']} {x['param_label']}" for x in exp if not x["var"]]
    latest = rec["revisions"][-1] if rec["revisions"] else None
    reuse = latest["rev"] if latest and _same_content(latest["sheet"], sheet) else None
    same = kind == "replace" and plan.old_digest == t3000_import.logic_digest(code)
    diff = list(difflib.unified_diff(old_listing.splitlines(), built["listing"].splitlines(), "controller", "sheet", lineterm="", n=1))
    token = secrets.token_urlsafe(18)
    hass.data[DOMAIN].setdefault("t3_send", {})[token] = {
        "user": connection.user.id if connection.user else None, "expires": time.time() + PREVIEW_TTL_S, "kind": kind, "plan": plan, "code": code,
        "backup": backup, "sheet_id": sheet["id"], "rev": reuse, "instance": instance, "slot": slot,
        "preview": True, "sheet": sheet,
        # bound to the stored draft as it is now, also for a caller that does not track versions
        "expected_version": msg.get("expected_version") if msg.get("expected_version") is not None else rec.get("draft_version", 0)}
    connection.send_result(msg["id"], {
        "token": token, "kind": kind, "same": same, "running": running, "committed": False, "revision": reuse, "new_revision": reuse is None,
        "instance": instance, "program": slot, "new_bytes": len(code), "writes": built["writes"], "reads": built["reads"],
        "modbus_reads": built.get("modbus_reads", []), "panel": built.get("panel"), "listing": built["listing"], "diff": diff,
        "draft_version": rec.get("draft_version", 0), "expires_in_s": PREVIEW_TTL_S, "confirm": _lost_confirm(kind, plan, slot), "exposures": exposures_out, "exposures_pending": pending,
        "warnings": [i["message"] for i in built.get("issues", []) if i["severity"] == "warning"]})


@websocket_api.websocket_command({vol.Required("type"): "bas_wiresheet/t3_send_check", vol.Required("sheet_id"): str})
@websocket_api.async_response
async def ws_t3_send_check(hass, connection, msg):
    if not _require_editor(hass, connection, msg):
        return
    if not _sheet_allowed(hass, connection, msg, msg["sheet_id"]):
        return
    repo = _repo(hass)
    try:
        rec = repo.get(msg["sheet_id"])
        committed = False
        if rec.get("draft_dirty") or not rec["revisions"]:
            await repo.commit(msg["sheet_id"], _user_label(connection), "Sent to controller", _known_entities(hass))
            committed = True
        rev = repo.get(msg["sheet_id"])["revisions"][-1]
        sheet = copy.deepcopy(rev["sheet"])
    except RepoError as err:
        connection.send_error(msg["id"], "invalid", str(err))
        return
    if sheet.get("mode") != "t3000":
        connection.send_error(msg["id"], "invalid", "Only T3000 program sheets can be sent to a controller")
        return
    if (sheet.get("t3000") or {}).get("imported"):
        connection.send_error(msg["id"], "invalid", "This sheet documents an existing controller program and cannot be sent")
        return
    instance, slot = sheet["t3000"]["device_instance"], sheet["t3000"]["program_slot"]
    try:
        built, code, kind, plan, backup, old_listing, running = await _t3_send_prepare(hass, sheet)
    except (*T3_ERRORS, t3000_toolchain.ToolchainError) as err:
        connection.send_error(msg["id"], "t3000", str(err))
        return
    same = kind == "replace" and plan.old_digest == t3000_import.logic_digest(code)
    diff = list(difflib.unified_diff(old_listing.splitlines(), built["listing"].splitlines(), "controller", "sheet", lineterm="", n=1))
    token = secrets.token_urlsafe(18)
    hass.data[DOMAIN].setdefault("t3_send", {})[token] = {
        "user": connection.user.id if connection.user else None, "expires": time.time() + PREVIEW_TTL_S, "kind": kind, "plan": plan, "code": code,
        "backup": backup, "sheet_id": msg["sheet_id"], "rev": rev["rev"], "instance": instance, "slot": slot}
    connection.send_result(msg["id"], {
        "token": token, "kind": kind, "same": same, "running": running, "committed": committed, "revision": rev["rev"], "instance": instance,
        "program": slot, "new_bytes": len(code), "writes": built["writes"], "reads": built["reads"], "modbus_reads": built.get("modbus_reads", []),
        "panel": built.get("panel"), "listing": built["listing"], "diff": diff, "expires_in_s": PREVIEW_TTL_S, "confirm": _lost_confirm(kind, plan, slot)})


@websocket_api.websocket_command({vol.Required("type"): "bas_wiresheet/t3_send_apply", vol.Required("token"): str,
                                  vol.Optional("start", default=True): bool, vol.Optional("sheet"): dict, vol.Optional("confirm", default=""): str})
@websocket_api.async_response
async def ws_t3_send_apply(hass, connection, msg):
    """Write what was reviewed. Permissions, destination, draft and locks are checked again now; anything that changed
    since the preview asks for a new one and writes nothing."""
    if not _require_editor(hass, connection, msg):
        return
    plans = hass.data[DOMAIN].setdefault("t3_send", {})
    p = plans.pop(msg["token"], None)
    if not p or p["expires"] < time.time() or p["user"] != (connection.user.id if connection.user else None):
        connection.send_error(msg["id"], "plan_required", "Check expired, already used or owned by another user; send again")
        return
    if not _sheet_allowed(hass, connection, msg, p["sheet_id"]):
        return
    need = _lost_confirm(p["kind"], p["plan"], p["slot"])
    if need and msg["confirm"].strip() != need:
        connection.send_error(msg["id"], "confirm", f"The code of program {p['slot']} is missing in the controller. An operator must type {need} in Send to Controller to replace it")
        return
    repo = _repo(hass)

    def stale(why: str) -> None:
        connection.send_error(msg["id"], "preview_stale", f"{why}; preview again")

    try:
        rec = repo.get(p["sheet_id"])
    except RepoError as e:
        connection.send_error(msg["id"], "not_found", str(e))
        return
    if p.get("preview"):
        # the plan is bound to the exact content reviewed and to the draft version it came from
        if "sheet" not in msg or not _same_content(msg["sheet"], p["sheet"]):
            stale("The sheet changed after the preview")
            return
        try:
            repo.check_draft_version(p["sheet_id"], p["expected_version"])
        except DraftConflict:
            stale("The draft was saved elsewhere after the preview")
            return
        content = p["sheet"]
    else:
        latest = rec["revisions"][-1] if rec["revisions"] else None
        if not latest or latest["rev"] != p["rev"] or rec.get("draft_dirty"):
            stale("The sheet changed after the check")
            return
        content = latest["sheet"]
    instance, slot = p["instance"], p["slot"]
    content = copy.deepcopy(content)
    try:
        cfg = _t3_require(hass, instance, slot)  # permissions and slot access as they are now
        await _t3_fill_panel(hass, content)
        built = await hass.async_add_executor_job(_t3_compile, content, hass.data[DOMAIN]["conf"].get("t3000", {}).get("devices", {}),
                                                  _t3_guard(hass, instance), _mapping_issues(hass, content), _t3_origins(hass, content))
        if built.get("code_hex") != p["code"].hex():
            reasons = "; ".join(i["message"] for i in built.get("issues", []) if i["severity"] == "error")
            stale(reasons or "Permissions, locks or settings changed after the preview")
            return
        locks = _lock_check(hass, instance, slot, p["code"])
        adj = [x for x in _expose_meta(hass, content) if x["mode"] == "adjustable" and x["var"]]
        vals = await _read_vars(hass, instance, [x["var"] for x in adj])
        if any(not exposure.in_range(x, vals.get(x["var"])) for x in adj):
            stale("An exposed VAR no longer holds a valid value")
            return
    except (*T3_ERRORS, ValueError) as err:
        connection.send_error(msg["id"], "t3000", str(err))
        return
    logic = t3000_import.logic_digest(p["code"])
    sha = hashlib.sha256(p["code"]).hexdigest()

    def send(client):
        locks(client)
        if p["kind"] == "replace":
            result = t3000_bacnet.apply_replace(client, p["plan"], p["code"], p["backup"], p["plan"].token, t3000_import.logic_digest)
        else:
            result = t3000_bacnet.apply_upload(client, p["plan"], p["code"], p["backup"], p["plan"].token)
        # from here on the program on the controller is the verified new one: a failing start never undoes that record
        if result.get("ok") and msg["start"]:
            try:
                result["start"] = t3000_bacnet.start_program(client, instance, slot, sha, logic, t3000_import.logic_digest)
            except Exception as err:  # noqa: BLE001
                result["start"] = {"ok": False, "error": str(err)}
                result["last_known"] = protection.probe(client, slot, logic)
        return result

    by = _user_label(connection)
    res = await _transfer(hass, connection, msg, cfg, send, instance=instance, slot=slot, sheet_id=p["sheet_id"], rev=p["rev"],
                          content=content if p.get("preview") else None, sha=sha, logic=logic, used=len(p["code"]),
                          previous=p["backup"], previous_status=p["plan"].old_status, keep_program_backup=p["kind"] == "replace",
                          start_requested=msg["start"], action="send", by=by,
                          expected_version=p.get("expected_version"))
    if res is None:
        return
    await hass.data[DOMAIN]["exposures"].refresh()  # which exposed parameters the loaded program uses now
    connection.send_result(msg["id"], res)


async def _transfer(hass, connection, msg, cfg, send, *, instance, slot, sheet_id, rev, content, sha, logic, used, previous, previous_status,
                    keep_program_backup, start_requested, action, by, expected_version=None) -> dict | None:
    """One program transfer, in this order: keep the previous program, journal what is about to be written, write, then
    record what was verified. The journal entry survives a failure to record or a restart and becomes an uncertain record.
    Returns the reply, or None when an error was already sent."""
    repo, target = _repo(hass), _t3_target(instance, slot)
    now = datetime.now(UTC).isoformat()
    backup = {"code_hex": previous.hex(), "status_hex": previous_status}
    backup_id = journal = None
    try:
        if keep_program_backup:
            backup_id = await repo.add_program_backup(target, {"saved_at": now, "by": by, **backup})
        journal = await repo.begin_transfer({"target": target, "sheet_id": sheet_id, "rev": rev, "content": content, "sha256": sha,
                                             "logic": logic, "by": by, "backup": backup})
    except Exception as err:  # noqa: BLE001 - without a record nothing is written
        _LOGGER.exception("BAS Wire Sheet: could not record the transfer before writing")
        connection.send_error(msg["id"], "record", f"Nothing was written: the backup and transfer record could not be saved ({err})")
        return None

    try:
        result = await _t3_run(hass, instance, cfg, send)
    except T3_ERRORS as err:  # refused or lost before the first write
        await repo.drop_program_backup(target, backup_id)
        await repo.end_transfer(journal)
        await repo.add_audit({"by": by, "action": action, "target": target, "ok": False, "detail": f"Nothing was written: {err}"})
        connection.send_error(msg["id"], "t3000", f"Nothing was written: {err}")
        return None
    except Exception as err:  # noqa: BLE001 - unexpected: it cannot be told what was written
        _LOGGER.exception("BAS Wire Sheet: transfer failed unexpectedly")
        result = {"ok": False, "restored": False, "error": str(err), "restore_error": "Unknown"}

    o = protection.outcome(result, start_requested)
    superseded, draft_updated, record_error = [], None, None
    if content is not None:
        try:  # the controller was written: keep the exact content sent as a revision
            entry, draft_updated = await repo.commit_sent(sheet_id, content, by, "Sent to controller", _known_entities(hass), expected_version)
            rev = entry["rev"]
        except Exception as err:  # noqa: BLE001
            record_error = f"The revision could not be saved: {err}"
    start_error = (result.get("start") or {}).get("error") if o["start"] == "failed" else None
    try:
        if sheet_id is not None:
            superseded = await repo.record_deployment(sheet_id, {
                "target": target, "rev": rev, "deployed_at": datetime.now(UTC).isoformat(), "by": by, "status": o["status"],
                "kind": "t3000", "sha256": sha, "logic": logic, "verified": o["verified"], "transfer": o["transfer"], "start": o["start"],
                **({"error": result.get("error")} if result.get("error") else {}),
                **({"start_error": start_error} if start_error else {}),
                **({"content": content} if record_error and content is not None else {}),
                **({} if result.get("ok") else {"result": {k: result.get(k) for k in ("restored", "restore_error")}}),
                "backup": backup, "backup_of": None})
        if not o["keep_backup"]:
            await repo.drop_program_backup(target, backup_id)  # the previous program is back on the controller
        if o["status"] == "uncertain":
            await repo.note_slot_state(target, {"unknown": True, "error": result.get("error") or start_error})
        elif o["verified"]:
            await _observe(hass, instance, slot, {"on": o["status"] == "running", "logic": logic, "used": used, "metadata": t3000_bacnet.run_size(used), "source": "transfer"})
        await repo.add_audit({"by": by, "action": action, "target": target, "ok": o["verified"] and o["start"] != "failed",
                              "detail": _transfer_text(o, rev, slot, result, start_error)})
        await repo.end_transfer(journal)
    except Exception as err:  # noqa: BLE001 - the journal stays: recovered as uncertain at the next start
        _LOGGER.exception("BAS Wire Sheet: the transfer result could not be recorded")
        record_error = f"The result could not be recorded: {err}"
    if o["transfer"] != "restored":
        await _panel_changed(hass, instance, slot, logic if o["verified"] else None)
    return {**result, **o, "ok": o["transfer"] == "verified", "revision": rev, "superseded": superseded, "draft_updated": draft_updated,
            "record_error": record_error, "start_error": start_error, "needs_reconcile": o["status"] == "uncertain",
            # where the previous program is kept (Programs > Restore; restore_previous_program)
            "previous_backup": {"target": target, "id": backup_id, "saved_at": now} if backup_id and o["keep_backup"] else None}


def _transfer_text(o: dict, rev, slot: int, result: dict, start_error: str | None) -> str:
    what = f"r{rev} to program {slot}" if rev is not None else f"Program {slot}"
    if o["transfer"] == "restored":
        return f"{what} failed: {result.get('error')}. The previous program was put back"
    if o["transfer"] == "uncertain":
        return f"{what}: result not verified ({result.get('error') or start_error}). Read the controller and reconcile; the previous program is kept"
    if o["start"] == "failed":
        return f"{what} loaded and verified, but it did not start ({start_error}); it is {o['status']}. The previous program is kept"
    return f"{what} sent and verified, {o['status']}"


# ---------------- Recover Last Good Program ----------------
# For a slot whose record still gives a program size while its code reads empty. The source is a stored copy of Program
# Watch, never a sheet. Everything before recovery_apply only reads; apply needs a person, a fresh Check Readback, an
# unexpired preview and the typed text, writes that one program, reads it back and leaves it stopped.

RECOVERY_SLOT = {vol.Required("instance"): int, vol.Required("slot"): vol.All(int, vol.Range(min=1, max=16))}
RECOVERY_VERSION = {**RECOVERY_SLOT, vol.Optional("version"): str}


def _recovery_devices(hass) -> dict[int, dict]:
    out = {}
    for d in t3000.list_devices(hass, hass.data[DOMAIN]["conf"].get("t3000", {})):
        cfg = _t3_effective(hass, d["instance"]) or {}
        if cfg.get("allow_program_read"):
            out[d["instance"]] = {"name": d.get("name") or f"Controller {d['instance']}", "model": _t3_model(hass, d["instance"]), "slots": cfg.get("program_write_slots", [])}
    return out


def _recovery_row(hass, instance: int, slot: int, dev: dict) -> dict:
    """What is known about one slot, from stored records only. Runs in the executor."""
    watch, repo = hass.data[DOMAIN]["watch"], _repo(hass)
    tgt = slots.target(instance, slot)
    entry, check = watch.entry(instance, slot) or {}, watch.verification(instance, slot, repo.slot_states().get(tgt))
    last_check = watch.last_check(instance, slot)
    if last_check and last_check["at"] < (entry.get("good_at") or 0):
        last_check = None  # code was read after it: it says nothing about a loss since then
    state = recovery.slot_state(check, last_check)
    size = check["metadata"]
    best = None
    if check["blocked"]:
        best = recovery.recommend(watch.recovery_versions(instance, slot, repo.program_backups(tgt)), size)
        good = best and {k: best[k] for k in ("id", "at", "used", "logic", "sha256", "source")}
    else:
        v = next((v for v in reversed(entry.get("versions") or []) if v.get("code_hex")), None)
        good = v and {"id": None, **{k: v.get(k) for k in ("at", "used", "logic", "source")}, "sha256": hashlib.sha256(bytes.fromhex(v["code_hex"])).hexdigest()}
    fresh = _code_lost(hass, instance, slot)
    done = next(iter(repo.recoveries(instance, slot)), None)
    if done and done["status"] == recovery.IN_PROGRESS:
        text = "in progress"
    elif done and done["status"] != recovery.VERIFIED and (state != "verified" or recovery.when_ms(done.get("finished_at")) > (check["read_at"] or 0)):
        text = "failed"
    else:
        text = "verified" if done and done["status"] == recovery.VERIFIED and not check["blocked"] else "available" if best else "none"
    seen = [t for t in (entry.get("good_at"), None if check["blocked"] or not check["used"] else check["read_at"]) if t]
    label, colour = recovery.STATES[state]
    return {"instance": instance, "controller": dev["name"], "model": dev["model"], "slot": slot, "description": entry.get("description", ""),
            "label": entry.get("label", ""), "state": state, "state_label": label, "indicator": colour, "verification": check,
            "reported_size": size, "code_size": None if check["used"] is None else 0 if check["blocked"] else check["used"],
            "running": verification.newest(entry).get("on") if entry else None, "last_good_read_at": max(seen) if seen else (good or {}).get("at"),
            "last_good": good or None, "logic_verified": bool(best) if check["blocked"] else state == "verified", "size_match": recovery.size_matches(best, size),
            "available": bool(best), "eligibility": recovery.eligibility(state, best, last_check, bool(fresh), slot in dev["slots"]),
            "check": last_check, "recovery": text, "last_recovery": done}


@websocket_api.websocket_command({vol.Required("type"): "bas_wiresheet/recovery_status", vol.Optional("instance"): int,
                                  vol.Optional("slot"): vol.All(int, vol.Range(min=1, max=16))})
@websocket_api.async_response
async def ws_recovery_status(hass, connection, msg):
    """Health of every program slot and whether a lost program can be recovered. Stored records only: reads no controller."""
    devices, watch = _recovery_devices(hass), hass.data[DOMAIN]["watch"]
    known = {(int(i), int(s)) for i, rows in watch.data["devices"].items() for s in rows}
    known |= {(int(t.split(":")[1]), int(t.split(":")[2])) for t in _repo(hass).slot_states() if t.startswith("t3000:")}
    want = [(i, s) for i, s in sorted(known) if i in devices and msg.get("instance") in (None, i) and msg.get("slot") in (None, s)]
    rows = await hass.async_add_executor_job(lambda: [_recovery_row(hass, i, s, devices[i]) for i, s in want])
    connection.send_result(msg["id"], {"programs": rows, "controllers": [{"instance": i, "name": d["name"], "model": d["model"]} for i, d in devices.items()],
                                       "check_valid_s": readback.TTL_S})


async def _recovery_source(hass, instance: int, slot: int, version_id: str | None) -> tuple[dict, list[dict], dict | None, dict]:
    """(row, versions, recommended, chosen). Raises when there is nothing to recover from."""
    devices = _recovery_devices(hass)
    if instance not in devices:
        raise T3AccessError(f"Program access is not enabled for device {instance}")
    watch, backups = hass.data[DOMAIN]["watch"], _repo(hass).program_backups(slots.target(instance, slot))
    row = await hass.async_add_executor_job(_recovery_row, hass, instance, slot, devices[instance])
    rows = await hass.async_add_executor_job(watch.recovery_versions, instance, slot, backups)
    best = recovery.recommend(rows, row["reported_size"])
    chosen = best if version_id is None else next((v for v in rows if v["id"] == version_id), None)
    if chosen is None:
        raise T3AccessError("There is no complete stored copy of this program" if version_id is None else "This stored copy no longer exists; open the versions again")
    return row, rows, best, chosen


def _recovery_version(v: dict, best: dict | None, size: int | None) -> dict:
    return {**{k: x for k, x in v.items() if k != "code_hex"}, "recommended": bool(best) and v["id"] == best["id"], "size_match": recovery.size_matches(v, size) if v["usable"] else None,
            "diff": recovery.difference(best, v) if best and v["id"] != best["id"] and v["listing"] else []}


@websocket_api.websocket_command({vol.Required("type"): "bas_wiresheet/recovery_versions", **RECOVERY_SLOT})
@websocket_api.async_response
async def ws_recovery_versions(hass, connection, msg):
    """Stored copies of a slot, each with what it is and how it differs from the last good program. Reads no controller."""
    instance, slot = msg["instance"], msg["slot"]
    devices = _recovery_devices(hass)
    if instance not in devices:
        connection.send_error(msg["id"], "t3000", f"Program access is not enabled for device {instance}")
        return
    repo, watch = _repo(hass), hass.data[DOMAIN]["watch"]
    row = await hass.async_add_executor_job(_recovery_row, hass, instance, slot, devices[instance])
    rows = await hass.async_add_executor_job(watch.recovery_versions, instance, slot, repo.program_backups(slots.target(instance, slot)))
    best = recovery.recommend(rows, row["reported_size"])
    out = [_recovery_version(v, best, row["reported_size"]) for v in rows]
    short = lambda v: v and {k: v[k] for k in ("id", "at", "used", "kind", "sha256", "source", "by")}  # noqa: E731
    connection.send_result(msg["id"], {
        "program": row, "versions": out, "recommended": best["id"] if best else None,
        # six different things that are easy to take for one another
        "records": {"controller_state": {k: row[k] for k in ("state", "state_label", "reported_size", "code_size", "running")} | {"at": row["verification"]["read_at"]},
                    "last_successful_read": row["last_good_read_at"], "last_good_copy": short(best),
                    "previous_deployed": short(next((v for v in rows if v["origin"] == "panel_backup"), None)),
                    "seed_programs": [short(v) for v in rows if v["kind"] == recovery.SEED], "recovery_history": repo.recoveries(instance, slot)[:20]}})


@websocket_api.websocket_command({vol.Required("type"): "bas_wiresheet/recovery_validate", **RECOVERY_VERSION})
@websocket_api.async_response
async def ws_recovery_validate(hass, connection, msg):
    """Prove what a stored copy is: compile, decompile and recompile, digests, size, points written, locks. The controller
    is only read, for its equipment and safety locks."""
    if not _require_editor(hass, connection, msg):
        return
    try:
        row, _rows, best, v = await _recovery_source(hass, msg["instance"], msg["slot"], msg.get("version"))
        result = await _recovery_validate(hass, row, v)
    except T3_ERRORS as err:
        connection.send_error(msg["id"], "t3000", str(err))
        return
    result.pop("image")
    connection.send_result(msg["id"], {**result, "version": _recovery_version(v, best, row["reported_size"]), "program": row})


async def _recovery_validate(hass, row: dict, v: dict) -> dict:
    instance, slot = row["instance"], row["slot"]
    result = await hass.async_add_executor_job(recovery.validate, v, instance, slot, row["model"], row["reported_size"])
    checks = result["checks"]
    try:
        cfg = _t3_require(hass, instance, slot)
        checks.append({"key": "slot", "label": "Program slot", "result": "pass", "detail": f"Program {slot} is enabled for writing"})
        if result["image"]:
            locks = _lock_check(hass, instance, slot, result["image"])

            def read(client):
                if client.identify() != instance:
                    raise t3000_bacnet.UploadRefused("Wrong controller at this address")
                locks(client)

            await _t3_run(hass, instance, cfg, read)
            checks.append({"key": "locks", "label": "Equipment and safety locks", "result": "pass", "detail": "No locked equipment or newly written safety point"})
    except T3AccessError as err:
        checks.append({"key": "slot", "label": "Program slot", "result": "fail", "detail": str(err)})
    except T3_ERRORS as err:
        checks.append({"key": "locks", "label": "Equipment and safety locks", "result": "fail", "detail": str(err)})
    result["ok"] = result["image"] is not None and not any(c["result"] == "fail" for c in checks)
    return result


@websocket_api.websocket_command({vol.Required("type"): "bas_wiresheet/recovery_preview", **RECOVERY_VERSION})
@websocket_api.async_response
async def ws_recovery_preview(hass, connection, msg):
    """Exactly what a recovery would write. Reads the controller; writes nothing. A preview asked through MCP carries no
    token: only a person continues, in the panel."""
    if not _require_editor(hass, connection, msg):
        return
    instance, slot = msg["instance"], msg["slot"]
    try:
        row, _rows, best, v = await _recovery_source(hass, instance, slot, msg.get("version"))
        if not row["eligibility"]["eligible"]:
            connection.send_error(msg["id"], "not_eligible", row["eligibility"]["reason"])
            return
        result = await _recovery_validate(hass, row, v)
        image = result.pop("image")
        if not result["ok"]:
            why = "; ".join(f"{c['label']}: {c['detail']}" for c in result["checks"] if c["result"] == "fail")
            connection.send_error(msg["id"], "not_valid", f"This copy cannot be loaded. {why}")
            return
        cfg, lost = _t3_require(hass, instance, slot), _code_lost(hass, instance, slot)
        plan, blank = await _t3_run(hass, instance, cfg, lambda c: t3000_bacnet.plan_upload(c, instance, slot, cfg["program_write_slots"], image, code_lost=lost))
        if any(blank):  # the check found no code at all: anything else is another situation
            raise t3000_bacnet.UploadRefused("The controller returns code in this slot now. Run Check Readback again")
    except T3_ERRORS as err:
        connection.send_error(msg["id"], "t3000", str(err))
        return
    status = t3000_bacnet.describe_status(bytes.fromhex(plan.old_status))
    if not status["bytes"]:
        connection.send_error(msg["id"], "not_eligible", "The slot is empty now: there is nothing to recover")
        return
    ttl = int(min(PREVIEW_TTL_S, readback.TTL_S - (time.monotonic() - hass.data[DOMAIN]["t3_code_lost"][(instance, slot)][0])))
    reply = {**result, "program": row, "version": _recovery_version(v, best, row["reported_size"]), "expires_in_s": ttl, "confirm": recovery.confirm_text(slot),
             "before": {"description": status["description"], "on": status["on"], "bytes": status["bytes"], "code": 0},
             "after": {"description": status["description"], "on": False, "bytes": t3000_bacnet.run_size(len(image)), "code": len(image), "sha256": plan.new_sha, "logic": v["logic"]},
             "writes": [f"Program {slot}: ON/OFF set to OFF", f"Program {slot}: {len(image)} bytes of code in {plan.packets} packet{'' if plan.packets == 1 else 's'}",
                        f"Program {slot}: size in its record ({t3000_bacnet.run_size(len(image))} bytes)"],
             "not_written": ["Other programs", "Inputs, outputs and variables", "Schedules", "PID loops", "Network settings", "Alarms"]}
    if getattr(connection, "bas_mcp", False):
        await _repo(hass).add_audit({"by": _user_label(connection), "action": "recovery_prepared", "target": slots.target(instance, slot), "ok": True,
                                     "detail": f"Program {slot}: recovery of the copy of {v['at']} reviewed through MCP; nothing was written"})
        reply["next"] = "Only an operator can recover the program: BAS Wire Sheet > Program Recovery Center, with the typed confirmation. MCP cannot do it."
    else:
        token = secrets.token_urlsafe(18)
        plans = hass.data[DOMAIN].setdefault("t3_recovery", {})
        for old in [k for k, p in plans.items() if p["expires"] < time.time()]:
            del plans[old]
        plans[token] = {"user": connection.user.id if connection.user else None, "expires": time.time() + ttl, "instance": instance, "slot": slot,
                        "plan": plan, "image": image, "blank": blank, "version": v}
        reply["token"] = token
    connection.send_result(msg["id"], reply)


@websocket_api.websocket_command({vol.Required("type"): "bas_wiresheet/recovery_apply", vol.Required("token"): str, vol.Required("confirm"): str})
@websocket_api.async_response
async def ws_recovery_apply(hass, connection, msg):
    """Load the reviewed copy into the slot that lost its code, read it back and leave the program stopped."""
    if not _require_editor(hass, connection, msg) or not _require_person(hass, connection, msg, "recover a program"):
        return
    plans = hass.data[DOMAIN].setdefault("t3_recovery", {})
    p = plans.get(msg["token"])
    if not p or p["expires"] < time.time() or p["user"] != connection.user.id:
        connection.send_error(msg["id"], "plan_required", "The preview expired, was already used, belongs to another user or was lost in a restart; preview the recovery again")
        return
    instance, slot, plan, image, v = p["instance"], p["slot"], p["plan"], p["image"], p["version"]
    if not _confirmed(hass, msg["confirm"], recovery.confirm_text(slot)):
        connection.send_error(msg["id"], "confirm", f"Type {recovery.confirm_text(slot)} to confirm")
        return
    del plans[msg["token"]]
    old = bytes.fromhex(plan.old_status)
    try:  # everything the preview relied on, as it is now
        cfg = _t3_require(hass, instance, slot)
        if _code_lost(hass, instance, slot) != t3000_bacnet.stable_status(old).hex():
            raise T3AccessError("The slot was read again or its Check Readback expired; preview the recovery again")
        _row, _rows, _best, now = await _recovery_source(hass, instance, slot, v["id"])
        if now["sha256"] != v["sha256"] or not now["usable"]:
            raise T3AccessError("The stored copy changed after the preview; preview the recovery again")
        locks = _lock_check(hass, instance, slot, image)
    except T3_ERRORS as err:
        connection.send_error(msg["id"], "preview_stale", f"Nothing was written: {err}")
        return
    note: dict[str, Any] = {"checks": [], "error": None}

    def send(client):
        try:
            locks(client)
            others = recovery.other_records(client, slot)
            result = t3000_bacnet.apply_upload(client, plan, image, p["blank"], plan.token)
        except Exception as err:
            note["error"] = str(err)
            raise
        if result.get("ok"):
            try:
                note["checks"] = recovery.verify_written(client, instance, slot, image, others)
                bad = [c["label"] for c in note["checks"] if c["result"] == "fail"]
            except Exception as err:  # noqa: BLE001 - written, and nobody can say what the slot holds
                bad = [str(err)]
            if bad:
                return {"ok": False, "restored": False, "error": f"The program was written but not verified: {'; '.join(bad)}", "restore_error": "Not attempted"}
        return result

    repo, by = _repo(hass), _user_label(connection)
    source = {k: v[k] for k in ("id", "at", "used", "logic", "sha256", "origin")}
    try:  # the record of the slot is all the controller still had; it goes with the recovery, the history is not touched
        rid = await repo.begin_recovery({"by": by, "instance": instance, "slot": slot, "source": source, "previous_status_hex": plan.old_status,
                                         "previous_code": "none returned by the controller"})
    except Exception as err:  # noqa: BLE001
        connection.send_error(msg["id"], "record", f"Nothing was written: the recovery could not be recorded ({err})")
        return
    hass.data[DOMAIN]["t3_code_lost"].pop((instance, slot), None)
    try:
        res = await _transfer(hass, connection, msg, cfg, send, instance=instance, slot=slot, sheet_id=None, rev=None, content=None, sha=plan.new_sha,
                              logic=v["logic"], used=len(image), previous=p["blank"], previous_status=plan.old_status, keep_program_backup=False,
                              start_requested=False, action="program_recovery", by=by)
    except Exception as err:
        await repo.end_recovery(rid, {"status": recovery.STATE_UNKNOWN, "written": None, "error": f"The recovery did not finish: {err}"})
        raise
    if res is None:
        await repo.end_recovery(rid, {"status": recovery.FAILED, "written": False, "error": f"Nothing was written: {note['error'] or 'refused before the first write'}"})
        return
    status = recovery.VERIFIED if res["ok"] else recovery.FAILED if res["transfer"] == "restored" else recovery.STATE_UNKNOWN
    if res["ok"]:
        after = {**t3000_bacnet.describe_status(old), "bytes": t3000_bacnet.run_size(len(image)), "on": False}
        await hass.data[DOMAIN]["watch"].recovered(instance, slot, image, after)
    rec = await repo.end_recovery(rid, {"status": status, "written": True, "checks": note["checks"], "error": res.get("error")})
    connection.send_result(msg["id"], {**res, "recovery": {**rec, "headline": recovery.HEADLINES[status]}})


@websocket_api.websocket_command({vol.Required("type"): "bas_wiresheet/recovery_result", vol.Optional("recovery_id"): str, vol.Optional("instance"): int,
                                  vol.Optional("slot"): vol.All(int, vol.Range(min=1, max=16))})
@callback
def ws_recovery_result(hass, connection, msg):
    """Recorded recoveries, newest first, with their verification. Reads no controller."""
    rows = [r for r in _repo(hass).recoveries(msg.get("instance"), msg.get("slot")) if msg.get("recovery_id") in (None, r["id"])]
    connection.send_result(msg["id"], {"recoveries": [{**r, "headline": recovery.HEADLINES[r["status"]]} for r in rows[:100]]})


@websocket_api.websocket_command({vol.Required("type"): "bas_wiresheet/recovery_export", vol.Required("instance"): int,
                                  vol.Optional("slot"): vol.All(int, vol.Range(min=1, max=16))})
@websocket_api.async_response
async def ws_recovery_export(hass, connection, msg):
    """Zip of every verified stored copy of a program or of a whole controller. Works while the controller returns no code."""
    import base64
    instance, devices = msg["instance"], _recovery_devices(hass)
    if instance not in devices:
        connection.send_error(msg["id"], "t3000", f"Program access is not enabled for device {instance}")
        return
    watch, repo = hass.data[DOMAIN]["watch"], _repo(hass)
    found = sorted(int(s) for s in watch.data["devices"].get(str(instance), {}) if msg.get("slot") in (None, int(s)))

    def make():
        groups = []
        for s in found:
            row = _recovery_row(hass, instance, s, devices[instance])
            rows = watch.recovery_versions(instance, s, repo.program_backups(slots.target(instance, s)))
            groups.append((row, rows, recovery.recommend(rows, row["reported_size"])))
        return recovery.export_zip(instance, devices[instance]["name"], groups, datetime.now(UTC).isoformat())

    data, count = await hass.async_add_executor_job(make)
    if not count:
        connection.send_error(msg["id"], "no_backup", "There is no verified copy to export yet")
        return
    part = f"-PRG{msg['slot']:02d}" if msg.get("slot") else ""
    connection.send_result(msg["id"], {"filename": f"{instance}{part}-recovery-{datetime.now(UTC).strftime('%Y%m%d-%H%M')}.zip",
                                       "zip_b64": base64.b64encode(data).decode(), "copies": count})


@websocket_api.websocket_command({vol.Required("type"): "bas_wiresheet/t3_upload_apply", vol.Required("token"): str})
@websocket_api.async_response
async def ws_t3_upload_apply(hass, connection, msg):
    """Writes the planned program and leaves it OFF. Starting it is a separate action."""
    if not _require_editor(hass, connection, msg):
        return
    plans = hass.data[DOMAIN].setdefault("t3_plans", {})
    p = plans.pop(msg["token"], None)
    if not p or p["expires"] < time.time() or p["user"] != (connection.user.id if connection.user else None):
        connection.send_error(msg["id"], "plan_required", "Plan expired, already used or owned by another user; plan again")
        return
    if not _sheet_allowed(hass, connection, msg, p["sheet_id"]):
        return
    try:
        cfg = _t3_require(hass, p["instance"], p["slot"])
        sheet = copy.deepcopy(_repo(hass).get_revision(p["sheet_id"], p["rev"])["sheet"])
        await _t3_fill_panel(hass, sheet)
        built = await hass.async_add_executor_job(_t3_compile, sheet, hass.data[DOMAIN]["conf"].get("t3000", {}).get("devices", {}),
                                                  _t3_guard(hass, p["instance"]), _mapping_issues(hass, sheet))
        if built.get("code_hex") != p["code"].hex():
            connection.send_error(msg["id"], "preview_stale", "Permissions, locks or settings changed after the plan; plan again")
            return
        locks = _lock_check(hass, p["instance"], p["slot"], p["code"])
    except (RepoError, *T3_ERRORS) as err:
        connection.send_error(msg["id"], "t3000", str(err))
        return

    def send(client):
        locks(client)
        return t3000_bacnet.apply_upload(client, p["plan"], p["code"], p["backup"], p["plan"].token)

    res = await _transfer(hass, connection, msg, cfg, send, instance=p["instance"], slot=p["slot"], sheet_id=p["sheet_id"], rev=p["rev"],
                          content=None, sha=p["plan"].new_sha, logic=t3000_import.logic_digest(p["code"]), used=len(p["code"]),
                          previous=p["backup"], previous_status=p["plan"].old_status, keep_program_backup=False, start_requested=False,
                          action="upload", by=_user_label(connection))
    if res is not None:
        connection.send_result(msg["id"], res)


@websocket_api.websocket_command({vol.Required("type"): "bas_wiresheet/t3_program_control", vol.Required("sheet_id"): str,
                                  vol.Required("action"): vol.In(["start", "stop", "remove"]), vol.Optional("confirm", default=""): str})
@websocket_api.async_response
async def ws_t3_program_control(hass, connection, msg):
    """Start, stop or remove the program this sheet loaded. Only that program, only on an enabled slot. Stop and remove
    need the typed confirmation."""
    if not _require_editor(hass, connection, msg):
        return
    if not _sheet_allowed(hass, connection, msg, msg["sheet_id"]):
        return
    repo = _repo(hass)
    try:
        last = next((d for d in reversed(repo.get(msg["sheet_id"])["deployments"]) if d.get("kind") == "t3000" and slots.changes_slot(d)), None)
    except RepoError as err:
        connection.send_error(msg["id"], "not_found", str(err))
        return
    if not last or last["status"] not in ("loaded", "running", "stopped"):
        connection.send_error(msg["id"], "not_loaded", "This sheet has no verified program loaded on a controller")
        return
    _, inst, sl = last["target"].split(":")
    instance, slot, action = int(inst), int(sl), msg["action"]
    if action != "start" and not _confirmed(hass, msg.get("confirm"), f"PROGRAM {slot}"):
        connection.send_error(msg["id"], "confirm", f"Type PROGRAM {slot} to confirm")
        return
    logic = last.get("logic")
    if action == "start" and not logic:
        logic = await hass.async_add_executor_job(_t3_loaded_logic, hass, msg["sheet_id"], last)
    fn = {"start": lambda c: t3000_bacnet.start_program(c, instance, slot, last["sha256"], logic, t3000_import.logic_digest),
          "stop": lambda c: t3000_bacnet.stop_program(c, instance, slot),
          "remove": lambda c: t3000_bacnet.remove_program(c, instance, slot)}[action]
    result = await _program_action(hass, connection, msg, instance, slot, action, fn)
    if result is None:
        return
    status = {"start": "running", "stop": "stopped", "remove": "program_removed"}[action]
    await repo.record_deployment(msg["sheet_id"], {
        "target": last["target"], "rev": last["rev"], "deployed_at": datetime.now(UTC).isoformat(), "by": _user_label(connection),
        "status": status, "kind": "t3000", "sha256": last["sha256"], "logic": logic, "backup": last.get("backup"), "backup_of": None})
    connection.send_result(msg["id"], {**result, "status": status})


async def _program_action(hass, connection, msg, instance: int, slot: int, action: str, fn) -> dict | None:
    """Start, stop or remove: locks checked first; a failure after the request was sent leaves the slot state unknown.
    Returns the controller's result, or None when an error was already sent."""
    repo, tgt, by = _repo(hass), slots.target(instance, slot), _user_label(connection)
    sent = False
    try:
        cfg = _t3_require(hass, instance, slot)
        locks = _lock_check(hass, instance, slot, None, action)

        def run(client):
            nonlocal sent
            if client.identify() != instance:
                raise t3000_bacnet.UploadRefused("Wrong controller at this address")
            locks(client)
            sent = True
            return fn(client)

        result = await _t3_run(hass, instance, cfg, run)
    except T3_ERRORS as err:
        unsure = sent and not isinstance(err, t3000_bacnet.UploadRefused)
        text = f"Program {slot} {action} failed: {err}" + (". The state is unknown: read the controller" if unsure else "")
        if unsure:
            await repo.note_slot_state(tgt, {"unknown": True, "error": str(err)})
        await repo.add_audit({"by": by, "action": f"program_{action}", "target": f"t3000:{instance}:{slot}", "ok": False, "detail": text})
        connection.send_error(msg["id"], "uncertain" if unsure else "t3000", text)
        return None
    await _panel_changed(hass, instance, slot)
    if action == "remove":
        await _observe(hass, instance, slot, {"on": False, "logic": None, "used": 0, "metadata": 0, "source": "transfer"})
    else:  # started or stopped: same program, new on/off state
        prev = repo.slot_states().get(tgt) or {}
        await repo.note_slot_state(tgt, {**{k: prev.get(k) for k in ("logic", "used", "metadata", "inconsistent")}, "on": action == "start"})
        await hass.data[DOMAIN]["watch"].switched(instance, slot, action == "start")
    await repo.add_audit({"by": by, "action": f"program_{action}", "target": f"t3000:{instance}:{slot}", "ok": True,
                          "detail": f"Program {slot} {action}"})
    return result


def _t3_loaded_logic(hass, sheet_id: str, last: dict) -> str | None:
    """Logic digest of a load recorded before 0.6.2: rebuilt from its revision, used only if it reproduces the recorded hash."""
    try:
        sheet = _repo(hass).get_revision(sheet_id, last["rev"])["sheet"]
        built = _t3_compile(sheet, hass.data[DOMAIN]["conf"].get("t3000", {}).get("devices", {}))
        code = bytes.fromhex(built["code_hex"])
    except (RepoError, KeyError, ValueError):
        return None
    return t3000_import.logic_digest(code) if hashlib.sha256(code).hexdigest() == last["sha256"] else None


@websocket_api.websocket_command({vol.Required("type"): "bas_wiresheet/push_result", vol.Required("result"): dict})
@callback
def ws_push_result(hass, connection, msg):
    """Runtime -> integration channel used by the generated Node-RED tab.

    Admin users only (the Node-RED server node's token). Not the HA event bus, so
    nothing is written to the recorder. Results are kept in memory (last per sheet).
    """
    if not connection.user or not connection.user.is_admin:
        connection.send_error(msg["id"], "unauthorized", "Only the runtime (admin token) may push results")
        return
    res = msg["result"]
    sid = res.get("sheet_id")
    if res.get("schema") != "bas-wiresheet/1" or not isinstance(sid, str) or not ID_RE.match(sid):
        connection.send_error(msg["id"], "invalid", "Not a bas-wiresheet/1 result")
        return
    if len(json.dumps(res)) > MAX_RESULT_BYTES:
        connection.send_error(msg["id"], "invalid", "Result too large")
        return
    try:
        _repo(hass).get(sid)
    except RepoError:
        connection.send_error(msg["id"], "not_found", f"Unknown sheet {sid}")
        return
    item = {"received_at": time.time() * 1000, "data": res}
    hass.data[DOMAIN]["live"][sid] = item
    async_dispatcher_send(hass, SIGNAL_LIVE.format(sid), item)
    connection.send_result(msg["id"])


@websocket_api.websocket_command({vol.Required("type"): "bas_wiresheet/subscribe_live", vol.Required("sheet_id"): str})
@callback
def ws_subscribe_live(hass, connection, msg):
    sid = msg["sheet_id"]

    @callback
    def forward(item: dict) -> None:
        connection.send_message(websocket_api.event_message(msg["id"], item))

    connection.subscriptions[msg["id"]] = async_dispatcher_connect(hass, SIGNAL_LIVE.format(sid), forward)
    connection.send_result(msg["id"])
    last = hass.data[DOMAIN]["live"].get(sid)
    if last:
        connection.send_message(websocket_api.event_message(msg["id"], last))


@websocket_api.websocket_command({vol.Required("type"): "bas_wiresheet/live_states",
                                  vol.Required("entities"): vol.All([str], vol.Length(max=300))})
@callback
def ws_live_states(hass, connection, msg):
    """Read only. Current states with last_reported, for Live Monitoring calculated in the browser (no Node-RED needed)."""
    out = {}
    for eid in msg["entities"]:
        st = hass.states.get(eid)
        out[eid] = None if st is None else [st.state, dict(st.attributes), st.last_reported.timestamp() * 1000,
                                            st.last_changed.timestamp() * 1000]
    connection.send_result(msg["id"], {"now": time.time() * 1000, "states": out})


HISTORY_ACTIONS = {"loaded": "program_load", "running": "program_start", "stopped": "program_stop", "program_removed": "program_remove",
                   "failed": "program_load"}


@websocket_api.websocket_command({vol.Required("type"): "bas_wiresheet/history", vol.Optional("limit", default=500): vol.All(int, vol.Range(min=1, max=2000))})
@callback
def ws_history(hass, connection, msg):
    """Read only. One list of who changed what: controller programs, point writes, deployments, revisions and access."""
    repo = _repo(hass)
    names = {d["instance"]: d["name"] for d in t3000.list_devices(hass, hass.data[DOMAIN]["conf"].get("t3000", {}))}
    rows: list[dict] = []
    for a in repo.audit():
        rows.append({**{k: a.get(k) for k in ("at", "by", "action", "target", "ok", "detail", "sheet")},
                     **({"approved_by": a["approved_by"]} if a.get("approved_by") else {})})
    audited = {a.get("backup_at") for a in repo.audit() if a.get("backup_at")}
    for target, items in (repo._data.get("program_backups") or {}).items():
        for b in items:
            if b.get("saved_at") not in audited:
                rows.append({"at": b.get("saved_at"), "by": b.get("by"), "action": "code_update", "target": target, "ok": True,
                             "detail": "Program code updated (previous version stored)", "sheet": None})
    for s in repo.all_sheets():
        name = s["draft"].get("name", s["id"])
        for r in s["revisions"]:
            rows.append({"at": r["saved_at"], "by": r["saved_by"], "action": "revision", "target": None, "ok": True,
                         "detail": f"Revision r{r['rev']}" + (f": {r['note']}" if r.get("note") else ""), "sheet": s["id"], "sheet_name": name})
        for d in s["deployments"]:
            kind = HISTORY_ACTIONS.get(d.get("status"), "deploy") if d.get("kind") == "t3000" else ("rollback" if d.get("status") == "rolled_back" else "deploy")
            rows.append({"at": d.get("deployed_at"), "by": d.get("by"), "action": kind, "target": d.get("target"),
                         "ok": d.get("status") != "failed", "detail": f"r{d.get('rev')} · {d.get('status')}", "sheet": s["id"], "sheet_name": name})
    sheet_names = {s["id"]: s["draft"].get("name", s["id"]) for s in repo.all_sheets()}
    for r in rows:
        r.setdefault("sheet_name", sheet_names.get(r.get("sheet")))
        t = str(r.get("target") or "")
        if t.startswith("t3000:"):
            parts = t.split(":")
            inst = int(parts[1]) if parts[1].isdigit() else None
            label = f"{names.get(inst, 'Controller')} ({parts[1]})"
            sub = parts[2] if len(parts) > 2 else ""
            r["target_label"] = f"{label} · program {sub}" if sub.isdigit() else f"{label} · {sub}" if sub else label
        else:
            r["target_label"] = t or None
    rows.sort(key=lambda r: r.get("at") or "", reverse=True)
    connection.send_result(msg["id"], {"items": rows[:msg["limit"]], "total": len(rows)})


@websocket_api.websocket_command({vol.Required("type"): "bas_wiresheet/point_history", vol.Required("entity_id"): str,
                                  vol.Optional("hours", default=6): vol.All(vol.Coerce(float), vol.Range(min=0.25, max=168))})
@websocket_api.async_response
async def ws_point_history(hass, connection, msg):
    """Read only. Recorded values of one entity for a trend chart (at most 1500 points)."""
    from homeassistant.components.recorder import get_instance, history
    eid = msg["entity_id"]
    st = hass.states.get(eid)
    if st is None:
        connection.send_error(msg["id"], "not_found", f"{eid} is not a Home Assistant entity")
        return
    end = datetime.now(UTC)
    start = end - timedelta(hours=msg["hours"])

    def load():
        return history.state_changes_during_period(hass, start, end, eid, True, False, None, True).get(eid, [])

    try:
        states = await get_instance(hass).async_add_executor_job(load)
    except Exception as err:  # noqa: BLE001 - recorder not available
        connection.send_error(msg["id"], "history_unavailable", str(err))
        return
    pts = [[x.last_changed.timestamp() * 1000, x.state] for x in states]
    if len(pts) > 1500:
        step = len(pts) / 1500
        pts = [pts[int(i * step)] for i in range(1500)] + [pts[-1]]
    connection.send_result(msg["id"], {"entity_id": eid, "unit": st.attributes.get("unit_of_measurement"), "name": st.attributes.get("friendly_name", eid),
                                       "start": start.timestamp() * 1000, "end": end.timestamp() * 1000, "points": pts, "current": st.state})


@websocket_api.websocket_command({vol.Required("type"): "bas_wiresheet/target_status", vol.Optional("target", default=TARGET_TEST): str})
@websocket_api.async_response
async def ws_target_status(hass, connection, msg):
    client = hass.data[DOMAIN]["nodered"].get(msg["target"])
    if not client:
        connection.send_error(msg["id"], "no_target", f"Deploy target {msg['target']} is not configured")
        return
    try:
        info = await client.info()
    except NodeRedError as err:
        connection.send_result(msg["id"], {"reachable": False, "error": str(err)})
        return
    connection.send_result(msg["id"], {"reachable": True, **info})


# ---------------- editor commands ----------------

def _check_sheet_shape(sheet: dict) -> str | None:
    if not isinstance(sheet.get("id"), str) or not ID_RE.match(sheet["id"]):
        return "Sheet id must be 1-64 characters: letters, digits, '-' or '_'"
    if len(json.dumps(sheet)) > 512_000:
        return "Sheet is too large"
    return sequence_error(sheet)


@websocket_api.websocket_command({vol.Required("type"): "bas_wiresheet/save_draft", vol.Required("sheet"): dict, vol.Optional("create", default=False): bool,
                                  vol.Optional("expected_version"): vol.Any(None, vol.All(int, vol.Range(min=0)))})
@websocket_api.async_response
async def ws_save_draft(hass, connection, msg):
    if not _require_editor(hass, connection, msg):
        return
    if not _sheet_allowed(hass, connection, msg, msg["sheet"].get("id")):
        return
    err = _check_sheet_shape(msg["sheet"])
    if err:
        connection.send_error(msg["id"], "invalid", err)
        return
    try:
        rec = await _repo(hass).save_draft(msg["sheet"], _user_label(connection), create_only=msg["create"], expected_version=msg.get("expected_version"))
    except DraftConflict as e:
        connection.send_error(msg["id"], "draft_conflict", str(e))
        return
    except RepoError as e:
        connection.send_error(msg["id"], "invalid", str(e))
        return
    issues = validate_sheet(msg["sheet"], known_entities=_known_entities(hass))
    connection.send_result(msg["id"], {"saved": True, "valid": not has_errors(issues), "issues": issues, "draft_version": rec["draft_version"],
                                       "draft_dirty": rec["draft_dirty"]})


@websocket_api.websocket_command({vol.Required("type"): "bas_wiresheet/import", vol.Required("sheet"): dict,
                                  vol.Optional("expected_version"): vol.Any(None, vol.All(int, vol.Range(min=0)))})
@websocket_api.async_response
async def ws_import(hass, connection, msg):
    if not _require_editor(hass, connection, msg):
        return
    if not _sheet_allowed(hass, connection, msg, msg["sheet"].get("id")):
        return
    sheet = msg["sheet"]
    err = sequence_error(sheet)
    if err:
        connection.send_error(msg["id"], "invalid", err)
        return
    issues = validate_sheet(sheet, known_entities=_known_entities(hass))
    hard = [i for i in issues if i["code"] in ("schema", "sheet_type", "sheet_id", "blocks", "wires")]
    if hard:
        connection.send_error(msg["id"], "invalid", hard[0]["message"])
        return
    try:
        await _repo(hass).save_draft(sheet, _user_label(connection), expected_version=msg.get("expected_version"))
    except DraftConflict as e:
        connection.send_error(msg["id"], "draft_conflict", str(e))
        return
    except RepoError as e:
        connection.send_error(msg["id"], "invalid", str(e))
        return
    connection.send_result(msg["id"], {"imported": sheet["id"], "valid": not has_errors(issues), "issues": issues})


@websocket_api.websocket_command({vol.Required("type"): "bas_wiresheet/commit", vol.Required("sheet_id"): str, vol.Optional("note", default=""): str})
@websocket_api.async_response
async def ws_commit(hass, connection, msg):
    if not _require_editor(hass, connection, msg):
        return
    if not _sheet_allowed(hass, connection, msg, msg["sheet_id"]):
        return
    try:
        r = await _repo(hass).commit(msg["sheet_id"], _user_label(connection), msg["note"], _known_entities(hass))
    except RepoError as e:
        connection.send_error(msg["id"], "invalid", str(e))
        return
    connection.send_result(msg["id"], {"rev": r["rev"], "saved_at": r["saved_at"]})


@websocket_api.websocket_command({vol.Required("type"): "bas_wiresheet/restore", vol.Required("sheet_id"): str, vol.Required("revision"): int,
                                  vol.Optional("expected_version"): vol.Any(None, vol.All(int, vol.Range(min=0)))})
@websocket_api.async_response
async def ws_restore(hass, connection, msg):
    if not _require_editor(hass, connection, msg):
        return
    if not _sheet_allowed(hass, connection, msg, msg["sheet_id"]):
        return
    try:
        rec = await _repo(hass).restore(msg["sheet_id"], msg["revision"], _user_label(connection), expected_version=msg.get("expected_version"))
    except DraftConflict as e:
        connection.send_error(msg["id"], "draft_conflict", str(e))
        return
    except RepoError as e:
        connection.send_error(msg["id"], "not_found", str(e))
        return
    connection.send_result(msg["id"], {"restored": msg["revision"], "draft_version": rec["draft_version"]})


def _target_client(hass, connection, msg) -> NodeRedClient | None:
    target = msg.get("target", TARGET_TEST)
    if target == TARGET_PRODUCTION:
        connection.send_error(msg["id"], "locked", "Production publish is locked pending explicit approval")
        return None
    client = hass.data[DOMAIN]["nodered"].get(target)
    if not client:
        connection.send_error(msg["id"], "no_target", f"Deploy target {target} is not configured")
    return client


def _digest(obj: Any) -> str:
    return hashlib.sha256(json.dumps(obj, sort_keys=True).encode()).hexdigest()


@websocket_api.websocket_command({vol.Required("type"): "bas_wiresheet/deploy_preview", vol.Required("sheet_id"): str,
                                  vol.Required("revision"): int, vol.Optional("target", default=TARGET_TEST): str})
@websocket_api.async_response
async def ws_deploy_preview(hass, connection, msg):
    if not _require_editor(hass, connection, msg):
        return
    if not _sheet_allowed(hass, connection, msg, msg["sheet_id"]):
        return
    client = _target_client(hass, connection, msg)
    if not client:
        return
    repo = _repo(hass)
    try:
        sheet = repo.get_revision(msg["sheet_id"], msg["revision"])["sheet"]
    except RepoError as e:
        connection.send_error(msg["id"], "not_found", str(e))
        return
    issues = validate_sheet(sheet, known_entities=_known_entities(hass))
    if has_errors(issues):
        connection.send_error(msg["id"], "invalid", "Revision does not pass validation")
        return
    if sheet.get("mode", "monitoring") != "monitoring":
        connection.send_error(msg["id"], "invalid", "T3000 program sheets run on the controller and cannot be deployed to Node-RED")
        return
    payload = to_flow_payload(compile_sheet(sheet, server_id=client.server_id, revision=msg["revision"],
                                            saved_ms=repo.revision_saved_ms(msg["sheet_id"], msg["revision"])))
    try:
        current = await client.get_flow(tab_id(msg["sheet_id"]))
    except NodeRedError as e:
        connection.send_error(msg["id"], "nodered", str(e))
        return
    token = _digest({"p": payload, "c": current, "t": time.time()})
    previews = hass.data[DOMAIN]["previews"]
    for k in [k for k, v in previews.items() if v["expires"] < time.time()]:
        previews.pop(k)
    previews[token] = {"sheet_id": msg["sheet_id"], "rev": msg["revision"], "target": msg["target"], "payload": payload,
                       "current_digest": _digest(current), "current": current, "expires": time.time() + PREVIEW_TTL_S,
                       "user": connection.user.id if connection.user else None}
    connection.send_result(msg["id"], {
        "token": token, "target": msg["target"], "target_name": client.name, "tab_id": payload["id"], "label": payload["label"],
        "diff": diff_flows(current, payload), "backup": "Current tab will be backed up before deploy" if current else "No existing tab; rollback removes the tab",
        "currently_deployed_rev": _deployed_rev(current), "expires_in_s": PREVIEW_TTL_S, "warnings": [i for i in issues if i["severity"] == "warning"],
    })


def _deployed_rev(flow: dict | None) -> int | None:
    if not flow:
        return None
    for e in flow.get("env", []):
        if e.get("name") == "BAS_WS_REVISION":
            try:
                return int(e.get("value"))
            except (TypeError, ValueError):
                return None
    return None


@websocket_api.websocket_command({vol.Required("type"): "bas_wiresheet/deploy", vol.Required("token"): str})
@websocket_api.async_response
async def ws_deploy(hass, connection, msg):
    """Write the previewed tab. A record with the previous tab is stored before writing, so an interrupted or unverified
    deployment stays recoverable; "deployed" is recorded only when the whole tab reads back as sent."""
    if not _require_editor(hass, connection, msg):
        return
    p = hass.data[DOMAIN]["previews"].pop(msg["token"], None)
    if not p or p["expires"] < time.time():
        connection.send_error(msg["id"], "preview_required", "Preview expired or unknown; preview the deployment again")
        return
    if p["user"] != (connection.user.id if connection.user else None):
        connection.send_error(msg["id"], "preview_required", "The preview belongs to another user")
        return
    if not _sheet_allowed(hass, connection, msg, p["sheet_id"]):
        return
    client = _target_client(hass, connection, {**msg, "target": p["target"]})
    if not client:
        return
    repo, tid = _repo(hass), p["payload"]["id"]
    try:
        repo.get_revision(p["sheet_id"], p["rev"])
        current = await client.get_flow(tid)
    except RepoError as e:
        connection.send_error(msg["id"], "not_found", str(e))
        return
    except NodeRedError as e:
        connection.send_error(msg["id"], "nodered", str(e))
        return
    if _digest(current) != p["current_digest"]:
        connection.send_error(msg["id"], "conflict", "The deployed tab changed after the preview; preview again")
        return
    entry = {"target": p["target"], "rev": p["rev"], "deployed_at": datetime.now(UTC).isoformat(), "by": _user_label(connection),
             "status": "uncertain", "kind": "deploy", "backup": {"existed": current is not None, "flow": current},
             "backup_of": _deployed_rev(current), "deployed": p["payload"]}
    try:
        await repo.record_deployment(p["sheet_id"], entry)
    except Exception as err:  # noqa: BLE001
        connection.send_error(msg["id"], "record", f"Nothing was written: the backup could not be saved ({err})")
        return
    status, detail = await _nodered_write(client, tid, lambda: client.put_flow(tid, p["payload"]), p["payload"], current)
    entry["status"] = {"verified": "deployed", "unchanged": "not_applied", "differs": "verify_failed", "uncertain": "uncertain"}[status]
    if detail:
        entry["error"] = detail
    await repo.save()
    await repo.add_audit({"by": entry["by"], "action": "deploy", "target": p["target"], "sheet": p["sheet_id"], "ok": status == "verified",
                          "detail": f"r{p['rev']}: {entry['status']}" + (f" ({detail})" if detail else "")})
    connection.send_result(msg["id"], {"status": entry["status"], "rev": p["rev"], "tab_id": tid, "previous_rev": entry["backup_of"], "detail": detail})


async def _nodered_write(client, tid: str, write, expected: dict | None, previous: dict | None) -> tuple[str, str | None]:
    """Run one write and read the tab back, also when the write reported an error (it may have been applied).
    Returns verified | unchanged | differs | uncertain, and why."""
    error = None
    try:
        await write()
    except NodeRedError as e:
        error = str(e)
    try:
        actual = await client.get_flow(tid)
    except NodeRedError as e:
        return "uncertain", f"{error + '; ' if error else ''}the tab could not be read back: {e}"
    differences = flow_differences(expected, actual)
    if not differences:
        return "verified", None
    if error and not flow_differences(previous, actual):
        return "unchanged", error
    return "differs", (f"{error}; " if error else "") + "read-back differs: " + "; ".join(differences[:8])


@websocket_api.websocket_command({vol.Required("type"): "bas_wiresheet/rollback", vol.Required("sheet_id"): str, vol.Optional("target", default=TARGET_TEST): str,
                                  vol.Optional("confirm", default=""): str})
@websocket_api.async_response
async def ws_rollback(hass, connection, msg):
    """Put back the tab stored before the last deployment, only while the tab is still what that deployment wrote."""
    if not _require_editor(hass, connection, msg):
        return
    if not _sheet_allowed(hass, connection, msg, msg["sheet_id"]):
        return
    if not _confirmed(hass, msg.get("confirm"), "ROLLBACK"):
        connection.send_error(msg["id"], "confirm", "Type ROLLBACK to confirm")
        return
    client = _target_client(hass, connection, msg)
    if not client:
        return
    repo = _repo(hass)
    try:
        last = next((d for d in reversed(repo.get(msg["sheet_id"])["deployments"])
                     if d["target"] == msg["target"] and d["kind"] == "deploy" and d["status"] not in ("rolled_back", "not_applied")), None)
    except RepoError as e:
        connection.send_error(msg["id"], "not_found", str(e))
        return
    if not last:
        connection.send_error(msg["id"], "nothing_to_rollback", "No deployment to roll back on this target")
        return
    tid = tab_id(msg["sheet_id"])
    previous = last["backup"]["flow"] if last["backup"]["existed"] else None
    try:
        current = await client.get_flow(tid)
    except NodeRedError as e:
        connection.send_error(msg["id"], "nodered", str(e))
        return
    if last.get("deployed"):
        external = bool(flow_differences(last["deployed"], current)) and bool(flow_differences(previous, current))
    else:  # recorded before 0.10.3: only the revision written into the tab can be compared
        external = current is None or _deployed_rev(current) != last["rev"]
    if external:
        connection.send_error(msg["id"], "conflict", "The tab is not what this deployment wrote: it was changed outside the panel. "
                              "Nothing was replaced or removed; deploy again to take control of it")
        return
    entry = {"target": msg["target"], "rev": last.get("backup_of"), "deployed_at": datetime.now(UTC).isoformat(), "by": _user_label(connection),
             "status": "uncertain", "kind": "rollback", "backup": {"existed": current is not None, "flow": current}, "backup_of": last["rev"]}
    await repo.record_deployment(msg["sheet_id"], entry)
    status, detail = await _nodered_write(client, tid, (lambda: client.put_flow(tid, previous)) if previous else (lambda: client.delete_flow(tid)),
                                          previous, current)
    verified = status == "verified"
    entry["status"] = ("deployed" if previous else "removed") if verified else {"unchanged": "not_applied", "differs": "verify_failed",
                                                                                "uncertain": "uncertain"}[status]
    if verified:
        last["status"] = "rolled_back"
    if detail:
        entry["error"] = detail
    await repo.save()
    await repo.add_audit({"by": entry["by"], "action": "rollback", "target": msg["target"], "sheet": msg["sheet_id"], "ok": verified,
                          "detail": f"Rollback to r{entry['rev']}: {entry['status']}" + (f" ({detail})" if detail else "")})
    connection.send_result(msg["id"], {"restored_rev": entry["rev"], "removed": verified and previous is None, "verified": verified,
                                       "status": entry["status"], "detail": detail})
