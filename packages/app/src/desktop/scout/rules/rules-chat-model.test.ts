import { describe, expect, it } from "vitest";
import { fixtureState } from "../fixture";
import { buildRulesPrompt, describeChanges, mergePatch, PATCHABLE, validatePatch } from "./rules-chat-model";

const s = fixtureState();
const bucket = s.buckets.buckets.find(b => b.id === "b-support")!;
const sources = s.items.sources;

describe("onlyAfterRead in the Rules chat", () => {
  it("is patchable and accepted as a boolean", () => {
    expect(PATCHABLE).toContain("onlyAfterRead");
    expect(validatePatch({ onlyAfterRead: true }, bucket, sources)).toEqual({ patch: { onlyAfterRead: true }, errors: [] });
    expect(validatePatch({ onlyAfterRead: false }, bucket, sources)).toEqual({ patch: { onlyAfterRead: false }, errors: [] });
  });
  it("is rejected when not a boolean, naming the field", () => {
    for (const v of ["true", 1, null]) {
      const r = validatePatch({ onlyAfterRead: v }, bucket, sources);
      expect(r.patch).toEqual({});
      expect(r.errors).toEqual(['"onlyAfterRead" must be true or false.']);
    }
  });
  it("is described in plain words only when it changes, and merges", () => {
    expect(describeChanges(bucket, { onlyAfterRead: true }, sources).join(" ")).toMatch(/after it is marked as read/);
    expect(describeChanges({ ...bucket, onlyAfterRead: true }, { onlyAfterRead: false }, sources).join(" ")).toMatch(/right away/);
    expect(describeChanges(bucket, { onlyAfterRead: false }, sources)).toEqual([]);
    expect(describeChanges({ ...bucket, onlyAfterRead: true }, { onlyAfterRead: true }, sources)).toEqual([]);
    expect(mergePatch(bucket, { onlyAfterRead: true }).onlyAfterRead).toBe(true);
  });
  it("shows the current value to the model and lists it as patchable", () => {
    const p = buildRulesPrompt({ ...bucket, onlyAfterRead: true }, sources, "hi");
    expect(p).toContain('"onlyAfterRead": true');
    expect(p).toContain("onlyAfterRead");
  });
});
