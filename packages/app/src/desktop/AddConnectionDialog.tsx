import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Button } from "@freddai/ui/components/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@freddai/ui/components/dialog";
import { Input } from "@freddai/ui/components/input";
import { ArrowLeft, Code2, Terminal } from "lucide-react";
import { ColorField } from "./ColorField";
import { reportLoginSuccess } from "./accountAuth";
import { removeConnection } from "./account-removal";
import { BROWSER_LOGIN_PROVIDERS, SHARED_CLI_PROVIDERS, accountColors, addableProviders, providerNames as names } from "./accountProviders";
import type { Account, Database } from "./types";

export type Installation = { provider: string; path: string | null };
export type ExistingSignIn = { provider: string; signed_in: boolean; error: string | null };
type LoginProgress = { status: string; error: string | null } | null;
const SIGN_IN_TIMEOUT_MS = 5 * 60_000;
const POLL_MS = 1000;
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const message = (e: unknown) => String(e).replace(/^Error: /, "");

/** Per-type install and sign-in guidance. This is the content the old per-agent cards showed under "Setup details". */
function SetupDetails({ provider, path }: { provider: string; path: string | null | undefined }) {
  return <>
    {path && <p className="capture-help">Installation: <code>{path}</code></p>}
    {provider === "antigravity" && <p className="capture-help">Install with <code>brew install --cask antigravity-cli</code>. Sign in with <code>agy</code> in Terminal, then add the current connection. Uses the CLI’s shared Keychain sign-in; switching accounts in Antigravity changes this connection too. Separate subscription logins are not supported. Requires a version supporting <code>agy acp</code>.</p>}
    {provider === "copilot" && <p className="capture-help">Install with <code>npm install -g @github/copilot</code> (or <code>brew install copilot-cli</code>). Sign in with <code>copilot login</code> in Terminal, then add the current connection. State lives in <code>~/.copilot</code>. Uses the CLI’s shared sign-in; separate subscription logins are not supported. Usage shows your monthly premium-request allowance and needs the GitHub CLI (<code>gh</code>) signed in with <code>gh auth login</code>. Each prompt costs premium requests × the model multiplier shown by Copilot.</p>}
    {provider === "gemini" && <p className="capture-help">Gemini is experimental. Check sign-in detects saved OAuth credentials; the agent verifies them when starting a thread. Sign in using Google in its CLI, then exit the CLI and return here.</p>}
    {!SHARED_CLI_PROVIDERS.includes(provider) && provider !== "gemini" && <p className="capture-help">Connect the current CLI sign-in or add a separate login for another subscription. {provider === "claude" ? "Use current CLI sign-in follows your Terminal login. Freddai never copies it. Add a separate account to sign in with another subscription in your browser." : "Shared connections follow account changes in the CLI."}</p>}
  </>;
}

