export type { ShowAndTellSendOpts, ShowAndTellStatus } from './showAndTell';
export interface FolderListing { path: string; parent: string | null; folders: { name: string; path: string }[] }
import { isCommanderThread } from "../commanderThreads";
import { isHiddenBoardThread } from "../boards/BoardThreads";
import { isManagerProject, visibleProjects } from "../chiefProjects";
import { hiddenFromDashboard } from "../scoutBucketThreads";
import { bucketThreads, compareThreadRecency, OLDER_PAGE_SIZE, RECENT_FINISHED_DEFAULT, threadListStatus } from '../desktop/types.ts';
import type { ConversationUsage } from '../desktop/conversation-usage';
import type { Model } from '../desktop/agent-selection';
import type { BackgroundTask, Message, Pending, Attachment, Workspace } from '../desktop/types';

// Intentionally excludes account credentials, filesystem paths and settings.
export type CompanionProject = { dashboard_hidden?: boolean; dashboard_pinned?: boolean; id: string; name: string; color: string; canStart: boolean; provider?: string; resolvedAssistant?: string; assistants?: { id: string; name: string; provider: string; color?: string }[]; kind?: 'commander' | 'manager' | null; /** For a manager project: the id of the project it manages. */ manages?: string | null; objective?: string | null; email_accounts?: string[]; manager_avatar?: import('@freddai/shared/agent/types').ManagerAvatarChoice | null };
export type CompanionThread = { /** Incognito thread: only the owning device sees it; it is never listed and is purged on close. */ private?: boolean; /** Device id that owns the private thread. */ privateOwner?: string | null; agentDisabled?: boolean; /** Board this thread is about (started from Chat on a board). */ board?: string | null; /** The host's row summary (absent on older hosts). */ summary?: import("@freddai/shared/agent/types").ThreadSummary; agent?: string; scheduled?: boolean; /** The schedule that started this thread (a board refresh when it matches a board's `refresh.scheduleId`). Absent on older hosts. */ schedule_id?: string | null; origin?: { kind: string; thread?: string | null; project?: string | null } | null; pinned?: boolean; id: string; project: string; title: string; status: string; updated: number; read_at?: number | null; /** Master Chief update-card ids dismissed on any paired device (absent on older hosts). */ dismissed_callbacks?: string[]; last_user_message_at?: number | null; messages: Message[]; messagesLoaded?: boolean; historyBefore?: string | null; deliveredRequests?: string[]; tasks?: BackgroundTask[]; canReply: boolean; /** The thread could take a reply if it had a working connection: true even when its own account was removed. Absent on older hosts. */ canSwitchAgent?: boolean; queued: number; error: string | null; pending?: Pending | null; provider?: string; queuePaused?: boolean; /** Why the queue is paused (`usage_wait`, `turn_failed`, ...). Absent on older hosts. */ queuePauseReason?: string | null; /** Advice above the composer: the last message went out past a usage reserve. Absent on old hosts. */ queueNotice?: string | null; queueError?: string | null; /** The thread's stored choices. `full_access_held` (host only): the owner chose Full access but the thread's agent cannot give it now, so the thread asks and the choice returns by itself. */ options?: ComposerOptions & { full_access_held?: boolean }; /** The model the host dispatched on the latest turn (a level alias resolved to a concrete id); absent before any turn or on older hosts. */ requestModel?: string | null; usage?: ConversationUsage | null; queue?: { id: string; prompt: string; attachments: number; dispatch?: import("@freddai/shared/agent/types").QueueDispatch }[] };
export type CompanionProductUsage = { error?: string | null; id: string; name: string; provider: string; color: string; usage?: { windows: import("../desktop/usage").UsageWindow[]; checked_at: number } | null };
export type CompanionSnapshot = { whatsapp?: { state: string; number?: string; error?: string }; /** Set by `listableSnapshot`: threads each manager has waiting on the owner, by MANAGED project id. */ managerWaiting?: Record<string, number>; /** Capabilities of the paired Mac's host hello that gate UI. Absent = not offered. */ hostCapabilities?: { call_model_override?: boolean; schedule_model_sequence?: boolean; /** The Mac answers the phone's Scout operations. */ scout?: boolean; /** The Mac answers the phone's Boards operations (boards_list, boards_get, boards_refresh, boards_action). */ boards?: boolean; /** The Mac understands `options.quote` on replies and renders `Message.quotes`. */ quotes?: boolean; /** The Mac re-runs a failed turn in the same thread (`options.retry_failed`). */ retry_failed?: boolean; /** 2 = several agents per task kind; 1 or absent = one agent per kind, none for Master Chief. */ task_routing?: number; }; vault_handoffs?: import("@freddai/shared/agent/types").HandoffSummary[]; modelConfiguration?: import("../desktop/model-levels").ModelConfiguration; taskRouting?: import("@freddai/shared/agent/types").TaskRouting; /** Every agent account on the Mac: id, display name and provider only. */ accounts?: { id: string; name: string; provider: string; disabled?: boolean }[]; productUsage?: CompanionProductUsage[]; canReorderProjects?: boolean; workspaces?: Workspace[]; schedules?: import("../desktop/types").Schedule[]; projects: CompanionProject[]; threads: CompanionThread[]; threadList?: { projectOrder?: string[]; grouped?: boolean; hideRead?: boolean; ignoreUnread?: boolean; unreadForPinned?: boolean; recentFinished?: number; projectNameUppercase?: boolean; /** Thread display: show routine Master Chief updates (the Mac publishes it). */ showRoutineChiefUpdates?: boolean } };
export type ComposerOptions = { /** Start an incognito private thread (claude/ollama/openrouter/codex accounts only). */ private?: boolean; /** Board this thread is about (Chat on a board). */ board?: string | null; steer?: boolean; auto_dispatch?: boolean; agent?: string | null; model?: string | null; effort?: string | null; speed?: string | null; permission_mode?: 'ask' | 'bypass' | null; attachments?: string[]; update_agent_controls?: boolean; /** Re-run the failed turn in this thread; `prompt` is the failed message and no second copy is added. */ retry_failed?: boolean; call_model_override?: boolean; /** Master Chief calls: which thread this device had on screen when the user started speaking (`conversation/callFocus.ts`). */ focus?: import('../conversation/callFocus').CallFocusWire; quote?: import('@freddai/shared/agent/types').Quote };
/** Master Chief operations proxied to the Mac. The state omits the folder path; memory and settings stay desktop-only. */
type DesktopCommanderState = import('../desktop/commander/api').CommanderState;
export type CompanionCommanderState = Omit<DesktopCommanderState, 'project'> & { project: Omit<DesktopCommanderState['project'], 'path'> };
export type CommanderClient = {
  getCommanderSettings?: typeof import("../desktop/commander/api").commanderApi.getCommanderSettings;
  saveCommanderSettings?: typeof import("../desktop/commander/api").commanderApi.saveCommanderSettings;
  getTokenMaxing?: typeof import("../desktop/commander/api").commanderApi.getTokenMaxing;
  saveTokenMaxing?: typeof import("../desktop/commander/api").commanderApi.saveTokenMaxing;
  /** No argument: Master Chief. With a MANAGED project id: that project's manager, or null when none exists yet. */
  state: { (): Promise<CompanionCommanderState>; (project?: string | null): Promise<CompanionCommanderState | null> };
  /** Creates the project's manager when missing (idempotent). The thread id may still be null. */
  ensureManager?(project: string): Promise<CompanionCommanderState>;
  /** The manager's (or Master Chief's) action log, newest first. */
  activity?(input?: { project?: string | null; limit?: number }): Promise<import('../desktop/commander/api').ActivityEntry[]>;
  proposals(project?: string | null): Promise<import('../desktop/commander/api').Proposal[]>;
  respond(input: { id: string; approve: boolean; prompt?: string; permission_mode?: 'ask'; project?: string | null }): Promise<import('../desktop/commander/api').Proposal>;
  todos(project?: string | null): Promise<import('../desktop/commander/api').Todo[]>;
  saveTodo(todo: Partial<import('../desktop/commander/api').Todo> & { id?: string }, project?: string | null): Promise<import('../desktop/commander/api').Todo>;
  notes(project?: string | null): Promise<import('../desktop/commander/api').NoteSummary[]>;
  readNote(name: string, project?: string | null): Promise<{ name: string; body: string }>;
  writeNote(name: string, body: string, project?: string | null): Promise<import('../desktop/commander/api').NoteSummary>;
  deleteNote(name: string, project?: string | null): Promise<{ name: string; deleted: boolean }>;
};
/** The Mac's answer to `thread_reply`. Clocks: `firstTextAtMs` and `macNowMs` are the Mac's epoch ms. */
export type ThreadReplyState = { thread: string; status: string; turn: 'running' | 'finished' | 'error'; error: string | null; updated: number; user: { id: string; text: string } | null; assistant: { id: string; text: string } | null; assistants: { id: string; text: string; firstTextAtMs?: number | null }[]; cursor: string; changed: boolean; held: boolean; waitedMs: number; firstTextAtMs: number | null; macNowMs: number };
export type ComposerTarget = { thread?: string; project?: string; assistant?: string };
export type CompanionClient = {
  speechConnection?: import("../desktop/commander/SpeechSettings").SpeechConnection;
  /** The paired Mac's local voice (companion composer operation `local_speech`): status / warm / synthesize one sentence / release. Failures reject with `local_voice:<code>: <message>`. */
  localSpeech?: import("../conversation/satelliteSpeech").LocalSpeechRequest;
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
  skillCatalog?: import("../skills/SkillCatalog").CatalogClient;
  saveWorkspaces?(workspaces: Workspace[]): Promise<void>;
  /** Full text of one message (voice-call block stripped) for an expanded quote. `{ found: false }` when the thread exists but the message does not; rejects on any other failure. */
  message?(thread: string, id: string): Promise<import("../conversation/quote").OriginalMessage>;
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
  /** `gate`: phone voice call, so the Mac drops filler/silence-hallucination transcripts (returns empty text). */
  transcribeAudio?(audio: Blob, options?: { gate?: boolean }): Promise<{ text: string; /** Probability 0..1 that the speaker finished their turn (host end-of-turn model); null = the model failed; absent = older host. */ turnComplete?: number | null; /** One-time "voice dictionary couldn't load" notice from the host (dictation only). */ dictionaryNotice?: string | null }>;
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
  transcribe?(file: { path: string }, onProgress?: (percent: number) => void, options?: { gate?: boolean }): Promise<{ text: string; durationMs: number; model: string; /** Probability 0..1 that the speaker finished their turn (host end-of-turn model); null = the model failed; absent = older host. */ turnComplete?: number | null; /** One-time voice-dictionary load failure notice from the host (dictation only). */ dictionaryNotice?: string | null }>;
  resume?(input: { thread: string; requestId: string }): Promise<void>;
  queue?(input: { thread: string; action: 'pause' | 'resume' | 'delete' | 'clear' | 'steer' | 'interrupt' | 'edit'; message?: string; prompt?: string }): Promise<void>;
  action?(input: { thread: string; action: 'stop' | 'archive' | 'delete' | 'purge' | 'pin' | 'unpin' | 'clear_status' | 'rename'; title?: string }): Promise<void>;
  markRead?(input: { thread: string; at: number }): Promise<void>;
  mergeRead?(cursors: Record<string, number>): Promise<void>;
  /** Stores dismissed Master Chief update-card ids on the host so every paired device hides them. Rejects when the host did not save them. */
  dismissCallbacks?(input: { thread: string; ids: string[] }): Promise<void>;
  /** Sends Wake-on-LAN packets for the Mac on the local network; resolves with the datagram count. Rejects with a user-readable reason. */
  wake?(): Promise<number>;
  /** Whether the Mac has reported its wake details to this phone yet. */
  hasWakeInfo?(): Promise<boolean>;
  /** Live call replies (composer op `thread_reply`): the thread's assistant text since its last user message, the turn status and a cursor. With `waitMs` the Mac holds the request until the cursor moves (LAN; over the relay it answers at once and `held` is false). Rejects with the Mac's reason. */
  threadReply?(input: { thread: string; cursor?: string; waitMs?: number }): Promise<ThreadReplyState>;
  /** Tells the Mac a voice call is starting (composer op `call_prewarm`): it loads the speech models in the background and holds them for the call. Fire-and-forget; an optimisation only (the first transcription prewarms as a backstop). */
  callPrewarm?(): Promise<{ debug: boolean; debugSession: string | null }>;
  /** Tells the Mac a live Master Chief call is (active) or is no longer on `thread` (composer op `call_presence`): the Mac holds a 45 s lease, so while active the phone re-sends every 15 s. An older Mac rejects it; callers warn once and carry on. */
  callPresence?(thread: string, active: boolean): Promise<unknown>;
  /** Call debug recording (composer op `call_debug_events`): sends a batch of call events to the Mac's call-debug session. `final` marks the last batch. */
  /** Call debug recording on/off for the current call and the Mac preference (composer op `call_debug_set`). Resolves to what the Mac now records; rejects with the Mac's field-naming error. */
  recordingReview?: import("../RecordingReview").ReviewRequest;
  callDebugSet?(enabled: boolean, thread?: string): Promise<{ debug: boolean; debugSession: string | null }>;
  callDebugEvents?(session: string, events: import('../conversation/callDebug').DebugEvent[], final: boolean): Promise<{ accepted: number; active: boolean }>;
  /** Without `sync`: a complete snapshot (the open `thread` carries its transcript). With `sync` (see companion-sync.ts): the Mac may answer `unchanged`, a delta or full under `sync.kind` (so the result is a `CompanionSyncReply`, partial; use `snapshotFetcher`); an older Mac ignores it and answers in full without `sync`. */
  snapshot(signal: AbortSignal, thread?: string, sync?: import('./companion-sync').SnapshotSyncRequest): Promise<CompanionSnapshot>;
  start(input: { assistant?: string; project: string; prompt: string; requestId: string; options?: ComposerOptions }): Promise<string>;
  /** Resolves a waiting CAPTCHA / 2FA / login handoff on the Mac (composer op `vault_handoff_resolve`). */
  handoffResolve?(input: { id: string; outcome: 'done' | 'cancelled'; note?: string }): Promise<void>;
  respond(input: { thread: string; requestId: string; allow: boolean; answers: Record<string, unknown>; scope?: "session" }): Promise<void>;
  /** Stores Ask/Full access on the thread now, and applies it to a running turn at once (host `set_permission_mode`); rejects with the host error. */
  setPermissionMode(input: { thread: string; mode: 'ask' | 'bypass' }): Promise<void>;
  reply(input: { thread: string; prompt: string; requestId: string; options?: ComposerOptions }): Promise<void>;
};
/** Automation threads stay out of navigation, counts and search: Scout threads unless they need you, and quiet Scout-bucket poll threads (see `hiddenFromDashboard`). The snapshot's `schedules` identify the poll threads. */
export function withoutHiddenAutomationThreads(snapshot: CompanionSnapshot): CompanionSnapshot {
  // Private threads never appear in any list; the raw snapshot keeps them so the open thread can be found.
  const hidden = (t: CompanionThread) => t.private === true || hiddenFromDashboard(t, snapshot.schedules);
  return snapshot.threads.some(hidden) ? { ...snapshot, threads: snapshot.threads.filter(t => !hidden(t)) } : snapshot;
}
/**
 * What every list, picker, count and search shows: legacy Scout threads and manager projects (with the manager's own conversation threads) are removed.
 * A manager waiting on the owner is added to the MANAGED project's `managerWaiting` count, so its attention badge still lights up.
 * The raw snapshot stays the source of truth for opening a manager chat.
 */
