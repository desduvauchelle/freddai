import { Fragment, memo, useContext, useEffect, useMemo, useRef, type ReactNode } from 'react';
import { looseEqual, useStableList } from '../desktop/homeTileEqual';
import { navflash } from '../mobile/navflash'; // navflash: temporary diagnostics
import { callbackRows, CallbackCard, callbackBody, callbackSummary } from './CallbackCard';
import { LightboxGallery } from './LightboxGallery';
import { LoaderCircle, Paperclip, Volume2 } from 'lucide-react';
import type { Attachment, BackgroundTask, Message } from '../desktop/types';
import { GeneratedFileContext, LocalPageContext, type FileReader, type LocalPageResolver } from './GeneratedFile';
import { MessageMarkdown } from './MessageMarkdown';
import { UserMessage, DispatchCaption } from './UserMessage';
import { MessageAttachmentsProvider, type AttachmentImageRenderer } from './messageAttachments';
import { parseSystemNotice } from './systemNotice';
import { BackgroundTasks } from './BackgroundTasks';
import { plainChiefReply } from './callbackFields';
import { requestLine, withCardRequest } from './cardRequest';
import { toolNotices } from './toolNotices';
import { useDismissalMigration } from './dismissalMigration';
import { chiefVisibility } from './chiefVisibility';
import { useShowRoutineChief } from './chiefDisplay';
import { RecoveredStartsContext, ToolActivity } from './ToolActivity';
import { recoveredStarts } from './startTask';
import { GoogleCardsContext, SentDraftsContext } from './GmailCards';
import { parseSentDrafts } from './gmailCardData';
import type { GoogleCommand } from '../google';
import { ToolTextContext, type ToolTextReader } from './ToolText';
import { ReasoningBlock } from './ReasoningBlock';
import { groupTranscript, placeBackgroundTasks } from './transcript';
import { DecisionNoteRow, DecisionNotesContext, placeDecisions } from './decisions';
import { flyInFromSend } from '../motion/sendFlight';
import { MessageFrame } from './MessageActions';
import { QuoteBlock } from './QuoteBlock';
import { replyQuote, type FetchOriginal, type OriginalMessage, type Quote } from './quote';
import { voiceLog } from './voiceLog';
import { arrivingCards, enteringIds, pruneLatch, rememberPending } from './transcript-enter';
import { prefersReducedMotion } from '../motion/scroll-behavior';
import './ThreadTranscript.css';

/** One shared empty list so memoised children see the same prop every render. */
const NO_TASKS: readonly BackgroundTask[] = Object.freeze([]);

/** Host report text ends with a bare `freddai://thread/<id>`; markdown only autolinks http(s), so wrap it as `<url>` to get the thread chip. */
export const linkBareThreadUrls = (text: string) => text.replace(/(^|\s)(freddai:\/\/thread\/[\w-]+)/g, '$1<$2>');

/** Quiet label above a host-authored report-back message so it reads apart from the chief's own words. */
export function reportBackLabel(state: string) {
  if (state === 'done') return 'Report';
  if (state === 'failed') return 'Failed';
  if (state === 'expired') return 'Overdue';
  return 'Waiting on this';
}

/** An outgoing message that the host has not yet echoed back in the thread's messages. */
export type PendingOutgoing = { id: string; text: string; attachments?: readonly Attachment[]; status?: string; sending?: boolean; /** What this message quotes, shown at the top of the bubble right away. */ quotes?: readonly Quote[] };

