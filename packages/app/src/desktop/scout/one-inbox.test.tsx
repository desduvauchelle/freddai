/** A Scout bucket belongs to exactly ONE inbox: creators pick one, writes with several are refused, and no bucket view ever shows another inbox's mail. */
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fixtureState } from "./fixture";
import { reduce } from "./scout-reducer";
import { parseBucketsFile } from "./store";
import { itemBelongsToBucketInbox, multiInboxError } from "./model";
import { recentItemsFor } from "./rules/rules-model";
import { validatePatch } from "./rules/rules-chat-model";
import { ExamplesColumn } from "./rules/ExamplesColumn";
import { RunLog } from "./rules/RunLog";
import { RunNow } from "./rules/RunNow";
import { explainRunScope } from "./rules/run-bucket";
import { buildActivity } from "./activity/activity-model";
import { InflowInbox } from "./inflow/InflowInbox";
import { SuggestionStrip } from "./inflow/SuggestionStrip";
import { flatAllView } from "./inflow/test-view";
import { NOW, testCheck, testState } from "./inflow/test-state";
import { makeProposal } from "./fixture-proposals";
import type { ScoutAutoApi } from "./auto-api";
import type { Bucket, Item, ScoutState } from "./types";

afterEach(() => { cleanup(); localStorage.clear(); vi.restoreAllMocks(); });

const LC = "s-gmail-lc", PA = "s-gmail-pa";
const mail = (id: string, sourceId: string, over: Partial<Item> = {}): Item => ({
  id, sourceId, type: "email", title: `Subject ${id}`, workspaceId: "w-lc", status: "new", lane: "focus", receivedAt: NOW - 3_600_000, followThrough: false, pinned: false,
  data: { kind: "notification", app: "x" }, from: { name: `Sender ${id}`, email: `${id}@x.example` }, ...over,
});
const bucketOn = (id: string, name: string, sourceIds: string[], over: Partial<Bucket> = {}): Bucket => ({
  id, name, code: name.slice(0, 2).toUpperCase(), workspaceId: null, enabled: true, priority: 50, trigger: "new_message", sourceIds, conditions: { match: "all", rules: [] },
  steps: [], stopIf: [], followThrough: false, createdAt: 0, updatedAt: 0, ...over,
});

describe("itemBelongsToBucketInbox", () => {
  it("is true only for mail of the bucket's one inbox; a bucket with no inbox yet filters nothing", () => {
    expect(itemBelongsToBucketInbox(bucketOn("b", "B", [LC]), { sourceId: LC })).toBe(true);
    expect(itemBelongsToBucketInbox(bucketOn("b", "B", [LC]), { sourceId: PA })).toBe(false);
    expect(itemBelongsToBucketInbox(bucketOn("b", "B", []), { sourceId: PA })).toBe(true);
    expect(multiInboxError([LC, PA])).toBe("a bucket belongs to exactly one inbox (got 2)");
    expect(multiInboxError([LC])).toBeUndefined();
  });
});

describe("accepting a suggested bucket puts it in exactly one inbox", () => {
  const sug = (): Bucket => bucketOn("sg", "Receipts", [], { enabled: false, suggested: true, suggestion: { pattern: "r", summary: "s", matchedItemIds: ["a1", "a2", "a3", "b1"], matched: [{ id: "b1", from: "x", subject: "y", receivedAt: "2026-11-01T00:00:00Z", action: "archive" } as never], detectedAt: "2026-11-01T00:00:00Z", windowDays: 7, status: "pending" }, examples: { positive: ["a1", "a2", "a3", "b1"], negative: [] } });
  const st = (): ScoutState => ({ ...testState, items: { ...testState.items, items: [mail("a1", LC), mail("a2", LC), mail("a3", LC), mail("b1", PA)] }, buckets: { ...testState.buckets, buckets: [sug()] } });
  const accepted = (sourceId?: string, bucket: Bucket = sug()) => reduce({ ...st(), buckets: { ...testState.buckets, buckets: [bucket] } }, { type: "bucket_accept_suggested", id: "sg", sourceId, at: 5 }).buckets.buckets[0]!;

  it("All tab: the account with the most matched emails, and only its emails are attached", () => {
    const b = accepted("all");
    expect(b.sourceIds).toEqual([LC]);
    expect(b.suggestion!.matchedItemIds).toEqual(["a1", "a2", "a3"]);
    expect(b.examples!.positive).toEqual(["a1", "a2", "a3"]);
    expect(b.suggestion!.matched).toEqual([]);
    expect(b.suggestion!.status).toBe("approved");
  });
  it("a selected account tab wins over the majority", () => {
    const b = accepted(PA);
    expect(b.sourceIds).toEqual([PA]);
    expect(b.suggestion!.matchedItemIds).toEqual(["b1"]);
  });
  it("the suggestion's own account wins over the tab", () => {
    expect(accepted(PA, { ...sug(), sourceIds: [LC] }).sourceIds).toEqual([LC]);
  });
  it("the suggestion row shows where Add bucket will put it", () => {
    render(<SuggestionStrip state={st()} selected="all" />);
    expect(screen.getByTestId("strip-inbox-sg").textContent).toBe("Goes to Gmail · LiveCase");
    expect(screen.getByTestId("strip-suggestion-sg").textContent).toContain("3 emails");
  });
});

