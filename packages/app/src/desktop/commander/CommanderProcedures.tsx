import { useState } from "react";
import { CircleAlert } from "lucide-react";
import { commanderApi, type Procedure, type ProcedureStatus } from "./api";
import { msg, useLoad } from "./CommanderMemory";

const GROUPS: { key: string; title: string; match: (p: Procedure) => boolean }[] = [
  { key: "proven", title: "Active & tested", match: p => p.status === "active" || p.status === "tested" },
  { key: "candidate", title: "Candidates", match: p => p.status === "candidate" },
  { key: "inactive", title: "Disabled & invalidated", match: p => p.status === "disabled" || p.status === "invalidated" },
];
const when = (iso: string | null) => iso ? new Date(iso).toLocaleDateString() : "never";

function Section({ title, items }: { title: string; items: string[] }) {
  if (!items.length) return null;
  return <div><h4>{title}</h4><ul>{items.map((s, i) => <li key={i}>{s}</li>)}</ul></div>;
}

function Row({ p, onSave }: { p: Procedure; onSave: (patch: Parameters<typeof commanderApi.procedureSave>[0]) => Promise<void> }) {
  const [open, setOpen] = useState(false), [editing, setEditing] = useState(false);
  const [name, setName] = useState(p.name), [steps, setSteps] = useState(p.steps.map(s => s.action).join("\n"));
  const inactive = p.status === "disabled" || p.status === "invalidated";
  function startEdit() { setName(p.name); setSteps(p.steps.map(s => s.action).join("\n")); setEditing(true); setOpen(true); }
  async function saveEdit() {
    const lines = steps.split("\n").map(l => l.trim()).filter(Boolean);
    // Keep detail/expect for steps whose text did not change.
    const next = lines.map((action, i) => p.steps[i]?.action === action ? { action, detail: p.steps[i].detail ?? null, expect: p.steps[i].expect ?? null } : { action });
    await onSave({ id: p.id, expected_version: p.version, name: name.trim(), steps: next });
    setEditing(false);
  }
  const status = (s: ProcedureStatus) => onSave({ id: p.id, status: s });
  return <li className="commander-proc" data-status={p.status}>
    <div className="commander-proc-head">
      <div>
        <button type="button" className="commander-proc-toggle" aria-expanded={open} onClick={() => setOpen(!open)}>{p.name}</button>
        <span className="commander-chip" data-muted>{p.status}</span>{p.owner_edited && <span className="commander-chip" data-muted>edited by you</span>}
        <span className="commander-proc-meta">{p.domain} · v{p.version} · used {p.use_count}x, {p.success_count} succeeded · verified {when(p.last_verified_at)}</span>
      </div>
      <div className="commander-card-actions">
        <button type="button" className="commander-btn" data-variant="ghost" aria-label={`${inactive ? "Enable" : "Disable"} procedure: ${p.name}`} onClick={() => void status(inactive ? "active" : "disabled")}>{inactive ? "Enable" : "Disable"}</button>
        <button type="button" className="commander-btn" data-variant="ghost" aria-label={`Edit procedure: ${p.name}`} onClick={startEdit}>Edit</button>
        {p.status !== "invalidated" && <button type="button" className="commander-btn" data-variant="no" aria-label={`Invalidate procedure: ${p.name}`} onClick={() => void status("invalidated")}>Invalidate</button>}
      </div>
    </div>
    {open && !editing && <div className="commander-proc-detail">
      {p.source_summary && <p>{p.source_summary}</p>}
      {p.status === "invalidated" && p.invalidated_reason && <p className="commander-error"><CircleAlert size={13} aria-hidden="true" />Invalidated {when(p.invalidated_at)}: {p.invalidated_reason}</p>}
      <Section title="Preconditions" items={p.preconditions} />
      {p.steps.length > 0 && <div><h4>Steps</h4><ol>{p.steps.map(s => <li key={s.order}>{s.action}{s.detail ? ` (${s.detail})` : ""}{s.expect ? ` -> expect: ${s.expect}` : ""}</li>)}</ol></div>}
      <Section title="Expected evidence" items={p.expected_evidence} />
      <Section title="Failed approaches" items={p.failed_approaches} />
      <Section title="Invalidation criteria" items={p.invalidation} />
      <Section title="Redaction notes" items={p.redaction_notes} />
      {p.source_thread && <p>Source thread: <a href={`freddai://thread/${p.source_thread}`}>{p.source_thread}</a></p>}
    </div>}
    {editing && <form className="commander-proc-form" onSubmit={e => { e.preventDefault(); void saveEdit(); }}>
      <label>Name<input aria-label="Procedure name" value={name} onChange={e => setName(e.target.value)} /></label>
      <label>Steps (one per line)<textarea aria-label="Procedure steps" value={steps} onChange={e => setSteps(e.target.value)} /></label>
      <div className="commander-card-actions">
        <button type="submit" className="commander-btn" data-variant="yes" disabled={!name.trim() || !steps.trim()}>Save changes</button>
        <button type="button" className="commander-btn" data-variant="ghost" onClick={() => setEditing(false)}>Cancel</button>
      </div>
    </form>}
  </li>;
}

export function ProceduresTab() {
  const list = useLoad<Procedure[]>(() => commanderApi.procedures(true), []);
  const [error, setError] = useState("");
  async function save(patch: Parameters<typeof commanderApi.procedureSave>[0]) {
    setError("");
    try { await commanderApi.procedureSave(patch); await list.reload(); } catch (e) { setError(`Couldn't update procedure: ${msg(e)}`); }
  }
  return <div className="commander-stack">
    <p className="commander-empty">Procedures are what agents learned about multi-step tasks. They are knowledge only and never grant permission.</p>
    {(error || list.error) && <p className="commander-error" role="alert"><CircleAlert size={13} aria-hidden="true" />{error || list.error}</p>}
    {!list.value.length && !list.error && <p className="commander-empty">No procedures learned yet.</p>}
    {GROUPS.map(g => {
      const items = list.value.filter(g.match);
      if (!items.length) return null;
      return <section key={g.key} className="commander-proc-group" aria-label={g.title}>
        <h3>{g.title}</h3>
        <ul className="commander-list">{items.map(p => <Row key={p.id} p={p} onSave={save} />)}</ul>
      </section>;
    })}
  </div>;
}
