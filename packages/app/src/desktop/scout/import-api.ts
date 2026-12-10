/**
 * Typed client for the one-time import of the Scout app's data (`scout_import_status`, `scout_import_run`; core: crates/core/src/scout_import.rs).
 * Types mirror the Rust JSON (snake_case kept). A refusal rejects with the host's text `scout.import.<reason>: <message>`; `importRefusal` reads the reason.
 * Nothing here falls back: a missing host or a refusal reaches the caller as a rejected promise.
 */
import { scoutInvoke } from "./scout-invoke";

export interface ImportFile { name: string; bytes: number }
export interface ImportStatus { scout_app_found: boolean; scout_app_path: string; files: ImportFile[]; already_imported: boolean; blocked_reason?: string }
export type ReconnectKind = "composio_connection" | "provider" | "google_account" | "openrouter_key" | "imap_account" | "connector_file" | (string & {});
export interface NeedsReconnect { kind: ReconnectKind; label: string; why: string }
export interface UnresolvedRef { file: string; kind: "agent_account" | "project" | "thread" | (string & {}); id: string; used_by: string }
export interface ImportResult {
  copied: ImportFile[];
  paused_activations: number;
  needs_reconnect: NeedsReconnect[];
  unresolved: UnresolvedRef[];
  migrated: unknown;
  connectors: { file: string; action: string; added?: unknown }[];
}
export interface ScoutImportApi {
  status(): Promise<ImportStatus>;
  run(): Promise<ImportResult>;
}

export const tauriImportApi: ScoutImportApi = {
  status: () => scoutInvoke<ImportStatus>("scout_import_status", {}),
  run: () => scoutInvoke<ImportResult>("scout_import_run", {}),
};

export type ImportRefusalReason = "scout_not_found" | "already_imported" | "scout_running" | "nothing_to_import" | "validation_failed" | "land_failed";
const REASONS: readonly string[] = ["scout_not_found", "already_imported", "scout_running", "nothing_to_import", "validation_failed", "land_failed"];

/** The refusal reason inside a host error (`scout.import.<reason>: ...`), or null for any other error. */
export function importRefusal(error: unknown): ImportRefusalReason | null {
  const text = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  const m = /scout\.import\.([a-z_]+):/.exec(text);
  return m && REASONS.includes(m[1]!) ? (m[1] as ImportRefusalReason) : null;
}
