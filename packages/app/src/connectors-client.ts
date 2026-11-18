/** Client for the host's provider-agnostic "connected services" commands. The UI only ever shows `provider` as a display name. */
import { invoke } from "@tauri-apps/api/core";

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
export type ProviderId = "composio" | "none";

export interface ConnectorsApi {
  status(): Promise<ConnectorsStatus>;
  setCredential(value: string | null): Promise<ConnectorsStatus>;
  connect(toolkit: string): Promise<ConnectLink>;
  disconnect(id: string): Promise<ConnectorsStatus>;
  refresh(): Promise<ConnectorsStatus>;
  provider(): Promise<{ provider: ProviderId }>;
  setProvider(provider: ProviderId): Promise<unknown>;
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
  refresh: () => call("connectors_refresh"),
  provider: () => call("connectors_provider"),
  setProvider: provider => call("connectors_set_provider", { provider }),
};

export const FAKE_TOOLKITS: ToolkitInfo[] = [
  { slug: "gmail", label: "Gmail", kinds: ["email"] },
  { slug: "slack", label: "Slack", kinds: ["chat"] },
  { slug: "googlecalendar", label: "Google Calendar", kinds: ["calendar"] },
  { slug: "github", label: "GitHub", kinds: ["code"] },
];

export interface FakeConnectorsOptions { configured?: boolean; verified?: boolean | null; error?: string | null; services?: ConnectedService[]; toolkits?: ToolkitInfo[]; provider?: string }
export interface FakeConnectorsApi extends ConnectorsApi {
  /** Test controls. */
  complete(id: string): void;
  fail(id: string, error: string): void;
  failNext(cmd: keyof ConnectorsApi, message: string): void;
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
  const failures = new Map<string, string>();
  const calls: string[] = [];
  const snap = (): ConnectorsStatus => ({ provider: provider === "none" ? "None" : "Composio", configured: configured && provider !== "none", verified, error, toolkits: (opts.toolkits ?? FAKE_TOOLKITS).map(t => ({ ...t })), services: services.map(s => ({ ...s })) });
  const guard = (cmd: string) => { calls.push(cmd); const f = failures.get(cmd); if (f) { failures.delete(cmd); throw new Error(f); } };
  return {
    opened: [], calls,
    async status() { guard("status"); return snap(); },
    async setCredential(value) { guard("setCredential"); configured = !!value; verified = value ? true : null; error = null; if (!value) services = []; return snap(); },
    async connect(toolkit) {
      guard("connect");
      const t = (opts.toolkits ?? FAKE_TOOLKITS).find(x => x.slug === toolkit);
      const id = `fake-${++seq}`;
      services.push({ id, provider: "Composio", toolkit, label: t?.label ?? toolkit, account: null, status: "initiated", connectedAt: null, lastError: null });
      return { url: `https://connect.example/${toolkit}/${id}`, connectionId: id };
    },
    async disconnect(id) { guard("disconnect"); services = services.filter(s => s.id !== id); return snap(); },
    async refresh() { guard("refresh"); return snap(); },
    async provider() { guard("provider"); return { provider }; },
    async setProvider(p) { guard("setProvider"); provider = p; return snap(); },
    complete(id) { services = services.map(s => (s.id === id ? { ...s, status: "active", account: s.account ?? "you@example.com", connectedAt: new Date().toISOString() } : s)); },
    fail(id, e) { services = services.map(s => (s.id === id ? { ...s, status: "failed", lastError: e } : s)); },
    failNext(cmd, m) { failures.set(cmd, m); },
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
