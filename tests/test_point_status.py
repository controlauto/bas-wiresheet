"""Input status byte and the controllers Program Watch reads."""
import pytest

import ha_harness as h

bws = h.bws
points = bws.t3000_points


def raw_input(status: int, range_: int = 4) -> bytes:
    raw = bytearray(46)
    raw[points.OFFSETS["IN"]["decom"]] = status
    raw[points.OFFSETS["IN"]["range"]] = range_
    raw[points.OFFSETS["IN"]["digital_analog"]] = 1
    return bytes(raw)


@pytest.mark.parametrize("byte,range_,expected", [
    (0x40, 4, "ok"),      # thermistor, healthy (as read from a T3-BB)
    (0x30, 20, "ok"),     # another signal type, healthy
    (0x41, 4, "open"),    # thermistor reading -40: nothing connected
    (0x42, 4, "short"),
    (0x4F, 4, "unknown"),
    (0x41, 0, "ok"),      # unused input: T3000 shows no fault
])
def test_input_status_is_the_low_nibble(byte, range_, expected):
    d = points.decode("IN", raw_input(byte, range_))
    assert d["sensor_status"] == expected
    assert "decommissioned" not in d


def test_program_watch_skips_disabled_controllers(monkeypatch):
    devices = [{"instance": 1, "entry": {"disabled": False}}, {"instance": 2, "entry": {"disabled": True}},
               {"instance": 3, "entry": {"device_address": "192.0.2.3"}}, {"instance": 4, "entry": {"disabled": True}}]
    configs = {1: {"allow_program_read": True}, 2: {"allow_program_read": True}, 3: {"allow_program_read": True, "address": "192.0.2.3"},
               4: {"allow_program_read": True, "address": "192.0.2.4"}}
    monkeypatch.setattr(bws.t3000, "list_devices", lambda hass, conf: devices)
    monkeypatch.setattr(bws, "_t3_effective", lambda hass, instance: configs[instance])
    hass = type("H", (), {"data": {bws.DOMAIN: {"conf": {}}}})()
    assert bws._watch_devices(hass) == [1, 3, 4]
