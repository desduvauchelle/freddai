// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { MAP_CAP, bump, callerOf, delayBucket, groupAnimations, runPerfProbe, shortSelector, topN } from "./perf-probe";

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
