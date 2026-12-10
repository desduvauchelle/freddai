import { useEffect, useState } from "react";
import data from "./soft-avatar.json";
import { SOFT_COLORS, type SoftColor, type SoftShape } from "./soft";
import { prefersReducedMotion, type PixelState } from "./PixelTamias";

type Draw = { r: string; p: number; m: number[]; f: string; s: string; w: number; o: number };
const animations = data.animations as Record<string, Draw[][]>;
const shapes = data.shapes as Record<string, number>;

/** The soft vector avatar (SVG paths from Tamias' export; idle + thinking poses only). Static pose when frozen, under 32px, or with reduced motion. */
export function SoftTamias({ shape = "pip", color = "sky", state = "idle", size = 48, frozen = false, label, className }: {
  shape?: SoftShape; color?: SoftColor; state?: PixelState; size?: number; frozen?: boolean; label?: string; className?: string;
}) {
  const key = state === "think" ? "thinking" : "idle", frames = animations[key];
  const [tick, setTick] = useState(0);
  useEffect(() => {
    setTick(0);
    if (frozen || size < 32 || prefersReducedMotion()) return;
    let n = 0;
    const id = window.setInterval(() => { if (!document.hidden) { n += 1; setTick(n); } }, 1000 / data.fps);
    return () => window.clearInterval(id);
  }, [key, frozen, size]);
  const frame = frames[tick % frames.length], palette = SOFT_COLORS[color];
  const paint = (v: string) => v === "body" ? palette[1] : v === "accent" ? palette[2] : v;
  return <svg width={size} height={size} viewBox="95 65 345 345" role="img" aria-label={label ?? `Soft avatar, ${key}`} className={className}>
    {frame.map((d, i) => <path key={i} d={data.paths[d.p === -1 ? shapes[shape] : d.p]} transform={`matrix(${d.m.join(" ")})`}
      fill={paint(d.f)} stroke={paint(d.s)} strokeWidth={d.w} strokeLinecap="round" strokeLinejoin="round" opacity={d.o} />)}
  </svg>;
}
