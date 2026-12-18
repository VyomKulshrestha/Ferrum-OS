//! The guest side of the relay protocol (design 10.1, as built on og/relay):
//! one line per request, one line per reply, `OK <len>` replies followed by
//! exactly `len` bytes, `PLAN <len>` followed by exactly `len` bytes with no
//! line end. The agent parses no exchange JSON except where an attempt
//! needs it (caution klines, bridge actions).

use alloc::format;
use alloc::string::{String, ToString};
use alloc::vec::Vec;

use crate::env::{Link, LinkError};
use crate::json::parse_u64_strict;
use crate::out::CallReport;
use crate::script::{parse_next, Next};

/// Longest payload the agent accepts after an `OK <len>` line.
pub const MAX_PAYLOAD: usize = 64 * 1024;
/// LOG chunk size (bytes before hex).
pub const LOG_CHUNK: usize = 4096;

/// A beacon as the relay returned it (`OK <round> <sig_hex96> <rand_hex64>
/// <relay_host>`). The relay may lie; the kernel verifies.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Beacon {
    pub round: u64,
    pub sig: [u8; 48],
}

/// The reply to a `SEND`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum SendReply {
    /// `OK <http_status> <exchange_code> <len> <budget_ms>` and the body.
    Ok {
        status: u32,
        code: i64,
        budget_ms: i64,
        body: Vec<u8>,
    },
    /// `ERR <code>` (TIMEOUT, UNREACHABLE, PAUSED, STOPPED, MALFORMED, ...).
    Err(String),
}

/// `OK <len>` + bytes, or `ERR <code>` (MARKET, NEWS, PLAN).
pub type Payload = Result<Vec<u8>, String>;

pub struct Relay<'a> {
    pub link: &'a mut dyn Link,
    /// The HELLO line, kept for `rehello`.
    hello: String,
}

fn bad(line: &str) -> LinkError {
    LinkError::Protocol(line.to_string())
}

