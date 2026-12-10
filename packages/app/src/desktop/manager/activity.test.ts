import { describe, expect, it } from "vitest";
import type { ActivityEntry } from "../commander/api";
import { ACTIVITY_FILTERS, activityPill, collapseActivity, detailRepeatsLabel, decisionNote, readActivityArgs, timeRange, isReadActivity, parseActivityArgs, decisionBadge, describeActivity, filterActivity, groupActivityByDay } from "./activity";

const NOW = new Date(2026, 11, 6, 15, 0, 0).getTime();
const at = (daysAgo: number, hour: number, min = 0) => new Date(2026, 11, 6 - daysAgo, hour, min, 0).toISOString();
const entry = (over: Partial<ActivityEntry> = {}): ActivityEntry => ({ at: at(0, 9), tool: "freddai_start_task", args_summary: "x", decision: "executed", ok: true, ...over });

describe("describeActivity", () => {
  it.each([
    ["freddai_start_task", "Started a thread"], ["freddai_send_message", "Messaged a thread"], ["freddai_quote_reply", "Quoted your message"], ["freddai_todo_add", "Added a to-do"],
    ["freddai_todo_update", "Updated a to-do"], ["freddai_note_write", "Wrote a note"], ["freddai_memory_remember", "Remembered a fact"],
    ["freddai_propose", "Asked for approval"], ["freddai_save_schedule", "Proposed a schedule"],
  ])("%s -> %s", (tool, sentence) => expect(describeActivity({ tool })).toBe(sentence));
  it.each([
    ["freddai_list_boards", "Listed boards"], ["freddai_get_board", "Read a board"], ["freddai_create_board", "Created a board"], ["freddai_update_board", "Updated a board"], ["freddai_board_action", "Ran a board action"],
    // deprecated aliases: old threads and stored refresh instructions still call these
    ["freddai_list_pages", "Listed boards"], ["freddai_get_page", "Read a board"], ["freddai_create_page", "Created a board"], ["freddai_update_page", "Updated a board"], ["freddai_page_action", "Ran a board action"],
  ])("board tool %s -> %s", (tool, sentence) => expect(describeActivity({ tool })).toBe(sentence));
  it("old and new board tool names read the same: read-only for list/get", () => {
    for (const tool of ["freddai_list_boards", "freddai_get_board", "freddai_list_pages", "freddai_get_page"]) expect(isReadActivity(tool)).toBe(true);
  });
  it("wake entries", () => { for (const tool of ["wake", "manager_wake", "heartbeat"]) expect(describeActivity({ tool })).toBe("Checked in"); expect(describeActivity({ tool: "wake", ok: false })).toBe("Check-in failed"); });
  it("unknown tools get a readable label, never the raw identifier", () => {
    expect(describeActivity({ tool: "freddai_something_new" })).toBe("Something new");
    expect(describeActivity({ tool: "freddai_gmail_search_mail" })).toBe("Gmail search mail");
  });
});

