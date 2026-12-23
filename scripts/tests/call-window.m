// clang -O2 -fobjc-arc scripts/tests/call-window.m -framework AppKit -framework Carbon -framework ScreenCaptureKit -o /tmp/fw-window-test && /tmp/fw-window-test
// Offline policy + encoding fixture. Does not enumerate, capture or save real windows.
#import "../../apps/native/src-tauri/src/call_window.m"
#include <assert.h>
int main(void) {
    @autoreleasepool {
        for (NSString *bundle in @[@"com.apple.Safari", @"com.google.Chrome", @"com.1password.1password",
             @"com.apple.Passwords", @"com.apple.Terminal", @"org.unknown", @"com.apple.mail", @""])
            assert(!allowed(bundle, @"Invoice"));
        assert(allowed(@"com.apple.TextEdit", @"Fixture.txt"));
        assert(allowed(@"com.freddai.desktop", @"Freddai"));
        for (NSString *title in @[@"", @"Private Browsing", @"Sign in", @"Keychain", @"Incognito", @".env.local"])
            assert(!allowed(@"com.apple.TextEdit", title));
        assert(!safeField(@"AXTextField", @"AXSecureTextField"));
        assert(!safeField(nil, nil));
        assert(!safeField(@"AXTextField", nil));
        assert(safeField(@"AXTextArea", nil));
        NSDictionary *a = @{@"id":@17, @"pid":@123, @"title":@"A"};
        assert(unchanged(a,a));
        assert(!unchanged(a,nil));
        for (NSString *key in a) {
            NSMutableDictionary *b = a.mutableCopy;
            b[key] = @"changed";
            assert(!unchanged(a,b));
        }
        NSBitmapImageRep *bitmap = [[NSBitmapImageRep alloc] initWithBitmapDataPlanes:nil pixelsWide:1920 pixelsHigh:1080
            bitsPerSample:8 samplesPerPixel:4 hasAlpha:YES isPlanar:NO colorSpaceName:NSDeviceRGBColorSpace bytesPerRow:0 bitsPerPixel:0];
        NSGraphicsContext.currentContext = [NSGraphicsContext graphicsContextWithBitmapImageRep:bitmap];
        [NSColor.whiteColor setFill];
        NSRectFill(NSMakeRect(0,0,1920,1080));
        for (int i = 0; i < 48; ++i) {
            [@"Synthetic text · Meeting notes   |   Product review  12:30   ·   Ticket 1234   ·   32 decisions remaining"
              drawAtPoint:NSMakePoint(16, i*22) withAttributes:@{NSFontAttributeName:[NSFont monospacedSystemFontOfSize:16 weight:NSFontWeightRegular]}];
        }
        CGImageRef image = bitmap.CGImage;
        double samples[51];
        for (int i=0; i<51; ++i) @autoreleasepool {
            double start = CFAbsoluteTimeGetCurrent();
            NSData *data = jpeg(image);
            NSString *s = [data base64EncodedStringWithOptions:0];
            samples[i] = (CFAbsoluteTimeGetCurrent()-start)*1000;
            assert(s.length && data.length <= 1200000);
            if (!i) {
                NSBitmapImageRep *decoded = [NSBitmapImageRep imageRepWithData:data];
                assert(decoded.pixelsWide == 1920 && decoded.pixelsHigh == 1080);
                printf("Policy checks passed. JPEG bytes=%lu, cold=%.2f ms\n", (unsigned long)data.length,samples[i]);
            }
        }
        for (int i=1;i<51;i++) for(int j=1;j<i;j++) if(samples[i]<samples[j]) {
            double tmp=samples[i]; samples[i]=samples[j]; samples[j]=tmp;
        }
        printf("50 synthetic frames JPEG + base64 p50=%.2f ms p95=%.2f ms\n",samples[25],samples[48]);
    }
}
