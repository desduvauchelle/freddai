import { remoteSpeech } from "../conversation/remoteSpeech";
import { addPluginListener } from '@tauri-apps/api/core';
import { tracedInvoke as invoke } from './js-trace';
import type { CallEvent, CallIo } from '../desktop/voiceCall';
import type { CompanionClient } from './companion';
import { discardFiles, hasNativeVoiceCall } from './native-shell';
import { macCompatibleRecording } from './recording-audio';
import { CALL_PROBLEM_EVENT, logCall, setCallLogMirror } from './call-diagnostics';
import { setVoiceLogMirror } from '../conversation/voiceLog';
import { CallEndpointer, ENDPOINT } from './call-endpointer';
import { callDebugEvent, startCallDebug, stopCallDebug } from '../conversation/callDebug';

const ENDPOINT_SILENCE_MS = ENDPOINT.silence * 1000;

const METER_INTERVAL_MS = 40;
const FORCED_CUT_NOTICE = "Call couldn't hear a pause, sent anyway";
/** Controller events forwarded to the Mac for call timing and recovery. Skip per-meter lines. */
const FORWARDED_VOICE_EVENTS = /^voice_(timing$|listening|input_started$|reply_superseded$|playback_|reply_hold_timeout$|satellite_(chunk|dropped_stopped|hold_released)$|mic_|tts_|recovery_|engine_|listen_only$|listen_segment$|listen_send|listen_session_expired$|turn_timer$|turn_model_missing$|send$|sent_chime$|chunk$|cue_trigger$|cue$|observe_skip$|barge_in_)/;

/** Controller events also appended to the phone's local diagnostics file (native `call_control` action `diag`). */
const PHONE_FILE_VOICE_EVENTS = /^voice_(timing$|listening|playback_finished|playback_stuck|reply_hold_timeout|satellite_dropped_stopped|tts_start|finish_speaking_deferred|send|sent_chime|barge_in_(armed|unavailable|triggered|verdict|false_alarm|abandoned|resumed|resume_failed|cleared))$/;

