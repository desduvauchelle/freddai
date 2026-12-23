import { describe, expect, it, vi } from "vitest";
import { fixtureState } from "./fixture";
import { reduce } from "./scout-reducer";
import { bucketCoversSource } from "./model";
import { applySourcePrefs, deriveSourcePrefs } from "./store";
import { isPendingSuggestion, liveBuckets, pendingSuggestions } from "./rules/rules-model";
import type { Bucket } from "./types";

const withSuggestion = (id: string): Bucket => ({ ...fixtureState().buckets.buckets.find(b => b.id === "b-events")!, id, suggestion: { pattern: "p", summary: "s", matchedItemIds: ["a"], detectedAt: "2026-01-01T00:00:00Z", windowDays: 30, status: "pending" } });

describe("bucket_dismiss_suggested", () => {
  it("keeps the bucket as a dismissed suggestion and hides it from every list", () => {
    const base = fixtureState();
    const s0 = { ...base, buckets: { ...base.buckets, buckets: [...base.buckets.buckets, withSuggestion("b-new")] } };
    const s1 = reduce(s0, { type: "bucket_dismiss_suggested", id: "b-new" });
    const b = s1.buckets.buckets.find(x => x.id === "b-new")!;
    expect(b).toMatchObject({ suggested: false, enabled: false, suggestion: { status: "dismissed" } });
    expect(isPendingSuggestion(b)).toBe(false);
    for (const list of [pendingSuggestions(s1), liveBuckets(s1)]) expect(list.some(x => x.id === "b-new")).toBe(false);
  });

  it("deletes a legacy suggested bucket that has no suggestion field", () => {
    const s0 = fixtureState();
    const id = s0.buckets.buckets.find(b => b.suggested && !b.suggestion)!.id;
    expect(reduce(s0, { type: "bucket_dismiss_suggested", id }).buckets.buckets.some(b => b.id === id)).toBe(false);
  });
});

describe("bucket_delete", () => {
  it("removes a plain bucket", () => {
    const s0 = fixtureState();
    const id = s0.buckets.buckets.find(b => !b.suggestion)!.id;
    const s1 = reduce(s0, { type: "bucket_delete", id });
    expect(s1.buckets.buckets.some(b => b.id === id)).toBe(false);
    expect(s1.buckets.buckets.length).toBe(s0.buckets.buckets.length - 1);
  });
  it("keeps a bucket with a suggestion as dismissed so it is not re-suggested", () => {
    const base = fixtureState();
    const s0 = { ...base, buckets: { ...base.buckets, buckets: [...base.buckets.buckets, withSuggestion("b-new")] } };
    const b = reduce(s0, { type: "bucket_delete", id: "b-new" }).buckets.buckets.find(x => x.id === "b-new")!;
    expect(b).toMatchObject({ enabled: false, suggestion: { status: "dismissed" } });
    expect(liveBuckets(reduce(s0, { type: "bucket_delete", id: "b-new" })).some(x => x.id === "b-new")).toBe(false);
  });
});

describe("decisions on new (unprocessed) items", () => {
  const newItem = (s: ReturnType<typeof fixtureState>, id: string) => s.items.items.find(i => i.id === id)!;
  it("per-item decisions work on a status new item exactly as on to_check", () => {
    const s0 = fixtureState();
    const id = "o-acme";
    expect(newItem(s0, id).status).toBe("needs_review");
    const asNew = { ...s0, items: { ...s0.items, items: s0.items.items.map(i => (i.id === id ? { ...i, status: "new" as const } : i)) } };
    const ignored = reduce(asNew, { type: "decision", itemId: id, action: "ignore", at: 1 });
    expect(newItem(ignored, id).status).toBe("ignored");
    expect(ignored.checks.checks.find(c => !c.finishedAt)!.decisions).toContainEqual({ itemId: id, action: "ignore", at: 1 });
    expect(newItem(reduce(asNew, { type: "decision", itemId: id, action: "not_now", at: 1 }), id).status).toBe("snoozed");
    expect(newItem(reduce(asNew, { type: "decision", itemId: id, action: "approve", at: 1 }), id).status).toMatch(/done|needs_review/);
  });
  it("a group action decides new items without an owner bucket, but not ones from a paused source", () => {
    const s0 = fixtureState();
    const items = s0.items.items.map(i => (i.id === "o-acme" ? { ...i, status: "new" as const, ownerBucketId: undefined, sourceId: "src-gmail-lc" } : i.id === "o-northwind" ? { ...i, status: "new" as const, ownerBucketId: undefined, sourceId: "paused-src", workspaceId: newItem(s0, "o-acme").workspaceId } : i));
    const sources = [...s0.items.sources, { ...s0.items.sources[0]!, id: "paused-src", paused: true }];
    const s1 = reduce({ ...s0, items: { ...s0.items, items, sources } }, { type: "group", bucketId: "", verb: "not_now", at: 5 });
    expect(newItem(s1, "o-acme").status).toBe("snoozed");
    expect(newItem(s1, "o-northwind").status).toBe("new");
  });
});

