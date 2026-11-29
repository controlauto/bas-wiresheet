"""HVAC package (VAV reheat, resets, pump DP control, filter alarm) and its T3000 templates.

Every behaviour scenario runs twice: in the JavaScript simulator and as the compiled program in T3000's own
interpreter (one scan per second); the same expectations are checked on both."""
from __future__ import annotations

import importlib
import json
import subprocess
import sys
import types
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
COMP = ROOT / "custom_components" / "bas_wiresheet"

# the generator, validation and T3000 toolchain without Home Assistant (the package __init__ is not imported)
_pkg = types.ModuleType("bwshvac")
_pkg.__path__ = [str(COMP)]
sys.modules["bwshvac"] = _pkg
t = types.SimpleNamespace(basic=importlib.import_module("bwshvac.t3000_basic"), tc=importlib.import_module("bwshvac.t3000_toolchain"),
                          validation=importlib.import_module("bwshvac.validation"))
CAT = json.loads((COMP / "runtime" / "blocks.json").read_text())["blocks"]
NEW = ["vav_reheat", "duct_static_reset", "sat_reset", "hydronic_dp_reset", "pump_dp_control", "filter_dp_alarm"]
TEMPLATES = sorted((COMP / "templates").glob("hvac-*.json"))
ALLOW = lambda kind, idx: (True, "")  # noqa: E731 - write policy is not what these tests check


def component(typ, **params):
    """One component with every input on VAR101.. and every output on VAR1.. (booleans 0 / 1)."""
    d = CAT[typ]
    blocks = [{"id": "m", "type": typ, "position": {"x": 300, "y": 0}, "params": params}]
    wires, ins, outs = [], {}, {}
    for i, ip in enumerate(d["inputs"]):
        ins[ip["id"]] = f"VAR{101 + i}"
        blocks.append({"id": f"i{i}", "type": "t3_read", "position": {"x": 0, "y": 80 * i},
                       "params": {"point": f"VAR{101 + i}", "value_type": "boolean" if ip["type"] == "boolean" else "number", "unit": ""}})
        wires.append({"id": f"wi{i}", "from": {"block": f"i{i}", "port": "value"}, "to": {"block": "m", "port": ip["id"]}})
    for i, op in enumerate(d["outputs"]):
        outs[op["id"]] = f"VAR{1 + i}"
        blocks.append({"id": f"o{i}", "type": "t3_write", "position": {"x": 600, "y": 80 * i},
                       "params": {"point": f"VAR{1 + i}", "value_type": "boolean" if op["type"] == "boolean" else "number"}})
        wires.append({"id": f"wo{i}", "from": {"block": "m", "port": op["id"]}, "to": {"block": f"o{i}", "port": "in"}})
    sheet = {"schema": "bas-wiresheet/1", "id": "c", "name": "c", "mode": "t3000", "description": "", "equipment": [],
             "t3000": {"device_instance": 999001, "program_slot": 1, "work_vars": ["VAR40-100"]}, "blocks": blocks, "wires": wires}
    return sheet, ins, outs


def compiled(sheet):
    errors = [i for i in t.validation.validate_sheet(sheet) if i["severity"] == "error"]
    assert not errors, errors
    g = t.basic.generate(sheet, ALLOW)
    assert g["source"], g["issues"]
    b = t.tc.build(g["source"])  # includes T3000's listing round trip and the 2000 byte limit
    return b["code"]


JS = ("const RT=require(process.argv[1]);RT.setMacroCatalog(require(require('path').join(require('path').dirname(process.argv[1]),'blocks.json')).blocks);"
      "const d=JSON.parse(require('fs').readFileSync(0,'utf8'));const rt=RT.createRuntime(d.sheet);const byPoint={};"
      "d.sheet.blocks.forEach(b=>{if(b.type==='t3_write')byPoint[b.params.point]=b.id});"
      "let now=0;const out=[];for(const ph of d.phases){Object.entries(ph.set).forEach(([k,v])=>rt.setPoint(k,v));let r;"
      "for(let i=0;i<ph.s;i++){now+=1000;r=rt.tick(now);}const row={};for(const p of d.get){const x=r.displays[byPoint[p]].value;"
      "row[p]=x.q==='good'?(x.v===true?1:x.v===false?0:x.v):null;}out.push(row);}console.log(JSON.stringify(out));")


