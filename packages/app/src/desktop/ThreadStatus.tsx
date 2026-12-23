import { useEffect, useRef } from "react";
import { burstSparklesAt } from "../motion/particles";
import { dotClass } from "./interrupted";

export function labelStatus(s: string) {
  return (
    (
      {
        done: "Completed",
        unread: "Unread reply",
        waiting: "Waiting for answer",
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
  const tone = dotClass(status);
  const quiet = tone === "Done" || tone === "Quiet";
  // Quiet dots stay as an invisible spacer so titles align, and are hidden from assistive tech.
  return (
    <span
      ref={ref}
      {...(quiet && !celebrate ? { "aria-hidden": true } : { role: "img", "aria-label": labelStatus(status), title: labelStatus(status) })}
      className={`state-dot state-${tone}${celebrate ? " state-dot-celebrate" : ""}`}
    />
  );
}
