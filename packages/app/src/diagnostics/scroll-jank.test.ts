// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { installScrollJankRecorder, type JankClock } from "./scroll-jank";

/** Manual clock: raf callbacks and timeouts only run when the test advances time. */
function fakeClock() {
  let t = 1000, id = 0;
  const rafs = new Map<number, () => void>();
  const timers = new Map<number, { at: number; cb: () => void }>();
  const clock: JankClock = {
    now: () => t,
    raf: cb => { rafs.set(++id, cb); return id; },
    caf: i => { rafs.delete(i); },
    setTimeout: (cb, ms) => { timers.set(++id, { at: t + ms, cb }); return id; },
    clearTimeout: i => { timers.delete(i as number); },
  };
  const frame = (gap: number) => { t += gap; const cbs = [...rafs.values()]; rafs.clear(); cbs.forEach(cb => cb()); };
  const advance = (ms: number) => { t += ms; for (const [k, v] of [...timers]) if (v.at <= t) { timers.delete(k); v.cb(); } };
  return { clock, frame, advance, rafPending: () => rafs.size, set: (v: number) => { t = v; } };
}

let cleanup: (() => void) | undefined;
afterEach(() => { cleanup?.(); cleanup = undefined; document.body.innerHTML = ""; });

function setup() {
  document.body.innerHTML = `<div class="chat-transcript" id="sc"></div>`;
  const sc = document.getElementById("sc") as HTMLElement;
  Object.defineProperty(sc, "scrollHeight", { value: 5000 });
  Object.defineProperty(sc, "clientHeight", { value: 600 });
  const f = fakeClock();
  const lines: any[] = [];
  cleanup = installScrollJankRecorder({ clock: f.clock, log: l => lines.push(JSON.parse(l)), context: () => ({ route: "main", selectedThread: "t1" }) });
  const scroll = (top: number) => { sc.scrollTop = top; sc.dispatchEvent(new Event("scroll")); };
  return { f, lines, scroll };
}

/** A session of 60 ms frames with the given extra gaps (ms) inserted. */
function session(h: ReturnType<typeof setup>, gaps: number[]) {
  h.scroll(0);
  h.f.frame(16);
  gaps.forEach((g, i) => { h.scroll(100 * (i + 1)); h.f.frame(g); });
  h.f.advance(300);
}

describe("scroll jank recorder", () => {
  it("emits exactly one scroll_jank report for a session with a 150 ms gap", () => {
    const h = setup();
    h.scroll(0);
    h.f.frame(16); h.scroll(200); h.f.frame(16); h.scroll(900); h.f.frame(150); h.scroll(400); h.f.frame(16);
    h.f.advance(300);
    expect(h.lines).toHaveLength(1);
    const r = h.lines[0];
    expect(r).toMatchObject({ kind: "scroll_jank", scroller: "div#sc.chat-transcript", frames: 4, maxGap: 150, scrollHeight: 5000, clientHeight: 600, route: "main", selectedThread: "t1", callRibbonPresent: false });
    expect(r.gaps).toEqual([[32, 150]]);
    expect(r.scrollTop).toEqual({ start: 0, end: 400, min: 0, max: 900 });
    expect(r.dom.elements).toBeGreaterThan(0);
    expect(typeof r.animations).toBe("number");
  });
  it("emits nothing for a smooth session and stops the rAF loop afterwards", () => {
    const h = setup();
    session(h, [16, 17, 16, 40]);
    expect(h.lines).toHaveLength(0);
    expect(h.f.rafPending()).toBe(0);
  });
  it("reports 3 gaps of >= 50 ms even when none reaches 100 ms", () => {
    const h = setup();
    session(h, [60, 55, 70]);
    expect(h.lines).toHaveLength(1);
    expect(h.lines[0].slowGapCount).toBe(3);
  });
  it("rate-limits to one report per 10 s and 30 per hour", () => {
    const h = setup();
    session(h, [150]);
    session(h, [150]);
    expect(h.lines).toHaveLength(1);
    for (let i = 0; i < 40; i++) { h.f.advance(10_500); session(h, [150]); }
    expect(h.lines).toHaveLength(30);
  });
  it("installs one capture-phase passive listener and removes it on cleanup", () => {
    const orig = document.addEventListener.bind(document);
    const calls: any[] = [];
    document.addEventListener = ((...a: any[]) => { calls.push(a); return (orig as any)(...a); }) as any;
    try {
      const stop = installScrollJankRecorder({ log: () => {} });
      expect(calls).toHaveLength(1);
      expect(calls[0][0]).toBe("scroll");
      expect(calls[0][2]).toMatchObject({ capture: true, passive: true });
      stop();
    } finally { document.addEventListener = orig as any; }
  });
});
