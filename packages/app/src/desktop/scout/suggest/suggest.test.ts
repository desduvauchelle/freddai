import { describe, expect, it, vi } from "vitest";
import type { Bucket, InflowCheck, Item, ScoutState } from "../types";
import { SUPPORTED_STEPS } from "../buckets/auto-model";
import { DAY_MS, manualActionOf, mineCandidates, subjectPhrase, MIN_ACTED_ITEMS } from "./mine";
import { draftBucket, listNames, stepsFor, summaryFor } from "./draft";
import { collectHistorySignals, type HistoryAction, type HistorySignal } from "./history";
import { applySuggestions, findSuggestions, MAX_PENDING_SUGGESTIONS, runSuggestionDetection } from "./detect";
import { approveSuggestion, dismissSuggestion } from "../buckets/bucket-model";

const NOW = Date.UTC(2026, 10, 18, 12);
let seq = 0;
function item(p: Partial<Item> & { email?: string; company?: string; done?: string; ageDays?: number } = {}): Item {
  const id = p.id ?? `i${++seq}`;
  const email = p.email ?? "billing@stripe.com";
  const { email: _e, company, done, ageDays, ...rest } = p;
  return {
    id, sourceId: "src-gmail", type: "email", title: `Your receipt from Stripe #${seq}`, workspaceId: "w1",
    status: "new", lane: "focus", receivedAt: NOW - (ageDays ?? 1) * DAY_MS, from: { name: "Stripe", email, company }, followThrough: false, pinned: false,
    data: { kind: "email", account: "me@x.example", thread: [] },
    timeline: done ? [{ at: NOW - 1000, label: done }] : [],
    ...rest,
  };
}
const many = (n: number, p: Parameters<typeof item>[0] = {}) => Array.from({ length: n }, () => item(p));
function state(items: Item[], buckets: Bucket[] = [], checks: InflowCheck[] = []): ScoutState {
  return {
    items: { version: 3, generated: NOW, sources: [{ id: "src-gmail", kind: "gmail", account: "me@x.example", label: "Gmail · me", syncState: "live", paused: false }], workspaces: [], items },
    buckets: { version: 2, buckets, rulesLearned: [] }, checks: { version: 1, checks }, sample: false,
  };
}
const bucket = (p: Partial<Bucket>): Bucket => ({ id: "b1", name: "B", code: "BB", workspaceId: null, enabled: true, priority: 0, trigger: "new_message", sourceIds: [], conditions: { match: "all", rules: [] }, steps: [], stopIf: [], followThrough: false, createdAt: 0, updatedAt: 0, ...p });

describe("manual action", () => {
  it("reads timeline, decisions, drafts and status", () => {
    expect(manualActionOf(item({ done: "Archived by you" }))?.action).toBe("archive");
    expect(manualActionOf(item({ done: "Ignored by you" }))?.action).toBe("ignore");
    expect(manualActionOf(item({ done: 'Labeled "Receipts" by you' }))).toEqual({ action: "label", label: "Receipts" });
    expect(manualActionOf(item(), "not_now")?.action).toBe("snooze");
    expect(manualActionOf(item({ draft: { channel: "email", from: "a", to: ["b"], body: "x", status: "sent" } }))?.action).toBe("reply");
    expect(manualActionOf(item({ status: "done" }))?.action).toBe("archive");
    expect(manualActionOf(item())).toBeNull();
  });
  it("subject phrase stops at numbers and drops Re:", () => {
    expect(subjectPhrase("Re: Your receipt from Stripe #123")).toBe("your receipt from");
    expect(subjectPhrase("Invoice 42")).toBeNull();
  });
});

