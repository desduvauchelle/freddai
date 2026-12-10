import { describe, expect, it } from "vitest";
import type { Schedule } from "../types";
import { buildChiefBoard, buildManagerBoard, agoLabel, type ManagerThread, type ManagerTodo } from "./buildManagerBoard";

const NOW = Date.UTC(2026, 11, 6, 12, 0, 0);
const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR;
const project = { id: "p1", name: "Site", color: "#3b82f6" };
const thread = (id: string, status: string, ago: number, extra: Partial<ManagerThread> = {}): ManagerThread => ({ id, title: `T ${id}`, status, updated: NOW - ago, project: "p1", ...extra });
const todo = (id: string, status: string, ago: number, extra: Partial<ManagerTodo> = {}): ManagerTodo =>
  ({ id, title: `Todo ${id}`, description: null, status: status as ManagerTodo["status"], owner: "commander", thread: null, project: "p1", updated_at: new Date(NOW - ago).toISOString(), ...extra });
const schedule = (id: string, extra: Partial<Schedule> = {}): Schedule => ({
  id, name: `S ${id}`, project: "p1", account: "a", routing: "fixed", cron: "0 9 * * 1", timezone: "UTC", prompt: "", enabled: true,
  options: {} as Schedule["options"], next_due: NOW + 2 * DAY, runs: [], ...extra,
});
const build = (o: Partial<Parameters<typeof buildManagerBoard>[0]> = {}) => buildManagerBoard({ project, threads: [], schedules: [], now: NOW, ...o });
const ids = (b: ReturnType<typeof build>, section: string) => b.items.filter(i => i.section === section).map(i => i.id);

