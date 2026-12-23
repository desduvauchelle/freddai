import { useEffect, useRef, useState } from "react";
import { ArrowDown, ArrowUp, CircleAlert } from "lucide-react";
import { commanderApi, DEFAULT_TOKEN_MAXING, type TokenMaxingSettings as Settings, type TokenMaxingStatus as Status } from "./api";

const msg = (e: unknown) => e instanceof Error ? e.message : String(e);
const clampNum = (v: string, min: number, max: number) => Math.min(max, Math.max(min, Number(v) || min));
/** `90` -> "1h 30m"; under a minute -> "under 1m". */
export function span(seconds: number): string {
  if (seconds < 60) return "under 1m";
  const d = Math.floor(seconds / 86_400), h = Math.floor((seconds % 86_400) / 3_600), m = Math.floor((seconds % 3_600) / 60);
  if (d) return h ? `${d}d ${h}h` : `${d}d`;
  if (h) return m ? `${h}h ${m}m` : `${h}h`;
  return `${m}m`;
}
const clock = (epochSeconds: number) => new Date(epochSeconds * 1000).toLocaleString(undefined, { weekday: "short", hour: "2-digit", minute: "2-digit" });
const POLL_MS = 30_000;

/** Token Maxing settings and live status. One Save for the settings; Pause acts at once. */
export function TokenMaxing({ api = commanderApi }: { api?: Pick<typeof commanderApi, "getTokenMaxing" | "saveTokenMaxing"> }) {
  const [status, setStatus] = useState<Status | null>(null), [draft, setDraft] = useState<Settings>(DEFAULT_TOKEN_MAXING);
  const [loadError, setLoadError] = useState(""), [error, setError] = useState(""), [busy, setBusy] = useState(false), [done, setDone] = useState(false);
  const saved = status?.settings ?? null;
  const dirty = !!saved && JSON.stringify(saved) !== JSON.stringify(draft);
  const dirtyRef = useRef(dirty);
  dirtyRef.current = dirty;
  useEffect(() => {
    let alive = true;
    const load = (first: boolean) => api.getTokenMaxing().then(s => {
      if (!alive) return;
      // An older host or a stand-in client can answer with something else: never render from a half-shaped status.
      if (!s?.settings || !s.plan) { setLoadError("Couldn't load Token Maxing: this Mac's Freddai does not support it yet."); return; }
      setStatus(s); setLoadError("");
      // A background refresh never overwrites edits in progress.
      if (first || !dirtyRef.current) setDraft(s.settings);
    }).catch(e => alive && setLoadError(`Couldn't load Token Maxing: ${msg(e)}`));
    void load(true);
    const timer = setInterval(() => void load(false), POLL_MS);
    return () => { alive = false; clearInterval(timer); };
  }, [api]);
  const patch = (p: Partial<Settings>) => { setDraft(d => ({ ...d, ...p })); setDone(false); };
  async function save(settings: Settings, note: boolean) {
    setBusy(true); setError(""); setDone(false);
    try { const s = await api.saveTokenMaxing(settings); setStatus(s); setDraft(s.settings); setDone(note); }
    catch (e) { setError(`Couldn't save: ${msg(e)}`); }
    finally { setBusy(false); }
  }
  const toggle = (list: string[], id: string) => list.includes(id) ? list.filter(x => x !== id) : [...list, id];
  /** Swaps a marked to-do with its neighbour among the marked to-dos of the same project. */
  function move(id: string, by: -1 | 1, group: string[]) {
    const at = group.indexOf(id), other = group[at + by];
    if (!other) return;
    patch({ marks: draft.marks.map(m => m === id ? other : m === other ? id : m) });
  }
  const now = status?.now ?? Math.floor(Date.now() / 1000);
  const plan = status?.plan;
  const next = plan?.next ?? null;
  const running = status?.running ?? null;
  const accountName = (id: string) => status?.accounts.find(a => a.id === id)?.name ?? plan?.accounts.find(a => a.account === id)?.name ?? id;
  const verdictOf = (id: string) => plan?.accounts.find(a => a.account === id);
  const itemOf = (id: string) => plan?.items.find(i => i.todo === id);
  const todos = status?.todos ?? [];
  const projects = (status?.projects ?? []).filter(p => todos.some(t => t.project === p.id));
  const rank = (id: string) => draft.marks.indexOf(id);
  return <div className="commander-profile commander-settings token-maxing">
    <section aria-labelledby="tm-title">
      <h3 id="tm-title">Token Maxing</h3>
      <p className="commander-muted">Shortly before a subscription's weekly reset, Freddai can spend what is left of it on to-dos you marked, one at a time, and stops at your reserve. Off unless you turn it on.</p>
      {loadError && <p className="commander-error" role="alert"><CircleAlert size={13} aria-hidden="true" />{loadError}</p>}
      <label className="commander-check"><input type="checkbox" checked={draft.enabled} onChange={e => patch({ enabled: e.target.checked })} />Enable Token Maxing</label>
      <label className="commander-check"><input type="checkbox" checked={draft.dryRun} onChange={e => patch({ dryRun: e.target.checked })} />Dry run: show what would start, start nothing</label>
    </section>
    {status && <section aria-labelledby="tm-now" className="token-maxing-now">
      <h3 id="tm-now">Right now</h3>
      <dl role="status">
        {running && <><dt>Running</dt><dd>{running.title} on {accountName(running.account)}, for {span(Math.max(0, now - running.startedAt))}. Stops at the reset ({clock(running.resetAt)}) or at {saved?.reservePercent}% left.</dd></>}
        {!running && <><dt>{saved?.enabled && !saved.paused && !saved.dryRun ? "Next" : "Would be next"}</dt>
        <dd>{next ? <>{next.title} <span className="commander-muted">in {next.projectName}</span></> : "Nothing"}</dd></>}
        {next && <><dt>Account</dt><dd>{next.accountName}: {Math.round(next.remaining)}% left, {Math.floor(next.budget)} points usable</dd>
          <dt>Reset</dt><dd>in {span(Math.max(0, next.resetAt - now))} ({clock(next.resetAt)})</dd></>}
        {plan?.idle && <><dt>Status</dt><dd>{plan.idle}</dd></>}
        {saved?.enabled && saved.dryRun && !saved.paused && next && <><dt>Status</dt><dd>Dry run: nothing is started.</dd></>}
      </dl>
      {saved?.enabled && <div className="commander-card-actions">
        <button type="button" className="commander-btn" disabled={busy} onClick={() => void save({ ...saved, paused: !saved.paused }, false)}>{saved.paused ? "Resume Token Maxing" : "Pause Token Maxing"}</button>
        {dirty && <span className="commander-muted">Unsaved changes below are kept.</span>}
      </div>}
    </section>}
    <section aria-labelledby="tm-accounts">
      <h3 id="tm-accounts">Subscriptions to use up</h3>
      <div className="commander-budget">
        <fieldset>
          <legend>Only these accounts are ever used, and a task never moves to another one</legend>
          {status && !status.accounts.length && <p className="commander-muted">No subscription that reports its usage is connected.</p>}
          {status?.accounts.map(a => {
            const v = draft.accounts.includes(a.id) ? verdictOf(a.id) : undefined;
            return <div key={a.id} className="token-maxing-row">
              <label className="commander-check"><input type="checkbox" checked={draft.accounts.includes(a.id)} onChange={() => patch({ accounts: toggle(draft.accounts, a.id) })} />{a.name}</label>
              {v && <p className="commander-muted" data-eligible={v.eligible}>{v.eligible ? "Ready. " : "Skipped. "}{v.reason}</p>}
            </div>;
          })}
          {draft.accounts.filter(id => !status?.accounts.some(a => a.id === id)).map(id => <div key={id} className="token-maxing-row">
            <label className="commander-check"><input type="checkbox" checked onChange={() => patch({ accounts: toggle(draft.accounts, id) })} />{accountName(id)}</label>
            <p className="commander-muted">Skipped. {verdictOf(id)?.reason ?? "This account is not available."}</p>
          </div>)}
        </fieldset>
        <label>Start this many hours before the reset<input type="number" min={1} max={72} step={1} aria-label="Hours before the reset" value={draft.hoursBeforeReset} onChange={e => patch({ hoursBeforeReset: clampNum(e.target.value, 1, 72) })} /></label>
        <label>Keep this much in reserve (%)<input type="number" min={5} max={90} step={1} aria-label="Reserve percent" value={draft.reservePercent} onChange={e => patch({ reservePercent: clampNum(e.target.value, 5, 90) })} /></label>
        <label>Minutes per task, at most<input type="number" min={5} max={240} step={5} aria-label="Minutes per task" value={draft.maxTaskMinutes} onChange={e => patch({ maxTaskMinutes: Math.floor(clampNum(e.target.value, 5, 240)) })} /></label>
        <label>Usage per task, at most (% of the account)<input type="number" min={1} max={50} step={1} aria-label="Usage per task" value={draft.maxTaskPoints} onChange={e => patch({ maxTaskPoints: clampNum(e.target.value, 1, 50) })} /></label>
        <label>Tasks per reset, at most<input type="number" min={1} max={20} step={1} aria-label="Tasks per reset" value={draft.maxTasksPerWindow} onChange={e => patch({ maxTasksPerWindow: Math.floor(clampNum(e.target.value, 1, 20)) })} /></label>
      </div>
    </section>
    <section aria-labelledby="tm-todos">
      <h3 id="tm-todos">To-dos it may work on</h3>
      <p className="commander-muted">Mark the ones that are safe to do unattended. The order is the priority. Projects must also be allowed under Autonomy.</p>
      {status && !todos.length && <p className="commander-muted">No open to-do with a project yet.</p>}
      {projects.map(p => {
        const mine = todos.filter(t => t.project === p.id);
        const marked = mine.filter(t => rank(t.id) >= 0).sort((a, b) => rank(a.id) - rank(b.id));
        const ids = marked.map(t => t.id);
        return <div key={p.id} className="commander-budget">
          <fieldset>
            <legend>{p.name}</legend>
            {[...marked, ...mine.filter(t => rank(t.id) < 0)].map(t => {
              const on = rank(t.id) >= 0, v = on ? itemOf(t.id) : undefined, at = ids.indexOf(t.id);
              return <div key={t.id} className="token-maxing-row">
                <div className="token-maxing-todo">
                  <label className="commander-check"><input type="checkbox" checked={on} onChange={() => patch({ marks: toggle(draft.marks, t.id) })} />{on && <span className="token-maxing-rank" aria-label={`Priority ${rank(t.id) + 1}`}>{rank(t.id) + 1}</span>}{t.title}</label>
                  {on && <span className="token-maxing-order">
                    <button type="button" className="commander-btn" data-variant="ghost" aria-label={`Move ${t.title} up`} disabled={at <= 0} onClick={() => move(t.id, -1, ids)}><ArrowUp size={14} aria-hidden="true" /></button>
                    <button type="button" className="commander-btn" data-variant="ghost" aria-label={`Move ${t.title} down`} disabled={at < 0 || at >= ids.length - 1} onClick={() => move(t.id, 1, ids)}><ArrowDown size={14} aria-hidden="true" /></button>
                  </span>}
                </div>
                {v && <p className="commander-muted" data-eligible={v.eligible}>{v.eligible ? "" : "Skipped. "}{v.reason}</p>}
              </div>;
            })}
          </fieldset>
        </div>;
      })}
      {draft.marks.filter(id => !todos.some(t => t.id === id)).map(id => <div key={id} className="token-maxing-row">
        <label className="commander-check"><input type="checkbox" checked onChange={() => patch({ marks: toggle(draft.marks, id) })} />{itemOf(id)?.title ?? "Removed to-do"}</label>
        <p className="commander-muted">Skipped. {itemOf(id)?.reason ?? "This to-do is no longer open."}</p>
      </div>)}
    </section>
    {!!status?.log.length && <section aria-labelledby="tm-log">
      <h3 id="tm-log">Recent activity</h3>
      <ul className="token-maxing-log">{status.log.slice(0, 6).map((l, n) => <li key={`${l.at}-${n}`}><time dateTime={new Date(l.at * 1000).toISOString()}>{clock(l.at)}</time> {l.text}</li>)}</ul>
    </section>}
    <div className="commander-card-actions">
      <button type="button" className="commander-btn" data-variant="yes" disabled={busy || !dirty} onClick={() => void save(draft, true)}>{busy ? "Saving…" : "Save Token Maxing"}</button>
      {dirty && saved && <button type="button" className="commander-btn" data-variant="ghost" onClick={() => { setDraft(saved); setError(""); }}>Discard changes</button>}
      {done && <span role="status" className="commander-muted">Saved</span>}
    </div>
    {error && <p className="commander-error" role="alert"><CircleAlert size={13} aria-hidden="true" />{error}</p>}
  </div>;
}
