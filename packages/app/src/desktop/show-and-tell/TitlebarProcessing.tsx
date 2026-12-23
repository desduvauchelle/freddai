import { useEffect, useState } from "react";
import { Check, CircleAlert, Images, Loader2, MessageSquarePlus, Mic, Sparkles, type LucideIcon } from "lucide-react";
import { Popover, PopoverContent, PopoverTrigger } from "@freddai/ui/components/popover";
import { ThreadLinksProvider } from "../../conversation/ThreadLinksContext";
import type { Database } from "../types";
import { PHASE_LABELS, isPipelinePhase, showAndTell, useShowAndTell, type ShowAndTell, type ShowAndTellPhase, type ShowAndTellStore } from "./showAndTell";
import { DONE_DISMISS_MS, ProgressCard } from "./ProgressCard";
import "./show-and-tell.css";

const STAGE_ICONS: Partial<Record<ShowAndTellPhase, LucideIcon>> = { transcribing: Mic, analyzing: Sparkles, framing: Images, launching: MessageSquarePlus };
const sessionIdsOf = (job: ShowAndTell) => job.sessionIds ?? (job.sessionId ? [job.sessionId] : []);

/** Titlebar status chip for show and tell jobs that were sent: stage while processing, a check when done, a destructive chip on error.
 * Clicking it opens the ProgressCard checklist(s) in a popover; the popover never opens by itself, so nothing covers content unasked. */
export function TitlebarProcessing({ enabled, db, onOpenThread, store = showAndTell }: {
  enabled: boolean; db: Pick<Database, "accounts" | "projects" | "sessions">; onOpenThread: (sessionId: string) => void; store?: ShowAndTellStore;
}) {
  const { jobs } = useShowAndTell(store);
  const [open, setOpen] = useState(false);
  const doneKey = jobs.filter(j => j.phase === "done").map(j => j.id).join("\n");
  // The card that used to hold this timer is only mounted while the popover is open, so the chip clears finished jobs itself.
  useEffect(() => {
    if (!enabled || !doneKey) return;
    const ids = doneKey.split("\n");
    const t = setTimeout(() => ids.forEach(id => store.dismiss(id)), DONE_DISMISS_MS);
    return () => clearTimeout(t);
  }, [enabled, doneKey, store]);
  useEffect(() => { if (!jobs.length) setOpen(false); }, [jobs.length]);
  if (!enabled || !jobs.length) return null;

  const failed = jobs.filter(j => j.phase === "error");
  const working = jobs.filter(j => isPipelinePhase(j.phase));
  const done = jobs.filter(j => j.phase === "done");
  let state: "error" | "working" | "done", label: string, short: string, Icon: LucideIcon | undefined;
  if (failed.length) { state = "error"; label = failed.length > 1 ? `${failed.length} show and tells failed` : "Show and tell failed"; short = "Failed"; }
  else if (working.length) {
    state = "working";
    const stage = working[0].phase === "launching" && (working[0].total ?? 0) > 1 ? `Starting thread ${Math.min((working[0].launched ?? 0) + 1, working[0].total!)}/${working[0].total}` : PHASE_LABELS[working[0].phase];
    label = working.length > 1 ? `Processing ${working.length} show and tells` : `Processing · ${stage}`;
    short = working.length > 1 ? `${working.length} running` : working[0].phase === "launching" ? "Starting" : working[0].phase === "framing" ? "Frames" : PHASE_LABELS[working[0].phase];
    Icon = working.length > 1 ? undefined : STAGE_ICONS[working[0].phase];
  } else { state = "done"; label = done.length > 1 ? `${done.length} show and tells processed` : "Show and tell processed"; short = "Done"; }
  const soleThread = state === "done" && done.length === 1 && sessionIdsOf(done[0]).length === 1 ? { job: done[0], id: sessionIdsOf(done[0])[0] } : null;

  return <div className="show-and-tell-chip" data-state={state} role="status" aria-live="polite">
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button type="button" className="show-and-tell-chip-trigger" aria-label={label} title={label}>
          {state === "error" ? <CircleAlert size={14} aria-hidden="true" /> : state === "done" ? <Check size={14} aria-hidden="true" /> : <Loader2 size={14} className="show-and-tell-spin" aria-hidden="true" />}
          {Icon && <Icon size={13} className="show-and-tell-chip-stage" aria-hidden="true" />}
          <span className="show-and-tell-chip-label">{label}</span>
          <span className="show-and-tell-chip-short" aria-hidden="true">{short}</span>
        </button>
      </PopoverTrigger>
      <PopoverContent align="end" className="show-and-tell-popover w-auto border-0 bg-transparent p-0 shadow-none">
        {jobs.map(job => <ThreadLinksProvider key={job.id} threads={db.sessions} projects={db.projects} onOpen={sid => { onOpenThread(sid); store.dismiss(job.id); }}>
          <ProgressCard walk={job} store={store} accounts={db.accounts} />
        </ThreadLinksProvider>)}
      </PopoverContent>
    </Popover>
    {soleThread && <button type="button" className="show-and-tell-chip-open" onClick={() => { onOpenThread(soleThread.id); store.dismiss(soleThread.job.id); }}>Open thread</button>}
  </div>;
}
