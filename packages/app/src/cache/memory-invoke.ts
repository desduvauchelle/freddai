import type { ViewCacheInvoke } from "./view-cache";

export const MEMORY_MAX_ENTRY_BYTES = 4 * 1024 * 1024;
export const MEMORY_MAX_SCOPE_BYTES = 48 * 1024 * 1024;
export const MEMORY_MAX_SCOPE_ENTRIES = 400;

/** In-memory fake of the Rust command contract (same bounds, LRU eviction, typed errors) for vitest. */
export function createMemoryViewCacheInvoke(opts: { unavailable?: boolean } = {}): ViewCacheInvoke & { state: { unavailable: boolean; scopes: Map<string, Map<string, { value: string; bytes: number; access: number }>> } } {
  const state = { unavailable: opts.unavailable ?? false, scopes: new Map<string, Map<string, { value: string; bytes: number; access: number }>>() };
  let tick = 0;
  const enc = new TextEncoder();
  const guard = () => { if (state.unavailable) throw { kind: "unavailable", reason: "device locked" }; };
  const need = (name: string, v: unknown) => { if (typeof v !== "string" || v === "") throw { kind: "invalid", reason: `empty ${name}` }; return v; };
  const invoke = async (cmd: string, args: Record<string, unknown> = {}): Promise<any> => {
    switch (cmd) {
      case "view_cache_get": {
        guard();
        const e = state.scopes.get(need("scope", args.scope))?.get(need("key", args.key));
        if (!e) return null;
        e.access = ++tick;
        return e.value;
      }
      case "view_cache_put": {
        guard();
        const scope = need("scope", args.scope), key = need("key", args.key), value = String(args.value ?? "");
        const bytes = enc.encode(value).length;
        if (bytes > MEMORY_MAX_ENTRY_BYTES) throw { kind: "too_large", bytes, max: MEMORY_MAX_ENTRY_BYTES };
        let m = state.scopes.get(scope);
        if (!m) state.scopes.set(scope, (m = new Map()));
        m.set(key, { value, bytes, access: ++tick });
        const total = () => [...m!.values()].reduce((a, e) => a + e.bytes, 0);
        while (m.size > MEMORY_MAX_SCOPE_ENTRIES || total() > MEMORY_MAX_SCOPE_BYTES) {
          const oldest = [...m.entries()].sort((a, b) => a[1].access - b[1].access)[0];
          m.delete(oldest[0]);
        }
        return null;
      }
      case "view_cache_remove": state.scopes.get(need("scope", args.scope))?.delete(need("key", args.key)); return null;
      case "view_cache_clear_scope": state.scopes.delete(need("scope", args.scope)); return null;
      case "view_cache_clear_all": state.scopes.clear(); return null;
      case "view_cache_retain_scopes": { const keep = new Set(args.keep as string[]); for (const s of [...state.scopes.keys()]) if (!keep.has(s)) state.scopes.delete(s); return null; }
      case "view_cache_stats": {
        const m = state.scopes.get(need("scope", args.scope));
        return { entries: m?.size ?? 0, bytes: m ? [...m.values()].reduce((a, e) => a + e.bytes, 0) : 0 };
      }
      default: throw new Error(`unknown command ${cmd}`);
    }
  };
  return Object.assign(invoke as ViewCacheInvoke, { state });
}
