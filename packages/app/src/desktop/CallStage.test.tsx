import type { ReactNode } from "react";
import { act, cleanup, fireEvent, render, renderHook, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openUrl } from "@tauri-apps/plugin-opener";
import { CallStage, formatCallTime, useCallStage } from "./CallStage";
import { ThreadTranscript } from "../conversation/ThreadTranscript";
import type { CallSnapshot, VoiceCallController } from "./voiceCall";
import type { Message } from "./types";

vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: vi.fn(() => Promise.resolve()) }));

afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); });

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

describe("CallStage microphone error banner", () => {
  const MIC_URL = "x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone";
  afterEach(() => vi.mocked(openUrl).mockClear());
  it("offers Open Settings for mic_denied and mic_restricted, and it opens the Microphone privacy pane", () => {
    vi.stubGlobal("navigator", { ...navigator, platform: "MacIntel" });
    for (const errorKind of ["mic_denied", "mic_restricted"] as const) {
      cleanup(); vi.mocked(openUrl).mockClear();
      stage({ snapshot: { error: "Microphone access denied", errorKind } });
      fireEvent.click(screen.getByRole("button", { name: "Open Settings" }));
      expect(openUrl).toHaveBeenCalledWith(MIC_URL);
      expect(screen.getByRole("button", { name: "Dismiss error" })).toBeTruthy();
    }
  });
  it("has no Open Settings button for mic_silent or a generic error", () => {
    vi.stubGlobal("navigator", { ...navigator, platform: "MacIntel" });
    for (const snapshot of [{ error: "No sound from AirPods", errorKind: "mic_silent" as const }, { error: "boom" }]) {
      cleanup();
      stage({ snapshot });
      expect(screen.queryByRole("button", { name: "Open Settings" })).toBeNull();
      expect(screen.getByRole("button", { name: "Dismiss error" })).toBeTruthy();
    }
  });
  it("hides Open Settings off macOS", () => {
    vi.stubGlobal("navigator", { ...navigator, platform: "Win32" });
    stage({ snapshot: { error: "Microphone access denied", errorKind: "mic_denied" } });
    expect(screen.queryByRole("button", { name: "Open Settings" })).toBeNull();
  });
});

