import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ExamplesColumn } from "./ExamplesColumn";
import { bucket, emailItem, slackItem, todoItem } from "../item/test-items";
import type { Bucket } from "../types";

afterEach(cleanup);
const items = [emailItem, slackItem, todoItem];

function Harness({ initial, onChange }: { initial: Bucket; onChange?: (b: Bucket) => void }) {
  const [b, setB] = useState(initial);
  return <ExamplesColumn bucket={b} items={items} onChange={n => { setB(n); onChange?.(n); }} />;
}
const pick = (title: string) => fireEvent.click(screen.getByRole("checkbox", { name: new RegExp(title) }));

describe("ExamplesColumn", () => {
  it("marks selected items positive and negative, with badges and tab counts", () => {
    const onChange = vi.fn();
    render(<Harness initial={bucket} onChange={onChange} />);
    pick("pilot pricing");
    expect(screen.getByText("1 selected")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Mark positive" }));
    expect(onChange.mock.calls[0]![0].examples).toEqual({ positive: [emailItem.id], negative: [] });
    pick("export format");
    fireEvent.click(screen.getByRole("button", { name: "Mark negative" }));
    expect(onChange.mock.calls[1]![0].examples).toEqual({ positive: [emailItem.id], negative: [slackItem.id] });
    expect(screen.getByRole("tab", { name: "Positive 1" })).toBeTruthy();
    expect(screen.getByRole("tab", { name: "Negative 1" })).toBeTruthy();
    expect(screen.getByText("Positive", { selector: "[data-slot=badge]" })).toBeTruthy();
    expect(screen.queryByText("1 selected")).toBeNull();
  });

  it("moves an item between lists and clears the selection", () => {
    render(<Harness initial={{ ...bucket, examples: { positive: [emailItem.id], negative: [] } }} />);
    pick("pilot pricing");
    fireEvent.click(screen.getByRole("button", { name: "Mark negative" }));
    expect(screen.getByRole("tab", { name: "Positive 0" })).toBeTruthy();
    expect(screen.getByRole("tab", { name: "Negative 1" })).toBeTruthy();
  });

  it("removes labelled items from the Positive tab and shows unavailable ids", () => {
    const onChange = vi.fn();
    render(<Harness initial={{ ...bucket, examples: { positive: [emailItem.id, "gone-1"], negative: [] } }} onChange={onChange} />);
    fireEvent.mouseDown(screen.getByRole("tab", { name: "Positive 2" }), { button: 0 });
    expect(screen.getByText("Unavailable item")).toBeTruthy();
    fireEvent.click(screen.getByRole("checkbox", { name: "Select all" }));
    expect(screen.getByText("2 selected")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Remove" }));
    expect(onChange.mock.calls[0]![0].examples).toEqual({ positive: [], negative: [] });
    expect(screen.getByRole("tab", { name: "Positive 0" })).toBeTruthy();
  });

  it("opens on Positive with the suggestion caption for a pending suggestion", () => {
    const suggested: Bucket = { ...bucket, suggested: true, suggestion: { pattern: "p", summary: "s", matchedItemIds: [], detectedAt: "2026-11-16T00:00:00Z", windowDays: 7, status: "pending" }, examples: { positive: [emailItem.id], negative: [] } };
    render(<Harness initial={suggested} />);
    expect(screen.getByRole("tab", { name: "Positive 1" }).getAttribute("data-state")).toBe("active");
    expect(screen.getByText("Why I suggested this")).toBeTruthy();
    cleanup();
    render(<Harness initial={bucket} />);
    expect(screen.getByRole("tab", { name: "All" }).getAttribute("data-state")).toBe("active");
    expect(screen.getByText("Live preview: what this bucket would catch")).toBeTruthy();
  });

  it("falls back to the suggestion snapshot for ids that are not Scout items", () => {
    const suggested: Bucket = {
      ...bucket, suggested: true,
      suggestion: { pattern: "p", summary: "s", matchedItemIds: ["gmail:src:m1", "gmail:src:m2"], matched: [{ id: "gmail:src:m1", from: "Stripe", subject: "Your receipt #1", receivedAt: "2026-11-16T10:00:00Z", action: "archived" }], detectedAt: "2026-11-16T00:00:00Z", windowDays: 7, status: "pending" },
      examples: { positive: ["gmail:src:m1", "gmail:src:m2"], negative: [] },
    };
    render(<Harness initial={suggested} />);
    expect(screen.getByText("Stripe")).toBeTruthy();
    expect(screen.getByText("Your receipt #1")).toBeTruthy();
    // m2 is in neither items nor the snapshot: still unavailable.
    expect(screen.getAllByText("Unavailable item")).toHaveLength(1);
  });
});


describe("example rows", () => {
  it("opens the email when a row is clicked, and resolves items outside the recent window", async () => {
    const { render, screen, fireEvent } = await import("@testing-library/react");
    const { ExamplesColumn } = await import("./ExamplesColumn");
    const open = vi.fn();
    const old = { id: "old1", sourceId: "s", type: "email", title: "Old pitch", workspaceId: "w", projectId: "p", status: "new", receivedAt: Date.parse("2026-11-01"),
      lane: "focus", followThrough: false, pinned: false, from: { name: "Adzo Media", email: "contact@adzomedia.com" } } as unknown as import("../types").Item;
    const bucket = { id: "b", name: "Cold pitches", code: "CP", enabled: false, priority: 0, trigger: "new_message", sourceIds: [], conditions: { match: "all", rules: [] }, steps: [],
      stopIf: [], followThrough: false, createdAt: 0, updatedAt: 0, examples: { positive: ["old1"], negative: [] },
      suggested: true, suggestion: { pattern: "x", summary: "x", matchedItemIds: ["old1"], status: "pending", matched: [{ id: "old1", from: "Unknown sender", subject: "Old pitch", receivedAt: "2026-11-01T00:00:00Z" }] } } as unknown as import("../types").Bucket;
    render(<ExamplesColumn bucket={bucket} items={[]} allItems={[old]} onChange={() => {}} onOpenItem={open} />);
    expect(screen.getByText("Adzo Media")).toBeTruthy();
    expect(screen.queryByText("Unknown sender")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /Open Adzo Media: Old pitch/ }));
    expect(open).toHaveBeenCalledWith("old1");
  });

  it("shows sender, subject and preview on each row", () => {
    const withPreview = { ...emailItem, preview: "We would like to pilot LiveCase" };
    render(<ExamplesColumn bucket={bucket} items={[withPreview]} onChange={() => {}} />);
    const row = screen.getByTestId(`example-row-${emailItem.id}`);
    expect(row.textContent).toContain("Steven Hyde");
    expect(row.textContent).toContain("Steven Hyde wants pilot pricing");
    expect(row.textContent).toContain("We would like to pilot LiveCase");
  });
});
