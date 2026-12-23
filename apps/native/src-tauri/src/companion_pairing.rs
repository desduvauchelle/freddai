//! Private, locked device registry shared by the GUI and detached listener.
use crate::companion_crypto::{now, random, relay_url};
use fs2::FileExt;
use rand::Rng;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    fs,
    io::Write,
    os::unix::fs::{OpenOptionsExt, PermissionsExt},
    path::Path,
    sync::{Condvar, Mutex},
    time::{Duration, Instant, SystemTime},
};
use subtle::ConstantTimeEq;
#[derive(Clone, Serialize, Deserialize)]
pub struct Device {
    pub id: String,
    pub name: String,
    pub key: String,
    pub mailbox: String,
    pub paired_at: u64,
    #[serde(default)]
    pub push: Option<PushRegistration>,
    /// CloudKit push registration (`cloud_push` composer op, state active). See docs/cloudkit-push.md.
    #[serde(default)]
    pub cloud_push: Option<CloudPushRegistration>,
    /// Last non-active `cloud_push` state the phone reported (for status); cleared when active.
    #[serde(default)]
    pub cloud_push_state: Option<String>,
}
/// The phone's CloudKit pair id: the notice records for this phone carry it.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct CloudPushRegistration {
    pub pair: String,
    pub updated_at: u64,
}
/// APNs registration sent by the phone (`push_token` composer op). See docs/companion-push.md.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct PushRegistration {
    pub platform: String,
    pub token: String,
    pub environment: String,
    pub updated_at: u64,
}
#[derive(Default, Serialize, Deserialize)]
struct Pairing {
    code: String,
    expires: u64,
    attempts: u8,
    pending: Option<Pending>,
}
#[derive(Serialize, Deserialize)]
struct Pending {
    id: String,
    name: String,
    claim: String,
    approved: Option<Device>,
}
#[derive(Default, Serialize, Deserialize)]
pub struct Registry {
    pub devices: Vec<Device>,
    pub relay: Option<String>,
    /// Opt-in: advertise this Mac's Tailscale address to phones (default off).
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub tailscale: bool,
    pairing: Option<Pairing>,
}
pub fn edit<T>(
    root: &Path,
    f: impl FnOnce(&mut Registry) -> Result<T, String>,
) -> Result<T, String> {
    let dir = root.join("companion");
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    fs::set_permissions(&dir, fs::Permissions::from_mode(0o700)).map_err(|e| e.to_string())?;
    let lock = fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .mode(0o600)
        .open(dir.join("devices.lock"))
        .map_err(|e| e.to_string())?;
    lock.lock_exclusive().map_err(|e| e.to_string())?;
    let path = dir.join("devices.json");
    let before = match fs::read(&path) {
        Ok(v) => Some(v),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
        Err(e) => return Err(e.to_string()),
    };
    let mut registry: Registry = match &before {
        Some(v) => serde_json::from_slice(v).map_err(|_| "Cannot read paired devices")?,
        None => Registry::default(),
    };
    // Persist failed-attempt counts even when the operation returns an error.
    let result = f(&mut registry);
    let bytes = serde_json::to_vec(&registry).map_err(|e| e.to_string())?;
    // Read-only callers leave the file untouched: no rewrite, no fsync, no wake-up for waiters.
    if before.as_deref() == Some(bytes.as_slice()) {
        return result;
    }
    let temp = dir.join(format!("devices-{}.tmp", random()));
    let mut file = fs::OpenOptions::new()
        .create_new(true)
        .write(true)
        .mode(0o600)
        .open(&temp)
        .map_err(|e| e.to_string())?;
    file.write_all(&bytes).map_err(|e| e.to_string())?;
    file.sync_all().map_err(|e| e.to_string())?;
    fs::rename(temp, path).map_err(|e| e.to_string())?;
    notify_change();
    result
}
/// Read-only snapshot of the registry: shared lock, never writes.
pub fn read(root: &Path) -> Result<Registry, String> {
    let dir = root.join("companion");
    let _lock = match fs::OpenOptions::new()
        .read(true)
        .open(dir.join("devices.lock"))
    {
        Ok(f) => {
            f.lock_shared().map_err(|e| e.to_string())?;
            Some(f)
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
        Err(e) => return Err(e.to_string()),
    };
    match fs::read(dir.join("devices.json")) {
        Ok(v) => serde_json::from_slice(&v).map_err(|_| "Cannot read paired devices".into()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Registry::default()),
        Err(e) => Err(e.to_string()),
    }
}
// In-process change signal bumped by every `edit` that changes devices.json.
static CHANGES: (Mutex<u64>, Condvar) = (Mutex::new(0), Condvar::new());
fn notify_change() {
    if let Ok(mut n) = CHANGES.0.lock() {
        *n += 1;
        CHANGES.1.notify_all();
    }
}
/// Count to pass to `wait_for_change`; take it BEFORE reading the registry so a change in between is not missed.
pub fn change_count() -> u64 {
    CHANGES.0.lock().map(|n| *n).unwrap_or(0)
}
fn file_stamp(root: &Path) -> Option<(SystemTime, u64)> {
    fs::metadata(root.join("companion/devices.json"))
        .ok()
        .and_then(|m| m.modified().ok().map(|t| (t, m.len())))
}
/// Park until the registry changes (in-process notify, or another process replacing devices.json,
/// noticed by a cheap stat every 5 s) or `timeout` passes. Returns the current change count.
pub fn wait_for_change(root: &Path, seen: u64, timeout: Duration) -> u64 {
    let deadline = Instant::now() + timeout;
    let stamp = file_stamp(root);
    let Ok(mut guard) = CHANGES.0.lock() else {
        std::thread::sleep(timeout);
        return seen;
    };
    loop {
        if *guard != seen {
            return *guard;
        }
        let left = deadline.saturating_duration_since(Instant::now());
        if left.is_zero() {
            return *guard;
        }
        guard = match CHANGES
            .1
            .wait_timeout(guard, left.min(Duration::from_secs(5)))
        {
            Ok((g, _)) => g,
            Err(_) => return seen,
        };
        if *guard == seen && file_stamp(root) != stamp {
            return *guard;
        }
    }
}
/// Provision on explicit Pair phone action, keeping existing Mac identities intact.
pub fn provision(root: &Path) -> Result<(), String> {
    use std::process::Command;
    let host = Command::new("/usr/sbin/scutil")
        .args(["--get", "LocalHostName"])
        .output()
        .map_err(|_| "Cannot read Mac network name")?;
    if !host.status.success() {
        return Err("Set your Mac’s local hostname in System Settings → Sharing".into());
    }
    let host = String::from_utf8_lossy(&host.stdout).trim().to_owned();
    if host.is_empty() || !host.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-') {
        return Err("Invalid Mac network name".into());
    }
    provision_for_host(root, &host)
}
fn provision_for_host(root: &Path, host: &str) -> Result<(), String> {
    use std::process::Command;
    let dir = root.join("companion");
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    fs::set_permissions(&dir, fs::Permissions::from_mode(0o700)).map_err(|e| e.to_string())?;
    let lock = fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .mode(0o600)
        .open(dir.join("provision.lock"))
        .map_err(|e| e.to_string())?;
    lock.lock_exclusive().map_err(|e| e.to_string())?;
    let host = format!("{host}.local");
    if !dir.join("server.crt").exists() {
        if dir.join("ca.key").exists() || dir.join("server.key").exists() {
            return Err(
                "Incomplete Mac identity. Restore your companion identity before pairing.".into(),
            );
        }
        let stage = dir.join(format!("identity-{}", random()));
        fs::create_dir(&stage).map_err(|e| e.to_string())?;
        fs::set_permissions(&stage, fs::Permissions::from_mode(0o700))
            .map_err(|e| e.to_string())?;
        let result = (|| -> Result<(), String> {
            fs::write(stage.join("ca.cnf"),"[req]\ndistinguished_name=dn\nx509_extensions=ext\nprompt=no\n[dn]\nCN=Freddai Companion Private CA\n[ext]\nbasicConstraints=critical,CA:TRUE\nkeyUsage=critical,keyCertSign,cRLSign\nsubjectKeyIdentifier=hash\nauthorityKeyIdentifier=keyid:always\n").map_err(|e|e.to_string())?;
            fs::write(stage.join("openssl.cnf"),format!("[req]\ndistinguished_name=dn\nprompt=no\n[dn]\nCN=Freddai Companion\n[ext]\nsubjectAltName=DNS:{host}\nbasicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\nsubjectKeyIdentifier=hash\nauthorityKeyIdentifier=keyid,issuer\n")).map_err(|e|e.to_string())?;
            for args in [
                vec![
                    "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "3650", "-config",
                    "ca.cnf", "-keyout", "ca.key", "-out", "ca.crt",
                ],
                vec![
                    "req",
                    "-new",
                    "-newkey",
                    "rsa:2048",
                    "-nodes",
                    "-config",
                    "openssl.cnf",
                    "-keyout",
                    "server.key",
                    "-out",
                    "server.csr",
                ],
                vec![
                    "x509",
                    "-req",
                    "-in",
                    "server.csr",
                    "-CA",
                    "ca.crt",
                    "-CAkey",
                    "ca.key",
                    "-CAcreateserial",
                    "-days",
                    "365",
                    "-extfile",
                    "openssl.cnf",
                    "-extensions",
                    "ext",
                    "-out",
                    "server.crt",
                ],
            ] {
                let out = Command::new("/usr/bin/openssl")
                    .args(args)
                    .current_dir(&stage)
                    .output()
                    .map_err(|_| "Cannot generate Mac connection certificate")?;
                if !out.status.success() {
                    return Err(format!(
                        "Cannot generate Mac connection certificate: {}",
                        String::from_utf8_lossy(&out.stderr).trim()
                    ));
                }
            }
            let ca = fs::read(stage.join("ca.crt")).map_err(|e| e.to_string())?;
            fs::OpenOptions::new()
                .append(true)
                .open(stage.join("server.crt"))
                .and_then(|mut f| f.write_all(&ca))
                .map_err(|e| e.to_string())?;
            for name in ["ca.key", "server.key"] {
                fs::set_permissions(stage.join(name), fs::Permissions::from_mode(0o600))
                    .map_err(|e| e.to_string())?;
            }
            for name in [
                "ca.cnf",
                "openssl.cnf",
                "ca.key",
                "ca.crt",
                "server.key",
                "server.crt",
            ] {
                fs::rename(stage.join(name), dir.join(name)).map_err(|e| e.to_string())?;
            }
            Ok(())
        })();
        let _ = fs::remove_dir_all(stage);
        result?;
    }
    let certificate =
        fs::read_to_string(dir.join("ca.crt")).map_err(|_| "Cannot read Mac public certificate")?;
    // Reuse the original endpoint for existing identities; a renamed Mac needs certificate renewal.
    let path = dir.join("iphone-provision.json");
    if !path.exists() {
        let value = json!({"endpoint":format!("https://{host}:49744"),"certificate":certificate});
        let mut file = fs::OpenOptions::new()
            .create_new(true)
            .write(true)
            .mode(0o600)
            .open(path)
            .map_err(|e| e.to_string())?;
        file.write_all(value.to_string().as_bytes())
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}
pub fn status(root: &Path) -> Result<Value, String> {
    edit(root, |r| {
        let pairing = r.pairing.as_ref().filter(|p| p.expires > now());
        Ok(
            json!({"setup":if pairing.is_some(){fs::read_to_string(root.join("companion/iphone-provision.json")).ok().and_then(|text|crate::companion_enrollment::Provision::parse(&text).ok()).and_then(|p|serde_json::to_string(&p).ok())}else{None},"code":pairing.map(|p|p.code.as_str()),"expires":pairing.map(|p|p.expires),
        "pending":pairing.and_then(|p|p.pending.as_ref()).filter(|p|p.approved.is_none()).map(|p|json!({"id":p.id,"name":p.name})),
        "devices":r.devices.iter().map(|d|json!({"id":d.id,"name":d.name,"pairedAt":d.paired_at,"push":d.push.is_some(),"cloudPush":d.cloud_push.is_some(),"cloudPushState":if d.cloud_push.is_some(){Some("active")}else{d.cloud_push_state.as_deref()}})).collect::<Vec<_>>(),"relay":r.relay,"tailscale":r.tailscale}),
        )
    })
}
pub fn control(root: &Path, action: &str, id: &str) -> Result<Value, String> {
    edit(root, |r| {
        match action {
            "begin" => {
                r.pairing = Some(Pairing {
                    code: format!("{:06}", rand::rngs::OsRng.gen_range(0..1_000_000)),
                    expires: now() + 180,
                    attempts: 0,
                    pending: None,
                })
            }
            "cancel" => r.pairing = None,
            "approve" => {
                let p = r
                    .pairing
                    .as_mut()
                    .filter(|p| p.expires > now())
                    .ok_or("Pairing expired")?;
                let pending = p
                    .pending
                    .as_mut()
                    .filter(|p| p.id == id && p.approved.is_none())
                    .ok_or("Pairing request unavailable")?;
                if r.devices.len() >= 16 {
                    return Err("Revoke a device before adding another".into());
                }
                let device = Device {
                    id: pending.id.clone(),
                    name: pending.name.clone(),
                    key: random(),
                    mailbox: random(),
                    paired_at: now(),
                    push: None,
                    cloud_push: None,
                    cloud_push_state: None,
                };
                r.devices.push(device.clone());
                pending.approved = Some(device);
                p.expires = now() + 60;
            }
            "revoke" => {
                r.devices.retain(|d| d.id != id);
                if r.pairing
                    .as_ref()
                    .and_then(|p| p.pending.as_ref())
                    .is_some_and(|p| p.id == id)
                {
                    r.pairing = None;
                }
            }
            "relay" => {
                r.relay = if id.trim().is_empty() {
                    None
                } else {
                    Some(relay_url(id)?)
                };
            }
            "tailscale" => {
                r.tailscale = match id {
                    "on" => true,
                    "off" => false,
                    _ => return Err("Tailscale setting must be on or off".into()),
                };
            }
            _ => return Err("Unknown device action".into()),
        }
        Ok(())
    })?;
    status(root)
}
pub fn request(root: &Path, value: &Value) -> Result<Value, String> {
    edit(root, |r| {
        let p = r
            .pairing
            .as_mut()
            .filter(|p| p.expires > now() && p.attempts < 5 && p.pending.is_none())
            .ok_or("Pairing unavailable. Display a new code on your Mac.")?;
        let code = value["code"].as_str().unwrap_or("");
        p.attempts += 1;
        if code.len() != 6 || !bool::from(code.as_bytes().ct_eq(p.code.as_bytes())) {
            return Err("Incorrect or expired code".into());
        }
        let claim = value["claim"]
            .as_str()
            .filter(|s| s.len() == 64 && hex::decode(s).is_ok())
            .ok_or("Invalid pairing request")?;
        let name = value["name"].as_str().unwrap_or("iPhone").trim();
        if name.is_empty() || name.len() > 80 || name.chars().any(char::is_control) {
            return Err("Invalid device name".into());
        }
        let id = random();
        p.pending = Some(Pending {
            id: id.clone(),
            name: name.into(),
            claim: claim.into(),
            approved: None,
        });
        Ok(json!({"id":id,"waiting":true}))
    })
}
pub fn claim(root: &Path, value: &Value) -> Result<Value, String> {
    edit(root, |r| {
        let p = r
            .pairing
            .as_ref()
            .filter(|p| p.expires > now())
            .ok_or("Pairing expired")?;
        let pending = p.pending.as_ref().ok_or("Pairing unavailable")?;
        let claim = value["claim"].as_str().unwrap_or("");
        if value["id"].as_str() != Some(&pending.id)
            || claim.len() != pending.claim.len()
            || !bool::from(claim.as_bytes().ct_eq(pending.claim.as_bytes()))
        {
            return Err("Pairing unavailable".into());
        }
        let Some(device) = pending.approved.as_ref() else {
            return Ok(json!({"waiting":true}));
        };
        let result = json!({"device":device,"relay":r.relay,"tailscale":crate::companion_tailscale::advertised(r.tailscale)});
        r.pairing = None;
        Ok(result)
    })
}
pub fn device(root: &Path, authorization: &str) -> Result<Option<Device>, String> {
    edit(root, |r| {
        Ok(r.devices
            .iter()
            .find(|d| {
                let expected = format!("Bearer {}", d.key);
                authorization.len() == expected.len()
                    && bool::from(authorization.as_bytes().ct_eq(expected.as_bytes()))
            })
            .cloned())
    })
}
#[cfg(test)]
mod tests {
    use super::*;
    fn root() -> std::path::PathBuf {
        std::env::temp_dir().join(format!("freddai-pair-test-{}", random()))
    }
    #[test]
    fn read_is_lock_shared_and_never_writes_and_no_op_edit_does_not_rewrite() {
        let root = root();
        assert!(read(&root).unwrap().devices.is_empty());
        assert!(
            !root.join("companion").exists(),
            "read must not create files"
        );
        edit(&root, |r| {
            r.relay = Some("https://relay.example".into());
            Ok(())
        })
        .unwrap();
        let path = root.join("companion/devices.json");
        let stamp = || {
            let m = fs::metadata(&path).unwrap();
            (
                std::os::unix::fs::MetadataExt::ino(&m),
                m.modified().unwrap(),
            )
        };
        let before = stamp();
        std::thread::sleep(Duration::from_millis(20));
        assert_eq!(
            read(&root).unwrap().relay.as_deref(),
            Some("https://relay.example")
        );
        edit(&root, |r| Ok(r.relay.clone())).unwrap();
        assert_eq!(
            before,
            stamp(),
            "read and read-only edit must not rewrite devices.json"
        );
        fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn wait_for_change_wakes_on_edit_and_on_timeout() {
        let root = root();
        let seen = change_count();
        let started = Instant::now();
        // The counter is process-global and other tests edit concurrently: only bound the time.
        wait_for_change(&root, seen, Duration::from_millis(150));
        assert!(started.elapsed() < Duration::from_secs(2));
        let seen = change_count();
        let writer = {
            let root = root.clone();
            std::thread::spawn(move || {
                std::thread::sleep(Duration::from_millis(100));
                edit(&root, |r| {
                    r.relay = Some("https://relay.example".into());
                    Ok(())
                })
                .unwrap();
            })
        };
        let started = Instant::now();
        let after = wait_for_change(&root, seen, Duration::from_secs(30));
        assert!(after != seen && started.elapsed() < Duration::from_secs(5));
        writer.join().unwrap();
        // A change made before the wait began (count already differs) returns immediately.
        assert!(wait_for_change(&root, seen, Duration::from_secs(30)) != seen);
        fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn pairing_requires_code_approval_and_private_claim_and_can_be_revoked() {
        let root = root();
        let s = control(&root, "begin", "").unwrap();
        let secret = random();
        let req = request(
            &root,
            &json!({"code":s["code"],"claim":secret,"name":"Test phone"}),
        )
        .unwrap();
        let claim_body = json!({"id":req["id"],"claim":secret});
        assert_eq!(claim(&root, &claim_body).unwrap()["waiting"], true);
        assert!(claim(&root, &json!({"id":req["id"],"claim":random()})).is_err());
        control(&root, "approve", req["id"].as_str().unwrap()).unwrap();
        assert!(request(&root, &json!({"code":s["code"],"claim":random()})).is_err());
        let grant = claim(&root, &claim_body).unwrap();
        assert!(claim(&root, &claim_body).is_err());
        let key = grant["device"]["key"].as_str().unwrap();
        assert!(device(&root, &format!("Bearer {key}")).unwrap().is_some());
        let status = status(&root).unwrap().to_string();
        assert!(!status.contains(key));
        control(&root, "revoke", req["id"].as_str().unwrap()).unwrap();
        assert!(device(&root, &format!("Bearer {key}")).unwrap().is_none());
        fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn fresh_mac_setup_contains_only_public_trust_and_preserves_identity() {
        let root = root();
        provision(&root).unwrap();
        let dir = root.join("companion");
        let key = fs::read(dir.join("server.key")).unwrap();
        provision(&root).unwrap();
        assert_eq!(key, fs::read(dir.join("server.key")).unwrap());
        assert!(status(&root).unwrap()["setup"].is_null());
        let value = control(&root, "begin", "").unwrap();
        let setup = value["setup"].as_str().unwrap();
        assert!(!setup.contains("PRIVATE KEY"));
        assert!(!setup.contains("mailbox"));
        let parsed = crate::companion_enrollment::Provision::parse(setup).unwrap();
        assert!(parsed.endpoint.starts_with("https://"));
        parsed.client().unwrap();
        let mut invalid: Value = serde_json::from_str(setup).unwrap();
        invalid["device"] = json!({"key":"unexpected"});
        assert!(crate::companion_enrollment::Provision::parse(&invalid.to_string()).is_err());
        fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn long_mac_hostname_keeps_its_full_tls_subject_alternative_name() {
        let root = root();
        let host = "a".repeat(63);
        provision_for_host(&root, &host).unwrap();
        let provision = fs::read_to_string(root.join("companion/iphone-provision.json")).unwrap();
        assert_eq!(
            serde_json::from_str::<Value>(&provision).unwrap()["endpoint"],
            format!("https://{host}.local:49744")
        );
        let certificate = std::process::Command::new("/usr/bin/openssl")
            .args(["x509", "-in"])
            .arg(root.join("companion/server.crt"))
            .args(["-noout", "-text"])
            .output()
            .unwrap();
        assert!(certificate.status.success());
        assert!(String::from_utf8_lossy(&certificate.stdout).contains(&format!("DNS:{host}.local")));
        fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn tailscale_reissue_keeps_ca_and_key_and_adds_ip_san() {
        let root = root();
        provision_for_host(&root, "testmac").unwrap();
        let dir = root.join("companion");
        let (ca_crt, ca_key, key) = (
            fs::read(dir.join("ca.crt")).unwrap(),
            fs::read(dir.join("ca.key")).unwrap(),
            fs::read(dir.join("server.key")).unwrap(),
        );
        let ip: std::net::Ipv4Addr = "100.122.13.118".parse().unwrap();
        assert!(!crate::companion_tailscale::cert_has_ip(&root, ip));
        assert!(crate::companion_tailscale::ensure_san(&root, ip).unwrap());
        assert!(
            !crate::companion_tailscale::ensure_san(&root, ip).unwrap(),
            "idempotent"
        );
        let (dns, ips) = crate::companion_tailscale::cert_sans(&dir.join("server.crt")).unwrap();
        assert_eq!(dns, vec!["testmac.local".to_string()]);
        assert_eq!(ips, vec![ip]);
        assert_eq!(ca_crt, fs::read(dir.join("ca.crt")).unwrap());
        assert_eq!(ca_key, fs::read(dir.join("ca.key")).unwrap());
        assert_eq!(key, fs::read(dir.join("server.key")).unwrap());
        assert!(!dir.join("ca.srl").exists());
        // The reissued leaf still verifies against the original CA (what the paired phone pins).
        let verify = std::process::Command::new("/usr/bin/openssl")
            .args(["verify", "-CAfile"])
            .arg(dir.join("ca.crt"))
            .arg(dir.join("server.crt"))
            .output()
            .unwrap();
        assert!(
            verify.status.success(),
            "{}",
            String::from_utf8_lossy(&verify.stderr)
        );
        // A changed Tailscale IP replaces the old tailnet address and keeps the DNS name.
        let next: std::net::Ipv4Addr = "100.99.1.2".parse().unwrap();
        assert!(crate::companion_tailscale::ensure_san(&root, next).unwrap());
        let (dns, ips) = crate::companion_tailscale::cert_sans(&dir.join("server.crt")).unwrap();
        assert_eq!((dns, ips), (vec!["testmac.local".to_string()], vec![next]));
        fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn tailscale_opt_in_defaults_off_and_round_trips() {
        let root = root();
        assert!(!read(&root).unwrap().tailscale);
        assert_eq!(status(&root).unwrap()["tailscale"], false);
        assert!(control(&root, "tailscale", "maybe").is_err());
        assert_eq!(
            control(&root, "tailscale", "on").unwrap()["tailscale"],
            true
        );
        assert!(read(&root).unwrap().tailscale);
        assert_eq!(
            control(&root, "tailscale", "off").unwrap()["tailscale"],
            false
        );
        assert!(!fs::read_to_string(root.join("companion/devices.json"))
            .unwrap()
            .contains("tailscale"));
        assert!(crate::companion_tailscale::advertised(false).is_none());
        fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn wrong_codes_expiry_and_cancellation_fail_closed() {
        let root = root();
        control(&root, "begin", "").unwrap();
        for _ in 0..5 {
            assert!(request(&root, &json!({"code":"wrong","claim":random()})).is_err());
        }
        let code = status(&root).unwrap()["code"].clone();
        assert!(request(&root, &json!({"code":code,"claim":random()})).is_err());
        control(&root, "begin", "").unwrap();
        edit(&root, |r| {
            r.pairing.as_mut().unwrap().expires = 0;
            Ok(())
        })
        .unwrap();
        assert!(request(&root, &json!({"code":"000000","claim":random()})).is_err());
        control(&root, "cancel", "").unwrap();
        assert!(status(&root).unwrap()["code"].is_null());
        fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn old_registry_without_push_still_loads() {
        let root = root();
        fs::create_dir_all(root.join("companion")).unwrap();
        fs::write(root.join("companion/devices.json"),r#"{"devices":[{"id":"d1","name":"Phone","key":"k","mailbox":"m","paired_at":7}],"relay":null}"#).unwrap();
        let devices = edit(&root, |r| Ok(r.devices.clone())).unwrap();
        assert_eq!(devices.len(), 1);
        assert_eq!(devices[0].push, None);
        assert_eq!(status(&root).unwrap()["devices"][0]["push"], false);
        fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn push_registration_round_trips_and_status_reports_it() {
        let root = root();
        let reg = PushRegistration {
            platform: "ios".into(),
            token: "ab12".into(),
            environment: "sandbox".into(),
            updated_at: 42,
        };
        edit(&root, |r| {
            r.devices.push(Device {
                id: "d1".into(),
                name: "Phone".into(),
                key: "k".into(),
                mailbox: "m".into(),
                paired_at: 1,
                push: Some(reg.clone()),
                cloud_push: None,
                cloud_push_state: None,
            });
            Ok(())
        })
        .unwrap();
        assert_eq!(
            edit(&root, |r| Ok(r.devices[0].push.clone())).unwrap(),
            Some(reg)
        );
        let status = status(&root).unwrap();
        assert_eq!(status["devices"][0]["push"], true);
        assert!(!status.to_string().contains("ab12"));
        fs::remove_dir_all(root).unwrap();
    }
}
