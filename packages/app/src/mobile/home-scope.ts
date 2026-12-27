import { useCallback, useState } from 'react';
import type { Workspace } from '../desktop/types';

/** Per-device scope of the whole phone/tablet dashboard: everything, one workspace, or one project. */
export const HOME_SCOPE_KEY = 'freddai.mobile.home.scope';
export type HomeScope = { kind: 'all' } | { kind: 'workspace'; id: string } | { kind: 'project'; id: string };
export const ALL_SCOPE: HomeScope = { kind: 'all' };

type ScopeProject = { id: string; name: string; kind?: string | null };

/** `all` | `ws:<id>` | `project:<id>`. Anything else (missing, malformed) is All. */
export function parseScope(raw: unknown): HomeScope {
  if (typeof raw !== 'string') return ALL_SCOPE;
  if (raw.startsWith('ws:') && raw.length > 3) return { kind: 'workspace', id: raw.slice(3) };
  if (raw.startsWith('project:') && raw.length > 8) return { kind: 'project', id: raw.slice(8) };
  return ALL_SCOPE;
}
export function serializeScope(scope: HomeScope): string {
  return scope.kind === 'all' ? 'all' : scope.kind === 'workspace' ? `ws:${scope.id}` : `project:${scope.id}`;
}

export function readScope(): HomeScope {
  try { return parseScope(localStorage.getItem(HOME_SCOPE_KEY)); } catch { return ALL_SCOPE; }
}
export function writeScope(scope: HomeScope) {
  try { localStorage.setItem(HOME_SCOPE_KEY, serializeScope(scope)); } catch { /* storage unavailable: the choice lasts for this session */ }
}

/** `group` (project options only): the heading the project is listed under, its workspace's name, or '' for a project in no workspace. */
export type ScopeOption = { id: string; label: string; kind: 'all' | 'workspace' | 'project'; group?: string };
/** Heading of the last project group in the picker: projects that are in no workspace. */
export const UNGROUPED_SCOPE_LABEL = 'Other projects';

/** The projects the dashboard can show at all (no Master Chief or managers); callers pass them already filtered for hidden ones. */
const selectable = <P extends ScopeProject>(projects: readonly P[]) => projects.filter(p => !p.kind);

/**
 * "All projects", then each workspace that has at least one of `projects`, then each project. The projects come grouped by workspace, in workspace
 * order (`group` = the workspace's name), each project once (under the first workspace that lists it); projects in no workspace come last
 * (`group: ''`), so none is missing. Every picker draws its Projects section from this order.
 */
export function scopeOptions(projects: readonly ScopeProject[], workspaces: readonly Pick<Workspace, 'id' | 'name' | 'projects'>[] = []): ScopeOption[] {
  const list = selectable(projects), ids = new Set(list.map(p => p.id));
  const shown = workspaces.filter(w => w.projects.some(id => ids.has(id)));
  const placed = new Set<string>();
  const grouped: ScopeOption[] = [];
  for (const w of shown) for (const p of list) {
    if (placed.has(p.id) || !w.projects.includes(p.id)) continue;
    placed.add(p.id);
    grouped.push({ id: `project:${p.id}`, label: p.name, kind: 'project', group: w.name });
  }
  for (const p of list) if (!placed.has(p.id)) grouped.push({ id: `project:${p.id}`, label: p.name, kind: 'project', group: '' });
  return [
    { id: 'all', label: 'All projects', kind: 'all' },
    ...shown.map(w => ({ id: `ws:${w.id}`, label: w.name, kind: 'workspace' as const })),
    ...grouped,
  ];
}
/** The picker's Projects section: one entry per heading, in order. With no workspaces at all it is a single group headed "Projects". */
export function scopeProjectGroups<O extends ScopeOption>(options: readonly O[]): { heading: string; options: O[] }[] {
  const groups: { heading: string; options: O[] }[] = [];
  const projects = options.filter(o => o.kind === 'project');
  const flat = projects.every(o => !o.group);
  for (const o of projects) {
    const heading = flat ? 'Projects' : o.group || UNGROUPED_SCOPE_LABEL;
    const last = groups[groups.length - 1];
    if (last?.heading === heading) last.options.push(o); else groups.push({ heading, options: [o] });
  }
  return groups;
}

/** The scope itself when it names a known workspace/project, All otherwise (deleted or hidden ids fall back). */
export function resolveScope(scope: HomeScope, projects: readonly ScopeProject[], workspaces: readonly Pick<Workspace, 'id' | 'name' | 'projects'>[] = []): HomeScope {
  const wanted = serializeScope(scope);
  return scopeOptions(projects, workspaces).some(o => o.id === wanted) ? scope : ALL_SCOPE;
}

/** Ids of the projects the scope shows. For All: every selectable project. */
export function projectIdsInScope(scope: HomeScope, projects: readonly ScopeProject[], workspaces: readonly Pick<Workspace, 'id' | 'name' | 'projects'>[] = []): Set<string> {
  const list = selectable(projects);
  const resolved = resolveScope(scope, projects, workspaces);
  if (resolved.kind === 'project') return new Set([resolved.id]);
  if (resolved.kind === 'workspace') {
    const members = new Set(workspaces.find(w => w.id === resolved.id)?.projects);
    return new Set(list.filter(p => members.has(p.id)).map(p => p.id));
  }
  return new Set(list.map(p => p.id));
}

type Scopable<P> = { projects: P[]; threads: { project: string }[]; workspaces?: Workspace[]; schedules?: { project: string }[] };
/**
 * Narrows a snapshot to the scope: the scoped projects with their threads, schedules and (for a workspace scope) only that workspace.
 * Master Chief / manager projects and their threads are kept so the Master Chief view stays global. `visible` is the project list the
 * scope may name (the caller drops hidden projects unless they are shown).
 */
export function scopeHomeSnapshot<P extends ScopeProject, S extends Scopable<P>>(snapshot: S, scope: HomeScope, visible: readonly ScopeProject[] = snapshot.projects): S {
  const resolved = resolveScope(scope, visible, snapshot.workspaces);
  if (resolved.kind === 'all') return snapshot;
  const ids = projectIdsInScope(resolved, visible, snapshot.workspaces);
  const keep = new Set([...ids, ...snapshot.projects.filter(p => p.kind).map(p => p.id)]);
  return {
    ...snapshot,
    projects: snapshot.projects.filter(p => keep.has(p.id)),
    threads: snapshot.threads.filter(t => keep.has(t.project)),
    workspaces: resolved.kind === 'workspace' ? snapshot.workspaces?.filter(w => w.id === resolved.id) : snapshot.workspaces,
    schedules: snapshot.schedules?.filter(s => keep.has(s.project)),
  };
}

/** The scope plus a setter that persists it. */
export function useHomeScope(): [HomeScope, (scope: HomeScope) => void] {
  const [scope, set] = useState<HomeScope>(readScope);
  const update = useCallback((next: HomeScope) => { set(next); writeScope(next); }, []);
  return [scope, update];
}
