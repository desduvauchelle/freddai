import { describe, expect, it } from "vitest";
import { isHiddenBoardThread, boardScheduleIds, boardThreadsNeedingYou } from "./BoardThreads";
import { listableSnapshot, type CompanionSnapshot } from "../mobile/companion";
import { makeBoard } from "./boards-test-utils";

const board = makeBoard({
  refresh: { instructions: "x", project: "proj", cron: null, timezone: null, scheduleId: "sched-1", lastReportAt: null, error: null, unattended: false },
  threads: [{ id: "waiting-by-board", title: "t", status: "running", updated: 1, needsYou: true }],
});
const schedules = boardScheduleIds([board, makeBoard({ id: "p2" })]);
const needsYou = boardThreadsNeedingYou([board]);

describe("board refresh thread hiding", () => {
  it("collects only real schedule ids and needs-you thread ids", () => {
    expect([...schedules]).toEqual(["sched-1"]);
    expect([...needsYou]).toEqual(["waiting-by-board"]);
  });
  it("hides a healthy board run, keeps chats, other schedules, and runs that need the user or failed", () => {
    expect(isHiddenBoardThread({ id: "a", status: "done", schedule_id: "sched-1" }, schedules, needsYou)).toBe(true);
    expect(isHiddenBoardThread({ id: "a", status: "done", schedule_id: "other" }, schedules, needsYou)).toBe(false);
    expect(isHiddenBoardThread({ id: "a", status: "done", schedule_id: null }, schedules, needsYou)).toBe(false);
    expect(isHiddenBoardThread({ id: "a", status: "failed", schedule_id: "sched-1" }, schedules, needsYou)).toBe(false);
    expect(isHiddenBoardThread({ id: "a", status: "waiting", schedule_id: "sched-1" }, schedules, needsYou)).toBe(false);
    expect(isHiddenBoardThread({ id: "a", status: "running", schedule_id: "sched-1", pending: {} }, schedules, needsYou)).toBe(false);
    expect(isHiddenBoardThread({ id: "waiting-by-board", status: "running", schedule_id: "sched-1" }, schedules, needsYou)).toBe(false);
  });
  it("matches refresh runs by schedule id, so threads titled with the old \"Refresh page: \" prefix stay hidden like \"Refresh board: \" ones", () => {
    for (const title of ["Refresh page: Pipeline", "Refresh board: Pipeline"]) {
      expect(isHiddenBoardThread({ id: "a", status: "done", schedule_id: "sched-1", title } as never, schedules, needsYou)).toBe(true);
    }
  });
  it("drops board runs from the phone's listable snapshot but keeps the raw snapshot able to open them", () => {
    const thread = (id: string, over = {}) => ({ id, project: "p", title: id, status: "done", updated: 1, messages: [], canReply: false, queued: 0, error: null, ...over });
    const raw = { projects: [{ id: "p", name: "P" }], threads: [thread("chat"), thread("run", { schedule_id: "sched-1" }), thread("stuck", { schedule_id: "sched-1", status: "waiting" })] } as unknown as CompanionSnapshot;
    expect(listableSnapshot(raw, { schedules, needsYou }).threads.map(t => t.id)).toEqual(["chat", "stuck"]);
    expect(listableSnapshot(raw).threads.map(t => t.id)).toEqual(["chat", "run", "stuck"]);
    expect(raw.threads.map(t => t.id)).toContain("run");
  });
});
