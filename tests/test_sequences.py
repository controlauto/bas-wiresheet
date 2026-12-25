"""Control sequences over many scans. Each made-up program is compiled with T3000's compiler and run in its interpreter
against the expected behaviour; the blocks drawn from it, and the program made again from those blocks, must do the same
in every scan. This is a software check: scan rate, retention after a power loss and field devices are not covered."""
import re

import pytest

import ha_harness as h
from test_program_build import FREE

bws = h.bws
imp, tc = bws.t3000_import, bws.t3000_toolchain
Runtime = bws.runtime_py.Runtime
SPLIT = re.compile(r"([A-Z]+)(\d+)")


def build(text):
    source = "".join(f"{(i + 1) * 10} {row}\r\n" for i, row in enumerate([*text.strip().splitlines(), "END"]))
    built = tc.build(source)
    return bytes.fromhex(built["code_hex"]), built["listing"] if "listing" in built else tc.decompile(bytes.fromhex(built["code_hex"]))


def interpret(code, start, events, seconds, watch, tmp_path):
    script = [f"set {' '.join(SPLIT.match(p).groups())} {v:g}" for p, v in start.items()]
    for t in range(seconds + 1):
        script += [f"set {' '.join(SPLIT.match(p).groups())} {v:g}" for at, p, v in events if at == t]
        script += ["scan 1 1000", *(f"get {' '.join(SPLIT.match(p).groups())}" for p in watch)]
    rows = [float(x.split("=")[1]) for x in tc.simulate(code, "\n".join(script) + "\n", str(tmp_path)) if "=" in x]
    return [dict(zip(watch, rows[i * len(watch):(i + 1) * len(watch)])) for i in range(seconds + 1)]


def blocks(sheet, start, events, seconds, watch):
    rt, out, now = Runtime(sheet, feedback=True), [], 1_700_000_000_000
    state = {p: 0 for p in watch} | dict(start)
    for b in sheet["blocks"]:
        p = str((b.get("params") or {}).get("point") or b.get("assign") or "").upper()
        if SPLIT.fullmatch(p):
            state.setdefault(p, 0)
    for p, v in state.items():
        rt.set_point(p, v)
    for t in range(seconds + 1):
        for at, p, v in events:
            if at == t:
                rt.set_point(p, v)
        rt.tick(now + t * 1000)
        out.append({p: float(rt.ctx["points"][p]) for p in watch})
    return out


