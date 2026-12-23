import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Eye, EyeOff, Maximize2, SlidersHorizontal, Volume2, VolumeX, ZoomIn } from "lucide-react";
import { OfficeVersionPicker } from "./OfficeVersionPicker";

export type OfficeMenuProps = {
  recentOnly: boolean; hidden: number; onToggleRecent: () => void;
  sound?: { on: boolean; onToggle: () => void };
  zoom?: { overview: boolean; onToggle: () => void };
  onFullscreen: () => void;
};

/** One small "Workspace options" button (top-right of the mini card) that opens every office option: a popover on desktop, a bottom sheet on touch (CSS). */
export function OfficeMenu({ recentOnly, hidden, onToggleRecent, sound, zoom, onFullscreen }: OfficeMenuProps) {
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<{ top: number; right: number } | null>(null);
  const btn = useRef<HTMLButtonElement>(null), panel = useRef<HTMLDivElement>(null);
  const close = useCallback(() => { setOpen(false); btn.current?.focus(); }, []);
  useLayoutEffect(() => {
    if (!open || !btn.current) return;
    const r = btn.current.getBoundingClientRect();
    setPos({ top: r.bottom + 6, right: Math.max(8, window.innerWidth - r.right) });
  }, [open]);
  useEffect(() => {
    if (!open) return;
    panel.current?.querySelector<HTMLElement>("button, select")?.focus();
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") { e.stopPropagation(); e.preventDefault(); close(); } };
    const onDown = (e: PointerEvent) => {
      const t = e.target as Node;
      if (panel.current?.contains(t) || btn.current?.contains(t)) return;
      setOpen(false);
    };
    document.addEventListener("keydown", onKey, true);
    document.addEventListener("pointerdown", onDown, true);
    return () => { document.removeEventListener("keydown", onKey, true); document.removeEventListener("pointerdown", onDown, true); };
  }, [open, close]);
  const pick = (fn: () => void, closes = false) => () => { if (closes) { btn.current?.focus(); setOpen(false); } fn(); };
  const Item = ({ icon, children, pressed, onClick }: { icon: ReactNode; children: ReactNode; pressed?: boolean; onClick: () => void }) =>
    <button type="button" role="menuitem" className="office-menu-item" aria-pressed={pressed} onClick={onClick}>{icon}<span>{children}</span></button>;
  // The menu sits inside click-to-expand stages; React bubbles clicks (portal content included) to them, so stop here.
  return <div className="office-menu" data-open={open || undefined} onClick={e => e.stopPropagation()}>
    <button ref={btn} type="button" className="office-menu-btn" aria-label="Workspace options" title="Workspace options" aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(v => !v)}><SlidersHorizontal size={15} aria-hidden="true" /></button>
    {open && createPortal(<>
      <div className="office-menu-backdrop" aria-hidden="true" />
      <div ref={panel} className="office-menu-panel" role="menu" aria-label="Workspace options" style={pos ? { top: pos.top, right: pos.right } : undefined}>
        <Item icon={recentOnly ? <EyeOff size={15} aria-hidden="true" /> : <Eye size={15} aria-hidden="true" />} pressed={!recentOnly} onClick={pick(onToggleRecent)}>
          {recentOnly ? `Show hidden${hidden ? ` (${hidden})` : ""}` : "Hide idle"}
        </Item>
        {sound && <Item icon={sound.on ? <Volume2 size={15} aria-hidden="true" /> : <VolumeX size={15} aria-hidden="true" />} pressed={sound.on} onClick={pick(sound.onToggle)}>{sound.on ? "Sound on" : "Sound off"}</Item>}
        {zoom && <Item icon={<ZoomIn size={15} aria-hidden="true" />} pressed={!zoom.overview} onClick={pick(zoom.onToggle)}>{zoom.overview ? "Zoom in" : "Fit all"}</Item>}
        <label className="office-menu-row"><span>View</span><OfficeVersionPicker onChange={() => setOpen(false)} /></label>
        <Item icon={<Maximize2 size={15} aria-hidden="true" />} onClick={pick(onFullscreen, true)}>Fullscreen</Item>
        <button type="button" className="office-menu-close" onClick={close}>Close</button>
      </div>
    </>, document.body)}
  </div>;
}
