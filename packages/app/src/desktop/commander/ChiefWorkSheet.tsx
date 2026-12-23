import { useEffect, useEffectEvent, useMemo, useState } from "react";
import { Loader2 } from "lucide-react";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@freddai/ui/components/sheet";
import { HISTORY_PROJECT_NAME, findHistoryProject, historyThreadsOf } from "../../commanderThreads";
import { homeRunState, isLiveThread } from "../home-state";
import { compareThreadRecency, type Project, type Session } from "../types";
import { useCommander } from "./useCommander";
import "./commander.css";

const HISTORY_LIMIT = 100;

/**
 * Right-side overlay for the Studio dashboard: Master Chief's History, one newest-first list of the one-off threads it launched outside your projects
 * (see `historyThreadsOf`). Opens over the dashboard (which stays mounted); a thread picked here is handed to `onOpenThread`, which the host shows in the existing thread sheet.
 */
export function ChiefWorkSheet({ sessions, projects, name: fallbackName = "Master Chief", onOpenThread, onClose }: {
  sessions: readonly Session[]; projects: readonly Project[]; name?: string;
  onOpenThread: (id: string) => void; onClose: () => void;
}) {
  const data = useCommander({ todos: false });
  const [visible, setVisible] = useState(true);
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
  const homeExists = !!findHistoryProject(projects);
  const history = useMemo(() => historyThreadsOf(sessions, projects, chiefId).filter(isLiveThread).sort(compareThreadRecency).slice(0, HISTORY_LIMIT), [sessions, projects, chiefId]);
  return <Sheet open={visible} onOpenChange={setVisible}>
    <SheetContent side="right" className="chief-work-sheet native-workspace w-[min(560px,96vw)] gap-0 p-0 sm:max-w-none" aria-describedby={undefined}>
      <SheetHeader className="gap-0 border-b py-3 pr-12">
        <SheetTitle className="min-w-0 truncate">{name}</SheetTitle>
        <SheetDescription className="text-sm">History</SheetDescription>
      </SheetHeader>
      <div className="commander-tools chief-work-tools" data-docked role="presentation">
        <div className="commander-tools-body">
          {data.error && <p className="commander-error" role="alert">{`Couldn't refresh ${name}: ${data.error}`}</p>}
          {history.length === 0
            ? <p className="commander-empty">{homeExists ? "Nothing here yet. Quick one-off tasks Master Chief handles outside your projects will show up here." : `Nothing here yet. History shows threads in a project named "${HISTORY_PROJECT_NAME}", which doesn't exist.`}</p>
            : <ul className="commander-list" aria-label="History">{history.map(t => {
              const state = homeRunState(t);
              return <li key={t.id} className="commander-subthread" data-status={t.status}>
                <button type="button" className="commander-link" onClick={() => onOpenThread(t.id)}>{t.title || "Untitled thread"}</button>
                {(state === "running" || t.status === "starting") && <span className="commander-chip" data-muted><Loader2 size={12} className="animate-spin" aria-hidden="true" />Running</span>}
                {state === "failed" && <span className="commander-chip" data-muted>Failed</span>}
              </li>;
            })}</ul>}
        </div>
      </div>
    </SheetContent>
  </Sheet>;
}
