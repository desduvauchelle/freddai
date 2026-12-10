import { Pause, Play } from "lucide-react";
import type { CallSnapshot, VoiceCallController } from "./voiceCall";

export type CallPhase = "justListening" | "starting" | "listening" | "hearing" | "transcribing" | "working" | "speaking" | "paused" | "error";

export function callPhase(s: CallSnapshot, agentBusy: boolean): CallPhase {
  if (s.error || s.engine === "error") return "error";
  if (s.muted) return "paused";
  if (s.speaking) return "speaking";
  if (s.engine === "paused") return "paused";
  // Just listen: the label stays "Just listening" in every phase, including while the user is speaking.
  if (s.listenOnly) return "justListening";
  if (s.engine === "speech") return "hearing";
  if (s.engine === "transcribing") return "transcribing";
  if (s.pending) return "hearing";
  if (agentBusy) return "working";
  if (s.engine === "listening") return "listening";
  return "starting";
}
const LABELS: Record<CallPhase, string> = {
  justListening: "Just listening", starting: "Starting call…", listening: "Listening", hearing: "Hearing you", transcribing: "Transcribing", working: "Listening",
  speaking: "Speaking", paused: "Listening paused", error: "Error",
};

/** Plain-words phase label shared by the strip and the call stage. */
export const callPhaseLabel = (phase: CallPhase) => LABELS[phase];

export function ListeningToggle({ call, muted, className }: { call: VoiceCallController; muted: boolean; className: string }) {
  const label = muted ? "Resume listening" : "Pause listening";
  const Icon = muted ? Play : Pause;
  return <button type="button" className={className} aria-pressed={muted} aria-label={label} title={label}
    onClick={event => { event.stopPropagation(); call.toggleMute(); }}>
    <Icon size={14} aria-hidden="true" />
  </button>;
}
