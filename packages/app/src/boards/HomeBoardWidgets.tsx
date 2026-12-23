import type { HomeColumns } from "../desktop/home-columns";
import type { BoardScopeOptions } from "./BoardWidget";
import { DashboardWidgets } from "./DashboardWidgets";
import type { BoardMeta, BoardsClient } from "./boards-api";

/** Home's widget section, fed by the dashboard's `boards` prop (absent client = Boards unavailable here, nothing renders). */
export function HomeBoardWidgets({ boards, onOpenThread, scopeOptions, columns }: {
  columns?: HomeColumns;
  scopeOptions?: BoardScopeOptions;
  boards?: { boards: readonly BoardMeta[]; onOpen: (id: string) => void; client?: BoardsClient; onChanged?: () => void | Promise<void> };
  onOpenThread?: (id: string) => void;
}) {
  if (!boards?.client) return null;
  return <DashboardWidgets boards={boards.boards} client={boards.client} onChanged={boards.onChanged ?? (() => {})} onOpen={boards.onOpen} onOpenThread={onOpenThread} scopeOptions={scopeOptions} columns={columns} />;
}
