import { useCallback, useEffect, useRef, useState } from "react";
import { CalendarDays, GitBranch, KeyRound, Mail, MessageSquare, Plug, Plus, Trash2, Video } from "lucide-react";
import { openUrl } from "@tauri-apps/plugin-opener";
import { Switch } from "@freddai/ui/components/switch";
import { Button } from "@freddai/ui/components/button";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@freddai/ui/components/tooltip";
import type { ScoutState, Source, SourceKind } from "../types";
import type { ScoutAction } from "../scout-reducer";
import type { SourceHarness } from "../../scout-inbox/types";
import { relTime } from "../model";
import { providerDisplayName, type AppleMailAccount, type ConnectedService, type ConnectorsApi, type ConnectorsStatus, type ProviderId } from "./connectors-client";
import {
  POLL_INTERVAL_MS, SERVICE_STATUS_LABEL, SERVICE_TONE, countActiveSources, lastCheckAt, activeProviderOf, isParkedSource, listedSources, mergeServicesIntoSources, parkedByProvider, parkedLine, pollOutcome, providerPill, sourceRows,
  originBadge, sourceOrigin, type AgentAccountRef, type PendingConnect, type SourceRow, type Tone,
} from "./sources-model";
import { addConnection, connectResult, serviceChoices, type AddTarget } from "./add-source-model";
import type { NotifyFn } from "../toasts";
import { AddSourceDialog } from "./AddSourceDialog";
import { desktopGoogleCommand } from "../../ConnectedAccountsSettings";
import type { GoogleCommand } from "../../../google";
import { syncHealth } from "../sync-health";
import { SourceAssign } from "./SourceAssign";
import { LinkSourcePicker, LinkToProjectPicker } from "./LinkSourcePicker";
import { NO_PROJECT_SECTION_ID, NO_WORKSPACE_PROJECTS_LABEL, assignmentValue, parseAssignmentValue, assignGroups, resolveAssignment, staleNote, type ScoutProject } from "../assignment";
import "./sources.css";

/** The reducer action the Sources page dispatches to assign an inbox to a Freddai workspace and/or project. */
export type WorkspaceAction = Extract<ScoutAction, { type: "inbox_move" }>;

export interface SourcesTabProps {
  state: ScoutState;
  now: number;
  api?: ConnectorsApi;
  /** Scout's toast stack: a finished sign-in is announced here. */
  onNotify?: NotifyFn;
  /** Writes the new Source list into Scout state (persisted with scout-inbox.json). */
  onSourcesChange(sources: Source[]): void;
  /** Assigns an inbox to a Freddai workspace and/or project. It goes through Scout's state, which persists it, so a failed write shows in the Scout strip. */
  onWorkspaceAction(action: WorkspaceAction): void;
  /**
   * Freddai's projects, from the shell. `state.items.workspaces` already is the view of Freddai's workspaces. Absent when the shell gave Scout none
   * (tests, the browser): the picker then offers only "Not assigned" and says why.
   */
  assignment?: { projects: ScoutProject[] };
  /** Opens Freddai's Settings > Workspaces, where workspaces and their projects are managed. */
  onManageWorkspaces?: () => void;
  /** Set when the user came from "Assign inboxes": moves focus to the first unassigned inbox's picker once the rows are on screen. */
  focusFirstUnassigned?: boolean;
  /** Opens Freddai's Accounts settings (agent accounts). */
  onOpenAccounts?: () => void;
  /** Called after that focus moved (or when there was nothing to focus), so the request is not repeated. */
  onFocusedUnassigned?: () => void;
  /** Starts a triage pull now; undefined when this build cannot run one. */
  onRunInflow?: () => void;
  /** Renders the header's "Run inflow now" button. Default true. */
  showRunInflow?: boolean;
  openExternal?: (url: string) => Promise<unknown> | unknown;
  /** The google_* host commands used by the "Your own Google app" provider. Defaults to the desktop host. */
  googleCommand?: GoogleCommand;
  clock?: () => number;
  /** Freddai agent accounts, to name the agent behind a source. */
  accounts?: AgentAccountRef[];
  /** Mailboxes and calendars each agent can reach (from the discovery the agents answered). They are choices in "Add source", never listed on the page. */
  harnesses?: SourceHarness[];
  /** Asks every agent again which mailboxes it can reach. Rejects with the reason when it fails. */
  onRefreshAgents?: () => Promise<void>;
}