def run_both(sheet, phases, points, tmp_path):
    """phases: [(seconds, {point: value})]; returns (simulator rows, interpreter rows) of `points` after each phase."""
    code = compiled(sheet)
    data = {"sheet": sheet, "get": points, "phases": [{"s": s, "set": v} for s, v in phases]}
    js = json.loads(subprocess.run(["node", "-e", JS, str(COMP / "runtime" / "runtime.js")], input=json.dumps(data), capture_output=True, text=True, check=True).stdout)
    script = ""
    for s, values in phases:
        script += "".join(f"set {k.rstrip('0123456789')} {k.lstrip('ABCDEFGHIJKLMNOPQRSTUVWXYZ')} {v}\n" for k, v in values.items())
        script += f"scan {s} 1000\n" + "".join(f"get {p.rstrip('0123456789')} {p.lstrip('ABCDEFGHIJKLMNOPQRSTUVWXYZ')}\n" for p in points)
    lines = [x for x in t.tc.simulate(code, script, str(tmp_path)) if "=" in x]
    vm = [dict((ln.split("=")[0], float(ln.split("=")[1])) for ln in lines[i * len(points):(i + 1) * len(points)]) for i in range(len(phases))]
    return js, vm


def check(sheet, ins, outs, phases, expect, tmp_path, tol=1.0, agree=None):
    """phases: [(seconds, {input: value})]; expect: one {output: value or (lo, hi)} per phase."""
    pts = [outs[k] for k in sorted({k for e in expect for k in e})]
    js, vm = run_both(sheet, [(s, {ins[k]: v for k, v in values.items()}) for s, values in phases], pts, tmp_path)
    for engine, rows in (("simulator", js), ("T3000", vm)):
        for n, (row, exp) in enumerate(zip(rows, expect)):
            for k, want in exp.items():
                got = row[outs[k]]
                lo, hi = want if isinstance(want, tuple) else (want - tol, want + tol)
                assert got is not None and lo <= got <= hi, f"{engine} phase {n + 1}: {k}={got}, expected {want}; row {row}"
    for a, b in zip(js, vm):
        for p in pts:
            assert abs(a[p] - b[p]) <= (agree if agree is not None else max(tol * 2, 0.05 * abs(a[p]))), (a, b)


# ---------------- catalog ----------------
def test_new_blocks_are_hvac_application_blocks_for_temco():
    for typ in NEW:
        assert CAT[typ]["category"] == "HVAC" and CAT[typ]["macro"], typ
        sheet, _, _ = component(typ)
        compiled(sheet)  # every component compiles for a TEMCO controller on its own


# ---------------- VAV hot water reheat ----------------
def test_vav_modes_dat_first_then_airflow(tmp_path):
    sheet, ins, outs = component("vav_reheat", zone_ki=0.5)
    base = {"zone_temp": 72, "cool_sp": 74, "heat_sp": 70, "airflow": 200, "dat": 65, "enable": 1}
    check(sheet, ins, outs, [(30, base),
                             (60, {"zone_temp": 78}),                                         # cooling
                             (120, {"zone_temp": 72}),                                        # back to deadband
                             (1, {"zone_temp": 68.9}),                                        # light heating: DAT first
                             (60, {"zone_temp": 64}),                                         # heavy heating: then airflow
                             (5, {"enable": 0})],
          [{"deadband": 1, "cooling": 0, "heating": 0, "airflow_sp": 200, "reheat_valve": 0, "dat_sp": 70},
           {"cooling": 1, "heating": 0, "airflow_sp": 1000, "reheat_valve": 0, "cooling_request": 1},
           {"deadband": 1, "airflow_sp": 200, "reheat_valve": 0},
           {"heating": 1, "airflow_sp": 300, "dat_sp": (70.5, 89.5)},
           {"heating": 1, "airflow_sp": 600, "dat_sp": 90, "reheat_valve": (1, 100)},
           {"damper": 0, "reheat_valve": 0, "airflow_sp": 0}], tmp_path, tol=0.5)


