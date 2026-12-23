// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { MAP_CAP, bump, callerOf, delayBucket, domCensus, groupAnimations, runPerfProbe, shortSelector, startPerfProbeSchedule, topN } from "./perf-probe";

describe("shortSelector", () => {
  it("uses tag, id, first 3 classes and the closest classed ancestor", () => {
    document.body.innerHTML = `<div class="shell"><section><span id="x" class="a b c d">t</span></section></div>`;
    expect(shortSelector(document.getElementById("x"))).toBe("span#x.a.b.c < div.shell");
  });
  it("prefers data-testid on ancestors", () => {
    document.body.innerHTML = `<div data-testid="pane"><p>t</p></div>`;
    expect(shortSelector(document.querySelector("p"))).toBe("p < div[data-testid=pane]");
  });
});

describe("counters", () => {
  it("caps distinct keys into (other) and sorts top-N", () => {
    const m = new Map<string, number>();
    for (let i = 0; i < MAP_CAP + 50; i++) bump(m, `k${i}`);
    bump(m, "k0", 5);
    expect(m.size).toBe(MAP_CAP + 1);
    expect(m.get("(other)")).toBe(50);
    expect(topN(m, 2)).toEqual([{ key: "(other)", count: 50 }, { key: "k0", count: 6 }]);
    expect(topN(m, 3)).toHaveLength(3);
  });
  it("buckets delays", () => {
    expect([0, 10, 50, 500, 5000, 99999].map(delayBucket)).toEqual(["0", "<=16ms", "<=100ms", "<=1s", "<=10s", ">10s"]);
  });
});

describe("groupAnimations", () => {
  it("groups identical entries and caps", () => {
    const e = { type: "CSSAnimation", name: "spin", iterations: "Infinity", playState: "running", target: "div.a" };
    const g = groupAnimations([e, e, { ...e, name: "pulse" }]);
    expect(g[0]).toMatchObject({ name: "spin", count: 2 });
    expect(g).toHaveLength(2);
    expect(groupAnimations(Array.from({ length: 10 }, (_, i) => ({ ...e, name: `n${i}` })), 3)).toHaveLength(3);
  });
});

describe("callerOf", () => {
  it("skips probe + native frames and trims urls", () => {
    const stack = "caller@http://x/perf-probe.ts:1:1\nrequestAnimationFrame@[native code]\ntick@http://localhost/assets/app.js?v=1:10:5\nrun@http://localhost/assets/b.js:3:1\nextra@http://localhost/c.js:1:1";
    expect(callerOf(stack)).toBe("tick@app.js:10 <- run@b.js:3");
  });
});

describe("runPerfProbe", () => {
  it("restores wrapped globals, counts calls and logs one JSON summary", async () => {
    const raf = window.requestAnimationFrame, st = window.setTimeout, si = window.setInterval;
    const lines: string[] = [];
    const p = runPerfProbe(120, { log: l => lines.push(l), context: () => ({ route: "test" }) });
    window.setTimeout(() => {}, 5);
    document.body.setAttribute("data-x", "1");
    const summary = await p;
    expect(window.requestAnimationFrame).toBe(raf);
    expect(window.setTimeout).toBe(st);
    expect(window.setInterval).toBe(si);
    expect(lines).toHaveLength(1);
    const parsed = JSON.parse(lines[0]);
    expect(parsed.route).toBe("test");
    expect(parsed.setTimeout.total).toBeGreaterThanOrEqual(1);
    expect(summary?.dom).toBeDefined();
  });
  it("restores globals even when the sink throws", async () => {
    const st = window.setTimeout;
    await runPerfProbe(50, { log: () => { throw new Error("boom"); } });
    expect(window.setTimeout).toBe(st);
  });
});

describe("domCensus", () => {
  it("counts known subtrees, message rows, inbox rows and the largest top-level subtrees", () => {
    document.body.innerHTML = `<div id="root">
      <main class="shell wide extra"><div class="chat-transcript"><article class="chat-user"><svg></svg></article><article class="chat-assistant"><p>a</p></article></div>
        <div class="studio-right"><div class="studio-office-body"><span></span><span></span></div></div></main>
      <aside class="side"><ul class="thread-list"><li></li><li></li><li></li></ul></aside>
      <ul><li class="inb-row"></li><li class="inb-row"></li></ul></div>`;
    const c = domCensus() as any;
    expect(c.chatTranscripts).toEqual([{ el: 4, svg: 1, rows: 2 }]);
    expect(c.studioRight).toEqual({ instances: 1, el: 3, svg: 0 });
    expect(c.studioOfficeBody.el).toBe(2);
    expect(c.scoutHost).toBeUndefined();
    expect(c.threadList.el).toBe(3);
    expect(c.inboxRows).toBe(2);
    expect(c.top[0]).toEqual({ sel: "main.shell.wide", n: 9 });
    expect(c.top.length).toBeLessThanOrEqual(6);
    expect(c.top.every((t: { sel: string }) => t.sel.length <= 80)).toBe(true);
  });
  it("is included under dom in the probe summary", async () => {
    document.body.innerHTML = `<div id="root"><div class="chat-transcript"></div></div>`;
    const summary = await runPerfProbe(30, { log: () => {} });
    expect((summary?.dom as any).census.chatTranscripts).toEqual([{ el: 0, svg: 0, rows: 0 }]);
  });
});

describe("startPerfProbeSchedule", () => {
  it("installs no scroll listener when the probe is disabled", async () => {
    const add = vi.spyOn(document, "addEventListener");
    const stop = startPerfProbeSchedule();
    await new Promise(r => setTimeout(r, 50));
    expect(add.mock.calls.filter(c => c[0] === "scroll")).toHaveLength(0);
    stop();
    add.mockRestore();
  });
});
