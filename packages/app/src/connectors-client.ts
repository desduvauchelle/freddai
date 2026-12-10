/** Client for the host's provider-agnostic "connected services" commands. The UI only ever shows `provider` as a display name. */
import { invoke } from "@freddai/shared/agent/transport";
import { createFakeGoogle, type FakeGoogle } from "./google-fake";
import type { GoogleAccount } from "./google";

export interface ToolkitInfo { slug: string; label: string; kinds: string[] }
export type ServiceStatus = "active" | "initiated" | "failed" | "expired";
export interface ConnectedService {
  id: string; provider: string; toolkit: string; label: string; account: string | null;
  status: ServiceStatus; connectedAt: string | null; lastError: string | null;
}
export interface ConnectorsStatus {
  provider: string; configured: boolean; verified: boolean | null; error: string | null;
  toolkits: ToolkitInfo[]; services: ConnectedService[];
}
export interface ConnectLink { url: string; connectionId: string }
export type ProviderId = "composio" | "imap" | "google" | "apple_mail" | "none";
/** One account in the Mail app, as `connectors_apple_mail_accounts` lists it. */
export interface AppleMailAccount { id: string; name: string; email: string; enabled: boolean }

/**
 * Every connectors provider the UI offers, in picker order. Adding a provider is one entry here plus one account panel in
 * AddSourceDialog (ACCOUNT_PANELS); the picker, the dialog and the labels all read this table.
 */
export interface ProviderDescriptor {
  id: ProviderId;
  /** Short display name, also used as the "via ..." label on a source. */
  name: string;
  /** One plain line saying what the user needs for it. */
  description: string;
  /** How accounts are added: "form" = typed in the app, "browser" = sign-in in the system browser, "none" = nothing to add. */
  addAccounts: "form" | "browser" | "none";
}
export const PROVIDERS: readonly ProviderDescriptor[] = [
  { id: "imap", name: "Gmail app password", description: "Works with a Google app password. No API key or sign-up.", addAccounts: "form" },
  { id: "apple_mail", name: "Apple Mail", description: "Uses the accounts already set up in the Mail app on this Mac. Nothing to sign in to.", addAccounts: "none" },
  { id: "google", name: "Your own Google app", description: "Needs a Google Cloud OAuth client that you create yourself. Also gives Scout's agents Calendar and Drive.", addAccounts: "browser" },
  { id: "composio", name: "Composio", description: "Needs a Composio account and an API key.", addAccounts: "browser" },
  { id: "none", name: "Off", description: "Needs nothing. Scout does not connect to a mailbox.", addAccounts: "none" },
];
/** True on a Mac (the only place the Apple Mail provider exists). Same check the shell uses for its macOS layout. */
export const isMacOS = (): boolean => typeof navigator !== "undefined" && /Mac/.test(navigator.platform);
export const providerDescriptor = (id: ProviderId): ProviderDescriptor => PROVIDERS.find(p => p.id === id)!;
/** Display name for a provider as the host reports it (an id such as "imap", or an already-friendly name such as "Composio"). */
export const providerDisplayName = (raw: string): string => PROVIDERS.find(p => p.id === raw.toLowerCase())?.name ?? raw;

export interface ConnectorsApi {
  status(): Promise<ConnectorsStatus>;
  setCredential(value: string | null): Promise<ConnectorsStatus>;
  connect(toolkit: string): Promise<ConnectLink>;
  disconnect(id: string): Promise<ConnectorsStatus>;
  /** Deletes an unfinished sign-in at the provider. Refused by the host for anything that is not pending. */
  cancelPending(id: string): Promise<ConnectorsStatus>;
  refresh(): Promise<ConnectorsStatus>;
  provider(): Promise<{ provider: ProviderId }>;
  setProvider(provider: ProviderId): Promise<unknown>;
  /** Apple Mail: every account in the Mail app. May take seconds, may launch Mail, and rejects with an `apple_mail: ...` text (for example when macOS has not allowed Scout to control Mail). */
  appleMailAccounts(): Promise<{ accounts: AppleMailAccount[] }>;
}

