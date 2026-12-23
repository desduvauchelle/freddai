import { beforeEach, describe, expect, it } from "vitest";
import { createMemoryViewCacheInvoke, desktopScope, listKey, threadKey, resetViewCacheRegistryForTests } from "../cache";
import { empty, type Database, type Message, type Session } from "./types";
import { chunkSessions, createLaunchCache, readList, resolveViewCacheScope, stripSessionForList, trimThreadForCache, overlayDiskTranscripts, THREAD_MAX_MESSAGES, LIST_CHUNK_BYTES, type ThreadEntry } from "./launch-cache";
import { createViewCache, type ViewCacheInvoke } from "../cache";

const msg = (i: number, text = `line ${i}`) => ({ id: `m${i}`, role: "assistant", text }) as unknown as Message;
const session = (id: string, n: number, extra: Partial<Session> = {}) => ({ id, title: `Thread ${id}`, project: "p", updated: 1000, messages: Array.from({ length: n }, (_, i) => msg(i)), transcriptLoaded: n > 0, ...extra }) as unknown as Session;
const db = (...sessions: Session[]): Database => ({ ...empty, sessions }) as Database;

let backing: ReturnType<typeof createMemoryViewCacheInvoke>;
const withIdentity = (id: string | null = "install-1"): ViewCacheInvoke => (async (cmd: string, args?: Record<string, unknown>) => {
  if (cmd === "view_cache_identity") { if (id === null) throw "no identity"; return { kind: "local", id }; }
  return backing(cmd, args);
}) as ViewCacheInvoke;
const make = (invoke: ViewCacheInvoke = withIdentity(), events: Array<{ ev: string }> = []) => createLaunchCache({ invoke, debounceMs: 5, emit: e => events.push(e) });

beforeEach(() => { backing = createMemoryViewCacheInvoke(); resetViewCacheRegistryForTests(); });

