import { useEffect, useState } from "react";
import { compareThreadRecency, type Session, type Workspace } from "./types";
import { homeRunState, isLiveThread } from "./home-state";
import { dashboardProjectGroups, PINNED_GROUP_ID } from "../mobile/dashboard-projects";
import type { HomeProject } from "./HomeView";
import { lastRun, scheduleStatus } from "./schedule-status";
import type { Schedule } from "./types";

/** Pure helpers behind the Studio home: search, ordering, grouping and counts. No React state, no host calls. */

export type StudioView = "project" | "overview" | "scout";
export const STUDIO_VIEWS: readonly { id: StudioView; label: string }[] = [{ id: "project", label: "By project" }, { id: "overview", label: "Overview" }, { id: "scout", label: "Scout" }];
export const STUDIO_VIEW_KEY = "freddai.home.studio.view";
export const STUDIO_OFFICE_KEY = "freddai.home.studio.office";
/** "workspace" (a removed view, By project already groups by workspace) and anything unknown fall back to "project". */
export const parseStudioView = (raw: unknown): StudioView => raw === "overview" || raw === "scout" ? raw : "project";

function usePersisted<T>(key: string, read: (raw: string | null) => T, write: (value: T) => string): [T, (value: T) => void] {
  const [value, setValue] = useState<T>(() => { try { return read(localStorage.getItem(key)); } catch { return read(null); } });
  useEffect(() => { try { localStorage.setItem(key, write(value)); } catch { /* storage unavailable: preference stays in memory */ } }, [key, value]); // eslint-disable-line react-hooks/exhaustive-deps
  return [value, setValue];
}
export const useStudioView = () => usePersisted<StudioView>(STUDIO_VIEW_KEY, parseStudioView, v => v);
/** The tab's own persisted state, unless the host owns it (DesktopApp does, so every "open Scout" path can select the Scout tab). */
export function useControllableStudioView(controlled?: { view: StudioView; onChange: (view: StudioView) => void }): [StudioView, (view: StudioView) => void] {
  const own = useStudioView();
  return controlled ? [controlled.view, controlled.onChange] : own;
}
/** Virtual Office is open by default. */
export const useStudioOffice = () => usePersisted<boolean>(STUDIO_OFFICE_KEY, raw => raw !== "closed", v => v ? "open" : "closed");

export const STUDIO_OFFICE_HEIGHT_KEY = "freddai.home.studio.officeHeight";
export const STUDIO_OFFICE_HEIGHT_DEFAULT = 420, STUDIO_OFFICE_HEIGHT_MIN = 200, STUDIO_OFFICE_HEIGHT_MAX = 900;
export const clampOfficeHeight = (n: number) => Math.min(STUDIO_OFFICE_HEIGHT_MAX, Math.max(STUDIO_OFFICE_HEIGHT_MIN, Math.round(n)));
export const parseOfficeHeight = (raw: unknown): number => { const n = typeof raw === "string" && raw.trim() ? Number(raw) : NaN; return Number.isFinite(n) ? clampOfficeHeight(n) : STUDIO_OFFICE_HEIGHT_DEFAULT; };
/** The Virtual Office's height in px: user-resizable, clamped, remembered across launches. */
export const useStudioOfficeHeight = () => usePersisted<number>(STUDIO_OFFICE_HEIGHT_KEY, parseOfficeHeight, v => String(clampOfficeHeight(v)));
/** Show the project filter as pills up to this many projects, as a dropdown beyond it. */
export const STUDIO_PROJECT_PILL_MAX = 6;

/** Every whitespace-separated word of the query must appear (case-insensitive) in one of the fields. */
export function matchesQuery(query: string, ...fields: (string | null | undefined)[]): boolean {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return true;
  const haystack = fields.filter(Boolean).join("\n").toLowerCase();
  return words.every(w => haystack.includes(w));
}

const isWorkThread = (t: Session, allowed?: ReadonlySet<string>) => isLiveThread(t) && (!allowed || allowed.has(t.project));

/** Live chats in a project (what the card's count shows). */
export const chatCount = (sessions: readonly Session[], projectId: string) => sessions.filter(t => t.project === projectId && isLiveThread(t)).length;
export const runningCount = (sessions: readonly Session[], projectId: string) => sessions.filter(t => t.project === projectId && isLiveThread(t) && homeRunState(t) === "running").length;

/** Pinned first, then running, then the rest; recency within each tier. */
export function orderStudioRecent<T extends Pick<Session, "id" | "updated" | "last_user_message_at"> & { status: string; pending?: unknown; pinned?: boolean }>(threads: readonly T[]): T[] {
  const tier = (t: T) => t.pinned ? 0 : homeRunState(t) === "running" ? 1 : 2;
  return [...threads].sort((a, b) => tier(a) - tier(b) || compareThreadRecency(a, b));
}