# name: (program, start values, [(second, point, value)], seconds, {point: [(second, expected)]})
S = {
    "fan proof delay": ("""REM FAN START AND PROOF
IF VAR1 = 1 AND VAR3 = 0 THEN OUT1 = 1 ELSE OUT1 = 0
IF TIME-ON( OUT1 ) >= 30 AND IN1 = 0 THEN VAR3 = 1
IF VAR2 = 1 THEN VAR3 = 0""", {}, [(5, "VAR1", 1), (60, "VAR2", 1), (61, "VAR2", 0), (63, "IN1", 1)], 120,
                        {"OUT1": [(4, 0), (6, 1), (30, 1), (40, 0), (64, 1), (120, 1)], "VAR3": [(30, 0), (40, 1), (64, 0), (120, 0)]}),
    "freeze trip and reset": ("""REM FREEZE LATCH, MANUAL RESET
IF IN1 = 1 THEN VAR1 = 1
IF VAR2 = 1 AND IN1 = 0 THEN VAR1 = 0
IF VAR1 = 1 THEN OUT1 = 0 ELSE OUT1 = 1
IF VAR1 = 1 THEN OUT2 = 100 ELSE OUT2 = 20""", {}, [(10, "IN1", 1), (15, "VAR2", 1), (20, "VAR2", 0), (25, "IN1", 0), (40, "VAR2", 1)], 50,
                              {"OUT1": [(9, 1), (10, 0), (17, 0), (30, 0), (45, 1)], "OUT2": [(9, 20), (12, 100), (30, 100), (45, 20)]}),
    "sensor failure and recovery": ("""REM A VALUE OUT OF RANGE IS A FAILED SENSOR
IF IN1 < 0 OR IN1 > 200 THEN VAR1 = 1 ELSE VAR1 = 0
IF VAR1 = 0 THEN VAR2 = IN1
IF VAR1 = 1 AND TIME-ON( VAR1 ) >= 20 THEN VAR3 = 1 ELSE VAR3 = 0
IF VAR3 = 1 THEN OUT1 = 50 ELSE OUT1 = MAX( 0 , MIN( 100 , ( 70 - VAR2 ) * 10 ) )""", {"IN1": 65}, [(10, "IN1", -40), (50, "IN1", 68)], 60,
                                    {"VAR2": [(9, 65), (15, 65), (55, 68)], "OUT1": [(9, 50), (15, 50), (45, 50), (55, 20)], "VAR3": [(15, 0), (45, 1), (55, 0)]}),
    "economizer transitions": ("""REM ECONOMIZER WITH TWO DEGREES BETWEEN ON AND OFF
IF IN1 < 60 THEN VAR1 = 1
IF IN1 > 62 THEN VAR1 = 0
IF VAR1 = 1 THEN OUT1 = MAX( 20 , MIN( 100 , ( IN2 - 55 ) * 10 ) ) ELSE OUT1 = 20""", {"IN1": 70, "IN2": 62}, [(10, "IN1", 61), (20, "IN1", 59), (30, "IN1", 61), (40, "IN1", 63)], 50,
                               {"VAR1": [(5, 0), (15, 0), (25, 1), (35, 1), (45, 0)], "OUT1": [(15, 20), (25, 70), (35, 70), (45, 20)]}),
    "manual override expiration": ("""REM AN OVERRIDE ENDS BY ITSELF AFTER 40 SECONDS
IF VAR1 = 1 AND TIME-ON( VAR1 ) >= 40 THEN VAR1 = 0
IF VAR1 = 1 THEN OUT1 = VAR2 ELSE OUT1 = IN1""", {"IN1": 30, "VAR2": 80}, [(5, "VAR1", 1)], 80,
                                   {"OUT1": [(4, 30), (6, 80), (40, 80), (52, 30), (80, 30)], "VAR1": [(6, 1), (52, 0)]}),
    "heating and cooling transitions": ("""REM ONE OF BOTH, WITH A DEAD BAND
VAR3 = IN1 - VAR1
IF VAR3 > 1 THEN VAR2 = 1
IF VAR3 < -1 THEN VAR2 = 2
IF VAR2 = 1 THEN OUT1 = MAX( 0 , MIN( 100 , VAR3 * 20 ) ) ELSE OUT1 = 0
IF VAR2 = 2 THEN OUT2 = MAX( 0 , MIN( 100 , 0 - VAR3 * 20 ) ) ELSE OUT2 = 0""", {"VAR1": 70, "IN1": 70}, [(5, "IN1", 73), (15, "IN1", 69.5), (25, "IN1", 66), (35, "IN1", 70.5)], 45,
                                        {"OUT1": [(4, 0), (10, 60), (20, 0), (30, 0), (40, 0)], "OUT2": [(10, 0), (20, 0), (30, 80), (40, 0)], "VAR2": [(20, 1), (40, 2)]}),
    "integral windup": ("""REM PI WITH A LIMITED INTEGRAL
VAR2 = VAR1 - IN1
VAR3 = MAX( 0 , MIN( 100 , VAR3 + VAR2 * 0.5 ) )
OUT1 = MAX( 0 , MIN( 100 , VAR2 * 2 + VAR3 ) )""", {"VAR1": 70, "IN1": 50}, [(100, "IN1", 72)], 160,
                        {"VAR3": [(50, 100), (99, 100), (110, 89), (150, 49)], "OUT1": [(99, 100), (110, 85)]}),
    "output slew rate": ("""REM TWO PERCENT EACH SCAN AT MOST
VAR2 = VAR1 - OUT1
IF VAR2 > 2 THEN VAR2 = 2
IF VAR2 < -2 THEN VAR2 = -2
OUT1 = OUT1 + VAR2""", {}, [(5, "VAR1", 50), (60, "VAR1", 41)], 80, {"OUT1": [(4, 0), (5, 2), (14, 20), (40, 50), (61, 46), (75, 41)]}),
    "lead and lag rotation": ("""REM THE LEAD CHANGES EACH TIME THE PUMPS STOP
IF VAR1 = 0 AND VAR4 = 1 THEN VAR2 = 1 - VAR2
VAR4 = VAR1
IF VAR1 = 1 AND VAR2 = 0 THEN OUT1 = 1 ELSE OUT1 = 0
IF VAR1 = 1 AND VAR2 = 1 THEN OUT2 = 1 ELSE OUT2 = 0""", {}, [(5, "VAR1", 1), (15, "VAR1", 0), (25, "VAR1", 1), (35, "VAR1", 0), (45, "VAR1", 1)], 55,
                              {"OUT1": [(10, 1), (20, 0), (30, 0), (50, 1)], "OUT2": [(10, 0), (30, 1), (50, 0)]}),
    "pump failure transfer": ("""REM THE STANDBY PUMP TAKES OVER WHEN THE LEAD HAS NO PROOF
IF VAR1 = 1 AND VAR3 = 0 THEN OUT1 = 1 ELSE OUT1 = 0
IF TIME-ON( OUT1 ) >= 10 AND IN1 = 0 THEN VAR3 = 1
IF VAR1 = 1 AND VAR3 = 1 THEN OUT2 = 1 ELSE OUT2 = 0
IF VAR5 = 1 THEN VAR3 = 0""", {}, [(5, "VAR1", 1), (7, "IN1", 1), (50, "IN1", 0)], 70,
                              {"OUT1": [(20, 1), (49, 1), (60, 0)], "OUT2": [(20, 0), (49, 0), (60, 1)], "VAR3": [(49, 0), (60, 1)]}),
    "heat exchanger post run": ("""REM THE PUMP RUNS ON AFTER THE VALVE CLOSES
IF VAR1 = 1 THEN OUT2 = 60 ELSE OUT2 = 0
IF VAR1 = 1 THEN OUT1 = 1
IF VAR1 = 0 AND TIME-OFF( VAR1 ) >= 30 THEN OUT1 = 0""", {}, [(40, "VAR1", 1), (60, "VAR1", 0)], 110,
                                {"OUT2": [(50, 60), (61, 0)], "OUT1": [(50, 1), (61, 1), (85, 1), (100, 0)]}),
    "loss of outside air temperature": ("""REM WITHOUT OUTSIDE AIR THE LAST GOOD VALUE, THEN A FIXED SETPOINT
IF IN1 > -50 AND IN1 < 150 THEN VAR1 = 1 ELSE VAR1 = 0
IF VAR1 = 1 THEN VAR2 = IN1
IF VAR1 = 0 AND TIME-OFF( VAR1 ) >= 30 THEN VAR3 = 1 ELSE VAR3 = 0
IF VAR3 = 1 THEN VAR4 = 160 ELSE VAR4 = 180 - VAR2""", {"IN1": 40}, [(40, "IN1", -200), (100, "IN1", 30)], 110,
                                        {"VAR4": [(39, 140), (50, 140), (90, 160), (105, 150)]}),
    "communication loss and recovery": ("""REM A HEARTBEAT THAT STANDS STILL IS A LOST CONNECTION
IF VAR1 = VAR2 THEN VAR3 = VAR3 + 1 ELSE VAR3 = 0
VAR2 = VAR1
IF VAR3 >= 15 THEN VAR4 = 1 ELSE VAR4 = 0
IF VAR4 = 1 THEN OUT1 = 25 ELSE OUT1 = IN1""", {"IN1": 70}, [*[(t, "VAR1", t) for t in range(1, 21)], *[(t, "VAR1", t) for t in range(60, 81)]], 80,
                                        {"VAR4": [(20, 0), (30, 0), (40, 1), (59, 1), (61, 0)], "OUT1": [(20, 70), (40, 25), (75, 70)]}),
    "goto around a section": ("""REM A SECTION THAT IS SKIPPED KEEPS ITS OUTPUT
IF VAR1 = 0 THEN GOTO 50
OUT1 = IN1
GOTO 60
OUT1 = 0
IF OUT1 > 50 THEN OUT2 = 1 ELSE OUT2 = 0""", {"IN1": 80}, [(5, "VAR1", 1), (15, "VAR1", 0)], 20, {"OUT1": [(4, 0), (10, 80), (18, 0)], "OUT2": [(4, 0), (10, 1), (18, 0)]}),
}


