import { createContext, useContext, useEffect, useRef, useState } from 'react';
import { AlertCircle, Check, ChevronDown, ChevronRight, LoaderCircle, Mail, Paperclip } from 'lucide-react';
import { Button } from '@freddai/ui/components/button';
import { errorText, type GoogleCommand } from '../google';
import { ToolTextContext } from './ToolText';
import {
  draftFromInput, formatBytes, joinAddresses, messagesOf, readFullText, resolveIdentity, resultPayload, splitAddresses,
  type CardAttachment, type CardIdentity, type CardMessage, type DraftView, type GmailCardSpec, type MessageReply,
} from './gmailCardData';
import './GmailCards.css';

/** Host command used to load, save and send Gmail drafts from the transcript. Absent on windows that cannot reach the host. */
export const GoogleCardsContext = createContext<GoogleCommand | undefined>(undefined);
/** Draft ids a later `freddai_gmail_send` call has already sent. */
export const SentDraftsContext = createContext<ReadonlySet<string>>(new Set());

const OUTDATED = 'Update Freddai on your computer to edit and send from here.';

type Support = { state: 'none' | 'checking' | 'supported' | 'outdated'; error: string };
const probes = new WeakMap<GoogleCommand, Promise<boolean>>();
/** Asks the host whether it knows the gmail_card_* operations (older background hosts do not). */
function useCardsSupport(command: GoogleCommand | undefined): Support {
  const [support, setSupport] = useState<Support>({ state: command ? 'checking' : 'none', error: '' });
  useEffect(() => {
    if (!command) { setSupport({ state: 'none', error: '' }); return; }
    let active = true;
    let probe = probes.get(command);
    if (!probe) {
      probe = command('gmail_cards_capability', {}).then(value => !!(value as { supported?: boolean } | null)?.supported);
      probes.set(command, probe);
      probe.catch(() => probes.delete(command));
    }
    probe.then(
      ok => { if (active) setSupport({ state: ok ? 'supported' : 'outdated', error: '' }); },
      e => { if (active) setSupport({ state: 'outdated', error: errorText(e) }); },
    );
    return () => { active = false; };
  }, [command]);
  return support;
}

type Identity = { state: 'loading' } | { state: 'ready'; id: CardIdentity } | { state: 'error'; error: string };
function useIdentity(spec: GmailCardSpec): Identity {
  const reader = useContext(ToolTextContext);
  const readerRef = useRef(reader);
  readerRef.current = reader;
  const [identity, setIdentity] = useState<Identity>({ state: 'loading' });
  useEffect(() => {
    let active = true;
    setIdentity({ state: 'loading' });
    resolveIdentity(spec, readerRef.current).then(
      id => { if (active) setIdentity({ state: 'ready', id }); },
      e => { if (active) setIdentity({ state: 'error', error: errorText(e) }); },
    );
    return () => { active = false; };
  }, [spec.call.id, spec.call.toolTextHash, spec.result.id, spec.result.toolTextHash, spec.kind]);
  return identity;
}

export function GmailCards({ specs }: { specs: readonly GmailCardSpec[] }) {
  return <>{specs.map(spec => <GmailCard key={spec.key} spec={spec} />)}</>;
}

function GmailCard({ spec }: { spec: GmailCardSpec }) {
  const command = useContext(GoogleCardsContext);
  const support = useCardsSupport(command);
  const identity = useIdentity(spec);
  const sent = useContext(SentDraftsContext);
  if (identity.state === 'error') return <CardError kind={spec.kind} message={identity.error} />;
  if (identity.state === 'loading' || support.state === 'checking') return <Shell kind={spec.kind} label={spec.kind === 'draft' ? 'Draft' : 'Email'} status={<Status icon="spin" text="Loading" />}><p className="gmail-card-note" role="status">Loading email…</p></Shell>;
  const live = support.state === 'supported' ? command : undefined;
  const note = support.state === 'outdated' ? <Note>{OUTDATED}{support.error && <> ({support.error})</>}</Note> : support.state === 'none' ? <Note>{OUTDATED}</Note> : null;
  if (spec.kind === 'read') return <ReadCard spec={spec} id={identity.id} command={live} note={note} />;
  return <DraftCard spec={spec} id={identity.id} command={live} note={note} sentByTool={sent.has(identity.id.draftId!)} />;
}