describe("move_item", () => {
  const base = () => fixtureState();
  it("refuses a bucket scoped to another account, for move_item and add_item_to_bucket", () => {
    const s = base();
    const item = s.items.items[0]!;
    const foreign = s.buckets.buckets.find(b => b.sourceIds.length && !b.sourceIds.includes(item.sourceId))!;
    expect(reduce(s, { type: "move_item", itemId: item.id, fromBucketId: "", toBucketId: foreign.id, at: 1 })).toBe(s);
    expect(reduce(s, { type: "add_item_to_bucket", itemId: item.id, bucketId: foreign.id, at: 1 })).toBe(s);
  });
  const pick = () => {
    const s = base();
    // One inbox per bucket: the target is another enabled bucket of the same inbox as the item.
    for (const item of s.items.items) {
      if (!item.ownerBucketId || !s.buckets.buckets.some(b => b.id === item.ownerBucketId)) continue;
      const to = s.buckets.buckets.find(b => b.id !== item.ownerBucketId && b.enabled && !b.suggested && bucketCoversSource(b, item.sourceId));
      if (to) return { s, item, from: item.ownerBucketId, to };
    }
    throw new Error("fixture has no item with two buckets on its inbox");
  };
  it("teaches both buckets (negative on the old, positive on the new) and changes the owner", () => {
    const { s, item, from, to } = pick();
    const out = reduce(s, { type: "move_item", itemId: item.id, fromBucketId: from, toBucketId: to.id, at: 5 });
    expect(out.items.items.find(i => i.id === item.id)).toMatchObject({ ownerBucketId: to.id, myCall: undefined, stoppedFor: undefined });
    expect(out.buckets.buckets.find(b => b.id === from)!.examples!.negative).toContain(item.id);
    expect(out.buckets.buckets.find(b => b.id === from)!.examples!.positive).not.toContain(item.id);
    expect(out.buckets.buckets.find(b => b.id === to.id)!.examples!.positive).toContain(item.id);
  });
  it("null target leaves the email without a bucket; unknown target changes nothing", () => {
    const { s, item, from } = pick();
    expect(reduce(s, { type: "move_item", itemId: item.id, fromBucketId: from, toBucketId: null, at: 5 }).items.items.find(i => i.id === item.id)!.ownerBucketId).toBeUndefined();
    expect(reduce(s, { type: "move_item", itemId: item.id, fromBucketId: from, toBucketId: "nope", at: 5 })).toBe(s);
  });
  it("remove then undo restores owner and example lists exactly (was none / was positive)", () => {
    for (const was of ["none", "positive"] as const) {
      const { s: s0, item, from } = pick();
      const s = reduce(s0, { type: "bucket_patch", id: from, patch: { examples: { positive: was === "positive" ? [item.id] : [], negative: [] } }, at: 1 });
      const bucket = (st: typeof s) => st.buckets.buckets.find(b => b.id === from)!;
      const removed = reduce(s, { type: "move_item", itemId: item.id, fromBucketId: from, toBucketId: null, at: 5 });
      expect(removed.items.items.find(i => i.id === item.id)!.ownerBucketId).toBeUndefined();
      expect(bucket(removed).examples!.negative).toContain(item.id);
      const undone = reduce(removed, { type: "move_item", itemId: item.id, fromBucketId: "", toBucketId: from, at: 6, restore: [{ bucketId: from, was }] });
      expect(undone.items.items.find(i => i.id === item.id)!.ownerBucketId).toBe(from);
      expect(bucket(undone).examples!.negative).not.toContain(item.id);
      expect(bucket(undone).examples!.positive.includes(item.id)).toBe(was === "positive");
    }
  });
});

