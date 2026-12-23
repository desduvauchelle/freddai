//! Mac → relay phone push (`POST /v1/push`). Contract: docs/companion-push.md.
//! The relay only learns the device token, the notification kind and an opaque thread id.
//! Every failure is returned to the caller (Err or `PushReport.failures`); nothing is swallowed.
use crate::{
    companion_cloudpush::{self as cloudpush, CloudWriter, Saved},
    companion_crypto as crypto, companion_pairing as pairing, companion_relay,
};
use serde::Serialize;
use serde_json::{json, Value};
use std::{path::Path, time::Duration};

const NO_ADMISSION: &str =
    "Phone push needs the relay admission credential (companion/relay-admission.json)";
const KINDS: [&str; 3] = ["threadDone", "threadFailed", "needsApproval"];

#[derive(Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PushReport {
    pub sent: u32,
    pub skipped: u32,
    pub failures: Vec<PushFailure>,
}
#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PushFailure {
    pub device: String,
    pub error: String,
}

/// One HTTP POST: returns the status and the (bounded) response body, or the transport error text.
trait Transport {
    fn post(&self, url: &str, bearer: &str, body: &Value) -> Result<(u16, Vec<u8>), String>;
}
struct Http(reqwest::blocking::Client);
impl Transport for Http {
    fn post(&self, url: &str, bearer: &str, body: &Value) -> Result<(u16, Vec<u8>), String> {
        let response = self
            .0
            .post(url)
            .bearer_auth(bearer)
            .json(body)
            .send()
            .map_err(|e| e.to_string())?;
        let status = response.status().as_u16();
        Ok((status, crypto::read_bounded(response, 16 * 1024)?))
    }
}

/// `event_id` dedupes the same event posted by several windows/hosts; absent = the current unix minute.
pub fn notify(
    root: &Path,
    kind: &str,
    thread: &str,
    event_id: Option<&str>,
) -> Result<PushReport, String> {
    validate(kind, thread)?;
    // A private thread never reaches a push: the Mac's own private threads must leave no trace outside the window, and a
    // phone-owned one is shown by its own device. Skipped loudly (named event), never silently.
    if is_private_thread(root, thread)? {
        eprintln!("ev=companion.push.skipped_private kind={kind} thread={thread}");
        return Ok(PushReport::default());
    }
    send(root, kind, Some(thread), event_id)
}

/// Whether the host says this thread is private (`reply_target`). A host from before private threads, or a thread it
/// no longer lists, is not private; any other failure is an error so a push is never sent on a guess.
fn is_private_thread(root: &Path, thread: &str) -> Result<bool, String> {
    match freddai_core::host::call(root, "reply_target", serde_json::json!({"thread":thread})) {
        Ok(target) => Ok(target["private"].as_bool() == Some(true)),
        Err(e) if e.contains("Unknown host command") || e == "Thread unavailable" => Ok(false),
        Err(e) => Err(format!("Could not check whether the thread is private: {e}")),
    }
}

/// Routine failures can occur before a conversation exists.
pub fn notify_routine(
    root: &Path,
    kind: &str,
    thread: Option<&str>,
    event_id: &str,
) -> Result<PushReport, String> {
    let settings = crate::notifications::load_settings(root)?;
    let enabled = match kind {
        "threadDone" => settings.phone_thread_done.unwrap_or(settings.thread_done),
        "threadFailed" => settings
            .phone_thread_failed
            .unwrap_or(settings.thread_failed),
        "needsApproval" => settings
            .phone_needs_approval
            .unwrap_or(settings.needs_approval),
        _ => return Err("Invalid routine notification kind".into()),
    };
    if !settings.phone_push || !enabled {
        return Ok(PushReport::default());
    }
    let report = send(root, kind, thread, Some(event_id))?;
    if report.sent == 0 && report.failures.is_empty() {
        return Err("No paired iPhone or iPad has registered for notifications".into());
    }
    Ok(report)
}

fn send(
    root: &Path,
    kind: &str,
    thread: Option<&str>,
    event_id: Option<&str>,
) -> Result<PushReport, String> {
    // Same timeouts and redirect policy as the relay admission worker.
    let client = reqwest::blocking::Client::builder()
        .connect_timeout(Duration::from_secs(5))
        .timeout(Duration::from_secs(10))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|e| format!("Cannot create relay client: {e}"))?;
    send_with(
        root,
        kind,
        thread,
        event_id,
        &Http(client),
        cloudpush::shared(),
    )
}