/** Click-to-edit nickname: Enter or blur saves, Escape cancels, empty clears. */
function NicknameEditor({ source, onSave }: { source: Source; onSave(nickname: string | undefined): void }) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const cancelled = useRef(false);
  const current = source.nickname?.trim() ?? "";
  const start = () => { cancelled.current = false; setDraft(current); setEditing(true); };
  const commit = () => {
    setEditing(false);
    if (cancelled.current) return;
    const next = draft.trim();
    if (next !== current) onSave(next || undefined);
  };
  if (!editing) {
    return <button type="button" className={`srcs-nick${current ? "" : " srcs-nick-empty"}`} aria-label={current ? `Nickname for ${source.label}: ${current}. Edit` : `Add nickname for ${source.label}`} onClick={start}>{current || "Add nickname"}</button>;
  }
  return <input className="srcs-nick-input" autoFocus aria-label={`Nickname for ${source.label}`} placeholder="Add nickname" maxLength={40} value={draft} onChange={e => setDraft(e.target.value)} onBlur={commit}
    onKeyDown={e => { if (e.key === "Enter") { e.preventDefault(); e.currentTarget.blur(); } else if (e.key === "Escape") { e.preventDefault(); cancelled.current = true; e.currentTarget.blur(); } }} />;
}

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));
const ICON: Partial<Record<SourceKind, typeof Mail>> = { gmail: Mail, slack: MessageSquare, discord: MessageSquare, calendar: CalendarDays, meet: Video, zoom: Video, github: GitBranch, linear: GitBranch };
const TONE_CLASS: Record<Tone, string> = { ok: "srcs-pill-ok", warn: "srcs-pill-warn", error: "srcs-pill-error", muted: "srcs-pill-muted" };

