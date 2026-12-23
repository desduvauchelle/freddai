#!/usr/bin/env bash
# LIVE probe: runs capture_call_window once against whatever is frontmost right now.
# Needs Screen Recording and Accessibility granted to the terminal running it. Not part of CI.
# Usage: call_window_live_probe.sh [--delay <seconds>] [--out <path.jpg>] [--build-only|--help]
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
src="$here/../../apps/native/src-tauri/src/call_window.m"
delay=0; out=""; build_only=0
while [ $# -gt 0 ]; do
  case "$1" in
    --delay) delay="$2"; shift 2 ;;
    --out) out="$2"; shift 2 ;;
    --build-only) build_only=1; shift ;;
    -h|--help) sed -n '2,5p' "$0"; exit 0 ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
done
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
cat > "$work/main.m" <<MAIN
#import "$src"
static const char *reason(int code) {
    switch (code) {
        case 0: return "captured"; case 1: return "screen_recording_denied"; case 2: return "accessibility_denied";
        case 3: return "macos_too_old"; case 5: return "skipped_unspecified"; case 6: return "changed_or_late";
        case 7: return "capture_failed"; case 10: return "session_unavailable"; case 11: return "secure_input";
        case 12: return "no_active_app"; case 13: return "app_not_supported"; case 14: return "untitled_window";
        case 15: return "sensitive_title"; case 16: return "window_not_shareable"; case 17: return "focus_unknown";
        case 18: return "not_standard_window"; case 19: return "protected_field"; case 20: return "no_window";
        default: return "unknown";
    }
}
int main(int argc, char **argv) {
    @autoreleasepool {
        double delay = argc > 1 ? atof(argv[1]) : 0;
        const char *out = argc > 2 ? argv[2] : "";
        if (delay > 0) [NSThread sleepForTimeInterval:delay];
        static unsigned char buffer[1200000];
        char app[256], name[256];
        size_t len = 0;
        double onset = NSDate.date.timeIntervalSince1970;
        int code = capture_call_window(onset, buffer, &len, app, sizeof app, name, sizeof name);
        printf("code=%d reason=%s app=%s bytes=%zu\n", code, reason(code), app[0] ? app : "none", code == 0 ? len : (size_t)0);
        if (code == 0 && out[0]) {
            [[NSData dataWithBytes:buffer length:len] writeToFile:@(out) atomically:YES];
        }
        return code == 0 ? 0 : 1;
    }
}
MAIN
clang -O1 -fobjc-arc -Wno-deprecated-declarations "$work/main.m" -o "$work/probe" \
  -framework AppKit -framework ScreenCaptureKit -framework Carbon -framework ApplicationServices
[ "$build_only" = 1 ] && { echo "probe builds"; exit 0; }
"$work/probe" "$delay" "$out"
