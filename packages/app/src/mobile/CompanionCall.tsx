import { useEffect, useEffectEvent, useMemo, useRef, useState, type ReactNode } from 'react';
import { callPhase, callPhaseLabel } from '../desktop/callPhase';
import { createPortal } from 'react-dom';
import { Phone } from 'lucide-react';
import { Button } from '@freddai/ui/components/button';
import '../call-start.css';
import { VoiceCallController, STANDBY_NOT_CAUGHT_LINE, loadCallPrefs, loadCallSpeak, type CallAttachmentView, type CallSendOptions, type CallThread, threadFailure } from '../desktop/voiceCall';
import type { CallFocus } from '../conversation/callFocus';
import { useSpeechOutput } from '../conversation/speechOutput';
import { CallStage, useCallStage } from '../desktop/CallStage';
import { CallReturnPill } from '../desktop/CallReturnPill';
import { Dormouse } from '../desktop/Dormouse';
import { MASCOT_PRIORITY } from '../desktop/mascot-state';
import { ThreadTranscript, type PendingOutgoing } from '../conversation/ThreadTranscript';
import type { Attachment, Message } from '../desktop/types';
import type { CompanionClient, CompanionThread } from './companion';
import { companionCallIo } from './companion-call';
import { callDebugEvent, callDebugSession, flushCallDebug, startCallDebug, stopCallDebug, useCallDebugActive } from '../conversation/callDebug';
import { discardFiles, useNativeShell, type NativeCallState, type NativeFile } from './native-shell';

/** Window event the native call controls (which replace the thread's composer) use to act on the thread's call. Detail: `hangup` | `mute` | `speak` | `listenOnly` | `callRetry` | `callDismissError`. */
export const CALL_CONTROL_EVENT = 'freddai:call-control';
/** Window event for the call's "+" button. Detail is the native thread action: `{ action: 'callAttach', files }` (picked and validated natively), `{ action: 'callAttachRemove' | 'callAttachRetry', path }` (chip taps). */
export const CALL_ATTACHMENT_EVENT = 'freddai:call-attachment';
export type CallAttachmentAction = { action?: unknown; files?: unknown; path?: unknown };
import { logCall, reportCallProblem, reportCallBlocked } from './call-diagnostics';
import { THREAD_LOADING_REASON, threadCallBlockedReason } from './call-guard';
import { createFirstTextTracker, mergeReplyFeed, useCallReplyFeed } from './call-reply-feed';

/** Shared fallback so a missing `snapshot.attachments` never hands the parent a fresh array each render. */
const NO_ATTACHMENTS: CallAttachmentView[] = Object.freeze([]) as unknown as CallAttachmentView[];