def test_vav_sensor_loss_falls_back_safely(tmp_path):
    sheet, ins, outs = component("vav_reheat")
    base = {"zone_temp": 66, "cool_sp": 74, "heat_sp": 70, "airflow": 250, "dat": 60, "enable": 1}
    check(sheet, ins, outs, [(30, base), (5, {"airflow": -9999}), (5, {"airflow": 250, "dat": 0}), (5, {"dat": 60, "zone_temp": 0})],
          [{"heating": 1}, {"damper": 30}, {"reheat_valve": 0, "heating": 1},
           {"deadband": 1, "heating": 0, "cooling": 0, "reheat_valve": 0, "airflow_sp": 200}], tmp_path, tol=0.5,
          agree=4.0)  # one PI integration step (the controller integrates from its first scan)


def test_vav_pressure_request_when_damper_is_full(tmp_path):
    sheet, ins, outs = component("vav_reheat")
    check(sheet, ins, outs, [(60, {"zone_temp": 80, "cool_sp": 74, "heat_sp": 70, "airflow": 300, "dat": 60, "enable": 1}), (60, {"airflow": 1200})],
          [{"damper": 100, "pressure_request": 1}, {"pressure_request": 0}], tmp_path, tol=0.5)


# ---------------- setpoint resets ----------------
@pytest.mark.parametrize("typ,start,lo,hi,up_with_requests", [("duct_static_reset", 1.0, 0.5, 1.5, True), ("sat_reset", 60, 55, 65, False),
                                                              ("hydronic_dp_reset", 12, 5, 20, True)])
def test_resets_step_and_stay_within_limits(typ, start, lo, hi, up_with_requests, tmp_path):
    sheet, ins, outs = component(typ, interval_s=5)
    en = "pump_on" if typ == "hydronic_dp_reset" else "fan_on"
    busy, idle = (hi, lo) if up_with_requests else (lo, hi)
    check(sheet, ins, outs, [(3, {"requests": 10, en: 1}), (300, {}), (600, {"requests": 0}), (2, {en: 0})],
          [{"setpoint": start}, {"setpoint": busy}, {"setpoint": idle}, {"setpoint": start}], tmp_path, tol=0.01)


def test_reset_one_interval_step_and_ignored_requests(tmp_path):
    sheet, ins, outs = component("duct_static_reset", interval_s=10)
    check(sheet, ins, outs, [(2, {"requests": 3, "fan_on": 1}), (11, {}), (10, {"requests": 2}), (10, {"requests": -1}), (10, {"requests": 50})],
          [{"setpoint": 1.0, "requests": 1}, {"setpoint": 1.06}, {"setpoint": 1.01, "requests": 0},  # ignored requests: trim
           {"setpoint": 1.01},                                                                    # lost signal (negative): held
           {"setpoint": 1.16}], tmp_path, tol=0.005)                                              # at most Max response


# ---------------- pump DP control ----------------
def test_pump_dp_speed_proof_and_failure(tmp_path):
    sheet, ins, outs = component("pump_dp_control", proof_delay=10)
    check(sheet, ins, outs, [(5, {"dp": 2, "dp_sp": 12, "enable": 1, "proof": 0}), (2, {"proof": 1}), (60, {}), (60, {"dp": 30}),
                             (3, {"dp": -999}), (3, {"dp": 2, "enable": 0}), (15, {"enable": 1, "proof": 0})],
          [{"speed": 30, "run_status": 0, "fail": 0}, {"run_status": 1}, {"speed": 100}, {"speed": 30},
           {"speed": 50, "sensor_fail": 1}, {"speed": 0, "run_status": 0}, {"speed": 0, "fail": 1, "run_command": 0}], tmp_path)


