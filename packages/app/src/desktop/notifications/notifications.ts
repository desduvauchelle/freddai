// Desktop notifications: shared contract between the Rust settings store (`apps/native/src-tauri/src/notifications.rs`),
// the in-app toast engine (`useNotificationEngine` / `ToastHost`) and the Settings page (`NotificationSettings`).
// Field names match the Rust `NotificationSettings` struct (serde camelCase).
import { invoke } from "@tauri-apps/api/core";

/** Events that can raise a notification. Each is a user-toggleable setting. */
export type NotificationKind = "pairingRequest" | "deviceChanges" | "needsApproval" | "threadDone" | "threadFailed"
  | "scoutApprovalWaiting" | "scoutActionFailed" | "scoutInflowFailed" | "scoutSourceDisconnected" | "scoutAutoHandled" | "scoutBucketNotify";
/** Kinds a toast can be styled as: the toggleable kinds plus the test notification. */
export type ToastKind = NotificationKind | "test";
/** How long an in-app toast stays on screen. `sticky` stays until dismissed. */
export type NotificationDuration = "short" | "normal" | "long" | "sticky";

export type NotificationPresentation = "native" | "toast";

export type NotificationSettings = {
  /** A phone entered the pairing code and waits for approval. */
  pairingRequest: boolean;
  /** A phone was paired or removed. */
  deviceChanges: boolean;
  /** A thread stopped and needs the user's approval or input. */
  needsApproval: boolean;
  /** A thread finished its turn. */
  threadDone: boolean;
  /** A thread failed. */
  threadFailed: boolean;
  /** Scout pane: proposed actions wait for approval. */
  scoutApprovalWaiting: boolean;
  /** Scout pane: a bucket step ended failed. */
  scoutActionFailed: boolean;
  /** Scout pane: an inflow sync failed. */
  scoutInflowFailed: boolean;
  /** Scout pane: a connected email account needs reconnecting. */
  scoutSourceDisconnected: boolean;
  /** Scout pane: automatic buckets handled mail (off by default). */
  scoutAutoHandled: boolean;
  /** Scout pane: a bucket's "Notify me" step told you about an email it matched. */
  scoutBucketNotify: boolean;
  duration: NotificationDuration;
  /** `native`: macOS Notification Center (never covers the composer). `toast`: in-app toasts. */
  presentation: NotificationPresentation;
  /** Also push thread done/failed/needs-approval to paired phones via the relay. */
  phonePush: boolean;
  /** Phone push per kind, independent of the desktop toggles above. */
  phoneNeedsApproval: boolean;
  phoneThreadDone: boolean;
  phoneThreadFailed: boolean;
};

/** The kinds that can be pushed to a phone, with the settings key holding the phone toggle. */
export type PhonePushKind = "needsApproval" | "threadDone" | "threadFailed";
export const PHONE_PUSH_KEYS = { needsApproval: "phoneNeedsApproval", threadDone: "phoneThreadDone", threadFailed: "phoneThreadFailed" } as const satisfies Record<PhonePushKind, keyof NotificationSettings>;

export const DEFAULT_NOTIFICATION_SETTINGS: NotificationSettings = {
  pairingRequest: true,
  deviceChanges: true,
  needsApproval: true,
  threadDone: true,
  threadFailed: true,
  scoutApprovalWaiting: true,
  scoutActionFailed: true,
  scoutInflowFailed: true,
  scoutSourceDisconnected: true,
  scoutAutoHandled: false,
  scoutBucketNotify: true,
  duration: "normal",
  presentation: "native",
  phonePush: true,
  phoneNeedsApproval: true,
  phoneThreadDone: true,
  phoneThreadFailed: true,
};

/** Fills defaults. Migration: a phone per-kind value that was never stored takes the current desktop value for that kind. */
export function resolveNotificationSettings(stored: Partial<Record<keyof NotificationSettings, unknown>> | null | undefined): NotificationSettings {
  const merged = { ...DEFAULT_NOTIFICATION_SETTINGS, ...stored } as NotificationSettings;
  for (const kind of Object.keys(PHONE_PUSH_KEYS) as PhonePushKind[]) {
    const key = PHONE_PUSH_KEYS[kind];
    const value = stored?.[key];
    (merged as Record<string, unknown>)[key] = typeof value === "boolean" ? value : merged[kind];
  }
  return merged;
}

export function phonePushEnabled(settings: NotificationSettings, kind: PhonePushKind): boolean {
  return settings.phonePush && settings[PHONE_PUSH_KEYS[kind]];
}

export const PHONE_PUSH_KINDS = ["needsApproval", "threadDone", "threadFailed"] as const satisfies readonly PhonePushKind[];

export const PRESENTATION_OPTIONS: { value: NotificationPresentation; label: string; description: string }[] = [
  { value: "native", label: "macOS notifications", description: "Appear in Notification Center and never cover the composer." },
  { value: "toast", label: "In-app toasts", description: "Slide in at the bottom right of the Freddai window." },
];

