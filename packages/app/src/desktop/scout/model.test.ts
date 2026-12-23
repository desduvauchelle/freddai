import { describe, expect, it, vi } from "vitest";
import { fixtureState, FIXTURE_NOW } from "./fixture";
import { bucketStats, countsText, currentSince, fmtDuration, fmtTime, handledGroups, bucketsAssignableTo, bucketCoversSource, isUnboundBucket, priorityOf, bucketsForSource, defaultBucketSourceIds, matchBucket, ownerFor, userExcluded, pipelineCounts, recentRuns, relTime, toCheckGroups, waitingItems } from "./model";
import type { Bucket, Item } from "./types";

const s = fixtureState();
const bucket = (id: string) => s.buckets.buckets.find(b => b.id === id)!;
const item = (id: string) => s.items.items.find(i => i.id === id)!;

describe("pipelineCounts", () => {
  it("counts the fixture window", () => {
    expect(pipelineCounts(s, currentSince(s))).toMatchObject({ in: 142, sorted: 142, handled: 118, waiting: 15, toCheck: 9, buckets: 7 });
  });
  it("a later window shrinks the counts", () => { expect(pipelineCounts(s, FIXTURE_NOW).in).toBe(0); });
});

describe("toCheckGroups", () => {
  const groups = toCheckGroups(s);
  it("orders client requests first, then bugs, then by bucket priority", () => {
    expect(groups.map(g => g.bucket.name)).toEqual(["Client requests", "Bug reports", "Sales inquiries", "Cold outreach"]);
  });
  it("has lead, more and group action labels", () => {
    expect(groups.map(g => g.groupAction)).toEqual(["Approve all 3", "Review all 2", "Approve all 2", "Decline all 2"]);
    expect(groups[0].lead.title).toMatch(/Roadmap Tax/);
    expect(groups[0].more.map(i => i.title)).toEqual(["Mantle Tax wants the site copy changed", "CBAS asks about their invoice"]);
  });
});

describe("handled, waiting, strips", () => {
  it("groups handled by bucket with counts text", () => {
    const g = handledGroups(s);
    const by = (n: string) => g.find(x => x.bucket.name === n)!;
    expect(g.reduce((n, x) => n + x.items.length, 0)).toBe(118);
    expect(by("Newsletters").countsText).toBe("38 archived · 3 unsubscribed");
    expect(by("Support email").countsText).toBe("14 answered · 14 tickets filed");
    expect(by("Cold outreach").countsText).toBe("10 declined · 2 muted");
    expect(by("Meeting follow-ups").countsText).toBe("6 meetings · 11 tasks");
  });
  it("lists waiting items", () => {
    expect(waitingItems(s)).toHaveLength(15);
  });
  it("countsText ignores items without a run", () => { expect(countsText([item("w-1")])).toBe(""); });
});

describe("bucketStats", () => {
  it("computes Support email stats like the design", () => {
    const st = bucketStats(bucket("b-support"), s);
    expect(st).toMatchObject({ handledThisWeek: 41, vsLastWeek: 12, waitingForCheck: 0, timeSavedText: "2 h 50 m" });
    expect(st.sentAsDrafted.text).toBe("38 of 41");
    expect(recentRuns(bucket("b-support"), s, 3)).toHaveLength(3);
  });
});