function CardError({ kind, message }: { kind: 'read' | 'draft'; message: string }) {
  return <Shell kind={kind} label={kind === 'draft' ? 'Draft' : 'Email'} status={null}><p className="gmail-card-error" role="alert"><AlertCircle size={14} aria-hidden="true" /><span>{message}</span></p></Shell>;
}

// ---- Shared pieces --------------------------------------------------------------------------

const Note = ({ children }: { children: React.ReactNode }) => <p className="gmail-card-note" role="note">{children}</p>;

function Status({ icon, text }: { icon?: 'spin' | 'check'; text: string }) {
  return <span className="gmail-card-status" role="status">{icon === 'spin' && <LoaderCircle size={12} className="gmail-card-spin" aria-hidden="true" />}{icon === 'check' && <Check size={12} aria-hidden="true" />}{text}</span>;
}

function Shell({ kind, label, account, status, phase, children }: { kind: 'read' | 'draft'; label: string; account?: string; status: React.ReactNode; phase?: string; children: React.ReactNode }) {
  return <section className="gmail-card" data-kind={kind} data-phase={phase} aria-label={kind === 'draft' ? 'Email draft' : 'Email'}>
    <header className="gmail-card-bar">
      <Mail size={14} aria-hidden="true" className="gmail-card-icon" />
      <span className="gmail-card-label">{label}</span>
      {account && <span className="gmail-card-account">{account}</span>}
      <span className="gmail-card-bar-end">{status}</span>
    </header>
    {children}
  </section>;
}

function Attachments({ files }: { files?: readonly CardAttachment[] }) {
  if (!files?.length) return null;
  return <ul className="gmail-card-attachments" aria-label="Attachments">{files.map((f, i) => <li key={i} className="gmail-card-chip" title={f.mime_type}>
    <Paperclip size={12} aria-hidden="true" /><span className="gmail-card-chip-name">{f.filename || 'Attachment'}</span>{f.size != null && <small>{formatBytes(f.size)}</small>}
  </li>)}</ul>;
}

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return <div className="gmail-row"><span className="gmail-row-label">{label}</span><div className="gmail-row-value">{children}</div></div>;
}

const when = (value?: string) => {
  if (!value) return '';
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? value : d.toLocaleString('en-US', { dateStyle: 'medium', timeStyle: 'short' });
};

// ---- Read card ------------------------------------------------------------------------------

function ReadCard({ spec, id, command, note }: { spec: GmailCardSpec; id: CardIdentity; command?: GoogleCommand; note: React.ReactNode }) {
  const reader = useContext(ToolTextContext);
  const readerRef = useRef(reader);
  readerRef.current = reader;
  const [state, setState] = useState<{ reply?: MessageReply; error?: string }>({});
  useEffect(() => {
    let active = true;
    setState({});
    if (command) {
      command('gmail_card_message', { account: id.account, ...(id.messageId ? { message_id: id.messageId } : { thread_id: id.threadId }) })
        .then(reply => { if (active) setState({ reply: reply as MessageReply }); }, e => { if (active) setState({ error: errorText(e) }); });
    } else {
      // Without the host the tool's own result is the only source; an unreadable one means no card.
      readFullText(spec.result, readerRef.current).then(text => {
        const payload = resultPayload(text) as MessageReply | undefined;
        if (!active) return;
        if (payload && (payload.body !== undefined || payload.messages)) setState({ reply: payload }); else setState({ error: 'The email is not available in this tool result.' });
      }, e => { if (active) setState({ error: errorText(e) }); });
    }
    return () => { active = false; };
  }, [command, id.account, id.messageId, id.threadId, spec.result.id, spec.result.toolTextHash]);
  if (state.error) return <><CardError kind="read" message={state.error} />{note}</>;
  if (!state.reply) return <Shell kind="read" label="Email" status={<Status icon="spin" text="Loading" />}><p className="gmail-card-note" role="status">Loading email…</p></Shell>;
  const messages = messagesOf(state.reply);
  const account = state.reply.account ?? id.account;
  return <Shell kind="read" label={messages.length > 1 ? `Thread · ${messages.length} messages` : 'Email'} account={account} status={null}>
    {messages.length === 0 ? <p className="gmail-card-note">This thread has no messages.</p> : <ThreadMessages messages={messages} />}
    {note}
  </Shell>;
}

