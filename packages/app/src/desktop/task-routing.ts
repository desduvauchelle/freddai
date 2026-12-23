import type { TaskRouting, TaskRoutingLevel } from '@freddai/shared/agent/types';
export type { TaskRouting, TaskRoutingLevel };
export type TaskCategory = 'chief' | 'coding' | 'research' | 'writing' | 'other';
export type TaskRoute = { accounts: string[]; level: TaskRoutingLevel };
export const maxRouteAccounts = 8;
export const defaultRoute: TaskRoute = { accounts: [], level: 'auto' };
export const taskCategories: { id: TaskCategory; label: string; help?: string }[] = [
  { id: 'chief', label: 'Master Chief and project managers', help: 'Applies to every Master Chief and manager turn.' },
  { id: 'coding', label: 'Coding', help: 'Building, fixing, testing and releasing software.' },
  { id: 'research', label: 'Research and planning', help: 'Investigating, comparing, assessing, planning.' },
  { id: 'writing', label: 'Writing and comms', help: 'Emails, posts, documents, copy, CRM notes.' },
  { id: 'other', label: 'Everything else' },
];
export const routingLevels: TaskRoutingLevel[] = ['auto', 'smart', 'normal', 'fast'];
export const routingLevelLabel = (level: TaskRoutingLevel, category: TaskCategory) =>
  level === 'auto' ? (category === 'chief' ? 'Thread setting' : 'Auto') : level[0].toUpperCase() + level.slice(1);
/** The effective route for a category: a missing key is the default. Reads `accounts`, else the legacy `account`. */
export function routeFor(routing: TaskRouting | undefined, category: TaskCategory): TaskRoute {
  const r = routing?.[category];
  const list = Array.isArray(r?.accounts) ? r.accounts : typeof r?.account === 'string' && r.account ? [r.account] : [];
  return { accounts: [...new Set(list)].slice(0, maxRouteAccounts), level: r?.level ?? 'auto' };
}
export const isDefaultRoute = (r: TaskRoute) => r.accounts.length === 0 && r.level === 'auto';
export const addAccount = (r: TaskRoute, id: string): TaskRoute =>
  r.accounts.includes(id) || r.accounts.length >= maxRouteAccounts ? r : { ...r, accounts: [...r.accounts, id] };
export const removeAccount = (r: TaskRoute, id: string): TaskRoute => ({ ...r, accounts: r.accounts.filter(a => a !== id) });
export function moveAccount(r: TaskRoute, id: string, delta: -1 | 1): TaskRoute {
  const from = r.accounts.indexOf(id), to = from + delta;
  if (from < 0 || to < 0 || to >= r.accounts.length) return r;
  const accounts = [...r.accounts];
  [accounts[from], accounts[to]] = [accounts[to], accounts[from]];
  return { ...r, accounts };
}
/**
 * Whole-object payload for `save_preferences`: every category still at its default is omitted, and ids that are
 * not in `knownAccountIds` are dropped (the backend rejects them). `legacy` writes the old single `{account, level}`
 * shape (first agent only, none for chief) for hosts that predate several agents per task.
 */
export function serializeTaskRouting(routing: Partial<Record<TaskCategory, TaskRoute>> | TaskRouting, opts: { knownAccountIds?: string[]; legacy?: boolean } = {}): TaskRouting {
  const out: TaskRouting = {};
  for (const { id } of taskCategories) {
    const r = routeFor(routing as TaskRouting, id);
    let accounts = opts.knownAccountIds ? r.accounts.filter(a => opts.knownAccountIds!.includes(a)) : r.accounts;
    if (opts.legacy) accounts = id === 'chief' ? [] : accounts.slice(0, 1);
    if (isDefaultRoute({ accounts, level: r.level })) continue;
    out[id] = opts.legacy ? { account: accounts[0] ?? null, level: r.level } : { accounts, level: r.level };
  }
  return out;
}

export type RouteProblem = { id: string; name?: string; provider?: string; kind: 'disabled' | 'missing' };
/**
 * Agents on a route that cannot take work: disabled ones and ids that are not in `accounts`.
 * `allUnavailable` is true when the route lists at least one agent and none of them is usable.
 */
export function routeProblems(route: Pick<TaskRoute, 'accounts'>, accounts: { id: string; name?: string; provider?: string; disabled?: boolean }[]): { problems: RouteProblem[]; allUnavailable: boolean } {
  const problems: RouteProblem[] = [];
  for (const id of route.accounts) {
    const a = accounts.find(x => x.id === id);
    if (!a) problems.push({ id, kind: 'missing' });
    else if (a.disabled) problems.push({ id, name: a.name, provider: a.provider, kind: 'disabled' });
  }
  return { problems, allUnavailable: route.accounts.length > 0 && problems.length === route.accounts.length };
}
