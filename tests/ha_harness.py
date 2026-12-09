"""A real Home Assistant core in-process for backend tests: the integration's own handlers, storage and entities, with a
simulated TEMCO controller. Generic fixtures only. Needs the `homeassistant` package (tests are skipped without it)."""
from __future__ import annotations

import asyncio
import contextlib
import importlib.util
import json
import logging
import sys
from datetime import timedelta
from pathlib import Path
from types import SimpleNamespace

import aiohttp
import pytest

pytest.importorskip("homeassistant")

from homeassistant.config_entries import ConfigEntries  # noqa: E402
from homeassistant.core import CoreState, HomeAssistant  # noqa: E402
from homeassistant.helpers import device_registry as dr, entity_registry as er  # noqa: E402
from homeassistant.helpers.entity_platform import EntityPlatform  # noqa: E402

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
import custom_components.bas_wiresheet as bws  # noqa: E402

_spec = importlib.util.spec_from_file_location("sim_controller", ROOT / "tools" / "t3000c" / "sim_controller.py")
sim = importlib.util.module_from_spec(_spec)
sys.modules["sim_controller"] = sim
_spec.loader.exec_module(sim)

DOMAIN = bws.DOMAIN
INSTANCE = 900001


class User(SimpleNamespace):
    pass


ADMIN = User(id="admin-1", name="Admin", is_admin=True, system_generated=False, is_active=True)
EDITOR = User(id="editor-1", name="Editor", is_admin=False, system_generated=False, is_active=True)
OPERATOR = User(id="viewer-1", name="Viewer", is_admin=False, system_generated=False, is_active=True)
AGENT = User(id="agent-1", name="Claude agent", is_admin=False, system_generated=False, is_active=True)
USERS = {u.id: u for u in (ADMIN, EDITOR, OPERATOR, AGENT)}


class Conn:
    """What a websocket handler needs from its connection."""

    def __init__(self, user=ADMIN, session="ui"):
        self.user, self.replies, self.subscriptions = user, {}, {}
        self.refresh_token_id = f"{session}:{user.id}" if user else None

    def send_result(self, mid, result=None):
        self.replies[mid] = {"success": True, "result": result}

    def send_error(self, mid, code, message):
        self.replies[mid] = {"success": False, "error": {"code": code, "message": message}}

    def send_message(self, msg):
        pass


class Reply(dict):
    @property
    def ok(self):
        return self["success"]

    @property
    def result(self):
        assert self["success"], self.get("error")
        return self["result"]

    @property
    def code(self):
        return None if self["success"] else self["error"]["code"]

    @property
    def message(self):
        return "" if self["success"] else self["error"]["message"]


class Lab:
    def __init__(self, hass, controller):
        self.hass, self.controller = hass, controller
        self._id = 0

    @property
    def data(self):
        return self.hass.data[DOMAIN]

    @property
    def repo(self):
        return self.data["repo"]

    async def call(self, command: str, user=ADMIN, session="ui", **kwargs) -> Reply:
        """One websocket command of the integration, through its schema and handler."""
        name = command.replace("/", "_")
        handler = getattr(bws, f"ws_{name}")
        self._id += 1
        mid = self._id
        msg = {"id": mid, "type": f"{DOMAIN}/{command}", **kwargs}
        schema = getattr(handler, "_ws_schema", False)
        if schema:
            msg = schema(msg)
        conn = Conn(user, session)
        inner = getattr(handler, "__wrapped__", None)
        if inner is not None and asyncio.iscoroutinefunction(inner):
            await inner(self.hass, conn, msg)
        else:
            handler(self.hass, conn, msg)
        return Reply(conn.replies[mid])

    def states(self, sheet_id: str) -> dict:
        return {s.entity_id: (s.state, s.attributes.get("revision")) for s in self.hass.states.async_all("sensor")
                if s.attributes.get("sheet_id") == sheet_id or s.entity_id == f"sensor.bas_wiresheet_{sheet_id}"}


def device(controller, **extra) -> dict:
    return {"address": f"127.0.0.1:{controller.port}", "access": "full", "allow_program_read": True, "model": "T3-BB", **extra}


