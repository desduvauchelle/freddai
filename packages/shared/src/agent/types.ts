export const providerName = (provider: string) => ({ollama:"Ollama",codex:"Codex",claude:"Claude Code",antigravity:"Antigravity CLI",gemini:"Gemini CLI (legacy)",grok:"Grok",opencode:"OpenCode",cursor:"Cursor CLI",copilot:"Copilot CLI"}[provider] || provider);
/** User-facing identity: coding agent first, followed by the user's connection name. */
export function agentDisplayName(agent: { provider: string; name: string }): string {
  const provider = ({ claude: "Claude", gemini: "Gemini", antigravity: "Antigravity", cursor: "Cursor", copilot: "Copilot" } as Record<string, string>)[agent.provider] || providerName(agent.provider);
  return agent.name.trim() ? `${provider} · ${agent.name}` : provider;
}
export type Account = {
  id: string;
  name: string;
  provider: "codex" | "claude" | "gemini" | "antigravity" | "grok" | "opencode" | "cursor" | "copilot" | "ollama" | "openrouter";
  config_home?: string;
  /** Host-computed: an independent Claude login copied from Terminal by an older version. Informational only. */
  imported_login?: boolean;
  color: string;
};
/** Soft shapes keep Tamias' stored keys (triangle = "Wedge", blob = "Puddle"). */
export type ManagerAvatarChoice = { style: "letter" | "pixel" | "soft"; fur?: string; shape?: string; color?: string };
export type Project = {
  dashboard_hidden?: boolean;
  dashboard_pinned?: boolean;
  id: string;
  name: string;
  path: string;
  color: string;
  policy: "inherit" | "fixed" | "last";
  account: string | null;
  last: string | null;
  /** "commander" marks the built-in Master Chief project (sorts first, cannot be deleted). "manager" marks a hidden per-project manager. */
  kind?: "commander" | "manager" | null;
  /** For a manager project: the id of the project it manages. */
  manages?: string | null;
  objective?: string | null;
  /** Look of this project's manager avatar; absent = letter circle. Set through `project_manager_avatar_set`. */
  manager_avatar?: ManagerAvatarChoice | null;
  /** Custom "Commit & push" prompt; empty/null means the app default. */
  ship_prompt?: string | null;
  /** Dev server Freddai keeps running across threads; `cwd` empty = project folder, `path` = start page (default "/"). */
  dev_server?: DevServerConfig | null;
  /** Lowercase addresses of connected Google accounts whose new mail may suggest follow-up tasks. Omitted on save = keep the stored value; an array (even []) replaces it. */
  email_accounts?: string[];
  /** Present only on the response to a path change when a secondary step failed; never sent back to the backend. */
  move_warnings?: string[];
  /** Request-only: the folder the editor opened with, sent when it changes `path` so a stale editor cannot move a folder back. Never stored or returned. */
  move_from?: string;
};
export type DevServerConfig = { command: string; cwd?: string | null; port: number; path?: string | null };
export type Workspace = { id: string; name: string; color: string; projects: string[]; /** Same contract as `Project.email_accounts`; its projects inherit these accounts. */ email_accounts?: string[] };
export type Preferences = {
  model_configuration?: ModelConfiguration;
  /** Per task category: which agent runs it and at what difficulty. Missing key = project agent, auto. */
  task_routing?: TaskRouting;
  workspaces?: Workspace[];
  new_thread_policy?: "last_selected" | "project" | null;
  last_selected?: string | null;
  use_worktree?: boolean;
  last: string | null;
};
export type Attachment = { id: string; name: string; bytes: number; mime: string; sha256: string };
export type PermissionMode = "ask" | "bypass";
export type LaunchOptions = { agent?: string | null; permission_mode?: PermissionMode | null; scheduled?: boolean; update_agent_controls?: boolean; worktree?: boolean; model?: string | null; effort?: string | null; speed?: string | null; attachments?: string[]; request_id?: string; /** The message this reply quotes. */ quote?: Quote };
export type BackgroundTask = { activity?: string[]; id: string; tool_use_id?: string | null; description: string; kind?: string | null; status: "running" | "completed" | "failed" | "stopped" | string; summary?: string | null };
export type AssistantDigest = { status?: string | null; decide?: string | null; you_check?: string | null; tldr?: string | null };
export type ThreadSummary = { message_count: number; user_message_count: number; first_user_text: string | null; last_assistant_text: string | null; last_assistant_digest?: AssistantDigest | null; last_message_at: number | null };
/** A reply's reference to an earlier message: `id` is the quoted Message.id, `author` its role, `excerpt` plain text up to 280 chars. */
export type Quote = { id: string; author: string; excerpt: string };
export type Message = { /** Messages this one quotes (an agent report may quote several). */ quotes?: Quote[]; toolTextBytes?: number; toolTextHash?: string; /** false = the full tool text is known to be gone (retention); the reader replies with the expired shape. */ fullAvailable?: boolean; delivery?: string; /** Creation time, epoch ms (absent on old records). */ at?: number; id: string; role: string; text: string; attachments?: Attachment[] };
export type Pending = {
  id?: string | number;
  method?: string;
  request_id?: string;
  params?: Record<string, unknown>;
  request?: {
    subtype: string;
    tool_name: string;
    input: Record<string, unknown>;
  };
  /** Host bookkeeping: when the card was first shown, and set when it outlived a host restart. */
  freddai?: { asked_at?: number; carried_over?: { at: number }; session_scope_unavailable?: string | null; safeguard?: { title: string; details: string } };
};
/** A request asked before Freddai restarted: the agent process is gone; answering resumes it. */
export function isCarriedOver(pending: unknown): boolean {
  return !!pending && typeof pending === "object" && !!(pending as Pending).freddai?.carried_over;
}
export type Session = {
  origin?: { kind: string; thread?: string | null; project?: string | null } | null;
  archived?: boolean;
  pinned?: boolean;
  deleted_at?: number | null;
  execution_project?: string | null;
  usage?: ConversationUsage | null;
  id: string;
  project: string;
  account: string;
  title: string;
  schedule_id?: string | null;
  status: string;
  updated: number;
  last_user_message_at?: number | null;
  turn_started_at?: number | null;
  /** Host-stored read cursor shared with the iPhone: the `updated` value last seen. */
  read_at?: number | null;
  provider_id: string | null;
  agent_history?: [string, string | null][];
  working_dir?: string | null;
  options?: LaunchOptions;
  messages: Message[];
  /** Host digest for threads whose messages are not loaded (texts clipped by the host). */
  summary?: ThreadSummary;
  transcriptLoaded?: boolean;
  /** Background sub-agents launched by this thread; the thread stays running until all report back. */
  tasks?: BackgroundTask[];
  pending: Pending | null;
  error: string | null;
  /** A failure the user dismissed; the thread is done and `error` is empty. Shown as a muted transcript line. */
  dismissed_error?: string | null;
};
/** One entry of a schedule's model sequence: the first is primary, later ones are used while the ones above are running low on usage. */
export type ScheduleModel = { reserve_percent?: number; account: string; model?: string | null; effort?: string | null; speed?: string | null };
export type Schedule = { models?: ScheduleModel[]; id: string; name: string; project: string; account: string; routing: string; cron: string; timezone: string; end_date?: string | null; max_runs?: number | null; new_chat?: boolean; thread?: string | null; notifications?: "off" | "important" | "all" | null; prompt: string; enabled: boolean; options: LaunchOptions; next_due: number; runs: {id: string; due: number; state: string; session: string | null; reason: string | null; note?: string | null}[] };
export type ThreadQueue = { session: string; paused: boolean; /** Why it is paused (`turn_failed`, `user_stop`, ...). */ pause_reason?: string | null; error: string | null; messages: { id: string; prompt: string; options: LaunchOptions }[] };
/** An agent is blocked on a CAPTCHA / 2FA / login wall and waits for the user (waiting handoffs only; created_at is epoch ms). */
export type HandoffReason = "captcha" | "two_factor" | "login" | "other";
export type HandoffSummary = {
  id: string;
  thread: string | null;
  reason: HandoffReason;
  url: string | null;
  created_at: number;
  state: "waiting" | "done" | "cancelled" | "expired";
  /** The agent's explanation, when the host includes it. */
  note?: string | null;
};
export type Database = {
  vault_handoffs?: HandoffSummary[];
  queues?: ThreadQueue[];
  host_update_pending?: boolean;
  /** Capabilities from the host hello that gate UI. Absent = not offered. */
  host_capabilities?: { schedule_model_sequence?: boolean; task_routing?: number };
  schedules?: Schedule[];
  accounts: Account[];
  projects: Project[];
  sessions: Session[];
  preferences: Preferences;
};
export const empty: Database = {
  accounts: [],
  projects: [],
  sessions: [],
  preferences: { last: null },
};
export const busy = (s?: Session) =>
  !!s && ["starting", "running", "waiting"].includes(s.status);
