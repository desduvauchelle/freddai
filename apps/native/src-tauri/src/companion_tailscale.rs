//! Tailscale transport for the iPhone companion: the phone reaches the Mac's TLS listener directly over the
//! user's tailnet (`https://100.x.y.z:49744`), pinned to the same private CA as the LAN endpoint.
//! Pure validation compiles everywhere the phone runtime does; detection and certificate reissue are macOS only.
use std::net::Ipv4Addr;

pub const PORT: u16 = 49744;

/// 100.64.0.0/10 (carrier-grade NAT range Tailscale assigns from).
pub fn in_tailnet_range(ip: Ipv4Addr) -> bool {
    let o = ip.octets();
    o[0] == 100 && (64..=127).contains(&o[1])
}
/// Reads the first line of `tailscale ip -4` output and requires a tailnet address.
pub fn parse_ip(text: &str) -> Result<Ipv4Addr, String> {
    let line = text.lines().map(str::trim).find(|l| !l.is_empty());
    let ip: Ipv4Addr = line
        .ok_or("tailscale returned no IPv4 address")?
        .parse()
        .map_err(|_| "tailscale returned an invalid IPv4 address".to_string())?;
    if !in_tailnet_range(ip) {
        return Err(format!("{ip} is outside the Tailscale range 100.64.0.0/10"));
    }
    Ok(ip)
}
pub fn endpoint_for(ip: Ipv4Addr) -> String {
    format!("https://{ip}:{PORT}")
}
/// Accepts only `https://<100.64/10 IPv4>:49744` with no credentials, path, query or fragment.
pub fn validate_endpoint(value: &str) -> Result<String, String> {
    let bad = || "Tailscale address must be https://<100.64.0.0/10 address>:49744".to_string();
    let url = reqwest::Url::parse(value.trim()).map_err(|_| bad())?;
    let ip: Ipv4Addr = url
        .host_str()
        .and_then(|h| h.parse().ok())
        .ok_or_else(bad)?;
    if url.scheme() != "https"
        || !in_tailnet_range(ip)
        || url.port() != Some(PORT)
        || !url.username().is_empty()
        || url.password().is_some()
        || url.path() != "/"
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err(bad());
    }
    Ok(endpoint_for(ip))
}

#[cfg(target_os = "macos")]
pub use mac::*;
#[cfg(target_os = "macos")]
mod mac {
    use super::*;
    use fs2::FileExt;
    use std::{
        fs,
        io::{Read, Write},
        os::unix::fs::{OpenOptionsExt, PermissionsExt},
        path::{Path, PathBuf},
        process::{Command, Stdio},
        sync::Mutex,
        time::{Duration, Instant},
    };

    const CLI: [&str; 2] = [
        "/usr/local/bin/tailscale",
        "/Applications/Tailscale.app/Contents/MacOS/Tailscale",
    ];
    /// Ok(None): Tailscale is not installed (a normal state). Err: installed but no usable IPv4.
    pub type Detected = Result<Option<Ipv4Addr>, String>;

