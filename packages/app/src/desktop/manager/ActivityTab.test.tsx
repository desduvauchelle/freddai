import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { ActivityEntry } from "../commander/api";
import { ActivityTab } from "./ActivityTab";

afterEach(cleanup);
const NOW = new Date(2026, 11, 6, 15, 0, 0).getTime();
const at = (h: number, m = 0) => new Date(2026, 11, 6, h, m).toISOString();
const entry = (over: Partial<ActivityEntry> = {}): ActivityEntry => ({ at: at(9), tool: "freddai_send_message", args_summary: JSON.stringify({ thread: "t1", prompt: "Please also add tests" }), decision: "executed", ok: true, ...over });
const threads = [{ id: "t1", title: "Login bug" }, { id: "t2", title: "Billing" }];

describe("ActivityTab", () => {
  it("renders each entry as one button row with label, time and snippet, and no separate Details link", () => {
    render(<ActivityTab entries={[entry()]} now={NOW} threads={threads} />);
    const row = screen.getByRole("button", { name: /Messaged “Login bug”/ });
    expect(row.className).toContain("chief-act-row");
    expect(row.getAttribute("aria-expanded")).toBe("false");
    expect(row.textContent).toContain("Please also add tests");
    expect(screen.queryByText("Details")).toBeNull();
  });
  it("expands on click and collapses on the second click", () => {
    render(<ActivityTab entries={[entry()]} now={NOW} threads={threads} />);
    const row = screen.getByRole("button", { name: /Messaged/ });
    fireEvent.click(row);
    expect(row.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByText("freddai_send_message")).toBeTruthy();
    fireEvent.click(row);
    expect(row.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByText("freddai_send_message")).toBeNull();
  });
  it("lists the covered threads for a grouped row", () => {
    const e = [entry({ at: at(9, 0) }), entry({ args_summary: JSON.stringify({ thread: "t2", prompt: "hi" }), at: at(9, 0) })];
    render(<ActivityTab entries={e} now={NOW} threads={threads} />);
    fireEvent.click(screen.getByRole("button", { name: /Messaged 2 threads/ }));
    expect(screen.getByText("Billing")).toBeTruthy();
    expect(screen.getAllByText("Login bug").length).toBeGreaterThan(0);
  });
  it("collapses quiet wake-ups into one check-in row", () => {
    const e = [entry({ tool: "wake", args_summary: "{}", at: at(11) }), entry({ tool: "wake", args_summary: "{}", at: at(10) }), entry({ tool: "wake", args_summary: "{}", at: at(9) })];
    render(<ActivityTab entries={e} now={NOW} threads={threads} />);
    expect(screen.getByRole("button", { name: /Checked in 3 times, nothing needed/ })).toBeTruthy();
    expect(screen.queryByText("Woke up to check")).toBeNull();
  });
  it("rows without detail are not buttons; approval pills explain themselves", () => {
    render(<ActivityTab entries={[entry({ tool: "freddai_list_projects", args_summary: "{}" }), entry({ tool: "freddai_start_task", args_summary: "{}", decision: "held", at: at(10) })]} now={NOW} />);
    expect(screen.queryByRole("button", { name: /Listed projects/ })).toBeNull();
    expect(screen.getByText("Listed projects")).toBeTruthy();
    expect(screen.getAllByText("Needs approval").find(el => el.className.includes("chief-badge"))?.getAttribute("title")).toMatch(/approval/);
  });
});
