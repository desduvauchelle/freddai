import type { Session } from "@freddai/shared/agent/types";
import { notificationBody, notificationTitle } from "./notificationText";
import { kindEnabled, type AppNotification, type NotificationKind, type NotificationSettings } from "./notifications";

export type CompanionStatus = { pending?: { id: string; name: string } | null; devices: { id: string; name: string }[] };

const ACTIVE = ["running", "starting", "waiting"];
const clip = (text: string, max: number) => { const t = text.trim().replace(/\s+/g, " "); return t.length > max ? `${t.slice(0, max - 1)}…` : t; };

function lastAssistantText(s: Session): string {
  for (let i = (s.messages?.length ?? 0) - 1; i >= 0; i--) {
    const m = s.messages[i];
    if (m.role === "assistant" && m.text?.trim()) return notificationBody(m.text);
  }
  // Threads that are not open arrive without messages; the host digest carries the last assistant text.
  return s.summary?.last_assistant_text?.trim() ? notificationBody(s.summary.last_assistant_text) : "";
}

/** Every thread event, regardless of settings. Desktop and phone each filter it with their own toggles. */
export function deriveThreadEvents(prev: Session[] | null, next: Session[], now: number): AppNotification[] {
  if (!prev) return [];
  const before = new Map(prev.map(s => [s.id, s]));
  const out: AppNotification[] = [];
  const push = (kind: NotificationKind, s: Session, body: string) => {
    out.push({ id: `${kind}:${s.id}:${now}`, kind, title: notificationTitle(s.title ?? ""), body, threadId: s.id, at: now });
  };
  for (const s of next) {
    const old = before.get(s.id);
    // The scheduler delivers these turns from its outbox, honoring each routine's notification setting.
    if (!old || s.private || s.archived || s.deleted_at || s.options?.routine_turn) continue;
    if (s.status === "waiting" && s.pending && (old.status !== "waiting" || !old.pending)) {
      const tool = s.pending.request?.tool_name;
      push("needsApproval", s, tool ? `Needs your approval: ${tool}` : "Waiting for your input");
    } else if (s.status === "done" && ACTIVE.includes(old.status)) {
      push("threadDone", s, lastAssistantText(s) || "Finished");
    } else if (s.status === "failed" && old.status !== "failed") {
      push("threadFailed", s, s.error?.trim() ? clip(s.error, 160) : "Failed");
    }
  }
  return out;
}

/** Desktop notifications only: filtered by the desktop per-kind toggles. */
export function deriveThreadNotifications(prev: Session[] | null, next: Session[], settings: NotificationSettings, now: number): AppNotification[] {
  return deriveThreadEvents(prev, next, now).filter(n => kindEnabled(settings, n.kind));
}

export function deriveCompanionNotifications(prev: CompanionStatus | null, next: CompanionStatus, settings: NotificationSettings, now: number): AppNotification[] {
  if (!prev) return [];
  const out: AppNotification[] = [];
  if (next.pending && prev.pending?.id !== next.pending.id && kindEnabled(settings, "pairingRequest")) {
    out.push({ id: `pairingRequest:${next.pending.id}:${now}`, kind: "pairingRequest", title: "Phone wants to pair", body: `"${next.pending.name}" is waiting for your approval`, at: now });
  }
  if (kindEnabled(settings, "deviceChanges")) {
    const was = new Map((prev.devices ?? []).map(d => [d.id, d])), is = new Map((next.devices ?? []).map(d => [d.id, d]));
    for (const d of next.devices ?? []) if (!was.has(d.id)) out.push({ id: `deviceChanges:${d.id}:${now}`, kind: "deviceChanges", title: "Companion devices", body: `${d.name} paired`, at: now });
    for (const d of prev.devices ?? []) if (!is.has(d.id)) out.push({ id: `deviceChanges:${d.id}:${now}`, kind: "deviceChanges", title: "Companion devices", body: `${d.name} removed`, at: now });
  }
  return out;
}
