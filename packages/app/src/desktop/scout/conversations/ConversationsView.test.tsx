// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { ConversationsView } from "./ConversationsView";

afterEach(cleanup);
const NOW = 1_000_000_000;
const sess = (id: string, project: string, kind: string, updated: number, status = "done") => ({ id, title: `T ${id}`, project, status, updated, origin: { kind } });

describe("ConversationsView", () => {
  it("shows the empty line and the explanatory subtitle", () => {
    render(<ConversationsView sessions={[sess("u", "p", "commander", 1)]} now={NOW} />);
    expect(screen.getByText("No automation threads yet.")).toBeTruthy();
    expect(screen.getByTestId("conversations-subtitle").textContent).toMatch(/Scout's automation started/);
  });
  it("keeps the subtitle above the list", () => {
    render(<ConversationsView sessions={[sess("a", "p1", "scout_run", 1)]} now={NOW} />);
    expect(screen.getByRole("heading", { name: "Automation threads" })).toBeTruthy();
    expect(screen.getByTestId("conversations-subtitle")).toBeTruthy();
  });
  it("lists threads flat, with no project names, and opens a row", () => {
    const open = vi.fn();
    render(<ConversationsView sessions={[sess("a", "p1", "scout_run", NOW - 120_000), sess("b", "p1", "scout_skill", NOW - 60_000, "running")]} now={NOW} onOpenThread={open} />);
    expect(screen.queryByRole("region")).toBeNull();
    expect(screen.getByText("Skill · Running")).toBeTruthy();
    fireEvent.click(screen.getByText("T a"));
    expect(open).toHaveBeenCalledWith("a");
  });
  it("never groups or labels by project, even across several projects", () => {
    render(<ConversationsView sessions={[sess("a", "p1", "scout_run", 2), sess("b", "p2", "scout_run", 1)]} now={NOW} />);
    expect(screen.queryByRole("region")).toBeNull();
    expect(screen.getAllByRole("listitem")).toHaveLength(2);
  });

  describe("scheduled bucket checks", () => {
    const bucketPrompt = "Read /data/scout-v6/scout-skills/bkt-77/ask-for-demo/SKILL.md and follow it.";
    const schedules = [{ id: "sch", prompt: bucketPrompt }, { id: "other", prompt: "Weekly digest" }];
    const check = (id: string, updated: number, text: string | null, extra: object = {}) => ({ id, title: "Check demo requests", project: "p", status: "done", updated, origin: { kind: "schedule" }, schedule_id: "sch", summary: { last_assistant_text: text, user_message_count: 1 }, ...extra });
    const state = { items: { items: [] }, buckets: { buckets: [{ id: "bkt-77", name: "Demo requests", sourceIds: [] }] } } as never;
    const sessions = [
      ...Array.from({ length: 5 }, (_, i) => check(`q${i}`, 100 + i, "No important updates.")),
      check("report", 200, "Drafted a reply to Dana.", { title: "Check demo requests (report)" }),
      check("failed", 201, null, { status: "failed", title: "Check demo requests (failed)" }),
      { ...check("digest", 300, "No important updates."), schedule_id: "other", title: "Weekly digest" },
      sess("run", "p", "scout_run", 50),
    ];

    it("collapses quiet checks behind one toggle per bucket with the count, and lists the rest normally", () => {
      render(<ConversationsView sessions={sessions} schedules={schedules} state={state} now={NOW} />);
      expect(screen.getAllByTestId("quiet-checks-toggle")).toHaveLength(1);
      expect(screen.getByTestId("quiet-checks-toggle").textContent).toContain("5 quiet checks");
      expect(screen.getByTestId("quiet-checks-toggle").textContent).toContain("Demo requests");
      expect(screen.getByTestId("quiet-checks-toggle").getAttribute("aria-expanded")).toBe("false");
      expect(screen.queryByTestId("conversation-q0")).toBeNull();
      expect(screen.getByTestId("conversation-report").textContent).toContain("Schedule · Demo requests");
      expect(screen.getByTestId("conversation-failed")).toBeTruthy();
      expect(screen.getByTestId("conversation-run").textContent).toContain("Run");
      expect(screen.queryByTestId("conversation-digest")).toBeNull();
    });

    it("expands to the quiet rows and opens one through onOpenThread", () => {
      const open = vi.fn();
      render(<ConversationsView sessions={sessions} schedules={schedules} state={state} now={NOW} onOpenThread={open} />);
      fireEvent.click(screen.getByTestId("quiet-checks-toggle"));
      expect(screen.getByTestId("quiet-checks-toggle").getAttribute("aria-expanded")).toBe("true");
      expect(["q0", "q1", "q2", "q3", "q4"].map(id => screen.getByTestId(`conversation-${id}`))).toHaveLength(5);
      fireEvent.click(within(screen.getByTestId("conversation-q3")).getByRole("button"));
      expect(open).toHaveBeenCalledWith("q3");
      fireEvent.click(screen.getByTestId("quiet-checks-toggle"));
      expect(screen.queryByTestId("conversation-q0")).toBeNull();
    });

    it("falls back to the bucket id when the bucket is unknown, and lists nothing extra without schedules", () => {
      render(<ConversationsView sessions={sessions} schedules={schedules} now={NOW} />);
      expect(screen.getByTestId("quiet-checks-toggle").textContent).toContain("bkt-77");
      cleanup();
      render(<ConversationsView sessions={sessions} now={NOW} />);
      expect(screen.queryByTestId("quiet-checks-toggle")).toBeNull();
      expect(screen.getAllByRole("listitem")).toHaveLength(1);
    });
  });
});
