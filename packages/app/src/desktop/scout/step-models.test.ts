import { describe, expect, it } from "vitest";
import { normalizeStepModels } from "./step-models";

describe("normalizeStepModels", () => {
  it("returns undefined for non-arrays and empty lists", () => {
    expect(normalizeStepModels(undefined)).toBeUndefined();
    expect(normalizeStepModels("x")).toBeUndefined();
    expect(normalizeStepModels([])).toBeUndefined();
  });
  it("drops malformed entries, defaults effort, keeps speed", () => {
    expect(normalizeStepModels([null, 3, { agent: "", model: "m" }, { model: "m" }, { agent: "a", model: 1 }, { agent: "a1", model: "freddai-level:smart" }, { agent: "a2", model: "opus", effort: "high", speed: "fast", extra: 1 }]))
      .toEqual([{ agent: "a1", model: "freddai-level:smart", effort: "default" }, { agent: "a2", model: "opus", effort: "high", speed: "fast" }]);
  });
  it("clamps to 3 in order", () => {
    const l = [1, 2, 3, 4, 5].map(i => ({ agent: `a${i}`, model: "m", effort: "default" }));
    expect(normalizeStepModels(l)?.map(m => m.agent)).toEqual(["a1", "a2", "a3"]);
  });
});
