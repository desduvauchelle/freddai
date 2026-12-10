/** Pure logic behind the "Add source" modal: the two steps, the grouping of existing connections, and what adding one does to the Source list. */
import type { Source, SourceKind } from "../types";
import { providerDescriptor, type ConnectedService, type ProviderId, type ToolkitInfo } from "../../../connectors-client";
import type { HarnessStatus, SourceHarness, SourceIdentity } from "../../scout-inbox/types";
import { sourceIdFor, sourceKindOf, sourceLabelFor } from "../triage-prompt";
import { SERVICE_STATUS_LABEL, agentLabel, isAddedSource, kindOfToolkit, serviceToSource } from "./sources-model";

export interface ServiceChoice { slug: string; label: string }
/** Shown when the provider lists no toolkits (no key yet, or no provider), so step 1 never depends on Composio being set up. */
export const DEFAULT_SERVICES: ServiceChoice[] = [
  { slug: "gmail", label: "Gmail" }, { slug: "googlecalendar", label: "Google Calendar" }, { slug: "slack", label: "Slack" }, { slug: "googledrive", label: "Google Drive" },
  { slug: "googlemeet", label: "Google Meet" }, { slug: "notion", label: "Notion" }, { slug: "linear", label: "Linear" }, { slug: "github", label: "GitHub" },
];
export const serviceChoices = (toolkits: readonly ToolkitInfo[] | undefined): ServiceChoice[] =>
  toolkits && toolkits.length ? toolkits.map(t => ({ slug: t.slug, label: t.label })) : DEFAULT_SERVICES;

// ---------- Step logic ----------

export type AddStep = { step: "services" } | { step: "connections"; slug: string };
export type AddStepAction = { type: "choose"; slug: string } | { type: "back" };
/** Choosing a service only moves to its connections; it never starts a sign-in. */
export function addStepReducer(s: AddStep, a: AddStepAction): AddStep {
  if (a.type === "choose") return { step: "connections", slug: a.slug };
  return s.step === "connections" ? { step: "services" } : s;
}
export const addStepTitle = (s: AddStep, choices: readonly ServiceChoice[]): string =>
  s.step === "services" ? "Choose a service" : `${choices.find(c => c.slug === s.slug)?.label ?? s.slug} connections`;

// ---------- Grouping ----------

export type AddTarget = { type: "composio"; serviceId: string } | { type: "imap"; serviceId: string } | { type: "google"; serviceId: string } | { type: "apple_mail"; serviceId: string } | { type: "agent"; harnessAccount: string; identityId: string };
export interface Candidate { key: string; /** Account identity: email or name. */ title: string; detail?: string; added: boolean; target: AddTarget; /** The connected service behind a provider row. */ serviceId?: string }
export interface ConnectionGroup {
  id: string;
  /** The provider whose connected accounts the group lists, or "agent". */
  kind: "composio" | "imap" | "google" | "apple_mail" | "agent";
  title: string;
  /** Agent account id, for agent groups. */
  harnessAccount?: string;
  candidates: Candidate[];
  /** Muted line shown when there is nothing to list. */
  empty?: string;
  /** A real failure to show loudly (the agent's last answer could not be used). */
  error?: string;
}

const AGENT_KINDS: SourceKind[] = ["gmail", "calendar", "slack"];
const KIND_WORD: Partial<Record<SourceKind, string>> = { gmail: "Gmail mailboxes", calendar: "calendars", slack: "Slack workspaces" };
const EMPTY_BY_STATUS: Record<HarnessStatus, string> = {
  unknown: "Not asked yet. Use Refresh agent connections.",
  asked: "Waiting for the agent's answer.",
  no_access: "This agent can't reach any mailbox or calendar.",
  discovered: "",
  error: "",
};
const sameAccount = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

/**
 * Every existing connection for `slug` the user could add, grouped by where it lives: the Composio account first, then one group per agent.
 * A row is `added` when a listed (added, not removed) Source already stands for it. Pure.
 */
