import { describe, expect, it } from "vitest";
import { FOCUS_TITLE_LIMIT, UNKNOWN_FOCUS, callFocusChipState, desktopWindowFocus, fromWire, mobileFocus, noFocus, sameTarget, snapshotForUtterance, toReport, toWire, type DesktopWindowFocusInput, type MobileFocusInput } from "./callFocus";

const sessions = [
  { id: "t1", title: "Fix login", project: "p1" }, { id: "t2", title: "Write docs", project: "p1" },
  { id: "chief1", title: "Chief chat", project: "chief" }, { id: "m1", title: "Manager chat", project: "mgr" }, { id: "t3", title: "Other", project: "p2" },
];
const projects = [{ id: "p1", name: "Alpha" }, { id: "p2", name: "Beta" }, { id: "chief", name: "Master Chief", kind: "commander" }, { id: "mgr", name: "Alpha manager", kind: "manager" }];
const desktop = (over: Partial<DesktopWindowFocusInput> = {}): DesktopWindowFocusInput => ({ sessions, projects, view: { split: false, left: "t1", right: "", focus: "left" }, splitActive: false, threadSheet: null, home: false, commanderOpen: false, managerOpen: null, projectSheet: null, boardSheet: false, pane: null, scheduleView: false, dialog: null, ...over });
const mobile = (over: Partial<MobileFocusInput> = {}): MobileFocusInput => ({ sessions, projects, screen: "conversation", selected: "t1", projectSheet: null, surface: "iphone", visible: true, ...over });

