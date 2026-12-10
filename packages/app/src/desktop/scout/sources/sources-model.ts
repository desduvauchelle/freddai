/** Pure helpers for the V6 Sources tab: merging connected services into Source records, polling decisions, labels. */
import type { InflowCheck, Source, SourceKind, SyncState } from "../types";
import type { ConnectedService, ConnectorsStatus, ServiceStatus } from "../../../connectors-client";
import type { Tone } from "../../../connectors-client";
import { providerDisplayName } from "../../../connectors-client";
export { POLL_INTERVAL_MS, POLL_TIMEOUT_MS, SERVICE_STATUS_LABEL, SERVICE_TONE, pollOutcome } from "../../../connectors-client";
export type { PendingConnect, PollOutcome, Tone } from "../../../connectors-client";


const KIND_BY_TOOLKIT: [RegExp, SourceKind][] = [
  [/gmail|outlook|mail/i, "gmail"], [/slack/i, "slack"], [/calendar/i, "calendar"], [/zoom/i, "zoom"], [/meet/i, "meet"],
  [/github/i, "github"], [/discord/i, "discord"], [/linear/i, "linear"],
];
export function kindOfToolkit(toolkit: string): SourceKind {
  return KIND_BY_TOOLKIT.find(([re]) => re.test(toolkit))?.[1] ?? "other";
}
export const KIND_LABEL: Record<SourceKind, string> = { gmail: "Email", slack: "Chat", calendar: "Calendar", meet: "Meetings", zoom: "Meetings", github: "Code", discord: "Chat", linear: "Issues", notifications: "Notifications", other: "Other" };

const SYNC_OF: Record<ServiceStatus, SyncState> = { active: "live", initiated: "never", failed: "error", expired: "error" };
export const serviceSourceId = (serviceId: string) => `svc-${serviceId}`;
/** Provider ids compare case-insensitively: the host reports ids ("imap"), older callers a display name ("Composio"). */
export const normalizeProvider = (p: string): string => p.trim().toLowerCase();
/** A service-backed source that belongs to a connectors provider other than the active one. It is kept untouched, listed nowhere and not synced. */
export const isParkedSource = (s: Pick<Source, "serviceId" | "provider">, activeProvider?: string): boolean =>
  !!s.serviceId && !!s.provider && !!activeProvider && normalizeProvider(s.provider) !== normalizeProvider(activeProvider);
const parseTime = (iso: string | null): number | undefined => { const t = iso ? Date.parse(iso) : NaN; return Number.isFinite(t) ? t : undefined; };

export function serviceToSource(svc: ConnectedService, existing?: Source): Source {
  // connectedAt only stands in until the first real sync: a later sync time the host recorded is never overwritten by it.
  const connectedAt = parseTime(svc.connectedAt);
  const lastSyncedAt = connectedAt === undefined ? undefined : Math.max(connectedAt, existing?.lastSyncedAt ?? 0);
  return {
    ...(existing ?? {}),
    id: existing?.id ?? serviceSourceId(svc.id),
    kind: kindOfToolkit(svc.toolkit),
    account: svc.account ?? existing?.account ?? "",
    label: svc.account ? `${svc.label} · ${svc.account}` : svc.label,
    syncState: SYNC_OF[svc.status],
    paused: existing?.paused ?? false,
    ...(existing?.workspaceId ? { workspaceId: existing.workspaceId } : {}),
    ...(existing?.projectId ? { projectId: existing.projectId } : {}),
    ...(lastSyncedAt !== undefined ? { lastSyncedAt } : {}),
    serviceId: svc.id,
    provider: normalizeProvider(svc.provider),
  };
}

/**
 * Connected services (completed sign-ins only) become Source records so the rest of V6 sees them. Existing records keep their paused flag and
 * default workspace; records whose service is gone are dropped; non-service sources are untouched.
 * With `activeProvider`, a source recorded for a different provider is parked: kept exactly as saved (nickname, workspace, paused, everything)
 * and never matched against the current services, so switching provider and back loses nothing. A source with no recorded provider is
 * matched as before and gets its provider the first time its service is listed.
 * Returns the same array when nothing changed.
 */
export function mergeServicesIntoSources(all: ConnectedService[], sources: Source[], activeProvider?: string): Source[] {
  // A sign-in that has not completed is never a source; it only shows inline in "Connect a service".
  const services = all.filter(s => s.status !== "initiated");
  const parked = (s: Source) => isParkedSource(s, activeProvider);
  const byService = new Map(sources.filter(s => s.serviceId && !parked(s)).map(s => [s.serviceId!, s]));
  const live = new Set(services.map(s => s.id));
  // A removed service source stays (its Composio connection may still exist, so "Add source" lists it again) even after its connection is gone.
  const next: Source[] = sources.filter(s => !s.serviceId || parked(s) || live.has(s.serviceId) || s.removed).map(s => {
    if (!s.serviceId || parked(s)) return s;
    const svc = services.find(x => x.id === s.serviceId);
    if (!svc) return s;
    const merged = serviceToSource(svc, s);
    return JSON.stringify(merged) === JSON.stringify(s) ? s : merged;
  });
  for (const svc of services) if (!byService.has(svc.id)) next.push(serviceToSource(svc));
  const same = next.length === sources.length && next.every((s, i) => s === sources[i]);
  return same ? sources : next;
}

