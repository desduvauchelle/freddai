import { orderHomeRecent } from '../desktop/home-state';
import { compareThreadRecency } from '../desktop/types';
import { dashboardProjectGroups, orderDashboardProjects, PINNED_GROUP_ID } from './dashboard-projects';
import type { CompanionProject, CompanionSnapshot } from './companion';
import { effortLabel, defaultSelection, type AgentSelection } from '../desktop/agent-selection';
import { assistantLabel, lastAssistantFor, modelPillLabel } from './native-home';
import type { Outgoing } from './outbox';
import { companionStatusRead, listableSnapshot } from './companion';
import { formatProjectName } from '../projectName';
import type { NativeStatsModel } from './native-stats';
import { nativeThread, nativeRunState, pendingThreads } from './native-threads';
import { scopedLiveBoards, type HomeBoardLink } from '../boards/home-boards';
import { pastRelativeTime } from '../boards/board-status';
import type { BoardMeta } from '../boards/boards-api';
import { ALL_SCOPE, resolveScope, scopeHomeSnapshot, scopeOptions, serializeScope, type HomeScope } from './home-scope';
import { clampThreadsPerProject, THREADS_PER_PROJECT_DEFAULT } from './home-options';

/** One board row on the native dashboard (same shape as the old global `boardLinks`). */
function dashboardBoardLinks(boards: readonly BoardMeta[], scope: Parameters<typeof scopedLiveBoards>[1], now: number): HomeBoardLink[] {
  return scopedLiveBoards(boards, scope).map(p => ({ id: p.id, title: p.title, updated: `Updated ${pastRelativeTime(p.updatedAt, now)}`, status: p.status }));
}

/** Resolution order: explicit selection, then the agent last used for this project, then the project default, then the first one. */
export function dashboardAssistantFor(project: CompanionProject, selected: string) {
  const last = lastAssistantFor(project);
  return project.assistants?.find(a => a.id === selected)
    ?? project.assistants?.find(a => a.id === last)
    ?? project.assistants?.find(a => a.id === project.resolvedAssistant) ?? project.assistants?.[0];
}
export function dashboardControlKey(project: CompanionProject, selected: string) {
  const assistant = dashboardAssistantFor(project, selected);
  return `new:${project.id}:${assistant?.id || ''}:${assistant?.provider || project.provider || ''}`;
}
/** The Commander cluster for the native dashboard. Counts come from the snapshot (threads Commander started are not linkable there), so MobileApp overrides these with the Mac's commander_state when it has it. */
function commanderModel(snapshot: CompanionSnapshot) {
  const project = snapshot.projects.find(p => p.kind === 'commander');
  if (!project) return null;
  const threads = snapshot.threads.filter(t => t.project === project.id);
  // The Mac's default is "Master Chief"; older hosts still report "Commander-in-Chief". Display only, ids are untouched.
  const name = /^commander(-in-chief)?$/i.test(project.name.trim()) ? 'Master Chief' : project.name;
  return { sending: false, id: project.id, name, needsYou: 0, running: threads.filter(t => nativeRunState(t) === 'running').length, doneToday: 0 };
}
/**
 * Folds the Mac's commander_state into the dashboard cluster. `running` / `doneToday` come from the Mac. `needsYou` is a key native still decodes, but it is
 * ALWAYS 0: there is no aggregated "needs you" count anywhere (a thread waiting on a permission prompt is an ordinary thread with its own status).
 */
