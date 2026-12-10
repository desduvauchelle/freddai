import { useEffect, useState } from "react";
import { ContextMenuItem } from "@freddai/ui/components/context-menu";
import { DropdownMenuItem, DropdownMenuSeparator } from "@freddai/ui/components/dropdown-menu";
import { ContextMenuSeparator } from "@freddai/ui/components/context-menu";
import { GitBranch, Rocket, TriangleAlert } from "lucide-react";
import { errorText, shipTooltip, shipVisible, type GitClient, type GitStatusSummary } from "./git-actions";

/**
 * Git entries for a project card menu: the same actions as the sidebar row (Git history, Commit & push) with the
 * same enablement and counts (`shipVisible` / `shipTooltip`). Status is fetched when the menu opens (mount).
 * Commit & push goes through the host's `onShip`, the handler the sidebar ShipButton uses.
 */
export function ProjectGitActions({ projectId, path, client, onShip, onOpenHistory, menu = "context" }: {
  projectId: string; path: string; client: Pick<GitClient, "status">; menu?: "context" | "dropdown";
  onShip: (projectId: string) => void; onOpenHistory: (projectId: string) => void;
}) {
  const [status, setStatus] = useState<GitStatusSummary | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    let alive = true;
    client.status(path).then(s => { if (alive) { setStatus(s); setError(""); } }, e => {
      if (!alive) return;
      const text = errorText(e);
      setStatus(null);
      // Same rule as the sidebar: a folder that is not a repository has nothing to ship; other failures are shown.
      setError(/not a git repository/i.test(text) ? "" : text);
    });
    return () => { alive = false; };
  }, [client, path]);
  const Item = menu === "dropdown" ? DropdownMenuItem : ContextMenuItem;
  const Separator = menu === "dropdown" ? DropdownMenuSeparator : ContextMenuSeparator;
  const enabled = shipVisible(status);
  const count = status ? status.files + status.ahead : 0;
  return <>
    <Item onSelect={() => onOpenHistory(projectId)}><GitBranch size={14} />Git history</Item>
    {error
      ? <Item disabled title={`Git status failed: ${error}`}><TriangleAlert size={14} />Git status failed</Item>
      : <Item disabled={!enabled} title={status ? (enabled ? shipTooltip(status) : "Everything is already committed and pushed") : undefined}
          onSelect={() => { if (enabled) onShip(projectId); }}>
          <Rocket size={14} />Commit &amp; push
          {enabled && <span className="home-menu-badge" aria-label={status ? shipTooltip(status).replace("Commit & push with an agent · ", "") : undefined}>{count}</span>}
        </Item>}
    <Separator />
  </>;
}
