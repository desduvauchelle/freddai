/**
 * Scout V6 contract. Product spec: docs/scout-v6-spec.md. Plan: docs/scout-v6.md.
 * Everything in the V6 Scout pane imports its shapes from here. Persisted as local JSON
 * in the app data dir (scout-inbox.json, scout-buckets.json, scout-checks.json, scout-sources.json).
 */

// ---------- Sources (inboxes) and workspaces ----------

export type SourceKind = "gmail" | "slack" | "calendar" | "meet" | "zoom" | "github" | "discord" | "linear" | "notifications" | "other";
export type SyncState = "live" | "paused" | "error" | "never";

/** One real account: "Gmail · LiveCase", never "Gmail ×2". */
export interface Source {
  id: string;
  kind: SourceKind;
  /** Account identity: email address, Slack workspace, repo owner… */
  account: string;
  /** Display label, e.g. "Gmail · LiveCase". */
  label: string;
  /** User-chosen short name ("Personal", "Lucy"). Shown instead of `label` everywhere but the Sources row; see sourceDisplayName. */
  nickname?: string;
  /** The Freddai workspace this inbox is assigned to (a `Workspace.id` from Freddai's preferences). Absent = not assigned yet. Items from this inbox are in that workspace. An id Freddai no longer has (a deleted workspace, or a Scout-only one from before the port) is kept as saved and shown as "Not assigned" with a note. */
  workspaceId?: string;
  /** The Freddai project this inbox is assigned to, optionally. With a `workspaceId` it is a project of that workspace; without one it is a project that belongs to no workspace. */
  projectId?: string;
  syncState: SyncState;
  lastSyncedAt?: number;
  /** Full error text of the last failed sync (set by the host with `syncState: "error"`, cleared by the next good sync). */
  lastError?: string;
  /** When that sync failed (ms). */
  lastErrorAt?: number;
  paused: boolean;
  /** The user removed this source from the list: Scout never reads it and the Sources page hides it until it is added back. */
  removed?: boolean;
  /** Agent-held sources only: true once the user added this mailbox through "Add source". Absent on older records, which count as added while they are On (see isAddedSource). Connected services are added by connecting them. */
  added?: boolean;
  /** Freddai agent account (harness) that reaches this source. */
  harnessAccount?: string;
  /** Set when this source is a connected service (host connectors); the id of that service. */
  serviceId?: string;
  /** Connectors provider id (lowercase: "composio", "imap", ...) this service-backed source belongs to. Absent on records saved before it existed; it is filled in the first time the service is listed. A source of another provider than the active one is parked (kept as saved, not shown, not synced). */
  provider?: string;
}

export interface Workspace { id: string; name: string; color: string; order: number; collapsed: boolean }

// ---------- Items ----------

export type ItemType = "email" | "email_draft" | "slack" | "event" | "meeting" | "todo" | "code" | "note" | "contact" | "notification";
export type ItemStatus = "new" | "handled" | "waiting" | "to_check" | "needs_review" | "done" | "ignored" | "snoozed";
/** Where an item sits on an Overview inbox tile. */
export type Lane = "focus" | "backlog";

export interface Person { name: string; email?: string; company?: string; role?: string; avatarHue?: number }
export interface Attachment { name: string; size?: string; url?: string }
export interface Message { id: string; from: Person; to?: string[]; cc?: string[]; at: number; body: string; attachments?: Attachment[] }

