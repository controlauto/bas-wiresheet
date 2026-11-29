#!/usr/bin/env python3
"""Defines the HVAC package blocks (VAV reheat, resets, pump DP control, filter alarm) in runtime/blocks.json.

Run from the repository root after changing them: python3 tools/hvac_package.py. Each block is a circuit of basic
blocks (a macro), so it behaves the same in the browser, Home Assistant and on a T3000 controller."""
import json
from pathlib import Path

PATH = Path(__file__).resolve().parents[1] / "custom_components" / "bas_wiresheet" / "runtime" / "blocks.json"


class Circuit:
    def __init__(self):
        self.blocks, self.wires, self.inputs, self.outputs, self.defaults = [], [], {}, {}, {}

    def b(self, bid, type_, **params):
        self.blocks.append({"id": bid, "type": type_, "params": params})
        return bid

    def k(self, bid, value):
        kind = "boolean" if isinstance(value, bool) else "number"
        return self.b(bid, "constant", value_type=kind, value=value, unit="") + ".value"

    def w(self, src, dst):
        if src.startswith("@"):
            self.inputs.setdefault(src[1:], []).append(dst)
        else:
            self.wires.append([src, dst])

    def node(self, bid, type_, srcs, **params):
        """A block with its inputs wired: srcs {port: source}."""
        self.b(bid, type_, **params)
        for port, src in srcs.items():
            self.w(src, f"{bid}.{port}")
        return f"{bid}.out"

    def and_(self, bid, *srcs):
        return self.node(bid, "and", dict(zip("abcd", srcs)))

    def not_(self, bid, src):
        return self.node(bid, "not", {"in": src})

    def cmp(self, bid, a, op, b):
        return self.node(bid, "compare", {"a": a, "b": b}, op=op)

    def sel(self, bid, s, a, b):
        return self.node(bid, "select", {"s": s, "a": a, "b": b})

    def valid(self, bid, src, low, high):
        """Sensor validity: (ok, out of range)."""
        self.b(bid, "range_check", low=low, high=high)
        self.w(src, f"{bid}.in")
        return f"{bid}.ok", f"{bid}.out"

    def macro(self):
        return {"blocks": self.blocks, "wires": self.wires, "inputs": self.inputs, "defaults": self.defaults, "outputs": self.outputs}


def inp(i, label, t="number", required=True):
    return {"id": i, "label": label, "type": t, "required": required}


def out(i, label, t="number"):
    return {"id": i, "label": label, "type": t}


def param(i, label, default, unit=None, lo=None, hi=None, step=None):
    """lo given: adjustable from Home Assistant within lo..hi; unit given without lo: read only."""
    p = {"id": i, "label": label, "kind": "number", "default": default}
    if lo is not None:
        assert lo <= default <= hi, (i, default)
        p["ha"] = {"mode": "adjustable", "unit": unit or "", "min": lo, "max": hi, "step": step}
    elif unit is not None:
        p["ha"] = {"mode": "read_only", "unit": unit}
    return p


def block(label, description, inputs, outputs, params, circuit, relations=None):
    d = {"label": label, "category": "HVAC", "description": description, "inputs": inputs, "outputs": outputs, "params": params, "macro": circuit.macro()}
    if relations:
        d["macro"]["ha_relations"] = relations
    return d


