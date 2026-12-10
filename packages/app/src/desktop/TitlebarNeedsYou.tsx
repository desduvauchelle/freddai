import { Bell } from "lucide-react";
import { Button } from "@freddai/ui/components/button";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@freddai/ui/components/tooltip";
import { statusText } from "./commander/CommanderCluster";

export type NeedsYouStatus = { needs_you: number; running: number; done_today: number };

/** Top-bar shortcut to the commander page with a count of threads that need the user. */
export function TitlebarNeedsYou({ name, status, onOpen }: { name: string; status?: NeedsYouStatus; onOpen: () => void }) {
  const s = status ?? { needs_you: 0, running: 0, done_today: 0 };
  const label = s.needs_you > 0 ? `${name}: ${s.needs_you} need you` : `${name}: nothing needs you`;
  return <TooltipProvider><Tooltip>
    <TooltipTrigger asChild>
      <Button type="button" variant="ghost" size="icon" className="titlebar-needs-you" data-needs={s.needs_you > 0} aria-label={label} onClick={onOpen}>
        <Bell size={16} aria-hidden="true" />
        {s.needs_you > 0 && <span className="titlebar-needs-you-badge" data-testid="needs-you-badge" aria-hidden="true">{s.needs_you > 9 ? "9+" : s.needs_you}</span>}
      </Button>
    </TooltipTrigger>
    <TooltipContent side="bottom" sideOffset={6}>{statusText(s).replace("needs you", "need you")}</TooltipContent>
  </Tooltip></TooltipProvider>;
}
