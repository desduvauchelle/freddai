//! Public Mac connection information. Never contains device credentials or private keys.
use serde::{Deserialize, Serialize};
#[derive(Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Provision {
    pub endpoint: String,
    pub certificate: String,
}
impl Provision {
    pub fn parse(text: &str) -> Result<Self, String> {
        if text.len() > 16384 {
            return Err("Mac setup is too long".into());
        }
        let value: Self = serde_json::from_str(text.trim())
            .map_err(|_| "Paste the complete Mac setup from Freddai settings")?;
        let url = reqwest::Url::parse(&value.endpoint).map_err(|_| "Invalid Mac address")?;
        if url.scheme() != "https"
            || url.host_str().is_none()
            || !url.username().is_empty()
            || url.password().is_some()
            || url.path() != "/"
            || url.query().is_some()
            || url.fragment().is_some()
        {
            return Err("Mac setup requires an HTTPS address without credentials or a path".into());
        }
        if !value.certificate.starts_with("-----BEGIN CERTIFICATE-----")
            || value.certificate.contains("PRIVATE KEY")
        {
            return Err("Mac setup must contain only a public certificate".into());
        }
        reqwest::Certificate::from_pem(value.certificate.as_bytes())
            .map_err(|_| "Invalid Mac certificate")?;
        Ok(Self {
            endpoint: value.endpoint.trim_end_matches('/').to_owned(),
            ..value
        })
    }
    pub fn client(&self) -> Result<reqwest::Client, String> {
        let cert = reqwest::Certificate::from_pem(self.certificate.as_bytes())
            .map_err(|_| "Invalid Mac certificate")?;
        let client = reqwest::Client::builder();
        #[cfg(not(any(target_os = "macos", target_os = "ios", target_os = "android")))]
        let client = client.dns_resolver(std::sync::Arc::new(crate::companion_mdns::Resolver));
        client
            .tls_built_in_root_certs(false)
            .add_root_certificate(cert)
            .connect_timeout(std::time::Duration::from_secs(3))
            .timeout(std::time::Duration::from_secs(8))
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .map_err(|_| "Cannot create Mac connection".into())
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    /// Local one-day test certificate with SAN IP:127.0.0.1. No pairing or device data.
    #[cfg(target_os = "macos")]
    #[test]
    #[ignore = "manual offline HTTPS replay using FREDDAI_LOOPBACK_CERT_DIR"]
    fn voice_https_replay() {
        use std::time::{Duration, Instant};
        use tiny_http::{Response, Server, SslConfig};
        let dir = std::path::PathBuf::from(std::env::var_os("FREDDAI_LOOPBACK_CERT_DIR").unwrap());
        let certificate = std::fs::read_to_string(dir.join("cert.pem")).unwrap();
        let server = Server::https(
            "127.0.0.1:0",
            SslConfig {
                certificate: certificate.as_bytes().to_vec(),
                private_key: std::fs::read(dir.join("key.pem")).unwrap(),
            },
        )
        .unwrap();
        let provision = Provision {
            endpoint: format!("https://{}", server.server_addr()),
            certificate,
        };
        let worker = std::thread::spawn(move || {
            let mut last = None;
            for _ in 0..40 {
                let mut req = server
                    .recv_timeout(Duration::from_secs(10))
                    .unwrap()
                    .unwrap();
                let peer = req.remote_addr().copied().unwrap();
                let reused = last == Some(peer);
                last = Some(peer);
                let mut bytes = Vec::new();
                req.as_reader().read_to_end(&mut bytes).unwrap();
                let v: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
                assert_eq!(v["options"]["steer"], true);
                req.respond(Response::from_string(
                    serde_json::json!({"reused":reused,"bytes":bytes.len()}).to_string(),
                ))
                .unwrap();
            }
        });
        tokio::runtime::Runtime::new().unwrap().block_on(async {
            let body = serde_json::json!({"thread":"fixture","requestId":"synthetic",
                "prompt":"continue <voice-call>fixture</voice-call>","options":{"steer":true}});
            for pair in 0..20 {
                let start = Instant::now();
                let client = provision.client().unwrap();
                let setup = start.elapsed().as_micros();
                for pass in ["cold","warm"] {
                    let start = Instant::now();
                    let request = client.post(format!("{}/v1/reply", provision.endpoint)).json(&body);
                    let encoded = start.elapsed().as_micros();
                    let response = request.send().await.unwrap();
                    let headers = start.elapsed().as_micros();
                    let v = response.json::<serde_json::Value>().await.unwrap();
                    let total = start.elapsed().as_micros();
                    eprintln!("https_bench pair={pair} pass={pass} setup_us={} json_us={encoded} headers_us={headers} total_us={total} reused={} bytes={}",
                        if pass == "cold" {setup} else {0}, v["reused"], v["bytes"]);
                }
            }
        });
        worker.join().unwrap();
    }

    #[test]
    fn enrollment_rejects_insecure_or_malformed_setup() {
        for endpoint in [
            "http://mac.local:49744",
            "https://user:pass@mac.local",
            "https://mac.local/path",
            "https://mac.local?x=1",
            "https://mac.local/#x",
        ] {
            assert!(Provision::parse(&serde_json::json!({"endpoint":endpoint,"certificate":"-----BEGIN CERTIFICATE-----"}).to_string()).is_err());
        }
        assert!(Provision::parse("{}").is_err());
        assert!(Provision::parse(&"x".repeat(16385)).is_err());
    }
}
