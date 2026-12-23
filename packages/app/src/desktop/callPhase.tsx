import "./callPhase.css";
import { Mic, MicOff } from "lucide-react";
import type { CallSnapshot, VoiceCallController } from "./voiceCall";

export type CallPhase = "justListening" | "standby" | "starting" | "listening" | "hearing" | "transcribing" | "working" | "responding" | "speaking" | "paused" | "deliveryIssue" | "error";

export function callPhase(s: CallSnapshot, agentBusy: boolean): CallPhase {
  if (s.error || s.engine === "error") return "error";
  if (s.speaking) return "speaking";
  if (s.deliveryIssue) return "deliveryIssue";
  if (s.response && !s.listenOnly) return s.response === "responding" ? "responding" : "working";
  if (s.muted || s.engine === "paused") return "paused";
  // Just listen: the label stays "Just listening" in every phase, including while the user is speaking.
  if (s.listenOnly) return "justListening";
  // Standby Mode waiting for "Hey Freddy": the mic is not feeding the call, so never "Hearing you". A command already recorded still shows Transcribing / Thinking.
  const standbyWaiting = s.standby && s.standbyState === "waiting";
  if (s.engine === "speech" && !standbyWaiting) return "hearing";
  if (s.engine === "transcribing") return "transcribing";
  if (s.pending) return "hearing";
  if (agentBusy) return "working";
  if (standbyWaiting) return "standby";
  if (s.engine === "listening") return "listening";
  return "starting";
}
const LABELS: Record<CallPhase, string> = {
  justListening: "Just listening", standby: "Standby", starting: "Starting call…", listening: "Listening", hearing: "Hearing you", transcribing: "Transcribing", working: "Thinking…", responding: "Responding…",
  speaking: "Speaking", paused: "Muted", deliveryIssue: "Delivery issue", error: "Error",
};

/** Plain-words phase label shared by the strip and the call stage. */
export const callPhaseLabel = (phase: CallPhase) => LABELS[phase];

/** Mute button (Mic / MicOff): toggles the call's mic. Same behaviour in the call stage and the dashboard pill; the host styles it. */
export function MuteToggle({ call, muted, className, iconSize = 14 }: { call: VoiceCallController; muted: boolean; className: string; iconSize?: number }) {
  const label = muted ? "Unmute" : "Mute";
  return <button type="button" className={`call-mute-toggle ${className}`} aria-pressed={muted} aria-label={label} title={label}
    onClick={event => { event.stopPropagation(); call.toggleMute(); }}>
    <Mic className="call-mute-on" size={iconSize} aria-hidden="true" />
    <MicOff className="call-mute-off" size={iconSize} aria-hidden="true" />
  </button>;
}
