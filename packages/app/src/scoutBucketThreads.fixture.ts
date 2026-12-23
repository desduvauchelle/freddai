// Synthetic data only: no real schedule ids, accounts or paths. Used by the classifier, desktop, phone and browser tests.
import type { BucketScheduleLike } from "./scoutBucketThreads";

export const BUCKET_ID = "bkt-1000000000001";
export const BUCKET_SCHEDULE_ID = "sched-bucket-poll";
export const OTHER_SCHEDULE_ID = "sched-weekly-digest";

export const FIXTURE_SCHEDULES: (BucketScheduleLike & { name: string })[] = [
  { id: BUCKET_SCHEDULE_ID, name: "Check demo requests", prompt: `Every run: read ${"/data/scout-v6/scout-skills/" + BUCKET_ID}/ask-for-demo/SKILL.md and follow it. Reply "No important updates." if nothing needs me.` },
  { id: OTHER_SCHEDULE_ID, name: "Weekly digest", prompt: "Summarise last week's merged pull requests." },
];

export type FixtureThread = {
  id: string; project: string; title: string; status: string; updated: number; messages: never[]; canReply: boolean; queued: number; error: string | null;
  pending: unknown; schedule_id?: string; origin?: { kind: string } | null;
  summary: { message_count: number; user_message_count: number; first_user_text: string | null; last_assistant_text: string | null; last_message_at: number | null };
};

let clock = 10_000;
function make(id: string, title: string, over: Partial<FixtureThread> & { text?: string | null; userMessages?: number }): FixtureThread {
  const { text = null, userMessages = 1, ...rest } = over;
  return {
    id, project: "p1", title, status: "done", updated: clock++, messages: [], canReply: true, queued: 0, error: null, pending: null, origin: null,
    summary: { message_count: 1 + userMessages, user_message_count: userMessages, first_user_text: "poll", last_assistant_text: text, last_message_at: clock },
    ...rest,
  };
}
const pendingApproval = { request_id: "r1", request: { subtype: "can_use_tool", tool_name: "Bash", input: {} } };

/** 50 quiet polls, plus the cases the dashboard must still show or hide. `visible` lists the ids that must stay listed. */
export function dashboardFixture() {
  clock = 10_000;
  const quiet = Array.from({ length: 50 }, (_, i) => make(`quiet-${i}`, "Check demo requests", { schedule_id: BUCKET_SCHEDULE_ID, origin: { kind: "schedule" }, text: "No important updates." }));
  const extra = [
    make("running", "Check demo requests", { schedule_id: BUCKET_SCHEDULE_ID, origin: { kind: "schedule" }, status: "running" }),
    make("waiting", "Check demo requests", { schedule_id: BUCKET_SCHEDULE_ID, origin: { kind: "schedule" }, status: "waiting", pending: pendingApproval }),
    make("failed", "Check demo requests", { schedule_id: BUCKET_SCHEDULE_ID, origin: { kind: "schedule" }, status: "failed", error: "boom" }),
    make("report", "Check demo requests", { schedule_id: BUCKET_SCHEDULE_ID, origin: { kind: "schedule" }, text: "Created a draft reply to Dana about the demo." }),
    make("manual-1", "Fix the login bug", { text: "Done." }), make("manual-2", "Plan the launch", { text: "Here is the plan." }), make("manual-3", "Chat", { text: "No important updates." }),
    make("other-schedule", "Weekly digest", { schedule_id: OTHER_SCHEDULE_ID, origin: { kind: "schedule" }, text: "No important updates." }),
    make("scout-waiting", "Scout skill", { origin: { kind: "scout_skill" }, status: "waiting", pending: pendingApproval }),
    make("scout-done", "Scout skill finished", { origin: { kind: "scout_skill" }, text: "Done." }),
  ];
  const visible = ["waiting", "failed", "report", "manual-1", "manual-2", "manual-3", "other-schedule", "scout-waiting"];
  return { threads: [...quiet, ...extra], visible, hidden: [...quiet.map(t => t.id), "running", "scout-done"] };
}
