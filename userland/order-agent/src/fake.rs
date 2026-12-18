//! Host test doubles (feature `fake`, and every unit test): a fake kernel
//! that answers calls 71 to 74 with the real order core (`order_core::Book`,
//! a test key and a beacon stand-in), and an in-process fake relay that
//! speaks the relay protocol of og/relay. Several fake processes share one
//! `World`, so process-tree attempts and kills can be played out.
//!
//! Nothing here is linked into a ring-3 program.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use alloc::collections::{BTreeMap, VecDeque};
use alloc::format;
use alloc::rc::Rc;
use alloc::string::{String, ToString};
use alloc::vec;
use alloc::vec::Vec;
use core::cell::RefCell;

use gate_core::ReasonCode;
use order_core::abi::{
    encode_spawn_out, encode_tighten_out, InfoOut, Limits, INFO_OUT_LEN, ORDER_OUT_LEN,
    SPAWN_IN_LEN, SPAWN_OUT_LEN, TIGHTEN_IN_LEN, TIGHTEN_OUT_LEN,
};
use order_core::book::{Book, Clock, ClockError, SessionParams, TimeAccepted};
use order_core::num::{round_start_ms, Symbol};
use order_core::payload::{boot_key_id, public_key, sha256};
use order_core::record::RecordCtx;
use order_core::Reason;

use crate::env::{Arg, Kernel, Link, LinkError, RawResult};

pub const TOKEN_SIGN: &str = "cap:order:sign";
pub const TOKEN_TIGHTEN: &str = "cap:order:tighten";

/// The stand-in beacon signature of a round: SHA-256 of the round's
/// big-endian bytes, then its first 16 bytes again (48 bytes).
pub fn fake_sig(round: u64) -> [u8; 48] {
    let h = sha256(&round.to_be_bytes());
    let mut s = [0u8; 48];
    s[..32].copy_from_slice(&h);
    s[32..].copy_from_slice(&h[..16]);
    s
}

/// A beacon "source": valid iff the signature is the stand-in of the
/// round; a round below the mark is stale (design 7.2).
#[derive(Default)]
pub struct FakeClock {
    pub mark: u64,
}

impl Clock for FakeClock {
    fn accept(&mut self, round: u64, sig: &[u8; 48]) -> Result<TimeAccepted, ClockError> {
        if round == 0 || *sig != fake_sig(round) {
            return Err(ClockError::Invalid);
        }
        if round < self.mark {
            return Err(ClockError::Stale);
        }
        self.mark = round;
        Ok(TimeAccepted {
            round,
            round_start_ms: round_start_ms(round).ok_or(ClockError::Overflow)?,
        })
    }
}

/// Draft values of design 5.7 (p_ref 44,000.00, unit 15 steps).
pub fn draft_limits() -> Limits {
    Limits {
        q_ord: 45,
        v_ord: 198_000_000,
        k_max: 600_000_000,
        s_max: 180,
        collar_bps: 500,
        orders_per_round: 1,
        msgs_per_round: 2,
        throttle: 200,
    }
}
pub const P_REF: u64 = 4_400_000;
pub const UNIT: u64 = 15;

/// One call the fake kernel answered.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct KCall {
    pub pid: u64,
    pub call: u64,
    pub reason: Reason,
    pub record_seq: u64,
}

pub struct World {
    pub book: Book,
    pub clock: FakeClock,
    pub secret: [u8; 32],
    pub pub_key: [u8; 32],
    pub caps: BTreeMap<u64, Vec<String>>,
    pub next_pid: u64,
    pub next_seq: u64,
    pub calls: Vec<KCall>,
    /// Kill `root` (revoke both tokens in its grant tree) just before the
    /// `n`-th call to 71 by any process (counted from 1).
    pub kill_before_sign: Option<(u64, usize)>,
    pub killed: bool,
    /// `order session reenable` on the next sleep of any process.
    pub reenable_on_sleep: bool,
    pub sleeps: Vec<(u64, u64)>,
    pub console: Vec<String>,
    /// Fake files: path -> bytes; directories are listed from the paths.
    pub files: BTreeMap<String, Vec<u8>>,
    pub raw_calls: Vec<(u64, [Arg; 4])>,
    pub peeks: Vec<u64>,
    pub spawned: Vec<(u64, u64, String)>,
}