describe("describeActivity with arguments", () => {
  const ctx = { threads: [{ id: "232fa6bb-1", title: "Recurring tap-for-next bug" }], projects: [{ id: "p1", name: "Canvas" }] };
  const withArgs = (tool: string, args: unknown, raw?: string) => describeActivity({ tool, args_summary: raw ?? JSON.stringify(args) }, ctx);
  it("resolves thread ids to titles", () => {
    expect(withArgs("freddai_read_thread", { thread: "232fa6bb-1", offset: 282, limit: 1 })).toBe("Read thread \u201cRecurring tap-for-next bug\u201d");
    expect(withArgs("freddai_send_message", { thread: "232fa6bb-1", prompt: "go" })).toBe("Messaged \u201cRecurring tap-for-next bug\u201d");
  });
  it("falls back to the plain sentence for an unknown thread id", () => expect(withArgs("freddai_read_thread", { thread: "zzz" })).toBe("Read a thread"));
  it("resolves project ids", () => expect(withArgs("freddai_list_threads", { project: "p1" })).toBe("Listed threads in \u201cCanvas\u201d"));
  it("lists, searches and checks", () => {
    expect(withArgs("freddai_list_threads", {})).toBe("Listed threads");
    expect(withArgs("freddai_todo_list", {})).toBe("Checked to-dos");
    expect(withArgs("freddai_search_history", { query: "canvas lti" })).toBe("Searched history for \u201ccanvas lti\u201d");
    expect(withArgs("freddai_note_read", { name: "ideas" })).toBe("Read note \u201cideas\u201d");
    expect(withArgs("freddai_memory_search", { query: "tone" })).toBe("Searched memory for \u201ctone\u201d");
    expect(withArgs("freddai_list_projects", {})).toBe("Listed projects");
  });
  it("describes changes with their subject", () => {
    expect(withArgs("freddai_todo_add", { title: "Call Sam" })).toBe("Added to-do \u201cCall Sam\u201d");
    expect(withArgs("freddai_start_task", { prompt: "Fix the login bug", project: "p1" })).toBe("Started thread \u201cFix the login bug\u201d");
    expect(withArgs("freddai_memory_remember", { text: "Prefers short replies", kind: "preference" })).toBe("Remembered \u201cPrefers short replies\u201d");
    expect(withArgs("freddai_save_schedule", { name: "Weekly digest" })).toBe("Proposed schedule \u201cWeekly digest\u201d");
    expect(withArgs("freddai_memory_remember", {})).toBe("Remembered a fact");
    expect(withArgs("freddai_schedule_action", { schedule: "s", action: "pause" })).toBe("Paused a schedule");
  });
  it("truncated JSON keeps complete fields, drops the rest and never shows raw JSON", () => {
    const raw = '{"thread":"232fa6bb-1","offset":282,"li';
    expect(parseActivityArgs(raw)).toBeNull();
    expect(readActivityArgs(raw)).toEqual({ thread: "232fa6bb-1" });
    expect(withArgs("freddai_read_thread", null, raw)).toBe("Read thread \u201cRecurring tap-for-next bug\u201d");
    expect(withArgs("freddai_read_thread", null, '{"thread":"zzz","off')).toBe("Read a thread");
    expect(withArgs("freddai_start_task", null, '{"project":"p1","prompt":"Fix the login redirect and also')).toBe("Started thread \u201cFix the login redirect and also\u201d");
    expect(withArgs("freddai_search_history", null, '{"query":"canv')).toBe("Searched history");
  });
  it("non-object summaries are ignored", () => expect(parseActivityArgs("[1,2]")).toBeNull());
});

describe("read vs action", () => {
  it("classifies lookups as read", () => {
    for (const t of ["freddai_list_threads", "freddai_read_thread", "freddai_search_history", "freddai_todo_list", "freddai_note_list", "freddai_memory_search", "freddai_new_list_thing"]) expect(isReadActivity(t)).toBe(true);
    for (const t of ["freddai_start_task", "freddai_send_message", "freddai_todo_add", "freddai_propose", "freddai_memory_forget"]) expect(isReadActivity(t)).toBe(false);
  });
});

describe("activityPill", () => {
  it("only carries information", () => {
    expect(activityPill({ decision: "executed", ok: true })).toBeNull();
    expect(activityPill({ decision: "auto_allowed", ok: true })).toBeNull();
    expect(activityPill({ decision: "held", ok: true })).toMatchObject({ label: "Needs approval", title: expect.stringContaining("approval") });
    expect(activityPill({ decision: "held", ok: true, tool: "wake" })).toMatchObject({ label: "Batched", title: expect.stringContaining("combined notice") });
    expect(activityPill({ decision: "denied", ok: false })?.label).toBe("Declined");
    expect(activityPill({ decision: "budget_denied", ok: true, error: "daily limit" })?.title).toContain("daily limit");
    expect(activityPill({ decision: "executed", ok: false })?.label).toBe("Failed");
  });
});

