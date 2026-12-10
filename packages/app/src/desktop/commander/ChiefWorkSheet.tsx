import { useEffect, useEffectEvent, useMemo, useState } from "react";
import { Loader2 } from "lucide-react";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@freddai/ui/components/sheet";
import { ProjectPill } from "../../ProjectPill";
import { groupReviewTodos } from "./reviewGroups";
import { delegatedThreadsOf } from "../../commanderThreads";
import { homeRunState, isLiveThread } from "../home-state";
import { compareThreadRecency, type Project, type Session } from "../types";
import { WaitingTab, pendingProposals } from "./CommanderTools";
import { useCommander } from "./useCommander";
import "./commander.css";

export type ChiefWorkTab = "needs" | "running" | "done";
const TABS: { id: ChiefWorkTab; label: string }[] = [{ id: "needs", label: "Needs you" }, { id: "running", label: "Running" }, { id: "done", label: "Done" }];
const DONE_LIMIT = 40;

/**
 * Right-side overlay for the Studio dashboard: Master Chief's work in three tabs. Opens over the dashboard (which stays mounted);
 * a thread picked here is handed to `onOpenThread`, which the host shows in the existing thread sheet.
 */
export function ChiefWorkSheet({ sessions, projects, name: fallbackName = "Master Chief", initialTab = "needs", onOpenThread, onReplyToThread, onClose }: {
  sessions: readonly Session[]; projects: readonly Project[]; name?: string; initialTab?: ChiefWorkTab;
  onOpenThread: (id: string) => void; onReplyToThread?: (threadId: string, text: string) => Promise<void>; onClose: () => void;
}) {
  const data = useCommander({ todos: true });
  const [tab, setTab] = useState<ChiefWorkTab>(initialTab), [visible, setVisible] = useState(true);
  const finishClose = useEffectEvent(onClose);
  // Keep the portal mounted for the sheet exit, same as ProjectSheet.
  useEffect(() => {
    if (visible) return;
    const reduced = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    const timer = window.setTimeout(() => finishClose(), reduced ? 0 : 260);
    return () => window.clearTimeout(timer);
  }, [visible]);
  const name = data.state?.project.name ?? fallbackName;
  const chiefId = data.state?.project.id;
  const status = data.state?.status ?? { needs_you: 0, running: 0, done_today: 0 };
  const owned = useMemo(() => delegatedThreadsOf(sessions, projects, chiefId).filter(t => t.project !== chiefId && isLiveThread(t)).sort(compareThreadRecency), [sessions, projects, chiefId]);
  const running = owned.filter(t => homeRunState(t) === "running" || t.status === "starting");
  const done = owned.filter(t => t.status === "done").slice(0, DONE_LIMIT);
  // The badge counts exactly what the Needs you tab lists (same helpers as WaitingTab); the host's header count is only a stand-in until the list has loaded.
  const needs = data.loaded ? pendingProposals(data.proposals).length + groupReviewTodos(data.todos, data.proposals).length : status.needs_you;
  const counts: Record<ChiefWorkTab, number> = { needs, running: running.length, done: done.length };
  const open = (id: string) => { onOpenThread(id); };
  const list = (threads: readonly Session[], empty: string) => threads.length === 0 ? <p className="commander-empty">{empty}</p>
    : <ul className="commander-list" aria-label={tab === "running" ? "Running threads" : "Done threads"}>{threads.map(t => {
      const p = projects.find(x => x.id === t.project);
      return <li key={t.id} className="commander-subthread" data-status={t.status}>
        <button type="button" className="commander-link" onClick={() => open(t.id)}>{t.title || "Untitled thread"}</button>
        <ProjectPill name={p?.name ?? "Project"} color={p?.color} />
        {tab === "running" && <span className="commander-chip" data-muted><Loader2 size={12} className="animate-spin" aria-hidden="true" />Running</span>}
      </li>;
    })}</ul>;
  return <Sheet open={visible} onOpenChange={setVisible}>
    <SheetContent side="right" className="chief-work-sheet native-workspace w-[min(560px,96vw)] gap-0 p-0 sm:max-w-none" aria-describedby={undefined}>
      <SheetHeader className="flex-row items-center gap-2 border-b py-3 pr-12">
        <SheetTitle className="min-w-0 flex-1 truncate">{name}</SheetTitle>
        <SheetDescription className="sr-only">{`${name}'s work: needs you, running and done`}</SheetDescription>
      </SheetHeader>
      <div className="commander-tools chief-work-tools" data-docked role="presentation">
        <header><div role="tablist" aria-label={`${name} work`}>
          {TABS.map(t => <button key={t.id} type="button" role="tab" id={`chief-work-tab-${t.id}`} aria-selected={tab === t.id} aria-controls="chief-work-panel" onClick={() => setTab(t.id)}>
            {t.label}{counts[t.id] > 0 && <b aria-label={`${counts[t.id]}`}>{counts[t.id]}</b>}</button>)}
        </div></header>
        <div id="chief-work-panel" role="tabpanel" aria-labelledby={`chief-work-tab-${tab}`} className="commander-tools-body">
          {data.error && <p className="commander-error" role="alert">{`Couldn't refresh ${name}: ${data.error}`}</p>}
          {tab === "needs" && <WaitingTab data={data} projects={[...projects]} allThreads={sessions} commanderName={name} onOpenThread={open} onReplyToThread={onReplyToThread} />}
          {tab === "running" && list(running, "Nothing is running right now.")}
          {tab === "done" && list(done, "Nothing finished yet.")}
        </div>
      </div>
    </SheetContent>
  </Sheet>;
}