export function groupConnections(args: { slug: string; /** The active connectors provider; defaults to Composio. "none" lists no connected accounts. */ provider?: ProviderId; /** Display name of the service; defaults to the built-in list. */ label?: string; services: readonly ConnectedService[]; harnesses: readonly SourceHarness[]; sources: readonly Source[] }): ConnectionGroup[] {
  const { slug, services, harnesses, sources } = args;
  const kind = kindOfToolkit(slug);
  const label = args.label ?? DEFAULT_SERVICES.find(c => c.slug === slug)?.label ?? slug;
  const added = sources.filter(isAddedSource);
  const provider = args.provider ?? "composio";
  const svcType = provider === "imap" ? "imap" : provider === "google" ? "google" : provider === "apple_mail" ? "apple_mail" : "composio";
  const composio: Candidate[] = services.filter(s => s.toolkit === slug && s.status !== "initiated").map(s => ({
    key: `${svcType}:${s.id}`,
    title: s.account ?? s.label,
    ...(s.status !== "active" ? { detail: SERVICE_STATUS_LABEL[s.status] } : {}),
    added: added.some(x => x.serviceId === s.id),
    serviceId: s.id,
    target: { type: svcType, serviceId: s.id },
  }));
  const name = providerDescriptor(provider).name;
  const groups: ConnectionGroup[] = provider === "none" ? [] : [{ id: svcType, kind: svcType, title: name, candidates: composio, ...(composio.length ? {} : { empty: svcType === "imap" ? `No ${label} mailboxes added yet.` : svcType === "google" ? `No Google accounts connected yet.` : svcType === "apple_mail" ? `No Mail accounts are used by Scout yet.` : `No ${label} accounts in Composio yet.` }) }];
  if (!AGENT_KINDS.includes(kind)) return groups;
  for (const h of harnesses) {
    const ids = h.identities.filter(i => sourceKindOf(i.kind) === kind);
    const candidates: Candidate[] = ids.map(i => ({
      key: `agent:${h.account}:${i.id}`,
      title: i.address,
      ...(i.label && i.label !== i.address ? { detail: i.label } : {}),
      // Already read another way (the same address connected through Composio) counts as added, so it is never added twice.
      added: added.some(x => x.id === sourceIdFor(i) || (x.kind === kind && !!x.account && sameAccount(x.account, i.address))),
      target: { type: "agent", harnessAccount: h.account, identityId: i.id },
    }));
    const g: ConnectionGroup = { id: `agent:${h.account}`, kind: "agent", title: agentLabel(h.provider, h.name), harnessAccount: h.account, candidates };
    if (!candidates.length) {
      if (h.status === "error") g.error = h.error ?? "The agent's last answer could not be read.";
      else g.empty = EMPTY_BY_STATUS[h.status] || `No ${KIND_WORD[kind] ?? "connections"} found through this agent.`;
    }
    groups.push(g);
  }
  return groups;
}

// ---------- Adding ----------

function findIdentity(harnesses: readonly SourceHarness[], t: Extract<AddTarget, { type: "agent" }>): { h: SourceHarness; i: SourceIdentity } {
  const h = harnesses.find(x => x.account === t.harnessAccount);
  const i = h?.identities.find(x => x.id === t.identityId);
  if (!h || !i) throw new Error(`The agent connection ${t.identityId} on ${t.harnessAccount} is no longer listed. Refresh agent connections and try again.`);
  return { h, i };
}

/**
 * The Source list after adding one connection. Adding an agent mailbox is what lets a pull read it (it implies On, never removed); adding a Composio
 * connection that was removed from Scout brings its record back. Throws when the connection is no longer listed, so the caller can say so.
 */
export function addConnection(sources: Source[], target: AddTarget, ctx: { services: readonly ConnectedService[]; harnesses: readonly SourceHarness[] }): Source[] {
  if (target.type === "composio" || target.type === "imap" || target.type === "google" || target.type === "apple_mail") {
    const svc = ctx.services.find(s => s.id === target.serviceId);
    if (!svc) throw new Error(`The ${target.type === "imap" ? "Gmail app password" : target.type === "google" ? "Google" : target.type === "apple_mail" ? "Apple Mail" : "Composio"} connection ${target.serviceId} is no longer listed. Reopen this window and try again.`);
    const existing = sources.find(s => s.serviceId === svc.id);
    if (!existing) return [...sources, serviceToSource(svc)];
    return sources.map(s => (s === existing ? { ...s, removed: false, paused: false } : s));
  }
  const { h, i } = findIdentity(ctx.harnesses, target);
  const id = sourceIdFor(i);
  const existing = sources.find(s => s.id === id);
  if (existing) return sources.map(s => (s === existing ? { ...s, removed: false, paused: false, added: true, harnessAccount: h.account } : s));
  const next: Source = { id, kind: sourceKindOf(i.kind), account: i.address, label: sourceLabelFor(i), syncState: "live", paused: false, added: true, harnessAccount: h.account };
  return [...sources, next];
}

export type ConnectResult = { kind: "added"; email: string } | { kind: "duplicate"; email: string };
/**
 * What a finished sign-in means: a new account, or one that was already connected (another active connection of the same service with the same
 * account, from before the sign-in started). `before` is the service list at the moment the user clicked connect.
 */
export function connectResult(before: readonly ConnectedService[], svc: ConnectedService): ConnectResult {
  const email = svc.account ?? svc.label;
  const same = (a: string | null) => !!a && !!svc.account && a.trim().toLowerCase() === svc.account.trim().toLowerCase();
  const dup = before.some(b => b.id !== svc.id && b.toolkit === svc.toolkit && b.status === "active" && same(b.account));
  return { kind: dup ? "duplicate" : "added", email };
}

/** Thrown when an action needs a Freddai agent account and none exists. The UI offers a button to the Accounts settings next to it. */
export class NoAgentAccountError extends Error {
  constructor() { super("No agent account is set up. Add one in Freddai's Accounts."); this.name = "NoAgentAccountError"; }
}