# ---------------- 1. VAV hot water reheat ----------------
def vav_reheat():
    c = Circuit()
    zero, one = c.k("zero", 0), c.k("one", 1)
    zok, _ = c.valid("zok", "@zone_temp", 30, 120)
    aok, _ = c.valid("aok", "@airflow", -50, 50000)
    dok, _ = c.valid("dok", "@dat", 30, 160)
    run = c.and_("run", "@enable", zok)
    # a zone loop runs only once the zone passes its setpoint (1 °F hysteresis): it starts from 0 % on each mode change
    cerr = c.node("cerr", "subtract", {"a": "@zone_temp", "b": "@cool_sp"})
    herr = c.node("herr", "subtract", {"a": "@heat_sp", "b": "@zone_temp"})
    ccall = c.node("ccall", "hysteresis", {"in": cerr}, on_above=0.1, off_below=-1)
    hcall = c.node("hcall", "hysteresis", {"in": herr}, on_above=0.1, off_below=-1)
    cooling = c.and_("cooling", run, ccall)
    heating = c.and_("heating", run, hcall, c.not_("ncool", cooling))
    cool = c.node("cpi", "pi", {"pv": "@zone_temp", "sp": "@cool_sp", "en": cooling}, kp="$zone_kp", ki="$zone_ki", out_min=0, out_max=100, action="direct")
    heat = c.node("hpi", "pi", {"pv": "@zone_temp", "sp": "@heat_sp", "en": heating}, kp="$zone_kp", ki="$zone_ki", out_min=0, out_max=100, action="reverse")
    dead = c.and_("dead", "@enable", c.not_("nc2", cooling), c.not_("nh2", heating))
    coolflow = c.node("coolflow", "scale", {"in": cool}, in_low=0, in_high=100, out_low="$min_flow", out_high="$cool_max_flow", clamp="yes")
    heatdat = c.node("heatdat", "scale", {"in": heat}, in_low=0, in_high=50, out_low="$dat_min", out_high="$dat_max", clamp="yes")
    heatflow = c.node("heatflow", "scale", {"in": heat}, in_low=50, in_high=100, out_low="$heat_min_flow", out_high="$heat_max_flow", clamp="yes")
    f1 = c.sel("flow_h", heating, heatflow, c.k("minflow", "$min_flow"))
    f2 = c.sel("flow_c", cooling, coolflow, f1)
    flow_sp = c.sel("flow_sp", "@enable", f2, zero)
    dat_sp = c.sel("dat_sp", heating, heatdat, c.k("datmin", "$dat_min"))
    dpi = c.node("dpi", "pi", {"pv": "@airflow", "sp": flow_sp, "en": c.and_("den", "@enable", aok)}, kp="$flow_kp", ki="$flow_ki", out_min=0, out_max=100, action="reverse")
    damper = c.sel("damper", "@enable", c.sel("damper_v", aok, dpi, c.k("fallback", "$fallback_damper")), zero)
    c.b("hv", "heating_valve", kp="$valve_kp", ki="$valve_ki", min=0, max=100)
    c.w("@dat", "hv.temp")
    c.w(dat_sp, "hv.setpoint")
    c.w(c.and_("hv_en", heating, dok), "hv.enable")
    preq = c.sel("preq", c.and_("pr", "@enable", c.cmp("dfull", damper, ">=", c.k("reqd", "$request_damper"))), one, zero)
    creq = c.sel("creq", c.and_("cr", cooling, c.cmp("cfull", cool, ">=", c.k("full_cool", 95))), one, zero)
    c.defaults = {"enable": True}
    c.outputs = {"damper": damper, "reheat_valve": "hv.valve", "airflow_sp": flow_sp, "dat_sp": dat_sp, "cooling": cooling, "deadband": dead,
                 "heating": heating, "pressure_request": preq, "cooling_request": creq}
    return block("VAV Hot Water Reheat",
        "Zone control with Cooling, Deadband and Heating modes. Cooling raises the airflow setpoint from minimum to cooling maximum. Heating first raises the discharge air "
        "temperature setpoint at heating minimum airflow, then raises airflow to heating maximum. The damper controls airflow; the reheat valve (Heating Valve block) controls DAT. "
        "Zone sensor out of range: deadband, reheat closed. Airflow sensor out of range: damper at its fallback position. DAT sensor out of range: reheat closed. Disabled: closed.",
        [inp("zone_temp", "Zone Temp"), inp("cool_sp", "Cooling Setpoint"), inp("heat_sp", "Heating Setpoint"), inp("airflow", "Airflow (cfm)"), inp("dat", "Discharge Air Temp"),
         inp("enable", "Enable", "boolean", False)],
        [out("damper", "Damper %"), out("reheat_valve", "Reheat Valve %"), out("airflow_sp", "Active Airflow Setpoint"), out("dat_sp", "Active DAT Setpoint"),
         out("cooling", "Cooling", "boolean"), out("deadband", "Deadband", "boolean"), out("heating", "Heating", "boolean"),
         out("pressure_request", "Static Pressure Request"), out("cooling_request", "Cooling Request")],
        [param("min_flow", "Minimum airflow (cfm)", 200, "cfm", 0, 5000, 10), param("cool_max_flow", "Cooling max airflow (cfm)", 1000, "cfm", 100, 20000, 10),
         param("heat_min_flow", "Heating min airflow (cfm)", 300, "cfm", 0, 10000, 10), param("heat_max_flow", "Heating max airflow (cfm)", 600, "cfm", 0, 10000, 10),
         param("dat_min", "DAT setpoint at no heat", 70, "°F", 55, 90, 0.5), param("dat_max", "DAT setpoint maximum", 90, "°F", 70, 105, 0.5),
         param("zone_kp", "Zone Kp (% per °F)", 25), param("zone_ki", "Zone Ki (per s)", 0.2), param("flow_kp", "Airflow Kp", 0.05), param("flow_ki", "Airflow Ki (per s)", 0.01),
         param("valve_kp", "Valve Kp", 3), param("valve_ki", "Valve Ki (per s)", 0.05), param("request_damper", "Pressure request above damper %", 95, "%"),
         param("fallback_damper", "Damper % on airflow sensor fail", 30, "%")],
        c)


