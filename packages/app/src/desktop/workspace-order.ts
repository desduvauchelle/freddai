import type { Workspace } from "./types";

export type DropPosition = { targetProjectId: string; after: boolean };

/** Move one membership when source is supplied; legacy callers can move all memberships. Existing destination copies merge quietly. */
export function moveProjectToWorkspace(workspaces: readonly Workspace[], id: string, target: string | null, position?: DropPosition, source?: string | null): Workspace[] {
  if (target !== null && !workspaces.some(w => w.id === target)) return [...workspaces];
  return workspaces.map(w => {
    if (source !== undefined && w.id !== source && w.id !== target) return w;
    if (w.id === target && w.projects.includes(id) && source !== undefined && source !== target) return { ...w, projects: [...new Set(w.projects)] };
    const projects = w.projects.filter(p => p !== id);
    if (w.id !== target) return { ...w, projects };
    const at = position ? projects.indexOf(position.targetProjectId) : -1;
    if (at < 0) projects.push(id); else projects.splice(at + (position!.after ? 1 : 0), 0, id);
    return { ...w, projects };
  });
}

export type DashboardDrop = { id: string; from: string; to: string; list: readonly string[] };

/** Where a dropped card landed: its container and the neighbour it sits next to (previous card preferred). */
export function dropOutcome({ id, from, to, list }: DashboardDrop) {
  const index = list.indexOf(id);
  const position: DropPosition | undefined = index > 0 ? { targetProjectId: list[index - 1], after: true }
    : index === 0 && list.length > 1 ? { targetProjectId: list[1], after: false } : undefined;
  return { crossed: from !== to, position };
}

/** Ensure every workspace key (and "other" when workspaces exist) has a list so empty groups are valid drop targets. */
export function withEmptyGroups(layout: Record<string, string[]>, workspaceKeys: readonly string[], hasWorkspaces: boolean): Record<string, string[]> {
  const out = { ...layout };
  for (const key of workspaceKeys) if (!(key in out)) out[key] = [];
  if (hasWorkspaces && !("other" in out)) out.other = [];
  return out;
}

export type PinnedDropPlan = {
  /** New pin state for the card. */
  pin: boolean;
  /** Workspace membership change, applied after the pin change succeeds. */
  move?: { target: string | null; position?: DropPosition; source: string | null };
  /** Plain reorder inside the global project order when membership already matches. */
  reorder?: DropPosition;
};

/**
 * A card crossing the Pinned group boundary. `memberships` are the ids of every workspace that already lists the project.
 * Into Pinned: pin (membership untouched). Out of Pinned into `target` (a workspace id, or null for "Other projects"):
 * unpin, then add/move membership only when the project is not already there.
 */
export function pinnedDropPlan({ toPinned, target, memberships, position }: { toPinned: boolean; target: string | null; memberships: readonly string[]; position?: DropPosition }): PinnedDropPlan {
  if (toPinned) return { pin: true, reorder: position };
  const only = memberships.length === 1 ? memberships[0] : null;
  if (target !== null) {
    if (memberships.includes(target)) return { pin: false, reorder: position };
    return { pin: false, move: { target, position, source: only } };
  }
  if (only !== null) return { pin: false, move: { target: null, position, source: only } };
  return { pin: false, reorder: position };
}

/** Applies a pin plan: the pin change first, and the membership/order change only when the pin did not fail (a result of false). */
export async function runPinnedDrop(plan: PinnedDropPlan, project: string, io: {
  setPinned: (project: string, pinned: boolean) => void | Promise<boolean | void>;
  moveToWorkspace: (project: string, target: string | null, position: DropPosition | undefined, source: string | null) => void;
  reorder: (project: string, target: string, after: boolean) => void;
}): Promise<void> {
  if ((await io.setPinned(project, plan.pin)) === false) return;
  if (plan.move) io.moveToWorkspace(project, plan.move.target, plan.move.position, plan.move.source);
  else if (plan.reorder) io.reorder(project, plan.reorder.targetProjectId, plan.reorder.after);
}
