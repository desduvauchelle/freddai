import { useCallback, useEffect, useRef, useState } from "react";
import { Loader2, RefreshCw } from "lucide-react";
import type { AppleMailAccount } from "./connectors-client";
import "./sources.css";

export const APPLE_MAIL_PERMISSION_HINT = "To allow it, open System Settings → Privacy & Security → Automation, find Scout, and switch on Mail.";
export const APPLE_MAIL_EMPTY = "No accounts found in Mail. Add one in System Settings → Internet Accounts, then reload.";
export const APPLE_MAIL_LIMITS = "Scout works through the Mail app, so Mail opens in the background. Replies written with formatting are sent as plain text, and labels are not available.";
const isPermissionError = (m: string) => /not allowed|not authori[sz]ed|permission|automation|-1743/i.test(m);
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

export interface AppleMailAccountsProps {
  /** Reads the accounts in the Mail app. Rejects with the backend's `apple_mail: ...` text. */
  loadAccounts(): Promise<{ accounts: AppleMailAccount[] }>;
  /** Turns one account on or off for Scout (and adds or hides its source). Rejects with the backend's text, which is shown as it is. */
  onToggle(account: AppleMailAccount, enabled: boolean): Promise<void>;
}

/** Under the Apple Mail rows: the accounts in the Mail app, each with a switch for whether Scout uses it. */
export function AppleMailAccounts({ loadAccounts, onToggle }: AppleMailAccountsProps) {
  const [accounts, setAccounts] = useState<AppleMailAccount[] | undefined>();
  const [loadError, setLoadError] = useState<string | undefined>();
  const [pending, setPending] = useState<ReadonlySet<string>>(new Set());
  const [toggleError, setToggleError] = useState<string | undefined>();
  const busy = useRef(new Set<string>());
  const alive = useRef(true);
  const run = useRef(0);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);

  const load = useCallback(async () => {
    const mine = ++run.current;
    setAccounts(undefined); setLoadError(undefined); setToggleError(undefined);
    try {
      const r = await loadAccounts();
      if (alive.current && mine === run.current) setAccounts(r.accounts);
    } catch (e) {
      console.error("scout-sources.apple_mail_accounts_failed", { message: errText(e) });
      if (alive.current && mine === run.current) setLoadError(errText(e));
    }
  }, [loadAccounts]);
  useEffect(() => { void load(); }, [load]);

  const toggle = async (a: AppleMailAccount, enabled: boolean) => {
    if (busy.current.has(a.id)) return;
    busy.current.add(a.id);
    setPending(new Set(busy.current)); setToggleError(undefined);
    setAccounts(list => list?.map(x => (x.id === a.id ? { ...x, enabled } : x)));
    try { await onToggle(a, enabled); }
    catch (e) {
      console.error("scout-sources.apple_mail_toggle_failed", { account: a.id, enabled, message: errText(e) });
      if (alive.current) { setAccounts(list => list?.map(x => (x.id === a.id ? { ...x, enabled: a.enabled } : x))); setToggleError(errText(e)); }
    } finally { busy.current.delete(a.id); if (alive.current) setPending(new Set(busy.current)); }
  };

  return (
    <div className="srcs-imap srcs-applemail">
      {!accounts && !loadError && (
        <div className="srcs-waiting" role="status" data-testid="apple-mail-loading">
          <Loader2 size={14} className="srcs-spin" aria-hidden="true" />
          <span>Loading your Mail accounts… macOS may ask whether Scout can control Mail. Choose Allow.</span>
        </div>
      )}
      {loadError && (
        <div className="srcs-imap">
          <div className="srcs-error srcs-error-inline" role="alert">{loadError}</div>
          {isPermissionError(loadError) && <div className="srcs-muted srcs-keynote" data-testid="apple-mail-hint">{APPLE_MAIL_PERMISSION_HINT}</div>}
          <div><button type="button" className="srcs-btn srcs-btn-sm" onClick={() => void load()}>Try again</button></div>
        </div>
      )}
      {accounts && accounts.length === 0 && <div className="srcs-muted srcs-conn-empty">{APPLE_MAIL_EMPTY}</div>}
      {accounts && accounts.length > 0 && (
        <ul className="srcs-conn-list" aria-label="Accounts in Mail">{accounts.map(a => (
          <li key={a.id} className="srcs-conn" data-testid="connection-row">
            <label className="srcs-conn-who srcs-applemail-opt">
              <input type="checkbox" checked={a.enabled} disabled={pending.has(a.id)} aria-label={`Use ${a.email} in Scout`} onChange={e => void toggle(a, e.target.checked)} />
              <span><span className="srcs-name" title={a.name}>{a.name}</span><span className="srcs-muted srcs-account">{a.email}</span></span>
            </label>
            {pending.has(a.id) && <span className="srcs-muted srcs-account" role="status"><Loader2 size={12} className="srcs-spin" aria-hidden="true" /> Saving…</span>}
          </li>
        ))}</ul>
      )}
      {toggleError && <div className="srcs-error srcs-error-inline" role="alert">{toggleError}</div>}
      {accounts && <div><button type="button" className="srcs-btn srcs-btn-sm" onClick={() => void load()}><RefreshCw size={12} aria-hidden="true" /> Reload accounts</button></div>}
      <div className="srcs-muted srcs-keynote">{APPLE_MAIL_LIMITS}</div>
    </div>
  );
}
