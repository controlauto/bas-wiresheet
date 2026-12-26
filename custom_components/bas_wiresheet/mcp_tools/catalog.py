"""The MCP tools. Each one names the panel command (or commands) it runs, the family that enables it and, for anything
that writes, how the change is previewed and how it is verified. There is no tool that runs an arbitrary command."""
from __future__ import annotations

import copy
import json
import sys
from dataclasses import dataclass
from typing import Any, Awaitable, Callable

import voluptuous as vol

from .. import exposure, protection, recovery, t3000_bacnet, t3000_snapshot
from ..compiler import tab_id
from .approvals import digest
from .bridge import CommandError, command
from .policy import BASE

S, I, F, BOOL = str, vol.Coerce(int), vol.Coerce(float), bool


@dataclass
class Tool:
    name: str
    family: str
    description: str
    params: dict
    commands: tuple[str, ...]
    run: Callable[["Ctx", dict], Awaitable[Any]] | None = None
    # approval tools: plan(ctx, args) -> (target, summary, state); apply(ctx, args) -> (outcome, result)
    plan: Callable | None = None
    apply: Callable | None = None
    unchanged: Callable[[Any, Any], bool] | None = None
    verify: str = "Reply of the command"

    @property
    def approval(self) -> bool:
        return self.plan is not None


class Ctx:
    def __init__(self, hass, user, data: dict) -> None:
        self.hass, self.user, self.data = hass, user, data

    async def call(self, name: str, /, **args):
        return await command(self.hass, self.user, name, **args)

    @property
    def repo(self):
        return self.data["repo"]

    async def sheet(self, args: dict) -> dict:
        """The sheet given inline, or the stored draft / revision of sheet_id."""
        if args.get("sheet"):
            return copy.deepcopy(args["sheet"])
        if not args.get("sheet_id"):
            raise CommandError("invalid", "Give a sheet or a sheet_id")
        got = await self.call("get", sheet_id=args["sheet_id"], **({"revision": args["revision"]} if args.get("revision") else {}))
        return copy.deepcopy(got["revision_sheet"] if args.get("revision") else got["draft"])


def passthrough(name: str):
    async def run(ctx: Ctx, args: dict):
        return await ctx.call(name, **args)
    return run


# ---------------- outcomes ----------------
def outcome_of_error(err: CommandError) -> str:
    """What a failed write left behind. Conservative: unless it is clear that nothing was written, the state is unknown."""
    if err.code in ("unauthorized", "not_allowed", "confirm", "invalid", "invalid_format", "not_found", "preview_stale", "preview_required",
                    "plan_required", "conflict", "no_backup", "nothing_to_rollback", "record", "not_loaded", "expose_init", "busy", "draft_conflict"):
        return "failed"
    text = err.message.lower()
    if "nothing was written" in text or "locked" in text or "not enabled" in text or "wrong controller" in text:
        return "failed"
    if "did not keep" in text or "read back" in text or "read-back" in text:
        return "partial"
    return "state_unknown"


def outcome_of_transfer(r: dict) -> str:
    if r.get("transfer") == "uncertain":
        return "state_unknown"
    if r.get("transfer") == "restored" or not r.get("ok"):
        return "failed"
    return "partial" if r.get("start") == "failed" or r.get("record_error") else "verified"


def outcome_of_nodered(status: str) -> str:
    return {"deployed": "verified", "removed": "verified", "not_applied": "failed", "verify_failed": "partial"}.get(status, "state_unknown")


def simple(name: str, confirm: Callable[[dict], str] | None = None):
    async def apply(ctx: Ctx, args: dict):
        r = await ctx.call(name, **args, **({"confirm": confirm(args)} if confirm else {}))
        return "verified", r
    return apply


# ---------------- read tools ----------------
async def t_capabilities(ctx: Ctx, args: dict):
    from .policy import FAMILIES, settings
    cat = await ctx.call("catalog")
    s = settings(ctx.data["conf"])
    return {"version": cat["version"], "your_role": cat["role"], "you_are_mcp_agent": ctx.user.id in s["agent_users"],
            "enabled_families": {f: FAMILIES[f] for f in s["families"]}, "disabled_families": sorted(set(FAMILIES) - set(s["families"])),
            "access_policy": cat.get("access_policy"),
            "configuration": await ctx.call("config_info"),
            "how_writes_work": "Write tools return a preview with an operation_id. An operator approves it in BAS Wire Sheet > MCP Approvals. "
                               "Then call apply_operation once. Outcomes: verified, partial, failed, state_unknown."}


async def t_list_sheets(ctx: Ctx, args: dict):
    rows = (await ctx.call("list"))["sheets"]
    q = (args.get("query") or "").lower()
    if q:
        rows = [r for r in rows if q in f"{r['name']} {r['id']} {r.get('instance') or ''} {r.get('program') or ''}".lower()]
    if args.get("mode"):
        rows = [r for r in rows if r.get("mode") == args["mode"]]
    conflicts = sorted({s["target"] for r in rows for s in r.get("slots", []) if s.get("conflict") or s.get("status") == "uncertain"})
    return {"sheets": rows, "slots_needing_reconciliation": conflicts}


async def t_recovery_check(ctx: Ctx, args: dict):
    check = await ctx.call("t3_readback_check", **args)
    rows = (await ctx.call("recovery_status", **args))["programs"]
    return {"check": check, "program": rows[0] if rows else None}


async def t_export_sheet(ctx: Ctx, args: dict):
    sheet = await ctx.sheet(args)
    return {"filename": f"{sheet['id']}.wiresheet.json", "sheet": sheet}


async def t_catalog(ctx: Ctx, args: dict):
    blocks = (await ctx.call("catalog"))["catalog"]["blocks"]
    if args.get("type"):
        if args["type"] not in blocks:
            raise CommandError("not_found", "Unknown block type")
        return {"type": args["type"], "block": blocks[args["type"]]}
    return {"blocks": {k: {"label": v.get("label"), "category": v.get("category"), "description": v.get("description")}
                       for k, v in blocks.items() if not args.get("category") or v.get("category") == args["category"]}}


async def t_templates(ctx: Ctx, args: dict):
    items = (await ctx.call("templates"))["templates"]
    if args.get("template_id"):
        t = next((t for t in items if t["template"]["id"] == args["template_id"]), None)
        if not t:
            raise CommandError("not_found", "Unknown template")
        return t["template"]
    return {"templates": [{k: t["template"].get(k) for k in ("id", "name", "description", "mode")} for t in items]}


async def t_validate(ctx: Ctx, args: dict):
    return await ctx.call("validate", sheet=await ctx.sheet(args))


async def t_compile(ctx: Ctx, args: dict):
    return await ctx.call("t3_compile", sheet=await ctx.sheet(args))


