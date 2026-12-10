import { useCallback, useEffect, useRef } from "react";

export const TYPED_COMMIT_DELAY_MS = 800;

/** Auto-save for a typed field: `change(v)` commits `v` once typing pauses; `blur(v)` commits now. The latest `commit` is always the one called. Pending timers are cleared on unmount. */
export function useTypedCommit(commit: (value: string) => void, delayMs = TYPED_COMMIT_DELAY_MS) {
  const latest = useRef(commit);
  latest.current = commit;
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const change = useCallback((value: string) => { clearTimeout(timer.current); timer.current = setTimeout(() => latest.current(value), delayMs); }, [delayMs]);
  const blur = useCallback((value: string) => { clearTimeout(timer.current); latest.current(value); }, []);
  const cancel = useCallback(() => clearTimeout(timer.current), []);
  return { change, blur, cancel };
}