export type BoardThreadHiding = { schedules: ReadonlySet<string>; needsYou: ReadonlySet<string> };
export function listableSnapshot(full: CompanionSnapshot, boardThreads?: BoardThreadHiding): CompanionSnapshot {
  const unpaged = withoutHiddenAutomationThreads(full);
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
export type ThreadFilter = 'all' | 'attention' | 'unread' | 'running' | 'done';
export type ThreadSort = 'recent' | 'oldest' | 'title';
/** Read cursors used for status display. Unread replies always show their dot (the old "ignore unread" Mac preference is retired and ignored here). */
export function companionStatusRead(_snapshot: CompanionSnapshot, read: Record<string, number>) {
  return read;
}
export function selectThreads(snapshot: CompanionSnapshot, project: string, query: string, filter: ThreadFilter, sort: ThreadSort, read: Record<string, number> = {}) {
  read = companionStatusRead(snapshot, read);
  const search = query.trim().toLocaleLowerCase();
  const names = new Map(snapshot.projects.map(p => [p.id, p.name]));
  return snapshot.threads.filter(t => !hiddenFromDashboard(t, snapshot.schedules) && !isCommanderThread(t, snapshot.projects.find(p => p.kind === "commander")?.id) && (!project || t.project === project)
    && `${t.title} ${names.get(t.project) || ''}`.toLocaleLowerCase().includes(search)
    && (filter === 'all' || filter === 'attention' && ['waiting', 'error', 'failed', 'interrupted'].includes(threadListStatus(t, read))
      || filter === 'unread' && threadListStatus(t, read) === 'unread'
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
