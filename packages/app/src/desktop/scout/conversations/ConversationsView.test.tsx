// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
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
});
