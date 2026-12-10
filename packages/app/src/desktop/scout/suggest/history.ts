/**
 * Suggested buckets, history signals: what the user did in Gmail itself (labelled, archived, replied, starred,
 * deleted) over the last 7 days. Read-only. The Rust side (`scout_history_signals` → host `google_history_signals`,
 * crates/core/src/google/history.rs) calls Gmail with the connected account's token and returns these records.
 * Failures are never an empty list: every failed source comes back in `errors` (and as a `[scout.suggest.history]` log).
 */
import type { ScoutState, Source } from "../types";

export type HistoryAction = "archived" | "replied" | "starred" | "deleted" | "read_only" | { label: string };

export interface HistorySignal {
  messageId: string;
  threadId: string;
  sourceId: string;
  /** Sender address, lowercase. */
  from: string;
  fromName?: string;
  fromDomain: string;
  subject: string;
  /** From the List-Id header when the message has one (newsletters, notifications). */
  listId?: string;
  /** ms epoch (Gmail internalDate). */
  receivedAt: number;
  actions: HistoryAction[];
}

export interface HistoryError { sourceId: string; account?: string; status?: number | null; reason: string }
export interface HistorySourceReport { sourceId: string; account: string; ok: boolean; count: number; scanned?: number; truncated?: boolean; error?: string; status?: number | null }
export interface HistoryResult {
  signals: HistorySignal[];
  /** One entry per source asked about. */
  sources: HistorySourceReport[];
  /** Everything that failed, ready to show: a source that could not be read is here, never silently empty. */
  errors: HistoryError[];
}

export type Invoker = <T>(command: string, args: Record<string, unknown>) => Promise<T>;

const defaultInvoke: Invoker = async (command, args) => {
  const { isTauri } = await import("@tauri-apps/api/core");
  const { invoke } = await import("@freddai/shared/agent/transport");
  if (!isTauri()) throw new Error("Reading Gmail history needs the Scout app.");
  return invoke(command, args);
};

/** Connected, running Gmail sources (the only ones history can be read for). */
/**
 * Gmail sources whose history Freddai can read itself: a Google account connected in Freddai. Mailboxes reached through a
 * connected service (`serviceId`, e.g. Composio) have no Freddai Google token, so they are left out here; their bucket
 * suggestions come from each inflow run instead (`suggestedBuckets` in the triage file).
 */
export const gmailSources = (sources: Source[]): Source[] => sources.filter(s => s.kind === "gmail" && !s.paused && !s.removed && !s.serviceId && !!s.account);
/** Gmail mailboxes that only a connected service reaches (no Freddai history for them). */
export const serviceGmailSources = (sources: Source[]): Source[] => sources.filter(s => s.kind === "gmail" && !s.paused && !s.removed && !!s.serviceId);

export interface CollectOptions {
  /** Test seam; defaults to the Tauri `invoke`. */
  invoke?: Invoker;
  /** Called once with a user-facing message when anything failed. */
  onError?: (message: string) => void;
}

/**
 * Fetches the last 7 days of Gmail history for every connected Gmail source. Takes the Scout state or just its sources.
 * `now` is accepted for symmetry with detection (the host clock decides the window; the 7-day cap is enforced there and again when mining).
 */
export async function collectHistorySignals(from: ScoutState | Source[], _now: number, opts: CollectOptions = {}): Promise<HistoryResult> {
  const all = Array.isArray(from) ? from : from.items.sources;
  const sample = !Array.isArray(from) && from.sample;
  const sources = gmailSources(all);
  if (sample || sources.length === 0) return { signals: [], sources: [], errors: [] };
  const fail = (reason: string): HistoryResult => {
    const errors = sources.map(s => ({ sourceId: s.id, account: s.account, status: null, reason }));
    console.error("[scout.suggest.history]", JSON.stringify({ event: "scout.suggest.history", ok: false, status: null, reason, sources: sources.map(s => s.id) }));
    opts.onError?.(`Could not read your Gmail history: ${reason}`);
    return { signals: [], sources: sources.map(s => ({ sourceId: s.id, account: s.account, ok: false, count: 0, error: reason })), errors };
  };
  try {
    const r = await (opts.invoke ?? defaultInvoke)<HistoryResult>("scout_history_signals", { sources: sources.map(s => ({ sourceId: s.id, account: s.account })), windowDays: 7 });
    const errors = r.errors ?? [];
    for (const e of errors) console.error("[scout.suggest.history]", JSON.stringify({ event: "scout.suggest.history", ok: false, source: e.sourceId, status: e.status ?? null, reason: e.reason }));
    if (errors.length) opts.onError?.(`Could not read Gmail history for ${errors.map(e => e.account ?? e.sourceId).join(", ")}: ${errors[0].reason}`);
    return { signals: r.signals ?? [], sources: r.sources ?? [], errors };
  } catch (e) {
    return fail(e instanceof Error ? e.message : String(e));
  }
}