const msg = (e: unknown) => (e instanceof Error ? e.message : typeof e === "string" ? e : JSON.stringify(e));
/** Host errors come back as strings; keep the text, never swallow it. */
async function call<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  try { return await invoke<T>(cmd, args); } catch (e) { throw new Error(msg(e)); }
}

export const tauriConnectorsApi: ConnectorsApi = {
  status: () => call("connectors_status"),
  setCredential: value => call("connectors_set_credential", { value }),
  connect: toolkit => call("connectors_connect", { toolkit }),
  disconnect: id => call("connectors_disconnect", { id }),
  cancelPending: id => call("connectors_cancel_pending", { id }),
  refresh: () => call("connectors_refresh"),
  provider: () => call("connectors_provider"),
  setProvider: provider => call("connectors_set_provider", { provider }),
  appleMailAccounts: () => call("connectors_apple_mail_accounts"),
};

export const FAKE_TOOLKITS: ToolkitInfo[] = [
  { slug: "gmail", label: "Gmail", kinds: ["email"] },
  { slug: "slack", label: "Slack", kinds: ["chat"] },
  { slug: "googlecalendar", label: "Google Calendar", kinds: ["calendar"] },
  { slug: "github", label: "GitHub", kinds: ["code"] },
];

export const IMAP_TOOLKITS: ToolkitInfo[] = [{ slug: "gmail", label: "Gmail", kinds: ["email"] }];

export interface FakeConnectorsOptions { imapLoginError?: string | null; configured?: boolean; verified?: boolean | null; error?: string | null; services?: ConnectedService[]; toolkits?: ToolkitInfo[]; provider?: string;
  /** Fake Google client behind the "google" provider: its saved client id and accounts become `configured` and the services. */
  google?: FakeGoogle;
  /** Fake Mail app behind the "apple_mail" provider: the accounts it lists (enabled ones become services). */
  appleMailAccounts?: AppleMailAccount[];
  /** Makes the accounts command reject with this text. */
  appleMailError?: string | null }
export interface FakeConnectorsApi extends ConnectorsApi {
  /** Test controls. */
  complete(id: string, account?: string): void;
  fail(id: string, error: string): void;
  failNext(cmd: keyof ConnectorsApi, message: string): void;
  /** Makes every imap login fail with this message (the backend's `imap: ...` text) until set back to null. */
  failImapLogin(message: string | null): void;
  /** Makes the accounts command reject with this text until set back to null. */
  failAppleMailAccounts(message: string | null): void;
  /** Replaces the accounts the fake Mail app lists. */
  setAppleMailAccounts(accounts: AppleMailAccount[]): void;
  readonly opened: string[];
  readonly calls: string[];
}