export const NOTIFICATION_KINDS: { kind: NotificationKind; label: string; description: string }[] = [
  { kind: "pairingRequest", label: "Phone wants to pair", description: "A phone entered your pairing code and is waiting for approval." },
  { kind: "deviceChanges", label: "Phone paired or removed", description: "A companion device was added to or removed from this Mac." },
  { kind: "needsApproval", label: "Thread needs your approval", description: "An agent paused and is waiting for you to approve or answer." },
  { kind: "threadDone", label: "Thread finished", description: "An agent completed its turn." },
  { kind: "threadFailed", label: "Thread failed", description: "An agent stopped with an error." },
  { kind: "scoutApprovalWaiting", label: "Emails waiting for your approval", description: "A Baby monitor bucket proposed actions and is waiting for your OK." },
  { kind: "scoutActionFailed", label: "An action failed", description: "A bucket step could not be carried out." },
  { kind: "scoutInflowFailed", label: "Checking mail failed", description: "Scout could not fetch mail from an account." },
  { kind: "scoutSourceDisconnected", label: "An email account needs reconnecting", description: "A connected account expired or its sign-in failed." },
  { kind: "scoutAutoHandled", label: "Automatic buckets handled mail", description: "Scout tells you how many emails Automatic buckets handled after a run." },
  { kind: "scoutBucketNotify", label: "A bucket's Notify me step", description: "A bucket told you about an email it matched." },
];

/** The Scout inbox's own kinds: shown in their own section of the notification settings. */
export const SCOUT_NOTIFICATION_KINDS = ["scoutApprovalWaiting", "scoutActionFailed", "scoutInflowFailed", "scoutSourceDisconnected", "scoutAutoHandled", "scoutBucketNotify"] as const satisfies readonly NotificationKind[];

/** Toast lifetime per duration setting; `null` means until dismissed. */
export const DURATION_MS: Record<NotificationDuration, number | null> = { short: 4000, normal: 8000, long: 15000, sticky: null };
export const DURATION_OPTIONS: { value: NotificationDuration; label: string }[] = [
  { value: "short", label: "4 seconds" },
  { value: "normal", label: "8 seconds" },
  { value: "long", label: "15 seconds" },
  { value: "sticky", label: "Until dismissed" },
];

/** One notification to present (as a toast or a system notification). */
export type AppNotification = {
  id: string;
  kind: NotificationKind | "test";
  title: string;
  body: string;
  /** Thread to open when the notification is clicked. */
  threadId?: string | null;
  /** Optional button on an in-app toast (e.g. Undo). Not used for native notifications. */
  action?: { label: string; onClick: () => void };
  at: number;
};

export function kindEnabled(settings: NotificationSettings, kind: AppNotification["kind"]): boolean {
  return kind === "test" ? true : settings[kind];
}

/** Window event: ask the engine (main window) to present a notification through the normal routing (toast or native). */
export const NOTIFY_EVENT = "freddai:notify";
/** How the engine presented a notification: "toast" with `error` set means the native notification failed and the toast is the fallback. */
export type NotifyResult = { via: "toast" | "native" | "suppressed"; error?: string };
export type NotifyDetail = Omit<AppNotification, "id" | "at"> & { onResult?: (r: NotifyResult) => void };
export function emitLocalNotification(n: NotifyDetail): void {
  window.dispatchEvent(new CustomEvent(NOTIFY_EVENT, { detail: n }));
}
/** Emits the test notification and resolves with how it was presented; rejects if no engine replies in time. */
export function sendTestNotification(timeoutMs = 4000): Promise<NotifyResult> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("No notification engine is running in this window")), timeoutMs);
    emitLocalNotification({ kind: "test", title: "Freddai", body: "This is how a notification looks.", onResult: r => { clearTimeout(timer); resolve(r); } });
  });
}
/** Window event fired after settings are saved so the engine in the same window picks them up. */
export const NOTIFICATION_SETTINGS_EVENT = "freddai:notification-settings";

export async function loadNotificationSettings(): Promise<NotificationSettings> {
  const s = await invoke<Partial<NotificationSettings>>("notifications_settings");
  return resolveNotificationSettings(s);
}
export async function saveNotificationSettings(settings: NotificationSettings): Promise<NotificationSettings> {
  const saved = resolveNotificationSettings(await invoke<Partial<NotificationSettings>>("notifications_set_settings", { settings }));
  window.dispatchEvent(new CustomEvent(NOTIFICATION_SETTINGS_EVENT, { detail: saved }));
  return saved;
}
/** Shows a macOS system notification via the Rust side (no JS capability needed). */
export function showNativeNotification(title: string, body: string): Promise<void> {
  return invoke<void>("notifications_show_native", { title, body });
}

export type PushReport = { sent: number; skipped: number; failures: { device: string; error: string }[] };
/** Asks the Mac side to push a notification of this kind to paired phones. */
export const pushPhoneNotification = (kind: "threadDone" | "threadFailed" | "needsApproval", threadId: string, eventId?: string) =>
  invoke<PushReport>("companion_push_notify", eventId ? { kind, threadId, eventId } : { kind, threadId });

export type PushFailure = { error: string; at: number; /** Push is paused for this session until settings change. */ disabled: boolean };
let lastPushFailure: PushFailure | null = null;
const pushFailureListeners = new Set<() => void>();
export const getLastPushFailure = (): PushFailure | null => lastPushFailure;
export function setLastPushFailure(f: PushFailure | null): void { lastPushFailure = f; pushFailureListeners.forEach(cb => cb()); }
export function subscribeLastPushFailure(cb: () => void): () => void { pushFailureListeners.add(cb); return () => { pushFailureListeners.delete(cb); }; }
