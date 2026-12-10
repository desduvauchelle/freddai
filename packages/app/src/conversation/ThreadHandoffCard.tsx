import { useContext } from "react";
import type { HandoffSummary } from "@freddai/shared/agent/types";
import { isTauri } from "@tauri-apps/api/core";
import { openUrl } from "@tauri-apps/plugin-opener";
import { BrowserContext } from "./browser-context";
import { HandoffCard } from "./HandoffCard";
import type { ResolveHandoff } from "./handoff";
import { useThreadHandoff } from "./useThreadHandoff";

async function openExternally(url: string) {
  if (isTauri()) { await openUrl(url); return; }
  if (!window.open(url, "_blank", "noopener,noreferrer")) throw new Error("The browser blocked the new tab. Allow pop-ups and try again.");
}

/** Renders the waiting handoff for a thread, if any. Desktop passes no `resolve` (Tauri invoke); mobile passes the companion client's. */
export function ThreadHandoffCard({ threadId, handoffs, resolve, disabled }: {
  threadId: string; handoffs?: readonly HandoffSummary[] | null; resolve?: ResolveHandoff; disabled?: boolean;
}) {
  const { handoff, resolve: run, resolving, error, resolved } = useThreadHandoff(threadId, { handoffs, resolve });
  // Inside the desktop BrowserWorkspace this opens the thread's embedded browser; elsewhere the system browser.
  const panel = useContext(BrowserContext);
  if (!handoff) return null;
  return <HandoffCard handoff={handoff} resolving={resolving} resolved={resolved} error={error} disabled={disabled} onResolve={run}
    onOpenPage={url => panel ? panel(url) : openExternally(url)} />;
}
