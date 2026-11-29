// Virtual controller (t3000_sim): the simulated field around a T3 panel that runs inside Home Assistant.
// Indicators (outputs, variables, programs) are read from the virtual panel; the only controls are the simulated
// sensors on its inputs and the panel's power switch. Programs, points, schedules and PID loops are changed in the
// T3000 Explorer, exactly as on a real controller.
import React, { useEffect, useState } from "react";

const fmt = (p) => (p.digital ? (p.value ? "ON" : "OFF") : Number(p.value).toFixed(2));

function SensorRow({ p, admin, onSet }) {
  const [val, setVal] = useState(String(p.sensor.value));
  useEffect(() => { setVal(String(p.sensor.value)); }, [p.sensor.value]);
  const bad = p.sensor.status !== "ok";
  return (
    <tr data-testid={`sim-in-${p.index}`}>
      <td className="mono">IN{p.index}</td>
      <td>{p.label}{p.description && p.description !== `Input ${p.index}` ? <span className="muted small"> · {p.description}</span> : null}</td>
      <td className={`mono ${bad ? "errtxt" : ""}`}>{fmt(p)} <span className="muted small">{p.units}</span></td>
      <td><span className={`chip ${p.auto_manual === "manual" ? "dq" : "ok"}`}>{p.auto_manual.toUpperCase()}</span></td>
      <td>
        {p.bound_to ? <span className="muted small mono">{p.bound_to}</span>
          : <span>
            <input className="mono" style={{ width: 70 }} value={val} disabled={!admin} onChange={(e) => setVal(e.target.value)}
              onKeyDown={(e) => { if (e.key === "Enter") onSet({ value: Number(val) }); }} data-testid={`sim-in-${p.index}-value`} />
            <button className="btn sm" disabled={!admin || val === "" || Number.isNaN(Number(val))} onClick={() => onSet({ value: Number(val) })}>Set</button>
          </span>}
      </td>
      <td>
        <select value={p.sensor.status} disabled={!admin} onChange={(e) => onSet({ status: e.target.value })} data-testid={`sim-in-${p.index}-status`}>
          <option value="ok">OK</option><option value="open">Open circuit</option><option value="short">Short circuit</option>
        </select>
      </td>
    </tr>
  );
}

function Points({ title, rows }) {
  return (
    <div className="pad">
      <h4>{title}</h4>
      <table className="simtab"><thead><tr><th>Point</th><th>Label</th><th>Value</th><th>Auto/Man</th></tr></thead>
        <tbody>{rows.map((p) => (
          <tr key={p.index}><td className="mono">{title === "Outputs" ? "OUT" : "VAR"}{p.index}</td><td>{p.label}</td>
            <td className="mono">{fmt(p)} <span className="muted small">{p.units}</span></td>
            <td><span className={`chip ${p.auto_manual === "manual" ? "dq" : "ok"}`}>{p.auto_manual.toUpperCase()}</span></td></tr>))}
          {!rows.length && <tr><td colSpan={4} className="muted">None in use.</td></tr>}</tbody></table>
    </div>
  );
}

export function Simulator({ hass, admin }) {
  const ws = (m) => hass.callWS(m);
  const [data, setData] = useState(null);
  const [sel, setSel] = useState(null);
  const [err, setErr] = useState(null);
  const [msg, setMsg] = useState(null);
  const [confirm, setConfirm] = useState("");
  const load = () => ws({ type: "bas_wiresheet/sim_status" }).then((r) => { setData(r.simulators); setErr(null); }).catch((e) => setErr(e.message));
  useEffect(() => { load(); const h = setInterval(load, 2000); return () => clearInterval(h); }, []); // eslint-disable-line
  const sim = data && (data.find((s) => s.instance === sel) || data[0]);
  const control = async (action, extra = {}) => {
    setErr(null); setMsg(null);
    try { await ws({ type: "bas_wiresheet/sim_control", instance: sim.instance, action, ...extra }); setMsg(action === "set_input" ? null : `${action.replace("_", " ")} done`); }
    catch (e) { setErr(e.message); }
    load();
  };
  return (
    <div className="app" data-testid="simulator-view">
      <div className="xp-head"><div className="xp-title">Virtual Controller</div>
        {data && data.length > 1 && <select value={sim ? sim.instance : ""} onChange={(e) => setSel(Number(e.target.value))}>
          {data.map((s) => <option key={s.instance} value={s.instance}>{s.name} ({s.instance})</option>)}</select>}
        <span className="muted small">Simulated panel inside Home Assistant. Programs, points, schedules and PID loops are changed in the T3000 Explorer, as on a real controller; here you set what its sensors read.</span></div>
      {err && <div className="errtxt pad">{err}</div>}
      {msg && <div className="ok-txt pad small">{msg}</div>}
      {sim && <div className="pad xp-scroll">
        <div className="kv"><span>Controller</span><b>{sim.name} · {sim.model} · device {sim.instance}</b></div>
        <div className="kv"><span>Address</span><b className="mono">{sim.address}</b></div>
        <div className="kv"><span>Engine</span><b className={sim.engine ? "ok-txt" : "errtxt"}>{sim.engine ? `T3000 interpreter running · scan ${sim.scan_ms} ms (last ${sim.last_scan_ms} ms) · ${sim.scans} scans` : sim.engine_error}</b></div>
        {sim.last_error && <div className="kv"><span>Last fault</span><b className="errtxt">{sim.last_error}</b></div>}
        <div className="kv"><span>Requests served</span><b className="mono">{sim.requests}</b></div>
        {admin && <div className="pad">
          <button className="btn" onClick={() => control("power_cycle")} data-testid="sim-power-cycle" title="Programs restart from their first scan; programs and values are kept">Power Cycle</button>
          <span style={{ marginLeft: 16 }}>
            <input placeholder="type RESET" value={confirm} onChange={(e) => setConfirm(e.target.value)} style={{ width: 90 }} data-testid="sim-reset-confirm" />
            <button className="btn danger" style={{ marginTop: 0 }} disabled={confirm !== "RESET"} onClick={() => { control("factory_reset", { confirm }); setConfirm(""); }} data-testid="sim-factory-reset">Factory Reset</button>
          </span>
        </div>}
        <div className="pad">
          <h4>Programs</h4>
          <table className="simtab"><thead><tr><th>Slot</th><th>Label</th><th>Status</th><th>Bytes</th></tr></thead>
            <tbody>{sim.programs.map((p) => (
              <tr key={p.slot}><td className="mono">PRG{p.slot}</td><td>{p.label}</td>
                <td>{p.error ? <span className="errtxt">{p.error}</span> : p.running ? <span className="chip ok">RUNNING</span> : p.on ? <span className="chip dq">ON (no code)</span> : <span className="muted">off</span>}</td>
                <td className="mono">{p.bytes || ""}</td></tr>))}</tbody></table>
        </div>
        <div className="pad">
          <h4>Inputs (simulated sensors)</h4>
          <table className="simtab"><thead><tr><th>Point</th><th>Label</th><th>Controller value</th><th>Auto/Man</th><th>Sensor reads</th><th>Sensor</th></tr></thead>
            <tbody>{sim.inputs.map((p) => <SensorRow key={p.index} p={p} admin={admin} onSet={(x) => control("set_input", { input: p.index, ...x })} />)}</tbody></table>
          {!admin && <div className="muted small">Only administrators change the simulated sensors.</div>}
        </div>
        <Points title="Outputs" rows={sim.outputs} />
        <Points title="Variables" rows={sim.variables} />
      </div>}
      {data && !data.length && <div className="muted pad">No virtual controller is configured (t3000: simulators).</div>}
    </div>
  );
}
