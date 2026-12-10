export type { ShowAndTellSendOpts, ShowAndTellStatus } from './showAndTell';
export interface FolderListing { path: string; parent: string | null; folders: { name: string; path: string }[] }
import { isCommanderThread } from "../commanderThreads";
import { isHiddenBoardThread } from "../boards/BoardThreads";
import { isManagerProject, visibleProjects } from "../chiefProjects";
import { isLegacyScoutThread } from "../legacyScoutThreads";
import { statusReadCursors } from "../desktop/status-read-cursors";
import { bucketThreads, compareThreadRecency, OLDER_PAGE_SIZE, RECENT_FINISHED_DEFAULT, threadListStatus } from '../desktop/types.ts';
import type { ConversationUsage } from '../desktop/conversation-usage';
import type { Model } from '../desktop/agent-selection';
import type { BackgroundTask, Message, Pending, Attachment, Workspace } from '../desktop/types';

// Intentionally excludes account credentials, filesystem paths and settings.
export type CompanionProject = { dashboard_hidden?: boolean; dashboard_pinned?: boolean; id: string; name: string; color: string; canStart: boolean; provider?: string; resolvedAssistant?: string; assistants?: { id: string; name: string; provider: string; color?: string }[]; kind?: 'commander' | 'manager' | null; /** For a manager project: the id of the project it manages. */ manages?: string | null; objective?: string | null; email_accounts?: string[]; manager_avatar?: import('@freddai/shared/agent/types').ManagerAvatarChoice | null };
export type CompanionThread = { /** The host's row summary (absent on older hosts). */ summary?: import("@freddai/shared/agent/types").ThreadSummary; agent?: string; scheduled?: boolean; /** The schedule that started this thread (a board refresh when it matches a board's `refresh.scheduleId`). Absent on older hosts. */ schedule_id?: string | null; origin?: { kind: string; thread?: string | null; project?: string | null } | null; pinned?: boolean; id: string; project: string; title: string; status: string; updated: number; read_at?: number | null; last_user_message_at?: number | null; messages: Message[]; messagesLoaded?: boolean; historyBefore?: string | null; deliveredRequests?: string[]; tasks?: BackgroundTask[]; canReply: boolean; queued: number; error: string | null; pending?: Pending | null; provider?: string; queuePaused?: boolean; queueError?: string | null; options?: ComposerOptions; usage?: ConversationUsage | null; queue?: { id: string; prompt: string; attachments: number }[] };
export type CompanionProductUsage = { error?: string | null; id: string; name: string; provider: string; color: string; usage?: { windows: import("../desktop/usage").UsageWindow[]; checked_at: number } | null };
export type CompanionSnapshot = { /** Set by `listableSnapshot`: threads each manager has waiting on the owner, by MANAGED project id. */ managerWaiting?: Record<string, number>; /** Capabilities of the paired Mac's host hello that gate UI. Absent = not offered. */ hostCapabilities?: { schedule_model_sequence?: boolean; /** The Mac answers the phone's Scout operations. */ scout?: boolean; /** The Mac answers the phone's Boards operations (boards_list, boards_get, boards_refresh, boards_action). */ boards?: boolean; /** The Mac understands `options.quote` on replies and renders `Message.quotes`. */ quotes?: boolean; /** 2 = several agents per task kind; 1 or absent = one agent per kind, none for Master Chief. */ task_routing?: number }; vault_handoffs?: import("@freddai/shared/agent/types").HandoffSummary[]; modelConfiguration?: import("../desktop/model-levels").ModelConfiguration; taskRouting?: import("@freddai/shared/agent/types").TaskRouting; /** Every agent account on the Mac: id, display name and provider only. */ accounts?: { id: string; name: string; provider: string }[]; productUsage?: CompanionProductUsage[]; canReorderProjects?: boolean; workspaces?: Workspace[]; schedules?: import("../desktop/types").Schedule[]; projects: CompanionProject[]; threads: CompanionThread[]; threadList?: { projectOrder?: string[]; grouped?: boolean; hideRead?: boolean; ignoreUnread?: boolean; unreadForPinned?: boolean; recentFinished?: number; projectNameUppercase?: boolean } };
export type ComposerOptions = { steer?: boolean; agent?: string | null; model?: string | null; effort?: string | null; speed?: string | null; permission_mode?: 'ask' | 'bypass' | null; attachments?: string[]; update_agent_controls?: boolean; quote?: import('@freddai/shared/agent/types').Quote };
/** Master Chief operations proxied to the Mac. The state omits the folder path; memory and settings stay desktop-only. */
type DesktopCommanderState = import('../desktop/commander/api').CommanderState;
export type CompanionCommanderState = Omit<DesktopCommanderState, 'project'> & { project: Omit<DesktopCommanderState['project'], 'path'> };
export type CommanderClient = {
  reviewAction?: import("../conversation/ProactiveReviewCards").ActOnReview;
  getCommanderSettings?: typeof import("../desktop/commander/api").commanderApi.getCommanderSettings;
  saveCommanderSettings?: typeof import("../desktop/commander/api").commanderApi.saveCommanderSettings;
  /** No argument: Master Chief. With a MANAGED project id: that project's manager, or null when none exists yet. */
  state: { (): Promise<CompanionCommanderState>; (project?: string | null): Promise<CompanionCommanderState | null> };
  /** Creates the project's manager when missing (idempotent). The thread id may still be null. */
  ensureManager?(project: string): Promise<CompanionCommanderState>;
  /** The manager's (or Master Chief's) action log, newest first. */
  activity?(input?: { project?: string | null; limit?: number }): Promise<import('../desktop/commander/api').ActivityEntry[]>;
  proposals(project?: string | null): Promise<import('../desktop/commander/api').Proposal[]>;
  respond(input: { id: string; approve: boolean; prompt?: string; project?: string | null }): Promise<import('../desktop/commander/api').Proposal>;
  todos(project?: string | null): Promise<import('../desktop/commander/api').Todo[]>;
  saveTodo(todo: Partial<import('../desktop/commander/api').Todo> & { id?: string }, project?: string | null): Promise<import('../desktop/commander/api').Todo>;
  notes(project?: string | null): Promise<import('../desktop/commander/api').NoteSummary[]>;
  readNote(name: string, project?: string | null): Promise<{ name: string; body: string }>;
  writeNote(name: string, body: string, project?: string | null): Promise<import('../desktop/commander/api').NoteSummary>;
  deleteNote(name: string, project?: string | null): Promise<{ name: string; deleted: boolean }>;
};
export type ComposerTarget = { thread?: string; project?: string; assistant?: string };
export type CompanionClient = {
  speechConnection?: import("../desktop/commander/SpeechSettings").SpeechConnection;
  /** The paired Mac's local voice (companion composer operation `local_speech`): status / warm / synthesize one sentence / release. Failures reject with `local_voice:<code>: <message>`. */
  localSpeech?(operation: import("../conversation/satelliteSpeech").LocalSpeechOperation, input?: { text?: string }): Promise<unknown>;
  commander?: CommanderClient;
  /** Ships a named diagnostic event (never message text) to the paired Mac's native.log as `companion.client`. Best effort: a failure is reported to the console, never thrown. */
  log?(event: string, detail?: Record<string, unknown>): void;
  projectEditor?: import("../desktop/project-editor").ProjectEditorClient;
  setProjectHidden?(project: string, hidden: boolean): Promise<void>;
  setProjectPinned?(project: string, pinned: boolean): Promise<void>;
  updateProjectOrganization?(project: string, name: string, color: string): Promise<void>;
  /** Assigns Gmail accounts to a non-chief project; resolves with the updated project. */
  updateProjectEmailAccounts?(project: string, emailAccounts: string[]): Promise<CompanionProject>;
  projectFolders?(operation: "browse_folders" | "create_folder", input: { path?: string; name?: string }): Promise<FolderListing>;
  addProject?(path: string): Promise<{ id: string }>;
  moveProject?(project: string, target: string, after: boolean): Promise<string[]>;
  saveModelConfiguration?(configuration: import("../desktop/model-levels").ModelConfiguration): Promise<void>;
  saveTaskRouting?(routing: import("@freddai/shared/agent/types").TaskRouting): Promise<void>;
  saveWorkspaces?(workspaces: Workspace[]): Promise<void>;
  history?(thread: string, before: string): Promise<{ messages: Message[]; before: string | null }>;
  toolText?(thread: string, message: string, offset: number, hash?: string): Promise<import("../conversation/ToolText").ToolTextReply>;
  generatedFile?(thread: string, href: string, offset: number, length?: number): Promise<import("../conversation/GeneratedFile").FileChunk>;
  scheduleCommand?: import("../desktop/ScheduleManager").ScheduleCommand;
  /** Boards on the paired Mac (agent-authored HTML documents). Absent on builds without Boards; also gated by `hostCapabilities.boards`. */
  boards?: import("../boards/boards-api").BoardsClient;
  /** Scout on the paired Mac (see scout/scout-client.ts). `input` is the host payload. Rejects with the Mac's own error text, e.g. "Update Freddai on your Mac to use Scout". Absent on builds without Scout. */
  scout?<T>(operation: import("./scout/types").ScoutOperation, input?: unknown): Promise<T>;
  /** Google accounts and triggers on the paired Mac. Connecting accounts and the client secret stay Mac-only. */
  googleCommand?: import("../google").GoogleCommand;
  stats?: import("../desktop/VanityStats").StatsClient;
  summaries?: import("../desktop/DaySummaries").DaySummariesClient;
  transcribeAudio?(audio: Blob): Promise<{ text: string }>;
  models?(target: ComposerTarget): Promise<Model[]>;
  attach?(file: File): Promise<Attachment>;
  /** Uploads a file the native composer copied to the app's tmp dir; Rust reads it by path and runs the chunked upload. */
  /** Streams a screen recording to the Mac, which analyses it like a desktop show and tell and opens a fix thread. */
  showAndTellSend?(video: import('./showAndTell').ShowAndTellVideo, device: string, opts: import('./showAndTell').ShowAndTellSendOpts, onProgress?: (sent: number, total: number, uploadId?: string) => void, resume?: { uploadId: string; offset: number }): Promise<{ id: string; uploadId?: string }>;
  showAndTellStatus?(id: string): Promise<import('./showAndTell').ShowAndTellStatus>;
  /** How many bytes of an upload the Mac already holds. `known: false` when it has forgotten the id. */
  showAndTellUploadStatus?(id: string): Promise<{ known: boolean; received: number; finished?: boolean }>;
  /** Deletes a show-and-tell video from this device (after delivery or discard). */
  showAndTellDelete?(path: string): Promise<void>;
  /** The 24 h sweep of old show-and-tell videos, skipping the paths in `keep`. */
  showAndTellCleanup?(keep: string[]): Promise<number>;
  attachPath?(file: { path: string; name: string; mime: string }, onProgress?: (percent: number) => void): Promise<Attachment>;
  /** Whether the Mac has voice dictation enabled and its model ready. */
  voice?(): Promise<{ enabled: boolean; ready: boolean }>;
  /** Uploads a dictation recording the native composer saved to the tmp dir; the Mac transcribes it and the file is deleted. */
  transcribe?(file: { path: string }, onProgress?: (percent: number) => void): Promise<{ text: string; durationMs: number; model: string }>;
  resume?(input: { thread: string; requestId: string }): Promise<void>;
  queue?(input: { thread: string; action: 'pause' | 'resume' | 'delete' | 'clear' | 'steer' | 'edit'; message?: string; prompt?: string }): Promise<void>;
  action?(input: { thread: string; action: 'stop' | 'archive' | 'delete' | 'pin' | 'unpin' | 'clear_status' }): Promise<void>;
  markRead?(input: { thread: string; at: number }): Promise<void>;
  mergeRead?(cursors: Record<string, number>): Promise<void>;
  /** Sends Wake-on-LAN packets for the Mac on the local network; resolves with the datagram count. Rejects with a user-readable reason. */
  wake?(): Promise<number>;
  /** Whether the Mac has reported its wake details to this phone yet. */
  hasWakeInfo?(): Promise<boolean>;
  snapshot(signal: AbortSignal, thread?: string): Promise<CompanionSnapshot>;
  start(input: { assistant?: string; project: string; prompt: string; requestId: string; options?: ComposerOptions }): Promise<string>;
  /** Resolves a waiting CAPTCHA / 2FA / login handoff on the Mac (composer op `vault_handoff_resolve`). */
  handoffResolve?(input: { id: string; outcome: 'done' | 'cancelled'; note?: string }): Promise<void>;
  respond(input: { thread: string; requestId: string; allow: boolean; answers: Record<string, unknown>; scope?: "session" }): Promise<void>;
  /** Applies Ask/Full access to a running thread immediately (host `set_permission_mode`); rejects with the host error. */
  setPermissionMode(input: { thread: string; mode: 'ask' | 'bypass' }): Promise<void>;
  reply(input: { thread: string; prompt: string; requestId: string; options?: ComposerOptions }): Promise<void>;
};
/** Threads from the former in-app Scout feature stay hidden; navigation, counts and search never list them. */
export function withoutLegacyScoutThreads(snapshot: CompanionSnapshot): CompanionSnapshot {
  return snapshot.threads.some(isLegacyScoutThread) ? { ...snapshot, threads: snapshot.threads.filter(t => !isLegacyScoutThread(t)) } : snapshot;
}
/**
 * What every list, picker, count and search shows: legacy Scout threads and manager projects (with the manager's own conversation threads) are removed.
 * A manager waiting on the owner is added to the MANAGED project's `managerWaiting` count, so its attention badge still lights up.
 * The raw snapshot stays the source of truth for opening a manager chat.
 */
