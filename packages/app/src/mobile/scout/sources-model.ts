/** Pure helpers for the phone's Sources tab: grouping, labels and the workspace/project rule. No React, no IO. */
import type { Workspace as FreddaiWorkspace } from '@freddai/shared/agent/types';
import type { Source, SourceKind, Workspace } from '../../desktop/scout/types';
import { assignGroups, resolveAssignment, scoutProjects, scoutWorkspaces, type ScoutProject } from '../../desktop/scout/assignment';
import type { SourceChange } from './scout-client';

export const UNASSIGNED_GROUP_ID = '__unassigned__';
export type SourceGroup = { id: string; name: string; color?: string; sources: Source[] };

/** Scout's view of the shell's workspaces and projects (same ids, names, order as in Freddai; Master Chief and manager projects are not offered). */
export function assignmentLists(snapshot: { workspaces?: FreddaiWorkspace[]; projects: { id: string; name: string; color?: string; kind?: string | null }[] }): { workspaces: Workspace[]; projects: ScoutProject[] } {
  const raw = snapshot.workspaces ?? [];
  return { workspaces: scoutWorkspaces(raw), projects: scoutProjects(snapshot.projects.filter(p => !p.kind), raw) };
}

/** Sources by Freddai workspace in the user's order, then "Unassigned" (no workspace, or one Freddai no longer has). Removed sources are not listed. */
export function groupSources(sources: readonly Source[], workspaces: readonly Workspace[]): SourceGroup[] {
  const live = sources.filter(s => !s.removed);
  const ordered = [...workspaces].sort((a, b) => a.order - b.order);
  const known = new Set(ordered.map(w => w.id));
  const groups: SourceGroup[] = ordered.map(w => ({ id: w.id, name: w.name, color: w.color, sources: live.filter(s => s.workspaceId === w.id) })).filter(g => g.sources.length);
  const loose = live.filter(s => !s.workspaceId || !known.has(s.workspaceId));
  return loose.length ? [...groups, { id: UNASSIGNED_GROUP_ID, name: 'Unassigned', sources: loose }] : groups;
}

export type SyncKey = 'live' | 'paused' | 'error' | 'never';
/** A paused source reads as paused whatever its last sync said. */
export const syncKey = (s: Pick<Source, 'paused' | 'syncState'>): SyncKey => (s.paused ? 'paused' : s.syncState);
export const SYNC_LABEL: Record<SyncKey, string> = { live: 'Live', paused: 'Paused', error: 'Error', never: 'Never synced' };

const KIND_LABEL: Partial<Record<SourceKind, string>> = { gmail: 'Gmail', slack: 'Slack', calendar: 'Calendar', meet: 'Meet', zoom: 'Zoom', github: 'GitHub', discord: 'Discord', linear: 'Linear', notifications: 'Notifications', other: 'Other' };
const PROVIDER_LABEL: Record<string, string> = { composio: 'Composio', imap: 'IMAP', google: 'Google', apple_mail: 'Apple Mail', none: 'None' };
/** "Gmail · IMAP": the kind, and the connection provider when the source has one. */
export function kindLabel(s: Pick<Source, 'kind' | 'provider'>): string {
  const kind = KIND_LABEL[s.kind] ?? s.kind;
  const provider = s.provider ? PROVIDER_LABEL[s.provider.toLowerCase()] ?? s.provider : undefined;
  return provider ? `${kind} · ${provider}` : kind;
}
export const sourceTitle = (s: Pick<Source, 'nickname' | 'label' | 'account'>): string => s.nickname?.trim() || s.label?.trim() || s.account;

/** The projects a source may pick: those of the chosen workspace, or (no workspace) the projects that belong to none. Same filter as the Mac's picker. */
export function projectChoices(workspaceId: string, workspaces: readonly Workspace[], projects: readonly ScoutProject[]): ScoutProject[] {
  return workspaceId ? projects.filter(p => p.workspaceIds.includes(workspaceId)) : assignGroups(workspaces, projects).noWorkspace;
}

export type SourceDraft = { workspaceId: string; projectId: string; nickname: string; paused: boolean };

/** What the sheet starts with: ids Freddai no longer has read as "Not assigned" / "No project". */
export function initialDraft(s: Source, workspaces: readonly Workspace[], projects: readonly ScoutProject[]): SourceDraft {
  const r = resolveAssignment(s, workspaces, projects);
  const workspaceId = r.workspace?.id ?? '';
  const projectId = r.project && projectChoices(workspaceId, workspaces, projects).some(p => p.id === r.project!.id) ? r.project.id : '';
  return { workspaceId, projectId, nickname: s.nickname?.trim() ?? '', paused: s.paused };
}

/** Picking another workspace keeps the project only when it belongs to that workspace (the Mac's rule: a move replaces both). */
export function withWorkspace(draft: SourceDraft, workspaceId: string, workspaces: readonly Workspace[], projects: readonly ScoutProject[]): SourceDraft {
  const keep = !!draft.projectId && projectChoices(workspaceId, workspaces, projects).some(p => p.id === draft.projectId);
  return { ...draft, workspaceId, projectId: keep ? draft.projectId : '' };
}

/** The change to save, or undefined when nothing differs. A workspace or project change always carries both ids, like the Mac's move. */
export function draftChange(initial: SourceDraft, draft: SourceDraft): SourceChange | undefined {
  const change: SourceChange = {};
  if (draft.workspaceId !== initial.workspaceId || draft.projectId !== initial.projectId) { change.workspaceId = draft.workspaceId; change.projectId = draft.projectId; }
  if (draft.nickname.trim() !== initial.nickname) change.nickname = draft.nickname.trim();
  if (draft.paused !== initial.paused) change.paused = draft.paused;
  return Object.keys(change).length ? change : undefined;
}