describe("archived examples", () => {
  const snap = (id: string) => ({ messageId: id, threadId: `t${id}`, account: "me@x.com", from: "Ann <ann@x.com>", subject: `S ${id}`, snippet: "hello", date: 1000, addedAt: 5 });
  const base = () => fixtureState();
  const bucketId = () => base().buckets.buckets.find(b => !b.suggested)!.id;

  it("adds snapshots to one bucket, deduped by messageId, without touching items", () => {
    const s0 = base();
    const id = bucketId();
    const s1 = reduce(s0, { type: "add_archived_to_bucket", bucketId: id, archived: [snap("m1"), snap("m1"), snap("m2")], at: 9 });
    const s2 = reduce(s1, { type: "add_archived_to_bucket", bucketId: id, archived: [snap("m2"), snap("m3")], at: 10 });
    expect(s2.buckets.buckets.find(b => b.id === id)!.examples!.archived!.map(a => a.messageId)).toEqual(["m1", "m2", "m3"]);
    expect(s2.items).toBe(s0.items);
    expect(reduce(s0, { type: "add_archived_to_bucket", bucketId: "nope", archived: [snap("m1")], at: 1 })).toBe(s0);
  });

  it("removes one snapshot, and marking inbox examples keeps the archived list", () => {
    const id = bucketId();
    const s1 = reduce(base(), { type: "add_archived_to_bucket", bucketId: id, archived: [snap("m1"), snap("m2")], at: 9 });
    const itemId = s1.items.items[0]!.id;
    const s2 = reduce(s1, { type: "add_item_to_bucket", itemId, bucketId: id, at: 11 });
    expect(s2.buckets.buckets.find(b => b.id === id)!.examples!.archived).toHaveLength(2);
    const s3 = reduce(s2, { type: "remove_archived_example", bucketId: id, messageId: "m1", at: 12 });
    expect(s3.buckets.buckets.find(b => b.id === id)!.examples!.archived!.map(a => a.messageId)).toEqual(["m2"]);
    expect(s3.buckets.buckets.find(b => b.id === id)!.examples!.positive).toContain(itemId);
  });

  it("create_bucket_from_items with a mixed selection stores archived on the bucket only; archived-only also creates one", () => {
    const s0 = base();
    const it = s0.items.items.find(i => i.from?.email)!;
    const s1 = reduce(s0, { type: "create_bucket_from_items", itemIds: [it.id], archived: [snap("m1")], at: 77 });
    const b = s1.buckets.buckets.find(x => x.id === "bkt-77")!;
    expect(b.examples).toMatchObject({ positive: [it.id], archived: [{ messageId: "m1" }] });
    expect(s1.items.items.length).toBe(s0.items.items.length);
    expect(s1.items.items.some(i => i.id.includes("m1"))).toBe(false);
    const s2 = reduce(s0, { type: "create_bucket_from_items", itemIds: [], archived: [snap("m9")], at: 78 });
    const b2 = s2.buckets.buckets.find(x => x.id === "bkt-78")!;
    expect(b2.examples).toMatchObject({ positive: [], archived: [{ messageId: "m9" }] });
    expect(b2.name).toBe("Ann");
    expect(s2.items.items.every(i => i.ownerBucketId !== "bkt-78")).toBe(true);
  });
});

