import { describe, expect, it } from "vitest";
import { parseBucketsFile } from "../store";
import { COLD_PITCH_REPLY, starterBuckets } from "./templates";

describe("starterBuckets", () => {
  const b = starterBuckets(42);
  it("gives the three contract templates, off and not suggested", () => {
    expect(b.map(x => [x.name, x.code, x.enabled, x.suggested])).toEqual([["Newsletters", "NL", false, false], ["Cold pitches", "CP", false, false], ["Alerts to tasks", "AT", false, false]]);
    expect(b.map(x => x.steps.map(s => s.kind))).toEqual([["unsubscribe", "archive"], ["draft_reply", "archive"], ["create_task"]]);
    expect(b[1]!.steps[0]!.detail).toBe(COLD_PITCH_REPLY);
    expect(b[0]!.steps[0]).toMatchObject({ id: "starter-newsletters-st1", label: "Unsubscribe", tool: "Gmail" });
    expect(b[2]!.steps[0]).toMatchObject({ label: "Add as task", tool: "Scout" });
    expect(b[2]!.conditions.rules[0]).toMatchObject({ field: "from", op: "is_in", value: "@github.com" });
  });
  it("no template carries a label step by default", () => {
    expect(b.flatMap(x => x.steps).some(s => s.kind === "label")).toBe(false);
  });
  it("fills sourceIds with copies of the given ids, empty by default", () => {
    expect(b.every(x => x.sourceIds.length === 0)).toBe(true);
    const ids = ["svc-ca_1"];
    const withIds = starterBuckets(42, ids);
    expect(withIds.map(x => x.sourceIds)).toEqual([["svc-ca_1"], ["svc-ca_1"], ["svc-ca_1"]]);
    expect(withIds[0]!.sourceIds).not.toBe(ids);
  });
  it("round-trips through the buckets file validation", () => {
    expect(parseBucketsFile(JSON.stringify({ version: 2, buckets: b, rulesLearned: [] })).buckets).toHaveLength(3);
  });
});
