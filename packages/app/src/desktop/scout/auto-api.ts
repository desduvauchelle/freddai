/**
 * Typed client for the host's Scout automation (`scout_auto_*`, core: crates/core/src/scout_auto.rs).
 * Types mirror the Rust JSON exactly (snake_case kept). Each method is the Tauri command of the same name.
 * Nothing here falls back: when the host is missing or refuses, the returned promise rejects with the host's message.
 */
import { invoke, isTauri } from "@tauri-apps/api/core";

export type AutoMode = "draft" | "training" | "automatic";
export type Enforcement = "enforced" | "advisory";

export interface AutoBucketState {
  bucket_id: string;
  name: string;
  mode: AutoMode;
  /** Revision that was activated; null while in draft. */
  revision: string | null;
  /** Revision of the bucket file right now. Always pass this to activate. */
  current_revision: string;
  /** Null while in draft. */
  enforcement: Enforcement | null;
  paused: boolean;
  warnings: string[];
  account: string | null;
  project: string | null;
  open_issues: number;
  pending_proposals: number;
  /** One entry per `update_note` step of an activated bucket; `markdown` is "" when the note does not exist yet. */
  notes?: { step_id: string; note_id: string; title: string; workspace_id: string | null; markdown: string; updated_at: number | null }[];
}
export interface AutoState { buckets: AutoBucketState[] }

/** Returned by activate for training/automatic; draft returns `{bucket_id, mode: "draft", revision}`. */
export interface Activation {
  bucket_id: string;
  revision: string;
  mode: AutoMode;
  enforcement?: Enforcement;
  paused?: boolean;
  activated_at?: number;
  warnings?: string[];
  account?: string | null;
  project?: string | null;
}
export interface ActivateArgs { bucket_id: string; mode: AutoMode; revision: string; account?: string; project?: string }

export type IssueState = "open" | "proposed" | "approved" | "executing" | "handled" | "dismissed" | "snoozed" | "stale";
export interface Issue {
  id: string; bucket_id: string; item_id: string; source_id: string; external_id: string; source_version: string;
  state: IssueState; occurrences: number; first_seen: number; last_seen: number;
  snoozed_until: number | null; proposal_id: string | null; note: string | null;
}
export type IssueAction = "dismiss" | "snooze" | "reopen" | "handled";

export interface Evidence { source: string; text: string }
export type ActionSupport = "enforced" | "internal" | "unsupported";
export interface ActionPreview {
  step_id: string; kind: string; tool: string | null; support: ActionSupport;
  account: string | null; destination: string | null;
  /** Normalized and redacted for display. */
  args: unknown; args_hash: string;
}
export type PropState = "pending" | "approved" | "rejected" | "stale" | "executing" | "executed" | "partial" | "failed" | "undone";
/** `error` names what failed (host text) when `state` is "failed". */
export interface StepResult {
  step_id: string; claim_id: string | null; state: string; error?: string;
  /** A `use_skill` step carries the skill thread here (state "running" while it works). */
  evidence?: { thread?: string; note?: string } & Record<string, unknown>;
  /** True on a running `use_skill` step whose thread waits for the user to approve something (Scout safeguard). */
  awaiting_approval?: boolean;
}
export interface Proposal {
  id: string; request_id: string; issue_id: string; bucket_id: string; bucket_revision: string; item_id: string;
  evidence: Evidence[]; actions: ActionPreview[]; stop_reason: string | null; state: PropState;
  created_at: number; decided_at: number | null; approved_revision: string | null;
  run_thread: string | null; results: StepResult[]; decided_by?: string | null; held_reason?: string | null;
  /** The mail account (Scout source id) the proposal's email is from. Older hosts omit it. */
  source_id?: string;
  /** True when at least one executed step can be reversed by `scout_auto_undo`. Older hosts omit it. */
  undoable?: boolean;
  /** True for a proposal created by a manual "Run now". */
  manual?: boolean;
  /** Set once `scout_auto_undo` ran. */
  undone_at?: number | null;
  /** Who allowed the run: nobody yet ("none"), the owner in Baby monitor ("user"), Automatic mode, or a manual Run now. Older hosts omit it. */
  approval_origin?: "none" | "user" | "automatic" | "manual";
}
/**
 * `evidence.unsubscribe` of a skipped unsubscribe step with a soft outcome (the email was archived, the unsubscribe just did not work). Every field is optional: older hosts send none of it.
 * `outcome` "unavailable" = gave up; "retry_scheduled" = the host tries again at `next_retry_at` (unix ms). `muted` = future mail from `sender` in this bucket is archived without trying again.
 */
