import { describe, expect, it } from "vitest";
import { STALE_SYNC_MS, syncHealth } from "./sync-health";

const NOW = 1_800_000_000_000;
const gmail = { kind: "gmail" as const, syncState: "live" as const };

describe("syncHealth", () => {
  it("is ok right after a sync", () => {
    expect(syncHealth({ ...gmail, lastSyncedAt: NOW - 60_000 }, NOW)).toEqual({ kind: "ok" });
  });
  it("reports a failed sync with its full error and time, even when an old lastSyncedAt exists", () => {
    expect(syncHealth({ ...gmail, syncState: "error", lastSyncedAt: NOW - 1000, lastError: "boom", lastErrorAt: NOW - 5 }, NOW)).toEqual({ kind: "failed", error: "boom", at: NOW - 5 });
  });
  it("reports a failed sync from syncState alone (older host records carry no error text)", () => {
    expect(syncHealth({ ...gmail, syncState: "error", lastSyncedAt: NOW - 1000 }, NOW)).toEqual({ kind: "failed", error: undefined, at: undefined });
  });
  it("is stale when the last sync is older than the threshold or never happened", () => {
    expect(syncHealth({ ...gmail, lastSyncedAt: NOW - STALE_SYNC_MS - 1 }, NOW)).toEqual({ kind: "stale", since: NOW - STALE_SYNC_MS - 1 });
    expect(syncHealth(gmail, NOW)).toEqual({ kind: "stale" });
    expect(syncHealth({ kind: "gmail", syncState: "never" }, NOW)).toEqual({ kind: "stale" });
  });
  it("does not judge the age of sources the host sync does not pull", () => {
    expect(syncHealth({ kind: "slack", syncState: "live" }, NOW)).toEqual({ kind: "ok" });
  });
});
