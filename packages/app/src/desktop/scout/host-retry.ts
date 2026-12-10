/**
 * Bounded retry for host-backed Scout loads. The host process is swapped now and then (an update, a restart); for about a
 * second every call then fails with "Freddai host is unavailable". That is transient, so loads retry with backoff instead of
 * showing a final failure. Every retry and the give-up are logged by name; nothing here hides a failure.
 */
import { useEffect, useRef } from "react";
import { isStorageUpgradingError } from "../storage-upgrade";

/** Delays between attempts: 500 ms, 1 s, 2 s, 4 s, 8 s, then give up (6 attempts in total). */
export const HOST_RETRY_DELAYS_MS: readonly number[] = [500, 1_000, 2_000, 4_000, 8_000];

export const hostErrorText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** True for errors that mean "the host is mid-swap or upgrading storage; try again shortly". */
export function isTransientHostError(err: unknown): boolean {
  return hostErrorText(err).toLowerCase().includes("host is unavailable") || isStorageUpgradingError(err);
}

export class HostRetryCancelled extends Error {
  constructor() { super("Host retry cancelled"); this.name = "HostRetryCancelled"; }
}

export interface HostRetryOptions {
  /** Aborting (unmount, a newer load) stops waiting and rejects with HostRetryCancelled. */
  signal?: AbortSignal;
  delays?: readonly number[];
  /** Called before each wait, so the UI can show "Reconnecting…". */
  onRetrying?: (attempt: number, error: unknown) => void;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(new HostRetryCancelled()); return; }
    const onAbort = () => { clearTimeout(t); reject(new HostRetryCancelled()); };
    const t = setTimeout(() => { signal?.removeEventListener("abort", onAbort); resolve(); }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** Runs `fn`; on a transient host error waits and retries per `delays`. Other errors, and the last transient one, are thrown as they are. */
export async function withHostRetry<T>(command: string, fn: () => Promise<T>, opts: HostRetryOptions = {}): Promise<T> {
  const delays = opts.delays ?? HOST_RETRY_DELAYS_MS;
  for (let attempt = 0; ; attempt++) {
    if (opts.signal?.aborted) throw new HostRetryCancelled();
    try {
      return await fn();
    } catch (e) {
      if (e instanceof HostRetryCancelled) throw e;
      if (!isTransientHostError(e)) throw e;
      if (attempt >= delays.length) {
        console.error("scout.host_retry_exhausted", { command, attempts: attempt + 1, error: hostErrorText(e) });
        throw e;
      }
      console.warn("scout.host_retry", { command, attempt: attempt + 1, delayMs: delays[attempt], error: hostErrorText(e) });
      opts.onRetrying?.(attempt + 1, e);
      await sleep(delays[attempt]!, opts.signal);
    }
  }
}

/** When the page becomes visible again (a phone resuming from the background) and `failed` is true, calls `reload`. */
export function useReloadOnResume(failed: boolean, reload: () => void): void {
  const failedRef = useRef(failed);
  failedRef.current = failed;
  const reloadRef = useRef(reload);
  reloadRef.current = reload;
  useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState === "visible" && failedRef.current) {
        console.warn("scout.host_reload_on_resume", {});
        reloadRef.current();
      }
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  }, []);
}
