#!/usr/bin/env python3
"""Writes the T3000 HVAC wire sheet templates (custom_components/bas_wiresheet/templates/hvac-*.json).

Run from the repository root: python3 tools/hvac_templates.py. Points are generic placeholders ({{key}}) filled in by
the editor's "New Sheet from Template" dialog; every default is a point the user maps to the real wiring."""
import json
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / "custom_components" / "bas_wiresheet" / "templates"
CATALOG = json.loads((ROOT / "custom_components" / "bas_wiresheet" / "runtime" / "blocks.json").read_text(encoding="utf-8"))["blocks"]


class Sheet:
    def __init__(self, suffix, title, program_offset, work_vars, note):
        self.suffix, self.title, self.offset, self.work_vars, self.note = suffix, title, program_offset, work_vars, note
        self.blocks, self.wires, self.points, self.signals = [], [], [], {}

    def add(self, bid, type_, label=None, **params):
        self.blocks.append({"id": bid, "type": type_, "label": label or CATALOG[type_]["label"], "params": params})
        return bid

    def wire(self, src, dst):
        a, ap = src.split(".")
        b, bp = dst.split(".")
        self.wires.append({"id": f"w{len(self.wires) + 1}", "from": {"block": a, "port": ap}, "to": {"block": b, "port": bp}})

    def node(self, bid, type_, inputs, label=None, **params):
        self.add(bid, type_, label, **params)
        for port, src in inputs.items():
            self.wire(src, f"{bid}.{port}")
        return bid

    def read(self, bid, key, label, default, unit="", boolean=False):
        self.points.append((key, label, default))
        self.add(bid, "t3_read", label, point="{{%s}}" % key, value_type="boolean" if boolean else "number", unit=unit)
        return f"{bid}.value"

    def write(self, bid, key, label, default, src, boolean=False):
        self.points.append((key, label, default))
        self.add(bid, "t3_write", label, point="{{%s}}" % key, value_type="boolean" if boolean else "number")
        if default.startswith("OUT"):  # what the physical port must be able to do
            self.signals[key] = self.blocks[-1]["signal"] = "digital" if boolean else "analog"
        self.wire(src, f"{bid}.in")

    def read_shared(self, bid, key, label, unit="", boolean=False):
        self.add(bid, "t3_read", label, point="{{%s}}" % key, value_type="boolean" if boolean else "number", unit=unit)
        return f"{bid}.value"

    def const(self, bid, value, label=None, unit=""):
        self.add(bid, "constant", label or str(value), value_type="boolean" if isinstance(value, bool) else "number", value=value, unit=unit)
        return f"{bid}.value"

    def layout(self):
        """Columns by signal depth (feedback through points is not a wire), rows stacked by block height."""
        depth = {b["id"]: 0 for b in self.blocks}
        for _ in range(len(self.blocks)):
            for w in self.wires:
                a, b = w["from"]["block"], w["to"]["block"]
                if depth[b] < depth[a] + 1 <= 7:
                    depth[b] = depth[a] + 1
        last = max(depth.values())
        for b in self.blocks:
            if b["type"] == "t3_write":
                depth[b["id"]] = last
        y = {}
        for b in self.blocks:
            d = CATALOG[b["type"]]
            col = depth[b["id"]]
            ports = max(len(d.get("inputs", [])), len(d.get("outputs", [])))
            b["position"] = {"x": 40 + col * 340, "y": y.get(col, 40)}
            y[col] = y.get(col, 40) + 150 + 22 * ports

    def json(self):
        self.layout()
        return {"schema": "bas-wiresheet/1", "id": "", "name": "", "mode": "t3000", "description": "", "equipment": [],
                "t3000": {"device_instance": "{{instance}}", "program_slot": "{{program_%d}}" % self.offset, "work_vars": [self.work_vars]},
                "blocks": self.blocks, "wires": self.wires}


