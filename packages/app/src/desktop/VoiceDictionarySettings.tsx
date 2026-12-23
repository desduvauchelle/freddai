import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { Button } from "@freddai/ui/components/button";
import { Badge } from "@freddai/ui/components/badge";
import { Field, FieldLabel } from "@freddai/ui/components/field";
import { Input } from "@freddai/ui/components/input";
import { Switch } from "@freddai/ui/components/switch";
import { parseKeepAfter, voiceDictionary, type DictionaryHit, type DictionaryRule } from "@freddai/shared/voice/dictionary";
import { useVisiblePoll } from "../hooks/use-visible-poll";

const msg = (e: unknown) => e instanceof Error ? e.message : String(e);
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Splits the corrected text into plain and changed spans (changed = a replacement that a rule inserted). */
export function previewSpans(text: string, hits: DictionaryHit[]): { text: string; changed: boolean }[] {
  const replacements = [...new Set(hits.map(h => h.replacement).filter(Boolean))].sort((a, b) => b.length - a.length);
  if (!replacements.length) return [{ text, changed: false }];
  const re = new RegExp(`(${replacements.map(escapeRe).join("|")})`, "gi");
  return text.split(re).filter(Boolean).map((part, i) => ({ text: part, changed: i % 2 === 1 }));
}

type Draft = { heard: string; replacement: string; keepAfter: string };
const blank: Draft = { heard: "", replacement: "", keepAfter: "" };

function RuleForm({ id, initial, submitLabel, onSubmit, onCancel }: {
  id: string; initial: Draft; submitLabel: string; onSubmit: (d: Draft) => Promise<void>; onCancel?: () => void;
}) {
  const [draft, setDraft] = useState(initial), [error, setError] = useState(""), [busy, setBusy] = useState(false);
  const set = (patch: Partial<Draft>) => setDraft(d => ({ ...d, ...patch }));
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true); setError("");
    try { await onSubmit(draft); } catch (err) { setError(msg(err)); } finally { setBusy(false); }
  };
  return <form className="space-y-3" aria-label={submitLabel === "Add" ? "Add rule" : "Edit rule"} onSubmit={e => void submit(e)}>
    <div className="grid gap-3 sm:grid-cols-3">
      <Field><FieldLabel htmlFor={`${id}-heard`}>Heard as</FieldLabel>
        <Input id={`${id}-heard`} placeholder="RDS CLI" value={draft.heard} onChange={e => set({ heard: e.target.value })} />
        <p className="text-xs text-muted-foreground">Write letter-by-letter words in capitals, e.g. RDS CLI.</p></Field>
      <Field><FieldLabel htmlFor={`${id}-replacement`}>Replace with</FieldLabel>
        <Input id={`${id}-replacement`} placeholder="Ardia CLI" value={draft.replacement} onChange={e => set({ replacement: e.target.value })} /></Field>
      <Field><FieldLabel htmlFor={`${id}-keep`}>Keep after (optional)</FieldLabel>
        <Input id={`${id}-keep`} placeholder="AWS, Amazon" value={draft.keepAfter} onChange={e => set({ keepAfter: e.target.value })} /></Field>
    </div>
    {error && <p role="alert" className="inline-error">{error}</p>}
    <div className="flex gap-2">
      <Button type="submit" size="sm" disabled={busy}>{submitLabel}</Button>
      {onCancel && <Button type="button" variant="ghost" size="sm" onClick={onCancel}>Cancel</Button>}
    </div>
  </form>;
}

function RuleRow({ rule, editing, confirming, onEdit, onStopEdit, onToggle, onAskRemove, onCancelRemove, onRemove, onSave }: {
  rule: DictionaryRule; editing: boolean; confirming: boolean;
  onEdit: () => void; onStopEdit: () => void; onToggle: (next: boolean) => void;
  onAskRemove: () => void; onCancelRemove: () => void; onRemove: () => void; onSave: (d: Draft) => Promise<void>;
}) {
  if (editing) return <li className="py-3">
    <RuleForm id={`dict-edit-${rule.id}`} submitLabel="Save" onCancel={onStopEdit} onSubmit={onSave}
      initial={{ heard: rule.heard, replacement: rule.replacement, keepAfter: rule.keepAfter.join(", ") }} />
  </li>;
  const label = `${rule.heard} → ${rule.replacement}`;
  return <li className="flex items-center justify-between gap-3 py-3" data-enabled={rule.enabled}>
    <div className={`min-w-0 ${rule.enabled ? "" : "opacity-50"}`}>
      <div><strong>{rule.heard}</strong> → <strong>{rule.replacement}</strong>{" "}
        {rule.source === "agent" && <Badge variant="secondary">Added by Master Chief</Badge>}</div>
      {rule.keepAfter.length > 0 && <div className="capture-help">except after {rule.keepAfter.join(", ")}</div>}
    </div>
    <div className="flex shrink-0 items-center gap-2">
      <Switch aria-label={`Enable rule ${label}`} checked={rule.enabled} onCheckedChange={onToggle} />
      {confirming ? <>
        <span className="capture-help">Remove this rule?</span>
        <Button variant="outline" size="sm" aria-label={`Confirm remove ${label}`} onClick={onRemove}>Remove</Button>
        <Button variant="ghost" size="sm" onClick={onCancelRemove}>Keep</Button>
      </> : <>
        <Button variant="ghost" size="sm" aria-label={`Edit ${label}`} onClick={onEdit}>Edit</Button>
        <Button variant="ghost" size="sm" aria-label={`Remove ${label}`} onClick={onAskRemove}>Remove</Button>
      </>}
    </div>
  </li>;
}

