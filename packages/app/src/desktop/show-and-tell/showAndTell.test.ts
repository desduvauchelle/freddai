import { beforeEach, expect, it, vi } from "vitest";
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn() }));
import { canShowAndTell, createShowAndTell, isShowAndTellMode, elapsedSeconds, formatClock, orphanStartedAtMs, permissionProblem, prettyShortcut, targetLabel, type ShowAndTellStateEvent } from "./showAndTell";

const region = { x: 10, y: 20, width: 640, height: 400, scale: 2 };
function setup() {
  const call = vi.fn();
  const handlers: Record<string, (e: { payload: unknown }) => void> = {};
  const subscribe = vi.fn(async (name: string, h: (e: { payload: unknown }) => void) => { handlers[name] = h; return () => { delete handlers[name]; }; });
  let t = 1_000_000;
  const store = createShowAndTell(call as never, subscribe as never, () => t);
  const emit = (e: ShowAndTellStateEvent) => store.applyState(e);
  return { call, store, emit, handlers, advance: (ms: number) => { t += ms; } };
}
beforeEach(() => { vi.spyOn(console, "error").mockImplementation(() => {}); });

it("walks through the state events and computes elapsed client-side", async () => {
  const { call, store, emit, advance } = setup();
  call.mockResolvedValueOnce({ id: "w1" });
  await store.attach();
  expect(await store.start({ thread: "t1" })).toBe(true);
  expect(call).toHaveBeenCalledWith("show_and_tell_start", { origin: { thread: "t1" }, mode: "zone" });
  expect(store.getSnapshot().walk).toMatchObject({ id: "w1", phase: "selecting", origin: { thread: "t1" } });
  emit({ id: "w1", phase: "recording", region });
  const w = store.getSnapshot().walk!;
  expect(w.region).toEqual(region);
  advance(65_000);
  expect(formatClock(elapsedSeconds(w, 1_000_000 + 65_000))).toBe("01:05");
  emit({ id: "w1", phase: "recording", level: 0.4, elapsed_s: 70 });
  expect(store.getSnapshot().walk).toMatchObject({ level: 0.4, elapsed: 70 });
  emit({ id: "w1", phase: "stopped" });
  expect(store.getSnapshot().walk).toMatchObject({ phase: "stopped", level: 0, elapsed: 70, region });
  emit({ id: "w1", phase: "analyzing" });
  expect(store.getSnapshot().walk).toBeNull();
  expect(store.getSnapshot().jobs.map(j => [j.id, j.phase])).toEqual([["w1", "analyzing"]]);
  emit({ id: "w1", phase: "done", session_id: "s9" });
  expect(store.getSnapshot().jobs[0]).toMatchObject({ phase: "done", sessionId: "s9" });
  store.dismiss("w1");
  expect(store.getSnapshot().jobs).toEqual([]);
});
it("clears the walk on cancelled events", async () => {
  const { call, store, emit } = setup();
  call.mockResolvedValueOnce({ id: "w1" });
  await store.start();
  emit({ id: "w1", phase: "cancelled" });
  expect(store.getSnapshot().walk).toBeNull();
});
it("toggles on the hotkey: start when idle, stop while recording, ignore otherwise", async () => {
  const { call, store, emit, handlers } = setup();
  await store.attach();
  call.mockResolvedValueOnce({ id: "w1" });
  handlers["show-and-tell://hotkey"]({ payload: null });
  await vi.waitFor(() => expect(store.getSnapshot().walk?.id).toBe("w1"));
  emit({ id: "w1", phase: "recording", region });
  call.mockResolvedValueOnce({ id: "w1", duration_s: 12, region });
  handlers["show-and-tell://hotkey"]({ payload: null });
  await vi.waitFor(() => expect(store.getSnapshot().walk?.phase).toBe("stopped"));
  expect(call).toHaveBeenLastCalledWith("show_and_tell_stop", { id: "w1" });
  expect(store.getSnapshot().walk!.elapsed).toBe(12);
  const calls = call.mock.calls.length;
  handlers["show-and-tell://hotkey"]({ payload: null });
  expect(call.mock.calls.length).toBe(calls);
});
it("shows start failures loudly, including permission hints", async () => {
  const { call, store } = setup();
  call.mockRejectedValueOnce("screen-recording-permission: Allow Freddai under Privacy & Security");
  expect(await store.start()).toBe(false);
  const { startError, walk } = store.getSnapshot();
  expect(walk).toBeNull();
  expect(permissionProblem(startError)).toEqual({ kind: "screen-recording", hint: "Allow Freddai under Privacy & Security" });
  expect(permissionProblem("microphone-permission Enable it")?.kind).toBe("microphone");
  expect(permissionProblem("boom")).toBeNull();
});
it("keeps the error and transcript, and resends the transcript with the same opts", async () => {
  const { call, store, emit } = setup();
  call.mockResolvedValueOnce({ id: "w1" });
  await store.start();
  const opts = { project: "p", account: "a", permission_mode: "ask" as const };
  call.mockResolvedValueOnce(undefined);
  await store.send(opts);
  expect(call).toHaveBeenLastCalledWith("show_and_tell_send", { id: "w1", opts });
  emit({ id: "w1", phase: "error", error: "analysis timed out", transcript: "it is broken" });
  expect(store.getSnapshot().jobs[0]).toMatchObject({ id: "w1", phase: "error", error: "analysis timed out", transcript: "it is broken", sendOpts: opts });
  call.mockResolvedValueOnce(undefined);
  await store.sendTranscript("w1");
  expect(call).toHaveBeenLastCalledWith("show_and_tell_send_transcript", { id: "w1", opts: { ...opts, split: "single" } });
  call.mockRejectedValueOnce("nope");
  await store.sendTranscript("w1");
  expect(store.getSnapshot().jobs[0]).toMatchObject({ phase: "error", error: "nope" });
});
it("handles orphans: list, open for sending, discard", async () => {
  const { call, store } = setup();
  call.mockResolvedValueOnce([{ id: "o1", started_at: 1, duration_s: 30 }, { id: "o2", started_at: 2, duration_s: 5 }]);
  await store.loadOrphans();
  expect(store.getSnapshot().orphans).toHaveLength(2);
  store.openOrphan(store.getSnapshot().orphans[0]);
  expect(store.getSnapshot().walk).toMatchObject({ id: "o1", phase: "stopped", elapsed: 30, orphan: true });
  call.mockResolvedValueOnce(undefined);
  await store.discardOrphan("o2");
  expect(call).toHaveBeenLastCalledWith("show_and_tell_cancel", { id: "o2" });
  expect(store.getSnapshot().orphans).toHaveLength(0);
});
it("formats shortcuts", () => { expect(prettyShortcut("CommandOrControl+Shift+R")).toBe("⌘⇧R"); });

