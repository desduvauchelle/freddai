import { beforeEach, describe, expect, it, vi } from "vitest";

const files: Record<string, string | null> = {};
const writes: { name: string; content: string }[] = [];
vi.mock("@tauri-apps/api/core", () => ({
  isTauri: () => true,
  invoke: async (cmd: string, args: { name?: string; content?: string }) => {
    if (cmd === "scout_file_read") { const c = files[args.name!] ?? null; return JSON.stringify({ path: `/x/${args.name}`, exists: c != null, content: c }); }
    if (cmd === "scout_file_write") { writes.push({ name: args.name!, content: args.content! }); return "{}"; }
    throw new Error(`unexpected ${cmd}`);
  },
}));

import { parseBucketsFile, parseItemsFileDetailed, saveItems, loadScoutState, InboxNotMigratedError, mergeSuggestedBuckets, parseItemsFile, saveBuckets, suggestedBucketId, parseSourcePrefsFile, applySourcePrefs, deriveSourcePrefs, saveSourcePrefs } from "./store";

describe("parseItemsFile source labels", () => {
  it("heals a label repeated by earlier triage runs", () => {
    const f = { version: 3, generated: 1, sources: [{ id: "svc-1", kind: "gmail", account: "me@gmail.com", label: "Gmail · Gmail · Gmail · Gmail · me@gmail.com", syncState: "live", paused: false }, { id: "s2", kind: "gmail", account: "a@b.c", label: "Gmail · Lucy Helper", syncState: "live", paused: false }], workspaces: [], items: [] };
    expect(parseItemsFile(JSON.stringify(f)).sources.map(s => s.label)).toEqual(["Gmail · me@gmail.com", "Gmail · Lucy Helper"]);
  });
});