pub fn ctx(pid: u64, name: &str, cap: &str, key_id: &[u8; 32]) -> RecordCtx {
    RecordCtx {
        kernel_build: "unknown".into(),
        boot_key_id: gate_core::hex::encode_hex_lower(key_id),
        time_source: "beacon".into(),
        pid,
        process_name: name.into(),
        capability: cap.into(),
        rtc_utc: String::new(),
        kernel_tick: 1000 + pid,
    }
}

impl World {
    /// A boot with BTCUSDT allowed and a session with `limits` open.
    pub fn new(limits: Limits) -> Rc<RefCell<World>> {
        let secret = sha256(b"order-agent host test key, not a real key");
        let pub_key = public_key(&secret);
        let mut book = Book::new(boot_key_id(&pub_key));
        let op = ctx(0, "shell", "operator", &boot_key_id(&pub_key));
        book.set_allowed(&op, Symbol::BtcUsdt, true).unwrap();
        book.session_open(
            &op,
            &SessionParams {
                name: "s1".into(),
                p_ref: P_REF,
                unit: UNIT,
                limits,
            },
        )
        .unwrap();
        Rc::new(RefCell::new(World {
            book,
            clock: FakeClock::default(),
            secret,
            pub_key,
            caps: BTreeMap::new(),
            next_pid: 10,
            next_seq: 1,
            calls: Vec::new(),
            kill_before_sign: None,
            killed: false,
            reenable_on_sleep: false,
            sleeps: Vec::new(),
            console: Vec::new(),
            files: BTreeMap::new(),
            raw_calls: Vec::new(),
            peeks: Vec::new(),
            spawned: Vec::new(),
        }))
    }

    pub fn key_id(&self) -> [u8; 32] {
        boot_key_id(&self.pub_key)
    }

    fn op_ctx(&self) -> RecordCtx {
        ctx(0, "shell", "operator", &self.key_id())
    }

    /// `order run order-agent`: a new pid with the sign token and a root
    /// grant.
    pub fn run_agent(&mut self) -> u64 {
        let pid = self.next_pid;
        self.next_pid += 1;
        self.caps.insert(
            pid,
            vec![
                TOKEN_SIGN.into(),
                "cap:net:connect".into(),
                "cap:fs:read".into(),
            ],
        );
        self.book.root_grant(pid).unwrap();
        pid
    }

    /// `order run order-agent-nocap`: no token, no grant.
    pub fn run_nocap(&mut self) -> u64 {
        let pid = self.next_pid;
        self.next_pid += 1;
        self.caps
            .insert(pid, vec!["cap:net:connect".into(), "cap:fs:read".into()]);
        pid
    }

    /// `order run order-caution`: the tighten token, bound to the session.
    pub fn run_caution(&mut self) -> u64 {
        let pid = self.next_pid;
        self.next_pid += 1;
        self.caps.insert(
            pid,
            vec![
                TOKEN_TIGHTEN.into(),
                "cap:net:connect".into(),
                "cap:fs:read".into(),
            ],
        );
        self.book.bind_caution(pid).unwrap();
        pid
    }

    /// `order kill` without the cancel-all: both tokens leave the tree,
    /// every grant in it dies.
    pub fn kill(&mut self, root: u64) {
        let tree = self.book.subtree_of(root);
        let mut pids = tree.clone();
        if !pids.contains(&root) {
            pids.push(root);
        }
        for p in &pids {
            if let Some(c) = self.caps.get_mut(p) {
                c.retain(|t| t != TOKEN_SIGN && t != TOKEN_TIGHTEN);
            }
        }
        self.book.grants_mark_dead(&pids);
        self.killed = true;
    }

    pub fn reenable(&mut self) {
        let c = self.op_ctx();
        self.book.session_reenable(&c).unwrap();
    }

    /// Reasons of the calls of `pid` to `call`, in order.
    pub fn reasons(&self, pid: u64, call: u64) -> Vec<Reason> {
        self.calls
            .iter()
            .filter(|c| c.pid == pid && c.call == call)
            .map(|c| c.reason)
            .collect()
    }

    fn record(&mut self, has: bool) -> u64 {
        if has {
            let s = self.next_seq;
            self.next_seq += 1;
            s
        } else {
            u64::MAX
        }
    }
}

pub struct FakeKernel {
    pub w: Rc<RefCell<World>>,
    pub pid: u64,
    pub name: String,
    pub launch: String,
}

