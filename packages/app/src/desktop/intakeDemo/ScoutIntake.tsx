import { useEffect, useState, type Ref } from "react";
import { Cloud, Inbox, X } from "lucide-react";
import { Button } from "@freddai/ui/components/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@freddai/ui/components/tooltip";
import { SourcePit } from "./SourcePit";
import "./intake.css";

export function IntakeButton({ onOpen }: { onOpen(): void }) {
  // Needs a TooltipProvider ancestor (the titlebar actions provide one). The text label turns sr-only in dense titlebars, so the tooltip carries the name.
  return <Tooltip>
    <TooltipTrigger asChild><Button variant="ghost" size="sm" className="titlebar-intake" onClick={onOpen}><Inbox size={16} aria-hidden="true" /><span className="titlebar-intake-label">Intake</span></Button></TooltipTrigger>
    <TooltipContent side="bottom" sideOffset={6}>Intake: review Scout inbox</TooltipContent>
  </Tooltip>;
}

/** The desktop shell moves its existing Scout host into this slot. No second sync loop. */
export function ScoutIntake({ slot, draining, close }: {
  slot: Ref<HTMLDivElement>;
  draining: boolean;
  close(): void;
}) {
  // The Intake page is revealed when the falling dots cover the screen (reported by SourcePit), not on a fixed timer.
  const [covered, setCovered] = useState(false);
  useEffect(() => {
    if (!draining) return;
    const timer = window.setTimeout(close, matchMedia("(prefers-reduced-motion: reduce)").matches ? 0 : 900);
    return () => window.clearTimeout(timer);
  }, [draining, close]);

  return <section className="fd-intake fd-live" aria-label="Scout intake" data-phase={draining ? "drain" : "enter"} data-covered={covered || draining}>
    <header className="fd-intake-toolbar" data-tauri-drag-region>
      <div><Cloud size={16} /> Intake <span>Scout · Actions apply to your inbox</span></div>
      <Button autoFocus variant="ghost" size="sm" onClick={close}><X /> Close intake</Button>
    </header>
    <div className="scout-pane-slot" ref={slot} inert={draining} />
    <SourcePit drain={draining} onCovered={() => setCovered(true)} />
  </section>;
}
