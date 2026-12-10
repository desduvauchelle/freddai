/** Scout's internal workspace project: it exists so Scout threads have a folder, and is never a user-facing project. */
export const SCOUT_WORKSPACE_ID = 'scout-workspace';

/**
 * A project manager is a hidden, commander-like project (`kind: "manager"`) bound to the
 * project it manages (`manages`). It never appears in project lists; it is reached through
 * the project it manages.
 */
type ProjectLike = { id: string; kind?: string | null; manages?: string | null };

export function isManagerProject(project: { kind?: string | null }) {
  return project.kind === 'manager';
}

/** Commander or manager: an agent that delegates and has its own tools panel. */
export function isChiefProject(project: { kind?: string | null }) {
  return project.kind === 'commander' || project.kind === 'manager';
}

/** Projects the user sees in lists, dashboards and pickers (manager projects and Scout's internal workspace removed). */
export function visibleProjects<P extends ProjectLike>(projects: readonly P[]): P[] {
  return projects.filter((project) => !isManagerProject(project) && project.id !== SCOUT_WORKSPACE_ID);
}

/** The hidden manager project of a normal project, if one has been created. */
export function managerOf<P extends ProjectLike>(projects: readonly P[], projectId: string): P | undefined {
  return projects.find((project) => isManagerProject(project) && project.manages === projectId);
}

/** Ids of every manager project, for filtering their threads out of ordinary thread lists. */
export function managerProjectIds(projects: readonly ProjectLike[]): Set<string> {
  return new Set(projects.filter(isManagerProject).map((project) => project.id));
}

/** True for a thread that is a manager's own conversation (lives in a manager project). */
export function isManagerThread(thread: { project: string }, managerIds: ReadonlySet<string>) {
  return managerIds.has(thread.project);
}