function ThreadMessages({ messages }: { messages: CardMessage[] }) {
  const [open, setOpen] = useState<ReadonlySet<number>>(() => new Set([messages.length - 1]));
  const toggle = (i: number) => setOpen(prev => { const next = new Set(prev); if (!next.delete(i)) next.add(i); return next; });
  if (messages.length === 1) return <MessageBody message={messages[0]} />;
  return <div className="gmail-thread">{messages.map((m, i) => open.has(i)
    ? <div className="gmail-thread-item" data-open="true" key={m.id ?? i}>
        {i !== messages.length - 1 && <button type="button" className="gmail-thread-collapse" aria-expanded="true" onClick={() => toggle(i)}><ChevronDown size={14} aria-hidden="true" />Collapse message from {senderName(m.from)}</button>}
        <MessageBody message={m} />
      </div>
    : <button type="button" key={m.id ?? i} className="gmail-thread-row" aria-expanded="false" onClick={() => toggle(i)}>
        <ChevronRight size={14} aria-hidden="true" />
        <strong>{senderName(m.from)}</strong>
        <time>{when(m.date)}</time>
        <span className="gmail-thread-snippet">{snippet(m.body)}</span>
      </button>)}</div>;
}

const senderName = (from?: string) => (from ?? 'Unknown sender').replace(/\s*<[^>]*>\s*$/, '').replace(/^"|"$/g, '') || from || 'Unknown sender';
const snippet = (body?: string) => (body ?? '').replace(/\s+/g, ' ').trim().slice(0, 140);
const LONG_BODY_CHARS = 700, LONG_BODY_LINES = 12;
const isLong = (body: string) => body.length > LONG_BODY_CHARS || body.split('\n').length > LONG_BODY_LINES;

function MessageBody({ message }: { message: CardMessage }) {
  const [expanded, setExpanded] = useState(false);
  const body = message.body ?? '';
  const long = isLong(body);
  return <div className="gmail-message">
    <h4 className="gmail-subject">{message.subject || '(no subject)'}</h4>
    <div className="gmail-rows">
      <Row label="From"><span>{message.from || 'Unknown sender'}</span>{message.date && <time className="gmail-date">{when(message.date)}</time>}</Row>
      {message.to && <Row label="To">{message.to}</Row>}
      {message.cc && <Row label="Cc">{message.cc}</Row>}
    </div>
    <div className="gmail-body" data-clamped={long && !expanded ? 'true' : undefined}>{body || <em>(no text)</em>}</div>
    {long && <button type="button" className="gmail-more" aria-expanded={expanded} onClick={() => setExpanded(v => !v)}>{expanded ? 'Show less' : 'Show more'}</button>}
    {message.truncated && <p className="gmail-card-note">The body was shortened by Gmail’s tool limit.</p>}
    {message.warnings?.map((w, i) => <p key={i} className="gmail-card-note">{w}</p>)}
    <Attachments files={message.attachments} />
  </div>;
}

// ---- Draft card -----------------------------------------------------------------------------

type Fields = { to: string; cc: string; bcc: string; subject: string; body: string };
type Phase = 'loading' | 'idle' | 'saving' | 'sending' | 'saved' | 'sent' | 'missing' | 'readonly';
const toFields = (v: DraftView): Fields => ({ to: joinAddresses(v.to), cc: joinAddresses(v.cc), bcc: joinAddresses(v.bcc), subject: v.subject ?? '', body: v.body ?? '' });
const sameFields = (a: Fields, b: Fields) => a.to === b.to && a.cc === b.cc && a.bcc === b.bcc && a.subject === b.subject && a.body === b.body;

