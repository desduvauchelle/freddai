//! The real macOS microphone authorization status. Silence from an input device is NOT proof of a
//! missing permission (a muted or misbehaving Bluetooth headset also delivers exact zeros), so every
//! "mic denied" decision consults this first.

use std::time::Duration;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MicAuth {
    NotDetermined,
    Restricted,
    Denied,
    Authorized,
    /// Not macOS, or an unrecognised raw value.
    Unknown,
}

impl MicAuth {
    pub fn as_str(self) -> &'static str {
        match self {
            MicAuth::NotDetermined => "not_determined",
            MicAuth::Restricted => "restricted",
            MicAuth::Denied => "denied",
            MicAuth::Authorized => "authorized",
            MicAuth::Unknown => "unknown",
        }
    }

    /// AVAuthorizationStatus raw value.
    pub fn from_raw(raw: i32) -> MicAuth {
        match raw {
            0 => MicAuth::NotDetermined,
            1 => MicAuth::Restricted,
            2 => MicAuth::Denied,
            3 => MicAuth::Authorized,
            _ => MicAuth::Unknown,
        }
    }
}

/// What a stretch of exact-zero input means, given the real authorization status.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SilenceCause {
    PermissionDenied,
    PermissionRestricted,
    /// Permission is granted: the device itself is sending silence.
    DeviceSilent,
    /// Status unavailable: keep the legacy "denied" wording, but the log says it was a guess.
    UnknownLegacyDenied,
}

pub fn classify_silence(auth: MicAuth) -> SilenceCause {
    match auth {
        MicAuth::Denied => SilenceCause::PermissionDenied,
        MicAuth::Restricted => SilenceCause::PermissionRestricted,
        MicAuth::Authorized => SilenceCause::DeviceSilent,
        // We should have asked before opening the mic; treat as a permission problem.
        MicAuth::NotDetermined => SilenceCause::PermissionDenied,
        MicAuth::Unknown => SilenceCause::UnknownLegacyDenied,
    }
}

#[cfg(target_os = "macos")]
mod sys {
    extern "C" {
        pub fn freddai_mic_auth_status() -> i32;
        pub fn freddai_mic_request_access_blocking(timeout_seconds: f64) -> i32;
    }
}

#[cfg(target_os = "macos")]
pub fn status() -> MicAuth {
    // SAFETY: plain C function from src/mic_permission.m, no arguments, returns an int.
    MicAuth::from_raw(unsafe { sys::freddai_mic_auth_status() })
}

#[cfg(not(target_os = "macos"))]
pub fn status() -> MicAuth {
    MicAuth::Unknown
}

/// Shows the system prompt when the status is undetermined and waits for the answer (the user must
/// click, so give it a generous timeout). Blocks the calling thread; never call it from the capture loop.
#[cfg(target_os = "macos")]
pub fn request_blocking(timeout: Duration) -> MicAuth {
    // SAFETY: plain C function from src/mic_permission.m; the completion handler it installs only signals a semaphore.
    MicAuth::from_raw(unsafe { sys::freddai_mic_request_access_blocking(timeout.as_secs_f64()) })
}

#[cfg(not(target_os = "macos"))]
pub fn request_blocking(_timeout: Duration) -> MicAuth {
    MicAuth::Unknown
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn denied_is_a_permission_problem() {
        assert_eq!(classify_silence(MicAuth::Denied), SilenceCause::PermissionDenied);
    }
    #[test]
    fn restricted_is_a_restriction() {
        assert_eq!(classify_silence(MicAuth::Restricted), SilenceCause::PermissionRestricted);
    }
    #[test]
    fn authorized_means_the_device_is_silent() {
        assert_eq!(classify_silence(MicAuth::Authorized), SilenceCause::DeviceSilent);
    }
    #[test]
    fn not_determined_counts_as_denied() {
        assert_eq!(classify_silence(MicAuth::NotDetermined), SilenceCause::PermissionDenied);
    }
    #[test]
    fn unknown_keeps_legacy_wording() {
        assert_eq!(classify_silence(MicAuth::Unknown), SilenceCause::UnknownLegacyDenied);
    }
    #[test]
    fn raw_values_map() {
        assert_eq!(MicAuth::from_raw(0), MicAuth::NotDetermined);
        assert_eq!(MicAuth::from_raw(1), MicAuth::Restricted);
        assert_eq!(MicAuth::from_raw(2), MicAuth::Denied);
        assert_eq!(MicAuth::from_raw(3), MicAuth::Authorized);
        assert_eq!(MicAuth::from_raw(9), MicAuth::Unknown);
        assert_eq!(MicAuth::Authorized.as_str(), "authorized");
    }
}
