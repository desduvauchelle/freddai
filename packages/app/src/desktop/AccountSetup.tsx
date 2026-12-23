import { Switch } from "@freddai/ui/components/switch";
import { ColorField } from "./ColorField";
import { removeConnection } from "./account-removal";
import { canReconnect } from "./reconnect";
import { ReconnectButton } from "./ReconnectButton";
import { checkAccountAuth, isCheckFailure, needsReconnect, reportLoginSuccess, useAccountAuthStore, type AccountAuth } from "./accountAuth";
import { agentDisplayName, resolveAccount } from "./types";
import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Button } from "@freddai/ui/components/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@freddai/ui/components/dialog";
import { Input } from "@freddai/ui/components/input";
import { AddConnectionDialog, type ExistingSignIn, type Installation } from "./AddConnectionDialog";
import { BROWSER_LOGIN_PROVIDERS as BROWSER_LOGIN, providerNames as names } from "./accountProviders";
const IMPORTED_LOGIN_HELP = "This account uses a login copied from Terminal by an older version. It still works. Sign in again to give it its own login.";
import { Plus, RefreshCw, GripVertical, Pencil, Trash2, ShieldCheck, ShieldAlert, Loader2, RotateCw } from "lucide-react";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@freddai/ui/components/tooltip";
import { DndContext, KeyboardSensor, PointerSensor, closestCenter, useSensor, useSensors, type DragEndEvent } from "@dnd-kit/core";
import { SortableContext, arrayMove, sortableKeyboardCoordinates, useSortable, verticalListSortingStrategy } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import type { ReactNode } from "react";
import "./AccountSetup.css";
import type { Account, Database } from "./types";
const SIGNED_LABEL: Record<string, string> = { ollama: "Connected locally", gemini: "Credentials saved", opencode: "CLI connected", cursor: "CLI connected", copilot: "CLI connected" };
/** Status text for a row. Derived only from the auth store, so it can never disagree with the sign-in button. */
function authLabel(auth: AccountAuth, provider: string) {
  if (auth.status === "valid") return SIGNED_LABEL[provider] ?? "Signed in";
  if (auth.status === "expired" || auth.status === "unverified") return auth.message;
  return "Checking sign-in…";
}
function SortableAccount({ id, name, onAltMove, children }: { id: string; name: string; onAltMove: (offset: -1 | 1) => void; children: ReactNode }) {
  const { attributes, listeners, setNodeRef, setActivatorNodeRef, transform, transition, isDragging } = useSortable({ id, transition: { duration: 200, easing: "ease" } });
  return (
    <li ref={setNodeRef} className="setup-account" data-dragging={isDragging ? "true" : undefined}
      style={{ transform: CSS.Transform.toString(transform), transition: transition ?? undefined }}>
      <button type="button" ref={setActivatorNodeRef} {...attributes} {...listeners} className="project-drag-handle setup-account-handle"
        aria-label={`Reorder ${name}`} title="Drag to reorder · Alt+↑/↓ to move"
        onKeyDown={e => {
          if (e.altKey && ["ArrowUp", "ArrowDown"].includes(e.key)) { e.preventDefault(); onAltMove(e.key === "ArrowUp" ? -1 : 1); return; }
          listeners?.onKeyDown?.(e);
        }}><GripVertical size={13} /></button>
      {children}
    </li>
  );
}
export function AccountSetup({
  db,
  native,
  onRefresh,
  onDone,
}: {
  db: Database;
  native: boolean;
  onRefresh: () => Promise<void>;
  onDone?: () => void;
}) {
  const [installed, setInstalled] = useState<Installation[] | null>(null),
    [error, setError] = useState(""),
    [pending, setPending] = useState(false),
    [notes, setNotes] = useState<Record<string, string>>({}); // transient sign-in progress/errors; auth state itself lives in accountAuth
  const [addOpen, setAddOpen] = useState(false);
  const [removing, setRemoving] = useState("");
  const [renaming, setRenaming] = useState("");
  const [editError, setEditError] = useState("");
  const [removeError, setRemoveError] = useState("");
  /** Account id -> time of the last status-icon check the person asked for, shown in the row status. */
  const [justChecked, setJustChecked] = useState<Record<string, number>>({});
  const [rowError, setRowError] = useState<Record<string, string>>({});
  const [connectionName, setConnectionName] = useState("");
  const [connectionColor, setConnectionColor] = useState("");
  // Optimistic account order while the save is in flight; db.accounts comes back already sorted after onRefresh.
  const [localOrder, setLocalOrder] = useState<string[] | null>(null);
  const [orderError, setOrderError] = useState("");
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 4 } }), useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }));
  const orderedAccounts = localOrder
    ? [...db.accounts].sort((x, y) => (localOrder.indexOf(x.id) + 1 || Infinity) - (localOrder.indexOf(y.id) + 1 || Infinity))
    : db.accounts;
  async function saveOrder(order: string[]) {
    setLocalOrder(order);
    setOrderError("");
    try {
      await invoke("save_account_order", { order });
      await onRefresh();
    } catch (e) {
      console.error("[save_account_order] failed", e);
      setOrderError(`Could not save account order: ${String(e)}`);
    } finally {
      if (mounted.current) setLocalOrder(null);
    }
  }
  function moveAccount(id: string, offset: -1 | 1) {
    const ids = orderedAccounts.map(a => a.id);
    const from = ids.indexOf(id), to = from + offset;
    if (from < 0 || to < 0 || to >= ids.length) return;
    void saveOrder(arrayMove(ids, from, to));
  }
  function accountDragEnd({ active, over }: DragEndEvent) {
    if (!over || active.id === over.id) return;
    const ids = orderedAccounts.map(a => a.id);
    const from = ids.indexOf(String(active.id)), to = ids.indexOf(String(over.id));
    if (from < 0 || to < 0) return;
    void saveOrder(arrayMove(ids, from, to));
  }
  function finishRename() {
    setRenaming("");
    setEditError("");
  }
  function setRowMessage(id: string, message: string) {
    setRowError(prev => {
      if (!message) { if (!(id in prev)) return prev; const { [id]: _drop, ...rest } = prev; return rest; }
      return { ...prev, [id]: message };
    });
  }
  // Runs fn under run(); a failure is also shown under the account row, and still rethrown so run() sets the dialog error.
  function runRow(id: string, fn: () => Promise<void>) {
    return run(async () => {
      setRowMessage(id, "");
      try { await fn(); } catch (e) {
        setRowMessage(id, String(e).replace(/^Error: /, ""));
        throw e;
      }
    });
  }
  function saveConnection(a: { id: string; name: string; color: string }) {
    const name = connectionName.trim();
    const renamed = name !== a.name;
    const recolored = connectionColor.toLowerCase() !== a.color.toLowerCase();
    if (!renamed && !recolored) { finishRename(); return; }
    setEditError("");
    void run(async () => {
      try {
        if (renamed) await invoke("rename_account", { account: a.id, name });
        if (recolored) await invoke("recolor_account", { account: a.id, color: connectionColor });
        await onRefresh();
        finishRename();
      } catch (e) {
        console.error("[edit-connection] failed", a.id, e);
        setEditError(String(e).replace(/^Error: /, ""));
      }
    });
  }
  const [existing, setExisting] = useState<ExistingSignIn[] | null>(null);
  const [connecting, setConnecting] = useState("");
  const [connectionError, setConnectionError] = useState<{ provider: string; message: string } | null>(null);
  const lock = useRef(false);
  const authOf = useAccountAuthStore();
  const [loginProgress, setLoginProgress] = useState<Record<string, string>>(
    {},
  );
  const requestSerial = useRef<Record<string, number>>({});
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  function clearNote(id: string) {
    setNotes((s) => { const rest = { ...s }; delete rest[id]; return rest; });
  }
  async function checkAccount(id: string) {
    const serial = (requestSerial.current[id] || 0) + 1;
    requestSerial.current[id] = serial;
    setError("");
    try {
      const progress = await invoke<{
        status: string;
        error: string | null;
      } | null>("login_state", { account: id });
      if (progress?.status === "pending") {
        if (mounted.current && requestSerial.current[id] === serial) {
          setLoginProgress((s) => ({ ...s, [id]: "pending" }));
          setNotes((s) => ({ ...s, [id]: "Complete sign-in in your browser. Freddai will confirm automatically." }));
        }
        return;
      }
    } catch (e) {
      console.error("[login_state] failed", id, e);
    }
    if (mounted.current && requestSerial.current[id] === serial) clearNote(id);
    await checkAccountAuth(id);
  }

  async function run(fn: () => Promise<void>) {
    if (lock.current) { setError("Still finishing the previous action. Try again in a moment."); return; }
    lock.current = true;
    setPending(true);
    setError("");
    try {
      await fn();
    } catch (e) {
      setError(String(e));
    } finally {
      lock.current = false;
      setPending(false);
    }
  }
  async function scan() {
    setInstalled(await invoke<Installation[]>("detect_agents"));
    setExisting(null);
    setExisting(await invoke<ExistingSignIn[]>("detect_existing_sign_ins"));
    for (const a of db.accounts) void checkAccount(a.id);
  }
  useEffect(() => {
    if (!native) return;
    let disposed = false;
    void invoke<ExistingSignIn[]>("detect_existing_sign_ins").then((v) => {
      if (!disposed) setExisting(v);
    }).catch((e) => { if (!disposed) setError(String(e)); });
    void invoke<Installation[]>("detect_agents")
      .then((v) => {
        if (!disposed) setInstalled(v);
      })
      .catch((e) => {
        if (!disposed) setError(String(e));
      });
    return () => {
      disposed = true;
    };
  }, [native]);
  useEffect(() => {
    if (!native) return;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout>;
    const seen: Record<string, string> = {};
    for (const a of db.accounts) void checkAccount(a.id);
    async function poll() {
      await Promise.all(
        db.accounts
          .filter((a) => a.provider === "codex" || a.provider === "grok")
          .map(async (a) => {
            try {
              const progress = await invoke<{
                status: string;
                error: string | null;
              } | null>("login_state", { account: a.id });
              const key = JSON.stringify(progress);
              if (disposed || seen[a.id] === key) return;
              seen[a.id] = key;
              if (!progress) return;
              requestSerial.current[a.id] =
                (requestSerial.current[a.id] || 0) + 1;
              setLoginProgress((s) => ({ ...s, [a.id]: progress.status }));
              if (progress.status === "ready") {
                // "ready" only proves credentials were written. Verify live; the row text comes from the auth store.
                clearNote(a.id);
                void reportLoginSuccess(a.id);
              } else setNotes((s) => ({
                ...s,
                [a.id]:
                  progress.status === "pending"
                    ? "Complete sign-in in your browser. Freddai will confirm automatically."
                    : progress.error ||
                      "Sign-in did not complete. Try again.",
              }));
            } catch (e) {
              if (!disposed)
                setError(`Could not monitor sign-in: ${String(e)}`);
            }
          }),
      );
      if (!disposed) timer = setTimeout(poll, 1000);
    }
    void poll();
    return () => {
      disposed = true;
      clearTimeout(timer);
    };
  }, [native, db.accounts.map((a) => a.id).join("|")]);
  async function login(id: string, provider?: string) {
    requestSerial.current[id] = (requestSerial.current[id] || 0) + 1;
    setNotes((s) => ({ ...s, [id]: "Opening sign-in…" }));
    await invoke("login", { account: id });
    const codex =
      ["codex","grok"].includes(provider || db.accounts.find((a) => a.id === id)?.provider || "");
    if (codex) setLoginProgress((s) => ({ ...s, [id]: "pending" }));
    setNotes((s) => ({
      ...s,
      [id]: codex
        ? "Complete sign-in in your browser. Freddai will confirm automatically."
        : "Complete sign-in in Terminal, then return here.",
    }));
  }
  async function checkNow(id: string) {
    await checkAccount(id);
    setJustChecked(s => ({ ...s, [id]: Date.now() }));
  }
  const readyAccounts = db.accounts.filter((a) => !a.disabled && authOf(a.id).status === "valid");
  const newThreadAccount = db.accounts.find((a) => a.id === resolveAccount(db));
  const summary = newThreadAccount?.disabled ? `${agentDisplayName(newThreadAccount)} is disabled. Choose another account for new threads or enable it here.` : readyAccounts.length
    ? `${readyAccounts.length} account${readyAccounts.length === 1 ? "" : "s"} ready${
        newThreadAccount ? ` · New threads use ${agentDisplayName(newThreadAccount)}` : ""
      }`
    : "No accounts ready yet. Use Add connection to connect an existing sign-in or add an account.";
  function accountRow(a: Account) {
    const auth = authOf(a.id);
    const signed = auth.status === "valid";
    const checking = auth.status === "checking";
    const isPending = loginProgress[a.id] === "pending";
    const recentlyChecked = !!justChecked[a.id] && !checking && !notes[a.id] && !!auth.checkedAt && auth.checkedAt >= justChecked[a.id] - 5000;
    const status = notes[a.id] || (recentlyChecked && signed ? `${authLabel(auth, a.provider)} · checked just now` : authLabel(auth, a.provider));
    const displayName = agentDisplayName(a);
    const cliOnly = ["ollama", "gemini", "opencode", "cursor", "copilot"].includes(a.provider);
    const statusTip = checking ? "Checking the connection…"
      : signed ? (cliOnly ? "Connected. Click to check the connection." : "You're signed in. Click to check the connection.")
      : `${auth.message || "Not checked yet"}. Click to check the connection.`;
    return (
      <SortableAccount key={a.id} id={a.id} name={a.name} onAltMove={offset => moveAccount(a.id, offset)}>
        <ColorField compact label={`${displayName} color`} value={a.color} disabled={pending || !native}
          onChange={color => void runRow(a.id, async () => { await invoke("recolor_account", { account: a.id, color }); await onRefresh(); })} />
        <div className="setup-account-main">
          <div className="setup-account-name">
            <strong>{displayName}</strong>
            <span className="setup-tag">{names[a.provider] ?? a.provider}</span>
            <span className="setup-tag">
              {a.config_home ? "Uses CLI sign-in" : "Separate login"}
            </span>
            {a.imported_login && <span className="setup-tag" title={IMPORTED_LOGIN_HELP}>Imported login</span>}
          </div>
          <p
            role="status"
            className={`setup-account-status${a.disabled ? "" : signed ? " is-ready" : needsReconnect(auth) ? " is-expired inline-error" : ""}`}
            title={
              auth.checkedAt && !checking
                ? `Last checked at ${new Date(auth.checkedAt).toLocaleTimeString()}`
                : undefined
            }
          >
            {a.disabled ? "Disabled · Existing work continues. Sign-in and history are kept." : status}
          </p>
        </div>
        <div className="setup-account-actions">
          <Switch aria-label={`Enable ${displayName}`} checked={!a.disabled} disabled={pending || !native}
            onCheckedChange={enabled => void runRow(a.id, async () => {
              await invoke("set_account_enabled", { account: a.id, enabled });
              await onRefresh();
            })} />
          <span className="setup-action-signin">{isPending && !a.config_home ? (
            BROWSER_LOGIN.includes(a.provider) && <Button type="button" size="sm" variant="outline" disabled={pending || !native}
              onClick={() => void run(async () => { await invoke("cancel_login", { account: a.id }); })}>Cancel sign-in</Button>
          ) : canReconnect(a.provider) && (!a.config_home || needsReconnect(auth)) ? (
            // The check itself failed (not an auth failure): retrying the check is primary, signing in again stays available as a secondary icon.
            <>
              {isCheckFailure(auth) && <Button type="button" size="sm" variant="default" disabled={pending || !native || checking} onClick={() => void checkNow(a.id)}>Check again</Button>}
              <ReconnectButton account={a.id} provider={a.provider} label="Sign in again" variant={needsReconnect(auth) && !isCheckFailure(auth) ? "default" : "outline"} iconOnly={signed || isCheckFailure(auth)}
                onReconnected={() => { void onRefresh(); }} />
            </>
          ) : !a.config_home && !canReconnect(a.provider) && (signed || needsReconnect(auth)) && (
            signed ? <TooltipProvider><Tooltip>
              <TooltipTrigger asChild>
                <Button type="button" size="icon-sm" variant="ghost" disabled={pending || !native} aria-label="Sign in again"
                  onClick={() => void run(() => login(a.id))}><RotateCw size={14} aria-hidden="true" /></Button>
              </TooltipTrigger>
              <TooltipContent side="top" sideOffset={6}>Sign in again</TooltipContent>
            </Tooltip></TooltipProvider> : <Button type="button" size="sm" variant="default" disabled={pending || !native}
              onClick={() => void run(() => login(a.id))}>Sign in</Button>
          )}</span>
          <TooltipProvider><Tooltip>
            <TooltipTrigger asChild>
              <Button type="button" variant="ghost" size="icon-sm" className={`setup-action-status ${checking ? "is-checking" : signed ? "is-ready" : auth.status === "expired" ? "is-expired" : "is-problem"}`}
                disabled={pending || !native || checking} aria-label={`Connection status for ${a.name}: ${statusTip}`} onClick={() => void checkNow(a.id)}>
                {checking ? <Loader2 size={15} className="animate-spin" aria-hidden="true" /> : signed ? <ShieldCheck size={15} aria-hidden="true" /> : <ShieldAlert size={15} aria-hidden="true" />}
              </Button>
            </TooltipTrigger>
            <TooltipContent side="top" sideOffset={6}>{statusTip}</TooltipContent>
          </Tooltip></TooltipProvider>
          <Button type="button" variant="ghost" size="icon-sm" disabled={pending || !native}
            aria-label="Edit name and color" title={`Edit name and color for ${a.name}`}
            onClick={() => { setConnectionName(a.name); setConnectionColor(a.color); setError(""); setEditError(""); setRenaming(a.id); }}>
            <Pencil size={14} aria-hidden="true" />
          </Button>
          <Button type="button" variant="ghost" size="icon-sm" className="setup-action-remove" disabled={pending || !native}
            aria-label={`Remove connection ${a.name}`} title={`Remove connection ${a.name}`}
            onClick={() => { setRenaming(""); setRemoveError(""); setRemoving(a.id); }}>
            <Trash2 size={14} aria-hidden="true" />
          </Button>
        </div>
        {rowError[a.id] && <p role="alert" className="inline-error setup-row-error">{rowError[a.id]}</p>}
      </SortableAccount>
    );
  }
  const editing = db.accounts.find(a => a.id === renaming);
  const removingAccount = db.accounts.find(a => a.id === removing);
  const removingBusy = !!removingAccount && (loginProgress[removingAccount.id] === "pending" || db.sessions.some(
    (s) => s.account === removingAccount.id && ["starting", "running", "waiting"].includes(s.status),
  ));
  return (
    <div className="account-setup" aria-label="Agent accounts">
      <div className="setup-summary">
        <p role="status">{summary}</p>
        <div className="setup-summary-actions">
          <Button size="sm" variant="ghost" disabled={!native || pending} onClick={() => void run(scan)}>
            <RefreshCw size={13} />
            Scan again
          </Button>
          <Button size="sm" variant="outline" disabled={!native} aria-label="Add connection" title="Add connection" onClick={() => setAddOpen(true)}>
            <Plus size={13} aria-hidden="true" />
            <span className="setup-action-label">Add connection</span>
          </Button>
        </div>
      </div>
      {error && (
        <p role="alert" className="inline-error">
          {error}
        </p>
      )}
      {!native && (
        <p className="capture-help">
          Agent detection is available in the installed macOS app.
        </p>
      )}
      {!!orderedAccounts.length && (
        <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={accountDragEnd}>
          <SortableContext items={orderedAccounts.map(a => a.id)} strategy={verticalListSortingStrategy}>
            <ul className="setup-accounts" aria-label="Accounts, in display order">{orderedAccounts.map(accountRow)}</ul>
          </SortableContext>
        </DndContext>
      )}
      {orderError && <p role="alert" className="inline-error">{orderError}</p>}
      <AddConnectionDialog open={addOpen} onOpenChange={setAddOpen} db={db} native={native} installed={installed} existing={existing}
        disabled={pending} onRefresh={onRefresh} onScan={() => void run(scan)} />
      <Dialog open={!!editing} onOpenChange={open => { if (!open && !pending) finishRename(); }}>
        <DialogContent className="native-dialog edit-connection-dialog" aria-describedby="edit-connection-description">
          {editing && <form onSubmit={e => { e.preventDefault(); if (!pending && connectionName.trim()) saveConnection(editing); }}>
            <DialogHeader>
              <DialogTitle>Edit name and color</DialogTitle>
              <DialogDescription id="edit-connection-description">Rename or recolor {editing.name}. The sign-in is not changed.</DialogDescription>
            </DialogHeader>
            <div className="add-connection-field">
              <label htmlFor={`connection-name-${editing.id}`}>Connection name</label>
              <Input id={`connection-name-${editing.id}`} autoFocus value={connectionName} disabled={pending}
                onChange={e => setConnectionName(e.target.value)} />
            </div>
            <div className="add-connection-field">
              <span>Connection color</span>
              <ColorField label="Connection color" value={connectionColor} onChange={setConnectionColor} disabled={pending} />
            </div>
            {editError && <p role="alert" className="inline-error">{editError}</p>}
            <DialogFooter>
              <Button type="button" variant="ghost" disabled={pending} onClick={finishRename}>Cancel</Button>
              <Button type="submit" disabled={pending || !connectionName.trim()}>Save</Button>
            </DialogFooter>
          </form>}
        </DialogContent>
      </Dialog>
      <Dialog open={!!removingAccount} onOpenChange={open => { if (!open && !pending) { setRemoving(""); setRemoveError(""); } }}>
        <DialogContent className="native-dialog remove-connection-dialog" aria-describedby="remove-connection-description">
          {removingAccount && <>
            <DialogHeader>
              <DialogTitle>Remove {removingAccount.name}?</DialogTitle>
              <DialogDescription id="remove-connection-description">Remove {removingAccount.name} from Freddai? CLI sign-in and conversation history are kept.
                Any active work and pending sign-in on this connection will be stopped. Threads and schedules using this connection will need your attention; they will not switch accounts.</DialogDescription>
            </DialogHeader>
            {removeError && <p role="alert" className="inline-error">{removeError}</p>}
            <DialogFooter>
              <Button type="button" variant="ghost" disabled={pending} onClick={() => { setRemoving(""); setRemoveError(""); }}>Cancel</Button>
              <Button type="button" variant="destructive" disabled={pending || !native}
                onClick={() => void run(async () => {
                  try {
                    await removeConnection(removingAccount.id, invoke);
                    requestSerial.current[removingAccount.id] = (requestSerial.current[removingAccount.id] || 0) + 1;
                    setRemoving("");
                    await onRefresh();
                  } catch (e) {
                    console.error("[remove-connection] failed", removingAccount.id, e);
                    setRemoveError(String(e).replace(/^Error: /, ""));
                  }
                })}>{pending ? "Removing…" : removingBusy ? "Stop work and remove connection" : "Remove connection"}</Button>
            </DialogFooter>
          </>}
        </DialogContent>
      </Dialog>
      {onDone && <Button
        variant={readyAccounts.length ? "default" : "outline"}
        disabled={pending}
        onClick={onDone}
      >
        {readyAccounts.length ? "Done" : "Set up later"}
      </Button>}
    </div>
  );
}
