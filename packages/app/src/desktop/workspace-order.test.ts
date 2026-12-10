import { describe, expect, it } from "vitest";
import { vi } from "vitest";
import { dropOutcome, moveProjectToWorkspace, pinnedDropPlan, runPinnedDrop, withEmptyGroups } from "./workspace-order";

const ws = (id: string, projects: string[]) => ({ id, name: id, color: "#000", projects });
const base = [ws("a", ["x", "y"]), ws("b", ["z", "w"])];

it("moves a project out of its source and next to the target project", () => {
  expect(moveProjectToWorkspace(base, "x", "b", { targetProjectId: "z", after: true }).map(w => w.projects)).toEqual([["y"], ["z", "x", "w"]]);
  expect(moveProjectToWorkspace(base, "x", "b", { targetProjectId: "z", after: false }).map(w => w.projects)).toEqual([["y"], ["x", "z", "w"]]);
});
it("appends without a position, reorders inside one workspace, and removes everywhere for null", () => {
  expect(moveProjectToWorkspace(base, "x", "b").map(w => w.projects)).toEqual([["y"], ["z", "w", "x"]]);
  expect(moveProjectToWorkspace(base, "x", "a", { targetProjectId: "y", after: true })[0].projects).toEqual(["y", "x"]);
  expect(moveProjectToWorkspace(base, "x", null).map(w => w.projects)).toEqual([["y"], ["z", "w"]]);
});
it("derives the drop neighbour and whether the container changed", () => {
  expect(dropOutcome({ id: "x", from: "a", to: "b", list: ["z", "x", "w"] })).toEqual({ crossed: true, position: { targetProjectId: "z", after: true } });
  expect(dropOutcome({ id: "x", from: "a", to: "a", list: ["x", "y"] })).toEqual({ crossed: false, position: { targetProjectId: "y", after: false } });
  expect(dropOutcome({ id: "x", from: "a", to: "b", list: ["x"] }).position).toBeUndefined();
});

describe("withEmptyGroups", () => {
  it("adds empty workspaces and other without touching existing lists", () => {
    const base = { "workspace:a": ["p1"] };
    expect(withEmptyGroups(base, ["workspace:a", "workspace:b"], true)).toEqual({ "workspace:a": ["p1"], "workspace:b": [], other: [] });
    expect(base).toEqual({ "workspace:a": ["p1"] });
    expect(withEmptyGroups({}, [], false)).toEqual({});
  });
});

it("moves only the dragged membership and merges an existing destination without reordering it", () => {
  const shared = [ws("a", ["x", "y"]), ws("b", ["z", "x", "w", "x"]), ws("c", ["x"])];
  expect(moveProjectToWorkspace(shared, "x", "b", { targetProjectId: "w", after: true }, "a").map(w => w.projects))
    .toEqual([["y"], ["z", "x", "w"], ["x"]]);
  expect(shared[0].projects).toEqual(["x", "y"]);
});
it("removes only the selected workspace membership and ignores stale destinations", () => {
  const shared = [ws("a", ["x"]), ws("b", ["x"])];
  expect(moveProjectToWorkspace(shared, "x", null, undefined, "a").map(w => w.projects)).toEqual([[], ["x"]]);
  expect(moveProjectToWorkspace(shared, "x", "missing", undefined, "a")).toEqual(shared);
  expect(moveProjectToWorkspace(base, "x", "b", undefined, "a").map(w => w.projects)).toEqual([["y"], ["z", "w", "x"]]);
});

describe("pinnedDropPlan", () => {
  const position = { targetProjectId: "x", after: true };
  it("pins without touching membership when dropped into Pinned", () => {
    expect(pinnedDropPlan({ toPinned: true, target: null, memberships: ["w1"], position })).toEqual({ pin: true, reorder: position });
  });
  it("unpins into a workspace: moves from its only workspace, adds when in several, reorders when already a member", () => {
    expect(pinnedDropPlan({ toPinned: false, target: "w2", memberships: ["w1"], position })).toEqual({ pin: false, move: { target: "w2", position, source: "w1" } });
    expect(pinnedDropPlan({ toPinned: false, target: "w3", memberships: ["w1", "w2"], position })).toEqual({ pin: false, move: { target: "w3", position, source: null } });
    expect(pinnedDropPlan({ toPinned: false, target: "w3", memberships: [], position })).toEqual({ pin: false, move: { target: "w3", position, source: null } });
    expect(pinnedDropPlan({ toPinned: false, target: "w1", memberships: ["w1"], position })).toEqual({ pin: false, reorder: position });
  });
  it("unpins into Other: removes from its single workspace, otherwise only reorders", () => {
    expect(pinnedDropPlan({ toPinned: false, target: null, memberships: ["w1"], position })).toEqual({ pin: false, move: { target: null, position, source: "w1" } });
    expect(pinnedDropPlan({ toPinned: false, target: null, memberships: ["w1", "w2"], position })).toEqual({ pin: false, reorder: position });
    expect(pinnedDropPlan({ toPinned: false, target: null, memberships: [], position })).toEqual({ pin: false, reorder: position });
  });
});

describe("runPinnedDrop", () => {
  const position = { targetProjectId: "x", after: false };
  const io = (result: boolean | void) => ({ setPinned: vi.fn(async () => result), moveToWorkspace: vi.fn(), reorder: vi.fn() });
  it("does not move or reorder when the unpin fails (resolves false)", async () => {
    const out = io(false);
    await runPinnedDrop(pinnedDropPlan({ toPinned: false, target: "w2", memberships: ["w1"], position }), "p", out);
    expect(out.setPinned).toHaveBeenCalledWith("p", false);
    expect(out.moveToWorkspace).not.toHaveBeenCalled(); expect(out.reorder).not.toHaveBeenCalled();
    const other = io(false);
    await runPinnedDrop(pinnedDropPlan({ toPinned: false, target: "w1", memberships: ["w1"], position }), "p", other);
    expect(other.reorder).not.toHaveBeenCalled();
  });
  it("moves after a successful unpin and reorders after a successful pin", async () => {
    const out = io(true);
    await runPinnedDrop(pinnedDropPlan({ toPinned: false, target: "w2", memberships: ["w1"], position }), "p", out);
    expect(out.moveToWorkspace).toHaveBeenCalledWith("p", "w2", position, "w1");
    const pin = io(undefined);
    await runPinnedDrop(pinnedDropPlan({ toPinned: true, target: null, memberships: [], position }), "p", pin);
    expect(pin.reorder).toHaveBeenCalledWith("p", "x", false);
  });
});
