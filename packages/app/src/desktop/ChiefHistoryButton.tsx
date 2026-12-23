import { History } from "lucide-react";
import { Button } from "@freddai/ui/components/button";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@freddai/ui/components/tooltip";

/** Master Chief conversation header shortcut to Master Chief's History (the one-off threads it launched outside your projects). No counter: nothing here needs the user. */
export function ChiefHistoryButton({ name, onOpen }: { name: string; onOpen: () => void }) {
  const label = `${name} history`;
  return <TooltipProvider><Tooltip>
    <TooltipTrigger asChild>
      <Button type="button" variant="ghost" size="icon" className="chief-history" aria-label={label} onClick={onOpen}>
        <History size={16} aria-hidden="true" />
      </Button>
    </TooltipTrigger>
    <TooltipContent side="bottom" sideOffset={6}>{label}</TooltipContent>
  </Tooltip></TooltipProvider>;
}
