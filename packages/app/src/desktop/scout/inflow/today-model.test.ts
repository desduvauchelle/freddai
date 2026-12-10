import { describe, expect, it } from "vitest";
import { nextMidnight, startOfToday, todaySummary, todayFailures, sourcesCaption, toCheckCaption } from "./today-model";
import { testCheck, testState } from "./test-state";
import { makeProposal } from "../fixture-proposals";
import type { Item, ScoutState } from "../types";

const NOW = new Date(2026, 10, 20, 15, 0).getTime();
const MIDNIGHT = new Date(2026, 10, 20, 0, 0).getTime();
const YESTERDAY = new Date(2026, 10, 19, 22, 0).getTime();
const TODAY = new Date(2026, 10, 20, 9, 0).getTime();

const base = testState.items.items.find(i => i.id === "c1")!;
const mk = (id: string, over: Partial<Item> = {}): Item => ({ ...base, id, title: id, status: "to_check", ownerBucketId: undefined, receivedAt: TODAY, workspaceId: "w-lc", sourceId: "s-gmail-lc", ...over });
const stateOf = (items: Item[], sources = testState.items.sources): ScoutState => ({ ...testState, items: { ...testState.items, items, sources } });
const check = { ...testCheck, decisions: [] };
const sum = (items: Item[], proposals = [] as ReturnType<typeof makeProposal>[], sources?: typeof testState.items.sources) => todaySummary(stateOf(items, sources), check, proposals, NOW);
const exec = (id: string, item: string, over = {}) => makeProposal({ id, item_id: item, bucket_id: "b-news", state: "executed", decided_at: TODAY, decided_by: "automatic", ...over });

describe("todaySummary", () => {
  it("counts only items received since local midnight in IN", () => {
    const t = sum([mk("a"), mk("b", { receivedAt: YESTERDAY }), mk("c", { receivedAt: MIDNIGHT })]);
    expect(t.in).toBe(2);
  });
  it("midnight boundary: 00:00:00.000 is today, 1 ms before is yesterday; the day rolls at next midnight", () => {
    expect(startOfToday(NOW)).toBe(MIDNIGHT);
    expect(sum([mk("a", { receivedAt: MIDNIGHT - 1 })]).in).toBe(0);
    expect(sum([mk("a", { receivedAt: MIDNIGHT })]).in).toBe(1);
    expect(nextMidnight(NOW)).toBe(new Date(2026, 10, 21).getTime());
    const after = todaySummary(stateOf([mk("a")]), check, [], nextMidnight(NOW) + 1000);
    expect(after.in).toBe(0);
    expect(after.startOfDay).toBe(nextMidnight(NOW));
  });
  it("an auto-executed proposal whose item is gone counts in IN, SORTED and HANDLED", () => {
    const t = sum([mk("a")], [exec("p1", "gone-1")]);
    expect(t.in).toBe(2);
    expect(t.sorted).toBe(1);
    expect(t.handled).toBe(1);
    expect(t.handledBuckets).toBe(1);
  });
  it("an approved (user) proposal counts as handled once, even with the item still listed as handled", () => {
    const t = sum([mk("a", { status: "handled", ownerBucketId: "b-client", run: { bucketId: "b-client", status: "done", startedAt: TODAY, endedAt: TODAY, steps: [] } })],
      [exec("p1", "a", { bucket_id: "b-client", decided_by: "user" })]);
    expect(t.handled).toBe(1);
    expect(t.handledBuckets).toBe(1);
  });
  it("proposals executed yesterday or only pending do not count; undone ones do not count", () => {
    const t = sum([], [exec("p1", "g1", { decided_at: YESTERDAY }), makeProposal({ id: "p2", item_id: "g2" }), exec("p3", "g3", { state: "undone" })]);
    expect(t).toMatchObject({ in: 0, handled: 0 });
  });
  it("a gone item executed today counts in IN even if it was received earlier (a proposal has no received time)", () => {
    expect(sum([], [exec("p1", "old-mail", { created_at: YESTERDAY })]).in).toBe(1);
  });
  it("items handled today by status count; yesterday's do not; no timestamp falls back to received time", () => {
    const t = sum([
      mk("h1", { status: "handled", run: { bucketId: "b-news", status: "done", startedAt: TODAY, endedAt: TODAY, steps: [] }, ownerBucketId: "b-news" }),
      mk("h2", { status: "done", receivedAt: YESTERDAY, timeline: [{ at: YESTERDAY, label: "Approved by you" }] }),
      mk("h3", { status: "done", receivedAt: YESTERDAY, timeline: [{ at: TODAY, label: "Approved by you" }] }),
      mk("h4", { status: "handled" }),
    ]);
    expect(t.handled).toBe(3);
  });
  it("SORTED counts routed items and the workspaces and inboxes among them, not the global lists", () => {
    const t = sum([mk("a", { ownerBucketId: "b-news" }), mk("b", { ownerBucketId: "b-bug", workspaceId: "w-pa" }), mk("c")]);
    expect(t).toMatchObject({ in: 3, sorted: 2, sortedWorkspaces: 2, sortedInboxes: 1 });
    expect(sum([mk("a", { ownerBucketId: "deleted-bucket" })]).sorted).toBe(0);
  });
  it("WAITING counts old waiting items too", () => {
    expect(sum([mk("w1", { status: "waiting", receivedAt: YESTERDAY }), mk("w2", { status: "waiting" })]).waiting).toBe(2);
  });
  it("TO CHECK is all open items, split new today / older", () => {
    const t = sum([mk("n1"), mk("n2", { status: "new" }), mk("o1", { receivedAt: YESTERDAY }), mk("done", { status: "done" })]);
    expect(t).toMatchObject({ toCheck: 3, toCheckNew: 2, toCheckOlder: 1 });
    expect(toCheckCaption(t)).toBe("2 new today, 1 older");
  });
  it("the source caption counts active sources of all non-removed ones; paused and removed are not active", () => {
    const [s1, s2, s3, s4] = testState.items.sources;
    const t = sum([], [], [s1!, { ...s2!, paused: true, added: true }, { ...s3!, removed: true }, s4!]);
    expect(t).toMatchObject({ activeSources: 2, totalSources: 3 });
    expect(sourcesCaption(t)).toBe("from 2 of 3 sources");
  });
  it("items from paused sources are not IN", () => {
    const [s1, s2] = testState.items.sources;
    expect(sum([mk("a", { sourceId: s2!.id })], [], [s1!, { ...s2!, paused: true }]).in).toBe(0);
  });
});

