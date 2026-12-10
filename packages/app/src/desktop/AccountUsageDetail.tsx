import { UsageRing } from "./UsageRing";
import { usageSummary, type UsageWindow } from "./usage";
import { agentDisplayName } from "./types";
import { availableResets, resetExpiry, resetOutcome, type ResetCredits } from "./reset-credits";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Button } from "@freddai/ui/components/button";
import { RefreshCw } from "lucide-react";
import { canReconnect } from "./reconnect";
import { ReconnectButton } from "./ReconnectButton";
import { needsReconnect, reportUsageResult, useAccountAuthStore } from "./accountAuth";
import type { Account, Database } from "./types";

type Usage = {
  windows: UsageWindow[];
  plan: string | null;
  checked_at: number;
  reset_credits?: ResetCredits | null;
};
type Result = { usage?: Usage; error?: string };
/**
 * Polled usage detail for every account (remaining %, reset times, per-model rings, Codex banked resets).
 * `toolbar` is the status + Refresh control; `renderUsage(account)` is the body shown inside an account row.
 */
export function useAccountUsageDetail(db: Database, native: boolean): { toolbar: ReactNode; notice: ReactNode; renderUsage: (account: Account) => ReactNode } {
  const [results, setResults] = useState<Record<string, Result>>({});
  const authOf = useAccountAuthStore();
  const [loading, setLoading] = useState(false);
  const [now, setNow] = useState(Date.now());
  const [refresh, setRefresh] = useState(0);
  const [confirmReset, setConfirmReset] = useState<{ account: string; credit: string } | null>(null);
  const [usingReset, setUsingReset] = useState(false);
  const [resetMessage, setResetMessage] = useState("");
  const resetLock = useRef(false);
  const retryKeys = useRef<Record<string, string>>({});
  const request = useRef(0);
  async function useReset(account: string, credit: string) {
    if (resetLock.current) return;
    resetLock.current = true;
    setUsingReset(true);
    setResetMessage("");
    const retryId = JSON.stringify([account, credit]);
    const key = retryKeys.current[retryId] ||= crypto.randomUUID();
    try {
      const outcome = await invoke<string>("consume_reset", { account, creditId: credit, idempotencyKey: key });
      setResetMessage(resetOutcome(outcome));
      // Definitive non-redemptions may be retried later as a new logical attempt.
      if (outcome === "nothingToReset" || outcome === "noCredit") delete retryKeys.current[retryId];
      setConfirmReset(null);
      setRefresh(n => n + 1);
      window.dispatchEvent(new Event("freddai:usage-refresh"));
    } catch (e) {
      if (String(e).includes("Unknown host command")) {
        setResetMessage("The background host needs an update to use resets. Save your draft, quit Scout (⌘Q), then reopen it from Applications and try again.");
      } else setResetMessage(`Could not confirm the reset: ${String(e)}. Refresh usage before retrying. A retry will reuse the same request key.`);
    } finally {
      resetLock.current = false;
      setUsingReset(false);
    }
  }
  const ids = db.accounts.map(a => a.id).join("|");
  useEffect(() => {
    const serial = ++request.current;
    let cancelled = false;
    setLoading(true);

    void Promise.all(db.accounts.map(async account => {
      if (account.provider === "ollama" || account.provider === "openrouter") return;
      let result: Result;
      if (!native) result = { error: "Open the desktop app to retrieve account usage." };
      else {
        try { result = { usage: await invoke<Usage>("account_usage", { account: account.id }) }; }
        catch (e) { result = { error: String(e) }; }
      }
      if (native) reportUsageResult(account.id, result.error);
      if (!cancelled && request.current === serial)
        setResults(previous => ({ ...previous, [account.id]: result.usage ? result : { ...previous[account.id], ...result } }));
    })).finally(() => {
      if (!cancelled && request.current === serial) { setLoading(false); setNow(Date.now()); }
    });
    return () => { cancelled = true; };
  }, [ids, native, refresh]);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 30000);
    return () => clearInterval(timer);
  }, []);
  const toolbar = <div className="account-overview-tools">
      <span role="status">{loading ? "Updating usage…" : "Usage reported by your providers"}</span>
      <Button variant="ghost" size="sm" disabled={loading || usingReset || !native || !db.accounts.length} onClick={() => { setRefresh(n => n + 1); window.dispatchEvent(new Event("freddai:usage-refresh")); }}>
        <RefreshCw size={13}/> Refresh
      </Button>
    </div>;
  const renderUsage = (account: Account): ReactNode => {
    const result = results[account.id];
    const usage = result?.usage;
    return <div className="account-usage-detail" aria-label={`${agentDisplayName(account)} usage`} role="group">
      {usage?.plan && <span className="account-usage-plan">{usage.plan}</span>}
      {account.provider === "ollama" || account.provider === "openrouter" ? <div className="account-usage-window"><UsageRing remaining={100} color={account.color} size={46}/><strong>{account.provider === "openrouter" ? "Pay per use" : "Unlimited"}</strong></div> : usage ? <>
        {result?.error && <p role="status">Last known reading · {result.error}</p>}
        {usageSummary(usage.windows, now).lines.map((line, index) => {
          const remaining = line.remaining;
          return <div className="account-usage-window" key={index}>
            <UsageRing remaining={remaining} color={account.color} size={46}
              label={`${agentDisplayName(account)}, ${line.label}, remaining capacity`}/>
            <div className="account-usage-window-copy">
              <div><span>{line.label}</span><strong>{remaining === null ? "Remaining capacity unavailable" : `${Math.round(remaining)}% left`}</strong></div>
              <p>{line.resetText}</p>
            </div>
          </div>;
        })}
        {!usage.windows.length && <p className="capture-help">Usage limits unavailable</p>}
        {account.provider === "codex" && <div className="account-reset-credits">
          <strong>Banked free resets</strong>
          {usage.reset_credits ? <>
            <p>{usage.reset_credits.available_count} available</p>
            {!!availableResets(usage.reset_credits).length && <ul>
              {availableResets(usage.reset_credits).map(credit => <li key={credit.id}>
                <span>{credit.title || "Rate-limit reset"}</span>
                <span>{resetExpiry(credit, now)}</span>
                {confirmReset?.account === account.id && confirmReset.credit === credit.id ?
                  <div className="reset-confirm" role="group" aria-label={`Use reset for ${agentDisplayName(account)}`}>
                    <p>Use this banked reset for {agentDisplayName(account)}? This consumes one reset if a usage limit is eligible.</p>
                    <Button size="sm" disabled={usingReset || loading} onClick={() => void useReset(account.id, credit.id)}>{usingReset ? "Using reset…" : "Confirm use reset"}</Button>
                    <Button size="sm" variant="ghost" disabled={usingReset} onClick={() => setConfirmReset(null)}>Cancel</Button>
                  </div> :
                  <Button size="sm" variant="outline" disabled={!native || loading || usingReset || usage.reset_credits!.available_count === 0 || (credit.expires_at !== null && credit.expires_at * 1000 <= now)}
                    aria-label={`Use ${credit.title || "reset"} for ${agentDisplayName(account)}`}
                    onClick={() => { setResetMessage(""); setConfirmReset({ account: account.id, credit: credit.id }); }}>Use reset</Button>}
              </li>)}
            </ul>}
            {usage.reset_credits.available_count > availableResets(usage.reset_credits).length &&
              <p className="capture-help">Expiry details unavailable for {usage.reset_credits.available_count - availableResets(usage.reset_credits).length} reset(s).</p>}
          </> : <p className="capture-help">Reset balance and expiry dates unavailable from this account or CLI.</p>}
        </div>}
        <small>Times shown in {Intl.DateTimeFormat().resolvedOptions().timeZone} · Updated {new Date(usage.checked_at).toLocaleTimeString([], { timeZoneName: "short" })}</small>
      </> : <div className="account-usage-unavailable" role="status">
        <strong>{result ? "Usage unavailable" : "Loading usage…"}</strong>
        <p>{result?.error || "Retrieving usage and reset times."}</p>
        {result?.error && canReconnect(account.provider) && needsReconnect(authOf(account.id)) && <ReconnectButton account={account.id} provider={account.provider}
          onReconnected={() => { setRefresh(n => n + 1); window.dispatchEvent(new Event("freddai:usage-refresh")); }}/>}
        {result && <span>Reset time unavailable</span>}
      </div>}
    </div>;
  };
  const notice = resetMessage ? <p role="status" className="setup-note">{resetMessage}</p> : null;
  return { toolbar, notice, renderUsage };
}
