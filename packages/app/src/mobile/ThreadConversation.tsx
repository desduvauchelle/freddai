import { useEffect, useRef, useState } from 'react';
import { ArrowDown, ArrowUp, Loader2 } from 'lucide-react';
import { ThreadTranscript } from '../conversation/ThreadTranscript';
import { scrollBehavior } from '../motion/scroll-behavior';
import { ThreadHandoffCard } from '../conversation/ThreadHandoffCard';
import { unsupportedHandoffResolve } from '../conversation/handoff';
import { PreviewContext, PreviewExternalContext } from '../conversation/localhostPreview';
import { observeTranscriptSize } from '../desktop/transcriptPin';
import { describeRequest, Permission } from '../desktop/AgentRequest';
import { ApprovalContext, approvalThreadContext } from '../desktop/ApprovalContext';
import { formatProjectName } from '../projectName';
import type { CompanionClient, CompanionSnapshot, CompanionThread } from './companion';
import { MobileComposer, type MobileComposerControls, type MobileComposerProps } from './MobileComposer';
import { assistantLabel } from './native-home';
import { MessageQueue } from './MessageQueue';
import { UsageNotice } from '../conversation/UsageNotice';
import { previewOpen, previewOpenExternal } from './native-client';
import type { Outgoing } from './outbox';
import { useHistoryPager } from '../conversation/use-history-pager';
import { shouldAutoLoadOlder, userScrolledUp } from './transcript-continuity';
import { useThreadHistory } from './use-thread-history';
import { buildReply, composerOptions, deriveThreadTask, outgoingPreview, respondToRequest, threadQueue } from './thread-conversation-logic';
import './thread-conversation.css';

/** What the embedding app owns for a conversation: the phone-side outbox (delivery, retry) and the snapshot poll. */
export type ThreadConversationServices = {
  outgoing: readonly Outgoing[];
  /** Persists and queues a reply for delivery. Throws when it cannot be saved on the device. */
  enqueue: (message: Outgoing) => void;
  /** The send-time classification (`true`: a chat bubble that starts a turn; `false`: goes to the host queue). */
  classify: (thread: string, id: string) => boolean;
  /** Fetches a fresh snapshot now (after an approval, a queue action). */
  refresh: () => void;
  /**
   * The shared composer's controls for this thread (access mode, agent / model, files, Stop), built from the app's own
   * state keyed by the thread id, so the embedded composer behaves exactly like the full-screen one. `onError` shows a
   * failure in the conversation's footer.
   */
  composer: (threadId: string, task: CompanionThread | undefined, onError: (message: string) => void) => EmbeddedComposer;
};

export type EmbeddedComposer = MobileComposerControls & {
  /** Drops the staged files once a reply carrying them is saved. */
  clearFiles: () => void;
  /** Whether a reply can be sent now (the host's answer, or a replacement chosen for a removed connection). */
  canReply: boolean;
  stop?: MobileComposerProps['stop'];
};

/**
 * One conversation, embedded in a panel of its own (the board chat column): history, transcript, approval card,
 * handoff card, queue and the shared web composer (MobileComposer). It never touches the native shell: on iOS the full-screen
 * conversation uses the native header and composer, this one always uses web ones.
 * It builds replies, the "starting" view and approval answers with the same helpers as MobileApp's own conversation screen.
 */
