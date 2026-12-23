import { useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { ChevronDown, Circle, CircleAlert, CircleCheck, CircleX, CircleDot, CircleHelp, Eye, FlaskConical, OctagonAlert, Undo2, X, type LucideIcon } from 'lucide-react';
import { historicCallbacks, type HistoricCallback as CompletionCallback } from './legacyCallback';
import type { Message } from '@freddai/shared/agent/types';
import type { TranscriptItem } from './transcript';
import { USER_SCROLL_EVENT } from './QuoteBlock';
import { cleanExcerpt, type FetchOriginal } from './quote';
import { stripVoiceCall } from './voiceCallMarkup';
import { hoistImages } from './callbackRequest';
import { extractCardFields, hidePartialLabel, shortRequest, splitImages, type CardFields } from './callbackFields';
import { cardStatus, rowReviews, type HostTargetExtras, type Review, type StatusKey, type Tone } from './callbackStatus';
import { ATTACHMENT_REF, findAttachment, MessageAttachmentsProvider, type AttachmentImageRenderer } from './messageAttachments';
import { MessageMarkdown } from './MessageMarkdown';
import { legacyDismissed } from './dismissalMigration';
import { useThreadLinks } from './ThreadLinksContext';
import './CallbackCard.css';

// Keep streamed paragraphs, reasoning and structured results together. A silent review
// produces no card. Legacy host reports know the thread but may lack a request id.
export function callbackRows(items: TranscriptItem[], masterChief = false) {
  const historic = masterChief ? historicCallbacks(items) : undefined;
  const rows: { indices: number[]; callback?: CompletionCallback; spoken: boolean; /** Synthesised from old wake text (no review, no host card). */ legacy?: boolean }[] = [];
  items.forEach((item, i) => {
    const m = item.kind === 'tools' ? item.messages[0] : item.message;
    const report = m.report_back;
    const callback = !masterChief ? undefined : m.callback?.targets.length ? m.callback
      : report ? { id: m.id, targets: [{ thread: report.thread, title: '', state: report.state }] } : historic?.get(i);
    const spoken = m.role === 'assistant' && (!!m.text.trim() || !!m.attachments?.length);
    const last = rows.at(-1);
    // A status notice (compaction, interrupted, ...) between a card's items never splits the card or starts its own.
    if (!callback && m.role === 'notice' && last?.callback) { last.indices.push(i); return; }
    if (callback && last?.callback?.id === callback.id) {
      last.indices.push(i);
      last.spoken ||= spoken;
    } else rows.push({ indices: [i], callback, spoken, ...(masterChief && callback && !m.callback?.targets.length && !report ? { legacy: true } : {}) });
  });
  for (const row of rows) if (!row.spoken) row.callback = undefined;
  return rows;
}

export type CallbackSummary = {
  single: boolean;
  fields: CardFields;
  media: { message: Message; markdown: string }[];
  reviews: (Review | undefined)[];
  bodies: Map<number, string>;
  proof?: string;
  action?: { label: string; text: string };
  tldr?: string;
};

// The host appends its own bare link. The header is that link. Leave authored
// markdown (including images and links to other work) to the normal renderer.
function rawBody(m: Message) {
  let text = m.text;
  if (m.report_back) {
    const suffix = '\n\nfreddai://thread/' + m.report_back.thread;
    text = (text.endsWith(suffix) ? text.slice(0, -suffix.length) : text).replace(/(^|\s)(freddai:\/\/thread\/[\w-]+)/g, '$1<$2>');
  }
  return text;
}

export const callbackBody = (m: Message) => hoistImages(rawBody(m));

/** Parses a card row once: fields of every assistant reply (first one wins per field), proof images, review verdicts. */
export function callbackSummary(items: TranscriptItem[], indices: number[], callback: CompletionCallback, liveIndex = -1): CallbackSummary {
  const single = callback.targets.length === 1;
  const reviews = rowReviews(items, indices, callback.targets.map(t => t.thread));
  const merged: CardFields = { status: null, request: null, result: null, proof: null, proofImages: [], decide: null, youCheck: null, next: null, rest: '', found: false };
  const media: CallbackSummary['media'] = [];
  const seenImages = new Set<string>();
  const parts = new Map<number, string[]>();
  if (single) for (const i of indices) {
    const item = items[i];
    const m = item.kind === 'tools' ? item.messages[0] : item.message;
    if (m.role !== 'assistant') continue;
    const raw = rawBody(m);
    const f = extractCardFields(i === liveIndex ? hidePartialLabel(raw) : raw);
    merged.found ||= f.found;
    for (const k of ['status', 'request', 'result', 'proof', 'decide', 'youCheck', 'next'] as const) merged[k] ??= f[k];
    const images = [...f.proofImages];
    parts.set(i, [f.result, f.rest].map(part => {
      const body = splitImages(part ?? '');
      images.push(...body.images);
      return body.text.trim();
    }));
    // Attachment names are local to one message, even when two replies use the same filename.
    const markdown = images.filter(image => {
      const key = image.includes('(attachment:') ? m.id + image : image;
      if (seenImages.has(key)) return false;
      seenImages.add(key);
      return true;
    }).join('\n\n');
    if (markdown || m.attachments?.length) media.push({ message: m, markdown });
  }
  const card = single ? callback.targets[0].card : undefined;
  const proof = merged.proof || card?.proof?.trim() || undefined;
  const question = single && reviews[0]?.outcome === 'needs_user' ? reviews[0].userQuestion : undefined;
  const action = merged.decide ? { label: 'Decide', text: merged.decide }
    : merged.youCheck ? { label: 'You check', text: merged.youCheck }
    : question ? { label: 'Decide', text: question }
    : card?.decide?.trim() ? { label: 'Decide', text: card.decide.trim() }
    : card?.you_check?.trim() ? { label: 'You check', text: card.you_check.trim() }
    : merged.next ? { label: 'Next', text: merged.next } : undefined;

  // Keep distinct context in its original message frame (quote, delivery and reading controls).
  const seen = new Set([proof, action?.text, merged.request]);
  const bodies = new Map<number, string>();
  for (const [index, paragraphs] of parts) {
    bodies.set(index, paragraphs.filter(text => {
      if (!text || seen.has(text)) return false;
      seen.add(text);
      return true;
    }).join('\n\n'));
  }
  const fallback = card?.tldr?.trim();
  const tldr = !Array.from(bodies.values()).some(Boolean) && fallback && !seen.has(fallback) ? fallback : undefined;
  return { single, fields: merged, media, reviews, bodies, proof, action, tldr };
}

/**
 * "Request": a bold label (like a thread card's field labels) and ONE short sentence stating the goal, never the raw message.
 * The chevron expands the user's original message ("Your message"): the loaded/known text, or the wake excerpt of an old card.
 */
function RequestSection({ text, trigger, original, excerpt, load, onAnchor }: {
  text: string; trigger?: { id: string }; original?: string; excerpt?: string; load?: FetchOriginal; onAnchor?: () => void;
}) {
  const regionId = useId();
  const button = useRef<HTMLButtonElement>(null);
  const body = useRef<HTMLParagraphElement>(null);
  const anchor = useRef<number | null>(null);
  const alive = useRef(true);
  const [expanded, setExpanded] = useState(false), [overflows, setOverflows] = useState(false);
  const [remote, setRemote] = useState<{ status: 'idle' | 'loading' | 'error' } | { status: 'found'; text: string }>({ status: 'idle' });
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  useLayoutEffect(() => {
    const el = body.current;
    if (!el || expanded) return;
    const measure = () => setOverflows(el.scrollHeight > el.clientHeight + 1);
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(measure); ro.observe(el);
    return () => ro.disconnect();
  }, [text, expanded]);
  // Keep the button where it is on screen while the card grows or shrinks.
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
    for (let node = el.parentElement; node; node = node.parentElement) {
      const overflow = getComputedStyle(node).overflowY;
      if ((overflow === 'auto' || overflow === 'scroll') && node.scrollHeight > node.clientHeight) { node.scrollTop += delta; break; }
    }
  });
  const toggle = () => {
    mark();
    const next = !expanded;
    setExpanded(next);
    if (next && trigger && original === undefined && load && (remote.status === 'idle' || remote.status === 'error')) {
      setRemote({ status: 'loading' });
      load(trigger.id).then(
        result => { if (alive.current) { mark(); setRemote(result.found ? { status: 'found', text: stripVoiceCall(result.text).text } : { status: 'error' }); } },
        () => { if (alive.current) { mark(); setRemote({ status: 'error' }); } },
      );
    }
  };
  const full = original !== undefined ? stripVoiceCall(original).text : remote.status === 'found' ? remote.text : null;
  const hasOriginal = !!(trigger && (load || full)) || !!excerpt;
  const expandable = overflows || expanded || hasOriginal;
  return <div className="chief-callback-request">
    <p ref={body} className="chief-callback-request-line" data-clamped={!expanded || undefined} style={{ '--request-lines': 3 } as CSSProperties}>
      <strong className="chief-callback-request-label">Request</strong>{' '}<span className="chief-callback-request-text">{text}</span>
    </p>
    {expandable && <button ref={button} type="button" className="chief-callback-request-toggle" aria-expanded={expanded} aria-controls={regionId}
      aria-label={expanded ? 'Hide full request' : 'Show full request'} onClick={toggle}><ChevronDown size={14} aria-hidden /></button>}
    <div id={regionId} className="chief-callback-request-region" hidden={!expanded}>
      {expanded && hasOriginal && <>
        <small className="chief-callback-request-caption">Your message</small>
        <p className="chief-callback-request-full">{trigger ? full ?? (remote.status === 'loading' ? 'Loading full message…' : remote.status === 'error' ? 'Couldn\u2019t load the full message' : excerpt) : excerpt}</p>
      </>}
    </div>
  </div>;
}

