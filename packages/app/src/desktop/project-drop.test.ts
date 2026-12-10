import { describe, expect, it } from "vitest";
import { dropPositionScale, projectDropTarget } from "./project-drop";

describe("dropPositionScale", () => {
  it("keeps macOS positions as-is (logical points)", () => {
    expect(dropPositionScale("MacIntel", 2)).toBe(1);
  });
  it("uses devicePixelRatio on Windows and Linux", () => {
    expect(dropPositionScale("Win32", 1.5)).toBe(1.5);
    expect(dropPositionScale("Linux x86_64", 2)).toBe(2);
  });
  it("hits the sidebar at the right point on Retina macOS", () => {
    const bounds = { left: 0, right: 300, top: 0, bottom: 800 };
    expect(projectDropTarget({ x: 500, y: 100 }, bounds, dropPositionScale("MacIntel", 2), false)).toBe(false);
    expect(projectDropTarget({ x: 100, y: 100 }, bounds, dropPositionScale("MacIntel", 2), false)).toBe(true);
  });
});
