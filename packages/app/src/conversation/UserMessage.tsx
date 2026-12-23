import { useEffect, useId, useRef, useState } from 'react';
import { Mic } from 'lucide-react';
import { MessageMarkdown } from './MessageMarkdown';
import { stripVoiceCall } from './voiceCallMarkup';
import { renderWithAttachments } from './messageAttachments';

type OverflowListener = (overflow: boolean) => void;
const overflowListeners = new WeakMap<Element, OverflowListener>();
let overflowObserver: ResizeObserver | undefined;
/** Reports whether a line-clamped node hides text. Reads run inside ResizeObserver callbacks, where layout is already clean. */
function observeOverflow(node: HTMLElement, listener: OverflowListener) {
  if (typeof ResizeObserver === 'undefined') { listener(node.scrollHeight > node.clientHeight + 1); return undefined; }
  overflowObserver ??= new ResizeObserver(entries => {
    for (const entry of entries) {
      const target = entry.target as HTMLElement;
      overflowListeners.get(target)?.(target.scrollHeight > target.clientHeight + 1);
    }
  });
  overflowListeners.set(node, listener);
  overflowObserver.observe(node);
  return () => { overflowListeners.delete(node); overflowObserver?.unobserve(node); };
}

/** Compact plain-text preview; expanding restores the complete formatted message. */
export function UserMessage({ text: raw }: { text: string }) {
  const { text, voice } = stripVoiceCall(raw);
  const id = useId();
  const preview = useRef<HTMLDivElement>(null);
  const [overflow, setOverflow] = useState(false);
  const [expanded, setExpanded] = useState(false);
  // No synchronous layout read in the commit: one shared ResizeObserver reports each bubble after the browser's own
  // layout pass (its first callback fires on observe), so N bubbles cost zero forced layouts.
  useEffect(() => {
    const node = preview.current;
    if (!node) return;
    return observeOverflow(node, setOverflow);
  }, [text]);
  return <div className="user-message-text">
    {voice && <span className="user-message-voice" role="img" aria-label="Sent by voice" title="Sent by voice"><Mic size={11} aria-hidden="true" /></span>}
    <div ref={preview} className="user-message-preview" aria-hidden={expanded || undefined} hidden={expanded}>{renderWithAttachments(text)}</div>
    <div id={id}>{expanded && <MessageMarkdown text={text} />}</div>
    {(overflow || expanded) && <button type="button" className="user-message-toggle" aria-expanded={expanded} aria-controls={id} onClick={() => setExpanded(value => !value)}>{expanded ? 'Show less' : 'Show more'}</button>}
  </div>;
}

/** Muted caption under a user bubble that arrived by steering or interrupting a running turn. */
export function DispatchCaption({ dispatch }: { dispatch: { choice: 'steer' | 'interrupt'; reason?: string } }) {
  const label = dispatch.choice === 'interrupt' ? 'Interrupted previous task' : 'Steered into current task';
  return <p className="user-message-dispatch" title={dispatch.reason || undefined}>{label}{dispatch.reason ? ` · ${dispatch.reason}` : ''}</p>;
}
