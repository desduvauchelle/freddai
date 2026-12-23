import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CallRibbon } from "./CallRibbon";

const gradient = { addColorStop: vi.fn() };
const ctx = new Proxy({} as Record<string, unknown>, {
  get: (t, k: string) => (k in t ? t[k] : k === "createLinearGradient" || k === "createRadialGradient" ? () => gradient : () => {}),
  set: (t, k: string, v) => { t[k] = v; return true; },
});
let ro: (() => void) | null = null;
let frames: FrameRequestCallback[] = [];

beforeEach(() => {
  vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Mozilla/5.0 test-browser");
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(ctx as never);
  vi.spyOn(HTMLCanvasElement.prototype, "clientWidth", "get").mockReturnValue(300);
  vi.spyOn(HTMLCanvasElement.prototype, "clientHeight", "get").mockReturnValue(80);
  vi.stubGlobal("ResizeObserver", class { constructor(cb: () => void) { ro = cb; } observe() {} disconnect() {} });
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => { frames.push(cb); return frames.length; });
  vi.stubGlobal("cancelAnimationFrame", () => {});
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); frames = []; ro = null; });

const runFrames = (n: number, t0 = 0) => { for (let i = 0; i < n; i++) { const f = frames.shift(); act(() => f?.(t0 + (i + 1) * 16)); } };
const rect = (l: number, t: number, w: number, h: number) => ({ left: l, top: t, right: l + w, bottom: t + h, width: w, height: h, x: l, y: t, toJSON() {} }) as DOMRect;

it("scrim label layout is measured once, not per frame, and a resize re-measures exactly once", () => {
  const spy = vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(() => rect(10, 10, 100, 20));
  const { container } = render(<div><div className="call-stage-phase"><span>Listening</span></div><CallRibbon levels={[0.2]} phase="listening" scrim /></div>);
  expect(container.querySelector("canvas")).toBeTruthy();
  runFrames(1);
  const first = spy.mock.calls.length;
  expect(first).toBeGreaterThan(0);
  runFrames(29);
  expect(spy.mock.calls.length).toBe(first); // 30 frames, zero extra layout reads
  act(() => ro?.());
  runFrames(5, 1000);
  const perMeasure = first;
  expect(spy.mock.calls.length).toBe(first + perMeasure); // one re-measure
});

it("reduced motion still draws its static frame with the scrim", () => {
  vi.stubGlobal("matchMedia", () => ({ matches: true }));
  const spy = vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(() => rect(10, 10, 100, 20));
  render(<div><div className="call-stage-phase"><span>Listening</span></div><CallRibbon levels={[0.2]} phase="listening" scrim /></div>);
  expect(spy).toHaveBeenCalled();
  expect(frames.length).toBe(0);
});
