import type { Source, Workspace } from "./types";

/**
 * Where Scout's inboxes are assigned: Freddai's own workspaces and projects. Scout keeps no workspace list of its own; the ids stored on a
 * source (`workspaceId`, `projectId`) are Freddai ids, and `Workspace` here is only the view of a Freddai workspace that Scout's pages read.
 */

/** A Freddai workspace as the shell holds it in preferences (`Workspace` in shared/agent/types.ts), in the order the user arranged them. */
export interface FreddaiWorkspaceInput { id: string; name: string; color: string; projects: string[] }
/** A Freddai project the user can see (no commander or manager project, no hidden Scout workspace project). */
export interface FreddaiProjectInput { id: string; name: string; color?: string }
/** A project with the Freddai workspaces that list it (none = it belongs to no workspace). */
export interface ScoutProject { id: string; name: string; color?: string; workspaceIds: string[] }

export const NO_PROJECT_SECTION_ID = "__projects_without_workspace__";
export const NO_WORKSPACE_PROJECTS_LABEL = "Other projects";

/** Scout's view of Freddai's workspaces: same ids, names and colours, ordered as in Freddai. */
export function scoutWorkspaces(workspaces: readonly FreddaiWorkspaceInput[]): Workspace[] {
  return workspaces.map((w, order) => ({ id: w.id, name: w.name, color: w.color, order, collapsed: false }));
}

/** Projects with the workspaces that list them. A project is shown once even if the shell lists it twice. */
export function scoutProjects(projects: readonly FreddaiProjectInput[], workspaces: readonly FreddaiWorkspaceInput[]): ScoutProject[] {
  const seen = new Set<string>();
  return projects.filter(p => !seen.has(p.id) && !!seen.add(p.id)).map(p => ({ id: p.id, name: p.name, ...(p.color ? { color: p.color } : {}), workspaceIds: workspaces.filter(w => w.projects.includes(p.id)).map(w => w.id) }));
}

/**
 * Adds Freddai's workspaces to the file's workspace list (the mail sync and the triage validation need every assigned workspace id to be in it)
 * and refreshes their name, colour and order. Entries of the file that Freddai does not have are kept exactly as they are. Returns `file` itself
 * when nothing changes.
 */
export function upsertWorkspaces(file: readonly Workspace[], freddai: readonly Workspace[]): Workspace[] {
  const byId = new Map(freddai.map(w => [w.id, w]));
  let changed = false;
  const kept = file.map(w => {
    const f = byId.get(w.id);
    if (!f) return w;
    if (f.name === w.name && f.color === w.color && f.order === w.order) return w;
    changed = true;
    return { ...w, name: f.name, color: f.color, order: f.order };
  });
  const have = new Set(file.map(w => w.id));
  const added = freddai.filter(w => !have.has(w.id));
  if (added.length) changed = true;
  return changed ? [...kept, ...added] : (file as Workspace[]);
}

/** What the Sources page and the Overview show for one source. */
export interface ResolvedAssignment {
  workspace?: Workspace;
  project?: ScoutProject;
  /** The stored id Freddai no longer has. The source then shows as "Not assigned" (workspace) or without the project, with a note. */
  stale?: "workspace" | "project";
}

/**
 * Resolves a source's stored ids against Freddai's current lists. `projects` undefined means the shell gave no project list, so a stored
 * `projectId` cannot be checked and is shown as nothing rather than reported as deleted.
 */
export function resolveAssignment(source: Pick<Source, "workspaceId" | "projectId">, workspaces: readonly Workspace[], projects: readonly ScoutProject[] | undefined): ResolvedAssignment {
  const workspace = source.workspaceId ? workspaces.find(w => w.id === source.workspaceId) : undefined;
  const project = source.projectId && projects ? projects.find(p => p.id === source.projectId) : undefined;
  const staleWorkspace = !!source.workspaceId && !workspace;
  const staleProject = !!source.projectId && !!projects && !project;
  return { workspace, project, ...(staleWorkspace ? { stale: "workspace" as const } : staleProject ? { stale: "project" as const } : {}) };
}

export const staleNote = (stale: "workspace" | "project"): string =>
  stale === "workspace" ? "Was assigned to a workspace that no longer exists. Choose another." : "Was assigned to a project that no longer exists. Choose another.";

/** The select's value of an assignment: `w:<workspaceId>`, `p:<workspaceId>:<projectId>` (workspaceId empty for a project of no workspace) or "". */
export const assignmentValue = (a: ResolvedAssignment): string =>
  a.project ? `p:${a.workspace?.id ?? ""}:${a.project.id}` : a.workspace ? `w:${a.workspace.id}` : "";

export function parseAssignmentValue(value: string): { workspaceId?: string; projectId?: string } {
  if (value.startsWith("w:")) return { workspaceId: value.slice(2) };
  if (value.startsWith("p:")) {
    const rest = value.slice(2);
    const at = rest.indexOf(":");
    const workspaceId = rest.slice(0, at);
    const projectId = rest.slice(at + 1);
    return { ...(workspaceId ? { workspaceId } : {}), projectId };
  }
  return {};
}

export interface AssignGroup { workspace?: Workspace; projects: ScoutProject[] }

/** The choices of the assignment menu: every workspace with its projects, then the projects that belong to none. */
export function assignGroups(workspaces: readonly Workspace[], projects: readonly ScoutProject[]): { groups: AssignGroup[]; noWorkspace: ScoutProject[] } {
  const ordered = [...workspaces].sort((a, b) => a.order - b.order);
  const known = new Set(ordered.map(w => w.id));
  return {
    groups: ordered.map(workspace => ({ workspace, projects: projects.filter(p => p.workspaceIds.includes(workspace.id)) })),
    noWorkspace: projects.filter(p => !p.workspaceIds.some(id => known.has(id))),
  };
}

/** Human text of an assignment: "Work", "Work · Website", "Website" (a project of no workspace), "Not assigned". */
export function assignmentLabel(a: ResolvedAssignment): string {
  if (a.project) return a.workspace ? `${a.workspace.name} · ${a.project.name}` : a.project.name;
  return a.workspace ? a.workspace.name : "Not assigned";
}
