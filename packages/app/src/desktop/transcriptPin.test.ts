// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { pinTranscriptToBottom } from "./transcriptPin";

function transcript(initial: number) {
  const el = document.createElement("div");
  let height = initial;
  Object.defineProperty(el, "scrollHeight", { get: () => height });
  Object.defineProperty(el, "clientHeight", { value: 100 });
  return { el, grow: (to: number) => { height = to; } };
}

afterEach(() => vi.useRealTimers());

describe("pinTranscriptToBottom", () => {
  it("jumps to the bottom on open and re-pins when content grows late", () => {
    const { el, grow } = transcript(500);
    const pin = pinTranscriptToBottom(el);
    expect(el.scrollTop).toBe(500);
    grow(2000);
    pin.onResize();
    expect(el.scrollTop).toBe(2000);
    pin.dispose();
  });

  it("stops re-pinning once the user scrolls", () => {
    const { el, grow } = transcript(500);
    const pin = pinTranscriptToBottom(el);
    el.dispatchEvent(new Event("wheel"));
    el.scrollTop = 100;
    grow(2000);
    pin.onResize();
    expect(el.scrollTop).toBe(100);
    pin.dispose();
  });

  it("stops re-pinning after the content settles", () => {
    vi.useFakeTimers();
    const { el, grow } = transcript(500);
    const pin = pinTranscriptToBottom(el, 1000);
    vi.advanceTimersByTime(1001);
    el.scrollTop = 50;
    grow(900);
    pin.onResize();
    expect(el.scrollTop).toBe(50);
    pin.dispose();
  });
});