function TryIt() {
  const [text, setText] = useState(""), [result, setResult] = useState<{ text: string; hits: DictionaryHit[] } | null>(null), [error, setError] = useState("");
  const seq = useRef(0);
  useEffect(() => {
    const mine = ++seq.current;
    if (!text.trim()) { setResult(null); setError(""); return; }
    const timer = setTimeout(() => {
      voiceDictionary.preview(text).then(r => { if (mine === seq.current) { setResult(r); setError(""); } })
        .catch(e => { if (mine === seq.current) { setResult(null); setError(msg(e)); } });
    }, 200);
    return () => clearTimeout(timer);
  }, [text]);
  return <Field>
    <FieldLabel htmlFor="voice-dictionary-try">Try it</FieldLabel>
    <Input id="voice-dictionary-try" placeholder="Type what you would say, e.g. the Ardia CLI" value={text} onChange={e => setText(e.target.value)} />
    {error && <p role="alert" className="inline-error">{error}</p>}
    {result && <p role="status" aria-label="Corrected text" data-testid="dictionary-preview">
      {previewSpans(result.text, result.hits).map((s, i) => s.changed ? <mark key={i}>{s.text}</mark> : <span key={i}>{s.text}</span>)}
    </p>}
  </Field>;
}

/** Settings section for the voice transcription dictionary: heard -> replacement rules for dictation and calls. */
export function VoiceDictionarySettings() {
  const [rules, setRules] = useState<DictionaryRule[] | null>(null), [loadError, setLoadError] = useState("");
  const [addKey, setAddKey] = useState(0), [actionError, setActionError] = useState(""), [editingId, setEditingId] = useState<string | null>(null), [confirmId, setConfirmId] = useState<string | null>(null);

  const reload = useCallback(async () => {
    try { setRules(await voiceDictionary.list()); setLoadError(""); }
    catch (e) { setLoadError(msg(e)); }
  }, []);
  useEffect(() => { void reload(); }, [reload]);
  useVisiblePoll(reload, 3000);

  const act = async (run: () => Promise<unknown>) => {
    setActionError("");
    try { await run(); await reload(); } catch (e) { setActionError(msg(e)); }
  };
  const toInput = (d: Draft) => ({ heard: d.heard, replacement: d.replacement, keepAfter: parseKeepAfter(d.keepAfter) });

  return <section aria-label="Dictionary" className="space-y-4">
    <h3>Dictionary</h3>
    <p className="capture-help">Fix words Freddy keeps mishearing. Applies to dictation and calls on all your devices, never to typed messages or past messages.</p>
    {loadError && <p role="alert" className="inline-error">Cannot load the dictionary: {loadError}</p>}
    {!rules && !loadError && <p className="capture-help">Loading…</p>}
    {rules && rules.length === 0 && <p className="capture-help">No rules yet.</p>}
    {rules && rules.length > 0 && <ul aria-label="Dictionary rules" className="divide-y divide-border">
      {rules.map(rule => <RuleRow key={rule.id} rule={rule} editing={editingId === rule.id} confirming={confirmId === rule.id}
        onEdit={() => { setEditingId(rule.id); setConfirmId(null); }} onStopEdit={() => setEditingId(null)}
        onToggle={next => void act(() => voiceDictionary.update(rule.id, { enabled: next }))}
        onAskRemove={() => setConfirmId(rule.id)} onCancelRemove={() => setConfirmId(null)}
        onRemove={() => { setConfirmId(null); void act(() => voiceDictionary.remove(rule.id)); }}
        onSave={async d => { await voiceDictionary.update(rule.id, toInput(d)); setEditingId(null); await reload(); }} />)}
    </ul>}
    {actionError && <p role="alert" className="inline-error">{actionError}</p>}
    <RuleForm id="dict-add" submitLabel="Add" initial={blank}
      onSubmit={async d => { await voiceDictionary.add(toInput(d)); setAddKey(k => k + 1); await reload(); }} key={`add-${addKey}`} />
    <TryIt />
  </section>;
}
