import { useRef, useState } from "react";
import { SCOUT_CHAT_DEFAULT_WIDTH, SCOUT_CHAT_MIN_WIDTH, SCOUT_CHAT_STEP, clampScoutChatWidth, scoutChatMaxWidth } from "../scoutChatWidth";

/** Drag handle on the left edge of the Scout chat panel. Pointer drag and arrow keys; the owner persists the width. */
export function ScoutChatResizer({ width, onChange }: { width: number; onChange: (width: number, persist: boolean) => void }) {
  const drag = useRef<{ pointer: number; x: number; width: number } | null>(null);
  const [active, setActive] = useState(false);
  const vw = () => window.innerWidth;
  const set = (w: number, persist = true) => onChange(clampScoutChatWidth(w, vw()), persist);
  const end = () => { if (drag.current) { drag.current = null; setActive(false); } };
  return <div className="scout-chat-resizer" role="separator" aria-orientation="vertical" aria-label="Resize Scout chat" tabIndex={0} data-active={active || undefined}
    aria-valuemin={SCOUT_CHAT_MIN_WIDTH} aria-valuemax={scoutChatMaxWidth(vw())} aria-valuenow={width}
    onPointerDown={e => {
      if (e.button !== 0) return;
      e.preventDefault();
      drag.current = { pointer: e.pointerId, x: e.clientX, width };
      setActive(true);
      e.currentTarget.setPointerCapture?.(e.pointerId);
    }}
    onPointerMove={e => { const d = drag.current; if (d && d.pointer === e.pointerId) set(d.width + (d.x - e.clientX), false); }}
    onPointerUp={e => { const d = drag.current; if (d && d.pointer === e.pointerId) { set(d.width + (d.x - e.clientX)); end(); e.currentTarget.releasePointerCapture?.(e.pointerId); } }}
    onPointerCancel={end} onLostPointerCapture={end}
    onDoubleClick={() => set(SCOUT_CHAT_DEFAULT_WIDTH)}
    onKeyDown={e => {
      const next = e.key === "ArrowLeft" ? width + SCOUT_CHAT_STEP : e.key === "ArrowRight" ? width - SCOUT_CHAT_STEP : e.key === "Home" ? SCOUT_CHAT_MIN_WIDTH : e.key === "End" ? scoutChatMaxWidth(vw()) : null;
      if (next !== null) { e.preventDefault(); set(next); }
    }} />;
}
