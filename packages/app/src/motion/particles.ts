/* Shared particle effects: one lazily created fixed canvas, one rAF loop that
   stops itself when nothing is alive. No-ops under reduced motion / no DOM. */
type Shape = "rect" | "circle" | "star" | "dot";
interface Particle {
  x: number; y: number; vx: number; vy: number; g: number; drag: number;
  age: number; life: number; fadeAt: number; shape: Shape; w: number; h: number;
  color: string; rot: number; vr: number; tumble: number; vt: number;
}
export interface SparkleOpts { count?: number; colors?: string[]; spread?: number }
export interface ConfettiOpts { count?: number; angle?: number; spread?: number; colors?: string[] }

const SPARKLE_COLORS = ["#82ba91", "#f3f1e9"];
const CONFETTI_COLORS = ["#86a8d4", "#82ba91", "#e6bf5a", "#e1e1e7", "#c23b4a"];

let canvas: HTMLCanvasElement | null = null;
let ctx: CanvasRenderingContext2D | null = null;
let parts: Particle[] = [];
let running = false;
let last = 0;
let dpr = 1;

const rnd = (a: number, b: number): number => a + Math.random() * (b - a);
const pick = (a: string[]): string => a[Math.floor(Math.random() * a.length)] ?? "#ffffff";
const rad = (deg: number): number => (deg * Math.PI) / 180;

function reduced(): boolean {
  return typeof document === "undefined" || (typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches);
}

function resize(): void {
  if (!canvas) return;
  dpr = window.devicePixelRatio || 1;
  canvas.width = window.innerWidth * dpr;
  canvas.height = window.innerHeight * dpr;
}

function ensureCanvas(): CanvasRenderingContext2D | null {
  if (canvas && ctx) return ctx;
  canvas = document.createElement("canvas");
  canvas.setAttribute("aria-hidden", "true");
  canvas.style.cssText = "position:fixed;inset:0;width:100vw;height:100vh;pointer-events:none;z-index:9999";
  document.body.appendChild(canvas);
  ctx = canvas.getContext("2d");
  window.addEventListener("resize", resize);
  resize();
  return ctx;
}

function star(c: CanvasRenderingContext2D, s: number): void {
  c.beginPath();
  for (let i = 0; i < 8; i++) {
    const r = i % 2 ? s * 0.32 : s;
    const a = (i * Math.PI) / 4 - Math.PI / 2;
    c.lineTo(Math.cos(a) * r, Math.sin(a) * r);
  }
  c.closePath();
  c.fill();
}

function tick(now: number): void {
  const c = ctx;
  if (!c || !canvas) { running = false; return; }
  const dt = Math.min(40, now - last) / 1000;
  last = now;
  c.setTransform(dpr, 0, 0, dpr, 0, 0);
  c.clearRect(0, 0, window.innerWidth, window.innerHeight);
  parts = parts.filter((p) => {
    p.age += dt * 1000;
    if (p.age >= p.life) return false;
    const d = Math.pow(p.drag, dt * 60);
    p.vx *= d; p.vy = p.vy * d + p.g * dt; p.x += p.vx * dt; p.y += p.vy * dt;
    p.rot += p.vr * dt; p.tumble += p.vt * dt;
    c.globalAlpha = p.age < p.fadeAt ? 1 : Math.max(0, 1 - (p.age - p.fadeAt) / (p.life - p.fadeAt));
    c.fillStyle = p.color;
    c.setTransform(dpr, 0, 0, dpr, p.x * dpr, p.y * dpr);
    c.rotate(p.rot);
    if (p.shape === "rect") { c.scale(1, Math.cos(p.tumble)); c.fillRect(-p.w / 2, -p.h / 2, p.w, p.h); }
    else if (p.shape === "circle") { c.beginPath(); c.arc(0, 0, p.w / 2, 0, 7); c.fill(); }
    else if (p.shape === "star") star(c, p.w * Math.min(1, p.age / 90) * (1 - (p.age / p.life) * 0.35));
    else { c.beginPath(); c.arc(0, 0, p.w, 0, 7); c.fill(); }
    return true;
  });
  c.globalAlpha = 1;
  if (parts.length) requestAnimationFrame(tick);
  else { running = false; c.setTransform(1, 0, 0, 1, 0, 0); c.clearRect(0, 0, canvas.width, canvas.height); }
}

function add(list: Particle[]): void {
  if (!ensureCanvas()) return;
  parts.push(...list);
  if (!running) { running = true; last = performance.now(); requestAnimationFrame(tick); }
}

export function burstSparkles(x: number, y: number, opts: SparkleOpts = {}): void {
  if (reduced()) return;
  const { count = 5 + Math.floor(Math.random() * 3), colors = SPARKLE_COLORS, spread = 360 } = opts;
  const list: Particle[] = [];
  for (let i = 0; i < count; i++) {
    const a = rad(-90 + (spread >= 360 ? (i / count) * 360 + rnd(-20, 20) : rnd(-spread / 2, spread / 2)));
    const v = rnd(60, 130), isStar = i % 3 !== 2, life = rnd(600, 800);
    list.push({ x, y, vx: Math.cos(a) * v, vy: Math.sin(a) * v, g: 0, drag: 0.93, age: 0, life, fadeAt: life * 0.45,
      shape: isStar ? "star" : "dot", w: isStar ? rnd(3, 4.5) : rnd(0.5, 1), h: 0, color: pick(colors), rot: rnd(0, 0.6), vr: rnd(-2, 2), tumble: 0, vt: 0 });
  }
  add(list);
}

export function burstConfetti(x: number, y: number, opts: ConfettiOpts = {}): void {
  if (reduced()) return;
  const { count = 28, angle = -60, spread = 60, colors = CONFETTI_COLORS } = opts;
  const list: Particle[] = [];
  for (let i = 0; i < count; i++) {
    const a = rad(angle + rnd(-spread / 2, spread / 2)), v = rnd(260, 470), rect = Math.random() < 0.65;
    list.push({ x, y, vx: Math.cos(a) * v, vy: Math.sin(a) * v, g: 900, drag: 0.955, age: 0, life: rnd(1150, 1400), fadeAt: 900,
      shape: rect ? "rect" : "circle", w: rect ? 4 : rnd(3.5, 5), h: 8, color: pick(colors), rot: rnd(0, 6.3), vr: rnd(-9, 9), tumble: rnd(0, 6), vt: rnd(8, 16) });
  }
  add(list);
}

export function burstSparklesAt(el: Element, opts?: SparkleOpts): void {
  const r = el.getBoundingClientRect();
  burstSparkles(r.left + r.width / 2, r.top + r.height / 2, opts);
}

export function burstConfettiAt(el: Element, opts?: ConfettiOpts): void {
  const r = el.getBoundingClientRect();
  burstConfetti(r.right, r.top, opts);
}
