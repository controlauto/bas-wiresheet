"""The generated Node-RED function node, executed in Node with a stand-in for its context: data quality, the sample
clock and what survives a restart."""
import importlib
import json
import subprocess
import sys
import types
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
pkg = types.ModuleType("bwsnr")
pkg.__path__ = [str(ROOT / "custom_components" / "bas_wiresheet")]
sys.modules["bwsnr"] = pkg
compiler = importlib.import_module("bwsnr.compiler")

HARNESS = r"""
const input = JSON.parse(require("fs").readFileSync(0, "utf8"));
let now = 1000000000000;
Date.now = () => now;
const globalStore = {};
const node = { status() {}, warn() {} };
const global = { get: (k) => globalStore[k], set: (k, v) => { globalStore[k] = JSON.parse(JSON.stringify(v)); } };
let context;
const start = () => {
  const store = {};
  context = { get: (k) => store[k], set: (k, v) => { store[k] = v; } };
  new Function("context", "global", "node", input.init)(context, global, node);
};
const fn = new Function("msg", "context", "global", "node", input.func);
const send = (msg) => fn(msg, context, global, node);
const out = [];
start();
for (const step of input.steps) {
  now += step.advance || 0;
  if (step.restart) start();
  if (step.state !== undefined) send({ data: { event: { entity_id: input.entity, new_state: { entity_id: input.entity, state: step.state, attributes: {},
    last_reported: new Date(now).toISOString(), last_changed: new Date(now).toISOString() } } } });
  if (step.clock !== undefined) send({ topic: "bas_clock", payload: { [input.entity]: [step.clock, now, now] } });
  const r = send({ topic: "bas_tick" });
  if (step.read) {
    const snap = r ? r.payload.data.result : null;
    out.push(snap && { blocks: Object.fromEntries(Object.entries(snap.blocks).map(([k, b]) => [k, b.outputs])), clock: snap.runtime.timestamp_source });
  }
}
console.log(JSON.stringify(out));
"""

ENTITY = "sensor.example_temperature"


def sheet():
    def B(i, t, **p):
        return {"id": i, "type": t, "position": {"x": 0, "y": 0}, "params": p}

    def W(i, a, ap, b, bp):
        return {"id": i, "from": {"block": a, "port": ap}, "to": {"block": b, "port": bp}}
    return {"schema": "bas-wiresheet/1", "id": "moni", "name": "moni", "mode": "monitoring", "description": "", "equipment": [],
            "blocks": [B("in", "entity_input", entity_id=ENTITY, value_type="number"), B("c", "constant", value=True, value_type="boolean"),
                       B("d", "on_delay", delay_s=60), B("dsp", "status_display", label="Temp")],
            "wires": [W("w1", "in", "value", "dsp", "in"), W("w2", "c", "value", "d", "in")]}


def run(steps, saved_ms=None):
    nodes = compiler.compile_sheet(sheet(), server_id="server1", revision=1, saved_ms=saved_ms)
    fn = next(n for n in nodes if n["type"] == "function")
    data = {"init": fn["initialize"], "func": fn["func"], "entity": ENTITY, "steps": steps}
    r = subprocess.run(["node", "-e", HARNESS], input=json.dumps(data), capture_output=True, text=True, check=True)
    return json.loads(r.stdout)


def value(snapshot, block="in", port="value"):
    o = snapshot["blocks"][block][port]
    return o["v"], o["q"]


def test_valid_unavailable_and_recovery():
    a, b, c = run([{"state": "21.5", "read": True}, {"advance": 6000, "state": "unavailable", "read": True},
                   {"advance": 6000, "state": "22", "read": True}])
    assert value(a) == (21.5, "good")
    assert value(b)[1] == "unavailable"
    assert value(c) == (22, "good")


def test_sample_clock_loss_is_reported():
    a, b = run([{"state": "21", "clock": "21", "read": True}, {"advance": 30000, "read": True}])
    assert a["clock"]["ok"] and not b["clock"]["ok"] and "not answering" in b["clock"]["reason"]


def test_timer_state_survives_a_restart_but_not_a_recreated_sheet():
    steps = [{"state": "1", "read": True}, {"advance": 70000, "read": True}, {"advance": 1000, "restart": True, "read": True}]
    a, done, after = run(steps)
    assert value(a, "d", "out")[0] is False and value(done, "d", "out")[0] is True
    assert value(after, "d", "out")[0] is True  # restored after the restart
    # a revision saved after that state was stored (same id, same number) starts from zero
    *_, fresh = run(steps, saved_ms=1000000000000 + 3_600_000)
    assert value(fresh, "d", "out")[0] is False