export interface UnsubscribeEvidence { outcome?: "unavailable" | "retry_scheduled" | (string & {}); kind?: string; reason?: string; attempt?: number; next_retry_at?: number; sender?: string; muted?: boolean }
/** One sender whose unsubscribe could not work and whose mail is now archived automatically (`scout_auto_muted_senders`). */
export interface MutedSender { sender: string; account: string; bucket_id: string; reason: string; kind: string; created_at: number; proposal_id?: string; archived_count?: number }
/** `scout_auto_undo`: step ids reversed and step ids that cannot be (unsubscribe). `unchanged` on a repeat call. */
export interface UndoResult { proposal: Proposal; undone: string[]; irreversible: string[]; unchanged?: boolean }
/** Params of `scout_auto_run_item`: one manual, user-confirmed run of the bucket's steps on one item. */
export interface RunItemParams { bucket_id: string; revision: string; item_id: string; request_id: string;
  /** True ONLY when this call is the owner's explicit per-item Approve click. In a Training bucket the host then approves the held proposal itself and runs it; without it Training only files a pending proposal. */
  user_approved?: boolean }
/**
 * `needs_you` means nothing ran on that item (for example a reply step without text). `unchanged` on a repeat request id.
 * A Baby monitor bucket does not execute: `awaiting_approval` is true, `run` is null and `held_reason` says why; the proposal waits in the to-check list.
 * The host rejects (the promise rejects with its message) when the email's account is not one of the bucket's accounts or the bucket is paused.
 */
export interface RunItemResult { proposal?: Proposal; run?: { thread: string; finished: boolean } | null; awaiting_approval?: boolean; held_reason?: string | null; needs_you?: string; item_error?: string; unchanged?: boolean;
  /** True when the host re-ran only the failed/partial proposal's unfinished steps (explicit user approve / run_item on the same request id). */
  retried?: boolean }
/** `scout_auto_delete_bucket`: drops the activation and closes unfinished proposals; executed ones stay undoable. */
export interface DeleteBucketResult { removed_activation: boolean; closed_proposals: number }
export interface RunStatus { proposal: Proposal; run: { thread: string; finished: boolean } | null }
export interface TriageRun { thread: string; run_id: string }

/** One logged "Keep a note updated" pass of a manual Run now (host: scout-note-passes.json). */
export interface NotePass { thread: string; bucket_id: string; step_id: string; note_id: string; title: string; summary: string | null; changed: boolean; restore_at: number | null; at: number;
  /** Items the pass covered, changed or unchanged. Absent on passes logged by older hosts. */
  item_ids?: string[];
  /**
   * Baby monitor: the note was NOT written. The host filed (or refreshed) the ONE pending `update_note` proposal `proposal_id`
   * (item id `note:<note_id>`); the note changes only when the owner approves it. `changed` is false then. Absent on older hosts and in other modes.
   */
  awaiting_approval?: boolean; proposal_id?: string; held_reason?: string | null }
/** `scout_notes_passes`; with `thread`, `thread_finished`/`thread_status` tell whether the pass agent is done. */
export interface NotePasses { passes: NotePass[]; thread_finished?: boolean; thread_status?: string | null }
/** Fields of `scout_notes_list` that Run now needs. */
export interface NoteRow { id: string; bucketId: string; stepId: string; markdown: string }

/** One undelivered "Notify me" step record (host: `scout_notify_pending`). Ids are deterministic per proposal step. */
export interface NotifyRecord { id: string; bucket_id: string; bucket_name: string; item_id: string; proposal_id: string; step_id: string; sender: string; subject: string; at: number }

