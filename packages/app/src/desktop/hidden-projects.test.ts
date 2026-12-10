import { describe, expect, it } from "vitest";
import { parseShownGroups, showsHiddenIn, toggleShownGroup } from "./hidden-projects";

describe("hidden project preference", () => {
  it("parses defensively", () => {
    expect(parseShownGroups(null)).toEqual([]);
    expect(parseShownGroups("nope")).toEqual([]);
    expect(parseShownGroups('["a",1,"b"]')).toEqual(["a", "b"]);
  });
  it("toggles one workspace without touching others", () => {
    expect(toggleShownGroup(["workspace:a"], "workspace:b")).toEqual(["workspace:a", "workspace:b"]);
    expect(toggleShownGroup(["workspace:a", "workspace:b"], "workspace:a")).toEqual(["workspace:b"]);
  });
  it("shows hidden cards only for toggled groups unless the global toggle is on", () => {
    expect(showsHiddenIn(false, ["workspace:a"], "workspace:a")).toBe(true);
    expect(showsHiddenIn(false, ["workspace:a"], "workspace:b")).toBe(false);
    expect(showsHiddenIn(true, [], "workspace:b")).toBe(true);
  });
});
