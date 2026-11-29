"""Execution of MCP tools: permission check, preview and approval for writes, single application, recorded outcomes."""
from __future__ import annotations

import asyncio
import logging
import time

from homeassistant.exceptions import HomeAssistantError

from . import approvals as ap
from . import policy, redact
from .bridge import CommandError
from .catalog import TOOLS, Ctx, Tool, outcome_of_error

_LOGGER = logging.getLogger(__name__)
DOMAIN = "bas_wiresheet"
APPLY_TIMEOUT_S = 600
BY_NAME = {t.name: t for t in TOOLS}


def store(data: dict) -> ap.Approvals:
    return data.setdefault("mcp_approvals", ap.Approvals())


async def _user(hass, user_id: str | None):
    user = await hass.auth.async_get_user(user_id) if user_id else None
    if user is None:
        raise HomeAssistantError("An authenticated Home Assistant user is required")
    return user


def _role(data: dict, user) -> str:
    conf = data["conf"]
    return "editor" if user.id in conf.get("editors", []) or (conf.get("admins_are_editors") and user.is_admin) else "operator"


def _check(data: dict, user, family: str) -> None:
    try:
        policy.check(data["conf"], user, family, _role(data, user))
    except policy.McpDenied as err:
        raise HomeAssistantError(str(err)) from None


async def call_tool(hass, user_id: str | None, name: str, args: dict) -> dict:
    """One MCP tool call by an authenticated user. Results and errors are redacted."""
    data = hass.data[DOMAIN]
    user = await _user(hass, user_id)
    try:
        with policy.acting_through_mcp():
            if name in OPERATION_TOOLS:
                result = await OPERATION_TOOLS[name][0](hass, data, user, args)
            else:
                tool = BY_NAME.get(name)
                if tool is None:
                    raise HomeAssistantError("Unknown tool")
                _check(data, user, tool.family)
                ctx = Ctx(hass, user, data)
                if tool.approval:
                    result = await _preview(ctx, tool, args)
                else:
                    result = await tool.run(ctx, args)
                    if tool.family != policy.BASE:
                        await data["repo"].add_audit({"by": f"{user.name} (MCP)", "action": f"mcp_{name}", "target": None, "ok": True, "detail": "Run through MCP"})
    except CommandError as err:
        raise HomeAssistantError(redact.text(f"{err.code}: {err.message}")) from None
    except HomeAssistantError as err:
        raise HomeAssistantError(redact.text(str(err))) from None
    except Exception as err:  # noqa: BLE001
        _LOGGER.exception("BAS Wire Sheet MCP: tool %s failed", name)
        raise HomeAssistantError(redact.text(f"{type(err).__name__}: {err}")) from None
    return redact.redact(result if isinstance(result, dict) else {"result": result})


async def _preview(ctx: Ctx, tool: Tool, args: dict) -> dict:
    target, summary, state = await tool.plan(ctx, args)
    op = store(ctx.data).create(tool.name, args, ctx.user, target, redact.redact(summary), state)
    await ctx.repo.add_audit({"by": f"{ctx.user.name} (MCP)", "action": f"mcp_{tool.name}", "target": target, "ok": True,
                              "detail": f"Preview {op.id}: waiting for operator approval"})
    _notify(ctx.hass, op)
    return {**op.public(), "next": "An operator approves it in BAS Wire Sheet > MCP Approvals; then call apply_operation with this operation_id."}


def _notify(hass, op) -> None:
    from homeassistant.components import persistent_notification
    persistent_notification.async_create(hass, f"{op.user_name} asks to run **{op.tool}** on {op.target}.\n\nReview it in BAS Wire Sheet > MCP Approvals.",
                                         title="BAS Wire Sheet: approval needed", notification_id=f"bws_mcp_{op.id}")


async def _finish(hass, data: dict, op: ap.Operation, outcome: str, result: dict) -> None:
    op.status, op.outcome, op.result = ap.DONE, outcome, redact.redact(result)
    await data["repo"].add_audit({"by": f"{op.user_name} (MCP)", "approved_by": op.decided_by, "action": f"mcp_{op.tool}", "target": op.target,
                                  "ok": outcome == "verified", "detail": f"{op.id} requested by {op.user_name}, approved by {op.decided_by}: {outcome}"
                                  + (f" - {redact.text(str(result.get('error') or result.get('detail') or ''))}" if outcome != "verified" else "")})


