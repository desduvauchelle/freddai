/**
 * Offline replay of recorded native-engine timelines (scripts/tests/voice-replay) through the real VoiceCallController.
 * Skipped unless VOICE_REPLAY_JSON (the Rust replay output) and VOICE_REPLAY_MANIFEST (the fixture manifest) are set.
 *
 * Configs per scenario:
 *   A  new policy, thread call prefs            B  new policy, Master Chief prefs ({mode:'queue', speak:false})
 *   C  legacy baseline: same events, `turnComplete` removed (3000 / 5500 ms timing)
 *   D  Just listen (thread + Master Chief): replay + 2 min, nothing sent; toggle off -> ONE message (or none)
 * Only D and "0-expected scenarios with no accepted segment send nothing" are asserted. Everything else is measured and
 * written to /tmp/freddai-voice-replay/report.json (+ report.txt).
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { VoiceCallController, clearListenSessions, loadCallPrefs, type CallEvent, type CallIo, type CallPrefs, type CallThread, type EngineState } from "./voiceCall";
import { setVoiceLogMirror } from "../conversation/voiceLog";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn() }));

const JSON_PATH = process.env.VOICE_REPLAY_JSON;
const MANIFEST_PATH = process.env.VOICE_REPLAY_MANIFEST;
const REPORT_DIR = process.env.VOICE_REPLAY_REPORT_DIR ?? "/tmp/freddai-voice-replay";
const enabled = !!JSON_PATH && !!MANIFEST_PATH && existsSync(JSON_PATH) && existsSync(MANIFEST_PATH);

type RustEvent = { ev: string; t: number; id?: number; at_ms?: number; ms_since_voiced?: number; duration_ms?: number; reason?: string; forced?: boolean; text?: string; turnComplete?: number | null; silero_ms?: number; turn_ms?: number; stt_ms?: number };
type Utterance = { text: string; speech_start_ms: number; last_voiced_ms: number };
type Scenario = { name: string; file: string; kind: string; expected_messages: number; utterances: Utterance[]; notes?: string };
type Sent = { text: string; atMs: number };
type Msg = { text: string; send_ms: number; latency_ms: number | null; latency_detector_ms: number | null; utterance: number | null };
type Row = {
  scenario: string; config: string; expected: number;
  messages: number; texts: string[]; msgs: Msg[];
  false_sends: number; split_turns: number; missed: number;
  speech_start_delay_ms: (number | null)[]; false_speech_starts: number; word_recall: number | null; word_precision: number | null;
};

const rustDoc = enabled ? JSON.parse(readFileSync(JSON_PATH!, "utf8")) as { silence_ms: number; model: string; build: string; scenarios: { name: string; events: RustEvent[] }[] } : null;
const manifest = enabled ? JSON.parse(readFileSync(MANIFEST_PATH!, "utf8")) as { scenarios: Scenario[] } : null;
const events = (name: string) => rustDoc!.scenarios.find(s => s.name === name)?.events ?? [];

type Action = { at: number; run: () => void };
/** The CallEvent sequence `tauriCallIo` produces for one recorded engine timeline (see the engine's Shared::refresh for the state machine). */
function actionsFor(ev: RustEvent[], emit: (e: CallEvent) => void, legacy: boolean): { actions: Action[]; accepted: string[]; endAt: number } {
  const actions: Action[] = [];
  const accepted: string[] = [];
  let inSpeech = false, pending = 0, last: EngineState | null = null, busyUntil = 0, endAt = 0;
  const put = (at: number, run: () => void) => { actions.push({ at, run }); endAt = Math.max(endAt, at); };
  // Replay the engine's own bookkeeping in time order so state transitions interleave correctly.
  const timeline: { at: number; seq: number; run: () => void }[] = [];
  let seq = 0;
  const sched = (at: number, run: () => void) => timeline.push({ at, seq: seq++, run });
  const refresh = () => {
    const state: EngineState = inSpeech ? "speech" : pending > 0 ? "transcribing" : "listening";
    if (state === last) return;
    last = state; emit({ type: "state", state });
  };
  put(0, () => { last = "idle"; emit({ type: "state", state: "idle" }); });
  const cal = ev.find(e => e.ev === "calibrated");
  put(cal?.t ?? 1500, () => refresh());
  const byId = new Map<number, RustEvent>();
  for (const e of ev) if ((e.ev === "segment" || e.ev === "skipped" || e.ev === "failed") && e.id !== undefined) byId.set(e.id, e);
  for (const e of ev) {
    if (e.ev === "speech_start") sched(e.t, () => { inSpeech = true; emit({ type: "speech-start" }); refresh(); });
    if (e.ev === "segment_closed") {
      const res = byId.get(e.id!);
      const forced = !!e.forced;
      const cost = (res?.silero_ms ?? 0) + (res?.turn_ms ?? 0) + (res?.stt_ms ?? 0);
      if (res?.ev === "skipped" && res.reason === "quiet") {
        // Quiet segments never enter "transcribing": the engine only emits the skipped hint.
        sched(e.t, () => { if (!forced) inSpeech = false; emit({ type: "notice", kind: "skipped", reason: "quiet" }); refresh(); });
        continue;
      }
      sched(e.t, () => {
        if (!forced) inSpeech = false;
        if (forced) emit({ type: "notice", kind: "forced_cut" });
        pending++; refresh();
      });
      // The worker is strictly serial: a job starts when the previous one finished.
      const start = Math.max(e.t, busyUntil);
      const done = start + cost;
      busyUntil = done;
      sched(done, () => {
        if (res?.ev === "segment") {
          accepted.push(res.text!);
          const tc = legacy ? undefined : res.turnComplete;
          emit(tc === undefined ? { type: "segment", text: res.text! } : { type: "segment", text: res.text!, turnComplete: tc });
        } else {
          emit({ type: "notice", kind: "skipped", reason: res?.reason });
        }
        pending--; refresh();
      });
    }
  }
  timeline.sort((a, b) => a.at - b.at || a.seq - b.seq);
  for (const t of timeline) put(t.at, t.run);
  actions.sort((a, b) => a.at - b.at);
  return { actions, accepted, endAt };
}

