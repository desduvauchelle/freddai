import { useEffect, useMemo, useRef, useSyncExternalStore, type MutableRefObject } from "react";
import { openUrl } from "@tauri-apps/plugin-opener";
import { CircleAlert, X } from "lucide-react";
import { Button } from "@freddai/ui/components/button";
import { toast } from "@freddai/ui/components/sonner";
import type { Database, PermissionMode } from "../types";
import { ThreadLinksProvider } from "../../conversation/ThreadLinksContext";
import { showAndTell, formatClock, isShowAndTellMode, permissionProblem, useShowAndTell, type ShowAndTellStore } from "./showAndTell";
import { closePill, openPill } from "./pillWindow";
import { RecordingCard } from "./RecordingCard";
import { ProgressCard } from "./ProgressCard";
import { SendSheet } from "./SendSheet";
import "./show-and-tell.css";

const SETTINGS_URL = { "screen-recording": "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture", microphone: "x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone" } as const;

/** Interactions with the show-and-tell toasts (rendered by the Toaster, outside any dialog) must not dismiss a modal sheet: pass as Radix `onInteractOutside`. */
export const ignoreShowAndTellDock = (e: { target: EventTarget | null; preventDefault: () => void }) => { if (e.target instanceof Element && e.target.closest(".show-and-tell-card, .show-and-tell-banner, [data-sonner-toaster]")) e.preventDefault(); };

const RECORDING_ID = "show-and-tell-recording", START_ERROR_ID = "show-and-tell-start-error", ORPHAN_ID = "show-and-tell-orphan", PILL_ERROR_ID = "show-and-tell-pill-error", JOB_PREFIX = "show-and-tell-job-";
type Latest = MutableRefObject<{ accounts: { id: string; name: string; provider: string }[]; onOpenThread: (sessionId: string) => void }>;
type ThreadLists = { sessions: Database["sessions"]; projects: Database["projects"] };
/** Toasts render in the Toaster's portal, outside the app's thread-links context, so the host feeds them the live thread and project lists. A new thread's title (placeholder first, auto-title after its first turn) updates the finished card in place. */
function createThreadLists() {
  let value: ThreadLists = { sessions: [], projects: [] };
  const subs = new Set<() => void>();
  return {
    set(next: ThreadLists) { if (next.sessions === value.sessions && next.projects === value.projects) return; value = next; subs.forEach(f => f()); },
    get: () => value,
    subscribe(f: () => void) { subs.add(f); return () => { subs.delete(f); }; },
  };
}
type ThreadListsStore = ReturnType<typeof createThreadLists>;

/** Body of one show-and-tell toast. Subscribes to the store itself so live content (clock, meter, steps) updates in place. */
function ShowAndTellToastBody({ id, store, latest, lists }: { id: string; store: ShowAndTellStore; latest: Latest; lists: ThreadListsStore }) {
  const { walk, jobs, orphans, startError, pillError } = useShowAndTell(store);
  const { sessions, projects } = useSyncExternalStore(lists.subscribe, lists.get);
  if (id === PILL_ERROR_ID) return pillError ? <div className="show-and-tell-banner" role="alert">Floating Stop button unavailable: {pillError}</div> : null;
  if (id === RECORDING_ID) return walk && (walk.phase === "recording" || walk.phase === "selecting") ? <RecordingCard walk={walk} store={store} /> : null;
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
      <header><strong>Unfinished show and tell from {new Date(orphan.started_at).toLocaleString([], { dateStyle: "short", timeStyle: "short" })} ({formatClock(orphan.duration_s)})</strong></header>
      <div className="show-and-tell-actions">
        <Button type="button" variant="ghost" size="sm" onClick={() => void store.discardOrphan(orphan.id)}>Discard</Button>
        <Button type="button" size="sm" onClick={() => store.openOrphan(orphan)}>Send</Button>
      </div>
    </section>;
  }
  const job = jobs.find(j => JOB_PREFIX + j.id === id);
  if (!job) return null;
  return <ThreadLinksProvider threads={sessions} projects={projects} onOpen={sid => { latest.current.onOpenThread(sid); store.dismiss(job.id); }}>
    <ProgressCard walk={job} store={store} accounts={latest.current.accounts} />
  </ThreadLinksProvider>;
}

/** Mounted once in the main window: owns the event subscription, the pill window, the send sheet, and the toast cards (recording, progress, errors). */
export function ShowAndTellHost({ enabled, db, defaultPermission, sheetOpen = true, onOpenThread, onOpenVoiceSettings, store = showAndTell }: {
  enabled: boolean; db: Pick<Database, "accounts" | "projects" | "sessions" | "preferences">; defaultPermission: PermissionMode; sheetOpen?: boolean;
  onOpenThread: (sessionId: string) => void; onOpenVoiceSettings: () => void; store?: ShowAndTellStore;
}) {
  const { walk, jobs, orphans, startError, pillError } = useShowAndTell(store);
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
  // Cards are sonner toasts (same Toaster as every other app notification). Each has a stable id; the toast body
  // subscribes to the store itself, so clock/meter/stepper update without re-calling toast.custom.
  const want: string[] = [];
  if (enabled) {
    if (pillError && showRecording) want.push(PILL_ERROR_ID);
    if (showRecording && walk) want.push(RECORDING_ID);
    if (startError) want.push(START_ERROR_ID);
    if (orphan) want.push(ORPHAN_ID);
    for (const job of jobs) want.push(JOB_PREFIX + job.id);
  }
  const wantKey = want.join("\n");
  const latest = useRef({ accounts: db.accounts, onOpenThread });
  latest.current = { accounts: db.accounts, onOpenThread };
  const lists = useMemo(createThreadLists, []);
  useEffect(() => { lists.set({ sessions: db.sessions, projects: db.projects }); }, [lists, db.sessions, db.projects]);
  const shown = useRef(new Set<string>());
  useEffect(() => {
    const ids = wantKey ? wantKey.split("\n") : [];
    for (const id of ids) {
      if (shown.current.has(id)) continue;
      shown.current.add(id);
      toast.custom(() => <ShowAndTellToastBody id={id} store={store} latest={latest} lists={lists} />, { id, duration: Infinity, dismissible: false });
    }
    for (const id of [...shown.current]) if (!ids.includes(id)) { shown.current.delete(id); toast.dismiss(id); }
  }, [wantKey, store, lists]);
  useEffect(() => () => { for (const id of shown.current) toast.dismiss(id); shown.current.clear(); }, [store]);
  if (!enabled) return null;
  return <>
    {walk?.phase === "stopped" && <SendSheet walk={walk} db={db} defaultPermission={defaultPermission} open={sheetOpen} onOpenVoiceSettings={onOpenVoiceSettings} store={store} />}
  </>;
}
