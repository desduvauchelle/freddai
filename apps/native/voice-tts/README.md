# voice-tts: warm local TTS sidecar

A long-running Python process holding Qwen3-TTS (`mlx-community/Qwen3-TTS-12Hz-0.6B-Base-8bit`, mlx-audio 0.6.9,
Apple Silicon) loaded and warm, cloning a reference voice and playing sentences through the default output device.
Closing its stdin makes it exit (that is how its ~2 GB is released).

## Layout
- `setup.sh <tts_dir>`: creates `<tts_dir>/venv` (uv + Python 3.12, else python3 3.10-3.13), installs `requirements.txt`,
  ensures the model is in the Hugging Face cache (the only step that uses the network). Idempotent. Prints `step: ...`
  lines, then `ok`; any failure is one `error: ...` line on stderr and a non-zero exit. Writes
  `<tts_dir>/venv/.freddai-setup-ok` containing the requirements+model hash.
- `server.py`: the sidecar. `<venv>/bin/python server.py --model <hf id> --ref-audio <wav> --ref-text-file <txt>
  [--streaming-interval 1.0] [--tee-dir <dir>] [--interval0 0.5] [--interval-rest 1.0] [--pauses clause=75,sentence=300,item=450,paragraph=500]`.
  Runs offline (HF_HUB_OFFLINE=1). `--seed-rtf X` is a test hook (pretend earlier chunks ran at RTF X so the gate engages).
- `test_server.py`: end-to-end protocol test against a real voice (plays audio aloud).
- Voices live in app data, not the repo: `<tts_dir>/voices/<id>/{reference.wav,reference.txt,voice.json}`.

## Protocol (newline-delimited JSON; stdout carries only protocol lines, logs go to stderr)
Commands (stdin):
- `{"op":"speak","utterance":ID,"seq":N,"text":"one chunk","join":"clause|sentence|paragraph|item","text_ts":EPOCH_MS}` queue a chunk (played in seq
  order per utterance). `join` (optional, default `sentence`, ignored for seq 0, anything else is a `bad_command` error) is the kind of
  boundary BEFORE this chunk; it sets the pause before it (clause 75 ms, sentence 300, item 450, paragraph 500). `text_ts` (optional,
  epoch ms) is when the text became speakable; it only feeds `text_to_audio_ms` in `played`.
- `{"op":"finish","utterance":ID}` no more sentences for this utterance
- `{"op":"synth","id":ID,"text":"...","path":"/abs/out.wav"}` render the whole text to a 24 kHz mono 16-bit WAV at `path`
  (written to `path.tmp`, then renamed) without touching the audio device; shares the single generation queue with
  `speak` in strict arrival order. Answered by `synth_done` or an `error` with `code":"synth_failed"` and `id`.
- `{"op":"stop"}` barge-in: silence now, abort generation, drop everything; every open utterance gets `end` `stopped`;
  every queued or in-flight synth request gets `synth_cancelled`
- `{"op":"shutdown"}` stop and exit 0. stdin EOF does the same, even mid-generation.

Events (stdout):
- `{"ev":"loading"}`, then `{"ev":"ready","load_ms","warmup_ms","rss_mb"}` (model loaded and a silent warm-up done)
- `{"ev":"start","utterance"}` first audio of an utterance begins playing
- `{"ev":"sentence","utterance","seq","chars","recv_ts","text_ts","queued_ms","ttfa_ms","gen_ms","audio_ms","rtf","trim_lead_ms","trim_tail_ms","text"}`
  generation of a chunk completed. `recv_ts`/`text_ts` epoch ms (`text_ts` null when not given); `queued_ms` = wait before generation
  started; `ttfa_ms` = from generation start to the first audio handed to the player (after lead trim and the gate); `audio_ms` = raw
  generated audio (before trimming); `rtf = gen_ms / audio_ms`.
- `{"ev":"played","utterance","seq","play_start_ts","play_end_ts","gap_before_ms","underrun","underrun_ms","trim_lead_ms","trim_tail_ms","text_to_audio_ms", ...}`
  emitted when the chunk's playback ends (so it follows the chunk's `sentence`), one per chunk that produced audio. Measured in the
  audio callback: `play_start_ts`/`play_end_ts` epoch ms when the first/last non-silent sample leaves the device (output latency
  included); `gap_before_ms` = silence actually output between the previous chunk's last sample and this chunk's first (null for the
  first chunk of an utterance; includes the join pause and any starvation); `underrun` / `underrun_ms` = the device ran dry inside this
  chunk (count of events / total ms); `trim_lead_ms`/`trim_tail_ms` = silence removed from the chunk edges; `text_to_audio_ms` =
  `play_start_ts - text_ts` (present when `text_ts` was given). It also repeats the `sentence` fields (`chars`, `queued_ms`, `ttfa_ms`,
  `gen_ms`, `audio_ms`, `rtf`, `recv_ts`, `text_ts`, `text`) plus `join` and `interval` (streaming interval used).