# ---------------- 2-4. setpoint resets ----------------
def reset_block(label, description, enable_id, enable_label, unit, start, lo, hi, step_lo, step_hi, interval, trim, respond, max_respond, ignore):
    c = Circuit()
    zero = c.k("zero", 0)
    net = c.node("net", "subtract", {"a": "@requests", "b": c.k("ig", "$ignore")})
    eff = c.node("eff", "maximum", {"a": net, "b": zero})
    lost = c.cmp("lost", "@requests", "<", zero)
    act = c.sel("act", lost, c.k("minus", -1), eff)
    sp = c.node("tr", "trim_respond", {"requests": act, "enable": f"@{enable_id}"}, start="$start", min="$min", max="$max", interval_s="$interval_s",
                trim="$trim", respond="$respond", max_respond="$max_respond")
    c.defaults = {enable_id: True}
    c.outputs = {"setpoint": sp, "requests": eff}
    return block(label, description + " Every interval: with no effective requests (requests minus the ignored ones) the setpoint moves by Trim; otherwise by Respond per "
                 "request, at most Max response. Disabled: Start value. A negative request value (lost signal) holds the setpoint.",
        [inp("requests", "Requests"), inp(enable_id, enable_label, "boolean", False)],
        [out("setpoint", "Active Setpoint"), out("requests", "Effective Requests")],
        [param("start", "Start value", start, unit), param("min", "Minimum", lo, unit, step_lo, step_hi, 0.05 if hi < 5 else 0.5),
         param("max", "Maximum", hi, unit, step_lo, step_hi, 0.05 if hi < 5 else 0.5), param("interval_s", "Adjust interval (s)", interval, "s"),
         param("trim", "Trim step (no requests)", trim, unit), param("respond", "Respond step per request", respond, unit), param("max_respond", "Max response per interval", max_respond, unit),
         param("ignore", "Ignored requests", ignore, "")],
        c, relations=[["min", "<", "max"]])


def static_reset():
    return reset_block("Duct Static Pressure Reset", "Duct static pressure setpoint (in. w.c.) reset by VAV box requests.", "fan_on", "Fan Proven", "inWC",
                       1.0, 0.5, 1.5, 0.1, 4.0, 120, -0.05, 0.06, 0.15, 2)


def sat_reset():
    return reset_block("Supply Air Temp Reset", "AHU supply air temperature setpoint (°F) reset by zone cooling requests (more demand lowers it).", "fan_on", "Fan Proven", "°F",
                       60, 55, 65, 50, 75, 120, 0.5, -0.5, 1.5, 2)


def hydronic_dp_reset():
    return reset_block("Hydronic DP Reset", "Loop differential pressure setpoint (psi) reset by terminal valve requests (connect it to Pump DP Control).", "pump_on", "Pump Proven",
                       "psi", 12, 5, 20, 1, 60, 300, -0.5, 0.75, 1.5, 1)


