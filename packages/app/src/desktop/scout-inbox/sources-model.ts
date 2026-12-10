import { loadBucketSkillContexts } from "../scout/buckets/bucket-skills";
import { invoke } from "@freddai/shared/agent/transport";
import { applySourcePrefs, parseBucketsFile, parseItemsFile, parseSourcePrefsFile } from "../scout/store";
import { scoutAutoApi } from "../scout/auto-api";
import { buildTriagePrompt as buildV2TriagePrompt, isTriageBucket, sourceIdFor, sourceKindOf, sourceLabelFor, type BucketActivation, type TriagePromptInput, type TriageService } from "../scout/triage-prompt";
import { isReadableSource } from "../scout/sources/sources-model";
import { SCOUT_FILES, type Bucket, type Source, type Workspace } from "../scout/types";
import type { IdentityKind, IdentityScope, SourceHarness, SourceIdentity } from "./types";

/** Sent to an agent harness to learn which mailboxes/calendars it can reach. Read-only inventory, no message content. */
export const DISCOVERY_PROMPT = "Scout access discovery (read-only inventory). Enumerate which email mailboxes and calendars YOU can reach through your configured tools, connectors or MCP servers. Do NOT open, read, search or summarize any message, event or contact; only identify account addresses and access level. Do not send, create, modify or delete anything. Reply with ONE fenced json block: {\"identities\":[{\"kind\":\"gmail|calendar|outlook|imap|other\",\"address\":\"...\",\"label\":\"...\",\"access\":\"read|read_write|unknown\",\"via\":\"tool name\"}],\"notes\":\"...\"}";

export const emptyScope = (): IdentityScope => ({ mode: "auto", workspaces: [] });
const KINDS: IdentityKind[] = ["gmail", "calendar", "outlook", "imap", "slack", "other"];
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Pulls the agent's JSON reply out of prose. Returns null when there is no parseable `identities` block. */
export function parseDiscoveryReply(text: string): { identities: SourceIdentity[]; notes?: string } | null {
  const candidates: string[] = [];
  for (const m of text.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)) candidates.push(m[1]!);
  const open = text.indexOf("{"), close = text.lastIndexOf("}");
  if (open >= 0 && close > open) candidates.push(text.slice(open, close + 1));
  for (const c of candidates) {
    let data: unknown;
    try { data = JSON.parse(c.trim()); } catch { continue; }
    if (!isObj(data) || !Array.isArray(data.identities)) continue;
    const seen = new Set<string>();
    const identities: SourceIdentity[] = [];
    for (const raw of data.identities) {
      if (!isObj(raw) || typeof raw.address !== "string" || !raw.address.trim()) continue;
      const kind = KINDS.includes(raw.kind as IdentityKind) ? raw.kind as IdentityKind : "other";
      const address = raw.address.trim();
      const id = `${kind}:${address.toLowerCase()}`;
      if (seen.has(id)) continue;
      seen.add(id);
      identities.push({
        id, kind, address,
        ...(typeof raw.label === "string" && raw.label ? { label: raw.label } : {}),
        access: raw.access === "read" || raw.access === "read_write" ? raw.access : "unknown",
        ...(typeof raw.via === "string" && raw.via ? { via: raw.via } : {}),
        scope: emptyScope(),
      });
    }
    return { identities, ...(typeof data.notes === "string" && data.notes ? { notes: data.notes } : {}) };
  }
  return null;
}

const PERSONAL_DOMAINS = new Set(["gmail", "googlemail", "outlook", "hotmail", "live", "icloud", "me", "yahoo", "proton", "protonmail", "msn"]);
const tokens = (s: string) => s.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
/** Keys a name can be recognised by: the squashed name, its words, and its initials ("Recursive Solutions" -> "rs", "LiveCase" -> "lc"). */
function nameKeys(name: string) {
  const words = name.replace(/([a-z])([A-Z])/g, "$1 $2").split(/[^A-Za-z0-9]+/).filter(Boolean).map(w => w.toLowerCase());
  const whole = name.toLowerCase().replace(/[^a-z0-9]+/g, "");
  return { whole, words: words.filter(w => w.length >= 4), initials: words.length >= 2 ? words.map(w => w[0]).join("") : "" };
}
function matches(token: string, name: string) {
  const k = nameKeys(name);
  return (k.initials.length >= 2 && token === k.initials) || (k.whole.length > 0 && token === k.whole) || (k.whole.length >= 4 && token.includes(k.whole)) || k.words.some(w => token.includes(w));
}

