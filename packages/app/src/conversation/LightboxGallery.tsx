import { createContext, useContext, useEffect, useState, useSyncExternalStore, type KeyboardEvent, type ReactNode, type RefObject } from 'react';

/**
 * Keyboard navigation between the image lightboxes of one conversation. Each image registers itself here; while one is open the arrow keys swap
 * which image's dialog is open, in document order. The order is computed at key time, so it follows whatever is on screen.
 * Without a provider nothing is registered and every lightbox behaves exactly as before.
 */
type Item = {
  host: RefObject<HTMLElement | null>;
  title: string;
  /** Registered and able to open (not errored / not a non-image). The open item always counts. */
  enabled: boolean;
  trigger: () => HTMLElement | null;
  openByNav: () => void;
  closeByNav: () => void;
};

const cmp = (a: Item, b: Item) => {
  const x = a.host.current, y = b.host.current;
  if (!x || !y || x === y) return 0;
  return x.compareDocumentPosition(y) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1;
};

class Registry {
  items = new Set<Item>();
  /** The image the user opened on purpose; focus returns to its trigger when the lightbox finally closes. */
  origin: Item | null = null;
  private version = 0;
  private listeners = new Set<() => void>();
  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; };
  getVersion = () => this.version;
  bump() { this.version++; this.listeners.forEach(l => l()); }
  register(item: Item) { this.items.add(item); if (this.origin) this.bump(); return () => { this.items.delete(item); if (this.origin === item) this.origin = null; else if (this.origin) this.bump(); }; }
  ordered() { return [...this.items].filter(i => i.enabled && i.host.current?.isConnected).sort(cmp); }
  position(item: Item) {
    const list = this.ordered();
    const index = list.indexOf(item);
    return index < 0 ? null : { index: index + 1, total: list.length };
  }
  navigate(from: Item, direction: -1 | 1) {
    const list = this.ordered();
    const target = list[list.indexOf(from) + direction];
    if (!target || list.indexOf(from) < 0) return;
    from.closeByNav();
    target.openByNav();
  }
}

const GalleryContext = createContext<Registry | null>(null);
const noSubscribe = () => () => {};
const zero = () => 0;

export function LightboxGallery({ children }: { children: ReactNode }) {
  const [registry] = useState(() => new Registry());
  return <GalleryContext.Provider value={registry}>{children}</GalleryContext.Provider>;
}

export type GalleryBinding = {
  /** Use as the dialog's onOpenChange: records the user's own opens/closes. */
  onOpenChange: (open: boolean) => void;
  /** Spread on DialogContent. */
  contentProps: { onKeyDown?: (event: KeyboardEvent) => void; onCloseAutoFocus?: (event: Event) => void; 'data-gallery-instant'?: 'true' };
  describe: (base: string) => string;
  /** "Image N of M: title" once the dialog has been reached by navigating. */
  announcement: string;
  /** True while this dialog is part of an arrow/button navigation swap (no open or close animation, including the flight). */
  instant: boolean;
  /** Position and step functions for the toolbar; null when there is nothing to navigate (no provider, or a single image). */
  nav: GalleryNav | null;
};

export type GalleryNav = { index: number; total: number; hasPrev: boolean; hasNext: boolean; prev: () => void; next: () => void };

const IGNORED_TARGETS = 'input, textarea, select, [contenteditable=""], [contenteditable="true"], [role="slider"], video, audio';

/** Where focus goes when the trigger is gone (e.g. the thumbnail was replaced by an error message): its link, else the image's host element. Never <body>. */
function focusFallback(item: Item) {
  const host = item.host.current;
  if (!host) return;
  const target = host.querySelector<HTMLElement>('a[href], button') ?? host;
  if (target === host && !host.hasAttribute('tabindex')) { host.tabIndex = -1; host.classList.add('lightbox-host-focus'); }
  target.focus({ preventScroll: true });
}
const focusBack = (origin: Item | null, item: Item) => { const el = origin?.trigger() ?? item.trigger(); if (el?.isConnected) el.focus({ preventScroll: true }); else focusFallback(origin?.host.current?.isConnected ? origin : item); };

/** Connects one image's dialog to the surrounding gallery (a no-op binding when there is none or `enabled` is false). */
export function useGalleryImage({ title, host, trigger, enabled, open, setOpen }: {
  title: string; host: RefObject<HTMLElement | null>; trigger: () => HTMLElement | null; enabled: boolean; open: boolean; setOpen: (open: boolean) => void;
}): GalleryBinding {
  const registry = useContext(GalleryContext);
  useSyncExternalStore(registry?.subscribe ?? noSubscribe, registry?.getVersion ?? zero);
  const [instant, setInstant] = useState(false);
  const [announcement, setAnnouncement] = useState('');
  const [state] = useState(() => ({ byNav: false, closingForNav: false }));
  const [item] = useState<Item>(() => ({
    host, title, enabled, trigger,
    openByNav: () => { state.byNav = true; state.closingForNav = false; setInstant(true); setOpen(true); },
    closeByNav: () => { state.closingForNav = true; setInstant(true); setOpen(false); },
  }));
  item.host = host; item.title = title; item.trigger = trigger; item.enabled = enabled || open;
  useEffect(() => registry?.register(item), [registry, item]);
  const position = open && registry ? registry.position(item) : null;
  const index = position?.index ?? 0;
  useEffect(() => {
    if (open && state.byNav && index) setAnnouncement(`Image ${index} of ${position!.total}: ${title}`);
    if (!open) { setAnnouncement(''); }
  }, [open, index, position?.total, title, state]);
  if (!registry || !enabled) return { onOpenChange: setOpen, contentProps: { onCloseAutoFocus: event => { event.preventDefault(); focusBack(null, item); } }, describe: base => base, announcement: '', instant: false, nav: null };
  return {
    onOpenChange: next => {
      state.byNav = false; state.closingForNav = false;
      setInstant(false);
      if (next) registry.origin = item;
      setOpen(next);
    },
    contentProps: {
      ...(instant ? { 'data-gallery-instant': 'true' as const } : {}),
      onKeyDown: event => {
        if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey || event.nativeEvent.isComposing) return;
        const direction = event.key === 'ArrowLeft' || event.key === 'ArrowUp' ? -1 : event.key === 'ArrowRight' || event.key === 'ArrowDown' ? 1 : 0;
        if (!direction) return;
        if ((event.target as Element | null)?.closest?.(IGNORED_TARGETS)) return;
        // Handled even at either end, so the chat behind the lightbox never scrolls.
        event.preventDefault();
        event.stopPropagation();
        registry.navigate(item, direction);
      },
      onCloseAutoFocus: event => {
        event.preventDefault();
        if (state.closingForNav) return;
        const origin = registry.origin ?? item;
        registry.origin = null;
        focusBack(origin, item);
      },
    },
    describe: base => position && position.total > 1 ? `${base}. Image ${position.index} of ${position.total}. Use arrow keys to move between images.` : base,
    announcement,
    instant,
    nav: position && position.total > 1 ? { index: position.index, total: position.total, hasPrev: position.index > 1, hasNext: position.index < position.total, prev: () => registry.navigate(item, -1), next: () => registry.navigate(item, 1) } : null,
  };
}
