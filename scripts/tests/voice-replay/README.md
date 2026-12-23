# Voice-call replay benchmark

Measures the voice-call pipeline from audio files instead of the microphone. Nothing is played aloud (`say -o` only).

- `gen.py [dir]` writes 16 kHz mono WAV fixtures + `manifest.json` (ground truth in ms) to `/tmp/freddai-voice-replay/fixtures`.
- `apps/native/src-tauri/src/voice/replay.rs` (`#[ignore]` test `voice_replay`) feeds each WAV through `Segmenter` in 20 ms chunks, then the per-segment steps (quiet gate, Silero, Smart Turn, STT, transcript gate), and records a timeline. It is a replica of the live worker's steps, not a call into it.
- `packages/app/src/desktop/voiceCall.replay.test.ts` replays that timeline into a real `VoiceCallController` with fake timers: A new policy, B Master Chief prefs, C legacy (no `turnComplete`), D Just Listen. Only D is asserted; the rest is measured.
- `run.sh` runs all three and prints `report.txt`; `report.json` has per-message detail. Env: `REPLAY_SILENCE_MS` (700), `REPLAY_ROOT` (model root; default is a shadow dir that symlinks the app's models read-only).
- The first release build can take minutes; later runs are fast.
