import { Monitor } from "lucide-react";
import type { CallSnapshot, VoiceCallController } from "./voiceCall";
import "./CallWindowToggle.css";

export function CallWindowToggle({ call, snapshot }: { call: VoiceCallController; snapshot: CallSnapshot }) {
  const status = snapshot.windowSharing;
  if (!status || !snapshot.active) return null;
  return <div className="call-window-toggle">
    <button type="button" aria-pressed={status.enabled} disabled={status.pending}
      title="Send a screenshot of the active window to the AI provider when you start speaking"
      onClick={event => { event.stopPropagation(); call.setWindowSharing(!status.enabled); }}>
      <Monitor size={13} aria-hidden="true" />
      {status.enabled ? "Window sharing on" : "Share active window"}
    </button>
    {status.notice && <span role="status" title={status.notice}>{status.notice}</span>}
  </div>;
}
