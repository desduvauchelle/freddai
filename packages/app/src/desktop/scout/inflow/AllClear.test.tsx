import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AllClear } from "./AllClear";
import { NOW, finishedCheck, testState } from "./test-state";

afterEach(cleanup);

function setup() {
  const p = { onGoOverview: vi.fn(), onReviewBuckets: vi.fn(), onUndoRule: vi.fn(), onCreateSuggestedBucket: vi.fn(), onDismissSuggestion: vi.fn(), onOpenItem: vi.fn() };
  render(<AllClear state={testState} check={finishedCheck} now={NOW} {...p} />);
  return p;
}

describe("AllClear", () => {
  it("shows minutes and the summary pill", () => {
    setup();
    expect(screen.getByText("You checked 5 of my calls in 6 minutes. Your buckets handled the other 7.")).toBeTruthy();
    expect(screen.getByLabelText("Summary").textContent).toContain("12 in→7 by buckets→5 checked by you→0 left");
    expect(screen.getByText("Next inflow check at 11:00 AM")).toBeTruthy();
  });

  it("lists only rules that are not undone and can undo them", () => {
    const p = setup();
    expect(screen.queryByTestId("rule-rl2")).toBeNull();
    const rule = within(screen.getByTestId("rule-rl1"));
    expect(rule.getByText(/Learned from your edit on Steven Hyde/)).toBeTruthy();
    fireEvent.click(rule.getByRole("button", { name: "Undo" }));
    expect(p.onUndoRule).toHaveBeenCalledWith("rl1");
  });

  it("suggests a bucket after three ignores in a workspace", () => {
    const p = setup();
    expect(screen.getByText("You skipped 3 Parent Association emails this week. Make them a bucket?")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Create PA bucket" }));
    expect(p.onCreateSuggestedBucket).toHaveBeenCalledWith("Parent Association");
    fireEvent.click(screen.getByRole("button", { name: "Not now" }));
    expect(p.onDismissSuggestion).toHaveBeenCalled();
    expect(screen.queryByText(/Make them a bucket/)).toBeNull();
  });

  it("opens a needs-review item", () => {
    const p = setup();
    fireEvent.click(screen.getByRole("button", { name: /Pilot reply to Steven/ }));
    expect(p.onOpenItem).toHaveBeenCalledWith({ itemId: "r1" });
    expect(screen.getByText("Waiting on the fix, then reply to Steven")).toBeTruthy();
  });

  it("navigates with the bottom buttons", () => {
    const p = setup();
    fireEvent.click(screen.getByRole("button", { name: "Go to overview" }));
    fireEvent.click(screen.getByRole("button", { name: "Review buckets" }));
    expect(p.onGoOverview).toHaveBeenCalled();
    expect(p.onReviewBuckets).toHaveBeenCalled();
  });
});
