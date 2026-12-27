import { Button } from "@freddai/ui/components/button";
import { ColorField } from "../desktop/ColorField";
import { DEFAULT_BUBBLE_COLOR, type useBubbleColor } from "./use-bubble-color";
import "./bubble-color.css";

/** Settings > Appearance, shared by the Mac and the phone. The preview reads the same document variables as the transcript. */
export function BubbleColorSetting({ bubble }: { bubble: ReturnType<typeof useBubbleColor> }) {
  return <div className="bubble-color-setting">
    <p className="bubble-color-preview" aria-hidden="true">Your messages look like this</p>
    <ColorField label="Message bubble color" value={bubble.color} onChange={bubble.setColor} />
    {bubble.color !== DEFAULT_BUBBLE_COLOR && <Button type="button" variant="outline" size="sm" onClick={() => bubble.setColor(DEFAULT_BUBBLE_COLOR)}>Reset to default</Button>}
    {!bubble.saved && <p role="status">The color is applied, but could not be saved on this device.</p>}
  </div>;
}
