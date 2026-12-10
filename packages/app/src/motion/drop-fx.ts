// Native (Tauri) file drops: cursor position -> composer tilt, drop ripple, and the point attachment chips fly in from.
export interface DropPoint { x: number; y: number }

let pending: { point: DropPoint; expires: number } | null = null;
let claimedThisTick = 0;
type ChipEntry = { from?: DropPoint; delay: number; dropped: boolean };
const seen = new Map<string, ChipEntry | null>();

function reduced(): boolean {
  return typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
}
const dragComposer = () => document.querySelector<HTMLElement>('.chat-composer[data-drop-active="true"]');

/** Tauri reports drop positions in logical points on macOS (CSS px) and physical px elsewhere: pass the scale. */
export function toCssPoint(position: { x: number; y: number } | undefined, scale: number): DropPoint | null {
  return position && scale > 0 && Number.isFinite(position.x) && Number.isFinite(position.y) ? { x: position.x / scale, y: position.y / scale } : null;
}

/** Tilt the drag-target composer up to +-1.5deg toward the pointer. No point, no tilt. */
export function tiltDropComposer(point: DropPoint | null): void {
  const form = dragComposer();
  if (!form) return;
  if (!point || reduced()) { form.style.removeProperty("--tilt"); return; }
  const r = form.getBoundingClientRect();
  const n = Math.max(-1, Math.min(1, (point.x - (r.left + r.width / 2)) / ((r.width / 2) || 1)));
  form.style.setProperty("--tilt", `${(n * 1.5).toFixed(2)}deg`);
}

/** A drop landed: ripple from the drop point (composer centre if unknown) and remember the point for the chips that follow. */
export function noteDrop(point: DropPoint | null): void {
  const form = dragComposer();
  pending = point ? { point, expires: Date.now() + 10_000 } : null;
  if (!form || reduced()) return;
  const r = form.getBoundingClientRect();
  const ring = document.createElement("div");
  ring.className = "composer-drop-ripple";
  ring.setAttribute("aria-hidden", "true");
  ring.style.left = `${point ? point.x - r.left : r.width / 2}px`;
  ring.style.top = `${point ? point.y - r.top : r.height / 2}px`;
  ring.addEventListener("animationend", () => ring.remove(), { once: true });
  form.appendChild(ring);
}

/** Entry plan for a chip mounting now: null when the id was already shown (remounts stay quiet). */
export function claimChipEntry(id: string): ChipEntry | null {
  if (seen.has(id)) return seen.get(id) ?? null; // same-tick repeats (StrictMode double-init) reuse the plan; later remounts get null
  const live = pending && pending.expires > Date.now() ? pending : null;
  const delay = claimedThisTick++ * 40;
  if (claimedThisTick === 1) setTimeout(() => { claimedThisTick = 0; pending = null; }, 0);
  const entry = { from: live?.point, delay, dropped: !!live };
  seen.set(id, entry);
  setTimeout(() => seen.set(id, null), 0);
  return entry;
}

/** Paperclip acknowledgement: toggle the wiggle class for one run. */
export function wigglePaperclip(from: Element): void {
  const btn = from.closest("form")?.querySelector<HTMLElement>(".composer-attach");
  if (!btn || reduced()) return;
  btn.classList.remove("is-wiggling");
  void btn.offsetWidth;
  btn.classList.add("is-wiggling");
  btn.addEventListener("animationend", () => btn.classList.remove("is-wiggling"), { once: true });
}
