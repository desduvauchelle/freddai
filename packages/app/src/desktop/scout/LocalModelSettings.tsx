import { useEffect, useRef, useState } from "react";
import { Input } from "@freddai/ui/components/input";
import { Field, FieldLabel } from "@freddai/ui/components/field";
import type { NotifyFn } from "./toasts";
import { useTypedCommit } from "./use-typed-commit";

const errText = (e: unknown) => (e instanceof Error ? e.message : typeof e === "string" ? e : JSON.stringify(e));

/** Settings › Scout › Models: the local Ollama model for bucket suggestions. Auto-saves ~800 ms after typing stops and on blur, then toasts the result. */
export function LocalModelSettings({ model, onModel, notify }: {
  /** The saved model (`settings.suggestionModel`). */
  model: string;
  /** Persists through the Scout settings patch; resolves to an error message, or undefined once written to disk. */
  onModel: (model: string) => Promise<string | undefined> | string | undefined | void;
  notify?: NotifyFn;
}) {
  const [value, setValue] = useState(model);
  const [saveError, setSaveError] = useState("");
  const lastTried = useRef(model);
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  useEffect(() => { setValue(model); lastTried.current = model; }, [model]);

  const commit = async (raw: string) => {
    const next = raw.trim();
    if (next === lastTried.current) return;
    lastTried.current = next;
    let err: string | undefined;
    try { err = (await onModel(next)) || undefined; } catch (e) { err = errText(e); }
    if (err) {
      console.error("[scout.models]", JSON.stringify({ event: "scout.models.local_save_failed", message: err }));
      lastTried.current = model;
      notify?.({ error: true, title: "Could not save local model", body: err });
      if (alive.current) setSaveError(err);
      return;
    }
    if (alive.current) setSaveError("");
    notify?.({ title: "Local model saved", body: next || "Using the default agent." });
  };
  const typed = useTypedCommit(v => void commit(v));

  return <Field className="max-w-sm"><FieldLabel htmlFor="scout-suggestion-model">Local Ollama model for bucket suggestions</FieldLabel>
    <Input id="scout-suggestion-model" aria-label="Local bucket suggestion model" spellCheck={false} value={value} placeholder="Use default agent"
      onChange={e => { setValue(e.target.value); typed.change(e.target.value); }} onBlur={e => typed.blur(e.currentTarget.value)} />
    {saveError && <p role="alert" className="text-xs text-destructive">Not saved: {saveError}</p>}
  </Field>;
}
