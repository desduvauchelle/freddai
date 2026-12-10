import { describe, expect, it, vi } from "vitest";
import { makeTestState } from "../overview/test-state";
import { unbucketedEmails } from "../inflow/inflow-model";
import type { Bucket, ScoutState } from "../types";
import { buildSuggestionsPrompt, runAgentSuggestions, SUGGEST_TOOL, type AgentSuggestDeps } from "./agent";

const state = () => { const s = makeTestState(); s.buckets.buckets = s.buckets.buckets.filter(b => !b.suggested); return s; };
const pending = (id: string): Bucket => ({ ...state().buckets.buckets[0]!, id, name: id, suggested: true, enabled: false, suggestion: { pattern: id, summary: "", matchedItemIds: [], detectedAt: "", windowDays: 7, status: "pending" } });
const withBuckets = (s: ScoutState, ...b: Bucket[]): ScoutState => ({ ...s, buckets: { ...s.buckets, buckets: [...s.buckets.buckets, ...b] } });

describe("suggestions-only prompt", () => {
  it("lists only the no-bucket emails, existing buckets and already-suggested names, and uses the narrow tool", () => {
    const s = state();
    s.buckets.buckets.push({ ...pending("x"), name: "Old idea", suggestion: { ...pending("x").suggestion!, status: "dismissed" } });
    const emails = unbucketedEmails(s);
    const p = buildSuggestionsPrompt({ state: s, emails, now: 1 });
    for (const e of emails) expect(p).toContain(e.id);
    expect(p).not.toContain("i2 |"); // slack item is out of scope
    expect(p).toContain("SUGGESTIONS ONLY");
    expect(p).toContain("Old idea (dismissed)");
    expect(p).toContain(s.buckets.buckets[0]!.name);
    expect(p).toContain(`call \`${SUGGEST_TOOL}\``);
    expect(p).toContain("do not call `freddai_scout_write_inbox`");
    expect(p).not.toContain("SAVE: call `freddai_scout_write_inbox`");
  });
});

describe("runAgentSuggestions", () => {
  const deps = (s: ScoutState, over: Partial<AgentSuggestDeps> = {}): AgentSuggestDeps => ({
    state: s, emails: unbucketedEmails(s), now: 1,
    run: vi.fn(async () => "thread-1"), waitForThread: vi.fn(async () => {}), reload: vi.fn(async () => withBuckets(s, pending("sug-a"), pending("sug-b"))), ...over,
  });

  it("launches the agent, waits for the thread, reloads and reports only suggestions that are new", async () => {
    const s = withBuckets(state(), pending("sug-b"));
    const d = deps(s);
    const r = await runAgentSuggestions(d);
    expect(vi.mocked(d.run).mock.calls[0]![0]).toContain("SUGGESTIONS ONLY");
    expect(d.waitForThread).toHaveBeenCalledWith("thread-1");
    expect(vi.mocked(d.waitForThread).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(d.reload).mock.invocationCallOrder[0]!);
    expect(r.added).toEqual(["sug-a"]);
  });

  it("reports zero when nothing new is pending", async () => {
    const s = state();
    expect((await runAgentSuggestions(deps(s, { reload: async () => s }))).added).toEqual([]);
  });

  it("a dismissed or approved suggestion appearing is not counted as new pending", async () => {
    const s = state();
    const done = { ...pending("sug-c"), suggestion: { ...pending("sug-c").suggestion!, status: "dismissed" as const } };
    expect((await runAgentSuggestions(deps(s, { reload: async () => withBuckets(s, done) }))).added).toEqual([]);
  });

  it("is loud: no thread, failed thread and failed reload all throw and skip later steps", async () => {
    const s = state();
    await expect(runAgentSuggestions(deps(s, { run: vi.fn(async () => undefined) }))).rejects.toThrow(/did not return a thread/);
    const d = deps(s, { waitForThread: vi.fn(async () => { throw new Error("The Scout agent run failed."); }) });
    await expect(runAgentSuggestions(d)).rejects.toThrow("The Scout agent run failed.");
    expect(d.reload).not.toHaveBeenCalled();
    await expect(runAgentSuggestions(deps(s, { reload: async () => { throw new Error("scout-inbox.json: bad field"); } }))).rejects.toThrow("scout-inbox.json: bad field");
  });
});