export function SourcesTab({ state, now, api, onSourcesChange, onWorkspaceAction, assignment, onManageWorkspaces, onOpenAccounts, focusFirstUnassigned, onFocusedUnassigned, onRunInflow, showRunInflow = true, openExternal = openUrl, googleCommand = desktopGoogleCommand, clock = Date.now, accounts = [], harnesses = [], onRefreshAgents, onNotify }: SourcesTabProps) {
  const sources = state.items.sources;
  const [status, setStatus] = useState<ConnectorsStatus | undefined>();
  const [provider, setProvider] = useState<ProviderId | undefined>();
  const [error, setError] = useState<string | undefined>();
  const [busy, setBusy] = useState<string | undefined>();
  const [key, setKey] = useState("");
  const [pending, setPending] = useState<PendingConnect | undefined>();
  const [confirm, setConfirm] = useState<string | undefined>();
  const [addOpen, setAddOpen] = useState(false);
  const [addError, setAddError] = useState<string | undefined>();
  const [providerOpen, setProviderOpen] = useState(false);
  const alive = useRef(true);
  const statusRef = useRef(status);
  statusRef.current = status;
  const notifyRef = useRef(onNotify);
  notifyRef.current = onNotify;
  const addCtx = useRef({ onSourcesChange, harnesses });
  addCtx.current = { onSourcesChange, harnesses };
  /** The service list when the user clicked connect, to tell a new account from one that was already there. */
  const baseline = useRef<ConnectedService[]>([]);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);

  /** Runs a host call, keeps its status, and shows any failure as red text. */
  const act = useCallback(async <T,>(label: string, fn: () => Promise<T>): Promise<T | undefined> => {
    setBusy(label);
    try { const r = await fn(); if (alive.current) setError(undefined); return r; }
    catch (e) { if (alive.current) setError(`${label}: ${errText(e)}`); return undefined; }
    finally { if (alive.current) setBusy(b => (b === label ? undefined : b)); }
  }, []);
  const take = (s: ConnectorsStatus | undefined) => { if (s && alive.current) setStatus(s); return s; };

  useEffect(() => {
    if (!api) return;
    void act("Could not load services", async () => { take(await api.status()); const p = await api.provider(); if (alive.current) setProvider(p.provider); });
  }, [api, act]);

  // Connected services are Source records too, so the rest of V6 sees them.
  const sourcesRef = useRef(sources);
  sourcesRef.current = sources;
  useEffect(() => {
    if (!status?.configured || !status.verified || status.error) return;
    const merged = mergeServicesIntoSources(status.services, sourcesRef.current, activeProviderOf(status));
    if (merged !== sourcesRef.current) onSourcesChange(merged);
  }, [status, sources, onSourcesChange]);

  // Poll while a sign-in is open.
  useEffect(() => {
    if (!pending || !api) return;
    let stopped = false;
    const id = setInterval(async () => {
      try {
        const s = await api.refresh();
        if (stopped) return;
        setStatus(s);
        const out = pollOutcome(s.services, pending, clock());
        if (out.state === "waiting") return;
        stopped = true; setPending(undefined);
        if (out.state !== "active") {
          console.error("scout-sources.connect_failed", { toolkit: pending.toolkit, connectionId: pending.connectionId, state: out.state, message: out.message });
          setError(out.message);
          // Timed out or failed: remove the leftover attempt at the provider (loud if that fails too).
          api.cancelPending(pending.connectionId).then(r => { if (alive.current) setStatus(r); }, e => { if (alive.current) setError(`${out.message} Could not remove the unfinished sign-in: ${errText(e)}`); });
        } else {
          const res = connectResult(baseline.current, out.service);
          if (res.kind === "duplicate") {
            console.error("scout-sources.connect_duplicate", { toolkit: pending.toolkit, connectionId: pending.connectionId, account: res.email });
            setError(`${res.email} was already connected. Pick it in the list above.`);
            return;
          }
          // The user went through sign-in to add this account, so it becomes a source now (the same path as the row's Add button).
          try { addCtx.current.onSourcesChange(addConnection(sourcesRef.current, { type: "composio", serviceId: out.service.id }, { services: s.services, harnesses: addCtx.current.harnesses })); }
          catch (e) {
            console.error("scout-sources.connect_add_failed", { toolkit: pending.toolkit, connectionId: pending.connectionId, account: res.email, message: errText(e) });
            setAddError(`Connected ${res.email}, but could not add it as a source: ${errText(e)}`);
            return;
          }
          setError(undefined); setAddError(undefined);
          notifyRef.current?.({ title: `Added ${res.email}`, body: "Scout will now read this inbox." });
          setAddOpen(false);
        }
      } catch (e) { if (!stopped) { stopped = true; setPending(undefined); console.error("scout-sources.connect_poll_failed", { toolkit: pending.toolkit, connectionId: pending.connectionId, message: errText(e) }); setError(`Could not check sign-in: ${errText(e)}`); } }
    }, POLL_INTERVAL_MS);
    return () => { stopped = true; clearInterval(id); };
  }, [pending, api, clock]);

  const saveKey = async () => { if (!api) return; const s = await act("Could not save key", () => api.setCredential(key.trim())); if (take(s)) setKey(""); };
  const removeKey = async () => { if (!api) return; take(await act("Could not remove key", () => api.setCredential(null))); };
  /** Deletes the unfinished sign-in at the provider. A failure stays visible as red text. Returns whether it worked. */
  const cancelPending = async (p: PendingConnect): Promise<boolean> => {
    if (!api) return true;
    setPending(undefined);
    const r = await act("Could not cancel sign-in", () => api.cancelPending(p.connectionId));
    if (r) take(r);
    return !!r;
  };
  const connect = async (toolkit: string) => {
    if (!api) return;
    // Starting again for the same toolkit abandons the earlier attempt, so they never pile up.
    if (pending && !(await cancelPending(pending))) return;
    baseline.current = statusRef.current?.services ?? [];
    const link = await act("Could not start sign-in", () => api.connect(toolkit));
    if (!link) return;
    setPending({ toolkit, connectionId: link.connectionId, startedAt: clock() });
    try { await openExternal(link.url); } catch (e) { setError(`Could not open the sign-in page: ${errText(e)}. Open this link yourself: ${link.url}`); }
    take(await act("Could not refresh services", () => api.refresh()));
  };
  const changeProvider = async (p: ProviderId) => {
    if (!api) return;
    const r = await act("Could not change provider", async () => { await api.setProvider(p); return api.status(); });
    if (r) { setProvider(p); take(r); }
  };
  const patchSource = (id: string, patch: Partial<Source>) => onSourcesChange(sources.map(s => (s.id === id ? { ...s, ...patch } : s)));
  /** Disconnects the service for good and hides its source. Marked removed first so merging connected services keeps the record. */
  const removeService = async (s: Source, hasConnection: boolean) => {
    setConfirm(undefined);
    patchSource(s.id, { removed: true });
    if (!api || !s.serviceId || !hasConnection) return;
    const r = await act("Could not disconnect", () => api.disconnect(s.serviceId!));
    if (r) take(r);
    else if (alive.current) onSourcesChange(sourcesRef.current.map(x => (x.id === s.id ? { ...x, removed: false } : x)));
  };
  /** Imap: stores the app password (the host logs in to Gmail first), then makes the mailbox a source like a Composio-connected one. Throws the host's text untouched so the form shows it as it is. */
  const addImapAccount = async (email: string, appPassword: string) => {
    if (!api) throw new Error("Mailbox connections are not available in this build.");
    const s = await api.setCredential(JSON.stringify({ email, appPassword }));
    if (alive.current) { setStatus(s); setError(undefined); }
    const svc = s.services.find(x => !!x.account && x.account.trim().toLowerCase() === email.toLowerCase());
    if (!svc || sourcesRef.current.some(x => x.serviceId === svc.id)) return;
    try { addCtx.current.onSourcesChange(addConnection(sourcesRef.current, { type: "imap", serviceId: svc.id }, { services: s.services, harnesses: addCtx.current.harnesses })); }
    catch (e) {
      console.error("scout-sources.imap_add_source_failed", { serviceId: svc.id, message: errText(e) });
      throw new Error(`Connected ${email}, but could not add it as a source: ${errText(e)}`);
    }
  };
  /** Stable, so the Apple Mail panel loads once per opening instead of on every render. */
  const loadAppleMailAccounts = useCallback(() => (api ? api.appleMailAccounts() : Promise.reject(new Error("Mailbox connections are not available in this build."))), [api]);
  /** Apple Mail: turns one Mail account on or off. On: it becomes a source like any connected mailbox. Off: its source is hidden. Throws the host's text untouched. */
  const toggleAppleMailAccount = async (account: AppleMailAccount, enabled: boolean) => {
    if (!api) throw new Error("Mailbox connections are not available in this build.");
    const email = account.email.trim().toLowerCase();
    const sameAcct = (x: ConnectedService) => !!x.account && x.account.trim().toLowerCase() === email;
    const before = statusRef.current?.services.find(sameAcct);
    const s = await api.setCredential(JSON.stringify({ account: account.id, enabled }));
    if (alive.current) { setStatus(s); setError(undefined); }
    if (!enabled) {
      if (before) addCtx.current.onSourcesChange(sourcesRef.current.map(x => (x.serviceId === before.id ? { ...x, removed: true } : x)));
      return;
    }
    const svc = s.services.find(sameAcct);
    if (!svc) throw new Error(`Turned on ${account.email}, but the connection did not list it. Reload accounts and try again.`);
    try { addCtx.current.onSourcesChange(addConnection(sourcesRef.current, { type: "apple_mail", serviceId: svc.id }, { services: s.services, harnesses: addCtx.current.harnesses })); }
    catch (e) {
      console.error("scout-sources.apple_mail_add_source_failed", { serviceId: svc.id, message: errText(e) });
      throw new Error(`Turned on ${account.email}, but could not add it as a source: ${errText(e)}`);
    }
  };
  /** Disconnects one connected mailbox from the Add source dialog; its source is hidden the same way the row's Remove does. */
  const disconnectService = async (serviceId: string) => {
    const src = sourcesRef.current.find(x => x.serviceId === serviceId);
    if (src) { await removeService(src, true); return; }
    const r = await act("Could not disconnect", () => api!.disconnect(serviceId));
    if (r) take(r);
  };
  /** Google: an account was connected or removed, or the client id changed. Re-reads the status; the merge effect then creates the `svc-` source. */
  const googleChanged = async () => {
    if (!api) return;
    take(await act("Could not refresh services", () => api.refresh()));
  };
  /** Adds one existing connection (a Composio account or an agent's mailbox) as a source. A failure shows inside the dialog. */
  const addTarget = (t: AddTarget) => {
    try { onSourcesChange(addConnection(sourcesRef.current, t, { services: status?.services ?? [], harnesses })); setAddError(undefined); }
    catch (e) { setAddError(errText(e)); }
  };

  const pill = providerPill(status, busy === "Could not save key");
  const configured = !!status?.configured && !status.error;
  // Unfinished sign-ins live in the Add source dialog, never as rows.
  // Sources of another provider are parked: kept as saved, not listed, not counted. They come back when that provider is active again.
  const activeProvider = activeProviderOf(status);
  const parked = parkedByProvider(sources, activeProvider);
  const parkedCount = parked.reduce((n, p) => n + p.count, 0);
  const listed = listedSources(sources).filter(s => !isParkedSource(s, activeProvider) && !(s.serviceId && status?.services.some(x => x.id === s.serviceId && x.status === "initiated")));
  /** True until the first services status arrived (or failed): the verification result is not known yet, so nothing is "Unverified". */
  const statusLoading = !!api && !status && !error;
  const servicesUnverified = !!api && !statusLoading && (!status?.configured || !status.verified || !!status.error);
  const activeCount = countActiveSources(servicesUnverified ? listed.filter(s => !s.serviceId) : listed);
  const rows = sourceRows(listed, status?.services ?? []);
  const checkAt = lastCheckAt(state.checks.checks);
  const workspaces = [...state.items.workspaces].sort((a, b) => a.order - b.order);
  const projects = assignment?.projects;
  const resolved = (s: Source) => resolveAssignment(s, workspaces, projects);
  const wsIds = new Set(workspaces.map(w => w.id));
  // Inboxes assigned to a project of no workspace sit in their own group; the rest of the unplaced ones are Unassigned.
  const unplaced = rows.filter(r => !r.source.workspaceId || !wsIds.has(r.source.workspaceId));
  const projectOnlyRows = unplaced.filter(r => resolved(r.source).project);
  const unassignedRows = unplaced.filter(r => !resolved(r.source).project);
  const pageRef = useRef<HTMLDivElement>(null);
  // "Assign inboxes" on the Overview lands here: focus the first unassigned inbox's picker as soon as its row exists.
  const unassignedCount = unassignedRows.length;
  useEffect(() => {
    if (!focusFirstUnassigned) return;
    pageRef.current?.querySelector<HTMLElement>('[data-testid="ws-unassigned"] [data-assign-trigger]')?.focus();
    onFocusedUnassigned?.();
  }, [focusFirstUnassigned, unassignedCount, onFocusedUnassigned]);
  const whereOf = (s: Source) => { const a = resolved(s); return a.project ? (a.workspace ? `${a.workspace.name} · ${a.project.name}` : a.project.name) : a.workspace ? a.workspace.name : "Unassigned"; };
  /** Links a source to a group, by the same value the old per-row picker produced. Goes through Scout's state, so a failed write shows in the Scout strip. */
  const linkTo = (sourceId: string, value: string) => {
    const choice = parseAssignmentValue(value);
    onWorkspaceAction({ type: "inbox_move", sourceId, workspaceId: choice.workspaceId, ...(choice.projectId ? { projectId: choice.projectId } : {}) });
  };
  /** Takes the source out of its workspace and project without deleting it: it then shows under Unassigned. */
  const unlink = (s: Source, from: string) => {
    onWorkspaceAction({ type: "inbox_move", sourceId: s.id, workspaceId: undefined });
    notifyRef.current?.({ title: `Unlinked ${s.label} from ${from}`, body: "It is now under Unassigned at the top of this page." });
  };
  const linker = (targetName: string, value: string) => (
    <LinkSourcePicker targetName={targetName} candidates={candidatesFor(value)} onPick={id => linkTo(id, value)} />
  );
  const candidatesFor = (value: string) => rows.filter(r => assignmentValue(resolved(r.source)) !== value).map(r => ({ id: r.source.id, label: r.source.label, where: whereOf(r.source) }));
  /** More projects than this in one workspace: only those with sources are listed, and the rest are reached through "Link to a project…". */
  const MAX_LISTED_PROJECTS = 4;
  const renderWorkspace = (w: { id: string; name: string; color?: string }, wsRows: SourceRow[], testId: string) => {
    const projectOnly = w.id === NO_PROJECT_SECTION_ID;
    const wsValue = projectOnly ? undefined : `w:${w.id}`;
    const valueOf = (p: ScoutProject) => `p:${projectOnly ? "" : w.id}:${p.id}`;
    const direct = wsRows.filter(r => !resolved(r.source).project);
    const own = projectOnly ? assignGroups(workspaces, projects ?? []).noWorkspace : (projects ?? []).filter(p => p.workspaceIds.includes(w.id));
    const withRows = own.map(p => ({ p, rows: wsRows.filter(r => resolved(r.source).project?.id === p.id) }));
    const many = own.length > MAX_LISTED_PROJECTS || projectOnly;
    const subgroups = many ? withRows.filter(g => g.rows.length > 0) : withRows;
    const hidden = many ? withRows.filter(g => g.rows.length === 0).map(g => ({ id: g.p.id, name: g.p.name, value: valueOf(g.p) })) : [];
    return (
      <div className="srcs-ws" key={w.id} data-testid={testId} role="group" aria-label={`Workspace ${w.name}`}>
        <div className="srcs-ws-head">
          {w.color && <span className="srcs-ws-dot" style={{ background: w.color }} aria-hidden="true" />}
          <h3 className="srcs-ws-title">{w.name}</h3>
          <span className="srcs-muted">{wsRows.length} {wsRows.length === 1 ? "source" : "sources"}</span>
          <span className="srcs-ws-link">
            {hidden.length > 0 && assignment && <LinkToProjectPicker groupName={w.name} projects={hidden} candidatesFor={candidatesFor} onPick={linkTo} />}
            {wsValue && assignment && linker(w.name, wsValue)}
          </span>
        </div>
        {wsRows.length === 0 && subgroups.length === 0 && <p className="srcs-ws-hint srcs-muted">No sources linked yet.</p>}
        {direct.length > 0 && <div className="srcs-list">{direct.map(r => renderRow(r))}</div>}
        {subgroups.map(({ p, rows: pRows }) => (
          <div className="srcs-sub" key={p.id} role="group" aria-label={`Project ${p.name}`}>
            <div className="srcs-sub-head">
              <span className="srcs-sub-title">{p.name}</span>
              <span className="srcs-muted">{pRows.length} {pRows.length === 1 ? "source" : "sources"}</span>
              <span className="srcs-ws-link">{linker(p.name, valueOf(p))}</span>
            </div>
            {pRows.length === 0 ? <p className="srcs-ws-hint srcs-muted">No sources linked yet.</p> : <div className="srcs-list">{pRows.map(r => renderRow(r))}</div>}
          </div>
        ))}
      </div>
    );
  };

  const renderRow = ({ source: s, service }: SourceRow, opts: { unassigned?: boolean } = {}) => {
    const Icon = ICON[s.kind] ?? Plug;
    const isService = !!s.serviceId;
    const needsVerification = isService && servicesUnverified;
    const checking = isService && statusLoading;
    const health = s.paused ? undefined : syncHealth(s, now);
    const failed = !needsVerification && !checking && health?.kind === "failed";
    const sync = checking ? "Checking…" : needsVerification ? "Unverified" : failed ? "Sync failed" : service ? SERVICE_STATUS_LABEL[service.status] : s.syncState === "live" ? (s.lastSyncedAt ? "Live" : "Waiting for first pull") : s.syncState === "error" ? "Error" : s.syncState === "paused" ? "Paused" : "Never synced";
    const tone: Tone = checking ? "muted" : failed ? "error" : needsVerification ? "muted" : service ? SERVICE_TONE[service.status] : s.syncState === "error" ? "error" : s.syncState === "live" ? (s.lastSyncedAt ? "ok" : "muted") : "muted";
    const when = s.lastSyncedAt ? relTime(s.lastSyncedAt, now) : undefined;
    const origin = sourceOrigin(s, accounts, service ? providerDisplayName(service.provider) : status && status.provider !== "None" ? providerDisplayName(status.provider) : undefined);
    const badge = originBadge(origin);
    // A check older than the connection says nothing about this row, so it is not shown.
    const rowCheckAt = checkAt && (!isService || !s.lastSyncedAt || checkAt >= s.lastSyncedAt) ? checkAt : undefined;
    const a = resolved(s);
    const linkedName = a.project?.name ?? a.workspace?.name;
    const whenText = when ? `${isService ? "Connected" : "Synced"} ${when}` : "";
    const checkText = rowCheckAt ? `last check ${relTime(rowCheckAt, now)}` : "";
    return (
      <div className="srcs-row" key={s.id} data-testid="source-row" data-paused={s.paused || undefined}>
        <span className="srcs-icon"><Icon size={15} aria-hidden="true" /></span>
        <div className="srcs-main">
          <div className="srcs-titleline">
            <span className="srcs-name" title={s.label}>{s.label}</span>
            <NicknameEditor source={s} onSave={nickname => patchSource(s.id, { nickname })} />
          </div>
          {s.account && !s.label.includes(s.account) && <span className="srcs-muted srcs-account">{s.account}</span>}
          {!opts.unassigned && a.stale && <span className="srcs-assign-stale" role="status" data-testid="assignment-stale">{staleNote(a.stale)}</span>}
          {service?.lastError && <span className="srcs-error-text" role="alert">{service.lastError}</span>}
          {failed && health?.kind === "failed" && <span className="srcs-error-text" role="alert" data-testid="source-sync-error">{health.error ?? "The last sync failed."}{typeof health.at === "number" ? ` (${relTime(health.at, now)})` : ""}</span>}
          {!needsVerification && !checking && health?.kind === "stale" && <span className="srcs-error-text" role="status" data-testid="source-sync-stale">{typeof s.lastSyncedAt === "number" ? `Not synced since ${relTime(s.lastSyncedAt, now)}.` : "Not synced yet."}</span>}
          <span className="srcs-sr" data-testid="source-origin" data-origin={origin.kind}>{badge.text}</span>
        </div>
        {opts.unassigned && (
          <SourceAssign label={s.label} workspaces={assignment ? workspaces : []} projects={projects ?? []} assignment={a} available={!!assignment} placeholder="Assign to…"
            onChange={choice => onWorkspaceAction({ type: "inbox_move", sourceId: s.id, workspaceId: choice.workspaceId, ...(choice.projectId ? { projectId: choice.projectId } : {}) })} />
        )}
        <Tooltip>
          <TooltipTrigger asChild><span className={`srcs-pill ${TONE_CLASS[tone]}`} tabIndex={0} data-testid="source-status">{sync}</span></TooltipTrigger>
          <TooltipContent side="top" sideOffset={6}>{[whenText, checkText, badge.text, badge.tip].filter(Boolean).join(" · ")}</TooltipContent>
        </Tooltip>
        <label className="srcs-pause"><Switch checked={!s.paused} aria-label={`${s.paused ? "Resume" : "Pause"} ${s.label}`} onCheckedChange={on => patchSource(s.id, { paused: !on, ...(isService ? {} : { added: true }) })} /><span className="srcs-muted">{s.paused ? "Off" : "On"}</span></label>
        {isService && confirm === s.id ? (
          <span className="srcs-confirm"><span>Disconnect and remove?</span>
            <button type="button" className="srcs-btn srcs-btn-sm srcs-btn-danger" onClick={() => void removeService(s, !!service)}>Disconnect and remove</button>
            <button type="button" className="srcs-btn srcs-btn-sm" onClick={() => setConfirm(undefined)}>Keep</button></span>
        ) : opts.unassigned ? (
          <Tooltip>
            <TooltipTrigger asChild>
              <Button type="button" variant="ghost" size="icon-sm" className="srcs-trash" aria-label={`Remove ${s.label}`} onClick={() => (isService ? setConfirm(s.id) : patchSource(s.id, { removed: true }))}><Trash2 size={14} aria-hidden="true" /></Button>
            </TooltipTrigger>
            <TooltipContent side="top" sideOffset={6}>Remove source</TooltipContent>
          </Tooltip>
        ) : (
          <Tooltip>
            <TooltipTrigger asChild>
              <Button type="button" variant="ghost" size="icon-sm" className="srcs-trash" aria-label={`Unlink ${s.label} from ${linkedName ?? "its workspace"}`} onClick={() => unlink(s, linkedName ?? "its workspace")}><Trash2 size={14} aria-hidden="true" /></Button>
            </TooltipTrigger>
            <TooltipContent side="top" sideOffset={6}>Unlink from {linkedName ?? "its workspace"}</TooltipContent>
          </Tooltip>
        )}
      </div>
    );
  };

  return (
    <div className="srcs" data-testid="sources-tab" ref={pageRef}>
      {error && <div className="srcs-error" role="alert">{error}</div>}
      {status?.error && <div className="srcs-error" role="alert">Could not verify connected services: {status.error}</div>}
      {status && !status.configured && !status.error && listed.some(s => s.serviceId) &&
        <div className="srcs-error" role="status">Set up the connected services provider to sync these saved sources. <button type="button" className="srcs-btn srcs-btn-sm" onClick={() => { setAddError(undefined); setAddOpen(true); }}>Set up provider</button></div>}

      {parkedCount > 0 && <div className="srcs-muted srcs-parked" role="status" data-testid="parked-sources">{parkedLine(parked, activeProvider)}</div>}
      {rows.length === 0 && <div className="srcs-empty" data-testid="sources-empty">Add a source to start.</div>}
      <TooltipProvider>
      <section aria-label="Connected services" className="srcs-group">
        <div className="srcs-section-head">
          <h2 className="srcs-h2">Sources by workspace</h2><span className="srcs-muted">{activeCount} active</span>
          <div className="srcs-head-actions">
            {onManageWorkspaces && <Button type="button" variant="outline" size="sm" onClick={onManageWorkspaces}>Manage workspaces</Button>}
            <Button type="button" variant="outline" size="sm" aria-haspopup="dialog" onClick={() => { setAddError(undefined); setAddOpen(true); }}><Plus size={14} aria-hidden="true" /> Add source</Button>
            {showRunInflow && <Button type="button" size="sm" disabled={!onRunInflow || activeCount === 0} onClick={onRunInflow}>Run inflow now</Button>}
          </div>
        </div>
        <p className="srcs-ws-intro srcs-muted">{assignment ? "Each source belongs to a workspace or one of its projects. Scout files what it reads there." : "Workspaces and projects come from Freddai and are not available here, so sources cannot be linked."}</p>
        {unassignedRows.length > 0 && (
          <div className="srcs-ws srcs-ws-unassigned" data-testid="ws-unassigned" aria-label="Unassigned sources">
            <div className="srcs-ws-head"><h3 className="srcs-ws-title">Unassigned</h3><span className="srcs-muted">{unassignedRows.length} {unassignedRows.length === 1 ? "source" : "sources"}</span></div>
            <p className="srcs-ws-hint" role="status">Choose a workspace or project for each of these sources. Until you do, they show under Unassigned on the Overview.</p>
            <div className="srcs-list">{unassignedRows.map(r => renderRow(r, { unassigned: true }))}</div>
          </div>
        )}
        {workspaces.map(w => renderWorkspace(w, rows.filter(r => r.source.workspaceId === w.id), `ws-${w.id}`))}
        {(projectOnlyRows.length > 0 || (!!assignment && assignGroups(workspaces, projects ?? []).noWorkspace.length > 0)) && renderWorkspace({ id: NO_PROJECT_SECTION_ID, name: NO_WORKSPACE_PROJECTS_LABEL }, projectOnlyRows, "ws-projects-only")}
      </section>
      </TooltipProvider>

      <AddSourceDialog open={addOpen} onClose={() => setAddOpen(false)} choices={serviceChoices(status?.toolkits)} services={status?.services ?? []} sources={sources} harnesses={harnesses}
        onAdd={addTarget} addError={addError} error={error} configured={configured} hasProvider={!!api} providerDetail={pill.detail} pending={pending} pendingLabel={pending ? status?.toolkits.find(t => t.slug === pending.toolkit)?.label : undefined}
        signInBusy={busy === "Could not start sign-in" || busy === "Could not cancel sign-in"} provider={provider} providerBusy={!!busy} onChangeProvider={p => void changeProvider(p)} onAddImapAccount={addImapAccount} onLoadAppleMailAccounts={loadAppleMailAccounts} onToggleAppleMailAccount={toggleAppleMailAccount} onDisconnectService={disconnectService} googleCommand={googleCommand} onGoogleChanged={googleChanged} openExternal={async u => { await openExternal(u); }}
        onConnect={slug => void connect(slug)} onCancelPending={() => pending && void cancelPending(pending)} onRefreshAgents={onRefreshAgents} onOpenAccounts={onOpenAccounts}
        providerPanel={api ? (
          <details className="srcs-details" open={providerOpen || (!configured && !!status)}>
            <summary onClick={e => { e.preventDefault(); setProviderOpen(o => !o); }}>Connected services provider <span className={`srcs-pill ${TONE_CLASS[pill.tone]}`} data-testid="provider-pill">{pill.label}</span></summary>
            {(providerOpen || (!configured && !!status)) && <>
              <form className="srcs-key" onSubmit={e => { e.preventDefault(); if (key.trim()) void saveKey(); }}>
                <label className="srcs-key-field">
                  <KeyRound size={14} aria-hidden="true" />
                  <input type="password" autoComplete="off" spellCheck={false} aria-label="API key" placeholder={status?.configured ? "Key saved. Paste a new one to replace it" : "Paste your API key"} value={key} onChange={e => setKey(e.target.value)} />
                </label>
                <button type="submit" className="srcs-btn srcs-btn-primary" disabled={!key.trim() || !!busy}>Save key</button>
                {status?.configured && <button type="button" className="srcs-btn" disabled={!!busy} onClick={() => void removeKey()}>Remove key</button>}
              </form>
              <div className="srcs-muted srcs-keynote">Saved keys are stored in the macOS Keychain on your host</div>
            </>}
          </details>
        ) : null} />
    </div>
  );
}
