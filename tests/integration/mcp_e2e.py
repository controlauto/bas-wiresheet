#!/usr/bin/env python3
"""MCP integration test: a real MCP client against a real, isolated Home Assistant with the Model Context Protocol
Server integration, a simulated TEMCO controller and a simulated Node-RED. Nothing outside this machine is touched.

    python tests/integration/mcp_e2e.py [--port 8131]

Run it with a Python that has `homeassistant` and the requirements of its mcp_server integration installed (that also
provides the `mcp` client). Accounts, passwords and tokens are generated here and thrown away with the directory."""
from __future__ import annotations

import argparse
import asyncio
import json
import secrets
import shutil
import subprocess
import sys
import tempfile
import time
from pathlib import Path

import aiohttp

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "tests"))
sys.path.insert(0, str(ROOT))
from fake_nodered import FakeNodeRed  # noqa: E402
import importlib.util  # noqa: E402

_s = importlib.util.spec_from_file_location("sim_controller", ROOT / "tools" / "t3000c" / "sim_controller.py")
sim = importlib.util.module_from_spec(_s)
sys.modules["sim_controller"] = sim
_s.loader.exec_module(sim)
from mcp import ClientSession  # noqa: E402
import contextlib  # noqa: E402

import mcp.client.streamable_http as transport  # noqa: E402


@contextlib.asynccontextmanager
async def mcp_client(url: str, token: str):
    """(read, write) streams with either generation of the MCP Python SDK."""
    headers = {"Authorization": f"Bearer {token}"}
    if hasattr(transport, "streamablehttp_client"):  # mcp 1.x
        async with transport.streamablehttp_client(url, headers=headers) as streams:
            yield streams[0], streams[1]
    else:                                            # mcp 2.x
        async with transport.create_mcp_http_client(headers=headers) as http:
            async with transport.streamable_http_client(url, http_client=http) as streams:
                yield streams[0], streams[1]

INSTANCE = 900001
NR_PASSWORD = "FAKE-" + secrets.token_hex(8)
RESULTS: list[tuple[str, bool, str]] = []


def check(name: str, ok: bool, detail: str = "") -> None:
    RESULTS.append((name, bool(ok), detail))
    print(("PASS " if ok else "FAIL ") + name + (f"  [{detail[:200]}]" if detail and not ok else ""), flush=True)


class HA:
    def __init__(self, config: Path, port: int) -> None:
        self.config, self.port, self.base, self.proc = config, port, f"http://127.0.0.1:{port}", None

    def write(self, extra: str = "") -> None:
        (self.config / "configuration.yaml").write_text(
            f"homeassistant:\n  name: MCP test\n  time_zone: UTC\nhttp:\n  server_host: 127.0.0.1\n  server_port: {self.port}\n"
            "api:\nconfig:\nauth:\nonboarding:\nwebsocket_api:\nrecorder:\nhistory:\nlogger:\n  default: warning\n" + extra)

    async def start(self, session: aiohttp.ClientSession) -> None:
        self.proc = subprocess.Popen([sys.executable, "-m", "homeassistant", "-c", str(self.config), "--skip-pip"], cwd=self.config,
                                     stdout=open(self.config / "run.out", "a"), stderr=subprocess.STDOUT)
        for _ in range(240):
            try:
                async with session.get(f"{self.base}/api/onboarding") as r:
                    if r.status in (200, 401, 404):
                        await asyncio.sleep(4)
                        return
            except aiohttp.ClientError:
                pass
            await asyncio.sleep(0.5)
        raise RuntimeError("Home Assistant did not start: " + (self.config / "run.out").read_text()[-2000:])

    def stop(self) -> None:
        if self.proc:
            self.proc.terminate()
            self.proc.wait(timeout=90)


class WS:
    def __init__(self, ws) -> None:
        self.ws, self.n = ws, 0

    async def __call__(self, **msg):
        self.n += 1
        await self.ws.send_json({"id": self.n, **msg})
        while True:
            reply = await self.ws.receive_json()
            if reply.get("id") == self.n:
                return reply


async def connect(session, ha: HA, token: str) -> WS:
    ws = await session.ws_connect(ha.base + "/api/websocket", max_msg_size=0)
    await ws.receive_json()
    await ws.send_json({"type": "auth", "access_token": token})
    assert (await ws.receive_json())["type"] == "auth_ok"
    return WS(ws)


async def token_for(session, ha: HA, code: str) -> dict:
    async with session.post(f"{ha.base}/auth/token", data={"grant_type": "authorization_code", "code": code, "client_id": ha.base + "/"}) as r:
        return await r.json()


