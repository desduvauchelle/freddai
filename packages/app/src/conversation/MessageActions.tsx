import { useCallback, useEffect, useRef, useState, type ComponentProps, type PointerEvent as ReactPointerEvent, type ReactElement, type ReactNode, type Ref } from 'react';
import { Check, Copy, Quote as QuoteIcon } from 'lucide-react';
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuTrigger } from '@freddai/ui/components/context-menu';
import { Sheet, SheetContent, SheetDescription, SheetTitle } from '@freddai/ui/components/sheet';
import type { Message } from '../desktop/types';
import { isQuotableRole } from './quote';
import './MessageActions.css';

export const LONG_PRESS_MS = 450;
export const LONG_PRESS_SLOP_PX = 10;
const COPY_NOTE_MS = 2000;

/** The primary pointer is a finger (iPhone, iPad, Android webviews): long-press replaces hover and right-click. */
export function useCoarsePointer(): boolean {
  const query = () => typeof window !== 'undefined' && typeof window.matchMedia === 'function' ? window.matchMedia('(pointer: coarse)') : null;
  const [coarse, setCoarse] = useState(() => !!query()?.matches);
  useEffect(() => {
    const list = query();
    if (!list) return;
    const update = () => setCoarse(list.matches);
    update();
    list.addEventListener?.('change', update);
    return () => list.removeEventListener?.('change', update);
  }, []);
  return coarse;
}

function selectedTextIn(el: Element | null): string {
  const selection = typeof window !== 'undefined' ? window.getSelection?.() : null;
  const text = selection?.toString().trim() ?? '';
  return text && el && selection?.anchorNode && el.contains(selection.anchorNode) ? text : '';
}

type FrameProps = Omit<ComponentProps<'article'>, 'ref'> & {
  message: Message;
  /** Without it the message has no hover row, context menu or long-press menu. */
  onQuote?: (message: Message) => void;
  articleRef?: Ref<HTMLElement>;
  children: ReactNode;
};

