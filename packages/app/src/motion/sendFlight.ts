import { burstConfetti, burstConfettiAt } from "./particles";

/* Send choreography: squash the send button, stash the composer rect, let the next user bubble that mounts fly from it.
   The rect is consumed once (and expires) so later rows from the agent never fly. */
const POP = "cubic-bezier(.34, 1.56, .64, 1)";
const EXPO = "cubic-bezier(.16, 1, .3, 1)";
const TTL_MS = 2000;
let lastSendFromRect: { rect: DOMRect; at: number } | null = null;

const reducedMotion = (): boolean => typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;

/** Bottom safe-area inset in px (0 where unsupported, e.g. jsdom or desktop). */
function safeBottom(): number {
  if (typeof document === "undefined" || !document.body) return 0;
  const probe = document.createElement("div");
  probe.style.cssText = "position:fixed;visibility:hidden;pointer-events:none;padding-bottom:env(safe-area-inset-bottom, 0px)";
  document.body.appendChild(probe);
  const inset = parseFloat(getComputedStyle(probe).paddingBottom) || 0;
  probe.remove();
  return inset;
}

/** Where the composer would be when it is native (no textarea in the DOM): bottom-centre, 70% wide, 44px tall, 12px above the safe area. */
export function syntheticComposerRect(): DOMRect {
  const width = window.innerWidth * 0.7, height = 44;
  const left = (window.innerWidth - width) / 2, top = window.innerHeight - safeBottom() - 12 - height;
  return { left, top, width, height, right: left + width, bottom: top + height, x: left, y: top, toJSON() { return this; } } as DOMRect;
}

/** Call synchronously in the send handler, before the draft clears. `voice` pops confetti from the send button (or the bottom-right corner when the composer is native). */
export function noteSend(hint: Element | null | undefined, opts: { voice?: boolean } = {}): void {
  const form = hint?.closest("form");
  const textarea = form?.querySelector("textarea") ?? hint;
  const button = form?.querySelector<HTMLElement>(".chat-send") ?? null;
  const synthetic = !textarea && typeof window !== "undefined";
  const rect = synthetic ? syntheticComposerRect() : textarea?.getBoundingClientRect();
  lastSendFromRect = rect && rect.width > 0 && rect.height > 0 ? { rect, at: Date.now() } : null;
  if (reducedMotion()) return;
  button?.animate?.([{ transform: "scale(.96)" }, { transform: "scale(1)" }], { duration: 260, easing: POP });
  if (opts.voice && button) burstConfettiAt(button);
  else if (opts.voice && synthetic) burstConfetti(window.innerWidth - 32, window.innerHeight - safeBottom() - 12 - 22);
  if (form) { form.setAttribute("data-sent", ""); setTimeout(() => form.removeAttribute("data-sent"), 160); }
}

/** Stable ref callback for user-message rows: if a send rect is pending, FLIP this row from it (reduced motion: fade). */
export function flyInFromSend(el: HTMLElement | null): void {
  if (!el) return;
  const pending = lastSendFromRect; lastSendFromRect = null;
  if (!pending || Date.now() - pending.at > TTL_MS || typeof el.animate !== "function") return;
  if (reducedMotion()) { el.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 120 }); return; }
  const to = el.getBoundingClientRect(), from = pending.rect;
  const dx = from.left + from.width / 2 - (to.left + to.width / 2), dy = from.top + from.height / 2 - (to.top + to.height / 2);
  el.style.animation = "none";
  el.animate([
    { transform: `translate(${dx}px, ${dy}px) scale(.98) rotate(3deg)`, opacity: 0.6 },
    { transform: "none", opacity: 1 },
  ], { duration: 420, easing: EXPO, fill: "backwards" });
}
