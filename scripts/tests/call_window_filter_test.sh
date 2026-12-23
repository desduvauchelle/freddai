#!/usr/bin/env bash
# Offline test of the window-sharing policy (bundle, title) -> reason code. No GUI, no capture, no permissions.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
src="$here/../../apps/native/src-tauri/src/call_window.m"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
cat > "$work/main.m" <<MAIN
#import "$src"
static int failures = 0;
static void expect(NSString *bundle, NSString *title, int want) {
    int got = call_window_filter(bundle, title);
    printf("%s  (%s, %s) -> %d (want %d)\n", got == want ? "PASS" : "FAIL",
           bundle ? bundle.UTF8String : "nil", title ? title.UTF8String : "nil", got, want);
    if (got != want) failures++;
}
int main(void) {
    @autoreleasepool {
        expect(@"com.apple.TextEdit", @"notes.txt", 0);
        expect(@"com.freddai.desktop", @"Freddai", 0);
        expect(@"com.google.Chrome", @"Docs", 13);
        expect(@"com.apple.Safari", @"x", 13);
        expect(@"com.apple.Terminal", @"zsh", 13);
        expect(@"com.1password.1password", @"x", 13);
        expect(nil, @"x", 13);
        expect(@"", @"x", 13);
        expect(@"com.apple.TextEdit", @"", 14);
        expect(@"com.apple.TextEdit", @"   ", 14);
        expect(@"com.apple.TextEdit", nil, 14);
        expect(@"com.apple.TextEdit", @"passwords.txt", 15);
        expect(@"com.apple.Preview", @"Login", 15);
        expect(@"com.microsoft.VSCode", @".env — proj", 15);
        expect(@"com.apple.TextEdit", @"My Secret plan", 15);
        expect(@"com.apple.finder", @"Private", 15);
        printf("%s (%d failure(s))\n", failures ? "FAILED" : "ALL PASSED", failures);
    }
    return failures ? 1 : 0;
}
MAIN
clang -O0 -fobjc-arc -Wno-deprecated-declarations "$work/main.m" -o "$work/test" \
  -framework AppKit -framework ScreenCaptureKit -framework Carbon -framework ApplicationServices
"$work/test"