describe("desktopWindowFocus", () => {
  it("a thread page is the target, with its project", () => {
    expect(desktopWindowFocus(desktop())).toMatchObject({ state: "thread", threadId: "t1", threadTitle: "Fix login", projectId: "p1", projectName: "Alpha", alsoVisible: [] });
  });
  it("a thread sheet wins over the page underneath", () => {
    expect(desktopWindowFocus(desktop({ threadSheet: "t3", home: true }))).toMatchObject({ state: "thread", threadId: "t3" });
  });
  it("the Master Chief / manager panel open over a thread keeps the thread", () => {
    expect(desktopWindowFocus(desktop({ commanderOpen: true }))).toMatchObject({ state: "thread", threadId: "t1" });
    expect(desktopWindowFocus(desktop({ managerOpen: "p1" }))).toMatchObject({ state: "thread", threadId: "t1" });
  });
  it("a Master Chief or manager thread itself is none/commander", () => {
    expect(desktopWindowFocus(desktop({ view: { split: false, left: "chief1", right: "", focus: "left" } }))).toMatchObject({ state: "none", reason: "commander", threadId: null });
    expect(desktopWindowFocus(desktop({ threadSheet: "m1" }))).toMatchObject({ state: "none", reason: "commander" });
  });
  it("home and dashboards are none/home; the panel with no thread is none/commander", () => {
    expect(desktopWindowFocus(desktop({ home: true }))).toMatchObject({ state: "none", reason: "home" });
    expect(desktopWindowFocus(desktop({ home: true, commanderOpen: true }))).toMatchObject({ state: "none", reason: "commander" });
  });
  it("schedule, settings and git views hide the page thread", () => {
    expect(desktopWindowFocus(desktop({ scheduleView: true }))).toMatchObject({ reason: "home" });
    expect(desktopWindowFocus(desktop({ dialog: "settings" }))).toMatchObject({ reason: "home" });
    expect(desktopWindowFocus(desktop({ pane: { kind: "git", projectId: "p1" } }))).toMatchObject({ reason: "home" });
  });
  it("boards are none/board; a thread sheet over a board still wins", () => {
    expect(desktopWindowFocus(desktop({ home: true, boardSheet: true }))).toMatchObject({ state: "none", reason: "board" });
    expect(desktopWindowFocus(desktop({ pane: { kind: "boards" } }))).toMatchObject({ reason: "board" });
    expect(desktopWindowFocus(desktop({ boardSheet: true, threadSheet: "t2" }))).toMatchObject({ state: "thread", threadId: "t2" });
  });
  it("a project page or sheet with no thread is project", () => {
    expect(desktopWindowFocus(desktop({ home: true, projectSheet: "p2" }))).toMatchObject({ state: "project", projectId: "p2", projectName: "Beta", threadId: null });
    expect(desktopWindowFocus(desktop({ pane: { kind: "project", projectId: "p1" } }))).toMatchObject({ state: "project", projectId: "p1" });
    expect(desktopWindowFocus(desktop({ home: true, projectSheet: "chief" }))).toMatchObject({ state: "none" });
  });
  it("split view: the focused pane is the target and the other is also_visible", () => {
    const view = { split: true, left: "t1", right: "t2", focus: "right" as const };
    expect(desktopWindowFocus(desktop({ view, splitActive: true }))).toMatchObject({ threadId: "t2", alsoVisible: [{ threadId: "t1", threadTitle: "Fix login" }] });
    expect(desktopWindowFocus(desktop({ view, splitActive: false })).alsoVisible).toEqual([]);
    expect(desktopWindowFocus(desktop({ view: { ...view, right: "chief1", focus: "left" }, splitActive: true })).alsoVisible).toEqual([]);
  });
  it("a covering sheet never borrows the page underneath when it has no thread", () => {
    expect(desktopWindowFocus(desktop({ boardSheet: true }))).toMatchObject({ reason: "board", threadId: null });
    expect(desktopWindowFocus(desktop({ projectSheet: "p2" }))).toMatchObject({ projectId: "p2", threadId: null });
  });
  it("indicates ambiguity and sends both split candidates for clarification", () => {
    const split = desktopWindowFocus(desktop({ splitActive: true, view: { split: true, left: "t1", right: "t2", focus: "left" } }));
    expect(callFocusChipState(split).label).toBe("2 threads visible");
    expect(snapshotForUtterance(split, split)).toMatchObject({ thread_id: "t1", also_visible: [{ thread_id: "t2" }] });
    expect(callFocusChipState(UNKNOWN_FOCUS).state).toBe("unavailable");
  });
  it("a deleted thread is dropped immediately", () => {
    expect(desktopWindowFocus(desktop({ sessions: sessions.filter(t => t.id !== "t1") }))).toMatchObject({ state: "none", reason: "home" });
    expect(desktopWindowFocus(desktop({ threadSheet: "gone" }))).toMatchObject({ state: "thread", threadId: "t1" });
  });
});

describe("mobileFocus", () => {
  it("thread on the conversation screen, with surface", () => {
    expect(mobileFocus(mobile({ surface: "ipad" }))).toMatchObject({ state: "thread", threadId: "t1", surface: "ipad", projectName: "Alpha" });
  });
  it("a sheet or call UI over a thread leaves it unchanged (selected stays the thread)", () => {
    expect(mobileFocus(mobile())).toMatchObject({ threadId: "t1" });
    expect(mobileFocus(mobile({ projectSheet: { project: "p1", thread: "t2" } }))).toMatchObject({ threadId: "t2" });
  });
  it("Master Chief thread is none/commander; dashboard is none/home", () => {
    expect(mobileFocus(mobile({ selected: "chief1" }))).toMatchObject({ state: "none", reason: "commander" });
    expect(mobileFocus(mobile({ screen: "dashboard", selected: "t1" }))).toMatchObject({ state: "none", reason: "home" });
  });
  it("project list is project; boards is none/board", () => {
    expect(mobileFocus(mobile({ screen: "project", projectSheet: { project: "p2", thread: null } }))).toMatchObject({ state: "project", projectId: "p2" });
    expect(mobileFocus(mobile({ screen: "boards" }))).toMatchObject({ reason: "board" });
  });
  it("a hidden app is none/app_inactive; a deleted thread is dropped", () => {
    expect(mobileFocus(mobile({ visible: false }))).toMatchObject({ state: "none", reason: "app_inactive" });
    expect(mobileFocus(mobile({ sessions: [] }))).toMatchObject({ state: "none", reason: "home" });
  });
});