describe("matchBucket and ownerFor", () => {
  const steven = item("tc-6");
  it("matches a positive case with reasons and steps", () => {
    const m = matchBucket(bucket("b-sales"), steven, s);
    expect(m.matches).toBe(true);
    expect(m.reasons.join(" ")).toMatch(/mentions/);
    expect(m.stepsPreview).toHaveLength(bucket("b-sales").steps.length);
  });
  it("matches Support email on a customer help email, skill assumed true", () => {
    const sup = s.items.items.find(i => i.ownerBucketId === "b-support")!;
    const r = matchBucket(bucket("b-support"), sup, s);
    expect(r.matches).toBe(true);
    expect(r.reasons.some(x => x.startsWith("skill: "))).toBe(true);
  });
  it("does not match internal senders or unwatched sources", () => {
    const sup = s.items.items.find(i => i.ownerBucketId === "b-support")!;
    const internal: Item = { ...sup, from: { name: "Colleague", email: "sam@livecase.com" } };
    const r = matchBucket(bucket("b-support"), internal, s);
    expect(r.matches).toBe(false);
    expect(r.reasons.join(" ")).toMatch(/sender/);
    expect(r.stepsPreview).toEqual([]);
    expect(matchBucket(bucket("b-support"), { ...sup, sourceId: "src-gmail-rs" }, s).matches).toBe(false);
  });
  it("any/all, attachment and is_in operators", () => {
    const b: Bucket = { ...bucket("b-sales"), sourceIds: [steven.sourceId], conditions: { match: "any", rules: [{ id: "1", field: "from", op: "is_in", value: "@nobody.example, boisestate.example" }, { id: "2", field: "attachment", op: "is", value: "yes" }] } };
    expect(matchBucket(b, steven, s).matches).toBe(true);
    const all: Bucket = { ...b, conditions: { match: "all", rules: [b.conditions.rules[0], { ...b.conditions.rules[1], value: "no" }] } };
    expect(matchBucket(all, steven, s).matches).toBe(false);
  });
  it("ownerFor picks the first enabled bucket by priority and skips disabled or suggested ones", () => {
    const first = bucket("b-sales");
    const dup: Bucket = { ...first, id: "dup", name: "Dup", priority: first.priority + 100 };
    expect(ownerFor(steven, [dup, first], s.items.sources)?.id).toBe("b-sales");
    expect(ownerFor(steven, [{ ...first, enabled: false }, dup], s.items.sources)?.id).toBe("dup");
    expect(ownerFor(steven, [{ ...first, suggested: true }], s.items.sources)).toBeUndefined();
    expect(ownerFor(steven, [{ ...dup, priority: -1 }, first], s.items.sources)?.id).toBe("dup");
  });
  it("ownerFor never picks a bucket the user removed the email from (examples.negative)", () => {
    const first = bucket("b-sales");
    const dup: Bucket = { ...first, id: "dup", name: "Dup", priority: first.priority + 100 };
    const removed: Bucket = { ...first, examples: { positive: [], negative: [steven.id] } };
    expect(userExcluded(removed, steven.id)).toBe(true);
    expect(userExcluded(removed, "other")).toBe(false);
    expect(ownerFor(steven, [removed, dup], s.items.sources)?.id).toBe("dup");
    expect(ownerFor(steven, [removed], s.items.sources)).toBeUndefined();
  });
  describe("strict source scope (a bucket's rules apply only to its listed inboxes)", () => {
    const first = bucket("b-sales");
    const src = steven.sourceId;
    const other = "src-other-inbox";
    const mkb = (id: string, priority: number, sourceIds: string[]): Bucket => ({ ...first, id, name: id, priority, sourceIds });
    it("an unbound bucket with the best priority is not the owner and not in alsoFits", () => {
      const unbound = mkb("unbound", -5, []);
      const scoped = mkb("scoped", 1, [src]);
      expect(ownerFor(steven, [unbound, scoped], s.items.sources)?.id).toBe("scoped");
      expect(ownerFor(steven, [unbound], s.items.sources)).toBeUndefined();
      expect(matchBucket(unbound, steven, s).matches).toBe(false);
      const m = matchBucket(scoped, steven, { ...s, buckets: { ...s.buckets, buckets: [unbound, scoped] } });
      expect(m.matches).toBe(true);
      expect(m.alsoFits.map(b => b.id)).toEqual([]);
    });
    it("identical buckets on different inboxes never see each other's mail", () => {
      const a = mkb("on-a", 1, [src]);
      const b = mkb("on-b", 0, [other]);
      expect(ownerFor(steven, [a, b], s.items.sources)?.id).toBe("on-a");
      expect(ownerFor({ ...steven, sourceId: other }, [a, b], s.items.sources)?.id).toBe("on-b");
      expect(matchBucket(a, steven, { ...s, buckets: { ...s.buckets, buckets: [a, b] } }).alsoFits).toEqual([]);
      expect(matchBucket(b, { ...steven, sourceId: other }, { ...s, buckets: { ...s.buckets, buckets: [a, b] } }).alsoFits).toEqual([]);
    });
    it("two buckets on one inbox: one owner (lowest priority, file order on a tie), the other only in alsoFits", () => {
      const a = mkb("a", 2, [src]);
      const b = mkb("b", 1, [src]);
      expect(ownerFor(steven, [a, b], s.items.sources)?.id).toBe("b");
      expect(matchBucket(b, steven, { ...s, buckets: { ...s.buckets, buckets: [a, b] } }).alsoFits.map(x => x.id)).toEqual(["a"]);
      expect(ownerFor(steven, [mkb("t1", 3, [src]), mkb("t2", 3, [src])], s.items.sources)?.id).toBe("t1");
    });
    it("mail with no sourceId is owned by no bucket", () => {
      expect(ownerFor({ ...steven, sourceId: "" }, [mkb("a", 1, [src])], s.items.sources)).toBeUndefined();
      expect(ownerFor({ ...steven, sourceId: undefined as unknown as string }, [mkb("a", 1, [src])], s.items.sources)).toBeUndefined();
    });
    it("workspaceId (null or any value) has no effect on matching", () => {
      for (const workspaceId of [null, "ws-nowhere", steven.workspaceId]) expect(ownerFor(steven, [{ ...mkb("a", 1, [src]), workspaceId }], s.items.sources)?.id).toBe("a");
    });
    it("a missing or NaN priority sorts as 0, like Rust unwrap_or(0.0)", () => {
      const nop = { ...mkb("nop", 0, [src]), priority: undefined as unknown as number };
      const nan = { ...mkb("nan", 0, [src]), priority: NaN };
      expect(priorityOf(nop)).toBe(0);
      expect(priorityOf(nan)).toBe(0);
      expect(ownerFor(steven, [mkb("five", 5, [src]), nop], s.items.sources)?.id).toBe("nop");
      expect(ownerFor(steven, [nop, mkb("neg", -1, [src])], s.items.sources)?.id).toBe("neg");
      expect(ownerFor(steven, [nop, mkb("zero", 0, [src])], s.items.sources)?.id).toBe("nop");
      expect(ownerFor(steven, [mkb("zero", 0, [src]), nan], s.items.sources)?.id).toBe("zero");
    });
  });
});

