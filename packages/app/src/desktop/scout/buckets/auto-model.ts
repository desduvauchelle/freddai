/** Host automation state for the Buckets screens: types, labels, and the pre-check for what Automatic would refuse. */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { scoutAutoApi, type AutoBucketState, type AutoMode, type ScoutAutoApi } from "../auto-api";
import type { Bucket, Source } from "../types";
import { sourceDisplayName } from "../source-display";
import { HostRetryCancelled, useReloadOnResume, withHostRetry } from "../host-retry";

export type AutoResult = { ok: true; text: string } | { ok: false; message: string };

/** What the Buckets screens need from the host. Undefined (no `auto` prop) means the host is not involved (sample data, browser). */
export interface ScoutAuto {
  loaded: boolean;
  /** Why the host could not be reached or refused; shown, never swallowed. */
  error?: string;
  /** The host is briefly unavailable and the state read is being retried; `error` stays empty meanwhile. */
  retrying?: boolean;
  buckets: Record<string, AutoBucketState>;
  /** Loaded without error: Baby monitor/Automatic/Draft can be requested. */
  canActivate: boolean;
  refresh(): Promise<void>;
  /** Re-fetches state, passes the bucket's current_revision, refreshes again, and only reports success after the host saved. */
  activate(bucketId: string, mode: AutoMode): Promise<AutoResult>;
  pause(bucketId: string, paused: boolean): Promise<AutoResult>;
}

export const MODE_LABEL: Record<AutoMode, string> = { draft: "Draft", training: "Baby monitor", automatic: "Automatic" };
export const msg = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** A bucket is "on" when the host runs it as Baby monitor or Automatic. */
export const isOnMode = (m: AutoMode | undefined): boolean => m === "training" || m === "automatic";

/** The host's reason Automatic would be refused, or undefined. Uses what the host returned for an activated bucket plus the pre-check below. */
export function automaticReason(row: AutoBucketState | undefined, pre: string[]): string | undefined {
  if (row?.enforcement === "advisory") return row.warnings[0] ?? "The agent cannot be restricted, so Automatic would only be advisory.";
  return pre[0];
}

export const SUPPORTED_STEPS = new Set(["read_thread", "match_issue", "label", "archive", "delete", "draft_reply", "send", "forward", "snooze", "log", "notify", "use_skill", "unsubscribe", "create_task", "update_note", "feed"]);
/** Steps that need the email's own mail connector: a Gmail account read through an agent (no `serviceId`) cannot do them. */
const CONNECTOR_STEPS: Readonly<Record<string, string>> = {
  read_thread: "so Scout cannot read its thread itself",
  send: "so Scout cannot send mail from it",
  forward: "so Scout cannot forward mail from it",
};
/**
 * Why a step kind cannot run for this bucket, or undefined. `sources` are the bucket's sources.
 * Mirrors the rule documented in step-info.ts; the host is the authority (it has no pre-check field the frontend can read before a proposal exists).
 */
export function stepUnavailable(kind: string, sources: readonly Source[]): string | undefined {
  const why = CONNECTOR_STEPS[kind];
  if (!why) return undefined;
  const hit = sources.filter(x => x.kind === "gmail" && !x.serviceId);
  if (hit.length) return `Not available for ${hit.map(x => sourceDisplayName(x)).join(" and ")}: ${hit.length > 1 ? "these Gmail accounts are" : "this Gmail account is"} read through an agent, not a connected mail service, ${why}`;
  return undefined;
}
const ENFORCED_SOURCES = new Set(["gmail", "calendar"]);
/** Exact text of the host's warning (scout_sync.rs `CLASSIFIER_OFF_WARNING`) for a bucket with no rules while no Scout model is set; the strip shows a "Scout model" button next to it. */
export const CLASSIFIER_OFF_WARNING = "This bucket has no rules, so it needs a Scout model to recognise mail. None is set: open Settings › Scout › Scout model.";

/** Mirror of the host's `assess`: why Automatic would be refused for this bucket (the host stays the authority). */
export function automaticBlockers(b: Bucket, sources: Source[]): string[] {
  const out: string[] = [];
  if (b.sourceIds.length === 0) out.push("This bucket has no sources.");
  for (const sid of b.sourceIds) {
    const s = sources.find(x => x.id === sid);
    if (!s) out.push(`Source ${sid} is not configured.`);
    else if (!ENFORCED_SOURCES.has(s.kind)) out.push(`Source ${sourceDisplayName(s)} has no Scout adapter, so its writes cannot be enforced.`);
  }
  for (const st of b.steps) if (st.enabled !== false && !SUPPORTED_STEPS.has(st.kind)) out.push(`Step "${st.label}" has no Scout-owned tool and cannot be run automatically.`);
  return out;
}

/**
 * Why a bucket's mode cannot be changed from outside the bucket editor (the Inflow mode group), with the same gates the editor's mode control (ActivationStrip) applies:
 * `all` blocks every segment (sample data, host unavailable, pending suggestion); `automatic` additionally blocks only Automatic (`automaticReason`). Undefined = allowed.
 */
