import { describe, expect, it } from "vitest";
import { compactAgo, boardStatusPresentation } from "./board-status";
import { NOW, makeBoard } from "./boards-test-utils";

describe("boardStatusPresentation", () => {
  it("ok: shows Updated and nothing about checking when the two times are close", () => {
    const p = boardStatusPresentation(makeBoard(), NOW);
    expect(p.tone).toBe("ok");
    expect(p.line).toMatch(/^Updated /);
    expect(p.line).not.toMatch(/checked|next/);
    expect(p.banner).toBeNull();
  });
  it("ok: adds checked when checkedAt is more than a minute after updatedAt, and next when scheduled", () => {
    const p = boardStatusPresentation(makeBoard({ updatedAt: NOW - 3 * 3_600_000, checkedAt: NOW - 5 * 60_000, nextRefreshAt: NOW + 3_600_000 }), NOW);
    expect(p.line).toMatch(/^Updated .+ · checked .+ · next /);
  });
  it("ok: does not mention checked within a minute", () => {
    expect(boardStatusPresentation(makeBoard({ updatedAt: NOW - 600_000, checkedAt: NOW - 600_000 + 30_000 }), NOW).line).not.toMatch(/checked/);
  });
  it("idle pause: says auto-refresh is paused instead of the next refresh, with a muted tone and no banner", () => {
    const p = boardStatusPresentation(makeBoard({ updatedAt: NOW - 3 * 3_600_000, checkedAt: NOW - 3 * 3_600_000, idlePaused: true, nextRefreshAt: null }), NOW);
    expect(p.line).toBe("Updated 3 hours ago · auto-refresh paused, not opened in 24h");
    expect(p.compact).toBe("Paused");
    expect(p.tone).toBe("ok");
    expect(p.banner).toBeNull();
    expect(p.stale).toBe(false);
  });
  it("idle pause: refreshing and failed keep their own wording", () => {
    expect(boardStatusPresentation(makeBoard({ idlePaused: true, status: "refreshing" }), NOW).compact).toBe("Refreshing…");
    expect(boardStatusPresentation(makeBoard({ idlePaused: true, status: "failed" }), NOW).compact).toBe("Refresh failed");
  });
  it("refreshing: says Refreshing and keeps the Updated label", () => {
    const p = boardStatusPresentation(makeBoard({ status: "refreshing", statusDetail: { since: NOW - 60_000 } }), NOW);
    expect(p.refreshing).toBe(true);
    expect(p.line).toMatch(/Refreshing…/);
    expect(p.line).toMatch(/Updated /);
    expect(p.banner).toBeNull();
  });
  it("failed: stale wording with absolute time, no normal Updated wording, banner with the reason", () => {
    const board = makeBoard({ status: "failed", statusDetail: { reason: "The agent could not reach the CRM.", at: NOW - 5 * 60_000 } });
    const p = boardStatusPresentation(board, NOW);
    expect(p.tone).toBe("failed");
    expect(p.stale).toBe(true);
    expect(p.line).toMatch(/^Out of date · last updated /);
    expect(p.line).not.toMatch(/Updated/);
    expect(p.banner?.text).toMatch(/^Refresh failed .+: The agent could not reach the CRM\. Showing content from /);
    expect(p.banner?.text).not.toMatch(/Updated/);
  });
  it("failed: falls back to the refresh error and never hides a missing reason", () => {
    const p = boardStatusPresentation(makeBoard({ status: "failed", statusDetail: null }), NOW);
    expect(p.banner?.text).toMatch(/Unknown error/);
  });
  it.each([
    ["5 seconds ago", -5_000, "just now"],
    ["5 seconds in the future", 5_000, "just now"],
    ["3 minutes ago", -180_000, "3 minutes ago"],
  ])("relative wording: %s", (_name, offset, expected) => {
    const ok = boardStatusPresentation(makeBoard({ updatedAt: NOW + offset, checkedAt: NOW + offset }), NOW);
    expect(ok.line).toBe(`Updated ${expected}`);
    const refreshing = boardStatusPresentation(makeBoard({ status: "refreshing", updatedAt: NOW + offset, checkedAt: NOW + offset, statusDetail: { since: NOW + offset } }), NOW);
    expect(refreshing.line).toBe(`Refreshing… (started ${expected}) · Updated ${expected}`);
    expect(`${ok.line} ${refreshing.line}`).not.toMatch(/in under|since|\bin \d/);
  });
});

describe("compactAgo", () => {
  const ago = (ms: number) => compactAgo(NOW - ms, NOW);
  it("formats boundaries", () => {
    expect(ago(0)).toBe("just now");
    expect(ago(59_999)).toBe("just now");
    expect(ago(60_000)).toBe("1m ago");
    expect(ago(59 * 60_000)).toBe("59m ago");
    expect(ago(60 * 60_000)).toBe("1h ago");
    expect(ago(23 * 3_600_000 + 59 * 60_000)).toBe("23h ago");
    expect(ago(24 * 3_600_000)).toBe("1d ago");
    expect(ago(3 * 86_400_000)).toBe("3d ago");
  });
  it("treats a future time (clock skew) as just now", () => { expect(compactAgo(NOW + 5000, NOW)).toBe("just now"); });
  it("is carried on the presentation: freshness, Refresh failed, Refreshing…", () => {
    expect(boardStatusPresentation(makeBoard({ updatedAt: NOW - 41 * 60_000 }), NOW).compact).toBe("41m ago");
    expect(boardStatusPresentation(makeBoard({ status: "failed" }), NOW).compact).toBe("Refresh failed");
    expect(boardStatusPresentation(makeBoard({ status: "refreshing" }), NOW).compact).toBe("Refreshing…");
  });
});
