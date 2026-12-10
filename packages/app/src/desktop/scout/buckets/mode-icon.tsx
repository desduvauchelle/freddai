import { Baby, Bot, CircleHelp, Pause, Power, type LucideIcon } from "lucide-react";
import { Tooltip, TooltipContent, TooltipTrigger } from "@freddai/ui/components/tooltip";
import type { AutoMode } from "../auto-api";
import { MODE_HINT, MODE_NAME, MODE_TONE, modeKeyOf, type ModeKey } from "./mode-model";
import "./buckets.css";

/** The one icon set for bucket mode: the editor's mode control, the bucket list, the inflow mode group and the Baby monitor badge all read from here. */
export const MODE_ICON: Record<ModeKey, LucideIcon> = { draft: Power, training: Baby, automatic: Bot, paused: Pause, unknown: CircleHelp };

/** Mode icon with tooltip and accessible name. */
export function BucketModeIcon({ mode, paused, testId, detail }: { mode: AutoMode | "unknown"; paused?: boolean; testId?: string; /** Replaces the one-line meaning in the tooltip (e.g. why the mode is unknown). */ detail?: string }) {
  const key = mode === "unknown" ? "unknown" : modeKeyOf(mode, paused);
  const Icon = MODE_ICON[key];
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span className={`bmi bmi-${MODE_TONE[key]}`} role="img" aria-label={MODE_NAME[key]} data-testid={testId} data-status={key}>
          <Icon size={14} aria-hidden="true" />
        </span>
      </TooltipTrigger>
      <TooltipContent side="bottom"><b>{MODE_NAME[key]}</b> · {detail ?? MODE_HINT[key]}</TooltipContent>
    </Tooltip>
  );
}