function parse<T>(raw: unknown): T {
  return (typeof raw === "string" ? JSON.parse(raw) : raw) as T;
}
/** Tauri v2 commands take camelCase argument keys from JS (`bucketId` for Rust's `bucket_id`). */
const camelKey = (k: string) => k.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase());
function tauriArgs(args: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(args).map(([k, v]) => [camelKey(k), v]));
}
function call(command: string) {
  return async <T,>(args: Record<string, unknown> = {}): Promise<T> => {
    if (!isTauri()) throw new Error("Scout automation needs the Scout app (it runs on the host).");
    return parse<T>(await invoke(command, tauriArgs(args)));
  };
}

export function createScoutAutoApi() {
  return {
    /** True where the host can answer at all (inside the app). */
    isAvailable: (): boolean => isTauri(),
    canActivate: (): boolean => isTauri(),
    state: () => call("scout_auto_state")<AutoState>(),
    activate: (a: ActivateArgs) => call("scout_auto_activate")<Activation>({ ...a }),
    pause: (bucket_id: string, paused: boolean) => call("scout_auto_pause")<Activation>({ bucket_id, paused }),
    proposals: (opts: { state?: PropState; bucket_id?: string } = {}) => call("scout_auto_proposals")<{ proposals: Proposal[] }>({ ...opts }),
    respond: (id: string, decision: "approve" | "reject", request_id?: string) => call("scout_auto_respond")<{ proposal: Proposal; unchanged?: boolean; retried?: boolean }>({ id, decision, request_id }),
    issueAction: (id: string, action: IssueAction, opts: { until?: number | string; note?: string } = {}) => call("scout_auto_issue_action")<{ issue: Issue }>({ id, action, ...opts }),
    /** Unknown buckets answer zeros, not an error. */
    deleteBucket: (bucket_id: string) => call("scout_auto_delete_bucket")<DeleteBucketResult>({ params: { bucket_id } }),
    runStatus: (proposal_id: string) => call("scout_auto_run_status")<RunStatus>({ proposal_id }),
    /** Reverses every reversible step of an executed proposal (restores the inbox label, deletes drafts). */
    undo: (proposal_id: string) => call("scout_auto_undo")<UndoResult>({ proposal_id }),
    /** Senders whose unsubscribe could not work and whose mail is archived automatically. */
    mutedSenders: () => call("scout_auto_muted_senders")<MutedSender[]>(),
    /** Stops auto-archiving one sender in one bucket; answers the updated list. */
    unmuteSender: (a: { sender: string; account: string; bucket_id: string }) => call("scout_auto_unmute_sender")<MutedSender[]>({ ...a }),
    /** Runs the bucket's steps on one item now. The host takes everything in one `params` object. */
    runItem: (params: RunItemParams) => call("scout_auto_run_item")<RunItemResult>({ params }),
    /** Launches the single restricted agent run that rewrites a bucket's note from a batch of emails. */
    runNotePass: (a: { bucket_id: string; prompt: string; request_id?: string }) => call("scout_notes_run_pass")<TriageRun>({ params: a }),
    notePasses: (a: { bucket_id?: string; thread?: string } = {}) => call("scout_notes_passes")<NotePasses>({ params: a }),
    listNotes: () => call("scout_notes_list")<{ notes: NoteRow[] }>({ params: {} }),
    /** Undelivered Notify-me records, oldest first. */
    notifyPending: () => call("scout_notify_pending")<{ records: NotifyRecord[] }>({ params: {} }),
    /** Marks records delivered so they are never returned again. */
    notifyAck: (ids: string[]) => call("scout_notify_ack")<{ acked: number }>({ params: { ids } }),
    runTriage: (a: { model?: string; account?: string; prompt: string; request_id?: string }) => call("scout_auto_run_triage")<TriageRun>({ ...a }),
  };
}
export type ScoutAutoApi = ReturnType<typeof createScoutAutoApi>;
/** The host client. */
export const scoutAutoApi: ScoutAutoApi = createScoutAutoApi();
