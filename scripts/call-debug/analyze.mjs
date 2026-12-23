#!/usr/bin/env node
// Call debug analyzer. Usage: node scripts/call-debug/analyze.mjs [session dir | --latest] [--base <dir>]
// Reads <session>/session.json + events.jsonl, prints a report and writes <session>/report.md. Zero dependencies.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

// ---------------------------------------------------------------------------------------------
// MAPPING TABLE: real event names -> stages. Fix names here when the writer/app changes.
// ---------------------------------------------------------------------------------------------
export const STAGES = [
  { key: "endOfVoice", label: "End of voice" },
  { key: "segmentReceived", label: "Segment received (Mac)" },
  { key: "transcriptReady", label: "Transcript ready" },
  { key: "turnSent", label: "Turn sent" },
  { key: "sentChime", label: "Send confirmed (chime)" },
  { key: "agentStarted", label: "Agent turn started" },
  { key: "modelSent", label: "Model request sent" },
  { key: "firstDelta", label: "First delta" },
  { key: "firstSpoken", label: "First spoken text" },
  { key: "firstSynth", label: "First synth done" },
  { key: "firstAudio", label: "First audio playing" },
  { key: "audioFinished", label: "Reply audio finished" },
  { key: "micReopened", label: "Mic reopened" },
];

export const EVENT_MAP = {
  // phone: user stopped speaking / started speaking
  endOfVoice: /^phone_end_of_turn$/,
  speechStart: /^phone_speech_start$/,
  // phone: the turn was sent (voice_send logs the text) / Mac: turn dispatched to the agent
  phoneTurnSent: /^voice_send$/,
  macTurnReceived: /^turn_received$/,
  // phone: "send confirmed" chime (played true/false + skipped reason)
  sentChime: /^voice_sent_chime$/,
  // Mac call_turn_phase `phase` names
  phaseModelSent: /^(codex\..*sent.*|claude\.prompt_sent)$/,
  phaseModelSentFallback: /^protocol\./, // last protocol.* phase is used when no model-sent phase exists
  phaseFirstDelta: /^first_delta$/,
  phaseFirstSpoken: /^first_spoken_text$/,
  // phone playback: start of a reply chunk, chunk summary (carries playStart/playEnd on the PHONE clock), end of reply audio
  playbackStart: /^voice_playback_started$/,
  playbackChunk: /^voice_satellite_chunk$/,
  playbackFinish: /^voice_playback_finished$/,
  // mic reopened: any of these (voice_listening only when on:true; phone_recorder_state only when state:"resume")
  micResumeNames: /^(voice_mic_resumed|phone_mic_resumed)$/,
  // error / fallback detection (anomaly 5)
  errorName: /error|failed|fallback|stuck|timeout|missing|expired|dropped/i,
  dropped: /^call_debug_dropped$/,
  callEnd: /^(call_stop|call_debug_end)$/,
};

// chime skip reasons that mean the chime was supposed to play but broke
export const CHIME_FAILURES = /^(play_failed|native_failed|native_no_reply)$/;

export const THRESH = { micReopenMs: 2000, replyWithinMs: 30000, speechOpenMs: 60000, synthPlayGapMs: 1000 };

const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);
const norm = (s) => String(s ?? "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
const isMicResume = (e) =>
  EVENT_MAP.micResumeNames.test(e.name) ||
  (e.name === "voice_listening" && e.on === true) ||
  (e.name === "phone_recorder_state" && e.state === "resume");

// ---------------------------------------------------------------------------------------------
// Loading + clock correction
// ---------------------------------------------------------------------------------------------
function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return null; }
}

