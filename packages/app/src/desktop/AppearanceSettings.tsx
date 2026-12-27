import type { CSSProperties } from "react";
import type { useFontSizes } from "./use-font-sizes";
import { Check } from "lucide-react";
import { Button } from "@freddai/ui/components/button";
import { themes, type Theme } from "./themes";
import { BubbleColorSetting } from "../appearance/BubbleColorSetting";
import type { useBubbleColor } from "../appearance/use-bubble-color";

export function AppearanceSettings({ theme, onChange, saved, appearance, fontSizes, bubble }: { bubble: ReturnType<typeof useBubbleColor>; fontSizes: ReturnType<typeof useFontSizes>; appearance: "light" | "dark"; theme: Theme; onChange: (value: Theme) => void; saved: boolean }) {
  return <section aria-labelledby="theme-heading">
    <div className="appearance-card">
      <header className="appearance-card-header">
        <h2>Font size</h2>
        <p>Use <kbd>⌘</kbd> <kbd>+</kbd> / <kbd>−</kbd> over the thread list or chat to resize its text (keyboard focus is used when the pointer is elsewhere). <kbd>⌘</kbd> <kbd>0</kbd> resets that area.</p>
      </header>
      <div className="appearance-rows">
        {(["threads", "chat"] as const).map(region => <label key={region} className="appearance-row">
          <span className="appearance-row-label">{region === "threads" ? "Thread list" : "Chat text"}</span>
          <input aria-label={`${region === "threads" ? "Thread list" : "Chat text"} font size`} type="range" min={10} max={24} step={1} value={fontSizes.sizes[region]} onChange={event => fontSizes.setSize(region, Number(event.target.value))} />
          <output className="appearance-row-value">{fontSizes.sizes[region]} px</output>
        </label>)}
      </div>
      <p role="status" className="appearance-card-note">{fontSizes.saved ? "Font sizes are saved on this device." : "Font sizes are applied, but could not be saved on this device."}</p>
    </div>
    <div className="appearance-card">
      <header className="appearance-card-header"><h2>Message bubble</h2><p>The color behind your own messages. Replies have no bubble, except what the voice says in a call.</p></header>
      <BubbleColorSetting bubble={bubble} />
    </div>
    <div className="appearance-card">
      <header className="appearance-card-header"><h2 id="theme-heading">Theme</h2><p>Choose a color palette. Porcelain and Parchment stay light. The other palettes follow your device’s appearance.</p></header>
      <div className="theme-grid" role="group" aria-label="Workspace theme">
      {themes.map(preset => {
        const palette = preset.palette[appearance];
        const swatches = [palette.background, palette.primary, palette.secondary, palette.accent, ...palette.charts];
        return <Button key={preset.id} variant="outline" className="theme-choice" aria-pressed={theme === preset.id} onClick={() => onChange(preset.id)}>
          <span className="theme-preview" aria-hidden="true" style={{ "--preview-background": palette.background, "--preview-sidebar": palette.sidebar, "--preview-primary": palette.primary, "--preview-border": palette.border } as CSSProperties}>
            <span className="theme-preview-sidebar"><i /><i /><i /></span><span className="theme-preview-content"><i /><i /><i /></span>
          </span>
          <span className="theme-swatches" aria-hidden="true">{swatches.map((color, index) => <b key={index} style={{ background: color }} />)}</span>
          <span className="theme-choice-name">{preset.name}{theme === preset.id && <Check aria-hidden="true" size={16} />}</span>
          <span className="theme-choice-description">{preset.description}</span>
        </Button>;
      })}
      </div>
      <p role="status" className="appearance-card-note">{saved ? "Your theme is saved on this device." : "Your theme is applied, but could not be saved on this device."}</p>
    </div>
  </section>;
}
