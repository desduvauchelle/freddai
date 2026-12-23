import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Ear, Phone, PhoneOff, X } from 'lucide-react';
import { useVoiceCall, STANDBY_NOT_CAUGHT_LINE, type CallIo, type CallSendOptions, type ThreadView } from './voiceCall';
import { callFocusChipState, type CallFocus, type CallFocusChipState } from '../conversation/callFocus';
import { CallWindowToggle } from "./CallWindowToggle";
import { CallFocusChip } from './CallFocusChip';
import type { CallDelivery } from './callDelivery';
import { CallStage } from "./CallStage";
import { CallRibbon } from "./CallRibbon";
import { createPortal } from "react-dom";
import { callPhase, callPhaseLabel, MuteToggle, type CallPhase } from './callPhase';
import { AckCueToggle, SpeakToggle, VoiceStatusLines } from './SpeakToggle';
import type { CommandDraft, CommandProject } from './commandCenter';
import type { AgentSelection } from './agent-selection';
import type { Account, Project } from './types';
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@freddai/ui/components/tooltip';
import './DashboardCall.css';
import '../call-start.css';

/** What the native shell header needs to draw the call indicator. */
export type DashboardCallState = { listenTap?: number; micRetry?: boolean; listenSending?: boolean; active: boolean; startedAt: number | null; muted: boolean; phase: CallPhase | 'idle';
  /** Same fields the thread call sends, so the native call controls render identically: plain-words phase, error text, Speak-replies toggle, retry, Just listen. */
  label?: string; error?: string | null; speakable?: boolean; speak?: boolean; canRetry?: boolean; listenOnly?: boolean; listenWords?: number; listenPreview?: string;
  /** Standby Mode (on-device "Hey Freddy"): `standby` absent = no Standby Mode for this call; `standbyState` is the native wake-word state while on; `standbyRepeat`: the command must be said again. */
  standby?: boolean; standbyState?: 'waiting' | 'awake' | 'suspended'; standbyRepeat?: boolean;
  /** Focus-aware calls: what the "this one" chip shows, as plain values the native shell can mirror. */
  focusChip?: CallFocusChipState };
export const IDLE_CALL_STATE: DashboardCallState = { active: false, startedAt: null, muted: false, phase: 'idle' };
export const START_DASHBOARD_CALL_EVENT = 'freddai:start-dashboard-call';
export const END_CALL_EVENT = 'freddai:end-dashboard-call';
export const TOGGLE_MUTE_EVENT = 'freddai:toggle-dashboard-call-mute';
export const TOGGLE_LISTEN_EVENT = 'freddai:toggle-dashboard-call-listen';
export const TOGGLE_SPEAK_EVENT = 'freddai:toggle-dashboard-call-speak';
export const TOGGLE_STANDBY_EVENT = 'freddai:toggle-dashboard-call-standby';
export const INTERRUPT_CALL_REPLY_EVENT = 'freddai:interrupt-dashboard-call-reply';
export const RETRY_CALL_EVENT = 'freddai:retry-dashboard-call';
export const DISMISS_CALL_ERROR_EVENT = 'freddai:dismiss-dashboard-call-error';
export const DISMISS_REVIEW_EVENT = 'freddai:dismiss-dashboard-review';

export function formatElapsed(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
}

export type CommandLaunch = { projectId: string; accountId: string; model: string; effort: string; speed?: string; prompt: string };
export type CommandCenterProps = {
  projects: Project[]; accounts: Account[]; native: boolean; homeAccountId?: string; modelConfiguration?: import("./model-levels").ModelConfiguration;
  homeSelections: Record<string, AgentSelection>; launch: (args: CommandLaunch) => Promise<void>;
};

export type CommandReviewProps = { draft: CommandDraft; onChangeInstruction: (text: string) => void; onSend: () => void; onDismiss: () => void; error: string; sending: boolean };
export type CompanionCommandCenterProps = {
  projects: CommandProject[];
  renderReview: (props: CommandReviewProps) => ReactNode;
  launchDraft: (draft: CommandDraft) => Promise<void>;
};

/** Serializes dispatch so two utterances cannot create competing Commander threads. */
export function serialDispatch<T>(send: (text: string, options?: CallSendOptions) => Promise<T>) {
  let tail: Promise<unknown> = Promise.resolve();
  return (text: string, _attachments?: unknown, options?: CallSendOptions): Promise<T> => {
    const next = tail.then(() => options ? send(text, options) : send(text));
    tail = next.catch(() => {});
    return next;
  };
}

