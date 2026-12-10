import { useEffect, useRef, useState } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import { listen } from "@tauri-apps/api/event";
import { Button } from "@freddai/ui/components/button";
import { Field, FieldContent, FieldDescription, FieldLabel } from "@freddai/ui/components/field";
import { Input } from "@freddai/ui/components/input";
import { Switch } from "@freddai/ui/components/switch";
import { Textarea } from "@freddai/ui/components/textarea";
import { loadAckCue, saveAckCue } from "../conversation/ackCue";
import { TEST_SENTENCE, localVoice, tauriLocalSpeech, useLocalVoice, type LocalVoiceStatus } from "./localVoice";

export const SPEECH_MODEL_CREDIT = "Speech model: Qwen3-TTS (Apache-2.0), run with mlx-audio.";
const TEST_TIMEOUT_MS = 30_000;
const message = (e: unknown) => e instanceof Error ? e.message : String(e);

/** What is missing before Local voice can work, or null when it is ready. */
export function localVoiceMissing(status: LocalVoiceStatus): string | null {
  if (status.setup === "installing") return "Setting up the voice engine…";
  if (status.setup === "failed") return "Setup failed. See below.";
  if (status.setup !== "ready") return "Set up the voice engine first.";
  if (!status.voice) return "Add a voice first.";
  return null;
}

/** Opt-in on-device spoken replies: switch, setup, voice import and a test button. */
export function LocalVoiceSettings() {
  const { status, available, error, notice, busy } = useLocalVoice(true);
  const [adding, setAdding] = useState(false);
  const [test, setTest] = useState<{ running: boolean; error: string | null }>({ running: false, error: null });
  const stopTest = useRef<(() => void) | null>(null);
  const [ackCue, setAckCue] = useState(loadAckCue);
  useEffect(() => () => stopTest.current?.(), []);

  if (available === false) return <section aria-label="Local voice"><h3>Local voice</h3><p className="capture-help">Local voice is not available in this build.</p></section>;
  if (!status) return <section aria-label="Local voice"><h3>Local voice</h3>{error ? <p role="alert" className="inline-error">{error}</p> : <p className="capture-help">Loading…</p>}</section>;

  const missing = localVoiceMissing(status);
  const ready = !missing;

  const runTest = async () => {
    setTest({ running: true, error: null });
    const utterance = `test-${Date.now()}`;
    let off: (() => void) | undefined, timer: ReturnType<typeof setTimeout> | undefined, released = false;
    const done = new Promise<void>(resolve => {
      timer = setTimeout(resolve, TEST_TIMEOUT_MS);
      stopTest.current = resolve;
    });
    const release = async () => {
      if (released) return;
      released = true;
      clearTimeout(timer); off?.(); stopTest.current = null;
      await tauriLocalSpeech.release().catch(e => console.warn("[voice-local] release failed", e));
    };
    try {
      const unlisten = await listen("voice-tts://end", () => stopTest.current?.());
      off = typeof unlisten === "function" ? unlisten : undefined;
      await tauriLocalSpeech.warm();
      await tauriLocalSpeech.speak({ utterance, seq: 0, text: TEST_SENTENCE });
      await tauriLocalSpeech.finish(utterance);
      await done;
      setTest({ running: false, error: null });
    } catch (e) {
      console.error("[voice-local] test failed", e);
      setTest({ running: false, error: message(e) });
    } finally { await release(); }
  };

  return <section aria-label="Local voice" className="space-y-4">
    <h3>Local voice</h3>
    <Field orientation="horizontal">
      <FieldContent>
        <FieldLabel htmlFor="voice-local-enabled">Speak replies with a local voice</FieldLabel>
        <FieldDescription>Runs on this Mac, nothing is sent to the cloud. Uses about 2 GB of memory during a call and up to 8 GB while speaking.</FieldDescription>
        {missing && <p className="capture-help" role="status">{missing}</p>}
        {status.enabled && missing && <p className="voice-error" role="alert">Local voice is on but not ready, so calls will stay silent until this is fixed.</p>}
      </FieldContent>
      <Switch id="voice-local-enabled" checked={status.enabled} disabled={busy || (!ready && !status.enabled)} onCheckedChange={next => void localVoice.setEnabled(next)} />
    </Field>

    <Field orientation="horizontal">
      <FieldContent>
        <FieldLabel htmlFor="voice-ack-cue">Acknowledgement sound</FieldLabel>
        <FieldDescription>A soft chime when you stop talking in a call, so the wait before the voice answers is not silent.</FieldDescription>
      </FieldContent>
      <Switch id="voice-ack-cue" checked={ackCue} onCheckedChange={next => { saveAckCue(next); setAckCue(next); }} />
    </Field>

    <div>
      <strong>Setup</strong>
      {status.setup === "missing" && <p className="capture-help">The voice engine is not installed. The first setup downloads about 4 GB.</p>}
      {status.setup === "installing" && <p className="capture-help" role="status">Installing… {status.setupStep ?? ""}</p>}
      {status.setup === "ready" && <p className="capture-help">Ready</p>}
      {status.setup === "failed" && <p className="voice-error" role="alert">Setup failed: {status.setupError ?? "unknown error"}</p>}
      {(status.setup === "missing" || status.setup === "failed") && <Button variant="outline" size="sm" disabled={busy} onClick={() => void localVoice.setup()}>{status.setup === "failed" ? "Retry" : "Set up"}</Button>}
    </div>

    <div>
      <strong>Voice</strong>
      {status.voice ? <p className="capture-help">{status.voice.name}</p> : <p className="capture-help">No voice yet.</p>}
      {status.voices.length > 1 && <select aria-label="Voice" className="voice-select" value={status.voice?.id ?? ""} disabled={busy} onChange={e => void localVoice.selectVoice(e.target.value)}>
        {status.voices.map(v => <option key={v.id} value={v.id}>{v.name}</option>)}
      </select>}
      {status.voice && <p className="capture-help">{status.voice.attribution}</p>}
      <p className="capture-help">{SPEECH_MODEL_CREDIT}</p>
      {!adding && <Button variant="outline" size="sm" onClick={() => setAdding(true)}>Add voice…</Button>}
      {adding && <AddVoice busy={busy} onCancel={() => setAdding(false)} onAdd={async voice => { if (await localVoice.importVoice(voice)) setAdding(false); }} />}
    </div>

    <div>
      <Button variant="outline" size="sm" disabled={!ready || test.running || busy} onClick={() => void runTest()}>{test.running ? "Testing…" : "Test voice"}</Button>
      {test.error && <p className="voice-error" role="alert">Local voice: {test.error}</p>}
    </div>
    {notice && <p className="voice-error" role="alert">Local voice: {notice.message}</p>}
    {error && <p role="alert" className="inline-error">{error}</p>}
  </section>;
}