export function loadEvents(dir) {
  const file = path.join(dir, "events.jsonl");
  const raw = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
  const events = [];
  const malformed = [];
  raw.split(/\r?\n/).forEach((line, i) => {
    if (!line.trim()) return;
    let o;
    try { o = JSON.parse(line); } catch { malformed.push({ line: i + 1, snippet: line.slice(0, 80) }); return; }
    if (!o || typeof o !== "object" || Array.isArray(o)) { malformed.push({ line: i + 1, snippet: line.slice(0, 80) }); return; }
    const chunkSeq = num(o.chunk_seq) ?? num(o.chunkSeq) ?? (o.fields && typeof o.fields === "object" ? num(o.fields.seq) : null);
    const flat = o.fields && typeof o.fields === "object" && !Array.isArray(o.fields) ? { ...o.fields, ...o } : o;
    events.push({ ...flat, name: typeof o.event === "string" ? o.event : "", src: typeof o.src === "string" ? o.src : "mac", t: num(o.t_ms), rx: num(o.mac_rx_ms), chunkSeq, lineNo: i + 1 });
  });
  return { events, malformed };
}

export function estimateSkew(events) {
  const bySrc = {};
  for (const e of events) {
    if (e.src === "mac" || e.t === null || e.rx === null) continue;
    const d = e.rx - e.t;
    const s = (bySrc[e.src] ??= { offsetMs: d, samples: 0 });
    s.samples++;
    if (d < s.offsetMs) s.offsetMs = d;
  }
  return bySrc;
}

function applyClock(events, bySrc) {
  for (const e of events) {
    const off = e.src === "mac" ? 0 : bySrc[e.src]?.offsetMs ?? 0;
    e.off = off;
    e.mt = e.t !== null ? e.t + off : e.rx; // Mac-clock time
  }
  events.sort((a, b) => (a.mt ?? Infinity) - (b.mt ?? Infinity) || a.lineNo - b.lineNo);
}

