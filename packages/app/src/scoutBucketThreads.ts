import { isLegacyScoutThread } from "./legacyScoutThreads";

/**
 * Dashboard visibility for threads that Scout's automation produces:
 *  - `scout`: threads started by Scout itself (origin `scout_run` / `scout_skill`);
 *  - `bucket_schedule`: threads of a user-level cron schedule whose prompt points at a Scout bucket skill file
 *    (a poll that runs every few minutes and almost always ends with "No important updates.").
 * Display filtering only: nothing is deleted or archived, and every thread stays reachable by link / `openThread`.
 */

/** The shape of a schedule this module needs: its id and prompt text. */
export type BucketScheduleLike = { id: string; prompt?: string | null };
export type BucketScheduleSource = readonly BucketScheduleLike[] | undefined | null;

/** The fields of a desktop `Session` / phone `CompanionThread` this module reads. */
export type AutomationThreadLike = {
  id: string;
  status?: string;
  origin?: { kind?: string | null } | string | null;
  schedule_id?: string | null;
  scheduleId?: string | null;
  pending?: unknown;
  error?: string | null;
  dismissed_error?: string | null;
  summary?: { last_assistant_text?: string | null; user_message_count?: number | null } | null;
  messages?: readonly { role: string; text: string; origin?: string }[] | null;
};

export type AutomaticThread = { kind: "scout" } | { kind: "bucket_schedule"; bucketId: string };

const BUCKET_SKILL_PATH = /scout-skills\/(bkt-\d+)\//;
const QUIET_RESULT = /^no important updates\.?$/i;

/** The Scout bucket id a schedule polls for: its prompt names `.../scout-skills/bkt-<n>/<skill>/SKILL.md`. Null for every other schedule. */
export function scoutBucketIdOfSchedule(schedule: BucketScheduleLike | null | undefined): string | null {
  return schedule?.prompt ? BUCKET_SKILL_PATH.exec(schedule.prompt)?.[1] ?? null : null;
}

const indexes = new WeakMap<object, ReadonlyMap<string, string>>();
/** schedule id -> bucket id for the schedules that poll a bucket. Cached per array identity (memoised arrays index once). */
export function bucketScheduleIndex(schedules: BucketScheduleSource): ReadonlyMap<string, string> {
  if (!schedules?.length) return new Map();
  let index = indexes.get(schedules);
  if (!index) {
    const built = new Map<string, string>();
    for (const s of schedules) { const bucket = scoutBucketIdOfSchedule(s); if (bucket) built.set(s.id, bucket); }
    index = built;
    indexes.set(schedules, index);
  }
  return index;
}

export function automaticBucketThread(thread: AutomationThreadLike, schedules: BucketScheduleSource): AutomaticThread | null {
  if (isLegacyScoutThread(thread)) return { kind: "scout" };
  const sid = thread.schedule_id ?? thread.scheduleId;
  const bucketId = sid ? bucketScheduleIndex(schedules).get(sid) : undefined;
  return bucketId ? { kind: "bucket_schedule", bucketId } : null;
}

/**
 * The thread is waiting for the user, has a pending approval, failed (a dismissed failure becomes `done`), or a board
 * refresh flagged it (`needsYou`). Shared by board-thread hiding and automation-thread hiding.
 */
export function threadNeedsAttention(thread: Pick<AutomationThreadLike, "id" | "status" | "pending">, needsYou: ReadonlySet<string> = new Set()): boolean {
  return needsYou.has(thread.id) || thread.status === "failed" || thread.status === "waiting" || thread.status === "attention" || !!thread.pending;
}

/** The thread's final assistant text: the host summary, else the last assistant message when the transcript is loaded. Null = unknown. */
function finalText(thread: AutomationThreadLike): string | null {
  if (thread.summary) return thread.summary.last_assistant_text ?? "";
  if (thread.messages?.length) return [...thread.messages].reverse().find(m => m.role === "assistant")?.text ?? "";
  return null;
}

/** The final assistant text is exactly "No important updates." (case-insensitive, trailing period optional). */
export function isQuietResult(thread: AutomationThreadLike): boolean {
  return QUIET_RESULT.test((finalText(thread) ?? "").trim());
}

/** The user wrote more than the schedule's own prompt. Null when the thread carries no user-message count (summary or loaded messages). */
export function hasUserFollowUp(thread: AutomationThreadLike): boolean | null {
  const count = thread.summary?.user_message_count;
  if (typeof count === "number") return count > 1;
  if (thread.messages?.length) return thread.messages.filter(m => m.role === "user" && m.origin !== "host").length > 1;
  return null;
}

const isRunning = (thread: AutomationThreadLike) => thread.status === "starting" || thread.status === "running";

/**
 * True when the thread must stay out of the dashboard lists (desktop Recent / project lists, phone dashboard and lists).
 *  - Scout-origin threads: hidden unless they need attention.
 *  - Bucket poll threads: hidden while running and after a quiet finish; shown when they need attention, finished with a
 *    real (non-quiet) report, or the user sent a follow-up.
 *  - Everything else: never hidden here.
 */
export function hiddenFromDashboard(thread: AutomationThreadLike, schedules: BucketScheduleSource, needsYou?: ReadonlySet<string>): boolean {
  const automatic = automaticBucketThread(thread, schedules);
  if (!automatic) return false;
  if (threadNeedsAttention(thread, needsYou)) return false;
  if (automatic.kind === "scout") return true;
  if (hasUserFollowUp(thread) === true) return false;
  if (isRunning(thread)) return true;
  if (thread.status === "interrupted") return false; // stopped mid-run: the user may want to resume it
  const text = finalText(thread);
  if (text === null) return false; // no summary and no transcript: unknown, so show it rather than hide a possible report
  return text.trim() === "" || isQuietResult(thread);
}

/** Only the Scout-origin half of `hiddenFromDashboard`: for search, pings and approvals, which never hid bucket poll threads. */
export function isHiddenScoutThread(thread: AutomationThreadLike, schedules: BucketScheduleSource): boolean {
  return isLegacyScoutThread(thread) && hiddenFromDashboard(thread, schedules);
}
