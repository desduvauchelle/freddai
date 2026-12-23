import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearAllViewCaches, createDebouncedWriter, createViewCache, resetViewCacheRegistryForTests, retainViewCacheScopes, type ViewCacheInvoke } from "./view-cache";
import { createMemoryViewCacheInvoke, MEMORY_MAX_ENTRY_BYTES, MEMORY_MAX_SCOPE_ENTRIES } from "./memory-invoke";
import { commanderKey, companionScope, desktopScope, listKey, threadKey, uiKey } from "./cache-scope";

describe("scope helpers", () => {
  it("builds scopes and keys", () => {
    expect(desktopScope("a1")).toBe("desktop:a1:-");
    expect(desktopScope("a1", "w")).toBe("desktop:a1:w");
    expect(companionScope("d", "h")).toBe("companion:d:h:-");
    expect(companionScope("d", "h", "w")).toBe("companion:d:h:w");
    expect([threadKey("t"), listKey(), commanderKey("c"), uiKey("n")]).toEqual(["thread:t", "list", "commander:c", "ui:n"]);
  });
  it("rejects empty ids", () => {
    expect(() => desktopScope("")).toThrow();
    expect(() => companionScope("d", "")).toThrow();
    expect(() => companionScope("", "h")).toThrow();
    expect(() => threadKey("")).toThrow();
    expect(() => commanderKey("")).toThrow();
    expect(() => uiKey("")).toThrow();
  });
});

describe("createViewCache", () => {
  it("round-trips JSON and isolates scopes", async () => {
    const inv = createMemoryViewCacheInvoke();
    const a = createViewCache(inv, "a"), b = createViewCache(inv, "b");
    await a.put("k", { x: [1, 2] });
    await b.put("k", "other");
    expect(await a.get("k")).toEqual({ x: [1, 2] });
    expect(await b.get("k")).toBe("other");
    expect(await a.get("missing")).toBeNull();
    expect(await a.stats()).toMatchObject({ entries: 1 });
    await a.clearScope();
    expect(await a.get("k")).toBeNull();
    expect(await b.get("k")).toBe("other");
    await b.remove("k");
    expect(await b.get("k")).toBeNull();
  });
  it("treats a version mismatch as a miss and removes the entry", async () => {
    const inv = createMemoryViewCacheInvoke();
    await inv("view_cache_put", { scope: "s", key: "k", value: JSON.stringify({ v: 99, savedAt: 1, data: 1 }) });
    const c = createViewCache(inv, "s");
    expect(await c.get("k")).toBeNull();
    await Promise.resolve();
    expect(inv.state.scopes.get("s")?.has("k")).toBe(false);
  });
  it("treats corrupt JSON as a miss", async () => {
    const inv = createMemoryViewCacheInvoke();
    await inv("view_cache_put", { scope: "s", key: "k", value: "{nope" });
    expect(await createViewCache(inv, "s").get("k")).toBeNull();
  });
  it("honours maxAgeMs", async () => {
    const inv = createMemoryViewCacheInvoke();
    let t = 1000;
    const c = createViewCache(inv, "s", { now: () => t });
    await c.put("k", 1);
    t = 1500;
    expect(await c.get("k", { maxAgeMs: 1000 })).toBe(1);
    t = 2501;
    expect(await c.get("k", { maxAgeMs: 1000 })).toBeNull();
    expect(await c.get("k")).toBe(1);
  });
  it("never throws: get resolves null and put reports through onError", async () => {
    const inv = createMemoryViewCacheInvoke({ unavailable: true });
    const onError = vi.fn();
    const c = createViewCache(inv, "s", { onError });
    expect(await c.get("k")).toBeNull();
    await expect(c.put("k", 1)).resolves.toBeUndefined();
    expect(onError.mock.calls.map(x => x[0])).toEqual(["get", "put"]);
  });
  it("reports oversized puts and keeps going", async () => {
    const inv = createMemoryViewCacheInvoke();
    const onError = vi.fn();
    const c = createViewCache(inv, "s", { onError });
    await c.put("k", "x".repeat(MEMORY_MAX_ENTRY_BYTES + 10));
    expect(onError).toHaveBeenCalledWith("put", expect.objectContaining({ kind: "too_large" }));
  });
  it("clearAll and retain helpers", async () => {
    const inv = createMemoryViewCacheInvoke();
    for (const s of ["a", "b", "c"]) await createViewCache(inv, s).put("k", s);
    await retainViewCacheScopes(inv, ["a"]);
    expect([...inv.state.scopes.keys()]).toEqual(["a"]);
    await clearAllViewCaches(inv);
    expect(inv.state.scopes.size).toBe(0);
    const onError = vi.fn();
    await clearAllViewCaches(createMemoryViewCacheInvoke({ unavailable: false }) as never, onError);
    const bad = (async () => { throw new Error("boom"); }) as never;
    await clearAllViewCaches(bad, onError);
    await retainViewCacheScopes(bad, [], onError);
    expect(onError.mock.calls.map(x => x[0])).toEqual(["clearAll", "retainScopes"]);
  });
});