// ---------------------------------------------------------------------------------------------
// Analysis
// ---------------------------------------------------------------------------------------------
export function analyzeSession(dir) {
  const session = readJson(path.join(dir, "session.json")) ?? {};
  const { events, malformed } = loadEvents(dir);
  const skewBySrc = estimateSkew(events);
  applyClock(events, skewBySrc);
  const primary = skewBySrc.phone ?? skewBySrc["desktop-ui"] ?? null;
  const skewMs = primary ? primary.offsetMs : 0;
  const skewSamples = Object.values(skewBySrc).reduce((n, s) => n + s.samples, 0);

  const anomalies = [];
  const anomaly = (type, ref, t, evidence) => anomalies.push({ type, ref, t: t ?? null, evidence });

  const by = (re) => events.filter((e) => re.test(e.name));
  const callStart = events.find((e) => e.name === "call_start");
  const callEndEv = events.filter((e) => EVENT_MAP.callEnd.test(e.name) && e.mt !== null).at(-1);
  const callEndT = callEndEv?.mt ?? null;

  // --- segments
  const segments = new Map();
  const seg = (id, t) => { if (!segments.has(id)) segments.set(id, { id, source: null, file: null, bytes: null, audioMs: null, recvT: t ?? null, transcript: null, skipped: null }); return segments.get(id); };
  for (const e of events) {
    if (e.name === "segment_received") { const s = seg(e.id, e.mt); Object.assign(s, { source: e.source ?? s.source, file: e.file ?? null, bytes: e.bytes ?? null, audioMs: e.audio_ms ?? null, recvT: e.mt }); }
    else if (e.name === "transcript_ready") { const s = seg(e.id, e.mt); s.source = s.source ?? e.source ?? null; s.transcript = { t: e.mt, text: typeof e.text === "string" ? e.text : "", empty: e.empty === true || !String(e.text ?? "").trim(), gate: e.gate_result ?? null, turnScore: e.turn_score ?? null, audioMs: e.audio_ms ?? null, decodeMs: e.decode_ms ?? null, sileroMs: e.silero_ms ?? null, parakeetMs: e.parakeet_ms ?? null, smartTurnMs: e.smart_turn_ms ?? null, totalMs: e.total_ms ?? null }; }
    else if (e.name === "segment_skipped") { const s = seg(e.id, e.mt); s.skipped = e.reason ?? "skipped"; s.source = s.source ?? e.source ?? null; }
  }

  // --- turns: Mac turn_received merged with phone voice_send
  const sends = by(EVENT_MAP.phoneTurnSent).filter((e) => String(e.text ?? "").trim());
  const received = by(EVENT_MAP.macTurnReceived);
  const turnsRaw = received.map((r) => ({ received: r, send: null }));
  for (const s of sends) {
    let best = null;
    for (const t of turnsRaw) {
      if (t.send || t.received.mt === null || s.mt === null) continue;
      const d = s.mt - t.received.mt;
      if (d >= -2000 && d <= 15000 && (!best || Math.abs(d) < Math.abs(best.d))) best = { t, d };
    }
    if (best) best.t.send = s; else turnsRaw.push({ received: null, send: s });
  }
  const turns = turnsRaw.map((t) => {
    const times = [t.received?.mt, t.send?.mt].filter((x) => x !== null && x !== undefined);
    return { ...t, sentT: times.length ? Math.min(...times) : null };
  }).filter((t) => t.sentT !== null).sort((a, b) => a.sentT - b.sentT);

  // attach segments by transcript text contained in the turn prompt
  const assigned = new Set();
  turns.forEach((t) => {
    const promptText = norm(t.received?.text ?? t.send?.text);
    t.segments = [];
    for (const s of segments.values()) {
      if (assigned.has(s.id) || !s.transcript || s.transcript.empty || s.recvT === null) continue;
      if (s.recvT > t.sentT + 1000) continue;
      const n = norm(s.transcript.text);
      if (n && promptText.includes(n)) { t.segments.push(s); assigned.add(s.id); }
    }
    t.segments.sort((a, b) => a.recvT - b.recvT);
  });
  // window start per turn, then end = next turn start
  turns.forEach((t) => { t.startT = Math.min(t.sentT, ...t.segments.map((s) => s.recvT)); });
  turns.forEach((t, i) => { t.endT = i + 1 < turns.length ? turns[i + 1].startT : Infinity; });

  const out = [];
  turns.forEach((t, i) => {
    const prevSent = i > 0 ? turns[i - 1].sentT : -Infinity;
    const inWin = (e, a = t.sentT - 1000, b = t.endT) => e.mt !== null && e.mt >= a && e.mt < b;
    const win = events.filter((e) => inWin(e));
    const lastSeg = t.segments.at(-1);
    const stages = {};

    // end of voice: latest phone_end_of_turn at/before the (last) segment arrival
    const anchor = lastSeg ? lastSeg.recvT : t.sentT;
    stages.endOfVoice = events.filter((e) => EVENT_MAP.endOfVoice.test(e.name) && e.mt !== null && e.mt <= anchor + 300 && e.mt >= prevSent).at(-1)?.mt ?? null;
    stages.segmentReceived = lastSeg?.recvT ?? null;
    stages.transcriptReady = lastSeg?.transcript?.t ?? null;
    stages.turnSent = t.sentT;

    const chimes = win.filter((e) => EVENT_MAP.sentChime.test(e.name));
    const chimePlayed = chimes.find((e) => e.played === true);
    stages.sentChime = chimePlayed?.mt ?? null;
    const chimeEv = chimePlayed ?? chimes[0] ?? null;
    const chime = !chimeEv ? null : chimeEv.played === true
      ? { played: true, t: chimeEv.mt, sinceEndOfVoiceMs: num(chimeEv.sinceEndOfVoiceMs), sinceSendMs: num(chimeEv.sinceSendMs), route: chimeEv.route ?? null, path: chimeEv.path ?? null }
      : { played: false, skipped: chimeEv.skipped ?? "unknown" };

    const phases = win.filter((e) => e.name === "call_turn_phase" && e.mt >= t.sentT - 200);
    stages.agentStarted = phases[0]?.mt ?? null;
    const modelPhase = phases.find((e) => EVENT_MAP.phaseModelSent.test(String(e.phase))) ?? phases.filter((e) => EVENT_MAP.phaseModelSentFallback.test(String(e.phase))).at(-1);
    stages.modelSent = modelPhase?.mt ?? null;
    stages.firstDelta = phases.find((e) => EVENT_MAP.phaseFirstDelta.test(String(e.phase)))?.mt ?? null;
    stages.firstSpoken = phases.find((e) => EVENT_MAP.phaseFirstSpoken.test(String(e.phase)))?.mt ?? null;

    const synths = win.filter((e) => e.name === "tts_synth" && e.mt >= t.sentT);
    const synthDone = (e) => num(e.mac_done_ms) ?? e.mt;
    stages.firstSynth = synths.length ? Math.min(...synths.map(synthDone)) : null;

    // playback on the corrected phone clock
    const after = (e) => e.mt !== null && e.mt >= t.sentT && e.mt < t.endT;
    const starts = []; const ends = [];
    for (const e of events) {
      if (!after(e)) continue;
      if (EVENT_MAP.playbackStart.test(e.name)) starts.push({ seq: e.chunkSeq, t: e.mt });
      else if (EVENT_MAP.playbackChunk.test(e.name)) {
        const ps = num(e.playStart), pe = num(e.playEnd);
        if (ps !== null) starts.push({ seq: e.chunkSeq ?? num(e.seq_in_reply), t: ps + e.off, end: pe !== null ? pe + e.off : e.mt });
        if (pe !== null) ends.push(pe + e.off);
      } else if (EVENT_MAP.playbackFinish.test(e.name)) ends.push(e.mt);
    }
    starts.sort((a, b) => a.t - b.t);
    stages.firstAudio = starts.length ? starts[0].t : null;
    stages.audioFinished = ends.length ? Math.max(...ends) : null;

    const micFrom = stages.audioFinished ?? stages.firstAudio ?? t.sentT;
    const mic = events.find((e) => isMicResume(e) && e.mt !== null && e.mt >= micFrom && e.mt < t.endT);
    stages.micReopened = mic?.mt ?? null;

    // stage rows
    const present = STAGES.filter((s) => stages[s.key] !== null && stages[s.key] !== undefined);
    const origin = present.length ? stages[present[0].key] : null;
    let prev = null;
    const rows = STAGES.map((s) => {
      const tt = stages[s.key] ?? null;
      if (tt === null) return { key: s.key, label: s.label, t: null, deltaMs: null, totalMs: null };
      const row = { key: s.key, label: s.label, t: tt, deltaMs: prev === null ? null : tt - prev, totalMs: tt - origin };
      prev = tt;
      return row;
    });
    const stageT = (k) => stages[k] ?? null;
    const diff = (k) => (stageT(k) !== null && origin !== null ? stageT(k) - origin : null);

    const reply = win.find((e) => e.name === "call_turn_reply" && e.mt >= t.sentT);
    const model = win.find((e) => e.name === "call_turn_note" && e.note === "model")?.model ?? session.model ?? null;
    const tr = lastSeg?.transcript ?? null;
    const userText = t.received?.text ?? t.send?.text ?? "";
    const turn = {
      index: i + 1,
      id: `turn-${i + 1}`,
      thread: t.received?.thread ?? reply?.thread ?? null,
      requestId: t.received?.request_id ?? null,
      sentT: t.sentT,
      transcriptText: t.segments.map((s) => s.transcript.text).join(" ") || null,
      userText,
      reply: reply ? { text: reply.text ?? "", spoken: reply.spoken ?? "", chars: reply.chars ?? null } : null,
      model,
      gate: tr?.gate ?? null,
      turnScore: tr?.turnScore ?? null,
      timings: tr ? { audioMs: tr.audioMs, decodeMs: tr.decodeMs, sileroMs: tr.sileroMs, parakeetMs: tr.parakeetMs, smartTurnMs: tr.smartTurnMs, totalMs: tr.totalMs } : null,
      segments: t.segments.map((s) => ({ id: s.id, file: s.file, source: s.source })),
      audio: { user: t.segments.map((s) => s.file).filter(Boolean), reply: synths.map((e) => e.file).filter(Boolean) },
      chime,
      stages: rows,
      timeToFirstSoundMs: diff("firstAudio"),
      timeToMicMs: diff("micReopened"),
    };
    out.push(turn);

    // anomaly 1: mic not reopened within 2 s after the last reply audio ended
    if (stages.audioFinished !== null) {
      const fin = stages.audioFinished;
      const resumes = events.filter((e) => isMicResume(e) && e.mt !== null && e.mt >= fin && e.mt < t.endT);
      const first = resumes[0];
      const endedSoon = callEndT !== null && callEndT <= fin + THRESH.micReopenMs;
      if (!first && !endedSoon) anomaly("mic_not_reopened", turn.id, fin, `reply audio finished at ${fmtT(fin)} (voice_playback_finished); no mic resume event (voice_listening on:true / phone_recorder_state resume) before ${t.endT === Infinity ? (callEndT !== null ? "call end " + fmtT(callEndT) : "end of log") : "the next turn " + fmtT(t.endT)}`);
      else if (first && first.mt - fin > THRESH.micReopenMs) anomaly("mic_not_reopened", turn.id, fin, `reply audio finished at ${fmtT(fin)} but mic resumed ${first.mt - fin} ms later (${first.name}${first.reason ? " reason=" + first.reason : ""}), limit ${THRESH.micReopenMs} ms`);
    }

    // anomaly 3: no reply within 30 s
    const replyOk = events.some((e) => e.name === "call_turn_reply" && e.mt !== null && e.mt >= t.sentT && e.mt <= t.sentT + THRESH.replyWithinMs && e.mt < t.endT);
    if (!replyOk) anomaly("no_reply", turn.id, t.sentT, `turn sent at ${fmtT(t.sentT)} ("${clip(userText, 60)}") but no call_turn_reply within ${THRESH.replyWithinMs / 1000} s`);

    // anomaly: delivery failed
    if (t.send && t.send.delivery === "failed") anomaly("error_event", turn.id, t.send.mt, `voice_send delivery=failed${t.send.error ? ": " + t.send.error : ""}`);

    // anomaly 6: synth done -> phone playback start gap
    const synthSorted = [...synths].sort((a, b) => (num(a.reply) ?? 0) - (num(b.reply) ?? 0) || (num(a.seq) ?? 0) - (num(b.seq) ?? 0));
    const bySeq = starts.length > 0 && starts.every((s) => typeof s.seq === "number");
    const usedStart = new Set();
    synthSorted.forEach((sy, k) => {
      let st;
      if (bySeq) st = starts.find((s, idx) => s.seq === num(sy.seq) && !usedStart.has(idx) && usedStart.add(idx));
      else st = starts[k];
      if (!st) return;
      const done = synthDone(sy);
      let ready = done;
      // a later chunk legitimately waits for the previous chunk to finish playing
      const prevStart = starts.filter((s) => s !== st && s.t < st.t && s.end !== undefined).at(-1);
      if (prevStart) ready = Math.max(ready, prevStart.end);
      const gap = st.t - ready;
      if (gap > THRESH.synthPlayGapMs) anomaly("synth_playback_gap", turn.id, st.t, `tts_synth ${sy.file ?? `reply-${sy.reply}-${sy.seq}`} ready at ${fmtT(done)} (mac_done_ms) but playback started ${fmtT(st.t)} on the corrected phone clock: gap ${gap} ms > ${THRESH.synthPlayGapMs} ms`);
    });
  });

  // anomaly 2 + 7: segments without a turn / empty transcripts
  const segmentsWithoutTurn = [];
  for (const s of segments.values()) {
    if (assigned.has(s.id)) continue;
    const text = s.transcript?.text ?? null;
    const entry = { id: s.id, file: s.file, source: s.source, recvT: s.recvT, text, empty: s.transcript ? s.transcript.empty : null, gate: s.transcript?.gate ?? null, turnScore: s.transcript?.turnScore ?? null, skipped: s.skipped, reason: s.skipped ? `skipped: ${s.skipped}` : s.transcript?.empty ? "empty transcript" : !s.transcript ? "no transcript_ready" : "never sent as a turn" };
    segmentsWithoutTurn.push(entry);
    if (s.skipped) continue;
    if (s.transcript?.empty) continue; // reported as an empty transcript below
    anomaly("segment_without_turn", s.id, s.recvT ?? s.transcript?.t, `segment_received ${s.file ?? ""} (${s.id}) at ${fmtT(s.recvT)} ${s.transcript ? `transcript "${clip(text, 60)}" gate=${s.transcript.gate}` : "has no transcript_ready"} but no turn_received/voice_send carried it`);
  }
  segmentsWithoutTurn.sort((a, b) => (a.recvT ?? 0) - (b.recvT ?? 0));
  for (const s of segments.values()) {
    if (s.transcript?.empty) anomaly("empty_transcript", s.id, s.transcript.t, `transcript_ready for ${s.id} (${s.file ?? "?"}) has empty text, gate_result=${s.transcript.gate}, turn_score=${s.transcript.turnScore}`);
    if (s.transcript?.gate === "error") anomaly("error_event", s.id, s.transcript.t, `transcript_ready gate_result=error for ${s.id}`);
  }

  // anomaly 4: speech open > 60 s
  const sStarts = by(EVENT_MAP.speechStart).filter((e) => e.mt !== null);
  const sEnds = by(EVENT_MAP.endOfVoice).filter((e) => e.mt !== null);
  for (const st of sStarts) {
    const end = sEnds.find((e) => e.mt >= st.mt);
    if (!end) { anomaly("long_speech", `speech@${fmtT(st.mt)}`, st.mt, `phone_speech_start at ${fmtT(st.mt)} with no phone_end_of_turn${callEndT !== null ? ` before call end (${fmtT(callEndT)})` : ""}`); }
    else if (end.mt - st.mt > THRESH.speechOpenMs) anomaly("long_speech", `speech@${fmtT(st.mt)}`, st.mt, `speech segment open ${end.mt - st.mt} ms (start ${fmtT(st.mt)}, end ${fmtT(end.mt)}) > ${THRESH.speechOpenMs} ms`);
  }

  // anomaly 5: error / fallback events
  for (const e of events) {
    if (!e.name || EVENT_MAP.dropped.test(e.name) || !EVENT_MAP.errorName.test(e.name)) continue;
    const detail = ["reason", "error", "phase", "state"].filter((k) => e[k] !== undefined && e[k] !== null).map((k) => `${k}=${typeof e[k] === "string" ? e[k] : JSON.stringify(e[k])}`).join(" ");
    anomaly("error_event", e.name, e.mt, `${e.src} event ${e.name} at ${fmtT(e.mt)}${detail ? " (" + detail + ")" : ""}`);
  }

  // anomaly: chime that should have played but failed (the event name alone does not match errorName)
  for (const e of by(EVENT_MAP.sentChime)) {
    if (e.played === true || !CHIME_FAILURES.test(String(e.skipped ?? ""))) continue;
    anomaly("error_event", e.turn ?? e.name, e.mt, `${e.src} voice_sent_chime failed at ${fmtT(e.mt)}: skipped=${e.skipped}${e.error ? " error=" + (typeof e.error === "string" ? e.error : JSON.stringify(e.error)) : ""}${e.path ? " path=" + e.path : ""}${e.route ? " route=" + e.route : ""}`);
  }

  // anomaly 8: dropped events
  for (const e of by(EVENT_MAP.dropped)) anomaly("dropped_events", e.name, e.mt, `call_debug_dropped count=${e.count ?? "?"} at ${fmtT(e.mt)}`);
  const seqsBySrc = {};
  for (const e of events) if (e.src !== "mac" && num(e.seq) !== null) (seqsBySrc[e.src] ??= []).push(e);
  for (const [src, list] of Object.entries(seqsBySrc)) {
    const set = new Set(list.map((e) => e.seq));
    const lo = Math.min(...set), hi = Math.max(...set);
    const missing = [];
    for (let n = lo; n <= hi; n++) if (!set.has(n)) missing.push(n);
    if (missing.length) {
      const next = list.filter((e) => e.seq > missing[0]).sort((a, b) => a.seq - b.seq)[0];
      anomaly("dropped_events", `${src} seq`, next?.mt ?? null, `${src} events have ${missing.length} missing seq number(s): ${missing.slice(0, 10).join(", ")}${missing.length > 10 ? ", ..." : ""} (range ${lo}..${hi})`);
    }
  }
  for (const m of malformed) anomaly("dropped_events", `events.jsonl:${m.line}`, null, `malformed line ${m.line}: ${m.snippet}`);

  anomalies.sort((a, b) => (a.t ?? Infinity) - (b.t ?? Infinity));
  return {
    dir,
    session,
    callStart: callStart ? { transport: callStart.transport ?? null, device: callStart.device ?? null, thread: callStart.thread ?? null, appVersion: callStart.app_version ?? null, build: callStart.build ?? null, t: callStart.mt } : null,
    eventCount: events.length,
    malformedCount: malformed.length,
    skewMs,
    skewSamples,
    skewBySrc,
    turns: out,
    segmentsWithoutTurn,
    anomalies,
  };
}

