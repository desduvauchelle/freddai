import { useEffect, useRef } from 'react';

/** Update-card dismissals used to live in this device's localStorage (`freddai.chief.dismissed.<card id>` = '1').
 * They now live on the host (`Session.dismissed_callbacks`), shared by every paired device. The legacy keys are never
 * deleted (more than one Master Chief thread may exist); a per-thread marker records that they were sent. */
export const LEGACY_DISMISSED_PREFIX = 'freddai.chief.dismissed.';
export const DISMISSAL_MIGRATED_PREFIX = 'freddai.chief.dismissedMigrated.';

type Store = Pick<Storage, 'getItem' | 'setItem' | 'key' | 'length'>;
type Log = (event: string, detail?: unknown) => void;

function defaultStorage(): Store | undefined {
  try { return typeof localStorage === 'undefined' ? undefined : localStorage; } catch { return undefined; }
}

/** True when this device's legacy key hides the card. Never throws; an unreadable store logs and counts as not dismissed. */
export function legacyDismissed(id: string, storage: Store | undefined = defaultStorage()): boolean {
  if (!storage) return false;
  try { return storage.getItem(LEGACY_DISMISSED_PREFIX + id) === '1'; }
  catch (error) { console.warn('chief.dismissal_read_failed', error); return false; }
}

/** Card ids with a legacy '1' on this device. */
export function legacyDismissedIds(storage: Store | undefined = defaultStorage()): string[] {
  if (!storage) return [];
  const ids: string[] = [];
  try {
    for (let i = 0; i < storage.length; i++) {
      const key = storage.key(i);
      if (key?.startsWith(LEGACY_DISMISSED_PREFIX) && storage.getItem(key) === '1') ids.push(key.slice(LEGACY_DISMISSED_PREFIX.length));
    }
  } catch (error) { console.warn('chief.dismissal_read_failed', error); }
  return ids.filter(Boolean);
}

const running = new Set<string>();

/** Sends this device's legacy dismissals for `threadId` to the host once. The marker is set only after the host accepted them;
 * on failure everything stays in place and the next mount retries. Concurrent calls for one thread share one attempt. */
export async function migrateLegacyDismissals(input: {
  threadId: string; alreadyDismissed?: readonly string[]; send: (ids: string[]) => Promise<void>;
  storage?: Store; log?: Log; warn?: Log;
}): Promise<'skipped' | 'none' | 'migrated' | 'failed'> {
  const storage = input.storage ?? defaultStorage();
  const log = input.log ?? ((event, detail) => console.info(event, detail));
  const warn = input.warn ?? ((event, detail) => console.warn(event, detail));
  if (!storage) return 'skipped';
  const marker = DISMISSAL_MIGRATED_PREFIX + input.threadId;
  try { if (storage.getItem(marker)) return 'skipped'; } catch (error) { warn('chief.dismissal_migration_failed', { thread: input.threadId, error: String(error) }); return 'failed'; }
  if (running.has(input.threadId)) return 'skipped';
  running.add(input.threadId);
  try {
    const known = new Set(input.alreadyDismissed ?? []);
    const ids = legacyDismissedIds(storage).filter(id => !known.has(id));
    if (ids.length) await input.send(ids);
    storage.setItem(marker, '1');
    if (ids.length) log('chief.dismissal_migrated', { thread: input.threadId, count: ids.length });
    return ids.length ? 'migrated' : 'none';
  } catch (error) {
    warn('chief.dismissal_migration_failed', { thread: input.threadId, error: String(error) });
    return 'failed';
  } finally {
    running.delete(input.threadId);
  }
}

/** Runs the legacy-dismissal migration when a Master Chief thread is shown and the host can store dismissals. */
export function useDismissalMigration(threadId: string | undefined, masterChief: boolean | undefined, dismissed: readonly string[] | undefined, send: ((ids: string[]) => Promise<void>) | undefined) {
  const latest = useRef({ dismissed, send });
  latest.current = { dismissed, send };
  const canSend = !!send;
  useEffect(() => {
    if (!masterChief || !threadId || !canSend) return;
    void migrateLegacyDismissals({ threadId, alreadyDismissed: latest.current.dismissed, send: ids => latest.current.send!(ids) });
  }, [masterChief, threadId, canSend]);
}
