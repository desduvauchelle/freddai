import { useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import type { Session } from "@freddai/shared/agent/types";
import {
  DEFAULT_NOTIFICATION_SETTINGS, kindEnabled, NOTIFICATION_SETTINGS_EVENT, NOTIFY_EVENT, loadNotificationSettings, phonePushEnabled, pushPhoneNotification, setLastPushFailure, showNativeNotification,
  type AppNotification, type NotificationSettings, type NotifyDetail, type NotifyResult,
} from "./notifications";
import { deriveCompanionNotifications, deriveThreadEvents, type CompanionStatus } from "./deriveNotifications";

const MAX_TOASTS = 5;
const COMPANION_POLL_MS = 3000;

const CONFIG_ERRORS = ["Unknown route", "Push not configured"];
const OFF_HINT = 'turn off "Also notify my iPhone" in Settings → Notifications.';
function pushFailureBody(error: string, device?: string): string {
  if (error === "Unknown route") return `The relay has no push endpoint yet (old deployment). Deploy the current relay from services/relay, or ${OFF_HINT}`;
  if (error === "Push not configured") return `The relay has no APNs credentials (FREDDAI_APNS_* variables on Railway). Add them and redeploy, or ${OFF_HINT}`;
  return device ? `${device}: ${error}` : error;
}

/** Kinds whose text is already spoken on a live call, so they are dropped (never queued) for threads in `inCallThreads`. Approvals stay: the call does not surface them. */
const SPOKEN_IN_CALL: ReadonlySet<string> = new Set(["threadDone", "threadFailed"]);

/** `activeThreadId`: the thread currently open in this window; its own events are not toasted while the window is focused (the user is already looking at it). `inCallThreads`: threads with a live voice call; their done/failed notifications (banner, toast, phone push) are dropped. */
export function useNotificationEngine({ sessions, enabled, activeThreadId, inCallThreads }: { sessions: Session[]; enabled: boolean; activeThreadId?: string | null; inCallThreads?: ReadonlySet<string> }): { toasts: AppNotification[]; dismiss: (id: string) => void; settings: NotificationSettings } {
  const [toasts, setToasts] = useState<AppNotification[]>([]);
  const [settings, setSettings] = useState<NotificationSettings>(DEFAULT_NOTIFICATION_SETTINGS);
  const settingsRef = useRef(settings); settingsRef.current = settings;
  const prevSessions = useRef<Session[] | null>(null);
  const prevCompanion = useRef<CompanionStatus | null>(null);
  const seq = useRef(0);
  const pushFailures = useRef<Set<string>>(new Set());
  const pushDisabled = useRef(false);
  const activeRef = useRef(activeThreadId); activeRef.current = activeThreadId;
  const inCallRef = useRef(inCallThreads); inCallRef.current = inCallThreads;
  const suppressedInCall = (n: AppNotification) => {
    if (!n.threadId || !SPOKEN_IN_CALL.has(n.kind) || !inCallRef.current?.has(n.threadId)) return false;
    console.debug(JSON.stringify({ event: "notification.suppressed_in_call", kind: n.kind, threadId: n.threadId }));
    return true;
  };

  const dismiss = useCallback((id: string) => setToasts(list => list.filter(t => t.id !== id)), []);
  const pushAppToast = useCallback((n: AppNotification) => setToasts(list => [...list.filter(t => t.id !== n.id), n].slice(-MAX_TOASTS)), []);
  const dispatch = useCallback((n: AppNotification, onResult?: (r: NotifyResult) => void) => {
    // Approval requests have their own persistent, actionable toast (ApprovalToasts); never duplicate them as an in-app toast, including after a native failure.
    if (suppressedInCall(n)) { onResult?.({ via: "suppressed" }); return; }
    const pushToast = n.kind === "needsApproval" ? () => {} : pushAppToast;
    if (n.threadId && n.threadId === activeRef.current && document.visibilityState === "visible" && document.hasFocus()) { onResult?.({ via: "suppressed" }); return; } // already on screen
    if (settingsRef.current.presentation === "toast") { pushToast(n); onResult?.({ via: n.kind === "needsApproval" ? "suppressed" : "toast" }); return; }
    showNativeNotification(n.title, n.body).then(
      () => onResult?.({ via: "native" }),
      e => { console.error("notifications: native notification failed", e); pushToast(n); onResult?.({ via: "toast", error: String(e) }); },
    );
  }, [pushAppToast]);

  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    loadNotificationSettings().then(s => { if (!cancelled) setSettings(s); }).catch(e => console.error("notifications: cannot load settings", e));
    const onSettings = (e: Event) => { pushDisabled.current = false; setLastPushFailure(null); setSettings((e as CustomEvent<NotificationSettings>).detail); };
    const onNotify = (e: Event) => {
      const { onResult, ...d } = (e as CustomEvent<NotifyDetail>).detail;
      const at = Date.now();
      dispatch({ ...d, id: `${d.kind}:${d.threadId ?? "local"}:${at}:${seq.current++}`, at }, onResult);
    };
    window.addEventListener(NOTIFICATION_SETTINGS_EVENT, onSettings);
    window.addEventListener(NOTIFY_EVENT, onNotify);
    return () => { cancelled = true; window.removeEventListener(NOTIFICATION_SETTINGS_EVENT, onSettings); window.removeEventListener(NOTIFY_EVENT, onNotify); };
  }, [enabled, dispatch]);

  useEffect(() => {
    if (!enabled) return;
    const prev = prevSessions.current;
    prevSessions.current = sessions;
    // Desktop and phone decide independently: desktop uses the per-kind desktop toggles, phone the phone master + phone per-kind toggles.
    for (const n of deriveThreadEvents(prev, sessions, Date.now())) {
      if (suppressedInCall(n)) continue; // covers banner, toast and phone push; dropped, not queued
      if (kindEnabled(settingsRef.current, n.kind)) dispatch(n);
      if ((n.kind === "threadDone" || n.kind === "threadFailed" || n.kind === "needsApproval") && n.threadId && phonePushEnabled(settingsRef.current, n.kind)) {
        if (pushDisabled.current) continue;
        const reportFailure = (detail: unknown, error: string, device?: string) => {
          console.error("[phone-push]", detail);
          const disabled = CONFIG_ERRORS.includes(error);
          if (disabled) { pushDisabled.current = true; console.warn(`[phone-push] disabled for this session: ${error}`); }
          setLastPushFailure({ error, at: Date.now(), disabled });
          const body = pushFailureBody(error, device);
          if (pushFailures.current.has(body)) return;
          pushFailures.current.add(body);
          const at = Date.now();
          dispatch({ id: `test:phone-push:${at}:${seq.current++}`, kind: "test", title: "Phone notification failed", body, threadId: null, at });
        };
        // Stable per event (not per window), so several windows posting the same event dedupe in CloudKit.
        const updated = sessions.find(s => s.id === n.threadId)?.updated;
        pushPhoneNotification(n.kind, n.threadId, updated == null ? undefined : `${n.kind}:${n.threadId}:${updated}`).then(
          report => { if (report?.failures?.length) reportFailure(report, report.failures[0].error, report.failures[0].device); },
          e => reportFailure(e, String(e instanceof Error ? e.message : e)),
        );
      }
    }
  }, [enabled, sessions, dispatch]);

  useEffect(() => {
    if (!enabled) return;
    let active = true;
    let lastError = "";
    const poll = () => {
      invoke<CompanionStatus>("companion_devices").then(next => {
        if (!active) return;
        const prev = prevCompanion.current;
        prevCompanion.current = next;
        for (const n of deriveCompanionNotifications(prev, next, settingsRef.current, Date.now())) dispatch(n);
      }).catch(e => {
        const msg = String(e);
        if (active && msg !== lastError) { lastError = msg; console.error("notifications: companion poll failed", e); }
      });
    };
    poll();
    const timer = setInterval(poll, COMPANION_POLL_MS);
    return () => { active = false; clearInterval(timer); };
  }, [enabled, dispatch]);

  return { toasts, dismiss, settings };
}
