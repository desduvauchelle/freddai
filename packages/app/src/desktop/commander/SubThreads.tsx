import { GitBranch, Loader2, X } from "lucide-react";
import { useState } from "react";
import { ProjectPill } from "../../ProjectPill";
import { compareThreadRecency } from '../types';

export type SubThread = { id: string; title: string; project: string; status: string; updated: number; last_user_message_at?: number | null };
const ACTIVE = ["starting", "running"];
const STRIP_LIMIT = 6;
const LIVE = ["starting", "running", "waiting"];
const HIDDEN_KEY = "freddai.commander.hiddenSubThreads";
export function readHiddenSubThreads(storage: Storage = localStorage): Set<string> {
  try {
    const raw = storage.getItem(HIDDEN_KEY);
    const v = raw ? JSON.parse(raw) : [];
    return new Set(Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
  } catch (e) { console.error("[commander] couldn't read hidden sub-threads", e); return new Set(); }
}
export function writeHiddenSubThreads(ids: Set<string>, storage: Storage = localStorage) {
  try { storage.setItem(HIDDEN_KEY, JSON.stringify([...ids])); }
  catch (e) { console.error("[commander] couldn't write hidden sub-threads", e); }
}
const STATUS_LABELS: Record<string, string> = { running: "Running", starting: "Starting", done: "Done", failed: "Failed" };
const statusLabel = (s: string) => STATUS_LABELS[s] ?? (s ? s.charAt(0).toUpperCase() + s.slice(1) : s);

export function SubThreads({ threads, projects, onOpenThread, hideEmpty = false, variant = "list" }: {
  hideEmpty?: boolean;
  /** "compact": the phone chat's collapsed delegation chip. */
  variant?: "list" | "compact";
  threads: readonly SubThread[]; projects: readonly { id: string; name: string; color?: string }[]; onOpenThread: (id: string) => void;
}) {
  const compact = variant === "compact";
  const strip = compact;
  const [hiddenIds, setHiddenIds] = useState(() => strip ? readHiddenSubThreads() : new Set<string>());
  const isFinished = (t: SubThread) => !LIVE.includes(t.status);
  const visible = strip ? threads.filter(t => !(hiddenIds.has(t.id) && isFinished(t))) : threads;
  const running = visible.filter(t => ACTIVE.includes(t.status)).length;
    if (hideEmpty && !visible.length) return null;
  const sorted = [...visible].sort(compareThreadRecency);
  const shown = strip ? sorted.slice(0, STRIP_LIMIT) : sorted;
  const hidden = sorted.length - shown.length;
  const done = visible.filter(t => t.status === "done").length;
  const hide = (ids: string[]) => {
    const next = new Set([...hiddenIds, ...ids]);
    writeHiddenSubThreads(next); setHiddenIds(next);
  };
  const finishedVisible = visible.filter(isFinished);
  const list = <ul className="commander-list" aria-label="Threads">{shown.map(t => <li key={t.id} className="commander-subthread" data-status={t.status}>
    <button type="button" className="commander-link" onClick={() => onOpenThread(t.id)}>{t.title}</button>
    <ProjectPill name={projects.find(p => p.id === t.project)?.name ?? 'Project'} color={projects.find(p => p.id === t.project)?.color} />
    <span className="commander-chip" data-muted>{ACTIVE.includes(t.status) && <Loader2 size={12} className="animate-spin" aria-hidden="true" />}{statusLabel(t.status)}</span>
    {compact && isFinished(t) && <button type="button" className="commander-icon-btn commander-subthread-hide" aria-label={`Hide ${t.title}`} title="Hide this thread" onClick={() => hide([t.id])}><X size={12} aria-hidden="true" /></button>}
  </li>)}{hidden > 0 && <li className="commander-subthread-more">+{hidden} more in Tools</li>}
    {compact && finishedVisible.length > 0 && <li><button type="button" className="commander-link" onClick={() => hide(finishedVisible.map(t => t.id))}>Hide finished threads</button></li>}
  </ul>;
  if (compact) {
    const parts = [running > 0 && `${running} running`, done > 0 && `${done} done`].filter(Boolean);
    const label = parts.length ? `Delegated threads · ${parts.join(" · ")}` : `Delegated threads · ${visible.length}`;
    return <details className="commander-subthreads">
      <summary aria-label={label} title={label}><GitBranch size={16} aria-hidden="true" />{running ? `${running} running` : visible.length}</summary>
      {list}
    </details>;
  }
  return <div className="commander-stack">
    {!threads.length && <p className="commander-empty">No sub-threads yet.</p>}
    {list}
  </div>;
}