describe("createDebouncedWriter", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());
  it("coalesces to the latest value", async () => {
    const put = vi.fn(async () => {});
    const w = createDebouncedWriter<number>({ put }, "k", 100);
    w.write(1); vi.advanceTimersByTime(50); w.write(2); vi.advanceTimersByTime(99);
    expect(put).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(put).toHaveBeenCalledTimes(1);
    expect(put).toHaveBeenCalledWith("k", 2);
  });
  it("flush writes immediately once and cancels the timer", async () => {
    const put = vi.fn(async () => {});
    const w = createDebouncedWriter<number>({ put }, "k", 100);
    w.write(5);
    await w.flush();
    expect(put).toHaveBeenCalledWith("k", 5);
    vi.advanceTimersByTime(500);
    await w.flush();
    expect(put).toHaveBeenCalledTimes(1);
  });
  it("cancel drops the pending value", () => {
    const put = vi.fn(async () => {});
    const w = createDebouncedWriter<number>({ put }, "k", 100);
    w.write(1); w.cancel(); vi.advanceTimersByTime(500);
    expect(put).not.toHaveBeenCalled();
  });
});

describe("memory fake", () => {
  it("enforces entry, count bounds and LRU", async () => {
    const inv = createMemoryViewCacheInvoke();
    await expect(inv("view_cache_put", { scope: "s", key: "k", value: "x".repeat(MEMORY_MAX_ENTRY_BYTES + 1) })).rejects.toMatchObject({ kind: "too_large" });
    for (let i = 0; i < MEMORY_MAX_SCOPE_ENTRIES; i++) await inv("view_cache_put", { scope: "s", key: `k${i}`, value: "v" });
    await inv("view_cache_get", { scope: "s", key: "k0" });
    await inv("view_cache_put", { scope: "s", key: "new", value: "v" });
    expect(await inv("view_cache_get", { scope: "s", key: "k0" })).toBe("v");
    expect(await inv("view_cache_get", { scope: "s", key: "k1" })).toBeNull();
    expect(await inv("view_cache_stats", { scope: "s" })).toMatchObject({ entries: MEMORY_MAX_SCOPE_ENTRIES });
  });
  it("is unavailable when asked and rejects empty scope", async () => {
    await expect(createMemoryViewCacheInvoke({ unavailable: true })("view_cache_get", { scope: "s", key: "k" })).rejects.toMatchObject({ kind: "unavailable" });
    await expect(createMemoryViewCacheInvoke()("view_cache_get", { scope: "", key: "k" })).rejects.toMatchObject({ kind: "invalid" });
  });
});

