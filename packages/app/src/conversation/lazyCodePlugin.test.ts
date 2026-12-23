import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CodeHighlighterPlugin, HighlightResult } from "@streamdown/code";
import { __testing, createLazyCodePlugin } from "./lazyCodePlugin";

const result = (tag: string) => ({ tokens: [[{ content: tag }]] }) as unknown as HighlightResult;
const opts = (code: string, isIncomplete = false) => ({ code, language: "ts" as never, themes: ["github-light", "github-dark"] as never, isIncomplete });

function realPlugin() {
  const highlight = vi.fn((o: { code: string }, cb?: (r: HighlightResult) => void) => { queueMicrotask(() => cb?.(result(o.code))); return null; });
  const load = vi.fn(async () => ({ highlight } as unknown as CodeHighlighterPlugin));
  return { highlight, load };
}
const flush = async () => { await vi.advanceTimersByTimeAsync(100); };

beforeEach(() => { vi.useFakeTimers(); vi.stubGlobal("requestIdleCallback", undefined); __testing.reset(); });
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

describe("lazy code plugin", () => {
  it("returns null first (plain block), highlights later, then serves a cache hit synchronously", async () => {
    const real = realPlugin(); __testing.setLoader(real.load);
    const plugin = createLazyCodePlugin(true);
    const cb = vi.fn();
    expect(plugin.highlight(opts("a"), cb)).toBeNull();
    expect(real.load).not.toHaveBeenCalled(); // shiki is not even imported until the idle slot
    await flush();
    expect(cb).toHaveBeenCalledWith(result("a"));
    const again = plugin.highlight(opts("a"), vi.fn());
    expect(again).toEqual(result("a"));
    expect(real.highlight).toHaveBeenCalledTimes(1);
    // A different plugin instance (remount) shares the cache.
    expect(createLazyCodePlugin(true).highlight(opts("a"))).toEqual(result("a"));
  });

  it("does not load or highlight until the message is near the viewport", async () => {
    const real = realPlugin(); __testing.setLoader(real.load);
    const plugin = createLazyCodePlugin(false);
    const cb = vi.fn();
    plugin.highlight(opts("far"), cb);
    await flush();
    expect(real.load).not.toHaveBeenCalled();
    plugin.setNear(true);
    await flush();
    expect(real.load).toHaveBeenCalledTimes(1);
    expect(cb).toHaveBeenCalledOnce();
  });

  it("leaves a streaming (unclosed) block plain and does not queue it", async () => {
    const real = realPlugin(); __testing.setLoader(real.load);
    const plugin = createLazyCodePlugin(true);
    expect(plugin.highlight(opts("x", true), vi.fn())).toBeNull();
    await flush();
    expect(real.load).not.toHaveBeenCalled();
    expect(__testing.cacheSize()).toBe(0);
  });

  it("highlights one block per idle slot, not all in one task", async () => {
    const real = realPlugin(); __testing.setLoader(real.load);
    const plugin = createLazyCodePlugin(true);
    plugin.highlight(opts("1")); plugin.highlight(opts("2")); plugin.highlight(opts("3"));
    await vi.advanceTimersByTimeAsync(33);
    expect(real.highlight).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(33);
    expect(real.highlight).toHaveBeenCalledTimes(2);
    await flush(); await flush();
    expect(real.highlight).toHaveBeenCalledTimes(3);
  });
});