export interface EmailData { kind: "email"; account: string; thread: Message[]; cc?: string[]; openUrl?: string }
export interface SlackData { kind: "slack"; workspace: string; channel: string; sender: Person; at: number; text: string; replies: Message[]; openUrl?: string }
export interface EventData { kind: "event"; start: number; end: number; link?: string; linkKind?: "meet" | "zoom"; attendees: (Person & { rsvp?: "yes" | "no" | "maybe" | "none" })[]; organizer?: Person; description?: string; agenda?: string[]; conflicts?: string[] }
export interface MeetingData { kind: "meeting"; start: number; end: number; attendees: Person[]; account: string; summary?: string; actionItems?: string[]; transcript?: string; notesUrl?: string; recordingUrl?: string }
export interface TodoData { kind: "todo"; due?: number; origin: string; done: boolean; description?: string; checklist?: { text: string; done: boolean }[] }
export interface CodeData { kind: "code"; repo: string; branch?: string; pr?: { number: number; url: string; checks: "pending" | "passing" | "failing" }; ticket?: string; customersAffected?: number; report?: string; reproSteps?: string[]; diffSummary?: string }
export interface NoteData { kind: "note"; editedAt: number; origin: string; length?: string; body: string }
export interface ContactData { kind: "contact"; company?: string; email?: string; crmStage?: string; crmUrl?: string }
export interface NotificationData { kind: "notification"; app: string; url?: string; body?: string }
export type ItemData = EmailData | SlackData | EventData | MeetingData | TodoData | CodeData | NoteData | ContactData | NotificationData;

export type CallKind = "approve_send" | "send_link" | "review_fix" | "approve_decline" | "accept" | "mark_done" | "custom";
/** What Freddai will do once you say OK. */
export interface MyCall { kind: CallKind; /** Primary button label: "Approve & send", "Send link", "Review fix"… */ label: string; summary: string }

export interface ContextRef { source: string; text: string }
/** What the host's bucket classifier did with one item (written during sync; its presence stops the item being re-sent). */
export interface ItemClassifier { model: string; at: number; bucketsRev: number | string; choice: string | null; /** 0..1 */ confidence: number; refused: boolean; /** Up to 5 most probable options, descending; `bucketId: null` ("Other") means no bucket fits. */ top?: { bucketId: string | null; name: string; p: number }[]; /** Whether the model saw the full email or only the snippet (body fetch failed). */ basis?: "body" | "snippet" }
export interface Reasoning { considered: string[]; chose: string; /** 0..1 fraction (0.88 = 88%). */ confidence: number; note?: string }

export type RunStatus = "running" | "paused" | "done" | "handed_off" | "skipped";
export type StepStatus = "done" | "paused" | "pending" | "failed" | "skipped";
export interface RunStep { order: number; label: string; /** "Gmail · LiveCase", "Rule", "Skill · sales-reply", "Linear", "Lucy", "Price sheet" */ tool?: string; status: StepStatus; at?: number; output?: string }
export interface Run { bucketId: string; status: RunStatus; startedAt: number; endedAt?: number; steps: RunStep[]; /** What happens after you approve. */ after?: string; outcome?: string; handedOffTo?: string }

export type DraftStatus = "waiting" | "approved" | "sent" | "discarded";
export interface Draft { channel: "email" | "slack"; from: string; to: string[]; cc?: string[]; subject?: string; body: string; attachments?: Attachment[]; status: DraftStatus; editedByYou?: boolean }

export interface Suggestion { text: string; /** 0..1 fraction (0.86 = 86%). */ confidence: number }
export interface AutoRun { text: string; /** 0..1 fraction (0.91 = 91%). */ confidence: number; undoable: boolean }