/**
 * Per-project card rows for the Studio: threads reordered pinned-first and trimmed to `limit`. With a query a project whose name
 * matches keeps all its threads; otherwise only matching threads show, and a project with no match is dropped.
 */
export function applyStudioQuery(entries: readonly HomeProject[], sessions: readonly Session[], query: string, limit: number): HomeProject[] {
  const q = query.trim(), out: HomeProject[] = [];
  for (const entry of entries) {
    const live = orderStudioRecent(sessions.filter(t => t.project === entry.project.id && isLiveThread(t)));
    if (!q || matchesQuery(q, entry.project.name)) { out.push({ ...entry, recent: live.slice(0, limit) }); continue; }
    const hits = live.filter(t => matchesQuery(q, t.title)), pending = entry.pending.filter(p => matchesQuery(q, p.title));
    if (hits.length || pending.length) out.push({ ...entry, recent: hits.slice(0, limit), pending });
  }
  return out;
}

export type OverviewSections = { pinned: Session[]; running: Session[]; recent: Session[] };
/** One cross-project feed: pinned ("following through"), then running now, then everything recent. A thread appears once. */
export function overviewSections(sessions: readonly Session[], allowed: ReadonlySet<string>, query = "", recentLimit = 15): OverviewSections {
  const live = sessions.filter(t => isWorkThread(t, allowed) && matchesQuery(query, t.title)).sort(compareThreadRecency);
  const pinned = live.filter(t => t.pinned);
  const running = live.filter(t => !t.pinned && homeRunState(t) === "running");
  const shown = new Set([...pinned, ...running].map(t => t.id));
  return { pinned, running, recent: live.filter(t => !shown.has(t.id)).slice(0, recentLimit) };
}

/** The always-visible radar: pinned and running threads across the visible projects, pinned+running first. */
export function radarThreads(sessions: readonly Session[], allowed: ReadonlySet<string>): Session[] {
  return orderStudioRecent(sessions.filter(t => isWorkThread(t, allowed) && (t.pinned || homeRunState(t) === "running")));
}

export type StudioGroup = { id: string; name: string | null; entries: HomeProject[] };
/** Entries grouped like the dashboard (Pinned, then each workspace, then Other); empty groups are dropped. */
export function groupStudioEntries(entries: readonly HomeProject[], workspaces: readonly Workspace[] | undefined): StudioGroup[] {
  const byId = new Map(entries.map(e => [e.project.id, e]));
  return dashboardProjectGroups({ projects: entries.map(e => e.project), workspaces })
    .map(g => ({ id: g.id, name: g.name, entries: g.projects.flatMap(p => byId.get(p.id) ?? []) }))
    .filter(g => g.entries.length > 0);
}
export const flattenStudioGroups = (groups: readonly StudioGroup[]) => groups.flatMap(g => g.entries);
/** The workspace a project card shows as its badge (first workspace that contains it), or null. */
export const workspaceNameFor = (projectId: string, workspaces: readonly Workspace[] | undefined): string | null => workspaces?.find(w => w.projects.includes(projectId))?.name ?? null;
/** Group id to hand `renderTile` as the card's workspace source (null for Pinned / Other). */
export const sourceOfGroup = (id: string): string | null => id === PINNED_GROUP_ID ? null : id || null;

const FAILED_RUN_STATES = ["failed", "error", "errored"];
/** True when an active schedule's most recent run failed (failures are shown loudly, first). */
export const scheduleLastRunFailed = (s: Schedule): boolean => { const last = lastRun(s); return scheduleStatus(s) === "active" && !!last && FAILED_RUN_STATES.includes(last.state); };
/** Overview "Scheduled" card order: failed last run first (newest failure on top), then the soonest next run, then paused / ended ones. */
export function orderSchedules(schedules: readonly Schedule[]): Schedule[] {
  const tier = (s: Schedule) => scheduleStatus(s) !== "active" ? 2 : scheduleLastRunFailed(s) ? 0 : 1;
  const next = (s: Schedule) => s.next_due > 0 ? s.next_due : Number.POSITIVE_INFINITY;
  return [...schedules].sort((a, b) => tier(a) - tier(b)
    || (tier(a) === 0 ? (lastRun(b)?.due ?? 0) - (lastRun(a)?.due ?? 0) : 0)
    || (next(a) === next(b) ? 0 : next(a) - next(b))
    || a.name.localeCompare(b.name));
}