def template(tid, name, description, sheets, shared=(), exclusive=()):
    inputs = [{"key": "instance", "label": "Controller BACnet instance", "kind": "integer", "default": 1}]
    for s in sheets:
        inputs.append({"key": f"program_{s.offset}", "label": f"Program slot for {s.title} (1-16)" if len(sheets) > 1 else "Program slot (1-16)",
                       "kind": "integer", "default": s.offset})
    seen = set()
    for key, label, default in [*shared, *[p for s in sheets for p in s.points]]:
        if key not in seen:
            seen.add(key)
            signal = next((s.signals[key] for s in sheets if key in s.signals), None)
            inputs.append({"key": key, "label": label, "kind": "point", "default": default, **({"exclusive": True} if key in exclusive else {}),
                           **({"signal": signal} if signal else {})})
    data = {"template": {"id": tid, "name": name, "description": description, "mode": "t3000", "inputs": inputs},
            "sheets": [{"suffix": s.suffix, "title": s.title, "note": s.note, "sheet": s.json()} for s in sheets]}
    if len(sheets) > 1:  # the programs of one set are checked together when they are compiled or sent
        for item in data["sheets"]:
            item["sheet"]["t3000"]["template"] = {"id": tid, "set": "{{set}}", "part": item["suffix"]}
    (OUT / f"{tid}.json").write_text(json.dumps(data, indent=1, ensure_ascii=False) + "\n", encoding="utf-8")
    return data


# ---------------- 1. VAV terminal ----------------
def vav_terminal():
    s = Sheet("", "VAV Terminal", 1, "VAR60-128", "")
    zt = s.read("zone", "zone_temp", "Zone Temp (input)", "IN1", "°F")
    csp = s.read("csp", "cool_sp", "Cooling Setpoint (variable)", "VAR1", "°F")
    hsp = s.read("hsp", "heat_sp", "Heating Setpoint (variable)", "VAR2", "°F")
    af = s.read("flow", "airflow", "Airflow (input)", "IN2", "cfm")
    dat = s.read("dat", "dat", "Discharge Air Temp (input)", "IN3", "°F")
    en = s.read("en", "enable", "Unit Enable (variable)", "VAR3", boolean=True)
    v = s.node("vav", "vav_reheat", {"zone_temp": zt, "cool_sp": csp, "heat_sp": hsp, "airflow": af, "dat": dat, "enable": en}, "VAV Box")
    s.write("o_damper", "damper", "Damper % (output)", "OUT1", f"{v}.damper")
    s.write("o_valve", "reheat_valve", "Reheat Valve % (output)", "OUT2", f"{v}.reheat_valve")
    s.write("o_flowsp", "airflow_sp", "Active Airflow Setpoint (variable)", "VAR4", f"{v}.airflow_sp")
    s.write("o_datsp", "dat_sp", "Active DAT Setpoint (variable)", "VAR5", f"{v}.dat_sp")
    s.write("o_cool", "cooling", "Cooling Mode (variable)", "VAR6", f"{v}.cooling", True)
    s.write("o_dead", "deadband", "Deadband Mode (variable)", "VAR7", f"{v}.deadband", True)
    s.write("o_heat", "heating", "Heating Mode (variable)", "VAR8", f"{v}.heating", True)
    s.write("o_preq", "pressure_request", "Static Pressure Request (variable)", "VAR9", f"{v}.pressure_request")
    s.write("o_creq", "cooling_request", "Cooling Request (variable)", "VAR10", f"{v}.cooling_request")
    return template("hvac-vav-reheat", "VAV Terminal - Hot Water Reheat",
                    "Zone temperature, airflow and DAT with damper and reheat valve control (Cooling, Deadband, Heating). T3000 program. "
                    "Map every point to the controller wiring; outputs 1 and 2 must be analog outputs.", [s])


