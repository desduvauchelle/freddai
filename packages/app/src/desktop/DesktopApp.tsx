import { useNativeDragRegions } from "./native-drag-regions";
import { useOlderMessages } from "./use-older-messages";
import { useHistoryPager } from "../conversation/use-history-pager";
import { shouldFillViewport, userScrolledUp } from "../mobile/transcript-continuity";
import { usePerfProbe } from "../diagnostics/usePerfProbe";
import { fetchTimed, navStart, navState, reportTranscriptRegressions } from "../diagnostics/nav-timing";
import { installDesktopNavTimingSink } from "../diagnostics/nav-timing-sinks";
import { PinControl, PinIcon } from "../conversation/PinControl";
import { setShowRoutineChief, useShowRoutineChief } from "../conversation/chiefDisplay";
import { GlobalSearch } from "../search/GlobalSearch";
import { MessageComposer, type MessageComposerProps } from "../conversation/MessageComposer";
import { Sheet, SheetContent, SheetTitle } from "@freddai/ui/components/sheet";
import { FailedTurnRecovery } from "../conversation/FailedTurnRecovery";
import { ModelConfigurationSettings } from "./ModelConfigurationSettings";
import { DashboardCall, START_DASHBOARD_CALL_EVENT } from "./DashboardCall";
import { isCompletionNotice } from "../conversation/CompletionCards";
import { isBackgroundWake } from "../conversation/systemNotice";
import { threadAttention } from "../conversation/thread-attention";
import { Dot } from "./ThreadStatus";
import { ThreadSelectionBar } from "./ThreadSelectionBar";
import { useCompletionPing } from "./useCompletionPing";
import { isCommanderThread } from "../commanderThreads";
import { isChiefProject, isManagerProject, isManagerThread, managerOf, managerProjectIds, visibleProjects } from "../chiefProjects";
import { COMMANDER_SELECTION_KEY, emptyCommanderSelection, storedCommanderSelection, type CommanderSelection } from "./commander-selection";
import { hiddenFromDashboard, isHiddenScoutThread } from "../scoutBucketThreads";
import { BrowserWorkspace, BrowserToggle } from "./BrowserWorkspace";
import { useNavigationState } from '../hooks/use-navigation-state';
import { useAgentPickerProps } from './useAgentPickerProps';
import { clearAllThreadPins, clearThreadPin, readThreadPins, useThreadPins } from "./thread-pins";
import { scheduleEnded } from "./schedule-end";
import { agentDisplayName, isCarriedOver } from "./types";
import { moveProjectToWorkspace } from "./workspace-order";
import { Maximize2 } from "lucide-react";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@freddai/ui/components/tooltip";
import { ThreadSheet } from "./ThreadSheet";
import { ArrowLeft, CalendarClock, AppWindow, CheckCheck, ClipboardCheck, Play, Archive, ArchiveRestore, FolderInput, Trash2, RotateCcw, Pencil } from "lucide-react";
import { DashboardNavIcon } from "./NavIcons";
import brandMascotUrl from "../../../../assets/brand/dormouse/dormouse-v3.svg?url";
import { threadListTitle } from "./thread-list-title";
import { AttachmentLabel } from "./AttachmentLabel";
import { logMisclassified } from "../mobile/send-disposition";
import { ProjectBrowser } from "../mobile/ProjectBrowser";
import type { CompanionClient, FolderListing } from "../mobile/companion";
import { useSatelliteMode } from "./satellite";
import { classifyDesktopSend, previewQueues, previewReplies, unconfirmedReplies, type OutgoingReply } from "./outgoing";
import { browserThreadRecencyTracker } from "../thread-recency";
import { migrateLocalRead, readFromThreads } from "../read-sync";
import { describeRequest, Permission, ThreadPendingRequest } from "./AgentRequest";
import { ApprovalContext, approvalThreadContext } from "./ApprovalContext";
import { MessageQueue } from "./MessageQueue";
import { UsageNotice } from "../conversation/UsageNotice";
import { PreviewContext, PreviewExternalContext, safeExternalUrl, type PreviewExternalOpen } from "../conversation/localhostPreview";
import { BrowserContext } from "../conversation/browser-context";
import { makeDesktopPreviewOpen } from "./previewOpen";
import { hasSpeech } from "../conversation/voiceCallMarkup";
import { desktopWindowFocus, focusSendOptions, type CallFocusWire } from "../conversation/callFocus";
import { useMacCallFocus, useReportWindowFocus } from "./useCallFocus";
import { callAttachmentNote, callErrorBanner, deliverCallText, type CallDelivery } from "./callDelivery";
import { listenNativeDrops } from "./native-drops";
import { BOARD_NOT_FOUND, LINK_NOT_VALID, THREAD_NOT_FOUND, useDeepLinks } from "../deep-link";
import { ErrorBoundary, ErrorBoundaryButton } from "./ErrorBoundary";
import { useShowDashboard } from "./show-dashboard";
import { dropPositionScale, projectDropTarget } from "./project-drop";
import { AttachmentChip } from "./AttachmentChip";
import { noteDrop, toCssPoint } from "../motion/drop-fx";
import { OLDER_PAGE_SIZE, RECENT_FINISHED_DEFAULT, RECENT_FINISHED_MAX, compareThreadRecency, sanitizeRecentCount, splitOlderThreads, groupThreadsByDay, bucketThreads, threadListStatus, threadVisibility, threadCapabilities } from "./types";
import { ContextMenu, ContextMenuTrigger, ContextMenuContent, ContextMenuItem, ContextMenuSeparator, ContextMenuLabel } from "@freddai/ui/components/context-menu";
import { ConversationUsage } from "./ConversationUsage";
import { ThreadError } from "./ThreadError";
import { ThreadList } from "./ThreadList";
import { RecentThreadsFooter, ThreadViewToggle } from "../RecentThreadsControls";
import { ActiveFilterChips, type ActiveFilterChip } from "../ActiveFilterChips";
import { DESKTOP_RECENT_PAGING, THREAD_NAV_VIEW_KEY, asThreadNavView, selectRecentThreads } from "../recentThreads";
import { useStudioView } from "./studio-home";
import { orderDashboardProjects } from "../mobile/dashboard-projects";
import { HomeView, pendingTitle, type PendingLaunch } from "./HomeView";
import { CommanderView } from "./commander/CommanderView";
import { CommanderTrailingContext } from "./commander/TrailingContext";
import { CommanderProfile } from "./commander/CommanderProfile";
import { CommanderSettings } from "./commander/CommanderSettings";
import { TokenMaxing } from "./commander/TokenMaxing";
import { useCommander } from "./commander/useCommander";
import { ChiefProposalsProvider } from "./commander/ChiefProposals";
import { ProjectObjective } from "./commander/ProjectObjective";
import { ProjectFormSection, firstLine } from "./ProjectFormSection";
import { ManagerFirstComposer, type ManagerFirstRequest } from "./commander/ManagerFirstComposer";
import { commanderApi } from "./commander/api";
import { COMMANDER_SCOPE, type ChiefScope } from "./commander/scope";
import { ScoutPane } from "./scout/ScoutPane";
import { ScoutApp } from "./scout/ScoutApp";
import { scoutAutoApi } from "./scout/auto-api";
import { DISCOVERY_PROMPT } from "./scout-inbox/sources-model";
import type { ScoutSourcesFile } from "./scout-inbox/types";
import scoutIconUrl from "./assets/scout-icon.png?url";
import { ThreadTitle } from "./ThreadTitle";
import { resolveHomeLaunch } from "./home-launch";
import { PermissionSelect, effectivePermissionMode } from "./PermissionSelect";
import { scoutLaunchPayload } from "./scoutLaunch";
import { addPick, deliverPick, fullAccessOnHold, replyPermission, settlePicks, shownPermission, PICK_GRACE_MS, type HostPermission, type PermissionPicks } from "../permission-picks";
import type { PermissionMode, Message } from "./types";
import { chiefDefaultSelection, pickOverridesChiefLevel, type AgentSelection } from "./agent-selection";
import { supportsSubagentStop, orderedAssistants, stepAssistant, assistantSwitchModel, levelSelection } from "./agent-selection";
import { levelName, stepLevel } from "./model-levels";
import { ConversationActivity, MascotHero } from "./MascotScenes";
import { ScheduleManager } from "./ScheduleManager";
import { ProjectLabel } from "../ProjectLabel";
import { ProjectPill } from "../ProjectPill";
import { GitHistoryPanel } from "./GitHistoryPanel";
import { IntakeButton, ScoutIntake } from "./intakeDemo/ScoutIntake";
import { useTitlebarDensity } from "./useTitlebarDensity";
import { ShipButton, SHIP_PROMPT, shipPromptFor } from "./ShipButton";
import { openUrl } from "@tauri-apps/plugin-opener";
import { useProjectServers } from "./useProjectServers";
import { ProjectServerActions, ProjectServerDot } from "./ProjectServerActions";
import { DevServerFieldError, ProjectDevServerFields, devServerDraft, saveProjectWithDevServer, type DevServerDraft, type DevServerField } from "./ProjectDevServerFields";
import { tauriGitClient } from "./git-actions";
import type { PaneSelection } from "./git-history";
import { UsageFooter } from "./UsageFooter";
import { ComposerAgentPicker } from "./ComposerAgentPicker";
import { NewThreadComposer, PRIVATE_UNSUPPORTED_HINT } from "./NewThreadComposer";
import { BoardChatComposer, boardChatTarget, type BoardChatChoices } from "./BoardChatComposer";
import { ComposerProjectChip } from "./AgentComposer";
import { useAccountUsagePoller } from "./useAccountUsage";
import { useRecommendedAgent } from "./useRecommendedAgent";
import { Field, FieldContent, FieldDescription, FieldGroup, FieldLabel } from "@freddai/ui/components/field";
import { Switch } from "@freddai/ui/components/switch";
import { ScrollArea } from "@freddai/ui/components/scroll-area";
import { ColorField } from "./ColorField";
import { ThreadStats } from "./ThreadStats";
import { WorkspaceSettings } from "./WorkspaceSettings";
import { SettingsPanel } from "./SettingsPanel";
import { AppearanceSettings } from "./AppearanceSettings";
import { CrmSettings } from "./crm/CrmSettings";
import { useFontSizes } from "./use-font-sizes";
import { useTheme } from "./use-theme";
import { useBubbleColor } from "../appearance/use-bubble-color";
import { CompanionSettings } from "./CompanionSettings";
import { NotificationSettings } from "./NotificationSettings";
import { WebsiteLogins } from "./settings/WebsiteLogins";
import { BackgroundSettings } from "./BackgroundSettings";
import { ConnectedAccountsSettings, desktopGoogleCommand } from "./ConnectedAccountsSettings";
import { ConnectedEmailAccountsField, desktopEmailSources } from "./EmailAccountsField";
import { camelKeys } from "../conversation/gmailCardData";
import type { GoogleCommand } from "../google";

