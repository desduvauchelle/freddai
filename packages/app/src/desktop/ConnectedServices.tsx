import { useCallback, useEffect, useRef, useState } from "react";
import { Button } from "@freddai/ui/components/button";
import { Input } from "@freddai/ui/components/input";
import { Badge } from "@freddai/ui/components/badge";
import { Field, FieldLabel } from "@freddai/ui/components/field";
import type { ConnectorsApi, ConnectorsStatus, ProviderId } from "../connectors-client";
import { POLL_INTERVAL_MS, SERVICE_STATUS_LABEL, SERVICE_TONE, pollOutcome, type PendingConnect, type Tone } from "../connectors-client";

const errText = (e: unknown) => (e instanceof Error ? e.message : typeof e === "string" ? e : JSON.stringify(e));
const TIMEOUT_TEXT = "No sign-in completed after 3 minutes. Try Connect again.";
const TONE_CLASS: Record<Tone, string> = {
  ok: "border-emerald-500/40 text-emerald-700 dark:text-emerald-400", warn: "border-amber-500/40 text-amber-700 dark:text-amber-400",
  error: "border-destructive/40 text-destructive", muted: "text-muted-foreground",
};
const sectionClass = "overflow-hidden rounded-xl border bg-card text-card-foreground shadow-sm";