function DraftCard({ spec, id, command, note, sentByTool }: { spec: GmailCardSpec; id: CardIdentity; command?: GoogleCommand; note: React.ReactNode; sentByTool: boolean }) {
  const draftId = id.draftId!;
  const services = !!id.services;
  const reader = useContext(ToolTextContext);
  const readerRef = useRef(reader);
  readerRef.current = reader;
  const [view, setView] = useState<DraftView | null>(null);
  const [fields, setFields] = useState<Fields>({ to: '', cc: '', bcc: '', subject: '', body: '' });
  const [baseline, setBaseline] = useState<Fields>(fields);
  const [phase, setPhase] = useState<Phase>('loading');
  const [error, setError] = useState('');
  const [showBcc, setShowBcc] = useState(false);
  const [recipients, setRecipients] = useState('');
  const account = view?.account ?? id.account;

  const apply = (v: DraftView) => { setView(v); const f = toFields(v); setFields(f); setBaseline(f); if (f.bcc) setShowBcc(true); };

  useEffect(() => {
    let active = true;
    setError('');
    const fromInput = async () => {
      const text = await readFullText(spec.call, readerRef.current);
      const v = draftFromInput(text, draftId);
      if (!v) throw new Error('The draft call has no readable input.');
      return v;
    };
    if (sentByTool || !command || services) {
      setPhase('loading');
      fromInput().then(v => {
        if (!active) return;
        apply(v);
        setRecipients([...(v.to ?? []), ...(v.cc ?? []), ...(v.bcc ?? [])].join(', '));
        setPhase(sentByTool ? 'sent' : 'readonly');
      }, e => { if (active) { setError(errorText(e)); setPhase('readonly'); } });
    } else {
      setPhase('loading');
      command('gmail_card_draft_get', { account: id.account, draft_id: draftId }).then(reply => {
        if (!active) return;
        const v = reply as DraftView;
        if (v.missing) { setView(v); setPhase('missing'); return; }
        apply(v); setPhase('idle');
      }, e => {
        if (!active) return;
        // Loud, never blank: show what the tool call carried, with the error, and no live Save/Send.
        const message = errorText(e);
        fromInput().then(v => { if (!active) return; apply(v); setError(message); setPhase('readonly'); },
          () => { if (active) { setError(message); setPhase('readonly'); } });
      });
    }
    return () => { active = false; };
  }, [command, sentByTool, services, draftId, id.account, spec.call.id, spec.call.toolTextHash]);

  const savedTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(savedTimer.current), []);

  const dirty = !sameFields(fields, baseline);
  const busy = phase === 'saving' || phase === 'sending';
  const editable = !!command && !sentByTool && (phase === 'idle' || phase === 'saved' || busy);
  const set = (key: keyof Fields) => (value: string) => { setFields(f => ({ ...f, [key]: value })); if (phase === 'saved') setPhase('idle'); };

  const persist = async (): Promise<DraftView | 'missing'> => {
    const reply = await command!('gmail_card_draft_save', {
      account: account, draft_id: draftId, to: splitAddresses(fields.to), cc: splitAddresses(fields.cc), bcc: splitAddresses(fields.bcc), subject: fields.subject, body: fields.body,
    }) as DraftView;
    if (reply.missing) return 'missing';
    apply(reply);
    return reply;
  };
  const save = async () => {
    setError(''); setPhase('saving');
    try {
      const out = await persist();
      if (out === 'missing') { setPhase('missing'); return; }
      setPhase('saved');
      clearTimeout(savedTimer.current);
      savedTimer.current = setTimeout(() => setPhase(p => p === 'saved' ? 'idle' : p), 2500);
    } catch (e) { setError(errorText(e)); setPhase('idle'); }
  };
  const send = async () => {
    setError(''); setPhase('sending');
    try {
      let current: DraftView | undefined = view ?? undefined;
      if (dirty) {
        const out = await persist();
        if (out === 'missing') { setPhase('missing'); return; }
        current = out;
      }
      await command!('gmail_card_draft_send', { account, draft_id: draftId });
      const who = current ?? view;
      setRecipients([...(who?.to ?? splitAddresses(fields.to)), ...(who?.cc ?? splitAddresses(fields.cc)), ...(who?.bcc ?? splitAddresses(fields.bcc))].join(', '));
      setPhase('sent');
    } catch (e) { setError(errorText(e)); setPhase('idle'); }
  };

  if (phase === 'loading') return <Shell kind="draft" label="Draft" account={id.account} status={<Status icon="spin" text="Loading" />}><p className="gmail-card-note" role="status">Loading draft…</p></Shell>;
  if (phase === 'missing') return <Shell kind="draft" label="Draft" account={account} phase="missing" status={null}>
    <p className="gmail-card-note" role="status">This draft is no longer in Gmail — it was sent or deleted.</p>
    <DraftFields fields={fields} showBcc={showBcc} setShowBcc={setShowBcc} set={set} readOnly view={view} />
    {note}
  </Shell>;
  const status = phase === 'saving' ? <Status icon="spin" text="Saving…" /> : phase === 'sending' ? <Status icon="spin" text="Sending…" />
    : phase === 'saved' ? <Status icon="check" text="Saved to Gmail" /> : phase === 'sent' ? <Status icon="check" text="Sent" /> : dirty && editable ? <Status text="Unsaved changes" /> : null;
  return <Shell kind="draft" label="Draft" account={account} phase={phase} status={status}>
    <DraftFields fields={fields} showBcc={showBcc} setShowBcc={setShowBcc} set={set} readOnly={!editable || busy} bodyLocked={!!view?.has_html && editable} view={view} />
    {view?.has_html && editable && <p className="gmail-card-note">This draft has formatting. Edit the body in Gmail; you can still change recipients and subject here.</p>}
    <Attachments files={view?.attachments?.length ? view.attachments : id.attachmentNames?.map(filename => ({ filename }))} />
    {services && phase === 'readonly' && <p className="gmail-card-note" role="status">Saved as a draft in Gmail — open Gmail to send.</p>}
    {phase === 'sent' && <p className="gmail-card-sent" role="status"><Check size={14} aria-hidden="true" /><span>Sent{recipients ? <> to {recipients}</> : null}</span></p>}
    {error && <p className="gmail-card-error" role="alert"><AlertCircle size={14} aria-hidden="true" /><span>{error}</span></p>}
    {editable && <div className="gmail-actions">
      <Button type="button" variant="outline" size="sm" disabled={!dirty || busy} onClick={() => void save()}>{phase === 'saving' && <LoaderCircle size={14} className="gmail-card-spin" aria-hidden="true" />}Save to Gmail</Button>
      <Button type="button" size="sm" disabled={busy} onClick={() => void send()}>{phase === 'sending' && <LoaderCircle size={14} className="gmail-card-spin" aria-hidden="true" />}Send</Button>
    </div>}
    {phase !== 'sent' && !services && note}
  </Shell>;
}

