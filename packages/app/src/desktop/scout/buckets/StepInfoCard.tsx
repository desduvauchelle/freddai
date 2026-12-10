/**
 * Hover/focus info card for a step type. No hover-card primitive exists in the app (the shared Tooltip is plain text), so this is local.
 * `useStepInfo(kind, title)` returns props for the trigger plus the card element (rendered in a portal, so no panel clips it).
 * Opens after 300 ms of mouse hover or at once on keyboard focus. Closes on mouse leave (100 ms grace so the pointer can enter the card),
 * Escape, blur and any pointer down outside the card (so clicking a chip or starting a drag never leaves it open).
 */
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type FocusEvent, type PointerEvent as ReactPointerEvent } from "react";
import { createPortal } from "react-dom";
import type { StepKind } from "../types";
import { STEP_INFO } from "./step-info";
import "./buckets.css";

export const STEP_INFO_OPEN_DELAY = 300;
export const STEP_INFO_CLOSE_GRACE = 100;
const CARD_WIDTH = 280;
const GAP = 6;
const MARGIN = 8;

interface Pos { left: number; top: number }

export function useStepInfo(kind: StepKind, title: string) {
  const info = STEP_INFO[kind];
  const id = `step-info-${useId().replace(/:/g, "")}`;
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<Pos | null>(null);
  const triggerRef = useRef<HTMLElement | null>(null);
  const cardRef = useRef<HTMLDivElement | null>(null);
  const openTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const closeTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const pointerFocus = useRef(false);

  const clearTimers = useCallback(() => { clearTimeout(openTimer.current); clearTimeout(closeTimer.current); }, []);
  const close = useCallback(() => { clearTimers(); setOpen(false); setPos(null); }, [clearTimers]);
  const openSoon = useCallback((delay: number) => {
    clearTimeout(closeTimer.current);
    clearTimeout(openTimer.current);
    openTimer.current = setTimeout(() => setOpen(true), delay);
  }, []);
  const closeSoon = useCallback(() => {
    clearTimeout(openTimer.current);
    clearTimeout(closeTimer.current);
    closeTimer.current = setTimeout(close, STEP_INFO_CLOSE_GRACE);
  }, [close]);
  useEffect(() => clearTimers, [clearTimers]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") close(); };
    const onDown = (e: PointerEvent) => { if (!cardRef.current?.contains(e.target as Node)) close(); };
    document.addEventListener("keydown", onKey);
    document.addEventListener("pointerdown", onDown, true);
    return () => { document.removeEventListener("keydown", onKey); document.removeEventListener("pointerdown", onDown, true); };
  }, [open, close]);

  // Below the trigger; above it when it would run off the bottom. Clamped to the viewport horizontally.
  useLayoutEffect(() => {
    if (!open) return;
    const t = triggerRef.current, c = cardRef.current;
    if (!t || !c) return;
    const r = t.getBoundingClientRect();
    const w = Math.min(CARD_WIDTH, window.innerWidth - 2 * MARGIN);
    const h = c.offsetHeight;
    const left = Math.max(MARGIN, Math.min(r.left, window.innerWidth - w - MARGIN));
    let top = r.bottom + GAP;
    if (top + h > window.innerHeight - MARGIN && r.top - GAP - h >= MARGIN) top = r.top - GAP - h;
    setPos({ left, top });
  }, [open]);

  const triggerProps = {
    ref: (el: HTMLElement | null) => { triggerRef.current = el; },
    onPointerEnter: (e: ReactPointerEvent) => { if (e.pointerType !== "touch") openSoon(STEP_INFO_OPEN_DELAY); },
    onPointerLeave: () => closeSoon(),
    onPointerDown: () => { pointerFocus.current = true; close(); },
    onFocus: (_e: FocusEvent) => { if (pointerFocus.current) { pointerFocus.current = false; return; } clearTimers(); setOpen(true); },
    onBlur: () => { pointerFocus.current = false; close(); },
    ...(open ? { "aria-describedby": id } : {}),
  };

  const card = open ? createPortal(
    <div ref={cardRef} id={id} className="bk-info" data-testid="step-info-card" style={{ left: pos?.left ?? 0, top: pos?.top ?? 0, visibility: pos ? "visible" : "hidden" }}
      onPointerEnter={() => clearTimeout(closeTimer.current)} onPointerLeave={() => closeSoon()}>
      <p className="bk-info-title">{title}</p>
      <p className="bk-info-line">{info.what}</p>
      <p className="bk-info-line">{info.where}</p>
      {info.note && <p className="bk-info-line">{info.note}</p>}
    </div>,
    document.body,
  ) : null;

  return { triggerProps, card };
}