describe("one account per new bucket", () => {
  const base = () => { const b = fixtureState(); return { ...b, items: { ...b.items, sources: b.items.sources.map(x => ({ ...x, kind: "gmail" as const, paused: false, removed: false })) } }; };
  it("create_bucket gets exactly the selected account, else the first active Gmail source", () => {
    const s0 = base();
    const [first, second] = s0.items.sources;
    const picked = reduce(s0, { type: "create_bucket", name: "Mine", sourceId: second!.id, at: 5 });
    expect(picked.buckets.buckets.find(b => b.id === "bkt-5")!.sourceIds).toEqual([second!.id]);
    const dflt = reduce(s0, { type: "create_bucket", name: "Mine", sourceId: "all", at: 6 });
    expect(dflt.buckets.buckets.find(b => b.id === "bkt-6")!.sourceIds).toEqual([first!.id]);
  });
  it("create_bucket (New bucket, suggested-bucket shortcut) and create_bucket_from_items add no label step", () => {
    const s0 = base();
    expect(reduce(s0, { type: "create_bucket", name: "Mine", at: 5 }).buckets.buckets.find(b => b.id === "bkt-5")!.steps).toEqual([]);
    const it = s0.items.items[0]!;
    expect(reduce(s0, { type: "create_bucket_from_items", itemIds: [it.id], at: 8 }).buckets.buckets.find(b => b.id === "bkt-8")!.steps).toEqual([]);
  });
  it("create_bucket keeps [] only when there is no source at all", () => {
    const s0 = { ...base(), items: { ...base().items, sources: [] } };
    expect(reduce(s0, { type: "create_bucket", name: "x", at: 7 }).buckets.buckets.find(b => b.id === "bkt-7")!.sourceIds).toEqual([]);
  });
  it("bucket_accept_suggested gives an account-less suggestion its matched emails' sources, else the selected account", () => {
    const s0 = base();
    const it0 = s0.items.items[0]!;
    const sug = (id: string, matched: string[]): Bucket => ({ ...withSuggestion(id), sourceIds: [], suggested: true, suggestion: { ...withSuggestion(id).suggestion!, matchedItemIds: matched } });
    const s1 = { ...s0, buckets: { ...s0.buckets, buckets: [...s0.buckets.buckets, sug("sg-1", [it0.id]), sug("sg-2", [])] } };
    const out = reduce(reduce(s1, { type: "bucket_accept_suggested", id: "sg-1", at: 1 }), { type: "bucket_accept_suggested", id: "sg-2", sourceId: s0.items.sources[1]!.id, at: 2 });
    expect(out.buckets.buckets.find(b => b.id === "sg-1")!.sourceIds).toEqual([it0.sourceId]);
    expect(out.buckets.buckets.find(b => b.id === "sg-2")!.sourceIds).toEqual([s0.items.sources[1]!.id]);
  });
});

