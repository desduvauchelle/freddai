import { useEffect, useRef } from "react";

/**
 * Runs `fn` every `intervalMs` on a non-overlapping setTimeout chain (the next tick is scheduled after `fn` settles).
 * Pauses entirely while `document.hidden`; on becoming visible (or window focus) runs `fn` immediately and resumes.
 * Does not run `fn` on mount unless `opts.immediate` is true.
 */
export function useVisiblePoll(fn: () => unknown, intervalMs: number, opts: { enabled?: boolean; immediate?: boolean } = {}): void {
  const { enabled = true, immediate = false } = opts;
  const latest = useRef(fn);
  latest.current = fn;
  useEffect(() => {
    if (!enabled) return;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const clear = () => { if (timer !== undefined) { clearTimeout(timer); timer = undefined; } };
    const schedule = () => {
      clear();
      if (disposed || document.hidden) return;
      timer = setTimeout(run, intervalMs);
    };
    const run = async () => {
      clear();
      if (disposed || document.hidden) return;
      try { await latest.current(); } catch { /* callers handle their own errors */ }
      schedule();
    };
    const resume = () => { if (!document.hidden) void run(); else clear(); };
    document.addEventListener("visibilitychange", resume);
    window.addEventListener("focus", resume);
    if (immediate) void run(); else schedule();
    return () => {
      disposed = true;
      clear();
      document.removeEventListener("visibilitychange", resume);
      window.removeEventListener("focus", resume);
    };
  }, [intervalMs, enabled, immediate]);
}
