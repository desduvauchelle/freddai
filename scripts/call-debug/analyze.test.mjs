import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { analyzeSession, renderReport } from "./analyze.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const ok = path.join(here, "fixtures", "session-ok");
const stuck = path.join(here, "fixtures", "session-mic-stuck");
const stage = (turn, key) => turn.stages.find((s) => s.key === key);

test("ok fixture: skew, stage deltas and totals are exact, no anomalies", () => {
  const r = analyzeSession(ok);
  assert.equal(r.skewMs, 2300);
  assert.equal(r.skewSamples, 15);
  assert.equal(r.turns.length, 2);
  assert.equal(r.segmentsWithoutTurn.length, 0);
  assert.deepEqual(r.anomalies, []);

  const expected = [
    // [stage, delta, total] per turn
    { endOfVoice: [null, 0], segmentReceived: [60, 60], transcriptReady: [440, 500], turnSent: [20, 520], agentStarted: [5, 525], modelSent: [335, 860], firstDelta: [900, 1760], firstSpoken: [260, 2020], firstSynth: [420, 2440], firstAudio: [120, 2560], audioFinished: [3340, 5900], micReopened: [400, 6300] },
    { endOfVoice: [null, 0], segmentReceived: [70, 70], transcriptReady: [460, 530], turnSent: [30, 560], agentStarted: [4, 564], modelSent: [306, 870], firstDelta: [790, 1660], firstSpoken: [300, 1960], firstSynth: [440, 2400], firstAudio: [100, 2500], audioFinished: [2800, 5300], micReopened: [350, 5650] },
  ];
  expected.forEach((exp, i) => {
    for (const [key, [delta, total]] of Object.entries(exp)) {
      const s = stage(r.turns[i], key);
      assert.equal(s.deltaMs, delta, `turn ${i + 1} ${key} delta`);
      assert.equal(s.totalMs, total, `turn ${i + 1} ${key} total`);
    }
  });
  assert.equal(r.turns[0].timeToFirstSoundMs, 2560);
  assert.equal(r.turns[0].timeToMicMs, 6300);
  assert.equal(r.turns[1].timeToFirstSoundMs, 2500);
  assert.equal(r.turns[1].timeToMicMs, 5650);
  assert.equal(r.turns[0].model, "gpt-5.1-codex");
  assert.equal(r.turns[0].gate, "ok");
  assert.equal(r.turns[0].turnScore, 0.93);
  assert.equal(r.turns[0].timings.decodeMs, 180);
  assert.deepEqual(r.turns[0].audio.reply, ["reply-0-000.wav", "reply-0-001.wav"]);
  assert.match(r.turns[1].reply.text, /design review is now at three/);

  const md = renderReport(r);
  assert.match(md, /Clock skew .*2300 ms/);
  assert.match(md, /Time to first sound: 2560 ms/);
});

test("stuck fixture: mic not reopened, unsent segment, empty transcript, error event", () => {
  const r = analyzeSession(stuck);
  assert.equal(r.skewMs, 1500);
  assert.equal(r.turns.length, 1);
  const types = r.anomalies.map((a) => a.type);
  assert.ok(types.includes("mic_not_reopened"));
  assert.ok(types.includes("segment_without_turn"));
  assert.ok(types.includes("empty_transcript"));
  assert.ok(types.includes("error_event"));
  assert.equal(stage(r.turns[0], "micReopened").t, null);
  assert.equal(r.turns[0].timeToMicMs, null);
  assert.ok(r.turns[0].timeToFirstSoundMs > 0); // missing stage never breaks others
  assert.deepEqual(r.segmentsWithoutTurn.map((s) => s.id), ["seg-002", "seg-003"]);
  const unsent = r.anomalies.find((a) => a.type === "segment_without_turn");
  assert.equal(unsent.ref, "seg-002");
  const empty = r.anomalies.find((a) => a.type === "empty_transcript");
  assert.match(empty.evidence, /not_voice/);
  assert.match(r.anomalies.find((a) => a.type === "error_event").evidence, /turn_score_missing/);
  assert.match(renderReport(r), /Summary: 4 anomalies/);
});

test("malformed lines and seq gaps are reported, not fatal", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "calldbg-"));
  fs.writeFileSync(path.join(tmp, "events.jsonl"), [
    JSON.stringify({ src: "phone", t_ms: 1000, mac_rx_ms: 1100, seq: 1, event: "x" }),
    "{not json",
    JSON.stringify({ src: "phone", t_ms: 1200, mac_rx_ms: 1300, seq: 4, event: "y" }),
    JSON.stringify({ src: "mac", t_ms: 1500, event: "call_debug_dropped", count: 2 }),
  ].join("\n"));
  const r = analyzeSession(tmp);
  assert.equal(r.skewMs, 100);
  assert.equal(r.anomalies.filter((a) => a.type === "dropped_events").length, 3);
});

