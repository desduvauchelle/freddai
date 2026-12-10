import { expect, it } from "vitest";
import { parseDaySummary } from "./day-summary-parse";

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
  expect(p.overallOpen).toEqual(["Several iOS builds are installed but unverified; the Scheduled-tasks screen fix still needs an iOS rebuild."]);
  expect(p.projects.map(x => x.name)).toEqual(["freddai", "livecaseplus-server"]);
  expect(p.projects[0].done).toHaveLength(2);
  expect(p.projects[0].open[0]).toBe("The Scheduled tasks fix is not on devices until an iOS rebuild and install.");
  expect(p.doneCount).toBe(3);
  expect(p.openCount).toBe(2);
});

it("accepts bold-only headings and strips colons", () => {
  const p = parseDaySummary("**Overall**\n- Did a thing\n\n**Project X:**\n- Built it\n* Open - ship it")!;
  expect(p.highlights).toEqual(["Did a thing"]);
  expect(p.projects).toEqual([{ name: "Project X", done: ["Built it"], open: ["Ship it"] }]);
});

it("joins continuation lines and nested sub-bullets onto the parent bullet", () => {
  const p = parseDaySummary("## Overall\n- First line\n  continues here\n  - nested detail\n- Second\n\n## A\n- One\n  more")!;
  expect(p.highlights).toEqual(["First line continues here nested detail", "Second"]);
  expect(p.projects[0].done).toEqual(["One more"]);
});

it("handles summaries with no open items", () => {
  const p = parseDaySummary("## Overall\n- Good day\n## A\n- Done 1\n- Done 2")!;
  expect(p.openCount).toBe(0);
  expect(p.doneCount).toBe(2);
});

it("counts overall-only open items when projects have none", () => {
  const p = parseDaySummary("## Overall\n- Good\n- Open: needs review\n## A\n- Done")!;
  expect(p.openCount).toBe(1);
  expect(p.overallOpen).toEqual(["Needs review"]);
});

it("prefers project open count over overall open", () => {
  const p = parseDaySummary("## Overall\n- Open: x\n## A\n- Open: a\n- Open: b")!;
  expect(p.openCount).toBe(2);
});

it("puts bullets before any heading in highlights", () => {
  const p = parseDaySummary("- Early bullet\n## A\n- Done")!;
  expect(p.highlights).toEqual(["Early bullet"]);
});

it("returns null for unparseable or empty text", () => {
  expect(parseDaySummary("Just a paragraph of prose.")).toBeNull();
  expect(parseDaySummary("- bullets but no heading")).toBeNull();
  expect(parseDaySummary("## Heading only")).toBeNull();
  expect(parseDaySummary("")).toBeNull();
});