describe("bucket scope change releases out-of-scope owned items", () => {
  const mk = () => {
    const base = fixtureState();
    const bucket = base.buckets.buckets[0]!;
    const item = (id: string, sourceId: string, status: "new" | "handled") => ({ ...base.items.items[0]!, id, sourceId, status, ownerBucketId: bucket.id, alsoFits: ["x"], confidence: 0.9, reasoning: { considered: [], chose: "c", confidence: 0.9 }, classifier: { model: "m", at: 1, bucketsRev: "r", choice: bucket.id, confidence: 0.9, refused: false } });
    const s0 = { ...base, buckets: { ...base.buckets, buckets: base.buckets.buckets.map(b => (b.id === bucket.id ? { ...b, sourceIds: ["A", "B"] } : b)) },
      items: { ...base.items, items: [item("open-a", "A", "new"), item("open-b", "B", "new"), item("done-b", "B", "handled")] } };
    return { s0, bucket };
  };

  it("narrowing sourceIds clears owner and classifier of open foreign items, keeps in-scope and handled ones", () => {
    const { s0, bucket } = mk();
    const s1 = reduce(s0, { type: "bucket_patch", id: bucket.id, patch: { sourceIds: ["A"] }, at: 5 });
    const by = (id: string) => s1.items.items.find(i => i.id === id)!;
    expect(by("open-b").ownerBucketId).toBeUndefined();
    for (const k of ["alsoFits", "classifier", "confidence", "reasoning"] as const) expect(by("open-b")[k]).toBeUndefined();
    expect(by("open-a").ownerBucketId).toBe(bucket.id);
    expect(by("done-b").ownerBucketId).toBe(bucket.id);
    expect(s1.items).not.toBe(s0.items);
  });

  it("a patch naming two inboxes is refused: state unchanged and a named error is logged (a bucket belongs to exactly one inbox)", () => {
    const { s0, bucket } = mk();
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(reduce(s0, { type: "bucket_patch", id: bucket.id, patch: { sourceIds: ["A", "B"] }, at: 5 })).toBe(s0);
    expect(err).toHaveBeenCalledWith("scout.bucket.write_refused", expect.objectContaining({ action: "bucket_patch", bucketId: bucket.id, message: "a bucket belongs to exactly one inbox (got 2)" }));
    expect(reduce(s0, { type: "bucket_save", bucket: { ...bucket, sourceIds: ["A", "B"] }, at: 5 })).toBe(s0);
    err.mockRestore();
  });

  it("keeping scope keeps the same items object", () => {
    const { s0, bucket } = mk();
    const s1 = reduce(s0, { type: "bucket_patch", id: bucket.id, patch: { sourceIds: ["A"] }, at: 4 }); // the stale two-inbox bucket is narrowed to one first
    expect(reduce(s1, { type: "bucket_patch", id: bucket.id, patch: { name: "Renamed" }, at: 5 }).items).toBe(s1.items);
  });

  it("an unbound bucket (no inbox) owns nothing: unbinding releases every open item, an item with no sourceId is released too", () => {
    const { s0, bucket } = mk();
    const noSource = { ...s0.items.items[0]!, id: "open-none", sourceId: undefined as unknown as string };
    const s1 = reduce({ ...s0, items: { ...s0.items, items: [...s0.items.items, noSource] } }, { type: "bucket_patch", id: bucket.id, patch: { sourceIds: [], enabled: false }, at: 5 });
    const by = (id: string) => s1.items.items.find(i => i.id === id)!;
    for (const id of ["open-a", "open-b", "open-none"]) expect(by(id).ownerBucketId).toBeUndefined();
    expect(by("done-b").ownerBucketId).toBe(bucket.id);
  });
});

