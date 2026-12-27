//! Finds a paired Mac by its `.local` name on Windows and Linux.
//!
//! Windows answers a `.local` lookup with whichever record reached it first and caches that: often only the Mac's
//! IPv6 link-local address, which Freddai does not listen on, or "no such host". Repeating the lookup returns the
//! cached answer for several seconds. So Freddai also asks the Mac itself over multicast DNS, on every network
//! adapter (Tailscale or Hyper-V is often the default one), and takes the first IPv4 address from either source.
//! A wrong answer cannot impersonate the Mac: the connection still requires the certificate from pairing.
use std::collections::HashMap;
use std::net::{IpAddr, Ipv4Addr, SocketAddr, ToSocketAddrs};
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tokio::net::UdpSocket;

const MDNS: (Ipv4Addr, u16) = (Ipv4Addr::new(224, 0, 0, 251), 5353);
/// Wi-Fi drops multicast packets regularly, so the question is repeated. Each wait ends early on an answer.
const WAITS_MS: [u64; 4] = [250, 350, 600, 800];
/// Requests open new connections often; ask the network at most this often per name.
const FRESH: Duration = Duration::from_secs(30);

static KNOWN: Mutex<Option<HashMap<String, (Vec<Ipv4Addr>, Instant)>>> = Mutex::new(None);

pub(crate) struct Resolver;
impl reqwest::dns::Resolve for Resolver {
    fn resolve(&self, name: reqwest::dns::Name) -> reqwest::dns::Resolving {
        let host = name.as_str().to_ascii_lowercase();
        Box::pin(async move {
            let found = resolve(&host).await?;
            Ok(Box::new(found.into_iter()) as reqwest::dns::Addrs)
        })
    }
}

async fn resolve(host: &str) -> std::io::Result<Vec<SocketAddr>> {
    if !host.trim_end_matches('.').ends_with(".local") {
        return Ok(tokio::net::lookup_host((host, 0)).await?.collect());
    }
    let known = KNOWN
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .as_ref()
        .and_then(|k| k.get(host).cloned());
    if let Some((found, at)) = &known {
        if at.elapsed() < FRESH {
            return Ok(sockets(found));
        }
    }
    let system = async {
        let all: std::io::Result<Vec<SocketAddr>> =
            tokio::net::lookup_host((host, 0)).await.map(Iterator::collect);
        all
    };
    let direct = ask(host);
    tokio::pin!(system, direct);
    let (mut system_answer, mut direct_done) = (None, false);
    let found = loop {
        tokio::select! {
            answer = &mut system, if system_answer.is_none() => {
                let v4 = answer.as_deref().map(ipv4).unwrap_or_default();
                system_answer = Some(answer);
                if !v4.is_empty() { break v4 }
            }
            answer = &mut direct, if !direct_done => {
                direct_done = true;
                if !answer.is_empty() { break answer }
            }
            else => break Vec::new(),
        }
    };
    if !found.is_empty() {
        KNOWN
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get_or_insert_default()
            .insert(host.into(), (found.clone(), Instant::now()));
        return Ok(sockets(&found));
    }
    eprintln!("companion.mdns.no_ipv4 host={host} last_known={}", known.is_some());
    match known {
        Some((found, _)) => Ok(sockets(&found)),
        None => system_answer
            .unwrap_or_else(|| Err(std::io::Error::other("the Mac did not answer on this network"))),
    }
}

fn sockets(found: &[Ipv4Addr]) -> Vec<SocketAddr> {
    found.iter().map(|ip| SocketAddr::from((*ip, 0))).collect()
}
fn ipv4(all: &[SocketAddr]) -> Vec<Ipv4Addr> {
    all.iter()
        .filter_map(|a| match a.ip() {
            IpAddr::V4(ip) => Some(ip),
            IpAddr::V6(_) => None,
        })
        .collect()
}

/// This computer's own IPv4 addresses, plus "any" for the default adapter. Windows lists them under its own name.
fn adapters() -> Vec<Ipv4Addr> {
    let mut found = std::env::var("COMPUTERNAME")
        .ok()
        .and_then(|name| (name, 0).to_socket_addrs().ok())
        .map(|all| ipv4(&all.collect::<Vec<_>>()))
        .unwrap_or_default();
    found.retain(|ip| !ip.is_loopback());
    found.push(Ipv4Addr::UNSPECIFIED);
    found.sort();
    found.dedup();
    found
}

async fn ask(host: &str) -> Vec<Ipv4Addr> {
    let adapters = tokio::task::spawn_blocking(adapters)
        .await
        .unwrap_or_else(|_| vec![Ipv4Addr::UNSPECIFIED]);
    let id: u16 = rand::random();
    let Some(question) = question(host, id) else {
        return Vec::new();
    };
    let mut asking = tokio::task::JoinSet::new();
    for adapter in adapters {
        let question = question.clone();
        asking.spawn(async move { ask_on(adapter, &question, id).await.unwrap_or_default() });
    }
    while let Some(answer) = asking.join_next().await {
        if let Ok(found) = answer {
            if !found.is_empty() {
                return found;
            }
        }
    }
    Vec::new()
}