describe("buildManagerBoard", () => {
  it("empty project is quiet with no invented items", () => {
    const b = build();
    expect(b).toMatchObject({ summary: "All quiet.", items: [], recurring: [], watch: [], chat: [], watchLabel: "Watching", project: { name: "Site", color: "#3b82f6" } });
  });

  it("shows one Needs you row for review to-dos that share a thread, listing the other title as Also", () => {
    const b = build({ todos: [todo("auto", "needs_review", 2 * MIN, { owner: "thread", thread: "s1", title: "Raw prompt text" }), todo("cur", "needs_review", MIN, { thread: "s1", title: "Review the fix" }), todo("solo", "needs_review", 3 * MIN)] });
    expect(ids(b, "needs_you")).toEqual(["todo:cur", "todo:solo"]);
    expect(b.items.find(i => i.id === "todo:cur")?.detail).toBe("Also: Raw prompt text");
    expect(b.summary).toBe("2 need you.");
  });

  it("puts pending approvals, failed threads and needs_review todos under Needs you", () => {
    const b = build({ threads: [thread("a", "waiting", MIN, { pending: { kind: "x" } }), thread("f", "failed", 2 * MIN, { error: "boom" })], todos: [todo("r", "needs_review", 3 * MIN)] });
    expect(ids(b, "needs_you")).toEqual(["thread:a", "thread:f", "todo:r"]);
    expect(b.items.find(i => i.id === "thread:f")).toMatchObject({ severity: "high", detail: "boom", threadId: "f" });
    expect(b.items.find(i => i.id === "thread:a")?.detail).toBe("Waiting for your approval");
    expect(b.items.find(i => i.id === "thread:a")?.severity).toBeUndefined();
    expect(b.items.find(i => i.id === "todo:r")?.severity).toBeUndefined();
  });

  it("a running thread with a pending approval is Needs you, not In progress", () => {
    const b = build({ threads: [thread("a", "running", MIN, { pending: {} })] });
    expect(ids(b, "needs_you")).toEqual(["thread:a"]);
    expect(ids(b, "in_progress")).toEqual([]);
  });

  it("puts starting/running threads and in_progress todos under In progress", () => {
    const b = build({ threads: [thread("s", "starting", MIN), thread("r", "running", 2 * MIN)], todos: [todo("i", "in_progress", 3 * MIN)] });
    expect(ids(b, "in_progress")).toEqual(["thread:s", "thread:r", "todo:i"]);
  });

  it("puts open todos under Next", () => {
    const b = build({ todos: [todo("o", "open", HOUR), todo("d", "dropped", HOUR)] });
    expect(ids(b, "next")).toEqual(["todo:o"]);
    expect(b.items).toHaveLength(1);
  });

  it("keeps only done work from the last 7 days, newest first", () => {
    const b = build({ threads: [thread("old", "done", 8 * DAY), thread("a", "done", 2 * DAY), thread("b", "done", HOUR)], todos: [todo("t", "done", DAY), todo("oldt", "done", 9 * DAY)] });
    expect(ids(b, "done")).toEqual(["thread:b", "todo:t", "thread:a"]);
    expect(b.summary).toBe("3 done this week.");
  });

  it("shows the review status for an in-progress to-do awaiting Master Chief's check", () => {
    const b = build({ todos: [todo("r", "in_progress", MIN, { review_requested_at: new Date(NOW).toISOString(), description: "old description" }), todo("n", "in_progress", MIN)] });
    expect(b.items.find(i => i.id === "todo:r")?.detail).toBe("Master Chief is checking the result");
    expect(b.items.find(i => i.id === "todo:n")?.detail).toBeUndefined();
  });

  it("done to-dos show the completion note; only auto-accepted ones are marked as checked by Master Chief", () => {
    const b = build({ todos: [
      todo("a", "done", MIN, { completion_note: "Merged and deployed", auto_accepted: true, completion_basis: "verified" }),
      todo("u", "done", 2 * MIN, { completion_note: "I confirmed it", auto_accepted: false, completion_basis: "user_confirmed" }),
    ] });
    const a = b.items.find(i => i.id === "todo:a")!, u = b.items.find(i => i.id === "todo:u")!;
    expect(a).toMatchObject({ detail: "Merged and deployed", checkedByChief: true });
    expect(u.detail).toBe("I confirmed it");
    expect(u.checkedByChief).toBeUndefined();
  });

  it("excludes archived and deleted threads and other projects", () => {
    const b = build({ threads: [thread("x", "running", MIN, { archived: true }), thread("y", "archived", MIN), thread("z", "running", MIN, { deleted_at: 1 }), thread("o", "running", MIN, { project: "other" })] });
    expect(b.items).toEqual([]);
  });

  it("maps schedules to recurring with ok / attention / paused", () => {
    const b = build({ schedules: [
      schedule("ok", { runs: [{ id: "r", due: NOW - HOUR, state: "started", session: "s", reason: null }] }),
      schedule("bad", { runs: [{ id: "r", due: NOW - HOUR, state: "failed", session: null, reason: null, note: "no account" }] }),
      schedule("off", { enabled: false }),
      schedule("other", { project: "p2" }),
    ] });
    expect(b.recurring.map(r => [r.id, r.status])).toEqual([["ok", "ok"], ["bad", "attention"], ["off", "paused"]]);
    expect(b.recurring[0]).toMatchObject({ title: "S ok", next: "in 2 days", lastResult: "Last run: started" });
    expect(b.recurring[1].lastResult).toBe("Last run: failed, no account");
    expect(b.recurring[0].cadence).toContain("Mon");
  });

  it("summarizes counts", () => {
    const b = build({ threads: [thread("a", "waiting", MIN, { pending: {} }), thread("b", "waiting", MIN, { pending: {} }), thread("c", "running", MIN), thread("d", "done", MIN)] });
    expect(b.summary).toBe("2 need you, 1 running, 1 done this week.");
    expect(build({ threads: [thread("a", "failed", MIN)] }).summary).toBe("1 needs you.");
  });

  it("todo items carry their thread and a To-do source; thread items have no source", () => {
    const b = build({ todos: [todo("o", "open", MIN, { thread: "th", owner: "me", description: "desc" })], threads: [thread("r", "running", MIN)] });
    expect(b.items.find(i => i.id === "todo:o")).toMatchObject({ threadId: "th", source: "To-do", detail: "desc" });
    expect(b.items.find(i => i.id === "thread:r")?.source).toBeUndefined();
  });

  it("live is true only while an agent is actually working", () => {
    const b = build({
      threads: [thread("r", "running", MIN), thread("s", "starting", MIN), thread("w", "waiting", MIN), thread("x", "running", MIN)],
      todos: [todo("a", "in_progress", MIN, { thread: "x" }), todo("b", "in_progress", MIN, { thread: "w" }), todo("c", "in_progress", MIN), todo("d", "in_progress", MIN, { thread: "gone" })],
    });
    const live = (id: string) => b.items.find(i => i.id === id)?.live;
    expect([live("thread:r"), live("thread:s"), live("thread:w")]).toEqual([true, true, false]);
    expect([live("todo:a"), live("todo:b"), live("todo:c"), live("todo:d")]).toEqual([true, false, false, false]);
  });

  it("only failed threads get a severity", () => {
    const b = build({ threads: [thread("f", "failed", MIN), thread("r", "running", MIN), thread("d", "done", MIN)], todos: [todo("t", "in_progress", MIN)] });
    expect(b.items.filter(i => i.severity).map(i => [i.id, i.severity])).toEqual([["thread:f", "high"]]);
  });

  it("agoLabel", () => {
    expect([agoLabel(NOW, NOW), agoLabel(NOW - 5 * MIN, NOW), agoLabel(NOW - 3 * HOUR, NOW), agoLabel(NOW - 2 * DAY, NOW)]).toEqual(["now", "5m ago", "3h ago", "2d ago"]);
  });
});