export function AddConnectionDialog({ open, onOpenChange, db, native, installed, existing, disabled, onRefresh, onScan }: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  db: Database;
  native: boolean;
  installed: Installation[] | null;
  existing: ExistingSignIn[] | null;
  /** True while another page action is running. */
  disabled: boolean;
  onRefresh: () => Promise<void>;
  onScan: () => void;
}) {
  const [provider, setProvider] = useState("");
  const [mode, setMode] = useState<"cli" | "separate">("cli");
  const [name, setName] = useState("");
  const [color, setColor] = useState(accountColors[0]);
  const [phase, setPhase] = useState<"form" | "launching" | "waiting">("form");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [url, setUrl] = useState("");
  /** Account created by an earlier Launch whose sign-in then failed: a retry signs it in again instead of making a duplicate. */
  const created = useRef<Account | null>(null);
  const run = useRef(0);
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; run.current++; }; }, []);
  // Fresh state each time the dialog opens.
  useEffect(() => {
    if (!open) return;
    setProvider(""); setPhase("form"); setError(""); setNotice(""); setUrl(""); created.current = null;
  }, [open]);

  const providers = addableProviders(db.accounts.some(a => a.provider === "gemini"));
  const agent = installed?.find(a => a.provider === provider);
  const exist = existing?.find(a => a.provider === provider);
  const hasCli = db.accounts.some(a => a.provider === provider && a.config_home);
  const shared = SHARED_CLI_PROVIDERS.includes(provider);
  const missing = native && !!installed && !agent?.path;
  const cliAvailable = !hasCli && (shared || !!exist?.signed_in);
  const effectiveMode = shared ? "cli" : mode;
  const count = db.accounts.filter(a => a.provider === provider).length + 1;
  const defaultName = `${names[provider]} ${count}`;
  const chipText = (p: string) => !native ? "Open desktop app" : !installed ? "Checking…" : installed.find(a => a.provider === p)?.path ? "Installed" : "Not installed";

  function choose(next: string) {
    const nextShared = SHARED_CLI_PROVIDERS.includes(next);
    const cli = !db.accounts.some(a => a.provider === next && a.config_home) && (nextShared || !!existing?.find(a => a.provider === next)?.signed_in);
    setProvider(next);
    setMode(nextShared || cli ? "cli" : "separate");
    setName(!nextShared && !cli ? `${names[next]} ${db.accounts.filter(a => a.provider === next).length + 1}` : "");
    setColor(accountColors[db.accounts.length % accountColors.length]);
    setError(""); setNotice(""); created.current = null;
  }
  function chooseMode(next: "cli" | "separate") {
    // Keep a name the person typed; swap only the untouched default.
    const wasDefault = name === "" || name === defaultName;
    setMode(next);
    if (wasDefault) setName(next === "separate" ? defaultName : "");
  }

  const launchDisabled = !native || disabled || phase !== "form" || missing || !installed ||
    (effectiveMode === "cli" ? !cliAvailable : false);

  async function launch() {
    const mine = ++run.current;
    setError(""); setNotice(""); setUrl("");
    setPhase("launching");
    try {
      if (effectiveMode === "cli") {
        const trimmed = name.trim();
        await invoke<Account>("connect_existing", { provider, ...(trimmed ? { name: trimmed } : {}), color });
        await onRefresh();
        if (alive.current && run.current === mine) onOpenChange(false);
        return;
      }
      let account = created.current;
      if (!account) {
        account = await invoke<Account>("add_account", { name: name.trim() || defaultName, provider, color });
        created.current = account;
        await onRefresh();
      }
      await invoke("login", { account: account.id });
      if (!alive.current || run.current !== mine) return;
      setPhase("waiting");
      await waitForSignIn(account, mine);
    } catch (e) {
      console.error("[add-connection] failed", provider, e);
      if (!alive.current || run.current !== mine) return;
      setPhase("form");
      setError(created.current
        ? `${message(e)} The connection was created but is not signed in yet. Launch again to retry, or use Sign in on its row.`
        : message(e));
    }
  }

  /** Resolves when the new account is signed in (modal closes); throws with the real reason otherwise. */
  async function waitForSignIn(account: Account, mine: number) {
    const browser = BROWSER_LOGIN_PROVIDERS.includes(account.provider);
    const deadline = Date.now() + SIGN_IN_TIMEOUT_MS;
    for (;;) {
      await sleep(POLL_MS);
      if (!alive.current || run.current !== mine) return;
      if (browser) {
        const progress = await invoke<LoginProgress>("login_state", { account: account.id });
        if (progress?.status === "ready") break;
        if (progress?.status === "cancelled") throw new Error("Sign-in was cancelled.");
        if (!progress || progress.status !== "pending") throw new Error(progress?.error || "Sign-in did not complete. Try again.");
        const link = (progress as { url?: string | null }).url;
        if (link) setUrl(link);
      } else {
        const check = await invoke<{ state: string; error?: string }>("auth_check", { account: account.id });
        if (check.state === "valid") break;
        if (check.state === "unverified") setNotice(`Could not verify the sign-in yet${check.error ? `: ${check.error}` : ""}`);
      }
      if (Date.now() > deadline) {
        await invoke("cancel_login", { account: account.id }).catch(e => console.error("[add-connection] cancel after timeout failed", e));
        throw new Error("Sign-in timed out. Try again.");
      }
    }
    // Login only proves credentials were written: verify live so every surface agrees, then show the result.
    const state = await reportLoginSuccess(account.id);
    if (!alive.current || run.current !== mine) return;
    if (state.status !== "valid") throw new Error(state.message || "Sign-in could not be verified.");
    await onRefresh();
    if (alive.current && run.current === mine) onOpenChange(false);
  }

  async function cancelWaiting() {
    run.current++; // stop the poll loop
    const account = created.current;
    setError("");
    try {
      if (account) {
        await invoke("cancel_login", { account: account.id });
        // The account only exists because of this launch and never signed in: do not leave a stray signed-out row.
        await removeConnection(account.id, invoke);
        created.current = null;
        await onRefresh();
      }
      if (alive.current) { setPhase("form"); onOpenChange(false); }
    } catch (e) {
      console.error("[add-connection] cancel failed", e);
      if (alive.current) { setPhase("form"); setError(`Could not cancel cleanly: ${message(e)}. The connection may still be listed; remove it from its row.`); }
    }
  }
  async function copyLink() {
    try { await navigator.clipboard.writeText(url); setNotice("Sign-in link copied."); } catch (e) { console.error("[add-connection] copy failed", e); setError("Could not copy the link."); }
  }

  const waiting = phase === "waiting";
  const terminal = !BROWSER_LOGIN_PROVIDERS.includes(provider);
  return <Dialog open={open} onOpenChange={next => { if (next) { onOpenChange(true); return; } if (waiting) void cancelWaiting(); else if (phase === "form") onOpenChange(false); }}>
    <DialogContent className="add-connection-dialog native-dialog" aria-describedby="add-connection-description">
      <DialogHeader>
        <DialogTitle>{provider && !waiting ? `Add ${names[provider]} connection` : "Add connection"}</DialogTitle>
        <DialogDescription id="add-connection-description">{waiting ? `Finish signing in to ${names[provider]}. This connection appears in the list when sign-in is confirmed.` : provider ? "Choose a name and color, then launch the connection." : "Choose the agent to connect."}</DialogDescription>
      </DialogHeader>
      {!provider && <div role="radiogroup" aria-label="Agent type" className="add-connection-types">
        {providers.map(p => {
          const path = installed?.find(a => a.provider === p)?.path;
          return <button key={p} type="button" role="radio" aria-checked={false} className="add-connection-type" disabled={!native} onClick={() => choose(p)}>
            {p === "codex" ? <Code2 size={16} aria-hidden="true" /> : <Terminal size={16} aria-hidden="true" />}
            <span className="add-connection-type-name">{names[p]}</span>
            <span className="setup-chip" data-state={path ? "ok" : "off"}>{chipText(p)}</span>
          </button>;
        })}
      </div>}
      {provider && <form className="add-connection-form" onSubmit={e => { e.preventDefault(); if (!launchDisabled) void launch(); }}>
        <div className="add-connection-picked">
          {!waiting && <Button type="button" size="sm" variant="ghost" disabled={phase !== "form"} onClick={() => { setProvider(""); setError(""); }}><ArrowLeft size={13} />All agents</Button>}
          <span className="setup-chip" data-state={agent?.path ? "ok" : "off"}>{chipText(provider)}</span>
        </div>
        {provider === "ollama" && <p className="capture-help">Runs installed models on this computer using Ollama and Claude Code. Start Ollama before connecting.</p>}
        {["opencode", "cursor"].includes(provider) && <p className="capture-help">Uses shared CLI configuration. Sign in with {provider === "cursor" ? "agent login" : "opencode auth login"} in Terminal, then connect it here. Separate logins are unsupported. Connection checks confirm ACP session access; provider credentials and model access are verified when you send a message.</p>}
        {missing && <p role="status" className="capture-help add-connection-missing">Install the official {names[provider].replace(/ CLI$/, "")} CLI, then check again. Freddai does not install software automatically.{" "}
          <Button type="button" size="xs" variant="outline" disabled={disabled} onClick={onScan}>Check again</Button></p>}
        <details className="setup-provider-details" open={missing || undefined}>
          <summary>Setup details</summary>
          <SetupDetails provider={provider} path={agent?.path} />
        </details>
        {!waiting && <>
          {!shared && <fieldset className="add-connection-mode" disabled={phase !== "form"}>
            <legend>Sign-in</legend>
            <label><input type="radio" name="add-connection-mode" checked={effectiveMode === "cli"} disabled={!cliAvailable} onChange={() => chooseMode("cli")} />
              Use current CLI sign-in{hasCli ? " (already connected)" : !exist?.signed_in ? " (no CLI sign-in found)" : ""}</label>
            <label><input type="radio" name="add-connection-mode" checked={effectiveMode === "separate"} onChange={() => chooseMode("separate")} />
              Separate login for another subscription</label>
          </fieldset>}
          {shared && hasCli && <p role="status" className="capture-help">Current CLI sign-in is already connected.</p>}
          {shared && !hasCli && provider !== "ollama" && <p className="capture-help">Sign in in the official CLI in Terminal first.</p>}
          {effectiveMode === "separate" && <p className="capture-help">This creates an independent account with its own browser sign-in. Freddai does not copy your Terminal login.</p>}
          <label className="add-connection-field">
            <span>Name <small>(optional)</small></span>
            <Input autoFocus value={name} disabled={phase !== "form"} onChange={e => setName(e.target.value)}
              placeholder={effectiveMode === "separate" ? defaultName : "Default name"} />
          </label>
          <div className="add-connection-field">
            <span>Color</span>
            <ColorField label="Connection color" value={color} onChange={setColor} disabled={phase !== "form"} />
          </div>
        </>}
        {waiting && <div role="status" className="add-connection-waiting">
          <strong>{terminal ? "Waiting for sign-in in the terminal…" : "Waiting for sign-in in your browser…"}</strong>
          <p className="capture-help">{terminal ? "Complete sign-in in Terminal, then return here. Freddai confirms automatically." : "Complete sign-in in your browser. Freddai confirms automatically."}</p>
          {notice && <p className="capture-help">{notice}</p>}
          {url && <Button type="button" size="sm" variant="ghost" onClick={() => void copyLink()}>Copy sign-in link</Button>}
        </div>}
        {error && <p role="alert" className="inline-error">{error}</p>}
        <DialogFooter className="add-connection-footer">
          {waiting
            ? <Button type="button" variant="outline" onClick={() => void cancelWaiting()}>Cancel</Button>
            : <>
              <Button type="button" variant="ghost" disabled={phase !== "form"} onClick={() => onOpenChange(false)}>Cancel</Button>
              <Button type="submit" disabled={launchDisabled}>{phase === "launching" ? "Launching…" : "Launch connection"}</Button>
            </>}
        </DialogFooter>
      </form>}
    </DialogContent>
  </Dialog>;
}
