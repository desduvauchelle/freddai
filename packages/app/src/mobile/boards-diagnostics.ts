import type { BoardMeta } from '../boards/boards-api';

/** Diagnostics for "a board is in All boards but not on its project card" (cause unproven). Pure builders so they are testable; the Mac's `client_log` keeps only the first 500 chars of the detail JSON, so each builder drops optional parts (never `target`) until it fits. */
export const DIAG_TARGET_PROJECT_ID = 'ec23a8ca-eef8-45d1-b968-aea3d7d413db';
export const DIAG_TARGET_BOARD_ID = 'board_334ca1dc9f02';
const DETAIL_BUDGET = 470;

type Detail = Record<string, unknown>;
const size = (d: Detail) => JSON.stringify(d).length;
/** Removes the named optional keys, in order, until the detail serialises within the Mac's cap. */
function fit(detail: Detail, droppable: string[]): Detail {
  const out = { ...detail };
  for (const key of droppable) { if (size(out) <= DETAIL_BUDGET) break; delete out[key]; out.truncated = [...((out.truncated as string[] | undefined) ?? []), key]; }
  return out;
}
const scopeText = (b: Pick<BoardMeta, 'scope'>) => b.scope.kind === 'global' ? 'global' : `${b.scope.kind}:${b.scope.id}`;

/** `boards.list_received`: what the phone got from the Mac's board list. */
export function boardsListReceivedDetail(boards: readonly Pick<BoardMeta, 'id' | 'scope' | 'archived'>[], revision: number | undefined): Detail {
  const target = boards.find(b => b.id === DIAG_TARGET_BOARD_ID);
  return fit({
    count: boards.length, revision,
    target: { id: DIAG_TARGET_BOARD_ID, inList: !!target, scope: target ? scopeText(target) : null, archived: target ? !!target.archived : null },
    boards: boards.map(b => ({ id: b.id, scope: b.scope, archived: !!b.archived })),
  }, ['boards']);
}
export const boardsListSignature = (boards: readonly Pick<BoardMeta, 'id' | 'scope' | 'archived'>[], revision: number | undefined) =>
  `${revision}|${boards.length}|${boards.map(b => `${b.id}:${scopeText(b)}:${b.archived ? 1 : 0}`).join(',')}`;

export type DashboardScopeInput = {
  model: { projects: readonly { id: string; boards?: readonly { id: string }[] }[] };
  boardsPassed: readonly Pick<BoardMeta, 'id' | 'scope' | 'archived'>[];
  boardsAvailable: boolean; boardsUnavailable: boolean; boardsLoaded: boolean; homeScope: string;
};
/** `boards.dashboard_scope`: what was handed to `buildDashboardModel` and what came out for projects. */
export function dashboardScopeDetail({ model, boardsPassed, boardsAvailable, boardsUnavailable, boardsLoaded, homeScope }: DashboardScopeInput): Detail {
  const targetProject = model.projects.find(p => p.id === DIAG_TARGET_PROJECT_ID);
  const board = boardsPassed.find(b => b.id === DIAG_TARGET_BOARD_ID);
  return fit({
    boardsAvailable, boardsUnavailable, boardsLoading: !boardsLoaded, boardsPassed: boardsPassed.length, homeScope, projectCount: model.projects.length,
    target: {
      projectId: DIAG_TARGET_PROJECT_ID, projectInModel: !!targetProject, projectBoardIds: (targetProject?.boards ?? []).map(b => b.id),
      boardInList: !!board, boardScope: board ? board.scope : null, boardArchived: board ? !!board.archived : null,
    },
    projects: model.projects.filter(p => (p.boards?.length ?? 0) > 0).map(p => ({ id: p.id, boards: p.boards!.length })),
  }, ['projects']);
}
