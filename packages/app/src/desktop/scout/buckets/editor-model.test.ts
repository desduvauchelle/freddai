import { describe, expect, it } from "vitest";
import { fixtureState } from "../fixture";
import { LEGACY_DRAFT_PLACEHOLDER, newStep, stepConfigProblems, stepConfigText } from "./editor-model";
import { fromItemDraft, newDraft, STEP_DEFS } from "./editor-model";

describe("newDraft", () => {
  const s = fixtureState();
  const gmail = s.items.sources.map(x => ({ ...x, kind: "gmail" as const, paused: false, removed: false }));
  const state = { ...s, items: { ...s.items, sources: gmail } };
  it("has no steps, so no Gmail label, but the label step stays available to add", () => {
    expect(newDraft(state, 1).steps).toEqual([]);
    expect(fromItemDraft(state, state.items.items[0]!, 1).steps).toEqual([]);
    expect(STEP_DEFS.some(d => d.kind === "label")).toBe(true);
    expect(newStep("label")).toMatchObject({ kind: "label", label: "Add label" });
  });
  it("belongs to exactly the selected account", () => {
    expect(newDraft(state, 1, gmail[1]!.id).sourceIds).toEqual([gmail[1]!.id]);
  });
  it("falls back to the first active Gmail source, and to [] with no source", () => {
    expect(newDraft(state, 1).sourceIds).toEqual([gmail[0]!.id]);
    expect(newDraft({ ...state, items: { ...state.items, sources: [] } }, 1).sourceIds).toEqual([]);
  });
});

describe("label and draft-reply steps", () => {
  it("new steps carry no placeholder detail", () => {
    expect(newStep("label").detail ?? "").toBe("");
    expect(newStep("draft_reply").detail ?? "").toBe("");
  });
  it("a new bucket starts with no unconfigured steps", () => {
    const st = fixtureState();
    expect(newDraft(st, 1).steps.filter(x => x.kind === "label" || x.kind === "draft_reply")).toEqual([]);
    expect(stepConfigProblems(newDraft(st, 1))).toEqual([]);
  });
  it("'Waits for your OK' is an old placeholder too", () => {
    expect(stepConfigText({ kind: "draft_reply", detail: "Waits for your OK" })).toBe("");
  });
  it("the old placeholder reads as empty, real text does not", () => {
    expect(stepConfigText({ kind: "draft_reply", detail: LEGACY_DRAFT_PLACEHOLDER })).toBe("");
    expect(stepConfigText({ kind: "draft_reply", detail: "Thanks, got it." })).toBe("Thanks, got it.");
  });
  it("enabled unconfigured steps are problems naming the step; disabled or configured ones are not", () => {
    const label = { ...newStep("label"), detail: "  " };
    const draft = { ...newStep("draft_reply"), detail: LEGACY_DRAFT_PLACEHOLDER };
    expect(stepConfigProblems({ steps: [label, draft] }).map(p => p.message)).toEqual([`Step "Add label": Enter the label name`, `Step "Draft a reply": Write the reply text`]);
    expect(stepConfigProblems({ steps: [{ ...label, enabled: false }, { ...draft, detail: "Hi" }, { ...label, detail: "Receipts" }] })).toEqual([]);
  });
});