def test_pump_transfer_on_start_failure_and_alternation(tmp_path):
    """The Pump Sequence program of the duplex template (lead/lag, transfer, alternation)."""
    tpl = json.loads((COMP / "templates" / "hvac-hw-pumps.json").read_text())
    sheet = fill(tpl, 0)
    pts = {"enable": "VAR1", "pr1": "IN1", "pr2": "IN2"}
    get = ["OUT1", "OUT2", "VAR4", "VAR5", "VAR6", "VAR10"]
    phases = [(3, {"VAR1": 1, "IN1": 0, "IN2": 0}),           # pump 1 asked, not proven yet
              (20, {}),                                     # no proof within 15 s: transfer to pump 2
              (3, {"IN2": 1}),                              # pump 2 proves
              (3, {"VAR1": 0, "IN2": 0}),                   # stop: clears the failure, alternates
              (3, {"VAR1": 1})]                             # restart: pump 2 leads
    js, vm = run_both(sheet, phases, get, tmp_path)
    for rows in (js, vm):
        r = rows
        assert (r[0]["OUT1"], r[0]["OUT2"], r[0]["VAR4"]) == (1, 0, 1), rows
        assert (r[1]["OUT1"], r[1]["OUT2"], r[1]["VAR4"], r[1]["VAR6"]) == (0, 1, 2, 1), rows
        assert r[2]["VAR5"] == 1 and r[3]["VAR6"] == 0 and r[3]["OUT1"] == r[3]["OUT2"] == 0, rows
        assert (r[4]["OUT1"], r[4]["OUT2"], r[4]["VAR10"]) == (0, 1, 1), rows


# ---------------- filter DP alarm ----------------
def test_filter_alarm_delay_fan_stop_and_sensor_loss(tmp_path):
    sheet, ins, outs = component("filter_dp_alarm", delay_s=30, sensor_delay_s=5)
    check(sheet, ins, outs, [(25, {"dp": 1.4, "fan_on": 1}), (10, {}),                     # alarm only after 30 s
                             (2, {"fan_on": 0}),                                           # fan stops: clears at once
                             (25, {"fan_on": 1}), (3, {"dp": -5}), (5, {}),                # timer restarted; then DP lost
                             (2, {"dp": 0.4})],
          [{"alarm": 0}, {"alarm": 1}, {"alarm": 0}, {"alarm": 0}, {"alarm": 0, "sensor_fail": 0}, {"alarm": 0, "sensor_fail": 1},
           {"alarm": 0, "sensor_fail": 0}], tmp_path, tol=0)


def test_no_telemetry_in_the_simulator_is_never_a_good_value():
    for typ in ("vav_reheat", "filter_dp_alarm", "pump_dp_control"):
        sheet, ins, outs = component(typ)
        js = ("const RT=require(process.argv[1]);RT.setMacroCatalog(require(require('path').join(require('path').dirname(process.argv[1]),'blocks.json')).blocks);"
              "const rt=RT.createRuntime(JSON.parse(process.argv[2]));const r=rt.tick(1000);console.log(JSON.stringify(Object.values(r.displays).map(d=>d.value.q)));")
        q = json.loads(subprocess.run(["node", "-e", js, str(COMP / "runtime" / "runtime.js"), json.dumps(sheet)], capture_output=True, text=True, check=True).stdout)
        assert all(x != "good" for x in q), (typ, q)


# ---------------- templates ----------------
def fill(tpl, index):
    txt = json.dumps(tpl["sheets"][index]["sheet"]).replace("{{set}}", "tpl")
    for i in tpl["template"]["inputs"]:
        txt = txt.replace('"{{%s}}"' % i["key"], json.dumps(i["default"]))
    sheet = json.loads(txt)
    assert "{{" not in json.dumps(sheet)
    return {**sheet, "id": f"tpl{index}", "name": "tpl"}