# ---------------- 2. AHU: two programs (one does not fit in 2000 bytes) ----------------
def ahu():
    shared = [("ahu_freeze", "Shared: Freeze Trip (variable)", "VAR20"), ("ahu_proven", "Shared: Supply Fan Proven (variable)", "VAR23"),
              ("ahu_heartbeat", "Shared: Temperatures Heartbeat (variable used for nothing else)", "VAR30"),
              ("ahu_fan_heartbeat", "Shared: Fan and Resets Heartbeat (variable used for nothing else)", "VAR31")]
    a = Sheet("-fan", "AHU Fan and Resets", 1, "VAR50-89", "Supply fan with proof, supervision of the Temperatures program, duct static control and reset, filter alarm.")
    en = a.read("en", "fan_enable", "AHU Enable (variable)", "VAR1", boolean=True)
    st = a.read("status", "fan_status", "Supply Fan Status (input)", "IN1", boolean=True)
    frz = a.read_shared("freeze", "ahu_freeze", "Freeze Trip (from AHU Temperatures)", boolean=True)
    dsp = a.read("static", "duct_static", "Duct Static Pressure (input)", "IN2", "inWC")
    fdp = a.read("filter", "filter_dp", "Filter DP (input)", "IN3", "inWC")
    preq = a.read("preq", "static_requests", "Static Pressure Requests from VAV boxes (variable)", "VAR2")
    beat = a.read_shared("beat", "ahu_heartbeat", "Temperatures Heartbeat")
    off = a.node("not_en", "not", {"in": en}, "AHU Off")
    alive = a.node("temps", "activity_monitor", {"signal": beat, "reset": f"{off}.out"}, "Temperatures Program Activity", timeout_s=10)
    ok = a.node("not_frz", "not", {"in": frz}, "No Freeze Trip")
    cmd = a.node("fan_cmd", "and", {"a": en, "b": f"{ok}.out", "c": f"{alive}.active"}, "Fan Command")
    fp = a.node("fan", "fan_proof", {"command": f"{cmd}.out", "status": st}, "Supply Fan", proof_delay=30)
    proven = a.node("proven", "and", {"a": f"{fp}.run", "b": st}, "Fan Proven")
    rs = a.node("static_reset", "duct_static_reset", {"requests": preq, "fan_on": f"{proven}.out"}, "Static Pressure Reset")
    a.add("dsp_ok", "range_check", "Static Sensor Valid", low=-0.5, high=10)
    a.wire(dsp, "dsp_ok.in")
    pid_en = a.node("pid_en", "and", {"a": f"{proven}.out", "b": "dsp_ok.ok"}, "Static PID Enable")
    pid = a.node("static_pid", "pi", {"pv": dsp, "sp": f"{rs}.setpoint", "en": f"{pid_en}.out"}, "Static Pressure PID", kp=20, ki=2, out_min=30, out_max=100, action="reverse")
    fb = a.const("fb_speed", 40, "Speed on sensor fail", "%")
    spd1 = a.node("spd_ok", "select", {"s": "dsp_ok.ok", "a": f"{pid}.out", "b": fb}, "Speed (sensor ok)")
    zero = a.const("zero", 0)
    spd = a.node("spd", "select", {"s": f"{proven}.out", "a": f"{spd1}.out", "b": zero}, "Fan Speed")
    flt = a.node("filter_alarm", "filter_dp_alarm", {"dp": fdp, "fan_on": f"{proven}.out"}, "Filter Alarm")
    a.write("o_fan", "fan_start", "Supply Fan Start (output)", "OUT1", f"{fp}.run", True)
    a.write("o_speed", "fan_speed", "Supply Fan Speed % (output)", "OUT2", f"{spd}.out")
    a.write("o_proven", "ahu_proven", "Shared: Supply Fan Proven (variable)", "VAR23", f"{proven}.out", True)
    a.write("o_stsp", "static_sp", "Active Static Setpoint (variable)", "VAR22", f"{rs}.setpoint")
    a.write("o_ffail", "fan_fail", "Supply Fan Fail (variable)", "VAR24", f"{fp}.fail", True)
    a.write("o_filter", "filter_alarm", "Filter Alarm (variable)", "VAR25", f"{flt}.alarm", True)
    a.write("o_fsens", "filter_sensor_fail", "Filter DP Sensor Fail (variable)", "VAR26", f"{flt}.sensor_fail", True)
    a.write("o_tlost", "temps_lost", "Temperatures Program Lost (variable)", "VAR27", f"{alive}.lost", True)
    a.write("o_tok", "temps_active", "Temperatures Program Active (variable)", "VAR28", f"{alive}.active", True)
    fhb = a.add("heartbeat", "heartbeat", "Fan and Resets Heartbeat")
    a.write("o_fbeat", "ahu_fan_heartbeat", "Shared: Fan and Resets Heartbeat (variable)", "VAR31", f"{fhb}.out")

    b = Sheet("-temp", "AHU Temperatures", 2, "VAR90-128", "Freeze protection, SAT reset, economizer, heating and cooling valves; writes its heartbeat and supervises Fan and Resets.")
    oat = b.read("oat", "oat", "Outdoor Air Temp (input)", "IN4", "°F")
    rat = b.read("rat", "rat", "Return Air Temp (input)", "IN5", "°F")
    mat = b.read("mat", "mat", "Mixed Air Temp (input)", "IN6", "°F")
    satv = b.read("satt", "sat", "Supply Air Temp (input)", "IN7", "°F")
    pvv = b.read_shared("proven_var", "ahu_proven", "Supply Fan Proven (from AHU Fan)", boolean=True)
    # the fan program is supervised too: without it the proven flag is an old value, so it does not count (no latch:
    # the outputs go to their safe position and come back on their own)
    fbeat = b.read_shared("beat", "ahu_fan_heartbeat", "Fan and Resets Heartbeat")
    always = b.const("always", True, "Recover by itself")
    fana = b.node("fan_prog", "activity_monitor", {"signal": fbeat, "reset": always}, "Fan and Resets Program Activity", timeout_s=10)
    running = b.node("proven", "and", {"a": pvv, "b": f"{fana}.active"}, "Fan Proven and Supervised")
    pv = f"{running}.out"
    rst = b.read("freset", "freeze_reset", "Freeze Reset (variable)", "VAR4", boolean=True)
    creq = b.read("creq", "cooling_requests", "Cooling Requests from VAV boxes (variable)", "VAR3")
    sat = b.node("sat_reset", "sat_reset", {"requests": creq, "fan_on": pv}, "SAT Reset")
    sp = f"{sat}.setpoint"
    fz = b.node("freeze", "freeze_protection", {"temp": mat, "reset": rst}, "Freeze Protection", limit=38, delay_s=5)
    eco = b.node("eco", "economizer", {"oat": oat, "rat": rat, "mat": mat, "fan_on": pv, "mat_sp": sp}, "Economizer")
    nf = b.node("not_trip", "not", {"in": f"{fz}.trip"}, "No Freeze")
    zero = b.const("zero", 0)
    dmp = b.node("damper", "select", {"s": f"{nf}.out", "a": f"{eco}.damper", "b": zero}, "OA Damper (closed on freeze)")
    two = b.const("htg_offset", 2, "Heating offset", "°F")
    hsp = b.node("htg_sp", "subtract", {"a": sp, "b": two}, "Heating Setpoint")
    hv = b.node("htg", "heating_valve", {"temp": satv, "setpoint": f"{hsp}.out", "enable": pv, "freeze": f"{fz}.trip"}, "Heating Valve")
    clg_en = b.node("clg_en", "and", {"a": pv, "b": f"{nf}.out"}, "Cooling Enable")
    cv = b.node("clg", "cooling_valve", {"temp": satv, "setpoint": sp, "enable": f"{clg_en}.out", "oat": oat}, "Cooling Valve")
    hb = b.add("heartbeat", "heartbeat", "Temperatures Heartbeat")
    b.write("o_beat", "ahu_heartbeat", "Shared: Temperatures Heartbeat (variable)", "VAR30", f"{hb}.out")
    b.write("o_trip", "ahu_freeze", "Shared: Freeze Trip (variable)", "VAR20", f"{fz}.trip", True)
    b.write("o_fanprog", "fan_program_active", "Fan and Resets Program Active (variable)", "VAR29", f"{fana}.active", True)
    b.write("o_satsp", "ahu_sat_sp", "Active SAT Setpoint (variable)", "VAR21", sp)
    b.write("o_damper", "oa_damper", "Outdoor Air Damper % (output)", "OUT3", f"{dmp}.out")
    b.write("o_htg", "heating_out", "Heating Valve % (output)", "OUT4", f"{hv}.valve")
    b.write("o_clg", "cooling_out", "Cooling Valve % (output)", "OUT5", f"{cv}.valve")
    return template("hvac-ahu-vav-economizer", "AHU - VAV with Economizer",
                    "Supply fan with proof, duct static pressure control, static and SAT resets from VAV requests, economizer, heating and cooling valves, freeze "
                    "protection and filter alarm. T3000: two programs on one controller (one program cannot hold it), linked by shared variables. Load both. "
                    "The fan runs only while the Temperatures program is active (heartbeat); if it stops, the fan stops until AHU Enable is turned off. "
                    "If Fan and Resets stops, Temperatures closes the outdoor damper and disables the valves (freeze protection still opens heating).",
                    [a, b], shared, exclusive=("ahu_heartbeat", "ahu_fan_heartbeat"))


