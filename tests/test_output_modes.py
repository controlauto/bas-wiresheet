"""Auto/Manual of controller outputs in Home Assistant: sensors read from the controller's output table and the
bas_wiresheet.set_output_mode action (Auto, or Manual with an override value), with its checks."""
import logging
from datetime import timedelta

import pytest

import ha_harness as h

pytest.importorskip("homeassistant")

from homeassistant.core import Context  # noqa: E402
from homeassistant.exceptions import HomeAssistantError, ServiceValidationError  # noqa: E402
from homeassistant.helpers.entity_platform import EntityPlatform  # noqa: E402

bws = h.bws
tp = bws.t3000_points
DOMAIN = h.DOMAIN


def _out(sim, n, *, label="", description="", digital=True, manual=False, value=0.0, hw=1, rng=1):
    rec = bytearray(45)
    o = tp.OFFSETS["OUT"]
    rec[0:len(description)] = description.encode()
    rec[21:21 + len(label)] = label.encode()
    rec[o["digital_analog"]] = 0 if digital else 1
    rec[o["auto_manual"]] = 1 if manual else 0
    rec[o["hw_switch"]] = hw
    rec[o["range"]] = rng
    rec[o["value"]:o["value"] + 4] = int(round(value * 1000)).to_bytes(4, "little", signed=True)
    sim.tables[1][n - 1][:] = rec


def _setup(sim):
    _out(sim, 1, label="FAN", description="SUPPLY FAN ENABLE")
    _out(sim, 2, label="PUMP2", description="PUMP 2 CMD", manual=True, value=1)
    _out(sim, 3, label="FRZSTAT", description="FREEZE RESET")
    _out(sim, 4, label="HOAPUMP", description="PUMP 4", hw=2)
    _out(sim, 13, label="CLGVLV", description="COOLING VALVE", digital=False, value=35.5, rng=4)


async def _attach(lab):
    platform = EntityPlatform(hass=lab.hass, logger=logging.getLogger("test"), domain="sensor", platform_name=DOMAIN, platform=None,
                              scan_interval=timedelta(seconds=30), entity_namespace=None)
    modes = lab.data["output_modes"]
    modes.sensor_add = lambda ents, update_before_add=False: lab.hass.async_create_task(platform.async_add_entities(ents))
    await modes.refresh()
    await lab.hass.async_block_till_done()
    return modes


def _ids(modes):
    return {k: e.entity_id for k, e in modes.entities.items()}


async def _call(lab, user=h.EDITOR, **data):
    ctx = Context(user_id=user.id if user else None)
    return await lab.hass.services.async_call(DOMAIN, "set_output_mode", data, blocking=True, context=ctx, return_response=True)


def run(tmp_path, scenario, devices_extra=None, **t3):
    def wrap(scenario):
        async def go(lab):
            _setup(lab.controller)
            return await scenario(lab)
        return go
    with h.sim.SimController(instance=h.INSTANCE) as controller:
        extra = {"output_modes": ["OUT1-4", "OUT13"], **(devices_extra or {})}

        async def main():
            lab = await h.build(tmp_path, controller, {"devices": {controller.instance: h.device(controller, **extra)}, **t3})
            try:
                return await wrap(scenario)(lab)
            finally:
                await lab.hass.async_stop(force=True)
        import asyncio
        return asyncio.run(main())


def test_sensors_show_the_controllers_own_auto_manual(tmp_path):
    async def scenario(lab):
        modes = await _attach(lab)
        ids = _ids(modes)
        assert sorted(n for _, n in ids) == [1, 2, 3, 4, 13]
        st = lab.hass.states.get(ids[(h.INSTANCE, 1)])
        assert st.state == "auto" and st.attributes["label"] == "FAN" and st.attributes["digital"] is True
        assert st.attributes["software_mode"] == "auto" and st.attributes["hw_switch"] == "auto"
        st2 = lab.hass.states.get(ids[(h.INSTANCE, 2)])
        assert st2.state == "manual" and st2.attributes["value"] == 1
        assert lab.hass.states.get(ids[(h.INSTANCE, 4)]).state == "hand"  # the panel's HOA switch wins
        st13 = lab.hass.states.get(ids[(h.INSTANCE, 13)])
        assert st13.state == "auto" and st13.attributes["digital"] is False and st13.attributes["value"] == pytest.approx(35.5)
        assert modes.mode_of(h.INSTANCE, 2) == "manual" and modes.mode_of(h.INSTANCE, 5) is None
    run(tmp_path, scenario)


