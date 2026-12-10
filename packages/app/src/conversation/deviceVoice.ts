/**
 * The device's own system voice: the fallback when the host Mac's local voice cannot speak.
 * `speak` resolves when the sentence has been spoken (or was stopped) and rejects when the device cannot speak at all.
 * Never the cloud voice.
 */
export interface DeviceVoice {
  speak(text: string): Promise<void>;
  stop(): void;
}

const message = (e: unknown) => e instanceof Error ? e.message : String(e);

/** Browser / WKWebView `speechSynthesis` (Android, web preview). */
export function speechSynthesisVoice(synth: SpeechSynthesis | undefined = typeof window === "undefined" ? undefined : window.speechSynthesis): DeviceVoice {
  return {
    speak(text) {
      if (!synth || typeof SpeechSynthesisUtterance === "undefined") return Promise.reject(new Error("this device has no speech voice"));
      return new Promise<void>((resolve, reject) => {
        const utterance = new SpeechSynthesisUtterance(text);
        utterance.onend = () => resolve();
        utterance.onerror = event => { if (event.error === "canceled" || event.error === "interrupted") resolve(); else reject(new Error(`the device voice failed (${event.error})`)); };
        synth.speak(utterance);
      });
    },
    stop() { try { synth?.cancel(); } catch (e) { console.warn("device_voice.stop_failed", message(e)); } },
  };
}

type Invoke = <T>(command: string, args?: Record<string, unknown>) => Promise<T>;

/** A satellite Mac's `say` voice (`voice_speak` blocks until `say` exits). */
export function sayVoice(invoke: Invoke): DeviceVoice {
  return {
    speak: text => invoke<void>("voice_speak", { text }).then(() => undefined),
    stop() { invoke<void>("voice_stop_speaking").catch(e => console.warn("device_voice.stop_failed", message(e))); },
  };
}