def test_four_templates_compile_for_temco_with_mapped_points():
    assert [json.loads(p.read_text())["template"]["name"] for p in TEMPLATES] == [
        "AHU - VAV with Economizer", "Hot Water Pumps - Duplex VFD", "Heat Exchanger - Steam to Hot Water", "VAV Terminal - Hot Water Reheat"]
    for path in TEMPLATES:
        tpl = json.loads(path.read_text())
        slots, work, writes = [], [], {}
        for n in range(len(tpl["sheets"])):
            sheet = fill(tpl, n)
            compiled(sheet)
            slots.append(sheet["t3000"]["program_slot"])
            lo, hi = sheet["t3000"]["work_vars"][0].replace("VAR", "").split("-")
            work.append(set(range(int(lo), int(hi) + 1)))
            for b in sheet["blocks"]:
                if b["type"] == "t3_write":
                    assert b["params"]["point"] not in writes, ("written by two programs", path.name, b["params"]["point"])
                    writes[b["params"]["point"]] = n
            assert all(b["label"] for b in sheet["blocks"]), path.name
        assert len(set(slots)) == len(slots), path.name
        used = {int(p[3:]) for p in writes if p.startswith("VAR")} | {int(b["params"]["point"][3:]) for n in range(len(tpl["sheets"]))
                                                                      for b in fill(tpl, n)["blocks"] if b["type"] == "t3_read" and b["params"]["point"].startswith("VAR")}
        assert not any(used & w for w in work) and (len(work) < 2 or not work[0] & work[1]), ("work variables overlap points", path.name)


def test_toggle_flips_on_each_rising_edge_in_both_engines(tmp_path):
    sheet = {"schema": "bas-wiresheet/1", "id": "tg", "name": "tg", "mode": "t3000", "description": "", "equipment": [],
             "t3000": {"device_instance": 999001, "program_slot": 1, "work_vars": ["VAR40-50"]},
             "blocks": [{"id": "i", "type": "t3_read", "position": {"x": 0, "y": 0}, "params": {"point": "VAR101", "value_type": "boolean", "unit": ""}},
                        {"id": "tg", "type": "toggle", "position": {"x": 200, "y": 0}, "params": {}},
                        {"id": "o", "type": "t3_write", "position": {"x": 400, "y": 0}, "params": {"point": "VAR1", "value_type": "boolean"}}],
             "wires": [{"id": "a", "from": {"block": "i", "port": "value"}, "to": {"block": "tg", "port": "in"}},
                       {"id": "b", "from": {"block": "tg", "port": "out"}, "to": {"block": "o", "port": "in"}}]}
    phases = [(2, {"VAR101": 0}), (3, {"VAR101": 1}), (2, {"VAR101": 0}), (2, {"VAR101": 1}), (2, {})]
    js, vm = run_both(sheet, phases, ["VAR1"], tmp_path)
    assert [r["VAR1"] for r in js] == [r["VAR1"] for r in vm] == [0, 1, 1, 0, 0]


def test_exposing_hvac_parameters_within_the_program_size():
    """Each exposed adjustable parameter adds code (VAR read with range check): the VAV template has room for one."""
    tpl = json.loads((COMP / "templates" / "hvac-vav-reheat.json").read_text())
    sheet = fill(tpl, 0)
    vav = next(b for b in sheet["blocks"] if b["type"] == "vav_reheat")
    vav["expose"] = {"cool_max_flow": {"mode": "adjustable", "var": "VAR30"}}
    compiled(sheet)
    vav["expose"] = {p: {"mode": "adjustable", "var": f"VAR{30 + i}"} for i, p in enumerate(["cool_max_flow", "min_flow"])}
    with pytest.raises(t.tc.ToolchainError, match="2000 bytes"):
        compiled(sheet)