/** Sources parked because they belong to another provider, grouped by that provider's id, in first-seen order. */
export function parkedByProvider(sources: readonly Source[], activeProvider?: string): { provider: string; count: number }[] {
  const out = new Map<string, number>();
  for (const s of sources) if (isAddedSource(s) && isParkedSource(s, activeProvider)) { const p = normalizeProvider(s.provider!); out.set(p, (out.get(p) ?? 0) + 1); }
  return [...out].map(([provider, count]) => ({ provider, count }));
}

export interface ProviderPill { label: string; tone: Tone; detail?: string }
export function providerPill(st: ConnectorsStatus | undefined, busy: boolean): ProviderPill {
  if (!st) return { label: "Verifying", tone: "muted" };
  if (st.error) return { label: "Error", tone: "error", detail: st.error };
  if (!st.configured) return { label: "Not set up", tone: "muted" };
  if (busy || st.verified === null) return { label: "Verifying", tone: "warn" };
  return st.verified ? { label: "Connected", tone: "ok" } : { label: "Error", tone: "error", detail: "The saved key was rejected." };
}

/** Latest finished (or started) inflow check time, for "last check". */
export function lastCheckAt(checks: InflowCheck[]): number | undefined {
  const times = checks.map(c => c.finishedAt ?? c.startedAt);
  return times.length ? Math.max(...times) : undefined;
}

export interface SourceRow { source: Source; service?: ConnectedService }
export function sourceRows(sources: Source[], services: ConnectedService[]): SourceRow[] {
  const byId = new Map(services.map(s => [s.id, s]));
  return sources.map(source => ({ source, service: source.serviceId ? byId.get(source.serviceId) : undefined }));
}
/**
 * A source the user has added to Scout, and so the only kind the Sources page lists. A connected service is added by connecting it. An agent-held
 * mailbox is added through "Add source" (`added`); records saved before that flag existed count as added while they are On, so the old
 * "Agent mailboxes" rows that were On stay listed and the Off ones are simply not sources until added again.
 */
export const isAddedSource = (s: Source): boolean => !s.removed && (!!s.serviceId || (s.added ?? !s.paused));
/** Added and toggled On (and not failing). The one definition behind both the header's "Sources N" pill and the page's "N active". */
export const isActiveSource = (s: Source): boolean => isAddedSource(s) && !s.paused && s.syncState === "live";
export const countActiveSources = (sources: readonly Source[]): number => sources.filter(isActiveSource).length;
/** Scout reads a source only while it is added and On. */
export const isReadableSource = (s: Source): boolean => isAddedSource(s) && !s.paused;
/** The sources the page lists: everything added. */
export const listedSources = (sources: readonly Source[]): Source[] => sources.filter(isAddedSource);

export interface AgentAccountRef { id: string; name: string; provider: string }
const PROVIDER_LABEL: Record<string, string> = { codex: "Codex", claude: "Claude", antigravity: "Antigravity" };
const capitalise = (s: string) => (s ? s[0]!.toUpperCase() + s.slice(1) : s);
/** "Codex · LC": how an agent account is named next to its mailboxes. */
export const agentLabel = (provider: string, name: string): string => `${PROVIDER_LABEL[provider] ?? capitalise(provider)} · ${name}`;
/** Where a source is connected from: a connected service (Composio), a Freddai agent account, or just detected. */
export function sourceOrigin(source: Pick<Source, "serviceId" | "harnessAccount">, accounts: readonly AgentAccountRef[] = [], serviceProvider = "Composio"): { label: string; kind: "service" | "agent" | "detected" } {
  if (source.serviceId) return { label: serviceProvider || "Composio", kind: "service" };
  if (source.harnessAccount) {
    const a = accounts.find(x => x.id === source.harnessAccount);
    return { label: a ? agentLabel(a.provider, a.name) : "Agent", kind: "agent" };
  }
  return { label: "Detected", kind: "detected" };
}

/** The origin as a badge: plain wording and a one-sentence tooltip saying what it means. */
export function originBadge(origin: ReturnType<typeof sourceOrigin>): { text: string; tip: string } {
  if (origin.kind === "service") return { text: `via ${origin.label}`, tip: `Connected through ${origin.label}: you signed in to this account there, and Scout reads it through that connection.` };
  if (origin.kind === "agent") return { text: `via agent account ${origin.label}`, tip: `Comes from the connector of the agent account ${origin.label}: Scout reads it through that agent's own sign-in.` };
  return { text: "Detected on this Mac", tip: "Found on this Mac (for example a signed-in app or account); it was not connected through a service or an agent account." };
}

/** The active connectors provider id as the status reports it, or undefined while the status is not loaded. */
export const activeProviderOf = (st: Pick<ConnectorsStatus, "provider"> | undefined): string | undefined => (st?.provider ? normalizeProvider(st.provider) || undefined : undefined);
/** One plain line for the Sources tab: "2 mailboxes from Composio are paused while Gmail app password is the active connection." */
export function parkedLine(parked: readonly { provider: string; count: number }[], activeProvider?: string): string {
  const parts = parked.map(p => `${p.count} ${p.count === 1 ? "mailbox" : "mailboxes"} from ${providerDisplayName(p.provider)}`);
  const total = parked.reduce((n, p) => n + p.count, 0);
  const who = parts.length > 1 ? `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}` : parts[0] ?? "";
  return `${who} ${total === 1 ? "is" : "are"} paused while ${activeProvider ? providerDisplayName(activeProvider) : "another provider"} is the active connection.`;
}