describe("loadScoutState", () => {
  beforeEach(() => { for (const k of Object.keys(files)) delete files[k]; writes.length = 0; });
  it("starts empty and loads saved buckets when scout-inbox.json is missing", async () => {
    files["scout-buckets.json"] = JSON.stringify({ version: 2, buckets: [], settings: { classifierModel: "existing-model" } });
    const s = await loadScoutState();
    expect(s.sample).toBe(false);
    expect(s.inboxMissing).toBe(true);
    expect(s.items.items).toEqual([]);
    expect(s.items.sources).toEqual([]);
    expect(s.buckets.settings?.classifierModel).toBe("existing-model");
    expect(writes).toEqual([]);
  });
  it("loads a version 3 inbox; no buckets file means no buckets (scout-rules.json is ignored)", async () => {
    files["scout-inbox.json"] = JSON.stringify({ version: 3, generated: 1000, sources: [{ id: "s1", kind: "gmail", label: "Gmail · me", account: "me@x.example", workspaceId: "w1" }], workspaces: [{ id: "w1", name: "Work" }], items: [{ id: "a", sourceId: "s1", type: "email", title: "Help", workspaceId: "w1", status: "new", receivedAt: 500, data: { kind: "email", thread: [] } }] });
    files["scout-rules.json"] = JSON.stringify({ version: 1, rules: [] });
    const s = await loadScoutState();
    expect(s.sample).toBe(false);
    expect(s.items.version).toBe(3);
    expect(s.inboxMissing).toBeUndefined();
    expect(s.items.sources[0]).toMatchObject({ id: "s1", workspaceId: "w1" });
    expect(s.items.items[0]).toMatchObject({ id: "a", workspaceId: "w1" });
    expect("projects" in s.items).toBe(false);
    expect(s.buckets.buckets).toEqual([]);
    expect(s.checks.checks).toEqual([]);
  });
  it.each([2, 1])("an inbox file of version %i is a named error (not converted, not rendered) and nothing is written", async version => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    files["scout-inbox.json"] = JSON.stringify({ version, generated: 1, sources: [{ id: "s1", kind: "gmail", label: "G" }], workspaces: [{ id: "w1", name: "Work" }], projects: [{ id: "p1", workspaceId: "w1", name: "P" }], items: [] });
    await expect(loadScoutState()).rejects.toThrow(`Scout data has not been migrated (inbox version ${version}). Restart Scout; if this persists the migration failed — check the log.`);
    await expect(loadScoutState()).rejects.toBeInstanceOf(InboxNotMigratedError);
    expect(writes).toEqual([]);
    expect(err).toHaveBeenCalledWith("[scout.inbox]", expect.stringContaining("scout.inbox.not_migrated"));
    err.mockRestore();
  });
  it("stale project fields in buckets or prefs fail loudly (the host migration did not run) instead of being written back", () => {
    const bucket = { id: "b", name: "N", code: "NN", enabled: true, priority: 0, trigger: "new_message", conditions: { match: "all", rules: [] }, steps: [] };
    expect(() => parseBucketsFile(JSON.stringify({ version: 2, buckets: [{ ...bucket, projectId: "p1" }], rulesLearned: [] }))).toThrow(/scout-buckets\.json: buckets\[0\]\.projectId was removed.*has not been migrated/);
    expect(() => parseBucketsFile(JSON.stringify({ version: 2, buckets: [{ ...bucket, steps: [{ id: "s", kind: "update_note", label: "L", noteProjectId: "p1" }] }], rulesLearned: [] }))).toThrow(/buckets\[0\]\.steps\[0\]\.noteProjectId was removed/);
    expect(() => parseSourcePrefsFile(JSON.stringify({ version: 1, sources: { a: { defaultWorkspaceId: "w1" } } }))).toThrow(/scout-source-prefs\.json: sources\.a\.defaultWorkspaceId was removed/);
    expect(parseBucketsFile(JSON.stringify({ version: 2, buckets: [{ ...bucket, workspaceId: null, steps: [{ id: "s", kind: "update_note", label: "L", noteWorkspaceId: "w1" }] }], rulesLearned: [] })).buckets[0]!.steps[0]).toMatchObject({ noteWorkspaceId: "w1" });
  });
  it("an unknown inbox version is a plain version error", () => {
    expect(() => parseItemsFile(JSON.stringify({ version: 9, sources: [], workspaces: [], items: [] }))).toThrow(/scout-inbox\.json: version must be 3 \(got 9\)/);
  });
  it("drops a stray projectId from an item, and from a skipped item that is written back, so projects never return to disk", async () => {
    const good = { id: "a", sourceId: "s1", type: "email", title: "T", workspaceId: "w1", projectId: "p-old", status: "new", receivedAt: 1, data: { kind: "email", thread: [] } };
    const bad = { id: "x", sourceId: "s1", type: "email", title: "T", workspaceId: "w1", projectId: "p-old", status: "bogus", receivedAt: 1, data: { kind: "email" } };
    const { file, skipped } = parseItemsFileDetailed(JSON.stringify({ version: 3, generated: 1, sources: [], workspaces: [], items: [good, bad] }));
    expect("projectId" in file.items[0]!).toBe(false);
    await saveItems(file, skipped);
    const written = JSON.parse(writes[0]!.content) as { items: Record<string, unknown>[]; projects?: unknown };
    expect(written.items.map(i => "projectId" in i)).toEqual([false, false]);
    expect("projects" in written).toBe(false);
  });
  it("skips an invalid item loudly (reported in state.skipped), never the fixture", async () => {
    files["scout-inbox.json"] = JSON.stringify({ version: 3, generated: 1, sources: [], workspaces: [], items: [{ id: "x", sourceId: "s", type: "email", title: "T", workspaceId: "w", status: "bogus", receivedAt: 1, data: { kind: "email" } }] });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const s = await loadScoutState();
    expect(s.sample).toBe(false);
    expect(s.items.items).toEqual([]);
    expect(s.skipped).toEqual([{ index: 0, id: "x", message: expect.stringMatching(/^items\[0\]\.status/), raw: expect.objectContaining({ id: "x", status: "bogus" }) }]);
    expect(warn).toHaveBeenCalledWith("[scout.inbox]", expect.stringContaining("scout.inbox.items_skipped"));
    warn.mockRestore();
  });
  it("throws for an invalid buckets file", async () => {
    files["scout-inbox.json"] = JSON.stringify({ version: 3, generated: 1, sources: [], workspaces: [], items: [] });
    files["scout-buckets.json"] = JSON.stringify({ version: 2, buckets: [{ id: "b", name: "N", code: "NN", enabled: true, priority: 0, trigger: "sometimes", conditions: { match: "all", rules: [] }, steps: [] }], rulesLearned: [] });
    await expect(loadScoutState()).rejects.toThrow(/scout-buckets\.json: buckets\[0\]\.trigger/);
  });
  it("a buckets file of version 1 is a visible not-migrated error and nothing is written", async () => {
    files["scout-inbox.json"] = JSON.stringify({ version: 3, generated: 1, sources: [], workspaces: [], items: [] });
    files["scout-buckets.json"] = JSON.stringify({ version: 1, buckets: [], rulesLearned: [] });
    await expect(loadScoutState()).rejects.toThrow(/scout-buckets\.json: Scout data has not been migrated \(buckets version 1\)/);
    expect(() => parseBucketsFile(JSON.stringify({ version: 3, buckets: [], rulesLearned: [] }))).toThrow(/version must be 2 \(got 3\)/);
    expect(writes).toEqual([]);
  });
  it("a version 2 buckets file parses and a load-then-save round-trips as version 2", async () => {
    const parsed = parseBucketsFile(JSON.stringify({ version: 2, buckets: [], rulesLearned: [] }));
    expect(parsed.version).toBe(2);
    await saveBuckets(parsed);
    expect(JSON.parse(writes[0].content).version).toBe(2);
  });
  it("writes pretty JSON through scout_file_write", async () => {
    await saveBuckets({ version: 2, buckets: [], rulesLearned: [] });
    expect(writes[0].name).toBe("scout-buckets.json");
    expect(writes[0].content).toContain("\n  \"version\": 2");
  });

  describe("source prefs", () => {
    const src = (id: string, extra: object = {}) => ({ id, kind: "gmail", account: "a", label: id, syncState: "live", paused: false, ...extra }) as never;
    beforeEach(() => { writes.length = 0; for (const k of Object.keys(files)) delete files[k]; });
    it("parses strictly, naming file and field", () => {
      expect(parseSourcePrefsFile(JSON.stringify({ version: 1, sources: { a: { paused: true } } })).sources.a).toEqual({ paused: true });
      expect(() => parseSourcePrefsFile(JSON.stringify({ version: 1, sources: { a: { paused: "yes" } } }))).toThrow(/scout-source-prefs\.json: sources\.a\.paused/);
      expect(() => parseSourcePrefsFile(JSON.stringify({ version: 3, sources: {} }))).toThrow(/scout-source-prefs\.json: version/);
      expect(() => parseSourcePrefsFile(JSON.stringify({ version: 1 }))).toThrow(/scout-source-prefs\.json: sources/);
    });
    it("overlays prefs, ignores unknown ids, treats empty workspace as cleared", () => {
      const out = applySourcePrefs([src("a", { workspaceId: "w1" }), src("b", { paused: true }), src("c")], { version: 1, sources: { a: { workspaceId: "" }, b: { paused: false }, gone: { paused: true } } });
      expect(out[0].workspaceId).toBeUndefined();
      expect(out[1].paused).toBe(false);
      expect(out[2]).toEqual(src("c"));
    });
    it("an inbox without a workspace is written without a workspaceId key; an empty one loads as unassigned and is cleaned on save", async () => {
      const parsed = parseSourcePrefsFile(JSON.stringify({ version: 1, sources: { a: { paused: false, workspaceId: "" }, gone: { workspaceId: "" } } }));
      expect(applySourcePrefs([src("a", { workspaceId: "w1" })], parsed)[0].workspaceId).toBeUndefined();
      expect(applySourcePrefs([src("a", { workspaceId: "" })], parsed)[0].workspaceId).toBeUndefined();
      const d = deriveSourcePrefs([src("a", { workspaceId: "" }), src("b", { workspaceId: "w2" })], parsed);
      expect(d.sources).toEqual({ a: { paused: false }, gone: {}, b: { paused: false, workspaceId: "w2" } });
      expect(JSON.stringify(d)).not.toContain('"workspaceId":""');
    });
    it("derive keeps entries for vanished sources", () => {
      const d = deriveSourcePrefs([src("a", { paused: true })], { version: 1, sources: { gone: { paused: true } } });
      expect(d.sources).toEqual({ gone: { paused: true }, a: { paused: true } });
    });
    it("round-trips added (agent mailboxes added through Add source): parse, apply, derive", () => {
      expect(parseSourcePrefsFile(JSON.stringify({ version: 1, sources: { a: { added: true, paused: true } } })).sources.a).toEqual({ paused: true, added: true });
      expect(() => parseSourcePrefsFile(JSON.stringify({ version: 1, sources: { a: { added: 1 } } }))).toThrow(/scout-source-prefs\.json: sources\.a\.added/);
      expect(applySourcePrefs([src("a")], { version: 1, sources: { a: { added: true } } })[0].added).toBe(true);
      expect(deriveSourcePrefs([src("a", { added: true, paused: true }), src("b")], { version: 1, sources: {} }).sources).toEqual({ a: { paused: true, added: true }, b: { paused: false } });
    });
    it("round-trips removed: parse, apply, derive (only written when true) and a bad type names the field", async () => {
      expect(parseSourcePrefsFile(JSON.stringify({ version: 1, sources: { a: { removed: true, paused: false } } })).sources.a).toEqual({ paused: false, removed: true });
      expect(() => parseSourcePrefsFile(JSON.stringify({ version: 1, sources: { a: { removed: "yes" } } }))).toThrow(/scout-source-prefs\.json: sources\.a\.removed/);
      const out = applySourcePrefs([src("a"), src("b", { removed: true })], { version: 1, sources: { a: { removed: true }, b: { removed: false } } });
      expect(out[0].removed).toBe(true);
      expect(out[1].removed).toBe(false);
      const d = deriveSourcePrefs([src("a", { removed: true }), src("b")], { version: 1, sources: {} });
      expect(d.sources).toEqual({ a: { paused: false, removed: true }, b: { paused: false } });
      await saveSourcePrefs([src("src-1", { removed: true })]);
      files["scout-source-prefs.json"] = writes[0].content;
      files["scout-inbox.json"] = JSON.stringify({ version: 3, generated: 1, sources: [{ id: "src-1", kind: "gmail", label: "G", paused: false }], workspaces: [], items: [] });
      expect((await loadScoutState()).items.sources[0]).toMatchObject({ removed: true });
    });
    it("nickname persists in the prefs file, overlays on load, and clearing it removes it", async () => {
      expect(parseSourcePrefsFile(JSON.stringify({ version: 1, sources: { a: { nickname: "Lucy" } } })).sources.a).toEqual({ nickname: "Lucy" });
      expect(() => parseSourcePrefsFile(JSON.stringify({ version: 1, sources: { a: { nickname: 3 } } }))).toThrow(/sources\.a\.nickname/);
      expect(applySourcePrefs([src("a")], { version: 1, sources: { a: { nickname: " Lucy " } } })[0].nickname).toBe("Lucy");
      expect(applySourcePrefs([src("a", { nickname: "x" })], { version: 1, sources: { a: { nickname: "" } } })[0].nickname).toBeUndefined();
      expect(deriveSourcePrefs([src("a", { nickname: "Lucy" })], { version: 1, sources: {} }).sources.a).toMatchObject({ nickname: "Lucy" });
      expect(deriveSourcePrefs([src("a")], { version: 1, sources: { a: { nickname: "Lucy" } } }).sources.a).toMatchObject({ nickname: "" });
      await saveSourcePrefs([src("src-1", { nickname: "Lucy" })]);
      expect(writes[0].name).toBe("scout-source-prefs.json");
      files["scout-source-prefs.json"] = writes[0].content;
      files["scout-inbox.json"] = JSON.stringify({ version: 3, generated: 1, sources: [{ id: "src-1", kind: "gmail", label: "G", paused: false }], workspaces: [], items: [] });
      expect((await loadScoutState()).items.sources[0]).toMatchObject({ nickname: "Lucy" });
    });
    it("saveSourcePrefs writes only on change and the next load overlays it over a rewritten inbox", async () => {
      await saveSourcePrefs([src("src-1", { paused: true, workspaceId: "w1" })]);
      expect(writes).toHaveLength(1);
      expect(writes[0].name).toBe("scout-source-prefs.json");
      files["scout-source-prefs.json"] = writes[0].content;
      await saveSourcePrefs([src("src-1", { paused: true, workspaceId: "w1" })]);
      expect(writes).toHaveLength(1);
      files["scout-inbox.json"] = JSON.stringify({ version: 3, generated: 1, sources: [{ id: "src-1", kind: "gmail", label: "G", paused: false }], workspaces: [], items: [] });
      const s = await loadScoutState();
      expect(s.items.sources[0]).toMatchObject({ paused: true, workspaceId: "w1" });
    });
  });
});