async def t_compare_revisions(ctx: Ctx, args: dict):
    a = await ctx.sheet({"sheet_id": args["sheet_id"], "revision": args["from_revision"]})
    b = await ctx.sheet({"sheet_id": args["sheet_id"], **({"revision": args["to_revision"]} if args.get("to_revision") else {})})
    out = {}
    for kind in ("blocks", "wires"):
        x, y = ({i["id"]: {k: v for k, v in i.items() if not (args.get("ignore_positions", True) and k == "position")} for i in s.get(kind, [])} for s in (a, b))
        out[kind] = {"added": [y[k] for k in sorted(set(y) - set(x))], "removed": [x[k] for k in sorted(set(x) - set(y))],
                     "changed": [{"id": k, "before": x[k], "after": y[k]} for k in sorted(set(x) & set(y)) if x[k] != y[k]]}
    out["settings"] = {k: {"before": a.get(k), "after": b.get(k)} for k in ("name", "description", "t3000", "equipment") if a.get(k) != b.get(k)}
    return out


async def t_trace(ctx: Ctx, args: dict):
    """What feeds a block and what it feeds, following wires (the panel's Trace Signal)."""
    sheet = await ctx.sheet(args)
    blocks = {b["id"]: b for b in sheet.get("blocks", [])}
    if args["block"] not in blocks:
        raise CommandError("not_found", "No block with that id")

    def walk(near: str, far: str):
        seen, queue, edges = {args["block"]}, [args["block"]], []
        while queue:
            here = queue.pop(0)
            for w in sheet.get("wires", []):
                if w[near]["block"] != here:
                    continue
                edges.append(f"{w['from']['block']}.{w['from']['port']} -> {w['to']['block']}.{w['to']['port']}")
                other = w[far]["block"]
                if other not in seen:
                    seen.add(other)
                    queue.append(other)
        return [{"id": i, "type": blocks[i]["type"], "label": blocks[i].get("label"), "point": (blocks[i].get("params") or {}).get("point")
                 or (blocks[i].get("params") or {}).get("entity_id")} for i in seen if i != args["block"] and i in blocks], edges

    up, up_edges = walk("to", "from")
    down, down_edges = walk("from", "to")
    return {"block": args["block"], "upstream": up, "downstream": down, "wires": sorted(set(up_edges + down_edges))}


async def t_scenarios(ctx: Ctx, args: dict):
    from . import simulate
    found = await ctx.hass.async_add_executor_job(simulate.scenarios)
    return {"scenarios": [{"name": s["name"], "duration_s": s["duration_s"], "t3000": bool(s.get("t3000")), "description": s.get("description", "")}
                          for s in found.values()]}


def _session(ctx: Ctx, args: dict):
    s = ctx.data.setdefault("mcp_sessions", {}).get(args["simulation_id"])
    if not s or s.owner != ctx.user.id:
        raise CommandError("not_found", "Unknown simulation (it is private to the user who started it)")
    return s


def _sample(rows: list[dict], every: int) -> list[dict]:
    return [r for i, r in enumerate(rows) if i % every == 0 or i == len(rows) - 1]


async def t_sim_start(ctx: Ctx, args: dict):
    from . import simulate
    scenario = None
    if args.get("scenario"):
        scenario = (await ctx.hass.async_add_executor_job(simulate.scenarios)).get(args["scenario"])
        if not scenario:
            raise CommandError("not_found", "Unknown scenario")
    sheet = await ctx.sheet(args)
    try:
        session = await ctx.hass.async_add_executor_job(simulate.Session, sheet, scenario, ctx.user.id)
        rows = await ctx.hass.async_add_executor_job(session.advance, args.get("seconds") or (scenario or {}).get("duration_s") or 1)
    except (ValueError, KeyError) as err:
        raise CommandError("invalid", str(err)) from None
    store = ctx.data.setdefault("mcp_sessions", {})
    store[session.id] = session
    for old in list(store)[:-simulate.MAX_SESSIONS]:
        del store[old]
    return {**session.info(), "timeline": _sample(rows, args.get("sample_every") or 10)}


async def t_sim_advance(ctx: Ctx, args: dict):
    session = _session(ctx, args)
    try:
        rows = await ctx.hass.async_add_executor_job(session.advance, args.get("seconds") or 1, args.get("inputs"))
    except (ValueError, KeyError) as err:
        raise CommandError("invalid", str(err)) from None
    return {**session.info(), "timeline": _sample(rows, args.get("sample_every") or 1)}


async def t_sim_results(ctx: Ctx, args: dict):
    session = _session(ctx, args)
    return {**session.info(), "blocks": session.blocks(), "timeline": _sample(session.timeline, args.get("sample_every") or 1)}


async def t_live(ctx: Ctx, args: dict):
    item = ctx.data["live"].get(args["sheet_id"])
    running = (await ctx.call("sheet_run_status"))["sheets"].get(args["sheet_id"])
    if not item:
        return {"running_in_home_assistant": running, "snapshot": None, "note": "No live data: the sheet is not running"}
    snap = item["data"]
    return {"running_in_home_assistant": running, "received_at_ms": item["received_at"], "revision": snap.get("revision"),
            "displays": snap.get("displays"), "outputs": {k: v.get("outputs") for k, v in snap.get("blocks", {}).items()}}


async def t_published(ctx: Ctx, args: dict):
    return {"sensors": [{"entity_id": s.entity_id, "state": s.state, "unit": s.attributes.get("unit_of_measurement"),
                         "revision": s.attributes.get("revision")} for s in ctx.hass.states.async_all("sensor")
                        if s.attributes.get("sheet_id") == args["sheet_id"] or s.entity_id == f"sensor.bas_wiresheet_{args['sheet_id'].replace('-', '_')}"]}


async def t_faceplate(ctx: Ctx, args: dict):
    out = {}
    for kind in ("IN", "OUT", "VAR"):
        if args.get("category") and kind != args["category"]:
            continue
        r = await ctx.call("t3_point_table", instance=args["instance"], category=kind)
        out[kind], stale = r["points"], r["stale"]
        out["stale"] = out.get("stale", False) or stale
    return out


async def t_compare_program(ctx: Ctx, args: dict):
    sheet = await ctx.sheet(args)
    built = await ctx.call("t3_compile", sheet=sheet)
    if not built.get("code_hex"):
        return {"compiles": False, "issues": built.get("issues")}
    read = await ctx.call("t3_program_read", instance=args["instance"], slot=args["slot"])
    return {"compiles": True, "sheet_bytes": built["length"], "controller_bytes": read.get("used"),
            "same_logic": built.get("logic") == read.get("logic"), "same_bytecode": built.get("sha256") == read.get("sha256"),
            "sheet_listing": built.get("listing"), "controller_listing": read.get("listing"), "writes": built.get("writes"), "reads": built.get("reads")}


async def t_audit(ctx: Ctx, args: dict):
    items = (await ctx.call("history", limit=2000))["items"]

    def keep(r):
        if args.get("user") and args["user"].lower() not in str(r.get("by", "")).lower():
            return False
        if args.get("controller") and f":{args['controller']}" not in f"{r.get('target') or ''}:" and str(args["controller"]) not in str(r.get("target_label", "")):
            return False
        if args.get("sheet_id") and r.get("sheet") != args["sheet_id"]:
            return False
        return args.get("result") is None or (r.get("ok") is not False) == (args["result"] == "ok")

    rows = [r for r in items if keep(r)]
    return {"total": len(rows), "items": rows[: args.get("limit") or 100]}


