import { useEffect, useRef, useState } from "react";
import { KeyRound, Loader2 } from "lucide-react";
import { Button } from "@freddai/ui/components/button";
import { Input } from "@freddai/ui/components/input";
import { Field, FieldLabel } from "@freddai/ui/components/field";
import { tauriOpenRouterApi, type OpenRouterApi, type OpenRouterDecisionModel, type OpenRouterStatus } from "../../openrouter-client";
import type { NotifyFn } from "./toasts";
import { useTypedCommit } from "./use-typed-commit";

const errText = (e: unknown) => (e instanceof Error ? e.message : typeof e === "string" ? e : JSON.stringify(e));
const alertClass = "rounded-lg border border-destructive/30 bg-destructive/5 p-3 text-sm text-destructive";
const selectClass = "h-9 w-full rounded-lg border border-input bg-transparent px-2.5 text-sm text-foreground outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 disabled:cursor-not-allowed disabled:opacity-50";
const CUSTOM = "__custom__";
/** Resolves to an error message, or undefined once the setting is on disk. */
type SaveSetting = (value: string) => Promise<string | undefined> | string | undefined | void;
const NO_TOOLS = "This model does not support tool calls. Scout triage needs them, so runs will fail.";

/** Settings › Scout › Models: hosted OpenRouter model for Scout's bucket suggestions and triage. The key never comes back from the host and is never logged. */
export function OpenRouterSettings({ api = tauriOpenRouterApi, model, onModel, classifierModel, onClassifierModel, notify }: {
  api?: OpenRouterApi;
  /** The saved model slug (`settings.openrouterModel`). */
  model: string;
  /** Persists the model through the Scout settings patch; resolves to an error message, or undefined once written to disk. */
  onModel: SaveSetting;
  /** The saved classifier model slug (`settings.classifierModel`); empty = off. */
  classifierModel: string;
  /** Persists the classifier model through the Scout settings patch; same contract as `onModel`. */
  onClassifierModel: SaveSetting;
  /** Toast stack: a saved or failed model change is confirmed here. */
  notify?: NotifyFn;
}) {
  const [status, setStatus] = useState<OpenRouterStatus | null>(null);
  const [key, setKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  /** The saved-key row shows the input again ("Replace key"); `confirmRemove` asks once before "Remove key" calls the host. */
  const [replacing, setReplacing] = useState(false);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [modelInput, setModelInput] = useState(model);
  const [modelChecking, setModelChecking] = useState(false);
  const [modelNote, setModelNote] = useState<{ kind: "ok" | "warn" | "error"; text: string } | null>(null);
  const [classifierInput, setClassifierInput] = useState("");
  const [classifierChecking, setClassifierChecking] = useState(false);
  const [classifierNote, setClassifierNote] = useState<{ kind: "ok" | "error"; text: string } | null>(null);
  const [decisionModels, setDecisionModels] = useState<OpenRouterDecisionModel[] | null>(null);
  const [decisionError, setDecisionError] = useState("");
  const [decisionAttempt, setDecisionAttempt] = useState(0);
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  /** The last value a save was tried for, so a debounce followed by a blur does not save twice. */
  const modelTried = useRef(model);
  const classifierTried = useRef(classifierModel);
  useEffect(() => { setModelInput(model); modelTried.current = model; }, [model]);

  const fail = (what: string, e: unknown): string => {
    const message = errText(e);
    console.error("[scout.openrouter]", JSON.stringify({ event: `scout.openrouter.${what}_failed`, message }));
    return message;
  };

  useEffect(() => {
    api.status().then(s => { if (alive.current) setStatus(s); }, e => { const m = fail("status", e); if (alive.current) setError(m); });
  }, [api]);

  const setKeyTo = async (value: string | null) => {
    setBusy(true);
    try { const s = await api.setKey(value); if (alive.current) { setStatus(s); setError(""); setKey(""); setReplacing(false); setConfirmRemove(false); } }
    catch (e) { const m = fail(value === null ? "remove_key" : "save_key", e); if (alive.current) setError(m); }
    finally { if (alive.current) setBusy(false); }
  };

  /** Writes one setting and confirms it: success toast, or an error toast with the host's message. Returns the error message, or undefined when saved. */
  const persist = async (save: SaveSetting, value: string, ok: { title: string; body: string }, failTitle: string, event: string): Promise<string | undefined> => {
    let err: string | undefined;
    try { err = (await save(value)) || undefined; } catch (e) { err = errText(e); }
    if (err) { console.error("[scout.openrouter]", JSON.stringify({ event, message: err })); notify?.({ error: true, title: failTitle, body: err }); return err; }
    notify?.({ title: ok.title, body: ok.body });
    return undefined;
  };

  const commitModel = async (raw: string) => {
    const slug = raw.trim();
    if (slug === modelTried.current) return;
    modelTried.current = slug;
    setModelNote(null);
    const save = () => persist(onModel, slug, { title: "Scout model saved", body: slug ? `Agent model: ${slug}` : "Agent model cleared." }, "Could not save Scout model", "scout.openrouter.save_model_failed");
    const notSaved = (err: string) => { modelTried.current = model; if (alive.current) setModelNote({ kind: "error", text: `Not saved: ${err}` }); };
    if (!slug) { const err = await save(); if (err) notSaved(err); return; }
    setModelChecking(true);
    try {
      const r = await api.checkModel(slug);
      if (!alive.current) return;
      if (!r.ok) { modelTried.current = model; setModelNote({ kind: "error", text: r.error || `Model "${slug}" was not found on OpenRouter.` }); return; }
      const err = await save();
      if (err) { notSaved(err); return; }
      if (!alive.current) return;
      setModelNote(r.supportsTools ? { kind: "ok", text: "Model found" } : { kind: "warn", text: NO_TOOLS });
    } catch (e) { modelTried.current = model; const m = fail("check_model", e); if (alive.current) setModelNote({ kind: "error", text: m }); }
    finally { if (alive.current) setModelChecking(false); }
  };
  const typedModel = useTypedCommit(v => void commitModel(v));

  /** Dropdown pick or typed ID, one setting. The typed ID is checked against OpenRouter's decision models before it is saved. */
  const commitClassifier = async (raw: string, checked: boolean) => {
    const slug = raw.trim();
    if (slug === classifierTried.current) return;
    classifierTried.current = slug;
    setClassifierNote(null);
    const revert = (text: string) => { classifierTried.current = classifierModel; if (alive.current) setClassifierNote({ kind: "error", text }); };
    if (checked && slug) {
      setClassifierChecking(true);
      try {
        const r = await api.checkModel(slug, "decisions");
        if (!alive.current) return;
        if (!r.ok) { revert(r.error || `Model "${slug}" was not found on OpenRouter.`); return; }
      } catch (e) { revert(fail("check_classifier_model", e)); return; }
      finally { if (alive.current) setClassifierChecking(false); }
    }
    const err = await persist(onClassifierModel, slug, { title: "Scout model saved", body: slug ? `Bucket classifier: ${slug}` : "Bucket classifier: Off" }, "Could not save Scout model", "scout.openrouter.save_classifier_failed");
    if (err) revert(`Not saved: ${err}`);
    else if (alive.current && slug && !listed) setClassifierNote({ kind: "ok", text: "Model found" });
  };
  const listed = !!decisionModels?.some(m => m.id === classifierModel);
  const typedClassifier = useTypedCommit(v => { if (!v.trim() && listed) return; void commitClassifier(v, true); });

  const keyUsable = !!status?.configured && status.verified !== false;
  useEffect(() => { classifierTried.current = classifierModel; }, [classifierModel]);
  /** The text box holds the saved ID only when it is not one of the list's models (the dropdown then reads "Custom"). */
  useEffect(() => { setClassifierInput(listed ? "" : classifierModel); }, [classifierModel, listed]);
  /** The decision model list loads once a usable key is present, and again after Retry or a key change. */
  useEffect(() => {
    setDecisionModels(null);
    setDecisionError("");
    if (!keyUsable) return;
    let current = true;
    api.decisionModels().then(
      list => { if (current && alive.current) setDecisionModels(list); },
      e => { const m = errText(e); console.error("[scout.openrouter]", JSON.stringify({ event: "openrouter.decision_models_failed", reason: m })); if (current && alive.current) setDecisionError(m); },
    );
    return () => { current = false; };
  }, [api, keyUsable, decisionAttempt]);

  const configured = !!status?.configured;
  const rejected = configured && status?.verified === false;
  const showInput = !!status && (!configured || replacing);
  const badge = rejected
    ? { text: `Key rejected${status?.error ? `: ${status.error}` : ""}`, cls: "border-destructive/30 bg-destructive/5 text-destructive" }
    : status?.verified === true ? { text: "Verified", cls: "border-emerald-600/30 bg-emerald-600/10 text-emerald-700 dark:text-emerald-400" }
    : { text: "Saved, not verified yet", cls: "border-border bg-muted text-muted-foreground" };
  return <section aria-labelledby="scout-openrouter-heading" className="space-y-3 border-b px-3.5 py-3">
    <div className="space-y-1">
      <h3 id="scout-openrouter-heading" className="text-sm font-medium">Scout model (OpenRouter)</h3>
      <p className="max-w-xl text-xs text-muted-foreground">Run bucket suggestions and email triage on a hosted model. The key is stored in the Mac Keychain.</p>
    </div>
    {error && <p role="alert" className={alertClass}>{error}</p>}
    {!status && !error && <p role="status" className="flex items-center gap-1.5 text-sm text-muted-foreground"><Loader2 size={14} className="animate-spin" aria-hidden="true" />Checking the saved key…</p>}
    {configured && (
      <div className="flex flex-wrap items-center gap-2 rounded-lg border bg-muted/30 px-3 py-2" data-testid="openrouter-key-saved" aria-busy={busy || undefined}>
        <KeyRound size={16} className="shrink-0 text-muted-foreground" aria-hidden="true" />
        <div className="min-w-0 flex-1">
          <p className="text-sm font-medium">OpenRouter key saved</p>
          <p className="font-mono text-xs text-muted-foreground" data-testid="openrouter-key-mask">sk-or-••••••••</p>
        </div>
        <span className={`inline-flex max-w-full items-center rounded-full border px-2 py-0.5 text-xs font-medium ${badge.cls}`} data-testid="openrouter-key-badge" role={rejected ? "alert" : "status"}>{badge.text}</span>
        {busy && <span role="status" className="flex items-center gap-1 text-xs text-muted-foreground"><Loader2 size={12} className="animate-spin" aria-hidden="true" />Working…</span>}
        {confirmRemove
          ? <span className="flex items-center gap-1.5" role="group" aria-label="Confirm removing the key">
              <span className="text-xs text-muted-foreground">Remove the saved key?</span>
              <Button type="button" size="sm" variant="destructive" disabled={busy} onClick={() => void setKeyTo(null)}>Yes, remove</Button>
              <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => setConfirmRemove(false)}>Keep</Button>
            </span>
          : <>
              {!replacing && <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => { setReplacing(true); setError(""); }}>Replace key</Button>}
              <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => setConfirmRemove(true)}>Remove key</Button>
            </>}
      </div>
    )}
    {configured && !rejected && status?.error && <p role="alert" className={alertClass}>{status.error}</p>}
    {!configured && status && <p className="text-sm text-muted-foreground">No key set</p>}
    {showInput && (
      <form className="flex flex-wrap items-end gap-2" aria-busy={busy || undefined} onSubmit={e => { e.preventDefault(); if (key.trim()) void setKeyTo(key.trim()); }}>
        <Field className="min-w-60 flex-1"><FieldLabel htmlFor="openrouter-key" className="sr-only">OpenRouter API key</FieldLabel>
          <Input id="openrouter-key" type="password" autoComplete="off" spellCheck={false} aria-label="OpenRouter API key" placeholder="Paste your OpenRouter API key" value={key} onChange={e => setKey(e.target.value)} disabled={busy} autoFocus={replacing} /></Field>
        <Button type="submit" variant="outline" disabled={busy || !key.trim()}>{busy ? <><Loader2 size={14} className="animate-spin" aria-hidden="true" />Verifying…</> : "Save key"}</Button>
        {replacing && <Button type="button" variant="ghost" disabled={busy} onClick={() => { setReplacing(false); setKey(""); }}>Cancel</Button>}
      </form>
    )}
    <Field className="max-w-xl"><FieldLabel htmlFor="openrouter-model">Scout agent model <span className="font-normal text-muted-foreground">(Optional)</span></FieldLabel>
      <Input id="openrouter-model" aria-label="OpenRouter model" spellCheck={false} placeholder="vendor/model-name" value={modelInput} aria-busy={modelChecking || undefined}
        onChange={e => { setModelInput(e.target.value); typedModel.change(e.target.value); }} onBlur={e => typedModel.blur(e.currentTarget.value)} disabled={busy} />
      <p className="text-xs text-muted-foreground">Runs Scout's bucket suggestions and email triage. Type an OpenRouter model ID. When empty, Scout uses the local model below if set, otherwise your default agent.</p>
      {modelChecking && <p role="status" className="flex items-center gap-1.5 text-xs text-muted-foreground"><Loader2 size={12} className="animate-spin" aria-hidden="true" />Checking the model…</p>}</Field>
    {modelNote && (modelNote.kind === "ok" ? <p role="status" className="text-sm text-emerald-700 dark:text-emerald-400">{modelNote.text}</p> : <p role="alert" className={alertClass}>{modelNote.text}</p>)}
    <Field className="max-w-xl"><FieldLabel htmlFor="openrouter-classifier-model">Bucket classifier model <span className="font-normal text-muted-foreground">(Optional)</span></FieldLabel>
      <div className="flex w-full items-center gap-2">
        <select id="openrouter-classifier-model" aria-label="Bucket classifier model" className={`${selectClass.replace("w-full ", "")} w-72 shrink-0`} value={classifierModel} disabled={busy || !decisionModels}
          onChange={e => { const v = e.target.value; if (v === CUSTOM) return; typedClassifier.cancel(); setClassifierInput(""); void commitClassifier(v, false); }}>
          <option value="">Off</option>
          {(decisionModels ?? []).map(m => <option key={m.id} value={m.id}>{m.name}</option>)}
          {classifierModel && !listed && <option value={classifierModel}>{decisionModels ? "Custom" : classifierModel}</option>}
        </select>
        <span className="text-xs text-muted-foreground" aria-hidden="true">or</span>
        <Input aria-label="Bucket classifier model ID" className="min-w-0 flex-1" spellCheck={false} placeholder="vendor/model-name" value={classifierInput} disabled={busy || !keyUsable} aria-busy={classifierChecking || undefined}
          onChange={e => { setClassifierInput(e.target.value); typedClassifier.change(e.target.value); }} onBlur={e => typedClassifier.blur(e.currentTarget.value)} />
      </div>
      {status && !keyUsable && <p className="text-xs text-muted-foreground">{status.configured ? "The saved key was rejected, so the model list cannot load." : "Add an OpenRouter key to choose a classifier model."}</p>}
      <p className="text-xs text-muted-foreground">Pick a model from the list, or type an OpenRouter model ID (vendor/model-name) on the right. You only need one. Sorts new unsorted emails into your buckets during sync; Off means only your rules sort mail.</p>
      {classifierChecking && <p role="status" className="flex items-center gap-1.5 text-xs text-muted-foreground"><Loader2 size={12} className="animate-spin" aria-hidden="true" />Checking the model…</p>}</Field>
    {classifierNote && (classifierNote.kind === "ok" ? <p role="status" className="text-sm text-emerald-700 dark:text-emerald-400">{classifierNote.text}</p> : <p role="alert" className={alertClass}>{classifierNote.text}</p>)}
    {decisionError && <div role="alert" className={`${alertClass} flex flex-wrap items-center gap-2`}><span>Could not load OpenRouter decision models: {decisionError}</span><Button type="button" variant="outline" size="sm" onClick={() => setDecisionAttempt(n => n + 1)}>Retry</Button></div>}
  </section>;
}