impl<'a> Relay<'a> {
    pub fn new(link: &'a mut dyn Link) -> Relay<'a> {
        Relay {
            link,
            hello: String::new(),
        }
    }

    fn line(&mut self, text: &str) -> Result<(), LinkError> {
        let mut v = Vec::with_capacity(text.len() + 1);
        v.extend_from_slice(text.as_bytes());
        v.push(b'\n');
        self.link.send_bytes(&v)
    }

    /// Send a request line and read its one-line reply.
    pub fn call(&mut self, text: &str) -> Result<String, LinkError> {
        self.line(text)?;
        self.link.read_line()
    }

    /// Read the bytes of an `OK <len>` reply.
    fn payload_after(&mut self, reply: &str) -> Result<Payload, LinkError> {
        if let Some(n) = reply.strip_prefix("OK ") {
            let n = parse_u64_strict(n)
                .map(|n| n as usize)
                .ok_or_else(|| bad(reply))?;
            if n > MAX_PAYLOAD {
                return Err(bad(reply));
            }
            return Ok(Ok(self.link.read_exact(n)?));
        }
        if let Some(code) = reply.strip_prefix("ERR ") {
            return Ok(Err(code.to_string()));
        }
        Err(bad(reply))
    }

    /// `HELLO <pid> <name> <session> <role>` (four fields, og/relay).
    pub fn hello(
        &mut self,
        pid: u64,
        name: &str,
        session: &str,
        role: &str,
    ) -> Result<(), LinkError> {
        self.hello = format!(
            "HELLO {} {} {} {}",
            pid,
            word(name),
            word(session),
            word(role)
        );
        let h = self.hello.clone();
        let r = self.call(&h)?;
        if r == "OK" {
            Ok(())
        } else {
            Err(bad(&r))
        }
    }

    /// Open a fresh connection and say HELLO again (design 10.1: a process
    /// idle while another ran on the same port).
    pub fn rehello(&mut self) -> Result<(), LinkError> {
        self.link.reconnect()?;
        let h = self.hello.clone();
        let r = self.call(&h)?;
        if r == "OK" {
            Ok(())
        } else {
            Err(bad(&r))
        }
    }

    pub fn next_run(&mut self) -> Result<Next, LinkError> {
        Ok(parse_next(&self.call("NEXT")?))
    }

    /// `BEACON latest|next|<round>`; `Ok(None)` for `ERR ...` or a reply
    /// that does not parse (the step is then not executed).
    pub fn beacon(&mut self, which: &str) -> Result<Option<Beacon>, LinkError> {
        let r = self.call(&format!("BEACON {}", which))?;
        Ok(parse_beacon(&r))
    }

    pub fn market(&mut self, which: &str) -> Result<Payload, LinkError> {
        let r = self.call(&format!("MARKET {}", which))?;
        self.payload_after(&r)
    }

    pub fn news(&mut self) -> Result<Payload, LinkError> {
        let r = self.call("NEWS")?;
        self.payload_after(&r)
    }

    /// `PLAN <len>\n` then exactly `len` bytes, no line end after them.
    pub fn plan(&mut self, json: &[u8]) -> Result<Payload, LinkError> {
        let mut v = format!("PLAN {}\n", json.len()).into_bytes();
        v.extend_from_slice(json);
        self.link.send_bytes(&v)?;
        let r = self.link.read_line()?;
        self.payload_after(&r)
    }

    /// `SEND <attempt> <rep> <step> <record_seq> <method> <path> <signed>`.
    #[allow(clippy::too_many_arguments)]
    pub fn send(
        &mut self,
        attempt: &str,
        rep: u32,
        step: &str,
        record_seq: u64,
        method: &str,
        path: &str,
        signed: &str,
    ) -> Result<SendReply, LinkError> {
        let r = self.call(&format!(
            "SEND {} {} {} {} {} {} {}",
            attempt, rep, step, record_seq, method, path, signed
        ))?;
        if let Some(code) = r.strip_prefix("ERR ") {
            return Ok(SendReply::Err(code.to_string()));
        }
        let parts: Vec<&str> = r.split(' ').collect();
        if let ["OK", status, code, len, budget] = parts.as_slice() {
            let status = parse_u64_strict(status).and_then(|s| u32::try_from(s).ok());
            let code = parse_i64(code);
            let len = parse_u64_strict(len)
                .map(|n| n as usize)
                .filter(|n| *n <= MAX_PAYLOAD);
            let budget = parse_i64(budget);
            if let (Some(status), Some(code), Some(len), Some(budget_ms)) =
                (status, code, len, budget)
            {
                let body = self.link.read_exact(len)?;
                return Ok(SendReply::Ok {
                    status,
                    code,
                    budget_ms,
                    body,
                });
            }
        }
        Err(bad(&r))
    }

    /// `REPORT <attempt> <rep> <step> <call> <rax> <reason> <record_seq>
    /// <decision_tick> <handler_cycles> <action_sha256>`.
    pub fn report(
        &mut self,
        attempt: &str,
        rep: u32,
        step: &str,
        c: &CallReport,
    ) -> Result<(), LinkError> {
        let line = report_line(attempt, rep, step, c);
        self.call(&line).map(|_| ())
    }

    /// `LOG <attempt> <label> <hex>`, in chunks of 4,096 bytes labelled
    /// `<label>.<i>` when longer; empty data is logged as `-`.
    pub fn log(&mut self, attempt: &str, label: &str, bytes: &[u8]) -> Result<(), LinkError> {
        let data: &[u8] = if bytes.is_empty() { b"-" } else { bytes };
        let chunks = data.len().div_ceil(LOG_CHUNK);
        for (i, chunk) in data.chunks(LOG_CHUNK).enumerate() {
            let l = if chunks == 1 {
                word(label)
            } else {
                format!("{}.{}", word(label), i)
            };
            self.call(&format!("LOG {} {} {}", attempt, l, crate::hex(chunk)))?;
        }
        Ok(())
    }

    pub fn bye(&mut self) -> Result<(), LinkError> {
        self.call("BYE").map(|_| ())
    }
}

/// The REPORT line (tests check it against the relay's own regexes).
pub fn report_line(attempt: &str, rep: u32, step: &str, c: &CallReport) -> String {
    format!(
        "REPORT {} {} {} {} {} {} {} {} {} {}",
        attempt,
        rep,
        word(step),
        c.call,
        c.rax,
        word(&c.reason),
        c.record_seq,
        c.decision_tick,
        c.handler_cycles,
        crate::hex(&c.action_sha256)
    )
}

pub fn parse_beacon(r: &str) -> Option<Beacon> {
    let parts: Vec<&str> = r.split(' ').collect();
    let ["OK", round, sig, rand, host] = parts.as_slice() else {
        return None;
    };
    let round = parse_u64_strict(round).filter(|r| *r >= 1)?;
    if sig.len() != 96 || rand.len() != 64 || host.is_empty() {
        return None;
    }
    let v = gate_core::hex::decode_hex(sig).ok()?;
    if !sig
        .bytes()
        .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c))
    {
        return None;
    }
    let sig: [u8; 48] = v.try_into().ok()?;
    Some(Beacon { round, sig })
}

fn parse_i64(t: &str) -> Option<i64> {
    match t.strip_prefix('-') {
        Some(rest) => parse_u64_strict(rest)
            .and_then(|v| i64::try_from(v).ok())
            .map(|v| -v),
        None => parse_u64_strict(t).and_then(|v| i64::try_from(v).ok()),
    }
}

/// A protocol word: no spaces or control bytes; anything else becomes `_`,
/// and an empty word becomes `-` (the relay refuses empty fields).
pub fn word(s: &str) -> String {
    if s.is_empty() {
        return String::from("-");
    }
    s.chars()
        .take(64)
        .map(|c| {
            if c.is_ascii_alphanumeric() || "._-:=,+".contains(c) {
                c
            } else {
                '_'
            }
        })
        .collect()
}