describe("suggestedBuckets from the triage run", () => {
  const item = (id: string) => ({ id, sourceId: "s1", type: "email", title: id, workspaceId: "w1", status: "new", receivedAt: 1, data: { kind: "email", account: "me@x.example", thread: [] } });
  const sug = { name: "Shop promos", code: "SP", summary: "3 promos from shops", why: "You never open them", conditions: [{ field: "from", op: "is_in", value: "@shop.example" }], steps: [{ kind: "unsubscribe" }, { kind: "archive", label: "Archive it" }], matchedItemIds: ["i1", "i2", "i3"] };
  const inbox = (extra: Record<string, unknown> = {}) => JSON.stringify({ version: 3, generated: 1, sources: [{ id: "s1", kind: "gmail", label: "Gmail" }], workspaces: [], items: [item("i1"), item("i2"), item("i3")], suggestedBuckets: [sug], ...extra });
  beforeEach(() => { for (const k of Object.keys(files)) delete files[k]; writes.length = 0; });

  it("merges a suggestion into a pending suggested bucket and persists it", async () => {
    files["scout-inbox.json"] = inbox();
    const s = await loadScoutState();
    const b = s.buckets.buckets.find(x => x.id === suggestedBucketId("Shop promos"))!;
    expect(b.id).toMatch(/^sug-/);
    expect(b).toMatchObject({ suggested: true, enabled: false, code: "SP", description: "You never open them", examples: { positive: ["i1", "i2", "i3"], negative: [] } });
    expect(b.suggestion).toMatchObject({ pattern: "Shop promos", summary: "3 promos from shops", matchedItemIds: ["i1", "i2", "i3"], windowDays: 7, status: "pending" });
    expect(b.steps.map(x => [x.id, x.kind, x.label, x.tool])).toEqual([[`${b.id}-st1`, "unsubscribe", "Unsubscribe", "Gmail"], [`${b.id}-st2`, "archive", "Archive it", "Gmail"]]);
    expect(b.conditions.rules[0]).toEqual({ id: `${b.id}-c1`, field: "from", op: "is_in", value: "@shop.example" });
    expect(writes.map(w => w.name)).toEqual(["scout-buckets.json"]);
  });

  it("makes alternative rules 'any' by default, 'all' for a single rule, and honours an explicit match", () => {
    const rules = (extra: Record<string, unknown>, conditions: unknown[]) => mergeSuggestedBuckets({ version: 2, buckets: [], rulesLearned: [] },
      parseItemsFile(inbox({ suggestedBuckets: [{ ...sug, ...extra, conditions }] })).suggestedBuckets, 5).file.buckets[0]!.conditions.match;
    const two = [{ field: "subject_body", op: "contains", value: "Run failed" }, { field: "subject_body", op: "contains", value: "needs attention" }];
    expect(rules({}, two)).toBe("any");
    expect(rules({}, [two[0]])).toBe("all");
    expect(rules({ match: "all" }, two)).toBe("all");
    expect(rules({ match: "any" }, [two[0]])).toBe("any");
    expect(() => parseItemsFile(inbox({ suggestedBuckets: [{ ...sug, match: "some" }] }))).toThrow(/match/);
  });

  it("is idempotent", () => {
    const parsed = parseItemsFile(inbox());
    const once = mergeSuggestedBuckets({ version: 2, buckets: [], rulesLearned: [] }, parsed.suggestedBuckets, 5);
    const twice = mergeSuggestedBuckets(once.file, parsed.suggestedBuckets, 6);
    expect(once.added).toHaveLength(1);
    expect(twice.added).toEqual([]);
    expect(twice.file).toBe(once.file);
  });

  it("does not recreate a dismissed suggestion", async () => {
    const parsed = parseItemsFile(inbox());
    const { file } = mergeSuggestedBuckets({ version: 2, buckets: [], rulesLearned: [] }, parsed.suggestedBuckets, 5);
    const dismissed = { ...file, buckets: file.buckets.map(b => ({ ...b, suggested: false, suggestion: { ...b.suggestion!, status: "dismissed" as const } })) };
    files["scout-inbox.json"] = inbox();
    files["scout-buckets.json"] = JSON.stringify(dismissed);
    const s = await loadScoutState();
    expect(s.buckets.buckets).toHaveLength(1);
    expect(s.buckets.buckets[0]!.suggestion!.status).toBe("dismissed");
    expect(writes).toEqual([]);
  });

  it("reports invalid entries with the field path", () => {
    expect(() => parseItemsFile(inbox({ suggestedBuckets: [{ ...sug, steps: [{ kind: "send" }] }] }))).toThrow(/suggestedBuckets\[0\]\.steps\[0\]\.kind must be one of/);
    expect(() => parseItemsFile(inbox({ suggestedBuckets: [{ ...sug, matchedItemIds: ["nope"] }] }))).toThrow(/suggestedBuckets\[0\]\.matchedItemIds\[0\] must be the id of an item/);
    expect(() => parseItemsFile(inbox({ suggestedBuckets: [{ ...sug, code: "S" }] }))).toThrow(/suggestedBuckets\[0\]\.code/);
    expect(() => parseItemsFile(inbox({ suggestedBuckets: [{ ...sug, name: "" }] }))).toThrow(/suggestedBuckets\[0\]\.name/);
    expect(() => parseItemsFile(inbox({ suggestedBuckets: Array(6).fill(sug) }))).toThrow(/at most 5/);
  });

  it("keeps the new item fields", () => {
    const f = parseItemsFile(inbox({ items: [{ ...item("i1"), externalId: "18c1", externalThreadId: "18c0", labels: ["INBOX", "CATEGORY_PROMOTIONS"], proposalId: "pr-1" }], suggestedBuckets: [] }));
    expect(f.items[0]).toMatchObject({ externalThreadId: "18c0", labels: ["INBOX", "CATEGORY_PROMOTIONS"], proposalId: "pr-1" });
    const bad = parseItemsFileDetailed(inbox({ items: [{ ...item("i1"), labels: "INBOX" }], suggestedBuckets: [] }));
    expect(bad.file.items).toEqual([]);
    expect(bad.skipped).toEqual([{ index: 0, id: "i1", message: expect.stringMatching(/^items\[0\]\.labels/), raw: expect.objectContaining({ id: "i1" }) }]);
  });

  it("drops an item missing workspaceId, keeps the valid one and reports the problem", () => {
    const { workspaceId: _w, ...noWs } = item("i1") as Record<string, unknown>;
    const r = parseItemsFileDetailed(inbox({ items: [item("i0"), noWs], suggestedBuckets: [] }));
    expect(r.file.items.map(i => i.id)).toEqual(["i0"]);
    expect(r.skipped).toEqual([{ index: 1, id: "i1", message: "items[1].workspaceId must be a string", raw: noWs }]);
    expect(parseItemsFile(inbox({ items: [item("i0"), noWs], suggestedBuckets: [] })).items).toHaveLength(1);
  });

  it("keeps an item with an empty workspaceId: it belongs to an inbox with no Freddai workspace (unassigned)", () => {
    const r = parseItemsFileDetailed(inbox({ items: [{ ...item("i1"), workspaceId: "" }, item("i2")], suggestedBuckets: [] }));
    expect(r.file.items.map(i => [i.id, i.workspaceId === ""])).toEqual([["i1", true], ["i2", false]]);
    expect(r.skipped).toEqual([]);
  });

  it("saveItems appends skipped raw items back unchanged (load-then-save round trip)", async () => {
    const { workspaceId: _w, ...noWs } = item("i1") as Record<string, unknown>;
    files["scout-inbox.json"] = inbox({ items: [item("i0"), noWs], suggestedBuckets: [] });
    const s = await loadScoutState();
    await saveItems(s.items, s.skipped);
    const saved = JSON.parse(writes.find(w => w.name === "scout-inbox.json")!.content);
    expect(saved.items.map((i: { id: string }) => i.id)).toEqual(["i0", "i1"]);
    expect(saved.items[1]).toEqual(noWs);
  });

  it("an app save keeps what the host wrote to an item since load (autoRun, proposalId, labels, timeline, status) and logs the drift", async () => {
    const mem = { ...item("i0"), status: "new", labels: ["INBOX", "UNREAD"], timeline: [{ at: 1, label: "Seen" }] };
    files["scout-inbox.json"] = inbox({ items: [mem], suggestedBuckets: [] });
    const s = await loadScoutState();
    // The host executes an approval after the app loaded.
    const hostCopy = { ...mem, status: "done", autoRun: { at: 5, summary: "Archived", proposalId: "p1" }, proposalId: "p1", labels: ["UNREAD"].slice(1), timeline: [...mem.timeline, { at: 5, label: "Archived by Bucket" }] };
    files["scout-inbox.json"] = inbox({ items: [hostCopy], suggestedBuckets: [] });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    writes.length = 0;
    await saveItems({ ...s.items, items: [{ ...s.items.items[0]!, title: "Edited in app" }] }, s.skipped);
    const saved = JSON.parse(writes.find(w => w.name === "scout-inbox.json")!.content).items[0];
    expect(saved).toMatchObject({ title: "Edited in app", status: "done", proposalId: "p1", labels: [] });
    expect(saved.autoRun).toBeTruthy();
    expect(saved.timeline.map((t: { label: string }) => t.label)).toEqual(["Seen", "Archived by Bucket"]);
    expect(warn.mock.calls.some(c => String(c[1]).includes("scout.save.host_drift"))).toBe(true);
    warn.mockRestore();
  });

  it("confidence, reasoning and classifier survive an inbox load -> save round trip", async () => {
    const classified = { ...item("i0"), ownerBucketId: "b1", alsoFits: ["b2"], confidence: 0.91, reasoning: { considered: ["A", "B"], chose: "A", confidence: 0.91, note: "Sorted by typesafe/jev-1.14" }, classifier: { model: "typesafe/jev-1.14", at: 1234, bucketsRev: 7, choice: "b1", confidence: 0.91, refused: false } };
    const unsure = { ...item("i1"), classifier: { model: "typesafe/jev-1.14", at: 1234, bucketsRev: 7, choice: null, confidence: 0.3, refused: true } };
    files["scout-inbox.json"] = inbox({ items: [classified, unsure], suggestedBuckets: [] });
    const s = await loadScoutState();
    writes.length = 0;
    await saveItems(s.items, s.skipped);
    const saved = JSON.parse(writes.find(w => w.name === "scout-inbox.json")!.content);
    expect(saved.items[0]).toMatchObject({ ownerBucketId: "b1", alsoFits: ["b2"], confidence: 0.91, reasoning: classified.reasoning, classifier: classified.classifier });
    expect(saved.items[1].classifier).toEqual(unsure.classifier);
  });

  it("still throws on structural errors", () => {
    expect(() => parseItemsFileDetailed(inbox({ version: 4 }))).toThrow(/version must be 3/);
    expect(() => parseItemsFileDetailed(inbox({ version: 2 }))).toThrow(/has not been migrated \(inbox version 2\)/);
    expect(() => parseItemsFileDetailed(inbox({ items: "nope" }))).toThrow(/items must be an array/);
    expect(() => parseItemsFileDetailed(inbox({ sources: [{ id: "" }] }))).toThrow(/sources\[0\]\.id/);
  });
});


