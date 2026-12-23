import { invoke as tauriInvoke } from '@tauri-apps/api/core';
import { clearAllViewCaches, retainViewCacheScopes, type ViewCacheInvoke } from '../cache';
import { dropLegacySnapshotCaches, OUTBOX_SCOPE_KEY } from './companion-cache';
import { DRAFTS_KEY } from './drafts-store';
import { OUTBOX_KEY } from './outbox';
import { forgetCloudPush } from './cloud-push';
import { clearWidgetSnapshot } from './widget-boards';

export const nativeViewCacheInvoke: ViewCacheInvoke = (cmd, args) => tauriInvoke(cmd, args);

/** Every localStorage key one pairing owns: the base key (legacy, unscoped) and `<base>.<scope>`. */
const SCOPED_BASES = [DRAFTS_KEY, OUTBOX_KEY];

/**
 * Forgets everything this device holds about a pairing: encrypted view caches, scoped drafts and outbox, and the old list cache.
 * `scope` is the pairing's `outboxScope` value (null = the unscoped legacy keys). With `keep` the other pairings stay (re-pair);
 * without it every view cache goes (unpair). The engine is reset by the caller (`sync.reset()`).
 */
export async function clearLocalCompanionData(options: { scope?: string | null; invoke?: ViewCacheInvoke; storage?: Storage; keepViewScope?: string } = {}): Promise<void> {
  const storage = options.storage ?? localStorage;
  const invoke = options.invoke ?? nativeViewCacheInvoke;
  dropLegacySnapshotCaches(storage);
  void forgetCloudPush(); // a re-pair or unpair: the old Mac's iCloud subscriptions and pair id go
  const scopes = new Set<string | null>([options.scope ?? null]);
  // Orphans: scoped keys left behind by earlier pairings that never got cleaned.
  const current = options.keepViewScope ? storage.getItem(OUTBOX_SCOPE_KEY) : null;
  try {
    for (let i = 0; i < storage.length; i++) {
      const k = storage.key(i);
      const base = k && SCOPED_BASES.find(b => k.startsWith(`${b}.`));
      if (k && base) { const id = k.slice(base.length + 1); if (id !== current) scopes.add(id); }
    }
    for (const id of scopes) for (const base of SCOPED_BASES) storage.removeItem(id ? `${base}.${id}` : base);
  } catch { /* Storage unavailable: nothing local to clear. */ }
  // The Boards widget keeps a readable copy of the old pairing's boards in the App Group container; it goes with the pairing (no-op off iOS).
  await clearWidgetSnapshot();
  if (options.keepViewScope) await retainViewCacheScopes(invoke, [options.keepViewScope]);
  else await clearAllViewCaches(invoke);
}