export type BoardThreadHiding = { schedules: ReadonlySet<string>; needsYou: ReadonlySet<string> };
export function listableSnapshot(full: CompanionSnapshot, boardThreads?: BoardThreadHiding): CompanionSnapshot {
  const unpaged = withoutLegacyScoutThreads(full);
  // Threads a board's scheduled refresh started live under that board's Threads button. Needs-you and failed runs stay listed.
  const snapshot = boardThreads?.schedules.size ? { ...unpaged, threads: unpaged.threads.filter(t => !isHiddenBoardThread(t, boardThreads.schedules, boardThreads.needsYou)) } : unpaged;
  const managers = new Map(snapshot.projects.filter(isManagerProject).map(p => [p.id, p.manages ?? ''] as const));
  if (!managers.size) return snapshot;
  const managerWaiting: Record<string, number> = {};
  for (const t of snapshot.threads) {
    const managed = managers.get(t.project);
    if (managed && (t.pending != null || t.status === 'waiting')) managerWaiting[managed] = (managerWaiting[managed] ?? 0) + 1;
  }
  return { ...snapshot, projects: visibleProjects(snapshot.projects), threads: snapshot.threads.filter(t => !managers.has(t.project)), managerWaiting };
}
/** Scope navigation only; the original snapshot still owns open conversations. Legacy Scout threads are never part of the scope. */
export function scopeCompanion(full: CompanionSnapshot, workspace: string): CompanionSnapshot {
  const snapshot = listableSnapshot(full);
  const selected = snapshot.workspaces?.find(w => w.id === workspace);
  if (!selected) return snapshot;
  const projects = snapshot.projects.filter(p => selected.projects.includes(p.id));
  const ids = new Set(projects.map(p => p.id));
  return { ...snapshot, projects, threads: snapshot.threads.filter(t => ids.has(t.project)) };
}
export type ThreadFilter = 'all' | 'attention' | 'running' | 'done';
export type ThreadSort = 'recent' | 'oldest' | 'title';
/** Apply the Mac's presentation preference without changing shared read history. */
export function companionStatusRead(snapshot: CompanionSnapshot, read: Record<string, number>) {
  return statusReadCursors(snapshot.threads, read, snapshot.threadList?.ignoreUnread === true, snapshot.threadList?.unreadForPinned === true);
}
export function selectThreads(snapshot: CompanionSnapshot, project: string, query: string, filter: ThreadFilter, sort: ThreadSort, read: Record<string, number> = {}) {
  read = companionStatusRead(snapshot, read);
  const search = query.trim().toLocaleLowerCase();
  const names = new Map(snapshot.projects.map(p => [p.id, p.name]));
  return snapshot.threads.filter(t => !isLegacyScoutThread(t) && !isCommanderThread(t, snapshot.projects.find(p => p.kind === "commander")?.id) && (!project || t.project === project)
    && `${t.title} ${names.get(t.project) || ''}`.toLocaleLowerCase().includes(search)
    && (filter === 'all' || filter === 'attention' && ['waiting', 'error', 'failed', 'interrupted', 'unread'].includes(threadListStatus(t, read))
      || filter === 'running' && ['starting', 'running'].includes(t.status)
      || filter === 'done' && threadListStatus(t, read) === 'done'))
    .sort((a, b) => (sort === 'title' ? a.title.localeCompare(b.title) : sort === 'oldest' ? -compareThreadRecency(a, b) : compareThreadRecency(a, b)) || a.id.localeCompare(b.id));
}
export function groupCompanionThreads(snapshot: CompanionSnapshot, threads: CompanionThread[], options: {
  read: Record<string, number>; selected: string; filter: ThreadFilter; pages: Record<string, number>;
  includeEmpty?: boolean; project?: string;
}) {
  const settings = snapshot.threadList;
  const grouped = settings?.grouped ?? true;
  const buckets = bucketThreads(threads, {
    read: companionStatusRead(snapshot, options.read), selected: options.selected, filter: options.filter,
    hideRead: settings?.hideRead ?? true, recentCount: settings?.recentFinished ?? RECENT_FINISHED_DEFAULT,
    scope: grouped ? 'grouped' : 'flat', queued: t => t.queued,
  });
  const defaults = [...new Set([
    ...threads.map(t => t.project),
    ...(options.includeEmpty ? snapshot.projects.filter(p => (!options.project || p.id === options.project) ).map(p => p.id) : []),
  ])];
  const order = grouped ? [...new Set([...(settings?.projectOrder ?? []), ...defaults])].filter(id => defaults.includes(id)) : [''];
  return order.map(id => {
    const belongs = (t: CompanionThread) => !grouped || t.project === id;
    const recent = buckets.recent.filter(belongs), older = buckets.older.filter(belongs);
    const pageCount = options.pages[id] || 0;
    const shownOlder = older.slice(0, pageCount * OLDER_PAGE_SIZE);
    return { id, project: grouped ? snapshot.projects.find(p => p.id === id) : { id: '', name: 'All threads', color: '', canStart: false }, active: [...buckets.active.filter(belongs), ...recent],
      older: shownOlder, remaining: older.length - shownOlder.length, pageCount };
  });
}

export const disconnectedClient: CompanionClient = {
  async snapshot() { throw new Error('Your Mac is not connected. Remote connectivity is not available in this first build.'); },
  async start() { throw new Error('Connect to your Mac before starting a thread.'); },
  async respond() { throw new Error('Connect to your Mac before answering a request.'); },
  async setPermissionMode() { throw new Error('Connect to your Mac before changing access.'); },
  async reply() { throw new Error('Connect to your Mac before sending a reply.'); },
  async showAndTellSend() { throw new Error('Your Mac is not connected.'); },
  async showAndTellStatus() { throw new Error('Your Mac is not connected.'); },
};
