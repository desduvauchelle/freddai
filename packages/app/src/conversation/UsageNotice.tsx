import { useState } from "react";
import { Info } from "lucide-react";
import "./UsageNotice.css";

/**
 * One compact line above the composer: the last message went out although the agent is below its usage reserve
 * (`ThreadQueue.notice` on the host). It blocks nothing and the host clears it when usage is back. Tap to read it in full.
 */
export function UsageNotice({ text }: { text?: string | null }) {
  const [open, setOpen] = useState(false);
  if (!text) return null;
  return <div className="usage-notice" role="status" aria-live="polite" data-open={open || undefined}>
    <Info size={14} aria-hidden="true"/>
    <button type="button" aria-expanded={open} title={text} onClick={() => setOpen(v => !v)}>{text}</button>
  </div>;
}
