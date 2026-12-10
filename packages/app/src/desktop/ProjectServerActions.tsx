import { ContextMenuItem, ContextMenuSeparator } from "@freddai/ui/components/context-menu";
import { DropdownMenuItem, DropdownMenuSeparator } from "@freddai/ui/components/dropdown-menu";
import { ExternalLink, Loader2, Play, Server, Square, TriangleAlert } from "lucide-react";
import type { DevServerConfig } from "./types";
import type { ProjectServerStatus } from "./useProjectServers";

const firstLine = (text: string | undefined) => (text ?? "").split("\n").map(l => l.trim()).find(Boolean) ?? "";
/** Short failure reason for a one-line label: first non-empty line, capped. */
export function shortServerReason(status: ProjectServerStatus | undefined): string {
  const line = firstLine(status?.detail) || "Unknown reason";
  return line.length > 80 ? `${line.slice(0, 79)}…` : line;
}
const serverPort = (status: ProjectServerStatus | undefined, config: DevServerConfig | null | undefined) => status?.port ?? config?.port;
function serverUrl(status: ProjectServerStatus | undefined, config: DevServerConfig | null | undefined): string | undefined {
  if (status?.url) return status.url;
  const port = serverPort(status, config);
  return port ? `http://localhost:${port}${config?.path || "/"}` : undefined;
}

/**
 * Dev server entries for a project menu (sidebar "..." menu, dashboard tile dropdown and context menu).
 * `status` comes from `useProjectServers`; without one yet, a configured server is treated as stopped.
 */
export function ProjectServerActions({ config, status, pollError, menu = "context", onSetUp, onStart, onStop, onOpen }: {
  config: DevServerConfig | null | undefined; status?: ProjectServerStatus; pollError?: string; menu?: "context" | "dropdown";
  onSetUp: () => void; onStart: () => void; onStop: () => void; onOpen: (url: string) => void;
}) {
  const Item = menu === "dropdown" ? DropdownMenuItem : ContextMenuItem;
  const Separator = menu === "dropdown" ? DropdownMenuSeparator : ContextMenuSeparator;
  const configured = status?.configured ?? !!config;
  if (!configured) return <><Item onSelect={onSetUp}><Server size={14} />Set up dev server…</Item><Separator /></>;
  const state = status?.state ?? "stopped";
  const port = serverPort(status, config);
  const url = serverUrl(status, config);
  const open = url && <Item onSelect={() => onOpen(url)}><ExternalLink size={14} />Open localhost:{port}</Item>;
  return <>
    {pollError && <Item disabled title={`Server status failed: ${pollError}`}><TriangleAlert size={14} />Server status unavailable</Item>}
    {state === "starting" && <Item disabled><Loader2 size={14} />Starting server…</Item>}
    {state === "running" && (status?.managed === false
      ? <Item disabled title="Something other than Freddai is listening on this port"><Server size={14} />Server running (started outside Freddai)</Item>
      : <Item onSelect={onStop}><Square size={14} />Stop server</Item>)}
    {state === "running" && open}
    {state === "failed" && <Item disabled title={status?.detail || undefined}><TriangleAlert size={14} />Failed: {shortServerReason(status)}</Item>}
    {(state === "stopped" || state === "failed") && <Item onSelect={onStart}><Play size={14} />Start server</Item>}
    <Separator />
  </>;
}

/** Accessible one-line description of a non-stopped server, or "" when no indicator should show. */
export function serverIndicatorLabel(status: ProjectServerStatus | undefined): string {
  if (!status?.configured || status.state === "stopped") return "";
  const where = status.port ? ` on localhost:${status.port}` : "";
  if (status.state === "running") return `Dev server running${where}${status.managed === false ? " (started outside Freddai)" : ""}`;
  if (status.state === "starting") return `Dev server starting${where}`;
  return `Dev server failed: ${shortServerReason(status)}`;
}

/** Small dot next to the project name: running green, starting amber (pulsing), failed red. Hidden when stopped. */
export function ProjectServerDot({ status }: { status: ProjectServerStatus | undefined }) {
  const label = serverIndicatorLabel(status);
  if (!label || !status) return null;
  const tone = status.state === "running" ? "Done" : status.state === "starting" ? "Needs-you" : "Failed";
  return <span role="img" aria-label={label} title={label} className={`state-dot state-${tone} project-server-dot project-server-${status.state}`} />;
}