def test_ahu_template_freeze_trip_stops_fan_closes_damper_opens_heating(tmp_path):
    tpl = json.loads((COMP / "templates" / "hvac-ahu-vav-economizer.json").read_text())
    temp = fill(tpl, 1)
    phases = [(1, {"IN4": 50, "IN5": 72, "IN6": 60, "IN7": 55, "VAR3": 0, "VAR23": 1, "VAR4": 0, "VAR31": 0}),
              *beats(10, "VAR31", 1), *beats(8, "VAR31", 50, IN6=34)]
    js, vm = run_both(temp, phases, ["VAR20", "OUT3", "OUT4", "OUT5"], tmp_path)
    for rows in (js, vm):
        assert rows[10]["VAR20"] == 0 and rows[10]["OUT3"] > 0, rows[10]
        assert (rows[-1]["VAR20"], rows[-1]["OUT3"], rows[-1]["OUT4"], rows[-1]["OUT5"]) == (1, 0, 100, 0), rows[-1]
    fan = fill(tpl, 0)
    beat = [(1, {"VAR30": k}) for k in range(1, 9)]
    js, vm = run_both(fan, [(1, {"VAR1": 1, "IN1": 1, "VAR20": 0, "VAR30": 0}), *beat, (1, {"VAR30": 9, "VAR20": 1})], ["OUT1", "OUT2"], tmp_path)
    for rows in (js, vm):
        assert rows[-2]["OUT1"] == 1 and rows[-1]["OUT1"] == 0 and rows[-1]["OUT2"] == 0, rows


def test_heat_exchanger_template_opens_steam_only_after_a_pump_is_proven(tmp_path):
    tpl = json.loads((COMP / "templates" / "hvac-hx-steam.json").read_text())
    js, vm = run_both(fill(tpl, 0), [(10, {"IN1": 100, "IN2": 30, "VAR1": 1, "IN3": 0, "IN4": 0}), (30, {"IN3": 1}), (5, {"IN3": 0})],
                      ["OUT1", "OUT2", "OUT3", "VAR3"], tmp_path)
    for rows in (js, vm):
        assert rows[0]["OUT1"] == 0 and rows[0]["VAR3"] == 0, rows
        assert rows[1]["VAR3"] == 1 and rows[1]["OUT1"] > 0, rows
        assert rows[2]["OUT1"] == 0, rows


# ---------------- AHU: the fan program supervises the Temperatures program ----------------
AHU = json.loads((COMP / "templates" / "hvac-ahu-vav-economizer.json").read_text())
PTS = ["OUT1", "OUT2", "VAR27", "VAR28"]  # VAR20 is never written by this program (checked below)


def seconds(n, beat_from=None, **values):
    """One phase per second; with beat_from the heartbeat changes every second (as Temperatures writes it)."""
    out = []
    for k in range(n):
        v = dict(values) if k == 0 else {}
        if beat_from is not None:
            v["VAR30"] = beat_from + k
        out.append((1, v))
    return out


START = {"VAR1": 1, "IN1": 1, "IN2": 0.5, "VAR20": 0, "VAR2": 0}


def both(phases, tmp_path):
    return run_both(fill(AHU, 0), phases, PTS, tmp_path)


def at(rows, i):
    return tuple(rows[i][p] for p in PTS)


@pytest.mark.parametrize("retained", [0, 57])
def test_ahu_fan_does_not_start_without_temperatures_activity(retained, tmp_path):
    phases = [(1, {**START, "VAR30": retained}), *seconds(29)]
    for rows in both(phases, tmp_path):
        assert all(r["OUT1"] == 0 and r["OUT2"] == 0 and r["VAR28"] == 0 for r in rows), rows
        assert all(r["VAR27"] == 0 for r in rows), "never active: not reported as lost"


def test_ahu_fan_runs_with_activity_and_stops_when_it_stops_with_var20_kept_at_zero(tmp_path):
    phases = [(1, {**START, "VAR30": 0}), *seconds(20, beat_from=1),                  # normal operation
              *seconds(15),                                                          # Temperatures stops: VAR30 and VAR20 kept
              *seconds(12, beat_from=200),                                           # it comes back: still latched
              (2, {"VAR1": 0, "VAR30": 220}), *seconds(10, beat_from=221, VAR1=1)]   # AHU off / on clears it
    assert not any(b["type"] == "t3_write" and b["params"]["point"] == "VAR20" for b in fill(AHU, 0)["blocks"]), "Freeze Trip belongs to Temperatures"
    for rows in both(phases, tmp_path):
        assert at(rows, 3)[:2] == (0, 0), ("not before 3 fresh changes", rows[:4])
        assert at(rows, 20) == (1, rows[20]["OUT2"], 0, 1) and rows[20]["OUT2"] >= 30, rows[20]
        assert rows[28]["OUT1"] == 1, ("still inside the timeout", rows[28])
        assert at(rows, 35) == (0, 0, 1, 0), ("lost: no run, speed 0, diagnostic", rows[35])
        assert at(rows, 47) == (0, 0, 1, 0), ("activity back: stays stopped until AHU Enable is cycled", rows[47])
        assert rows[48]["OUT1"] == 0 and rows[48]["VAR27"] == 0, rows[48]
        assert at(rows, len(rows) - 1)[0] == 1 and rows[-1]["VAR28"] == 1, rows[-1]


