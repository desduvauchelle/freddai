import { ComposerAgentPicker } from './ComposerAgentPicker';
import { isManagerProject } from "../chiefProjects";
import { ProjectGitActions } from "./ProjectGitActions";
import { ProjectRevealAction } from "./ProjectRevealAction";
import type { GitClient } from "./git-actions";
import { ProjectWorkspaceActions, removeFromWorkspaceRequest } from "./ProjectWorkspaceActions";
import { ProjectTile } from "./ProjectTile";
import { useCompletionPing } from "./useCompletionPing";
import { PINNED_GROUP_ID } from "../mobile/dashboard-projects";
import { agentDisplayName } from "./types";
import { ShowAndTellButton } from "./show-and-tell/ShowAndTellButton";
import { canShowAndTell } from "./show-and-tell/showAndTell";
import { defaultSelection, type AgentSelection } from "./agent-selection";
import { Briefcase, Camera, Plus } from "lucide-react";
import { memo, useEffect, useMemo, useRef, useState, type ComponentProps, type MutableRefObject, type ReactNode, type Ref } from "react";
import { looseEqual, useStableList, useStableSet } from "./homeTileEqual";
import { Button } from "@freddai/ui/components/button";
import { useShownHiddenGroups } from "./hidden-projects";
import { useHomeColumns } from "./home-columns";
import { useRecentLimit, useShowHiddenProjects } from "./home-view-options";
import { MicButton, VoiceNotice } from "./VoiceControls";
import { burstConfettiAt } from "../motion/particles";
import { threadListStatus, compareThreadRecency, type Account, type Project, type Schedule, type Session, type Workspace } from "./types";
import type { HomeLaunchPlan } from "./home-launch";
import { homeRunState, isLiveThread, orderHomeRecent } from "./home-state";
import { StudioHome, type StudioScope } from "./StudioHome";
import type { StudioView } from "./studio-home";
import { OfficeSwitch } from "../officeShared";
import { BoardChips } from "../boards/BoardChips";
import { scopedLiveBoards } from "../boards/home-boards";
import type { BoardMeta, BoardsClient } from "../boards/boards-api";
import type { BoardsFilter } from "../boards/BoardsHub";
import { CommanderCluster } from "./commander/CommanderCluster";
import { ChiefWorkSheet } from "./commander/ChiefWorkSheet";
import { ProjectSheet } from "./ProjectSheet";
import { ScheduleSheet } from "./ScheduleSheet";
import type { DropPosition } from "./workspace-order";
import "./home.css";
import { OfficeOrder } from "../office/OfficeOrder";
export { homeRunState } from "./home-state";

const isLive = (t: Session) => isLiveThread(t);
export const startOfLocalDay = (now: number) => { const d = new Date(now); return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime(); };

export type HomeProject = { project: Project; working: number; done: number; failed: number; lastActivity: number; latest: string | null; recent: Session[]; pending: HomeRecent[] };

/** All configured projects in saved order; activity updates change counters only. */
export type PendingLaunch = { id: string; project: string; title: string; /** Set once the host returned the thread id, so the row can be deduped against `sessions`. */ threadId?: string; failed?: string };
export type HomeRecent = { id: string; title: string; status: string; error?: string };
export const pendingTitle = (prompt: string) => { const line = prompt.trim().split("\n")[0]; return line.length > 60 ? `${line.slice(0, 59)}…` : line; };

export function homeProjects(sessions: readonly Session[], projects: readonly Project[], now: number, pending: readonly PendingLaunch[] = [], limit = 3): HomeProject[] {
  const midnight = startOfLocalDay(now), rows: HomeProject[] = [];
  for (const project of projects) {
    if (project.kind === "commander" || isManagerProject(project)) continue;
    const mine = sessions.filter(t => t.project === project.id && isLive(t));
    const sorted = [...mine].sort(compareThreadRecency);
    const today = mine.filter(t => t.updated >= midnight);
    rows.push({
      project,
      working: mine.filter(t => homeRunState(t) === "running").length,
      failed: mine.filter(t => homeRunState(t) === "failed" && t.updated >= midnight).length,
      done: today.filter(t => t.status === "done" && !t.pending).length,
      lastActivity: Math.max(0, ...today.map(t => t.updated)),
      latest: sorted[0]?.id ?? null,
      recent: orderHomeRecent(sorted).slice(0, limit),
      pending: pending.filter(p => p.project === project.id && !(p.threadId && sessions.some(t => t.id === p.threadId)))
        .map(p => ({ id: `pending:${p.id}`, title: p.title, status: p.failed ? "failed" : "sending", error: p.failed })),
    });
  }
  return rows;
}

