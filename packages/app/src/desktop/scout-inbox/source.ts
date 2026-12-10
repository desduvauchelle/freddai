import { invoke, isTauri } from "@tauri-apps/api/core";
import type { HarnessStatus, IdentityKind, ScoutSourcesFile, SourceHarness, SourceIdentity } from "./types";

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

const HARNESS_STATUSES: HarnessStatus[] = ["unknown", "asked", "discovered", "no_access", "error"];
const KINDS: IdentityKind[] = ["gmail", "calendar", "outlook", "imap", "slack", "other"];
const scopeOf = (v: unknown): SourceIdentity["scope"] => {
  const o = isObj(v) ? v : {};
  const list = (x: unknown) => Array.isArray(x) ? x.map(String) : [];
  return { mode: o.mode === "manual" || o.mode === "ignore" ? o.mode : "auto", workspaces: list(o.workspaces) };
};
/** Validates `scout-sources.json`: version and harnesses array are required; identities and scope get defaults. */
export function parseScoutSourcesFile(raw: string): ScoutSourcesFile {
  let data: unknown;
  try { data = JSON.parse(raw); } catch (e) { throw new Error(`invalid JSON (${e instanceof Error ? e.message : String(e)})`); }
  if (!isObj(data)) throw new Error("top level must be an object");
  if (data.version !== 1) throw new Error(`version must be 1 (got ${JSON.stringify(data.version)})`);
  if (!Array.isArray(data.harnesses)) throw new Error('"harnesses" must be an array');
  const harnesses = data.harnesses.map((h, i): SourceHarness => {
    if (!isObj(h)) throw new Error(`harnesses[${i}] must be an object`);
    if (typeof h.account !== "string" || !h.account) throw new Error(`harnesses[${i}] is missing "account"`);
    const identities = (Array.isArray(h.identities) ? h.identities : []).map((x, j): SourceIdentity => {
      if (!isObj(x) || typeof x.address !== "string" || !x.address) throw new Error(`harnesses[${i}].identities[${j}] is missing "address"`);
      const kind = KINDS.includes(x.kind as IdentityKind) ? x.kind as IdentityKind : "other";
      return { ...x, id: typeof x.id === "string" && x.id ? x.id : `${kind}:${x.address.toLowerCase()}`, kind, address: x.address, access: x.access === "read" || x.access === "read_write" ? x.access : "unknown", scope: scopeOf(x.scope) } as SourceIdentity;
    });
    return { ...h, account: h.account, name: typeof h.name === "string" ? h.name : h.account, provider: typeof h.provider === "string" ? h.provider : "other",
      status: HARNESS_STATUSES.includes(h.status as HarnessStatus) ? h.status as HarnessStatus : "unknown", identities } as SourceHarness;
  });
  return { version: 1, generated: typeof data.generated === "number" ? data.generated : 0, harnesses };
}

export type ScoutInboxRaw = { path: string; exists: boolean; content: string | null };
/** The host returns a JSON string (an object is accepted too). */
export function normalizeScoutInboxRaw(res: unknown): ScoutInboxRaw {
  const v = typeof res === "string" ? JSON.parse(res) as unknown : res;
  if (!isObj(v)) throw new Error("the host returned an unexpected result for a Scout file read");
  return { path: typeof v.path === "string" ? v.path : "", exists: v.exists === true, content: typeof v.content === "string" ? v.content : null };
}
const readViaDesktop = async (): Promise<ScoutInboxRaw> => normalizeScoutInboxRaw(await invoke<string>("scout_inbox_read"));

export type ScoutSourcesLoad =
  | { kind: "live"; file: ScoutSourcesFile; path: string }
  | { kind: "missing"; path: string }
  | { kind: "error"; path: string; message: string };
const readSourcesViaDesktop = async (): Promise<ScoutInboxRaw> => normalizeScoutInboxRaw(await invoke<string>("scout_sources_read"));

export async function loadScoutSourcesFile(opts: { read?: () => Promise<ScoutInboxRaw | string | unknown> } = {}): Promise<ScoutSourcesLoad> {
  if (!isTauri()) return { kind: "missing", path: "" };
  let path = "";
  try {
    const res = opts.read ? normalizeScoutInboxRaw(await opts.read()) : await readSourcesViaDesktop();
    path = res.path;
    if (!res.exists || res.content == null) return { kind: "missing", path };
    return { kind: "live", file: parseScoutSourcesFile(res.content), path };
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    console.error("scout-sources.load_failed", { path, message });
    return { kind: "error", path, message };
  }
}
