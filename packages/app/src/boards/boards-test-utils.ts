import type { BoardMeta, BoardsClient } from "./boards-api";

export const NOW = Date.UTC(2026, 11, 8, 12, 0, 0);
export function makeBoard(over: Partial<BoardMeta> = {}): BoardMeta {
  return {
    id: "p1", title: "Pipeline", description: "Deals in flight", scope: { kind: "global" }, scopeLabel: "Global", archived: false,
    version: 2, bytes: 2048, hash: "h2", createdAt: NOW - 86_400_000, updatedAt: NOW - 20 * 60_000, checkedAt: NOW - 20 * 60_000,
    refresh: { instructions: "Update it", project: "proj", cron: null, timezone: null, scheduleId: null, lastReportAt: null, error: null, unattended: false },
    versions: [{ version: 1, at: NOW - 86_400_000, bytes: 1000, hash: "h1" }, { version: 2, at: NOW - 20 * 60_000, bytes: 2048, hash: "h2" }],
    status: "ok", statusDetail: null, nextRefreshAt: null, refreshable: true, lastViewedAt: NOW - 60_000, idleSkippedAt: 0, idlePaused: false, link: "freddai://board/p1", ...over,
  };
}
