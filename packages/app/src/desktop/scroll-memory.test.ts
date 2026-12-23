import { beforeEach, describe, expect, it } from "vitest";
import { SCROLL_MEMORY_MAX, exportScrollPositions, forgetScroll, importScrollPositions, recallScroll, rememberScroll, resetScrollMemory } from "./scroll-memory";
import { pinTranscriptToBottom } from "./transcriptPin";

beforeEach(() => resetScrollMemory());

describe("scroll memory", () => {
  it("remembers distance from the bottom and the pinned flag per thread", () => {
    rememberScroll("a", { distanceFromBottom: 1300.4, pinned: false });
    rememberScroll("b", { distanceFromBottom: 0, pinned: true });
    expect(recallScroll("a")).toEqual({ distanceFromBottom: 1300, pinned: false });
    expect(recallScroll("b")).toEqual({ distanceFromBottom: 0, pinned: true });
    expect(recallScroll("c")).toBeUndefined();
    forgetScroll("a");
    expect(recallScroll("a")).toBeUndefined();
  });
  it("is bounded to 200 threads, dropping the least recently written", () => {
    for (let i = 0; i < SCROLL_MEMORY_MAX + 5; i++) rememberScroll(`t${i}`, { distanceFromBottom: i, pinned: false });
    expect(Object.keys(exportScrollPositions())).toHaveLength(SCROLL_MEMORY_MAX);
    expect(recallScroll("t0")).toBeUndefined();
    expect(recallScroll(`t${SCROLL_MEMORY_MAX + 4}`)).toBeDefined();
  });
  it("exports and imports (for persistence in a later task), ignoring junk", () => {
    rememberScroll("a", { distanceFromBottom: 40, pinned: false });
    const saved = JSON.parse(JSON.stringify(exportScrollPositions()));
    resetScrollMemory();
    importScrollPositions({ ...saved, bad: { distanceFromBottom: "x", pinned: 1 }, worse: null });
    expect(exportScrollPositions()).toEqual({ a: { distanceFromBottom: 40, pinned: false } });
    importScrollPositions("nonsense");
  });
});

describe("pinTranscriptToBottom restore", () => {
  function viewport(scrollHeight: number, clientHeight = 400) {
    const el = document.createElement("div");
    let top = 0, height = scrollHeight;
    Object.defineProperty(el, "scrollHeight", { get: () => height });
    Object.defineProperty(el, "clientHeight", { get: () => clientHeight });
    Object.defineProperty(el, "scrollTop", { get: () => top, set: (v: number) => { top = Math.min(v, height - clientHeight); } });
    return { el, grow: (h: number) => { height = h; } };
  }
  it("restores the same distance from the bottom, and holds it when the transcript is replaced", () => {
    const { el, grow } = viewport(2000);
    const pin = pinTranscriptToBottom(el, { distanceFromBottom: 1300, pinned: false });
    expect(el.scrollTop).toBe(300);
    expect(pin.isFollowing()).toBe(false);
    el.scrollTop = 0; // a refresh swaps the content and the browser clamps the position
    grow(2100); pin.onResize();
    expect(el.scrollTop).toBe(300);
    pin.dispose();
  });
  it("stops holding once the reader interacts", () => {
    const { el } = viewport(2000);
    const pin = pinTranscriptToBottom(el, { distanceFromBottom: 1300, pinned: false });
    el.dispatchEvent(new Event("wheel"));
    el.scrollTop = 10; pin.onResize();
    expect(el.scrollTop).toBe(10);
    pin.dispose();
  });
  it("waits for content to be tall enough, then restores", () => {
    const { el, grow } = viewport(300);
    const pin = pinTranscriptToBottom(el, { distanceFromBottom: 1300, pinned: false });
    expect(el.scrollTop).toBe(0);
    grow(2000); pin.onResize();
    expect(el.scrollTop).toBe(300);
    pin.dispose();
  });
  it("pinned or unknown readers go to the bottom as before", () => {
    const a = viewport(2000); pinTranscriptToBottom(a.el, { distanceFromBottom: 0, pinned: true });
    expect(a.el.scrollTop).toBe(1600);
    const b = viewport(2000); pinTranscriptToBottom(b.el);
    expect(b.el.scrollTop).toBe(1600);
  });
});
