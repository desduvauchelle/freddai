import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CallStage } from "./CallStage";
import { startCallDebug, stopCallDebug } from "../conversation/callDebug";
import type { CallSnapshot, VoiceCallController } from "./voiceCall";

afterEach(async () => { cleanup(); await stopCallDebug(); });

const snap = { active: true, engine: "listening", error: null, pending: "", speaking: false, muted: false, speak: false, mode: "queue", startedAt: Date.now() } as unknown as CallSnapshot;
const view = (active = true) => <CallStage call={{} as VoiceCallController} snapshot={{ ...snap, active }} agentBusy={false} onEnd={vi.fn()} onMinimise={vi.fn()} agentName="Claude Code" avatar={null} variant="composer" />;

describe("call debug indicator", () => {
  it("is hidden when Debug is off", () => {
    render(view());
    expect(screen.queryByText("Debug recording")).toBeNull();
  });
  it("shows while a debug recording is active and disappears when it stops", async () => {
    render(view());
    act(() => startCallDebug({ session: "s1", src: "desktop-ui", send: async () => ({ accepted: 0 }) }));
    expect(screen.getByTestId("call-debug-indicator").textContent).toBe("Debug recording");
    await act(async () => { await stopCallDebug(); });
    expect(screen.queryByText("Debug recording")).toBeNull();
  });
});
