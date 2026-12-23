import { describe, expect, it } from "vitest";
import { automaticBucketThread, bucketScheduleIndex, hasUserFollowUp, hiddenFromDashboard, isHiddenScoutThread, isQuietResult, scoutBucketIdOfSchedule, threadNeedsAttention } from "./scoutBucketThreads";
import { BUCKET_ID, BUCKET_SCHEDULE_ID, dashboardFixture, FIXTURE_SCHEDULES, OTHER_SCHEDULE_ID } from "./scoutBucketThreads.fixture";
import { selectRecentThreads } from "./recentThreads";

const poll = (extra: object = {}) => ({ id: "t", status: "done", origin: { kind: "schedule" }, schedule_id: BUCKET_SCHEDULE_ID, summary: { last_assistant_text: "No important updates.", user_message_count: 1 }, ...extra });

describe("scoutBucketIdOfSchedule", () => {
  it("finds the bucket in a skill path inside the prompt", () => {
    expect(scoutBucketIdOfSchedule(FIXTURE_SCHEDULES[0])).toBe(BUCKET_ID);
    expect(scoutBucketIdOfSchedule({ id: "x", prompt: "see /a/scout-skills/bkt-42/some-skill/SKILL.md" })).toBe("bkt-42");
  });
  it("leaves other schedules alone", () => {
    expect(scoutBucketIdOfSchedule(FIXTURE_SCHEDULES[1])).toBeNull();
    expect(scoutBucketIdOfSchedule({ id: "x", prompt: "mentions bkt-42 but no skill path" })).toBeNull();
    expect(scoutBucketIdOfSchedule({ id: "x", prompt: "/scout-skills/notes/x/SKILL.md" })).toBeNull();
    expect(scoutBucketIdOfSchedule({ id: "x" })).toBeNull();
    expect(scoutBucketIdOfSchedule(undefined)).toBeNull();
  });
  it("indexes only the bucket schedules", () => {
    expect([...bucketScheduleIndex(FIXTURE_SCHEDULES)]).toEqual([[BUCKET_SCHEDULE_ID, BUCKET_ID]]);
    expect(bucketScheduleIndex(undefined).size).toBe(0);
  });
});

describe("automaticBucketThread", () => {
  it("classifies scout origins, bucket schedules and nothing else", () => {
    expect(automaticBucketThread({ id: "a", origin: { kind: "scout_run" } }, [])).toEqual({ kind: "scout" });
    expect(automaticBucketThread({ id: "a", origin: "scout_skill" }, undefined)).toEqual({ kind: "scout" });
    expect(automaticBucketThread(poll(), FIXTURE_SCHEDULES)).toEqual({ kind: "bucket_schedule", bucketId: BUCKET_ID });
    expect(automaticBucketThread({ id: "a", schedule_id: BUCKET_SCHEDULE_ID }, FIXTURE_SCHEDULES)).toEqual({ kind: "bucket_schedule", bucketId: BUCKET_ID });
    expect(automaticBucketThread(poll({ schedule_id: OTHER_SCHEDULE_ID }), FIXTURE_SCHEDULES)).toBeNull();
    expect(automaticBucketThread(poll(), [])).toBeNull();
    expect(automaticBucketThread({ id: "a" }, FIXTURE_SCHEDULES)).toBeNull();
  });
});

describe("threadNeedsAttention", () => {
  it("is true for waiting, attention, failed, a pending approval or a board-flagged id", () => {
    for (const status of ["waiting", "attention", "failed"]) expect(threadNeedsAttention({ id: "a", status })).toBe(true);
    expect(threadNeedsAttention({ id: "a", status: "running", pending: { request_id: "r" } })).toBe(true);
    expect(threadNeedsAttention({ id: "a", status: "done" }, new Set(["a"]))).toBe(true);
  });
  it("is false for running and finished threads (a dismissed failure is done)", () => {
    expect(threadNeedsAttention({ id: "a", status: "running" })).toBe(false);
    expect(threadNeedsAttention({ id: "a", status: "done", pending: null })).toBe(false);
  });
});

