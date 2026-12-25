// Block pictures: one per block type, drawn on a 24 × 24 grid. The same picture is used in the library, on the canvas,
// in the palette and in the Flow view.
import React from "react";

const sensor = "M10 14V5a2 2 0 0 1 4 0v9a4 4 0 1 1-4 0z", output = "M4 5v14M20 5v14M4 8l16-2M4 13l16-2M4 18l16-2";
const pump = "M12 5a7 7 0 1 1-7 7M12 5h8v4h-3M12 12l4-3M12 12l-1 5M12 12l-4-2", fan = "M12 12c-1-4 0-7 3-8 2 3 1 6-3 8zM12 12c4-1 7 0 8 3-3 2-6 1-8-3zM12 12c1 4 0 7-3 8-2-3-1-6 3-8zM12 12c-4 1-7 0-8-3 3-2 6-1 8 3z";
const clock = "M12 4a8 8 0 1 0 .01 0M12 8v4l3 2", bell = "M6 17v-6a6 6 0 0 1 12 0v6l1 1H5zM10 21h4";
const P = {
  entity_input: sensor, t3_read: sensor, sensor,
  modbus_read: "M4 8h16v8H4zM8 8V5M12 8V5M16 8V5M12 16v4", modbus_write: "M4 8h16v8H4zM8 19v-3M12 19v-3M16 19v-3M12 8V4",
  t3_write: output, output, constant: "M9 4L7 20M17 4l-2 16M4 9h16M3 15h16",
  t3_panel_in: "M4 4h9v16H4zM7 8h3M7 12h3M7 16h3M13 12h8M18 9l3 3-3 3", t3_panel_out: "M11 4h9v16h-9zM14 8h3M14 12h3M14 16h3M3 12h8M8 9l3 3-3 3",
  cb_local_read: "M7 4h10v16l-5-4-5 4z", cb_local_write: "M7 4h10v16l-5-4-5 4zM12 7v5M9.5 9.5h5", cb_unmapped: "M9 8L4 12l5 4M15 8l5 4-5 4",
  pin: "M4 12h13M12 7l5 5-5 5M20 5v14", memory: "M5 12a7 7 0 1 1 2 5M5 20v-4h4",
  compare: "M17 5L7 12l10 7", above: "M7 5l10 7-10 7", below: "M17 5L7 12l10 7", equal: "M5 9h14M5 15h14", differ: "M5 9h14M5 15h14M16 5L8 19",
  and: "M6 5h6a7 7 0 0 1 0 14H6zM3 9h3M3 15h3M19 12h2", or: "M5 5c4 5 4 9 0 14 8 0 12-3 15-7-3-4-7-7-15-7z", xor: "M7 5c4 5 4 9 0 14 8 0 11-3 14-7-3-4-6-7-14-7zM3 5c4 5 4 9 0 14",
  not: "M5 5l11 7-11 7zM18 12a2 2 0 1 0 .01 0", latch: "M6 11h12v9H6zM8 11V8a4 4 0 0 1 8 0v3", toggle: "M8 7h8a5 5 0 0 1 0 10H8A5 5 0 0 1 8 7zM16 9.5a2.5 2.5 0 1 0 .01 0", previous_scan: "M5 12a7 7 0 1 1 2 5M5 20v-4h4",
  edge: "M3 18h7V6h11M7 11l3-3 3 3", add: "M12 5v14M5 12h14", subtract: "M5 12h14", multiply: "M6 6l12 12M18 6L6 18", divide: "M5 12h14M12 6v.01M12 18v.01",
  minimum: "M4 5l8 11 8-11M4 20h16", maximum: "M4 19l8-11 8 11M4 4h16", absolute: "M5 4v16M19 4v16M9 9l6 6M15 9l-6 6", counter: "M4 19V9M9 19V5M14 19v-7M19 19V8", average: "M3 12h18M4 17c3-12 6-12 8-5s5 7 8-5", rate: "M4 4v16h16M7 16L18 7M13 7h5v5",
  limit: "M4 5h16M4 19h16M5 16c4 0 3-8 7-8s3 8 7 8", scale: "M4 4v16h16M7 16L18 6", hysteresis: "M3 18h9V6h9M8 18V6h8", select: "M3 7h5l8 5h5M3 17h5M9 17a1 1 0 1 0 .01 0", pi: "M4 4v16h16M6 18c3-14 5-9 7-8s4 0 7 0", ramp: "M3 18h4L17 6h4", trim_respond: "M8 4v16M4 8l4-4 4 4M16 20V4M12 16l4 4 4-4",
  on_delay: clock, off_delay: "M12 4a8 8 0 1 0 .01 0M12 8v4l-3 2", data_freshness: "M5 12a7 7 0 0 1 14 0M8 13a4 4 0 0 1 8 0M12 16v.01M12 20v.01", heartbeat: "M2 12h5l2-6 4 12 2-6h7", activity_monitor: "M4 5h16v11H4zM7 11h2l2-3 2 5 1-2h3M9 20h6",
  range_check: "M4 6h16M4 18h16M12 9v6M12 9l-2 2M12 9l2 2", alarm: bell, status_display: "M4 5h16v11H4zM9 20h6M12 16v4",
  heating_valve: "M4 8l8 5 8-5v9l-8-4-8 4zM12 13V6M9 5h6", cooling_valve: "M4 8l8 5 8-5v9l-8-4-8 4zM12 13V6M9 5h6", economizer: "M4 6h16M4 18h16M6 15l4-6M11 15l4-6M16 15l4-6", oa_reset: "M4 4v16h16M7 7l10 9", hx_steam: "M5 4h14v16H5zM8 8l8 4-8 4M3 8h2M19 16h2",
  lead_lag_pumps: pump, pump_dp_control: pump, fan_proof: fan, freeze_protection: "M12 3v18M4 7.5l16 9M20 7.5l-16 9M9 4l3 3 3-3M9 20l3-3 3 3", vav_reheat: "M3 7h12v10H3zM15 10l6-2v8l-6-2M7 14c1-2 0-3 1-5M11 14c1-2 0-3 1-5", duct_static_reset: "M3 7h18M3 17h18M7 12h9M13 9l3 3-3 3", sat_reset: sensor, hydronic_dp_reset: "M12 5a8 8 0 0 1 8 8H4a8 8 0 0 1 8-8zM12 13l3-4", filter_dp_alarm: "M7 4h10v16H7zM7 9l10-5M7 14l10-5M7 19l10-5",
  site: "M4 20V8l8-4 8 4v12M4 20h16M9 20v-5h6v5M9 11h.01M15 11h.01", equipment: "M4 7h16v10H4zM8 7V4M16 7V4M8 17v3M16 17v3M9 12h6", shared: "M8 8h12v12H8zM4 16V4h12",
  folder: "M3 6h6l2 3h10v10H3z", sheet: "M4 5h16v14H4zM4 10h16M10 10v9", template: "M4 4h7v7H4zM13 4h7v4h-7zM13 11h7v9h-7zM4 14h7v6H4z",
};
export function BlockIcon({ type }) {
  return <svg className="bi" viewBox="0 0 24 24" aria-hidden="true"><path d={P[type] || "M5 5h14v14H5z"} /></svg>;
}
export const hasIcon = (type) => !!P[type];