describe("collapseActivity", () => {
  const ctx = { threads: [{ id: "a", title: "A" }, { id: "b", title: "B" }] };
  const t = (h: number, min: number, sec = 0) => new Date(2026, 11, 6, h, min, sec).toISOString();
  const read = (id: string, h: number, min: number, sec = 0) => entry({ tool: "freddai_read_thread", args_summary: JSON.stringify({ thread: id }), at: t(h, min, sec) });
  const msg = (id: string, h: number, min: number, sec = 0) => entry({ tool: "freddai_send_message", args_summary: JSON.stringify({ thread: id, prompt: "do it" }), at: t(h, min, sec) });
  const wake = (h: number, min: number, over: Partial<ActivityEntry> = {}) => entry({ tool: "wake", args_summary: '{"kind":"heartbeat"}', at: t(h, min), ...over });
  const todos = (h: number, min: number, sec = 5) => entry({ tool: "freddai_todo_list", args_summary: "{}", at: t(h, min, sec) });

  it("folds identical consecutive reads within a minute into one row with a count", () => {
    const rows = collapseActivity([read("a", 9, 5, 50), read("a", 9, 5, 20), read("a", 9, 5, 1)], ctx);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ count: 3, showCount: true, sentence: "Read thread \u201cA\u201d", read: true });
  });
  it("folds different targets of the same tool into 'N threads' and lists the names", () => {
    const rows = collapseActivity([msg("b", 9, 5, 30), msg("a", 9, 5, 10)], ctx);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ count: 2, showCount: false, sentence: "Messaged 2 threads", lines: ["A", "B"], snippet: "A, B", expandable: true });
    expect(collapseActivity([read("a", 9, 5), read("b", 9, 5), read("a", 9, 5)], ctx)[0].sentence).toBe("Read 2 threads");
  });
  it("keeps different minutes, tools and outcomes apart", () => {
    expect(collapseActivity([read("a", 9, 6), read("a", 9, 5)], ctx)).toHaveLength(2);
    expect(collapseActivity([msg("a", 9, 5), read("a", 9, 5)], ctx)).toHaveLength(2);
    expect(collapseActivity([read("a", 9, 5), { ...read("a", 9, 5), ok: false, error: "x" }], ctx)).toHaveLength(2);
  });
  it("collapses a run of no-op check-ins into one muted row with a time range", () => {
    const rows = collapseActivity([wake(11, 35), todos(11, 35), wake(10, 0), wake(9, 30), todos(9, 30), wake(9, 0)].map(e => ({ ...e })), ctx);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ kind: "checkin", sentence: "Checked in 4 times, nothing needed", count: 4, read: true, expandable: true });
    expect(rows[0].snippet).toBe(timeRange(t(9, 0), t(11, 35)));
    expect(rows[0].lines).toHaveLength(6);
  });
  it("a single quiet check-in reads in the singular", () => {
    expect(collapseActivity([wake(9, 0)], ctx)[0]).toMatchObject({ kind: "checkin", sentence: "Checked in, nothing needed", snippet: "" });
  });
  it("a wake that led to an action is not a row; its action and lookups are", () => {
    const rows = collapseActivity([msg("a", 9, 2), todos(9, 1), wake(9, 0)], ctx);
    expect(rows.map(r => r.sentence)).toEqual(["Messaged \u201cA\u201d", "Checked to-dos"]);
    expect(rows.some(r => r.kind === "checkin")).toBe(false);
  });
  it("check-ins on either side of real work stay separate runs", () => {
    const rows = collapseActivity([wake(11, 0), msg("a", 10, 1), wake(10, 0), wake(9, 0)], ctx);
    expect(rows.map(r => r.sentence)).toEqual(["Checked in, nothing needed", "Messaged \u201cA\u201d", "Checked in, nothing needed"]);
  });
  it("batched (held) wakes are quiet check-ins, but a failed wake stays a loud row", () => {
    expect(collapseActivity([wake(9, 1, { decision: "held" }), wake(9, 0, { decision: "held" })], ctx)[0]).toMatchObject({ kind: "checkin", sentence: "Checked in 2 times, nothing needed" });
    const failed = collapseActivity([wake(9, 0, { decision: "executed", ok: false, error: "queue full" })], ctx);
    expect(failed[0]).toMatchObject({ kind: "action", sentence: "Check-in failed", snippet: "queue full", pill: { label: "Failed" } });
  });
  it("a snippet never repeats the label", () => {
    const row = (e: Partial<ActivityEntry>) => collapseActivity([entry(e)], { projects: [{ id: "p1", name: "Canvas" }] })[0];
    expect(row({ tool: "freddai_start_task", args_summary: JSON.stringify({ prompt: "Fix the login bug", project: "p1" }) })).toMatchObject({ sentence: "Started thread \u201cFix the login bug\u201d", snippet: "Canvas" });
    expect(row({ tool: "freddai_start_task", args_summary: JSON.stringify({ prompt: "Fix the login bug" }) }).snippet).toBe("");
    expect(row({ tool: "freddai_todo_add", args_summary: JSON.stringify({ title: "Call Sam", description: "call sam" }) }).snippet).toBe("");
    expect(row({ tool: "freddai_todo_add", args_summary: JSON.stringify({ title: "Call Sam", description: "About the invoice" }) }).snippet).toBe("About the invoice");
  });
  it("rows with nothing more to show are not expandable", () => {
    expect(collapseActivity([entry({ tool: "freddai_list_projects", args_summary: "{}" })])[0].expandable).toBe(false);
    expect(collapseActivity([entry({ tool: "freddai_list_projects", args_summary: '{"x":1}' })])[0].expandable).toBe(true);
    expect(collapseActivity([entry({ tool: "freddai_start_task", decision: "held" })])[0].pill?.label).toBe("Needs approval");
  });
});