# ---------------- 3. Steam to hot water heat exchanger ----------------
def lead_lag(s, enable, p1, p2, alternate_on):
    nrun = s.node("stopped", "not", {"in": alternate_on}, "System Stopped")
    tg = s.node("alternate", "toggle", {"in": f"{nrun}.out"}, "Alternate Lead")
    ll = s.node("pumps", "lead_lag_pumps", {"enable": enable, "proof1": p1, "proof2": p2, "pump2_lead": f"{tg}.out"}, "Lead/Lag Pumps", proof_delay=15)
    a1 = s.node("p1_on", "and", {"a": f"{ll}.pump1", "b": p1}, "Pump 1 Proven")
    a2 = s.node("p2_on", "and", {"a": f"{ll}.pump2", "b": p2}, "Pump 2 Proven")
    pr = s.node("pump_proven", "or", {"a": f"{a1}.out", "b": f"{a2}.out"}, "A Pump Proven")
    return ll, f"{tg}.out", f"{pr}.out"


def heat_exchanger():
    s = Sheet("", "Steam Heat Exchanger", 1, "VAR60-128", "")
    sup = s.read("supply", "hws_temp", "Hot Water Supply Temp (input)", "IN1", "°F")
    oat = s.read("oat", "oat", "Outdoor Air Temp (input)", "IN2", "°F")
    en = s.read("en", "enable", "System Enable (variable)", "VAR1", boolean=True)
    p1 = s.read("pr1", "pump1_status", "Pump 1 Status (input)", "IN3", boolean=True)
    p2 = s.read("pr2", "pump2_status", "Pump 2 Status (input)", "IN4", boolean=True)
    hx = s.add("hx", "hx_steam", "Heat Exchanger")
    s.wire(sup, "hx.supply_temp")
    s.wire(oat, "hx.oat")
    s.wire(en, "hx.enable")
    ll, lead2, proven = lead_lag(s, f"{hx}.pump", p1, p2, f"{hx}.pump")
    s.wire(proven, "hx.pump_proof")
    s.write("o_valve", "steam_valve", "Steam Valve % (output)", "OUT1", "hx.valve")
    s.write("o_p1", "pump1", "Pump 1 Start (output)", "OUT2", f"{ll}.pump1", True)
    s.write("o_p2", "pump2", "Pump 2 Start (output)", "OUT3", f"{ll}.pump2", True)
    s.write("o_sp", "supply_sp", "Active Supply Setpoint (variable)", "VAR2", "hx.setpoint")
    s.write("o_proven", "pump_proven", "Pump Proven (variable)", "VAR3", proven, True)
    s.write("o_lead", "pump2_is_lead", "Pump 2 is Lead (variable)", "VAR4", lead2, True)
    s.write("o_f1", "pump1_fail", "Pump 1 Fail (variable)", "VAR5", f"{ll}.pump1_fail", True)
    s.write("o_f2", "pump2_fail", "Pump 2 Fail (variable)", "VAR6", f"{ll}.pump2_fail", True)
    s.write("o_both", "both_fail", "Both Pumps Failed (variable)", "VAR7", f"{ll}.both_fail", True)
    return template("hvac-hx-steam", "Heat Exchanger - Steam to Hot Water",
                    "Outdoor air reset (Heat Exchanger block), two lead/lag pumps alternated on each stop, steam valve enabled only after a pump is proven. "
                    "T3000 program. The steam valve output must be an analog output.", [s])


