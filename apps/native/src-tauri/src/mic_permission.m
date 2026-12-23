// Real macOS microphone authorization (AVCaptureDevice). Raw values: 0 notDetermined, 1 restricted, 2 denied, 3 authorized.
#import <AVFoundation/AVFoundation.h>

int freddai_mic_auth_status(void) {
    return (int)[AVCaptureDevice authorizationStatusForMediaType:AVMediaTypeAudio];
}

// Asks for access (shows the system prompt when undetermined) and waits for the answer. The completion
// handler runs on an arbitrary queue, so waiting on any thread (including main) does not deadlock it.
// Returns the status after the wait; if the wait times out the status is whatever it is then.
int freddai_mic_request_access_blocking(double timeout_seconds) {
    dispatch_semaphore_t done = dispatch_semaphore_create(0);
    [AVCaptureDevice requestAccessForMediaType:AVMediaTypeAudio completionHandler:^(BOOL granted) {
        (void)granted;
        dispatch_semaphore_signal(done);
    }];
    dispatch_semaphore_wait(done, dispatch_time(DISPATCH_TIME_NOW, (int64_t)(timeout_seconds * NSEC_PER_SEC)));
    return freddai_mic_auth_status();
}
