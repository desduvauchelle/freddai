import { DashboardWidgets } from "./DashboardWidgets";
import type { BoardMeta, BoardsClient } from "./boards-api";

type Named = { id: string; color?: string | null };

/** Home's widget section, fed by the dashboard's `boards` prop (absent client = Boards unavailable here, nothing renders). */
export function HomeBoardWidgets({ boards, projects, workspaces, onOpenThread }: {
  boards?: { boards: readonly BoardMeta[]; onOpen: (id: string) => void; client?: BoardsClient; onChanged?: () => void | Promise<void> };
  projects?: readonly Named[]; workspaces?: readonly Named[]; onOpenThread?: (id: string) => void;
}) {
  if (!boards?.client) return null;
  const scopeColor = (scope: BoardMeta["scope"]) => scope.kind === "global" ? null : (scope.kind === "project" ? projects : workspaces)?.find(x => x.id === scope.id)?.color ?? null;
  return <DashboardWidgets boards={boards.boards} client={boards.client} onChanged={boards.onChanged ?? (() => {})} onOpen={boards.onOpen} onOpenThread={onOpenThread} scopeColor={scopeColor} />;
}