describe("mining", () => {
  it("only looks at the last 7 days, even when asked for more", () => {
    const old = many(6, { done: "Archived by you", ageDays: 8 });
    const r = mineCandidates({ items: old, buckets: [], checks: [], sources: [], now: NOW, windowDays: 30 });
    expect(r.windowDays).toBe(7);
    expect(r.scanned).toBe(0);
    expect(r.candidates).toHaveLength(0);
    const edge = [...many(4, { done: "Archived by you", ageDays: 6.9 }), ...many(3, { done: "Archived by you", ageDays: 7.1 })];
    expect(mineCandidates({ items: edge, buckets: [], checks: [], sources: [], now: NOW }).scanned).toBe(4);
  });

  it(`needs ${MIN_ACTED_ITEMS} acted items with at least 80% the same action`, () => {
    expect(mineCandidates({ items: many(4, { done: "Archived by you" }), buckets: [], checks: [], sources: [], now: NOW }).candidates).toHaveLength(0);
    const five = mineCandidates({ items: many(5, { done: "Archived by you" }), buckets: [], checks: [], sources: [], now: NOW });
    expect(five.candidates[0]).toMatchObject({ pattern: "domain:stripe.com", action: "archive", actedSame: 5 });
    // 8 of 10 = 80% passes; 7 of 10 fails.
    const pass = [...many(8, { done: "Archived by you" }), ...many(2, { done: "Snoozed by you" })];
    expect(mineCandidates({ items: pass, buckets: [], checks: [], sources: [], now: NOW }).candidates[0]?.actedSame).toBe(8);
    const fail = [...many(7, { done: "Archived by you" }), ...many(3, { done: "Snoozed by you" })];
    const r = mineCandidates({ items: fail, buckets: [], checks: [], sources: [], now: NOW });
    expect(r.candidates).toHaveLength(0);
    expect(r.skipped).toContainEqual({ pattern: "domain:stripe.com", reason: "below_same_action" });
  });

  it("excludes items an existing bucket catches", () => {
    const items = many(6, { done: "Archived by you" });
    const b = bucket({ sourceIds: [...new Set(items.map(i => i.sourceId))], conditions: { match: "all", rules: [{ id: "c", field: "from", op: "is_in", value: "@stripe.com" }] } });
    const r = mineCandidates({ items, buckets: [b], checks: [], sources: [], now: NOW });
    expect(r.uncaught).toBe(0);
    expect(r.candidates).toHaveLength(0);
  });

  it("does not re-suggest a pending, approved or dismissed pattern (dismissals stick)", () => {
    const items = many(6, { done: "Archived by you" });
    const first = findSuggestions(state(items), NOW).buckets[0];
    expect(first.suggestion?.pattern).toBe("domain:stripe.com");
    const cases: [Bucket, string][] = [[dismissSuggestion(first), "pattern_dismissed"], [{ ...first, suggestion: { ...first.suggestion!, matchedItemIds: [] } }, "pattern_pending"]];
    for (const [b, reason] of cases) {
      const r = findSuggestions(state(many(6, { done: "Archived by you" }), [b]), NOW + 2 * DAY_MS);
      expect(r.buckets).toHaveLength(0);
      expect(r.event.skippedDetail).toContainEqual({ pattern: "domain:stripe.com", reason });
    }
    // An address under a dismissed domain stays quiet too.
    const r = findSuggestions(state(many(6, { done: "Archived by you", email: "x@stripe.com", title: "Hello there friend" })), NOW);
    expect(r.buckets[0].suggestion?.pattern).toBe("domain:stripe.com");
    const after = findSuggestions(state(many(6, { done: "Archived by you", email: "x@stripe.com", title: "Plain" }), [dismissSuggestion(r.buckets[0])]), NOW);
    expect(after.buckets).toHaveLength(0);
    // Approved: the pattern is now a real bucket.
    const approved = approveSuggestion(first);
    expect(findSuggestions(state(many(6, { done: "Archived by you" }), [{ ...approved, enabled: false }]), NOW).buckets).toHaveLength(0);
  });

  it("prefers the biggest cluster and drops overlapping ones", () => {
    const items = [...many(6, { done: "Archived by you", email: "a@stripe.com" }), ...many(6, { done: "Archived by you", email: "b@stripe.com" })];
    const r = mineCandidates({ items, buckets: [], checks: [], sources: [], now: NOW });
    expect(r.candidates.map(c => c.pattern)).toEqual(["domain:stripe.com"]);
    expect(r.skipped.filter(s => s.reason === "overlaps_better_candidate").map(s => s.pattern).sort()).toEqual(["from:a@stripe.com", "from:b@stripe.com", "subject:your receipt from"]);
  });

  it("clusters by subject across free-mail senders", () => {
    const items = ["ann", "bob", "cat", "dan", "eve"].map(n => item({ email: `${n}@gmail.com`, title: `Weekly team update ${n}`, done: "Ignored by you", from: { name: n, email: `${n}@gmail.com` } }));
    const r = mineCandidates({ items, buckets: [], checks: [], sources: [], now: NOW });
    expect(r.candidates[0]).toMatchObject({ pattern: "subject:weekly team update", action: "ignore" });
  });
});

