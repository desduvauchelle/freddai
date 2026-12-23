import { describe, expect, it } from "vitest";
import { checkGroups, checkTotals, groupByBucket, hasBucket, noBucketItems } from "./inflow-model";
import { testCheck, testState } from "./test-state";
import type { Item, ScoutState } from "../types";

const withItems = (extra: Partial<Item>[]): ScoutState => {
  const base = testState.items.items.find(i => i.id === "c1")!;
  return { ...testState, items: { ...testState.items, items: [...testState.items.items, ...extra.map(e => ({ ...base, ...e }))] } };
};

describe("checkGroups", () => {
  it("splits one bucket into a group per workspace", () => {
    const groups = checkGroups(testState, testCheck);
    expect(groups.map(g => g.key)).toEqual(["b-client|w-lc", "b-client|w-pa", "b-bug|w-lc"]);
    expect(groups[0]).toMatchObject({ workspace: { name: "LiveCase" } });
    expect(groups[0]).not.toHaveProperty("project");
  });

  it("keeps items of the same bucket and workspace together; other workspaces are separate groups", () => {
    const groups = checkGroups(withItems([{ id: "x1" }, { id: "x2", ownerBucketId: "b-news" }, { id: "x3", ownerBucketId: "b-news", workspaceId: "w-pa" }]), testCheck);
    expect(groups.find(g => g.key === "b-client|w-lc")!.items.map(i => i.id)).toEqual(["c1", "x1"]);
    expect(groups.slice(-2).map(g => g.key)).toEqual(["b-news|w-lc", "b-news|w-pa"]);
  });

  it("omits decided items", () => {
    const groups = checkGroups(testState, { ...testCheck, decisions: [{ itemId: "c1", action: "approve", at: 0 }] });
    expect(groups.map(g => g.key)).not.toContain("b-client|w-lc");
  });
});

describe("Inflow set: everything unprocessed from an active source", () => {
  it("includes brand-new items; with no owner bucket they group as Unsorted (empty bucketId)", () => {
    const state = withItems([{ id: "n1", status: "new", ownerBucketId: undefined, workspaceId: "w-lc" }]);
    const g = checkGroups(state, testCheck).find(x => x.key === "|w-lc")!;
    expect(g.items.map(i => i.id)).toEqual(["n1"]);
    expect(g.bucketId).toBe("");
    expect(g.bucket).toBeUndefined();
    expect(checkTotals(state, testCheck).left).toBe(checkTotals(testState, testCheck).left + 1);
  });

  it("excludes items from paused or removed sources, but keeps items whose source is unknown", () => {
    const sources = testState.items.sources.map(s => (s.id === "s-github" ? { ...s, paused: true } : s.id === "s-slack" ? { ...s, removed: true } : s));
    const state = { ...withItems([{ id: "n1", status: "new", sourceId: "s-slack" }, { id: "n2", status: "new", sourceId: "gone" }, { id: "gx", status: "new", sourceId: "s-github" }]) };
    state.items = { ...state.items, sources };
    const ids = checkGroups(state, testCheck).flatMap(g => g.items.map(i => i.id));
    expect(ids).not.toContain("gx"); // s-github is paused
    expect(ids).not.toContain("n1"); // s-slack is removed
    expect(ids).toContain("n2"); // unknown source counts as active
  });

  it("excludes new items decided in this check and keeps totals consistent", () => {
    const state = withItems([{ id: "n1", status: "new" }]);
    const check = { ...testCheck, decisions: [{ itemId: "n1", action: "ignore" as const, at: 0 }] };
    expect(checkGroups(state, check).flatMap(g => g.items.map(i => i.id))).not.toContain("n1");
    const t = checkTotals(state, check);
    expect(t).toMatchObject({ checked: 1, left: checkTotals(testState, testCheck).left });
    expect(t.total).toBe(t.left + 1);
  });
});

describe("owner bucket out of scope for the item's account", () => {
  const scoped = (state: ScoutState, bucketId: string, sourceIds: string[]): ScoutState =>
    ({ ...state, buckets: { ...state.buckets, buckets: state.buckets.buckets.map(b => (b.id === bucketId ? { ...b, sourceIds } : b)) } });
  const base = withItems([{ id: "f1", ownerBucketId: "b-news", sourceId: "s-gmail-b", status: "new" }, { id: "f2", ownerBucketId: "b-news", sourceId: "s-gmail-a", status: "new" }]);
  const state = scoped(base, "b-news", ["s-gmail-a"]);

  it("hasBucket is false for an owner that does not cover the item's source (unbound included), true for an in-scope owner", () => {
    const f1 = state.items.items.find(i => i.id === "f1")!;
    const f2 = state.items.items.find(i => i.id === "f2")!;
    expect(hasBucket(state, f1)).toBe(false);
    expect(hasBucket(state, f2)).toBe(true);
    // A stale bucket that still lists two inboxes owns nothing (a bucket belongs to exactly one inbox).
    expect(hasBucket(scoped(base, "b-news", ["s-gmail-a", "s-gmail-b"]), f1)).toBe(false);
    expect(hasBucket(scoped(base, "b-news", ["s-gmail-a", "s-gmail-b"]), f2)).toBe(false);
    expect(hasBucket(scoped(base, "b-news", []), f1)).toBe(false);
    expect(hasBucket(scoped(base, "b-news", []), f2)).toBe(false);
    expect(hasBucket(state, { ...f2, sourceId: undefined })).toBe(false);
  });

  it("lists the item under No bucket and makes no section for the foreign bucket", () => {
    expect(noBucketItems(state, testCheck).map(i => i.id)).toContain("f1");
    expect(noBucketItems(state, testCheck).map(i => i.id)).not.toContain("f2");
    const groups = checkGroups(state, testCheck);
    const f1Group = groups.find(g => g.items.some(i => i.id === "f1"))!;
    expect(f1Group.bucketId).toBe("");
    expect(f1Group.bucket).toBeUndefined();
    expect(groups.find(g => g.items.some(i => i.id === "f2"))!.bucketId).toBe("b-news");
  });

  it("groupByBucket leaves handled history alone (it groups by the stored owner)", () => {
    expect([...groupByBucket([{ ...state.items.items[0]!, ownerBucketId: "b-news" }]).keys()]).toEqual(["b-news"]);
  });
});
