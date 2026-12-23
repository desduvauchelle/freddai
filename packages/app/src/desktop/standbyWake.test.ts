import { describe, expect, it } from "vitest";
import { stripWakePhrase } from "./standbyWake";

describe("stripWakePhrase", () => {
  it.each([
    ["Hey Freddy, what's on my calendar", "what's on my calendar"],
    ["hey freddie, what's on my calendar?", "what's on my calendar?"],
    ["Okay Freddi. Send the report", "Send the report"],
    ["OK, Fredy! turn it up", "turn it up"],
    ["Hi fredi what time is it", "what time is it"],
    ["Hey, Freddy: add milk", "add milk"],
    ["Freddy what's next", "what's next"],
    ["hey Freddy", ""],
    ["hey freddie.", ""],
    ["Hey Freddy, ", ""],
    ["Okay hey Freddy...", ""],
    ["", ""],
    ["Heyfreddy what time is it", "what time is it"],
    ["hay Freddie, set a timer", "set a timer"],
    ["Hey fred e, any news", "any news"],
    ["so anyway hey Freddy what's the time", "what's the time"],
    ["um okay so Freddy.", ""],
  ])("%j -> %j", (input, expected) => expect(stripWakePhrase(input)).toBe(expected));

  it("keeps the text as it is when there is no wake phrase, or it comes after more than 8 words", () => {
    expect(stripWakePhrase("one two three four five six seven eight nine hey Freddy go")).toBe("one two three four five six seven eight nine hey Freddy go");
    expect(stripWakePhrase("what's on my calendar")).toBe("what's on my calendar");
  });
});