export type HomeViewProps = {
  /** Set while there is nothing to show yet: `"loading"` until the first host answer, or the failure with a Retry. Home then says so instead of "No projects yet". */
  loadState?: "loading" | { error: string; onRetry: () => void };
  /** Dev server menu entries and status dot per project tile (desktop only). */
  projectServer?: { actions: (project: Project, menu: "context" | "dropdown") => ReactNode; indicator: (project: Project) => ReactNode };
  onOpenProjectSettings?: (projectId: string) => void;
  onSetProjectHidden?: (project: string, hidden: boolean) => void;
  /** Pin or unpin a project into the Pinned group above all workspaces. May return a promise resolving to false on failure so a follow-up move is skipped. */
  onSetProjectPinned?: (project: string, pinned: boolean) => void | Promise<boolean | void>;
  modelConfiguration?: import("./model-levels").ModelConfiguration;
  projectNameUppercase?: boolean;
  homeAccount?: string;
  onHomeAccount?: (account: string) => void;
  /** When set, the dashboard model picker renders into this element (the app header) instead of the dashboard filter row. null = header slot not mounted yet. */
  modelPickerSlot?: HTMLElement | null;
  native?: boolean;
  homeSelections?: Record<string, AgentSelection>;
  onHomeSelection?: (account: string, selection: AgentSelection) => void;
  sessions: Session[];
  queuedThreadIds?: ReadonlySet<string>;
  read?: Record<string, number>;
  projects: Project[];
  workspaces?: Workspace[];
  accounts: Account[];
  /** Drop into another workspace (null = "Other projects", i.e. no workspace), next to `position.targetProjectId` when given. */
  onMoveProjectToWorkspace?: (projectId: string, workspaceId: string | null, position?: DropPosition, source?: string | null) => void;
  /** Injectable clock for tests; defaults to Date.now(). */
  now?: number;
  /** False in the browser preview or while a launch is already in flight. */
  canCreate: boolean;
  onOpenThread: (id: string) => void;
  /** Studio: asks the dashboard to slide Master Chief's work sheet open on a tab (titlebar bell / Master Chief button). `seq` makes repeat requests distinct. */
  chiefRequest?: { seq: number } | null;
  /** Pin/unpin a thread from the dashboard cards and the project sheet. */
  onTogglePin?: (id: string, pinned: boolean) => void;
  /** Items for the right-click menu of a thread row on a project card; without it the project menu shows. */
  threadMenu?: (id: string) => ReactNode;
  /** Navigates the main pane to the thread ('Open full page'); defaults to onOpenThread. */
  onOpenThreadAsPage?: (id: string) => void;
  /** Launches in flight (not yet in `sessions`); shown as "Sending…" rows on their project card. */
  pendingLaunches?: readonly PendingLaunch[];
  onAddProject: () => void;
  /** Opens the full project-scoped composer without starting a thread. */
  onNewThread?: (projectId: string) => void;
  /** Project card a Finder file drag is currently hovering (highlighted as the drop target). */
  fileDropProject?: string | null;
  /** Opens a project's Manager (same handler as the sidebar button). Omitted where managers are unavailable; never offered for Master Chief. */
  onOpenManager?: (projectId: string) => void;
  /** True when that project's manager has something waiting on the user (the sidebar button's attention dot). */
  managerWaiting?: (projectId: string) => boolean;
  /** Creates and starts a thread through the same launch path as the New thread composer. */
  onCreateThread: (projectId: string, prompt: string, agent?: string) => Promise<string | void>;
  /** Resolves the agent a new thread in this project will use (shared with the launch itself). */
  resolveLaunch: (projectId: string, account?: string) => HomeLaunchPlan;
  onRespond: (thread: Session, allow: boolean, answers: Record<string, unknown>, scope?: "session") => Promise<unknown>;
  /** Optional scheduled work, shown at the Office clock shrine. */
  schedules?: Schedule[];
  /** Studio Overview: renders one scheduled task (card, history, run now, pause, edit) inside the dashboard's right-side sheet. */
  renderSchedule?: (schedule: Schedule, close: () => void) => ReactNode;
  /** Renders one project's scheduled tasks list in a sheet opened from the project card menu. */
  renderProjectSchedules?: (projectId: string, close: () => void) => ReactNode;
  /** Master Chief presence above the project list; omitted when unavailable. */
  /** Renders one thread live inside the project sheet; without it a row click opens the thread in the main view. */
  renderThread?: (id: string, navigation: { onClose: () => void; onOpenThread: (id: string) => void; /** True for the dashboard's embedded Master Chief side chat (not the project sheet). */ sideChat?: boolean }) => ReactNode;
  /** Called while a thread is visible in the project sheet so the host can mark it read. */
  onThreadViewed?: (thread: Session) => void;
  /** Threads whose transcript the project sheet renders: the host only sends messages for watched threads,
   * so a thread left out shows as an empty conversation. */
  onWatchThreads?: (ids: string[]) => void;
  /** The visible project sheet is distinct from the background transcripts we watch. */
  onSheetFocus?: (sheet: { project: string; thread: string | null } | null) => void;
  /** Desktop only: the sidebar's git actions (Git history, Commit & push) in each card's menu. */
  git?: { client: Pick<GitClient, "status">; onShip: (project: string) => void; onOpenHistory: (project: string) => void };
  /** Agent-built boards: global ones between the office and the projects, workspace ones under the workspace name, project ones in the card footer. Absent where Boards are unavailable. */
  boards?: { boards: readonly BoardMeta[]; onOpen: (id: string) => void; onOpenHub: (filter?: BoardsFilter) => void; /** With both, boards pinned to Home render as live widgets. */ client?: BoardsClient; onChanged?: () => void | Promise<void> };
  /** The Mac's background host is an older build that does not know Boards: show a notice where the global strip would be. */
  boardsUnavailable?: boolean;
  /** Dashboard view (By project, Overview, Scout) when the host owns it; HomeView keeps its own persisted choice otherwise. */
  studioView?: StudioView;
  onStudioView?: (view: StudioView) => void;
  /** Receives the element the host's single Scout instance is moved into while the Scout tab is selected. */
  scoutSlotRef?: Ref<HTMLDivElement>;
  commander?: { onOpen: () => void; /** Starts or returns to the voice call with Master Chief (native only). */ onCall?: () => void; callActive?: boolean; onSend: (text: string) => Promise<void>; };
};

