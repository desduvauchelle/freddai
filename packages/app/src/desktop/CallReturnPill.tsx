import { Phone, PhoneOff } from "lucide-react";
import "./CallReturnPill.css";

export function CallReturnPill({ label, onReturn, onEnd, floating = false }: {
  label: string;
  onReturn: () => void;
  onEnd: () => void;
  floating?: boolean;
}) {
  return <aside className="call-return-pill" data-floating={floating || undefined} aria-label="Active voice call">
    <button type="button" className="call-return-open" aria-label="Return to call" onClick={onReturn}>
      <Phone size={14} aria-hidden="true" />
      <span role="status">{label}</span>
    </button>
    <button type="button" className="call-return-end" aria-label="End call" onClick={onEnd}>
      <PhoneOff size={15} aria-hidden="true" />
    </button>
  </aside>;
}
