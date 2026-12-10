import { expect, it } from "vitest";
import { storedCommanderSelection } from "./commander-selection";

const accounts = [{ id: "a" }, { id: "b" }];
it("uses the stored Commander pick while its agent exists", () => {
  const stored = { account: "b", model: "opus", effort: "high" };
  expect(storedCommanderSelection(stored, accounts)).toBe(stored);
});
it("falls back (null) on first use or when the stored agent was removed", () => {
  expect(storedCommanderSelection(undefined, accounts)).toBeNull();
  expect(storedCommanderSelection({ account: "", model: "", effort: "default" }, accounts)).toBeNull();
  expect(storedCommanderSelection({ account: "gone", model: "x", effort: "default" }, accounts)).toBeNull();
});
