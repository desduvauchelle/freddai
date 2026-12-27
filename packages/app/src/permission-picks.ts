import type { PermissionMode } from './desktop/types';

/**
 * Access-mode picks made on this device (phone, iPad, Android, Mac).
 *
 * The Mac's host owns a thread's access mode. A pick is sent to the host at once (running thread or not) and only
 * bridges the moment until the host snapshot shows it. A reply never re-sends the mode the composer displays: that
 * echo of a stale or device-local value is what used to put a thread back on Ask (or back on Full access) after the
 * owner had chosen otherwise on another device.
 */
export type HostPermission = { permission_mode?: PermissionMode | null; full_access_held?: boolean } | null | undefined;
/** `was`: the host's value when the pick was made. `delivered`: when the Mac got it (stored, or riding on a reply already sent). */
export type PermissionPick = { mode: PermissionMode; was: string; delivered?: number };
export type PermissionPicks = Record<string, PermissionPick>;

/** How long a delivered pick may cover for a host snapshot that has not caught up yet. */
export const PICK_GRACE_MS = 8000;
export const FULL_ACCESS_ON_HOLD = 'Full access (on hold)';
export const FULL_ACCESS_ON_HOLD_HINT = 'This agent cannot run this conversation with full access, so it asks for approval. Full access comes back by itself when the conversation is on an agent that allows it.';

/** What the owner chose, as the host stores it. Full access the host is holding (the thread's agent cannot give it right now) is still the choice. */
export const hostPermission = (host: HostPermission): PermissionMode => (host?.full_access_held ? 'bypass' : host?.permission_mode ?? 'ask');
const hostKey = (host: HostPermission) => `${host?.permission_mode ?? ''}:${host?.full_access_held ? 'held' : ''}`;
/** The composer shows this device's fresh pick until the host snapshot moves, then always the host. */
export const shownPermission = (pick: PermissionPick | undefined, host: HostPermission): PermissionMode => pick?.mode ?? hostPermission(host);
/** Full access is chosen but the thread asks for now. */
export const fullAccessOnHold = (pick: PermissionPick | undefined, host: HostPermission) => !!host?.full_access_held && (pick?.mode ?? 'bypass') === 'bypass';
/** The only mode a reply to an existing thread carries: a pick the Mac has not received yet. */
export const replyPermission = (pick: PermissionPick | undefined): PermissionMode | undefined => (pick && pick.delivered === undefined ? pick.mode : undefined);

export const addPick = (picks: PermissionPicks, id: string, mode: PermissionMode, host: HostPermission): PermissionPicks => ({ ...picks, [id]: { mode, was: hostKey(host) } });
/** The Mac has the pick (`mode` given: only if it is still that pick). */
export function deliverPick(picks: PermissionPicks, id: string, now: number, mode?: PermissionMode): PermissionPicks {
  const pick = picks[id];
  if (!pick || pick.delivered !== undefined || (mode !== undefined && pick.mode !== mode)) return picks;
  return { ...picks, [id]: { ...pick, delivered: now } };
}
/** Drops every pick the host has caught up with (its value moved since the pick, or already equals it) and every delivered pick past its grace. A thread that is not loaded keeps its pick. */
export function settlePicks(picks: PermissionPicks, hostOf: (id: string) => HostPermission, now: number): PermissionPicks {
  const kept = Object.entries(picks).filter(([id, pick]) => {
    if (pick.delivered !== undefined && now - pick.delivered >= PICK_GRACE_MS) return false;
    const host = hostOf(id);
    if (host === undefined) return true;
    if (hostKey(host) !== pick.was) return false;
    return !(pick.delivered !== undefined && hostPermission(host) === pick.mode);
  });
  return kept.length === Object.keys(picks).length ? picks : Object.fromEntries(kept);
}