type Opts = { prefs: CallPrefs; recoveryKey?: string; legacy: boolean; listenOnly?: boolean; tailMs: number };
async function drive(name: string, o: Opts) {
  vi.useFakeTimers(); localStorage.clear(); clearListenSessions();
  let handler: (e: CallEvent) => void = () => {};
  const sent: Sent[] = [];
  let base = 0;
  const io: CallIo = {
    duplex: true,
    detectorSilenceMs: rustDoc!.silence_ms,
    start: vi.fn(async () => {}), stop: vi.fn(async () => {}), setListening: vi.fn(async () => {}),
    speak: vi.fn(async () => {}), stopSpeaking: vi.fn(async () => {}),
    listen: vi.fn(async h => { handler = h; return () => {}; }),
  };
  const thread: CallThread = {
    isBusy: () => false,
    stopTurn: vi.fn(async () => {}),
    sendText: vi.fn(async (t: string) => { sent.push({ text: t, atMs: Date.now() - base }); }),
  };
  const c = new VoiceCallController(io, () => thread, o.prefs, undefined, undefined, o.recoveryKey);
  await c.begin();
  base = Date.now();
  const { actions, accepted, endAt } = actionsFor(events(name), e => handler(e), o.legacy);
  if (o.listenOnly) c.toggleListenOnly("replay-on");
  const elapsed = () => Date.now() - base;
  for (const a of actions) {
    const wait = a.at - elapsed();
    if (wait > 0) await vi.advanceTimersByTimeAsync(wait);
    a.run();
  }
  await vi.advanceTimersByTimeAsync(o.tailMs);
  return { c, sent, accepted, endAt, advance: (ms: number) => vi.advanceTimersByTimeAsync(ms), elapsed };
}

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9\s-]/g, "").replace(/-/g, " ").split(/\s+/).filter(Boolean);
function lcs(a: string[], b: string[]) {
  const dp = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
  for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++) dp[i][j] = a[i - 1] === b[j - 1] ? dp[i - 1][j - 1] + 1 : Math.max(dp[i - 1][j], dp[i][j - 1]);
  return dp[a.length][b.length];
}

