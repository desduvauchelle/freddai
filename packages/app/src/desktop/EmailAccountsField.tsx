import { useEffect, useId, useState } from "react";
import { Plus, X } from "lucide-react";
import { Button } from "@freddai/ui/components/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@freddai/ui/components/dropdown-menu";
import { emailFollowupsStatus, errorText, type FollowupSource, type GoogleAccount, type GoogleCommand } from "../google";
import { useGoogleAccounts } from "./GoogleAccounts";
import { tauriConnectorsApi, type ConnectorsApi, type ConnectorsStatus } from "../connectors-client";
import { tauriAppleMailApi, type AppleMailApi } from "../apple-mail-client";

/** An account a containing workspace already assigns; shown in the list but not removable here. */
export type InheritedAccount = string | { account: string; workspace: string };

const norm = (email: string) => email.trim().toLowerCase();
/** Lowercase, trimmed, deduped, blanks dropped; the only shape ever sent to the host. */
export const normalizeEmailAccounts = (list: readonly string[]) => [...new Set(list.map(norm).filter(Boolean))];

const hasGmail = (a: GoogleAccount) => a.services.includes("gmail");

/** A connected account that can provide email but that follow-up polling cannot read yet (the host only polls Google accounts with Gmail). With an `email` it can be linked (the host stores any address and polling skips it); without one (Apple Mail) it is not linkable. */
export type OtherEmailSource = { id: string; label: string; detail?: string; reason: string; email?: string };

const NOT_POLLED = "Connected, but follow-up suggestions only read Google accounts with Gmail for now";
const isEmailToolkit = (status: ConnectorsStatus, slug: string) => {
  const toolkit = status.toolkits.find(t => t.slug === slug);
  return toolkit ? toolkit.kinds.includes("email") : /mail|outlook/i.test(slug);
};
/** Active service connections (e.g. Composio) that provide email and are not already a connected Google Gmail account. Pure, for tests. */
export function emailServiceSources(status: ConnectorsStatus | null, googleEmails: ReadonlySet<string>): OtherEmailSource[] {
  if (!status) return [];
  return status.services
    .filter(s => s.status === "active" && isEmailToolkit(status, s.toolkit) && !(s.account && googleEmails.has(norm(s.account))))
    .map(s => ({ id: `service:${s.id}`, label: s.account || s.label, detail: s.account ? s.label : undefined, reason: NOT_POLLED, email: s.account && s.account.includes("@") ? norm(s.account) : undefined }));
}

/** Extra account sources beyond Google; desktop passes the Tauri clients, companions pass none. */
export type EmailSources = { connectors?: ConnectorsApi; appleMail?: AppleMailApi };
export const desktopEmailSources: EmailSources = { connectors: tauriConnectorsApi, appleMail: tauriAppleMailApi };

/**
 * Every connected account that can provide email: Google accounts and connector services with an address (linkable), plus Apple Mail (no address, not linkable).
 * Failures are returned and logged, never swallowed.
 */