// ---------------------------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------------------------
function fmtT(ms) {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return "-";
  return new Date(ms).toISOString().slice(11, 23) + "Z";
}
function clip(s, n) { s = String(s ?? "").replace(/\s+/g, " "); return s.length > n ? s.slice(0, n - 1) + "..." : s; }
const ms = (v) => (v === null || v === undefined ? "-" : `${v} ms`);
const esc = (s) => String(s ?? "").replace(/\|/g, "\\|").replace(/\n/g, " ");

export function chimeLine(c) {
  if (!c.played) return `chime: skipped (${c.skipped})`;
  const bits = [];
  if (c.sinceSendMs !== null && c.sinceSendMs !== undefined) bits.push(`${c.sinceSendMs} ms after send`);
  if (c.sinceEndOfVoiceMs !== null && c.sinceEndOfVoiceMs !== undefined) bits.push(`${c.sinceEndOfVoiceMs} ms after end of voice`);
  return `chime: played via ${c.path ?? "?"}${bits.length ? ", " + bits.join(", ") : ""}${c.route ? ` [${c.route}]` : ""}`;
}

export function renderReport(r) {
  const L = [];
  const name = path.basename(r.dir ?? "session");
  L.push(`# Call debug report: ${name}`, "");
  const cs = r.callStart;
  if (cs) L.push(`- Call: transport=${cs.transport ?? "-"} device=${cs.device ?? "-"} thread=${cs.thread ?? "-"} app=${cs.appVersion ?? "-"} build=${cs.build ?? "-"}`);
  L.push(`- Events: ${r.eventCount} read, ${r.malformedCount} malformed line(s)`);
  const srcs = Object.entries(r.skewBySrc).map(([s, v]) => `${s}: ${v.offsetMs} ms (${v.samples} samples)`).join("; ");
  L.push(`- Clock skew (Mac minus phone, min observed): **${r.skewMs} ms** from ${r.skewSamples} sample(s)${srcs ? ` [${srcs}]` : ""}. All times below are on the Mac clock (UTC).`);
  L.push(`- Turns: ${r.turns.length}; segments without a turn: ${r.segmentsWithoutTurn.length}`, "");
  if (r.turns.length) {
    L.push("## Headline", "", "| Turn | Time to first sound | End of voice to mic reopened |", "|---|---|---|");
    for (const t of r.turns) L.push(`| ${t.index} | ${ms(t.timeToFirstSoundMs)} | ${ms(t.timeToMicMs)} |`);
    L.push("");
  }
  for (const t of r.turns) {
    L.push(`## Turn ${t.index}`, "");
    L.push(`- You said: ${t.transcriptText ? `"${esc(t.transcriptText)}"` : "-"}`);
    if (t.userText && t.userText !== t.transcriptText) L.push(`- Prompt sent: "${esc(clip(t.userText, 200))}"`);
    L.push(`- Reply: ${t.reply ? `"${esc(t.reply.text)}"` : "- (none)"}`);
    if (t.reply?.spoken) L.push(`- Spoken: "${esc(t.reply.spoken)}"`);
    L.push(`- Model: ${t.model ?? "-"}; gate: ${t.gate ?? "-"}; Smart Turn score: ${t.turnScore ?? "-"}`);
    const tm = t.timings;
    if (tm) L.push(`- Transcript stage timings: audio ${ms(tm.audioMs)}, decode ${ms(tm.decodeMs)}, silero ${ms(tm.sileroMs)}, parakeet ${ms(tm.parakeetMs)}, smart-turn ${ms(tm.smartTurnMs)}, total ${ms(tm.totalMs)}`);
    L.push(`- Audio: user [${t.audio.user.join(", ")}]; reply [${t.audio.reply.join(", ")}]`);
    if (t.chime) L.push(`- ${chimeLine(t.chime)}`);
    L.push(`- **Time to first sound: ${ms(t.timeToFirstSoundMs)}**; end of voice to mic reopened: ${ms(t.timeToMicMs)}`, "");
    L.push("| Stage | Mac time | +ms from previous | Total ms |", "|---|---|---|---|");
    for (const s of t.stages) L.push(`| ${s.label} | ${fmtT(s.t)} | ${s.deltaMs === null ? "-" : "+" + s.deltaMs} | ${s.totalMs === null ? "-" : s.totalMs} |`);
    L.push("");
  }
  L.push("## Segments without a turn", "");
  if (!r.segmentsWithoutTurn.length) L.push("None.", "");
  else {
    L.push("| Segment | File | Mac time | Gate | Text | Why |", "|---|---|---|---|---|---|");
    for (const s of r.segmentsWithoutTurn) L.push(`| ${s.id} | ${s.file ?? "-"} | ${fmtT(s.recvT)} | ${s.gate ?? "-"} | ${s.text ? `"${esc(s.text)}"` : "-"} | ${s.reason} |`);
    L.push("");
  }
  L.push("## Anomalies", "");
  if (!r.anomalies.length) L.push("None.", "");
  else {
    for (const a of r.anomalies) L.push(`- [${a.type}] ${a.ref} @ ${fmtT(a.t)}: ${a.evidence}`);
    L.push("");
  }
  L.push(`**Summary: ${r.anomalies.length} anomal${r.anomalies.length === 1 ? "y" : "ies"} in ${r.turns.length} turn(s).**`, "");
  return L.join("\n");
}

