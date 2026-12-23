import { McpCatalog, entryForUrl } from "../McpCatalog";
import { agentDisplayName } from "./types";
import { Plug, Server, Webhook } from "lucide-react";
import type { ReactNode } from "react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { openUrl } from "@tauri-apps/plugin-opener";
import { Button } from "@freddai/ui/components/button";
import { Input } from "@freddai/ui/components/input";
import { Textarea } from "@freddai/ui/components/textarea";
import { Switch } from "@freddai/ui/components/switch";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@freddai/ui/components/tabs";
import type { Account, Project } from "./types";

type Pair = { key: string; value: string };
export type McpServer = { name: string; scope: "user" | "project" | "freddai"; type: "stdio" | "http" | "sse"; command: string; args: string[]; env: Record<string, string>; url: string; headers: Record<string, string>; enabled: boolean | null; source: string };
type McpList = { servers: McpServer[]; scopes: { id: string; label: string; path: string }[]; notes: string[] };
type McpStatus = { state: "connected" | "needs_auth" | "not_applicable" | "error" | "unknown"; message: string | null };
type McpLoginState = { status: "pending" | "ready" | "failed" | "cancelled"; error: string | null; url: string | null } | null;
type Hook = { scope: string; event: string; matcher: string; type: string; command: string; timeout: number | null; editable: boolean; locator: Record<string, unknown> };
type HookList = { hooks: Hook[]; events: string[]; scopes: { id: string; path: string }[] };
type Plugin = { id: string; name: string; marketplace: string; installed: boolean; enabled: boolean; version: string | null };
type PluginList = { plugins: Plugin[]; marketplaces: { name: string; source: { source?: string; repo?: string; url?: string } | null }[]; commandPrefix: string; settingsPath: string };
type MemoryFile = { id: string; label: string; path: string; exists: boolean };

const SECRET_KEY = /key|token|secret|pass|auth|credential|bearer|cookie|session/i;
const SECRET_VALUE = /^(sk-|ghp_|gho_|github_pat_|xox[a-z]-|eyJ|AKIA|Bearer\s)|^[A-Za-z0-9_\-+/=]{32,}$/;
/** Values that look like credentials are masked in lists and password-typed in forms. */
export const looksSecret = (key: string, value: string) => SECRET_KEY.test(key) || SECRET_VALUE.test(value);
export const maskValue = (key: string, value: string) => looksSecret(key, value) ? "••••••••" : value;

const toPairs = (m: Record<string, string>): Pair[] => Object.entries(m).map(([key, value]) => ({ key, value }));
const fromPairs = (p: Pair[]) => Object.fromEntries(p.filter(x => x.key.trim()).map(x => [x.key.trim(), x.value]));
const summarize = (v: unknown) => { try { const j = JSON.stringify(v); return j.length > 400 ? `${j.slice(0, 400)}…(${j.length} chars)` : j; } catch { return String(v); } };
// Every call is logged with its inputs (content/server bodies elided: may hold secrets) and its result or full error.
const call = async <T,>(request: Record<string, unknown>): Promise<T> => {
  const { server: _s, content: _c, hook: _h, ...inputs } = request;
  try {
    const out = await invoke<T>("agent_config", { request });
    const result = out && typeof out === "object" && !("content" in out)
      ? "servers" in out ? { serverCount: Array.isArray(out.servers) ? out.servers.length : null } : out
      : "(text)";
    console.info("[agent-config] ok", summarize({ ...inputs, result }));
    return out;
  } catch (e) {
    console.error("[agent-config] FAILED", summarize({ ...inputs, error: String(e instanceof Error ? e.message : e) }));
    throw e;
  }
};
const fail = (e: unknown) => String(e instanceof Error ? e.message : e);

