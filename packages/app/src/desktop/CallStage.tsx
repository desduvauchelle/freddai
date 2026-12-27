import { observeTranscriptSize, pinTranscriptToBottom } from "./transcriptPin";
import "./CallStage.css";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@freddai/ui/components/tooltip";
import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { ChevronDown, ChevronUp, Ear, PhoneOff, X } from "lucide-react";
import { openUrl } from "@tauri-apps/plugin-opener";
import { MICROPHONE_SETTINGS_URL } from "./systemSettings";
import { UserMessage } from "../conversation/UserMessage";
import { callPhase, callPhaseLabel, MuteToggle } from "./callPhase";
import { CallRibbon } from "./CallRibbon";
import { useCallLevels, type CallSnapshot, type VoiceCallController } from "./voiceCall";
import { AckCueToggle, SpeakToggle, VoiceStatusLines } from "./SpeakToggle";
import { useCallDebugActive } from "../conversation/callDebug";
import { CallWindowToggle } from "./CallWindowToggle";
import { CallFocusChip, type CallFocusView } from "./CallFocusChip";

/** Keeps showing the last non-empty value while `value` is empty, so text can fade out instead of vanishing. */
function useHeld<T>(value: T | null | undefined | false | ""): T | null {
  const held = useRef<T | null>(null);
  if (value) held.current = value;
  return held.current;
}

/** Open/minimised state of the call stage. It opens by itself whenever a call becomes active and closes when the call ends. */
export function useCallStage(active: boolean) {
  const [open, setOpen] = useState(active);
  const previous = useRef(active);
  useEffect(() => {
    if (active && !previous.current) setOpen(true);
    if (!active) setOpen(false);
    previous.current = active;
  }, [active]);
  return { open: open && active, minimise: () => setOpen(false), reopen: () => setOpen(true) };
}

/** m:ss from a call's start time (never negative). */
export function formatCallTime(startedAt: number | null, now: number) {
  const seconds = startedAt == null ? 0 : Math.max(0, Math.floor((now - startedAt) / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

function useNow(running: boolean) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!running) return;
    setNow(Date.now());
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [running]);
  return now;
}

/** Text that crossfades when it changes: the new text fades in while the previous one fades out in the same grid cell (nothing moves). */
function Crossfade({ value }: { value: string }) {
  const shown = useRef(value);
  const [out, setOut] = useState<string | null>(null);
  useLayoutEffect(() => {
    if (shown.current === value) return;
    setOut(shown.current);
    shown.current = value;
    const id = setTimeout(() => setOut(null), 300);
    return () => clearTimeout(id);
  }, [value]);
  return <span className="call-stage-fade">
    <span key={value} className="call-stage-fade-in">{value}</span>
    {out != null && <span key={`out-${out}`} className="call-stage-fade-out" aria-hidden="true" data-text={out} />}
  </span>;
}
export const JUST_LISTEN_TIP = "Shut up and listen";

/** The only part of the stage that reads the ~25 Hz mic levels, so the rest of the stage (and its parents) need not re-render for them. */
function LiveCallRibbon({ call, snapshot, phase }: { call: VoiceCallController; snapshot: CallSnapshot; phase: ReturnType<typeof callPhase> }) {
  return <CallRibbon levels={useCallLevels(call, snapshot)} phase={phase} scrim />;
}

/**
 * Phone-call page for a thread's voice call. The host supplies the agent's avatar and name, the thread's own transcript as `children`
 * (so messages render exactly as in the thread) and the call controller; the stage adds the status line, waveform, the pending
 * speech, the working indicator, errors and the call controls. It fills its positioned parent (`pane`) or the screen (`screen`).
 */
