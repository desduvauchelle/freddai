import type { ReactNode } from "react";
import { act, cleanup, fireEvent, render, renderHook, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CallStage, formatCallTime, useCallStage } from "./CallStage";
import { ThreadTranscript } from "../conversation/ThreadTranscript";
import type { CallSnapshot, VoiceCallController } from "./voiceCall";
import type { Message } from "./types";

afterEach(() => { cleanup(); vi.useRealTimers(); });

const snap = (over: Partial<CallSnapshot> = {}): CallSnapshot => ({ active: true, engine: "listening", error: null, pending: "", speaking: false, muted: false, speak: false, mode: "queue", startedAt: Date.now() - 65_000, ...over });
const messages = [
  { id: "m1", role: "user", text: "Hello there\n\n<voice-call>Live voice call. Start with <spoken>x</spoken></voice-call>" },
  { id: "m2", role: "assistant", text: "General Kenobi" },
] as unknown as Message[];
function controller() { return { toggleMute: vi.fn(), toggleListenOnly: vi.fn(), setSpeak: vi.fn(), retryFailed: vi.fn(), dismissError: vi.fn(), stopSpeaking: vi.fn() } as unknown as VoiceCallController & { toggleMute: ReturnType<typeof vi.fn>; retryFailed: ReturnType<typeof vi.fn>; dismissError: ReturnType<typeof vi.fn> }; }
function stage(over: { snapshot?: Partial<CallSnapshot>; busy?: boolean; onEnd?: () => void; onMinimise?: () => void; call?: ReturnType<typeof controller> } = {}) {
  const call = over.call ?? controller();
  const onEnd = over.onEnd ?? vi.fn(), onMinimise = over.onMinimise ?? vi.fn();
  render(<CallStage call={call} snapshot={snap(over.snapshot)} agentBusy={!!over.busy} onEnd={onEnd} onMinimise={onMinimise} agentName="Claude Code" avatar={<span data-testid="avatar" />}>
    <ThreadTranscript messages={messages} />
  </CallStage>);
  return { call, onEnd, onMinimise };
}