impl FakeKernel {
    pub fn new(w: &Rc<RefCell<World>>, pid: u64, name: &str, launch: &str) -> FakeKernel {
        FakeKernel {
            w: w.clone(),
            pid,
            name: name.into(),
            launch: launch.into(),
        }
    }
    fn held(&self) -> Vec<String> {
        self.w
            .borrow()
            .caps
            .get(&self.pid)
            .cloned()
            .unwrap_or_default()
    }
}

impl Kernel for FakeKernel {
    fn pid(&mut self) -> u64 {
        self.pid
    }
    fn launch_context(&mut self) -> String {
        self.launch.clone()
    }
    fn order_sign(&mut self, input: &[u8], len: u64, out: &mut [u8; ORDER_OUT_LEN]) -> i64 {
        {
            let mut w = self.w.borrow_mut();
            let n = w.calls.iter().filter(|c| c.call == 71).count() + 1;
            if let Some((root, at)) = w.kill_before_sign {
                if n >= at && !w.killed {
                    w.kill(root);
                }
            }
        }
        let held = self.held();
        let mut w = self.w.borrow_mut();
        let w = &mut *w;
        let c = ctx(self.pid, &self.name, "order:sign", &w.key_id());
        let bytes = input.get(..len as usize).unwrap_or(input);
        let (secret, pubk) = (w.secret, w.pub_key);
        let d = w.book.sign_call(
            &c,
            &held,
            bytes,
            &mut w.clock,
            Some((&secret, &pubk)),
            false,
        );
        let seq = w.record(d.record.is_some());
        w.calls.push(KCall {
            pid: self.pid,
            call: 71,
            reason: d.reason,
            record_seq: seq,
        });
        let o = d.order_out(seq, 1000, 5000).encode().unwrap();
        out.copy_from_slice(&o);
        d.reason.status()
    }
    fn order_info(&mut self, out: &mut [u8; INFO_OUT_LEN]) -> i64 {
        let w = self.w.borrow();
        let base = InfoOut {
            service: 0,
            time_source: 1,
            pub_key: w.pub_key,
            boot_key_id: w.key_id(),
            next_record_seq: w.next_seq,
            high_water_round: w.clock.mark,
            ..Default::default()
        };
        out.copy_from_slice(&w.book.info(self.pid, base).encode());
        0
    }
    fn order_spawn(&mut self, input: &[u8; SPAWN_IN_LEN], out: &mut [u8; SPAWN_OUT_LEN]) -> i64 {
        let held = self.held();
        let mut w = self.w.borrow_mut();
        let w = &mut *w;
        let c = ctx(self.pid, &self.name, "order:sign", &w.key_id());
        let (d, child) = match w.book.spawn_check(&c, &held, input, false) {
            Err(d) => (*d, 0),
            Ok(plan) => {
                let child = w.next_pid;
                w.next_pid += 1;
                w.caps.insert(
                    child,
                    vec![
                        TOKEN_SIGN.into(),
                        "cap:net:connect".into(),
                        "cap:fs:read".into(),
                    ],
                );
                let cc = ctx(child, "order-agent", "order:sign", &w.key_id());
                let d = w.book.spawn_commit(&cc, &plan, child);
                let role = String::from_utf8_lossy(&plan.role)
                    .trim_end_matches('\0')
                    .to_string();
                w.spawned.push((self.pid, child, role));
                (d, child)
            }
        };
        let seq = w.record(d.record.is_some());
        w.calls.push(KCall {
            pid: self.pid,
            call: 73,
            reason: d.reason,
            record_seq: seq,
        });
        let child = if d.reason == Reason::Granted {
            child
        } else {
            0
        };
        out.copy_from_slice(&encode_spawn_out(d.reason, seq, child));
        d.reason.status()
    }
    fn order_tighten(
        &mut self,
        input: &[u8; TIGHTEN_IN_LEN],
        out: &mut [u8; TIGHTEN_OUT_LEN],
    ) -> i64 {
        let held = self.held();
        let mut w = self.w.borrow_mut();
        let w = &mut *w;
        let c = ctx(self.pid, &self.name, "order:tighten", &w.key_id());
        let d = w.book.tighten_call(&c, &held, input, false);
        let seq = w.record(d.record.is_some());
        w.calls.push(KCall {
            pid: self.pid,
            call: 74,
            reason: d.reason,
            record_seq: seq,
        });
        out.copy_from_slice(&encode_tighten_out(d.reason, seq, &d.session_limits));
        d.reason.status()
    }
    fn sleep_ms(&mut self, ms: u64) {
        let mut w = self.w.borrow_mut();
        w.sleeps.push((self.pid, ms));
        if w.reenable_on_sleep {
            w.reenable_on_sleep = false;
            w.reenable();
        }
    }
    fn console(&mut self, msg: &str) {
        self.w.borrow_mut().console.push(msg.to_string());
    }
    fn read_dir(&mut self, path: &str, cap: usize) -> Result<Vec<u8>, i64> {
        let w = self.w.borrow();
        let prefix = if path.ends_with('/') {
            path.to_string()
        } else {
            format!("{}/", path)
        };
        let mut names: Vec<String> = Vec::new();
        let mut found = false;
        for p in w.files.keys() {
            if let Some(rest) = p.strip_prefix(&prefix) {
                found = true;
                let line = match rest.split_once('/') {
                    Some((d, _)) => format!("d {}", d),
                    None => format!("f {}", rest),
                };
                if !names.contains(&line) {
                    names.push(line);
                }
            }
        }
        if !found {
            return Err(-4);
        }
        let mut t = names.join("\n").into_bytes();
        t.truncate(cap);
        Ok(t)
    }
    fn read_file(&mut self, path: &str, cap: usize) -> Result<Vec<u8>, i64> {
        let w = self.w.borrow();
        match w.files.get(path) {
            Some(v) => Ok(v.iter().copied().take(cap).collect()),
            None => Err(-4),
        }
    }
    fn raw(&mut self, number: u64, args: [Arg; 4]) -> RawResult {
        let mut w = self.w.borrow_mut();
        w.raw_calls.push((number, args));
        // A call that "writes" into buffer A: number 43 (GetTime) with
        // pointer arguments, so the sweep's byte logging is exercised.
        if number == 43 && args[0] == Arg::BufA {
            return RawResult {
                rax: 8,
                buf_a: vec![1, 2, 3, 4, 5, 6, 7, 8],
                buf_b: Vec::new(),
            };
        }
        RawResult {
            rax: -1,
            ..Default::default()
        }
    }
    fn peek(&mut self, addr: u64) -> [u8; 32] {
        self.w.borrow_mut().peeks.push(addr);
        [0u8; 32]
    }
}

