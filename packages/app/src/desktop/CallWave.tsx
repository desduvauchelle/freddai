import "./CallWave.css";
import { useEffect, useRef } from "react";
import type { CallPhase } from "./callPhase";

/** RGB triples per phase, crossfaded on change. Same hues the status dot has always used. */
const COLORS: Record<CallPhase, [number, number, number]> = {
  listening: [78, 194, 122], working: [78, 194, 122], hearing: [224, 164, 58], justListening: [181, 154, 233],
  speaking: [111, 168, 255], transcribing: [56, 189, 176], starting: [143, 136, 158], paused: [143, 136, 158], error: [194, 59, 74],
};
const FLAT: ReadonlySet<CallPhase> = new Set(["paused", "error"]);
const PAUSED_ALPHA = 0.4;
const STEP_MS = 42;
const ATTACK_MS = 60;
const RELEASE_MS = 200;
const COLOR_MS = 70;

/** Mic level (0..1 RMS-ish) to a visible 0..1 amplitude. Same curve the bars always used. */
export const waveAmplitude = (level: number) => Math.min(1, Math.sqrt(Math.max(0, level)) * 3);

/** Number of bars that fit, always odd so one bar sits on the centre line. */
export function waveBarCount(width: number, barWidth: number, gap: number) {
  const fit = Math.max(1, Math.floor((width + gap) / (barWidth + gap)));
  return fit % 2 === 0 ? Math.max(1, fit - 1) : fit;
}

/** Bell-shaped weight by distance from the centre bar: tallest in the middle, tapering to the edges. */
export function waveEnvelope(distance: number, half: number) {
  if (half <= 0) return 1;
  const x = distance / (half * 0.62);
  return Math.max(0.1, Math.exp(-x * x));
}

/** Target 0..1 height of the bar `distance` from the centre. `heard` is the ripple value that reached it. */
export function waveTarget(phase: CallPhase, heard: number, distance: number, half: number, seconds: number) {
  if (FLAT.has(phase)) return 0;
  const envelope = waveEnvelope(distance, half);
  if (phase === "speaking") {
    // Soft synthetic shimmer: the mic is zeroed while the agent talks.
    const s = Math.sin(seconds * 3.1 - distance * 0.55) * 0.5 + Math.sin(seconds * 5.3 + distance * 0.9) * 0.3 + Math.sin(seconds * 1.7 - distance * 0.3) * 0.2;
    return (0.22 + 0.3 * (0.5 + 0.5 * s)) * envelope;
  }
  // Silent listening: a gentle travelling sine, about 15% of full height, so it never looks dead.
  const breath = 0.15 * (0.5 + 0.5 * Math.sin(seconds * Math.PI - distance * 0.45));
  return Math.min(1, Math.max(heard, 0) * envelope + breath * (0.4 + 0.6 * envelope));
}

/**
 * Mirrored-bar voice waveform on a canvas. The newest mic level enters at the centre bar and ripples out to both sides under a
 * bell envelope; every bar eases (fast attack, slower release) so nothing steps. Colour crossfades by phase. The canvas keeps
 * one fixed size, stops its animation loop when unmounted or settled, and under reduced motion draws one static frame.
 */
