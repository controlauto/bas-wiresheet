"""Bench: the panel in a browser with the integration's own backend and simulated controllers. Nothing real is reached.

python tools/bench/bench.py [port] [extra program folder]    then open http://127.0.0.1:<port>/
python tools/bench/bench.py [port] --manual                  adds the virtual controller 900100 of the user manual
Needs the `homeassistant` package (see tests/ha_harness.py). The page is a stand-in for Home Assistant's frontend.
"""
import asyncio
import copy
import json
import sys
import tempfile
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path[:0] = [str(ROOT / "tests"), str(ROOT / "tools" / "bench")]
import ha_harness as h  # noqa: E402  (first: it loads Home Assistant)
from aiohttp import web  # noqa: E402

import demo_site  # noqa: E402
from custom_components.bas_wiresheet import t3000_bacnet as tb  # noqa: E402
from custom_components.bas_wiresheet import t3000_import as imp  # noqa: E402
from custom_components.bas_wiresheet import t3000_toolchain as tc  # noqa: E402

PAGE = """<!doctype html><meta charset=utf-8><meta name=viewport content="width=device-width, initial-scale=1"><title>Bench</title><style>html,body{margin:0;height:100%;background:#0a0e14}</style>
<bas-wiresheet-panel></bas-wiresheet-panel><script type=module>
import "/panel.js";
const as = new URLSearchParams(location.search).get("as") || "admin"; // ?as=viewer: a user who may only look
const call = async (msg) => { const r = await (await fetch("/ws", {method: "POST", body: JSON.stringify({...msg, _as: as})})).json(); if (!r.success) throw r.error; return r.result; };
const el = document.querySelector("bas-wiresheet-panel");
window.calls = [];
const states = await (await fetch("/states")).json();
el.hass = {states, user: {name: "Bench", is_admin: as === "admin"}, config: {location_name: "Demo Site"}, callWS: (m) => { window.calls.push(m.type); return call(m); },
  connection: {subscribeMessage: async () => () => {}}};
</script>"""


def fill(controller, programs, labels):
    for slot, (name, text) in programs.items():
        code = text if isinstance(text, bytes) else tc.compile_source(demo_site.source(text))
        controller.code[slot - 1][: len(code)] = code
        point = bytearray(controller.points[slot - 1])
        point[: len(name[:20])] = name[:20].encode()
        point[21:29] = f"PRG{slot}".encode().ljust(8, b"\0")
        controller.points[slot - 1][:] = tb.status_with(bytes(point), on=True, size=tb.run_size(len(code)))
        controller.on[slot - 1] = True
    for name, label in labels.items():
        kind, index = name.rstrip("0123456789"), int(name.lstrip("INOUTVAR"))
        row = controller.tables[{"OUT": 1, "IN": 2, "VAR": 3}[kind]][index - 1]
        row[: len(label[:19])] = label[:19].encode()
        row[21:29] = label.replace(" ", "")[:8].encode().ljust(8, b"\0")


async def seed(lab, controllers, watch_only=False):
    import custom_components.bas_wiresheet as bws

    async def read(instance, fn):
        return await bws._t3_run(lab.hass, instance, bws._t3_require(lab.hass, instance), fn)
    await lab.data["watch"].run([c.instance for c in controllers], read, lab.repo.add_audit, "manual")