export interface Item {
  id: string;
  sourceId: string;
  externalId?: string;
  /** Provider thread id (Gmail threadId) when externalId is a message id. */
  externalThreadId?: string;
  /** Provider labels (Gmail labelIds) as read at triage time. */
  labels?: string[];
  type: ItemType;
  title: string;
  preview?: string;
  /** Equals the item's inbox (source) workspace when that inbox has one. */
  workspaceId: string;
  status: ItemStatus;
  lane: Lane;
  receivedAt: number;
  from?: Person;
  ownerBucketId?: string;
  /** Other buckets that matched but did not own the item. */
  alsoFits?: string[];
  /** 0..1 fraction (0.88 = 88%). Render as Math.round(c * 100) + "%". */
  confidence?: number;
  followThrough: boolean;
  pinned: boolean;
  snoozedUntil?: number;
  /** Set when a Scout snooze ended and the item came back to Need you. */
  resurfacedAt?: number;
  /** Why it stopped for you: a rule text or "low confidence (62%)". */
  stoppedFor?: string;
  myCall?: MyCall;
  context?: ContextRef[];
  /** What it read: "Gmail · LiveCase, Lucy, price sheet". */
  readFrom?: string[];
  reasoning?: Reasoning;
  /** Set by the host's bucket classifier for every item it looked at. Must survive load -> save. */
  classifier?: ItemClassifier;
  run?: Run;
  draft?: Draft;
  /** Overview line: "Can draft a reply · 86%". */
  suggestion?: Suggestion;
  /** Overview line: "Auto-ran: logged 3 issues · 95% · Undo". */
  autoRun?: AutoRun;
  /** Waiting on others: who and what, when to nudge. */
  waiting?: { on: string; what: string; nudgeAt?: number };
  data: ItemData;
  /** Freddai thread id for this item's chat, once started. */
  thread?: string;
  /** Freddai agent account (harness) that fetched or works on this item. */
  account?: string;
  timeline?: { at: number; label: string; detail?: string }[];
  isNew?: boolean;
  /** Host proposal (scout-automation) that last acted on this item; used for Undo. */
  proposalId?: string;
}

// ---------- Buckets ----------

export type Trigger = "new_message" | "call_ends" | "invite_arrives" | "any";
export type ConditionField = "from" | "to" | "sender" | "subject_body" | "source" | "attachment";
export type ConditionOp = "is" | "is_not" | "is_in" | "mentions" | "doesnt_mention" | "contains" | "doesnt_contain";
export interface Condition { id: string; field: ConditionField; op: ConditionOp; value: string }
export interface SkillCheck { skill: string; question: string }

export type StepKind = "read_thread" | "match_issue" | "label" | "draft_reply" | "send" | "file_ticket" | "archive" | "delete" | "forward" | "notify" | "add_crm" | "snooze" | "log" | "use_skill" | "custom" | "unsubscribe" | "create_task" | "update_note" | "feed" | "form_draft";
export interface BucketStep { id: string; kind: StepKind; label: string; detail?: string; /** "Gmail", "Linear", "Skill", "Lucy CRM" */ tool?: string; asksIfUnsure?: boolean; /** Default true. Disabled steps are skipped by the runner. */ enabled?: boolean; /** `use_skill` steps: name of the bucket-private skill (scout-skills/<bucketId>/<skillName>). */ skillName?: string; /** `update_note` steps: title of the note (default: the bucket name). */ noteTitle?: string; /** `update_note` steps: workspace the note belongs to (default: the bucket's workspace). */ noteWorkspaceId?: string; /** `use_skill` steps: model list, 0..3. First is the default, the rest are backups used when the earlier one's account runs low on usage. Absent/empty = activation account, normal level. */ models?: StepModel[]; /** `snooze` steps: when the item comes back. */ snoozeRule?: SnoozeRule; /** `snooze` steps with rule "at": epoch ms. */ snoozeAt?: number; /** `forward` steps: explicit email addresses the mail is forwarded to. */ recipients?: string[] }
export type SnoozeRule = "later_today" | "tomorrow_morning" | "next_week" | "at";
/** One model choice of a `use_skill` step (AgentSelection with the agent required). `model` is a `freddai-level:<level>` preset or a concrete model id. */
export interface StepModel { agent: string; model: string; effort: string; speed?: string }
/** A note kept up to date by an `update_note` bucket step (host: <root>/scout-notes/<noteId>.json, docs/scout-notes.md). */
export interface Note { id: string; title: string; bucketId: string; stepId: string; workspaceId?: string | null; markdown: string; updatedAt: number; /** Proposal id that last wrote it. */ updatedBy?: string; /** The `updatedAt` the user last saw. Unread = `updatedAt > (readAt ?? 0)`. */ readAt?: number; /** The agent thread bound to this notepad's chat (`scout_notes_set_thread`). */ threadId?: string }
/** One earlier version of a note, newest first (the host keeps the last 10). */
export interface NoteHistoryEntry { at: number; markdown: string; proposalId?: string }
/** Pattern Freddai detected in the inbox and proposes as a bucket. */
/** Snapshot of one matched email, kept so examples still show sender/subject/date for mail Scout has no item for (`gmail:<source>:<msgId>` ids). */
export interface MatchedSnapshot { id: string; from: string; subject: string; /** ISO timestamp. */ receivedAt: string; action?: string }
export interface BucketSuggestion { pattern: string; summary: string; matchedItemIds: string[]; /** Up to 50 matched emails (display only). */ matched?: MatchedSnapshot[]; /** ISO timestamp. */ detectedAt: string; windowDays: number; status: "pending" | "approved" | "dismissed" }
/** A past email from the Gmail archive, kept as a snapshot on a bucket only. It is never an Inflow item, so nothing can act on it. */
export interface ArchivedExample { messageId: string; threadId: string; account: string; from: string; subject: string; snippet: string; date: number; /** When the user added it. */ addedAt: number }
/** Inbox item ids the user marked as belonging (positive) or not belonging (negative) to the bucket. `archived` holds positive-only snapshots of archived mail. */
export interface BucketExamples { positive: string[]; negative: string[]; archived?: ArchivedExample[] }

