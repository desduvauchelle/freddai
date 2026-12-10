import { Fragment, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { LoaderCircle, Paperclip, Volume2 } from 'lucide-react';
import type { Attachment, BackgroundTask, Message } from '../desktop/types';
import { GeneratedFileContext, LocalPageContext, type FileReader, type LocalPageResolver } from './GeneratedFile';
import { MessageMarkdown } from './MessageMarkdown';
import { UserMessage } from './UserMessage';
import { MessageAttachmentsProvider, type AttachmentImageRenderer } from './messageAttachments';
import { parseSystemNotice } from './systemNotice';
import { BackgroundTasks } from './BackgroundTasks';
import { ToolActivity } from './ToolActivity';
import { GoogleCardsContext, SentDraftsContext } from './GmailCards';
import { parseSentDrafts } from './gmailCardData';
import type { GoogleCommand } from '../google';
import { ToolTextContext, type ToolTextReader } from './ToolText';
import { ReasoningBlock } from './ReasoningBlock';
import { groupTranscript, placeBackgroundTasks } from './transcript';
import { DecisionNoteRow, DecisionNotesContext, placeDecisions } from './decisions';
import { flyInFromSend } from '../motion/sendFlight';
import { MessageFrame } from './MessageActions';
import { QuoteBlock, type QuoteJumpStatus } from './QuoteBlock';
import { jumpToMessage } from './jumpToMessage';
import type { Quote } from './quote';
import './ThreadTranscript.css';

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
  /** Adds Quote and Copy to user and assistant messages (hover row and right-click on a Mac, long-press on a phone). Quote blocks and jumping work without it. */
  onQuote?: (message: Message) => void;
  /** Loads one older page of history. Resolves true when messages were added. A quote block whose original is not rendered pages through this to find it. */
  onLoadOlder?: () => Promise<boolean>;
  /** Display name of the assistant, used to label quoted assistant messages. */
  agentName?: string;
  /** A quote block was activated: the host stops auto-scrolling to the bottom. */
  onJumpStart?: () => void;
  /** Trailing content such as errors, permission requests and live activity. */
  children?: ReactNode;
};

/** Ids that appeared since the last commit. Empty on first render and when the thread changes (first id differs), so only appended items ease in. */
function useEntering(ids: readonly string[], pendingTexts: readonly string[]) {
  const seen = useRef<{ ids: Set<string>; first?: string; pending: Set<string> } | null>(null);
  const prev = seen.current;
  const fresh = new Set<string>();
  if (prev && prev.first === ids[0]) for (const id of ids) if (!prev.ids.has(id)) fresh.add(id);
  useEffect(() => {
    seen.current = { ids: new Set(ids), first: ids[0], pending: new Set(pendingTexts) };
  });
  return { fresh, echoed: prev?.pending ?? new Set<string>() };
}

const defaultAttachment = (file: Attachment) => <><Paperclip size={12} /><span>{file.name}</span></>;

