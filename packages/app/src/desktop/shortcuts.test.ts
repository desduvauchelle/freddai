import { describe, expect, it } from "vitest";
import { commandFor } from "./shortcuts";
import { stepLevel } from "./model-levels";
import { assistantSwitchModel, levelSelection, orderedAssistants, stepAssistant } from "./agent-selection";

const press = (init: KeyboardEventInit) => commandFor(new KeyboardEvent("keydown", init));
describe("reply selection shortcuts", () => {
  it.each([["ArrowUp", "level-smarter"], ["ArrowDown", "level-faster"], ["ArrowRight", "assistant-next"], ["ArrowLeft", "assistant-previous"]])("Alt+Cmd+%s is %s", (key, id) => {
    expect(press({ key, altKey: true, metaKey: true })).toBe(id);
    expect(press({ key, altKey: true, ctrlKey: true })).toBe(id);
    expect(press({ key, metaKey: true })).toBeUndefined();
    expect(press({ key, altKey: true })).toBeUndefined();
  });
  it("existing shortcuts never match with Alt held", () => {
    expect(press({ key: "k", metaKey: true })).toBe("global-search");
    expect(press({ key: "k", metaKey: true, altKey: true })).toBeUndefined();
  });
});
describe("stepLevel", () => {
  it("steps and clamps without wrapping", () => {
    expect(stepLevel("freddai-level:normal", "smarter")).toBe("smart");
    expect(stepLevel("freddai-level:normal", "faster")).toBe("fast");
    expect(stepLevel("freddai-level:smart", "smarter")).toBeNull();
    expect(stepLevel("freddai-level:fast", "faster")).toBeNull();
    expect(stepLevel("freddai-level:smart", "faster")).toBe("normal");
    expect(stepLevel("", "smarter")).toBe("smart");
  });
  it("custom models jump to the ends", () => {
    expect(stepLevel("opus", "smarter")).toBe("smart");
    expect(stepLevel("opus", "faster")).toBe("fast");
  });
});
describe("stepAssistant", () => {
  const ids = ["a", "b", "c"];
  it("wraps both ways", () => {
    expect(stepAssistant(ids, "a", "next")).toBe("b");
    expect(stepAssistant(ids, "c", "next")).toBe("a");
    expect(stepAssistant(ids, "a", "previous")).toBe("c");
  });
  it("is null with fewer than two assistants", () => {
    expect(stepAssistant(["a"], "a", "next")).toBeNull();
    expect(stepAssistant([], "", "next")).toBeNull();
  });
});
describe("shared selection helpers", () => {
  it("orders by provider then label", () => {
    const options = [{ id: "1", label: "Z", provider: "codex" }, { id: "2", label: "B", provider: "claude" }, { id: "3", label: "A", provider: "claude" }];
    expect(orderedAssistants(options).map(o => o.id)).toEqual(["3", "2", "1"]);
  });
  it("assistant switch keeps the level, resets custom to normal", () => {
    expect(assistantSwitchModel("claude", "freddai-level:smart")).toBe("freddai-level:smart");
    expect(assistantSwitchModel("claude", "opus")).toBe("freddai-level:normal");
  });
  it("level selection resets effort and drops unsupported speed", () => {
    const value = { model: "opus", effort: "high", speed: "fast", agent: "a" };
    expect(levelSelection(value, "claude", "smart")).toEqual({ ...value, model: "freddai-level:smart", effort: "default", speed: "fast" });
    expect(levelSelection(value, "claude", "fast").speed).toBeUndefined();
  });
});