# ---------------- 4. Duplex VFD hot water pumps: two programs (one does not fit in 2000 bytes) ----------------
def pumps():
    shared = [("p_enable", "Pumping Enable (variable)", "VAR1"), ("p_proven", "Shared: Run Proof (variable)", "VAR5"),
              ("p_heartbeat", "Shared: Pump Sequence Heartbeat (variable used for nothing else)", "VAR11")]
    a = Sheet("-seq", "Pump Sequence", 1, "VAR60-89", "Lead/lag with alternation on each stop and transfer on start failure.")
    en = a.read_shared("en", "p_enable", "Pumping Enable", boolean=True)
    p1 = a.read("pr1", "pump1_status", "Pump 1 Status (input)", "IN1", boolean=True)
    p2 = a.read("pr2", "pump2_status", "Pump 2 Status (input)", "IN2", boolean=True)
    ll, lead2, proven = lead_lag(a, en, p1, p2, en)
    one, two, zero = a.const("one", 1, "Pump 1"), a.const("two", 2, "Pump 2"), a.const("zero", 0, "None")
    n1 = a.node("req1", "select", {"s": f"{ll}.pump1", "a": one, "b": zero}, "Requested (1)")
    n2 = a.node("requested", "select", {"s": f"{ll}.pump2", "a": two, "b": f"{n1}.out"}, "Requested Pump")
    a.write("o_p1", "pump1", "Pump 1 Start (output)", "OUT1", f"{ll}.pump1", True)
    a.write("o_p2", "pump2", "Pump 2 Start (output)", "OUT2", f"{ll}.pump2", True)
    a.write("o_proven", "p_proven", "Shared: Run Proof (variable)", "VAR5", proven, True)
    a.write("o_req", "requested_pump", "Requested Pump 0/1/2 (variable)", "VAR4", f"{n2}.out")
    a.write("o_lead", "pump2_is_lead", "Pump 2 is Lead (variable)", "VAR10", lead2, True)
    a.write("o_f1", "pump1_fail", "Pump 1 Fail (variable)", "VAR6", f"{ll}.pump1_fail", True)
    a.write("o_f2", "pump2_fail", "Pump 2 Fail (variable)", "VAR7", f"{ll}.pump2_fail", True)
    hb = a.add("heartbeat", "heartbeat", "Pump Sequence Heartbeat")
    a.write("o_beat", "p_heartbeat", "Shared: Pump Sequence Heartbeat (variable)", "VAR11", f"{hb}.out")

    b = Sheet("-dp", "Pump DP Control", 2, "VAR90-128", "VFD speed on the loop DP setpoint, reset by terminal valve requests.")
    en2 = b.read_shared("en", "p_enable", "Pumping Enable", boolean=True)
    pvv = b.read_shared("proven_var", "p_proven", "Run Proof (from Pump Sequence)", boolean=True)
    beat = b.read_shared("beat", "p_heartbeat", "Pump Sequence Heartbeat")
    off = b.node("not_en", "not", {"in": en2}, "Pumping Off")
    seq = b.node("seq", "activity_monitor", {"signal": beat, "reset": f"{off}.out"}, "Pump Sequence Program Activity", timeout_s=10)
    proven = b.node("proven", "and", {"a": pvv, "b": f"{seq}.active"}, "Run Proof, Supervised")
    run_en = b.node("vfd_en", "and", {"a": en2, "b": f"{seq}.active"}, "VFD Enable")
    pv = f"{proven}.out"
    dp = b.read("dp", "loop_dp", "Loop Differential Pressure (input)", "IN3", "psi")
    req = b.read("req", "valve_requests", "Terminal Valve Requests (variable)", "VAR2")
    rs = b.node("dp_reset", "hydronic_dp_reset", {"requests": req, "pump_on": pv}, "DP Reset")
    vfd = b.node("vfd", "pump_dp_control", {"dp": dp, "dp_sp": f"{rs}.setpoint", "enable": f"{run_en}.out", "proof": pv}, "Pump DP Control", proof_delay=45)
    # sequence program lost: keep water moving at a fixed speed (the pump commands hold), until Pumping Enable is cycled
    held = b.node("held", "and", {"a": f"{seq}.lost", "b": en2}, "Hold Speed")
    fixed = b.const("hold_speed", 50, "Speed if Pump Sequence is lost", "%")
    spd = b.node("speed", "select", {"s": f"{held}.out", "a": fixed, "b": f"{vfd}.speed"}, "VFD Speed")
    b.write("o_speed", "vfd_speed", "VFD Speed % (output)", "OUT3", f"{spd}.out")
    b.write("o_seqlost", "sequence_lost", "Pump Sequence Program Lost (variable)", "VAR12", f"{seq}.lost", True)
    b.write("o_dpsp", "dp_sp", "Active DP Setpoint (variable)", "VAR3", f"{rs}.setpoint")
    b.write("o_vfail", "vfd_fail", "Fail to Prove (variable)", "VAR8", f"{vfd}.fail", True)
    b.write("o_dpfail", "dp_sensor_fail", "DP Sensor Fail (variable)", "VAR9", f"{vfd}.sensor_fail", True)
    return template("hvac-hw-pumps", "Hot Water Pumps - Duplex VFD",
                    "Lead/lag pumps alternated on each stop, transfer on start failure, VFD speed holding the loop DP setpoint reset by terminal valve requests. "
                    "Requested pump, run proof, active DP and each pump failure are published in variables. T3000: two programs on one controller "
                    "(one program cannot hold it), linked by shared variables. Load both. If Pump Sequence stops, the VFD holds a fixed speed until Pumping "
                    "Enable is turned off.", [a, b], shared, exclusive=("p_heartbeat",))


