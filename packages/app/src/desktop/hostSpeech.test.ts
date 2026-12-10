import { beforeEach, describe, expect, it, vi } from "vitest";
import { createHostSpeech, localIoFromSpeech, type Invoke, type Listen } from "./localVoice";
import type { SpeechEvent } from "../conversation/speechOutput";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn() }));

function setup(fail?: string) {
  const handlers = new Map<string, (e: { payload: unknown }) => void>();
  const on: Listen = async (event, handler) => { handlers.set(event, handler as never); return () => {}; };
  const calls: [string, unknown][] = [];
  const call = vi.fn(async (command: string, args?: Record<string, unknown>) => { calls.push([command, args]); if (fail === command) throw new Error("helper exited"); }) as unknown as Invoke;
  const out = createHostSpeech(call, on);
  const events: SpeechEvent[] = [];
  out.subscribe(e => events.push(e));
  const fire = (event: string, payload?: unknown) => handlers.get(event)!({ payload });
  return { out, events, calls, fire };
}

describe("createHostSpeech", () => {
  beforeEach(() => { vi.spyOn(console, "error").mockImplementation(() => {}); });

  it("maps the helper's start/end events and loading status onto the utterance, with no fallback voice", async () => {
    const t = setup();
    await t.out.warm();
    await t.out.speak("u1", 0, "Hello.");
    await t.out.finish("u1");
    expect(t.calls.map(c => c[0])).toEqual(["voice_local_warm", "voice_local_speak", "voice_local_finish"]);
    expect(t.calls[1][1]).toEqual({ utterance: "u1", seq: 0, text: "Hello." });
    t.fire("voice-local://status", { enabled: true, setup: "ready", engine: "loading" });
    t.fire("voice-tts://start");
    t.fire("voice-tts://end");
    expect(t.events).toEqual([{ type: "loading", utterance: "u1" }, { type: "start", utterance: "u1" }, { type: "end", utterance: "u1", interrupted: false }]);
  });

  it("passes notices through and marks stop() as interrupted", async () => {
    const t = setup();
    await t.out.speak("u1", 0, "Hello.");
    t.fire("voice-local://notice", { level: "warn", code: "slow", message: "Voice is slow" });
    await t.out.stop();
    t.fire("voice-tts://end");
    expect(t.events).toEqual([{ type: "notice", level: "warn", code: "slow", message: "Voice is slow" }, { type: "end", utterance: "u1", interrupted: true }]);
  });

  it("a rejected speak is an error notice followed by end, and still rejects", async () => {
    const t = setup("voice_local_speak");
    await expect(t.out.speak("u1", 0, "Hello.")).rejects.toThrow("helper exited");
    expect(t.events).toEqual([{ type: "notice", level: "error", code: "local_voice_failed", message: "Local voice: helper exited" }, { type: "end", utterance: "u1", interrupted: false }]);
    expect(t.calls.map(c => c[0])).toContain("voice_local_stop");
  });

  it("localIoFromSpeech adapts an output to the call controller's local commands", async () => {
    const t = setup();
    const local = localIoFromSpeech(t.out);
    expect((await local.status()).setup).toBe("ready");
    await local.speak({ utterance: "u", seq: 3, text: "x" });
    expect(t.calls[0]).toEqual(["voice_local_speak", { utterance: "u", seq: 3, text: "x" }]);
  });

  it("forwards join and textTs to voice_local_speak, and only when given", async () => {
    const t = setup();
    await t.out.speak("u1", 0, "First chunk is here,", { textTs: 1234 });
    await t.out.speak("u1", 1, "and the rest follows.", { join: "clause", textTs: 1500 });
    await t.out.speak("u1", 2, "Next paragraph here.", { join: "paragraph" });
    await t.out.speak("u1", 3, "Plain.");
    expect(t.calls.map(c => c[1])).toEqual([
      { utterance: "u1", seq: 0, text: "First chunk is here,", textTs: 1234 },
      { utterance: "u1", seq: 1, text: "and the rest follows.", join: "clause", textTs: 1500 },
      { utterance: "u1", seq: 2, text: "Next paragraph here.", join: "paragraph" },
      { utterance: "u1", seq: 3, text: "Plain." },
    ]);
  });

  it("localIoFromSpeech passes join and textTs on to the output", async () => {
    const t = setup();
    const local = localIoFromSpeech(t.out);
    await local.speak({ utterance: "u", seq: 1, text: "x y z", join: "sentence", textTs: 99 });
    expect(t.calls[0]).toEqual(["voice_local_speak", { utterance: "u", seq: 1, text: "x y z", join: "sentence", textTs: 99 }]);
  });

  it("logs voice-local://played as a voice_played line", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const t = setup();
    await t.out.warm();
    t.fire("voice-local://played", { utterance: "u1", seq: 1, gapBeforeMs: 310, underrun: false, underrunMs: 0, textToAudioMs: 900 });
    expect(info).toHaveBeenCalledWith(`voice_played ${JSON.stringify({ utterance: "u1", seq: 1, gapBeforeMs: 310, underrun: false, underrunMs: 0, textToAudioMs: 900 })}`);
    info.mockRestore();
  });
});
