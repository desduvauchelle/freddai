/** Builds a project's Manager board from data the app already holds. Pure: `now` is a parameter. */
import type { Project, Schedule, Session } from "../types";
import { cadenceSummary, lastRunSummary, relativeTime, scheduleStatus } from "../schedule-status";
import type { Todo } from "../commander/api";
import { alsoTitles, groupReviewTodos } from "../commander/reviewGroups";
import type { ManagerBoard, ManagerItem, ProjectRef, RecurringItem } from "./types";

/** The slice of a Session the board reads; the mobile CompanionThread satisfies it too. */
export type ManagerThread = Pick<Session, "id" | "title" | "status" | "updated"> & {
  project?: string; pending?: unknown; error?: string | null; archived?: boolean; deleted_at?: number | null;
};
export type ManagerTodo = Pick<Todo, "id" | "title" | "description" | "status" | "owner" | "thread" | "updated_at"> & Partial<Pick<Todo, "review_requested_at" | "auto_accepted" | "completion_basis" | "completion_note">> & { project?: string | null };

export const DONE_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
const RUNNING = ["starting", "running"];
const BUSY = ["starting", "running", "waiting"];

/** Short past label: "now", "5m ago", "2h ago", "3d ago". */
export function agoLabel(at: number, now: number): string {
  const minutes = Math.max(0, Math.round((now - at) / 60000));
  if (minutes < 1) return "now";
  if (minutes < 60) return `${minutes}m ago`;
  if (minutes < 1440) return `${Math.round(minutes / 60)}h ago`;
  return `${Math.round(minutes / 1440)}d ago`;
}

function timestamp(iso: string): number { const t = Date.parse(iso); return Number.isFinite(t) ? t : 0; }

export function managerSummary(counts: { needs: number; running: number; done: number }): string {
  const parts = [
    counts.needs && `${counts.needs} ${counts.needs === 1 ? "needs" : "need"} you`,
    counts.running && `${counts.running} running`,
    counts.done && `${counts.done} done this week`,
  ].filter(Boolean);
  return parts.length ? `${parts.join(", ")}.` : "All quiet.";
}

type Entry = { at: number; item: ManagerItem };

/** Maps threads and to-dos to board entries, newest first. Callers pre-filter by project. */
function collectEntries(threads: ManagerThread[], todos: ManagerTodo[], now: number, tag: (projectId: string | null | undefined) => ProjectRef | undefined): Entry[] {
  const entries: Entry[] = [];
  const add = (at: number, projectId: string | null | undefined, item: Omit<ManagerItem, "updated" | "project">) => entries.push({ at, item: { ...item, updated: agoLabel(at, now), project: tag(projectId) } });
  for (const t of threads) {
    const base = { id: `thread:${t.id}`, title: t.title || "Untitled thread", kind: "task" as const, threadId: t.id };
    if (t.pending != null) add(t.updated, t.project, { ...base, section: "needs_you", detail: "Waiting for your approval" });
    else if (t.status === "failed") add(t.updated, t.project, { ...base, section: "needs_you", detail: t.error || "The last run failed", severity: "high" });
    else if (BUSY.includes(t.status)) add(t.updated, t.project, { ...base, section: "in_progress", detail: t.status === "starting" ? "Starting" : t.status === "running" ? "Running" : "Waiting", live: RUNNING.includes(t.status) });
    else if (t.status === "done" && now - t.updated <= DONE_WINDOW_MS) add(t.updated, t.project, { ...base, section: "done" });
  }
  // Review to-dos for one thread are one item: the primary's row carries the others' titles as "Also:".
  const groups = groupReviewTodos(todos), mergedAway = new Set(groups.flatMap(g => g.merged.map(t => t.id)));
  for (const todo of todos) {
    if (mergedAway.has(todo.id)) continue;
    const at = timestamp(todo.updated_at);
    const base = { id: `todo:${todo.id}`, title: todo.title, kind: "task" as const, detail: todo.description ?? undefined, source: "To-do", threadId: todo.thread ?? undefined };
    if (todo.status === "needs_review") {
      const also = alsoTitles(todo.title, groups.find(g => g.primary.id === todo.id)?.merged ?? []);
      add(at, todo.project, { ...base, ...(also.length ? { detail: [todo.description, `Also: ${also.join(" · ")}`].filter(Boolean).join("\n") } : {}), section: "needs_you" });
    }
    else if (todo.status === "in_progress") add(at, todo.project, { ...base, ...(todo.review_requested_at ? { detail: "Master Chief is checking the result" } : {}), section: "in_progress", live: !!todo.thread && threads.some(t => t.id === todo.thread && RUNNING.includes(t.status)) });
    else if (todo.status === "open") add(at, todo.project, { ...base, section: "next" });
    else if (todo.status === "done" && now - at <= DONE_WINDOW_MS) {
      const note = todo.completion_note?.trim();
      add(at, todo.project, { ...base, ...(note ? { detail: note } : {}), section: "done", ...(todo.auto_accepted && todo.completion_basis !== "user_confirmed" ? { checkedByChief: true } : {}) });
    }
  }
  return entries.sort((a, b) => b.at - a.at);
}

