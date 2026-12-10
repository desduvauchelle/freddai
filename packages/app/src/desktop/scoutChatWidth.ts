/** Width of the Scout side chat, remembered across launches (same storage pattern as scoutListPreference.ts). */
export const SCOUT_CHAT_WIDTH_KEY = "freddai.scout.chatWidth";
export const SCOUT_CHAT_MIN_WIDTH = 320;
export const SCOUT_CHAT_DEFAULT_WIDTH = 360;
export const SCOUT_CHAT_STEP = 24;

/** Largest allowed width: about 60% of the window, never below the minimum. */
export function scoutChatMaxWidth(windowWidth: number): number {
  return Math.max(SCOUT_CHAT_MIN_WIDTH, Math.floor(windowWidth * 0.6));
}

/** Below this viewport width the side chat is a full-width overlay (phones), not a pixel slice. */
export const SCOUT_CHAT_OVERLAY_BELOW = 700;
/** Value for `--scout-chat-w`: the whole container on narrow viewports (the stylesheet's `min(100%, var)` then fills it), the remembered px width otherwise. */
export function scoutChatCssWidth(width: number, windowWidth: number): string {
  return windowWidth < SCOUT_CHAT_OVERLAY_BELOW ? "100%" : `${width}px`;
}

export function clampScoutChatWidth(width: number, windowWidth: number): number {
  if (!Number.isFinite(width)) return SCOUT_CHAT_DEFAULT_WIDTH;
  return Math.round(Math.min(scoutChatMaxWidth(windowWidth), Math.max(SCOUT_CHAT_MIN_WIDTH, width)));
}

export function readScoutChatWidth(storage: Pick<Storage, "getItem">): number {
  try {
    const raw = storage.getItem(SCOUT_CHAT_WIDTH_KEY);
    const n = raw === null ? NaN : Number(raw);
    return Number.isFinite(n) ? n : SCOUT_CHAT_DEFAULT_WIDTH;
  } catch { return SCOUT_CHAT_DEFAULT_WIDTH; }
}

export function writeScoutChatWidth(storage: Pick<Storage, "setItem">, width: number): void {
  try { storage.setItem(SCOUT_CHAT_WIDTH_KEY, String(Math.round(width))); } catch { /* storage unavailable: width stays in memory */ }
}
