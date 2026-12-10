// @vitest-environment jsdom
import { act, cleanup, render, renderHook } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Overview } from "./Overview";
import { makeTestState, TEST_NOW } from "./test-state";
import { readColumnsPreference, SCOUT_OVERVIEW_COLUMNS_KEY, useOverviewColumns, writeColumnsPreference } from "./columnsPreference";

beforeEach(() => localStorage.clear());
afterEach(cleanup);
const setup = () => render(<Overview state={makeTestState()} now={TEST_NOW} onOpenItem={vi.fn()} onOpenInflow={vi.fn()} onSeeWrapUp={vi.fn()} />);
const grids = () => Array.from(document.querySelectorAll<HTMLElement>(".sov-grid"));

describe("Overview column count", () => {
  it("is Auto by default: no variable on any grid and no on-page control", () => {
    setup();
    expect(grids().length).toBeGreaterThan(0);
    for (const g of grids()) { expect(g.style.getPropertyValue("--sov-cols")).toBe(""); expect(g.hasAttribute("data-cols")).toBe(false); }
    expect(document.querySelector("[data-testid='columns-control']")).toBeNull();
  });

  it("choosing N through the shared hook sets --sov-cols on every grid and persists it", () => {
    setup();
    const { result } = renderHook(() => useOverviewColumns());
    act(() => result.current[1](3));
    expect(grids().length).toBeGreaterThan(1); // at least two workspace sections
    for (const g of grids()) expect(g.style.getPropertyValue("--sov-cols")).toBe("3");
    expect(localStorage.getItem(SCOUT_OVERVIEW_COLUMNS_KEY)).toBe("3");
    act(() => result.current[1]("auto"));
    for (const g of grids()) expect(g.style.getPropertyValue("--sov-cols")).toBe("");
    expect(localStorage.getItem(SCOUT_OVERVIEW_COLUMNS_KEY)).toBe("auto");
  });

  it("restores the stored choice on load", () => {
    localStorage.setItem(SCOUT_OVERVIEW_COLUMNS_KEY, "5");
    setup();
    for (const g of grids()) expect(g.style.getPropertyValue("--sov-cols")).toBe("5");
  });

  it.each(["7", "1", "0", "abc", "", "3.5", "03", "-2"])("invalid stored value %j falls back to Auto", raw => {
    localStorage.setItem(SCOUT_OVERVIEW_COLUMNS_KEY, raw);
    setup();
    for (const g of grids()) expect(g.style.getPropertyValue("--sov-cols")).toBe("");
  });

  it("helpers default to Auto and survive broken storage", () => {
    expect(readColumnsPreference({ getItem: () => null })).toBe("auto");
    expect(readColumnsPreference({ getItem: () => { throw new Error("denied"); } })).toBe("auto");
    expect(() => writeColumnsPreference({ setItem: () => { throw new Error("denied"); } }, 4)).not.toThrow();
  });

  it("the stylesheet caps at N columns but never squeezes cards under 180px", () => {
    const css = readFileSync(resolve(__dirname, "overview.css"), "utf8");
    expect(css).toMatch(/\.sov-grid\[data-cols\][^}]*max\(180px, calc\(\(100% - \(var\(--sov-cols\) - 1\) \* var\(--sov-gap\)\) \/ var\(--sov-cols\)/);
    expect(css).toMatch(/\.sov-grid \{ --sov-gap: 8px;[^}]*gap: var\(--sov-gap\)/);
    expect(css).toMatch(/\.sov-grid \{[^}]*minmax\(320px, 1fr\)/); // Auto: roomy cards
    expect(css).toMatch(/\.sov-grid \{[^}]*align-items: stretch/); // equal heights
  });
});