/** Single-line semantics (no Enter) that wraps and grows instead of clipping long addresses and subjects. */
function AutoField({ className = '', value, onValue, ...rest }: { className?: string; value: string; onValue: (v: string) => void } & Omit<React.ComponentProps<'textarea'>, 'value' | 'onChange'>) {
  const ref = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${el.scrollHeight}px`;
  }, [value]);
  return <textarea ref={ref} rows={1} className={`gmail-input gmail-field ${className}`} value={value} onChange={e => onValue(e.target.value.replace(/\n/g, ' '))} onKeyDown={e => { if (e.key === 'Enter') e.preventDefault(); }} {...rest} />;
}

function DraftFields({ fields, set, readOnly, bodyLocked = false, showBcc, setShowBcc, view }: {
  bodyLocked?: boolean; fields: Fields; set: (key: keyof Fields) => (value: string) => void; readOnly: boolean; showBcc: boolean; setShowBcc: (v: boolean) => void; view: DraftView | null;
}) {
  const area = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    const el = area.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${el.scrollHeight}px`;
  }, [fields.body]);
  const input = (key: 'to' | 'cc' | 'bcc', label: string) => readOnly && !fields[key] && key !== 'to' ? null : <Row label={label}>
    <AutoField aria-label={label} autoComplete="off" spellCheck={false} placeholder={readOnly ? undefined : "name@example.com, …"} value={fields[key]} readOnly={readOnly} onValue={set(key)} />
  </Row>;
  return <div className="gmail-message">
    <div className="gmail-rows">
      {view?.from && <Row label="From"><span>{view.from}</span></Row>}
      {input('to', 'To')}
      {input('cc', 'Cc')}
      {(showBcc || fields.bcc) ? input('bcc', 'Bcc') : !readOnly && <Row label=""><button type="button" className="gmail-more" onClick={() => setShowBcc(true)}>Bcc</button></Row>}
    </div>
    <AutoField className="gmail-input-subject" aria-label="Subject" placeholder="Subject" value={fields.subject} readOnly={readOnly} onValue={set('subject')} />
    <textarea ref={area} className="gmail-input gmail-textarea" aria-label="Body" rows={4} placeholder="Message" value={fields.body} readOnly={readOnly || bodyLocked} onChange={e => set('body')(e.target.value)} />
  </div>;
}
