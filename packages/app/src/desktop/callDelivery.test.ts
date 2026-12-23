import { describe, expect, it } from "vitest";
import { callErrorBanner } from "./callDelivery";

describe("callErrorBanner", () => {
  it("prefixes only errors from a call that could not start", () => {
    expect(callErrorBanner("another call is already active", true)).toBe("Couldn’t start the call: another call is already active");
  });
  it("shows an error from a running call as is", () => {
    expect(callErrorBanner("Could not send speech: The Codex turn is still starting or has ended.", false)).toBe("Could not send speech: The Codex turn is still starting or has ended.");
  });
});