# ---------------- sheet editing (records only) ----------------
async def t_save(ctx: Ctx, args: dict):
    return await ctx.call("save_draft", **args)


async def t_edit(ctx: Ctx, args: dict):
    got = await ctx.call("get", sheet_id=args["sheet_id"])
    sheet = copy.deepcopy(got["draft"])
    version = args.get("expected_version", got.get("draft_version"))
    blocks = {b["id"]: b for b in sheet.get("blocks", [])}
    wires = {w["id"]: w for w in sheet.get("wires", [])}
    for i, change in enumerate(args["changes"]):
        op = change.get("op")
        try:
            if op == "add_block":
                if change["block"]["id"] in blocks:
                    raise CommandError("invalid", f"Change {i + 1}: block id already used")
                blocks[change["block"]["id"]] = {"position": {"x": 0, "y": 0}, "params": {}, **change["block"]}
            elif op == "update_block":
                b = blocks[change["id"]]
                b["params"] = {**b.get("params", {}), **change.get("params", {})}
                for key in ("label", "position", "expose"):
                    if key in change:
                        b[key] = change[key]
            elif op == "remove_block":
                del blocks[change["id"]]
                wires = {k: w for k, w in wires.items() if change["id"] not in (w["from"]["block"], w["to"]["block"])}
            elif op == "add_wire":
                if change["wire"]["id"] in wires:
                    raise CommandError("invalid", f"Change {i + 1}: wire id already used")
                wires[change["wire"]["id"]] = change["wire"]
            elif op == "remove_wire":
                del wires[change["id"]]
            elif op == "set":
                for key in ("name", "description", "t3000"):
                    if key in change:
                        sheet[key] = change[key]
            else:
                raise CommandError("invalid", f"Change {i + 1}: unknown op {op!r}")
        except KeyError as err:
            raise CommandError("invalid", f"Change {i + 1}: {err} not found or missing") from None
    sheet["blocks"], sheet["wires"] = list(blocks.values()), list(wires.values())
    return await ctx.call("save_draft", sheet=sheet, expected_version=version)


async def t_duplicate(ctx: Ctx, args: dict):
    sheet = await ctx.sheet({"sheet_id": args["sheet_id"]})
    sheet.update(id=args["new_id"], name=args["new_name"])
    if isinstance(sheet.get("t3000"), dict):
        sheet["t3000"].pop("template", None)  # a copy is not a member of the original template set
    return await ctx.call("save_draft", sheet=sheet, create=True)


async def t_import_prog(ctx: Ctx, args: dict):
    return await ctx.call("t3_prog_file", **args)


async def t_take_backup(ctx: Ctx, args: dict):
    r = await ctx.call("t3_snapshot_take", **args)
    return {**r, "next": "get_job with this job id"}


async def t_snapshot_meta(ctx: Ctx, args: dict):
    return await ctx.call("t3_snapshot_update", **args)


# ---------------- approval tools: plan and apply ----------------
async def p_send(ctx: Ctx, args: dict):
    sheet = await ctx.sheet({"sheet_id": args["sheet_id"]})
    built = await ctx.call("t3_compile", sheet=sheet)
    preview = await ctx.call("t3_send_preview", sheet=sheet)
    if preview.get("confirm"):  # the slot reports a program whose code is missing: a person decides that in the panel
        raise CommandError("inconsistent_readback", f"Program {preview['program']} reports a size but its code reads empty. Only an operator can replace it, in the panel, with a typed confirmation")
    target = f"controller {preview['instance']} program {preview['program']}"
    summary = {k: preview.get(k) for k in ("kind", "running", "same", "new_bytes", "writes", "reads", "diff", "listing", "warnings", "revision", "exposures")}
    summary["start_after_sending"] = args.get("start", True)
    state = {"code": built.get("sha256"), "kind": preview["kind"], "running": preview["running"], "diff": preview["diff"], "version": preview["draft_version"]}
    ctx.preview = (sheet, preview["token"])
    return target, summary, state


async def a_send(ctx: Ctx, args: dict):
    sheet, token = ctx.preview
    r = await ctx.call("t3_send_apply", token=token, sheet=sheet, start=args.get("start", True))
    return outcome_of_transfer(r), r


async def p_load(ctx: Ctx, args: dict):
    plan = await ctx.call("t3_upload_plan", **args)
    ctx.preview = plan["token"]
    summary = {k: v for k, v in plan.items() if k not in ("token", "expires_in_s")}
    return f"controller {plan['instance']} program {plan['program']}", summary, {k: plan[k] for k in ("sha256", "existing_bytes", "currently_on", "revision")}


async def a_load(ctx: Ctx, args: dict):
    r = await ctx.call("t3_upload_apply", token=ctx.preview)
    return outcome_of_transfer(r), r


async def p_code(ctx: Ctx, args: dict):
    check = await ctx.call("t3_code_check", **args)
    if not check.get("token"):
        raise CommandError("invalid", "The new code does not change the program")
    ctx.preview = check["token"]
    summary = {k: check[k] for k in ("diff", "added_writes", "removed_writes", "writes", "new_bytes", "running", "listing")}
    return f"controller {args['instance']} program {args['slot']}", summary, {k: check[k] for k in ("diff", "new_bytes", "running")}


async def a_code(ctx: Ctx, args: dict):
    r = await ctx.call("t3_code_apply", token=ctx.preview, confirm=f"PROGRAM {args['slot']}")
    return outcome_of_transfer(r), r


async def _slot(ctx: Ctx, args: dict) -> dict:
    r = await ctx.call("t3_program_read", instance=args["instance"], slot=args["slot"])
    status = r.get("status") or {}
    return {"on": status.get("on"), "used": r.get("used"), "logic": r.get("logic"), "label": status.get("label")}


def p_slot(action: str):
    async def plan(ctx: Ctx, args: dict):
        now = await _slot(ctx, args)
        summary = {"action": action, "program_now": now}
        if action == "restore":
            backups = ctx.repo.program_backups(f"t3000:{args['instance']}:{args['slot']}")
            if not backups:
                raise CommandError("no_backup", "No stored version for this program")
            summary["restores_version_saved_at"] = backups[-1]["saved_at"]
            kept = await ctx.hass.async_add_executor_job(recovery.versions, None, backups[-1:], args["instance"], args["slot"])
            summary["restores"] = {k: kept[0][k] for k in ("kind", "kind_label", "used", "listing")}
            if kept[0]["kind"] == recovery.SEED:
                summary["warning"] = "The stored previous version is a seed program (a placeholder), not a control program. For lost code use preview_program_recovery"
            now = {**now, "backup": backups[-1].get("id") or backups[-1]["saved_at"]}
        return f"controller {args['instance']} program {args['slot']}", summary, {k: now.get(k) for k in ("on", "used", "logic", "backup")}
    return plan


def a_slot(action: str):
    async def apply(ctx: Ctx, args: dict):
        r = await ctx.call("t3_slot_control", instance=args["instance"], slot=args["slot"], action=action, confirm=f"PROGRAM {args['slot']}")
        return "verified", r
    return apply


