import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useEffect, useRef } from "react";
import { coarseCallSnapshot, useCallLevels, useVoiceCall, type CallEvent, type CallIo, type CallSnapshot } from "./voiceCall";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn() }));

let emit: (e: CallEvent) => void = () => {};
const io = (): CallIo => ({
  start: vi.fn(async () => {}), stop: vi.fn(async () => {}), setListening: vi.fn(async () => {}),
  speak: vi.fn(async () => {}), stopSpeaking: vi.fn(async () => {}),
  listen: vi.fn(async h => { emit = h; return () => {}; }),
});
const thread = { isBusy: () => false, stopTurn: vi.fn(async () => {}), sendText: vi.fn(async () => {}) };
const view = { busy: false, messages: [], failed: undefined };

/** One component per hook flavour, each counting its own renders; `Level` reads the live levels the way CallStage does. */
function Harness({ coarse, renders, seen }: { coarse: boolean; renders: { n: number }; seen: { levels: number[]; call: ReturnType<typeof useVoiceCall> | null } }) {
  const ioRef = useRefOnce(io);
  const call = useVoiceCall({ threadId: `t-${coarse ? "coarse" : "full"}`, enabled: true, thread, view, io: ioRef, coarse });
  renders.n++;
  seen.call = call;
  return call.snapshot ? <Level call={call} seen={seen} /> : null;
}
function Level({ call, seen }: { call: ReturnType<typeof useVoiceCall>; seen: { levels: number[] } }) {
  const levels = useCallLevels(call.controller!, call.snapshot!);
  useEffect(() => { seen.levels = levels; });
  return null;
}
function useRefOnce<T>(make: () => T): T { const r = useRef<T | null>(null); r.current ??= make(); return r.current; }

describe("coarse voice call snapshot", () => {
  beforeEach(() => { localStorage.clear(); vi.spyOn(console, "warn").mockImplementation(() => {}); vi.spyOn(console, "error").mockImplementation(() => {}); });
  afterEach(() => { cleanup(); vi.restoreAllMocks(); });

  async function start(coarse: boolean) {
    const renders = { n: 0 }, seen = { levels: [] as number[], call: null as ReturnType<typeof useVoiceCall> | null };
    render(<Harness coarse={coarse} renders={renders} seen={seen} />);
    await act(async () => { seen.call!.start(); });
    return { renders, seen };
  }

  it("level-only updates re-render a full-snapshot consumer every time and a coarse consumer never", async () => {
    const full = await start(false);
    const fullBefore = full.renders.n;
    act(() => { for (let i = 0; i < 50; i++) emit({ type: "level", level: 0.2 + i / 100 }); });
    expect(full.renders.n - fullBefore).toBeGreaterThanOrEqual(1);
    cleanup();
    const coarse = await start(true);
    const before = coarse.renders.n;
    act(() => { for (let i = 0; i < 50; i++) emit({ type: "level", level: 0.2 + i / 100 }); });
    expect(coarse.renders.n).toBe(before);
    // The leaf that draws the mic still gets every level.
    expect(coarse.seen.levels.length).toBeGreaterThan(0);
    expect(coarse.seen.levels.at(-1)).toBeCloseTo(0.69);
    expect(coarse.seen.call!.snapshot).not.toHaveProperty("levels");
  });

  it("counts one render per level event for the full hook (50 events -> 50 renders)", async () => {
    const full = await start(false);
    const before = full.renders.n;
    for (let i = 0; i < 50; i++) act(() => { emit({ type: "level", level: 0.3 }); });
    expect(full.renders.n - before).toBe(50);
  });

  it("a real state change (mute) re-renders both flavours once", async () => {
    for (const coarse of [false, true]) {
      const t = await start(coarse);
      const before = t.renders.n;
      await act(async () => { t.seen.call!.controller!.toggleMute(); });
      expect(t.renders.n - before).toBe(1);
      expect(t.seen.call!.snapshot?.muted).toBe(true);
      cleanup();
    }
  });
});

describe("coarseCallSnapshot", () => {
  const base = { active: true, engine: "listening", error: null, pending: "", speaking: false, muted: false, speak: false, mode: "queue", startedAt: 1 } as unknown as CallSnapshot;
  it("keeps identity across level-only changes and drops levels", () => {
    const a = coarseCallSnapshot(null, { ...base, levels: [0.1] });
    expect(a).not.toHaveProperty("levels");
    expect(coarseCallSnapshot(a, { ...base, levels: [0.1, 0.2] })).toBe(a);
    const b = coarseCallSnapshot(a, { ...base, levels: [0.1, 0.2], speaking: true });
    expect(b).not.toBe(a);
    expect(b.speaking).toBe(true);
  });
});