const ICONS: Record<Tone, LucideIcon> = { success: CircleCheck, check: Eye, decision: CircleHelp, danger: OctagonAlert, warning: CircleAlert, info: FlaskConical, neutral: Circle };
const iconFor = (key: StatusKey, tone: Tone): LucideIcon => key === 'failed' ? CircleX : key === 'sent_back' ? Undo2 : key === 'done_unreviewed' ? CircleDot : ICONS[tone];

/** A labelled one-paragraph row: bold label inline with its text, like the Request row. */
function Field({ label, field, tone, children }: { label: string; field: string; tone?: Tone; children: ReactNode }) {
  return <div className="chief-callback-field" data-field={field} data-tone={tone}><strong>{label}</strong>{' '}<span className="chief-callback-field-text">{children}</span></div>;
}

export function CallbackCard({ callback, byId, load, onAnchor, summary, renderAttachmentImage, chips, dismissed = false, onDismiss, children }: {
  callback: CompletionCallback; byId: ReadonlyMap<string, Message>; load?: FetchOriginal; onAnchor?: () => void;
  renderAttachmentImage?: AttachmentImageRenderer;
  chips?: (files: Message['attachments']) => ReactNode;
  /** The host lists this card as dismissed (any paired device). Hides it as soon as a snapshot says so. */ dismissed?: boolean;
  /** Stores the dismissal on the host; rejects when it was not saved. Without it the card only hides in memory. */ onDismiss?: (id: string) => Promise<void>;
  /** Parsed fields, proof images and review verdicts of the row (see `callbackSummary`). */ summary?: CallbackSummary; children: ReactNode;
}) {
  const links = useThreadLinks();
  // ThreadTranscript keys each card by the durable wake/report id. Never dismiss the worker or to-do.
  // A legacy device-local '1' keeps hiding the card until the host has it (see dismissalMigration).
  const [visibility, setVisibility] = useState<'visible' | 'hidden' | 'save-error'>(() => legacyDismissed(callback.id) ? 'hidden' : 'visible');
  if (dismissed || visibility === 'hidden') return null;
  const dismiss = () => {
    setVisibility('hidden');
    if (!onDismiss) return;
    void (async () => {
      try { await onDismiss(callback.id); }
      catch (error) {
        console.warn('chief.dismissal_save_failed', { id: callback.id, error: String(error) });
        setVisibility('save-error');
      }
    })();
  };
  const targets = callback.targets as (CompletionCallback['targets'][number] & HostTargetExtras & { requestExcerpt?: string })[];
  const single = !!summary?.single;
  const fields = summary?.fields;
  const statuses = targets.map((t, i) => cardStatus({ state: t.state, cardStatus: t.card?.status, replyStatus: single ? fields?.status : null, review: summary?.reviews[i] }));
  const { proof, action, tldr, media = [] } = summary ?? {};
  return <section className="chief-callback" aria-label="Delegated work update" data-tone={statuses[0]?.tone ?? 'neutral'}>
    {targets.map(({ thread, title, trigger, requestExcerpt, subject }, i) => {
      const name = title?.trim() || links?.threadInfo(thread)?.title?.trim() || 'Open thread';
      const status = statuses[i];
      const Icon = iconFor(status.key, status.tone);
      const original = trigger && byId.get(trigger.id);
      const showOriginal = trigger && !targets.slice(0, i).some(t => t.trigger?.id === trigger.id);
      const request = shortRequest({
        reply: single ? fields?.request : null, subject, title: title || links?.threadInfo(thread)?.title, header: name,
        raw: [trigger?.excerpt, original?.text, requestExcerpt],
      });
      return <div key={thread} className="chief-callback-source">
        <div className="chief-callback-heading">
          {links ? <button type="button" title={name} aria-label={'Open thread: ' + name} onClick={() => links.openThread(thread)}>
            {name}
          </button> : <span>{name}</span>}
          {i === 0 && <button type="button" className="chief-callback-dismiss" title="Dismiss this update"
            aria-label={'Dismiss update: ' + name} onClick={dismiss}><X size={15} aria-hidden /></button>}
          <strong data-tone={status.tone} data-status={status.key}><Icon size={16} aria-hidden />{status.label}</strong>
        </div>
        {i === 0 && visibility === 'save-error' && <small role="alert">Couldn’t save dismissal. Try again.</small>}
        {request && <RequestSection text={request} trigger={showOriginal ? trigger : undefined} original={showOriginal ? original?.text : undefined}
          excerpt={showOriginal ? cleanExcerpt(original?.text ?? trigger.excerpt) : !trigger && requestExcerpt ? cleanExcerpt(requestExcerpt) : undefined}
          load={load} onAnchor={onAnchor} />}
      </div>;
    })}
    <div className="chief-callback-body">
      {(proof || media.length > 0) && <div className="chief-callback-proof">
        <Field label="Proof" field="proof">{proof && <MessageMarkdown text={proof} />}</Field>
        {media.map(({ message, markdown }) => {
          const files = message.attachments ?? [];
          const referenced = new Set(Array.from(markdown.matchAll(ATTACHMENT_REF), match => findAttachment(match[2], files)));
          return <div key={message.id} className="chief-callback-proof-images">
            <MessageAttachmentsProvider messageId={message.id} attachments={files} render={renderAttachmentImage}>
              {markdown && <MessageMarkdown text={markdown} />}
              {chips?.(files.filter(file => !referenced.has(file)))}
            </MessageAttachmentsProvider>
          </div>;
        })}
      </div>}
      <div className="chief-callback-closing">
        {action && <Field label={action.label} field="decide" tone={statuses[0]?.tone}><MessageMarkdown text={action.text} /></Field>}
        {children}
        {tldr && <div className="chief-callback-tldr"><MessageMarkdown text={tldr} /></div>}
      </div>
    </div>
  </section>;
}
