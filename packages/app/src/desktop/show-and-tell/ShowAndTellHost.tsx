import { useEffect, useRef } from "react";
import { openUrl } from "@tauri-apps/plugin-opener";
import { CircleAlert, X } from "lucide-react";
import { Button } from "@freddai/ui/components/button";
import { Toaster, toast } from "@freddai/ui/components/sonner";
import type { Database, PermissionMode } from "../types";
import { showAndTell, formatClock, orphanStartedAtMs, isShowAndTellMode, permissionProblem, useShowAndTell, type ShowAndTellStore } from "./showAndTell";
import { closePill, openPill } from "./pillWindow";
import { SendSheet } from "./SendSheet";
import { MICROPHONE_SETTINGS_URL } from "../systemSettings";
import "./show-and-tell.css";

const SETTINGS_URL = { "screen-recording": "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture", microphone: MICROPHONE_SETTINGS_URL } as const;

/** Interactions with the show-and-tell toasts and the header recording pill (outside any dialog) must not dismiss a modal sheet: pass as Radix `onInteractOutside`. */
export const ignoreShowAndTellDock = (e: { target: EventTarget | null; preventDefault: () => void }) => { if (e.target instanceof Element && e.target.closest(".show-and-tell-card, .show-and-tell-banner, .show-and-tell-header-pill, .show-and-tell-chip, .show-and-tell-popover, [data-sonner-toaster]")) e.preventDefault(); };

/** Id of the dedicated Toaster for show-and-tell notices (start error, orphan, pill error). Processing jobs are not toasts: they live in the titlebar chip (TitlebarProcessing). */
export const SHOW_AND_TELL_TOASTER_ID = "show-and-tell";
/** Bottom-left stack BELOW the sheet layer (sheets are z-50), so an open right-hand panel is never covered, including panels opened mid-flow. Mount once next to the app Toaster. */
export function ShowAndTellToaster() {
  return <Toaster id={SHOW_AND_TELL_TOASTER_ID} position="bottom-left" offset={{ bottom: 16, left: 16 }} style={{ zIndex: 40 }} />;
}

const START_ERROR_ID = "show-and-tell-start-error", ORPHAN_ID = "show-and-tell-orphan", PILL_ERROR_ID = "show-and-tell-pill-error";
/** Body of one show-and-tell notice toast (start error, orphan, pill error). Subscribes to the store itself so it updates in place. */
function ShowAndTellToastBody({ id, store }: { id: string; store: ShowAndTellStore }) {
  const { walk, orphans, startError, pillError } = useShowAndTell(store);
  if (id === PILL_ERROR_ID) return pillError ? <div className="show-and-tell-banner" role="alert">Floating Stop button unavailable: {pillError}</div> : null;
  if (id === START_ERROR_ID) {
    if (!startError) return null;
    const problem = permissionProblem(startError);
    return <section className="show-and-tell-card" data-state="error" role="alert" aria-label="Show and tell could not start">
      <header><CircleAlert size={15} aria-hidden="true" /><strong>{problem ? (problem.kind === "screen-recording" ? "Screen Recording permission needed" : "Microphone permission needed") : "Show and tell problem"}</strong>
        <button type="button" className="show-and-tell-close" aria-label="Dismiss" onClick={() => store.clearStartError()}><X size={13} aria-hidden="true" /></button></header>
      <p className="show-and-tell-error">{problem ? problem.hint || "Allow Freddai in System Settings, then try again." : startError}</p>
      {problem && <div className="show-and-tell-actions"><Button type="button" size="sm" onClick={() => void openUrl(SETTINGS_URL[problem.kind]).catch(e => console.error("[show-and-tell] open settings failed", e))}>Open System Settings</Button></div>}
    </section>;
  }
  if (id === ORPHAN_ID) {
    const orphan = !walk ? orphans[0] : undefined;
    if (!orphan) return null;
    return <section className="show-and-tell-card" data-state="orphan" role="status" aria-label="Unfinished show and tell">
      <header><strong>Unfinished show and tell from {new Date(orphanStartedAtMs(orphan)).toLocaleString([], { dateStyle: "short", timeStyle: "short" })} ({formatClock(orphan.duration_s)})</strong></header>
      <div className="show-and-tell-actions">
        <Button type="button" variant="ghost" size="sm" onClick={() => void store.discardOrphan(orphan.id)}>Discard</Button>
        <Button type="button" size="sm" onClick={() => store.openOrphan(orphan)}>Send</Button>
      </div>
    </section>;
  }
  return null;
}

