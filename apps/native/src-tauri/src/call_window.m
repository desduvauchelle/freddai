// One speech onset, one isolated window. Never enumerate pixels, wake a display or fall back to a display capture.
#import <AppKit/AppKit.h>
#import <Carbon/Carbon.h>
#import <ScreenCaptureKit/ScreenCaptureKit.h>

extern AXError _AXUIElementGetWindow(AXUIElementRef, CGWindowID *);

// Skip reasons. Rust maps these to messages and log names (call_window.rs); keep both in step.
// 0 allowed. 5 is only a defensive default. 6 changed/late and 7 capture failure are set in capture_call_window.
enum {
    kSkipSessionUnavailable = 10, kSkipSecureInput = 11, kSkipNoActiveApp = 12, kSkipAppNotSupported = 13,
    kSkipUntitledWindow = 14, kSkipSensitiveTitle = 15, kSkipWindowNotShareable = 16, kSkipFocusUnknown = 17,
    kSkipNotStandardWindow = 18, kSkipProtectedField = 19, kSkipNoWindow = 20,
};

// Pure policy over (bundle, title): 0 allowed, otherwise the reason. Same checks, same order as before.
// Browsers (private mode isn't reliably labelled), password managers, terminals,
// mail, messages, settings and unrecognised apps are all excluded by construction.
int call_window_filter(NSString *bundle, NSString *title) {
    if (![@[@"com.freddai.desktop", @"com.apple.TextEdit", @"com.apple.Preview",
            @"com.apple.finder", @"com.apple.iWork.Keynote", @"com.apple.iWork.Pages",
            @"com.apple.iWork.Numbers", @"com.microsoft.VSCode", @"com.apple.dt.Xcode"] containsObject:bundle]) return kSkipAppNotSupported;
    if (![title stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet].length) return kSkipUntitledWindow;
    for (NSString *term in @[@"private", @"incognito", @"password", @"authentication", @"keychain",
                             @"secure", @"secret", @"vault", @"login", @"sign in", @"passcode", @".env"])
        if ([title localizedCaseInsensitiveContainsString:term]) return kSkipSensitiveTitle;
    return 0;
}

static BOOL allowed(NSString *bundle, NSString *title) {
    return call_window_filter(bundle, title) == 0;
}

// Copies at most cap-1 bytes of UTF-8 (whole characters only) and always NUL-terminates.
static void copyOut(NSString *value, char *out, size_t cap) {
    if (!out || !cap) return;
    out[0] = 0;
    if (!value.length) return;
    NSUInteger used = 0;
    [value getBytes:out maxLength:cap - 1 usedLength:&used encoding:NSUTF8StringEncoding
            options:NSStringEncodingConversionAllowLossy range:NSMakeRange(0, value.length) remainingRange:NULL];
    out[used] = 0;
}

static id ax(AXUIElementRef element, CFStringRef key) {
    CFTypeRef result = NULL;
    if (!element || AXUIElementCopyAttributeValue(element, key, &result) != kAXErrorSuccess) return nil;
    return CFBridgingRelease(result);
}

static BOOL safeField(NSString *role, NSString *subrole) {
    return role.length && ![subrole isEqual:@"AXSecureTextField"] && ![role isEqual:@"AXSecureTextField"] &&
        !([role isEqual:@"AXTextField"] && !subrole.length);
}

static BOOL unchanged(NSDictionary *initial, NSDictionary *current) {
    return initial && current && [initial isEqual:current];
}