/** In-memory host for tests and fixtures. */
export function createFakeConnectorsApi(opts: FakeConnectorsOptions = {}): FakeConnectorsApi {
  let configured = opts.configured ?? true;
  let verified: boolean | null = opts.verified === undefined ? (configured ? true : null) : opts.verified;
  let error = opts.error ?? null;
  let services = (opts.services ?? []).map(s => ({ ...s }));
  let provider: ProviderId = (opts.provider as ProviderId) ?? "composio";
  let seq = 0;
  let imapLoginError = opts.imapLoginError ?? null;
  const failures = new Map<string, string>();
  const calls: string[] = [];
  const isImap = (s: ConnectedService) => s.provider === "imap";
  const google = opts.google ?? createFakeGoogle();
  let mailAccounts = (opts.appleMailAccounts ?? []).map(a => ({ ...a }));
  let appleMailError = opts.appleMailError ?? null;
  const mailService = (a: AppleMailAccount): ConnectedService => ({
    id: `applemail-${a.id.replace(/[^0-9a-f]/gi, "").toLowerCase().padEnd(12, "0").slice(0, 12)}`, provider: "apple_mail", toolkit: "gmail", label: "Apple Mail", account: a.email, status: "active", connectedAt: new Date().toISOString(), lastError: null,
  });
  const googleServiceId = (email: string) => `google-${email.trim().toLowerCase()}`;
  const googleService = (a: GoogleAccount): ConnectedService => ({
    id: googleServiceId(a.email), provider: "google", toolkit: "gmail", label: "Gmail", account: a.email,
    status: a.status === "ok" ? "active" : a.status === "needs_reauth" ? "expired" : "failed", connectedAt: a.connectedAt,
    lastError: a.status === "ok" ? null : a.lastError ?? (a.status === "needs_reauth" ? "Google no longer accepts the saved sign-in." : "Google returned an error."),
  });
  const snap = (): ConnectorsStatus => {
    if (provider === "imap") {
      const mine = services.filter(isImap);
      return { provider: "imap", configured: mine.length > 0, verified: mine.length > 0 ? true : null, error: null, toolkits: IMAP_TOOLKITS.map(t => ({ ...t })), services: mine.map(s => ({ ...s })) };
    }
    if (provider === "apple_mail") {
      const on = mailAccounts.filter(a => a.enabled);
      return { provider: "apple_mail", configured: on.length > 0, verified: on.length > 0 ? true : null, error: null, toolkits: [{ slug: "gmail", label: "Apple Mail", kinds: ["email"] }], services: on.map(mailService) };
    }
    if (provider === "google") {
      const has = !!google.config().clientId;
      return { provider: "google", configured: has, verified: has ? true : null, error: null, toolkits: IMAP_TOOLKITS.map(t => ({ ...t })), services: google.accounts().map(googleService) };
    }
    return { provider: provider === "none" ? "None" : "Composio", configured: configured && provider !== "none", verified, error, toolkits: (opts.toolkits ?? FAKE_TOOLKITS).map(t => ({ ...t })), services: (provider === "none" ? services : services.filter(s => !isImap(s))).map(s => ({ ...s })) };
  };
  const guard = (cmd: string) => { calls.push(cmd); const f = failures.get(cmd); if (f) { failures.delete(cmd); throw new Error(f); } };
  return {
    opened: [], calls,
    async status() { guard("status"); return snap(); },
    async setCredential(value) {
      guard("setCredential");
      if (provider === "apple_mail") {
        if (value === null) { mailAccounts = mailAccounts.map(a => ({ ...a, enabled: false })); return snap(); }
        let parsed: { account?: unknown; enabled?: unknown };
        try { parsed = JSON.parse(value); } catch { throw new Error("apple_mail: the value must be JSON with account and enabled"); }
        const acct = mailAccounts.find(a => a.id === parsed.account);
        if (!acct || typeof parsed.enabled !== "boolean") throw new Error(`apple_mail: no Mail account ${String(parsed.account)}`);
        acct.enabled = parsed.enabled;
        return snap();
      }
      if (provider === "google") throw new Error("google: the client id is saved with google_config_set; sign in with Google to add an account");
      if (provider === "imap") {
        if (value === null) { services = services.filter(s => !isImap(s)); return snap(); }
        let parsed: { email?: unknown; appPassword?: unknown };
        try { parsed = JSON.parse(value); } catch { throw new Error("imap: the account must be JSON with email and appPassword"); }
        const email = typeof parsed.email === "string" ? parsed.email.trim() : "";
        if (!email || typeof parsed.appPassword !== "string" || !parsed.appPassword) throw new Error("imap: email and appPassword are required");
        if (imapLoginError) throw new Error(imapLoginError);
        const now = new Date().toISOString();
        const existing = services.find(s => isImap(s) && s.account?.toLowerCase() === email.toLowerCase());
        if (existing) services = services.map(s => (s === existing ? { ...s, status: "active", lastError: null, connectedAt: now } : s));
        else services.push({ id: `imap-${(++seq).toString(16).padStart(12, "0")}`, provider: "imap", toolkit: "gmail", label: "Gmail", account: email, status: "active", connectedAt: now, lastError: null });
        return snap();
      }
      configured = !!value; verified = value ? true : null; error = null; if (!value) services = []; return snap(); },
    async connect(toolkit) {
      guard("connect");
      if (provider === "google") throw new Error("google: sign in with Google to add an account");
      if (provider === "apple_mail") throw new Error("apple_mail: accounts are chosen from the Mail app, not connected here");
      const t = (opts.toolkits ?? FAKE_TOOLKITS).find(x => x.slug === toolkit);
      const id = `fake-${++seq}`;
      services.push({ id, provider: "Composio", toolkit, label: t?.label ?? toolkit, account: null, status: "initiated", connectedAt: null, lastError: null });
      return { url: `https://connect.example/${toolkit}/${id}`, connectionId: id };
    },
    async disconnect(id) {
      guard("disconnect");
      if (provider === "apple_mail") { const a = mailAccounts.find(x => mailService(x).id === id); if (a) a.enabled = false; return snap(); }
      if (provider === "google") { const a = google.accounts().find(x => googleServiceId(x.email) === id); if (!a) throw new Error(`google: no connected account ${id}`); google.removeAccount(a.email); return snap(); }
      services = services.filter(s => s.id !== id); return snap();
    },
    async cancelPending(id) {
      guard("cancelPending");
      if (services.some(s => s.id === id && s.status !== "initiated")) throw new Error(`connection ${id} is not a pending sign-in`);
      services = services.filter(s => s.id !== id);
      return snap();
    },
    async refresh() { guard("refresh"); return snap(); },
    async provider() { guard("provider"); return { provider }; },
    async setProvider(p) { guard("setProvider"); provider = p; return snap(); },
    async appleMailAccounts() { guard("appleMailAccounts"); if (appleMailError) throw new Error(appleMailError); return { accounts: mailAccounts.map(a => ({ ...a })) }; },
    complete(id, account) { services = services.map(s => (s.id === id ? { ...s, status: "active", account: account ?? s.account ?? "you@example.com", connectedAt: new Date().toISOString() } : s)); },
    fail(id, e) { services = services.map(s => (s.id === id ? { ...s, status: "failed", lastError: e } : s)); },
    failNext(cmd, m) { failures.set(cmd, m); },
    failImapLogin(m) { imapLoginError = m; },
    failAppleMailAccounts(m) { appleMailError = m; },
    setAppleMailAccounts(a) { mailAccounts = a.map(x => ({ ...x })); },
  };
}

