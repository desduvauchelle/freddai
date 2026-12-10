import { useEffect, useState } from "react";
import { Button } from "@freddai/ui/components/button";
import { Field, FieldContent, FieldDescription, FieldLabel } from "@freddai/ui/components/field";
import { Switch } from "@freddai/ui/components/switch";
import { DEFAULT_SHORTCUT, showAndTell, type ShowAndTellSettings as Settings, type ShowAndTellStore } from "./showAndTell";

/** Pure: Tauri accelerator sanity check (non-empty, modifiers then one key). Rust validates for real when saving. */
export function validateShortcut(value: string): string | null {
  const v = value.trim();
  if (!v) return "Enter a shortcut, for example CommandOrControl+Shift+R.";
  const parts = v.split("+").map(p => p.trim());
  if (parts.some(p => !p)) return "Use modifier and key names joined by +, for example CommandOrControl+Shift+R.";
  if (parts.length < 2) return "Include at least one modifier (Command, Control, Alt or Shift).";
  return null;
}

export function ShowAndTellSettings({ native, store = showAndTell }: { native: boolean; store?: ShowAndTellStore }) {
  const [settings, setSettings] = useState<Settings | null>(null);
  const [draft, setDraft] = useState("");
  const [error, setError] = useState("");
  useEffect(() => {
    if (!native) return;
    store.settings.get().then(s => { if (!s) return; setSettings({ shortcut: s.shortcut, enabled: s.enabled, last_split: s.last_split ?? "single", last_mode: s.last_mode ?? "zone" }); setDraft(s.shortcut); if (s.error) setError(s.error); }).catch(e => { console.error("[show-and-tell] settings load failed", e); setError(String(e)); });
  }, [native, store]);
  if (!native) return null;
  const save = async (next: Settings) => {
    try { await store.settings.set(next); setSettings(next); setError(""); }
    catch (e) { console.error("[show-and-tell] settings save failed", e); setError(String(e)); }
  };
  const invalid = validateShortcut(draft);
  return <section aria-labelledby="show-and-tell-settings-heading" className="space-y-6 show-and-tell-settings">
    <h3 id="show-and-tell-settings-heading">Show and tell</h3>
    <Field orientation="horizontal">
      <FieldContent>
        <FieldLabel htmlFor="show-and-tell-enabled">Enable show and tell shortcut</FieldLabel>
        <FieldDescription>Record a screen region while you talk, and hand the bugs you mention to an agent. Works when Freddai is in the background.</FieldDescription>
      </FieldContent>
      <Switch id="show-and-tell-enabled" checked={!!settings?.enabled} disabled={!settings} onCheckedChange={enabled => settings && void save({ ...settings, enabled })} />
    </Field>
    <Field>
      <FieldLabel htmlFor="show-and-tell-shortcut">Show and tell shortcut</FieldLabel>
      <div className="show-and-tell-shortcut">
        <input id="show-and-tell-shortcut" className="voice-select" value={draft} disabled={!settings} spellCheck={false} aria-invalid={!!invalid} aria-describedby="show-and-tell-shortcut-help"
          onChange={e => setDraft(e.target.value)} placeholder={DEFAULT_SHORTCUT} />
        <Button type="button" variant="outline" size="sm" disabled={!settings || !!invalid || draft.trim() === settings.shortcut} onClick={() => settings && void save({ ...settings, shortcut: draft.trim() })}>Save</Button>
      </div>
      <FieldDescription id="show-and-tell-shortcut-help">{invalid ?? `Current: ${settings?.shortcut ?? DEFAULT_SHORTCUT}. Uses Tauri accelerator syntax; CommandOrControl is ⌘ on Mac.`}</FieldDescription>
    </Field>
    {error && <p role="alert" className="inline-error">{error}</p>}
  </section>;
}