export function bucketModeBlocks(opts: { bucket: Bucket; sources: Source[]; auto: ScoutAuto | undefined; sample?: boolean }): { all?: string; automatic?: string } {
  const { bucket, sources, auto, sample } = opts;
  if (sample) return { all: "Sample data: switching a bucket's mode needs your real Scout files." };
  if (!auto) return { all: "Switching a bucket's mode needs the Scout app and its host." };
  if (auto.error) return { all: `Automation is unavailable: ${auto.error}` };
  if (!auto.loaded) return { all: "Checking the host\u2026" };
  if (!auto.canActivate) return { all: "Automation is unavailable right now." };
  if (bucket.suggested) return { all: "Approve this suggestion to choose how it runs." };
  const reason = automaticReason(auto.buckets[bucket.id], automaticBlockers(bucket, sources));
  return reason ? { automatic: `Automatic is unavailable: ${reason}` } : {};
}

/** Loads `scout_auto_state` and exposes activation. `enabled` false (sample data, browser) returns undefined and never calls the host. */
export function useScoutAuto(opts: { enabled: boolean; api?: ScoutAutoApi; onModeApplied?(bucketId: string, mode: AutoMode): void; /** Agent account and Freddai project passed to the host when it has none stored for the bucket (needed for enforced restrictions). */ context?: { account?: string; project?: string } }): ScoutAuto | undefined {
  const api = opts.api ?? scoutAutoApi;
  const [buckets, setBuckets] = useState<Record<string, AutoBucketState>>({});
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const [retrying, setRetrying] = useState(false);
  const alive = useRef(true);
  const run = useRef<AbortController | undefined>(undefined);
  useEffect(() => { alive.current = true; return () => { alive.current = false; run.current?.abort(); }; }, []);
  const applied = useRef(opts.onModeApplied);
  applied.current = opts.onModeApplied;
  const context = useRef(opts.context);
  context.current = opts.context;

  const fetchState = useCallback(async (opts: { retry?: boolean } = {}): Promise<Record<string, AutoBucketState>> => {
    run.current?.abort();
    const ctl = new AbortController();
    run.current = ctl;
    try {
      const st = opts.retry
        ? await withHostRetry("scout_auto_state", () => api.state(), { signal: ctl.signal, onRetrying: () => { if (alive.current) setRetrying(true); } })
        : await api.state();
      const map = Object.fromEntries(st.buckets.map(b => [b.bucket_id, b]));
      if (!alive.current || ctl.signal.aborted) return map;
      setBuckets(map); setLoaded(true); setError(undefined); setRetrying(false);
      return map;
    } catch (e) {
      if (e instanceof HostRetryCancelled) throw e;
      const m = msg(e);
      console.error("scout-auto.state_failed", { message: m });
      if (alive.current && !ctl.signal.aborted) { setError(m); setLoaded(true); setRetrying(false); }
      throw e;
    }
  }, [api]);
  const refresh = useCallback(async () => { try { await fetchState({ retry: true }); } catch { /* recorded in `error` */ } }, [fetchState]);
  useReloadOnResume(!!error, () => { void refresh(); });

  useEffect(() => { if (opts.enabled) void refresh(); }, [opts.enabled, refresh]);
  // A failed read (typically the host restarting to apply an update) is retried with backoff: 2 s, 5 s, 15 s, then every 60 s
  // while the error stays. The error stays visible meanwhile; it clears on the first successful read.
  const attempt = useRef(0);
  useEffect(() => {
    if (!opts.enabled || !error) { attempt.current = 0; return; }
    const delays = [2_000, 5_000, 15_000];
    const wait = delays[attempt.current] ?? 60_000;
    attempt.current += 1;
    const t = setTimeout(() => void refresh(), wait);
    return () => clearTimeout(t);
  }, [opts.enabled, error, refresh]);

  const activate = useCallback(async (bucketId: string, mode: AutoMode): Promise<AutoResult> => {
    try {
      const fresh = await fetchState();
      const row = fresh[bucketId];
      if (!row) return { ok: false, message: "The host does not have this bucket yet. Save it first." };
      const act = await api.activate({ bucket_id: bucketId, mode, revision: row.current_revision, ...((row.account || context.current?.account) ? { account: row.account || context.current?.account } : {}), ...((row.project || context.current?.project) ? { project: row.project || context.current?.project } : {}) });
      const done = act.mode;
      applied.current?.(bucketId, done);
      await refresh();
      return { ok: true, text: done === "draft" ? "Back to draft" : `Rule set · ${MODE_LABEL[done]}` };
    } catch (e) {
      console.error("scout-auto.activate_failed", { bucketId, mode, message: msg(e) });
      await refresh();
      return { ok: false, message: msg(e) };
    }
  }, [api, fetchState, refresh]);

  const pause = useCallback(async (bucketId: string, paused: boolean): Promise<AutoResult> => {
    try {
      await api.pause(bucketId, paused);
      await refresh();
      return { ok: true, text: paused ? "Paused" : "Resumed" };
    } catch (e) {
      console.error("scout-auto.pause_failed", { bucketId, paused, message: msg(e) });
      await refresh();
      return { ok: false, message: msg(e) };
    }
  }, [api, refresh]);

  // One object per content: ScoutApp re-renders on every host push and hands this to the memoised Inflow inbox.
  const canActivate = loaded && !error;
  const value = useMemo<ScoutAuto>(() => ({ loaded, error, retrying, buckets, canActivate, refresh, activate, pause }), [loaded, error, retrying, buckets, canActivate, refresh, activate, pause]);
  return opts.enabled ? value : undefined;
}
