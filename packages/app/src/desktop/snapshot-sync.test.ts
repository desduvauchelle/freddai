import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { startSnapshotSync, FALLBACK_POLL_MS, PUSH_SAFETY_POLL_MS, type FetchOutcome } from "./snapshot-sync";

type Handler = (payload: unknown) => void;
function harness(fetchImpl?: () => Promise<FetchOutcome>) {
  const handlers = new Map<string, Handler>();
  const listen = vi.fn(async (event: string, handler: Handler) => { handlers.set(event, handler); return () => handlers.delete(event); });
  const fetch = vi.fn(fetchImpl ?? (async () => ({ revision: 1, unchanged: true, full: false })));
  const onDegraded = vi.fn();
  const onRecovered = vi.fn();
  const sync = startSnapshotSync({ fetch, listen, isHidden: () => false, onDegraded, onRecovered });
  const emit = (event: string, payload: unknown = {}) => handlers.get(event)?.(payload);
  return { sync, fetch, emit, onDegraded, onRecovered, handlers };
}
const flush = async () => { await vi.advanceTimersByTimeAsync(0); };

describe("snapshot sync", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  it("fetches on mount and again for each pushed change, without polling every 350 ms", async () => {
    const h = harness();
    await flush();
    expect(h.fetch).toHaveBeenCalledTimes(1);
    h.emit("host://changed", { revision: 2, hostId: "h" });
    await flush();
    expect(h.fetch).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(h.fetch).toHaveBeenCalledTimes(2);
    h.sync.dispose();
  });

  it("coalesces events that arrive during a fetch into exactly one more fetch", async () => {
    let release: () => void = () => {};
    const h = harness(() => new Promise<FetchOutcome>(resolve => { release = () => resolve({ revision: 1, unchanged: false, full: false }); }));
    await flush();
    expect(h.fetch).toHaveBeenCalledTimes(1);
    for (let i = 2; i < 7; i++) h.emit("host://changed", { revision: i });
    await flush();
    expect(h.fetch).toHaveBeenCalledTimes(1);
    release();
    await flush();
    expect(h.fetch).toHaveBeenCalledTimes(2);
    release();
    await flush();
    expect(h.fetch).toHaveBeenCalledTimes(2);
    h.sync.dispose();
  });

  it("falls back to 350 ms polling, tells the user once, and returns to push when available again", async () => {
    const h = harness();
    await flush();
    h.emit("host://changes-unavailable", { reason: "host is down" });
    h.emit("host://changes-unavailable", { reason: "host is down" });
    await flush();
    expect(h.onDegraded).toHaveBeenCalledTimes(1);
    expect(h.onDegraded).toHaveBeenCalledWith("host is down");
    const before = h.fetch.mock.calls.length;
    await vi.advanceTimersByTimeAsync(FALLBACK_POLL_MS * 4);
    expect(h.fetch.mock.calls.length).toBeGreaterThanOrEqual(before + 3);
    h.emit("host://changes-available");
    await flush();
    expect(h.onRecovered).toHaveBeenCalledTimes(1);
    const after = h.fetch.mock.calls.length;
    await vi.advanceTimersByTimeAsync(FALLBACK_POLL_MS * 4);
    expect(h.fetch.mock.calls.length).toBe(after);
    h.sync.dispose();
  });

  it("degrades when the push channel cannot be listened to", async () => {
    const onDegraded = vi.fn();
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const sync = startSnapshotSync({ fetch: async () => {}, listen: async () => { throw new Error("no tauri"); }, isHidden: () => false, onDegraded, onRecovered: vi.fn() });
    await flush();
    expect(onDegraded).toHaveBeenCalledTimes(1);
    sync.dispose();
  });

  it("warns snapshot.push_missed when the safety poll finds a change no push announced", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    let revision = 1;
    const h = harness(async () => ({ revision: revision++, unchanged: false, full: false }));
    await flush();
    await vi.advanceTimersByTimeAsync(PUSH_SAFETY_POLL_MS + 1_500);
    expect(warn.mock.calls.some(([line]) => String(line).includes("snapshot.push_missed"))).toBe(true);
    h.sync.dispose();
  });

  it("does not warn when a push explains the change", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const h = harness(async () => ({ revision: 9, unchanged: false, full: false }));
    await flush();
    await vi.advanceTimersByTimeAsync(PUSH_SAFETY_POLL_MS - 100);
    h.emit("host://changed", { revision: 9 });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(warn.mock.calls.some(([line]) => String(line).includes("snapshot.push_missed"))).toBe(false);
    h.sync.dispose();
  });

  it("retries a failed fetch at the fast rate even while push is healthy", async () => {
    let n = 0;
    const h = harness(async () => { if (n++ === 0) throw new Error("host busy"); return { revision: 1, unchanged: true, full: false }; });
    await flush();
    await vi.advanceTimersByTimeAsync(FALLBACK_POLL_MS + 10);
    expect(h.fetch).toHaveBeenCalledTimes(2);
    h.sync.dispose();
  });

  it("stops everything on dispose", async () => {
    const h = harness();
    await flush();
    h.sync.dispose();
    expect(h.handlers.size).toBe(0);
    const calls = h.fetch.mock.calls.length;
    await vi.advanceTimersByTimeAsync(PUSH_SAFETY_POLL_MS * 2);
    expect(h.fetch.mock.calls.length).toBe(calls);
  });
});