/** What a tile shows for its recent threads; also what decides whether a tile must re-render when sessions change. */
function tileRecent(entry: HomeProject, recentLimit: number, read: Record<string, number>, justCompleted?: ReadonlyMap<string, number>) {
  return [...entry.pending, ...entry.recent.slice(0, recentLimit).map(thread => ({ id: thread.id, title: thread.title, status: threadListStatus(thread, read), celebrate: justCompleted?.has(thread.id), pinned: !!thread.pinned }))];
}

type TileProps = Parameters<typeof TileView>[0];
/** A tile re-renders only when its data changes. Function props are ignored (HomeView forwards them to the latest host callbacks); `deps` carries what its menu closures read at render time. */
function tileEqual(a: TileProps, b: TileProps) {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]) as Set<keyof TileProps>;
  for (const key of keys) {
    if (key === "read" || key === "justCompleted" || key === "recentLimit" || key === "entry") continue;
    if (!looseEqual(a[key], b[key])) return false;
  }
  const x = a.entry, y = b.entry;
  if (!looseEqual(x.project, y.project) || x.working !== y.working || x.done !== y.done || x.failed !== y.failed || x.lastActivity !== y.lastActivity || x.latest !== y.latest) return false;
  const recentA = x.recent.slice(0, a.recentLimit), recentB = y.recent.slice(0, b.recentLimit);
  if (recentA.length !== recentB.length || recentA.some((t, i) => t.updated !== recentB[i]!.updated)) return false;
  return looseEqual(tileRecent(x, a.recentLimit, a.read, a.justCompleted), tileRecent(y, b.recentLimit, b.read, b.justCompleted));
}