export const POLL_INTERVAL_MS = 3_000;
export const POLL_TIMEOUT_MS = 180_000;

// ---------- Connect polling ----------

export interface PendingConnect { toolkit: string; connectionId: string; startedAt: number }
export type PollOutcome =
  | { state: "waiting" }
  | { state: "active"; service: ConnectedService }
  | { state: "failed"; message: string }
  | { state: "timeout"; message: string };

/** Decide what a status refresh means for a connect in flight. */
export function pollOutcome(services: ConnectedService[], pending: PendingConnect, now: number, timeoutMs = POLL_TIMEOUT_MS): PollOutcome {
  const svc = services.find(s => s.id === pending.connectionId);
  if (svc?.status === "active") return { state: "active", service: svc };
  if (svc?.status === "failed" || svc?.status === "expired") return { state: "failed", message: svc.lastError || `Sign-in ${svc.status === "expired" ? "expired" : "failed"} for ${svc.label}.` };
  if (now - pending.startedAt >= timeoutMs) return { state: "timeout", message: "Timed out waiting for sign-in after 3 minutes. Try connecting again." };
  return { state: "waiting" };
}

// ---------- Display ----------

export const SERVICE_STATUS_LABEL: Record<ServiceStatus, string> = { active: "Connected", initiated: "Waiting for sign-in", failed: "Failed", expired: "Expired" };
export type Tone = "ok" | "warn" | "error" | "muted";
export const SERVICE_TONE: Record<ServiceStatus, Tone> = { active: "ok", initiated: "warn", failed: "error", expired: "error" };