def test_ahu_freeze_still_acts_with_or_without_activity(tmp_path):
    phases = [(1, {**START, "VAR30": 0}), *seconds(10, beat_from=1), (1, {"VAR30": 11, "VAR20": 1}), *seconds(3, beat_from=12),
              *seconds(15),                                       # activity lost while freeze is set
              *seconds(5, beat_from=300),                         # activity back, freeze still set
              (2, {"VAR1": 0, "VAR30": 310}), *seconds(10, beat_from=311, VAR1=1),
              (1, {"VAR30": 330, "VAR20": 0}), *seconds(3, beat_from=331)]   # freeze reset in Temperatures
    for rows in both(phases, tmp_path):
        assert rows[10]["OUT1"] == 1 and rows[11]["OUT1"] == 0 and rows[11]["VAR27"] == 0, ("freeze alone, not a lost program", rows[11])
        assert at(rows, 29) == (0, 0, 1, 0), rows[29]
        assert rows[-6]["OUT1"] == 0, ("recovered and re-enabled, freeze still blocks", rows[-6])
        assert rows[-1]["OUT1"] == 1, rows[-1]


def test_ahu_values_kept_from_before_a_restart_do_not_enable_the_fan(tmp_path):
    """Fan and Resets restarts (T3000 clears timers, VARs keep their values) while Temperatures is stopped."""
    code = compiled(fill(AHU, 0))
    script = "".join(f"set {p.rstrip('0123456789')} {p.lstrip('ABCDEFGHIJKLMNOPQRSTUVWXYZ')} {v}\n" for p, v in START.items())
    script += "".join(f"set VAR 30 {k}\nscan 1 1000\n" for k in range(1, 16))
    keep = [f"VAR {n}" for n in [*range(20, 31), *range(50, 90)]]
    script += "".join(f"get {k}\n" for k in keep) + "get OUT 1\n"
    lines = dict(x.split("=") for x in t.tc.simulate(code, script, str(tmp_path)) if "=" in x)
    assert float(lines["OUT1"]) == 1                     # it was running
    restored = "".join(f"set {k} {lines[k.replace(' ', '')]}\n" for k in keep)
    inputs = "".join(f"set {p.rstrip('0123456789')} {p.lstrip('ABCDEFGHIJKLMNOPQRSTUVWXYZ')} {v}\n" for p, v in START.items())
    again = inputs + restored + "set OUT 1 1\n" + "scan 1 1000\nget OUT 1\nget OUT 2\nget VAR 28\n" * 20
    out = [x for x in t.tc.simulate(code, again, str(tmp_path)) if "=" in x]
    assert all(float(x.split("=")[1]) == 0 for x in out), out


def test_temperatures_program_writes_a_changing_heartbeat(tmp_path):
    temp = fill(AHU, 1)
    js, vm = run_both(temp, [(2, {"IN4": 50, "IN5": 72, "IN6": 60, "IN7": 55, "VAR3": 0, "VAR23": 1, "VAR4": 0}), *[(1, {})] * 6], ["VAR30"], tmp_path)
    for rows in (js, vm):
        values = [r["VAR30"] for r in rows]
        assert all(b != a for a, b in zip(values, values[1:])), values


# ---------------- the second program supervises the first one ----------------
def beats(n, point, start=1, **values):
    """One phase per second with the given heartbeat variable changing."""
    return [(1, {**(values if k == 0 else {}), point: start + k}) for k in range(n)]


def quiet(n, **values):
    return [(1, dict(values) if k == 0 else {}) for k in range(n)]


