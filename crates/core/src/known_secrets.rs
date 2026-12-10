//! Transcript secrets for the Scout inbox modules. Freddai keeps one cached secret set (vault
//! credentials, the OpenRouter key and the service-connector credentials) in [`crate::vault`]; this
//! module re-exports it so there is exactly one cache to refresh and one set to redact.
pub use crate::vault::{known_secrets, redact_text, redact_value, refresh_known_secrets};
