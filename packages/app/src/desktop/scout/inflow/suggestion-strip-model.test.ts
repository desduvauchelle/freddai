import { describe, expect, it } from "vitest";
import { suggestionStripEntries, visibleEntries, STRIP_CAP } from "./suggestion-strip-model";
import { testState } from "./test-state";
import type { Bucket, Item, ScoutState } from "../types";

const item = (id: string, sourceId: string): Item => ({ id, sourceId, type: "email", title: id, workspaceId: "w-lc", status: "new", lane: "focus", receivedAt: 1, followThrough: false, pinned: false, data: { kind: "notification", app: "x" } } as Item);
const sugg = (id: string, matched: string[], over: Partial<Bucket> = {}): Bucket => ({ id, name: id, code: "XX", workspaceId: null, enabled: false, suggested: true, priority: 1, trigger: "new_message", sourceIds: [], conditions: { match: "all", rules: [] },
  steps: [], stopIf: [], followThrough: false, createdAt: 0, updatedAt: 0, suggestion: { pattern: id, summary: `about ${id}`, matchedItemIds: matched, detectedAt: "", windowDays: 30, status: "pending" }, ...over });
const stateOf = (buckets: Bucket[]): ScoutState => ({ ...testState, items: { ...testState.items, items: [item("a1", "s-gmail-lc"), item("a2", "s-gmail-lc"), item("b1", "s-gmail-pa")] }, buckets: { ...testState.buckets, buckets } });

describe("suggestionStripEntries", () => {
  const st = stateOf([sugg("s1", ["a1", "a2", "b1"]), sugg("s2", ["b1"])]);
  it("is relevant by matched items of the selected account, with the count for that account", () => {
    const r = suggestionStripEntries(st, "s-gmail-lc");
    expect(r.map(e => [e.bucket.id, e.count])).toEqual([["s1", 2]]);
    expect(r[0]!.reason).toBe("about s1");
  });
  it("is not relevant for another account", () => {
    expect(suggestionStripEntries(st, "s-gmail-pa").map(e => e.bucket.id)).toEqual(["s1", "s2"]);
    expect(suggestionStripEntries(stateOf([sugg("s3", ["a1"])]), "s-gmail-pa")).toEqual([]);
  });
  it("is relevant by explicit sourceIds in scope, and not when scoped elsewhere", () => {
    const s = stateOf([sugg("s4", [], { sourceIds: ["s-gmail-pa"] })]);
    expect(suggestionStripEntries(s, "s-gmail-pa").map(e => e.bucket.id)).toEqual(["s4"]);
    expect(suggestionStripEntries(s, "s-gmail-lc")).toEqual([]);
  });
  it("'all' shows every pending suggestion; dismissed and accepted ones never show", () => {
    const dismissed = sugg("d", ["a1"]); dismissed.suggestion!.status = "dismissed";
    const accepted = sugg("e", ["a1"], { suggested: false });
    const all = suggestionStripEntries(stateOf([sugg("s1", ["a1"]), sugg("s2", []), dismissed, accepted]), "all");
    expect(all.map(e => e.bucket.id)).toEqual(["s1", "s2"]);
  });
  it("caps at 3 in state order and expands to all", () => {
    const entries = suggestionStripEntries(stateOf(["p", "q", "r", "t", "u"].map(n => sugg(n, ["a1"]))), "all");
    expect(visibleEntries(entries, false).map(e => e.bucket.id)).toEqual(["p", "q", "r"]);
    expect(STRIP_CAP).toBe(3);
    expect(visibleEntries(entries, true)).toHaveLength(5);
  });
});