describe("workspaces and inboxes", () => {
  const base = () => fixtureState();
  it("workspaces_sync adds Freddai's workspaces, refreshes name/colour/order, keeps Scout-only ids, and returns the same state when nothing changes", () => {
    const s0 = base();
    const legacy = s0.items.workspaces[0]!;
    const fw = [{ id: "fw-1", name: "Work", color: "#111111", order: 0, collapsed: false }, { id: legacy.id, name: "Renamed in Freddai", color: "#222222", order: 1, collapsed: false }];
    const s1 = reduce(s0, { type: "workspaces_sync", workspaces: fw });
    expect(s1.items.workspaces.find(w => w.id === "fw-1")).toEqual(fw[0]);
    expect(s1.items.workspaces.find(w => w.id === legacy.id)).toMatchObject({ name: "Renamed in Freddai", color: "#222222", order: 1 });
    expect(s1.items.workspaces.length).toBe(s0.items.workspaces.length + 1);
    expect(s0.items.workspaces.slice(1).every(w => s1.items.workspaces.includes(w))).toBe(true);
    expect(reduce(s1, { type: "workspaces_sync", workspaces: fw })).toBe(s1);
  });
  it("inbox_move with a project stores both ids, a project without a workspace stores only the project, and moving clears the old project", () => {
    const s0 = base();
    const src = s0.items.sources[0]!;
    const ws = s0.items.workspaces[0]!.id;
    const s1 = reduce(s0, { type: "inbox_move", sourceId: src.id, workspaceId: ws, projectId: "p1" });
    expect(s1.items.sources.find(x => x.id === src.id)).toMatchObject({ workspaceId: ws, projectId: "p1" });
    const prefs = deriveSourcePrefs(s1.items.sources, { version: 1, sources: {} });
    expect(prefs.sources[src.id]).toMatchObject({ workspaceId: ws, projectId: "p1" });
    expect(applySourcePrefs(s0.items.sources, prefs).find(x => x.id === src.id)).toMatchObject({ workspaceId: ws, projectId: "p1" });
    const s2 = reduce(s1, { type: "inbox_move", sourceId: src.id, workspaceId: undefined, projectId: "p2" });
    const moved = s2.items.sources.find(x => x.id === src.id)!;
    expect(moved.projectId).toBe("p2");
    expect("workspaceId" in moved).toBe(false);
    const s3 = reduce(s2, { type: "inbox_move", sourceId: src.id, workspaceId: ws });
    expect("projectId" in s3.items.sources.find(x => x.id === src.id)!).toBe(false);
  });
  it("inbox_move sets the inbox's workspace and every item of that inbox in the same state change, and the prefs carry it", () => {
    const s0 = base();
    const src = s0.items.sources.find(x => x.workspaceId === s0.items.workspaces[0]!.id)!;
    const target = s0.items.workspaces[1]!.id;
    const mine = s0.items.items.filter(i => i.sourceId === src.id);
    expect(mine.length).toBeGreaterThan(0);
    const s1 = reduce(s0, { type: "inbox_move", sourceId: src.id, workspaceId: target });
    expect(s1.items.sources.find(x => x.id === src.id)!.workspaceId).toBe(target);
    expect(s1.items.items.filter(i => i.sourceId === src.id).every(i => i.workspaceId === target)).toBe(true);
    expect(s1.items.items.filter(i => i.sourceId !== src.id)).toEqual(s0.items.items.filter(i => i.sourceId !== src.id));
    // scout-source-prefs.json (read by the Rust sync) agrees, and survives a reload over a rewritten inbox.
    const prefs = deriveSourcePrefs(s1.items.sources, { version: 1, sources: {} });
    expect(prefs.sources[src.id]).toMatchObject({ workspaceId: target });
    expect(applySourcePrefs(s0.items.sources, prefs).find(x => x.id === src.id)!.workspaceId).toBe(target);
  });
  it("inbox_move to nothing clears the workspace (written as the empty pref), leaves the items, and refuses unknown inboxes or workspaces", () => {
    const s0 = base();
    const src = s0.items.sources[0]!;
    const s1 = reduce(s0, { type: "inbox_move", sourceId: src.id, workspaceId: undefined });
    expect("workspaceId" in s1.items.sources.find(x => x.id === src.id)!).toBe(false);
    expect(s1.items.items).toBe(s0.items.items);
    expect(deriveSourcePrefs(s1.items.sources, { version: 1, sources: {} }).sources[src.id]!.workspaceId).toBeUndefined();
    expect(reduce(s0, { type: "inbox_move", sourceId: "nope", workspaceId: "x" })).toBe(s0);
    expect(reduce(s0, { type: "inbox_move", sourceId: src.id, workspaceId: "nope" })).toBe(s0);
  });
});

describe("onlyAfterRead", () => {
  const bucketWithInbox = () => { const s0 = fixtureState(); const bucket = s0.buckets.buckets.find(b => b.sourceIds.length === 1)!; return { s0, bucket }; };
  it("bucket_save keeps the flag, on and off", () => {
    const { s0, bucket } = bucketWithInbox();
    const on = reduce(s0, { type: "bucket_save", bucket: { ...bucket, onlyAfterRead: true }, at: 9 });
    expect(on.buckets.buckets.find(b => b.id === bucket.id)!.onlyAfterRead).toBe(true);
    const off = reduce(on, { type: "bucket_save", bucket: { ...on.buckets.buckets.find(b => b.id === bucket.id)!, onlyAfterRead: false }, at: 10 });
    expect(off.buckets.buckets.find(b => b.id === bucket.id)!.onlyAfterRead).toBe(false);
  });
  it("bucket_patch sets the flag and leaves the rest alone", () => {
    const { s0, bucket } = bucketWithInbox();
    const s1 = reduce(s0, { type: "bucket_patch", id: bucket.id, patch: { onlyAfterRead: true }, at: 9 });
    expect(s1.buckets.buckets.find(b => b.id === bucket.id)).toEqual({ ...bucket, onlyAfterRead: true, updatedAt: 9 });
  });
  it("create_bucket starts with the flag off", () => {
    const s = reduce(fixtureState(), { type: "create_bucket", name: "New one", at: 77 });
    expect(s.buckets.buckets.find(b => b.id === "bkt-77")!.onlyAfterRead).toBeFalsy();
  });
});