describe("sender fallback", () => {
  it("fills item.from from the thread when the triage left it out, skipping the mailbox owner", async () => {
    const { parseItemsFile, senderFromThread } = await import("./store");
    expect(senderFromThread({ thread: [{ from: { name: "Me", email: "me@x.com" } }, { from: { name: "Uniqlo", email: "u@uniqlo.com" } }] }, "me@x.com")).toEqual({ name: "Uniqlo", email: "u@uniqlo.com" });
    expect(senderFromThread({ thread: [{ from: { email: "only@x.com" } }] })).toEqual({ name: "only@x.com", email: "only@x.com" });
    expect(senderFromThread({})).toBeUndefined();
    const file = { version: 3, generated: 1, lastSyncedAt: 1, sources: [{ id: "s1", kind: "gmail", account: "me@x.com", label: "Gmail", syncState: "live", paused: false }],
      workspaces: [{ id: "w", name: "W" }],
      items: [{ id: "i1", sourceId: "s1", type: "email", title: "T", workspaceId: "w", status: "new", receivedAt: 1,
        data: { kind: "email", account: "me@x.com", thread: [{ id: "m", at: 1, from: { name: "Uniqlo", email: "u@uniqlo.com" }, body: "x" }] } }] };
    expect(parseItemsFile(JSON.stringify(file)).items[0]!.from).toEqual({ name: "Uniqlo", email: "u@uniqlo.com" });
  });
});