it("treats an Esc cancel from show_and_tell_start as no walk, even after the cancelled event", async () => {
  const { call, store, emit } = setup();
  call.mockImplementationOnce(async () => { emit({ id: "w2", phase: "selecting" }); emit({ id: "w2", phase: "cancelled" }); return { id: "w2", cancelled: true }; });
  expect(await store.start()).toBe(false);
  expect(store.getSnapshot().walk).toBeNull();
  emit({ id: "w2", phase: "recording", level: 0.1 });
  expect(store.getSnapshot().walk).toBeNull();
});

it("shows a notice on max-duration stop, ignores late level ticks, and keeps startup errors out of the walk", () => {
  const { store, emit } = setup();
  emit({ id: "", phase: "error", error: "shortcut-unavailable: taken" });
  expect(store.getSnapshot().walk).toBeNull();
  expect(store.getSnapshot().startError).toContain("shortcut-unavailable");
  emit({ id: "w3", phase: "recording", region });
  emit({ id: "w3", phase: "stopped", elapsed_s: 1800, reason: "max-duration" });
  emit({ id: "w3", phase: "recording", level: 0.2 });
  expect(store.getSnapshot().walk).toMatchObject({ phase: "stopped", notice: expect.stringContaining("30-minute") });
});

it("carries launched/total and session_ids through state events", () => {
  const store = createShowAndTell(vi.fn() as never, vi.fn() as never);
  store.seed({ id: "w1", startedAt: 0 });
  store.applyState({ id: "w1", phase: "launching", launched: 1, total: 3 });
  expect(store.getSnapshot().jobs[0]).toMatchObject({ phase: "launching", launched: 1, total: 3 });
  store.applyState({ id: "w1", phase: "done", session_id: "s1", session_ids: ["s1", "s2", "s3"] });
  expect(store.getSnapshot().jobs[0]).toMatchObject({ phase: "done", sessionId: "s1", sessionIds: ["s1", "s2", "s3"] });
});
it("starts in the chosen mode and the hotkey reuses the last one", async () => {
  const { call, store, emit, handlers } = setup();
  await store.attach();
  call.mockResolvedValueOnce({ id: "w1" });
  await store.start(undefined, "app");
  expect(call).toHaveBeenLastCalledWith("show_and_tell_start", { origin: null, mode: "app" });
  expect(store.getSnapshot().walk).toMatchObject({ id: "w1", mode: "app" });
  expect(store.getLastMode()).toBe("app");
  emit({ id: "w1", phase: "cancelled" });
  call.mockResolvedValueOnce({ id: "w2" });
  handlers["show-and-tell://hotkey"]({ payload: null });
  await vi.waitFor(() => expect(call).toHaveBeenLastCalledWith("show_and_tell_start", { origin: null, mode: "app" }));
  emit({ id: "w2", phase: "cancelled" });
  store.setLastMode("zone");
  call.mockResolvedValueOnce({ id: "w3" });
  handlers["show-and-tell://hotkey"]({ payload: null });
  await vi.waitFor(() => expect(call).toHaveBeenLastCalledWith("show_and_tell_start", { origin: null, mode: "zone" }));
});
it("accepts the screen mode, reuses it for the hotkey and labels a screen recording", async () => {
  const { call, store, emit, handlers } = setup();
  await store.attach();
  expect(isShowAndTellMode("screen")).toBe(true);
  call.mockResolvedValueOnce({ id: "w1" });
  await store.start(undefined, "screen");
  expect(call).toHaveBeenLastCalledWith("show_and_tell_start", { origin: null, mode: "screen" });
  expect(store.getLastMode()).toBe("screen");
  emit({ id: "w1", phase: "cancelled" });
  call.mockResolvedValueOnce({ id: "w2" });
  handlers["show-and-tell://hotkey"]({ payload: null });
  await vi.waitFor(() => expect(call).toHaveBeenLastCalledWith("show_and_tell_start", { origin: null, mode: "screen" }));
  expect(targetLabel({ x: 0, y: 0, width: 1920, height: 1080, scale: 2, kind: "screen" })).toBe("Entire screen");
});
it("gates every entry point on a native macOS shell", () => {
  const platform = vi.spyOn(navigator, "platform", "get");
  platform.mockReturnValue("MacIntel");
  expect(canShowAndTell(true)).toBe(true);
  expect(canShowAndTell(false)).toBe(false);
  platform.mockReturnValue("Win32");
  expect(canShowAndTell(true)).toBe(false);
  platform.mockRestore();
});
it("labels what was recorded", () => {
  expect(targetLabel({ x: 0, y: 0, width: 1280, height: 720, scale: 2 })).toBe("Zone 1280×720");
  expect(targetLabel({ x: 0, y: 0, width: 800, height: 600, scale: 2, kind: "window", app_name: "Safari", title: "Inbox" })).toBe("App: Safari — Inbox");
  expect(targetLabel({ x: 0, y: 0, width: 800, height: 600, scale: 2, kind: "window", app_name: "Finder", title: "" })).toBe("App: Finder");
});