describe("detailRepeatsLabel / timeRange / decisionNote", () => {
  it("ignores quotes, case and ellipses, in either direction", () => {
    expect(detailRepeatsLabel("Added to-do \u201cCall Sam\u201d", "call sam")).toBe(true);
    expect(detailRepeatsLabel("Started thread \u201cFix the login\u2026\u201d", "Fix the login bug in the redirect")).toBe(false);
    expect(detailRepeatsLabel("Messaged 2 threads", "")).toBe(true);
    expect(detailRepeatsLabel("Messaged 2 threads", "A, B")).toBe(false);
  });
  it("time range shares the meridiem", () => {
    expect(timeRange(new Date(2026, 11, 6, 15, 39).toISOString(), new Date(2026, 11, 6, 16, 35).toISOString())).toMatch(/^3:39\u2013(4:35)\s?PM$/i);
    expect(timeRange(new Date(2026, 11, 6, 15, 39).toISOString(), new Date(2026, 11, 6, 15, 39).toISOString())).toMatch(/^3:39\s?PM$/i);
  });
  it("explains held differently for wake-ups and for actions", () => {
    expect(decisionNote({ decision: "held", tool: "wake" })).toMatch(/combined notice/);
    expect(decisionNote({ decision: "held", tool: "freddai_start_task" })).toMatch(/approval/);
    expect(decisionNote({ decision: "executed" })).toBe("");
  });
});

describe("decisionBadge", () => {
  it("maps every known decision", () => {
    expect(decisionBadge({ decision: "executed" })).toEqual({ label: "Done", tone: "neutral" });
    expect(decisionBadge({ decision: "held" })).toEqual({ label: "Waiting for you", tone: "accent" });
    expect(decisionBadge({ decision: "denied" })).toEqual({ label: "Denied", tone: "danger" });
    expect(decisionBadge({ decision: "auto_allowed" })).toEqual({ label: "Auto", tone: "muted" });
    expect(decisionBadge({ decision: "needs_more" })).toEqual({ label: "needs more", tone: "neutral" });
  });
});

describe("filterActivity", () => {
  const all = [entry({ tool: "a" }), entry({ tool: "b", decision: "auto_allowed" }), entry({ tool: "c", decision: "held" }), entry({ tool: "d", decision: "denied", ok: false, error: "no" }), entry({ tool: "e", ok: false, error: "boom" })];
  const names = (f: Parameters<typeof filterActivity>[1]) => filterActivity(all, f).map(e => e.tool);
  it("all keeps everything, in order", () => expect(names("all")).toEqual(["a", "b", "c", "d", "e"]));
  it("actions are executed or auto-allowed entries that did not fail", () => expect(names("actions")).toEqual(["a", "b"]));
  it("held", () => expect(names("held")).toEqual(["c"]));
  it("held ignores batched wake-ups", () => expect(filterActivity([entry({ tool: "wake", decision: "held" }), entry({ tool: "c", decision: "held" })], "held").map(e => e.tool)).toEqual(["c"]));
  it("failed is ok === false", () => expect(names("failed")).toEqual(["d", "e"]));
  it("exposes the four chips in order", () => expect(ACTIVITY_FILTERS.map(f => f.label)).toEqual(["All", "Actions", "Needs approval", "Failed"]));
});

