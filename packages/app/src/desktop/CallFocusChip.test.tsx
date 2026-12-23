import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CallFocusChip } from "./CallFocusChip";
import { CallStage } from "./CallStage";
import { noFocus, type CallFocus } from "../conversation/callFocus";
import type { CallSnapshot, VoiceCallController } from "./voiceCall";

afterEach(cleanup);
const thread: CallFocus = { ...noFocus("home"), state: "thread", reason: null, threadId: "t", threadTitle: "Fix the login flow", projectId: "p", projectName: "Alpha" };
const snap = (): CallSnapshot => ({ active: true, engine: "listening", error: null, pending: "", speaking: false, muted: false, speak: false, mode: "queue", startedAt: 0 } as CallSnapshot);
const call = () => ({ toggleMute: vi.fn(), toggleListenOnly: vi.fn(), setSpeak: vi.fn(), retryFailed: vi.fn(), dismissError: vi.fn(), stopSpeaking: vi.fn() }) as unknown as VoiceCallController;

describe("CallFocusChip", () => {
  it("shows the thread title with an explanatory label", () => {
    render(<CallFocusChip view={{ focus: thread }} />);
    const chip = screen.getByTestId("call-focus-chip");
    expect(chip.textContent).toBe("Fix the login flow");
    expect(chip.getAttribute("aria-label")).toBe("Master Chief will treat “Fix the login flow” as “this one”");
    expect(chip.className).not.toContain("is-locked");
    expect(chip.querySelector("button")).toBeNull();
  });
  it("shows the shared project pill for a project-only focus", () => {
    const { container } = render(<CallFocusChip view={{ focus: { ...noFocus("home"), state: "project", projectId: "p", projectName: "Alpha" } }} />);
    expect(container.querySelector(".project-pill")?.textContent).toContain("Alpha");
  });
  it("none, app inactive and unavailable", () => {
    const { rerender } = render(<CallFocusChip view={{ focus: noFocus("home") }} />);
    expect(screen.getByTestId("call-focus-chip").textContent).toBe("No thread in focus");
    rerender(<CallFocusChip view={{ focus: noFocus("app_inactive") }} />);
    expect(screen.getByTestId("call-focus-chip").textContent).toBe("Freddai not in front");
    rerender(<CallFocusChip view={{ focus: thread, unavailable: true }} />);
    expect(screen.getByTestId("call-focus-chip").textContent).toBe("Focus unavailable");
  });
  it("shows the locked snapshot, not the live focus, while the user speaks", () => {
    render(<CallFocusChip view={{ focus: { ...thread, threadTitle: "Live thread" }, locked: thread }} />);
    const chip = screen.getByTestId("call-focus-chip");
    expect(chip.textContent).toBe("Fix the login flow");
    expect(chip.className).toContain("is-locked");
    expect(chip.getAttribute("data-locked")).toBe("true");
  });
  it("truncates long titles to 28 characters", () => {
    render(<CallFocusChip view={{ focus: { ...thread, threadTitle: "T".repeat(60) } }} />);
    expect(screen.getByTestId("call-focus-chip").textContent).toHaveLength(28);
  });
});

describe("CallStage chip", () => {
  it("renders no chip without a focus prop, in every variant", () => {
    for (const variant of ["composer", "pane", "screen"] as const) {
      cleanup();
      render(<CallStage variant={variant} call={call()} snapshot={snap()} agentBusy={false} onEnd={vi.fn()} onMinimise={vi.fn()} agentName="Claude Code" avatar={null} modelPicker={<span>picker</span>} />);
      expect(screen.queryByTestId("call-focus-chip")).toBeNull();
    }
  });
  it("renders the chip above the composer controls so the picker cannot truncate it, and in the header of the stage variants", () => {
    const { container } = render(<CallStage variant="composer" call={call()} snapshot={snap()} agentBusy={false} onEnd={vi.fn()} onMinimise={vi.fn()} agentName="Claude Code" avatar={null} modelPicker={<span>picker</span>} focus={{ focus: thread }} />);
    expect(container.querySelector(".call-focus-chip + .call-stage-controls > .call-stage-picker + .call-stage-buttons")).not.toBeNull();
    cleanup();
    const stage = render(<CallStage variant="screen" call={call()} snapshot={snap()} agentBusy={false} onEnd={vi.fn()} onMinimise={vi.fn()} agentName="Claude Code" avatar={null} focus={{ focus: thread }} />);
    expect(stage.container.querySelector(".call-stage-top .call-focus-chip")).not.toBeNull();
  });
});
