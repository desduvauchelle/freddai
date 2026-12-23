import { describe, expect, it } from "vitest";
import { FIXTURE_NOW, fixtureState } from "./fixture";
import { currentSince, pipelineCounts } from "./model";
import { parseBucketsFile, parseChecksFile, parseItemsFile } from "./store";

describe("fixtureState", () => {
  const s = fixtureState();
  const since = currentSince(s);
  const c = pipelineCounts(s, since);
  it("is deterministic and labeled sample", () => {
    expect(s.sample).toBe(true);
    expect(JSON.stringify(fixtureState())).toBe(JSON.stringify(s));
    expect(new Date(FIXTURE_NOW).getHours()).toBe(8);
    expect(new Date(since).getHours()).toBe(23);
  });
  it("reproduces the design numbers", () => {
    // 7 distinct inboxes, not the design's 9: a bucket belongs to exactly one inbox, so mail it owns sits in that inbox (the design literal below stays 9).
    expect(c).toMatchObject({ in: 142, handled: 118, waiting: 15, toCheck: 9, buckets: 7, sources: 7, workspaces: 4 });
    expect(s.checks.checks.at(-1)!.counts).toMatchObject({ in: 142, handled: 118, waiting: 15, toCheck: 9, buckets: 7, sources: 9, workspaces: 4 });
  });
  it("has 12 buckets, 11 on, plus 3 suggested", () => {
    const real = s.buckets.buckets.filter(b => !b.suggested);
    expect(real).toHaveLength(12);
    expect(real.filter(b => b.enabled)).toHaveLength(11);
    expect(s.buckets.buckets.filter(b => b.suggested).map(b => b.name)).toEqual(["Event & summit invites", "Demo bookings", "GitHub notices"]);
  });
  it("has 9 sources, 4 expanded workspaces, and every item in its inbox's workspace", () => {
    expect(s.items.sources).toHaveLength(9);
    const open = s.items.workspaces.filter(w => !w.collapsed);
    expect(open.map(w => w.name)).toEqual(["LiveCase", "Recursive Solutions", "Parent Association", "Personal"]);
    const wsOf = new Map(s.items.sources.map(x => [x.id, x.workspaceId]));
    for (const i of s.items.items) expect(i.workspaceId, i.id).toBe(wsOf.get(i.sourceId));
    expect(JSON.stringify(s)).not.toContain("projectId");
    expect("projects" in s.items).toBe(false);
  });
  it("round-trips through the strict parsers", () => {
    expect(() => parseItemsFile(JSON.stringify(s.items))).not.toThrow();
    expect(() => parseBucketsFile(JSON.stringify(s.buckets))).not.toThrow();
    expect(() => parseChecksFile(JSON.stringify(s.checks))).not.toThrow();
  });
  it("has unique ids and valid references", () => {
    const ids = s.items.items.map(i => i.id);
    expect(new Set(ids).size).toBe(ids.length);
    const ws = new Set(s.items.workspaces.map(w => w.id)), src = new Set(s.items.sources.map(x => x.id)), bk = new Set(s.buckets.buckets.map(b => b.id));
    for (const i of s.items.items) { expect(ws.has(i.workspaceId), i.id).toBe(true); expect(src.has(i.sourceId), i.id).toBe(true); if (i.ownerBucketId) expect(bk.has(i.ownerBucketId), i.id).toBe(true); }
  });
});
