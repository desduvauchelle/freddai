import { useEffect, useRef } from "react";
import { burstSparklesAt } from "../motion/particles";
import { dotClass } from "./interrupted";

export function labelStatus(s: string) {
  return (
    (
      {
        done: "Completed",
        unread: "Unread reply",
        waiting: "Needs you",
        failed: "Failed",
        interrupted: "Interrupted",
        running: "Running",
        starting: "Starting",
        sending: "Sending…",
        queued: "Queued",
      } as Record<string, string>
    )[s] || s
  );
}
export function Dot({ status, celebrate = false }: { status: string; celebrate?: boolean }) {
  const ref = useRef<HTMLSpanElement>(null);
  useEffect(() => { if (celebrate && ref.current) burstSparklesAt(ref.current); }, [celebrate]);
  return (
    <span
      ref={ref}
      role="img"
      aria-label={labelStatus(status)}
      title={labelStatus(status)}
      className={`state-dot state-${dotClass(status === "sending" ? "starting" : status)}${celebrate ? " state-dot-celebrate" : ""}`}
    />
  );
}