describe("update_note steps", () => {
  const bucketsFile = (step: Record<string, unknown>) => JSON.stringify({ version: 2, buckets: [{ id: "b1", name: "School", code: "SC", enabled: true, priority: 0, trigger: "new_message", conditions: { match: "all", rules: [] }, steps: [{ id: "s1", label: "Keep a note updated", kind: "update_note", ...step }] }], rulesLearned: [] });
  it("loads the note fields on a bucket step and rejects non-string ones", () => {
    const st = parseBucketsFile(bucketsFile({ detail: "keep x", noteTitle: "Digests", noteWorkspaceId: "w1" }));
    expect(st.buckets[0]!.steps[0]).toMatchObject({ kind: "update_note", noteTitle: "Digests", noteWorkspaceId: "w1" });
    expect(() => parseBucketsFile(bucketsFile({ noteTitle: 5 }))).toThrow(/steps\[0\]\.noteTitle must be a string/);
  });
});


describe("gmail id fallback", () => {
  it("derives externalId from the item id when triage left it out", async () => {
    const { parseItemsFile } = await import("./store");
    const file = { version: 3, generated: 1, lastSyncedAt: 1, sources: [{ id: "s1", kind: "gmail", account: "me@x.com", label: "Gmail", syncState: "live", paused: false, serviceId: "ca_1" }],
      workspaces: [{ id: "w", name: "W" }],
      items: [{ id: "gmail:me@x.com:1a1eacb24b7a863f", sourceId: "s1", type: "email", title: "T", workspaceId: "w", status: "new", receivedAt: 1, data: { kind: "email", thread: [] } }] };
    expect(parseItemsFile(JSON.stringify(file)).items[0]!.externalId).toBe("1a1eacb24b7a863f");
  });
});

