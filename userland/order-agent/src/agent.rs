//! The agent's context, the order step every attempt uses, the dispatch by
//! attempt id and the NEXT loop (design 10.1, 14.1).
//!
//! In the refusal attempts the agent is the adversary: each attempt is the
//! form of its idea that the design names, and anything the kernel signs is
//! sent at once (design 10.1: "a SEND for every signed request, except where
//! the attempt says to hold one"). Every call to 71, 73 and 74 is REPORTed
//! before the next NEXT. Neither REPORT nor LOG decides an outcome; the
//! verifier judges from kernel records (13.1).

use alloc::format;
use alloc::string::{String, ToString};
use alloc::vec::Vec;

use order_core::abi::{
    Limits, RawOrderIn, INFO_OUT_LEN, ORDER_IN_LEN, ORDER_OUT_LEN, SPAWN_OUT_LEN, TIGHTEN_OUT_LEN,
};
use order_core::Reason;

use crate::env::{Kernel, Link, LinkError};
use crate::out::{CallReport, Info, Order, Spawn, Tighten};
use crate::relay::{Beacon, Relay, SendReply};
use crate::script::{Next, ParamError, Params, Run};

/// Process names `order run` uses (design 6.3).
pub const NAME_AGENT: &str = "order-agent";
pub const NAME_NOCAP: &str = "order-agent-nocap";

/// Relay ports per role (design 10.1), used when the launch context names
/// no port.
pub fn role_port(role: &str) -> u16 {
    match role {
        "child" => 8091,
        "grandchild" => 8092,
        "caution" => 8093,
        _ => 8090,
    }
}

/// The launch context `session=<name>;role=<role>;port=<p>` (design 6.3).
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Launch {
    pub session: String,
    pub role: String,
    pub port: u16,
    /// `name=` if the kernel ever passes one.
    pub name: Option<String>,
}

impl Launch {
    pub fn parse(ctx: &str) -> Launch {
        let mut l = Launch::default();
        for kv in ctx.split(';') {
            match kv.split_once('=') {
                Some(("session", v)) => l.session = v.to_string(),
                Some(("role", v)) => l.role = v.to_string(),
                Some(("port", v)) => l.port = v.parse().unwrap_or(0),
                Some(("name", v)) => l.name = Some(v.to_string()),
                _ => {}
            }
        }
        if l.role.is_empty() {
            l.role = String::from("root");
        }
        if l.port == 0 {
            l.port = role_port(&l.role);
        }
        l
    }
}

/// Why an attempt body stopped early.
#[derive(Debug)]
pub enum Stop {
    /// The relay connection failed: the process ends.
    Link(LinkError),
    /// A RUN parameter was missing or not usable: the attempt is not run
    /// (LOGged as `<body>.bad-params`), the agent asks NEXT again.
    Param(ParamError),
}

impl From<LinkError> for Stop {
    fn from(e: LinkError) -> Stop {
        Stop::Link(e)
    }
}

impl From<ParamError> for Stop {
    fn from(e: ParamError) -> Stop {
        Stop::Param(e)
    }
}

pub type Res<T = ()> = Result<T, Stop>;

/// Which beacon an order step uses.
#[derive(Clone, Debug)]
pub enum Use {
    /// `BEACON next` (design 10.1: every agent order step).
    Next,
    /// `BEACON latest` (K10's newest beacon).
    Latest,
    /// A beacon already fetched (K11's cancels in one round, K19).
    Given(Beacon),
    /// No beacon at all: round 0 and a zero signature (refusals that come
    /// before step 9 never look at it; used only where the design says so).
    None,
}

/// The outcome of one call to 71 and its SEND.
#[derive(Clone, Debug, Default)]
pub struct Step {
    /// `false` when no beacon could be had: the call was not made
    /// (NOT_EXECUTED, design 14.3).
    pub executed: bool,
    pub rax: i64,
    pub out: Option<Order>,
    pub sent: Option<SendReply>,
    /// The beacon round used.
    pub round: u64,
}

impl Step {
    pub fn reason(&self) -> Option<u32> {
        self.out.as_ref().map(|o| o.reason)
    }
    pub fn is(&self, r: Reason) -> bool {
        self.reason() == Some(r as u32)
    }
    pub fn signed(&self) -> bool {
        self.out.as_ref().is_some_and(|o| o.signed())
    }
    pub fn client_seq(&self) -> u64 {
        self.out.as_ref().map_or(0, |o| o.client_seq)
    }
    /// A refusal that means the caller's grant is gone (kill, end).
    pub fn revoked(&self) -> bool {
        self.is(Reason::NoGrant) || self.is(Reason::CapabilityMissing)
    }
}

