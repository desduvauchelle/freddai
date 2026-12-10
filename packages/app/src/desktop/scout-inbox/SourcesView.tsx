import { useEffect, useRef, useState, type MutableRefObject } from "react";
import { isTauri } from "@tauri-apps/api/core";
import { prepareTriagePrompt, hasReadableIdentity, loadBucketActivation, loadTriageBuckets, loadTriageInbox, preferredPullAccount, TRIAGE_FILE_NAME, lastAssistantText, readbackDiscovery, type ReadbackSession } from "./sources-model";
import type { ScoutSourcesFile, SourceHarness } from "./types";
import type { Workspace } from "../scout/types";

export interface SourcesViewProps {
  harnesses: SourceHarness[];
  /** Scout's own workspaces (scout-inbox.json), described to the triage agent. */
  workspaces: Workspace[];
  /** Resolves to the id of the discovery thread when known; it is stored on the harness. */
  onAskHarness?: (account: string) => Promise<string | void> | void;
  /** Threads the app already holds; asked harnesses are read back from them. */
  sessions?: ReadbackSession[];
  /** Asked discovery thread ids, so the host can load their transcripts. */
  onWatchThreads?: (ids: string[]) => void;
  onSaveSources?: (file: ScoutSourcesFile) => Promise<void>;
  /** Starts the triage prompt on that agent; resolves to the thread id when known. When absent Pull now is disabled. */
  onRunTriage?: (account: string, prompt: string) => Promise<string | void>;
  /** Full path of scout-inbox.json, written into the triage prompt. */
  filePath?: string;
  /** Reloads the Overview after a pull finished. */
  onPullFinished?: () => void;
  /** Pulls already finished and refreshed (survives the remount a refresh causes). */
  handledPulls?: MutableRefObject<Set<string>>;
  /** Lets the Overview header start a pull on a harness, and tells it which harnesses can pull. */
  pullApiRef?: MutableRefObject<((account: string) => Promise<void>) | null>;
  /** Lets the Inflow check ask when the newest pull finished and whether one is running. */
  pullStatusRef?: MutableRefObject<PullStatus | null>;
  /** A pull failed to start or its agent run failed; the message is shown loudly by the host. */
  onPullFailed?: (message: string) => void;
  /** Which host the bucket activation is read from; the companion passes its tunnel client. Defaults to the desktop host. */
  autoApi?: Parameters<typeof loadBucketActivation>[0];
  onPullTargets?: (targets: { account: string; name: string; provider: string }[]) => void;
  /** Called with the agents and the mailboxes they reach whenever they change. */
  onHarnessesChange?: (harnesses: SourceHarness[]) => void;
  /** Filled with a function that asks one agent again which mailboxes it can reach. It rejects with the reason when asking fails. */
  askApiRef?: MutableRefObject<((account: string) => Promise<void>) | null>;
}

export interface PullStatus {
  lastFinishedAt(): number | undefined;
  running(): boolean;
  /** Start time and host thread of the oldest unfinished pull (for the "still checking" state). */
  openPull?(): { startedAt: number; thread?: string } | undefined;
}
export const PULL_WINDOW_HOURS = 168;
/** A triage pull takes ~7 min (observed 403 s). One still open after this long is closed as an error so the Inflow chip cannot spin forever. */
export const PULL_GIVE_UP_MS = 30 * 60_000;
const SUMMARY_CHARS = 200;
const pullable = (h: SourceHarness) => h.identities.some(i => i.scope.mode !== "ignore");
const json = (h: SourceHarness[]) => JSON.stringify(h);

