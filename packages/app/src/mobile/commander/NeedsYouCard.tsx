import { useState } from 'react';
import { ProjectPill } from '../../ProjectPill';
import { ArrowUp, ArrowUpRight, Check, CircleAlert, Trash2 } from 'lucide-react';
import type { CommanderClient } from '../companion';
import type { Todo } from '../../desktop/commander/api';
import { describeWaiting, type WaitingContext } from '../../desktop/commander/describeWaiting';
import { alsoTitles } from '../../desktop/commander/reviewGroups';
import { ResultMarkdown } from '../../desktop/commander/ResultMarkdown';

const msg = (e: unknown) => e instanceof Error ? e.message : String(e);

/**
 * The mobile "Needs you" card for a to-do waiting on the owner: same view-model as the desktop WaitingCard (`describeWaiting`), in touch sizes.
 * `onReply` sends text into a thread (the app's `client.reply`); without it a decision shows no reply controls.
 */
export function NeedsYouCard({ todo, merged = [], ctx, commander, onChanged, onOpenThread, onReply }: {
  todo: Todo; ctx: WaitingContext;
  /** Other to-dos for the same thread this card also stands for: listed as "Also:", and every answer applies to them too. */ merged?: readonly Todo[]; commander: Pick<CommanderClient, 'saveTodo'>; onChanged: () => void;
  onOpenThread: (id: string) => void; onReply?: (thread: string, text: string) => Promise<void>;
}) {
  const d = describeWaiting({ type: 'todo', todo }, ctx);
  const v = d.todo!;
  const [busy, setBusy] = useState(false), [error, setError] = useState(''), [reply, setReply] = useState('');
  const threadId = v.thread.id, also = alsoTitles(todo.title, merged);
  /** One change for the shown to-do and every merged one; tries all, throws the first failure. */
  async function saveAll(patchFor: (id: string) => Parameters<typeof commander.saveTodo>[0]) {
    const results = await Promise.allSettled([todo, ...merged].map(t => commander.saveTodo(patchFor(t.id))));
    const failed = results.find((r): r is PromiseRejectedResult => r.status === 'rejected');
    if (failed) throw failed.reason;
  }
  const inline = v.replyMode === 'inline' && !!onReply && !!threadId;
  const inThread = v.replyMode === 'in_thread' && !!threadId;

  async function answer(status: 'done' | 'open' | 'dropped') {
    setBusy(true); setError('');
    try {
      await saveAll(id => status === 'done' ? { id, status, completion_basis: 'user_confirmed' } : { id, status });
      onChanged();
    } catch (e) {
      console.error('[commander] to-do answer failed', { id: todo.id, status, error: msg(e) });
      setError(`Couldn't update "${todo.title}": ${msg(e)}`);
    } finally { setBusy(false); }
  }
  /** Sends the answer into the thread first; only then moves the to-do on. Either failure stays on the card and the typed text is kept. */
  async function send(answerText: string) {
    const text = answerText.trim();
    if (!text || !onReply || !threadId) return;
    setBusy(true); setError('');
    try { await onReply(threadId, `Decision on “${v.headline}”: ${text}`); }
    catch (e) {
      console.error('[commander] reply to thread failed', { todo: todo.id, thread: threadId, error: msg(e) });
      setError(`Couldn't send your answer to the thread: ${msg(e)}`); setBusy(false); return;
    }
    try { await saveAll(id => ({ id, status: 'in_progress' })); setReply(''); onChanged(); }
    catch (e) {
      console.error('[commander] to-do update after reply failed', { todo: todo.id, thread: threadId, error: msg(e) });
      setError(`Your answer was sent to the thread, but updating the to-do failed: ${msg(e)}`);
    } finally { setBusy(false); }
  }

  const actions: { label: string; caption: string; tip: string; Icon: typeof Check; variant: string; run: () => void }[] = [
    { label: "Yes, it's done", caption: 'Done', tip: v.tips.yes, Icon: Check, variant: 'yes', run: () => void answer('done') },
    { label: 'Drop it', caption: 'Drop', tip: v.tips.drop, Icon: Trash2, variant: 'ghost', run: () => void answer('dropped') },
  ];
  return <li className="cm-needs-card" data-todo-kind={v.kind} data-tone={d.tone} aria-label={`To-do to review: ${todo.title}`}>
    <div className="cm-needs-thread">
      {threadId && v.thread.live !== 'missing'
        ? <button type="button" className="cm-needs-thread-title" onClick={() => onOpenThread(threadId)}>{v.thread.title || 'Untitled thread'}</button>
        : <span className="cm-needs-thread-title" data-muted>{threadId ? 'Thread no longer available' : 'No linked thread'}</span>}
      {v.age && <span className="cm-needs-age">{v.age}</span>}
    </div>
    <div className="cm-needs-meta">
      <span className="cm-needs-pill" data-tone={d.tone}>{d.tag}</span>
      {v.result?.status && <span className="cm-needs-status">{v.result.status}</span>}
      <ProjectPill name={d.projectName} color={d.projectColor} />
      {!v.thread.quiet && v.thread.live !== 'missing' && <span className="cm-needs-thread-state"><i className="cm-needs-dot" data-live={v.thread.live} aria-hidden="true" />{v.thread.label}</span>}
    </div>
    {also.length > 0 && <p className="cm-needs-checks cm-needs-also">Also: {also.join(' · ')}</p>}
    {v.userQuestion && <p className="cm-needs-question"><strong>{v.userQuestion}</strong></p>}
    {v.ask.short && <p className="cm-needs-ask" title={v.ask.full}><span className="cm-needs-label">You asked</span>{v.ask.short}</p>}
    {v.result && <div className="cm-needs-brief"><span className="cm-needs-label">{v.result.label}</span><ResultMarkdown markdown={v.result.markdown} className="cm-needs-result" moreClassName="cm-needs-more" more="More" less="Less" /></div>}
    {v.checks && <p className="cm-needs-checks">{v.checks}</p>}
    {inline && <div className="cm-needs-decide">
      {v.options.length > 0 && <div className="cm-needs-options" role="group" aria-label="Answer options">
        {v.options.map(o => <button key={o} type="button" className="commander-btn cm-needs-option" data-variant="ghost" disabled={busy} onClick={() => void send(o)}>{o}</button>)}
      </div>}
      <div className="cm-needs-reply">
        <textarea rows={1} aria-label="Answer the thread" placeholder="Answer the thread…" value={reply} disabled={busy} onChange={e => setReply(e.target.value)} />
        <button type="button" className="commander-btn cm-needs-send" data-variant="yes" aria-label="Send answer" disabled={busy || !reply.trim()} onClick={() => void send(reply)}><ArrowUp size={18} aria-hidden="true" /></button>
      </div>
    </div>}
    {inThread && <div className="cm-needs-inthread">
      <p>This thread is waiting on a question or permission inside the thread.</p>
      <button type="button" className="commander-btn cm-needs-answer" data-variant="yes" onClick={() => onOpenThread(threadId!)}>Answer in thread</button>
    </div>}
    {error && <p className="commander-error" role="alert"><CircleAlert size={13} aria-hidden="true" />{error}</p>}
    <div className="cm-needs-actions">
      {actions.map(a => <button key={a.label} type="button" className="cm-needs-action" data-variant={a.variant} aria-label={a.label} title={a.tip} disabled={busy} onClick={a.run}>
        <a.Icon size={18} aria-hidden="true" /><span aria-hidden="true">{a.caption}</span></button>)}
      {threadId && <button type="button" className="cm-needs-action" data-variant="ghost" aria-label="Open thread" title={v.tips.open} onClick={() => onOpenThread(threadId)}>
        <ArrowUpRight size={18} aria-hidden="true" /><span aria-hidden="true">Open</span></button>}
    </div>
  </li>;
}