describe("writes with more than one inbox are refused", () => {
  it("bucket_patch and bucket_save leave state unchanged and log a named error; one inbox is fine", () => {
    const s = fixtureState();
    const b = s.buckets.buckets[0]!;
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(reduce(s, { type: "bucket_patch", id: b.id, patch: { sourceIds: [LC, PA] }, at: 1 })).toBe(s);
    expect(reduce(s, { type: "bucket_save", bucket: { ...b, sourceIds: [LC, PA] }, at: 1 })).toBe(s);
    expect(err).toHaveBeenCalledTimes(2);
    expect(reduce(s, { type: "bucket_patch", id: b.id, patch: { sourceIds: [PA] }, at: 1 })).not.toBe(s);
  });
  it("the Rules chat refuses a two-inbox patch (and a move of an inbox that is already set) in plain words", () => {
    const s = fixtureState();
    const b = s.buckets.buckets.find(x => x.sourceIds.length === 1)!;
    const other = s.items.sources.find(x => x.id !== b.sourceIds[0])!;
    expect(validatePatch({ sourceIds: [b.sourceIds[0], other.id] }, b, s.items.sources).errors.join(" ")).toContain("a bucket belongs to exactly one inbox (got 2)");
    expect(validatePatch({ sourceIds: [other.id] }, b, s.items.sources).errors.join(" ")).toContain("cannot move");
    expect(validatePatch({ sourceIds: [other.id] }, { ...b, sourceIds: [] }, s.items.sources)).toEqual({ patch: { sourceIds: [other.id] }, errors: [] });
  });
  it("loading a buckets file with a two-inbox bucket fails loudly, naming the field", () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const b = bucketOn("b", "B", [LC, PA]);
    expect(() => parseBucketsFile(JSON.stringify({ version: 2, buckets: [b], rulesLearned: [] }))).toThrow(/buckets\[0\]\.sourceIds a bucket belongs to exactly one inbox \(got 2\)/);
    expect(err.mock.calls[0]![1]).toContain("scout.bucket.multi_inbox");
  });
});

describe("a bucket never shows another inbox's mail, even with stale data", () => {
  const foreign = mail("foreign", PA, { title: "Foreign-account mail", ownerBucketId: "b-lc" });
  const own = mail("own", LC, { title: "Own-account mail", ownerBucketId: "b-lc" });
  const bucket = bucketOn("b-lc", "Receipts", [LC], { examples: { positive: ["own", "foreign"], negative: ["foreign"] } });
  const state: ScoutState = { ...testState, items: { ...testState.items, items: [own, foreign] }, buckets: { ...testState.buckets, buckets: [bucket] } };

  it("Examples (All, Positive, Negative) drop the foreign item", () => {
    render(<ExamplesColumn bucket={bucket} items={[own, foreign]} allItems={[own, foreign]} onChange={vi.fn()} />);
    expect(screen.getByTestId("example-row-own")).toBeTruthy();
    expect(screen.queryByTestId("example-row-foreign")).toBeNull();
    fireEvent.click(screen.getByRole("tab", { name: /^Positive/ }));
    expect(screen.getByTestId("example-row-own")).toBeTruthy();
    expect(screen.queryByTestId("example-row-foreign")).toBeNull();
    fireEvent.click(screen.getByRole("tab", { name: /^Negative/ }));
    expect(screen.queryByTestId("example-row-foreign")).toBeNull();
  });
  it("recentItemsFor and Run now's scope drop it", () => {
    expect(recentItemsFor(state, bucket).map(i => i.id)).toEqual(["own"]);
    expect(explainRunScope(bucket, [own, foreign]).targets.map(i => i.id)).toEqual(["own"]);
    expect(explainRunScope(bucket, [own, foreign]).skipped).toEqual([]);
  });
  it("Run now says 'matching emails' for the one inbox only", () => {
    const api = { state: vi.fn(), runItem: vi.fn() } as unknown as ScoutAutoApi;
    render(<RunNow bucket={{ ...bucket, steps: [{ id: "s", kind: "archive", label: "Archive" }] as never }} items={[own, foreign]} sources={testState.items.sources} api={api} auto={{ buckets: {} } as never} onFinished={async () => {}} />);
    expect(screen.getByRole("button", { name: "Run now on 1 emails" })).toBeTruthy();
  });
  it("the bucket's Activity log and the global Activity drop it", async () => {
    const ps = [makeProposal({ id: "pown", item_id: "own", bucket_id: "b-lc", state: "executed", created_at: 2000 }), makeProposal({ id: "pfor", item_id: "foreign", bucket_id: "b-lc", state: "executed", created_at: 1000 })];
    const api = { proposals: vi.fn(async () => ({ proposals: ps })), notePasses: vi.fn(async () => ({ passes: [] })) } as unknown as ScoutAutoApi;
    render(<RunLog bucketId="b-lc" bucket={bucket} items={[own, foreign]} api={api} />);
    await waitFor(() => expect(screen.getByTestId("log-row-pown")).toBeTruthy());
    expect(screen.queryByTestId("log-row-pfor")).toBeNull();
    const rows = buildActivity({ proposals: ps, passes: [], buckets: [bucket], items: [own, foreign], sources: testState.items.sources });
    expect(rows.map(r => r.id)).toEqual(["p-pown"]);
  });
  it("Inflow: the bucket's group lists only its own inbox's mail; every group header names its inbox; same-named buckets stay apart", () => {
    const twin = bucketOn("b-pa", "Receipts", [PA], { priority: 60 });
    const pa = mail("pa1", PA, { ownerBucketId: "b-pa", title: "PA receipt" });
    const s: ScoutState = { ...testState, items: { ...testState.items, items: [own, foreign, pa] }, buckets: { ...testState.buckets, buckets: [bucket, twin] } };
    render(<InflowInbox state={s} now={NOW} check={testCheck} onOpenItem={vi.fn()} onDecision={vi.fn()} onFinish={vi.fn()} onCreateBucket={vi.fn()} onMoveItem={vi.fn()} />);
    flatAllView();
    fireEvent.click(screen.getByRole("switch", { name: "Group by bucket" }));
    const lc = screen.getByTestId("inbox-section-b-lc"), paSec = screen.getByTestId("inbox-section-b-pa");
    expect(within(lc).getByTestId("group-inbox-b-lc").textContent).toContain("Gmail · LiveCase");
    expect(within(paSec).getByTestId("group-inbox-b-pa").textContent).toContain("Gmail · Parent Association");
    expect(within(lc).queryByText("Foreign-account mail")).toBeNull();
    expect(within(lc).getByText("Own-account mail")).toBeTruthy();
    expect(within(paSec).getByText("PA receipt")).toBeTruthy();
    expect(screen.getByTestId("inbox-section-none").textContent).toContain("Foreign-account mail"); // shown as No bucket, never under the wrong inbox
  });
});

