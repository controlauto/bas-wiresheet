"""Only Home Assistant administrators can change direct controller configuration."""
import asyncio
from types import SimpleNamespace
from unittest.mock import Mock

import pytest

import ha_harness as h
from homeassistant.exceptions import Unauthorized

ADDRESS = "192.0.2.10"


@pytest.mark.parametrize("user", [h.EDITOR, h.OPERATOR], ids=["non-admin-editor", "viewer"])
def test_add_direct_denies_non_admin_before_config_or_controller_access(user):
    # A configured editor must be rejected even when configuration and hardware are reachable.
    hass = Mock()
    connection = h.Conn(user)
    handler = h.bws.ws_t3_add_direct
    msg = handler._ws_schema({"id": 1, "type": "bas_wiresheet/t3_add_direct", "address": ADDRESS, "instance": h.INSTANCE})
    with pytest.raises(Unauthorized):
        handler(hass, connection, msg)
    assert hass.mock_calls == []


def test_admin_can_update_direct_controller_address(tmp_path, monkeypatch):
    async def scenario(lab):
        entry = SimpleNamespace(options={"devices": {str(h.INSTANCE): {"address": "192.0.2.11", "name": "Existing"}}})
        update = Mock()
        client = Mock()
        client.return_value.__enter__ = Mock(return_value=SimpleNamespace(identify=lambda: h.INSTANCE))
        client.return_value.__exit__ = Mock(return_value=False)
        done = asyncio.get_running_loop().create_future()

        class ReplyConnection(h.Conn):
            def send_result(self, mid, result=None):
                done.set_result(result)

            def async_handle_exception(self, msg, err):
                done.set_exception(err)

        handler = h.bws.ws_t3_add_direct
        msg = handler._ws_schema({"id": 1, "type": "bas_wiresheet/t3_add_direct", "address": ADDRESS, "instance": h.INSTANCE})
        with monkeypatch.context() as patch:
            patch.setattr(lab.hass.config_entries, "async_entries", Mock(return_value=[entry]))
            patch.setattr(lab.hass.config_entries, "async_update_entry", update)
            patch.setattr(h.bws.t3000_bacnet, "Client", client)
            handler(lab.hass, ReplyConnection(h.ADMIN), msg)
            assert await asyncio.wait_for(done, timeout=5) == {"added": True, "instance": h.INSTANCE}

        client.assert_called_once_with(ADDRESS, 47808, timeout=4.0, retries=4, gap=0.45)
        update.assert_called_once_with(entry, options={"devices": {str(h.INSTANCE): {"address": ADDRESS, "name": "Existing"}}})

    h.run(tmp_path, scenario)
