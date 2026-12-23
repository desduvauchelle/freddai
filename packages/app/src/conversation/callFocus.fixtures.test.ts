import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { desktopWindowFocus, focusSendOptions, mobileFocus, snapshotForUtterance, toReport, type CallFocus, type CallFocusWire, type DesktopWindowFocusInput, type MobileFocusInput } from "./callFocus";

// Cross-language contract: the Rust side parses callFocus.fixtures.json. Regenerate with UPDATE_CALL_FOCUS_FIXTURES=1.
const FILE = join(__dirname, "callFocus.fixtures.json");
const AT = 1_700_000_000_000;
const sessions = [
  { id: "t1", title: "Fix login", project: "p1" }, { id: "t2", title: "Write docs — 文档 📄", project: "p1" }, { id: "t3", title: "Other", project: "p2" },
  { id: "t4", title: "", project: "" }, { id: "chief1", title: "Chief", project: "chief" }, { id: "long", title: "日本語🙂".repeat(60), project: "p1" },
];
const projects = [{ id: "p1", name: "Alpha" }, { id: "p2", name: "Beta" }, { id: "chief", name: "Master Chief", kind: "commander" }];
const desk = (over: Partial<DesktopWindowFocusInput> = {}): CallFocus => desktopWindowFocus({ sessions, projects, view: { split: false, left: "t1", right: "", focus: "left" }, splitActive: false, threadSheet: null, home: false, commanderOpen: false, managerOpen: null, projectSheet: null, boardSheet: false, pane: null, scheduleView: false, dialog: null, ...over });
const phone = (over: Partial<MobileFocusInput> = {}): CallFocus => mobileFocus({ sessions, projects, screen: "conversation", selected: "t1", projectSheet: null, surface: "iphone", visible: true, ...over });
const unknown: CallFocus = { state: "none", reason: "unknown", threadId: null, threadTitle: null, projectId: null, projectName: null, alsoVisible: [] };

const utter = (start: CallFocus, end: CallFocus | null, surface: CallFocus["surface"]): CallFocusWire => {
  const wire = focusSendOptions(true, { focus: snapshotForUtterance({ ...start, surface, capturedAtMs: AT }, end) }).focus!;
  return JSON.parse(JSON.stringify(wire));
};
const split = { split: true, left: "t1", right: "t2", focus: "right" as const };
const cases = {
  utterance: [
    utter(desk(), desk(), "mac-main"),
    utter(desk({ view: split, splitActive: true }), desk({ view: split, splitActive: true }), "mac-popout"),
    utter(desk(), desk({ view: { split: false, left: "t3", right: "", focus: "left" } }), "mac-main"),
    utter(desk(), { ...unknown, reason: "app_inactive" }, "mac-main"),
    utter(desk({ home: true, projectSheet: "p2" }), null, "mac-main"),
    utter(desk({ home: true }), null, "mac-main"),
    utter(desk({ view: { split: false, left: "chief1", right: "", focus: "left" } }), null, "mac-main"),
    utter(desk({ home: true, boardSheet: true }), null, "mac-main"),
    utter(phone({ visible: false, surface: "iphone" }), null, "iphone"),
    utter(unknown, null, "mac-main"),
    utter(phone({ surface: "iphone" }), null, "iphone"),
    utter(phone({ surface: "ipad", selected: "t2" }), phone({ surface: "ipad", screen: "dashboard" }), "ipad"),
    utter(desk({ view: { split: false, left: "long", right: "", focus: "left" } }), null, "mac-main"),
    utter(desk({ view: { split: false, left: "t4", right: "", focus: "left" } }), null, "mac-main"),
  ],
  report: [
    desk(), desk({ view: split, splitActive: true }), desk({ threadSheet: "t3" }), desk({ home: true, projectSheet: "p2" }), desk({ home: true }),
    desk({ view: { split: false, left: "chief1", right: "", focus: "left" } }), desk({ home: true, boardSheet: true }), unknown, { ...unknown, reason: "app_inactive" as const },
    desk({ view: { split: false, left: "long", right: "", focus: "left" } }), desk({ view: { split: false, left: "t4", right: "", focus: "left" } }),
    phone({ surface: "ipad" }), phone({ surface: "iphone", visible: false }),
  ].map(f => JSON.parse(JSON.stringify(toReport(f)))),
};

describe("call focus cross-language fixtures", () => {
  it("matches the real code path", () => {
    if (process.env.UPDATE_CALL_FOCUS_FIXTURES) writeFileSync(FILE, `${JSON.stringify(cases, null, 2)}\n`);
    expect(JSON.parse(readFileSync(FILE, "utf8"))).toEqual(cases);
  });
  it("never sends an empty string where Rust rejects it, and never state thread without thread_id", () => {
    const strings = (v: unknown): string[] => typeof v === "string" ? [v] : Array.isArray(v) ? v.flatMap(strings) : v && typeof v === "object" ? Object.values(v).flatMap(strings) : [];
    for (const entry of [...cases.utterance, ...cases.report]) {
      expect(strings(entry), JSON.stringify(entry)).not.toContain("");
      if (entry.state === "thread") expect(entry.thread_id).toBeTruthy();
    }
  });
  it("covers the contract variety and clips to 200 code points", () => {
    const u = cases.utterance;
    expect(u.map(x => x.surface)).toEqual(expect.arrayContaining(["mac-main", "mac-popout", "iphone", "ipad"]));
    expect(u.some(x => x.changed_to?.state === "thread")).toBe(true);
    expect(u.some(x => x.changed_to?.state === "none")).toBe(true);
    expect(u.some(x => x.also_visible.length > 0)).toBe(true);
    const long = u.find(x => x.thread_id === "long")!;
    expect(Array.from(long.thread_title!)).toHaveLength(200);
    expect(u.find(x => x.thread_id === "t4")).toMatchObject({ thread_title: null, project_id: null });
  });
});
