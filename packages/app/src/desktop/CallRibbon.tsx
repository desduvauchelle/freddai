import "./CallRibbon.css";
import { useEffect, useRef } from "react";
import type { CallPhase } from "./callPhase";

type RGB = [number, number, number];

/** Two strand colours per phase (the approved "Ribbon" design): amber you, blue/purple agent, green listening, purple just-listening. */
const PALETTE: Record<CallPhase, [RGB, RGB]> = {
  listening: [[78, 194, 122], [63, 184, 176]],
  working: [[111, 168, 255], [181, 154, 233]], responding: [[111, 168, 255], [181, 154, 233]],
  hearing: [[240, 176, 74], [240, 122, 90]],
  speaking: [[111, 168, 255], [181, 154, 233]],
  justListening: [[181, 154, 233], [140, 120, 220]],
  standby: [[96, 112, 150], [74, 84, 112]],
  transcribing: [[56, 189, 176], [111, 168, 255]],
  starting: [[118, 117, 127], [84, 83, 93]],
  paused: [[118, 117, 127], [84, 83, 93]],
  error: [[229, 72, 77], [194, 59, 74]],
  deliveryIssue: [[229, 72, 77], [194, 59, 74]],
};
/** Light-theme palette (deeper colours; they draw with normal blending and a stronger alpha). Same values as the iOS CallRibbonView light palette. */
const LIGHT: Record<CallPhase, [RGB, RGB]> = {
  listening: [[40, 178, 100], [30, 166, 160]],
  working: [[52, 120, 246], [150, 96, 220]], responding: [[52, 120, 246], [150, 96, 220]],
  hearing: [[236, 150, 24], [234, 96, 66]],
  speaking: [[52, 120, 246], [150, 96, 220]],
  justListening: [[150, 100, 226], [120, 90, 222]],
  standby: [[120, 134, 172], [140, 152, 186]],
  transcribing: [[20, 160, 150], [52, 120, 246]],
  starting: [[142, 142, 150], [160, 160, 168]],
  paused: [[142, 142, 150], [160, 160, 168]],
  error: [[229, 72, 77], [194, 59, 74]],
  deliveryIssue: [[229, 72, 77], [194, 59, 74]],
};
const isLight = () => typeof document !== "undefined" && document.documentElement.dataset.freddaiAppearance === "light";
/** Muted and error draw a flat line instead of strands. */
const FLAT: ReadonlySet<CallPhase> = new Set(["paused", "error", "deliveryIssue"]);
const BANDS = 32;
const WHITE: RGB = [235, 235, 245];
/** Strands: wave count, drift speed, phase offset, colour slot, thickness, twist. */
const STRANDS = [
  { k: 1.2, sp: 0.9, off: 0, c: "c1", th: 1, tw: 1.2 },
  { k: 1.7, sp: -0.7, off: 1.3, c: "c2", th: 0.85, tw: 1.6 },
  { k: 2.2, sp: 1.2, off: 2.6, c: "mix", th: 0.7, tw: 1 },
  { k: 0.8, sp: -0.45, off: 4.1, c: "w", th: 0.55, tw: 1.9 },
] as const;

/** Mic level (0..1 RMS-ish) to a visible 0..1 amplitude. Same curve the bars always used. */
export const ribbonAmplitude = (level: number) => Math.min(1, Math.sqrt(Math.max(0, level)) * 3);

/** Static level per phase for reduced motion (one frame, no animation). */
export const reducedLevel = (phase: CallPhase) => FLAT.has(phase) ? 0 : phase === "hearing" || phase === "justListening" ? 0.55 : phase === "speaking" ? 0.5 : 0.06;

const rgba = (c: RGB, a: number) => `rgba(${c[0] | 0},${c[1] | 0},${c[2] | 0},${a})`;
const mixRgb = (a: RGB, b: RGB): RGB => [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2, (a[2] + b[2]) / 2];

/** Deterministic voice-like envelope: bursts of syllables separated by pauses. Used while the agent speaks (the mic is zeroed then). */
function createVoice() {
  let seed = 7;
  const rnd = () => { seed |= 0; seed = seed + 0x6D2B79F5 | 0; let t = Math.imul(seed ^ seed >>> 15, 1 | seed); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; };
  const rr = (a: number, b: number) => a + (b - a) * rnd();
  const v = { mode: "pause", until: 0, t0: 0, amp: 0, rate: 4, env: 0, depth: 0.5 };
  return (now: number, dt: number) => {
    if (now > v.until) {
      if (v.mode === "burst") { v.mode = "pause"; v.until = now + rr(0.25, 0.6); }
      else { v.mode = "burst"; v.t0 = now; v.until = now + rr(1.6, 3); v.amp = rr(0.6, 1); v.rate = rr(3, 4.6); }
    }
    let target = 0.02;
    if (v.mode === "burst") {
      const x = (now - v.t0) * v.rate;
      const syl = Math.pow(Math.abs(Math.sin(Math.PI * x)), 1.2);
      const swell = 0.55 + 0.45 * Math.pow(Math.sin(now * 1.7 + v.amp * 5), 2);
      target = v.amp * (1 - v.depth + v.depth * syl) * swell;
    }
    v.env += (target - v.env) * Math.min(1, dt * (target > v.env ? 16 : 6));
    return v.env;
  };
}

