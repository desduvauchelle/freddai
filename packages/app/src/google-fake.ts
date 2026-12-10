/** In-memory host for the google_* commands, for tests and fixtures. Pairs with createFakeConnectorsApi({ google }) so both see the same accounts. */
import { GOOGLE_SERVICES, errorText } from "./google";
import type { GoogleAccount, GoogleAccountStatus, GoogleCommand, GoogleConfig, GoogleOperation } from "./google";

export interface FakeGoogleOptions { clientId?: string | null; accounts?: GoogleAccount[] }
export interface FakeGoogle {
  command: GoogleCommand;
  readonly calls: { operation: GoogleOperation; input: Record<string, unknown> }[];
  config(): GoogleConfig;
  accounts(): GoogleAccount[];
  /** Test control: the user finished Google sign-in in the browser; the next status poll reports it. */
  finishSignIn(email: string): void;
  setAccountStatus(email: string, status: GoogleAccountStatus, lastError?: string | null): void;
  removeAccount(email: string): void;
}

export const fakeGoogleAccount = (email: string, patch: Partial<GoogleAccount> = {}): GoogleAccount =>
  ({ email, name: "", services: [...GOOGLE_SERVICES], status: "ok", lastError: null, connectedAt: "2026-01-01T00:00:00.000Z", ...patch });

export function createFakeGoogle(opts: FakeGoogleOptions = {}): FakeGoogle {
  let config: GoogleConfig = { clientId: opts.clientId ?? null, hasClientSecret: false, secretStorage: "keychain" };
  let accounts = (opts.accounts ?? []).map(a => ({ ...a }));
  let seq = 0;
  const finished = new Map<string, string>();
  const calls: FakeGoogle["calls"] = [];
  const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
  const command: GoogleCommand = async (operation, input) => {
    calls.push({ operation, input });
    switch (operation) {
      case "google_config_get": return { ...config };
      case "google_config_set": {
        const clientId = String(input.clientId ?? "").trim();
        config = { clientId: clientId || null, hasClientSecret: input.clientSecret ? true : config.hasClientSecret, secretStorage: "keychain" };
        return { ...config };
      }
      case "google_accounts": return { accounts: accounts.map(a => ({ ...a })) };
      case "google_connect_start": {
        if (!config.clientId) throw new Error("Save a Google client ID before connecting an account.");
        const flowId = `flow-${++seq}`;
        return { authUrl: `https://accounts.google.com/o/oauth2/auth?flow=${flowId}`, flowId };
      }
      case "google_connect_status": {
        const email = finished.get(String(input.flowId));
        return email ? { state: "connected", email } : { state: "pending" };
      }
      case "google_disconnect": { fake.removeAccount(String(input.email)); return { ok: true }; }
      default: throw new Error(`fake google: unsupported operation ${operation}: ${errorText(input)}`);
    }
  };
  const fake: FakeGoogle = {
    command, calls,
    config: () => ({ ...config }),
    accounts: () => accounts.map(a => ({ ...a })),
    finishSignIn(email) {
      accounts = accounts.some(a => same(a.email, email)) ? accounts.map(a => (same(a.email, email) ? { ...a, status: "ok", lastError: null } : a)) : [...accounts, fakeGoogleAccount(email, { connectedAt: new Date().toISOString() })];
      for (let i = 1; i <= seq; i++) finished.set(`flow-${i}`, email);
    },
    setAccountStatus(email, status, lastError = null) { accounts = accounts.map(a => (same(a.email, email) ? { ...a, status, lastError } : a)); },
    removeAccount(email) { accounts = accounts.filter(a => !same(a.email, email)); },
  };
  return fake;
}