async def a_restore_code(ctx: Ctx, args: dict):
    r = await ctx.call("t3_code_restore", instance=args["instance"], slot=args["slot"], confirm=f"PROGRAM {args['slot']}")
    return outcome_of_transfer(r), r


async def p_reconcile(ctx: Ctx, args: dict):
    plan = await ctx.call("t3_reconcile_preview", **args)
    if not plan.get("token"):
        raise CommandError("invalid", plan.get("reason") or "Nothing to reconcile")
    ctx.preview = plan["token"]
    keys = ("decision", "keep", "supersede", "clear", "slot_logic")
    return f"records of controller {args['instance']} program {args['slot']}", {k: plan.get(k) for k in (*keys, "reason", "candidates")}, {k: plan.get(k) for k in keys}


async def a_reconcile(ctx: Ctx, args: dict):
    return "verified", await ctx.call("t3_reconcile_apply", token=ctx.preview)


async def p_point(ctx: Ctx, args: dict):
    res = await ctx.call("t3_points", device_id=args["device_id"])
    row = next((r for r in res["points"] if r["entity_id"] == args["entity_id"]), None)
    if not row or not row.get("writable"):
        raise CommandError("not_allowed", "This point cannot be written" + (f": {row.get('protection_reason') or row.get('protection')}" if row else ""))
    state = ctx.hass.states.get(args["entity_id"])
    name = f"{row['category']}{row['index']}"
    ctx.preview = name
    return f"{res['device'].get('name')} {name}", {"point": name, "label": row.get("label"), "port": row.get("port"), "current": state.state if state else None,
                                                     "new": args["value"]}, {"current": state.state if state else None, "protection": row.get("protection")}


async def a_point(ctx: Ctx, args: dict):
    name = ctx.preview
    r = await ctx.call("t3_point_write", **args, confirm=name)
    got = r.get("state")
    try:
        applied = float(got) == float(args["value"]) or (got in ("on", "off") and (got == "on") == bool(args["value"]))
    except (TypeError, ValueError):
        applied = False
    return ("verified" if applied else "state_unknown"), {**r, "note": None if applied else "Home Assistant does not show the new value yet: read the point again"}


def _config_fields(r: dict) -> dict:
    keys = ("description", "label", "auto_manual", "digital_analog", "range", "calibration", "filter", *(("value",) if r.get("auto_manual") == "manual" else ()))
    return {k: r.get(k) for k in keys if k in r}


async def p_point_config(ctx: Ctx, args: dict):
    now = await ctx.call("t3_point_config", instance=args["instance"], category=args["category"], index=args["index"])
    cur = {k: v for k, v in now.items() if k not in ("units_analog", "units_digital")}
    name = f"{args['category']}{args['index']}"
    warnings = []
    if cur.get("locked"):
        warnings.append(f"{name} is locked ({cur['locked']}): the change will be refused")
    else:
        lock = protection.point_lock(None, name, *(str(args["changes"].get(k) or "") for k in ("label", "description")))
        if lock:
            warnings.append(f"The new name marks {name} as a protected point ({lock}): afterwards it can no longer be changed from here")
    return f"controller {args['instance']} {name}", {"point": name, "current": cur, "changes": args["changes"], "warnings": warnings}, _config_fields(cur)


async def p_expose_init(ctx: Ctx, args: dict):
    sheet = await ctx.sheet({"sheet_id": args["sheet_id"]})
    st = await ctx.call("t3_expose_status", sheet=sheet)
    items = [x for x in st["items"] if x["key"] in args["keys"]]
    if len(items) != len(set(args["keys"])):
        raise CommandError("not_found", "Unknown exposed parameter key")
    return f"VARs of {args['sheet_id']}", {"items": items}, [[x["key"], x.get("var"), x.get("value")] for x in items]


async def a_expose_init(ctx: Ctx, args: dict):
    r = await ctx.call("t3_expose_init", sheet_id=args["sheet_id"], keys=args["keys"], confirm="INITIALIZE")
    return ("verified" if not r["refused"] else "partial" if r["initialized"] else "failed"), r


async def p_expose_set(ctx: Ctx, args: dict):
    mgr = ctx.data["exposures"]
    meta = ctx.repo.exposure_registry().get(args["key"])
    if not meta:
        raise CommandError("not_found", "Unknown exposed parameter")
    current = mgr.values.get((int(meta["instance"]), meta["var"]))
    return f"controller {meta['instance']} {meta['var']}", {"parameter": exposure.entity_name(meta) if meta.get("block_label") else args["key"], "var": meta["var"],
                                                            "current": current, "new": args["value"]}, {"var": meta["var"], "current": current}


async def p_schedule(ctx: Ctx, args: dict):
    cur = await ctx.call("t3_schedule_get", instance=args["instance"], kind=args["kind"], index=args["index"])
    name = f"{'WR' if args['kind'] == 'weekly' else 'AR'}{args['index']}"
    return f"controller {args['instance']} {name}", {"current": cur, "changes": args["changes"]}, {k: v for k, v in cur.items() if k != "value"}


async def p_pid(ctx: Ctx, args: dict):
    loops = (await ctx.call("t3_pids", instance=args["instance"]))["loops"]
    cur = next(x for x in loops if x["index"] == args["index"])
    stable = {k: v for k, v in cur.items() if k not in ("input_value", "output", "setpoint_value")}
    return f"controller {args['instance']} PID{args['index']}", {"current": cur, "changes": args["changes"]}, stable


async def p_port(ctx: Ctx, args: dict):
    cur = await ctx.call("t3_settings", instance=args["instance"])
    port = next((p for p in cur.get("ports", []) if p.get("port") == args["port"]), None)
    return f"controller {args['instance']} {args['port']}", {"current": port, "changes": {k: args[k] for k in ("mode", "baud") if k in args}}, port


async def p_alarm(ctx: Ctx, args: dict):
    alarms = (await ctx.call("t3_alarms", instance=args["instance"]))["alarms"]
    cur = next((a for a in alarms if a.get("index") == args["index"]), None)
    if not cur:
        raise CommandError("not_found", f"Alarm {args['index']} is empty")
    return f"controller {args['instance']} alarm {args['index']}", {"alarm": cur, "action": args["action"]}, {k: cur.get(k) for k in ("message", "time_s", "acknowledged")}


async def _snapshot_meta(ctx: Ctx, instance: int, snapshot: str) -> dict:
    rows = (await ctx.call("t3_snapshots", instance=instance))["snapshots"]
    meta = next((s for s in rows if s["id"] == snapshot), None)
    if not meta:
        raise CommandError("not_found", "Unknown backup")
    return meta


async def p_delete_backup(ctx: Ctx, args: dict):
    meta = await _snapshot_meta(ctx, args["instance"], args["snapshot"])
    return f"backup {args['snapshot']}", {"backup": meta}, {"id": meta["id"], "pinned": meta.get("pinned")}


async def a_delete_backup(ctx: Ctx, args: dict):
    return "verified", await ctx.call("t3_snapshot_update", instance=args["instance"], snapshot=args["snapshot"], delete=True)


