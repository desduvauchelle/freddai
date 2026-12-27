import { ShieldAlert, ShieldCheck } from "lucide-react";
import type { PermissionMode } from "./types";
import { FULL_ACCESS_ON_HOLD, FULL_ACCESS_ON_HOLD_HINT } from "../permission-picks";

export const supportsFullAccess = (provider: string | undefined) => provider === "codex" || provider === "claude" || provider === "antigravity";
export const effectivePermissionMode = (provider: string | undefined, mode: PermissionMode): PermissionMode =>
  supportsFullAccess(provider) ? mode : "ask";

/** `held`: Full access is the owner's choice, but the thread's agent cannot give it now, so the thread asks (see `permission-picks`). */
export function PermissionSelect({ provider, value, onChange, disabled, held }: {
  provider?: string; value: PermissionMode; onChange: (mode: PermissionMode) => void; disabled?: boolean; held?: boolean;
}) {
  const supported = supportsFullAccess(provider);
  const onHold = supported && !!held && value === "bypass";
  return <span className="permission-control" data-mode={!supported ? "default" : onHold ? "held" : value}>
    {supported && value === "bypass" && !onHold ? <ShieldAlert size={15} aria-hidden="true"/> : <ShieldCheck size={15} aria-hidden="true"/>}
    <select className="permission-select" aria-label={onHold ? `Permissions: ${FULL_ACCESS_ON_HOLD}` : "Permissions"} title={!supported ? "Permission settings are unavailable for this provider." : onHold ? `${FULL_ACCESS_ON_HOLD} · ${FULL_ACCESS_ON_HOLD_HINT}` : `${value === "bypass" ? "Full access" : "Ask for approval"} · Applies to the next message. Bypass allows tools to run without approval.`}
    value={supported ? value : "unsupported"} disabled={disabled || !supported}
    onChange={event => onChange(event.target.value as PermissionMode)}>
    {supported ? <><option value="ask">Ask for approval</option><option value="bypass">{onHold ? FULL_ACCESS_ON_HOLD : "Full access"}</option></> : <option value="unsupported">Permissions: agent default</option>}
  </select></span>;
}
