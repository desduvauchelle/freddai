import { parseStats } from "../desktop/vanity-stats";
import { navDiagnostics } from './nav-diagnostics';
import { createBoardsClient } from '../boards/boards-api';
import { Channel } from '@tauri-apps/api/core';
import { tracedInvoke as invoke, withIpcTimeout } from './js-trace';
import { listen } from '@tauri-apps/api/event';
import type { ShowAndTellSendOpts, ShowAndTellStatus, ShowAndTellVideo } from './showAndTell';
import type { Attachment } from '../desktop/types';
import type { Model } from '../desktop/agent-selection';
import type { CommanderClient, CompanionClient, CompanionSnapshot } from './companion';
import { startCloudPush } from './cloud-push';
import { hasNativePush, onPushToken, onPushTokenError, probeNativeShell, registerForPush, type PushEnvironment } from './native-shell';
/** Presents a Mac localhost URL as a native preview; rejects with the native error string (e.g. preview_not_granted). */
/** Streams a screen recording to the Mac. Rust emits `show-and-tell://upload` {sent,total} after every chunk. */
export async function showAndTellSend(video: ShowAndTellVideo, device: string, opts: ShowAndTellSendOpts, onProgress?: (sent: number, total: number, uploadId?: string) => void, resume?: { uploadId: string; offset: number }): Promise<{ id: string; uploadId?: string }> {
  const unlisten = onProgress ? await listen<{ sent: number; total: number; uploadId?: string }>('show-and-tell://upload', e => onProgress(e.payload.sent, e.payload.total, e.payload.uploadId)) : undefined;
  try {
    return await invoke<{ id: string; uploadId?: string }>('companion_show_and_tell_send', { path: video.path, name: video.name, device, opts, uploadId: resume?.uploadId, offset: resume?.offset });
  } finally { unlisten?.(); }
}
export const showAndTellUploadStatus = (id: string) => invoke<{ known: boolean; received: number; finished?: boolean }>('companion_show_and_tell_upload_status', { id });
export const showAndTellDelete = (path: string) => invoke<void>('companion_show_and_tell_delete', { path });
export const showAndTellCleanup = (keep: string[]) => invoke<number>('companion_show_and_tell_cleanup', { keep });
export const showAndTellStatus = (id: string) => invoke<ShowAndTellStatus>('companion_show_and_tell_status', { id });
export const previewOpen = (threadId: string, url: string, start?: boolean) => invoke<void>('preview_open', { threadId, url, start: !!start });
/** Asks the paired Mac to open a granted localhost URL in the Mac's default browser (the phone cannot reach it). Rejects with `preview_not_granted`, `external_open_invalid_url` or `external_open_failed: ...`. */
export const previewOpenExternal = (threadId: string, url: string) => invoke<void>('preview_open_external', { threadId, url });
// Plugin commands that wait on the user (pick_option, show-and-tell, present_image) and Channel-progress uploads are deliberately not timed.
const timed = <T,>(op: string, ms: number, cmd: string, args?: Record<string, unknown>) => withIpcTimeout<T>(op, ms, invoke<T>(cmd, args));
const COMPOSER_TIMEOUT_MS: Record<string, number> = { skill_catalog: 120_000, transcribe: 170_000, upload: 60_000, scout_sync_now: 90_000, local_speech: 90_000, call_debug_events: 15_000 };
const composer = <T,>(operation: string, input: unknown) => { if (operation !== 'client_log') navDiagnostics.request(operation); return timed<T>(operation, COMPOSER_TIMEOUT_MS[operation] ?? 30_000, 'companion_composer', { operation, input }); };
async function beginUpload(name: string) {
  const session = await composer<string | {id: string; chunkBytes: number}>('upload', { action: 'begin', name, negotiate: true });
  return typeof session === 'string' ? { id: session, chunkBytes: 24 * 1024 } : session;
}
// The Mac reports its hardware MAC/broadcast address so the phone can wake it later. Refreshed at most hourly.
let wakeRefreshedAt = 0;
function refreshWakeInfo() {
  if (Date.now() - wakeRefreshedAt < 3_600_000) return;
  wakeRefreshedAt = Date.now();
  timed('wake_refresh', 30_000, 'companion_wake_refresh').catch(e => { wakeRefreshedAt = 0; console.warn('Wake details unavailable:', e); });
}
// Companion push (docs/companion-push.md): after the first successful snapshot per launch, register with APNs and
// hand the device token to the Mac. The last token sent is remembered so it is re-sent only when it changes or daily.
const PUSH_SENT_KEY = 'freddai.push.sent';
const PUSH_RESEND_MS = 24 * 3_600_000;
const pushProblemHandlers = new Set<(message: string) => void>();
/** Subscribes the app's error surface to push registration failures (they are also logged with `[push]`). */
export function onPushProblem(handler: (message: string) => void): () => void {
  pushProblemHandlers.add(handler);
  return () => { pushProblemHandlers.delete(handler); };
}
function reportPushProblem(message: string, cause?: unknown) {
  console.error('[push]', message, cause ?? '');
  pushProblemHandlers.forEach(handler => handler(message));
}
const errorText = (e: unknown) => e instanceof Error ? e.message : typeof e === 'string' ? e : JSON.stringify(e);
function lastPushSent(): { token: string; environment: string; at: number } | null {
  try {
    const value = JSON.parse(localStorage.getItem(PUSH_SENT_KEY) || 'null') as { token?: unknown; environment?: unknown; at?: unknown } | null;
    return value && typeof value.token === 'string' && typeof value.environment === 'string' && typeof value.at === 'number' ? { token: value.token, environment: value.environment, at: value.at } : null;
  } catch { return null; }
}
let pushSending = '';
/** Sends the APNs token to the Mac (`push_token`) unless this exact token was sent in the last 24 h. */
export async function sendPushToken(token: string, environment: PushEnvironment): Promise<void> {
  const last = lastPushSent(), key = `${environment}:${token}`;
  if (last && last.token === token && last.environment === environment && Date.now() - last.at < PUSH_RESEND_MS) return;
  if (pushSending === key) return;
  pushSending = key;
  try {
    const result = await composer<{ registered?: boolean }>('push_token', { platform: 'ios', token, environment });
    if (result?.registered !== true) throw new Error(`the Mac answered ${JSON.stringify(result)}`);
    console.info('[push]', 'token registered with the Mac', { environment });
    try { localStorage.setItem(PUSH_SENT_KEY, JSON.stringify({ token, environment, at: Date.now() })); }
    catch (e) { console.warn('[push]', 'could not remember the sent token; it will be re-sent next launch', e); }
  } catch (e) {
    reportPushProblem(`Phone notifications: couldn't register this phone with your Mac: ${errorText(e)}`, e);
  } finally { pushSending = ''; }
}
let pushStarted = false;
async function startPush() {
  if (pushStarted) return;
  pushStarted = true;
  try {
    if (!(await probeNativeShell()) || !hasNativePush()) return;
    await onPushToken((token, environment) => { void sendPushToken(token, environment); });
    await onPushTokenError(message => reportPushProblem(`Phone notifications: ${message}`));
    const { granted } = await registerForPush();
    if (!granted) reportPushProblem('Phone notifications are off. Turn on Allow Notifications in iOS Settings → Notifications → Freddai.');
    void startCloudPush({ send: input => composer('cloud_push', input), report: reportPushProblem, permissionAlreadyReported: !granted });
  } catch (e) {
    reportPushProblem(`Phone notifications: ${errorText(e)}`, e);
  }
}
/** `project` (the MANAGED project's id) is sent only when set, so the Master Chief calls keep their original shape. */
const scoped = <T extends Record<string, unknown>>(input: T, project?: string | null) => project ? { ...input, project } : input;
export const nativeCommanderClient: CommanderClient = {
  getCommanderSettings: () => composer('commander_settings_get', {}),
  saveCommanderSettings: settings => composer('commander_settings_save', { settings }),
  getTokenMaxing: () => composer('commander_token_maxing_get', {}),
  saveTokenMaxing: settings => composer('commander_token_maxing_save', { settings }),
  // A project without a manager yields null. An older Mac turned that null into `{"project":null}` (no status); treat any state without a status as "no manager" but say so loudly.
  state: (async (project?: string | null) => {
    const state = await composer<{ status?: unknown } | null>('commander_state', scoped({}, project));
    if (state && typeof state === 'object' && !state.status) {
      console.error('[commander] commander_state returned an object without status; treating as no manager', JSON.stringify(state).slice(0, 200));
      navDiagnostics.nav('commander_state.malformed', { project: project ?? null, state: JSON.stringify(state).slice(0, 200) });
      return null;
    }
    return state;
  }) as CommanderClient['state'],
  ensureManager: project => composer('manager_ensure', { project }),
  activity: (input = {}) => composer('commander_activity', scoped(input.limit === undefined ? {} : { limit: input.limit }, input.project)),
  proposals: project => composer('commander_proposals', scoped({}, project)),
  respond: ({ project, ...input }) => composer('commander_proposal_respond', scoped({ id: input.id, approve: input.approve, ...(input.prompt === undefined ? {} : { prompt: input.prompt }), ...(input.permission_mode ? { permission_mode: input.permission_mode } : {}) }, project)),
  todos: project => composer('commander_todos', scoped({}, project)),
  saveTodo: (todo, project) => composer('commander_todo_save', scoped({ todo }, project)),
  notes: project => composer('commander_notes', scoped({}, project)),
  readNote: (name, project) => composer('commander_note_read', scoped({ name }, project)),
  writeNote: (name, body, project) => composer('commander_note_write', scoped({ name, body }, project)),
  deleteNote: (name, project) => composer('commander_note_delete', scoped({ name }, project)),
};
export const nativeCompanionClient: CompanionClient = {
  commander: nativeCommanderClient,
  log: (event, detail) => { composer('client_log', { event, detail }).catch(e => console.error('[client-log] could not reach the Mac', event, e)); },
  projectEditor: { available: () => composer<boolean>("vscode_available", {}), open: project => composer("open_project_vscode", { project }) },
  speechConnection: (operation, input) => composer("voice_connection", { operation, input }),
  localSpeech: (operation, input) => composer("local_speech", { operation, ...input }),
  projectFolders: (operation, input) => composer(operation, input),
  addProject: path => composer("add_project", { path }),
  setProjectHidden: (project, hidden) => composer("set_project_hidden", { project, hidden }),
  setProjectPinned: (project, pinned) => composer("set_project_pinned", { project, pinned }),
  updateProjectOrganization: (project, name, color) => composer("update_project_organization", { project, name, color }),
  updateProjectEmailAccounts: (id, email_accounts) => composer("update_project_email_accounts", { id, email_accounts }),
  moveProject: (project, target, after) => composer("move_project", { project, target, after }),
  saveModelConfiguration: configuration => composer("save_model_configuration", { configuration }),
  saveTaskRouting: task_routing => composer("save_model_configuration", { task_routing }),
  skillCatalog: input => composer("skill_catalog", input),
  saveWorkspaces: workspaces => composer("save_workspaces", { workspaces }),
  history: (thread, before) => composer("thread_history", { thread, before }),
  message: (thread, id) => composer("thread_message", { thread, id }),
  threadReply: ({ thread, cursor, waitMs }) => composer("thread_reply", { thread, cursor, wait_ms: waitMs }),
  callPrewarm: async () => {
    const r = await composer<{ debug?: boolean; debugSession?: string | null } | null | undefined>("call_prewarm", {});
    return { debug: r?.debug === true, debugSession: typeof r?.debugSession === "string" ? r.debugSession : null };
  },
  callPresence: (thread, active) => composer("call_presence", { thread_id: thread, active }),
  recordingReview: input => composer("recording_review", input),
  callDebugSet: async (enabled, thread) => {
    const r = await composer<{ debug?: boolean; debugSession?: string | null } | null | undefined>("call_debug_set", thread ? { enabled, thread } : { enabled });
    return { debug: r?.debug === true, debugSession: typeof r?.debugSession === "string" ? r.debugSession : null };
  },
  callDebugEvents: (session, events, final) => composer("call_debug_events", { session, events, final, sent_ms: Date.now() }),
  toolText: (thread, message, offset, hash) => composer("tool_text", { thread, message, offset, hash }),
  generatedFile: (thread, href, offset, length) => composer("generated_file", { thread, href, offset, length }),
  async snapshot(signal, thread, sync?: import('./companion-sync').SnapshotSyncRequest) {
    navDiagnostics.request('snapshot');
    // `revision` opts in to the synced protocol; an older Mac ignores the extra fields and answers in full.
    const cursor = sync ? { revision: sync.revision, hostId: sync.hostId ?? null, openThreads: sync.openThreads ?? null, loadedThreads: sync.loadedThreads ?? null, accountsKey: sync.accountsKey ?? null } : {};
    const value = await timed<CompanionSnapshot>('snapshot', 30_000, 'companion_snapshot', { thread: thread || null, ...cursor });
    if (signal.aborted) throw new DOMException('Aborted', 'AbortError');
    refreshWakeInfo();
    void startPush();
    return value;
  },
  scheduleCommand: (operation, input) => composer(operation, input),
  boards: createBoardsClient((name, params) => composer(name, params)),
  scout: <T,>(operation: import('./scout/types').ScoutOperation, input?: unknown) => composer<T>(operation, input ?? {}),
  googleCommand: (operation, input) => composer(operation, input),
  wake: () => timed<number>('wake', 30_000, 'companion_wake'),
  hasWakeInfo: async () => !!(await timed<unknown>('wake_info', 30_000, 'companion_wake_info')),
  models: target => composer<Model[]>('models', target),
  stats: {
    stats: async win => parseStats(await composer("vanity_stats", {day_starts: win.dayStarts, hour_starts: win.hourStarts, month_starts: win.monthStarts}), win.dates.length),
  },
  summaries: {
    get: date => composer('day_summary', { date }),
    generate: (date, force) => composer('summarize_day', { date, force }),
  },
  async transcribeAudio(audio, options) {
    if (!audio.size || audio.size > 10 * 1024 * 1024) throw new Error('Record between 1 byte and 10 MB of audio.');
    const { id, chunkBytes } = await beginUpload(audio.type.includes('wav') ? 'dictation.wav' : audio.type.includes('mp4') ? 'dictation.m4a' : 'dictation.webm');
    for (let offset = 0; offset < audio.size; offset += chunkBytes) {
      const bytes = new Uint8Array(await audio.slice(offset, offset + chunkBytes).arrayBuffer());
      await composer('upload', { action: 'chunk', id, offset, data: Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('') });
    }
    return composer<{ text: string; turnComplete?: number | null; dictionaryNotice?: string | null }>('transcribe', { id, size: audio.size, ...(options?.gate ? { gate: true } : {}) });
  },
  voice: () => composer<{ enabled: boolean; ready: boolean }>('voice', {}),
  transcribe: (file, onProgress, options) => {
    const progress = new Channel<number>();
    progress.onmessage = percent => onProgress?.(percent);
    return invoke<{ text: string; durationMs: number; model: string; turnComplete?: number | null; dictionaryNotice?: string | null }>('companion_transcribe_path', { path: file.path, progress, ...(options?.gate ? { gate: true } : {}) });
  },
  resume: input => composer<void>('resume_thread', input),
  queue: input => composer<void>('queue', input),
  async attach(file) {
    if (file.size > 25 * 1024 * 1024) throw new Error('Each attachment must be 25 MB or smaller');
    const { id, chunkBytes } = await beginUpload(file.name);
    for (let offset = 0; offset < file.size; offset += chunkBytes) {
      const bytes = new Uint8Array(await file.slice(offset, offset + chunkBytes).arrayBuffer());
      const data = Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
      await composer('upload', { action: 'chunk', id, offset, data });
    }
    return composer<Attachment>('upload', { action: 'finish', id, size: file.size });
  },
  showAndTellSend,
  showAndTellStatus,
  showAndTellUploadStatus,
  showAndTellDelete,
  showAndTellCleanup,
  attachPath: (file, onProgress) => {
    const progress = new Channel<number>();
    progress.onmessage = percent => onProgress?.(percent);
    return invoke<Attachment>('companion_upload_path', { ...file, progress });
  },
  action: input => timed<void>('action', 30_000, 'companion_action', input),
  markRead: input => timed<void>('mark_read', 30_000, 'companion_mark_read', { thread: input.thread, at: input.at }),
  mergeRead: cursors => timed<void>('merge_read', 30_000, 'companion_merge_read', { cursors }),
  dismissCallbacks: input => timed<void>('dismiss_callbacks', 30_000, 'companion_dismiss_callbacks', { thread: input.thread, ids: input.ids }),
  start: input => timed<string>('start', 40_000, 'companion_start', { project: input.project, assistant: input.assistant, prompt: input.prompt, requestId: input.requestId, options: input.options }),
  handoffResolve: input => composer<void>('vault_handoff_resolve', { id: input.id, outcome: input.outcome, note: input.note ?? null }),
  respond: input => timed<void>('respond', 30_000, 'companion_respond', { thread: input.thread, requestId: input.requestId, allow: input.allow, answers: input.answers, scope: input.scope ?? null }),
  setPermissionMode: input => timed<void>('setPermissionMode', 20_000, 'companion_set_permission_mode', { thread: input.thread, mode: input.mode }),
  reply: input => timed<void>('reply', 40_000, 'companion_reply', { thread: input.thread, prompt: input.prompt, requestId: input.requestId, options: input.options }),
};