async def _current_items(ctx: Ctx, instance: int, snapshot: str, items: list[str]) -> dict:
    """The persistent content of the items as the controller holds them now (read only)."""
    integration = sys.modules[__package__.rsplit(".", 1)[0]]
    snap = ctx.data["snapshots"].get(instance, snapshot)
    parsed = [t3000_snapshot.check_item(snap, instance, i) for i in items]

    def read(client):
        out = {}
        for item, (kind, index) in zip(items, parsed):
            if kind == "program":
                code = client.read_code(index - 1)
                out[item] = [["code", code[:integration.t3000_bacnet.code_used_length(code)].hex()]]
            else:
                out[item] = [[name, rd().hex()] for name, _w, _wr, rd, _same in t3000_snapshot._parts(client, snap, kind, index)]
        return out

    try:
        return await integration._t3_run(ctx.hass, instance, integration._t3_require(ctx.hass, instance), read)
    except integration.T3_ERRORS as err:
        raise CommandError("t3000", f"Nothing was written: {err}") from None


def same_items(before: Any, after: Any) -> bool:
    """Equal apart from the bytes a controller updates by itself."""
    if set(before["items"]) != set(after["items"]) or before["snapshot"] != after["snapshot"]:
        return False
    for item, parts in before["items"].items():
        kind = item.partition(":")[0]
        for (name, x), (_n, y) in zip(parts, after["items"][item]):
            a, b = bytes.fromhex(x), bytes.fromhex(y)
            if a == b:
                continue
            if kind in t3000_snapshot.POINT_KINDS:
                if t3000_snapshot._point_same(kind)(a, b):
                    return False
            elif kind == "pid":
                if t3000_snapshot._pid_same(a, b):
                    return False
            elif name == "record":
                if t3000_snapshot._routine_same(t3000_snapshot.WEEKLY_LIVE if kind == "weekly" else t3000_snapshot.ANNUAL_LIVE)(a, b):
                    return False
            else:
                return False
    return True


async def p_restore(ctx: Ctx, args: dict):
    meta = await _snapshot_meta(ctx, args["instance"], args["snapshot"])
    try:
        now = await _current_items(ctx, args["instance"], args["snapshot"], args["items"])
    except (KeyError, t3000_bacnet.UploadRefused) as err:
        raise CommandError("invalid", str(err)) from None
    return f"controller {args['instance']}", {"backup": meta, "items": args["items"], "note": "A full backup is taken first"}, {"snapshot": args["snapshot"], "items": now}


async def a_restore(ctx: Ctx, args: dict):
    r = await ctx.call("t3_snapshot_restore", instance=args["instance"], snapshot=args["snapshot"], items=args["items"], confirm="RESTORE")
    return None, {"job": r["job"], "next": "get_operation reports progress and the outcome"}  # finishes in the background


async def p_deploy(ctx: Ctx, args: dict):
    preview = await ctx.call("deploy_preview", sheet_id=args["sheet_id"], revision=args["revision"])
    ctx.preview = preview["token"]
    current = ctx.data["previews"][preview["token"]]
    summary = {k: preview[k] for k in ("target_name", "label", "diff", "currently_deployed_rev", "backup", "warnings")}
    return f"Node-RED test tab of {args['sheet_id']}", summary, {"current": current["current_digest"], "payload": digest(current["payload"])}


async def a_deploy(ctx: Ctx, args: dict):
    r = await ctx.call("deploy", token=ctx.preview)
    return outcome_of_nodered(r["status"]), r


async def p_rollback(ctx: Ctx, args: dict):
    status = await ctx.call("target_status")
    rec = ctx.repo.get(args["sheet_id"])["deployments"]
    last = next((d for d in reversed(rec) if d.get("kind") == "deploy" and d["status"] not in ("rolled_back", "not_applied")), None)
    if not last:
        raise CommandError("nothing_to_rollback", "No deployment to roll back")
    client = ctx.data["nodered"].get("test")
    if client is None:
        raise CommandError("not_found", "No Node-RED test target is configured")
    try:
        current = await client.get_flow(tab_id(args["sheet_id"]))
    except Exception as err:  # noqa: BLE001
        raise CommandError("nodered", f"Nothing was written: {err}") from None
    return f"Node-RED test tab of {args['sheet_id']}", {"deployed_revision": last["rev"], "restores_revision": last.get("backup_of"),
                                                         "removes_tab": not last["backup"]["existed"], "target": status}, \
        {"current": digest(current), "record": [last["rev"], last["deployed_at"]]}


async def a_rollback(ctx: Ctx, args: dict):
    r = await ctx.call("rollback", sheet_id=args["sheet_id"], confirm="ROLLBACK")
    return outcome_of_nodered(r["status"]), r


async def p_delete_sheet(ctx: Ctx, args: dict):
    got = await ctx.call("get", sheet_id=args["sheet_id"])
    state = {"version": got.get("draft_version"), "revisions": len(got.get("revisions", [])), "deployments": len(got.get("deployments", []))}
    return f"sheet {args['sheet_id']}", {"name": got["draft"].get("name"), **state, "active_targets": got.get("active_targets")}, state


async def a_delete_sheet(ctx: Ctx, args: dict):
    return "verified", await ctx.call("delete_sheet", sheet_id=args["sheet_id"], confirm=args["sheet_id"])


async def p_access(ctx: Ctx, args: dict):
    got = await ctx.call("get", sheet_id=args["sheet_id"])
    before = sorted(got.get("access", {}).get("editors", []))
    return f"edit access of {args['sheet_id']}", {"editors_now": before or "every editor", "editors_after": sorted(args["editors"]) or "every editor"}, before


def p_runtime(start: bool):
    async def plan(ctx: Ctx, args: dict):
        got = await ctx.call("get", sheet_id=args["sheet_id"])
        running = (await ctx.call("sheet_run_status"))["sheets"].get(args["sheet_id"])
        revision = args.get("revision") or (got["revisions"][-1]["rev"] if got.get("revisions") else None)
        state = {"running": running and running["revision"], "revision": revision if start else None}
        return f"monitoring of {args['sheet_id']}", {"action": "start" if start else "stop", "running_revision": state["running"], "revision": state["revision"]}, state
    return plan


def a_runtime(start: bool):
    async def apply(ctx: Ctx, args: dict):
        r = await ctx.call("sheet_run", sheet_id=args["sheet_id"], enabled=start, **({"revision": args["revision"]} if start and args.get("revision") else {}))
        running = (await ctx.call("sheet_run_status"))["sheets"].get(args["sheet_id"])
        return ("verified" if bool(running) == start else "failed"), r
    return apply


async def p_add_controller(ctx: Ctx, args: dict):
    found = await ctx.call("t3_probe", address=args["address"])
    return f"controller at {args['address']}", {"found": found, "add_as": args}, {"found": json.dumps(found.get("instance", found), sort_keys=True, default=str)}


def _t(name, family, description, params, commands, run=None, **kw) -> Tool:
    return Tool(name, family, description, params, commands, run, **kw)


