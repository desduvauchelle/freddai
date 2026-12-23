import { describe, expect, it } from "vitest";
import { feedBuckets, feedChips, feedDayLabel, feedDomain, feedHeadline, feedHue, feedInitials, feedMoney, feedOrderFromSubject, feedRelativeTime, feedUnreadCount, filterFeed, groupFeed, markEntriesRead, mergeFeed, type FeedEntry } from "./feed-model";

const NOW = new Date(2026, 10, 18, 15, 0).getTime(); // Wed 18 Nov 2026, 15:00 local
const MIN = 60_000, HOUR = 3_600_000, DAY = 86_400_000;
const iso = (ago: number) => new Date(NOW - ago).toISOString();
const entry = (id: string, ago: number, bucketId = "b1", over: Partial<FeedEntry> = {}): FeedEntry => ({
  id, itemId: `i-${id}`, account: "a@x.example", threadId: "t", messageId: "m", bucketId, bucketName: bucketId.toUpperCase(), fromName: "Ann Lee", fromEmail: "ann@acme.example",
  subject: "s", summary: "sum", highlights: [], receivedAt: iso(ago), createdAt: iso(ago), ...over,
});

describe("feedRelativeTime", () => {
  it("is compact within a day and names yesterday and weekdays", () => {
    expect(feedRelativeTime(iso(10_000), NOW)).toBe("now");
    expect(feedRelativeTime(iso(5 * MIN), NOW)).toBe("5m");
    expect(feedRelativeTime(iso(2 * HOUR), NOW)).toBe("2h");
    expect(feedRelativeTime(iso(DAY), NOW)).toBe("Yesterday");
    expect(feedRelativeTime(iso(3 * DAY), NOW)).toBe("Sun");
    expect(feedRelativeTime(iso(20 * DAY), NOW)).toBe("Oct 29");
    expect(feedRelativeTime(iso(400 * DAY), NOW)).toMatch(/2025$/);
  });
  it("treats just before midnight as yesterday, not hours ago", () => {
    const now = new Date(2026, 10, 18, 0, 30).getTime();
    expect(feedRelativeTime(new Date(2026, 10, 17, 23, 0).toISOString(), now)).toBe("Yesterday");
  });
});

describe("date dividers", () => {
  it("labels Today, Yesterday, Earlier this week, then the month", () => {
    expect(feedDayLabel(iso(HOUR), NOW)).toBe("Today");
    expect(feedDayLabel(iso(DAY), NOW)).toBe("Yesterday");
    expect(feedDayLabel(iso(4 * DAY), NOW)).toBe("Earlier this week");
    expect(feedDayLabel(iso(20 * DAY), NOW)).toBe("October 2026");
  });
  it("groups consecutive entries under one divider", () => {
    const g = groupFeed([entry("a", HOUR), entry("b", 2 * HOUR), entry("c", DAY), entry("d", 3 * DAY), entry("e", 4 * DAY)], NOW);
    expect(g.map(x => [x.label, x.entries.map(e => e.id)])).toEqual([["Today", ["a", "b"]], ["Yesterday", ["c"]], ["Earlier this week", ["d", "e"]]]);
  });
});

describe("bucket filter", () => {
  const list = [entry("a", HOUR, "news"), entry("b", 2 * HOUR, "bank"), entry("c", 3 * HOUR, "news")];
  it("filters by bucket and All keeps everything", () => {
    expect(filterFeed(list, "news").map(e => e.id)).toEqual(["a", "c"]);
    expect(filterFeed(list, undefined)).toHaveLength(3);
  });
  it("lists only buckets that have entries, with counts", () => {
    expect(feedBuckets(list)).toEqual([{ id: "news", name: "NEWS", count: 2 }, { id: "bank", name: "BANK", count: 1 }]);
  });
});

describe("mergeFeed and avatars", () => {
  it("dedupes by id (incoming wins) and keeps newest first", () => {
    const merged = mergeFeed([entry("a", HOUR), entry("b", 2 * HOUR)], [entry("c", 30 * MIN), entry("b", 2 * HOUR, "b1", { summary: "new" })]);
    expect(merged.map(e => e.id)).toEqual(["c", "a", "b"]);
    expect(merged.find(e => e.id === "b")!.summary).toBe("new");
  });
  it("derives initials, domain and a stable hue", () => {
    expect(feedInitials("Ann Lee", "a@x.example")).toBe("AL");
    expect(feedInitials("UPS", "u@ups.example")).toBe("UP");
    expect(feedInitials("", "northwind@bank.example")).toBe("NO");
    expect(feedDomain("Ann@Acme.Example")).toBe("acme.example");
    expect(feedHue("ann@acme.example")).toBe(feedHue("ANN@acme.example"));
    expect(feedHue("ann@acme.example")).toBeGreaterThanOrEqual(0);
  });
});

describe("feed helpers for the redesigned card", () => {
  it("feedChips caps at two, drops URLs and restating chips, truncates long ones", () => {
    expect(feedChips({ highlights: ["Company: acme", "Project: x", "https://a.b/c", "Due Friday", "$12.40", "third", "x".repeat(80)] })).toEqual(["Due Friday", "$12.40"]);
    expect(feedChips({ highlights: ["x".repeat(80)] })[0]!.length).toBe(40);
  });
  it("feedMoney hides zero, negative and missing amounts", () => {
    expect(feedMoney(0, "USD")).toBeUndefined();
    expect(feedMoney(undefined)).toBeUndefined();
    expect(feedMoney(29.99, "USD")).toBe("$29.99");
  });
  it("feedOrderFromSubject reads status, count and category", () => {
    expect(feedOrderFromSubject("Ordered 1 item: Personal Care")).toEqual({ status: "ordered", count: 1, category: "Personal Care" });
    expect(feedOrderFromSubject("Delivered 2 items: Camera Accessories")?.status).toBe("delivered");
    expect(feedOrderFromSubject("Your statement")).toBeUndefined();
  });
  it("headline falls back to the subject; unread helpers", () => {
    expect(feedHeadline({ headline: "", subject: "Hi" })).toBe("Hi");
    expect(feedHeadline({ headline: "Key fact", subject: "Hi" })).toBe("Key fact");
    const es = [{ id: "a" }, { id: "b", read: true }] as FeedEntry[];
    expect(feedUnreadCount(es)).toBe(1);
    expect(feedUnreadCount(markEntriesRead(es))).toBe(0);
    expect(feedUnreadCount(markEntriesRead(es, new Set(["zzz"])))).toBe(1);
  });
});
