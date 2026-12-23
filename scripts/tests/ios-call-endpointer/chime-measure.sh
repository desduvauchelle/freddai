#!/bin/bash
# Writes the generated "sent" chime to a temp WAV (never plays it) and measures duration, peak and loudness with ffmpeg.
# Reference: normalised reply speech is about -16 LUFS integrated; the chime should sit roughly 12-15 dB below that over the sound itself.
set -euo pipefail
cd "$(dirname "$0")/../../.."
dir="$(mktemp -d)"
S=apps/native/src-tauri/plugins/native-shell/ios/Sources
# swiftc treats a file called main.swift as the entry point; ours is a script, so compile it as such.
cp scripts/tests/ios-call-endpointer/chime-wav.swift "$dir/main.swift"
swiftc -O $S/ChimeSynth.swift "$dir/main.swift" -o "$dir/chime-wav"
"$dir/chime-wav" "$dir/chime.wav"
echo "-- volumedetect (whole file incl. 0.5 s padding each side: mean is diluted, max_volume is the true peak)"
ffmpeg -hide_banner -nostats -i "$dir/chime.wav" -af volumedetect -f null - 2>&1 | grep -E "mean_volume|max_volume"
echo "-- ebur128 momentary maximum (400 ms window) and integrated"
ffmpeg -hide_banner -nostats -i "$dir/chime.wav" -af ebur128=peak=true -f null - 2>&1 | grep -A12 "Summary" | grep -E "I:|Peak:|LRA:" || true
echo "-- loudness of the sound itself: the 160 ms looped 8 times back-to-back (= a sustained tone with the chime's own envelope)"
ffmpeg -hide_banner -nostats -y -i "$dir/chime.wav" -af "atrim=start=0.5:end=0.66,asetpts=PTS-STARTPTS,aloop=loop=7:size=3840" "$dir/loop.wav" 2>/dev/null
ffmpeg -hide_banner -nostats -i "$dir/loop.wav" -af ebur128=peak=true -f null - 2>&1 | grep -A12 "Summary" | grep -E "I:|Peak:" || true
echo "wav: $dir/chime.wav"