export function useEmailAccountChoices(command: GoogleCommand | undefined, enabled: boolean, sources: EmailSources = {}) {
  const live = !!command && enabled;
  const noop: GoogleCommand = async () => ({ accounts: [] });
  const { accounts, error: accountsError } = useGoogleAccounts(command ?? noop, live);
  const [status, setStatus] = useState<FollowupSource[] | undefined>(undefined), [statusError, setStatusError] = useState("");
  const [services, setServices] = useState<ConnectorsStatus | null>(null), [servicesError, setServicesError] = useState("");
  const [appleMail, setAppleMail] = useState<OtherEmailSource | null>(null), [appleError, setAppleError] = useState("");
  const { connectors, appleMail: appleApi } = sources;
  useEffect(() => {
    if (!live || !command) return;
    let active = true;
    emailFollowupsStatus(command).then(value => { if (active) { setStatus(value.sources); setStatusError(""); } })
      .catch(e => { if (active) { setStatusError(errorText(e)); console.error(JSON.stringify({ event: "desktop.email_accounts_followups_status_failed", error: errorText(e) })); } });
    return () => { active = false; };
  }, [live, command]);
  useEffect(() => {
    if (!live || !connectors) return;
    let active = true;
    connectors.status().then(value => { if (active) { setServices(value); setServicesError(""); } })
      .catch(e => { if (active) { setServicesError(`Connected services could not be read: ${errorText(e)}`); console.error(JSON.stringify({ event: "desktop.email_accounts_services_failed", error: errorText(e) })); } });
    return () => { active = false; };
  }, [live, connectors]);
  useEffect(() => {
    if (!live || !appleApi) return;
    let active = true;
    appleApi.status().then(value => {
      if (!active) return;
      setAppleError("");
      setAppleMail(value.supported && value.enabled && value.access === "granted"
        ? { id: "apple-mail", label: "Apple Mail", detail: value.accounts != null ? `${value.accounts} ${value.accounts === 1 ? "account" : "accounts"}` : undefined, reason: "Read-only on this Mac; follow-up suggestions do not read Apple Mail yet" } : null);
    }).catch(e => { if (active) { setAppleError(`Apple Mail could not be read: ${errorText(e)}`); console.error(JSON.stringify({ event: "desktop.email_accounts_apple_mail_failed", error: errorText(e) })); } });
    return () => { active = false; };
  }, [live, appleApi]);
  const googleEmails = new Set((accounts ?? []).filter(hasGmail).map(a => norm(a.email)));
  const others = [...emailServiceSources(services, googleEmails), ...(appleMail ? [appleMail] : [])];
  useEffect(() => {
    if (!live || accounts === null) return;
    console.info(JSON.stringify({ event: "desktop.email_accounts_sources", google: accounts.length, googleWithGmail: googleEmails.size, services: services?.services.length ?? null, serviceEmail: others.length - (appleMail ? 1 : 0), appleMail: !!appleMail }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [live, accounts, services, appleMail]);
  return { accounts: live ? accounts : null, status, others, loading: live && accounts === null && !accountsError, error: [accountsError, statusError, servicesError, appleError].filter(Boolean).join(" ") };
}

export type EmailAccountsFieldProps = {
  value: string[]; onChange(next: string[]): void;
  accounts: GoogleAccount[];
  inherited?: InheritedAccount[];
  status?: FollowupSource[];
  /** "workspace" changes the helper wording. */
  variant?: "project" | "workspace";
  disabled?: boolean;
  /** Opens Settings → Connected accounts; hides the button when omitted. */
  onOpenAccounts?: () => void;
  /** Other connected email sources (connector services, Apple Mail). Those with an address can be linked from the add menu. */
  others?: OtherEmailSource[];
  /** True while the account lists load: the empty state is withheld. */
  loading?: boolean;
  /** Shown as an alert when accounts or status could not be loaded. */
  loadError?: string;
  /** Distinguishes several fields on one screen (aria ids, group name). */
  label?: string;
};

type Row = { email: string; account?: GoogleAccount; service?: OtherEmailSource; inheritedFrom?: string; locked: boolean };
type Choice = { email: string; detail: string };

export function EmailAccountsField({ value, onChange, accounts, inherited = [], status = [], variant = "project", disabled, onOpenAccounts, loadError, label, others = [], loading = false }: EmailAccountsFieldProps) {
  const id = useId();
  const assigned = normalizeEmailAccounts(value);
  const locks = new Map<string, string>();
  for (const item of inherited) {
    const email = norm(typeof item === "string" ? item : item.account);
    if (email && !locks.has(email)) locks.set(email, typeof item === "string" ? "a workspace" : `workspace ${item.workspace}`);
  }
  const byEmail = new Map(accounts.map(a => [norm(a.email), a]));
  const serviceByEmail = new Map(others.filter(o => o.email).map(o => [norm(o.email!), o]));
  const gmailAccounts = accounts.filter(hasGmail);
  // Only what is linked: direct entries first, then inherited ones. Nothing connected-but-unlinked is listed.
  const emails = [...new Set([...assigned, ...locks.keys()])];
  const rows: Row[] = emails.map(email => ({ email, account: byEmail.get(email), service: serviceByEmail.get(email), inheritedFrom: locks.get(email), locked: locks.has(email) }));
  // Everything connected that could still be added.
  const taken = new Set(emails);
  const choices: Choice[] = [];
  for (const a of gmailAccounts) { const email = norm(a.email); if (!taken.has(email)) { taken.add(email); choices.push({ email, detail: a.name && a.name !== a.email ? a.name : "" }); } }
  for (const o of others) if (o.email && !taken.has(norm(o.email))) { taken.add(norm(o.email)); choices.push({ email: norm(o.email), detail: o.detail ?? "" }); }
  const anyConnected = gmailAccounts.length > 0 || others.some(o => o.email);
  const statusOf = new Map(status.map(s => [norm(s.account), s]));
  const scope = variant === "workspace" ? "the projects in this workspace" : "this project";
  const name = label ?? "Email accounts";
  const add = (email: string) => onChange(normalizeEmailAccounts([...assigned, email]));
  const remove = (email: string) => onChange(normalizeEmailAccounts(assigned.filter(a => a !== email)));
  const warning = (r: Row) => {
    if (!r.account) return r.service ? "" : "Not connected";
    if (!hasGmail(r.account)) return "Gmail is not connected for this account";
    if (r.account.status === "needs_reauth") return "Needs sign-in again";
    if (r.account.status === "error") return "Account error";
    return "";
  };
  return <div role="group" aria-labelledby={`${id}-label`} aria-describedby={`${id}-help`} className="grid min-w-0 gap-2">
    <div className="flex min-w-0 items-center justify-between gap-2">
      <span id={`${id}-label`} className="min-w-0 text-sm font-medium">{name}</span>
      <DropdownMenu>
        <DropdownMenuTrigger asChild><Button type="button" variant="ghost" size="icon" aria-label="Add email account" title="Add email account" disabled={disabled}><Plus size={16} /></Button></DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="max-w-[min(22rem,calc(100vw-2rem))]">
          {loading && <DropdownMenuItem disabled>Loading connected accounts…</DropdownMenuItem>}
          {!loading && !anyConnected && <DropdownMenuItem disabled>No email accounts connected yet</DropdownMenuItem>}
          {!loading && anyConnected && !choices.length && <DropdownMenuItem disabled>All connected accounts are already added</DropdownMenuItem>}
          {choices.map(c => <DropdownMenuItem key={c.email} onSelect={() => add(c.email)}>
            <span className="min-w-0 break-words [overflow-wrap:anywhere]"><span className="font-medium">{c.email}</span>{c.detail && <span className="text-muted-foreground"> · {c.detail}</span>}</span>
          </DropdownMenuItem>)}
          {onOpenAccounts && <><DropdownMenuSeparator /><DropdownMenuItem onSelect={onOpenAccounts}>Open Connected accounts</DropdownMenuItem></>}
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
    <p id={`${id}-help`} className="capture-help m-0">Agents in {scope} use these accounts as their mailbox by default, and new mail on them can suggest follow-up tasks that wait for your OK in Master Chief&apos;s Waiting tab. Agents can still use another connected mailbox when the work needs it, and that is flagged.</p>
    {loadError && <p role="alert" className="m-0 rounded-md bg-destructive/10 px-3 py-2 text-sm text-destructive">{loadError}</p>}
    {loading && <p role="status" className="capture-help m-0">Loading connected accounts…</p>}
    {!rows.length && <p className="capture-help m-0">No email accounts linked. Use + to add one.</p>}
    {rows.length > 0 && <ul className="m-0 grid list-none gap-2 p-0" aria-label={`Linked ${name.toLowerCase()}`}>
      {rows.map(r => {
        const state = statusOf.get(r.email);
        const warn = warning(r);
        const detail = r.account?.name && r.account.name !== r.email ? r.account.name : r.service?.detail ?? "";
        const serviceOnly = !r.account && !!r.service;
        return <li key={r.email} className="grid min-w-0 gap-1">
          <div className="flex min-w-0 items-start gap-2 text-sm">
            <span className="min-w-0 flex-1 break-words [overflow-wrap:anywhere]">
              <span className="font-medium">{r.email}</span>
              {detail && <span className="text-muted-foreground"> · {detail}</span>}
              {r.inheritedFrom && <span className="text-muted-foreground"> · from {r.inheritedFrom}</span>}
            </span>
            {!r.locked && <Button type="button" variant="ghost" size="icon" className="-my-1 size-7 shrink-0" aria-label={`Remove ${r.email}`} title={`Remove ${r.email}`} disabled={disabled} onClick={() => remove(r.email)}><X size={14} /></Button>}
          </div>
          {warn && <p className="m-0 text-sm text-destructive" role="status">{warn}{r.account?.status === "error" && r.account.lastError ? `: ${r.account.lastError}` : ""}</p>}
          {serviceOnly && <p className="capture-help m-0">Linked. Follow-up suggestions only read Google accounts with Gmail for now</p>}
          {!serviceOnly && state?.last_error && <p role="alert" className="m-0 rounded-md bg-destructive/10 px-3 py-2 text-sm text-destructive">{state.last_error}</p>}
          {!serviceOnly && !!state && state.pending > 0 && <p className="capture-help m-0">{state.pending} waiting to be checked</p>}
        </li>;
      })}
    </ul>}
  </div>;
}

/** The field wired to the host's accounts and follow-up status; `command` undefined (no host) renders the empty state. */
export function ConnectedEmailAccountsField({ command, enabled = true, sources, ...props }: Omit<EmailAccountsFieldProps, "accounts" | "status" | "loadError" | "others" | "loading"> & { command?: GoogleCommand; enabled?: boolean; sources?: EmailSources }) {
  const { accounts, status, error, others, loading } = useEmailAccountChoices(command, enabled, sources);
  return <EmailAccountsField {...props} accounts={accounts ?? []} status={status} others={others} loading={loading} loadError={error || undefined} />;
}