describe("CallStage composer variant", () => {
  const composer = (over: Partial<CallSnapshot>) => render(<CallStage call={controller()} snapshot={snap(over)} agentBusy={false} onEnd={vi.fn()} onMinimise={vi.fn()} agentName="Claude Code" avatar={null} variant="composer" />);
  it("always renders the ribbon canvas filling the fixed ribbon slot, in every phase", () => {
    for (const over of [{ levels: [0, 0, 0.3, 0.5] }, { muted: true, engine: "paused" as const }, { speaking: true }, { error: "boom" }]) {
      cleanup();
      const { container } = composer(over);
      const ribbon = screen.getByRole("img", { name: "Voice ribbon" }) as HTMLCanvasElement;
      expect(ribbon.tagName).toBe("CANVAS");
      expect(container.querySelector(".call-stage-ribbon")?.contains(ribbon)).toBe(true);
      expect(container.querySelector(".call-stage-ribbon .call-stage-phase")).not.toBeNull();
    }
  });
  it("shows who is talking in the left chip: You when heard, the agent when speaking, Mic off when muted, No mic on error", () => {
    const who = (over: Partial<CallSnapshot>) => { cleanup(); const { container } = composer(over); return container.querySelector(".call-stage-who")!.textContent; };
    expect(who({})).toBe("Mic on");
    expect(who({ engine: "speech" })).toBe("You");
    expect(who({ speaking: true })).toBe("Claude Code");
    expect(who({ muted: true, engine: "paused" })).toBe("Mic off");
    expect(who({ error: "boom" })).toBe("Error");
    expect(who({ error: "x", errorKind: "mic_denied" })).toBe("No mic");
    expect(who({ error: "x", errorKind: "mic_silent" })).toBe("No mic");
    cleanup();
    const { container } = composer({ speaking: true });
    expect(container.querySelector(".call-stage")?.getAttribute("data-phase")).toBe("speaking");
    expect(container.querySelector(".call-stage-who")?.getAttribute("data-who")).toBe("agent");
  });
  it("labels the muted phase Muted and explains it in the secondary line, with no pause button", () => {
    const { container } = composer({ muted: true, engine: "paused" });
    expect(screen.getByRole("status").textContent).toBe("Muted");
    expect(screen.getByTestId("call-stage-secondary").textContent).toBe("Your mic is off. Claude Code can't hear you");
    expect(screen.queryByRole("button", { name: /pause listening|resume listening/i })).toBeNull();
    expect(container.querySelector(".call-stage-listening-toggle")).toBeNull();
    expect(screen.getByRole("button", { name: "Unmute" }).getAttribute("aria-pressed")).toBe("true");
  });
  it("renders errors and failed speech in normal flow above the bar (no overlay), outside the status/secondary/controls flow", () => {
    const { container } = composer({ error: "boom", failed: "Could not send" });
    const overlay = container.querySelector(".call-stage-problems")!;
    expect(overlay.hasAttribute("data-overlay")).toBe(false);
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
  it("lays out the status row identically for every phase: who chip, ribbon, timer, then secondary, then controls", () => {
    const orders = [{}, { engine: "speech" as const, pending: "hi" }, { muted: true, engine: "paused" as const }, { speaking: true }, { error: "boom" }].map(over => {
      cleanup();
      const { container } = composer(over);
      const status = container.querySelector(".call-stage-status")!;
      const section = container.querySelector(".call-stage")!;
      return [Array.from(status.children).map(c => c.className.split(" ")[0]).filter(c => c !== "call-stage-interrupt").join(","), Array.from(section.children).map(c => c.className.split(" ")[0]).filter(c => c !== "call-stage-problems").join(",")].join("|");
    });
    expect(new Set(orders).size).toBe(1);
    expect(orders[0]).toBe("call-stage-chip,call-stage-ribbon,call-stage-chip|call-stage-status,call-stage-secondary,call-stage-controls");
  });
  it("renders the same status row for a thread (no model picker) and the dashboard (model picker)", () => {
    const rowOf = (picker?: ReactNode) => {
      cleanup();
      const { container } = render(<CallStage call={controller()} snapshot={snap()} agentBusy={false} onEnd={vi.fn()} onMinimise={vi.fn()} agentName="Claude Code" avatar={null} variant="composer" modelPicker={picker} />);
      return container.querySelector(".call-stage-status")!.innerHTML;
    };
    expect(rowOf(<select aria-label="Model" />)).toBe(rowOf());
  });
  it("shows the Open call screen chevron only with onOpenStage", () => {
    const onOpenStage = vi.fn();
    const { rerender } = composer({});
    expect(screen.queryByRole("button", { name: "Open call screen" })).toBeNull();
    rerender(<CallStage call={controller()} snapshot={snap({})} agentBusy={false} onEnd={vi.fn()} onMinimise={vi.fn()} agentName="Claude Code" avatar={null} variant="composer" onOpenStage={onOpenStage} />);
    fireEvent.click(screen.getByRole("button", { name: "Open call screen" }));
    expect(onOpenStage).toHaveBeenCalledOnce();
  });
  it("keeps the same control row with and without a model picker: the picker is a sibling of the grouped buttons and only buttons that exist are rendered", () => {
    const rowOf = (picker?: ReactNode, over: Partial<CallSnapshot> = {}) => {
      cleanup();
      const { container } = render(<CallStage call={controller()} snapshot={snap(over)} agentBusy={false} onEnd={vi.fn()} onMinimise={vi.fn()} agentName="Claude Code" avatar={null} variant="composer" modelPicker={picker} />);
      const footer = container.querySelector(".call-stage-buttons")!;
      return Array.from(footer.children).map(c => c.className.split(" ")[0]).join(",");
    };
    expect(document.querySelector(".call-stage-picker")).toBeNull();
    expect(rowOf(<select aria-label="Model" />, { speakable: true })).toBe(rowOf(undefined, { speakable: true }));
    expect(document.querySelector(".call-stage-controls > .call-stage-picker")).toBeNull();
    expect(rowOf(undefined, { speakable: true })).toBe("call-mute-toggle,call-stage-slot,call-stage-button,call-stage-button,call-stage-button");
    expect(rowOf(undefined, { speakable: false })).toBe("call-mute-toggle,call-stage-button,call-stage-button");
  });
  it("has no Stop speaking button; while the voice talks the status row is the interrupt target and Speak replies stays", () => {
    const stop = vi.fn(), pause = vi.fn();
    const c = { ...controller(), stopSpeaking: stop, setMuted: pause, toggleMuted: pause } as unknown as VoiceCallController;
    const el = (over: Partial<CallSnapshot>) => <CallStage call={c} snapshot={snap({ speakable: true, speak: true, ...over })} agentBusy={false} onEnd={vi.fn()} onMinimise={vi.fn()} agentName="Claude Code" avatar={null} variant="composer" />;
    const { rerender } = render(el({}));
    expect(screen.queryByRole("button", { name: "Interrupt" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Stop speaking" })).toBeNull();
    expect(screen.getByTestId("call-stage-secondary").getAttribute("data-visible")).toBe("false");
    rerender(el({ speaking: true }));
    expect(screen.queryByRole("button", { name: "Stop speaking" })).toBeNull();
    expect(screen.getByRole("button", { name: "Stop speaking replies" })).toBeTruthy();
    expect(screen.getByText("Tap to interrupt")).toBeTruthy();
    expect(screen.getByTestId("call-stage-secondary").getAttribute("data-visible")).toBe("true");
    fireEvent.click(screen.getByRole("button", { name: "Interrupt" }));
    expect(stop).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole("button", { name: "Mute" }));
    expect(stop).toHaveBeenCalledOnce();
    rerender(el({ speaking: true, notice: "Checking your calendar" }));
    expect(screen.queryByText("Tap to interrupt")).toBeNull();
  });
  it("with voice barge-in armed the caption says Speaking and the interrupt tap target stays", () => {
    const stop = vi.fn();
    const c = { ...controller(), stopSpeaking: stop } as unknown as VoiceCallController;
    render(<CallStage call={c} snapshot={snap({ speaking: true, bargeInArmed: true })} agentBusy={false} onEnd={vi.fn()} onMinimise={vi.fn()} agentName="Claude Code" avatar={null} variant="composer" />);
    expect(screen.getByTestId("call-stage-secondary").textContent).toBe("Speaking");
    expect(screen.queryByText("Tap to interrupt")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Interrupt" }));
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
  it("shows thinking once in the phase row and always keeps the secondary slot", () => {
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
    expect(screen.getByRole("status").textContent).toBe("Thinking…");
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
    expect(screen.getByRole("img", { name: "Voice ribbon" }).tagName).toBe("CANVAS");
    const chat = screen.getByRole("region", { name: "Conversation messages" });
    expect(within(chat).getByText("Hello there")).toBeTruthy();
    expect(chat.textContent).not.toContain("<voice-call>");
    expect(within(chat).getByText("General Kenobi")).toBeTruthy();
  });

  it("shows speech that is not sent yet as a dimmed pending message, with one response indicator", () => {
    stage({ snapshot: { engine: "speech", pending: "Is anybody there", response: "thinking" }, busy: true });
    const pending = screen.getByLabelText("Your message (not sent yet)");
    expect(pending.textContent).toContain("Is anybody there");
    expect(pending.className).toContain("call-stage-pending");
    expect(screen.getByRole("status").textContent).toBe("Thinking…");
    expect(screen.getAllByText("Thinking…")).toHaveLength(1);
  });

  it("wires mute, unmute label, end and minimise", () => {
    const { call, onEnd, onMinimise } = stage({ snapshot: { muted: true, engine: "paused" } });
    expect(screen.queryByRole("button", { name: /pause listening|resume listening/i })).toBeNull();
    const mute = screen.getByRole("button", { name: "Unmute" });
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
    for (const [name, title] of [["Stop speaking replies", "Stop speaking replies"], ["Mute", "Mute"], ["End call", "End call"]]) {
      expect(screen.getByRole("button", { name }).getAttribute("title")).toBe(title);
    }
    fireEvent.click(screen.getByRole("button", { name: "Stop speaking replies" }));
    expect(call.setSpeak).toHaveBeenCalledWith(false);
    cleanup();
    stage({ snapshot: { speakable: true, speak: false } });
    expect(screen.getByRole("button", { name: "Speak replies" })).toBeTruthy();
  });

  it("the Just listen button shows the 'Shut up and listen' tooltip on focus, keeps its label, has no native title, and still toggles", async () => {
    vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
    const { call } = stage();
    const ear = screen.getByRole("button", { name: "Just listen" });
    expect(ear.getAttribute("title")).toBeNull();
    act(() => { ear.focus(); });
    expect((await screen.findAllByText("Shut up and listen")).length).toBeGreaterThan(0);
    expect(ear.getAttribute("aria-label")).toBe("Just listen");
    fireEvent.click(ear);
    expect(call.toggleListenOnly).toHaveBeenCalledWith("stage_button");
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
    fireEvent.click(screen.getByRole("button", { name: "Mute" }));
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