async def apply_operation(hass, data: dict, user, args: dict) -> dict:
    approvals = store(data)
    op = approvals.get(args["operation_id"])
    if op is not None and op.user_id == user.id and op.status in (ap.DONE, ap.APPLYING):
        return await get_operation(hass, data, user, args)  # a retry: the recorded result, never a second write
    tool = BY_NAME[op.tool] if op is not None and op.user_id == user.id else None
    if tool is not None:
        _check(data, user, tool.family)  # permissions as they are now
    approver = await hass.auth.async_get_user(op.decided_by_id) if tool is not None and op.decided_by_id else None
    try:
        op = approvals.claim(args["operation_id"], user)
    except ValueError as err:
        raise HomeAssistantError(str(err)) from None
    if approver is None or _role(data, approver) != "editor" or policy.is_agent(data["conf"], approver.id):
        op.status = ap.STALE
        raise HomeAssistantError("The approval is no longer valid (the approver's role changed); make a new preview")
    ctx = Ctx(hass, user, data)
    try:  # the same preview again: anything that changed since the operator looked asks for a new one
        target, _summary, state = await tool.plan(ctx, op.args)
    except (CommandError, HomeAssistantError) as err:
        op.status = ap.STALE
        raise HomeAssistantError(redact.text(f"Nothing was written: the change can no longer be made ({getattr(err, 'message', err)}); make a new preview")) from None
    same = tool.unchanged(op.state, state) if tool.unchanged else ap.digest(op.state) == ap.digest(state)
    if target != op.target or not same:
        op.status = ap.STALE
        await data["repo"].add_audit({"by": f"{user.name} (MCP)", "approved_by": op.decided_by, "action": f"mcp_{op.tool}", "target": op.target,
                                      "ok": False, "detail": f"{op.id}: the target changed after the preview; nothing was written"})
        raise HomeAssistantError("Nothing was written: the target changed after the preview; make a new preview")
    try:
        # shielded: if it takes too long the write still runs to its end and is recorded by the panel flow
        outcome, result = await asyncio.wait_for(asyncio.shield(hass.async_create_task(tool.apply(ctx, op.args))), APPLY_TIMEOUT_S)
    except CommandError as err:
        await _finish(hass, data, op, outcome_of_error(err), {"error": f"{err.code}: {err.message}"})
    except Exception as err:  # noqa: BLE001 - including a timeout: what was written cannot be told
        _LOGGER.exception("BAS Wire Sheet MCP: applying %s failed", op.tool)
        await _finish(hass, data, op, "state_unknown", {"error": f"{type(err).__name__}: {err}"})
    else:
        if outcome is None:  # a background job: the outcome is recorded when it ends
            op.job, op.result = result["job"], redact.redact(result)
        else:
            await _finish(hass, data, op, outcome, result if isinstance(result, dict) else {"result": result})
    return await get_operation(hass, data, user, args)


async def _settle_job(hass, data: dict, op: ap.Operation) -> None:
    if op.status != ap.APPLYING or not op.job:
        return
    job = data["snapshots"].jobs.get(op.job)
    if job is None:
        await _finish(hass, data, op, "state_unknown", {"job": op.job, "error": "The job is no longer known"})
    elif job["state"] != "running":
        result = job.get("result") or {}
        status = result.get("status") or "uncertain"
        await _finish(hass, data, op, {"ok": "verified", "partial": "partial", "failed": "failed"}.get(status, "state_unknown"),
                      {"job": op.job, "error": job.get("error"), **result})


async def get_operation(hass, data: dict, user, args: dict) -> dict:
    op = store(data).get(args["operation_id"])
    if op is None or op.user_id != user.id:
        raise HomeAssistantError("Unknown operation for this user (previews do not survive a restart of Home Assistant)")
    await _settle_job(hass, data, op)
    out = op.public()
    if op.job and op.status == ap.APPLYING:
        job = data["snapshots"].jobs.get(op.job) or {}
        out["progress"] = {"job": op.job, "done": job.get("done"), "total": job.get("total"), "state": job.get("state")}
    if op.outcome in ("state_unknown", "partial"):
        out["reconcile"] = "Read the target again (read_program, controller_faceplate, nodered_status) and use reconcile_slot for programs; backups are kept."
    return out


async def list_operations(hass, data: dict, user, args: dict) -> dict:
    items = [o for o in (store(data).get(i) for i in list(store(data).items)) if o.user_id == user.id]
    for o in items:
        await _settle_job(hass, data, o)
    return {"operations": [o.public() for o in reversed(items)]}


async def cancel_operation(hass, data: dict, user, args: dict) -> dict:
    op = store(data).get(args["operation_id"])
    if op is None or op.user_id != user.id or op.status not in (ap.PENDING, ap.APPROVED):
        raise HomeAssistantError("No pending operation with that id")
    op.status, op.expires = ap.EXPIRED, time.time()
    return op.public()


def _base(fn):
    async def run(hass, data, user, args):
        _check(data, user, policy.BASE)
        return await fn(hass, data, user, args)
    return run


# name -> (handler, description, params)
OPERATION_TOOLS = {
    "apply_operation": (_base(apply_operation), "Apply an approved operation, once. A retry returns the recorded result without writing again.", {"operation_id": str}),
    "get_operation": (_base(get_operation), "Status, progress and outcome of an operation.", {"operation_id": str}),
    "list_operations": (_base(list_operations), "Your operations and their outcomes.", {}),
    "cancel_operation": (_base(cancel_operation), "Withdraw a preview that was not applied.", {"operation_id": str}),
}