describe("write ordering and sign-out races", () => {
  beforeEach(() => { resetViewCacheRegistryForTests(); });
  afterEach(() => { vi.useRealTimers(); });

  /** Wraps the memory invoke so each view_cache_put takes a different time (older put is slower). */
  function slowFirstPut(inner: ReturnType<typeof createMemoryViewCacheInvoke>) {
    const puts: string[] = [];
    let n = 0;
    const invoke = (async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === "view_cache_put") {
        const delay = n++ === 0 ? 30 : 0;
        puts.push(JSON.parse(String(args?.value)).data);
        await new Promise(r => setTimeout(r, delay));
      }
      return inner(cmd, args);
    }) as ViewCacheInvoke;
    return { invoke, puts };
  }

  it("concurrent puts on one key keep the last value (latest wins, intermediates may be skipped)", async () => {
    const inner = createMemoryViewCacheInvoke();
    const { invoke, puts } = slowFirstPut(inner);
    const c = createViewCache(invoke, "s");
    const all = [c.put("k", "v1"), c.put("k", "v2"), c.put("k", "v3")];
    expect(await c.get("k")).toBe("v3"); // read-your-writes
    await Promise.all(all);
    expect(puts).toEqual(["v1", "v3"]);
  });

  it("put then remove then put applies in call order", async () => {
    const inner = createMemoryViewCacheInvoke();
    const c = createViewCache(inner, "s");
    void c.put("k", 1); void c.remove("k");
    await c.put("k", 2);
    expect(await c.get("k")).toBe(2);
    void c.put("k", 3);
    await c.remove("k");
    expect(await c.get("k")).toBeNull();
  });

  it("a put from a cache created before clearAll writes nothing and reports dropped once", async () => {
    const inner = createMemoryViewCacheInvoke();
    const errors: Array<[string, unknown]> = [];
    const old = createViewCache(inner, "s", { onError: (op, e) => errors.push([op, e]) });
    await old.put("k", "before");
    await clearAllViewCaches(inner);
    await old.put("k", "after");
    await old.put("k2", "after");
    expect(inner.state.scopes.size).toBe(0);
    expect(errors).toEqual([["put", { kind: "dropped", reason: "cleared" }]]);
  });

  it("a debounced writer pending at clearAll never fires", async () => {
    vi.useFakeTimers();
    const inner = createMemoryViewCacheInvoke();
    const c = createViewCache(inner, "s");
    const w = createDebouncedWriter<string>(c, "k", 100);
    w.write("late");
    const clearing = clearAllViewCaches(inner);
    await vi.advanceTimersByTimeAsync(500);
    await clearing;
    await w.flush();
    expect(inner.state.scopes.size).toBe(0);
  });

  it("clearScope cancels only that scope's debounced writers", async () => {
    vi.useFakeTimers();
    const inner = createMemoryViewCacheInvoke();
    const a = createViewCache(inner, "a"), b = createViewCache(inner, "b");
    const wa = createDebouncedWriter<string>(a, "k", 100), wb = createDebouncedWriter<string>(b, "k", 100);
    wa.write("A"); wb.write("B");
    await a.clearScope();
    await vi.advanceTimersByTimeAsync(500);
    expect(inner.state.scopes.has("a")).toBe(false);
    expect(await b.get("k")).toBe("B");
  });

  it("a cache created after clearAll works normally", async () => {
    const inner = createMemoryViewCacheInvoke();
    await clearAllViewCaches(inner);
    const fresh = createViewCache(inner, "s");
    await fresh.put("k", "ok");
    expect(await fresh.get("k")).toBe("ok");
  });

  it("clearAll waits for in-flight writes so nothing lands after it", async () => {
    const inner = createMemoryViewCacheInvoke();
    const { invoke } = slowFirstPut(inner);
    const c = createViewCache(invoke, "s");
    const p = c.put("k", "v");
    await clearAllViewCaches(invoke);
    await p;
    expect(inner.state.scopes.size).toBe(0);
  });
});