// why/bundle/name are diagnostics only (never a title). Every nil return sets *why; decisions are unchanged.
static NSDictionary *target(int *why, NSString **bundle, NSString **name) {
    int scratch = 0;
    if (!why) why = &scratch;
    *why = 5;
    NSRunningApplication *front = NSWorkspace.sharedWorkspace.frontmostApplication;
    if (bundle) *bundle = front.bundleIdentifier;
    if (name) *name = front.localizedName;
    NSDictionary *session = CFBridgingRelease(CGSessionCopyCurrentDictionary());
    if (![session[@"kCGSSessionOnConsoleKey"] boolValue] || [session[@"CGSSessionScreenIsLocked"] boolValue]
        || CGDisplayIsAsleep(CGMainDisplayID())) { *why = kSkipSessionUnavailable; return nil; }
    if (IsSecureEventInputEnabled()) { *why = kSkipSecureInput; return nil; }
    NSRunningApplication *app = NSWorkspace.sharedWorkspace.frontmostApplication;
    pid_t pid = app.processIdentifier;
    if (!app.bundleIdentifier || !app.active || pid <= 0) { *why = kSkipNoActiveApp; return nil; }
    NSArray *windows = CFBridgingRelease(CGWindowListCopyWindowInfo(kCGWindowListOptionOnScreenOnly |
                                                                    kCGWindowListExcludeDesktopElements, kCGNullWindowID));
    for (NSDictionary *w in windows) {
        if ([w[(id)kCGWindowLayer] intValue] != 0) continue;
        NSString *title = w[(id)kCGWindowName];
        NSNumber *wid = w[(id)kCGWindowNumber];
        BOOL shareable = [w[(id)kCGWindowOwnerPID] intValue] == pid && wid.unsignedIntValue &&
            [w[(id)kCGWindowSharingState] intValue];
        int policy = call_window_filter(app.bundleIdentifier, title);
        if (!shareable || policy) {
            // Same rejection set as before; only the label differs. An unsupported app is reported as such
            // even when the top window is not its own, since that is the actionable fact.
            *why = policy == kSkipAppNotSupported ? policy : !shareable ? kSkipWindowNotShareable : policy;
            return nil;
        }
        id owner = CFBridgingRelease(AXUIElementCreateApplication(pid));
        AXUIElementRef a = (__bridge AXUIElementRef)owner;
        AXUIElementSetMessagingTimeout(a, 0.12);
        id window = ax(a, kAXFocusedWindowAttribute);
        id field = ax(a, kAXFocusedUIElementAttribute);
        CGWindowID focused = 0;
        if (!window || !field || _AXUIElementGetWindow((__bridge AXUIElementRef)window, &focused) != kAXErrorSuccess ||
            focused != wid.unsignedIntValue) { *why = kSkipFocusUnknown; return nil; }
        if (![ax((__bridge AXUIElementRef)window, kAXSubroleAttribute) isEqual:@"AXStandardWindow"]) {
            *why = kSkipNotStandardWindow;
            return nil;
        }
        AXUIElementRef control = (__bridge AXUIElementRef)field;
        NSString *role = ax(control, kAXRoleAttribute), *subrole = ax(control, kAXSubroleAttribute);
        if (!safeField(role, subrole)) { *why = kSkipProtectedField; return nil; }
        if (!w[(id)kCGWindowBounds]) { *why = kSkipNoWindow; return nil; }
        *why = 0;
        return @{@"id":wid, @"pid":@(pid), @"title":title, @"app":app.bundleIdentifier, @"bounds":w[(id)kCGWindowBounds]};
    }
    *why = kSkipNoWindow;
    return nil;
}

static int permission(void) {
    if (@available(macOS 14, *)) {
        if (!CGPreflightScreenCaptureAccess()) return 1;
        if (!AXIsProcessTrusted()) return 2;
        return 0;
    }
    return 3;
}

// Stays visible when the user leaves Freddai.
void call_window_indicator(int enabled) {
    static NSStatusItem *item;
    if (enabled && !item) {
        item = [NSStatusBar.systemStatusBar statusItemWithLength:NSVariableStatusItemLength];
        item.button.title = @"▣ Freddai";
        item.button.toolTip = @"Window sharing on · one screenshot per spoken turn. Stop sharing in call controls.";
    } else if (!enabled && item) {
        [NSStatusBar.systemStatusBar removeStatusItem:item];
        item = nil;
    }
}

