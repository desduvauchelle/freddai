import { describe, expect, it, vi } from "vitest";
import { makeBoard, NOW } from "../boards/boards-test-utils";
import { createWidgetBoardsSyncer, localSummaryStore, type SummaryStore } from "./widget-boards";

const html = "<body><div><b>5</b><i>Open items</i></div><p>Hello board</p></body>";
const memoryStore = (): SummaryStore & { data: Record<string, unknown> } => {
  const store = { data: {} as Record<string, unknown>, load: () => store.data as never, save: (v: Record<string, unknown>) => { store.data = JSON.parse(JSON.stringify(v)); } };
  return store as never;
};
const settle = () => new Promise(r => setTimeout(r, 25));
const syncer = (store: SummaryStore, get: ReturnType<typeof vi.fn>, extra: Record<string, unknown> = {}) =>
  createWidgetBoardsSyncer({ client: { get } as never, write: vi.fn(async () => undefined), log: vi.fn(), getScope: () => "sc", sleep: async () => {}, debounceMs: 1, store, ...extra });

describe("widget board summaries survive a relaunch", () => {
  it("fetches a board once, and not again on the next launch while its content hash is unchanged", async () => {
    const store = memoryStore();
    const get = vi.fn(async (id: string) => ({ board: makeBoard({ id, hash: "h1" }), html }));
    const boards = [makeBoard({ id: "a", hash: "h1" }), makeBoard({ id: "b", hash: "h1" })];
    const first = syncer(store, get);
    first.update(boards, NOW); await settle(); first.dispose();
    expect(get).toHaveBeenCalledTimes(2);
    const second = syncer(store, get);
    second.update(boards, NOW + 1000); await settle(); second.dispose();
    expect(get).toHaveBeenCalledTimes(2);
  });
  it("fetches only the board whose hash changed", async () => {
    const store = memoryStore();
    let bHash = "h1";
    const get = vi.fn(async (id: string, _o?: unknown) => ({ board: makeBoard({ id, hash: id === "b" ? bHash : "h1" }), html }));
    const first = syncer(store, get);
    first.update([makeBoard({ id: "a", hash: "h1" }), makeBoard({ id: "b", hash: "h1" })], NOW); await settle(); first.dispose();
    get.mockClear();
    bHash = "h2";
    const second = syncer(store, get);
    second.update([makeBoard({ id: "a", hash: "h1" }), makeBoard({ id: "b", hash: "h2" })], NOW + 1000); await settle(); second.dispose();
    expect(get.mock.calls.map(c => c[0])).toEqual(["b"]);
  });
  it("starts fetching only after the idle gate opens", async () => {
    let open!: () => void;
    const gate = new Promise<void>(r => { open = r; });
    const get = vi.fn(async (id: string) => ({ board: makeBoard({ id }), html }));
    const s = syncer(memoryStore(), get, { idle: () => gate });
    s.update([makeBoard({ id: "a" })], NOW); await settle();
    expect(get).not.toHaveBeenCalled();
    open(); await settle();
    expect(get).toHaveBeenCalledTimes(1);
    s.dispose();
  });
  it("never has more fetches in flight than the concurrency limit", async () => {
    let live = 0, peak = 0;
    const get = vi.fn(async (id: string) => { live++; peak = Math.max(peak, live); await new Promise(r => setTimeout(r, 5)); live--; return { board: makeBoard({ id }), html }; });
    const s = syncer(memoryStore(), get, { concurrency: 2 });
    s.update(["a", "b", "c", "d", "e"].map(id => makeBoard({ id })), NOW); await new Promise(r => setTimeout(r, 80));
    s.dispose();
    expect(get).toHaveBeenCalledTimes(5);
    expect(peak).toBe(2);
  });
  it("does not refetch every cycle when boards.get returns a different hash than the list", async () => {
    let clock = NOW;
    const log = vi.fn();
    let s!: ReturnType<typeof createWidgetBoardsSyncer>;
    // With the bug the worker refetches after every 300 ms gap; the cap just stops the runaway so the assertion can fail instead of hanging.
    const get = vi.fn(async (id: string) => { if (get.mock.calls.length > 50) s.dispose(); return { board: makeBoard({ id, hash: "content-hash" }), html }; });
    const sleep = async (ms: number) => { clock += ms; await Promise.resolve(); };
    s = createWidgetBoardsSyncer({ client: { get } as never, write: vi.fn(async () => undefined), log, getScope: () => "sc", sleep, now: () => clock, debounceMs: 1, store: memoryStore(), concurrency: 2 });
    s.update([makeBoard({ id: "a", hash: "list-1" })], NOW); await settle();
    // Simulated 5 s of list refreshes with the same list hash.
    for (let t = 0; t < 5000; t += 500) { clock += 500; s.update([makeBoard({ id: "a", hash: "list-1" })], clock); await settle(); }
    expect(get).toHaveBeenCalledTimes(1);
    expect(log.mock.calls.filter(c => c[0] === "widget_boards.hash_mismatch")).toHaveLength(1);
    // A new list hash inside the back-off window is held back; after it, exactly one more fetch.
    s.update([makeBoard({ id: "a", hash: "list-2" })], clock); await settle();
    expect(get).toHaveBeenCalledTimes(1);
    clock += 60_000;
    s.update([makeBoard({ id: "a", hash: "list-2" })], clock); await settle();
    expect(get).toHaveBeenCalledTimes(2);
    s.dispose();
  });
  it("localSummaryStore round-trips per scope and tolerates broken storage", () => {
    const mem = new Map<string, string>();
    const storage = { getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => { mem.set(k, v); } };
    const a = localSummaryStore(() => "one", () => storage), b = localSummaryStore(() => "two", () => storage);
    a.save({ x: { hash: "h", metrics: [], lines: ["l"] } });
    expect(a.load()).toEqual({ x: { hash: "h", metrics: [], lines: ["l"] } });
    expect(b.load()).toEqual({});
    mem.set("freddai.widgetBoards.summaries.v1.one", "{not json");
    expect(a.load()).toEqual({});
    expect(localSummaryStore(() => "s", () => null).load()).toEqual({});
  });
});
