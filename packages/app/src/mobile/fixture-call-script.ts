/**
 * Simulator-only (VITE_COMPANION_FIXTURE_SCENARIO=just-listen-call): a call whose "engine" is scripted, so the REAL call controller and the REAL native
 * controls run offline with no microphone, no Mac and no audio. Nothing here fakes the Just listen mode itself: the script starts when the native
 * ear button is really tapped (it arrives as the same window event the real call uses), and the phrases are delivered as the phone engine reports them.
 *
 * Readout for UI tests: a tiny fixed DOM line `FXSTATE engine=… heard=… submitted=… replyStarts=… tts=… delegated=… toggles=… phase=… rolls=… sends=… replies=…`
 * plus one `FXSENT <n>: <text>` line per message sent. The counters are independent and counted at the fixture client's entry points (see `fixture-client.ts`):
 *   submitted    client.reply / client.start called with the user's text (an actual submission to the agent)
 *   replyStarts  the fake agent began a reply (appended an assistant message); never happens in stalled mode
 *   tts          a spoken reply was requested (the satellite speech asks the Mac `localSpeech('synthesize')`, or the call io `speak` ran)
 *   delegated    a new task/thread was started (client.start); the fake Mac has no other delegation entry point, so it cannot happen without a submission here
 * Scenario `just-listen-pause` (the acceptance test): part one = two finalized phrases, a 12 s quiet pause with two idle recording rolls
 * (segment-end, then segment-dropped), part two = two finalized phrases. `phase` says where the script is (idle|part1|pause|part2|done).
 * Scenario `natural-pause` (normal mode, Just listen OFF; a superset of just-listen-pause so one build serves both): the FXNATURAL button starts a dictation
 * with a natural pause: clause one ends "because" (scripted end of voice E1), 2.5 s of silence, clause two ends with a period (end of voice E2); the phone
 * detector's 1.0 s silence and a scripted 900 ms transcription latency apply to each. `sendDelayMs` in FXSTATE = submission time minus E2 (-1 until submitted),
 * `natural` = clauses delivered so far. Nothing is sent by the script; the call controller decides when to submit.
 */
import type { CallEvent, CallIo } from '../desktop/voiceCall';
import { addVoiceLogTap } from '../conversation/voiceLog';

export const FIXTURE_CALL_SCENARIO = 'just-listen-call';
export const FIXTURE_PAUSE_SCENARIO = 'just-listen-pause';
export const FIXTURE_NATURAL_SCENARIO = 'natural-pause';
export const isFixtureCallScenario = (scenario: unknown) => scenario === FIXTURE_CALL_SCENARIO || scenario === FIXTURE_PAUSE_SCENARIO || scenario === FIXTURE_NATURAL_SCENARIO || scenario === 'agent-picker';
/** Two control events closer than this are one tap delivered twice (mirrors the controller's own coalescing; only used to decide when the script starts/stops). */
const SAME_TAP_MS = 400;
const PAUSE = { parts: [['pause test alpha the first part of my thought', 'pause test bravo and a second sentence of part one'], ['pause test charlie after thinking for a while', 'pause test delta the end of part two']], pauseMs: 12_000, rolls: [4000, 9000], speechMs: 2000, transcribeMs: 800, gapMs: 1500 };
/** Scripted dictation with a natural pause (times in ms): each clause is spoken for speechMs; the detector reports the end of the segment silenceMs after the last voiced audio. */
const NATURAL = { clauses: ['please move the planning meeting to Thursday because', 'Sam is out of the office on Wednesday.'], speechMs: 2000, silenceMs: 1000, transcribeMs: 900, pauseMs: 2500, startDelayMs: 500 };
const CALL_CONTROL = 'freddai:call-control';
const PHRASES = [
  'alpha note about the board deck',
  'bravo the numbers look good',
  'charlie we need a legal review',
  'delta final remark for the team',
  'echo one more thing',
  'foxtrot closing words',
];
const SPEECH_MS = 2500, TRANSCRIBE_MS = 1500, GAP_MS = 1500, FIRST_DELAY_MS = 1500;