it("preserves a shutdown timeout as a saved recording with a clear notice", () => {
  const { store, emit } = setup();
  emit({ id: "w1", phase: "recording", region });
  emit({ id: "w1", phase: "stopped", elapsed_s: 180, reason: "capture-timeout" });
  expect(store.getSnapshot().walk).toMatchObject({ phase: "stopped", elapsed: 180,
    notice: "Capture took too long to stop. Your audio was saved; the video may be incomplete." });
});

const opts = { project: "p", account: "a", permission_mode: "ask" as const };
it("send moves the foreground walk into jobs so the next recording can start", async () => {
  const { call, store } = setup();
  call.mockResolvedValueOnce({ id: "w1" });
  await store.start();
  call.mockResolvedValueOnce(undefined);
  await store.send(opts);
  expect(store.getSnapshot().walk).toBeNull();
  expect(store.getSnapshot().jobs).toMatchObject([{ id: "w1", phase: "transcribing", sendOpts: opts }]);
  call.mockResolvedValueOnce({ id: "w2" });
  expect(await store.start()).toBe(true);
  expect(store.getSnapshot().walk?.id).toBe("w2");
  expect(store.getSnapshot().jobs).toHaveLength(1);
});
it("start() is refused while a capture is selecting, recording or stopped, but not while a job is analyzing", async () => {
  const { call, store, emit } = setup();
  emit({ id: "j1", phase: "analyzing" });
  call.mockResolvedValueOnce({ id: "w2" });
  expect(await store.start()).toBe(true);
  for (const phase of ["selecting", "recording", "stopped"] as const) {
    emit({ id: "w2", phase, region });
    call.mockClear();
    expect(await store.start()).toBe(false);
    expect(call).not.toHaveBeenCalled();
  }
});
it("routes events for different ids to their own job or the recording independently", () => {
  const { store, emit } = setup();
  emit({ id: "j1", phase: "transcribing" });
  emit({ id: "j2", phase: "analyzing" });
  emit({ id: "w3", phase: "recording", region });
  emit({ id: "j1", phase: "framing" });
  emit({ id: "j2", phase: "done", session_id: "s2" });
  emit({ id: "w3", phase: "recording", level: 0.5, elapsed_s: 4 });
  const snap = store.getSnapshot();
  expect(snap.walk).toMatchObject({ id: "w3", phase: "recording", level: 0.5, elapsed: 4 });
  expect(snap.jobs).toMatchObject([{ id: "j1", phase: "framing" }, { id: "j2", phase: "done", sessionId: "s2" }]);
  emit({ id: "j1", phase: "cancelled" });
  expect(store.getSnapshot().jobs.map(j => j.id)).toEqual(["j2"]);
  expect(store.getSnapshot().walk?.id).toBe("w3");
});
it("a capture event for an unknown id is ignored while another capture is in progress", () => {
  const { store, emit } = setup();
  emit({ id: "w1", phase: "recording", region });
  emit({ id: "w9", phase: "recording" });
  expect(store.getSnapshot().walk?.id).toBe("w1");
  expect(store.getSnapshot().jobs).toEqual([]);
});
it("keeps an error job across a new start() and never auto-clears it", async () => {
  const { call, store, emit } = setup();
  emit({ id: "j1", phase: "error", error: "boom" });
  call.mockResolvedValueOnce({ id: "w2" });
  expect(await store.start()).toBe(true);
  expect(store.getSnapshot().jobs).toMatchObject([{ id: "j1", phase: "error", error: "boom" }]);
  store.dismiss("j1");
  expect(store.getSnapshot().jobs).toEqual([]);
});
it("cancel(id) discards only that job", async () => {
  const { call, store, emit } = setup();
  emit({ id: "j1", phase: "error", error: "a" });
  emit({ id: "j2", phase: "error", error: "b" });
  call.mockResolvedValueOnce(undefined);
  await store.cancel("j1");
  expect(call).toHaveBeenCalledWith("show_and_tell_cancel", { id: "j1" });
  expect(store.getSnapshot().jobs.map(j => j.id)).toEqual(["j2"]);
});
it("orphan started_at is epoch seconds from Rust and renders as a 2026 date, not 1970", () => {
  const startedAtSeconds = Math.floor(Date.UTC(2026, 11, 14, 9, 30) / 1000);
  const d = new Date(orphanStartedAtMs({ started_at: startedAtSeconds }));
  expect(d.getUTCFullYear()).toBe(2026);
});
it("orphan duration_s is seconds: 75s reads 01:15, sub-second reads 00:00", () => {
  expect(formatClock(75)).toBe("01:15");
  expect(formatClock(0.4)).toBe("00:00");
});
