import type { BoardAction, BoardMeta, BoardsClient, BoardWidgetSize } from "./boards-api";

const min = 60_000, hour = 3_600_000;
const doc = (title: string, body: string) => `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>body{font:16px -apple-system,system-ui,sans-serif;margin:0;padding:16px;color:#1c1c1e;background:#fff}h1{font-size:22px}a{color:#0a64c8;display:block;padding:10px 0}.n{font-size:34px;font-weight:700}</style></head><body><h1>${title}</h1>${body}</body></html>`;

/** Three boards for offline work (one global, one workspace, one project; the workspace board failed its last refresh). */
export function createBoardsFixture(ids: { thread: string; workspace: { id: string; name: string }; project: { id: string; name: string } }): BoardsClient {
  const now = Date.now();
  const make = (id: string, title: string, scope: BoardMeta["scope"], scopeLabel: string, body: string, over: Partial<BoardMeta> = {}): { meta: BoardMeta; html: string } => {
    const html = doc(title, body);
    return { html, meta: {
      id, title, description: `${title} fixture`, scope, scopeLabel, archived: false, version: 2, bytes: html.length, hash: `h-${id}`,
      createdAt: now - 3 * 24 * hour, updatedAt: now - 20 * min, checkedAt: now - 5 * min,
      refresh: { instructions: "Update the numbers", project: ids.project.id, cron: "0 * * * *", timezone: "UTC", scheduleId: null, lastReportAt: null, error: null, unattended: false },
      versions: [{ version: 1, at: now - 3 * 24 * hour, bytes: html.length - 20, hash: `h-${id}-1`, note: "Created" }, { version: 2, at: now - 20 * min, bytes: html.length, hash: `h-${id}` }],
      status: "ok", statusDetail: null, nextRefreshAt: now + 40 * min, refreshable: true, lastViewedAt: now - 5 * min, idleSkippedAt: 0, idlePaused: false, link: `freddai://board/${id}`, ...over,
    } };
  };
  const links = `<a href="freddai://thread/${ids.thread}">Open the fixture thread</a><a href="https://example.com/">example.com</a>`;
  const store = new Map([
    make("fx-board-global", "Weekly overview", { kind: "global" }, "Global", `<p class="n">42</p><p>Open tasks across everything.</p>${links}`),
    make("fx-board-workspace", "Work pipeline", { kind: "workspace", id: ids.workspace.id }, ids.workspace.name, `<p class="n">7</p><p>Deals in flight.</p>${links}`, {
      status: "failed", statusDetail: { reason: "The agent could not reach the CRM.", at: now - 4 * min, thread: ids.thread },
      refresh: { instructions: "Update the pipeline", project: ids.project.id, cron: "0 * * * *", timezone: "UTC", scheduleId: null, lastReportAt: null, error: { at: now - 4 * min, reason: "The agent could not reach the CRM.", thread: ids.thread }, unattended: true, unattendedGrantedAt: now - 2 * hour },
    }),
    make("fx-board-workspace-3", "Inbox digest", { kind: "workspace", id: ids.workspace.id }, ids.workspace.name, `<p class="n">12</p><p>Mails waiting on a reply.</p>${links}`, { description: "Who is waiting on you, oldest first, with a suggested reply for each." }),
    make("fx-board-project-3", "Release checklist for the 2.4 launch", { kind: "project", id: ids.project.id }, ids.project.name, `<p class="n">9/14</p><p>Items done.</p>${links}`, { description: "Tracks QA, store review, release notes and the announcement across both platforms.", refresh: null, refreshable: false }),
    make("fx-board-workspace-2", "Work retro", { kind: "workspace", id: ids.workspace.id }, ids.workspace.name, `<p class="n">5</p><p>Retro notes.</p>${links}`),
    make("fx-board-project-2", `${ids.project.name} roadmap`, { kind: "project", id: ids.project.id }, ids.project.name, `<p class="n">4</p><p>Milestones this quarter.</p>${links}`, { refresh: null, refreshable: false }),
    make("fx-board-project", `${ids.project.name} status`, { kind: "project", id: ids.project.id }, ids.project.name, `<p class="n">3</p><p>Threads running.</p>${links}`, { refresh: null, refreshable: false, nextRefreshAt: null }),
  ].map(x => [x.meta.id, x] as const));
  const get = (id: string) => { const entry = store.get(id); if (!entry) throw new Error(`No board ${id}`); return entry; };
  const pin = (id: string, size?: BoardWidgetSize) => {
    const e = get(id);
    if (e.meta.archived) throw new Error("Archived boards cannot be pinned to Home.");
    e.meta = { ...e.meta, dashboard: { size: size ?? e.meta.dashboard?.size ?? "medium", pinnedAt: e.meta.dashboard?.pinnedAt ?? new Date().toISOString() } };
    return { board: { ...e.meta } };
  };
  return {
    data: async () => { throw new Error("The fixture board has no storage."); },
    pinToDashboard: async (id, size) => pin(id, size),
    setScope: async (id, scope) => {
      const e = get(id);
      const scopeLabel = scope.kind === "global" ? "Global" : scope.kind === "workspace" ? (scope.id === ids.workspace.id ? ids.workspace.name : "") : (scope.id === ids.project.id ? ids.project.name : "");
      if (scope.kind !== "global" && !scopeLabel) throw new Error(`supply an existing ${scope.kind} (no ${scope.kind} ${scope.id})`);
      e.meta = { ...e.meta, scope, scopeLabel };
      return { board: { ...e.meta } };
    },
    unpinFromDashboard: async id => { const e = get(id); const { dashboard: _unused, ...rest } = e.meta; e.meta = rest; return { board: { ...e.meta } }; },
    list: async () => ({ boards: [...store.values()].map(x => ({ ...x.meta })), revision: Date.now() }),
    get: async (id, versionOrOptions) => { const version = typeof versionOrOptions === "number" ? versionOrOptions : undefined; const e = get(id); return { board: { ...e.meta }, html: version && version !== e.meta.version ? e.html.replace("</h1>", ` (version ${version})</h1>`) : e.html }; },
    refresh: async id => {
      const e = get(id);
      if (!e.meta.refreshable) throw new Error("This board has no refresh instructions.");
      e.meta = { ...e.meta, status: "ok", statusDetail: null, checkedAt: Date.now(), updatedAt: Date.now(), refresh: e.meta.refresh && { ...e.meta.refresh, error: null } };
      return { board: { ...e.meta } };
    },
    action: async (id: string, action: BoardAction, version?: number) => {
      const e = get(id);
      if (action === "delete") { store.delete(id); return { deleted: true as const }; }
      if (action === "rollback") e.meta = { ...e.meta, version: (version ?? e.meta.version), updatedAt: Date.now() };
      else if (action === "allow_unattended" || action === "require_approval") {
        if (!e.meta.refresh) throw new Error("This board has no refresh instructions.");
        e.meta = { ...e.meta, refresh: { ...e.meta.refresh, unattended: action === "allow_unattended", unattendedGrantedAt: action === "allow_unattended" ? Date.now() : null } };
      } else if (action === "pin_dashboard") return pin(id);
      else if (action === "unpin_dashboard") { const { dashboard: _unused, ...rest } = e.meta; e.meta = rest; }
      else e.meta = { ...e.meta, archived: action === "archive" };
      return { board: { ...e.meta } };
    },
  };
}
