import type { HandoffReason, HandoffSummary } from "@freddai/shared/agent/types";

export type HandoffOutcome = "done" | "cancelled";
/** How a resolution reaches the host: desktop Tauri `vault_handoff_resolve`, companions the composer op of the same name. */
export type ResolveHandoff = (input: { id: string; outcome: HandoffOutcome; note?: string }) => Promise<void>;

/** The waiting handoff for a thread (oldest first when several), or null. */
export function selectThreadHandoff(handoffs: readonly HandoffSummary[] | null | undefined, threadId: string | null | undefined): HandoffSummary | null {
  if (!handoffs || !threadId) return null;
  let found: HandoffSummary | null = null;
  for (const h of handoffs) if (h.thread === threadId && h.state === "waiting" && (!found || h.created_at < found.created_at)) found = h;
  return found;
}
/** Thread ids that have a waiting handoff (for list-row indicators). */
export function threadsWithHandoff(handoffs: readonly HandoffSummary[] | null | undefined): Set<string> {
  const ids = new Set<string>();
  for (const h of handoffs ?? []) if (h.thread && h.state === "waiting") ids.add(h.thread);
  return ids;
}
export function handoffTitle(reason: HandoffReason): string {
  switch (reason) {
    case "captcha": return "Freddai needs you to solve a CAPTCHA";
    case "two_factor": return "Freddai needs you to enter your two-factor code";
    case "login": return "Freddai needs you to sign in";
    default: return "Freddai needs you to take over";
  }
}
export function handoffHost(url: string | null | undefined): string {
  if (!url) return "";
  try { return new URL(url).host || url; } catch { return url; }
}
export function handoffAge(createdAt: number, now: number): string {
  const minutes = Math.max(0, Math.floor((now - createdAt) / 60_000));
  if (minutes < 1) return "waiting less than a minute";
  if (minutes < 60) return `waiting ${minutes} min`;
  const hours = Math.floor(minutes / 60);
  return hours < 24 ? `waiting ${hours} h` : `waiting ${Math.floor(hours / 24)} d`;
}
/** Companion builds without `handoffResolve` must fail loudly rather than fall through to desktop IPC. */
export const unsupportedHandoffResolve: ResolveHandoff = async () => { throw new Error("This build cannot answer agent handoffs. Update the app, or answer on your Mac."); };