export interface Bucket {
  id: string;
  name: string;
  /** Two-letter badge: "SU", "NL". */
  code: string;
  color?: string;
  description?: string;
  /** null = all workspaces. */
  workspaceId: string | null;
  enabled: boolean;
  /** Lower runs first; the first matching bucket owns the item. */
  priority: number;
  trigger: Trigger;
  sourceIds: string[];
  conditions: { match: "all" | "any"; rules: Condition[] };
  skillCheck?: SkillCheck;
  /** Skill used for tone and answers: "livecase-support". */
  skill?: string;
  steps: BucketStep[];
  stopIf: string[];
  followThrough: boolean;
  /** When on, the host leaves unread mail alone: notifications fire right away, but mailbox and feed steps wait until the provider reports the mail as read. Absent or false = act immediately. Scout never marks mail as read itself. */
  onlyAfterRead?: boolean;
  createdAt: number;
  updatedAt: number;
  /** Proposed by Freddai, not yet accepted. */
  suggested?: boolean;
  /** Details of the suggestion while `suggested` is true; kept after approval/dismissal. */
  suggestion?: BucketSuggestion;
  /** Items the user marked for this bucket. An id is never in both lists. */
  examples?: BucketExamples;
  /** Human summary shown on the detail page. */
  catches?: { summary?: string; from?: string; to?: string; looksFor?: string; skips?: string };
  resultsGo?: { tickets?: string; summary?: string };
  /** "WHEN newsletter or promo" / "DO unsubscribe if unread 30 days, else archive". */
  whenText?: string;
  doText?: string;
}

export interface RuleLearned { id: string; bucketId: string; whenText: string; thenText: string; fromItemId?: string; learnedFrom?: string; createdAt: number; undone: boolean }

// ---------- Inflow checks ----------

export type Decision = "approve" | "edit" | "ignore" | "not_now" | "suggest_automation";
export interface InflowCheck {
  id: string;
  startedAt: number;
  finishedAt?: number;
  /** Start of the window: "since your last look at 11:40 PM". */
  since: number;
  counts: { in: number; sorted: number; handled: number; waiting: number; toCheck: number; workspaces: number; buckets: number; sources: number };
  decisions: { itemId: string; action: Decision; at: number }[];
  rulesLearned: string[];
  timeSavedMinutes?: number;
  nextCheckAt?: number;
}

// ---------- Files ----------