# ---------------- 5. pump DP control ----------------
def pump_dp():
    c = Circuit()
    zero = c.k("zero", 0)
    c.b("fp", "fan_proof", proof_delay="$proof_delay")
    c.w("@enable", "fp.command")
    c.w("@proof", "fp.status")
    cmd = "fp.run"
    proven = c.and_("proven", cmd, "@proof")
    ok, bad_ = c.valid("dok", "@dp", "$dp_low", "$dp_high")
    mn = c.k("mn", "$min_speed")
    pid = c.node("pid", "pi", {"pv": "@dp", "sp": "@dp_sp", "en": c.and_("pen", proven, ok)}, kp="$kp", ki="$ki", out_min="$min_speed", out_max="$max_speed", action="reverse")
    s1 = c.sel("s_ok", ok, pid, c.k("fb", "$fallback_speed"))
    s2 = c.sel("s_run", proven, s1, mn)
    speed = c.sel("speed", cmd, s2, zero)
    c.defaults = {"proof": True}
    c.outputs = {"speed": speed, "run_command": cmd, "run_status": proven, "fail": "fp.fail", "sensor_fail": c.and_("sfail", cmd, bad_)}
    return block("Pump DP Control",
        "VFD speed to hold the active differential pressure setpoint. Speed is at minimum until the pump is proven; no proof within the delay latches Fail to Prove "
        "(stops) until disabled. DP sensor out of range: fallback speed. Disabled: 0 %.",
        [inp("dp", "Loop DP"), inp("dp_sp", "Active DP Setpoint"), inp("enable", "Enable", "boolean"), inp("proof", "Run Proof", "boolean", False)],
        [out("speed", "Speed Command %"), out("run_command", "Run Command", "boolean"), out("run_status", "Run Status", "boolean"),
         out("fail", "Fail to Prove", "boolean"), out("sensor_fail", "DP Sensor Fail", "boolean")],
        [param("kp", "Kp", 4, "", 0, 50, 0.1), param("ki", "Ki (per s)", 0.2, "1/s", 0, 5, 0.01), param("min_speed", "Minimum speed %", 30, "%", 0, 100, 1),
         param("max_speed", "Maximum speed %", 100, "%", 0, 100, 1), param("fallback_speed", "Speed % on DP sensor fail", 50, "%"), param("proof_delay", "Proof delay (s)", 45, "s"),
         param("dp_low", "DP valid from", -2, "psi"), param("dp_high", "DP valid to", 100, "psi")],
        c, relations=[["min_speed", "<", "max_speed"]])


# ---------------- 6. filter DP alarm ----------------
def filter_alarm():
    c = Circuit()
    ok, bad_ = c.valid("dok", "@dp", "$dp_low", "$dp_high")
    high = c.cmp("high", "@dp", ">", c.k("lim", "$limit"))
    alarm = c.node("delay", "on_delay", {"in": c.and_("cond", "@fan_on", ok, high)}, delay_s="$delay_s")
    sfail = c.node("sdelay", "on_delay", {"in": c.and_("scond", "@fan_on", bad_)}, delay_s="$sensor_delay_s")
    c.outputs = {"alarm": alarm, "sensor_fail": sfail}
    return block("Filter DP Alarm",
        "Alarm when the filter differential pressure stays above the limit for the delay while the supply fan is proven. Fan stopped: no alarm and the timer restarts. "
        "DP reading out of range while the fan runs: Sensor Fail (and no filter alarm).",
        [inp("dp", "Filter DP (in. w.c.)"), inp("fan_on", "Fan Proven", "boolean")],
        [out("alarm", "Filter Alarm", "boolean"), out("sensor_fail", "DP Sensor Fail", "boolean")],
        [param("limit", "Alarm above (in. w.c.)", 1.0, "inWC", 0.1, 5, 0.05), param("delay_s", "Alarm delay (s)", 300, "s"), param("dp_low", "DP valid from", -0.1, "inWC"),
         param("dp_high", "DP valid to", 6, "inWC"), param("sensor_delay_s", "Sensor fail delay (s)", 30, "s")],
        c)


BLOCKS = {"vav_reheat": vav_reheat(), "duct_static_reset": static_reset(), "sat_reset": sat_reset(), "hydronic_dp_reset": hydronic_dp_reset(),
          "pump_dp_control": pump_dp(), "filter_dp_alarm": filter_alarm()}


def main():
    data = json.loads(PATH.read_text(encoding="utf-8"))
    data["blocks"].update(BLOCKS)
    PATH.write_text(json.dumps(data, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    print("updated", ", ".join(BLOCKS))


if __name__ == "__main__":
    main()