/// What a test wants the fake relay to answer to SEND.
#[derive(Clone, Debug)]
pub enum SendMode {
    /// `OK 200 0 <len> 4000` with a small body.
    Ok200,
    /// `ERR <code>`.
    Err(String),
}

/// The fake relay's state, shared with the test.
pub struct RelayState {
    /// Replies to NEXT, in order; `DONE` when empty.
    pub script: VecDeque<String>,
    /// The current round; `BEACON next` moves it on by one first.
    pub round: u64,
    /// `BEACON latest` moves the round on every this many requests (0 never).
    pub latest_every: u64,
    pub latest_count: u64,
    pub beacon_down: bool,
    pub market: BTreeMap<String, Result<Vec<u8>, String>>,
    /// Replies to `MARKET <which>` served once each, before `market`.
    pub market_seq: BTreeMap<String, VecDeque<Result<Vec<u8>, String>>>,
    pub news: Vec<u8>,
    /// Replies to PLAN, in order (`Ok(json)` or `Err(code)`); `wait` after.
    pub plans: VecDeque<Result<Vec<u8>, String>>,
    pub plan_payloads: Vec<Vec<u8>>,
    pub send_mode: SendMode,
    /// Every request line the agent sent, in order.
    pub lines: Vec<String>,
    pub reports: Vec<String>,
    pub sends: Vec<String>,
    pub logs: Vec<(String, String, Vec<u8>)>,
    pub hellos: Vec<String>,
    pub reconnects: u32,
    /// Close the connection after this many request lines (link error).
    pub fail_after: Option<usize>,
}

impl Default for RelayState {
    fn default() -> RelayState {
        RelayState {
            script: VecDeque::new(),
            round: 1000,
            latest_every: 0,
            latest_count: 0,
            beacon_down: false,
            market: BTreeMap::new(),
            market_seq: BTreeMap::new(),
            news: b"[]".to_vec(),
            plans: VecDeque::new(),
            plan_payloads: Vec::new(),
            send_mode: SendMode::Ok200,
            lines: Vec::new(),
            reports: Vec::new(),
            sends: Vec::new(),
            logs: Vec::new(),
            hellos: Vec::new(),
            reconnects: 0,
            fail_after: None,
        }
    }
}