/** A bucket the triage run proposes for a group of 3+ similar uncaught items. store.ts merges it into the buckets as `sug-<hash(name)>` (suggested, pending). */
export interface SuggestedBucket { name: string; code: string; summary: string; why: string; /** "any" = a mail matching one rule joins (alternative phrases/senders); "all" = every rule must match. Parser defaults to "any" for 2+ rules. */ match: "all" | "any"; conditions: Condition[]; steps: BucketStep[]; matchedItemIds: string[] }
export interface ItemsFile { version: 3; generated: number; lastSyncedAt?: number; sources: Source[]; workspaces: Workspace[]; items: Item[]; /** Identities the triage run could not read, with the exact tool error. */ unreadable?: Array<{ sourceId: string; error: string }>; /** At most 5, written by the triage run. */ suggestedBuckets?: SuggestedBucket[] }
/** User choices on a source that a triage run must not overwrite. `workspaceId: ""` means cleared. */
export interface SourcePref { paused?: boolean; removed?: boolean; added?: boolean; workspaceId?: string; projectId?: string; nickname?: string }
export interface SourcePrefsFile { version: 1; sources: Record<string, SourcePref> }
/** Scout settings, kept in scout-buckets.json (there is no separate settings file). */
export interface ScoutSettings { suggestionModel?: string; /** OpenRouter model slug for Scout's agent threads; wins over suggestionModel. */ openrouterModel?: string; /** Hosted decision model (e.g. typesafe/jev-1.14) that sorts new unsorted emails into buckets during sync; empty or unset turns it off. */ classifierModel?: string; /** ms epoch of the last "Find suggestions" run. */ suggestLastRunAt?: number }
export interface BucketsFile { version: 2; buckets: Bucket[]; rulesLearned: RuleLearned[]; settings?: ScoutSettings }
export interface ChecksFile { version: 1; checks: InflowCheck[] }

export const SCOUT_FILES = { items: "scout-inbox.json", buckets: "scout-buckets.json", checks: "scout-checks.json", sources: "scout-sources.json", prefs: "scout-source-prefs.json" } as const;
export type ScoutFileName = (typeof SCOUT_FILES)[keyof typeof SCOUT_FILES];

/** Everything the pane renders from. */
export interface ScoutState { items: ItemsFile; buckets: BucketsFile; checks: ChecksFile; /** True when the data is the built-in fixture, not the user's files. */ sample: boolean; /** True when the host has no inbox file yet (a fresh Scout with no data): the import card is offered only then. */ inboxMissing?: boolean; /** Inbox items that failed validation on load and were left out (the file's other data still loaded). */ skipped?: { index: number; id?: string; message: string; raw: unknown }[] }

/** View routing inside the pane. */
export type ScoutView =
  | { kind: "overview" }
  /** The inflow: the check as a Gmail-style inbox list. The old classic check view ("inflow", "inflow_opening") is gone; see normalizeView. */
  | { kind: "inflow_inbox"; /** Open the in-page Suggestions panel (where the old Suggestions section links land). */ suggestions?: boolean }
  | { kind: "all_clear"; checkId: string }
  /** The Rules page (replaces the old Buckets list, detail and editor). `id` = selected bucket; `fromItemId` = a new bucket started from that item. */
  | { kind: "rules"; id?: string; fromItemId?: string }
  | { kind: "sources" }
  /** Settings-only: hosted and local model choices. Never reachable from the normal Scout window, so normalizeView does not accept it. */
  | { kind: "models" }
  /** Threads Scout's automation started (runs and skills); they are hidden from the general thread lists. */
  | { kind: "conversations" }
  /** The Feed: auto-archived mail as a scrollable timeline of summaries. */
  | { kind: "feed" };

/** Maps a view from outside (a prop, a stored value) to a live one: the removed classic inflow kinds land on the inbox view, anything unknown on undefined (caller picks its default). */
export function normalizeView(v: { kind: string } | undefined): ScoutView | undefined {
  if (!v) return undefined;
  switch (v.kind) {
    case "inflow": case "inflow_opening": return { kind: "inflow_inbox" };
    // Suggestions is a panel inside the Inflow page now, not a section.
    case "suggestions": return { kind: "inflow_inbox", suggestions: true };
    case "overview": case "inflow_inbox": case "all_clear": case "rules": case "sources": case "conversations": case "feed": return v as ScoutView;
    default: return undefined;
  }
}

/** Context the item panel is opened with. */
export interface ItemPanelContext { itemId: string; /** Ordered ids for Previous / Next in the inflow check. */ queue?: string[] }