export function ThreadConversation({ threadId, client, data, connected, services, onVisible, projectName }: {
  threadId: string; client: CompanionClient; data: CompanionSnapshot; connected: boolean; services: ThreadConversationServices;
  /** Told which thread is on screen (null when it leaves), so the app can ask the host for its full messages. */
  onVisible?: (id: string | null) => void;
  projectName?: (name: string | null | undefined) => string;
}) {
  const { pendingMessages, task } = deriveThreadTask(data.threads, services.outgoing, threadId);
  const [draft, setDraft] = useState(''), [working, setWorking] = useState(false), [error, setError] = useState('');
  const [showLatest, setShowLatest] = useState(false);
  const viewport = useRef<HTMLDivElement>(null), nearBottom = useRef(true), last = useRef({ top: 0, height: 0 });
  const history = useThreadHistory(task, client, viewport);
  const pager = useHistoryPager(viewport, task?.id, history), loadingOlder = history.loading || pager.paging;
  useEffect(() => { onVisible?.(threadId); return () => onVisible?.(null); }, [threadId, onVisible]);
  useEffect(() => { setDraft(''); setError(''); }, [threadId]);
  useEffect(() => {
    const el = viewport.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight; nearBottom.current = true; setShowLatest(false);
    return observeTranscriptSize(el, () => { if (nearBottom.current) el.scrollTop = el.scrollHeight; });
  }, [threadId]);

  const project = data.projects.find(p => p.id === task?.project);
  const assistant = project?.assistants?.find(a => a.id === task?.agent);
  const name = projectName ?? ((value: string | null | undefined) => formatProjectName(value, data.threadList?.projectNameUppercase));
  const busy = !!task && ['starting', 'running', 'waiting'].includes(task.status);
  const loading = task?.messagesLoaded === false;
  const { canReply, ...composer } = services.composer(threadId, task, setError);
  const canSend = connected && !working && !composer.staging && !!draft.trim() && canReply && !loading;
  const { queueMessages, pendingQueueIds } = threadQueue(task, pendingMessages);

  function send(steer = false) {
    if (!task || !canSend) return;
    const id = crypto.randomUUID();
    const options = { ...composerOptions(composer.selection, composer.sendPermission, composer.provider ?? task.provider, composer.ownerPick), ...(steer && { steer }) };
    try { services.enqueue(buildReply({ task, outgoing: services.outgoing, id, prompt: draft, startsTurn: steer || services.classify(task.id, id), options, attachments: [...composer.files] })); }
    catch (e) { setError(e instanceof Error ? e.message : String(e)); return; }
    if (composer.sendPermission) composer.onPermissionSent?.();
    composer.clearFiles(); setDraft(''); setError(''); nearBottom.current = true;
  }
  async function respond(allow: boolean, answers: Record<string, unknown>, scope?: 'session') {
    if (!connected || working || !task?.pending) throw new Error('Decision could not be sent. Try again when connected.');
    setError(''); setWorking(true);
    try { await respondToRequest(client, task, allow, answers, scope); services.refresh(); }
    catch (e) { setError(e instanceof Error ? e.message : String(e)); throw e; }
    finally { setWorking(false); }
  }
  /** Rejects (never a silent no-op) so the queue row shows the failure inline; the row owns the pending state, so no global `working` dim. */
  async function queueAction(action: 'pause' | 'resume' | 'delete' | 'clear' | 'steer' | 'interrupt' | 'edit', message?: string, prompt?: string) {
    if (!client.queue || !connected) throw new Error(!client.queue ? 'This host does not support queue actions. Update Freddai on the Mac.' : 'Not connected to your Mac.');
    const thread = threadId;
    console.info(JSON.stringify({ event: 'companion.queue_action', phase: 'start', action, thread, message }));
    try { await client.queue({ thread, action, message, prompt }); services.refresh(); console.info(JSON.stringify({ event: 'companion.queue_action', phase: 'ok', action, thread, message })); return true; }
    catch (e) { console.error(JSON.stringify({ event: 'companion.queue_action', phase: 'failed', action, thread, message, error: String(e) })); throw e; }
  }

  return <div className="thread-conversation" data-testid="thread-conversation">
    <div className="thread-conversation-scroll" ref={viewport} onScroll={() => {
      const el = viewport.current;
      if (!el) return;
      const now = { top: el.scrollTop, height: el.scrollHeight }, upward = userScrolledUp(last.current, now);
      last.current = now;
      const gap = el.scrollHeight - el.scrollTop - el.clientHeight; nearBottom.current = gap < 80; setShowLatest(gap > 200);
      if (shouldAutoLoadOlder({ upward, scrollTop: el.scrollTop, error: !!history.error, notLive: false, loaded: !loading })) pager.reachedTop();
    }}>
      {history.hasOlder && <div className="companion-history-pages">
        {history.error && <p role="alert">{history.error}</p>}
        <button type="button" className="companion-history-load" disabled={loadingOlder} aria-busy={loadingOlder} onClick={() => { nearBottom.current = false; void pager.load(); }}>{loadingOlder ? <Loader2 size={16} className="companion-spin" aria-hidden /> : <ArrowUp size={16} aria-hidden />}{loadingOlder ? 'Loading older messages…' : history.error ? 'Try again' : 'Load older messages'}</button>
      </div>}
      {task && <ThreadHandoffCard threadId={task.id} handoffs={data.vault_handoffs} disabled={!connected} resolve={client.handoffResolve ?? unsupportedHandoffResolve} />}
      {!task ? <p className="thread-conversation-status" role="status">Starting the chat…</p>
        : loading ? <p className="thread-conversation-status" role="status" aria-busy="true">Loading conversation…</p>
        : <PreviewContext.Provider value={(url, opts) => previewOpen(task.id, url, opts?.start)}><PreviewExternalContext.Provider value={url => previewOpenExternal(task.id, url).then(() => ({ where: 'mac' as const }))}>
          <ThreadTranscript masterChief={project?.kind === "commander"} key={task.id} density="compact" dismissedCallbacks={task.dismissed_callbacks} onDismissCallbacks={client.dismissCallbacks ? ids => client.dismissCallbacks!({ thread: task.id, ids }) : undefined} messages={history.messages} tasks={task.tasks} active={busy} pending={outgoingPreview(pendingMessages, task, connected)}
            agentName={assistant ? assistantLabel(assistant) : undefined} googleCommand={client.googleCommand}
            readToolText={client.toolText ? (message, offset, hash) => client.toolText!(task.id, message, offset, hash) : undefined}
            readGeneratedFile={client.generatedFile ? (href, offset, length) => client.generatedFile!(task.id, href, offset, length) : undefined}
            threadId={task.id} fetchMessage={client.message ? id => client.message!(task.id, id) : undefined} onJumpStart={() => { nearBottom.current = false; }}>
            {task.error && <p role="alert">{task.error}</p>}
            {task.pending && <fieldset disabled={!connected || working} key={JSON.stringify(task.pending.request_id ?? task.pending.id)}><Permission pending={task.pending} provider={task.provider || ''} context={(() => { const t = approvalThreadContext(task, describeRequest(task.pending, task.provider || '').why); return <ApprovalContext title={task.title} projectName={name(project?.name)} doingNow={t.doingNow} why={t.why} />; })()} onReply={respond} /></fieldset>}
            {task.queueError && !task.queue?.length && <p role="alert">{task.queueError}</p>}
            {task.status !== 'failed' && !canReply && !task.pending && !busy && !pendingMessages.length && (composer.agentMissing ? <p role="status">{task.agentDisabled ? 'Account disabled. Enable it in Settings → Agents & accounts on your Mac.' : 'Connection removed.'} Choose a connection below to continue this thread.</p> : <p>This thread cannot take replies. Open it full screen or start a new chat.</p>)}
          </ThreadTranscript>
        </PreviewExternalContext.Provider></PreviewContext.Provider>}
    </div>
    <button type="button" className="thread-conversation-latest" data-visible={showLatest} aria-label="Jump to latest message" tabIndex={showLatest ? 0 : -1} aria-hidden={!showLatest} onClick={() => viewport.current?.scrollTo({ top: viewport.current.scrollHeight, behavior: scrollBehavior() })}><ArrowDown size={18} /></button>
    <div className="thread-conversation-footer">
      {error && <p className="thread-conversation-error" role="alert">{error}</p>}
      {task && <UsageNotice key={`notice:${task.id}`} text={task.queueNotice} />}
      {task && !!queueMessages.length && <MessageQueue key={task.id} messages={queueMessages} pendingIds={pendingQueueIds} active={busy} paused={task.queuePaused} pauseReason={task.queuePauseReason} error={task.queueError} disabled={!connected || working || !client.queue} onAction={queueAction} />}
      <MobileComposer {...composer} mode="reply" busy={busy} onSend={steer => send(steer)} canSend={canSend} draft={draft} onDraftChange={setDraft} />
    </div>
  </div>;
}
