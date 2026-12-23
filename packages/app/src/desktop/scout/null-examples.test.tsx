import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@freddai/shared/agent/client", () => ({ launchThread: vi.fn(), queueMessage: vi.fn(), respond: vi.fn(), stop: vi.fn() }));
vi.mock("@freddai/shared/agent/useFreddaiSnapshot", () => ({ useFreddaiSnapshot: () => ({ db: null, error: null, refresh: async () => {} }) }));
vi.mock("../ui-error", () => ({ reportUiError: vi.fn() }));
import { reportUiError } from "../ui-error";
import { ItemThreadPanel, type ItemThreadPanelProps } from "./item/ItemThreadPanel";
import { ExamplesColumn } from "./rules/ExamplesColumn";
import { bucket, emailItem, NOW, slackItem, source, testItems, workspace } from "./item/test-items";
import { exampleOf, removeArchivedExample, addArchivedExamples } from "./buckets/bucket-model";
import { userExcluded, isUntouchedBucket } from "./model";
import { normalizeBucketExamples, parseBucketsFile, resetReportedExampleDamageForTests } from "./store";
import type { Bucket } from "./types";

afterEach(cleanup);
beforeEach(() => { vi.mocked(reportUiError).mockClear(); resetReportedExampleDamageForTests(); });

// Shapes seen in the user's real scout-buckets.json (serde_json IndexMut turned a null `examples` into this).
const mkTripleNull = () => ({ positive: null, negative: null, archived: null }) as unknown as Bucket["examples"];
const shapes: [string, Bucket][] = [
  ["examples: null", { ...bucket, examples: null as unknown as Bucket["examples"] }],
  ["positive/negative/archived all null", { ...bucket, examples: mkTripleNull() }],
  ["examples absent", (({ examples: _e, ...rest }) => rest)({ ...bucket, examples: undefined }) as Bucket],
];

describe("buckets whose examples lists are null", () => {
  it.each(shapes)("userExcluded and exampleOf do not throw for %s", (_n, b) => {
    expect(userExcluded(b, "x")).toBe(false);
    expect(exampleOf(b, "x")).toBeNull();
    expect(isUntouchedBucket({ ...b, description: "", whenText: "", doText: "", skillCheck: undefined, suggestion: undefined, conditions: { match: "all", rules: [] } })).toBe(true);
    expect(() => addArchivedExamples(b, [])).not.toThrow();
    expect(removeArchivedExample(b, "m")).toBe(b);
  });
});

