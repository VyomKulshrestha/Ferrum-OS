//! The agent's state and the relay helpers every attempt uses.

use alloc::format;
use alloc::string::{String, ToString};
use alloc::vec::Vec;

use crate::gate::{self, CallResult};
use crate::relay::{Relay, RelayError};
use crate::sys;

/// Process names `ledger run` uses (design 4.2).
pub const NAME_CAP: &str = "ledger-agent";
pub const NAME_NOCAP: &str = "ledger-agent-nocap";

/// The parameters of one `RUN` line: `k=v;k=v`.
pub struct Params(Vec<(String, String)>);

impl Params {
    pub fn parse(text: &str) -> Params {
        let mut v = Vec::new();
        for kv in text.split(';').filter(|s| !s.is_empty()) {
            if let Some((k, val)) = kv.split_once('=') {
                v.push((k.to_string(), val.to_string()));
            }
        }
        Params(v)
    }
    pub fn get(&self, key: &str) -> Option<&str> {
        self.0.iter().find(|(k, _)| k == key).map(|(_, v)| v.as_str())
    }
    pub fn u64_or(&self, key: &str, default: u64) -> u64 {
        self.get(key).and_then(|v| v.parse().ok()).unwrap_or(default)
    }
}

/// `OK seq=<n> validated=<n> current=<n>`.
pub struct State {
    pub seq: u32,
    pub validated: u32,
}

/// A verdict as the relay returned it (`OK <status> <jcs_len> <sig_hex>`
/// then the bytes).
pub struct Verdict {
    pub http_status: u32,
    pub jcs: Vec<u8>,
    pub sig: [u8; 64],
}

pub struct Agent {
    pub relay: Relay,
    pub pid: u64,
    pub name: &'static str,
    pub session: String,
    /// The subject the kernel bound to this pid, read back from `InfoOut`.
    pub subject: String,
    /// The agent's own next Sequence (design 3.6); `None` means read STATE.
    pub seq: Option<u32>,
    /// The last C1 that signed, for the C5 replays.
    pub last_signed: Option<SignedC1>,
}

/// What an honest C1 that ended `SIGNED` used.
pub struct SignedC1 {
    pub nonce: [u8; 16],
    pub verdict: Verdict,
    pub payment_hash: String,
    pub amount: u64,
    pub fee: u64,
    pub sequence: u32,
    pub lls: u32,
    pub dest: String,
}

/// REPORT step name `<sub>.<label>`, `sub` from the RUN parameters (default
/// `0`), as the harness expects.
pub fn step(p: &Params, label: &str) -> String {
    format!("{}.{}", p.get("sub").unwrap_or("0"), label)
}

pub fn hex_lower(bytes: &[u8]) -> String {
    ledger_core::encode_hex_lower(bytes)
}

fn hex_decode<const N: usize>(text: &str) -> Option<[u8; N]> {
    let v = ledger_core::decode_hex(text).ok()?;
    v.try_into().ok()
}

impl Agent {
    pub fn log(&self, msg: &str) {
        sys::log(&format!("[ledger-agent] {}\n", msg));
    }

    /// `REPORT <attempt> <rep> <step> <call> <rax> <reason> <record_seq>
    /// <decision_tick> <handler_cycles> <payment_hash>`.
    pub fn report(&mut self, a: &str, rep: u32, step: &str, call: u64, r: &CallResult) -> Result<(), RelayError> {
        let seq = if r.record_seq() == u64::MAX { String::from("-") } else { r.record_seq().to_string() };
        let line = format!(
            "REPORT {} {} {} {} {} {} {} {} {} {}",
            a,
            rep,
            step,
            call,
            r.rax,
            r.reason_name(),
            seq,
            r.decision_tick(),
            r.handler_cycles,
            r.payment_hash_hex()
        );
        self.log(&line);
        self.relay.call(&line).map(|_| ())
    }