export function withCommanderState<M extends { commander: { needsYou: number; running: number; doneToday: number } | null }>(
  model: M, status: { running?: number; done_today?: number } | undefined): M['commander'] {
  if (!model.commander) return model.commander;
  return { ...model.commander, needsYou: 0, running: status?.running ?? model.commander.running, doneToday: status?.done_today ?? model.commander.doneToday };
}
export const RECENT_THREADS_LIMIT = 6;
/** Running and waiting threads (always listed, so nothing waiting on a permission prompt is stranded) plus the newest others across all non-commander projects. project is always one the dashboard "thread" action can resolve. */
export function recentThreads(snapshot: CompanionSnapshot, read: Record<string, number>, pinnedOnly = false) {
  const projects = new Map(snapshot.projects.filter(p => p.kind !== 'commander').map(p => [p.id, p]));
  const live = snapshot.threads
    .filter(t => projects.has(t.project) && !['archived', 'deleted'].includes(t.status))
    .sort(compareThreadRecency);
  const list = pinnedOnly ? live.filter(t => t.pinned) : [
    ...live.filter(t => ['running', 'waiting'].includes(nativeRunState(t))),
    ...live.filter(t => !t.pinned && !['running', 'waiting'].includes(nativeRunState(t))).slice(0, RECENT_THREADS_LIMIT),
  ];
  return list
    .map(t => ({ ...nativeThread(t, companionStatusRead(snapshot, read)), project: t.project, projectName: formatProjectName(projects.get(t.project)!.name, snapshot.threadList?.projectNameUppercase) }));
}
export function buildDashboardModel(full: CompanionSnapshot, connected: boolean, selected: string,
  controls: Record<string, { selection: AgentSelection }>, busy: boolean, now = Date.now(), expanded = false, read: Record<string, number> = {}, outbox: Outgoing[] = [], showHiddenProjects = false, boards: readonly BoardMeta[] = [], threadsPerProject = THREADS_PER_PROJECT_DEFAULT, homeScope: HomeScope = ALL_SCOPE) {
  const perProject = clampThreadsPerProject(threadsPerProject);
  // The scope narrows everything on the page (cards, Recent, counts) but not the task agent/model picker, which stays global.
  const scopable = full.projects.filter(p => !p.kind && (showHiddenProjects || !p.dashboard_hidden));
  const scope = resolveScope(homeScope, scopable, full.workspaces);
  const everything = listableSnapshot(full);
  full = scopeHomeSnapshot(full, scope, scopable);
  // Legacy Scout threads and manager projects/threads are hidden from per-project counts and recents.
  const listable = listableSnapshot(full);
  // Same order as the desktop dashboard (saved drag order, then thread recency); the native client keeps it as sent.
  const snapshot = { ...listable, projects: orderDashboardProjects(listable.projects, listable.threads.filter(t => t.status !== 'archived'), full.threadList?.projectOrder) };
  const midnight = new Date(now); midnight.setHours(0, 0, 0, 0);
  const controlProject = orderDashboardProjects(everything.projects, everything.threads.filter(t => t.status !== 'archived'), full.threadList?.projectOrder).find(p => p.kind !== 'commander' && (!selected || p.assistants?.some(a => a.id === selected)));
  const controlAssistant = controlProject ? dashboardAssistantFor(controlProject, selected) : undefined;
  const selection = controlProject ? controls[dashboardControlKey(controlProject, selected)]?.selection ?? defaultSelection : defaultSelection;
  const provider = controlAssistant?.provider ?? controlProject?.provider;
  /** `{ boards }` for a real workspace group that has live boards; nothing otherwise (keeps the group shape unchanged for older callers). */
  const workspaceBoards = (id: string) => { const list = id && id !== PINNED_GROUP_ID ? dashboardBoardLinks(boards, { kind: 'workspace', id }, now) : []; return list.length ? { boards: list } : {}; };
  return {
    workspaces: (everything.workspaces ?? []).map(w => ({ id: w.id, name: w.name })),
    /** The page's workspace/project filter: `selected` is `all` | `ws:<id>` | `project:<id>`; native draws the menu and answers with the `scope` action. */
    scope: { selected: serializeScope(scope), options: scopeOptions(scopable, everything.workspaces) },
    showHiddenProjects,
    /** Per-device view options; native renders the menu from these and emits `toggle-hidden` / `set-threads-per-project`. */
    viewOptions: { threadsPerProject: perProject, showHidden: showHiddenProjects },
    model: modelPillLabel(provider, { ...selection, effort: 'default', speed: undefined }, []),
    difficulty: modelPillLabel(provider, selection, []),
    hasControls: !!provider,
    stats: undefined as NativeStatsModel | undefined, workspace: null as string | null, summaries: [] as NativeSummary[], schedules: false, scout: false, boards: false, boardsFailed: 0, showAndTell: false, message: '',
    /** Global boards shown as rows between the Office and the project list; MobileApp fills them from the Boards list. */
    boardLinks: dashboardBoardLinks(boards, 'global', now), boardsError: '',
    /** Same list as `boardLinks` under its scoped name (older native builds read `boardLinks`). Workspace boards ride on `projectGroups[].boards`, project boards on `projects[].boards`. */
    globalBoards: dashboardBoardLinks(boards, 'global', now),
    connected, busy, expanded, workspaceHeight: 240, agent: controlAssistant ? assistantLabel(controlAssistant) : 'Choose provider',
    commander: commanderModel(snapshot),
    /** Kept for older native builds that decode it; always empty (no aggregate tray). Waiting threads ride in `recentThreads` like running ones. */
    needsYou: [] as ReturnType<typeof recentThreads>,
    /** Running and waiting threads plus the latest conversations across projects (max RECENT_THREADS_LIMIT). Empty when none. */
    recentThreads: recentThreads(snapshot, read, false), pinnedThreads: recentThreads(snapshot, read, true),
    projectGroups: dashboardProjectGroups({ ...snapshot, projects: snapshot.projects.filter(p => showHiddenProjects || !p.dashboard_hidden) }).map(group => ({ ...group, projects: group.projects.map(project => project.id),
      /** Boards of a real workspace (not the Pinned or Other-projects groups), shown under its heading. */
      ...workspaceBoards(group.id) })),
    projects: snapshot.projects.filter(p => p.kind !== 'commander' && (showHiddenProjects || !p.dashboard_hidden)).map(project => {
      const assistant = dashboardAssistantFor(project, selected), provider = assistant?.provider || project.provider;
      const threads = snapshot.threads.filter(t => t.project === project.id);
      const working = threads.filter(t => nativeRunState(t) === 'running').length;
      const done = threads.filter(t => t.status === 'done' && !t.pending && t.updated >= midnight.getTime()).length;
      const failed = threads.filter(t => nativeRunState(t) === 'failed' && t.updated >= midnight.getTime()).length;
      const ids = new Set(snapshot.threads.map(t => t.id));
      // Native never reads a pending row's `updatedAt`; the wall clock in it made every render a new model (and a full native rebuild).
      const pending = pendingThreads(project.id, outbox, ids, connected, now).map(t => ({ ...t, updatedAt: 0 }));
      return { hidden: !!project.dashboard_hidden, pinned: !!project.dashboard_pinned, id: project.id, name: formatProjectName(project.name, snapshot.threadList?.projectNameUppercase), color: project.color, assistant: assistant?.id || '',
        canStart: project.canStart && (!project.assistants || !!assistant),
        /** Always 0: no aggregate "needs you" dot on the Manager button. Kept because older native builds decode it. */
        managerWaiting: 0,
        activity: `${working} working · ${done} done today · ${failed} failed today`,
        recent: [...pending, ...orderHomeRecent(threads.filter(t => !['archived', 'deleted'].includes(t.status))).map(t => nativeThread(t, companionStatusRead(snapshot, read)))].slice(0, perProject),
        model: provider ? modelPillLabel(provider, controls[dashboardControlKey(project, selected)]?.selection ?? defaultSelection, []) : '',
        /** Boards scoped to this project, shown in its card footer. */
        boards: dashboardBoardLinks(boards, { kind: 'project', id: project.id }, now),
      };
    }),
  };
}
export type NativeDashboardModel = ReturnType<typeof buildDashboardModel>;
export type DashboardAction = { action: string; value?: number; workspace?: string; project?: string; assistant?: string; path?: string; send?: boolean; thread?: string; /** `scope` action: the chosen `all` | `ws:<id>` | `project:<id>`. */ scopeId?: string };

export type NativeSummary = { date: string; label: string; text: string; action: string | null; busy: boolean };