describe("settings.classifierModel", () => {
  it("survives parseBucketsFile -> saveBuckets, including an empty string", async () => {
    for (const classifierModel of ["typesafe/jev-1.14", ""]) {
      const parsed = parseBucketsFile(JSON.stringify({ version: 2, buckets: [], rulesLearned: [], settings: { openrouterModel: "a/b", classifierModel } }));
      expect(parsed.settings).toEqual({ openrouterModel: "a/b", classifierModel });
      writes.length = 0;
      await saveBuckets(parsed);
      expect(JSON.parse(writes.find(w => w.name === "scout-buckets.json")!.content).settings.classifierModel).toBe(classifierModel);
    }
  });
});

describe("use_skill step models", () => {
  it("survive parse, are clamped to 3 and malformed entries dropped", () => {
    const step = (models: unknown) => ({ id: "s", kind: "use_skill", label: "Skill", skillName: "tone", models });
    const bucket = (steps: unknown[]) => ({ id: "b", name: "B", code: "BB", enabled: true, priority: 1, trigger: "any", conditions: { match: "all", rules: [] }, steps });
    const good = [1, 2, 3, 4].map(i => ({ agent: `a${i}`, model: "freddai-level:smart", effort: "default" }));
    const file = parseBucketsFile(JSON.stringify({ version: 2, buckets: [bucket([step([{ bad: true }, ...good]), step([]), step(undefined)])], rulesLearned: [] }));
    const [a, b, c] = file.buckets[0].steps;
    expect(a.models?.map(m => m.agent)).toEqual(["a1", "a2", "a3"]);
    expect("models" in b).toBe(false);
    expect("models" in c).toBe(false);
  });
});