describe("drafting", () => {
  it("maps actions to supported steps only", () => {
    for (const a of ["archive", "ignore", "reply"] as const) {
      const steps = stepsFor(a, "b", "Receipts");
      expect(steps.length).toBeGreaterThan(0);
      for (const s of steps) expect(SUPPORTED_STEPS.has(s.kind)).toBe(true);
    }
    expect(stepsFor("archive", "b").map(s => s.kind)).toEqual(["archive"]);
    expect(stepsFor("ignore", "b").map(s => s.kind)).toEqual(["archive"]);
    expect(stepsFor("snooze", "b")).toEqual([]);
    expect(stepsFor("reply", "b").map(s => s.kind)).toEqual(["draft_reply"]);
    // Hand-labelling never becomes a Gmail "label" step by default: the owner adds that step themselves.
    expect(stepsFor("label", "b", "Receipts")).toEqual([]);
    expect(stepsFor("label", "b", "Receipts", true).map(s => s.kind)).toEqual(["archive"]);
  });

  it("writes the summary in plain words", () => {
    const items = [
      ...many(6, { email: "a@stripe.com", title: "Your receipt from Stripe", done: "Archived by you" }),
      ...many(6, { email: "a@notion.so", title: "Your receipt from Notion", done: "Archived by you" }),
      ...many(6, { email: "a@figma.com", title: "Your receipt from Figma", done: "Archived by you" }),
      ...many(4, { email: "a@vercel.com", title: "Your receipt from Vercel", done: "Archived by you" }),
      item({ email: "b@vercel.com", title: "Your receipt from Vercel" }),
    ];
    const c = mineCandidates({ items, buckets: [], checks: [], sources: [], now: NOW }).candidates.find(x => x.kind === "subject")!;
    expect(c).toBeTruthy();
    expect(summaryFor(c, 7)).toBe("23 emails titled “your receipt from…” from Figma, Notion, Stripe and Vercel in the last 7 days. You archived 22 of them.");
    const domain = mineCandidates({ items: many(6, { done: "Archived by you" }), buckets: [], checks: [], sources: [], now: NOW }).candidates[0];
    expect(summaryFor(domain, 7)).toBe("6 emails from Stripe in the last 7 days. You archived 6 of them.");
    expect(listNames(["A", "B", "C", "D", "E", "F"])).toBe("A, B, C, D and 2 more");
  });

  it("drafts a pending suggested bucket with examples and a working condition", () => {
    const items = many(6, { done: "Archived by you" });
    const c = mineCandidates({ items, buckets: [], checks: [], sources: [], now: NOW }).candidates[0];
    const b = draftBucket(c, { now: NOW, windowDays: 7, priority: 3 });
    expect(b).toMatchObject({ suggested: true, enabled: false, name: "Archive Stripe emails", code: "ST", sourceIds: ["src-gmail"], workspaceId: "w1",
      conditions: { match: "all", rules: [{ field: "from", op: "is_in", value: "@stripe.com" }] } });
    expect(b.suggestion).toMatchObject({ pattern: "domain:stripe.com", windowDays: 7, status: "pending", detectedAt: new Date(NOW).toISOString() });
    expect(b.suggestion!.matchedItemIds.sort()).toEqual(items.map(i => i.id).sort());
    expect(b.examples).toEqual({ positive: b.suggestion!.matchedItemIds, negative: [] });
    expect(draftBucket(c, { now: NOW + 5, windowDays: 7, priority: 3 }).id).toBe(b.id);
  });
});

describe("runs", () => {
  const clusters = (n: number) => Array.from({ length: n }, (_, k) => many(5, { email: `n@org${k}.com`, title: `Note ${k}`, done: "Archived by you" })).flat();

  it(`caps pending suggestions at ${MAX_PENDING_SUGGESTIONS}`, () => {
    const r = findSuggestions(state(clusters(7)), NOW);
    expect(r.buckets).toHaveLength(5);
    expect(r.event.skipped.cap_reached).toBe(2);
    const s1 = applySuggestions(state(clusters(7)), r.buckets.slice(0, 3));
    const r2 = findSuggestions(s1, NOW);
    expect(r2.buckets).toHaveLength(2);
  });

  it("logs one structured event and skips sample data on automatic runs", () => {
    const log = vi.fn();
    const s = state(clusters(1));
    const a = runSuggestionDetection({ state: s, now: NOW, log });
    expect(a).toMatchObject({ ran: true });
    expect(log).toHaveBeenCalledWith(expect.objectContaining({ event: "scout.suggest.run", trigger: "auto", windowDays: 7, itemsScanned: 5, candidates: 1, created: 1 }));
    expect(runSuggestionDetection({ state: s, now: NOW + 1, log, force: true })).toMatchObject({ ran: true });
    expect(runSuggestionDetection({ state: { ...s, sample: true }, now: NOW + 9 * DAY_MS, log })).toEqual({ ran: false, reason: "sample_data" });
  });

  it("fails loudly", () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const onError = vi.fn();
    const log = () => { throw new Error("storage broken"); };
    expect(runSuggestionDetection({ state: state([]), now: NOW, log, onError })).toEqual({ ran: false, reason: "failed", error: "storage broken" });
    expect(err).toHaveBeenCalled();
    expect(onError).toHaveBeenCalledWith("Could not look for suggested buckets: storage broken");
    err.mockRestore();
  });
});

