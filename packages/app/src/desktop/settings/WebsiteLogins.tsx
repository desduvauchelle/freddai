import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { Plus } from "lucide-react";
import { Button } from "@freddai/ui/components/button";
import { Input } from "@freddai/ui/components/input";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@freddai/ui/components/dialog";
import { websiteLoginsApi, type Credential, type FillOperation, type OpState } from "./website-logins-api";
import "./WebsiteLogins.css";

/** Mirrors `vault::normalize_origin` for the live preview only; the host validates for real. */
export function previewOrigin(input: string): { origin?: string; error?: string } {
  const url = input.trim();
  if (!url) return {};
  if (/[\s\\]/.test(url)) return { error: "Invalid site URL" };
  const m = /^([a-z][a-z0-9+.-]*):\/\/([^/?#]*)/i.exec(url);
  if (!m) return { error: "Site URL must start with https://" };
  const scheme = m[1].toLowerCase(); const authority = m[2].toLowerCase();
  if (scheme !== "https" && scheme !== "http") return { error: "Only https sites are supported" };
  if (!authority || authority.includes("@")) return { error: "Use a plain host without credentials" };
  const bracket = authority.startsWith("[");
  const [host, port] = bracket ? [authority.slice(0, authority.indexOf("]") + 1), authority.slice(authority.indexOf("]") + 1).replace(/^:/, "")] : authority.split(/:(.*)/s, 2);
  const cleanHost = (host ?? "").replace(/\.$/, "");
  if (!cleanHost || (!bracket && !/^[a-z0-9.-]+$/.test(cleanHost))) return { error: "Invalid host" };
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(cleanHost) || cleanHost.endsWith(".localhost");
  if (scheme === "http" && !local) return { error: "https is required (http is allowed for localhost only)" };
  if (port && !/^\d{1,5}$/.test(port)) return { error: "Invalid port" };
  const isDefault = !port || Number(port) === (scheme === "https" ? 443 : 80);
  return { origin: `${scheme}://${cleanHost}${isDefault ? "" : `:${Number(port)}`}` };
}

const STATES: Record<OpState, { label: string; tone: "good" | "warn" | "bad" | "idle"; meaning: string }> = {
  requested: { label: "Requested", tone: "idle", meaning: "An agent asked to sign in; waiting for the browser." },
  filling: { label: "Filling", tone: "idle", meaning: "Typing the login into the page now." },
  filled: { label: "Filled", tone: "good", meaning: "Login typed into the form. Nothing was submitted." },
  submitted: { label: "Submitted", tone: "good", meaning: "Login typed and the form was submitted." },
  uncertain: { label: "Uncertain", tone: "warn", meaning: "The form may have been submitted; check the site before retrying." },
  origin_mismatch: { label: "Wrong site", tone: "bad", meaning: "The page was not the saved site, so nothing was typed." },
  cancelled: { label: "Cancelled", tone: "idle", meaning: "Cancelled before it finished, for example the login was deleted." },
  failed: { label: "Failed", tone: "bad", meaning: "The fill did not work. Nothing was submitted." },
  expired: { label: "Expired", tone: "idle", meaning: "No browser picked this up in time." },
  session_applied: { label: "Session used", tone: "good", meaning: "Copied your signed-in session into the agent's browser. No password typed." },
};
const when = (ms: number | null | undefined) => ms ? new Date(ms).toLocaleString([], { dateStyle: "medium", timeStyle: "short" }) : "never";
const msg = (e: unknown) => e instanceof Error ? e.message : String(e);
const blank = { label: "", url: "", username: "", password: "", user_sel: "", pass_sel: "" };
type Dlg = { kind: "add" | "edit" | "signin"; cred?: Credential };
const hostOf = (origin: string) => { try { return new URL(origin).host; } catch { return origin; } };

export function WebsiteLogins() {
  const [creds, setCreds] = useState<Credential[]>([]), [ops, setOps] = useState<FillOperation[]>([]);
  const [error, setError] = useState(""), [loaded, setLoaded] = useState(false), [confirm, setConfirm] = useState("");
  const [busyRow, setBusyRow] = useState("");
  const [dlg, setDlg] = useState<Dlg | null>(null), [form, setForm] = useState(blank), [creds2, setCreds2] = useState(false);
  const [step, setStep] = useState<"form" | "waiting">("form"), [busy, setBusy] = useState<"" | "Saving…" | "Opening…" | "Deleting…">("");
  const [dlgError, setDlgError] = useState(""), [windowClosed, setWindowClosed] = useState(false);
  const [handle, setHandle] = useState(""), [created, setCreated] = useState(false);
  const handleRef = useRef(""); handleRef.current = step === "waiting" ? handle : "";

  const reload = useCallback(async () => {
    try { const [c, o] = await Promise.all([websiteLoginsApi.list(), websiteLoginsApi.operations(20)]); setCreds(c); setOps(o); setError(""); }
    catch (e) { setError(`Cannot load website logins: ${msg(e)}`); }
    finally { setLoaded(true); }
  }, []);
  useEffect(() => { void reload(); }, [reload]);
  useEffect(() => {
    let off: (() => void) | undefined, dead = false;
    websiteLoginsApi.onLoginWindowClosed(h => { if (h === handleRef.current) setWindowClosed(true); })
      .then(u => { if (dead) u(); else off = u; })
      .catch(e => setError(`Cannot watch the sign-in window: ${msg(e)}`));
    return () => { dead = true; off?.(); };
  }, []);

  const set = (patch: Partial<typeof blank>) => setForm(f => ({ ...f, ...patch }));
  const preview = previewOrigin(form.url);
  const label = (h: string) => creds.find(c => c.handle === h)?.label ?? h;
  const editing = dlg?.kind === "edit";

  function openAdd() { setForm(blank); setCreds2(false); resetDlg(); setDlg({ kind: "add" }); }
  function openEdit(c: Credential) {
    setForm({ label: c.label, url: c.origin, username: "", password: "", user_sel: c.selectors?.username ?? "", pass_sel: c.selectors?.password ?? "" });
    setCreds2(c.has_password); resetDlg(); setHandle(c.handle); setDlg({ kind: "edit", cred: c });
  }
  function resetDlg() { setStep("form"); setBusy(""); setDlgError(""); setWindowClosed(false); setHandle(""); setCreated(false); }
  async function openWindow(h: string) {
    setBusy("Opening…"); setDlgError(""); setWindowClosed(false);
    try { await websiteLoginsApi.loginWindow(h); setHandle(h); setStep("waiting"); }
    catch (e) { setDlgError(`Cannot open the sign-in window: ${msg(e)}`); }
    finally { setBusy(""); }
  }
  async function signInAgain(c: Credential) {
    resetDlg(); setHandle(c.handle); setStep("waiting"); setDlg({ kind: "signin", cred: c }); await openWindow(c.handle);
  }
  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!preview.origin) { setDlgError(preview.error ?? "Enter the site URL"); return; }
    const useCreds = creds2 || form.username !== "" || form.password !== "";
    setBusy(editing ? "Saving…" : "Opening…"); setDlgError("");
    try {
      const saved = await websiteLoginsApi.save({
        handle: dlg?.cred?.handle, label: form.label.trim() || hostOf(preview.origin), origin: preview.origin,
        username: useCreds ? form.username : "", password: useCreds ? form.password : "",
        selectors: { username: form.user_sel.trim() || null, password: form.pass_sel.trim() || null },
      });
      if (editing) { closeDlg(); await reload(); return; }
      setHandle(saved.handle); setCreated(true); setStep("waiting"); await reload();
      try { await websiteLoginsApi.loginWindow(saved.handle); }
      catch (err) { setDlgError(`Cannot open the sign-in window: ${msg(err)}`); }
    } catch (err) { setForm(f => ({ ...f, password: "" })); setDlgError(`${editing ? "Cannot save login" : "Cannot open the sign-in window"}: ${msg(err)}`); }
    finally { setBusy(""); }
  }
  function closeDlg() { setDlg(null); resetDlg(); setForm(blank); }
  async function done() { closeDlg(); await reload(); }
  async function cancel() {
    if (step === "waiting" && created && handle) {
      setBusy("Deleting…"); setDlgError("");
      try { await websiteLoginsApi.remove(handle); } catch (e) { setBusy(""); setDlgError(`Cannot delete the new login: ${msg(e)}`); return; }
      setBusy("");
      closeDlg(); await reload(); return;
    }
    closeDlg();
  }
  async function remove(h: string) {
    setBusyRow(h);
    try { await websiteLoginsApi.remove(h); setConfirm(""); await reload(); }
    catch (err) { setError(`Cannot delete login: ${msg(err)}`); }
    finally { setBusyRow(""); }
  }

  return <section className="website-logins" aria-labelledby="website-logins-heading">
    <p className="wl-note">Agents get a handle, never the password. Fills happen only on the saved site and only in the embedded browser for that thread.</p>
    {error && <p className="wl-error" role="alert">{error}</p>}

    <div>
      <div className="wl-head">
        <h3 id="website-logins-heading">Saved logins</h3>
        <Button type="button" size="sm" onClick={openAdd}><Plus size={14} />Add login</Button>
      </div>
      {loaded && !creds.length && !error && <p className="wl-empty">No saved logins yet. Add one to let agents use a site you're signed in to.</p>}
      <ul aria-label="Saved website logins">{creds.map(c => <li key={c.handle}>
        <div className="wl-main">
          <strong>{c.label} <span className="wl-badge" data-kind={c.has_password ? "password" : "session"}>{c.has_password ? "Session + password" : "Signed-in session"}</span></strong>
          <span className="wl-meta">{c.origin}</span>
          <span className="wl-meta">Last used {when(c.last_used_at)} · used {c.use_count} {c.use_count === 1 ? "time" : "times"}</span>
        </div>
        <div className="wl-actions">
          {confirm === c.handle
            ? <><span className="wl-meta">Delete this login?</span>
                <Button type="button" variant="destructive" size="sm" disabled={busyRow === c.handle} onClick={() => void remove(c.handle)}>{busyRow === c.handle ? "Deleting…" : `Confirm delete ${c.label}`}</Button>
                <Button type="button" variant="outline" size="sm" disabled={busyRow === c.handle} onClick={() => setConfirm("")}>Keep</Button></>
            : <><Button type="button" variant="outline" size="sm" onClick={() => void signInAgain(c)} aria-label={`Sign in again to ${c.label}`}>Sign in again</Button>
                <Button type="button" variant="outline" size="sm" onClick={() => openEdit(c)} aria-label={`Edit ${c.label}`}>Edit</Button>
                <Button type="button" variant="outline" size="sm" onClick={() => setConfirm(c.handle)} aria-label={`Delete ${c.label}`}>Delete</Button></>}
        </div>
      </li>)}</ul>
    </div>

    <Dialog open={!!dlg} onOpenChange={o => { if (!o && step === "form" && !busy) closeDlg(); }}>
      <DialogContent className="wl-dialog" showCloseButton={step === "form"} onInteractOutside={e => { if (step === "waiting") e.preventDefault(); }} onEscapeKeyDown={e => { if (step === "waiting") e.preventDefault(); }}>
        <DialogHeader>
          <DialogTitle>{dlg?.kind === "edit" ? "Edit login" : dlg?.kind === "signin" || step === "waiting" ? "Sign in" : "Add login"}</DialogTitle>
          <DialogDescription>{step === "waiting"
            ? "Finish signing in in the window that opened, including any two-factor step, then click Done."
            : editing ? "Update the label or the saved password." : "A sign-in window opens so you can log in yourself, two-factor included. Freddai keeps that session for agents."}</DialogDescription>
        </DialogHeader>
        {dlgError && <p className="wl-error" role="alert">{dlgError}</p>}
        {step === "waiting" ? <>
          {windowClosed && <p className="wl-help" role="status">Sign-in window closed.</p>}
          <div className="wl-actions"><Button type="button" variant="link" size="sm" className="wl-link" disabled={!!busy} onClick={() => void openWindow(handle)}>{busy === "Opening…" ? "Opening…" : "Reopen window"}</Button></div>
          <DialogFooter>
            <Button type="button" variant="outline" disabled={!!busy} onClick={() => void cancel()}>{busy === "Deleting…" ? "Deleting…" : "Cancel"}</Button>
            <Button type="button" disabled={!!busy} onClick={() => void done()}>Done</Button>
          </DialogFooter></>
        : <form onSubmit={e => void submit(e)} aria-label={editing ? "Edit website login" : "Add website login"}>
          <label className="wl-wide">Site URL<Input value={form.url} onChange={e => set({ url: e.target.value })} required disabled={editing} placeholder="https://app.example.com" inputMode="url" autoComplete="off" aria-describedby="wl-origin-preview" /></label>
          <p id="wl-origin-preview" className="wl-help wl-wide" aria-live="polite">
            {preview.origin ? <>Signs in on <strong>{preview.origin}</strong></> : preview.error ? <span className="wl-error">{preview.error}</span> : "https is required, except localhost."}
          </p>
          <label className="wl-wide">Label (optional)<Input value={form.label} onChange={e => set({ label: e.target.value })} placeholder={preview.origin ? hostOf(preview.origin) : "Defaults to the site's host"} /></label>
          <details className="wl-wide" open={creds2} onToggle={e => setCreds2(e.currentTarget.open)}>
            <summary>Also save username and password</summary>
            <div className="wl-fields">
              <p className="wl-help wl-wide">Used only to sign in again if the session expires.</p>
              <label>Username<Input value={form.username} onChange={e => set({ username: e.target.value })} autoComplete="off" placeholder={editing && dlg?.cred?.has_password ? "Re-enter to update" : undefined} /></label>
              <label>Password<Input type="password" value={form.password} onChange={e => set({ password: e.target.value })} autoComplete="new-password" placeholder={editing && dlg?.cred?.has_password ? "Re-enter to update" : undefined} /></label>
              <details className="wl-wide">
                <summary>Advanced: field selectors</summary>
                <fieldset>
                  <legend className="wl-help">CSS selectors, only if the automatic detection fails on this site.</legend>
                  <label>Username selector<Input value={form.user_sel} onChange={e => set({ user_sel: e.target.value })} placeholder="#email" autoComplete="off" /></label>
                  <label>Password selector<Input value={form.pass_sel} onChange={e => set({ pass_sel: e.target.value })} placeholder="#password" autoComplete="off" /></label>
                </fieldset>
              </details>
            </div>
          </details>
          <DialogFooter className="wl-wide">
            <Button type="button" variant="outline" disabled={!!busy} onClick={closeDlg}>Cancel</Button>
            <Button type="submit" disabled={!!busy}>{busy || (editing ? "Save changes" : "Open sign-in window")}</Button>
          </DialogFooter>
        </form>}
      </DialogContent>
    </Dialog>

    <div>
      <h3>Recent fills</h3>
      {loaded && !ops.length && !error && <p className="wl-help">No fills yet. They appear here when an agent signs in for you.</p>}
      <ul aria-label="Recent fill operations">{ops.map(o => {
        const s = STATES[o.state] ?? { label: o.state, tone: "idle" as const, meaning: "" };
        return <li key={o.id}>
          <div className="wl-main">
            <strong>{label(o.handle)} <span className="wl-badge" data-tone={s.tone} data-state={o.state}>{s.label}</span></strong>
            <span className="wl-meta">{s.meaning}{o.error ? ` (${o.error})` : ""}</span>
            <span className="wl-meta">{o.origin} · {o.submit ? "fill and submit" : "fill only"} · {when(o.updated_at)}</span>
          </div>
        </li>;
      })}</ul>
    </div>
  </section>;
}