describe("formatting", () => {
  it("formats durations and times", () => {
    expect(fmtDuration(160)).toBe("2 h 40 m");
    expect(fmtDuration(120)).toBe("2 h");
    expect(fmtDuration(45)).toBe("45 m");
    expect(fmtTime(new Date(2026, 10, 16, 8, 5).getTime())).toBe("8:05 AM");
    expect(fmtTime(new Date(2026, 10, 16, 15, 0).getTime())).toBe("3:00 PM");
  });
  it("formats relative times", () => {
    const m = (n: number) => FIXTURE_NOW - n * 60_000;
    expect(relTime(m(4), FIXTURE_NOW)).toBe("4 min ago");
    expect(relTime(m(130), FIXTURE_NOW)).toBe("2 h ago");
    expect(relTime(new Date(2026, 10, 15, 22).getTime(), FIXTURE_NOW)).toBe("yesterday");
    expect(relTime(new Date(2026, 10, 1, 9).getTime(), FIXTURE_NOW)).toBe("Nov 1");
  });
});

describe("bucketsForSource", () => {
  const mk = (id: string, sourceIds: string[]): Bucket => ({ ...bucket("b-events"), id, sourceIds });
  const list = [mk("a", ["s1"]), mk("b", ["s2"]), mk("any", []), mk("both", ["s1", "s2"])];
  it("keeps the buckets of that one account, drops stale multi-inbox buckets, other accounts' and unbound buckets", () => {
    // "both" is stale two-inbox data: a bucket belongs to exactly one inbox, so it covers neither.
    expect(bucketsForSource(list, "s1").map(b => b.id)).toEqual(["a"]);
    expect(bucketsForSource(list, "s2").map(b => b.id)).toEqual(["b"]);
  });
  it("no source or all = every bucket", () => {
    expect(bucketsForSource(list, undefined)).toHaveLength(4);
    expect(bucketsForSource(list, "all")).toHaveLength(4);
  });
});