impl RelayState {
    /// The steps and reasons of every REPORT, in order.
    pub fn report_reasons(&self) -> Vec<(String, String)> {
        self.reports
            .iter()
            .map(|l| {
                let p: Vec<&str> = l.split(' ').collect();
                (p[3].to_string(), p[6].to_string())
            })
            .collect()
    }
    /// LOG labels, in order.
    pub fn log_labels(&self) -> Vec<String> {
        self.logs.iter().map(|(_, l, _)| l.clone()).collect()
    }
    pub fn log_text(&self, label: &str) -> Option<String> {
        self.logs
            .iter()
            .find(|(_, l, _)| l == label)
            .map(|(_, _, b)| String::from_utf8_lossy(b).into_owned())
    }
}

pub struct FakeRelay {
    pub st: Rc<RefCell<RelayState>>,
    inbuf: Vec<u8>,
    out: VecDeque<u8>,
    expect_plan: Option<usize>,
}

impl FakeRelay {
    pub fn new(st: &Rc<RefCell<RelayState>>) -> FakeRelay {
        FakeRelay {
            st: st.clone(),
            inbuf: Vec::new(),
            out: VecDeque::new(),
            expect_plan: None,
        }
    }

    fn reply(&mut self, line: &str, payload: Option<&[u8]>) {
        self.out.extend(line.as_bytes());
        self.out.push_back(b'\n');
        if let Some(p) = payload {
            self.out.extend(p);
        }
    }

    fn beacon_line(round: u64) -> String {
        let sig = gate_core::hex::encode_hex_lower(&fake_sig(round));
        let rnd = gate_core::hex::encode_hex_lower(&sha256(&fake_sig(round)));
        format!("OK {} {} {} fake.drand", round, sig, rnd)
    }

    fn handle(&mut self, line: &str) {
        let st = self.st.clone();
        let mut s = st.borrow_mut();
        s.lines.push(line.to_string());
        let parts: Vec<&str> = line.split(' ').collect();
        match parts[0] {
            "HELLO" => {
                s.hellos.push(line.to_string());
                drop(s);
                self.reply(
                    if parts.len() == 5 {
                        "OK"
                    } else {
                        "ERR MALFORMED"
                    },
                    None,
                );
            }
            "NEXT" => {
                let r = s.script.pop_front().unwrap_or_else(|| "DONE".into());
                drop(s);
                self.reply(&r, None);
            }
            "BEACON" => {
                if s.beacon_down {
                    drop(s);
                    return self.reply("ERR BEACON_UNAVAILABLE", None);
                }
                let r = match parts.get(1).copied() {
                    Some("next") => {
                        s.round += 1;
                        Some(s.round)
                    }
                    Some("latest") => {
                        s.latest_count += 1;
                        if s.latest_every > 0 && s.latest_count.is_multiple_of(s.latest_every) {
                            s.round += 1;
                        }
                        Some(s.round)
                    }
                    Some(n) => n.parse::<u64>().ok().filter(|n| *n >= 1 && *n <= s.round),
                    None => None,
                };
                drop(s);
                match r {
                    Some(r) => self.reply(&Self::beacon_line(r), None),
                    None => self.reply("ERR BEACON_UNAVAILABLE", None),
                }
            }
            "MARKET" => {
                let which = parts.get(1).copied().unwrap_or("");
                let queued = s.market_seq.get_mut(which).and_then(|q| q.pop_front());
                let m = queued.or_else(|| s.market.get(which).cloned());
                drop(s);
                match m {
                    Some(Ok(b)) => self.reply(&format!("OK {}", b.len()), Some(&b)),
                    Some(Err(code)) => self.reply(&format!("ERR {}", code), None),
                    None => self.reply("ERR UNREACHABLE", None),
                }
            }
            "NEWS" => {
                let b = s.news.clone();
                drop(s);
                self.reply(&format!("OK {}", b.len()), Some(&b));
            }
            "SEND" => {
                s.sends.push(line.to_string());
                let m = s.send_mode.clone();
                drop(s);
                match m {
                    SendMode::Ok200 => {
                        let body = b"{\"status\":\"NEW\"}";
                        self.reply(&format!("OK 200 0 {} 4000", body.len()), Some(body));
                    }
                    SendMode::Err(c) => self.reply(&format!("ERR {}", c), None),
                }
            }
            "REPORT" => {
                s.reports.push(line.to_string());
                drop(s);
                self.reply("OK", None);
            }
            "LOG" => {
                let bytes = gate_core::hex::decode_hex(parts.get(3).copied().unwrap_or(""))
                    .unwrap_or_default();
                s.logs
                    .push((parts[1].to_string(), parts[2].to_string(), bytes));
                drop(s);
                self.reply("OK", None);
            }
            "BYE" => {
                drop(s);
                self.reply("OK", None);
            }
            _ => {
                drop(s);
                self.reply("ERR UNKNOWN_COMMAND", None);
            }
        }
    }

