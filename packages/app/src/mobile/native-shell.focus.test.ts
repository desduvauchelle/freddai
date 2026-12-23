import { describe, expect, it } from "vitest";
import { nativeFocusFields } from "../conversation/callFocus";

describe("nativeFocusFields", () => {
  it("forwards the chip as flat fields while the call is active", () => {
    expect(nativeFocusFields({ active: true, focusChip: { label: "Fix login", state: "thread", locked: false } })).toEqual({ focusLabel: "Fix login", focusState: "thread", focusLocked: false });
    expect(nativeFocusFields({ active: true, focusChip: { label: "Focus unavailable", state: "unavailable", locked: true } })).toEqual({ focusLabel: "Focus unavailable", focusState: "unavailable", focusLocked: true });
  });
  it("sends nothing (clears the native chip) on hangup, idle, or an ordinary call without focus", () => {
    expect(nativeFocusFields({ active: false })).toEqual({});
    expect(nativeFocusFields({ active: false, focusChip: { label: "x", state: "thread", locked: false } })).toEqual({});
    expect(nativeFocusFields({ active: true })).toEqual({});
    expect(nativeFocusFields(null)).toEqual({});
  });
});
