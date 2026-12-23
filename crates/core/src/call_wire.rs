//! Local Codex pipe boundaries only. No frames, prompt text or identifiers in the trace.
use std::{
    io::{self, BufRead, BufReader, Read, Write},
    time::Instant,
};

#[derive(Clone, Copy)]
pub(crate) struct Line {
    observed: Instant,
    ready: Instant,
}

// Like BufRead::lines, but distinguish seeing a nonempty buffer from having a
// complete line. A single OS read may contain several lines.
pub(crate) fn lines(
    reader: impl Read,
    timed: bool,
    mut send: impl FnMut(String, Option<Line>) -> bool,
) {
    let mut reader = BufReader::new(reader);
    loop {
        let observed = if timed {
            match reader.fill_buf() {
                Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
                Err(_) | Ok([]) => break,
                Ok(_) => Some(Instant::now()),
            }
        } else {
            None
        };
        let mut text = String::new();
        match reader.read_line(&mut text) {
            Ok(0) | Err(_) => break,
            Ok(_) => {}
        }
        let stamp = observed.map(|observed| Line {
            observed,
            ready: Instant::now(),
        });
        if text.ends_with('\n') {
            text.pop();
            if text.ends_with('\r') {
                text.pop();
            }
        }
        if !send(text, stamp) {
            break;
        }
    }
}

pub(crate) struct Turn {
    sent: Instant,
    first: Option<Line>,
    bytes: usize,
    serialize_us: u128,
    flush_us: u128,
}

impl Turn {
    pub(crate) fn send(w: &mut impl Write, v: &serde_json::Value) -> Result<Self, String> {
        let start = Instant::now();
        let wire = format!("{v}\n");
        let encoded = Instant::now();
        w.write_all(wire.as_bytes())
            .and_then(|_| w.flush())
            .map_err(|e| e.to_string())?;
        let sent = Instant::now();
        Ok(Self {
            sent,
            first: None,
            bytes: wire.len(),
            serialize_us: encoded.duration_since(start).as_micros(),
            flush_us: sent.duration_since(encoded).as_micros(),
        })
    }

    pub(crate) fn observe(&mut self, line: Line) {
        if line.observed >= self.sent {
            self.first.get_or_insert(line);
        }
    }

    pub(crate) fn finish(self, line: Line, dequeued: Instant, bytes: usize) {
        let us = |t: Instant| t.saturating_duration_since(self.sent).as_micros();
        let first = self.first.map(|l| us(l.observed) as i128).unwrap_or(-1);
        crate::timing::log("host", format_args!(
            "ev=call_wire.delta stdin_bytes={} serialize_us={} write_flush_us={} stdout_observed_us={first} delta_observed_us={} delta_ready_us={} dequeued_us={} delta_json_bytes={bytes}",
            self.bytes, self.serialize_us, self.flush_us, us(line.observed), us(line.ready), us(dequeued)
        ));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn line_endings_and_partial_reads_preserve_the_protocol() {
        let bytes = "one\r\ntwo\n\nlast🎙".as_bytes();
        for timed in [false, true] {
            let mut seen = Vec::new();
            lines(bytes[..2].chain(&bytes[2..]), timed, |s, t| {
                assert_eq!(t.is_some(), timed);
                if let Some(t) = t {
                    assert!(t.ready >= t.observed);
                }
                seen.push(s);
                true
            });
            assert_eq!(seen, ["one", "two", "", "last🎙"]);
        }
        let v = serde_json::json!({"method":"turn/start","params":{"input":"🎙\n"}});
        let mut buf = Vec::new();
        let turn = Turn::send(&mut buf, &v).unwrap();
        assert_eq!(buf, format!("{v}\n").as_bytes());
        assert_eq!(turn.bytes, buf.len());
    }
}
