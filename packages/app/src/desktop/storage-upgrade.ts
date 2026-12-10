import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";

export type StorageUpgrade = { phase: string; done: number; total: number; unit: string };

/** The host rejects calls with this text while it imports/migrates storage; that is a state, not a failure. */
export const STORAGE_UPGRADING = "Upgrading storage…";

export function isStorageUpgradingError(error: unknown): boolean {
  return String(error).includes(STORAGE_UPGRADING);
}

/** Prefix of the error the native side returns while automatic host starts are paused after a storage error. */
export const STORAGE_START_PAUSED = "Host start paused after a storage error.";

export function isStorageStartPausedError(error: unknown): boolean {
  return String(error).includes(STORAGE_START_PAUSED);
}

export type StorageStartFailure = { code: string; message: string };

/** "1,234 of 5,000 threads", or "" when the total is unknown. */
export function storageUpgradeProgress(s: Pick<StorageUpgrade, "done" | "total" | "unit">): string {
  return s.total > 0 ? `${s.done.toLocaleString("en-US")} of ${s.total.toLocaleString("en-US")} ${s.unit}` : "";
}

/** Polls the native `storage_upgrade_status` command while the host connection may be pending. */
export function useStorageUpgrade(native: boolean): StorageUpgrade | null {
  const [status, setStatus] = useState<StorageUpgrade | null>(null);
  useEffect(() => {
    if (!native) return;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      try {
        const next = await invoke<StorageUpgrade | null>("storage_upgrade_status");
        if (!disposed) setStatus(current => JSON.stringify(current) === JSON.stringify(next) ? current : next);
      } catch (e) {
        console.error(JSON.stringify({ event: "desktop.storage_upgrade_status_failed", error: String(e) }));
      }
      if (!disposed) timer = setTimeout(poll, 1000);
    };
    void poll();
    return () => { disposed = true; clearTimeout(timer); };
  }, [native]);
  return status;
}

/** The named `storage.*` failure that stopped the host (null when none). Cleared by `retryHostStart`. */
export function useStorageStartFailure(native: boolean): { failure: StorageStartFailure | null; retrying: boolean; retryError: string; retry: () => Promise<void> } {
  const [failure, setFailure] = useState<StorageStartFailure | null>(null);
  const [retrying, setRetrying] = useState(false);
  const [retryError, setRetryError] = useState("");
  useEffect(() => {
    if (!native) return;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      try {
        const next = await invoke<StorageStartFailure | null>("storage_start_failure");
        if (!disposed) setFailure(current => JSON.stringify(current) === JSON.stringify(next) ? current : next);
      } catch (e) {
        console.error(JSON.stringify({ event: "desktop.storage_start_failure_status_failed", error: String(e) }));
      }
      if (!disposed) timer = setTimeout(poll, 1000);
    };
    void poll();
    return () => { disposed = true; clearTimeout(timer); };
  }, [native]);
  async function retry() {
    setRetrying(true);
    setRetryError("");
    console.info(JSON.stringify({ event: "desktop.host_start_retry_clicked", code: failure?.code }));
    try {
      await invoke("retry_host_start");
      setFailure(null);
    } catch (e) {
      console.error(JSON.stringify({ event: "desktop.host_start_retry_failed", error: String(e) }));
      setRetryError(String(e));
      try { setFailure(await invoke<StorageStartFailure | null>("storage_start_failure")); } catch { /* the poll reports it */ }
    } finally {
      setRetrying(false);
    }
  }
  return { failure, retrying, retryError, retry };
}
