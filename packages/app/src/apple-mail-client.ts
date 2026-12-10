/** Client for the host's read-only Apple Mail commands. */
import { invoke } from "@tauri-apps/api/core";

export type AppleMailAccess = "unknown" | "granted" | "denied" | "unavailable";
export interface AppleMailStatus {
  enabled: boolean;
  /** False when the host is not macOS. */
  supported: boolean;
  access: AppleMailAccess;
  /** Human-readable reason for denied/unavailable. */
  detail: string | null;
  /** Mail accounts seen on the last successful check. */
  accounts: number | null;
}

export interface AppleMailApi {
  status(): Promise<AppleMailStatus>;
  /** Enabling also runs the access check, so this can take ~30 s while the macOS prompt is open. */
  setEnabled(enabled: boolean): Promise<AppleMailStatus>;
  checkAccess(): Promise<AppleMailStatus>;
}

const msg = (e: unknown) => (e instanceof Error ? e.message : typeof e === "string" ? e : JSON.stringify(e));
/** Host errors come back as strings; keep the text, never swallow it. */
async function call<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  try { return await invoke<T>(cmd, args); } catch (e) { throw new Error(msg(e)); }
}

export const tauriAppleMailApi: AppleMailApi = {
  status: () => call("apple_mail_status"),
  setEnabled: enabled => call("apple_mail_set_enabled", { enabled }),
  checkAccess: () => call("apple_mail_check_access"),
};

export interface FakeAppleMailOptions extends Partial<AppleMailStatus> {
  /** Status returned by the next setEnabled(true) / checkAccess() call. */
  onEnable?: Partial<AppleMailStatus>;
  onCheck?: Partial<AppleMailStatus>;
}
export interface FakeAppleMailApi extends AppleMailApi {
  readonly calls: string[];
  failNext(cmd: keyof AppleMailApi, message: string): void;
}

/** In-memory host for tests and fixtures. */
export function createFakeAppleMailApi(initial: FakeAppleMailOptions = {}): FakeAppleMailApi {
  const { onEnable, onCheck, ...start } = initial;
  let state: AppleMailStatus = { enabled: false, supported: true, access: "unknown", detail: null, accounts: null, ...start };
  const calls: string[] = [];
  const failures = new Map<string, string>();
  const guard = (cmd: string) => { calls.push(cmd); const f = failures.get(cmd); if (f) { failures.delete(cmd); throw new Error(f); } };
  const snap = () => ({ ...state });
  return {
    calls,
    failNext: (cmd, message) => { failures.set(cmd, message); },
    async status() { guard("status"); return snap(); },
    async setEnabled(enabled) {
      guard("setEnabled");
      state = enabled
        ? { ...state, enabled: true, access: "granted", detail: null, accounts: 1, ...onEnable }
        : { ...state, enabled: false, access: "unknown", detail: null, accounts: null };
      return snap();
    },
    async checkAccess() { guard("checkAccess"); state = { ...state, access: "granted", detail: null, accounts: 1, ...onCheck }; return snap(); },
  };
}
