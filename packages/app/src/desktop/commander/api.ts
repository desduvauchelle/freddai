/** Typed client for the Master Chief Tauri commands (contract: snake_case JSON). All calls go through here so tests mock one module. */
import { invoke } from "@tauri-apps/api/core";
import type { ManagerAvatarChoice } from "@freddai/shared/agent/types";

export type CommanderStatus = { needs_you: number; running: number; done_today: number };
export type CommanderState = {
  project: { id: string; name: string; path: string; objective: string | null; account: string | null; model: string | null };
  thread_id: string | null;
  status: CommanderStatus;
  /** For a project manager: the id of the managed project. Absent/null for the global Master Chief. */
  manages?: string | null;
  /** Set when "latest" model resolution fell back to the provider default; must be shown to the user. */
  model_notice?: string | null;
};
/** One line of the manager's log (`commander_activity`), newest first. */
export type ActivityDecision = "executed" | "held" | "denied" | "auto_allowed" | (string & {});
export type ActivityEntry = { at: string; tool: string; args_summary: string; decision: ActivityDecision; ok: boolean; error?: string | null };
export type TodoStatus = "open" | "in_progress" | "needs_review" | "done" | "dropped";
export type TodoOwner = "me" | "commander" | "thread";
export type Verification = { requirement: string; status: "met" | "missing" | "unclear"; evidence: string | null };
export type Todo = {
  id: string; title: string; description: string | null; project: string | null; owner: TodoOwner; thread: string | null;
  status: TodoStatus; due: string | null; check_back_at: string | null; verification: Verification[];
  completion_basis: "verified" | "user_confirmed" | null; completion_note: string | null;
  created_at: string; updated_at: string; history: { at: string; event: string; detail: string | null }[];
  /** Set while Master Chief owes the review of a finished delegation (absent otherwise). */
  review_requested_at?: string | null;
  /** Master Chief accepted this result itself after verifying it. */
  auto_accepted?: boolean;
  review_retries?: number;
  /** The one short question for the user when Master Chief chose needs_user. */
  user_question?: string | null;
  /** Thread that took this work over: the to-do was closed (dropped) as handed over, not completed. */
  superseded_by?: string | null;
};
export type NoteSummary = { name: string; title: string; updated_at: string; preview: string };
export type Proposal = {
  id: string; tool: string; summary: string; project: string | null; arguments: Record<string, unknown>;
  status: "pending" | "approved" | "declined" | "failed" | "expired" | "superseded"; result: string | null; error: string | null;
  thread: string | null; created_at: string; decided_at: string | null;
  caller_thread?: string | null; caller_project?: string | null; todo_id?: string | null;
  /** The level a thread-starting proposal will run at ("bypass" is shown as Full access); absent for other proposals. */
  permission_mode?: "ask" | "bypass" | null;
  /** Where the suggestion came from. Every string is untrusted mail content: render as plain text only. */
  source?: ProposalSource | null;
};
export type ProposalSource = { kind: "email"; account: string; from: string; subject: string; date: string; message_id: string; thread_id: string; reason: string };
export type Memory = {
  id: string; kind: "preference" | "fact" | "person" | "project"; text: string; confidence: number; pinned: boolean;
  status: "active" | "stale" | "forgotten"; project: string | null; source_thread: string | null; superseded_by?: string | null; created_at: string; updated_at: string;
  source?: MemorySource | null; valid_from?: number | null; valid_until?: number | null; supersedes?: string | null; confirmed_by_owner?: boolean;
};
export type MemorySourceKind = "owner_message" | "external" | "assistant_inference" | "execution_evidence" | "legacy_unverified";
export type MemorySource = { kind: MemorySourceKind; thread?: string; message_id?: string; quote?: string; claim_id?: string; verified_at?: number; note?: string };

