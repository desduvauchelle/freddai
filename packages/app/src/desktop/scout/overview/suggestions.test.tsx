import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Overview, SuggestionsRow } from "./Overview";
import { makeTestState } from "./test-state";
import { unbucketedEmails } from "../inflow/inflow-model";
import type { ScoutState } from "../types";

afterEach(cleanup);

describe("Suggestions content (shown inside the Inflow page)", () => {
  it("the Overview no longer renders a suggestions row or a Suggestions toggle", () => {
    render(<Overview state={makeTestState()} now={0} onOpenItem={vi.fn()} onOpenInflow={vi.fn()} onSeeWrapUp={vi.fn()} />);
    expect(screen.queryByTestId("suggestions-row")).toBeNull();
    expect(screen.queryByTestId("suggestions-toggle")).toBeNull();
  });

  it("says so when there is nothing to suggest, with no Find / starter buttons", () => {
    const s: ScoutState = makeTestState();
    s.buckets.buckets = s.buckets.buckets.filter(b => !b.suggested);
    s.items.items = s.items.items.map(i => ({ ...i, suggestion: undefined }));
    render(<SuggestionsRow state={s} onOpenItem={vi.fn()} />);
    expect(screen.getByTestId("suggestions-empty")).toBeTruthy();
    expect(screen.queryByTestId("find-new-suggestions")).toBeNull();
    expect(screen.queryByText("Add starter buckets")).toBeNull();
  });

  it("with a suggested item the row lists it and opens it; Back to inflow calls onClose", () => {
    const s = makeTestState();
    s.items.items = s.items.items.map(i => i.id === "i1" ? { ...i, suggestion: { text: "Can draft a reply", confidence: 0.86 } } : i);
    const onOpenItem = vi.fn(), onClose = vi.fn();
    render(<SuggestionsRow state={s} onOpenItem={onOpenItem} onClose={onClose} />);
    fireEvent.click(screen.getByRole("button", { name: s.items.items.find(i => i.id === "i1")!.title }));
    expect(onOpenItem).toHaveBeenCalledWith("i1");
    fireEvent.click(screen.getByTestId("suggestions-back"));
    expect(onClose).toHaveBeenCalled();
  });

  it("scopes the count to emails no existing bucket owns", () => {
    const s = makeTestState();
    const all = unbucketedEmails(s);
    const bucketId = s.buckets.buckets[0]!.id;
    const owned = { ...s, items: { ...s.items, items: s.items.items.map(i => i.id === all[0]!.id ? { ...i, ownerBucketId: bucketId } : i.id === "i2" ? { ...i, ownerBucketId: "gone-bucket" } : i) } };
    const ids = unbucketedEmails(owned).map(i => i.id);
    expect(ids).not.toContain(all[0]!.id);
    expect(unbucketedEmails(owned).length).toBe(all.length - 1);
    // A slack item (i2) is never in scope; an email owned by a deleted bucket still is.
    const stale = { ...s, items: { ...s.items, items: s.items.items.map(i => i.id === all[0]!.id ? { ...i, ownerBucketId: "gone-bucket" } : i) } };
    expect(unbucketedEmails(stale).map(i => i.id)).toContain(all[0]!.id);
  });
});
