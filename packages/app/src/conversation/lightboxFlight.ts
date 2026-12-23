import { useCallback, useEffect, useRef } from 'react';

/**
 * "Flight" animation for image lightboxes: the lightbox image grows out of the thumbnail it was opened from and shrinks back into it on close
 * (a FLIP transform run with the Web Animations API on the lightbox <img>). The backdrop and toolbar fades are CSS (InlineMedia.css), keyed off the
 * same durations; this module only owns the image.
 */
export type Rect = { left: number; top: number; width: number; height: number };

export const FLIGHT_OPEN_MS = 280;
export const FLIGHT_CLOSE_MS = 220;
export const FLIGHT_EASING = 'cubic-bezier(.2,.8,.2,1)';
export const REDUCED_MS = 100;
export const FADE_OUT_MS = 150;

/** Transform that makes an element laid out at `to` look like it sits at `from` (transform-origin: top left). Uniform scale, centred, so a thumbnail with a different aspect ratio never distorts the image. */
export function computeFlip(from: Rect, to: Rect) {
  const scale = Math.min(from.width / to.width, from.height / to.height);
  const x = from.left + (from.width - to.width * scale) / 2 - to.left;
  const y = from.top + (from.height - to.height * scale) / 2 - to.top;
  return { x, y, scale, transform: `translate(${x}px, ${y}px) scale(${scale})` };
}

export const prefersReducedMotion = () => typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

const toRect = (r: DOMRect | Rect): Rect => ({ left: r.left, top: r.top, width: r.width, height: r.height });
export const hasSize = (r: Rect | null | undefined): r is Rect => !!r && r.width > 0 && r.height > 0;
export const readRect = (el: Element | null | undefined): Rect | null => { if (!el || !el.isConnected) return null; const r = toRect(el.getBoundingClientRect()); return hasSize(r) ? r : null; };
/** At least part of the rect is inside the window. */
export const inViewport = (r: Rect) => r.left < window.innerWidth && r.top < window.innerHeight && r.left + r.width > 0 && r.top + r.height > 0;

/** Calls `ready` once the image has dimensions (immediately if already decoded); `failed` if it errors first. Returns a canceller. */
function whenReady(img: HTMLImageElement, ready: () => void, failed: () => void) {
  if (img.complete && img.naturalWidth > 0) { ready(); return () => {}; }
  const onLoad = () => { off(); ready(); };
  const onError = () => { off(); failed(); };
  const off = () => { img.removeEventListener('load', onLoad); img.removeEventListener('error', onError); };
  img.addEventListener('load', onLoad);
  img.addEventListener('error', onError);
  return off;
}

const animate = (el: Element, keyframes: Keyframe[], options: KeyframeAnimationOptions): Animation | null =>
  typeof (el as HTMLElement).animate === 'function' ? el.animate(keyframes, options) : null;
const finished = (a: Animation | null) => a?.finished ?? Promise.resolve();

