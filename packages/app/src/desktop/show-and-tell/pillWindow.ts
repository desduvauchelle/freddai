/** The recording pill lives in its own always-on-top Tauri window so it stays visible while the user walks through another app. */
import { WebviewWindow } from "@tauri-apps/api/webviewWindow";
import type { ShowAndTell, ShowAndTellRegion } from "./showAndTell";

export const PILL_LABEL = "show-and-tell-pill";
export const PILL_SIZE = { width: 268, height: 40 };
const GAP = 8;

/** Region coordinates are global logical points, top-left origin. Keep the control inside the region’s top-right so a full-screen selection cannot push Stop off-screen. */
export function pillPosition(region: ShowAndTellRegion, size = PILL_SIZE): { x: number; y: number } {
  const x = Math.round(region.x + Math.max(0, region.width - size.width - GAP));
  return { x, y: Math.round(region.y + GAP) };
}
export function pillUrl(walk: Pick<ShowAndTell, "id" | "startedAt">): string {
  const q = new URLSearchParams({ "show-and-tell-pill": "1", id: walk.id, started: String(walk.startedAt ?? Date.now()) });
  return `index.html?${q}`;
}
export const isPillWindow = (search = window.location.search) => new URLSearchParams(search).get("show-and-tell-pill") === "1";

export async function openPill(walk: Pick<ShowAndTell, "id" | "startedAt" | "region">): Promise<void> {
  if (!walk.region) return;
  const existing = await WebviewWindow.getByLabel(PILL_LABEL);
  if (existing) return;
  const pos = pillPosition(walk.region);
  const win = new WebviewWindow(PILL_LABEL, {
    url: pillUrl(walk), title: "Show and tell", x: pos.x, y: pos.y, width: PILL_SIZE.width, height: PILL_SIZE.height,
    decorations: false, transparent: true, alwaysOnTop: true, focus: false, focusable: true, resizable: false, shadow: false, skipTaskbar: true, visibleOnAllWorkspaces: true,
  });
  // `tauri://created` can fire before our listener is registered, so a timeout falls back to asking whether the window exists.
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => { void WebviewWindow.getByLabel(PILL_LABEL).then(w => w ? resolve() : reject(new Error("pill window was not created within 5 seconds")), reject); }, 5000);
    void win.once("tauri://created", () => { clearTimeout(timer); resolve(); });
    void win.once("tauri://error", e => { clearTimeout(timer); reject(new Error(String((e as { payload?: unknown }).payload))); });
  });
}
export async function closePill(): Promise<void> {
  const win = await WebviewWindow.getByLabel(PILL_LABEL);
  await win?.close();
}
