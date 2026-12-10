import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const ctx2d = new Proxy({}, { get: () => () => undefined, set: () => true });

function setReduced(on: boolean): void {
  vi.stubGlobal("matchMedia", (q: string) => ({ matches: on && q.includes("reduce"), media: q }));
}

async function load() {
  vi.resetModules();
  return import("./particles");
}

describe("particles", () => {
  let now = 0;
  beforeEach(() => {
    document.body.innerHTML = "";
    now = 0;
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(ctx2d as unknown as CanvasRenderingContext2D);
    vi.stubGlobal("performance", { now: () => now });
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => setTimeout(() => { now += 16; cb(now); }, 16));
    vi.useFakeTimers();
    setReduced(false);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("is a no-op under reduced motion", async () => {
    setReduced(true);
    const m = await load();
    m.burstSparkles(10, 10);
    m.burstConfetti(10, 10);
    expect(document.querySelectorAll("canvas").length).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("creates the canvas once and reuses it", async () => {
    const m = await load();
    m.burstSparkles(10, 10);
    m.burstConfetti(20, 20);
    m.burstSparklesAt(document.body);
    expect(document.querySelectorAll("canvas").length).toBe(1);
    expect(document.querySelector("canvas")?.style.zIndex).toBe("9999");
  });

  it("drains particles and stops the rAF loop", async () => {
    const m = await load();
    m.burstConfetti(100, 100);
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(3000);
    expect(vi.getTimerCount()).toBe(0);
  });
});
