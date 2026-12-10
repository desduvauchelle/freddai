import { useEffect, useMemo, useRef, useState } from 'react';
import { callPhase, callPhaseLabel } from '../desktop/callPhase';
import { createPortal } from 'react-dom';
import { Phone } from 'lucide-react';
import { Button } from '@freddai/ui/components/button';
import { VoiceCallController, loadCallPrefs, loadSatelliteSpeak, type CallThread, threadFailure } from '../desktop/voiceCall';
import { useSpeechOutput } from '../conversation/speechOutput';
import { CallStage, useCallStage } from '../desktop/CallStage';
import { Dormouse } from '../desktop/Dormouse';
import { MASCOT_PRIORITY } from '../desktop/mascot-state';
import { ThreadTranscript, type PendingOutgoing } from '../conversation/ThreadTranscript';
import type { Message } from '../desktop/types';
import type { CompanionClient, CompanionThread } from './companion';
import { companionCallIo } from './companion-call';
import { useNativeShell, type NativeCallState } from './native-shell';

/** Window event the native call controls (which replace the thread's composer) use to act on the thread's call. Detail: `hangup` | `mute` | `speak` | `listenOnly` | `callRetry` | `callDismissError`. */
export const CALL_CONTROL_EVENT = 'freddai:call-control';
import { logCall, reportCallProblem } from './call-diagnostics';

