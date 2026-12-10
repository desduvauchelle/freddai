import { cleanup, render } from "@testing-library/react";
import { useRef } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useFlipEnter, type FlipEnterOpts } from "./useFlipEnter";

function Chip(opts: FlipEnterOpts) {
  const ref = useRef<HTMLDivElement>(null);
  useFlipEnter(ref, opts);
  return <div ref={ref} data-testid="chip" />;
}
let animate: ReturnType<typeof vi.fn>;
function setReduced(on: boolean) { vi.stubGlobal("matchMedia", (q: string) => ({ matches: on && q.includes("reduce"), media: q })); }

beforeEach(() => {
  animate = vi.fn(() => ({ finished: Promise.resolve() }));
  (Element.prototype as unknown as { animate: unknown }).animate = animate;
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockReturnValue({ left: 100, top: 200, width: 40, height: 20, right: 140, bottom: 220, x: 100, y: 200, toJSON: () => ({}) });
  setReduced(false);
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); delete (Element.prototype as unknown as { animate?: unknown }).animate; });

describe("useFlipEnter", () => {
  it("flies from the drop point offset (relative to the chip centre), then squashes and calls onArrive", async () => {
    const onArrive = vi.fn();
    render(<Chip from={{ x: 20, y: 50 }} delay={40} onArrive={onArrive} />);
    const [frames, options] = animate.mock.calls[0];
    expect(frames[0].transform).toBe("translate(-100px, -160px) scale(.55)");
    expect(options).toMatchObject({ duration: 380, delay: 40 });
    await Promise.resolve(); await Promise.resolve();
    expect(animate.mock.calls[1][0]).toEqual([{ transform: "scale(1.08, .92)" }, { transform: "none" }]);
    expect(onArrive).toHaveBeenCalledTimes(1);
  });
  it("falls back to rise + fade without a drop point", () => {
    render(<Chip />);
    expect(animate.mock.calls[0][0][0]).toEqual({ transform: "translateY(8px)", opacity: 0 });
  });
  it("only fades for 120ms under reduced motion, no transform", () => {
    setReduced(true);
    render(<Chip from={{ x: 1, y: 2 }} />);
    expect(animate).toHaveBeenCalledTimes(1);
    expect(animate.mock.calls[0][0]).toEqual([{ opacity: 0 }, { opacity: 1 }]);
    expect(animate.mock.calls[0][1]).toMatchObject({ duration: 120 });
  });
  it("does nothing when disabled", () => {
    render(<Chip enabled={false} />);
    expect(animate).not.toHaveBeenCalled();
  });
});
