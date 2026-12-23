import { expect, it } from 'vitest';
import { boardsListReceivedDetail, boardsListSignature, dashboardScopeDetail, DIAG_TARGET_BOARD_ID, DIAG_TARGET_PROJECT_ID } from './boards-diagnostics';

const board = (id: string, scope: any, archived = false) => ({ id, scope, archived });

it('list_received reports the target board scope and archived flag', () => {
  const d = boardsListReceivedDetail([board(DIAG_TARGET_BOARD_ID, { kind: 'project', id: DIAG_TARGET_PROJECT_ID }), board('b2', { kind: 'global' })], 7) as any;
  expect(d.count).toBe(2); expect(d.revision).toBe(7);
  expect(d.target).toEqual({ id: DIAG_TARGET_BOARD_ID, inList: true, scope: `project:${DIAG_TARGET_PROJECT_ID}`, archived: false });
  expect(d.boards).toHaveLength(2);
});
it('list_received reports a missing target and drops the board array before target when too big', () => {
  const many = Array.from({ length: 40 }, (_, i) => board(`board_${i}`, { kind: 'project', id: DIAG_TARGET_PROJECT_ID }));
  const d = boardsListReceivedDetail(many, 1) as any;
  expect(d.target.inList).toBe(false);
  expect(d.boards).toBeUndefined(); expect(d.truncated).toEqual(['boards']);
  expect(JSON.stringify(d).length).toBeLessThan(500);
});
it('signature changes with scope or revision', () => {
  const a = [board('b', { kind: 'global' })], b = [board('b', { kind: 'project', id: 'p' })];
  expect(boardsListSignature(a, 1)).not.toBe(boardsListSignature(b, 1));
  expect(boardsListSignature(a, 1)).not.toBe(boardsListSignature(a, 2));
  expect(boardsListSignature(a, 1)).toBe(boardsListSignature(a, 1));
});
it('dashboard_scope reports the target project and its board count', () => {
  const d = dashboardScopeDetail({
    model: { projects: [{ id: DIAG_TARGET_PROJECT_ID, boards: [] }, { id: 'p2', boards: [{ id: 'x' }] }] },
    boardsPassed: [board(DIAG_TARGET_BOARD_ID, { kind: 'project', id: DIAG_TARGET_PROJECT_ID })],
    boardsAvailable: true, boardsUnavailable: false, boardsLoaded: true, homeScope: 'all',
  }) as any;
  expect(d.boardsPassed).toBe(1); expect(d.projectCount).toBe(2); expect(d.boardsLoading).toBe(false);
  expect(d.projects).toEqual([{ id: 'p2', boards: 1 }]);
  expect(d.target).toMatchObject({ projectInModel: true, projectBoardIds: [], boardInList: true, boardScope: { kind: 'project', id: DIAG_TARGET_PROJECT_ID }, boardArchived: false });
  expect(JSON.stringify(d).length).toBeLessThan(500);
});