// ---------------------------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------------------------
export function defaultBase() {
  return process.env.CALL_DEBUG_DIR || path.join(os.homedir(), "Library", "Application Support", "com.freddai.desktop", "call-debug");
}

export function latestSession(base) {
  const dirs = fs.readdirSync(base, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort();
  return dirs.length ? path.join(base, dirs.at(-1)) : null;
}

export function main(argv) {
  const usage = "usage: node scripts/call-debug/analyze.mjs [<session dir> | --latest] [--base <call-debug dir>]";
  let dir = null, latest = false, base = null;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--latest") latest = true;
    else if (a === "--base") { base = argv[++i]; if (!base) { console.error(usage); return 2; } }
    else if (a.startsWith("--")) { console.error(`unknown option ${a}\n${usage}`); return 2; }
    else if (dir === null) dir = a;
    else { console.error(usage); return 2; }
  }
  if (!dir && !latest) { console.error(usage); return 2; }
  if (latest) {
    const b = base ?? defaultBase();
    if (!fs.existsSync(b)) { console.error(`no such call-debug dir: ${b}`); return 2; }
    dir = latestSession(b);
    if (!dir) { console.error(`no sessions in ${b}`); return 2; }
  }
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) { console.error(`not a session dir: ${dir}`); return 2; }
  const md = renderReport(analyzeSession(dir));
  process.stdout.write(md + "\n");
  try { fs.writeFileSync(path.join(dir, "report.md"), md); } catch (e) { console.error(`could not write report.md: ${e.message}`); }
  return 0;
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))) process.exit(main(process.argv.slice(2)));
