import { act, cleanup, render, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { capDpr, MIN_FRAME_MS, shouldDraw, useCampus } from "./useCampus";

describe("useCampus frame gate", () => {
  it("skips a draw within 33 ms of the last one and allows it after", () => {
    expect(shouldDraw(1016, 1000)).toBe(false);
    expect(shouldDraw(1000 + MIN_FRAME_MS - 1, 1000)).toBe(false);
    expect(shouldDraw(1000 + MIN_FRAME_MS, 1000)).toBe(true);
    expect(shouldDraw(5, -Infinity)).toBe(true);
  });
  it("caps DPR at 2 (full) and 1.5 (mini)", () => {
    expect(capDpr(true, 3)).toBe(2);
    expect(capDpr(false, 3)).toBe(1.5);
    expect(capDpr(false, 1)).toBe(1);
    expect(capDpr(true, 0)).toBe(1);
  });
});

describe("useCampus paused", () => {
  const raf = vi.fn(() => 1), caf = vi.fn();
  beforeEach(() => { raf.mockClear(); caf.mockClear(); vi.stubGlobal("requestAnimationFrame", raf); vi.stubGlobal("cancelAnimationFrame", caf); });
  afterEach(() => { cleanup(); vi.unstubAllGlobals(); });
  const opts = (paused: boolean) => ({ mode: "mini" as const, projects: [], reduced: false, paused, selected: null, onAgent: () => {}, onBuilding: () => {} });

  it("fits a dashboard canvas to the measured stage even when only its height changes", () => {
    let resize!: ResizeObserverCallback;
    vi.stubGlobal("ResizeObserver", class {
      constructor(fn: ResizeObserverCallback) { resize = fn; }
      observe() {}
      disconnect() {}
    });
    function Stage() {
      const { stageRef, size } = useCampus({ ...opts(true), fitStage: true });
      return <div ref={stageRef}>{size.w}x{size.h}</div>;
    }
    const { container } = render(<Stage />);
    Object.defineProperty(container.firstChild!, "clientWidth", { value: 1480 });
    const measure = (height: number) => act(() => resize(
      [{ contentRect: { width: 736, height } } as ResizeObserverEntry], {} as ResizeObserver,
    ));
    measure(500);
    expect(container.textContent).toBe("1480x500");
    measure(280);
    expect(container.textContent).toBe("1480x280");
  });

  it("does not schedule frames while paused, and starts/stops with the flag", () => {
    const { rerender } = renderHook(({ paused }) => useCampus(opts(paused)), { initialProps: { paused: true } });
    expect(raf).not.toHaveBeenCalled();
    rerender({ paused: false });
    expect(raf).toHaveBeenCalledTimes(1);
    rerender({ paused: true });
    expect(caf).toHaveBeenCalled();
  });
});