describe("isQuietResult / hasUserFollowUp", () => {
  it("matches the quiet text loosely and nothing longer", () => {
    for (const text of ["No important updates.", " no important updates ", "NO IMPORTANT UPDATES.\n"]) expect(isQuietResult({ id: "a", summary: { last_assistant_text: text } })).toBe(true);
    for (const text of ["No important updates. Also, a draft was created.", "Nothing", "", null]) expect(isQuietResult({ id: "a", summary: { last_assistant_text: text } })).toBe(false);
  });
  it("falls back to the last assistant message of a loaded transcript", () => {
    expect(isQuietResult({ id: "a", messages: [{ role: "user", text: "go" }, { role: "assistant", text: "No important updates." }] })).toBe(true);
  });
  it("counts user messages beyond the first, from the summary or a loaded transcript, else unknown", () => {
    expect(hasUserFollowUp({ id: "a", summary: { user_message_count: 2 } })).toBe(true);
    expect(hasUserFollowUp({ id: "a", summary: { user_message_count: 1 } })).toBe(false);
    expect(hasUserFollowUp({ id: "a", messages: [{ role: "user", text: "a" }, { role: "user", text: "b" }] })).toBe(true);
    expect(hasUserFollowUp({ id: "a", messages: [{ role: "user", text: "a" }, { role: "user", text: "b", origin: "host" }] })).toBe(false);
    expect(hasUserFollowUp({ id: "a" })).toBeNull();
  });
});

describe("hiddenFromDashboard", () => {
  const hide = (t: object) => hiddenFromDashboard(t as never, FIXTURE_SCHEDULES);
  it("hides a quiet finished bucket poll and a running one", () => {
    expect(hide(poll())).toBe(true);
    expect(hide(poll({ status: "running" }))).toBe(true);
    expect(hide(poll({ summary: { last_assistant_text: "", user_message_count: 1 } }))).toBe(true);
  });
  it("shows polls that need attention, report something, or got a follow-up", () => {
    expect(hide(poll({ status: "waiting" }))).toBe(false);
    expect(hide(poll({ status: "failed", error: "x" }))).toBe(false);
    expect(hide(poll({ pending: { request_id: "r" } }))).toBe(false);
    expect(hide(poll({ summary: { last_assistant_text: "Drafted a reply for Dana.", user_message_count: 1 } }))).toBe(false);
    expect(hide(poll({ summary: { last_assistant_text: "No important updates.", user_message_count: 2 } }))).toBe(false);
    expect(hide(poll({ status: "interrupted", summary: { last_assistant_text: "", user_message_count: 1 } }))).toBe(false);
  });
  it("shows a poll whose final text is unknown instead of hiding a possible report", () => {
    expect(hide({ id: "t", status: "done", schedule_id: BUCKET_SCHEDULE_ID })).toBe(false);
  });
  it("hides Scout threads unless they need attention", () => {
    expect(hide({ id: "s", status: "done", origin: { kind: "scout_run" } })).toBe(true);
    expect(hide({ id: "s", status: "running", origin: { kind: "scout_skill" } })).toBe(true);
    expect(hide({ id: "s", status: "waiting", origin: { kind: "scout_skill" }, pending: { request_id: "r" } })).toBe(false);
    expect(hide({ id: "s", status: "failed", origin: { kind: "scout_run" } })).toBe(false);
    expect(isHiddenScoutThread({ id: "s", status: "done", origin: { kind: "scout_run" } }, [])).toBe(true);
    expect(isHiddenScoutThread(poll(), FIXTURE_SCHEDULES)).toBe(false);
  });
  it("never touches manual threads or other schedules, with or without schedules", () => {
    expect(hide({ id: "m", status: "done", summary: { last_assistant_text: "No important updates." } })).toBe(false);
    expect(hide(poll({ schedule_id: OTHER_SCHEDULE_ID }))).toBe(false);
    expect(hiddenFromDashboard(poll() as never, undefined)).toBe(false);
  });
});

describe("dashboard filtering (desktop selector)", () => {
  it("lists exactly the threads that matter and removes nothing from the underlying list", () => {
    const { threads, visible } = dashboardFixture();
    const before = [...threads];
    const shown = threads.filter(t => !hiddenFromDashboard(t as never, FIXTURE_SCHEDULES));
    expect(shown.map(t => t.id).sort()).toEqual([...visible].sort());
    const recent = selectRecentThreads(shown as never, 0, { initial: 100, step: 10 });
    expect(recent.threads.map(t => t.id).sort()).toEqual([...visible].sort());
    expect(threads).toEqual(before);
    expect(threads).toHaveLength(60);
  });
});