function AddVoice({ busy, onAdd, onCancel }: { busy: boolean; onAdd: (voice: { wavPath: string; transcript: string; name: string; attribution: string }) => Promise<void>; onCancel: () => void }) {
  const [wavPath, setWavPath] = useState("");
  const [transcript, setTranscript] = useState("");
  const [name, setName] = useState("");
  const [attribution, setAttribution] = useState("");
  const [pickError, setPickError] = useState<string | null>(null);
  const pick = async () => {
    try {
      const chosen = await open({ multiple: false, directory: false, title: "Choose a voice sample", filters: [{ name: "WAV audio", extensions: ["wav"] }] });
      if (typeof chosen === "string") setWavPath(chosen);
      setPickError(null);
    } catch (e) { setPickError(message(e)); }
  };
  const valid = !!wavPath.trim() && !!transcript.trim() && !!name.trim();
  return <form className="space-y-3" aria-label="Add voice" onSubmit={e => { e.preventDefault(); if (valid) void onAdd({ wavPath: wavPath.trim(), transcript: transcript.trim(), name: name.trim(), attribution: attribution.trim() }); }}>
    <Field>
      <FieldLabel htmlFor="voice-local-wav">Voice sample (.wav)</FieldLabel>
      <div className="flex gap-2">
        <Input id="voice-local-wav" placeholder="/path/to/sample.wav" value={wavPath} onChange={e => setWavPath(e.target.value)} />
        <Button type="button" variant="outline" size="sm" onClick={() => void pick()}>Choose…</Button>
      </div>
      {pickError && <p className="voice-error" role="alert">{pickError}</p>}
    </Field>
    <Field>
      <FieldLabel htmlFor="voice-local-transcript">Exact transcript of the sample</FieldLabel>
      <Textarea id="voice-local-transcript" required value={transcript} onChange={e => setTranscript(e.target.value)} />
    </Field>
    <Field>
      <FieldLabel htmlFor="voice-local-name">Name</FieldLabel>
      <Input id="voice-local-name" value={name} onChange={e => setName(e.target.value)} />
    </Field>
    <Field>
      <FieldLabel htmlFor="voice-local-attribution">Credit / attribution</FieldLabel>
      <Input id="voice-local-attribution" placeholder="Who recorded this voice, and under what licence" value={attribution} onChange={e => setAttribution(e.target.value)} />
    </Field>
    <div className="flex gap-2">
      <Button type="submit" size="sm" disabled={!valid || busy}>Add voice</Button>
      <Button type="button" variant="ghost" size="sm" onClick={onCancel}>Cancel</Button>
    </div>
  </form>;
}