const liveThread = (t: ManagerThread) => !t.archived && !t.deleted_at && !["archived", "deleted"].includes(t.status);

function recurringFor(schedules: Schedule[], now: number, ref?: ProjectRef): RecurringItem[] {
  return schedules.map(s => {
    const last = lastRunSummary(s, now);
    const state = scheduleStatus(s);
    const failed = !!last && ["failed", "error"].includes(last.state);
    return {
      id: s.id, title: s.name, cadence: cadenceSummary(s.cron),
      next: s.next_due > 0 ? relativeTime(s.next_due, now) : "not scheduled",
      lastResult: last ? `Last run: ${last.state}${last.note ? `, ${last.note}` : ""}` : undefined,
      status: state !== "active" ? "paused" : failed ? "attention" : "ok",
      project: ref,
    } satisfies RecurringItem;
  });
}

export function buildManagerBoard(input: {
  project: Pick<Project, "id" | "name" | "color">; threads: ManagerThread[]; schedules: Schedule[]; todos?: ManagerTodo[]; now: number;
}): ManagerBoard {
  const { project, now } = input;
  const threads = input.threads.filter(t => (t.project ?? project.id) === project.id && liveThread(t));
  const todos = (input.todos ?? []).filter(t => (t.project ?? project.id) === project.id);
  const items = collectEntries(threads, todos, now, () => undefined).map(e => e.item);
  const count = (s: ManagerItem["section"]) => items.filter(i => i.section === s).length;
  return {
    project: { name: project.name, color: project.color },
    summary: managerSummary({ needs: count("needs_you"), running: count("in_progress"), done: count("done") }),
    watchLabel: "Watching", items, recurring: recurringFor(input.schedules.filter(s => s.project === project.id), now), watch: [], chat: [],
  };
}

/** The side-panel Board: In progress / Next / Done / Recurring. Needs-you items are deliberately absent (they live in the Needs you tab). */
export type ChiefBoard = { in_progress: ManagerItem[]; next: ManagerItem[]; done: ManagerItem[]; recurring: RecurringItem[] };

/**
 * Builds the side-panel Board from data the app already holds.
 * `projects` are the projects in scope: just the managed project for a manager, every normal project for the Master Chief.
 * With `tagProjects` each row carries a project chip (Master Chief). To-dos with no project are kept only when `tagProjects` is on.
 */
export function buildChiefBoard(input: {
  projects: Pick<Project, "id" | "name" | "color">[]; threads: ManagerThread[]; schedules: Schedule[]; todos?: ManagerTodo[]; now: number; tagProjects?: boolean;
}): ChiefBoard {
  const { now, tagProjects = false } = input;
  const byId = new Map(input.projects.map(p => [p.id, p] as const));
  const ref = (id: string | null | undefined): ProjectRef | undefined => {
    const p = id ? byId.get(id) : undefined;
    return tagProjects && p ? { id: p.id, name: p.name, color: p.color } : undefined;
  };
  const threads = input.threads.filter(t => liveThread(t) && !!t.project && byId.has(t.project));
  const todos = (input.todos ?? []).filter(t => t.project ? byId.has(t.project) : tagProjects);
  const all = collectEntries(threads, todos, now, ref).map(e => e.item);
  // A to-do that points at a thread is the same piece of work: show the to-do, not both.
  const owned = new Set(all.filter(i => i.id.startsWith("todo:") && i.threadId).map(i => i.threadId));
  const items = all.filter(i => !(i.id.startsWith("thread:") && owned.has(i.threadId)));
  const pick = (s: ManagerItem["section"]) => items.filter(i => i.section === s);
  const recurring = input.projects.flatMap(p => recurringFor(input.schedules.filter(s => s.project === p.id), now, ref(p.id)));
  return { in_progress: pick("in_progress"), next: pick("next"), done: pick("done"), recurring };
}
