import { ProactiveReviewCards } from "../conversation/ProactiveReviewCards";
import { LINK_NOT_VALID, THREAD_NOT_FOUND, useDeepLinks } from "../deep-link";
import { moveProjectToWorkspace } from "../desktop/workspace-order";
import { PinIcon } from "../conversation/PinControl";
import { useCompletionPing } from "../desktop/useCompletionPing";
import { noteSend } from "../motion/sendFlight";
import { usePresence } from "../motion/usePresence";
import { markVoice, consumeVoice, clearVoice } from "../desktop/voiceOrigin";
import { GlobalSearch } from "../search/GlobalSearch";
import { useThreadHistory } from "./use-thread-history";
import { FailedTurnRecovery } from "../conversation/FailedTurnRecovery";
import { selectionLevel } from '../desktop/model-levels';
import { assistantUsageViews, chooseAssistantSettings } from './native-home';
import { ComposerAgentPicker } from "../desktop/ComposerAgentPicker";
import { ModelConfigurationSettings } from "../desktop/ModelConfigurationSettings";
import { CompanionCommandCard } from './CompanionCommandCard';
import { ProjectBrowser } from './ProjectBrowser';
import { DashboardCall, IDLE_CALL_STATE, END_CALL_EVENT, TOGGLE_MUTE_EVENT, TOGGLE_LISTEN_EVENT, TOGGLE_SPEAK_EVENT, RETRY_CALL_EVENT, DISMISS_CALL_ERROR_EVENT, DISMISS_REVIEW_EVENT, type DashboardCallState } from "../desktop/DashboardCall";
import { companionCallIo } from "./companion-call";
import { CompanionCall, CALL_CONTROL_EVENT } from "./CompanionCall";
import { createMobileSpeech } from "./mobile-speech";
import { SpeechOutputProvider } from "../conversation/speechOutput";
import { OrganizationSettings } from "./OrganizationSettings";
import { ProductUsageFooter } from "./ProductUsageFooter";
import { isCommanderThread } from "../commanderThreads";
import { countUnreflected, logClassified, logMisclassified, sendDisposition } from './send-disposition';
import { readOutbox, saveOutbox, retryableDelivery, retryDelayMs, queuedStatus, type Outgoing } from './outbox';
import { WorkspaceSettings } from '../desktop/WorkspaceSettings';
import '../workspace.css';
import { ProjectThreadList } from './ProjectThreadList';
import { ManagerEntryCard, ManagerFirstRun, ProjectSheetTabs, type ProjectSheetTab } from './commander/ManagerChat';
import { delegatedThreads as delegatedThreadsFor } from './chief-threads';
import { buildChiefBoard } from '../desktop/manager/buildManagerBoard';
import { COMMANDER_SCOPE, type ChiefScope } from '../desktop/commander/scope';
import { managerProjectIds } from '../chiefProjects';
import { useNavigationState } from '../hooks/use-navigation-state';
import { hasNativeDashboardContent } from './native-shell';
import { useNativeSummaries } from './native-summaries';
import { navDiagnostics } from './nav-diagnostics';
import { useNativeStats } from './native-stats';
import { buildDashboardModel, dashboardAssistantFor, dashboardControlKey, type DashboardAction } from './native-dashboard';
import { clampThreadsPerProject, readShowHidden, readThreadsPerProject, writeShowHidden, writeThreadsPerProject } from './home-options';
import { setDashboard as setNativeDashboard, onDashboardAction } from './native-shell';
import { SchedulesScreen } from "./SchedulesScreen";
import { ShowAndTellScreen } from "./ShowAndTellScreen";
import { useWalkDriver, useWalkSnapshot } from "./pendingWalks";
import { ScoutScreen } from "./scout/ScoutScreen";
import { BoardsHub } from "../boards/BoardsHub";
import { BoardsSurface } from "../boards/BoardsSurface";
import { companionBoardsAvailable, useBoards } from "../boards/boards-api";
import { boardScheduleIds, boardThreadsNeedingYou } from "../boards/BoardThreads";
import { ThreadLinksContext } from "../conversation/ThreadLinksContext";
import { ScoutSettingsGroup } from "./scout/ScoutSettingsGroup";
import { scoutAvailable, type ScoutTabId } from "./scout/types";
import { ConnectedAccounts } from "./ConnectedAccounts";
import { CompanionDashboard } from './CompanionDashboard';
import { ConnectionLoading } from './ConnectionLoading';
import { readSnapshotCache, writeSnapshotCache } from './snapshot-cache';
import { Dormouse } from '../desktop/Dormouse';
import { CommanderPanel, CommanderSheet, tabsFor, waitingCount, type CommanderTab } from './commander/CommanderChrome';
import { ThreadHeader } from './ThreadHeader';
import { nativePlatform } from './native-platform';
import { useCommanderData } from './commander/useCommanderData';
import { browserThreadRecencyTracker } from "../thread-recency";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { threadFailure } from '../desktop/voiceCall';
import { CalendarClock, ArrowDown, ArrowLeft, Menu, MoreHorizontal, Square, X, Paperclip, ArrowUp, FolderGit2, Plus, Search, Monitor, ChevronDown, ShieldAlert, ShieldCheck, Loader2, Cpu, Bot, FolderPlus, Settings, LayoutDashboard } from 'lucide-react';
import { ActiveFilterChips, type ActiveFilterChip } from '../ActiveFilterChips';
import { Button } from '@freddai/ui/components/button';
import { RecentThreadsFooter } from '../RecentThreadsControls';
import { COMPANION_RECENT_PAGING, asThreadNavView, selectRecentThreads, type ThreadNavView } from '../recentThreads';
import { Input } from '@freddai/ui/components/input';
import { MessageComposer } from '../conversation/MessageComposer';
import { ScrollArea } from '@freddai/ui/components/scroll-area';
import { ConnectionBanner } from './ConnectionBanner';
import { ProjectReorderHandle } from './ProjectReorderHandle';
import { formatProjectName } from '../projectName';
import { ProjectPill } from '../ProjectPill';
import { companionStatusRead, disconnectedClient, scopeCompanion, listableSnapshot, selectThreads, groupCompanionThreads, type CompanionThread, type BoardThreadHiding, type CompanionClient, type CompanionSnapshot, type ThreadFilter } from './companion';
import { ThreadTranscript, type PendingOutgoing } from '../conversation/ThreadTranscript';
import { QuoteChip } from '../conversation/QuoteBlock';
import { buildQuote, useQuoteDrafts } from '../conversation/quote';
import { ThreadHandoffCard } from '../conversation/ThreadHandoffCard';
import { HandoffChip } from '../conversation/HandoffCard';
import { unsupportedHandoffResolve } from '../conversation/handoff';
import { ThreadLinksProvider } from '../conversation/ThreadLinksContext';
import { PreviewContext } from '../conversation/localhostPreview';
import { onPushProblem, previewOpen } from './native-client';
import { TodoPanel } from '../conversation/TodoList';
import { groupThreadsByDay, threadListStatus } from '../desktop/types';
import { describeRequest, Permission } from '../desktop/AgentRequest';
import { ApprovalContext, approvalThreadContext } from '../desktop/ApprovalContext';
import { isAlwaysLight, isTheme } from "../desktop/themes";
import { useTheme } from '../desktop/use-theme';
import { MascotHero } from '../desktop/MascotScenes';
import { ManagerAvatar } from '../avatar/ManagerAvatar';
import { ThreadActivity, companionActivity } from './ThreadActivity';
import { usePendingThreadActions } from '../conversation/usePendingThreadActions';
import { MessageQueue } from './MessageQueue';
import { DropdownMenu, DropdownMenuTrigger, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator } from '@freddai/ui/components/dropdown-menu';
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter } from '@freddai/ui/components/dialog';
import { useWebOverlay } from './use-web-overlay';
import { Sheet, SheetContent, SheetHeader, SheetTitle, SheetDescription } from '@freddai/ui/components/sheet';
import { ConversationUsage } from '../desktop/ConversationUsage';
import { PermissionSelect } from '../desktop/PermissionSelect';
import { defaultSelection, type AgentSelection, type Model } from '../desktop/agent-selection';
import { providerName } from '../desktop/types';
import type { Attachment, Message, PermissionMode } from '../desktop/types';
import './mobile.css';
import './mobile-wide.css';
import { useConnectionStatus } from './use-connection-status';
import { describeConnection } from './connection-status';
import { logCall, reportCallProblem, CALL_PROBLEM_EVENT } from './call-diagnostics';
import { useNativeShell, setMode as setNativeModeRaw, type NativeMode, setComposerText as setNativeComposerText, discardFiles as discardNativeFiles, setVoice as setNativeVoice, appendComposerText as appendNativeComposerText, onVoiceRecorded, onVoiceError, pickOption, type NativeFile, type RecordedDraft, onNavBack, onDiagBatch, onComposerSend, setConnection as setNativeConnection, onConnectionTap, setThreads as setNativeThreads, setThreadMeta as setNativeThreadMeta, onThreadAction, onSelectThread, onSearch, onSetFilter, onNewThread, onMoveProject, onShowOlder, onShowLess, onSetView, onRecentPage, onDashboard, consumePendingNotification } from './native-shell';
import { installJsTrace, jsTrace, tracePoll } from './js-trace';
import { migrateLocalRead, readFromThreads } from '../read-sync';
import { threadAttention } from "../conversation/thread-attention";
import { buildThreadsModel, companionThreadFaded, bumpOlderPage, createChangeSender, createThreadActionHandler, nativeRunState, createThreadEventHandlers } from './native-threads';
import type { PickerOption, NativeCallState } from './native-shell';
import { assistantOptions, assistantLabel, attachmentLimitError, chooseSelection, modelPillLabel, pickNewProject, PERMISSION_OPTIONS, permissionLabel, projectOptions, saveLastProject, savedLastProject, saveLastAssistant, lastAssistantFor, savedControls, saveControls, supportsPermissions } from './native-home';
function savedDrafts(): Record<string, string> {
  try { return JSON.parse(localStorage.getItem('freddai.companion.drafts') || '{}'); } catch { return {}; }
}
function Pill({ icon, label, value, onClick, disabled }: { icon: ReactNode; label: string; value: string; onClick: () => void; disabled?: boolean }) {
  return <button type="button" className="companion-pill" aria-label={`${label}: ${value}`} disabled={disabled} onClick={onClick}>
    {icon}<span className="companion-pill-value">{value}</span><ChevronDown size={13} aria-hidden="true"/>
  </button>;
}
const initial: CompanionSnapshot = { projects: [], threads: [] };
const emptyPendingMessages: CompanionThread['messages'] = [];

