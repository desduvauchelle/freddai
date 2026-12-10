import { useEffect, useReducer, useRef, useState, type ReactNode } from "react";
import { ArrowLeft, ChevronRight, Loader2, Plus, RefreshCw } from "lucide-react";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@freddai/ui/components/dialog";
import type { Source } from "../types";
import type { SourceHarness } from "../../scout-inbox/types";
import { PROVIDERS, isMacOS, type AppleMailAccount, type ConnectedService, type ProviderId } from "./connectors-client";
import { ImapAccounts } from "./ImapAccounts";
import { GoogleDirectAccounts } from "./GoogleDirectAccounts";
import { AppleMailAccounts } from "./AppleMailAccounts";
import type { GoogleCommand } from "../../../google";
import type { PendingConnect } from "./sources-model";
import { addStepReducer, addStepTitle, groupConnections, NoAgentAccountError, type AddTarget, type ConnectionGroup, type ServiceChoice } from "./add-source-model";
import "./sources.css";

export interface AddSourceDialogProps {
  open: boolean;
  onClose(): void;
  choices: ServiceChoice[];
  services: ConnectedService[];
  sources: Source[];
  harnesses: SourceHarness[];
  /** Adds one existing connection as a Scout source. The dialog stays open. */
  onAdd(target: AddTarget): void;
  /** Why the last add failed, shown inside the dialog. */
  addError?: string;
  /** The page's current error (a failed sign-in, cancel or host call). The page is covered while the dialog is open, so it is repeated here. */
  error?: string;
  /** Composio is usable (a key is saved and accepted). Without it the sign-in button is replaced by the provider setup. */
  configured: boolean;
  /** True when this build has a Composio client at all. */
  hasProvider: boolean;
  /** Why the provider is not usable (a rejected key, a host error). */
  providerDetail?: string;
  pending?: PendingConnect;
  pendingLabel?: string;
  signInBusy: boolean;
  onConnect(slug: string): void;
  onCancelPending(): void;
  /** Re-asks every agent which mailboxes it can reach. Rejects with the reason when it fails. */
  onRefreshAgents?: () => Promise<void>;
  /** Opens Freddai's Accounts settings; offered next to the "No agent account" error. */
  onOpenAccounts?: () => void;
  /** The provider key form, rendered inside the Composio group. */
  providerPanel: ReactNode;
  /** The active connectors provider; undefined while it is still loading. */
  provider?: ProviderId;
  onChangeProvider(p: ProviderId): void;
  /** Disables the picker while a host call is running. */
  providerBusy?: boolean;
  /** Imap: adds a mailbox (or updates its password). Rejects with the backend's error text. */
  onAddImapAccount(email: string, appPassword: string): Promise<void>;
  /** Disconnects one connected mailbox. */
  onDisconnectService(serviceId: string): Promise<void>;
  /** Google (your own OAuth client): the google_* host commands behind the setup form and the sign-in. */
  googleCommand: GoogleCommand;
  /** Google: re-reads the connectors status after an account was connected, removed or the client id changed. Must not throw. */
  onGoogleChanged(): Promise<void>;
  /** Apple Mail: the accounts in the Mail app (connectors_apple_mail_accounts). */
  onLoadAppleMailAccounts(): Promise<{ accounts: AppleMailAccount[] }>;
  /** Apple Mail: turns one Mail account on or off for Scout. Rejects with the backend's error text. */
  onToggleAppleMailAccount(account: AppleMailAccount, enabled: boolean): Promise<void>;
  openExternal(url: string): Promise<unknown> | unknown;
}

/** Account panels by provider, rendered under the provider's rows. A provider with addAccounts "form" or "browser" needs an entry. */
type PanelProps = AddSourceDialogProps & { slug: string; choice: ServiceChoice; group: ConnectionGroup };
const ACCOUNT_PANELS: Partial<Record<ConnectionGroup["kind"], (p: PanelProps) => ReactNode>> = {
  composio: p => <ComposioExtras {...p} />,
  imap: p => <ImapAccounts group={p.group} services={p.services} slug={p.slug} onAddImapAccount={p.onAddImapAccount} onDisconnectService={p.onDisconnectService} openExternal={p.openExternal}
    onAddSource={serviceId => p.onAdd({ type: "imap", serviceId })} />,
  google: p => <GoogleDirectAccounts group={p.group} services={p.services} command={p.googleCommand} onGoogleChanged={p.onGoogleChanged} onDisconnectService={p.onDisconnectService} openExternal={p.openExternal}
    onAddSource={serviceId => p.onAdd({ type: "google", serviceId })} />,
  apple_mail: p => <AppleMailAccounts loadAccounts={p.onLoadAppleMailAccounts} onToggle={p.onToggleAppleMailAccount} />,
};