import { VoiceSettings } from "./VoiceSettings";
import { ShowAndTellHost, ShowAndTellToaster, ignoreShowAndTellDock } from "./show-and-tell/ShowAndTellHost";
import { TitlebarRecording } from "./show-and-tell/RecordingCard";
import { TitlebarProcessing } from "./show-and-tell/TitlebarProcessing";
import { ShowAndTellButton } from "./show-and-tell/ShowAndTellButton";
import { ChiefHistoryButton } from "./ChiefHistoryButton";
import { HomeTitlebarControls } from "./HomeTitlebarControls";
import { UpdateSettings } from "./UpdateSettings";
import { ShowAndTellSettings } from "./show-and-tell/ShowAndTellSettings";
import { canShowAndTell } from "./show-and-tell/showAndTell";
import { AgentConfigSettings } from "./AgentConfigSettings";
import { SkillsSettings } from "./SkillsSettings";
import { MicButton, VoiceNotice, useHoldToTalk } from "./VoiceControls";
import { CallReturnPill } from "./CallReturnPill";
import { callPhase, callPhaseLabel } from "./callPhase";
import { threadFailure, useActiveVoiceThread, useVoiceCall, type CallSendOptions, type CallSnapshot, type VoiceCallController } from "./voiceCall";
import { CallStage, useCallStage } from "./CallStage";
import { Dormouse } from "./Dormouse";
import { MASCOT_PRIORITY } from "./mascot-state";
import { noteSend } from "../motion/sendFlight";
import { markVoice, consumeVoice, clearVoice } from "./voiceOrigin";
import { joinDictation, focusEnd, shortcutLabel, useVoice, voice } from "./voice";
import { ImportSessions } from "./ImportSessions";
import { AccountOverview } from "./AccountOverview";
import { AccountSetup } from "./AccountSetup";
import { accountLabel } from "./types";
import { ThreadTranscript } from "../conversation/ThreadTranscript";
import { ThreadHandoffCard } from "../conversation/ThreadHandoffCard";
import { HandoffChip } from "../conversation/HandoffCard";
import { ThreadLinksContext, ThreadLinksProvider, type ThreadLinks } from "../conversation/ThreadLinksContext";
import { threadModelLabel, threadModelParts } from "../conversation/threadModelLabel";
import { BoardsSurface } from "../boards/BoardsSurface";
import { boardChatProject, latestBoardThread, type BoardChatHost } from "../boards/board-chat";
import type { BoardMeta } from "../boards/boards-api";
import { isHiddenBoardThread, boardScheduleIds, boardThreadsNeedingYou } from "../boards/BoardThreads";
import { desktopBoardsClient, openBoardWindow, useBoards } from "../boards/boards-api";
import { TodoPanel } from "../conversation/TodoList";
import { reconcileSnapshot } from "./reconcileSnapshot";
import { applySnapshotDelta, heldTranscripts, shortTranscripts, type SnapshotReply } from "./applySnapshotDelta";
import { getDraft, setDraft as setThreadDraft, updateDraft, useDraft, useHasDraftText, saveDraftsForRestart, restoreDrafts, newThreadDraftKey, markEphemeralDraft } from "./drafts";
import { usePrivateThreadPurge } from "./usePrivateThreadPurge";
import { PRIVATE_THREAD_HINT, PRIVATE_THREAD_TITLE, supportsPrivateThread } from "@freddai/shared/agent/types";
import { Badge } from "@freddai/ui/components/badge";
import { updateBanner } from "./app-update";
import { useAppUpdate } from "./use-app-update";
import { createPortal } from "react-dom";
import { Fragment, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ComponentProps, type FormEvent, type ReactNode, type Ref } from "react";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { threadMessageFetcher } from "./threadMessage";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { open } from "@tauri-apps/plugin-dialog";
import { mergeAttachments, runScreenGrab, type ScreenGrabDestination } from "./screen-grab";
import { preparePastedFiles } from "./pasted-attachments";
import { Button } from "@freddai/ui/components/button";
type PanelImperativeHandle = { collapse: () => void; expand: () => void; isCollapsed: () => boolean; getSize: () => { asPercentage: number; inPixels: number }; resize: (size: number | string) => void };
import { Input } from "@freddai/ui/components/input";
import { Toaster, toast } from "@freddai/ui/components/sonner";
import { Textarea } from "@freddai/ui/components/textarea";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
} from "@freddai/ui/components/dialog";
import {
  Select,
  SelectTrigger,
  SelectValue,
  SelectContent,
  SelectItem,
} from "@freddai/ui/components/select";
import {
  useDefaultLayout,
  ResizablePanelGroup,
  ResizablePanel,
  ResizableHandle,
} from "@freddai/ui/components/resizable";
import {
  Code2,
  GitFork,
  GitBranch,
  GripVertical,
  Terminal,
  Plus,
  Search,
  Settings2,
  Paperclip,
  ArrowUp,
  ArrowDown,
  Square,
  Phone,
  Columns2,
  X,
  FolderGit2,
  Folder,
  FolderOpen,
  PanelLeft,
  Ellipsis,
  Settings as SettingsGear,
  SquareTerminal,
  Loader2,
  File as FileIcon,
  FileText,
  Image as ImageIcon,
  Briefcase,
  EyeOff,
} from "lucide-react";
import { usePendingThreadActions, type PendingThreadAction } from "../conversation/usePendingThreadActions";
import { DropdownMenu, DropdownMenuTrigger, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuLabel, DropdownMenuShortcut, DropdownMenuSub, DropdownMenuSubTrigger, DropdownMenuSubContent } from "@freddai/ui/components/dropdown-menu";
import {
  empty,
  busy,
  resolveAccount,
  type Database,
  type Project,
  type Session,
  type Pending,
  type Attachment,
  type LaunchOptions,
} from "./types";
import { commandFor, shortcuts, navigation } from "./shortcuts";
import { terminalPanel } from "./terminal-panel-state";
import { TerminalPanel } from "./TerminalPanel";
import { runInTerminal } from "./terminal-sessions";
import { closePane, focusPane, focusedThread, openThreads, otherThread, restoreSplitView, selectThread, splitPreference, toggleSplit, type SplitPreference, type SplitSide, type SplitView } from "./split-view";
import { isStorageStartPausedError, isStorageUpgradingError, storageUpgradeProgress, useStorageStartFailure, useStorageUpgrade } from "./storage-upgrade";
import { startSnapshotSync } from "./snapshot-sync";
import { hostUpdateNotice, launchErrorMessage, shouldSurfacePollError, RESTART_NOW_LABEL, HOST_UPDATE_TOAST_MS, autoResumeTargets, restartDoneNotice, restartFailedNotice, restartingNotice, runningThreadCount, sessionRestartDoneNotice, sessionRestartFailedNotice, type HostSessionRestart, type RestartPhase, type RestartResult } from "./host-update";
import { interruptedThreads, interruptedBannerText, resumeAll, resumeFailureMessage } from "./interrupted";
import "../workspace.css";
import { formatProjectName } from "../projectName";
import "./desktop.css";
import "../call-start.css";
import { ToastHost } from "./notifications/ToastHost";
import { ApprovalToasts, approvalRequests } from "./notifications/ApprovalToasts";
import { useHeightCssVar } from "./measuredCssVar";
import { useNotificationEngine } from "./notifications/useNotificationEngine";
import { useCallPresenceHeartbeat, useCallPresenceThreads } from "./notifications/callPresence";
import "./themes.css";
import "./themes-tweakcn.css";
import { observeTranscriptSize, pinTranscriptToBottom } from "./transcriptPin";
import { createTranscriptRetention, type RetainedSession } from "./transcript-retention";
import { recallScroll, rememberScroll } from "./scroll-memory";
import { createLaunchCache, registerLocalViewStore, type Hydrated } from "./launch-cache";
import { QuoteChip } from "../conversation/QuoteBlock";
import { buildQuote, useQuoteDrafts, type Quote } from "../conversation/quote";
/** Gmail email cards call the Tauri commands directly, which take camelCase argument names. */
const desktopGmailCardsCommand: GoogleCommand = (operation, input) => invoke(operation, camelKeys(input));
const colors = [
  "#b59ae9",
  "#77b9df",
  "#8ec6a2",
  "#e7a17d",
  "#e89cbd",
  "#d9c079",
];
function Picker({
  label,
  value,
  onChange,
  options,
  disabled = false,
  dropdown = false,
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  options: { value: string; label: string }[];
  disabled?: boolean;
  dropdown?: boolean;
}) {
  return (
    <Select value={value || undefined} onValueChange={onChange} disabled={disabled}>
      <SelectTrigger aria-label={label}>
        <SelectValue placeholder={label} />
      </SelectTrigger>
      <SelectContent className="dev-popup" position={dropdown ? "popper" : "item-aligned"} side="bottom" align="start" avoidCollisions={!dropdown}>
        {options.map((o) => (
          <SelectItem key={o.value} value={o.value}>
            {o.label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}
function readPreference<T>(key: string, initial: T): T {
  try {
    return JSON.parse(localStorage.getItem(key) || "null") ?? initial;
  } catch {
    return initial;
  }
}
// Matches the stylesheet breakpoint where the selected thread takes over the main area.
function useNarrow() {
  const [narrow, setNarrow] = useState(() => window.matchMedia("(max-width: 720px)").matches);
  useEffect(() => {
    const query = window.matchMedia("(max-width: 720px)");
    const update = () => setNarrow(query.matches);
    query.addEventListener("change", update);
    return () => query.removeEventListener("change", update);
  }, []);
  return narrow;
}
function usePreference<T>(key: string, initial: T) {
  const [v, set] = useState<T>(() => readPreference(key, initial));
  useEffect(() => {
    localStorage.setItem(key, JSON.stringify(v));
  }, [key, v]);
  return [v, set] as const;
}
function SplitToggle({ split, onToggle }: { split: boolean; onToggle: () => void }) {
  return (
    <Button
      variant="ghost"
      size="icon"
      aria-label={split ? "Close split view" : "Split view"}
      aria-pressed={split}
      title={`${split ? "Close split view" : "Split view"} (⌘ \\)`}
      onClick={onToggle}
    >
      <Columns2 size={15} />
    </Button>
  );
}
// The composer textarea owns its subscription to the thread's draft, so typing re-renders only this component.
/** Inside BrowserWorkspace: localhost links in this thread start the Mac dev server on demand, then open in the side panel. */
function DesktopPreviewProvider({ threadId, children }: { threadId: string; children: ReactNode }) {
  const openInPanel = useContext(BrowserContext);
  const open = useMemo(() => isTauri() && openInPanel ? makeDesktopPreviewOpen({ threadId, invoke, openInPanel }) : null, [threadId, openInPanel]);
  const openExternal = useMemo<PreviewExternalOpen | null>(() => isTauri() ? async url => {
    const safe = safeExternalUrl(url);
    if (!safe) throw 'external_open_invalid_url';
    await openUrl(safe);
    return { where: 'device' };
  } : null, []);
  return <PreviewContext.Provider value={open}><PreviewExternalContext.Provider value={openExternal}>{children}</PreviewExternalContext.Provider></PreviewContext.Provider>;
}

function ReplyComposer({ threadId, input, ...props }: Omit<MessageComposerProps, "input"> & { threadId: string; input: Omit<MessageComposerProps["input"], "value" | "onValueChange"> }) {
  const reply = useDraft(threadId);
  return <MessageComposer {...props} input={{ ...input, threadId, value: reply, onValueChange: value => { if (!value) clearVoice(threadId); setThreadDraft(threadId, value); }, suggestions: { context: { session: threadId } } }} />;
}
/** Bottom-right slot of the thread composer: the microphone while there is nothing to send, the send arrow once there is text or an attachment.
 * The mic stays mounted (and visible) while this composer's own recording/transcription runs, so it can always be stopped. */
function SendOrMicButton({ threadId, hasAttachments, focused, onDictate, label, blocked }: { threadId: string; hasAttachments: boolean; focused: boolean; onDictate: (text: string, button: HTMLElement) => void; label: string; blocked: boolean }) {
  const hasText = useHasDraftText(threadId);
  const { phase, status } = useVoice();
  const [engaged, setEngaged] = useState(false);
  useEffect(() => { if (engaged && phase !== "recording" && phase !== "transcribing") setEngaged(false); }, [engaged, phase]);
  // Dictation unavailable (voice not ready) and nothing to send: keep the slot as the usual disabled send arrow rather than an empty gap.
  if (!engaged && (hasText || hasAttachments || !status?.ready)) return (
    <Button className="chat-send" size="icon" aria-label={label} disabled={blocked || !(hasText || hasAttachments)}>
      <ArrowUp size={16} />
    </Button>
  );
  return <MicButton target={focused} variant="default" className="composer-mic-primary" onListening={listening => { if (listening) setEngaged(true); }} onText={onDictate} />;
}
// One conversation (header, transcript, composer). Drafts, attachments and agent controls arrive as props keyed by thread in the parent.
/** Deletes still-queued messages carrying the live-call marker (meaningless once the call ended). Returns whether any were deleted. */
async function purgeVoiceQueued(queue: { session: string; messages: { id: string; prompt: string }[] } | undefined): Promise<boolean> {
  const ids = (queue?.messages ?? []).filter(m => m.prompt.includes("<voice-call>")).map(m => m.id);
  for (const id of ids) await invoke("queue_action", { session: queue!.session, action: "delete", message: id, prompt: null });
  return ids.length > 0;
}

function attachmentSize(bytes: number) {
  return bytes < 1024 * 1024 ? `${Math.max(1, Math.ceil(bytes / 1024))} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}
function attachmentIcon(file: Attachment) {
  if (file.mime.startsWith("image/") || /\.(png|jpe?g|gif|webp|svg|heic|avif)$/i.test(file.name)) return <ImageIcon size={14}/>;
  if (file.mime.startsWith("text/") || /pdf|markdown/.test(file.mime) || /\.(txt|md|pdf|rtf|csv)$/i.test(file.name)) return <FileText size={14}/>;
  return <FileIcon size={14}/>;
}

type ShownCall = { controller: VoiceCallController; snapshot: CallSnapshot; end: () => void };
/** `onOpenAsPage` is absent in a detached thread window (pinned to its own thread, so there is no page to navigate). `onBack` returns the sheet to the thread whose card opened this one. */
export type ThreadOverlay = { onOpenAsPage?(): void; onOpenInWindow?(): void; onBack?(): void; backTitle?: string; onClose(): void };

const EMPTY_SESSIONS: Session[] = [];
type ConnectionState = "ok" | "degraded" | "offline" | "updating";
/** Small persistent status while live updates are degraded (polling) or the host is not answering. Nothing when healthy. */
function ConnectionIndicator({ connection, onRetry }: { connection: ConnectionState; onRetry: () => void }) {
  if (connection === "ok") return null;
  return <div className="connection-indicator" role="status" data-state={connection}>
    <span>{connection === "offline" ? "Can't reach Freddai. Showing the last loaded data." : connection === "updating" ? "Updating…" : "Live updates are slow. Checking more often."}</span>
    {connection === "offline" && <button type="button" onClick={onRetry}>Retry</button>}
  </div>;
}

function ConversationPane({
  task, db, read, native, working, staging, dropActive = false, dropCount, standalone = false, split, side, focused, canToggleSplit, composerRef,
  attachments, onAttachments, permission, permissionHeld, onPermission, selection, onSelection,
  overlay, adoptedCall, onStartCall, dashboardCall, chiefHistory, onFocus, onClose, onOpenThread, boardLinks, onToggleSplit, onFork, onPopOut, onRename, onSend, quote, onQuote, onClearQuote, onSendText, onQueueAction, onQueueMove, onAttach, onPasteFiles,
  action, refresh, snapshotError = "", changeThread, openAccounts, fileChips, resumeThread, pendingFor, runPending, onDelete, onNewPrivateThread, onDiscardPrivate, onRespondPending,
}: {
  /** Why the last snapshot fetch failed, or "" while the host answers. */
  snapshotError?: string;
  /** Answers this thread's pending request (the same path the Home queue, toasts and details modal use). */
  onRespondPending: (thread: Session, allow: boolean, answers: Record<string, unknown>, scope?: "session") => Promise<void>;
  standalone?: boolean;
  /** The workspace owns the call. This pane only renders its controls. */
  adoptedCall?: ShownCall;
  onStartCall: () => void;
  /** Master Chief's call lives in DashboardCall; while it is active this pane swaps its composer for `slotRef`, where the call controls render. */
  /** Set only for the Master Chief conversation: renders the History shortcut left of the call button. */
  chiefHistory?: { name: string; onOpen: () => void };
  dashboardCall?: { active: boolean; open: () => void; slotRef: (el: HTMLElement | null) => void; /** Set for the dashboard side chat: while mounted, a call started from anywhere runs in place instead of navigating to the thread page. */ sideChat?: boolean; registerSideChat?: () => () => void };
  /** Set when the pane renders inside the thread sheet: adds open-as-page / new-window / close buttons and drops split. */
  overlay?: ThreadOverlay;
  task: Session; db: Database; read: Record<string, number>; native: boolean; working: boolean; staging: number; dropActive?: boolean; dropCount?: number;
  split: boolean; side: SplitSide; focused: boolean; canToggleSplit: boolean;
  composerRef?: Ref<HTMLTextAreaElement>;
  attachments: Attachment[]; onAttachments: (files: Attachment[]) => void;
  permission: PermissionMode; permissionHeld?: boolean; onPermission: (value: PermissionMode) => void;
  selection: AgentSelection; onSelection: (value: AgentSelection) => void;
  onFocus: () => void; onClose: () => void; onToggleSplit: () => void; onFork: () => void;
  onPopOut: () => void;
  onDelete: () => void;
  /** Starts the New thread composer with private mode on. */
  onNewPrivateThread?: () => void;
  /** Deletes this private thread for good right now (the pane then closes). */
  onDiscardPrivate?: () => void;
  onOpenThread: (id: string) => void;
  /** Board chips in messages (`freddai://board/<id>`): the live board list and how to open one. Absent where Boards are unavailable. */
  boardLinks?: { boards: readonly { id: string; title: string; status: "ok" | "refreshing" | "failed" }[]; onOpen: (id: string) => void };
  onRename: (title: string) => Promise<void>;
  onSend: (e?: FormEvent, steer?: boolean) => Promise<void>;
  /** The quote waiting above this thread's composer, with how to set and drop it. */
  quote?: Quote; onQuote: (message: Message) => void; onClearQuote: () => void;
  /** Voice call: send exact text (queued when the thread is busy). Rejects on failure. */
  onSendText: (text: string, attachments?: Attachment[], selection?: AgentSelection, mode?: { retryFailed?: boolean }) => Promise<CallDelivery | void>;
  onQueueAction: (action: string, message?: string, prompt?: string) => Promise<boolean | undefined>;
  /** Reorder a queued message before another (null = end). Not gated by the global action lock: reordering must work during a running turn. */
  onQueueMove: (id: string, before: string | null) => Promise<void>;
  onAttach: () => void;
  /** Pasted clipboard files for this conversation (native only). */
  onPasteFiles?: (files: File[]) => void;
  action: <T>(fn: () => Promise<T>) => Promise<T | undefined>; refresh: () => Promise<void>;
  changeThread: (id: string, operation: string) => Promise<void>;
  openAccounts: () => void;
  resumeThread: (task: Session) => Promise<void>;
  pendingFor: (id: string) => PendingThreadAction | null;
  runPending: (id: string, action: PendingThreadAction, fn: () => Promise<void>) => Promise<void>;
  fileChips: (files: Attachment[], set: (v: Attachment[]) => void, staging?: number) => ReactNode;
}) {
  const [uppercaseNames] = usePreference("freddai.projectNameUppercase", false);
  const project = db.projects.find((p) => p.id === task.project),
    terminalCwd = task.working_dir || project?.path,
    terminalOpen = useSyncExternalStore(terminalPanel.subscribe, terminalPanel.getSnapshot).open,
    disabledAccount = db.disabledAccounts?.find(a => a.id === task.account),
    taskAccount = db.accounts.find((a) => a.id === task.account) || (busy(task) ? disabledAccount : undefined),
    taskQueue = db.queues?.find(q => q.session === task.id);
  // Host-wide experimental preference, read from the host's preferences on every render (a phone's change arrives through the next snapshot).
  const attention = threadAttention(task, taskQueue?.error, taskQueue?.pause_reason);
  const capabilities = threadCapabilities(task, !!taskAccount);
  // Stable picker props: the composer picker is memoised, so a snapshot push that leaves accounts/selection unchanged must not re-render it.
  const picker = useAgentPickerProps(db.accounts, onSelection);
  // The connection a message would go to: a replacement picked in the composer for a thread whose own connection was removed, else the thread's own.
  // Anything that needs the original provider session (resume, stop, compact) stays keyed on `taskAccount`.
  const linkedThreadModel = useCallback((t: Session) => threadModelLabel({ accountId: t.account, provider: db.accounts.find(a => a.id === t.account)?.provider, options: t.options }, db.accounts), [db.accounts]);
  const linkedThreadModelParts = useCallback((t: Session) => threadModelParts({ accountId: t.account, provider: db.accounts.find(a => a.id === t.account)?.provider, options: t.options }, db.accounts), [db.accounts]);
  const replacementAccount = taskAccount ? undefined : db.accounts.find((a) => a.id === selection.agent),
    sendAccount = replacementAccount || (taskAccount?.disabled ? undefined : taskAccount),
    connectionMissing = !sendAccount;
  /** One set of props for this thread's agent picker, so the voice call shows and stores exactly what the composer does. */
  const agentPicker: ComponentProps<typeof ComposerAgentPicker> = {
    options: picker.options, onAgentChange: picker.onAgentChange, onChange: picker.onChange, missing: connectionMissing, accountDisabled: !!disabledAccount, agent: selection.agent || taskAccount?.id || "",
    account: db.accounts.find(a => a.id === selection.agent) || taskAccount, native, modelConfiguration: db.preferences.model_configuration, dispatchedModel: task.executions?.at(-1)?.request_model, value: selection, shortcutHints: true,
  };
  // Stop one sub-agent. Failures go to the app error banner (via `action`) and reject so the row restores its button.
  const stopTaskHandler = native && !!taskAccount && supportsSubagentStop(taskAccount.provider) && busy(task) ? async (taskId: string) => {
    let failure: unknown;
    const done = await action(async () => {
      try { await invoke("stop_background_task", { session: task.id, taskId }); await refresh(); return true; } catch (e) { failure = e; throw e; }
    });
    if (failure) throw failure;
    if (!done) throw new Error("Another action is still finishing");
  } : undefined;
  const registerSideChat = dashboardCall?.sideChat ? dashboardCall.registerSideChat : undefined;
  useEffect(() => registerSideChat?.(), [registerSideChat]);
  const activeVoiceThread = useActiveVoiceThread();
  const shownCall = adoptedCall ?? null;
  // A call to a Master Chief / manager thread shows what "this one" means; ordinary thread calls show nothing.
  const chiefCallFocus = useMacCallFocus(native && !!project && isChiefProject(project));
  const canStartCall = native && !!sendAccount && !task.archived && task.deleted_at == null && !activeVoiceThread;
  const callShowsProgress = (shownCall?.snapshot.active || dashboardCall?.active) && ["starting", "running"].includes(task.status);
  const isPrivate = task.private === true;
  const [scheduleOpen,setScheduleOpen] = useState(false);
  const [renameRequest, setRenameRequest] = useState(0);
  const renameChosen = useRef(false);
  const transcript = useRef<HTMLDivElement>(null);
  // An open thread carries only its newest messages; older ones page in as the user scrolls to the top.
  const history = useOlderMessages(task, (thread, before) => invoke("thread_history", { thread, before }), transcript);
  const pager = useHistoryPager(transcript, task.id, history), loadingOlder = history.loading || pager.paging;
  const lastScroll = useRef({ top: 0, height: 0 }), fillPages = useRef({ id: task.id, count: 0 });
  useEffect(() => {
    const el = transcript.current;
    if (!el || !history.hasOlder) return;
    const onScroll = () => {
      const now = { top: el.scrollTop, height: el.scrollHeight }, upward = userScrolledUp(lastScroll.current, now);
      lastScroll.current = now;
      if (upward && el.scrollTop < 240 && !history.error) pager.reachedTop();
    };
    el.addEventListener("scroll", onScroll, { passive: true });
    // A short window may not fill the viewport, so there is nothing to scroll: fetch until it does.
    // Bounded like the phone's: pages of hidden rows never fill it.
    if (fillPages.current.id !== task.id) fillPages.current = { id: task.id, count: 0 };
    if (shouldFillViewport({ hasOlder: history.hasOlder, loading: history.loading, error: !!history.error, scrollHeight: el.scrollHeight, clientHeight: el.clientHeight, pages: fillPages.current.count })) { fillPages.current.count++; void history.loadOlder(); }
    return () => el.removeEventListener("scroll", onScroll);
  }, [history.hasOlder, history.loadOlder, history.loading, history.error, history.messages.length, pager.reachedTop, task.id]);
  // The pane keeps its own handle on the reply box so Quote can focus it even when this pane has no global composer ref.
  const replyBox = useRef<HTMLTextAreaElement | null>(null);
  const replyInput = useCallback((el: HTMLTextAreaElement | null) => { replyBox.current = el; if (typeof composerRef === "function") composerRef(el); else if (composerRef) (composerRef as { current: HTMLTextAreaElement | null }).current = el; }, [composerRef]);
  const quoteMessage = (message: Message) => { onQuote(message); setTimeout(() => replyBox.current?.focus(), 0); };
  const [showLatest, setShowLatest] = useState(false);
  useEffect(() => {
    const el = transcript.current;
    if (!el) { setShowLatest(false); return; }
    // Back to a thread the reader scrolled up in: same distance from the bottom, else pinned to the bottom as before.
    const pin = pinTranscriptToBottom(el, recallScroll(task.id));
    const measure = () => setShowLatest(el.scrollHeight - el.scrollTop - el.clientHeight > 24);
    const remember = () => rememberScroll(task.id, { distanceFromBottom: el.scrollHeight - el.clientHeight - el.scrollTop, pinned: pin.isFollowing() });
    const disconnect = observeTranscriptSize(el, () => { pin.onResize(); measure(); });
    el.addEventListener("scroll", measure, { passive: true });
    el.addEventListener("scroll", remember, { passive: true }); // after the pin's own scroll handler, so `isFollowing` is current
    measure();
    return () => { pin.dispose(); disconnect(); el.removeEventListener("scroll", measure); el.removeEventListener("scroll", remember); };
  }, [task.id]);
  // The host clears messages of threads outside the snapshot scope (`transcriptLoaded: false`). A rendered
  // conversation that stays unloaded is a scoping bug: say so on screen and in the log, never show it empty.
  // A held (retained) transcript is shown at once while the host's fresh one is on its way (`transcriptStale`), so that is not "missing".
  const retained = (task as RetainedSession).transcriptStale === true && task.messages.length > 0;
  const transcriptMissing = task.transcriptLoaded === false && !retained && (task.summary?.message_count ?? 0) > 0;
  const [transcriptStuck, setTranscriptStuck] = useState(false);
  useEffect(() => {
    setTranscriptStuck(false);
    if (!transcriptMissing) return;
    const timer = window.setTimeout(() => {
      setTranscriptStuck(true);
      console.error(JSON.stringify({ event: "desktop.transcript_not_loaded", thread: task.id, expected: task.summary?.message_count ?? 0 }));
    }, 3000);
    return () => window.clearTimeout(timer);
  }, [task.id, transcriptMissing]); // eslint-disable-line react-hooks/exhaustive-deps
  // Navigation timing (diagnostics only): one navigation per viewed thread id, first report of each state is logged.
  useEffect(() => { navStart("desktop.thread", task.id); }, [task.id]);
  const navSource = useRef<{ id: string; source: "retained" | "disk" | "network" } | undefined>(undefined);
  if (navSource.current?.id !== task.id) navSource.current = { id: task.id, source: retained ? ((task as { transcriptSource?: string }).transcriptSource === "disk" ? "disk" : "retained") : "network" };
  const shownMessages = history.messages.length;
  useEffect(() => {
    if (transcriptMissing) navState("desktop.thread", task.id, transcriptStuck ? "error" : "loading", { transcriptLoaded: task.transcriptLoaded ?? null, expected: task.summary?.message_count ?? 0 });
    else if (shownMessages === 0) navState("desktop.thread", task.id, "empty", { transcriptLoaded: task.transcriptLoaded ?? null });
    else navState("desktop.thread", task.id, "content", { messages: shownMessages, transcriptLoaded: task.transcriptLoaded ?? null, source: retained && (task as { transcriptSource?: string }).transcriptSource === "disk" ? "disk" : navSource.current?.source ?? "network" });
  }, [task.id, transcriptMissing, transcriptStuck, shownMessages]); // eslint-disable-line react-hooks/exhaustive-deps
  const titleBarRef = useRef<HTMLDivElement>(null);
  return (
    <section
      className={`thread-detail${split ? " split-pane" : ""}${split && focused ? " split-pane-focused" : ""}`}
      aria-label={split ? `Conversation, ${side} pane` : "Conversation"}
      onFocusCapture={onFocus}
      onPointerDownCapture={onFocus}
    >
      <BrowserWorkspace key={task.id} threadId={task.id} projectId={task.project}>
      <DesktopPreviewProvider threadId={task.id}>
      <Dialog open={scheduleOpen} onOpenChange={setScheduleOpen}><DialogContent className="dark capture-panel"><DialogHeader><DialogTitle>Recurring tasks</DialogTitle><DialogDescription>Create from this thread or manage existing schedules.</DialogDescription></DialogHeader><ScheduleManager db={{ ...db, projects: visibleProjects(db.projects) }} native={native} context={task} onRefresh={refresh} onSelect={id=>{setScheduleOpen(false);onOpenThread(id);}}/></DialogContent></Dialog>
      <div ref={titleBarRef} className="pane-title pane-title-thread" aria-current={split && focused ? "true" : undefined}>
        {standalone && <div className="pane-title-drag" aria-hidden="true" data-tauri-drag-region />}
        {overlay?.onBack && <TooltipProvider>
          <Tooltip><TooltipTrigger asChild><Button type="button" variant="ghost" size="icon" aria-label={`Back to ${overlay.backTitle}`} title={`Back to ${overlay.backTitle}`} onClick={overlay.onBack}><ArrowLeft size={18} aria-hidden="true" /></Button></TooltipTrigger><TooltipContent>{`Back to ${overlay.backTitle}`}</TooltipContent></Tooltip>
        </TooltipProvider>}
        <span className="pane-project" title={project?.name}>
          <strong className="pane-project-name" style={{ color: project?.color, fontWeight: 700 }}>{formatProjectName(project?.name, uppercaseNames)}</strong>
        </span>
        <span className="pane-sep" aria-hidden="true">/</span>
        <span className="pane-account" style={{ color: taskAccount?.color }} title={taskAccount ? agentDisplayName(taskAccount) : disabledAccount ? agentDisplayName(disabledAccount) + " (disabled)" : "Connection removed"}>
          {taskAccount?.provider === "codex" ? <Code2 size={14} /> : <Terminal size={14} />}
          <span>{taskAccount ? agentDisplayName(taskAccount) : disabledAccount ? agentDisplayName(disabledAccount) + " (disabled)" : "Connection removed"}</span>
        </span>
        <span className="pane-sep" aria-hidden="true">/</span>
        {(task.schedule_id || task.options?.scheduled) && <span title="Created by a scheduled task"><CalendarClock size={14} aria-label="Scheduled task" /></span>}
        <h1 className="pane-thread-title">{isPrivate ? (task.title || PRIVATE_THREAD_TITLE) : <ThreadTitle key={task.id} title={task.title} onRename={onRename} editRequest={renameRequest} />}</h1>
        {isPrivate && <TooltipProvider><Tooltip>
          <TooltipTrigger asChild><Badge variant="outline" tabIndex={0} className="pane-private-badge"><EyeOff size={12} aria-hidden="true" />Private</Badge></TooltipTrigger>
          <TooltipContent>{PRIVATE_THREAD_HINT}</TooltipContent>
        </Tooltip></TooltipProvider>}
        <div className="conversation-header-actions">
          {attention && <span className="conversation-header-status" role="status">{attention}</span>}
          {retained && !snapshotError && <span className="conversation-header-status" role="status">Updating…</span>}
          {native && chiefHistory && <ChiefHistoryButton name={chiefHistory.name} onOpen={chiefHistory.onOpen} />}
          {native && (dashboardCall ? <Button type="button" variant="ghost" size="icon" className="composer-call call-start" data-active={dashboardCall.active}
            aria-label={dashboardCall.active ? "Return to call" : "Start voice call"}
            disabled={!dashboardCall.active && !canStartCall} onClick={dashboardCall.open}><Phone size={18}/></Button>
            : <Button type="button" variant="ghost" size="icon" className="composer-call call-start" data-active={!!shownCall?.snapshot.active}
              aria-label={shownCall?.snapshot.active ? "End voice call" : "Start voice call"} title={shownCall?.snapshot.active ? "End voice call" : activeVoiceThread ? "A voice call is already running" : "Start a hands-free voice call"}
              disabled={!shownCall?.snapshot.active && !canStartCall} onClick={shownCall?.snapshot.active ? shownCall.end : onStartCall}><Phone size={18}/></Button>)}
          {canShowAndTell(native) && !isPrivate && <ShowAndTellButton origin={{ thread: task.id, project: task.project }}/>}
          {canToggleSplit && !overlay && <SplitToggle split={split} onToggle={onToggleSplit} />}
          {task.deleted_at == null && !isPrivate && <PinControl className="header-pin" iconSize={18} pinned={!!task.pinned} disabled={working} onToggle={pinned => void changeThread(task.id, pinned ? "pin" : "unpin")} />}
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button variant="ghost" size="icon" aria-label="Thread actions" title="Thread actions"><Ellipsis size={18} /></Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" onCloseAutoFocus={e => { if (renameChosen.current) { e.preventDefault(); renameChosen.current = false; } }}>
              <DropdownMenuLabel className="thread-menu-label">{taskAccount ? agentDisplayName(taskAccount) : disabledAccount ? agentDisplayName(disabledAccount) + " (disabled)" : "Connection removed"}</DropdownMenuLabel>
              {native && <BrowserToggle />}
              {native && terminalCwd && <DropdownMenuItem onSelect={terminalPanel.toggle}><SquareTerminal size={14} />{terminalOpen ? "Hide terminal" : "Show terminal"}<DropdownMenuShortcut>Ctrl+`</DropdownMenuShortcut></DropdownMenuItem>}
              {overlay?.onOpenAsPage && !isPrivate && <DropdownMenuItem onSelect={overlay.onOpenAsPage}><Maximize2 size={14} />Open as page</DropdownMenuItem>}
              {overlay?.onOpenInWindow && !isPrivate && <DropdownMenuItem onSelect={overlay.onOpenInWindow}><AppWindow size={14} />Open in new window</DropdownMenuItem>}
              {!task.pending && ["failed", "done"].includes(task.status) && <DropdownMenuItem onSelect={() => void changeThread(task.id, "clear_status")}><CheckCheck size={14} />Clear status</DropdownMenuItem>}
              {native && !standalone && !overlay && !isPrivate && <DropdownMenuItem onSelect={onPopOut}><AppWindow size={14} aria-hidden="true" />Open in New Window</DropdownMenuItem>}
              {task.deleted_at == null && !isPrivate && <DropdownMenuItem onSelect={() => void changeThread(task.id, task.pinned ? "unpin" : "pin")}><PinIcon pinned={!!task.pinned} size={14} />{task.pinned ? "Unpin thread" : "Pin to project"}</DropdownMenuItem>}
              {!isPrivate && <DropdownMenuItem onSelect={() => { renameChosen.current = true; setRenameRequest(n => n + 1); }}><Pencil size={14} aria-hidden="true" />Rename<DropdownMenuShortcut>F2</DropdownMenuShortcut></DropdownMenuItem>}
              {!standalone && !isPrivate && <DropdownMenuItem onSelect={()=>setScheduleOpen(true)}><CalendarClock size={14} aria-hidden="true" />Schedule recurring task…</DropdownMenuItem>}
              {!standalone && !isPrivate && <DropdownMenuItem onSelect={onFork}><GitFork size={14} aria-hidden="true" />Fork thread<DropdownMenuShortcut>⌘⇧F</DropdownMenuShortcut></DropdownMenuItem>}
              {!task.deleted_at && !isPrivate && <DropdownMenuItem
                disabled={working || !native || (task.archived ? !capabilities.change : !capabilities.archive || busy(task))}
                onSelect={() => void changeThread(task.id, task.archived ? "unarchive" : "archive")}
              >{task.archived ? <ArchiveRestore size={14} aria-hidden="true" /> : <Archive size={14} aria-hidden="true" />}{task.archived ? "Unarchive" : "Archive"}</DropdownMenuItem>}
              {task.deleted_at == null && !isPrivate && <DropdownMenuItem variant="destructive" disabled={working || !native || !capabilities.delete} onSelect={onDelete}><Trash2 size={14} aria-hidden="true" />Delete…</DropdownMenuItem>}
              {isPrivate && onDiscardPrivate && <DropdownMenuItem variant="destructive" disabled={!native} onSelect={() => { onDiscardPrivate(); (overlay ? overlay.onClose : onClose)(); }}><Trash2 size={14} aria-hidden="true" />Discard private thread</DropdownMenuItem>}
              {!isPrivate && onNewPrivateThread && <DropdownMenuItem disabled={!native} onSelect={onNewPrivateThread}><EyeOff size={14} aria-hidden="true" />New private thread</DropdownMenuItem>}
              {!overlay && <DropdownMenuSeparator />}
              {!overlay && <DropdownMenuItem onSelect={onClose}><X size={14} aria-hidden="true" />{standalone ? "Close window" : split ? `Close ${side} pane` : "Close conversation"}</DropdownMenuItem>}
            </DropdownMenuContent>
          </DropdownMenu>
          {overlay && <TooltipProvider>
            <Tooltip><TooltipTrigger asChild><Button type="button" variant="ghost" size="icon" aria-label="Close" onClick={overlay.onClose}><X size={18} aria-hidden="true" /></Button></TooltipTrigger><TooltipContent>Close</TooltipContent></Tooltip>
          </TooltipProvider>}
        </div>
      </div>
      {(task.working_dir || task.deleted_at != null || task.archived) && <div className="detail-heading">
        <div className="detail-meta">
          {task.working_dir && <span title={task.working_dir}>Worktree</span>}
          {task.working_dir && !busy(task) && task.status !== "archived" && <Button size="sm" variant="ghost" onClick={() => void action(async () => { await invoke("remove_worktree", { session: task.id }); await refresh(); })}>Remove clean worktree</Button>}
          {task.deleted_at != null ? <Button size="sm" variant="outline" disabled={working || !native || !!db.host_update_pending} onClick={() => void changeThread(task.id, "restore")}>Restore thread</Button>
            : task.archived && <Button size="sm" variant="outline" disabled={working || !native || !!db.host_update_pending} onClick={() => void changeThread(task.id, "unarchive")}>Unarchive</Button>}
        </div>
      </div>}
      <div className="chat-surface">
        <ThreadHandoffCard threadId={task.id} handoffs={db.vault_handoffs} disabled={!native || !!db.host_update_pending} />
        <div className="chat-transcript-viewport">
        <ScrollArea className="min-h-0 flex-1" viewportRef={transcript} viewportProps={{ className: "chat-transcript", role: "region", "aria-label": "Conversation messages" }}>
          <ThreadLinksProvider threads={db.sessions} projects={db.projects} onOpen={onOpenThread} setPinned={(id, pinned) => void changeThread(id, pinned ? "pin" : "unpin")} modelLabel={linkedThreadModel} modelParts={linkedThreadModelParts} boards={boardLinks?.boards} onOpenBoard={boardLinks?.onOpen}>
          {history.hasOlder && <Button type="button" variant="ghost" size="sm" className="transcript-load-older" disabled={loadingOlder} aria-busy={loadingOlder} onClick={() => void pager.load()}>{loadingOlder ? "Loading older messages…" : history.error ? `Could not load older messages: ${history.error}. Try again` : "Load older messages"}</Button>}
          <ThreadTranscript masterChief={project?.kind === "commander"} threadId={task.id} dismissedCallbacks={task.dismissed_callbacks} onDismissCallbacks={native ? async ids => { await invoke("dismiss_callbacks", { thread: task.id, ids }); } : undefined} fetchMessage={threadMessageFetcher(task.id)} onQuote={native ? quoteMessage : undefined} agentName={taskAccount ? agentDisplayName(taskAccount) : undefined} googleCommand={desktopGmailCardsCommand} readToolText={(message, offset, hash) => invoke("tool_text", { thread: task.id, message, offset, hash })} readGeneratedFile={(href, offset, length) => invoke("generated_file", { thread: task.id, href, offset, length })} resolveLocalPage={href => invoke("preview_file_url", { thread: task.id, href })} messages={history.messages} tasks={task.tasks} onStopTask={stopTaskHandler} active={busy(task)} renderAttachment={file => <AttachmentLabel file={file}/>} renderAttachmentImage={(file, alt, compact) => <AttachmentLabel file={file} inline={{ alt, compact }}/>}>
          {transcriptMissing && <p className="native-empty" role={transcriptStuck || snapshotError ? "alert" : "status"}>
            {snapshotError ? `Couldn't load this conversation: ${snapshotError}` : transcriptStuck ? "This conversation did not load. Reopen the thread; if it stays empty, restart Freddai." : "Loading conversation…"}
            {(snapshotError || transcriptStuck) && native && <Button type="button" size="sm" variant="outline" onClick={() => { void refresh().catch(() => {}); }}>Retry</Button>}
          </p>}
          {retained && snapshotError && <p className="transcript-refresh-error" role="alert">Couldn't refresh. Showing the last loaded messages. <Button type="button" size="sm" variant="ghost" onClick={() => { void refresh().catch(() => {}); }}>Retry</Button></p>}
          {task.transcriptLoaded === true && shownMessages === 0 && (task.summary?.message_count ?? 0) === 0 && !busy(task) && !task.error && <p className="native-empty" role="status">No messages yet.</p>}
          {!task.error && task.dismissed_error && task.status === "done" && <p className="dismissed-error" data-testid="dismissed-error">Dismissed error: {task.dismissed_error}</p>}
          {(task.error || task.status === "interrupted") && (
            <ThreadError error={task.error || "This turn was interrupted."} onOpenAccounts={standalone ? undefined : openAccounts}
              account={taskAccount ? { id: taskAccount.id, provider: taskAccount.provider, name: taskAccount.name } : undefined}
              retrying={pendingFor(task.id) === "resume"}
              onRetry={capabilities.resume ? () => void action(() => runPending(task.id, "resume", async () => { await resumeThread(task); await refresh(); })) : undefined}
              />
          )}
          {task.status === "failed" && !task.archived && task.deleted_at == null && <FailedTurnRecovery key={task.id} messages={task.messages} error={task.error}
            options={db.accounts.map(a => ({ id: a.id, label: agentDisplayName(a), account: a }))}
            initialAgent={selection.agent || task.account} initialSelection={selection} native={native}
            failedOn={`${taskAccount ? agentDisplayName(taskAccount) : "Removed connection"} · ${levelName(task.options?.model || "")}`}
            disabled={!native || working} modelConfiguration={db.preferences.model_configuration}
            onRetry={(message, choice) => {
              // Same state the composer's picker writes, so the composer reflects the change; the send uses the pick directly (state is not updated yet).
              const changed = choice.agent !== selection.agent || choice.model !== selection.model || choice.effort !== selection.effort || choice.speed !== selection.speed;
              if (changed) onSelection(choice);
              return onSendText(message.text, message.attachments, changed ? choice : undefined, { retryFailed: true }).then(() => {});
            }}
            onDismiss={() => changeThread(task.id, "dismiss_failure")}
            onResend={async (message, choice, requestId) => {
              const id = await invoke<string>("launch", { project: task.project, account: choice.agent, prompt: message.text, existing: null,
                options: { model: choice.model || null, effort: choice.effort === "default" ? null : choice.effort, speed: choice.speed || null,
                  permission_mode: permission, attachments: (message.attachments || []).map(file => file.id), request_id: requestId } });
              await refresh(); onOpenThread(id);
            }}/>}
          <CommanderTrailingContext.Consumer>{trailing => trailing}</CommanderTrailingContext.Consumer>
          {task.pending && <ThreadPendingRequest threadId={task.id} pending={task.pending} provider={taskAccount?.provider || "codex"} onRespond={(allow, answers, scope) => onRespondPending(task, allow, answers, scope)} />}
          {!callShowsProgress && <ConversationActivity thread={task} pending={pendingFor(task.id)}
            onStop={capabilities.stop ? () => void action(() => runPending(task.id, "stop", async () => { await invoke("stop", { session: task.id }); await refresh(); })) : undefined}
            onResume={capabilities.resume ? () => void action(() => runPending(task.id, "resume", async () => { await resumeThread(task); await refresh(); })) : undefined}
            disabled={working || !native} />}
          </ThreadTranscript>
          </ThreadLinksProvider>
        </ScrollArea>
        {showLatest && <Button
          type="button"
          size="icon"
          variant="outline"
          className="jump-to-latest"
          aria-label="Scroll to latest message"
          title="Scroll to latest message"
          onClick={() => {
            const el = transcript.current;
            if (el) el.scrollTop = el.scrollHeight;
            setShowLatest(false);
            transcript.current?.focus({ preventScroll: true });
          }}
        ><ArrowDown size={18}/></Button>}
        </div>
        <TodoPanel key={`todos-${task.id}`} messages={task.messages} active={busy(task)}/>
        {/* Master Chief and project managers manage their own context automatically: no ring, no Compact button (typed /compact still works). */}
        {!(project && isChiefProject(project)) && <ConversationUsage key={task.id} usage={task.usage} onCompact={taskAccount && (taskAccount.provider === "codex" || taskAccount.provider === "claude") ? () => void onSendText("/compact").catch(e => void action(async () => { throw e; })) : undefined} compactDisabled={working || busy(task) || !task.provider_id}/>}
        {taskQueue && <UsageNotice key={`notice:${taskQueue.session}`} text={taskQueue.notice} />}
        {taskQueue && <MessageQueue queue={taskQueue} active={busy(task)} disabled={working} canSteer={!!sendAccount} accounts={db.accounts.map(a => ({ id: a.id, label: agentDisplayName(a) }))} onAction={onQueueAction} onMove={onQueueMove}/>}
        {shownCall
          ? <CallStage variant="composer" modelPicker={<ComposerAgentPicker key={task.id} {...agentPicker}/>} call={shownCall.controller} snapshot={shownCall.snapshot} agentBusy={busy(task)} onEnd={shownCall.end} onMinimise={() => {}} agentName={taskAccount ? agentDisplayName(taskAccount) : "Agent"} avatar={null} focus={project && isChiefProject(project) ? { focus: chiefCallFocus.focus, locked: shownCall.snapshot.focusLocked ?? null, unavailable: !!chiefCallFocus.error } : undefined}/>
          : dashboardCall?.active ? <>
            {(attachments.length > 0 || staging > 0 || dropActive) && <div className="call-attachments" data-testid="call-attachments" data-drop-active={dropActive || undefined}>
              {dropActive && <span className="call-attachments-hint">Drop to attach to the call</span>}
              {fileChips(attachments, onAttachments, staging)}
            </div>}
            <div className="call-composer-slot" ref={dashboardCall.slotRef}/>
          </> : <>
        <ReplyComposer threadId={task.id} dropActive={dropActive} dropCount={dropCount} onSend={steer => { noteSend(document.activeElement?.closest("form") ? document.activeElement : document.getElementById("thread-composer"), { voice: consumeVoice(task.id) }); void onSend(undefined, steer); }}
          beforeInput={<>{quote && <QuoteChip quote={quote} agentName={taskAccount ? agentDisplayName(taskAccount) : undefined} onDismiss={onClearQuote} />}{fileChips(attachments, onAttachments, staging)}</>}
          input={{ id: focused ? "thread-composer" : undefined, inputRef: replyInput, "aria-label": "Message agent", onPasteFiles, placeholder: busy(task) ? "Draft your next message…" : "Message your agent…" }}
          afterInput={<VoiceNotice target={focused} />}
          tools={<>
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="composer-attach"
              aria-label="Attach files"
              title="Attach files (⌘ ⇧ U)"
              onClick={onAttach}
              disabled={!native}
            >
              <Plus size={20} />
            </Button>
            <PermissionSelect provider={sendAccount?.provider} value={permission} held={permissionHeld} onChange={onPermission} disabled={working || (task.status === "archived" || !!task.archived || task.deleted_at != null)}/>
            <span className="composer-spacer"/>
            {attachments.length > 0 && <span className="sr-only" role="status">{`${attachments.length} file${attachments.length === 1 ? "" : "s"} attached`}</span>}
            <ComposerAgentPicker key={task.id} {...agentPicker} disabled={working || (task.status === "archived" || !!task.archived || task.deleted_at != null)}/>
            {pendingFor(task.id) === "stop"
              ? <Button type="button" size="icon" variant="outline" aria-label="Stopping…" title="Stopping…" aria-busy="true" disabled><Loader2 size={14} className="activity-spin" aria-hidden="true"/></Button>
              : busy(task) && <Button type="button" size="icon" variant="outline" aria-label="Stop current turn and pause queue" disabled={working} onClick={() => void action(() => runPending(task.id, "stop", async () => { await invoke("stop", { session: task.id }); await refresh(); }))}><Square size={14}/></Button>}
            <SendOrMicButton
              threadId={task.id}
              hasAttachments={attachments.length > 0}
              focused={focused}
              onDictate={(text, button) => {
                updateDraft(task.id, previous => joinDictation(previous, text)); markVoice(task.id);
                const box = button.closest("form")?.querySelector("textarea");
                setTimeout(() => focusEnd(box), 0);
              }}
              label={busy(task) ? "Queue message" : "Send message"}
              blocked={
                !native || !sendAccount ||
                !!staging || working ||
                // A replacement for a removed connection needs no provider session: the transcript is handed over to it.
                (!replacementAccount && !busy(task) && !task.provider_id && !task.agent_history?.length) || (task.status === "archived" || !!task.archived || task.deleted_at != null)
              }
            /></>}
        />
        <p className={sendAccount ? "chat-composer-hint sr-only" : "chat-composer-hint"}>
          {sendAccount
            ? "Enter to send · while working, Freddy decides to queue, steer or interrupt · ⌘ Enter to steer"
            : disabledAccount ? "Account disabled. Enable it in Settings → Agents & accounts or choose another connection." : "This connection was removed. Choose another connection to continue here, or fork the thread."}
        </p>
        </>}
      </div>
      {native && terminalCwd && terminalOpen && (!split || focused) && <TerminalPanel cwd={terminalCwd} />}
      </DesktopPreviewProvider>
      </BrowserWorkspace>
    </section>
  );
}
function EmptyPane({ side, focused, canToggleSplit, onFocus, onClose, onToggleSplit }: {
  side: SplitSide; focused: boolean; canToggleSplit: boolean;
  onFocus: () => void; onClose: () => void; onToggleSplit: () => void;
}) {
  return (
    <section
      className={`thread-detail split-pane${focused ? " split-pane-focused" : ""}`}
      aria-label={`Conversation, ${side} pane`}
      onFocusCapture={onFocus}
      onPointerDownCapture={onFocus}
    >
      <div className="pane-title" aria-current={focused ? "true" : undefined}>
        <span>No thread open</span>
        <div className="conversation-header-actions">
          {canToggleSplit && <SplitToggle split onToggle={onToggleSplit} />}
          <Button variant="ghost" size="icon" aria-label={`Close ${side} pane`} onClick={onClose}><X size={14} /></Button>
        </div>
      </div>
      <div className="native-empty">
        <MascotHero line="Pick a thread and I'll keep you company." />
        <Columns2 size={24} />
        <h2>Select a thread from the list</h2>
        <p>It opens in the highlighted pane.</p>
      </div>
    </section>
  );
}
installDesktopNavTimingSink(); // once at startup; lines land in native.log
/** Tells the host whether the user chose this agent: a choice is always kept, a default may be moved off an agent low on usage. */
const agentChoice = (byHand: boolean): Pick<LaunchOptions, "agent_manual" | "auto_agent"> => byHand ? { agent_manual: true } : { auto_agent: true };
export function DesktopApp() {
  return <DesktopWorkspace />;
}

function DesktopWorkspace() {
  // Lets CSS pause every animation while the window is hidden (see desktop.css).
  useEffect(() => {
    const root = document.documentElement;
    const sync = () => { if (document.hidden) root.dataset.hidden = "true"; else delete root.dataset.hidden; };
    sync();
    document.addEventListener("visibilitychange", sync);
    return () => { document.removeEventListener("visibilitychange", sync); delete root.dataset.hidden; };
  }, []);
  const [globalSearchOpen, setGlobalSearchOpen] = useState(false);
  const native = isTauri();
  const satellite = useSatelliteMode() === true;
  const [hostBrowserOpen, setHostBrowserOpen] = useState(false);
  const navigationRevision = useRef(0);
  useNativeDragRegions();
  const [windowThread] = useState(() => native ? new URLSearchParams(window.location.search).get("thread") || "" : "");
  // Tauri's injected drag script swallows a rejected `start_dragging` (e.g. an ACL denial); surface it for the standalone thread window.
  useEffect(() => {
    if (!windowThread) return;
    const onRejection = (event: PromiseRejectionEvent) => {
      const message = String((event.reason as { message?: unknown } | null)?.message ?? event.reason);
      if (!message.includes("start_dragging")) return;
      console.error(JSON.stringify({ event: "desktop.thread_window_drag_failed", thread: windowThread, message }));
      setError(`Window drag was refused: ${message}`);
    };
    window.addEventListener("unhandledrejection", onRejection);
    return () => window.removeEventListener("unhandledrejection", onRejection);
  }, [windowThread]);
  const { theme, setTheme, saved: themeSaved, systemAppearance } = useTheme();
  const fontSizes = useFontSizes();
  const bubble = useBubbleColor();
  const [snapshot, setDb] = useState<Database>(empty),
    [error, setError] = useState(""),
    storageUpgrade = useStorageUpgrade(native),
    storageStart = useStorageStartFailure(native),
    [notice, setNotice] = useState(""),
    [view, setView] = useNavigationState<SplitView>(() => windowThread ? { split: false, left: windowThread, right: "", focus: "left" } : restoreSplitView(readPreference<Partial<SplitPreference> | null>("freddai.split", null)), navigationRevision);
  // The focused pane's thread is "the selected thread"; selecting routes through the split-view state.
  const selected = focusedThread(view), secondary = otherThread(view);
  const [scheduleView, setScheduleView] = useNavigationState<{project: string; id?: string} | null>(null, navigationRevision);
  const [scheduleProjects, setScheduleProjects] = useState<string[]>([]);
  // Opening a thread from any list moves focus to its composer (after the click's own focus settles); narrow layouts skip it so the on-screen keyboard stays down.
  const setSelected = (id: string) => { if (windowThread) return; setScheduleView(null); setView(current => selectThread(current, id)); if (id && !narrowRef.current) setTimeout(() => composer.current?.focus(), 0); };
  const selectScheduleRun = (id: string) => setView(current => selectThread(current, id));
  // Thread opened in the right-hand sheet over the current page; the page underneath is never navigated.
  const [threadSheet, setThreadSheet] = useNavigationState<string | null>(null, navigationRevision);
  const narrow = useNarrow();
  const narrowRef = useRef(narrow); narrowRef.current = narrow;
  const splitActive = view.split && !narrow;
  useEffect(() => { if (!windowThread) localStorage.setItem("freddai.split", JSON.stringify(splitPreference(view))); }, [view.split, view.right, windowThread]);
  // Non-thread main pane (git history). Cleared whenever a thread or the new-thread pane is chosen.
  const [pane, setPane] = useNavigationState<PaneSelection>(null, navigationRevision);
  useEffect(() => { if (selected) setPane(null); }, [selected]);
  // Every in-flight launch that is previewed in the UI, keyed by its requestId. Several can overlap: starting one never waits for another.
  const [launches, setLaunches] = useState<Record<string, Session>>({});
  // The composer's own request id (a fresh one per opened composer). Held in state so the composer re-renders when it changes.
  const draftRequest = useRef(crypto.randomUUID());
  const [composerRequest, setComposerRequest] = useState(draftRequest.current);
  /** The launch the open composer started (input disabled, preview shown); other cards' launches never block it. */
  const launching: Session | null = launches[composerRequest] ?? null;
  const launchList = Object.values(launches);
  const anyLaunching = launchList.length > 0;
  // Home hub is the landing view; it yields to any thread, new-thread draft or git pane the user opens.
  const [home, setHome] = useNavigationState(!windowThread, navigationRevision);
  const [commanderOpen, setCommanderOpen] = useState(false);
  /** The managed project whose manager ("Master Chief for this project") fills the main area; never together with commanderOpen. */
  const [managerOpen, setManagerOpen] = useState<string | null>(null);
  /** Dashboard view (By project, Overview, Scout), owned here so every former "open Scout" path can select the Scout tab. Persisted in localStorage. */
  const [studioView, setStudioView] = useStudioView();
  // Boards (agent-authored HTML documents). The list is polled while the app is open so the dashboard chips stay current; hidden when the host predates Boards.
  const boardsState = useBoards(native ? desktopBoardsClient : undefined, { active: true });
  const boardsAvailable = native && !boardsState.unavailable;
  /** Shows the Boards hub or one board in the detail pane, like the Git history pane. */
  function openBoardsPane(next: { filter?: import("../boards/BoardsHub").BoardsFilter; boardId?: string | null; hub?: boolean } = {}) {
    setDialog(null); setScheduleView(null);
    setPane({ kind: "boards", filter: next.filter, boardId: next.boardId ?? null, hub: next.hub ?? !next.boardId, returnHome: homeActive });
  }
  /** A Board (or the Boards hub) slid in over the dashboard in the thread sheet's component; the dashboard under it stays mounted. */
  const [boardSheet, setBoardSheet] = useNavigationState<{ filter?: import("../boards/BoardsHub").BoardsFilter; boardId: string | null; hub: boolean } | null>(null, navigationRevision);
  /** Bumped when a thread is opened from a board sheet while a thread sheet already exists: remounting puts the thread above the board sheet. */
  const [threadSheetEpoch, setThreadSheetEpoch] = useState(0);
  /** Threads the sheet moved away from by a link clicked inside it (oldest first); the Back button walks it. Reset whenever the sheet is opened from elsewhere or closes. */
  const [sheetTrail, setSheetTrail] = useState<string[]>([]);
  useEffect(() => { if (!threadSheet) setSheetTrail([]); }, [threadSheet]);
  const [boardSheetEpoch, setBoardSheetEpoch] = useState(0);
  const boardSheetOpener = useRef<HTMLElement | null>(null);
  /** Project settings slid in over the dashboard (project id) in the thread sheet's component; the dashboard under it stays mounted. */
  const [projectSheet, setProjectSheet] = useNavigationState<string | null>(null, navigationRevision);
  const [projectSheetEpoch, setProjectSheetEpoch] = useState(0);
  const projectSheetOpener = useRef<HTMLElement | null>(null);
  const lastActivated = useRef<HTMLElement | null>(null);
  // WebKit does not focus a button on click, so the opener is the last clicked control (captured before React's own handlers run), else the focused element.
  useEffect(() => {
    const remember = (e: Event) => { lastActivated.current = e.target instanceof Element ? e.target.closest<HTMLElement>("button, a[href], [role='button']") : null; };
    document.addEventListener("click", remember, true);
    return () => document.removeEventListener("click", remember, true);
  }, []);
  function openBoardSheet(next: { filter?: import("../boards/BoardsHub").BoardsFilter; boardId?: string | null; hub?: boolean } = {}) {
    const active = document.activeElement;
    boardSheetOpener.current = lastActivated.current?.isConnected ? lastActivated.current : active instanceof HTMLElement && active !== document.body ? active : null;
    setBoardSheetEpoch(n => n + 1);
    setBoardSheet({ filter: next.filter, boardId: next.boardId ?? null, hub: next.hub ?? !next.boardId });
  }
  function openProjectSheet(project: Project) {
    const active = document.activeElement;
    projectSheetOpener.current = lastActivated.current?.isConnected ? lastActivated.current : active instanceof HTMLElement && active !== document.body ? active : null;
    setServerFieldError(null);
    setServerDraft(devServerDraft(project.dev_server));
    setEditing(project);
    setProjectSheetEpoch(n => n + 1);
    setProjectSheet(project.id);
  }
  const boardSheetLinks = useMemo<ThreadLinks>(() => ({
    openThread: id => openThreadRef.current(id), threadInfo: () => undefined,
    openBoard: id => setBoardSheet(old => old ? { ...old, boardId: id } : { boardId: id, hub: false }),
    boardInfo: id => { const p = boardsState.boards.find(x => x.id === id); return p && { title: p.title, status: p.status }; },
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }), [boardsState.boards]);
  const openThreadRef = useRef<(id: string) => void>(() => {});
  const boardsSurfaceTitle = (filter?: import("../boards/BoardsHub").BoardsFilter) => filter ? `Boards · ${boardsState.boards.find(pg => pg.scope.kind === filter.kind && "id" in pg.scope && pg.scope.id === filter.id)?.scopeLabel ?? db.projects.find(pr => pr.id === filter.id)?.name ?? "filtered"}` : "Boards";
  const boardsLinks = useMemo<ThreadLinks>(() => ({
    openThread: id => openThreadAsPage(id), threadInfo: () => undefined,
    openBoard: id => setPane(old => old?.kind === "boards" ? { ...old, boardId: id } : { kind: "boards", boardId: id, hub: false }),
    boardInfo: id => { const p = boardsState.boards.find(x => x.id === id); return p && { title: p.title, status: p.status }; },
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }), [boardsState.boards]);
  /** Threads Scout is watching (its triage, suggestion and discovery runs): their transcripts are loaded while it runs. */
  const [scoutThreads, setScoutThreads] = useState<string[]>([]);
  const commanderThread = useRef("");
  const lastSelected = useRef(selected);
  useEffect(() => { if (selected && selected !== lastSelected.current) setHome(false); lastSelected.current = selected; }, [selected]);
  useEffect(() => { if (pane) setHome(false); }, [pane]);
  // Every "open this thread" entry point (lists, search, toasts, links) opens the sheet; "Open as page" is the explicit navigation.
  function openThread(id: string) { openThreadFrom(id); }
  /** `fromSheet` is the thread the sheet is showing when the link was clicked inside it; it becomes the sheet's back trail. */
  function openThreadFrom(id: string, fromSheet?: string) {
    if (!id || id.startsWith("pending:")) return;
    // A detached window is pinned to its own thread: it is already on screen, so only focus it (closing a sheet that sits over it); any other thread opens in the sheet.
    if (windowThread && id === windowThread) {
      console.debug("[thread-sheet] open (window's own thread)", { id, threadSheet });
      setThreadSheet(null); setSheetTrail([]); setTimeout(() => composer.current?.focus(), 0); return;
    }
    if (fromSheet && id === fromSheet) return;
    // Already on screen as a page (either split pane): move focus to its composer instead of stacking a second live pane in a sheet.
    const onPage = openThreads(splitActive ? view : { ...view, split: false, left: selected }).includes(id);
    if (onPage && !home && !commanderOpen && !managerOpen && !scheduleView && !pane) { setSelected(id); return; }
    console.debug("[thread-sheet] open", { id, selected, home, dialog, pane, scheduleView: !!scheduleView, commanderOpen, managerOpen, threadSheet });
    // The New-thread draft stays under the sheet (Escape returns to it); only overlay dialogs (settings etc.) are dismissed.
    setDialog(d => d === "new" ? d : null);
    // Never leave the layout empty under a sheet: with no page of its own, the dashboard is the page.
    if (!narrow && !selected && dialog !== "new" && !home && !pane && !scheduleView && !commanderOpen && !managerOpen) setHome(true);
    if (boardSheet && threadSheet) setThreadSheetEpoch(n => n + 1);
    setSheetTrail(trail => fromSheet ? [...trail.filter(t => t !== id && t !== fromSheet), fromSheet] : id === threadSheet ? trail : []);
    setThreadSheet(id);
  }
  openThreadRef.current = openThread;
  function openThreadAsPage(id: string) {
    setThreadSheet(null); setBoardSheet(null); setProjectSheet(null); setPane(null); setDialog(null); setHome(false); setSelected(id);
  }
  const [outgoing, setOutgoing] = useState<OutgoingReply[]>([]);
  // Stable identities: these are rebuilt only when the snapshot, pending sends or launch actually change.
  const [threadPins, setThreadPin] = useThreadPins();
  const visibleSnapshot = useMemo(() => ({ ...snapshot, queues: previewQueues(snapshot.queues, unconfirmedReplies(outgoing, snapshot.sessions, snapshot.queues)), sessions: previewReplies(snapshot.sessions, unconfirmedReplies(outgoing, snapshot.sessions, snapshot.queues)).map(t => Object.hasOwn(threadPins, t.id) ? { ...t, pinned: threadPins[t.id] } : t) }), [snapshot, outgoing, JSON.stringify(threadPins)]);
  const misclassWarned = useRef(new Set<string>());
  useEffect(() => {
    // A reply classified as an immediate send ("bubble") that the host holds in its queue was misclassified.
    for (const reply of outgoing) {
      if (reply.queued || misclassWarned.current.has(reply.message.id)) continue;
      const queue = snapshot.queues?.find(q => q.session === reply.thread);
      const queueIndex = queue?.messages.findIndex(m => m.id === reply.message.id) ?? -1;
      if (!queue || queueIndex < 0) continue;
      misclassWarned.current.add(reply.message.id);
      const t = snapshot.sessions.find(x => x.id === reply.thread);
      logMisclassified({ env: "desktop", thread: reply.thread, id: reply.message.id, disposition: "bubble", status: t?.status, queued: queue.messages.length, queuePaused: queue.paused, queueIndex, queueLength: queue.messages.length, unreflectedLocal: unconfirmedReplies(outgoing, snapshot.sessions, snapshot.queues).filter(r => r.thread === reply.thread && r.message.id !== reply.message.id).length });
    }
    setOutgoing(old => old.length ? unconfirmedReplies(old, snapshot.sessions, snapshot.queues) : old);
  }, [snapshot]);
  // Keep the launch visible even when an older in-flight snapshot arrives.
  const allAccountsDb = useMemo(() => {
    const missing = Object.values(launches).filter(l => l.id !== "pending-launch" && !visibleSnapshot.sessions.some(t => t.id === l.id));
    return missing.length ? { ...visibleSnapshot, sessions: [...missing, ...visibleSnapshot.sessions] } : visibleSnapshot;
  }, [visibleSnapshot, launches]);
  // Keep saved references intact. Only account management gets the full list.
  const accountLists = useMemo(() => ({
    accounts: allAccountsDb.accounts.filter(a => !a.disabled),
    disabledAccounts: allAccountsDb.accounts.filter(a => a.disabled),
  }), [allAccountsDb.accounts]);
  const db = useMemo(() => ({ ...allAccountsDb, ...accountLists }), [allAccountsDb, accountLists]);
  useAccountUsagePoller(db.accounts, native);
  // freddai://thread/<uuid> opened from outside the app: same openThread path as an in-app thread chip, applied once the first snapshot is in.
  const [snapshotLoaded, setSnapshotLoaded] = useState(false);
  // Boot timing (diagnostics only): started on the first render, 'content' once the first snapshot has been applied.
  const bootStarted = useRef(false);
  if (!bootStarted.current) { bootStarted.current = true; navStart("desktop.boot", "app"); }
  useEffect(() => {
    if (!snapshotLoaded) navState("desktop.boot", "app", "loading");
    else navState("desktop.boot", "app", "content", { source: "network", sessions: snapshot.sessions.length });
  }, [snapshotLoaded]); // eslint-disable-line react-hooks/exhaustive-deps
  // Last known content from disk (launch cache): shown before the first host snapshot, marked "Updating…". View layer only, never the raw snapshot.
  const [cachedView, setCachedView] = useState(false);
  useEffect(() => { if (cachedView) navState("desktop.boot", "app", "content", { source: "disk", sessions: snapshot.sessions.length }); }, [cachedView]); // eslint-disable-line react-hooks/exhaustive-deps
  useDeepLinks({
    enabled: native && !windowThread, ready: snapshotLoaded,
    onThread: id => {
      if (db.sessions.some(t => t.id === id && t.deleted_at == null)) openThread(id);
      else toast.error(THREAD_NOT_FOUND, { id: "deep-link", duration: 6000 });
    },
    onBoard: id => { boardLinkRetried.current = false; setPendingBoardLink(id); },
    onRejected: () => toast.error(LINK_NOT_VALID, { id: "deep-link", duration: 6000 }),
  });
  // freddai://board/<id>: held until the board list has loaded (cold start), then shown in the Boards pane like a board row click.
  const [pendingBoardLink, setPendingBoardLink] = useState<string | null>(null);
  const [boardLinkRecheck, setBoardLinkRecheck] = useState(0);
  const boardLinkRetried = useRef(false);
  useEffect(() => {
    if (!pendingBoardLink) return;
    const fail = (message: string, event: string, detail: Record<string, unknown> = {}) => {
      console.warn(JSON.stringify({ event, id: pendingBoardLink, ...detail }));
      setPendingBoardLink(null); toast.error(message, { id: "deep-link", duration: 6000 });
    };
    if (!native) { fail("Boards are not available here", "deep_link.board_unavailable"); return; }
    if (!boardsState.loaded) return;
    if (boardsState.unavailable) { fail("Boards are unavailable until Freddai finishes updating. Restart Freddai to see them.", "deep_link.board_host_unavailable"); return; }
    if (boardsState.boards.some(b => b.id === pendingBoardLink)) { setPendingBoardLink(null); openBoardsPane({ boardId: pendingBoardLink }); return; }
    if (!boardLinkRetried.current) {
      boardLinkRetried.current = true;
      void boardsState.reload().finally(() => setBoardLinkRecheck(n => n + 1));
      return;
    }
    if (boardsState.error) { fail(`Could not load boards: ${boardsState.error}`, "deep_link.board_list_failed", { error: boardsState.error }); return; }
    fail(BOARD_NOT_FOUND, "deep_link.board_not_found");
  }, [pendingBoardLink, native, boardsState.loaded, boardsState.unavailable, boardsState.boards, boardsState.error, boardLinkRecheck]); // eslint-disable-line react-hooks/exhaustive-deps
  // Scout threads (runs, skills) and quiet Scout-bucket poll threads stay out of lists (`hiddenFromDashboard`): a Scout thread that needs the user and a bucket poll that reported something stay listed.
  // `db.sessions` keeps every thread for lookups by id and the open thread view.
  // Project managers are hidden: their projects and their own conversation threads never reach a list. `db` keeps them for lookups by id
  // (the open manager thread, launches); everything that renders projects or threads uses `generalSessions` / `listDb` / `listProjects`.
  const managerIds = useMemo(() => managerProjectIds(db.projects), [db.projects]);
  const listProjects = useMemo(() => visibleProjects(db.projects), [db.projects]);
  // Private (incognito) threads stay in `db.sessions` so the open pane renders, but never reach a list, search or ping.
  const generalSessions = useMemo(() => db.sessions.filter(t => !t.private && !isHiddenScoutThread(t, db.schedules) && !isManagerThread(t, managerIds)), [db.sessions, db.schedules, managerIds]);
  // Threads a board's scheduled refresh started live under that board's Threads button, not in the thread lists. A run that needs the user or failed stays listed. Search and completion pings keep using `generalSessions`.
  // Quiet Scout-bucket poll threads (a cron schedule polling a bucket skill) are hidden here too, but stay in `generalSessions` for search and pings.
  const listSessions = useMemo(() => {
    const scheduleIds = boardScheduleIds(boardsState.boards);
    const waitingIds = boardThreadsNeedingYou(boardsState.boards);
    return generalSessions.filter(t => !hiddenFromDashboard(t, db.schedules) && !isHiddenBoardThread(t, scheduleIds, waitingIds));
  }, [generalSessions, db.schedules, boardsState.boards]);
  const listDb = useMemo(() => ({ ...db, projects: listProjects, sessions: db.sessions.filter(t => !t.private && !isManagerThread(t, managerIds)) }), [db, listProjects, managerIds]);
  /** Projects whose manager has a thread waiting for an answer (the Manager button's non-numeric dot). */
  const managersWaiting = useMemo(() => {
    const manages = new Map(db.projects.filter(isManagerProject).map(p => [p.id, p.manages ?? ""] as const));
    const out = new Set<string>();
    for (const t of db.sessions) {
      const managed = manages.get(t.project);
      if (managed && !t.deleted_at && !["archived", "deleted"].includes(t.status) && (t.status === "waiting" || !!t.pending)) out.add(managed);
    }
    return out;
  }, [db.projects, db.sessions]);
  // Only the main window runs the notification engine so each event is announced once.
  const isMainWindow = native && getCurrentWindow().label === "main";
  // Manager threads stay out of every list but still ask for approvals, so toasts, the details modal and notifications read this wider set.
  // Scout threads leave it only while they need nothing; one waiting on the user (or failed) is in it. Bucket poll threads stay in it as before.
  const approvalSessions = useMemo(() => db.sessions.filter(t => !isHiddenScoutThread(t, db.schedules)), [db.sessions, db.schedules]);
  // Master Chief thread this desktop is on a voice call with (set below once the call state exists); the host adds phone-companion calls.
  const [localChiefCallThread, setLocalChiefCallThread] = useState<string | null>(null);
  const inCallThreads = useCallPresenceThreads(localChiefCallThread);
  // Private threads still ask for approvals in their open pane, but never produce a notification.
  const notificationSessions = useMemo(() => approvalSessions.filter(t => !t.private), [approvalSessions]);
  const notifications = useNotificationEngine({ sessions: snapshotLoaded ? notificationSessions : EMPTY_SESSIONS, enabled: isMainWindow, activeThreadId: threadSheet ?? (home ? null : selected), inCallThreads });
  useEffect(() => {
    if (!scheduleView?.id || selected) return;
    const run = [...(db.schedules?.find(s=>s.id===scheduleView.id)?.runs || [])].reverse().find(r=>r.session && db.sessions.some(t=>t.id===r.session));
    if (run?.session) selectScheduleRun(run.session);
  }, [db.schedules, db.sessions, scheduleView?.id, selected]);
  useEffect(() => {
    setLaunches(current => {
      const keep = Object.entries(current).filter(([, l]) => !snapshot.sessions.some(t => t.id === l.id));
      return keep.length === Object.keys(current).length ? current : Object.fromEntries(keep);
    });
  }, [snapshot, launches]);
  const [dialog, setDialog] = useNavigationState<
      "new" | "accounts" | "usage" | "models" | "settings" | "threads" | "projects" | "crm" | "appearance" | "voice" | "mcp" | "agentconfig" | "skills" | "commander" | "background" | "companion" | "notifications" | "weblogins" | "project" | "help" | "schedules" | "import" | "google" | "scout" | "scoutmodel" | "updates" | "screengrab" | null
    >(null, navigationRevision),
    [filter, setFilter] = useState("all"),
    [projectFilter, setProjectFilter] = useState("all");
  usePerfProbe(() => ({ route: dialog ?? "main", selectedThread: selected ?? null }));
  // Focus-aware Master Chief calls: every window reports what IT shows (the Mac keeps the key window's), and the call reads the Mac-wide mirror.
  const [homeCreatedThread, setHomeCreatedThread] = useState<string | null>(null);
  const [homeSheetFocus, setHomeSheetFocus] = useState<{ project: string; thread: string | null } | null>(null);
  const visibleHomeSheet = home && !dialog && !boardSheet && !projectSheet ? homeSheetFocus : null;
  const focusThreadSheet = threadSheet ?? homeCreatedThread ?? visibleHomeSheet?.thread ?? null;
  const focusProjectSheet = projectSheet ?? visibleHomeSheet?.project ?? null;
  const windowFocus = useMemo(() => desktopWindowFocus({ sessions: db.sessions, projects: db.projects, view, splitActive, threadSheet: focusThreadSheet, home, commanderOpen, managerOpen, projectSheet: focusProjectSheet, boardSheet: !!boardSheet, pane, scheduleView: !!scheduleView, dialog }),
    [db.sessions, db.projects, view, splitActive, focusThreadSheet, home, commanderOpen, managerOpen, focusProjectSheet, boardSheet, pane, scheduleView, dialog]);
  const accountsEpoch = useMemo(() => db.accounts.map(a => a.id).sort().join("|"), [db.accounts]);
  useReportWindowFocus(windowFocus, native && snapshotLoaded, accountsEpoch);
  const macFocus = useMacCallFocus(native);
  const [workspaceFilter, setWorkspaceFilter] = usePreference("freddai.workspace", "all");
  const workspaces = db.preferences.workspaces || [];
  const activeWorkspace = workspaceFilter === "all" ? undefined : workspaces.find(w => w.id === workspaceFilter);
  const workspaceProjects = listProjects.filter(p => !activeWorkspace || activeWorkspace.projects.includes(p.id));
  useEffect(() => {
    if (projectFilter !== "all" && !workspaceProjects.some(p => p.id === projectFilter)) setProjectFilter("all");
  }, [projectFilter, workspaceProjects.map(p => p.id).join(",")]);
  const [savedProjectOrder, setSavedProjectOrder] = usePreference<string[]>("freddai.projectOrder", []);
  const projectOrderWrites = useRef(0), projectOrderVersion = useRef(0);
  useEffect(() => {
    if (!native) return;
    let live = true;
    const sync = () => {
      if (projectOrderWrites.current) return;
      const version = projectOrderVersion.current;
      void invoke<string[] | null>("load_project_order").then(order => {
      if (live && order && version === projectOrderVersion.current) setSavedProjectOrder(previous => JSON.stringify(previous) === JSON.stringify(order) ? previous : order);
    }).catch(e => { if (live) setError(String(e)); }); };
    sync();
    const timer = window.setInterval(() => { if (!document.hidden) sync(); }, 2000);
    const onVisible = () => { if (!document.hidden) sync(); };
    document.addEventListener("visibilitychange", onVisible);
    return () => { live = false; window.clearInterval(timer); document.removeEventListener("visibilitychange", onVisible); };
  }, [native]);
  const [projectDrag, setProjectDrag] = useState<{ id: string; target: string; after: boolean } | null>(null);
  const [collapsedProjects, setCollapsedProjects] = usePreference<string[]>("freddai.collapsedProjects", []);
  const [grouped, setGrouped] = usePreference("freddai.grouped", true),
    [hideRead, setHideRead] = usePreference("freddai.hideRead", true),
    [projectNameUppercase, setProjectNameUppercase] = usePreference("freddai.projectNameUppercase", false),
    showRoutineChief = useShowRoutineChief(),
    [storedNavView, setNavView] = usePreference<string>(THREAD_NAV_VIEW_KEY, "projects"),
    [recentPages, setRecentPages] = useState(0),
    [recentFinishedPref, setRecentFinished] = usePreference<number>("freddai.recentFinished", RECENT_FINISHED_DEFAULT),
    [readOverlay, setReadOverlay] = useState<Record<string, number>>({}),
    [olderPages, setOlderPages] = useState<Record<string, number>>({});
  // Publish only sidebar presentation settings; migrate existing local preferences on launch.
  const threadListSave = useRef(Promise.resolve<unknown>(undefined));
  useEffect(() => {
    if (!native) return;
    const thread_list = { projectOrder: savedProjectOrder, grouped, hideRead, projectNameUppercase, showRoutineChiefUpdates: showRoutineChief, recentFinished: sanitizeRecentCount(recentFinishedPref) };
    threadListSave.current = threadListSave.current
      .then(() => invoke("save_thread_list", { settings: thread_list }))
      .catch(e => setError(String(e)));
  }, [native, savedProjectOrder, grouped, hideRead, projectNameUppercase, showRoutineChief, recentFinishedPref]);
  const [projectId, setProjectId] = useState(""),
    [accountId, setAccountId] = useState("auto"),
    [newAttachments, setNewAttachments] = useState<Attachment[]>([]);
  // The New thread composer is in private (incognito) mode: its draft is memory-only and the launch carries `private: true`.
  const [newPrivate, setNewPrivate] = useState(false);
  const newDraftKey = newThreadDraftKey(projectId, newPrivate);
  const draft = useDraft(newDraftKey);
  const setDraft = (value: string | ((previous: string) => string)) => {
    const next = typeof value === "function" ? value(getDraft(newDraftKey)) : value;
    if (!next) clearVoice("new");
    setThreadDraft(newDraftKey, next);
  };
  const [threadDialog, setThreadDialog] = useState<{ id: string; action: "move" | "delete" | "resume" | "review" | "rename"; title: string } | null>(null);
  // Read state lives on the host (`read_at` per session); the overlay only bridges the poll gap after a local mark.
  const actualRead = useMemo(() => readFromThreads(db.sessions, readOverlay), [db.sessions, readOverlay]);
  const read = actualRead;
  const readSent = useRef(new Set<string>());
  const justCompleted = useCompletionPing(generalSessions);
  function markThreadRead(t: Pick<Session, "id" | "updated">) {
    if ((actualRead[t.id] ?? -1) >= t.updated) return;
    setReadOverlay(r => (r[t.id] ?? -1) >= t.updated ? r : { ...r, [t.id]: t.updated });
    const key = `${t.id}:${t.updated}`;
    if (!native || readSent.current.has(key)) return;
    readSent.current.add(key);
    invoke("mark_read", { thread: t.id, at: t.updated }).catch(error => {
      readSent.current.delete(key);
      console.error("[read-sync] mark_read failed", { thread: t.id, at: t.updated, error: String(error) });
    });
  }
  useEffect(() => {
    if (!native) return;
    void migrateLocalRead("freddai.read", localStorage, cursors => invoke("merge_read", { cursors }));
  }, [native]);
  const [moveProject, setMoveProject] = useState("");
  const [renameDraft, setRenameDraft] = useState("");
  const resumeRequest = useRef(crypto.randomUUID());
  const [resumePrompt, setResumePrompt] = useState("Continue where you left off.");
  const dialogThread = db.sessions.find(t => t.id === threadDialog?.id);
  // True once the user has picked the agent by hand in the current new-thread composer (the automatic recommendation then stops applying).
  const [agentTouched, setAgentTouched] = useState(false);
  const [worktree, setWorktree] = useState(false), [model, setModel] = useState(""), [effort, setEffort] = useState("default"), [speed, setSpeed] = useState("");
  const [homePickerSlot, setHomePickerSlot] = useState<HTMLElement | null>(null);
  const titlebarRef = useRef<HTMLElement>(null);
  useTitlebarDensity(titlebarRef);
  const [homeAccount, setHomeAccount] = usePreference<string>("freddai.home-agent-account", "");
  const [homeSelections, setHomeSelections] = usePreference<Record<string, AgentSelection>>("freddai.home-agent-selections", {});
  // Master Chief remembers its own agent/model/effort/speed; it never reads or writes the shared "last used" stores above or preferences.last_selected.
  const [commanderSelection, setCommanderSelection] = usePreference<CommanderSelection>(COMMANDER_SELECTION_KEY, emptyCommanderSelection);
  // Launches in flight, shown as "Sending…" rows on the project card until the real thread is in the snapshot.
  const [pendingLaunches, setPendingLaunches] = useState<PendingLaunch[]>([]);
  const endPending = (id: string) => setPendingLaunches(list => list.filter(p => p.id !== id));
  // True while the New thread dialog was opened from a Home project card: sending returns to the dashboard.
  const fromHomeCard = useRef(false);
  // Threads shown in board chat columns (one entry per mounted column), kept in the snapshot scope so their transcripts load.
  const [boardChatThreads, setBoardChatThreads] = useState<Record<string, string>>({});
  useEffect(() => { if (dialog !== "new") { fromHomeCard.current = false; keepSelection.current = null; } }, [dialog]);
  const [permissionMode, setPermissionMode] = useState<PermissionMode>("bypass");
  // Access modes picked here for existing threads, kept only until the host snapshot shows them (see permission-picks).
  const [replyPermissions, setReplyPermissions] = useState<PermissionPicks>({});
  const [replySelections, setReplySelections] = useState<Record<string, AgentSelection>>({});
  // Reply drafts and attachments belong to a thread and survive navigation for this app session.
  // Reply text lives in the external draft store (./drafts) so keystrokes do not re-render this component.
  const [replyAttachments, setReplyAttachments] = useState<Record<string, Attachment[]>>({});
  /** Read at call-delivery time (the call controller keeps its first `sendText`), so files dropped during a call go with the next turn. */
  const replyAttachmentsRef = useRef(replyAttachments);
  replyAttachmentsRef.current = replyAttachments;
  const quoteDrafts = useQuoteDrafts();
  const replyRequests = useRef<Record<string, string>>({});
  const replyRequest = (id: string) => replyRequests.current[id] ??= crypto.randomUUID();
  // Where files may land: the new-thread composer, or the composer of any thread still open in a pane.
  const targetRef = useRef("");
  targetRef.current = dialog === "new" ? "new" : selected;
  const liveTargets = useRef<string[]>([]);
  const [staging, setStaging] = useState(0);
  const grabbing = useRef(false), [grabbingUi, setGrabbing] = useState(false);
  const projectNavigation = useRef<HTMLElement>(null);
  const importingProjects = useRef(false);
  const [projectDropActive, setProjectDropActive] = useState(false);
  const [dropTarget, setDropTarget] = useState<string | null>(null);
  const [dropCount, setDropCount] = useState<number | undefined>(undefined);
  // macOS/Tauri can emit leave+enter when the pointer crosses internal webview boundaries: clear the highlight only after a short grace period.
  const dropLeaveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const cancelDropLeave = () => { if (dropLeaveTimer.current) { clearTimeout(dropLeaveTimer.current); dropLeaveTimer.current = null; } };
  useEffect(() => cancelDropLeave, []);
  const [fileDropProject, setFileDropProject] = useState<string | null>(null);
  const lastCardHit = useRef<string | null>(null);
  const [projectImportBusy, setProjectImportBusy] = useState(false);
  const [working, setWorking] = useState(false);
  const deleting = working && threadDialog?.action === "delete";
  const lastThreadDialog = useRef(threadDialog);
  if (threadDialog) lastThreadDialog.current = threadDialog;
  const shownDialog = threadDialog ?? lastThreadDialog.current;
  const [accountReturn, setAccountReturn] = useState<
    "project" | "new" | "settings" | "usage" | null
  >(null);
  const settingsVisible = dialog !== null && dialog !== "new";
  // "usage" and "models" are legacy route ids: they render the merged Agents & accounts page, scrolled to their section.
  const agentsPage = dialog === "settings" || dialog === "usage" || dialog === "models";
  useEffect(() => {
    if (dialog !== "usage" && dialog !== "models") return;
    const frame = requestAnimationFrame(() => document.getElementById(`settings-${dialog}`)?.scrollIntoView({ block: "start" }));
    return () => cancelAnimationFrame(frame);
  }, [dialog]);
  const onboardingChecked = useRef(false);
  function openAccounts() {
    setAccountReturn(
      dialog === "project" || dialog === "new" || dialog === "settings" || dialog === "usage"
        ? dialog
        : null,
    );
    setDialog("accounts");
  }
  function finishAccounts() {
    setDialog(accountReturn);
    setAccountReturn(null);
  }
  const [editing, setEditing] = useState<Project>({
      id: "",
      name: "",
      path: "",
      color: colors[0],
      policy: "inherit",
      account: null,
      last: null,
    }),
    [helpQuery, setHelpQuery] = useState("");
  // Project settings (and "new project" from the Projects page) open as a modal over the page instead of navigating away.
  const [projectModal, setProjectModal] = useState(false);
  const pendingWorkspace = useRef<string | null>(null);
  const search = useRef<HTMLButtonElement>(null),
    composer = useRef<HTMLTextAreaElement>(null),
    list = useRef<HTMLDivElement>(null),
    newPrompt = useRef<HTMLTextAreaElement>(null);
  const actionLock = useRef(false);
  const [purgedIds, setPurgedIds] = useState<ReadonlySet<string>>(() => new Set());
  const purgeTimers = useRef(new Set<number>());
  useEffect(() => { const timers = purgeTimers.current; return () => timers.forEach(t => window.clearTimeout(t)); }, []);
  const accountSelectionSave = useRef<Promise<unknown>>(Promise.resolve());
  const task = db.sessions.find((t) => t.id === selected),
    taskAccount = db.accounts.find((a) => a.id === task?.account);
  const openIds = [...openThreads(splitActive ? view : { ...view, split: false, left: selected }), ...(threadSheet ? [threadSheet] : [])];
  const commanderData = useCommander({ todos: false, enabled: native });
  const managedProject = managerOpen ? db.projects.find(p => p.id === managerOpen) : undefined;
  const managerScope: ChiefScope | undefined = managedProject ? { kind: "manager", projectId: managedProject.id, projectName: managedProject.name, projectColor: managedProject.color } : undefined;
  const managerData = useCommander({ scope: managerScope ?? COMMANDER_SCOPE, todos: false, enabled: native && !!managerScope });
  const [dashboardCallActive, setDashboardCallActive] = useState(false);
  const dashboardCallActiveRef = useRef(false);
  dashboardCallActiveRef.current = dashboardCallActive;
  /** The Master Chief thread while a dashboard call is active (files dropped during the call are staged on it), else null. */
  const callChiefThreadRef = useRef<string | null>(null);
  callChiefThreadRef.current = dashboardCallActive ? commanderData.state?.thread_id ?? null : null;
  // A thread voice call counts as a Master Chief call when its thread belongs to the commander project.
  const activeVoiceThread = useActiveVoiceThread();
  const voiceCallChiefThread = useMemo(() => {
    if (!activeVoiceThread) return null;
    const t = db.sessions.find(x => x.id === activeVoiceThread);
    const commanderId = db.projects.find(p => p.kind === "commander")?.id;
    return t && isCommanderThread(t, commanderId) ? t.id : null;
  }, [activeVoiceThread, db.sessions, db.projects]);
  const chiefCallThreadId = callChiefThreadRef.current ?? voiceCallChiefThread;
  useEffect(() => { setLocalChiefCallThread(chiefCallThreadId); }, [chiefCallThreadId]);
  useCallPresenceHeartbeat(isMainWindow ? chiefCallThreadId : null);
  /** The Master Chief thread's composer area, where DashboardCall renders its call controls. */
  const [callSlot, setCallSlot] = useState<HTMLElement | null>(null);
  const openCommanderRef = useRef<() => void>(() => {});
  /** Studio: a titlebar request for Master Chief's work sheet over the dashboard (HomeView owns the sheet). */
  const [chiefRequest, setChiefRequest] = useState<{ seq: number } | null>(null);
  /** How many dashboard side chats are mounted (0 or 1); a call starts in place when one is. */
  const sideChatMounted = useRef(0);
  const registerSideChat = useCallback(() => { sideChatMounted.current += 1; return () => { sideChatMounted.current -= 1; }; }, []);
  const [homeSheetThreads, setHomeSheetThreads] = useState<string[]>([]);
  const snapshotScope = useRef<string[]>([]);
  const [requestedThreadCall, setRequestedThreadCall] = useState<{ id: string } | null>(null);
  const newCallThread = useRef<string | null>(null);
  // The thread sheet floats over Home and the New-thread draft, so its thread needs its transcript there too
  // (leaving it out showed every thread opened from Home as an empty conversation).
  // Same for the Home composer's created-thread sheet and a thread opened inside a Home project sheet.
  const scopeKey = JSON.stringify([...new Set([...homeSheetThreads, ...scoutThreads, ...(requestedThreadCall ? [requestedThreadCall.id] : []), ...(newCallThread.current ? [newCallThread.current] : []), ...(home || dialog === "new" ? [] : openIds), ...(threadSheet ? [threadSheet] : []), ...(homeCreatedThread ? [homeCreatedThread] : []), ...Object.values(boardChatThreads), ...((dashboardCallActive || commanderOpen) && commanderData.state?.thread_id ? [commanderData.state.thread_id] : []), ...(managerScope && managerData.state?.thread_id ? [managerData.state.thread_id] : [])])].sort());
  snapshotScope.current = JSON.parse(scopeKey);
  const openTasks = openIds.flatMap(id => db.sessions.find(t => t.id === id) ?? []);
  liveTargets.current = dialog === "new" ? ["new"] : openIds;
  const threadPaneLayout = useDefaultLayout({
    id: windowThread ? "freddai.thread-window-panes" : "freddai.thread-panes",
    onlySaveAfterUserInteractions: true,
  });
  // ProjectBrowser needs a client; its "add" hands the chosen host path to the same project form the local picker feeds.
  const hostFolderClient = useMemo(() => ({
    projectFolders: (operation: "browse_folders" | "create_folder", input: { path?: string; name?: string }) =>
      invoke<FolderListing>("companion_composer", { operation, input }),
    addProject: async (path: string) => {
      setEditing(p => ({ ...p, path, name: p.name || path.split("/").pop() || "" }));
      return { id: path };
    },
  }) as unknown as CompanionClient, []);
  const listPanel = useRef<PanelImperativeHandle | null>(null);
  // Studio is the only home: it drops the left sidebar everywhere. Detached thread windows are unaffected.
  const sidebarOff = !windowThread;
  const [listHidden, setListHidden] = useState(!!windowThread);
  const threadWindowFocused = useRef(false);
  const regularListHiddenRef = useRef(!!windowThread);
  function onListResize(size: { asPercentage: number }) {
    const hidden = size.asPercentage === 0;
    setListHidden(hidden);
    regularListHiddenRef.current = hidden;
  }
  useEffect(() => {
    if (windowThread && task && listPanel.current && !threadWindowFocused.current) {
      listPanel.current.collapse();
      threadWindowFocused.current = true;
    }
  }, [windowThread, task]);
  function toggleList() {
    const panel = listPanel.current;
    if (!panel) return;
    if (panel.isCollapsed()) panel.expand(); else panel.collapse();
  }
  const destination = db.projects.find((p) => p.id === projectId);
  // Usage-based recommendation for a NEW thread in an ordinary project; null (host has no opinion, or the call failed) keeps today's default untouched.
  const recommendation = useRecommendedAgent(projectId, native && dialog === "new" && !!destination && !isChiefProject(destination));
  const blockedDefault = db.disabledAccounts.find(a => a.id === (accountId === "auto" ? resolveAccount(db, destination) : accountId));
  const recommended = !blockedDefault && recommendation && db.accounts.some(a => a.id === recommendation.account) ? recommendation : null;
  const autoAgent = !!recommended && !agentTouched;
  const effective = autoAgent ? recommended.account :
    accountId === "auto" ? resolveAccount(db, destination) : accountId;
  const newAccount = db.accounts.find(a => a.id === effective);
  const threadHostPermission = (t: Session): HostPermission => ({ permission_mode: t.options?.permission_mode, full_access_held: t.full_access_held });
  /** A reply carries only an access mode picked here that the host has not received (within what the reply's agent supports); never the mode the composer merely displays. */
  const replyPermissionOption = (provider: string | undefined, id: string) => { const mode = replyPermission(replyPermissions[id]); return mode ? { permission_mode: effectivePermissionMode(provider, mode) } : {}; };
  const replyPermissionSent = (id: string) => setReplyPermissions(previous => deliverPick(previous, id, Date.now()));
  useEffect(() => { setReplyPermissions(previous => settlePicks(previous, id => { const t = db.sessions.find(x => x.id === id); return t && threadHostPermission(t); }, Date.now())); }, [db.sessions]);
  const inChiefProject = (t: Session) => db.projects.some(p => p.id === t.project && isChiefProject(p));
  /** What a thread's next message runs on: the pick made in any of its pickers, else (Master Chief, managers) the level fixed in Settings, else its own options. */
  const replySelectionFor = (t: Session, map: Record<string, AgentSelection> = replySelections) => map[t.id] || chiefDefaultSelection(inChiefProject(t), db.preferences.task_routing?.chief?.level, { model: t.options?.model || "", effort: t.options?.effort || "default", speed: t.options?.speed === "fast" ? "fast" : undefined });
  /** The first message of a new Master Chief / manager chat runs on the model its composer shows, also over a level fixed in Settings. */
  const firstPickOption = (isChief: boolean, model: string | null | undefined) => pickOverridesChiefLevel(isChief, { model: model ?? "", effort: "default" }) ? { update_agent_controls: true, call_model_override: true } : {};
  /** The option that lets a pick win over a Chief level fixed in Settings. Empty while nothing was picked. */
  const ownerPickOption = (t: Session, pick: AgentSelection | undefined = replySelections[t.id]) => pickOverridesChiefLevel(inChiefProject(t), pick) ? { call_model_override: true } : {};
  // Provider whose restored selection must survive the provider-change reset below (null: nothing to keep).
  const keepSelection = useRef<string | null>(null);
  useEffect(() => { if (keepSelection.current !== null && keepSelection.current === newAccount?.provider) { keepSelection.current = null; return; } keepSelection.current = null; setModel(""); setEffort("default"); setSpeed(""); }, [newAccount?.provider]);
  const [trackThreadRecency] = useState(browserThreadRecencyTracker);
  const rawSnapshot = useRef<Database>(empty);
  // Last-known transcripts of threads the host has since stripped (scope moved away). A VIEW layer only: `rawSnapshot` stays exactly what the host sent.
  const retention = useRef(createTranscriptRetention());
  // Launch cache: last known content from disk, applied only as a view layer until the host's first snapshot lands (then the host decides).
  const launchCache = useRef<ReturnType<typeof createLaunchCache> | null>(null);
  if (!launchCache.current) launchCache.current = createLaunchCache({ invoke: invoke as never, enabled: native && !windowThread, retainOrphans: native && !windowThread });
  const hostLanded = useRef(false);
  function acceptSnapshot(next: Database) {
    hostLanded.current = true;
    setSnapshotLoaded(true);
    setCachedView(false);
    reportTranscriptRegressions(rawSnapshot.current.sessions, next.sessions);
    // Keep unchanged sessions/messages/projects reference-equal across polls so identical snapshots cause no re-render.
    const raw = reconcileSnapshot(rawSnapshot.current, next);
    rawSnapshot.current = raw;
    retention.current.record(raw.sessions, snapshotScope.current);
    launchCache.current!.observeHost(raw, snapshotScope.current);
    const tracked = { ...raw, sessions: trackThreadRecency(launchCache.current!.overlay(retention.current.overlay(raw.sessions))) };
    setDb(current => reconcileSnapshot(current, tracked));
  }
  /** Applies what the cache read (list, held transcripts, Master Chief). Before the host answers it is the whole view; after, it only fills transcripts the host has not delivered. */
  function applyHydrated(h: Hydrated) {
    for (const [id, entry] of h.transcripts) if (!hostLanded.current || !rawSnapshot.current.sessions.some(t => t.id === id && t.transcriptLoaded === true)) launchCache.current!.hold(id, entry);
    if (h.commander) launchCache.current!.seedCommander(h.commander);
    setDb(current => {
      if (hostLanded.current) return reconcileSnapshot(current, { ...current, sessions: launchCache.current!.overlay(current.sessions) });
      if (!h.list) return current;
      const list = { ...empty, ...h.list.base, sessions: h.list.sessions } as Database;
      return { ...list, sessions: launchCache.current!.overlay(list.sessions) };
    });
    if (!hostLanded.current && h.list) setCachedView(true);
  }
  useEffect(() => {
    const cache = launchCache.current!;
    const unregister = registerLocalViewStore(() => { retention.current.clear(); });
    let alive = true;
    void cache.start(h => { if (alive) applyHydrated(h); }).then(h => { if (alive && h) applyHydrated(h); });
    return () => { alive = false; unregister(); cache.dispose(); };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  // A thread opened from the cached list before the host answered: its cached transcript at once (the host's replaces it wholesale).
  useEffect(() => {
    if (hostLanded.current) return;
    const cache = launchCache.current!;
    for (const id of snapshotScope.current) {
      if (cache.heldIds().includes(id)) continue;
      void cache.hydrateThread(id).then(entry => { if (entry && !hostLanded.current) { cache.hold(id, entry); setDb(current => reconcileSnapshot(current, { ...current, sessions: cache.overlay(current.sessions) })); } });
    }
  }, [scopeKey]); // eslint-disable-line react-hooks/exhaustive-deps
  // Revision/host the next `snapshot_since` is relative to, and a tail so overlapping polls and
  // refreshes run one at a time (an older partial reply must never land after a newer one).
  const syncCursor = useRef<{ revision: number; hostId: string | null; tail: Promise<unknown>; scope?: string }>({ revision: 0, hostId: null, tail: Promise.resolve() });
  // What the latest `snapshot_since` reply said, for the push safety poll (did it find a change nobody announced?).
  const lastSnapshotOutcome = useRef<{ revision: number; unchanged: boolean; full: boolean } | undefined>(undefined);
  const [fetchFailure, setFetchFailure] = useState<{ message: string; count: number } | null>(null);
  const [pushDegraded, setPushDegraded] = useState(false);
  // Shown in the conversation pane as soon as a fetch fails (and clears on the next success); the offline indicator waits for repeated failures.
  const snapshotError = fetchFailure ? fetchFailure.message : "";
  const syncRef = useRef<{ request: () => void } | null>(null);
  const connection: ConnectionState = fetchFailure && shouldSurfacePollError(fetchFailure.count) ? "offline" : pushDegraded ? "degraded" : cachedView && !snapshotLoaded ? "updating" : "ok";
  function fetchSnapshot(): Promise<Database> {
    const cursor = syncCursor.current;
    const run = async (): Promise<Database> => {
      for (let attempt = 0; attempt < 2; attempt++) {
        const openThreads = snapshotScope.current;
        const scope = JSON.stringify(openThreads);
        // A scope change keeps the cursor: the host sends every open thread missing from `loadedThreads` whole, so a
        // newly opened thread arrives complete without resending all sessions. Only the scope is remembered, for the log.
        cursor.scope = scope;
        // Open threads whose whole transcript we hold; the host sends every other open thread complete.
        const loadedThreads = cursor.revision ? heldTranscripts(rawSnapshot.current, openThreads) : [];
        const full = cursor.revision === 0;
        const reply = await fetchTimed("snapshot_since", { revision: cursor.revision, openThreads: openThreads.length, loadedThreads: loadedThreads.length },
          () => invoke<SnapshotReply>("snapshot_since", { revision: cursor.revision, hostId: cursor.hostId, openThreads, loadedThreads }),
          r => ({ kind: r.unchanged ? "unchanged" : r.full || !r.sessionIds ? "full" : "delta", sessions: r.sessions?.length ?? 0, messages: (r.sessions ?? []).reduce((n, s) => n + (s.messages?.length ?? 0), 0) }));
        lastSnapshotOutcome.current = { revision: reply.revision, unchanged: !!reply.unchanged, full: full || cursor.hostId !== reply.hostId };
        if (JSON.stringify(snapshotScope.current) !== scope) continue; // navigation changed while the request was in flight
        const next = applySnapshotDelta(rawSnapshot.current, reply);
        const short = next ? shortTranscripts(next, openThreads) : [];
        if (next && !short.length) {
          cursor.revision = reply.revision;
          cursor.hostId = reply.hostId;
          if (!reply.unchanged) acceptSnapshot(next);
          return next;
        }
        if (short.length) console.error(JSON.stringify({ event: "desktop.transcript_short", attempt, revision: reply.revision, unchanged: !!reply.unchanged, threads: short }));
        if (short.length && attempt === 1) {
          // Still short after a full refetch: show what we have, but never as if it were the whole conversation.
          cursor.revision = reply.revision; cursor.hostId = reply.hostId;
          if (next && !reply.unchanged) acceptSnapshot(next);
          setError(`This conversation did not load completely (${short.map(s => `${s.messages} of ${s.expected} messages`).join(", ")}). Reopen the thread; if it stays short, restart Freddai.`);
          if (next) return next;
        }
        cursor.revision = 0; cursor.hostId = null; // inconsistent delta or short transcript: ask for a full snapshot
      }
      throw new Error("Snapshot out of sync with the host");
    };
    const result = cursor.tail.then(run, run);
    cursor.tail = result.catch(() => {});
    // Record the outcome so the UI can tell "loading" from "the host did not answer" (and offer Retry).
    result.then(() => setFetchFailure(null), e => setFetchFailure(previous => ({ message: String(e instanceof Error ? e.message : e), count: (previous?.count ?? 0) + 1 })));
    return result;
  }
  async function refresh() {
    if (native) await fetchSnapshot();
  }
  const pinsMigrated = useRef(false);
  useEffect(() => {
    // One-time: push pre-existing local pins to the host (local wins), then drop the local store.
    if (!native || pinsMigrated.current || !snapshotLoaded || !snapshot.sessions.length) return;
    pinsMigrated.current = true;
    const local = Object.entries(readThreadPins(localStorage.getItem("freddai.threadPins")));
    if (!local.length) return;
    void (async () => {
      let pushed = 0, dropped = 0;
      for (const [id, pinned] of local) {
        const session = snapshot.sessions.find(t => t.id === id);
        if (!session || session.deleted_at != null || !!session.pinned === pinned) { dropped++; continue; }
        try {
          await invoke("thread_action", { session: id, action: pinned ? "pin" : "unpin", project: null });
          pushed++;
        } catch (e) {
          dropped++;
          console.error(JSON.stringify({ event: "desktop.thread_pins_migration_failed", session: id, error: String(e) }));
        }
      }
      clearAllThreadPins();
      console.info(JSON.stringify({ event: "desktop.thread_pins_migrated", pushed, dropped }));
      await refresh().catch(e => console.error(JSON.stringify({ event: "desktop.refresh_after_pin_migration_failed", error: String(e) })));
    })();
  }, [native, snapshotLoaded, snapshot.sessions.length]);
  useEffect(() => {
    // Navigation hydrates immediately. A failure is recorded by `fetchSnapshot` (the pane shows it) and the sync loop retries at its fast rate.
    if (native) void fetchSnapshot().catch(() => { syncRef.current?.request(); });
  }, [native, scopeKey]);
  const { pendingFor, run: runPending } = usePendingThreadActions(db.sessions ?? []);
  async function action<T>(fn: () => Promise<T>): Promise<T | undefined> {
    if (actionLock.current) {
      console.warn(JSON.stringify({ event: "desktop.action_ignored_busy" }));
      setError("Still finishing the previous action. Try again in a moment.");
      return undefined;
    }
    actionLock.current = true;
    setWorking(true);
    setError("");
    try {
      return await fn();
    } catch (e) {
      console.error(JSON.stringify({ event: "desktop.action_failed", error: String(e) }));
      setError(String(e));
      return undefined;
    } finally {
      actionLock.current = false;
      setWorking(false);
    }
  }
  const projectServers = useProjectServers({ enabled: native && db.projects.some(p => !!p.dev_server) });
  const [serverDraft, setServerDraft] = useState<DevServerDraft>(() => devServerDraft(null));
  const [serverFieldError, setServerFieldError] = useState<{ field: DevServerField; message: string } | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  // Folder the project had when its form opened; the helper line compares against it to announce a move.
  const [openedPath, setOpenedPath] = useState<{ id: string; path: string }>({ id: "", path: "" });
  const projectFormOpen = dialog === "project" || projectModal || pane?.kind === "project" || !!projectSheet;
  useEffect(() => {
    if (!projectFormOpen) return;
    setOpenedPath({ id: editing.id, path: editing.path });
    setSaveError(null);
  }, [projectFormOpen, editing.id]); // capture once per opened project, not on every keystroke
  useEffect(() => {
    if (dialog !== "project") return;
    setServerDraft(devServerDraft(editing.dev_server));
    setServerFieldError(null);
  }, [dialog, editing.id]); // reset only when a project is opened, not on every keystroke in the dialog
  const serverMenu = (project: Project, menu: "context" | "dropdown") => <ProjectServerActions menu={menu} config={project.dev_server}
    status={projectServers.statuses[project.id]} pollError={project.dev_server ? projectServers.error : undefined}
    onSetUp={() => openProjectPane(project)}
    onStart={() => { void action(() => projectServers.start(project.id)); }}
    onStop={() => { void action(() => projectServers.stop(project.id)); }}
    onOpen={url => { void openUrl(url).catch(e => { console.error(JSON.stringify({ event: "desktop.project_server_open_failed", url, error: String(e) })); setError(`Could not open ${url}: ${String(e)}`); }); }} />;
  useEffect(() => {
    if (!native) return;
    let disposed = false;
    let failures = 0;
    // The host pushes `host://changed`; each event runs one fetch (see snapshot-sync.ts). A 10 s safety poll backs it up and
    // the old 350 ms poll takes over, with a notice, while push is unavailable.
    const sync = startSnapshotSync({
      listen: (event, handler) => listen(event, e => handler(e.payload)),
      onDegraded: () => { setPushDegraded(true); toast("Live updates degraded, polling instead", { id: "live-updates", duration: 8000 }); },
      onRecovered: () => { setPushDegraded(false); toast.dismiss("live-updates"); },
      fetch: async () => {
        lastSnapshotOutcome.current = undefined;
        try {
          const d = await fetchSnapshot();
          failures = 0;
          if (!disposed && !onboardingChecked.current) {
            onboardingChecked.current = true;
            if (!windowThread && !d.accounts.length) setDialog("accounts");
          }
          return lastSnapshotOutcome.current;
        } catch (e) {
          // The host may restart briefly while it upgrades itself; the next fetch reconnects.
          failures += 1;
          if (!disposed && !isStorageUpgradingError(e) && !isStorageStartPausedError(e) && shouldSurfacePollError(failures)) setError(String(e));
          throw e;
        }
      },
    });
    syncRef.current = sync;
    return () => {
      disposed = true;
      syncRef.current = null;
      sync.dispose();
      toast.dismiss("live-updates");
    };
  }, [native]);
  useEffect(() => {
    const markVisibleRead = () => {
      if (!dialog && !threadDialog && document.visibilityState === "visible" && document.hasFocus())
        for (const t of openTasks) if (t.status === "done" || t.status === "failed") {
          markThreadRead(t);
        }
    };
    markVisibleRead();
    window.addEventListener("focus", markVisibleRead);
    document.addEventListener("visibilitychange", markVisibleRead);
    return () => {
      window.removeEventListener("focus", markVisibleRead);
      document.removeEventListener("visibilitychange", markVisibleRead);
    };
  }, [openTasks.map(t => `${t.id}:${t.status}:${t.updated}`).join(), dialog, threadDialog, native, read]);
  // Navigation restores saved text without deleting drafts or staged files from other threads.
  useEffect(() => {
    const savedNewDraft = restoreDrafts(openIds);
    if (savedNewDraft) updateDraft(newThreadDraftKey(""), current => current || savedNewDraft);
  }, [openIds.join()]);
  function selectNewAccount(value: string, nextModel: string) {
    setAgentTouched(true);
    const provider = db.accounts.find(a => a.id === value)?.provider;
    if (provider !== newAccount?.provider) {
      keepSelection.current = provider ?? null;
      setModel(nextModel);
      setEffort("default");
      setSpeed("");
    }
    setAccountId(value);
    if (destination && isChiefProject(destination)) {
      setCommanderSelection({ account: value, model: provider !== newAccount?.provider ? nextModel : model, effort: provider !== newAccount?.provider ? "default" : effort, speed: provider !== newAccount?.provider ? undefined : speed === "fast" ? "fast" : undefined });
      return;
    }
    if (native && value !== "auto") {
      const patch = { last_selected: value };
      // Remember the choice without taking the send lock. Serialize rapid changes
      // so an older write cannot overwrite the latest choice; polling refreshes it.
      accountSelectionSave.current = accountSelectionSave.current
        .then(() => invoke("save_preferences", { patch }))
        .catch(e => { setError(String(e)); });
    }
  }
  function newThread() { openNewThread(true); }
  function openNewThread(focus: boolean) {
    newThreadInProject(projectFilter !== "all"
      ? projectFilter
      : "", focus);
  }
  // Above the single-pane (mobile) breakpoint the list always has a pane beside it: with nothing open, that is the new-thread draft.
  // Opening it only fills in local draft state; no thread is created until the user sends.
  useEffect(() => {
    if (!narrow && !home && !commanderOpen && !managerOpen && !selected && !dialog && !pane && !scheduleView && !threadDialog && !anyLaunching && !threadSheet) openNewThread(false);
  }, [narrow, home, commanderOpen, managerOpen, selected, dialog, pane, scheduleView, threadDialog, anyLaunching, threadSheet]);
  useEffect(() => { if (dialog === "new" && !fromHomeCard.current) setHome(false); }, [dialog]);
  const homeActive = home && (dialog !== "new" || fromHomeCard.current) && !scheduleView && !commanderOpen && !managerOpen;
  const commanderActive = commanderOpen && !dialog && !scheduleView && !pane;
  /** Scout is the dashboard's third tab: shown whenever the dashboard is and its Scout tab is selected. */
  const scoutActive = homeActive && studioView === "scout";
  // One Scout instance for the whole app: it keeps syncing and raising notifications while another page shows. Its DOM host moves between the Scout panel and a zero-size parking spot,
  // so leaving and returning never remounts it (state, open view and in-flight work survive). Outside the desktop app it only mounts while the pane is open.
  const [scoutHost] = useState(() => { const el = document.createElement("div"); el.className = "scout-host"; return el; });
  const scoutSlot = useRef<HTMLDivElement | null>(null);
  const intakeSlot = useRef<HTMLDivElement>(null);
  const [intake, setIntake] = useState<"review" | "drain" | null>(null);
  const intakeActive = !!intake && homeActive && !settingsVisible;
  const closeIntake = useCallback(() => setIntake(null), []);
  useEffect(() => { if (!intakeActive) closeIntake(); }, [intakeActive, closeIntake]);
  const scoutParking = useRef<HTMLDivElement>(null);
  const scoutMounted = native || studioView === "scout";
  useLayoutEffect(() => {
    const target = intakeSlot.current ?? (scoutActive && scoutSlot.current ? scoutSlot.current : scoutParking.current);
    if (target && scoutHost.parentNode !== target) target.appendChild(scoutHost);
  });
  const managerActive = !!managerScope && !dialog && !scheduleView && !pane;
  // Master Chief / project manager view: reuses the normal conversation for its thread; any other navigation closes it.
  useEffect(() => { if (selected && selected !== commanderThread.current) { setCommanderOpen(false); setManagerOpen(null); } }, [selected]);
  useEffect(() => { if (pane || scheduleView || dialog === "new") { setCommanderOpen(false); setManagerOpen(null); } }, [pane, scheduleView, dialog]);
  /** Studio rule: the dashboard is never navigated away from for Master Chief; its work opens as a sheet over it. Anywhere else (Settings, a page) it opens the Master Chief page as before. */
  function openChiefWork() {
    if (native && homeActive && !settingsVisible) { setChiefRequest(old => ({ seq: (old?.seq ?? 0) + 1 })); return; }
    openCommander();
  }
  openCommanderRef.current = openChiefWork;
  // A call started while the dashboard's Master Chief side chat is mounted runs inside that side chat; only otherwise does it open the thread page.
  const onDashboardCallActive = useCallback((active: boolean) => { setDashboardCallActive(active); if (active && sideChatMounted.current === 0) openCommanderRef.current(); }, []);
  function openCommander() {
    if (commanderData.state && !commanderData.state.thread_id) { newThreadInProject(commanderData.state.project.id); return; }
    setScheduleView(null); setDialog(null); setPane(null);
    setManagerOpen(null);

    setCommanderOpen(true);
  }
  /** Scout is the dashboard's Scout tab: every way to open it goes home with that tab selected. */
  function openScout() {
    setStudioView("scout");
    goHome();
  }
  /** Opens a project's manager. The manager itself is created lazily by its first message, never by opening the view. */
  /** The Manager button's dot (sidebar and dashboard): one of the manager's threads is waiting for an answer. No count. */
  const managerWaitingFor = (projectId: string) => managersWaiting.has(projectId);
  function openManager(projectId: string) {
    setScheduleView(null); setDialog(null); setPane(null);
    setCommanderOpen(false);

    setManagerOpen(projectId);
  }
  /** First message to a project's manager: create the manager project if needed, then launch its conversation exactly like Master Chief's first message. */
  async function startManager(projectId: string, text: string, request?: ManagerFirstRequest) {
    if (!native) throw new Error("Open the Freddai desktop app to message a project manager.");
    if (!hasSpeech(text)) return;
    const attachments = request?.attachments ?? [];
    const state = await commanderApi.managerEnsure(projectId);
    if (state.thread_id) { await invoke("queue_message", { session: state.thread_id, prompt: text, options: { request_id: crypto.randomUUID(), ...(attachments.length ? { attachments: attachments.map(f => f.id) } : {}), ...(request?.focus ? { focus: request.focus } : {}) } }); await refresh(); await managerData.refresh(); return; }
    // The manager project is not in `db` yet, so resolve the agent/model from what the composer collected, else the managed project plus Master Chief's stored pick, then launch into the manager project.
    const pick = request ? { account: request.account, model: request.model, effort: request.effort, speed: request.speed } : storedCommanderSelection(commanderSelection, db.accounts);
    const plan = pick ? resolveHomeLaunch(db, projectId, request?.permissionMode ?? permissionMode, { [pick.account]: pick }, pick.account) : resolveHomeTile(projectId);
    if (!plan.ok) { if (!db.accounts.length) openAccounts(); throw new Error(plan.reason); }
    const requestId = crypto.randomUUID();
    try {
      await launchThread({
        project: state.project.id, managed: projectId, account: plan.account, prompt: text, attachments, requestId,
        options: { permission_mode: plan.permission_mode, worktree: false, model: plan.model, effort: plan.effort, speed: plan.speed, ...firstPickOption(!!request, plan.model), attachments: attachments.map(f => f.id), request_id: requestId, ...(request?.focus ? { focus: request.focus } : {}) },
      });
      await refresh(); await managerData.refresh();
    } finally { endPending(requestId); }
  }
  /** Agent/model the manager's first composer starts on: Master Chief's stored pick, else the managed project's resolved agent. */
  function managerComposerDefaults(projectId: string) {
    const pick = storedCommanderSelection(commanderSelection, db.accounts);
    const plan = pick ? resolveHomeLaunch(db, projectId, permissionMode, { [pick.account]: pick }, pick.account) : resolveHomeTile(projectId);
    return plan.ok ? { account: plan.account, model: plan.model ?? "", effort: plan.effort ?? "default", speed: plan.speed ?? undefined } : { account: db.accounts[0]?.id ?? "", model: "", effort: "default" };
  }
  const failManagerStart = (projectId: string, e: unknown) => {
    console.error(JSON.stringify({ event: "desktop.manager_first_message_failed", project: projectId, error: String(e) }));
    setError(`Couldn't start the project manager: ${e instanceof Error ? e.message : String(e)}`);
  };
  /** Dashboard cluster / mic / plus: continue Commander's thread, or start one in the commander project. */
  const commanderSendPick = useRef({ db, replySelections, commanderSelection });
  commanderSendPick.current = { db, replySelections, commanderSelection };
  const chiefCallThread = db.sessions.find(t => t.id === commanderData.state?.thread_id);
  const chiefCallPick = chiefCallThread ? replySelectionFor(chiefCallThread) : commanderSelection;
  const chiefCallAccount = db.accounts.find(a => a.id === ((chiefCallThread && replySelections[chiefCallThread.id]?.agent) || chiefCallThread?.account || commanderSelection.account || commanderData.state?.project.account)) ?? db.accounts[0];
  async function sendToCommander(text: string, call = false, sendOptions?: CallSendOptions): Promise<CallDelivery | void> {
    if (!native) throw new Error(`Open the Freddai desktop app to message ${assistantName}.`);
    if (!hasSpeech(text)) return;
    const state = await commanderApi.state();
    if (state.thread_id) {
      // Files dropped during the call ride with this turn: ids in the options, a note in the prompt so Master Chief can pass them on. Cleared only once the send succeeded.
      const pendingFiles = dashboardCallActiveRef.current ? replyAttachmentsRef.current[state.thread_id] ?? [] : [];
      const attachmentIds = pendingFiles.map(f => f.id);
      const prompt = pendingFiles.length ? text + callAttachmentNote(pendingFiles) : text;
      const files = pendingFiles.length ? { attachments: attachmentIds } : {};
      // Call sends only: what "this one" meant when the user began speaking (see conversation/callFocus.ts).
      const focus = focusSendOptions(call, sendOptions);
      // The composer's current pick travels with every call turn (read at send time), so switching model mid-call takes effect.
      const live = commanderSendPick.current, picked = live.replySelections[state.thread_id] ?? storedCommanderSelection(live.commanderSelection, live.db.accounts);
      // A pick made on this thread always wins; the remembered one (first use, before any pick) only when it names a model, during a call.
      const override = pickOverridesChiefLevel(true, live.replySelections[state.thread_id]) || dashboardCallActiveRef.current && !!picked?.model && !picked.model.startsWith("freddai-level:");
      const pick = picked ? { call_model_override: override, agent: ("account" in picked ? picked.account : picked.agent) || undefined, model: picked.model.trim() || null, effort: picked.effort === "default" ? null : picked.effort, speed: picked.speed === "fast" ? "fast" : null, update_agent_controls: true } : {};
      console.debug(JSON.stringify({ event: "desktop.commander_send", thread: state.thread_id, picked: !!picked, ...pick }));
      const chiefThread = live.db.sessions.find(t => t.id === state.thread_id);
      const delivery = await deliverCallText({
        busy: call && !!chiefThread && busy(chiefThread),
        steer: () => invoke("steer_message", { session: state.thread_id, prompt, options: { request_id: crypto.randomUUID(), ...pick, ...files, ...focus } }),
        send: async () => {
          await invoke("queue_message", { session: state.thread_id, prompt, options: { request_id: crypto.randomUUID(), ...pick, ...files, ...focus, ...(!call && chiefThread && busy(chiefThread) && { auto_dispatch: !pick.call_model_override }) } });
          // A failed turn pauses a queue that still holds messages, and a paused queue never drains: the next thing the user says must run.
          const queue = live.db.queues?.find(q => q.session === state.thread_id);
          if (queue?.paused && queue.pause_reason === "turn_failed") {
            console.warn(JSON.stringify({ event: "desktop.commander_queue_resume", thread: state.thread_id, reason: queue.pause_reason }));
            await invoke("queue_action", { session: state.thread_id, action: "resume", message: null, prompt: null });
          }
          return "queue";
        },
      });
      if (attachmentIds.length) setReplyAttachments(previous => ({ ...previous, [state.thread_id!]: (previous[state.thread_id!] ?? []).filter(f => !attachmentIds.includes(f.id)) }));
      await refresh();
      return delivery;
    }
    const firstPick = dashboardCallActiveRef.current ? commanderSendPick.current.commanderSelection : undefined;
    await createHomeThread(state.project.id, text, firstPick?.account, undefined, firstPick, call ? focusSendOptions(call, sendOptions) : undefined);
    return "launch";
  }
  /** Scout's own agent runs (source discovery, triage prompts): threads without a project, run by the host in Scout's workspace. Failures reach the pane. */
  async function launchScoutThread(prompt: string, agent: string): Promise<string> {
    if (!native) throw new Error("Open the Freddai desktop app to start Scout threads.");
    const account = db.accounts.find(a => a.id === agent);
    if (!account) { if (!db.accounts.length) openAccounts(); throw new Error(db.accounts.length ? `Agent account "${agent}" is not available. Pick another in Settings.` : "Connect an agent account to start."); }
    let sid = "";
    try {
      sid = await invoke<string>("launch", scoutLaunchPayload(account.id, prompt, effectivePermissionMode(account.provider, "bypass"), crypto.randomUUID()));
    } catch (e) { throw launchErrorMessage(String(e), db); }
    await refresh();
    return sid;
  }
  /** What Scout needs from the shell. The first account is the one Scout's own chat, suggestions and newly enabled buckets use: the default agent. */
  const scoutDefaultAccount = resolveAccount(db);
  const scoutAccounts = useMemo(() => {
    const ordered = [...db.accounts.filter(a => a.id === scoutDefaultAccount), ...db.accounts.filter(a => a.id !== scoutDefaultAccount)];
    return ordered.map(a => ({ id: a.id, name: a.name, provider: a.provider, color: a.color }));
  }, [db.accounts, scoutDefaultAccount]);
  const scoutAssignableProjects = useMemo(() => listProjects.filter(p => !isChiefProject(p)).map(p => ({ id: p.id, name: p.name, color: p.color })), [listProjects]);
  // Scout is parked behind every other view, so its props must keep their identity across unrelated workspace renders (voice, polls, snapshots):
  // the handlers read the latest closures through a ref, the data props only change when their source does, and ScoutPane is memoised.
  const scoutLive = useRef({
    manageWorkspaces: () => {}, openSettings: (_page: "accounts" | "google" | "scoutmodel") => {}, openThread: (_id: string) => {},
    saveSources: async (_file: ScoutSourcesFile) => {}, askHarness: (_account: string) => Promise.resolve(""),
    runTriage: (_account: string, _prompt: string, _model?: string) => Promise.resolve(""), reveal: () => {}, intakeFinish: () => {},
  });
  scoutLive.current = {
    manageWorkspaces: () => setDialog("projects"),
    openSettings: (page: "accounts" | "google" | "scoutmodel") => { if (page === "accounts") openAccounts(); else setDialog(page); },
    openThread,
    saveSources: async (file: ScoutSourcesFile) => { await invoke("scout_sources_write", { content: JSON.stringify(file, null, 2) }); },
    askHarness: (account: string) => launchScoutThread(DISCOVERY_PROMPT, account),
    // The host launches a RESTRICTED prepare thread (no file/shell writes). No fallback to an unrestricted thread: errors surface in the pane.
    runTriage: async (account: string, prompt: string, model?: string) => {
      const run = await scoutAutoApi.runTriage({ account, prompt, model });
      void refresh();
      return run.thread;
    },
    reveal: openScout,
    intakeFinish: () => setIntake("drain"),
  };
  const scoutHandlers = useMemo(() => ({
    onManageWorkspaces: () => scoutLive.current.manageWorkspaces(),
    onOpenSettings: (page: "accounts" | "google" | "scoutmodel") => scoutLive.current.openSettings(page),
    onOpenThread: (id: string) => scoutLive.current.openThread(id),
    onWatchThreads: setScoutThreads,
    onSaveSources: (file: ScoutSourcesFile) => scoutLive.current.saveSources(file),
    onAskHarness: (account: string) => scoutLive.current.askHarness(account),
    onRunTriage: (account: string, prompt: string, model?: string) => scoutLive.current.runTriage(account, prompt, model),
    onReveal: () => scoutLive.current.reveal(),
    onIntakeFinish: () => scoutLive.current.intakeFinish(),
  }), []);
  const scoutProps = useMemo(() => ({
    accounts: scoutAccounts, agentAccounts: db.accounts, modelConfiguration: db.preferences.model_configuration, native, sessions: db.sessions, schedules: db.schedules,
    // Scout assigns its inboxes to these: Freddai's own workspaces and the projects the user sees (no chief projects, no hidden Scout workspace project).
    workspaces: db.preferences.workspaces, projects: scoutAssignableProjects,
    onManageWorkspaces: scoutHandlers.onManageWorkspaces,
    onOpenSettings: scoutHandlers.onOpenSettings,
    onOpenThread: scoutHandlers.onOpenThread, onWatchThreads: scoutHandlers.onWatchThreads,
    onSaveSources: scoutHandlers.onSaveSources,
    onAskHarness: scoutHandlers.onAskHarness,
    onRunTriage: scoutHandlers.onRunTriage,
  }), [scoutAccounts, db.accounts, db.preferences.model_configuration, native, db.sessions, db.schedules, db.preferences.workspaces, scoutAssignableProjects, scoutHandlers]);
  function goHome() {
    setHomeCreatedThread(null);
    setScheduleView(null);
    setDialog(null);
    setAccountReturn(null);
    setPane(null);
    setCommanderOpen(false);
    setManagerOpen(null);

    setHome(true);
  }
  /**
   * The dashboard home from any state: goHome plus everything it leaves open (sheets over the dashboard, Settings, Intake, thread dialogs and Scout's open email).
   * The selected dashboard tab (studioView) and any running call are left alone. Used by Window > Show Dashboard and by the "Dashboard" buttons of error fallbacks.
   */
  function goDashboardHome() {
    setThreadSheet(null); setBoardSheet(null); setProjectSheet(null); setSheetTrail([]);
    setThreadDialog(null);
    closeIntake();
    setScoutDismiss(n => n + 1);
    goHome();
  }
  const goDashboardHomeRef = useRef(goDashboardHome);
  goDashboardHomeRef.current = goDashboardHome;
  useShowDashboard(useCallback(() => goDashboardHomeRef.current(), []), native && isMainWindow);
  /** Bumped to close Scout's own overlays (open email, note, drawer); bumping the epoch remounts Scout after a crash. */
  const [scoutDismiss, setScoutDismiss] = useState(0);
  const [scoutEpoch, setScoutEpoch] = useState(0);
  /** Wraps a Scout mount: a crash inside it shows a visible fallback here and leaves the rest of the app running. */
  const scoutBoundary = (node: ReactNode, scope: string) => (
    <ErrorBoundary scope={scope} title="Scout hit an error" variant="panel" resetKey={scoutEpoch}
      actions={reset => (
        <>
          <ErrorBoundaryButton primary onClick={() => { setScoutEpoch(n => n + 1); reset(); }}>Reload Scout</ErrorBoundaryButton>
          <ErrorBoundaryButton onClick={() => { goDashboardHome(); }}>Dashboard</ErrorBoundaryButton>
        </>
      )}>
      {node}
    </ErrorBoundary>
  );
  /** Agent a new thread in this project starts with: the remembered pick when the policy is "last selected"; otherwise the project's last-used account (Project.last, recorded by the runtime). */
  function newThreadAgent(project: string): string | undefined {
    const pickedAgent = db.preferences.new_thread_policy === "last_selected" ? db.preferences.last_selected : undefined;
    const last = pickedAgent && db.accounts.some(a => a.id === pickedAgent) ? pickedAgent : db.projects.find(p => p.id === project)?.last;
    return db.accounts.find(a => a.id === last)?.id;
  }
  /** Seed the composer's agent + model/effort/speed from the destination's own store: Master Chief's remembered pick, or the shared per-account selection for ordinary projects. */
  function seedAgentForProject(project: string) {
    const plan = resolveHomeTile(project);
    const commanderPick = db.projects.some(p => p.id === project && isChiefProject(p)) ? storedCommanderSelection(commanderSelection, db.accounts) : null;
    const agent = commanderPick?.account ?? newThreadAgent(project) ?? (plan.ok ? plan.account : "auto");
    const selection = commanderPick ?? homeSelections[agent];
    // Model, effort and speed: whatever was last sent with this agent (persisted in homeSelections), not just when opened from a Home card.
    keepSelection.current = selection?.model ? db.accounts.find(a => a.id === agent)?.provider ?? null : null;
    setModel(selection?.model ?? ""); setEffort(selection?.effort ?? "default"); setSpeed(selection?.speed === "fast" ? "fast" : "");
    setAccountId(agent);
  }
  /** The composer's project chip: moving between Master Chief and an ordinary project re-seeds the agent from the new destination's own store, so one side's pick never launches (or gets saved) on the other. */
  function changeComposerProject(next: string) {
    const isChief = (id: string) => { const p = db.projects.find(x => x.id === id); return !!p && isChiefProject(p); };
    if (isChief(projectId) !== isChief(next)) seedAgentForProject(next);
    setProjectId(next);
  }
  function newThreadInProject(project: string, focus = true, fromCard = false, priv = false) {
    setNewPrivate(priv);
    setHomeCreatedThread(null);
    setScheduleView(null);
    setWorktree(db.preferences.use_worktree ?? false);
    fromHomeCard.current = fromCard;
    setAgentTouched(false);
    seedAgentForProject(project);
    draftRequest.current = crypto.randomUUID(); setComposerRequest(draftRequest.current);
    setProjectId(project);
    setDialog("new");
    if (focus) setTimeout(() => newPrompt.current?.focus(), 0);
  }
  async function forkThread(thread = task) {
    if (!thread) return;
    const FORK_BUDGET = 24000;
    const conversational = (messages: Message[]) => messages.filter(m => ["user", "assistant"].includes(m.role)).map(m => `${m.role}: ${m.text}`);
    let lines = conversational(thread.messages);
    if (thread.historyBefore || (!thread.messages.length && thread.summary?.message_count !== 0)) {
      // Thread is not open, or open with only its newest messages: page the transcript from the host (newest first).
      try {
        let before: string | null = null;
        lines = [];
        for (let page = 0; page < 100; page++) {
          const reply: { messages: Message[]; before: string | null } = await invoke("thread_history", { thread: thread.id, before });
          lines = [...conversational(reply.messages ?? []), ...lines];
          before = reply.before ?? null;
          if (!before || lines.join("\n\n").length >= FORK_BUDGET) break;
        }
      } catch (e) { setError(`Could not load this conversation to continue it: ${String(e)}`); return; }
    }
    newThreadInProject(thread.project); setThreadDraft(newThreadDraftKey(thread.project), `Continue this work in a new conversation. Prior conversation (reference only):\n\n${lines.join("\n\n").slice(-FORK_BUDGET)}`);
  }
  function addProject() {
    setEditing({
      id: "",
      name: "",
      path: "",
      color: colors[db.projects.length % colors.length],
      policy: "inherit",
      account: null,
      last: null,
    });
    setDialog("project");
  }
  /** The one "move to workspace" action: the dashboard card menu and the project settings form both call it. */
  function moveProjectToWorkspaceAction(id: string, workspaceId: string | null, position?: Parameters<typeof moveProjectToWorkspace>[3], source?: string | null) {
    if (!native || !db.preferences.workspaces) return;
    const next = moveProjectToWorkspace(workspaces, id, workspaceId, position, source);
    void action(async () => { await invoke("save_preferences", { patch: { workspaces: next } }); await refresh(); return true; });
    if (position && !workspaces.find(w => w.id === workspaceId)?.projects.includes(id)) moveProjectGroup(id, position.targetProjectId, position.after);
  }
  /** Project settings in the right-hand pane (same slot as Git history); the form is the one the Settings page uses. */
  function openProjectPane(project: Project) {
    setServerFieldError(null);
    setServerDraft(devServerDraft(project.dev_server));
    setEditing(project);
    if (!view.split) setSelected("");
    setDialog(null); setScheduleView(null);
    setPane({ kind: "project", projectId: project.id });
  }
  function openProjectModal(project: Project, workspaceId: string | null = null) {
    pendingWorkspace.current = workspaceId;
    setServerFieldError(null);
    setServerDraft(devServerDraft(project.dev_server));
    setEditing(project);
    setProjectModal(true);
  }
  function addProjectToWorkspace(workspaceId: string | null) {
    openProjectModal({ id: "", name: "", path: "", color: colors[db.projects.length % colors.length], policy: "inherit", account: null, last: null }, workspaceId);
  }
  // The one place staged files land in a composer: the new-thread composer or a thread's own draft.
  function addAttachments(target: string, files: Attachment[]) {
    const add = (old: Attachment[]) => mergeAttachments(old, files);
    if (target === "new") setNewAttachments(add); else setReplyAttachments(previous => ({ ...previous, [target]: add(previous[target] ?? []) }));
  }
  async function screenGrab(destination: ScreenGrabDestination, project?: string) {
    if (!native || grabbing.current) return;
    grabbing.current = true; setGrabbing(true); setError("");
    try {
      await runScreenGrab(destination, {
        invoke,
        currentThread: activeComposerTarget(),
        isLive: isComposerLive,
        project,
        openNewThread: target => target === undefined ? newThread() : newThreadInProject(target, true, true),
        addAttachments,
        focusComposer: target => setTimeout(() => (target === "new" ? newPrompt : composer).current?.focus(), 0),
        showError: setError,
        showNotice: setNotice,
      });
    } finally { grabbing.current = false; setGrabbing(false); }
  }
  async function stage(paths: string[], target: string) {
    if (!paths.length) return;
    await stageWith(target, () => invoke<Attachment[]>("stage_attachments", { paths }));
  }
  /** Pasted clipboard files: size limits are checked here, then the bytes are staged by `stage_pasted_files` for this exact conversation. */
  async function stagePasted(files: File[], target: string) {
    if (!files.length) return;
    await stageWith(target, async () => invoke<Attachment[]>("stage_pasted_files", { files: await preparePastedFiles(files) }));
  }
  async function stageWith(target: string, load: () => Promise<Attachment[]>) {
    if (!target) return;
    setStaging(n => n + 1);
    try {
      const files = await load();
      if (!isComposerLive(target)) { setNotice("Files were copied. Attach again in the intended conversation."); return; }
      addAttachments(target, files);
    } catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    finally { setStaging(n => n - 1); }
  }
  function isComposerLive(target: string) {
    return liveTargets.current.includes(target) || (target.startsWith("board-chat:") && Array.from(document.querySelectorAll<HTMLTextAreaElement>("textarea[data-thread-id]")).some(input => input.dataset.threadId === target)) || target === callChiefThreadRef.current || target === embeddedChiefThread() || Array.from(document.querySelectorAll<HTMLTextAreaElement>('[data-slot="sheet-content"][data-state="open"] textarea[data-thread-id]')).some(input => input.dataset.threadId === target);
  }
  function activeComposerTarget() {
    return document.querySelector<HTMLTextAreaElement>('[data-slot="sheet-content"][data-state="open"] textarea[data-thread-id]')?.dataset.threadId ?? targetRef.current;
  }
  /** Project whose dashboard card sits under a CSS-pixel point, or null (no card, or something such as a sheet covers it). */
  function projectCardAt(point: { x: number; y: number } | null): string | null {
    if (!point || typeof document.elementFromPoint !== "function") return null;
    const el = document.elementFromPoint(point.x, point.y);
    return el?.closest<HTMLElement>("[data-home-project]")?.dataset.homeProject ?? null;
  }
  /** Files dropped on a project card: open that project's new-thread composer with the files attached. Nothing is sent. */
  async function openProjectDrop(project: string, paths: string[]) {
    if (!paths.length) return;
    newThreadInProject(project, true, true);
    setStaging(n => n + 1);
    try { addAttachments("new", await invoke<Attachment[]>("stage_attachments", { paths })); }
    catch (e) {
      console.error("[native-drop] could not attach files dropped on project", { project, paths, error: e });
      setError(`Could not attach the dropped file${paths.length === 1 ? "" : "s"}: ${e instanceof Error ? e.message : String(e)}`);
    }
    finally { setStaging(n => n - 1); }
  }
  /** Thread id of the Master Chief conversation embedded in the Studio dashboard, when its composer is mounted. */
  function embeddedChiefThread() {
    return document.querySelector<HTMLTextAreaElement>('[data-studio-chief-thread] textarea[data-thread-id]')?.dataset.threadId ?? null;
  }
  function dropComposerTarget() {
    const sheet = document.querySelector<HTMLTextAreaElement>('[data-slot="sheet-content"][data-state="open"] textarea[data-thread-id]')?.dataset.threadId;
    if (sheet) return sheet;
    if (dialog === "new") return "new";
    // The Studio dashboard embeds the Master Chief conversation: files dropped on the dashboard go to its composer (project cards and navigation are matched before this).
    if (!dialog && home) { const embedded = embeddedChiefThread(); if (embedded) return embedded; }
    // During a dashboard call the call controls replace the Master Chief composer: files dropped on the dashboard / Master Chief page ride with the next call turn.
    if (!dialog && callChiefThreadRef.current && (home || commanderOpen || !selected)) return callChiefThreadRef.current;
    if (!dialog && selected) return selected;
    return null;
  }
  async function attach(target = activeComposerTarget()) {
    if (!native) return;
    const paths = await open({ multiple: true, directory: false, title: "Attach files" });
    if (paths) await stage(typeof paths === "string" ? [paths] : paths, target);
  }
  async function importProjects(paths: string[]) {
    if (satellite) { setError("Folders can't be imported from a satellite app. Use Browse to pick a folder on your original Mac."); return; }
    if (importingProjects.current || !paths.length) return;
    importingProjects.current = true;
    setProjectImportBusy(true);
    setError("");
    const imported: Project[] = [], failures: string[] = [];
    try {
      for (const path of new Set(paths)) {
        try {
          imported.push(await invoke<Project>("import_project", {
            path, color: colors[(db.projects.length + imported.length) % colors.length],
          }));
        } catch (e) { failures.push(`${path}: ${String(e)}`); }
      }
      if (imported.length) {
        await refresh();
        setProjectFilter(imported[imported.length - 1].id);
        setFilter("all"); setOlderPages({});
        setNotice(imported.length === 1 ? `${imported[0].name} is ready. Use + to start a thread.` : `${imported.length} project folders are ready.`);
      }
    } catch (e) { failures.push(String(e)); }
    finally {
      if (failures.length) setError(failures.join("\n"));
      importingProjects.current = false;
      setProjectImportBusy(false);
    }
  }
  useEffect(() => {
    if (!native) return;
    let off: (() => void) | undefined, disposed = false;
    void listenNativeDrops(getCurrentWindow().label, event => {
      if (event.type === "leave") {
        setProjectDropActive(false); setFileDropProject(null);
        cancelDropLeave();
        dropLeaveTimer.current = setTimeout(() => { dropLeaveTimer.current = null; setDropTarget(null); setDropCount(undefined); }, 80);
        return;
      }
      cancelDropLeave();
      if (event.type === "enter") setDropCount(event.paths?.length || undefined);
      else if (event.type === "drop") setDropCount(undefined);
      const cardPoint = toCssPoint(event.position, dropPositionScale(navigator.platform, window.devicePixelRatio));
      const cardProjectId = projectCardAt(cardPoint);
      if (event.type !== "over" || cardProjectId !== lastCardHit.current) {
        const hit = cardPoint && typeof document.elementFromPoint === "function" ? document.elementFromPoint(cardPoint.x, cardPoint.y) : null;
        console.debug("[native-drop] card hit", { type: event.type, point: cardPoint, projectId: cardProjectId, target: hit ? `${hit.tagName.toLowerCase()}${hit.className && typeof hit.className === "string" ? "." + hit.className.split(" ").join(".") : ""}` : null });
      }
      lastCardHit.current = cardProjectId;
      setFileDropProject(cardProjectId && event.type !== "drop" ? cardProjectId : null);
      if (cardProjectId) {
        setProjectDropActive(false); setDropTarget(null); setDropCount(undefined);
        if (event.type === "drop") void openProjectDrop(cardProjectId, event.paths);
        return;
      }
      const inNavigation = projectDropTarget(event.position,
        projectNavigation.current?.getBoundingClientRect(), dropPositionScale(navigator.platform, window.devicePixelRatio), settingsVisible || !!threadDialog || !!threadSheet || !!projectSheet);
      setProjectDropActive(event.type !== "drop" && inNavigation);
      const target = dropComposerTarget();
      const hover = event.type === "drop" || inNavigation || threadDialog ? null : target;
      setDropTarget(current => current === hover ? current : hover);
      const cssPoint = toCssPoint(event.position, dropPositionScale(navigator.platform, window.devicePixelRatio));
      if (event.type !== "over") console.debug("[native-drop]", { type: event.type, paths: "paths" in event ? event.paths?.length : undefined, position: event.position, inNavigation, target });
      if (event.type !== "drop") return;
      if (inNavigation) { void importProjects(event.paths); return; }
      if (threadDialog || !target) {
        console.debug("[native-drop] ignored", { reason: threadDialog ? "thread-dialog-open" : "no-conversation", dialog, selected, threadSheet, threadDialog: !!threadDialog });
        setNotice("Open a conversation first, then drop the file onto it.");
        return;
      }
      noteDrop(cssPoint);
      void stage(event.paths, target);
    }).then(f => { if (disposed) f(); else off = f; }).catch(e => { if (!disposed) setError(String(e)); });
    return () => { disposed = true; off?.(); };
  }, [native, satellite, dialog, threadDialog, threadSheet, selected, home, commanderOpen, db.projects.length]);
  function focusList() {
    if (listPanel.current?.isCollapsed()) listPanel.current.expand();
    const row =
      list.current?.querySelector<HTMLElement>('[aria-current="true"]') ||
      list.current?.querySelector<HTMLElement>(".task-row");
    if (row) row.focus();
    else search.current?.focus();
  }
  // Push-to-talk dictation: refresh settings on focus, hold the configured key to talk into the visible composer.
  const voiceShortcut = useSyncExternalStore(voice.subscribe, () => { const s = voice.getSnapshot().status; return s?.ready && s.shortcut !== "None" ? s.shortcut : ""; });
  useEffect(() => {
    if (!native) return;
    if (!/Mac/.test(navigator.platform)) return;
    void voice.refresh();
    const refresh = () => void voice.refresh();
    window.addEventListener("focus", refresh);
    return () => window.removeEventListener("focus", refresh);
  }, [native]);
  useHoldToTalk({
    canListen: () => !settingsVisible && !threadDialog && (dialog === "new" || !!selected),
    onText: text => {
      if (dialog === "new") { setDraft(previous => joinDictation(previous, text)); markVoice("new"); setTimeout(() => focusEnd(newPrompt.current), 0); }
      else if (selected) { updateDraft(selected, previous => joinDictation(previous, text)); markVoice(selected); setTimeout(() => focusEnd(composer.current), 0); }
    },
  });
  // "/" opens the global search (same as the titlebar search icon and ⌘K) unless the user is typing somewhere.
  useEffect(() => {
    const onSlash = (e: KeyboardEvent) => {
      if (e.key !== "/" || e.metaKey || e.ctrlKey || e.altKey || e.isComposing || e.defaultPrevented) return;
      const t = e.target as HTMLElement | null;
      if (t && (t.isContentEditable || /^(input|textarea|select)$/i.test(t.tagName))) return;
      if (threadDialog || settingsVisible || globalSearchOpen || document.querySelector('[role="menu"], [role="dialog"], .attachment-preview')) return;
      e.preventDefault(); setGlobalSearchOpen(true);
    };
    window.addEventListener("keydown", onSlash);
    return () => window.removeEventListener("keydown", onSlash);
  }, [threadDialog, settingsVisible, globalSearchOpen]);
  useEffect(() => {
    function key(e: KeyboardEvent) {
      const command = commandFor(e);
      if (threadDialog || document.querySelector('[role="menu"], .attachment-preview')) return;
      if (settingsVisible) {
        if (command === "home") { e.preventDefault(); goHome(); return; }
        if (settingsVisible && e.key === "Escape" && !e.isComposing && !document.querySelector('[role="listbox"], [role="dialog"]')) {
          e.preventDefault();
          if (dialog === "accounts") finishAccounts();
          else if (dialog === "project") setDialog("projects");
          else { setDialog(null); setTimeout(focusList, 0); }
        }
        return;
      }
      if (windowThread && command && !["terminal", "composer", "attach", "stop", "level-smarter", "level-faster", "assistant-next", "assistant-previous"].includes(command)) { e.preventDefault(); return; }
      if (command) {
        e.preventDefault();
        switch (command) {
          case "home": goHome(); break;
          case "schedules": setDialog("schedules"); break;
          case "fork": forkThread(); break;
          case "split": if (!narrow) setView(toggleSplit); break;
          case "terminal": if (native) terminalPanel.toggle(); break;
          case "new":
            newThread();
            break;
          case "search":
            setGlobalSearchOpen(true);
            break;
          case "settings":
            setDialog("settings");
            break;
          case "accounts":
            setDialog("usage");
            break;
          case "projects":
            addProject();
            break;
          case "list":
            focusList();
            break;
          case "composer":
            (document.querySelector<HTMLTextAreaElement>('[data-slot="sheet-content"][data-state="open"] .chat-composer textarea') ?? (dialog === "new" ? newPrompt : composer).current)?.focus();
            break;
          case "attention":
            setFilter("attention");
            focusList();
            break;
          case "attach":
            void attach();
            break;
          case "stop":
            if (task && busy(task))
              void action(() => runPending(task.id, "stop", async () => { await invoke("stop", { session: task.id }); }));
            break;
          case "help":
            setDialog("help");
            break;
          case "level-smarter":
          case "level-faster":
          case "assistant-next":
          case "assistant-previous": {
            // Same disabled rule and same selection values as the thread composer's picker.
            // The side sheet overlays the page, so its thread owns the composer the user sees; otherwise the focused pane (`task`).
            const thread = (threadSheet && db.sessions.find(t => t.id === threadSheet)) || task;
            if (!thread || working || thread.status === "archived" || thread.archived || thread.deleted_at != null) break;
            setReplySelections(previous => {
              const current = replySelectionFor(thread, previous);
              const agentId = current.agent || thread.account;
              if (command === "assistant-next" || command === "assistant-previous") {
                const ordered = orderedAssistants(db.accounts.map(a => ({ id: a.id, label: agentDisplayName(a), account: a })));
                const next = stepAssistant(ordered.map(o => o.id), agentId, command === "assistant-next" ? "next" : "previous");
                if (!next) return previous;
                const provider = db.accounts.find(a => a.id === agentId)?.provider;
                return { ...previous, [thread.id]: { agent: next, model: assistantSwitchModel(provider, current.model), effort: "default" } };
              }
              const provider = db.accounts.find(a => a.id === agentId)?.provider;
              const level = provider ? stepLevel(current.model, command === "level-smarter" ? "smarter" : "faster") : null;
              if (!level) return previous;
              return { ...previous, [thread.id]: levelSelection(current, provider, level, [], db.preferences.model_configuration) };
            });
            break;
          }
        }
      } else if (
        e.key === "Escape" &&
        !e.isComposing &&
        !threadSheet &&
        !document.querySelector('[role="listbox"]')
      ) {
        e.preventDefault();
        setSelected("");
        setTimeout(focusList, 0);
      }
    }
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [dialog, threadDialog, task, db, projectFilter, narrow, threadSheet, working]);
  /** Private launches need a provider the host supports and an ordinary project (not Master Chief or a project manager). */
  const privateBlockedReason = !supportsPrivateThread(newAccount?.provider) ? PRIVATE_UNSUPPORTED_HINT
    : destination && (isChiefProject(destination) || isManagerProject(destination)) ? "Private threads are not available for Master Chief or project managers." : "";
  /** The text moves with the switch, so flipping it never loses what was typed (the private draft is never saved to disk). */
  function setNewThreadPrivate(next: boolean) {
    if (next === newPrivate) return;
    const from = newDraftKey, to = newThreadDraftKey(projectId, next);
    const text = getDraft(from);
    setNewPrivate(next);
    if (text) { setThreadDraft(to, text); setThreadDraft(from, ""); }
  }
  async function start(e?: FormEvent) {
    e?.preventDefault();
    if (!db.accounts.length) {
      openAccounts();
      return;
    }
    if (!native || working || staging || !newAccount || !destination || !draft.trim()) return;
    // Never downgrade a private launch to an ordinary one: with private on and no supported account, nothing is sent.
    if (newPrivate && privateBlockedReason) { setError(privateBlockedReason); return; }
    const stayHome = fromHomeCard.current;
    const sentNavigation = navigationRevision.current;
    // Remember what was sent with: the next new thread for this agent starts from it, across restarts.
    if (destination && isChiefProject(destination)) setCommanderSelection({ account: effective, model: model.trim(), effort, speed: speed === "fast" ? "fast" : undefined });
    else setHomeSelections(previous => ({ ...previous, [effective]: { model: model.trim(), effort, speed: speed === "fast" ? "fast" : undefined } }));
    // Not behind the global action lock: the composer can start thread after thread without waiting for an earlier launch.
    const requestId = draftRequest.current;
    if (launches[requestId]) return;
    const sentDraftKey = newDraftKey, sentPrompt = draft, sentAttachments = newAttachments;
    setError("");
    setNewAttachments([]);
    try {
      await launchThread({
        select: !stayHome, present: true,
        onCreated: stayHome ? id => {
          if (navigationRevision.current === sentNavigation) { setHomeCreatedThread(id); setDialog(null); }
        } : undefined,
        project: projectId, account: effective, prompt: draft, attachments: sentAttachments, requestId,
        options: { permission_mode: effectivePermissionMode(newAccount?.provider, permissionMode), worktree: newPrivate ? false : worktree, ...(newPrivate ? { private: true } : {}), model: model.trim() || null, effort: effort === "default" || !["codex","claude"].includes(db.accounts.find(a => a.id === effective)?.provider || "") ? null : effort, speed: speed === "fast" ? "fast" : null, attachments: sentAttachments.map(f => f.id), request_id: requestId, ...agentChoice(agentTouched), ...firstPickOption(!!destination && isChiefProject(destination), model) },
      });
      if (getDraft(sentDraftKey) === sentPrompt) setThreadDraft(sentDraftKey, "");
      await refresh();
      endPending(requestId);
    } catch (e) {
      console.error(JSON.stringify({ event: "desktop.action_failed", error: String(e) }));
      setError(String(e));
      // Give the files back only if the user is still on this composer; a different composer owns the attachment strip now.
      if (draftRequest.current === requestId) setNewAttachments(current => current.length ? current : sentAttachments);
    }
  }
  /** The single launch path: used by the New thread composer and by Home's per-project prompt. */
  async function launchThread({ project, account, prompt, attachments, requestId, options, select = true, present = select, onCreated, managed, fresh = false }: {
    /** Set when `project` is a project manager that `db` does not know yet (just created): the project it manages. */
    managed?: string;
    project: string; account: string; prompt: string; attachments: Attachment[]; requestId: string; options: LaunchOptions;
    /** False for Home tiles: the thread appears in the snapshot but is not opened, so Home stays put. */
    select?: boolean;
    present?: boolean;
    onCreated?: (id: string) => void;
    /** A Master Chief launch starts a new thread instead of continuing the main Master Chief thread. */
    fresh?: boolean;
  }) {
    const isPrivate = options.private === true;
    const preview: Session = {
      id: "pending-launch", project, account,
      title: isPrivate ? PRIVATE_THREAD_TITLE : prompt.trim().split("\n")[0].slice(0, 100), status: "starting",
      updated: Date.now(), provider_id: null, pending: null, error: null,
      messages: [{ id: requestId, role: "user", text: prompt, attachments }],
    };
    const sentNavigation = navigationRevision.current;
    if (present) setLaunches(current => ({ ...current, [requestId]: preview }));
    // A private launch gets no sidebar "Sending…" row: nothing about it appears in any list.
    if (!isPrivate) setPendingLaunches(list => [{ id: requestId, project, title: pendingTitle(prompt) }, ...list]);
    try {
      const commander = db.projects.find(p => p.id === project)?.kind === "commander";
      const managerFor = managed ?? db.projects.find(p => p.id === project && isManagerProject(p))?.manages ?? undefined;
      const existing = commander && !fresh ? (await commanderApi.state()).thread_id : null;
      const sid = await invoke<string>("launch", { project, account: existing ? null : account, prompt, options, existing });
      onCreated?.(sid);
      if (!isPrivate) setPendingLaunches(list => list.map(p => p.id === requestId ? { ...p, threadId: sid } : p));
      if (present) setLaunches(current => ({ ...current, [requestId]: { ...preview, id: sid } }));
      if (select && navigationRevision.current === sentNavigation) {
        if (commander) { setSelected(sid); commanderThread.current = sid; setManagerOpen(null); setCommanderOpen(true); }
        else if (managerFor) { setSelected(sid); commanderThread.current = sid; setCommanderOpen(false); setManagerOpen(managerFor); }
        else {
          openThread(sid);
          // Launched from the draft with no page behind it: the sheet opens over the dashboard, not over a blank layout.
          if (!narrow && !selected && !home && !pane && !scheduleView && !commanderOpen && !managerOpen) setHome(true);
        }
        setDialog(null);
      }
      return sid;
    } catch (error) {
      if (present) setLaunches(({ [requestId]: _failed, ...rest }) => rest);
      endPending(requestId);
      throw launchErrorMessage(String(error), db);
    }
  }
  // These controllers belong to the workspace, even when neither conversation is rendered.
  const callTask = db.sessions.find(t => t.id === requestedThreadCall?.id);
  // Only calls whose destination thread is Master Chief or a project manager carry screen focus.
  const callToChief = !!callTask && db.projects.some(p => p.id === callTask.project && isChiefProject(p));
  const threadVoiceCall = useVoiceCall({
    threadId: requestedThreadCall?.id ?? "desktop-thread-call",
    coarse: true, // the workspace never draws mic levels; CallStage reads them itself
    enabled: native && !!callTask,
    thread: {
      isBusy: () => busy(callTask),
      stopTurn: async () => { if (callTask) { await invoke("stop", { session: callTask.id }); await refresh(); } },
      sendText: (text, _attachments, options) => {
        if (!callTask) return Promise.reject(new Error("The call's conversation is unavailable."));
        return send(callTask, undefined, true, text, undefined, undefined, false, focusSendOptions(callToChief, options).focus);
      },
      macCommander: navigator.platform.startsWith("Mac") && db.projects.some(p => p.id === callTask?.project && p.kind === "commander"),
      ...(callToChief ? { getFocus: macFocus.getFocus } : {}),
      purgeVoiceQueue: async () => { if (await purgeVoiceQueued(db.queues?.find(q => q.session === requestedThreadCall?.id))) await refresh(); },
    },
    view: { busy: busy(callTask), messages: callTask?.messages ?? [], failed: threadFailure(callTask) },
  });
  useEffect(() => {
    if (requestedThreadCall && callTask) threadVoiceCall.start();
  }, [requestedThreadCall, !!callTask]);
  const newCallDraft = useRef<{ project: string; account: string; draftId: string; requestId: string; options: LaunchOptions } | null>(null);
  const newCallOptions = (): LaunchOptions => ({
    permission_mode: effectivePermissionMode(newAccount?.provider, permissionMode), worktree: newPrivate ? false : worktree, ...(newPrivate ? { private: true } : {}), model: model.trim() || null,
    effort: effort === "default" ? null : effort, speed: speed === "fast" ? "fast" : null, ...agentChoice(agentTouched),
  });
  const newCallSession = db.sessions.find(t => t.id === newCallThread.current) ?? launchList.find(l => l.id === newCallThread.current);
  const newCallToChief = !!destination && isChiefProject(destination);
  const newVoiceCall = useVoiceCall({
    threadId: "new-thread-call",
    coarse: true,
    enabled: native && dialog === "new" && !!newAccount && !!destination && !working,
    thread: {
      isBusy: () => !!newCallSession && busy(newCallSession),
      stopTurn: async () => { if (newCallThread.current) { await invoke("stop", { session: newCallThread.current }); await refresh(); } },
      macCommander: navigator.platform.startsWith("Mac") && destination?.kind === "commander",
      ...(newCallToChief ? { getFocus: macFocus.getFocus } : {}),
      sendText: async (prompt, _attachments, options) => {
        const focus = focusSendOptions(newCallToChief, options).focus;
        if (newCallThread.current) {
          if (!newCallSession) throw new Error("The new conversation is still loading.");
          return send(newCallSession, undefined, true, prompt, undefined, undefined, false, focus);
        }
        const target = newCallDraft.current;
        if (!target || actionLock.current) throw new Error("Could not start the call’s conversation.");
        const stillInDraft = dialog === "new" && draftRequest.current === target.draftId && !threadSheet;
        actionLock.current = true; setWorking(true);
        try {
          await launchThread({ onCreated: id => { newCallThread.current = id; }, project: target.project, account: target.account, prompt, attachments: [], requestId: target.requestId,
            select: stillInDraft, options: { ...target.options, ...(focus ? { focus } : {}), attachments: [], request_id: target.requestId } });
          await refresh();
          return "launch";
        } finally { actionLock.current = false; setWorking(false); }
      },
    },
    view: { busy: !!newCallSession && busy(newCallSession), messages: newCallSession?.messages ?? [], failed: threadFailure(newCallSession) },
  });
  const newStage = useCallStage(!!newVoiceCall.snapshot?.active);
  useEffect(() => {
    if (!newVoiceCall.snapshot?.active) { newCallThread.current = null; newCallDraft.current = null; }
  }, [newVoiceCall.snapshot?.active]);
  const callThreadId = threadVoiceCall.snapshot?.active ? callTask?.id : newCallThread.current;
  const onCallThread = callThreadId && (threadSheet ? threadSheet === callThreadId
    : !settingsVisible && !boardSheet && !projectSheet && (homeCreatedThread === callThreadId || !pane && !homeActive && dialog !== "new" && openIds.includes(callThreadId)));
  const onCallDraft = !callThreadId && dialog === "new" && !threadSheet && !settingsVisible;
  const awayCall = threadVoiceCall.snapshot?.active && !onCallThread ? threadVoiceCall
    : newVoiceCall.snapshot?.active && !onCallThread && !onCallDraft ? newVoiceCall : null;
  const returnToCall = () => {
    if (callThreadId) { openThreadAsPage(callThreadId); return; }
    setThreadSheet(null); setPane(null); setDialog("new"); newStage.reopen();
  };
  const callIndicator = awayCall?.snapshot && <CallReturnPill label={(awayCall.snapshot.windowSharing?.enabled ? "Window sharing on · " : "") + callPhaseLabel(callPhase(awayCall.snapshot, busy(callTask ?? newCallSession)))} onReturn={returnToCall} onEnd={awayCall.end} />;
  // Home prompt: same launch path and defaults as a fresh New thread draft (the resolved project account,
  // saved worktree preference, current default permission mode). Errors propagate to the tile.
  // Master Chief launches (dashboard cluster / mic) use its own stored pick, not the shared Home selection.
  const homePlan = (project: string, account = homeAccount) => {
    const pick = db.projects.some(p => p.id === project && isChiefProject(p)) ? storedCommanderSelection(commanderSelection, db.accounts) : null;
    return pick ? resolveHomeLaunch(db, project, permissionMode, { [pick.account]: pick }, pick.account) : resolveHomeLaunch(db, project, permissionMode, homeSelections, account);
  };
  const homePlanAccount = (project: string) => { const plan = homePlan(project); return plan.ok ? plan.account : ""; };
  const resolveHomeTile = (project: string, account = homeAccount) => homePlan(project, account);
  async function createHomeThread(project: string, prompt: string, agent?: string, onCreated?: (id: string) => void, callPick?: AgentSelection, extraOptions?: Record<string, unknown>): Promise<string> {
    if (!native) throw new Error("Open the Freddai desktop app to start threads.");
    const plan = agent ? homePlan(project, agent) : resolveHomeTile(project);
    if (!plan.ok) { if (!db.accounts.length) openAccounts(); throw new Error(plan.reason); }
    // Deliberately not behind actionLock/working: each dictated create is independent, so a second card never waits for (or loses its transcript to) the first.
    const requestId = crypto.randomUUID();
    try {
      await launchThread({
        project: plan.project, account: plan.account, prompt, attachments: [], requestId, select: false, onCreated,
        options: { ...extraOptions, ...agentChoice(!!agent && agent !== homePlanAccount(project)), permission_mode: plan.permission_mode, worktree: plan.worktree, model: plan.model, effort: plan.effort, speed: plan.speed, ...(callPick?.model ? { model: callPick.model, effort: callPick.effort === "default" ? null : callPick.effort, speed: callPick.speed === "fast" ? "fast" : null, update_agent_controls: true, call_model_override: true } : {}), attachments: [], request_id: requestId },
      });
      await refresh();
    } finally { endPending(requestId); } // idempotent filter: also runs after launchThread's own catch
    return prompt.trim().split("\n")[0].slice(0, 100);
  }
  /** Dashboard command center launch: new thread in the project with the card's agent/model/difficulty. Never goes through Commander. */
  async function launchCommand({ projectId, accountId, model, effort, speed: launchSpeed, prompt }: { projectId: string; accountId: string; model: string; effort: string; speed?: string; prompt: string }) {
    if (!native) throw new Error("Open the Freddai desktop app to start threads.");
    const account = db.accounts.find(a => a.id === accountId);
    if (!account) throw new Error("The selected agent account no longer exists.");
    const base = resolveHomeLaunch(db, projectId, permissionMode, {}, accountId);
    if (!base.ok) throw new Error(base.reason);
    if (actionLock.current) throw new Error("Another action is still running.");
    actionLock.current = true; setWorking(true); setError("");
    try {
      const requestId = crypto.randomUUID();
      await launchThread({
        project: projectId, account: accountId, prompt, attachments: [], requestId, select: false,
        options: { ...agentChoice(accountId !== homePlanAccount(projectId)), permission_mode: base.permission_mode, worktree: base.worktree, model: model.trim() || null, effort: effort === "default" || !["codex", "claude"].includes(account.provider) ? null : effort, speed: launchSpeed === "fast" ? "fast" : null, attachments: [], request_id: requestId },
      });
      await refresh();
      endPending(requestId);
    } finally { actionLock.current = false; setWorking(false); }
  }
  // The one place a pending permission / question is answered: Home queue, approval toasts and the details modal all call this.
  async function respondPending(thread: Session, allow: boolean, answers: Record<string, unknown>, scope?: "session") {
    await invoke("respond", { session: thread.id, requestId: JSON.stringify(thread.pending?.request_id ?? thread.pending?.id), allow, answers, scope: scope ?? null });
    await refresh().catch(() => {});
  }
  const [approvalDetails, setApprovalDetails] = useState<string | null>(null);
  const approvalSession = approvalDetails ? approvalSessions.find(t => t.id === approvalDetails) ?? null : null;
  const providerOf = (t: Session) => db.accounts.find(a => a.id === t.account)?.provider || "codex";
  // Approval toasts are app-level: never over a thread view. A thread sheet or full thread page shows its own request inline, and the
  // toasts reappear (still pending) once the user is back on the dashboard / a basic view.
  const threadViewOpen = !!threadSheet || (!(home || dialog === "new" || scheduleView || pane) && openIds.length > 0);
  const approvals = useMemo(() => approvalRequests(approvalSessions, t => db.accounts.find(a => a.id === t.account)?.provider || "codex"), [approvalSessions, db.accounts]);
  // Answered elsewhere (or the host dropped it) while the modal was open: close it.
  useEffect(() => { if (approvalDetails && !approvalSession?.pending) setApprovalDetails(null); }, [approvalDetails, approvalSession?.pending]);
  const [restartPhase, setRestartPhase] = useState<RestartPhase | null>(null);
  const restarting = restartPhase?.kind === "restarting";
  const restartDoneTimer = useRef<number | undefined>(undefined);
  const appUpdate = useAppUpdate(native, () => saveDraftsForRestart(""));
  const appUpdateBanner = updateBanner(appUpdate.state);
  const [interruptedDismissed, setInterruptedDismissed] = useState(false);
  const interruptedList = interruptedThreads(generalSessions).filter(t => threadCapabilities(t, db.accounts.some(a => a.id === t.account)).resume);
  useEffect(() => { if (interruptedList.length === 0) setInterruptedDismissed(false); }, [interruptedList.length]);
  async function restartNow() {
    window.clearTimeout(restartDoneTimer.current);
    const before = runningThreadCount(db);
    const sessionsBefore = db.sessions;
    setRestartPhase({ kind: "restarting", count: before });
    try {
      const result = await invoke<RestartResult>("restart_host_now");
      console.info(JSON.stringify({ event: "host_upgrade.forced", interrupted: result.interrupted, forced: result.forced }));
      const targets = autoResumeTargets(result.resume, sessionsBefore, isCarriedOver);
      setRestartPhase({ kind: "restarting", count: targets.length });
      const { resumed, failures } = await resumeAll(targets, t => resumeThread(t));
      await invoke("restart_resume_done", { resumed, failed: failures.map(f => f.id) }).catch(e => console.error(JSON.stringify({ event: "host.restart_resume_done_failed", error: String(e) })));
      await refresh().catch(() => {});
      setRestartPhase({ kind: "done", text: restartDoneNotice(resumed, failures.length) });
      restartDoneTimer.current = window.setTimeout(() => setRestartPhase(p => p?.kind === "done" ? null : p), failures.length ? 15000 : 3000);
    } catch (e) {
      console.error(JSON.stringify({ event: "host_upgrade.force_failed", error: String(e) }));
      setRestartPhase({ kind: "failed", error: restartFailedNotice(String(e)) });
    }
  }
  // The native layer replaced a background host that predates the current macOS login session (e.g. after a
  // WindowServer crash). It already restarted it; here we resume the interrupted threads and say so, or show the error.
  async function handleSessionRestart(n: HostSessionRestart) {
    window.clearTimeout(restartDoneTimer.current);
    const ack = () => invoke("host_session_restart_ack").catch(e => console.error(JSON.stringify({ event: "host_session.ack_failed", error: String(e) })));
    if (n.error) {
      console.error(JSON.stringify({ event: "host_session.replace_failed", error: n.error }));
      setRestartPhase({ kind: "failed", error: sessionRestartFailedNotice(n.error), label: RESTART_NOW_LABEL });
      await ack();
      return;
    }
    try {
      const fresh = await fetchSnapshot();
      const targets = autoResumeTargets(n.resume ?? [], fresh.sessions, isCarriedOver);
      setRestartPhase({ kind: "restarting", count: targets.length });
      const { resumed, failures } = await resumeAll(targets, t => resumeThread(t));
      await invoke("restart_resume_done", { resumed, failed: failures.map(f => f.id) }).catch(e => console.error(JSON.stringify({ event: "host.restart_resume_done_failed", error: String(e) })));
      await ack();
      await refresh().catch(() => {});
      setRestartPhase({ kind: "done", text: sessionRestartDoneNotice(resumed, failures.length) });
      restartDoneTimer.current = window.setTimeout(() => setRestartPhase(p => p?.kind === "done" ? null : p), failures.length ? 15000 : 8000);
    } catch (e) {
      console.error(JSON.stringify({ event: "host_session.resume_failed", error: String(e) }));
      setRestartPhase({ kind: "failed", error: sessionRestartFailedNotice(String(e)), label: RESTART_NOW_LABEL });
      await ack();
    }
  }
  const sessionRestartLatest = useRef(handleSessionRestart);
  sessionRestartLatest.current = handleSessionRestart;
  const sessionRestartBusy = useRef(false);
  useEffect(() => {
    if (!native) return;
    let stopped = false;
    const check = async () => {
      if (sessionRestartBusy.current) return;
      const n = await invoke<HostSessionRestart | null>("host_session_restart_notice").catch(() => null);
      if (stopped || !n) return;
      sessionRestartBusy.current = true;
      try { await sessionRestartLatest.current(n); } finally { sessionRestartBusy.current = false; }
    };
    void check();
    const id = window.setInterval(() => void check(), 5000);
    return () => { stopped = true; window.clearInterval(id); };
  }, [native]);
  async function resumeThread(task: Session, prompt = "Continue where you left off.") {
    if (db.queues?.some(q => q.session === task.id)) await invoke("queue_action", { session: task.id, action: "pause", message: null });
    await invoke("launch", { project: task.project, account: null, existing: task.id, prompt, options: { request_id: crypto.randomUUID() } });
  }
  async function resumeAllInterrupted() {
    await action(async () => {
      const { failures } = await resumeAll(interruptedList, t => runPending(t.id, "resume", () => resumeThread(t)));
      await refresh();
      if (failures.length) throw new Error(resumeFailureMessage(failures));
    });
  }
  const queuedCountFor = (task: Session) => db.queues?.find(q => q.session === task.id)?.messages.filter(m => !isCompletionNotice(m)).length ?? 0;
  /** `override` sends that exact text (voice call) instead of the draft: the draft and attachments stay untouched and failures throw to the caller. */
  async function send(task: Session, e?: FormEvent, steer = false, override?: string, overrideAttachments: Attachment[] = [], selectionOverride?: AgentSelection, retryFailed = false, focus?: CallFocusWire): Promise<CallDelivery | void> {
    e?.preventDefault();
    // A just-picked selection (failed-turn retry) is not in `replySelections` yet: this call's closure still holds the old one.
    const picked = selectionOverride ?? replySelectionFor(task);
    // The connection this message goes to: the picked replacement (core re-pins the thread), else the thread's own. Unknown/removed ids stay undefined and block the send.
    const taskAccount = db.accounts.find(a => a.id === (picked.agent || task.account)), reply = override ?? getDraft(task.id), attachments = override === undefined ? replyAttachments[task.id] ?? [] : overrideAttachments;
    if (override !== undefined) {
      let delivery: CallDelivery | undefined;
      if (!native || !taskAccount || task.status === "archived" || !!task.archived || task.deleted_at != null) throw new Error("This thread cannot receive messages right now.");
      if (!reply.trim() && !attachments.length) return;
      if (actionLock.current) throw new Error("Another action is still running.");
      actionLock.current = true; setWorking(true);
      try {
        const requestId = replyRequest(task.id);
        const command = !retryFailed && classifyDesktopSend({ task, id: requestId, outgoing, sessions: snapshot.sessions, queues: snapshot.queues, queuedCount: queuedCountFor(task) }) === "queue" ? "queue_message" : "launch";
        // An in-place retry re-runs the failed message: the host keeps its one copy, so no optimistic duplicate is shown.
        if (!retryFailed) setOutgoing(old => [...old, { thread: task.id, message: { id: requestId, role: "user", text: reply, attachments, delivery: "Sending…" }, queued: command === "queue_message" && !steer, options: { attachments: attachments.map(f => f.id) }, ordinal: task.messages.filter(m => m.role === "user" && m.text === reply).length + 1 }]);
        try {
          const args = {
            session: task.id, project: task.project, account: null, prompt: reply,
            options: { queue_if_busy: true, ...(focus ? { focus } : {}), ...(!retryFailed && ownerPickOption(task, selectionOverride ?? replySelections[task.id])), agent: picked.agent, ...replyPermissionOption((db.accounts.find(a => a.id === picked.agent) || taskAccount).provider, task.id), model: picked.model.trim() || null, effort: picked.effort === "default" ? null : picked.effort, update_agent_controls: true, speed: picked.speed === "fast" ? "fast" : null, attachments: attachments.map(f => f.id), request_id: requestId, ...(retryFailed ? { retry_failed: true } : {}) },
            existing: task.id,
          };
          delivery = await deliverCallText({
            busy: steer && busy(task),
            steer: () => invoke("steer_message", args),
            send: async () => { await invoke(command, args); return command === "queue_message" ? "queue" : "launch"; },
          });
        } catch (error) {
          setOutgoing(old => old.filter(m => m.message.id !== requestId));
          throw launchErrorMessage(String(error), db);
        }
        replyPermissionSent(task.id);
        setOutgoing(old => old.map(m => m.message.id === requestId ? { ...m, message: { ...m.message, delivery: "Sent · syncing…" } } : m));
        delete replyRequests.current[task.id];
        await refresh();
      } finally { actionLock.current = false; setWorking(false); }
      return delivery;
    }
    // "!command" runs in the thread's terminal panel instead of going to the agent ("!!" sends a literal "!" message).
    const terminalCwd = task.working_dir || db.projects.find(p => p.id === task.project)?.path;
    if (native && terminalCwd && !attachments.length && /^!(?!!)/.test(reply) && reply.slice(1).trim()) {
      runInTerminal(terminalCwd, reply.slice(1).trim());
      setThreadDraft(task.id, "");
      return;
    }
    if (!native || working || staging || !taskAccount || (task.status === "archived" || !!task.archived || task.deleted_at != null) || !reply.trim()) return;
    const quote = quoteDrafts.quotes[task.id];
    await action(async () => {
      const requestId = replyRequest(task.id);
      const command = steer && busy(task) ? "steer_message" : classifyDesktopSend({ task, id: requestId, outgoing, sessions: snapshot.sessions, queues: snapshot.queues, queuedCount: queuedCountFor(task) }) === "queue" ? "queue_message" : "launch";
      setOutgoing(old => [...old, { thread: task.id, message: { id: requestId, role: "user", text: reply, attachments, delivery: "Sending…", ...(quote ? { quotes: [quote] } : {}) }, queued: command === "queue_message", options: { attachments: attachments.map(f => f.id), ...(quote ? { quote } : {}) }, ordinal: task.messages.filter(m => m.role === "user" && m.text === reply).length + 1 }]);
      setThreadDraft(task.id, "");
      quoteDrafts.clear(task.id);
      setReplyAttachments(previous => ({ ...previous, [task.id]: [] }));
      try {
        await invoke(command, {
        session: task.id,
        project: task.project,
        account: null,
        prompt: reply,
        options: { queue_if_busy: true, ...(command === "queue_message" && busy(task) ? { auto_dispatch: true } : {}), ...ownerPickOption(task), agent: replySelectionFor(task).agent, ...replyPermissionOption((db.accounts.find(a => a.id === replySelectionFor(task).agent) || taskAccount).provider, task.id), model: replySelectionFor(task).model.trim() || null, effort: replySelectionFor(task).effort === "default" ? null : replySelectionFor(task).effort, update_agent_controls: true, speed: replySelectionFor(task).speed === "fast" ? "fast" : null, attachments: attachments.map(f => f.id), ...(quote ? { quote } : {}), request_id: requestId },
        existing: task.id,
      });
      } catch (error) {
        if (quote) quoteDrafts.restore(task.id, quote);
        setOutgoing(old => old.filter(m => m.message.id !== requestId));
        updateDraft(task.id, previous => previous ? `${reply}\n${previous}` : reply);
        setReplyAttachments(previous => ({ ...previous, [task.id]: [...attachments, ...(previous[task.id] || [])] }));
        throw launchErrorMessage(String(error), db);
      }
      replyPermissionSent(task.id);
      setOutgoing(old => old.map(m => m.message.id === requestId ? { ...m, message: { ...m.message, delivery: "Sent · syncing…" } } : m));
      delete replyRequests.current[task.id];
      await refresh();
    });
  }
  async function queueMoveFor(task: Session, id: string, before: string | null) {
    await invoke("queue_action", { session: task.id, action: "move", message: id, prompt: null, before });
    await refresh();
  }
  async function queueActionFor(task: Session, queueAction: string, message?: string, prompt?: string) {
    if (queueAction === "delete") {
      // Not gated by the global action lock/working flag: deleting must work while a turn or another action runs. Errors propagate to the queue UI.
      await invoke("queue_action", { session: task.id, action: "delete", message: message || null, prompt: null });
      await refresh();
      return true;
    }
    return action(async () => {
      await invoke("queue_action", { session: task.id, action: queueAction, message: message || null, prompt: prompt ?? null });
      await refresh();
      return true;
    });
  }
  const commanderProject = db.projects.find(p => p.kind === "commander");
  const commanderProjectId = commanderProject?.id;
  const assistantName = commanderProject?.name || commanderData.state?.project.name || "Master Chief";
  const sorted = listSessions.filter(t => !isCommanderThread(t, commanderProjectId))
    .sort(compareThreadRecency)
    .filter(
      (t) =>
        threadVisibility(t, filter) &&
        (!activeWorkspace || activeWorkspace.projects.includes(t.project)) &&
        (projectFilter === "all" || t.project === projectFilter) &&
        (["all", "archived", "deleted"].includes(filter) ||
          (filter === "attention" &&
            ["waiting", "failed", "interrupted"].includes(threadListStatus(t, read))) ||
          (filter === "unread" && threadListStatus(t, read) === "unread") ||
          (filter === "running" && busy(t)) ||
          (filter === "failed" && t.status === "failed") ||
          (filter === "done" && threadListStatus(t, read) === "done") ||
          (filter === "scheduled" && !!t.options?.scheduled)),
    );
  const defaultProjectOrder = [...new Set([
    ...sorted.map((t) => t.project),
    ...(filter === "all" ? workspaceProjects.filter(p =>
      (projectFilter === "all" || projectFilter === p.id),
    ).map(p => p.id) : []),
  ])];
  // The Commander project always sorts first.
  const fullProjectOrder = [...new Set([
    ...(commanderProjectId ? [commanderProjectId] : []),
    ...savedProjectOrder.filter(id => listProjects.some(p => p.id === id)),
    ...defaultProjectOrder,
    ...listProjects.map(p => p.id),
  ])];
  // The dashboard ignores sidebar workspace/project/status/search filters: its order comes from every visible thread and every project.
  // Shared with the phone/tablet dashboard (`orderDashboardProjects`) so both show the same card order.
  const dashboardProjectOrder = [...new Set([
    ...(commanderProjectId ? [commanderProjectId] : []),
    ...orderDashboardProjects(listProjects, listSessions.filter(t => !isCommanderThread(t, commanderProjectId) && threadVisibility(t, "all")), savedProjectOrder).map(p => p.id),
  ])];
  const statusFilterLabels: Record<string, string> = { all: "All threads", attention: "Needs attention", unread: "Unread", running: "Running", failed: "Failed", done: "Finished", scheduled: "Scheduled runs", archived: "Archived", deleted: "Deleted" };
  const filterChips: ActiveFilterChip[] = [
    ...(activeWorkspace ? [{ kind: "workspace" as const, label: activeWorkspace.name, onClear: () => { setWorkspaceFilter("all"); setProjectFilter("all"); setOlderPages({}); setFilter("all"); } }] : []),
    ...(projectFilter !== "all" ? [{ kind: "project" as const, label: db.projects.find(p => p.id === projectFilter)?.name || projectFilter, onClear: () => { setProjectFilter("all"); setOlderPages({}); } }] : []),
    ...(filter !== "all" ? [{ kind: "status" as const, label: statusFilterLabels[filter] || filter, onClear: () => { setFilter("all"); setOlderPages({}); } }] : []),
  ];
  const projectOrder = fullProjectOrder.filter(id => id !== commanderProjectId && defaultProjectOrder.includes(id));
  function moveProjectGroup(id: string, target: string, after: boolean) {
    if (id === target) return;
    const next = fullProjectOrder.filter(p => p !== id);
    const index = next.indexOf(target);
    if (index < 0) return;
    next.splice(index + (after ? 1 : 0), 0, id);
    setSavedProjectOrder(next);
    if (native) {
      projectOrderVersion.current++; projectOrderWrites.current++;
      void invoke("save_project_order", { order: next }).catch(e => setError(String(e))).finally(() => { projectOrderWrites.current--; });
    }
  }
  // Two buckets: active (live) rows, then an unlabeled continuation of the newest `recentFinished` read/finished rows (per project when grouped,
  // across all projects when flat), then older rows revealed OLDER_PAGE_SIZE at a time. Selection never moves a row between buckets;
  // only a selected row that would be hidden under "older" is appended to Recent so the open thread stays visible.
  const recentFinished = sanitizeRecentCount(recentFinishedPref);
  const buckets = bucketThreads(sorted, {
    read, selected, recentCount: recentFinished, scope: grouped ? "grouped" : "flat", hideRead, filter, pinned: secondary,
    queued: t => db.queues?.find(q => q.session === t.id)?.messages.filter(m => !isBackgroundWake(m)).length ?? 0,
  });
  // "Recent" is one flat list across every project, newest first; it honours the same search/project/status filters as the project view.
  const navView = asThreadNavView(storedNavView);
  const recent = selectRecentThreads(sorted, recentPages, DESKTOP_RECENT_PAGING);
  // Diagnostic: an empty Recent tab while the host has threads. Logs how many survive each filter stage so the
  // dropping stage is visible in the log instead of guessed (reported: "No recent threads" with 1021 sessions).
  const recentEmptyKey = navView === "recent" && !recent.total && db.sessions.length
    ? JSON.stringify({ sessions: db.sessions.length, filter, projectFilter, workspace: activeWorkspace?.id ?? null }) : "";
  useEffect(() => {
    if (!recentEmptyKey) return;
    const nonCommander = generalSessions.filter(t => !isCommanderThread(t, commanderProjectId));
    const visibleFor = nonCommander.filter(t => threadVisibility(t, filter));
    const inWorkspace = visibleFor.filter(t => !activeWorkspace || activeWorkspace.projects.includes(t.project));
    const inProject = inWorkspace.filter(t => projectFilter === "all" || t.project === projectFilter);
    console.error(JSON.stringify({ event: "desktop.recent_empty", ...JSON.parse(recentEmptyKey), nonCommander: nonCommander.length,
      visible: visibleFor.length, inWorkspace: inWorkspace.length, inProject: inProject.length, sorted: sorted.length,
      statuses: Object.fromEntries([...new Set(db.sessions.map(t => t.status))].map(s => [s, db.sessions.filter(t => t.status === s).length])),
      workspaceProjects: activeWorkspace?.projects.length ?? null }));
  }, [recentEmptyKey]); // eslint-disable-line react-hooks/exhaustive-deps
  const olderFor = (pid: string) => buckets.older.filter(t => t.project === pid);
  const shownOlder = (pid: string) => olderFor(pid).slice(0, (olderPages[pid] ?? 0) * OLDER_PAGE_SIZE);
  const recentFor = (pid: string) => buckets.recent.filter(t => t.project === pid);
  const visible = buckets.active;
  async function renameThread(session: string, title: string) {
    if (native) await invoke("rename_session", { session, title });
    setDb(current => ({ ...current, sessions: current.sessions.map(t => t.id === session ? { ...t, title } : t) }));
  }
  function markPurged(id: string) {
    setPurgedIds(current => new Set(current).add(id));
    const timer = window.setTimeout(() => {
      purgeTimers.current.delete(timer);
      setPurgedIds(current => { const next = new Set(current); next.delete(id); return next; });
    }, 1500);
    purgeTimers.current.add(timer);
  }
  // Private (incognito) threads: kept in memory-only drafts, and deleted for good once they are no longer open.
  useMemo(() => { for (const t of db.sessions) if (t.private) markEphemeralDraft(t.id); }, [db.sessions]);
  const privatePurge = usePrivateThreadPurge({
    // Every place a thread can be shown: the panes and thread sheet, the Home composer's created-thread sheet and a thread opened inside a Home project sheet.
    openIds: [...openIds, ...(homeCreatedThread ? [homeCreatedThread] : []), ...homeSheetThreads], sessions: db.sessions, loaded: snapshotLoaded && !cachedView,
    purge: async id => {
      const thread = db.sessions.find(t => t.id === id);
      await invoke("thread_action", { session: id, action: "purge", project: thread?.project ?? null });
      launchCache.current?.forgetThread(id);
      setThreadDraft(id, "");
      setDb(current => ({ ...current, sessions: current.sessions.filter(t => t.id !== id), queues: (current.queues ?? []).filter(q => q.session !== id) }));
      console.info(JSON.stringify({ event: "desktop.private_thread_purged", session: id }));
      void refresh().catch(e => console.error(JSON.stringify({ event: "desktop.refresh_after_purge_failed", error: String(e) })));
    },
    onError: (id, error) => {
      console.error(JSON.stringify({ event: "desktop.private_thread_purge_failed", session: id, error: String(error) }));
      setError(`Could not delete the private thread: ${String(error)}`);
    },
  });
  async function changeThread(id: string, operation: string, project?: string) {
    // Cache-only rows (disk cache before the host's first answer) may no longer exist on the host: never archive/delete them blind.
    if (cachedView && (operation === "archive" || operation === "delete" || operation === "purge")) { setError("Still updating from the host. Try again in a moment."); return; }
    if (operation === "pin" || operation === "unpin") {
      if (!native) { setThreadPin(id, operation === "pin"); return; }
      // The host flag is the source of truth; the local entry is only an optimistic overlay until refresh lands.
      await action(async () => {
        setThreadPin(id, operation === "pin");
        try {
          await invoke("thread_action", { session: id, action: operation, project: null });
          await refresh();
        } finally {
          clearThreadPin(id);
        }
      });
      return;
    }
    await action(async () => {
      if (operation === "purge") {
        const started = performance.now();
        await invoke("thread_action", { session: id, action: "purge", project: null });
        const invokeMs = performance.now() - started;
        markPurged(id);
        launchCache.current?.forgetThread(id);
        setDb(current => ({ ...current, sessions: current.sessions.filter(t => t.id !== id), queues: (current.queues ?? []).filter(q => q.session !== id) }));
        goHome();
        setThreadDialog(null);
        console.info(JSON.stringify({ event: "desktop.thread_purged", session: id, invoke_ms: Math.round(invokeMs) }));
        void refresh().catch(e => console.error(JSON.stringify({ event: "desktop.refresh_after_purge_failed", error: String(e) })));
        return;
      }
      await invoke("thread_action", { session: id, action: operation, project: project || null });
      if (operation === "delete" || operation === "purge") goHome();
      await refresh();
      setThreadDialog(null);
    });
  }
  function openThreadDialog(t: Session, operation: "move" | "delete" | "resume" | "review" | "rename") {
    if (cachedView && operation === "delete") { setError("Still updating from the host. Try again in a moment."); return; }
    setError("");
    setRenameDraft(t.title);
    setMoveProject(t.project);
    setResumePrompt("Continue where you left off.");
    resumeRequest.current = crypto.randomUUID();
    setThreadDialog({ id: t.id, action: operation, title: t.title });
  }
  /** Items of the thread context menu, shared by the sidebar rows and the dashboard cards. */
  function threadMenuItems(t: Session) {
    if (t.private) return null; // private threads are never listed; the only action is "Discard private thread" in the open pane
    const a = db.accounts.find((a) => a.id === t.account);
    const capabilities = threadCapabilities(t, !!a);
    const disabled = working || !native || !!db.host_update_pending;
    const removalDisabled = working || !native || cachedView;
    return <>
      <ContextMenuLabel className="thread-menu-label">{t.title}</ContextMenuLabel>
      {native && <ContextMenuItem onSelect={() => void action(() => invoke("open_thread_window", { session: t.id }))}><AppWindow size={14} aria-hidden="true" />Open in New Window</ContextMenuItem>}
      <ContextMenuItem disabled={working || !native} onSelect={() => openThreadDialog(t, "rename")}><Pencil size={14} aria-hidden="true" />Rename…</ContextMenuItem>
      {t.deleted_at == null && <ContextMenuItem onSelect={() => void changeThread(t.id, t.pinned ? "unpin" : "pin")}><PinIcon pinned={!!t.pinned} size={14} />{t.pinned ? "Unpin thread" : "Pin to project"}</ContextMenuItem>}
      {(t.status === "done" || t.status === "failed") && <ContextMenuItem onSelect={() => markThreadRead(t)}><CheckCheck size={14} aria-hidden="true" />Mark as read</ContextMenuItem>}
      <ContextMenuItem disabled={working || !native || !capabilities.review} onSelect={() => openThreadDialog(t, "review")}><ClipboardCheck size={14} aria-hidden="true" />Review decision…</ContextMenuItem>
      <ContextMenuItem disabled={disabled || !capabilities.stop || !!pendingFor(t.id)} onSelect={() => void action(() => runPending(t.id, "stop", async () => { await invoke("stop", { session: t.id }); await refresh(); }))}>{pendingFor(t.id) === "stop" ? <Loader2 size={14} className="activity-spin" aria-hidden="true" /> : <Square size={14} aria-hidden="true" />}{pendingFor(t.id) === "stop" ? "Stopping…" : "Stop"}</ContextMenuItem>
      <ContextMenuItem disabled={working || !native || !capabilities.resume || !!pendingFor(t.id)} onSelect={() => openThreadDialog(t, "resume")}>{pendingFor(t.id) === "resume" ? <Loader2 size={14} className="activity-spin" aria-hidden="true" /> : <Play size={14} aria-hidden="true" />}{pendingFor(t.id) === "resume" ? "Resuming…" : "Resume…"}</ContextMenuItem>
      <ContextMenuSeparator />
      {capabilities.restore ?
        <ContextMenuItem disabled={disabled || busy(t)} onSelect={() => void changeThread(t.id, "restore")}><RotateCcw size={14} aria-hidden="true" />Restore thread</ContextMenuItem> : <>
        <ContextMenuItem disabled={t.archived ? disabled || !capabilities.change : removalDisabled || !capabilities.archive} onSelect={() => void changeThread(t.id, t.archived ? "unarchive" : "archive")}>{t.archived ? <ArchiveRestore size={14} aria-hidden="true" /> : <Archive size={14} aria-hidden="true" />}{t.archived ? "Unarchive" : "Archive"}</ContextMenuItem>
        <ContextMenuItem disabled={disabled || !capabilities.change || listProjects.length < 2} onSelect={() => openThreadDialog(t, "move")}><FolderInput size={14} aria-hidden="true" />Change project…</ContextMenuItem>
        <ContextMenuItem className="thread-menu-danger" disabled={removalDisabled || !capabilities.delete} onSelect={() => openThreadDialog(t, "delete")}><Trash2 size={14} aria-hidden="true" />Delete…</ContextMenuItem>
      </>}
    </>;
  }
  function row(t: Session) {
    const a = db.accounts.find((a) => a.id === t.account);
    const capabilities = threadCapabilities(t, !!a);
    const disabled = working || !native || !!db.host_update_pending;
    const removalDisabled = working || !native || cachedView;
    return (
      <ContextMenu key={t.id}>
      <ContextMenuTrigger asChild>
      <div
        role="button"
        tabIndex={0}
        className={`task-row compact-session ${navView === "recent" ? "recent-inline-pill " : ""}${selected === t.id ? "task-selected" : ""}${justCompleted.has(t.id) ? " thread-row-celebrate" : ""}${splitActive && secondary === t.id ? " task-open-other" : ""}`}
        aria-current={selected === t.id || threadSheet === t.id ? "true" : undefined}
        data-open-pane={splitActive && secondary === t.id ? "other" : undefined}
        aria-description={splitActive && secondary === t.id ? "Open in the other pane" : undefined}
        onClick={() => openThread(t.id)}
        onKeyDown={(e) => {
          if ((e.key === "ContextMenu" || (e.shiftKey && e.key === "F10")) && !(e.target instanceof HTMLInputElement)) {
            e.preventDefault(); e.stopPropagation();
            const bounds = e.currentTarget.getBoundingClientRect();
            e.currentTarget.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: bounds.left + 20, clientY: bounds.bottom - 4 }));
            return;
          }
          if (e.target !== e.currentTarget) return;
          if (e.key === "Enter" || e.key === " ") { e.preventDefault(); openThread(t.id); return; }
          const rows = Array.from(
            list.current?.querySelectorAll<HTMLElement>(".task-row") ||
              [],
          );
          const index = rows.indexOf(e.currentTarget);
          const target =
            e.key === "ArrowDown"
              ? Math.min(rows.length - 1, index + 1)
              : e.key === "ArrowUp"
                ? Math.max(0, index - 1)
                : e.key === "Home"
                  ? 0
                  : e.key === "End"
                    ? rows.length - 1
                    : -1;
          if (target >= 0) {
            e.preventDefault();
            rows[target]?.focus();
          }
        }}
      >
        <span
          className="session-agent"
          title={a ? agentDisplayName(a) : "Connection removed"}
          aria-label={a ? agentDisplayName(a) : "Connection removed"}
          style={{ color: a?.color }}
        >
          {a?.provider === "codex" ? <Code2 size={14} /> : <Terminal size={14} />}
        </span>
        <strong className="session-title"><ThreadTitle title={t.title} displayTitle={t.schedule_id ? t.title : threadListTitle(t.title, t.messages, t.summary)} onRename={title => renameThread(t.id, title)} /></strong>
        {(!grouped || navView === "recent") && (
          <ProjectPill
            name={db.projects.find((p) => p.id === t.project)?.name}
            color={db.projects.find((p) => p.id === t.project)?.color}
            uppercase={projectNameUppercase}
            className={navView === "recent" ? "recent-row-pill" : undefined}
          />
        )}
        {(t.schedule_id || t.options?.scheduled) && <span title="Created by a scheduled task"><CalendarClock size={12} aria-label="Scheduled task" /></span>}
        {t.pinned && <button
          type="button"
          className="thread-pin"
          aria-label="Unpin thread"
          title="Unpin thread"
          onClick={(e) => { e.stopPropagation(); e.preventDefault(); void changeThread(t.id, "unpin"); }}
          onPointerDown={(e) => e.stopPropagation()}
          onMouseDown={(e) => e.stopPropagation()}
          onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") e.stopPropagation(); }}
        ><PinIcon pinned size={12} /></button>}
        {db.vault_handoffs?.some(h => h.thread === t.id && h.state === "waiting") && <HandoffChip />}
        {justCompleted.has(t.id) && selected !== t.id && <span className="thread-done-badge" aria-hidden="true">✓ done</span>}
        <Dot status={threadListStatus(t, read)} celebrate={justCompleted.has(t.id)} />
      </div>
      </ContextMenuTrigger>
      <ContextMenuContent className="thread-context-menu" aria-label={`Actions for ${t.title}`}>
        {threadMenuItems(t)}
      </ContextMenuContent>
      </ContextMenu>
    );
  }
  function recentGroup(threads: Session[], key: string) {
    if (!threads.length) return null;
    return <ThreadList key={`${filter}:${hideRead}:${recentFinished}:recent:${key}`} threads={threads} renderRow={row} purging={purgedIds} />;
  }
  function older(pid: string) {
    const total = olderFor(pid).length;
    if (!total) return null;
    const pages = olderPages[pid] ?? 0;
    const shown = shownOlder(pid);
    const remaining = total - shown.length;
    const projectName = !grouped ? ` · ${formatProjectName(db.projects.find(p => p.id === pid)?.name, projectNameUppercase)}` : "";
    return <div key={pid} className="thread-older">
      {groupThreadsByDay(shown).map(group => <div key={group.label || "today"}>
        {group.label && <div className="thread-day-label" role="separator" aria-label={group.label}>{group.label}</div>}
        {group.threads.map(row)}
      </div>)}
      {remaining > 0 && <Button className="thread-history" variant="ghost" size="sm"
        onClick={() => setOlderPages(p => ({ ...p, [pid]: pages + 1 }))}>
        {pages ? `Show ${Math.min(OLDER_PAGE_SIZE, remaining)} more` : "Show older threads"} ({remaining}){projectName}
      </Button>}
      {pages > 0 && <Button className="thread-history" variant="ghost" size="sm"
        aria-expanded
        onClick={() => setOlderPages(p => ({ ...p, [pid]: 0 }))}>
        Hide older threads{projectName}
      </Button>}
    </div>;
  }
  function fileChips(files: Attachment[], set: (v: Attachment[]) => void, copying = 0) {
    return (
      <div className="chat-attachments">
        {files.map((f) => (
          <AttachmentChip key={f.id} id={f.id} className="attachment-card" title={`${f.name} · ${attachmentSize(f.bytes)}`}>
            <AttachmentLabel file={f} icon={attachmentIcon(f)}/>
            <small className="attachment-size">{attachmentSize(f.bytes)}</small>
            <Button
              type="button"
              variant="ghost"
              size="icon"
              aria-label={`Remove ${f.name}`}
              onClick={() => set(files.filter((p) => p !== f))}
            >
              <X size={12} />
            </Button>
          </AttachmentChip>
        ))}
        {copying > 0 && <div className="attachment-card attachment-card-pending" aria-hidden="true">
          <Loader2 size={14} className="activity-spin"/><span>Copying…</span>
        </div>}
      </div>
    );
  }
  // One pane of the conversation area; `side` is the pane when split, otherwise the single pane.
  // `forId` renders an arbitrary thread as a standalone pane (the Home project sheet) without touching selection or split state.
  function conversation(side: SplitSide, forId?: string, onNavigate?: (id: string) => void, onDismiss?: () => void, overlay?: ThreadOverlay, sideChat = false) {
    const id = forId ?? (splitActive ? view[side] : selected), thread = db.sessions.find(t => t.id === id);
    const focused = forId ? true : !splitActive || view.focus === side;
    const toggle = { canToggleSplit: !forId && !windowThread && !narrow && (!splitActive || side === "right"), onToggleSplit: () => setView(toggleSplit) };
    const onFocus = () => { if (!forId) setView(current => focusPane(current, side)); };
    const onClose = () => {
      if (forId) { onDismiss?.(); return; }
      if (windowThread) { void action(() => getCurrentWindow().close()); return; }
      if (splitActive) setView(current => closePane(current, side));
      else setSelected("");
      setTimeout(focusList, 0);
    };
    if (!thread) return splitActive ? <EmptyPane side={side} focused={focused} onFocus={onFocus} onClose={onClose} {...toggle} /> : null;
    return (
      <ConversationPane
        key={thread.id}
        standalone={!!windowThread}
        task={thread} db={db} read={read} native={native} working={working} staging={staging} dropActive={dropTarget === thread.id} dropCount={dropTarget === thread.id ? dropCount : undefined}
        split={!forId && splitActive} side={side} focused={focused} {...toggle}
        composerRef={focused && !forId ? composer : undefined}
        attachments={replyAttachments[thread.id] ?? []} onAttachments={files => setReplyAttachments(previous => ({ ...previous, [thread.id]: files }))}
        permission={shownPermission(replyPermissions[thread.id], threadHostPermission(thread))} permissionHeld={fullAccessOnHold(replyPermissions[thread.id], threadHostPermission(thread))}
        onPermission={value => {
          setReplyPermissions(previous => addPick(previous, thread.id, value, threadHostPermission(thread)));
          if (!native) return;
          // The host stores the pick now, running thread or not (a running turn switches live), so a relaunch, another device or
          // an agent switch cannot undo it. If the host refuses, the pick stays here and rides on the next message.
          invoke("set_permission_mode", { session: thread.id, mode: value })
            .then(() => { setReplyPermissions(previous => deliverPick(previous, thread.id, Date.now(), value)); return refresh(); })
            .then(() => { setTimeout(() => setReplyPermissions(previous => settlePicks(previous, () => undefined, Date.now())), PICK_GRACE_MS + 50); })
            .catch(e => { console.error(JSON.stringify({ event: "desktop.permission_mode_live_failed", thread: thread.id, mode: value, error: String(e) })); setError(`Could not switch access mode: ${String(e)}`); });
        }}
        selection={replySelectionFor(thread)} onSelection={value => {
          setReplySelections(previous => ({ ...previous, [thread.id]: value }));
          // A model picked inside an ordinary thread is the "last thread model" new threads start from; Master Chief and its managers keep their own pick.
          const owner = db.projects.find(p => p.id === thread.project), agent = value.agent || thread.account;
          if (agent && !(owner && isChiefProject(owner))) setHomeSelections(previous => ({ ...previous, [agent]: { model: value.model.trim(), effort: value.effort, speed: value.speed === "fast" ? "fast" : undefined } }));
        }}
        onStartCall={() => setRequestedThreadCall({ id: thread.id })}
        adoptedCall={threadVoiceCall.snapshot && threadVoiceCall.controller && callTask?.id === thread.id ? { controller: threadVoiceCall.controller, snapshot: threadVoiceCall.snapshot, end: threadVoiceCall.end }
          : newVoiceCall.snapshot && newVoiceCall.controller && newCallThread.current === thread.id ? { controller: newVoiceCall.controller, snapshot: newVoiceCall.snapshot, end: newVoiceCall.end } : undefined}
        chiefHistory={!windowThread && !overlay && thread.id === chiefCallThread?.id && commanderProject ? { name: commanderProject.name, onOpen: () => openChiefWork() } : undefined}
        dashboardCall={!windowThread && !overlay && thread.id === chiefCallThread?.id ? { active: dashboardCallActive, open: () => window.dispatchEvent(new Event(START_DASHBOARD_CALL_EVENT)), slotRef: setCallSlot, sideChat, registerSideChat } : undefined}
        onOpenThread={onNavigate ?? openThread} boardLinks={boardsAvailable ? { boards: boardsState.boards, onOpen: id => forId ? openBoardSheet({ boardId: id }) : openBoardsPane({ boardId: id, hub: false }) } : undefined} overlay={overlay} onFocus={onFocus} onClose={onClose} onFork={() => forkThread(thread)}
        onPopOut={() => void action(() => invoke("open_thread_window", { session: thread.id }))}
        onRename={title => renameThread(thread.id, title)}
        onSend={async (e, steer) => { await send(thread, e, steer); }}
        quote={quoteDrafts.quotes[thread.id]} onQuote={message => quoteDrafts.set(thread.id, buildQuote(message))} onClearQuote={() => quoteDrafts.clear(thread.id)}
        onSendText={(text, files, pick, mode) => send(thread, undefined, false, text, files, pick, mode?.retryFailed)}
        onQueueAction={(queueAction, message, prompt) => {
          // The thread's own connection was removed and another was picked in the composer: Resume retargets the queued messages to it (no silent fallback: without a pick the host still fails with "Account not found").
          const picked = queueAction === "resume" && !message && !db.accounts.some(a => a.id === thread.account) ? replySelectionFor(thread).agent : undefined;
          return queueActionFor(thread, queueAction, message || (picked && db.accounts.some(a => a.id === picked) ? picked : undefined), prompt);
        }}
        onQueueMove={(id, before) => queueMoveFor(thread, id, before)}
        onAttach={() => void attach(thread.id)}
        onPasteFiles={native ? files => void stagePasted(files, thread.id) : undefined}
        onDelete={() => openThreadDialog(thread, "delete")} onNewPrivateThread={() => { overlay?.onClose(); newThreadInProject(thread.project, true, false, true); }} onDiscardPrivate={() => privatePurge.discard(thread.id)} onRespondPending={respondPending} action={action} refresh={refresh} snapshotError={snapshotError} changeThread={changeThread} openAccounts={openAccounts} fileChips={fileChips} resumeThread={resumeThread} pendingFor={pendingFor} runPending={runPending}
      />
    );
  }
  function sheetConversation(id: string, navigate: (id: string) => void, close: () => void, back?: { onBack: () => void; backTitle: string }) {
    const node = sheetConversationInner(id, navigate, close, back);
    // The Master Chief conversation opened as a sheet/overlay asks its held actions inline, like on the Master Chief page and Home.
    if (!node || id !== commanderData.state?.thread_id) return node;
    return <ChiefProposalsProvider threadId={id} proposals={commanderData.proposals} threads={db.sessions} projects={db.projects} name={commanderData.state?.project.name ?? "Master Chief"} onOpenThread={navigate} refresh={commanderData.refresh}>{node}</ChiefProposalsProvider>;
  }
  function sheetConversationInner(id: string, navigate: (id: string) => void, close: () => void, back?: { onBack: () => void; backTitle: string }) {
    return conversation("left", id, navigate, close, {
      // A thread window cannot navigate away from its own thread, so it has no "Open as page".
      onOpenAsPage: windowThread ? undefined : () => { close(); openThreadAsPage(id); },
      ...back,
      // Permitted from thread windows: `open_thread_window` is an app command (no per-command ACL in build.rs) and capabilities/default.json grants `thread-*` windows.
      onOpenInWindow: native ? () => { void action(() => invoke("open_thread_window", { session: id })); close(); } : undefined,
      onClose: close,
    });
  }
  /** Chat on a board: always a new thread (also in Master Chief) with `options.board`; the host puts the board's content in front of the agent, so the prompt is exactly what the user typed. */
  async function launchBoardChat(board: BoardMeta, choices: BoardChatChoices): Promise<string> {
    if (!native) throw new Error("Open the Freddai desktop app to start threads.");
    const project = boardChatProject(board, boardChatChief);
    if (!project) throw new Error("No project is available for this board's chat.");
    const plan = homePlan(project);
    if (!plan.ok) { if (!db.accounts.length) openAccounts(); throw new Error(plan.reason); }
    const account = choices.account || plan.account;
    const requestId = crypto.randomUUID();
    try {
      const id = await launchThread({
        project: plan.project, account, prompt: choices.text, attachments: choices.attachments, requestId, select: false, fresh: true,
        options: { ...agentChoice(account !== plan.account), permission_mode: choices.permission_mode, worktree: choices.worktree, model: choices.model, effort: choices.effort, speed: choices.speed, ...firstPickOption(db.projects.some(p => p.id === project && isChiefProject(p)), choices.model), attachments: choices.attachments.map(f => f.id), request_id: requestId, board: board.id },
      });
      await refresh();
      return id;
    } finally { endPending(requestId); }
  }
  const boardChatChief = db.projects.find(p => p.kind === "commander")?.id;
  const boardChat: BoardChatHost = {
    threadFor: boardId => latestBoardThread(db.sessions.filter(t => !t.deleted_at && !t.archived), boardId),
    renderComposer: context => {
      const project = boardChatProject(context.board, boardChatChief);
      const target = boardChatTarget(context.board.id);
      return <BoardChatComposer key={context.board.id} context={context} db={db} native={native} plan={project ? homePlan(project) : { ok: false, reason: "No project is available for this board's chat." }}
        attachments={replyAttachments[target] ?? []} setAttachments={files => setReplyAttachments(previous => ({ ...previous, [target]: files }))} staging={staging} dropActive={dropTarget === target} dropCount={dropTarget === target ? dropCount : undefined}
        chips={fileChips} onPasteFiles={files => void stagePasted(files, target)} onAttach={() => void attach(target)} launch={choices => launchBoardChat(context.board, choices)} />;
    },
    // The thread's own call path: the same request the thread's phone button makes (useVoiceCall above starts it).
    // A thread launched a moment ago may not be in `db` yet: the effect below starts the call as soon as it is.
    startCall: native ? id => setRequestedThreadCall({ id }) : undefined,
    // The embedded thread's own header has the same phone button (native only), so the chat header does not repeat it.
    threadHasCall: native,
    launchForCall: native ? board => {
      const project = boardChatProject(board, boardChatChief);
      if (!project) return Promise.reject(new Error("No project is available for this board's chat."));
      const plan = homePlan(project);
      if (!plan.ok) return Promise.reject(new Error(plan.reason));
      return launchBoardChat(board, { text: "Let's talk about this board by voice.", account: plan.account, model: plan.model, effort: plan.effort, speed: plan.speed,
        permission_mode: plan.permission_mode, worktree: plan.worktree, attachments: [] });
    } : undefined,
    watchThread: (owner, id) => setBoardChatThreads(old => {
      if ((old[owner] ?? null) === id) return old;
      const { [owner]: _gone, ...rest } = old;
      return id ? { ...rest, [owner]: id } : rest;
    }),
    renderThread: (id, { close }) => db.sessions.some(t => t.id === id)
      ? conversation("left", id, openThread, close, { onClose: close })
      : <p className="boards-empty" role="status">Starting the chat…</p>,
  };
  function closeHomeComposer() {
    setHomeCreatedThread(null);
    setDialog(null);
  }
  function newConversation() {
    return (<section className="thread-detail new-conversation" aria-label="New conversation">
                    <div className="pane-title"><span>{newPrivate ? "New private thread" : "New thread"}</span><Button variant="ghost" size="icon" className="ml-auto" aria-label="Close new conversation" onClick={() => { closeHomeComposer(); setTimeout(focusList, 0); }}><X size={14}/></Button></div>
                    <div className="chat-surface">
                      <div className="chat-transcript" aria-label={launching ? "Starting conversation" : "Empty conversation"}>
                        {!launching && <MascotHero line="What should we work on today?" />}
                        {launching && <ThreadTranscript messages={[]} pending={[{ id: "launching", text: launching.messages[0]?.text || "", attachments: launching.messages[0]?.attachments }]} renderAttachment={file => <AttachmentLabel file={file}/>} renderAttachmentImage={(file, alt, compact) => <AttachmentLabel file={file} inline={{ alt, compact }}/>}><ConversationActivity thread={launching} /></ThreadTranscript>}
                      </div>
                      {error && <p role="alert" className="inline-error">{error}</p>}
                      {(blockedDefault || (!db.accounts.length && db.disabledAccounts.length > 0)) ? <p role="alert" className="new-conversation-note">{blockedDefault ? agentDisplayName(blockedDefault) + " is disabled." : "All accounts are disabled."} Choose another account or <button type="button" onClick={openAccounts}>enable one in Settings</button>.</p> : !db.accounts.length && <p className="new-conversation-note">Connect an agent account to start. <Button variant="ghost" size="sm" onClick={openAccounts}>Set up agents & accounts</Button></p>}
                      {!listProjects.length && <p className="new-conversation-note">Add a project folder to start. <Button variant="ghost" size="sm" onClick={() => { addProject(); }}>Add project</Button></p>}
                      <NewThreadComposer onSend={() => { noteSend(newPrompt.current, { voice: consumeVoice("new") }); void start(); }} dropActive={dropTarget === "new"} dropCount={dropTarget === "new" ? dropCount : undefined}
                        chips={fileChips(newAttachments, setNewAttachments, staging)} attachmentCount={newAttachments.length} native={native}
                        input={{ id: "thread-composer", inputRef: newPrompt, autoFocus: true, "aria-label": "Task prompt", onPasteFiles: native && !launching ? files => void stagePasted(files, "new") : undefined, placeholder: "What should we work on?", disabled: !!launching, value: launching ? "" : draft, suggestions: { context: { project: projectId, account: newAccount?.id } }, onValueChange: setDraft }}
                        chip={<ComposerProjectChip projects={listProjects} threads={listDb.sessions} value={projectId} onChange={changeComposerProject} disabled={!!launching} onPicked={() => setTimeout(() => document.getElementById("thread-composer")?.focus(), 0)} />}
                        agentPicker={{ options: db.accounts.map(a => ({ id: a.id, label: agentDisplayName(a), account: a })), agent: effective || "", onAgentChange: selectNewAccount, auto: autoAgent ? { reason: recommended.reason } : undefined, account: newAccount, native, modelConfiguration: db.preferences.model_configuration, value: { model, effort, speed: speed || undefined }, onChange: value => { setModel(value.model); setEffort(value.effort); setSpeed(value.speed === "fast" ? "fast" : ""); }, disabled: !native || working }}
                        notice={!!draft.trim() && !destination && !launching ? <p id="new-thread-project-required" className="new-thread-project-required" role="status">Choose a project above to send your message.</p> : undefined}
                        onAttach={() => void attach()}
                        onDictation={(text, button) => {
                          setDraft(previous => joinDictation(previous, text)); markVoice("new");
                          const box = button.closest("form")?.querySelector("textarea");
                          setTimeout(() => focusEnd(box), 0);
                        }}
                        extraTools={native && <Button type="button" variant="ghost" size="icon" className="call-start" aria-label="Start voice call" title="Start a hands-free voice call" disabled={!newVoiceCall.canStart} onClick={() => {
                          newCallDraft.current = { project: projectId, account: effective, draftId: draftRequest.current, requestId: crypto.randomUUID(), options: newCallOptions() };
                          newVoiceCall.start();
                        }}><Phone size={18}/></Button>}
                        permission={{ provider: newAccount?.provider, value: permissionMode, onChange: setPermissionMode, disabled: working }}
                        showAndTellProject={projectId || undefined}
                        private={{ value: newPrivate, onToggle: () => setNewThreadPrivate(!newPrivate), supported: !privateBlockedReason, unsupportedHint: privateBlockedReason || undefined, disabled: !!launching }}
                        worktree={{ value: worktree, onToggle: () => {
                          setWorktree(!worktree);
                          if (native) void action(() => invoke("save_preferences", { patch: { use_worktree: !worktree } }));
                        } }}
                        send={{ title: draft.trim() && !destination ? "Choose a project to send your message" : newPrivate && privateBlockedReason ? privateBlockedReason : "Start thread", describedBy: draft.trim() && !destination ? "new-thread-project-required" : undefined, disabled: !native || !!staging || working || !!launching || !newAccount || !draft.trim() || !destination || (newPrivate && !!privateBlockedReason) }}
                      />
                      {newVoiceCall.snapshot && newVoiceCall.controller && newStage.open && <CallStage call={newVoiceCall.controller} snapshot={newVoiceCall.snapshot} agentBusy={!!newCallSession && busy(newCallSession)} onEnd={newVoiceCall.end} onMinimise={newStage.minimise}
                        agentName={newAccount ? agentDisplayName(newAccount) : "Agent"} avatar={<Dormouse size={96} priority={MASCOT_PRIORITY.hero} mood={0} label="Ready" pauseControl={false}/>}>
                        <ThreadTranscript masterChief={!!newCallSession && db.projects.some(p => p.id === newCallSession.project && p.kind === "commander")} threadId={newCallSession?.id} dismissedCallbacks={newCallSession?.dismissed_callbacks} onDismissCallbacks={native && newCallSession ? async ids => { await invoke("dismiss_callbacks", { thread: newCallSession.id, ids }); } : undefined} fetchMessage={newCallSession ? threadMessageFetcher(newCallSession.id) : undefined} messages={newCallSession?.messages ?? []} active={!!newCallSession && busy(newCallSession)} pending={!newCallSession && launching ? [{ id: "launching", text: launching.messages[0]?.text || "", attachments: launching.messages[0]?.attachments }] : []} renderAttachment={file => <AttachmentLabel file={file}/>} renderAttachmentImage={(file, alt, compact) => <AttachmentLabel file={file} inline={{ alt, compact }}/>}/>
                      </CallStage>}
                    </div>
                  </section>);
  }
  // Status and error banners are toasts (top-right). Each has a stable id so it updates in place and is
  // dismissed when its condition clears. Errors never auto-hide. (Sonner ignores a cancel button on a
  // dismissible:false toast, so toasts with Dismiss stay dismissible and clear their state on dismiss.)
  const toastLatest = useRef({ restartNow, resumeAllInterrupted });
  toastLatest.current = { restartNow, resumeAllInterrupted };
  const hostNotice = hostUpdateNotice(db);
  const statusbarRef = useHeightCssVar("--statusbar-height"); // approval toasts and the Sonner stack sit above the usage strip, whatever its height
  const interruptedResuming = interruptedList.some(t => pendingFor(t.id) === "resume");
  const showInterrupted = interruptedList.length > 0 && !interruptedDismissed && !restarting;
  const interruptedBusy = working || !native || interruptedResuming;
  useEffect(() => {
    if (error) toast.error(error, { id: "native-error", duration: Infinity, cancel: { label: "Dismiss", onClick: () => setError("") }, onDismiss: () => setError("") });
    else toast.dismiss("native-error");
  }, [error]);
  useEffect(() => {
    if (!native) toast("Open the Freddai macOS app to connect agents. This browser view cannot launch local sessions.", { id: "native-banner", duration: Infinity });
    else toast.dismiss("native-banner");
  }, [native]);
  useEffect(() => {
    if (!native || !/Mac/.test(navigator.platform)) return;
    let active = true;
    let last = "";
    let dismissed = ""; // a message the user dismissed stays hidden until it changes or clears
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      let message = "";
      try {
        const notice = await invoke<{ error?: string }>("whatsapp_control", { params: { action: "notice" } });
        message = notice.error ?? "";
      } catch (e) {
        message = String(e);
      }
      if (!active) return;
      if (message !== dismissed) dismissed = "";
      if (message && last !== message && message !== dismissed) {
        const shown = message;
        const dismiss = () => { if (last === shown) dismissed = shown; };
        toast.error("WhatsApp: " + message, { id: "whatsapp-error", duration: Infinity, cancel: { label: "Dismiss", onClick: dismiss }, onDismiss: dismiss });
      }
      if (!message && last) toast.dismiss("whatsapp-error");
      last = message;
      timer = setTimeout(poll, 5000);
    }
    void poll();
    return () => { active = false; clearTimeout(timer); };
  }, [native]);
  const upgradeProgress = storageUpgrade ? storageUpgradeProgress(storageUpgrade) : "";
  useEffect(() => {
    if (storageUpgrade) toast.loading(`Upgrading storage…${upgradeProgress && ` ${upgradeProgress}`}`, { id: "storage-upgrade", duration: Infinity });
    else toast.dismiss("storage-upgrade");
  }, [!!storageUpgrade, upgradeProgress]);
  const startFailure = storageStart.failure;
  useEffect(() => {
    if (startFailure) toast.error(`Freddai could not open its workspace storage (${startFailure.code}). ${startFailure.message} Automatic restarts are paused so the failing step is not re-run.${storageStart.retryError ? ` Last retry failed: ${storageStart.retryError}` : ""}`, {
      id: "storage-start-failure", duration: Infinity, dismissible: false,
      action: { label: storageStart.retrying ? "Trying…" : "Try again", onClick: e => { e.preventDefault(); if (!storageStart.retrying) void storageStart.retry(); } },
    });
    else toast.dismiss("storage-start-failure");
  }, [startFailure, storageStart.retrying, storageStart.retryError]);
  const hostToastKey = restartPhase ? (restartPhase.kind === "restarting" ? `restarting:${restartingNotice(restartPhase.count)}` : restartPhase.kind === "failed" ? `failed:${restartPhase.error}` : `done:${restartPhase.text}`) : hostNotice ? "notice" : ""; // constant key: a changed running-thread count must not re-show the notice
  const hostNoticeShown = useRef(false); // true for the whole stale-host episode (host_update_pending), so the notice shows once
  useEffect(() => {
    const retry = (e: { preventDefault: () => void }) => { e.preventDefault(); if (native) void toastLatest.current.restartNow(); };
    if (restartPhase?.kind === "restarting") toast.loading(restartingNotice(restartPhase.count), { id: "host-update", duration: Infinity, dismissible: false });
    else if (restartPhase?.kind === "failed") toast.error(restartPhase.error, { id: "host-update", duration: Infinity, dismissible: false, action: { label: restartPhase.label ?? "Try again", onClick: retry } });
    else if (restartPhase?.kind === "done") toast.success(restartPhase.text, { id: "host-update", duration: 6000, dismissible: true, action: undefined });
    else if (hostNotice) {
      if (!hostNoticeShown.current) { hostNoticeShown.current = true; toast(hostNotice, { id: "host-update", duration: HOST_UPDATE_TOAST_MS, action: { label: RESTART_NOW_LABEL, onClick: retry } }); }
    } else toast.dismiss("host-update");
    if (!db?.host_update_pending) hostNoticeShown.current = false;
  }, [hostToastKey, native]);
  const updateAction = appUpdateBanner?.action;
  useEffect(() => {
    if (!appUpdateBanner) { toast.dismiss("app-update"); return; }
    const opts = { id: "app-update", duration: Infinity, dismissible: false,
      action: updateAction ? { label: updateAction.label, onClick: (e: { preventDefault: () => void }) => { e.preventDefault(); void appUpdate.run(updateAction.kind); } } : undefined };
    if (appUpdateBanner.error) toast.error(appUpdateBanner.text, opts);
    else if (appUpdateBanner.busy) toast.loading(appUpdateBanner.text, opts);
    else toast(appUpdateBanner.text, opts);
  }, [appUpdateBanner?.text, appUpdateBanner?.error, appUpdateBanner?.busy, updateAction?.kind, updateAction?.label]);
  const updateNotice = appUpdate.notice;
  useEffect(() => {
    if (updateNotice) toast(updateNotice, { id: "app-update-notice", duration: 6000, onDismiss: appUpdate.dismissNotice, onAutoClose: appUpdate.dismissNotice });
    else toast.dismiss("app-update-notice");
  }, [updateNotice]);
  useEffect(() => {
    if (showInterrupted) toast(interruptedBannerText(interruptedList.length), {
      id: "interrupted-threads", duration: Infinity,
      action: { label: interruptedResuming ? "Resuming…" : "Resume all", onClick: e => { e.preventDefault(); if (!interruptedBusy) void toastLatest.current.resumeAllInterrupted(); } },
      cancel: { label: "Dismiss", onClick: () => setInterruptedDismissed(true) },
    });
    else toast.dismiss("interrupted-threads");
  }, [showInterrupted, interruptedList.length, interruptedResuming, interruptedBusy]);
  // The linked thread arrives with the next snapshot when it was created moments ago; if it never does, say so instead of rendering nothing.
  const sheetThreadPresent = !!threadSheet && db.sessions.some(t => t.id === threadSheet);
  const sessionCountRef = useRef(0); sessionCountRef.current = db.sessions.length;
  useEffect(() => {
    if (!threadSheet || sheetThreadPresent) return;
    const id = threadSheet;
    const timer = window.setTimeout(() => {
      console.error(JSON.stringify({ event: "desktop.thread_sheet_unavailable", thread: id, sessions: sessionCountRef.current, window: windowThread || "main" }));
      toast.error("Could not open that thread: it is not available here.", { id: "thread-sheet-unavailable", duration: 6000 });
      setThreadSheet(null);
    }, 4000);
    return () => window.clearTimeout(timer);
  }, [threadSheet, sheetThreadPresent]); // eslint-disable-line react-hooks/exhaustive-deps
  // Shared by the main window and detached thread windows: the conversation underneath stays mounted.
  const trailIds = sheetTrail.filter(id => db.sessions.some(t => t.id === id));
  const trailOrigin = trailIds.length ? db.sessions.find(t => t.id === trailIds[trailIds.length - 1]) : undefined;
  const threadSheetNode = threadSheet && sheetThreadPresent ? <ThreadSheet key={threadSheetEpoch} threadId={threadSheet} onClose={() => setThreadSheet(null)} callIndicator={callIndicator}>
    {requestClose => sheetConversation(threadSheet, id => openThreadFrom(id, threadSheet), requestClose, trailOrigin
      ? { backTitle: trailOrigin.title, onBack: () => { setSheetTrail(trailIds.slice(0, -1)); setThreadSheet(trailOrigin.id); } } : undefined)}
  </ThreadSheet> : null;
  // Secondary windows mount only the conversation, never the workspace chrome or settings.
  if (windowThread) return (
    <div className={`dev-app native-workspace thread-window${native && /Mac/.test(navigator.platform) ? " native-macos" : ""}`}>
      <Toaster position="top-right" offset={{ top: "calc(var(--bar-h, 52px) + 12px)", right: 16 }} />
      <ConnectionIndicator connection={connection} onRetry={() => { void refresh().catch(() => {}); }} />
      <main className="thread-window-content" aria-label="Thread window">
        {task ? conversation("left") : <div className="native-empty" role="status" data-tauri-drag-region="deep">{snapshot.sessions.length ? "This thread is unavailable." : "Loading thread…"}</div>}
        {threadSheetNode}
      </main>
    </div>
  );
  const agentSummary = !db.accounts.length ? "No accounts connected" : editing.policy === "fixed"
    ? `New threads use ${accountLabel(db, editing.account || "")}`
    : editing.policy === "last" ? "Remembers the last account used here"
      : `Last selection, currently ${accountLabel(db, resolveAccount(db))}`;
  const renderProjectForm = (pinned: boolean) => (
    <form
      className={pinned ? "project-form-pinned" : undefined}
      onSubmit={(e) => {
        e.preventDefault();
        setServerFieldError(null);
        setSaveError(null);
        void action(async () => {
          let saved: unknown;
          try {
            // A folder change must be explicit: send the folder the editor opened with so the host can refuse a stale editor.
            // The field is added to the outgoing payload only, never to `editing`, so it cannot linger in app state.
            const folderChanged = !!editing.id && openedPath.id === editing.id && editing.path.trim() !== openedPath.path.trim();
            saved = await saveProjectWithDevServer(invoke, folderChanged ? { ...editing, move_from: openedPath.path } : editing, serverDraft);
          } catch (err) {
            if (err instanceof DevServerFieldError) { setServerFieldError({ field: err.field, message: err.message }); return; }
            // Server-side validation names the field; show it next to the dev server group too.
            const named = String(err).match(/dev_server(?:\.(command|port|path|cwd))?/);
            if (named) setServerFieldError({ field: (named[1] as DevServerField | undefined) ?? "command", message: String(err) });
            // Keep the dialog open with the typed input and show the backend's message as-is.
            const message = err instanceof Error ? err.message : String(err);
            console.error(JSON.stringify({ event: "desktop.project_save_failed", project: editing.id, error: message }));
            setSaveError(message);
            return;
          }
          const warnings = saved && typeof saved === "object" && "move_warnings" in saved && Array.isArray((saved as Project).move_warnings)
            ? (saved as Project).move_warnings!.filter(w => typeof w === "string" && w.trim()) : [];
          if (warnings.length) {
            console.warn("[project-move]", warnings);
            toast.warning(`Project folder updated, with warnings: ${warnings.join(" ")}`, { id: "project-move-warnings", duration: Infinity, dismissible: true });
          }
          if (pendingWorkspace.current && saved && typeof saved === "object" && "id" in saved && workspaces.some(w => w.id === pendingWorkspace.current)) {
            const joined = String((saved as { id: unknown }).id);
            await invoke("save_preferences", { patch: { workspaces: workspaces.map(w => w.id === pendingWorkspace.current ? { ...w, projects: [...new Set([...w.projects, joined])] } : w) } });
          }
          pendingWorkspace.current = null;
          setProjectModal(false);
          // Saved from the dashboard sheet or the side panel: close it and stay where the user was; from the Settings page or modal: back to the projects list.
          if (projectSheet) setProjectSheet(null);
          else if (pane?.kind === "project") setPane(null); else setDialog("projects");
          await refresh();
        });
      }}
    >
      <div className={pinned ? "project-form-body" : "contents"}>
      <div className="project-form-general">
        <div className="project-form-general-row">
          <label>
            Project name
            <Input
              value={editing.name}
              onChange={(e) =>
                setEditing((p) => ({ ...p, name: e.target.value }))
              }
            />
          </label>
          <label>
            Project color
            <ColorField label="Project color" value={editing.color}
              onChange={color => setEditing(p => ({ ...p, color }))} />
          </label>
        </div>
        <div className="project-form-folder-row">
          <label>
            Local folder
            <Input
              value={editing.path}
              readOnly={!editing.id}
              onChange={editing.id ? (e) => setEditing((p) => ({ ...p, path: e.target.value })) : undefined}
              placeholder="Choose a folder"
            />
          </label>
      <Button
        type="button"
        variant="outline"
        disabled={!native}
        onClick={() => {
          if (satellite) { setHostBrowserOpen(true); return; }
          void action(async () => {
            const path = await open({
              directory: true,
              multiple: false,
              title: "Select project folder",
            });
            if (typeof path === "string")
              setEditing((p) => ({
                ...p,
                path,
                name: p.name || path.split("/").pop() || "",
              }));
          });
        }}
      >
        {satellite ? "Browse folders on your original Mac" : "Choose folder"}
      </Button>
        </div>
        {editing.id && (
          <p className="capture-help">
            {editing.path.trim() !== (openedPath.id === editing.id ? openedPath.path : editing.path).trim()
              ? "Saving will move this project to the new folder. Stop running threads first."
              : "Pick a folder you already moved, or type a new path to move this one. Threads come along."}
          </p>
        )}
      {!pinned && saveError && <p role="alert" className="inline-error">{saveError}</p>}
      {editing.id && <label>
        Workspace
        <Picker label="Workspace" disabled={!native || working || !db.preferences.workspaces}
          value={workspaces.find(w => w.projects.includes(editing.id))?.id ?? "__none__"}
          onChange={value => moveProjectToWorkspaceAction(editing.id, value === "__none__" ? null : value, undefined, workspaces.find(w => w.projects.includes(editing.id))?.id ?? null)}
          options={[{ value: "__none__", label: "No workspace" }, ...workspaces.map(w => ({ value: w.id, label: w.name }))]} />
      </label>}
      </div>
      <div className="project-form-sections">
        <ProjectFormSection id="agent" title="Agent & account" summary={agentSummary} defaultOpen>
      {!db.accounts.length ? (
        <div className="setup-note">
          <strong>No agent accounts connected yet</strong>
          <p>
            You can save this project now. Before starting a thread, set
            up Codex or Claude Code and sign in to an account.
          </p>
          <Button
            type="button"
            variant="outline"
            onClick={openAccounts}
          >
            Set up agents & accounts
          </Button>
        </div>
      ) : (
        <>
          <Picker
            label="Agent for this project"
            value={editing.policy}
            onChange={(v) =>
              setEditing((p) => ({
                ...p,
                policy: v as Project["policy"],
              }))
            }
            options={[
              {
                value: "inherit",
                label: `Last selected: ${accountLabel(db, resolveAccount(db))}`,
              },
              { value: "fixed", label: "Always use this account" },
              {
                value: "last",
                label: "Remember last used in this project",
              },
            ]}
          />
          {editing.policy === "fixed" && (
            <Picker
              label="Account for this project"
              value={editing.account || ""}
              onChange={(v) =>
                setEditing((p) => ({ ...p, account: v }))
              }
              options={db.accounts.map((a) => ({
                value: a.id,
                label: agentDisplayName(a),
              }))}
            />
          )}
          <p className="capture-help">This project setting applies when new threads are set to Per project. With Last selected across projects, your last pick wins. Change that in Agents & accounts.</p>
          <p className="capture-help">
            {editing.policy === "fixed"
              ? `New threads use ${accountLabel(db, editing.account || "")}.`
              : editing.policy === "last"
                ? `Remembers this project's last account. Until then: ${accountLabel(db, resolveAccount(db))}.`
                : `New threads use your last selection, currently ${accountLabel(db, resolveAccount(db))}.`}
          </p>
          <Button type="button" variant="ghost" onClick={openAccounts}>
            Manage accounts
          </Button>
        </>
      )}
        </ProjectFormSection>
        {editing.id && <ProjectFormSection id="objective" title="Objective" summary={firstLine(db.projects.find(p => p.id === editing.id)?.objective ?? editing.objective) || "Not set"}>
          <ProjectObjective projectId={editing.id} objective={db.projects.find(p => p.id === editing.id)?.objective ?? editing.objective} disabled={!native} onSaved={refresh} />
        </ProjectFormSection>}
        <ProjectFormSection id="ship" title="Commit & push prompt" summary={editing.ship_prompt?.trim() ? `Custom: ${firstLine(editing.ship_prompt)}` : "Default"}>
      <label>
        <span className="sr-only">Commit & push prompt</span>
        <Textarea rows={4} value={editing.ship_prompt ?? ""} placeholder={SHIP_PROMPT}
          onChange={e => setEditing(p => ({ ...p, ship_prompt: e.target.value }))} />
      </label>
      <p className="capture-help">Leave empty to use the default. The first line becomes the thread title.</p>
      {editing.ship_prompt?.trim() && <Button type="button" variant="outline" onClick={() => setEditing(p => ({ ...p, ship_prompt: null }))}>Reset to default</Button>}
        </ProjectFormSection>
        <ProjectFormSection id="dev-server" title="Dev server" summary={serverDraft.command.trim() || "Not set"} forceOpen={!!serverFieldError}>
      <ProjectDevServerFields draft={serverDraft} error={serverFieldError} disabled={!native}
        onChange={draft => { setServerDraft(draft); setServerFieldError(null); }} />
        </ProjectFormSection>
        {editing.kind !== "commander" && editing.kind !== "manager" && <ProjectFormSection id="email" title="Email accounts" summary={(editing.email_accounts ?? []).length ? `${(editing.email_accounts ?? []).length} connected` : "None"}>
      <ConnectedEmailAccountsField command={desktopGoogleCommand} enabled={native} disabled={!native}
        value={editing.email_accounts ?? []} onChange={email_accounts => setEditing(p => ({ ...p, email_accounts }))}
        inherited={workspaces.filter(w => editing.id && w.projects.includes(editing.id)).flatMap(w => (w.email_accounts ?? []).map(account => ({ account, workspace: w.name })))}
        onOpenAccounts={() => { setProjectModal(false); setProjectSheet(null); setPane(null); setDialog("google"); }} sources={desktopEmailSources} />
        </ProjectFormSection>}
      </div>
      <p className="capture-help">
        Multiple conversations can run at the same time. Threads share the project files.
      </p>
      </div>
      <div className={pinned ? "project-form-footer" : "contents"}>
        {pinned && saveError && <p role="alert" className="inline-error m-0 min-w-0 flex-1">{saveError}</p>}
        <Button
          disabled={
            !native ||
            working ||
            !editing.name ||
            !editing.path ||
            (editing.policy === "fixed" && !editing.account)
          }
        >
          Save project
        </Button>
      </div>
    </form>
  );
  const projectForm = renderProjectForm(false);
  return (
    <div className={`dev-app native-workspace${settingsVisible ? " settings-visible" : ""}${native && /Mac/.test(navigator.platform) ? " native-macos" : ""}`}>
      <GlobalSearch open={globalSearchOpen} onOpenChange={setGlobalSearchOpen} projects={listProjects} threads={generalSessions} onSelect={result => {
        if (result.kind !== 'thread') { setDialog(null); setCommanderOpen(false); setManagerOpen(null); setHome(false); setPane(null); }
        if (result.kind === 'thread') openThread(result.id);
        else { setSelected(''); setWorkspaceFilter('all'); setProjectFilter(result.id); setFilter('all'); setOlderPages({}); if (listPanel.current?.isCollapsed()) listPanel.current.expand(); }
      }} />
      <a className="skip-link" href={settingsVisible ? "#settings-content" : "#thread-composer"}>
        {settingsVisible ? "Skip to settings" : "Skip to message composer"}
      </a>
      <header ref={titlebarRef} inert={intakeActive} className="app-titlebar workbench-toolbar native-titlebar" data-tauri-drag-region>
        <div className="titlebar-leading" data-tauri-drag-region>
          {!sidebarOff && <TooltipProvider><Tooltip>
            <TooltipTrigger asChild>
              <Button
                variant="ghost"
                size="icon"
                className="titlebar-sidebar-toggle"
                aria-label={listHidden ? "Show thread list" : "Hide thread list"}
                aria-pressed={!listHidden}
                onClick={toggleList}
              >
                <PanelLeft size={16} aria-hidden="true" />
              </Button>
            </TooltipTrigger>
            <TooltipContent side="bottom" sideOffset={6}>{listHidden ? "Show thread list" : "Hide thread list"}</TooltipContent>
          </Tooltip></TooltipProvider>}
          <button
            type="button"
            className="titlebar-brand titlebar-brand-button"
            aria-label="Dashboard"
            aria-current={homeActive && !settingsVisible ? "page" : undefined}
            title="Dashboard (⌘ 1)"
            onClick={goHome}
          >
            <img src={brandMascotUrl} alt="" draggable={false} />
            <span aria-hidden="true">fredd<span className="titlebar-brand-a">a</span>i</span>
          </button>
        </div>
        <TitlebarRecording enabled={native && !windowThread} />
        <TitlebarProcessing enabled={native && !windowThread} db={listDb} onOpenThread={id => { void refresh().catch(() => {}); openThread(id); }} />
        <div className="titlebar-actions" data-tauri-drag-region>
          <TooltipProvider>
          <ThreadStats sessions={generalSessions.filter(t =>
            (!activeWorkspace || activeWorkspace.projects.includes(t.project)) &&
            (projectFilter === "all" || t.project === projectFilter))} />
          {!threadSheet && !boardSheet && !projectSheet && callIndicator}
          {homeActive && <div className="titlebar-model-picker titlebar-group" role="group" aria-label="Scope and agent" ref={setHomePickerSlot} data-no-drag />}
          <div className="titlebar-group" role="group" aria-label="Intake and search" data-no-drag>
            {native && <IntakeButton onOpen={() => { goHome(); setIntake("review"); }} />}
            <Tooltip>
              <TooltipTrigger asChild>
                <Button variant="ghost" size="icon" aria-label="Global search" onClick={() => setGlobalSearchOpen(true)}><Search size={16} aria-hidden="true" /></Button>
              </TooltipTrigger>
              <TooltipContent side="bottom" sideOffset={6}>Search threads and projects (⌘ K, /)</TooltipContent>
            </Tooltip>
          </div>
          <div className="titlebar-group titlebar-cluster" role="group" aria-label="Quick actions" data-no-drag>
            {native && <DashboardCall macCommander={navigator.platform.startsWith("Mac")} modelPicker={<ComposerAgentPicker options={db.accounts.map(a => ({ id: a.id, label: agentDisplayName(a), account: a }))} agent={chiefCallAccount?.id ?? ""} onAgentChange={(id, model) => {
              const value = { agent: id, model, effort: "default" };
              if (chiefCallThread) setReplySelections(previous => ({ ...previous, [chiefCallThread.id]: value }));
              setCommanderSelection({ ...value, account: id, speed: undefined });
            }} account={chiefCallAccount} native={native} modelConfiguration={db.preferences.model_configuration} value={chiefCallPick} onChange={value => {
              if (chiefCallThread) setReplySelections(previous => ({ ...previous, [chiefCallThread.id]: value }));
              if (chiefCallAccount) setCommanderSelection({ ...value, account: chiefCallAccount.id, speed: value.speed === "fast" ? "fast" : undefined });
            }}/>} composerSlot={callSlot} onOpenCall={openCommander} assistantName={assistantName} onBlocked={(message, fields) => setError(callErrorBanner(message, !!fields))} onActive={onDashboardCallActive} visible={!settingsVisible} enabled={!!commanderData.state?.project.account || db.accounts.length > 0} sendText={(text, options) => sendToCommander(text, true, options)} callFocus={{ get: macFocus.getFocus, focus: macFocus.focus, unavailable: !!macFocus.error }} purgeVoiceQueue={async () => { if (await purgeVoiceQueued(db.queues?.find(q => q.session === commanderData.state?.thread_id))) await refresh(); }}
              projectNameUppercase={projectNameUppercase} commandCenter={{ projects: listProjects, accounts: db.accounts, native, modelConfiguration: db.preferences.model_configuration, homeAccountId: homeAccount || undefined, homeSelections, launch: launchCommand }}
              view={{ busy: db.sessions.some(t => t.id === commanderData.state?.thread_id && busy(t)), messages: db.sessions.find(t => t.id === commanderData.state?.thread_id)?.messages ?? [], failed: threadFailure(db.sessions.find(t => t.id === commanderData.state?.thread_id)) }} />}
            {canShowAndTell(native) && <ShowAndTellButton tooltip="Record a show and tell" />}
            <ContextMenu>
              <Tooltip>
                <TooltipTrigger asChild>
                  <ContextMenuTrigger asChild>
                    <Button variant="ghost" size="icon" aria-label="New thread" onClick={newThread}><Plus size={16} aria-hidden="true" /></Button>
                  </ContextMenuTrigger>
                </TooltipTrigger>
                <TooltipContent side="bottom" sideOffset={6}>New thread (⌘ N). Right-click for a private thread.</TooltipContent>
              </Tooltip>
              <ContextMenuContent>
                <ContextMenuItem disabled={!native} onSelect={() => newThreadInProject(projectFilter !== "all" ? projectFilter : "", true, false, true)}><EyeOff size={14} aria-hidden="true" />New private thread</ContextMenuItem>
              </ContextMenuContent>
            </ContextMenu>
          </div>
          <div className="titlebar-group" role="group" aria-label="View and settings" data-no-drag>
            {homeActive && <HomeTitlebarControls hiddenCount={dashboardProjectOrder.filter(id => listProjects.find(p => p.id === id)?.dashboard_hidden).length} onAddProject={addProject} />}
            <Tooltip>
              <TooltipTrigger asChild>
                <Button variant="ghost" size="icon" aria-label="Settings" onClick={() => setDialog("settings")}><SettingsGear size={16} aria-hidden="true" /></Button>
              </TooltipTrigger>
              <TooltipContent side="bottom" sideOffset={6}>Settings (⌘,)</TooltipContent>
            </Tooltip>
          </div>
          </TooltipProvider>
        </div>
      </header>
      {/* App notifications (update / restart notices) sit top-right, just under the title bar. */}
      <Toaster position="top-right" offset={{ top: "calc(var(--bar-h, 52px) + 12px)", right: 16 }} />
      <ConnectionIndicator connection={connection} onRetry={() => { void refresh().catch(() => {}); }} />
      <ShowAndTellToaster />
      <ShowAndTellHost enabled={native && !windowThread} db={listDb} defaultPermission={permissionMode} sheetOpen={!settingsVisible}
        onOpenThread={id => { void refresh().catch(() => {}); openThread(id); }} onOpenVoiceSettings={() => setDialog("voice")}/>

      {newVoiceCall.snapshot && newVoiceCall.controller && !newStage.open && onCallDraft && <CallStage variant="composer" call={newVoiceCall.controller} snapshot={newVoiceCall.snapshot} agentBusy={!!newCallSession && busy(newCallSession)} onEnd={newVoiceCall.end} onMinimise={newStage.minimise} agentName={newAccount ? agentDisplayName(newAccount) : "Agent"} avatar={null} onOpenStage={dialog === "new" && newVoiceCall.snapshot.active ? newStage.reopen : undefined} />}
      <div className="app-body" inert={intakeActive}>
        <main className="workbench">
          <div className={`workbench-panes ${scheduleView || (task && !homeActive) || dialog === "new" ? "has-detail" : ""}`}>
            <ResizablePanelGroup orientation="horizontal" defaultLayout={threadPaneLayout.defaultLayout} onLayoutChanged={(...args: Parameters<typeof threadPaneLayout.onLayoutChanged>) => threadPaneLayout.onLayoutChanged(...args)}>
              {!sidebarOff && <ResizablePanel id="thread-list" defaultSize="42%" minSize="220px" collapsible collapsedSize="0%" collapsedThreshold="180px" panelRef={listPanel} onResize={onListResize}>
                <section ref={projectNavigation} className="thread-browser project-navigation" aria-label="Threads" aria-busy={projectImportBusy}>
                  {(projectDropActive || projectImportBusy) && <div className="project-drop-overlay" role="status">
                    <FolderGit2 size={28} />
                    <strong>{projectImportBusy ? "Adding project folders…" : "Drop folders to add projects"}</strong>
                    <span>Folder names and your agent settings are used automatically.</span>
                  </div>}
                  <div className="dashboard-navigation">
                    <button
                      type="button"
                      className="dashboard-link"
                      aria-current={homeActive && !settingsVisible ? "page" : undefined}
                      title="Dashboard (⌘ 1)"
                      onClick={goHome}
                    >
                      <DashboardNavIcon />
                      <span>Dashboard</span>
                    </button>
                    {commanderProject && <button
                      type="button"
                      className="dashboard-link"
                      aria-current={commanderActive && !settingsVisible ? "page" : undefined}
                      aria-label={`Open ${commanderProject.name}`}
                      title={`Open ${commanderProject.name}`}
                      onClick={openCommander}
                    >
                      <img src={brandMascotUrl} width={15} height={15} alt="" />
                      <span>{commanderProject.name}</span>
                    </button>}
                    <button
                      type="button"
                      className="dashboard-link"
                      aria-current={scoutActive && !settingsVisible ? "page" : undefined}
                      aria-label="Open Scout"
                      title="Open Scout"
                      onClick={openScout}
                    >
                      <img src={scoutIconUrl} width={15} height={15} alt="" />
                      <span>Scout</span>
                    </button>
                  </div>
                  <ThreadViewToggle value={navView} onChange={view => { setNavView(view); setRecentPages(0); }} />
                  <div className="list-heading list-search-row">
                    <button
                      ref={search}
                      type="button"
                      className="list-search-trigger"
                      aria-label="Search"
                      title="Search threads and projects (⌘ K)"
                      onClick={() => setGlobalSearchOpen(true)}
                    >
                      <Search size={13} aria-hidden="true" />
                      <span className="list-search-trigger-label">Search…</span>
                      <kbd>⌘K</kbd>
                    </button>
                  </div>
                  <div className="thread-filter-row">
                    {workspaces.length > 0 && <Picker label="Workspace filter" dropdown value={activeWorkspace?.id || "all"}
                        onChange={v => { setWorkspaceFilter(v); setProjectFilter("all"); setOlderPages({}); if (v === "all") setFilter("all"); }}
                        options={[{ value: "all", label: "All workspaces" }, ...workspaces.map(w => ({ value: w.id, label: w.name }))]} />}
                    <Picker
                      label="Project filter"
                      dropdown
                      value={projectFilter}
                      onChange={(v) => {
                        setProjectFilter(v);
                        setOlderPages({});
                      }}
                      options={[
                        { value: "all", label: "All projects" },
                        ...workspaceProjects.map((p) => ({
                          value: p.id,
                          label: p.name,
                        })),
                      ]}
                    />
                    <Picker
                      label="Status filter"
                      dropdown
                      value={filter}
                      onChange={(v) => {
                        setFilter(v);
                        setOlderPages({});
                      }}
                      options={[
                        { value: "all", label: "All threads" },
                        { value: "attention", label: "Needs attention" },
                        { value: "unread", label: "Unread" },
                        { value: "running", label: "Running" },
                        { value: "failed", label: "Failed" },
                        { value: "done", label: "Finished" },
                        { value: "scheduled", label: "Scheduled runs" },
                        { value: "archived", label: "Archived" },
                        { value: "deleted", label: "Deleted" },
                      ]}
                    />

                  </div>
                  <ActiveFilterChips chips={filterChips} />
                  <ScrollArea className="thread-list-scroll min-h-0 flex-1" viewportRef={list} viewportProps={{ className: "thread-list", "aria-label": "Thread list" }}>
                    <ThreadSelectionBar listRef={list} />
                    {navView === "recent" ? (
                      <>
                        <ThreadList key={`recent:${filter}:${projectFilter}`} threads={recent.threads} renderRow={row} purging={purgedIds} />
                        <RecentThreadsFooter className="thread-history" remaining={recent.remaining} expanded={recent.expanded}
                          onMore={() => setRecentPages(p => p + 1)} onLess={() => setRecentPages(0)} />
                        {!recent.threads.length && <p className="thread-recent-empty" role="status">{snapshotLoaded || cachedView ? "No recent threads" : "Loading…"}</p>}
                      </>
                    ) : grouped ? (
                      projectOrder.map((pid) => {
                        const p = db.projects.find((p) => p.id === pid);
                        const collapsed = collapsedProjects.includes(pid);
                        const projectSchedules = (db.schedules || []).filter(s => s.project === pid);
                        const managerWaiting = managerWaitingFor(pid);
                        return (
                          <section key={pid} data-project-id={pid} data-collapsed={collapsed} aria-label={`${p?.name} threads`}
                            className={projectDrag?.target === pid && projectDrag.id !== pid ? `project-reorder-${projectDrag.after ? "after" : "before"}` : undefined}>

                            <div className="project-group-heading">
                              <button type="button" className="project-drag-handle"
                                aria-label={`Reorder ${p?.name}`}
                                title="Drag to reorder · Alt+↑/↓ to move"
                                onKeyDown={e => {
                                  if (!e.altKey || !["ArrowUp", "ArrowDown"].includes(e.key)) return;
                                  e.preventDefault();
                                  const offset = e.key === "ArrowUp" ? -1 : 1;
                                  const target = projectOrder[projectOrder.indexOf(pid) + offset];
                                  if (target) moveProjectGroup(pid, target, offset > 0);
                                }}
                                onPointerDown={e => {
                                  if (e.button !== 0) return;
                                  e.currentTarget.setPointerCapture(e.pointerId);
                                  setProjectDrag({ id: pid, target: pid, after: false });
                                }}
                                onPointerMove={e => {
                                  if (!e.currentTarget.hasPointerCapture(e.pointerId)) return;
                                  const section = document.elementFromPoint(e.clientX, e.clientY)?.closest<HTMLElement>("section[data-project-id]");
                                  if (!section || !projectNavigation.current?.contains(section)) return;
                                  const bounds = section.getBoundingClientRect();
                                  setProjectDrag({ id: pid, target: section.dataset.projectId!, after: e.clientY > bounds.top + bounds.height / 2 });
                                  const viewport = list.current;
                                  if (viewport) {
                                    const rect = viewport.getBoundingClientRect();
                                    if (e.clientY < rect.top + 35) viewport.scrollTop -= 16;
                                    if (e.clientY > rect.bottom - 35) viewport.scrollTop += 16;
                                  }
                                }}
                                onPointerUp={e => {
                                  if (projectDrag && projectNavigation.current?.contains(document.elementFromPoint(e.clientX, e.clientY))) {
                                    moveProjectGroup(projectDrag.id, projectDrag.target, projectDrag.after);
                                  }
                                  setProjectDrag(null);
                                }}
                                onPointerCancel={() => setProjectDrag(null)}
                                onLostPointerCapture={() => setProjectDrag(null)}
                              ><GripVertical size={13} /></button>
                              {p?.kind === "commander" ? <>
                                <button type="button" className="project-toggle" aria-label={`Open ${p.name}`} title={`Open ${p.name}`} onClick={openCommander}>
                                  <ProjectLabel name={p.name} color={p.color} uppercase={projectNameUppercase} />
                                </button>
                              </> : <button type="button" className="project-toggle"
                                aria-expanded={!collapsed}
                                aria-label={`${collapsed ? "Expand" : "Collapse"} ${p?.name}`}
                                title={`${collapsed ? "Expand" : "Collapse"} ${p?.name}`}
                                onClick={() => setCollapsedProjects(c => c.includes(pid) ? c.filter(x => x !== pid) : [...c, pid])}>
                                {collapsed ? <Folder size={14} style={{ color: p?.color }} /> : <FolderOpen size={14} style={{ color: p?.color }} />}
                                <ProjectLabel name={p?.name} color={p?.color} uppercase={projectNameUppercase} />
                              </button>}
                              {p?.kind !== "commander" && p?.dev_server && <ProjectServerDot status={projectServers.statuses[pid]} />}
                              {p?.kind !== "commander" && <>
                              <DropdownMenu>
                                <DropdownMenuTrigger asChild>
                                  <Button variant="ghost" size="icon" className="project-settings-button project-more-button"
                                    aria-label={`More actions for ${p?.name}`} title={`More actions for ${p?.name}`}><Ellipsis size={14} /></Button>
                                </DropdownMenuTrigger>
                                <DropdownMenuContent align="end">
                                  {native && <DropdownMenuItem onSelect={() => openManager(pid)}>
                                    <Briefcase size={14} />Manager
                                  </DropdownMenuItem>}
                                  {native && <DropdownMenuItem onSelect={() => { setScheduleProjects(ids => ids.includes(pid) ? ids.filter(id => id !== pid) : [...ids, pid]); setCollapsedProjects(ids => ids.filter(id => id !== pid)); }}>
                                    <CalendarClock size={14} />Scheduled tasks ({projectSchedules.length})
                                  </DropdownMenuItem>}
                                  <DropdownMenuItem onSelect={() => { if (!view.split) setSelected(""); setDialog(null); setScheduleView(null); setPane({ kind: "git", projectId: pid }); }}>
                                    <GitBranch size={14} />Git history
                                  </DropdownMenuItem>
                                  {p && native && <><DropdownMenuSeparator />{serverMenu(p, "dropdown")}</>}
                                  {p && <>{!native && <DropdownMenuSeparator />}<DropdownMenuItem onSelect={() => openProjectPane(p)}>
                                    <Settings2 size={14} />Project settings…
                                  </DropdownMenuItem></>}
                                </DropdownMenuContent>
                              </DropdownMenu>
                              {native && p?.path && <ShipButton projectId={pid} projectName={p.name} path={p.path} client={tauriGitClient} onShip={pid2 => createHomeThread(pid2, shipPromptFor(db.projects.find(x => x.id === pid2)))}
                                activity={db.sessions.filter(t => t.project === pid).map(t => `${t.id}:${t.status}`).join("|")} />}
                              {native && <Button
                                variant="ghost"
                                size="icon"
                                aria-label={`Manager for ${p?.name}`}
                                title={managerWaiting ? "Manager: a thread is waiting for an answer" : "Manager"}
                                aria-pressed={managerActive && managerOpen === pid && !settingsVisible}
                                data-waiting={managerWaiting || undefined}
                                className="project-settings-button project-manager-button"
                                onClick={() => openManager(pid)}
                              >
                                <Briefcase size={13} />
                              </Button>}
                              {native && <MicButton target={false} variant="ghost" className="project-settings-button project-mic-button"
                                label={`Dictate new task in ${p?.name}`}
                                onText={text => { void createHomeThread(pid, text).catch(e => setError(String(e))); }} />}
                              <Button
                                variant="ghost"
                                size="icon"
                                aria-label={`New task in ${p?.name}`}
                                title={`New task in ${p?.name}`}
                                className="project-settings-button"
                                onClick={() => newThreadInProject(pid, true, true)}
                              >
                                <Plus size={13} />
                              </Button>
                              </>}
                            </div>
                            {p?.kind !== "commander" && !collapsed && <>
                            {native && scheduleProjects.includes(pid) && <div className="project-schedules" aria-label={`${p?.name} scheduled tasks`}>
                              {projectSchedules.map(s => <button type="button" className="schedule-thread-row" key={s.id} aria-pressed={scheduleView?.id === s.id} onClick={() => {
                                setScheduleView({project: pid, id: s.id}); setHome(false); setDialog(null); setPane(null);
                                selectScheduleRun([...s.runs].reverse().find(r => r.session && db.sessions.some(t => t.id === r.session))?.session || (s.new_chat===false&&db.sessions.some(t=>t.id===s.thread)?s.thread!:""));
                              }}><CalendarClock size={15}/><span><strong>{s.name}</strong><small>{scheduleEnded(s) ? "Ended" : s.enabled ? `Next ${new Date(s.next_due).toLocaleString()}` : "Paused"}</small></span></button>)}
                              <Button variant="ghost" size="sm" onClick={() => { setScheduleView({project:pid}); setHome(false); setDialog(null); setPane(null); selectScheduleRun(""); }}> <Plus size={13}/> New scheduled task</Button>
                            </div>}
                            {pendingLaunches.filter(item => item.project === pid && !item.threadId).map(item => <div key={item.id} className="task-row compact-session" role="status" aria-label="Starting new thread"><Dot status="starting"/><span>{item.title}</span></div>)}
                            <ThreadList key={`${filter}:${hideRead}:${recentFinished}`} threads={visible.filter((t) => t.project === pid)} renderRow={row} purging={purgedIds} />
                            {recentGroup(recentFor(pid), pid)}
                            {older(pid)}
                            </>}
                          </section>
                        );
                      })
                    ) : (
                      <>
                        <ThreadList key={`${filter}:${hideRead}:${projectFilter}:${recentFinished}`} threads={visible} renderRow={row} purging={purgedIds} />
                        {recentGroup(buckets.recent, "all")}
                        {projectOrder.map(pid => older(pid))}
                      </>
                    )}
                    {!sorted.length && navView !== "recent" && (snapshotLoaded || cachedView) && (
                      <div className="native-empty">
                        <MascotHero line={listProjects.length ? "Nothing here yet. Want to start something?" : "Hi, I'm Freddy. Let's get you set up."} />
                        <FolderGit2 size={24} />
                        <h2>
                          {listProjects.length
                            ? "No matching threads"
                            : "Choose where you build"}
                        </h2>
                        <p>
                          {listProjects.length
                            ? "Start a thread or adjust your filters."
                            : "Add a local project folder, connect an account, then start a conversation."}
                        </p>
                        <Button
                          variant="outline"
                          onClick={listProjects.length ? newThread : addProject}
                        >
                          {listProjects.length ? "New thread" : "Add project"}
                        </Button>
                      </div>
                    )}

                  </ScrollArea>
                </section>
              </ResizablePanel>}
              {dialog === "new" && !fromHomeCard.current && <>
                <ResizableHandle withHandle className={listHidden || sidebarOff ? "hidden" : undefined} />
                <ResizablePanel id="thread-detail" defaultSize={sidebarOff ? "100%" : "58%"} minSize="20%">
                  {newConversation()}
                </ResizablePanel>
              </>}
              <Sheet open={(dialog === "new" && fromHomeCard.current) || !!homeCreatedThread} onOpenChange={open => { if (!open) closeHomeComposer(); }}>
                <SheetContent showCloseButton={false} className="project-sheet native-workspace w-[min(760px,96vw)] gap-0 p-0 sm:max-w-none" aria-describedby={undefined}
                  onInteractOutside={ignoreShowAndTellDock}>
                  <SheetTitle className="sr-only">{homeCreatedThread ? "Conversation" : "New thread"}</SheetTitle>
                  {homeCreatedThread ? sheetConversation(homeCreatedThread, setHomeCreatedThread, closeHomeComposer) ?? newConversation() : newConversation()}
                </SheetContent>
              </Sheet>
              {projectSheet && <ThreadSheet key={projectSheetEpoch} kind="project" threadId="project-settings" returnFocus={() => projectSheetOpener.current} onClose={() => setProjectSheet(null)} callIndicator={!threadSheet && !boardSheet && callIndicator}>
                {requestClose => <section className="flex h-full min-h-0 min-w-0 flex-col" aria-label="Project settings">
                  <div className="pane-title">
                    <strong className="pane-project-name" style={{ color: editing.color }}>{editing.name || "Project"}</strong>
                    <span className="pane-sep" aria-hidden="true">/</span>
                    <h1 className="pane-thread-title">Settings</h1>
                    <Button variant="ghost" size="icon" className="ml-auto" aria-label="Close project settings" onClick={requestClose}><X size={14} /></Button>
                  </div>
                  <ScrollArea className="min-h-0 flex-1" viewportProps={{ "aria-label": "Project settings" }}>
                    <div className="settings-form mx-auto w-full max-w-3xl p-4 md:p-6">
                      {error && <p role="alert" className="inline-error mb-4">{error}</p>}
                      {projectForm}
                    </div>
                  </ScrollArea>
                </section>}
              </ThreadSheet>}
              {boardSheet && boardsAvailable && <ThreadSheet key={boardSheetEpoch} kind="board" threadId="board" returnFocus={() => boardSheetOpener.current} onClose={() => setBoardSheet(null)} callIndicator={!threadSheet && callIndicator}
                stepBack={() => { if (boardSheet.hub && boardSheet.boardId) { setBoardSheet({ ...boardSheet, boardId: null }); return true; } return false; }}>
                {requestClose => <ThreadLinksContext.Provider value={boardSheetLinks}>
                  <BoardsSurface state={boardsState} client={desktopBoardsClient} desktop chat={boardChat} onOpenInWindow={native ? openBoardWindow : undefined} projectName={id => db.projects.find(pr => pr.id === id)?.name} filter={boardSheet.filter} hub={boardSheet.hub} boardId={boardSheet.boardId}
                    title={boardsSurfaceTitle(boardSheet.filter)}
                    onOpenBoard={id => setBoardSheet({ ...boardSheet, boardId: id, hub: id === null ? true : boardSheet.hub })}
                    onClose={requestClose} />
                </ThreadLinksContext.Provider>}
              </ThreadSheet>}
              {threadSheetNode}
              {homeActive && <>
                <ResizableHandle withHandle className={listHidden || sidebarOff ? "hidden" : undefined} />
                <ResizablePanel id="thread-detail" defaultSize={sidebarOff ? "100%" : "58%"} minSize="20%">
                  <div className="home-pane">
                    <HomeView
                      loadState={!snapshotLoaded && !cachedView ? (fetchFailure ? { error: fetchFailure.message, onRetry: () => { void refresh().catch(() => {}); } } : "loading") : undefined}
                      chiefRequest={chiefRequest}
                      studioView={studioView} onStudioView={setStudioView} scoutSlotRef={scoutSlot}
                      boards={boardsAvailable ? { boards: boardsState.boards, onOpen: id => openBoardSheet({ boardId: id }), onOpenHub: filter => openBoardSheet({ filter }), client: desktopBoardsClient, onChanged: boardsState.reload } : undefined}
                      boardsUnavailable={native && boardsState.unavailable}
                      git={native ? { client: tauriGitClient, onShip: id => { void createHomeThread(id, shipPromptFor(db.projects.find(x => x.id === id))).catch(e => { console.error(`ship: could not start the commit & push thread for ${id}`, e); setError(String(e)); }); },
                        onOpenHistory: id => { if (!view.split) setSelected(""); setDialog(null); setScheduleView(null); setPane({ kind: "git", projectId: id }); } } : undefined}
                      onOpenProjectSettings={id => { const p = db.projects.find(x => x.id === id); if (p) openProjectSheet(p); }}
                      projectServer={native ? { actions: serverMenu, indicator: project => project.dev_server ? <ProjectServerDot status={projectServers.statuses[project.id]} /> : null } : undefined}
                      onSetProjectHidden={native ? (project, hidden) => { void action(async () => { await invoke("set_project_hidden", { project, hidden }); await refresh(); return true; }); } : undefined}
                      onSetProjectPinned={native ? async (project, pinned) => (await action(async () => { await invoke("set_project_pinned", { project, pinned }); await refresh(); return true; })) === true : undefined}
                      queuedThreadIds={new Set((db.queues ?? []).filter(q => q.messages.some(m => !isBackgroundWake(m))).map(q => q.session))}
                      modelConfiguration={db.preferences.model_configuration}
                      projectNameUppercase={projectNameUppercase}
            sessions={listSessions.filter(t => !isCommanderThread(t, commanderProjectId))} read={read} projects={dashboardProjectOrder.flatMap(id => { const project = listProjects.find(p => p.id === id); return project ? [project] : []; })} accounts={db.accounts} schedules={db.schedules}
            renderSchedule={(s, close) => <ScheduleManager key={s.id} compact db={listDb} native={native} projectId={s.project} scheduleId={s.id} onRefresh={refresh} onSelect={openThread} onDeleted={close} onClose={close} />}
            renderProjectSchedules={native ? (projectId, close) => <ScheduleManager key={projectId} compact db={listDb} native={native} projectId={projectId} onRefresh={refresh} onSelect={id => { close(); openThread(id); }} /> : undefined}
            workspaces={workspaces}
            onMoveProjectToWorkspace={moveProjectToWorkspaceAction}
            canCreate={native}
            onOpenThread={openThread} onOpenThreadAsPage={openThreadAsPage}
            onTogglePin={(id, pinned) => void changeThread(id, pinned ? "pin" : "unpin")}
            threadMenu={id => { const t = db.sessions.find(x => x.id === id); return t ? threadMenuItems(t) : null; }}
            renderThread={(id, navigation) => conversation("left", id, navigation.onOpenThread, navigation.onClose, undefined, navigation.sideChat)}
            onWatchThreads={setHomeSheetThreads} onSheetFocus={setHomeSheetFocus}
            onThreadViewed={t => { if (t.status === "done" || t.status === "failed") markThreadRead(t); }}
            onAddProject={addProject}
            onNewThread={project => newThreadInProject(project, true, true)} fileDropProject={fileDropProject}
            onOpenManager={native ? openManager : undefined} managerWaiting={managerWaitingFor}
            pendingLaunches={pendingLaunches}
            native={native} homeSelections={homeSelections} homeAccount={homeAccount} onHomeAccount={setHomeAccount} modelPickerSlot={homeActive ? homePickerSlot : undefined}
            onHomeSelection={(account, selection) => setHomeSelections(previous => ({ ...previous, [account]: selection }))}
            onCreateThread={createHomeThread}
            commander={native ? { onOpen: openCommander, onCall: () => window.dispatchEvent(new Event(START_DASHBOARD_CALL_EVENT)), callActive: dashboardCallActive, onSend: async (text: string) => { await sendToCommander(text); } } : undefined}
            resolveLaunch={resolveHomeTile}
            onRespond={respondPending}
          />
                  </div>
                </ResizablePanel>
              </>}
              {commanderActive && <>
                <ResizableHandle withHandle className={listHidden || sidebarOff ? "hidden" : undefined} />
                <ResizablePanel id="thread-detail" defaultSize={sidebarOff ? "100%" : "58%"} minSize="20%">
                  <CommanderView projects={listProjects} allProjects={db.projects} schedules={db.schedules} threads={db.sessions.filter(t => !t.deleted_at)}
                    renderConversation={id => selected === id ? conversation(view.focus) : null}
                    onSelectThread={id => { commanderThread.current = id; if (selected !== id) setSelected(id); }}
                    onOpenThread={id => { openThread(id); }}
                    onNewThread={project => newThreadInProject(project)}
                    onManageSchedules={() => setDialog("schedules")} />
                </ResizablePanel>
              </>}
              {managerActive && managerScope && <>
                <ResizableHandle withHandle className={listHidden || sidebarOff ? "hidden" : undefined} />
                <ResizablePanel id="thread-detail" defaultSize={sidebarOff ? "100%" : "58%"} minSize="20%">
                  <CommanderView key={managerScope.projectId} scope={managerScope} managedProject={managedProject} onProjectChanged={refresh} projects={listProjects} allProjects={db.projects} schedules={db.schedules} threads={db.sessions.filter(t => !t.deleted_at)}
                    renderConversation={id => selected === id ? conversation(view.focus) : null}
                    onSelectThread={id => { commanderThread.current = id; if (selected !== id) setSelected(id); }}
                    onOpenThread={openThread}
                    onNewThread={project => newThreadInProject(project)}
                    onFirstMessage={(text, request) => startManager(managerScope.projectId, text, request as ManagerFirstRequest | undefined).catch(e => { failManagerStart(managerScope.projectId, e); if (request) throw e; })}
                    renderFirstComposer={({ starting, send }) => <ManagerFirstComposer key={managerScope.projectId} projectId={managerScope.projectId} projectName={managerScope.projectName} native={native}
                      accounts={db.accounts} modelConfiguration={db.preferences.model_configuration} initial={managerComposerDefaults(managerScope.projectId)} defaultPermission={permissionMode} starting={starting}
                      onSend={request => send(request.text, request)} renderChips={fileChips}
                      pickFiles={async () => { const paths = await open({ multiple: true, directory: false, title: "Attach files" }); return paths ? invoke<Attachment[]>("stage_attachments", { paths: typeof paths === "string" ? [paths] : paths }) : []; }}
                      stageFiles={async files => invoke<Attachment[]>("stage_pasted_files", { files: await preparePastedFiles(files) })} />}
                    onManageSchedules={() => setDialog("schedules")}
                    renderSchedules={projectId => <ScheduleManager key={projectId} compact db={listDb} native={native} projectId={projectId} onRefresh={refresh} onSelect={openThread} />} />
                </ResizablePanel>
              </>}
              {pane?.kind === "git" && !dialog && !homeActive && !scheduleView && <>
                <ResizableHandle withHandle className={listHidden || sidebarOff ? "hidden" : undefined} />
                <ResizablePanel id="thread-detail" defaultSize={sidebarOff ? "100%" : "58%"} minSize="20%">
                  <GitHistoryPanel key={pane.projectId} project={db.projects.find(p => p.id === pane.projectId)} native={native} onClose={() => { setPane(null); setTimeout(focusList, 0); }} />
                </ResizablePanel>
              </>}
              {pane?.kind === "project" && !dialog && !homeActive && !scheduleView && <>
                <ResizableHandle withHandle className={listHidden || sidebarOff ? "hidden" : undefined} />
                <ResizablePanel id="thread-detail" defaultSize={sidebarOff ? "100%" : "58%"} minSize="20%">
                  <section className="thread-detail flex h-full min-h-0 min-w-0 flex-col" aria-label="Project settings">
                    <div className="pane-title">
                      <strong className="pane-project-name" style={{ color: editing.color }}>{editing.name || "Project"}</strong>
                      <span className="pane-sep" aria-hidden="true">/</span>
                      <h1 className="pane-thread-title">Settings</h1>
                      <Button variant="ghost" size="icon" className="ml-auto" aria-label="Close project settings" onClick={() => { setPane(null); setTimeout(focusList, 0); }}><X size={14} /></Button>
                    </div>
                    <ScrollArea className="min-h-0 flex-1" viewportProps={{ "aria-label": "Project settings" }}>
                      <div className="settings-form mx-auto w-full max-w-3xl p-4 md:p-6">
                        {error && <p role="alert" className="inline-error mb-4">{error}</p>}
                        {projectForm}
                      </div>
                    </ScrollArea>
                  </section>
                </ResizablePanel>
              </>}
              {pane?.kind === "boards" && !dialog && !homeActive && !scheduleView && <>
                <ResizableHandle withHandle className={listHidden || sidebarOff ? "hidden" : undefined} />
                <ResizablePanel id="thread-detail" defaultSize={sidebarOff ? "100%" : "58%"} minSize="20%">
                  <ThreadLinksContext.Provider value={boardsLinks}>
                    <BoardsSurface state={boardsState} client={desktopBoardsClient} desktop chat={boardChat} onOpenInWindow={native ? openBoardWindow : undefined} projectName={id => db.projects.find(pr => pr.id === id)?.name} filter={pane.filter} hub={pane.hub} boardId={pane.boardId ?? null}
                      title={boardsSurfaceTitle(pane.filter)}
                      onOpenBoard={id => setPane({ ...pane, boardId: id, hub: id === null ? true : pane.hub })}
                      onClose={() => { setPane(null); if (pane.returnHome) setHome(true); setTimeout(focusList, 0); }} />
                  </ThreadLinksContext.Provider>
                </ResizablePanel>
              </>}
              {scheduleView && dialog !== "new" && <>
                <ResizableHandle withHandle className={listHidden || sidebarOff ? "hidden" : undefined} />
                <ResizablePanel id="schedule-workspace" defaultSize={sidebarOff ? "100%" : "70%"} minSize="30%">
                  <ScheduleManager key={`${scheduleView.project}:${scheduleView.id || "new"}`} db={listDb} native={native} projectId={scheduleView.project} scheduleId={scheduleView.id} onRefresh={refresh} onSelect={selectScheduleRun} onDeleted={() => setScheduleView(null)} onClose={() => setScheduleView(null)} onSaved={id=>setScheduleView({project:scheduleView.project,id})}
                    conversation={({form}) => task ? conversation(view.focus) : <section className="thread-detail new-conversation" aria-label="Routine conversation">
                      <div className="pane-title"><span>{form.name || "New routine"}</span></div>
                      <div className="chat-surface">
                        <div className="chat-transcript"><div className="routine-empty"><CalendarClock size={24}/><h2>This routine hasn’t been run yet</h2><p>{form.id ? "Choose Run now in the configuration panel to start its first conversation." : "Add a name and schedule, then save your routine."}</p></div></div>

                      </div>
                    </section>}/>

                </ResizablePanel>
              </>}
              {dialog !== "new" && !homeActive && !commanderActive && !managerActive && !scheduleView && (task || splitActive) && !(pane && !dialog) && (
                <>
                  <ResizableHandle withHandle className={listHidden || sidebarOff ? "hidden" : undefined} />
                  <ResizablePanel id="thread-detail" defaultSize={sidebarOff ? "100%" : "58%"} minSize="20%">
                    {splitActive ? (
                      <ResizablePanelGroup orientation="horizontal">
                        {(["left", "right"] as const).map((side, index) => <Fragment key={side}>
                          {index > 0 && <ResizableHandle withHandle />}
                          <ResizablePanel defaultSize="50%" minSize="25%">{conversation(side)}</ResizablePanel>
                        </Fragment>)}
                      </ResizablePanelGroup>
                    ) : conversation(view.focus)}
                  </ResizablePanel>
                </>
              )}
            </ResizablePanelGroup>
          </div>
        </main>
      </div>
      <footer className="statusbar native-accounts" ref={statusbarRef}>
        <span role="status" className="sr-only">
          {notice}
        </span>
        <ScrollArea orientation="horizontal" className="min-w-0 flex-1 h-full" viewportProps={{ "aria-label": "Accounts" }}><div className="footer-account-list">
        <UsageFooter accounts={db.accounts} onOpen={() => setDialog("usage")} />
        </div></ScrollArea>
        {!db.accounts.length && <Button variant="ghost" size="sm" onClick={openAccounts}>
          <Plus size={13} /> Connect accounts
        </Button>}
      </footer>
      {satellite && <Dialog open={hostBrowserOpen} onOpenChange={setHostBrowserOpen}>
        <DialogContent className="capture-panel native-dialog">
          <DialogHeader><DialogTitle>Choose project folder</DialogTitle><DialogDescription>Folders on your original Mac</DialogDescription></DialogHeader>
          {hostBrowserOpen && <ProjectBrowser client={hostFolderClient} connected onAdded={async () => setHostBrowserOpen(false)} />}
        </DialogContent>
      </Dialog>}
      <Dialog open={!!threadDialog} onOpenChange={open => { if (!open && !working) setThreadDialog(null); }}>
        <DialogContent className="capture-panel native-dialog" onCloseAutoFocus={e => { e.preventDefault(); focusList(); }}>
          <ScrollArea viewportProps={{ style: { maxHeight: "calc(85dvh - 3rem)" }, "aria-label": "Thread action details" }}><div className="grid gap-4 pr-3">
          <DialogHeader>
            <DialogTitle>{shownDialog?.action === "review" ? "Review decision" : shownDialog?.action === "resume" ? "Resume thread" : shownDialog?.action === "move" ? "Change project" : shownDialog?.action === "rename" ? "Rename thread" : "Delete thread"}</DialogTitle>
            <DialogDescription>{dialogThread?.title ?? shownDialog?.title ?? "This thread is no longer available."}</DialogDescription>
          </DialogHeader>
          {error && <p role="alert" className="inline-error">{error}</p>}
          {dialogThread && threadDialog?.action === "review" && (dialogThread.pending ?
            <Permission key={`${dialogThread.id}:${JSON.stringify(dialogThread.pending.request_id ?? dialogThread.pending.id)}`}
              pending={dialogThread.pending} provider={db.accounts.find(a => a.id === dialogThread.account)?.provider || "codex"}
              context={(() => { const t = approvalThreadContext(dialogThread, describeRequest(dialogThread.pending, providerOf(dialogThread)).why); return <ApprovalContext projectName={db.projects.find(p => p.id === dialogThread.project)?.name} doingNow={t.doingNow} why={t.why} />; })()}
              onReply={async (allow, answers, scope) => {
                await respondPending(dialogThread, allow, answers, scope);
                setThreadDialog(null);
              }} /> : <p role="status">This decision is no longer pending.</p>)}
          {dialogThread && threadDialog?.action === "move" && <form onSubmit={e => { e.preventDefault(); void changeThread(dialogThread.id, "move", moveProject); }}>
            <p className="capture-help">Changes the thread’s project group. Its original working folder, account, and conversation stay the same. Queued messages will pause.</p>
            <label>Project<Picker label="Move thread to project" value={moveProject} onChange={setMoveProject} options={listProjects.map(p => ({ value: p.id, label: p.name }))}/></label>
            <Button disabled={working || !native || !!db.host_update_pending || busy(dialogThread) || !moveProject || moveProject === dialogThread.project}>Change project</Button>
          </form>}
          {dialogThread && threadDialog?.action === "rename" && <form onSubmit={e => { e.preventDefault(); const title = renameDraft.trim(); if (!title) return; if (title === dialogThread.title) { setThreadDialog(null); return; } void action(async () => { await renameThread(dialogThread.id, title); setThreadDialog(null); return true; }); }}>
            <label>Name<Input autoFocus aria-label="Thread name" value={renameDraft} onChange={e => setRenameDraft(e.target.value)} /></label>
            <Button disabled={working || !native || !renameDraft.trim()}>Rename</Button>
          </form>}
          {threadDialog?.action === "delete" && (dialogThread || deleting) && <>
            {deleting ? <p role="status">Removing the thread and stopping its work…</p> : <p>Permanently delete this thread and its queued messages from Freddai? This cannot be undone. Active work will stop in the background. Project files and provider-side conversation history are kept.</p>}
            <Button variant="destructive" className={deleting ? "disabled:opacity-100" : undefined} aria-busy={deleting || undefined} disabled={working || !native} onClick={() => void changeThread(threadDialog.id, "purge")}>{deleting ? <><Loader2 size={14} className="activity-spin" aria-hidden="true" /> Deleting…</> : "Delete permanently"}</Button>
          </>}
          {dialogThread && threadDialog?.action === "resume" && <form onSubmit={e => { e.preventDefault(); void action(() => runPending(dialogThread.id, "resume", async () => {
            if (db.queues?.some(q => q.session === dialogThread.id)) await invoke("queue_action", { session: dialogThread.id, action: "pause", message: null });
            await invoke("launch", { project: dialogThread.project, account: null, existing: dialogThread.id, prompt: resumePrompt, options: { request_id: resumeRequest.current } });
            await refresh(); setThreadDialog(null);
          })); }}>
            <p className="capture-help">Resumes the saved conversation with its existing account, working folder, and agent settings. Existing queued messages stay paused.</p>
            <label>Message<Textarea autoFocus aria-label="Resume message" value={resumePrompt} onChange={e => setResumePrompt(e.target.value)} /></label>
            <Button disabled={working || !native || !resumePrompt.trim() || !threadCapabilities(dialogThread, db.accounts.some(a => a.id === dialogThread.account)).resume}>Resume thread</Button>
          </form>}
          <Button variant="ghost" disabled={working} onClick={() => setThreadDialog(null)}>Cancel</Button>
          </div></ScrollArea>
        </DialogContent>
      </Dialog>
      <SettingsPanel
        page={settingsVisible}
        open={settingsVisible}
        current={dialog || "settings"}
        assistantName={assistantName}
        onNavigate={setDialog}
        trail={dialog === "project" ? { parent: "projects", name: editing.id ? editing.name : "Add project" } : undefined}
        onClose={() => {
          setDialog(null); setAccountReturn(null); setTimeout(focusList, 0);
        }}
        onRestoreFocus={() => {
          if (task) composer.current?.focus();
          else search.current?.focus();
        }}
        title={
              dialog === "schedules" ? "Schedules"
                : dialog === "new"
                ? "New thread"
                : dialog === "accounts"
                  ? "Set up agents & accounts"
                  : dialog === "threads" ? "Thread display"
                  : dialog === "projects" ? "Projects"
                  : dialog === "crm" ? "Contacts"
                  : dialog === "import" ? "Import sessions"
                  : dialog === "appearance" ? "Appearance"
                  : dialog === "companion" ? "Devices & satellite"
                  : dialog === "notifications" ? "Notifications"
                  : dialog === "weblogins" ? "Website logins"
                  : dialog === "voice" ? "Voice"
                  : dialog === "mcp" ? "MCP connections"
                  : dialog === "agentconfig" ? "Agent config"
                  : dialog === "skills" ? "Skills"
                  : dialog === "commander" ? assistantName
                  : dialog === "google" ? "Connected accounts"
                  : dialog === "scout" ? "Scout sources"
                  : dialog === "scoutmodel" ? "Scout model"
                  : dialog === "background" ? "Background work"
                  : dialog === "screengrab" ? "Screen grab"
                  : dialog === "updates" ? "Updates"
                  : agentsPage
                    ? "Agents & accounts"
                    : dialog === "project"
                      ? editing.id
                        ? `${editing.name} settings`
                        : "Add project"
                      : "Keyboard shortcuts"
        }
        description={
              dialog === "schedules" ? "Schedules belong to Freddai, independently of agent sign-ins."
                : dialog === "new"
                ? "Choose the project and account for this conversation."
                : dialog === "accounts"
                  ? "Each agent’s accounts in one place. Sign in, then start a thread."
                  : dialog === "threads" ? "Choose how conversations appear in your workspace."
                  : dialog === "projects" ? "Manage local folders, their agent settings, and workspaces."
                  : dialog === "crm" ? "People you work with, and everything that happened with them: emails, meetings, notes and follow-ups."
                  : dialog === "import" ? "Bring Claude Code and Codex sessions started outside Freddai into your projects."
                  : dialog === "appearance" ? "Make Freddai feel at home with a workspace theme."
                  : dialog === "companion" ? satellite ? "This computer is a satellite app of your Mac. Pairing codes and devices below belong to that Mac." : /^Win/.test(navigator.platform) ? "Use this computer with Freddai on your Mac." : "Generate a six-digit code, then approve the device to connect to this Mac."
                  : dialog === "notifications" ? "Choose what Freddai tells you about and how long it stays on screen."
                  : dialog === "weblogins" ? "Saved site logins agents can use through a handle, without ever seeing the password."
                  : dialog === "voice" ? "Push-to-talk dictation, transcribed on this Mac."
                  : dialog === "mcp" ? "Every MCP server for Claude Code and Codex: add, edit, sign in, switch on or off, or browse integrations. Applies to new sessions."
                  : dialog === "agentconfig" ? "Hooks, plugins and memory files for Claude Code and Codex. Applies to new agent sessions."
                  : dialog === "skills" ? "One skill library shared by every agent. Installed, created or adopted skills are linked into Claude Code, Codex, Gemini, Cursor, OpenCode and Copilot."
                  : dialog === "commander" ? `Name, attitude and what ${assistantName} remembers. The app manages these quietly; edit only if you want to.`
                  : dialog === "google" ? "Connect Google accounts and start agent work when mail arrives or your calendar and Drive change."
                  : dialog === "scout" ? "Where Scout reads your mail and other sources from, and the buckets it sorts them into."
                  : dialog === "scoutmodel" ? "Choose the model Scout uses to read and sort your mail."
                  : dialog === "background" ? "Control startup and work that continues when the window closes."
                  : dialog === "screengrab" ? "Capture part of the screen and send it to a thread. Starting a capture is only possible from here."
                  : dialog === "updates" ? "See which version you are running and check for a newer one."
                  : agentsPage
                    ? "Agents, accounts, usage limits and which models Smart, Normal and Fast use."
                    : dialog === "project"
                      ? "A local folder and the agent its threads use."
                      : dialog === "help" ? "Use Command on macOS, Control elsewhere. Shortcuts never approve agent actions." : ""
        }
      >
          {error && (
            <p role="alert" className="inline-error">
              {error}
            </p>
          )}
          {dialog === "schedules" && <ScheduleManager db={listDb} native={native} onRefresh={refresh} onSelect={openThread}/>}
          {dialog === "accounts" && (
            <AccountSetup
              db={allAccountsDb}
              native={native}
              onRefresh={refresh}
              onDone={finishAccounts}
            />
          )}
          {dialog === "project" && projectForm}
          {agentsPage && (
            <>
              <section id="settings-agents-accounts" aria-labelledby="settings-agent-setup-heading">
                <h2 id="settings-agent-setup-heading">Set up agents & accounts</h2>
                <AccountSetup db={allAccountsDb} native={native} onRefresh={refresh} />
              <Field>
                <FieldLabel>Which agent new threads use</FieldLabel>
                <Picker label="New thread selection" disabled={!native || working} value={db.preferences.new_thread_policy || "last_selected"} onChange={value => void action(async () => {
                  await invoke("save_preferences", { patch: { new_thread_policy: value } });
                  await refresh();
                })} options={[
                  { value: "last_selected", label: "Last selected across projects" },
                  { value: "project", label: "Per project" },
                ]}/>
                <FieldDescription>{(db.preferences.new_thread_policy || "last_selected") === "last_selected"
                  ? `The connection you picked last is used everywhere, including in projects with their own setting. Remembered: ${accountLabel(db, resolveAccount(db))}.`
                  : "Each project uses its fixed connection, or the one last used there. Projects without a setting use your last selection."} You can override this in the new-thread composer. Changes save automatically.</FieldDescription>
              </Field>
              </section>
              <section id="settings-usage" aria-labelledby="settings-usage-heading" className="scroll-mt-4">
                <h2 id="settings-usage-heading">Accounts & usage</h2>
                <AccountOverview db={db} native={native} onManage={openAccounts} />
              </section>
              <section id="settings-models" aria-labelledby="settings-models-heading" className="scroll-mt-4">
                <h2 id="settings-models-heading">Model configuration</h2>
                <ModelConfigurationSettings configuration={db.preferences.model_configuration} providers={db.accounts.map(a => a.provider)} disabled={!native || !!db.host_update_pending} onSave={async model_configuration => { await invoke("save_preferences", { patch: { model_configuration } }); await refresh(); }} taskRouting={db.preferences.task_routing} accounts={allAccountsDb.accounts} onSaveTaskRouting={async task_routing => { await invoke("save_preferences", { patch: { task_routing } }); await refresh(); }}/>
              </section>
            </>
          )}
          {dialog === "companion" && <CompanionSettings native={native} />}
          {dialog === "notifications" && <NotificationSettings />}
          {dialog === "weblogins" && <WebsiteLogins />}
          {dialog === "crm" && <CrmSettings />}
          {dialog === "appearance" && <AppearanceSettings bubble={bubble} fontSizes={fontSizes} appearance={systemAppearance} theme={theme} onChange={setTheme} saved={themeSaved} />}
          {dialog === "voice" && <><VoiceSettings native={native && /Mac/.test(navigator.platform)}/><ShowAndTellSettings native={native && /Mac/.test(navigator.platform)}/></>}
          {(dialog === "agentconfig" || dialog === "mcp") && <AgentConfigSettings key={dialog} connectionsOnly={dialog === "mcp"} onAccounts={() => setDialog("google")} onOpenMcp={() => setDialog("mcp")} native={native} accounts={db.accounts} projects={listProjects}/>}
          {dialog === "skills" && <SkillsSettings native={native} projects={listProjects} assistantName={assistantName}/>}
          {dialog === "commander" && <><CommanderProfile onSaved={() => void refresh()}/><CommanderSettings projects={listProjects} assistantName={assistantName}/><TokenMaxing/></>}
          {dialog === "google" && <ConnectedAccountsSettings db={db} native={native}/>}
          {dialog === "scout" && <div className="scout-settings-section scout-settings-flow">{scoutBoundary(<ScoutApp key={scoutEpoch} {...scoutProps} settingsOnly settingsSection="sources" />, "scout.settings.sources")}</div>}
          {dialog === "scoutmodel" && <div className="scout-settings-section scout-settings-flow">{scoutBoundary(<ScoutApp key={scoutEpoch} {...scoutProps} settingsOnly settingsSection="models" />, "scout.settings.models")}</div>}
          {dialog === "background" && <BackgroundSettings native={native}/>}
          {dialog === "updates" && <UpdateSettings native={native} update={appUpdate} />}
          {dialog === "screengrab" && <div className="space-y-3">
            <p className="capture-help">There are no settings here. Choose where the capture goes, then drag over the part of the screen you want. Press Esc to cancel.</p>
            <div className="flex gap-2">
              <Button type="button" disabled={!native || grabbingUi || !task} onClick={() => { setDialog(null); void screenGrab("current"); }}>Attach to current thread</Button>
              <Button type="button" variant="outline" disabled={!native || grabbingUi} onClick={() => void screenGrab("new")}>Start new thread</Button>
            </div>
            {!native ? <p className="capture-help">Screen grab needs the Mac app.</p>
              : !task ? <p className="capture-help">Attach to current thread is off because no thread is open. Open a thread first, or start a new one.</p> : null}
          </div>}
          {dialog === "threads" && (
            <FieldGroup>
              <Field orientation="horizontal">
                <FieldContent><FieldLabel htmlFor="project-name-uppercase">Uppercase project names</FieldLabel><FieldDescription>Show project names in capitals in the sidebar, dashboard and companion apps.</FieldDescription></FieldContent>
                <Switch id="project-name-uppercase" checked={projectNameUppercase} onCheckedChange={setProjectNameUppercase} />
              </Field>
              <Field orientation="horizontal">
                <FieldContent><FieldLabel htmlFor="group-by-project">Group by project</FieldLabel><FieldDescription>Organize your thread list by project folder.</FieldDescription></FieldContent>
                <Switch id="group-by-project" checked={grouped} onCheckedChange={setGrouped} />
              </Field>
              <Field orientation="horizontal">
                <FieldContent><FieldLabel htmlFor="hide-read-threads">Hide completed threads after reading</FieldLabel><FieldDescription>Completed conversations remain available in the Finished filter. Unread replies stay in the Unread filter.</FieldDescription></FieldContent>
                <Switch id="hide-read-threads" checked={hideRead} onCheckedChange={setHideRead} />
              </Field>
              <Field orientation="horizontal">
                <FieldContent><FieldLabel htmlFor="show-routine-chief">Show routine Master Chief updates</FieldLabel><FieldDescription>Off: Master Chief shows a card only when a task is finished, needs your decision, or is blocked. On: every check-in, send-back and launch card too.</FieldDescription></FieldContent>
                <Switch id="show-routine-chief" checked={showRoutineChief} onCheckedChange={setShowRoutineChief} />
              </Field>
              <Field orientation="horizontal">
                <FieldContent><FieldLabel htmlFor="recent-finished-threads">Recent finished threads to keep visible</FieldLabel><FieldDescription>Read or finished threads stay visible under active ones. Set 0 to tuck them all under Show older threads.</FieldDescription></FieldContent>
                <Input id="recent-finished-threads" type="number" inputMode="numeric" min={0} max={RECENT_FINISHED_MAX} step={1} className="w-20"
                  value={recentFinished} onChange={(e) => setRecentFinished(e.target.value === "" ? 0 : sanitizeRecentCount(e.target.value))} />
              </Field>
            </FieldGroup>
          )}
          {dialog === "import" && <ImportSessions db={db} native={native} onImported={refresh} />}
          {dialog === "projects" && (
              <div className="settings-projects">
                {native && !db.preferences.workspaces && <p role="status" className="capture-help">Workspace editing will be available when the background update finishes. You can also use Restart now in the update banner.</p>}
                <WorkspaceSettings projects={listProjects} workspaces={workspaces} disabled={!native || working || !db.preferences.workspaces}
                  projectOrder={fullProjectOrder}
                  onReorderUnassigned={moveProjectGroup}
                  googleCommand={native ? desktopGoogleCommand : undefined} emailSources={desktopEmailSources} onOpenAccounts={() => setDialog("google")}
                  onAddProject={addProjectToWorkspace}
                  onOpenProjectSettings={id => { const p = db.projects.find(x => x.id === id); if (p) openProjectModal(p); }}
                  onSave={next => action(async () => { await invoke("save_preferences", { patch: { workspaces: next } }); await refresh(); return true; })} />
              </div>
          )}
          {dialog === "help" && (
            <>
              <Input
                autoFocus
                aria-label="Search shortcuts"
                placeholder="Find a shortcut…"
                value={helpQuery}
                onChange={(e) => setHelpQuery(e.target.value)}
              />
              <dl className="shortcut-list">
                {[...shortcuts.map((s) => [s.keys, s.name]), ...(voiceShortcut ? [[`Hold ${shortcutLabel(voiceShortcut)}`, "Dictate into the composer"]] : []), ...navigation]
                  .filter(([keys, name]) =>
                    `${keys} ${name}`
                      .toLowerCase()
                      .includes(helpQuery.toLowerCase()),
                  )
                  .map(([keys, name]) => (
                    <div key={name}>
                      <dt>{name}</dt>
                      <dd>
                        <kbd>{keys}</kbd>
                      </dd>
                    </div>
                  ))}
              </dl>
            </>
          )}
      </SettingsPanel>
      <Dialog open={projectModal && dialog === "projects"} onOpenChange={open => { if (!open) { setProjectModal(false); pendingWorkspace.current = null; } }}>
        <DialogContent className="capture-panel native-dialog project-settings-modal" aria-describedby={undefined}>
          <DialogHeader className="px-6 pt-6 pb-4">
            <DialogTitle>{editing.id ? db.projects.find(p => p.id === editing.id)?.name ?? editing.name : "Add project"}</DialogTitle>
            <DialogDescription>{editing.id ? "A local folder and the agent its threads use." : "Choose a local folder. It joins the group you added it from."}</DialogDescription>
          </DialogHeader>
          {error && <p role="alert" className="inline-error mx-6 mb-3">{error}</p>}
          {projectModal && renderProjectForm(true)}
        </DialogContent>
      </Dialog>
      {isMainWindow && <ApprovalToasts requests={approvals} hidden={threadViewOpen} detailsSessionId={approvalDetails}
        onReply={(thread, allow) => respondPending(thread, allow, {})} onDetails={setApprovalDetails} onOpenThread={openThread} projectName={t => db.projects.find(p => p.id === t.project)?.name}
        onShowAll={() => { setThreadSheet(null); goHome(); }}/>}
      <Dialog open={!!approvalSession} onOpenChange={open => { if (!open) setApprovalDetails(null); }}>
        <DialogContent className="capture-panel native-dialog" style={{ maxHeight: "80vh", overflowY: "auto" }}>
          <DialogHeader><DialogTitle>{approvalSession && <button type="button" className="approval-title-link" onClick={() => { const id = approvalSession.id; setApprovalDetails(null); openThread(id); }}>{approvalSession.title}</button>}</DialogTitle><DialogDescription className="sr-only">Review and answer this request</DialogDescription></DialogHeader>
          {approvalSession?.pending && <Permission key={`${approvalSession.id}:${JSON.stringify(approvalSession.pending.request_id ?? approvalSession.pending.id)}`}
            pending={approvalSession.pending} provider={providerOf(approvalSession)}
            context={(() => { const t = approvalThreadContext(approvalSession, describeRequest(approvalSession.pending, providerOf(approvalSession)).why); return <ApprovalContext projectName={db.projects.find(p => p.id === approvalSession.project)?.name} doingNow={t.doingNow} why={t.why} />; })()}
            onOpenThread={() => { const id = approvalSession.id; setApprovalDetails(null); openThread(id); }}
            onReply={async (allow, answers, scope) => { await respondPending(approvalSession, allow, answers, scope); setApprovalDetails(null); }} />}
        </DialogContent>
      </Dialog>
      {isMainWindow && <ToastHost toasts={notifications.toasts} duration={notifications.settings.duration} onDismiss={notifications.dismiss} onOpen={openThread}/>}
      <div className="scout-parking" ref={scoutParking} aria-hidden="true" />
      {intakeActive && <ScoutIntake slot={intakeSlot} draining={intake === "drain"} close={closeIntake} />}
      {scoutMounted && createPortal(scoutBoundary(<ScoutPane key={scoutEpoch} {...scoutProps} dismissSignal={scoutDismiss} intakeActive={intakeActive} onIntakeFinish={scoutHandlers.onIntakeFinish} onReveal={scoutHandlers.onReveal} />, "scout.app"), scoutHost)}
    </div>
  );
}
