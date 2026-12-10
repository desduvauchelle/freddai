import { useEffect, useRef, useState } from "react";
import { ProjectObjective } from "./ProjectObjective";

/** One line under a manager's name: the managed project's objective (truncated) or a prompt to set one. Opens the editor in a popover. */
export function ManagerObjectiveLine({ projectId, objective, disabled = false, onSaved }: {
  projectId: string; objective: string | null | undefined; disabled?: boolean; onSaved?: () => void | Promise<void>;
}) {
  const [open, setOpen] = useState(false), box = useRef<HTMLDivElement>(null);
  const text = objective?.trim() ?? "";
  useEffect(() => {
    if (!open) return;
    const away = (e: MouseEvent) => { if (box.current && !box.current.contains(e.target as Node)) setOpen(false); };
    const key = (e: KeyboardEvent) => { if (e.key === "Escape") setOpen(false); };
    document.addEventListener("mousedown", away); document.addEventListener("keydown", key);
    return () => { document.removeEventListener("mousedown", away); document.removeEventListener("keydown", key); };
  }, [open]);
  return <div className="chief-objective-line" ref={box}>
    {text
      ? <button type="button" className="chief-objective-text" title={text} aria-label={`Objective: ${text}. Edit objective`} aria-expanded={open} onClick={() => setOpen(o => !o)}>{text}</button>
      : <><span className="chief-objective-empty">No objective set</span><button type="button" className="chief-objective-set" aria-expanded={open} onClick={() => setOpen(o => !o)}>Set objective</button></>}
    {open && <div className="chief-objective-pop" role="dialog" aria-label="Edit objective">
      <ProjectObjective projectId={projectId} objective={objective} disabled={disabled} onSaved={async () => { await onSaved?.(); setOpen(false); }} />
    </div>}
  </div>;
}
