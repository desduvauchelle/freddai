import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const burstConfetti = vi.fn(), burstConfettiAt = vi.fn();
vi.mock("./particles", () => ({ burstConfetti, burstConfettiAt }));

async function load() { vi.resetModules(); return import("./sendFlight"); }
const reduced = (on: boolean) => vi.stubGlobal("matchMedia", (q: string) => ({ matches: on && q.includes("reduce"), media: q }));

describe("sendFlight without a DOM composer (native shell)", () => {
  beforeEach(() => {
    document.body.innerHTML = ""; burstConfetti.mockClear(); burstConfettiAt.mockClear(); reduced(false);
    vi.stubGlobal("innerWidth", 400); vi.stubGlobal("innerHeight", 800);
  });
  afterEach(() => vi.unstubAllGlobals());

  it("builds a bottom-centre rect, 70% wide and 44px tall, above the bottom edge", async () => {
    const { syntheticComposerRect } = await load();
    const r = syntheticComposerRect();
    expect(r.width).toBe(280); expect(r.height).toBe(44); expect(r.left).toBe(60); expect(r.top).toBe(800 - 12 - 44);
  });

  it("flies the next user row from the synthetic rect and does not confetti for typed sends", async () => {
    const { noteSend, flyInFromSend } = await load();
    noteSend(null, { voice: false });
    const el = document.createElement("div"); const animate = vi.fn(); el.animate = animate as never;
    el.getBoundingClientRect = () => ({ left: 0, top: 100, width: 100, height: 40 }) as DOMRect;
    flyInFromSend(el);
    expect(animate).toHaveBeenCalledTimes(1);
    const frames = animate.mock.calls[0][0] as Keyframe[];
    expect(String(frames[0].transform)).toContain("translate(");
    expect(burstConfetti).not.toHaveBeenCalled();
  });

  it("fires confetti from the bottom-right corner for voice sends", async () => {
    const { noteSend } = await load();
    noteSend(null, { voice: true });
    expect(burstConfetti).toHaveBeenCalledTimes(1);
    const [x, y] = burstConfetti.mock.calls[0];
    expect(x).toBeGreaterThan(300); expect(y).toBeGreaterThan(700);
  });

  it("stays silent under reduced motion but still fades the row", async () => {
    reduced(true);
    const { noteSend, flyInFromSend } = await load();
    noteSend(null, { voice: true });
    expect(burstConfetti).not.toHaveBeenCalled();
    const el = document.createElement("div"); const animate = vi.fn(); el.animate = animate as never;
    flyInFromSend(el);
    expect(animate.mock.calls[0][1]).toEqual({ duration: 120 });
  });
});