    fn run_ip(bin: &Path) -> Result<Ipv4Addr, String> {
        let mut child = Command::new(bin)
            .args(["ip", "-4"])
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|e| format!("cannot run tailscale: {e}"))?;
        let started = Instant::now();
        let status = loop {
            match child.try_wait() {
                Ok(Some(s)) => break s,
                Ok(None) if started.elapsed() > Duration::from_secs(3) => {
                    let _ = child.kill();
                    let _ = child.wait();
                    return Err("tailscale ip -4 timed out after 3s".into());
                }
                Ok(None) => std::thread::sleep(Duration::from_millis(25)),
                Err(e) => return Err(format!("tailscale wait failed: {e}")),
            }
        };
        let (mut out, mut err) = (String::new(), String::new());
        if let Some(mut s) = child.stdout.take() {
            let _ = s.read_to_string(&mut out);
        }
        if let Some(mut s) = child.stderr.take() {
            let _ = s.read_to_string(&mut err);
        }
        if !status.success() {
            return Err(format!("tailscale ip -4 failed: {}", err.trim()));
        }
        parse_ip(&out)
    }
    pub fn detect_ip() -> Detected {
        let Some(bin) = CLI.iter().map(PathBuf::from).find(|p| p.exists()) else {
            return Ok(None);
        };
        run_ip(&bin).map(Some)
    }
    static CACHE: Mutex<Option<(Instant, Detected)>> = Mutex::new(None);
    /// `detect_ip` cached for 30 s so per-response advertising never spawns a process each time.
    pub fn cached_ip() -> Detected {
        let mut cache = CACHE.lock().unwrap_or_else(|e| e.into_inner());
        if let Some((at, value)) = cache.as_ref() {
            if at.elapsed() < Duration::from_secs(30) {
                return value.clone();
            }
        }
        let value = detect_ip();
        *cache = Some((Instant::now(), value.clone()));
        value
    }

    static LOADED: Mutex<Option<Ipv4Addr>> = Mutex::new(None);
    fn loaded() -> Option<Ipv4Addr> {
        *LOADED.lock().unwrap_or_else(|e| e.into_inner())
    }
    fn set_loaded(ip: Option<Ipv4Addr>) {
        *LOADED.lock().unwrap_or_else(|e| e.into_inner()) = ip;
    }
    /// The endpoint to tell phones about: only when enabled and the running listener's certificate covers the current IP.
    pub fn advertised(enabled: bool) -> Option<String> {
        if !enabled {
            return None;
        }
        match cached_ip() {
            Ok(Some(ip)) if loaded() == Some(ip) => Some(endpoint_for(ip)),
            _ => None,
        }
    }

    /// (DNS names, IPv4 addresses) from the certificate's subjectAltName.
    pub fn cert_sans(cert: &Path) -> Result<(Vec<String>, Vec<Ipv4Addr>), String> {
        let out = Command::new("/usr/bin/openssl")
            .args(["x509", "-noout", "-text", "-in"])
            .arg(cert)
            .output()
            .map_err(|e| format!("cannot run openssl: {e}"))?;
        if !out.status.success() {
            return Err(format!(
                "cannot read server certificate: {}",
                String::from_utf8_lossy(&out.stderr).trim()
            ));
        }
        let text = String::from_utf8_lossy(&out.stdout);
        let mut lines = text.lines();
        let (mut dns, mut ips) = (Vec::new(), Vec::new());
        while let Some(line) = lines.next() {
            if line.contains("Subject Alternative Name") {
                for part in lines.next().unwrap_or("").split(',') {
                    let part = part.trim();
                    if let Some(d) = part.strip_prefix("DNS:") {
                        dns.push(d.to_string());
                    } else if let Some(i) = part.strip_prefix("IP Address:") {
                        if let Ok(ip) = i.trim().parse() {
                            ips.push(ip);
                        }
                    }
                }
            }
        }
        Ok((dns, ips))
    }
    pub fn cert_has_ip(root: &Path, ip: Ipv4Addr) -> bool {
        cert_sans(&root.join("companion/server.crt")).is_ok_and(|(_, ips)| ips.contains(&ip))
    }

    /// Makes `server.crt` list `IP:<ip>` (plus its existing DNS names), re-signing the existing server key with
    /// the existing CA. The CA and server key are never modified. Returns true when the certificate was replaced.
    pub fn ensure_san(root: &Path, ip: Ipv4Addr) -> Result<bool, String> {
        let dir = root.join("companion");
        let lock = fs::OpenOptions::new()
            .create(true)
            .truncate(false)
            .read(true)
            .write(true)
            .mode(0o600)
            .open(dir.join("provision.lock"))
            .map_err(|e| e.to_string())?;
        lock.lock_exclusive().map_err(|e| e.to_string())?;
        let (dns, mut ips) = cert_sans(&dir.join("server.crt"))?;
        if ips.contains(&ip) {
            return Ok(false);
        }
        for name in ["ca.crt", "ca.key", "server.key"] {
            if !dir.join(name).exists() {
                return Err(format!("missing companion identity file {name}"));
            }
        }
        if dns.is_empty() {
            return Err("server certificate has no DNS name to keep".into());
        }
        ips.retain(|i| !in_tailnet_range(*i));
        ips.push(ip);
        let san: Vec<String> = dns
            .iter()
            .map(|d| format!("DNS:{d}"))
            .chain(ips.iter().map(|i| format!("IP:{i}")))
            .collect();
        let stage = dir.join(format!("reissue-{}", crate::companion_crypto::random()));
        fs::create_dir(&stage).map_err(|e| e.to_string())?;
        fs::set_permissions(&stage, fs::Permissions::from_mode(0o700))
            .map_err(|e| e.to_string())?;
        let result = (|| -> Result<(), String> {
            fs::write(
                stage.join("openssl.cnf"),
                format!(
                    "[req]\ndistinguished_name=dn\nprompt=no\n[dn]\nCN=Freddai Companion\n[ext]\nsubjectAltName={}\nbasicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\nsubjectKeyIdentifier=hash\nauthorityKeyIdentifier=keyid,issuer\n",
                    san.join(",")
                ),
            )
            .map_err(|e| e.to_string())?;
            let (key, ca_crt, ca_key) = (
                dir.join("server.key"),
                dir.join("ca.crt"),
                dir.join("ca.key"),
            );
            let steps: [Vec<std::ffi::OsString>; 2] = [
                vec![
                    "req".into(),
                    "-new".into(),
                    "-config".into(),
                    "openssl.cnf".into(),
                    "-key".into(),
                    key.into(),
                    "-out".into(),
                    "server.csr".into(),
                ],
                vec![
                    "x509".into(),
                    "-req".into(),
                    "-in".into(),
                    "server.csr".into(),
                    "-CA".into(),
                    ca_crt.into(),
                    "-CAkey".into(),
                    ca_key.into(),
                    "-CAserial".into(),
                    "ca.srl".into(),
                    "-CAcreateserial".into(),
                    "-days".into(),
                    "365".into(),
                    "-extfile".into(),
                    "openssl.cnf".into(),
                    "-extensions".into(),
                    "ext".into(),
                    "-out".into(),
                    "server.crt".into(),
                ],
            ];
            for args in steps {
                let out = Command::new("/usr/bin/openssl")
                    .args(args)
                    .current_dir(&stage)
                    .output()
                    .map_err(|e| format!("cannot run openssl: {e}"))?;
                if !out.status.success() {
                    return Err(format!(
                        "cannot reissue server certificate: {}",
                        String::from_utf8_lossy(&out.stderr).trim()
                    ));
                }
            }
            let ca = fs::read(dir.join("ca.crt")).map_err(|e| e.to_string())?;
            fs::OpenOptions::new()
                .append(true)
                .open(stage.join("server.crt"))
                .and_then(|mut f| f.write_all(&ca))
                .map_err(|e| e.to_string())?;
            fs::rename(stage.join("server.crt"), dir.join("server.crt")).map_err(|e| e.to_string())
        })();
        let _ = fs::remove_dir_all(&stage);
        result?;
        eprintln!("companion.tailscale.cert_reissued ip={ip}");
        Ok(true)
    }

    fn log_unavailable(reason: &str) {
        eprintln!("companion.tailscale.unavailable reason={reason:?}");
    }
    /// Called by the listener before it loads `server.crt`: reissues the certificate for the current Tailscale IP when enabled.
    pub fn prepare(root: &Path) {
        set_loaded(None);
        if !crate::companion_pairing::read(root).is_ok_and(|r| r.tailscale) {
            return;
        }
        match cached_ip() {
            Ok(Some(ip)) => {
                if let Err(e) = ensure_san(root, ip) {
                    return log_unavailable(&format!("certificate reissue failed: {e}"));
                }
                if cert_has_ip(root, ip) {
                    set_loaded(Some(ip));
                    eprintln!("companion.tailscale.ready ip={ip}");
                }
            }
            Ok(None) => log_unavailable("tailscale is not installed"),
            Err(e) => log_unavailable(&e),
        }
    }
    /// Background check (every 30 s): follows Tailscale IP changes. When the on-disk certificate covers an IP the
    /// running listener did not load, the process exits cleanly and the supervisor restarts it with the new certificate.
    pub fn watch(root: PathBuf) {
        std::thread::spawn(move || {
            let mut last_reason = String::new();
            loop {
                std::thread::sleep(Duration::from_secs(30));
                if !crate::companion_pairing::read(&root).is_ok_and(|r| r.tailscale) {
                    last_reason.clear();
                    continue;
                }
                let problem = match detect_ip() {
                    Ok(Some(ip)) => {
                        *CACHE.lock().unwrap_or_else(|e| e.into_inner()) =
                            Some((Instant::now(), Ok(Some(ip))));
                        match ensure_san(&root, ip) {
                            Ok(_) if cert_has_ip(&root, ip) && loaded() != Some(ip) => {
                                eprintln!(
                                    "companion.tailscale.restart reason=\"listener certificate lacks {ip}\""
                                );
                                std::process::exit(0);
                            }
                            Ok(_) => None,
                            Err(e) => Some(format!("certificate reissue failed: {e}")),
                        }
                    }
                    Ok(None) => Some("tailscale is not installed".to_string()),
                    Err(e) => Some(e),
                };
                match problem {
                    Some(p) if p != last_reason => {
                        log_unavailable(&p);
                        last_reason = p;
                    }
                    Some(_) => {}
                    None => last_reason.clear(),
                }
            }
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cidr_range_is_100_64_through_100_127() {
        for (ip, ok) in [
            ("100.64.0.0", true),
            ("100.122.13.118", true),
            ("100.127.255.255", true),
            ("100.63.255.255", false),
            ("100.128.0.0", false),
            ("10.0.0.1", false),
            ("192.168.1.2", false),
        ] {
            assert_eq!(in_tailnet_range(ip.parse().unwrap()), ok, "{ip}");
        }
    }
    #[test]
    fn parse_ip_takes_first_line_and_rejects_outside_range() {
        assert_eq!(
            parse_ip("100.122.13.118\n").unwrap().to_string(),
            "100.122.13.118"
        );
        assert_eq!(
            parse_ip("\n100.64.1.1\n100.64.1.2").unwrap().to_string(),
            "100.64.1.1"
        );
        for bad in ["", "  \n", "fd7a::1", "192.168.0.4", "100.200.0.1", "nope"] {
            assert!(parse_ip(bad).is_err(), "{bad:?}");
        }
    }
    #[test]
    fn endpoint_validation_is_strict() {
        assert_eq!(
            validate_endpoint("https://100.122.13.118:49744").unwrap(),
            "https://100.122.13.118:49744"
        );
        assert_eq!(
            validate_endpoint(" https://100.122.13.118:49744/ ").unwrap(),
            "https://100.122.13.118:49744"
        );
        for bad in [
            "http://100.122.13.118:49744",
            "https://100.122.13.118",
            "https://100.122.13.118:443",
            "https://192.168.1.5:49744",
            "https://mac.local:49744",
            "https://user:pw@100.122.13.118:49744",
            "https://100.122.13.118:49744/x",
            "https://100.122.13.118:49744/?a=1",
            "https://100.122.13.118:49744/#f",
            "https://[fd7a::1]:49744",
            "",
        ] {
            assert!(validate_endpoint(bad).is_err(), "{bad}");
        }
    }
}