/** Mounted once in the main window: owns the event subscription, the pill window, the send sheet and the notice toasts (errors, orphan). The recording indicator and processing jobs live in the app header (TitlebarRecording, TitlebarProcessing). */
export function ShowAndTellHost({ enabled, db, defaultPermission, sheetOpen = true, onOpenThread, onOpenVoiceSettings, store = showAndTell }: {
  enabled: boolean; db: Pick<Database, "accounts" | "projects" | "sessions" | "preferences">; defaultPermission: PermissionMode; sheetOpen?: boolean;
  onOpenThread: (sessionId: string) => void; onOpenVoiceSettings: () => void; store?: ShowAndTellStore;
}) {
  const { walk, orphans, startError, pillError } = useShowAndTell(store);
  useEffect(() => {
    if (!enabled) return;
    let off = () => {}, gone = false;
    store.attach().then(unlisten => { if (gone) unlisten(); else off = unlisten; }).catch(e => console.error("[show-and-tell] listen failed", e));
    void store.loadOrphans();
    // The hotkey starts in the last used mode (Zone or App), which Rust keeps in settings.last_mode.
    store.settings.get().then(s => { const mode = s?.last_mode; if (!gone && isShowAndTellMode(mode)) store.setLastMode(mode); }).catch(e => console.error("[show-and-tell] settings load failed", e));
    return () => { gone = true; off(); };
  }, [enabled, store]);
  const recording = walk?.phase === "recording" && !!walk.region;
  useEffect(() => {
    if (!enabled) return;
    if (recording && walk) {
      store.setPillError(null);
      openPill(walk).catch(e => { console.error("[show-and-tell] pill failed", e); store.setPillError(e instanceof Error ? e.message : String(e)); });
    } else void closePill().catch(() => {});
  }, [enabled, recording]); // eslint-disable-line react-hooks/exhaustive-deps
  const orphan = !walk ? orphans[0] : undefined;
  const showRecording = !!walk && (walk.phase === "recording" || walk.phase === "selecting");
  // Notices are sonner toasts in the dedicated ShowAndTellToaster. Each has a stable id; the toast body
  // subscribes to the store itself, so it updates without re-calling toast.custom.
  const want: string[] = [];
  if (enabled) {
    if (pillError && showRecording) want.push(PILL_ERROR_ID);
    if (startError) want.push(START_ERROR_ID);
    if (orphan) want.push(ORPHAN_ID);
  }
  const wantKey = want.join("\n");
  const shown = useRef(new Set<string>());
  useEffect(() => {
    const ids = wantKey ? wantKey.split("\n") : [];
    for (const id of ids) {
      if (shown.current.has(id)) continue;
      shown.current.add(id);
      toast.custom(() => <ShowAndTellToastBody id={id} store={store} />, { id, toasterId: SHOW_AND_TELL_TOASTER_ID, duration: Infinity, dismissible: false });
    }
    for (const id of [...shown.current]) if (!ids.includes(id)) { shown.current.delete(id); toast.dismiss(id); }
  }, [wantKey, store]);
  useEffect(() => () => { for (const id of shown.current) toast.dismiss(id); shown.current.clear(); }, [store]);
  if (!enabled) return null;
  return <>
    {walk?.phase === "stopped" && <SendSheet walk={walk} db={db} defaultPermission={defaultPermission} open={sheetOpen} onOpenVoiceSettings={onOpenVoiceSettings} store={store} />}
  </>;
}