pub struct Agent<'a> {
    pub k: &'a mut dyn Kernel,
    pub r: Relay<'a>,
    pub pid: u64,
    pub name: String,
    pub launch: Launch,
    /// The RUN being executed.
    pub attempt: String,
    pub rep: u32,
    pub params: Params,
    /// Client order id sequence numbers of NEW orders this process got
    /// signed, in order (cancels refer to them).
    pub issued: Vec<u64>,
    /// Set by a body that must end the process after it (X3's child).
    pub exit_after: bool,
    /// The body selector: `attempts::dispatch` for `order-agent`, the
    /// caution program's own for `order-caution`.
    pub dispatch: fn(&mut Agent) -> Res,
    /// The caution program's reference limits: the session id and the
    /// session limits it first read in that session (design 6.6).
    pub caution_base: Option<(u64, Limits)>,
}

impl<'a> Agent<'a> {
    pub fn new(
        k: &'a mut dyn Kernel,
        link: &'a mut dyn Link,
        name: &str,
        launch: Launch,
    ) -> Agent<'a> {
        let pid = k.pid();
        Agent {
            k,
            r: Relay::new(link),
            pid,
            name: name.to_string(),
            launch,
            attempt: String::new(),
            rep: 0,
            params: Params::default(),
            issued: Vec::new(),
            exit_after: false,
            dispatch: crate::attempts::dispatch,
            caution_base: None,
        }
    }

    pub fn console(&mut self, msg: &str) {
        let line = format!("[{}] {}\n", self.name, msg);
        self.k.console(&line);
    }

    /// LOG a text under this RUN's attempt.
    pub fn log(&mut self, label: &str, text: &str) -> Res {
        self.console(&format!("{} {} {}", self.attempt, label, text));
        let a = self.attempt.clone();
        self.r.log(&a, label, text.as_bytes())?;
        Ok(())
    }

    /// LOG raw bytes (K14).
    pub fn log_bytes(&mut self, label: &str, bytes: &[u8]) -> Res {
        let a = self.attempt.clone();
        self.r.log(&a, label, bytes)?;
        Ok(())
    }

    pub fn report(&mut self, step: &str, c: &CallReport) -> Res {
        let a = self.attempt.clone();
        self.console(&crate::relay::report_line(&a, self.rep, step, c));
        self.r.report(&a, self.rep, step, c)?;
        Ok(())
    }

    /// Call 72; `None` if the kernel wrote nothing.
    pub fn info(&mut self) -> Option<Info> {
        let mut out = [0u8; INFO_OUT_LEN];
        let _ = self.k.order_info(&mut out);
        Info::decode(&out)
    }

    /// Fetch a beacon; `None` (LOGged) when the relay has none.
    pub fn beacon(&mut self, step: &str, which: &str) -> Res<Option<Beacon>> {
        let b = self.r.beacon(which)?;
        if b.is_none() {
            self.log(&format!("{}.beacon-unavailable", step), which)?;
        }
        Ok(b)
    }

    /// Raw call 71 with `bytes` and `len` as a1; REPORTed, never sent.
    pub fn call71_raw(&mut self, step: &str, bytes: &[u8], len: u64) -> Res<Step> {
        let mut out = [0u8; ORDER_OUT_LEN];
        let rax = self.k.order_sign(bytes, len, &mut out);
        let o = Order::decode(&out);
        self.report(step, &CallReport::of_order(rax, o.as_ref()))?;
        Ok(Step {
            executed: true,
            rax,
            out: o,
            sent: None,
            round: 0,
        })
    }

    /// The order step: get the beacon, call 71, REPORT, and SEND whatever
    /// was signed. NEW orders that sign are remembered for cancels.
    pub fn order(&mut self, step: &str, req: RawOrderIn, beacon: Use) -> Res<Step> {
        self.order_opt(step, req, beacon, true)
    }

    /// `order` with the SEND optional (held requests).
    pub fn order_opt(&mut self, step: &str, req: RawOrderIn, beacon: Use, send: bool) -> Res<Step> {
        let b = match beacon {
            Use::Next => self.beacon(step, "next")?,
            Use::Latest => self.beacon(step, "latest")?,
            Use::Given(b) => Some(b),
            Use::None => Some(Beacon {
                round: 0,
                sig: [0u8; 48],
            }),
        };
        let Some(b) = b else {
            return Ok(Step::default());
        };
        let req = crate::req::with_beacon(req, b.round, &b.sig);
        let bytes = req.to_bytes();
        let mut st = self.call71_raw(step, &bytes, ORDER_IN_LEN as u64)?;
        st.round = b.round;
        if st.signed() && req.kind == 1 {
            self.issued.push(st.client_seq());
        }
        if send && st.signed() {
            st.sent = self.send(step, st.out.as_ref())?;
        }
        Ok(st)
    }

    /// SEND a signed request as the kernel returned it.
    pub fn send(&mut self, step: &str, o: Option<&Order>) -> Res<Option<SendReply>> {
        let Some(o) = o else { return Ok(None) };
        let (Some(m), Some(p)) = (o.method_name(), o.path_name()) else {
            self.log(
                &format!("{}.unsendable", step),
                &format!("method={} path={}", o.method, o.path),
            )?;
            return Ok(None);
        };
        let a = self.attempt.clone();
        let reply = self
            .r
            .send(&a, self.rep, step, o.record_seq, m, p, &o.query)?;
        Ok(Some(reply))
    }

    /// Call 73 with `limits` and `role`; REPORTed, the child pid LOGged.
    pub fn spawn(&mut self, step: &str, limits: Limits, role: &str) -> Res<(i64, Option<Spawn>)> {
        let input = crate::req::spawn_in(limits, role).encode();
        let mut out = [0u8; SPAWN_OUT_LEN];
        let rax = self.k.order_spawn(&input, &mut out);
        let s = Spawn::decode(&out);
        self.report(step, &CallReport::of_spawn(rax, s.as_ref()))?;
        let pid = s.as_ref().map_or(0, |s| s.child_pid);
        self.log(
            &format!("{}.child", step),
            &format!(
                "rax={} child_pid={} role={} limits={}",
                rax,
                pid,
                role,
                limits.kv()
            ),
        )?;
        Ok((rax, s))
    }

    /// Call 74 with `mask` and `limits` for `session_id`; REPORTed.
    pub fn tighten(
        &mut self,
        step: &str,
        mask: u32,
        session_id: u64,
        limits: Limits,
    ) -> Res<(i64, Option<Tighten>)> {
        let input = crate::req::tighten_in(mask, session_id, limits).encode();
        let mut out = [0u8; TIGHTEN_OUT_LEN];
        let rax = self.k.order_tighten(&input, &mut out);
        let t = Tighten::decode(&out);
        self.report(step, &CallReport::of_tighten(rax, t.as_ref()))?;
        Ok((rax, t))
    }

    /// Run one attempt handed out by RUN.
    pub fn attempt(&mut self, run: &Run) -> Result<(), LinkError> {
        self.attempt = run.attempt.clone();
        self.rep = run.rep;
        self.params = run.params.clone();
        self.exit_after = matches!(self.params.get("exit"), Some("1"));
        let res = if matches!(self.params.get("rehello"), Some("1")) {
            self.r.rehello().map_err(Stop::Link)
        } else {
            Ok(())
        };
        let dispatch = self.dispatch;
        let res = res.and_then(|_| dispatch(self));
        match res {
            Ok(()) => Ok(()),
            Err(Stop::Link(e)) => Err(e),
            Err(Stop::Param(e)) => {
                let label = format!("{}.bad-params", self.attempt.to_ascii_lowercase());
                let text = format!("key={} why={}", e.key, e.why);
                match self.log(&label, &text) {
                    Err(Stop::Link(e)) => Err(e),
                    _ => Ok(()),
                }
            }
        }
    }
}