describe("normalizeBucketExamples", () => {
  const repair = (examples: unknown) => { const o: Record<string, unknown> = { id: "b", examples }; return { changed: normalizeBucketExamples(o), o }; };
  it("repairs each malformed shape", () => {
    expect(repair(null).o).toEqual({ id: "b" });
    expect(repair({ positive: null, negative: null, archived: null })).toMatchObject({ changed: true, o: { examples: { positive: [], negative: [] } } });
    expect(repair({ positive: null, negative: null, archived: null }).o.examples).not.toHaveProperty("archived");
    expect(repair({ positive: ["a"], negative: "x" }).o.examples).toEqual({ positive: ["a"], negative: [] });
    expect(repair({ positive: [], negative: [], archived: null }).o.examples).toEqual({ positive: [], negative: [] });
  });
  it("is idempotent and leaves good data (and its identity) alone", () => {
    const good = { positive: ["a"], negative: ["b"], archived: [{ messageId: "m" }] };
    const r = repair(good);
    expect(r.changed).toBe(false);
    expect(r.o.examples).toBe(good);
    const o: Record<string, unknown> = { id: "b", examples: mkTripleNull() };
    expect(normalizeBucketExamples(o)).toBe(true);
    expect(normalizeBucketExamples(o)).toBe(false);
    const benign = { positive: ["a"], negative: [], archived: null };
    const ob: Record<string, unknown> = { id: "b", examples: benign };
    expect(normalizeBucketExamples(ob)).toBe(false);
    expect(ob.examples).toBe(benign);
    expect(benign).toEqual({ positive: ["a"], negative: [] });
    expect(repair({ positive: [], negative: [], archived: "x" }).changed).toBe(true);
    expect(repair(null).changed).toBe(false);
    expect(repair("str").changed).toBe(true);
    expect(normalizeBucketExamples({ id: "b" })).toBe(false);
  });
  it("parseBucketsFile repairs and reports damaged buckets, naming them", () => {
    const raw = JSON.stringify({ version: 2, rulesLearned: [], buckets: [{ ...bucket, id: "bad1", examples: mkTripleNull() }, { ...bucket, id: "bad2", examples: { positive: "x", negative: [] } }, { ...bucket, id: "ok", examples: { positive: ["a"], negative: [] } }] });
    const parsed = parseBucketsFile(raw);
    expect(parsed.buckets[0]!.examples).toEqual({ positive: [], negative: [] });
    expect(parsed.buckets[1]!.examples).toEqual({ positive: [], negative: [] });
    expect(parsed.buckets[2]!.examples).toEqual({ positive: ["a"], negative: [] });
    expect(reportUiError).toHaveBeenCalledTimes(1);
    expect(vi.mocked(reportUiError).mock.calls[0]![0]).toBe("scout.buckets.malformed_examples");
    expect(vi.mocked(reportUiError).mock.calls[0]![2]).toMatchObject({ bucketIds: ["bad1", "bad2"] });
    vi.mocked(reportUiError).mockClear();
    parseBucketsFile(JSON.stringify({ version: 2, rulesLearned: [], buckets: [{ ...bucket, examples: { positive: [], negative: [] } }] }));
    expect(reportUiError).not.toHaveBeenCalled();
  });
  const file = (...bs: unknown[]) => JSON.stringify({ version: 2, rulesLearned: [], buckets: bs });
  it("archived: null with good lists is not reported and readers work", () => {
    const parsed = parseBucketsFile(file({ ...bucket, id: "g", examples: { positive: ["a"], negative: ["b"], archived: null } }));
    expect(reportUiError).not.toHaveBeenCalled();
    const b = parsed.buckets[0]!;
    expect(userExcluded(b, "x")).toBe(false);
    expect(exampleOf(b, "a")).not.toBeUndefined();
    expect(() => addArchivedExamples(b, [])).not.toThrow();
  });
  it("reports once per damage signature across repeated parses, again when the damaged set changes", () => {
    const raw = file({ ...bucket, id: "t", examples: mkTripleNull() });
    parseBucketsFile(raw); parseBucketsFile(raw); parseBucketsFile(raw);
    expect(reportUiError).toHaveBeenCalledTimes(1);
    parseBucketsFile(file({ ...bucket, id: "t", examples: mkTripleNull() }, { ...bucket, id: "u", examples: { positive: [], negative: 5 } }));
    expect(reportUiError).toHaveBeenCalledTimes(2);
    expect(vi.mocked(reportUiError).mock.calls[1]![2]).toMatchObject({ bucketIds: ["t", "u"] });
  });
});

describe("render regressions: a bucket with {positive:null,negative:null,archived:null}", () => {
  const bad: Bucket = { ...bucket, id: "bkt-1796758069143", examples: mkTripleNull() };
  it("opening an unowned, classified email renders the panel (ItemThreadPanel > ItemLeft > ClosestBuckets)", () => {
    const item = { ...emailItem, ownerBucketId: undefined, reasoning: undefined, classifier: { model: "m", at: 1, bucketsRev: 1, choice: null, confidence: 0.4, refused: false, top: [{ bucketId: bad.id, name: "Closest one", p: 0.42 }, { bucketId: null, name: "Other", p: 0.1 }] } } as typeof emailItem;
    const itemsById = Object.fromEntries(Object.values(testItems).map(i => [i.id, i]));
    const props: ItemThreadPanelProps = { item, bucket: undefined, buckets: [bad, bucket], source, workspace, agentLabel: "Claude · Work", context: { itemId: item.id }, itemsById, now: NOW, chat: { accounts: [{ id: "a", name: "Claude · Work", provider: "claude" }] }, onClose: vi.fn(), onNavigate: vi.fn(), onDecision: vi.fn(), onToggleFollowThrough: vi.fn(), onDraftChange: vi.fn(), onThreadStarted: vi.fn(), onAction: vi.fn() };
    render(<ItemThreadPanel {...props} />);
    expect(screen.getByRole("region", { name: "Original" })).toBeTruthy();
    expect(screen.getByLabelText("Closest buckets").textContent).toContain("Closest one 42%");
    expect(screen.queryByRole("alert")).toBeNull();
  });
  it("Rules sample data tab renders", () => {
    render(<ExamplesColumn bucket={bad} items={[emailItem, slackItem]} onChange={vi.fn()} />);
    expect(screen.getByRole("tab", { name: "Positive 0" })).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });
});
