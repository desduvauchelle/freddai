import { isManagerProject } from '../chiefProjects';
import type { CompanionProject, CompanionThread } from './companion';

type Row = Pick<CompanionThread, 'id' | 'project' | 'origin'>;

/** Which chief a sub-thread listing is for. */
export type ChiefOwner = { kind: 'commander'; projectId: string } | { kind: 'manager'; projectId: string };

/**
 * Threads a chief delegated work to: sessions with `origin.kind === 'commander'` belong to the chief whose conversation is `origin.thread`.
 * The Master Chief keeps its own other-thread rows and every delegated thread whose origin conversation is NOT a manager's (including an origin
 * thread the snapshot does not list); a manager keeps only the threads started from a conversation in its own manager project.
 * `exclude` drops the chief's own main conversation.
 */
export function delegatedThreads<T extends Row>(threads: readonly T[], projects: readonly Pick<CompanionProject, 'id' | 'kind'>[], owner: ChiefOwner, exclude?: string | null): T[] {
  const managerIds = new Set(projects.filter(isManagerProject).map(p => p.id));
  const byId = new Map(threads.map(t => [t.id, t] as const));
  const originProject = (t: Row) => t.origin?.kind === 'commander' && t.origin.thread ? byId.get(t.origin.thread)?.project : undefined;
  return threads.filter(t => {
    if (t.id === exclude || managerIds.has(t.project)) return false;
    const delegated = t.origin?.kind === 'commander';
    if (owner.kind === 'manager') return delegated && originProject(t) === owner.projectId;
    if (delegated) return !managerIds.has(originProject(t) ?? '');
    return t.project === owner.projectId;
  });
}