async def main(port: int, extra: str | None):
    tmp = Path(tempfile.mkdtemp(prefix="bench-"))
    with h.sim.SimController(instance=900001) as a, h.sim.SimController(instance=900002) as b:
        ahu = dict(demo_site.AHU)
        if extra and extra != "--manual":  # listings to try, one file per slot: 08.txt …
            for f in sorted(Path(extra).glob("[0-9][0-9].txt")):
                ahu[int(f.stem)] = (f"SLOT {int(f.stem)}", tc.compile_source(f.read_text().replace("\r", "").replace("\n", "\r\n")))
        fill(a, ahu, demo_site.LABELS[900001])
        fill(b, demo_site.VAV, demo_site.LABELS[900002])
        t3 = {"devices": {900001: {**h.device(a), "name": "Plant controller"}, 900002: {**h.device(b), "name": "Zone controller", "model": "T3-LB"}}}
        manual = extra == "--manual"
        if manual:
            h.AGENT.name = "Service"
            extra, t3["simulators"] = None, {900100: {"name": "T3-BB Test Bench", "model": "T3-BB"}}
        lab = await h.build(tmp, a, t3, {"mcp": {"enabled": True, "families": ["points"], "agent_users": [h.AGENT.id]}})
        if manual:
            lab.hass.states.async_set("sensor.supply_air_temperature", "71.2", {"unit_of_measurement": "°F", "device_class": "temperature", "friendly_name": "Supply air temperature"})
        await seed(lab, [a, b])
        b.code[1][:] = bytes(tb.CODE_SIZE)  # program 2 of the zone controller: size recorded, code gone
        await seed(lab, [a, b])
        for c, programs in ((a, ahu), (b, demo_site.VAV)):
            for slot in programs:
                if c is b and slot == 2:
                    continue
                code = bytes(c.code[slot - 1])
                res = imp.code_to_sheet(code, tc.decompile(code), sheet_id=f"t3-{c.instance}-prg{slot}", name=programs[slot][0].title(), instance=c.instance, slot=slot, faceplates=True)
                r = await lab.call("save_draft", sheet=res["sheet"], create=True)
                assert r.ok, r
        made = await lab.call("t3_make_editable", sheet_id="t3-900001-prg3")
        assert made.ok, made
        moni = h.moni("room-monitor", "Room monitor")
        await lab.call("save_draft", sheet=moni, create=True)

        async def ws(request):
            msg = await request.json()
            kind = msg.pop("type").split("/", 1)[1]
            msg.pop("id", None)
            who = {"user": h.OPERATOR} if msg.pop("_as", "admin") == "viewer" else {}
            started = time.monotonic()
            try:
                r = await lab.call(kind, **who, **msg)
            except Exception as err:  # noqa: BLE001
                r = {"success": False, "error": {"code": "bench", "message": f"{type(err).__name__}: {err}"}}
            if time.monotonic() - started > 1:
                print(kind, round(time.monotonic() - started, 1), "s", flush=True)
            return web.json_response(r, dumps=lambda x: json.dumps(x, default=str))

        async def test(request):  # made-up sheets of any size for the browser tests
            lab.repo  # noqa: B018
            r = await lab.call("save_draft", sheet=copy.deepcopy(await request.json()), create=True)
            return web.json_response(r, dumps=lambda x: json.dumps(x, default=str))

        async def lose(_request):  # program 2 of the second controller loses its code (again), its record stays ON
            b.code[1][:] = bytes(2000)
            b.points[1][:] = tb.status_with(bytes(b.points[1]), on=True)
            b.on[1] = True
            lab.data["watch"].data.get("checks", {}).clear()
            await seed(lab, [a, b])
            return web.json_response({"ok": True})

        async def forget(_request):  # the confirmation of a Check Readback expires
            lab.data.get("t3_code_lost", {}).clear()
            return web.json_response({"ok": True})

        async def agent(request):  # an MCP client asks for a change, or applies one that was approved
            from custom_components.bas_wiresheet.mcp_tools import server
            m = await request.json()
            try:
                return web.json_response(await server.call_tool(lab.hass, h.AGENT.id, m["tool"], m["args"]), dumps=lambda x: json.dumps(x, default=str))
            except Exception as err:  # noqa: BLE001
                return web.json_response({"error": str(err)})

        app = web.Application(client_max_size=2 ** 26)
        panel = ROOT / "custom_components" / "bas_wiresheet" / "frontend" / "bas-wiresheet-panel.js"
        app.router.add_post("/agent", agent)
        app.router.add_get("/", lambda r: web.Response(text=PAGE, content_type="text/html"))
        app.router.add_get("/panel.js", lambda r: web.FileResponse(panel, headers={"Cache-Control": "no-store"}))
        app.router.add_get("/states", lambda r: web.json_response({s.entity_id: s.as_dict() for s in lab.hass.states.async_all()}, dumps=lambda x: json.dumps(x, default=str)))
        app.router.add_get("/writes", lambda r: web.json_response({"code": len(a.writes) + len(b.writes), "points": len(a.point_writes) + len(b.point_writes), "tables": len(a.table_writes) + len(b.table_writes)}))
        app.router.add_post("/ws", ws)
        app.router.add_post("/sheet", test)
        app.router.add_post("/lose", lose)
        app.router.add_post("/forget", forget)
        runner = web.AppRunner(app)
        await runner.setup()
        await web.TCPSite(runner, "127.0.0.1", port).start()
        print(f"http://127.0.0.1:{port}/", flush=True)
        await asyncio.Event().wait()


if __name__ == "__main__":
    asyncio.run(main(int(sys.argv[1]) if len(sys.argv) > 1 else 18919, sys.argv[2] if len(sys.argv) > 2 else None))