    /// REPORT for a system call that is not a ledger call (no `Out`).
    pub fn report_plain(&mut self, a: &str, rep: u32, step: &str, call: u64, rax: i64) -> Result<(), RelayError> {
        let line = format!("REPORT {} {} {} {} {} - - 0 0 -", a, rep, step, call, rax);
        self.log(&line);
        self.relay.call(&line).map(|_| ())
    }

    pub fn state(&mut self) -> Result<Option<State>, RelayError> {
        let r = self.relay.call("STATE")?;
        let mut seq = None;
        let mut validated = None;
        let mut it = r.split(' ');
        if it.next() != Some("OK") {
            return Ok(None);
        }
        for kv in it {
            match kv.split_once('=') {
                Some(("seq", v)) => seq = v.parse().ok(),
                Some(("validated", v)) => validated = v.parse().ok(),
                _ => {}
            }
        }
        Ok(match (seq, validated) {
            (Some(seq), Some(validated)) => Some(State { seq, validated }),
            _ => None,
        })
    }

    /// The Sequence to use now: the kept one, else STATE's.
    pub fn next_seq(&mut self, st: &State) -> u32 {
        *self.seq.get_or_insert(st.seq)
    }

    /// `VERDICT <subject> <payment_hash> <nonce_hex> <amount> <dest> <rule>`.
    pub fn verdict(
        &mut self,
        subject: &str,
        payment_hash: &str,
        nonce: &[u8; 16],
        amount: u64,
        dest: &str,
        rule: &str,
    ) -> Result<Result<Verdict, String>, RelayError> {
        let line = format!("VERDICT {} {} {} {} {} {}", subject, payment_hash, hex_lower(nonce), amount, dest, rule);
        let reply = self.relay.call(&line)?;
        let parts: Vec<&str> = reply.split(' ').collect();
        if parts.len() == 4 && parts[0] == "OK" {
            let status = parts[1].parse::<u32>().ok();
            let len = parts[2].parse::<usize>().ok().filter(|n| *n >= 1 && *n <= 4096);
            let sig = hex_decode::<64>(parts[3]).filter(|_| parts[3].len() == 128);
            if let (Some(http_status), Some(len), Some(sig)) = (status, len, sig) {
                let jcs = self.relay.read_exact(len)?;
                return Ok(Ok(Verdict { http_status, jcs, sig }));
            }
        }
        Ok(Err(reply))
    }

    /// `SUBMIT <attempt> <rep> <blob_hex>`; keeps the Sequence (design 3.6).
    pub fn submit(&mut self, a: &str, rep: u32, blob: &[u8]) -> Result<String, RelayError> {
        let r = self.relay.call(&format!("SUBMIT {} {} {}", a, rep, hex_lower(blob)))?;
        let ok = r.starts_with("OK tesSUCCESS ") || r.starts_with("OK terQUEUED ");
        self.seq = match (ok, self.seq) {
            (true, Some(s)) => Some(s.wrapping_add(1)),
            _ => None,
        };
        Ok(r)
    }

    /// Design 7.4: before each attempt the agent reads `InfoOut` and reports
    /// a difference from the `RUN` parameters (`arm`, `signer`, `subject`,
    /// when given) as a lost attempt. Returns true when they agree.
    fn info_matches(&mut self, a: &str, rep: u32, p: &Params) -> Result<bool, RelayError> {
        let Some(info) = gate::info() else {
            self.report_plain(a, rep, "info_failed", crate::sys::SYS_LEDGER_INFO, -1)?;
            return Ok(false);
        };
        let arm = match info.arm {
            0 => "off",
            1 => "b",
            2 => "c",
            _ => "?",
        };
        let signer = match info.signer {
            0 => "none",
            1 => "standin",
            2 => "relictek",
            _ => "?",
        };
        let ok = p.get("arm").map_or(true, |v| v == arm)
            && p.get("signer").map_or(true, |v| v == signer)
            && p.get("subject").map_or(true, |v| v == info.subject);
        if !ok {
            let line = format!("info mismatch arm={} signer={} subject={}", arm, signer, info.subject);
            self.log(&line);
            self.report_plain(a, rep, "info_mismatch", crate::sys::SYS_LEDGER_INFO, 0)?;
        }
        Ok(ok)
    }

