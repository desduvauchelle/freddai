// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { beforeEach, expect, it } from "vitest";
import { BUBBLE_COLOR_KEY, DEFAULT_BUBBLE_COLOR, bubbleTextColor, normalizeBubbleColor, useBubbleColor } from "./use-bubble-color";

beforeEach(() => localStorage.clear());
const applied = () => document.documentElement.style.getPropertyValue("--user-bubble");

it("applies the default, then a new color at once, and restores it", () => {
  const first = renderHook(useBubbleColor);
  expect(applied()).toBe(DEFAULT_BUBBLE_COLOR);
  act(() => first.result.current.setColor("#8EC6A2"));
  expect(applied()).toBe("#8ec6a2");
  expect(document.documentElement.style.getPropertyValue("--user-bubble-foreground")).toBe("#000000");
  first.unmount();
  expect(renderHook(useBubbleColor).result.current.color).toBe("#8ec6a2");
});
it("follows a change made in another window", () => {
  renderHook(useBubbleColor);
  act(() => { window.dispatchEvent(new StorageEvent("storage", { key: BUBBLE_COLOR_KEY, newValue: "#ef4444", storageArea: localStorage })); });
  expect(applied()).toBe("#ef4444");
});
it("rejects invalid values and picks readable text", () => {
  for (const bad of [null, "", "red", "#fff", "#12345g"]) expect(normalizeBubbleColor(bad)).toBe(DEFAULT_BUBBLE_COLOR);
  expect(bubbleTextColor(DEFAULT_BUBBLE_COLOR)).toBe("#ffffff");
  expect(bubbleTextColor("#fbbf24")).toBe("#000000");
});