def test_ahu_temperatures_goes_safe_when_fan_program_stops_and_recovers_by_itself(tmp_path):
    temp = fill(AHU, 1)
    start = {"IN4": 55, "IN5": 72, "IN6": 60, "IN7": 50, "VAR3": 0, "VAR4": 0, "VAR23": 1, "VAR31": 0}
    phases = [(1, start), *quiet(12),                    # 0-12: no fan heartbeat yet, VAR23 = 1 kept from before
              *beats(30, "VAR31", 1),                    # 13-42: fan program running
              *quiet(15),                                # 43-57: it stops, VAR23 stays 1
              *quiet(1, IN6=34), *quiet(8),              # 58-66: freeze while it is stopped
              *beats(30, "VAR31", 100, IN6=60, VAR4=1),  # 67-96: back, freeze reset
              *beats(10, "VAR31", 200, VAR4=0)]
    js, vm = run_both(temp, phases, ["OUT3", "OUT4", "OUT5", "VAR29", "VAR20"], tmp_path)
    for rows in (js, vm):
        assert all((r["OUT3"], r["OUT4"], r["OUT5"], r["VAR29"]) == (0, 0, 0, 0) for r in rows[:13]), rows[:13]
        assert rows[42]["VAR29"] == 1 and rows[42]["OUT3"] > 0 and rows[42]["OUT4"] > 0, rows[42]
        assert (rows[57]["OUT3"], rows[57]["OUT4"], rows[57]["OUT5"], rows[57]["VAR29"]) == (0, 0, 0, 0), ("safe position", rows[57])
        assert (rows[66]["VAR20"], rows[66]["OUT3"], rows[66]["OUT4"]) == (1, 0, 100), ("freeze still opens heating", rows[66])
        assert rows[-1]["VAR29"] == 1 and rows[-1]["VAR20"] == 0 and rows[-1]["OUT3"] > 0, ("recovers by itself", rows[-1])


def test_pump_dp_program_holds_a_fixed_speed_when_the_sequence_program_stops(tmp_path):
    dp = fill(json.loads((COMP / "templates" / "hvac-hw-pumps.json").read_text()), 1)
    phases = [(1, {"VAR1": 1, "VAR5": 1, "IN3": 30, "VAR2": 0, "VAR11": 0}), *quiet(10),   # 0-10: no heartbeat yet
              *beats(25, "VAR11", 1),                      # 11-35: sequence running, DP above setpoint
              *quiet(15),                                  # 36-50: it stops, VAR5 stays 1
              *beats(10, "VAR11", 100),                    # 51-60: back: still held
              *quiet(3, VAR1=0), *beats(20, "VAR11", 200, VAR1=1)]   # 61-63 off, 64-83 on again
    js, vm = run_both(dp, phases, ["OUT3", "VAR12"], tmp_path)
    for rows in (js, vm):
        assert all((r["OUT3"], r["VAR12"]) == (0, 0) for r in rows[:11]), rows[:11]
        assert rows[35]["VAR12"] == 0 and rows[35]["OUT3"] == 30, ("normal control at minimum speed", rows[35])
        assert (rows[50]["OUT3"], rows[50]["VAR12"]) == (50, 1), ("lost: fixed speed", rows[50])
        assert (rows[60]["OUT3"], rows[60]["VAR12"]) == (50, 1), ("held until Pumping Enable is cycled", rows[60])
        assert (rows[63]["OUT3"], rows[63]["VAR12"]) == (0, 0), rows[63]
        assert rows[-1]["VAR12"] == 0 and rows[-1]["OUT3"] == 30, rows[-1]


def test_both_directions_write_their_own_heartbeat():
    for name, beat in (("hvac-ahu-vav-economizer", ("VAR31", "VAR30")), ("hvac-hw-pumps", ("VAR11",))):
        tpl = json.loads((COMP / "templates" / f"{name}.json").read_text())
        writes = [b["params"]["point"] for n in range(2) for b in fill(tpl, n)["blocks"] if b["type"] == "t3_write"]
        assert all(writes.count(p) == 1 for p in beat), (name, writes)