export function resolveAccount(db: Database, project?: Project): string {
  const exists = (id?: string | null): id is string => !!id && db.accounts.some((a) => a.id === id);
  const global = (): string => {
    const { last_selected, last } = db.preferences;
    if (exists(last_selected)) return last_selected;
    if (exists(last)) return last;
    return db.accounts[0]?.id || "";
  };
  const policy = db.preferences.new_thread_policy;
  if (policy !== "project" && exists(db.preferences.last_selected)) return db.preferences.last_selected;
  return project?.policy === "fixed"
    ? project.account || ""
    : project?.policy === "last"
      ? project.last || global()
      : global();
}

export function accountLabel(db: Database, id: string): string {
  const account = db.accounts.find((a) => a.id === id);
  return account
    ? agentDisplayName(account)
    : "No account configured";
}


export function threadVisibility(thread: Session, filter: string): boolean {
  if (thread.deleted_at != null) return filter === "deleted";
  if (thread.archived || thread.status === "archived") return filter === "archived";
  return filter !== "archived" && filter !== "deleted";
}
export function threadCapabilities(thread: Session, hasAccount: boolean) {
  const deleted = thread.deleted_at != null;
  const archived = !!thread.archived || thread.status === "archived";
  return {
    stop: busy(thread) && !deleted,
    resume: !busy(thread) && !deleted && !archived && (!!thread.provider_id || !!thread.agent_history?.length) && hasAccount,
    review: !!thread.pending && !deleted,
    change: !busy(thread) && !deleted,
    archive: !deleted && thread.status !== "archived",
    delete: !deleted,
    restore: deleted,
  };
}

