import { expect, it } from "vitest";
import { extractRefs, parseDaySummary, splitOpen, stripThreadRefs } from "./day-summary-parse";

const sample = `## Overall
- Freddai got a heavy polish pass: bug walk renamed to "Show and tell" ...
- Open: several iOS builds are installed but unverified; the Scheduled-tasks screen fix still needs an iOS rebuild.

## freddai
- Renamed bug walk → "Show and tell" in UI labels and code names.
- Fixed main-window dragging in the running Mac app.
- Open: the Scheduled tasks fix is not on devices until an iOS rebuild and install.
- Open: iPhone and iPad mini builds are installed but launch is unverified.

## livecaseplus-server
- CI fixed: a Vitest-based unit test was breaking the Mocha \`api-tests\` run.
`;

it("parses the prompt format", () => {
  const p = parseDaySummary(sample)!;
  expect(p.highlights).toHaveLength(1);
  expect(p.overallOpen).toEqual([{ text: "Several iOS builds are installed but unverified; the Scheduled-tasks screen fix still needs an iOS rebuild.", refs: [] }]);
  expect(p.projects.map(x => x.name)).toEqual(["freddai", "livecaseplus-server"]);
  expect(p.projects[0].done).toHaveLength(2);
  expect(p.projects[0].open[0]).toEqual({ text: "The Scheduled tasks fix is not on devices until an iOS rebuild and install.", refs: [] });
  expect(p.doneCount).toBe(3);
  expect(p.openCount).toBe(2);
});

it("accepts bold-only headings and strips colons", () => {
  const p = parseDaySummary("**Overall**\n- Did a thing\n\n**Project X:**\n- Built it\n* Open - ship it")!;
  expect(p.highlights).toEqual([{ text: "Did a thing", refs: [] }]);
  expect(p.projects).toEqual([{ name: "Project X", done: [{ text: "Built it", refs: [] }], open: [{ text: "Ship it", refs: [] }] }]);
});

it("joins continuation lines and nested sub-bullets onto the parent bullet", () => {
  const p = parseDaySummary("## Overall\n- First line\n  continues here\n  - nested detail\n- Second\n\n## A\n- One\n  more")!;
  expect(p.highlights.map(h => h.text)).toEqual(["First line continues here nested detail", "Second"]);
  expect(p.projects[0].done.map(d => d.text)).toEqual(["One more"]);
});

it("handles summaries with no open items", () => {
  const p = parseDaySummary("## Overall\n- Good day\n## A\n- Done 1\n- Done 2")!;
  expect(p.openCount).toBe(0);
  expect(p.doneCount).toBe(2);
});

it("counts overall-only open items when projects have none", () => {
  const p = parseDaySummary("## Overall\n- Good\n- Open: needs review\n## A\n- Done")!;
  expect(p.openCount).toBe(1);
  expect(p.overallOpen).toEqual([{ text: "Needs review", refs: [] }]);
});

it("prefers project open count over overall open", () => {
  const p = parseDaySummary("## Overall\n- Open: x\n## A\n- Open: a\n- Open: b")!;
  expect(p.openCount).toBe(2);
});

it("puts bullets before any heading in highlights", () => {
  const p = parseDaySummary("- Early bullet\n## A\n- Done")!;
  expect(p.highlights).toEqual([{ text: "Early bullet", refs: [] }]);
});

it("returns null for unparseable or empty text", () => {
  expect(parseDaySummary("Just a paragraph of prose.")).toBeNull();
  expect(parseDaySummary("- bullets but no heading")).toBeNull();
  expect(parseDaySummary("## Heading only")).toBeNull();
  expect(parseDaySummary("")).toBeNull();
});

it("capitalises a plain lowercase first word after Open: but keeps mixed-case words", () => {
  expect(splitOpen("Open: iPhone and iPad builds")).toEqual({ text: "iPhone and iPad builds", open: true });
  expect(splitOpen("Open: the fix")).toEqual({ text: "The fix", open: true });
  expect(splitOpen("Open: macOS signing")).toEqual({ text: "macOS signing", open: true });
});

it("extracts a single thread ref and tidies the spacing before the period", () => {
  const p = parseDaySummary("## Overall\n- Good\n## A\n- Fixed the login redirect [T7].\n- Open: ship the fix [T3]")!;
  expect(p.projects[0].done).toEqual([{ text: "Fixed the login redirect.", refs: ["T7"] }]);
  expect(p.projects[0].open).toEqual([{ text: "Ship the fix", refs: ["T3"] }]);
});

it("extracts adjacent and comma-separated refs in order, without duplicates", () => {
  expect(extractRefs("Open: wire push [T3][T12]")).toEqual({ text: "Open: wire push", refs: ["T3", "T12"] });
  expect(extractRefs("Open: wire push [T3, T12].")).toEqual({ text: "Open: wire push.", refs: ["T3", "T12"] });
  expect(extractRefs("Did it [T3] [T3][T4]")).toEqual({ text: "Did it", refs: ["T3", "T4"] });
});

it("leaves bullets without refs untouched and counts are unchanged", () => {
  expect(extractRefs("Plain bullet [not a ref] with `code[1]`")).toEqual({ text: "Plain bullet [not a ref] with `code[1]`", refs: [] });
  const p = parseDaySummary("## Overall\n- Good\n## A\n- Done [T1]\n- Open: later [T2]\n- Open: no ref")!;
  expect([p.doneCount, p.openCount]).toEqual([1, 2]);
});

it("takes a ref from the middle of a sentence and a trailing (T7) form", () => {
  expect(extractRefs("Fixed [T2] the redirect and tests")).toEqual({ text: "Fixed the redirect and tests", refs: ["T2"] });
  expect(extractRefs("Shipped the fix (T7).")).toEqual({ text: "Shipped the fix.", refs: ["T7"] });
  expect(extractRefs("Shipped the fix (T7)")).toEqual({ text: "Shipped the fix", refs: ["T7"] });
  expect(extractRefs("The (T7) release notes were fine")).toEqual({ text: "The (T7) release notes were fine", refs: [] });
});

it("stripThreadRefs removes refs from raw markdown and keeps links", () => {
  expect(stripThreadRefs("- Fixed it [T7].\n  - Also [T3][T12] done [T3, T12]")).toBe("- Fixed it.\n  - Also done");
  expect(stripThreadRefs("See [T7](http://x.y) and [x]")).toBe("See [T7](http://x.y) and [x]");
  expect(stripThreadRefs("plain  text")).toBe("plain  text");
});
