import { Loader2 } from "lucide-react";
import { useState } from "react";
import { compareThreadRecency } from "../types";
import type { SubThread } from "./SubThreads";

export const PROJECT_THREADS_INITIAL = 30;
const ACTIVE = ["starting", "running"];
const STATUS_LABELS: Record<string, string> = { running: "Running", starting: "Starting", waiting: "Waiting for answer", done: "Done", failed: "Failed" };
const statusLabel = (s: string) => STATUS_LABELS[s] ?? (s ? s.charAt(0).toUpperCase() + s.slice(1) : "Unknown");

type Listed = SubThread & { archived?: boolean; deleted_at?: number | null };

/** A manager's Threads tab: every non-archived thread of its managed project, merged with the threads it delegated, newest first. */
export function projectThreadList(all: readonly Listed[], delegated: readonly Listed[], projectId: string): SubThread[] {
  const byId = new Map<string, Listed>();
  for (const t of delegated) byId.set(t.id, t);
  for (const t of all) if (t.project === projectId) byId.set(t.id, byId.get(t.id) ?? t);
  return [...byId.values()].filter(t => !t.archived && !t.deleted_at).sort(compareThreadRecency);
}

export function ProjectThreads({ threads, projectName, onOpenThread, initial = PROJECT_THREADS_INITIAL }: {
  threads: readonly SubThread[]; projectName: string; onOpenThread: (id: string) => void; initial?: number;
}) {
  const [all, setAll] = useState(false);
  const shown = all ? threads : threads.slice(0, initial);
  return <div className="commander-stack">
    {!threads.length && <p className="commander-empty">No threads in this project yet.</p>}
    {threads.length > 0 && <ul className="commander-list" aria-label={`Threads in ${projectName || "this project"}`}>{shown.map(t => <li key={t.id} className="commander-subthread" data-status={t.status}>
      <button type="button" className="commander-link" onClick={() => onOpenThread(t.id)}>{t.title}</button>
      <span className="commander-chip" data-muted>{ACTIVE.includes(t.status) && <Loader2 size={12} className="animate-spin" aria-hidden="true" />}{statusLabel(t.status)}</span>
    </li>)}</ul>}
    {threads.length > initial && <button type="button" className="commander-link" aria-expanded={all} onClick={() => setAll(v => !v)}>{all ? "Show fewer" : `Show all ${threads.length}`}</button>}
  </div>;
}