export function CallStage({ call, snapshot, agentBusy, onEnd, onMinimise, agentName, avatar, children, modelPicker, speakable: canSpeak, variant = "pane", density = "comfortable", topInset, onOpenStage, focus }: {
  call: VoiceCallController; snapshot: CallSnapshot; agentBusy: boolean; onEnd: () => void; onMinimise: () => void;
  /** Whether the Speak button shows; default: always beside a model picker, else what the call reports. */
  speakable?: boolean;
  modelPicker?: ReactNode; agentName: string; avatar: ReactNode; children?: ReactNode;
  /** `composer` renders only the status, errors and call controls, to stand in for a thread's composer (the transcript stays visible above it). */
  variant?: "pane" | "screen" | "composer";
  /** Same as ThreadTranscript's `density`; used for the pending-speech bubble. */
  density?: "comfortable" | "compact";
  /** CSS length reserved above the stage content (e.g. below the native navigation bar). */
  topInset?: string;
  /** Composer variant only: shows an "Open call screen" chevron, and tapping the bar background opens the stage too. */
  onOpenStage?: () => void;
  /** Master Chief calls: shows which thread "this one" means. Absent (thread calls): no chip. */
  focus?: CallFocusView;
}) {
  const phase = callPhase(snapshot, agentBusy);
  const debugRecording = useCallDebugActive() && snapshot.active;
  const label = callPhaseLabel(phase);
  const now = useNow(snapshot.active);
  const scroller = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const pin = pinTranscriptToBottom(el);
    const disconnect = observeTranscriptSize(el, pin.onResize);
    return () => { disconnect(); pin.dispose(); };
  }, [variant]);
  const speaking = snapshot.speaking;
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      // While the agent is being read out, Esc first stops the read-out (voiceCall.ts handles that).
      if (variant !== "composer" && event.key === "Escape" && !speaking) { event.preventDefault(); onMinimise(); }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onMinimise, speaking, variant]);
  const composer = variant === "composer";
  const micPermissionKind = snapshot.errorKind === "mic_denied" || snapshot.errorKind === "mic_restricted";
  const macOs = typeof navigator !== "undefined" && navigator.platform.startsWith("Mac");
  const problems = (snapshot.error || snapshot.failed) && <div className="call-stage-problems">
    {snapshot.failed && <div role="alert" className="call-stage-problem"><p>{snapshot.failed}</p><button type="button" onClick={() => call.retryFailed()}>Retry unsent speech</button></div>}
    {snapshot.error && <div role="alert" className="call-stage-problem"><p>{snapshot.error}</p>{micPermissionKind && macOs && <button type="button" onClick={() => void openUrl(MICROPHONE_SETTINGS_URL).catch(e => console.error("[call] open microphone settings failed", e))}>Open Settings</button>}<button type="button" aria-label="Dismiss error" onClick={() => call.dismissError()}><X size={14} aria-hidden="true" /></button></div>}
  </div>;
  // One flex row: the picker sits left (shrinks/truncates first), the round buttons are grouped in `.call-stage-buttons` and pushed right. No picker: buttons stay centred.
  // Only the buttons that exist are rendered (no reserved empty slot), centred; interrupting is done from the status row.
  const speakable = canSpeak ?? (modelPicker ? true : !!snapshot.speakable);
  const controls = <>
    {modelPicker && <div className="call-stage-picker">{modelPicker}</div>}
    <div className="call-stage-buttons">
    <MuteToggle call={call} muted={snapshot.muted} className="call-stage-button call-stage-mute" iconSize={26} />
    {speakable && <span className="call-stage-slot"><SpeakToggle call={call} snapshot={{ ...snapshot, speakable: true }} className="call-stage-button call-stage-speak" iconSize={26} iconOnly /></span>}
    <AckCueToggle call={call} snapshot={snapshot} className="call-stage-button" iconSize={26} iconOnly />
    <TooltipProvider><Tooltip><TooltipTrigger asChild>
    <button type="button" className="call-stage-button call-stage-listen-toggle" data-pressed={!!snapshot.listenOnly} aria-pressed={!!snapshot.listenOnly} aria-label="Just listen" onClick={() => call.toggleListenOnly("stage_button")}>
      <Ear size={26} aria-hidden="true" />
    </button>
    </TooltipTrigger><TooltipContent side="top" sideOffset={6}>{JUST_LISTEN_TIP}</TooltipContent></Tooltip></TooltipProvider>
    <button type="button" className="call-stage-button call-stage-end" aria-label="End call" title="End call" onClick={onEnd}><PhoneOff size={26} aria-hidden="true" /></button>
    </div>
  </>;
  // Live word count and the tail of what is being captured, so it is obvious the call is listening while nothing is sent.
  const listening = snapshot.listenOnly && <p className="call-stage-listen" data-testid="call-stage-listen" title={snapshot.listenPreview || undefined}>
    <span className="call-stage-listen-count">{snapshot.listenWords ?? 0} {snapshot.listenWords === 1 ? "word" : "words"}</span>{snapshot.listenPreview ? <span className="call-stage-listen-text">{snapshot.listenPreview}</span> : null}
  </p>;
  // Fixed-height single-line slot under the status row: notice, voice status, pending speech or Just-listen preview. Always laid out;
  // only its opacity changes (the last text stays put while it fades out), so nothing around it can move.
  const secondaryNode = snapshot.notice ? <p className="call-stage-working" role="status">{snapshot.notice}</p>
    : snapshot.voiceLoading || snapshot.voiceNotice ? <p className="call-stage-voice-line" role="status" data-voice-notice={snapshot.voiceNotice ? "true" : undefined}>{snapshot.voiceLoading ? "Loading voice…" : snapshot.voiceNotice}</p>
    : phase === "paused" && snapshot.muted ? <p className="call-stage-muted-line">Your mic is off. {agentName} can't hear you</p>
    : speaking && composer ? <p className="call-stage-interrupt-hint">{snapshot.bargeInArmed ? "Speaking" : "Tap to interrupt"}</p>
    : snapshot.pending && !snapshot.listenOnly ? <p className="call-stage-pending-line" title={snapshot.pending}>{snapshot.pending}</p>
    : listening || null;
  const heldSecondary = useHeld(secondaryNode);
  const secondary = <div className="call-stage-secondary" data-testid="call-stage-secondary" data-visible={!!secondaryNode} aria-hidden={!secondaryNode || undefined} style={{ opacity: secondaryNode ? 1 : 0 }}>{heldSecondary}</div>;
  // Who is talking (left chip) mirrors the call timer (right chip); the ribbon fills the middle with the phase label centred over it.
  const hearingYou = phase === "hearing" || snapshot.engine === "speech" && !snapshot.muted && !speaking;
  const who = phase === "error" ? (snapshot.errorKind ? "No mic" : "Error") : phase === "speaking" ? agentName : snapshot.muted || phase === "paused" ? "Mic off" : hearingYou ? "You" : "Mic on";
  const status = <div className="call-stage-status" data-interruptible={composer && speaking || undefined}>
    {composer && speaking && <button type="button" className="call-stage-interrupt" aria-label="Interrupt" onClick={() => call.stopSpeaking()} />}
    <span className="call-stage-chip call-stage-who" data-who={phase === "speaking" ? "agent" : hearingYou ? "you" : undefined}><i aria-hidden="true" /><span className="call-stage-chip-text"><Crossfade value={who} /></span></span>
    <div className="call-stage-ribbon">
      <LiveCallRibbon call={call} snapshot={snapshot} phase={phase} />
      <span className="call-stage-phase" role="status"><Crossfade value={label} /></span>
    </div>
    <time className="call-stage-chip call-stage-time" aria-label="Call duration">{formatCallTime(snapshot.startedAt, now)}</time>
    {debugRecording && <span className="call-stage-debug" role="status" data-testid="call-debug-indicator"><i aria-hidden="true" />Debug recording</span>}
  </div>;
  if (composer) {
    // Between a call ending and the unsent speech being retried there is no live bar, only the recovery prompt.
    if (!snapshot.active) return snapshot.failed ? <section className="call-stage" data-variant="composer" aria-label="Unsent speech">{problems}</section> : null;
    return <section className="call-stage" data-variant="composer" data-phase={phase} data-openable={onOpenStage ? "true" : undefined} aria-label={`Call with ${agentName}`}
      onClick={onOpenStage ? event => { if (!(event.target as HTMLElement).closest("button, select")) onOpenStage(); } : undefined}>
      {problems}
      {status}
      {secondary}
      {focus && <CallFocusChip view={focus} />}
      <CallWindowToggle call={call} snapshot={snapshot} />
      <footer className="call-stage-controls">{controls}</footer>
      {onOpenStage && <button type="button" className="call-stage-open" aria-label="Open call screen" title="Open call screen" onClick={onOpenStage}><ChevronUp size={16} aria-hidden="true" /></button>}
    </section>;
  }
  const style = topInset ? ({ "--call-stage-inset": topInset } as CSSProperties) : undefined;
  return <section className="call-stage" data-variant={variant} data-phase={phase} aria-label={`Call with ${agentName}`} style={style}>
    <button type="button" className="call-stage-minimise" aria-label="Minimise call" title="Minimise call (Esc)" onClick={onMinimise}><ChevronDown size={22} aria-hidden="true" /></button>
    {/* Tap anywhere on the top of the stage while the agent is speaking to interrupt and go back to listening. */}
    <header className="call-stage-top" data-interruptible={speaking || undefined} onClick={speaking ? () => call.stopSpeaking() : undefined}>
      <div className="call-stage-avatar" aria-hidden="true">{avatar}</div>
      <h2 className="call-stage-name">{agentName}</h2>
      {status}
      {listening}
      {focus && <CallFocusChip view={focus} />}
      <CallWindowToggle call={call} snapshot={snapshot} />
    </header>
    <div className="call-stage-chat" ref={scroller} role="region" aria-label="Conversation messages" tabIndex={0}>
      {children}
      {snapshot.pending && <div className="thread-transcript" data-density={density}>
        <article data-role="user" aria-label="Your message (not sent yet)" className="chat-user call-stage-pending">
          <div className="native-message"><UserMessage text={snapshot.pending} /></div>
        </article>
      </div>}
      {snapshot.notice && <p className="call-stage-working" role="status">{snapshot.notice}</p>}
    </div>
    {(snapshot.voiceLoading || snapshot.voiceNotice) && <div className="call-stage-voice"><VoiceStatusLines snapshot={snapshot} /></div>}
    {problems}
    <footer className="call-stage-controls">{controls}</footer>
  </section>;
}
