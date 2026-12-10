import { describe, expect, it } from "vitest";
import { normalizeSyncResult, syncErrorText, type SyncResult } from "./sync";
import { buildActivity } from "../activity/activity-model";

const base: SyncResult = { syncedAt: 1, sources: [], matched: 0, proposed: 0, executed: 0, needsAgent: 0 };

describe("sync errors", () => {
  it("accepts strings and the host's objects, never [object Object]", () => {
    expect(syncErrorText("plain")).toBe("plain");
    expect(syncErrorText({ error: "Backfill: boom" })).toBe("Backfill: boom");
    expect(syncErrorText({ itemId: "i", bucketId: "b", error: "step failed" })).toBe("step failed");
    expect(syncErrorText({ weird: 1 })).toBe('{"weird":1}');
    const r = normalizeSyncResult({ ...base, errors: ["a", { error: "b" }] as never });
    expect(r.errors).toEqual(["a", "b"]);
  });
  it("the Activity row shows object errors as text", () => {
    const rows = buildActivity({ buckets: [], items: [], sources: [], proposals: [], passes: [], sync: { phase: "done", result: { ...base, errors: [{ error: "Backfill: boom" }] as never } } } as never);
    expect(rows.find(r => r.kind === "sync")!.errors).toContain("Backfill: boom");
  });
});