export type ThreadTranscriptProps = {
  reading?: { messageId?: string; stop: () => void };
  messages: readonly Message[];
  readGeneratedFile?: FileReader;
  resolveLocalPage?: LocalPageResolver;
  readToolText?: ToolTextReader;
  /** Host command for the Gmail email cards (load, save and send drafts). Without it the cards are read-only. */
  googleCommand?: GoogleCommand;
  /** `comfortable` is the Mac layout; `compact` adapts spacing, bubble width and tap targets for a phone. */
  masterChief?: boolean;
  density?: 'comfortable' | 'compact';
  /** Outgoing messages shown after the transcript with their own status line ("Sending…"). */
  pending?: readonly PendingOutgoing[];
  /** Attachment chip content. The Mac supplies a previewing label; the default is a plain name. */
  renderAttachment?: (file: Attachment) => ReactNode;
  /** Inline image for `![alt](attachment:name)` references to a message's own attachments. The default is a plain name chip. */
  renderAttachmentImage?: AttachmentImageRenderer;
  /** Background sub-agents, shown beside their launch tool activity while running and after completion. */
  tasks?: readonly BackgroundTask[];
  /** Stops one running sub-agent. Rejects on failure. Without it the rows have no Stop button. */
  onStopTask?: (taskId: string) => Promise<void> | void;
  /** The agent is working: the trailing reasoning block shows as live "Thinking…". */
  active?: boolean;
  /** Adds Quote and Copy to user and assistant messages (hover row and right-click on a Mac, long-press on a phone). Quote lines expand without it. */
  onQuote?: (message: Message) => void;
  /** Thread id: labels the `quote_original_fetch_failed` log event and scopes the legacy update-card dismissal migration. */
  threadId?: string;
  /** Update-card ids the host lists as dismissed for this thread (Master Chief). */
  dismissedCallbacks?: readonly string[];
  /** Stores dismissed update-card ids on the host (shared with every paired device). Rejects when not saved. Without it a dismissal only hides the card in memory. */
  onDismissCallbacks?: (ids: string[]) => Promise<void>;
  /** Fetches one message's full text from the host when a quote's original is not among `messages` (older history). Without it an expanded quote shows its stored excerpt. */
  fetchMessage?: (id: string) => Promise<OriginalMessage>;
  /** Display name of the assistant, used to label quoted assistant messages. */
  agentName?: string;
  /** A quote line is about to change size (expand, collapse, text arriving): the host stops auto-scrolling to the bottom. */
  onJumpStart?: () => void;
  /** The rows come from the live Mac, not a disk cache or a stale snapshot. Only rows that arrive while live ease in; default true. */
  live?: boolean;
  /** Trailing content such as errors, permission requests and live activity. */
  children?: ReactNode;
};

/**
 * Ids that arrived live since the last commit (see `enteringIds`), kept marked for `ENTER_LATCH_MS` so a re-render (the next streamed token, a poll) never
 * removes the class mid-animation.
 */
function useEntering(ids: readonly string[], pendingTexts: readonly string[], live: boolean, userTexts: ReadonlyMap<string, string>) {
  const seen = useRef<{ ids: readonly string[]; live: boolean; ever: boolean; pending: ReadonlyMap<string, number> } | null>(null);
  const latch = useRef(new Map<string, number>());
  const prev = seen.current;
  const arrived = enteringIds(prev, { ids, live });
  // The host echo of a bubble that already eased in as pending is not a new arrival.
  for (const id of [...arrived]) { const text = userTexts.get(id); if (text !== undefined && prev?.pending.has(text)) arrived.delete(id); }
  const fresh = new Set(arrived);
  for (const id of latch.current.keys()) fresh.add(id);
  useEffect(() => {
    const now = Date.now();
    pruneLatch(latch.current, now);
    for (const id of arrived) latch.current.set(id, now);
    seen.current = { ids, live, ever: live || !!seen.current?.ever, pending: rememberPending(seen.current?.pending, pendingTexts, now) };
  });
  return fresh;
}

const defaultAttachment = (file: Attachment) => <><Paperclip size={12} /><span>{file.name}</span></>;

/** A function that keeps one identity for the life of the component and always calls the latest `fn`; undefined while there is none. */
function useLatestFn<A extends unknown[], R>(fn: ((...args: A) => R) | undefined): ((...args: A) => R) | undefined {
  const latest = useRef(fn);
  latest.current = fn;
  const stable = useRef<((...args: A) => R) | null>(null);
  stable.current ??= (...args: A) => latest.current!(...args);
  return fn ? stable.current : undefined;
}

/**
 * One transcript row. It re-renders only when `deps` (everything `render` reads, compared by content) change, so a host re-render with unchanged messages
 * (voice level ticks, polls, unrelated state) does not re-render every message, markdown block and tool group.
 */
const TranscriptRow = memo(function TranscriptRow({ render }: { deps: readonly unknown[]; render: () => ReactNode }) {
  return <>{render()}</>;
}, (a, b) => looseEqual(a.deps, b.deps));