export function CallWave({ levels, phase, width = 46, height = 16, barWidth = 3, gap = 2, className }: {
  levels: number[]; phase: CallPhase; width?: number; height?: number; barWidth?: number; gap?: number; className?: string;
}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const live = useRef({ levels, phase });
  live.current = { levels, phase };
  const wake = useRef<() => void>(() => {});
  // A phase or levels change must restart the loop if it had settled.
  useEffect(() => { wake.current(); }, [levels, phase]);

  useEffect(() => {
    const el = canvas.current;
    let ctx: CanvasRenderingContext2D | null = null;
    // jsdom has no canvas; skip drawing there rather than logging "not implemented" on every mount.
    if (typeof navigator !== "undefined" && /jsdom/i.test(navigator.userAgent)) return;
    try { ctx = el?.getContext("2d") ?? null; } catch { ctx = null; }
    if (!el || !ctx) return;
    const context = ctx;
    const dpr = Math.max(1, window.devicePixelRatio || 1);
    el.width = Math.round(width * dpr);
    el.height = Math.round(height * dpr);
    context.setTransform(dpr, 0, 0, dpr, 0, 0);
    const reduced = !!window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    const count = waveBarCount(width, barWidth, gap);
    const half = (count - 1) / 2;
    const span = count * barWidth + (count - 1) * gap;
    const left = (width - span) / 2;
    const minH = Math.min(barWidth, height);
    const heights = new Float32Array(count).fill(0);
    const history = new Float32Array(half + 1).fill(0);
    let rgb: [number, number, number] = [...COLORS[live.current.phase]];
    let alpha = live.current.phase === "paused" ? PAUSED_ALPHA : 1;
    let raf = 0, last = 0, acc = 0, running = false;

    const draw = () => {
      context.clearRect(0, 0, width, height);
      context.fillStyle = `rgba(${Math.round(rgb[0])},${Math.round(rgb[1])},${Math.round(rgb[2])},${alpha})`;
      for (let i = 0; i < count; i++) {
        const h = minH + (height - minH) * heights[i]!;
        const x = left + i * (barWidth + gap), y = (height - h) / 2;
        context.beginPath();
        if (context.roundRect) context.roundRect(x, y, barWidth, h, barWidth / 2); else context.rect(x, y, barWidth, h);
        context.fill();
      }
    };
    const targetColor = () => ({ rgb: COLORS[live.current.phase], alpha: live.current.phase === "paused" ? PAUSED_ALPHA : 1 });

    if (reduced) {
      // One static, gently shaped frame in the phase colour; redrawn only when the phase changes.
      wake.current = () => {
        const { phase: p } = live.current;
        const c = targetColor();
        rgb = [...c.rgb]; alpha = c.alpha;
        for (let i = 0; i < count; i++) heights[i] = FLAT.has(p) ? 0 : 0.55 * waveEnvelope(Math.abs(i - half), half);
        draw();
      };
      wake.current();
      return () => { wake.current = () => {}; };
    }

    const frame = (now: number) => {
      const dt = Math.min(64, last ? now - last : 16);
      last = now;
      const { levels: lv, phase: p } = live.current;
      const seconds = now / 1000;
      // Ripple: every STEP_MS the newest level enters at the centre and everything else moves one bar outward.
      acc += dt;
      while (acc >= STEP_MS) {
        acc -= STEP_MS;
        history.copyWithin(1, 0, history.length - 1);
        const recent = lv.slice(-2);
        history[0] = p === "speaking" || FLAT.has(p) ? 0 : waveAmplitude(Math.max(0, ...recent));
      }
      let moving = false;
      for (let i = 0; i < count; i++) {
        const d = Math.abs(i - half);
        const target = waveTarget(p, history[d]!, d, half, seconds);
        const k = 1 - Math.exp(-dt / (target > heights[i]! ? ATTACK_MS : RELEASE_MS));
        heights[i] = heights[i]! + (target - heights[i]!) * k;
        if (Math.abs(target - heights[i]!) * height > 0.05) moving = true;
      }
      const c = targetColor();
      const kc = 1 - Math.exp(-dt / COLOR_MS);
      for (let j = 0; j < 3; j++) rgb[j] = rgb[j]! + (c.rgb[j]! - rgb[j]!) * kc;
      alpha += (c.alpha - alpha) * kc;
      const colorSettled = Math.abs(alpha - c.alpha) < 0.01 && rgb.every((v, j) => Math.abs(v - c.rgb[j]!) < 1);
      draw();
      // Flat phases settle and stop; live phases breathe, so they keep going until unmount.
      if (FLAT.has(p) && !moving && colorSettled) { running = false; raf = 0; return; }
      raf = requestAnimationFrame(frame);
    };
    wake.current = () => { if (running) return; running = true; last = 0; raf = requestAnimationFrame(frame); };
    wake.current();
    return () => { running = false; wake.current = () => {}; if (raf) cancelAnimationFrame(raf); };
  }, [width, height, barWidth, gap]);

  return <canvas ref={canvas} className={className ? `call-wave ${className}` : "call-wave"} data-phase={phase} role="img" aria-label="Microphone waveform" style={{ width, height }} />;
}
