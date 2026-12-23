import { Crosshair } from "lucide-react";
import { ProjectPill } from "../ProjectPill";
import { callFocusChipState, type CallFocus } from "../conversation/callFocus";
import "./CallFocusChip.css";

/** What a call shows about "this one": the live focus, the snapshot locked while the user speaks, or that focus could not be read. */
export type CallFocusView = { focus: CallFocus | null; /** The focus locked at speech start (shown instead of `focus` while set). */ locked?: CallFocus | null; /** Focus could not be read (a Tauri failure). */ unavailable?: boolean };

/** Compact, non-interactive "current target" indicator beside the Master Chief call controls. */
export function CallFocusChip({ view, className }: { view: CallFocusView; className?: string }) {
  const lockedNow = !!view.locked;
  const chip = callFocusChipState(lockedNow ? view.locked! : view.focus, lockedNow, !!view.unavailable);
  const body = chip.state === "project"
    ? <ProjectPill name={chip.projectName} title={chip.title} />
    : <span className="call-focus-label">{chip.label}</span>;
  return <div className={[className, "call-focus-chip", lockedNow && "is-locked"].filter(Boolean).join(" ")} data-state={chip.state} data-testid="call-focus-chip"
    {...(lockedNow ? { "data-locked": "true" } : {})} role="status" aria-label={chip.title ?? chip.label} title={chip.title ?? chip.label}>
    <Crosshair size={13} aria-hidden="true" />
    {body}
  </div>;
}