/** The single transcript renderer for the Mac and iPhone threads: grouped tool activity, user bubbles, assistant markdown. */
export function ThreadTranscript(props: ThreadTranscriptProps) {
  // The host passes inline callbacks; they keep one identity here (and in the contexts below) so rows and context consumers do not re-render for them.
  const stop = useLatestFn(props.reading?.stop);
  const reading = useMemo(() => props.reading && stop ? { messageId: props.reading.messageId, stop } : undefined, [props.reading?.messageId, !!stop]);
  return <ThreadTranscriptView {...props} reading={reading}
    readToolText={useLatestFn(props.readToolText)} readGeneratedFile={useLatestFn(props.readGeneratedFile)} resolveLocalPage={useLatestFn(props.resolveLocalPage)}
    renderAttachment={useLatestFn(props.renderAttachment)} renderAttachmentImage={useLatestFn(props.renderAttachmentImage)}
    onStopTask={useLatestFn(props.onStopTask)} onQuote={useLatestFn(props.onQuote)} onDismissCallbacks={useLatestFn(props.onDismissCallbacks)} onJumpStart={useLatestFn(props.onJumpStart)} />;
}

function ThreadTranscriptView({ masterChief, reading, googleCommand, readToolText, readGeneratedFile, resolveLocalPage, messages, density = 'comfortable', pending = [], renderAttachment = defaultAttachment, renderAttachmentImage, tasks = [], onStopTask, active = false, onQuote, threadId, dismissedCallbacks, onDismissCallbacks, fetchMessage, agentName, onJumpStart, live: liveRows = true, children }: ThreadTranscriptProps) {
  const root = useRef<HTMLDivElement>(null);
  // Cards to answer (permission, task proposal) ease in only when they arrive after the transcript already showed live rows, never at hydration or from the cache.
  const seenCards = useRef(new WeakSet<Element>()), armed = useRef(false);
  useEffect(() => {
    const arriving = root.current ? arrivingCards(root.current, seenCards.current, armed.current && liveRows) : [];
    if (!prefersReducedMotion()) for (const card of arriving) card.animate?.([{ opacity: 0, transform: 'translateY(8px)' }, { opacity: 1, transform: 'none' }], { duration: 240, easing: 'cubic-bezier(.2, .8, .2, 1)' });
    if (liveRows) armed.current = true;
  });
  useEffect(() => { navflash('transcript.mount', { thread: threadId ?? null, messages: messages.length }); return () => navflash('transcript.unmount', { thread: threadId ?? null }); }, [threadId]); // navflash
  useDismissalMigration(threadId, masterChief, dismissedCallbacks, onDismissCallbacks);
  const fetcher = useRef(fetchMessage);
  useEffect(() => { fetcher.current = fetchMessage; });
  // Host answers per quote id for this transcript's lifetime (in-flight requests are shared; failures are not kept, so the next expand retries).
  const originals = useRef(new Map<string, Promise<OriginalMessage>>());
  const load = useMemo<FetchOriginal | undefined>(() => fetchMessage ? (id: string) => {
    const hit = originals.current.get(id);
    if (hit) return hit;
    const request = Promise.resolve().then(() => fetcher.current!(id)).catch(error => {
      originals.current.delete(id);
      voiceLog('quote_original_fetch_failed', { thread: threadId ?? null, quote: id, error: error instanceof Error ? error.message : String(error) });
      throw error;
    });
    originals.current.set(id, request);
    return request;
  } : undefined, [!!fetchMessage, threadId]);
  const byId = useMemo(() => new Map(messages.map(m => [m.id, m] as const)), [messages]);
  // The nearest rendered user message above each message: a quote of it is redundant.
  const above = useMemo(() => {
    // Per message: the nearest rendered user message above it, plus the first assistant text after that user message (if any).
    const map = new Map<string, Message[]>();
    let lastUser: Message | undefined;
    let answer: Message | undefined;
    for (const item of groupTranscript(messages)) {
      if (item.kind !== 'message') continue;
      const m = item.message;
      if (m.role === 'user' && masterChief && (m.origin ? m.origin !== 'user' : /^(commander-|gtrigger-|schedule-|heartbeat|scout-)/.test(m.id))) continue;
      if (m.role === 'user' && (parseSystemNotice(m.text) || /^Delegated thread .+ finished with status /.test(m.text))) continue;
      if (lastUser) map.set(m.id, answer ? [lastUser, answer] : [lastUser]);
      if (m.role === 'user') { lastUser = m; answer = undefined; }
      else if (m.role === 'assistant' && m.text.trim() && !answer) answer = m;
    }
    return { map, last: lastUser ? (answer ? [lastUser, answer] : [lastUser]) : undefined };
  }, [messages, masterChief]);
  // Per assistant message with a status card: the request its turn answered, shown at the top of that card.
  const requests = useMemo(() => {
    const map = new Map<string, string>();
    if (masterChief) return map;
    let request: string | null = null;
    for (const m of messages) {
      if (m.role === 'user') request = requestLine(m.text) ?? request;
      else if (m.role === 'assistant' && m.text.includes('STATUS')) { const own = request ?? m.request; if (own) map.set(m.id, own); }
    }
    return map;
  }, [messages, masterChief]);
  const quoteBlock = (message: { role?: string; quotes?: readonly Quote[] }, preceding: Message[] | undefined) => {
    const quote = replyQuote(message, preceding ?? [], masterChief && message.role === 'assistant');
    if (!quote) return null;
    const original = byId.get(quote.id);
    return <div className="quote-blocks"><QuoteBlock key={quote.id} quote={quote} agentName={agentName} loaded={original ? masterChief && original.role === 'assistant' ? plainChiefReply(original.text) : original.text : undefined} load={load} onAnchor={onJumpStart} /></div>;
  };
  const chips = (files?: readonly Attachment[]) => files?.map(f => <span className="attachment-chip" key={f.id}>{renderAttachment(f)}</span>);
  const items = useMemo(() => groupTranscript(messages), [messages]);
  const notices = useMemo(() => toolNotices(messages, { running: active }), [messages, active]);
  const launches = useMemo(() => recoveredStarts(messages), [messages]);
  const logged = useRef(new Map<string, string>());
  useEffect(() => {
    for (const [id, notice] of notices) {
      const state = notice.validation ? 'validation_hidden' : notice.recovered ? 'recovered' : notice.declined ? 'declined' : notice.quiet ? 'self_recovered' : notice.repeat ? 'attention_repeat' : notice.alert ? 'attention' : notice.held ? 'held' : notice.pending ? 'pending' : 'settled';
      if (logged.current.get(id) === state) continue;
      logged.current.set(id, state);
      voiceLog('tool_outcome', { thread: threadId, message: id, tool: notice.tool, state, ...(notice.validation ? { error: notice.error } : {}) });
    }
  }, [notices, threadId]);
  const sentDrafts = useMemo(() => parseSentDrafts(messages.filter(m => m.role === 'tool')), [messages]);
  const stableTasks = useStableList(tasks);
  const visibleTasks = useMemo(() => masterChief ? stableTasks.filter(t => t.status === 'failed' || (t.kind !== 'bash' && t.kind !== 'monitor')) : stableTasks, [masterChief, stableTasks]);
  const { placed, unplaced } = useMemo(() => placeBackgroundTasks(items, visibleTasks), [items, visibleTasks]);
  const decisions = placeDecisions(items, useContext(DecisionNotesContext));
  // Master Chief shows a card only for a final completion, a decision or a blocker (chiefVisibility); the Thread display switch shows everything.
  const showRoutine = useShowRoutineChief();
  const rows = useMemo(() => callbackRows(items, masterChief), [items, masterChief]);
  const visibility = useMemo(() => masterChief ? chiefVisibility(items, rows, { show: showRoutine }) : null, [items, rows, masterChief, showRoutine]);
  const warnedDuplicates = useRef(new Set<string>()), cardsLogged = useRef<string | null>(null);
  useEffect(() => {
    if (!visibility) return;
    for (const id of visibility.duplicates) if (!warnedDuplicates.current.has(id)) { warnedDuplicates.current.add(id); console.warn('chief.card_duplicate_key', { thread: threadId ?? null, id }); }
    // One line per change of the visible card set (never per render): the burst diagnosis trail.
    const visible = visibility.visibleCardIds.filter(id => !dismissedCallbacks?.includes(id));
    const signature = `${threadId ?? ''}|${showRoutine}|${visible.join(',')}`;
    if (cardsLogged.current === signature) return;
    cardsLogged.current = signature;
    voiceLog('chief.cards', { thread: threadId ?? null, visible, hidden: visibility.stats.hidden, rows: visibility.stats.cards, showRoutine, at: Date.now() });
  }, [visibility, dismissedCallbacks, threadId, showRoutine]);
  const notesBefore = (index: number) => (decisions.before.get(items[index].id) ?? []).map(n => <DecisionNoteRow key={n.id} note={n} />);
  const fresh = useEntering(
    [...items.map(i => i.kind === 'tools' ? i.id : i.message.id), ...pending.map(p => p.id)],
    pending.map(p => p.text),
    liveRows,
    new Map(items.flatMap(i => i.kind === 'message' && i.message.role === 'user' ? [[i.message.id, i.message.text] as const] : [])),
  );
  const renderItem = (index: number, inCard: boolean, cardText?: string) => {
    const item = items[index];
    return <Fragment key={item.id}>{(decisions.before.get(item.id) ?? []).map(n => <DecisionNoteRow key={n.id} note={n} />)}{(() => {
      // An outgoing bubble follows these rows before its host echo arrives.
      const live = active && pending.length === 0 && index === items.length - 1;
      if (item.kind === 'message' && item.message.role === 'reasoning') {
        const message = item.message, enterClass = fresh.has(item.id) ? 'transcript-enter' : undefined;
        return message.text.trim() ? <TranscriptRow key={item.id} deps={[message, live, enterClass]} render={() => <ReasoningBlock message={message} live={live} className={enterClass} />} /> : null;
      }
      if (item.kind === 'tools') return <Fragment key={item.id}><TranscriptRow deps={[item.messages.map(m => notices.get(m.id)), masterChief, showRoutine, item.messages, fresh.has(item.id), launches]} render={() => <ToolActivity notices={notices} resultsOnly={masterChief} hideLaunches={masterChief && !showRoutine} messages={item.messages} className={fresh.has(item.id) ? 'transcript-enter' : undefined} />} /><BackgroundTasks tasks={placed.get(item.id) ?? NO_TASKS} onStopTask={onStopTask} /></Fragment>;
      const m = item.message;
      const enter = fresh.has(m.id);
      const notice = m.role === 'user' ? parseSystemNotice(m.text) : null;
      // Internal wake inputs are background context, never conversation content.
      if (notice || (m.role === 'user' && /^Delegated thread .+ finished with status /.test(m.text))) return null;
      // A reply that was only thread-card fields has nothing left for the debrief; its fields sit in the card's own rows.
      if (cardText === '' && !m.delivery && reading?.messageId !== m.id) return null;
      const quote = inCard ? null : replyQuote(m, above.map.get(m.id) ?? [], masterChief && m.role === 'assistant');
      return <TranscriptRow key={m.id}
        deps={[m, requests.get(m.id), enter, inCard, cardText, live, masterChief, agentName, quote, quote && byId.get(quote.id)?.text, load, !!onQuote, !!renderAttachmentImage, reading?.messageId === m.id]}
        render={() => {
        // Master Chief's own replies are plain chat: no status card, also when copied or quoted. Update cards read the full text themselves.
        const text = masterChief && !inCard && m.role === 'assistant' ? plainChiefReply(m.text, live) : withCardRequest(m.text, requests.get(m.id));
        return <MessageFrame
          message={text === m.text ? m : { ...m, text }}
          onQuote={onQuote}
          articleRef={enter && m.role === 'user' ? flyInFromSend : undefined}
          data-role={m.role}
          aria-label={m.role === 'user' ? 'Your message' : m.role === 'notice' ? 'Freddai notice' : 'Assistant message'}
          className={`${m.role === 'user' ? 'chat-user' : 'chat-assistant'}${enter ? ' transcript-enter' : ''}`}
        >
          {m.role === 'notice' && <strong>Freddai</strong>}
          {m.role === 'user' && m.id.startsWith("whatsapp-") && <small>WhatsApp</small>}
          {!inCard && m.role === 'assistant' && m.report_back && <small className="report-back-label" data-state={m.report_back.state}>{reportBackLabel(m.report_back.state)}</small>}
          <div className="native-message">
            <MessageAttachmentsProvider messageId={m.id} attachments={m.attachments} render={renderAttachmentImage}>
              {!inCard && quoteBlock(m, above.map.get(m.id))}
              {cardText === undefined && chips(m.attachments)}
              {m.role === 'user' ? <UserMessage text={m.text} /> : <MessageMarkdown text={inCard ? cardText ?? callbackBody(m) : m.report_back ? linkBareThreadUrls(text) : text} streaming={live} voiceBubble={!inCard && m.role === 'assistant'} />}
            </MessageAttachmentsProvider>
            {reading && reading.messageId === m.id && <button type="button" className="dashboard-call-icon" aria-label="Stop speaking" title="Stop reading this reply" onClick={reading.stop}><Volume2 size={16} aria-hidden="true" /></button>}
            {m.role === 'user' && m.dispatch && <DispatchCaption dispatch={m.dispatch} />}
            {m.delivery && <small role="status">{m.delivery}</small>}
          </div>
        </MessageFrame>; }} />;
    })()}</Fragment>;
  };
  return <RecoveredStartsContext.Provider value={launches}><ToolTextContext.Provider value={readToolText}><GoogleCardsContext.Provider value={googleCommand}><SentDraftsContext.Provider value={sentDrafts}><GeneratedFileContext.Provider value={readGeneratedFile}><LocalPageContext.Provider value={resolveLocalPage}><LightboxGallery><div className="thread-transcript" data-density={density} ref={root}>
    {(visibility?.rows ?? rows).flatMap(({ indices, callback }, r) => {
      // Hidden rows and replies leave the chat, but an approval note anchored to one of them stays.
      if (visibility?.hiddenRows.has(r)) return indices.flatMap(notesBefore);
      if (!callback) return indices.flatMap(i => visibility?.hiddenItems.has(i) ? notesBefore(i) : [renderItem(i, false)]);
      let shown = callback, summary = callbackSummary(items, indices, callback, active && pending.length === 0 ? items.length - 1 : -1);
      // A card for several threads lists only those it is the latest card for (the others have a newer card or nothing worth showing).
      const keep = visibility?.verdicts[r]?.keep;
      if (keep) { shown = { ...callback, targets: keep.map(t => callback.targets[t]) }; summary = { ...summary, single: false, reviews: keep.map(t => summary.reviews[t]) }; }
      // Status notices (compaction, interrupted, ...) are plain transcript rows before the card, never part of its body.
      const isNotice = (i: number) => { const it = items[i]; return it.kind === 'message' && it.message.role === 'notice'; };
      const noticeRows = indices.filter(isNotice).flatMap(i => visibility?.hiddenItems.has(i) ? notesBefore(i) : [renderItem(i, false)]);
      return [...noticeRows, <CallbackCard key={callback.id} callback={shown} byId={byId} load={load} onAnchor={onJumpStart} summary={summary} chips={chips} renderAttachmentImage={renderAttachmentImage}
        dismissed={dismissedCallbacks?.includes(callback.id)} onDismiss={onDismissCallbacks ? id => onDismissCallbacks([id]) : undefined}>
        {indices.filter(i => !isNotice(i)).map(i => renderItem(i, true, summary.single ? summary.bodies.get(i) : undefined))}
      </CallbackCard>];
    })}
    {decisions.end.map(n => <DecisionNoteRow key={n.id} note={n} />)}
    <BackgroundTasks tasks={unplaced} onStopTask={onStopTask} />
    {pending.map(p => <article key={p.id} ref={flyInFromSend} data-message-id={p.id} data-role="user" aria-label="Your message" className={`chat-user${fresh.has(p.id) ? ' transcript-enter' : ''}`}>
      <div className="native-message">
        <MessageAttachmentsProvider messageId={p.id} attachments={p.attachments} render={renderAttachmentImage}>
          {quoteBlock(p, above.last)}
          {chips(p.attachments)}
          <UserMessage text={p.text} />
        </MessageAttachmentsProvider>
        {p.status && <small role="status" className={p.sending ? "outgoing-sending" : undefined}>{p.sending && <LoaderCircle size={14} aria-hidden="true" />}{p.status}</small>}
      </div>
    </article>)}
    {children}
  </div></LightboxGallery></LocalPageContext.Provider></GeneratedFileContext.Provider></SentDraftsContext.Provider></GoogleCardsContext.Provider></ToolTextContext.Provider></RecoveredStartsContext.Provider>;
}
