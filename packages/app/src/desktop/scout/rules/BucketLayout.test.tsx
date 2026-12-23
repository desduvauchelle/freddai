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
    expect(screen.getByTestId("examples-empty").textContent).toContain("No mail has been synced from this inbox yet.");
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

describe("bucket list: one inbox per bucket", () => {
  const [src0, src1] = [state.items.sources[0]!, state.items.sources[1]!];
  // Two buckets with the same name on different inboxes: each is listed under its own inbox.
  const a: Bucket = { ...support, id: "b-rec-a", name: "Receipts", sourceIds: [src0.id] };
  const b: Bucket = { ...support, id: "b-rec-b", name: "Receipts", sourceIds: [src1.id] };
  const withBoth = () => ({ ...state, buckets: { ...state.buckets, buckets: [...state.buckets.buckets, a, b] } });

  it("lists same-named buckets once each under their own inbox: no 'Several inboxes' group and no 'N inboxes' chip", () => {
    const s = withBoth();
    const groups = groupBySource(s, s.buckets.buckets.filter(x => !x.suggested));
    expect(groups.find(g => g.buckets.some(x => x.id === "b-rec-a"))!.key).toBe(src0.id);
    expect(groups.find(g => g.buckets.some(x => x.id === "b-rec-b"))!.key).toBe(src1.id);
    expect(groups.some(g => g.key === "__several")).toBe(false);
    render(<RulesBucketList state={s} onSelect={vi.fn()} onNew={vi.fn()} />);
    expect(screen.queryByText("Several inboxes")).toBeNull();
    expect(screen.queryByText(/\d inboxes/)).toBeNull();
    expect(within(screen.getByTestId(`group-${src0.id}`)).getByTestId("rule-row-b-rec-a")).toBeTruthy();
    expect(within(screen.getByTestId(`group-${src1.id}`)).getByTestId("rule-row-b-rec-b")).toBeTruthy();
  });

  it("the editor shows its one inbox read-only: no checkboxes, one header chip, and the When line names it", () => {
    render(editor({ ...support, sourceIds: [src0.id] }));
    const card = screen.getByTestId("bucket-inboxes");
    expect(within(card).queryAllByRole("checkbox")).toHaveLength(0);
    expect(within(card).queryAllByRole("radio")).toHaveLength(0);
    expect(screen.getByTestId("bucket-inbox-line").textContent).toBe(`Inbox: ${src0.nickname ?? src0.label}`);
    expect(screen.getByTestId("bucket-header-inboxes").children).toHaveLength(1);
    expect(screen.getByTestId("when-summary").textContent).toBe(`A new item arrives in ${src0.nickname ?? src0.label}.`);
  });

  it("a bucket with no inbox yet gets a single-choice picker that sets exactly one inbox", async () => {
    const onChange = vi.fn();
    render(editor({ ...support, sourceIds: [] }, { onChange }));
    await userEvent.setup().click(screen.getByRole("radio", { name: src1.nickname ?? src1.label }));
    expect(onChange.mock.calls.at(-1)![0].sourceIds).toEqual([src1.id]);
  });
});