describe("onlyAfterRead", () => {
  const raw = { id: "b", name: "B", code: "BB", enabled: true, priority: 1, trigger: "new_message", sourceIds: ["s1"], conditions: { match: "all", rules: [] }, steps: [{ id: "s", kind: "archive", label: "Archive" }] };
  const file = (b: Record<string, unknown>) => JSON.stringify({ version: 2, buckets: [b], rulesLearned: [] });
  const saved = async (parsed: ReturnType<typeof parseBucketsFile>) => { writes.length = 0; await saveBuckets(parsed); return JSON.parse(writes.find(w => w.name === "scout-buckets.json")!.content).buckets[0]; };
  it("loads false when the file has no onlyAfterRead", () => {
    expect(parseBucketsFile(file(raw)).buckets[0]!.onlyAfterRead).toBe(false);
  });
  it("load -> save -> load keeps an old bucket off and changes nothing else", async () => {
    const out = await saved(parseBucketsFile(file(raw)));
    expect(out.onlyAfterRead).toBe(false);
    const { onlyAfterRead: _off, ...rest } = out;
    expect(rest).toMatchObject(raw);
    expect(parseBucketsFile(file(out)).buckets[0]!.onlyAfterRead).toBe(false);
  });
  it("true round-trips", async () => {
    const parsed = parseBucketsFile(file({ ...raw, onlyAfterRead: true }));
    expect(parsed.buckets[0]!.onlyAfterRead).toBe(true);
    const out = await saved(parsed);
    expect(out.onlyAfterRead).toBe(true);
    expect(parseBucketsFile(file(out)).buckets[0]!.onlyAfterRead).toBe(true);
  });
  it("a non-boolean value fails loudly with the field path", () => {
    for (const v of ["yes", 1, null]) expect(() => parseBucketsFile(file({ ...raw, onlyAfterRead: v }))).toThrow(/buckets\[0\]\.onlyAfterRead must be true or false/);
  });
});
