import { useCallback, useContext, useEffect, useMemo, useReducer, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { Loader2, MessageSquare } from "lucide-react";
import type { Decision, InflowCheck as InflowCheckData, ItemPanelContext, ScoutState, ScoutView, Source } from "./types";
import { normalizeView } from "./types";
import type { ScoutSourcesFile } from "../scout-inbox/types";
import type { ReadbackSession } from "../scout-inbox/sources-model";
import type { BucketScheduleLike } from "../../scoutBucketThreads";
import { ConversationsView } from "./conversations/ConversationsView";
import { ActivityView } from "./activity/ActivityView";
import { FeedView } from "./feed/FeedView";
import { FeedMailPanel } from "./feed/FeedMailPanel";
import { ErrorBoundary, ErrorBoundaryButton } from "../ErrorBoundary";
import { reportUiError } from "../ui-error";
import { hostFeedApi } from "./feed/feed-api";
import { useFeedUnread } from "./feed/use-feed-unread";
import { sampleFeed } from "./feed/feed-fixtures";
import type { FeedEntry } from "./feed/feed-model";
import { conversationRows, type ConversationSession } from "./conversations/conversations-model";
import { loadScoutState, saveBuckets, saveChecks, saveItems, saveSourcePrefs } from "./store";
import { reduce, type ScoutAction } from "./scout-reducer";
import { collectHistorySignals, runSuggestionDetection, serviceGmailSources } from "./suggest/detect";
import { useScoutToasts } from "./toasts";
import { suggestLastRunAt, type SuggestOutcome } from "./suggest-settings";
import { ItemThreadPanel } from "./item/ItemThreadPanel";
import { runAgentSuggestions } from "./suggest/agent";
import { checkGroups, queueOf, unbucketedEmails } from "./inflow/inflow-model";
import { scoutSyncNow, SYNC_INTERVAL_MS, type SyncUi } from "./inflow/sync";
import { SourcesPane } from "../scout-inbox/SourcesPane";
import type { SourceHarness } from "../scout-inbox/types";
import { Overview } from "./overview/Overview";
import { HeaderIconButton, ScoutTopBar, type ScoutTopBarView } from "./overview/ScoutTopBar";
import { TitlebarSlotContext } from "../titlebar-slot";
import { InflowInbox } from "./inflow/InflowInbox";
import { InflowSyncChip } from "./inflow/InflowCheckingChip";
import { CreateBucketDrawer } from "./inflow/CreateBucketDrawer";
import { AllClear } from "./inflow/AllClear";
import { bucketCoversSource, currentSince, multiInboxError, pipelineCounts } from "./model";
import { currentCheck, lastFinishedCheck, overviewItems, toCheckCount } from "./overview/overview-model";
import { InboxFilter, InboxScopeProvider, useInboxFilterState } from "./InboxFilter";
import { inboxMatchesBucket, needYouCounts } from "./inbox-filter";
import { errorText } from "./proposals/proposals-model";
import { SourcesTab } from "./sources/SourcesTab";
import { tauriConnectorsApi, type ConnectorsApi } from "./sources/connectors-client";
import { RulesPage } from "./rules/RulesPage";
import { ScoutModelPickerContext } from "./rules/ModelListField";
import type { Account } from "../types";
import type { ModelConfiguration } from "../model-levels";
import { codeFor, fromItemDraft } from "./buckets/editor-model";
import { deleteBucketFlow } from "./rules/rules-model";
import { runAutoNotePasses } from "./rules/auto-note-pass";
import { mailAccountOf } from "./rules/run-bucket";
import { scoutAutoApi } from "./auto-api";
import { fixtureProposals } from "./fixture-proposals";
import { useProposals, type ProposalsApi } from "./proposals/useProposals";
import { useScoutAuto } from "./buckets/auto-model";
import { RulesChat } from "./rules/RulesChat";
import { ScoutChatResizer } from "./ScoutChatResizer";
import { clampScoutChatWidth, readScoutChatWidth, scoutChatCssWidth, SCOUT_CHAT_OVERLAY_BELOW, writeScoutChatWidth } from "../scoutChatWidth";
import { NoteThreadPanel } from "./notes/NoteThreadPanel";
import { tauriNotesApi, useScoutNotes } from "./notes/notes-api";
import { isTauri } from "@tauri-apps/api/core";
import { pickScoutModel } from "./pick-scout-model";
import { OpenRouterSettings } from "./OpenRouterSettings";
import { LocalModelSettings } from "./LocalModelSettings";
import { useScoutNotifications } from "./notify/useScoutNotifications";
import { useBucketNotify } from "./notify/useBucketNotify";
import type { ScoutNotifyTarget } from "./notify/derive-scout-notifications";
import { ImportFromScout } from "./ImportFromScout";
import { tauriImportApi, type ScoutImportApi } from "./import-api";
import { NoAgentAccountError } from "./sources/add-source-model";
import { scoutProjects, scoutWorkspaces, type FreddaiProjectInput, type FreddaiWorkspaceInput } from "./assignment";
import "../scout-inbox/scout-inbox.css";
import "./sources/sources.css";
import "./scout-shell.css";
/** Wait after a bucket save or mode change before the follow-up sync, so a burst of edits runs one. */
const BUCKET_SYNC_DELAY_MS = 1500;

/** How long "Find new suggestions" waits for the agent thread. */
const SUGGEST_AGENT_TIMEOUT_MS = 15 * 60_000;
const SUGGEST_AGENT_POLL_MS = 1500;

/** A function with one identity for the life of the component that always calls the latest closure passed in (so memoised children keep bailing out while the handler still sees current state). */
function useLatestFn<A extends unknown[], R>(fn: (...args: A) => R): (...args: A) => R {
  const ref = useRef(fn);
  ref.current = fn;
  return useCallback((...args: A) => ref.current(...args), []);
}

export interface ScoutAppProps {
  onOpenThread?: (id: string) => void;
  accounts?: { id: string; name: string; provider: string; color?: string }[];
  /** Full agent accounts, the model picker of a skill step needs them (usage rings, providers). Absent = no model picker. */
  agentAccounts?: Account[];
  /** Saved Smart/Normal/Fast mapping from preferences. */
  modelConfiguration?: ModelConfiguration;
  native?: boolean;
  onSaveSources?: (file: ScoutSourcesFile) => Promise<void>;
  onAskHarness?: (account: string) => Promise<string | void> | void;
  onRunTriage?: (account: string, prompt: string, model?: string) => Promise<string | void>;
  /** Host sessions. The extra fields are what the Conversations view lists; without `sessions` that view is not offered. */
  sessions?: (ReadbackSession & Partial<ConversationSession>)[];
  /** Host schedules: those whose prompt runs a Scout bucket skill make their threads show in the Automation threads view. */
  schedules?: BucketScheduleLike[];
  onWatchThreads?: (ids: string[]) => void;
  initialView?: ScoutView;
  /** Rendered inside Settings: no top bar and no inner tabs, only the section named by `settingsSection`. */
  settingsOnly?: boolean;
  /** Which Settings page to show when `settingsOnly` is set. Default "sources". */
  settingsSection?: "sources" | "models";
  onOpenWorkspace?: () => void;
  /**
   * Freddai's workspaces (from preferences, in the user's order) and projects (without commander or manager projects and Scout's hidden workspace project).
   * Scout has no workspaces of its own: these are what inboxes are assigned to. Absent (tests, the browser): inboxes cannot be assigned.
   */
  workspaces?: FreddaiWorkspaceInput[];
  projects?: FreddaiProjectInput[];
  /** Opens Freddai's Settings > Workspaces. */
  onManageWorkspaces?: () => void;
  /** Opens a Freddai settings page named in a Scout warning: agent accounts, connected accounts (Google, services) or Scout's model settings. */
  onOpenSettings?: (page: "accounts" | "google" | "scoutmodel") => void;
  /** Bring the Scout page on screen. Called when a notification's Open button is used while another page of the host is showing. */
  onReveal?: () => void;
  intakeActive?: boolean;
  onIntakeFinish?: () => void;
  /** Bumped by the host (Window > Show Dashboard) to close every full-window overlay Scout owns: the open item, the Feed email, an open note and the bucket drawer. */
  dismissSignal?: number;
  /** Host automation client; tests inject a mock. Defaults to the desktop `scout_auto_*` commands. */
  autoApi?: ProposalsApi;
  /** Connected-services client for the Sources tab; tests and fixtures inject a fake. Defaults to the desktop `connectors_*` commands. */
  connectorsApi?: ConnectorsApi;
  /** Client for "Import from the Scout app"; tests and fixtures inject a fake. Defaults to the desktop `scout_import_*` commands; none outside the desktop app. */
  importApi?: ScoutImportApi;
  /** When given, used instead of loading from disk. */
  state?: ScoutState;
  now?: number;
  /** The item thread panel is built elsewhere; the shell only hosts it. */
  renderItemPanel?: (ctx: ItemPanelContext, close: () => void) => ReactNode;
}

/** The shell's own views: the stored `ScoutView` kinds plus the Activity page. */
type AppView = ScoutView | { kind: "activity" };

export function ScoutApp(props: ScoutAppProps) {
  const [rawState, dispatchRaw] = useReducer(reduce, props.state as ScoutState);
  // Scout's workspace list is a view of Freddai's: same ids, names and colours. The raw state (what is saved) still holds any Scout-only workspace
  // an older file referenced; sources pointing at one show as "Not assigned" and are written back untouched.
  const freddaiWorkspaces = useMemo(() => (props.workspaces ? scoutWorkspaces(props.workspaces) : undefined), [props.workspaces]);
  const assignProjects = useMemo(() => (props.workspaces && props.projects ? scoutProjects(props.projects, props.workspaces) : props.workspaces ? [] : undefined), [props.workspaces, props.projects]);
  const state = useMemo(() => (rawState && freddaiWorkspaces && !rawState.sample ? { ...rawState, items: { ...rawState.items, workspaces: freddaiWorkspaces } } : rawState), [rawState, freddaiWorkspaces]);
  const [ready, setReady] = useState(!!props.state);
  const [error, setError] = useState<string | undefined>();
  const [saveError, setSaveError] = useState<string | undefined>();
  const saveErrors = useRef<Record<string, string>>({});
  const [viewState, setView] = useState<AppView>(() => normalizeView(props.initialView) ?? { kind: "overview" });
  /** In Settings the section comes from the prop (the nav entries), never from local navigation. */
  const view: AppView = props.settingsOnly ? { kind: props.settingsSection ?? "sources" } : viewState;
  const [chatOpen, setChatOpen] = useState(false);
  const [chatStarted, setChatStarted] = useState(false);
  const [creatingBucket, setCreatingBucket] = useState<string>();
  /** The latest mail sync (`scout_sync_now`): running, finished (per-source results) or failed. Undefined until the first one starts. */
  const [sync, setSync] = useState<SyncUi | undefined>();
  /** When the failed sync happened (a failed `SyncUi` carries no time); the Activity page shows it. */
  const [syncFailedAt, setSyncFailedAt] = useState<number | undefined>();
  const syncRunning = useRef(false);
  const [panel, setPanel] = useState<ItemPanelContext | undefined>();
  /** A Feed post whose inbox item is gone (archived): the raw Gmail thread opens in its own panel. */
  const [feedMail, setFeedMail] = useState<FeedEntry | undefined>();
  const [startedAt] = useState(() => Date.now());
  const now = props.now ?? startedAt;
  const nowRef = useRef(now);
  nowRef.current = props.now ?? Date.now();
  const persisted = useRef<ScoutState | undefined>(props.state);

  const replace = useCallback((s: ScoutState) => { persisted.current = s; dispatchRaw({ type: "replace", state: s }); setReady(true); }, []);
  const dispatch = useCallback((a: ScoutAction) => dispatchRaw(a), []);
  // Host automation (mode, activation). Never used with sample data or outside the app; `enabled` in the file follows the host's mode.
  const hostAutoApi = scoutAutoApi;
  const auto = useScoutAuto({
    api: hostAutoApi,
    enabled: ready && !!state && !state.sample && isTauri(),
    // The agent account the triage runs with. Absent when none exists: the host then warns, loudly.
    context: { account: props.accounts?.[0]?.id },
    onModeApplied: (id, mode) => {
      const enabled = mode !== "draft";
      if (state.buckets.buckets.find(b => b.id === id)?.enabled !== enabled) {
        dispatchRaw({ type: "bucket_patch", id, patch: { enabled }, at: nowRef.current });
      }
      // A bucket turned on or changed mode: sync soon so mail already owned by it gets its proposals (the host's backfill) without waiting for the timer.
      syncSoonForBuckets("mode_applied");
    },
  });
  // The host lists a bucket only once scout-buckets.json holds it: re-read the modes after every buckets save, or a new bucket shows "Mode unknown".
  const autoRef = useRef(auto);
  autoRef.current = auto;
  const pendingPersist = useRef<((err: string | undefined) => void) | null>(null);
  /** Rules page saves waiting for scout-buckets.json to hit disk. */
  const rulesWaiters = useRef<((err: string | undefined) => void)[]>([]);

  useEffect(() => { if (props.state && props.state !== persisted.current) replace(props.state); }, [props.state, replace]);
  const reload = useCallback(() => {
    loadScoutState().then(replace, e => setError(e instanceof Error ? e.message : String(e)));
  }, [replace]);
  useEffect(() => { if (!props.state) reload(); }, [props.state, reload]);
  const { notify, host: toastHost } = useScoutToasts();
  const toastError = useCallback((title: string, body: string) => notify({ error: true, title, body }), [notify]);
  /**
   * Looks for suggested buckets. Runs only when the user clicks "Find suggestions" (Rules page): there is no schedule and no automatic trigger.
   * The last-run time is saved with the buckets file. Failures are loud (console.error, error toast via the Rules page).
   * Gmail history is fetched first (`collectHistorySignals`); a source that cannot be read gets a toast naming the account and reason,
   * and detection still runs on the sources that worked.
   */
  const [suggestionJobs, setSuggestionJobs] = useState(0);
  const detectSuggestions = useCallback(async (s: ScoutState): Promise<SuggestOutcome> => {
    setSuggestionJobs(n => n + 1);
    try {
      const history = await collectHistorySignals(s, nowRef.current);
      const failed = history.errors.map(e => `${e.account ?? e.sourceId}: ${e.reason}`);
      if (failed.length) {
        const ok = history.sources.filter(x => x.ok).length;
        const body = `${failed.join("; ")}. ${ok ? "Suggestions use the sources that worked." : "Suggestions use Scout's own items only."}`;
        toastError("Could not read Gmail history", body);
      }
      let message: string | undefined;
      const r = runSuggestionDetection({
        state: s, now: nowRef.current, force: true, signals: history.signals,
        onError: m => { message = m; },
      });
      if (!r.ran) return r.reason === "failed" ? { kind: "error", message: message ?? r.error } : { kind: "skipped" };
      dispatchRaw({ type: "suggest_settings", patch: { suggestLastRunAt: nowRef.current } });
      if (r.buckets.length) dispatchRaw({ type: "suggestions_add", buckets: r.buckets });
      const viaService = serviceGmailSources(s.items.sources);
      const note = viaService.length
        ? `${viaService.map(x => x.account).join(", ")} ${viaService.length === 1 ? "is" : "are"} read through a connected service, so there is no Gmail history to mine; bucket suggestions for ${viaService.length === 1 ? "it" : "them"} come from each inflow run and show on the Overview.`
        : undefined;
      return { kind: "done", count: r.buckets.length, ...(note ? { note } : {}) };
    } finally {
      setSuggestionJobs(n => n - 1);
    }
  }, [toastError]);
  const stateRef = useRef(state);
  stateRef.current = state;
  const findSuggestions = useCallback((): Promise<SuggestOutcome> => detectSuggestions(stateRef.current), [detectSuggestions]);
  const sessionsRef = useRef(props.sessions);
  sessionsRef.current = props.sessions;
  /** Resolves when the agent thread is done; rejects on failure or after SUGGEST_AGENT_TIMEOUT_MS. Polls the host sessions the Sources pane also reads. */
  const waitForThread = useCallback((thread: string): Promise<void> => new Promise((resolve, reject) => {
    props.onWatchThreads?.([thread]);
    const started = Date.now();
    const tick = () => {
      const session = sessionsRef.current?.find(x => x.id === thread);
      if (session?.status === "failed") return reject(new Error("The Scout agent run failed. Open its thread for details."));
      if (session?.status === "done") return resolve();
      if (Date.now() - started > SUGGEST_AGENT_TIMEOUT_MS) return reject(new Error("The Scout agent run did not finish in time."));
      setTimeout(tick, SUGGEST_AGENT_POLL_MS);
    };
    tick();
  }), [props.onWatchThreads]);
  /**
   * Overview "Find new suggestions": the Scout agent (the restricted Scout triage launcher) looks at the emails no bucket owns
   * and proposes suggested buckets (suggest/agent.ts). Count = suggestions that were not there before the run. Failures are loud
   * (error toast + named console.error); nothing falls back to the local miner.
   */
  const suggestWithAgent = useCallback(async (s: ScoutState): Promise<SuggestOutcome> => {
    const emails = unbucketedEmails(s);
    const n = emails.length;
    const fail = (message: string, e?: unknown, needsAccount = false): SuggestOutcome => {
      console.error("[scout.suggest]", JSON.stringify({ event: "scout.suggest.find_new_failed", scope: "no_bucket", emails: n, message }), ...(e ? [e] : []));
      const open = props.onOpenSettings;
      notify({ error: true, title: "Could not find suggestions", body: message, ...(needsAccount && open ? { action: { label: "Open Accounts", onClick: () => open("accounts") } } : {}) });
      return { kind: "error", message };
    };
    const choice = pickScoutModel(s.buckets.settings, props.accounts);
    if ("error" in choice) return fail(choice.error, undefined, true);
    const { account, model } = choice;
    if (!props.onRunTriage) return fail("This build cannot run the Scout agent.");
    if (!account) return fail(new NoAgentAccountError().message, undefined, true);
    setSuggestionJobs(n => n + 1);
    try {
      const { state: next, added } = await runAgentSuggestions({
        state: s, emails, now: nowRef.current,
        run: prompt => model ? props.onRunTriage!(account.id, prompt, model) : props.onRunTriage!(account.id, prompt), waitForThread, reload: loadScoutState,
      });
      replace(next);
      console.info("[scout.suggest]", JSON.stringify({ event: "scout.suggest.find_new_done", scope: "no_bucket", emails: n, created: added.length }));
      notify({ title: added.length ? `Found ${added.length} new ${added.length === 1 ? "suggestion" : "suggestions"}` : `No new patterns in ${n} ${n === 1 ? "email" : "emails"}`, body: "" });
      return { kind: "done", count: added.length };
    } catch (e) {
      return fail(e instanceof Error ? e.message : String(e), e);
    } finally {
      setSuggestionJobs(n => n - 1);
    }
  }, [props.accounts, props.onRunTriage, waitForThread, replace, toastError, notify]);
  const findNewSuggestions = useCallback(() => suggestWithAgent(stateRef.current), [suggestWithAgent]);
  // Host proposals are fetched by useProposals (declared below); a finished sync and an opened Inflow check must see the fresh list.
  const proposalsRef = useRef<{ reload: () => Promise<void> } | null>(null);
  const [openNoteId, setOpenNoteId] = useState<string | undefined>();
  const notes = useScoutNotes({ enabled: ready && !!state && !state.sample });
  const notesRef = useRef(notes);
  notesRef.current = notes;
  // The user is looking at the open note: mark it read when it opens and whenever it reloads with a newer updatedAt.
  // Keyed on updatedAt (not on the note object) so a failed mark-read, which rolls back, does not retry in a loop.
  const openNoteUpdatedAt = openNoteId ? notes.notes.find(n => n.id === openNoteId)?.updatedAt : undefined;
  useEffect(() => {
    if (!openNoteId || openNoteUpdatedAt === undefined) return;
    void notesRef.current.markRead(openNoteId);
  }, [openNoteId, openNoteUpdatedAt]);
  /** After a sync: reload what the host wrote (scout-inbox.json, proposals, notes). A failed reload is shown, never swallowed. */
  const reloadAfterSync = useCallback(async (): Promise<ScoutState | undefined> => {
    try {
      const loaded = await loadScoutState();
      replace(loaded);
      void proposalsRef.current?.reload();
      void notesRef.current.reload();
      return loaded;
    } catch (e) {
      console.error("[scout-sync]", JSON.stringify({ event: "reload_failed", message: errorText(e) }));
      setError(e instanceof Error ? e.message : String(e));
      return undefined;
    }
  }, [replace]);
  /**
   * Automatic "Keep a note updated" pass for the emails a sync just brought in (rules/auto-note-pass.ts). Fire and forget:
   * it can take minutes, so it never holds the sync chip. Updated notes notify, failures toast; unchanged or no targets stay silent; a Baby monitor proposal waits in to-check.
   */
  const runAutoNotes = useCallback((loaded: ScoutState) => {
    void runAutoNotePasses({ api: hostAutoApi, buckets: loaded.buckets.buckets, items: loaded.items.items, accountFor: it => mailAccountOf(it, loaded.items.sources) })
      .then(results => {
        if (!results.length) return;
        void notesRef.current.reload();
        // Baby monitor: a pass files (or refreshes) a pending note proposal. Reload the list so it shows up in to-check; the notification layer announces a new proposal id once.
        if (results.some(r => r.awaitingApproval)) void proposalsRef.current?.reload();
        for (const r of results) {
          if (r.error) toastError(`Note "${r.title}" was not updated`, r.error);
          else if (r.awaitingApproval) continue;
          else if (r.changed) notify({ title: `Note "${r.title}" updated`, body: r.summary ?? "" });
        }
      })
      .catch(e => { console.error("scout-auto-note.round_failed", { message: errorText(e) }); toastError("Notes were not updated automatically", errorText(e)); });
  }, [notify, toastError]);
  /**
   * One incremental mail sync through the host (`scout_sync_now`): fetch new mail, match buckets deterministically, propose or execute.
   * One at a time: a call while one is running is skipped (logged). Per-source errors and a failed command both show in the chip with Retry.
   */
  const runSync = useCallback(async (reason: string): Promise<void> => {
    if (syncRunning.current) { console.info("[scout-sync]", JSON.stringify({ event: "skip_already_running", reason })); return; }
    syncRunning.current = true;
    setSync({ phase: "syncing" });
    console.info("[scout-sync]", JSON.stringify({ event: "start", reason }));
    try {
      const result = await scoutSyncNow();
      const failed = result.sources.filter(x => x.error);
      console.info("[scout-sync]", JSON.stringify({ event: "done", reason, syncedAt: result.syncedAt, sources: result.sources.length, failed: failed.length, matched: result.matched, proposed: result.proposed, executed: result.executed, needsAgent: result.needsAgent }));
      for (const f of failed) console.error("[scout-sync]", JSON.stringify({ event: "source_failed", sourceId: f.sourceId, error: f.error }));
      for (const e of result.errors ?? []) console.error("[scout-sync]", JSON.stringify({ event: "host_error", error: e }));
      setSync({ phase: "done", result });
      const cl = result.classifier;
      if (cl) {
        console.info("[scout-sync]", JSON.stringify({ event: "classifier", ...cl }));
        if (cl.error) { console.error("[scout-sync]", JSON.stringify({ event: "classifier_failed", model: cl.model, error: cl.error })); }
        else if (cl.assigned > 0) notify({ title: `Sorted ${cl.assigned} ${cl.assigned === 1 ? "email" : "emails"} into buckets${cl.snippetOnly && cl.snippetOnly > 0 ? ` (${cl.snippetOnly} judged from the preview only)` : ""}`, body: "" });
      }
      const loaded = await reloadAfterSync();
      // Note passes start on the host (`scout_notes_run_pass`).
      if (loaded && !loaded.sample) runAutoNotes(loaded);
    } catch (e) {
      const message = errorText(e);
      console.error("[scout-sync]", JSON.stringify({ event: "failed", reason, message }));
      setSyncFailedAt(Date.now());
      setSync({ phase: "failed", message });
    } finally {
      syncRunning.current = false;
    }
  }, [reloadAfterSync, runAutoNotes]);
  const runSyncRef = useRef(runSync);
  runSyncRef.current = runSync;
  // A bucket was saved or switched on: the host claims mail already in Scout for its rules on the next sync (rules otherwise only reach new mail),
  // so run one soon instead of waiting for the 2-minute timer. Debounced: typing in the rule editor saves often.
  const syncEnabledRef = useRef(false);
  const bucketSyncTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const syncSoonForBuckets = useCallback((reason: string) => {
    if (!syncEnabledRef.current) return;
    clearTimeout(bucketSyncTimer.current);
    bucketSyncTimer.current = setTimeout(() => { void runSyncRef.current(reason); }, BUCKET_SYNC_DELAY_MS);
  }, []);
  useEffect(() => () => clearTimeout(bucketSyncTimer.current), []);
  // Open-inflow and Retry sync on demand; a 2-minute background interval keeps it fresh. Sample data and the browser never sync.
  const syncEnabled = ready && !!state && !state.sample && state.items.sources.length > 0 && isTauri();
  syncEnabledRef.current = syncEnabled;
  useEffect(() => {
    if (!syncEnabled) return;
    const timer = setInterval(() => { void runSyncRef.current("interval"); }, SYNC_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [syncEnabled]);

  // Persist whichever files changed. Sample data stays in memory only.
  useEffect(() => {
    const state = rawState;
    const prev = persisted.current;
    if (!ready || !state || !prev || prev === state) return;
    persisted.current = state;
    if (state.sample) return;
    // One error per file: a later successful write of another file must not hide a failed one.
    const show = () => setSaveError(Object.values(saveErrors.current).join(" ") || undefined);
    const run = (label: string, p: Promise<void>): Promise<string | undefined> => p.then(() => { delete saveErrors.current[label]; show(); return undefined; }, e => { const m = `Could not save ${label}: ${e instanceof Error ? e.message : String(e)}`; console.error("[scout.save]", JSON.stringify({ event: "scout.save.failed", file: label, message: m })); saveErrors.current[label] = m; show(); if (label === "scout-inbox.json" || label === "scout-source-prefs.json") notify({ title: "Could not save Scout sources", body: m, error: true }); return m; });
    if (state.items !== prev.items) void run("scout-inbox.json", saveItems(state.items, state.skipped));
    if (state.items.sources !== prev.items.sources) void run("scout-source-prefs.json", saveSourcePrefs(state.items.sources));
    if (state.buckets !== prev.buckets) void run("scout-buckets.json", saveBuckets(state.buckets)).then(err => { const done = pendingPersist.current; pendingPersist.current = null; done?.(err); const ws = rulesWaiters.current; rulesWaiters.current = []; ws.forEach(w => w(err)); if (!err) { void autoRef.current?.refresh(); syncSoonForBuckets("buckets_saved"); } });
    if (state.checks !== prev.checks) void run("scout-checks.json", saveChecks(state.checks));
  }, [rawState, ready]);

  // The file's workspace list must hold every Freddai workspace (the mail sync files new mail under a workspace of the file; the triage validation checks ids against it).
  useEffect(() => {
    if (ready && rawState && !rawState.sample && freddaiWorkspaces) dispatchRaw({ type: "workspaces_sync", workspaces: freddaiWorkspaces });
  }, [ready, rawState?.items.workspaces, rawState?.sample, freddaiWorkspaces]);

  const bodyRef = useRef<HTMLDivElement>(null);
  useEffect(() => { bodyRef.current?.scrollTo?.({ top: 0 }); }, [view.kind]);
  const closePanel = useCallback(() => setPanel(undefined), []);
  const lastDismiss = useRef(props.dismissSignal);
  useEffect(() => {
    if (props.dismissSignal === lastDismiss.current) return;
    lastDismiss.current = props.dismissSignal;
    setPanel(undefined); setFeedMail(undefined); setOpenNoteId(undefined); setDrawerBucketId(undefined);
  }, [props.dismissSignal]);
  useEffect(() => {
    if (!panel && !openNoteId) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") { closePanel(); setOpenNoteId(undefined); } };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [panel, openNoteId, closePanel]);

  const at = () => nowRef.current;
  /** Rules page edits: patch the bucket in place (keeps suggested/enabled as given) and resolve once the file is written. Sample data is memory-only. */
  const saveRulesBucket = (bucket: import("./types").Bucket) => new Promise<string | undefined>(resolve => {
    const multi = multiInboxError(bucket.sourceIds);
    if (multi) { console.error("scout.bucket.write_refused", { action: "save_rules_bucket", bucketId: bucket.id, message: multi }); resolve(multi); return; }
    if (state?.sample) resolve(undefined); else rulesWaiters.current.push(resolve);
    dispatch({ type: "bucket_patch", id: bucket.id, patch: bucket, at: at() });
  });
  /** Danger zone delete: host first (desktop, real data), then the local delete once the file is saved. Resolves to an error or undefined. */
  const deleteRulesBucket = (bucket: import("./types").Bucket) => deleteBucketFlow(bucket.id,
    !state?.sample && hostAutoApi.isAvailable() ? id => hostAutoApi.deleteBucket(id) : undefined,
    () => bucketsSaved(() => dispatch({ type: "bucket_delete", id: bucket.id })));
  /** Same creation path the old Buckets list used (`create_bucket`), then select it. */
  /** The pane's one inbox filter ("all" or a source id), shared by every page; new buckets belong to the selected inbox. */
  const savedInbox = useInboxFilterState(state?.items.sources);
  const [intakeInbox, setIntakeInbox] = useState("all");
  const inbox = props.intakeActive ? {
    ...savedInbox, selected: intakeInbox, select: setIntakeInbox, reset: () => setIntakeInbox("all"),
  } : savedInbox;
  const inboxAccount = inbox.selected;
  const [drawerBucketId, setDrawerBucketId] = useState<string | undefined>();
  /** The drawer shows an existing bucket (opened from a bucket name) rather than one just created from emails. */
  const [drawerExisting, setDrawerExisting] = useState(false);
  /** "Create bucket" in the Inflow "No bucket yet" list: the picked emails become its examples and it opens in the drawer. */
  const createBucketFromItems = (picked: import("./types").Item[], archived?: import("./types").ArchivedExample[]) => {
    const t = at();
    if (new Set(picked.map(i => i.sourceId)).size > 1) { toastError("Could not create the bucket", "A bucket belongs to exactly one inbox. Select emails from one inbox."); return; }
    dispatch({ type: "create_bucket_from_items", itemIds: picked.map(i => i.id), at: t, archived });
    setDrawerExisting(false);
    setDrawerBucketId(`bkt-${t}`);
  };
  /** The same account rule as the pickers and the host: a bucket may only own mail from an account it covers. */
  const OUT_OF_SCOPE = "That bucket belongs to a different email account than this email.";
  const outOfScope = (itemId: string, bucketId: string): boolean => {
    const it = state?.items.items.find(i => i.id === itemId);
    const b = state?.buckets.buckets.find(x => x.id === bucketId);
    return !!it && !!b && !bucketCoversSource(b, it.sourceId);
  };
  /** Item panel "Add to bucket": records the email as a positive example and its owner, resolving once scout-buckets.json is on disk (the host reads the bucket from there). */
  const addItemToBucket = (itemId: string, bucketId: string): Promise<string | undefined> => !state?.buckets.buckets.some(b => b.id === bucketId) ? Promise.resolve("That bucket no longer exists.") : outOfScope(itemId, bucketId) ? Promise.resolve(OUT_OF_SCOPE) : bucketsSaved(() => dispatch({ type: "add_item_to_bucket", itemId, bucketId, at: at() }));
  /** Inflow "Assign to bucket" for archived mail: snapshots on the bucket only, resolving once scout-buckets.json is saved. No item is created. */
  const addArchivedToBucket = (bucketId: string, archived: import("./types").ArchivedExample[]): Promise<string | undefined> => !state?.buckets.buckets.some(b => b.id === bucketId) ? Promise.resolve("That bucket no longer exists.") : bucketsSaved(() => dispatch({ type: "add_archived_to_bucket", bucketId, archived, at: at() }));
  /** Inflow "Not this bucket": negative example on the old bucket, positive on the new one, owner changed; resolves once scout-buckets.json (and the inbox file, in the same effect) is saved. */
  const moveItem = (itemId: string, fromBucketId: string, toBucketId: string | null, restore?: import("./scout-reducer").ExampleRestore[]): Promise<string | undefined> =>
    toBucketId !== null && !state?.buckets.buckets.some(b => b.id === toBucketId) ? Promise.resolve("That bucket no longer exists.")
      : toBucketId !== null && outOfScope(itemId, toBucketId) ? Promise.resolve(OUT_OF_SCOPE)
      : bucketsSaved(() => dispatch({ type: "move_item", itemId, fromBucketId, toBucketId, at: at(), restore }));
  /** Item panel "New bucket from this email": same path as the Inflow list, then the drawer. */
  const newBucketFromItem = (itemId: string) => { const it = itemsById[itemId]; if (it) { setPanel(undefined); createBucketFromItems([it]); } };
  /** Undo toast for "Add to bucket": lives here (not in the panel) so it survives the auto-advance to the next email. Same `scout_auto_undo`. */
  const addToBucketToast = (r: { text: string; proposal: import("./auto-api").Proposal }) => notify({
    title: r.text, body: "Undo puts the email back in your inbox.",
    action: { label: "Undo", onClick: () => { void hostAutoApi.undo(r.proposal.id).then(async () => { replace(await loadScoutState()); void proposals.reload(); notify({ title: "Restored to inbox", body: "The bucket's steps were reversed." }); }, e => { console.error("scout-add-to-bucket.undo_failed", { proposal: r.proposal.id, message: errorText(e) }); toastError("Could not undo", errorText(e)); }); } },
  });
  const newRulesBucket = () => { const t = at(); dispatch({ type: "create_bucket", name: "New bucket", sourceId: inboxAccount, at: t }); setView({ kind: "rules", id: `bkt-${t}` }); };
  const decide = (itemId: string, action: Decision) => {
    if (!state) return;
    if (action === "edit") {
      const queue = queueOf(checkGroups(state, currentCheck(state.checks.checks) ?? { id: "", startedAt: 0, since: 0, counts: { in: 0, sorted: 0, handled: 0, waiting: 0, toCheck: 0, workspaces: 0, buckets: 0, sources: 0 }, decisions: [], rulesLearned: [] }));
      setPanel({ itemId, queue: queue.includes(itemId) ? queue : undefined });
      return;
    }
    dispatch({ type: "decision", itemId, action, at: at() });
    if (action === "suggest_automation") {
      setPanel(undefined);
      const item = state.items.items.find(i => i.id === itemId);
      if (item) {
        const draft = fromItemDraft(state, item, at());
        const name = `From ${item.from?.name ?? item.from?.email ?? item.title}`;
        dispatch({ type: "bucket_save", bucket: { ...draft, name, code: codeFor(name) }, at: at() });
        dispatch({ type: "bucket_patch", id: draft.id, patch: { enabled: false }, at: at() });
        setView({ kind: "rules", id: draft.id });
      }
    }
  };
  /** The top bar's Inflow segment: opens (or creates) the inflow check, shows the inbox view in place of the Overview and starts a mail sync. The only inflow view. */
  const openInflow = () => {
    dispatch({ type: "run_inflow", at: at() });
    setView({ kind: "inflow_inbox" });
    void proposalsRef.current?.reload();
    if (syncEnabled) void runSyncRef.current("open_inflow");
  };
  // Opening Intake reviews the existing queue. Sync stays on Scout's usual schedule.
  const enteredIntake = useRef(false);
  useEffect(() => {
    if (!props.intakeActive) { enteredIntake.current = false; return; }
    if (enteredIntake.current || !ready || !state) return;
    enteredIntake.current = true;
    setPanel(undefined);
    setDrawerBucketId(undefined);
    setIntakeInbox("all");
    dispatch({ type: "run_inflow", at: nowRef.current });
    setView({ kind: "inflow_inbox" });
    void proposalsRef.current?.reload();
  }, [props.intakeActive, ready, state, dispatch]);
  const finishInflow = () => {
    if (!state) return;
    const id = currentCheck(state.checks.checks)?.id ?? `chk-${at()}`;
    dispatch({ type: "finish_inflow", at: at() });
    setView({ kind: "all_clear", checkId: id });
    if (props.intakeActive) props.onIntakeFinish?.();
  };

  const sampleFixture = useMemo(() => fixtureProposals(), []);
  const proposals = useProposals({ api: props.autoApi ?? hostAutoApi, sample: !!state?.sample, fixture: sampleFixture, now: () => nowRef.current,
    onResolved: (itemId, action) => dispatch({ type: "decision", itemId, action, at: at() }) });
  proposalsRef.current = proposals;
  // Host-backed data (automation state, proposals) that is being retried or failed to load. The overview must say so, never "all clear".
  const hostLoadStatus: { kind: "retrying" | "error"; message?: string; onRetry?: () => void } | undefined = state?.sample ? undefined
    : (auto?.retrying || proposals.retrying) ? { kind: "retrying" }
    : (auto?.error || proposals.loadError) ? { kind: "error", message: proposals.loadError ?? `Could not load automation: ${auto?.error}`, onRetry: () => { void auto?.refresh(); void proposals.reload(); } }
    : undefined;
  const settingsOpen = !!props.settingsOnly || view.kind === "sources" || view.kind === "rules";
  const trainingBucketIds = useMemo(() => new Set(Object.values(auto?.buckets ?? {}).filter(b => b.mode === "training").map(b => b.bucket_id)), [auto?.buckets]);
  /** Runs a state change that writes scout-buckets.json and resolves once it is on disk (undefined error = saved). Sample data is memory-only. */
  const bucketsSaved = (change: () => void) => new Promise<string | undefined>(resolve => {
    if (state?.sample) resolve(undefined); else rulesWaiters.current.push(resolve);
    change();
  });
  /** Overview "Create bucket" on a suggested bucket: enable it, then start its Baby monitor through the host. */
  const createSuggested = async (id: string, accountId?: string) => {
    const bucket = state.buckets.buckets.find(b => b.id === id);
    if (!bucket || creatingBucket) return;
    setCreatingBucket(id);
    try {
      const err = await bucketsSaved(() => {
        // The reducer gives the bucket ONE inbox: its own, else the selected tab, else the account with the most matched emails, and keeps only that account's mail (it also marks the suggestion approved).
        dispatch({ type: "bucket_accept_suggested", id, sourceId: accountId ?? inboxAccount, at: at() });
      });
      if (err) { toastError(`Could not create ${bucket.name}`, err); return; }
      if (!auto) {
        if (state.sample) notify({ title: `${bucket.name} bucket created`, body: "Sample data: kept in memory, Baby monitor was not started." });
        else toastError(`${bucket.name} bucket created, baby monitor not started`, "The Scout host is not reachable from here, so the bucket stays in draft.");
        return;
      }
      const result = await auto.activate(id, "training");
      if (result.ok) notify({ title: `${bucket.name} bucket created \u00b7 baby monitor is on`, body: "Its proposals wait for your OK in the Inflow check." });
      else toastError(`${bucket.name} bucket created, baby monitor not started`, result.message);
    } finally {
      setCreatingBucket(undefined);
    }
  };
  const undoProposal = async (id: string) => {
    try {
      const r = await proposals.undo(id);
      const irreversible = r.proposal.actions.filter(a => r.irreversible.includes(a.step_id)).map(a => a.kind);
      const tail = irreversible.includes("unsubscribe") ? " Unsubscribe can't be undone." : irreversible.length ? ` ${irreversible.length} step${irreversible.length === 1 ? "" : "s"} can't be undone.` : "";
      notify({ title: r.unchanged ? "Already restored to inbox" : "Restored to inbox", body: `${r.undone.length} step${r.undone.length === 1 ? "" : "s"} reversed.${tail}` });
      if (!props.state) reload();
      void proposals.reload();
      void notes.reload();
    } catch (e) {
      console.error("scout-auto.undo_failed", { proposalId: id, message: errorText(e) });
      toastError("Could not undo", errorText(e));
    }
  };
  /** Task checkbox on the Overview: mark a todo item done. */
  const markTaskDone = (itemId: string) => {
    const item = state.items.items.find(i => i.id === itemId);
    if (item) dispatch({ type: "item_patch", itemId, patch: { status: "done", data: item.data.kind === "todo" ? { ...item.data, done: true } : item.data, timeline: [...(item.timeline ?? []), { at: at(), label: "Marked done by you" }] } });
  };
  const itemsById = useMemo(() => Object.fromEntries((state?.items.items ?? []).map(i => [i.id, i])), [state]);
  const accounts = props.accounts ?? [];
  const modelPicker = useMemo(() => ({ accounts: props.agentAccounts ?? [], modelConfiguration: props.modelConfiguration, native: props.native ?? false }), [props.agentAccounts, props.modelConfiguration, props.native]);
  const [chatWidth, setChatWidth] = useState(() => clampScoutChatWidth(readScoutChatWidth(localStorage), window.innerWidth));
  const [viewportWidth, setViewportWidth] = useState(() => window.innerWidth);
  useEffect(() => { const on = () => setViewportWidth(window.innerWidth); window.addEventListener("resize", on); return () => window.removeEventListener("resize", on); }, []);
  /** The bucket open on the Buckets page: the header chat is scoped to it (it can propose edits) instead of the read-only settings context. */
  const chatBucket = view.kind === "rules" && view.id ? state?.buckets.buckets.find(b => b.id === view.id) : undefined;
  const chat = useMemo(() => ({ accounts, defaultAccount: accounts[0]?.id }), [accounts]);

  /** Starts a mail sync (skipped when one is running). Undefined where the host cannot sync, which disables the buttons that call it. */
  const runInflowNow = syncEnabled ? (): void => { void runSync("run_now"); } : undefined;

  /** Overview drag-and-drop: the same "inbox_move" the Sources page sends. The reducer ignores unknown ids silently, so say so here. A project stays only when it belongs to the new workspace. */
  const moveSource = (sourceId: string, workspaceId: string) => {
    const source = state?.items.sources.find(x => x.id === sourceId);
    if (!source) throw new Error("that inbox no longer exists");
    if (!state.items.workspaces.some(w => w.id === workspaceId)) throw new Error("that workspace no longer exists");
    const keep = source.projectId && assignProjects?.find(p => p.id === source.projectId)?.workspaceIds.includes(workspaceId) ? source.projectId : undefined;
    dispatch({ type: "inbox_move", sourceId, workspaceId, ...(keep ? { projectId: keep } : {}) });
  };
  /** "Assign inboxes" on the Overview: the Sources page, with the first unassigned inbox's picker focused. */
  const [focusUnassigned, setFocusUnassigned] = useState(false);
  const clearFocusUnassigned = useCallback(() => setFocusUnassigned(false), []);
  const assignInboxes = () => { setFocusUnassigned(true); setView({ kind: "sources" }); };
  const sampleFeedEntries = useMemo(() => sampleFeed(nowRef.current), []);
  const [feedUnread, setFeedUnread] = useFeedUnread(hostFeedApi, ready && !!state && !state.sample && isTauri());
  /** A Feed post opens its inbox item when Scout still has it, else the Gmail thread itself (archived mail is not an inbox item). */
  const openFeedEntry = (entry: FeedEntry) => {
    if (itemsById[entry.itemId]) { setFeedMail(undefined); setPanel({ itemId: entry.itemId }); }
    else { setPanel(undefined); setFeedMail(entry); }
  };
  // InflowInbox is memoised and the Scout pane stays mounted while a host push re-renders this component about once a second. Everything handed to it keeps its identity
  // unless its content changed: handlers go through useLatestFn / stable setters, and the fallback check is memoised on its inputs.
  const stableDecide = useLatestFn(decide);
  const stableMoveItem = useLatestFn(moveItem);
  const stableCreateBucket = useLatestFn(createBucketFromItems);
  const stableAddArchived = useLatestFn(addArchivedToBucket);
  const stableAcceptSuggested = useLatestFn((id: string, sourceId?: string) => void createSuggested(id, sourceId));
  const stableFinishInflow = useLatestFn(finishInflow);
  const stableUndo = useLatestFn((id: string) => void undoProposal(id));
  const editBucketSide = useCallback((id: string) => { setDrawerExisting(true); setDrawerBucketId(id); }, []);
  const openBucketRules = useCallback((id: string) => { setDrawerBucketId(undefined); setView({ kind: "rules", id }); }, []);
  const dismissSuggested = useCallback((id: string) => dispatch({ type: "bucket_dismiss_suggested", id }), [dispatch]);
  const inflowCheck = useMemo<InflowCheckData | undefined>(() => {
    if (!state || view.kind !== "inflow_inbox") return undefined;
    const since = currentSince(state);
    return currentCheck(state.checks.checks) ?? { id: "local", startedAt: now, since, counts: pipelineCounts(state, since), decisions: [], rulesLearned: [] };
  }, [state, view.kind, now]);
  let body: ReactNode = null;
  if (state && ready) {
    switch (view.kind) {
      case "overview": {
        body = <Overview state={state} now={now} onOpenItem={setPanel}
          onOpenInflow={openInflow} onRunInflowNow={runInflowNow} toCheck={toCheckCount(state, proposals.proposals.filter(p => p.state === "pending"))}
          onSeeWrapUp={checkId => setView({ kind: "all_clear", checkId })}
          hideTopBar
          onUndo={id => void undoProposal(id)} proposalOf={id => proposals.byItem(id)} onTaskDone={markTaskDone} notes={notes.notes} onOpenNote={setOpenNoteId} hostStatus={hostLoadStatus}
          onMoveSource={moveSource} projects={assignProjects} onAssignInboxes={assignInboxes} />;
        break;
      }
      case "all_clear": {
        const wrapUp = state.checks.checks.find(c => c.id === view.checkId) ?? lastFinishedCheck(state.checks.checks);
        body = wrapUp ? (
          <AllClear state={state} check={wrapUp} now={now} onGoOverview={() => setView({ kind: "overview" })}
            onReviewBuckets={() => setView({ kind: "rules" })}
            onUndoRule={ruleId => dispatch({ type: "undo_rule", ruleId })}
            onCreateSuggestedBucket={name => dispatch({ type: "create_bucket", name: `${name} emails`, workspaceId: state.items.workspaces.find(w => w.name === name)?.id, sourceId: inboxAccount, at: at() })}
            onDismissSuggestion={() => {}} onOpenItem={setPanel} />
        ) : <div className="scout-placeholder">No finished inflow check to show. <button type="button" className="sov-suggest" onClick={() => setView({ kind: "overview" })}>Go to overview</button></div>;
        break;
      }
      case "inflow_inbox": {
        const check = inflowCheck!;
        body = (
          <div className="scout-inflow-view" data-testid="inflow-view">
            <header className="scout-inflow-nav">
              <h2>Inflow check</h2>
              {sync && <InflowSyncChip sync={sync} labelOf={id => state.items.sources.find(x => x.id === id)?.label ?? id} onRetry={() => void runSync("retry")} />}
            </header>
            {sync?.phase === "done" && sync.result.classifier?.error && <p role="alert" data-testid="classifier-error" className="mx-3.5 mt-2 whitespace-pre-wrap break-words rounded-lg border border-destructive/30 bg-destructive/5 p-3 text-sm text-destructive">Sorting failed: {sync.result.classifier.error}. New mail is not being sorted into buckets.</p>}
            {suggestionJobs > 0 && <div className="scout-strip" role="status"><Loader2 size={12} className="inline animate-spin mr-1.5" aria-hidden="true" />Looking for bucket suggestions…</div>}
            <InflowInbox key={props.intakeActive ? "intake" : "scout"} intakeActive={props.intakeActive} state={state} now={now} check={check} onOpenItem={setPanel} onDecision={stableDecide} onMoveItem={stableMoveItem} trainingBucketIds={trainingBucketIds} auto={auto} runApi={hostAutoApi}
              proposals={proposals} onCreateBucket={stableCreateBucket} onAddArchived={stableAddArchived} onEditBucketSide={editBucketSide} onOpenBucket={openBucketRules} onAcceptSuggested={stableAcceptSuggested} onDismissSuggested={dismissSuggested} onFinish={stableFinishInflow} onUndo={stableUndo} onFindSuggestions={findNewSuggestions} creatingBucketId={creatingBucket} initialSuggestionsOpen={view.kind === "inflow_inbox" && view.suggestions} />
          </div>
        );
        break;
      }
      case "rules":
        body = <RulesPage onOpenItem={itemId => setPanel({ itemId })} onSync={runInflowNow} syncing={sync?.phase === "syncing"} state={state} auto={auto} proposals={proposals.proposals} selectedId={view.id} onSelect={id => setView({ kind: "rules", id })} onNew={newRulesBucket} onSave={saveRulesBucket} onDelete={deleteRulesBucket} notify={notify} accounts={accounts} onReload={async () => { replace(await loadScoutState()); void proposals.reload(); void auto?.refresh(); }} onOpenInflow={openInflow} onOpenSources={() => setView({ kind: "sources" })} onOpenScoutModel={props.onOpenSettings ? () => props.onOpenSettings!("scoutmodel") : undefined}
          suggest={{ lastRunAt: suggestLastRunAt(state), now: nowRef.current, onFind: findSuggestions }} />;
        break;
      case "activity":
        body = <ActivityView state={state} api={hostAutoApi} sampleProposals={state.sample ? sampleFixture : undefined} sync={sync} syncAt={sync?.phase === "failed" ? syncFailedAt : sync?.phase === "syncing" ? now : undefined}
          refreshKey={sync?.phase === "done" ? sync.result.syncedAt : 0} onOpenBucket={id => setView({ kind: "rules", id })} />;
        break;
      case "feed":
        body = <FeedView api={hostFeedApi} now={now} sampleEntries={state.sample ? sampleFeedEntries : undefined} onUnreadChange={setFeedUnread} onOpenEntry={openFeedEntry} onOpenRules={() => setView({ kind: "rules" })} />;
        break;
      case "conversations":
        body = <ConversationsView sessions={props.sessions ?? []} schedules={props.schedules} now={now} onOpenThread={props.onOpenThread} state={state} api={hostAutoApi.isAvailable() ? hostAutoApi : undefined} sampleProposals={state.sample ? sampleFixture : undefined} />;
        break;
      case "models":
        if (props.settingsOnly) body = <div>
          <OpenRouterSettings model={state.buckets.settings?.openrouterModel ?? ""} onModel={openrouterModel => bucketsSaved(() => dispatchRaw({ type: "suggest_settings", patch: { openrouterModel } }))} classifierModel={state.buckets.settings?.classifierModel ?? ""} onClassifierModel={classifierModel => bucketsSaved(() => dispatchRaw({ type: "suggest_settings", patch: { classifierModel } }))} notify={notify} />
          <section aria-labelledby="scout-local-model-heading" className="space-y-3 px-3.5 py-3">
            <div className="space-y-1">
              <h3 id="scout-local-model-heading" className="text-sm font-medium">Local model (Ollama)</h3>
              <p className="max-w-xl text-xs text-muted-foreground">Model used for bucket suggestions when OpenRouter is not set. Leave empty to use the default agent.</p>
            </div>
            <LocalModelSettings model={state.buckets.settings?.suggestionModel ?? ""} onModel={suggestionModel => bucketsSaved(() => dispatchRaw({ type: "suggest_settings", patch: { suggestionModel } }))} notify={notify} />
          </section>
        </div>;
        break;
      case "sources": break;
    }
  }
  /** After an import: reload what the host just wrote, the same reload the Rules page uses. A failure rejects so the import card shows it. */
  const reloadAfterImport = useCallback(async () => {
    replace(await loadScoutState());
    void proposals.reload(); void notes.reload(); void auto?.refresh();
  }, [replace, proposals, notes, auto]);
  const importApi = props.importApi ?? (isTauri() ? tauriImportApi : undefined);
  /** The buttons of the import summary: each goes to the page its line names. */
  const openFromImport = (target: "google" | "scoutmodel" | "sources" | "rules") => {
    if (target === "google" || target === "scoutmodel") props.onOpenSettings?.(target);
    else if (!props.settingsOnly) setView(target === "sources" ? { kind: "sources" } : { kind: "rules" });
  };
  const importCard = (mode: "pane" | "settings") => importApi && state && ready && !state.sample ? <ImportFromScout api={importApi} mode={mode} empty={!!state.inboxMissing} onImported={reloadAfterImport} onOpen={openFromImport} /> : null;
  const sourcesShown = view.kind === "sources";
  // The discovery engine stays mounted (rendering nothing) so asked agents are still read back and can be asked again.
  const harnessesRef = useRef<SourceHarness[]>([]);
  const [harnesses, setHarnesses] = useState<SourceHarness[]>([]);
  const onHarnessesChange = useCallback((h: SourceHarness[]) => { harnessesRef.current = h; setHarnesses(h); }, []);
  const askApiRef = useRef<((account: string) => Promise<void>) | null>(null);
  /** Asks every agent again which mailboxes it can reach. Every failure is reported together, never swallowed. */
  const refreshAgents = useCallback(async () => {
    const ask = askApiRef.current;
    if (!ask) throw new Error("The agent connections have not loaded yet. Try again in a moment.");
    const targets = harnessesRef.current;
    if (!targets.length) throw new NoAgentAccountError();
    const results = await Promise.allSettled(targets.map(h => ask(h.account)));
    const failed = results.flatMap((r, i) => r.status === "rejected" ? [`${targets[i]!.name}: ${errorText(r.reason)}`] : []);
    if (failed.length) throw new Error(failed.join("; "));
  }, []);
  const sourcesEngine = ready && (sourcesShown || props.onRunTriage) ? (
    <div className="scout-inbox scout-sources-host" hidden>
      <SourcesPane workspaces={state?.items.workspaces ?? []} live accounts={props.accounts} onAskHarness={props.onAskHarness} onSaveSources={props.onSaveSources}
        sessions={props.sessions} onWatchThreads={props.onWatchThreads}
        onHarnessesChange={onHarnessesChange} askApiRef={askApiRef} />
    </div>
  ) : null;
  const connectorsApi = props.connectorsApi ?? (isTauri() ? tauriConnectorsApi : undefined);
  const onSourcesChange = useCallback((sources: Source[]) => dispatch({ type: "sources_replace", sources }), [dispatch]);
  // "Open" on a notification. An item opens its thread like clicking it in the Overview; an unknown item falls back to the to-check view.
  const openNotifyTarget = (target: ScoutNotifyTarget) => {
    props.onReveal?.();
    if (typeof target === "object") { if (itemsById[target.itemId]) setPanel({ itemId: target.itemId }); else setView({ kind: "overview" }); return; }
    setView(target === "activity" ? { kind: "activity" } : target === "sources" ? { kind: "sources" } : { kind: "overview" });
  };
  // Scout's own notifications (approvals waiting, failed actions, failed mail checks, accounts to reconnect, automatic handling). The Settings instance never emits.
  useScoutNotifications({
    enabled: !props.settingsOnly && !!state && !state.sample && isTauri(),
    dataReady: ready && !!state && !state.sample && !!auto?.loaded && !hostLoadStatus,
    proposals: proposals.proposals, history: proposals.history, proposalsLoaded: proposals.loaded, historyError: proposals.historyError,
    sources: state?.items.sources ?? [], buckets: state?.buckets.buckets ?? [], sync, syncFailedAt, connectorsApi,
    onOpen: openNotifyTarget,
    fallbackToast: notify,
  });
  // A bucket's "Notify me" step: the host queues a record, this shows it and acks it.
  useBucketNotify({ enabled: !props.settingsOnly && !!state && !state.sample && isTauri(), dataReady: ready && !!state && !state.sample && !!auto?.loaded && !hostLoadStatus, onOpen: openNotifyTarget, fallbackToast: notify });
  const sourcesPane = ready ? (
    <div className="srcs-host" hidden={!sourcesShown}>
      {sourcesShown && props.settingsOnly && importCard("settings")}
      {sourcesShown && state && <SourcesTab onNotify={notify} accounts={accounts} state={state} now={now} api={connectorsApi} onSourcesChange={onSourcesChange} onWorkspaceAction={dispatch} assignment={assignProjects ? { projects: assignProjects } : undefined} onManageWorkspaces={props.onManageWorkspaces} onOpenAccounts={props.onOpenSettings ? () => props.onOpenSettings!("accounts") : undefined} focusFirstUnassigned={focusUnassigned} onFocusedUnassigned={clearFocusUnassigned} onRunInflow={runInflowNow} showRunInflow={!props.settingsOnly} harnesses={harnesses} onRefreshAgents={props.onAskHarness ? refreshAgents : undefined} />}
      {sourcesEngine}
    </div>
  ) : null;

  const panelItem = panel && state ? itemsById[panel.itemId] : undefined;
  // An open item that is no longer in the loaded data (a refresh removed it) says so instead of rendering nothing.
  const panelMissing = !!panel && !!state && ready && !panelItem;
  const missingItemId = panelMissing ? panel.itemId : undefined;
  useEffect(() => {
    if (missingItemId) reportUiError("scout.panel.missing_item", new Error("panel item not found"), { itemId: missingItemId });
  }, [missingItemId]);
  const panelNode = panel && state && panelItem ? (props.renderItemPanel ? (
    <div className="scout-panel-slot" data-testid="item-panel-slot">
      <div className="scout-panel-slot-body">{props.renderItemPanel(panel, closePanel)}</div>
      <button type="button" className="scout-panel-slot-backdrop" aria-label="Close item" onClick={closePanel} style={{ left: "80%" }} />
    </div>
  ) : (
    <ItemThreadPanel key={panelItem.id} item={panelItem} bucket={state.buckets.buckets.find(b => b.id === panelItem.ownerBucketId)}
      source={state.items.sources.find(s => s.id === panelItem.sourceId)} workspace={state.items.workspaces.find(w => w.id === panelItem.workspaceId)}
      agentLabel={accounts[0]?.name ?? "No agent configured"} context={panel} itemsById={itemsById} now={now}
      onClose={closePanel} onOpenBucket={id => { closePanel(); setView({ kind: "rules", id }); }} onNavigate={id => setPanel({ itemId: id, queue: panel.queue })} onDecision={decide}
      onToggleFollowThrough={(itemId, on) => dispatch({ type: "follow_through", itemId, on })}
      onDraftChange={(itemId, b) => dispatch({ type: "draft_body", itemId, body: b })} onThreadStarted={(itemId, thread) => dispatch({ type: "thread", itemId, thread })}
      onAction={(itemId, action) => {
        // The timeline line records what the user did by hand; suggested-bucket detection reads it (suggest/mine.ts).
        const log = (label: string) => [...(itemsById[itemId]?.timeline ?? []), { at: at(), label }];
        if (action === "mark_done" || action === "archive") dispatch({ type: "item_patch", itemId, patch: { status: "done", timeline: log(action === "archive" ? "Archived by you" : "Marked done by you") } });
        else if (action === "dismiss") dispatch({ type: "item_patch", itemId, patch: { status: "ignored", timeline: log("Dismissed by you") } });
        else if (action === "snooze") dispatch({ type: "item_patch", itemId, patch: { status: "snoozed", snoozedUntil: at() + 24 * 3_600_000, timeline: log("Snoozed by you") } });
      }}
      chat={chat} onOpenThread={props.onOpenThread}
      proposals={proposals} onUndo={id => void undoProposal(id)}
      buckets={state.buckets.buckets} onAddToBucket={addItemToBucket} onNewBucketFromItem={newBucketFromItem} autoApi={hostAutoApi}
      onBucketResult={addToBucketToast} hostAvailable={!state.sample && hostAutoApi.isAvailable()} onBucketRunFinished={async () => { replace(await loadScoutState()); void proposals.reload(); }} />
  )) : null;

  const openNote = openNoteId ? notes.notes.find(n => n.id === openNoteId) : undefined;
  const noteNode = openNote && state ? (
    <NoteThreadPanel key={openNote.id} note={openNote} api={tauriNotesApi} chat={chat} now={now}
      workspaceName={state.items.workspaces.find(w => w.id === openNote.workspaceId)?.name} bucketName={state.buckets.buckets.find(b => b.id === openNote.bucketId)?.name}
      onClose={() => setOpenNoteId(undefined)} onOpenBucket={id => { setOpenNoteId(undefined); setView({ kind: "rules", id }); }} onRestored={() => void notes.reload()}
      onThreadLinked={() => void notes.reload()} onRefresh={() => void notes.reload()} />
  ) : null;

  /** The one header over Overview, Buckets and Sources; only the content below it changes. Not shown in settings-only mode (no Overview to go home to). */
  const topBarView: ScoutTopBarView | undefined = view.kind === "inflow_inbox" ? "inflow" : view.kind === "overview" || view.kind === "rules" || view.kind === "sources" || view.kind === "activity" || view.kind === "feed" || view.kind === "conversations" ? view.kind : undefined;
  const conversationCount = useMemo(() => conversationRows(props.sessions, props.schedules).filter(r => !r.quiet).length, [props.sessions, props.schedules]);
  const inTitlebar = useContext(TitlebarSlotContext) !== null;
  const topBar = state && ready && topBarView && !props.settingsOnly ? (
    <div className={inTitlebar ? undefined : "sov scout-topbar-host"} style={inTitlebar ? { display: "none" } : undefined}>
      <ScoutTopBar state={state} current={topBarView} toCheck={toCheckCount(state, proposals.proposals.filter(p => p.state === "pending"))}
        onRunInflowNow={runInflowNow} onOpenInflow={openInflow}
        onOpenHome={() => { if (view.kind !== "overview") setView({ kind: "overview" }); }}
        onOpenBuckets={() => { if (view.kind === "rules") return; const first = state.buckets.buckets.find(b => !b.suggested && inboxMatchesBucket(inbox.selected, b)); setView(first ? { kind: "rules", id: first.id } : { kind: "rules" }); }}
        onOpenSources={() => { if (view.kind !== "sources") setView({ kind: "sources" }); }}
        onOpenActivity={() => { if (view.kind !== "activity") setView({ kind: "activity" }); }}
        onOpenFeed={() => { if (view.kind !== "feed") setView({ kind: "feed" }); }} feedUnread={feedUnread}
        onOpenConversations={props.sessions ? () => { if (view.kind !== "conversations") setView({ kind: "conversations" }); } : undefined} conversationCount={conversationCount}
        actions={<HeaderIconButton label="Scout chat" expanded={chatOpen} onClick={() => { setChatStarted(true); setChatOpen(o => !o); }}><MessageSquare size={15} aria-hidden="true" /></HeaderIconButton>} />
    </div>
  ) : null;

  /** The inbox filter sits under the top bar on every page that lists mail, buckets or runs (not Sources, the wrap-up or the settings-only pane). */
  const showInboxFilter = !!state && ready && !props.settingsOnly && (view.kind === "overview" || view.kind === "inflow_inbox" || view.kind === "rules" || view.kind === "activity" || view.kind === "feed" || view.kind === "conversations");
  const inboxCounts = useMemo(() => state && (view.kind === "overview" || view.kind === "inflow_inbox") ? needYouCounts(overviewItems(state)) : undefined, [state, view.kind]);

  return (
    <ScoutModelPickerContext.Provider value={modelPicker}>
    <InboxScopeProvider value={inbox}>
    <section className="scout-app" aria-label="Scout" data-testid="scout-app">
      {topBar}
      {showInboxFilter && inbox.options.length > 1 && <div className="scout-inboxbar" data-testid="scout-inboxbar"><InboxFilter counts={inboxCounts} /></div>}
      {settingsOpen && props.onOpenWorkspace && <div className="scout-view-toolbar"><button type="button" className="scout-nav-tab" onClick={props.onOpenWorkspace}>Open Scout workspace</button></div>}
      {error && <div className="scout-strip scout-strip-error" role="alert">Could not load Scout data: {error}</div>}
      {state?.skipped?.length ? <div className="scout-strip scout-strip-error" role="alert" data-testid="skipped-items-warning">Scout skipped {state.skipped.length} invalid inbox item(s): {state.skipped[0]!.message}{state.skipped.length > 1 ? ` and ${state.skipped.length - 1} more` : ""}</div> : null}
      {saveError && <div className="scout-strip scout-strip-error" role="alert">{saveError}</div>}
      {notes.retrying && !notes.error && <div className="scout-strip" role="status" data-testid="notes-reconnecting">Reconnecting to your Mac…</div>}
      {notes.error && <div className="scout-strip scout-strip-error" role="alert">Could not load notes: {notes.error} <button type="button" className="sov-suggest" onClick={() => void notes.reload()}>Retry</button></div>}
      {hostLoadStatus?.kind === "retrying" && !notes.retrying && <div className="scout-strip" role="status" data-testid="host-reconnecting">Reconnecting to your Mac…</div>}
      {hostLoadStatus?.kind === "error" && <div className="scout-strip scout-strip-error" role="alert" data-testid="host-load-error">{hostLoadStatus.message} <button type="button" className="sov-suggest" onClick={hostLoadStatus.onRetry}>Retry</button></div>}
      {/* Full text, never truncated: the toast clamps to two lines and the chip to one, and this message can carry an account-settings URL. Clears on the next sync. */}
      {view.kind !== "inflow_inbox" && sync?.phase === "done" && sync.result.classifier?.error && <p role="alert" data-testid="classifier-error" className="mx-3.5 mt-2 whitespace-pre-wrap break-words rounded-lg border border-destructive/30 bg-destructive/5 p-3 text-sm text-destructive">Sorting failed: {sync.result.classifier.error}. New mail is not being sorted into buckets.</p>}
      {state?.sample && <div className="scout-strip scout-strip-sample" role="status">Sample data · nothing here is real</div>}
      <div className="scout-content">
        <div className="scout-body" ref={bodyRef}>{!props.settingsOnly && importCard("pane")}{body}{sourcesPane}{!ready && !error && <div className="scout-placeholder">Loading Scout…</div>}</div>
        {state && chatStarted && <aside className="scout-settings-chat" aria-label="Scout side chat" hidden={!chatOpen} style={{ "--scout-chat-w": scoutChatCssWidth(chatWidth, viewportWidth) } as CSSProperties}>
          {viewportWidth >= SCOUT_CHAT_OVERLAY_BELOW && <ScoutChatResizer width={chatWidth} onChange={(w, persist) => { setChatWidth(w); if (persist) writeScoutChatWidth(localStorage, w); }} />}
          <header><h2>Scout chat</h2><button type="button" className="scout-nav-tab" onClick={() => setChatOpen(false)}>Close Scout chat</button></header>
          {view.kind === "rules" && chatBucket
            ? <RulesChat bucket={chatBucket} sources={state.items.sources} onApply={b => { void saveRulesBucket(b).then(err => { if (err) { console.error("scout-rules.chat_apply_failed", { bucketId: b.id, message: err }); notify({ error: true, title: "Could not apply the change", body: err }); } }); }} />
            : <RulesChat context={{
            sources: state.items.sources.map(({ id, kind, label, nickname, paused, syncState, workspaceId }) => ({ id, kind, label, ...(nickname?.trim() ? { nickname: nickname.trim() } : {}), paused, syncState, workspaceId })),
            buckets: state.buckets.buckets.map(({ suggestion: _suggestion, examples: _examples, ...settings }) => settings),
            modes: Object.values(auto?.buckets ?? {}).map(({ bucket_id, mode, paused }) => ({ bucket_id, mode, paused })),
            suggestions: { lastRunAt: suggestLastRunAt(state) },
          }} />}
        </aside>}
      </div>
      {state && drawerBucketId && <CreateBucketDrawer state={state} bucketId={drawerBucketId} existing={drawerExisting} auto={auto} accounts={accounts} onClose={() => setDrawerBucketId(undefined)}
        onChange={b => saveRulesBucket(b).then(err => { if (err) { console.error("scout-inflow.bucket_save_failed", { bucketId: b.id, message: err }); notify({ error: true, title: "Could not save the bucket", body: err }); } return err; })}
        onOpenBucketPage={id => { setDrawerBucketId(undefined); setView({ kind: "rules", id }); }} onOpenItem={itemId => setPanel({ itemId })}
        onReload={async () => { replace(await loadScoutState()); void proposals.reload(); }} />}
      {panelMissing && (
        <div className="ueb ueb-overlay" data-testid="item-missing-overlay">
          <div className="ueb-card" role="status">
            <h2 className="ueb-title">This item is no longer in Scout</h2>
            <p className="ueb-text">It was removed or archived since you opened it.</p>
            <div className="ueb-actions"><ErrorBoundaryButton primary onClick={closePanel}>Back to Scout</ErrorBoundaryButton></div>
          </div>
        </div>
      )}
      {panelNode && panel && (() => {
        const queue = panel.queue;
        const pos = queue ? queue.indexOf(panel.itemId) : -1;
        const nextId = queue && pos >= 0 ? queue[pos + 1] : undefined;
        return (
          <ErrorBoundary scope="scout.item_panel" title="This email could not be opened" variant="overlay" resetKey={panel.itemId}
            extra={() => ({ itemId: panel.itemId, itemType: panelItem?.type, hasProposal: !!proposals.byItem(panel.itemId), proposalStatus: proposals.byItem(panel.itemId)?.state, sourceId: panelItem?.sourceId })}
            actions={reset => (
              <>
                <ErrorBoundaryButton primary onClick={() => { closePanel(); reset(); }}>Back to Scout</ErrorBoundaryButton>
                {nextId && <ErrorBoundaryButton onClick={() => { setPanel({ itemId: nextId, queue }); reset(); }}>Open next</ErrorBoundaryButton>}
              </>
            )}>
            {panelNode}
          </ErrorBoundary>
        );
      })()}
      {feedMail && (
        <ErrorBoundary scope="scout.feed_mail_panel" title="This email could not be opened" variant="overlay" resetKey={feedMail.itemId}
          extra={() => ({ itemId: feedMail.itemId, hasThreadId: !!feedMail.threadId, hasMessageId: !!feedMail.messageId })}
          actions={reset => <ErrorBoundaryButton primary onClick={() => { setFeedMail(undefined); reset(); }}>Back to Scout</ErrorBoundaryButton>}>
          <FeedMailPanel entry={feedMail} onClose={() => setFeedMail(undefined)} />
        </ErrorBoundary>
      )}
      {noteNode}
      {toastHost}
    </section>
    </InboxScopeProvider>
    </ScoutModelPickerContext.Provider>
  );
}
