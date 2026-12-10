import { useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import { MessageMarkdown } from "../../conversation/MessageMarkdown";

/**
 * A thread's result rendered with the chat transcript's markdown renderer, clamped to `lines` lines.
 * The toggle appears only when the text really overflows; styles live in commander.css (`.commander-wresult`).
 */
export function ResultMarkdown({ markdown, lines = 6, className = "commander-wresult", moreClassName = "commander-link commander-more", more = "Show more", less = "Show less" }: {
  markdown: string; lines?: number; className?: string; moreClassName?: string; more?: string; less?: string;
}) {
  const [open, setOpen] = useState(false), [overflows, setOverflows] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || open) return;
    const measure = () => setOverflows(el.scrollHeight > el.clientHeight + 1);
    measure();
    void document.fonts?.ready.then(measure);
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure); ro.observe(el);
    return () => ro.disconnect();
  }, [markdown, open, lines]);
  return <div className={className}>
    <div ref={ref} className={`${className}-body`} data-clamped={!open ? "" : undefined} style={{ "--wlines": lines } as CSSProperties}><MessageMarkdown text={markdown} /></div>
    {(overflows || open) && <button type="button" className={moreClassName} aria-expanded={open} onClick={() => setOpen(v => !v)}>{open ? less : more}</button>}
  </div>;
}
