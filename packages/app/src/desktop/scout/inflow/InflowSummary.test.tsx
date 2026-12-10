import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render, screen, within } from "@testing-library/react";
import { InflowSummary } from "./InflowSummary";
import { NOW, testCheck, testState } from "./test-state";
import { makeProposal } from "../fixture-proposals";

describe("InflowSummary failure line", () => {
  afterEach(cleanup);
  const failed = (id: string) => makeProposal({ id, item_id: id, state: "failed", decided_at: NOW - 60_000, results: [{ step_id: "s1", claim_id: null, state: "failed", error: "Page did not confirm unsubscribe" }] });
  it("shows an alert with grouped reasons and no run-log button when it cannot open one", () => {
    render(<InflowSummary state={testState} now={NOW} check={testCheck} proposals={[failed("a"), failed("b")]} />);
    const alert = screen.getByRole("alert");
    expect(within(alert).getByText("2 bucket actions failed today")).toBeTruthy();
    expect(within(alert).getByText("2 × Page did not confirm unsubscribe")).toBeTruthy();
    expect(within(alert).queryByRole("button")).toBeNull();
  });
  it("opens the most failing bucket's run log", () => {
    const opened: string[] = [];
    render(<InflowSummary state={testState} now={NOW} check={testCheck} proposals={[failed("a")]} onOpenBucket={id => opened.push(id)} />);
    screen.getByRole("button", { name: "Open run log" }).click();
    expect(opened).toEqual(["b-client"]);
  });
  it("shows nothing when no proposal failed today, and says so loudly when history could not load", () => {
    const { rerender } = render(<InflowSummary state={testState} now={NOW} check={testCheck} proposals={[]} />);
    expect(screen.queryByRole("alert")).toBeNull();
    rerender(<InflowSummary state={testState} now={NOW} check={testCheck} proposalsError="Could not load executed and failed proposals: boom" />);
    expect(screen.getByRole("alert").textContent).toContain("Today's counts may be low");
  });
});
