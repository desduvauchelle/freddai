import { useEffect, useState, type ReactNode } from "react";
import { ChevronRight } from "lucide-react";

/**
 * One collapsible block of the project settings form. Native <details> so it is keyboard and screen-reader friendly with no extra
 * dependency; the header shows a one-line summary of the current value so the form can be scanned without opening anything.
 * `forceOpen` (e.g. a field error inside) opens the section and keeps errors from hiding in a collapsed block.
 */
export function ProjectFormSection({ id, title, summary, defaultOpen = false, forceOpen = false, children }: {
  id: string; title: string; summary: string; defaultOpen?: boolean; forceOpen?: boolean; children: ReactNode;
}) {
  const [open, setOpen] = useState(defaultOpen);
  useEffect(() => { if (forceOpen) setOpen(true); }, [forceOpen]);
  return <details className="project-form-section" data-section={id} open={open || forceOpen}
    onToggle={e => { const next = e.currentTarget.open; if (!forceOpen) setOpen(next); }}>
    <summary>
      <ChevronRight size={14} className="project-form-section-chevron" aria-hidden="true" />
      <span className="project-form-section-title">{title}</span>
      <span className="project-form-section-summary">{summary}</span>
    </summary>
    <div className="project-form-section-body">{children}</div>
  </details>;
}

/** First non-empty line of a text, trimmed to fit a one-line summary. */
export function firstLine(text: string | null | undefined, max = 60): string {
  const line = (text ?? "").split("\n").map(l => l.trim()).find(Boolean) ?? "";
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}