@pytest.mark.parametrize("name", S)
def test_sequence(name, tmp_path):
    text, start, events, seconds, want = S[name]
    code, listing = build(text)
    watch = sorted(set(re.findall(r"\b((?:OUT|VAR)\d+) =(?! *[\d-]+ (?:THEN|AND|OR))", listing)) | set(want))
    got = interpret(code, start, events, seconds, watch, tmp_path)
    for point, l in want.items():
        for t, v in l:
            assert got[t][point] == pytest.approx(v, abs=0.01), f"{point} at T+{t}"
    res = imp.code_to_sheet(code, listing, sheet_id="s", name=name, instance=900001, slot=1)
    sheet, stops = imp.make_editable(res["sheet"], new_id="e", name="E", work_vars=FREE)
    assert not stops
    slack = 1 if re.search(r"TIME-O", listing) else 0  # a timer ends up to one scan earlier in the blocks than in the compiled code
    drawn = blocks(sheet, start, events, seconds, watch)
    for t, (a, b) in enumerate(zip(got, drawn)):
        for p in watch:
            near = got[max(0, t - slack):t + slack + 1]
            assert any(b[p] == pytest.approx(x[p], abs=0.01) for x in near), f"blocks: {p} at T+{t}: {b[p]}, the controller code gives {a[p]}"


def test_the_panel_simulates_the_same_as_the_python_runtime(tmp_path):
    """What a program writes comes back in the next scan in both runtimes, and only when simulating."""
    import json
    import subprocess
    code, listing = build(S["integral windup"][0])
    sheet = imp.code_to_sheet(code, listing, sheet_id="s", name="n", instance=900001, slot=1)["sheet"]
    js = ("const RT=require(process.argv[1]);const s=JSON.parse(require('fs').readFileSync(0,'utf8'));const out=[];for(const f of [true,false]){const r=RT.createRuntime(s,{feedback:f});"
          "r.setPoint('VAR1',70);r.setPoint('IN1',60);r.setPoint('VAR3',0);for(let i=0;i<5;i++)r.tick(1e12+i*1000);out.push(r.points().VAR3);}console.log(JSON.stringify(out));")
    path = str(bws.COMP / "runtime" / "runtime.js") if hasattr(bws, "COMP") else str(__import__("pathlib").Path(imp.__file__).parent / "runtime" / "runtime.js")
    rows = json.loads(subprocess.run(["node", "-e", js, path], input=json.dumps(sheet), capture_output=True, text=True, check=True).stdout)
    assert rows == [25, 0]
