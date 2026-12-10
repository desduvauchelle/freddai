import { act, renderHook } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { useTheme } from "./use-theme";

it.each(["porcelain", "parchment"] as const)("retains %s across reloads and resumes dark mode after switching back", (theme) => {
  vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
  const first = renderHook(useTheme);
  act(() => first.result.current.setTheme(theme));
  expect(document.documentElement.dataset.freddaiAppearance).toBe("light");
  first.unmount();
  const restored = renderHook(useTheme);
  expect(restored.result.current.theme).toBe(theme);
  expect(restored.result.current.systemAppearance).toBe("dark");
  act(() => window.dispatchEvent(new Event("pageshow")));
  expect(document.documentElement.classList.contains("dark")).toBe(false);
  act(() => restored.result.current.setTheme("freddai"));
  expect(document.documentElement.dataset.freddaiAppearance).toBe("dark");
  restored.unmount();
  localStorage.clear();
  vi.unstubAllGlobals();
});
