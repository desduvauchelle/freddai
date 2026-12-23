const clip = (s: string, n = 120) => (s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s);
const label = (k: string) => k.replace(/[_-]+/g, " ").replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase();
const brief = (v: unknown): string | null => {
  if (typeof v === "string") return v.trim() ? clip(v, 60) : null;
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  if (Array.isArray(v)) return `${v.length} item${v.length === 1 ? "" : "s"}`;
  return null;
};
const IDS = /^(id|thread|session|request_id|task|todo|todo_id)$/;
/** Keys that are plumbing, never worth showing to the user. */
const HIDDEN = /^(link|project|watching|ok)$/;
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
/** An id or a link is not something to read out: skip any value that holds one. */
const internal = (v: unknown) => typeof v === "string" && (UUID.test(v) || v.includes("://"));

/** The host's send-message result (`delivered`: started | queued | interrupted, see commander.rs `send_message`). */
function sendResult(obj: Record<string, unknown>): string {
  const title = typeof obj.title === "string" && obj.title.trim() && !internal(obj.title) ? `"${clip(obj.title.trim().replace(/\.{3}$|…$/, ""), 60)}"` : "the thread";
  const note = typeof obj.note === "string" ? obj.note : "";
  switch (obj.delivered) {
    case "started": return `Message delivered to ${title}. The thread was idle, so it was started.`;
    case "queued": return /paused/i.test(note) ? `Message queued for ${title}. Its queue is paused, so it waits until you resume it.` : `Message queued for ${title}. It will be read when the current work finishes.`;
    case "interrupted": return `Message delivered to ${title} now, into its current work.`;
    default: return `Message sent to ${title}.`;
  }
}

/** Human line for a proposal's result. Never returns raw JSON: structured results become a short sentence. */
export function formatProposalResult(result: string | null | undefined): string {
  const text = (result ?? "").trim();
  if (!text) return "Approved.";
  if (!/^[{[]/.test(text)) return text;
  let value: unknown;
  try { value = JSON.parse(text); } catch { return "Done."; }
  if (!value || typeof value !== "object") return "Done.";
  if (Array.isArray(value)) return value.length ? `Done (${value.length} item${value.length === 1 ? "" : "s"}).` : "Done.";
  const obj = value as Record<string, unknown>;
  if ("delivered" in obj) return sendResult(obj);
  if (typeof obj.thread === "string" && Object.keys(obj).every(k => IDS.test(k))) return "Started";
  if (typeof obj.message === "string" && obj.message.trim()) return clip(obj.message.trim());
  const parts = Object.entries(obj).filter(([k, v]) => !IDS.test(k) && !HIDDEN.test(k) && !internal(v)).map(([k, v]) => { const b = brief(v); return b ? `${label(k)}: ${b}` : null; }).filter(Boolean);
  if (parts.length) return clip(parts.slice(0, 3).join(" · "));
  return typeof obj.thread === "string" ? "Started" : "Done.";
}
