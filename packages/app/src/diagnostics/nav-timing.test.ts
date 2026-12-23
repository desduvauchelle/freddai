import { beforeEach, describe, expect, it, vi } from "vitest";
import { fetchTimed, reportTranscriptRegressions, navState, navStart, navTimingEmit, navTimingEvents, resetNavTimingForTests, setNavTimingSink, type NavTimingEvent } from "./nav-timing";

let seen: NavTimingEvent[];
beforeEach(() => { resetNavTimingForTests(); seen = []; setNavTimingSink(e => seen.push(e)); });

describe("navState", () => {
  it("emits only the first report of each state", () => {
    navStart("s", "1");
    navState("s", "1", "loading"); navState("s", "1", "loading"); navState("s", "1", "empty", { a: 1 });
    expect(seen.map(e => e.state)).toEqual(["loading", "empty"]);
    expect(seen[0]).toMatchObject({ ev: "nav_timing", surface: "s", id: "1" });
    expect(typeof seen[0].ms).toBe("number");
    expect(seen[1].a).toBe(1);
  });
  it("content closes the navigation until the next start", () => {
    navStart("s", "1");
    navState("s", "1", "content"); navState("s", "1", "error");
    expect(seen).toHaveLength(1);
    navStart("s", "1"); navState("s", "1", "loading");
    expect(seen).toHaveLength(2);
  });
  it("restarting resets the seen states", () => {
    navStart("s", null); navState("s", null, "loading"); navStart("s", null); navState("s", null, "loading");
    expect(seen).toHaveLength(2);
  });
  it("emits nothing without a start", () => {
    navState("s", "x", "loading");
    expect(seen).toHaveLength(0);
  });
});

describe("fetchTimed", () => {
  it("emits on success with summary and returns the value", async () => {
    await expect(fetchTimed("f", { r: 1 }, async () => 5, n => ({ n }))).resolves.toBe(5);
    expect(seen[0]).toMatchObject({ ev: "fetch_timing", name: "f", ok: true, r: 1, n: 5 });
  });
  it("emits on failure and rethrows the same error", async () => {
    const err = new Error("boom");
    await expect(fetchTimed("f", {}, async () => { throw err; })).rejects.toBe(err);
    expect(seen[0]).toMatchObject({ name: "f", ok: false, error: "boom" });
  });
  it("a throwing summariser does not break the result", async () => {
    await expect(fetchTimed("f", {}, async () => 1, () => { throw new Error("x"); })).resolves.toBe(1);
    expect(seen[0].ok).toBe(true);
  });
});

describe("ring buffer", () => {
  it("keeps the last 200 events and exposes them globally", () => {
    for (let i = 0; i < 250; i++) navTimingEmit({ ev: "x", i });
    const events = navTimingEvents();
    expect(events).toHaveLength(200);
    expect(events[0].i).toBe(50);
    expect((globalThis as { __freddaiNavTiming?: unknown[] }).__freddaiNavTiming).toHaveLength(200);
  });
  it("a throwing sink is swallowed", () => {
    setNavTimingSink(() => { throw new Error("x"); });
    const spy = vi.fn(); navStart("s", "1"); navState("s", "1", "loading"); spy();
    expect(navTimingEvents()).toHaveLength(1);
  });
});

describe("reportTranscriptRegressions", () => {
  it("reports threads that lose a held transcript", () => {
    reportTranscriptRegressions(
      [{ id: "a", transcriptLoaded: true, messages: [1] }, { id: "b", transcriptLoaded: true, messages: [] }, { id: "c", transcriptLoaded: false }],
      [{ id: "a", transcriptLoaded: false, messages: [] }, { id: "b", transcriptLoaded: false }, { id: "c", transcriptLoaded: false }]);
    expect(seen).toEqual([{ ev: "transcript_state", id: "a", from: "loaded", to: "not_loaded" }]);
  });
});
