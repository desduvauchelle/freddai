import "./CallStage.css";
import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { ChevronDown, ChevronUp, Ear, LoaderCircle, PhoneOff, Square, X } from "lucide-react";
import { UserMessage } from "../conversation/UserMessage";
import { callPhase, callPhaseLabel, ListeningToggle } from "./callPhase";
import { CallWave } from "./CallWave";
import type { CallSnapshot, VoiceCallController } from "./voiceCall";
import { AckCueToggle, SpeakToggle, VoiceStatusLines } from "./SpeakToggle";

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

const STAGE_WAVE = { width: 240, height: 40, barWidth: 4, gap: 3 } as const;
const SLOT_WAVE = { width: 46, height: 16, barWidth: 3, gap: 2 } as const;
export const JUST_LISTEN_TIP = "Just listen — talk as long as you want, press again to send";

/**
 * Phone-call page for a thread's voice call. The host supplies the agent's avatar and name, the thread's own transcript as `children`
 * (so messages render exactly as in the thread) and the call controller; the stage adds the status line, waveform, the pending
 * speech, the working indicator, errors and the call controls. It fills its positioned parent (`pane`) or the screen (`screen`).
 */
export function CallStage({ call, snapshot, agentBusy, onEnd, onMinimise, agentName, avatar, children, modelPicker, variant = "pane", density = "comfortable", topInset, onOpenStage }: {
  call: VoiceCallController; snapshot: CallSnapshot; agentBusy: boolean; onEnd: () => void; onMinimise: () => void;
  modelPicker?: ReactNode; agentName: string; avatar: ReactNode; children?: ReactNode;
  /** `composer` renders only the status, errors and call controls, to stand in for a thread's composer (the transcript stays visible above it). */
  variant?: "pane" | "screen" | "composer";
  /** Same as ThreadTranscript's `density`; used for the pending-speech bubble. */
  density?: "comfortable" | "compact";
  /** CSS length reserved above the stage content (e.g. below the native navigation bar). */
  topInset?: string;
  /** Composer variant only: shows an "Open call screen" chevron, and tapping the bar background opens the stage too. */
  onOpenStage?: () => void;
}) {
  const phase = callPhase(snapshot, agentBusy);
  const label = callPhaseLabel(phase);
  const now = useNow(snapshot.active);
  const scroller = useRef<HTMLDivElement>(null);
  const following = useRef(true);
  // Opens at the bottom and keeps following new messages until the user scrolls up.
  useLayoutEffect(() => {
    const el = scroller.current;
    if (el && following.current) el.scrollTop = el.scrollHeight;
  });
  const speaking = snapshot.speaking;
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      // While the agent is being read out, Esc first stops the read-out (voiceCall.ts handles that).
      if (variant !== "composer" && event.key === "Escape" && !speaking) { event.preventDefault(); onMinimise(); }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onMinimise, speaking, variant]);
  const levels = snapshot.levels ?? [];
  const composer = variant === "composer";
  const problems = (snapshot.error || snapshot.failed) && <div className="call-stage-problems" data-overlay={composer || undefined}>
    {snapshot.failed && <div role="alert" className="call-stage-problem"><p>{snapshot.failed}</p><button type="button" onClick={() => call.retryFailed()}>Retry unsent speech</button></div>}
    {snapshot.error && <div role="alert" className="call-stage-problem"><p>{snapshot.error}</p><button type="button" aria-label="Dismiss error" onClick={() => call.dismissError()}><X size={14} aria-hidden="true" /></button></div>}
  </div>;
  // The picker floats over the row's left edge (out of flow) so the round buttons are centred and identical in a thread and on the dashboard.
  // Speak replies and Stop speaking share one slot: while the voice talks Stop speaking fades in over the toggle; with no toggle the slot is still reserved.
  const speakable = modelPicker ? true : !!snapshot.speakable;
  const controls = <>
    {modelPicker && <div className="call-stage-picker">{modelPicker}</div>}
    <span className="call-stage-slot" data-speaking={speaking || undefined}>
      <button type="button" className="call-stage-button call-stage-stop" aria-hidden={!speaking || undefined} tabIndex={speaking ? undefined : -1} disabled={!speaking}
        aria-label="Stop speaking" title="Stop speaking" onClick={() => call.stopSpeaking()}><Square size={26} aria-hidden="true" /></button>
      {speakable && <SpeakToggle call={call} snapshot={{ ...snapshot, speakable: true }} className="call-stage-button call-stage-speak" iconSize={26} iconOnly hidden={speaking} />}
    </span>
    <AckCueToggle call={call} snapshot={snapshot} className="call-stage-button" iconSize={26} iconOnly />
    <button type="button" className="call-stage-button call-stage-listen-toggle" data-pressed={!!snapshot.listenOnly} aria-pressed={!!snapshot.listenOnly} aria-label="Just listen" title={JUST_LISTEN_TIP} onClick={() => call.toggleListenOnly()}>
      <Ear size={26} aria-hidden="true" />
    </button>
    <button type="button" className="call-stage-button call-stage-end" aria-label="End call" title="End call" onClick={onEnd}><PhoneOff size={26} aria-hidden="true" /></button>
  </>;
  // Live word count and the tail of what is being captured, so it is obvious the call is listening while nothing is sent.
  const listening = snapshot.listenOnly && <p className="call-stage-listen" data-testid="call-stage-listen" title={snapshot.listenPreview || undefined}>
    <span className="call-stage-listen-count">{snapshot.listenWords ?? 0} {snapshot.listenWords === 1 ? "word" : "words"}</span>{snapshot.listenPreview ? <span className="call-stage-listen-text">{snapshot.listenPreview}</span> : null}
  </p>;
  // Fixed-height single-line slot under the status row: notice, voice status, pending speech or Just-listen preview. Always laid out;
  // only its opacity changes (the last text stays put while it fades out), so nothing around it can move.
  const secondaryNode = snapshot.notice ? <p className="call-stage-working" role="status">{snapshot.notice}</p>
    : snapshot.voiceLoading || snapshot.voiceNotice ? <p className="call-stage-voice-line" role="status" data-voice-notice={snapshot.voiceNotice ? "true" : undefined}>{snapshot.voiceLoading ? "Loading voice…" : snapshot.voiceNotice}</p>
    : snapshot.pending && !snapshot.listenOnly ? <p className="call-stage-pending-line" title={snapshot.pending}>{snapshot.pending}</p>
    : listening || null;
  const heldSecondary = useHeld(secondaryNode);
  const secondary = <div className="call-stage-secondary" data-testid="call-stage-secondary" data-visible={!!secondaryNode} aria-hidden={!secondaryNode || undefined} style={{ opacity: secondaryNode ? 1 : 0 }}>{heldSecondary}</div>;
  const wave = (slot: boolean) => <CallWave levels={levels} phase={phase} {...(slot ? SLOT_WAVE : STAGE_WAVE)} />;
  const status = <div className="call-stage-status">
    <span className="call-stage-wave-slot" data-error={phase === "error" || undefined}>
      {composer ? wave(true) : null}
      {(!composer || phase === "error") && <span className="call-stage-dot" aria-hidden="true" />}
    </span>
    <span className="call-stage-phase" role="status"><span key={label} className="call-stage-phase-text">{label}</span></span>
    <ListeningToggle className="call-stage-listening-toggle" call={call} muted={snapshot.muted} />
    <time className="call-stage-time" aria-label="Call duration">{formatCallTime(snapshot.startedAt, now)}</time>
  </div>;
  if (composer) {
    // Between a call ending and the unsent speech being retried there is no live bar, only the recovery prompt.
    if (!snapshot.active) return snapshot.failed ? <section className="call-stage" data-variant="composer" aria-label="Unsent speech">{problems}</section> : null;
    return <section className="call-stage" data-variant="composer" data-phase={phase} data-openable={onOpenStage ? "true" : undefined} aria-label={`Call with ${agentName}`}
      onClick={onOpenStage ? event => { if (!(event.target as HTMLElement).closest("button, select")) onOpenStage(); } : undefined}>
      {problems}
      {status}
      {secondary}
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
      {wave(false)}
    </header>
    <div className="call-stage-chat" ref={scroller} role="region" aria-label="Conversation messages" tabIndex={0}
      onScroll={() => { const el = scroller.current; if (el) following.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80; }}>
      {children}
      {snapshot.pending && <div className="thread-transcript" data-density={density}>
        <article data-role="user" aria-label="Your message (not sent yet)" className="chat-user call-stage-pending">
          <div className="native-message"><UserMessage text={snapshot.pending} /></div>
        </article>
      </div>}
      {snapshot.notice && <p className="call-stage-working" role="status">{snapshot.notice}</p>}
      {agentBusy && <p className="call-stage-working"><LoaderCircle size={14} className="call-stage-spin" aria-hidden="true" />Agent is working…</p>}
    </div>
    {(snapshot.voiceLoading || snapshot.voiceNotice) && <div className="call-stage-voice"><VoiceStatusLines snapshot={snapshot} /></div>}
    {problems}
    <footer className="call-stage-controls">{controls}</footer>
  </section>;
}