describe("defaultBucketSourceIds", () => {
  const src = (id: string, over: object = {}) => ({ ...s.items.sources[0]!, id, kind: "gmail" as const, paused: false, removed: false, ...over });
  const sources = [src("slack1", { kind: "slack" }), src("g1", { paused: true }), src("g2"), src("g3")];
  it("is the selected account, else the first active Gmail source, else none", () => {
    expect(defaultBucketSourceIds(sources, "g3")).toEqual(["g3"]);
    expect(defaultBucketSourceIds(sources, "all")).toEqual(["g2"]);
    expect(defaultBucketSourceIds(sources)).toEqual(["g2"]);
    expect(defaultBucketSourceIds([sources[0]!])).toEqual([]);
  });
});

describe("bucketsAssignableTo (the account ownership rule)", () => {
  const mk = (id: string, sourceIds: string[]): Bucket => ({ ...bucket("b-events"), id, sourceIds });
  const list = [mk("a", ["s1"]), mk("b", ["s2"]), mk("any", []), mk("both", ["s1", "s2"])];
  it("an email sees only buckets that list its account, never another account's or an unbound one", () => {
    expect(bucketsAssignableTo({ id: "x", sourceId: "s1" }, list).map(b => b.id)).toEqual(["a"]);
    expect(bucketsAssignableTo({ id: "y", sourceId: "s2" }, list).map(b => b.id)).toEqual(["b"]);
  });
  it("a selection across two accounts has no bucket (one bucket = one inbox); within one account it sees that account's buckets", () => {
    expect(bucketsAssignableTo([{ id: "x", sourceId: "s1" }, { id: "y", sourceId: "s2" }], list).map(b => b.id)).toEqual([]);
    expect(bucketsAssignableTo([{ id: "x", sourceId: "s1" }, { id: "z", sourceId: "s1" }], list).map(b => b.id)).toEqual(["a"]);
  });
  it("an email with no account is covered by no bucket, with a named warning", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(bucketsAssignableTo({ id: "z", sourceId: "" }, list).map(b => b.id)).toEqual([]);
    expect(warn).toHaveBeenCalledWith("scout.bucket_assign.no_account", expect.objectContaining({ itemIds: ["z"] }));
    warn.mockRestore();
  });
  it("matchBucket and the helper share one predicate", () => {
    for (const b of list) expect(bucketCoversSource(b, "s1")).toBe(matchBucket(b, { ...item(s.items.items[0]!.id), sourceId: "s1" }, s).reasons.every(r => r !== "source is not watched by this bucket"));
  });
});

describe("bucketCoversSource (the one strict scope rule, twin of Rust bucket_covers_source)", () => {
  it("empty sourceIds and a missing account cover nothing; otherwise membership", () => {
    expect(bucketCoversSource({ sourceIds: [] }, "A")).toBe(false);
    expect(bucketCoversSource({ sourceIds: [] }, undefined)).toBe(false);
    expect(bucketCoversSource({ sourceIds: ["A"] }, "")).toBe(false);
    expect(bucketCoversSource({ sourceIds: ["A"] }, undefined)).toBe(false);
    expect(bucketCoversSource({ sourceIds: ["A"] }, "A")).toBe(true);
    expect(bucketCoversSource({ sourceIds: ["A"] }, "B")).toBe(false);
    expect(isUnboundBucket({ sourceIds: [] })).toBe(true);
    expect(isUnboundBucket({ sourceIds: ["A"] })).toBe(false);
  });
});