export const fixtureCallProbe = {
  engine: 'idle', heard: 0, toggles: 0, submitted: 0, replyStarts: 0, tts: 0, delegated: 0, retries: 0, rolls: 0, phase: 'idle', sent: [] as string[], sentFiles: [] as string[][],
  /** Scripted end of the last voiced audio (epoch ms, 0 = none yet), the first submission time, and the clauses delivered. */
  endOfSpeechAt: 0, firstSubmitAt: 0, natural: 0,
  model: '',
  /** Sent-chime requests the fixture CallIo received (timestamps), the first reply start time, and failed submissions (FAIL_SEND). */
  chimes: 0, chimeAt: [] as number[], replyAt: 0, submitFailed: 0, chimeSkip: '-',
  /** `files` are the names of the attachments the submission carried (the fake Mac resolves their ids). */
  recordSubmit(text: string, model?: string | null, files: string[] = []) { this.model = model || ''; this.submitted++; this.sent.push(text); this.sentFiles.push(files); if (!this.firstSubmitAt) this.firstSubmitAt = Date.now(); render(); },
  recordReplyStart() { this.replyStarts++; if (!this.replyAt) this.replyAt = Date.now(); render(); },
  recordChime(_turn?: string) { this.chimes++; this.chimeAt.push(Date.now()); render(); },
  recordSubmitFailed() { this.submitFailed++; render(); },
  recordTts() { this.tts++; render(); },
  recordDelegated() { this.delegated++; render(); },
  /** A failed turn re-run in place (`options.retry_failed`). */
  recordRetry() { this.retries++; render(); },
};

const isNaturalScenario = () => import.meta.env.VITE_COMPANION_FIXTURE_SCENARIO === FIXTURE_NATURAL_SCENARIO;
/** natural-pause also carries everything just-listen-pause has (the script on the ear tap, FXDUP), so one build runs all three acceptance tests. */
const isPauseScenario = () => import.meta.env.VITE_COMPANION_FIXTURE_SCENARIO === FIXTURE_PAUSE_SCENARIO || isNaturalScenario();
/** What MobileApp does for one tap on the native ear button: the dashboard event and the thread call's control event. */
function deliverTap() {
  window.dispatchEvent(new Event('freddai:toggle-dashboard-call-listen'));
  window.dispatchEvent(new CustomEvent(CALL_CONTROL, { detail: 'listenOnly' }));
}
let statusEl: HTMLElement | null = null, sentEl: HTMLElement | null = null;
let installed = false;
function render() {
  if (!installed || typeof document === 'undefined' || !document.body) return;
  if (!statusEl) {
    const style = 'position:fixed;left:0;right:0;z-index:99999;font:10px monospace;color:#000;background:#ffd;pointer-events:none;padding:0 2px;' + (import.meta.env.VITE_COMPANION_FIXTURE_HIDE_STATUS === '1' ? 'opacity:0;' : '');
    statusEl = document.createElement('div'); statusEl.id = 'fixture-call-status'; statusEl.setAttribute('style', style + 'top:300px;');
    sentEl = document.createElement('div'); sentEl.id = 'fixture-call-sent'; sentEl.setAttribute('style', style + 'top:314px;');
    document.body.append(statusEl, sentEl);
    if (isPauseScenario()) {
      // Fixture-only: delivers one native tap TWICE, 50 ms apart, through the same window events MobileApp dispatches for the native ear button.
      const dup = document.createElement('button'); dup.id = 'fixture-dup-tap'; dup.type = 'button'; dup.textContent = 'FXDUP'; dup.setAttribute('aria-label', 'FXDUP');
      dup.setAttribute('style', 'position:fixed;right:4px;top:328px;z-index:99999;font:11px monospace;padding:4px 10px;background:#fcc;color:#000;border:1px solid #900;');
      dup.addEventListener('click', () => { deliverTap(); setTimeout(deliverTap, 50); });
      document.body.append(dup);
    }
    if (isNaturalScenario()) {
      const nat = document.createElement('button'); nat.id = 'fixture-natural'; nat.type = 'button'; nat.textContent = 'FXNATURAL'; nat.setAttribute('aria-label', 'FXNATURAL');
      nat.setAttribute('style', 'position:fixed;left:4px;top:250px;z-index:99999;font:11px monospace;padding:4px 10px;background:#cfc;color:#000;border:1px solid #090;');
      nat.addEventListener('click', () => window.dispatchEvent(new CustomEvent(CALL_CONTROL, { detail: 'fixtureNatural' })));
      document.body.append(nat);
    }
  }
  const p = fixtureCallProbe;
  statusEl.textContent = `FXSTATE model=${p.model} engine=${p.engine} heard=${p.heard} submitted=${p.submitted} replyStarts=${p.replyStarts} tts=${p.tts} delegated=${p.delegated} toggles=${p.toggles} rolls=${p.rolls} phase=${p.phase} sends=${p.submitted} replies=${p.replyStarts} natural=${p.natural} chimes=${p.chimes} chimeBeforeReply=${p.chimeAt.length && p.replyAt ? (p.chimeAt[0] < p.replyAt ? 1 : 0) : -1} submitFailed=${p.submitFailed} chimeSkip=${p.chimeSkip} sendDelayMs=${p.firstSubmitAt && p.endOfSpeechAt ? p.firstSubmitAt - p.endOfSpeechAt : -1}`;
  sentEl!.textContent = p.sent.map((t, i) => `FXSENT ${i + 1}: ${t.replace(/<voice-call>[\s\S]*$/, '').trim()}${p.sentFiles[i]?.length ? ` [files: ${p.sentFiles[i].join(', ')}]` : ''}`).join(' | ');
}

