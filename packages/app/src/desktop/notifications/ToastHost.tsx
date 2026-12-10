import { useEffect, useRef, useState } from "react";
import { Bell, CircleAlert, CircleCheck, CircleX, Smartphone, X } from "lucide-react";
import { DURATION_MS, type AppNotification, type NotificationDuration } from "./notifications";
import "./toasts.css";

const ICONS: Record<AppNotification["kind"], typeof Bell> = {
  pairingRequest: Smartphone, deviceChanges: Smartphone, needsApproval: CircleAlert, threadDone: CircleCheck, threadFailed: CircleX, test: Bell,
  scoutApprovalWaiting: CircleAlert, scoutActionFailed: CircleX, scoutInflowFailed: CircleX, scoutSourceDisconnected: CircleAlert, scoutAutoHandled: CircleCheck, scoutBucketNotify: Bell,
};

type Props = { toasts: AppNotification[]; duration: NotificationDuration; onDismiss: (id: string) => void; onOpen: (threadId: string) => void };

function Toast({ toast, duration, onDismiss, onOpen }: { toast: AppNotification; duration: NotificationDuration; onDismiss: (id: string) => void; onOpen: (threadId: string) => void }) {
  const [paused, setPaused] = useState(false);
  const [shown, setShown] = useState(false);
  const dismissRef = useRef(onDismiss); dismissRef.current = onDismiss;
  const ms = DURATION_MS[duration];
  useEffect(() => { const f = requestAnimationFrame(() => setShown(true)); return () => cancelAnimationFrame(f); }, []);
  useEffect(() => {
    if (ms === null || paused) return;
    const t = setTimeout(() => dismissRef.current(toast.id), ms);
    return () => clearTimeout(t);
  }, [ms, paused, toast.id]);
  const Icon = ICONS[toast.kind] ?? Bell;
  return <div
    className={`app-toast app-toast-${toast.kind}${shown ? " app-toast-shown" : ""}`}
    data-testid="app-toast"
    role={toast.threadId ? "button" : undefined}
    tabIndex={toast.threadId ? 0 : undefined}
    onMouseEnter={() => setPaused(true)} onMouseLeave={() => setPaused(false)}
    onFocus={() => setPaused(true)} onBlur={() => setPaused(false)}
    onClick={() => { if (toast.threadId) onOpen(toast.threadId); onDismiss(toast.id); }}
    onKeyDown={e => { if (toast.threadId && e.target === e.currentTarget && (e.key === "Enter" || e.key === " ")) { e.preventDefault(); onOpen(toast.threadId); onDismiss(toast.id); } }}
  >
    <Icon className="app-toast-icon" size={16} aria-hidden="true" />
    <div className="app-toast-text">
      <div className="app-toast-title">{toast.title}</div>
      <div className="app-toast-body">{toast.body}</div>
    </div>
    {toast.action && <button type="button" className="app-toast-close" style={{ width: "auto", padding: "0 8px", fontWeight: 600 }} onClick={e => { e.stopPropagation(); toast.action!.onClick(); onDismiss(toast.id); }}>{toast.action.label}</button>}
    <button type="button" className="app-toast-close" aria-label="Dismiss notification" onClick={e => { e.stopPropagation(); onDismiss(toast.id); }}><X size={14} aria-hidden="true" /></button>
  </div>;
}

export function ToastHost({ toasts, duration, onDismiss, onOpen }: Props) {
  return <div className="app-toast-host" role="status" aria-live="polite">
    {toasts.map(t => <Toast key={t.id} toast={t} duration={duration} onDismiss={onDismiss} onOpen={onOpen}/>)}
  </div>;
}