/** The `<article>` of one chat message plus its Quote / Copy actions: hover row and right-click menu on a mouse, long-press sheet on touch. */
export function MessageFrame({ message, onQuote, articleRef, children, className, ...rest }: FrameProps) {
  const coarse = useCoarsePointer();
  // Optimistic outgoing messages (`delivery` set) have no real id yet and failed ones cannot be quoted.
  const enabled = !!onQuote && isQuotableRole(message.role) && !message.delivery && !!message.text.trim();
  const anyAction = enabled;
  const [note, setNote] = useState<{ ok: boolean; text: string } | null>(null);
  const noteTimer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(noteTimer.current), []);
  const selected = useRef('');

  const copy = useCallback(async () => {
    const text = selected.current || message.text;
    selected.current = '';
    window.clearTimeout(noteTimer.current);
    try {
      if (!navigator.clipboard?.writeText) throw new Error('Clipboard is not available here');
      await navigator.clipboard.writeText(text);
      setNote({ ok: true, text: 'Copied' });
    } catch (error) {
      setNote({ ok: false, text: `Could not copy: ${error instanceof Error ? error.message : String(error)}` });
    }
    noteTimer.current = window.setTimeout(() => setNote(null), COPY_NOTE_MS);
  }, [message.text]);

  // Touch long-press.
  const [sheet, setSheet] = useState(false);
  const press = useRef<{ x: number; y: number; timer: number; stop: () => void } | null>(null);
  const suppressClick = useRef(false);
  const cancelPress = useCallback(() => { press.current?.stop(); press.current = null; }, []);
  useEffect(() => cancelPress, [cancelPress]);
  const touchActions = coarse && anyAction;

  function onPointerDown(e: ReactPointerEvent<HTMLElement>) {
    rest.onPointerDown?.(e);
    if (!touchActions || e.pointerType === 'mouse') return;
    // A second finger (pinch, two-finger scroll) is never a long-press.
    if (!e.isPrimary) { cancelPress(); return; }
    if ((e.target as Element).closest?.('a[href], button, input, textarea, select, summary')) return;
    cancelPress();
    const onScroll = () => cancelPress();
    document.addEventListener('scroll', onScroll, { capture: true, passive: true });
    const timer = window.setTimeout(() => {
      press.current?.stop(); press.current = null;
      selected.current = selectedTextIn(e.currentTarget);
      suppressClick.current = true;
      window.setTimeout(() => { suppressClick.current = false; }, 600);
      setSheet(true);
    }, LONG_PRESS_MS);
    press.current = { x: e.clientX, y: e.clientY, timer, stop: () => { window.clearTimeout(timer); document.removeEventListener('scroll', onScroll, true); } };
  }
  function onPointerMove(e: ReactPointerEvent<HTMLElement>) {
    rest.onPointerMove?.(e);
    const p = press.current;
    if (p && Math.hypot(e.clientX - p.x, e.clientY - p.y) > LONG_PRESS_SLOP_PX) cancelPress();
  }

  const handlers: ComponentProps<'article'> = {
    ...rest,
    onPointerDown,
    onPointerMove,
    onPointerUp: e => { rest.onPointerUp?.(e); cancelPress(); },
    onPointerCancel: e => { rest.onPointerCancel?.(e); cancelPress(); },
    onTouchStart: e => { rest.onTouchStart?.(e); if (e.touches.length > 1) cancelPress(); },
    onClickCapture: e => { rest.onClickCapture?.(e); if (suppressClick.current) { e.preventDefault(); e.stopPropagation(); suppressClick.current = false; } },
    // Android fires `contextmenu` at the end of a long-press: ours already handled it.
    ...(touchActions ? { onContextMenu: e => { rest.onContextMenu?.(e); if (!(e.target as Element).closest?.('a[href]')) e.preventDefault(); } } : {}),
  };
  const article = <article ref={articleRef} data-message-id={message.id} data-message-actions={anyAction ? '' : undefined} data-touch-actions={touchActions ? '' : undefined} className={className} {...handlers}>
    {children}
    {anyAction && !coarse && <div className="message-actions" role="group" aria-label="Message actions">
      {enabled && <button type="button" aria-label="Quote message" title="Quote" onClick={() => onQuote!(message)}><QuoteIcon size={14} aria-hidden="true" /></button>}
      {enabled && <button type="button" aria-label="Copy message" title="Copy" onClick={e => { selected.current = selectedTextIn(e.currentTarget.closest('article')); void copy(); }}>{note?.ok ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}</button>}
    </div>}
    {note && <small className="message-copy-note" role={note.ok ? 'status' : 'alert'}>{note.text}</small>}
  </article>;

  if (coarse) return <>
    {article}
    {anyAction && <Sheet open={sheet} onOpenChange={setSheet}>
      <SheetContent side="bottom" showCloseButton={false} className="message-sheet">
        <SheetTitle className="sr-only">Message actions</SheetTitle>
        <SheetDescription className="sr-only">Quote this message in your reply, or copy its text.</SheetDescription>
        <div className="message-sheet-actions" role="group" aria-label="Message actions">
          {enabled && <button type="button" onClick={() => { setSheet(false); onQuote!(message); }}><QuoteIcon size={18} aria-hidden="true" />Quote</button>}
          {enabled && <button type="button" onClick={() => { setSheet(false); void copy(); }}><Copy size={18} aria-hidden="true" />Copy</button>}
        </div>
      </SheetContent>
    </Sheet>}
  </>;
  return <FineMenu enabled={anyAction} quoteCopy={enabled} article={article} onQuote={() => onQuote?.(message)} onCopy={() => void copy()} remember={text => { selected.current = text; }} />;
}

/** Right-click menu for a mouse. A right-click on a link keeps the browser's own menu (open link, copy link). */
function FineMenu({ enabled, quoteCopy, article, onQuote, onCopy, remember }: { enabled: boolean; quoteCopy: boolean; article: ReactElement<ComponentProps<'article'>>; onQuote: () => void; onCopy: () => void; remember: (text: string) => void }) {
  // Right-click on a link or on an active text selection keeps the browser's own menu (copy link / copy selection).
  const [native, setNative] = useState(false);
  return <ContextMenu>
    <ContextMenuTrigger asChild disabled={!enabled || native}
      onPointerDownCapture={e => { if (e.button === 2 || e.ctrlKey) setNative(!!(e.target as Element).closest?.('a[href]') || !!selectedTextIn(e.currentTarget)); }}
      onContextMenu={e => remember(selectedTextIn(e.currentTarget))}>
      {article}
    </ContextMenuTrigger>
    {enabled && <ContextMenuContent className="thread-context-menu" aria-label="Message actions">
      {quoteCopy && <ContextMenuItem onSelect={onQuote}><QuoteIcon size={14} aria-hidden="true" />Quote</ContextMenuItem>}
      {quoteCopy && <ContextMenuItem onSelect={onCopy}><Copy size={14} aria-hidden="true" />Copy</ContextMenuItem>}
    </ContextMenuContent>}
  </ContextMenu>;
}
