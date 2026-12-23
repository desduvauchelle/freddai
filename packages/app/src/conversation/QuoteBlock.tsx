import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { ChevronDown, X } from 'lucide-react';
import type { FetchOriginal, Quote } from './quote';
import { cleanExcerpt, quoteAuthorLabel } from './quote';
import { stripVoiceCall } from './voiceCallMarkup';
import './QuoteBlock.css';

/** Dispatched (bubbling) before a quote changes the layout so the pin-to-bottom logic lets go. */
export const USER_SCROLL_EVENT = 'freddai:user-scroll';

type Remote = { status: 'idle' | 'loading' | 'missing' | 'error' } | { status: 'found'; text: string };

/** Nearest ancestor that actually scrolls vertically. */
function scrollParent(el: HTMLElement): HTMLElement | null {
  for (let node = el.parentElement; node; node = node.parentElement) {
    const overflow = getComputedStyle(node).overflowY;
    if ((overflow === 'auto' || overflow === 'scroll') && node.scrollHeight > node.clientHeight) return node;
  }
  return null;
}

/**
 * The one quote a reply shows: a quiet single line (author + excerpt + chevron). Tapping expands the full original inline; it never navigates.
 * Full text comes from `loaded` (the original is in the transcript), else `load` (host fetch, cached by the transcript), else the excerpt stays.
 * The button keeps its place on screen across every size change (expand, collapse, async text arriving).
 */
export function QuoteBlock({ quote, agentName, loaded, load, onAnchor }: { quote: Quote; agentName?: string; loaded?: string; load?: FetchOriginal; onAnchor?: () => void }) {
  const label = quoteAuthorLabel(quote.author, agentName);
  const regionId = useId();
  const button = useRef<HTMLButtonElement>(null);
  const anchor = useRef<number | null>(null);
  const alive = useRef(true);
  const [expanded, setExpanded] = useState(false);
  const [remote, setRemote] = useState<Remote>({ status: 'idle' });
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);

  /** Remember where the button is and tell the host to stop pinning to the bottom; the layout effect below restores the position. */
  const mark = () => {
    const el = button.current;
    if (!el) return;
    anchor.current = el.getBoundingClientRect().top;
    el.dispatchEvent(new CustomEvent(USER_SCROLL_EVENT, { bubbles: true }));
    onAnchor?.();
  };
  useLayoutEffect(() => {
    const el = button.current;
    if (anchor.current === null || !el) return;
    const delta = el.getBoundingClientRect().top - anchor.current;
    anchor.current = null;
    if (Math.abs(delta) < 0.5) return;
    const scroller = scrollParent(el);
    if (scroller) scroller.scrollTop += delta;
  });

  const fetchOriginal = () => {
    if (!load) return;
    setRemote({ status: 'loading' });
    load(quote.id).then(
      result => { if (!alive.current) return; mark(); setRemote(result.found ? { status: 'found', text: stripVoiceCall(result.text).text } : { status: 'missing' }); },
      () => { if (!alive.current) return; mark(); setRemote({ status: 'error' }); },
    );
  };
  const toggle = () => {
    mark();
    const next = !expanded;
    setExpanded(next);
    if (next && loaded === undefined && (remote.status === 'idle' || remote.status === 'error')) fetchOriginal();
  };

  const excerpt = cleanExcerpt(quote.excerpt);
  const full = loaded !== undefined ? stripVoiceCall(loaded).text : remote.status === 'found' ? remote.text : null;
  const note = full !== null ? null
    : remote.status === 'loading' ? 'Loading full message…'
    : remote.status === 'error' ? 'Couldn\u2019t load the full message'
    : 'Only this excerpt is available';
  return <div className="quote-block-wrap" data-expanded={expanded || undefined}>
    <button ref={button} type="button" className="quote-block" data-author={quote.author} aria-expanded={expanded} aria-controls={regionId}
      aria-label={`${expanded ? 'Hide' : 'Show'} full message from ${label}`} onClick={toggle}>
      <span className="quote-block-author">{label}</span>
      {!expanded && <span className="quote-block-excerpt">{excerpt}</span>}
      <ChevronDown className="quote-block-chevron" size={14} aria-hidden="true" />
    </button>
    <div id={regionId} className="quote-block-region" hidden={!expanded}>
      {expanded && <p className="quote-block-full">{full ?? excerpt}</p>}
      {expanded && note && <small className="quote-block-status" role="status">{note}</small>}
    </div>
  </div>;
}

/** The quote waiting above the composer. */
export function QuoteChip({ quote, agentName, onDismiss }: { quote: Quote; agentName?: string; onDismiss: () => void }) {
  const label = quoteAuthorLabel(quote.author, agentName);
  return <div className="quote-chip" role="group" aria-label={`Quoting ${label}`}>
    <span className="quote-chip-text"><span className="quote-chip-author">{label}</span><span className="quote-chip-excerpt">{quote.excerpt}</span></span>
    <button type="button" className="quote-chip-dismiss" aria-label="Remove quote" title="Remove quote" onClick={onDismiss}><X size={14} aria-hidden="true" /></button>
  </div>;
}