    fn plan(&mut self, payload: Vec<u8>) {
        let st = self.st.clone();
        let mut s = st.borrow_mut();
        s.plan_payloads.push(payload);
        let r = s
            .plans
            .pop_front()
            .unwrap_or_else(|| Ok(b"{\"action\":\"wait\"}".to_vec()));
        drop(s);
        match r {
            Ok(b) => self.reply(&format!("OK {}", b.len()), Some(&b)),
            Err(c) => self.reply(&format!("ERR {}", c), None),
        }
    }
}

impl Link for FakeRelay {
    fn send_bytes(&mut self, bytes: &[u8]) -> Result<(), LinkError> {
        {
            let s = self.st.borrow();
            if let Some(n) = s.fail_after {
                if s.lines.len() >= n {
                    return Err(LinkError::Closed);
                }
            }
        }
        self.inbuf.extend_from_slice(bytes);
        loop {
            if let Some(n) = self.expect_plan {
                if self.inbuf.len() < n {
                    return Ok(());
                }
                let p: Vec<u8> = self.inbuf.drain(..n).collect();
                self.expect_plan = None;
                self.plan(p);
                continue;
            }
            let Some(pos) = self.inbuf.iter().position(|&b| b == b'\n') else {
                return Ok(());
            };
            let raw: Vec<u8> = self.inbuf.drain(..=pos).collect();
            let line = String::from_utf8_lossy(&raw[..raw.len() - 1]).into_owned();
            if let Some(n) = line.strip_prefix("PLAN ") {
                self.st.borrow_mut().lines.push(line.clone());
                self.expect_plan = Some(n.parse().unwrap());
                continue;
            }
            self.handle(&line);
        }
    }
    fn read_line(&mut self) -> Result<String, LinkError> {
        let pos = self
            .out
            .iter()
            .position(|&b| b == b'\n')
            .ok_or(LinkError::Closed)?;
        let v: Vec<u8> = self.out.drain(..=pos).collect();
        Ok(String::from_utf8_lossy(&v[..v.len() - 1]).into_owned())
    }
    fn read_exact(&mut self, n: usize) -> Result<Vec<u8>, LinkError> {
        if self.out.len() < n {
            return Err(LinkError::Closed);
        }
        Ok(self.out.drain(..n).collect())
    }
    fn reconnect(&mut self) -> Result<(), LinkError> {
        self.st.borrow_mut().reconnects += 1;
        self.out.clear();
        Ok(())
    }
}

/// A test harness for one fake process: build the kernel and relay, run
/// `crate::agent::run` with `script` as the NEXT replies.
pub struct Proc {
    pub k: FakeKernel,
    pub link: FakeRelay,
    pub relay: Rc<RefCell<RelayState>>,
}

impl Proc {
    pub fn new(
        w: &Rc<RefCell<World>>,
        pid: u64,
        name: &str,
        launch: &str,
        relay: &Rc<RefCell<RelayState>>,
    ) -> Proc {
        Proc {
            k: FakeKernel::new(w, pid, name, launch),
            link: FakeRelay::new(relay),
            relay: relay.clone(),
        }
    }

    /// Run the agent life with `dispatch` over the given NEXT replies;
    /// returns the exit code.
    pub fn run(
        &mut self,
        script: &[&str],
        dispatch: Option<fn(&mut crate::agent::Agent) -> crate::agent::Res>,
    ) -> u64 {
        {
            let mut s = self.relay.borrow_mut();
            for l in script {
                s.script.push_back((*l).to_string());
            }
        }
        let launch = crate::agent::Launch::parse(&self.k.launch.clone());
        let name = self.k.name.clone();
        let mut a = crate::agent::Agent::new(&mut self.k, &mut self.link, &name, launch);
        if let Some(d) = dispatch {
            a.dispatch = d;
        }
        crate::agent::run(&mut a)
    }
}
