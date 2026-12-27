import type { ComponentProps } from 'react';
import { McpCatalog } from "../McpCatalog";
import { useLatestFn } from '../hooks/use-latest-fn';
import { navflash, navflashDom, navflashOn } from './navflash'; // navflash: temporary diagnostics
import { observeTranscriptSize } from "../desktop/transcriptPin";
import { BOARD_NOT_FOUND, LINK_NOT_VALID, THREAD_NOT_FOUND, useDeepLinks } from "../deep-link";
import { moveProjectToWorkspace } from "../desktop/workspace-order";
import { PinIcon } from "../conversation/PinControl";
import { useCompletionPing } from "../desktop/useCompletionPing";
import { noteSend } from "../motion/sendFlight";
import { usePresence } from "../motion/usePresence";
import { markVoice, consumeVoice, clearVoice } from "../desktop/voiceOrigin";
import { GlobalSearch } from "../search/GlobalSearch";
import { useHistoryPager } from '../conversation/use-history-pager';
import { useThreadHistory, type ThreadHistoryWindow } from "./use-thread-history";
import { FailedTurnRecovery } from "../conversation/FailedTurnRecovery";
import { describeTurnError } from "../conversation/turnError";
import { selectionLevel } from '../desktop/model-levels';
import { assistantUsageViews } from './native-home';
import { ComposerAgentPicker } from "../desktop/ComposerAgentPicker";
import { ModelConfigurationSettings } from "../desktop/ModelConfigurationSettings";
import { CompanionCommandCard } from './CompanionCommandCard';
import { ProjectBrowser } from './ProjectBrowser';
import { DashboardCall, IDLE_CALL_STATE, END_CALL_EVENT, TOGGLE_MUTE_EVENT, TOGGLE_LISTEN_EVENT, TOGGLE_SPEAK_EVENT, TOGGLE_STANDBY_EVENT, INTERRUPT_CALL_REPLY_EVENT, RETRY_CALL_EVENT, DISMISS_CALL_ERROR_EVENT, DISMISS_REVIEW_EVENT, type DashboardCallState } from "../desktop/DashboardCall";
import { companionCallIo } from "./companion-call";
import { CompanionCall, CALL_CONTROL_EVENT, CALL_ATTACHMENT_EVENT } from "./CompanionCall";
import { createMobileSpeech } from "./mobile-speech";
import { SpeechOutputProvider } from "../conversation/speechOutput";
import { CompanionFreddyVoice } from "../conversation/FreddyVoicePicker";
import { RecordingReview, ReviewContext } from "../RecordingReview";
import { OrganizationSettings } from "./OrganizationSettings";
import { ProductUsageFooter } from "./ProductUsageFooter";
import { SettingsUsage } from './SettingsUsage';
import { CompanionSettingsTabs } from './CompanionSettingsTabs';
import { CompanionSheet } from './CompanionSheet';
import { isCommanderThread } from "../commanderThreads";
import { countUnreflected, logClassified, logMisclassified, sendDisposition } from './send-disposition';
import { readOutbox, saveOutbox, retryableDelivery, retryDelayMs, queuedStatus, type Outgoing } from './outbox';
import { CompanionSkills } from "../skills/SkillCatalog";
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
import { useCallPresence } from './callPresence';
import { useNativeSummaries } from './native-summaries';
import { navDiagnostics } from './nav-diagnostics';
import { useNativeStats } from './native-stats';
import { buildDashboardModel, withCommanderState, dashboardAssistantFor, dashboardControlKey, type DashboardAction } from './native-dashboard';
import { parseScope, resolveScope, scopeHomeSnapshot, serializeScope, useHomeScope } from './home-scope';
import { dashboardScopeDetail } from './boards-diagnostics';
import { clampThreadsPerProject, readShowHidden, readThreadsPerProject, writeShowHidden, writeThreadsPerProject } from './home-options';
import { setDashboard as setNativeDashboard, onDashboardAction } from './native-shell';
import { SchedulesScreen } from "./SchedulesScreen";
import { ShowAndTellScreen } from "./ShowAndTellScreen";
import { useWalkDriver, useWalkSnapshot } from "./pendingWalks";
import { ScoutScreen } from "./scout/ScoutScreen";
import { BoardsHub } from "../boards/BoardsHub";
import { BoardsSurface } from "../boards/BoardsSurface";
import { boardChatProject, latestBoardThread, type BoardChatHost } from "../boards/board-chat";
import { BOARDS_UNAVAILABLE_NOTICE, companionBoardsAvailable, useBoards } from "../boards/boards-api";
import { useWidgetBoardsSync } from "./widget-boards";
import { boardScheduleIds, boardThreadsNeedingYou } from "../boards/BoardThreads";
import { ThreadLinksContext } from "../conversation/ThreadLinksContext";
import { ScoutSettingsGroup } from "./scout/ScoutSettingsGroup";
import { scoutAvailable, type ScoutTabId } from "./scout/types";
import { ConnectedAccounts } from "./ConnectedAccounts";
import { CompanionDashboard } from './CompanionDashboard';
import { ConnectionLoading } from './ConnectionLoading';
import { createCompanionSync, snapshotFetcher, type CompanionSync, type CompanionSyncState } from './companion-sync';
import { openThreadIds, shouldAutoLoadOlder, userScrolledUp } from './transcript-continuity';
import { mergeCachedView, newerTranscript, removedTranscripts, type CachedTranscript, type ViewSnapshot } from './cached-view';
import { createCompanionViewCache, currentViewScope, pruneCompanionCaches, RESTORE_WINDOW_MS, SCROLL_MAP_MAX, type BootRead, type CompanionViewCache, type ScrollMap } from './companion-cache';
import { nativeViewCacheInvoke } from './local-data';
import type { ViewCacheInvoke } from '../cache';
import { Dormouse } from '../desktop/Dormouse';
import { navDirection, type NavDir } from './nav-motion';
import { MascotCoverContext } from '../desktop/mascot-visibility';
import { CommanderPanel, CommanderSheet, ProposalQuestions, chiefLabel, tabsFor, type CommanderTab } from './commander/CommanderChrome';
import { DecisionNotesContext } from '../conversation/decisions';
import { decisionNotesOf } from '../conversation/decisionNotes';
import type { Proposal } from '../desktop/commander/api';
import { ThreadHeader } from './ThreadHeader';
import { nativePlatform } from './native-platform';
import { bindCommander, commanderStateShared, useCommanderData } from './commander/useCommanderData';
import { browserThreadRecencyTracker } from "../thread-recency";
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type FormEvent, type ReactNode } from 'react';
import { threadFailure } from '../desktop/voiceCall';
import { CalendarClock, ArrowDown, ArrowLeft, Menu, MoreHorizontal, Square, X, Paperclip, ArrowUp, FolderGit2, Plus, Search, Monitor, ChevronDown, ShieldAlert, ShieldCheck, Loader2, Cpu, Bot, FolderPlus, Settings, LayoutDashboard, EyeOff } from 'lucide-react';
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
import { detectMobileSurface, focusSendOptions, nativeFocusFields, isChiefProject, mobileFocus } from '../conversation/callFocus';
import type { CallSendOptions } from '../desktop/voiceCall';
import { companionStatusRead, disconnectedClient, scopeCompanion, listableSnapshot, selectThreads, groupCompanionThreads, type CompanionProject, type CompanionThread, type BoardThreadHiding, type CompanionClient, type CommanderClient, type CompanionSnapshot, type ComposerOptions, type ThreadFilter } from './companion';
import { ThreadTranscript, type PendingOutgoing } from '../conversation/ThreadTranscript';
import { QuoteChip } from '../conversation/QuoteBlock';
import { buildQuote, useQuoteDrafts } from '../conversation/quote';
import { ThreadHandoffCard } from '../conversation/ThreadHandoffCard';
import { ThreadConversation, type ThreadConversationServices } from './ThreadConversation';
import { SplitPane } from './SplitPane';
import { chromeRailShowing, railRetapTogglesSections, opensInPane, postSplit, paneStackFor, pushPane, useSplitState, type PaneItem } from './split-pane';
import { MobileComposer } from './MobileComposer';
import { composerOptions, deriveThreadTask, nextOrdinal, outgoingPreview as previewOutgoing, respondToRequest, threadAgentMissing, threadCanReply, threadNotLive, threadPermission, threadReplyState, threadQueue, threadSelection } from './thread-conversation-logic';
import { useWideLayout } from './use-wide-layout';
import { HandoffChip } from '../conversation/HandoffCard';
import { unsupportedHandoffResolve } from '../conversation/handoff';
import { ThreadLinksProvider } from '../conversation/ThreadLinksContext';
import { threadModelLabel, threadModelParts } from '../conversation/threadModelLabel';
import { PreviewContext, PreviewExternalContext } from '../conversation/localhostPreview';
import { onPushProblem, previewOpen, previewOpenExternal } from './native-client';
import { TodoPanel } from '../conversation/TodoList';
import { groupThreadsByDay, threadListStatus } from '../desktop/types';
import { describeRequest, Permission } from '../desktop/AgentRequest';
import { ApprovalContext, approvalThreadContext } from '../desktop/ApprovalContext';
import { isAlwaysLight, isTheme } from "../desktop/themes";
import { useTheme } from '../desktop/use-theme';
import { useBubbleColor } from '../appearance/use-bubble-color';
import { BubbleColorSetting } from '../appearance/BubbleColorSetting';
import { MascotHero } from '../desktop/MascotScenes';
import { ManagerAvatar } from '../avatar/ManagerAvatar';
import { ThreadActivity, companionActivity } from './ThreadActivity';
import { TranscriptSkeleton } from './TranscriptSkeleton';
import { scrollBehavior } from '../motion/scroll-behavior';
import { usePendingThreadActions } from '../conversation/usePendingThreadActions';
import { MessageQueue } from './MessageQueue';
import { UsageNotice } from '../conversation/UsageNotice';
import { DropdownMenu, DropdownMenuTrigger, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator } from '@freddai/ui/components/dropdown-menu';
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter } from '@freddai/ui/components/dialog';
import { useWebOverlay } from './use-web-overlay';
import { ConversationUsage } from '../desktop/ConversationUsage';
import { PermissionSelect } from '../desktop/PermissionSelect';
import { chiefDefaultSelection, defaultSelection, hasModelCatalog, pickOverridesChiefLevel, type AgentSelection, type Model } from '../desktop/agent-selection';
import { providerName } from '../desktop/types';
import type { Attachment, Message, PermissionMode } from '../desktop/types';
import { addPick, deliverPick, fullAccessOnHold, replyPermission, settlePicks, shownPermission, PICK_GRACE_MS, type HostPermission, type PermissionPicks } from '../permission-picks';
import './mobile.css';
import './mobile-wide.css';
import { useConnectionStatus } from './use-connection-status';
import { describeConnection } from './connection-status';
import { logCall, reportCallBlocked, setCallBlockedSink, CALL_PROBLEM_EVENT } from './call-diagnostics';
import { threadCallBlockedReason, pillUnavailableReason } from './call-guard';
import { useNativeShell, haptic, isNativeShell, probeNativeShell, setMode as setNativeModeRaw, type NativeMode, setComposerText as setNativeComposerText, discardFiles as discardNativeFiles, setVoice as setNativeVoice, appendComposerText as appendNativeComposerText, onVoiceRecorded, onVoiceError, pickOption, type NativeFile, type RecordedDraft, onNavBack, onDiagBatch, onComposerSend, setConnection as setNativeConnection, onConnectionTap, onConnectionRetry, onComposerDraft, setThreadMeta as setNativeThreadMeta, onThreadAction, onSelectThread, onNewThread, onDashboard, consumePendingNotification } from './native-shell';
import { installJsTrace, jsTrace, tracePoll } from './js-trace';
import { navStart, navState } from '../diagnostics/nav-timing';
import { installMobileNavTimingSink } from '../diagnostics/nav-timing-sinks';
import { migrateLocalRead, readFromThreads } from '../read-sync';
import { threadAttention } from "../conversation/thread-attention";
import { useOfficeHeight } from './office-height';
import { changedFields, companionThreadFaded, createChangeSender, createModeSender, createThreadActionHandler, fieldFingerprint, nativeRunState, createThreadEventHandlers } from './native-threads';
import type { PickerOption, NativeCallState } from './native-shell';
import { readDrafts, writeDrafts, applyNativeDraft } from './drafts-store';
import { PRIVATE_THREAD_HINT, supportsPrivateThread } from '@freddai/shared/agent/types';
import { Badge } from '@freddai/ui/components/badge';
import { applyPublishedShowRoutine } from '../conversation/chiefDisplay';
import { assistantLabel, attachmentLimitError, modelPillLabel, pickerLabel, pickNewProject, PERMISSION_OPTIONS, permissionLabel, projectOptions, saveLastProject, savedLastProject, saveLastAssistant, lastAssistantFor, savedControls, saveControls, supportsPermissions } from './native-home';
/** How long a left private thread survives before it is purged; reopening it inside this window cancels the purge. */
export const PRIVATE_PURGE_GRACE_MS = 1000;
const PRIVATE_THREAD_UNSUPPORTED = 'Private threads are available on Claude, Ollama, OpenRouter and Codex accounts.';
type CompanionCallTarget = { thread: string | null; project: string; assistant?: string };

function savedDrafts(): Record<string, string> { const loaded = readDrafts(); jsTrace(`drafts.loaded keys=${Object.keys(loaded).join(',')} raw=${(localStorage.getItem('freddai.companion.drafts') || '').length}`); return loaded; }
function Pill({ icon, label, value, onClick, disabled }: { icon: ReactNode; label: string; value: string; onClick: () => void; disabled?: boolean }) {
  return <button type="button" className="companion-pill" aria-label={`${label}: ${value}`} disabled={disabled} onClick={onClick}>
    {icon}<span className="companion-pill-value">{value}</span><ChevronDown size={13} aria-hidden="true"/>
  </button>;
}
const initial: CompanionSnapshot = { projects: [], threads: [] };

installJsTrace(); // before the first render; no-op outside Tauri
installMobileNavTimingSink(); // nav/fetch timing lines go to the native diag log as `ev=nav_timing` / `ev=fetch_timing`
const shallowSame = (a: object | null, b: object | null) => a === b || (!!a && !!b && Object.keys(a).length === Object.keys(b).length && Object.entries(a).every(([k, v]) => Object.is(v, (b as Record<string, unknown>)[k])));
/**
 * The engine's state as a React external store. `getState()` builds a fresh object each call, so keep the last one while nothing the screen shows moved:
 * an `unchanged` reply (new top-level object, same fields), the in-flight flag and the poll timestamp do not re-render the app every second.
 */
function useSyncState(sync: CompanionSync): CompanionSyncState {
  const last = useRef<CompanionSyncState | null>(null);
  const getSnapshot = useCallback(() => {
    const next = sync.getState(), prev = last.current;
    if (prev && shallowSame(prev.snapshot, next.snapshot) && prev.cursor.revision === next.cursor.revision && prev.cursor.hostId === next.cursor.hostId && (prev.lastOkAt === null) === (next.lastOkAt === null) && prev.lastError === next.lastError) return prev;
    return (last.current = next);
  }, [sync]);
  return useSyncExternalStore(sync.onState, getSnapshot, getSnapshot);
}
type ThreadRowProps = { t: CompanionThread; current: boolean; faded: ReturnType<typeof companionThreadFaded>; status: string; label: string; celebrate: boolean; showDone: boolean; ownerName?: string; ownerColor?: string; handoff: boolean; onOpen: (id: string) => void; onUnpin: (id: string) => void };
/** One row of the thread list. Memoized: it re-renders only when its own thread object or one of the few derived values changes. */
const ThreadRow = memo(function ThreadRow({ t, current, faded, status, label, celebrate, showDone, ownerName, ownerColor, handoff, onOpen, onUnpin }: ThreadRowProps) {
  const sent = t.last_user_message_at ?? t.updated;
  return <button className={`companion-row${celebrate ? ' companion-row-celebrate' : ''}`} aria-current={current ? "page" : undefined} data-faded={faded} onClick={() => onOpen(t.id)}><span className={`companion-state${celebrate ? ' state-dot-celebrate' : ''}`} data-status={status}/><span><strong title={t.title}>{t.title}</strong><small>{ownerName !== undefined && <ProjectPill name={ownerName} color={ownerColor} />}{label}{t.queued > 0 ? ` · ${t.queued} queued` : ''}{handoff && <> <HandoffChip /></>}</small></span>{t.pinned && <span role="button" tabIndex={0} className="companion-pin" aria-label="Unpin thread" title="Unpin thread" onClick={e => { e.stopPropagation(); e.preventDefault(); onUnpin(t.id); }} onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); e.stopPropagation(); onUnpin(t.id); } }}><PinIcon pinned size={14} /></span>}{t.scheduled && <CalendarClock size={14} aria-label="Scheduled task" style={{ flexShrink: 0 }} />}{showDone && <span className="companion-done-badge" aria-hidden="true">✓ done</span>}<time dateTime={new Date(sent).toISOString()}>{new Date(sent).toLocaleDateString(undefined, {month:'short',day:'numeric'})}</time></button>;
});
/** A boot cache read that has not answered by now stops holding the first frame back (it is then logged and the launch continues as a no-cache launch). */
const BOOT_READ_TIMEOUT_MS = 1500;
type MobileAppProps = { client?: CompanionClient; onPairAgain?: () => void; desktop?: boolean; deviceSettings?: ReactNode; /** The encrypted view cache's command bridge (Tauri by default; tests pass the in-memory fake). */ viewCacheInvoke?: ViewCacheInvoke };
/** A dashboard call's controls belong to the Master Chief conversation (they replace its composer); on the dashboard itself only the header indicator shows. */

const NO_PROPOSALS: readonly Proposal[] = [];