/** The single transcript renderer for the Mac and iPhone threads: grouped tool activity, user bubbles, assistant markdown. */
export function ThreadTranscript({ reading, googleCommand, readToolText, readGeneratedFile, resolveLocalPage, messages, density = 'comfortable', pending = [], renderAttachment = defaultAttachment, renderAttachmentImage, tasks = [], onStopTask, active = false, onQuote, onLoadOlder, agentName, onJumpStart, children }: ThreadTranscriptProps) {
  const root = useRef<HTMLDivElement>(null);
  const [jumps, setJumps] = useState<Record<string, QuoteJumpStatus>>({});
  const loadOlder = useRef(onLoadOlder);
  useEffect(() => { loadOlder.current = onLoadOlder; });
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const jump = useCallback((key: string, id: string) => {
    const el = root.current;
    if (!el) return;
    onJumpStart?.();
    const settle = (status?: QuoteJumpStatus) => { if (mounted.current) setJumps(old => { const { [key]: _old, ...rest } = old; return status ? { ...rest, [key]: status } : rest; }); };
    settle();
    jumpToMessage(el, id, { loadOlder: loadOlder.current ? () => loadOlder.current!() : undefined, onFinding: () => settle('finding'), alive: () => mounted.current })
      .then(result => settle(result === 'missing' ? 'missing' : undefined), error => { console.error('[transcript] jump to quoted message failed', error); settle('missing'); });
  }, [onJumpStart]);
  const quoteBlocks = (owner: string, quotes?: readonly Quote[]) => !!quotes?.length && <div className="quote-blocks">
    {quotes.map((q, i) => <QuoteBlock key={`${q.id}#${i}`} quote={q} agentName={agentName} status={jumps[`${owner}#${i}`]} onJump={() => jump(`${owner}#${i}`, q.id)} />)}
  </div>;
  const chips = (files?: readonly Attachment[]) => files?.map(f => <span className="attachment-chip" key={f.id}>{renderAttachment(f)}</span>);
  const items = groupTranscript(messages);
  const sentDrafts = useMemo(() => parseSentDrafts(messages.filter(m => m.role === 'tool')), [messages]);
  const { placed, unplaced } = placeBackgroundTasks(items, tasks);
  const decisions = placeDecisions(items, useContext(DecisionNotesContext));
  const { fresh, echoed } = useEntering(
    [...items.map(i => i.kind === 'tools' ? i.id : i.message.id), ...pending.map(p => p.id)],
    pending.map(p => p.text),
  );
  return <ToolTextContext.Provider value={readToolText}><GoogleCardsContext.Provider value={googleCommand}><SentDraftsContext.Provider value={sentDrafts}><GeneratedFileContext.Provider value={readGeneratedFile}><LocalPageContext.Provider value={resolveLocalPage}><div className="thread-transcript" data-density={density} ref={root}>
    {items.map((item, index) => <Fragment key={item.id}>{(decisions.before.get(item.id) ?? []).map(n => <DecisionNoteRow key={n.id} note={n} />)}{(() => {
      if (item.kind === 'message' && item.message.role === 'reasoning') {
        return item.message.text.trim() ? <ReasoningBlock key={item.id} message={item.message} live={active && index === items.length - 1} className={fresh.has(item.id) ? 'transcript-enter' : undefined} /> : null;
      }
      if (item.kind === 'tools') return <Fragment key={item.id}><ToolActivity messages={item.messages} className={fresh.has(item.id) ? 'transcript-enter' : undefined} /><BackgroundTasks tasks={placed.get(item.id) ?? []} onStopTask={onStopTask} /></Fragment>;
      const m = item.message;
      const enter = fresh.has(m.id) && !(m.role === 'user' && echoed.has(m.text));
      const notice = m.role === 'user' ? parseSystemNotice(m.text) : null;
      // Internal wake inputs are background context, never conversation content.
      if (notice || (m.role === 'user' && /^Delegated thread .+ finished with status /.test(m.text))) return null;
      return <MessageFrame
        key={m.id}
        message={m}
        onQuote={onQuote}
        articleRef={enter && m.role === 'user' ? flyInFromSend : undefined}
        data-role={m.role}
        aria-label={m.role === 'user' ? 'Your message' : m.role === 'notice' ? 'Freddai notice' : 'Assistant message'}
        className={`${m.role === 'user' ? 'chat-user' : 'chat-assistant'}${enter ? ' transcript-enter' : ''}`}
      >
        {m.role === 'notice' && <strong>Freddai</strong>}
        <div className="native-message">
          <MessageAttachmentsProvider messageId={m.id} attachments={m.attachments} render={renderAttachmentImage}>
            {quoteBlocks(m.id, m.quotes)}
            {chips(m.attachments)}
            {m.role === 'user' ? <UserMessage text={m.text} /> : <MessageMarkdown text={m.text} streaming={active && index === items.length - 1} />}
          </MessageAttachmentsProvider>
          {reading && reading.messageId === m.id && <button type="button" className="dashboard-call-icon" aria-label="Stop speaking" title="Stop reading this reply" onClick={reading.stop}><Volume2 size={16} aria-hidden="true" /></button>}
          {m.delivery && <small role="status">{m.delivery}</small>}
        </div>
      </MessageFrame>;
    })()}</Fragment>)}
    {decisions.end.map(n => <DecisionNoteRow key={n.id} note={n} />)}
    <BackgroundTasks tasks={unplaced} onStopTask={onStopTask} />
    {pending.map(p => <article key={p.id} ref={flyInFromSend} data-message-id={p.id} data-role="user" aria-label="Your message" className={`chat-user${fresh.has(p.id) ? ' transcript-enter' : ''}`}>
      <div className="native-message">
        <MessageAttachmentsProvider messageId={p.id} attachments={p.attachments} render={renderAttachmentImage}>
          {quoteBlocks(p.id, p.quotes)}
          {chips(p.attachments)}
          <UserMessage text={p.text} />
        </MessageAttachmentsProvider>
        {p.status && <small role="status" className={p.sending ? "outgoing-sending" : undefined}>{p.sending && <LoaderCircle size={14} aria-hidden="true" />}{p.status}</small>}
      </div>
    </article>)}
    {children}
  </div></LocalPageContext.Provider></GeneratedFileContext.Provider></SentDraftsContext.Provider></GoogleCardsContext.Provider></ToolTextContext.Provider>;
}