# ---------------- simulation demo: a VAV box request moves the AHU static setpoint and the fan ----------------
def demo():
    s = Sheet("", "Demo", 1, "VAR60-128", "")
    zt = s.read("zone", "zone_temp", "Zone Temp (input)", "IN1", "°F")
    csp = s.read("csp", "cool_sp", "Cooling Setpoint", "VAR1", "°F")
    hsp = s.read("hsp", "heat_sp", "Heating Setpoint", "VAR2", "°F")
    af = s.read("flow", "airflow", "Box Airflow", "IN2", "cfm")
    dat = s.read("dat", "dat", "Box DAT", "IN3", "°F")
    fan = s.read("fan", "fan_status", "AHU Fan Proven", "IN4", boolean=True)
    dsp = s.read("static", "duct_static", "Duct Static Pressure", "IN5", "inWC")
    v = s.node("vav", "vav_reheat", {"zone_temp": zt, "cool_sp": csp, "heat_sp": hsp, "airflow": af, "dat": dat, "enable": fan}, "VAV Box")
    rs = s.node("static_reset", "duct_static_reset", {"requests": f"{v}.pressure_request", "fan_on": fan}, "Static Pressure Reset",
                interval_s=30, ignore=0, respond=0.1, max_respond=0.1)
    pid = s.node("fan_pid", "pi", {"pv": dsp, "sp": f"{rs}.setpoint", "en": fan}, "Supply Fan Static PID", kp=20, ki=1, out_min=30, out_max=100, action="reverse")
    zero = s.const("zero", 0)
    spd = s.node("fan_speed", "select", {"s": fan, "a": f"{pid}.out", "b": zero}, "Supply Fan Speed")
    s.write("o_damper", "damper", "Box Damper %", "OUT1", f"{v}.damper")
    s.write("o_valve", "reheat_valve", "Box Reheat Valve %", "OUT2", f"{v}.reheat_valve")
    s.write("o_flowsp", "airflow_sp", "Box Airflow Setpoint", "VAR4", f"{v}.airflow_sp")
    s.write("o_preq", "pressure_request", "Box Pressure Request", "VAR9", f"{v}.pressure_request")
    s.write("o_stsp", "static_sp", "Active Static Setpoint", "VAR22", f"{rs}.setpoint")
    s.write("o_speed", "fan_speed", "Supply Fan Speed %", "OUT3", f"{spd}.out")
    data = template("demo-vav-ahu", "Demo: VAV Reheat + AHU (simulation)",
                    "Simulation demo: a VAV box asking for more air raises the AHU duct static setpoint and the fan speeds up. Open Simulation, choose the scenario "
                    "vav-ahu-static-reset and press Run. Not a controller program: in the field the VAV runs in the box controller and the reset in the AHU controller "
                    "(use the VAV and AHU templates).", [s])
    return data


def main():
    for f in (vav_terminal, ahu, heat_exchanger, pumps, demo):
        d = f()
        print("wrote", d["template"]["id"], [len(x["sheet"]["blocks"]) for x in d["sheets"]])


if __name__ == "__main__":
    main()
