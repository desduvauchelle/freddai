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
    el.scrollTop = 100;
    el.dispatchEvent(new Event("scroll"));
    grow(2000);
    pin.onResize();
    expect(el.scrollTop).toBe(100);
    el.scrollTop = 1900;
    el.dispatchEvent(new Event("scroll"));
    grow(2300);
    pin.onResize();
    expect(el.scrollTop).toBe(2300);
    pin.dispose();
  });

  it("follows a large reply after the assistant has been thinking", () => {
    vi.useFakeTimers();
    const { el, grow } = transcript(500);
    const pin = pinTranscriptToBottom(el);
    vi.advanceTimersByTime(10_000);
    grow(1100);
    pin.onResize();
    expect(el.scrollTop).toBe(1100);
    pin.dispose();
  });
});