describe("an enabled bucket is never saved without an inbox (the host rejects it)", () => {
  it("create_bucket with no source at all is a disabled draft; with a source it is enabled on exactly that one", () => {
    const s = fixtureState();
    const none = reduce({ ...s, items: { ...s.items, sources: [] } }, { type: "create_bucket", name: "x", at: 7 }).buckets.buckets.find(b => b.id === "bkt-7")!;
    expect(none).toMatchObject({ sourceIds: [], enabled: false });
    const one = reduce(s, { type: "create_bucket", name: "x", at: 8, sourceId: s.items.sources[1]!.id }).buckets.buckets.find(b => b.id === "bkt-8")!;
    expect(one).toMatchObject({ sourceIds: [s.items.sources[1]!.id], enabled: true });
  });
  it("create-from-archived-mail with no matching inbox is a disabled draft", () => {
    const b = reduce(testState, { type: "create_bucket_from_items", itemIds: [], at: 3, archived: [{ messageId: "m", account: "nobody@nowhere.example", subject: "s", from: "f", date: 1 } as never] }).buckets.buckets.find(x => x.id === "bkt-3")!;
    expect(b).toMatchObject({ sourceIds: [], enabled: false });
  });
  it("accepting a suggestion with no possible inbox, saving, enabling or bulk-switching-on an inbox-less bucket is refused or skipped", () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const bare = bucketOn("bare", "Bare", [], { enabled: false });
    const sug = bucketOn("sg", "Sug", [], { enabled: false, suggested: true, suggestion: { pattern: "p", summary: "s", matchedItemIds: [], detectedAt: "2026-11-01T00:00:00Z", windowDays: 7, status: "pending" } });
    const s: ScoutState = { ...testState, items: { ...testState.items, sources: [], items: [] }, buckets: { ...testState.buckets, buckets: [bare, sug] } };
    expect(reduce(s, { type: "bucket_accept_suggested", id: "sg", at: 1 })).toBe(s);
    expect(reduce(s, { type: "bucket_save", bucket: bare, at: 1 })).toBe(s);
    expect(reduce(s, { type: "bucket_patch", id: "bare", patch: { enabled: true }, at: 1 })).toBe(s);
    expect(reduce(s, { type: "bucket_bulk", ids: ["bare"], action: { kind: "on" }, at: 1 }).buckets.buckets.find(b => b.id === "bare")!.enabled).toBe(false);
    expect(err).toHaveBeenCalled();
  });
  it("a proposal's own source_id decides whether it shows in a bucket's Activity", () => {
    const b = bucketOn("b-lc", "R", [LC]);
    const ps = [makeProposal({ id: "a", item_id: "gone", bucket_id: "b-lc", source_id: LC } as never), makeProposal({ id: "z", item_id: "gone", bucket_id: "b-lc", source_id: PA } as never)];
    expect(buildActivity({ proposals: ps, passes: [], buckets: [b], items: [], sources: testState.items.sources }).map(r => r.id)).toEqual(["p-a"]);
  });
});