/** Phones and tablets speak through the paired Mac's local voice (device voice as fallback); one output per client. */
export function MobileApp(props: MobileAppProps) {
  const nativeShell = useNativeShell();
  const output = useMemo(() => createMobileSpeech(props.client ?? disconnectedClient, nativeShell), [props.client, nativeShell]);
  return <SpeechOutputProvider value={output}><MobileAppBody {...props} /></SpeechOutputProvider>;
}
function MobileAppBody({ client = disconnectedClient, onPairAgain, desktop = false, deviceSettings, viewCacheInvoke = nativeViewCacheInvoke }: MobileAppProps) {
  navDiagnostics.render();
  const { theme, setTheme, saved: themeSaved } = useTheme();
  const bubble = useBubbleColor();
  const [navigatorOpen, setNavigatorOpen] = useState(true);
  // One sync engine for the life of this mount: every snapshot fetch goes through it (single flight, cursor, delta). `rawData` is its raw snapshot
  // (it still holds manager projects and their conversations, needed to open a manager chat) with the last on-disk view laid under it until the Mac answers.
  // `data` is what every list, picker, count and search sees: no manager projects/threads, no legacy Scout threads.
  const sync = useMemo(() => createCompanionSync({ fetch: snapshotFetcher(client) }), [client]);
  const pendingDispose = useRef(new Map<CompanionSync, ReturnType<typeof setTimeout>>());
  // Deferred so React StrictMode's mount, cleanup, mount does not kill the engine it is about to reuse.
  useEffect(() => {
    const timer = pendingDispose.current.get(sync);
    if (timer !== undefined) { clearTimeout(timer); pendingDispose.current.delete(sync); }
    return () => { pendingDispose.current.set(sync, setTimeout(() => { sync.dispose(); pendingDispose.current.delete(sync); }, 0)); };
  }, [sync]);
  const syncState = useSyncState(sync);
  const loaded = syncState.lastOkAt !== null;
  const viewScope = useMemo(() => currentViewScope(), []);
  const viewCache = useMemo(() => createCompanionViewCache(viewCacheInvoke, viewScope), [viewCacheInvoke, viewScope]);
  const [boot, setBoot] = useState<BootRead | null>(null);
  /** The boot cache read has answered (hit, miss, failed or timed out). Until then the first frame must not claim "connecting" or "empty". */
  const [bootSettled, setBootSettled] = useState(false);
  /** Inside the Tauri shell the native-shell probe answers a few ms after the first render; until then the web layout must not draw (it would flash the full web UI). */
  const [shellProbed, setShellProbed] = useState(() => typeof window === 'undefined' || !('__TAURI_INTERNALS__' in window) || isNativeShell());
  /** Native launch sets the Dashboard screen in an effect; the first native frame must wait for it (the initial screen is the web Threads list). */
  const [launchDone, setLaunchDone] = useState(false);
  const [diskTranscripts, setDiskTranscripts] = useState<Record<string, CachedTranscript>>({});
  /** Threads whose disk transcript read is done (hit or miss), so a miss is not read again and a pending read shows loading, not an error. */
  const [diskRead, setDiskRead] = useState<Record<string, 'reading' | 'hit' | 'miss'>>({});
  const diskReading = useRef(new Set<string>());
  const hasCache = boot?.list != null;
  const view: ViewSnapshot | null = useMemo(() => mergeCachedView(syncState.snapshot, boot?.list ?? null, diskTranscripts), [syncState.snapshot, boot?.list, diskTranscripts]);
  // A project move shows at once; it lasts only until the engine moves to a newer revision (the Mac's order is then authoritative).
  const [orderMove, setOrderOverride] = useState<{ order: string[]; revision: number } | null>(null);
  const orderOverride = orderMove && orderMove.revision === syncState.cursor.revision ? orderMove.order : null;
  const [trackThreadRecency] = useState(browserThreadRecencyTracker);
  const rawData: CompanionSnapshot = useMemo(() => {
    if (!view) return initial;
    const withOrder = orderOverride ? { ...view, threadList: { ...view.threadList, projectOrder: orderOverride } } : view;
    return { ...withOrder, threads: trackThreadRecency(withOrder.threads) };
  }, [view, orderOverride, trackThreadRecency]);
  const [error, setError] = useState(''), ready = loaded || hasCache;
  const [pathRefreshing, setPathRefreshing] = useState(false);
  // Which threads belong to a board's scheduled refresh (set once the board list loads); those are listed under the board, not in the thread lists. `rawData` still holds them so they open.
  const [boardThreadHiding, setBoardThreadHiding] = useState<BoardThreadHiding | undefined>(undefined);
  const data = useMemo(() => listableSnapshot(rawData, boardThreadHiding), [rawData, boardThreadHiding]);
  const { status: connection, connected, attempt, succeeded, failed, nextDelay } = useConnectionStatus();
  // Boot timing (diagnostics only): content from the disk cache or from the first network snapshot.
  const bootStarted = useRef(false);
  if (!bootStarted.current) { bootStarted.current = true; navStart('mobile.boot', 'app'); }
  useEffect(() => {
    if (loaded) navState('mobile.boot', 'app', 'content', { source: 'network' });
    else if (hasCache) navState('mobile.boot', 'app', 'content', { source: 'disk' });
    else if (connection.state === 'down') navState('mobile.boot', 'app', 'offline');
    else navState('mobile.boot', 'app', 'loading');
  }, [loaded, hasCache, connection.state]);
  const attemptReason = useRef<'poll' | 'manual' | 'foreground'>('poll'), [recovered, setRecovered] = useState(false), previousState = useRef(connection.state);
  const [bannerDismissed, setBannerDismissed] = useState(false), [detailsOpen, setDetailsOpen] = useState(false);
  const [project, setProject] = useState(''), [query, setQuery] = useState(''), [filter, setFilter] = useState<ThreadFilter>('all');
  const [projectBrowserOpen, setProjectBrowserOpen] = useState(false);
  const [workspacesOpen, setWorkspacesOpen] = useState(false);
  const [workspace, setWorkspace] = useState(() => { try { return localStorage.getItem('freddai.companion.workspace') || ''; } catch { return ''; } });
  const scopedData = scopeCompanion(data, workspace);
  const projectName = (name: string | null | undefined) => formatProjectName(name, data.threadList?.projectNameUppercase);
  useEffect(() => { applyPublishedShowRoutine(data.threadList?.showRoutineChiefUpdates); }, [data.threadList?.showRoutineChiefUpdates]);
  function chooseWorkspace(id: string) {
    if (id === '__manage_workspaces') { setWorkspacesOpen(true); return; }
    setWorkspace(id); setProject(''); setQuery(''); setFilter('all'); setOlderPages({});
    try { localStorage.setItem('freddai.companion.workspace', id); } catch { /* Optional local preference. */ }
  }
  useEffect(() => { if (loaded && workspace && !data.workspaces?.some(w => w.id === workspace)) chooseWorkspace(''); }, [loaded, workspace, data.workspaces]);
  const navigationRevision = useRef(0);
  const [screen, setScreenState] = useNavigationState<'threads' | 'conversation' | 'new' | 'dashboard' | 'project' | 'schedules' | 'showandtell' | 'scout' | 'boards'>(desktop ? 'dashboard' : 'threads', navigationRevision), [selected, setSelected] = useNavigationState('', navigationRevision);
  // A conversation embedded in a board's chat column also needs its thread's full messages from the host.
  const [embeddedThread, setEmbeddedThread] = useState<string | null>(null);
  const [callTarget, setCallTarget] = useState<CompanionCallTarget | null>(null);
  /** A call the board chat asked for on this thread; CompanionCall starts it once the thread is open. */
  const [boardCallRequest, setBoardCallRequest] = useState<string | null>(null);
  const snapshotThread = screen === 'conversation' ? selected : embeddedThread ?? callTarget?.thread ?? undefined;
  const [drafts, setDrafts] = useState<Record<string, string>>(savedDrafts), [newProject, setNewProject] = useState(''), [working, setWorking] = useState(false), [retry, setRetry] = useState(0);
  // Presentation belongs to the entry point, never to the conversation screen itself.
  const [threadSheet, setThreadSheet] = useState(false);
  // Browser sheet exit: the sheet stays mounted while it slides down, then the real close runs.
  const [sheetExiting, setSheetExiting] = useState(false);
  const sheetExitTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(sheetExitTimer.current), []);
  useEffect(() => { if (!threadSheet) { clearTimeout(sheetExitTimer.current); setSheetExiting(false); } }, [threadSheet]);
  // Direction of the last screen change (depth: dashboard/threads 0, project 1, conversation/new 2) so the body can slide in from the right side of travel.
  const nativeShell = useNativeShell();
  const [navMotion, setNavMotion] = useState({ screen, dir: 'none' as NavDir, tick: 0, sheet: false });
  if (navMotion.screen !== screen || navMotion.sheet !== threadSheet) {
    setNavMotion({ screen, sheet: threadSheet, tick: navMotion.tick + 1, dir: navDirection({ nativeShell, from: navMotion.screen, to: screen, sheet: threadSheet, fromSheet: navMotion.sheet }) });
  }
  const sheetReturn = useRef<{ screen: typeof screen; selected: string } | null>(null);
  // Project sheet: list -> conversation inside one sheet. `thread` is set while a conversation from the list is open.
  const [projectSheet, setProjectSheet] = useState<{ project: string; thread: string | null } | null>(null);
  const [projectTab, setProjectTab] = useState<ProjectSheetTab>('threads');
  // Focus-aware Master Chief calls: what THIS device shows, computed locally (no host registry). Hidden app = none/app_inactive.
  const [appVisible, setAppVisible] = useState(() => typeof document === 'undefined' || document.visibilityState === 'visible');
  useEffect(() => {
    const onChange = () => setAppVisible(document.visibilityState === 'visible');
    document.addEventListener('visibilitychange', onChange);
    return () => document.removeEventListener('visibilitychange', onChange);
  }, []);
  const callSurface = useMemo(detectMobileSurface, []);
  const focusInput = { sessions: rawData.threads, projects: rawData.projects, screen, selected: selected || null, projectSheet, surface: callSurface };
  const focusInputRef = useRef(focusInput); focusInputRef.current = focusInput;
  const liveFocus = useMemo(() => mobileFocus({ ...focusInput, visible: appVisible }), [rawData.threads, rawData.projects, screen, selected, projectSheet, callSurface, appVisible]);
  // Read synchronously by the call controller (speech start, send): the visibility is read live, the rest is the latest render's.
  const getCallFocus = useCallback(() => mobileFocus({ ...focusInputRef.current, visible: typeof document === 'undefined' || document.visibilityState === 'visible' }), []);
  // UIKit displays one live shell. Retain the covered transcripts and the state needed to put that shell back.
  type CoveredThread = {
    id: string;
    project: typeof projectSheet;
    commander: { open: boolean; tab: CommanderTab };
    transcript: ReactNode;
    thread?: CompanionThread;
    scroll: number | null;
    history?: ThreadHistoryWindow;
    /** The entry is the non-sheet conversation underneath the first sheet (e.g. Master Chief); popping it leaves sheet mode. */
    root?: boolean;
    /** The entry is a board a thread was opened from (id `board:<id>`), not a thread. */
    board?: OpenBoards;
  };
  /** The board open on the Boards screen (null = the hub), and whether the hub sits behind it (false when a link opened the board directly). */
  type OpenBoards = { id: string | null; hub: boolean; filter?: { kind: 'workspace' | 'project'; id: string } };
  /** Everything needed to put back the page a board was opened from. */
  type BoardReturn = {
    screen: typeof screen; selected: string; sheet: boolean; sheetReturn: { screen: typeof screen; selected: string } | null;
    project: typeof projectSheet; projectTab: ProjectSheetTab; managerNew: string | null; managerFromDashboard: boolean;
    covered: CoveredThread[]; conversation?: CoveredThread; scroll: number | null;
    /** The board page underneath, when this board was opened from a thread that was itself opened from a board. */
    outer: BoardReturn | null;
  };
  const boardReturn = useRef<BoardReturn | null>(null);
  /** Scroll offset to put back on a non-conversation page (conversations restore theirs through `returningThread`). */
  const boardReturnScroll = useRef<number | null>(null);
  /** The new-thread composer will start a private (incognito) thread. */
  const [newPrivate, setNewPrivate] = useState(false);
  const [coveredThreads, setCoveredThreads] = useState<CoveredThread[]>([]);
  const returningThread = useRef<CoveredThread | undefined>(undefined);
  // First run of a manager chat (no thread yet): the MANAGED project's id. Only meaningful on the 'new' screen.
  const [managerNew, setManagerNew] = useState<string | null>(null);
  const [openingManager, setOpeningManager] = useState(false), [managerOpenError, setManagerOpenError] = useState('');
  const setScreen: typeof setScreenState = useCallback(next => {
    navflash('nav.setScreen', { next: typeof next === 'string' ? next : 'fn', clearsCovered: true }); // navflash
    sheetReturn.current = null;
    setCoveredThreads([]);
    returningThread.current = undefined;
    managerFromDashboard.current = false;
    setThreadSheet(false);
    setProjectSheet(null);
    setScreenState(next);
  }, [setScreenState]);
  function openThreadSheet(id: string) {
    navflash('nav.openThreadSheet', { id, screen, selected, sheet: threadSheet, covered: coveredThreads.length }); // navflash
    if (desktop) { setSelected(id); setScreen('conversation'); return; }
    // From a board that is itself a sheet, the thread goes on top of it and closing the thread shows the board again.
    if (screen === 'boards' && threadSheet) {
      returningThread.current = undefined;
      setCoveredThreads([...coveredThreads, { id: `board:${boardsOpen.id ?? ''}`, board: boardsOpen, project: null, commander: { open: false, tab: commanderTab }, transcript: null, scroll: null }]);
    }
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
    if (screen === 'boards' || coveredThreads.length) { closeThreadSheet(); return; }
    if (projectSheet?.thread || managerNew) backToProjectList(); else closeThreadSheet();
  }
  function closeThreadSheet() {
    navflash('nav.closeThreadSheet', { screen, selected, sheet: threadSheet, covered: coveredThreads.map(c => c.id), exiting: sheetExiting, nativeShell }); // navflash
    if (sheetExiting) return;
    const parent = coveredThreads.at(-1);
    jsTrace(`sheet.close covered=${coveredThreads.length} parent=${parent ? `${parent.id} root=${!!parent.root} held=${parent.thread && parent.thread.messagesLoaded !== false ? parent.thread.messages.length : 'no'}` : 'none'} selected=${selected}`);
    const canAnimate = threadSheet && !nativeShell && typeof matchMedia === 'function' && !matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (screen === 'boards' && boardReturn.current) {
      // The web sheet slides away only when the page underneath is not a sheet itself.
      if (canAnimate && !boardReturn.current.sheet) { setSheetExiting(true); sheetExitTimer.current = setTimeout(closeBoard, 200); }
      else closeBoard();
      return;
    }
    if (parent?.board) {
      setCoveredThreads(coveredThreads.slice(0, -1));
      setBoardsOpen(parent.board);
      setProjectSheet(null);
      setScreenState('boards');
      return;
    }
    if (parent) {
      returningThread.current = { ...parent };
      setCoveredThreads(coveredThreads.slice(0, -1));
      setSelected(parent.id);
      if (parent.root) { sheetReturn.current = null; setThreadSheet(false); }
      setProjectSheet(parent.project);
      setCommanderTab(parent.commander.tab);
      setSheetOpen(parent.commander.open);
      return;
    }
    if (canAnimate) { setSheetExiting(true); sheetExitTimer.current = setTimeout(finishCloseThreadSheet, 200); return; }
    finishCloseThreadSheet();
  }
  function finishCloseThreadSheet() {
    const destination = sheetReturn.current;
    navflash('nav.finishCloseThreadSheet', { destination: destination ?? null }); // navflash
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
  const dashboardRetained = screen === 'dashboard' || (threadSheet && sheetReturn.current?.screen === 'dashboard') || (screen === 'boards' && boardReturn.current?.screen === 'dashboard');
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
    if (screen === 'dashboard' && !threadSheet) void setNativeMode('dashboard', { title: 'Dashboard' }, { force: true }).catch(e => setError(`Native shell: ${e instanceof Error ? e.message : String(e)}`));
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
  const [homeScope, setHomeScope] = useHomeScope();
  useEffect(() => writeShowHidden(showHiddenProjects), [showHiddenProjects]);
  // Experimental (Settings > Experimental), off by default: pinned thread to-do card + a status line on list rows. One setting on the Mac, synced to every device.
  useEffect(() => writeThreadsPerProject(threadsPerProject), [threadsPerProject]);
  async function moveProjectWorkspace(project: string, source: string | null, target: string | null) {
    if (!connected || !client.saveWorkspaces || !data.workspaces) return;
    try {
      await client.saveWorkspaces(moveProjectToWorkspace(data.workspaces, project, target, undefined, source));
      await refreshNow();
    } catch (error) { setError(String(error)); }
  }
  async function setProjectHidden(project: string, hidden: boolean) {
    if (!connected || !client.setProjectHidden) return;
    try { await client.setProjectHidden(project, hidden); await refreshNow(); }
    catch (error) { setError(String(error)); }
  }
  async function setProjectPinned(project: string, pinned: boolean) {
    if (!connected || !client.setProjectPinned) return;
    try { await client.setProjectPinned(project, pinned); await refreshNow(); }
    catch (error) { setError(String(error)); }
  }
  const [dashboardAssistant, setDashboardAssistant] = useState('');
  // The last measured Office height is remembered so a relaunch reserves the final space in the first content frame (no 240 -> measured jump that moves the list).
  const [officeHeight, setOfficeHeight] = useOfficeHeight();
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
  const [keepRecorder, setKeepRecorder] = useState(false);
  const showAndTellFrom = useRef<'threads' | 'dashboard'>('threads');
  const openShowAndTell = () => { showAndTellFrom.current = screen === 'dashboard' ? 'dashboard' : 'threads'; setScreen('showandtell'); };
  const scoutFrom = useRef<'threads' | 'dashboard'>('threads');
  const [scoutTab, setScoutTab] = useState<ScoutTabId>('inflow');
  const openScout = (tab: ScoutTabId = 'inflow') => { scoutFrom.current = screen === 'dashboard' ? 'dashboard' : 'threads'; setScoutTab(tab); setWorkspacesOpen(false); setScreen('scout'); };
  const openSchedules = () => { schedulesFrom.current = screen === 'dashboard' ? 'dashboard' : 'threads'; setScreen('schedules'); };
  const [boardsOpen, setBoardsOpen] = useState<OpenBoards>({ id: null, hub: true });
  /**
   * The one way onto the Boards screen: remembers the page it leaves (thread, sheets, project, scroll), and `closeBoard` puts exactly that back.
   * Every entry point (chat link, home row, All boards, widget) goes through here, so none of them decides where closing leads.
   */
  function showBoards(open: OpenBoards, asSheet: boolean) {
    const scroll = viewport.current?.scrollTop ?? null;
    const conversation: CoveredThread | undefined = screen === 'conversation' && selected ? {
      id: selected, project: projectSheet, commander: { open: sheetOpen, tab: commanderTab },
      transcript, thread: task, scroll: scroll ?? 0, history: history.window, root: !threadSheet,
    } : undefined;
    if (screen !== 'boards') {
      const overBoard = coveredThreads.some(entry => entry.board) || sheetReturn.current?.screen === 'boards';
      boardReturn.current = {
        screen, selected, sheet: threadSheet, sheetReturn: sheetReturn.current, project: projectSheet, projectTab, managerNew, managerFromDashboard: managerFromDashboard.current,
        covered: coveredThreads, conversation, scroll, outer: overBoard ? boardReturn.current : null,
      };
    }
    jsTrace(`board.open id=${open.id ?? 'hub'} from=${screen} sheet=${threadSheet} covered=${coveredThreads.length} asSheet=${asSheet}`);
    setBoardsOpen(open);
    setWorkspacesOpen(false);
    if (!asSheet) { setScreen('boards'); return; }
    if (conversation) { returningThread.current = undefined; setCoveredThreads([...coveredThreads, conversation]); }
    if (!sheetReturn.current) sheetReturn.current = { screen, selected };
    managerFromDashboard.current = false;
    setProjectSheet(null);
    setSheetOpen(false);
    setScreenState('boards');
    setThreadSheet(true);
  }
  /** Leaves the Boards screen for the page it was opened from. */
  function closeBoard() {
    const back = boardReturn.current;
    jsTrace(`board.close to=${back?.screen ?? 'none'} sheet=${back?.sheet ?? false} covered=${back?.covered.length ?? 0}`);
    if (!back) { setScreen('dashboard'); return; }
    boardReturn.current = back.outer;
    sheetReturn.current = back.sheetReturn;
    managerFromDashboard.current = back.managerFromDashboard;
    returningThread.current = back.conversation && { ...back.conversation };
    boardReturnScroll.current = back.conversation ? null : back.scroll;
    setCoveredThreads(back.covered);
    setSelected(back.selected);
    setProjectSheet(back.project);
    setProjectTab(back.projectTab);
    setManagerNew(back.managerNew);
    if (back.conversation) { setCommanderTab(back.conversation.commander.tab); setSheetOpen(back.conversation.commander.open); }
    setThreadSheet(back.sheet);
    setScreenState(back.screen);
  }
  /** The Boards list, full screen. */
  const openBoards = (filter?: OpenBoards['filter']) => showBoards({ id: null, hub: true, filter }, false);
  /** One board: in the workspace pane while split view shows one, otherwise as a sheet over the page (the Mac-width layout and the browser's chat use the full screen). */
  function openBoard(id: string) {
    if (opensInPane(split, { kind: 'board', id }, undefined)) { jsTrace(`split.pane.open kind=board id=${id}`); setPaneOpen({ kind: 'board', id }); return; }
    showBoards({ id, hub: false }, !desktop && (iosThreadSheets || screen !== 'conversation'));
  }
  const boardsAvailable = companionBoardsAvailable(client, data);
  // Split view (folding iPhone, unfolded): what was opened from the chat into the workspace pane. Kept while folded, so unfolding shows it again.
  const split = useSplitState();
  // What was opened in the workspace pane, oldest first: the last one shows, closing it shows the one before (or the pane's home view).
  const [paneStack, setPaneStack] = useState<PaneItem[]>([]);
  const paneShown = split.active ? paneStackFor(paneStack, screen === 'conversation' ? selected : undefined, id => rawData.threads.some(t => t.id === id)) : [];
  const paneItem = paneShown.length ? paneShown[paneShown.length - 1] : null;
  const setPaneOpen = (item: PaneItem | null) => setPaneStack(stack => item ? pushPane(stack, item) : []);
  const closePane = () => setPaneStack(stack => { const top = paneShown[paneShown.length - 1]; return top ? stack.filter(x => !(x.kind === top.kind && x.id === top.id)) : []; });
  const boardsState = useBoards(boardsAvailable ? client.boards : undefined, { active: screen === 'boards' || (screen === 'project' && projectTab === 'boards') || paneItem?.kind === 'board', log: client.log ? (event, detail) => client.log!(event, detail) : undefined });
  const loggedDashboardScope = useRef('');
  useWidgetBoardsSync(boardsAvailable ? client.boards : undefined, boardsState, { log: client.log ? (event, detail) => client.log!(event, detail) : undefined, hostLacksBoards: data.hostCapabilities !== undefined && data.hostCapabilities.boards !== true });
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
  // Access modes picked on this device for existing threads, kept only until the Mac's snapshot shows them (see permission-picks).
  const [permissionPicks, setPermissionPicks] = useState<PermissionPicks>({});
  const [controls, setControls] = useState<Record<string, { selection: AgentSelection; permission: PermissionMode }>>(() => Object.fromEntries(Object.entries(savedControls()).map(([key, selection]) => [key, { selection, permission: 'bypass' as PermissionMode }])));
  useEffect(() => { saveControls(controls); }, [controls]);
  const [attachments, setAttachments] = useState<Record<string, Attachment[]>>({});
  const [staging, setStaging] = useState(false);
  const textarea = useRef<HTMLTextAreaElement>(null);
  const viewport = useRef<HTMLDivElement>(null);
  const nearBottom = useRef(true);
  // Under the floating native bar the compose area (queue, quote chip, notices) is out of flow; its height becomes --compose-area-height so the transcript keeps clear of it.
  const composeObserver = useRef<ResizeObserver | null>(null);
  const composeAreaRef = useCallback((el: HTMLElement | null) => {
    composeObserver.current?.disconnect();
    composeObserver.current = null;
    const root = document.documentElement;
    if (!el) { root.style.removeProperty('--compose-area-height'); return; }
    const measure = () => root.style.setProperty('--compose-area-height', `${Math.ceil(el.getBoundingClientRect().height)}px`);
    // No synchronous read here (this runs during the commit and would force a layout before the first paint): the observer's first callback fires after layout and before paint.
    if (typeof ResizeObserver === 'undefined') { measure(); return; }
    composeObserver.current = new ResizeObserver(measure);
    composeObserver.current.observe(el, { box: 'border-box' });
  }, []);
  const backSwipe = useRef<{ x: number; y: number } | null>(null);
  const [showLatest, setShowLatest] = useState(false);
  const requestIds = useRef<Record<string, string>>({});
  const deliveryNavigation = useRef<Record<string, number>>({});
  // iOS native shell: the header and composer of a conversation are native UIKit views around this webview.
  const iosThreadSheets = nativeShell && nativePlatform() === 'ios';
  useWebOverlay(nativeShell);
  const newCallRequest = useRef<string | null>(null);
  const lastCallRequest = useRef<string | null>(null);
  const [threadCallActive, setThreadCallActive] = useState(false);
  const setCallActive = useCallback((active: boolean) => {
    setThreadCallActive(active);
    if (!active) setCallTarget(null);
  }, []);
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
  /** Identical consecutive set_mode payloads are skipped (see createModeSender); the first call after (re)load always sends. */
  const modeSender = useRef(createModeSender<{ mode: NativeMode; theme: string | null } & NonNullable<Parameters<typeof setNativeModeRaw>[1]>>(({ mode, theme: _theme, ...options }) => setNativeModeRaw(mode, options), jsTrace));
  /** `force` re-sends even an identical payload: for callers that re-assert native state (native is waiting on an answer). */
  const setNativeMode = (mode: NativeMode, options: Parameters<typeof setNativeModeRaw>[1] = {}, { force = false }: { force?: boolean } = {}) => {
    lastModeAt.current = Date.now();
    navflash('native.setMode', { mode, threadSheet: !!options.threadSheet, back: !!options.back, title: options.title ?? null, force }); // navflash
    if (navBackPendingAt.current && lastModeAt.current - navBackPendingAt.current < 2_000) { navBackPendingAt.current = 0; jsTrace(`navBack.modeSent mode=${mode}`); }
    navDiagnostics.nav('mode', { mode, threadSheet: !!options.threadSheet, back: !!options.back });
    const dashboardOwnsScreen = isCommander || screen === 'new' && !!commanderProject && newProject === commanderProject.id;
    const threadState = threadCallRef.current;
    const baseCall = options.call ?? (threadState ? { ...threadState, inline: threadState.inline && callInView } : { ...dashboardCallRef.current, inline: dashboardOwnsScreen, modelLabel: callLabel, ...nativeFocusFields(dashboardCallRef.current) });
    // The bottom pill mirrors this: why a tap on it would be refused right now (null when a start would be attempted or a call is live).
    const rawOptions = { ...options, ...(screen === 'conversation' || screen === 'new' ? { draftKey: key, draftText: drafts[key] || '' } : {}), call: { ...baseCall, unavailableReason: baseCall.active ? null : pillUnavailable }, ...(options.composerHidden ?? callStageRef.current ? { composerHidden: true } : {}) };
    // The raw call is a no-op until the shell attaches: never remember a payload that was not actually sent.
    if (!isNativeShell()) modeSender.current.reset();
    return modeSender.current({ mode, theme: document.documentElement.dataset.freddaiTheme ?? null, ...rawOptions }, { force }).then(() => undefined);
  };
  const dashboardReviewingRef = useRef(false);
  dashboardReviewingRef.current = dashboardReviewing;
  const callActive = threadCallActive || dashboardCallActive;
  const dashboardCallIo = useMemo(() => companionCallIo(client), [client, nativeShell]);
  const callActiveRef = useRef(callActive);
  callActiveRef.current = callActive;
  useEffect(() => { if (!callActive) { newCallRequest.current = null; lastCallRequest.current = null; } }, [callActive]);
  const callDelivery = outgoing.find(message => message.id === lastCallRequest.current);
  const nativePrompts = useRef<Record<string, string>>({});
  // Native attachments already uploaded to the Mac, by tmp path, so a retried send does not upload twice.
  const uploaded = useRef<Record<string, Attachment>>({});
  const [models, setModels] = useState<{ key: string; list: Model[] }>({ key: '', list: [] });
  /** The agent picker a native button opened: the open composer or call's, the dashboard's default for all projects, or one project's. */
  const [agentPicker, setAgentPicker] = useState<{ for: 'thread' } | { for: 'dashboard' } | { for: 'project'; project: string; assistant: string } | null>(null);
  const { pendingMessages, task: fetchedTask } = deriveThreadTask(rawData.threads, outgoing, selected);
  const returning = returningThread.current?.id === selected ? returningThread.current : undefined;
  // The engine keeps every open thread's transcript (covered threads included) plus the 8 most recently closed, and the disk copy fills in below that,
  // so a thread with messages is never blanked. `returning` restores the covered thread's scroll offset and older-message window, and still stands in for
  // the transcript when the host is an older Mac whose full replies carry only one thread's messages (the engine cannot retain what such a Mac never sent).
  const task = fetchedTask?.messagesLoaded === false && returning?.thread
    ? { ...fetchedTask, messages: returning.thread.messages, historyBefore: returning.thread.historyBefore, messagesLoaded: true }
    : fetchedTask;
  const taskFromCache = !!(task as { fromCache?: boolean } | undefined)?.fromCache;
  /** On screen but not confirmed by the Mac: read from disk, or kept through an unloaded answer. The one "Updating…" indicator and the no-auto-paging rule hang on this. */
  const taskNotLive = threadNotLive(task);
  /** Open / closed only when the Mac (or the disk copy's saved answer) said so. Unknown never reads as closed. */
  const replyState = threadReplyState(task);
  useLayoutEffect(() => {
    if (returning?.scroll === null && fetchedTask?.messagesLoaded !== false) returningThread.current = undefined;
  }, [fetchedTask, returning]);
  // Thread-open timing (diagnostics only).
  const timedThread = screen === 'conversation' ? selected : undefined;
  /** Where the transcript came from when it first appeared: already held by the engine (memory), the disk copy, or the network. */
  const openedHeld = useRef(false);
  const taskRef = useRef(task); taskRef.current = task;
  useEffect(() => { if (timedThread) { navStart('mobile.thread', timedThread); const row = taskRef.current; openedHeld.current = !!row && row.messagesLoaded === true && !(row as { fromCache?: boolean }).fromCache; } }, [timedThread]);
  // A conversation with no transcript to draw (no row, or a row without messages) must say so loudly: after 1.5 s log the whole state once per episode.
  const blankKey = screen === 'conversation' && selected && (!task || task.messagesLoaded === false) ? selected : '';
  useEffect(() => {
    if (!blankKey) return;
    const timer = setTimeout(() => {
      const row = taskRef.current;
      // Live engine state, read now: the `syncState` of the render that armed this timer is 1.5 s old and predates the fetch opening the thread starts.
      const engine = sync.getState();
      jsTrace(`transcript.blank thread=${blankKey} row=${row ? `loaded=${String(row.messagesLoaded)} messages=${row.messages?.length ?? 0}` : 'none'} returning=${returningThread.current?.id === blankKey} covered=${coveredThreads.length} syncInFlight=${engine.inFlight} syncError=${engine.lastError ?? '-'} rev=${engine.cursor.revision} open=${sync.openThreads().includes(blankKey)}`);
      navDiagnostics.nav('transcriptBlank', { thread: blankKey, row: !!row, covered: coveredThreads.length, error: engine.lastError ?? null });
    }, 1_500);
    return () => clearTimeout(timer);
  }, [blankKey]); // eslint-disable-line react-hooks/exhaustive-deps
  const timedMessages = task?.messages?.length ?? 0, timedLoaded = task ? task.messagesLoaded !== false : false;
  useEffect(() => {
    if (!timedThread) return;
    if (!timedLoaded) navState('mobile.thread', timedThread, 'loading', { known: !!task });
    else if (timedMessages === 0) navState('mobile.thread', timedThread, 'empty');
    else navState('mobile.thread', timedThread, 'content', { messages: timedMessages, source: taskFromCache ? 'disk' : openedHeld.current ? 'memory' : 'network' });
  }, [timedThread, timedLoaded, timedMessages, taskFromCache]); // eslint-disable-line react-hooks/exhaustive-deps
  const callInView = callTarget ? (callTarget.thread ? screen === 'conversation' && selected === callTarget.thread
    : screen === 'new' && newProject === callTarget.project) : screen === 'conversation' || screen === 'new';
  const backgroundCallId = threadCallActive && callTarget?.thread !== snapshotThread ? callTarget?.thread : undefined;
  // The call's thread rides the engine's open set (see `openIds`), so the shared poll already refreshes it: no second poll, no second fetch path.
  const backgroundCallThread = backgroundCallId ? rawData.threads.find(thread => thread.id === backgroundCallId) : undefined;
  const threadCallSyncError = backgroundCallId && syncState.lastError ? `Call replies: ${syncState.lastError}` : '';
  const callThread = callTarget
    ? callTarget.thread ? (callInView ? task : undefined) ?? (backgroundCallThread?.id === callTarget.thread ? backgroundCallThread : undefined)
      ?? rawData.threads.find(thread => thread.id === callTarget.thread) : undefined
    : screen === 'conversation' ? task : undefined;
  const key = screen === 'new' ? 'new' : selected;
  // The quote waiting for this thread. The web layer owns it even under the native composer, which only hands over text.
  const quoteDrafts = useQuoteDrafts();
  const quote = screen === 'conversation' ? quoteDrafts.quotes[key] : undefined;
  const quotesSupported = data.hostCapabilities?.quotes === true;
  /** The Mac can re-run a failed turn in the same thread (`options.retry_failed`). */
  const retrySupported = data.hostCapabilities?.retry_failed === true;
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
  // Split Screen's right pane is the Office view while the pane is on its home; the shell shows it (see `setPaneOffice` in the native shell).
  const paneOfficeHome = split.active && !paneItem && isChiefChat && !!client.commander;
  useEffect(() => { postSplit(paneOfficeHome ? 'office-on' : 'office-off'); }, [paneOfficeHome]);
  /** Full-screen Master Chief inside the native shell (no sheet, no back): the native Master Chief | Overview bar already names it, so the web header drops its title pill. Mirrors the native `homeCommander` state. */
  const nativeHomeChief = nativeShell && isCommander && !threadSheet && !projectSheet?.thread;
  const compactCommander = isChiefChat && !desktop;
  const [commanderTab, setCommanderTab] = useState<CommanderTab>('board'), [sheetOpen, setSheetOpen] = useState(false);
  const chiefScope = managerScope ?? COMMANDER_SCOPE;
  const sheetTab = tabsFor(chiefScope).some(t => t.id === commanderTab) ? commanderTab : tabsFor(chiefScope)[0].id;
  /** The workspace pane's own view (split view): the sections above plus the Virtual Office, opening on Threads. Kept apart from the sheet's tab. */
  const commanderOnDashboard = nativeShell && dashboardRetained && !!commanderProject;
  const commanderData = useCommanderData(client, (isCommander || commanderOnDashboard || dashboardCallActive) && connected, { lists: isCommander, activity: isCommander && ((sheetOpen && sheetTab === 'activity')), seed: boot?.commander });
  // The open manager chat (or its first run): polled like Master Chief's, scoped to the managed project. Activity only while that tab is showing.
  const managerData = useCommanderData(client, !!managerScope && connected && !!client.commander, { scope: chiefScope, lists: true, activity: isManagerChat && ((sheetOpen && sheetTab === 'activity')) });
  const chiefData = managerScope ? managerData : commanderData;
  const chiefRespond = useMemo(() => client.commander ? bindCommander(client.commander, managerScope?.projectId).respond : (() => Promise.reject(new Error('Your Mac does not support Master Chief.'))) as CommanderClient['respond'], [client.commander, managerScope?.projectId]);
  // The one conversation per chief that mobile shows is its main one; when the Mac names the chief's thread, only that thread counts (a proposal with no originating conversation is asked there).
  const isChiefMain = isChiefChat && (!chiefData.state?.thread_id || chiefData.state.thread_id === task?.id);
  // Answered proposals live on as one-line notes in the transcript, like on the Mac: from the host's stored proposals, plus what was just answered here (ahead of the next poll).
  // After a relaunch the disk copy may still say "pending" for a question answered since: ask only what the Mac has confirmed.
  const chiefQuestions = chiefData.loaded ? chiefData.proposals : NO_PROPOSALS;
  const [chiefDecided, setChiefDecided] = useState<Record<string, Proposal>>({});
  const chiefDecisionNotes = useMemo(() => decisionNotesOf([...chiefData.proposals.filter(p => p.status !== 'pending'), ...Object.values(chiefDecided)], isChiefChat ? task?.id ?? null : null), [chiefData.proposals, chiefDecided, isChiefChat, task?.id]);
  const onChiefDecided = (r: Proposal) => { setChiefDecided(d => ({ ...d, [r.id]: r })); void chiefData.refresh(); };
  const openChiefThread = (id: string) => { if (iosThreadSheets && threadSheet && screen === 'conversation') { openLinkedThread(id); return; } setSheetOpen(false); if (managerScope && projectSheet) { openProjectSheetThread(id); return; } setSelected(id); setScreen('conversation'); };
  // Diagnostics: every navigation/sheet state change is a `nav` breadcrumb in the Mac's native.log (ids only).
  useEffect(() => { setCallBlockedSink(client.log ? (event, detail) => client.log!(event, detail) : null); return () => setCallBlockedSink(null); }, [client]);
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
  const managerTab = useCommanderData(client, managerTabOpen && connected && !!client.commander, { scope: { kind: 'manager', projectId: sheetProject?.id ?? '', projectName: sheetProject?.name ?? '' } });
  const sheetBoard = useMemo(() => buildChiefBoard({
    projects: managerScope ? [{ id: managerScope.projectId, name: managerScope.projectName, color: managerScope.projectColor ?? '' }] : data.projects.filter(p => !p.kind),
    threads: data.threads, schedules: data.schedules ?? [], todos: chiefData.todos, now: Date.now(), tagProjects: !managerScope,
  }), [managerScope?.projectId, data.projects, data.threads, data.schedules, chiefData.todos]);
  const callCommanderId = dashboardCallActive ? commanderData.state?.thread_id ?? undefined : undefined;
  const callCommander = callCommanderId ? rawData.threads.find(t => t.id === callCommanderId) : undefined;
  // Master Chief call presence: the Mac stops that thread's pushes, iOS shows no banner for it. Thread calls only count on a commander thread.
  const threadCallCommanderId = threadCallActive && commanderProject && callTarget?.thread && rawData.threads.find(t => t.id === callTarget.thread)?.project === commanderProject.id ? callTarget.thread : undefined;
  useCallPresence(client, callCommanderId ?? threadCallCommanderId);
  const callSyncError = callCommanderId && syncState.lastError ? `Call replies: ${syncState.lastError}` : '';
  // ---- Sync engine and disk cache wiring ----
  // Which threads carry transcripts: the visible one first (an older Mac only understands one), then covered sheets, the embedded board chat and call targets.
  const openIds = useMemo(() => {
    // The conversation a native sheet is covering (Master Chief under a project thread) stays open while the sheet is up: left out of the set, the Mac answers it
    // unloaded and the transcript, the live updates and an active call under the sheet would all be gone by the time the sheet closes.
    const underSheet = threadSheet && sheetReturn.current?.screen === 'conversation' ? sheetReturn.current.selected : undefined;
    return openThreadIds({ screen, selected, embedded: embeddedThread, callThread: callTarget?.thread, covered: coveredThreads.filter(c => !c.board).map(c => c.id), underSheet, backgroundCall: backgroundCallId, callCommander: callCommanderId });
  }, [screen, selected, embeddedThread, callTarget?.thread, coveredThreads, backgroundCallId, callCommanderId, threadSheet]);
  const openKey = openIds.join('|');
  // Opening or closing a thread only changes this set: the engine keeps its cursor and state, never aborts a fetch in flight, and fetches the new transcript.
  useEffect(() => { void sync.setOpenThreads(openIds); }, [sync, openKey]); // eslint-disable-line react-hooks/exhaustive-deps
  const opened = useRef(new Set<string>());
  const knownOnDisk = useRef(new Set<string>());
  useEffect(() => { for (const id of openIds) opened.current.add(id); }, [openKey]); // eslint-disable-line react-hooks/exhaustive-deps
  // Boot: the disk entries (list, last thread, Master Chief, scroll, where we were) are read in parallel, housekeeping alongside.
  useEffect(() => {
    let live = true;
    const startedAt = Date.now();
    const settle = () => { if (live) setBootSettled(true); };
    // A hung read must not hold the launch forever: fall through to today's behaviour, loudly.
    const timer = setTimeout(() => {
      if (!live) return;
      jsTrace(`mobile.boot.read_timeout ms=${BOOT_READ_TIMEOUT_MS}`);
      client.log?.('mobile.boot.read_timeout', { ms: BOOT_READ_TIMEOUT_MS });
      settle();
    }, BOOT_READ_TIMEOUT_MS);
    void pruneCompanionCaches(viewCacheInvoke, viewCache.scope);
    void viewCache.readBoot().then(read => {
      clearTimeout(timer);
      if (!live) return;
      if (read.transcript) { setDiskTranscripts(old => ({ ...old, [read.transcript!.id]: read.transcript!.value })); setDiskRead(old => ({ ...old, [read.transcript!.id]: 'hit' })); }
      for (const [id, top] of read.scroll) if (!scrollMap.current.has(id)) scrollMap.current.set(id, top);
      for (const t of read.list?.threads ?? []) knownOnDisk.current.add(t.id);
      if (read.transcript) knownOnDisk.current.add(read.transcript.id);
      setBoot(read);
      setBootSettled(true);
    }, error => {
      clearTimeout(timer);
      const reason = (error instanceof Error ? error.message : typeof error === 'object' && error ? JSON.stringify(error) : String(error)).replace(/\s+/g, ' ').slice(0, 200);
      jsTrace(`mobile.boot.read_failed ms=${Date.now() - startedAt} reason=${reason}`);
      client.log?.('mobile.boot.read_failed', { ms: Date.now() - startedAt, reason });
      settle();
    });
    return () => { live = false; clearTimeout(timer); };
  }, [viewCache, viewCacheInvoke]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (shellProbed) return;
    let live = true;
    const done = () => { if (live) setShellProbed(true); };
    const timer = setTimeout(() => { if (live) { jsTrace('mobile.boot.shell_probe_timeout'); done(); } }, BOOT_READ_TIMEOUT_MS);
    void probeNativeShell().then(done, done);
    return () => { live = false; clearTimeout(timer); };
  }, [shellProbed]);
  // A thread opened without a network transcript: read its disk copy (shown as stale until the network answers, then replaced wholesale).
  const selectedRow = syncState.snapshot?.threads.find(t => t.id === selected);
  // Held live means loaded by the Mac and not marked stale: a stale row (kept through an unloaded answer) still falls back to the freshest disk copy below it.
  const selectedHeld = selectedRow?.messagesLoaded === true && (selectedRow as { stale?: boolean }).stale !== true;
  useEffect(() => {
    if (!selected || screen !== 'conversation' || selected.startsWith('outbox:') || selectedHeld || diskReading.current.has(selected)) return;
    // `diskReading` only guards a read in flight: every time the thread needs its fallback again the disk is read again, and the newer of the copies wins,
    // so a copy read earlier in the session never stands in for a transcript written since.
    diskReading.current.add(selected);
    const id = selected;
    setDiskRead(old => old[id] === 'hit' ? old : { ...old, [id]: 'reading' });
    void viewCache.readTranscript(id).then(value => {
      if (value) { knownOnDisk.current.add(id); setDiskTranscripts(old => { const best = newerTranscript(old[id], value); return best === old[id] ? old : { ...old, [id]: best! }; }); }
      setDiskRead(old => ({ ...old, [id]: value || old[id] === 'hit' ? 'hit' : 'miss' }));
    }).finally(() => { diskReading.current.delete(id); });
  }, [selected, screen, selectedHeld, viewCache]);
  // What the engine holds goes to disk: the list when it changes, each opened thread's transcript when it changes, gone threads are removed.
  useEffect(() => { if (loaded && syncState.snapshot) viewCache.writeList(syncState.snapshot, (event, detail) => client.log?.(event, detail)); }, [loaded, syncState.snapshot?.threads, syncState.snapshot?.projects, viewCache]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    const snapshot = syncState.snapshot;
    if (!snapshot || !loaded) return;
    const byId = new Map(snapshot.threads.map(t => [t.id, t] as const));
    for (const id of opened.current) { const row = byId.get(id); if (row) { knownOnDisk.current.add(id); viewCache.writeTranscript(row); } }
    for (const id of removedTranscripts(snapshot, [...opened.current, ...knownOnDisk.current])) { opened.current.delete(id); knownOnDisk.current.delete(id); viewCache.removeTranscript(id); }
  }, [syncState.snapshot, loaded, viewCache]);
  // A send, a confirmed delivery or a failed one writes the open thread's transcript through at once (no 2 s debounce): the app can go to the background right after,
  // and the next resume or cold start must show what the Mac held then. The unsent message itself stays in the outbox (localStorage) and is matched to the host's echo by
  // text and ordinal (`outgoingPreview`), so a disk copy with or without the echo never shows it twice or drops it.
  const pendingSignature = pendingMessages.map(m => `${m.id}:${m.acknowledged ? 1 : 0}:${m.blocked ? 1 : 0}`).join('|');
  const lastPendingWrite = useRef({ thread: '', signature: '' });
  const snapshotRef = useRef(syncState.snapshot); snapshotRef.current = syncState.snapshot;
  useEffect(() => {
    const last = lastPendingWrite.current;
    lastPendingWrite.current = { thread: selected, signature: pendingSignature };
    if (last.thread !== selected || last.signature === pendingSignature) return;
    const row = snapshotRef.current?.threads.find(t => t.id === selected);
    if (row && row.messagesLoaded === true && !(row as { stale?: boolean }).stale) viewCache.writeTranscript(row, { now: true });
  }, [pendingSignature, selected, viewCache]);
  useEffect(() => {
    const chief = commanderData;
    if (!chief.loaded || !chief.state) return;
    viewCache.writeCommander({ state: chief.state, proposals: chief.proposals, todos: chief.todos, notes: chief.notes });
  }, [commanderData.loaded, commanderData.state, commanderData.proposals, commanderData.todos, commanderData.notes, viewCache]); // eslint-disable-line react-hooks/exhaustive-deps
  // Where we were, so a relaunch within 30 minutes comes back to it.
  const navRef = useRef({ thread: null as string | null, chief: false });
  navRef.current = { thread: screen === 'conversation' && selected && !selected.startsWith('outbox:') && !rawData.threads.some(t => t.id === selected && t.private) ? selected : null, chief: isCommander };
  useEffect(() => { viewCache.writeNav({ ...navRef.current, at: Date.now(), hidden: false }); }, [screen, selected, isCommander, viewCache]);
  // iOS gives little background time: flush on hide, and start no network work there.
  useEffect(() => {
    const flush = () => { viewCache.writeNav({ ...navRef.current, at: Date.now(), hidden: true }); void viewCache.flush(); };
    const onVisibility = () => { if (document.visibilityState === 'hidden') flush(); };
    window.addEventListener('pagehide', flush);
    document.addEventListener('visibilitychange', onVisibility);
    return () => { window.removeEventListener('pagehide', flush); document.removeEventListener('visibilitychange', onVisibility); void viewCache.flush(); };
  }, [viewCache]);
  /** Scroll offsets by thread id (bounded, least recently touched out first), persisted under the cache's ui key. */
  const scrollMap = useRef(new Map<string, number>());
  const rememberScroll = (id: string, top: number | null) => {
    const map = scrollMap.current;
    map.delete(id);
    if (top !== null) { map.set(id, top); while (map.size > SCROLL_MAP_MAX) map.delete(map.keys().next().value as string); }
    viewCache.writeScroll([...map] as ScrollMap);
  };
  const commanderThreadId = async () => (await commanderStateShared(client.commander))?.thread_id;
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
  /** The Master Chief conversation the snapshot already implies: the Mac's reported thread when the snapshot has it, else the newest thread of the commander project. */
  function commanderConversationGuess(): string | null {
    const known = commanderData.state?.thread_id;
    if (known && rawData.threads.some(t => t.id === known)) return known;
    if (!commanderProject) return null;
    return rawData.threads.filter(t => t.project === commanderProject.id && t.origin?.kind !== 'commander').sort((x, y) => y.updated - x.updated)[0]?.id ?? null;
  }
  /** Fields for a `call.blocked` diagnostic: where the user was and what the target thread row looked like. Ids and flags only. */
  function callBlockedContext(row?: CompanionThread | null): Record<string, unknown> {
    return { screen, detail: screen === 'conversation' || screen === 'new', target: row?.id ?? null, rowCanReply: row?.canReply ?? null, rowMessagesLoaded: row?.messagesLoaded ?? null, rowHasPending: !!row?.pending,
      commanderStateThread: commanderData.state?.thread_id ?? null, commanderGuessThread: commanderConversationGuess(), dashboardCallActive, threadCallActive };
  }
  /** `fromDashboard` (phone/tablet dashboard entry points only) presents Master Chief as a sheet over the retained dashboard; every other entry replaces the main view.
   *  `fresh` is only for explicit "start a new Master Chief conversation" callers (`commander:new`); the native Master Chief tab always reopens the existing global conversation (`commander:open`). */
  async function openCommander(fromDashboard = false, fresh = false) {
    if (!commanderProject) {
      console.warn(JSON.stringify({ event: 'mobile.open_commander_unavailable', reason: 'no commander project in the snapshot', fromDashboard, screen, projects: data.projects.length }));
      return;
    }
    setSheetOpen(false);
    const asSheet = fromDashboard === true && !desktop && screen === 'dashboard';
    const show = (id: string | null) => {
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
    };
    // Open instantly from what the snapshot already knows, then let the Mac's answer correct it (only if the user has not navigated away meanwhile).
    const guess = fresh ? null : commanderConversationGuess();
    if (guess) show(guess);
    const revision = navigationRevision.current;
    try {
      if (!fresh && !client.commander) throw new Error('your Mac does not support Master Chief (update Freddai on your Mac)');
      const id = fresh ? null : (await commanderStateShared(client.commander))?.thread_id ?? null;
      if (guess) {
        if (navigationRevision.current !== revision) return;
        if (id && id !== guess) { console.warn(JSON.stringify({ event: 'mobile.open_commander_switched', guess, thread: id })); show(id); }
        return;
      }
      show(id);
      if (!fresh && !id) console.info(JSON.stringify({ event: 'mobile.open_commander_empty', reason: 'Mac reports no Master Chief thread and the snapshot has none' }));
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      // Never fall through to the new-conversation composer on an error: that looks like Master Chief lost its history.
      console.error(JSON.stringify({ event: 'mobile.open_commander_failed', message, guess, fromDashboard, fresh, screen }));
      if (!guess) setError(`Couldn't open Master Chief: ${message}`);
    }
  }
  /**
   * The one place a model/agent pick is stored on this device, for every picker (native sheet or web dialog, call or composer); every send reads it back.
   * A Mac too old to let a pick win over its fixed Chief level refuses here, before anything looks picked.
   */
  function pickSelection(key: string, value: AgentSelection, permission: PermissionMode, chief = false) {
    const level = data.taskRouting?.chief?.level;
    if (chief && level && level !== 'auto' && value.model !== `freddai-level:${level}` && !data.hostCapabilities?.call_model_override) {
      console.warn(JSON.stringify({ event: 'mobile.call_model_host_outdated', chiefLevel: level, requested: value.model }));
      setError('Your Mac is using the configured Chief model. Reopen the updated Freddai on your Mac to enable this switch.');
      return;
    }
    console.debug(JSON.stringify({ event: 'mobile.agent_picked', key, agent: value.agent, model: value.model, effort: value.effort, speed: value.speed }));
    setControls(old => ({ ...old, [key]: { permission, selection: value } }));
  }
  const controlsRef = useRef(controls);
  controlsRef.current = controls;
  async function sendToCommander(text: string, call = false, sendOptions?: CallSendOptions) {
    if (!commanderProject) throw new Error('Master Chief is not available on your Mac yet.');
    const id = await commanderThreadId(), requestId = crypto.randomUUID();
    if (call) logCall('transport_start', { at: Date.now(), route: id ? 'reply' : 'start', via: 'commander' });
    if (id) {
      // The composer's current pick travels with every call turn (read at send time), so switching model mid-call takes effect.
      const picked = controlsRef.current[id]?.selection;
      const options = picked ? { ...(pickOverridesChiefLevel(true, picked) && { call_model_override: true }), agent: picked.agent, model: picked.model.trim() || null, effort: picked.effort === 'default' ? null : picked.effort, speed: picked.speed === 'fast' ? 'fast' : null, update_agent_controls: true } : undefined;
      console.debug(JSON.stringify({ event: 'mobile.commander_send', thread: id, picked: !!picked, ...options }));
      await client.reply({ thread: id, prompt: text, requestId, options: call ? { ...options, steer: true, ...focusSendOptions(call, sendOptions) } : options });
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
    ? isCommander && !!task && replyState !== 'closed' && task.messagesLoaded !== false
    : screen === 'new' && !!commanderProject && newProject === commanderProject.id && newReady);
  useEffect(() => {
    if (!pendingChiefCall.current) return;
    if (Date.now() - pendingChiefCall.current > 20_000) { pendingChiefCall.current = 0; reportCallBlocked('Master Chief did not open in time to start the call', 'MobileApp.pendingChiefCall.timeout', { ...callBlockedContext(task), chiefCallReady }); return; }
    // The loaded Master Chief row says it cannot be replied to: refuse now, loudly, with the real reason (never wait out the timeout, never switch to another thread).
    if (connected && screen === 'conversation' && isCommander && task && replyState === 'closed') {
      pendingChiefCall.current = 0;
      reportCallBlocked('this thread cannot be replied to', 'MobileApp.pendingChiefCall.cannotReply', callBlockedContext(task));
      return;
    }
    if (!chiefCallReady) return;
    pendingChiefCall.current = 0;
    logCall('tap', { target: 'freddai:start-call', via: 'openCommander', screen });
    setTimeout(() => window.dispatchEvent(new Event('freddai:start-call')), 0);
  });
  const conversationProject = rawData.projects.find(p => p.id === task?.project);
  const conversationAgent = controls[selected]?.selection.agent || task?.agent || '';
  const conversationAssistant = conversationProject?.assistants?.find(a => a.id === conversationAgent);
  // The thread's own connection was removed from the Mac. Until a replacement is picked the composer asks for one; once picked, the reply carries it and the host hands the thread over.
  const conversationAgentRemoved = threadAgentMissing(task, conversationProject?.assistants);
  const agentMissing = conversationAgentRemoved && !conversationAssistant;
  const canReply = replyState === 'unknown' && !!task ? true : threadCanReply(task, conversationAgentRemoved && !!conversationAssistant);
  useEffect(() => { if (agentMissing && task) console.warn(JSON.stringify({ event: 'mobile.thread_agent_missing', thread: task.id, agent: task.agent })); }, [agentMissing, task?.id, task?.agent]);
  // Where the composer's agent comes from when it is not the thread's own on a failed thread (a saved composer choice, or the thread).
  const composerChoiceAgent = controls[selected]?.selection.agent;
  useEffect(() => {
    if (task?.status === 'failed' && task.agent && conversationAgent !== task.agent) console.warn(JSON.stringify({ event: 'mobile.failed_thread_agent_differs', thread: task.id, stored: task.agent, displayed: conversationAgent, source: composerChoiceAgent ? 'composer_choice' : 'thread' }));
  }, [task?.id, task?.status, task?.agent, conversationAgent, composerChoiceAgent]);
  // What the failed turn actually ran on: the thread's own stored connection and level, never the composer's current pick.
  const failedOn = task?.status === 'failed' ? (() => { const stored = conversationProject?.assistants?.find(a => a.id === task.agent); return `${stored ? assistantLabel(stored) : 'Removed connection'} · ${modelPillLabel(task.provider, threadSelection(task), [], task.requestModel)}`; })() : undefined;
  // Every account the Mac knows, for naming the model of a thread a card links to (the snapshot list, else each project's assistants).
  const labelAccounts = useMemo(() => rawData.accounts ?? rawData.projects.flatMap(p => p.assistants ?? []).filter((a, i, all) => all.findIndex(b => b.id === a.id) === i), [rawData.accounts, rawData.projects]);
  const linkedThreadModel = useCallback((t: CompanionThread) => threadModelLabel({ accountId: t.agent, provider: t.provider, options: t.options }, labelAccounts), [labelAccounts]);
  const linkedThreadModelParts = useCallback((t: CompanionThread) => threadModelParts({ accountId: t.agent, provider: t.provider, options: t.options }, labelAccounts), [labelAccounts]);
  const provider = screen === 'new' ? selectedAssistant?.provider || newProjectData?.provider : conversationAssistant?.provider || task?.provider;
  const controlKey = screen === 'new' ? `new:${newProject}:${assistant}:${provider || ''}` : selected;
  // Master Chief and manager chats run on the level fixed in Settings until a model is picked here; the pick then wins (`ownerPick`).
  const selectionForChief = isChiefProject(screen === 'new' ? newProjectData : conversationProject);
  const selection = controls[controlKey]?.selection || chiefDefaultSelection(selectionForChief, data.taskRouting?.chief?.level, screen === 'new' ? defaultSelection : threadSelection(task));
  const ownerPick = pickOverridesChiefLevel(selectionForChief, controls[controlKey]?.selection);
  // A new thread's mode is this device's choice. An existing thread's mode is the Mac's: a pick here is stored there at once.
  const threadPick = screen === 'new' ? undefined : permissionPicks[selected];
  const permission = screen === 'new' ? controls[controlKey]?.permission || 'bypass' : shownPermission(threadPick, task?.options);
  const permissionHeld = screen !== 'new' && fullAccessOnHold(threadPick, task?.options);
  /** What a send carries: the new thread's mode, or on a reply only a pick the Mac has not received. Never the mode merely displayed. */
  const sendPermission = screen === 'new' ? permission : replyPermission(threadPick);
  const permissionSent = (id: string) => setPermissionPicks(old => deliverPick(old, id, Date.now()));
  useEffect(() => { setPermissionPicks(old => settlePicks(old, id => rawData.threads.find(t => t.id === id)?.options, Date.now())); }, [rawData.threads]);
  /** Stores the owner's pick on the Mac now, running thread or not, so it survives a relaunch and every device shows it. If the Mac refuses, the pick stays here and rides on the next reply (how a restricted thread is released). */
  function pickThreadPermission(id: string, mode: PermissionMode, host: HostPermission, onError: (message: string) => void) {
    setPermissionPicks(old => addPick(old, id, mode, host));
    client.setPermissionMode({ thread: id, mode }).then(() => {
      setPermissionPicks(old => deliverPick(old, id, Date.now(), mode));
      setRetry(v => v + 1);
      setTimeout(() => setPermissionPicks(old => settlePicks(old, () => undefined, Date.now())), PICK_GRACE_MS + 50);
    }).catch(e => {
      console.error(JSON.stringify({ event: 'mobile.permission_mode_live_failed', thread: id, mode, error: String(e) }));
      onError(`Could not switch access mode: ${e instanceof Error ? e.message : String(e)}`);
    });
  }
  const files = attachments[key] || [];
  /** The composer's agent picker rows (with each account's usage ring) for a project. */
  const pickerOptions = (project?: Pick<CompanionProject, 'assistants'>) => project?.assistants?.map(a => ({ id: a.id, label: assistantLabel(a), provider: a.provider, color: a.color, usage: assistantUsageViews(data.productUsage).get(a.id) })) || [];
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
  /** Copies files to the Mac and files them under `target` (the current screen's draft by default; the board chat and embedded thread pass their own key). */
  async function attachFiles(list: FileList | File[] | null, target = key, onError: (message: string) => void = setError) {
    if (!list?.length || !client.attach || staging) return;
    const picked = Array.from(list), current = attachments[target] || [];
    if (current.length + picked.length > 20 || current.reduce((sum, file) => sum + file.bytes, 0) + picked.reduce((sum, file) => sum + file.size, 0) > 100 * 1024 * 1024 || picked.some(file => file.size > 25 * 1024 * 1024)) {
      onError('Attach at most 20 files, 25 MB per file and 100 MB per message.'); return;
    }
    setStaging(true); onError('');
    try {
      for (const file of picked) {
        const attachment = await client.attach(file);
        setAttachments(old => ({ ...old, [target]: [...(old[target] || []), attachment] }));
      }
    } catch (e) { onError(e instanceof Error ? e.message : String(e)); }
    finally { setStaging(false); }
  }
  /** Rejects (never a silent no-op) so the queue row shows the failure inline; the row owns the pending state, so no global `working` dim. */
  async function queueAction(action: 'pause' | 'resume' | 'delete' | 'clear' | 'steer' | 'interrupt' | 'edit', message?: string, prompt?: string) {
    if (!client.queue || !connected) throw new Error(!client.queue ? 'This host does not support queue actions. Update Freddai on the Mac.' : 'Not connected to your Mac.');
    const thread = selected;
    console.info(JSON.stringify({ event: 'companion.queue_action', phase: 'start', action, thread, message }));
    try { await client.queue({ thread, action, message, prompt }); setRetry(v => v + 1); console.info(JSON.stringify({ event: 'companion.queue_action', phase: 'ok', action, thread, message })); return true; }
    catch (e) { console.error(JSON.stringify({ event: 'companion.queue_action', phase: 'failed', action, thread, message, error: String(e) })); throw e; }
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
    // A restored transcript may still be the cached window from before the child opened.
    // Wait for the current snapshot before marking any newer reply read.
    const markRead = () => {
      if (screen === 'conversation' && fetchedTask?.messagesLoaded !== false && !taskFromCache && (task?.status === 'done' || task?.status === 'failed') && document.visibilityState === 'visible') {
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
  }, [screen, task?.id, task?.status, task?.updated, fetchedTask?.messagesLoaded, actualRead[task?.id ?? ''], client]);
  useEffect(() => { writeDrafts(drafts, [...rawData.threads.filter(t => t.private).map(t => t.id), ...(newPrivate ? ['new'] : [])]); jsTrace(`drafts.written keys=${Object.keys(drafts).join(',')}`); }, [drafts, newPrivate]);
  // The native tabs reuse a single web view. Snapshot the actual position before
  // Overview resizes it, including zero and the loaded history above the latest page.
  const homeReading = useRef<{ id: string; top: number; history?: ThreadHistoryWindow } | null>(null);
  const resumeHome = nativeHomeChief && homeReading.current?.id === selected ? homeReading.current : null;
  const history = useThreadHistory(screen === 'conversation' ? task : undefined, client, viewport, returning?.history ?? resumeHome?.history, { fill: !taskNotLive });
  const pager = useHistoryPager(viewport, screen === 'conversation' ? task?.id : undefined, history), loadingOlder = history.loading || pager.paging;
  const showOverview = useRef<() => void>(() => {});
  showOverview.current = () => {
    const el = viewport.current;
    if (iosThreadSheets && nativeHomeChief && el) {
      homeReading.current = { id: selected, top: Math.max(0, el.scrollTop), history: history.window };
      jsTrace(`home.leave top=${el.scrollTop} cached=${scrollMap.current.get(selected)} height=${el.scrollHeight} viewport=${el.clientHeight}`);
    }
    setScreen('dashboard');
  };
  // navflash: one structured line per committed render of the conversation (what the list shows right after React commits, before paint).
  useLayoutEffect(() => {
    if (screen !== 'conversation' || !navflashOn()) return; // the payload below is only built when logging is on
    navflash('commit', { screen, selected, sheet: threadSheet, covered: coveredThreads.map(c => c.id), returning: returning?.id ?? null, task: task?.id ?? null, loaded: task ? task.messagesLoaded !== false : null, fromCache: taskFromCache,
      taskMessages: task?.messages.length ?? null, fetchedMessages: fetchedTask?.messages?.length ?? null, fetchedLoaded: fetchedTask ? fetchedTask.messagesLoaded !== false : null, histMessages: history.messages.length, histWindowId: history.window?.id ?? null, hasOlder: history.hasOlder, histLoading: history.loading, histError: history.error || null,
      taskCanReply: task?.canReply ?? null, canReply, status: task?.status ?? null, agentMissing, busyThread, pendingMsgs: pendingMessages.length, chiefCallReady, replyState, notLive: taskNotLive, cannotReplyLine: !!task && replyState === 'closed' && task.status !== 'failed' && !canReply && !agentMissing && !task.pending && !busyThread && !pendingMessages.length, updatingLine: taskFromCache, connected, ...navflashDom(viewport.current) });
  });
  const historyScrollTop = useRef(0);
  const historyScrollHeight = useRef(0);
  const readingWidth = useRef(0);
  // WebKit may clamp scrollTop while rotating, before ResizeObserver fires. Keep the
  // pre-rotation offset through intermediate layouts, but yield immediately to a gesture.
  function preserveReadingPosition(el: HTMLElement) {
    if (el.clientWidth !== readingWidth.current) {
      readingWidth.current = el.clientWidth;
      if (!nearBottom.current && !pendingScroll.current && selected) {
        restoreHold.current = { id: selected, top: historyScrollTop.current, until: Date.now() + 700 };
      }
    }
    const hold = restoreHold.current;
    if (!hold || hold.id !== selected || Date.now() >= hold.until || nearBottom.current) return false;
    if (el.scrollTop === hold.top) return false;
    if (el.scrollHeight - el.clientHeight >= hold.top) el.scrollTop = hold.top;
    return true;
  }
  const pendingScroll = useRef<{ id: string; top: number } | null>(null);
  /** A covered chat coming back keeps its offset for a moment: the web view's safe-area inset settles ~100 ms after the sheet is gone, which grows the content above the reader and WebKit's scroll anchoring would carry the offset along (card 30 pt off). */
  const restoreHold = useRef<{ id: string; top: number; until: number } | null>(null);
  useLayoutEffect(() => {
    const el = viewport.current, saved = projectListScroll.current;
    if (screen !== 'project' || saved === null || !el) return;
    projectListScroll.current = null;
    el.scrollTop = saved; historyScrollTop.current = saved;
  }, [screen]);
  useLayoutEffect(() => {
    const el = viewport.current, saved = boardReturnScroll.current;
    if (screen === 'boards' || saved === null) return;
    boardReturnScroll.current = null;
    if (el && screen !== 'conversation') { el.scrollTop = saved; historyScrollTop.current = saved; }
  }, [screen]);
  // The docked chip shrinks the transcript: keep the latest message in view when it appears.
  useEffect(() => { const el = viewport.current; if (quote && el && nearBottom.current) el.scrollTop = el.scrollHeight; }, [quote?.id]);
  useLayoutEffect(() => {
    const el = viewport.current;
    if (screen !== 'conversation' || !el) return;
    // A covered thread coming back restores its own offset; any other thread restores the remembered one (in memory, persisted under the cache's ui key).
    const remembered = returning ? undefined : scrollMap.current.get(selected);
    const saved = returning?.scroll ?? resumeHome?.top ?? remembered;
    if (resumeHome) {
      homeReading.current = null;
      jsTrace(`home.resume top=${saved} cached=${remembered} height=${el.scrollHeight} viewport=${el.clientHeight}`);
    }
    el.scrollTop = saved ?? el.scrollHeight;
    if (returning) returning.scroll = null;
    restoreHold.current = (returning || resumeHome) && saved != null ? { id: selected, top: saved, until: Date.now() + 2500 } : null;
    // The transcript may not be on screen yet (still loading): finish the restore once it is tall enough.
    pendingScroll.current = !returning && saved != null && el.scrollHeight - el.clientHeight < saved ? { id: selected, top: saved } : null;
    readingWidth.current = el.clientWidth;
    historyScrollTop.current = el.scrollTop;
    historyScrollHeight.current = el.scrollHeight;
    const gap = el.scrollHeight - el.scrollTop - el.clientHeight;
    nearBottom.current = !pendingScroll.current && (saved == null || gap <= 1);
    setShowLatest(gap > 200);
  }, [selected, screen]);
  useEffect(() => {
    const el = viewport.current;
    if (screen !== 'conversation' || !el) return;
    const release = () => { restoreHold.current = null; };
    el.addEventListener('pointerdown', release);
    el.addEventListener('touchstart', release, { passive: true });
    el.addEventListener('wheel', release, { passive: true });
    const stopObserving = observeTranscriptSize(el, () => {
      if (!pendingScroll.current && preserveReadingPosition(el)) return;
      const pending = pendingScroll.current;
      if (pending && pending.id === selected && el.scrollHeight - el.clientHeight >= pending.top) { el.scrollTop = pending.top; pendingScroll.current = null; nearBottom.current = false; return; }
      if (nearBottom.current) el.scrollTop = el.scrollHeight;
    });
    return () => { stopObserving(); el.removeEventListener('pointerdown', release); el.removeEventListener('touchstart', release); el.removeEventListener('wheel', release); };
  }, [screen, selected]);
  // The poll loop. Its cadence, visibility/online triggers and backoff are unchanged; what changed is that it asks the engine (`sync.request`) and that it
  // does NOT depend on what is open: opening or closing a thread only changes the engine's open set, never this timer or the fetch in flight.
  // CompanionCall portals its Start button into `#companion-call-action`, a span this component renders in the same commit: the first render after the span appears cannot find it yet.
  // A poll used to re-render the whole app every second and so found it; with idle polls no longer committing, re-render once when the slot appears or goes away.
  const callSlotPresent = useRef(false);
  const [, setCallSlotTick] = useState(0);
  useEffect(() => {
    const present = !!document.getElementById('companion-call-action');
    if (present !== callSlotPresent.current) { callSlotPresent.current = present; setCallSlotTick(t => t + 1); }
  });
  const pollNow = useRef<() => void>(() => {});
  const flags = useRef({ loaded, hasCache });
  flags.current = { loaded, hasCache };
  useEffect(() => {
    let cancelled = false, running = false, again = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    async function refresh() {
      if (running) { again = true; return; }
      running = true; clearTimeout(timer);
      // A manual check was already marked in flight by the tap; other reasons are recorded here.
      const reason = attemptReason.current; attemptReason.current = 'poll';
      if (reason !== 'manual') attempt(reason);
      const result = await sync.request(reason);
      running = false;
      if (cancelled) return;
      if (result.ok && result.snapshot) {
        const next = result.snapshot;
        setPathRefreshing(false); succeeded();
        snapshotAt.current = Date.now();
        for (const [id, c] of classifiedBubbles.current) {
          const t = next.threads.find(x => x.id === c.thread);
          const queueIndex = t?.queue?.findIndex(item => item.id === `phone:${id}`) ?? -1;
          if (t && queueIndex >= 0 && !misclassWarned.current.has(id)) {
            misclassWarned.current.add(id);
            logMisclassified({ env: 'mobile', thread: c.thread, id, disposition: 'bubble', status: t.status, queued: t.queued, queuePaused: !!t.queuePaused, queueIndex, queueLength: t.queue?.length ?? 0, unreflectedLocal: countUnreflected(live.current.outgoing.filter(m => m.id !== id), c.thread, t.messages, t.deliveredRequests), snapshotAgeMs: 0 });
          } else if (Date.now() - c.at > 120_000 && !live.current.outgoing.some(m => m.id === id)) classifiedBubbles.current.delete(id);
        }
        setOutgoing(old => {
          const kept = old.filter(message => {
            if (!message.acknowledged) return true;
            const thread = next.threads.find(t => t.id === message.thread);
            // Once a real queue owns the message, clearing/deleting it must not revive a chat bubble.
            if ((!message.startsTurn || thread?.queuePaused || thread?.queueError) && thread?.queue?.some(item => item.id === `phone:${message.id}`)) return false;
            return thread?.deliveredRequests ? !thread.deliveredRequests.includes(`phone:${message.id}`) : (thread?.messages.filter(m => m.role === 'user' && m.text === message.prompt).length || 0) < message.ordinal;
          });
          return kept.length === old.length ? old : kept;
        });
      } else {
        const message = result.error ?? 'Your Mac did not answer';
        if (!flags.current.loaded && flags.current.hasCache) { console.warn('[companion-cache]', JSON.stringify({ event: 'companion.cache_stale', error: message.slice(0, 200) })); client.log?.('companion.cache_stale', { error: message.slice(0, 200) }); }
        failed(message);
      }
      timer = setTimeout(refresh, again ? 0 : nextDelay(document.visibilityState === 'visible'));
      again = false;
    }
    pollNow.current = () => { void refresh(); };
    const foreground = () => { if (document.visibilityState === 'visible') { if (attemptReason.current !== 'manual') attemptReason.current = 'foreground'; void refresh(); } };
    document.addEventListener('visibilitychange', foreground);
    const network = (navigator as Navigator & { connection?: EventTarget }).connection;
    const pathChanged = () => { setPathRefreshing(true); foreground(); };
    window.addEventListener('online', pathChanged);
    network?.addEventListener('change', pathChanged);
    tracePoll('snapshot', true);
    void refresh();
    return () => { tracePoll('snapshot', false, 'cleanup'); cancelled = true; clearTimeout(timer); pollNow.current = () => {}; document.removeEventListener('visibilitychange', foreground); window.removeEventListener('online', pathChanged); network?.removeEventListener('change', pathChanged); };
  }, [client, sync, attempt, succeeded, failed, nextDelay]);
  /** A write just changed something on the Mac: fetch through the engine (joins the one in flight or queues one trailing fetch) and reject, loudly, when it failed. */
  async function refreshNow() {
    const result = await sync.request('oneoff');
    if (!result.ok) throw new Error(result.error ?? 'Your Mac did not answer');
  }
  // Anything that changed something on the Mac bumps `retry`: check right away (same single-flight engine, no restart of the loop).
  useEffect(() => { if (retry > 0) pollNow.current(); }, [retry]);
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
    const startsPrivate = isNew && newPrivate && !managerNew;
    if (startsPrivate && !supportsPrivateThread(provider)) { const text = PRIVATE_THREAD_UNSUPPORTED; reject(text); setError(text); return; }
    const firstManagerMessage = isNew && !!managerNew;
    if (firstManagerMessage ? !connected || !client.commander?.ensureManager : isNew ? !newReady : !canReply || task?.messagesLoaded === false || taskFromCache) { reject(firstManagerMessage ? 'Your Mac cannot start a project manager right now. Message not sent.' : isNew ? 'Choose a project and coding agent that are ready on your Mac. Message not sent.' : agentMissing ? 'This thread’s connection was removed. Choose a connection in the composer, then send again. Message not sent.' : 'This thread cannot take a reply right now. Message not sent.'); return; }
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
    const baseOptions = { ...composerOptions(selection, sendPermission, provider, ownerPick), ...(startsPrivate && { private: true }) };
    if (screen !== 'new' && sendPermission) permissionSent(selected);
    const ordinal = isNew ? 1 : nextOrdinal(task, outgoing, selected, prompt);
    const targetThread = managerTarget ? managerTarget.thread : isNew ? '' : selected;
    const message: Outgoing = { id: requestId, thread: targetThread, project: managerTarget ? managerTarget.project : isNew ? newProject : task!.project, prompt, ordinal, startsTurn: steer || classifySend(targetThread, requestId, { isNew: isNew && !targetThread }), acknowledged: false, attachments: sentFiles, nativeFiles,
      ...(managerTarget ? { manager: true } : {}),
      ...(startsPrivate || (!isNew && task?.private) ? { private: true } : {}),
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
    else setDrafts(old => old[sentKey] ? { ...old, [sentKey]: '' } : old); // the native composer's persisted draft goes with the send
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
  function deliverNext(items: Outgoing[]) {
    const pending = items.filter(item => !item.acknowledged);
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
        const voice = message.prompt.includes('<voice-call>');
        const transportAt = Date.now();
        if (voice) logCall('transport_start', { at: transportAt, route: existing ? 'reply' : 'start', via: 'outbox', attempt });
        const thread = existing || await client.start({ project: message.project, assistant: message.assistant, prompt: message.prompt, requestId: message.id, options });
        if (existing) await client.reply({ thread, prompt: message.prompt, requestId: message.id, options });
        if (voice) logCall('transport_ack', { at: Date.now(), roundTripMs: Date.now() - transportAt, attempt });
        if (deliveryToken.current !== token) return;
        for (const destination of dictationDestinations.current.values()) {
          if (destination.id === message.id) destination.thread = thread;
        }
        setOutgoing(old => old.map(m => m.id === message.id ? { ...m, thread, acknowledged: true, uploadStatus: undefined, deliveryError: undefined }
          : m.replyTo === message.id ? { ...m, thread, replyTo: undefined } : m));
        if (message.id === newCallRequest.current) setCallTarget(target => target && !target.thread ? { ...target, thread } : target);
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
  }
  useEffect(() => { deliverNext(outgoing); }, [outgoing, connected, client, deliveryTick]);

  async function respond(allow: boolean, answers: Record<string, unknown>, scope?: "session") {
    if (!connected || working || !task?.pending) throw new Error('Decision could not be sent. Try again when connected.');
    setError(''); setWorking(true);
    try {
      await respondToRequest(client, task, allow, answers, scope);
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

  // Model catalog for the native pills (Claude uses fixed aliases).
  const modelKey = `${screen === 'new' ? `new:${newProject}:${assistant}` : `${selected}:${conversationAgent}`}:${provider || ''}`;
  useEffect(() => {
    if (!(nativeNew || nativeConversation) || !hasModelCatalog(provider) || !client.models || !connected) return;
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
  /** The one agent/model picker of the open composer or call, with its stored choice. The web composer, the call and every native button render exactly this. */
  const threadPicker: ComponentProps<typeof ComposerAgentPicker> = {
    options: pickerOptions(screen === 'new' ? newProjectData : conversationProject), agent: screen === 'new' ? assistant : conversationAgent, missing: screen === 'conversation' && agentMissing,
    provider, dispatchedModel: screen === 'conversation' ? task?.requestModel : undefined, modelConfiguration: data.modelConfiguration, native: !!client.models, loadModels: client.models ? loadModels : undefined,
    onAgentChange: (id, model) => {
      let key = controlKey;
      if (screen === 'new') {
        rememberAssistant(newProject, id);
        delete requestIds.current.new;
        key = dashboardControlKey(newProjectData!, id);
      }
      pickSelection(key, { agent: id, model, effort: 'default' }, permission, selectionForChief);
    },
    value: selection, onChange: value => pickSelection(controlKey, value, permission, selectionForChief),
  };
  /** The same picker for the native dashboard: `automatic` is its default for all projects, otherwise one project's own choice. */
  function dashboardPicker(): ComponentProps<typeof ComposerAgentPicker> {
    const projectFor = (id: string) => data.projects.find(p => p.kind !== 'commander' && (!id || p.assistants?.some(a => a.id === id)));
    const providerFor = (id: string) => { const project = projectFor(id); return project && (dashboardAssistantFor(project, id)?.provider || project.provider); };
    const source = projectFor(dashboardAssistant);
    const assistants = [...new Map(data.projects.flatMap(p => p.assistants ?? []).map(a => [a.id, a])).values()];
    const pick = (agent: string, { model, effort, speed }: AgentSelection) => {
      setDashboardAssistant(agent);
      const provider = providerFor(agent);
      if (!provider) return;
      setControls(old => {
        const next = { ...old };
        for (const project of data.projects) {
          if ((dashboardAssistantFor(project, agent)?.provider || project.provider) !== provider) continue;
          const key = dashboardControlKey(project, agent);
          next[key] = { permission: old[key]?.permission ?? 'bypass', selection: { model, effort, speed } };
        }
        return next;
      });
    };
    return {
      options: [{ id: '', label: 'Automatic' }, ...pickerOptions({ assistants })], agent: dashboardAssistant, provider: providerFor(dashboardAssistant), modelConfiguration: data.modelConfiguration,
      native: !!client.models, loadModels: client.models && source ? () => client.models!({ project: source.id, assistant: dashboardAssistantFor(source, dashboardAssistant)?.id }) : undefined,
      value: (source && controls[dashboardControlKey(source, dashboardAssistant)]?.selection) ?? defaultSelection,
      onAgentChange: (id, model) => pick(id, { model, effort: 'default' }), onChange: value => pick(dashboardAssistant, value),
    };
  }
  function projectPicker(projectId: string, assistantId: string): ComponentProps<typeof ComposerAgentPicker> | null {
    const target = data.projects.find(p => p.id === projectId);
    if (!target) return null;
    const chosen = target.assistants?.find(a => a.id === assistantId), key = dashboardControlKey(target, assistantId);
    // The card already names its agent; only that agent's level or model is chosen here.
    return {
      options: pickerOptions({ assistants: target.assistants?.filter(a => a.id === assistantId) }), agent: assistantId, provider: chosen?.provider || target.provider, modelConfiguration: data.modelConfiguration,
      native: !!client.models, loadModels: client.models ? () => client.models!({ project: target.id, assistant: chosen?.id }) : undefined,
      value: controls[key]?.selection ?? defaultSelection, onAgentChange: () => {}, onChange: value => pickSelection(key, value, controls[key]?.permission ?? 'bypass'),
    };
  }
  const openPicker = agentPicker && (agentPicker.for === 'thread' ? threadPicker : agentPicker.for === 'dashboard' ? dashboardPicker() : projectPicker(agentPicker.project, agentPicker.assistant));
  const callLabel = callInView && (screen === 'conversation' || screen === 'new') && provider ? pickerLabel(provider, selection, modelList) : undefined;
  /** A new thread keeps the choice here; an existing thread stores it on the Mac at once (mirrors desktop). Failures show in the error banner. */
  function changePermission(mode: PermissionMode) {
    if (screen === 'new' || !task) { setControls(old => ({ ...old, [controlKey]: { selection, permission: mode } })); return; }
    pickThreadPermission(task.id, mode, task.options, setError);
  }
  async function pickPermission() {
    const mode = await choose('Permissions', permissionHeld ? PERMISSION_OPTIONS.map(o => o.id === 'bypass' ? { ...o, label: permissionLabel('bypass', true) } : o) : PERMISSION_OPTIONS, permission);
    if (mode === 'ask' || mode === 'bypass') changePermission(mode);
  }
  const rememberAssistant = (project: string, id: string) => { setNewAssistants(old => ({ ...old, [project]: id })); saveLastAssistant(project, id); };
  const launchingNew = outgoing.filter(m => !m.thread && deliveryNavigation.current[m.id] === navigationRevision.current);
  const privateUnsupported = newPrivate && !!provider && !supportsPrivateThread(provider);
  const privateMarker = newPrivate && !managerScope ? <div className="companion-private-note" role="note" aria-label="Private thread">
    <div><EyeOff size={14} aria-hidden="true" /> <Badge variant="secondary">Private</Badge> <span>{PRIVATE_THREAD_HINT}</span></div>
    {privateUnsupported && <p role="alert">{PRIVATE_THREAD_UNSUPPORTED}</p>}
    <Button type="button" variant="ghost" size="sm" onClick={() => setNewPrivate(false)}>Use a normal thread</Button>
  </div> : null;
  const home = <div className="companion-home">
    {privateMarker}
    {!ready ? <ConnectionLoading down={connection.state === 'down'} /> : <MascotHero line="What should we work on today?" size={112}/> }
    {ready && <div className="companion-pills" role="group" aria-label="New thread options">
      <Pill icon={<FolderGit2 size={14}/>} label="Project" value={projectName(newProjectData?.name) || (loaded ? 'Choose a project' : connection.state === 'down' ? 'Waiting for your Mac' : 'Loading…')} disabled={pickerBusy || !data.projects.length} onClick={() => void pickProject()}/>
      {(provider || newProjectData?.assistants) && <Pill icon={<Bot size={14}/>} label="Coding agent" value={selectedAssistant ? assistantLabel(selectedAssistant) : provider ? providerName(provider) : 'Choose a coding agent'} disabled={pickerBusy || !newProjectData?.assistants?.length} onClick={() => setAgentPicker({ for: 'thread' })}/>}
    </div>}
    {loaded && !newProjectData && <p className="new-thread-project-required" role="status">Choose a project above to send your message.</p>}
    {loaded && !data.projects.some(p => p.canStart) && <p className="companion-home-note">Projects must be ready to run on your Mac.</p>}
  </div>;
  const firstRun = managerScope ? <ManagerFirstRun name={managerScope.projectName} objective={managedProject?.objective} disabled={!connected || working || !client.commander?.ensureManager} starting={working} error={error} onSend={text => void send(undefined, text)} /> : null;
  // Conversation and New thread get the native bar + drawer; the web threads screen exists only outside the native shell.
  // The connecting screen is for a true first load only: nothing from the Mac yet and nothing saved. Afterwards the view stays and the avatar shows syncing.
  // Before the boot read settles we cannot tell a cached launch from a first one, so nothing is drawn (`bootGate`) rather than flashing the wrong one.
  const dashboardLoading = screen === 'dashboard' && !ready && bootSettled;
  const syncing = ready && connection.state !== 'down' && (!loaded || connection.failureCount > 0 || pathRefreshing);
  const staleDown = !loaded && hasCache && connection.state === 'down';
  const nativeBar = nativeShell && screen !== 'threads';
  const bootGate = !shellProbed || (!ready && !bootSettled) || (nativeShell && !launchDone);
  // Why a tap on the native call pill would be refused right now. On a conversation it is the very guard CompanionCall applies; elsewhere the Overview (Master Chief) path's.
  const pillUnavailable = callActive ? null : (screen === 'conversation' || screen === 'new')
    ? pillUnavailableReason(threadCallBlockedReason({ foreground: callInView && !dashboardCallActive, connected, thread: callThread, ready: screen === 'new' && newReady, hasTranscribe: !!(client.transcribe || client.transcribeAudio) }))
    : dashboardCallBlocked || null;
  const nativeTitle = task?.title || 'Conversation';
  const projectSheetName = projectName(data.projects.find(p => p.id === projectSheet?.project)?.name) || 'Project';
  useEffect(() => {
    if (!nativeShell || bootGate) return;
    void (dashboardReviewing ? setNativeMode('callReview', { title: 'Review command', threadSheet: true }) : dashboardLoading || screen === 'schedules' || screen === 'showandtell' || screen === 'scout' || (screen === 'boards' && !threadSheet) || officeExpanded && screen === 'dashboard' ? setNativeMode('other') : screen === 'conversation'
      ? setNativeMode(isChiefChat ? 'commander' : 'conversation', { title: isCommander ? commanderProject!.name : managerScope ? `${managerScope.projectName} manager` : nativeTitle, placeholder: busyThread ? 'Draft your next message…' : 'Message', threadSheet, ...(iosThreadSheets && threadSheet ? { threadSheetDepth: coveredThreads.filter(entry => !entry.root).length + 1, threadSheetKey: selected } : {}), ...(projectSheet?.thread ? { back: true } : {}) })
      : screen === 'project' ? setNativeMode('project', { title: projectSheetName, threadSheet: true })
      : screen === 'boards' ? setNativeMode('board', { title: 'Board', threadSheet: true, ...(iosThreadSheets ? { threadSheetDepth: coveredThreads.filter(entry => !entry.root).length + 1 } : {}) })
      : screen === 'new' && managerScope ? setNativeMode('commander', { title: `${managerScope.projectName} manager`, placeholder: 'Message the manager', threadSheet, back: true })
      : screen === 'new' && !threadSheet && !!commanderProject && newProject === commanderProject.id ? setNativeMode('commander', { title: commanderProject.name, placeholder: 'Message', threadSheet })
      : screen === 'new' ? setNativeMode('new', { title: newPrivate ? 'New private thread' : 'New thread', placeholder: 'What should we work on?', threadSheet })
      : screen === 'dashboard' ? setNativeMode('dashboard', { title: 'Dashboard' }) : setNativeMode('other')).catch(e => setError(`Native shell: ${e instanceof Error ? e.message : String(e)}`));
  }, [theme, dashboardLoading, bootGate, nativeShell, screen, nativeTitle, busyThread, dashboardReviewing, dashboardCall, threadCallState, callLabel, callStageOpen, pillUnavailable, officeExpanded, isChiefChat, managerScope?.projectName, threadSheet, projectSheet?.thread, projectSheetName, iosThreadSheets, coveredThreads.length, selected]);
  // Launch: native companions open on Dashboard with the drawer closed. New thread stays an explicit action.
  const launched = useRef(false);
  useEffect(() => {
    if (!nativeShell || launched.current) return;
    launched.current = true;
    setScreen('dashboard');
    setLaunchDone(true);
  }, [nativeShell]);
  // Relaunch within 30 minutes of leaving a thread: reopen it through the normal navigation. Not on the iOS native shell: it owns its launch state
  // (ShellViewController.tryLaunchRestore reopens the Master Chief home tab itself, and presenting a thread sheet at boot would cancel that restore), so there the dashboard
  // and the cached content are what comes back.
  const restored = useRef(false);
  useEffect(() => {
    if (restored.current || !boot) return;
    restored.current = true;
    const nav = boot.nav;
    if (!nav?.thread || Date.now() - nav.at > RESTORE_WINDOW_MS) return;
    if (iosThreadSheets) { clog('companion.restore_skipped', { reason: 'ios_native_shell_owns_launch_state' }); return; }
    clog('companion.restore', { chief: nav.chief, ageMs: Date.now() - nav.at });
    openThreadSheet(nav.thread);
    if (nativeShell) sheetReturn.current = { screen: 'dashboard', selected: '' };
  }, [boot]); // eslint-disable-line react-hooks/exhaustive-deps
  // The home needs a project: last used if it still exists, else the first one that can start threads.
  useEffect(() => {
    // Master Chief's first-run composer is bound to the commander project, which a workspace scope hides: never swap it for a normal project.
    if (screen !== 'new' || managerNew || !loaded || (!!commanderProject && newProject === commanderProject.id) || scopedData.projects.some(p => p.id === newProject && p.canStart)) return;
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
  // Recording ids already handled: a recording must never produce two sends, whichever native path (hold release, send cue tap, VoiceOver action) reported it.
  const dictationSeen = useRef(new Set<string>());
  function dictate(path: string, capturedDraft?: RecordedDraft) {
    const recordingId = capturedDraft?.id || `js-${crypto.randomUUID()}`;
    // Structured, permanent diagnostics: every decision below is one named `[voice]` line (console) and one `voice.*` line (native log).
    const vlog = (event: string, data: Record<string, unknown> = {}) => {
      console.info('[voice]', event, { rec: recordingId, ...data });
      jsTrace(`voice.${event} rec=${recordingId.slice(0, 8)} ${Object.entries(data).map(([k, v]) => `${k}=${String(v).replace(/\s+/g, ' ').slice(0, 80)}`).join(' ')}`.trim());
    };
    if (capturedDraft?.id) {
      if (dictationSeen.current.has(capturedDraft.id)) { vlog('dictate.duplicate_ignored', { path }); return; }
      dictationSeen.current.add(capturedDraft.id);
      if (dictationSeen.current.size > 100) dictationSeen.current.delete(dictationSeen.current.values().next().value as string);
    }
    // Only an explicit send intent from the native composer sends. An older bundle reports no flag (or no draft at all): leave the transcript in the composer.
    const wantSend = capturedDraft?.send === true;
    if (!capturedDraft) vlog('dictate.legacy_no_draft', { note: 'older native bundle owns the draft; transcript is appended without sending' });
    else if (capturedDraft.send === undefined) vlog('dictate.legacy_no_send_flag', { note: 'older native bundle sent no send flag; treating as send=false' });
    if (!client.transcribe) {
      setError('Dictation is not available in this build.'); void discardNativeFiles([path]).catch(() => {});
      // The native composer was already emptied when recording stopped; hand the typed text and attachments back.
      if (capturedDraft && (capturedDraft.text || capturedDraft.files.length)) void setNativeComposerText(capturedDraft.text, capturedDraft.files).catch(() => {});
      vlog('dictate.decision', { outcome: 'errored', reason: 'transcribe_unavailable' });
      return;
    }
    const sequence = ++dictationSequence.current;
    const destinationView = dictationView.current;
    const revision = navigationRevision.current;
    const targetThread = screen === 'conversation' ? selected : '';
    const targetProject = screen === 'new' ? newProject : task?.project || newProject;
    const targetKey = key;
    // Would tapping Send on this thread right now be accepted? Mirrors the checks at the top of `send` (decided at release time, for the original thread).
    const sendQuote = screen === 'new' ? undefined : quote;
    const sendRefusal = !connected ? 'Your Mac is disconnected'
      : working || staging ? 'Another action is in progress'
      : screen === 'new' ? (managerNew ? 'A new project manager can only be started with the Send button' : !newReady ? 'Choose a project and coding agent that are ready on your Mac' : '')
      : screen !== 'conversation' ? 'No conversation is open'
      : !task || task.messagesLoaded === false || taskFromCache ? 'This thread has not loaded yet'
      : !canReply && !busyThread ? (agentMissing ? 'This thread’s connection was removed' : 'This thread cannot take a reply right now')
      : sendQuote && !quotesSupported ? 'Update Freddai on your Mac to quote messages'
      : attachmentLimitError(capturedDraft?.files ?? []) || ((capturedDraft?.files.length ?? 0) && !client.attachPath ? 'Attachments are not available in this build' : '');
    const draftOnly = !wantSend || !!sendRefusal;
    vlog('dictate.enter', { send: wantSend, sendFlag: capturedDraft?.send ?? 'missing', screen, thread: targetThread || null, project: targetProject, busy: busyThread, draftChars: capturedDraft?.text.length ?? 0, files: capturedDraft?.files.length ?? 0,
      draftOnly, draftOnlyReason: !wantSend ? 'not_armed' : sendRefusal || null });
    // Gives the typed text (and attachments) back when nothing was sent; never drops them silently.
    const restoreDraft = async () => {
      if (!capturedDraft || (!capturedDraft.text.trim() && !capturedDraft.files.length)) return;
      if (dictationSequence.current === sequence && dictationView.current === destinationView) await setNativeComposerText(capturedDraft.text, capturedDraft.files);
      else setDrafts(old => ({ ...old, [targetKey]: [capturedDraft.text.trim(), old[targetKey]].filter(Boolean).join(' ') }));
    };
    const options = { ...composerOptions(selection, sendPermission, provider, ownerPick), ...(sendQuote && !draftOnly ? { quote: sendQuote } : {}) };
    if (screen !== 'new' && sendPermission && !draftOnly) permissionSent(selected);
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
      if (!dictationLive.current) { vlog('dictate.decision', { outcome: 'dropped', reason: 'dictation_not_live' }); return; }
      try {
        const started = Date.now();
        // No in-thread progress text: the native composer shows transcription progress without moving the transcript.
        const result = await client.transcribe!({ path });
        if (!dictationLive.current) { vlog('dictate.decision', { outcome: 'dropped', reason: 'dictation_not_live' }); return; }
        dictationSucceeded();
        console.info('[voice]', 'transcribed', { chars: result.text.length, model: result.model, audioMs: result.durationMs, roundTripMs: Date.now() - started });
        vlog('dictate.transcribed', { chars: result.text.length, roundTripMs: Date.now() - started });
        // One-time host notice (dictionary failed to load): the same error line dictation already uses.
        if (result.dictionaryNotice) setError(result.dictionaryNotice);
        if (!result.text.trim()) {
          setError(result.dictionaryNotice ?? "Didn't catch anything");
          await restoreDraft();
          vlog('dictate.decision', { outcome: 'empty', kept: 'draft', wantedSend: wantSend });
          return;
        }
        if (!capturedDraft) {
          markVoice(targetKey);
          // Compatibility with older native bundles that still own the draft: append only, never submit.
          if (dictationView.current === destinationView) await appendNativeComposerText(result.text, false);
          else setDrafts(old => ({ ...old, [targetKey]: [old[targetKey], result.text].filter(Boolean).join(' ') }));
          vlog('dictate.decision', { outcome: 'drafted', reason: 'legacy_no_draft' });
          return;
        }
        const prompt = [capturedDraft.text.trim(), result.text.trim()].filter(Boolean).join(' ');
        if (draftOnly) {
          markVoice(targetKey);
          const sameView = dictationView.current === destinationView;
          if (sameView) await setNativeComposerText(prompt, capturedDraft.files);
          else setDrafts(old => ({ ...old, [targetKey]: [old[targetKey], prompt].filter(Boolean).join(' ') }));
          // An armed send that could not be sent is an error the user must see; a plain release just lands in the composer.
          if (wantSend) setError(`Dictation was not sent: ${sendRefusal}. Your message is kept as a draft${sameView ? ' in the composer' : ' on that thread'}.`);
          if (!sameView && capturedDraft.files.length) {
            console.warn('[voice]', 'attachments could not be kept on the original thread draft', { files: capturedDraft.files.length });
            setError(`Dictation text was kept as a draft on the thread you left, but ${capturedDraft.files.length} attachment${capturedDraft.files.length === 1 ? '' : 's'} could not be kept.`);
          }
          vlog('dictate.decision', { outcome: wantSend ? 'errored' : 'drafted', reason: !wantSend ? 'not_armed' : sendRefusal, where: sameView ? 'composer' : 'thread_draft', thread: targetThread || null });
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
        if (sendQuote) quoteDrafts.clear(targetKey);
        nearBottom.current = true;
        vlog('dictate.decision', { outcome: 'sent', request: id, thread: thread || null, project: targetProject, startsTurn: message.startsTurn, files: capturedDraft.files.length });
      } catch (e) {
        if (!dictationLive.current) return;
        console.warn('[voice]', 'transcribe failed', e instanceof Error ? e.message : e);
        setError(`Dictation failed: ${e instanceof Error ? e.message : String(e)}`);
        await restoreDraft().catch(() => {});
        vlog('dictate.decision', { outcome: 'failed', error: e instanceof Error ? e.message : String(e), kept: 'draft', wantedSend: wantSend });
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
    if (event.action === 'scope') { setHomeScope(parseScope(event.scopeId)); return; }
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
    if (event.action === 'boards') { openBoards(event.project ? { kind: 'project', id: event.project } : event.workspace ? { kind: 'workspace', id: event.workspace } : undefined); return; }
    if (event.action === 'board' && event.project) { openBoard(event.project); return; }
    if (event.action === 'showandtell') { openShowAndTell(); return; }
    if (event.action === 'commander') { void openCommander(true); return; }
    if ((event.action === 'agent' || event.action === 'dashboard-model' || event.action === 'dashboard-effort') && connected) {
      setAgentPicker({ for: 'dashboard' });
      return;
    }
    const target = data.projects.find(p => p.id === event.project);
    if (!target) { if (event.path) { void discardNativeFiles([event.path]); await setNativeDashboard(buildDashboardModel(data, connected, dashboardAssistant, controls, false)); } return; }
    if (event.action === 'open') {
      if (desktop) { setProject(target.id); setQuery(''); setFilter('all'); setOlderPages({}); await setNativeMode('dashboard', { title: 'Dashboard' }, { force: true }); return; }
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
      setAgentPicker({ for: 'project', project: target.id, assistant: chosen?.id || '' });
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
  /**
   * The Office page (the Overview): one definition for the standalone view and for split view's right pane, so the pane shows the same page, not a
   * copy of it. `over` carries only what differs where it is hosted.
   */
  const officePage = (over: Partial<ComponentProps<typeof CompanionDashboard>> = {}) => <CompanionDashboard scope={homeScope} onScopeChange={setHomeScope} boardsUnavailable={boardsAvailable && boardsState.unavailable} boards={boardsAvailable && !boardsState.unavailable ? boardsState.boards : undefined} boardsError={boardsAvailable && !boardsState.unavailable ? boardsState.error ?? undefined : undefined} onOpenBoard={openBoard} onShowBoards={openBoards} justCompleted={justCompleted} onMoveProjectWorkspace={connected && client.saveWorkspaces && data.workspaces ? (project, source, target) => { void moveProjectWorkspace(project, source, target); } : undefined} showHiddenProjects={showHiddenProjects} threadsPerProject={threadsPerProject} onShowHiddenProjects={setShowHiddenProjects} onSetProjectHidden={connected && client.setProjectHidden ? (project, hidden) => { void setProjectHidden(project, hidden); } : undefined} onSetProjectPinned={connected && client.setProjectPinned ? (project, pinned) => { void setProjectPinned(project, pinned); } : undefined} outbox={pendingItems} onOfficeHeightChange={setOfficeHeight} onOfficeExpandedChange={setOfficeExpanded} nativeCards={nativeShell} nativeContent={nativeDashboardContent} read={read} globalAssistant={dashboardAssistant} onGlobalAssistantChange={setDashboardAssistant} client={client} assistantSelections={newAssistants} onAssistantChange={(project, assistant) => setNewAssistants(old => ({ ...old, [project]: assistant }))}
        controls={controls} onSelectionChange={(key, selection) => setControls(old => ({ ...old, [key]: { selection, permission: old[key]?.permission || 'bypass' } }))}
        onDictation={(project, text, assistant) => { setDrafts(old => ({ ...old, new: [old.new, text].filter(Boolean).join('\n') })); startDashboard(project, assistant); void setNativeComposerText([drafts.new, text].filter(Boolean).join('\n')); }} onOpenCommander={commanderProject ? () => void openCommander(true) : undefined} onSendCommander={commanderProject ? sendToCommander : undefined} snapshot={generalData} connected={connected} onOpen={id => { if (id.startsWith('outbox:')) { const item = pendingItems.find(m => `outbox:${m.id}` === id); if (item) openPending(id); return; } openThreadSheet(id); }} onProject={desktop ? undefined : openProjectSheet} onNew={startDashboard} {...over} />;
  const dashboardModel = nativeShell ? buildDashboardModel(data, connected, dashboardAssistant, controls, dashboardBusy, Date.now(), officeExpanded, actualRead, pendingItems, showHiddenProjects, boardsAvailable && !boardsState.unavailable ? boardsState.boards : [], threadsPerProject, homeScope) : null;
  if (dashboardModel?.commander && commanderData.state) dashboardModel.commander = withCommanderState(dashboardModel, commanderData.state.status);
  if (dashboardModel && client.log) { // Diagnostics: log what the dashboard model got for boards, once per change.
    const detail = dashboardScopeDetail({ model: dashboardModel, boardsPassed: boardsAvailable && !boardsState.unavailable ? boardsState.boards : [], boardsAvailable, boardsUnavailable: boardsState.unavailable, boardsLoaded: boardsState.loaded, homeScope: serializeScope(homeScope) }), signature = JSON.stringify(detail);
    if (signature !== loggedDashboardScope.current) { loggedDashboardScope.current = signature; client.log('boards.dashboard_scope', detail); }
  }
  if (dashboardModel) { dashboardModel.workspaceHeight = officeHeight; dashboardModel.workspace = null; dashboardModel.message = visibleError || (commanderOnDashboard ? commanderData.error : ''); dashboardModel.summaries = nativeSummaries.summaries; dashboardModel.stats = nativeStats ?? undefined; dashboardModel.schedules = !!client.scheduleCommand; dashboardModel.scout = scoutAvailable(client, data); dashboardModel.boards = boardsAvailable && !boardsState.unavailable; dashboardModel.boardsFailed = boardsState.boards.filter(p => !p.archived && p.status === 'failed').length; dashboardModel.boardsError = boardsAvailable && !boardsState.unavailable ? boardsState.error ?? '' : ''; dashboardModel.showAndTell = !!client.showAndTellSend; }
  const lastPushed = useRef<Record<string, string>>({});
  // The trace is taken when the push is dispatched, in dispatch order: the bridge resolves concurrent pushes out of order, which made a real change read as `changed=none`.
  const sendDashboard = useRef(createChangeSender(setNativeDashboard, model => {
    const next = fieldFingerprint(model);
    jsTrace(`dashboard.push changed=${changedFields(lastPushed.current, next)}`);
    lastPushed.current = next;
  }));
  // Nothing is pushed until there is something real to show (cache or network): an empty pre-load model reads as "No projects yet" natively.
  useEffect(() => {
    if (!dashboardModel || bootGate || !ready) return;
    void sendDashboard.current(dashboardModel).catch(e => setError(`Native dashboard: ${String(e)}`));
  });
  // The native menu calls the same handlers as the web "Thread actions" menu. Delete was already confirmed by a native alert.
  const nativeHandlers = useRef({ send: (_text: string, _files: NativeFile[], _steer: boolean) => {}, threadAction: (_p: { action?: unknown; thread?: unknown; title?: unknown; path?: unknown; files?: unknown }) => {}, voiceRecorded: (_path: string, _draft?: RecordedDraft) => {}, voiceError: (_message: string) => {} });
  nativeHandlers.current = {
    voiceRecorded: (path, draft) => void dictate(path, draft),
    voiceError: message => { console.info('[voice]', 'native error', message); setError(message); },
    send: (text, files, steer) => {
      jsTrace(`composerSend.received chars=${text.length} files=${files.length} steer=${steer} screen=${screen}`);
      send(undefined, text, files, steer).catch(e => jsTrace(`composerSend.error err=${(e instanceof Error ? e.message : String(e)).replace(/\s+/g, ' ').slice(0, 120)}`));
    },
    threadAction: p => {
      // The call's "+" button: files picked natively, and taps on their chips. The live call (CompanionCall) owns them.
      if (p.action === 'callAttach' || p.action === 'callAttachRemove' || p.action === 'callAttachRetry') { window.dispatchEvent(new CustomEvent(CALL_ATTACHMENT_EVENT, { detail: p })); return; }
      if (p.action === 'organization') { setWorkspacesOpen(true); return; }
      if (p.action === 'hangup') { window.dispatchEvent(new Event(END_CALL_EVENT)); window.dispatchEvent(new CustomEvent(CALL_CONTROL_EVENT, { detail: 'hangup' })); return; }
      if (p.action === 'mute') { window.dispatchEvent(new Event(TOGGLE_MUTE_EVENT)); window.dispatchEvent(new CustomEvent(CALL_CONTROL_EVENT, { detail: 'mute' })); return; }
      // Deliver controls to the active call. Both entry points stay mounted while navigating.
      if (p.action === 'listenOnly') window.dispatchEvent(new Event(TOGGLE_LISTEN_EVENT));
      if (p.action === 'speak') window.dispatchEvent(new Event(TOGGLE_SPEAK_EVENT));
      if (p.action === 'standby') window.dispatchEvent(new Event(TOGGLE_STANDBY_EVENT));
      if (p.action === 'interruptReply') window.dispatchEvent(new Event(INTERRUPT_CALL_REPLY_EVENT));
      if (p.action === 'callRetry') window.dispatchEvent(new Event(RETRY_CALL_EVENT));
      if (p.action === 'callDismissError') window.dispatchEvent(new Event(DISMISS_CALL_ERROR_EVENT));
      if (p.action === 'speak' || p.action === 'listenOnly' || p.action === 'callRetry' || p.action === 'callDismissError' || p.action === 'interruptReply' || p.action === 'callDebug' || p.action === 'standby') { window.dispatchEvent(new CustomEvent(CALL_CONTROL_EVENT, { detail: p.action })); return; }
      if (p.action === 'search') { setGlobalSearchOpen(true); return; }
      if (p.action === 'newPrivateThread') { startPrivate(); return; }
      if (p.action === 'openCall') { returnToCall(); return; }
      if (p.action === 'call') {
        if (callActive) { returnToCall(); return; }
        // Outside a conversation (dashboard, lists, projects) a call always opens the Master Chief thread first, so its replies stream there as text with the call controls at the bottom.
        if (!detail && !dashboardCallActive) {
          if (!commanderProject || !client.commander) { reportCallBlocked('Master Chief is not available on your Mac yet', 'MobileApp.threadAction.call', { ...callBlockedContext(task), hasCommanderProject: !!commanderProject, hasClientCommander: !!client.commander }); return; }
          logCall('tap', { target: 'openCommander', screen, connected });
          pendingChiefCall.current = Date.now();
          void openCommander(true);
          return;
        }
        const target = dashboardCallActive ? 'freddai:start-dashboard-call' : 'freddai:start-call';
        logCall('tap', { target, screen, connected, dashboardCallActive, threadCallActive, hasCommanderProject: !!commanderProject, hasClientCommander: !!client.commander, hasTranscribe: !!(client.transcribe || client.transcribeAudio), hasVoice: !!client.voice, hasThread: !!task, detail });
        if (target === 'freddai:start-call' && !detail) { reportCallBlocked('open a thread or start a new one first', 'MobileApp.threadAction.call', callBlockedContext(task)); return; }
        window.dispatchEvent(new Event(target)); return;
      }
      if (p.action === 'callModel') {
        if (connected && callLabel) setAgentPicker({ for: 'thread' });
        return;
      }
      if (p.action === 'agent') { if (!pickerBusy) setAgentPicker({ for: 'thread' }); return; }
      if (p.action === 'model') { if (!pickerBusy && provider) setAgentPicker({ for: 'thread' }); return; }
      if (p.action === 'permissions') { if (!pickerBusy && supportsPermissions(provider)) void pickPermission(); return; }
      if (p.action === 'clear_status') { void threadAction('clear_status'); return; }
      if (p.action === 'closeSheet') { closeThreadSheet(); return; }
      if (p.action === 'rename') { void renameThread(p.title); return; }
      if (p.action === 'pin' || p.action === 'unpin') { if (typeof p.thread === 'string') void setThreadPinned(p.thread, p.action === 'pin'); else void threadAction(p.action); return; }
      createThreadActionHandler({ stop: () => void threadAction('stop'), archive: () => void threadAction('archive'), delete: () => { if (task?.private) void discardPrivate(task.id); else void threadAction('delete'); }, review: reviewDecision })(p);
    },
  };
  const reorderBusy = useRef(false);
  const moveProject = useRef<(project: string, target: string, after: boolean) => void>(() => {});
  moveProject.current = (project, target, after) => {
    if (!connected || !client.moveProject || !data.canReorderProjects || reorderBusy.current || project === target) return;
    reorderBusy.current = true;
    void client.moveProject(project, target, after).then(order => {
      setOrderOverride({ order, revision: sync.getState().cursor.revision });
    }).catch(e => setError(String(e))).finally(() => { reorderBusy.current = false; });
  };
  const openCommanderRef = useRef<(fromDashboard?: boolean, fresh?: boolean) => void | Promise<void>>(() => {});
  openCommanderRef.current = openCommander;
  /** The rail's Master Chief button tapped again on Master Chief: opens its sections instead of reopening the conversation (see split-pane.ts). */
  const chiefRetapRef = useRef<() => boolean>(() => false);
  chiefRetapRef.current = () => { if (!railRetapTogglesSections({ rail: chromeRailShowing(), homeChief: nativeHomeChief && !!client.commander })) return false; setSheetOpen(open => !open); return true; };
  const openThreadSheetRef = useRef(openThreadSheet);
  openThreadSheetRef.current = openThreadSheet;
  const closeThreadSheetRef = useRef(closeThreadSheet);
  closeThreadSheetRef.current = closeThreadSheet;
  // A Master Chief call started on the dashboard puts the conversation first: its transcript is what matters during the call. Only the start of a call opens it
  // (dismissing keeps the call; the header indicator reopens it), and ending the call leaves the conversation where it is.
  const dashboardCallWasActive = useRef(false);
  useEffect(() => {
    const was = dashboardCallWasActive.current;
    dashboardCallWasActive.current = dashboardCall.active;
    if (!nativeShell || was || !dashboardCall.active) return;
    if (screenRef.current === 'dashboard' && !threadSheetRef.current) { logCall('tap', { target: 'openCommander', via: 'dashboardCallStarted' }); void openCommanderRef.current(true); }
  }, [dashboardCall.active, nativeShell]);
  // Simulator fixture only (dead code in other builds): VITE_COMPANION_FIXTURE_SCENARIO=nested-sheets drives thread + nested sheets for screenshot proof.
  const scenarioDataRef = useRef(rawData);
  scenarioDataRef.current = rawData;
  useEffect(() => {
    const scenario = import.meta.env.VITE_COMPANION_FIXTURE === '1' ? import.meta.env.VITE_COMPANION_FIXTURE_SCENARIO : '';
    if (!scenario || !loaded) return;
    let cancel = () => {};
    void import('./fixture-scenario').then(({ runScenario }) => {
      cancel = runScenario(scenario, { openFirstThread: () => { const t = scenarioDataRef.current.threads[0]; if (t) openThreadSheetRef.current(t.id); else console.info('[fixture-scenario] no thread to open'); }, openThread: id => openThreadSheetRef.current(id), setSettings: setWorkspacesOpen, setAddProject: setProjectBrowserOpen, setCall: state => setDashboardCall((state ?? IDLE_CALL_STATE) as DashboardCallState), closeConversation: () => closeThreadSheetRef.current(), openConversation: () => void openCommanderRef.current(true) });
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
    onBoard: id => { client.log?.('deep_link.board_set', { id }); boardLinkRetried.current = false; setPendingBoardLink(id); },
    onRejected: () => setError(LINK_NOT_VALID),
  });
  // freddai://board/<id> (the Home Screen widget): held until the board list has loaded (cold start), then opened through the same openBoard a Home board row tap uses.
  const [pendingBoardLink, setPendingBoardLink] = useState<string | null>(null);
  const [boardLinkRecheck, setBoardLinkRecheck] = useState(0);
  const boardLinkRetried = useRef(false);
  const openBoardRef = useRef(openBoard);
  openBoardRef.current = openBoard;
  useEffect(() => {
    if (!pendingBoardLink) return;
    const fail = (message: string, event: string, detail: Record<string, unknown> = {}) => {
      console.warn(JSON.stringify({ event, id: pendingBoardLink, ...detail }));
      client.log?.(event, { id: pendingBoardLink, ...detail });
      setPendingBoardLink(null); setError(message);
    };
    if (!boardsAvailable) { fail('Boards are not available on this device', 'deep_link.board_unavailable'); return; }
    if (!boardsState.loaded) return; // cold start: the list is still loading; this effect re-runs when it lands
    if (boardsState.unavailable) { fail(BOARDS_UNAVAILABLE_NOTICE, 'deep_link.board_host_unavailable'); return; }
    if (boardsState.boards.some(b => b.id === pendingBoardLink)) { setPendingBoardLink(null); openBoardRef.current(pendingBoardLink); return; }
    if (!boardLinkRetried.current) { // the list may predate a board created since the last poll: look once more before giving up
      boardLinkRetried.current = true;
      void boardsState.reload().finally(() => setBoardLinkRecheck(n => n + 1));
      return;
    }
    if (boardsState.error) { fail(`Could not load boards: ${boardsState.error}`, 'deep_link.board_list_failed', { error: boardsState.error }); return; }
    fail(BOARD_NOT_FOUND, 'deep_link.board_not_found');
  }, [pendingBoardLink, boardsAvailable, boardsState.loaded, boardsState.unavailable, boardsState.boards, boardsState.error, boardLinkRecheck]); // eslint-disable-line react-hooks/exhaustive-deps
  const threadEvents = useRef(createThreadEventHandlers({ selectThread() {}, newThread() {} }));
  threadEvents.current = createThreadEventHandlers({
    selectThread: id => { if (id === 'search:open') { setGlobalSearchOpen(true); return; } if (id.startsWith('outbox:')) { openPending(id); return; } if (id === 'commander:open') { if (!chiefRetapRef.current()) openCommanderRef.current(); return; } if (id === 'commander:new') { void openCommanderRef.current(false, true); return; } openThreadSheetRef.current(id); },
    newThread: destination => { if (destination === 'freddai:add-project') setProjectBrowserOpen(true); else start(destination || undefined); },
  });
  useEffect(() => {
    if (!nativeShell) return;
    let live = true;
    const stops: (() => void)[] = [];
    const keep = (stop: () => void) => { if (live) stops.push(stop); else stop(); };
    const fail = (e: unknown) => setError(`Native shell: ${e instanceof Error ? e.message : String(e)}`);
    onDashboard(() => showOverview.current()).then(keep, fail);
    onDashboardAction(event => dashboardHandler.current(event)).then(keep, fail);
    onNavBack(() => {
      const startedAt = Date.now();
      jsTrace(`navBack.received screen=${screenRef.current}`);
      navflash('native.navBack.received', { screen: screenRef.current }); // navflash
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
    onConnectionRetry(() => nativeRetryHandler.current()).then(keep, fail);
    onComposerDraft(update => { jsTrace(`composerDraft.received thread=${update.thread} chars=${update.text.length}`); setDrafts(old => applyNativeDraft(old, update)); }).then(keep, fail);
    onThreadAction(p => nativeHandlers.current.threadAction(p)).then(keep, fail);
    // A push notification tapped before this listener existed (e.g. it launched the app) is buffered natively; later taps arrive as selectThread.
    onSelectThread(p => threadEvents.current.selectThread(p)).then(keep)
      .then(() => live ? consumePendingNotification() : null)
      .then(thread => { if (live && thread) openThreadSheetRef.current(thread); })
      .catch(fail);
    onNewThread(p => threadEvents.current.newThread(p)).then(keep, fail);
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
    void setNativeConnection(connection.state, connection.state === 'down' ? connectionInfo.title : undefined, connection.state === 'down' ? connectionInfo.reason : undefined).catch(e => setError(`Native shell: ${e instanceof Error ? e.message : String(e)}`));
  }, [nativeShell, connection.state, connectionInfo.title, connectionInfo.reason]);
  const connectionTap = () => { setBannerDismissed(false); setDetailsOpen(open => !open); };
  const nativeTapHandler = useRef(connectionTap);
  const nativeRetryHandler = useRef(tryAgain);
  nativeRetryHandler.current = tryAgain;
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
  // Private threads are deleted for good when their screen is left. Rules: only once the transcript has loaded (armed), after a short grace
  // period that reopening cancels, at most once per id, and a failure goes to the error line (never swallowed).
  const rawDataLive = useRef(rawData); rawDataLive.current = rawData;
  const privatePurged = useRef(new Set<string>()), privateArmed = useRef(new Set<string>()), privateTimers = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  async function discardPrivate(id: string, explicit = false) {
    const timer = privateTimers.current.get(id);
    if (timer) { clearTimeout(timer); privateTimers.current.delete(id); }
    if (!rawDataLive.current.threads.some(t => t.id === id && t.private)) return; // already gone
    if (!explicit && privatePurged.current.has(id)) return;
    privatePurged.current.add(id);
    if (!connected || !client.action) { setError('Could not discard the private thread: your Mac is not connected. It stays on your Mac until it is discarded.'); return; }
    setError('');
    try { await client.action({ thread: id, action: 'purge' }); viewCache.removeTranscript(id); if (explicit) leaveThread(); setRetry(value => value + 1); }
    catch (e) { setError(`Could not discard the private thread: ${e instanceof Error ? e.message : String(e)}`); }
  }
  const discardPrivateRef = useRef(discardPrivate); discardPrivateRef.current = discardPrivate;
  const openPrivateId = screen === 'conversation' && rawData.threads.some(t => t.id === selected && t.private) ? selected : '';
  const privateLoaded = !!openPrivateId && task?.id === openPrivateId && task.messagesLoaded !== false && !taskFromCache;
  useEffect(() => { if (privateLoaded) privateArmed.current.add(openPrivateId); }, [privateLoaded, openPrivateId]);
  useEffect(() => {
    if (!openPrivateId) return;
    const id = openPrivateId, pending = privateTimers.current.get(id);
    if (pending) { clearTimeout(pending); privateTimers.current.delete(id); }
    return () => {
      if (!privateArmed.current.has(id) || privatePurged.current.has(id)) return;
      privateTimers.current.set(id, setTimeout(() => { privateTimers.current.delete(id); void discardPrivateRef.current(id); }, PRIVATE_PURGE_GRACE_MS));
    };
  }, [openPrivateId]);
  async function renameThread(raw: unknown) {
    const title = typeof raw === 'string' ? raw.trim() : '';
    if (!task || isChiefChat) { setError('Rename failed: open a thread first.'); return; }
    if (!title) { setError('Rename failed: the thread name cannot be empty.'); return; }
    if (!connected || !client.action) { setError('Connect to your Mac to rename threads.'); return; }
    setError('');
    try { await client.action({ thread: task.id, action: 'rename', title }); setRetry(value => value + 1); }
    catch (e) { setError(`Rename failed: ${e instanceof Error ? e.message : String(e)}`); }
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
  /** A thread tapped in the conversation: beside it in the workspace pane while split view shows one, otherwise the usual sheet over it. */
  function openLinkedThread(id: string) {
    if (opensInPane(split, { kind: 'thread', id }, screen === 'conversation' ? selected : undefined) && rawData.threads.some(t => t.id === id)) {
      jsTrace(`split.pane.open kind=thread from=${selected} to=${id}`);
      setPaneOpen({ kind: 'thread', id });
      return;
    }
    openLinkedThreadSheet(id);
  }
  function openLinkedThreadSheet(id: string) {
    navflash('nav.openLinkedThread', { id, screen, selected, sheet: threadSheet, covered: coveredThreads.length, heldMessages: task?.messages.length ?? null, scrollTop: viewport.current?.scrollTop ?? null, historyBefore: history.window?.before ?? null }); // navflash
    jsTrace(`sheet.open path=linked screen=${screen} chief=${isChiefChat} ios=${iosThreadSheets} sheet=${threadSheet} covered=${coveredThreads.length} from=${selected} to=${id} held=${task && task.messagesLoaded !== false ? task.messages.length : 'no'}`);
    if (iosThreadSheets && screen === 'conversation') {
      if (id === selected) return;
      // Three visible sheets including the root. At the limit, reuse the top sheet.
      returningThread.current = undefined;
      // From the non-sheet conversation (Master Chief) the covered entry is the root underneath the first sheet.
      if (!threadSheet) {
        setCoveredThreads([{
          id: selected, project: projectSheet, commander: { open: sheetOpen, tab: commanderTab },
          transcript, thread: task, scroll: viewport.current?.scrollTop ?? 0, history: history.window, root: true,
        }]);
      } else if (coveredThreads.filter(entry => !entry.root).length < 2) {
        setCoveredThreads([...coveredThreads, {
          id: selected, project: projectSheet, commander: { open: sheetOpen, tab: commanderTab },
          transcript, thread: task, scroll: viewport.current?.scrollTop ?? 0, history: history.window,
        }]);
      }
      setProjectSheet(null);
      setSheetOpen(false);
    }
    openThreadSheet(id);
  }
  /** Services the embedded conversation (board chat column) shares with this screen: the same outbox, send classifier and snapshot poll. */
  const embeddedServices: ThreadConversationServices = {
    outgoing,
    enqueue: message => {
      saveOutbox([...outgoing, message]);
      deliveryNavigation.current[message.id] = navigationRevision.current;
      setOutgoing(old => [...old, message]); trackLive(message);
    },
    classify: (thread, id) => classifySend(thread, id),
    refresh: () => setRetry(value => value + 1),
    composer: (id, embeddedTask, onError) => {
      const project = rawData.projects.find(p => p.id === embeddedTask?.project);
      const agent = controls[id]?.selection.agent || embeddedTask?.agent || '';
      const embeddedAssistant = project?.assistants?.find(a => a.id === agent);
      const provider = embeddedAssistant?.provider || embeddedTask?.provider;
      const embeddedRemoved = threadAgentMissing(embeddedTask, project?.assistants);
      const embeddedChief = isChiefProject(project), embeddedSelection = controls[id]?.selection || chiefDefaultSelection(embeddedChief, data.taskRouting?.chief?.level, threadSelection(embeddedTask)), embeddedPick = permissionPicks[id], embeddedPermission = shownPermission(embeddedPick, embeddedTask?.options);
      const live = !!embeddedTask && ['starting', 'running', 'waiting'].includes(embeddedTask.status), stopping = pendingFor(id) === 'stop';
      return {
        provider, permission: embeddedPermission, permissionHeld: fullAccessOnHold(embeddedPick, embeddedTask?.options), sendPermission: replyPermission(embeddedPick), onPermissionSent: () => permissionSent(id),
        selection: embeddedSelection, ownerPick: pickOverridesChiefLevel(embeddedChief, controls[id]?.selection), agent, agentOptions: pickerOptions(project),
        agentMissing: embeddedRemoved && !embeddedAssistant, canReply: threadReplyState(embeddedTask) === 'unknown' && !!embeddedTask ? true : threadCanReply(embeddedTask, embeddedRemoved && !!embeddedAssistant),
        modelConfiguration: data.modelConfiguration, nativeModels: !!client.models,
        loadModels: client.models ? () => client.models!({ thread: id, assistant: agent || undefined }) : undefined,
        onPermissionChange: mode => pickThreadPermission(id, mode, embeddedTask?.options, onError),
        onAgentChange: (agentId, model) => pickSelection(id, { agent: agentId, model, effort: 'default' }, embeddedPermission, embeddedChief),
        onSelectionChange: value => pickSelection(id, value, embeddedPermission, embeddedChief),
        files: attachments[id] || [], onRemoveFile: fileId => setAttachments(old => ({ ...old, [id]: (old[id] || []).filter(item => item.id !== fileId) })),
        onAttach: list => attachFiles(list, id, onError),
        onPasteFiles: pasted => {
          if (!client.attach) onError('This connection cannot attach files.');
          else if (!connected) onError('Reconnect to your Mac before attaching files.');
          else if (working || staging) onError('Wait for the current action to finish, then paste again.');
          else void attachFiles(pasted, id, onError);
        },
        attachDisabled: !connected || working || staging || !client.attach, staging, controlsDisabled: !connected || working,
        clearFiles: () => setAttachments(old => ({ ...old, [id]: [] })),
        stop: live || stopping ? { pending: stopping, disabled: !connected || working || !client.action, onStop: () => {
          if (!client.action) return;
          setWorking(true);
          runPending(id, 'stop', async () => { await client.action!({ thread: id, action: 'stop' }); }).then(() => setRetry(v => v + 1))
            .catch(e => onError(e instanceof Error ? e.message : String(e))).finally(() => setWorking(false));
        } } : undefined,
      };
    },
  };
  const wideLayout = useWideLayout();
  /** Chat on a board. The conversation shows inside the chat column (beside the board on wide screens, in the Chat tab on phones); Open full screen goes to the thread sheet. */
  const boardChat: BoardChatHost = {
    threadFor: boardId => latestBoardThread(rawData.threads, boardId),
    renderComposer: ({ board, placeholder, busy, submit }) => {
      // The board chat's own draft, files and choices live in the same maps as every other composer, under `board-chat:<board id>`.
      const chatKey = `board-chat:${board.id}`;
      const project = data.projects.find(p => p.id === boardChatProject(board, commanderProject?.id));
      const commander = project?.kind === 'commander';
      const chosen = controls[chatKey]?.selection.agent;
      const account = project && !commander ? (project.assistants?.find(a => a.id === chosen) ?? dashboardAssistantFor(project, newAssistants[project.id] || '')) : undefined;
      const chatProvider = account?.provider || project?.provider;
      const chatSelection = controls[chatKey]?.selection || (project && controls[dashboardControlKey(project, account?.id || '')]?.selection) || defaultSelection;
      const chatPermission = controls[chatKey]?.permission || 'bypass';
      const chatFiles = attachments[chatKey] || [], chatDraft = drafts[chatKey] || '';
      const ready = connected && !!project?.canStart && (commander || !project.assistants || !!account);
      async function launch() {
        if (!connected) throw new Error('Connect to your Mac to chat about this board.');
        if (!project) throw new Error('No project is available for this board\'s chat.');
        if (!ready) throw new Error(`${project.name} is not ready to start a chat on your Mac.`);
        // A chief board chat carries only what was picked for it; otherwise the Mac's own Chief settings apply.
        const options = commander ? { board: board.id, ...(controls[chatKey] && composerOptions(chatSelection, undefined, chatProvider, true)) } : { board: board.id, ...composerOptions(chatSelection, chatPermission, chatProvider), attachments: chatFiles.map(file => file.id) };
        const id = await client.start({ project: project.id, assistant: account?.id, prompt: chatDraft, requestId: crypto.randomUUID(), options });
        setRetry(value => value + 1);
        return id;
      }
      return <MobileComposer mode="new" onSend={() => { if (chatDraft.trim() && !working && !staging) void submit(launch).then(ok => { if (ok) { setDrafts(old => ({ ...old, [chatKey]: '' })); setAttachments(old => ({ ...old, [chatKey]: [] })); } }); }}
        canSend={!busy && !working && !staging && !!chatDraft.trim()} draft={chatDraft} onDraftChange={value => setDrafts(old => ({ ...old, [chatKey]: value }))} ariaLabel="Message about this board" placeholder={placeholder}
        files={chatFiles} onRemoveFile={id => setAttachments(old => ({ ...old, [chatKey]: (old[chatKey] || []).filter(item => item.id !== id) }))} onAttach={list => attachFiles(list, chatKey)}
        onPasteFiles={pasted => {
          if (!client.attach) setError('This connection cannot attach files.');
          else if (!connected) setError('Reconnect to your Mac before attaching files.');
          else if (working || staging) setError('Wait for the current action to finish, then paste again.');
          else void attachFiles(pasted, chatKey);
        }} attachDisabled={!connected || busy || working || staging || !client.attach} staging={staging}
        provider={chatProvider} permission={chatPermission} onPermissionChange={mode => setControls(old => ({ ...old, [chatKey]: { selection: chatSelection, permission: mode } }))} controlsDisabled={!connected || busy || working}
        agentOptions={pickerOptions(project)} agent={account?.id || ''} onAgentChange={(id, model) => pickSelection(chatKey, { agent: id, model, effort: 'default' }, chatPermission, commander)}
        selection={chatSelection} onSelectionChange={value => pickSelection(chatKey, value, chatPermission, commander)}
        modelConfiguration={data.modelConfiguration} nativeModels={!!client.models}
        loadModels={client.models && project ? () => client.models!({ project: project.id, assistant: account?.id }) : undefined} />;
    },
    openFullScreen: id => openThreadSheet(id),
    // Calls live on the thread's own screen: open it full screen and let CompanionCall start the call there, like its phone button.
    startCall: id => { if (!connected) throw new Error('Connect to your Mac to start a call.'); openThreadSheet(id); setBoardCallRequest(id); },
    launchForCall: async board => {
      if (!connected) throw new Error('Connect to your Mac to chat about this board.');
      const project = data.projects.find(p => p.id === boardChatProject(board, commanderProject?.id));
      if (!project) throw new Error('No project is available for this board\'s chat.');
      const chatKey = `board-chat:${board.id}`, commander = project.kind === 'commander';
      const chosen = controls[chatKey]?.selection.agent;
      const account = !commander ? (project.assistants?.find(a => a.id === chosen) ?? dashboardAssistantFor(project, newAssistants[project.id] || '')) : undefined;
      if (!project.canStart || (!commander && project.assistants && !account)) throw new Error(`${project.name} is not ready to start a chat on your Mac.`);
      const selection = controls[chatKey]?.selection || controls[dashboardControlKey(project, account?.id || '')]?.selection || defaultSelection;
      const options = commander ? { board: board.id, ...(controls[chatKey] && composerOptions(selection, undefined, project.provider, true)) } : { board: board.id, ...composerOptions(selection, controls[chatKey]?.permission || 'bypass', account?.provider || project.provider) };
      const id = await client.start({ project: project.id, assistant: account?.id, prompt: 'Let\'s talk about this board by voice.', requestId: crypto.randomUUID(), options });
      setRetry(value => value + 1);
      return id;
    },
    renderThread: id => <ThreadConversation key={id} threadId={id} client={client} data={rawData} connected={connected} services={embeddedServices} onVisible={setEmbeddedThread} projectName={projectName} />,
  };
  // One identity each, so the ThreadLinks context value (and every card reading it) is not rebuilt on every history chunk or poll commit.
  const openLinkedBoard = useLatestFn((id: string) => openBoard(id));
  const openLinkedThreadStable = useLatestFn((id: string) => openLinkedThread(id));
  const setLinkedPinned = useLatestFn((id: string, pinned: boolean) => { void setThreadPinned(id, pinned); });
  useEffect(() => { if (screen !== 'new') setNewPrivate(false); }, [screen]);
  const [, refreshNewComposer] = useState(0);
  /** "New private thread": the same composer, flagged so the first message starts an incognito thread. */
  function startPrivate() { start(task?.project || project || undefined, true, true); }
  function start(destination?: string, sheet = false, isPrivate = false) {
    setNewPrivate(isPrivate);
    refreshNewComposer(value => value + 1);
    setNewProject(pickNewProject(scopedData.projects, destination || '', project, nativeShell ? savedLastProject() : ''));
    if (sheet && !desktop && nativeDashboardContent && (screen === 'dashboard' || screen === 'project')) openNewSheet(); else setScreen('new');
  }
  const headerProject = rawData.projects.find(p => p.id === (screen === 'new' ? managerNew ?? newProject : task?.project));
  const nativeProjectName = projectName(headerProject?.name);
  const attention = threadAttention(task, task?.queueError, task?.queuePauseReason);
  const sendMeta = useRef(createChangeSender(setNativeThreadMeta));
  useEffect(() => {
    if (!nativeBar) return;
    const conversation = screen === 'conversation';
    sendMeta.current({
      agent: screen === 'new' ? selectedAssistant ? assistantLabel(selectedAssistant) : providerName(provider || '') : conversationAssistant ? assistantLabel(conversationAssistant) : conversation && agentMissing ? 'Choose connection' : providerName(provider || ''),
      agentMissing: conversation && agentMissing,
      project: screen === 'dashboard' ? '' : nativeProjectName,
      model: screen !== 'dashboard' && provider ? pickerLabel(provider, selection, modelList, conversation ? task?.requestModel : undefined) : null,
      access: screen !== 'dashboard' && supportsPermissions(provider) ? permissionLabel(permission, permissionHeld) : null,
      controlsDisabled: pickerBusy,
      runState: conversation ? nativeRunState(task) : '',
      attention: conversation ? attention : '',
      projectColor: headerProject?.color,
      canClearStatus: conversation && !actionsDisabled && !!task && !task.pending && ["failed", "done"].includes(task.status),
      isPrivate: conversation && task?.private === true,
      canPin: conversation && !task?.private && connected && !!client.action && typeof task?.pinned === "boolean",
      pinned: !!task?.pinned,
      canStop: conversation && !actionsDisabled && busyThread && pendingAction !== 'stop',
      stopping: conversation && pendingAction === 'stop',
      canReview: conversation && !!task?.pending,
      canArchive: conversation && !task?.private && !actionsDisabled && !busyThread,
      canDelete: conversation && !actionsDisabled,
      canRename: conversation && !task?.private && !isChiefChat && connected && !!client.action && !!task && !task.pending,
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
  // "Recent": one flat newest-first list across projects, honouring the same search/project/status filters.
  const recent = selectRecentThreads(threads, recentPages, COMPANION_RECENT_PAGING);
  const recentSection = selectRecentThreads(threads, sectionPages);
  // The list rows are memoized components fed stable callbacks, so a poll that changed nothing (rows keep their identity) re-renders no row.
  const rowActions = useRef({ open: (_id: string) => {}, unpin: (_id: string) => {} });
  rowActions.current = { open: id => { if (id.startsWith('outbox:')) { openPending(id); return; } setSelected(id); setScreen('conversation'); }, unpin: id => { void setThreadPinned(id, false); } };
  const onRowOpen = useCallback((id: string) => rowActions.current.open(id), []);
  const onRowUnpin = useCallback((id: string) => rowActions.current.unpin(id), []);
  const row = (t: CompanionThread) => renderRow(t, navView === 'recent');
  const sectionRow = (t: CompanionThread) => renderRow(t, true);
  function renderRow(t: CompanionThread, showProject: boolean) {
    const owner = showProject ? scopedData.projects.find(p => p.id === t.project) : undefined;
    const status = threadListStatus(t, read);
    const label = ({unread:'Unread reply',done:'Completed',waiting:'Waiting for answer',running:'Running',starting:'Starting',failed:'Failed',interrupted:'Interrupted'} as Record<string,string>)[status] || status;
    const celebrate = justCompleted.has(t.id);
    return <ThreadRow key={t.id} t={t} current={selected === t.id} faded={companionThreadFaded(t, read)} status={status} label={label} celebrate={celebrate} showDone={celebrate && !(screen === 'conversation' && selected === t.id)} ownerName={owner ? projectName(owner.name) : undefined} ownerColor={owner?.color} handoff={!!data.vault_handoffs?.some(h => h.thread === t.id && h.state === 'waiting')} onOpen={onRowOpen} onUnpin={onRowUnpin} />;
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
  // What the transcript area says, never blanking content: a held or disk-cached transcript always shows (with a small status), loading and "couldn't load" only when there is nothing to show.
  const transcriptStatus = screen !== 'conversation' || !task || task.messagesLoaded === false ? null
    : connection.state === 'down' && task.messages.length > 0 ? <p className="companion-transcript-status" role="status">Showing the last loaded messages</p>
    : taskNotLive ? <p className="companion-transcript-status" role="status" aria-busy="true">Updating…</p> : null;
  const emptyTranscript = screen === 'conversation' && task && task.messagesLoaded === true && !taskFromCache && task.messages.length === 0 && !pendingMessages.length ? <p className="companion-transcript-empty" role="status">No messages yet.</p> : null;
  const transcriptPlaceholder = screen === 'conversation' && (task?.messagesLoaded === false || (!task && !!selected && !selected.startsWith('outbox:')))
    // The last fetch failed and none is retrying: say so now instead of spinning through the 60 s connection grace (the banner still waits for the grace).
    ? ((connection.state === 'down' || (!!syncState.lastError && !syncState.inFlight)) && diskRead[selected] !== 'reading'
      ? <div className="companion-transcript-error" role="alert"><p>Couldn’t load this conversation</p><Button variant="outline" onClick={() => tryAgain()}>Retry</Button></div>
      : <TranscriptSkeleton summary={task?.summary} />)
    : null;
  const canSend = !working && !staging && !!draft.trim() && (managerFirstRun ? connected && !!client.commander?.ensureManager : screen === 'new' ? newReady : (canReply && task?.messagesLoaded !== false && !taskFromCache));
  // Classify from the latest known status before delivery; keep the local queue
  // row until the host snapshot owns it, without a transient transcript bubble.
  const { queueMessages, pendingQueueIds } = threadQueue(task, pendingMessages);
  const outgoingPreview = (messages: Outgoing[]): PendingOutgoing[] => previewOutgoing(messages, task, connected);
  const callOptions: ComposerOptions = composerOptions(selection, sendPermission, provider, ownerPick);
  const lastCallOptions = useRef(callOptions);
  if (callInView) lastCallOptions.current = callOptions;
  const callCandidate: CompanionCallTarget | null = screen === 'new' && newReady && !newPrivate
    ? { thread: null, project: newProject, assistant: assistant || undefined }
    : screen === 'conversation' && task ? { thread: task.id, project: task.project } : null;
  function returnToCall() {
    if (dashboardCallActive) { void openCommander(true); return; }
    if (!callTarget || callInView) return;
    if (callTarget.thread) { setProjectSheet(null); openThreadSheet(callTarget.thread); }
    else {
      setNewProject(callTarget.project);
      if (nativeDashboardContent && !desktop && (screen === 'dashboard' || screen === 'project')) openNewSheet();
      else setScreen('new');
    }
  }
  /** One call turn. `attachments` are files picked during the call and already uploaded: they travel exactly like a typed message's (`options.attachments` ids at delivery). */
  /** The call's destination is Master Chief or a project manager (by its project): only those calls carry screen focus. */
  const callGoesToChief = () => { const target = callTarget ?? callCandidate; return !!target && isChiefProject(rawData.projects.find(p => p.id === target.project)); };
  async function sendThreadCall(prompt: string, attachments: Attachment[] = [], sendOptions?: CallSendOptions) {
    const target = callTarget ?? callCandidate;
    if (!connected || !target) throw new Error('The call’s destination is unavailable.');
    const id = crypto.randomUUID();
    const options = { ...(callInView ? callOptions : lastCallOptions.current), steer: true, ...focusSendOptions(callGoesToChief(), sendOptions) };
    const pendingOutbox = live.current.outgoing;
    let message: Outgoing;
    if (!target.thread) {
      const first = pendingOutbox.find(item => item.id === newCallRequest.current);
      message = { id, thread: first?.thread || '', replyTo: first && !first.thread ? first.id : undefined, project: target.project, assistant: target.assistant,
        prompt, ordinal: 1, startsTurn: true, acknowledged: false, attachments, options };
    } else {
      const ready = callInView ? canReply : threadCanReply(callThread, !!options.agent && options.agent !== callThread?.agent);
      if (!callThread || (!ready && !pendingOutbox.some(item => item.id === newCallRequest.current && item.thread === target.thread && item.acknowledged))) {
        throw new Error('The call’s conversation cannot take replies.');
      }
      message = { id, thread: target.thread, project: target.project, prompt, ordinal: nextOrdinal(callThread, pendingOutbox, target.thread, prompt),
        startsTurn: true, acknowledged: false, attachments, options };
    }
    saveOutbox([...pendingOutbox, message]);
    logCall('outbox_saved', { at: Date.now(), ahead: pendingOutbox.filter(m => !m.acknowledged).length });
    lastCallRequest.current = id;
    if (!target.thread) {
      if (!newCallRequest.current) newCallRequest.current = id;
      if (callInView) deliveryNavigation.current[id] = navigationRevision.current;
    }
    setOutgoing(old => [...old, message]);
    trackLive(message);
    if (callInView) nearBottom.current = true;
    // Save and register first. For a lone existing-thread call, enter the same single-flight
    // pump now instead of waiting for the next conversation render and passive effect.
    if (target.thread && pendingOutbox.every(item => item.acknowledged)) deliverNext([message]);
  }
  const statusLabels: Record<ThreadFilter, string> = { all: 'All threads', attention: 'Waiting for answer', unread: 'Unread', running: 'Running', done: 'Finished' };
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
        <select aria-label="Status filter" value={filter} onChange={e => {setFilter(e.target.value as ThreadFilter);setOlderPages({});}}><option value="all">All threads</option><option value="attention">Waiting for answer</option><option value="unread">Unread</option><option value="running">Running</option><option value="done">Finished</option></select>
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
  // The Starting…/Stop strip is the end of the transcript; while native call controls own the bottom of a compact Commander it is hidden.
  const showThreadActivity = !(compactCommander && nativeShell && (threadCallState?.inline || dashboardCall.active && isCommander));
  const threadActivity = screen === 'conversation' && <ThreadActivity thread={task} connection={connection.state} pending={pendingAction} compact={compactCommander} hideProgress={threadCallActive && callInView || dashboardCallActive && isCommander} avatar={managerScope ? <ManagerAvatar avatar={managedProject?.manager_avatar} name={managerScope.projectName} color={managerScope.projectColor} size={44} state={companionActivity(task, connection.state).mood === 2 ? 'think' : 'idle'} /> : undefined}
    onTogglePin={!isChiefChat && client.action && typeof task?.pinned === 'boolean' ? pinned => void threadAction(pinned ? 'pin' : 'unpin') : undefined}
    onStop={client.action ? () => void threadAction('stop') : undefined}
    onResume={client.resume && task?.canReply ? () => void resumeInterruptedThread() : undefined}
    disabled={!connected || working || task?.messagesLoaded === false || taskFromCache} />;
  const todoPanel = screen === 'conversation' && task && <TodoPanel key={task.id} messages={task.messages} active={['starting', 'running', 'waiting'].includes(task.status)} />;
  const usage = screen === 'conversation' && !nativeShell && !isChiefChat && <ConversationUsage usage={task?.usage} />;
  const transcript = task?.messagesLoaded === false || (!task && transcriptPlaceholder) ? transcriptPlaceholder : <DecisionNotesContext.Provider value={chiefDecisionNotes}><ReviewContext.Provider value={client.recordingReview}><ThreadLinksProvider threads={data.threads} projects={data.projects} onOpen={openLinkedThreadStable} setPinned={client.action ? setLinkedPinned : undefined} modelLabel={linkedThreadModel} modelParts={linkedThreadModelParts} boards={boardsAvailable ? boardsState.boards : undefined} onOpenBoard={boardsAvailable && !boardsState.unavailable ? openLinkedBoard : undefined}><PreviewContext.Provider value={task ? (url, opts) => previewOpen(task.id, url, opts?.start) : null}><PreviewExternalContext.Provider value={task ? url => previewOpenExternal(task.id, url).then(() => ({ where: 'mac' as const })) : null}>{transcriptStatus}{emptyTranscript}<ThreadTranscript masterChief={isCommander} onQuote={screen === 'conversation' && task?.canReply ? quoteMessage : undefined} threadId={task?.id} dismissedCallbacks={task?.dismissed_callbacks} onDismissCallbacks={task && client.dismissCallbacks ? ids => client.dismissCallbacks!({ thread: task.id, ids }) : undefined} fetchMessage={task && client.message ? id => client.message!(task.id, id) : undefined} onJumpStart={() => { nearBottom.current = false; }} agentName={conversationAssistant ? assistantLabel(conversationAssistant) : undefined} googleCommand={client.googleCommand} readToolText={task && client.toolText ? (message, offset, hash) => client.toolText!(task.id, message, offset, hash) : undefined} readGeneratedFile={task && client.generatedFile ? (href, offset, length) => client.generatedFile!(task.id, href, offset, length) : undefined} key={task?.id} density="compact" live={!taskNotLive && history.messages.at(-1)?.id === task?.messages.at(-1)?.id} messages={screen === 'conversation' ? history.messages : task?.messages || []} tasks={task?.tasks} active={!!task && ['starting', 'running', 'waiting'].includes(task.status)} pending={outgoingPreview(pendingMessages)}>{task?.error && <p role="alert">{describeTurnError(task.error).text}</p>}{task?.status === 'failed' && <FailedTurnRecovery key={`failed:${task.id}`} messages={history.messages} error={task.error}
        options={conversationProject?.assistants?.map(a => ({ id: a.id, label: assistantLabel(a), provider: a.provider, color: a.color })) || []}
        initialAgent={conversationAgent} initialSelection={selection} native={!!client.models} disabled={!connected || working}
        modelConfiguration={data.modelConfiguration} loadModels={client.models ? agent => client.models!({ project: task.project, assistant: agent }) : undefined}
        failedOn={failedOn} retryUnavailableReason={retrySupported ? undefined : 'Update Freddai on your Mac to retry in this thread.'}
        onRetry={retrySupported ? async (message, choice, requestId) => {
          try {
            await client.reply({ thread: task.id, prompt: message.text, requestId,
              options: { agent: choice.agent, model: choice.model || null, effort: choice.effort === 'default' ? null : choice.effort, speed: choice.speed === 'fast' ? 'fast' : null,
                permission_mode: sendPermission, attachments: (message.attachments || []).map(file => file.id), update_agent_controls: true, retry_failed: true } });
          } catch (e) {
            console.error(JSON.stringify({ event: 'mobile.retry_failed_error', thread: task.id, agent: choice.agent, model: choice.model, error: String(e) }));
            throw e;
          }
          // Same state the composer's picker writes, so the composer shows what the thread now runs on. Drafts and staged files are left alone.
          setControls(old => ({ ...old, [selected]: { permission, selection: choice } }));
          setRetry(value => value + 1);
        } : undefined}
        onResend={async (message, choice, requestId) => {
          const id = await client.start({ project: task.project, assistant: choice.agent, prompt: message.text, requestId,
            options: { model: choice.model || null, effort: choice.effort === 'default' ? null : choice.effort, speed: choice.speed || null,
              permission_mode: permission, attachments: (message.attachments || []).map(file => file.id) } });
          openThreadSheet(id); setRetry(value => value + 1);
        }}/>}{task?.pending && <fieldset disabled={!connected || working} key={JSON.stringify(task.pending.request_id ?? task.pending.id)}><Permission pending={task.pending} provider={task.provider || ''} context={(() => { const t = approvalThreadContext(task, describeRequest(task.pending, task.provider || '').why); return <ApprovalContext title={task.title} projectName={projectName(conversationProject?.name)} doingNow={t.doingNow} why={t.why} />; })()} onReply={respond} /></fieldset>}{isChiefChat && client.commander && task && <ProposalQuestions key={task.id} proposals={chiefQuestions} thread={task.id} isChiefMain={isChiefMain} projects={data.projects} respond={chiefRespond} onDecided={onChiefDecided} onOpenThread={openChiefThread} />}{task?.queueError && !task.queue?.length && <p role="alert">{task.queueError}</p>}{task && replyState === 'closed' && task.status !== 'failed' && !canReply && !agentMissing && !task.pending && !busyThread && !pendingMessages.length && <p>This thread cannot take replies. Start a new thread to continue.</p>}</ThreadTranscript></PreviewExternalContext.Provider></PreviewContext.Provider></ThreadLinksProvider></ReviewContext.Provider></DecisionNotesContext.Provider>;
  // Neutral launch frame (the app background, no content): see `bootGate`.
  if (bootGate) return <div className={desktop ? "companion-desktop" : "companion-container"} data-boot-pending="true" aria-busy="true" />;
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
    <main className="companion" data-sheet-exiting={sheetExiting || undefined} data-screen={screen} data-commander={isChiefChat || undefined} data-compact-commander={compactCommander || undefined} data-floating-header={floatingHeader || undefined} data-home-bar={nativeHomeChief || undefined} data-native-dashboard={nativeDashboardContent && screen === 'dashboard' || undefined}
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
        <div className="companion-thread-title"><h1 title={task?.title}>{task?.title || 'Conversation'}</h1><small>{attention && <span>{attention} </span>}<strong style={{ color: headerProject?.color }}>{nativeProjectName}</strong>{task?.private && <> <Badge variant="secondary" className="companion-private-badge" title={PRIVATE_THREAD_HINT}>Private</Badge></>}</small></div>
        <div className="companion-thread-actions"><span id="companion-call-action" />
          {connectionButton}
          <DropdownMenu><DropdownMenuTrigger asChild><Button variant="ghost" size="icon" aria-label="Thread actions"><MoreHorizontal /></Button></DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="companion-thread-menu">
              {task && !task.pending && ['failed', 'done'].includes(task.status) && <DropdownMenuItem disabled={actionsDisabled} onSelect={() => void threadAction('clear_status')}>Clear status</DropdownMenuItem>}
              <DropdownMenuItem disabled={!connected} onSelect={startPrivate}><EyeOff size={14} />New private thread</DropdownMenuItem>
              {!task?.private && <DropdownMenuItem disabled={!connected || !client.action || typeof task?.pinned !== 'boolean'} onSelect={() => void threadAction(task?.pinned ? 'unpin' : 'pin')}><PinIcon pinned={!!task?.pinned} size={14} />{task?.pinned ? 'Unpin' : 'Pin'} thread</DropdownMenuItem>}
              <DropdownMenuItem disabled={actionsDisabled || !busyThread || pendingAction === 'stop'} onSelect={() => void threadAction('stop')}>{pendingAction === 'stop' ? 'Stopping…' : 'Stop'}</DropdownMenuItem>
              <DropdownMenuItem disabled={!task?.pending} onSelect={reviewDecision}>Review decision…</DropdownMenuItem>
              <DropdownMenuSeparator />
              {task?.private
                ? <DropdownMenuItem variant="destructive" disabled={!connected || !client.action || !task} onSelect={() => void discardPrivate(task.id, true)}>Discard private thread</DropdownMenuItem>
                : <>
                  <DropdownMenuItem disabled={actionsDisabled || busyThread} onSelect={() => void threadAction('archive')}>Archive</DropdownMenuItem>
                  <DropdownMenuItem variant="destructive" disabled={actionsDisabled} onSelect={() => setConfirmDelete(true)}>Delete…</DropdownMenuItem>
                </>}
            </DropdownMenuContent>
          </DropdownMenu>
          {threadSheet && <Button variant="ghost" size="icon" aria-label="Close conversation" onClick={closeThreadSheet}><X /></Button>}
        </div>
      </> : <>
      {desktop ? null : screen === 'project' ? <Button variant="ghost" size="icon" aria-label="Back" onClick={closeThreadSheet}><ArrowLeft /></Button> : detail ? <Button variant="ghost" size="icon" aria-label="Back to threads" disabled={working} onClick={() => setScreen('threads')}><ArrowLeft /></Button> : <span className="companion-brand">freddai</span>}
      <h1>{screen === 'project' ? projectSheetName : screen === 'dashboard' ? 'Dashboard' : screen === 'new' ? (newPrivate ? 'New private thread' : 'New thread') : 'Threads'}</h1>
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
    <CompanionSheet open={workspacesOpen} onOpenChange={setWorkspacesOpen} title="Settings" description="Organize your projects and customize Freddai."><CompanionSettingsTabs footer={visibleError && <p role="alert">{visibleError}</p>} panels={{
      agents: <>
      <SettingsUsage products={data.productUsage} accounts={data.accounts} connected={connected} loaded={ready} />
      <details className="companion-settings-group"><summary>Models<span>Default models and reasoning preferences</span></summary><div><ModelConfigurationSettings loadModels={client.models ? id => client.models!({ assistant: id, project: data.projects[0]?.id }) : undefined} configuration={data.modelConfiguration} providers={data.projects.flatMap(p => p.assistants?.map(a => a.provider) ?? (p.provider ? [p.provider] : []))} disabled={!connected || !client.saveModelConfiguration} taskRouting={data.taskRouting} accounts={data.accounts ?? []} multiAgentRouting={(data.hostCapabilities?.task_routing ?? 1) >= 2} onSaveTaskRouting={client.saveTaskRouting ? async routing => { await client.saveTaskRouting!(routing); await refreshNow(); } : undefined} onSave={async configuration => { if (!client.saveModelConfiguration) throw new Error('Update the companion to save model configuration.'); await client.saveModelConfiguration(configuration); await refreshNow(); }}/></div></details>
      <CompanionSkills projects={data.projects} client={connected ? client.skillCatalog : undefined} />
      {scoutAvailable(client, data) && <details className="companion-settings-group"><summary>Scout<span>Mail triage on your Mac</span></summary><div>
        <ScoutSettingsGroup client={client} snapshot={data} onOpenScout={() => openScout('sources')} />
      </div></details>}
      </>,
      general: <>
      {!connected && <p>Connect to your Mac to edit organization settings.</p>}
      <details className="companion-settings-group" open><summary>Workspaces<span>Group projects for easy navigation</span></summary><div>
      <WorkspaceSettings googleCommand={connected ? client.googleCommand : undefined} onOpenAccounts={() => { setWorkspacesOpen(false); setGoogleOpen(true); }} projects={data.projects} workspaces={data.workspaces || []} disabled={!connected || working || !client.saveWorkspaces || !data.workspaces} onSave={async next => {
        if (!client.saveWorkspaces || working || !connected) return;
        setWorking(true); setError('');
        try { await client.saveWorkspaces(next); await refreshNow(); return true; }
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
          try { await client.updateProjectEmailAccounts!(id, accounts); await refreshNow(); }
          finally { setWorking(false); }
        } : undefined}
        onSave={client.updateProjectOrganization ? async (id, name, color) => {
          if (working || !connected) return;
          setWorking(true); setError('');
          try { await client.updateProjectOrganization!(id, name, color); await refreshNow(); }
          catch (e) { setError(e instanceof Error ? e.message : String(e)); }
          finally { setWorking(false); }
        } : undefined}
        onMove={client.moveProject ? async (id, target, after) => {
          if (working || !connected) return;
          setWorking(true); setError('');
          try { await client.moveProject!(id, target, after); await refreshNow(); }
          catch (e) { setError(e instanceof Error ? e.message : String(e)); }
          finally { setWorking(false); }
        } : undefined}/>
      </div></details>
      </>,
      voice: client.localSpeech && <details className="companion-settings-group" open><summary>Voice</summary><div>
        {connected && client.recordingReview && <RecordingReview request={client.recordingReview} />}
        {connected ? <CompanionFreddyVoice request={client.localSpeech} /> : <p>Connect to your Mac to change Freddy’s voice.</p>}
      </div></details>,
      connections: <>
      {client.googleCommand && <details className="companion-settings-group"><summary>Connected accounts<span>Google accounts and automatic triggers</span></summary><div>
        <p>Google accounts and the triggers that start agent work from Gmail, Calendar and Drive.</p>
        <Button variant="outline" onClick={() => setGoogleOpen(true)}>Manage connected accounts</Button>
      </div></details>}
      <details className="companion-settings-group"><summary>MCP connections<span>Browse integrations for your Mac</span></summary><div><McpCatalog /></div></details>
      {data.whatsapp && <details className="companion-settings-group"><summary>WhatsApp<span>{data.whatsapp.state}{data.whatsapp.number && " as +" + data.whatsapp.number}</span></summary><p>Manage this connection on your Mac.</p>{data.whatsapp.error && <p role="alert">{data.whatsapp.error}</p>}</details>}
      </>,
      appearance: <details className="companion-settings-group" open><summary>Appearance<span>Theme and message color</span></summary><div><label>Theme <select value={isAlwaysLight(theme) ? theme : "freddai"} onChange={event => isTheme(event.target.value) && setTheme(event.target.value)}><option value="freddai">Device appearance</option><option value="porcelain">Porcelain (always light)</option><option value="parchment">Parchment (always light)</option></select></label>{!themeSaved && <p role="status">Theme could not be saved on this device.</p>}<h3>Your message bubble</h3><BubbleColorSetting bubble={bubble} /></div></details>,
      advanced: deviceSettings && <details className="companion-settings-group" open><summary>This device<span>Connection and device preferences</span></summary><div>{deviceSettings}</div></details>,
    }} /></CompanionSheet>
    <CompanionSheet open={projectBrowserOpen} onOpenChange={setProjectBrowserOpen} title="Add project" description="Folders on your Mac">
      {projectBrowserOpen && client.projectFolders && client.addProject && <ProjectBrowser client={client} connected={connected} onAdded={async id => {
        await refreshNow();
        setNewProject(id); setProjectBrowserOpen(false);
      }}/>}
      {projectBrowserOpen && !(client.projectFolders && client.addProject) && <p className="companion-project-browser-unavailable" role="status">This connection cannot browse folders. Add the project from Freddai on your Mac.</p>}
    </CompanionSheet>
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
      onRefresh={async () => { await refreshNow(); }}
      onOpenThread={openThreadSheet} onBack={() => setScreen(schedulesFrom.current)} />}
    {screen === 'boards' && client.boards && <ThreadLinksContext.Provider value={{ openThread: id => { if (rawData.threads.some(t => t.id === id)) openThreadSheet(id); else { console.warn('[boards] board link to an unknown thread', id); setError(THREAD_NOT_FOUND); } }, threadInfo: () => undefined, openBoard: id => setBoardsOpen(old => ({ ...old, id, hub: old.hub })), boardInfo: id => { const p = boardsState.boards.find(x => x.id === id); return p && { title: p.title, status: p.status }; } }}>
      <div className="companion-boards-screen"><BoardsSurface state={boardsState} client={client.boards} filter={boardsOpen.filter} projectName={id => rawData.projects.find(p => p.id === id)?.name} boardId={boardsOpen.id} hub={boardsOpen.hub} chat={boardChat} chatWideAt={wideLayout ? 700 : undefined} onOpenBoard={id => setBoardsOpen(old => ({ ...old, id, hub: id === null ? true : old.hub }))} onClose={closeThreadSheet} desktop={desktop} sheet={threadSheet} /></div>
    </ThreadLinksContext.Provider>}
    {screen === 'scout' && <ScoutScreen desktop={desktop} client={client} snapshot={data} initialTab={scoutTab} onBack={() => setScreen(scoutFrom.current)} />}
    {(screen === 'showandtell' || keepRecorder) && <ShowAndTellScreen hidden={screen !== 'showandtell'} keepRecorder={setKeepRecorder} reveal={() => setScreen('showandtell')} desktop={desktop} client={client} projects={data.projects} defaultProject={data.projects.find(p => p.kind !== 'commander')?.id}
      onOpenThread={openThreadSheet} onBack={() => setScreen(showAndTellFrom.current)} />}
    <div className="companion-body-wrap" data-nav={desktop ? undefined : navMotion.dir} data-nav-tick={navMotion.tick % 2 ? 'a' : 'b'}>{floatingHeader && (() => { const act = managerFirstRun ? { mood: 0, label: 'Ready' } : companionActivity(task, connection.state), running = chiefData.state?.status.running ?? 0;
      const mood = isChiefChat && !act.mood ? (running > 0 ? 2 : 0) : act.mood;
      const chief = isCommander ? commanderProject!.name : managerScope ? `${managerScope.projectName} manager` : '';
            return <ThreadHeader project={isChiefChat || managerFirstRun ? undefined : headerProject} manager={managerScope ? { name: managerScope.projectName, color: managerScope.projectColor ?? 'var(--muted-foreground)' } : undefined} attention={managerFirstRun ? undefined : attention} title={chief || nativeTitle} mood={mood} mascotLabel={act.label} showAvatar={isChiefChat || managerFirstRun || nativePlatform() !== 'ios'} sheet={!!threadSheet} homeBar={nativeHomeChief} avatar={managerScope ? <ManagerAvatar avatar={managedProject?.manager_avatar} name={managerScope.projectName} color={managerScope.projectColor} size={56} state={mood === 2 ? 'think' : 'idle'} /> : undefined}
        avatarLabel={isChiefChat ? `${chief}: open Board, Activity, Threads and Notes` : managerFirstRun ? undefined : commanderProject ? `Open ${commanderProject.name}` : undefined}
        onAvatar={isChiefChat ? () => setSheetOpen(v => !v) : managerFirstRun ? undefined : commanderProject ? openCommander : undefined} expanded={isChiefChat ? sheetOpen : undefined}
        error={isChiefChat ? chiefData.error : managerFirstRun ? managerData.error : undefined} callAction={!nativeShell} onBack={(isChiefChat || managerFirstRun) && !nativeShell ? () => { if (projectSheet) backToProjectList(); else setScreen('threads'); } : undefined} />; })()}
    {managerAvailable && <ProjectSheetTabs tab={projectTab === 'boards' && !sheetProjectHasBoards ? 'threads' : projectTab} onTab={setProjectTab} boards={sheetProjectHasBoards} />}
    {nativeNew && !launchingNew.length ? (managerFirstRun ? firstRun : home) : boardsTabOpen && sheetProject ? <div className="companion-body companion-body-boards">{projectBoardId && client.boards ? <ThreadLinksContext.Provider value={{ openThread: openThreadSheet, threadInfo: () => undefined, openBoard: setProjectBoardId }}><BoardsSurface state={boardsState} client={client.boards} chat={boardChat} chatWideAt={wideLayout ? 700 : undefined} boardId={projectBoardId} onOpenBoard={setProjectBoardId} onClose={() => setProjectBoardId(null)} desktop={desktop} /></ThreadLinksContext.Provider>
        : <BoardsHub boards={boardsState.boards} error={boardsState.error} loaded={boardsState.loaded} onRetry={() => void boardsState.reload()} onOpen={setProjectBoardId} filter={{ kind: 'project', id: sheetProject.id }} />}</div> : managerTabOpen && sheetProject ? <div className="companion-body companion-body-manager"><ManagerEntryCard project={{ name: projectName(sheetProject.name), color: sheetProject.color, avatar: sheetProject.manager_avatar }} state={managerTab.state} loaded={managerTab.loaded}
      error={managerOpenError || managerTab.error} busy={openingManager} disabled={!connected || !client.commander} onOpen={() => void openManagerChat(sheetProject.id)} /></div> : <ScrollArea className="companion-body" viewportRef={viewport} viewportProps={{ onScroll: () => {
      const el = viewport.current;
      if (el) {
        if (screen === 'conversation' && preserveReadingPosition(el)) return;
        // Content that got shorter (a transcript swapped for a shorter one) pulls scrollTop down by itself: that is not the reader scrolling up.
        const upward = userScrolledUp({ top: historyScrollTop.current, height: historyScrollHeight.current }, { top: el.scrollTop, height: el.scrollHeight });
        historyScrollHeight.current = el.scrollHeight;
        historyScrollTop.current = el.scrollTop;
        const gap = el.scrollHeight - el.scrollTop - el.clientHeight; nearBottom.current = gap < 80; setShowLatest(gap > 200); if (screen === 'conversation' && selected && !pendingScroll.current) rememberScroll(selected, gap < 80 ? null : el.scrollTop);
        if (screen === 'conversation' && shouldAutoLoadOlder({ upward, scrollTop: el.scrollTop, error: !!history.error, notLive: taskNotLive, loaded: task?.messagesLoaded !== false })) pager.reachedTop();
      }
    } }}>
      {floatingHeader && <div className="companion-fh-spacer" aria-hidden="true" />}
      {(screen === 'dashboard' || screen === 'threads') && (syncing || staleDown) && <div className="companion-sync-avatar" data-state={staleDown ? 'stale' : 'syncing'} role="status"><Dormouse size={48} priority={4} mood={staleDown ? 1 : 2} label={staleDown ? 'Showing saved data' : 'Syncing with your Mac'} /><span>{staleDown ? 'Showing saved data · waiting for your Mac' : 'Syncing…'}</span></div>}
      {dashboardLoading && <div className="companion-dashboard-sync" aria-busy="true"><ConnectionLoading down={connection.state === 'down'} />{connection.state !== 'down' && <div className="companion-project-skeleton" aria-hidden="true"><i/><i/><i/></div>}</div>}
      {dashboardRetained && !dashboardLoading && !bootGate && <div hidden={screen !== 'dashboard'} className="companion-dashboard-preserved"><MascotCoverContext.Provider value={nativeShell && (threadSheet || screen === 'boards')}>{officePage()}</MascotCoverContext.Provider></div>}
      {screen === 'conversation' && history.hasOlder && <div className="companion-history-pages">
        {history.error && <p role="alert">{history.error}</p>}
        <button type="button" className="companion-history-load" disabled={loadingOlder} aria-busy={loadingOlder} onClick={() => { nearBottom.current = false; void pager.load(); }}>{loadingOlder ? <Loader2 size={16} className="companion-spin" aria-hidden /> : <ArrowUp size={16} aria-hidden />}{loadingOlder ? 'Loading older messages…' : history.error ? 'Try again' : 'Load older messages'}</button>
      </div>}
      {screen === 'conversation' && task && <ThreadHandoffCard threadId={task.id} handoffs={data.vault_handoffs} disabled={!connected} resolve={client.handoffResolve ?? unsupportedHandoffResolve} />}
      {screen === 'dashboard' ? null : screen === 'project' ? (projectSheet && <ProjectThreadList justCompleted={justCompleted} key={projectSheet.project} project={projectSheet.project} snapshot={scopedData} outbox={pendingItems} read={read} connected={connected} onOpen={openProjectSheetThread} onTogglePin={client.action ? (id, pinned) => void setThreadPinned(id, pinned) : undefined} onNew={() => startDashboard(projectSheet.project)} />) : screen === 'threads' ? threadListing : screen === 'new' ? (nativeNew ? null : managerFirstRun ? firstRun : <div className="companion-new">{privateMarker}<h2>What would you like to work on?</h2><p>Choose a coding assistant configured on your Mac.</p><label>Project<select aria-label="New thread project" value={newProject} disabled={working} onChange={e => { setNewProject(e.target.value); delete requestIds.current.new; }}><option value="">Choose a project</option>{scopedData.projects.map(p => <option key={p.id} value={p.id} disabled={!p.canStart}>{projectName(p.name)}</option>)}</select></label>{!data.projects.some(p => p.canStart) && <p>Projects must be ready to run on your Mac.</p>}</div>) : [
        ...coveredThreads.map((parent, depth) => <div key={`${depth}:${parent.id}`} hidden>{parent.transcript}</div>),
        // Under a board sheet the conversation is already the last covered entry.
        screen === 'boards' && coveredThreads.length ? null : <div key={`${coveredThreads.length}:${selected}`}>{transcript}</div>,
      ]}
      {screen === 'conversation' && showThreadActivity && threadActivity}
      {compactCommander && <>{todoPanel}{usage}</>}
      {screen === 'new' && <ThreadTranscript density="compact" messages={[]} pending={outgoingPreview(launchingNew)} />}
      {screen === 'threads' && <ProductUsageFooter products={data.productUsage} />}
    </ScrollArea>}
    {screen === 'conversation' && <button type="button" className="companion-latest" data-visible={showLatest} aria-label="Jump to latest message" tabIndex={showLatest ? 0 : -1} aria-hidden={!showLatest} onClick={() => { haptic(); viewport.current?.scrollTo({ top: viewport.current.scrollHeight, behavior: scrollBehavior() }); }}><ArrowDown size={18} /></button>}
    </div>
    {isChiefChat && client.commander && <CommanderSheet open={sheetOpen} onClose={() => setSheetOpen(false)} tab={sheetTab} onTab={setCommanderTab} scope={chiefScope} nested={threadSheet && nativeShell}>
      <CommanderPanel scope={chiefScope} tab={sheetTab} client={client} data={chiefData} board={sheetBoard} allThreads={rawData.threads}
        threads={delegatedThreadsFor(rawData.threads, rawData.projects, managerScope ? { kind: 'manager', projectId: managerProject!.id } : { kind: 'commander', projectId: commanderProject!.id }, managerScope ? chiefData.state?.thread_id ?? task?.id : commanderData.state?.thread_id)}
        projects={managerScope ? data.projects.filter(p => p.id === managerScope.projectId) : data.projects.filter(p => p.kind !== 'commander')} commanderId={managerScope ? managerScope.projectId : commanderProject!.id}
        onOpenThread={openChiefThread} />
    </CommanderSheet>}
    <DashboardCall assistantName={commanderProject?.name || undefined} unavailableReason={dashboardCallBlocked} onBlocked={(message, fields) => reportCallBlocked(message, 'DashboardCall.onBlocked', { ...callBlockedContext(task), ...fields })} hideLauncher={nativeShell} visible={screen === 'dashboard' && !threadCallActive && !officeExpanded} enabled={!!commanderProject && !!client.commander && !!(client.transcribe || client.transcribeAudio) && !threadCallActive} connected={connected} io={dashboardCallIo} onOpenCall={returnToCall} sendText={(text, options) => sendToCommander(text, true, options)} callFocus={{ get: getCallFocus, focus: liveFocus }} onActive={setDashboardCallActive} onCallState={setDashboardCall} onReview={setDashboardReviewing} syncError={callSyncError}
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
    <DecisionNotesContext.Provider value={chiefDecisionNotes}><CompanionCall masterChief={!!commanderProject && callThread?.project === commanderProject.id} client={client} thread={callThread} callFocus={callGoesToChief() ? { get: getCallFocus, focus: liveFocus } : undefined} ready={screen === 'new' && newReady} connected={connected} onActive={setCallActive} onStage={setCallStageOpen} onCallState={setThreadCallState} callDelivery={callDelivery}
      foreground={callInView && !dashboardCallActive} diagContext={() => callBlockedContext(callThread)} onReturn={returnToCall} syncError={threadCallSyncError}
      onStart={() => { if (callCandidate) setCallTarget(callCandidate); }} startRequest={boardCallRequest} onStartRequest={() => setBoardCallRequest(null)}
      onKeepNotes={(threadId, text) => {
        // Hangup with unsent Just listen notes: they become that thread's unsent draft. Nothing is sent.
        const draftKey = threadId ?? 'new';
        const toDraft = () => setDrafts(old => ({ ...old, [draftKey]: [old[draftKey], text].filter(Boolean).join(' ') }));
        if (nativeShell && dictationView.current.split(':')[1] === draftKey) { try { void appendNativeComposerText(text, false).catch(toDraft); } catch { toDraft(); } }
        else toDraft();
        return true;
      }}
      modelLabel={callLabel} modelPicker={callLabel ? <ComposerAgentPicker {...threadPicker} disabled={!connected} /> : undefined}
      agent={{ name: isChiefChat ? (commanderProject?.name ?? nativeTitle) : managerScope ? `${managerScope.projectName} manager` : (screen === 'new' ? selectedAssistant ? assistantLabel(selectedAssistant) : providerName(provider || '') : conversationAssistant ? assistantLabel(conversationAssistant) : providerName(provider || '')), ...(() => { const act = companionActivity(task, connection.state); return { mood: act.mood, label: act.label }; })() }}
      messages={callInView && screen === 'conversation' ? history.messages : undefined} pending={callInView ? outgoingPreview(screen === 'new' ? launchingNew : pendingMessages) : undefined}
      transcriptExtra={callInView && screen === 'conversation' && isChiefChat && client.commander && task ? <ProposalQuestions key={task.id} proposals={chiefQuestions} thread={task.id} isChiefMain={isChiefMain} projects={data.projects} respond={chiefRespond} onDecided={onChiefDecided} onOpenThread={openChiefThread} /> : undefined}
      sendText={sendThreadCall} /></DecisionNotesContext.Provider>
    {detail && !nativeNew && <div ref={composeAreaRef} className="companion-compose-area" data-native-composer={nativeBar || undefined}>
      {!compactCommander && <>{todoPanel}{usage}</>}
      {screen === 'conversation' && task && <UsageNotice key={`notice:${task.id}`} text={task.queueNotice} />}
      {screen === 'conversation' && task && !!queueMessages.length && <MessageQueue key={task.id} messages={queueMessages} pendingIds={pendingQueueIds} active={busyThread} paused={task.queuePaused} pauseReason={task.queuePauseReason} error={task.queueError} disabled={!connected || working || !client.queue} onAction={queueAction} />}
      {screen === 'conversation' && agentMissing && <p className="companion-agent-missing" role="status">{task?.agentDisabled ? 'Account disabled. Enable it in Settings → Agents & accounts on your Mac.' : 'Connection removed.'} Choose a connection {nativeBar ? 'below' : 'in the composer'} to continue this thread.</p>}
      {quote && nativeBar && <QuoteChip quote={quote} agentName={conversationAssistant ? assistantLabel(conversationAssistant) : undefined} onDismiss={() => quoteDrafts.clear(key)} />}
      {!nativeBar && <MobileComposer mode={screen === 'new' ? 'new' : 'reply'} onSend={steer => { if (canSend) void send(undefined, undefined, [], steer); }} canSend={canSend}
        draft={draft} onDraftChange={value => { setDrafts(old => ({ ...old, [key]: value })); delete requestIds.current[key]; }} inputRef={textarea} rows={compactCommander ? 1 : 2} busy={busyThread}
        beforeInput={<>
          {quote && <QuoteChip quote={quote} agentName={conversationAssistant ? assistantLabel(conversationAssistant) : undefined} onDismiss={() => quoteDrafts.clear(key)} />}
          {screen === 'new' && !!draft.trim() && !newProjectData && <p className="new-thread-project-required" role="status">Choose a project above to send your message.</p>}
        </>}
        files={files} onRemoveFile={id => setAttachments(old => ({ ...old, [key]: (old[key] || []).filter(item => item.id !== id) }))} onAttach={list => attachFiles(list)}
        onPasteFiles={files => {
          // Same gate as the attach button, but a refused paste says why instead of vanishing.
          if (!client.attach) setError('This connection cannot attach files.');
          else if (!connected) setError('Reconnect to your Mac before attaching files.');
          else if (working || staging) setError('Wait for the current action to finish, then paste again.');
          else void attachFiles(files);
        }} attachDisabled={!connected || working || staging || !client.attach} staging={staging}
        agentOptions={threadPicker.options} agent={threadPicker.agent} agentMissing={threadPicker.missing} onAgentChange={threadPicker.onAgentChange} selection={threadPicker.value} onSelectionChange={threadPicker.onChange}
        modelConfiguration={threadPicker.modelConfiguration} nativeModels={threadPicker.native} loadModels={threadPicker.loadModels} dispatchedModel={threadPicker.dispatchedModel} provider={provider} permission={permission} permissionHeld={permissionHeld} onPermissionChange={changePermission} controlsDisabled={!connected || working}
        stop={!compactCommander && screen === 'conversation' && (busyThread || pendingAction === 'stop') ? { pending: pendingAction === 'stop', disabled: actionsDisabled, onStop: () => void threadAction('stop') } : undefined} />}
    </div>}
    {openPicker && <ComposerAgentPicker {...openPicker} open onOpenChange={open => { if (!open) setAgentPicker(null); }} disabled={!connected} />}
    <Dialog open={confirmDelete} onOpenChange={setConfirmDelete}><DialogContent><DialogHeader><DialogTitle>Delete thread?</DialogTitle><DialogDescription>Move “{task?.title}” to Deleted on your Mac. Deleting an active thread also stops its work. You can restore it from Deleted on your Mac.</DialogDescription></DialogHeader><DialogFooter><Button variant="ghost" disabled={working} onClick={() => setConfirmDelete(false)}>Cancel</Button><Button variant="destructive" disabled={actionsDisabled} onClick={() => void threadAction('delete')}>Move to Deleted</Button></DialogFooter></DialogContent></Dialog>
    {split.active && (() => {
      const paneThread = paneItem?.kind === 'thread' ? rawData.threads.find(t => t.id === paneItem.id) : undefined;
      const paneBoard = paneItem?.kind === 'board' ? boardsState.boards.find(b => b.id === paneItem.id) : undefined;
      const chiefHome = !paneItem && isChiefChat && !!client.commander;
      const siblings = !paneItem && !chiefHome && task ? data.threads.filter(t => t.project === task.project && t.id !== task.id).slice(0, 20) : [];
      const openInPane = (id: string) => { setPaneOpen({ kind: 'thread', id }); };
      return <SplitPane title={paneThread ? paneThread.title || 'Thread' : paneItem?.kind === 'board' ? paneBoard?.title || 'Board' : chiefHome ? chiefLabel(chiefScope, commanderProject?.name || undefined) : 'Workspace'} detail={!!paneItem} depth={paneShown.length}
        onClose={closePane}
        onOpenFull={paneItem?.kind === 'thread' ? () => { const id = paneItem.id; setPaneOpen(null); openLinkedThreadSheet(id); } : undefined}>
        {paneItem?.kind === 'thread' ? <ThreadLinksProvider threads={data.threads} projects={data.projects} onOpen={openLinkedThreadStable} setPinned={client.action ? setLinkedPinned : undefined} boards={boardsAvailable ? boardsState.boards : undefined} onOpenBoard={boardsAvailable && !boardsState.unavailable ? openLinkedBoard : undefined}>
            <ThreadConversation key={paneItem.id} threadId={paneItem.id} client={client} data={rawData} connected={connected} services={embeddedServices} onVisible={setEmbeddedThread} projectName={projectName} />
          </ThreadLinksProvider>
        : paneItem?.kind === 'board' && client.boards ? <ThreadLinksContext.Provider value={{ openThread: id => { if (rawData.threads.some(t => t.id === id)) openInPane(id); else { console.warn('[boards] board link to an unknown thread', id); setError(THREAD_NOT_FOUND); } }, threadInfo: () => undefined, openBoard: id => setPaneOpen({ kind: 'board', id }), boardInfo: id => { const p = boardsState.boards.find(x => x.id === id); return p && { title: p.title, status: p.status }; } }}>
            <div className="companion-boards-screen"><BoardsSurface state={boardsState} client={client.boards} projectName={id => rawData.projects.find(p => p.id === id)?.name} boardId={paneItem.id} hub={false} onOpenBoard={id => { if (id) setPaneOpen({ kind: 'board', id }); else closePane(); }} onClose={closePane} sheet /></div>
          </ThreadLinksContext.Provider>
        : chiefHome ? <div className="companion-split-pane-office" data-testid="split-pane-office">
            {/* The pane is the native Office view itself (the shell lays the same view the full-screen Office uses over this pane). As in the full
                view, the page only draws the office, in the slot the native view leaves for it (split-pane.css). */}
            {officePage()}
          </div>
        : <div className="companion-split-pane-scroll">
            {!!siblings.length && <><h3 className="companion-split-pane-section">Other threads in this project</h3>
              <ul className="companion-split-pane-list">{siblings.map(t => <li key={t.id}><button type="button" className="companion-split-pane-row" onClick={() => openInPane(t.id)}><span>{t.title || 'Untitled thread'}</span>{['starting', 'running', 'waiting'].includes(t.status) && <small>Working</small>}</button></li>)}</ul></>}
            <p className="companion-split-pane-empty">Threads, boards and previews you open from the chat show here, beside the conversation.</p>
          </div>}
      </SplitPane>;
    })()}
  </main></div>;
}