/** The provider picker: every provider in the descriptor table, each with what it needs. */
function ProviderPicker({ provider, busy, onChange }: { provider?: ProviderId; busy?: boolean; onChange(p: ProviderId): void }) {
  const current = provider ?? "composio";
  return (
    <fieldset className="srcs-provider" disabled={!provider || busy}>
      <legend>How Scout connects to your mailbox</legend>
      {PROVIDERS.filter(d => d.id !== "apple_mail" || isMacOS() || current === "apple_mail").map(d => (
        <label key={d.id} className="srcs-provider-opt">
          <input type="radio" name="connectors-provider" value={d.id} checked={current === d.id} onChange={() => { if (d.id !== current) onChange(d.id); }} />
          <span><span className="srcs-name">{d.name}</span><span className="srcs-muted">{d.description}</span></span>
        </label>
      ))}
    </fieldset>
  );
}

export function AddSourceDialog(p: AddSourceDialogProps) {
  const [step, dispatch] = useReducer(addStepReducer, { step: "services" });
  const wasOpen = useRef(false);
  // Every opening starts at step 1; closing keeps nothing.
  useEffect(() => { if (p.open && !wasOpen.current) dispatch({ type: "back" }); wasOpen.current = p.open; }, [p.open]);
  const title = addStepTitle(step, p.choices);
  const choice = step.step === "connections" ? p.choices.find(c => c.slug === step.slug) ?? { slug: step.slug, label: step.slug } : undefined;
  return (
    <Dialog open={p.open} onOpenChange={o => { if (!o) p.onClose(); }}>
      <DialogContent className="srcs-dialog" data-testid="add-source-dialog">
        <div className="srcs-dialog-head">
          {step.step === "connections" && <button type="button" className="srcs-btn srcs-btn-sm" onClick={() => dispatch({ type: "back" })}><ArrowLeft size={13} aria-hidden="true" /> Back</button>}
          <DialogTitle className="srcs-dialog-title">{title}</DialogTitle>
        </div>
        <DialogDescription className="srcs-muted srcs-dialog-desc">
          {step.step === "services" ? "Pick the service, then choose which account to add." : `Add the ${choice!.label} accounts Scout should read.`}
        </DialogDescription>
        <div className="srcs-dialog-body">
          <ProviderPicker provider={p.provider} busy={p.providerBusy} onChange={p.onChangeProvider} />
          {step.step === "services"
            ? <ul className="srcs-svc-list" aria-label="Services">{p.choices.map(c => (
                <li key={c.slug}><button type="button" className="srcs-svc" onClick={() => dispatch({ type: "choose", slug: c.slug })}>{c.label}<ChevronRight size={14} aria-hidden="true" /></button></li>
              ))}</ul>
            : <Connections {...p} slug={step.slug} choice={choice!} />}
        </div>
        <div className="srcs-dialog-foot"><button type="button" className="srcs-btn srcs-btn-primary" onClick={p.onClose}>Done</button></div>
      </DialogContent>
    </Dialog>
  );
}

