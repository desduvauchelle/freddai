import { useEffect, useRef, useState, type FormEvent } from "react";
import { Loader2, Plus } from "lucide-react";
import type { ConnectedService } from "./connectors-client";
import type { ConnectionGroup } from "./add-source-model";
import "./sources.css";

export const APP_PASSWORDS_URL = "https://myaccount.google.com/apppasswords";
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
export const looksLikeEmail = (v: string) => EMAIL_RE.test(v.trim());
/** Google shows the 16 characters in four groups; with or without the spaces is the same password. */
export const normalizeAppPassword = (v: string) => v.replace(/\s+/g, "");

export interface ImapAccountsProps {
  group: ConnectionGroup;
  services: readonly ConnectedService[];
  slug: string;
  /** Adds the mailbox, or updates its password. Rejects with the backend's error text, which the form shows as it is. */
  onAddImapAccount(email: string, appPassword: string): Promise<void>;
  /** Disconnects one mailbox. Failures are shown by the page. */
  onDisconnectService(serviceId: string): Promise<void>;
  onAddSource(serviceId: string): void;
  openExternal(url: string): Promise<unknown> | unknown;
}

/** Under the Gmail app password rows: the mailboxes already connected and the form that adds another. */
export function ImapAccounts(p: ImapAccountsProps) {
  const [confirm, setConfirm] = useState<string | undefined>();
  const [prefill, setPrefill] = useState<{ email: string; nonce: number } | undefined>();
  const [removing, setRemoving] = useState<string | undefined>();
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const byId = new Map(p.services.map(s => [s.id, s]));
  const remove = async (id: string) => {
    setRemoving(id);
    try { await p.onDisconnectService(id); } finally { if (alive.current) { setRemoving(undefined); setConfirm(undefined); } }
  };
  return (
    <div className="srcs-imap">
      {p.group.empty && p.group.candidates.length === 0 && <div className="srcs-muted srcs-conn-empty">{p.group.empty}</div>}
      {p.group.candidates.length > 0 && (
        <ul className="srcs-conn-list">{p.group.candidates.map(c => {
          const sid = c.serviceId ?? "";
          const svc = byId.get(sid);
          const failed = svc?.status === "failed";
          return (
            <li key={c.key} className="srcs-conn srcs-imap-row" data-testid="connection-row">
              <span className="srcs-conn-who"><span className="srcs-name" title={c.title}>{c.title}</span>{c.detail && <span className="srcs-muted srcs-account">{c.detail}</span>}
                {failed && svc?.lastError && <span className="srcs-error-text" role="alert">{svc.lastError}</span>}</span>
              <span className="srcs-imap-actions">
                {failed && svc?.account && <button type="button" className="srcs-btn srcs-btn-sm" aria-label={`Update password for ${svc.account}`} onClick={() => setPrefill({ email: svc.account!, nonce: Date.now() })}>Update password</button>}
                {c.added
                  ? <button type="button" className="srcs-btn srcs-btn-sm" disabled aria-label={`${c.title} is added`}>Added</button>
                  : <button type="button" className="srcs-btn srcs-btn-sm" aria-label={`Add ${c.title}`} onClick={() => p.onAddSource(sid)}><Plus size={13} aria-hidden="true" /></button>}
                {confirm === sid ? (
                  <span className="srcs-confirm"><span>Disconnect this mailbox?</span>
                    <button type="button" className="srcs-btn srcs-btn-sm srcs-btn-danger" disabled={removing === sid} onClick={() => void remove(sid)}>Disconnect and remove</button>
                    <button type="button" className="srcs-btn srcs-btn-sm" onClick={() => setConfirm(undefined)}>Keep</button></span>
                ) : <button type="button" className="srcs-btn srcs-btn-sm" aria-label={`Remove ${c.title}`} onClick={() => setConfirm(sid)}>Remove</button>}
              </span>
            </li>
          );
        })}</ul>
      )}
      <ImapForm key={prefill?.nonce ?? 0} initialEmail={prefill?.email} onSubmit={p.onAddImapAccount} openExternal={p.openExternal} />
    </div>
  );
}

function ImapForm({ initialEmail, onSubmit, openExternal }: { initialEmail?: string; onSubmit(email: string, appPassword: string): Promise<void>; openExternal(url: string): Promise<unknown> | unknown }) {
  const [email, setEmail] = useState(initialEmail ?? "");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const [done, setDone] = useState<string | undefined>();
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const secret = normalizeAppPassword(password);
  const valid = looksLikeEmail(email) && secret.length > 0;
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!valid || busy) return;
    const addr = email.trim();
    setBusy(true); setError(undefined); setDone(undefined);
    try {
      await onSubmit(addr, secret);
      if (alive.current) { setPassword(""); setDone(`Added ${addr}.`); }
    } catch (err) {
      // The backend's own text (Gmail's reason), shown as it is; the typed email stays.
      console.error("scout-sources.imap_add_failed", { email: addr, message: err instanceof Error ? err.message : String(err) });
      if (alive.current) setError(err instanceof Error ? err.message : String(err));
    } finally { if (alive.current) setBusy(false); }
  };
  const openLink = async (e: React.MouseEvent) => {
    e.preventDefault();
    try { await openExternal(APP_PASSWORDS_URL); } catch (err) { if (alive.current) setError(`Could not open the page: ${err instanceof Error ? err.message : String(err)}. Open ${APP_PASSWORDS_URL} yourself.`); }
  };
  return (
    <form className="srcs-imap-form" onSubmit={e => void submit(e)} aria-label="Add a Gmail mailbox">
      <ol className="srcs-imap-steps">
        <li>Turn on 2-Step Verification for your Google account.</li>
        <li>Create an app password at <a href={APP_PASSWORDS_URL} onClick={e => void openLink(e)}>{APP_PASSWORDS_URL}</a>.</li>
        <li>Paste it here, with or without the spaces.</li>
      </ol>
      <label className="srcs-imap-field">Gmail address
        <input type="email" autoComplete="off" spellCheck={false} className="srcs-input" placeholder="you@gmail.com" value={email} onChange={e => setEmail(e.target.value)} disabled={busy} />
      </label>
      <label className="srcs-imap-field">App password
        <input type="password" autoComplete="off" spellCheck={false} className="srcs-input" placeholder="16 characters" value={password} onChange={e => setPassword(e.target.value)} disabled={busy} autoFocus={!!initialEmail} />
      </label>
      <div className="srcs-muted srcs-keynote">The password is stored in the system keychain on this Mac.</div>
      {error && <div className="srcs-error srcs-error-inline" role="alert">{error}</div>}
      {done && !error && <div className="srcs-muted srcs-keynote" role="status">{done}</div>}
      <div><button type="submit" className="srcs-btn srcs-btn-primary srcs-btn-sm" disabled={!valid || busy} aria-busy={busy}>
        {busy ? <><Loader2 size={12} className="srcs-spin" aria-hidden="true" /> Checking with Gmail…</> : "Add mailbox"}
      </button></div>
    </form>
  );
}
