"""Who may use which MCP tools.

MCP is off until an administrator turns it on. A new connection can read, simulate, validate and compile, as far as its
Home Assistant user could in the panel. Every family that writes is enabled separately, and only for users declared as
MCP agents: non-administrator Home Assistant accounts that act through MCP and nowhere else (the panel's write commands
refuse them, and they can never approve an operation).
"""
from __future__ import annotations

from contextlib import contextmanager
from contextvars import ContextVar
from typing import Any

BASE = "read"  # read, simulate, validate, compile: no family needed beyond MCP being enabled
FAMILIES = {
    "sheets": "Create, edit, import, duplicate and delete sheets and their revisions; who may edit a sheet",
    "runtime": "Start and stop monitoring sheets in Home Assistant",
    "points": "Write and configure controller points; initialize and adjust exposed HVAC parameters",
    "programs": "Load, replace, start, stop, remove and restore Control Basic programs; reconcile slots",
    "operations": "Schedules, PID loops, RS-485 ports, alarms and program checks",
    "backups": "Take, manage and restore controller backups",
    "nodered": "Deploy and roll back on the Node-RED test target",
    "configuration": "Discover and add controllers",
}


class McpDenied(Exception):
    """The connection may not use this tool."""


def settings(conf: dict) -> dict[str, Any]:
    m = conf.get("mcp") or {}
    return {"enabled": bool(m.get("enabled")), "families": [f for f in m.get("families") or [] if f in FAMILIES],
            "agent_users": list(m.get("agent_users") or [])}


def is_agent(conf: dict, user_id: str | None) -> bool:
    return bool(user_id) and user_id in settings(conf)["agent_users"]


def check(conf: dict, user, family: str, role: str) -> None:
    """Raise McpDenied unless this authenticated user may use a tool of `family`. role: the panel role of the user."""
    s = settings(conf)
    if not s["enabled"]:
        raise McpDenied("BAS Wire Sheet MCP access is turned off")
    if user is None or not getattr(user, "is_active", True):
        raise McpDenied("An authenticated Home Assistant user is required")
    if family == BASE:
        return
    if family not in s["families"]:
        raise McpDenied(f"The '{family}' operations are not enabled for MCP (an administrator enables each family)")
    if user.id not in s["agent_users"]:
        raise McpDenied("Write operations through MCP need a user declared as an MCP agent in the BAS Wire Sheet settings")
    if user.is_admin:
        raise McpDenied("An MCP agent must not be an administrator account (it could change its own limits)")
    if role != "editor":
        raise McpDenied("The MCP agent needs the Wire Sheet editor role for write operations")


# ---------------- writes by MCP agents go through MCP only ----------------
_ACTING: ContextVar[bool] = ContextVar("bas_wiresheet_mcp", default=False)


@contextmanager
def acting_through_mcp():
    token = _ACTING.set(True)
    try:
        yield
    finally:
        _ACTING.reset(token)


def write_refused(conf: dict, user_id: str | None) -> str | None:
    """Why a panel write is refused: an MCP agent's token used outside MCP would skip the approval."""
    if is_agent(conf, user_id) and not _ACTING.get():
        return "This user is an MCP agent: it makes changes only through the MCP tools, with operator approval"
    return None
