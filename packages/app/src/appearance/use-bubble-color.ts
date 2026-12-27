import { useLayoutEffect, useState } from "react";

export const BUBBLE_COLOR_KEY = "freddai.user-bubble-color";
export const DEFAULT_BUBBLE_COLOR = "#2563eb";
const HEX = /^#[0-9a-f]{6}$/i;

export function normalizeBubbleColor(value: unknown): string {
  return typeof value === "string" && HEX.test(value) ? value.toLowerCase() : DEFAULT_BUBBLE_COLOR;
}

/** Black or white, whichever has the higher WCAG contrast on `color` (always at least 4.5:1). */
export function bubbleTextColor(color: string): "#000000" | "#ffffff" {
  const [r, g, b] = [1, 3, 5].map(i => {
    const c = parseInt(color.slice(i, i + 2), 16) / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  const luminance = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  return 1.05 / (luminance + 0.05) >= (luminance + 0.05) / 0.05 ? "#ffffff" : "#000000";
}

/** The user's message bubble color: device-local like the theme, applied to the document at once and synced across windows. */
export function useBubbleColor() {
  const [color, setColor] = useState(() => {
    try { return normalizeBubbleColor(localStorage.getItem(BUBBLE_COLOR_KEY)); } catch { return DEFAULT_BUBBLE_COLOR; }
  });
  const [saved, setSaved] = useState(true);
  useLayoutEffect(() => {
    const { style } = document.documentElement;
    style.setProperty("--user-bubble", color);
    style.setProperty("--user-bubble-foreground", bubbleTextColor(color));
    try { localStorage.setItem(BUBBLE_COLOR_KEY, color); setSaved(true); } catch { setSaved(false); }
    return () => { style.removeProperty("--user-bubble"); style.removeProperty("--user-bubble-foreground"); };
  }, [color]);
  useLayoutEffect(() => {
    const sync = (event: StorageEvent) => {
      if (event.storageArea === localStorage && (event.key === BUBBLE_COLOR_KEY || event.key === null)) setColor(normalizeBubbleColor(event.newValue));
    };
    window.addEventListener("storage", sync);
    return () => window.removeEventListener("storage", sync);
  }, []);
  return { color, setColor: (value: string) => setColor(normalizeBubbleColor(value)), saved };
}
