/** Scroll to a message in a transcript and pulse it. Shared by the quote blocks; never fights the pin-to-bottom logic. */
export const HIGHLIGHT_CLASS = 'message-highlight';
export const HIGHLIGHT_MS = 1600;
export const MAX_JUMP_PAGES = 10;
/** Dispatched (bubbling) before a programmatic jump so the pin-to-bottom logic lets go. */
export const USER_SCROLL_EVENT = 'freddai:user-scroll';

const timers = new WeakMap<Element, number>();

/** Message ids can contain `:` (`phone:abc`), quotes or backslashes: match by quoted attribute value. */
export function findMessage(root: ParentNode, id: string): HTMLElement | null {
  return root.querySelector<HTMLElement>(`[data-message-id="${id.replace(/["\\]/g, '\\$&')}"]`);
}

const reducedMotion = () => typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;

export function revealMessage(el: HTMLElement) {
  el.dispatchEvent(new CustomEvent(USER_SCROLL_EVENT, { bubbles: true }));
  el.scrollIntoView?.({ block: 'center', behavior: reducedMotion() ? 'auto' : 'smooth' });
  window.clearTimeout(timers.get(el));
  el.classList.add(HIGHLIGHT_CLASS);
  timers.set(el, window.setTimeout(() => { el.classList.remove(HIGHLIGHT_CLASS); timers.delete(el); }, HIGHLIGHT_MS));
}

/** Waits for React to commit and the browser to lay out the page that was just loaded. */
const settleRender = () => new Promise<void>(resolve => { const done = () => setTimeout(resolve, 0); typeof requestAnimationFrame === 'function' ? requestAnimationFrame(done) : done(); });

export type JumpResult = 'found' | 'missing';

/**
 * Reveal `id` inside `root`. When it is not rendered, ask `loadOlder` for more history (it resolves true when a page was
 * added) up to `maxPages` times, re-checking after each render. `onFinding` fires once paging starts.
 */
export async function jumpToMessage(root: ParentNode, id: string, opts: { loadOlder?: () => Promise<boolean>; onFinding?: () => void; maxPages?: number; settle?: () => Promise<void>; alive?: () => boolean } = {}): Promise<JumpResult> {
  const { loadOlder, onFinding, maxPages = MAX_JUMP_PAGES, settle = settleRender, alive = () => true } = opts;
  let el = findMessage(root, id);
  if (el) { revealMessage(el); return 'found'; }
  if (!loadOlder) return 'missing';
  onFinding?.();
  for (let page = 0; page < maxPages; page++) {
    const more = await loadOlder();
    if (!alive()) return 'missing';
    await settle();
    el = findMessage(root, id);
    if (el) { revealMessage(el); return 'found'; }
    if (!more) break;
  }
  return 'missing';
}