async fn ask_on(adapter: Ipv4Addr, question: &[u8], id: u16) -> std::io::Result<Vec<Ipv4Addr>> {
    let socket = UdpSocket::bind((adapter, 0)).await?;
    if !adapter.is_unspecified() {
        socket2::SockRef::from(&socket).set_multicast_if_v4(&adapter)?;
    }
    let mut buffer = [0u8; 1500];
    for wait in WAITS_MS {
        socket.send_to(question, MDNS).await?;
        let until = tokio::time::Instant::now() + Duration::from_millis(wait);
        while let Ok(received) = tokio::time::timeout_at(until, socket.recv_from(&mut buffer)).await {
            // Windows reports an earlier send's ICMP error here; keep waiting for the answer.
            let Ok((size, _)) = received else { continue };
            let found = answer(&buffer[..size], id);
            if !found.is_empty() {
                return Ok(found);
            }
        }
    }
    Ok(Vec::new())
}

/// One DNS question for the name's IPv4 address, asking for a direct (unicast) reply.
fn question(host: &str, id: u16) -> Option<Vec<u8>> {
    let mut out = id.to_be_bytes().to_vec();
    out.extend([0, 0, 0, 1, 0, 0, 0, 0, 0, 0]);
    for label in host.trim_end_matches('.').split('.') {
        if label.is_empty() || label.len() > 63 {
            return None;
        }
        out.push(label.len() as u8);
        out.extend(label.as_bytes());
    }
    out.extend([0, 0, 1, 0x80, 1]);
    Some(out)
}

/// IPv4 addresses in a reply to question `id`. Malformed packets yield what was readable before the fault.
fn answer(packet: &[u8], id: u16) -> Vec<Ipv4Addr> {
    let mut found = Vec::new();
    read_answer(packet, id, &mut found);
    found
}
fn read_answer(packet: &[u8], id: u16, found: &mut Vec<Ipv4Addr>) -> Option<()> {
    let u16_at = |at: usize| Some(u16::from_be_bytes(packet.get(at..at + 2)?.try_into().ok()?));
    if u16_at(0)? != id || packet.get(2)? & 0x80 == 0 {
        return None;
    }
    let questions = u16_at(4)?;
    let records = u16_at(6)? as usize + u16_at(8)? as usize + u16_at(10)? as usize;
    let mut at = 12;
    for _ in 0..questions {
        at = skip_name(packet, at)? + 4;
    }
    for _ in 0..records {
        at = skip_name(packet, at)?;
        let (kind, size) = (u16_at(at)?, u16_at(at + 8)? as usize);
        let data = packet.get(at + 10..at + 10 + size)?;
        if let (1, Ok(ip)) = (kind, <[u8; 4]>::try_from(data)) {
            let ip = Ipv4Addr::from(ip);
            if !found.contains(&ip) {
                found.push(ip);
            }
        }
        at += 10 + size;
    }
    Some(())
}
fn skip_name(packet: &[u8], mut at: usize) -> Option<usize> {
    loop {
        match *packet.get(at)? {
            0 => return Some(at + 1),
            pointer if pointer & 0xc0 == 0xc0 => return Some(at + 2),
            label => at += 1 + label as usize,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn reply(id: u16) -> Vec<u8> {
        let mut p = question("my-mac.local", id).unwrap();
        p[2] = 0x84;
        p[7] = 1; // one answer
        p[11] = 1; // one additional
        p.extend([0xc0, 0x0c, 0, 1, 0, 1, 0, 0, 0, 10, 0, 4, 192, 168, 1, 20]);
        p.extend([0xc0, 0x0c, 0, 28, 0, 1, 0, 0, 0, 10, 0, 16]);
        p.extend([0xfe, 0x80, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1]);
        p
    }

    #[test]
    fn reads_only_the_ipv4_address_of_a_reply_to_our_question() {
        assert_eq!(answer(&reply(7), 7), [Ipv4Addr::new(192, 168, 1, 20)]);
        assert!(answer(&reply(7), 8).is_empty());
        assert!(answer(&question("my-mac.local", 7).unwrap(), 7).is_empty());
    }

    #[test]
    fn malformed_packets_never_panic() {
        let whole = reply(7);
        for end in 0..whole.len() {
            answer(&whole[..end], 7);
        }
        answer(&[0, 7, 0x84, 0, 0xff, 0xff, 0xff, 0xff, 0, 0, 0, 0, 0xff], 7);
        assert!(question("bad..local", 1).is_none());
    }

    #[test]
    fn link_local_ipv6_alone_is_not_an_answer() {
        assert!(ipv4(&["[fe80::1]:0".parse().unwrap()]).is_empty());
    }
}
