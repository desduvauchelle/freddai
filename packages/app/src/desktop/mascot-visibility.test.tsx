// @vitest-environment jsdom
import { act, cleanup, render } from "@testing-library/react";
import { useRef } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { applyRendering, MascotCoverContext, shouldRender, useMascotActive } from "./mascot-visibility";

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe("mascot render loop", () => {
  it("runs only when on screen and the document is visible", () => {
    expect(shouldRender(true, false)).toBe(true);
    expect(shouldRender(false, false)).toBe(false);
    expect(shouldRender(true, true)).toBe(false);
    expect(shouldRender(true, false, true)).toBe(false);
  });

  it("pauses inside a covered subtree and resumes when the cover clears", () => {
    let state = true;
    function Probe() { const ref = useRef<HTMLDivElement>(null); state = useMascotActive(ref); return <div ref={ref} />; }
    const view = (covered: boolean) => <MascotCoverContext.Provider value={covered}><Probe /></MascotCoverContext.Provider>;
    const { rerender } = render(view(false));
    expect(state).toBe(true);
    rerender(view(true)); expect(state).toBe(false);
    rerender(view(false)); expect(state).toBe(true);
  });

  it("starts or stops the Rive loop", () => {
    const rive = { startRendering: vi.fn(), stopRendering: vi.fn() };
    applyRendering(rive, false); expect(rive.stopRendering).toHaveBeenCalledOnce();
    applyRendering(rive, true); expect(rive.startRendering).toHaveBeenCalledOnce();
    expect(() => applyRendering(null, true)).not.toThrow();
  });

  it("goes inactive when offscreen or covered, and when the tab is hidden", () => {
    let fire: (entry: Partial<IntersectionObserverEntry>) => void = () => {};
    vi.stubGlobal("IntersectionObserver", class { constructor(cb: (e: IntersectionObserverEntry[]) => void) { fire = e => cb([e as IntersectionObserverEntry]); } observe() {} disconnect() {} });
    let state = true;
    function Probe() { const ref = useRef<HTMLDivElement>(null); state = useMascotActive(ref); return <div ref={ref} />; }
    render(<Probe />);
    expect(state).toBe(true);
    act(() => fire({ isIntersecting: false })); expect(state).toBe(false);
    act(() => fire({ isIntersecting: true })); expect(state).toBe(true);
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "hidden" });
    act(() => { document.dispatchEvent(new Event("visibilitychange")); }); expect(state).toBe(false);
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "visible" });
    act(() => { document.dispatchEvent(new Event("visibilitychange")); }); expect(state).toBe(true);
  });
});
