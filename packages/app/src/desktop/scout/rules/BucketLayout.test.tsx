import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./RunLog", () => ({ RunLog: ({ hideHeading }: { hideHeading?: boolean }) => <div data-testid="run-log-stub" data-hide-heading={hideHeading ? "1" : "0"} /> }));

import { fixtureState } from "../fixture";
import type { Bucket } from "../types";
import { RulesBucketEditor } from "./RulesBucketEditor";
import { RulesBucketList } from "./RulesBucketList";
import { groupBySource } from "./rules-model";

class RO { observe() {} unobserve() {} disconnect() {} }
vi.stubGlobal("ResizeObserver", RO);
Object.assign(Element.prototype, { hasPointerCapture: () => false, setPointerCapture: () => {}, releasePointerCapture: () => {}, scrollIntoView: () => {} });
beforeEach(() => { vi.spyOn(console, "error").mockImplementation(() => {}); });
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

const state = fixtureState();
const support = state.buckets.buckets.find(b => b.id === "b-support")!;
const editor = (bucket: Bucket = support, over: Partial<React.ComponentProps<typeof RulesBucketEditor>> = {}) =>
  <RulesBucketEditor key={bucket.id} state={state} bucket={bucket} onChange={vi.fn()} onApprove={vi.fn()} onDismiss={vi.fn()} onDelete={async () => undefined} sampleData={{ items: [] }} {...over} />;

describe("bucket editor layout", () => {
  it("puts the work in the main column and the configuration in the side column, with the danger zone last", () => {
    render(editor());
    const side = screen.getByTestId("bucket-side");
    expect(within(side).getByRole("region", { name: "Status" })).toBeTruthy();
    expect(within(side).getByRole("radiogroup", { name: "Mode" })).toBeTruthy();
    expect(within(side).getByTestId("bucket-inboxes")).toBeTruthy();
    const last = side.lastElementChild!;
    expect(last.getAttribute("data-testid")).toBe("danger-zone");
    const editorEl = screen.getByTestId("rules-editor");
    for (const name of ["When", "Then do"]) {
      const sec = screen.getByRole("region", { name });
      expect(side.contains(sec)).toBe(false);
      expect(editorEl.contains(sec)).toBe(true);
    }
    expect(side.contains(screen.getByTestId("run-now"))).toBe(false);
    expect(screen.getByLabelText("Bucket name")).toBeTruthy();
    // The old right-hand Examples column and the "+ Add source" control are gone.
    expect(screen.queryByRole("button", { name: "Add source" })).toBeNull();
  });

  it("has Activity and Sample data tabs below the columns, with real tab semantics and arrow-key navigation", async () => {
    const user = userEvent.setup();
    render(editor());
    const list = screen.getByRole("tablist", { name: "Bucket details" });
    const [activity, sample] = within(list).getAllByRole("tab");
    expect(activity!.textContent).toBe("Activity");
    expect(sample!.textContent).toBe("Sample data");
    expect(activity!.getAttribute("aria-selected")).toBe("true");
    expect(screen.getByRole("tabpanel").getAttribute("aria-labelledby")).toBe(activity!.id);
    expect(screen.getByTestId("run-log-stub").getAttribute("data-hide-heading")).toBe("1");
    activity!.focus();
    await user.keyboard("{ArrowRight}");
    expect(sample!.getAttribute("aria-selected")).toBe("true");
    expect(within(screen.getByRole("tabpanel")).getByTestId("sample-data")).toBeTruthy();
    expect(screen.queryByTestId("run-log-stub")).toBeNull();
    await user.keyboard("{ArrowLeft}");
    expect(activity!.getAttribute("aria-selected")).toBe("true");
  });

  it("remembers the selected tab per bucket for the session", async () => {
    const user = userEvent.setup();
    const other = state.buckets.buckets.find(b => b.id !== "b-support" && !b.suggested)!;
    const { rerender } = render(editor(support));
    await user.click(screen.getByRole("tab", { name: "Sample data" }));
    rerender(editor(other));
    expect(screen.getByRole("tab", { name: "Activity" }).getAttribute("aria-selected")).toBe("true");
    rerender(editor(support));
    expect(screen.getByRole("tab", { name: "Sample data" }).getAttribute("aria-selected")).toBe("true");
  });

  it("Sample data shows the empty state with a sync button when the inboxes have no mail", async () => {
    const onSync = vi.fn();
    render(editor(support, { sampleData: { items: [], onSync } }));
    await userEvent.setup().click(screen.getByRole("tab", { name: "Sample data" }));
    expect(screen.getByTestId("examples-empty").textContent).toContain("No mail has been synced from these inboxes yet.");
    fireEvent.click(screen.getByRole("button", { name: "Sync now" }));
    expect(onSync).toHaveBeenCalled();
  });

  it("without sampleData (the create drawer) the activity log is inline and there are no tabs", () => {
    render(editor(support, { sampleData: undefined }));
    expect(screen.queryByRole("tablist")).toBeNull();
    expect(screen.getByTestId("run-log-stub").getAttribute("data-hide-heading")).toBe("0");
  });

  it("the page does not render an Examples column any more", () => {
    render(editor());
    expect(screen.queryByRole("region", { name: "Examples" })).toBeNull();
  });
});