def test_editor_sets_manual_with_override_and_back_to_auto(tmp_path):
    async def scenario(lab):
        modes = await _attach(lab)
        eid = _ids(modes)[(h.INSTANCE, 1)]
        r = await _call(lab, entity_id=eid, mode="manual", value=1)
        assert r["auto_manual"] == "manual" and r["value"] == 1 and r["changed"] is True
        rec = tp.decode("OUT", bytes(lab.controller.tables[1][0]))
        assert rec["auto_manual"] == "manual" and rec["value"] == 1
        assert lab.hass.states.get(eid).state == "manual"
        # analog override by instance + output
        r = await _call(lab, instance=h.INSTANCE, output=13, mode="manual", value=62.5)
        assert tp.decode("OUT", bytes(lab.controller.tables[1][12]))["value"] == pytest.approx(62.5)
        # back to Auto
        await _call(lab, entity_id=eid, mode="auto")
        assert tp.decode("OUT", bytes(lab.controller.tables[1][0]))["auto_manual"] == "auto"
        assert lab.hass.states.get(eid).state == "auto"
        hist = [e for e in lab.repo.audit() if e["action"] == "output_mode"]
        assert len(hist) == 3 and all(e["ok"] and e["by"] == "Editor" for e in hist)
        assert "AUTO -> MANUAL 1" in hist[-1]["detail"] or "AUTO -> MANUAL 1" in hist[0]["detail"]
    run(tmp_path, scenario)


def test_manual_without_value_keeps_the_present_value(tmp_path):
    async def scenario(lab):
        modes = await _attach(lab)
        r = await _call(lab, entity_id=_ids(modes)[(h.INSTANCE, 13)], mode="manual")
        assert r["auto_manual"] == "manual" and r["value"] == pytest.approx(35.5)
    run(tmp_path, scenario)


@pytest.mark.parametrize("user,expect", [(None, "not by an automation"), (h.OPERATOR, "Editor permission")])
def test_refused_without_an_editor(tmp_path, user, expect):
    async def scenario(lab):
        modes = await _attach(lab)
        with pytest.raises(ServiceValidationError, match=expect):
            await _call(lab, user=user, entity_id=_ids(modes)[(h.INSTANCE, 1)], mode="manual", value=1)
        assert tp.decode("OUT", bytes(lab.controller.tables[1][0]))["auto_manual"] == "auto"
    run(tmp_path, scenario)


def test_refusals_leave_the_controller_untouched(tmp_path):
    async def scenario(lab):
        modes = await _attach(lab)
        ids = _ids(modes)
        before = [bytes(r) for r in lab.controller.tables[1]]
        with pytest.raises(ServiceValidationError, match="not one of its Auto/Manual outputs"):
            await _call(lab, instance=h.INSTANCE, output=5, mode="manual", value=1)
        with pytest.raises(ServiceValidationError, match="locked"):  # safety pattern in the controller's own texts
            await _call(lab, entity_id=ids[(h.INSTANCE, 3)], mode="manual", value=1)
        with pytest.raises(ServiceValidationError, match="only with Manual"):
            await _call(lab, entity_id=ids[(h.INSTANCE, 1)], mode="auto", value=1)
        with pytest.raises(ServiceValidationError, match="digital"):
            await _call(lab, entity_id=ids[(h.INSTANCE, 1)], mode="manual", value=5)
        with pytest.raises(ServiceValidationError, match="not a BAS Wire Sheet output"):
            await _call(lab, entity_id="sensor.something_else", mode="auto")
        assert [bytes(r) for r in lab.controller.tables[1]] == before
    run(tmp_path, scenario)


def test_commissioning_pending_equipment_is_refused(tmp_path):
    async def scenario(lab):
        modes = await _attach(lab)
        with pytest.raises(ServiceValidationError, match="Commissioning"):
            await _call(lab, entity_id=_ids(modes)[(h.INSTANCE, 2)], mode="auto")
        assert tp.decode("OUT", bytes(lab.controller.tables[1][1]))["auto_manual"] == "manual"
    run(tmp_path, scenario, locked_equipment=[{"name": "Commissioning Pending", "pattern": r"PUMP\s*2"}])


def test_restricted_access_is_refused(tmp_path):
    async def scenario(lab):
        modes = await _attach(lab)
        assert lab.hass.states.get(_ids(modes)[(h.INSTANCE, 1)]).state == "auto"  # still read
        with pytest.raises(ServiceValidationError, match="full access"):
            await _call(lab, entity_id=_ids(modes)[(h.INSTANCE, 1)], mode="manual", value=1)
    run(tmp_path, scenario, devices_extra={"access": "restricted"})


def test_point_list_no_longer_takes_auto_manual_from_bacnet_flags(tmp_path):
    async def scenario(lab):
        await _attach(lab)
        f = bws.t3000._auto_manual
        assert f(lab.hass, h.INSTANCE, "OUT", 2) == "Manual" and f(lab.hass, h.INSTANCE, "OUT", 1) == "Auto"
        assert f(lab.hass, h.INSTANCE, "OUT", 7) == "Unknown" and f(lab.hass, h.INSTANCE, "VAR", 1) == "Unknown"
    run(tmp_path, scenario)