describe("buildChiefBoard", () => {
  const p2 = { id: "p2", name: "App", color: "#f00" };
  const board = (o: Partial<Parameters<typeof buildChiefBoard>[0]> = {}) => buildChiefBoard({ projects: [project], threads: [], schedules: [], now: NOW, ...o });
  const rowIds = (rows: { id: string }[]) => rows.map(r => r.id);

  it("manager scope: only the managed project, no chips, needs-you items absent", () => {
    const b = board({
      threads: [thread("run", "running", MIN), thread("wait", "waiting", MIN, { pending: {} }), thread("fail", "failed", MIN), thread("other", "running", MIN, { project: "p2" })],
      todos: [todo("o", "open", HOUR), todo("r", "needs_review", HOUR), todo("x", "open", HOUR, { project: "p2" }), todo("n", "open", HOUR, { project: null })],
      schedules: [schedule("s1"), schedule("s2", { project: "p2" })],
    });
    expect(rowIds(b.in_progress)).toEqual(["thread:run"]);
    expect(rowIds(b.next)).toEqual(["todo:o"]);
    expect(rowIds(b.recurring)).toEqual(["s1"]);
    expect([...b.in_progress, ...b.next, ...b.done].some(i => i.project)).toBe(false);
    expect(JSON.stringify(b)).not.toContain("needs_you");
  });

  it("commander scope: all projects, each row carries a project chip, project-less todos kept", () => {
    const b = board({
      projects: [project, p2], tagProjects: true,
      threads: [thread("a", "running", MIN), thread("b", "running", 2 * MIN, { project: "p2" }), thread("ghost", "running", MIN, { project: "hidden" })],
      todos: [todo("n", "open", HOUR, { project: null }), todo("o", "open", 2 * HOUR, { project: "p2" })],
      schedules: [schedule("s1"), schedule("s2", { project: "p2" })],
    });
    expect(b.in_progress.map(i => [i.id, i.project?.name])).toEqual([["thread:a", "Site"], ["thread:b", "App"]]);
    expect(b.next.map(i => [i.id, i.project?.name])).toEqual([["todo:n", undefined], ["todo:o", "App"]]);
    expect(b.recurring.map(r => [r.id, r.project?.name])).toEqual([["s1", "Site"], ["s2", "App"]]);
  });

  it("done is limited to the last 7 days, newest first", () => {
    const b = board({ threads: [thread("old", "done", 8 * DAY), thread("a", "done", 2 * DAY), thread("b", "done", HOUR)] });
    expect(rowIds(b.done)).toEqual(["thread:b", "thread:a"]);
  });

  it("a to-do that points at a thread replaces that thread's own row", () => {
    const b = board({ threads: [thread("a", "running", MIN), thread("b", "running", 2 * MIN)], todos: [todo("t", "in_progress", MIN, { thread: "a" })] });
    expect(rowIds(b.in_progress)).toEqual(["todo:t", "thread:b"]);
  });

  it("an empty scope builds an empty board", () => expect(board()).toEqual({ in_progress: [], next: [], done: [], recurring: [] }));
});
