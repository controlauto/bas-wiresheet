"""A small stand-in for the Node-RED Admin API (the parts the integration uses), with faults that can be switched on."""
from __future__ import annotations

import asyncio
import copy

from aiohttp import web


class FakeNodeRed:
    def __init__(self) -> None:
        self.flows: list[dict] = [{"id": "foreign", "type": "tab", "label": "Operator's own tab"},
                                  {"id": "f1", "type": "function", "z": "foreign", "func": "return msg;", "wires": [[]]}]
        self.rev = 1
        self.writes = 0
        self.mutate = None          # applied to the tab's nodes after a write: same ids, different content
        self.hang_after_write = 0.0  # apply the write, answer too late
        self.fail_reads = False      # every GET of a flow fails from now on
        self.reject_writes = False   # refuse without applying
        self._runner = None
        self.url = ""

    async def __aenter__(self):
        app = web.Application()
        app.add_routes([web.get("/settings", self._settings), web.get("/flows", self._get_flows), web.post("/flows", self._post_flows),
                        web.get("/flow/{id}", self._get), web.put("/flow/{id}", self._put), web.delete("/flow/{id}", self._delete)])
        self._runner = web.AppRunner(app, shutdown_timeout=0.1)
        await self._runner.setup()
        site = web.TCPSite(self._runner, "127.0.0.1", 0)
        await site.start()
        self.url = f"http://127.0.0.1:{site._server.sockets[0].getsockname()[1]}"
        return self

    async def __aexit__(self, *exc):
        await self._runner.cleanup()

    def tab(self, tid: str) -> dict | None:
        tab = next((n for n in self.flows if n["id"] == tid and n["type"] == "tab"), None)
        if tab is None:
            return None
        return {**{k: v for k, v in tab.items() if k != "type"}, "nodes": [n for n in self.flows if n.get("z") == tid]}

    def foreign(self) -> list[dict]:
        return [n for n in self.flows if n["id"] == "foreign" or n.get("z") == "foreign"]

    async def _after_write(self, tid: str):
        self.rev += 1
        self.writes += 1
        if self.mutate:
            self.mutate([n for n in self.flows if n.get("z") == tid])
        if self.hang_after_write:
            await asyncio.sleep(self.hang_after_write)

    async def _settings(self, request):
        return web.json_response({"version": "4.0.0"})

    async def _get_flows(self, request):
        return web.json_response({"rev": str(self.rev), "flows": self.flows})

    async def _post_flows(self, request):
        body = await request.json()
        if self.reject_writes:
            return web.Response(status=500, text="refused")
        if body.get("rev") != str(self.rev):
            return web.Response(status=409)
        new = body["flows"]
        added = [n["id"] for n in new if n["type"] == "tab" and not any(o["id"] == n["id"] for o in self.flows)]
        self.flows = copy.deepcopy(new)
        await self._after_write(added[0] if added else "")
        return web.json_response({"rev": str(self.rev)})

    async def _get(self, request):
        if self.fail_reads:
            return web.Response(status=500, text="read failed")
        tab = self.tab(request.match_info["id"])
        return web.json_response(tab) if tab else web.Response(status=404)

    async def _put(self, request):
        tid, body = request.match_info["id"], await request.json()
        if self.reject_writes:
            return web.Response(status=500, text="refused")
        self.flows = [n for n in self.flows if n["id"] != tid and n.get("z") != tid]
        self.flows.append({"id": tid, "type": "tab", "label": body["label"], "disabled": body.get("disabled", False),
                           "info": body.get("info", ""), "env": body.get("env", [])})
        self.flows += [{**n, "z": tid} for n in body["nodes"]]
        await self._after_write(tid)
        return web.json_response({"id": tid})

    async def _delete(self, request):
        tid = request.match_info["id"]
        if self.reject_writes:
            return web.Response(status=500, text="refused")
        self.flows = [n for n in self.flows if n["id"] != tid and n.get("z") != tid]
        await self._after_write(tid)
        return web.Response(status=204)