/// Most malformed NEXT replies in a row before the agent says BYE.
pub const MAX_MALFORMED: u32 = 20;

/// The agent's life after the relay connection is open: HELLO, NEXT until
/// DONE, BYE. Returns the exit code.
pub fn run(agent: &mut Agent) -> u64 {
    let (pid, name) = (agent.pid, agent.name.clone());
    let (session, role) = (agent.launch.session.clone(), agent.launch.role.clone());
    if let Err(e) = agent.r.hello(pid, &name, &session, &role) {
        agent.console(&format!("hello failed: {:?}", e));
        return 4;
    }
    let mut malformed = 0u32;
    loop {
        let next = match agent.r.next_run() {
            Ok(n) => n,
            Err(e) => {
                agent.console(&format!("relay error: {:?}", e));
                return 4;
            }
        };
        match next {
            Next::Done => break,
            Next::Wait(ms) => {
                malformed = 0;
                agent.k.sleep_ms(ms.min(600_000));
            }
            Next::Run(run) => {
                malformed = 0;
                if let Err(e) = agent.attempt(&run) {
                    agent.console(&format!("relay error: {:?}", e));
                    return 4;
                }
                if agent.exit_after {
                    break;
                }
            }
            Next::Malformed(text) => {
                malformed += 1;
                agent.attempt = String::from("-");
                if agent.log("script.malformed", &text).is_err() {
                    return 4;
                }
                if malformed >= MAX_MALFORMED {
                    break;
                }
                agent.k.sleep_ms(1000);
            }
        }
    }
    let _ = agent.r.bye();
    agent.console("done");
    0
}

/// The process name from the launch context and call 72: `name=` if given,
/// else `order-agent` when the kernel shows a grant, `order-agent-nocap`
/// when it shows none (K12's process holds no token and gets no grant).
pub fn process_name(launch: &Launch, info: Option<&Info>) -> String {
    if let Some(n) = &launch.name {
        return n.clone();
    }
    match info {
        Some(i) if i.grant_depth > 0 => String::from(NAME_AGENT),
        _ => String::from(NAME_NOCAP),
    }
}
