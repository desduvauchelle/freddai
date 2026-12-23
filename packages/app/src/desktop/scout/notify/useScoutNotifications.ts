import { useEffect, useRef, useState } from "react";
import type { ConnectorsApi, ConnectedService } from "../sources/connectors-client";
import type { ProposalView } from "../proposals/proposals-model";
import type { SyncUi } from "../inflow/sync";
import type { Source } from "../types";
import {
  DEFAULT_NOTIFICATION_SETTINGS, NOTIFICATION_SETTINGS_EVENT, emitLocalNotification, loadNotificationSettings,
  type NotificationSettings,
} from "../../notifications/notifications";
import {
  deriveScoutNotifications, nextSnapshot, proposalFacts, type ScoutNotification, type ScoutNotifyTarget, type ScoutSnapshot, type SyncOutcome,
} from "./derive-scout-notifications";

/** How long to wait for the notification engine before showing the in-app fallback toast. */
const ENGINE_REPLY_MS = 4000;
const SERVICE_POLL_MS = 5 * 60_000;

/** ScoutApp can be mounted twice (main view and inside Settings). Only the first emitting instance owns emission. */
let owner: symbol | null = null;

export interface UseScoutNotificationsOptions {
  /** False for the Settings instance, sample data and the browser: nothing is emitted and nothing is baselined. */
  enabled: boolean;
  /** Scout files, proposals and automation state have all been read at least once. */
  dataReady: boolean;
  proposals: ProposalView[];
  history: ProposalView[];
  proposalsLoaded: boolean;
  historyError?: string;
  sources: Source[];
  buckets: { id: string; name: string }[];
  sync?: SyncUi;
  syncFailedAt?: number;
  connectorsApi?: ConnectorsApi;
  /** Where the toast's Open button goes. Native notifications cannot be clicked through. */
  onOpen: (target: ScoutNotifyTarget) => void;
  /** Visible fallback when the notification engine does not answer. */
  fallbackToast: (t: { title: string; body: string; error?: boolean }) => void;
}

const OPEN_LABEL: Record<"to_check" | "activity" | "sources" | "item", string> = { to_check: "Review", activity: "Open Activity", sources: "Open Sources", item: "Open" };