function rustStats(sc: Scenario) {
  const ev = events(sc.name);
  const starts = ev.filter(e => e.ev === "speech_start").map(e => e.t);
  const delays = sc.utterances.map(u => { const s = starts.find(t => t >= u.speech_start_ms - 200 && t <= u.last_voiced_ms); return s === undefined ? null : s - u.speech_start_ms; });
  const falseStarts = starts.filter(t => !sc.utterances.some(u => t >= u.speech_start_ms - 200 && t <= u.last_voiced_ms + 1000)).length;
  const hyp = norm(ev.filter(e => e.ev === "segment").map(e => e.text ?? "").join(" "));
  const exp = norm(sc.utterances.map(u => u.text).join(" "));
  const l = exp.length ? lcs(exp, hyp) : 0;
  return { delays, falseStarts, recall: exp.length ? l / exp.length : null, precision: exp.length && hyp.length ? l / hyp.length : null };
}

function measure(sc: Scenario, config: string, sent: Sent[], detectorEnds: number[]): Row {
  const firstStart = sc.utterances.length ? Math.min(...sc.utterances.map(u => u.speech_start_ms)) : Infinity;
  const mapped = sent.map(s => {
    let ui: number | null = null;
    sc.utterances.forEach((u, i) => { if (u.speech_start_ms <= s.atMs && (ui === null || u.speech_start_ms >= sc.utterances[ui].speech_start_ms)) ui = i; });
    return ui;
  });
  const lastForUtt = new Map<number, number>();
  mapped.forEach((u, i) => { if (u !== null) lastForUtt.set(u, i); });
  const msgs: Msg[] = sent.map((s, i) => {
    const u = mapped[i];
    // Detector-relative latency: from the last recorded end-of-voice that precedes this send.
    const ends = detectorEnds.filter(t => t <= s.atMs);
    return {
      text: s.text, send_ms: s.atMs, utterance: u,
      latency_ms: u !== null && lastForUtt.get(u) === i ? s.atMs - sc.utterances[u].last_voiced_ms : null,
      latency_detector_ms: ends.length ? s.atMs - Math.max(...ends) : null,
    };
  });
  const falseSends = sc.expected_messages === 0 ? sent.length : sent.filter(s => s.atMs < firstStart).length;
  const real = sent.length - falseSends;
  const r = rustStats(sc);
  return {
    scenario: sc.name, config, expected: sc.expected_messages, messages: sent.length, texts: sent.map(s => s.text), msgs,
    false_sends: falseSends, split_turns: Math.max(0, real - sc.expected_messages), missed: sc.expected_messages === 0 ? 0 : Math.max(0, sc.expected_messages - real),
    speech_start_delay_ms: r.delays, false_speech_starts: r.falseStarts, word_recall: r.recall, word_precision: r.precision,
  };
}

const rows: Row[] = [];
const dResults: { scenario: string; prefs: string; accepted: number; sentWhileOn: number; sentAfterOff: number; ok: boolean; note: string }[] = [];

const thread = (): CallPrefs => loadCallPrefs();
const chief: CallPrefs = { mode: "queue", speak: false };