describe("Gmail history signals", () => {
  let n = 0;
  const sig = (p: Partial<HistorySignal> & { actions: HistoryAction[]; ageDays?: number }): HistorySignal => {
    const { ageDays, ...rest } = p;
    const id = `g${++n}`;
    return { messageId: id, threadId: `t${id}`, sourceId: "src-gmail", from: "receipts@stripe.com", fromName: "Stripe", fromDomain: "stripe.com", subject: `Your receipt from Stripe #${n}`, receivedAt: NOW - (ageDays ?? 1) * DAY_MS, ...rest };
  };
  const sigs = (k: number, p: Parameters<typeof sig>[0]) => Array.from({ length: k }, () => sig(p));
  const mine = (signals: HistorySignal[], items: Item[] = []) => mineCandidates({ items, buckets: [], checks: [], sources: state([]).items.sources, now: NOW, signals });

  it("clusters Gmail labels by domain and names the label", () => {
    const r = mine(sigs(6, { actions: [{ label: "Receipts" }] }));
    expect(r.candidates).toHaveLength(1);
    expect(r.candidates[0]).toMatchObject({ pattern: "domain:stripe.com", action: "label", label: "Receipts", actedSame: 6 });
    expect(r.signalsOnly).toBe(6);
  });
  it("archived, replied and deleted map to steps; deleted archives", () => {
    expect(mine(sigs(5, { actions: ["archived"] })).candidates[0].action).toBe("archive");
    expect(mine(sigs(5, { actions: ["replied", "archived"] })).candidates[0].action).toBe("reply");
    const del = mine(sigs(5, { actions: ["deleted"] })).candidates[0];
    expect(del.action).toBe("delete");
    expect(stepsFor("delete", "b").map(s => s.kind)).toEqual(["archive"]);
    expect(stepsFor("reply", "b").map(s => s.kind)).toEqual(["draft_reply"]);
    expect(stepsFor("label", "b", "Receipts").map(s => s.kind)).toEqual([]);
    for (const a of ["archive", "ignore", "snooze", "reply", "label", "delete"] as const) for (const st of stepsFor(a, "b", "X")) expect(["read_thread", "match_issue", "notify", "snooze"]).not.toContain(st.kind);
    expect(stepsFor("reply", "b")[0]!.detail ?? "").toBe("");
    for (const a of ["archive", "reply", "label", "delete"] as const) for (const st of stepsFor(a, "b", "X")) expect(SUPPORTED_STEPS.has(st.kind)).toBe(true);
  });
  it("most specific wins: replied > label > archived > deleted", () => {
    const r = mine(sigs(5, { actions: ["archived", { label: "Clients" }, "replied"] }));
    expect(r.candidates[0].action).toBe("reply");
    expect(mine(sigs(5, { actions: ["archived", { label: "Clients" }] })).candidates[0].action).toBe("label");
    expect(mine(sigs(5, { actions: ["deleted"] })).candidates[0].action).toBe("delete");
  });
  it("read-only and starred messages count as no action", () => {
    expect(mine(sigs(8, { actions: ["read_only"] })).candidates).toHaveLength(0);
    expect(mine(sigs(8, { actions: ["starred"] })).candidates).toHaveLength(0);
  });
  it("clusters by List-Id across senders", () => {
    const list = Array.from({ length: 6 }, (_, k) => sig({ from: `a${k}@mail${k}.example`, fromDomain: `mail${k}.example`, subject: `Digest ${k}`, listId: "weekly.news.example", actions: ["archived"] }));
    const r = mine(list);
    const c = r.candidates.find(x => x.kind === "list")!;
    expect(c.pattern).toBe("list:weekly.news.example");
    expect(c.items).toHaveLength(6);
    const bucket = draftBucket(c, { now: NOW, windowDays: 7, priority: 1 });
    expect(bucket.conditions.rules[0]).toMatchObject({ field: "from", op: "is_in" });
    expect(bucket.conditions.rules[0].value).toContain("a0@mail0.example");
  });
  it("merges with Scout-side actions and dedupes by message id", () => {
    const scout = many(3, { email: "receipts@stripe.com", done: "Archived by you", externalId: undefined });
    scout.forEach((it, k) => { it.externalId = `g-m${k}`; });
    const dupes = scout.map((_, k) => sig({ messageId: `g-m${k}`, actions: [{ label: "Receipts" }] }));
    const extra = sigs(2, { actions: [{ label: "Receipts" }] });
    const r = mine([...dupes, ...extra, ...dupes], scout);
    // 3 existing items (enriched by Gmail: label beats the Scout archive) + 2 Gmail-only: 5, no double counting.
    expect(r.signalsInWindow).toBe(5);
    expect(r.signalsOnly).toBe(2);
    expect(r.scanned).toBe(5);
    expect(r.candidates[0]).toMatchObject({ action: "label", label: "Receipts", actedSame: 5 });
    expect(r.candidates[0].items).toHaveLength(5);
    // Scout-side only, with signals that carry no action: Scout's action still counts.
    const r2 = mine(scout.map((_, k) => sig({ messageId: `g-m${k}`, actions: ["read_only"] })), [...scout, ...many(2, { email: "receipts@stripe.com", done: "Archived by you" })]);
    expect(r2.candidates[0]).toMatchObject({ action: "archive", actedSame: 5 });
  });
  it("ignores signals older than 7 days and ones from the future", () => {
    const r = mine([...sigs(4, { actions: ["archived"] }), ...sigs(5, { actions: ["archived"], ageDays: 8 }), sig({ actions: ["archived"], ageDays: -1 })]);
    expect(r.signalsInWindow).toBe(4);
    expect(r.candidates).toHaveLength(0);
    expect(mine(sigs(5, { actions: ["archived"], ageDays: 7.5 })).candidates).toHaveLength(0);
  });
  it("needs the usual 5 items and 80% agreement", () => {
    expect(mine(sigs(4, { actions: ["archived"] })).candidates).toHaveLength(0);
    expect(mine([...sigs(4, { actions: ["archived"] }), ...sigs(2, { actions: ["replied"] })]).candidates).toHaveLength(0);
  });
  it("summary reads as what the user did in Gmail", () => {
    const labelled = mine(sigs(14, { actions: [{ label: "Receipts" }, "archived"] })).candidates[0];
    expect(summaryFor(labelled, 7)).toBe("You labelled 14 emails from Stripe as “Receipts” and archived them in Gmail (the last 7 days).");
    const b = draftBucket(labelled, { now: NOW, windowDays: 7, priority: 1 });
    expect(b.steps.map(s => s.kind)).toEqual(["archive"]);
    expect(b.suggestion?.summary).toBe(summaryFor(labelled, 7));
    const noArchive = mine(sigs(6, { actions: [{ label: "Receipts" }] })).candidates[0];
    expect(summaryFor(noArchive, 7)).toBe("You labelled 6 emails from Stripe as “Receipts” in Gmail (the last 7 days).");
    expect(draftBucket(noArchive, { now: NOW, windowDays: 7, priority: 1 }).steps).toEqual([]);
  });
  it("runSuggestionDetection accepts signals and keeps the old call working", () => {
    const log = vi.fn();
    const plain = runSuggestionDetection({ state: state(many(2)), now: NOW, force: true, log });
    expect(plain).toMatchObject({ ran: true });
    const o = runSuggestionDetection({ state: state([]), now: NOW, force: true, log, signals: sigs(6, { actions: ["archived"] }) });
    expect(o.ran && o.buckets).toHaveLength(1);
    expect(o.ran && o.event.historySignals).toBe(6);
    expect(o.ran && o.buckets[0].suggestion?.pattern).toBe("domain:stripe.com");
  });
  it("fetch then detect: signals reach detection, a failed source is named, the working one still counts", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const st = state([]);
    st.items.sources.push({ id: "src-gmail-2", kind: "gmail", account: "work@y.example", label: "Gmail · work", syncState: "live", paused: false });
    const onError = vi.fn();
    const invoke = vi.fn(async () => ({
      signals: sigs(6, { actions: ["archived"] }),
      sources: [{ sourceId: "src-gmail", account: "me@x.example", ok: true, count: 6 }, { sourceId: "src-gmail-2", account: "work@y.example", ok: false, count: 0, error: "HTTP 403" }],
      errors: [{ sourceId: "src-gmail-2", account: "work@y.example", status: 403, reason: "HTTP 403" }],
    }));
    const h = await collectHistorySignals(st, NOW, { invoke: invoke as never, onError });
    expect(invoke).toHaveBeenCalledWith("scout_history_signals", expect.objectContaining({ windowDays: 7 }));
    expect(h.errors.map(e => e.account)).toEqual(["work@y.example"]);
    expect(onError.mock.calls[0][0]).toContain("work@y.example");
    expect(err).toHaveBeenCalled();
    const r = runSuggestionDetection({ state: st, now: NOW, force: true, signals: h.signals, log: vi.fn() });
    expect(r.ran && r.buckets).toHaveLength(1);
    expect(r.ran && r.event.historySignals).toBe(6);
    const sug = r.ran ? r.buckets[0].suggestion! : undefined;
    expect(sug?.matched?.length).toBe(6);
    expect(sug?.matched?.[0]).toMatchObject({ id: expect.stringMatching(/^gmail:src-gmail:/), from: "Stripe", action: "archived" });
    expect(Number.isNaN(Date.parse(sug!.matched![0].receivedAt))).toBe(false);
    err.mockRestore();
  });
  it("collectHistorySignals returns signals, and failures loudly", async () => {
    const st = state([]);
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const onError = vi.fn();
    const ok = await collectHistorySignals(st, NOW, { invoke: async () => ({ signals: sigs(2, { actions: ["archived"] }), sources: [], errors: [] }) as never, onError });
    expect(ok.signals).toHaveLength(2);
    expect(onError).not.toHaveBeenCalled();
    const partial = await collectHistorySignals(st.items.sources, NOW, { onError, invoke: async () => ({ signals: [], sources: [], errors: [{ sourceId: "src-gmail", account: "me@x.example", status: 403, reason: "Google API error: HTTP 403 insufficient scope" }] }) as never });
    expect(partial.errors[0].status).toBe(403);
    expect(onError).toHaveBeenCalledWith(expect.stringContaining("403"));
    const down = await collectHistorySignals(st, NOW, { onError, invoke: async () => { throw new Error("host offline"); } });
    expect(down.signals).toEqual([]);
    expect(down.errors).toHaveLength(1);
    expect(down.errors[0].reason).toBe("host offline");
    expect(err).toHaveBeenCalledWith("[scout.suggest.history]", expect.stringContaining("host offline"));
    err.mockRestore();
    expect((await collectHistorySignals({ ...st, sample: true }, NOW, { invoke: async () => { throw new Error("must not be called"); } })).errors).toEqual([]);
  });
});