function TileView({ headerExtra, footer, onOpenManager, onOpenSchedules, scheduleCount, managerWaiting, showAndTell, serverActions, serverIndicator, gitActions, revealActions, entry, canCreate, plan, onToggle, onCreate, onOpen, onOpenThread, read, uppercase, onSetHidden, onSetPinned, workspaceActions, removeFromWorkspace, onOpenProjectSettings, recentLimit, justCompleted, onTogglePin, threadMenu, children }: {
  children?: ReactNode;
  /** Data the menu callbacks read when the card renders (workspaces, boards, menus built by the host); compared by content. */
  deps?: readonly unknown[];
  revealActions?: ComponentProps<typeof ProjectTile>["revealActions"];
  headerExtra?: ReactNode;
  threadMenu?: (id: string) => ReactNode;
  /** Rendered at the bottom of the card (the project's board links). */
  footer?: ReactNode;
  removeFromWorkspace?: ComponentProps<typeof ProjectTile>["removeFromWorkspace"];
  onOpenManager?: () => void;
  onOpenSchedules?: () => void;
  scheduleCount?: number;
  managerWaiting?: boolean;
  /** Shows the card camera, which opens a Record Entire Screen / Zone / App show and tell scoped to this project (native desktop only). */
  showAndTell?: boolean;
  onTogglePin?: (id: string, pinned: boolean) => void;
  onOpenProjectSettings?: () => void;
  serverActions?: (menu: "context" | "dropdown") => ReactNode;
  serverIndicator?: ReactNode;
  justCompleted?: ReadonlyMap<string, number>;
  recentLimit: number;
  workspaceActions?: (menu: "context" | "dropdown") => ReactNode;
  gitActions?: (menu: "context" | "dropdown") => ReactNode;
  onSetHidden?: (hidden: boolean) => void;
  onSetPinned?: (pinned: boolean) => void;
  uppercase?: boolean;
  /** Experimental thread to-do card on: recent thread rows get a one-line status. */
  read: Record<string, number>; entry: HomeProject; canCreate: boolean; plan: HomeLaunchPlan; onToggle: () => void; onCreate: (prompt: string) => Promise<string | void>; onOpen: () => void; onOpenThread: (id: string) => void;
}) {
  const { project } = entry;
  const [error, setError] = useState("");
  // Voice: the transcript becomes the first message of a new thread in this project (same path as the typed prompt).
  const [micUsed, setMicUsed] = useState(false), [dictating, setDictating] = useState(false), [armed, setArmed] = useState(false);
  async function dictate(transcript: string, button?: HTMLElement) {
    setError("");
    if (!plan.ok) { setError(plan.reason); return; }
    if (button) burstConfettiAt(button); // dashboard mic sends directly: every voice send pops
    setDictating(true);
    try { await onCreate(transcript); setArmed(false); }
    catch (err) { setError(err instanceof Error ? err.message : String(err)); }
    finally { setDictating(false); }
  }
  return <ProjectTile headerExtra={headerExtra} footer={footer} onOpenManager={onOpenManager} onOpenSchedules={onOpenSchedules} scheduleCount={scheduleCount} managerWaiting={managerWaiting} serverActions={serverActions} serverIndicator={serverIndicator} gitActions={gitActions} revealActions={revealActions} workspaceActions={workspaceActions} removeFromWorkspace={removeFromWorkspace} onOpenProjectSettings={onOpenProjectSettings} onSetHidden={onSetHidden} onSetPinned={onSetPinned} uppercase={uppercase} project={project} hasThreads={!!entry.latest}
    onTogglePin={onTogglePin} threadMenu={threadMenu} recent={tileRecent(entry, recentLimit, read, justCompleted)}
    onOpen={onOpen} onOpenThread={id => { if (!id.startsWith("pending:")) onOpenThread(id); }} actions={      <div className="home-tile-actions" onPointerDownCapture={() => { setMicUsed(true); setArmed(true); }}>
        {onOpenManager && <Button type="button" variant="ghost" size="icon" className="home-tile-manager" aria-label="Manager" title={managerWaiting ? "Manager: a thread is waiting for an answer" : "Manager"}
          data-waiting={managerWaiting || undefined} onClick={onOpenManager}>
          <Briefcase size={14} />
        </Button>}
        <Button type="button" variant="ghost" size="icon" className="home-tile-add" aria-label={`New thread in ${project.name}`}
          title="New thread" disabled={!canCreate} onClick={onToggle}>
          <Plus size={14} />
        </Button>
        {showAndTell && !canCreate ? <Button type="button" variant="ghost" size="icon" className="home-tile-grab" aria-label={`Show and tell for ${project.name}`} disabled><Camera size={14} aria-hidden="true" /></Button>
          : showAndTell && <ShowAndTellButton origin={{ project: project.id }} className="home-tile-grab" label={`Show and tell for ${project.name}`} icon={Camera} iconSize={14} itemLabels={{ screen: "Record Entire Screen", zone: "Record Zone", app: "Record App" }} />}
        <MicButton target={false} variant="ghost" onText={(t, button) => void dictate(t, button)} />
      </div>}>
    {micUsed && <VoiceNotice target />}
    {(armed || dictating) && !plan.ok && !error && <p role="alert" className="inline-error home-tile-error">{plan.reason}</p>}
    {error && <p role="alert" className="inline-error home-tile-error">{error}</p>}
    {children}
  </ProjectTile>;
}
const Tile = memo(TileView, tileEqual);

