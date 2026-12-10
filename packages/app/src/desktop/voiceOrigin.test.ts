import { describe, expect, it } from "vitest";
import { clearVoice, consumeVoice, markVoice } from "./voiceOrigin";

describe("voiceOrigin", () => {
  it("consumes once and per key", () => {
    markVoice("a");
    expect(consumeVoice("b")).toBe(false);
    expect(consumeVoice("a")).toBe(true);
    expect(consumeVoice("a")).toBe(false);
  });
  it("clear drops the flag", () => {
    markVoice("a"); clearVoice("a");
    expect(consumeVoice("a")).toBe(false);
  });
});
