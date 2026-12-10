export type IdentityKind = "gmail" | "calendar" | "outlook" | "imap" | "slack" | "other";
export type HarnessStatus = "unknown" | "asked" | "discovered" | "no_access" | "error";
export interface IdentityScope { mode: "auto" | "manual" | "ignore"; workspaces: string[] }
export interface SourceIdentity {
  id: string; kind: IdentityKind; address: string; label?: string;
  access: "read" | "read_write" | "unknown"; via?: string; scope: IdentityScope;
  suggested?: { workspaces: string[]; reason: string };
}
export interface SourceHarness {
  account: string; name: string; provider: string; color?: string; status: HarnessStatus;
  askedAt?: number; discoveredAt?: number; lastPull?: { thread?: string; startedAt: number; finishedAt?: number; result?: "ok" | "error"; summary?: string }; thread?: string; notes?: string; error?: string; identities: SourceIdentity[];
}
/** Shape of `<app_data_dir>/scout-sources.json`: which agent harness can reach which mailbox/calendar, and where each maps. */
export interface ScoutSourcesFile { version: 1; generated: number; harnesses: SourceHarness[] }