async def build(tmp_path, controller, t3000=None, extra_conf=None) -> Lab:
    hass = HomeAssistant(str(tmp_path))
    hass.config_entries = ConfigEntries(hass, {})
    await hass.config_entries.async_initialize()
    if hasattr(dr, "async_setup"):  # Home Assistant 2026.11+ creates the device registry before loading it
        dr.async_setup(hass)
    await dr.async_load(hass)
    await er.async_load(hass)
    hass.auth = SimpleNamespace(async_get_user=_get_user, async_get_users=_get_users, async_get_refresh_token=_get_token)
    # the pacing proven on site would only slow the simulator down
    bws.t3000_bacnet.WRITE_GAP = 0.0
    bws.t3000_bacnet.LinkProfile.GAP_START = bws.t3000_bacnet.LinkProfile.GAP_MIN = 0.0
    hass.set_state(CoreState.running)

    async def _nothing(*a, **k):
        return None

    hass.http = SimpleNamespace(async_register_static_paths=_nothing, register_view=lambda *a, **k: None)
    bws.panel_custom.async_register_panel = _nothing
    extra_js = []
    bws.frontend = SimpleNamespace(add_extra_js_url=lambda _hass, url, es5=False: extra_js.append(url), extra_js=extra_js)
    bws.discovery.async_load_platform = _nothing  # the tests attach their own entity platform
    sessions = []

    def session(_hass, *a, **k):  # Home Assistant's shared client session needs the network integration
        sessions.append(aiohttp.ClientSession())
        return sessions[-1]

    bws.async_get_clientsession = session
    t3 = {"devices": {controller.instance: device(controller)}, "program_watch": False, "alarm_poll_s": 0, **(t3000 or {})}
    conf = bws.CONFIG_SCHEMA({DOMAIN: {"t3000": t3, "admins_are_editors": True, "editors": [EDITOR.id, AGENT.id], **(extra_conf or {})}})[DOMAIN]
    await bws._async_setup_core(hass, conf, {})
    platform = EntityPlatform(hass=hass, logger=logging.getLogger("test"), domain="sensor", platform_name=DOMAIN, platform=None,
                              scan_interval=timedelta(seconds=30), entity_namespace=None)

    def add(entities, update_before_add=False):
        hass.async_create_task(platform.async_add_entities(entities))

    hass.data[DOMAIN]["runner"].add_entities = add
    await hass.async_block_till_done()
    return Lab(hass, controller)


async def _get_users():
    return list(USERS.values())


async def _get_user(uid):
    return USERS.get(uid)


def _get_token(token_id):
    kind = token_id.split(":")[0]
    return SimpleNamespace(token_type={"ui": "normal", "llat": "long_lived_access_token"}.get(kind, "system"))


def run(tmp_path, scenario, t3000=None, extra_conf=None, **controller_kwargs):
    """asyncio.run a scenario(lab) against a fresh Home Assistant and simulated controller."""
    with sim.SimController(instance=INSTANCE, **controller_kwargs) as controller:
        async def main():
            lab = await build(tmp_path, controller, t3000, extra_conf)
            try:
                return await scenario(lab)
            finally:
                with contextlib.suppress(Exception):
                    await lab.data["runner"].stop("__none__")
                await lab.hass.async_stop(force=True)
        return asyncio.run(main())


def B(bid, type_, **params):
    return {"id": bid, "type": type_, "position": {"x": 0, "y": 0}, "params": params}


def W(wid, a, ap, b, bp):
    return {"id": wid, "from": {"block": a, "port": ap}, "to": {"block": b, "port": bp}}


def t3_sheet(sid="prog-a", slot=1, source="IN1", target="VAR20", instance=INSTANCE, **extra):
    return {"schema": "bas-wiresheet/1", "id": sid, "name": sid, "mode": "t3000", "description": "", "equipment": [],
            "t3000": {"device_instance": instance, "program_slot": slot, "work_vars": ["VAR100-110"]},
            "blocks": [B("in", "t3_read", point=source, value_type="number", unit=""), B("out", "t3_write", point=target, value_type="number")],
            "wires": [W("w1", "in", "value", "out", "in")], **extra}


def moni(sid="moni", name="moni", equipment=None):
    return {"schema": "bas-wiresheet/1", "id": sid, "name": name, "mode": "monitoring", "description": "", "equipment": equipment or [],
            "blocks": [B("c", "constant", value=True, value_type="boolean"), B("d", "on_delay", delay_s=3600),
                       B("n", "constant", value=7, value_type="number"), B("dsp", "status_display", label="Moni Value", ha_publish="Numeric sensor")],
            "wires": [W("w1", "c", "value", "d", "in"), W("w2", "n", "value", "dsp", "in")]}


def templates() -> dict:
    return {t["template"]["id"]: t for t in (json.loads(p.read_text()) for p in (ROOT / "custom_components" / "bas_wiresheet" / "templates").glob("*.json"))
            if t.get("sheets")}
