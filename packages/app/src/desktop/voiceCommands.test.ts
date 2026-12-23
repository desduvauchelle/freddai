import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ListenVoiceGate, isLoneWakeWord, parseListenCommand } from "./voiceCommands";

const cmd = (t: string, listening = false) => parseListenCommand(t, listening).command;

describe("parseListenCommand: enter", () => {
  it.each([
    "Freddy, just listen", "Freddy just listen.", "Hey Freddy, just listen now", "freddie just listen", "FREDDI, just listen",
    "Fredy just listen", "fredi, just listen", "Okay Freddy, just listen please", "Um, Freddy, just listen",
  ])("%s -> listen", t => { const r = parseListenCommand(t, false); expect(r.command).toBe("listen"); expect(r.before).toBe(""); expect(r.after).toBe(""); });

  it("also recognised while already listening", () => { expect(cmd("Freddy, just listen", true)).toBe("listen"); });
  it.each(["I need you to just listen", "just listen", "Freddy listen", "please just listen to this"])("%s is normal speech", t => { expect(cmd(t)).toBeNull(); expect(cmd(t, true)).toBeNull(); });
});

describe("parseListenCommand: resume", () => {
  it.each([
    "okay, now you can go", "Ok now you can go", "Okay you can go now", "Now you can go.", "Freddy, go ahead", "Okay Freddy, go ahead", "freddie go ahead please", "Um, okay, now you can go",
  ])("%s -> resume while listening", t => { const r = parseListenCommand(t, true); expect(r.command).toBe("resume"); expect(r.before).toBe(""); expect(r.after).toBe(""); });

  it("is ignored when not listening", () => {
    expect(cmd("okay, now you can go", false)).toBeNull();
    expect(cmd("Freddy, go ahead", false)).toBeNull();
  });
  it.each(["go ahead", "Go ahead and send it", "okay go ahead", "you can go"])("%s without the wake word is not a resume", t => { expect(cmd(t, true)).toBeNull(); });
});

describe("parseListenCommand: boundaries, quotes, extraction", () => {
  it("embedded mid-sentence is not a command", () => {
    expect(cmd("he said Freddy just listen to me yesterday")).toBeNull();
    expect(cmd("so then Freddy go ahead and do it again please", true)).toBeNull();
    expect(cmd("tell the team okay now you can go home early", true)).toBeNull();
  });
  it.each([
    'He said "Freddy, just listen" to me', 'the sign read “Freddy just listen”', "the card says 'Freddy just listen'", "He told me Freddy just listen",
    "she said Freddy just listen", "I wrote Freddy just listen", "type Freddy just listen",
  ])("%s is quoted / reported speech", t => { expect(cmd(t)).toBeNull(); });
  it("quoted resume is ignored", () => {
    expect(cmd('and then I said "okay, now you can go"', true)).toBeNull();
    expect(cmd("she says Freddy go ahead", true)).toBeNull();
  });
  it("apostrophes are not quotes", () => { expect(cmd("I don't know, Freddy just listen")).toBe("listen"); });
  it("command at the start keeps the rest as `after`", () => {
    const r = parseListenCommand("Freddy, just listen. I want to talk about the board deck", false);
    expect(r).toMatchObject({ command: "listen", before: "", after: "I want to talk about the board deck" });
  });
  it("command at the end keeps the lead as `before`", () => {
    const r = parseListenCommand("That is everything for the budget, okay, now you can go.", true);
    expect(r).toMatchObject({ command: "resume", before: "That is everything for the budget", after: "" });
  });
  it("before text keeps its original casing and punctuation", () => {
    const r = parseListenCommand("Dr. Smith's numbers are 4.5, Freddy go ahead", true);
    expect(r.before).toBe("Dr. Smith's numbers are 4.5");
  });
  it("tolerates punctuation and extra spaces", () => { expect(cmd("  Freddy ,,  just   listen!!  ")).toBe("listen"); });
  it("reports the matched phrase", () => { expect(parseListenCommand("Hey, Freddy just listen now", false).matched).toBe("Hey, Freddy just listen now"); });
  it("empty text", () => { expect(cmd("")).toBeNull(); expect(cmd("   ")).toBeNull(); });
});

describe("isLoneWakeWord", () => {
  it("detects a wake word alone", () => { expect(isLoneWakeWord("Freddy,")).toBe(true); expect(isLoneWakeWord("Freddie.")).toBe(true); expect(isLoneWakeWord("Freddy please")).toBe(false); });
});

describe("ListenVoiceGate", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());
  const noop = () => {};

  it("drops the same command repeated within 3 s, then lets it through", () => {
    const g = new ListenVoiceGate();
    expect(g.route("Freddy, go ahead", true, 1000, null, noop).kind).toBe("command");
    expect(g.route("Freddy, go ahead", false, 2500, null, noop).kind).toBe("drop");
    expect(g.route("Freddy, go ahead", false, 5000, null, noop)).toEqual({ kind: "pass", segments: ["Freddy, go ahead"] });
  });
  it("does not drop a duplicate that carries other speech", () => {
    const g = new ListenVoiceGate();
    g.route("Freddy, just listen", false, 0, null, noop);
    expect(g.route("Freddy, just listen and also the budget", true, 500, null, noop).kind).toBe("command");
  });
  it("merges a wake word with the next segment", () => {
    const g = new ListenVoiceGate();
    expect(g.route("Freddy,", false, 0, null, noop).kind).toBe("hold");
    expect(g.route("just listen", false, 500, null, noop)).toMatchObject({ kind: "command", command: "listen", merged: true });
  });
  it("passes a held wake word and the next segment on when they are no command", () => {
    const g = new ListenVoiceGate();
    g.route("Freddy,", false, 0, null, noop);
    expect(g.route("what is the weather", false, 500, null, noop)).toEqual({ kind: "pass", segments: ["Freddy,", "what is the weather"] });
  });
  it("calls back when the held wake word times out", () => {
    const g = new ListenVoiceGate(); const expired = vi.fn();
    g.route("Freddy", false, 0, 7, expired);
    vi.advanceTimersByTime(3001);
    expect(expired).toHaveBeenCalledTimes(1);
    expect(g.takeHeld()).toMatchObject({ text: "Freddy", turnComplete: 7 });
  });
  it("reset clears the hold and the duplicate guard", () => {
    const g = new ListenVoiceGate();
    g.route("Freddy, just listen", false, 0, null, noop);
    g.route("Freddy", true, 10, null, noop);
    g.reset();
    expect(g.takeHeld()).toBeNull();
    expect(g.route("Freddy, just listen", false, 20, null, noop).kind).toBe("command");
  });
});