describe("wire", () => {
  const a = desktopWindowFocus(desktop());
  const b = desktopWindowFocus(desktop({ view: { split: false, left: "t3", right: "", focus: "left" } }));
  it("snapshotForUtterance: changed_to only when the end differs", () => {
    expect(snapshotForUtterance(a, a).changed_to).toBeNull();
    expect(snapshotForUtterance(a, { ...a, threadTitle: "Renamed" }).changed_to).toBeNull();
    const w = snapshotForUtterance(a, b);
    expect(w).toMatchObject({ state: "thread", thread_id: "t1", changed_to: { state: "thread", thread_id: "t3", thread_title: "Other", project_id: "p2", project_name: "Beta" } });
    expect(snapshotForUtterance(a, null).changed_to).toBeNull();
  });
  it("sameTarget compares state, thread and project", () => {
    expect(sameTarget(a, { ...a, reason: "home" })).toBe(true);
    expect(sameTarget(a, b)).toBe(false);
    expect(sameTarget(noFocus("home"), noFocus("board"))).toBe(true);
  });
  it("round trips through the wire and normalises junk", () => {
    const wire = toWire({ ...a, surface: "mac-popout", capturedAtMs: 5 });
    expect(fromWire(JSON.parse(JSON.stringify(wire)))).toEqual({ ...a, surface: "mac-popout", capturedAtMs: 5 });
    expect(fromWire(null)).toBe(UNKNOWN_FOCUS);
    expect(fromWire({ state: "weird" })).toBe(UNKNOWN_FOCUS);
    expect(fromWire({ state: "thread" })).toBe(UNKNOWN_FOCUS);
    expect(fromWire({ state: "none", reason: "nope" })).toMatchObject({ state: "none", reason: "unknown" });
    expect(toReport(a)).not.toHaveProperty("surface");
    expect(toReport(a)).not.toHaveProperty("changed_to");
  });
  it("clips titles to 200 chars", () => {
    const long = "x".repeat(500);
    expect(toWire({ ...a, threadTitle: long }).thread_title).toHaveLength(FOCUS_TITLE_LIMIT);
    expect(fromWire({ state: "thread", thread_id: "t", thread_title: long, also_visible: [{ thread_id: "u", thread_title: long }] }).threadTitle).toHaveLength(FOCUS_TITLE_LIMIT);
  });
});

describe("callFocusChipState", () => {
  it("thread, project, none, inactive, unavailable, locked", () => {
    expect(callFocusChipState({ ...noFocus("home"), state: "thread", threadId: "t", threadTitle: "A".repeat(40) }).label).toHaveLength(28);
    expect(callFocusChipState(noFocus("home"))).toMatchObject({ label: "No thread in focus", state: "none" });
    expect(callFocusChipState(noFocus("app_inactive")).label).toBe("Freddai not in front");
    expect(callFocusChipState(null, false, true)).toMatchObject({ label: "Focus unavailable", state: "unavailable" });
    expect(callFocusChipState(noFocus("home"), true).locked).toBe(true);
    expect(callFocusChipState({ ...noFocus("home"), state: "project", projectId: "p", projectName: "Alpha" })).toMatchObject({ state: "project", projectName: "Alpha" });
    expect(callFocusChipState({ ...noFocus("home"), state: "thread", threadId: "t", threadTitle: "Fix" }).title).toBe("Master Chief will treat “Fix” as “this one”");
  });
});

describe("focusSendOptions", () => {
  it("only call sends carry the snapshot", async () => {
    const { focusSendOptions } = await import("./callFocus");
    const focus = snapshotForUtterance(noFocus("home"), null);
    expect(focusSendOptions(true, { focus })).toEqual({ focus });
    expect(focusSendOptions(false, { focus })).toEqual({});
    expect(focusSendOptions(true, {})).toEqual({});
    expect(focusSendOptions(true)).toEqual({});
  });
});