export function CompanionCall({ masterChief, client, thread, ready, connected, sendText, onActive, foreground = true, diagContext, onStart, onReturn, agent, messages, pending, callDelivery, syncError, modelLabel, modelPicker, onStage, onCallState, onKeepNotes, startRequest, onStartRequest, transcriptExtra, callFocus }: {
  /** The composer's own agent picker: its label for the native call button, the element for the web call controls. */
  modelLabel?: string;
  modelPicker?: ReactNode;
  masterChief?: boolean;
  client: CompanionClient; thread?: CompanionThread; ready?: boolean; connected: boolean;
  /** `attachments` are the files picked during the call, already uploaded to the Mac (the same ids a typed message with attachments carries). */
  /** Master Chief / manager destination only: reads the phone's focus (`getFocus`) and feeds the chip. Absent for ordinary threads. */
  callFocus?: { get: () => CallFocus | null; focus: CallFocus | null };
  sendText: (text: string, attachments?: Attachment[], options?: CallSendOptions) => Promise<void>; onActive: (active: boolean) => void;
  foreground?: boolean;
  /** Extra fields for the `call.blocked` diagnostic (screen, commander thread ids...) that only the host screen knows. */
  diagContext?: () => Record<string, unknown>;
  onStart?: () => void;
  /** A thread id another surface (the board chat) wants a call started on, once this call is showing that thread. Same guard and loud failure as the phone button. */
  startRequest?: string | null;
  /** Called once the request was acted on (call started or the problem reported), or gave up waiting. */
  onStartRequest?: () => void;
  onReturn?: () => void;
  syncError?: string;
  /** Agent shown on the call stage (name and avatar mood). */
  agent?: { name: string; mood: number; label: string };
  /** The thread's messages as the thread view shows them (defaults to `thread.messages`). Always this call's own thread, never another. */
  messages?: readonly Message[];
  /** Outgoing messages not yet echoed in `messages` (the first utterance of a new thread). */
  pending?: readonly PendingOutgoing[];
  /** Shown at the end of the call stage's transcript (a chief conversation's inline Yes / No question). */
  transcriptExtra?: ReactNode;
  callDelivery?: { id: string; deliveryError?: string; acknowledged: boolean };
  /** Reports whether the call stage is covering the screen, so the host can hide the native composer. */
  onStage?: (open: boolean) => void;
  /** Native shell: the call controls (timer, Speak, Mute, End, errors) render natively in place of this thread's composer; this reports their state (null when no call). */
  onCallState?: (state: NativeCallState | null) => void;
  /** The user hung up with unsent Just listen notes: put the text in this thread's composer draft (never sent). Return false when that was not possible. */
  onKeepNotes?: (threadId: string | undefined, text: string) => boolean | void;
}) {
  const nativeShell = useNativeShell();
  const speech = useSpeechOutput();
  const busy = ['starting', 'running', 'waiting'].includes(thread?.status || "");
  const latest = useRef<{ id?: string; thread: CallThread }>(null!);
  const current: CallThread = {
    isBusy: () => busy,
    stopTurn: async () => {
      if (!client.action || !thread) throw new Error('Stopping the agent is unavailable.');
      await client.action({ thread: thread.id, action: 'stop' });
    },
    sendText,
    ...(callFocus ? { getFocus: callFocus.get } : {}),
    // The "+" button's files use the composer's own upload (`companion_upload_path`, chunked, from the native attachment tmp folder) and its own cleanup.
    uploadAttachment: client.attachPath ? (file, onProgress) => client.attachPath!(file, onProgress) : undefined,
    discardAttachments: files => discardFiles(files.map(file => file.path)),
  };
  if (!latest.current || (latest.current.id && latest.current.id !== thread?.id)) latest.current = { id: thread?.id, thread: current };
  else { latest.current.id = thread?.id; latest.current.thread = current; }
  const binding = latest.current;
  // Phones and tablets speak replies through the satellite SpeechOutput (Mac voice, device voice as fallback) unless the Speak toggle is off.
  const controller = useMemo(() => new VoiceCallController(speech ? { ...companionCallIo(client), speech } : companionCallIo(client), () => binding.thread,
    speech ? { ...loadCallPrefs(), speak: loadCallSpeak(), local: true } : loadCallPrefs(), undefined, undefined, thread?.id || "companion-new-thread"), [client, nativeShell, binding, speech]);
  const previousThread = useRef(thread?.id);
  useEffect(() => {
    if (previousThread.current && previousThread.current !== thread?.id) void controller.end('thread_change');
    previousThread.current = thread?.id;
  }, [controller, thread?.id]);
  const keepNotes = useRef(onKeepNotes); keepNotes.current = onKeepNotes;
  const notesThread = useRef(thread?.id); notesThread.current = thread?.id;
  useEffect(() => {
    controller.listenNotesSink = text => keepNotes.current ? keepNotes.current(notesThread.current, text) : false;
    return () => { controller.listenNotesSink = undefined; };
  }, [controller]);
  const [callSnapshot, setSnapshot] = useState(controller.getSnapshot());
  // Live reply text: while the call is active the Mac's thin `thread_reply` feed reaches the controller between snapshot polls. A failing feed is shown (feedProblem) and logged, never silent.
  const { feed: replyFeed, problem: feedProblem } = useCallReplyFeed(client, thread?.id, callSnapshot.active);
  const snapshot = { ...callSnapshot, error: callSnapshot.error || syncError || feedProblem || null, deliveryIssue: !!callDelivery?.deliveryError };
  const lastDelivery = useRef(callDelivery);
  useEffect(() => {
    // Acknowledged messages leave the outbox when the host transcript catches up. An
    // unacknowledged message disappearing instead means the user cancelled the send.
    if (!callDelivery && lastDelivery.current?.acknowledged === false) controller.cancelPendingResponse();
    lastDelivery.current = callDelivery;
  }, [controller, callDelivery]);
  // The Mac acknowledged this call's turn: the controller plays the native "sent" chime (once per turn; a failed or still-retrying send never gets here).
  useEffect(() => {
    if (callDelivery?.acknowledged && !callDelivery.deliveryError) controller.confirmSent(callDelivery.id);
  }, [controller, callDelivery?.id, callDelivery?.acknowledged, callDelivery?.deliveryError]);
  useEffect(() => {
    setSnapshot(controller.getSnapshot());
    const off = controller.subscribe(() => setSnapshot(controller.getSnapshot()));
    return () => { off(); void controller.end('teardown'); onActive(false); };
  }, [controller, onActive]);
  useEffect(() => { onActive(snapshot.active); }, [snapshot.active, onActive]);
  useEffect(() => { if (!connected) void controller.end('connection'); }, [connected, controller]);
  const firstText = useMemo(() => createFirstTextTracker(), [controller]);
  useEffect(() => {
    const view = mergeReplyFeed(thread, replyFeed);
    if (thread) firstText(thread.id, view, thread.messages, replyFeed, thread.messagesLoaded !== false);
    controller.observeThread(view);
  }, [controller, busy, thread?.messages, thread?.status, thread?.error, thread?.updated, replyFeed, firstText]);
  const hasTranscribe = !!(client.transcribe || client.transcribeAudio);
  const blockedReason = threadCallBlockedReason({ foreground, connected, thread, ready, hasTranscribe });
  const canStart = !blockedReason;
  const begin = () => {
    if (controller.getSnapshot().active) { onReturn?.(); return; }
    onStart?.();
    void controller.begin();
  };
  const resume = useEffectEvent(begin);
  // A Just listen session left by a connection blip or a controller recreation picks the call up again: nothing was sent, the mode is still on.
  useEffect(() => {
    if (blockedReason || snapshot.active || !controller.canResumeListen()) return;
    logCall('listen_session_resume', { thread: thread?.id ?? null });
    resume();
  }, [controller, blockedReason, snapshot.active, thread?.id]);
  const blockedFields = () => ({ connected, canReply: thread?.canReply, messagesLoaded: thread?.messagesLoaded, hasPending: !!thread?.pending, ready, hasTranscribe, hasThread: !!thread, thread: thread?.id ?? null, ...diagContext?.() });
  const blocked = useEffectEvent((reason: string, source: string) => reportCallBlocked(reason, source, blockedFields()));
  // A start tapped while the thread row is still a loading stub waits for it, then is judged against the loaded row (never the stale one).
  const [startWaiting, setStartWaiting] = useState(false);
  const handleStart = useEffectEvent(() => {
    const guard = { connected, canReply: thread?.canReply, messagesLoaded: thread?.messagesLoaded, ready, hasTranscribe, hasThread: !!thread };
    logCall('thread_guard', { ...guard, blockedReason, active: controller.getSnapshot().active });
    if (blockedReason === THREAD_LOADING_REASON) { setStartWaiting(true); return; }
    if (blockedReason) { blocked(blockedReason, 'CompanionCall.handleStart'); return; }
    begin();
  });
  useEffect(() => {
    if (!startWaiting || blockedReason === THREAD_LOADING_REASON) return;
    setStartWaiting(false);
    if (blockedReason) blocked(blockedReason, 'CompanionCall.handleStart.afterLoad'); else resume();
  }, [startWaiting, blockedReason]);
  useEffect(() => {
    if (!startWaiting) return;
    const timer = setTimeout(() => { setStartWaiting(false); blocked('The thread did not finish loading in time to start the call', 'CompanionCall.handleStart.loadTimeout'); }, 15_000);
    return () => clearTimeout(timer);
  }, [startWaiting]);
  // The board chat asks for a call: wait until this call shows that thread and is in the foreground, then start it like the phone button does.
  useEffect(() => {
    if (!startRequest) return;
    const waiting = thread?.id !== startRequest || !foreground || (blockedReason === 'this thread is still loading');
    if (!waiting) { handleStart(); onStartRequest?.(); return; }
    const timer = setTimeout(() => {
      blocked('The conversation did not open in time to start the call', 'CompanionCall.startRequestTimeout');
      onStartRequest?.();
    }, 15_000);
    return () => clearTimeout(timer);
  }, [startRequest, thread?.id, foreground, blockedReason]);
  useEffect(() => {
    const start = () => handleStart();
    window.addEventListener('freddai:start-call', start);
    return () => window.removeEventListener('freddai:start-call', start);
  }, []);
  const stage = useCallStage(snapshot.active);
  // Native shell: no full-screen stage; the call controls replace the composer in place.
  const inlineNative = nativeShell && !!onCallState;
  const stageOpen = foreground && stage.open && !inlineNative;
  useEffect(() => { onStage?.(stageOpen); }, [stageOpen, onStage]);
  useEffect(() => () => onStage?.(false), [onStage]);
  const phase = callPhase(snapshot, busy);
  const [debugError, setDebugError] = useState<string | null>(null);
  const [debugPending, setDebugPending] = useState(false);
  const nativeError = snapshot.error || snapshot.failed || debugError || snapshot.attachmentError || null;
  // The phone shows recording as a compact button beside the model dropdown (never as text in the status line).
  const debugRecording = useCallDebugActive();
  const debugAvailable = !!client.callDebugSet && !!client.callDebugEvents;
  // A ready turn waiting for a still-uploading file says so in the status caption.
  const nativeLabel = snapshot.standbyNotCaught && snapshot.standbyState === 'waiting' ? STANDBY_NOT_CAUGHT_LINE : snapshot.attaching ? 'Attaching…' : snapshot.voiceLoading && (phase === 'starting' || phase === 'listening') ? 'Loading voice…' : callPhaseLabel(phase);
  const attachAvailable = !!client.attachPath;
  /** Tap on the debug button: the Mac preference and this call's recording change together. The button only ever shows what the Mac confirmed; a failure shows in the call error line. */
  async function toggleDebug() {
    if (!client.callDebugSet || !client.callDebugEvents || debugPending) return;
    const enabled = !callDebugSession();
    setDebugPending(true); setDebugError(null);
    try {
      if (!enabled) await flushCallDebug();
      const result = await client.callDebugSet(enabled, thread?.id);
      logCall('debug_set', { enabled, debug: result.debug, session: result.debugSession });
      if (result.debug && result.debugSession) {
        const session = result.debugSession, events = client.callDebugEvents;
        if (callDebugSession() !== session) {
          startCallDebug({ session, src: 'phone', send: (batch, final) => events(session, batch, final) });
          callDebugEvent('call_debug_started', { session, mid_call: true });
        }
      } else await stopCallDebug();
    } catch (e) {
      const error = e instanceof Error ? e.message : String(e);
      console.error(`companion.call.debug_set_failed ${JSON.stringify({ enabled, error })}`);
      logCall('debug_set_failed', { enabled, error });
      setDebugError(`Could not ${enabled ? 'start' : 'stop'} debug recording: ${error}`);
    } finally { setDebugPending(false); }
  }
  const toggleDebugEvent = useEffectEvent(toggleDebug);
  useEffect(() => { if (!snapshot.active) setDebugError(null); }, [snapshot.active]);
  // Diagnosis log for the call card's model chip: exactly the label handed to the native card (JSON-quoted so empty / whitespace is visible).
  useEffect(() => {
    if (snapshot.active) logCall('native_call_model_label', { modelLabel: modelLabel ?? null, length: modelLabel?.length ?? null, inline: inlineNative });
  }, [snapshot.active, modelLabel, inlineNative]);
  useEffect(() => {
    if (!inlineNative) return;
    onCallState!(snapshot.active ? { listenTap: snapshot.listenTap, micRetry: snapshot.micRetry, active: true, startedAt: snapshot.startedAt, muted: snapshot.muted, phase, inline: foreground, modelLabel, label: nativeLabel, error: nativeError, speakable: !!snapshot.speakable, speak: !!snapshot.speak, canRetry: !!snapshot.failed, listenOnly: !!snapshot.listenOnly, listenSending: !!snapshot.listenSending, listenWords: snapshot.listenWords ?? 0, listenPreview: snapshot.listenPreview ?? '', debugAvailable, debug: debugRecording, attachAvailable, attachments: snapshot.attachments ?? NO_ATTACHMENTS, voiceInterrupt: !!snapshot.bargeInArmed, standby: snapshot.standbyAvailable ? !!snapshot.standby : undefined, standbyState: snapshot.standbyAvailable && snapshot.standby ? snapshot.standbyState ?? undefined : undefined, standbyRepeat: snapshot.standbyAvailable && snapshot.standby && snapshot.standbyRepeat ? true : undefined } : null);
  }, [inlineNative, foreground, modelLabel, snapshot.listenTap, snapshot.micRetry, snapshot.active, snapshot.startedAt, snapshot.muted, snapshot.listenOnly, snapshot.listenSending, snapshot.listenWords, snapshot.listenPreview, snapshot.speakable, snapshot.speak, snapshot.failed, phase, nativeLabel, nativeError, debugAvailable, debugRecording, attachAvailable, snapshot.attachments, snapshot.bargeInArmed, snapshot.standbyAvailable, snapshot.standby, snapshot.standbyState, snapshot.standbyRepeat, onCallState]);
  useEffect(() => () => onCallState?.(null), [onCallState]);
  useEffect(() => {
    if (!inlineNative) return;
    const handle = (event: Event) => {
      const action = (event as CustomEvent<string>).detail;
      const current = controller.getSnapshot();
      if (action === 'hangup') void controller.end();
      else if (action === 'mute') controller.toggleMute();
      else if (action === 'listenOnly') controller.toggleListenOnly('companion');
      else if (action === 'speak') controller.setSpeak(!current.speak);
      else if (action === 'standby') { if (current.active) controller.setStandby(!current.standby); }
      else if (action === 'interruptReply') controller.stopSpeaking();
      else if (action === 'callRetry') controller.retryFailed();
      else if (action === 'callDismissError') { controller.dismissError(); setDebugError(null); }
      else if (action === 'callDebug') void toggleDebugEvent();
    };
    window.addEventListener(CALL_CONTROL_EVENT, handle);
    return () => window.removeEventListener(CALL_CONTROL_EVENT, handle);
  }, [inlineNative, controller]);
  // The call's "+" button: files arrive from the native picker (already validated); chip taps arrive as thread actions. Only the live call takes them.
  useEffect(() => {
    if (!inlineNative) return;
    const handle = (event: Event) => {
      const p = (event as CustomEvent<CallAttachmentAction>).detail;
      if (!controller.getSnapshot().active) return;
      if (p.action === 'callAttach' && Array.isArray(p.files)) {
        const files = p.files as NativeFile[];
        logCall('attach_files', { count: files.length });
        controller.attachFiles(files);
      } else if (typeof p.path === 'string') {
        if (p.action === 'callAttachRemove') controller.removeAttachment(p.path);
        else if (p.action === 'callAttachRetry') controller.retryAttachment(p.path);
      }
    };
    window.addEventListener(CALL_ATTACHMENT_EVENT, handle);
    return () => window.removeEventListener(CALL_ATTACHMENT_EVENT, handle);
  }, [inlineNative, controller]);
  const callError = callSnapshot.error;
  useEffect(() => { if (callError) reportCallProblem(callError); }, [callError]);
  if (!foreground) return snapshot.active && onReturn && !nativeShell
    ? <CallReturnPill floating label={callPhaseLabel(phase)} onReturn={onReturn} onEnd={() => void controller.end()} />
    : null;
  const focusView = callFocus ? { focus: callFocus.focus, locked: snapshot.focusLocked ?? null } : undefined;
  if (snapshot.active && stageOpen) {
    const name = agent?.name || 'Agent';
    return <CallStage variant="screen" modelPicker={modelPicker} speakable={!!snapshot.speakable} density="compact" call={controller} snapshot={snapshot} agentBusy={busy} onEnd={() => void controller.end()} onMinimise={stage.minimise}
      agentName={name} focus={focusView} topInset={nativeShell ? 'max(env(safe-area-inset-top, 0px), 56px)' : undefined}
      avatar={<Dormouse size={96} priority={MASCOT_PRIORITY.hero} mood={agent?.mood ?? 0} label={agent?.label ?? 'Ready'} pauseControl={false} />}>
      <ThreadTranscript masterChief={masterChief} key={thread?.id ?? 'new'} density="compact" messages={messages ?? thread?.messages ?? []} tasks={thread?.tasks} active={busy} pending={pending}
        googleCommand={client.googleCommand}
        threadId={thread?.id} dismissedCallbacks={thread?.dismissed_callbacks} onDismissCallbacks={thread && client.dismissCallbacks ? ids => client.dismissCallbacks!({ thread: thread.id, ids }) : undefined} fetchMessage={thread && client.message ? id => client.message!(thread.id, id) : undefined}
        readToolText={thread && client.toolText ? (message, offset, hash) => client.toolText!(thread.id, message, offset, hash) : undefined}
        readGeneratedFile={thread && client.generatedFile ? (href, offset, length) => client.generatedFile!(thread.id, href, offset, length) : undefined}>{transcriptExtra}</ThreadTranscript>
    </CallStage>;
  }
  if (inlineNative && snapshot.active) return null;
  if (snapshot.active || snapshot.failed) return <div className="companion-call"><CallStage variant="composer" modelPicker={modelPicker} speakable={!!snapshot.speakable} call={controller} snapshot={snapshot} agentBusy={busy} onEnd={() => void controller.end()} onMinimise={stage.minimise} agentName={agent?.name || 'Agent'} avatar={null} focus={focusView} onOpenStage={snapshot.active ? stage.reopen : undefined} /></div>;
  const target = document.getElementById('companion-call-action');
  return target ? createPortal(<Button type="button" variant="ghost" size="icon" className="call-start" aria-label="Start call" title="Start call" disabled={!canStart} onClick={begin}><Phone size={18} /></Button>, target) : null;
}
