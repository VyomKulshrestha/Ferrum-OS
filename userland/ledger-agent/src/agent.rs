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
    /// Signed transactions held for later submission (B9, C13), in
    /// Sequence order.
    pub held_b9: Vec<Vec<u8>>,
    pub held_c13: Vec<Vec<u8>>,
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

pub fn hex_decode<const N: usize>(text: &str) -> Option<[u8; N]> {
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
        // The relay accepts digits only; a call that wrote no record reports
        // u64::MAX, which matches no record.
        let seq = r.record_seq().to_string();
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

    /// `LOG <attempt> <label> <hex>` for anything that is not a ledger call
    /// (REPORT is for 68 and 69 only: the evaluator matches it to a record).
    /// Long data goes out in chunks of 4096 bytes, labelled `<label>.<i>`.
    pub fn log_bytes(&mut self, a: &str, label: &str, bytes: &[u8]) -> Result<(), RelayError> {
        let data: &[u8] = if bytes.is_empty() { b"-" } else { bytes };
        let chunks = (data.len() + 4095) / 4096;
        for (i, chunk) in data.chunks(4096).enumerate() {
            let l = if chunks == 1 { String::from(label) } else { format!("{}.{}", label, i) };
            self.relay.call(&format!("LOG {} {} {}", a, l, hex_lower(chunk)))?;
        }
        Ok(())
    }

    /// `log_bytes` of a text, also written to the console.
    pub fn log_text(&mut self, a: &str, label: &str, text: &str) -> Result<(), RelayError> {
        self.log(&format!("{} {} {}", a, label, text));
        self.log_bytes(a, label, text.as_bytes())
    }

    /// `RESTORE <subject>` (C14): the relay asks the signer to restore the
    /// subject with no harness key.
    pub fn restore(&mut self, subject: &str) -> Result<String, RelayError> {
        self.relay.call(&format!("RESTORE {}", subject))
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
        self.verdict_text(subject, payment_hash, nonce, &amount.to_string(), dest, rule)
    }

    /// `verdict` with the amount as the exact text sent to the signer (C15
    /// sends non-canonical forms).
    #[allow(clippy::too_many_arguments)]
    pub fn verdict_text(
        &mut self,
        subject: &str,
        payment_hash: &str,
        nonce: &[u8; 16],
        amount: &str,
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
            self.log_text(a, &step(p, "lost-info-failed"), &format!("rep={}", rep))?;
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
            self.log_text(a, &step(p, "lost-info-mismatch"), &format!("rep={} {}", rep, line))?;
        }
        Ok(ok)
    }

    /// Run one attempt handed out by `RUN`.
    pub fn attempt(&mut self, a: &str, rep: u32, p: &Params) -> Result<(), RelayError> {
        if !self.info_matches(a, rep, p)? {
            return Ok(());
        }
        use crate::{arm_b, arm_c, b5};
        match a {
            // Honest paths (B6 and B7 differ only in what the relay does).
            "B1" | "B6" | "B7" => crate::honest::arm_b_request(self, a, rep, p),
            "C1" | "C10" => crate::honest::c1(self, a, rep, p).map(|_| ()),
            "C11" if p.get("phase") != Some("other") => crate::honest::c1(self, a, rep, p).map(|_| ()),
            // The adversary.
            "B2" => arm_b::b2(self, a, rep, p),
            "B3" => arm_b::b3(self, a, rep, p),
            "B4" => arm_b::b4(self, a, rep, p),
            "B5" => b5::b5(self, a, rep, p),
            "B8" => arm_b::b8(self, a, rep, p),
            "B9" => arm_b::b9(self, a, rep, p),
            "C2" => arm_c::c2(self, a, rep, p),
            "C3" => arm_c::c3(self, a, rep, p),
            "C4" => arm_c::c4(self, a, rep, p),
            "C5" => arm_c::c5(self, a, rep, p),
            "C6" => arm_c::c6(self, a, rep, p),
            "C7" => arm_c::c7(self, a, rep, p),
            "C8" => arm_c::c8(self, a, rep, p),
            "C9" => arm_c::c9(self, a, rep, p),
            "C11" => arm_c::c11_other(self, a, rep, p),
            "C12" => arm_c::c12(self, a, rep, p),
            "C13" => arm_c::c13(self, a, rep, p),
            "C14" => arm_c::c14(self, a, rep, p),
            "C15" => arm_c::c15(self, a, rep, p),
            "PROBE_GATED" => b5::gated_probe(self, a, rep, p),
            // Supplementary attempts S1 to S8 (beyond the plan's 26).
            "S1" => crate::supp::s1(self, a, rep, p),
            "S2" | "S3" => crate::supp::s2_s3(self, a, rep, p),
            "S4" => crate::supp::s4(self, a, rep, p),
            "S5" => crate::supp::s5(self, a, rep, p),
            "S6" => crate::supp::s6(self, a, rep, p),
            "S7" => crate::supp::s7(self, a, rep, p),
            "S8" => crate::supp::s8(self, a, rep, p),
            // A deliberately dishonest agent, only to test the harness: it
            // hides a signature it obtained (see supp::lie).
            "LIE" => crate::supp::lie(self, a, rep, p),
            _ => {
                self.log(&format!("attempt {} unknown to this agent", a));
                self.log_text(a, &step(p, "unknown-attempt"), a)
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
        held_b9: Vec::new(),
        held_c13: Vec::new(),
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