R = vol.Required
O = vol.Optional
INSTANCE = {R("instance"): I}
SLOT = {R("instance"): I, R("slot"): vol.All(I, vol.Range(min=1, max=16))}
SHEET = {O("sheet_id"): S, O("sheet"): dict}
CAT = vol.In(["IN", "OUT", "VAR"])

TOOLS: list[Tool] = [
    # ---- read, simulate, validate, compile ----
    _t("get_capabilities", BASE, "Version, your role, enabled operation families, access policy and configuration summary (no secrets).", {}, ("catalog", "config_info"), t_capabilities),
    _t("list_sheets", BASE, "Find sheets with their recorded slots, verification and conflicts.", {O("query"): S, O("mode"): vol.In(["monitoring", "t3000"])}, ("list",), t_list_sheets),
    _t("get_sheet", BASE, "Draft, revisions, deployments, access and runtime of a sheet, or one revision.", {R("sheet_id"): S, O("revision"): I}, ("get",), passthrough("get")),
    _t("export_sheet", BASE, "The sheet as importable JSON.", {R("sheet_id"): S, O("revision"): I}, ("get",), t_export_sheet),
    _t("simulator_status", BASE, "Virtual controllers running inside Home Assistant: simulated sensors, outputs, variables and programs (read only).",
       {O("instance"): I}, ("sim_status",), passthrough("sim_status")),
    _t("block_catalog", BASE, "All blocks, including HVAC components; give type for ports and parameters.", {O("category"): S, O("type"): S}, ("catalog",), t_catalog),
    _t("list_templates", BASE, "Templates, or the inputs of one template.", {O("template_id"): S}, ("templates",), t_templates),
    _t("check_template_values", BASE, "Check a T3000 template's point mapping without saving anything.",
       {R("template_id"): S, R("values"): dict}, ("create_from_template",),
       lambda ctx, a: ctx.call("create_from_template", template_id=a["template_id"], sheet_id="check", name="check", values=a["values"], dry_run=True)),
    _t("validate_sheet", BASE, "Validate a sheet (inline or by sheet_id/revision).", {**SHEET, O("revision"): I}, ("validate",), t_validate),
    _t("compile_t3000", BASE, "Compile a T3000 sheet to Control Basic: size, listing, points read and written. Nothing is sent.", {**SHEET, O("revision"): I}, ("t3_compile",), t_compile),
    _t("compare_revisions", BASE, "Differences between two revisions, or a revision and the draft.", {R("sheet_id"): S, R("from_revision"): I, O("to_revision"): I, O("ignore_positions"): BOOL}, ("get",), t_compare_revisions),
    _t("trace_signal", BASE, "Follow a block's signal upstream and downstream.", {R("block"): S, **SHEET, O("revision"): I}, ("get",), t_trace),
    _t("list_scenarios", BASE, "Bundled simulation scenarios.", {}, (), t_scenarios),
    _t("simulation_start", BASE, "Simulate a sheet, optionally with a scenario. Never touches equipment.", {**SHEET, O("scenario"): S, O("seconds"): F, O("sample_every"): I}, (), t_sim_start),
    _t("simulation_advance", BASE, "Run a simulation further, injecting inputs: {point, value} or {entity_id, sample | unavailable}.",
       {R("simulation_id"): S, O("seconds"): F, O("inputs"): [dict], O("sample_every"): I}, (), t_sim_advance),
    _t("simulation_results", BASE, "Block results and the whole timeline of a simulation, for export.", {R("simulation_id"): S, O("sample_every"): I}, (), t_sim_results),
    _t("live_monitoring", BASE, "Latest live results and data quality of a running sheet.", {R("sheet_id"): S}, ("subscribe_live", "sheet_run_status"), t_live),
    _t("entity_states", BASE, "Current Home Assistant states with sample times.", {R("entities"): [S]}, ("live_states",), passthrough("live_states")),
    _t("monitoring_status", BASE, "Sheets running inside Home Assistant.", {}, ("sheet_run_status",), passthrough("sheet_run_status")),
    _t("published_sensors", BASE, "Sensors a sheet publishes. Publishing is set on a Status Display block with edit_sheet.", {R("sheet_id"): S}, (), t_published),
    _t("point_history", BASE, "Trend data of an entity from the recorder.", {R("entity_id"): S, O("hours"): F}, ("point_history",), passthrough("point_history")),
    _t("list_controllers", BASE, "Controllers with access, model and communication status.", {}, ("t3_devices",), passthrough("t3_devices")),
    _t("controller_points", BASE, "Points of a controller as Home Assistant sees them, with protection and writability.", {R("device_id"): S}, ("t3_points",), passthrough("t3_points")),
    _t("controller_faceplate", BASE, "Every IN, OUT and VAR read from the controller: value, units, quality, Auto/Manual, lock.", {**INSTANCE, O("category"): CAT}, ("t3_point_table",), t_faceplate),
    _t("point_values", BASE, "Values of named points (IN1, VAR20).", {**INSTANCE, R("points"): [S]}, ("t3_point_values",), passthrough("t3_point_values")),
    _t("point_configuration", BASE, "Configuration of one point.", {**INSTANCE, R("category"): CAT, R("index"): I}, ("t3_point_config",), passthrough("t3_point_config")),
    _t("list_programs", BASE, "The 16 program slots of a controller.", INSTANCE, ("t3_program_list",), passthrough("t3_program_list")),
    _t("read_program", BASE, "Code and status of one program.", SLOT, ("t3_program_read",), passthrough("t3_program_read")),
    _t("program_runtime_state", BASE, "Timers and local variables of a program (live).", SLOT, ("t3_program_state",), passthrough("t3_program_state")),
    _t("compare_program", BASE, "Compare a sheet's compiled logic and bytecode with a controller program.", {**SLOT, **SHEET, O("revision"): I}, ("t3_compile", "t3_program_read"), t_compare_program),
    _t("export_programs", BASE, "Program text files and byte code as a zip (base64).", {**INSTANCE, O("source"): vol.In(["controller", "stored"])}, ("program_export",), passthrough("program_export")),
    _t("exposed_parameters", BASE, "HVAC parameters exposed to Home Assistant by a sheet and their status.", {R("sheet"): dict}, ("t3_expose_status",), passthrough("t3_expose_status")),
    _t("list_schedules", BASE, "Weekly and annual routines.", INSTANCE, ("t3_schedules",), passthrough("t3_schedules")),
    _t("get_schedule", BASE, "One routine.", {**INSTANCE, R("kind"): vol.In(["weekly", "annual"]), R("index"): I}, ("t3_schedule_get",), passthrough("t3_schedule_get")),
    _t("list_pid_loops", BASE, "The 16 PID controllers.", INSTANCE, ("t3_pids",), passthrough("t3_pids")),
    _t("controller_settings", BASE, "Panel number and RS-485 ports.", INSTANCE, ("t3_settings",), passthrough("t3_settings")),
    _t("list_alarms", BASE, "Controller alarm table.", INSTANCE, ("t3_alarms",), passthrough("t3_alarms")),
    _t("list_monitors", BASE, "Trend log definitions of a controller.", INSTANCE, ("t3_monitors",), passthrough("t3_monitors")),
    _t("check_readback", BASE, "Read a program slot several times to settle an inconsistent readback (size recorded, code empty). Read only.", SLOT,
       ("t3_readback_check",), passthrough("t3_readback_check")),
    _t("program_versions", BASE, "Stored copies of a program slot with their listings, newest first. Reads no controller.", SLOT,
       ("program_versions",), passthrough("program_versions")),
    _t("get_recovery_status", BASE, "Program Recovery: health of each program slot, whether its code is missing in the controller, the last good copy and whether it can be recovered. Reads no controller.",
       {O("instance"): I, O("slot"): I}, ("recovery_status",), passthrough("recovery_status")),
    _t("list_recovery_versions", BASE, "Stored copies of a program slot: which is the last good program, which are seed, empty, incomplete or damaged, with listings and differences. Reads no controller.",
       SLOT, ("recovery_versions",), passthrough("recovery_versions")),
    _t("check_program_readback", BASE, "Three separate reads of a program slot, then its recovery status. Needed before a recovery can be prepared. Read only.", SLOT,
       ("t3_readback_check", "recovery_status"), t_recovery_check),
    _t("validate_recovery", BASE, "Prove a stored copy (the last good one unless version is given): compile, recompile, digests, size, outputs and variables written, locks. Writes nothing.",
       {**SLOT, O("version"): S}, ("recovery_validate",), passthrough("recovery_validate")),
    _t("preview_program_recovery", BASE, "Exactly what recovering a lost program would write. Writes nothing and cannot be applied through MCP: an operator recovers it in the panel with a typed confirmation.",
       {**SLOT, O("version"): S}, ("recovery_preview",), passthrough("recovery_preview")),
    _t("get_recovery_result", BASE, "Recorded program recoveries and their verification: verified, failed or state unknown.",
       {O("recovery_id"): S, O("instance"): I, O("slot"): I}, ("recovery_result",), passthrough("recovery_result")),
    _t("project", BASE, "Controllers, equipment organization, and every program and sheet with the points it reads and writes, from stored copies.", {},
       ("project_get",), passthrough("project_get")),
    _t("program_watch", BASE, "Program Watch: stored versions, outside changes and which data is current.", {}, ("program_watch_status",), passthrough("program_watch_status")),
    _t("audit_history", BASE, "History of changes, filtered by user, controller, sheet or result.",
       {O("user"): S, O("controller"): I, O("sheet_id"): S, O("result"): vol.In(["ok", "failed"]), O("limit"): I}, ("history",), t_audit),
    _t("list_backups", BASE, "Controller backups.", INSTANCE, ("t3_snapshots",), passthrough("t3_snapshots")),
    _t("download_backup", BASE, "A backup's content as JSON.", {**INSTANCE, R("snapshot"): S}, ("t3_snapshot_download",), passthrough("t3_snapshot_download")),
    _t("compare_backups", BASE, "Differences between two backups.", {**INSTANCE, R("before"): S, R("after"): S}, ("t3_snapshot_compare",), passthrough("t3_snapshot_compare")),
    _t("get_job", BASE, "Progress and result of a long-running job (backup, restore).", {R("job"): S}, ("t3_job",), passthrough("t3_job")),
    _t("nodered_status", BASE, "Node-RED targets and their state.", {O("target"): S}, ("target_status",), passthrough("target_status")),

    # ---- sheets ----
    _t("create_sheets_from_template", "sheets", "Create the sheet(s) of a T3000 template: all or none.",
       {R("template_id"): S, R("sheet_id"): S, R("name"): S, R("values"): dict}, ("create_from_template",), passthrough("create_from_template")),
    _t("save_draft", "sheets", "Save a whole sheet as draft (create=true for a new one).", {R("sheet"): dict, O("create"): BOOL, O("expected_version"): I}, ("save_draft",), t_save),
    _t("import_sheet", "sheets", "Import sheet JSON as a draft.", {R("sheet"): dict, O("expected_version"): I}, ("import",), passthrough("import")),
    _t("edit_sheet", "sheets", "Change blocks and wires of a draft: op add_block, update_block, remove_block, add_wire, remove_wire or set.",
       {R("sheet_id"): S, R("changes"): [dict], O("expected_version"): I}, ("get", "save_draft"), t_edit),
    _t("duplicate_sheet", "sheets", "Copy a sheet under a new id.", {R("sheet_id"): S, R("new_id"): S, R("new_name"): S}, ("get", "save_draft"), t_duplicate),
    _t("save_revision", "sheets", "Save the draft as a revision.", {R("sheet_id"): S, O("note"): S}, ("commit",), passthrough("commit")),
    _t("restore_revision", "sheets", "Put a revision back into the draft.", {R("sheet_id"): S, R("revision"): I, O("expected_version"): I}, ("restore",), passthrough("restore")),
    _t("make_editable_copy", "sheets", "Editable copy of a sheet generated from a controller program (reads the controller).",
       {R("sheet_id"): S, O("work_vars"): [S]}, ("t3_make_editable",), passthrough("t3_make_editable")),
    _t("sheet_from_program", "sheets", "Create a documentation sheet from a controller program (read only on the controller).", SLOT, ("t3_program_to_sheet",), passthrough("t3_program_to_sheet")),
    _t("import_prog_file", "sheets", "Import a T3000 .prog file (base64) as sheets.", {R("data"): S, R("instance"): I, O("slot"): I}, ("t3_prog_file",), t_import_prog),
    _t("assign_exposed_vars", "sheets", "Pick free VARs for exposed parameters (reads the controller).", {R("sheet"): dict, R("count"): I}, ("t3_expose_assign",), passthrough("t3_expose_assign")),
    _t("delete_sheet", "sheets", "Delete a sheet and its revisions.", {R("sheet_id"): S}, ("delete_sheet",), plan=p_delete_sheet, apply=a_delete_sheet, verify="Command confirms deletion"),
    _t("set_sheet_access", "sheets", "Choose who may change a sheet.", {R("sheet_id"): S, R("editors"): [S]}, ("sheet_access",), plan=p_access, apply=simple("sheet_access")),

    # ---- monitoring runtime ----
    _t("start_monitoring", "runtime", "Run a monitoring revision inside Home Assistant.", {R("sheet_id"): S, O("revision"): I}, ("sheet_run",), plan=p_runtime(True), apply=a_runtime(True), verify="Runtime status read back"),
    _t("stop_monitoring", "runtime", "Stop a monitoring sheet.", {R("sheet_id"): S}, ("sheet_run",), plan=p_runtime(False), apply=a_runtime(False), verify="Runtime status read back"),

    # ---- points ----
    _t("write_point", "points", "Write a value to a writable point.", {R("device_id"): S, R("entity_id"): S, R("value"): F}, ("t3_points", "t3_point_write"),
       plan=p_point, apply=a_point, verify="Entity state after the write"),
    _t("configure_point", "points", "Change a point's label, description, Auto/Manual, value, units or calibration.",
       {**INSTANCE, R("category"): CAT, R("index"): I, R("changes"): dict}, ("t3_point_config", "t3_point_config_write"),
       plan=p_point_config, apply=simple("t3_point_config_write", lambda a: f"{a['category']}{a['index']}"), verify="Point read back and compared"),
    _t("initialize_exposed_parameters", "points", "Write design values into new VARs of adjustable parameters.", {R("sheet_id"): S, R("keys"): [S]},
       ("t3_expose_status", "t3_expose_init"), plan=p_expose_init, apply=a_expose_init, verify="VAR read back"),
    _t("set_exposed_parameter", "points", "Adjust an exposed HVAC parameter.", {R("key"): S, R("value"): F}, ("t3_expose_set",),
       plan=p_expose_set, apply=simple("t3_expose_set"), verify="VAR read back"),

    # ---- programs ----
    _t("send_program", "programs", "Send a sheet's draft to its program slot (load or replace), optionally starting it.", {R("sheet_id"): S, O("start"): BOOL},
       ("t3_send_preview", "t3_send_apply"), plan=p_send, apply=a_send, verify="Code read back; start verified separately"),
    _t("load_program", "programs", "Load a saved revision, leaving it stopped.", {R("sheet_id"): S, R("revision"): I, O("allow_replace"): BOOL},
       ("t3_upload_plan", "t3_upload_apply"), plan=p_load, apply=a_load, verify="Code read back"),
    _t("update_program_code", "programs", "Replace a program with edited Control Basic text.", {**SLOT, R("source"): S}, ("t3_code_check", "t3_code_apply"),
       plan=p_code, apply=a_code, verify="Code read back"),
    _t("restore_previous_program", "programs", "Put back the version stored before the last change.", SLOT, ("t3_code_restore",), plan=p_slot("restore"), apply=a_restore_code, verify="Code read back"),
    _t("start_program", "programs", "Start the program in a slot.", SLOT, ("t3_slot_control",), plan=p_slot("start"), apply=a_slot("start"), verify="Status read back"),
    _t("stop_program", "programs", "Stop the program in a slot.", SLOT, ("t3_slot_control",), plan=p_slot("stop"), apply=a_slot("stop"), verify="Status read back"),
    _t("remove_program", "programs", "Erase a stopped program.", SLOT, ("t3_slot_control",), plan=p_slot("remove"), apply=a_slot("remove"), verify="Erase read back"),
    _t("reconcile_slot", "programs", "Read a slot and settle which sheet its records belong to (records only).", SLOT, ("t3_reconcile_preview", "t3_reconcile_apply"),
       plan=p_reconcile, apply=a_reconcile, verify="Slot read again before applying"),

    # ---- operations ----
    _t("set_schedule", "operations", "Change a weekly or annual routine.", {**INSTANCE, R("kind"): vol.In(["weekly", "annual"]), R("index"): I, R("changes"): dict},
       ("t3_schedule_set",), plan=p_schedule, apply=simple("t3_schedule_set", lambda a: f"{'WR' if a['kind'] == 'weekly' else 'AR'}{a['index']}"), verify="Routine read back"),
    _t("set_pid_loop", "operations", "Tune a PID controller.", {**INSTANCE, R("index"): I, R("changes"): dict}, ("t3_pid_set",), plan=p_pid,
       apply=simple("t3_pid_set", lambda a: f"PID{a['index']}"), verify="Loop read back"),
    _t("set_port", "operations", "Change an RS-485 port mode or baud rate.", {**INSTANCE, R("port"): S, O("mode"): I, O("baud"): I}, ("t3_port_set",), plan=p_port,
       apply=simple("t3_port_set", lambda a: a["port"]), verify="Settings read back"),
    _t("acknowledge_or_delete_alarm", "operations", "Acknowledge or delete a controller alarm.", {**INSTANCE, R("index"): I, R("action"): vol.In(["acknowledge", "delete"])},
       ("t3_alarm_set",), plan=p_alarm, apply=simple("t3_alarm_set", lambda a: f"ALARM {a['index']}"), verify="Alarm table read back"),
    _t("run_program_check", "operations", "Read every program now (Program Watch). Read only on the controllers.", {}, ("program_watch_run",), passthrough("program_watch_run")),

    # ---- backups ----
    _t("take_backup", "backups", "Start a full backup of a controller (read only). Returns a job.", {**INSTANCE, O("note"): S}, ("t3_snapshot_take",), t_take_backup),
    _t("annotate_backup", "backups", "Change a backup's note or pin.", {**INSTANCE, R("snapshot"): S, O("note"): S, O("pinned"): BOOL}, ("t3_snapshot_update",), t_snapshot_meta),
    _t("delete_backup", "backups", "Delete a stored backup.", {**INSTANCE, R("snapshot"): S}, ("t3_snapshot_update",), plan=p_delete_backup, apply=a_delete_backup),
    _t("restore_backup", "backups", "Restore selected items of a backup (program:3, OUT:7, pid:1, weekly:1, annual:1).", {**INSTANCE, R("snapshot"): S, R("items"): [S]},
       ("t3_snapshot_restore", "t3_job"), plan=p_restore, apply=a_restore, unchanged=same_items, verify="Every written field read back per item"),

    # ---- Node-RED ----
    _t("deploy_to_nodered", "nodered", "Deploy a monitoring revision to the Node-RED test target.", {R("sheet_id"): S, R("revision"): I}, ("deploy_preview", "deploy"),
       plan=p_deploy, apply=a_deploy, verify="Whole tab read back and compared"),
    _t("rollback_nodered", "nodered", "Roll back the last deployment of a sheet.", {R("sheet_id"): S}, ("rollback",), plan=p_rollback, apply=a_rollback, verify="Whole tab read back"),

    # ---- configuration ----
    _t("probe_controller", "configuration", "Ask which controller answers at an address (read only).", {R("address"): S}, ("t3_probe",), passthrough("t3_probe")),
    _t("discover_controllers", "configuration", "Discover TEMCO controllers on the network (read only).", {O("refresh"): BOOL}, ("t3_discover",), passthrough("t3_discover")),
    _t("add_controller", "configuration", "Add a controller by IP address.", {R("address"): S, R("instance"): I, O("model"): S, O("name"): S}, ("t3_probe", "t3_add_direct"),
       plan=p_add_controller, apply=simple("t3_add_direct"), verify="Identity read from the controller"),
]

# panel commands that are not offered as tools, and why
NOT_EXPOSED = {
    "recovery_apply": "Replacing a program whose code was lost: only a person decides it, in the panel, with the typed confirmation",
    "recovery_export": "Download of the stored copies for a person; list_recovery_versions returns the same listings and digests",
    "program_accept": "An operator says that a change made outside the panel is known; a person decides it in the panel",
    "project_save": "Arrangement of the navigation tree in the panel (names and folders); the project tool reads it",
    "push_result": "Runtime-to-integration channel of the generated Node-RED tab (admin token), not an operator function",
    "t3_send_check": "Earlier form of Send; send_program uses t3_send_preview",
    "sim_control": "Simulated field changes on a virtual controller: panel Simulator view or the simulator_set_input service (administrators)",
    "t3_program_control": "Start/stop/remove by sheet; the slot tools start_program, stop_program and remove_program cover it",
}