export function threadListStatus(thread: Pick<Session, "id" | "status" | "updated"> & { pending?: unknown }, read: Record<string, number>): string {
  // A request carried over a restart waits on the user exactly like a live one.
  if (isCarriedOver(thread.pending)) return "waiting";
  return thread.status === "done" && (read[thread.id] ?? -1) < thread.updated ? "unread" : thread.status;
}

/**
 * Status rule for the live (top) section of a project's thread list. A thread is live when any holds:
 * running/starting/waiting, a pending approval/input request, queued follow-ups, an unread completed reply,
 * a failed run whose latest update has not been viewed, or it is the selected thread (list bucketing uses `bucketThreads`, which ignores selection).
 * Everything else is non-live: the first N (setting `freddai.recentFinished`, default 5) stay visible under the live rows
 * via `splitOlderThreads`; the rest go under "Show older threads". Read cursors (`read[id] >= updated`) record viewing.
 */
export function threadIsLive(thread: Pick<Session, "id" | "status" | "updated"> & { pending?: unknown }, read: Record<string, number>, selected: string, queued = 0): boolean {
  return selected === thread.id || ["starting", "running", "waiting"].includes(thread.status) || !!thread.pending || queued > 0 ||
    threadListStatus(thread, read) === "unread" || (thread.status === "failed" && (read[thread.id] ?? -1) < thread.updated);
}

export function threadInActiveList(thread: Pick<Session, "id" | "status" | "updated"> & { pending?: unknown }, read: Record<string, number>, selected: string, hideRead: boolean, filter: string, queued = 0): boolean {
  return !hideRead || ["done", "failed", "archived", "deleted"].includes(filter) || threadIsLive(thread, read, selected, queued);
}

/** Number of threads that need attention (running, waiting on you, unread, or an unviewed failure); selection is ignored. */
export function attentionCount<T extends Pick<Session, "id" | "status" | "updated"> & { pending?: unknown }>(threads: T[], read: Record<string, number>, queued: (thread: T) => number = () => 0): number {
  return threads.filter(t => !["archived", "deleted"].includes(t.status) && threadIsLive(t, read, "", queued(t))).length;
}

export const OLDER_PAGE_SIZE = 10;
export const RECENT_FINISHED_DEFAULT = 5;
export const RECENT_FINISHED_MAX = 50;

/** Clamps a persisted/typed value to an integer in 0..RECENT_FINISHED_MAX; non-numeric falls back to the default. */
export function sanitizeRecentCount(value: unknown): number {
  const n = typeof value === "number" ? value : typeof value === "string" && value.trim() !== "" ? Number(value) : NaN;
  return Number.isFinite(n) ? Math.min(RECENT_FINISHED_MAX, Math.max(0, Math.floor(n))) : RECENT_FINISHED_DEFAULT;
}

/** Splits recency-ordered non-live threads into the first `recentCount` (kept visible) and the rest (behind Show older threads). */
export function splitOlderThreads<T>(older: T[], recentCount: number): { recent: T[]; rest: T[] } {
  const n = sanitizeRecentCount(recentCount);
  return { recent: older.slice(0, n), rest: older.slice(n) };
}

