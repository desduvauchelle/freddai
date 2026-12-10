import { useCallback, useEffect, useRef, useState } from "react";
import { Plus } from "lucide-react";
import { GoogleAccountsPanel, GoogleSetup, useGoogleAccounts } from "../../GoogleAccounts";
import { errorText } from "../../../google";
import type { GoogleCommand, GoogleConfig } from "../../../google";
import type { ConnectedService } from "./connectors-client";
import type { ConnectionGroup } from "./add-source-model";
import "./sources.css";

export const GOOGLE_CREDENTIALS_URL = "https://console.cloud.google.com/apis/credentials";

export interface GoogleDirectAccountsProps {
  group: ConnectionGroup;
  services: readonly ConnectedService[];
  /** The google_* host commands (config, sign-in, accounts). */
  command: GoogleCommand;
  /** Re-reads the connectors status so a changed account shows up (or goes away) as a service and a source. Must not throw. */
  onGoogleChanged(): Promise<void>;
  /** Removes the connected service (the host disconnects the Google account and revokes its token). Failures are shown by the page. */
  onDisconnectService(serviceId: string): Promise<void>;
  onAddSource(serviceId: string): void;
  openExternal(url: string): Promise<unknown> | unknown;
}

/** Under the "Your own Google app" rows: the client id setup first, then Google sign-in and the connected accounts. */
export function GoogleDirectAccounts(p: GoogleDirectAccountsProps) {
  const { command, onGoogleChanged, onDisconnectService, openExternal } = p;
  const [config, setConfig] = useState<GoogleConfig | null>(null);
  const [configError, setConfigError] = useState("");
  const [linkError, setLinkError] = useState("");
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  useEffect(() => {
    command("google_config_get", {}).then(v => { if (alive.current) setConfig(v as GoogleConfig); }).catch(e => {
      console.error("scout-sources.google_config_failed", { message: errorText(e) });
      if (alive.current) setConfigError(errorText(e));
    });
  }, [command]);
  const { accounts, error: accountsError, reload } = useGoogleAccounts(command, true);
  const configured = !!config?.clientId;
  const changed = useCallback(async () => { await reload(); await onGoogleChanged(); }, [reload, onGoogleChanged]);
  const serviceFor = (email: string) => p.services.find(s => s.provider === "google" && !!s.account && s.account.toLowerCase() === email.toLowerCase());
  const disconnect = async (email: string) => {
    const svc = serviceFor(email);
    // A service the status does not list yet (just connected): disconnect the Google account directly.
    if (!svc) return await command("google_disconnect", { email }) as { revokeError?: string };
    await onDisconnectService(svc.id);
  };
  const openLink = async (e: React.MouseEvent) => {
    e.preventDefault();
    try { await openExternal(GOOGLE_CREDENTIALS_URL); setLinkError(""); } catch (err) { setLinkError(`Could not open the page: ${errorText(err)}. Open ${GOOGLE_CREDENTIALS_URL} yourself.`); }
  };
  const notAdded = p.group.candidates.filter(c => !c.added && !!c.serviceId);
  return (
    <div className="srcs-imap srcs-google">
      {configError && <div className="srcs-error srcs-error-inline" role="alert">{configError}</div>}
      {config && !configured && (
        <div className="srcs-muted srcs-keynote">
          Scout reads Gmail through a Google sign-in that you set up yourself. In the Google Cloud Console, go to APIs &amp; Services, then Credentials, create an OAuth client ID of type “Desktop app”, and paste its client ID below.{" "}
          <a href={GOOGLE_CREDENTIALS_URL} onClick={e => void openLink(e)}>{GOOGLE_CREDENTIALS_URL}</a>
          {linkError && <div className="srcs-error srcs-error-inline" role="alert">{linkError}</div>}
        </div>
      )}
      {!config && !configError && <div className="srcs-muted srcs-keynote">Loading Google setup…</div>}
      {notAdded.length > 0 && (
        <ul className="srcs-conn-list">{notAdded.map(c => (
          <li key={c.key} className="srcs-conn">
            <span className="srcs-conn-who"><span className="srcs-name">{c.title}</span><span className="srcs-muted srcs-account">Not added as a source</span></span>
            <button type="button" className="srcs-btn srcs-btn-sm" aria-label={`Add ${c.title} as a source`} onClick={() => p.onAddSource(c.serviceId!)}><Plus size={13} aria-hidden="true" /></button>
          </li>
        ))}</ul>
      )}
      {config && configured && (
        <GoogleAccountsPanel command={command} native accounts={accounts} error={accountsError} onChanged={changed} disconnect={disconnect}
          lastErrorFor={email => { const s = serviceFor(email); return s && (s.status === "expired" || s.status === "failed") ? s.lastError : null; }}
          connect={{ canConnect: true, blockedReason: "", openExternal: async u => { await openExternal(u); } }} />
      )}
      {config && (configured
        ? <details className="srcs-details"><summary>Google client settings</summary><GoogleSetup command={command} native config={config} onChange={c => { setConfig(c); void onGoogleChanged(); }} /></details>
        : <GoogleSetup command={command} native config={config} onChange={c => { setConfig(c); void onGoogleChanged(); }} />)}
    </div>
  );
}
