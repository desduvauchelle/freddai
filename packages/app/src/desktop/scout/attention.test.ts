import { describe, expect, it } from "vitest";
import { attentionOf } from "./attention";
import { failedItem, failedProposal } from "./overview/test-state";
import type { Item } from "./types";

const base: Item = { ...failedItem, timeline: undefined, proposalId: undefined };
const item = (over: Partial<Item>): Item => ({ ...base, ...over });
const proposal = (over: Record<string, unknown>) => ({ ...failedProposal, state: "pending", results: [], ...over }) as typeof failedProposal;

describe("attentionOf", () => {
  it("returns null when the item does not need the user", () => {
    for (const status of ["new", "handled", "waiting", "done", "ignored", "snoozed"] as const) expect(attentionOf(item({ status }))).toBeNull();
  });

  it("failed: the real case, from the proposal and the timeline", () => {
    const a = attentionOf(failedItem, failedProposal)!;
    expect(a.kind).toBe("failed");
    expect(a.short).toMatch(/^Couldn't finish: Claude Code froze/);
    expect(a.short.length).toBeLessThanOrEqual(64);
    expect(a.short.endsWith(".")).toBe(false);
    expect(a.title).toBe("The automation could not finish");
    expect(a.detail).toContain("Freddai terminated it. Diagnostics: /Users/x/logs/claude-freeze-61666-1796011750.txt. Resend your message to continue.");
    expect(a.todo).toBe("Do it yourself, then mark it done, or dismiss it.");
  });

  it("failed: from the timeline alone, when the proposal is not loaded", () => {
    const a = attentionOf(failedItem)!;
    expect(a.kind).toBe("failed");
    expect(a.short).toBe("Couldn't finish: Use a skill: Claude Code froze: no output…");
    expect(a.detail).toContain("Use a skill: Claude Code froze");
  });

  it("failed: a failed proposal with no error text is still said out loud", () => {
    const a = attentionOf(item({ status: "needs_review" }), proposal({ state: "failed" }))!;
    expect(a.kind).toBe("failed");
    expect(a.short).toBe("Couldn't finish (no error recorded)");
    expect(a.detail).toMatch(/no error text was recorded/);
  });

  it("failed beats stopped", () => {
    expect(attentionOf(item({ stoppedFor: "low confidence", timeline: failedItem.timeline }))!.kind).toBe("failed");
  });

  it("stopped: item.stoppedFor, with the suggested call on a new line", () => {
    const a = attentionOf(item({ stoppedFor: "a quote over $1,000 needs your OK", myCall: { kind: "approve_send", label: "Approve & send", summary: "Send the pilot pricing reply." } }))!;
    expect(a).toMatchObject({ kind: "stopped", short: "Stopped: a quote over $1,000 needs your OK", title: "Stopped for you", todo: "Check it, then approve or dismiss." });
    expect(a.detail).toBe("a quote over $1,000 needs your OK\nSuggested: Send the pilot pricing reply.");
  });

  it("stopped: falls back to the proposal's stop_reason", () => {
    const a = attentionOf(item({}), proposal({ stop_reason: "the sender is not in Lucy" }))!;
    expect(a.kind).toBe("stopped");
    expect(a.detail).toBe("the sender is not in Lucy");
  });

  it("your_call: myCall without a stop reason", () => {
    const a = attentionOf(item({ myCall: { kind: "approve_send", label: "Approve & send", summary: "Send the reply." } }))!;
    expect(a).toMatchObject({ kind: "your_call", short: "Waiting for your OK: Approve & send", title: "Waiting for your OK", detail: "Send the reply.", todo: "Approve it in the Inflow check, or dismiss." });
  });

  it("follow_through: needs_review with follow-through on", () => {
    const a = attentionOf(item({ followThrough: true }))!;
    expect(a).toMatchObject({ kind: "follow_through", short: "Approved: confirm it got done", title: "Confirm it got done" });
    expect(a.todo).toMatch(/mark it done/);
  });

  it("unknown: never blank when nothing explains it", () => {
    for (const status of ["needs_review", "to_check"] as const) {
      const a = attentionOf(item({ status }))!;
      expect(a).toMatchObject({ kind: "unknown", short: "Needs your review (no reason recorded)", title: "Needs your review" });
      expect(a.todo).toMatch(/No reason was recorded/);
    }
  });
});
