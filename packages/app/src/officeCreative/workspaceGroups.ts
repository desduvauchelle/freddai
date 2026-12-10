import type { Project, Workspace } from "../desktop/types";
import type { OfficeAgent, OfficeAgentState, OfficeCard, OfficeModel } from "../office/officeModel";

export type CreativeProject = {
  id: string;
  name: string;
  color: string;
  agents: OfficeAgent[];
  cards: OfficeCard[];
  workingCount: number;
  needsYouCount: number;
  failedCount: number;
  doneCount: number;
  queuedCount: number;
  active: boolean;
};

export type CreativeWorkspace = {
  id: string;
  name: string;
  color: string;
  projects: CreativeProject[];
  workingCount: number;
  needsYouCount: number;
  failedCount: number;
  activeCount: number;
};

export const STATE_PALETTE: Record<OfficeAgentState, string> = {
  working: "#22c55e",
  "needs-you": "#f59e0b",
  review: "#38bdf8",
  done: "#10b981",
  failed: "#ef4444",
  starting: "#60a5fa",
  idle: "#94a3b8",
};

export function hashString(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

export function agentSummary(agents: readonly OfficeAgent[]): string {
  const counts: Partial<Record<OfficeAgentState, number>> = {};
  for (const a of agents) counts[a.state] = (counts[a.state] ?? 0) + 1;
  const order: [OfficeAgentState, string][] = [
    ["working", "working"],
    ["needs-you", "needs you"],
    ["failed", "failed"],
    ["starting", "starting"],
    ["review", "review"],
    ["done", "done"],
  ];
  return order.filter(([s]) => counts[s]).map(([s, label]) => `${counts[s]} ${label}`).join(" · ") || "Quiet";
}

function toCreativeProject(p: Project, agentsByProject: Map<string, OfficeAgent[]>, cardsByProject: Map<string, OfficeCard[]>): CreativeProject {
  const agents = agentsByProject.get(p.id) ?? [];
  const cards = cardsByProject.get(p.id) ?? [];
  let workingCount = 0;
  let needsYouCount = 0;
  let failedCount = 0;
  let doneCount = 0;
  let queuedCount = 0;
  for (const a of agents) {
    if (a.state === "working") workingCount++;
    else if (a.state === "needs-you") needsYouCount++;
    else if (a.state === "failed") failedCount++;
    else if (a.state === "starting") queuedCount++;
    else if (a.state === "done" || a.state === "review") doneCount++;
  }
  return {
    id: p.id,
    name: p.name,
    color: p.color || "#6366f1",
    agents,
    cards,
    workingCount,
    needsYouCount,
    failedCount,
    doneCount,
    queuedCount,
    active: workingCount > 0 || needsYouCount > 0 || failedCount > 0 || queuedCount > 0 || cards.length > 0,
  };
}

function summarizeWorkspace(id: string, name: string, color: string, projects: CreativeProject[]): CreativeWorkspace {
  let workingCount = 0;
  let needsYouCount = 0;
  let failedCount = 0;
  let activeCount = 0;
  for (const p of projects) {
    workingCount += p.workingCount;
    needsYouCount += p.needsYouCount;
    failedCount += p.failedCount;
    if (p.active) activeCount++;
  }
  return { id, name, color: color || "#6366f1", projects, workingCount, needsYouCount, failedCount, activeCount };
}

/**
 * Group visible projects by workspace, preserving workspace order and keeping unassigned projects in a clean fallback group.
 * Commander and manager projects are excluded from workspace buildings/lines/systems (Commander appears as its own status beacon when present).
 */
export function buildWorkspaceGroups(
  projects: readonly Project[],
  workspaces: readonly Workspace[] | undefined,
  model: OfficeModel,
): CreativeWorkspace[] {
  const agentsByProject = new Map<string, OfficeAgent[]>();
  for (const a of model.agents) {
    const list = agentsByProject.get(a.projectId) ?? [];
    list.push(a);
    agentsByProject.set(a.projectId, list);
  }
  // Sort each project's agents by urgency so needs-you / failed / working always surface first.
  const rank: Record<OfficeAgentState, number> = { "needs-you": 0, failed: 1, working: 2, starting: 3, review: 4, done: 5, idle: 6 };
  for (const list of agentsByProject.values()) {
    list.sort((a, b) => (rank[a.state] - rank[b.state]) || (b.updated - a.updated) || a.id.localeCompare(b.id));
  }

  const cardsByProject = new Map<string, OfficeCard[]>();
  for (const c of model.cards) {
    if (!c.projectId) continue;
    const list = cardsByProject.get(c.projectId) ?? [];
    list.push(c);
    cardsByProject.set(c.projectId, list);
  }

  const byId = new Map(projects.map(p => [p.id, toCreativeProject(p, agentsByProject, cardsByProject)] as const));

  if (!workspaces?.length) {
    const all = projects.map(p => byId.get(p.id)!).filter(Boolean);
    return all.length ? [summarizeWorkspace("__studio__", "Workspace", "#6366f1", all)] : [];
  }

  const groups: CreativeWorkspace[] = [];
  const assigned = new Set<string>();
  for (const ws of workspaces) {
    const list: CreativeProject[] = [];
    for (const pid of ws.projects) {
      const proj = byId.get(pid);
      if (proj) {
        list.push(proj);
        assigned.add(pid);
      }
    }
    if (list.length > 0) {
      groups.push(summarizeWorkspace(ws.id, ws.name, ws.color, list));
    }
  }

  const unassigned = projects.filter(p => !assigned.has(p.id)).map(p => byId.get(p.id)!).filter(Boolean);
  if (unassigned.length > 0) {
    groups.push(summarizeWorkspace("__other__", "Other", "#64748b", unassigned));
  }
  return groups;
}