export function fixtureCallIo(): CallIo {
  let handler: (event: CallEvent) => void = () => {};
  let started = false, scriptOn = false, stopAfterCurrent = false;
  const timers = new Set<ReturnType<typeof setTimeout>>();
  const after = (ms: number, fn: () => void) => { const t = setTimeout(() => { timers.delete(t); fn(); }, ms); timers.add(t); };
  const phrase = (index: number) => {
    if (!started || stopAfterCurrent || index >= PHRASES.length) return;
    handler({ type: 'speech-start' }); handler({ type: 'state', state: 'speech' });
    fixtureCallProbe.engine = 'speech'; render();
    after(SPEECH_MS, () => {
      handler({ type: 'state', state: 'listening' }); handler({ type: 'segment-end' });
      fixtureCallProbe.engine = 'transcribing'; render();
      after(TRANSCRIBE_MS, () => {
        handler({ type: 'segment', text: PHRASES[index] });
        fixtureCallProbe.heard++; fixtureCallProbe.engine = 'listening'; render();
        after(GAP_MS, () => phrase(index + 1));
      });
    });
  };
  /** Acceptance script: two phrases, a long quiet pause with idle recording rolls, two more phrases. Send is tapped by the test, never by the script. */
  const say = (text: string, done: () => void) => {
    handler({ type: 'speech-start' }); handler({ type: 'state', state: 'speech' });
    fixtureCallProbe.engine = 'speech'; render();
    after(PAUSE.speechMs, () => {
      handler({ type: 'state', state: 'listening' }); handler({ type: 'segment-end' });
      fixtureCallProbe.engine = 'transcribing'; render();
      after(PAUSE.transcribeMs, () => {
        handler({ type: 'segment', text });
        fixtureCallProbe.heard++; fixtureCallProbe.engine = 'listening'; render();
        after(PAUSE.gapMs, done);
      });
    });
  };
  const idleRoll = () => {
    handler({ type: 'segment-end' }); handler({ type: 'state', state: 'transcribing' }); fixtureCallProbe.engine = 'transcribing'; render();
    after(500, () => {
      handler({ type: 'segment-dropped' }); handler({ type: 'notice', kind: 'skipped', reason: 'quiet' }); handler({ type: 'state', state: 'listening' });
      fixtureCallProbe.rolls++; fixtureCallProbe.engine = 'listening'; render();
    });
  };
  const runPauseScript = () => {
    const [one, two] = PAUSE.parts;
    fixtureCallProbe.phase = 'part1'; render();
    say(one[0], () => say(one[1], () => {
      fixtureCallProbe.phase = 'pause'; render();
      PAUSE.rolls.forEach(at => after(at, idleRoll));
      after(PAUSE.pauseMs, () => {
        fixtureCallProbe.phase = 'part2'; render();
        say(two[0], () => say(two[1], () => { fixtureCallProbe.phase = 'done'; render(); }));
      });
    }));
  };
  /** One scripted clause: voiced audio for speechMs (its end is the scripted end of speech), the detector's silence, then the transcript after the transcription latency. */
  const naturalClause = (text: string, done: () => void) => {
    handler({ type: 'speech-start' }); handler({ type: 'state', state: 'speech' });
    fixtureCallProbe.engine = 'speech'; render();
    after(NATURAL.speechMs, () => {
      fixtureCallProbe.endOfSpeechAt = Date.now(); render();
      after(NATURAL.silenceMs, () => {
        handler({ type: 'state', state: 'listening' }); handler({ type: 'segment-end', msSinceVoiced: NATURAL.silenceMs });
        fixtureCallProbe.engine = 'transcribing'; render();
        after(NATURAL.transcribeMs, () => {
          handler({ type: 'segment', text });
          fixtureCallProbe.heard++; fixtureCallProbe.natural++; fixtureCallProbe.engine = 'listening'; render();
          done();
        });
      });
    });
  };
  const runNaturalScript = () => {
    fixtureCallProbe.phase = 'natural1'; render();
    naturalClause(NATURAL.clauses[0], () => {
      fixtureCallProbe.phase = 'natural-pause'; render();
      // The pause is measured from the end of the voiced audio of clause one (which was silenceMs + transcribeMs ago).
      after(Math.max(0, NATURAL.pauseMs - NATURAL.silenceMs - NATURAL.transcribeMs), () => {
        fixtureCallProbe.phase = 'natural2'; render();
        naturalClause(NATURAL.clauses[1], () => { fixtureCallProbe.phase = 'natural-done'; render(); });
      });
    });
  };
  let firstTapAt = 0;
  const onControl = (event: Event) => {
    if ((event as CustomEvent<string>).detail === 'fixtureNatural') { if (started) after(NATURAL.startDelayMs, runNaturalScript); return; }
    if ((event as CustomEvent<string>).detail !== 'listenOnly' || !started) return;
    fixtureCallProbe.toggles++; render();
    if (!scriptOn) { scriptOn = true; firstTapAt = Date.now(); after(FIRST_DELAY_MS, () => (isPauseScenario() ? runPauseScript() : phrase(0))); return; } // the first real tap on the ear button starts the speech
    if (isPauseScenario() || Date.now() - firstTapAt < SAME_TAP_MS) return; // pause scenario: the test taps Send after the script is done; a duplicate of the first tap changes nothing
    stopAfterCurrent = true; // Send was tapped: the phrase in flight finishes, no new ones start
  };
  return {
    duplex: true,
    async listen(fn) { handler = fn; window.addEventListener(CALL_CONTROL, onControl); return () => window.removeEventListener(CALL_CONTROL, onControl); },
    async start() { started = true; scriptOn = false; stopAfterCurrent = false; fixtureCallProbe.engine = 'listening'; render(); handler({ type: 'state', state: 'listening' }); },
    async stop() { started = false; timers.forEach(clearTimeout); timers.clear(); fixtureCallProbe.engine = 'idle'; fixtureCallProbe.phase = 'idle'; render(); },
    async setListening() {},
    async speak() { fixtureCallProbe.recordTts(); },
    async stopSpeaking() {},
    /** No native audio in the simulator fixture: records the request and reports it played, like the shell's `chime` event. */
    async playSentChime(turn: string) { fixtureCallProbe.recordChime(turn); handler({ type: 'chime', state: 'played', turn, mode: 'fixture', route: 'fixture', chimeMs: 160 }); },
  };
}

/** Called once by the fixture client in this scenario: no audio may leave the simulator, so replies are not spoken. */
export function installFixtureCallScript() {
  installed = true;
  // The controller logs every chime decision as `voice_sent_chime`; surface a skip reason in FXSTATE so a missing chime is never silent.
  addVoiceLogTap((event, fields) => { if (event === 'voice_sent_chime' && fields.played === false) { fixtureCallProbe.chimeSkip = String(fields.skipped ?? 'unknown'); render(); } });
  // SPEAK=1 keeps the reply voice on (the fixture IO's speak only records, no audio): the sent chime is skipped as `muted` when the call does not speak.
  try { localStorage.setItem('freddai.call.speak', import.meta.env.VITE_COMPANION_FIXTURE_SPEAK === '1' ? 'true' : 'false'); } catch { /* storage unavailable */ }
  (window as unknown as { __freddaiFixtureCallIo?: () => CallIo }).__freddaiFixtureCallIo = fixtureCallIo;
  render();
}