export function ConnectedServicesPanel({ api, native, openExternal, pollMs, clock = Date.now }: {
  api: ConnectorsApi; native: boolean; openExternal: (url: string) => Promise<unknown> | unknown; pollMs?: number; clock?: () => number;
}) {
  const [status, setStatus] = useState<ConnectorsStatus | null>(null);
  const [provider, setProvider] = useState<ProviderId>("composio");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [key, setKey] = useState("");
  const [pending, setPending] = useState<PendingConnect | null>(null);
  const [rowError, setRowError] = useState<{ toolkit: string; message: string } | null>(null);
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);

  const take = useCallback((s: ConnectorsStatus | undefined) => { if (s && alive.current) setStatus(s); }, []);
  /** Runs a host call, keeps its status, and shows any failure verbatim. */
  const run = useCallback(async <T,>(fn: () => Promise<T>): Promise<T | undefined> => {
    setBusy(true);
    try { const r = await fn(); if (alive.current) setError(""); return r; }
    catch (e) { if (alive.current) setError(errText(e)); return undefined; }
    finally { if (alive.current) setBusy(false); }
  }, []);

  useEffect(() => {
    if (!native) return;
    void run(async () => { const p = await api.provider(); if (alive.current) setProvider(p.provider); take(await api.status()); });
  }, [native, api, run, take]);

  useEffect(() => {
    if (!pending) return;
    let stopped = false;
    const id = setInterval(async () => {
      try {
        const s = await api.refresh();
        if (stopped || !alive.current) return;
        setStatus(s);
        const out = pollOutcome(s.services, pending, clock());
        if (out.state === "waiting") return;
        stopped = true; setPending(null);
        if (out.state === "failed") setRowError({ toolkit: pending.toolkit, message: out.message });
        else if (out.state === "timeout") setRowError({ toolkit: pending.toolkit, message: TIMEOUT_TEXT });
      } catch (e) { if (!stopped && alive.current) { stopped = true; setPending(null); setError(errText(e)); } }
    }, pollMs ?? POLL_INTERVAL_MS);
    return () => { stopped = true; clearInterval(id); };
  }, [pending, api, clock, pollMs]);

  if (!native) return <section aria-labelledby="connected-services-heading" className={sectionClass}>
    <div className="space-y-1 p-5"><h2 id="connected-services-heading">Connected services</h2><p className="text-sm text-muted-foreground">Connected services are managed from the desktop app.</p></div>
  </section>;

  const none = provider === "none";
  const configured = !none && !!status?.configured;
  const changeProvider = async (p: ProviderId) => {
    const r = await run(async () => { await api.setProvider(p); return api.status(); });
    if (r) { setProvider(p); take(r); setPending(null); setRowError(null); }
  };
  const saveKey = async () => { const s = await run(() => api.setCredential(key.trim())); if (s) { take(s); setKey(""); } };
  const removeKey = async () => { const s = await run(() => api.setCredential(null)); if (s) { take(s); setPending(null); } };
  const refresh = async () => { take(await run(() => api.refresh())); };
  const disconnect = async (id: string) => { take(await run(() => api.disconnect(id))); };
  const connect = async (toolkit: string) => {
    setRowError(null);
    const link = await run(() => api.connect(toolkit));
    if (!link) return;
    setPending({ toolkit, connectionId: link.connectionId, startedAt: clock() });
    try { await openExternal(link.url); } catch (e) { if (alive.current) setError(`Could not open the sign-in page: ${errText(e)}. Open this link yourself: ${link.url}`); }
  };
  const hostError = status?.error || (status?.configured && status.verified === false ? "The saved key was rejected." : "");
  const alertClass = "rounded-lg border border-destructive/30 bg-destructive/5 p-3 text-sm text-destructive";

  return <section aria-labelledby="connected-services-heading" className={sectionClass}>
    <div className="space-y-4 p-5">
      <div className="space-y-1">
        <h2 id="connected-services-heading">Connected services</h2>
        <p className="max-w-xl text-sm text-muted-foreground">Freddai reaches Gmail, Slack, GitHub and other apps through a connector provider. You bring your own key, so calls count against your own free quota and Freddai never sees a shared account.</p>
      </div>
      {error && <p role="alert" className={alertClass}>{error}</p>}
      <Field>
        <FieldLabel htmlFor="connector-provider">Provider</FieldLabel>
        <select id="connector-provider" className="h-9 w-full max-w-xs rounded-md border bg-background px-2 text-sm" value={provider} disabled={busy} onChange={e => void changeProvider(e.target.value as ProviderId)}>
          <option value="composio">{status?.provider && status.provider !== "None" ? status.provider : "Composio"}</option>
          <option value="none">None</option>
        </select>
      </Field>
      {none && <p className="text-sm text-muted-foreground">No connector provider. Agent threads get no external service tools.</p>}
      {!none && <div className="space-y-3 border-t pt-4">
        <h3 className="text-sm font-medium">API key</h3>
        <form className="flex flex-wrap items-end gap-2" onSubmit={e => { e.preventDefault(); if (key.trim()) void saveKey(); }}>
          <Field className="min-w-60 flex-1"><FieldLabel htmlFor="connector-key" className="sr-only">API key</FieldLabel>
            <Input id="connector-key" type="password" autoComplete="off" spellCheck={false} placeholder="Paste your API key" value={key} onChange={e => setKey(e.target.value)} disabled={busy} /></Field>
          <Button type="submit" variant="outline" disabled={busy || !key.trim()}>Save key</Button>
          {status?.configured && <Button type="button" variant="ghost" disabled={busy} onClick={() => void removeKey()}>Remove key</Button>}
        </form>
        {status?.configured && <p className="text-xs text-muted-foreground">Removing the key disconnects every connected service.</p>}
        <p className="text-sm text-muted-foreground"><Button type="button" variant="link" size="sm" className="h-auto p-0" onClick={() => void openExternal("https://composio.dev")}>Get a free key at composio.dev</Button><span className="ml-2 text-xs">Sign in, then Settings, Project Settings, API keys. Project keys start with “ak_”.</span></p>
        {hostError ? <p role="alert" className={alertClass}>{hostError}</p> : configured && status?.verified === true ? <p role="status" className="text-sm text-emerald-700 dark:text-emerald-400">Key verified</p> : null}
      </div>}
      {configured && status && <div className="space-y-2 border-t pt-4">
        <h3 className="text-sm font-medium">Connect a service</h3>
        <ul className="divide-y rounded-lg border">{status.toolkits.map(t => {
          const waiting = pending?.toolkit === t.slug;
          return <li key={t.slug} className="flex flex-wrap items-center justify-between gap-2 p-3">
            <span className="text-sm">{t.label}</span>
            <span className="flex items-center gap-2">
              {waiting && <span role="status" className="text-sm text-muted-foreground">Waiting for sign-in…</span>}
              {rowError?.toolkit === t.slug && <span role="alert" className="text-sm text-destructive">{rowError.message}</span>}
              <Button variant="outline" size="sm" disabled={busy || !!pending} aria-label={`Connect ${t.label}`} onClick={() => void connect(t.slug)}>Connect</Button>
            </span>
          </li>;
        })}</ul>
      </div>}
      {configured && status && <div className="space-y-2 border-t pt-4">
        <div className="flex items-center justify-between gap-2"><h3 className="text-sm font-medium">Connected</h3><Button variant="ghost" size="sm" disabled={busy} onClick={() => void refresh()}>Refresh</Button></div>
        {status.services.length === 0 ? <p className="text-sm text-muted-foreground">Nothing connected yet.</p> :
          <ul className="divide-y rounded-lg border">{status.services.map(s => <li key={s.id} className="flex flex-wrap items-center justify-between gap-2 p-3">
            <span className="min-w-0 text-sm"><span className="font-medium">{s.label}</span>{s.account && <span className="ml-2 text-muted-foreground">{s.account}</span>}</span>
            <span className="flex items-center gap-2">
              <Badge variant="outline" className={TONE_CLASS[SERVICE_TONE[s.status]]}>{SERVICE_STATUS_LABEL[s.status]}</Badge>
              <Button variant="ghost" size="sm" disabled={busy} aria-label={`Disconnect ${s.label}`} onClick={() => void disconnect(s.id)}>Disconnect</Button>
            </span>
            {s.lastError && <p role="alert" className="w-full text-sm text-destructive">{s.lastError}</p>}
          </li>)}</ul>}
      </div>}
      {!configured && !none && !status && !error && <p className="text-sm text-muted-foreground">Loading…</p>}
    </div>
  </section>;
}