/** Heuristic workspace suggestion from the address alone: domain or local-part tokens that match a workspace name. */
export function suggestScope(identity: Pick<SourceIdentity, "address">, workspaces: Pick<Workspace, "id" | "name">[]): SourceIdentity["suggested"] | undefined {
  const [local = "", domain = ""] = identity.address.toLowerCase().split("@");
  const domainTokens = tokens(domain.split(".").slice(0, -1).join("."));
  const personal = domainTokens.length > 0 && domainTokens.every(t => PERSONAL_DOMAINS.has(t));
  const toks = [...tokens(local), ...(personal ? [] : domainTokens)].filter(t => !PERSONAL_DOMAINS.has(t));
  const ws = new Set<string>();
  const why: string[] = [];
  for (const w of workspaces) if (toks.some(t => matches(t, w.name))) { ws.add(w.id); why.push(`"${w.name}" matches the address`); }
  if (!ws.size && personal) {
    const w = workspaces.find(x => /^(personal|home|private)$/i.test(x.name.trim()));
    if (w) { ws.add(w.id); why.push("personal mail provider"); }
  }
  if (!ws.size) return undefined;
  return { workspaces: [...ws], reason: why.slice(0, 2).join(" and ") };
}

/** Freddai accounts never asked yet become "unknown" harnesses; file harnesses keep their data. Accounts order first. */
export function mergeHarnesses(file: SourceHarness[] | undefined, accounts: { id: string; name: string; provider: string; color?: string }[] | undefined): SourceHarness[] {
  const have = new Map((file ?? []).map(h => [h.account, h]));
  const out: SourceHarness[] = [];
  for (const a of accounts ?? []) {
    const f = have.get(a.id);
    out.push(f ? { ...f, name: f.name || a.name, provider: f.provider || a.provider, color: f.color ?? a.color } : { account: a.id, name: a.name, provider: a.provider, color: a.color, status: "unknown", identities: [] });
    have.delete(a.id);
  }
  return [...out, ...have.values()];
}

export const DISCOVERY_EMPTY_ERROR = "Agent replied without the expected JSON block";

/** The text of the last assistant message, or undefined when there is none (or the transcript is not loaded). */
export function lastAssistantText(session: { messages?: { role: string; text: string }[] } | undefined): string | undefined {
  const m = [...(session?.messages ?? [])].reverse().find(x => x.role === "assistant" && x.text.trim());
  return m?.text;
}

export interface ReadbackSession { id: string; status: string; pending?: unknown; messages?: { role: string; text: string }[]; transcriptLoaded?: boolean }
export type Readback = { patch: Partial<SourceHarness>; waiting?: false } | { waiting: true };

/**
 * Reads an asked harness's discovery thread back. Returns a patch to persist, `{waiting:true}` for a pending approval,
 * or undefined when there is nothing to do yet (not found, still running, transcript not loaded).
 */
export function readbackDiscovery(h: SourceHarness, session: ReadbackSession | undefined, workspaces: Pick<Workspace, "id" | "name">[], now = Date.now()): Readback | undefined {
  if (h.status !== "asked" || !h.thread || !session) return undefined;
  const text = lastAssistantText(session);
  const parsed = text ? parseDiscoveryReply(text) : null;
  if (parsed) {
    const prior = new Map(h.identities.map(i => [i.id, i]));
    const identities = parsed.identities.map(i => {
      const scope = prior.get(i.id)?.scope ?? i.scope;
      const suggested = i.suggested ?? prior.get(i.id)?.suggested ?? suggestScope(i, workspaces);
      return { ...i, scope, ...(suggested ? { suggested } : {}) };
    });
    return { patch: { identities, status: "discovered", discoveredAt: now, notes: parsed.notes, error: undefined } };
  }
  if (session.pending || session.status === "waiting") return { waiting: true };
  if (session.status === "done") {
    if (session.transcriptLoaded === false && !text) return undefined;
    return { patch: { status: "error", error: DISCOVERY_EMPTY_ERROR } };
  }
  return undefined;
}

export const TRIAGE_FILE_NAME = "scout-inbox.json";

/** Reads scout-buckets.json through the same host command store.ts uses. A missing file means no buckets; an invalid file throws loudly. */
export async function loadTriageBuckets(): Promise<Bucket[]> {
  const res = await invoke<unknown>("scout_file_read", { name: "scout-buckets.json" });
  const v = typeof res === "string" ? JSON.parse(res) as Record<string, unknown> : res as Record<string, unknown> | null;
  const raw = v && v.exists === true && typeof v.content === "string" ? v.content : null;
  return raw != null ? parseBucketsFile(raw).buckets : [];
}

