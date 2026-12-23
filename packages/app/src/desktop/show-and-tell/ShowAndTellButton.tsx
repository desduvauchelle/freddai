import type * as React from "react";
import { AppWindow, Monitor, Square, SquareDashed, Video } from "lucide-react";
import { Button } from "@freddai/ui/components/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@freddai/ui/components/dropdown-menu";
import { Tooltip, TooltipContent, TooltipTrigger } from "@freddai/ui/components/tooltip";
import { showAndTell, useShowAndTell, type ShowAndTellMode, type ShowAndTellOrigin, type ShowAndTellStore } from "./showAndTell";

export const SHOW_AND_TELL_MODES: { mode: ShowAndTellMode; label: string; hint: string }[] = [
  { mode: "screen", label: "Entire Screen", hint: "Record a whole display" },
  { mode: "zone", label: "Zone", hint: "Drag a region of the screen" },
  { mode: "app", label: "App", hint: "Click an app window to record it" },
];

/** Entry point for dashboard header and composer toolbars. Opens an Entire Screen / Zone / App choice, then starts a walk; from a thread composer pass `origin.thread`. */
export function ShowAndTellButton({ origin, className, store = showAndTell, label = "Show and tell", labelled = false, tooltip, itemLabels, icon: Icon = Video, iconSize }: { origin?: ShowAndTellOrigin; className?: string; store?: ShowAndTellStore; label?: string; labelled?: boolean; /** When set, shows a Radix tooltip below the button instead of the native title (needs a TooltipProvider ancestor). */ tooltip?: string; /** Overrides the Entire Screen / Zone / App menu item titles (the card camera says "Record Entire Screen" / "Record Zone" / "Record App"). */ itemLabels?: Partial<Record<ShowAndTellMode, string>>; /** Replaces the trigger icon (default Video). */ icon?: React.ComponentType<{ size?: number; "aria-hidden"?: boolean | "true" | "false" }>; iconSize?: number }) {
  const { walk } = useShowAndTell(store);
  // Only the foreground capture (selecting / recording / stopped) blocks a new walk; processing jobs do not.
  const active = !!walk;
  // While recording the button stays visible and becomes the stop control, instead of a greyed-out camera that reads as missing.
  const withTip = (node: React.ReactElement, text: string) => tooltip ? <Tooltip><TooltipTrigger asChild>{node}</TooltipTrigger><TooltipContent side="bottom" sideOffset={6}>{text}</TooltipContent></Tooltip> : node;
  // Only the button whose origin started the recording becomes the stop control; every other button just looks disabled.
  const mine = (walk?.origin?.project ?? null) === (origin?.project ?? null) && (walk?.origin?.thread ?? null) === (origin?.thread ?? null);
  const othersRecording = walk?.phase === "recording" && !mine;
  if (walk?.phase === "recording" && mine) return withTip(<Button type="button" variant="ghost" size={labelled ? "sm" : "icon"} className={`show-and-tell-button${className ? ` ${className}` : ""}`} data-recording="true"
    aria-label={`Stop ${label.toLowerCase()}`} title={tooltip ? undefined : `Recording — click to stop the ${label.toLowerCase()}`} onClick={() => void store.stop()}>
    <Square size={labelled ? 14 : 16} fill="currentColor" aria-hidden="true" />{labelled && "Stop"}</Button>, `Stop recording`);
  const button = <Button type="button" variant="ghost" size={labelled ? "sm" : "icon"} className={`show-and-tell-button${className ? ` ${className}` : ""}`} aria-label={label} title={othersRecording ? "A show and tell is already recording" : tooltip ? undefined : `${label} — record the screen and your voice`}
    disabled={active} data-other-recording={othersRecording || undefined}><Icon size={iconSize ?? (labelled ? 14 : 16)} aria-hidden="true" />{labelled && label}</Button>;
  if (active) return button;
  return <DropdownMenu>
    {/* DropdownMenuTrigger must wrap the real <button> (Tooltip root renders no DOM), so the tooltip goes outside it. */}
    {tooltip ? <Tooltip><TooltipTrigger asChild><DropdownMenuTrigger asChild>{button}</DropdownMenuTrigger></TooltipTrigger><TooltipContent side="bottom" sideOffset={6}>{tooltip}</TooltipContent></Tooltip> : <DropdownMenuTrigger asChild>{button}</DropdownMenuTrigger>}
    <DropdownMenuContent align="end" className="show-and-tell-mode-menu">
      {SHOW_AND_TELL_MODES.map(m => <DropdownMenuItem key={m.mode} onSelect={() => void store.start(origin, m.mode)}>
        {m.mode === "screen" ? <Monitor aria-hidden="true" /> : m.mode === "zone" ? <SquareDashed aria-hidden="true" /> : <AppWindow aria-hidden="true" />}
        <span className="show-and-tell-mode-text"><strong>{itemLabels?.[m.mode] ?? m.label}</strong><span>{m.hint}</span></span>
      </DropdownMenuItem>)}
    </DropdownMenuContent>
  </DropdownMenu>;
}
