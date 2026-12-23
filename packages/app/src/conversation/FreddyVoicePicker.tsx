import { useEffect, useId, useRef, useState } from "react";
import { Play, Square } from "lucide-react";
import { Button } from "@freddai/ui/components/button";
import catalog from "../../../../apps/native/voice-tts/presets/catalog.json";
import harbor from "../../../../apps/native/voice-tts/presets/preset-harbor/preview.mp3?url";
import lark from "../../../../apps/native/voice-tts/presets/preset-lark/preview.mp3?url";
import quinn from "../../../../apps/native/voice-tts/presets/preset-quinn/preview.mp3?url";
import rowan from "../../../../apps/native/voice-tts/presets/preset-rowan/preview.mp3?url";
import type { LocalVoiceInfo } from "../desktop/localVoice";
import type { LocalSpeechRequest } from "./satelliteSpeech";
import "./freddy-voice-picker.css";

const dublin = "irish-dublin-03";
const previewUrls: Record<string, string> = {
  "preset-harbor": harbor,
  "preset-lark": lark,
  "preset-rowan": rowan,
  "preset-quinn": quinn,
};

export type FreddyVoiceOptions = {
  enabled: boolean;
  setup: string;
  voice: LocalVoiceInfo | null;
  voices: LocalVoiceInfo[];
};

export function FreddyVoicePicker({ options, busy, selectVoice, request }: {
  options: FreddyVoiceOptions;
  busy: boolean;
  selectVoice: (id: string) => void;
  request: LocalSpeechRequest;
}) {
  const group = useId();
  const player = useRef<HTMLAudioElement | null>(null);
  const [playing, setPlaying] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [dublinClip, setDublinClip] = useState<{ url?: string; error?: string }>({});
  const hasDublin = options.voices.some(voice => voice.id === dublin);

  useEffect(() => () => { player.current?.pause(); player.current = null; }, []);
  useEffect(() => {
    if (!hasDublin) return;
    let active = true;
    request("voice_preview", { id: dublin }).then(result => {
      const clip = result as { audio?: string };
      if (!clip?.audio) throw new Error("The Mac returned no preview audio.");
      if (active) setDublinClip({ url: `data:audio/wav;base64,${clip.audio}` });
    }).catch(error => {
      if (!active) return;
      console.warn("voice_preview.load_failed", { voice: dublin, error });
      setDublinClip({ error: "Dublin’s preview is unavailable." });
    });
    return () => { active = false; };
  }, [hasDublin, request]);

  function playPreview(id: string, name: string, url: string) {
    player.current?.pause();
    player.current = null;
    setError(null);
    if (id === playing) {
      setPlaying(null);
      return;
    }
    const audio = new Audio(url);
    player.current = audio;
    setPlaying(id);
    audio.onended = () => {
      if (player.current !== audio) return;
      player.current = null;
      setPlaying(null);
    };
    const failed = (error: unknown) => {
      if (player.current !== audio) return;
      player.current = null;
      setPlaying(null);
      console.error("voice_preview.play_failed", { voice: id, error });
      setError(`Could not play the ${name} preview.`);
    };
    audio.onerror = () => failed(audio.error);
    void audio.play().catch(failed);
  }

  return <fieldset className="freddy-voice-picker">
    <legend>Freddy’s voice</legend>
    <p className="freddy-voice-help">Use this voice for calls on your Mac and paired devices.</p>
    <div className="freddy-voice-options">
      {options.voices.map(voice => {
        const isDublin = voice.id === dublin;
        const preset = catalog.find(item => item.id === voice.id && item.attribution === voice.attribution);
        const name = isDublin ? "Dublin" : voice.name;
        const description = isDublin ? "Warm, lilting · Irish" : preset?.description;
        const url = isDublin ? dublinClip.url : preset && previewUrls[voice.id];
        const active = playing === voice.id;
        return <div className="freddy-voice-row" key={voice.id}>
          <label>
            <input type="radio" name={group} checked={options.voice?.id === voice.id} disabled={busy}
              onChange={() => selectVoice(voice.id)} />
            <span>
              <strong>{name}</strong>
              {description && <small>{description}</small>}
              {isDublin && dublinClip.error && <small role="status">{dublinClip.error}</small>}
            </span>
          </label>
          {(isDublin || url) && <Button variant="outline" size="icon" type="button" className="freddy-voice-preview"
            aria-label={`${active ? "Stop" : "Play"} ${name} preview`}
            disabled={!url} onClick={() => { if (url) playPreview(voice.id, name, url); }}>
            {active ? <Square aria-hidden="true" /> : <Play aria-hidden="true" />}
          </Button>}
        </div>;
      })}
    </div>
    {options.voice?.attribution && <p className="freddy-voice-help">{options.voice.attribution}</p>}
    {error && <p role="alert">{error}</p>}
  </fieldset>;
}

export function CompanionFreddyVoice({ request }: { request: LocalSpeechRequest }) {
  const [options, setOptions] = useState<FreddyVoiceOptions | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const message = (error: unknown) => String(error).replace(/^(?:Error: )?local_voice:[a-z_]+: /, "");

  useEffect(() => {
    let active = true;
    setOptions(null);
    setError(null);
    request("voices").then(result => {
      if (active) setOptions(result as FreddyVoiceOptions);
    }).catch(error => {
      if (active) setError(`Could not load voices from your Mac. ${message(error)}`);
    });
    return () => { active = false; };
  }, [request]);

  async function selectVoice(id: string) {
    setBusy(true);
    setError(null);
    try {
      const voice = await request("select_voice", { id }) as LocalVoiceInfo;
      setOptions(current => current && { ...current, voice });
    } catch (error) {
      setError(message(error));
    } finally {
      setBusy(false);
    }
  }

  return <>
    {options && <>
      {options.setup !== "ready" ? <p role="status">Set up Local voice in Voice settings on your Mac.</p>
        : !options.enabled && <p role="status">Turn on Local voice in Voice settings on your Mac to use it in calls.</p>}
      <FreddyVoicePicker options={options} busy={busy} selectVoice={id => void selectVoice(id)} request={request} />
    </>}
    {!options && !error && <p role="status">Loading voices…</p>}
    {error && <p role="alert">{error}</p>}
  </>;
}
