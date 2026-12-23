import { useEffect, useState, type ReactNode } from "react";
import { Loader2, Mic, MicOff, Phone, Plus } from "lucide-react";
import { Dormouse } from "../Dormouse";
import { MASCOT_PRIORITY } from "../mascot-state";
import { MicButton } from "../VoiceControls";
import { useVoice } from "../voice";
import { useCommander } from "./useCommander";
import "./commander.css";
import "../../call-start.css";

export const statusText = (s: { running: number; done_today: number }) => `${s.running} running · ${s.done_today} done`;

/** Dashboard presence: avatar circle + mic circle (bottom-left) + plus circle (bottom-right) + status pill. */
export function CommanderCluster({ onOpen, onSend, showAndTell, compact = false, onCall, callActive = false }: {
  /** Smaller avatar for the Studio's persistent-conversation pane. */
  compact?: boolean;
  onOpen: () => void;
  /** Starts (or returns to) the existing voice call with this agent. Compact header only; omitted when calls do not exist (web). */
  onCall?: () => void;
  /** A call with this agent is running: the button shows pressed and returns to it. */
  callActive?: boolean;
  /** Sends a message to Commander (existing thread, or a new one in the commander project). */
  onSend: (text: string) => Promise<void>;
  /** Optional show-and-tell control (desktop native only), rendered as a third circle. */
  showAndTell?: ReactNode;
}) {
  const { state, error } = useCommander({ todos: false });
  const voice = useVoice();
  const [busy, setBusy] = useState(false), [sendError, setSendError] = useState(""), [sent, setSent] = useState("");
  useEffect(() => { if (!sent) return; const t = setTimeout(() => setSent(""), 4000); return () => clearTimeout(t); }, [sent]);
  const status = state?.status ?? { running: 0, done_today: 0 };
  const working = status.running > 0;
  const name = state?.project.name ?? "Master Chief";

  async function deliver(message: string) {
    setBusy(true); setSendError("");
    try { await onSend(message); setSent(`Sent to ${name}`); return true; }
    catch (e) { setSendError(e instanceof Error ? e.message : String(e)); return false; }
    finally { setBusy(false); }
  }
  const micReady = !!voice.status?.ready;

  // Studio header: avatar in a hairline halo with the call button docked on the ring, no name label (the hit button carries the aria-label). No status line, mic, camera or plus.
  if (compact) {
    const callLabel = callActive ? `Return to call with ${name}` : `Call ${name}`;
    return <section className="commander-cluster commander-header-cluster" aria-label={`${name} cluster`} data-working={working} data-compact>
      {/* The animated mascot renders its own button, so the open control is an overlay sibling, never an ancestor (no button inside a button). */}
      <div className="commander-header-open">
        <div className="commander-header-halo">
          <span className="commander-avatar-art" aria-hidden="true"><Dormouse size={58} priority={MASCOT_PRIORITY.hero} mood={working ? 2 : 0} label={working ? "Working" : "Ready"} pauseControl={false} antics /></span>
          {onCall && <button type="button" className="commander-header-call call-start" data-active={callActive || undefined} aria-pressed={callActive}
            aria-label={callLabel} title={callLabel} onClick={onCall}><Phone size={15} aria-hidden="true" /></button>}
        </div>
        <button type="button" className="commander-header-hit" aria-label={`Open ${name}'s work`} title={`Open ${name}'s work`} onClick={onOpen} />
      </div>
      {error && <p className="commander-error" role="alert">{`Couldn't reach ${name}: ${error}`}</p>}
    </section>;
  }

  return <section className="commander-cluster" aria-label={`${name} cluster`} data-working={working} data-compact={compact || undefined}>
    <div className="commander-circles">
      <div className="commander-avatar-circle" data-state={working ? "working" : "ready"}>
        <span className="commander-avatar-art" aria-hidden="true">
          <Dormouse size={compact ? 58 : 108} priority={MASCOT_PRIORITY.hero} mood={working ? 2 : 0} label={working ? "Working" : "Ready"} pauseControl={false} antics />
        </span>
        <button type="button" className="commander-avatar-open" aria-label={`Open ${name}`} title={`Open ${name}`} onClick={onOpen} />
      </div>
      {micReady
        ? <div className="commander-circle commander-mic" data-pos="left"><MicButton target={false} label={`Dictate to ${name}`} className="commander-circle-button" onText={t => void deliver(t)} /></div>
        : <button type="button" className="commander-circle commander-mic commander-circle-button" data-pos="left" disabled
          aria-label={`Dictate to ${name}`} title="Dictation isn't ready. Set it up in Settings → Voice."><MicOff size={18} aria-hidden="true" /></button>}
      {showAndTell && <div className="commander-circle commander-show-and-tell" data-pos="top-left">{showAndTell}</div>}
      <button type="button" className="commander-circle commander-plus commander-circle-button" data-pos="right"
        aria-label={`Message ${name}`} title={`Message ${name}`} onClick={onOpen}>
        <Plus size={18} aria-hidden="true" />
      </button>
    </div>
    <p className="commander-name">{name}</p>
    <button type="button" className="commander-pill" onClick={onOpen}
      aria-label={`${name} status: ${statusText(status)}. Open ${name}`}>
      <span data-kind="running">{status.running} running</span><span data-kind="done">{status.done_today} done</span>
    </button>
    {/* One fixed-height slot so Listening → Transcribing → Sending → sent never changes the cluster's height (it is centred, so height changes made the page jump). */}
    <p className="commander-note" role="status" aria-live="polite">
      {voice.phase === "recording" ? <><Mic size={12} aria-hidden="true" />Listening…</>
        : voice.phase === "transcribing" ? <><Loader2 size={12} className="animate-spin" aria-hidden="true" />Transcribing…</>
        : busy ? "Sending…" : sent}
    </p>
    {(error || sendError) && <p className="commander-error" role="alert">{sendError || `Couldn't reach ${name}: ${error}`}</p>}

  </section>;
}
