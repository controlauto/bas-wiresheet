// Typed confirmations of destructive actions. The server checks them too, under every access setting.
export const typedOk = (typed, need) => String(typed || "").trim().toUpperCase() === String(need).toUpperCase();
// What a program transfer left on the controller, in words (fields of the server's reply).
export function transferText(r, program) {
  if (r.transfer === "restored") return `Failed: ${r.error}. The previous program was put back.`;
  if (r.transfer === "uncertain") return `NOT VERIFIED: ${r.error || r.start_error || "the result could not be read"}. What program ${program} holds is uncertain: read the controller and reconcile the slot. The previous program is kept in the backups.`;
  if (r.start === "failed") return `Program ${program} was loaded and verified, but it did not start: ${r.start_error}. Last verified state: ${r.status === "running" ? "running" : "loaded, stopped"}. The previous program is kept in the backups.`;
  return `Sent and verified. Program ${program} is ${r.status === "running" ? "running" : "loaded (stopped)"}.`;
}
