import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";

// App-wide interface zoom (View > Actual Size / Zoom In / Zoom Out). Rust owns the level (ui_zoom.rs).
// Menu clicks arrive as "ui-zoom-command"; a view with its own zoom (the PDF viewer) can claim the command first.

export type ZoomCommand = "in" | "out" | "reset";
/** Returns true when the local view handled the command (so the app-wide level stays put). */
export type LocalZoomHandler = (command: ZoomCommand) => boolean;

const locals: LocalZoomHandler[] = [];

/** Registers a view-local zoom. The most recently registered handler is asked first. */
export function registerLocalZoom(handler: LocalZoomHandler): () => void {
  locals.push(handler);
  return () => {
    const i = locals.lastIndexOf(handler);
    if (i >= 0) locals.splice(i, 1);
  };
}

export async function runZoomCommand(command: ZoomCommand, call: (action: string) => Promise<unknown> = action => invoke("ui_zoom_command", { action })): Promise<"local" | "app"> {
  for (let i = locals.length - 1; i >= 0; i--) if (locals[i]!(command)) return "local";
  await call(command);
  return "app";
}

/** Cmd+Shift+= (Cmd++) is not a menu key equivalent, so the page sees it; Cmd+= / Cmd+- / Cmd+0 come from the menu. */
export function zoomCommandForKey(e: Pick<KeyboardEvent, "key" | "metaKey" | "ctrlKey" | "altKey" | "defaultPrevented">): ZoomCommand | null {
  if (e.defaultPrevented || !e.metaKey || e.ctrlKey || e.altKey) return null;
  return e.key === "+" ? "in" : null;
}

function report(command: ZoomCommand, error: unknown) {
  console.error(JSON.stringify({ event: "ui_zoom.command_failed", command, error: String((error as { message?: unknown } | null)?.message ?? error) }));
}

export function installUiZoomRouting(): () => void {
  let stop: (() => void) | undefined, cancelled = false;
  listen<ZoomCommand>("ui-zoom-command", e => { void runZoomCommand(e.payload).catch(err => report(e.payload, err)); })
    .then(un => { if (cancelled) un(); else stop = un; })
    .catch(err => report("in", err));
  const onKey = (e: KeyboardEvent) => {
    const command = zoomCommandForKey(e);
    if (!command) return;
    e.preventDefault();
    void runZoomCommand(command).catch(err => report(command, err));
  };
  window.addEventListener("keydown", onKey);
  return () => { cancelled = true; stop?.(); window.removeEventListener("keydown", onKey); };
}
