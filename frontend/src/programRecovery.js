// Recovery of a program whose code the controller lost: words, signs and filters. The server decides what is possible.
export const STATES = {
  verified: { icon: "✓", text: "Verified", label: "Verified", colour: "green", title: "The controller returned this program at the last read" },
  pending: { icon: "?", text: "Pending", label: "Verification Pending", colour: "yellow", title: "The state of this slot has to be read again" },
  inconsistent: { icon: "≠", text: "Inconsistent", label: "Inconsistent Readback", colour: "orange", title: "The controller reports a size but its code reads empty. This is not an empty slot" },
  code_lost: { icon: "✖", text: "Code lost", label: "Code Lost / Recovery Required", colour: "red", title: "The code was missing in every read of a controlled check" },
  empty: { icon: "○", text: "Empty", label: "Empty Slot", colour: "gray", title: "Size 0 and no code" },
};
const AVAILABLE = { id: "available", icon: "⟲", text: "Recoverable", label: "Recovery Available", colour: "blue", title: "A verified copy of this program is stored" };
const FAILED = { id: "failed", icon: "!", text: "Recovery failed", label: "Recovery Failed", colour: "red", title: "The last recovery failed or could not be verified. Run Check Readback" };
/** Signs of a program row (fields of recovery_status or project_get): its state, then what can be done about it. */
export function marks(r) {
  if (!r || !STATES[r.state]) return [];
  return [{ id: r.state, ...STATES[r.state] }, ...(r.recovery === "failed" ? [FAILED] : []), ...(r.available ? [AVAILABLE] : [])];
}
export const needsRecovery = (r) => !!r && (r.state === "inconsistent" || r.state === "code_lost" || r.recovery === "failed");

export const FILTERS = [
  ["all", "All", () => true], ["healthy", "Healthy", (r) => r.state === "verified" && r.recovery !== "failed"], ["missing", "Missing Code", (r) => r.state === "code_lost"],
  ["inconsistent", "Inconsistent", (r) => r.state === "inconsistent"], ["available", "Recovery Available", (r) => r.available],
  ["none", "No Backup Available", (r) => ["inconsistent", "code_lost"].includes(r.state) && !r.available], ["failed", "Recovery Failed", (r) => r.recovery === "failed"],
];
export const counts = (rows) => Object.fromEntries(FILTERS.map(([id, , f]) => [id, rows.filter(f).length]));
export const filterRows = (rows, id, instance) => rows.filter((FILTERS.find((f) => f[0] === id) || FILTERS[0])[2]).filter((r) => instance == null || r.instance === instance)
  .sort((a, b) => needsRecovery(b) - needsRecovery(a) || (a.state === "empty") - (b.state === "empty") || a.instance - b.instance || a.slot - b.slot);

export const STEPS = ["Diagnose", "Select Source", "Validate", "Preview", "Verification"];
/** How far the wizard may go with what is known: the index of the last step that can be opened. */
export function reach({ row, choice, validation, preview, result }) {
  if (result) return 4;
  if (!row || !row.eligibility.eligible) return 0;
  if (!choice || !choice.usable) return 1;
  if (!validation || !validation.ok) return 2;
  return preview ? 3 : 2;
}
/** Why a stored copy cannot be chosen, or what to know about it. */
export function versionNote(v) {
  if (v.kind === "seed") return "Seed program: a placeholder loaded to prepare the slot. It is not a recovery";
  if (!v.usable) return v.reason;
  if (v.recommended) return v.size_match === false ? "Last good program. Its size is not the one the controller reports: compare before you continue" : "Last good program";
  return v.size_match === false ? "Another version: its size is not the one the controller reports" : "Complete copy";
}
export const running = (r) => (r.running == null ? "Not known" : r.state === "code_lost" || r.state === "inconsistent" ? (r.running ? "Marked ON, but there is no code to run" : "OFF") : r.running ? "Running (ON)" : "Stopped (OFF)");
export const RECOVERY_TEXT = { none: "None", available: "Recovery available", "in progress": "In progress", verified: "Recovered and verified", failed: "Recovery failed or not verified" };
