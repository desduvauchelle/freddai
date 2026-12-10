import { useEffect, useRef } from "react";
import { scoutAutoApi, type NotifyRecord } from "../auto-api";
import { DEFAULT_NOTIFICATION_SETTINGS, NOTIFICATION_SETTINGS_EVENT, loadNotificationSettings, type NotificationSettings } from "../../notifications/notifications";
import { deriveBucketNotifications, type ScoutNotifyTarget } from "./derive-scout-notifications";
import { emit } from "./useScoutNotifications";

export const BUCKET_NOTIFY_POLL_MS = 15_000;

export interface UseBucketNotifyOptions {
  /** False for the Settings instance, sample data and the browser: nothing is polled. */
  enabled: boolean;
  /** Scout data has been read at least once (same rule as the other Scout notifications). */
  dataReady: boolean;
  onOpen: (target: ScoutNotifyTarget) => void;
  fallbackToast: (t: { title: string; body: string; error?: boolean }) => void;
  api?: Pick<typeof scoutAutoApi, "notifyPending" | "notifyAck">;
}

const msg = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** ScoutApp can be mounted twice; only one instance polls so a record is never shown twice. */
let owner: symbol | null = null;
/** Record ids already shown in this session: a failed ack never produces a second notification. */
const emitted = new Set<string>();
let busy = false;

/**
 * One poll: fetch undelivered Notify-me records, show them (one notification per batch), then ack. A disabled kind still acks so the
 * host queue does not grow. A failed emit is not acked (retried next poll); a failed ack is never re-notified (session set).
 */
export async function pollBucketNotify(o: Pick<UseBucketNotifyOptions, "onOpen" | "fallbackToast" | "api">, settings: NotificationSettings): Promise<void> {
  const api = o.api ?? scoutAutoApi;
  let records: NotifyRecord[];
  try {
    const res = await api.notifyPending();
    if (!res || !Array.isArray(res.records)) throw new Error("scout_notify_pending returned no records list");
    records = res.records;
  } catch (e) { console.error("scout-notify.poll_failed", msg(e)); return; }
  if (!records.length) return;
  const ids = [...new Set(records.map(r => r.id))];
  const fresh = [...new Map(records.filter(r => !emitted.has(r.id)).map(r => [r.id, r])).values()];
  if (fresh.length) {
    try {
      for (const n of deriveBucketNotifications(fresh, settings)) emit(n, o, true);
    } catch (e) { console.error("scout-notify.emit_failed", msg(e)); return; }
    for (const r of fresh) emitted.add(r.id);
  }
  try { await api.notifyAck(ids); } catch (e) { console.error("scout-notify.ack_failed", msg(e)); }
}

/** Polls the host's Notify-me queue every 15 seconds (and on mount) while the pane is live. */
export function useBucketNotify(o: UseBucketNotifyOptions): void {
  const latest = useRef(o); latest.current = o;
  const me = useRef(Symbol("bucket-notify"));
  const live = o.enabled && o.dataReady;
  useEffect(() => {
    if (!live) return;
    if (owner === null) owner = me.current;
    if (owner !== me.current) return;
    let cancelled = false;
    let settings: NotificationSettings | undefined;
    const run = async () => {
      if (busy || cancelled) return;
      busy = true;
      try {
        if (!settings) {
          try { settings = await loadNotificationSettings(); } catch (e) {
            console.error("scout-notify.settings_load_failed", msg(e)); settings = DEFAULT_NOTIFICATION_SETTINGS;
          }
        }
        if (!cancelled) await pollBucketNotify(latest.current, settings);
      } finally { busy = false; }
    };
    const onSettings = (e: Event) => { settings = (e as CustomEvent<NotificationSettings>).detail; };
    window.addEventListener(NOTIFICATION_SETTINGS_EVENT, onSettings);
    void run();
    const t = setInterval(() => void run(), BUCKET_NOTIFY_POLL_MS);
    return () => { cancelled = true; clearInterval(t); window.removeEventListener(NOTIFICATION_SETTINGS_EVENT, onSettings); if (owner === me.current) owner = null; };
  }, [live]);
}

/** Test hook: forget the session's emitted ids. */
export function resetBucketNotifySession(): void { emitted.clear(); busy = false; owner = null; }