test("CLI writes report.md into a temp copy and exits 0; usage error exits 2", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "calldbg-"));
  const copy = path.join(tmp, "2026-01-01_00-00-00_abcd1234");
  fs.cpSync(ok, copy, { recursive: true });
  const cli = path.join(here, "analyze.mjs");
  const run = spawnSync(process.execPath, [cli, copy], { encoding: "utf8" });
  assert.equal(run.status, 0);
  assert.ok(fs.existsSync(path.join(copy, "report.md")));
  assert.match(fs.readFileSync(path.join(copy, "report.md"), "utf8"), /Summary: 0 anomalies/);
  assert.match(run.stdout, /Time to first sound/);
  const latest = spawnSync(process.execPath, [cli, "--latest", "--base", tmp], { encoding: "utf8" });
  assert.equal(latest.status, 0);
  assert.equal(spawnSync(process.execPath, [cli], { encoding: "utf8" }).status, 2);
  assert.equal(fs.existsSync(path.join(ok, "report.md")), false);
  assert.equal(fs.existsSync(path.join(stuck, "report.md")), false);
});

// --- sent chime ---------------------------------------------------------------------------------
function chimeSession(chimeFields) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "calldbg-chime-"));
  const ev = [
    { src: "mac", t_ms: 10000, event: "call_start" },
    { src: "phone", t_ms: 5000, mac_rx_ms: 6000, seq: 1, event: "phone_end_of_turn" },
    { src: "phone", t_ms: 5100, mac_rx_ms: 6100, seq: 2, event: "voice_send", text: "hello there" },
    { src: "mac", t_ms: 11000, event: "turn_received", text: "hello there" },
    ...(chimeFields ? [{ src: "phone", t_ms: 5300, mac_rx_ms: 6300, seq: 3, event: "voice_sent_chime", turn: "turn-1", ...chimeFields }] : []),
    { src: "mac", t_ms: 11500, event: "call_turn_phase", phase: "claude.prompt_sent" },
    { src: "mac", t_ms: 12000, event: "call_turn_reply", text: "hi" },
  ];
  fs.writeFileSync(path.join(tmp, "events.jsonl"), ev.map((e) => JSON.stringify(e)).join("\n"));
  return tmp;
}

test("chime played: stage sits between turn sent and agent start on the corrected clock", () => {
  const r = analyzeSession(chimeSession({ played: true, sinceEndOfVoiceMs: 300, sinceSendMs: 200, route: "in=[x] out=[Speaker]", path: "voice_processing", chimeMs: 120 }));
  const turn = r.turns[0];
  const keys = turn.stages.map((s) => s.key);
  assert.ok(keys.indexOf("sentChime") === keys.indexOf("turnSent") + 1 && keys.indexOf("sentChime") + 1 === keys.indexOf("agentStarted"));
  assert.equal(stage(turn, "sentChime").label, "Send confirmed (chime)");
  assert.equal(stage(turn, "sentChime").t, 6300 + 0); // phone offset 1000: 5300 + 1000
  assert.deepEqual(turn.chime, { played: true, t: 6300, sinceEndOfVoiceMs: 300, sinceSendMs: 200, route: "in=[x] out=[Speaker]", path: "voice_processing" });
  assert.match(renderReport(r), /chime: played via voice_processing, 200 ms after send/);
  assert.equal(r.anomalies.filter((a) => /chime/.test(a.evidence)).length, 0);
});

test("chime skipped: reason is shown, stage row stays empty, no anomaly", () => {
  const r = analyzeSession(chimeSession({ played: false, skipped: "reply_already_starting" }));
  assert.deepEqual(r.turns[0].chime, { played: false, skipped: "reply_already_starting" });
  assert.equal(stage(r.turns[0], "sentChime").t, null);
  assert.match(renderReport(r), /chime: skipped \(reply_already_starting\)/);
  assert.equal(r.anomalies.filter((a) => /chime/.test(a.evidence)).length, 0);
});

test("chime play_failed raises an anomaly with the reason", () => {
  const r = analyzeSession(chimeSession({ played: false, skipped: "play_failed", error: "AVAudioEngine boom" }));
  const a = r.anomalies.find((x) => /voice_sent_chime/.test(x.evidence));
  assert.ok(a, "anomaly present");
  assert.equal(a.type, "error_event");
  assert.match(a.evidence, /play_failed/);
  assert.match(a.evidence, /AVAudioEngine boom/);
  assert.match(renderReport(r), /chime: skipped \(play_failed\)/);
});

test("session without chime events: chime is null, no chime line, stage empty", () => {
  const r = analyzeSession(chimeSession(null));
  assert.equal(r.turns[0].chime, null);
  assert.equal(stage(r.turns[0], "sentChime").t, null);
  assert.doesNotMatch(renderReport(r), /chime:/);
  assert.equal(analyzeSession(ok).turns[0].chime, null);
});