describe("groupActivityByDay", () => {
  it("groups newest first under Today / Yesterday / a date", () => {
    const groups = groupActivityByDay([entry({ at: at(3, 10), tool: "old" }), entry({ at: at(0, 8), tool: "t1" }), entry({ at: at(1, 22), tool: "y1" }), entry({ at: at(0, 14), tool: "t2" }), entry({ at: at(1, 9), tool: "y2" })], NOW);
    expect(groups.map(g => g.label)).toEqual(["Today", "Yesterday", expect.stringMatching(/\d/)]);
    expect(groups.map(g => g.entries.map(e => e.tool))).toEqual([["t2", "t1"], ["y1", "y2"], ["old"]]);
  });
  it("a late-evening entry stays on its own local day", () => {
    const g = groupActivityByDay([entry({ at: at(0, 23, 30) }), entry({ at: at(0, 0, 15) })], new Date(2026, 11, 6, 23, 45).getTime());
    expect(g).toHaveLength(1);
    expect(g[0].label).toBe("Today");
  });
  it("unparseable times go last under Earlier and nothing is dropped", () => {
    const g = groupActivityByDay([entry({ at: "nope", tool: "bad" }), entry({ tool: "ok" })], NOW);
    expect(g.map(x => x.label)).toEqual(["Today", "Earlier"]);
  });
  it("empty in, empty out", () => expect(groupActivityByDay([], NOW)).toEqual([]));
});

describe("review_result entries", () => {
  const ctx = { todos: [{ id: "t1", title: "Fix footer" }], threads: [{ id: "th1", title: "Footer thread" }] };
  const review = (decision: string, args: object, over: Partial<ActivityEntry> = {}): ActivityEntry =>
    entry({ tool: "review_result", decision, args_summary: JSON.stringify(args), ...over });
  const only = (e: ActivityEntry) => collapseActivity([e], ctx)[0];

  it("labels each decision, naming the to-do (or its thread) and showing the detail", () => {
    const accepted = only(review("auto_accepted", { todo: "t1", thread: "th1", outcome: "Footer fixed." }));
    expect(accepted.sentence).toBe("Accepted “Fix footer”");
    expect(accepted.snippet).toBe("Footer fixed.");
    const back = only(review("sent_back", { todo: "zz", thread: "th1", outcome: "Mobile layout is missing." }));
    expect(back.sentence).toBe("Sent “Footer thread” back for more work");
    expect(back.snippet).toBe("Mobile layout is missing.");
    const asked = only(review("needs_user", { todo: "t1", question: "Dark or light footer?" }));
    expect(asked.sentence).toBe("Asked you about “Fix footer”");
    expect(asked.snippet).toBe("Dark or light footer?");
  });
  it("timeouts and settings fallbacks are loud", () => {
    const timeout = only(review("review_timeout", { todo: "t1", reason: "stale" }, { ok: false, error: "Master Chief did not review this in time" }));
    expect(timeout.sentence).toBe("Review of “Fix footer” timed out, moved to Needs you");
    expect(timeout.pill).toMatchObject({ tone: "danger" });
    const fallback = only(review("policy_fallback_manual", { chief: "c1" }, { ok: false, error: "bad json" }));
    expect(fallback.sentence).toBe("Review settings unreadable, fell back to manual review");
    expect(fallback.pill).toMatchObject({ tone: "danger" });
    expect(only(review("review_timeout", { todo: "t1" }, { ok: true })).pill).toMatchObject({ tone: "danger" });
  });
  it("hides the generic duplicate of the same call, keeps a lone or failed one as 'Reviewed a result'", () => {
    const specific = review("auto_accepted", { todo: "t1", outcome: "ok" }, { at: at(0, 9, 0) });
    const generic = entry({ tool: "freddai_review_result", args_summary: JSON.stringify({ id: "t1", outcome: "accepted" }), at: at(0, 9, 0) });
    expect(collapseActivity([generic, specific], ctx).map(r => r.sentence)).toEqual(["Accepted “Fix footer”"]);
    const lone = collapseActivity([generic], ctx);
    expect(lone.map(r => r.sentence)).toEqual(["Reviewed a result"]);
    const failedGeneric = { ...generic, ok: false, error: "outcome must be accepted" };
    expect(collapseActivity([failedGeneric, specific], ctx)).toHaveLength(2);
    const otherTodo = { ...generic, args_summary: JSON.stringify({ id: "t2" }) };
    expect(collapseActivity([otherTodo, specific], ctx)).toHaveLength(2);
  });
  it("is real activity: never folded into the nothing-needed check-in, and a wake that led to it is not a no-op", () => {
    const wake = entry({ tool: "wake", args_summary: "{}", at: at(0, 9, 0) });
    const rows = collapseActivity([review("auto_accepted", { todo: "t1" }, { at: at(0, 9, 1) }), wake], ctx);
    expect(rows.map(r => r.kind)).toEqual(["action"]);
    expect(rows[0].sentence).toBe("Accepted “Fix footer”");
    expect(isReadActivity("review_result")).toBe(false);
  });
});