export type ProcedureStatus = "candidate" | "tested" | "active" | "disabled" | "invalidated";
export type ProcedureStep = { order: number; action: string; detail?: string | null; expect?: string | null };
/** A learned procedure: knowledge only, never permission. */
export type Procedure = {
  id: string; name: string; domain: string; version: number; supersedes?: string | null; status: ProcedureStatus;
  preconditions: string[]; steps: ProcedureStep[]; expected_evidence: string[]; failed_approaches: string[]; invalidation: string[];
  source_thread: string | null; project: string | null; source_summary: string; owner_edited: boolean;
  use_count: number; success_count: number; failure_count: number;
  last_used_at: string | null; last_verified_at: string | null; invalidated_at: string | null; invalidated_reason: string | null;
  redaction_notes: string[]; created_at: string; updated_at: string;
};
/** Owner edits; any content field marks the procedure owner-edited and bumps its version. */
export type ProcedurePatch = { id: string; expected_version?: number; name?: string; steps?: { action: string; detail?: string | null; expect?: string | null }[];
  preconditions?: string[]; expected_evidence?: string[]; failed_approaches?: string[]; invalidation?: string[]; status?: ProcedureStatus };

export type ProfileFile = "soul" | "user";
export type ProfileRevision = { file: ProfileFile; at: string; by: "user" | "commander"; reason: string | null };
export type CommanderProfileData = { name: string; soul: string; user: string; prompt_preview: string; revisions: ProfileRevision[] };

export type CommanderReviewPolicy = "auto" | "manual";
export type CommanderAutonomy = { mode: "propose" | "budgeted"; maxConcurrent: number; dailyStartCap: number; allowedProjectIds: string[]; /** Always sent by the host; a missing value saves as "auto". */ reviewPolicy?: CommanderReviewPolicy };
export type CommanderHeartbeat = { enabled: boolean; intervalMinutes: number; activeStart: string; activeEnd: string };
export type CommanderSettings = { autonomy: CommanderAutonomy; heartbeat: CommanderHeartbeat };
export const DEFAULT_COMMANDER_SETTINGS: CommanderSettings = {
  autonomy: { mode: "propose", maxConcurrent: 2, dailyStartCap: 5, allowedProjectIds: [], reviewPolicy: "auto" },
  heartbeat: { enabled: false, intervalMinutes: 60, activeStart: "08:00", activeEnd: "20:00" },
};

/** Token Maxing: use quota that would expire at the reset on marked to-dos. Off by default. */
export type TokenMaxingSettings = { enabled: boolean; paused: boolean; dryRun: boolean; accounts: string[]; hoursBeforeReset: number; reservePercent: number;
  maxTaskMinutes: number; maxTaskPoints: number; maxTasksPerWindow: number; /** To-do ids, most important first. */ marks: string[] };
export const DEFAULT_TOKEN_MAXING: TokenMaxingSettings = { enabled: false, paused: false, dryRun: true, accounts: [], hoursBeforeReset: 10, reservePercent: 5, maxTaskMinutes: 45, maxTaskPoints: 10, maxTasksPerWindow: 4, marks: [] };
export type TokenMaxingAccountVerdict = { account: string; name: string; eligible: boolean; code: string; reason: string; remaining: number | null; tightest: string | null;
  /** Epoch seconds. */ resetAt: number | null; resetsInS: number | null; ageS: number | null; budget: number | null };
export type TokenMaxingItemVerdict = { todo: string; title: string; project: string | null; projectName: string | null; eligible: boolean; code: string; reason: string; thread: string | null };
export type TokenMaxingNext = { todo: string; title: string; project: string; projectName: string; account: string; accountName: string; resetAt: number; remaining: number; budget: number; resume: string | null };
export type TokenMaxingStatus = {
  settings: TokenMaxingSettings;
  /** Host time, epoch seconds. */
  now: number;
  plan: { accounts: TokenMaxingAccountVerdict[]; items: TokenMaxingItemVerdict[]; next: TokenMaxingNext | null; idle: string | null };
  running: { todo: string; title: string; project: string; account: string; thread: string | null; startedAt: number; resetAt: number; remainingAtStart: number } | null;
  log: { at: number; event: string; text: string }[];
  /** What can be selected: subscriptions that report usage, projects, open to-dos that have a project. */
  accounts: { id: string; name: string; provider: string }[];
  projects: { id: string; name: string; color: string }[];
  todos: { id: string; title: string; project: string; status: string }[];
};