describe("todayFailures", () => {
  const failed = (id: string, error: string, over = {}) => makeProposal({ id, item_id: id, state: "failed", decided_at: TODAY, results: [{ step_id: "s1", claim_id: null, state: "failed", error }], ...over });
  it("groups failed proposals of today by reason, most frequent first, top 3 plus other", () => {
    const list = [
      ...Array.from({ length: 19 }, (_, i) => failed(`u${i}`, "Page did not confirm unsubscribe")),
      failed("g1", "composio: GMAIL_SEND_EMAIL -> HTTP 200"), failed("g2", "composio: GMAIL_SEND_EMAIL -> HTTP 200"),
      failed("x1", "boom A"), failed("x2", "boom B"),
      failed("old", "Page did not confirm unsubscribe", { decided_at: YESTERDAY }),
    ];
    const f = todayFailures(list, MIDNIGHT);
    expect(f.total).toBe(23);
    expect(f.reasons).toEqual([{ text: "Page did not confirm unsubscribe", count: 19 }, { text: "composio: GMAIL_SEND_EMAIL -> HTTP 200", count: 2 }, { text: "boom A", count: 1 }]);
    expect(f.other).toBe(1);
    expect(f.bucketId).toBe("b-client");
  });
  it("is empty when nothing failed today, and shows even when every tile is 0", () => {
    expect(todayFailures([failed("o", "x", { decided_at: YESTERDAY })], MIDNIGHT).total).toBe(0);
    const t = sum([], [failed("f1", "Nope")]);
    expect(t).toMatchObject({ in: 0, handled: 0, toCheck: 0 });
    expect(t.failures.total).toBe(1);
  });
  it("uses a held reason or a stated unknown when the host gave no step error", () => {
    expect(todayFailures([makeProposal({ id: "z", item_id: "z", state: "failed", decided_at: TODAY, results: [] })], MIDNIGHT).reasons[0]!.text).toBe("Failed without an error message");
  });
});