/**
 * Ribbon voice visual: four translucent gradient strands twist across the full width, swelling with the voice. The mic level drives them
 * while you are heard, a synthetic voice swell while the agent speaks, a slow breath while listening silently, a flat thin line when muted
 * and a flat red line on error. Edges fade out. The canvas fills its (fixed-size) parent, is devicePixelRatio-aware, stops its loop when
 * unmounted or settled and draws one static frame under prefers-reduced-motion.
 */
export function CallRibbon({ levels, phase, scrim = false, className }: { levels: number[]; phase: CallPhase; scrim?: boolean; className?: string }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const live = useRef({ levels, phase });
  live.current = { levels, phase };
  const wake = useRef<() => void>(() => {});
  useEffect(() => { wake.current(); }, [levels, phase]);

  useEffect(() => {
    const el = canvas.current;
    // jsdom has no canvas; skip drawing there rather than logging "not implemented" on every mount.
    if (!el || (typeof navigator !== "undefined" && /jsdom/i.test(navigator.userAgent))) return;
    let g: CanvasRenderingContext2D | null = null;
    try { g = el.getContext("2d"); } catch { g = null; }
    if (!g) return;
    const ctx = g;
    const reduced = !!window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    let w = 0, h = 0;
    const resize = () => {
      const dpr = Math.min(3, Math.max(1, window.devicePixelRatio || 1));
      w = el.clientWidth; h = el.clientHeight;
      el.width = Math.round(w * dpr); el.height = Math.round(h * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      if (reduced) { settle(); draw(); }
    };
    const voice = createVoice();
    const bands = new Float32Array(BANDS);
    const pal = () => (isLight() ? LIGHT : PALETTE)[live.current.phase];
    const target = pal();
    let c1: RGB = [...target[0]], c2: RGB = [...target[1]];
    let level = 0, T = 0, last = 0, raf = 0, running = false;

    const micLevel = () => ribbonAmplitude(Math.max(0, ...live.current.levels.slice(-2)));
    // Per-band targets, shaped differently for your voice (low-weighted), the agent (mid-weighted) and silent listening.
    const bandTargets = (p: CallPhase, lvl: number, t: number, steady: boolean) => {
      const out = new Float32Array(BANDS);
      if (FLAT.has(p)) return out;
      const who = p === "speaking" ? "agent" : p === "hearing" || p === "justListening" ? "user" : null;
      for (let i = 0; i < BANDS; i++) {
        const u = i / (BANDS - 1);
        const shape = who === "agent" ? 0.25 + 0.8 * Math.exp(-Math.pow((u - 0.32) / 0.4, 2)) : 0.22 + 0.85 * Math.exp(-u * 1.7);
        const n = steady ? 0.7 : 0.55 + 0.45 * Math.sin(t * (2.2 + 0.37 * i) + i * 1.7) * Math.sin(t * (1.1 + 0.21 * i) + i);
        out[i] = Math.min(1, who ? lvl * shape * (0.45 + Math.max(0, n)) * 1.15 : lvl * (0.7 + 0.3 * Math.sin(t * 1.3 + i * 0.5)) * 1.1);
      }
      return out;
    };
    const settle = () => {
      const p = live.current.phase;
      [c1, c2] = [[...pal()[0]], [...pal()[1]]] as [RGB, RGB];
      level = reducedLevel(p);
      bands.set(bandTargets(p, level, 0, true));
    };

    // The label box (union of its crossfading lines) in canvas coordinates; null when there is no label.
    // Measured once and cached: layout is read only after the canvas or label resized, or the label's content changed (see `invalidate`).
    let labelCache: ReturnType<typeof measureLabel> | undefined;
    let ro: ResizeObserver | null = null;
    const observedLabel = new Set<Element>();
    const invalidate = () => { labelCache = undefined; };
    const labelBox = () => (labelCache === undefined ? (labelCache = measureLabel()) : labelCache);
    function measureLabel() {
      const label = el!.parentElement?.querySelector(".call-stage-phase");
      if (!label) return null;
      for (const node of [label, ...Array.from(label.children)]) if (!observedLabel.has(node)) { observedLabel.add(node); ro?.observe(node); }
      const box = el!.getBoundingClientRect();
      let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
      for (const kid of Array.from(label.children)) {
        const r = kid.getBoundingClientRect();
        if (r.width < 1 || r.height < 1) continue;
        x0 = Math.min(x0, r.left); x1 = Math.max(x1, r.right); y0 = Math.min(y0, r.top); y1 = Math.max(y1, r.bottom);
      }
      if (x0 === Infinity) return null;
      return { cx: (x0 + x1) / 2 - box.left, cy: (y0 + y1) / 2 - box.top, w: x1 - x0, h: y1 - y0 };
    }
    // Label text, lines or phase changing re-measures on the next draw.
    const mo = typeof MutationObserver !== "undefined" && el.parentElement ? new MutationObserver(invalidate) : null;
    mo?.observe(el.parentElement!, { childList: true, characterData: true, subtree: true });
    // Canvas resize re-fits the bitmap; a label-only resize just re-measures. Reduced motion has no loop, so it redraws its one frame.
    const onResize = (entries?: ResizeObserverEntry[]) => {
      invalidate();
      if (!entries?.length || entries.some(e => e.target === el)) resize();
      else if (reduced) draw();
      if (!reduced && !running) draw();
    };

    const draw = () => {
      const p = live.current.phase;
      ctx.clearRect(0, 0, w, h);
      if (w < 4 || h < 4) return;
      const flat = FLAT.has(p), error = p === "error", light = isLight();
      const cy = h / 2, t = reduced ? 0 : T, L = level, inset = 0, span = w;
      const mixed = mixRgb(c1, c2);
      // Strand offsets can reach 1.4x amp; keep the peaks inside the canvas so nothing is cut off at the top or bottom.
      const amp = flat ? 0 : Math.min(4, h * 0.1) + L * Math.max(0, (h / 2 - 3) / 1.4 - Math.min(4, h * 0.1));
      ctx.globalCompositeOperation = light ? "source-over" : "lighter";
      const boost = (error ? 1.7 : 1) * (light ? 1.35 : 1);
      for (const s of STRANDS) {
        const c = s.c === "mix" ? mixed : s.c === "w" ? (error || light ? c1 : WHITE) : s.c === "c1" ? c1 : c2;
        const top: [number, number][] = [], bot: [number, number][] = [];
        for (let x = inset; x <= w - inset + 0.01; x += 3) {
          const u = span ? (x - inset) / span : 0;
          const win = Math.pow(Math.sin(Math.PI * u), 1.3);
          const bi = Math.abs(u - 0.5) * 2 * (BANDS - 1) * 0.5, i0 = Math.floor(bi), k = bi - i0;
          const sm = bands[Math.min(BANDS - 1, i0)]! + (bands[Math.min(BANDS - 1, i0 + 1)]! - bands[Math.min(BANDS - 1, i0)]!) * ((1 - Math.cos(k * Math.PI)) / 2);
          const local = 0.6 + 0.8 * sm;
          const A = amp * (0.3 + 0.7 * win) * local * (s.th * 0.5 + 0.5);
          const ph = s.k * u * Math.PI * 2 + t * s.sp + s.off;
          const tw = (0.35 + 0.55 * (flat ? 0 : Math.min(1, 0.4 + L * 1.2))) * (1 + 0.5 * Math.sin(u * s.tw * 3 + t * 0.6));
          top.push([x, cy + A * Math.sin(ph)]); bot.push([x, cy + A * Math.sin(ph + tw * 2.2)]);
        }
        const thin = s.c === "w" ? 0.5 : 1;
        const a = Math.min(1, (flat ? 0.16 : 0.38) * boost) * thin;
        const fill = ctx.createLinearGradient(inset, 0, w - inset, 0);
        fill.addColorStop(0, rgba(c, 0)); fill.addColorStop(0.22, rgba(c, a * 0.8)); fill.addColorStop(0.5, rgba(c, a * 1.15)); fill.addColorStop(0.78, rgba(c, a * 0.8)); fill.addColorStop(1, rgba(c, 0));
        ctx.beginPath(); top.forEach((pt, i) => i ? ctx.lineTo(pt[0], pt[1]) : ctx.moveTo(pt[0], pt[1]));
        for (let i = bot.length - 1; i >= 0; i--) ctx.lineTo(bot[i]![0], bot[i]![1]);
        ctx.closePath(); ctx.fillStyle = fill; ctx.fill();
        const edge = ctx.createLinearGradient(inset, 0, w - inset, 0);
        const ea = Math.min(1, flat ? 0.35 * boost : light ? 0.9 : 0.75), em = Math.min(1, flat ? 0.4 * boost : 0.9);
        edge.addColorStop(0, rgba(c, 0)); edge.addColorStop(0.3, rgba(c, ea)); edge.addColorStop(0.5, rgba(c, em)); edge.addColorStop(0.7, rgba(c, ea)); edge.addColorStop(1, rgba(c, 0));
        ctx.lineWidth = 1.1 * (s.c === "w" ? 0.7 : 1); ctx.strokeStyle = edge;
        for (const arr of [top, bot]) { ctx.beginPath(); arr.forEach((pt, i) => i ? ctx.lineTo(pt[0], pt[1]) : ctx.moveTo(pt[0], pt[1])); ctx.stroke(); }
      }
      if (scrim) {
        // Soft elliptical attenuation centred on the label (about 1.3x its width, 2x its height): strands keep drawing but fall off smoothly to a faint trace
        // behind the letters, with no edge anywhere. The flat muted/error line fades into the label the same way.
        const lb = labelBox();
        if (lb) {
          const rx = Math.max(24, lb.w * (flat ? 0.95 : 0.7) + (flat ? 16 : 10)), ry = Math.max(14, lb.h * (flat ? 0.9 : 1.05));
          ctx.save();
          ctx.globalCompositeOperation = "destination-out";
          ctx.translate(lb.cx, lb.cy); ctx.scale(rx, ry);
          const gr = ctx.createRadialGradient(0, 0, 0, 0, 0, 1);
          for (const [o, v] of (flat ? [[0, 1], [0.45, 1], [0.7, 0.55], [0.88, 0.15], [1, 0]] : [[0, 0.9], [0.2, 0.86], [0.4, 0.68], [0.6, 0.4], [0.8, 0.14], [1, 0]]) as [number, number][]) gr.addColorStop(o, `rgba(0,0,0,${v})`);
          ctx.fillStyle = gr; ctx.fillRect(-1, -1, 2, 2);
          ctx.restore();
        }
      }
      ctx.globalCompositeOperation = "source-over";
    };

    if (reduced) {
      wake.current = () => { settle(); draw(); };
      ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(entries => onResize(entries)) : null;
      ro?.observe(el); resize();
      return () => { ro?.disconnect(); mo?.disconnect(); wake.current = () => {}; };
    }

    const frame = (now: number) => {
      const dt = Math.min(0.05, last ? (now - last) / 1000 : 0.016);
      last = now; T += dt;
      const p = live.current.phase;
      const flat = FLAT.has(p);
      // Level target: voice swell while the agent speaks, the mic (over a gentle breath floor) otherwise, nothing when flat.
      const breath = 0.05 + 0.025 * Math.sin(T * 1.7);
      const goal = flat ? 0 : p === "speaking" ? voice(T, dt) : Math.max(breath, micLevel());
      level += (goal - level) * (1 - Math.exp(-dt * (goal > level ? 22 : 8)));
      const bt = bandTargets(p, level, T, false);
      for (let i = 0; i < BANDS; i++) bands[i] = bands[i]! + (bt[i]! - bands[i]!) * (1 - Math.exp(-dt * (bt[i]! > bands[i]! ? 26 : 10)));
      const kc = 1 - Math.exp(-dt * 6);
      let colourMoving = false;
      for (let j = 0; j < 3; j++) {
        c1[j] = c1[j]! + (pal()[0][j]! - c1[j]!) * kc; c2[j] = c2[j]! + (pal()[1][j]! - c2[j]!) * kc;
        if (Math.abs(pal()[0][j]! - c1[j]!) > 0.5 || Math.abs(pal()[1][j]! - c2[j]!) > 0.5) colourMoving = true;
      }
      draw();
      // Flat phases settle and stop; live phases breathe, so they keep going until unmount.
      if (flat && !colourMoving && level < 0.002 && bands.every(b => b < 0.002)) { running = false; raf = 0; return; }
      raf = requestAnimationFrame(frame);
    };
    wake.current = () => { if (running) return; running = true; last = 0; raf = requestAnimationFrame(frame); };
    ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(entries => onResize(entries)) : null;
    ro?.observe(el); resize();
    wake.current();
    return () => { running = false; wake.current = () => {}; ro?.disconnect(); mo?.disconnect(); if (raf) cancelAnimationFrame(raf); };
  }, [scrim]);

  return <canvas ref={canvas} className={className ? `call-ribbon ${className}` : "call-ribbon"} data-phase={phase} role="img" aria-label="Voice ribbon" />;
}