describe("launch cache", () => {
  it("scope comes from the native identity: local vs satellite differ, missing identity disables", async () => {
    expect(await resolveViewCacheScope(async () => ({ kind: "local", id: "a" }) as never)).toEqual({ scope: desktopScope("a") });
    const sat = await resolveViewCacheScope(async () => ({ kind: "satellite", deviceId: "d", hostId: "h" }) as never);
    expect("scope" in sat && sat.scope.startsWith("companion:")).toBe(true);
    expect(await resolveViewCacheScope(async () => { throw "nope"; })).toHaveProperty("disabled");
    expect(await resolveViewCacheScope((async () => null) as never)).toEqual({ disabled: "identity_missing" });
  });

  it("strips messages from list sessions but keeps titles and order", () => {
    const stripped = stripSessionForList(session("a", 5));
    expect(stripped.messages).toEqual([]);
    expect(stripped.transcriptLoaded).toBe(false);
    expect(stripped.title).toBe("Thread a");
  });

  it("round trip: list written from host state is read back stripped, in order", async () => {
    const one = make();
    await one.start();
    one.observeHost(db(session("b", 3), session("a", 4)), []);
    await one.flush(); one.dispose();
    const two = make();
    const h = await two.start();
    expect(h?.list?.sessions.map(s => s.id)).toEqual(["b", "a"]);
    expect(h?.list?.sessions.every(s => s.messages.length === 0 && s.transcriptLoaded === false)).toBe(true);
    two.dispose();
  });

  it("caps an open thread's transcript at the newest 200 messages and points historyBefore at the oldest kept", async () => {
    const entry = trimThreadForCache(session("a", 450) as never)!;
    expect(entry.messages).toHaveLength(THREAD_MAX_MESSAGES);
    expect(entry.messages[0].id).toBe("m250");
    expect(entry.historyBefore).toBe("m250");
    const one = make(); await one.start();
    one.observeHost(db(session("a", 450)), ["a"]);
    await one.flush(); one.dispose();
    const two = make(); const h = await two.start();
    expect(h?.transcripts.get("a")?.messages).toHaveLength(200);
    two.dispose();
  });

  it("a huge list is chunked under the per-entry limit instead of failing", async () => {
    const big = Array.from({ length: 600 }, (_, i) => session(`s${i}`, 0, { title: "t".repeat(9000) }));
    const chunks = chunkSessions(big);
    expect(chunks.length).toBeGreaterThan(1);
    for (const c of chunks) expect(JSON.stringify(c).length).toBeLessThan(LIST_CHUNK_BYTES + 20000);
    const one = make(); await one.start();
    one.observeHost(db(...big), []); await one.flush(); one.dispose();
    const cache = createViewCache(backing, desktopScope("install-1"));
    expect((await readList(cache))?.sessions).toHaveLength(600);
    expect(await cache.get(listKey())).not.toBeNull();
  });

  it("a thread deleted/absent on the host loses its cache entry", async () => {
    const one = make(); await one.start();
    one.observeHost(db(session("a", 3), session("b", 3)), ["a", "b"]);
    await one.flush();
    const scope = backing.state.scopes.get(desktopScope("install-1"))!;
    expect(scope.has(threadKey("b"))).toBe(true);
    one.observeHost(db(session("a", 3)), ["a"]);
    await one.flush();
    await new Promise(r => setTimeout(r, 10));
    expect(scope.has(threadKey("b"))).toBe(false);
    expect(scope.has(threadKey("a"))).toBe(true);
    one.dispose();
  });

  it("disk transcripts are a view overlay: ignored for host-loaded sessions, never mutating the input, marked stale", () => {
    const entry: ThreadEntry = { id: "a", messages: [msg(0), msg(1)], updated: 1 };
    const held = new Map([["a", entry]]);
    const stripped = stripSessionForList(session("a", 5));
    const [shown] = overlayDiskTranscripts([stripped], held, new WeakMap());
    expect(shown.messages).toHaveLength(2);
    expect((shown as { transcriptStale?: boolean }).transcriptStale).toBe(true);
    expect(stripped.messages).toHaveLength(0);
    const loaded = session("a", 5);
    expect(overlayDiskTranscripts([loaded], held, new WeakMap())[0]).toBe(loaded);
  });

  it("an unavailable cache disables itself once, reads nothing and never throws", async () => {
    backing = createMemoryViewCacheInvoke({ unavailable: true });
    const events: Array<{ ev: string }> = [];
    const c = make(withIdentity(), events);
    expect(await c.start()).toBeNull();
    c.observeHost(db(session("a", 3)), ["a"]);
    await c.flush(); await new Promise(r => setTimeout(r, 20));
    expect(events.filter(e => e.ev === "view_cache.disabled")).toHaveLength(1);
    expect(c.disabled).toBe(true);
    c.dispose();
  });

  it("no identity means no cache", async () => {
    const events: Array<{ ev: string }> = [];
    const c = make(withIdentity(null), events);
    expect(await c.start()).toBeNull();
    expect(events.map(e => e.ev)).toContain("view_cache.disabled");
    c.observeHost(db(session("a", 3)), ["a"]); await c.flush();
    expect(backing.state.scopes.size).toBe(0);
    c.dispose();
  });
});

describe("private threads", () => {
  it("are never written to the list, the thread cache or the recent list", async () => {
    const events: Array<{ ev: string }> = [];
    const one = make(withIdentity(), events);
    await one.start();
    const secret = session("secret", 3, { private: true } as Partial<Session>);
    one.observeHost(db(session("a", 3), secret), ["a", "secret"]);
    await one.flush(); one.dispose();
    const two = make();
    const h = await two.start();
    expect(h?.list?.sessions.map(s => s.id)).toEqual(["a"]);
    expect(h?.transcripts.has("secret")).toBe(false);
    const scope = desktopScope("install-1");
    expect(await backing("view_cache_get", { scope, key: threadKey("secret") })).toBeNull();
    expect(JSON.stringify(await backing("view_cache_get", { scope, key: "ui:recent" }) ?? "")).not.toContain("secret");
    two.dispose();
  });

  it("a thread that turns private drops what was cached for it", async () => {
    const one = make();
    await one.start();
    one.observeHost(db(session("a", 3)), ["a"]);
    await one.flush();
    const scope = desktopScope("install-1");
    expect(await backing("view_cache_get", { scope, key: threadKey("a") })).not.toBeNull();
    one.observeHost(db(session("a", 3, { private: true } as Partial<Session>)), ["a"]);
    await one.flush();
    expect(await backing("view_cache_get", { scope, key: threadKey("a") })).toBeNull();
    one.dispose();
  });

  it("the view cache refuses private content even when written directly", async () => {
    const cache = createViewCache(withIdentity(), desktopScope("install-1"));
    await cache.put("thread:x", { private: true, messages: [1] });
    await cache.put("list:0", { sessions: [{ id: "x", private: true }] });
    expect(await cache.get("thread:x")).toBeNull();
    expect(await cache.get("list:0")).toBeNull();
  });
});