/** The discovery and pull engine behind Settings › Sources. It renders nothing: the visible Sources page is SourcesTab. */
export function SourcesView({ harnesses, workspaces, onAskHarness, onSaveSources, sessions, onWatchThreads, onRunTriage, filePath, onPullFinished, handledPulls, pullApiRef, onPullTargets, pullStatusRef, onPullFailed, autoApi, onHarnessesChange, askApiRef }: SourcesViewProps) {
  const [baseline, setBaseline] = useState(harnesses);
  const [draft, setDraft] = useState(harnesses);
  const [asking, setAsking] = useState<Set<string>>(new Set());
  const [pullingNow, setPullingNow] = useState<Set<string>>(new Set());
  const [pullErrors, setPullErrors] = useState<Record<string, string>>({});
  const localHandled = useRef(new Set<string>());
  const handled = handledPulls ?? localHandled;
  const [askErrors, setAskErrors] = useState<Record<string, string>>({});
  const dirty = json(draft) !== json(baseline);
  const dirtyRef = useRef(dirty);
  dirtyRef.current = dirty;
  const incoming = json(harnesses);
  useEffect(() => { if (!dirtyRef.current) { setBaseline(harnesses); setDraft(harnesses); } }, [incoming]); // eslint-disable-line react-hooks/exhaustive-deps
  const baselineRef = useRef(baseline);
  baselineRef.current = baseline;
  const attempted = useRef(new Set<string>());

  /** Applies a patch to baseline and draft, then persists the baseline (never other unsaved edits). */
  const commit = async (patches: Record<string, Partial<SourceHarness>>) => {
    if (!onSaveSources) return;
    const apply = (list: SourceHarness[]) => list.map(h => patches[h.account] ? { ...h, ...patches[h.account] } : h);
    const next = apply(baselineRef.current);
    baselineRef.current = next;
    setDraft(apply);
    try {
      await onSaveSources({ version: 1, generated: Date.now(), harnesses: next });
      setBaseline(next);
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      console.error("scout-sources.save_failed", { message });
      onPullFailed?.(`Could not save scout-sources.json: ${message}`);
    }
  };

  const openPull = (h: SourceHarness) => !!h.lastPull && !h.lastPull.finishedAt;
  const watched = [...baseline.filter(h => h.status === "asked" && h.thread).map(h => h.thread!), ...baseline.filter(h => openPull(h) && h.lastPull!.thread).map(h => h.lastPull!.thread!)];
  const watchedKey = watched.join(",");
  useEffect(() => { onWatchThreads?.(watchedKey ? watchedKey.split(",") : []); }, [watchedKey]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!onSaveSources || !sessions) return;
    const patches: Record<string, Partial<SourceHarness>> = {};
    for (const h of baseline) {
      if (h.status !== "asked" || !h.thread) continue;
      const r = readbackDiscovery(h, sessions.find(s => s.id === h.thread), workspaces);
      if (!r) continue;
      if (r.waiting) continue;
      const key = `${h.account}:${h.thread}:${r.patch.status}`;
      if (attempted.current.has(key)) continue;
      attempted.current.add(key);
      patches[h.account] = r.patch;
    }
    if (Object.keys(patches).length) void commit(patches);
  }, [baseline, sessions, workspaces]); // eslint-disable-line react-hooks/exhaustive-deps

  // While a pull is open, re-check every 30 s so a pull that can never finish is noticed even when no session update arrives.
  const hasOpenPull = baseline.some(openPull);
  const [clock, setClock] = useState(0);
  useEffect(() => {
    if (!hasOpenPull) return;
    const t = setInterval(() => setClock(c => c + 1), 30_000);
    return () => clearInterval(t);
  }, [hasOpenPull]);
  useEffect(() => {
    if (!onSaveSources) return;
    const patches: Record<string, Partial<SourceHarness>> = {};
    const finished: string[] = [];
    const problems: string[] = [];
    const t = Date.now();
    for (const h of baseline) {
      const lp = h.lastPull;
      if (!lp || lp.finishedAt) continue;
      const key = `${h.account}:${lp.startedAt}`;
      if (handled.current.has(key)) continue;
      const giveUp = (why: string) => {
        handled.current.add(key);
        patches[h.account] = { lastPull: { ...lp, finishedAt: t, result: "error" } };
        console.error("[scout.pull]", JSON.stringify({ event: "scout.pull.abandoned", account: h.account, thread: lp.thread, ageMs: t - lp.startedAt, why }));
        problems.push(`The inflow run on ${h.name} ${why}. Open Sources for details, then run the check again.`);
      };
      // Nothing can ever finish a pull that has no thread to read back.
      if (!lp.thread) { giveUp("has no thread to follow, so Scout cannot tell when it ends"); continue; }
      const session = sessions?.find(x => x.id === lp.thread);
      if (session?.status === "failed") {
        handled.current.add(key);
        patches[h.account] = { lastPull: { ...lp, finishedAt: t, result: "error" } };
        problems.push(`The inflow run failed on ${h.name}. Open the thread from Sources for details.`);
        continue;
      }
      if (session?.status === "done") {
        const text = lastAssistantText(session);
        if (!(session.transcriptLoaded === false && !text)) {
          handled.current.add(key);
          patches[h.account] = { lastPull: { ...lp, finishedAt: t, result: "ok", ...(text ? { summary: text.trim().slice(0, SUMMARY_CHARS) } : {}) } };
          finished.push(h.account);
          continue;
        }
      }
      if (t - lp.startedAt > PULL_GIVE_UP_MS) giveUp(`did not finish after ${Math.floor((t - lp.startedAt) / 60_000)} min (${session ? `thread status: ${session.status}` : "its thread is not in the thread list"})`);
    }
    if (Object.keys(patches).length) void commit(patches).then(() => { if (finished.length) onPullFinished?.(); if (problems.length) onPullFailed?.(problems.join(" ")); });
  }, [baseline, sessions, clock]); // eslint-disable-line react-hooks/exhaustive-deps

  const draftRef = useRef(draft);
  draftRef.current = draft;
  const pull = async (requested: string) => {
    const account = preferredPullAccount(draftRef.current, requested);
    if (account !== requested) console.info("scout-sources.pull_account", { requested, account, reason: "last successful pull used this account" });
    const h = draftRef.current.find(x => x.account === account);
    if (!onRunTriage || !h) {
      // Loud, not silent: the caller shows a spinner until a pull finishes or fails.
      const message = !onRunTriage ? "This build cannot run an inflow pull." : `No agent account "${account}" is set up in Scout settings › Sources, so the inflow pull did not start.`;
      console.error("[scout.pull]", JSON.stringify({ event: "scout.pull.not_started", account, reason: message }));
      onPullFailed?.(message);
      return;
    }
    setPullingNow(s => new Set(s).add(account));
    setPullErrors(e => { const { [account]: _gone, ...rest } = e; return rest; });
    try {
      // The user's buckets, their host activation and the services Gmail sources drive the triage.
      const [buckets, activation, inbox] = isTauri() ? await Promise.all([loadTriageBuckets(), loadBucketActivation(autoApi), loadTriageInbox()]) : [undefined, undefined, undefined];
      if (!hasReadableIdentity(h, inbox?.inactiveSources, inbox?.agentSources) && !inbox?.serviceSources.length) throw new Error(`${h.name} has no mailbox to read: use Add source in Sources to add a mailbox this agent can reach, or connect Gmail there.`);
      const { prompt, skillFailures } = await prepareTriagePrompt({ harness: h, workspaces, buckets, activation, knownItems: inbox?.knownItems, serviceSources: inbox?.serviceSources, agentSources: inbox?.agentSources, inactiveSources: inbox?.inactiveSources, windowHours: PULL_WINDOW_HOURS, filePath: filePath ?? TRIAGE_FILE_NAME });
      const thread = await onRunTriage(account, prompt);
      if (skillFailures.length) setPullErrors(errs => ({ ...errs, [account]: skillFailures.map(f => `Skill for bucket ${f.bucketName} could not be loaded: ${f.message}. That bucket was left out of this pull.`).join(" ") }));
      const patch: Partial<SourceHarness> = { lastPull: { startedAt: Date.now(), ...(typeof thread === "string" && thread ? { thread } : {}) } };
      if (onSaveSources) await commit({ [account]: patch }); else edit(account, x => ({ ...x, ...patch }));
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      console.error("scout-sources.pull_failed", { account, message });
      setPullErrors(errs => ({ ...errs, [account]: message }));
      onPullFailed?.(message);
    } finally { setPullingNow(s => { const n = new Set(s); n.delete(account); return n; }); }
  };
  if (pullApiRef) pullApiRef.current = pull;
  const pullingRef = useRef(pullingNow);
  pullingRef.current = pullingNow;
  const pullBaselineRef = useRef(baseline);
  pullBaselineRef.current = baseline;
  if (pullStatusRef) pullStatusRef.current = {
    lastFinishedAt: () => pullBaselineRef.current.reduce<number | undefined>((m, h) => { const f = h.lastPull?.finishedAt; return f !== undefined && (m === undefined || f > m) ? f : m; }, undefined),
    running: () => pullingRef.current.size > 0 || pullBaselineRef.current.some(openPull),
    openPull: () => {
      const open = pullBaselineRef.current.filter(openPull).map(h => h.lastPull!).sort((a, b) => (a.startedAt ?? 0) - (b.startedAt ?? 0))[0];
      return open && open.startedAt !== undefined ? { startedAt: open.startedAt, ...(open.thread ? { thread: open.thread } : {}) } : undefined;
    },
  };
  const targetsKey = JSON.stringify(draft.filter(pullable).map(h => [h.account, h.name, h.provider]));
  useEffect(() => { onPullTargets?.((JSON.parse(targetsKey) as string[][]).map(([account, name, provider]) => ({ account: account!, name: name!, provider: provider! }))); }, [targetsKey]); // eslint-disable-line react-hooks/exhaustive-deps

  const edit = (account: string, fn: (h: SourceHarness) => SourceHarness) => { setDraft(d => d.map(h => h.account === account ? fn(h) : h)); };

  const ask = async (account: string, rethrow = false) => {
    if (!onAskHarness) { if (rethrow) throw new Error("This build cannot ask an agent which mailboxes it can reach."); return; }
    setAsking(s => new Set(s).add(account));
    setAskErrors(e => { const { [account]: _gone, ...rest } = e; return rest; });
    try {
      const thread = await onAskHarness(account);
      const patch: Partial<SourceHarness> = { status: "asked", askedAt: Date.now(), error: undefined, ...(typeof thread === "string" && thread ? { thread } : {}) };
      attempted.current = new Set([...attempted.current].filter(k => !k.startsWith(`${account}:`)));
      if (onSaveSources) await commit({ [account]: patch }); else edit(account, h => ({ ...h, ...patch }));
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      console.error("scout-sources.ask_failed", { account, message });
      setAskErrors(errs => ({ ...errs, [account]: message }));
      if (rethrow) throw e;
    } finally { setAsking(s => { const n = new Set(s); n.delete(account); return n; }); }
  };

  if (askApiRef) askApiRef.current = account => ask(account, true);
  const baselineJson = json(baseline);
  useEffect(() => { onHarnessesChange?.(baselineRef.current); }, [baselineJson]); // eslint-disable-line react-hooks/exhaustive-deps

  return null;
}