/** Calls a commander command; `project` (the MANAGED project's id) is sent only when set, so the global Master Chief calls are unchanged. */
const call = <T>(command: string, args: Record<string, unknown> = {}, project?: string | null) =>
  invoke<T>(command, project ? { ...args, project } : args);

export const commanderApi = {
  /** No argument: the Master Chief (always exists). With a project id: that project's manager, or null when none has been created yet. */
  state: ((project?: string | null) => call<CommanderState | null>("commander_state", {}, project)) as { (): Promise<CommanderState>; (project?: string | null): Promise<CommanderState | null> },
  /** Creates the project's manager if needed (idempotent). */
  managerEnsure: (project: string) => invoke<CommanderState>("manager_ensure", { project }),
  activity: (opts: { project?: string | null; limit?: number } = {}) => call<ActivityEntry[]>("commander_activity", opts.limit === undefined ? {} : { limit: opts.limit }, opts.project),
  todos: (project?: string | null) => call<Todo[]>("commander_todos", {}, project),
  todoSave: (todo: Partial<Todo> & { id?: string }, project?: string | null) => call<Todo>("commander_todo_save", { todo }, project),
  notes: (project?: string | null) => call<NoteSummary[]>("commander_notes", {}, project),
  noteRead: (name: string, project?: string | null) => call<{ name: string; body: string }>("commander_note_read", { name }, project),
  noteWrite: (name: string, body: string, project?: string | null) => call<NoteSummary>("commander_note_write", { name, body }, project),
  noteDelete: (name: string, project?: string | null) => call<{ name: string; deleted: boolean }>("commander_note_delete", { name }, project),
  proposals: (project?: string | null) => call<Proposal[]>("commander_proposals", {}, project),
  /** `options.permissionMode: "ask"` approves a Full access start at the lower level; omitted otherwise so the wire shape is unchanged. */
  proposalRespond: (id: string, approve: boolean, prompt?: string, project?: string | null, options: { permissionMode?: "ask" } = {}) =>
    call<Proposal>("commander_proposal_respond", { id, approve, ...(prompt === undefined ? {} : { prompt }), ...(options.permissionMode ? { permission_mode: options.permissionMode } : {}) }, project),
  memory: () => invoke<Memory[]>("commander_memory"),
  memorySave: (memory: Partial<Memory> & { id?: string }) => invoke<Memory>("commander_memory_save", { memory }),
  procedures: (includeInactive = true) => invoke<Procedure[]>("commander_procedures", { includeInactive }),
  procedureSave: (procedure: ProcedurePatch) => invoke<Procedure>("commander_procedure_save", { procedure }),
  objectiveSet: (project: string, objective: string | null) => invoke<void>("project_objective_set", { project, objective }),
  managerAvatarSet: (project: string, avatar: ManagerAvatarChoice | null) => invoke<void>("project_manager_avatar_set", { project, avatar }),
  profile: () => invoke<CommanderProfileData>("commander_profile"),
  profileSave: (patch: { name?: string; soul?: string; user?: string; reason?: string }) => invoke<CommanderProfileData>("commander_profile_save", patch),
  revisionRestore: (file: ProfileFile, at: string) => invoke<CommanderProfileData>("commander_revision_restore", { file, at }),
  getCommanderSettings: () => invoke<CommanderSettings>("commander_settings_get"),
  /** Rejects with a message naming the failing field. */
  saveCommanderSettings: (settings: CommanderSettings) => invoke<CommanderSettings>("commander_settings_save", { settings }),
  settingsSet: (patch: { account?: string | null; model?: string | null }) => invoke<void>("commander_settings_set", patch),
  getTokenMaxing: () => invoke<TokenMaxingStatus>("commander_token_maxing_get"),
  /** Rejects with a message naming the failing field. */
  saveTokenMaxing: (settings: TokenMaxingSettings) => invoke<TokenMaxingStatus>("commander_token_maxing_save", { settings }),
};
export type CommanderApi = typeof commanderApi;
