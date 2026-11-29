"""Runs one of the integration's own panel commands for an authenticated MCP user, so that the panel and MCP share the
same schema validation, permissions, locks, compiler, audit and recovery. Each tool names its command; clients cannot
choose one."""
from __future__ import annotations

import asyncio
import sys

DOMAIN = "bas_wiresheet"


class CommandError(Exception):
    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code, self.message = code, message


class Connection:
    """What a command handler needs. bas_mcp marks the request as coming through MCP."""

    bas_mcp = True

    def __init__(self, user) -> None:
        self.user, self.refresh_token_id, self.subscriptions = user, None, {}
        self.reply: tuple | None = None
        self._done = asyncio.get_running_loop().create_future()

    def send_result(self, _id, result=None) -> None:
        self._finish((True, result))

    def send_error(self, _id, code, message) -> None:
        self._finish((False, (code, message)))

    def send_message(self, _msg) -> None:
        pass

    def _finish(self, reply) -> None:
        if not self._done.done():
            self._done.set_result(reply)


async def command(hass, user, name: str, /, **args):
    integration = sys.modules[__package__.rsplit(".", 1)[0]]  # the handlers live in the integration package

    handler = getattr(integration, "ws_" + name)
    msg = {"id": 1, "type": f"{DOMAIN}/{name}", **args}
    schema = getattr(handler, "_ws_schema", False)
    if schema:
        try:
            msg = schema(msg)
        except Exception as err:  # noqa: BLE001 - voluptuous errors name the field
            raise CommandError("invalid_format", str(err)) from None
    conn = Connection(user)
    inner = getattr(handler, "__wrapped__", None)
    if inner is not None and asyncio.iscoroutinefunction(inner):
        await inner(hass, conn, msg)
    else:
        handler(hass, conn, msg)
    if not conn._done.done():
        raise CommandError("no_reply", "The command did not answer")
    ok, value = conn._done.result()
    if not ok:
        raise CommandError(*value)
    return value
