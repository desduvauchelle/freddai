import { afterEach, describe, expect, it } from "vitest";
import { renderHook, act } from "@testing-library/react";
import { clampColumns, columnsTemplate, HOME_COLUMNS_KEY, readColumns, useHomeColumns } from "./home-columns";

afterEach(() => localStorage.removeItem(HOME_COLUMNS_KEY));

describe("home columns preference", () => {
  it("defaults to auto when nothing is stored", () => expect(readColumns()).toBe("auto"));
  it("reads a stored valid value", () => { localStorage.setItem(HOME_COLUMNS_KEY, "4"); expect(readColumns()).toBe(4); });
  it.each(["7", "1", "2.5", "\"3\"", "null", "{bad", "\"auto\""])("falls back to auto for invalid stored %s", raw => { localStorage.setItem(HOME_COLUMNS_KEY, raw); expect(readColumns()).toBe("auto"); });
  it("clampColumns accepts only 2..6", () => { expect([1, 2, 6, 7, NaN, "3", undefined].map(clampColumns)).toEqual(["auto", 2, 6, "auto", "auto", "auto", "auto"]); });
  it("persists changes", () => {
    const { result } = renderHook(() => useHomeColumns());
    act(() => result.current[1](3));
    expect(localStorage.getItem(HOME_COLUMNS_KEY)).toBe("3");
    act(() => result.current[1]("auto"));
    expect(readColumns()).toBe("auto");
  });
  it("auto leaves the CSS grid alone; a number gives N equal columns with a min width", () => {
    expect(columnsTemplate("auto")).toBeUndefined();
    expect(columnsTemplate(3)).toContain("calc((100% - 16px) / 3");
    expect(columnsTemplate(3)).toContain("max(180px");
  });
});
