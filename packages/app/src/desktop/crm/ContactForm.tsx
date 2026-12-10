import { useState, type FormEvent } from "react";
import { Button } from "@freddai/ui/components/button";
import { Input } from "@freddai/ui/components/input";
import { Textarea } from "@freddai/ui/components/textarea";
import { errorText } from "../../google";
import type { Contact, ContactInput } from "./types";

type Field = "firstName" | "lastName" | "email" | "phone" | "company" | "jobTitle" | "linkedin" | "location" | "source" | "owner";
const fields: [Field, string][] = [
  ["firstName", "First name"], ["lastName", "Last name"], ["email", "Email"], ["phone", "Phone"], ["company", "Company"], ["jobTitle", "Job title"],
  ["linkedin", "LinkedIn"], ["location", "Location"], ["source", "Source"], ["owner", "Owner"],
];

/** Create (no `contact`) or edit form. Create sends only filled keys; edit sends every field, empty ones as null so they clear. */
export function ContactForm({ contact, submitLabel, onSubmit, onCancel }: {
  contact?: Contact; submitLabel: string; onSubmit: (input: ContactInput) => Promise<void>; onCancel: () => void;
}) {
  const [values, setValues] = useState<Record<Field, string>>(() => Object.fromEntries(fields.map(([k]) => [k, contact?.[k] ?? ""])) as Record<Field, string>);
  const [tags, setTags] = useState(contact?.tags.join(", ") ?? "");
  const [notes, setNotes] = useState(contact?.notes ?? "");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  async function submit(e: FormEvent) {
    e.preventDefault();
    const editing = !!contact;
    const input: ContactInput = {};
    if (contact) input.id = contact.id;
    for (const [k] of fields) {
      const v = values[k].trim();
      if (k === "firstName" || k === "lastName") { if (editing || v) input[k] = v; }
      else if (editing) input[k] = v || null;
      else if (v) input[k] = v;
    }
    const tagList = tags.split(",").map(t => t.trim()).filter(Boolean);
    if (editing || tagList.length) input.tags = tagList;
    const n = notes.trim();
    if (editing) input.notes = n || null; else if (n) input.notes = n;
    setSaving(true); setError("");
    try { await onSubmit(input); }
    catch (err) { setError(`Could not save contact: ${errorText(err)}`); setSaving(false); }
  }

  return <form onSubmit={e => void submit(e)} className="space-y-3">
    <div className="grid gap-3 sm:grid-cols-2">
      {fields.map(([k, label]) => <label key={k} className="space-y-1 text-sm"><span className="text-muted-foreground">{label}</span>
        <Input value={values[k]} onChange={e => setValues(v => ({ ...v, [k]: e.target.value }))} /></label>)}
    </div>
    <label className="block space-y-1 text-sm"><span className="text-muted-foreground">Tags (comma-separated)</span><Input value={tags} onChange={e => setTags(e.target.value)} /></label>
    <label className="block space-y-1 text-sm"><span className="text-muted-foreground">Notes</span><Textarea rows={3} value={notes} onChange={e => setNotes(e.target.value)} /></label>
    {error && <p role="alert" className="inline-error">{error}</p>}
    <div className="flex gap-2"><Button type="submit" disabled={saving}>{saving ? "Saving…" : submitLabel}</Button><Button type="button" variant="ghost" onClick={onCancel}>Cancel</Button></div>
  </form>;
}
