import { afterEach, describe, expect, it, vi } from "vitest";
import { setVoiceLogSink, voiceLog } from "./voiceLog";

describe("voiceLog", () => {
  afterEach(() => { setVoiceLogSink(null); vi.restoreAllMocks(); });

  it("logs to the console and forwards the same line, timestamped, to the registered sink", () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const lines: string[] = [];
    setVoiceLogSink(line => lines.push(line));
    voiceLog("voice_listening", { on: false, reason: "cue_pause" });
    expect(info).toHaveBeenCalledWith('voice_listening {"on":false,"reason":"cue_pause"}');
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^ts=\d+ voice_listening \{"on":false,"reason":"cue_pause"\}$/);
  });

  it("never throws when the sink does", () => {
    vi.spyOn(console, "info").mockImplementation(() => {});
    setVoiceLogSink(() => { throw new Error("native log unavailable"); });
    expect(() => voiceLog("voice_cue", {})).not.toThrow();
  });
});
