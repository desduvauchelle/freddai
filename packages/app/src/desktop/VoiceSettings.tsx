import { RecordingReview } from "../RecordingReview";
import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { useVisiblePoll } from "../hooks/use-visible-poll";
import { Button } from "@freddai/ui/components/button";
import { Badge } from "@freddai/ui/components/badge";
import { Field, FieldContent, FieldDescription, FieldLabel } from "@freddai/ui/components/field";
import { Switch } from "@freddai/ui/components/switch";
import { LocalVoiceSettings } from "./LocalVoiceSettings";
import { VoiceDictionarySettings } from "./VoiceDictionarySettings";
import { LANGUAGE_OPTIONS, SHORTCUT_OPTIONS, downloadPercent, formatBytes, useVoice, voice, type VoiceModel, type VoiceShortcut } from "./voice";

export function VoiceSettings({ native }: { native: boolean }) {
  const { status, statusError } = useVoice();
  const downloading = !!status?.models.some(m => m.download && !m.download.error);
  useEffect(() => {
    if (!native) return;
    void voice.refresh();
  }, [native]);
  const [debugMessage, setDebugMessage] = useState(""), [debugError, setDebugError] = useState("");
  const debugAction = async (run: () => Promise<string>) => {
    setDebugMessage(""); setDebugError("");
    try { setDebugMessage(await run()); } catch (e) { setDebugError(e instanceof Error ? e.message : String(e)); }
  };
  useVisiblePoll(() => voice.refresh(), downloading ? 500 : 3000, { enabled: native });
  if (!native) return <section aria-labelledby="voice-settings-heading">
    <h2 id="voice-settings-heading" className="sr-only">Voice</h2>
    <p className="capture-help">Voice dictation needs the Mac app.</p>
  </section>;
  const anyInstalled = !!status?.models.some(m => m.installed);
  const activeModel = status?.models.find(m => m.id === status.activeModel);
  const languageApplies = activeModel?.appliesLanguage !== false;
  return <section aria-labelledby="voice-settings-heading" className="space-y-6">
    <h2 id="voice-settings-heading" className="sr-only">Voice</h2>
    <Field orientation="horizontal">
      <FieldContent>
        <FieldLabel htmlFor="voice-enabled">Enable voice dictation</FieldLabel>
        <FieldDescription>{anyInstalled || status?.enabled ? "Hold a key or the microphone button in a composer, speak, and release to insert the text. Audio is transcribed on this Mac." : "Download a model first"}</FieldDescription>
      </FieldContent>
      <Switch id="voice-enabled" checked={!!status?.enabled} disabled={!status || (!anyInstalled && !status.enabled)} onCheckedChange={next => void voice.updateSettings({ enabled: next })} />
    </Field>
    <Field orientation="horizontal">
      <FieldContent>
        <FieldLabel htmlFor="voice-remove-fillers">Remove filler words</FieldLabel>
        <FieldDescription>Remove hesitation sounds like “um”, “uh”, and “erm” from Mac and phone dictation. On by default; turn off to keep the original transcript.</FieldDescription>
      </FieldContent>
      <Switch id="voice-remove-fillers" checked={status?.removeFillerWords ?? true} disabled={!status} onCheckedChange={next => void voice.updateSettings({ removeFillerWords: next })} />
    </Field>
    <div className="space-y-3">
      <Field orientation="horizontal">
        <FieldContent>
          <FieldLabel htmlFor="voice-call-debug">Call debug recording</FieldLabel>
          <FieldDescription>Keep the audio, transcripts, replies and timings of every voice call on this Mac (in the call-debug folder) so calls can be analysed afterwards. Off by default. The original 30-call / 2 GB rotation stops once recording review is configured. Turning review off pauses it without resuming automatic deletion.</FieldDescription>
        </FieldContent>
        <Switch id="voice-call-debug" checked={status?.callDebug ?? false} disabled={!status} onCheckedChange={next => void voice.updateSettings({ callDebug: next })} />
      </Field>
      <div className="flex gap-2">
        <Button variant="outline" size="sm" onClick={() => void debugAction(async () => { await invoke("call_debug_open_folder"); return ""; })}>Open debug folder</Button>
        <Button variant="outline" size="sm" onClick={() => {
          if (!window.confirm("Delete all call debug recordings on this Mac? This cannot be undone.")) return;
          void debugAction(async () => { const r = await invoke<{ deleted: number }>("call_debug_delete_all"); return `Deleted ${r.deleted} ${r.deleted === 1 ? "recording" : "recordings"}.`; });
        }}>Delete all recordings</Button>
      </div>
      {debugMessage && <p role="status" className="capture-help">{debugMessage}</p>}
      {debugError && <p role="alert" className="inline-error">{debugError}</p>}
    </div>
    <div>
      <RecordingReview />
      <h3>Speech models</h3>
      {!status && !statusError && <p className="capture-help">Loading…</p>}
      {status?.modelNotice && <p role="alert" className="inline-error">{status.modelNotice}</p>}
      <ul aria-label="Speech models">
        {status?.models.map(model => <ModelRow key={model.id} model={model} active={status.activeModel === model.id} choose={!!status.retiredModel && model.recommended} />)}
      </ul>
      {!!status?.leftoverModels?.length && <div>
        <h4>Old models on this Mac</h4>
        <p className="capture-help">These models are no longer offered. Remove them to free the space.</p>
        <ul aria-label="Old speech models">
          {status.leftoverModels.map(old => <li key={old.id} className="voice-model">
            <div className="voice-model-info"><strong>{old.id}</strong> <span className="voice-model-meta">{formatBytes(old.sizeBytes)}</span></div>
            <div className="voice-model-actions">
              <Button variant="ghost" size="sm" aria-label={`Remove ${old.id}`} onClick={() => {
                if (!window.confirm(`Remove ${old.id}? It is no longer offered, so it cannot be downloaded again.`)) return;
                void voice.deleteModel(old.id);
              }}>Remove</Button>
            </div>
          </li>)}
        </ul>
      </div>}
    </div>
    <Field>
      <FieldLabel htmlFor="voice-shortcut">Hold to talk</FieldLabel>
      <select id="voice-shortcut" className="voice-select" value={status?.shortcut ?? "AltRight"} disabled={!status?.enabled}
        onChange={e => void voice.updateSettings({ shortcut: e.target.value as VoiceShortcut })}>
        {SHORTCUT_OPTIONS.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
      </select>
      <FieldDescription>{status?.shortcut === "None" ? "Hold-to-talk key is off. Use the microphone button in a composer." : "Works while Freddai is focused. Pressing any other key while holding cancels, so shortcuts that use the key still work."}</FieldDescription>
    </Field>
    <Field>
      <FieldLabel htmlFor="voice-language">Language</FieldLabel>
      <select id="voice-language" className="voice-select" value={status?.language ?? "auto"} disabled={!status || !languageApplies}
        onChange={e => void voice.updateSettings({ language: e.target.value })}>
        {LANGUAGE_OPTIONS.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
      </select>
      {!languageApplies && activeModel && <FieldDescription>{activeModel.languageLabel === "English only"
        ? `${activeModel.name} only transcribes English, so there is no language setting.`
        : `${activeModel.name} detects the language itself, so this setting is not used. It applies to the Whisper models.`}</FieldDescription>}
    </Field>
    {statusError && <p role="alert" className="inline-error">{statusError}</p>}
    <VoiceDictionarySettings />
    <LocalVoiceSettings />
  </section>;
}

function Meter({ label, value }: { label: string; value: number }) {
  return <div className="voice-meter" role="img" aria-label={`${label} ${value} of 5`}>
    <span className="voice-meter-label" aria-hidden="true">{label}</span>
    <span className="voice-meter-segments" aria-hidden="true">{[1, 2, 3, 4, 5].map(i => <i key={i} data-filled={i <= value} />)}</span>
  </div>;
}

function ModelRow({ model, active, choose }: { model: VoiceModel; active: boolean; choose?: boolean }) {
  const d = model.download, inProgress = !!d && !d.error;
  return <li className="voice-model">
    <div className="voice-model-info">
      <div><strong>{model.name}</strong> {model.recommended && <Badge variant="secondary">{choose ? "Recommended: choose this one" : "Recommended"}</Badge>} {active && <Badge>Active</Badge>}</div>
      <div className="voice-model-meta">{model.description}</div>
      <div className="voice-model-meta">{model.languageLabel} · {formatBytes(model.sizeBytes)}</div>
      <div className="voice-model-meters">
        <Meter label="Quality" value={model.quality} />
        <Meter label="Speed" value={model.speed} />
      </div>
      {d?.error && <div className="voice-error" role="alert">Download failed: {d.error}</div>}
    </div>
    <div className="voice-model-actions">
      {inProgress && <>
        <div className="voice-progress" role="progressbar" aria-label={`Downloading ${model.name}`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={downloadPercent(d!)}><div style={{ width: `${downloadPercent(d!)}%` }} /></div>
        <span className="voice-model-meta">{downloadPercent(d!)}% downloaded</span>
        <Button variant="ghost" size="sm" onClick={() => void voice.cancelDownload(model.id)}>Cancel</Button>
      </>}
      {!inProgress && !model.installed && <Button variant="outline" size="sm" onClick={() => void voice.downloadModel(model.id)}>{d?.error ? "Retry" : "Download"}</Button>}
      {!inProgress && model.installed && <>
        {!active && <Button variant="outline" size="sm" onClick={() => void voice.updateSettings({ activeModel: model.id })}>Use this model</Button>}
        <Button variant="ghost" size="sm" onClick={() => {
          if (!window.confirm(`Remove ${model.name}? You can download it again later.`)) return;
          void voice.deleteModel(model.id);
        }}>Remove</Button>
      </>}
    </div>
  </li>;
}