/** Per-call transport; no microphone or audio is opened until Start call. */
export function companionCallIo(client: CompanionClient): CallIo {
  // Simulator fixture only (constant-folded away in real builds): a scripted engine, so no microphone is ever opened.
  if (import.meta.env.VITE_COMPANION_FIXTURE === '1') {
    const scripted = (window as unknown as { __freddaiFixtureCallIo?: () => CallIo }).__freddaiFixtureCallIo;
    if (scripted) return scripted();
  }
  let handler: (event: CallEvent) => void = () => {};
  let active = false, generation = 0, listeningRequest = 0;
  let tail = Promise.resolve();
  let captureGeneration = 0;
  /** Standby Mode as the transport sees it; drives the fail-closed recording check. `standbyEnabled` is true from the moment `standby-arm on` / `standby on` is SENT until native confirms off
   *  (a non-held `off` event) or, after a held failure (`standbyHeld`: native closed the mic), until the user's resume. While it is true NO recording may be transcribed or uploaded. */
  let standbyEnabled = false, standbyState: string | null = null, standbyHeld = false;
  const resetStandby = () => { standbyEnabled = false; standbyState = null; standbyHeld = false; };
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
  function transcribe(work: () => Promise<{ text: string; turnComplete?: number | null }>, token: number, discard?: () => void, bargeIn?: boolean) {
    const tag = bargeIn ? { bargeIn: true as const } : {};
    tail = tail.then(async () => {
      if (!active || token !== generation) { discard?.(); return; }
      try {
        const result = await work();
        if (active && token === generation) {
          if (result.text.trim()) handler({ type: 'segment', text: result.text, turnComplete: result.turnComplete, ...tag });
          else handler({ type: 'segment-dropped', ...tag });
        }
      } catch (e) { if (active && token === generation) { handler({ type: 'segment-dropped', ...tag }); error(e); } }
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
      if (speech) transcribe(async () => client.transcribeAudio!(await macCompatibleRecording(new Blob(chunks, { type: recorder.mimeType })), { gate: true }), token);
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
      const audio = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true } });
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
          callDebugEvent('phone_speech_start', {});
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
          if (hadSpeech) handler({ type: 'segment-end', msSinceVoiced: decision.endOfTurn === 'silence' ? Math.round(ENDPOINT_SILENCE_MS) : 0 });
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
    duplex: true,
    pauseMicForPlayback: native,
    async listen(fn) {
      handler = fn;
      // Phone calls leave no log anywhere else: forward the transitions to the Mac (native.log `companion.client event=call.*`).
      setCallLogMirror((name, fields) => client.log?.(`call.${name}`, fields));
      setVoiceLogMirror((event, fields) => {
        if (FORWARDED_VOICE_EVENTS.test(event)) client.log?.(`call.${event}`, fields);
        // Key controller events also go to the phone's own diagnostics file (call-endpointer.log), which the Mac's log rate limit cannot drop.
        if (native && PHONE_FILE_VOICE_EVENTS.test(event)) {
          let body: string;
          try { body = JSON.stringify(fields); } catch { body = String(fields); }
          invoke<void>('plugin:native-shell|call_control', { action: 'diag', text: `${event} ${body}` }).catch(e => console.warn('[call] diag write failed', e instanceof Error ? e.message : String(e)));
        }
      });
      let off: (() => void) | undefined;
      if (native) {
        const listener = await addPluginListener<CallEvent | { type: 'recording'; path: string; reason?: 'silence' | 'limit'; /** ms between the last voiced audio and this event (the detector's own measure). */ msSinceVoiced?: number; /** The recording is of the user speaking over a reply (voice barge-in). */ bargeIn?: boolean; /** Standby Mode must never produce a recording (native sends text); a legacy `standbyCommand` flag is blocked, not transcribed. */ standbyCommand?: boolean }>('native-shell', 'callEvent', event => {
          if (event.type === 'recording') {
            const path = event.path;
            // Fail closed: in Standby Mode (armed, pending, on, or held after a failure) no audio may leave the phone. Any recording is dropped untouched and reported.
            if (event.standbyCommand === true || standbyEnabled || standbyHeld) {
              const why = event.standbyCommand === true ? 'standby_command_recording' : standbyHeld ? 'recording_while_held' : standbyEnabled && standbyState === 'waiting' ? 'recording_while_waiting' : 'recording_while_standby';
              console.error(JSON.stringify({ event: 'standby_blocked_upload', why }));
              logCall('standby_blocked_upload', { why, standbyState });
              void discardFiles([path]);
              handler({ type: 'standby-blocked', reason: why });
              return;
            }
            callDebugEvent('phone_end_of_turn', { bargeIn: event.bargeIn === true, reason: event.reason, msSinceVoiced: event.msSinceVoiced, path_ext: /\.([A-Za-z0-9]+)$/.exec(path)?.[1] ?? null });
            if (!active || !listening) { void discardFiles([path]); return; }
            if (event.reason === 'limit') noteForcedCut();
            // The earliest "the user finished a segment and it will be sent" signal on the phone: the call controller plays the acknowledgement cue.
            handler({ type: 'segment-end', msSinceVoiced: event.msSinceVoiced, ...(event.bargeIn ? { bargeIn: true as const } : {}) });
            // `gate: true` asks the Mac for the Smart Turn end-of-turn score (and junk-transcript gating), as the web path does.
            const closedAt = Date.now();
            transcribe(async () => {
              const result = await client.transcribe!({ path }, undefined, { gate: true });
              const uploadAndTranscribeMs = Date.now() - closedAt;
              logCall('turn_timing', { stage: 'transcript_ready', msSinceVoiced: event.msSinceVoiced ?? null, segmentClosedToTranscriptMs: uploadAndTranscribeMs, speechEndToTranscriptMs: uploadAndTranscribeMs + (event.msSinceVoiced ?? 0), turnComplete: result.turnComplete ?? null, chars: result.text.length });
              // Loud fallback: no score means the controller uses the legacy 3 s timer (it also logs voice_turn_model_missing and shows a notice on null).
              if (result.text.trim() && typeof result.turnComplete !== 'number') logCall('turn_score_missing', { reason: result.turnComplete === null ? 'model_error' : 'host_did_not_score', chars: result.text.length });
              return result;
            }, generation, () => { void discardFiles([path]); }, event.bargeIn === true);
          } else if ((event as { type: string }).type === 'diag') {
            // Native failure diagnostics: Mac log only, never reaches the call controller or changes state.
            logCall('native_event', { type: 'diag', detail: (event as { reason?: string }).reason });
          } else {
            if (event.type === 'standby') {
              standbyState = event.state;
              // A held failure leaves the mic closed natively and standby guarded until the user resumes; any other off (user, hangup, unavailable, failed-and-resumed) releases the guard.
              if (event.state === 'off') { if ((event as { held?: boolean }).held) { standbyHeld = true; standbyEnabled = false; } else { standbyEnabled = false; standbyHeld = false; } }
            }
            if (event.type === 'standby') logCall('native_event', { type: 'standby', state: event.state, reason: event.reason, error: event.error });
            if (event.type === 'state' || event.type === 'interruption') logCall('native_event', { type: event.type, state: (event as { state?: string }).state, error: (event as { error?: string }).error, reason: (event as { reason?: string }).reason });
            if (event.type === 'barge-in') {
              const fields: Record<string, unknown> = { ...event };
              delete fields.type; delete fields.state;
              logCall('native_event', { type: 'barge-in', state: event.state, ...fields });
              callDebugEvent(`phone_barge_in_${event.state}`, fields);
            }
            if (event.type === 'speech-start') callDebugEvent('phone_speech_start', {});
            if (event.type === 'interruption') callDebugEvent('phone_recorder_state', { state: 'cancel', reason: (event as { reason?: string }).reason });
            handler(event);
            if (import.meta.env.VITE_COMPANION_FIXTURE_SCENARIO === 'control-probe' && event.type === 'control' && event.control === 'listenOnly') void command('diag', 'probe '+Date.now());
          }
        });
        off = () => listener.unregister();
      }
      return () => { off?.(); setCallLogMirror(null); setVoiceLogMirror(null); };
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
      // Once per call: the Mac loads its speech models now instead of on the first utterance. Never awaited, never user-facing (an optimisation; the first transcription still prewarms).
      if (client.callPrewarm) client.callPrewarm().then(r => { logCall('prewarm_sent', {}); if (r?.debug && r.debugSession && client.callDebugEvents && active && token === generation) { const session = r.debugSession; startCallDebug({ session, src: 'phone', send: (events, final) => client.callDebugEvents!(session, events, final) }); callDebugEvent('call_debug_started', { session }); } }, e => { const error = e instanceof Error ? e.message : String(e); console.warn('[call] prewarm failed', error); logCall('prewarm_failed', { error }); });
      if (native) { await command('start'); return; }
      try { await openCapture(); } catch (e) { active = false; throw e; }
    },
    async stop() { void stopCallDebug(); remote?.stop(); generation++; active = false; resetStandby(); stopCapture(); if (native) await command('stop'); },
    async setListening(value, tap, hold) {
      // Native `resume` is idempotent and also the recovery path after an interruption the shell reported: always send it, even when JS already believes it is listening.
      const resync = native && value;
      logCall('set_listening', { value, listening, active, resync });
      callDebugEvent('phone_recorder_state', { state: value ? 'resume' : 'pause' });
      if (!active || (!tap && value === listening && !resync)) return;
      const request = ++listeningRequest, previous = listening;
      listening = value;
      try {
        // The user taking the mic back after a held standby failure is the one thing that releases the guard (native resumes normal listening).
        if (native && value && standbyHeld) resetStandby();
        if (native) { await command(hold ? 'releaseMute' : value ? 'resume' : 'pause', tap?.toString()); return; }
        if (value) await openCapture(0.3);
        else { stopCapture(); state('paused'); }
      } catch (e) {
        if (request === listeningRequest) listening = tap ? false : previous;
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
    async bargeInResume(reason) { if (native) await command('bargeInResume', reason); },
    // Native shell only: Standby Mode (on-device wake word). Rejections (no speech permission, unsupported route, no call) propagate to the controller, which shows them.
    ...(native ? {
      async setStandby(on: boolean) {
        // Guarded from the moment the request is SENT; only a native `off` event (or a rejection) releases it.
        if (on) { standbyEnabled = true; standbyState = null; standbyHeld = false; }
        try { await command('standby', on ? 'on' : 'off'); } catch (e) { if (on) resetStandby(); throw e; }
      },
      // Before `start`: native enters standby itself when armed (and emits `standby waiting` or a held failure); `off` clears any stale arming.
      async armStandby(on: boolean) {
        if (on) { standbyEnabled = true; standbyState = null; standbyHeld = false; } else resetStandby();
        try { await command('standby-arm', on ? 'on' : 'off'); } catch (e) { if (on) resetStandby(); throw e; }
      },
      resetStandby,
    } : {}),
    // Native shell only: the "sent" chime plays locally on the call's own audio path (never WebKit). Without it (web) the controller keeps its WebKit acknowledgement cue.
    ...(native ? { async playSentChime(turn: string) { await command('playChime', turn); } } : {}),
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
