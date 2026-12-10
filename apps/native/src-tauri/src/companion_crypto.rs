//! Versioned authenticated envelopes. Keys are exchanged only over pinned local TLS.
use aes_gcm::{
    aead::{Aead, AeadCore, KeyInit, OsRng, Payload},
    Aes256Gcm, Nonce,
};
use rand::RngCore;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::io::{Read, Write};
use std::time::{SystemTime, UNIX_EPOCH};
pub const RESPONSE_ENCODING: &str = "deflate-v1";
const COMPRESSED_MAGIC: &[u8] = b"FREDDAI-DEFLATE-1\0";
const MAX_PLAINTEXT: usize = 64 * 1024 * 1024;
// Leave space for the JSON envelope, request ID and authentication tag.
pub const MAX_CIPHERTEXT: usize = 16 * 1024 * 1024 - 1024;
#[derive(Clone, Serialize, Deserialize)]
pub struct Envelope {
    pub nonce: String,
    pub ciphertext: String,
}
pub fn random() -> String {
    let mut bytes = [0u8; 32];
    rand::rngs::OsRng.fill_bytes(&mut bytes);
    hex::encode(bytes)
}
pub fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}
pub(crate) fn cipher(key: &str) -> Result<Aes256Gcm, String> {
    Aes256Gcm::new_from_slice(&hex::decode(key).map_err(|_| "Invalid device key")?)
        .map_err(|_| "Invalid device key".into())
}
pub fn seal(key: &str, context: &str, value: &Value) -> Result<Envelope, String> {
    let data = serde_json::to_vec(value).map_err(|e| e.to_string())?;
    seal_bytes(key, context, &data)
}
fn seal_bytes(key: &str, context: &str, data: &[u8]) -> Result<Envelope, String> {
    let c = cipher(key)?;
    let nonce = Aes256Gcm::generate_nonce(&mut OsRng);
    let encrypted = c
        .encrypt(
            &nonce,
            Payload {
                msg: &data,
                aad: context.as_bytes(),
            },
        )
        .map_err(|_| "Cannot encrypt message")?;
    Ok(Envelope {
        nonce: hex::encode(nonce),
        ciphertext: hex::encode(encrypted),
    })
}
/// Negotiated by the authenticated requester. Compression occurs before encryption;
/// the relay retains exactly the same opaque envelope and learns no plaintext.
pub fn seal_response(
    key: &str,
    context: &str,
    value: &Value,
    compressed: bool,
) -> Result<Envelope, String> {
    let data = serde_json::to_vec(value).map_err(|e| e.to_string())?;
    if data.len() > MAX_PLAINTEXT {
        return Err("Response too large".into());
    }
    let mut encoded = Vec::new();
    if compressed && data.len() > 64 * 1024 {
        encoded.extend_from_slice(COMPRESSED_MAGIC);
        let mut encoder = flate2::write::DeflateEncoder::new(encoded, flate2::Compression::fast());
        encoder
            .write_all(&data)
            .map_err(|_| "Cannot compress response")?;
        encoded = encoder.finish().map_err(|_| "Cannot compress response")?;
    }
    let bytes = if !encoded.is_empty() && encoded.len() < data.len() {
        &encoded[..]
    } else {
        &data[..]
    };
    if (bytes.len() + 16) * 2 > MAX_CIPHERTEXT {
        return Err("Response too large".into());
    }
    seal_bytes(key, context, bytes)
}
fn decode_plaintext(data: &[u8], limit: usize) -> Result<Value, String> {
    if let Some(compressed) = data.strip_prefix(COMPRESSED_MAGIC) {
        let mut decoder = flate2::read::DeflateDecoder::new(compressed);
        let mut plain = Vec::new();
        decoder
            .by_ref()
            .take(limit as u64 + 1)
            .read_to_end(&mut plain)
            .map_err(|_| "Invalid compressed message")?;
        if plain.len() > limit {
            return Err("Message too large".into());
        }
        if decoder.total_in() != compressed.len() as u64 {
            return Err("Invalid compressed message".into());
        }
        return serde_json::from_slice(&plain).map_err(|_| "Invalid message".into());
    }
    if data.len() > limit {
        return Err("Message too large".into());
    }
    serde_json::from_slice(data).map_err(|_| "Invalid message".into())
}
pub fn open(key: &str, context: &str, envelope: &Envelope) -> Result<Value, String> {
    if envelope.ciphertext.len() > 16 * 1024 * 1024 {
        return Err("Message too large".into());
    }
    let nonce = hex::decode(&envelope.nonce).map_err(|_| "Invalid envelope")?;
    if nonce.len() != 12 {
        return Err("Invalid nonce".into());
    }
    let data = hex::decode(&envelope.ciphertext).map_err(|_| "Invalid envelope")?;
    let data = cipher(key)?
        .decrypt(
            Nonce::from_slice(&nonce),
            Payload {
                msg: &data,
                aad: context.as_bytes(),
            },
        )
        .map_err(|_| "Message authentication failed")?;
    decode_plaintext(&data, MAX_PLAINTEXT)
}
/// Bound the wire body before JSON parsing or decryption, even without Content-Length.
pub fn read_bounded(reader: impl Read, limit: usize) -> Result<Vec<u8>, String> {
    let mut bytes = Vec::new();
    reader
        .take(limit as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| "Cannot read relay response")?;
    if bytes.len() > limit {
        return Err("Relay response too large".into());
    }
    Ok(bytes)
}
pub async fn read_relay_response(mut response: reqwest::Response) -> Result<Value, String> {
    const LIMIT: usize = 16 * 1024 * 1024;
    if response.content_length().is_some_and(|n| n > LIMIT as u64) {
        return Err("Relay response too large".into());
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|_| "Cannot read relay response")?
    {
        if chunk.len() > LIMIT - bytes.len() {
            return Err("Relay response too large".into());
        }
        bytes.extend_from_slice(&chunk);
    }
    serde_json::from_slice(&bytes).map_err(|_| "Invalid relay response".into())
}
pub fn relay_url(value: &str) -> Result<String, String> {
    let url = reqwest::Url::parse(value.trim()).map_err(|_| "Enter an HTTPS relay address")?;
    if url.scheme() != "https"
        || url.host_str().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
        || url.path() != "/"
    {
        return Err(
            "Relay must be an HTTPS origin without a path, credentials, query or fragment".into(),
        );
    }
    Ok(url.as_str().trim_end_matches('/').into())
}
#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn hostile_relay_bodies_are_bounded_before_parsing() {
        assert_eq!(read_bounded(&b"1234"[..], 4).unwrap(), b"1234");
        assert!(read_bounded(std::io::repeat(b'x'), 1024).is_err());
        // Exercise the async HTTP reader used on iOS, Android and Mac satellites,
        // with both declared and chunked oversized bodies.
        for chunked in [false, true] {
            let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
            let addr = listener.local_addr().unwrap();
            let sender = std::thread::spawn(move || {
                let (mut socket, _) = listener.accept().unwrap();
                socket
                    .set_write_timeout(Some(std::time::Duration::from_secs(5)))
                    .unwrap();
                let mut req = [0u8; 4096];
                let _ = socket.read(&mut req);
                if chunked {
                    let _=socket.write_all(b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n");
                    let chunk = vec![b'x'; 1024 * 1024];
                    for _ in 0..17 {
                        if socket
                            .write_all(b"100000\r\n")
                            .and_then(|_| socket.write_all(&chunk))
                            .and_then(|_| socket.write_all(b"\r\n"))
                            .is_err()
                        {
                            break;
                        }
                    }
                    let _ = socket.write_all(b"0\r\n\r\n");
                } else {
                    let _ = socket.write_all(
                        b"HTTP/1.1 200 OK\r\nContent-Length: 16777217\r\nConnection: close\r\n\r\n",
                    );
                }
            });
            let result = tauri::async_runtime::block_on(async {
                let response = reqwest::Client::new()
                    .get(format!("http://{addr}"))
                    .send()
                    .await
                    .unwrap();
                read_relay_response(response).await
            });
            assert_eq!(result.unwrap_err(), "Relay response too large");
            sender.join().unwrap();
        }
    }
    #[test]
    fn compressed_responses_are_negotiated_authenticated_and_bounded() {
        let key = random();
        let context = "response:synthetic:1";
        let value = json!({"result":"synthetic history ".repeat(20_000)});
        let compressed = seal_response(&key, context, &value, true).unwrap();
        let legacy = seal_response(&key, context, &value, false).unwrap();
        assert!(compressed.ciphertext.len() < legacy.ciphertext.len() / 10);
        assert_eq!(open(&key, context, &compressed).unwrap(), value);
        assert_eq!(open(&key, context, &legacy).unwrap(), value);
        assert!(open(&key, "response:other:1", &compressed).is_err());
        assert!(open(&random(), context, &compressed).is_err());
        // Legacy readers can still parse an unnegotiated response as plain JSON.
        let nonce = hex::decode(&legacy.nonce).unwrap();
        let plain = cipher(&key)
            .unwrap()
            .decrypt(
                Nonce::from_slice(&nonce),
                Payload {
                    msg: &hex::decode(&legacy.ciphertext).unwrap(),
                    aad: context.as_bytes(),
                },
            )
            .unwrap();
        assert_eq!(serde_json::from_slice::<Value>(&plain).unwrap(), value);
        let mut encoded = COMPRESSED_MAGIC.to_vec();
        let mut writer =
            flate2::write::DeflateEncoder::new(Vec::new(), flate2::Compression::fast());
        writer
            .write_all(&serde_json::to_vec(&value).unwrap())
            .unwrap();
        encoded.extend(writer.finish().unwrap());
        assert_eq!(
            decode_plaintext(&encoded, 1024).unwrap_err(),
            "Message too large"
        );
        encoded.extend_from_slice(b"trailing garbage");
        assert!(decode_plaintext(&encoded, MAX_PLAINTEXT).is_err());
        assert!(decode_plaintext(COMPRESSED_MAGIC, 1024).is_err());
    }
    #[test]
    fn oversized_legacy_response_fails_before_encrypting_for_transport() {
        let value = json!({"result":"x".repeat(9*1024*1024)});
        assert_eq!(
            seal_response(&random(), "response:test:1", &value, false)
                .err()
                .unwrap(),
            "Response too large"
        );
    }
    #[test]
    fn envelopes_authenticate_direction_device_and_content() {
        let k = random();
        let v = json!({"prompt":"synthetic"});
        let e = seal(&k, "request:device:1", &v).unwrap();
        assert_eq!(open(&k, "request:device:1", &e).unwrap(), v);
        assert_ne!(e.nonce, seal(&k, "request:device:1", &v).unwrap().nonce);
        assert!(open(&k, "response:device:1", &e).is_err());
        assert!(open(&random(), "request:device:1", &e).is_err());
        let mut broken = e.clone();
        broken.ciphertext.replace_range(..2, "ff");
        if broken.ciphertext == e.ciphertext {
            broken.ciphertext.replace_range(..2, "00");
        }
        assert!(open(&k, "request:device:1", &broken).is_err());
        assert!(open(
            &k,
            "request:device:1",
            &Envelope {
                nonce: "00".into(),
                ciphertext: e.ciphertext
            }
        )
        .is_err());
    }
    #[test]
    fn relay_configuration_requires_https_origin() {
        assert_eq!(
            relay_url("https://relay.example.com/").unwrap(),
            "https://relay.example.com"
        );
        for url in [
            "http://example.com",
            "https://user:pass@example.com",
            "https://example.com/path",
            "https://example.com/?secret=x",
        ] {
            assert!(relay_url(url).is_err());
        }
    }
}