installJsTrace(); // before the first render; no-op outside Tauri
type MobileAppProps = { client?: CompanionClient; onPairAgain?: () => void; desktop?: boolean; deviceSettings?: ReactNode };
/** Phones and tablets speak through the paired Mac's local voice (device voice as fallback); one output per client. */
export function MobileApp(props: MobileAppProps) {
  const output = useMemo(() => createMobileSpeech(props.client ?? disconnectedClient), [props.client]);
  return <SpeechOutputProvider value={output}><MobileAppBody {...props} /></SpeechOutputProvider>;
}
function MobileAppBody({ client = disconnectedClient, onPairAgain, desktop = false, deviceSettings }: MobileAppProps) {
  navDiagnostics.render();
  const { theme, setTheme, saved: themeSaved } = useTheme();
  const [navigatorOpen, setNavigatorOpen] = useState(true);
  const [pathRefreshing, setPathRefreshing] = useState(false);
  // `rawData` is exactly what the Mac sent (it still holds manager projects and their conversations, needed to open a manager chat).
  // `data` is what every list, picker, count and search sees: no manager projects/threads, no legacy Scout threads.
  // A relaunch with a saved list-level snapshot draws the view at once; `loaded` still means "the Mac has answered this session".
  const loadedRef = useRef(false);
  const [cachedSnapshot] = useState(() => readSnapshotCache()), hasCache = cachedSnapshot !== null;
  const [rawData, setData] = useState(cachedSnapshot ?? initial), [error, setError] = useState(''), [loaded, setLoaded] = useState(false), ready = loaded || hasCache;
  // Which threads belong to a board's scheduled refresh (set once the board list loads); those are listed under the board, not in the thread lists. `rawData` still holds them so they open.
  const [boardThreadHiding, setBoardThreadHiding] = useState<BoardThreadHiding | undefined>(undefined);
  const data = useMemo(() => listableSnapshot(rawData, boardThreadHiding), [rawData, boardThreadHiding]);
  const { status: connection, connected, attempt, succeeded, failed, nextDelay } = useConnectionStatus();
  const attemptReason = useRef<'poll' | 'manual' | 'foreground'>('poll'), [recovered, setRecovered] = useState(false), previousState = useRef(connection.state);
  const [bannerDismissed, setBannerDismissed] = useState(false), [detailsOpen, setDetailsOpen] = useState(false);
  const [project, setProject] = useState(''), [query, setQuery] = useState(''), [filter, setFilter] = useState<ThreadFilter>('all');
  const [projectBrowserOpen, setProjectBrowserOpen] = useState(false);
  const [workspacesOpen, setWorkspacesOpen] = useState(false);
  const [workspace, setWorkspace] = useState(() => { try { return localStorage.getItem('freddai.companion.workspace') || ''; } catch { return ''; } });
  const scopedData = scopeCompanion(data, workspace);
  const projectName = (name: string | null | undefined) => formatProjectName(name, data.threadList?.projectNameUppercase);
  function chooseWorkspace(id: string) {
    if (id === '__manage_workspaces') { setWorkspacesOpen(true); return; }
    setWorkspace(id); setProject(''); setQuery(''); setFilter('all'); setOlderPages({});
    try { localStorage.setItem('freddai.companion.workspace', id); } catch { /* Optional local preference. */ }
  }
  useEffect(() => { if (loaded && workspace && !data.workspaces?.some(w => w.id === workspace)) chooseWorkspace(''); }, [loaded, workspace, data.workspaces]);
  const navigationRevision = useRef(0);
  const [screen, setScreenState] = useNavigationState<'threads' | 'conversation' | 'new' | 'dashboard' | 'project' | 'schedules' | 'showandtell' | 'scout' | 'boards'>(desktop ? 'dashboard' : 'threads', navigationRevision), [selected, setSelected] = useNavigationState('', navigationRevision);
  const snapshotThread = screen === 'conversation' ? selected : undefined;
  const [drafts, setDrafts] = useState<Record<string, string>>(savedDrafts), [newProject, setNewProject] = useState(''), [working, setWorking] = useState(false), [retry, setRetry] = useState(0);
  // Presentation belongs to the entry point, never to the conversation screen itself.
  const [threadSheet, setThreadSheet] = useState(false);
  // Browser sheet exit: the sheet stays mounted while it slides down, then the real close runs.
  const [sheetExiting, setSheetExiting] = useState(false);
  const sheetExitTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(sheetExitTimer.current), []);
  useEffect(() => { if (!threadSheet) { clearTimeout(sheetExitTimer.current); setSheetExiting(false); } }, [threadSheet]);
  // Direction of the last screen change (depth: dashboard/threads 0, project 1, conversation/new 2) so the body can slide in from the right side of travel.
  const screenDepth = (name: string) => name === 'conversation' || name === 'new' ? 2 : name === 'project' ? 1 : name === 'dashboard' || name === 'threads' ? 0 : 1;
  const [navMotion, setNavMotion] = useState({ screen, dir: 'none' as 'none' | 'forward' | 'back', tick: 0, sheet: false });
  if (navMotion.screen !== screen || navMotion.sheet !== threadSheet) {
    const skip = threadSheet || navMotion.sheet;
    setNavMotion({ screen, sheet: threadSheet, tick: navMotion.tick + 1, dir: skip ? 'none' : screenDepth(screen) < screenDepth(navMotion.screen) ? 'back' : 'forward' });
  }
  const sheetReturn = useRef<{ screen: typeof screen; selected: string } | null>(null);
  // Project sheet: list -> conversation inside one sheet. `thread` is set while a conversation from the list is open.
  const [projectSheet, setProjectSheet] = useState<{ project: string; thread: string | null } | null>(null);
  const [projectTab, setProjectTab] = useState<ProjectSheetTab>('threads');
  // First run of a manager chat (no thread yet): the MANAGED project's id. Only meaningful on the 'new' screen.
  const [managerNew, setManagerNew] = useState<string | null>(null);
  const [openingManager, setOpeningManager] = useState(false), [managerOpenError, setManagerOpenError] = useState('');
  const setScreen: typeof setScreenState = useCallback(next => {
    sheetReturn.current = null;
    managerFromDashboard.current = false;
    setThreadSheet(false);
    setProjectSheet(null);
    setScreenState(next);
  }, [setScreenState]);
  function openThreadSheet(id: string) {
    if (desktop) { setSelected(id); setScreen('conversation'); return; }
    if (!sheetReturn.current) sheetReturn.current = { screen, selected };
    setSelected(id);
    setScreenState('conversation');
    setThreadSheet(true);
  }
  /** Opens a project's thread list as a sheet over the retained dashboard. Never goes through setScreen('dashboard'). */
  function openProjectSheet(id: string) {
    managerFromDashboard.current = false;
    if (!sheetReturn.current) sheetReturn.current = { screen, selected };
    setProjectTab('threads');
    projectListScroll.current = null;
    setProjectSheet({ project: id, thread: null });
    setScreenState('project');
    setThreadSheet(true);
  }
  /** The project list and the conversation share one scroller (`viewport`); the conversation scrolls it to the bottom, so remember the list's offset to put it back on Back. */
  const projectListScroll = useRef<number | null>(null);
  function openProjectSheetThread(id: string) {
    if (screen === 'project' && viewport.current) projectListScroll.current = viewport.current.scrollTop;
    setSelected(id);
    setProjectSheet(sheet => sheet && { ...sheet, thread: id });
    setScreenState('conversation');
  }
  /** Set while the manager chat was opened straight from a dashboard card: Back then returns to the dashboard, not the project list. */
  const managerFromDashboard = useRef(false);
  function backToProjectList() {
    if (managerFromDashboard.current) { managerFromDashboard.current = false; closeThreadSheet(); return; }
    setProjectSheet(sheet => sheet && { ...sheet, thread: null });
    setScreenState('project');
  }
  function sheetBack() {
    // Swiping the native review sheet away reports navBack, which cancels the review exactly like the X button.
    if (dashboardReviewingRef.current) { window.dispatchEvent(new Event(DISMISS_REVIEW_EVENT)); return; }
    if (projectSheet?.thread || managerNew) backToProjectList(); else closeThreadSheet();
  }
  function closeThreadSheet() {
    if (sheetExiting) return;
    const canAnimate = threadSheet && !nativeShell && typeof matchMedia === 'function' && !matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (canAnimate) { setSheetExiting(true); sheetExitTimer.current = setTimeout(finishCloseThreadSheet, 200); return; }
    finishCloseThreadSheet();
  }
  function finishCloseThreadSheet() {
    const destination = sheetReturn.current;
    setScreen(destination?.screen ?? (screen === 'dashboard' ? 'new' : 'dashboard'));
    if (destination) setSelected(destination.selected);
  }
  const threadSheetRef = useRef(false);
  threadSheetRef.current = threadSheet;
  /** Opens the new-thread composer as a sheet over the native dashboard, so swiping down returns to it. */
  function openNewSheet() {
    if (!sheetReturn.current) sheetReturn.current = { screen, selected };
    setProjectSheet(null);
    setScreenState('new');
    setThreadSheet(true);
  }
  const dashboardRetained = screen === 'dashboard' || (threadSheet && sheetReturn.current?.screen === 'dashboard');
  const sheetBackRef = useRef(sheetBack);
  sheetBackRef.current = sheetBack;
  /** The native sheet's swipe-down waits for a new mode from us (it keeps a full-screen cover up until then). If navBack changed nothing, say so loudly and send the dashboard mode ourselves. */
  const navBackRecoverRef = useRef<() => void>(() => {});
  navBackRecoverRef.current = () => {
    if (dashboardReviewingRef.current) return;
    jsTrace(`navBack.recover screen=${screen}`);
    const detail = { screen, sheet: threadSheet, projectThread: projectSheet?.thread ?? null, managerNew, fromDashboard: managerFromDashboard.current, sheetExiting, working };
    navDiagnostics.nav('navBack.noModeChange', detail);
    clog('navBack.no_mode_change', detail);
    if (screen === 'dashboard' && !threadSheet) void setNativeMode('dashboard', { title: 'Dashboard' }).catch(e => setError(`Native shell: ${e instanceof Error ? e.message : String(e)}`));
    else setScreen('dashboard');
  };
  // Read state lives on the Mac host (`read_at` per thread, shared with the desktop); the overlay bridges the gap until the next snapshot.
  const [readOverlay, setReadOverlay] = useState<Record<string, number>>({});
  const actualRead = readFromThreads(data.threads, readOverlay);
  const read = companionStatusRead(data, actualRead);
  // Legacy Scout threads never ping or show in general lists. `data` keeps them so they can be opened.
  const generalData = data;
  const justCompleted = useCompletionPing(generalData.threads);
  const [showHiddenProjects, setShowHiddenProjects] = useState(readShowHidden);
  const [threadsPerProject, setThreadsPerProject] = useState(readThreadsPerProject);
  useEffect(() => writeShowHidden(showHiddenProjects), [showHiddenProjects]);
  useEffect(() => writeThreadsPerProject(threadsPerProject), [threadsPerProject]);
  async function moveProjectWorkspace(project: string, source: string | null, target: string | null) {
    if (!connected || !client.saveWorkspaces || !data.workspaces) return;
    try {
      await client.saveWorkspaces(moveProjectToWorkspace(data.workspaces, project, target, undefined, source));
      setData(await client.snapshot(new AbortController().signal, snapshotThread));
    } catch (error) { setError(String(error)); }
  }
  async function setProjectHidden(project: string, hidden: boolean) {
    if (!connected || !client.setProjectHidden) return;
    try { await client.setProjectHidden(project, hidden); setData(await client.snapshot(new AbortController().signal, snapshotThread)); }
    catch (error) { setError(String(error)); }
  }
  async function setProjectPinned(project: string, pinned: boolean) {
    if (!connected || !client.setProjectPinned) return;
    try { await client.setProjectPinned(project, pinned); setData(await client.snapshot(new AbortController().signal, snapshotThread)); }
    catch (error) { setError(String(error)); }
  }
  const [dashboardAssistant, setDashboardAssistant] = useState('');
  const [officeHeight, setOfficeHeight] = useState(240);
  const [officeExpanded, setOfficeExpanded] = useState(false);
  useEffect(() => { if (screen !== 'dashboard') setOfficeExpanded(false); }, [screen]);
  const [dashboardBusy, setDashboardBusy] = useState(false);
  const dashboardInFlight = useRef(false);
  // Each recording keeps its card busy from transcription through host acknowledgement.
  const [transcribing, setTranscribing] = useState<Record<string, {project: string; status: string}>>({});
  const recordingProgress = (percent: number) => percent === 100 ? 'Transcribing on your Mac…' : `Uploading recording · ${percent}%`;
  const clearTranscribing = (id: string) => setTranscribing(old => {
    if (!(id in old)) return old;
    const next = { ...old }; delete next[id]; return next;
  });
  const dashboardSends = useRef(new Map<string, string>());
  const dashboardContext = useRef({ screen, drafts });
  dashboardContext.current = { screen, drafts };
  const [newAssistants, setNewAssistants] = useState<Record<string, string>>({});
  const [outgoing, setOutgoing] = useState<Outgoing[]>(readOutbox);
  const dictationDestinations = useRef(new Map<string, { id: string; thread?: string }>());
  const transcriptionTail = useRef(Promise.resolve());
  const transcriptionPending = useRef(0);
  const dictationSequence = useRef(0);
  const dictationView = useRef('');
  const dictationLive = useRef(true);
  useEffect(() => { dictationLive.current = true; return () => { dictationLive.current = false; }; }, []);
  const [globalSearchOpen, setGlobalSearchOpen] = useState(false);
  const [collapsedProjects, setCollapsedProjects] = useState<Record<string, boolean>>({});
  const [olderPages, setOlderPages] = useState<Record<string, number>>({});
  const [navView, setNavViewState] = useState<ThreadNavView>(() => { try { return asThreadNavView(localStorage.getItem('freddai.companion.threadNavView')); } catch { return 'projects'; } });
  const [recentPages, setRecentPages] = useState(0);
  // The always-visible Recent section at the bottom of the Projects view boards independently (5, +10).
  const [sectionPages, setSectionPages] = useState(0);
  // Paging is relative to the current result set, so any search/filter/workspace change starts over at the first board.
  useEffect(() => { setRecentPages(0); setSectionPages(0); }, [query, project, filter, workspace]);
  function setNavView(view: ThreadNavView) {
    setNavViewState(view); setRecentPages(0); setSectionPages(0);
    try { localStorage.setItem('freddai.companion.threadNavView', view); } catch { /* Optional local preference. */ }
  }
  const schedulesFrom = useRef<'threads' | 'dashboard'>('threads');
  const showAndTellFrom = useRef<'threads' | 'dashboard'>('threads');
  const openShowAndTell = () => { showAndTellFrom.current = screen === 'dashboard' ? 'dashboard' : 'threads'; setScreen('showandtell'); };
  const scoutFrom = useRef<'threads' | 'dashboard'>('threads');
  const [scoutTab, setScoutTab] = useState<ScoutTabId>('inflow');
  const openScout = (tab: ScoutTabId = 'inflow') => { scoutFrom.current = screen === 'dashboard' ? 'dashboard' : 'threads'; setScoutTab(tab); setWorkspacesOpen(false); setScreen('scout'); };
  const openSchedules = () => { schedulesFrom.current = screen === 'dashboard' ? 'dashboard' : 'threads'; setScreen('schedules'); };
  const boardsFrom = useRef<'threads' | 'dashboard'>('threads');
  /** The board open on the Boards screen (null = the hub), and whether the hub sits behind it (false when a link opened the board directly). */
  const [boardsOpen, setBoardsOpen] = useState<{ id: string | null; hub: boolean; filter?: { kind: 'workspace' | 'project'; id: string } }>({ id: null, hub: true });
  const openBoards = (id?: string, filter?: { kind: 'workspace' | 'project'; id: string }) => { if (screen !== 'boards') boardsFrom.current = screen === 'dashboard' ? 'dashboard' : 'threads'; setBoardsOpen({ id: id ?? null, hub: !id, filter }); setWorkspacesOpen(false); setScreen('boards'); };
  /** Opens one board as a near-full-height sheet over the retained dashboard (the home board row). Swiping down or Close returns to the dashboard. */
  function openBoardSheet(id: string) {
    if (desktop) { openBoards(id); return; }
    if (!sheetReturn.current) sheetReturn.current = { screen, selected };
    setProjectSheet(null);
    setBoardsOpen({ id, hub: false });
    setScreenState('boards');
    setThreadSheet(true);
  }
  const boardsAvailable = companionBoardsAvailable(client, data);
  const boardsState = useBoards(boardsAvailable ? client.boards : undefined, { active: screen === 'boards' || (screen === 'project' && projectTab === 'boards'), log: client.log ? (event, detail) => client.log!(event, detail) : undefined });
  useEffect(() => {
    const schedules = boardScheduleIds(boardsAvailable && !boardsState.unavailable ? boardsState.boards : undefined);
    setBoardThreadHiding(old => {
      const needsYou = boardThreadsNeedingYou(boardsState.boards);
      const same = (a: ReadonlySet<string>, b: ReadonlySet<string>) => a.size === b.size && [...a].every(x => b.has(x));
      if (old ? same(old.schedules, schedules) && same(old.needsYou, needsYou) : !schedules.size) return old;
      return schedules.size ? { schedules, needsYou } : undefined;
    });
  }, [boardsAvailable, boardsState.boards, boardsState.unavailable]);
  const [googleOpen,setGoogleOpen] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [controls, setControls] = useState<Record<string, { selection: AgentSelection; permission: PermissionMode }>>(() => Object.fromEntries(Object.entries(savedControls()).map(([key, selection]) => [key, { selection, permission: 'bypass' as PermissionMode }])));
  useEffect(() => { saveControls(controls); }, [controls]);
  const [attachments, setAttachments] = useState<Record<string, Attachment[]>>({});
  const [staging, setStaging] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const textarea = useRef<HTMLTextAreaElement>(null);
  const viewport = useRef<HTMLDivElement>(null);
  const nearBottom = useRef(true);
  const backSwipe = useRef<{ x: number; y: number } | null>(null);
  const [showLatest, setShowLatest] = useState(false);
  const requestIds = useRef<Record<string, string>>({});
  const deliveryNavigation = useRef<Record<string, number>>({});
  const [trackThreadRecency] = useState(browserThreadRecencyTracker);
  // iOS native shell: the header and composer of a conversation are native UIKit views around this webview.
  const nativeShell = useNativeShell();
  useWebOverlay(nativeShell);
  const newCallRequest = useRef<string | null>(null);
  const [threadCallActive, setCallActive] = useState(false);
  // The call stage covers the thread: the native composer must not sit over its controls.
  const [callStageOpen, setCallStageOpen] = useState(false);
  const callStageRef = useRef(false);
  callStageRef.current = callStageOpen;
  const [dashboardCallActive, setDashboardCallActive] = useState(false);
  const [dashboardCall, setDashboardCall] = useState<DashboardCallState>(IDLE_CALL_STATE);
  // While the Commander review card is open on native, the web view is presented in the native page sheet (mode 'callReview').
  const [dashboardReviewing, setDashboardReviewing] = useState(false);
  const [threadCallState, setThreadCallState] = useState<NativeCallState | null>(null);
  const threadCallRef = useRef(threadCallState);
  threadCallRef.current = threadCallState;
  const dashboardCallRef = useRef(dashboardCall);
  dashboardCallRef.current = dashboardCall;
  /** Every native mode change carries the current dashboard call state so the native header indicator never resets. */
  const lastModeAt = useRef(0);
  const screenRef = useRef(screen);
  screenRef.current = screen;
  const navBackPendingAt = useRef(0);
  const setNativeMode = (mode: NativeMode, options: Parameters<typeof setNativeModeRaw>[1] = {}) => {
    lastModeAt.current = Date.now();
    if (navBackPendingAt.current && lastModeAt.current - navBackPendingAt.current < 2_000) { navBackPendingAt.current = 0; jsTrace(`navBack.modeSent mode=${mode}`); }
    navDiagnostics.nav('mode', { mode, threadSheet: !!options.threadSheet, back: !!options.back, drawer: !!options.openDrawer });
    return setNativeModeRaw(mode, { ...options, call: options.call ?? threadCallRef.current ?? dashboardCallRef.current, ...(options.composerHidden ?? callStageRef.current ? { composerHidden: true } : {}) });
  };
  const dashboardReviewingRef = useRef(false);
  dashboardReviewingRef.current = dashboardReviewing;
  const callActive = threadCallActive || dashboardCallActive;
  const dashboardCallIo = useMemo(() => companionCallIo(client), [client, nativeShell]);
  const callActiveRef = useRef(callActive);
  callActiveRef.current = callActive;
  useEffect(() => { if (!callActive) newCallRequest.current = null; }, [callActive]);
  const nativePrompts = useRef<Record<string, string>>({});
  // Native attachments already uploaded to the Mac, by tmp path, so a retried send does not upload twice.
  const uploaded = useRef<Record<string, Attachment>>({});
  const [models, setModels] = useState<{ key: string; list: Model[] }>({ key: '', list: [] });
  const pendingMessages = outgoing.filter(m => m.thread === selected);
  const snapshotTask = rawData.threads.find(t => t.id === selected) || (pendingMessages.length ? {
    id: selected, project: pendingMessages[0].project, title: pendingMessages[0].prompt,
    status: 'starting', updated: 0, messages: emptyPendingMessages, canReply: false, queued: 0, error: null,
  } : undefined);
  // A persisted FIFO item is an implementation detail when it is starting an idle turn.
  // Keep that intent visible until the host echoes the user message, instead of flashing Completed/Up next.
  const startingMessages = pendingMessages.filter(m => !m.blocked && m.startsTurn &&
    (snapshotTask?.deliveredRequests ? !snapshotTask.deliveredRequests.includes(`phone:${m.id}`) : (snapshotTask?.messages.filter(item => item.role === 'user' && item.text === m.prompt).length || 0) < m.ordinal));
  const task = snapshotTask && startingMessages.length && !snapshotTask.pending &&
    !snapshotTask.queuePaused && !snapshotTask.queueError &&
    (startingMessages.some(m => !m.acknowledged) || !['failed', 'interrupted'].includes(snapshotTask.status))
    ? { ...snapshotTask, status: ['running', 'waiting'].includes(snapshotTask.status) ? snapshotTask.status : 'starting',
        queue: snapshotTask.queue?.filter(item => !startingMessages.some(m => `phone:${m.id}` === item.id)),
        queued: Math.max(0, snapshotTask.queued - (snapshotTask.queue?.filter(item => startingMessages.some(m => `phone:${m.id}` === item.id)).length || 0)) }
    : snapshotTask;
  const key = screen === 'new' ? 'new' : selected;
  // The quote waiting for this thread. The web layer owns it even under the native composer, which only hands over text.
  const quoteDrafts = useQuoteDrafts();
  const quote = screen === 'conversation' ? quoteDrafts.quotes[key] : undefined;
  const quotesSupported = data.hostCapabilities?.quotes === true;
  // Master Chief is the conversation of the project marked kind 'commander'; its header avatar opens a bottom sheet (To-dos, Notes, Waiting) over the normal chat.
  const commanderProject = data.projects.find(p => p.kind === 'commander');
  const dashboardCallBlocked = !connected ? 'not connected to your Mac' : threadCallActive ? 'a thread call is already active' : !commanderProject ? 'Master Chief is not available on your Mac yet' : !client.commander ? 'your Mac does not support Master Chief calls (update Freddai on your Mac)' : !(client.transcribe || client.transcribeAudio) ? 'voice transcription is not available from your Mac (enable voice on your Mac)' : '';
  const isCommander = !!commanderProject && screen === 'conversation' && task?.project === commanderProject.id;
  // A project manager is a hidden commander-like project. Its chat is the same conversation screen as Master Chief's, so everything that is
  // true of "Master Chief's chat" (compact layout, native 'commander' mode, avatar sheet) is keyed on `isChiefChat`.
  const managerProject = screen === 'conversation' && task ? rawData.projects.find(p => p.id === task.project && p.kind === 'manager') : undefined;
  const managedId = managerProject?.manages ?? (screen === 'new' ? managerNew : null) ?? null;
  const managedProject = managedId ? data.projects.find(p => p.id === managedId) : undefined;
  const managerScope: ChiefScope | null = managedProject ? { kind: 'manager', projectId: managedProject.id, projectName: projectName(managedProject.name), projectColor: managedProject.color } : null;
  const managerFirstRun = screen === 'new' && !!managerScope;
  const isManagerChat = !!managerScope && screen === 'conversation';
  const isChiefChat = isCommander || isManagerChat;
  const compactCommander = isChiefChat && !desktop;
  const [commanderTab, setCommanderTab] = useState<CommanderTab>('waiting'), [sheetOpen, setSheetOpen] = useState(false);
  const chiefScope = managerScope ?? COMMANDER_SCOPE;
  const sheetTab = tabsFor(chiefScope).some(t => t.id === commanderTab) ? commanderTab : 'waiting';
  const commanderOnDashboard = nativeShell && dashboardRetained && !!commanderProject;
  const commanderData = useCommanderData(client, (isCommander || commanderOnDashboard || dashboardCallActive) && connected, { lists: isCommander, activity: isCommander && sheetOpen && sheetTab === 'activity' });
  // The open manager chat (or its first run): polled like Master Chief's, scoped to the managed project. Activity only while that tab is showing.
  const managerData = useCommanderData(client, !!managerScope && connected && !!client.commander, { scope: chiefScope, lists: true, activity: isManagerChat && sheetOpen && sheetTab === 'activity' });
  const chiefData = managerScope ? managerData : commanderData;
  // Diagnostics: every navigation/sheet state change is a `nav` breadcrumb in the Mac's native.log (ids only).
  useEffect(() => { navDiagnostics.setSink(client.log ? (event, detail) => client.log!(event, detail) : undefined); return () => navDiagnostics.setSink(undefined); }, [client]);
  useEffect(() => {
    navDiagnostics.nav('state', { screen, selected: selected || null, sheet: threadSheet, projectSheet: projectSheet ? { project: projectSheet.project, thread: projectSheet.thread } : null, projectTab, managerNew,
      manager: managerScope ? { project: managerScope.projectId, chat: isManagerChat, firstRun: managerFirstRun } : null, fromDashboard: managerFromDashboard.current, avatarSheet: sheetOpen, connected });
  }, [screen, selected, threadSheet, projectSheet?.project, projectSheet?.thread, projectTab, managerNew, managerScope?.projectId, isManagerChat, managerFirstRun, sheetOpen, connected]);
  // Project sheet Manager tab: a compact entry card for projects that are not Master Chief itself. Polls this project's manager only while the tab is open.
  const sheetProject = screen === 'project' ? data.projects.find(p => p.id === projectSheet?.project) : undefined;
  const managerAvailable = !!sheetProject && sheetProject.kind !== 'commander';
  const managerTabOpen = managerAvailable && projectTab === 'manager';
  const sheetProjectHasBoards = !!sheetProject && boardsAvailable && boardsState.boards.some(p => !p.archived && p.scope.kind === 'project' && p.scope.id === sheetProject.id);
  const boardsTabOpen = sheetProjectHasBoards && projectTab === 'boards';
  const [projectBoardId, setProjectBoardId] = useState<string | null>(null);
  useEffect(() => { setProjectBoardId(null); }, [sheetProject?.id, projectTab]);
  const managerTab = useCommanderData(client, managerTabOpen && connected && !!client.commander, { scope: { kind: 'manager', projectId: sheetProject?.id ?? '', projectName: sheetProject?.name ?? '' }, lists: true });
  const sheetBoard = useMemo(() => buildChiefBoard({
    projects: managerScope ? [{ id: managerScope.projectId, name: managerScope.projectName, color: managerScope.projectColor ?? '' }] : data.projects.filter(p => !p.kind),
    threads: data.threads, schedules: data.schedules ?? [], todos: chiefData.todos, now: Date.now(), tagProjects: !managerScope,
  }), [managerScope?.projectId, data.projects, data.threads, data.schedules, chiefData.todos]);
  const [callCommander, setCallCommander] = useState<CompanionThread | undefined>();
  const [callSyncError, setCallSyncError] = useState('');
  useEffect(() => {
    if (!dashboardCallActive || !connected || !commanderData.state?.thread_id) return;
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      try {
        const next = await client.snapshot(abort.signal, commanderData.state!.thread_id!);
        if (!abort.signal.aborted) { setCallCommander(next.threads.find(t => t.id === commanderData.state!.thread_id)); setCallSyncError(''); }
      } catch (error) { if (!abort.signal.aborted) setCallSyncError(`Call replies: ${String(error)}`); }
      finally { if (!abort.signal.aborted) timer = setTimeout(poll, 2000); }
    };
    tracePoll('callSnapshot', true);
    void poll();
    return () => { tracePoll('callSnapshot', false, 'cleanup'); abort.abort(); clearTimeout(timer); setCallCommander(undefined); };
  }, [dashboardCallActive, connected, client, commanderData.state?.thread_id]);
  const commanderThreadId = async () => (await client.commander?.state())?.thread_id;
  /** The conversation thread of the chief that owns `project` (Master Chief, or a manager via its managed project id); null when it has none yet. */
  const chiefThreadId = async (project: { kind?: string | null; manages?: string | null } | undefined) =>
    project?.kind === 'commander' ? await commanderThreadId() : project?.kind === 'manager' && project.manages ? (await client.commander?.state(project.manages))?.thread_id ?? null : null;
  /** Opens the manager chat of a project from its sheet: its thread when it has one, otherwise the first-run state. Back returns to the project sheet. */
  /** The manager conversation the snapshot implies for a managed project: newest thread of its manager project that the manager did not delegate. */
  function managerConversationGuess(managed: string): string | null {
    const manager = rawData.projects.find(p => p.kind === 'manager' && p.manages === managed);
    if (!manager) return null;
    return rawData.threads.filter(t => t.project === manager.id && t.origin?.kind !== 'commander').sort((a, b) => b.updated - a.updated)[0]?.id ?? null;
  }
  /** `shown` is what the sheet already displays (from the snapshot guess); the Mac's answer only changes the screen when it differs. */
  async function openManagerChat(managed: string, shown?: string | null): Promise<boolean> {
    setOpeningManager(true); setManagerOpenError('');
    const revision = navigationRevision.current;
    try {
      const state = await client.commander?.state(managed);
      const thread = state?.thread_id ?? null;
      // The user moved on (Back, swipe-down, another screen) while the Mac answered: never pull them back.
      if (navigationRevision.current !== revision) return true;
      if (shown !== undefined && thread === shown) return true;
      if (thread) { setManagerNew(null); openProjectSheetThread(thread); }
      else { setManagerNew(managed); setScreenState('new'); }
      return true;
    } catch (e) {
      console.error('[manager] open chat failed', { project: managed }, e);
      setManagerOpenError(`Couldn't open the manager: ${e instanceof Error ? e.message : String(e)}`);
      return false;
    } finally { setOpeningManager(false); }
  }
  useEffect(() => { if (screen !== 'new') setManagerNew(null); }, [screen]);
  /** `fromDashboard` (phone/tablet dashboard entry points only) presents Master Chief as a sheet over the retained dashboard; every other entry replaces the main view. */
  async function openCommander(fromDashboard = false) {
    if (!commanderProject) return;
    setSheetOpen(false);
    const asSheet = fromDashboard === true && !desktop && screen === 'dashboard';
    try {
      const id = await commanderThreadId();
      if (asSheet) {
        if (!sheetReturn.current) sheetReturn.current = { screen, selected };
        setProjectSheet(null);
        if (id) { setSelected(id); setScreenState('conversation'); }
        else { setNewProject(commanderProject.id); setScreenState('new'); }
        setThreadSheet(true);
        return;
      }
      if (id) { setSelected(id); setScreen('conversation'); }
      else { setNewProject(commanderProject.id); setScreen('new'); }
    } catch (e) { setError(`Couldn't open Master Chief: ${e instanceof Error ? e.message : String(e)}`); }
  }
  const controlsRef = useRef(controls);
  controlsRef.current = controls;
  async function sendToCommander(text: string) {
    if (!commanderProject) throw new Error('Master Chief is not available on your Mac yet.');
    const id = await commanderThreadId(), requestId = crypto.randomUUID();
    if (id) {
      // The composer's current pick travels with every call turn (read at send time), so switching model mid-call takes effect.
      const picked = controlsRef.current[id]?.selection;
      const options = picked ? { agent: picked.agent, model: picked.model.trim() || null, effort: picked.effort === 'default' ? null : picked.effort, speed: picked.speed === 'fast' ? 'fast' : null, update_agent_controls: true } : undefined;
      console.debug(JSON.stringify({ event: 'mobile.commander_send', thread: id, picked: !!picked, ...options }));
      await client.reply({ thread: id, prompt: text, requestId, options });
      // A failed turn pauses a queue that still holds messages, and a paused queue never drains: the next thing the user says must run.
      const thread = rawData.threads.find(t => t.id === id);
      if (thread?.status === 'failed' && thread.queuePaused && client.queue) {
        console.warn(JSON.stringify({ event: 'mobile.commander_queue_resume', thread: id }));
        await client.queue({ thread: id, action: 'resume' });
      }
    }
    else await client.start({ project: commanderProject.id, prompt: text, requestId });
    setRetry(v => v + 1);
  }
  const draft = drafts[key] || '';
  const newProjectData = data.projects.find(p => p.id === newProject);
  const assistant = newAssistants[newProject] || lastAssistantFor(newProjectData) || newProjectData?.resolvedAssistant || '';
  const selectedAssistant = newProjectData?.assistants?.find(a => a.id === assistant);
  const newReady = !managerNew && !!newProjectData?.canStart && (!newProjectData.assistants || !!selectedAssistant);
  /** Set (to Date.now()) when a call was requested from outside the Master Chief conversation: the call starts once that thread is open and ready. */
  const pendingChiefCall = useRef(0);
  const chiefCallReady = connected && (screen === 'conversation'
    ? isCommander && !!task && task.canReply !== false && task.messagesLoaded !== false
    : screen === 'new' && !!commanderProject && newProject === commanderProject.id && newReady);
  useEffect(() => {
    if (!pendingChiefCall.current) return;
    if (Date.now() - pendingChiefCall.current > 20_000) { pendingChiefCall.current = 0; reportCallProblem('Master Chief did not open in time to start the call', { screen }); return; }
    if (!chiefCallReady) return;
    pendingChiefCall.current = 0;
    logCall('tap', { target: 'freddai:start-call', via: 'openCommander', screen });
    setTimeout(() => window.dispatchEvent(new Event('freddai:start-call')), 0);
  });
  const conversationProject = rawData.projects.find(p => p.id === task?.project);
  const conversationAgent = controls[selected]?.selection.agent || task?.agent || '';
  const conversationAssistant = conversationProject?.assistants?.find(a => a.id === conversationAgent);
  const provider = screen === 'new' ? selectedAssistant?.provider || newProjectData?.provider : conversationAssistant?.provider || task?.provider;
  const controlKey = screen === 'new' ? `new:${newProject}:${assistant}:${provider || ''}` : selected;
  const selection = controls[controlKey]?.selection || (screen === 'new' ? defaultSelection : { model: task?.options?.model || '', effort: task?.options?.effort || 'default', speed: task?.options?.speed === 'fast' ? 'fast' : undefined });
  const permission = controls[controlKey]?.permission || (screen === 'new' ? 'bypass' : task?.options?.permission_mode || 'ask');
  const files = attachments[key] || [];
  const loadModels = useCallback(() => client.models!(screen === 'new' ? { project: newProject, assistant: assistant || undefined } : { thread: selected, assistant: conversationAgent || undefined }), [client, screen, newProject, assistant, selected, conversationAgent]);
  useEffect(() => {
    const el = textarea.current;
    if (el) { el.style.height = 'auto'; el.style.height = `${Math.min(el.scrollHeight, 220)}px`; }
  }, [draft, key, screen]);
  // WKWebView keeps a full-height layout viewport while the keyboard reduces the visual viewport.
  useEffect(() => {
    const visual = window.visualViewport;
    if (!visual) return;
    const resize = () => document.documentElement.style.setProperty('--companion-viewport-height', `${visual.height}px`);
    resize(); visual.addEventListener('resize', resize);
    return () => { visual.removeEventListener('resize', resize); document.documentElement.style.removeProperty('--companion-viewport-height'); };
  }, []);
  async function attachFiles(list: FileList | File[] | null) {
    if (!list?.length || !client.attach || staging) return;
    const target = key;
    const picked = Array.from(list);
    if (files.length + picked.length > 20 || files.reduce((sum, file) => sum + file.bytes, 0) + picked.reduce((sum, file) => sum + file.size, 0) > 100 * 1024 * 1024 || picked.some(file => file.size > 25 * 1024 * 1024)) {
      setError('Attach at most 20 files, 25 MB per file and 100 MB per message.'); return;
    }
    setStaging(true); setError('');
    try {
      for (const file of picked) {
        const attachment = await client.attach(file);
        setAttachments(old => ({ ...old, [target]: [...(old[target] || []), attachment] }));
      }
    } catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    finally { setStaging(false); if (fileInput.current) fileInput.current.value = ''; }
  }
  async function queueAction(action: 'pause' | 'resume' | 'delete' | 'clear' | 'steer' | 'edit', message?: string, prompt?: string) {
    if (!client.queue || !connected || working) return;
    const thread = selected;
    setWorking(true); setError('');
    try { await client.queue({ thread, action, message, prompt }); setRetry(v => v + 1); return true; }
    catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    finally { setWorking(false); }
  }
  const readMigrated = useRef(false);
  useEffect(() => {
    if (!connected || !client.mergeRead || readMigrated.current) return;
    readMigrated.current = true;
    void migrateLocalRead('freddai.companion.read', localStorage, cursors => client.mergeRead!(cursors)).then(r => { if (r === 'failed') readMigrated.current = false; });
  }, [connected, client]);
  const readSent = useRef(new Set<string>());
  useEffect(() => {
    // WKWebView may report no document focus until an input receives focus.
    // The visible conversation is sufficient evidence that the reply was opened.
    const markRead = () => {
      if (screen === 'conversation' && task?.messagesLoaded !== false && (task?.status === 'done' || task?.status === 'failed') && document.visibilityState === 'visible') {
        if ((actualRead[task.id] ?? -1) >= task.updated) return;
        setReadOverlay(old => (old[task.id] ?? -1) >= task.updated ? old : { ...old, [task.id]: task.updated });
        const key = `${task.id}:${task.updated}`;
        if (!client.markRead || readSent.current.has(key)) return;
        readSent.current.add(key);
        client.markRead({ thread: task.id, at: task.updated }).catch(error => {
          readSent.current.delete(key);
          console.error('[read-sync] mark_read failed', { thread: task.id, at: task.updated, error: String(error) });
        });
      }
    };
    markRead(); window.addEventListener('focus', markRead); document.addEventListener('visibilitychange', markRead);
    return () => { window.removeEventListener('focus', markRead); document.removeEventListener('visibilitychange', markRead); };
  }, [screen, task?.id, task?.status, task?.updated, task?.messagesLoaded, actualRead[task?.id ?? ''], client]);
  useEffect(() => { try { localStorage.setItem('freddai.companion.drafts', JSON.stringify(drafts)); } catch { /* Keep drafts in memory if storage is full. */ } }, [drafts]);
  const history = useThreadHistory(screen === 'conversation' ? task : undefined, client, viewport);
  const historyScrollTop = useRef(0);
  useLayoutEffect(() => {
    const el = viewport.current, saved = projectListScroll.current;
    if (screen !== 'project' || saved === null || !el) return;
    projectListScroll.current = null;
    el.scrollTop = saved; historyScrollTop.current = saved;
  }, [screen]);
  const lastCount = useRef(0);
  // The docked chip shrinks the transcript: keep the latest message in view when it appears.
  useEffect(() => { const el = viewport.current; if (quote && el && nearBottom.current) el.scrollTop = el.scrollHeight; }, [quote?.id]);
  useEffect(() => {
    if (screen === 'conversation' && viewport.current) {
      viewport.current.scrollTop = viewport.current.scrollHeight;
      nearBottom.current = true; setShowLatest(false);
    }
  }, [selected, screen]);
  useEffect(() => {
    const el = viewport.current;
    const count = (task?.messages.length ?? 0) + outgoing.length;
    const appended = count - lastCount.current;
    lastCount.current = count;
    if (screen === 'conversation' && nearBottom.current && el) {
      if (appended > 0 && appended < 4 && typeof el.scrollTo === "function") el.scrollTo({ top: el.scrollHeight, behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
      else el.scrollTop = el.scrollHeight;
    }
  }, [task?.updated, task?.messages.length, history.messages.length, outgoing, screen]);
  useEffect(() => {
    const el = viewport.current;
    if (!compactCommander || !el || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => {
      if (nearBottom.current) el.scrollTop = el.scrollHeight;
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [compactCommander, selected]);
  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function refresh() {
      // A manual check was already marked in flight by the tap; other reasons are recorded here.
      const reason = attemptReason.current; attemptReason.current = 'poll';
      if (reason !== 'manual') attempt(reason);
      try {
        const next = await client.snapshot(controller.signal, snapshotThread);
        if (controller.signal.aborted) return;
        setData({ ...next, threads: trackThreadRecency(next.threads) }); loadedRef.current = true; setLoaded(true); setPathRefreshing(false); succeeded(); writeSnapshotCache(next, (event, detail) => { console.warn('[companion-cache]', JSON.stringify({ event, ...detail })); client.log?.(event, detail); });
        snapshotAt.current = Date.now();
        for (const [id, c] of classifiedBubbles.current) {
          const t = next.threads.find(x => x.id === c.thread);
          const queueIndex = t?.queue?.findIndex(item => item.id === `phone:${id}`) ?? -1;
          if (t && queueIndex >= 0 && !misclassWarned.current.has(id)) {
            misclassWarned.current.add(id);
            logMisclassified({ env: 'mobile', thread: c.thread, id, disposition: 'bubble', status: t.status, queued: t.queued, queuePaused: !!t.queuePaused, queueIndex, queueLength: t.queue?.length ?? 0, unreflectedLocal: countUnreflected(live.current.outgoing.filter(m => m.id !== id), c.thread, t.messages, t.deliveredRequests), snapshotAgeMs: 0 });
          } else if (Date.now() - c.at > 120_000 && !live.current.outgoing.some(m => m.id === id)) classifiedBubbles.current.delete(id);
        }
        setOutgoing(old => old.filter(message => {
          if (!message.acknowledged) return true;
          const thread = next.threads.find(t => t.id === message.thread);
          // Once a real queue owns the message, clearing/deleting it must not revive a chat bubble.
          if ((!message.startsTurn || thread?.queuePaused || thread?.queueError) && thread?.queue?.some(item => item.id === `phone:${message.id}`)) return false;
          return thread?.deliveredRequests ? !thread.deliveredRequests.includes(`phone:${message.id}`) : (thread?.messages.filter(m => m.role === 'user' && m.text === message.prompt).length || 0) < message.ordinal;
        }));
      } catch (e) {
        if (controller.signal.aborted) return;
        const reason = String(e instanceof Error ? e.message : e);
        if (!loadedRef.current && hasCache) { console.warn('[companion-cache]', JSON.stringify({ event: 'companion.cache_stale', error: reason.slice(0, 200) })); client.log?.('companion.cache_stale', { error: reason.slice(0, 200) }); }
        failed(reason);
      }
      if (!controller.signal.aborted) timer = setTimeout(refresh, nextDelay(document.visibilityState === 'visible'));
      else tracePoll('snapshot', false, 'aborted-before-reschedule');
    }
    const foreground = () => { if (document.visibilityState === 'visible') { if (attemptReason.current !== 'manual') attemptReason.current = 'foreground'; setRetry(value => value + 1); } };
    document.addEventListener('visibilitychange', foreground);
    const network = (navigator as Navigator & { connection?: EventTarget }).connection;
    const pathChanged = () => { setPathRefreshing(true); foreground(); };
    window.addEventListener('online', pathChanged);
    network?.addEventListener('change', pathChanged);
    tracePoll('snapshot', true);
    void refresh();
    return () => { tracePoll('snapshot', false, 'cleanup'); controller.abort(); clearTimeout(timer); document.removeEventListener('visibilitychange', foreground); window.removeEventListener('online', pathChanged); network?.removeEventListener('change', pathChanged); };
  }, [client, retry, snapshotThread, attempt, succeeded, failed, nextDelay, hasCache]);
  /** Diagnostics for the Mac's native.log (`companion.client`); never throws and never carries message text. */
  const clog = (event: string, detail: Record<string, unknown> = {}) => { try { client.log?.(event, detail); } catch (e) { console.error('[client-log]', event, e); } };
  /** Quote action from the transcript. A Mac that does not understand quotes says so on screen instead of dropping the quote later. */
  function quoteMessage(message: Message) {
    if (!quotesSupported) { setError('Update Freddai on your Mac to quote messages.'); return; }
    setError('');
    quoteDrafts.set(key, buildQuote(message));
    textarea.current?.focus();
  }
  async function send(e?: FormEvent, nativeText?: string, nativeFiles: NativeFile[] = [], steer = false) {
    e?.preventDefault();
    const sendBegan = Date.now();
    const fromNative = nativeText !== undefined;
    const prompt = fromNative ? nativeText : draft;
    // The native composer clears itself on send, so a rejected send must hand the text back.
    const reject = (message: string) => {
      if (fromNative) jsTrace(`composerSend.ignored reason=${message.replace(/\s+/g, ' ').slice(0, 120)}`);
      if (screen === 'new' && managerNew) clog('manager.first_send.rejected', { project: managerNew, error: message });
      if (fromNative) { void setNativeComposerText(prompt, nativeFiles); setError(message); }
    };
    if (working || staging || !prompt.trim()) { reject(!connected ? 'Your Mac is disconnected. Message not sent.' : 'Another action is in progress. Message not sent.'); return; }
    const isNew = screen === 'new';
    const firstManagerMessage = isNew && !!managerNew;
    if (firstManagerMessage ? !connected || !client.commander?.ensureManager : isNew ? !newReady : !task?.canReply || task.messagesLoaded === false) { reject(firstManagerMessage ? 'Your Mac cannot start a project manager right now. Message not sent.' : isNew ? 'Choose a project and coding agent that are ready on your Mac. Message not sent.' : 'This thread cannot take a reply right now. Message not sent.'); return; }
    const sendQuote = isNew ? undefined : quote;
    if (sendQuote && !quotesSupported) { const message = 'Update Freddai on your Mac to quote messages. Message not sent.'; reject(message); setError(message); return; }
    const limit = attachmentLimitError(nativeFiles);
    if (limit || (nativeFiles.length && !client.attachPath)) { reject(limit || 'Attachments are not available in this build. Message not sent.'); return; }
    // The manager is created lazily by its first message: ensure it, then launch the thread in the returned manager project like Master Chief's first message.
    let managerTarget: { project: string; thread: string } | null = null;
    if (firstManagerMessage) {
      setWorking(true); setError('');
      const ensureStarted = Date.now();
      clog('manager.first_send.begin', { project: managerNew, native: fromNative, connected, relay: connection.state });
      try {
        const created = await client.commander!.ensureManager!(managerNew!);
        managerTarget = { project: created.project.id, thread: created.thread_id ?? '' };
        clog('manager.first_send.ensure_ok', { project: managerNew, manager: created.project.id, thread: created.thread_id ?? null, ms: Date.now() - ensureStarted });
      } catch (e) {
        const text = `Couldn't start the manager: ${e instanceof Error ? e.message : String(e)}. Message not sent.`;
        console.error('[manager] manager_ensure failed', { project: managerNew }, e);
        clog('manager.first_send.ensure_failed', { project: managerNew, error: e instanceof Error ? e.message : String(e), ms: Date.now() - ensureStarted });
        reject(text); setError(text);
        if (!fromNative) setDrafts(old => ({ ...old, [key]: old[key] || prompt }));
        return;
      } finally { setWorking(false); }
    }
    const sentKey = key;
    // A retry of the same native text keeps its request id; different text gets a new one.
    const signature = JSON.stringify([prompt, nativeFiles.map(file => file.path), sendQuote?.id]);
    if (fromNative && nativePrompts.current[sentKey] !== signature) delete requestIds.current[sentKey];
    if (fromNative) nativePrompts.current[sentKey] = signature;
    const requestId = requestIds.current[sentKey] ||= crypto.randomUUID();
    // Native files show in the pending bubble right away; their real ids come from the upload below.
    const sentFiles: Attachment[] = fromNative ? nativeFiles.map(file => ({ id: file.path, name: file.name, bytes: file.bytes, mime: file.mime, sha256: '' })) : files;
    const baseOptions = { agent: selection.agent, model: selection.model.trim() || null, effort: selection.effort === 'default' ? null : selection.effort, speed: selection.speed === 'fast' ? 'fast' : null, permission_mode: supportsPermissions(provider) ? permission : undefined, update_agent_controls: true };
    const matching = task?.messages.filter(m => m.role === 'user' && m.text === prompt).length || 0;
    const ordinal = isNew ? 1 : Math.max(matching, ...outgoing.filter(m => m.thread === selected && m.prompt === prompt).map(m => m.ordinal)) + 1;
    const targetThread = managerTarget ? managerTarget.thread : isNew ? '' : selected;
    const message: Outgoing = { id: requestId, thread: targetThread, project: managerTarget ? managerTarget.project : isNew ? newProject : task!.project, prompt, ordinal, startsTurn: steer || classifySend(targetThread, requestId, { isNew: isNew && !targetThread }), acknowledged: false, attachments: sentFiles, nativeFiles,
      ...(managerTarget ? { manager: true } : {}),
      ...(managerTarget ? {} : { assistant: assistant || undefined, options: { ...baseOptions, ...(steer && { steer }), ...(sendQuote && { quote: sendQuote }) } }) };
    try { saveOutbox([...outgoing, message]); if (managerTarget) clog('manager.first_send.outbox_saved', { project: message.project, id: requestId, thread: targetThread || null }); }
    catch (e) { if (managerTarget) clog('manager.first_send.outbox_failed', { project: message.project, error: e instanceof Error ? e.message : String(e) }); reject('Could not save the message on this device. Free storage and try again.'); setError('Could not save the message on this device.'); return; }
    deliveryNavigation.current[requestId] = navigationRevision.current;
    if (isNew && !managerTarget) saveLastAssistant(message.project, message.assistant);
    setOutgoing(old => [...old, message]); trackLive(message);
    if (sendQuote) quoteDrafts.clear(sentKey);
    // The manager already had a conversation (a race with another device): go straight to it; nothing launches a new thread.
    if (managerTarget?.thread) { setSelected(managerTarget.thread); setScreenState('conversation'); setProjectSheet(sheet => sheet && { ...sheet, thread: managerTarget!.thread }); }
    nearBottom.current = true;
    noteSend(fromNative ? null : textarea.current, { voice: consumeVoice(sentKey) });
    if (!fromNative) { setDrafts(old => ({ ...old, [sentKey]: '' })); setAttachments(old => ({ ...old, [sentKey]: [] })); }
    delete requestIds.current[sentKey];
    setError('');
    if (fromNative) jsTrace(`composerSend.ok route=${managerTarget ? 'manager-first' : isNew ? 'start' : message.startsTurn ? 'reply-start' : 'queue'} ms=${Date.now() - sendBegan}`);
  }
  useEffect(() => {
    for (const [id, name] of [...dashboardSends.current]) {
      const item = outgoing.find(m => m.id === id);
      if (item?.acknowledged) dashboardSends.current.delete(id);
      else if (item?.blocked) {
        dashboardSends.current.delete(id);
        console.warn('[voice]', 'dashboard send blocked', { project: name, error: item.deliveryError });
        setError(`Couldn't send to ${name}: ${item.deliveryError || 'delivery failed'}`);
      }
    }
  }, [outgoing]);
  const deliveryInFlight = useRef(false);
  const [delivering, setDelivering] = useState('');
  const [deliveryTick, setDeliveryTick] = useState(0);

  const deliveryToken = useRef(0);
  useEffect(() => { try { saveOutbox(outgoing); } catch { setError('Message queue storage is full. Keep this app open until messages are delivered.'); } }, [outgoing]);
  // 1s clock while anything is unsent: drives the backoff timer and the "retrying in Ns" status.
  const hasUnsent = outgoing.some(item => !item.acknowledged);
  useEffect(() => {
    if (!hasUnsent) return;
    const timer = setInterval(() => setDeliveryTick(value => value + 1), 1_000);
    return () => clearInterval(timer);
  }, [hasUnsent]);
  // Network path change, foreground, focus and host reconnect all retry immediately and reset the backoff.
  const retryNow = useCallback((reason: string) => {
    if (!hasUnsent) return;
    console.info('[companion-outbox]', JSON.stringify({ event: 'retry_trigger', reason, online: navigator.onLine }));

    setOutgoing(old => old.map(m => m.acknowledged ? m : { ...m, retryAt: undefined }));
    setDeliveryTick(value => value + 1);
  }, [hasUnsent]);
  useEffect(() => {
    const online = () => retryNow('online');
    const foreground = () => { if (document.visibilityState === 'visible') retryNow('foreground'); };
    const focus = () => retryNow('focus');
    window.addEventListener('online', online); window.addEventListener('focus', focus); document.addEventListener('visibilitychange', foreground);
    const network = (navigator as Navigator & { connection?: EventTarget }).connection;
    network?.addEventListener('change', online);
    return () => { window.removeEventListener('online', online); window.removeEventListener('focus', focus); document.removeEventListener('visibilitychange', foreground); network?.removeEventListener('change', online); };
  }, [retryNow]);
  const wasConnected = useRef(connected);
  useEffect(() => { if (connected && !wasConnected.current) retryNow('host-reconnected'); wasConnected.current = connected; }, [connected, retryNow]);
  // Show and tells waiting for the Mac retry here, at app level, so they send whether or not the Show and tell screen is open.
  useWalkDriver(client, connected);
  const waitingWalks = useWalkSnapshot().walks.length;
  useEffect(() => {
    const pending = outgoing.filter(item => !item.acknowledged);
    const message = pending.find((item, index) => !item.blocked && !item.replyTo && (item.retryAt ?? 0) <= Date.now() &&
      (!item.thread || !pending.slice(0, index).some(earlier => earlier.thread === item.thread)));
    if (!message || message.replyTo || message.blocked || !connected || deliveryInFlight.current) return;
    deliveryInFlight.current = true;
    const token = ++deliveryToken.current;
    const attempt = (message.attempts ?? 0) + 1;
    const startedAt = Date.now();
    const log = (result: string, error?: string) => { jsTrace(`composerSend.delivery result=${result} attempt=${attempt} ms=${Date.now() - startedAt}${error ? ` err=${error.replace(/\s+/g, ' ').slice(0, 100)}` : ''}`); return console.info('[companion-outbox]', JSON.stringify({ event: 'delivery_attempt', id: message.id, attempt, thread: message.thread || null, files: (message.nativeFiles?.length ?? 0) + message.attachments.length, connected, online: navigator.onLine, relayHint: connection.state, result, error, ms: Date.now() - startedAt })); };
    setDelivering(message.id);
    setOutgoing(old => old.map(m => m.id === message.id ? { ...m, attempts: attempt } : m));

    // A dead socket after a network switch must not wedge the queue: abandon the attempt and retry (the host dedupes by request id).
    const timeout = () => {
      if (deliveryToken.current !== token) return;
      deliveryToken.current++; deliveryInFlight.current = false; setDelivering('');
      const deliveryError = 'No response from your Mac after 120s';
      log('watchdog_timeout', deliveryError);
      if (message.manager) clog('manager.first_send.delivery_failed', { id: message.id, project: message.project, attempt, error: deliveryError, retryable: true, ms: Date.now() - startedAt });
      const retryAt = Date.now() + retryDelayMs(attempt);
      setOutgoing(old => old.map(m => m.id === message.id ? { ...m, uploadStatus: undefined, deliveryError, retryAt } : m));
    };
    let watchdog = setTimeout(timeout, 120_000);
    void (async () => {
      try {
        const sentFiles = [...message.attachments];
        for (const [index, file] of (message.nativeFiles || []).entries()) {
          setOutgoing(old => old.map(m => m.id === message.id ? { ...m, uploadStatus: `Uploading ${index + 1} of ${message.nativeFiles!.length}: ${file.name}…` } : m));
          uploaded.current[file.path] ||= await client.attachPath!(file, percent => {
            if (deliveryToken.current !== token) return;
            clearTimeout(watchdog);
            watchdog = setTimeout(timeout, 120_000);
            const uploadStatus = `Uploading ${index + 1} of ${message.nativeFiles!.length}: ${file.name} · ${percent}%`;
            setOutgoing(old => old.map(m => m.id === message.id ? { ...m, uploadStatus } : m));
          });
          if (deliveryToken.current !== token) return;
          sentFiles[index] = uploaded.current[file.path];
        }
        setOutgoing(old => old.map(m => m.id === message.id ? { ...m, uploadStatus: undefined } : m));
        const options = { ...message.options, attachments: sentFiles.map(file => file.id) };
        const existing = message.thread || await chiefThreadId(rawData.projects.find(p => p.id === message.project));
        const thread = existing || await client.start({ project: message.project, assistant: message.assistant, prompt: message.prompt, requestId: message.id, options });
        if (existing) await client.reply({ thread, prompt: message.prompt, requestId: message.id, options });
        if (deliveryToken.current !== token) return;
        for (const destination of dictationDestinations.current.values()) {
          if (destination.id === message.id) destination.thread = thread;
        }
        setOutgoing(old => old.map(m => m.id === message.id ? { ...m, thread, acknowledged: true, uploadStatus: undefined, deliveryError: undefined }
          : m.replyTo === message.id ? { ...m, thread, replyTo: undefined } : m));
        if (!message.thread && navigationRevision.current === deliveryNavigation.current[message.id]) {
          // From the new-thread sheet, stay in the sheet and show the conversation; otherwise navigate as before.
          if (threadSheetRef.current) { setSelected(thread); setScreenState('conversation'); setProjectSheet(sheet => sheet && { ...sheet, thread }); }
          else { setSelected(thread); setScreen('conversation'); }
        }
        if (message.nativeFiles?.length) void discardNativeFiles(message.nativeFiles.map(file => file.path)).catch(console.error);
        log('ok');
        if (message.manager) clog('manager.first_send.delivered', { id: message.id, project: message.project, thread, attempt, ms: Date.now() - startedAt });
        setRetry(v => v + 1);
      } catch (e) {
        const deliveryError = e instanceof Error ? e.message : String(e);
        if (deliveryToken.current !== token) { log('late_failure_ignored', deliveryError); return; }
        if (message.manager) clog('manager.first_send.delivery_failed', { id: message.id, project: message.project, attempt, error: deliveryError, retryable: retryableDelivery(deliveryError), ms: Date.now() - startedAt });
        if (!retryableDelivery(deliveryError)) {
          log('blocked', deliveryError);
          setOutgoing(old => old.map(m => m.id === message.id ? { ...m, uploadStatus: undefined, deliveryError, blocked: true } : m));
          return;
        }
        log('retryable_failure', deliveryError);
        const retryAt = Date.now() + retryDelayMs(attempt);
        setOutgoing(old => old.map(m => m.id === message.id ? { ...m, uploadStatus: undefined, deliveryError, retryAt } : m));
      } finally {
        clearTimeout(watchdog);
        if (deliveryToken.current === token) { deliveryInFlight.current = false; setDelivering(''); }
      }
    })();
  }, [outgoing, connected, client, deliveryTick]);

  async function respond(allow: boolean, answers: Record<string, unknown>, scope?: "session") {
    if (!connected || working || !task?.pending) throw new Error('Decision could not be sent. Try again when connected.');
    setError(''); setWorking(true);
    try {
      await client.respond({ thread: task.id, requestId: JSON.stringify(task.pending.request_id ?? task.pending.id), allow, answers, scope });
      setRetry(v => v + 1);
    } catch (e) { setError(e instanceof Error ? e.message : String(e)); throw e; }
    finally { setWorking(false); }
  }
  const busyThread = !!task && ['starting', 'running', 'waiting'].includes(task.status);
  const { pendingFor, run: runPending } = usePendingThreadActions(rawData.threads);
  const pendingAction = task ? pendingFor(task.id) : null;
  // Latest values for send sites that run after an await (dictation, voice call): classification must use
  // the state at delivery time, not the render that started the recording.
  const live = useRef<{ task: typeof task; outgoing: Outgoing[]; threads: typeof data.threads; selected: string }>({ task, outgoing, threads: rawData.threads, selected });
  live.current = { task, outgoing, threads: rawData.threads, selected };
  const snapshotAt = useRef(0);
  /** Make a just-queued message visible to the next classification before React re-renders. */
  const trackLive = (message: Outgoing) => { live.current.outgoing = [...live.current.outgoing, message]; };
  // Messages classified 'bubble' at send time, watched for later showing up in the host queue (see the snapshot effect).
  const classifiedBubbles = useRef(new Map<string, { thread: string; at: number }>());
  const misclassWarned = useRef(new Set<string>());
  /** The single send-time classification used by every mobile send site. Logs one structured line. */
  function classifySend(thread: string, id: string, opts: { isNew?: boolean; extraInFlight?: number } = {}): boolean {
    const { outgoing: liveOutgoing, threads } = live.current;
    const target = threads.find(t => t.id === thread);
    const unreflectedLocal = (opts.isNew ? 0 : countUnreflected(liveOutgoing, thread, target?.messages, target?.deliveredRequests)) + (opts.extraInFlight ?? 0);
    const queued = Math.max(target?.queued ?? 0, target?.queue?.length ?? 0);
    const disposition = sendDisposition({ isNewThread: opts.isNew, status: target?.status, queued, queuePaused: target?.queuePaused, queueError: target?.queueError, unreflectedLocal });
    logClassified({ env: 'mobile', thread, id, disposition, status: target?.status, queued, queuePaused: !!target?.queuePaused, unreflectedLocal, ...(snapshotAt.current ? { snapshotAgeMs: Date.now() - snapshotAt.current } : {}) });
    if (disposition === 'bubble') classifiedBubbles.current.set(id, { thread, at: Date.now() });
    return disposition === 'bubble';
  }
  const nativeConversation = nativeShell && screen === 'conversation';
  const nativeNew = nativeShell && screen === 'new';
  // Commander and (in the native shell) every regular thread share the translucent floating header; the native bar draws the buttons on its row.
  const floatingHeader = isChiefChat || nativeConversation || (nativeNew && managerFirstRun);
  useEffect(() => { if (!isChiefChat) setSheetOpen(false); }, [isChiefChat]);

  // Model catalog for the native pills (only Codex has one; Claude uses fixed aliases, like AgentControls).
  const modelKey = `${screen === 'new' ? `new:${newProject}:${assistant}` : `${selected}:${conversationAgent}`}:${provider || ''}`;
  useEffect(() => {
    if (!(nativeNew || nativeConversation) || (provider !== 'codex' && provider !== 'ollama') || !client.models || !connected) return;
    let live = true;
    loadModels().then(list => { if (live) setModels({ key: modelKey, list }); })
      .catch(e => { if (live) setError(`Couldn’t load models: ${e instanceof Error ? e.message : String(e)}`); });
    return () => { live = false; };
  }, [nativeNew, nativeConversation, provider, modelKey, connected, client, loadModels]);
  const modelList = models.key === modelKey ? models.list : [];
  const pickerBusy = !connected || working;
  async function choose(title: string, options: PickerOption[], selected?: string): Promise<string | null> {
    try { return await pickOption({ title, options, selected }); }
    catch (e) { setError(`Native shell: ${e instanceof Error ? e.message : String(e)}`); return null; }
  }
  async function pickProject() {
    const id = await choose('Project', projectOptions(scopedData.projects, data.threadList?.projectNameUppercase), newProject);
    if (id && id !== newProject) { setNewProject(id); delete requestIds.current.new; }
  }
  async function pickAssistant() { await pickComposerSettings(); }
  async function pickComposerSettings() {
    const project = screen === 'new' ? newProjectData : conversationProject;
    const current = screen === 'new' ? assistant : conversationAgent;
    const picked = await chooseAssistantSettings(choose, project?.assistants || [], current, false, data.modelConfiguration, data.productUsage, selection.model);
    if (!picked) return;
    const nextProvider = project?.assistants?.find(a => a.id === picked.agent)?.provider || provider;
    const catalog = picked.model === '__custom' && client.models ? await client.models(screen === 'new' ? { project: newProject, assistant: picked.agent } : { thread: selected, assistant: picked.agent }) : [];
    const result = picked.model === '__custom' ? await chooseSelection(choose, nextProvider, catalog, selection, data.modelConfiguration, true) : { model: picked.model, effort: 'default' };
    if (!result) return;
    const { model, effort, speed } = result;
    const key = screen === 'new' ? `new:${newProject}:${picked.agent}:${nextProvider || ''}` : controlKey;
    if (screen === 'new') { rememberAssistant(newProject, picked.agent); delete requestIds.current.new; }
    setControls(old => ({ ...old, [key]: { permission, selection: { agent: picked.agent, model, effort, speed } } }));
  }
  async function pickModel() {
    const result = await chooseSelection(choose, provider, modelList, selection, data.modelConfiguration);
    if (!result) return;
    setControls(old => ({ ...old, [controlKey]: { selection: { ...selection, ...result }, permission } }));
  }
  /** Records the choice, and on a live thread applies it to the running turn now (mirrors desktop). Failures show in the error banner. */
  function changePermission(mode: PermissionMode) {
    setControls(old => ({ ...old, [controlKey]: { selection, permission: mode } }));
    if (screen === 'new' || !task || !busyThread) return;
    client.setPermissionMode({ thread: task.id, mode }).then(() => setRetry(v => v + 1)).catch(e => {
      console.error(JSON.stringify({ event: 'mobile.permission_mode_live_failed', thread: task.id, mode, error: String(e) }));
      setError(`Could not switch access mode on the running thread: ${e instanceof Error ? e.message : String(e)}`);
    });
  }
  async function pickPermission() {
    const mode = await choose('Permissions', PERMISSION_OPTIONS, permission);
    if (mode === 'ask' || mode === 'bypass') changePermission(mode);
  }
  const rememberAssistant = (project: string, id: string) => { setNewAssistants(old => ({ ...old, [project]: id })); saveLastAssistant(project, id); };
  const launchingNew = outgoing.filter(m => !m.thread && deliveryNavigation.current[m.id] === navigationRevision.current);
  const home = <div className="companion-home">
    {!ready ? <ConnectionLoading down={connection.state === 'down'} /> : <MascotHero line="What should we work on today?" size={112}/> }
    {ready && <div className="companion-pills" role="group" aria-label="New thread options">
      <Pill icon={<FolderGit2 size={14}/>} label="Project" value={projectName(newProjectData?.name) || (loaded ? 'Choose a project' : connection.state === 'down' ? 'Waiting for your Mac' : 'Loading…')} disabled={pickerBusy || !data.projects.length} onClick={() => void pickProject()}/>
      {(provider || newProjectData?.assistants) && <Pill icon={<Bot size={14}/>} label="Coding agent" value={selectedAssistant ? assistantLabel(selectedAssistant) : provider ? providerName(provider) : 'Choose a coding agent'} disabled={pickerBusy || !newProjectData?.assistants?.length} onClick={() => void pickAssistant()}/>}
    </div>}
    {loaded && !newProjectData && <p className="new-thread-project-required" role="status">Choose a project above to send your message.</p>}
    {loaded && !data.projects.some(p => p.canStart) && <p className="companion-home-note">Projects must be ready to run on your Mac.</p>}
  </div>;
  const firstRun = managerScope ? <ManagerFirstRun name={managerScope.projectName} objective={managedProject?.objective} disabled={!connected || working || !client.commander?.ensureManager} starting={working} error={error} onSend={text => void send(undefined, text)} /> : null;
  // Conversation and New thread get the native bar + drawer; the web threads screen exists only outside the native shell.
  // The connecting screen is for a true first load only: nothing from the Mac yet and nothing saved. Afterwards the view stays and the avatar shows syncing.
  const dashboardLoading = screen === 'dashboard' && !ready;
  const syncing = ready && connection.state !== 'down' && (!loaded || connection.failureCount > 0 || pathRefreshing);
  const staleDown = !loaded && hasCache && connection.state === 'down';
  const nativeBar = nativeShell && screen !== 'threads';
  const nativeTitle = task?.title || 'Conversation';
  const projectSheetName = projectName(data.projects.find(p => p.id === projectSheet?.project)?.name) || 'Project';
  useEffect(() => {
    if (!nativeShell) return;
    void (dashboardReviewing ? setNativeMode('callReview', { title: 'Review command', threadSheet: true }) : dashboardLoading || screen === 'schedules' || screen === 'showandtell' || screen === 'scout' || (screen === 'boards' && !threadSheet) || officeExpanded && screen === 'dashboard' ? setNativeMode('other') : screen === 'conversation'
      ? setNativeMode(isChiefChat ? 'commander' : 'conversation', { title: isCommander ? commanderProject!.name : managerScope ? `${managerScope.projectName} manager` : nativeTitle, placeholder: busyThread ? 'Draft your next message…' : 'Message', threadSheet, ...(projectSheet?.thread ? { back: true } : {}) })
      : screen === 'project' ? setNativeMode('project', { title: projectSheetName, threadSheet: true })
      : screen === 'boards' ? setNativeMode('board', { title: 'Board', threadSheet: true })
      : screen === 'new' && managerScope ? setNativeMode('commander', { title: `${managerScope.projectName} manager`, placeholder: 'Message the manager', threadSheet, back: true })
      : screen === 'new' ? setNativeMode('new', { title: 'New thread', placeholder: 'What should we work on?', threadSheet })
      : screen === 'dashboard' ? setNativeMode('dashboard', { title: 'Dashboard' }) : setNativeMode('other')).catch(e => setError(`Native shell: ${e instanceof Error ? e.message : String(e)}`));
  }, [theme, dashboardLoading, nativeShell, screen, nativeTitle, busyThread, dashboardReviewing, dashboardCall, threadCallState, callStageOpen, officeExpanded, isChiefChat, managerScope?.projectName, threadSheet, projectSheet?.thread, projectSheetName]);
  // Launch: native companions open on Dashboard with the drawer closed. New thread stays an explicit action.
  const launched = useRef(false);
  useEffect(() => {
    if (!nativeShell || launched.current) return;
    launched.current = true;
    setScreen('dashboard');
  }, [nativeShell]);
  // The home needs a project: last used if it still exists, else the first one that can start threads.
  useEffect(() => {
    if (screen !== 'new' || managerNew || !loaded || scopedData.projects.some(p => p.id === newProject && p.canStart)) return;
    setNewProject(pickNewProject(scopedData.projects, project, savedLastProject()));
  }, [nativeShell, screen, loaded, data.projects, data.workspaces, workspace, newProject, project]);
  useEffect(() => { if (nativeShell && screen === 'new' && newProject) saveLastProject(newProject); }, [nativeShell, screen, newProject]);
  // Push-to-talk dictation: the mic only shows while the Mac reports voice enabled + ready, rechecked at most every 30 s.
  const voiceReady = useRef(false), voiceCheckedAt = useRef(0), voiceRevision = useRef(0);
  const [voiceStatusError, setVoiceStatusError] = useState('');
  const visibleError = error || voiceStatusError;
  function dictationSucceeded() {
    // A completed transcription is newer evidence than any pending status request.
    voiceRevision.current++;
    voiceReady.current = true;
    setVoiceStatusError('');
  }
  const checkVoice = useCallback(async (force: boolean) => {
    if (!nativeShell || !client.voice) return;
    if (!force && Date.now() - voiceCheckedAt.current < 30_000) return;
    voiceCheckedAt.current = Date.now();
    const revision = ++voiceRevision.current;
    let ready = voiceReady.current;
    try {
      const status = await client.voice();
      if (!dictationLive.current || revision !== voiceRevision.current) return;
      ready = !!status.enabled && !!status.ready;
      setVoiceStatusError('');
      console.info('[voice]', 'status', status);
    }
    catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      console.warn('[voice]', 'status check failed; retaining last readiness', message);
      if (!dictationLive.current || revision !== voiceRevision.current) return;
      // A failed poll is not evidence that working dictation has become unavailable.
      setVoiceStatusError(voiceReady.current ? '' : `Couldn’t check dictation availability: ${message}`);
    }
    voiceReady.current = ready;
    await setNativeVoice(ready && !callActiveRef.current).catch(e => setError(`Native shell: ${e instanceof Error ? e.message : String(e)}`));
  }, [nativeShell, client]);
  useEffect(() => {
    if (!nativeShell || !client.voice) return;
    if (!connected) { voiceCheckedAt.current = 0; return; }
    void checkVoice(true);
    const tick = setInterval(() => void checkVoice(false), 30_000);
    const foreground = () => { if (document.visibilityState === 'visible') void checkVoice(false); };
    document.addEventListener('visibilitychange', foreground);
    return () => { clearInterval(tick); document.removeEventListener('visibilitychange', foreground); window.removeEventListener('online', foreground); };
  }, [nativeShell, client, connected, checkVoice]);
  useEffect(() => { if (nativeShell) void setNativeVoice(voiceReady.current && !callActive, 'idle').catch(() => {}); }, [nativeShell, callActive]);
  // Capture each recording's destination and controls before joining the transcription FIFO.
  dictationView.current = `${screen}:${key}:${newProject}`;
  function dictate(path: string, capturedDraft?: RecordedDraft) {
    if (!client.transcribe) {
      setError('Dictation is not available in this build.'); void discardNativeFiles([path]).catch(() => {});
      // The native composer was already emptied when recording stopped; hand the typed text and attachments back.
      if (capturedDraft && (capturedDraft.text || capturedDraft.files.length)) void setNativeComposerText(capturedDraft.text, capturedDraft.files).catch(() => {});
      return;
    }
    const sequence = ++dictationSequence.current;
    const destinationView = dictationView.current;
    const revision = navigationRevision.current;
    const draftOnly = !connected || working || staging || (screen === 'new' && !newReady) || (screen !== 'new' && screen !== 'conversation') || (screen === 'conversation' && (!task || task.messagesLoaded === false || (!task.canReply && !busyThread)));
    const targetThread = screen === 'conversation' ? selected : '';
    const targetProject = screen === 'new' ? newProject : task?.project || newProject;
    const targetKey = key;
    // Gives the typed text (and attachments) back when nothing was sent; never drops them silently.
    const restoreDraft = async () => {
      if (!capturedDraft || (!capturedDraft.text.trim() && !capturedDraft.files.length)) return;
      if (dictationSequence.current === sequence && dictationView.current === destinationView) await setNativeComposerText(capturedDraft.text, capturedDraft.files);
      else setDrafts(old => ({ ...old, [targetKey]: [capturedDraft.text.trim(), old[targetKey]].filter(Boolean).join(' ') }));
    };
    const options = { agent: selection.agent, model: selection.model.trim() || null, effort: selection.effort === 'default' ? null : selection.effort, speed: selection.speed === 'fast' ? 'fast' : null,
      permission_mode: supportsPermissions(provider) ? permission : undefined, update_agent_controls: true };
    const group = `${revision}:${targetProject}:${assistant}`;
    let newDestination = screen === 'new' ? dictationDestinations.current.get(group) : undefined;
    if (screen === 'new' && !newDestination) {
      newDestination = { id: '' };
      dictationDestinations.current.set(group, newDestination);
    }
    const id = crypto.randomUUID();
    const targetAssistant = assistant || undefined;
    transcriptionPending.current++;
    setError('');
    void setNativeVoice(voiceReady.current && !callActiveRef.current, 'transcribing').catch(() => {});
    const run = transcriptionTail.current.then(async () => {
      if (!dictationLive.current) return;
      try {
        const started = Date.now();
        // No in-thread progress text: the native composer shows transcription progress without moving the transcript.
        const result = await client.transcribe!({ path });
        if (!dictationLive.current) return;
        dictationSucceeded();
        console.info('[voice]', 'transcribed', { chars: result.text.length, model: result.model, audioMs: result.durationMs, roundTripMs: Date.now() - started });
        if (!result.text.trim()) {
          setError("Didn't catch anything");
          await restoreDraft();
          return;
        }
        if (!capturedDraft) {
          markVoice(targetKey);
          // Compatibility with older native bundles that still own the draft.
          if (dictationView.current === destinationView) await appendNativeComposerText(result.text, !draftOnly);
          else setDrafts(old => ({ ...old, [targetKey]: [old[targetKey], result.text].filter(Boolean).join(' ') }));
          return;
        }
        const prompt = [capturedDraft.text.trim(), result.text.trim()].filter(Boolean).join(' ');
        if (draftOnly) {
          markVoice(targetKey);
          if (dictationView.current === destinationView) await setNativeComposerText(prompt, capturedDraft.files);
          else setDrafts(old => ({ ...old, [targetKey]: [old[targetKey], prompt].filter(Boolean).join(' ') }));
          return;
        }
        const firstInNew = !!newDestination && !newDestination.id;
        if (firstInNew) newDestination!.id = id;
        const thread = targetThread || newDestination?.thread || '';
        const message: Outgoing = { id, thread, replyTo: !thread && newDestination && !firstInNew ? newDestination.id : undefined,
          project: targetProject, prompt, ordinal: 1, startsTurn: classifySend(thread, id, { isNew: !thread && !!firstInNew, extraInFlight: !thread && !firstInNew ? 1 : 0 }),
          acknowledged: false, nativeFiles: capturedDraft.files, assistant: targetAssistant, options,
          attachments: capturedDraft.files.map(file => ({ id: file.path, name: file.name, bytes: file.bytes, mime: file.mime, sha256: '' })) };
        deliveryNavigation.current[id] = revision;
        if (dictationView.current === destinationView) noteSend(null, { voice: true });
        setOutgoing(old => {
          const matching = task?.messages.filter(m => m.role === 'user' && m.text === prompt).length || 0;
          const ordinal = Math.max(matching, ...old.filter(m => m.thread === thread && m.prompt === prompt).map(m => m.ordinal)) + 1;
          return [...old, { ...message, ordinal }];
        });
        trackLive({ ...message, ordinal: 1 });
        nearBottom.current = true;
      } catch (e) {
        if (!dictationLive.current) return;
        console.warn('[voice]', 'transcribe failed', e instanceof Error ? e.message : e);
        setError(`Dictation failed: ${e instanceof Error ? e.message : String(e)}`);
        await restoreDraft().catch(() => {});
      } finally {
        transcriptionPending.current--;
        if (dictationLive.current && transcriptionPending.current === 0) void setNativeVoice(voiceReady.current && !callActiveRef.current, 'idle').catch(() => {});
      }
    });
    transcriptionTail.current = run.catch(() => {});
    return run;
  }
  const nativeDashboardContent = nativeShell && !dashboardLoading && hasNativeDashboardContent();
  const nativeSummaries = useNativeSummaries(client.summaries, nativeDashboardContent && dashboardRetained && connected);
  const nativeStats = useNativeStats(client.stats, data.threads, Date.now(), nativeDashboardContent && dashboardRetained && connected);
  const dashboardHandler = useRef<(action: DashboardAction) => void>(() => {});
  /** Delivers a dashboard-originated new thread through the outbox. -1 never equals a navigation revision, so delivery does not pull the user off the dashboard. */
  function enqueueDashboard(message: Outgoing, name: string) {
    deliveryNavigation.current[message.id] = -1;
    dashboardSends.current.set(message.id, name);
    saveLastAssistant(message.project, message.assistant);
    setOutgoing(old => old.some(m => m.id === message.id) ? old : [...old, message]);
    clearTranscribing(message.id);
  }
  dashboardHandler.current = event => { navDiagnostics.nav('dashboardAction', { action: event.action, project: event.project ?? null, inFlight: dashboardInFlight.current }); void (async () => {
    if (dashboardInFlight.current && event.action !== 'new' && !(event.action === 'voice' && event.send)) { if (event.path) void discardNativeFiles([event.path]); return; }
    if (event.action === 'toggle-hidden') { setShowHiddenProjects(value => !value); return; }
    if (event.action === 'set-threads-per-project') { setThreadsPerProject(clampThreadsPerProject(event.value)); return; }
    if ((event.action === 'hide' || event.action === 'unhide') && event.project) { await setProjectHidden(event.project, event.action === 'hide'); return; }
    if ((event.action === 'pin' || event.action === 'unpin') && event.project) { await setProjectPinned(event.project, event.action === 'pin'); return; }
    if (event.action === 'remove-workspace' && event.project && event.workspace) {
      await moveProjectWorkspace(event.project, event.workspace, null); return;
    }
    if (event.action === 'move-workspace' && event.project) {
      const choice = await choose('Move to workspace', (data.workspaces ?? []).filter(w => w.id !== event.workspace).map(w => ({ id: w.id, label: w.name })), '');
      if (choice !== null) await moveProjectWorkspace(event.project, event.workspace || null, choice);
      return;
    }
    if (event.action === 'summary') { await nativeSummaries.generate(event.project || ''); return; }
    if (event.action === 'workspace') {
      const choice = await choose('Workspace', [{ id: '', label: 'All workspaces' }, ...(data.workspaces || []).map(w => ({ id: w.id, label: w.name })), ...(client.saveWorkspaces && data.workspaces ? [{ id: '__manage_workspaces', label: 'Manage workspaces…' }] : [])], workspace);
      if (choice !== null) chooseWorkspace(choice);
      return;
    }
    if (event.action === 'organization') { setWorkspacesOpen(true); return; }
    if (event.action === 'schedules') { openSchedules(); return; }
    if (event.action === 'scout') { openScout(); return; }
    if (event.action === 'boards') { openBoards(undefined, event.project ? { kind: 'project', id: event.project } : event.workspace ? { kind: 'workspace', id: event.workspace } : undefined); return; }
    if (event.action === 'board' && event.project) { openBoardSheet(event.project); return; }
    if (event.action === 'showandtell') { openShowAndTell(); return; }
    if (event.action === 'commander') { void openCommander(true); return; }
    let pickedDashboard: { agent: string; model: string } | null = null;
    if ((event.action === 'agent' || event.action === 'dashboard-model' || event.action === 'dashboard-effort') && connected) {
      const assistants = [...new Map(data.projects.flatMap(p => p.assistants ?? []).map(a => [a.id, a])).values()];
      const source = data.projects.find(p => p.kind !== 'commander' && (!dashboardAssistant || p.assistants?.some(a => a.id === dashboardAssistant)));
      const currentModel = source && controls[dashboardControlKey(source, dashboardAssistant)]?.selection.model;
      pickedDashboard = await chooseAssistantSettings(choose, assistants, dashboardAssistant, true, data.modelConfiguration, data.productUsage, currentModel);
      if (!pickedDashboard) return;
      setDashboardAssistant(pickedDashboard.agent);
    }
    if (pickedDashboard && connected) {
      const dashboardAssistant = pickedDashboard.agent;
      const target = data.projects.find(p => p.kind !== 'commander' && (!dashboardAssistant || p.assistants?.some(a => a.id === dashboardAssistant)));
      if (!target) return;
      const chosen = dashboardAssistantFor(target, dashboardAssistant);
      const provider = chosen?.provider || target.provider;
      if (!provider) return;
      const current = controls[dashboardControlKey(target, dashboardAssistant)]?.selection ?? defaultSelection;
      const catalog = pickedDashboard.model === '__custom' && (provider === 'codex' || provider === 'ollama') && client.models ? await client.models({ project: target.id, assistant: chosen?.id }) : [];
      const result = pickedDashboard.model === '__custom' ? await chooseSelection(choose, provider, catalog, current, data.modelConfiguration, true) : { model: pickedDashboard.model, effort: 'default' };
      if (!result) return;
      const { model, effort, speed } = result;
      setControls(old => {
        const next = { ...old };
        for (const project of data.projects) {
          const assistant = dashboardAssistantFor(project, dashboardAssistant);
          if ((assistant?.provider || project.provider) !== provider) continue;
          const key = dashboardControlKey(project, dashboardAssistant);
          next[key] = { permission: old[key]?.permission ?? 'bypass', selection: { model, effort, speed } };
        }
        return next;
      });
      return;
    }
    const target = data.projects.find(p => p.id === event.project);
    if (!target) { if (event.path) { void discardNativeFiles([event.path]); await setNativeDashboard(buildDashboardModel(data, connected, dashboardAssistant, controls, false)); } return; }
    if (event.action === 'open') {
      if (desktop) { setProject(target.id); setQuery(''); setFilter('all'); setOlderPages({}); await setNativeMode('dashboard', { title: 'Dashboard', openDrawer: true }); return; }
      openProjectSheet(target.id); return;
    }
    if (event.action === 'manager') {
      // Dashboard card button: the manager chat of this project in one tap, same destination as project sheet -> Manager -> Open chat.
      if (target.kind === 'commander' || target.kind === 'manager') return;
      if (!connected || !client.commander) { setError('Connect to your Mac to open the manager.'); return; }
      // Straight into the manager chat: the snapshot already says whether this project has a manager conversation, so the sheet opens on
      // the right screen in the same render (never the thread list); the Mac's answer then corrects it if the snapshot was stale.
      const guess = managerConversationGuess(target.id);
      if (!sheetReturn.current) sheetReturn.current = { screen, selected };
      setProjectTab('threads');
      setProjectSheet({ project: target.id, thread: guess });
      setThreadSheet(true);
      if (guess) { setManagerNew(null); setSelected(guess); setScreenState('conversation'); }
      else { setManagerNew(target.id); setScreenState('new'); }
      managerFromDashboard.current = true;
      if (!(await openManagerChat(target.id, guess))) { managerFromDashboard.current = false; setManagerNew(null); setProjectSheet({ project: target.id, thread: null }); setProjectTab('manager'); setScreenState('project'); }
      return;
    }
    if (event.action === 'thread') {
      // A pending row is a message still on its way: reopen the composer for its project, never a conversation.
      if (event.thread?.startsWith('outbox:')) { openPending(event.thread); return; }
      if (data.threads.some(t => t.id === event.thread && t.project === target.id)) { openThreadSheet(event.thread!); }
      return;
    }
    const chosen = dashboardAssistantFor(target, event.assistant ?? dashboardAssistant);
    if ((!connected && event.action !== 'new') || !target.canStart || (target.assistants && !chosen)) {
      if (event.path) { void discardNativeFiles([event.path]); await setNativeDashboard(buildDashboardModel(data, connected, dashboardAssistant, controls, false)); }
      setError('Connect to your Mac and make this project ready before starting a task.'); return;
    }
    if (event.action === 'new') { startDashboard(target.id, chosen?.id); return; }
    if (event.action === 'model') {
      const provider = chosen?.provider || target.provider;
      const key = dashboardControlKey(target, chosen?.id || '');
      const current = controls[key]?.selection ?? defaultSelection;
      const catalog = (provider === 'codex' || provider === 'ollama') && client.models ? await client.models({ project: target.id, assistant: chosen?.id }) : [];
      const result = await chooseSelection(choose, provider, catalog, current, data.modelConfiguration);
      if (result) setControls(old => ({ ...old, [key]: { permission: old[key]?.permission ?? 'bypass', selection: result } }));
      return;
    }
    if (event.action !== 'voice' || !event.path) return;
    if (event.send) {
      // Send mode: transcribe and deliver straight through the outbox without the global busy lock, so several dictations can be in flight.
      const path = event.path, name = target.name, id = crypto.randomUUID();
      const fail = (reason: string, cause?: unknown) => { console.warn('[voice]', 'dashboard send failed', { project: name, reason, cause: cause instanceof Error ? cause.message : cause }); clearTranscribing(id); setError(`Couldn't send to ${name}: ${reason}`); };
      setTranscribing(old => ({ ...old, [id]: { project: target.id, status: 'Uploading recording…' } }));
      if (!client.transcribe) { void discardNativeFiles([path]).catch(() => {}); fail('Dictation is not available in this build.'); return; }
      let text: string;
      try { text = (await client.transcribe({ path }, percent => setTranscribing(old => ({ ...old, [id]: { project: target.id, status: recordingProgress(percent) } })))).text.trim(); }
      catch (e) { void discardNativeFiles([path]).catch(() => {}); fail(e instanceof Error ? e.message : String(e), e); return; }
      if (!dictationLive.current) return;
      dictationSucceeded();
      if (!text) { fail("Didn't catch anything. Hold the microphone and try again."); return; }
      const provider = chosen?.provider || target.provider, commander = target.kind === 'commander';
      const saved = controls[dashboardControlKey(target, chosen?.id || '')];
      const message: Outgoing = { id, thread: '', project: target.id, prompt: text, ordinal: 1, startsTurn: true, acknowledged: false, attachments: [],
        assistant: commander ? undefined : chosen?.id,
        options: commander ? undefined : { model: saved?.selection.model.trim() || null, effort: !saved || saved.selection.effort === 'default' ? null : saved.selection.effort, speed: saved?.selection.speed === 'fast' ? 'fast' : null,
          permission_mode: supportsPermissions(provider) ? saved?.permission ?? 'bypass' : undefined, update_agent_controls: true } };
      noteSend(null, { voice: true });
      enqueueDashboard(message, name);
      return;
    }
    dashboardInFlight.current = true; setDashboardBusy(true); setError('');
    try {
      if (!client.transcribe) { await discardNativeFiles([event.path]); throw new Error('Dictation is not available in this build.'); }
      const result = await client.transcribe({ path: event.path });
      if (!dictationLive.current) return;
      dictationSucceeded();
      if (!result.text.trim()) { setError("Didn't catch anything. Hold the microphone and try again."); return; }
      if (dashboardContext.current.screen === 'dashboard' && target.kind === 'commander') {
        // Dictation to Commander opens its chat with the transcript as a draft; release never submits it.
        await openCommander(true);
        await appendNativeComposerText(result.text, false);
      } else if (dashboardContext.current.screen === 'dashboard') {
        setDrafts(old => ({ ...old, new: [old.new, result.text].filter(Boolean).join('\n') }));
        startDashboard(target.id, chosen?.id);
        // Keep any text already typed in the native composer; release never submits it.
        await appendNativeComposerText(result.text, false);
      } else {
        // A late transcript belongs to the captured project/agent, never the newly selected conversation.
        const savedKey = `dashboard:${target.id}:${chosen?.id || ''}`;
        setDrafts(old => ({ ...old, [savedKey]: [old[savedKey], result.text].filter(Boolean).join('\n') }));
        setError(`Dictation saved for ${target.name}. Choose New thread on its dashboard card to review it.`);
      }
    } finally { dashboardInFlight.current = false; setDashboardBusy(false); }
  })().catch(e => setError(`Dashboard: ${e instanceof Error ? e.message : String(e)}`)); };
  // Voice recordings still being transcribed show up as pending rows too, under the id their outbox item will take.
  const pendingItems: Outgoing[] = [...outgoing, ...Object.entries(transcribing).filter(([id]) => !outgoing.some(m => m.id === id))
    .map(([id, entry]): Outgoing => ({ id, thread: '', project: entry.project, prompt: entry.status, ordinal: 1, startsTurn: true, acknowledged: false, attachments: [] }))];
  const dashboardModel = nativeShell ? buildDashboardModel(data, connected, dashboardAssistant, controls, dashboardBusy, Date.now(), officeExpanded, actualRead, pendingItems, showHiddenProjects, boardsAvailable && !boardsState.unavailable ? boardsState.boards : [], threadsPerProject) : null;
  if (dashboardModel?.commander && commanderData.state) { const st = commanderData.state.status; dashboardModel.commander = { ...dashboardModel.commander, needsYou: st.needs_you ?? dashboardModel.commander.needsYou, running: st.running ?? dashboardModel.commander.running, doneToday: st.done_today ?? dashboardModel.commander.doneToday }; }
  if (dashboardModel) { dashboardModel.workspaceHeight = officeHeight; dashboardModel.workspace = null; dashboardModel.message = visibleError || (commanderOnDashboard ? commanderData.error : ''); dashboardModel.summaries = nativeSummaries.summaries; dashboardModel.stats = nativeStats ?? undefined; dashboardModel.schedules = !!client.scheduleCommand; dashboardModel.scout = scoutAvailable(client, data); dashboardModel.boards = boardsAvailable && !boardsState.unavailable; dashboardModel.boardsFailed = boardsState.boards.filter(p => !p.archived && p.status === 'failed').length; dashboardModel.boardsError = boardsAvailable && !boardsState.unavailable ? boardsState.error ?? '' : ''; dashboardModel.showAndTell = !!client.showAndTellSend; }
  const sendDashboard = useRef(createChangeSender(setNativeDashboard));
  useEffect(() => {
    if (dashboardModel) void sendDashboard.current(dashboardModel).catch(e => setError(`Native dashboard: ${String(e)}`));
  });
  // The native menu calls the same handlers as the web "Thread actions" menu. Delete was already confirmed by a native alert.
  const nativeHandlers = useRef({ send: (_text: string, _files: NativeFile[], _steer: boolean) => {}, threadAction: (_p: { action?: unknown; thread?: unknown }) => {}, voiceRecorded: (_path: string, _draft?: RecordedDraft) => {}, voiceError: (_message: string) => {} });
  nativeHandlers.current = {
    voiceRecorded: (path, draft) => void dictate(path, draft),
    voiceError: message => { console.info('[voice]', 'native error', message); setError(message); },
    send: (text, files, steer) => {
      jsTrace(`composerSend.received chars=${text.length} files=${files.length} steer=${steer} screen=${screen}`);
      send(undefined, text, files, steer).catch(e => jsTrace(`composerSend.error err=${(e instanceof Error ? e.message : String(e)).replace(/\s+/g, ' ').slice(0, 120)}`));
    },
    threadAction: p => {
      if (p.action === 'organization') { setWorkspacesOpen(true); return; }
      if (p.action === 'hangup') { window.dispatchEvent(new Event(END_CALL_EVENT)); window.dispatchEvent(new CustomEvent(CALL_CONTROL_EVENT, { detail: 'hangup' })); return; }
      if (p.action === 'mute') { window.dispatchEvent(new Event(TOGGLE_MUTE_EVENT)); window.dispatchEvent(new CustomEvent(CALL_CONTROL_EVENT, { detail: 'mute' })); return; }
      // Each control reaches whichever call owns the screen: DashboardCall listens to the dashboard events, CompanionCall to CALL_CONTROL_EVENT (only one is mounted at a time).
      if (p.action === 'listenOnly') window.dispatchEvent(new Event(TOGGLE_LISTEN_EVENT));
      if (p.action === 'speak') window.dispatchEvent(new Event(TOGGLE_SPEAK_EVENT));
      if (p.action === 'callRetry') window.dispatchEvent(new Event(RETRY_CALL_EVENT));
      if (p.action === 'callDismissError') window.dispatchEvent(new Event(DISMISS_CALL_ERROR_EVENT));
      if (p.action === 'speak' || p.action === 'listenOnly' || p.action === 'callRetry' || p.action === 'callDismissError') { window.dispatchEvent(new CustomEvent(CALL_CONTROL_EVENT, { detail: p.action })); return; }
      if (p.action === 'search') { setGlobalSearchOpen(true); return; }
      if (p.action === 'call') {
        // Outside a conversation (dashboard, lists, projects) a call always opens the Master Chief thread first, so its replies stream there as text with the call controls at the bottom.
        if (!detail && !dashboardCallActive) {
          if (!commanderProject || !client.commander) { reportCallProblem('Master Chief is not available on your Mac yet', { screen }); return; }
          logCall('tap', { target: 'openCommander', screen, connected });
          pendingChiefCall.current = Date.now();
          void openCommander(true);
          return;
        }
        const target = dashboardCallActive ? 'freddai:start-dashboard-call' : 'freddai:start-call';
        logCall('tap', { target, screen, connected, dashboardCallActive, threadCallActive, hasCommanderProject: !!commanderProject, hasClientCommander: !!client.commander, hasTranscribe: !!(client.transcribe || client.transcribeAudio), hasVoice: !!client.voice, hasThread: !!task, detail });
        if (target === 'freddai:start-call' && !detail) { reportCallProblem('open a thread or start a new one first', { screen }); return; }
        window.dispatchEvent(new Event(target)); return;
      }
      if (p.action === 'agent') { if (!pickerBusy) void pickComposerSettings(); return; }
      if (p.action === 'model') { if (!pickerBusy && provider) void pickComposerSettings(); return; }
      if (p.action === 'permissions') { if (!pickerBusy && supportsPermissions(provider)) void pickPermission(); return; }
      if (p.action === 'clear_status') { void threadAction('clear_status'); return; }
      if (p.action === 'closeSheet') { closeThreadSheet(); return; }
      if (p.action === 'pin' || p.action === 'unpin') { if (typeof p.thread === 'string') void setThreadPinned(p.thread, p.action === 'pin'); else void threadAction(p.action); return; }
      createThreadActionHandler({ stop: () => void threadAction('stop'), archive: () => void threadAction('archive'), delete: () => void threadAction('delete'), review: reviewDecision })(p);
    },
  };
  const reorderBusy = useRef(false);
  const moveProject = useRef<(project: string, target: string, after: boolean) => void>(() => {});
  moveProject.current = (project, target, after) => {
    if (!connected || !client.moveProject || !data.canReorderProjects || reorderBusy.current || project === target) return;
    reorderBusy.current = true;
    void client.moveProject(project, target, after).then(order => {
      setData(previous => ({ ...previous, threadList: { ...previous.threadList, projectOrder: order } }));
    }).catch(e => setError(String(e))).finally(() => { reorderBusy.current = false; });
  };
  const openCommanderRef = useRef(() => {});
  openCommanderRef.current = openCommander;
  const openThreadSheetRef = useRef(openThreadSheet);
  openThreadSheetRef.current = openThreadSheet;
  // Simulator fixture only (dead code in other builds): VITE_COMPANION_FIXTURE_SCENARIO=nested-sheets drives thread + nested sheets for screenshot proof.
  const scenarioDataRef = useRef(rawData);
  scenarioDataRef.current = rawData;
  useEffect(() => {
    const scenario = import.meta.env.VITE_COMPANION_FIXTURE === '1' ? import.meta.env.VITE_COMPANION_FIXTURE_SCENARIO : '';
    if (!scenario || !loaded) return;
    let cancel = () => {};
    void import('./fixture-scenario').then(({ runScenario }) => {
      cancel = runScenario(scenario, { openFirstThread: () => { const t = scenarioDataRef.current.threads[0]; if (t) openThreadSheetRef.current(t.id); else console.info('[fixture-scenario] no thread to open'); }, setSettings: setWorkspacesOpen, setAddProject: setProjectBrowserOpen });
    });
    return () => cancel();
  }, [loaded]);
  // freddai://thread/<uuid> from outside the app (Safari, Notes, the native Preview): same openThreadSheet path as a notification tap.
  useDeepLinks({
    enabled: true, ready: loaded,
    onThread: id => {
      if (rawData.threads.some(t => t.id === id)) openThreadSheetRef.current(id);
      else setError(THREAD_NOT_FOUND);
    },
    onRejected: () => setError(LINK_NOT_VALID),
  });
  const threadEvents = useRef(createThreadEventHandlers({ selectThread() {}, setQuery() {}, setFilters() {}, newThread() {}, showOlder() {} }));
  threadEvents.current = createThreadEventHandlers({
    selectThread: id => { if (id === 'search:open') { setGlobalSearchOpen(true); return; } if (id.startsWith('outbox:')) { openPending(id); return; } if (id === 'commander:open') { openCommanderRef.current(); return; } openThreadSheetRef.current(id); },
    setQuery: value => { setQuery(value); setOlderPages({}); },
    workspace, setWorkspace: chooseWorkspace,
    setFilters: (nextProject, status) => { setProject(nextProject); setFilter(status); setOlderPages({}); },
    newThread: destination => { if (destination === 'freddai:add-project') setProjectBrowserOpen(true); else start(destination || undefined); },
    showOlder: id => setOlderPages(pages => bumpOlderPage(pages, id)),
    showLess: id => setOlderPages(pages => ({ ...pages, [id]: 0 })),
    setView: setNavView,
    recentPage: (action, section) => (section ? setSectionPages : setRecentPages)(pages => action === 'more' ? pages + 1 : 0),
  });
  useEffect(() => {
    if (!nativeShell) return;
    let live = true;
    const stops: (() => void)[] = [];
    const keep = (stop: () => void) => { if (live) stops.push(stop); else stop(); };
    const fail = (e: unknown) => setError(`Native shell: ${e instanceof Error ? e.message : String(e)}`);
    onDashboard(() => setScreen('dashboard')).then(keep, fail);
    onDashboardAction(event => dashboardHandler.current(event)).then(keep, fail);
    onNavBack(() => {
      const startedAt = Date.now();
      jsTrace(`navBack.received screen=${screenRef.current}`);
      navBackPendingAt.current = startedAt;
      navDiagnostics.nav('navBack', {});
      sheetBackRef.current();
      // Every navBack must end in a native mode message (the native cover waits for it); if none came, recover.
      setTimeout(() => { if (live && lastModeAt.current < startedAt) navBackRecoverRef.current(); }, 500);
    }).then(keep, fail);
    onDiagBatch(lines => { if (lines.length) client.log?.('diag', { lines }); }).then(keep, fail);
    onComposerSend((text, files, steer) => nativeHandlers.current.send(text, files, steer)).then(keep, fail);
    onVoiceRecorded((path, _duration, draft) => nativeHandlers.current.voiceRecorded(path, draft)).then(keep, fail);
    onVoiceError(message => nativeHandlers.current.voiceError(message)).then(keep, fail);
    onConnectionTap(() => nativeTapHandler.current()).then(keep, fail);
    onThreadAction(p => nativeHandlers.current.threadAction(p)).then(keep, fail);
    // A push notification tapped before this listener existed (e.g. it launched the app) is buffered natively; later taps arrive as selectThread.
    onSelectThread(p => threadEvents.current.selectThread(p)).then(keep)
      .then(() => live ? consumePendingNotification() : null)
      .then(thread => { if (live && thread) openThreadSheetRef.current(thread); })
      .catch(fail);
    onSearch(p => threadEvents.current.search(p)).then(keep, fail);
    onSetFilter(p => threadEvents.current.setFilter(p)).then(keep, fail);
    onNewThread(p => threadEvents.current.newThread(p)).then(keep, fail);
    onMoveProject(p => {
      if (typeof p.project === 'string' && typeof p.target === 'string') moveProject.current(p.project, p.target, p.after === true);
    }).then(keep, fail);
    onShowOlder(p => threadEvents.current.showOlder(p)).then(keep, fail);
    onShowLess(p => threadEvents.current.showLess(p)).then(keep, fail);
    onSetView(p => threadEvents.current.setView(p)).then(keep, fail);
    onRecentPage(p => threadEvents.current.recentPage(p)).then(keep, fail);
    return () => { live = false; stops.forEach(stop => stop()); };
  }, [nativeShell]);
  useEffect(() => onPushProblem(message => setError(message)), []);
  useEffect(() => {
    const show = (e: Event) => setError(String((e as CustomEvent<string>).detail || "Can't start call"));
    window.addEventListener(CALL_PROBLEM_EVENT, show);
    return () => window.removeEventListener(CALL_PROBLEM_EVENT, show);
  }, []);
  // The alert comes back only on the next green-to-red transition; going green clears it.
  useEffect(() => { if (connection.state !== 'down') setBannerDismissed(false); }, [connection.state]);
  // Coming back from an outage shows a brief green "Connected", then hides itself.
  useEffect(() => {
    const was = previousState.current; previousState.current = connection.state;
    if (was !== 'down' || connection.state !== 'ok') return;
    setRecovered(true); const t = setTimeout(() => setRecovered(false), 2000); return () => clearTimeout(t);
  }, [connection.state]);
  const tryAgain = () => { attemptReason.current = 'manual'; attempt('manual'); setRetry(v => v + 1); };
  const connectionInfo = describeConnection(connection);
  useEffect(() => {
    if (!nativeShell) return;
    void setNativeConnection(connection.state, connection.state === 'down' ? connectionInfo.title : undefined).catch(e => setError(`Native shell: ${e instanceof Error ? e.message : String(e)}`));
  }, [nativeShell, connection.state, connectionInfo.title]);
  const connectionTap = () => { setBannerDismissed(false); setDetailsOpen(open => !open); };
  const nativeTapHandler = useRef(connectionTap);
  nativeTapHandler.current = () => { setBannerDismissed(false); setDetailsOpen(true); };
  const showBannerNow = (connection.state === 'down' && !bannerDismissed) || detailsOpen || (recovered && connection.state === 'ok');
  const bannerPresence = usePresence(showBannerNow, 160), showBanner = bannerPresence.shown === true;
  const errorPresence = usePresence(visibleError, 160);
  useEffect(() => { if (!draft) clearVoice(key); }, [key, draft]);
  const connectionButton = <Button variant="ghost" size="icon" className="companion-conn-icon" data-state={connection.state} aria-label={connection.state === 'ok' ? 'Connected to your Mac' : connection.state === 'down' ? 'Mac disconnected' : 'Connecting to your Mac'} onClick={connectionTap}><Monitor size={18} /></Button>;
  const actionsDisabled = !connected || working || !task || !client.action;
  function reviewDecision() { document.querySelector('.thread-transcript fieldset')?.scrollIntoView({ block: 'center' }); }
  async function threadAction(operation: 'stop' | 'archive' | 'delete' | 'pin' | 'unpin' | 'clear_status') {
    if (operation === 'pin' || operation === 'unpin') {
      if (task) await setThreadPinned(task.id, operation === 'pin');
      return;
    }
    if (actionsDisabled || !task || !client.action) return;
    setError(''); setWorking(true);
    try {
      const act = async () => { await client.action!({ thread: task.id, action: operation }); };
      if (operation === 'stop') await runPending(task.id, 'stop', act); else await act();
      setConfirmDelete(false);
      if (operation === 'delete') { setSelected(''); setScreen('dashboard'); }
      else if (operation === 'archive') leaveThread();
      setRetry(value => value + 1);
    } catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    finally { setWorking(false); }
  }
  // Pins are metadata: an unrelated send/stop/archive request must not lock them.
  // Serialize pin writes so rapid toggles reach the host in the user's order.
  const pinWrites = useRef<Promise<void>>(Promise.resolve());
  async function setThreadPinned(id: string, pinned: boolean) {
    if (!connected || !client.action) { setError('Connect to your Mac to change thread pins.'); return; }
    setError('');
    const write = pinWrites.current.then(() => client.action!({ thread: id, action: pinned ? 'pin' : 'unpin' }));
    pinWrites.current = write.catch(() => {});
    try { await write; setRetry(value => value + 1); }
    catch (e) { setError(e instanceof Error ? e.message : String(e)); }
  }
  async function resumeInterruptedThread() {
    if (!connected || working || !task?.canReply || task.status !== 'interrupted' || !client.resume) return;
    setError(''); setWorking(true);
    try { await runPending(task.id, 'resume', async () => { await client.resume!({ thread: task.id, requestId: crypto.randomUUID() }); }); setRetry(value => value + 1); }
    catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    finally { setWorking(false); }
  }
  // Native shell has no web threads screen: fall back to the next most recent thread, or New thread.
  function leaveThread() {
    if (projectSheet) { backToProjectList(); return; }
    if (threadSheet) { closeThreadSheet(); return; }
    if (!nativeShell) { setScreen('threads'); return; }
    const next = selectThreads(data, '', '', 'all', 'recent', read).find(t => t.id !== selected);
    if (next) { setSelected(next.id); setScreen('conversation'); } else start();
  }
  function openPending(row: string) {
    const id = row.slice('outbox:'.length);
    const item = pendingItems.find(m => m.id === id);
    if (!item) return;
    startDashboard(item.project, item.assistant);
    deliveryNavigation.current[id] = navigationRevision.current;
  }
  function startDashboard(destination: string, assistant?: string) {
    if (assistant) setNewAssistants(old => ({ ...old, [destination]: assistant }));
    start(destination, true);
    const savedKey = `dashboard:${destination}:${assistant || ''}`;
    const saved = drafts[savedKey];
    if (saved) {
      setDrafts(old => ({ ...old, [savedKey]: '', new: [old.new, saved].filter(Boolean).join('\n') }));
      void appendNativeComposerText(saved, false); setError('');
    }
  }
  const openLinkedThread = openThreadSheet;
  const openLinkedBoard = (id: string) => openBoards(id);
  const [, refreshNewComposer] = useState(0);
  function start(destination?: string, sheet = false) {
    refreshNewComposer(value => value + 1);
    setNewProject(pickNewProject(scopedData.projects, destination || '', project, nativeShell ? savedLastProject() : ''));
    if (sheet && !desktop && nativeDashboardContent && (screen === 'dashboard' || screen === 'project')) openNewSheet(); else setScreen('new');
  }
  const headerProject = rawData.projects.find(p => p.id === (screen === 'new' ? managerNew ?? newProject : task?.project));
  const nativeProjectName = projectName(headerProject?.name);
  const attention = threadAttention(task, task?.queueError);
  const sendMeta = useRef(createChangeSender(setNativeThreadMeta));
  useEffect(() => {
    if (!nativeBar) return;
    const conversation = screen === 'conversation';
    sendMeta.current({
      agent: screen === 'new' ? selectedAssistant ? assistantLabel(selectedAssistant) : providerName(provider || '') : conversationAssistant ? assistantLabel(conversationAssistant) : providerName(provider || ''),
      project: screen === 'dashboard' ? '' : nativeProjectName,
      model: screen !== 'dashboard' && provider ? modelPillLabel(provider, selection, modelList) : null,
      access: screen !== 'dashboard' && supportsPermissions(provider) ? permissionLabel(permission) : null,
      controlsDisabled: pickerBusy,
      runState: conversation ? nativeRunState(task) : '',
      attention: conversation ? attention : '',
      projectColor: headerProject?.color,
      canClearStatus: conversation && !actionsDisabled && !!task && !task.pending && ["failed", "done"].includes(task.status),
      canPin: conversation && connected && !!client.action && typeof task?.pinned === "boolean",
      pinned: !!task?.pinned,
      canStop: conversation && !actionsDisabled && busyThread && pendingAction !== 'stop',
      stopping: conversation && pendingAction === 'stop',
      canReview: conversation && !!task?.pending,
      canArchive: conversation && !actionsDisabled && !busyThread,
      canDelete: conversation && !actionsDisabled,
    }).catch(e => setError(`Native shell: ${e instanceof Error ? e.message : String(e)}`));
  });
  // The online FIFO head is sending, not a backlog. Show only messages actually
  // waiting behind it, retrying after failure, blocked, or waiting for connection.
  const sendingHead = outgoing.find(m => !m.acknowledged);
  const waitingMessages = outgoing.filter(m => !m.acknowledged &&
    (!connected || m.blocked || m.deliveryError || m.id !== sendingHead?.id));
  const queueThreads: CompanionThread[] = waitingMessages.filter(m => !m.thread).map(m => ({ id: `outbox:${m.id}`, project: m.project, title: `◷ Queued · ${m.prompt.slice(0, 100)}`, status: 'queued', updated: 0, messages: [], canReply: false, queued: 1, error: null }));
  const displayData = { ...data, threads: [...data.threads.map(t => waitingMessages.some(m => m.thread === t.id) ? { ...t, title: `◷ Queued · ${t.title}`, queued: t.queued + 1 } : t), ...queueThreads] };
  const displayScoped = scopeCompanion(displayData, workspace);
  const threads = selectThreads(displayScoped, project, query, filter, 'recent', read);
  const groups = groupCompanionThreads(displayScoped, threads, { read, selected: screen === 'conversation' ? selected : '', filter, pages: olderPages, includeEmpty: !query.trim() && filter === 'all', project });
  const sendThreads = useRef(createChangeSender(setNativeThreads));
  const nativeModel = nativeShell ? buildThreadsModel({ data: displayData, workspace, canManageWorkspaces: !!client.saveWorkspaces && !!data.workspaces, read, selected: screen === 'conversation' ? selected : '', project, query, filter, olderPages, view: navView, recentPages, sectionPages }) : null;
  useEffect(() => {
    if (nativeModel) sendThreads.current({ ...nativeModel, canReorderProjects: connected && !!client.moveProject && data.canReorderProjects === true }).catch(e => setError(`Native shell: ${e instanceof Error ? e.message : String(e)}`));
  });
  // "Recent": one flat newest-first list across projects, honouring the same search/project/status filters.
  const recent = selectRecentThreads(threads, recentPages, COMPANION_RECENT_PAGING);
  const recentSection = selectRecentThreads(threads, sectionPages);
  const row = (t: CompanionThread) => renderRow(t, navView === 'recent');
  const sectionRow = (t: CompanionThread) => renderRow(t, true);
  function renderRow(t: CompanionThread, showProject: boolean) {
    const owner = showProject ? scopedData.projects.find(p => p.id === t.project) : undefined;
    const status = threadListStatus(t, read);
    const label = ({unread:'Unread reply',done:'Completed',waiting:'Needs you',running:'Running',starting:'Starting',failed:'Failed',interrupted:'Interrupted'} as Record<string,string>)[status] || status;
    const sent = t.last_user_message_at ?? t.updated;
    const celebrate = justCompleted.has(t.id);
    return <button className={`companion-row${celebrate ? ' companion-row-celebrate' : ''}`} aria-current={selected === t.id ? "page" : undefined} data-faded={companionThreadFaded(t, read)} key={t.id} onClick={() => { if (t.id.startsWith('outbox:')) { openPending(t.id); return; } setSelected(t.id); setScreen('conversation'); }}><span className={`companion-state${celebrate ? ' state-dot-celebrate' : ''}`} data-status={status}/><span><strong title={t.title}>{t.title}</strong><small>{owner && <ProjectPill name={projectName(owner.name)} color={owner.color} />}{label}{t.queued > 0 ? ` · ${t.queued} queued` : ''}{data.vault_handoffs?.some(h => h.thread === t.id && h.state === 'waiting') && <> <HandoffChip /></>}</small></span>{t.pinned && <span role="button" tabIndex={0} className="companion-pin" aria-label="Unpin thread" title="Unpin thread" onClick={e => { e.stopPropagation(); e.preventDefault(); void setThreadPinned(t.id, false); }} onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); e.stopPropagation(); void setThreadPinned(t.id, false); } }}><PinIcon pinned size={14} /></span>}{t.scheduled && <CalendarClock size={14} aria-label="Scheduled task" style={{ flexShrink: 0 }} />}{celebrate && !(screen === 'conversation' && selected === t.id) && <span className="companion-done-badge" aria-hidden="true">✓ done</span>}<time dateTime={new Date(sent).toISOString()}>{new Date(sent).toLocaleDateString(undefined, {month:'short',day:'numeric'})}</time></button>;
  }
  function older(group: typeof groups[number]) {
    return <div className="companion-history">
      {groupThreadsByDay(group.older).map(day => <div key={day.label || 'today'}>{day.label && <div className="companion-day-label" role="separator" aria-label={day.label}>{day.label}</div>}{day.threads.map(row)}</div>)}
      {(group.remaining > 0 || group.pageCount > 0) && <div className="companion-history-actions">
        {group.remaining > 0 && <Button variant="ghost" data-testid={`older-more-${group.id}`} onClick={() => setOlderPages(pages => ({...pages,[group.id]:group.pageCount + 1}))}>{group.pageCount ? 'Show more' : 'Show older threads'} ({group.remaining})</Button>}
        {group.pageCount > 0 && <Button variant="ghost" data-testid={`older-less-${group.id}`} aria-expanded onClick={() => setOlderPages(pages => ({...pages,[group.id]:0}))}>Show less</Button>}
      </div>}
    </div>;
  }
  const detail = screen === 'conversation' || screen === 'new';
  // Cached threads carry no message bodies; never draw their empty transcript as if it were the real conversation.
  const transcriptLoading = screen === 'conversation' && task?.messagesLoaded === false;
  const canSend = !working && !staging && !!draft.trim() && (managerFirstRun ? connected && !!client.commander?.ensureManager : screen === 'new' ? newReady : (!!task?.canReply && task.messagesLoaded !== false));
  // Classify from the latest known status before delivery; keep the local queue
  // row until the host snapshot owns it, without a transient transcript bubble.
  const localQueue = pendingMessages.filter(message => !message.startsTurn &&
    !task?.queue?.some(item => item.id === `phone:${message.id}`) &&
    (task?.messages.filter(item => item.role === 'user' && item.text === message.prompt).length || 0) < message.ordinal);
  const queueMessages = [...(task?.queue || []), ...localQueue.map(message => ({
    id: `phone:${message.id}`, prompt: message.prompt, attachments: message.attachments.length,
  }))];
  const pendingQueueIds = new Set(localQueue.map(message => `phone:${message.id}`));
  function outgoingPreview(messages: Outgoing[]): PendingOutgoing[] {
    return messages.filter(message => (!message.thread || message.startsTurn) &&
      (task?.messages.filter(m => m.role === 'user' && m.text === message.prompt).length || 0) < message.ordinal &&
      !task?.queue?.some(item => item.id === `phone:${message.id}`)).map(message =>
      ({ id: message.id, text: message.prompt, attachments: message.attachments, status: message.blocked ? `Not sent · ${message.deliveryError}` : message.acknowledged ? undefined : message.uploadStatus || (message.deliveryError || !connected ? queuedStatus(message, connected, Date.now()) : undefined), sending: !message.acknowledged && !message.blocked, quotes: message.options?.quote ? [message.options.quote] : undefined }));
  }
  const statusLabels: Record<ThreadFilter, string> = { all: 'All threads', attention: 'Needs you', running: data.threadList?.ignoreUnread ? 'Working' : 'Running', done: data.threadList?.ignoreUnread ? 'Done' : 'Finished' };
  const filterChips: ActiveFilterChip[] = [
    ...(workspace ? [{ kind: 'workspace' as const, label: data.workspaces?.find(w => w.id === workspace)?.name || workspace, onClear: () => chooseWorkspace('') }] : []),
    ...(project ? [{ kind: 'project' as const, label: projectName(data.projects.find(p => p.id === project)?.name) || project, onClear: () => { setProject(''); setOlderPages({}); } }] : []),
    ...(filter !== 'all' ? [{ kind: 'status' as const, label: statusLabels[filter], onClear: () => { setFilter('all'); setOlderPages({}); } }] : []),
  ];
  const titleActions = (<div className="companion-title-actions">
    <Button variant="ghost" size="icon" aria-label="Global search" onClick={() => setGlobalSearchOpen(true)}><Search /></Button>
    {client.addProject && <Button variant="ghost" size="icon" className="companion-title-action" aria-label="Add project" title="Add project" disabled={!connected} onClick={() => setProjectBrowserOpen(true)}><FolderPlus /></Button>}
    {!nativeShell && <Button variant="ghost" size="icon" className="companion-title-action" aria-label="Settings" title="Settings" onClick={() => setWorkspacesOpen(true)}><Settings /></Button>}
  </div>);
  const navigation = (<>
      <nav aria-label="Companion navigation" className="companion-nav-tiles">
      <Button variant="ghost" className="companion-nav-tile" onClick={() => setScreen('dashboard')}><LayoutDashboard aria-hidden="true" />Dashboard</Button>
      {commanderProject && <Button variant="ghost" className="companion-nav-tile" onClick={() => void openCommander()}><Bot aria-hidden="true" />Master Chief</Button>}
      </nav>
      <div className="companion-search"><Search size={17} /><Input aria-label="Search threads" placeholder="Search projects and threads" value={query} onChange={e => {setQuery(e.target.value);setOlderPages({});}} /></div>
      <div className="companion-filters">
        <select aria-label="Thread view" value={navView} onChange={e => setNavView(asThreadNavView(e.target.value))}><option value="projects">Projects</option><option value="recent">Recent</option></select>
        {!!client.saveWorkspaces && !!data.workspaces && <Button variant="ghost" onClick={() => setWorkspacesOpen(true)}>Manage workspaces</Button>}
        {!!data.workspaces?.length && <select aria-label="Workspace filter" value={workspace} onChange={e => chooseWorkspace(e.target.value)}><option value="">All workspaces</option>{data.workspaces.map(w => <option key={w.id} value={w.id}>{w.name}</option>)}</select>}
        <select aria-label="Project filter" value={project} onChange={e => {setProject(e.target.value);setOlderPages({});}}><option value="">All projects</option>{scopedData.projects.map(p => <option key={p.id} value={p.id}>{projectName(p.name)}</option>)}</select>
        <select aria-label="Status filter" value={filter} onChange={e => {setFilter(e.target.value as ThreadFilter);setOlderPages({});}}><option value="all">All threads</option><option value="attention">Needs you</option><option value="running">{data.threadList?.ignoreUnread ? "Working" : "Running"}</option><option value="done">{data.threadList?.ignoreUnread ? "Done" : "Finished"}</option></select>
      </div>
      <ActiveFilterChips chips={filterChips} />
    </>);
  const visibleGroups = groups.filter(group => group.project?.kind !== 'commander');
  const threadListing = (navView === 'recent' ? <div className="companion-recent">
        {recent.threads.map(row)}
        <RecentThreadsFooter remaining={recent.remaining} expanded={recent.expanded} onMore={() => setRecentPages(p => p + 1)} onLess={() => setRecentPages(0)} />
        {!recent.threads.length && <p className="companion-empty">No recent threads</p>}
      </div> : <>{visibleGroups.map(group => <section key={group.id} className="companion-project-group" aria-label={`${projectName(group.project?.name) || 'Project'} threads`}>
        <div className="companion-project-heading" data-project-reorder={group.id}>{connected && client.moveProject && data.canReorderProjects && group.id && <ProjectReorderHandle id={group.id} name={projectName(group.project?.name) || 'Project'} order={groups.map(g => g.id)} onMove={(...args) => moveProject.current(...args)}/>}<button className="companion-project-toggle" aria-expanded={!collapsedProjects[group.id]} onClick={() => { if (group.project?.kind === "commander") { void openCommander(); return; } setCollapsedProjects(old => ({ ...old, [group.id]: !old[group.id] })); }}>{group.project?.kind !== "commander" && <ChevronDown size={14} style={{transform: collapsedProjects[group.id] ? "rotate(-90deg)" : undefined}}/>}<FolderGit2 size={16} style={{color:group.project?.color}}/><h2 title={projectName(group.project?.name)} style={{color:group.project?.color}}>{projectName(group.project?.name) || 'Project'}</h2></button>{group.project?.kind !== "commander" && <Button variant="ghost" size="icon" aria-label={`New task in ${projectName(group.project?.name) || 'project'}`} disabled={!group.project?.canStart} onClick={() => start(group.id)}><Plus size={16}/></Button>}</div>
        {group.project?.kind !== "commander" && !collapsedProjects[group.id] && <>{group.active.map(row)}{older(group)}</>}
      </section>)}{recentSection.total > 0 && <section className="companion-project-group companion-recent-section" aria-label="Recent threads">
        <div className="companion-project-heading"><h2>Recent</h2></div>
        {recentSection.threads.map(sectionRow)}
        <RecentThreadsFooter remaining={recentSection.remaining} expanded={recentSection.expanded} onMore={() => setSectionPages(p => p + 1)} onLess={() => setSectionPages(0)} />
      </section>}{!visibleGroups.length && <p className="companion-empty">{connected ? 'No threads match your filters.' : 'Check progress, reply, and start work from your iPhone. Your projects and conversations will appear when your Mac is connected.'}</p>}</>);
  const globalSearch = <GlobalSearch open={globalSearchOpen} onOpenChange={setGlobalSearchOpen} projects={data.projects} threads={generalData.threads} onSelect={result => {
      if (result.kind === 'thread') openThreadSheet(result.id);
      else openProjectSheet(result.id);
    }} />;
  const threadActivity = screen === 'conversation' && <ThreadActivity thread={task} connection={connection.state} pending={pendingAction} compact={compactCommander} avatar={managerScope ? <ManagerAvatar avatar={managedProject?.manager_avatar} name={managerScope.projectName} color={managerScope.projectColor} size={44} state={companionActivity(task, connection.state).mood === 2 ? 'think' : 'idle'} /> : undefined}
    onTogglePin={!isChiefChat && client.action && typeof task?.pinned === 'boolean' ? pinned => void threadAction(pinned ? 'pin' : 'unpin') : undefined}
    onStop={client.action ? () => void threadAction('stop') : undefined}
    onResume={client.resume && task?.canReply ? () => void resumeInterruptedThread() : undefined}
    disabled={!connected || working || task?.messagesLoaded === false} />;
  const todoPanel = screen === 'conversation' && task && <TodoPanel key={task.id} messages={task.messages} active={['starting', 'running', 'waiting'].includes(task.status)} />;
  const usage = screen === 'conversation' && !nativeShell && !isCommander && <ConversationUsage usage={task?.usage} />;
  return <div className={desktop ? "companion-desktop" : "companion-container"} data-navigator={navigatorOpen}>
    {globalSearch}
    {desktop && navigatorOpen && <aside className="companion-desktop-sidebar" aria-label="Thread navigator">
      <div className="companion-desktop-brand" data-tauri-drag-region><span>freddai</span>{titleActions}</div>
      <Button variant="ghost" onClick={() => start()}>New thread</Button>
      {navigation}
      <ScrollArea className="companion-desktop-threads">{threadListing}</ScrollArea>
      {client.scheduleCommand && <Button variant="ghost" onClick={openSchedules}>Schedules</Button>}
      {scoutAvailable(client, data) && <Button variant="ghost" onClick={() => openScout()}>Scout</Button>}
      {boardsAvailable && !boardsState.unavailable && <Button variant="ghost" onClick={() => openBoards()}>Boards</Button>}
      {client.showAndTellSend && <Button variant="ghost" onClick={openShowAndTell}>Show and tell{waitingWalks > 0 ? ` · ${waitingWalks} waiting` : ''}</Button>}
    </aside>}
    <main className="companion" data-sheet-exiting={sheetExiting || undefined} data-screen={screen} data-commander={isChiefChat || undefined} data-compact-commander={compactCommander || undefined} data-floating-header={floatingHeader || undefined} data-native-dashboard={nativeDashboardContent && screen === 'dashboard' || undefined}
    onTouchStart={event => {
      backSwipe.current = null;
      // In the native shell the drawer owns the left-edge gesture.
      if (nativeShell || screen !== 'conversation' || working || confirmDelete || event.touches.length !== 1) return;
      const touch = event.touches[0];
      const left = event.currentTarget.getBoundingClientRect().left;
      if (touch.clientX - left > 32) return;
      if ((event.target as HTMLElement).closest('button, a, input, textarea, select, [contenteditable], pre, table')) return;
      backSwipe.current = { x: touch.clientX, y: touch.clientY };
    }}
    onTouchMove={event => {
      const start = backSwipe.current;
      if (!start) return;
      if (event.touches.length !== 1 || Math.abs(event.touches[0].clientY - start.y) > 24 || event.touches[0].clientX < start.x - 12) backSwipe.current = null;
    }}
    onTouchCancel={() => { backSwipe.current = null; }}
    onTouchEnd={event => {
      const start = backSwipe.current;
      backSwipe.current = null;
      if (!start || screen !== 'conversation' || working || confirmDelete || event.touches.length || event.changedTouches.length !== 1) return;
      const touch = event.changedTouches[0];
      const dx = touch.clientX - start.x, dy = Math.abs(touch.clientY - start.y);
      if (dx >= 80 && dy <= 24) setScreen('threads');
    }}>
    {desktop && <div className="companion-desktop-toolbar" data-tauri-drag-region><Button variant="ghost" size="icon" aria-label="Toggle thread navigator" aria-expanded={navigatorOpen} onClick={() => setNavigatorOpen(open => !open)}><Menu /></Button>{!navigatorOpen && <><Button variant="ghost" onClick={() => setScreen('dashboard')}>Dashboard</Button><Button variant="ghost" onClick={() => setWorkspacesOpen(true)}>Settings</Button></>}</div>}
    {!nativeShell && (detail || screen === 'project') && threadSheet && <button className="companion-sheet-handle" aria-label="Close thread"
      onClick={closeThreadSheet}
      onTouchMove={event => {
        event.stopPropagation();
        const start = backSwipe.current, sheet = event.currentTarget.closest<HTMLElement>('.companion');
        if (!start || !sheet) return;
        const dy = Math.max(0, event.touches[0].clientY - start.y);
        sheet.style.transition = 'none'; sheet.style.transform = `translateY(${dy}px)`; sheet.style.setProperty('--sheet-drag', `${dy}px`);
      }}
      onTouchCancel={event => {
        const sheet = event.currentTarget.closest<HTMLElement>('.companion'); backSwipe.current = null;
        if (sheet) { sheet.style.transition = ''; sheet.style.transform = ''; sheet.style.removeProperty('--sheet-drag'); }
      }}
      onTouchStart={event => { event.stopPropagation(); backSwipe.current = { x: event.touches[0].clientX, y: event.touches[0].clientY }; }}
      onTouchEnd={event => {
        const start = backSwipe.current, sheet = event.currentTarget.closest<HTMLElement>('.companion'); backSwipe.current = null;
        if (!start || !sheet) return;
        const dy = event.changedTouches[0].clientY - start.y;
        if (dy > 60) {
          event.stopPropagation();
          // The exit keyframes start from --sheet-drag, so the sheet continues from where the finger left it.
          sheet.style.transition = ''; sheet.style.transform = '';
          closeThreadSheet();
        } else {
          const reduced = typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
          sheet.style.transition = reduced ? 'none' : 'transform 320ms var(--ease-spring-soft)'; sheet.style.transform = '';
          sheet.style.removeProperty('--sheet-drag');
          window.setTimeout(() => { sheet.style.transition = ''; }, reduced ? 0 : 340);
        }
      }}><span /></button>}
    {(!desktop || detail || screen === 'project') && screen !== 'schedules' && screen !== 'scout' && screen !== 'boards' && screen !== 'showandtell' && !officeExpanded && !nativeBar && !floatingHeader && <header className={`companion-header${screen === 'conversation' ? ' companion-thread-header' : ''}`}>
      {screen === 'conversation' ? <>
        {threadSheet ? (projectSheet?.thread ? <Button variant="ghost" size="icon" aria-label="Back to project" onClick={backToProjectList}><ArrowLeft /></Button> : null) : <Button variant="ghost" size="icon" aria-label={desktop ? "Toggle thread navigator" : "Back to threads"} title="Thread menu" onClick={() => desktop ? setNavigatorOpen(open => !open) : projectSheet ? backToProjectList() : setScreen('threads')}><Menu /></Button>}
        <div className="companion-thread-title"><h1 title={task?.title}>{task?.title || 'Conversation'}</h1><small>{attention && <span>{attention} </span>}<strong style={{ color: headerProject?.color }}>{nativeProjectName}</strong></small></div>
        <div className="companion-thread-actions"><span id="companion-call-action" />
          {connectionButton}
          <DropdownMenu><DropdownMenuTrigger asChild><Button variant="ghost" size="icon" aria-label="Thread actions"><MoreHorizontal /></Button></DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="companion-thread-menu">
              {task && !task.pending && ['failed', 'done'].includes(task.status) && <DropdownMenuItem disabled={actionsDisabled} onSelect={() => void threadAction('clear_status')}>Clear status</DropdownMenuItem>}
              <DropdownMenuItem disabled={!connected || !client.action || typeof task?.pinned !== 'boolean'} onSelect={() => void threadAction(task?.pinned ? 'unpin' : 'pin')}><PinIcon pinned={!!task?.pinned} size={14} />{task?.pinned ? 'Unpin' : 'Pin'} thread</DropdownMenuItem>
              <DropdownMenuItem disabled={actionsDisabled || !busyThread || pendingAction === 'stop'} onSelect={() => void threadAction('stop')}>{pendingAction === 'stop' ? 'Stopping…' : 'Stop'}</DropdownMenuItem>
              <DropdownMenuItem disabled={!task?.pending} onSelect={reviewDecision}>Review decision…</DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem disabled={actionsDisabled || busyThread} onSelect={() => void threadAction('archive')}>Archive</DropdownMenuItem>
              <DropdownMenuItem variant="destructive" disabled={actionsDisabled} onSelect={() => setConfirmDelete(true)}>Delete…</DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
          {threadSheet && <Button variant="ghost" size="icon" aria-label="Close conversation" onClick={closeThreadSheet}><X /></Button>}
        </div>
      </> : <>
      {desktop ? null : screen === 'project' ? <Button variant="ghost" size="icon" aria-label="Back" onClick={closeThreadSheet}><ArrowLeft /></Button> : detail ? <Button variant="ghost" size="icon" aria-label="Back to threads" disabled={working} onClick={() => setScreen('threads')}><ArrowLeft /></Button> : <span className="companion-brand">freddai</span>}
      <h1>{screen === 'project' ? projectSheetName : screen === 'dashboard' ? 'Dashboard' : screen === 'new' ? 'New thread' : 'Threads'}</h1>
      {screen === 'new' && <span id="companion-call-action" />}
      {connectionButton}
      {!desktop && screen === 'dashboard' && <Button variant="ghost" onClick={() => setScreen('threads')}>Threads</Button>}
      {!detail && titleActions}
      {!detail && <Button variant="ghost" size="icon" aria-label="New thread" onClick={() => start()}><Plus /></Button>}
      </>}
    </header>}
    {showBanner && !(nativeDashboardContent && screen === 'dashboard') && <ConnectionBanner leaving={bannerPresence.leaving} status={connection} client={client} onTryAgain={tryAgain} onPairAgain={onPairAgain} onDismiss={() => { setBannerDismissed(true); setDetailsOpen(false); setRecovered(false); }} onAwake={tryAgain}/>}
    {!desktop && client.scheduleCommand && (screen === 'threads' || (screen === 'dashboard' && !dashboardLoading && !nativeDashboardContent)) && <Button variant="ghost" onClick={openSchedules}>Schedules</Button>}
    {!desktop && scoutAvailable(client, data) && (screen === 'threads' || (screen === 'dashboard' && !dashboardLoading && !nativeDashboardContent)) && <Button variant="ghost" onClick={() => openScout()}>Scout</Button>}
    {!desktop && boardsAvailable && !boardsState.unavailable && screen === 'threads' && <Button variant="ghost" onClick={() => openBoards()}>Boards</Button>}
    {!desktop && client.showAndTellSend && (screen === 'threads' || (screen === 'dashboard' && !dashboardLoading && !nativeDashboardContent)) && <Button variant="ghost" onClick={openShowAndTell}>Show and tell{waitingWalks > 0 ? ` · ${waitingWalks} waiting` : ''}</Button>}
    <Sheet open={workspacesOpen} onOpenChange={setWorkspacesOpen}><SheetContent side="bottom" className="companion-settings-sheet"><div className="companion-settings-grabber" aria-hidden="true" /><SheetHeader><SheetTitle>Settings</SheetTitle><SheetDescription>Organize your projects and customize Freddai.</SheetDescription></SheetHeader><div className="companion-workspaces"><details className="companion-settings-group"><summary>Appearance<span>Workspace theme</span></summary><div><label>Theme <select value={isAlwaysLight(theme) ? theme : "freddai"} onChange={event => isTheme(event.target.value) && setTheme(event.target.value)}><option value="freddai">Device appearance</option><option value="porcelain">Porcelain (always light)</option><option value="parchment">Parchment (always light)</option></select></label>{!themeSaved && <p role="status">Theme could not be saved on this device.</p>}</div></details>{deviceSettings && <details className="companion-settings-group"><summary>This device<span>Connection and device preferences</span></summary><div>{deviceSettings}</div></details>}


      {!connected && <p>Connect to your Mac to edit organization settings.</p>}
      <details className="companion-settings-group" open><summary>Workspaces<span>Group projects for easy navigation</span></summary><div>
      <WorkspaceSettings googleCommand={connected ? client.googleCommand : undefined} onOpenAccounts={() => { setWorkspacesOpen(false); setGoogleOpen(true); }} projects={data.projects} workspaces={data.workspaces || []} disabled={!connected || working || !client.saveWorkspaces || !data.workspaces} onSave={async next => {
        if (!client.saveWorkspaces || working || !connected) return;
        setWorking(true); setError('');
        try { await client.saveWorkspaces(next); setData(await client.snapshot(new AbortController().signal, snapshotThread)); return true; }
        catch (e) { setError(e instanceof Error ? e.message : String(e)); return false; }
        finally { setWorking(false); }
      }}/>
      </div></details>
      <details className="companion-settings-group"><summary>Projects<span>Add folders, edit names and colors, change order</span></summary><div>
      {client.addProject && <Button disabled={!connected} onClick={() => setProjectBrowserOpen(true)}>Add project folder</Button>}
      <OrganizationSettings projectEditor={client.projectEditor} snapshot={data} disabled={!connected || working}
        googleCommand={connected ? client.googleCommand : undefined} onOpenAccounts={() => { setWorkspacesOpen(false); setGoogleOpen(true); }}
        onSaveEmailAccounts={client.updateProjectEmailAccounts ? async (id, accounts) => {
          if (working || !connected) throw new Error('Connect to your Mac to assign email accounts.');
          setWorking(true);
          try { await client.updateProjectEmailAccounts!(id, accounts); setData(await client.snapshot(new AbortController().signal, snapshotThread)); }
          finally { setWorking(false); }
        } : undefined}
        onSave={client.updateProjectOrganization ? async (id, name, color) => {
          if (working || !connected) return;
          setWorking(true); setError('');
          try { await client.updateProjectOrganization!(id, name, color); setData(await client.snapshot(new AbortController().signal, snapshotThread)); }
          catch (e) { setError(e instanceof Error ? e.message : String(e)); }
          finally { setWorking(false); }
        } : undefined}
        onMove={client.moveProject ? async (id, target, after) => {
          if (working || !connected) return;
          setWorking(true); setError('');
          try { await client.moveProject!(id, target, after); setData(await client.snapshot(new AbortController().signal, snapshotThread)); }
          catch (e) { setError(e instanceof Error ? e.message : String(e)); }
          finally { setWorking(false); }
        } : undefined}/>
      </div></details>
      <details className="companion-settings-group"><summary>Models<span>Default models and reasoning preferences</span></summary><div><ModelConfigurationSettings configuration={data.modelConfiguration} providers={data.projects.flatMap(p => p.assistants?.map(a => a.provider) ?? (p.provider ? [p.provider] : []))} disabled={!connected || !client.saveModelConfiguration} taskRouting={data.taskRouting} accounts={data.accounts ?? []} multiAgentRouting={(data.hostCapabilities?.task_routing ?? 1) >= 2} onSaveTaskRouting={client.saveTaskRouting ? async routing => { await client.saveTaskRouting!(routing); setData(await client.snapshot(new AbortController().signal, snapshotThread)); } : undefined} onSave={async configuration => { if (!client.saveModelConfiguration) throw new Error('Update the companion to save model configuration.'); await client.saveModelConfiguration(configuration); setData(await client.snapshot(new AbortController().signal, snapshotThread)); }}/></div></details>
      {scoutAvailable(client, data) && <details className="companion-settings-group"><summary>Scout<span>Mail triage on your Mac</span></summary><div>
        <ScoutSettingsGroup client={client} snapshot={data} onOpenScout={() => openScout('sources')} />
      </div></details>}
      {client.googleCommand && <details className="companion-settings-group"><summary>Connected accounts<span>Google accounts and automatic triggers</span></summary><div>
        <p>Google accounts and the triggers that start agent work from Gmail, Calendar and Drive.</p>
        <Button variant="outline" onClick={() => setGoogleOpen(true)}>Manage connected accounts</Button>
      </div></details>}
      {visibleError && <p role="alert">{visibleError}</p>}
    </div></SheetContent></Sheet>
    <Sheet open={projectBrowserOpen} onOpenChange={setProjectBrowserOpen}><SheetContent side="bottom" className="companion-settings-sheet"><SheetHeader><SheetTitle>Add project</SheetTitle><SheetDescription>Folders on your Mac</SheetDescription></SheetHeader>
      {projectBrowserOpen && client.projectFolders && client.addProject && <ProjectBrowser client={client} connected={connected} onAdded={async id => {
        setData(await client.snapshot(new AbortController().signal, snapshotThread));
        setNewProject(id); setProjectBrowserOpen(false);
      }}/>}
      {projectBrowserOpen && !(client.projectFolders && client.addProject) && <p className="companion-project-browser-unavailable" role="status">This connection cannot browse folders. Add the project from Freddai on your Mac.</p>}
    </SheetContent></Sheet>
    {client.googleCommand && <Dialog open={googleOpen} onOpenChange={setGoogleOpen}><DialogContent className="companion-schedules companion-google-dialog"><DialogHeader><DialogTitle>Connected accounts</DialogTitle><DialogDescription>Google accounts and triggers on your Mac.</DialogDescription></DialogHeader><ConnectedAccounts command={client.googleCommand} connected={connected} db={{projects:data.projects,accounts:data.projects[0]?.assistants||[]}}/></DialogContent></Dialog>}
    {errorPresence.shown && !(nativeDashboardContent && screen === 'dashboard') && !(managerFirstRun && !(nativeNew && launchingNew.length) && errorPresence.shown === error) && <p className="companion-error" role="alert" data-leaving={errorPresence.leaving || undefined}>{errorPresence.shown}</p>}
    {!desktop && !detail && screen !== 'dashboard' && screen !== 'project' && screen !== 'schedules' && screen !== 'scout' && screen !== 'boards' && screen !== 'showandtell' && navigation}
    {!!waitingMessages.length && <aside className="companion-outbox" role="status" aria-label="Messages on this device">
      <div className="companion-outbox-heading"><span className="companion-outbox-dot" />{waitingMessages.length} {waitingMessages.length === 1 ? 'message' : 'messages'} queued on this device</div>
      {waitingMessages.map(m => <div className="companion-outbox-item" key={m.id}>
        <button className="companion-outbox-preview" type="button" onClick={() => { if (m.thread) openThreadSheet(m.thread); else openPending(`outbox:${m.id}`); }}>{m.prompt.slice(0, 70)}</button>
        {(m.blocked || m.deliveryError) && <p className="companion-outbox-error">{m.blocked ? m.deliveryError : queuedStatus(m, connected, Date.now()).replace('◷ Queued · ', '')}</p>}
        <div className="companion-outbox-actions">
          {m.blocked && <>
            {!!m.attachments.length && <button className="companion-outbox-recover" type="button" disabled={delivering === m.id} onClick={() => { setOutgoing(old => old.map(item => item.id === m.id ? { ...item, attachments: [], nativeFiles: [], retryAt: undefined, blocked: false, deliveryError: undefined, uploadStatus: undefined } : item)); }}>Send without attachments</button>}
          </>}
          <button className="companion-outbox-retry" type="button" disabled={delivering === m.id} onClick={() => { console.info('[companion-outbox]', JSON.stringify({ event: 'retry_trigger', reason: 'manual', id: m.id, online: navigator.onLine })); setOutgoing(old => old.map(item => item.id === m.id ? { ...item, blocked: false, retryAt: undefined, ...(item.blocked ? { deliveryError: undefined } : {}) } : item)); setDeliveryTick(v => v + 1); }}>Retry now</button>
          <button className="companion-outbox-cancel" type="button" aria-label="Cancel queued message" disabled={delivering === m.id} onClick={() => setOutgoing(old => old.filter(item => item.id !== m.id))}>Cancel message</button>
        </div>
      </div>)}
    </aside>}
    {screen === 'schedules' && <SchedulesScreen desktop={desktop} projectNameUppercase={data.threadList?.projectNameUppercase} schedules={data.schedules || []} projects={data.projects} accounts={[...new Map(data.projects.flatMap(p => p.assistants ?? []).map(a => [a.id, a])).values()]}
      defaultAccount={data.projects[0]?.resolvedAssistant} connected={connected} command={client.scheduleCommand}
      modelSequence={data.hostCapabilities?.schedule_model_sequence ? { native: !!client.models, modelConfiguration: data.modelConfiguration, loadModels: client.models ? (assistant, project) => client.models!({ project, assistant }) : undefined } : undefined}
      onRefresh={async () => { setData(await client.snapshot(new AbortController().signal, snapshotThread)); }}
      onOpenThread={openThreadSheet} onBack={() => setScreen(schedulesFrom.current)} />}
    {screen === 'boards' && client.boards && <ThreadLinksContext.Provider value={{ openThread: id => { if (rawData.threads.some(t => t.id === id)) openThreadSheet(id); else { console.warn('[boards] board link to an unknown thread', id); setError(THREAD_NOT_FOUND); } }, threadInfo: () => undefined, openBoard: id => setBoardsOpen(old => ({ ...old, id, hub: old.hub })), boardInfo: id => { const p = boardsState.boards.find(x => x.id === id); return p && { title: p.title, status: p.status }; } }}>
      <div className="companion-boards-screen"><BoardsSurface state={boardsState} client={client.boards} filter={boardsOpen.filter} projectName={id => rawData.projects.find(p => p.id === id)?.name} boardId={boardsOpen.id} hub={boardsOpen.hub} onOpenBoard={id => setBoardsOpen(old => ({ ...old, id, hub: id === null ? true : old.hub }))} onClose={() => threadSheet ? closeThreadSheet() : setScreen(boardsFrom.current)} desktop={desktop} sheet={threadSheet} /></div>
    </ThreadLinksContext.Provider>}
    {screen === 'scout' && <ScoutScreen desktop={desktop} client={client} snapshot={data} initialTab={scoutTab} onBack={() => setScreen(scoutFrom.current)} />}
    {screen === 'showandtell' && <ShowAndTellScreen desktop={desktop} client={client} projects={data.projects} defaultProject={data.projects.find(p => p.kind !== 'commander')?.id}
      onOpenThread={openThreadSheet} onBack={() => setScreen(showAndTellFrom.current)} />}
    <div className="companion-body-wrap" data-nav={desktop ? undefined : navMotion.dir} data-nav-tick={navMotion.tick % 2 ? 'a' : 'b'}>{floatingHeader && (() => { const act = managerFirstRun ? { mood: 0, label: 'Ready' } : companionActivity(task, connection.state), waiting = isChiefChat ? waitingCount(chiefData) : 0, running = chiefData.state?.status.running ?? 0;
      const chief = isCommander ? commanderProject!.name : managerScope ? `${managerScope.projectName} manager` : '';
      return <ThreadHeader project={isChiefChat || managerFirstRun ? undefined : headerProject} manager={managerScope ? { name: managerScope.projectName, color: managerScope.projectColor ?? 'var(--muted-foreground)' } : undefined} attention={managerFirstRun ? undefined : attention} title={chief || nativeTitle} mood={isChiefChat ? (running > 0 ? 2 : waiting ? 4 : 0) : act.mood} mascotLabel={act.label} showAvatar={isChiefChat || managerFirstRun || nativePlatform() !== 'ios'} sheet={!!threadSheet} avatar={managerScope ? <ManagerAvatar avatar={managedProject?.manager_avatar} name={managerScope.projectName} color={managerScope.projectColor} size={56} state={running > 0 ? 'think' : 'idle'} /> : undefined}
        badge={waiting} avatarLabel={isChiefChat ? `${chief}: open Needs you, Board, Activity, Threads and Notes${waiting ? ` (${waiting} need you)` : ''}` : managerFirstRun ? undefined : commanderProject ? `Open ${commanderProject.name}` : undefined}
        onAvatar={isChiefChat ? () => { if (!sheetOpen && waiting > 0) setCommanderTab('waiting'); setSheetOpen(v => !v); } : managerFirstRun ? undefined : commanderProject ? openCommander : undefined} expanded={isChiefChat ? sheetOpen : undefined}
        error={isChiefChat ? chiefData.error : managerFirstRun ? managerData.error : undefined} callAction={!nativeShell} onBack={(isChiefChat || managerFirstRun) && !nativeShell ? () => { if (projectSheet) backToProjectList(); else setScreen('threads'); } : undefined} />; })()}
    {managerAvailable && <ProjectSheetTabs tab={projectTab === 'boards' && !sheetProjectHasBoards ? 'threads' : projectTab} onTab={setProjectTab} boards={sheetProjectHasBoards} />}
    {nativeNew && !launchingNew.length ? (managerFirstRun ? firstRun : home) : boardsTabOpen && sheetProject ? <div className="companion-body companion-body-boards">{projectBoardId && client.boards ? <ThreadLinksContext.Provider value={{ openThread: openThreadSheet, threadInfo: () => undefined, openBoard: setProjectBoardId }}><BoardsSurface state={boardsState} client={client.boards} boardId={projectBoardId} onOpenBoard={setProjectBoardId} onClose={() => setProjectBoardId(null)} desktop={desktop} /></ThreadLinksContext.Provider>
        : <BoardsHub boards={boardsState.boards} error={boardsState.error} loaded={boardsState.loaded} onRetry={() => void boardsState.reload()} onOpen={setProjectBoardId} filter={{ kind: 'project', id: sheetProject.id }} />}</div> : managerTabOpen && sheetProject ? <div className="companion-body companion-body-manager"><ManagerEntryCard project={{ name: projectName(sheetProject.name), color: sheetProject.color, avatar: sheetProject.manager_avatar }} state={managerTab.state} loaded={managerTab.loaded} proposals={managerTab.proposals} todos={managerTab.todos}
      error={managerOpenError || managerTab.error} busy={openingManager} disabled={!connected || !client.commander} onOpen={() => void openManagerChat(sheetProject.id)} /></div> : <ScrollArea className="companion-body" viewportRef={viewport} viewportProps={{ onScroll: () => {
      const el = viewport.current;
      if (el) {
        const upward = el.scrollTop < historyScrollTop.current;
        historyScrollTop.current = el.scrollTop;
        const gap = el.scrollHeight - el.scrollTop - el.clientHeight; nearBottom.current = gap < 80; setShowLatest(gap > 200);
        if (screen === 'conversation' && upward && el.scrollTop < 160 && !history.error) void history.loadOlder();
      }
    } }}>
      {floatingHeader && <div className="companion-fh-spacer" aria-hidden="true" />}
      {(screen === 'dashboard' || screen === 'threads') && (syncing || staleDown) && <div className="companion-sync-avatar" data-state={staleDown ? 'stale' : 'syncing'} role="status"><Dormouse size={48} priority={4} mood={staleDown ? 1 : 2} label={staleDown ? 'Showing saved data' : 'Syncing with your Mac'} /><span>{staleDown ? 'Showing saved data · waiting for your Mac' : 'Syncing…'}</span></div>}
      {dashboardLoading && <div className="companion-dashboard-sync" aria-busy="true"><ConnectionLoading down={connection.state === 'down'} />{connection.state !== 'down' && <div className="companion-project-skeleton" aria-hidden="true"><i/><i/><i/></div>}</div>}
      {dashboardRetained && !dashboardLoading && <div hidden={screen !== 'dashboard'} className="companion-dashboard-preserved"><CompanionDashboard boardsUnavailable={boardsAvailable && boardsState.unavailable} boards={boardsAvailable && !boardsState.unavailable ? boardsState.boards : undefined} boardsError={boardsAvailable && !boardsState.unavailable ? boardsState.error ?? undefined : undefined} onOpenBoard={id => openBoards(id)} onShowBoards={filter => openBoards(undefined, filter)} justCompleted={justCompleted} onMoveProjectWorkspace={connected && client.saveWorkspaces && data.workspaces ? (project, source, target) => { void moveProjectWorkspace(project, source, target); } : undefined} showHiddenProjects={showHiddenProjects} threadsPerProject={threadsPerProject} onShowHiddenProjects={setShowHiddenProjects} onSetProjectHidden={connected && client.setProjectHidden ? (project, hidden) => { void setProjectHidden(project, hidden); } : undefined} onSetProjectPinned={connected && client.setProjectPinned ? (project, pinned) => { void setProjectPinned(project, pinned); } : undefined} outbox={pendingItems} onOfficeHeightChange={setOfficeHeight} onOfficeExpandedChange={setOfficeExpanded} nativeCards={nativeShell} nativeContent={nativeDashboardContent} read={read} globalAssistant={dashboardAssistant} onGlobalAssistantChange={setDashboardAssistant} client={client} assistantSelections={newAssistants} onAssistantChange={(project, assistant) => setNewAssistants(old => ({ ...old, [project]: assistant }))}
        controls={controls} onSelectionChange={(key, selection) => setControls(old => ({ ...old, [key]: { selection, permission: old[key]?.permission || 'bypass' } }))}
        onDictation={(project, text, assistant) => { setDrafts(old => ({ ...old, new: [old.new, text].filter(Boolean).join('\n') })); startDashboard(project, assistant); void setNativeComposerText([drafts.new, text].filter(Boolean).join('\n')); }} onOpenCommander={commanderProject ? () => void openCommander(true) : undefined} onSendCommander={commanderProject ? sendToCommander : undefined} snapshot={generalData} connected={connected} onOpen={id => { if (id.startsWith('outbox:')) { const item = pendingItems.find(m => `outbox:${m.id}` === id); if (item) openPending(id); return; } openThreadSheet(id); }} onProject={desktop ? undefined : openProjectSheet} onNew={startDashboard} /></div>}
      {screen === 'conversation' && history.hasOlder && <div className="companion-history-pages">
        {history.error && <p role="alert">{history.error}</p>}
        <button type="button" className="companion-history-load" disabled={history.loading} aria-busy={history.loading} onClick={() => { nearBottom.current = false; void history.loadOlder(); }}>{history.loading ? <Loader2 size={16} className="companion-spin" aria-hidden /> : <ArrowUp size={16} aria-hidden />}{history.loading ? 'Loading older messages…' : history.error ? 'Try again' : 'Load older messages'}</button>
      </div>}
      {screen === 'conversation' && task && <ThreadHandoffCard threadId={task.id} handoffs={data.vault_handoffs} disabled={!connected} resolve={client.handoffResolve ?? unsupportedHandoffResolve} />}
      {screen === 'dashboard' ? null : screen === 'project' ? (projectSheet && <ProjectThreadList justCompleted={justCompleted} key={projectSheet.project} project={projectSheet.project} snapshot={scopedData} outbox={pendingItems} read={read} connected={connected} onOpen={openProjectSheetThread} onTogglePin={client.action ? (id, pinned) => void setThreadPinned(id, pinned) : undefined} onNew={() => startDashboard(projectSheet.project)} />) : screen === 'threads' ? threadListing : screen === 'new' ? (nativeNew ? null : managerFirstRun ? firstRun : <div className="companion-new"><h2>What would you like to work on?</h2><p>Choose a coding assistant configured on your Mac.</p><label>Project<select aria-label="New thread project" value={newProject} disabled={working} onChange={e => { setNewProject(e.target.value); delete requestIds.current.new; }}><option value="">Choose a project</option>{scopedData.projects.map(p => <option key={p.id} value={p.id} disabled={!p.canStart}>{projectName(p.name)}</option>)}</select></label>{!data.projects.some(p => p.canStart) && <p>Projects must be ready to run on your Mac.</p>}</div>) : task?.messagesLoaded === false ? null : <ThreadLinksProvider threads={data.threads} projects={data.projects} onOpen={openLinkedThread} boards={boardsAvailable ? boardsState.boards : undefined} onOpenBoard={boardsAvailable && !boardsState.unavailable ? openLinkedBoard : undefined}><PreviewContext.Provider value={task ? (url, opts) => previewOpen(task.id, url, opts?.start) : null}>{transcriptLoading && <p className="companion-transcript-loading" role="status" aria-busy="true">Loading conversation…</p>}<ThreadTranscript onQuote={screen === 'conversation' && task?.canReply ? quoteMessage : undefined} onLoadOlder={screen === 'conversation' ? history.loadOlder : undefined} onJumpStart={() => { nearBottom.current = false; }} agentName={conversationAssistant ? assistantLabel(conversationAssistant) : undefined} googleCommand={client.googleCommand} readToolText={task && client.toolText ? (message, offset, hash) => client.toolText!(task.id, message, offset, hash) : undefined} readGeneratedFile={task && client.generatedFile ? (href, offset, length) => client.generatedFile!(task.id, href, offset, length) : undefined} key={task?.id} density="compact" messages={screen === 'conversation' ? history.messages : task?.messages || []} tasks={task?.tasks} active={!!task && ['starting', 'running', 'waiting'].includes(task.status)} pending={outgoingPreview(pendingMessages)}>{task?.error && <p role="alert">{task.error}</p>}{task?.status === 'failed' && <FailedTurnRecovery key={task.id} messages={history.messages}
        options={conversationProject?.assistants?.map(a => ({ id: a.id, label: assistantLabel(a), provider: a.provider, color: a.color })) || []}
        initialAgent={conversationAgent} initialSelection={selection} native={!!client.models} disabled={!connected || working}
        modelConfiguration={data.modelConfiguration} loadModels={client.models ? agent => client.models!({ project: task.project, assistant: agent }) : undefined}
        onResend={async (message, choice, requestId) => {
          const id = await client.start({ project: task.project, assistant: choice.agent, prompt: message.text, requestId,
            options: { model: choice.model || null, effort: choice.effort === 'default' ? null : choice.effort, speed: choice.speed || null,
              permission_mode: permission, attachments: (message.attachments || []).map(file => file.id) } });
          openThreadSheet(id); setRetry(value => value + 1);
        }}/>}{task?.pending && <fieldset disabled={!connected || working} key={JSON.stringify(task.pending.request_id ?? task.pending.id)}><Permission pending={task.pending} provider={task.provider || ''} context={(() => { const t = approvalThreadContext(task, describeRequest(task.pending, task.provider || '').why); return <ApprovalContext title={task.title} projectName={projectName(conversationProject?.name)} doingNow={t.doingNow} why={t.why} />; })()} onReply={respond} /></fieldset>}{task?.queueError && !task.queue?.length && <p role="alert">{task.queueError}</p>}{task && task.status !== 'failed' && !task.canReply && !task.pending && !busyThread && !pendingMessages.length && <p>This thread cannot take replies. Start a new thread to continue.</p>}</ThreadTranscript></PreviewContext.Provider></ThreadLinksProvider>}
      {isCommander && <ProactiveReviewCards review={commanderData.state?.proactive_review}
        act={connected ? client.commander?.reviewAction : undefined} refresh={commanderData.refresh} onOpenThread={openLinkedThread} />}
      {compactCommander ? <>{todoPanel}{usage}</> : <>{threadActivity}</>}
      {screen === 'new' && <ThreadTranscript density="compact" messages={[]} pending={outgoingPreview(launchingNew)} />}
      {screen === 'threads' && <ProductUsageFooter products={data.productUsage} />}
    </ScrollArea>}
    {screen === 'conversation' && <button type="button" className="companion-latest" data-visible={showLatest} aria-label="Jump to latest message" tabIndex={showLatest ? 0 : -1} aria-hidden={!showLatest} onClick={() => viewport.current?.scrollTo({ top: viewport.current.scrollHeight, behavior: 'smooth' })}><ArrowDown size={18} /></button>}
    </div>
    {isChiefChat && client.commander && <CommanderSheet open={sheetOpen} onClose={() => setSheetOpen(false)} tab={sheetTab} onTab={setCommanderTab} waiting={waitingCount(chiefData)} scope={chiefScope} nested={threadSheet && nativeShell}>
      <CommanderPanel scope={chiefScope} tab={sheetTab} client={client} data={chiefData} board={sheetBoard} allThreads={rawData.threads}
        threads={delegatedThreadsFor(rawData.threads, rawData.projects, managerScope ? { kind: 'manager', projectId: managerProject!.id } : { kind: 'commander', projectId: commanderProject!.id }, managerScope ? chiefData.state?.thread_id ?? task?.id : commanderData.state?.thread_id)}
        projects={managerScope ? data.projects.filter(p => p.id === managerScope.projectId) : data.projects.filter(p => p.kind !== 'commander')} commanderId={managerScope ? managerScope.projectId : commanderProject!.id}
        onOpenThread={id => { setSheetOpen(false); if (managerScope && projectSheet) { openProjectSheetThread(id); return; } setSelected(id); setScreen('conversation'); }} />
    </CommanderSheet>}
    <DashboardCall assistantName={commanderProject?.name || undefined} unavailableReason={dashboardCallBlocked} onBlocked={(message, fields) => reportCallProblem(message, fields)} hideLauncher={nativeShell} visible={screen === 'dashboard' && !threadCallActive} enabled={!!commanderProject && !!client.commander && !!(client.transcribe || client.transcribeAudio) && !threadCallActive} connected={connected} io={dashboardCallIo} sendText={sendToCommander} onActive={setDashboardCallActive} onCallState={setDashboardCall} onReview={setDashboardReviewing} syncError={callSyncError}
      commandCenter={{ projects: scopedData.projects.filter(p => p.kind !== 'commander'),
        renderReview: props => {
          const project = data.projects.find(p => p.id === props.draft.projectId);
          const assistant = project ? dashboardAssistantFor(project, newAssistants[project.id] || dashboardAssistant) : undefined;
          const key = project ? dashboardControlKey(project, assistant?.id || '') : '';
          return <CompanionCommandCard projectNameUppercase={data.threadList?.projectNameUppercase} {...props} client={client} modelConfiguration={data.modelConfiguration} selection={controls[key]?.selection || defaultSelection} onSelection={selection => setControls(old => ({ ...old, [key]: { selection, permission: old[key]?.permission || 'bypass' } }))} projects={data.projects} assistant={assistant?.id || ''} onAssistant={(id, model) => {
            rememberAssistant(props.draft.projectId, id);
            if (project) {
              const key = dashboardControlKey(project, id);
              setControls(old => ({ ...old, [key]: { permission: old[key]?.permission || 'bypass', selection: { agent: id, model, effort: 'default' } } }));
            }
          }}/>;
        },
        launchDraft: async ({ projectId, instruction }) => {
          const project = data.projects.find(p => p.id === projectId);
          const assistant = project ? dashboardAssistantFor(project, newAssistants[projectId] || dashboardAssistant) : undefined;
          if (!connected || !project?.canStart || (project.assistants && !assistant)) throw new Error('Choose a project and coding agent that are ready on your Mac.');
          const saved = controls[dashboardControlKey(project, assistant?.id || '')];
          const provider = assistant?.provider || project.provider;
          const options = { model: saved?.selection.model.trim() || null, effort: !saved || saved.selection.effort === 'default' ? null : saved.selection.effort, speed: saved?.selection.speed === 'fast' ? 'fast' : null,
            permission_mode: supportsPermissions(provider) ? saved?.permission ?? 'bypass' : undefined, update_agent_controls: true };
          const key = `call:${JSON.stringify([projectId, assistant?.id, instruction, options])}`;
          const requestId = requestIds.current[key] ||= crypto.randomUUID();
          const message: Outgoing = { id: requestId, thread: '', project: projectId, prompt: instruction, ordinal: 1, startsTurn: true, acknowledged: false, attachments: [], assistant: project.kind === 'commander' ? undefined : assistant?.id, options: project.kind === 'commander' ? undefined : options };
          try { saveOutbox([...outgoing, message]); } catch { throw new Error('Could not save the message on this device. Free storage and try again.'); }
          enqueueDashboard(message, project.name);
          delete requestIds.current[key];
        } }}
      view={{ busy: !!callCommander && ['starting', 'running', 'waiting'].includes(callCommander.status), messages: callCommander?.messages ?? [], failed: threadFailure(callCommander) }} />
    {compactCommander && !(nativeShell && threadCallState?.inline) && threadActivity}
    {detail && !dashboardCallActive && <CompanionCall client={client} thread={screen === 'conversation' ? task : undefined} ready={screen === 'new' && newReady} connected={connected} onActive={setCallActive} onStage={setCallStageOpen} onCallState={setThreadCallState}
      agent={{ name: isChiefChat ? (commanderProject?.name ?? nativeTitle) : managerScope ? `${managerScope.projectName} manager` : (screen === 'new' ? selectedAssistant ? assistantLabel(selectedAssistant) : providerName(provider || '') : conversationAssistant ? assistantLabel(conversationAssistant) : providerName(provider || '')), ...(() => { const act = companionActivity(task, connection.state); return { mood: act.mood, label: act.label }; })() }}
      messages={screen === 'conversation' ? history.messages : undefined} pending={outgoingPreview(screen === 'new' ? launchingNew : pendingMessages)} sendText={async prompt => {
      if (screen === 'new') {
        if (!connected || !newReady) throw new Error('Choose a project and coding agent that are ready on your Mac.');
        const first = outgoing.find(m => m.id === newCallRequest.current);
        const id = crypto.randomUUID();
        const message: Outgoing = { id, thread: first?.thread || '', replyTo: first && !first.thread ? first.id : undefined, project: newProject, assistant: assistant || undefined, prompt, ordinal: 1, startsTurn: !first, acknowledged: false, attachments: [], options: { agent: selection.agent, model: selection.model.trim() || null, effort: selection.effort === 'default' ? null : selection.effort, speed: selection.speed === 'fast' ? 'fast' : null, permission_mode: supportsPermissions(provider) ? permission : undefined, update_agent_controls: true } };
        saveOutbox([...outgoing, message]);
        if (!newCallRequest.current) newCallRequest.current = id;
        deliveryNavigation.current[id] = navigationRevision.current;
        setOutgoing(old => [...old, message]);
        return;
      }
      if (!connected || !task || (!task.canReply && !outgoing.some(m => m.id === newCallRequest.current && m.thread === task.id && m.acknowledged))) throw new Error('Your Mac is disconnected or this thread cannot take replies.');
      const id = crypto.randomUUID();
      const matching = task.messages.filter(m => m.role === 'user' && m.text === prompt).length;
      const ordinal = Math.max(matching, ...outgoing.filter(m => m.thread === task.id && m.prompt === prompt).map(m => m.ordinal)) + 1;
      const message: Outgoing = { id, thread: task.id, project: task.project, prompt, ordinal, startsTurn: classifySend(task.id, id), acknowledged: false, attachments: [], options: { agent: selection.agent, model: selection.model.trim() || null, effort: selection.effort === 'default' ? null : selection.effort, speed: selection.speed === 'fast' ? 'fast' : null, permission_mode: supportsPermissions(provider) ? permission : undefined, update_agent_controls: true } };
      saveOutbox([...outgoing, message]);
      setOutgoing(old => [...old, message]); trackLive(message);
      nearBottom.current = true;
    }} />}
    {detail && !nativeNew && <div className="companion-compose-area" data-native-composer={nativeBar || undefined}>
      {!compactCommander && <>{todoPanel}{usage}</>}

      {screen === 'conversation' && task && !!queueMessages.length && <MessageQueue key={task.id} messages={queueMessages} pendingIds={pendingQueueIds} active={busyThread} paused={task.queuePaused} error={task.queueError} disabled={!connected || working || !client.queue} onAction={queueAction} />}
      {quote && nativeBar && <QuoteChip quote={quote} agentName={conversationAssistant ? assistantLabel(conversationAssistant) : undefined} onDismiss={() => quoteDrafts.clear(key)} />}
      {!nativeBar && <MessageComposer className="companion-composer" toolsClassName="companion-composer-tools" onSend={steer => { if (canSend) void send(undefined, undefined, [], steer); }}
        beforeInput={<>
        {quote && <QuoteChip quote={quote} agentName={conversationAssistant ? assistantLabel(conversationAssistant) : undefined} onDismiss={() => quoteDrafts.clear(key)} />}
        {screen === 'new' && !!draft.trim() && !newProjectData && <p className="new-thread-project-required" role="status">Choose a project above to send your message.</p>}
        <input ref={fileInput} type="file" multiple hidden aria-label="Choose attachments" onChange={e => void attachFiles(e.target.files)}/>
        {!!files.length && <div className="companion-attachments">{files.map(file => <span key={file.id}><Paperclip size={13}/><span>{file.name}</span><Button type="button" variant="ghost" size="icon" aria-label={`Remove attachment ${file.name}`} onClick={() => setAttachments(old => ({ ...old, [key]: (old[key] || []).filter(item => item.id !== file.id) }))}><X size={14}/></Button></span>)}</div>}
</>}
        input={{ inputRef: textarea, rows: compactCommander ? 1 : 2, "aria-describedby": "companion-composer-help", "aria-label": screen === 'new' ? 'New thread prompt' : 'Reply', placeholder: screen === 'new' ? 'Describe the task…' : busyThread ? 'Draft your next message…' : 'Message your agent…', value: draft, keyboard: 'adaptive', onPasteFiles: files => {
          // Same gate as the attach button, but a refused paste says why instead of vanishing.
          if (!client.attach) setError('This connection cannot attach files.');
          else if (!connected) setError('Reconnect to your Mac before attaching files.');
          else if (working || staging) setError('Wait for the current action to finish, then paste again.');
          else void attachFiles(files);
        }, onValueChange: value => { setDrafts(old => ({ ...old, [key]: value })); delete requestIds.current[key]; } }}
        tools={<>
          <Button type="button" variant="ghost" size="icon" className="companion-attach" aria-label="Attach files" disabled={!connected || working || staging || !client.attach} onClick={() => fileInput.current?.click()}><Plus size={20}/></Button>
          {provider && <PermissionSelect provider={provider} value={permission} onChange={changePermission} disabled={!connected || working}/>}
          <span className="companion-composer-spacer"/>
          <ComposerAgentPicker options={(screen === 'new' ? newProjectData : conversationProject)?.assistants?.map(a => ({ id: a.id, label: assistantLabel(a), provider: a.provider, color: a.color, usage: assistantUsageViews(data.productUsage).get(a.id) })) || []} agent={screen === 'new' ? assistant : conversationAgent} onAgentChange={(id, model) => {
            let key = controlKey;
            if (screen === 'new') {
              rememberAssistant(newProject, id);
              delete requestIds.current.new;
              key = dashboardControlKey(newProjectData!, id);
            }
            setControls(old => ({ ...old, [key]: { permission, selection: { agent: id, model, effort: 'default' } } }));
          }} native={!!client.models} provider={provider} modelConfiguration={data.modelConfiguration} loadModels={client.models ? loadModels : undefined} value={selection} onChange={value => setControls(old => ({ ...old, [controlKey]: { selection: value, permission } }))} disabled={!connected || working}/>
          {!compactCommander && screen === 'conversation' && (busyThread || pendingAction === 'stop') && (pendingAction === 'stop'
            ? <Button type="button" variant="ghost" size="icon" aria-label="Stopping…" aria-busy="true" disabled><Loader2 size={16} className="activity-spin" aria-hidden="true"/></Button>
            : <Button type="button" variant="ghost" size="icon" aria-label="Stop current turn and pause queue" disabled={actionsDisabled} onClick={() => void threadAction('stop')}><Square size={16}/></Button>)}
          <Button type="submit" size="icon" className="companion-send" aria-label={screen === 'new' ? 'Start thread' : busyThread ? 'Queue message' : 'Send reply'} disabled={!canSend}><ArrowUp size={20}/></Button></>}
        afterTools={<>
        {staging && <p className="companion-attachment-status" role="status">Copying attachments to your Mac…</p>}
        <p id="companion-composer-help" className="sr-only">Return inserts a new line on iPhone. Command or Control Enter steers an active turn. The Send button queues a message during an active turn. Stop pauses pending messages.</p></>}
      />}
    </div>}
    <Dialog open={confirmDelete} onOpenChange={setConfirmDelete}><DialogContent><DialogHeader><DialogTitle>Delete thread?</DialogTitle><DialogDescription>Move “{task?.title}” to Deleted on your Mac. Deleting an active thread also stops its work. You can restore it from Deleted on your Mac.</DialogDescription></DialogHeader><DialogFooter><Button variant="ghost" disabled={working} onClick={() => setConfirmDelete(false)}>Cancel</Button><Button variant="destructive" disabled={actionsDisabled} onClick={() => void threadAction('delete')}>Move to Deleted</Button></DialogFooter></DialogContent></Dialog>
  </main></div>;
}
