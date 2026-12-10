/** Typed wrapper over the vault Tauri commands (contract: crates/core/src/vault.rs, snake_case JSON). The UI never reads secrets back. */
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";

export type Selectors = { username?: string | null; password?: string | null };
export type Credential = {
  handle: string; label: string; origin: string; username_hint: string; has_password: boolean; selectors?: Selectors;
  created_at: number; updated_at: number; last_used_at: number | null; use_count: number;
};
export type OpState = "requested" | "filling" | "filled" | "submitted" | "uncertain" | "origin_mismatch" | "cancelled" | "failed" | "expired" | "session_applied";
export type FillOperation = {
  id: string; handle: string; origin: string; thread?: string | null; submit: boolean; state: OpState;
  observed_url?: string | null; error?: string | null; created_at: number; updated_at: number;
};
export type SaveInput = { handle?: string; label: string; origin: string; username: string; password: string; selectors?: Selectors };

export const websiteLoginsApi = {
  list: async () => (await invoke<{ credentials: Credential[] }>("vault_list")).credentials ?? [],
  operations: async (limit = 20) => (await invoke<{ operations: FillOperation[] }>("vault_operations", { limit })).operations ?? [],
  save: (input: SaveInput) => invoke<Credential>("vault_save", { ...input }),
  loginWindow: (handle: string) => invoke<void>("vault_login_window", { handle }),
  /** Subscribes to the host event fired when a login's sign-in window closes. Returns an unlisten function. */
  onLoginWindowClosed: (cb: (handle: string) => void) => listen<{ handle: string }>("vault-login-window-closed", e => cb(e.payload.handle)),
  remove: (handle: string) => invoke<{ deleted: boolean; cancelled_operations: number }>("vault_delete", { handle }),
};
