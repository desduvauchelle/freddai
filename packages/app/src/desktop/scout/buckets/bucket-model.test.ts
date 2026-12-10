import { describe, expect, it, vi } from "vitest";
import { addSource, approveSuggestion, dismissSuggestion, exampleOf, isStepEnabled, removeSource, reorderSteps, setExample, toggleStep } from "./bucket-model";
import { loadBucketSkillContexts } from "./bucket-skills";
import type { Bucket } from "../types";

const b = (o: Partial<Bucket> = {}): Bucket => ({
  id: "b1", name: "B", code: "BB", workspaceId: null, enabled: false, priority: 0, trigger: "new_message", sourceIds: ["s1"], conditions: { match: "all", rules: [] },
  steps: [{ id: "a", kind: "label", label: "A" }, { id: "b", kind: "archive", label: "B" }, { id: "c", kind: "log", label: "C" }], stopIf: [], followThrough: false, createdAt: 0, updatedAt: 0, ...o,
});
const sugg = { pattern: "p", summary: "s", matchedItemIds: ["i1"], detectedAt: "2026-01-01T00:00:00Z", windowDays: 14, status: "pending" as const };

describe("suggestions", () => {
  it("approve clears suggested, enables, marks approved; old buckets without a suggestion still work", () => {
    const r = approveSuggestion(b({ suggested: true, suggestion: sugg }));
    expect(r).toMatchObject({ suggested: false, enabled: true, suggestion: { status: "approved", pattern: "p" } });
    expect(approveSuggestion(b({ suggested: true })).suggestion).toBeUndefined();
  });
  it("dismiss clears suggested and marks dismissed", () => {
    expect(dismissSuggestion(b({ suggested: true, suggestion: sugg }))).toMatchObject({ suggested: false, enabled: false, suggestion: { status: "dismissed" } });
  });
});

describe("setExample", () => {
  it("bulk marks, moves between lists and removes; never in both", () => {
    let x = setExample(b(), ["i1", "i2", "i2"], "positive");
    expect(x.examples).toEqual({ positive: ["i1", "i2"], negative: [] });
    x = setExample(x, ["i2", "i3"], "negative");
    expect(x.examples).toEqual({ positive: ["i1"], negative: ["i2", "i3"] });
    expect(exampleOf(x, "i2")).toBe("negative");
    x = setExample(x, ["i1", "i3"], null);
    expect(x.examples).toEqual({ positive: [], negative: ["i2"] });
    expect(exampleOf(x, "i1")).toBeNull();
  });
});

describe("steps and sources", () => {
  it("reorders and rejects out-of-range", () => {
    expect(reorderSteps(b(), 0, 2).steps.map(s => s.id)).toEqual(["b", "c", "a"]);
    expect(() => reorderSteps(b(), 0, 3)).toThrow(/outside/);
  });
  it("toggles, defaulting to enabled", () => {
    const x = toggleStep(b(), "b");
    expect(x.steps[1].enabled).toBe(false);
    expect(isStepEnabled(x.steps[1])).toBe(false);
    expect(toggleStep(x, "b").steps[1].enabled).toBe(true);
    expect(toggleStep(b(), "a", true).steps[0].enabled).toBe(true);
    expect(() => toggleStep(b(), "zzz")).toThrow(/not in bucket/);
  });
  it("adds and removes sources without duplicates", () => {
    expect(addSource(b(), "s1").sourceIds).toEqual(["s1"]);
    expect(addSource(b(), "s2").sourceIds).toEqual(["s1", "s2"]);
    expect(removeSource(b(), "s1").sourceIds).toEqual([]);
  });
});

describe("loadBucketSkillContexts", () => {
  const tree = { dir: "/d/b1/tone", exists: true, entries: [{ path: "tone/SKILL.md", name: "SKILL.md", kind: "file" as const, size: 1, mtime: 0 }, { path: "tone/refs/p.pdf", name: "p.pdf", kind: "file" as const, size: 1, mtime: 0 }] };
  const api = { list: async () => tree, readText: async () => "BODY" };
  it("loads enabled use_skill steps only and lists readable files", async () => {
    const out = (await loadBucketSkillContexts([{ id: "b1", steps: [{ kind: "use_skill", skillName: "tone" }, { kind: "use_skill", skillName: "off", enabled: false }] }], api)).contexts;
    expect(out).toEqual({ b1: { tone: { skill: "tone", dir: "/d/b1/tone", instructions: "BODY", files: ["/d/b1/tone/refs/p.pdf"] } } });
  });
  it("reports a missing skill as a failure instead of throwing", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const out = await loadBucketSkillContexts([{ id: "b1", steps: [{ kind: "use_skill", skillName: "x" }] }], { list: async () => ({ ...tree, exists: false, entries: [] }), readText: api.readText });
    expect(out.contexts).toEqual({});
    expect(out.failures).toHaveLength(1);
    expect(out.failures[0]!.message).toMatch(/no SKILL.md/);
    err.mockRestore();
  });
});