/** What the pull needs from scout-inbox.json: live services Gmail sources and the items the user already settled. A missing file gives empty lists; an invalid one throws. */
export async function loadTriageInbox(): Promise<{ serviceSources: Source[]; agentSources: Source[]; inactiveSources: Source[]; knownItems: NonNullable<TriagePromptInput["knownItems"]> }> {
  const res = await invoke<unknown>("scout_file_read", { name: TRIAGE_FILE_NAME });
  const v = typeof res === "string" ? JSON.parse(res) as Record<string, unknown> : res as Record<string, unknown> | null;
  const raw = v && v.exists === true && typeof v.content === "string" ? v.content : null;
  if (raw == null) return { serviceSources: [], agentSources: [], inactiveSources: [], knownItems: [] };
  // parseItemsFile throws for a file the host has not migrated to version 3 (InboxNotMigratedError): a pull must not run on stale data.
  const file = parseItemsFile(raw);
  // The user's pause/remove choices live in scout-source-prefs.json, so a pull honours them even when a triage run rewrote the inbox.
  const pres = await invoke<unknown>("scout_file_read", { name: SCOUT_FILES.prefs });
  const pv = typeof pres === "string" ? JSON.parse(pres) as Record<string, unknown> : pres as Record<string, unknown> | null;
  const prefsRaw = pv && pv.exists === true && typeof pv.content === "string" ? pv.content : null;
  const sources = prefsRaw != null ? applySourcePrefs(file.sources, parseSourcePrefsFile(prefsRaw)) : file.sources;
  return { serviceSources: servicesGmailSources(sources), agentSources: addedAgentSources(sources), inactiveSources: sources.filter(isInactiveSource), knownItems: file.items.map(i => ({ id: i.id, status: i.status, from: i.from?.email ? `${i.from.name} <${i.from.email}>` : i.from?.name, title: i.title })) };
}
/**
 * Agent-held mailboxes the user has added as sources (Add source) and left On. These are the only agent identities a pull reads: adding is the
 * one thing that enables reading, and it overrides a stale "Don't pull" scope since that control no longer exists on the Sources page.
 */
export const addedAgentSources = (sources: Source[]): Source[] => sources.filter(s => !s.serviceId && isReadableSource(s));
/** True when the harness has an identity the pull would still read. With `agentSources` (the added ones) only those count; without it, anything not ignored and not paused or removed. */
export const hasReadableIdentity = (h: SourceHarness, inactive: Source[] = [], agentSources?: Source[]): boolean => {
  const off = new Set(inactive.filter(isInactiveSource).map(s => s.id));
  const added = agentSources && new Set(agentSources.map(s => s.id));
  return h.identities.some(i => (added ? added.has(sourceIdFor(i)) : i.scope.mode !== "ignore") && !off.has(sourceIdFor(i)));
};
/** Paused or removed by the user: Scout must not read it. */
export const isInactiveSource = (s: Source): boolean => !!s.paused || !!s.removed;
/** Services-connected Gmail sources Scout should read: serviceId set, kind gmail, an address, not paused, not in error. */
export const servicesGmailSources = (sources: Source[]): Source[] => sources.filter(s => !!s.serviceId && s.kind === "gmail" && !!s.account && !isInactiveSource(s) && s.syncState !== "error");

/** Host activation per bucket (scout_auto_state). Throws loudly: a pull without it would silently file no proposals. */
export async function loadBucketActivation(api: { state: () => Promise<{ buckets: { bucket_id: string; mode: BucketActivation["mode"]; paused: boolean; notes?: BucketActivation["notes"] }[] }> } = scoutAutoApi): Promise<Record<string, BucketActivation>> {
  const st = await api.state();
  return Object.fromEntries(st.buckets.map(b => [b.bucket_id, { mode: b.mode, paused: b.paused, notes: b.notes }]));
}

/** The account to pull with: `account` unless it never pulled successfully and another harness did (latest such pull wins). */
export function preferredPullAccount(harnesses: SourceHarness[], account: string): string {
  const ok = (h: SourceHarness | undefined) => h?.lastPull?.result === "ok";
  if (ok(harnesses.find(h => h.account === account))) return account;
  const best = harnesses.filter(ok).sort((a, b) => (b.lastPull!.startedAt ?? 0) - (a.lastPull!.startedAt ?? 0))[0];
  return best?.account ?? account;
}

/** Service sources as `via: "services"` identities plus their `services` entries. A same-address identity the user set to "Don't pull" stays ignored. */
export function serviceIdentities(serviceSources: Source[], own: SourceIdentity[]): { identities: SourceIdentity[]; services: TriageService[] } {
  const identities: SourceIdentity[] = [];
  const services: TriageService[] = [];
  for (const s of serviceSources) {
    const id = `gmail:${s.account.toLowerCase()}`;
    const prior = own.find(i => i.id === id);
    if (prior?.scope.mode === "ignore") continue;
    identities.push({ id, kind: "gmail", address: s.account, label: prior?.label ?? s.label, access: "read_write", via: "services", scope: prior?.scope ?? emptyScope() });
    services.push({ id, toolkit: "gmail", label: s.label, account: s.account, via: "services", sourceId: s.id, serviceId: s.serviceId });
  }
  return { identities, services };
}