// Called on the main queue only after an explicit click.
int confirm_call_window(void) {
    NSAlert *alert = [NSAlert new];
    alert.messageText = @"Share active windows during this call?";
    alert.informativeText = @"When you start speaking, Freddai sends a screenshot of the front window to your selected AI provider with your words. This includes other supported apps, even when Freddai is in the background. Visible personal data may be included. The provider and its CLI may retain inputs. Freddai keeps no screenshot history. Browsers and unrecognised apps are excluded.";
    [alert addButtonWithTitle:@"Cancel"];
    [alert addButtonWithTitle:@"Share for this call"];
    if ([alert runModal] != NSAlertSecondButtonReturn) return 4;
    if (permission() == 1) CGRequestScreenCaptureAccess();
    if (permission() == 2) AXIsProcessTrustedWithOptions((__bridge CFDictionaryRef)@{(__bridge NSString *)kAXTrustedCheckOptionPrompt:@YES});
    return permission();
}

static NSData *jpeg(CGImageRef image) {
    NSBitmapImageRep *rep = [[NSBitmapImageRep alloc] initWithCGImage:image];
    for (NSNumber *quality in @[@0.85, @0.68]) {
        NSData *data = [rep representationUsingType:NSBitmapImageFileTypeJPEG properties:@{NSImageCompressionFactor:quality}];
        if (data.length && data.length <= 1200000) return data;
    }
    return nil;
}

// Worker only. Completion owns the image until the bounded wait finishes.
// app/name receive the frontmost app's bundle id and display name (empty when unknown) for logging and messages.
int capture_call_window(double onset, unsigned char *output, size_t *length,
                        char *app, size_t app_cap, char *name, size_t name_cap) {
    @autoreleasepool {
        copyOut(nil, app, app_cap);
        copyOut(nil, name, name_cap);
        if (@available(macOS 14, *)) {
            int status = permission();
            if (status) return status;
            double age = NSDate.date.timeIntervalSince1970 - onset;
            if (age < -0.05 || age > 0.25) return 6;
            int why = 5;
            NSString *frontBundle = nil, *frontName = nil;
            NSDictionary *initial = target(&why, &frontBundle, &frontName);
            copyOut(frontBundle, app, app_cap);
            copyOut(frontName, name, name_cap);
            if (!initial) return why ? why : 5;
            dispatch_semaphore_t done = dispatch_semaphore_create(0);
            __block NSData *result = nil;
            __block int failure = 7;
            [SCShareableContent getShareableContentExcludingDesktopWindows:YES onScreenWindowsOnly:YES
                completionHandler:^(SCShareableContent *content, NSError *error) {
                if (error) { dispatch_semaphore_signal(done); return; }
                for (SCWindow *window in content.windows) {
                    if (window.windowID != [initial[@"id"] unsignedIntValue] ||
                        window.owningApplication.processID != [initial[@"pid"] intValue]) continue;
                    if (!unchanged(initial, target(NULL, NULL, NULL)) || NSDate.date.timeIntervalSince1970 - onset > 0.65) break;
                    SCContentFilter *filter = [[SCContentFilter alloc] initWithDesktopIndependentWindow:window];
                    SCStreamConfiguration *config = [SCStreamConfiguration new];
                    CGSize size = window.frame.size;
                    if (MIN(size.width, size.height) < 64) break;
                    CGFloat scale = MIN(filter.pointPixelScale, 1920.0 / MAX(size.width, size.height));
                    config.width = round(size.width * scale);
                    config.height = round(size.height * scale);
                    config.showsCursor = NO;
                    config.ignoreShadowsSingleWindow = YES;
                    [SCScreenshotManager captureImageWithFilter:filter configuration:config completionHandler:^(CGImageRef image, NSError *err) {
                        if (!unchanged(initial, target(NULL, NULL, NULL)) || permission()) failure = 6;
                        else if (image && !err) result = jpeg(image);
                        dispatch_semaphore_signal(done);
                    }];
                    return;
                }
                failure = 6;
                dispatch_semaphore_signal(done);
            }];
            if (dispatch_semaphore_wait(done, dispatch_time(DISPATCH_TIME_NOW, 1500 * NSEC_PER_MSEC))) return 6;
            if (!result) return failure;
            [result getBytes:output length:result.length];
            *length = result.length;
            return 0;
        }
        return 3;
    }
}
