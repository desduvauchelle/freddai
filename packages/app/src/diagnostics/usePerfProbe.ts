import { useEffect, useRef } from "react";
import { startPerfProbeSchedule } from "./perf-probe";

/** Mount once in the desktop app: a single flag-file check, then the probe runs only if the flag exists. */
export function usePerfProbe(context: () => Record<string, unknown>) {
  const ref = useRef(context);
  ref.current = context;
  useEffect(() => startPerfProbeSchedule(() => ref.current()), []);
}