export interface ThreadBuckets<T> { active: T[]; recent: T[]; older: T[] }

/**
 * Splits recency-ordered threads into the sidebar buckets. `active` = live threads (liveness is computed WITHOUT selection, so opening a
 * thread never moves it between buckets), `recent` = the first `recentCount` non-live threads (per project when `scope` is "grouped",
 * across all threads when "flat"), `older` = the rest. A selected (or `pinned`, e.g. the other split pane) thread that would land in `older` is appended to `recent` so it stays visible.
 * With hideRead off or a done/failed/archived/deleted filter every thread is active (no recent bucket).
 */
export function bucketThreads<T extends Pick<Session, "id" | "status" | "updated"> & { project?: string; pending?: unknown; pinned?: boolean }>(threads: T[], options: {
  read: Record<string, number>; selected: string; recentCount: number; scope: "flat" | "grouped"; hideRead: boolean; filter: string;
  queued?: (thread: T) => number; pinned?: string;
}): ThreadBuckets<T> {
  const active: T[] = [], rest: T[] = [];
  for (const t of threads) (t.pinned || threadInActiveList(t, options.read, "", options.hideRead, options.filter, options.queued?.(t) ?? 0) ? active : rest).push(t);
  const n = sanitizeRecentCount(options.recentCount);
  const taken = new Map<string, number>();
  const recent: T[] = [], older: T[] = [];
  for (const t of rest) {
    const key = options.scope === "flat" ? "" : t.project ?? "";
    const count = taken.get(key) ?? 0;
    if (count < n) { taken.set(key, count + 1); recent.push(t); } else older.push(t);
  }
  for (const id of [options.selected, options.pinned]) {
    const at = id ? older.findIndex(t => t.id === id) : -1;
    if (at >= 0) recent.push(...older.splice(at, 1));
  }
  active.sort((a, b) => Number(!!b.pinned) - Number(!!a.pinned));
  return { active, recent, older };
}

/** Day-separator label for a timestamp: "" for today, "Yesterday", else "Mon, Oct 27" (+ year when not current). */
export function dayBucketLabel(timestamp: number, now: number = Date.now()): string {
  const day = (t: number) => { const d = new Date(t); return new Date(d.getFullYear(), d.getMonth(), d.getDate()); };
  const date = day(timestamp), today = day(now);
  const diff = Math.round((today.getTime() - date.getTime()) / 86_400_000);
  if (diff <= 0) return "";
  if (diff === 1) return "Yesterday";
  return date.toLocaleDateString("en-US", {
    weekday: "short", month: "short", day: "numeric",
    ...(date.getFullYear() !== today.getFullYear() ? { year: "numeric" } : {}),
  });
}

/** Groups already-sorted threads into consecutive local-day buckets by last user message. */
export function groupThreadsByDay<T extends Pick<Session, "updated" | "last_user_message_at">>(threads: T[], now: number = Date.now()): { label: string; threads: T[] }[] {
  const groups: { label: string; threads: T[] }[] = [];
  for (const thread of threads) {
    const label = dayBucketLabel(thread.last_user_message_at ?? thread.updated, now);
    const last = groups[groups.length - 1];
    if (last && last.label === label) last.threads.push(thread);
    else groups.push({ label, threads: [thread] });
  }
  return groups;
}

// updated remains the activity/read cursor; list order follows user sends.
export function compareThreadRecency(a: Pick<Session, "id" | "updated" | "last_user_message_at">, b: Pick<Session, "id" | "updated" | "last_user_message_at">): number {
  return (b.last_user_message_at ?? b.updated) - (a.last_user_message_at ?? a.updated) || a.id.localeCompare(b.id);
}

export type ModelConfiguration = Record<string, Partial<Record<"smart" | "normal" | "fast", { family: string; effort: string }>>>;
export type TaskRoutingLevel = "auto" | "smart" | "normal" | "fast";
export type TaskRoutingRoute = {
  /** Agent account ids, most preferred first. Empty or absent = no preference. */
  accounts?: string[];
  /** @deprecated Legacy single agent (first of `accounts`); read only as a fallback, written only to older hosts. */
  account?: string | null;
  level: TaskRoutingLevel;
};
export type TaskRouting = Partial<Record<"chief" | "coding" | "research" | "writing" | "other", TaskRoutingRoute>>;
export type ConversationUsage = {
  context_tokens: number | null;
  context_window: number | null;
  input_tokens: number | null;
  cached_input_tokens: number | null;
};
