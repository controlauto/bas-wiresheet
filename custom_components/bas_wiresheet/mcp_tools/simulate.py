"""Simulation for MCP clients. Nothing here reads or writes equipment.

Monitoring sheets run in the Python runtime (parity-tested with the panel's runtime.js) with the same scenario rules.
T3000 sheets are compiled with T3000's compiler and executed by its Control Basic interpreter, scan by scan.
"""
from __future__ import annotations

import json
import secrets
import tempfile
from datetime import datetime
from pathlib import Path

from .. import panels, t3000_basic, t3000_toolchain
from ..runtime_py import Runtime

SCENARIOS = Path(__file__).resolve().parents[1] / "scenarios"
MAX_STEPS = 3600
MAX_SESSIONS = 20


def scenarios() -> dict[str, dict]:
    return {s["name"]: s for s in (json.loads(p.read_text(encoding="utf-8")) for p in sorted(SCENARIOS.glob("*.json")))}


def _split(point: str) -> tuple[str, int]:
    parsed = t3000_basic.parse_point(point)
    if not parsed:
        raise ValueError(f"{point!r} is not a point (IN1, OUT2, VAR3)")
    return parsed


class Session:
    def __init__(self, sheet: dict, scenario: dict | None, owner: str) -> None:
        self.id, self.owner = "sim_" + secrets.token_urlsafe(9), owner
        self.scenario = scenario or {}
        sheet = json.loads(json.dumps(sheet))
        for b in sheet.get("blocks", []):
            b.get("params", {}).update((self.scenario.get("param_overrides") or {}).get(b.get("id"), {}))
        self.sheet = sheet
        self.t3000 = sheet.get("mode") == "t3000"
        self.interpreter, self.note = False, None
        self.step_s = float(self.scenario.get("step_s") or 1)
        self.events = sorted(self.scenario.get("events") or [], key=lambda e: e["t"])
        self.next_event, self.steps, self.timeline = 0, 0, []
        if self.t3000:
            try:
                self._compile(sheet)
                self.interpreter = True
            except (ValueError, t3000_toolchain.ToolchainError) as err:
                # e.g. a simulation-only sheet larger than one program: run the block logic, as the panel's simulation does
                self.note = f"Run as block logic, not compiled code: {err}"
        if not self.interpreter:
            self._runtime(sheet)

    def _compile(self, sheet: dict) -> None:
        gen = t3000_basic.generate(sheet, lambda kind, index: (True, ""))  # simulation: nothing is written anywhere
        errors = [i["message"] for i in gen["issues"] if i["severity"] == "error"]
        if errors or not gen["source"]:
            raise ValueError("; ".join(errors) or "The sheet does not compile")
        try:
            built = t3000_toolchain.build(gen["source"])
        except t3000_toolchain.ToolchainError as err:
            if "2000 bytes" not in str(err):
                raise
            gen = t3000_basic.generate(sheet, lambda kind, index: (True, ""), rems=False)  # as Send does: without comments
            built = t3000_toolchain.build(gen["source"])
        self.code, self.bytes = bytes.fromhex(built["code_hex"]), built["length"]
        self.outputs = sorted(gen["writes"])
        self.inputs = sorted(gen["reads"])
        self.script = [self._set(p, v) for p, v in (self.scenario.get("points") or {}).items()]

    def _runtime(self, sheet: dict) -> None:
        if self.t3000 and panels.has_panels(sheet):
            sheet = panels.expand(sheet)[0]
        self.runtime = Runtime(sheet, feedback=self.t3000)
        for p, v in (self.scenario.get("points") or {}).items():
            self.runtime.set_point(p, v)
        self.writers = {b["id"]: str((b.get("params") or {}).get("point") or "").upper() for b in self.runtime.sheet["blocks"]
                        if b["type"] == "t3_write"}
        start = self.scenario.get("start") or "2026-01-01T00:00:00Z"
        self.start_ms = datetime.fromisoformat(start.replace("Z", "+00:00")).timestamp() * 1000
        self.entities = {e: {"write_mode": "on_change", "attributes": {}, "cur": None, "ts_missing": False, **o}
                         for e, o in (self.scenario.get("entities") or {}).items()}
        self.inputs = self.runtime.entity_ids()
        if self.t3000:
            self.inputs = sorted({str(b["params"]["point"]).upper() for b in self.runtime.sheet["blocks"] if b["type"] == "t3_read"})
            self.outputs = sorted(set(self.writers.values()))

    @staticmethod
    def _set(point: str, value) -> str:
        kind, index = _split(point)
        return f"set {kind} {index} {float(value):g}"

    # ---- inputs ----
    def _entity(self, eid: str) -> dict:
        return self.entities.setdefault(eid, {"write_mode": "on_change", "attributes": {}, "cur": None, "ts_missing": False})

    def _write(self, eid: str, state: str, t: float) -> None:
        e = self._entity(eid)
        prev = e["cur"]
        changed = not prev or prev["state"] != state
        if not changed and e["write_mode"] == "on_change":
            return
        e["cur"] = {"state": state, "changed": t if changed else prev["changed"]}
        self.runtime.ingest(eid, state, e["attributes"], None if e["ts_missing"] else t, e["cur"]["changed"], t)

    def _apply(self, ev: dict, t: float) -> None:
        if self.interpreter:
            if "point" in ev:
                self.script.append(self._set(ev["point"], ev["value"]))
            return
        if "point" in ev:
            self.runtime.set_point(_split(ev["point"]) and str(ev["point"]).upper(), ev["value"])
            return
        if ev.get("timestamps"):
            self._entity(ev["entity_id"])["ts_missing"] = ev["timestamps"] == "missing"
        elif ev.get("unavailable"):
            self._write(ev["entity_id"], "unavailable", t)
        elif "sample" in ev:
            self._write(ev["entity_id"], str(ev["sample"]), t)

    # ---- running ----
    def advance(self, seconds: float, inputs: list[dict] | None = None) -> list[dict]:
        """Run `seconds` more; inputs are injected before the first new step: {point, value} or {entity_id, sample}."""
        n = max(1, int(round(seconds / self.step_s)))
        if self.steps + n > MAX_STEPS:
            raise ValueError(f"A simulation is limited to {MAX_STEPS} steps")
        times, injected = [], list(inputs or [])
        for _ in range(n):
            t = self.steps * self.step_s
            due = []
            while self.next_event < len(self.events) and self.events[self.next_event]["t"] <= t:
                due.append(self.events[self.next_event])
                self.next_event += 1
            for ev in due + injected:
                self._apply(ev, getattr(self, "start_ms", 0) + t * 1000)
            injected = []
            if self.interpreter:
                self.script.append(f"scan 1 {int(self.step_s * 1000)}")
                self.script.extend(f"get {k} {i}" for k, i in map(_split, self.outputs))
            else:
                snap = self.runtime.tick(self.start_ms + t * 1000)
                shown = {bid: (d["value"]["v"] if d["value"].get("v") is not None else d["value"].get("q")) for bid, d in snap["displays"].items()}
                if self.t3000:
                    self.timeline.append({"t": t, "outputs": {p: shown.get(bid) for bid, p in self.writers.items()}})
                else:
                    self.timeline.append({"t": t, "displays": {d["label"]: shown[bid] for bid, d in snap["displays"].items()}})
                self.last = snap
            times.append(t)
            self.steps += 1
        if self.interpreter:
            with tempfile.TemporaryDirectory() as work:
                lines = [x for x in t3000_toolchain.simulate(self.code, "\n".join(self.script) + "\n", work) if "=" in x]
            width = len(self.outputs)
            self.timeline = [{"t": i * self.step_s, "outputs": {p: float(line.split("=")[1]) for p, line in zip(self.outputs, lines[i * width:(i + 1) * width])}}
                             for i in range(self.steps)]
        return self.timeline[-n:]

    def blocks(self) -> dict:
        return {} if not hasattr(self, "last") else {k: {p: {"value": o.get("v"), "quality": o.get("q")} for p, o in b["outputs"].items()
                                                                       if isinstance(o, dict)} for k, b in self.last["blocks"].items()}

    def info(self) -> dict:
        return {"simulation_id": self.id, "engine": "T3000 Control Basic interpreter" if self.interpreter else "BAS Wire Sheet block runtime",
                **({"note": self.note} if self.note else {}),
                "seconds_run": self.steps * self.step_s, "step_s": self.step_s, "inputs": self.inputs,
                **({"outputs": self.outputs} if self.t3000 else {}), **({"code_bytes": self.bytes} if self.interpreter else {})}
