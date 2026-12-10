import { useEffect, useRef, useState } from "react";
import sheet from "../../../../assets/avatar/tamias_sheet.json";
import { SHEET_URL, furSheetUrl, type Fur } from "./fur";

export type PixelState = "idle" | "think";
type Anim = { row: number; frames: number; fps: number };
const animations = sheet.animations as Record<string, Anim>;

export const prefersReducedMotion = () => typeof window !== "undefined" && !!window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;

/** The sheet URL for a fur: the original straight away, the recoloured object URL once ready. A failed recolour is logged and shows the original. */
export function useFurSheet(fur: Fur): string {
  const [ready, setReady] = useState<{ fur: Fur; url: string } | null>(null);
  useEffect(() => {
    let live = true;
    furSheetUrl(fur).then(url => { if (live) setReady({ fur, url }); }, () => { /* already logged by furSheetUrl */ });
    return () => { live = false; };
  }, [fur]);
  return fur === "rust" ? SHEET_URL : ready?.fur === fur ? ready.url : SHEET_URL;
}

/** CSS background-position stepping over the 48px sprite sheet. Static first frame when `frozen` or the user prefers reduced motion. */
export function PixelTamias({ state = "idle", size = 48, fur = "rust", frozen = false, label, className }: {
  state?: PixelState; size?: number; fur?: Fur; frozen?: boolean; label?: string; className?: string;
}) {
  const px = Math.max(1, size), anim = animations[state] ?? animations.idle;
  const ref = useRef<HTMLDivElement>(null), url = useFurSheet(fur);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const setFrame = (f: number) => { el.style.backgroundPosition = `${-f * px}px ${-anim.row * px}px`; };
    setFrame(0);
    if (frozen || prefersReducedMotion()) return;
    let frame = 0;
    const id = window.setInterval(() => { if (document.hidden) return; frame = (frame + 1) % anim.frames; setFrame(frame); }, 1000 / anim.fps);
    return () => window.clearInterval(id);
  }, [anim, px, frozen]);
  return <div ref={ref} role="img" aria-label={label ?? `Pixel avatar, ${state === "think" ? "thinking" : "resting"}`} className={className}
    style={{ width: px, height: px, backgroundImage: `url(${url})`, backgroundPosition: `0px ${-anim.row * px}px`, backgroundSize: `${px * 8}px auto`, backgroundRepeat: "no-repeat", imageRendering: "pixelated" }} />;
}