async def login(session, ha: HA, username: str, password: str) -> str:
    async with session.post(f"{ha.base}/auth/login_flow", json={"client_id": ha.base + "/", "handler": ["homeassistant", None], "redirect_uri": ha.base + "/"}) as r:
        flow = await r.json()
    async with session.post(f"{ha.base}/auth/login_flow/{flow['flow_id']}", json={"client_id": ha.base + "/", "username": username, "password": password}) as r:
        done = await r.json()
    return (await token_for(session, ha, done["result"]))["access_token"]


def text_of(result) -> str:
    return "".join(getattr(c, "text", "") for c in result.content)


def failed(result) -> bool:
    return bool(getattr(result, "isError", False) or getattr(result, "is_error", False))


async def run(port: int, controller, nodered, work: Path) -> None:
    config = work / "config"
    (config / "custom_components").mkdir(parents=True)
    shutil.copytree(ROOT / "custom_components" / "bas_wiresheet", config / "custom_components" / "bas_wiresheet",
                    ignore=shutil.ignore_patterns("__pycache__"))
    ha = HA(config, port)
    ha.write()
    admin_password, agent_password = secrets.token_urlsafe(18), secrets.token_urlsafe(18)
    async with aiohttp.ClientSession() as session:
        try:
            # ---- accounts: a person (owner) and a dedicated non-administrator agent ----
            await ha.start(session)
            async with session.post(f"{ha.base}/api/onboarding/users", json={"client_id": ha.base + "/", "name": "Operator", "username": "operator",
                                                                           "password": admin_password, "language": "en"}) as r:
                code = (await r.json())["auth_code"]
            admin = (await token_for(session, ha, code))["access_token"]
            a = await connect(session, ha, admin)
            agent_id = (await a(type="config/auth/create", name="MCP agent", group_ids=["system-users"]))["result"]["user"]["id"]
            await a(type="config/auth_provider/homeassistant/create", user_id=agent_id, username="mcpagent", password=agent_password)
            g = await connect(session, ha, await login(session, ha, "mcpagent", agent_password))
            agent_token = (await g(type="auth/long_lived_access_token", client_name="mcp-e2e", lifespan=1))["result"]
            await a.ws.close()
            await g.ws.close()
            ha.stop()

            # ---- configure BAS Wire Sheet with MCP ----
            ha.write(f"""bas_wiresheet:
  editors: ["{agent_id}"]
  mcp:
    enabled: true
    families: [sheets, programs, nodered, backups, runtime]
    agent_users: ["{agent_id}"]
  nodered_test:
    url: "{nodered.url}"
    ha_server_id: server1
    auth: basic
    username: fake-user
    password: "{NR_PASSWORD}"
  t3000:
    program_watch: false
    alarm_poll_s: 0
    devices:
      {INSTANCE}:
        address: "127.0.0.1:{controller.port}"
        access: full
        allow_program_read: true
        model: T3-BB
""")
            await ha.start(session)
            admin = await login(session, ha, "operator", admin_password)
            a = await connect(session, ha, admin)
            headers = {"Authorization": f"Bearer {admin}"}
            async with session.post(f"{ha.base}/api/config/config_entries/flow", headers=headers, json={"handler": "mcp_server"}) as r:
                flow = await r.json()
            async with session.post(f"{ha.base}/api/config/config_entries/flow/{flow['flow_id']}", headers=headers,
                                    json={"llm_hass_api": ["bas_wiresheet"]}) as r:
                made = await r.json()
            data = made.get("result") or {}
            async with session.post(f"{ha.base}/api/config/config_entries/options/flow", headers=headers, json={"handler": data.get("entry_id")}) as r:
                options = await r.json() if r.status == 200 else None
            if options and options.get("type") == "form":  # 2026.11+: choose only this API and let a non-administrator agent connect
                async with session.post(f"{ha.base}/api/config/config_entries/options/flow/{options['flow_id']}", headers=headers,
                                        json={"all_llm_apis": False, "llm_hass_api": ["bas_wiresheet"], "require_admin": False, "read_only": False}) as r:
                    made = {**made, "options": await r.json()}
            check("Model Context Protocol Server integration serves the BAS Wire Sheet API", made.get("type") == "create_entry"
                  and (made.get("options") or {}).get("type") in (None, "create_entry"), json.dumps(made))
            await asyncio.sleep(2)

            seen: list[str] = []
            async with mcp_client(f"{ha.base}/api/mcp", agent_token) as (read, write):
                async with ClientSession(read, write) as client:
                    await client.initialize()
                    tools = {t.name: t for t in (await client.list_tools()).tools}
                    check("tools are listed with input schemas", len(tools) > 60
                          and all(getattr(t, "inputSchema", None) or getattr(t, "input_schema", None) for t in tools.values()), str(len(tools)))

                    async def call(name, /, **args):
                        r = await client.call_tool(f"bas_{name}", args)
                        seen.append(text_of(r))
                        if failed(r):
                            return {"error": text_of(r)}
                        body = json.loads(text_of(r))
                        return body.get("result", body) if isinstance(body, dict) and set(body) <= {"success", "result"} else body

                    caps = await call("get_capabilities")
                    check("capabilities report the agent and its families", caps.get("you_are_mcp_agent") and "programs" in caps.get("enabled_families", {}), json.dumps(caps))
                    denied = await call("set_pid_loop", instance=INSTANCE, index=1, changes={"proportional": 1})
                    check("a family that is not enabled is refused", "not enabled" in denied.get("error", ""), json.dumps(denied))

                    # ---- simulation: the VAV + AHU demo ----
                    tpl = await call("list_templates", template_id="demo-vav-ahu")
                    demo = json.loads((config / "custom_components" / "bas_wiresheet" / "templates" / "demo-vav-ahu.json").read_text())
                    text = json.dumps(demo["sheets"][0]["sheet"])
                    for i in demo["template"]["inputs"]:
                        text = text.replace('"{{%s}}"' % i["key"], json.dumps(1 if i["kind"] == "integer" else i["default"]))
                    sheet = {**json.loads(text), "id": "demo", "name": "Demo"}
                    sim_run = await call("simulation_start", sheet=sheet, scenario="vav-ahu-static-reset", sample_every=30)
                    rows = {r["t"]: r["outputs"] for r in sim_run.get("timeline", [])}
                    check("VAV + AHU demo runs: pressure request raises the static setpoint, then trims",
                          bool(rows) and rows[60]["VAR9"] == 1 and rows[210]["VAR22"] > rows[30]["VAR22"] and rows[390]["VAR9"] == 0 and tpl, json.dumps(sim_run)[:300])

                    # ---- template -> sheets -> program: preview, approval, apply, read back ----
                    made_sheets = await call("create_sheets_from_template", template_id="hvac-vav-reheat", sheet_id="vav", name="VAV",
                                             values={"instance": str(INSTANCE), "damper": "OUT13", "reheat_valve": "OUT14"})
                    check("template creates the sheet", made_sheets.get("created") == ["vav"], json.dumps(made_sheets))
                    dup = await call("check_template_values", template_id="hvac-vav-reheat", values={"instance": str(INSTANCE), "damper": "OUT13", "reheat_valve": "OUT13"})
                    check("duplicate output is refused", "reheat_valve" in dup.get("issues", {}), json.dumps(dup))
                    op = await call("send_program", sheet_id="vav")
                    check("send returns a preview and writes nothing", op.get("status") == "pending_approval" and not controller.writes, json.dumps(op)[:300])
                    early = await call("apply_operation", operation_id=op["operation_id"])
                    check("apply before approval is refused", "Waiting for an operator" in early.get("error", "") and not controller.writes, json.dumps(early))
                    g = await connect(session, ha, agent_token)
                    self_ok = await g(type="bas_wiresheet/mcp_decide", operation_id=op["operation_id"], approve=True, fingerprint=op["fingerprint"])
                    check("the agent cannot approve with its own token", not self_ok.get("success"), json.dumps(self_ok))
                    bypass = await g(type="bas_wiresheet/t3_slot_control", instance=INSTANCE, slot=1, action="start")
                    check("the agent token cannot write through panel commands", not bypass.get("success") and "MCP agent" in bypass["error"]["message"], json.dumps(bypass))
                    long_lived = (await a(type="auth/long_lived_access_token", client_name="e2e-operator-llat", lifespan=1))["result"]
                    l = await connect(session, ha, long_lived)
                    by_token = await l(type="bas_wiresheet/mcp_decide", operation_id=op["operation_id"], approve=True, fingerprint=op["fingerprint"])
                    check("a long-lived access token cannot approve, even an administrator's", not by_token.get("success"), json.dumps(by_token))
                    ok = await a(type="bas_wiresheet/mcp_decide", operation_id=op["operation_id"], approve=True, fingerprint=op["fingerprint"])
                    check("the operator approves from an interactive session", ok.get("success"), json.dumps(ok))
                    done = await call("apply_operation", operation_id=op["operation_id"])
                    check("apply verifies by reading back", done.get("outcome") == "verified" and controller.writes, json.dumps(done)[:400])
                    count = len(controller.writes)
                    again = await call("apply_operation", operation_id=op["operation_id"])
                    check("a retry does not write again", again.get("outcome") == "verified" and len(controller.writes) == count, json.dumps(again)[:200])
                    program = await call("read_program", instance=INSTANCE, slot=1)
                    check("the program is read back from the controller", program.get("used", 0) > 0 and program["status"]["on"], json.dumps(program)[:200])

                    # ---- state changed between preview and apply ----
                    await call("edit_sheet", sheet_id="vav", changes=[{"op": "set", "description": "changed"}])
                    op2 = await call("stop_program", instance=INSTANCE, slot=1)
                    await a(type="bas_wiresheet/mcp_decide", operation_id=op2["operation_id"], approve=True, fingerprint=op2["fingerprint"])
                    controller.on[0] = False
                    stale = await call("apply_operation", operation_id=op2["operation_id"])
                    check("a change between preview and apply needs a new preview", "changed after the preview" in stale.get("error", ""), json.dumps(stale))

                    # ---- Node-RED ----
                    blocks = [{"id": "c", "type": "constant", "position": {"x": 0, "y": 0}, "params": {"value": 7, "value_type": "number"}},
                              {"id": "d", "type": "status_display", "position": {"x": 1, "y": 0}, "params": {"label": "Seven"}}]
                    await call("save_draft", create=True, sheet={"schema": "bas-wiresheet/1", "id": "moni", "name": "moni", "mode": "monitoring", "description": "",
                                                               "equipment": [], "blocks": blocks,
                                                               "wires": [{"id": "w", "from": {"block": "c", "port": "value"}, "to": {"block": "d", "port": "in"}}]})
                    await call("save_revision", sheet_id="moni")
                    for label, mutate, expected in (("a deploy is verified by reading the whole tab", None, "verified"),
                                                    ("same node ids with different content is not reported as deployed",
                                                     lambda nodes: [n.update(func="return null;") for n in nodes if n["type"] == "function"], "partial")):
                        op3 = await call("deploy_to_nodered", sheet_id="moni", revision=1)
                        await a(type="bas_wiresheet/mcp_decide", operation_id=op3.get("operation_id", ""), approve=True, fingerprint=op3.get("fingerprint", ""))
                        nodered.mutate = mutate
                        r = await call("apply_operation", operation_id=op3["operation_id"])
                        check(label, r.get("outcome") == expected, json.dumps(r)[:300])
                    nodered.mutate = None

                    # ---- a long job ----
                    job = await call("take_backup", instance=INSTANCE)
                    for _ in range(300):
                        state = await call("get_job", job=job["job"])
                        if state.get("state") != "running":
                            break
                        await asyncio.sleep(0.2)
                    check("a backup runs as a job with progress and result", state.get("state") == "done", json.dumps(state)[:300])

                    history = await call("audit_history", limit=200)
                    entry = [x for x in history.get("items", []) if x.get("approved_by")]
                    check("history records who requested, who approved and the read-back outcome", bool(entry) and "(MCP)" in entry[0]["by"], json.dumps(history)[:300])
                    check("no credential reaches the client", NR_PASSWORD not in "".join(seen) and "fake-user" not in "".join(seen))

            panel = await a(type="bas_wiresheet/catalog")
            check("the panel keeps working beside MCP", panel.get("success") and panel["result"]["mcp"]["enabled"], json.dumps(panel)[:200])
            listed = await a(type="bas_wiresheet/list")
            check("panel sheet list includes the MCP-made sheet", any(s["id"] == "vav" for s in listed["result"]["sheets"]))
            logs = (config / "run.out").read_text()
            check("no credential or token in Home Assistant's log", NR_PASSWORD not in logs and agent_token not in logs)
            ours = [line for line in logs.splitlines() if "bas_wiresheet" in line and ("blocking call" in line or "ERROR" in line or "Traceback" in line)]
            check("no blocking call or error from the integration in the log", not ours, " | ".join(ours[:3]))
        finally:
            ha.stop()


async def amain(port: int) -> int:
    work = Path(tempfile.mkdtemp(prefix="bws-mcp-"))
    try:
        with sim.SimController(instance=INSTANCE) as controller:
            async with FakeNodeRed() as nodered:
                await run(port, controller, nodered, work)
    except Exception as err:  # noqa: BLE001
        log = work / "config" / "run.out"
        e = err
        while getattr(e, "exceptions", None):
            e = e.exceptions[0]
        import traceback
        traceback.print_exception(e)
        check("integration run completed", False, f"{type(e).__name__}: {e}")
        if log.exists():
            print("\n".join(l for l in log.read_text().splitlines() if any(k in l for k in ("mcp", "bas_wiresheet", "Error", "Traceback", "401", "403")))[-5000:])
    finally:
        shutil.rmtree(work, ignore_errors=True)
    passed = sum(ok for _n, ok, _d in RESULTS)
    print(f"{passed}/{len(RESULTS)} passed")
    return 0 if passed == len(RESULTS) else 1


if __name__ == "__main__":
    p = argparse.ArgumentParser()
    p.add_argument("--port", type=int, default=8131)
    started = time.time()
    sys.exit(asyncio.run(amain(p.parse_args().port)))