fn validate(kind: &str, thread: &str) -> Result<(), String> {
    if !KINDS.contains(&kind) {
        return Err("kind must be threadDone, threadFailed or needsApproval".into());
    }
    let length = thread.chars().count();
    if length == 0 || length > 128 {
        return Err("thread must be 1 to 128 characters".into());
    }
    Ok(())
}

#[cfg(test)]
fn notify_with(
    root: &Path,
    kind: &str,
    thread: &str,
    transport: &dyn Transport,
) -> Result<PushReport, String> {
    validate(kind, thread)?;
    send_with(
        root,
        kind,
        Some(thread),
        Some("evt"),
        transport,
        &cloudpush::testing::FakeCloud::default(),
    )
}

fn send_with(
    root: &Path,
    kind: &str,
    thread: Option<&str>,
    event_id: Option<&str>,
    transport: &dyn Transport,
    cloud: &dyn CloudWriter,
) -> Result<PushReport, String> {
    if let Some(thread) = thread {
        validate(kind, thread)?;
    }
    let event_id = match event_id {
        Some(e) if (1..=128).contains(&e.chars().count()) => e.to_string(),
        Some(_) => return Err("eventId must be 1 to 128 characters".into()),
        None => format!("minute-{}", crypto::now() / 60),
    };
    if !crate::notifications::load_settings(root)?.phone_push {
        return Err("Phone push is off in notification settings".into());
    }
    let (relay, devices) = pairing::edit(root, |r| Ok((r.relay.clone(), r.devices.clone())))?;
    // Relay credentials are only needed when some device actually goes through the relay.
    let needs_relay = devices
        .iter()
        .any(|d| d.cloud_push.is_none() && d.push.is_some());
    let relay_ctx = if needs_relay {
        let url = relay.ok_or(NO_ADMISSION)?;
        let admission = companion_relay::admission(root, &url)?.ok_or(NO_ADMISSION)?;
        Some((url, admission))
    } else {
        None
    };
    let mut report = PushReport::default();
    let mut created = vec![];
    let mut used_cloud = false;
    for device in devices {
        // One path per device, chosen by what the phone registered. No fallback between them.
        if let Some(reg) = device.cloud_push.as_ref() {
            used_cloud = true;
            let name = cloudpush::record_name(&reg.pair, kind, thread, &event_id);
            let outcome = cloud
                .available()
                .and_then(|_| cloud.ensure_zone())
                .and_then(|_| cloud.save_if_absent(&name, &reg.pair, kind, thread));
            match outcome {
                Ok(saved) => {
                    report.sent += 1;
                    if saved == Saved::Exists {
                        eprintln!(
                            "companion.cloudpush.duplicate device={} kind={kind} record={name}",
                            device.id
                        );
                    } else {
                        created.push(name.clone());
                    }
                    eprintln!(
                        "companion.cloudpush.sent device={} kind={kind} record={name}",
                        device.id
                    );
                }
                Err(error) => {
                    eprintln!(
                        "companion.cloudpush.failed device={} kind={kind} error={error:?}",
                        device.id
                    );
                    report.failures.push(PushFailure {
                        device: device.name.clone(),
                        error,
                    });
                }
            }
            continue;
        }
        let Some(push) = device.push.as_ref() else {
            report.skipped += 1;
            continue;
        };
        let (url, admission) = relay_ctx
            .as_ref()
            .expect("relay context exists when a device needs it");
        let body = json!({"platform":push.platform,"token":push.token,"environment":push.environment,"kind":kind,"thread":thread});
        let error = match transport.post(&format!("{url}/v1/push"), &admission.token, &body) {
            Ok((200, _)) => {
                report.sent += 1;
                continue;
            }
            Ok((410, _)) => {
                // Clear only the token we sent: the phone may have re-registered meanwhile.
                let cleared = pairing::edit(root, |r| {
                    if let Some(d) = r.devices.iter_mut().find(|d| {
                        d.id == device.id && d.push.as_ref().is_some_and(|p| p.token == push.token)
                    }) {
                        d.push = None;
                    }
                    Ok(())
                });
                match cleared {
                    Ok(()) => "token unregistered, phone must reconnect".to_string(),
                    Err(e) => format!(
                        "token unregistered, phone must reconnect (cannot clear stored token: {e})"
                    ),
                }
            }
            Ok((status, bytes)) => serde_json::from_slice::<Value>(&bytes)
                .ok()
                .and_then(|v| v["error"].as_str().map(str::to_owned))
                .unwrap_or_else(|| format!("relay {status}")),
            Err(e) => e,
        };
        eprintln!(
            "companion.push.failed device={} kind={kind} error={error:?}",
            device.id
        );
        report.failures.push(PushFailure {
            device: device.name.clone(),
            error,
        });
    }
    if used_cloud {
        cloudpush::track_and_prune(root, cloud, &created, crypto::now());
    }
    Ok(report)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{cell::RefCell, fs, os::unix::fs::PermissionsExt, path::PathBuf};

    struct Fake {
        reply: Result<(u16, Vec<u8>), String>,
        calls: RefCell<Vec<(String, String, Value)>>,
    }
    impl Fake {
        fn new(reply: Result<(u16, &str), &str>) -> Self {
            Self {
                reply: reply
                    .map(|(s, b)| (s, b.as_bytes().to_vec()))
                    .map_err(str::to_owned),
                calls: RefCell::new(vec![]),
            }
        }
    }
    impl Transport for Fake {
        fn post(&self, url: &str, bearer: &str, body: &Value) -> Result<(u16, Vec<u8>), String> {
            self.calls
                .borrow_mut()
                .push((url.into(), bearer.into(), body.clone()));
            self.reply.clone()
        }
    }
    const RELAY: &str = "https://relay.example";
    fn device(push: bool) -> pairing::Device {
        pairing::Device {
            id: crypto::random(),
            name: "Test phone".into(),
            key: crypto::random(),
            mailbox: crypto::random(),
            paired_at: 1,
            push: push.then(|| pairing::PushRegistration {
                platform: "ios".into(),
                token: "abcd".into(),
                environment: "sandbox".into(),
                updated_at: 1,
            }),
            cloud_push: None,
            cloud_push_state: None,
        }
    }
    fn cloud_device(pair: &str) -> pairing::Device {
        pairing::Device {
            push: None,
            cloud_push: Some(pairing::CloudPushRegistration {
                pair: pair.into(),
                updated_at: 1,
            }),
            ..device(false)
        }
    }
    /// Root with the given devices, an optional relay, and an optional admission credential. Returns the admission token.
    fn setup(devices: Vec<pairing::Device>, relay: bool, admission: bool) -> (PathBuf, String) {
        let root = std::env::temp_dir().join(format!("fr-push-{}", &crypto::random()[..12]));
        pairing::edit(&root, |r| {
            r.devices = devices;
            r.relay = relay.then(|| RELAY.into());
            Ok(())
        })
        .unwrap();
        let token = crypto::random();
        if admission {
            let path = root.join("companion/relay-admission.json");
            fs::write(&path, json!({"origin":RELAY,"token":token}).to_string()).unwrap();
            fs::set_permissions(&path, fs::Permissions::from_mode(0o600)).unwrap();
        }
        (root, token)
    }
    fn stored(root: &Path) -> Vec<Option<pairing::PushRegistration>> {
        pairing::edit(root, |r| {
            Ok(r.devices.iter().map(|d| d.push.clone()).collect())
        })
        .unwrap()
    }

    #[test]
    fn invalid_kind_or_thread_fails_before_any_network() {
        let (root, _) = setup(vec![device(true)], true, true);
        let fake = Fake::new(Ok((200, "{}")));
        assert!(notify_with(&root, "hello", "t", &fake)
            .unwrap_err()
            .contains("kind"));
        assert!(notify_with(&root, "threadDone", "", &fake)
            .unwrap_err()
            .contains("thread"));
        assert!(notify_with(&root, "threadDone", &"x".repeat(129), &fake)
            .unwrap_err()
            .contains("thread"));
        assert!(fake.calls.borrow().is_empty());
        fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn no_relay_configured_is_an_error() {
        let (root, _) = setup(vec![device(true)], false, false);
        let fake = Fake::new(Ok((200, "{}")));
        assert_eq!(
            notify_with(&root, "threadDone", "t", &fake).unwrap_err(),
            NO_ADMISSION
        );
        assert!(fake.calls.borrow().is_empty());
        fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn missing_admission_is_an_error() {
        let (root, _) = setup(vec![device(true)], true, false);
        let fake = Fake::new(Ok((200, "{}")));
        assert_eq!(
            notify_with(&root, "threadDone", "t", &fake).unwrap_err(),
            NO_ADMISSION
        );
        assert!(fake.calls.borrow().is_empty());
        fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn settings_off_is_an_error() {
        let (root, _) = setup(vec![device(true)], true, true);
        crate::notifications::save_settings(
            &root,
            &crate::notifications::NotificationSettings {
                phone_push: false,
                ..Default::default()
            },
        )
        .unwrap();
        let fake = Fake::new(Ok((200, "{}")));
        assert_eq!(
            notify_with(&root, "threadDone", "t", &fake).unwrap_err(),
            "Phone push is off in notification settings"
        );
        assert!(fake.calls.borrow().is_empty());
        fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn no_registered_devices_is_skipped_not_an_error() {
        let (root, _) = setup(vec![device(false), device(false)], true, true);
        let fake = Fake::new(Ok((200, "{}")));
        assert_eq!(
            notify_with(&root, "threadDone", "t", &fake).unwrap(),
            PushReport {
                sent: 0,
                skipped: 2,
                failures: vec![]
            }
        );
        assert!(fake.calls.borrow().is_empty());
        fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn accepted_push_is_sent_with_the_contract_body() {
        let (root, token) = setup(vec![device(true), device(false)], true, true);
        let fake = Fake::new(Ok((200, r#"{"ok":true,"apnsId":"x"}"#)));
        assert_eq!(
            notify_with(&root, "needsApproval", "thread-1", &fake).unwrap(),
            PushReport {
                sent: 1,
                skipped: 1,
                failures: vec![]
            }
        );
        let calls = fake.calls.borrow();
        assert_eq!(calls.len(), 1);
        assert_eq!(calls[0].0, "https://relay.example/v1/push");
        assert_eq!(calls[0].1, token);
        assert_eq!(
            calls[0].2,
            json!({"platform":"ios","token":"abcd","environment":"sandbox","kind":"needsApproval","thread":"thread-1"})
        );
        assert!(stored(&root)[0].is_some());
        fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn gone_token_is_cleared_and_reported() {
        let (root, _) = setup(vec![device(true)], true, true);
        let fake = Fake::new(Ok((410, r#"{"error":"unregistered"}"#)));
        let report = notify_with(&root, "threadDone", "t", &fake).unwrap();
        assert_eq!(
            report,
            PushReport {
                sent: 0,
                skipped: 0,
                failures: vec![PushFailure {
                    device: "Test phone".into(),
                    error: "token unregistered, phone must reconnect".into()
                }]
            }
        );
        assert_eq!(stored(&root), vec![None]);
        fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn relay_errors_and_network_errors_are_propagated() {
        let (root, _) = setup(vec![device(true)], true, true);
        let report = notify_with(
            &root,
            "threadFailed",
            "t",
            &Fake::new(Ok((503, r#"{"error":"Push not configured"}"#))),
        )
        .unwrap();
        assert_eq!(report.failures[0].error, "Push not configured");
        assert_eq!(report.sent, 0);
        let report = notify_with(
            &root,
            "threadFailed",
            "t",
            &Fake::new(Ok((502, "not json"))),
        )
        .unwrap();
        assert_eq!(report.failures[0].error, "relay 502");
        let report = notify_with(
            &root,
            "threadFailed",
            "t",
            &Fake::new(Err("connection refused")),
        )
        .unwrap();
        assert_eq!(report.failures[0].error, "connection refused");
        assert!(stored(&root)[0].is_some(), "only 410 clears the token");
        fs::remove_dir_all(root).unwrap();
    }
    use crate::companion_cloudpush::testing::FakeCloud;
    const PAIR: &str = "0123456789abcdef0123456789abcdef";
    fn run(
        root: &Path,
        transport: &Fake,
        cloud: &FakeCloud,
        event: Option<&str>,
    ) -> Result<PushReport, String> {
        send_with(root, "threadDone", Some("t1"), event, transport, cloud)
    }
    #[test]
    fn cloud_device_writes_to_cloudkit_and_never_touches_the_relay() {
        let (root, _) = setup(vec![cloud_device(PAIR)], false, false);
        let (fake, cloud) = (Fake::new(Ok((200, "{}"))), FakeCloud::default());
        let report = run(&root, &fake, &cloud, Some("e1")).unwrap();
        assert_eq!((report.sent, report.skipped, report.failures.len()), (1, 0, 0));
        assert!(fake.calls.borrow().is_empty(), "relay must not be called");
        let saved = cloud.saved.borrow();
        assert_eq!(saved.len(), 1);
        assert_eq!(saved[0].0, cloudpush::record_name(PAIR, "threadDone", Some("t1"), "e1"));
        assert_eq!(
            (saved[0].1.as_str(), saved[0].2.as_str(), saved[0].3.as_deref()),
            (PAIR, "threadDone", Some("t1"))
        );
        fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn relay_device_still_uses_the_relay_and_never_cloudkit() {
        let (root, _) = setup(vec![device(true)], true, true);
        let (fake, cloud) = (Fake::new(Ok((200, "{}"))), FakeCloud::default());
        assert_eq!(run(&root, &fake, &cloud, Some("e1")).unwrap().sent, 1);
        assert_eq!(fake.calls.borrow().len(), 1);
        assert!(cloud.saved.borrow().is_empty());
        assert_eq!(*cloud.zone_calls.borrow(), 0);
        fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn mixed_devices_each_use_their_own_path() {
        let (root, _) = setup(vec![cloud_device(PAIR), device(true), device(false)], true, true);
        let (fake, cloud) = (Fake::new(Ok((200, "{}"))), FakeCloud::default());
        let report = run(&root, &fake, &cloud, Some("e1")).unwrap();
        assert_eq!((report.sent, report.skipped), (2, 1));
        assert_eq!(fake.calls.borrow().len(), 1);
        assert_eq!(cloud.saved.borrow().len(), 1);
        fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn cloud_only_needs_no_relay_credentials() {
        let (root, _) = setup(vec![cloud_device(PAIR)], false, false);
        let (fake, cloud) = (Fake::new(Ok((200, "{}"))), FakeCloud::default());
        assert_eq!(run(&root, &fake, &cloud, Some("e1")).unwrap().sent, 1);
        fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn existing_record_counts_as_sent() {
        let (root, _) = setup(vec![cloud_device(PAIR)], false, false);
        let (fake, cloud) = (Fake::new(Ok((200, "{}"))), FakeCloud::default());
        assert_eq!(run(&root, &fake, &cloud, Some("e1")).unwrap().sent, 1);
        let second = run(&root, &fake, &cloud, Some("e1")).unwrap();
        assert_eq!((second.sent, second.failures.len()), (1, 0));
        assert_eq!(cloud.saved.borrow().len(), 1, "same event id dedupes");
        run(&root, &fake, &cloud, Some("e2")).unwrap();
        assert_eq!(cloud.saved.borrow().len(), 2);
        fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn cloudkit_error_is_a_loud_failure_with_no_relay_fallback() {
        // Device also has an APNs token and the relay is fully configured: still no relay call.
        let mut both = cloud_device(PAIR);
        both.push = device(true).push;
        let (root, _) = setup(vec![both], true, true);
        let (fake, cloud) = (
            Fake::new(Ok((200, "{}"))),
            FakeCloud {
                fail_save: Some("CloudKit error 9: not authenticated".into()),
                ..Default::default()
            },
        );
        let report = run(&root, &fake, &cloud, Some("e1")).unwrap();
        assert_eq!(report.sent, 0);
        assert_eq!(report.failures[0].error, "CloudKit error 9: not authenticated");
        assert!(fake.calls.borrow().is_empty());
        let unavailable = FakeCloud {
            unavailable: Some("iCloud is not signed in on this Mac".into()),
            ..Default::default()
        };
        let report = run(&root, &fake, &unavailable, Some("e1")).unwrap();
        assert_eq!(report.failures[0].error, "iCloud is not signed in on this Mac");
        assert!(fake.calls.borrow().is_empty());
        fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn missing_event_id_falls_back_to_the_unix_minute_and_bad_ones_are_rejected() {
        let (root, _) = setup(vec![cloud_device(PAIR)], false, false);
        let (fake, cloud) = (Fake::new(Ok((200, "{}"))), FakeCloud::default());
        run(&root, &fake, &cloud, None).unwrap();
        run(&root, &fake, &cloud, None).unwrap();
        assert_eq!(cloud.saved.borrow().len(), 1, "same minute dedupes");
        assert!(run(&root, &fake, &cloud, Some("")).is_err());
        assert!(run(&root, &fake, &cloud, Some(&"x".repeat(129))).is_err());
        fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn successful_cloud_post_prunes_old_records() {
        let (root, _) = setup(vec![cloud_device(PAIR)], false, false);
        let old = crypto::now() - cloudpush::RETENTION_SECS - 10;
        fs::write(
            root.join("companion/cloud-notices.json"),
            json!({"notices":[{"name":"notice-old","created_at":old}]}).to_string(),
        )
        .unwrap();
        let (fake, cloud) = (Fake::new(Ok((200, "{}"))), FakeCloud::default());
        run(&root, &fake, &cloud, Some("e1")).unwrap();
        assert_eq!(*cloud.deleted.borrow(), vec!["notice-old".to_string()]);
        fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn report_serializes_camel_case() {
        let v = serde_json::to_value(PushReport {
            sent: 1,
            skipped: 2,
            failures: vec![PushFailure {
                device: "d".into(),
                error: "e".into(),
            }],
        })
        .unwrap();
        assert_eq!(
            v,
            json!({"sent":1,"skipped":2,"failures":[{"device":"d","error":"e"}]})
        );
    }
}
