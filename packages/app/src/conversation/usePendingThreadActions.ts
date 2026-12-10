import { useCallback, useEffect, useRef, useState } from 'react';

export type PendingThreadAction = 'stop' | 'resume';
export const BUSY_STATUSES = ['starting', 'running', 'waiting'] as const;

const isBusy = (status: string | undefined) => status !== undefined && (BUSY_STATUSES as readonly string[]).includes(status);

/** True once the observed status shows the action has taken effect. */
export function pendingActionSettled(action: PendingThreadAction, status: string | undefined): boolean {
  if (action === 'stop') return status !== undefined && !isBusy(status);
  return isBusy(status);
}

type Entry = { action: PendingThreadAction; startedAt: number };

/**
 * Tracks Stop/Resume actions that were dispatched but not yet observed in thread status.
 * Pending clears when polling shows the status changed, or after `timeoutMs` as a safety net.
 */
export function usePendingThreadActions(
  threads: ReadonlyArray<{ id: string; status?: string }>,
  options?: { timeoutMs?: number }
) {
  const timeoutMs = options?.timeoutMs ?? 20000;
  const [pending, setPending] = useState<Record<string, Entry>>({});
  const ref = useRef<Record<string, Entry>>({});
  const timers = useRef<Record<string, ReturnType<typeof setTimeout>>>({});

  const clear = useCallback((id: string) => {
    if (!(id in ref.current)) return;
    const next = { ...ref.current };
    delete next[id];
    ref.current = next;
    clearTimeout(timers.current[id]);
    delete timers.current[id];
    setPending(next);
  }, []);

  const pendingFor = useCallback((id: string): PendingThreadAction | null => pending[id]?.action ?? null, [pending]);

  const run = useCallback(async (id: string, action: PendingThreadAction, fn: () => Promise<void>) => {
    if (ref.current[id]) return;
    const next = { ...ref.current, [id]: { action, startedAt: Date.now() } };
    ref.current = next;
    setPending(next);
    try {
      await fn();
    } catch (err) {
      clear(id);
      throw err;
    }
    // Still pending after success: arm the safety-net timeout (entry may already have settled).
    if (ref.current[id]) {
      clearTimeout(timers.current[id]);
      timers.current[id] = setTimeout(() => clear(id), timeoutMs);
    }
  }, [clear, timeoutMs]);

  useEffect(() => {
    for (const id of Object.keys(ref.current)) {
      const thread = threads.find((t) => t.id === id);
      if (thread && pendingActionSettled(ref.current[id].action, thread.status)) clear(id);
    }
  }, [threads, pending, clear]);

  useEffect(() => () => {
    for (const t of Object.values(timers.current)) clearTimeout(t);
    timers.current = {};
  }, []);

  return { pendingFor, run };
}
