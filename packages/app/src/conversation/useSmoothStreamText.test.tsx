// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, renderHook } from "@testing-library/react";
import { nextRevealLength, useSmoothStreamText } from "./useSmoothStreamText";

let now = 0;
beforeEach(() => {
  now = 0;
  vi.useFakeTimers();
  vi.spyOn(performance, "now").mockImplementation(() => now);
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => setTimeout(() => { now += 16; cb(now); }, 16) as unknown as number);
  vi.stubGlobal("cancelAnimationFrame", (id: number) => clearTimeout(id));
  vi.stubGlobal("matchMedia", () => ({ matches: false }));
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });
const frames = (n: number) => act(() => { vi.advanceTimersByTime(16 * n); });

describe("useSmoothStreamText", () => {
  it("returns history text immediately, with no animation", () => {
    const { result } = renderHook(() => useSmoothStreamText("Hello there, old friend.", false));
    expect(result.current).toBe("Hello there, old friend.");
  });
  it("reveals a growing prefix gradually and ends on the exact target", () => {
    const { result, rerender } = renderHook(({ t, s }) => useSmoothStreamText(t, s), { initialProps: { t: "", s: true } });
    const full = "The quick brown fox jumps over the lazy dog and keeps running far away.";
    rerender({ t: full, s: true });
    frames(2);
    expect(result.current.length).toBeGreaterThan(0);
    expect(result.current.length).toBeLessThan(full.length);
    expect(full.startsWith(result.current)).toBe(true);
    rerender({ t: full, s: false });
    frames(200);
    expect(result.current).toBe(full);
  });
  it("snaps when the new text is not an extension of the old", () => {
    const { result, rerender } = renderHook(({ t, s }) => useSmoothStreamText(t, s), { initialProps: { t: "alpha beta gamma", s: true } });
    frames(100);
    rerender({ t: "completely different text", s: true });
    expect(result.current).toBe("completely different text");
  });
  it("catches up faster on a big backlog than on a small one", () => {
    const big = "x ".repeat(500);
    const small = nextRevealLength(0, "word ".repeat(2), 16, true);
    const large = nextRevealLength(0, big, 16, true);
    expect(large).toBeGreaterThan(small * 5);
  });
  it("never cuts a word in half when the word is complete", () => {
    expect(nextRevealLength(0, "hello world again", 16, true)).toBe(5);
  });
});