const groupKey = (id: string) => id === PINNED_GROUP_ID ? "pinned" : id ? `workspace:${id}` : "other";

/**
 * Keeps the props that the host rebuilds on every render (filtered copies of sessions / projects, a fresh Set) at the same identity while their content is unchanged,
 * and hands the inner view a ref to the latest props so the tile callbacks can forward to them without changing identity.
 */
export function HomeView(props: HomeViewProps) {
  const stable: HomeViewProps = { ...props, sessions: useStableList(props.sessions), projects: useStableList(props.projects), accounts: useStableList(props.accounts), schedules: useStableList(props.schedules), workspaces: useStableList(props.workspaces), queuedThreadIds: useStableSet(props.queuedThreadIds) };
  const live = useRef(stable);
  live.current = stable;
  return <HomeViewInner {...stable} live={live} />;
}

function HomeViewInner({ live, loadState, modelPickerSlot, studioView, onStudioView, scoutSlotRef, chiefRequest, boards, boardsUnavailable, projectServer, git, onSetProjectHidden, onSetProjectPinned, onOpenProjectSettings, sessions, queuedThreadIds, read = {}, projects, workspaces, accounts, now, canCreate, onOpenThread, onTogglePin, threadMenu, onOpenThreadAsPage, pendingLaunches, onAddProject, onNewThread, fileDropProject, onOpenManager, managerWaiting, onCreateThread, resolveLaunch, onRespond, schedules, renderSchedule, renderProjectSchedules, native = false, homeSelections = {}, onHomeSelection, commander, renderThread, onThreadViewed, onWatchThreads, onSheetFocus, onMoveProjectToWorkspace, homeAccount = "", onHomeAccount, projectNameUppercase = false, modelConfiguration }: HomeViewProps & { live: MutableRefObject<HomeViewProps> }) {
  const clock = now ?? Date.now();
  // Only the day matters to the per-project counters, so the tiles do not rebuild on every render just because the clock moved.
  const day = startOfLocalDay(clock);
  const justCompleted = useCompletionPing(sessions);
  const [showHiddenProjects, setShowHiddenProjects] = useShowHiddenProjects();
  const recentOnly = !showHiddenProjects;
  const [shownHidden] = useShownHiddenGroups();
  const [recentLimit] = useRecentLimit();
  const [columns] = useHomeColumns();
  const setRecent = (recent: boolean) => setShowHiddenProjects(!recent);
  // Hidden projects stay in `projects` (and therefore in the persisted order); only the rendered tiles are filtered.
  const workplaceProjects = useMemo(() => projects.filter(p => p.kind !== "commander" && !isManagerProject(p)), [projects]);
  // A hidden project stays loaded when some workspace's eye is on; each group still decides at render time whether to show its card.
  const shownWorkspaceProjects = useMemo(() => new Set((workspaces ?? []).filter(w => shownHidden.includes(groupKey(w.id))).flatMap(w => w.projects)), [workspaces, shownHidden]);
  const visibleWorkplace = useMemo(() => recentOnly ? workplaceProjects.filter(p => !p.dashboard_hidden || shownWorkspaceProjects.has(p.id)) : workplaceProjects, [recentOnly, workplaceProjects, shownWorkspaceProjects, sessions, schedules, day]);
  const visibleProjects = useMemo(() => { const keep = new Set(visibleWorkplace.map(p => p.id)); return projects.filter(p => p.kind === "commander" || keep.has(p.id)); }, [projects, visibleWorkplace]);
  const hiddenCount = workplaceProjects.filter(p => p.dashboard_hidden).length;
  const tiles = useMemo(() => homeProjects(sessions, visibleProjects, day, pendingLaunches, recentLimit), [sessions, visibleProjects, day, pendingLaunches, recentLimit]);
  const allEntries = useMemo(() => homeProjects(sessions, projects, day, pendingLaunches, 0), [sessions, projects, day, pendingLaunches]);
  const entries = new Map(tiles.map(entry => [entry.project.id, entry]));
  const launchAccounts = accounts.filter(account => projects.some(project => { if (project.kind === "commander") return false; const plan = resolveLaunch(project.id); return plan.ok && plan.account === account.id; }));
  const selectedAccount = accounts.find(account => account.id === homeAccount);
  const modelAccounts = selectedAccount ? [selectedAccount] : launchAccounts.slice(0, 1);
  // Project sheet state is local so the dashboard behind it stays mounted and untouched.
  const [sheet, setSheet] = useState<{ project: string; thread: string | null } | null>(null);
  // Studio: Master Chief's work (running / done) opens as a right-side overlay instead of navigating away.
  const [chiefOpen, setChiefOpen] = useState(false);
  const [schedulesFor, setSchedulesFor] = useState<string | null>(null);
  const [seenChiefRequest, setSeenChiefRequest] = useState(chiefRequest?.seq ?? 0);
  if (chiefRequest && chiefRequest.seq !== seenChiefRequest) { setSeenChiefRequest(chiefRequest.seq); setChiefOpen(true); }
  const sheetThread = sheet?.thread ? sessions.find(t => t.id === sheet.thread) : undefined;
  useEffect(() => { if (sheetThread && onThreadViewed) onThreadViewed(sheetThread); }, [sheetThread?.id, sheetThread?.status, sheetThread?.updated]); // eslint-disable-line react-hooks/exhaustive-deps
  const watchedSheetThread = renderThread && sheet?.thread ? sheet.thread : null;
  // Studio's inline Master Chief pane needs its transcript in the snapshot scope too, or the host sends it empty ("conversation did not load").
  const [chiefThread, setChiefThread] = useState<string | null>(null);
  useEffect(() => {
    if (!onWatchThreads) return;
    onWatchThreads([watchedSheetThread, chiefThread].filter((id): id is string => !!id));
    return () => onWatchThreads([]);
  }, [watchedSheetThread, chiefThread, onWatchThreads]);
  const sheetEntry = sheet ? entries.get(sheet.project) : undefined;
  const visibleSheet = sheetEntry ? sheet : null;
  useEffect(() => {
    onSheetFocus?.(visibleSheet);
    return () => onSheetFocus?.(null);
  }, [visibleSheet, onSheetFocus]);
  const sheetSessions = useMemo(() => sheet ? sessions.filter(t => t.project === sheet.project && isLive(t)).sort(compareThreadRecency) : [], [sessions, sheet?.project]);
  const projectName = (id: string) => projects.find(p => p.id === id)?.name ?? id;

  /** A thread picked in Master Chief's sheet opens in the project sheet over the dashboard; threads outside the dashboard fall back to the host (whose thread sheet also slides over it). */
  const openInSheet = (id: string) => {
    const t = sessions.find(x => x.id === id);
    if (renderThread && t && entries.has(t.project)) { setChiefOpen(false); setSheet({ project: t.project, thread: id }); } else onOpenThread(id);
  };
    const renderTile = (entry: HomeProject, source: string | null = null, extra?: ReactNode, headerExtra?: ReactNode, options?: { hideManager?: boolean }) => {
      const pinnedCard = !!entry.project.dashboard_pinned, id = entry.project.id, host = () => live.current;
      const serverMenus = projectServer ? [projectServer.actions(entry.project, "context"), projectServer.actions(entry.project, "dropdown")] : undefined;
      const canMove = !!onMoveProjectToWorkspace && !pinnedCard;
      return <Tile headerExtra={headerExtra} footer={boards && <BoardChips variant="footer" label={`Boards in ${entry.project.name}`} boards={scopedLiveBoards(boards.boards, { kind: "project", id }, { excludePinned: !!boards.client })} onOpen={boardId => host().boards?.onOpen(boardId)} onShowAll={() => host().boards?.onOpenHub({ kind: "project", id })} />}
        deps={[workspaces, serverMenus]}
        onOpenManager={onOpenManager && !options?.hideManager ? () => host().onOpenManager?.(id) : undefined} onOpenSchedules={renderProjectSchedules ? () => setSchedulesFor(id) : undefined} scheduleCount={renderProjectSchedules ? (schedules ?? []).filter(s => s.project === id).length : undefined} managerWaiting={managerWaiting?.(id)} showAndTell={canShowAndTell(native)} onTogglePin={onTogglePin && ((thread, pinned) => host().onTogglePin?.(thread, pinned))} threadMenu={threadMenu && (thread => host().threadMenu?.(thread) ?? null)} serverActions={projectServer && (menu => host().projectServer?.actions(entry.project, menu))} serverIndicator={projectServer?.indicator(entry.project)} gitActions={git && native && entry.project.path ? (menu => { const g = host().git; return g ? <ProjectGitActions menu={menu} projectId={id} path={entry.project.path} client={g.client} onShip={g.onShip} onOpenHistory={g.onOpenHistory} /> : null; }) : undefined} revealActions={native ? (menu => <ProjectRevealAction menu={menu} project={entry.project} />) : undefined} onOpenProjectSettings={onOpenProjectSettings ? () => host().onOpenProjectSettings?.(id) : undefined} workspaceActions={canMove ? (menu => <ProjectWorkspaceActions menu={menu} workspaces={host().workspaces ?? []} source={source} onMove={target => host().onMoveProjectToWorkspace?.(id, target, undefined, source)} />) : undefined} removeFromWorkspace={canMove ? removeFromWorkspaceRequest(entry.project, source, workspaces ?? [], () => host().onMoveProjectToWorkspace?.(id, null, undefined, source)) : undefined} onSetPinned={onSetProjectPinned ? pinned => { void host().onSetProjectPinned?.(id, pinned); } : undefined} onSetHidden={onSetProjectHidden ? hidden => host().onSetProjectHidden?.(id, hidden) : undefined} uppercase={projectNameUppercase} read={read} recentLimit={recentLimit} justCompleted={justCompleted} entry={entry} canCreate={canCreate} plan={resolveLaunch(id)}
        onToggle={() => host().onNewThread?.(id)}
        onOpenThread={threadId => host().onOpenThread(threadId)} onCreate={prompt => host().onCreateThread(id, prompt)} onOpen={() => setSheet({ project: id, thread: null })}>{extra}</Tile>;
    };

  const office = (scope: StudioScope) => {
    const ids = scope.projectIds, officeSessions = ids ? sessions.filter(t => ids.has(t.project)) : sessions, officeProjects = ids ? projects.filter(p => ids.has(p.id)) : projects, officeSchedules = ids ? schedules?.filter(s => ids.has(s.project)) : schedules, officeWorkspaces = ids ? workspaces?.map(w => ({ ...w, projects: w.projects.filter(id => ids.has(id)) })).filter(w => w.projects.length) : workspaces;
    return <OfficeSwitch fitStage projectNameUppercase={projectNameUppercase} onOpenCommander={commander ? () => setChiefOpen(true) : undefined} renderTaskControls={(project, onListening) => <><OfficeOrder key={project} disabled={!canCreate || !resolveLaunch(project).ok}
      onSend={text => onCreateThread(project, text)} renderMic={(onText, disabled) => <><MicButton target={false} disabled={disabled} onListening={onListening} label={`Give an order to ${projectName(project)}`} onText={onText} /><VoiceNotice target /></>} />{onOpenManager && <button type="button" className="office-order-manager" aria-label={`Manager for ${projectName(project)}`} title={managerWaiting?.(project) ? "Manager: a thread is waiting for an answer" : "Manager"} data-waiting={managerWaiting?.(project) || undefined} onClick={() => onOpenManager(project)}><Briefcase size={14} aria-hidden="true" />Manager</button>}</>} variant="mini" sessions={officeSessions} projects={officeProjects} workspaces={officeWorkspaces} schedules={officeSchedules} now={now} onOpenThread={onOpenThread} />;
  };
  const commanderNode = commander ? <CommanderCluster onOpen={() => setChiefOpen(true)} onSend={commander.onSend} onCall={commander.onCall} callActive={commander.callActive} showAndTell={canShowAndTell(native) ? <ShowAndTellButton className="commander-circle-button" /> : undefined} compact /> : null;
  const projectSheet = sheet && sheetEntry ? <ProjectSheet onTogglePin={onTogglePin} uppercase={projectNameUppercase} project={sheetEntry.project} accounts={accounts} sessions={sheetSessions} queuedThreadIds={queuedThreadIds} pending={sheetEntry.pending} read={read} now={clock}
      threadId={sheet.thread}
      onSelectThread={id => renderThread ? setSheet({ project: sheet.project, thread: id }) : (setSheet(null), onOpenThread(id))}
      onBack={() => setSheet({ project: sheet.project, thread: null })} onClose={() => setSheet(null)}
      onNewThread={() => { const project = sheet.project; setSheet(null); onNewThread?.(project); }}
      onOpenInMain={id => { setSheet(null); (onOpenThreadAsPage ?? onOpenThread)(id); }}
      renderThread={id => renderThread?.(id, { onClose: () => setSheet(null), onOpenThread: next => setSheet({ project: sessions.find(t => t.id === next)?.project ?? sheet.project, thread: next }) }) ?? null} /> : null;

  const chiefSheet = chiefOpen ? <ChiefWorkSheet key={chiefRequest?.seq ?? 0} sessions={sessions} projects={projects} onClose={() => setChiefOpen(false)}
    onOpenThread={openInSheet} /> : null;

  const modelPicker = (onHomeAccount || onHomeSelection) && <ComposerAgentPicker leadingIcon displayLabel={modelAccounts[0] ? agentDisplayName(modelAccounts[0]) : undefined} options={[{ id: '', label: 'Automatic' }, ...accounts.map(account => ({ id: account.id, label: agentDisplayName(account), account }))]} agent={selectedAccount?.id || ''} onAgentChange={(id, model) => { onHomeAccount?.(id); const targets = id ? [id] : projects.filter(p => p.kind !== "commander").map(p => resolveLaunch(p.id, "")).flatMap(plan => plan.ok ? [plan.account] : []);
            for (const target of new Set(targets)) onHomeSelection?.(target, { model, effort: "default" }); }} account={modelAccounts[0]} native={native} modelConfiguration={modelConfiguration} value={modelAccounts[0] ? homeSelections[modelAccounts[0].id] ?? defaultSelection : defaultSelection} onChange={selection => { if (modelAccounts[0]) onHomeSelection?.(modelAccounts[0].id, selection); }} disabled={!canCreate || !accounts.length}/>;
  return <><StudioHome loadState={loadState} modelPickerSlot={modelPickerSlot} view={studioView} onViewChange={onStudioView} scoutSlotRef={scoutSlotRef} modelPicker={modelPicker} sessions={sessions} projects={visibleProjects} allProjects={projects} workspaces={workspaces} now={clock} entries={allEntries} read={read} recentLimit={recentLimit} uppercase={projectNameUppercase}    commanderNode={commanderNode} office={office} columns={columns} showHidden={!recentOnly} onShowHiddenChange={show => setRecent(!show)} hiddenCount={hiddenCount} boardsNotice={!boards && boardsUnavailable} boards={boards} onOpenThread={onOpenThread} onTogglePin={onTogglePin} renderTile={renderTile} fileDropProject={fileDropProject} schedules={schedules} renderSchedule={renderSchedule} renderCommanderThread={renderThread ? id => renderThread(id, { onClose: () => {}, onOpenThread, sideChat: true }) : undefined} onWatchCommanderThread={onWatchThreads ? setChiefThread : undefined}
    sheet={<>{projectSheet}{chiefSheet}{schedulesFor && renderProjectSchedules && <ScheduleSheet key={schedulesFor} name={`Scheduled tasks — ${projects.find(p => p.id === schedulesFor)?.name ?? ''}`} onClose={() => setSchedulesFor(null)}>{renderProjectSchedules(schedulesFor, () => setSchedulesFor(null))}</ScheduleSheet>}</>} /></>;
}