export function CompanionCall({ client, thread, ready, connected, sendText, onActive, agent, messages, pending, onStage, onCallState }: {
  client: CompanionClient; thread?: CompanionThread; ready?: boolean; connected: boolean;
  sendText: (text: string) => Promise<void>; onActive: (active: boolean) => void;
  /** Agent shown on the call stage (name and avatar mood). */
  agent?: { name: string; mood: number; label: string };
  /** The thread's messages as the thread view shows them (defaults to `thread.messages`). Always this call's own thread, never another. */
  messages?: readonly Message[];
  /** Outgoing messages not yet echoed in `messages` (the first utterance of a new thread). */
  pending?: readonly PendingOutgoing[];
  /** Reports whether the call stage is covering the screen, so the host can hide the native composer. */
  onStage?: (open: boolean) => void;
  /** Native shell: the call controls (timer, Speak, Mute, End, errors) render natively in place of this thread's composer; this reports their state (null when no call). */
  onCallState?: (state: NativeCallState | null) => void;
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
  };
  if (!latest.current || (latest.current.id && latest.current.id !== thread?.id)) latest.current = { id: thread?.id, thread: current };
  else { latest.current.id = thread?.id; latest.current.thread = current; }
  const binding = latest.current;
  // Phones and tablets speak replies through the satellite SpeechOutput (Mac voice, device voice as fallback) unless the Speak toggle is off.
  const controller = useMemo(() => new VoiceCallController(speech ? { ...companionCallIo(client), speech } : companionCallIo(client), () => binding.thread,
    speech ? { ...loadCallPrefs(), speak: loadSatelliteSpeak(), local: true } : loadCallPrefs(), undefined, undefined, thread?.id || "companion-new-thread"), [client, nativeShell, binding, speech]);
  const previousThread = useRef(thread?.id);
  useEffect(() => {
    if (previousThread.current && previousThread.current !== thread?.id) void controller.end();
    previousThread.current = thread?.id;
  }, [controller, thread?.id]);
  const [snapshot, setSnapshot] = useState(controller.getSnapshot());
  useEffect(() => {
    setSnapshot(controller.getSnapshot());
    const off = controller.subscribe(() => setSnapshot(controller.getSnapshot()));
    return () => { off(); void controller.end(); onActive(false); };
  }, [controller, onActive]);
  useEffect(() => { onActive(snapshot.active); }, [snapshot.active, onActive]);
  useEffect(() => { if (!connected) void controller.end(); }, [connected, controller]);
  useEffect(() => { controller.observeThread({ busy, messages: thread?.messages || [], failed: threadFailure(thread) }); }, [controller, busy, thread?.messages, thread?.status, thread?.error]);
  const hasTranscribe = !!(client.transcribe || client.transcribeAudio);
  const blockedReason = !connected ? 'not connected to your Mac'
    : thread && !thread.canReply ? 'this thread cannot be replied to'
    : thread && thread.messagesLoaded === false ? 'this thread is still loading'
    : !thread && !ready ? 'choose a project and coding agent that are ready on your Mac first'
    : !hasTranscribe ? 'voice transcription is not available from your Mac (enable voice on your Mac)'
    : '';
  const canStart = !blockedReason;
  const guard = { connected, canReply: thread?.canReply, messagesLoaded: thread?.messagesLoaded, ready, hasTranscribe, hasThread: !!thread };
  useEffect(() => {
    const start = () => {
      logCall('thread_guard', { ...guard, blockedReason, active: controller.getSnapshot().active });
      if (blockedReason) { reportCallProblem(blockedReason, guard); return; }
      if (!controller.getSnapshot().active) void controller.begin();
    };
    window.addEventListener('freddai:start-call', start);
    return () => window.removeEventListener('freddai:start-call', start);
  }, [controller, blockedReason]);
  const stage = useCallStage(snapshot.active);
  // Native shell: no full-screen stage; the call controls replace the composer in place.
  const inlineNative = nativeShell && !!onCallState;
  const stageOpen = stage.open && !inlineNative;
  useEffect(() => { onStage?.(stageOpen); }, [stageOpen, onStage]);
  useEffect(() => () => onStage?.(false), [onStage]);
  const phase = callPhase(snapshot, busy);
  const nativeError = snapshot.error || snapshot.failed || null;
  const nativeLabel = snapshot.voiceLoading && !snapshot.muted ? 'Loading voice…' : callPhaseLabel(phase);
  useEffect(() => {
    if (!inlineNative) return;
    onCallState!(snapshot.active ? { active: true, startedAt: snapshot.startedAt, muted: snapshot.muted, phase, inline: true, label: nativeLabel, error: nativeError, speakable: !!snapshot.speakable, speak: !!snapshot.speak, canRetry: !!snapshot.failed, listenOnly: !!snapshot.listenOnly, listenWords: snapshot.listenWords ?? 0, listenPreview: snapshot.listenPreview ?? '' } : null);
  }, [inlineNative, snapshot.active, snapshot.startedAt, snapshot.muted, snapshot.listenOnly, snapshot.listenWords, snapshot.listenPreview, snapshot.speakable, snapshot.speak, snapshot.failed, phase, nativeLabel, nativeError, onCallState]);
  useEffect(() => () => onCallState?.(null), [onCallState]);
  useEffect(() => {
    if (!inlineNative) return;
    const handle = (event: Event) => {
      const action = (event as CustomEvent<string>).detail;
      const current = controller.getSnapshot();
      if (action === 'hangup') void controller.end();
      else if (action === 'mute') controller.toggleMute();
      else if (action === 'listenOnly') controller.toggleListenOnly();
      else if (action === 'speak') controller.setSpeak(!current.speak);
      else if (action === 'callRetry') controller.retryFailed();
      else if (action === 'callDismissError') controller.dismissError();
    };
    window.addEventListener(CALL_CONTROL_EVENT, handle);
    return () => window.removeEventListener(CALL_CONTROL_EVENT, handle);
  }, [inlineNative, controller]);
  const callError = snapshot.error;
  useEffect(() => { if (callError) reportCallProblem(callError); }, [callError]);
  if (snapshot.active && stageOpen) {
    const name = agent?.name || 'Agent';
    return <CallStage variant="screen" density="compact" call={controller} snapshot={snapshot} agentBusy={busy} onEnd={() => void controller.end()} onMinimise={stage.minimise}
      agentName={name} topInset={nativeShell ? 'max(env(safe-area-inset-top, 0px), 56px)' : undefined}
      avatar={<Dormouse size={96} priority={MASCOT_PRIORITY.hero} mood={agent?.mood ?? 0} label={agent?.label ?? 'Ready'} pauseControl={false} />}>
      <ThreadTranscript key={thread?.id ?? 'new'} density="compact" messages={messages ?? thread?.messages ?? []} tasks={thread?.tasks} active={busy} pending={pending}
        googleCommand={client.googleCommand}
        readToolText={thread && client.toolText ? (message, offset, hash) => client.toolText!(thread.id, message, offset, hash) : undefined}
        readGeneratedFile={thread && client.generatedFile ? (href, offset, length) => client.generatedFile!(thread.id, href, offset, length) : undefined} />
    </CallStage>;
  }
  if (inlineNative && snapshot.active) return null;
  if (snapshot.active || snapshot.failed) return <div className="companion-call"><CallStage variant="composer" call={controller} snapshot={snapshot} agentBusy={busy} onEnd={() => void controller.end()} onMinimise={stage.minimise} agentName={agent?.name || 'Agent'} avatar={null} onOpenStage={snapshot.active ? stage.reopen : undefined} /></div>;
  const target = document.getElementById('companion-call-action');
  return target ? createPortal(<Button type="button" variant="ghost" size="icon" aria-label="Start call" title="Start call" disabled={!canStart} onClick={() => void controller.begin()}><Phone size={18} /></Button>, target) : null;
}