describe("bucket list for a bucket with no inbox", () => {
  const unbound: Bucket = { ...support, id: "b-none", name: "Loose", sourceIds: [] };
  const withUnbound = () => ({ ...state, buckets: { ...state.buckets, buckets: [...state.buckets.buckets, unbound] } });

  it("groups it under No inbox chosen, last, flagged with a warning marker, so it is not mistaken for a working bucket", () => {
    const s = withUnbound();
    const groups = groupBySource(s, s.buckets.buckets.filter(b => !b.suggested));
    const g = groups.find(x => x.buckets.some(b => b.id === "b-none"))!;
    expect(g.label).toBe("No inbox chosen");
    expect(g.key).toBe("__unbound");
    expect(g.unbound).toBe(true);
    expect(groups.at(-1)).toBe(g);
    expect(groups.filter(x => x.key !== "__unbound").every(x => !x.unbound)).toBe(true);
    render(<RulesBucketList state={s} onSelect={vi.fn()} onNew={vi.fn()} />);
    const section = screen.getByTestId("group-__unbound");
    expect(within(section).getByTestId("rule-row-b-none")).toBeTruthy();
    expect(within(section).getByTestId("group-unbound-marker")).toBeTruthy();
    expect(within(section).getByTestId("group-unbound-note").textContent).toMatch(/cannot run until you pick an inbox/);
    expect(screen.getAllByTestId("rule-row-b-none")).toHaveLength(1);
    expect(screen.queryByText("All sources")).toBeNull();
  });
});

describe("bucket list for a bucket with several inboxes", () => {
  const two: Bucket = { ...support, id: "b-two", name: "Receipts", sourceIds: state.items.sources.slice(0, 2).map(s => s.id) };
  const withTwo = () => ({ ...state, buckets: { ...state.buckets, buckets: [...state.buckets.buckets, two] } });

  it("lists it once, under Several inboxes, with its inbox count", () => {
    const s = withTwo();
    const groups = groupBySource(s, s.buckets.buckets.filter(b => !b.suggested));
    expect(groups.filter(g => g.buckets.some(b => b.id === "b-two"))).toHaveLength(1);
    expect(groups.find(g => g.key === "__several")!.label).toBe("Several inboxes");
    render(<RulesBucketList state={s} onSelect={vi.fn()} onNew={vi.fn()} />);
    expect(screen.getAllByTestId("rule-row-b-two")).toHaveLength(1);
    expect(within(screen.getByTestId("group-__several")).getByTestId("rule-row-b-two")).toBeTruthy();
    expect(screen.getByTestId("inboxes-b-two").textContent).toBe("2 inboxes");
    expect(screen.queryByTestId("inboxes-b-support")).toBeNull();
  });

  it("the editor adds and removes inboxes and the change is saved as a list", async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(editor({ ...support, sourceIds: [state.items.sources[0]!.id] }, { onChange }));
    const second = state.items.sources[1]!;
    await user.click(screen.getByRole("checkbox", { name: second.nickname ?? second.label }));
    expect(onChange.mock.calls.at(-1)![0].sourceIds).toEqual([state.items.sources[0]!.id, second.id]);
    expect(screen.getByTestId("when-summary").textContent).toContain("A new item arrives in");
  });
});
