import { useCallback, useRef, useState, type ReactNode } from "react";
import { ToastHost } from "../notifications/ToastHost";
import type { AppNotification } from "../notifications/notifications";

export type ScoutToast = Pick<AppNotification, "title" | "body" | "action"> & { error?: boolean };
export type NotifyFn = (t: ScoutToast) => void;

/** The one toast stack for Scout (ScoutApp owns it; the Rules page and detection report through `notify`). */
export function useScoutToasts(): { notify: NotifyFn; host: ReactNode } {
  const [toasts, setToasts] = useState<AppNotification[]>([]);
  const seq = useRef(0);
  const notify = useCallback<NotifyFn>(t => {
    setToasts(list => [...list, { id: `scout-toast-${++seq.current}`, kind: t.error ? "threadFailed" : "threadDone", title: t.title, body: t.body, action: t.action, at: Date.now() }]);
  }, []);
  const dismiss = useCallback((id: string) => setToasts(list => list.filter(x => x.id !== id)), []);
  return { notify, host: <ToastHost toasts={toasts} duration="normal" onDismiss={dismiss} onOpen={() => {}} /> };
}
