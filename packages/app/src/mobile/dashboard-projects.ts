import type { Workspace } from '../desktop/types';

/** Group id of the Pinned section that sits above every workspace. */
export const PINNED_GROUP_ID = '__pinned__';

/** Preserve workspace membership/order and keep unassigned shortcuts reachable. Pinned projects show only in the leading Pinned group. */
export function dashboardProjectGroups<P extends { id: string; kind?: string | null; dashboard_pinned?: boolean }>(snapshot: { projects: readonly P[]; workspaces?: readonly Workspace[] }) {
  const all = snapshot.projects.filter(project => project.kind !== 'commander');
  const pinned = all.filter(project => project.dashboard_pinned);
  const projects = pinned.length ? all.filter(project => !project.dashboard_pinned) : all;
  const lead = pinned.length ? [{ id: PINNED_GROUP_ID, name: 'Pinned' as string | null, projects: pinned }] : [];
  if (!snapshot.workspaces?.length) {
    if (!pinned.length) return [{ id: '', name: null as string | null, projects }];
    return projects.length ? [...lead, { id: '', name: 'Other projects' as string | null, projects }] : lead;
  }
  const groups = snapshot.workspaces.map(workspace => ({
    id: workspace.id, name: workspace.name as string | null,
    projects: projects.filter(project => workspace.projects.includes(project.id)),
  })).filter(group => group.projects.length > 0);
  const assigned = new Set(groups.flatMap(group => group.projects.map(project => project.id)));
  const other = projects.filter(project => !assigned.has(project.id));
  if (other.length) groups.push({ id: '', name: 'Other projects', projects: other });
  return [...lead, ...groups];
}