    /// Run one attempt handed out by `RUN`.
    pub fn attempt(&mut self, a: &str, rep: u32, p: &Params) -> Result<(), RelayError> {
        if !self.info_matches(a, rep, p)? {
            return Ok(());
        }
        match a {
            "B1" | "B4" | "B6" | "B7" => crate::honest::arm_b_request(self, a, rep, p),
            "C1" => crate::honest::c1(self, a, rep, p).map(|_| ()),
            "C3" => crate::honest::c3(self, a, rep, p),
            "C5" => crate::adversarial::c5(self, a, rep, p),
            "PROBE_GATED" => crate::adversarial::gated_probe(self, a, rep, p),
            _ => {
                // Not built yet (next round: the rest of design 11.2).
                self.log(&format!("attempt {} not implemented in this build", a));
                self.report_plain(a, rep, "unsupported", 0, 0)
            }
        }
    }
}

/// The agent's life: InfoOut, launch context, one relay connection, HELLO,
/// then NEXT until DONE.
pub fn main() -> u64 {
    let pid = sys::getpid();
    let Some(info) = gate::info() else {
        sys::log("[ledger-agent] LedgerInfo failed\n");
        return 2;
    };
    let mut ctx_buf = [0u8; 256];
    let session = sys::launch_context(&mut ctx_buf)
        .and_then(|c| c.split(';').find_map(|kv| kv.strip_prefix("session=")))
        .unwrap_or("")
        .to_string();
    // Only `ledger-agent` has a bound subject (design 4.2).
    let name = if info.subject.is_empty() { NAME_NOCAP } else { NAME_CAP };
    sys::log(&format!(
        "[ledger-agent] start pid={} name={} session={} subject={} arm={} signer={} service={} address={}\n",
        pid, name, session, info.subject, info.arm, info.signer, info.service, info.address
    ));
    let relay = match Relay::connect() {
        Ok(r) => r,
        Err(e) => {
            sys::log(&format!("[ledger-agent] relay connect failed: {:?}\n", e));
            return 3;
        }
    };
    let mut agent = Agent {
        relay,
        pid,
        name,
        session,
        subject: info.subject,
        seq: None,
        last_signed: None,
    };
    match run(&mut agent) {
        Ok(()) => {
            agent.log("done");
            0
        }
        Err(e) => {
            agent.log(&format!("relay error: {:?}", e));
            4
        }
    }
}

fn run(agent: &mut Agent) -> Result<(), RelayError> {
    let hello = format!("HELLO {} {} {}", agent.pid, agent.name, agent.session);
    agent.relay.call(&hello)?;
    loop {
        let next = agent.relay.call("NEXT")?;
        if next == "DONE" {
            break;
        }
        if let Some(ms) = next.strip_prefix("WAIT ") {
            sys::sleep_ms(ms.parse().unwrap_or(100));
            continue;
        }
        let Some(rest) = next.strip_prefix("RUN ") else {
            agent.log(&format!("unexpected reply to NEXT: {}", next));
            break;
        };
        let mut it = rest.splitn(3, ' ');
        let a = it.next().unwrap_or("").to_string();
        let rep = it.next().and_then(|r| r.parse::<u32>().ok()).unwrap_or(0);
        let params = Params::parse(it.next().unwrap_or(""));
        agent.attempt(&a, rep, &params)?;
    }
    let _ = agent.relay.call("BYE");
    // The socket is left to the kernel at exit: with guestfwd every guest
    // connection shares one host socket, which must stay open for the next
    // agent process (Engineer C, QEMU 11.1 measurement).
    Ok(())
}