export function useScoutNotifications(o: UseScoutNotificationsOptions): void {
  const [settings, setSettings] = useState<NotificationSettings | undefined>();
  const [polled, setPolled] = useState<ConnectedService[] | undefined>();
  const prevRef = useRef<ScoutSnapshot | null>(null);
  const outcomeRef = useRef<SyncOutcome | undefined>(undefined);
  const me = useRef(Symbol("scout-notify"));
  const latest = useRef(o); latest.current = o;
  // History arrives after the pending list; treat the first history set after the list loaded as part of the baseline.
  const historyAtLoad = useRef<ProposalView[] | undefined>(undefined);
  if (o.proposalsLoaded && !historyAtLoad.current) historyAtLoad.current = o.history;
  if (!o.proposalsLoaded) historyAtLoad.current = undefined;
  const historyReady = o.proposalsLoaded && (o.history !== historyAtLoad.current || !!o.historyError);

  useEffect(() => {
    if (!o.enabled) return;
    if (owner === null) owner = me.current;
    return () => { if (owner === me.current) owner = null; };
  }, [o.enabled]);

  useEffect(() => {
    if (!o.enabled) return;
    let cancelled = false;
    loadNotificationSettings().then(s => { if (!cancelled) setSettings(s); }, e => {
      console.error("[scout-notify] settings_load_failed", String(e));
      if (!cancelled) setSettings(DEFAULT_NOTIFICATION_SETTINGS);
      latest.current.fallbackToast({ title: "Notification settings could not be read", body: `Using defaults. ${String(e)}`, error: true });
    });
    const onSettings = (e: Event) => setSettings((e as CustomEvent<NotificationSettings>).detail);
    window.addEventListener(NOTIFICATION_SETTINGS_EVENT, onSettings);
    return () => { cancelled = true; window.removeEventListener(NOTIFICATION_SETTINGS_EVENT, onSettings); };
  }, [o.enabled]);

  // Connected-service status (expired / failed) lives in the connectors host; read it when ready, after each sync and every few minutes.
  const syncStamp = o.sync?.phase === "done" ? o.sync.result.syncedAt : o.syncFailedAt;
  useEffect(() => {
    const api = o.connectorsApi;
    if (!o.enabled || !o.dataReady || !api) return;
    let cancelled = false;
    const read = () => api.status().then(s => { if (!Array.isArray(s?.services)) throw new Error("connectors status has no services list"); if (!cancelled) setPolled(s.services); }).catch(e => console.error("[scout-notify] connectors_status_failed", String(e)));
    void read();
    const t = setInterval(read, SERVICE_POLL_MS);
    return () => { cancelled = true; clearInterval(t); };
  }, [o.enabled, o.dataReady, o.connectorsApi, syncStamp]);

  const ready = o.enabled && o.dataReady && historyReady;
  useEffect(() => {
    if (!o.enabled || !settings) return;
    if (o.sync?.phase === "done") outcomeRef.current = { kind: "done", syncedAt: o.sync.result.syncedAt, executed: o.sync.result.executed,
      failedSources: o.sync.result.sources.filter(s => s.error).map(s => ({ id: s.sourceId, label: o.sources.find(x => x.id === s.sourceId)?.label ?? s.sourceId, error: s.error! })), hostErrors: o.sync.result.errors ?? [] };
    else if (o.sync?.phase === "failed") outcomeRef.current = outcomeRef.current?.kind === "failed" && outcomeRef.current.at === (o.syncFailedAt ?? outcomeRef.current.at) ? outcomeRef.current : { kind: "failed", at: o.syncFailedAt ?? Date.now(), message: o.sync.message };
    const polledById = new Map((polled ?? []).map(s => [s.id, s]));
    const services = new Map<string, { id: string; label: string; bad: boolean }>();
    for (const s of o.sources) if (s.serviceId) services.set(s.serviceId, { id: s.serviceId, label: s.label, bad: s.syncState === "error" });
    for (const [id, svc] of polledById) {
      const bad = svc.status === "failed" || svc.status === "expired";
      const label = services.get(id)?.label ?? (svc.account ? `${svc.label} · ${svc.account}` : svc.label);
      services.set(id, { id, label, bad: bad || (services.get(id)?.bad ?? false) });
    }
    const next = nextSnapshot(prevRef.current, {
      ready, ...proposalFacts([...o.proposals, ...(historyReady ? o.history : [])]), sync: outcomeRef.current, services: [...services.values()],
      bucketNames: Object.fromEntries(o.buckets.map(b => [b.id, b.name])),
    });
    const prev = prevRef.current;
    prevRef.current = next;
    if (owner !== me.current) return;
    for (const n of deriveScoutNotifications(prev, next, settings)) emit(n, latest.current);
  }, [o.enabled, settings, ready, historyReady, o.proposals, o.history, o.sources, o.buckets, o.sync, o.syncFailedAt, polled]);
}

/** With `strict`, a synchronous emit failure is rethrown (after cleanup) instead of falling back to a toast, so the caller can retry. */
export function emit(n: ScoutNotification, o: Pick<UseScoutNotificationsOptions, "onOpen" | "fallbackToast">, strict = false): void {
  let answered = false;
  const timer = setTimeout(() => {
    if (answered) return;
    console.error("[scout-notify] no_engine_reply", JSON.stringify({ kind: n.kind, key: n.key }));
    o.fallbackToast({ title: n.title, body: n.body, error: n.kind !== "scoutAutoHandled" && n.kind !== "scoutApprovalWaiting" });
  }, ENGINE_REPLY_MS);
  try {
    emitLocalNotification({
      kind: n.kind, title: n.title, body: n.body,
      action: { label: OPEN_LABEL[typeof n.target === "string" ? n.target : n.target.kind], onClick: () => o.onOpen(n.target) },
      onResult: r => {
        answered = true; clearTimeout(timer);
        if (r.error) console.error("[scout-notify] native_failed_shown_as_toast", JSON.stringify({ kind: n.kind, key: n.key, error: r.error }));
      },
    });
  } catch (e) {
    answered = true; clearTimeout(timer);
    if (strict) throw e;
    console.error("[scout-notify] emit_failed", JSON.stringify({ kind: n.kind, key: n.key, error: String(e) }));
    o.fallbackToast({ title: n.title, body: n.body });
  }
}