describe("CallStage composer variant", () => {
  const composer = (over: Partial<CallSnapshot>) => render(<CallStage call={controller()} snapshot={snap(over)} agentBusy={false} onEnd={vi.fn()} onMinimise={vi.fn()} agentName="Claude Code" avatar={null} variant="composer" />);
  it("always renders the waveform canvas in a fixed slot, in every phase", () => {
    for (const over of [{ levels: [0, 0, 0.3, 0.5] }, { muted: true, engine: "paused" as const }, { speaking: true }, { error: "boom" }]) {
      cleanup();
      const { container } = composer(over);
      const wave = screen.getByRole("img", { name: "Microphone waveform" }) as HTMLCanvasElement;
      expect(wave.tagName).toBe("CANVAS");
      expect(wave.style.width).toBe("46px");
      expect(wave.style.height).toBe("16px");
      expect(container.querySelector(".call-stage-wave-slot")?.contains(wave)).toBe(true);
    }
  });
  it("overlays the red dot in the same slot for errors", () => {
    const { container } = composer({ error: "boom" });
    const slot = container.querySelector(".call-stage-wave-slot")!;
    expect(slot.getAttribute("data-error")).toBe("true");
    expect(slot.querySelector(".call-stage-dot")).not.toBeNull();
    expect(slot.querySelector("canvas")).not.toBeNull();
    cleanup();
    const ok = composer({});
    expect(ok.container.querySelector(".call-stage-dot")).toBeNull();
  });
  it("renders errors and failed speech in an overlay anchored above the bar, outside the status/secondary/controls flow", () => {
    const { container } = composer({ error: "boom", failed: "Could not send" });
    const overlay = container.querySelector(".call-stage-problems")!;
    expect(overlay.getAttribute("data-overlay")).toBe("true");
    expect(within(overlay as HTMLElement).getAllByRole("alert")).toHaveLength(2);
    expect(screen.getByTestId("call-stage-secondary").textContent).toBe("");
  });
  it("always keeps the secondary slot in layout and only toggles its opacity", () => {
    const { rerender } = composer({});
    const el = () => screen.getByTestId("call-stage-secondary");
    expect(el().style.opacity).toBe("0");
    const view = (over: Partial<CallSnapshot>) => <CallStage call={controller()} snapshot={snap(over)} agentBusy={false} onEnd={vi.fn()} onMinimise={vi.fn()} agentName="Claude Code" avatar={null} variant="composer" />;
    const slot = el();
    rerender(view({ engine: "speech", pending: "Is anybody there" }));
    expect(el()).toBe(slot);
    expect(el().style.opacity).toBe("1");
    expect(el().textContent).toBe("Is anybody there");
    rerender(view({ notice: "Didn't catch that", pending: "x" }));
    expect(el().textContent).toBe("Didn't catch that");
    rerender(view({ voiceLoading: true }));
    expect(el().textContent).toBe("Loading voice…");
    rerender(view({}));
    expect(el()).toBe(slot);
    expect(el().style.opacity).toBe("0");
    expect(el().getAttribute("aria-hidden")).toBe("true");
  });
  it("lays out the status row identically for every phase: wave slot, label, pause, timer, then secondary, then controls", () => {
    const orders = [{}, { engine: "speech" as const, pending: "hi" }, { muted: true, engine: "paused" as const }, { speaking: true }, { error: "boom" }].map(over => {
      cleanup();
      const { container } = composer(over);
      const status = container.querySelector(".call-stage-status")!;
      const section = container.querySelector(".call-stage")!;
      return [Array.from(status.children).map(c => c.className.split(" ")[0]).join(","), Array.from(section.children).map(c => c.className.split(" ")[0]).filter(c => c !== "call-stage-problems").join(",")].join("|");
    });
    expect(new Set(orders).size).toBe(1);
    expect(orders[0]).toBe("call-stage-wave-slot,call-stage-phase,call-stage-listening-toggle,call-stage-time|call-stage-status,call-stage-secondary,call-stage-controls");
  });
  it("renders the same status row for a thread (no model picker) and the dashboard (model picker)", () => {
    const rowOf = (picker?: ReactNode) => {
      cleanup();
      const { container } = render(<CallStage call={controller()} snapshot={snap()} agentBusy={false} onEnd={vi.fn()} onMinimise={vi.fn()} agentName="Claude Code" avatar={null} variant="composer" modelPicker={picker} />);
      return container.querySelector(".call-stage-status")!.innerHTML;
    };
    expect(rowOf(<select aria-label="Model" />)).toBe(rowOf());
  });
  it("shows the Open call screen chevron only with onOpenStage; Stop speaking keeps its slot but is hidden while idle", () => {
    const onOpenStage = vi.fn();
    const { rerender } = composer({});
    expect(screen.queryByRole("button", { name: "Open call screen" })).toBeNull();
    expect(document.querySelector(".call-stage-stop")).not.toBeNull();
    expect(screen.queryByRole("button", { name: "Stop speaking" })).toBeNull();
    rerender(<CallStage call={controller()} snapshot={snap({ speaking: true })} agentBusy={false} onEnd={vi.fn()} onMinimise={vi.fn()} agentName="Claude Code" avatar={null} variant="composer" onOpenStage={onOpenStage} />);
    expect(screen.getByRole("button", { name: "Stop speaking" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Open call screen" }));
    expect(onOpenStage).toHaveBeenCalledOnce();
  });
  it("keeps the same control row with and without a model picker: the picker is out of flow and the slot is always reserved", () => {
    const rowOf = (picker?: ReactNode, over: Partial<CallSnapshot> = {}) => {
      cleanup();
      const { container } = render(<CallStage call={controller()} snapshot={snap(over)} agentBusy={false} onEnd={vi.fn()} onMinimise={vi.fn()} agentName="Claude Code" avatar={null} variant="composer" modelPicker={picker} />);
      const footer = container.querySelector(".call-stage-controls")!;
      return Array.from(footer.children).filter(c => !c.classList.contains("call-stage-picker")).map(c => c.className.split(" ")[0]).join(",");
    };
    expect(document.querySelector(".call-stage-picker")).toBeNull();
    expect(rowOf(<select aria-label="Model" />)).toBe(rowOf());
    expect(document.querySelector(".call-stage-controls > .call-stage-picker")).toBeNull();
    expect(rowOf(undefined)).toBe("call-stage-slot,call-stage-button,call-stage-button");
  });
  it("swaps Speak replies for Stop speaking in the same slot while the voice talks", () => {
    const stop = vi.fn();
    const c = { ...controller(), stopSpeaking: stop } as unknown as VoiceCallController;
    const { rerender } = render(<CallStage call={c} snapshot={snap({ speakable: true, speak: true })} agentBusy={false} onEnd={vi.fn()} onMinimise={vi.fn()} agentName="Claude Code" avatar={null} variant="composer" />);
    const slot = document.querySelector(".call-stage-slot")!;
    expect(slot.querySelectorAll("button").length).toBe(2);
    expect(screen.getByRole("button", { name: "Stop speaking replies" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Stop speaking" })).toBeNull();
    rerender(<CallStage call={c} snapshot={snap({ speakable: true, speak: true, speaking: true })} agentBusy={false} onEnd={vi.fn()} onMinimise={vi.fn()} agentName="Claude Code" avatar={null} variant="composer" />);
    expect(screen.queryByRole("button", { name: "Stop speaking replies" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Stop speaking" }));
    expect(stop).toHaveBeenCalledOnce();
  });
  it("shows the unsent-speech prompt after a call ends, and nothing when there is none", () => {
    const call = controller();
    const { container, rerender } = render(<CallStage call={call} snapshot={snap({ active: false, failed: "Could not send" })} agentBusy={false} onEnd={vi.fn()} onMinimise={vi.fn()} agentName="Claude Code" avatar={null} variant="composer" />);
    fireEvent.click(screen.getByRole("button", { name: "Retry unsent speech" }));
    expect(call.retryFailed).toHaveBeenCalledOnce();
    rerender(<CallStage call={call} snapshot={snap({ active: false })} agentBusy={false} onEnd={vi.fn()} onMinimise={vi.fn()} agentName="Claude Code" avatar={null} variant="composer" />);
    expect(container.firstChild).toBeNull();
  });
  it("never renders 'agent working' in any phase and always keeps the secondary slot", () => {
    const cases: Array<[Partial<CallSnapshot>, boolean]> = [
      [{}, true], [{ engine: "speech" }, false], [{ engine: "transcribing" }, false], [{ listenOnly: true, listenWords: 3 }, false],
      [{ muted: true, engine: "paused" }, false], [{ speaking: true }, false], [{ notice: "Didn't catch that" }, false], [{ error: "boom" }, false],
    ];
    for (const [over, busy] of cases) {
      cleanup();
      render(<CallStage call={controller()} snapshot={snap(over)} agentBusy={busy} onEnd={vi.fn()} onMinimise={vi.fn()} agentName="Claude Code" avatar={null} variant="composer" />);
      expect(document.body.textContent?.toLowerCase()).not.toContain("agent working");
      expect(screen.getByTestId("call-stage-secondary")).toBeTruthy();
    }
    cleanup();
    render(<CallStage call={controller()} snapshot={snap()} agentBusy={true} onEnd={vi.fn()} onMinimise={vi.fn()} agentName="Claude Code" avatar={null} variant="composer" />);
    expect(screen.getByTestId("call-stage-secondary").textContent).toBe("");
    expect(screen.getByRole("status").textContent).toContain("Listening");
  });
  it("reads Just listening, never Hearing you, while the user speaks in listen-only mode", () => {
    composer({ engine: "speech", listenOnly: true, pending: "hello" });
    expect(screen.getByRole("status").textContent).toContain("Just listening");
    expect(screen.getByRole("status").textContent).not.toContain("Hearing");
  });
});

describe("CallStage", () => {
  it("shows transient notices in the composer variant and never an echo-cancellation warning", () => {
    render(<CallStage call={controller()} snapshot={snap({ notice: "Didn't catch that" })} agentBusy={false} onEnd={vi.fn()} onMinimise={vi.fn()} agentName="Claude Code" avatar={null} variant="composer" />);
    expect(screen.getByText("Didn't catch that")).toBeTruthy();
    expect(document.body.textContent).not.toContain("cho cancellation");
  });

  it("shows the agent, phase, timer and the thread's own messages", () => {
    stage();
    expect(screen.getByRole("heading", { name: "Claude Code" })).toBeTruthy();
    expect(screen.getByTestId("avatar")).toBeTruthy();
    const status = screen.getByRole("status");
    expect(status.textContent).toContain("Listening");
    expect(screen.getByLabelText("Call duration").textContent).toBe("1:05");
    expect(screen.getByRole("img", { name: "Microphone waveform" }).tagName).toBe("CANVAS");
    const chat = screen.getByRole("region", { name: "Conversation messages" });
    expect(within(chat).getByText("Hello there")).toBeTruthy();
    expect(chat.textContent).not.toContain("<voice-call>");
    expect(within(chat).getByText("General Kenobi")).toBeTruthy();
  });

  it("shows speech that is not sent yet as a dimmed pending message, and the working indicator", () => {
    stage({ snapshot: { engine: "speech", pending: "Is anybody there" }, busy: true });
    const pending = screen.getByLabelText("Your message (not sent yet)");
    expect(pending.textContent).toContain("Is anybody there");
    expect(pending.className).toContain("call-stage-pending");
    expect(screen.getByText("Agent is working…")).toBeTruthy();
  });

  it("wires mute, unmute label, end and minimise", () => {
    const { call, onEnd, onMinimise } = stage({ snapshot: { muted: true, engine: "paused" } });
    const mute = screen.getByRole("button", { name: "Resume listening" });
    expect(mute.getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(mute);
    fireEvent.click(screen.getByRole("button", { name: "End call" }));
    fireEvent.click(screen.getByRole("button", { name: "Minimise call" }));
    expect(call.toggleMute).toHaveBeenCalledOnce();
    expect(onEnd).toHaveBeenCalledOnce();
    expect(onMinimise).toHaveBeenCalledOnce();
  });

  it("renders icon-only controls with accessible names and tooltips, and no text labels", () => {
    const { call } = stage({ snapshot: { speakable: true, speak: true } });
    const controls = document.querySelector(".call-stage-controls")!;
    expect(controls.textContent).toBe("");
    for (const [name, title] of [["Stop speaking replies", "Stop speaking replies"], ["Just listen", "Just listen — talk as long as you want, press again to send"], ["Pause listening", "Pause listening"], ["End call", "End call"]]) {
      expect(screen.getByRole("button", { name }).getAttribute("title")).toBe(title);
    }
    fireEvent.click(screen.getByRole("button", { name: "Stop speaking replies" }));
    expect(call.setSpeak).toHaveBeenCalledWith(false);
    cleanup();
    stage({ snapshot: { speakable: true, speak: false } });
    expect(screen.getByRole("button", { name: "Speak replies" })).toBeTruthy();
  });

  it("the ear toggle shows its active state, the status line, the word count and a one-line preview", () => {
    const { call } = stage({ snapshot: { listenOnly: true, listenWords: 5, listenPreview: "…so then we ship it", engine: "listening" } });
    const ear = screen.getByRole("button", { name: "Just listen" });
    expect(ear.getAttribute("aria-pressed")).toBe("true");
    expect(ear.getAttribute("data-pressed")).toBe("true");
    expect(screen.getByRole("status").textContent).toContain("Just listening");
    expect(screen.getByLabelText("Call duration").textContent).toBe("1:05");
    const preview = screen.getByTestId("call-stage-listen");
    expect(preview.textContent).toContain("5 words");
    expect(preview.textContent).toContain("so then we ship it");
    fireEvent.click(ear);
    expect(call.toggleListenOnly).toHaveBeenCalledOnce();
  });

  it("the ear toggle is inactive and shows no preview when not listening only", () => {
    stage();
    expect(screen.getByRole("button", { name: "Just listen" }).getAttribute("aria-pressed")).toBe("false");
    expect(screen.queryByTestId("call-stage-listen")).toBeNull();
    expect(screen.getByRole("status").textContent).toContain("Listening");
  });

  it("Escape minimises, except while the agent is being read out", () => {
    const { onMinimise } = stage();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onMinimise).toHaveBeenCalledOnce();
    cleanup();
    const speaking = stage({ snapshot: { speaking: true } });
    fireEvent.keyDown(window, { key: "Escape" });
    expect(speaking.onMinimise).not.toHaveBeenCalled();
  });

  it("shows errors and unsent speech on the stage, never hides them", () => {
    const { call } = stage({ snapshot: { error: "Microphone unavailable", failed: "Could not send: hello" } });
    const alerts = screen.getAllByRole("alert");
    expect(alerts.map(a => a.textContent).join(" ")).toContain("Microphone unavailable");
    fireEvent.click(screen.getByRole("button", { name: "Retry unsent speech" }));
    fireEvent.click(screen.getByRole("button", { name: "Dismiss error" }));
    expect(call.retryFailed).toHaveBeenCalledOnce();
    expect(call.dismissError).toHaveBeenCalledOnce();
    expect(screen.getByRole("status").textContent).toContain("Error");
  });

  it("opens scrolled to the bottom", () => {
    const original = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollHeight");
    Object.defineProperty(HTMLElement.prototype, "scrollHeight", { configurable: true, get: () => 900 });
    try {
      stage();
      expect((screen.getByRole("region", { name: "Conversation messages" }) as HTMLElement).scrollTop).toBe(900);
    } finally { if (original) Object.defineProperty(HTMLElement.prototype, "scrollHeight", original); else delete (HTMLElement.prototype as unknown as Record<string, unknown>).scrollHeight; }
  });

  it("ticks the call timer", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(1_000_000));
    stage({ snapshot: { startedAt: 1_000_000 } });
    expect(screen.getByLabelText("Call duration").textContent).toBe("0:00");
    act(() => { vi.advanceTimersByTime(3000); });
    expect(screen.getByLabelText("Call duration").textContent).toBe("0:03");
  });
});

describe("useCallStage and the strip", () => {
  it("opens when the call becomes active, minimises, reopens, and closes when the call ends", () => {
    const { result, rerender } = renderHook(({ active }) => useCallStage(active), { initialProps: { active: false } });
    expect(result.current.open).toBe(false);
    rerender({ active: true });
    expect(result.current.open).toBe(true);
    act(() => result.current.minimise());
    expect(result.current.open).toBe(false);
    act(() => result.current.reopen());
    expect(result.current.open).toBe(true);
    rerender({ active: false });
    expect(result.current.open).toBe(false);
    rerender({ active: true });
    expect(result.current.open).toBe(true);
  });

  it("the composer bar reopens the stage when tapped, but its own buttons do not", () => {
    const onOpenStage = vi.fn(), call = controller();
    render(<CallStage variant="composer" call={call} snapshot={snap()} agentBusy={false} onEnd={() => {}} onMinimise={() => {}} agentName="Claude" avatar={null} onOpenStage={onOpenStage} />);
    fireEvent.click(screen.getByRole("button", { name: "Pause listening" }));
    fireEvent.click(screen.getByRole("button", { name: "End call" }));
    expect(onOpenStage).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("status"));
    expect(onOpenStage).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole("button", { name: "Open call screen" }));
    expect(onOpenStage).toHaveBeenCalledTimes(2);
  });

  it("formats m:ss", () => {
    expect(formatCallTime(null, 5000)).toBe("0:00");
    expect(formatCallTime(0, 61_000)).toBe("1:01");
    expect(formatCallTime(10_000, 5000)).toBe("0:00");
  });
});
