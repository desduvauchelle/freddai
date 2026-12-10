import { useEffect, useState, type ReactNode } from "react";
import type { ManagerAvatarChoice } from "@freddai/shared/agent/types";
import { Popover, PopoverContent, PopoverTrigger } from "@freddai/ui/components/popover";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@freddai/ui/components/tabs";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@freddai/ui/components/tooltip";
import { ManagerAvatar } from "./ManagerAvatar";
import { FUR_ORDER, FUR_PRESETS, defaultFurFor, furSwatch, isFur, type Fur } from "./fur";
import { PixelTamias } from "./PixelTamias";
import { SoftTamias } from "./SoftTamias";
import { SOFT_COLORS, SOFT_SHAPES, defaultSoftColorFor, isSoftColor, isSoftShape, type SoftColor, type SoftShape } from "./soft";
import "./avatar.css";

const sameChoice = (a?: ManagerAvatarChoice | null, b?: ManagerAvatarChoice | null) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
const styleOf = (a?: ManagerAvatarChoice | null): "letter" | "pixel" | "soft" => a?.style === "pixel" || a?.style === "soft" ? a.style : "letter";

/** Clickable manager avatar that opens an "Avatar" popover. A selection applies at once and is saved through `save`; a failed save reverts and the error is shown in the popover. */
export function ManagerAvatarPicker({ avatar, name, color, size = 60, state = "idle", save, disabled = false, children }: {
  avatar?: ManagerAvatarChoice | null; name: string; color?: string | null; size?: number; state?: "idle" | "think";
  /** Persists the choice; reject to revert. */
  save: (next: ManagerAvatarChoice) => Promise<void>;
  disabled?: boolean; children?: ReactNode;
}) {
  // `pending` is the optimistic choice; it stays until the host hands back a different `avatar` prop.
  const [pending, setPending] = useState<{ value: ManagerAvatarChoice } | null>(null), [error, setError] = useState(""), [open, setOpen] = useState(false);
  const propKey = JSON.stringify(avatar ?? null);
  useEffect(() => { setPending(null); }, [propKey]);
  const shown = pending ? pending.value : avatar ?? null;
  const [tab, setTab] = useState<string>(styleOf(shown));
  useEffect(() => { if (open) setTab(styleOf(shown)); }, [open]); // eslint-disable-line react-hooks/exhaustive-deps
  const fur: Fur = shown?.style === "pixel" && isFur(shown.fur) ? shown.fur : defaultFurFor(color);
  const shape: SoftShape = shown?.style === "soft" && isSoftShape(shown.shape) ? shown.shape : "pip";
  const softColor: SoftColor = shown?.style === "soft" && isSoftColor(shown.color) ? shown.color : defaultSoftColorFor(color);

  async function choose(next: ManagerAvatarChoice) {
    if (sameChoice(shown, next)) return;
    const previous = pending, before = shown;
    setError(""); setPending({ value: next });
    try { await save(next); }
    catch (e) {
      console.error("[avatar] couldn't save the manager avatar", e, { before, next });
      setPending(previous); setError(`Couldn't save the avatar: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  return <Popover open={open} onOpenChange={setOpen}>
    <TooltipProvider><Tooltip>
      <TooltipTrigger asChild>
        <PopoverTrigger asChild>
          <button type="button" className="manager-avatar-open" disabled={disabled} aria-label={`Change ${name} avatar`}>
            <ManagerAvatar avatar={shown} name={name} color={color} size={size} state={state} />
          </button>
        </PopoverTrigger>
      </TooltipTrigger>
      <TooltipContent side="bottom">Change avatar</TooltipContent>
    </Tooltip></TooltipProvider>
    {children}
    <PopoverContent className="manager-avatar-popover" aria-label="Avatar">
      <h3 className="manager-avatar-title">Avatar</h3>
      <Tabs value={tab} onValueChange={setTab}>
        <TabsList aria-label="Avatar style">
          <TabsTrigger value="letter">Letter</TabsTrigger>
          <TabsTrigger value="pixel">Pixel</TabsTrigger>
          <TabsTrigger value="soft">Soft</TabsTrigger>
        </TabsList>
        <TabsContent value="letter">
          <div className="manager-avatar-grid">
            <button type="button" className="manager-avatar-choice" aria-pressed={styleOf(shown) === "letter"} aria-label="Letter" onClick={() => void choose({ style: "letter" })}>
              <ManagerAvatar avatar={null} name={name} color={color} size={36} />
            </button>
          </div>
          <p className="manager-avatar-hint">The project's initial on its colour.</p>
        </TabsContent>
        <TabsContent value="pixel">
          <div className="manager-avatar-grid" role="group" aria-label="Fur">
            {FUR_ORDER.map(f => <button key={f} type="button" className="manager-avatar-choice" aria-pressed={shown?.style === "pixel" && fur === f} aria-label={FUR_PRESETS[f].label} title={FUR_PRESETS[f].label} onClick={() => void choose({ style: "pixel", fur: f })}>
              <PixelTamias fur={f} size={44} label={`${FUR_PRESETS[f].label} fur`} />
              <i className="manager-avatar-swatch" style={{ background: furSwatch(f) }} aria-hidden="true" />
            </button>)}
          </div>
        </TabsContent>
        <TabsContent value="soft">
          <div className="manager-avatar-grid manager-avatar-shapes" role="group" aria-label="Shape">
            {(Object.keys(SOFT_SHAPES) as SoftShape[]).map(s => <button key={s} type="button" className="manager-avatar-choice" aria-pressed={shown?.style === "soft" && shape === s} aria-label={SOFT_SHAPES[s]} title={SOFT_SHAPES[s]} onClick={() => void choose({ style: "soft", shape: s, color: softColor })}>
              <SoftTamias shape={s} color={softColor} size={40} frozen label={`${SOFT_SHAPES[s]} shape`} />
            </button>)}
          </div>
          <div className="manager-avatar-colors" role="group" aria-label="Colour">
            {(Object.keys(SOFT_COLORS) as SoftColor[]).map(c => <button key={c} type="button" className="manager-avatar-color" aria-pressed={shown?.style === "soft" && softColor === c} aria-label={SOFT_COLORS[c][0]} title={SOFT_COLORS[c][0]} style={{ background: SOFT_COLORS[c][1] }} onClick={() => void choose({ style: "soft", shape, color: c })} />)}
          </div>
        </TabsContent>
      </Tabs>
      {error && <p className="manager-avatar-error" role="alert">{error}</p>}
    </PopoverContent>
  </Popover>;
}