export function useLightboxFlight({ getThumb, instant = false }: {
  /** The thumbnail <img> currently representing this lightbox's image (null when it has none). */
  getThumb: () => Element | null;
  /** True when the lightbox was reached by arrow navigation: no flight. */
  instant?: boolean;
}) {
  const fromRect = useRef<Rect | null>(null);
  const node = useRef<HTMLImageElement | null>(null);
  const teardown = useRef<() => void>(() => {});
  const closing = useRef(false);
  const failedImage = useRef(false);
  const latest = useRef({ getThumb, instant });
  latest.current = { getThumb, instant };

  /** Call at click time, before the dialog opens: remembers where the thumbnail is on screen right now. */
  const capture = useCallback(() => { fromRect.current = readRect(latest.current.getThumb()); }, []);

  /** Ref for the lightbox <img>. Hides it until the flight can start, then starts it. */
  const imgRef = useCallback((img: HTMLImageElement | null) => {
    teardown.current(); teardown.current = () => {};
    node.current = img; closing.current = false; failedImage.current = false;
    if (!img) return;
    const from = fromRect.current;
    fromRect.current = null;
    if (latest.current.instant || !from) return; // Arrow navigation, or nothing to fly from: show the image as is.
    const reduced = prefersReducedMotion();
    img.style.opacity = '0';
    img.style.transformOrigin = 'top left';
    let running: Animation | null = null;
    const reveal = () => { img.style.opacity = ''; };
    const cancelWait = whenReady(img, () => {
      if (reduced) { running = animate(img, [{ opacity: 0 }, { opacity: 1 }], { duration: REDUCED_MS, easing: 'linear', fill: 'backwards' }); reveal(); return; }
      const to = readRect(img);
      if (!to) { reveal(); return; }
      running = animate(img, [{ transform: computeFlip(from, to).transform }, { transform: 'none' }], { duration: FLIGHT_OPEN_MS, easing: FLIGHT_EASING, fill: 'backwards' });
      reveal();
    }, () => { failedImage.current = true; reveal(); });
    teardown.current = () => { cancelWait(); running?.cancel(); reveal(); };
  }, []);

  /** Image failed while flying (or before): drop the animation so the error state shows. */
  const onImageError = useCallback(() => { failedImage.current = true; teardown.current(); teardown.current = () => {}; }, []);

  /**
   * Intercepts a close: flies the image back to the thumbnail it belongs to (fade + scale out when that thumbnail is gone or off screen,
   * a short fade under reduced motion), then calls `commit`. Without an image or without the Web Animations API it commits immediately.
   */
  const requestClose = useCallback((commit: () => void) => {
    if (closing.current) return;
    const img = node.current;
    if (!img || !img.isConnected || failedImage.current || typeof img.animate !== 'function') { commit(); return; }
    teardown.current(); teardown.current = () => {};
    closing.current = true;
    const reduced = prefersReducedMotion();
    const target = readRect(latest.current.getThumb());
    const anims: (Animation | null)[] = [];
    let ms: number;
    if (reduced) {
      ms = REDUCED_MS;
      img.style.transformOrigin = 'center';
      anims.push(animate(img, [{ opacity: 1 }, { opacity: 0 }], { duration: ms, easing: 'linear', fill: 'forwards' }));
    } else if (target && inViewport(target) && hasSize(readRect(img))) {
      ms = FLIGHT_CLOSE_MS;
      img.style.transformOrigin = 'top left';
      anims.push(animate(img, [{ transform: 'none' }, { transform: computeFlip(target, readRect(img)!).transform }], { duration: ms, easing: FLIGHT_EASING, fill: 'forwards' }));
    } else {
      ms = FADE_OUT_MS;
      img.style.transformOrigin = 'center'; // scale(.96) about the top-left corner would drift the image
      anims.push(animate(img, [{ opacity: 1, transform: 'none' }, { opacity: 0, transform: 'scale(.96)' }], { duration: ms, easing: 'ease-out', fill: 'forwards' }));
    }
    const root = img.closest('[data-slot="dialog-content"]');
    root?.querySelectorAll('[data-flight-backdrop], [data-flight-chrome]').forEach(el =>
      anims.push(animate(el, [{ opacity: 1 }, { opacity: 0 }], { duration: el.hasAttribute('data-flight-chrome') ? Math.min(ms, 120) : ms, easing: 'linear', fill: 'forwards' })));
    let done = false;
    const finish = () => { if (done) return; done = true; clearTimeout(timer); closing.current = false; commit(); };
    // The animation's own `finished` is authoritative; the timer only guards against it never settling (e.g. a hidden tab).
    const timer = setTimeout(finish, ms + 250);
    void Promise.allSettled(anims.map(finished)).then(finish);
  }, []);

  useEffect(() => () => { teardown.current(); }, []);
  return { capture, imgRef, onImageError, requestClose };
}

export type LightboxFlight = ReturnType<typeof useLightboxFlight>;