function Connections(p: AddSourceDialogProps & { slug: string; choice: ServiceChoice }) {
  const groups = groupConnections({ slug: p.slug, provider: p.provider ?? "composio", label: p.choice.label, services: p.services, harnesses: p.harnesses, sources: p.sources });
  const [refreshing, setRefreshing] = useState(false);
  const [refreshError, setRefreshError] = useState<string | undefined>();
  const [needsAccount, setNeedsAccount] = useState(false);
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const refresh = async () => {
    if (!p.onRefreshAgents) return;
    setRefreshing(true); setRefreshError(undefined); setNeedsAccount(false);
    try { await p.onRefreshAgents(); }
    catch (e) { if (alive.current) { setRefreshError(`Could not refresh agent connections: ${e instanceof Error ? e.message : String(e)}`); setNeedsAccount(e instanceof NoAgentAccountError); } }
    finally { if (alive.current) setRefreshing(false); }
  };
  const hasAgents = groups.some(g => g.kind === "agent");
  return (
    <>
      {p.addError && <div className="srcs-error srcs-error-inline" role="alert">{p.addError}</div>}
      {p.error && <div className="srcs-error srcs-error-inline" role="alert">{p.error}</div>}
      {p.provider === "none" && <div className="srcs-muted srcs-keynote">Mailbox connection is off. Pick a connection above to add mailboxes.</div>}
      {groups.map(g => (
        <section key={g.id} className="srcs-group-box" aria-label={g.title} data-testid={`group-${g.kind}`}>
          <div className="srcs-group-title">{g.title}</div>
          {g.kind !== "imap" && g.kind !== "google" && g.kind !== "apple_mail" && <GroupRows g={g} onAdd={p.onAdd} />}
          {g.kind !== "agent" && ACCOUNT_PANELS[g.kind]?.({ ...p, group: g })}
        </section>
      ))}
      {hasAgents && p.onRefreshAgents && (
        <div className="srcs-refresh">
          <button type="button" className="srcs-btn srcs-btn-sm" disabled={refreshing} onClick={() => void refresh()}>
            {refreshing ? <Loader2 size={12} className="srcs-spin" aria-hidden="true" /> : <RefreshCw size={12} aria-hidden="true" />} Refresh agent connections
          </button>
          {refreshError && <div className="srcs-error srcs-error-inline" role="alert">{refreshError}{needsAccount && p.onOpenAccounts && <> <button type="button" className="srcs-btn srcs-btn-sm" onClick={p.onOpenAccounts}>Open Accounts</button></>}</div>}
        </div>
      )}
    </>
  );
}

function GroupRows({ g, onAdd }: { g: ConnectionGroup; onAdd(t: AddTarget): void }) {
  return (
    <>
      {g.error && <div className="srcs-error srcs-error-inline" role="alert">{g.error}</div>}
      {g.candidates.length > 0 && (
        <ul className="srcs-conn-list">{g.candidates.map(c => (
          <li key={c.key} className="srcs-conn" data-testid="connection-row">
            <span className="srcs-conn-who"><span className="srcs-name" title={c.title}>{c.title}</span>{c.detail && <span className="srcs-muted srcs-account">{c.detail}</span>}</span>
            {c.added
              ? <button type="button" className="srcs-btn srcs-btn-sm" disabled aria-label={`${c.title} is added`}>Added</button>
              : <button type="button" className="srcs-btn srcs-btn-sm" aria-label={`Add ${c.title}`} onClick={() => onAdd(c.target)}><Plus size={13} aria-hidden="true" /></button>}
          </li>
        ))}</ul>
      )}
      {g.empty && !g.error && g.candidates.length === 0 && <div className="srcs-muted srcs-conn-empty">{g.empty}</div>}
    </>
  );
}

/** Under the Composio rows: the new-account sign-in (or its waiting state) and the provider setup. */
function ComposioExtras(p: PanelProps) {
  const waiting = p.pending && p.pending.toolkit === p.slug;
  return (
    <div className="srcs-composio-extras">
      {p.hasProvider && p.providerDetail && <div className="srcs-error srcs-error-inline" role="alert">{p.providerDetail}</div>}
      {!p.hasProvider ? <div className="srcs-muted srcs-keynote">Connecting a new account needs Composio, which is not available in this build.</div> : waiting ? (
        <div className="srcs-waiting" role="status" data-testid="connect-waiting">
          <Loader2 size={14} className="srcs-spin" aria-hidden="true" />
          <span>Waiting for {p.pendingLabel ?? p.choice.label} sign-in in your browser…</span>
          <button type="button" className="srcs-btn srcs-btn-sm" onClick={p.onCancelPending}>Cancel</button>
        </div>
      ) : (
        <button type="button" className="srcs-btn srcs-btn-sm srcs-connect-new" disabled={!p.configured || p.signInBusy || (!!p.pending && p.pending.toolkit !== p.slug)} onClick={() => p.onConnect(p.slug)}>
          <Plus size={13} aria-hidden="true" /> Connect a new account with Composio
        </button>
      )}
      {!p.configured && p.hasProvider && <div className="srcs-muted srcs-keynote">Add your key below to connect accounts with Composio.</div>}
      {p.providerPanel}
    </div>
  );
}