export function DashboardCall({ macCommander, modelPicker, composerSlot, onOpenCall, visible, enabled, hideLauncher = false, connected = true, io, sendText, purgeVoiceQueue, view, onActive, onCallState, onReview, syncError, unavailableReason, onBlocked, assistantName = "Master Chief", callFocus }: {
  modelPicker?: ReactNode;
  /** Where the in-thread call controls render (the Master Chief thread's composer area). While no slot exists the compact header pill stands in. */
  composerSlot?: HTMLElement | null;
  /** Brings the call's thread forward (Return to call, or Call again while a call is running). */
  onOpenCall?: () => void;
  assistantName?: string;
  purgeVoiceQueue?: () => Promise<void>;
  projectNameUppercase?: boolean;
  commandCenter?: CommandCenterProps | CompanionCommandCenterProps;
  /** Why a start request cannot proceed (shown to the user); empty when starting is possible. */
  unavailableReason?: string;
  /** Called with a user-facing message whenever a start request is refused or the call errors. */
  onBlocked?: (message: string, fields?: Record<string, unknown>) => void;
  syncError?: string; hideLauncher?: boolean; visible: boolean; enabled: boolean; connected?: boolean; io?: CallIo;
  /** Focus-aware calls: `get` is read synchronously by the call controller (speech start and send); `focus`/`unavailable` feed the chip. */
  macCommander?: boolean;
  callFocus?: { get: () => CallFocus | null; focus: CallFocus | null; unavailable?: boolean };
  sendText: (text: string, options?: CallSendOptions) => Promise<CallDelivery | void>; view: ThreadView; onActive?: (active: boolean) => void;
  /** Fires whenever active/startedAt/muted/phase change (the native header mirrors them). */
  onCallState?: (state: DashboardCallState) => void;
  /** Fires when the review card opens or closes (native presents it in a page sheet). */
  onReview?: (reviewing: boolean) => void;
}) {
  const latest = useRef(sendText); latest.current = sendText;
  const dispatch = useMemo(() => serialDispatch((text, options) => options ? latest.current(text, options) : latest.current(text)), []);
  const focusGetter = useRef(callFocus?.get); focusGetter.current = callFocus?.get;
  const [now, setNow] = useState(() => Date.now());
  const call = useVoiceCall({ threadId: 'dashboard-commander-call', enabled: enabled && connected, io,
    prefs: { mode: 'queue', speak: false },
    thread: { macCommander, isBusy: () => view.busy, stopTurn: async () => {}, sendText: dispatch, purgeVoiceQueue, ...(callFocus ? { getFocus: () => focusGetter.current?.() ?? null } : {}) }, view });
  const snap = call.snapshot;
  const active = !!snap?.active;
  const phase: CallPhase | 'idle' = snap?.active ? callPhase(snap, view.busy) : 'idle';
  const startedAt = snap?.active ? snap.startedAt : null;
  const muted = !!snap?.active && snap.muted;
  useEffect(() => { onActive?.(active); }, [active, onActive]);
  // Same mapping the thread call (CompanionCall) uses for the native controls.
  const nativeError = [snap?.error || snap?.failed, syncError].filter(Boolean).join(' ') || null;
  const nativeLabel = phase === 'idle' ? undefined : snap?.standbyNotCaught && snap.standbyState === 'waiting' ? STANDBY_NOT_CAUGHT_LINE : snap?.voiceLoading && (phase === 'starting' || phase === 'listening') ? 'Loading voice…' : callPhaseLabel(phase);
  const chip = callFocus && snap?.active ? callFocusChipState(snap.focusLocked ?? callFocus.focus, !!snap.focusLocked, callFocus.unavailable) : undefined;
  const chipLabel = chip?.label, chipState = chip?.state, chipLocked = chip?.locked;
  const speakable = !!snap?.speakable, speak = !!snap?.speak, canRetry = !!snap?.failed, listenOnly = !!snap?.listenOnly, listenWords = snap?.listenWords ?? 0, listenPreview = snap?.listenPreview ?? '';
  const standbyAvailable = !!snap?.standbyAvailable, standbyOn = !!snap?.standby, standbyState = snap?.standbyState ?? undefined, standbyRepeat = !!snap?.standbyRepeat;
  useEffect(() => {
    onCallState?.(active ? { listenTap: snap?.listenTap, micRetry: snap?.micRetry, listenSending: snap?.listenSending, active, startedAt, muted, phase, label: nativeLabel, error: nativeError, speakable, speak, canRetry, listenOnly, listenWords, listenPreview, standby: standbyAvailable ? standbyOn : undefined, standbyState: standbyAvailable && standbyOn ? standbyState : undefined, standbyRepeat: standbyAvailable && standbyOn && standbyRepeat ? true : undefined, ...(chip ? { focusChip: chip } : {}) } : IDLE_CALL_STATE);
  }, [snap?.listenTap, snap?.micRetry, snap?.listenSending, active, startedAt, muted, phase, nativeLabel, nativeError, speakable, speak, canRetry, listenOnly, listenWords, listenPreview, standbyAvailable, standbyOn, standbyState, standbyRepeat, chipLabel, chipState, chipLocked, onCallState]);
  useEffect(() => { onReview?.(false); }, [onReview]);
  useEffect(() => { if (!startedAt) return; setNow(Date.now()); const id = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(id); }, [startedAt]);
  useEffect(() => { if (!connected && active) call.end("connection"); }, [connected, active]);
  useEffect(() => {
    const start = () => {
      const fields = { visible, enabled, connected, canStart: call.canStart, otherActive: call.otherActive, unavailableReason };
      if (!visible) { onBlocked?.('open the dashboard to call Master Chief', fields); return; }
      if (active && modelPicker) { onOpenCall?.(); return; }
      if (!call.canStart) { onBlocked?.(unavailableReason || (call.otherActive ? 'another call is already active' : 'calls are unavailable right now'), fields); return; }
      call.start();
    };
    const end = () => call.end();
    const mute = () => call.controller?.toggleMute();
    const listen = () => call.controller?.toggleListenOnly('shell_event');
    const toggleSpeak = () => { const c = call.controller; if (c) c.setSpeak(!c.getSnapshot().speak); };
    const toggleStandby = () => { const c = call.controller; if (c?.getSnapshot().active) c.setStandby(!c.getSnapshot().standby); };
    const retry = () => call.controller?.retryFailed();
    const interrupt = () => call.controller?.stopSpeaking();
    const dismiss = () => call.controller?.dismissError();
    window.addEventListener(START_DASHBOARD_CALL_EVENT, start);
    window.addEventListener(END_CALL_EVENT, end);
    window.addEventListener(TOGGLE_MUTE_EVENT, mute);
    window.addEventListener(TOGGLE_LISTEN_EVENT, listen);
    window.addEventListener(TOGGLE_SPEAK_EVENT, toggleSpeak);
    window.addEventListener(TOGGLE_STANDBY_EVENT, toggleStandby);
    window.addEventListener(INTERRUPT_CALL_REPLY_EVENT, interrupt);
    window.addEventListener(RETRY_CALL_EVENT, retry);
    window.addEventListener(DISMISS_CALL_ERROR_EVENT, dismiss);
    return () => {
      window.removeEventListener(START_DASHBOARD_CALL_EVENT, start);
      window.removeEventListener(END_CALL_EVENT, end);
      window.removeEventListener(TOGGLE_MUTE_EVENT, mute);
      window.removeEventListener(TOGGLE_LISTEN_EVENT, listen);
      window.removeEventListener(TOGGLE_SPEAK_EVENT, toggleSpeak);
      window.removeEventListener(TOGGLE_STANDBY_EVENT, toggleStandby);
      window.removeEventListener(INTERRUPT_CALL_REPLY_EVENT, interrupt);
      window.removeEventListener(RETRY_CALL_EVENT, retry);
      window.removeEventListener(DISMISS_CALL_ERROR_EVENT, dismiss);
    };
  });
  const callError = snap?.error;
  useEffect(() => { if (callError) onBlocked?.(callError); }, [callError]);
  const recovery = snap?.failed && <div role="alert" className="dashboard-call-error-dock"><p>{snap.failed}</p><button type="button" onClick={() => call.controller?.retryFailed()}>Retry unsent speech</button></div>;
  const inSlot = !!(modelPicker && composerSlot && call.controller && snap?.active);
  if (!active || !snap) return <>{recovery}{visible && !hideLauncher ? <TooltipProvider><Tooltip><TooltipTrigger asChild><button type="button" className="dashboard-call-start call-start" aria-label={`Call ${assistantName}`} disabled={!call.canStart} onClick={() => call.start()}><Phone size={16} aria-hidden="true" /></button></TooltipTrigger><TooltipContent side="bottom" sideOffset={6}>Call {assistantName}</TooltipContent></Tooltip></TooltipProvider> : null}</>;

  const label = callPhaseLabel(phase as CallPhase);
  const focusView = callFocus ? { focus: callFocus.focus, locked: snap.focusLocked ?? null, unavailable: callFocus.unavailable } : undefined;
  const error = [snap.error, syncError].filter(Boolean).join(' ');
  const errorLine = error && <p role="alert" className="dashboard-call-error"><span>{error}</span>{snap.error && <button type="button" aria-label="Dismiss error" onClick={() => call.controller?.dismissError()}><X size={12} aria-hidden="true" /></button>}</p>;
  // Satellite speech: loading / device-voice lines (sticky for the call) and the Speak replies / cue toggles.
  // There is no Stop speaking button next to hang-up: interrupting is the "Tap to interrupt" status row in CallStage, and Esc.
  const voiceLines = (snap.voiceLoading || snap.voiceNotice || snap.speakable || snap.speaking) && <div className="dashboard-call-voice">
    <VoiceStatusLines snapshot={snap} className="dashboard-call-voice-line" />
    {call.controller && snap.speakable && <span className="dashboard-call-voice-controls">
      {snap.speakable && <SpeakToggle call={call.controller} snapshot={snap} />}
      {snap.speakable && <AckCueToggle call={call.controller} snapshot={snap} />}
    </span>}
  </div>;
  if (inSlot && call.controller) return createPortal(<CallStage variant="composer" modelPicker={modelPicker} call={call.controller} snapshot={snap} agentBusy={view.busy} onEnd={call.end} onMinimise={() => {}} agentName={assistantName} avatar={null} focus={focusView} />, composerSlot!);
  return <>
    {recovery}
    {hideLauncher ? (errorLine || voiceLines) && <div className="dashboard-call-error-dock">{errorLine}{voiceLines}</div> : <div className="dashboard-call-pill-wrap">
      <aside className="dashboard-call-pill" aria-label={`${assistantName} call`} data-phase={phase} data-muted={muted || undefined} title={label}>
        <span className="dashboard-call-wave"><CallRibbon levels={snap.levels ?? []} phase={phase as CallPhase} /></span>
        {modelPicker && onOpenCall && <button type="button" className="dashboard-call-return" onClick={onOpenCall}>Return to call</button>}
        <span className="dashboard-call-time" aria-label="Call duration">{formatElapsed(startedAt ? now - startedAt : 0)}</span>
        {onOpenCall && !modelPicker
          ? <button type="button" className="dashboard-call-status dashboard-call-status-return" aria-label="Return to call" onClick={onOpenCall}><span key={label} className="dashboard-call-status-text" role="status">{label}</span></button>
          : <span className="dashboard-call-status" role="status"><span key={label} className="dashboard-call-status-text">{label}</span></span>}
        {call.controller && <MuteToggle className="dashboard-call-icon dashboard-call-mute" call={call.controller} muted={snap.muted} />}
        <TooltipProvider><Tooltip><TooltipTrigger asChild><button type="button" className="dashboard-call-icon" aria-label="Just listen" aria-pressed={!!snap.listenOnly} onClick={() => call.controller?.toggleListenOnly('pill_button')}><Ear size={14} aria-hidden="true" /></button></TooltipTrigger><TooltipContent side="bottom" sideOffset={6}>Shut up and listen</TooltipContent></Tooltip></TooltipProvider>
        <button type="button" className="dashboard-call-icon dashboard-call-hangup" aria-label="End call" title="End call" onClick={() => call.end()}><PhoneOff size={14} aria-hidden="true" /></button>
      </aside>
      {focusView && <CallFocusChip view={focusView} />}
      {call.controller && <CallWindowToggle call={call.controller} snapshot={snap} />}
      {errorLine}
      {!modelPicker && voiceLines}
    </div>}
  </>;
}
