import { Bell, BellOff, Volume2, VolumeX } from "lucide-react";
import type { CallSnapshot, VoiceCallController } from "./voiceCall";

/** "Speak replies" switch for satellite calls (phone, tablet, satellite Mac). Renders nothing where speech is governed elsewhere (host Mac). */
export function SpeakToggle({ call, snapshot, className, iconSize = 14, iconOnly = false, hidden = false }: { call: VoiceCallController; snapshot: CallSnapshot; className?: string; iconSize?: number; iconOnly?: boolean; /** Keeps the button laid out but out of the accessibility tree and tab order (the call stage swaps it for Stop speaking). */ hidden?: boolean }) {
  if (!snapshot.speakable) return null;
  const on = snapshot.speak;
  // Icon-only (call stage): no visible text; the tooltip and accessible name say what pressing does.
  const action = on ? "Stop speaking replies" : "Speak replies";
  return <button type="button" className={className} data-pressed={on} aria-pressed={on} aria-hidden={hidden || undefined} tabIndex={hidden ? -1 : undefined} disabled={hidden || undefined} aria-label={iconOnly ? action : "Speak replies"} title={iconOnly ? action : on ? "Speak replies: on" : "Speak replies: off"} onClick={() => call.setSpeak(!on)}>
    {on ? <Volume2 size={iconSize} aria-hidden="true" /> : <VolumeX size={iconSize} aria-hidden="true" />}{!iconOnly && <span>Speak replies</span>}
  </button>;
}

/** "Acknowledgement sound" switch: the soft cue played when you stop talking. Shown only beside the Speak toggle (satellites); on the host Mac it lives in Local voice settings. */
export function AckCueToggle({ call, snapshot, className, iconSize = 14, iconOnly = false }: { call: VoiceCallController; snapshot: CallSnapshot; className?: string; iconSize?: number; iconOnly?: boolean }) {
  if (!snapshot.speakable) return null;
  const on = snapshot.ackCue !== false;
  return <button type="button" className={className} data-pressed={on} aria-pressed={on} aria-label="Acknowledgement sound" title={on ? "Acknowledgement sound: on" : "Acknowledgement sound: off"} onClick={() => call.setAckCue(!on)}>
    {on ? <Bell size={iconSize} aria-hidden="true" /> : <BellOff size={iconSize} aria-hidden="true" />}{!iconOnly && <span>Acknowledgement sound</span>}
  </button>;
}

/** Status lines for the voice: loading, and the device-voice notice that stays for the whole call. */
export function VoiceStatusLines({ snapshot, className }: { snapshot: CallSnapshot; className?: string }) {
  return <>
    {snapshot.voiceLoading && <p className={className} role="status">Loading voice…</p>}
    {snapshot.voiceNotice && <p className={className} role="status" data-voice-notice="true">{snapshot.voiceNotice}</p>}
  </>;
}
