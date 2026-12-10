import { describe, expect, it } from "vitest";
import { isLegacyScoutThread } from "./legacyScoutThreads";

describe("isLegacyScoutThread", () => {
  it("matches legacy scout origins as objects or bare strings", () => {
    expect(isLegacyScoutThread({ origin: { kind: "scout_run" } })).toBe(true);
    expect(isLegacyScoutThread({ origin: { kind: "scout_skill" } })).toBe(true);
    expect(isLegacyScoutThread({ origin: "scout_run" })).toBe(true);
  });
  it("ignores other threads", () => {
    expect(isLegacyScoutThread({})).toBe(false);
    expect(isLegacyScoutThread({ origin: null })).toBe(false);
    expect(isLegacyScoutThread({ origin: { kind: "schedule" } })).toBe(false);
    expect(isLegacyScoutThread({ origin: "user" })).toBe(false);
  });
});