/**
 * The prompt that makes a harness read its non-ignored identities and write `scout-inbox.json` (ItemsFile v3) itself.
 * Delegates to scout/triage-prompt. Buckets come from `buckets` (see loadTriageBuckets).
 */
export function buildTriagePrompt(opts: {
  harness: SourceHarness;
  workspaces: { id: string; name: string; color?: string }[];
  windowHours: number;
  filePath: string;
  buckets?: Bucket[];
  bucketSkills?: TriagePromptInput["bucketSkills"];
  /** Connected services behind the `services` MCP server; callers pass those sources whose serviceId is set. */
  services?: TriageService[];
  /** Services-connected Gmail sources from scout-inbox.json (loadTriageInbox); read through the services MCP as their address. */
  serviceSources?: Source[];
  /** Paused or removed sources (loadTriageInbox): their harness identities are not read; they are written back unchanged. */
  inactiveSources?: Source[];
  /** Agent mailboxes added as sources and On (loadTriageInbox). When given, only these harness identities are read. */
  agentSources?: Source[];
  activation?: Record<string, BucketActivation>;
  knownItems?: TriagePromptInput["knownItems"];
  now?: number;
}): string {
  const now = opts.now ?? Date.now();
  const inactiveIds = new Set((opts.inactiveSources ?? []).filter(isInactiveSource).map(s => s.id));
  const svc = serviceIdentities((opts.serviceSources ?? []).filter(s => !isInactiveSource(s)), opts.harness.identities);
  const svcIds = new Set(svc.identities.map(i => i.id));
  const addedIds = opts.agentSources && new Set(opts.agentSources.map(s => s.id));
  const identities = [...svc.identities, ...opts.harness.identities.filter(i => (addedIds ? addedIds.has(sourceIdFor(i)) : i.scope.mode !== "ignore") && !svcIds.has(i.id) && !inactiveIds.has(sourceIdFor(i)))];
  const services = [...svc.services, ...(opts.services ?? []).filter(x => !svcIds.has(x.id) && !(x.sourceId && inactiveIds.has(x.sourceId)))];
  const buckets = opts.buckets ?? [];
  const workspaces = opts.workspaces.map((w, order): Workspace => ({ id: w.id, name: w.name, color: w.color ?? "#888888", order, collapsed: false }));
  const sources = identities.map((i): Source => {
    const dw = i.scope.mode === "manual" ? i.scope.workspaces[0] : i.suggested?.workspaces[0];
    const ss = svcIds.has(i.id) ? opts.serviceSources?.find(x => x.account.toLowerCase() === i.address.toLowerCase()) : undefined;
    if (ss) return { ...ss, workspaceId: ss.workspaceId ?? dw, harnessAccount: opts.harness.account };
    return { id: sourceIdFor(i), kind: sourceKindOf(i.kind), account: i.address, label: sourceLabelFor(i), workspaceId: dw, syncState: "live", paused: false, harnessAccount: opts.harness.account };
  });
  return buildV2TriagePrompt({ identities, buckets, bucketSkills: opts.bucketSkills, workspaces, sources, since: now - opts.windowHours * 3_600_000, now, outputPath: opts.filePath, services, activation: opts.activation, knownItems: opts.knownItems, keepSources: opts.inactiveSources });
}

/**
 * Builds the pull prompt. A bucket whose skill cannot be loaded is left out of the prompt only; `skillFailures` names each one (already console.error'ed as scout-skills.load_failed) so the caller can show it.
 */
export async function prepareTriagePrompt(opts: Omit<Parameters<typeof buildTriagePrompt>[0], "bucketSkills">): Promise<{ prompt: string; skillFailures: { bucketId: string; bucketName: string; message: string }[] }> {
  const triageBuckets = (opts.buckets ?? []).filter(isTriageBucket);
  const { contexts, failures } = await loadBucketSkillContexts(triageBuckets);
  const failedIds = new Set(failures.map(f => f.bucketId));
  const skillFailures = failures.map(f => ({ ...f, bucketName: triageBuckets.find(b => b.id === f.bucketId)?.name ?? f.bucketId }));
  const prompt = buildTriagePrompt({ ...opts, buckets: opts.buckets?.filter(b => !failedIds.has(b.id)), bucketSkills: contexts });
  return { prompt, skillFailures };
}