describe("history sources", () => {
  it("service-connected Gmail is not sent to the history lookup; only Freddai Google accounts are", async () => {
    const { collectHistorySignals, gmailSources, serviceGmailSources } = await import("./history");
    const sources = [
      { id: "svc-1", kind: "gmail", account: "me@gmail.example", label: "Gmail", syncState: "live", paused: false, serviceId: "ca_1" },
      { id: "src-2", kind: "gmail", account: "work@co.example", label: "Gmail", syncState: "live", paused: false },
      { id: "src-3", kind: "gmail", account: "old@co.example", label: "Gmail", syncState: "live", paused: false, removed: true },
    ] as unknown as import("../types").Source[];
    expect(gmailSources(sources).map(s => s.id)).toEqual(["src-2"]);
    expect(serviceGmailSources(sources).map(s => s.id)).toEqual(["svc-1"]);
    const invoke = vi.fn(async () => ({ signals: [], sources: [], errors: [] }));
    await collectHistorySignals(sources, 0, { invoke: invoke as never });
    expect(invoke).toHaveBeenCalledWith("scout_history_signals", { sources: [{ sourceId: "src-2", account: "work@co.example" }], windowDays: 7 });
    invoke.mockClear();
    await collectHistorySignals([sources[0]!], 0, { invoke: invoke as never });
    expect(invoke).not.toHaveBeenCalled();
  });
});