export function AgentConfigSettings({ native, accounts, projects, connectionsOnly, onAccounts, onOpenMcp }: { connectionsOnly?: boolean; onAccounts?: () => void; /** Opens Settings > MCP connections, the single owner of MCP servers. */ onOpenMcp?: () => void; native: boolean; accounts: Account[]; projects: Project[] }) {
  const eligible = useMemo(() => accounts.filter(a => a.provider === "claude" || a.provider === "codex"), [accounts]);
  const [accountId, setAccountId] = useState(eligible[0]?.id ?? "");
  const [projectId, setProjectId] = useState("");
  const [tabState, setTabState] = useState("hooks");
  useEffect(() => { if (!eligible.some(a => a.id === accountId)) setAccountId(eligible[0]?.id ?? ""); }, [eligible, accountId]);
  const account = eligible.find(a => a.id === accountId);
  const project = projects.find(p => p.id === projectId);
  const base = useMemo(() => account ? { provider: account.provider, accountId: account.id, configHome: account.config_home ?? null, project: project?.path ?? null } : null, [account, project]);
  if (!native) return <><p>Agent configuration needs the Mac app.</p>{connectionsOnly && <McpCatalog />}</>;
  if (!account || !base) return <><p>Connect Claude Code or Codex in Accounts first. Other agents do not have editable configuration here.</p>{connectionsOnly && <McpCatalog onAccounts={onAccounts} />}</>;
  const claude = account.provider === "claude";
  // Hooks/Plugins only exist for Claude: fall back to Memory when switching to a Codex profile, so the panel is never blank.
  const tab = !claude && (tabState === "hooks" || tabState === "plugins") ? "memory" : tabState;
  const setTab = setTabState;
  // Panels are keyed by profile+project so open forms and loaded lists never leak into another config.
  const panelKey = JSON.stringify(base);
  return <section className={connectionsOnly ? "" : "space-y-5"}>
    {!connectionsOnly && <div className="space-y-3">
      <p className="text-sm">Edit the hooks, plugins and memory files Claude Code and Codex read when a new agent session starts.</p>
      <ul className="grid gap-2 text-sm sm:grid-cols-2">
        <li className="rounded-md border p-3"><strong>Hooks</strong> <span className="text-xs text-muted-foreground">Claude only</span><span className="block text-muted-foreground">Shell commands that run automatically on agent events, like before a tool call.</span></li>
        <li className="rounded-md border p-3"><strong>Plugins</strong> <span className="text-xs text-muted-foreground">Claude only</span><span className="block text-muted-foreground">Turn installed Claude Code plugins on or off.</span></li>
        <li className="rounded-md border p-3"><strong>Memory</strong><span className="block text-muted-foreground">Standing instructions the agent reads every session (CLAUDE.md / AGENTS.md).</span></li>
      </ul>
      <p className="text-xs text-muted-foreground">Changes apply to new sessions, not running ones. Freddai backs up every file before changing it.</p>
      <p className="text-sm text-muted-foreground">MCP servers are managed in {onOpenMcp ? <button type="button" className="underline underline-offset-2 hover:text-foreground" onClick={onOpenMcp}>MCP connections</button> : "MCP connections"}.</p>
    </div>}
    <div className="rounded-md border p-4 space-y-4">
      {!connectionsOnly && <h3 className="font-medium">Which config are you editing?</h3>}
      <div className="grid gap-4 sm:grid-cols-2">
        <label className="grid content-start gap-1 text-sm font-medium">Account profile
          <select aria-label="Account profile" className="rounded-md border bg-background px-2 py-1.5 font-normal" value={accountId} onChange={e => setAccountId(e.target.value)}>
            {eligible.map(a => <option key={a.id} value={a.id}>{agentDisplayName(a)}</option>)}
          </select>
          {!connectionsOnly && <span className="text-xs font-normal text-muted-foreground">Each agent account has its own config folder.</span>}</label>
        <label className="grid content-start gap-1 text-sm font-medium">Project
          <select aria-label="Config project" className="rounded-md border bg-background px-2 py-1.5 font-normal" value={projectId} onChange={e => setProjectId(e.target.value)}>
            <option value="">All projects (user level)</option>
            {projects.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
          </select>
          {!connectionsOnly && <span className="text-xs font-normal text-muted-foreground">User level edits settings for every project. Picking a project also shows that project's own files.</span>}</label>
      </div>
    </div>
    {connectionsOnly ? <McpPanel key={panelKey} base={base} claude={claude} onAccounts={onAccounts} /> : <Tabs value={tab} onValueChange={setTab}>
      <TabsList>{claude && <TabsTrigger value="hooks">Hooks</TabsTrigger>}{claude && <TabsTrigger value="plugins">Plugins</TabsTrigger>}<TabsTrigger value="memory">Memory</TabsTrigger></TabsList>
      {claude && <TabsContent value="hooks"><HooksPanel key={panelKey} base={base} /></TabsContent>}
      {claude && <TabsContent value="plugins"><PluginsPanel key={panelKey} base={base} /></TabsContent>}
      <TabsContent value="memory"><MemoryPanel key={panelKey} base={base} /></TabsContent>
    </Tabs>}
  </section>;
}

type Base = Record<string, unknown>;
function useLoaded<T>(base: Base, op: string) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState("");
  const key = JSON.stringify(base);
  useEffect(() => { let live = true; setData(null); setError(""); call<T>({ ...base, op }).then(d => { if (live) setData(d); }).catch(e => { if (live) setError(fail(e)); }); return () => { live = false; }; }, [key, op]); // eslint-disable-line react-hooks/exhaustive-deps
  return { data, setData, error, setError };
}
const Desc = ({ children }: { children: ReactNode }) => <p className="text-sm text-muted-foreground">{children}</p>;
function EmptyState({ icon: Icon, title, text, path, children }: { icon: typeof Server; title: string; text: string; path?: string; children?: ReactNode }) {
  return <div className="flex flex-col items-center gap-2 rounded-md border border-dashed px-4 py-8 text-center">
    <span className="flex size-10 items-center justify-center rounded-full bg-muted text-muted-foreground"><Icon className="size-5" aria-hidden /></span>
    <p className="font-medium">{title}</p>
    <p className="max-w-md text-sm text-muted-foreground">{text}</p>
    {children}
    {path && <p className="mt-1 max-w-full break-all font-mono text-xs text-muted-foreground">Config file: {path}</p>}
  </div>;
}
const Err = ({ error }: { error: string }) => error ? <p role="alert" className="text-sm text-destructive whitespace-pre-wrap">{error}</p> : null;

function PairEditor({ label, pairs, onChange }: { label: string; pairs: Pair[]; onChange: (p: Pair[]) => void }) {
  return <fieldset className="grid gap-1"><legend className="text-sm">{label}</legend>
    {pairs.map((p, i) => <div key={i} className="flex gap-2">
      <Input aria-label={`${label} name ${i + 1}`} value={p.key} onChange={e => onChange(pairs.map((x, j) => j === i ? { ...x, key: e.target.value } : x))} />
      <Input aria-label={`${label} value ${i + 1}`} type={looksSecret(p.key, p.value) ? "password" : "text"} autoComplete="off" value={p.value} onChange={e => onChange(pairs.map((x, j) => j === i ? { ...x, value: e.target.value } : x))} />
      <Button type="button" variant="ghost" size="sm" aria-label={`Remove ${label} ${i + 1}`} onClick={() => onChange(pairs.filter((_, j) => j !== i))}>Remove</Button>
    </div>)}
    <div><Button type="button" variant="outline" size="sm" onClick={() => onChange([...pairs, { key: "", value: "" }])}>Add {label.toLowerCase()}</Button></div>
  </fieldset>;
}

export function McpForm({ initial, scopes, claude, onSave, onCancel, busy }: { initial: McpServer | null; scopes: { id: string; label: string }[]; claude: boolean; busy: boolean; onSave: (server: Record<string, unknown>, scope: string) => void; onCancel: () => void }) {
  const [name, setName] = useState(initial?.name ?? "");
  const [type, setType] = useState<string>(initial?.type ?? "stdio");
  const [scope, setScope] = useState(initial?.scope ?? "user");
  const [command, setCommand] = useState(initial?.command ?? "");
  const [args, setArgs] = useState((initial?.args ?? []).join("\n"));
  const [env, setEnv] = useState<Pair[]>(toPairs(initial?.env ?? {}));
  const [url, setUrl] = useState(initial?.url ?? "");
  const [headers, setHeaders] = useState<Pair[]>(toPairs(initial?.headers ?? {}));
  const stdio = type === "stdio";
  return <form className="grid gap-3 rounded-md border p-3" aria-label={initial ? `Edit ${initial.name}` : "Add MCP server"} onSubmit={e => {
    e.preventDefault();
    onSave({ name, type, ...(stdio ? { command, args: args.split("\n").map(a => a.trim()).filter(Boolean), env: fromPairs(env) } : { url, headers: fromPairs(headers) }) }, scope);
  }}>
    <label className="grid gap-1 text-sm">Name<Input aria-label="Server name" value={name} onChange={e => setName(e.target.value)} /></label>
    <div className="flex gap-4">
      <label className="grid gap-1 text-sm">Type<select aria-label="Server type" className="rounded-md border bg-background px-2 py-1" value={type} onChange={e => setType(e.target.value)}><option value="stdio">stdio (local command)</option><option value="http">http</option>{claude && <option value="sse">sse</option>}</select></label>
      {!initial && scopes.length > 1 && <label className="grid gap-1 text-sm">Scope<select aria-label="Server scope" className="rounded-md border bg-background px-2 py-1" value={scope} onChange={e => setScope(e.target.value as McpServer["scope"])}>{scopes.map(s => <option key={s.id} value={s.id}>{s.label}</option>)}</select></label>}
    </div>
    {stdio ? <>
      <label className="grid gap-1 text-sm">Command<Input aria-label="Command" className="font-mono" value={command} onChange={e => setCommand(e.target.value)} /></label>
      <label className="grid gap-1 text-sm">Arguments (one per line)<Textarea aria-label="Arguments" className="font-mono" rows={3} value={args} onChange={e => setArgs(e.target.value)} /></label>
      <PairEditor label="Environment" pairs={env} onChange={setEnv} />
    </> : <>
      <label className="grid gap-1 text-sm">URL<Input aria-label="URL" className="font-mono" value={url} onChange={e => setUrl(e.target.value)} /></label>
      <PairEditor label="Headers" pairs={headers} onChange={setHeaders} />
    </>}
    <div className="flex gap-2"><Button disabled={busy}>Save server</Button><Button type="button" variant="ghost" onClick={onCancel}>Cancel</Button></div>
  </form>;
}

const STATUS_CHIP: Record<string, { label: string; cls: string }> = {
  connected: { label: "Connected", cls: "text-emerald-700 dark:text-emerald-400" },
  needs_auth: { label: "Needs sign-in", cls: "text-amber-700 dark:text-amber-400" },
  error: { label: "Error", cls: "text-destructive" },
  unknown: { label: "Status unknown", cls: "text-muted-foreground" },
};
const POLL_MS = 1500;
function McpRow({ s, base, busy, autoConnect, onAutoConnectStarted, onEdit, onToggle, onRemove }: { s: McpServer; base: Base; busy: boolean; autoConnect: boolean; onAutoConnectStarted: () => void; onEdit: () => void; onToggle: (enabled: boolean) => void; onRemove: () => void }) {
  const web = s.type !== "stdio";
  const isPublic = web && entryForUrl(s.url)?.public;
  const row = useRef<HTMLLIElement>(null);
  useEffect(() => {
    if (autoConnect) row.current?.focus();
  }, [autoConnect]);
  const [status, setStatus] = useState<McpStatus | null>(null);
  const [checking, setChecking] = useState(false);
  const [login, setLogin] = useState<{ url: string | null } | null>(null);
  const [loginError, setLoginError] = useState("");
  const args = { account: base.accountId, name: s.name, project: base.project ?? null };
  const checkStatus = useCallback(async (): Promise<McpStatus | null> => {
    setChecking(true);
    try { const st = await invoke<McpStatus>("mcp_status", args); setStatus(st); return st; }
    catch (e) { console.error("[agent-config] mcp_status FAILED", s.name, fail(e)); const st: McpStatus = { state: "error", message: fail(e) }; setStatus(st); return st; }
    finally { setChecking(false); }
  }, [s.name, base.accountId, base.project]); // eslint-disable-line react-hooks/exhaustive-deps
  const [starting, setStarting] = useState(false);
  const connect = useCallback(async () => {
    setStarting(true);
    setLoginError("");
    try { await invoke("mcp_login", args); setLogin({ url: null }); }
    catch (e) { console.error("[agent-config] mcp_login FAILED", s.name, fail(e)); setLoginError(fail(e)); }
    finally { setStarting(false); }
  }, [s.name, base.accountId, base.project]); // eslint-disable-line react-hooks/exhaustive-deps
  const connectRef = useRef(connect); connectRef.current = connect;
  const autoRef = useRef({ autoConnect, onAutoConnectStarted }); autoRef.current = { autoConnect, onAutoConnectStarted };
  const configKey = `${s.type}|${s.url}|${s.enabled}`;
  useEffect(() => {
    if (!web) { setStatus(null); return; }
    let live = true;
    void checkStatus().then(st => {
      if (!live || !st || !autoRef.current.autoConnect) return;
      autoRef.current.onAutoConnectStarted();
      if (!isPublic && st.state === "needs_auth") void connectRef.current();
    });
    return () => { live = false; };
  }, [web, configKey, checkStatus, isPublic]);
  const running = login !== null;
  useEffect(() => {
    if (!running) return;
    let live = true; let inFlight = false;
    const timer = setInterval(async () => {
      if (inFlight) return;
      inFlight = true;
      try {
        const st = await invoke<McpLoginState>("mcp_login_state", { account: base.accountId, name: s.name });
        if (!live) return;
        if (!st) { clearInterval(timer); setLogin(null); setLoginError("Sign-in stopped without a result. Try Connect again."); return; }
        if (st.status === "pending") { setLogin(cur => cur && cur.url === st.url ? cur : { url: st.url }); return; }
        clearInterval(timer); setLogin(null);
        if (st.status === "ready") await checkStatus();
        else { if (st.status === "failed") console.error("[agent-config] mcp login FAILED", s.name, st.error); setLoginError(st.status === "cancelled" ? "Sign-in cancelled. Server saved. Use Connect to try again." : st.error || "Sign-in did not finish. Try again."); await checkStatus(); }
      } catch (e) { if (!live) return; clearInterval(timer); setLogin(null); setLoginError(fail(e)); }
      finally { inFlight = false; }
    }, POLL_MS);
    return () => { live = false; clearInterval(timer); };
  }, [running, s.name, base.accountId, checkStatus]);
  const cancel = async () => {
    try { await invoke("mcp_login_cancel", { account: base.accountId, name: s.name }); } catch (e) { setLoginError(fail(e)); }
  };
  const chip = web && status ? STATUS_CHIP[status.state] : null;
  return <li ref={row} tabIndex={-1} className="rounded-md border p-3 space-y-1">
    <div className="flex flex-wrap items-center gap-2">
      <strong>{s.name}</strong><span className="text-xs text-muted-foreground">{s.type} · {s.scope === "project" ? "project" : s.scope === "freddai" ? "all agents" : "user"}</span>
      {web && !status && checking && <span className="text-xs text-muted-foreground">Checking…</span>}
      {web && status?.state === "not_applicable" && <span className="text-xs text-muted-foreground">{isPublic ? "Added · No sign-in" : "Configured · Browser sign-in unavailable"}</span>}
      {chip && <span className={`text-xs font-medium ${chip.cls}`} aria-label={`${s.name} status`}>{chip.label}</span>}
      <span className="ml-auto flex items-center gap-2">
        {web && !isPublic && status && !running && status.state !== "not_applicable" && <Button variant={status.state === "needs_auth" ? "default" : "outline"} size="sm" disabled={busy || starting} onClick={() => void connect()}>{status.state === "needs_auth" ? "Connect" : "Reconnect"}</Button>}
        {s.enabled !== null && <Switch aria-label={`Enable ${s.name}`} checked={s.enabled} disabled={busy || starting || running} onCheckedChange={onToggle} />}
        <Button variant="outline" size="sm" disabled={busy || starting || running} onClick={onEdit}>Edit</Button>
        <Button variant="outline" size="sm" disabled={busy || starting || running} onClick={onRemove}>Remove</Button>
      </span>
    </div>
    <p className="font-mono text-xs break-all">{s.type === "stdio" ? [s.command, ...s.args.map(a => maskValue("arg", a))].join(" ") : s.url}</p>
    {[...Object.entries(s.env), ...Object.entries(s.headers)].map(([k, v]) => <p key={k} className="font-mono text-xs">{k}={maskValue(k, v)}</p>)}
    {web && status && (status.state === "error" || status.state === "unknown") && status.message && <p className="text-xs text-muted-foreground whitespace-pre-wrap break-words">{status.message}</p>}
    {running && <div role="status" className="flex flex-wrap items-center gap-2 pt-1">
      <span className="text-sm">Waiting for you to authorise in the browser…</span>
      {login?.url && <Button variant="outline" size="sm" onClick={() => void openUrl(login.url!).catch(e => setLoginError(`Could not open your browser: ${fail(e)}`))}>Open link</Button>}
      <Button variant="ghost" size="sm" onClick={() => void cancel()}>Cancel</Button>
    </div>}
    {loginError && <p role="alert" className="text-sm text-destructive whitespace-pre-wrap break-words">{loginError}</p>}
  </li>;
}

function McpPanel({ base, claude, onAccounts }: { base: Base; claude: boolean; onAccounts?: () => void }) {
  const { data, setData, error, setError } = useLoaded<McpList>(base, "mcp_list");
  const [editing, setEditing] = useState<McpServer | "new" | null>(null);
  const [busy, setBusy] = useState(false);
  const [scope, setScope] = useState(base.project && claude ? "project" : "user");
  const feedback = useRef<HTMLDivElement>(null);
  // "scope:name" of a web server that was just saved: once its row sees it needs sign-in, sign-in starts by itself.
  const [autoConnect, setAutoConnect] = useState("");
  const run = async (request: Record<string, unknown>, done = false) => {
    setBusy(true);
    try {
      setData(await call<McpList>({ ...base, ...request })); setError(""); if (done) setEditing(null);
      const saved = request.op === "mcp_save" ? request.server as { name?: string; type?: string } | undefined : undefined;
      if (saved?.name && (saved.type === "http" || saved.type === "sse")) setAutoConnect(`${String(request.scope ?? "user")}:${saved.name.trim()}`);
    } catch (e) { setError(fail(e)); requestAnimationFrame(() => feedback.current?.focus()); } finally { setBusy(false); }
  };
  const browse = useRef<HTMLDivElement>(null);
  return <div className="space-y-3">
    <div className="empty:hidden" ref={feedback} tabIndex={-1}><Err error={error} /></div>
    {!data && !error && <p>Loading…</p>}
    {data && <>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3>Configured servers ({data.servers.length})</h3>
        {!editing && <div className="flex flex-wrap gap-2">
          {data.servers.length > 1 && <Button size="sm" onClick={() => browse.current?.querySelector("input")?.focus()}>Browse integrations</Button>}
          <Button variant="outline" size="sm" disabled={busy} onClick={() => setEditing("new")}>Add MCP server</Button>
        </div>}
      </div>
      {data.servers.length > 0 && data.notes.map(n => <p key={n} className="capture-help">{n}</p>)}
      <ul className="space-y-2">{data.servers.map(s => <McpRow key={`${s.scope}:${s.name}`} s={s} base={base} busy={busy} autoConnect={autoConnect === `${s.scope}:${s.name}`} onAutoConnectStarted={() => setAutoConnect("")}
        onEdit={() => setEditing(s)} onToggle={enabled => void run({ op: "mcp_set_enabled", scope: s.scope, name: s.name, enabled })}
        onRemove={() => { if (window.confirm(`Remove MCP server "${s.name}" from ${s.source}?`)) void run({ op: "mcp_delete", scope: s.scope, name: s.name }); }} />)}</ul>
      {editing ? <McpForm key={editing === "new" ? "new" : editing.name} initial={editing === "new" ? null : editing} scopes={data.scopes} claude={claude} busy={busy} onCancel={() => setEditing(null)}
        onSave={(server, scope) => void run({ op: "mcp_save", scope, originalName: editing === "new" ? null : editing.name, server }, true)} />
        : <>
          <div className="flex flex-wrap items-center gap-2">
            {data.scopes.some(x => x.id === "project") && <label className="text-sm">Add to <select className="rounded-md border bg-background px-2 py-1" value={scope} disabled={busy} onChange={e => setScope(e.target.value)}>
              <option value="user">Account profile</option><option value="project">Project</option>
            </select></label>}
            <Desc>{scope === "project" ? "Connect saves to the shared project file (.mcp.json)." : "Connect saves to this profile across all projects."} Sign-in opens in your browser when required.</Desc>
          </div>
          <div ref={browse}><McpCatalog servers={data.servers} busy={busy} onAccounts={onAccounts}
            onConnect={({ name, url }) => void run({ op: "mcp_save", scope, originalName: null, server: { name, url, type: "http", catalog: true } })} /></div>
        </>}
    </>}
  </div>;
}

function HooksPanel({ base }: { base: Base }) {
  const { data, setData, error, setError } = useLoaded<HookList>(base, "hooks_list");
  const [form, setForm] = useState<{ scope: string; event: string; matcher: string; command: string; timeout: string; locator: Record<string, unknown> | null } | null>(null);
  const [busy, setBusy] = useState(false);
  const run = async (request: Record<string, unknown>, close = false) => {
    setBusy(true);
    try { setData(await call<HookList>({ ...base, ...request })); setError(""); if (close) setForm(null); } catch (e) { setError(fail(e)); } finally { setBusy(false); }
  };
  const events = useMemo(() => [...new Set([...(data?.events ?? []), ...(data?.hooks.map(h => h.event) ?? [])])], [data]);
  const grouped = useMemo(() => events.map(ev => ({ ev, hooks: data?.hooks.filter(h => h.event === ev) ?? [] })).filter(g => g.hooks.length), [events, data]);
  return <div className="space-y-3 pt-3">
    <Desc>Shell commands that run automatically when something happens, like before the agent uses a tool. Use them to block, log or automate steps.</Desc>
    <Err error={error} />
    {!data && !error && <p>Loading…</p>}
    {data && <>
      {grouped.map(g => <div key={g.ev}><h4 className="mb-1.5 text-sm font-medium">{g.ev}</h4><ul className="space-y-2">{g.hooks.map(h => <li key={JSON.stringify(h.locator)} className="flex items-center gap-2 rounded-md border p-3">
        <span className="min-w-0 flex-1"><span className="text-xs text-muted-foreground">{h.scope} · matcher: {h.matcher || "all"}{h.timeout ? ` · ${h.timeout}s` : ""}{h.type !== "command" ? ` · ${h.type}` : ""}</span><br /><code className="text-xs break-all">{h.command}</code></span>
        {h.editable && <Button variant="outline" size="sm" onClick={() => setForm({ scope: h.scope, event: h.event, matcher: h.matcher, command: h.command, timeout: h.timeout ? String(h.timeout) : "", locator: h.locator })}>Edit</Button>}
        <Button variant="outline" size="sm" disabled={busy} onClick={() => { if (window.confirm("Delete this hook?")) void run({ op: "hooks_delete", locator: h.locator }); }}>Delete</Button>
      </li>)}</ul></div>)}
      {!grouped.length && !form && <EmptyState icon={Webhook} title="No hooks yet" text="Hooks run a shell command automatically on agent events, like before a tool call." path={data.scopes.map(s => s.path).join(" or ")}><Button className="mt-2" onClick={() => setForm({ scope: "user", event: "PreToolUse", matcher: "", command: "", timeout: "", locator: null })}>Add hook</Button></EmptyState>}
      {form ? <form className="grid gap-3 rounded-md border p-3" aria-label="Hook" onSubmit={e => { e.preventDefault(); void run({ op: "hooks_save", scope: form.scope, locator: form.locator, hook: { event: form.event, matcher: form.matcher, command: form.command, timeout: form.timeout.trim() ? Number(form.timeout) : null } }, true); }}>
        <div className="flex flex-wrap gap-4">
          <label className="grid gap-1 text-sm">Settings file<select aria-label="Hook scope" disabled={!!form.locator} className="rounded-md border bg-background px-2 py-1" value={form.scope} onChange={e => setForm({ ...form, scope: e.target.value })}>{data.scopes.map(s => <option key={s.id} value={s.id}>{s.id} ({s.path})</option>)}</select></label>
          <label className="grid gap-1 text-sm">Event<select aria-label="Hook event" className="rounded-md border bg-background px-2 py-1" value={form.event} onChange={e => setForm({ ...form, event: e.target.value })}><option value="">Choose…</option>{events.map(ev => <option key={ev}>{ev}</option>)}</select></label>
        </div>
        <label className="grid gap-1 text-sm">Matcher (tool name or regex; blank matches all)<Input aria-label="Hook matcher" className="font-mono" value={form.matcher} onChange={e => setForm({ ...form, matcher: e.target.value })} /></label>
        <label className="grid gap-1 text-sm">Command<Input aria-label="Hook command" className="font-mono" value={form.command} onChange={e => setForm({ ...form, command: e.target.value })} /></label>
        <label className="grid gap-1 text-sm">Timeout seconds (optional)<Input aria-label="Hook timeout" inputMode="numeric" value={form.timeout} onChange={e => setForm({ ...form, timeout: e.target.value })} /></label>
        <div className="flex gap-2"><Button disabled={busy}>Save hook</Button><Button type="button" variant="ghost" onClick={() => setForm(null)}>Cancel</Button></div>
      </form> : grouped.length > 0 && <Button variant="outline" onClick={() => setForm({ scope: "user", event: "PreToolUse", matcher: "", command: "", timeout: "", locator: null })}>Add hook</Button>}
    </>}
  </div>;
}

function PluginsPanel({ base }: { base: Base }) {
  const { data, setData, error, setError } = useLoaded<PluginList>(base, "plugins_list");
  const [busy, setBusy] = useState(false);
  const copy = (text: string) => { void navigator.clipboard?.writeText(text); };
  return <div className="space-y-3 pt-3">
    <Desc>Turn plugins you have already installed in Claude Code on or off.</Desc>
    <Err error={error} />
    {!data && !error && <p>Loading…</p>}
    {data && <>
      <ul className="space-y-2">{data.plugins.map(p => <li key={p.id} className="rounded-md border p-3">
        <div className="flex items-center gap-2"><strong>{p.name}</strong><span className="text-xs text-muted-foreground">{p.marketplace}{p.version ? ` · ${p.version}` : ""}{p.installed ? "" : " · not installed"}</span>
          <Switch className="ml-auto" aria-label={`Enable ${p.name}`} checked={p.enabled} disabled={busy} onCheckedChange={async enabled => { setBusy(true); try { setData(await call<PluginList>({ ...base, op: "plugins_set_enabled", plugin: p.id, enabled })); setError(""); } catch (e) { setError(fail(e)); } finally { setBusy(false); } }} /></div>
        {p.installed && <div className="mt-1 flex items-center gap-2"><code className="text-xs">{data.commandPrefix}claude plugin uninstall {p.id}</code><Button variant="ghost" size="sm" onClick={() => copy(`${data.commandPrefix}claude plugin uninstall ${p.id}`)}>Copy uninstall command</Button></div>}
      </li>)}</ul>
      {!data.plugins.length && <EmptyState icon={Plug} title="No plugins installed" text="Install a plugin in Terminal first, then switch it on here." path={data.settingsPath} />}
      <h4 className="pt-2 text-sm font-medium">Marketplaces</h4>
      <ul className="space-y-1">{data.marketplaces.map(m => <li key={m.name} className="text-sm">{m.name} <span className="text-xs text-muted-foreground">{m.source?.repo ?? m.source?.url ?? m.source?.source ?? ""}</span></li>)}</ul>
      <p className="capture-help">Freddai does not install or uninstall plugins itself. Run the install command in Terminal, for example <code>{data.commandPrefix}claude plugin install &lt;name&gt;@&lt;marketplace&gt;</code>, then enable it here. Enable state is stored in {data.settingsPath}.</p>
    </>}
  </div>;
}

function MemoryPanel({ base }: { base: Base }) {
  const { data, error: listError } = useLoaded<{ files: MemoryFile[] }>(base, "memory_list");
  const [id, setId] = useState("user");
  const [text, setText] = useState<string | null>(null);
  const [saved, setSaved] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const key = JSON.stringify(base);
  const load = useCallback(() => { setText(null); setError(""); call<{ content: string }>({ ...base, op: "memory_read", memory: id }).then(r => { setText(r.content); setSaved(r.content); }).catch(e => setError(fail(e))); }, [key, id]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(load, [load]);
  useEffect(() => { if (data && !data.files.some(f => f.id === id)) setId("user"); }, [data, id]);
  const file = data?.files.find(f => f.id === id);
  return <div className="space-y-3 pt-3">
    <Desc>Standing instructions the agent reads at the start of every session (CLAUDE.md or AGENTS.md). Edit them to change how it behaves by default.</Desc>
    <Err error={listError || error} />
    {data && <label className="grid gap-1 text-sm">File<select aria-label="Memory file" className="rounded-md border bg-background px-2 py-1" value={id} onChange={e => setId(e.target.value)}>{data.files.map(f => <option key={f.id} value={f.id}>{f.label}{f.exists ? "" : " (new)"}</option>)}</select></label>}
    {file && <p className="text-xs text-muted-foreground font-mono break-all">{file.path}</p>}
    {text !== null && <>
      <Textarea aria-label="Memory contents" className="font-mono text-xs" rows={18} value={text} onChange={e => setText(e.target.value)} />
      <div className="flex items-center gap-2"><Button disabled={busy || text === saved} onClick={async () => { setBusy(true); try { const r = await call<{ content: string }>({ ...base, op: "memory_write", memory: id, content: text }); setSaved(r.content); setError(""); } catch (e) { setError(fail(e)); } finally { setBusy(false); } }}>Save</Button>{text !== saved && <span className="text-xs text-muted-foreground">Unsaved changes</span>}</div>
    </>}
  </div>;
}