describe.skipIf(!enabled)("voice call replay (recorded engine timelines through the real controller)", () => {
  beforeEach(() => { setVoiceLogMirror(() => {}); });
  afterEach(() => { vi.useRealTimers(); setVoiceLogMirror(null); });

  for (const sc of manifest?.scenarios ?? []) {
    const detectorEnds = events(sc.name).filter(e => e.ev === "segment_closed").map(e => e.t - (e.ms_since_voiced ?? 0));
    const hasAccepted = events(sc.name).some(e => e.ev === "segment");
    describe(sc.name, () => {
      for (const [config, o] of [
        ["A", { prefs: thread(), recoveryKey: "thread-replay", legacy: false }],
        ["B", { prefs: chief, recoveryKey: "dashboard-commander-call", legacy: false }],
        ["C", { prefs: thread(), recoveryKey: "thread-replay", legacy: true }],
      ] as const) {
        it(`config ${config}`, async () => {
          const r = await drive(sc.name, { ...o, tailMs: 40_000 });
          rows.push(measure(sc, config, r.sent, detectorEnds));
          if ((config === "A" || config === "B") && sc.expected_messages === 0 && !hasAccepted) expect(r.sent).toEqual([]);
        });
      }
      for (const [label, prefs, key] of [["thread", thread(), "thread-replay"], ["master-chief", chief, "dashboard-commander-call"]] as const) {
        it(`config D just listen (${label})`, async () => {
          const r = await drive(sc.name, { prefs, recoveryKey: key, legacy: false, listenOnly: true, tailMs: 120_000 });
          const during = r.sent.length;
          expect(during).toBe(0);
          expect(r.c.getSnapshot().listenOnly).toBe(true);
          r.c.toggleListenOnly("replay-off");
          await r.advance(40_000);
          const after = r.sent.length;
          let note = "";
          if (r.accepted.length) {
            expect(after).toBe(1);
            let from = 0;
            for (const t of r.accepted) {
              const i = r.sent[0].text.indexOf(t, from);
              expect(i, `accepted segment missing/out of order in the single message: ${t}`).toBeGreaterThanOrEqual(0);
              from = i + t.length;
            }
            note = `1 message with all ${r.accepted.length} accepted segment(s)`;
          } else { expect(after).toBe(0); note = "no accepted speech, nothing sent"; }
          dResults.push({ scenario: sc.name, prefs: label, accepted: r.accepted.length, sentWhileOn: during, sentAfterOff: after, ok: true, note });
        });
      }
    });
  }

  afterAll(() => {
    const order = new Map((manifest?.scenarios ?? []).map((s, i) => [s.name, i] as const));
    rows.sort((a, b) => order.get(a.scenario)! - order.get(b.scenario)! || a.config.localeCompare(b.config));
    const pad = (s: string | number, n: number) => String(s).padEnd(n);
    const pct = (v: number | null) => (v === null ? "-" : `${Math.round(v * 100)}%`);
    const lat = (r: Row) => r.msgs.length ? r.msgs.map(m => (m.latency_ms === null ? "(split)" : `${Math.round(m.latency_ms)}`)).join(",") : "-";
    const lines = [
      `voice replay: silence_ms=${rustDoc!.silence_ms} model=${rustDoc!.model} build=${rustDoc!.build}`,
      "latency = send_ms - last_voiced_ms of the utterance the message ends (ms); (split) = an earlier part of a split utterance",
      "",
      pad("scenario", 17) + pad("cfg", 4) + pad("exp", 4) + pad("sent", 5) + pad("false", 6) + pad("split", 6) + pad("miss", 5) + pad("latency_ms", 16) + pad("start_delay", 12) + pad("fSpStart", 9) + pad("recall", 8) + "prec",
    ];
    for (const r of rows) lines.push(pad(r.scenario, 17) + pad(r.config, 4) + pad(r.expected, 4) + pad(r.messages, 5) + pad(r.false_sends, 6) + pad(r.split_turns, 6) + pad(r.missed, 5) + pad(lat(r), 16) + pad(r.speech_start_delay_ms.map(d => d ?? "none").join(",") || "-", 12) + pad(r.false_speech_starts, 9) + pad(pct(r.word_recall), 8) + pct(r.word_precision));
    lines.push("", "Messages sent (config A):");
    for (const r of rows.filter(x => x.config === "A" && x.messages)) lines.push(`  ${r.scenario}: ` + r.msgs.map(m => `@${m.send_ms}ms "${m.text.length > 90 ? m.text.slice(0, 87) + "..." : m.text}"`).join(" | "));
    lines.push("", "D (Just listen): " + (dResults.every(d => d.ok) ? "PASS" : "FAIL") + ` (${dResults.length} runs)`);
    for (const d of dResults) lines.push(`  ${pad(d.scenario, 17)}${pad(d.prefs, 13)}accepted=${d.accepted} sentWhileOn=${d.sentWhileOn} sentAfterOff=${d.sentAfterOff}  ${d.note}`);
    mkdirSync(REPORT_DIR, { recursive: true });
    writeFileSync(`${REPORT_DIR}/report.json`, JSON.stringify({ silence_ms: rustDoc!.silence_ms, model: rustDoc!.model, build: rustDoc!.build, rows, d: dResults }, null, 2));
    writeFileSync(`${REPORT_DIR}/report.txt`, lines.join("\n") + "\n");
    console.log("\n" + lines.join("\n"));
  });
});