- `{"ev":"underrun","utterance","seq","gap_ms"}` playback starved in the middle of a chunk (after it, playback resumes only once 400 ms
  is buffered or the chunk is fully generated, never as a dribble)
- `{"ev":"behind","utterance","seq","rtf","delay_ms"}` generation is slower than playback (estimated `rtf` > 1) and the stay-ahead gate
  held the start of this chunk back; `delay_ms` is the audible extra silence it caused beyond the join pause and any audio still queued.
  Only sent when that is over 250 ms.
- `{"ev":"end","utterance","reason":"finished"|"stopped"}` once per utterance; `finish` with zero sentences gives `end` without `start`
- `{"ev":"synth_done","id","path","audio_ms","gen_ms","rtf","trim_lead_ms","trim_tail_ms"}` the wav at `path` is complete (edge silence trimmed to
  15 ms / 40 ms with 8 ms fades; no pause is added, the satellite inserts them; `audio_ms` is the trimmed length, `rtf` uses the raw length) (no `start`/`end` events for synth)
- `{"ev":"synth_cancelled","id"}` a synth request dropped by `stop` (never produces a file)
- `{"ev":"error","code","message","utterance","fatal"}` every failure. Fatal ones exit non-zero after emitting.
  Codes: `synth_failed` (non-fatal, carries `id`), `bad_json`, `bad_command`, `unknown_op`, `audio_device` (utterance ends `stopped`), `generation_failed`, `empty_audio`,
  fatal: `ref_audio_missing`, `ref_text_missing`, `ref_text_empty`, `model_load_failed`, `warmup_failed`, `sample_rate_mismatch`.

## Smoothness (defaults, all measured on an M5 Pro)
One warm worker generates about 4x faster than real time; a second parallel generation crashes MLX (threads) or doubles memory for +35 %
(processes), so generation stays serial. The model pads every chunk with about 220 ms leading and 210 ms trailing silence, so:
- each chunk is trimmed to 15 ms lead / 40 ms tail (10 ms frames, rms < 0.003 is silence) with 8 ms fades; pauses are then explicit (see `join`);
- the newest 150 ms of a chunk is held back so the true tail can be trimmed, but only while enough audio is already buffered ahead of the
  playhead; if the playhead would run dry it is released (it cannot be the tail of a chunk that is still streaming);
- streaming interval 0.5 s for the first chunk of an utterance, 1.0 s for later ones; playback of a chunk starts only once about 250 ms of audio (more
  when generation is slow) is ready, so a mostly silent first piece does not start the device on a few ms of speech;
- a running estimate of generation RTF (the worse of the EWMA and the worst of the last 3 chunks, and the current chunk's steady rate), times a
  1.5 safety factor so load spikes mid-chunk do not starve playback, drives the gate: if that RTF > 1, a chunk starts only when its buffered
  audio >= remaining audio x (RTF - 1), so the delay is a longer pause at the boundary, never mid-word.
  The first chunk of an utterance is gated only if earlier utterances in this process measured RTF > 1 (cold start plays at first audio).

Under load: generation slows down because the Metal GPU is shared (another GPU client such as a simulator or WebKit makes RTF 1.5-3; saturating
all CPU cores with busy loops does not), and thread QoS does not help; the gate is what keeps playback clean. stderr also gets one
`ev=gen_timing` line per chunk (wall / thread-CPU time inside `model.generate`, per-piece waits, system load) for diagnosing this.

## Timing log
Every `sentence` and `played` event is also one line on stderr (`ts=... ev=played utterance=... seq=... key=value`, `text` cut to 80 chars); the
Rust supervisor re-logs each as `ev=local_tts_chunk phase=sentence|played ...` in `~/Library/Logs/Freddai/native.log`.

Commands for an utterance that already ended are ignored (logged on stderr only), so late sentences after a barge-in are harmless.
`--tee-dir` writes what was sent to the device per utterance to `<dir>/<utterance>.wav` (24 kHz mono 16-bit), finalised before `end`.

## Run
```
./setup.sh "<app data>/voice/tts"
"<app data>/voice/tts/venv/bin/python" test_server.py \
  --voice-dir "<app data>/voice/tts/voices/<id>" --tee-dir /tmp/tts-proof
```