def test_options_round_trip_keeps_output_modes():
    from custom_components.bas_wiresheet.config_flow import conf_to_options, options_to_conf
    conf = options_to_conf({"devices": {"254": {"access": "full", "output_modes": "out1-12, OUT13"}}})
    assert conf["t3000"]["devices"][254]["output_modes"] == ["OUT1-12", "OUT13"]
    validated = bws.CONFIG_SCHEMA({DOMAIN: conf})[DOMAIN]
    assert conf_to_options(validated)["devices"]["254"]["output_modes"] == "OUT1-12, OUT13"
    assert "output_modes" not in options_to_conf({"devices": {"254": {"access": "full"}}})["t3000"]["devices"][254]
    with pytest.raises(Exception):
        bws.CONFIG_SCHEMA({DOMAIN: {"t3000": {"devices": {254: {"output_modes": ["VAR1"]}}}}})


def test_outputs_of_parses_ranges():
    from custom_components.bas_wiresheet.output_modes import outputs_of, state_of
    assert outputs_of({"output_modes": ["OUT1-3", "OUT13"]}) == [1, 2, 3, 13]
    assert outputs_of({}) == [] and outputs_of(None) == []
    assert state_of({"auto_manual": "manual", "hw_switch": "auto"}) == "manual"
    assert state_of({"auto_manual": "manual", "hw_switch": "off"}) == "off"


def test_sensors_name_their_output_entity_and_lock(tmp_path):
    """Dashboards find a symbol's Auto/Manual sensor through point_entity_id and show the lock before a hold."""
    async def scenario(lab):
        modes = await _attach(lab)
        modes.points = lambda inst: {1: "switch.unit_out1", 13: "number.unit_out13"}
        await modes.poll(False)
        await lab.hass.async_block_till_done()
        ids = _ids(modes)
        st1 = lab.hass.states.get(ids[(h.INSTANCE, 1)])
        assert st1.attributes["point_entity_id"] == "switch.unit_out1" and st1.attributes["locked"] is None
        assert st1.attributes["device"]
        assert lab.hass.states.get(ids[(h.INSTANCE, 13)]).attributes["point_entity_id"] == "number.unit_out13"
        st3 = lab.hass.states.get(ids[(h.INSTANCE, 3)])
        assert st3.attributes["point_entity_id"] is None and st3.attributes["locked"]  # FREEZE: safety
    run(tmp_path, scenario)


def test_override_script_is_served_and_loaded_on_every_page(tmp_path):
    from pathlib import Path
    js = Path(bws.__file__).parent / "frontend" / "bws-override.js"
    text = js.read_text()
    assert "HOLD_MS = 3000" in text and '"set_output_mode"' in text and "window.bwsOverride" in text

    async def scenario(lab):
        assert any(u.split("?")[0].endswith("/frontend/bws-override.js") and "?v=" in u for u in bws.frontend.extra_js)
    run(tmp_path, scenario)


def test_a_change_the_controller_does_not_keep_is_undone(tmp_path, monkeypatch):
    """Manual ON on a digital output whose value something else keeps writing OFF: the controller keeps Manual but not
    ON. The output must go back to how it was (Auto), not stay half changed in Manual OFF."""
    real = tp.write_struct
    calls = []

    def fighting(client, kind, index, raw):
        calls.append(bytes(raw))
        if len(calls) == 1:  # the requested change: Manual is kept, the value is overwritten by another writer
            raw = bytearray(raw)
            o = tp.OFFSETS["OUT"]
            raw[o["value"]:o["value"] + 4] = (0).to_bytes(4, "little", signed=True)
            raw[o["control"]] = 0
        return real(client, kind, index, bytes(raw))

    async def scenario(lab):
        modes = await _attach(lab)
        eid = _ids(modes)[(h.INSTANCE, 1)]
        monkeypatch.setattr(tp, "write_struct", fighting)
        with pytest.raises(HomeAssistantError, match=r"did not keep value; restored to AUTO"):
            await _call(lab, entity_id=eid, mode="manual", value=1)
        rec = tp.decode("OUT", bytes(lab.controller.tables[1][0]))
        assert rec["auto_manual"] == "auto" and len(calls) == 2
        hist = [e for e in lab.repo.audit() if e["action"] == "output_mode"]
        assert hist and hist[-1]["ok"] is False and "restored to AUTO" in hist[-1]["detail"]
    run(tmp_path, scenario)


def test_a_digital_manual_value_is_its_control_byte(tmp_path):
    """T3 firmware recomputes a digital output's value from its control byte: Manual ON must set control too."""
    async def scenario(lab):
        modes = await _attach(lab)
        eid = _ids(modes)[(h.INSTANCE, 1)]
        await _call(lab, entity_id=eid, mode="manual", value=1)
        rec = bytes(lab.controller.tables[1][0])
        assert rec[tp.OFFSETS["OUT"]["control"]] == 1 and tp.decode("OUT", rec)["value"] == 1
        await _call(lab, entity_id=eid, mode="manual", value=0)
        rec = bytes(lab.controller.tables[1][0])
        assert rec[tp.OFFSETS["OUT"]["control"]] == 0 and tp.decode("OUT", rec)["value"] == 0
    run(tmp_path, scenario)
