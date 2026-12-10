transcribe-rs 0.3.11 (MIT, https://github.com/cjpais/transcribe-rs), vendored with one change.

File: src/onnx/parakeet/mod.rs, `decode_sequence`.
Bug: Parakeet TDT models output vocabulary logits followed by a duration head (frames to skip). 0.3.11 and 0.3.12
ignored the duration head and advanced one frame only on a blank, so a decoded token was re-emitted up to
MAX_TOKENS_PER_STEP (10) times ("some some some ... some", "f f f f f"). The fix reads the duration head and
advances by the predicted number of frames, as NeMo's greedy TDT decoder does.
Measured in the app (49 clips, int8): parakeet-v3 natural-speech WER 8.2% -> 6.3%.
Drop this vendor copy and the [patch.crates-io] entry in the workspace Cargo.toml once upstream fixes it.
