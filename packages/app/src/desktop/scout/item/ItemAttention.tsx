import { useState } from "react";
import { Button } from "@freddai/ui/components/button";
import type { Attention } from "../attention";

/** Long reasons collapse to three lines behind "Show more". */
const LONG_DETAIL = 220;

/** The "why this needs you and what to do" banner at the top of the item thread. */
export function ItemAttention({ attention, onAction }: { attention: Attention; onAction: (action: string) => void }) {
  const [open, setOpen] = useState(false);
  const { detail } = attention;
  const long = !!detail && (detail.length > LONG_DETAIL || detail.split("\n").length > 3);
  return (
    <section className="sit-attn" data-testid="item-attention" data-kind={attention.kind} aria-label="Needs you">
      <span className="sit-attn-label">Needs you</span>
      <b className="sit-attn-title">{attention.title}</b>
      {detail && <p className={`sit-attn-detail${long && !open ? " sit-attn-clamp" : ""}`} data-testid="item-attention-detail">{detail}</p>}
      {long && <button type="button" className="sit-link sit-attn-more" aria-expanded={open} onClick={() => setOpen(v => !v)}>{open ? "Show less" : "Show more"}</button>}
      <p className="sit-muted sit-attn-todo">{attention.todo}</p>
      <div className="sit-attn-actions">
        <Button type="button" size="sm" onClick={() => onAction("mark_done")}>Mark done</Button>
        <Button type="button" size="sm" variant="outline" onClick={() => onAction("dismiss")}>Dismiss</Button>
      </div>
    </section>
  );
}
