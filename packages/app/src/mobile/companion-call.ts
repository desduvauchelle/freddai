import { remoteSpeech } from "../conversation/remoteSpeech";
import { addPluginListener } from '@tauri-apps/api/core';
import { tracedInvoke as invoke } from './js-trace';
import type { CallEvent, CallIo } from '../desktop/voiceCall';
import type { CompanionClient } from './companion';
import { discardFiles, hasNativeVoiceCall } from './native-shell';
import { macCompatibleRecording } from './recording-audio';
import { CALL_PROBLEM_EVENT, logCall } from './call-diagnostics';
import { CallEndpointer } from './call-endpointer';

const METER_INTERVAL_MS = 40;
const FORCED_CUT_NOTICE = "Call couldn't hear a pause, sent anyway";

/** Per-call transport; no microphone or audio is opened until Start call. */
export function companionCallIo(client: CompanionClient): CallIo {
  let handler: (event: CallEvent) => void = () => {};
  let active = false, generation = 0;
  let tail = Promise.resolve();
  let captureGeneration = 0;
  const native = hasNativeVoiceCall();
  const command = async (action: string, text?: string) => {
    logCall('invoke', { action });
    try { await invoke<void>('plugin:native-shell|call_control', { action, text: text ?? null }); logCall('invoke_ok', { action }); }
    catch (e) { logCall('invoke_error', { action, error: e instanceof Error ? e.message : String(e) }); throw e instanceof Error ? e : new Error(String(e)); }
  };
  let stream: MediaStream | null = null, context: AudioContext | null = null;
  let timer: ReturnType<typeof setInterval> | null = null, capture: MediaRecorder | null = null;
  let listening = true, heard = false, began = 0, lastLogSecond = -1, forcedNoticeShown = false;
  const endpointer = new CallEndpointer();
  /** Once per call: a forced 20 s cut means no pause was detected, so say so (and log it by name). */
  const noteForcedCut = () => {
    logCall('endpoint_forced', { floor: endpointer.floor, voicedThreshold: endpointer.voicedThreshold, speechPeak: endpointer.speechPeak, amplitude: endpointer.amplitude });
    if (forcedNoticeShown) return;
    forcedNoticeShown = true;
    if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent<string>(CALL_PROBLEM_EVENT, { detail: FORCED_CUT_NOTICE }));
  };
  const state = (value: 'listening' | 'paused' | 'error', error?: string) => handler({ type: 'state', state: value, error });
  const error = (e: unknown) => state('error', e instanceof Error ? e.message : String(e));
  function transcribe(work: () => Promise<{ text: string }>, token: number, discard?: () => void) {
    tail = tail.then(async () => {
      if (!active || token !== generation) { discard?.(); return; }
      try {
        const result = await work();
        if (active && token === generation && result.text.trim()) handler({ type: 'segment', text: result.text });
      } catch (e) { if (active && token === generation) error(e); }
    });
  }
  function stopCapture() {
    captureGeneration++;
    if (timer) clearInterval(timer);
    timer = null;
    if (capture?.state === 'recording') {
      capture.ondataavailable = null;
      capture.onstop = null;
      capture.stop();
    }
    capture = null;
    stream?.getTracks().forEach(track => track.stop()); stream = null;
    void context?.close(); context = null;
  }
  function record(settle = 0) {
    if (!stream || !active || !listening) return;
    const mimeType = ['audio/mp4', 'audio/webm;codecs=opus', 'audio/webm'].find(type => MediaRecorder.isTypeSupported(type));
    const recorder = new MediaRecorder(stream, mimeType ? { mimeType } : undefined);
    const chunks: Blob[] = [], token = generation;
    let speech = false;
    heard = false; began = performance.now(); lastLogSecond = -1; endpointer.reset(settle);
    recorder.ondataavailable = event => { if (event.data.size) chunks.push(event.data); };
    recorder.onstop = () => {
      if (speech) transcribe(async () => client.transcribeAudio!(await macCompatibleRecording(new Blob(chunks, { type: recorder.mimeType }))), token);
    };
    // Save whether the segment contained speech before resetting the next one.
    const stop = recorder.stop.bind(recorder);
    recorder.stop = () => { speech = heard; stop(); };
    capture = recorder; recorder.start();
    state('listening');
  }
  async function openCapture(settle = 0) {
    const token = ++captureGeneration;
    try {
      const audio = await navigator.mediaDevices.getUserMedia({ audio: true });
      if (token !== captureGeneration) { audio.getTracks().forEach(track => track.stop()); return; }
      stream = audio;
      context = new AudioContext(); await context.resume();
      if (token !== captureGeneration) return;
      const analyser = context.createAnalyser(); analyser.fftSize = 1024;
      const speechAnalyser = context.createAnalyser(); speechAnalyser.fftSize = analyser.fftSize;
      const highPass = context.createBiquadFilter();
      highPass.type = 'highpass'; highPass.frequency.value = 150;
      const source = context.createMediaStreamSource(audio);
      source.connect(analyser);
      source.connect(highPass).connect(speechAnalyser);
      const samples = new Float32Array(analyser.fftSize);
      const power = (meter: AnalyserNode) => {
        meter.getFloatTimeDomainData(samples);
        return samples.reduce((sum, sample) => sum + sample * sample, 0) / samples.length;
      };
      record(settle);
      timer = setInterval(() => {
        if (!listening || !capture || capture.state !== 'recording') return;
        const rms = Math.sqrt(power(analyser));
        handler({ type: 'level', level: rms });
        const now = performance.now(), elapsed = (now - began) / 1000;
        const speechLike = rms > 0 && power(speechAnalyser) >= (rms * 0.45) ** 2;
        const decision = endpointer.tick(rms, elapsed, speechLike);
        if (Math.floor(elapsed) !== lastLogSecond) {
          lastLogSecond = Math.floor(elapsed);
          console.debug('voice_call.companion_meter', { state: endpointer.phase, amplitude: rms, floor: endpointer.floor, startThreshold: endpointer.startThreshold, voicedThreshold: endpointer.voicedThreshold, speechPeak: endpointer.speechPeak, msSinceVoiced: endpointer.msSinceVoiced });
        }
        if (decision === 'speech-start') {
          heard = true;
          console.debug('voice_call.companion_speech_start', { elapsedMs: Math.round(elapsed * 1000), floor: endpointer.floor });
          handler({ type: 'speech-start' });
          handler({ type: 'state', state: 'speech' });
        } else if (typeof decision === 'object') {
          if (heard) {
            console.debug('voice_call.companion_endpoint', { reason: decision.endOfTurn, elapsedMs: Math.round(elapsed * 1000), floorAtStart: endpointer.floorAtStart, floor: endpointer.floor, speechPeak: endpointer.speechPeak, amplitude: rms });
            if (decision.endOfTurn === 'limit') noteForcedCut();
          }
          const hadSpeech = heard;
          capture.stop();
          record();
          // Emitted after the next capture is armed: pausing the mic for the cue must not turn this segment into "no speech".
          if (hadSpeech) handler({ type: 'segment-end' });
        }
      }, METER_INTERVAL_MS);
    } catch (e) {
      if (token !== captureGeneration) return;
      stopCapture();
      throw e;
    }
  }
  const remote = client.speechConnection ? remoteSpeech(client.speechConnection, e => handler(e)) : null;
  return {
    async listen(fn) {
      handler = fn;
      const hide = () => { if (document.visibilityState === 'hidden' && active) { void this.stop(); error('Call ended while Freddai was in the background. Start a new call to resume.'); } };
      document.addEventListener('visibilitychange', hide);
      let off: (() => void) | undefined;
      if (native) {
        const listener = await addPluginListener<CallEvent | { type: 'recording'; path: string; reason?: 'silence' | 'limit' }>('native-shell', 'callEvent', event => {
          if (event.type === 'recording') {
            const path = event.path;
            if (!active || !listening) { void discardFiles([path]); return; }
            if (event.reason === 'limit') noteForcedCut();
            // The earliest "the user finished a segment and it will be sent" signal on the phone: the call controller plays the acknowledgement cue.
            handler({ type: 'segment-end' });
            transcribe(() => client.transcribe!({ path }), generation, () => { void discardFiles([path]); });
          } else handler(event);
        });
        off = () => listener.unregister();
      }
      return () => { off?.(); document.removeEventListener('visibilitychange', hide); };
    },
    async start() {
      const token = ++generation;
      if (!client.voice) { logCall('voice', { present: false }); throw new Error('your Mac did not report its voice status (update Freddai on your Mac)'); }
      const status = await client.voice();
      logCall('voice', { enabled: status?.enabled, ready: status?.ready, native });
      if (token !== generation) return;
      if (!status?.enabled) throw new Error('voice is turned off on your Mac');
      if (!status.ready) throw new Error('the voice model is not ready on your Mac');
      active = true; listening = true;
      if (native) { await command('start'); return; }
      try { await openCapture(); } catch (e) { active = false; throw e; }
    },
    async stop() { remote?.stop(); generation++; active = false; stopCapture(); if (native) await command('stop'); },
    async setListening(value) {
      if (!active || value === listening) return;
      listening = value;
      try {
        if (native) { await command(value ? 'resume' : 'pause'); return; }
        if (value) await openCapture(0.3);
        else { stopCapture(); state('paused'); }
      } catch (e) {
        if (listening === value) listening = !value;
        throw e;
      }
    },
    async speak(text) {
      if (await remote?.speak(text)) return;
      if (native) { await command('speak', text); return; }
      if (!window.speechSynthesis) throw new Error('Spoken replies are unavailable on this device.');
      const utterance = new SpeechSynthesisUtterance(text);
      utterance.onstart = () => handler({ type: 'tts-start' });
      utterance.onend = () => handler({ type: 'tts-end' });
      utterance.onerror = event => { error(event.error); handler({ type: 'tts-end' }); };
      window.speechSynthesis.speak(utterance);
    },
    async stopSpeaking() { remote?.stop(); if (native) await command('stopSpeaking'); else window.speechSynthesis?.cancel(); },
  };
}

/** The iPhone/iPad system voice (AVSpeechSynthesizer via the native shell). Resolves on the shell's `tts-end` (also sent on cancel). */
export function nativeDeviceVoice(): import('../conversation/deviceVoice').DeviceVoice {
  const waiting = new Set<() => void>();
  return {
    async speak(text) {
      let finish: () => void = () => {};
      const ended = new Promise<void>(resolve => { finish = () => { waiting.delete(finish); resolve(); }; });
      waiting.add(finish);
      const listener = await addPluginListener<{ type: string }>('native-shell', 'callEvent', event => { if (event.type === 'tts-end') finish(); });
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await invoke<void>('plugin:native-shell|call_control', { action: 'speak', text });
        const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('the device voice did not finish speaking')), Math.min(120_000, 15_000 + text.length * 120)); });
        await Promise.race([ended, timeout]);
      } finally { clearTimeout(timer); waiting.delete(finish); void listener.unregister(); }
    },
    stop() {
      [...waiting].forEach(finish => finish());
      invoke<void>('plugin:native-shell|call_control', { action: 'stopSpeaking', text: null }).catch(e => console.warn('device_voice.stop_failed', e instanceof Error ? e.message : String(e)));
    },
  };
}
